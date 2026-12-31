/* Card promotions — the credits and benefits a card gives back, and how much
   of each has actually been used.

   Extracted from CardPromosPage so the weekly email can report the same
   numbers the page shows. Pure: no React, no DOM, no localStorage, and every
   "now" arrives as an argument, so the Vercel Function and the tests can both
   ask what a promo looked like at a given moment. */

/* ── Seed data: Chase Sapphire Reserve benefits ── */
export const SEED_PROMOS = [
  {
    id: 'seed-csr-travel',
    card: 'Chase Sapphire Reserve',
    name: '$300 Annual Travel Credit',
    value: 300,
    used: 0,
    period: 'annual',
    matchSubcategory: 'Travel Credit',
    notes: 'Auto-applied to anything Chase codes as travel — NYC MTA, Citi Bike, rideshare, tolls, parking, hotels, airlines.',
    color: '#0058be',
  },
  {
    id: 'seed-csr-lyft',
    card: 'Chase Sapphire Reserve',
    name: '$10 Monthly Lyft Credit',
    value: 10,
    used: 0,
    period: 'monthly',
    notes: 'Through March 2027. Activated in Lyft app with Chase card set as default.',
    color: '#0058be',
  },
  {
    id: 'seed-csr-doordash',
    card: 'Chase Sapphire Reserve',
    name: 'DoorDash DashPass',
    value: 120,
    used: 0,
    period: 'annual',
    notes: 'Free DashPass membership through 2027, plus monthly dining/grocery credits.',
    color: '#0058be',
  },
  {
    id: 'seed-csr-global-entry',
    card: 'Chase Sapphire Reserve',
    name: 'Global Entry / TSA PreCheck',
    value: 120,
    used: 0,
    period: 'annual',
    notes: 'Up to $120 statement credit every 4 years for application fee.',
    color: '#0058be',
  },
  {
    id: 'seed-csr-pp',
    card: 'Chase Sapphire Reserve',
    name: 'Priority Pass Select',
    value: 469,
    used: 0,
    period: 'annual',
    notes: 'Complimentary Priority Pass lounge access (1,300+ airport lounges worldwide).',
    color: '#0058be',
  },
];

/** Inclusive start of the cycle a promo is currently in, or null for a
 *  one-time benefit (which has no window — once used, it stays used). */
export function periodWindowStart(period, asOf = new Date()) {
  const now = asOf instanceof Date ? asOf : new Date(asOf);
  if (period === 'weekly') {
    // Weeks start on Monday — getDay() is 0 for Sunday, so Sunday steps back six.
    const back = (now.getDay() + 6) % 7;
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
  }
  if (period === 'monthly') return new Date(now.getFullYear(), now.getMonth(), 1);
  if (period === 'quarterly') {
    const q = Math.floor(now.getMonth() / 3);
    return new Date(now.getFullYear(), q * 3, 1);
  }
  // Half-years run Jan–Jun and Jul–Dec, the way card issuers split a
  // semi-annual credit (Amex's Saks and hotel credits reset on Jul 1).
  if (period === 'semiannual') return new Date(now.getFullYear(), now.getMonth() < 6 ? 0 : 6, 1);
  if (period === 'annual') return new Date(now.getFullYear(), 0, 1);
  return null;
}

function parseISODate(s) {
  if (!s) return null;
  const d = new Date(String(s).slice(0, 10) + 'T00:00:00');
  return isNaN(d) ? null : d;
}

function parseDate(v) {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d) ? null : d;
}

/** A promo counts as manually completed only if it was marked within the
 *  CURRENT cycle — so a monthly credit ticked in July shows up unused again in
 *  August. One-time promos have no window, so they stay completed once marked. */
export function isPromoCompleted(p, asOf = new Date()) {
  if (!p || !p.completedAt) return false;
  const start = periodWindowStart(p.period, asOf);
  if (!start) return true;
  const d = parseISODate(p.completedAt);
  return d ? d >= start : true;
}

