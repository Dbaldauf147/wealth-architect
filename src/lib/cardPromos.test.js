import { describe, it, expect } from 'vitest';
import {
  periodWindowStart,
  isPromoCompleted,
  promoHasAutoMatch,
  transactionMatchesPromo,
  matchingTransactions,
  autoUsedForPromo,
  effectiveUsedFor,
  summarizeCardPromos,
  promoIsTracked,
  promoTagCounts,
  nextResetDate,
  lastUsedFor,
  markPromoDone,
  reopenPromo,
  syncCompletionLog,
  removeUsageEntry,
  promoUsageHistory,
  promoStatus,
  setPromoStatus,
  cardBenefitsYear,
} from './cardPromos.js';

// A fixed "now" so cycle boundaries are assertable: Tue 2026-08-25.
const NOW = new Date(2026, 7, 25);

const travelPromo = {
  id: 'travel',
  card: 'Chase Sapphire Reserve',
  name: '$300 Annual Travel Credit',
  value: 300,
  period: 'annual',
  matchSubcategory: 'Travel Credit',
};

const lyftPromo = {
  id: 'lyft',
  card: 'Chase Sapphire Reserve',
  name: '$10 Monthly Lyft Credit',
  value: 10,
  period: 'monthly',
  matchDescription: 'Lyft',
};

const manualPromo = {
  id: 'manual',
  card: 'Chase Sapphire Reserve',
  name: 'Priority Pass Select',
  value: 469,
  used: 100,
  period: 'annual',
};

describe('periodWindowStart', () => {
  it('starts monthly at the first of the month', () => {
    expect(periodWindowStart('monthly', NOW)).toEqual(new Date(2026, 7, 1));
  });

  it('starts quarterly at the first month of the quarter', () => {
    expect(periodWindowStart('quarterly', NOW)).toEqual(new Date(2026, 6, 1));
  });

  it('starts annual at January 1', () => {
    expect(periodWindowStart('annual', NOW)).toEqual(new Date(2026, 0, 1));
  });

  it('starts semi-annual at January 1 or July 1', () => {
    expect(periodWindowStart('semiannual', new Date(2026, 5, 30, 12))).toEqual(new Date(2026, 0, 1));
    expect(periodWindowStart('semiannual', new Date(2026, 6, 1, 0))).toEqual(new Date(2026, 6, 1));
    expect(periodWindowStart('semiannual', new Date(2026, 11, 31, 12))).toEqual(new Date(2026, 6, 1));
  });

  it('starts weekly on the Monday of the current week', () => {
    // 2026-08-13 is a Thursday; a Sunday belongs to the week that began six days earlier.
    expect(periodWindowStart('weekly', new Date(2026, 7, 13, 12))).toEqual(new Date(2026, 7, 10));
    expect(periodWindowStart('weekly', new Date(2026, 7, 16, 12))).toEqual(new Date(2026, 7, 10));
    expect(periodWindowStart('weekly', new Date(2026, 7, 10, 0))).toEqual(new Date(2026, 7, 10));
  });

  it('has no window for a one-time benefit', () => {
    expect(periodWindowStart('one-time', NOW)).toBeNull();
  });
});

describe('isPromoCompleted', () => {
  it('counts a mark made inside the current cycle', () => {
    expect(isPromoCompleted({ ...lyftPromo, completedAt: '2026-08-03' }, NOW)).toBe(true);
  });

  it('ignores a mark from a previous cycle', () => {
    // Ticked in July; August is a new month, so the credit is unused again.
    expect(isPromoCompleted({ ...lyftPromo, completedAt: '2026-07-30' }, NOW)).toBe(false);
  });

  it('keeps a one-time benefit completed forever', () => {
    const p = { id: 'x', period: 'one-time', value: 100, completedAt: '2019-01-01' };
    expect(isPromoCompleted(p, NOW)).toBe(true);
  });

  it('is false when never marked', () => {
    expect(isPromoCompleted(lyftPromo, NOW)).toBe(false);
  });
});

