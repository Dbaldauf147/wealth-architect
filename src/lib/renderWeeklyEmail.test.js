import { describe, it, expect } from 'vitest';
import { renderWeeklyEmailHtml } from './renderWeeklyEmail.js';

/** The minimum summary shape the renderer needs, with one section switched on. */
function render(sectionId, patch) {
  const summary = {
    range: { start: '2026-08-24', end: '2026-08-30' },
    expenseTotal: 0, priorTotal: 0, wowDelta: 0, wowPct: 0,
    topCategories: [], topMerchants: [], uncategorized: [],
    transactionCount: 0, uncategorizedCount: 0, nextCardPayment: null,
    monthlyTrends: null, monthCompare: null, weekCompare: null,
    aboveRange: [], suboptimalCards: null, cardPromos: null,
    fmt: n => `$${n}`,
    ...patch,
  };
  return renderWeeklyEmailHtml(summary, { sections: [{ id: sectionId, enabled: true }] });
}

const charge = (over = {}) => ({
  date: '2026-08-24',
  description: 'Dwa* Champlins Marina',
  spend: 506.78,
  categoryLabel: 'Travel (booked direct)',
  usedLabel: 'Prime Visa',
  bestLabel: 'Sapphire Reserve',
  usedRate: 1,
  bestRate: 6,
  missed: 25.34,
  ...over,
});

const suboptimal = (items) => ({
  suboptimalCards: { totalMissed: 99.47, evaluatedCount: 76, unknownCount: 0, moreCount: 0, items },
});

/** Pull one section's table out as rows of plain-text cells. */
function tableCells(html) {
  const i = html.indexOf('Suboptimal Card Usage');
  const seg = html.slice(i, html.indexOf('</table>', i));
  return seg.split('<tr>').slice(1).map(row =>
    [...row.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)]
      .map(m => m[1].replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').trim()),
  ).filter(cells => cells.length);
}

describe('Suboptimal Card Usage table', () => {
  it('gives every fact its own column, category included', () => {
    const rows = tableCells(render('suboptimalCards', suboptimal([charge()])));
    expect(rows[0]).toEqual(['Date', 'Merchant', 'Category', 'Spend', 'Charged to', 'Better card', 'Missed']);
  });

  it('puts the category in the category column rather than a run-on sub-line', () => {
    const rows = tableCells(render('suboptimalCards', suboptimal([charge()])));
    const [, body] = rows;
    expect(body[2]).toBe('Travel (booked direct)');
    expect(body[1]).toBe('Dwa* Champlins Marina');
    // The merchant cell must no longer carry the category, amount and card.
    expect(body[1]).not.toContain('Travel');
    expect(body[1]).not.toContain('Prime Visa');
  });

  it('keeps the rate alongside each card, and the loss in its own cell', () => {
    const [, body] = tableCells(render('suboptimalCards', suboptimal([charge()])));
    expect(body[3]).toBe('$506.78');
    expect(body[4]).toBe('Prime Visa (1%)');
    expect(body[5]).toBe('Sapphire Reserve (6%)');
    expect(body[6]).toBe('-$25.34');
  });

  it('holds one row per charge', () => {
    const rows = tableCells(render('suboptimalCards', suboptimal([
      charge({ description: 'One' }),
      charge({ description: 'Two' }),
      charge({ description: 'Three' }),
    ])));
    expect(rows).toHaveLength(4); // header + three charges
    expect(rows.slice(1).map(r => r[1])).toEqual(['One', 'Two', 'Three']);
  });

  it('escapes a merchant name that contains markup', () => {
    const html = render('suboptimalCards', suboptimal([charge({ description: '<b>Ampersand & Co</b>' })]));
    expect(html).not.toContain('<b>Ampersand');
    expect(html).toContain('&lt;b&gt;Ampersand');
  });

  it('renders nothing when there is nothing to flag', () => {
    expect(render('suboptimalCards', suboptimal([]))).not.toContain('Suboptimal Card Usage');
  });
});

