/* The Income page: where money comes from, how regularly, and how it's trending.

   "Income" is a positive amount in one of the user's income categories — the
   Income bucket on the Transactions page, synced as `incomeCategories` —
   falling back to Cash Flow's own non-expense set when that's empty. Money
   moving between the user's own accounts (transfers, card payments,
   investments) is never income, even if its category sits in the bucket,
   which is titled "Income & Investments".

   Rent you receive is income too, whatever the bucket says: a roommate's or
   tenant's share usually sits in the same "Rent" category as the rent you pay,
   where it would otherwise read as a refund (isRentReceived).

   Cash Flow counts every other positive amount as income too — refunds and
   credits in spending categories. Those are reported separately here as
   "refunds & credits", and the two together reconcile to Cash Flow's Income.

   Payroll deposits are also split into base salary and commission: the
   commission arrives inside the month-end paycheck, taxed, so it's whatever
   a paycheck carries above the typical plain one (splitPaychecks).

   Dividends and interest are left out of the monthly figures entirely: they
   are what savings and investments earn, not what you earn, and a quarterly
   dividend or a year-end interest payment makes months look better than the
   paycheck behind them. They're reported on their own (`investmentIncome`)
   so nothing disappears, and Cash Flow's Income still counts them. The Other
   income tab does want them: `includeInvestment` counts them as one more
   source, INVESTMENT_SOURCE.

   Months are bucketed with cashFlowMonthKey, so rent received at the end of a
   month lands on the month it pays for, exactly as on Cash Flow.

   Pure: no React, no DOM. */

import { cashFlowMonthKey, isRentReceived, RENT_RECEIVED } from './cashflowExport.js';
import { isPayroll } from './commissions.js';
import { postedDate } from './categorize.js';

const DAY = 86400000;
const DEFAULT_INCOME = ['paycheck', 'income', 'tax refund/payment'];
const MOVING = new Set(['transfer', 'credit card payment', 'credit card payments', 'investments', 'retirement']);
const round2 = n => Math.round(n * 100) / 100;
// Dividends and interest: by category or subcategory name, or a description
// that says so ("Cash dividend of $94.26 from Vug", "Interest earned").
const INVESTMENT_NAME = /^(dividends?|interest)( income| earned| paid)?$/i;
const INVESTMENT_TEXT = /\b(dividends?|interest)\b/i;
export function isInvestmentIncome(t) {
  if (!t || isPayroll(t)) return false;
  if (INVESTMENT_NAME.test(String(t.category || '').trim())) return true;
  if (INVESTMENT_NAME.test(String(t.subcategory || '').trim())) return true;
  return INVESTMENT_TEXT.test(`${t.description || ''} ${t.fullDescription || ''}`);
}
// Rent coming in counts as income on every page (cashflowExport isRentReceived).
export { isRentReceived };
export const RENT_SOURCE = RENT_RECEIVED;
export const INVESTMENT_SOURCE = 'Dividends & interest';
// A paycheck this little over base is payroll noise, not commission.
const NOISE = 50;
// Share of a pre-tax commission that reaches the account, until the ledger
// has paychecks to measure it from.
export const DEFAULT_TAKE_HOME = 0.6;
const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** The lower-cased categories that count as income: the Income bucket, or the defaults when it's empty. */
export function incomeCategorySet(incomeCategories) {
  const chosen = [...(incomeCategories || [])].map(c => String(c).toLowerCase()).filter(c => !MOVING.has(c));
  return new Set(chosen.length ? chosen : DEFAULT_INCOME);
}