describe('transactionMatchesPromo', () => {
  it('matches on subcategory', () => {
    expect(transactionMatchesPromo({ subcategory: 'Travel Credit' }, travelPromo)).toBe(true);
  });

  it('matches a description in either direction', () => {
    expect(transactionMatchesPromo({ description: 'LYFT *RIDE 3PM' }, { matchDescription: 'lyft *ride 3pm' })).toBe(true);
    expect(transactionMatchesPromo({ description: 'Lyft' }, lyftPromo)).toBe(true);
  });

  it('falls back to the full description', () => {
    expect(transactionMatchesPromo({ description: 'PURCHASE', fullDescription: 'LYFT RIDE 0824' }, lyftPromo)).toBe(true);
  });

  it('does not match a promo with no rules at all', () => {
    expect(transactionMatchesPromo({ description: 'Lyft' }, manualPromo)).toBe(false);
    expect(promoHasAutoMatch(manualPromo)).toBe(false);
  });
});

describe('autoUsedForPromo', () => {
  const txns = [
    { date: '2026-08-10', description: 'Lyft ride', amount: -6 },
    { date: '2026-07-12', description: 'Lyft ride', amount: -9 },
    { date: '2026-08-14', description: 'Coffee', amount: -4 },
  ];

  it('only counts charges inside the current cycle', () => {
    expect(autoUsedForPromo(lyftPromo, txns, NOW)).toBe(6);
  });

  it('counts either sign, so a charge or a statement credit both track', () => {
    const credits = [{ date: '2026-08-10', description: 'Lyft credit', amount: 6 }];
    expect(autoUsedForPromo(lyftPromo, credits, NOW)).toBe(6);
  });

  it('returns null for a hand-tracked promo so the typed value wins', () => {
    expect(autoUsedForPromo(manualPromo, txns, NOW)).toBeNull();
    expect(effectiveUsedFor(manualPromo, txns, NOW)).toBe(100);
  });

  it('lets a completion mark override the transaction total', () => {
    const p = { ...lyftPromo, completedAt: '2026-08-02' };
    expect(effectiveUsedFor(p, txns, NOW)).toBe(10);
  });
});

describe('matchingTransactions', () => {
  const txns = [
    { date: '2026-07-12', description: 'Lyft ride', amount: -9 },
    { date: '2026-08-10', description: 'Lyft ride', amount: -6 },
    { date: '2026-08-14', description: 'Coffee', amount: -4 },
  ];

  it('returns matches newest first, reaching past the current cycle', () => {
    const found = matchingTransactions(lyftPromo, txns);
    expect(found).toHaveLength(2);
    expect(found[0].date).toBe('2026-08-10');
    expect(found[1].date).toBe('2026-07-12');
  });

  it('returns nothing for a promo with no match rules', () => {
    expect(matchingTransactions(manualPromo, txns)).toEqual([]);
  });
});