/** The cadences a benefit can renew on. Anything else is treated as one-time. */
export const PROMO_PERIODS = ['weekly', 'monthly', 'quarterly', 'semiannual', 'annual', 'one-time'];

/** How each cadence reads in a picker. Shared so the desktop table and the
 *  phone tab can't label the same promo two different ways. */
export const PROMO_PERIOD_LABELS = {
  weekly: 'Weekly', monthly: 'Monthly', quarterly: 'Quarterly', semiannual: 'Semi-annually', annual: 'Annually', 'one-time': 'One-time',
};

export function isRecurringPeriod(period) {
  return period === 'weekly' || period === 'monthly' || period === 'quarterly' || period === 'semiannual' || period === 'annual';
}

/** Add one period to a date, clamping the day so a cycle anchored on the 31st
 *  lands on the 30th (or the 28th) rather than skidding into the next month —
 *  Jan 31 + 1 month is Feb 28, not Mar 3. */
function addPeriod(date, period) {
  const d = new Date(date);
  if (period === 'weekly') {
    d.setDate(d.getDate() + 7);
    return d;
  }
  const day = d.getDate();
  const months = period === 'monthly' ? 1 : period === 'quarterly' ? 3 : period === 'semiannual' ? 6 : 12;
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDay));
  return d;
}

const isoDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function startOfDay(v) {
  const d = v instanceof Date ? new Date(v) : new Date(v);
  if (isNaN(d)) return null;
  d.setHours(0, 0, 0, 0);
  return d;
}

/** When this benefit next refreshes — the day the allowance goes back to full.
 *
 *  An explicit `renewsOn` is treated as an anniversary rather than a one-off
 *  date: a card whose travel credit resets on the account anniversary keeps
 *  resetting on it, so a date that has already passed rolls forward by the
 *  period instead of showing as overdue forever. Without one, the reset is the
 *  start of the next calendar cycle, which is how `periodWindowStart` already
 *  decides what "used this cycle" means — the two have to agree or the table
 *  would show a credit refilling on a day the usage number ignores.
 *
 *  One-time benefits have no cycle, so they get a next date only when one was
 *  set by hand — and that date is returned as-is, past or future. */
export function nextResetDate(promo, asOf = new Date()) {
  const period = (promo && promo.period) || 'one-time';
  const anchor = parseISODate(promo && promo.renewsOn);
  if (!isRecurringPeriod(period)) {
    // A one-time benefit never refills, so there is no cycle to derive from —
    // but a date set by hand still answers "when is the next one": Global Entry
    // comes round every four years, which is no period this app models. Shown
    // exactly as given, never rolled forward, because nothing says how far.
    return anchor || null;
  }
  const today = startOfDay(asOf);
  if (anchor) {
    let d = anchor;
    if (period === 'weekly' && d < today) {
      // Jump straight to the right week instead of stepping one at a time.
      const weeks = Math.ceil(Math.round((today - d) / 86400000) / 7);
      d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + weeks * 7);
    }
    // A far-past anniversary would otherwise spin here; 600 periods is longer
    // than any real card has existed.
    for (let i = 0; i < 600 && d < today; i++) d = addPeriod(d, period);
    return d;
  }
  const start = periodWindowStart(period, asOf);
  return start ? addPeriod(start, period) : null;
}

/** When this benefit was last touched, and how we know.
 *
 *  Two different kinds of evidence, and the checkbox wins: ticking a benefit
 *  off by hand is a statement about the benefit, while a matching charge is an
 *  inference from the ledger. Returns null when there is neither — a benefit
 *  nobody has used and nobody has tagged.
 *
 *  Unlike the "used" number this is not bounded to the current cycle: a monthly
 *  credit that went unused this month is exactly when the last-used date earns
 *  its place in the table. */
