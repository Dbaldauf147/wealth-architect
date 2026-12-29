import { describe, it, expect } from 'vitest';
import { guessCategory, parseSheetDate, summarizeMonth } from './netWorthSnapshot';
import { buildDailyNetWorth, buildMonthlyBalances, dropReplacedAccounts, linkBalancesToHistory, netWorthOnDay } from './netWorthSeries';

const row = (date, account, balance, extra = {}) => ({ date, account, balance, accountNum: '', accountId: account, class: 'Asset', ...extra });
const broker = { accountNum: 'xxxx1234', accountId: 'rh' };
const card = { accountNum: 'xxxx5678', accountId: 'visa', class: 'Liability' };

// Newest first, as the sheet is.
const history = [
  row('12/5/26', 'Robinhood individual', 440, broker),
  row('12/5/26', 'Amazon Visa', 50, card),
  row('12/3/26', 'Robinhood individual', 430, broker),
  row('12/3/26', 'Robinhood individual', 425, broker), // earlier the same day
  row('12/1/26', 'Robinhood Brokerage', 400, broker),  // before the rename
  row('12/1/26', 'CREDIT CARD', 30, card),
];

const sheet = (custom = []) => {
  const assets = linkBalancesToHistory([{ name: 'Robinhood individual (xxxx1234)', balance: 440 }, ...custom], history);
  const liabilities = linkBalancesToHistory([{ name: 'Amazon Visa (xxxx5678)', balance: 50 }], history);
  const totalAssets = assets.reduce((s, a) => s + a.balance, 0);
  return { assets, liabilities, totalAssets, totalLiabilities: 50, netWorth: totalAssets - 50 };
};
const build = (balances, h = history, today = new Date(2026, 11, 6, 15)) =>
  buildDailyNetWorth({ balances, balanceHistory: h, today });

describe('buildDailyNetWorth', () => {
  it('matches "Name (xxxx1234)" to history, across renames, for every day', () => {
    const s = build(sheet());
    expect(s.map(p => new Date(p.t).getDate())).toEqual([1, 2, 3, 4, 5, 6]);
    expect(s.map(p => p.netWorth)).toEqual([370, 370, 400, 400, 390, 390]);
  });

  it('counts hand-entered assets, and ends on the live net worth', () => {
    const balances = sheet([{ name: 'Crypto', balance: 1000, custom: true }]);
    const s = build(balances);
    expect(s[0].netWorth).toBe(1370);
    expect(s.at(-1).netWorth).toBe(balances.netWorth);
    // Not merely overwritten: the day before already agrees.
    expect(s.at(-2).netWorth).toBe(balances.netWorth);
  });

  it('keeps a closed account only until its last row', () => {
    const h = [...history, row('12/1/26', 'Old Savings', 7)];
    expect(build(sheet(), h).map(p => p.assets).slice(0, 2)).toEqual([407, 400]);
  });

  it('starts once the accounts connected at setup have all reported', () => {
    const h = [...history, row('11/20/26', 'Old Savings', 7)];
    expect(new Date(build(sheet(), h)[0].t)).toEqual(new Date(2026, 11, 1));
  });

  it('ignores a feed dropout but keeps a real withdrawal', () => {
    const savings = (...vals) => vals.map((v, i) => row(`12/${i + 1}/26`, 'Savings', v)).reverse();
    const assets = (h) => build({ assets: [{ name: 'Savings', balance: 1, historyId: 'Savings' }], liabilities: [] }, h).map(p => p.assets);
    expect(assets(savings(100, 0, 0, 104, 104))).toEqual([100, 100, 100, 104, 104, 104]);
    expect(assets(savings(100, 0, 0, 20, 20))).toEqual([100, 0, 0, 20, 20, 20]);
  });

  it('is empty without history', () => {
    expect(build(sheet(), [])).toEqual([]);
  });
});