describe('summarizeCardPromos', () => {
  const txns = [
    { date: '2026-08-10', description: 'Lyft ride', amount: -6, account: 'CSR' },
    { date: '2026-03-02', description: 'Delta flight', subcategory: 'Travel Credit', amount: -220, account: 'CSR' },
  ];

  it('reports the most recent transaction per promo', () => {
    const s = summarizeCardPromos({ promos: [lyftPromo, travelPromo], transactions: txns, asOf: NOW });
    const lyft = s.items.find(i => i.id === 'lyft');
    expect(lyft.lastTransaction).toMatchObject({ description: 'Lyft ride', amount: 6, account: 'CSR' });
    expect(lyft.lastTransaction.inCurrentCycle).toBe(true);
  });

  it('flags a last charge that predates the current cycle', () => {
    // A monthly credit whose only hit was in March: used is 0 for August, but
    // the last-charge date still tells you when it was last touched.
    const marchOnly = [{ date: '2026-03-04', description: 'Lyft ride', amount: -8 }];
    const s = summarizeCardPromos({ promos: [lyftPromo], transactions: marchOnly, asOf: NOW });
    expect(s.items[0].used).toBe(0);
    expect(s.items[0].lastTransaction.inCurrentCycle).toBe(false);
  });

  it('reports no transaction for a hand-tracked promo', () => {
    const s = summarizeCardPromos({ promos: [manualPromo], transactions: txns, asOf: NOW });
    expect(s.items[0].lastTransaction).toBeNull();
    expect(s.items[0].tracked).toBe(false);
  });

  it('never counts more used than the promo is worth', () => {
    // $900 of matching travel against a $300 credit is used up, not 300%.
    const lots = [
      { date: '2026-02-01', subcategory: 'Travel Credit', amount: -500 },
      { date: '2026-04-01', subcategory: 'Travel Credit', amount: -400 },
    ];
    const s = summarizeCardPromos({ promos: [travelPromo], transactions: lots, asOf: NOW });
    expect(s.items[0].remaining).toBe(0);
    expect(s.totalUsed).toBe(300);
    expect(s.remaining).toBe(0);
  });

  it('puts what isn\'t used yet first, each group by when it expires, and caps the list', () => {
    // Aug 25: Lyft (monthly) expires Aug 31; the annual ones Dec 31, the
    // bigger amount left first on a tie. Travel is marked done, so it goes last.
    const done = { ...travelPromo, completedAt: '2026-08-01' };
    const s = summarizeCardPromos({ promos: [done, lyftPromo, manualPromo], transactions: [], asOf: NOW });
    expect(s.items.map(i => [i.id, i.done, i.expires])).toEqual([
      ['lyft', false, '2026-08-31'],
      ['manual', false, '2026-12-31'],
      ['travel', true, '2026-12-31'],
    ]);
    expect(s.nextExpiringId).toBe('lyft');
    expect(s.nextExpiringIds).toEqual(['lyft']);
    const capped = summarizeCardPromos({ promos: [done, lyftPromo, manualPromo], transactions: [], asOf: NOW, limit: 2 });
    expect(capped.items.map(i => i.id)).toEqual(['lyft', 'manual']);
    expect(capped.moreCount).toBe(1);
    expect(capped.count).toBe(3);
  });

  it('a one-time benefit expires on the date set by hand, or never', () => {
    const ge = { id: 'ge', name: 'Global Entry', value: 120, period: 'one-time', renewsOn: '2027-03-01' };
    const pp = { id: 'pp', name: 'Some perk', value: 50, period: 'one-time' };
    const s = summarizeCardPromos({ promos: [pp, ge], transactions: [], asOf: NOW });
    expect(s.items.map(i => [i.id, i.expires])).toEqual([['ge', '2027-03-01'], ['pp', null]]);
    expect(s.nextExpiringId).toBe('ge');
  });

  it('flags every unused benefit that shares the soonest expiry', () => {
    const s = summarizeCardPromos({ promos: [travelPromo, manualPromo], transactions: [], asOf: NOW });
    expect(s.nextExpiringIds.sort()).toEqual(['manual', 'travel']);
  });

  it('a benefit used up by charges counts as used', () => {
    const lots = [{ date: '2026-02-01', subcategory: 'Travel Credit', amount: -500 }];
    const s = summarizeCardPromos({ promos: [travelPromo, lyftPromo], transactions: lots, asOf: NOW });
    expect(s.items.map(i => [i.id, i.done])).toEqual([['lyft', false], ['travel', true]]);
  });

  it('totals value and remaining across every promo', () => {
    const s = summarizeCardPromos({ promos: [lyftPromo, travelPromo], transactions: txns, asOf: NOW });
    expect(s.totalValue).toBe(310);
    expect(s.totalUsed).toBe(226);
    expect(s.remaining).toBe(84);
  });

  it('handles an empty promo list without dividing by zero', () => {
    const s = summarizeCardPromos({ promos: [], transactions: txns, asOf: NOW });
    expect(s).toMatchObject({ totalValue: 0, totalUsed: 0, remaining: 0, pct: 0, count: 0, moreCount: 0 });
    expect(s.items).toEqual([]);
  });
});

/* ── Hand-tagging transactions to a promo ── */

