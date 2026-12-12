import { describe, it, expect } from 'vitest';
import { merchantKey, nameScore, suggestPlace, isEatingOutCharge, isoDay, autoLinkCandidates, eatingOutRows, adoptRemoteVisits } from './placeMatch.js';

describe('merchantKey', () => {
  it('strips processor prefixes, store numbers and tails', () => {
    expect(merchantKey('Tst* Radegast Hall and Bi')).toBe('radegast hall and bi');
    expect(merchantKey('TST*FEED AND GRAIN')).toBe('feed and grain');
    expect(merchantKey('Sq *copper Mug Coffee')).toBe('copper mug coffee');
    expect(merchantKey('Dd *doordash Narachick')).toBe('narachick');
    expect(merchantKey('Wendys 2514')).toBe('wendys');
    expect(merchantKey('Starbucks Store X7220')).toBe('starbucks store');
    expect(merchantKey('TRADER JOE S #123 NEW YORK NY')).toBe('trader joe s');
    expect(merchantKey("Tst* Abe's Pagoda Bar - 1")).toBe("abe's pagoda bar");
  });
  it('gives the same key to the same merchant however it was cased', () => {
    expect(merchantKey('SQ *COPPER MUG COFFEE')).toBe(merchantKey('Sq *copper Mug Coffee'));
  });
});

describe('nameScore', () => {
  it('matches a bank-truncated name to the full spot name', () => {
    expect(nameScore('radegast hall and bi', 'Radegast Hall & Biergarten')).toBe(0.9);
    expect(nameScore('narachick', 'NaraChick')).toBe(1);
  });
  it('scores shared words when neither is a prefix', () => {
    expect(nameScore('kuku korean cuisine', 'Kuku Korean')).toBeGreaterThanOrEqual(0.5);
  });
  it('does not match short or unrelated names', () => {
    expect(nameScore('bar', 'Barbuto')).toBeLessThan(0.5);
    expect(nameScore('copper mug coffee', 'Sweetgreen')).toBe(0);
  });
});

describe('suggestPlace', () => {
  const places = [
    { id: 'rad', name: 'Radegast Hall & Biergarten' },
    { id: 'cava', name: 'CAVA' },
    { id: 'fg', name: 'Feed and Grain' },
  ];
  it('prefers a remembered rule over a name guess', () => {
    const s = suggestPlace('Tst*feed and Grain', places, { 'feed and grain': { placeId: 'rad' } });
    expect(s.place.id).toBe('rad');
    expect(s.via).toBe('rule');
  });
  it('falls back to the name, and ignores a rule pointing at a deleted spot', () => {
    const s = suggestPlace('Tst*feed and Grain', places, { 'feed and grain': { placeId: 'gone' } });
    expect(s).toMatchObject({ via: 'name', place: { id: 'fg' } });
  });
  it('returns null when nothing is close', () => {
    expect(suggestPlace('Sq *xixa', places, {})).toBeNull();
  });
});

describe('helpers', () => {
  it('picks out eating-out charges, not refunds or other categories', () => {
    expect(isEatingOutCharge({ amount: -12, category: 'Restaurants' })).toBe(true);
    expect(isEatingOutCharge({ amount: 12, category: 'Restaurants' })).toBe(false);
    expect(isEatingOutCharge({ amount: -12, category: 'Alcohol' })).toBe(true);
    expect(isEatingOutCharge({ amount: -12, category: 'Groceries' })).toBe(false);
  });
  it('turns ledger dates into ISO days', () => {
    expect(isoDay('9/2/2026')).toBe('2026-09-02');
    expect(isoDay('2026-09-02')).toBe('2026-09-02');
    expect(isoDay('nope')).toBe('');
  });
});

describe('autoLinkCandidates', () => {
  const keyOf = t => t.id;
  const txns = [
    { id: 'a', date: '9/6/2026', description: 'Tst*feed and Grain', amount: -85.71, category: 'Alcohol' },
    { id: 'b', date: '9/22/2026', description: 'TST* FEED AND GRAIN', amount: -67.54, category: '' },
    { id: 'c', date: '9/23/2026', description: 'Tst*feed and Grain', amount: 10, category: 'Alcohol' },   // refund
    { id: 'd', date: '9/24/2026', description: 'Tst*feed and Grain', amount: -5, category: 'Alcohol' },   // unlinked on purpose
    { id: 'e', date: '9/25/2026', description: 'Sq *xixa', amount: -20, category: 'Restaurants' },        // no rule
    { id: 'f', date: '9/26/2026', description: 'Tst*feed and Grain', amount: -9, category: 'Alcohol' },   // already sent
  ];
  const rules = { 'feed and grain': { placeId: 'fg', placeName: 'Feed and Grain' } };
  const links = { d: { skipAuto: true }, f: { placeId: 'fg' } };

  it('picks every unmatched charge from a remembered merchant, whatever its category', () => {
    const out = autoLinkCandidates(txns, links, rules, keyOf);
    expect(out.map(c => c.key)).toEqual(['a', 'b']);
    expect(out[0]).toMatchObject({ placeId: 'fg', date: '2026-09-06', amount: 85.71, merchant: 'Tst*feed and Grain' });
  });

  it('does nothing without rules', () => {
    expect(autoLinkCandidates(txns, {}, {}, keyOf)).toEqual([]);
  });
});