describe('buildMonthlyBalances', () => {
  const h = [...history, row('10/15/26', 'Robinhood Brokerage', 300, broker), row('10/15/26', 'CREDIT CARD', 20, card)];
  const custom = { name: 'Crypto', balance: 1000, custom: true };
  const run = (balances, rows = h) => buildMonthlyBalances({ balances, balanceHistory: rows, today: new Date(2026, 11, 6) });
  const summary = ({ accounts, months }) => months.map(m => summarizeMonth(m.balances, id => ({ category: guessCategory(accounts.get(id)) })));

  it('counts a renamed account once and a card as a debt', () => {
    const r = run(sheet());
    expect([...r.accounts.values()].map(a => [a.name, a.side])).toEqual([
      ['Robinhood individual (xxxx1234)', 'asset'], ['Amazon Visa (xxxx5678)', 'liability'],
    ]);
    // November posted nothing, so it carries October.
    expect(r.months.map(m => [m.key, m.reported.size])).toEqual([['2026-10', 2], ['2026-11', 0], ['2026-12', 2]]);
    expect(summary(r).map(s => s.netWorth)).toEqual([280, 280, 390]);
    expect(summary(r).map(s => s.liabilities)).toEqual([20, 20, 50]);
  });

  it('agrees with the headline and with the daily series at month end', () => {
    const balances = sheet([custom]);
    const s = summary(run(balances));
    const daily = build(balances, h);
    expect(s.at(-1).netWorth).toBe(balances.netWorth);
    expect(s[1].netWorth).toBe(daily.find(p => p.t === new Date(2026, 10, 30).getTime()).netWorth);
  });

  it('keeps two accounts that share a name apart', () => {
    const rows = [row('12/1/26', 'Securities', 5, { accountId: 'a' }), row('12/1/26', 'Securities', 7, { accountId: 'b' })];
    const r = run({ assets: [{ name: 'X', balance: 5, historyId: 'a' }, { name: 'X', balance: 7, historyId: 'b' }], liabilities: [] }, rows);
    expect(summary(r)[0].netWorth).toBe(12);
  });
});

it('reads a two-digit year', () => {
  expect(parseSheetDate('12/9/26')).toEqual(new Date(2026, 11, 9));
});

describe('netWorthOnDay', () => {
  const today = new Date(2026, 11, 6);
  const on = (balances, d, h = history) => netWorthOnDay({ balances, balanceHistory: h, t: new Date(2026, 11, d).getTime(), today });

  it('adds up to the chart on every day', () => {
    const balances = sheet([{ name: 'Crypto', balance: 1000, custom: true }]);
    const h = [...history, row('12/2/26', 'Old Savings', 7)];
    for (const p of build(balances, h)) {
      const s = on(balances, new Date(p.t).getDate(), h);
      expect([s.assets, s.liabilities, s.netWorth]).toEqual([p.assets, p.liabilities, p.netWorth]);
    }
  });

  it('says when a carried balance was posted', () => {
    const [line] = on(sheet(), 2).lines;
    expect(line).toMatchObject({ name: 'Robinhood individual (xxxx1234)', balance: 400, today: 440, asOf: new Date(2026, 11, 1).getTime() });
  });

  it('leaves an account blank before it was tracked', () => {
    const h = [row('12/4/26', 'New Fund', 9), ...history];
    const balances = { assets: [{ name: 'New Fund', balance: 9, historyId: 'New Fund' }], liabilities: [] };
    expect(on(balances, 3, h).lines[0]).toMatchObject({ balance: null, today: 9 });
  });
});

describe('replaced accounts', () => {
  const PLAN = 'Worldwide Employee Share Ownership Plan';
  const h = [
    row('12/5/26', PLAN, 60), row('12/4/26', PLAN, 55),
    row('12/2/26', 'FREE SHARE', 50), row('12/1/26', 'FREE SHARE', 40),
  ];
  const raw = [{ name: PLAN, balance: 60 }, { name: 'FREE SHARE', balance: 50 }];

  it('count until the successor starts, then not at all', () => {
    const { lines, replacedBy } = dropReplacedAccounts(linkBalancesToHistory(raw, h));
    expect(lines.map(l => l.name)).toEqual([PLAN]);
    const balances = { assets: lines, liabilities: [], replacedBy, totalAssets: 60, totalLiabilities: 0, netWorth: 60 };
    const series = build(balances, h);
    expect(series.map(p => p.netWorth)).toEqual([40, 50, 50, 55, 60, 60]);
    for (const p of series) {
      expect(netWorthOnDay({ balances, balanceHistory: h, t: p.t, today: new Date(2026, 11, 6) }).netWorth).toBe(p.netWorth);
    }
  });

  it('stay when the successor is not on the sheet', () => {
    expect(dropReplacedAccounts([raw[1]]).lines).toEqual([raw[1]]);
  });
});