describe('promo tags', () => {
  const hotel = { transactionId: 'txn-hotel', date: '2026-08-05', description: 'Hyatt Regency', amount: -450 };
  const coffee = { transactionId: 'txn-coffee', date: '2026-08-14', description: 'Coffee', amount: -4 };
  const lyft = { transactionId: 'txn-lyft', date: '2026-08-10', description: 'Lyft ride', amount: -6 };

  it('counts a tagged charge against a promo with no match rules at all', () => {
    const tags = { 'txn-hotel': 'manual' };
    expect(promoIsTracked(manualPromo, tags)).toBe(true);
    expect(autoUsedForPromo(manualPromo, [hotel, coffee], NOW, tags)).toBe(450);
    // The typed "used" value no longer applies once tags are doing the counting.
    expect(effectiveUsedFor(manualPromo, [hotel, coffee], NOW, tags)).toBe(450);
  });

  it('leaves an untagged promo on its typed value', () => {
    expect(promoIsTracked(manualPromo, {})).toBe(false);
    expect(effectiveUsedFor(manualPromo, [hotel], NOW, {})).toBe(100);
  });

  it('keeps a tagged transaction out of every other promo that would have claimed it', () => {
    const tags = { 'txn-lyft': 'manual' };
    // Lyft's description rule matches this charge, but the tag sends it elsewhere.
    expect(autoUsedForPromo(lyftPromo, [lyft], NOW, tags)).toBe(0);
    expect(autoUsedForPromo(manualPromo, [lyft], NOW, tags)).toBe(6);
  });

  it('still honours a promo\'s own rules for untagged transactions', () => {
    const tags = { 'txn-hotel': 'manual' };
    expect(autoUsedForPromo(lyftPromo, [lyft, hotel], NOW, tags)).toBe(6);
  });

  it('respects the cycle window for tagged charges too', () => {
    const old = { transactionId: 'txn-old', date: '2026-07-02', description: 'Lyft ride', amount: -8 };
    const tags = { 'txn-old': 'lyft' };
    expect(autoUsedForPromo(lyftPromo, [old], NOW, tags)).toBe(0);
    // matchingTransactions reaches past the cycle on purpose.
    expect(matchingTransactions(lyftPromo, [old], tags)).toHaveLength(1);
  });

  it('marks which matches came from a tag', () => {
    const tags = { 'txn-hotel': 'lyft' };
    const found = matchingTransactions(lyftPromo, [lyft, hotel], tags);
    expect(found.map(f => [f.transactionId, f._tagged])).toEqual([
      ['txn-lyft', false],
      ['txn-hotel', true],
    ]);
  });

  it('counts tags per promo, ignoring cleared ones', () => {
    expect(promoTagCounts({ a: 'travel', b: 'travel', c: 'lyft', d: '' })).toEqual({ travel: 2, lyft: 1 });
  });

  it('reports tagged spend and tag counts through the summary', () => {
    const s = summarizeCardPromos({
      promos: [manualPromo],
      transactions: [hotel, coffee],
      asOf: NOW,
      promoTags: { 'txn-hotel': 'manual' },
    });
    expect(s.items[0]).toMatchObject({ id: 'manual', used: 450, tracked: true, taggedCount: 1 });
    // A $469 benefit with $450 tagged to it still has $19 left.
    expect(s.items[0].remaining).toBe(19);
  });
});