export function monthKeyFor(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** YYYY-MM keys, `count` of them, ending at `endKey` inclusive. */
export function monthKeysEnding(endKey, count) {
  let [y, m] = endKey.split('-').map(Number);
  const out = [];
  for (let i = 0; i < count; i++) {
    out.unshift(`${y}-${String(m).padStart(2, '0')}`);
    if (--m < 1) { m = 12; y--; }
  }
  return out;
}

/** A bank description cut down to who paid: ACH deposits carry the payer
 *  first and then coded fields — "Summit Energy Se Des:payroll, ID:CERx5369,
 *  Indn:daniel Baldauf, CO ID:x1144 Ppd" → "Summit Energy Se". */
export function payerName(description) {
  const s = String(description || '').trim()
    // "Cash dividend of $94.26 from Vug" → "Vug": the holding is the payer.
    .replace(/^cash dividend of \$?[\d,.]+ from\s+/i, '')
    // "Zelle payment from, Name, for, "memo"" → "Zelle payment from, Name".
    .replace(/,\s*for,?\s.*$/i, '')
    // "…, Conf# mufrht": a confirmation code, different every time.
    .replace(/[,;]?\s*conf(?:irmation)?\s*#\s*\S*.*$/i, '');
  const cut = s.split(/\s+(?:des|id|indn|co id|ppd id|trn|ref)\s*:|\s+(?:ppd|ccd)\s*$/i)[0];
  return cut.replace(/\s+x-?X*\d{3,}\b/gi, '').replace(/\s{2,}/g, ' ').replace(/[\s,;:-]+$/, '').trim().slice(0, 48) || s.slice(0, 48) || 'Unknown';
}

// Words that say what kind of deposit it is rather than who sent it.
const GENERIC = new Set(['cash', 'dividend', 'dividends', 'of', 'from', 'the', 'received', 'interest', 'earned',
  'payment', 'deposit', 'direct', 'dep', 'credit', 'transfer', 'xfer', 'bank', 'and', 'for', 'to']);

/** The grouping key for a payer: the first few distinctive words of its name,
 *  without amounts or reference numbers that change every deposit. */
export function payerKey(description) {
  const words = payerName(description).toLowerCase()
    .replace(/\$?[\d,.]+/g, ' ')
    .replace(/[^a-z& ]+/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 1 && !GENERIC.has(w));
  return words.slice(0, 3).join(' ') || payerName(description).toLowerCase();
}

/** Payroll deposits split into base salary and what each carries on top —
 *  commission, mostly, which arrives inside the paycheck rather than as its
 *  own deposit. Base is the typical plain paycheck: the median of the last
 *  three mid-month deposits (paid on or before the 20th, which carry no
 *  commission) up to that date, so a raise moves it within a couple of months
 *  and one mid-month bonus doesn't.
 *  rows: [{ t, date, amount }] → oldest first, [{ t, date, key, amount, base, commission, typical }] */
export function splitPaychecks(rows) {
  const mids = [];
  return [...rows].sort((a, b) => a.date - b.date).map(r => {
    if (r.date.getDate() <= 20) mids.push(r.amount);
    const typical = mids.length ? median(mids.slice(-3)) : r.amount;
    let base = Math.min(r.amount, typical);
    if (r.amount - base < NOISE) base = r.amount;
    return { t: r.t, date: r.date, key: r.key || monthKeyFor(r.date), amount: r.amount, base: round2(base), commission: round2(r.amount - base), typical: round2(typical) };
  });
}

/** How much of a pre-tax commission lands in the account: what the month-end
 *  paychecks carried above base, over what the tracker says they paid, across
 *  the last `months` pay months that have both. null without any. */
export function commissionTakeHome(paychecks, payouts, today = new Date(), months = 12) {
  const since = monthKeysEnding(monthKeyFor(today), months + 1)[0];
  let carried = 0;
  let preTax = 0;
  for (const p of payouts || []) {
    if (p.payMonth < since || !(p.amount > 0)) continue;
    const got = (paychecks || []).filter(c => (c.date ? monthKeyFor(c.date) : c.key) === p.payMonth).reduce((s, c) => s + c.commission, 0);
    if (!got) continue;
    carried += got;
    preTax += p.amount;
  }
  if (!preTax) return null;
  return Math.min(0.95, Math.max(0.3, carried / preTax));
}

/**
 * What's still to come from payroll, this month and the next `ahead`: base
 * salary for each paycheck not yet in (mid-month and month-end), and the
 * commission each month-end paycheck should carry, after tax.
 * @param paychecks  splitPaychecks output
 * @param payouts    commission still to be paid (lib/commissions expectedPayouts)
 * @returns { months: [{ key, paychecks, base, commission, commissionPreTax, projected }], upcoming }
 *          upcoming = the payouts not yet paid, with `takeHome` on each
 */
export function forecastPayroll({ paychecks, payouts, takeHome, today = new Date(), ahead = 6 }) {
  const nowKey = monthKeyFor(today);
  const rate = takeHome ?? DEFAULT_TAKE_HOME;
  const thisMonth = (paychecks || []).filter(p => monthKeyFor(p.date) === nowKey);
  const endIn = thisMonth.some(p => p.date.getDate() > 20);
  const midIn = thisMonth.some(p => p.date.getDate() <= 20);
  const upcoming = (payouts || [])
    .filter(p => p.payMonth > nowKey || (p.payMonth === nowKey && !endIn))
    .map(p => ({ ...p, takeHome: round2(p.amount * rate) }));
  const last = paychecks?.length ? paychecks[paychecks.length - 1] : null;
  // No payroll in the last two months: the job's gone, or never was.
  const employed = last && last.key >= monthKeysEnding(nowKey, 3)[0];
  const base = employed ? last.typical : 0;
  const [y, m] = nowKey.split('-').map(Number);
  const endKey = `${y + Math.floor((m - 1 + ahead) / 12)}-${String(((m - 1 + ahead) % 12) + 1).padStart(2, '0')}`;
  const months = monthKeysEnding(endKey, ahead + 1).map(key => {
    const slots = key === nowKey ? (midIn ? 0 : 1) + (endIn ? 0 : 1) : 2;
    const payout = upcoming.find(p => p.payMonth === key) || null;
    return {
      key,
      paychecks: employed ? slots : 0,
      base: round2(employed ? slots * base : 0),
      commission: payout ? payout.takeHome : 0,
      commissionPreTax: payout ? payout.amount : 0,
      projected: !!payout?.projected,
    };
  });
  return { months, upcoming };
}

/** How often a payer pays, from the gaps between deposits. */
export function cadenceOf(dates) {
  if (dates.length < 3) return null;
  const sorted = [...dates].sort((a, b) => a - b);
  const gaps = [];
  for (let i = 1; i < sorted.length; i++) gaps.push(Math.round((startOfDay(sorted[i]) - startOfDay(sorted[i - 1])) / DAY));
  const g = median(gaps);
  // Every two weeks is exactly 14 days apart; twice a month (the 15th and the
  // last day) wanders between 13 and 17, though its median can also be 14–15.
  const biweekly = gaps.filter(x => x === 14).length / gaps.length >= 0.6;
  const label = g <= 8 ? 'weekly'
    : g <= 17 ? (biweekly ? 'every two weeks' : 'twice a month')
      : g >= 26 && g <= 35 ? 'monthly'
        : g >= 80 && g <= 100 ? 'quarterly'
          : g >= 350 && g <= 380 ? 'yearly'
            : null;
  // Regular means most gaps sit near the median; otherwise it's just a guess.
  const steady = gaps.filter(x => Math.abs(x - g) <= Math.max(3, g * 0.2)).length / gaps.length >= 0.6;
  return label && steady ? { label, days: g } : { label: 'irregular', days: g };
}

/**
 * @param transactions      the ledger (already categorised by the app)
 * @param incomeCategories  Set or array of category names in the Income bucket
 * @param monthKeys         the window, oldest first; the last may be in progress
 * @param today
 * @param includeInvestment  count dividends and interest as income, under
 *                           INVESTMENT_SOURCE, rather than reporting them apart
 */
export function computeIncome({ transactions, incomeCategories, monthKeys, today = new Date(), includeInvestment = false }) {
  const incomeSet = incomeCategorySet(incomeCategories);
  const usingDefaults = ![...(incomeCategories || [])].some(c => !MOVING.has(String(c).toLowerCase()));
  const nowKey = monthKeyFor(today);
  const inWindow = new Set(monthKeys);
  const first = monthKeys[0];
  // The prior period is as many complete months as the window holds, ending
  // the month before it starts — so "vs prior" compares like with like.
  const completeKeys = monthKeys.filter(k => k !== nowKey).length;
  const priorKeys = first && completeKeys ? monthKeysEnding(monthKeysEnding(first, 2)[0], completeKeys) : [];
  const inPrior = new Set(priorKeys);

  const income = [];
  const credits = [];
  const investment = [];
  let priorTotal = 0;
  const yearAgo = {};  // monthKey (shifted +12) -> total, for same-month-last-year
  const allIncomeByMonth = {};
  const payroll = [];
  for (const t of transactions || []) {
    const amount = Number(t.amount);
    if (!(amount > 0) || !t.date) continue;
    const cat = String(t.category || '').toLowerCase();
    if (MOVING.has(cat)) continue;
    const key = cashFlowMonthKey(t);
    if (!key) continue;
    const inBucket = incomeSet.has(cat);
    const isIncome = inBucket || isRentReceived(t);
    const isInvestment = isIncome && isInvestmentIncome(t);
    if (isInvestment && !includeInvestment) {
      const date = new Date(t.date);
      if (inWindow.has(key) && !isNaN(date)) investment.push({ t, date, key, amount });
      continue;
    }
    if (isIncome) {
      allIncomeByMonth[key] = (allIncomeByMonth[key] || 0) + amount;
      if (inPrior.has(key)) priorTotal += amount;
      // The month it reports in is `key`; which payday it was is the day it posted.
      const date = postedDate(t);
      if (isPayroll(t) && date) payroll.push({ t, date, key, amount });
    }
    if (!inWindow.has(key)) continue;
    const date = new Date(t.date);
    if (isNaN(date)) continue;
    const row = { t, date, key, amount, rent: !inBucket && isIncome, investment: isInvestment };
    (isIncome ? income : credits).push(row);
  }
  for (const k of monthKeys) {
    const [y, m] = k.split('-').map(Number);
    yearAgo[k] = round2(allIncomeByMonth[`${y - 1}-${String(m).padStart(2, '0')}`] || 0);
  }

  const paychecks = splitPaychecks(payroll);
  const splitOf = new Map(paychecks.map(p => [p.t, p]));

  // Sources: category › subcategory.
  const sourceOf = r => {
    if (r.investment) return INVESTMENT_SOURCE;
    if (r.rent) return RENT_SOURCE;
    const cat = r.t.category || 'Income';
    return r.t.subcategory ? `${cat} › ${r.t.subcategory}` : cat;
  };
  const sourceTotals = {};
  for (const r of income) sourceTotals[sourceOf(r)] = (sourceTotals[sourceOf(r)] || 0) + r.amount;
  const sourceOrder = Object.entries(sourceTotals).sort((a, b) => b[1] - a[1]).map(([s]) => s);

  const months = monthKeys.map(key => {
    const rows = income.filter(r => r.key === key);
    const bySource = {};
    for (const r of rows) bySource[sourceOf(r)] = round2((bySource[sourceOf(r)] || 0) + r.amount);
    const creditTotal = round2(credits.filter(r => r.key === key).reduce((s, r) => s + r.amount, 0));
    const investmentTotal = round2(investment.filter(r => r.key === key).reduce((s, r) => s + r.amount, 0));
    const total = round2(rows.reduce((s, r) => s + r.amount, 0));
    // Base salary, commission, and everything else (by source).
    const parts = { base: 0, commission: 0, other: 0 };
    const otherBySource = {};
    for (const r of rows) {
      const p = splitOf.get(r.t);
      if (p) { parts.base += p.base; parts.commission += p.commission; continue; }
      parts.other += r.amount;
      otherBySource[sourceOf(r)] = round2((otherBySource[sourceOf(r)] || 0) + r.amount);
    }
    for (const k of Object.keys(parts)) parts[k] = round2(parts[k]);
    return {
      key,
      total,
      bySource,
      parts,
      otherBySource,
      credits: creditTotal,
      investmentIncome: investmentTotal,
      cashFlowIncome: round2(total + creditTotal + investmentTotal),
      lastYear: yearAgo[key],
      partial: key === nowKey,
      count: rows.length,
    };
  });
  const complete = months.filter(m => !m.partial);

  // Payers within each source.
  const payers = {};
  for (const r of income) {
    const k = `${sourceOf(r)}|${payerKey(r.t.description)}`;
    (payers[k] ||= { source: sourceOf(r), key: payerKey(r.t.description), rows: [] }).rows.push(r);
  }
  const payerList = Object.values(payers).map(p => {
    p.rows.sort((a, b) => a.date - b.date);
    const names = {};
    for (const r of p.rows) names[payerName(r.t.description)] = (names[payerName(r.t.description)] || 0) + 1;
    const name = Object.entries(names).sort((a, b) => b[1] - a[1])[0][0];
    const cadence = cadenceOf(p.rows.map(r => r.date));
    const last = p.rows[p.rows.length - 1];
    const typical = round2(median(p.rows.slice(-6).map(r => r.amount)));
    let nextExpected = null;
    if (cadence && cadence.label !== 'irregular') {
      nextExpected = new Date(startOfDay(last.date).getTime() + cadence.days * DAY);
      // A payer that has missed two cycles has probably stopped.
      if (startOfDay(today) - nextExpected > cadence.days * DAY) nextExpected = null;
    }
    return {
      source: p.source,
      name,
      total: round2(p.rows.reduce((s, r) => s + r.amount, 0)),
      count: p.rows.length,
      last: last.date,
      lastAmount: last.amount,
      typical,
      cadence,
      nextExpected,
      accounts: [...new Set(p.rows.map(r => r.t.account).filter(Boolean))],
      // Paid through payroll (base + commission) rather than "other income".
      payroll: p.rows.some(r => splitOf.has(r.t)),
    };
  }).sort((a, b) => b.total - a.total);

  const total = round2(income.reduce((s, r) => s + r.amount, 0));
  const completeTotal = round2(complete.reduce((s, m) => s + m.total, 0));
  const sources = sourceOrder.map(source => {
    const mine = payerList.filter(p => p.source === source);
    const t = round2(sourceTotals[source]);
    return {
      source,
      total: t,
      share: total ? t / total : 0,
      count: mine.reduce((s, p) => s + p.count, 0),
      monthsPaid: months.filter(m => m.bySource[source]).length,
      avgPerMonth: complete.length ? round2(complete.reduce((s, m) => s + (m.bySource[source] || 0), 0) / complete.length) : 0,
      payers: mine,
    };
  });

  // The month in progress: what's arrived, and which regular payers are due.
  let current = null;
  const cur = months.find(m => m.partial);
  if (cur) {
    const [y, mo] = cur.key.split('-').map(Number);
    const monthEnd = new Date(y, mo, 0);
    const due = payerList
      .filter(p => p.nextExpected && p.nextExpected <= monthEnd && p.nextExpected >= new Date(y, mo - 1, 1))
      .map(p => ({ name: p.name, source: p.source, date: p.nextExpected, amount: p.typical }));
    const expected = round2(due.reduce((s, d) => s + d.amount, 0));
    current = { key: cur.key, received: cur.total, due, expected, projected: round2(cur.total + expected) };
  }

  const best = complete.reduce((b, m) => (!b || m.total > b.total ? m : b), null);
  const latest = complete[complete.length - 1] || null;
  const avg = complete.length ? round2(completeTotal / complete.length) : 0;

  return {
    months,
    sources,
    sourceOrder,
    payers: payerList,
    deposits: [...income].sort((a, b) => b.date - a.date).map(r => ({
      date: r.date, description: r.t.description, source: sourceOf(r), account: r.t.account, amount: r.amount,
      payroll: splitOf.has(r.t),
    })),
    credits: {
      total: round2(credits.reduce((s, r) => s + r.amount, 0)),
      top: [...credits].sort((a, b) => b.amount - a.amount).slice(0, 8).map(r => ({
        date: r.date, description: r.t.description, category: r.t.category || 'Uncategorized', amount: r.amount,
      })),
      count: credits.length,
    },
    investmentIncome: {
      total: round2(investment.reduce((s, r) => s + r.amount, 0)),
      top: [...investment].sort((a, b) => b.date - a.date).slice(0, 12).map(r => ({
        date: r.date, description: r.t.description, category: r.t.subcategory ? `${r.t.category} › ${r.t.subcategory}` : (r.t.category || 'Income'), amount: r.amount,
      })),
      count: investment.length,
    },
    summary: {
      total,
      completeTotal,
      avgPerMonth: avg,
      completeCount: complete.length,
      prior: round2(priorTotal),
      change: priorTotal > 0 ? (completeTotal - priorTotal) / priorTotal : null,
      best: best && best.total > 0 ? { key: best.key, total: best.total } : null,
      latest: latest ? { key: latest.key, total: latest.total, vsAvg: avg ? (latest.total - avg) / avg : null, lastYear: latest.lastYear } : null,
      categories: [...incomeSet],
      usingDefaults,
    },
    current,
    paychecks,
  };
}
