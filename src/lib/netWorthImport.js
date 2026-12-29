// Older net worth history, imported from a spreadsheet the user drops in.
//
// It only ever fills days before live tracking starts. Where Tiller has its own
// record, that record stands, so an import can't double count an account or
// change a figure that was already right.
//
// Three layouts are understood, all described by giving each column a role:
//   • one row per account per date   (Date, Account, Balance)
//   • one row per date, a column per account
//   • one row per date with totals   (Net worth, or Total assets + liabilities)
// A sheet with the dates across the top is turned on its side first.

import { parseSheetDate } from './netWorthSnapshot.js';

export const ROLES = [
  { id: 'ignore', label: 'Ignore' },
  { id: 'date', label: 'Date' },
  { id: 'account', label: 'Account name' },
  { id: 'balance', label: 'Balance' },
  { id: 'type', label: 'Asset or liability' },
  { id: 'asset', label: 'An asset (this column)' },
  { id: 'liability', label: 'A liability (this column)' },
  { id: 'netWorth', label: 'Net worth total' },
  { id: 'totalAssets', label: 'Total assets' },
  { id: 'totalLiabilities', label: 'Total liabilities' },
];

const LIABILITY = /\b(liabilit\w*|debts?|loans?|mortgage|credit|cards?|owed|visa|amex|mastercard|heloc)\b/i;
const isBlank = (v) => v == null || (typeof v === 'string' && !v.trim());
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const pad = (n) => String(n).padStart(2, '0');
const isoOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** A cell as a local calendar day, or null. */
export function dateOf(v) {
  let d = null;
  if (v instanceof Date) d = v;
  else if (typeof v === 'string' && /\d/.test(v) && /[/\-\s,.]/.test(v.trim()) && !/^[\s$(+-]*[\d,.]+[\s)%]*$/.test(v)) {
    // "Jan 20" and "Jan-20" mean January 2020 in a net worth sheet, not a day.
    const m = /^\s*([a-z]{3,9})\.?[\s-]+'?(\d{2}|\d{4})\s*$/i.exec(v);
    d = m ? new Date(`${m[1]} 1, ${m[2].length === 2 ? `20${m[2]}` : m[2]}`) : parseSheetDate(v);
  }
  if (!d || !Number.isFinite(d.getTime())) return null;
  const y = d.getFullYear();
  return y >= 1970 && y <= 2100 ? startOfDay(d) : null;
}

/** A cell as an amount, or null when it isn't one. Accounting negatives count. */
export function amountOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/[−–]/g, '-').replace(/[$,\s]/g, '');
  const m = /^(\()?(-?)(\d*\.?\d+|\d+\.)\)?$/.exec(s);
  if (!m) return null;
  const n = Number(m[3]);
  return m[1] || m[2] ? -n : n;
}

/** Index of the row holding the column names. */
export function findHeader(rows) {
  const limit = Math.min(rows.length, 25);
  for (let i = 0; i < limit; i++) {
    const cells = (rows[i] || []).filter(c => !isBlank(c));
    if (cells.length < 2 || cells.some(c => typeof c === 'number')) continue;
    if (rows.slice(i + 1, i + 6).some(r => (r || []).some(c => amountOf(c) != null))) return i;
  }
  return 0;
}

/** Do the dates run across the top instead of down the side? */
export function datesAcross(rows, header = findHeader(rows)) {
  const cells = (rows[header] || []).filter(c => !isBlank(c));
  return cells.filter(c => dateOf(c)).length >= Math.max(2, cells.length / 2);
}

/** Rows from the header down, turned on their side. */
export function transpose(rows, header = 0) {
  const body = rows.slice(header);
  const width = Math.max(0, ...body.map(r => r.length));
  return Array.from({ length: width }, (_, c) => body.map(r => r[c] ?? null));
}