describe('nextResetDate', () => {
  it('rolls a weekly credit to next Monday', () => {
    expect(nextResetDate({ period: 'weekly' }, new Date(2026, 7, 13, 12))).toEqual(new Date(2026, 7, 17));
  });

  it('rolls a weekly anchor forward in whole weeks', () => {
    // Anchored on a Friday long ago: next Friday on or after today.
    expect(nextResetDate({ period: 'weekly', renewsOn: '2020-01-03' }, new Date(2026, 7, 13, 12))).toEqual(new Date(2026, 7, 14));
    expect(nextResetDate({ period: 'weekly', renewsOn: '2026-08-07' }, new Date(2026, 7, 14, 12))).toEqual(new Date(2026, 7, 14));
  });

  it('rolls a monthly credit to the first of next month', () => {
    expect(nextResetDate({ period: 'monthly' }, NOW)).toEqual(new Date(2026, 8, 1));
  });

  it('rolls a quarterly credit to the start of the next quarter', () => {
    expect(nextResetDate({ period: 'quarterly' }, NOW)).toEqual(new Date(2026, 9, 1));
  });

  it('rolls a semi-annual credit to the start of the next half-year', () => {
    expect(nextResetDate({ period: 'semiannual' }, new Date(2026, 2, 10))).toEqual(new Date(2026, 6, 1));
    expect(nextResetDate({ period: 'semiannual' }, new Date(2026, 8, 10))).toEqual(new Date(2027, 0, 1));
  });

  it('rolls a semi-annual anchor forward six months at a time', () => {
    expect(nextResetDate({ period: 'semiannual', renewsOn: '2025-03-15' }, new Date(2026, 3, 1))).toEqual(new Date(2026, 8, 15));
  });

  it('reopens a semi-annual credit ticked in the first half once July comes', () => {
    const p = { period: 'semiannual', completedAt: '2026-05-02' };
    expect(isPromoCompleted(p, new Date(2026, 5, 29))).toBe(true);
    expect(isPromoCompleted(p, new Date(2026, 6, 2))).toBe(false);
  });

  it('rolls an annual credit to next January 1', () => {
    expect(nextResetDate({ period: 'annual' }, NOW)).toEqual(new Date(2027, 0, 1));
  });

  it('has no next date for a one-time benefit with no date set', () => {
    expect(nextResetDate({ period: 'one-time' }, NOW)).toBeNull();
    expect(nextResetDate({}, NOW)).toBeNull();
  });

  it('takes a hand-set date on a one-time benefit exactly as given', () => {
    // Nothing says how far a one-time benefit would roll, so it never rolls —
    // Global Entry comes round every four years, which is no period we model.
    expect(nextResetDate({ period: 'one-time', renewsOn: '2030-05-02' }, NOW)).toEqual(new Date(2030, 4, 2));
    expect(nextResetDate({ period: 'one-time', renewsOn: '2024-05-02' }, NOW)).toEqual(new Date(2024, 4, 2));
  });

  it('honours an explicit renewal date that is still ahead', () => {
    expect(nextResetDate({ period: 'annual', renewsOn: '2026-11-04' }, NOW)).toEqual(new Date(2026, 10, 4));
  });

  it('treats a passed renewal date as an anniversary and rolls it forward', () => {
    // An anniversary in March has already gone by on Aug 25 — the next one is
    // March of next year, not a date permanently in the past.
    expect(nextResetDate({ period: 'annual', renewsOn: '2026-03-14' }, NOW)).toEqual(new Date(2027, 2, 14));
  });

  it('rolls a passed monthly anniversary to the same day next month', () => {
    expect(nextResetDate({ period: 'monthly', renewsOn: '2026-08-06' }, NOW)).toEqual(new Date(2026, 8, 6));
  });

  it('clamps a month-end anniversary instead of skidding into the next month', () => {
    // Jan 31 + 1 month is Feb 28, not Mar 3.
    expect(nextResetDate({ period: 'monthly', renewsOn: '2026-01-31' }, new Date(2026, 1, 1)))
      .toEqual(new Date(2026, 1, 28));
  });

  it('returns today when the renewal lands on today', () => {
    expect(nextResetDate({ period: 'monthly', renewsOn: '2026-08-25' }, NOW)).toEqual(new Date(2026, 7, 25));
  });
});

describe('lastUsedFor', () => {
  const txns = [
    { transactionId: 't1', date: '2026-07-12', description: 'Lyft ride', amount: -9 },
    { transactionId: 't2', date: '2026-08-10', description: 'Lyft ride', amount: -6 },
  ];

  it('reports the newest matching charge', () => {
    const last = lastUsedFor(lyftPromo, txns, null, NOW);
    expect(last).toMatchObject({ source: 'transaction', description: 'Lyft ride', amount: 6 });
    expect(last.date).toEqual(new Date('2026-08-10'));
  });

  it('is null when nothing has been used or tagged', () => {
    expect(lastUsedFor(manualPromo, txns, null, NOW)).toBeNull();
  });

  it('prefers a completion mark over a matching charge', () => {
    const p = { ...lyftPromo, completedAt: '2026-08-20' };
    const last = lastUsedFor(p, txns, null, NOW);
    expect(last.source).toBe('completed');
    expect(last.date).toEqual(new Date(2026, 7, 20));
  });

  it('carries the note typed when it was ticked off', () => {
    const p = { ...manualPromo, period: 'monthly', completedAt: '2026-08-05', completedNote: 'Lyft to JFK' };
    expect(lastUsedFor(p, [], null, NOW)).toMatchObject({ source: 'completed', description: 'Lyft to JFK' });
  });

  it('still reports a completion from an earlier cycle, flagged as prior', () => {
    // Ticked in July, so it no longer counts toward August's allowance — but it
    // is still the honest answer to "when did I last use this".
    const p = { ...manualPromo, period: 'monthly', completedAt: '2026-07-04' };
    const last = lastUsedFor(p, [], null, NOW);
    expect(last.source).toBe('completed-prior');
    expect(last.date).toEqual(new Date(2026, 6, 4));
  });

  it('finds a hand-tagged charge on a promo with no match rules', () => {
    const last = lastUsedFor(manualPromo, txns, { t2: 'manual' }, NOW);
    expect(last).toMatchObject({ source: 'transaction', amount: 6 });
  });
});

