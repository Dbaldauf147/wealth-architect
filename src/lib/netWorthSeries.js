// Net worth over time: every asset less every liability, by day for the Trend
// chart and by month for the Monthly Snapshot. Both read the same per-account
// history, so the two views can't disagree.
//
// The Balances tab and the Balance History tab don't spell an account the same
// way. Balances writes "Robinhood individual (xxxx1234)"; Balance History
// writes "Robinhood individual" with "xxxx1234" in a column of its own, and an
// account that has been renamed keeps its old name on its old rows. Matching on
// the name alone silently drops nearly everything. The Account ID survives
// both, so that is what an account is keyed by here.

import { monthKeyOf, parseSheetDate } from './netWorthSnapshot.js';

const DAY = 24 * 60 * 60 * 1000;
// Accounts connected within this long of the first row were set up together.
const SETUP_DAYS = 30;
// A feed that loses its connection reports $0 until it's fixed. An asset that
// goes to zero and is back within this long, at about the same value, never left.
const DROPOUT_DAYS = 14;
const DROPOUT_TOLERANCE = 0.1;

/** What the Balances tab calls the account this history row belongs to. */
function balancesLabel(row) {
  return row.accountNum ? `${row.account} (${row.accountNum})` : row.account;
}

function historyKey(row) {
  return row.accountId || balancesLabel(row);
}

/**
 * Tag each balance-sheet line with the history it belongs to (`historyId`), or
 * leave it untagged when it has none — hand-entered items, Splitwise. Done on
 * the real names, before demo mode replaces them with aliases that can collide.
 */
export function linkBalancesToHistory(lines, balanceHistory) {
  const byLabel = new Map();
  // Newest first in the sheet, so the first claim on a label is the latest.
  for (const r of balanceHistory || []) {
    if (!r?.account) continue;
    const label = balancesLabel(r);
    if (!byLabel.has(label)) byLabel.set(label, historyKey(r));
  }
  return (lines || []).map(l => {
    const id = l.custom || l.splitwise ? null : byLabel.get(l.name);
    return id ? { ...l, historyId: id } : l;
  });
}

// Accounts whose holdings moved into another one but which Tiller still lists at
// their last balance. Left in, the same shares are counted twice.
const SCHNEIDER_PLAN = 'Worldwide Employee Share Ownership Plan';
const REPLACED_BY = new Map([
  ['FREE SHARE', SCHNEIDER_PLAN],
  ['2018 CLASSIC OFFER', SCHNEIDER_PLAN],
  ['2019 CLASSIC OFFER', SCHNEIDER_PLAN],
  ['2021 CLASSIC OFFER', SCHNEIDER_PLAN],
  ['2022 CLASSIC OFFER', SCHNEIDER_PLAN],
  ['2023 CLASSIC OFFER', SCHNEIDER_PLAN],
  ['2024 CLASSIC OFFER', SCHNEIDER_PLAN],
]);

/**
 * Take replaced accounts off a linked balance sheet, as long as the account that
 * replaced them is on it. `replacedBy` maps history ids, old to new, so the past
 * can keep the old accounts up to the day the new one starts.
 */
export function dropReplacedAccounts(lines) {
  const kept = [];
  const replacedBy = {};
  for (const l of lines) {
    const successor = !l.custom && lines.find(o => !o.custom && o.name === REPLACED_BY.get(l.name));
    if (!successor) kept.push(l);
    else if (l.historyId && successor.historyId) replacedBy[l.historyId] = successor.historyId;
  }
  return { lines: kept, replacedBy };
}

/** Remove the zero days of a feed dropout, so the last real balance carries. */
function dropFeedGaps(byDay) {
  const days = [...byDay.keys()].sort((a, b) => a - b);
  let lastReal = null;
  let zeros = [];
  for (const t of days) {
    const v = byDay.get(t);
    if (v === 0) { zeros.push(t); continue; }
    if (zeros.length && lastReal != null
      && t - zeros[0] <= DROPOUT_DAYS * DAY
      && Math.abs(v - lastReal) <= Math.abs(lastReal) * DROPOUT_TOLERANCE) {
      for (const z of zeros) byDay.delete(z);
    }
    zeros = [];
    lastReal = v;
  }
}

const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/**
 * Balance History grouped by account: key -> { name, side, first, last, byDay }.
 * `side` comes from the balance sheet when the account is on it, otherwise from
 * the sheet's own Class column.
 */