export function lastUsedFor(promo, transactions, promoTags, asOf = new Date()) {
  if (!promo) return null;
  const completedAt = parseISODate(promo.completedAt);
  if (completedAt && isPromoCompleted(promo, asOf)) {
    return { date: completedAt, source: 'completed', description: promo.completedNote || '', amount: 0 };
  }
  const last = matchingTransactions(promo, transactions, promoTags)[0] || null;
  if (last) {
    return {
      date: last._date,
      source: 'transaction',
      description: last.description || '',
      amount: Math.abs(Number(last.amount) || 0),
    };
  }
  // A completion stamped in an earlier cycle still answers "when did I last use
  // this", even though it no longer counts toward the current allowance.
  if (completedAt) return { date: completedAt, source: 'completed-prior', description: promo.completedNote || '', amount: 0 };
  return null;
}

function normalizeDesc(s) {
  return (s || '').toLowerCase().trim().replace(/[\s\-–—]+/g, ' ');
}

export function promoHasAutoMatch(p) {
  if (!p) return false;
  return !!((p.matchSubcategory || '').trim() || (p.matchCategory || '').trim() || (p.matchDescription || '').trim());
}

/** The promo a transaction has been tagged to by hand, or null.
 *  `promoTags` is a flat { [transactionId]: promoId } map. */
export function taggedPromoId(t, promoTags) {
  if (!t || !promoTags) return null;
  const id = t.transactionId;
  if (!id) return null;
  return promoTags[id] || null;
}

/** Whether the promo tracks itself from transactions at all — either from its
 *  match rules or because transactions have been tagged to it by hand. Only a
 *  promo with neither falls back to the manual "used" number. */
export function promoIsTracked(promo, promoTags) {
  if (!promo) return false;
  if (promoHasAutoMatch(promo)) return true;
  if (!promoTags) return false;
  for (const id in promoTags) {
    if (promoTags[id] === promo.id) return true;
  }
  return false;
}

/** How many transactions are hand-tagged to each promo id. */
export function promoTagCounts(promoTags) {
  const counts = {};
  for (const id in (promoTags || {})) {
    const promoId = promoTags[id];
    if (!promoId) continue;
    counts[promoId] = (counts[promoId] || 0) + 1;
  }
  return counts;
}

/** OR semantics across the three match fields: a transaction qualifies if it
 *  matches ANY of the populated criteria. Description match uses the same
 *  bidirectional contains check the auto-categorization rules use.
 *
 *  A hand-tag beats the rules in both directions: tagging a charge to a promo
 *  counts it there even with no match fields set, and keeps it out of every
 *  other promo whose rules would otherwise have claimed it. That's the point of
 *  tagging — one credit, one home. */
export function transactionMatchesPromo(t, promo, promoTags) {
  if (!t || !promo) return false;
  const tagged = taggedPromoId(t, promoTags);
  if (tagged) return tagged === promo.id;
  const wantSub = (promo.matchSubcategory || '').trim().toLowerCase();
  const wantCat = (promo.matchCategory || '').trim().toLowerCase();
  const wantDesc = normalizeDesc(promo.matchDescription);
  if (!wantSub && !wantCat && !wantDesc) return false;
  if (wantSub && (t.subcategory || '').toLowerCase() === wantSub) return true;
  if (wantCat && (t.category || '').toLowerCase() === wantCat) return true;
  if (wantDesc) {
    const txnDesc = normalizeDesc(t.description);
    const txnFull = normalizeDesc(t.fullDescription);
    if (txnDesc && (txnDesc.includes(wantDesc) || wantDesc.includes(txnDesc))) return true;
    if (txnFull && txnFull.includes(wantDesc)) return true;
  }
  return false;
}

/** Every transaction a promo's match rules claim, newest first, across all
 *  history — not just the current cycle. The cycle bound belongs to the
 *  "how much is used" question; "when did I last touch this benefit" is a
 *  different question and a monthly credit that went unused this month is
 *  exactly when the last-used date is worth seeing. */
