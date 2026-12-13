/* Robinhood margin left, typed in by hand with the date it was read: one
   figure per date (a second entry for the same date replaces the first),
   stored on the loan as loan.margin = [{ date: 'YYYY-MM-DD', amount, note }].

   Pure: no React, no DOM. */

const round2 = n => Math.round(n * 100) / 100;

/** The list with `date`'s entry set (or removed, when amount is null), oldest first. */
export function withMarginEntry(list, { date, amount, note = '' }) {
  const rest = (list || []).filter(e => e.date !== date);
  if (amount != null && amount !== '' && Number.isFinite(Number(amount))) {
    rest.push({ date, amount: round2(Number(amount)), note: String(note || '').trim() });
  }
  return rest.sort((a, b) => a.date.localeCompare(b.date));
}

/** Newest first, each with the change since the entry before it. */
export function marginHistory(list) {
  const sorted = [...(list || [])].filter(e => e?.date).sort((a, b) => a.date.localeCompare(b.date));
  return sorted
    .map((e, i) => ({ ...e, change: i ? round2(e.amount - sorted[i - 1].amount) : null }))
    .reverse();
}

/** Both sides' entries, the newer side winning a date (as balanceHistory merges). */
export function mergeMargin(older, newer) {
  const byDate = new Map();
  for (const e of [...(older || []), ...(newer || [])]) if (e?.date) byDate.set(e.date, e);
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}