describe('usage history', () => {
  const lounge = { id: 'pp', card: 'Chase Sapphire Reserve', name: 'Priority Pass', value: 469, period: 'annual' };

  it('adds an entry per completion and keeps old ones across a reset', () => {
    let p = markPromoDone(lounge, { date: '2025-03-02', note: ' LAX ' });
    p = { ...p, completedAt: '', completedNote: '', completedLogId: '' }; // Reset Usage
    p = markPromoDone(p, { date: '2026-10-14', note: 'JFK T4' });
    const h = promoUsageHistory([p]);
    expect(h.map(e => [e.date, e.note, e.amount])).toEqual([['2026-10-14', 'JFK T4', 469], ['2025-03-02', 'LAX', 469]]);
  });

  it('reopening drops only the entry the current completion wrote', () => {
    let p = markPromoDone(lounge, { date: '2025-03-02', note: 'LAX' });
    p = markPromoDone({ ...p, completedLogId: '' }, { date: '2026-10-14', note: 'JFK' });
    p = reopenPromo(p);
    expect(p.completedAt).toBe('');
    expect(promoUsageHistory([p]).map(e => e.note)).toEqual(['LAX']);
  });

  it('edit-form changes update the linked entry, and clearing the date removes it', () => {
    let p = markPromoDone(lounge, { date: '2026-10-14', note: 'JFK' });
    p = syncCompletionLog({ ...p, completedAt: '2026-10-15', completedNote: 'JFK T4' });
    expect(promoUsageHistory([p])).toMatchObject([{ date: '2026-10-15', note: 'JFK T4' }]);
    expect(p.usageLog).toHaveLength(1);
    p = syncCompletionLog({ ...p, completedAt: '' });
    expect(promoUsageHistory([p])).toEqual([]);
  });

  it('shows a completion stamped before the log existed, and adopts it on edit', () => {
    const legacy = { ...lounge, completedAt: '2026-11-01', completedNote: 'Old note' };
    expect(promoUsageHistory([legacy])).toMatchObject([{ id: 'legacy-pp', date: '2026-11-01', note: 'Old note' }]);
    const adopted = syncCompletionLog(legacy);
    expect(promoUsageHistory([adopted])).toHaveLength(1);
    expect(adopted.usageLog).toHaveLength(1);
  });

  it('removing the current entry reopens the benefit; an older one leaves it done', () => {
    let p = markPromoDone(lounge, { date: '2025-03-02', note: 'LAX' });
    const oldId = p.completedLogId;
    p = markPromoDone({ ...p, completedLogId: '' }, { date: '2026-10-14', note: 'JFK' });
    const keptDone = removeUsageEntry(p, oldId);
    expect(keptDone.completedAt).toBe('2026-10-14');
    expect(keptDone.usageLog).toHaveLength(1);
    expect(removeUsageEntry(p, p.completedLogId).completedAt).toBe('');
    expect(removeUsageEntry({ ...lounge, completedAt: '2026-11-01' }, 'legacy-pp').completedAt).toBe('');
  });
});

describe('promo status', () => {
  const asOf = new Date(2026, 11, 4, 12);
  const base = { id: 'x', name: 'Lyft', value: 10, period: 'monthly' };

  it('reads unused, spent and confirmed', () => {
    expect(promoStatus(base, asOf)).toBe('unused');
    expect(promoStatus({ ...base, completedAt: '2026-12-02', completedStatus: 'spent' }, asOf)).toBe('spent');
    expect(promoStatus({ ...base, completedAt: '2026-12-02', completedStatus: 'confirmed' }, asOf)).toBe('confirmed');
  });

  it('treats an old tick with no status as confirmed, and last cycle as unused', () => {
    expect(promoStatus({ ...base, completedAt: '2026-12-02' }, asOf)).toBe('confirmed');
    expect(promoStatus({ ...base, completedAt: '2026-11-20', completedStatus: 'spent' }, asOf)).toBe('unused');
  });

  it('marking spent ticks it off once; confirming keeps the date and history entry', () => {
    const spent = setPromoStatus(base, 'spent', { date: '2026-12-03', asOf });
    expect(spent.completedAt).toBe('2026-12-03');
    expect(spent.usageLog).toHaveLength(1);
    const confirmed = setPromoStatus(spent, 'confirmed', { date: '2026-12-04', asOf });
    expect(promoStatus(confirmed, asOf)).toBe('confirmed');
    expect(confirmed.completedAt).toBe('2026-12-03');
    expect(confirmed.usageLog).toHaveLength(1);
  });

  it('back to not used reopens it and drops its history entry', () => {
    const spent = setPromoStatus(base, 'spent', { date: '2026-12-03', asOf });
    const reopened = setPromoStatus(spent, 'unused', { asOf });
    expect(promoStatus(reopened, asOf)).toBe('unused');
    expect(reopened.completedAt).toBe('');
    expect(reopened.usageLog).toHaveLength(0);
  });
});