export function matchingTransactions(promo, transactions, promoTags) {
  if (!promoIsTracked(promo, promoTags)) return [];
  const out = [];
  for (const t of transactions || []) {
    const amt = Number(t.amount) || 0;
    if (amt === 0) continue;
    if (!transactionMatchesPromo(t, promo, promoTags)) continue;
    const d = parseDate(t.date);
    if (!d) continue;
    out.push({ ...t, _date: d, _tagged: taggedPromoId(t, promoTags) === promo.id });
  }
  out.sort((a, b) => b._date - a._date);
  return out;
}

/** Spend counted against a promo in its current cycle, or null when the promo
 *  has no match rules and is therefore tracked by hand.
 *
 *  Absolute value on purpose, so the rule works in either direction: tag the
 *  original travel CHARGE (negative) to track redeemable spend, or tag the
 *  statement CREDIT (positive) to track the actual redemption. */
export function autoUsedForPromo(promo, transactions, asOf = new Date(), promoTags) {
  if (!promoIsTracked(promo, promoTags)) return null;
  if (!transactions || transactions.length === 0) return 0;
  const start = periodWindowStart(promo.period, asOf);
  let sum = 0;
  for (const t of transactions) {
    const amt = Number(t.amount) || 0;
    if (amt === 0) continue;
    if (start) {
      const d = parseDate(t.date);
      if (!d || d < start) continue;
    }
    if (!transactionMatchesPromo(t, promo, promoTags)) continue;
    sum += Math.abs(amt);
  }
  return sum;
}

/** How much of a promo is used, in the same priority order the page applies:
 *    1. manually marked complete this cycle → the full value
 *    2. auto-tracked from transactions when a match field is set
 *    3. the manual "used" number the user typed */
export function effectiveUsedFor(promo, transactions, asOf = new Date(), promoTags) {
  if (isPromoCompleted(promo, asOf)) return Number(promo.value) || 0;
  const auto = autoUsedForPromo(promo, transactions, asOf, promoTags);
  return auto != null ? auto : (Number(promo.used) || 0);
}

/** Roll the promo list up for reporting: per-promo progress with the most
 *  recent qualifying transaction, plus totals across everything.
 *
 *  `limit` caps how many promos come back in `items` (the rest are counted in
 *  `moreCount`), because this feeds an email and not a page. Promos are ranked
 *  by how much value is still on the table, so the ones worth acting on this
 *  week sort to the top and a fully-used credit doesn't crowd them out. */