/** First guess at each column's role, from its name and what's in it. */
export function guessRoles(rows, header, knownLiabilities = new Set()) {
  const names = rows[header] || [];
  const body = rows.slice(header + 1, header + 60);
  const width = Math.max(names.length, 0, ...body.map(r => r.length));
  const cols = Array.from({ length: width }, (_, c) => {
    const cells = body.map(r => r[c]).filter(v => !isBlank(v));
    const share = (f) => (cells.length ? cells.filter(f).length / cells.length : 0);
    return {
      name: String(names[c] instanceof Date ? '' : names[c] ?? '').trim(),
      dates: share(v => dateOf(v)),
      amounts: share(v => amountOf(v) != null),
      filled: cells.length,
    };
  });
  const roles = cols.map(() => 'ignore');
  const pick = (role, ...tests) => {
    for (const test of tests) {
      const i = cols.findIndex((c, k) => roles[k] === 'ignore' && c.filled && test(c));
      if (i !== -1) { roles[i] = role; return true; }
    }
    return false;
  };

  pick('date', c => /^(date|day|month|as of)\b/i.test(c.name) && c.dates > 0.5, c => c.dates > 0.5);

  // One row per account: a text column of names beside a single balance column.
  const isText = (c) => c.amounts < 0.2 && c.dates < 0.2;
  const account = cols.findIndex((c, k) => roles[k] === 'ignore' && c.filled && isText(c) && /^(account( name)?|name|description)$/i.test(c.name));
  const balance = cols.findIndex((c, k) => roles[k] === 'ignore' && c.amounts > 0.5 && /^(balance|amount|value|current value)$/i.test(c.name));
  if (account !== -1 && balance !== -1) {
    roles[account] = 'account';
    roles[balance] = 'balance';
    pick('type', c => isText(c) && /^class$/i.test(c.name), c => isText(c) && /^(type|category|side|account type)$/i.test(c.name));
    return roles;
  }

  const totals = [];
  cols.forEach((c, k) => {
    if (roles[k] !== 'ignore' || !c.name || c.amounts < 0.5) return;
    if (/net\s*worth/i.test(c.name)) totals.push([k, 'netWorth']);
    else if (/^(total\s+)?assets?(\s+total)?$/i.test(c.name)) totals.push([k, 'totalAssets']);
    else if (/^(total\s+)?(liabilit\w*|debts?)(\s+total)?$/i.test(c.name)) totals.push([k, 'totalLiabilities']);
    // Subtotals and running changes repeat money that has its own column.
    else if (/\b(sub)?total\b|\b(change|growth|diff\w*|gain|delta)\b|%/i.test(c.name)) return;
    else roles[k] = knownLiabilities.has(c.name.toLowerCase()) || LIABILITY.test(c.name) ? 'liability' : 'asset';
  });
  // Accounts give the detail; the totals would only count them again.
  if (!roles.some(r => r === 'asset' || r === 'liability')) for (const [k, role] of totals) if (!roles.includes(role)) roles[k] = role;
  return roles;
}

/**
 * Turn mapped rows into an import, or say what's wrong with the mapping.
 *
 * `before` is the day live tracking starts; rows on or after it are left out.
 * Returns `{ error }`, or `{ data, skipped, late, repeats }` where data is
 * `{ kind, accounts: [{ name, side }], days: [[iso, ...values]] }`. A totals
 * import has no accounts and its values are [assets, liabilities, netWorth].
 */