describe('dates in the email', () => {
  // A date-only string parses as UTC midnight, so any timezone west of
  // Greenwich used to render it as the previous day — a charge on the 24th
  // arriving in the inbox as "Aug 23".
  it('prints a date-only charge on its own calendar day', () => {
    const [, body] = tableCells(render('suboptimalCards', suboptimal([charge({ date: '2026-08-24' })])));
    expect(body[0]).toBe('Aug 24');
  });

  it('does not drift across a month boundary', () => {
    const [, body] = tableCells(render('suboptimalCards', suboptimal([charge({ date: '2026-09-01' })])));
    expect(body[0]).toBe('Sep 1');
  });

  it('leaves a real timestamp alone', () => {
    const [, body] = tableCells(render('suboptimalCards', suboptimal([
      charge({ date: new Date(2026, 7, 24, 15, 30).toISOString() }),
    ])));
    expect(body[0]).toBe('Aug 24');
  });

  it('passes an unparseable date through rather than printing "Invalid Date"', () => {
    const [, body] = tableCells(render('suboptimalCards', suboptimal([charge({ date: 'not a date' })])));
    expect(body[0]).toBe('not a date');
  });
});

describe('Card Promotions section', () => {
  const promo = (over = {}) => ({
    id: 'p', card: 'Chase Sapphire Reserve', name: 'Priority Pass Select', period: 'annual',
    color: null, value: 469, used: 0, remaining: 469, completed: false, completedAt: null,
    tracked: false, matchCount: 0, taggedCount: 0, lastTransaction: null, ...over,
  });
  const promos = (items) => ({
    cardPromos: {
      totalValue: 0, totalUsed: 0, remaining: 0, pct: 0, count: items.length,
      completedCount: items.filter(i => i.completed).length, items, moreCount: 0,
    },
  });
  const rowText = (html, name) => {
    const i = html.indexOf(name);
    return html.slice(html.lastIndexOf('<tr>', i), html.indexOf('</tr>', i)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  };

  it('marks a promo ticked off on the page as done, with the day', () => {
    const html = render('cardPromos', promos([promo({ completed: true, completedAt: '2026-09-20', used: 469, remaining: 0 })]));
    const row = rowText(html, 'Priority Pass Select');
    expect(row).toContain('Marked done Sep 20, 2026');
    expect(row).toContain('Done');
    expect(row).not.toContain('Tracked by hand');
    expect(html).toContain('1 marked done');
  });

  it('shows where a ticked-off promo was spent, escaped', () => {
    const html = render('cardPromos', promos([promo({ completed: true, completedAt: '2026-09-20', completedNote: 'JFK T4 <Chase lounge>', used: 469, remaining: 0 })]));
    expect(rowText(html, 'Priority Pass Select')).toContain('Marked done Sep 20, 2026 · JFK T4');
    expect(html).toContain('&lt;Chase lounge&gt;');
  });

  it('does not call a promo with no value set "Fully used"', () => {
    const html = render('cardPromos', promos([promo({ name: '$150 in Dining', value: 0, remaining: 0 })]));
    const row = rowText(html, '$150 in Dining');
    expect(row).toContain('No value set');
    expect(row).not.toContain('Fully used');
    expect(row).not.toContain('Done');
  });

  it('still reports a credit used up by charges as fully used', () => {
    const html = render('cardPromos', promos([promo({ used: 469, remaining: 0, tracked: true })]));
    expect(rowText(html, 'Priority Pass Select')).toContain('Fully used');
  });
});

describe('month-to-date movers', () => {
  const trends = {
    monthLabel: 'October 2026',
    mtdRange: { start: new Date(2026, 9, 1).toISOString(), end: new Date(2026, 9, 26, 23, 59, 59).toISOString() },
    priorMtdRange: { start: new Date(2026, 8, 1).toISOString(), end: new Date(2026, 8, 26, 23, 59, 59).toISOString() },
    mtdTotal: 4294.28, priorMtdTotal: 2989.74, mtdDelta: 1304.54, mtdPct: 43.6,
    topMovers: [
      { name: 'Travel', current: 1288.15, prior: 102, delta: 1186.15, pct: 1163 },
      { name: 'Restaurants', current: 517.85, prior: 1145.51, delta: -627.66, pct: -55 },
      { name: 'Gifts & Donations', current: 407, prior: 0, delta: 407, pct: null },
    ],
  };
  const html = render('monthlyTrends', { monthlyTrends: trends });
  const plain = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  it('says in words which windows are compared and which way the total moved', () => {
    expect(plain).toContain('$1,304.54 more (+43.6%) than by this point in September');
    expect(plain).toContain('Oct 1–26 $4,294.28');
    expect(plain).toContain('Sep 1–26 $2,989.74');
  });

  it('shows each mover as a signed change with last month → this month', () => {
    expect(plain).toContain('Travel +$1,186.15 $102.00 → $1,288.15');
    expect(plain).toContain('Restaurants −$627.66 $1,145.51 → $517.85');
    expect(plain).toContain('Gifts &amp; Donations +$407.00 new this month');
  });

  it('scales bars to the largest change and puts decreases on the left', () => {
    expect(html).toMatch(/background:#b91c1c;height:12px;width:100%/);
    expect(html).toMatch(/background:#16a34a;height:12px;width:53%;border-radius:3px;margin-left:auto;/);
  });
});

describe('month so far section', () => {
  const soFar = (over = {}) => ({
    monthSoFar: {
      key: '2026-11', label: 'November 2026', commissionsKnown: true,
      income: 5506, spending: 8095, net: -2589, over: true, gap: 2589,
      parts: { base: 2664, commission: 0, other: 2842, otherBy: [{ category: 'Rent received', amount: 2400 }, { category: 'Income', amount: 442 }] },
      expected: { projected: 10004, stillDue: 4498, base: 2664, commission: 1835, over: false, gap: 0, left: 1909 },
      ...over,
    },
  });
  const render = (patch) => {
    const seen = {};
    const html = renderWeeklyEmailHtml({
      range: { start: '2026-11-09', end: '2026-11-15' }, topCategories: [], topMerchants: [], uncategorized: [],
      monthlyTrends: null, monthCompare: null, weekCompare: null, aboveRange: [], suboptimalCards: null, cardPromos: null,
      ...patch,
    }, { sections: [{ id: 'monthProjection', enabled: true }], chart: (key, svg) => { seen[key] = svg; return `[${key}]`; } });
    return { html, seen, text: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') };
  };

  it('draws the month as one chart, with a legend that carries every amount', () => {
    const { text, seen } = render(soFar());
    expect(Object.keys(seen)).toEqual(['monthSoFarChart']);
    expect(text).toContain('November 2026 — So Far');
    expect(text).toContain('$1,909 of expected income left');
    for (const l of ['Base salary $2,664', 'Other income $2,842', 'Rent received $2,400 · Income $442', 'Base salary still due $2,664', 'Commission still due $1,835', 'Spending $8,095']) expect(text, l).toContain(l);
    // Nothing explanatory when the month is ordinary.
    expect(text).not.toContain('The same figures');
    expect(text).not.toContain('Transfers, card payments');
  });

  it('stacks income so far solid and the paychecks still due dashed, ending at expected income', () => {
    const svg = render(soFar()).seen.monthSoFarChart;
    for (const c of ['#2a78d6', '#0e9aa7', '#eb6834']) expect(svg).toContain(`fill="${c}"`);
    expect(svg.match(/stroke-dasharray="6 4"/g)).toHaveLength(2);
    for (const l of ['>Income<', '>Spending<', '>$10,004<', '>$8,095<', '>In so far $5,506<', '>Still due $4,498<', '>$1,909 left<']) expect(svg, l).toContain(l);
  });

  it('says over when spending has passed expected income', () => {
    const { text, seen } = render(soFar({ expected: { projected: 8000, stillDue: 0, base: 0, commission: 0, over: true, gap: 95, left: -95 } }));
    expect(text).toContain('Over expected income by $95');
    expect(text).not.toContain('still due');
    expect(seen.monthSoFarChart).not.toContain(' left<');
  });

  it('falls back to the month to date without a pay schedule, and says when the tracker was unreadable', () => {
    const { text, seen } = render(soFar({ expected: null, commissionsKnown: false }));
    expect(text).toContain('Spending ahead by $2,589 so far');
    expect(text).toContain('No pay schedule to project income from yet.');
    expect(text).toContain('commission tracker couldn’t be read');
    expect(seen.monthSoFarChart).toContain('>$5,506<');
    expect(seen.monthSoFarChart).not.toContain('stroke-dasharray="6 4"');
  });

  it('is left out when there is no ledger to read', () => {
    expect(render({ monthSoFar: null }).html).not.toContain('So Far');
  });
});

describe('section order', () => {
  it('slots a section added later in after the one it follows, keeping the saved order', async () => {
    const { normalizeEmailSections } = await import('./renderWeeklyEmail.js');
    // A layout saved before the section existed, in the user's own order.
    const order = ['topCategories', 'spendCharts', 'aboveRange', 'suboptimalCards', 'cardPromos', 'topMerchants', 'monthlyTrends', 'uncategorized'];
    const saved = order.map(id => ({ id, enabled: id !== 'spendCharts' }));
    const ids = normalizeEmailSections(saved).map(s => s.id);
    expect(ids).toEqual(['topCategories', 'spendCharts', 'monthProjection', ...order.slice(2)]);
    expect(normalizeEmailSections(saved).find(s => s.id === 'spendCharts').enabled).toBe(false);
    expect(normalizeEmailSections(null).map(s => s.id).slice(0, 2)).toEqual(['spendCharts', 'monthProjection']);
  });
});

describe('Top Categories — Uncategorized', () => {
  const cat = (name, amount, transactions) => ({ name, amount, pct: 50, ...(transactions ? { transactions } : {}) });
  const txn = (i, amount) => ({ date: '2026-08-2' + (i % 7), description: `Mystery charge ${i}`, account: 'Chase', amount });

  it('lists the transactions under the Uncategorized row, not under the others', () => {
    const html = render('topCategories', { topCategories: [cat('Uncategorized', 177.37, [txn(1, -120), txn(2, -57.37)]), cat('Groceries', 65.92)] });
    expect(html.match(/data-uncategorized-txns/g)).toHaveLength(1);
    expect(html.indexOf('Mystery charge 1')).toBeGreaterThan(html.indexOf('Uncategorized'));
    expect(html.indexOf('Mystery charge 2')).toBeLessThan(html.indexOf('Groceries'));
    expect(html).toContain('$57.37');
  });

  it('shows ten and counts the rest', () => {
    const many = Array.from({ length: 13 }, (_, i) => txn(i, -(20 - i)));
    const html = render('topCategories', { topCategories: [cat('Uncategorized', 200, many)] });
    expect(html).toContain('Mystery charge 9');
    expect(html).not.toContain('Mystery charge 10');
    expect(html).toContain('…and 3 more.');
  });
});

describe('card promotions table', () => {
  it('groups still-to-use above used, by expiry, warning on the next to expire', async () => {
    const { summarizeCardPromos } = await import('./cardPromos.js');
    const promos = [
      { id: 'done', card: 'CSR', name: 'Travel Credit', value: 300, period: 'annual', completedAt: '2026-08-01' },
      { id: 'annual', card: 'CSR', name: 'Priority Pass', value: 469, period: 'annual' },
      { id: 'monthly', card: 'CSR', name: 'Lyft Credit', value: 10, period: 'monthly' },
    ];
    const cardPromos = summarizeCardPromos({ promos, transactions: [], asOf: new Date(2026, 7, 25) });
    const html = renderWeeklyEmailHtml({
      range: { start: '2026-08-17', end: '2026-08-23' }, expenseTotal: 0, priorTotal: 0, wowDelta: 0, wowPct: 0,
      topCategories: [], topMerchants: [], uncategorized: [], transactionCount: 0, uncategorizedCount: 0,
      monthlyTrends: null, monthCompare: null, weekCompare: null, aboveRange: [], suboptimalCards: null, cardPromos,
    });
    const at = s => html.indexOf(s);
    expect(at('Still to use')).toBeGreaterThan(-1);
    expect(at('Still to use')).toBeLessThan(at('Lyft Credit'));
    expect(at('Lyft Credit')).toBeLessThan(at('Priority Pass'));
    expect(at('Priority Pass')).toBeLessThan(at('>Used<span'));
    expect(at('>Used<span')).toBeLessThan(at('Travel Credit'));
    // One warning, on Lyft (Aug 31), not on Priority Pass (Dec 31).
    expect(html.split('Expires next').length - 1).toBe(1);
    expect(at('Expires next')).toBeGreaterThan(at('Lyft Credit'));
    expect(at('Expires next')).toBeLessThan(at('Priority Pass'));
    expect(html).toContain('in 6 days');
  });
});