export function summarizeCardPromos({ promos, transactions, asOf = new Date(), limit = 8, promoTags = null }) {
  const list = Array.isArray(promos) ? promos : [];
  const tagCounts = promoTagCounts(promoTags);
  const rows = list.map((p) => {
    const value = Number(p.value) || 0;
    const completed = isPromoCompleted(p, asOf);
    const used = effectiveUsedFor(p, transactions, asOf, promoTags);
    const matches = matchingTransactions(p, transactions, promoTags);
    const last = matches[0] || null;
    const cycleStart = periodWindowStart(p.period, asOf);
    const remaining = Math.max(0, value - Math.min(used, value));
    // The last day to use it this cycle: the day before it resets. A one-time
    // benefit with a date set by hand expires on that date; without one, never.
    const reset = nextResetDate(p, asOf);
    const expires = reset
      ? (isRecurringPeriod(p.period) ? new Date(reset.getFullYear(), reset.getMonth(), reset.getDate() - 1) : reset)
      : null;
    return {
      id: p.id,
      card: p.card || '',
      name: p.name || 'Untitled promo',
      period: p.period || 'one-time',
      color: p.color || null,
      value,
      used,
      // Never report more used than the promo is worth — a $300 credit with
      // $900 of matching travel is used up, not 300% used.
      remaining,
      completed,
      // Taken advantage of: marked done, or its value used up by charges.
      done: completed || (value > 0 && remaining <= 0),
      expires: expires ? isoDay(expires) : null,
      // The day it was ticked off, for "Marked done Sep 20" in the email.
      completedAt: completed ? (p.completedAt || null) : null,
      // Where it went, as typed when it was ticked off ("Delta flight to SFO").
      completedNote: completed ? (p.completedNote || null) : null,
      tracked: promoIsTracked(p, promoTags),
      matchCount: matches.length,
      taggedCount: tagCounts[p.id] || 0,
      lastTransaction: last
        ? {
            date: last._date.toISOString(),
            description: last.description || '',
            amount: Math.abs(Number(last.amount) || 0),
            account: last.account || '',
            // Whether that last hit counts toward the cycle showing above, so
            // the email can distinguish "used this month" from "last used in May".
            inCurrentCycle: cycleStart ? last._date >= cycleStart : true,
          }
        : null,
    };
  });

  const totalValue = rows.reduce((s, r) => s + r.value, 0);
  const totalUsed = rows.reduce((s, r) => s + Math.min(r.used, r.value), 0);

  // Not yet taken advantage of first, then what has been; each by when it
  // expires, soonest first (no expiry last), then the most left on the table.
  const ranked = [...rows].sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    if (a.expires !== b.expires) return !a.expires ? 1 : !b.expires ? -1 : a.expires < b.expires ? -1 : 1;
    if (b.remaining !== a.remaining) return b.remaining - a.remaining;
    return b.value - a.value;
  });
  // The next unused benefit to expire: the money most at risk.
  const nextExpiring = ranked.find(r => !r.done && r.expires) || null;

  return {
    totalValue,
    totalUsed,
    remaining: totalValue - totalUsed,
    pct: totalValue > 0 ? totalUsed / totalValue : 0,
    count: rows.length,
    completedCount: rows.filter(r => r.completed).length,
    items: ranked.slice(0, limit),
    nextExpiringId: nextExpiring ? nextExpiring.id : null,
    // Every unused benefit expiring that same day: a tie isn't settled by
    // whichever happened to sort first.
    nextExpiringIds: nextExpiring ? ranked.filter(r => !r.done && r.expires === nextExpiring.expires).map(r => r.id) : [],
    // The day the summary was worked out, for "in 18 days" beside each expiry.
    asOf: isoDay(asOf instanceof Date ? asOf : new Date(asOf)),
    moreCount: Math.max(0, ranked.length - limit),
  };
}

/* ── Usage history ──
   `completedAt`/`completedNote` say whether a benefit is done THIS cycle, and
   get cleared when it resets. `usageLog` is the record that outlives cycles:
   one entry per time a benefit was ticked off, so last year's lounge visits
   are still there after Reset Usage. `completedLogId` points at the entry the
   current completion wrote, so editing or reopening it touches that entry and
   not an older one. */

let logSeq = 0;
function newLogId() {
  logSeq += 1;
  return `use-${Date.now().toString(36)}-${logSeq}`;
}

/** Tick a benefit off: stamp the cycle fields and add a fresh history entry. */
export function markPromoDone(promo, { date, note = '' }) {
  const id = newLogId();
  const entry = { id, date, note: (note || '').trim(), amount: Number(promo.value) || 0 };
  return {
    ...promo,
    completedAt: date,
    completedNote: entry.note,
    completedLogId: id,
    usageLog: [...(promo.usageLog || []), entry],
  };
}

/** Untick: clears this cycle's completion and drops the entry it wrote. An
 *  untick is "I didn't actually use it", so it shouldn't linger in history. */
export function reopenPromo(promo) {
  const log = (promo.usageLog || []).filter(e => e.id !== promo.completedLogId);
  return { ...promo, completedAt: '', completedNote: '', completedLogId: '', completedStatus: '', usageLog: log };
}

/* ── Claim status ──
   Using a credit is two steps: you spend on the card, then the statement
   credit posts. `completedStatus` records which of those this cycle's
   completion has reached. Both count as used for the totals — the money is
   committed either way — but "spent" still wants a follow-up. A completion
   with no status predates the field, and was ticked off as done, so it reads
   as confirmed. */