export function buildImport({ rows, header, roles, before, knownLiabilities = new Set() }) {
  const at = (role) => roles.flatMap((r, i) => (r === role ? [i] : []));
  const one = (role) => { const c = at(role); return c.length === 1 ? c[0] : -1; };
  const label = (id) => ROLES.find(r => r.id === id).label;
  for (const role of ['date', 'account', 'balance', 'type', 'netWorth', 'totalAssets', 'totalLiabilities']) {
    if (at(role).length > 1) return { error: `Only one column can be "${label(role)}".` };
  }
  const dateCol = one('date');
  if (dateCol === -1) return { error: 'Choose which column holds the date.' };

  const long = at('account').length > 0 || at('balance').length > 0;
  const wide = at('asset').length + at('liability').length > 0;
  const totals = at('netWorth').length + at('totalAssets').length + at('totalLiabilities').length > 0;
  if (long && (one('account') === -1 || one('balance') === -1)) return { error: 'A row per account needs both an "Account name" and a "Balance" column.' };
  if (long + wide + totals > 1) return { error: 'Use account balances or totals, not both, so nothing is counted twice. Set the others to "Ignore".' };
  if (long + wide + totals === 0) return { error: 'Choose at least one column of balances or totals.' };
  if (totals && at('netWorth').length === 0 && at('totalAssets').length + at('totalLiabilities').length < 2) {
    return { error: 'Totals need "Net worth total", or both "Total assets" and "Total liabilities".' };
  }

  const accounts = [];
  const index = new Map();
  const accountAt = (name, side) => {
    const key = name.toLowerCase();
    if (!index.has(key)) { index.set(key, accounts.length); accounts.push({ name, side }); }
    return index.get(key);
  };
  const names = rows[header] || [];
  const columns = roles
    .map((role, col) => ({ role, col }))
    .filter(c => c.role === 'asset' || c.role === 'liability')
    .map((c, i) => {
      accounts.push({ name: String(names[c.col] ?? '').trim() || `Column ${c.col + 1}`, side: c.role });
      return { ...c, i };
    });

  const byDay = new Map(); // iso -> values, sparse
  let skipped = 0;
  let late = 0;
  let repeats = 0;
  for (const row of rows.slice(header + 1)) {
    if (!row || row.every(isBlank)) continue;
    const d = dateOf(row[dateCol]);
    if (!d) { skipped++; continue; }
    const values = [];
    if (long) {
      const name = String(row[one('account')] ?? '').trim();
      const v = amountOf(row[one('balance')]);
      if (!name || v == null) { skipped++; continue; }
      const type = at('type').length ? String(row[one('type')] ?? '') : '';
      const debt = type.trim() ? LIABILITY.test(type) : knownLiabilities.has(name.toLowerCase()) || LIABILITY.test(name);
      values.push([accountAt(name, debt ? 'liability' : 'asset'), v]);
    } else if (wide) {
      for (const c of columns) { const v = amountOf(row[c.col]); if (v != null) values.push([c.i, v]); }
    } else {
      const get = (role) => (at(role).length ? amountOf(row[one(role)]) : null);
      let a = get('totalAssets');
      let l = get('totalLiabilities');
      let n = get('netWorth');
      if (l != null) l = Math.abs(l);
      if (a != null && l != null) n = a - l;
      else if (n != null && a != null) l = a - n;
      else if (n != null && l != null) a = n + l;
      if (n != null) values.push([0, a], [1, l], [2, n]);
    }
    if (!values.length) { skipped++; continue; }
    if (before != null && d.getTime() >= before) { late++; continue; }
    const iso = isoOf(d);
    const day = byDay.get(iso) || [];
    for (const [i, v] of values) {
      if (day[i] != null && day[i] !== v) repeats++;
      day[i] = v;
    }
    byDay.set(iso, day);
  }

  if (!byDay.size) {
    return { error: late ? 'Every dated row falls inside the period already tracked, so there is nothing to add.' : 'No rows have both a date and an amount with this mapping.' };
  }
  const width = totals ? 3 : accounts.length;
  const days = [...byDay].sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([iso, v]) => [iso, ...Array.from({ length: width }, (_, i) => v[i] ?? null)]);
  return { data: { kind: totals ? 'totals' : 'accounts', accounts, days }, skipped, late, repeats };
}

const dayOf = (iso) => new Date(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)));

function pointFrom(data, values) {
  if (data.kind === 'totals') return { assets: values[0], liabilities: values[1], netWorth: values[2] };
  let assets = 0;
  let liabilities = 0;
  data.accounts.forEach((a, i) => {
    if (a.side === 'liability') liabilities += Math.abs(values[i] ?? 0);
    else assets += values[i] ?? 0;
  });
  return { assets, liabilities, netWorth: assets - liabilities };
}

/** Carry each value forward, except that a day's totals always go together. */
const carry = (data, prev, next) => (data.kind === 'totals' ? next : prev.map((v, i) => next[i] ?? v));
const emptyValues = (data) => (data.kind === 'totals' ? [null, null, null] : data.accounts.map(() => null));

/**
 * The imported history as daily points in the shape the chart uses, each marked
 * `imported`, from its first day up to (not including) `before`. Balances carry
 * forward between the dates in the file.
 */
export function importedSeries(data, before) {
  if (!data?.days?.length || before == null) return [];
  const out = [];
  let values = emptyValues(data);
  let next = 0;
  for (let d = dayOf(data.days[0][0]); d.getTime() < before; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    const iso = isoOf(d);
    while (next < data.days.length && data.days[next][0] <= iso) values = carry(data, values, data.days[next++].slice(1));
    out.push({ t: d.getTime(), ...pointFrom(data, values), imported: true });
  }
  return out;
}

/** One imported day, account by account. `asOf` is when each balance is from. */
export function importedOnDay(data, t) {
  let values = emptyValues(data);
  const asOf = values.map(() => null);
  for (const [iso, ...row] of data.days) {
    const day = dayOf(iso).getTime();
    if (day > t) break;
    row.forEach((v, i) => { if (v != null) asOf[i] = day; });
    values = carry(data, values, row);
  }
  return {
    ...pointFrom(data, values),
    lines: data.accounts.map((a, i) => ({
      id: `import:${i}`, name: a.name, side: a.side, asOf: asOf[i],
      balance: values[i] == null ? null : a.side === 'liability' ? Math.abs(values[i]) : values[i],
    })),
  };
}

/** Demo mode: the same treatment the live balances get. */
export function scrambleImport(data, s) {
  if (!data) return data;
  return {
    ...data,
    fileName: 'your file',
    accounts: data.accounts.map(a => ({ ...a, name: s.accountName(a.name) })),
    days: data.days.map(([iso, ...v]) => [iso, ...v.map(s.money)]),
  };
}