function readAccounts(balances, balanceHistory) {
  const sideOf = new Map();
  for (const a of balances?.assets || []) if (a.historyId) sideOf.set(a.historyId, 'asset');
  for (const l of balances?.liabilities || []) if (l.historyId) sideOf.set(l.historyId, 'liability');

  const accounts = new Map();
  for (const r of balanceHistory || []) {
    if (!r?.account) continue;
    const d = parseSheetDate(r.date);
    if (!d) continue;
    const t = startOfDay(d).getTime();
    const key = historyKey(r);
    let acct = accounts.get(key);
    if (!acct) {
      const side = sideOf.get(key) || (/liability/i.test(r.class || '') ? 'liability' : 'asset');
      acct = { name: balancesLabel(r), side, open: sideOf.has(key), first: t, last: t, byDay: new Map() };
      accounts.set(key, acct);
    }
    acct.first = Math.min(acct.first, t);
    acct.last = Math.max(acct.last, t);
    // Newest first, so the first row seen for a day is that day's last reading.
    if (!acct.byDay.has(t)) acct.byDay.set(t, r.balance || 0);
  }
  // Assets only: a card reading $0 is a card that was paid off.
  for (const a of accounts.values()) if (a.side === 'asset') dropFeedGaps(a.byDay);
  // A replaced account holds its last balance until its successor's first day,
  // so the changeover isn't drawn as money leaving and coming back.
  for (const [oldId, newId] of Object.entries(balances?.replacedBy || {})) {
    const old = accounts.get(oldId);
    const successor = accounts.get(newId);
    if (!old || !successor) continue;
    const d = new Date(successor.first);
    old.last = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1).getTime();
  }
  return accounts;
}

/** Has this account left the balance sheet by day `t`? */
const isClosedBy = (acct, t) => !acct.open && t > acct.last;

/**
 * One row per calendar day, from the day every originally-connected account had
 * reported through today: `{ t, assets, liabilities, netWorth }`.
 *
 * - A day an account didn't report carries its last balance forward.
 * - A line with no history counts at its current value on every day; it is the
 *   only value there is, and the Monthly Snapshot treats them the same way.
 * - An account with history that is no longer on the balance sheet counts up to
 *   its last row, then drops out.
 * - The last day is the live balance sheet itself, so the line always ends on
 *   the figure shown as current net worth.
 */
export function buildDailyNetWorth({ balances, balanceHistory, today = new Date() }) {
  if (!balances || !balanceHistory?.length) return [];

  const sum = (lines) => (lines || []).reduce((n, l) => n + (l.historyId ? 0 : l.balance || 0), 0);
  const fixedAssets = sum(balances.assets);
  const fixedLiabilities = sum(balances.liabilities);

  const accounts = readAccounts(balances, balanceHistory);
  if (!accounts.size) return [];
  const earliest = Math.min(...[...accounts.values()].map(a => a.first));

  // Accounts trickle in while the sheet is first being connected. Starting
  // before they've all arrived would draw that as money earned.
  // A replacement isn't one of those arrivals: the account it replaced covers it.
  const replacements = new Set(Object.values(balances.replacedBy || {}));
  let start = earliest;
  for (const [id, a] of accounts) {
    if (!replacements.has(id) && a.first - earliest <= SETUP_DAYS * DAY) start = Math.max(start, a.first);
  }

  const end = startOfDay(today).getTime();
  const running = new Map();
  const out = [];
  // Stepped by calendar date rather than by 24h, which drifts across DST.
  for (let d = new Date(earliest); d.getTime() <= end; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    const t = d.getTime();
    let assets = fixedAssets;
    let liabilities = fixedLiabilities;
    for (const [key, a] of accounts) {
      if (a.byDay.has(t)) running.set(key, a.byDay.get(t));
      if (!running.has(key) || isClosedBy(a, t)) continue;
      // Tiller records debt as negative on some accounts, positive on others.
      if (a.side === 'asset') assets += running.get(key);
      else liabilities += Math.abs(running.get(key));
    }
    if (t >= start) out.push({ t, assets, liabilities, netWorth: assets - liabilities });
  }

  if (out.length && Number.isFinite(balances.netWorth)) {
    out[out.length - 1] = {
      t: out[out.length - 1].t,
      assets: balances.totalAssets,
      liabilities: balances.totalLiabilities,
      netWorth: balances.netWorth,
    };
  }
  return out;
}

/**
 * Month-end balances per account, for the Monthly Snapshot.
 *
 * Returns `{ accounts, months }`:
 * - `accounts`: Map id -> { id, name, side, custom, splitwise }. Named as the
 *   balance sheet names it, which is what nicknames and asset classes are saved
 *   under. The id is what tells accounts apart: names repeat.
 * - `months`: ascending `[{ key, balances: Map id -> balance, reported: Set }]`,
 *   every month from the first row through today. `reported` holds the accounts
 *   that posted a balance that month rather than carrying one forward.
 *
 * Same rules as the daily series: lines with no history hold today's value
 * throughout, and the current month is the live balance sheet.
 */