export const PROMO_STATUSES = ['unused', 'spent', 'confirmed'];

export const PROMO_STATUS_LABELS = { unused: 'Not used', spent: 'Spent', confirmed: 'Confirmed' };

export function promoStatus(promo, asOf = new Date()) {
  if (!isPromoCompleted(promo, asOf)) return 'unused';
  return promo.completedStatus === 'spent' ? 'spent' : 'confirmed';
}

/** Move a benefit to `status`. Going from unused to either used state ticks it
 *  off (dated `date`, logged in its history); moving between spent and
 *  confirmed keeps the original date and history entry. */
export function setPromoStatus(promo, status, { date, asOf = new Date() } = {}) {
  if (status === 'unused') return isPromoCompleted(promo, asOf) ? reopenPromo(promo) : { ...promo, completedStatus: '' };
  const next = status === 'spent' ? 'spent' : 'confirmed';
  const base = isPromoCompleted(promo, asOf) ? promo : markPromoDone(promo, { date, note: '' });
  return { ...base, completedStatus: next };
}

/** After the Edit form changed completedAt/completedNote by hand, bring the
 *  history in line: update the entry the completion points at, add one if a
 *  completion was typed in fresh, or drop it if the date was cleared. */
export function syncCompletionLog(promo) {
  const log = promo.usageLog || [];
  const linked = promo.completedLogId && log.find(e => e.id === promo.completedLogId);
  if (!promo.completedAt) {
    if (!linked) return { ...promo, completedLogId: '' };
    return { ...promo, completedNote: '', completedLogId: '', usageLog: log.filter(e => e !== linked) };
  }
  if (linked) {
    return {
      ...promo,
      usageLog: log.map(e => e === linked ? { ...e, date: promo.completedAt, note: promo.completedNote || '' } : e),
    };
  }
  return markPromoDone(promo, { date: promo.completedAt, note: promo.completedNote || '' });
}

/** Remove one history entry. If it's the one backing the current completion,
 *  the benefit is reopened too, so the table and the history can't disagree. */
export function removeUsageEntry(promo, entryId) {
  if (entryId === promo.completedLogId || entryId === legacyEntryId(promo)) return reopenPromo(promo);
  return { ...promo, usageLog: (promo.usageLog || []).filter(e => e.id !== entryId) };
}

function legacyEntryId(promo) {
  return `legacy-${promo.id}`;
}

/** Every logged use across `promos`, newest first. A completion stamped before
 *  the log existed has no entry, so it's shown from completedAt instead. */
export function promoUsageHistory(promos) {
  const out = [];
  for (const p of promos || []) {
    const base = { promoId: p.id, promoName: p.name || 'Untitled promo', card: p.card || '', color: p.color || null };
    for (const e of p.usageLog || []) {
      if (!e || !e.date) continue;
      out.push({ ...base, id: e.id, date: e.date, note: e.note || '', amount: Number(e.amount) || 0 });
    }
    const linked = p.completedLogId && (p.usageLog || []).some(e => e.id === p.completedLogId);
    if (p.completedAt && !linked) {
      out.push({ ...base, id: legacyEntryId(p), date: p.completedAt, note: p.completedNote || '', amount: Number(p.value) || 0 });
    }
  }
  return out.sort((a, b) => String(b.date).localeCompare(String(a.date)) || a.promoName.localeCompare(b.promoName));
}

/* ── A year of benefits ──
   For Prep Day's Finance goals. The rest of this file asks about the cycle a
   benefit is in now; this asks how much of a whole year's worth was used, so a
   monthly credit is twelve chances and an annual one is a single one. */

const CYCLE_MONTHS = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12 };

/** The cycles that start in `year`, as inclusive ISO days. A one-time benefit
 *  has the whole year. */