describe('eatingOutRows', () => {
  const places = [{ id: 'p1', name: 'Radegast Hall' }, { id: 'p2', name: 'Copper Mug Coffee' }];
  const keyOf = t => t.id;
  const now = new Date('2026-10-20T12:00:00');
  const txns = [
    { id: 'a', date: '10/10/2026', description: 'Tst* Radegast Hall and Bi', category: 'Restaurants', amount: -40 },
    { id: 'b', date: '10/12/2026', description: 'Sq *copper Mug Coffee', category: 'Coffee', amount: -6 },
    { id: 'c', date: '10/13/2026', description: 'Sq *copper Mug Coffee', category: 'Groceries', amount: -6 },
    { id: 'd', date: '05/01/2026', description: 'Tst* Radegast Hall and Bi', category: 'Restaurants', amount: -30 },
    { id: 'e', date: '10/14/2026', description: 'Tst* Radegast Hall and Bi', category: 'Restaurants', amount: 40 },
  ];

  it('lists eating-out charges in the window, newest first, with suggestions', () => {
    const rows = eatingOutRows(txns, { months: 3, places, keyOf, now });
    expect(rows.map(r => r.key)).toEqual(['b', 'a']);
    expect(rows.every(r => r.suggestion)).toBe(true);
  });

  it('gives a matched charge its link and no suggestion; an unlinked one reads as unmatched', () => {
    const rows = eatingOutRows(txns, { months: 3, places, keyOf, now, placeLinks: { a: { placeId: 'p1' }, b: { skipAuto: true } } });
    const byKey = Object.fromEntries(rows.map(r => [r.key, r]));
    expect(byKey.a.link).toEqual({ placeId: 'p1' });
    expect(byKey.a.suggestion).toBe(null);
    expect(byKey.b).toMatchObject({ link: null, skipAuto: true });
  });

  it('suggests nothing before the places have loaded', () => {
    expect(eatingOutRows(txns, { months: null, keyOf, now }).every(r => r.suggestion === null)).toBe(true);
  });
});

describe('adoptRemoteVisits', () => {
  const keyOf = t => t.transactionId;
  const places = [{ id: 'p1', name: 'Bright Side Cafe' }, { id: 'p2', name: 'Ammazzacaffè' }];
  const txns = [
    { transactionId: 't1', date: '11/23/2026', description: 'Sq *bright Side', amount: -6.26, category: 'Coffee' },
    { transactionId: 't2', date: '11/13/2026', description: 'Sq *bright Side', amount: -8.98, category: 'Coffee' },
    { transactionId: 't3', date: '11/22/2026', description: 'Sq *ammazzacaffe', amount: -162, category: 'Restaurants' },
  ];

  it('adopts a visit keyed by a charge it has no link for, and remembers the merchant', () => {
    const { links, rules } = adoptRemoteVisits(txns, { visits: { t1: { placeId: 'p1', date: '2026-11-23' } }, places, keyOf });
    expect(links).toEqual({ t1: { placeId: 'p1', placeName: 'Bright Side Cafe', sentAt: null, fromPrepDay: true } });
    expect(rules).toEqual({ 'bright side': { placeId: 'p1', placeName: 'Bright Side Cafe' } });
  });

  it('leaves alone what is linked, ignored or unlinked here, and keeps existing rules', () => {
    const placeLinks = { t1: { placeId: 'p1' }, t2: { skipAuto: true }, t3: { ignored: true } };
    const visits = { t1: { placeId: 'p1' }, t2: { placeId: 'p1' }, t3: { placeId: 'p2' } };
    expect(adoptRemoteVisits(txns, { placeLinks, visits, places, keyOf })).toEqual({ links: {}, rules: {} });
    const placeRules = { 'bright side': { placeId: 'p9', placeName: 'Other' } };
    expect(adoptRemoteVisits(txns, { placeRules, visits: { t2: { placeId: 'p1' } }, places, keyOf }).rules).toEqual({});
  });

  it('skips visits for places Prep Day no longer lists, and charges not in the ledger', () => {
    const visits = { t1: { placeId: 'gone' }, zzz: { placeId: 'p1' } };
    expect(adoptRemoteVisits(txns, { visits, places, keyOf })).toEqual({ links: {}, rules: {} });
  });

  it('matches a visit whose charge key changed by day, amount and merchant, keeping its id', () => {
    const visits = { 'old-id': { placeId: 'p2', date: '2026-11-22', amount: 162, merchant: 'Sq *ammazzacaffe' } };
    const { links } = adoptRemoteVisits(txns, { visits, places, keyOf });
    expect(links).toEqual({ t3: { placeId: 'p2', placeName: 'Ammazzacaffè', sentAt: null, fromPrepDay: true, remoteId: 'old-id' } });
    // Once adopted it's claimed: nothing more to do.
    expect(adoptRemoteVisits(txns, { placeLinks: links, visits, places, keyOf }).links).toEqual({});
  });

  it('does not guess when day and amount fit more than one charge', () => {
    const twins = [...txns, { transactionId: 't4', date: '11/22/2026', description: 'Other place', amount: -162, category: 'Restaurants' }];
    const visits = { 'old-id': { placeId: 'p2', date: '2026-11-22', amount: 162 } };
    expect(adoptRemoteVisits(twins, { visits, places, keyOf }).links).toEqual({});
  });
});
