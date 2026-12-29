/* Pure summary computation — usable from both the client (preview) and the
   Vercel Function (actual send). No React, no DOM, no localStorage access.

   Input:  { transactions, rangeStart, rangeEnd }  (ISO date strings, inclusive)
   Output: a plain object describing the summary so rendering is separate. */

import { rangeWindows, spendByWindow, bandsFor, seriesFor } from './normalRange.js';
import { findSuboptimalCharges, detectCardKey, CARD_LABELS } from './cardRewards.js';
import { summarizeCardPromos, SEED_PROMOS } from './cardPromos.js';
import { computeOvershot, monthsSpanned, monthKeyFor, incomeBuckets, expectedIncomeMonths } from './overshot.js';
import { computeIncome, monthKeysEnding } from './income.js';
import { projectedMonth, expectedIncomeSchedule } from './overIncomeAlert.js';

function parseDate(v) {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d) ? null : d;
}

function fmt(n) {
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Returns the ISO date (YYYY-MM-DD) for the Monday that begins the week
 *  containing `d`, treating Mon as the first day. */
export function weekStart(d) {
  const date = new Date(d);
  const dow = date.getDay(); // 0=Sun..6=Sat
  const daysSinceMon = (dow + 6) % 7;
  date.setDate(date.getDate() - daysSinceMon);
  date.setHours(0, 0, 0, 0);
  return date;
}

/** The Mon..Sun window that ended most recently before `asOf` (default now). */
export function lastCompletedWeek(asOf = new Date()) {
  const thisMon = weekStart(asOf);
  const lastMon = new Date(thisMon);
  lastMon.setDate(lastMon.getDate() - 7);
  const lastSun = new Date(thisMon);
  lastSun.setDate(lastSun.getDate() - 1);
  lastSun.setHours(23, 59, 59, 999);
  return { start: lastMon, end: lastSun };
}

function withinRange(t, start, end) {
  const d = parseDate(t.date);
  if (!d) return false;
  return d >= start && d <= end;
}

// Rent — by category/subcategory, or a whole-word "rent" in the description on
// either side (paid or received). Mirrors isRentIncome in cashflowExport.js but
// without the sign restriction, so rent is kept out of spend both ways. The
// \brent\b match avoids firing on "parent" etc. Catches rows that imported
// uncategorized, e.g. a Zelle 'payment ... for "rent"'.
function isRent(t) {
  if ((t.subcategory || '').trim().toLowerCase() === 'rent') return true;
  if ((t.category || '').trim().toLowerCase() === 'rent') return true;
  const desc = `${t.description || ''} ${t.fullDescription || ''}`.toLowerCase();
  return /\brent\b/.test(desc);
}

// Credit-card payments — by category, or by the bank's payment descriptions when
// the row imported uncategorized (e.g. "Chase Credit Crd Des:autopay…",
// "Automatic Payment - Thank You"). These move money between the user's own
// accounts, so they are not spending.
function isCardPayment(t) {
  const cat = (t.category || '').toLowerCase();
  if (cat === 'credit card payment' || cat === 'credit card payments') return true;
  const desc = `${t.description || ''} ${t.fullDescription || ''}`.toLowerCase();
  if (/credit crd/.test(desc)) return true;
  if (/credit card/.test(desc)) return true;
  if (/automatic payment\s*-?\s*thank/.test(desc)) return true;
  return false;
}

// Mirrors the exclusion list used elsewhere (e.g. CashFlowPage): transfers,
// credit-card payments, and rent shuffle money around and are not real spending.
function isTransferLike(t) {
  if ((t.category || '').toLowerCase() === 'transfer') return true;
  if (isCardPayment(t)) return true;
  if (isRent(t)) return true;
  return false;
}

// Strict category-only card-payment test for the cadence projection below, which
// keys off genuine "Credit Card Payment" rows on the card account.
function isCreditCardPayment(t) {
  const cat = (t.category || '').toLowerCase();
  return cat === 'credit card payment' || cat === 'credit card payments';
}

/** From the full transaction history, project the next upcoming credit card
 *  payment per card. Uses the inflow side of CC payments (positive amount on
 *  the card account) so each card is keyed by its own account name. Cadence
 *  is inferred from the average gap between payments, defaulting to monthly.
 *  The projected date is rolled forward until it is on or after `asOf`. */
export function upcomingCardPayments({ transactions, asOf = new Date() }) {
  const byCard = new Map();
  for (const t of transactions || []) {
    if (!isCreditCardPayment(t)) continue;
    if (!(t.amount > 0)) continue; // inflow on the card account
    const d = parseDate(t.date);
    if (!d) continue;
    const key = (t.account || '').trim();
    if (!key) continue;
    const bucket = byCard.get(key) || { card: t.account, dates: [], amounts: [] };
    bucket.dates.push(d);
    bucket.amounts.push(Math.abs(t.amount));
    byCard.set(key, bucket);
  }

  const results = [];
  for (const { card, dates, amounts } of byCard.values()) {
    dates.sort((a, b) => a - b);
    const last = dates[dates.length - 1];

    // Cadence in days: average gap between payments, or 30 if only one sample.
    let cadenceDays = 30;
    if (dates.length >= 2) {
      const totalDays = (dates[dates.length - 1] - dates[0]) / 86400000;
      cadenceDays = totalDays / (dates.length - 1);
    }
    const intervalMs = Math.max(1, Math.round(cadenceDays)) * 86400000;

    let next = new Date(last.getTime() + intervalMs);
    while (next < asOf) next = new Date(next.getTime() + intervalMs);

    const lastAmount = amounts[amounts.length - 1];
    const avgAmount = amounts.reduce((s, a) => s + a, 0) / amounts.length;

    results.push({
      card,
      lastDate: last.toISOString(),
      nextDate: next.toISOString(),
      lastAmount,
      avgAmount,
      occurrences: dates.length,
      cadenceDays: Math.round(cadenceDays),
    });
  }

  results.sort((a, b) => new Date(a.nextDate) - new Date(b.nextDate));
  return results;
}

/** This month vs. last month cumulative daily spend through `asOf`. Mirrors
 *  the Overview page's monthCompare chart so the weekly email shows the same
 *  "am I outpacing last month at this point in the cycle?" view. Skips
 *  transfers, credit-card payments, rent, investments, and retirement
 *  contributions to keep the definition of "spend" consistent with Cash Flow. */
export function monthCompare({ transactions, asOf = new Date() }) {
  const SKIP_CATS = new Set([
    'transfer',
    'credit card payment',
    'credit card payments',
    'investments',
    'retirement',
  ]);

  const thisYear = asOf.getFullYear();
  const thisMonth = asOf.getMonth();
  const today = asOf.getDate();
  const lastDate = new Date(thisYear, thisMonth, 0); // last day of prev month
  const lastYear = lastDate.getFullYear();
  const lastMonth = lastDate.getMonth();
  const lastMonthDays = lastDate.getDate();
  const thisMonthDays = new Date(thisYear, thisMonth + 1, 0).getDate();

  const dailyThis = new Array(thisMonthDays + 1).fill(0);
  const dailyLast = new Array(lastMonthDays + 1).fill(0);

  // Trailing 12 complete months (prior to the current month), keyed "year-month".
  // We accumulate per-day spend for each so we can draw a "typical month"
  // (12-month average) cumulative line alongside this/last month.
  const TRAILING = 12;
  const trailingKeys = new Set();
  for (let i = 1; i <= TRAILING; i++) {
    const d = new Date(thisYear, thisMonth - i, 1);
    trailingKeys.add(`${d.getFullYear()}-${d.getMonth()}`);
  }
  const trailingDaily = new Map(); // key -> number[] indexed by day (1..31)

  for (const t of (transactions || [])) {
    if (!t.date || !(t.amount < 0)) continue;
    const cat = (t.category || '').toLowerCase();
    if (SKIP_CATS.has(cat)) continue;
    if (isRent(t) || isCardPayment(t)) continue;
    const d = parseDate(t.date);
    if (!d) continue;
    const y = d.getFullYear();
    const m = d.getMonth();
    const day = d.getDate();
    const amt = Math.abs(t.amount);
    if (y === thisYear && m === thisMonth && day <= thisMonthDays) {
      dailyThis[day] += amt;
    } else if (y === lastYear && m === lastMonth && day <= lastMonthDays) {
      dailyLast[day] += amt;
    }
    const mKey = `${y}-${m}`;
    if (trailingKeys.has(mKey)) {
      let arr = trailingDaily.get(mKey);
      if (!arr) { arr = new Array(32).fill(0); trailingDaily.set(mKey, arr); }
      arr[day] += amt;
    }
  }

  const cumThis = new Array(today + 1).fill(0);
  for (let i = 1; i <= today; i++) cumThis[i] = cumThis[i - 1] + dailyThis[i];
  const cumLast = new Array(lastMonthDays + 1).fill(0);
  for (let i = 1; i <= lastMonthDays; i++) cumLast[i] = cumLast[i - 1] + dailyLast[i];

  // 12-month "typical month" cumulative curve: average each day-of-month's
  // spend across the trailing months that have data (a month counts toward a
  // given day only if it's long enough to have that day), then cumulate.
  const sumByDom = new Array(32).fill(0);
  const countByDom = new Array(32).fill(0);
  for (const [key, arr] of trailingDaily) {
    const [yy, mm] = key.split('-').map(Number);
    const dim = new Date(yy, mm + 1, 0).getDate();
    for (let dd = 1; dd <= dim; dd++) {
      sumByDom[dd] += arr[dd];
      countByDom[dd] += 1;
    }
  }
  const avgMonths = trailingDaily.size;
  const avgCum = new Array(32).fill(0);
  for (let i = 1; i <= 31; i++) {
    const avgDay = countByDom[i] > 0 ? sumByDom[i] / countByDom[i] : 0;
    avgCum[i] = avgCum[i - 1] + avgDay;
  }
  // Furthest day the average curve has data for (so the UI knows where to stop).
  let avgDays = 0;
  for (let i = 1; i <= 31; i++) if (countByDom[i] > 0) avgDays = i;

  const thisTotalToDate = cumThis[today] || 0;
  const lastTotalSame = cumLast[Math.min(today, lastMonthDays)] || 0;
  const lastTotalFinal = cumLast[lastMonthDays] || 0;
  const paceDelta = thisTotalToDate - lastTotalSame;
  const thisMonthLabel = asOf.toLocaleDateString('en-US', { month: 'long' });
  const lastMonthLabel = lastDate.toLocaleDateString('en-US', { month: 'long' });

  return {
    thisMonthDays,
    lastMonthDays,
    today,
    dailyThis,
    dailyLast,
    cumThis,
    cumLast,
    avgCum,
    avgDays,
    avgMonths,
    thisTotalToDate,
    lastTotalSame,
    lastTotalFinal,
    paceDelta,
    thisMonthLabel,
    lastMonthLabel,
  };
}

/** This week's cumulative daily spend (Mon→today) vs a "normal" week — the
 *  average week across the trailing `lookbackWeeks` completed weeks. Same spend
 *  definition as monthCompare (skips transfers, card payments, rent,
 *  investments, retirement). Lets the user see "am I spending more than usual
 *  this week, at this point in the week?" Days are indexed 0=Mon..6=Sun. */
export function weekCompare({ transactions, asOf = new Date(), lookbackWeeks = 8 }) {
  const SKIP_CATS = new Set([
    'transfer',
    'credit card payment',
    'credit card payments',
    'investments',
    'retirement',
  ]);

  const thisMon = weekStart(asOf); // midnight Monday of the current week
  const todayIdx = (asOf.getDay() + 6) % 7; // 0=Mon..6=Sun
  const lastCompletedSun = new Date(thisMon.getTime() - 1); // Sun 23:59 before this week
  const windowStart = new Date(thisMon);
  windowStart.setDate(windowStart.getDate() - 7 * lookbackWeeks);

  const thisDaily = new Array(7).fill(0);
  const normalSum = new Array(7).fill(0);
  let earliest = null;

  for (const t of (transactions || [])) {
    if (!t.date) continue;
    const d = parseDate(t.date);
    if (!d) continue;
    if (!earliest || d < earliest) earliest = d;
    if (!(t.amount < 0)) continue;
    const cat = (t.category || '').toLowerCase();
    if (SKIP_CATS.has(cat)) continue;
    if (isRent(t) || isCardPayment(t)) continue;
    const amt = Math.abs(t.amount);
    const idx = (d.getDay() + 6) % 7;
    if (d >= thisMon && d <= asOf) {
      thisDaily[idx] += amt;
    } else if (d >= windowStart && d <= lastCompletedSun) {
      normalSum[idx] += amt;
    }
  }

  // How many completed weeks of history we actually have to average over, so a
  // short history isn't divided by the full lookback (which would understate
  // "normal"). At least 1 to avoid divide-by-zero.
  let weeksObserved = lookbackWeeks;
  if (earliest) {
    const earliestMon = weekStart(earliest);
    const available = Math.floor((lastCompletedSun.getTime() - earliestMon.getTime()) / (7 * 86400000)) + 1;
    weeksObserved = Math.max(1, Math.min(lookbackWeeks, available));
  }

  const dayLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  // Calendar date (M/D) for each weekday slot, so a chart axis can show when
  // "Mon…Sun" actually was rather than a generic weekday name.
  const dayDates = dayLabels.map((_, i) => {
    const d = new Date(thisMon);
    d.setDate(d.getDate() + i);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  });
  const normalDaily = normalSum.map(s => s / weeksObserved);

  // Cumulative curves. `thisCum` only runs through today (partial week).
  const thisCum = new Array(7).fill(0);
  for (let i = 0; i <= todayIdx; i++) thisCum[i] = (i ? thisCum[i - 1] : 0) + thisDaily[i];
  const normalCum = new Array(7).fill(0);
  for (let i = 0; i < 7; i++) normalCum[i] = (i ? normalCum[i - 1] : 0) + normalDaily[i];

  const thisTotalToDate = thisCum[todayIdx] || 0;
  const normalToSameDay = normalCum[todayIdx] || 0;
  const normalFull = normalCum[6] || 0;
  const paceDelta = thisTotalToDate - normalToSameDay;

  return {
    dayLabels,
    dayDates,
    todayIdx,
    thisCum,
    normalCum,
    thisTotalToDate,
    normalToSameDay,
    normalFull,
    paceDelta,
    weeksObserved,
  };
}

/** Categories currently spending above their normal range, mirroring the
 *  Budgets page "Normal Range Tracker": the last 30 days against the average
 *  of the three 30-day periods before it (counting only periods with spend),
 *  band = ±25% of that average, above range when the current window exceeds
 *  the high band. Both sides share ./normalRange.js so the email and the page
 *  cannot drift apart. Returns one entry per above-range category sorted by
 *  how far over, each with a six-window series for the sparkline. */
export function aboveRangeCategories({ transactions, asOf = new Date(), excludedCategories = [] }) {
  const excludedSet = new Set(excludedCategories || []);
  const windows = rangeWindows(asOf);
  const byCat = spendByWindow(transactions, {
    asOf,
    keyFor: t => (
      t.category && t.category !== 'Income' && !excludedSet.has(t.category) ? t.category : null
    ),
  });

  const result = [];
  for (const [cat, values] of byCat) {
    const { avg, high, current } = bandsFor(values);
    if (avg === 0) continue;
    if (current <= high) continue; // only above-range categories
    result.push({
      name: cat,
      avg,
      low: avg * 0.75,
      high,
      current,
      overBy: current - high,
      overPct: ((current - avg) / avg) * 100,
      series: seriesFor(values, windows),
    });
  }
  // Largest spender first. Ranking by how far over the band a category ran put
  // a $222 Venmo blip above a $2,372 travel month, which is not the order the
  // list reads in.
  result.sort((a, b) => b.current - a.current);
  return result;
}

/** Month-to-date trends through `weekEnd`, compared with the same MTD window
 *  in the prior month. Returns headline totals, the period label, and the top
 *  category movers ranked by absolute $ delta. */
export function monthlyTrends({ transactions, weekEnd }) {
  const y = weekEnd.getFullYear();
  const m = weekEnd.getMonth();
  const day = weekEnd.getDate();

  const monthStart = new Date(y, m, 1);
  const mtdEnd = new Date(y, m, day, 23, 59, 59, 999);

  const priorM = m === 0 ? 11 : m - 1;
  const priorY = m === 0 ? y - 1 : y;
  const priorMonthStart = new Date(priorY, priorM, 1);
  const priorMonthLastDay = new Date(priorY, priorM + 1, 0).getDate();
  const priorMtdEnd = new Date(priorY, priorM, Math.min(day, priorMonthLastDay), 23, 59, 59, 999);

  const monthLabel = monthStart.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

  const inWin = (t, s, e) => {
    if (isTransferLike(t)) return false;
    const d = parseDate(t.date);
    return d && d >= s && d <= e;
  };

  function expensesByCategory(txs) {
    const byCat = new Map();
    let total = 0;
    for (const t of txs) {
      if (t.amount >= 0) continue;
      const cat = t.category || 'Uncategorized';
      if (cat === 'Income') continue;
      const amt = Math.abs(t.amount);
      byCat.set(cat, (byCat.get(cat) || 0) + amt);
      total += amt;
    }
    return { byCat, total };
  }

  const cur = expensesByCategory((transactions || []).filter(t => inWin(t, monthStart, mtdEnd)));
  const prev = expensesByCategory((transactions || []).filter(t => inWin(t, priorMonthStart, priorMtdEnd)));

  const allCats = new Set([...cur.byCat.keys(), ...prev.byCat.keys()]);
  const movers = [];
  for (const cat of allCats) {
    const a = cur.byCat.get(cat) || 0;
    const b = prev.byCat.get(cat) || 0;
    const delta = a - b;
    if (Math.abs(delta) < 1) continue;
    const pct = b > 0 ? (delta / b) * 100 : null; // null → new this month
    movers.push({ name: cat, current: a, prior: b, delta, pct });
  }
  movers.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

  return {
    monthLabel,
    mtdRange: { start: monthStart.toISOString(), end: mtdEnd.toISOString() },
    priorMtdRange: { start: priorMonthStart.toISOString(), end: priorMtdEnd.toISOString() },
    mtdTotal: cur.total,
    priorMtdTotal: prev.total,
    mtdDelta: cur.total - prev.total,
    mtdPct: prev.total > 0 ? ((cur.total - prev.total) / prev.total) * 100 : null,
    topMovers: movers.slice(0, 5),
  };
}

/** Build a weekly summary object.
 *  `transactions` is the full transaction list; we filter to the given range.
 *  `accountNicknames` and `accountGroups` are optional maps applied to
 *  user-visible account names so the email matches the in-app naming.
 *  Group membership takes precedence over individual nicknames. */
/* Everything in the summary is anchored to the week being reported, not to the
   moment the mail happens to go out.

   These are different weeks whenever the two are more than a few hours apart,
   which is always: the cron sends on the user's chosen day, and the report
   covers the last *completed* Mon–Sun week. Defaulting `asOf` to `new Date()`
   meant the header said one week while the "This Week vs Normal" panel, the
   month comparison and the Above Normal Range section all described the day the
   mail was sent — an email could state a weekly total smaller than one of the
   top merchants it listed for that same week. `asOf` stays overridable so a
   caller can still ask what the world looked like at some other moment. */
const MONTH_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * The month in progress as the Overshot chart's hover card shows it: income
 * so far split into base salary, commission and other income, the income the
 * month is expected to bring (what's in plus the paychecks still due on the
 * pay schedule), and everything spent so far. Built from the same pieces as
 * that card, so the email and the page state the same figures.
 *
 * It reads the ledger as it stands at `today` — the moment the email is sent,
 * not the end of the week the rest of the email covers — because the card on
 * the page is always the month to date.
 *
 * @param commissions  the Commissions table, or null when it couldn't be read
 *                     (no commission still to come is then included, and it says so)
 * @returns null without a ledger, else
 *   { key, label, commissionsKnown, income, spending, net, over, gap,
 *     parts: { base, commission, other, otherBy: [{ category, amount }] },
 *     expected: null (no pay schedule) | { projected, stillDue, base, commission, other, over, gap, left } }
 */
export function monthSoFar({ transactions, incomeCategories = [], commissions = null, today = new Date() }) {
  if (!transactions?.length) return null;
  const keys = monthsSpanned(transactions, today).slice(-13);
  const { months } = computeOvershot({ transactions, monthKeys: keys, today });
  const month = months.find(m => m.partial);
  if (!month) return null;
  const { paychecks } = computeIncome({ transactions, incomeCategories, monthKeys: monthKeysEnding(monthKeyFor(today), 13), today });
  const parts = incomeBuckets({ months: [month], paychecks })[month.key];
  const sched = expectedIncomeSchedule({ transactions, incomeCategories, commissions: commissions || [], today });
  const rows = sched ? expectedIncomeMonths({ schedule: sched.schedule, deposits: sched.deposits, months: 6 }) : [];
  const proj = rows.length ? projectedMonth({ month, expected: rows }) : null;
  const due = rows.find(e => e.key === month.key) || null;
  const [y, m] = month.key.split('-').map(Number);
  return {
    key: month.key,
    label: `${MONTH_LONG[m - 1]} ${y}`,
    commissionsKnown: commissions != null,
    income: month.income,
    spending: month.spending,
    net: month.net,
    over: month.over,
    gap: month.gap,
    parts,
    expected: proj ? {
      projected: proj.projected,
      stillDue: proj.stillDue,
      base: due?.base || 0,
      commission: due?.commission || 0,
      other: due?.other || 0,
      over: proj.over,
      gap: proj.gap,
      left: Math.round((proj.projected - month.spending) * 100) / 100,
    } : null,
  };
}

export function buildWeeklySummary({ transactions, start, end, asOf = end, accountNicknames = {}, accountGroups = {}, rangeExcludedCategories = [], cardMap = {}, cardPromos = null, promoTags = null, incomeCategories = [], commissions = null, now = new Date() }) {
  const inRange = (transactions || []).filter(t => withinRange(t, start, end) && !isTransferLike(t));
  // Prior week of the same length for week-over-week comparison
  const spanMs = end.getTime() - start.getTime();
  const priorEnd = new Date(start.getTime() - 1);
  const priorStart = new Date(priorEnd.getTime() - spanMs);
  const prior = (transactions || []).filter(t => withinRange(t, priorStart, priorEnd) && !isTransferLike(t));

  const expenseTotal = inRange.reduce((s, t) => (t.amount < 0 ? s + Math.abs(t.amount) : s), 0);
  const priorTotal = prior.reduce((s, t) => (t.amount < 0 ? s + Math.abs(t.amount) : s), 0);
  const wowDelta = expenseTotal - priorTotal;
  const wowPct = priorTotal ? (wowDelta / priorTotal) * 100 : null;

  // Per-category totals (expenses only, ignore Income category)
  const byCat = new Map();
  for (const t of inRange) {
    if (t.amount >= 0) continue;
    const cat = (t.category || 'Uncategorized');
    if (cat === 'Income') continue;
    byCat.set(cat, (byCat.get(cat) || 0) + Math.abs(t.amount));
  }
  const topCategories = [...byCat.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, amount]) => ({ name, amount, pct: expenseTotal ? (amount / expenseTotal) * 100 : 0 }));
  // Uncategorized says nothing on its own: list what's in it, biggest first —
  // exactly the expenses its bar adds up.
  const uncatTop = topCategories.find(c => c.name === 'Uncategorized');
  if (uncatTop) {
    uncatTop.transactions = inRange
      .filter(t => t.amount < 0 && (t.category || 'Uncategorized') === 'Uncategorized')
      .sort((a, b) => a.amount - b.amount)
      .map(t => ({ date: t.date, description: t.description, account: t.account, amount: t.amount }));
  }

  // Top merchants by total spend (sum of absolute expense amounts)
  const byMerch = new Map();
  for (const t of inRange) {
    if (t.amount >= 0) continue;
    if ((t.category || '').toLowerCase() === 'rent') continue;
    const key = (t.description || '').trim().toLowerCase();
    if (!key) continue;
    const existing = byMerch.get(key) || { name: t.description, amount: 0, count: 0 };
    existing.amount += Math.abs(t.amount);
    existing.count += 1;
    byMerch.set(key, existing);
  }
  const topMerchants = [...byMerch.values()]
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 3);

  // Uncategorized transactions to triage
  const uncategorized = inRange
    .filter(t => !t.category || t.category === 'Uncategorized')
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));

  const upcomingPayments = upcomingCardPayments({ transactions, asOf });
  const nextCardPaymentRaw = upcomingPayments[0] || null;
  const nextCardPayment = nextCardPaymentRaw
    ? {
        ...nextCardPaymentRaw,
        card:
          accountGroups[nextCardPaymentRaw.card] ||
          accountNicknames[nextCardPaymentRaw.card] ||
          nextCardPaymentRaw.card,
      }
    : null;

  const trends = monthlyTrends({ transactions, weekEnd: end });
  const compare = monthCompare({ transactions, asOf });
  const week = weekCompare({ transactions, asOf });
  const aboveRange = aboveRangeCategories({ transactions, asOf, excludedCategories: rangeExcludedCategories });

  // Charges that went on the wrong card. Same 30-day window and same rate
  // table the Card Promotions tab uses, so the email can't claim a different
  // amount left on the table than the page does. Accounts the user hasn't
  // mapped fall back to name detection, exactly as the page does.
  const subCards = findSuboptimalCharges({
    transactions,
    asOf,
    days: 30,
    cardKeyFor: account => cardMap[account] || detectCardKey(account, accountNicknames[account]),
  });
  const suboptimalCards = {
    totalMissed: subCards.totalMissed,
    evaluatedCount: subCards.evaluatedCount,
    unknownCount: subCards.unknownAccounts.length,
    // Only the worst handful reach the email; the page has the full list.
    items: subCards.flagged.slice(0, 6).map(f => ({
      date: f.date,
      description: f.description,
      spend: f.spend,
      categoryLabel: f.categoryLabel,
      usedLabel: CARD_LABELS[f.usedKey] || f.usedKey,
      bestLabel: CARD_LABELS[f.bestKey] || f.bestKey,
      usedRate: f.usedRate,
      bestRate: f.bestRate,
      missed: f.missed,
    })),
    moreCount: Math.max(0, subCards.flagged.length - 6),
  };

  // Card credits and how much of each is still unclaimed. A null list means
  // the user has never touched the Card Promotions page, in which case they are
  // looking at the seed benefits and so should the email.
  const promoSummary = summarizeCardPromos({
    promos: Array.isArray(cardPromos) ? cardPromos : SEED_PROMOS,
    transactions,
    asOf,
    limit: 8,
    promoTags,
  });
  // Account names in the email follow the in-app naming, same as elsewhere.
  for (const item of promoSummary.items) {
    if (item.lastTransaction && item.lastTransaction.account) {
      const a = item.lastTransaction.account;
      item.lastTransaction.account = accountGroups[a] || accountNicknames[a] || a;
    }
  }

  return {
    range: { start: start.toISOString(), end: end.toISOString() },
    expenseTotal,
    priorTotal,
    wowDelta,
    wowPct,
    topCategories,
    topMerchants,
    uncategorized,
    transactionCount: inRange.length,
    uncategorizedCount: uncategorized.length,
    nextCardPayment,
    monthlyTrends: trends,
    monthCompare: compare,
    weekCompare: week,
    aboveRange,
    suboptimalCards,
    cardPromos: promoSummary,
    monthSoFar: monthSoFar({ transactions, incomeCategories, commissions, today: now }),
    fmt,
  };
}