function cyclesInYear(period, year) {
  const out = [];
  if (period === 'weekly') {
    const d = new Date(year, 0, 1);
    d.setDate(d.getDate() + ((8 - d.getDay()) % 7)); // the first Monday
    for (; d.getFullYear() === year; d.setDate(d.getDate() + 7)) {
      out.push({ from: isoDay(d), to: isoDay(new Date(year, d.getMonth(), d.getDate() + 6)) });
    }
    return out;
  }
  const step = CYCLE_MONTHS[period] || 12;
  for (let m = 0; m < 12; m += step) out.push({ from: isoDay(new Date(year, m, 1)), to: isoDay(new Date(year, m + step, 0)) });
  return out;
}

/** The day a benefit was added, for ones added on the page (`promo-<ms>`). */
function promoAddedOn(promo) {
  const m = /^promo-(\d{12,})$/.exec(String(promo.id));
  return m ? isoDay(new Date(Number(m[1]))) : null;
}

/**
 * Each benefit's use over `year`, as of `today` ('YYYY-MM-DD'):
 *   used / total  cycles used (a part-spent credit counts in part) of those the
 *                 year holds; `full` counts the ones used up
 *   done          nothing left to do right now: this cycle is used, or covered
 *   covered       paid for through `renewsOn`, after the year ends
 *   by            last day of the current cycle, null outside the year
 * Cycles before a benefit was added aren't counted, nor are benefits that had
 * nothing to use that year.
 */
export function cardBenefitsYear({ promos, transactions = [], promoTags = null, year, today }) {
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  return (Array.isArray(promos) ? promos : []).flatMap(p => {
    const period = isRecurringPeriod(p.period) ? p.period : 'one-time';
    const value = Number(p.value) || 0;
    const marks = promoUsageHistory([p]).map(e => String(e.date).slice(0, 10)).filter(d => d <= today);
    const charges = matchingTransactions(p, transactions, promoTags)
      .map(t => ({ date: isoDay(t._date), amount: Math.abs(Number(t.amount) || 0) })).filter(c => c.date <= today);
    const tracked = promoIsTracked(p, promoTags);
    const uses = [...marks, ...charges.map(c => c.date)].sort();
    const renewsOn = p.renewsOn ? String(p.renewsOn).slice(0, 10) : null;
    const base = {
      id: p.id, card: p.card || '', name: p.name || 'Untitled promo', period, value,
      lastUsed: uses.filter(d => d <= yearEnd).pop() || null, renewsOn: renewsOn > today ? renewsOn : null,
    };

    const before = marks.filter(d => d < yearStart).sort().pop();
    const usedInYear = uses.some(d => d >= yearStart && d <= yearEnd);
    if (before && !usedInYear) {
      if (renewsOn > yearEnd) return [{ ...base, used: 1, full: 1, total: 1, done: true, covered: true, by: null }];
      if (period === 'one-time' && !(renewsOn >= yearStart)) return [];
    }

    // With no sign of when it was added, only what's still ahead counts.
    const since = [promoAddedOn(p), uses[0]].filter(Boolean).sort()[0] || today;
    const cycles = cyclesInYear(period, year).filter(c => c.to >= since).map(c => {
      const inside = d => d >= c.from && d <= c.to;
      const current = inside(today);
      const spent = tracked
        ? charges.filter(x => inside(x.date)).reduce((s, x) => s + x.amount, 0)
        : current ? Number(p.used) || 0 : 0;
      const share = marks.some(inside) ? 1 : value > 0 ? Math.min(1, spent / value) : spent > 0 ? 1 : 0;
      return { ...c, share, current };
    });
    if (!cycles.length) return [];
    const now = cycles.find(c => c.current);
    return [{
      ...base,
      used: Math.round(cycles.reduce((s, c) => s + c.share, 0) * 100) / 100,
      full: cycles.filter(c => c.share >= 1).length,
      total: cycles.length,
      done: now ? now.share >= 1 : cycles.every(c => c.share >= 1),
      covered: false,
      by: now ? now.to : null,
    }];
  });
}