describe('cardBenefitsYear', () => {
  const year = (promos, today, extra = {}) => cardBenefitsYear({ promos: [].concat(promos), year: Number(today.slice(0, 4)), today, ...extra });
  const dining = { id: 'd', card: 'CSR', name: 'Dining', value: 0, period: 'annual', completedAt: '2026-12-18', completedLogId: 'u1', usageLog: [{ id: 'u1', date: '2026-12-18' }] };

  it('counts an annual benefit once, and starts over the next year', () => {
    expect(year(dining, '2026-12-31')[0]).toMatchObject({ used: 1, full: 1, total: 1, done: true, by: '2026-12-31' });
    expect(year(dining, '2027-01-01')[0]).toMatchObject({ used: 0, total: 1, done: false, lastUsed: '2026-12-18', by: '2027-12-31' });
  });

  it('counts a monthly benefit month by month, from its first use', () => {
    const lyft = { id: 'l', value: 10, period: 'monthly', completedAt: '2026-12-04', usageLog: [{ id: 'a', date: '2026-10-02' }, { id: 'b', date: '2026-12-04' }], completedLogId: 'b' };
    expect(year(lyft, '2026-12-31')[0]).toMatchObject({ full: 2, total: 3, done: true });
    expect(year(lyft, '2027-02-10')[0]).toMatchObject({ full: 0, total: 12, done: false, by: '2027-02-28' });
  });

  it('counts a benefit renewed past the year as covered, but not one renewing inside it', () => {
    const pass = { ...dining, renewsOn: '2029-12-31' };
    expect(year(pass, '2027-03-01')[0]).toMatchObject({ covered: true, done: true, full: 1, renewsOn: '2029-12-31' });
    expect(year(pass, '2029-03-01')[0]).toMatchObject({ covered: false, done: false });
    expect(year({ ...dining, renewsOn: '2027-02-15' }, '2027-01-05')[0]).toMatchObject({ covered: false, done: false, renewsOn: '2027-02-15' });
  });

  it('counts matching charges in part, in the year they were made', () => {
    const transactions = [{ date: '3/1/2027', amount: -120, subcategory: 'Travel Credit' }, { date: '11/1/2026', amount: -300, subcategory: 'Travel Credit' }];
    expect(year(travelPromo, '2027-04-01', { transactions })[0]).toMatchObject({ used: 0.4, full: 0, total: 1, done: false });
    expect(year(travelPromo, '2026-12-01', { transactions })[0]).toMatchObject({ used: 1, full: 1 });
  });

  it('leaves out what a benefit was not around for', () => {
    const added = { id: `promo-${new Date(2027, 7, 10).getTime()}`, value: 5, period: 'monthly' };
    expect(year(added, '2027-08-20')[0]).toMatchObject({ total: 5, used: 0 });
    expect(cardBenefitsYear({ promos: [added], year: 2026, today: '2027-08-20' })).toEqual([]);
    expect(year({ ...dining, period: 'one-time' }, '2027-01-02')).toEqual([]);
    expect(year(manualPromo, '2027-01-02')[0]).toMatchObject({ used: 0.21, total: 1 });
    expect(cardBenefitsYear({ promos: null, year: 2027, today: '2027-01-02' })).toEqual([]);
  });

  it('gives a year its Mondays', () => {
    expect(year({ id: 'w', value: 1, period: 'weekly', usageLog: [{ id: 'x', date: '2026-01-01' }] }, '2027-01-06')[0]).toMatchObject({ total: 52, by: '2027-01-10' });
  });
});