export function buildMonthlyBalances({ balances, balanceHistory, today = new Date() }) {
  const history = readAccounts(balances, balanceHistory);
  if (!balances || !history.size) return { accounts: new Map(), months: [] };

  const accounts = new Map();
  const live = new Map();
  const addLines = (lines, side) => (lines || []).forEach((l, i) => {
    const id = l.historyId || `${side}:${i}`;
    // A second line for one account adds to it; the first one names it.
    if (!accounts.has(id)) accounts.set(id, { id, name: l.name, side, custom: !!l.custom, splitwise: !!l.splitwise });
    live.set(id, (live.get(id) || 0) + (l.balance || 0));
  });
  addLines(balances.assets, 'asset');
  addLines(balances.liabilities, 'liability');
  const fixed = [...accounts.keys()].filter(id => !history.has(id));
  for (const [id, a] of history) {
    if (!accounts.has(id)) accounts.set(id, { id, name: a.name, side: a.side, custom: false, splitwise: false });
  }

  const readings = [...history].map(([id, a]) => ({ id, a, days: [...a.byDay].sort((x, y) => x[0] - y[0]), next: 0, value: null }));
  const first = new Date(Math.min(...[...history.values()].map(a => a.first)));
  const currentKey = monthKeyOf(today);
  const months = [];
  for (let m = new Date(first.getFullYear(), first.getMonth(), 1); monthKeyOf(m) <= currentKey; m = new Date(m.getFullYear(), m.getMonth() + 1, 1)) {
    const key = monthKeyOf(m);
    const monthEnd = new Date(m.getFullYear(), m.getMonth() + 1, 0).getTime();
    const values = new Map();
    const reported = new Set(fixed);
    for (const r of readings) {
      while (r.next < r.days.length && r.days[r.next][0] <= monthEnd) {
        const [t, balance] = r.days[r.next++];
        r.value = balance;
        if (t >= m.getTime()) reported.add(r.id);
      }
      if (r.value != null && !isClosedBy(r.a, monthEnd)) values.set(r.id, r.value);
    }
    for (const id of fixed) values.set(id, live.get(id));
    if (key === currentKey) for (const [id, v] of live) values.set(id, v);
    months.push({ key, balances: values, reported });
  }
  return { accounts, months };
}

/**
 * The balance sheet as it stood on one day of the daily series, next to today's.
 *
 * Returns `{ assets, liabilities, netWorth, lines }`, where each line is
 * `{ id, name, side, balance, today, asOf, noHistory }`:
 * - `balance` is null when the account wasn't being tracked yet (or had closed).
 * - `today` is null when it is no longer on the balance sheet.
 * - `asOf` is the day the balance was actually posted, which is earlier than
 *   the day asked for when it was carried forward; null on the live day.
 * The totals always equal that day's point on the chart.
 */
export function netWorthOnDay({ balances, balanceHistory, t, today = new Date() }) {
  const history = readAccounts(balances, balanceHistory);
  const isToday = t >= startOfDay(today).getTime();

  const lines = new Map();
  const addLines = (rows, side) => (rows || []).forEach((l, i) => {
    const id = l.historyId || `${side}:${i}`;
    const line = lines.get(id);
    if (line) line.today += l.balance || 0;
    else lines.set(id, { id, name: l.name, side, balance: null, today: l.balance || 0, asOf: null, noHistory: !l.historyId });
  });
  addLines(balances?.assets, 'asset');
  addLines(balances?.liabilities, 'liability');
  for (const [id, a] of history) {
    if (!lines.has(id)) lines.set(id, { id, name: a.name, side: a.side, balance: null, today: null, asOf: null, noHistory: false });
  }

  let assets = 0;
  let liabilities = 0;
  for (const line of lines.values()) {
    const a = history.get(line.id);
    if (isToday || !a) line.balance = line.today;
    else if (!isClosedBy(a, t)) {
      for (const day of a.byDay.keys()) if (day <= t && (line.asOf == null || day > line.asOf)) line.asOf = day;
      if (line.asOf != null) line.balance = a.side === 'liability' ? Math.abs(a.byDay.get(line.asOf)) : a.byDay.get(line.asOf);
    }
    if (line.side === 'asset') assets += line.balance || 0;
    else liabilities += line.balance || 0;
  }
  return { assets, liabilities, netWorth: assets - liabilities, lines: [...lines.values()] };
}
