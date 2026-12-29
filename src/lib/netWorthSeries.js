// Daily net worth: every asset less every liability, one point per day.
//
// The Balances tab and the Balance History tab don't spell an account the same
// way. Balances writes "Robinhood individual (xxxx1234)"; Balance History
// writes "Robinhood individual" with "xxxx1234" in a column of its own, and an
// account that has been renamed keeps its old name on its old rows. Matching on
// the name alone silently drops nearly everything. The Account ID survives
// both, so that is what an account is keyed by here.

import { parseSheetDate } from './netWorthSnapshot.js';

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

  const sideOf = new Map();
  let fixedAssets = 0;
  let fixedLiabilities = 0;
  for (const a of balances.assets || []) {
    if (a.historyId) sideOf.set(a.historyId, 'asset');
    else fixedAssets += a.balance || 0;
  }
  for (const l of balances.liabilities || []) {
    if (l.historyId) sideOf.set(l.historyId, 'liability');
    else fixedLiabilities += Math.abs(l.balance || 0);
  }

  const accounts = new Map(); // key -> { side, first, last, byDay }
  let earliest = Infinity;
  for (const r of balanceHistory) {
    if (!r?.account) continue;
    const d = parseSheetDate(r.date);
    if (!d) continue;
    const t = startOfDay(d).getTime();
    const key = historyKey(r);
    let acct = accounts.get(key);
    if (!acct) {
      const side = sideOf.get(key) || (/liability/i.test(r.class || '') ? 'liability' : 'asset');
      acct = { side, first: t, last: t, byDay: new Map() };
      accounts.set(key, acct);
    }
    acct.first = Math.min(acct.first, t);
    acct.last = Math.max(acct.last, t);
    // Newest first, so the first row seen for a day is that day's last reading.
    if (!acct.byDay.has(t)) acct.byDay.set(t, r.balance || 0);
    earliest = Math.min(earliest, t);
  }
  if (!accounts.size) return [];
  // Assets only: a card reading $0 is a card that was paid off.
  for (const a of accounts.values()) if (a.side === 'asset') dropFeedGaps(a.byDay);

  // Accounts trickle in while the sheet is first being connected. Starting
  // before they've all arrived would draw that as money earned.
  let start = earliest;
  for (const a of accounts.values()) {
    if (a.first - earliest <= SETUP_DAYS * DAY) start = Math.max(start, a.first);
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
      if (!running.has(key) || (t > a.last && !sideOf.has(key))) continue;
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
