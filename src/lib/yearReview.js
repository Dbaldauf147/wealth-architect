/* A year of money in numbers, for Prep Day's Year in Review page. Totals only:
   no account names, balances or transaction ids.

   Income, spending and investing are counted by cashFlowBreakdown, so a year
   here is the sum of the same months on the Cash Flow page.

   Pure: no fetch, no Firestore. api/year-review.js does the reading. */

import { cashFlowBreakdown, flowCategory } from './cashflowExport.js';
import { payerName, payerKey } from './income.js';

const TOP = 6;
const round2 = n => Math.round(n * 100) / 100;
// Rent would be the biggest expense every year, which says nothing about this one.
const HOUSING = /\b(rent|mortgage|housing)\b/i;
const pad = n => String(n).padStart(2, '0');

const dayKey = v => {
  const d = new Date(v);
  return isNaN(d) ? '' : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const monthKeysOf = (year, through) => Array.from({ length: through }, (_, i) => `${year}-${pad(i + 1)}`);

function totalsFor(transactions, keys) {
  const { totals, role } = cashFlowBreakdown(transactions, keys);
  const sum = f => round2(keys.reduce((s, k) => s + totals[k][f], 0));
  return { totals, role, income: sum('income'), spending: sum('expenses'), invested: sum('invested') };
}

/** Where the portfolio stood over the year, from the daily snapshots:
 *  { d: date, v: value, c: own money in so far }. Null without two to compare. */
export function portfolioYear(rows, year) {
  const sorted = (Array.isArray(rows) ? rows : []).filter(r => r?.d && Number.isFinite(r.v)).sort((a, b) => a.d.localeCompare(b.d));
  const during = sorted.filter(r => r.d.startsWith(`${year}-`));
  if (!during.length) return null;
  // Start from the last snapshot of the year before, when there is one.
  const before = sorted.filter(r => r.d < `${year}-01-01`).pop();
  const start = before || during[0];
  const end = during[during.length - 1];
  if (start === end) return null;
  const deposits = (end.c || 0) - (start.c || 0);
  return {
    from: start.d,
    to: end.d,
    start: round2(start.v),
    end: round2(end.v),
    deposits: round2(deposits),
    growth: round2(end.v - start.v - deposits),
  };
}

/** @param today  the user's YYYY-MM-DD, so a year in progress stops there */
export function wealthYear({ transactions, portfolioRows, year, today }) {
  const current = today.startsWith(`${year}-`);
  const through = current ? Number(today.slice(5, 7)) : 12;
  const keys = monthKeysOf(year, through);
  const upTo = current ? today : `${year}-12-31`;
  const rows = (transactions || []).filter(t => t.date && t.amount && dayKey(t.date) <= upTo);
  const { totals, role, income, spending, invested } = totalsFor(rows, keys);

  const byCategory = {};
  const merchants = new Map();
  let purchases = 0;
  let biggest = null;
  for (const t of rows) {
    if (role(t) !== 'expense') continue;
    const cat = flowCategory(t);
    byCategory[cat] = (byCategory[cat] || 0) - t.amount;
    if (!(t.amount < 0)) continue;
    purchases += 1;
    const amount = round2(-t.amount);
    const name = payerName(t.description);
    if (!HOUSING.test(`${cat} ${t.subcategory || ''}`) && (!biggest || amount > biggest.amount)) biggest = { name, amount, date: dayKey(t.date), category: cat };
    const key = payerKey(t.description);
    const m = merchants.get(key) || { name, count: 0, amount: 0 };
    m.count += 1;
    m.amount = round2(m.amount + amount);
    merchants.set(key, m);
  }

  // Against the same stretch of the year before, so December 24 isn't compared
  // with a whole year. Null when the ledger doesn't go back that far.
  const lastYear = year - 1;
  const priorCutoff = `${lastYear}${upTo.slice(4)}`;
  const priorRows = (transactions || []).filter(t => t.date && t.amount && dayKey(t.date) <= priorCutoff);
  const firstDay = priorRows.map(t => dayKey(t.date)).filter(Boolean).sort()[0];
  const prior = firstDay && firstDay <= `${lastYear}-01-31` ? totalsFor(priorRows, monthKeysOf(lastYear, through)) : null;

  return {
    hasData: keys.some(k => totals[k].income || totals[k].expenses || totals[k].invested),
    income,
    spending,
    invested,
    saved: round2(income - spending),
    savingsRate: income > 0 ? Math.round(((income - spending) / income) * 100) : null,
    months: keys.map(k => ({ key: k, income: round2(totals[k].income), spending: round2(totals[k].expenses) })),
    purchases,
    topCategories: Object.entries(byCategory)
      .map(([name, amount]) => ({ name, amount: round2(amount) }))
      .filter(c => c.amount > 0).sort((a, b) => b.amount - a.amount).slice(0, TOP),
    topMerchants: [...merchants.values()].sort((a, b) => b.count - a.count || b.amount - a.amount).slice(0, TOP),
    biggest,
    lastYear: prior && { income: prior.income, spending: prior.spending, invested: prior.invested },
    portfolio: portfolioYear(portfolioRows, year),
  };
}

