import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import { readXlsx } from './readXlsx';
import {
  amountOf, buildImport, dateOf, datesAcross, findHeader, guessRoles, importedOnDay, importedSeries, transpose,
} from './netWorthImport';

const day = (y, m, d) => new Date(y, m - 1, d);
const before = day(2024, 1, 12).getTime();
const auto = (rows, opts = {}) => {
  let grid = rows;
  if (datesAcross(grid)) grid = transpose(grid, findHeader(grid));
  const header = findHeader(grid);
  const roles = guessRoles(grid, header);
  return { roles, ...buildImport({ rows: grid, header, roles, before, ...opts }) };
};

describe('readXlsx', () => {
  it('reads what Excel writes: dates, formulas, rich text, gaps, hidden sheets', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Net & Worth');
    ws.addRow(['Date', 'Checking', 'Total']);
    ws.addRow([new Date(Date.UTC(2020, 0, 31)), 1234.5, { formula: 'B2*2', result: 2469 }]);
    ws.addRow([new Date(Date.UTC(2020, 1, 29)), null, 7]);
    ws.getCell('A2').numFmt = 'mmm-yy';
    ws.getCell('A3').numFmt = 'm/d/yyyy';
    ws.getCell('B2').numFmt = '"$"#,##0.00_);[Red]("$"#,##0.00)';
    ws.getCell('A5').value = { richText: [{ text: 'a <b' }, { font: { bold: true }, text: '> c' }] };
    wb.addWorksheet('Secret', { state: 'hidden' }).addRow(['x']);
    const sheets = await readXlsx(await wb.xlsx.writeBuffer());
    expect(sheets.map(s => s.name)).toEqual(['Net & Worth']);
    expect(sheets[0].rows).toEqual([
      ['Date', 'Checking', 'Total'],
      [day(2020, 1, 31), 1234.5, 2469],
      [day(2020, 2, 29), null, 7],
      [],
      ['a <b> c'],
    ]);
  });

  it('says so when the file is something else', async () => {
    await expect(readXlsx(new TextEncoder().encode('hello there, not a zip file').buffer)).rejects.toThrow(/not an .xlsx/);
  });
});

it('reads dates and amounts the way people type them', () => {
  expect(dateOf('1/31/20')).toEqual(day(2020, 1, 31));
  expect(dateOf('Jan-20')).toEqual(day(2020, 1, 1));
  expect(dateOf('March 2019')).toEqual(day(2019, 3, 1));
  expect([dateOf('1,234.50'), dateOf('-500'), dateOf('Checking'), dateOf(1234)]).toEqual([null, null, null, null]);
  expect(['$1,234.50', '(500)', '-$20', '−3', 7, '-', '5%', 'n/a'].map(amountOf)).toEqual([1234.5, -500, -20, -3, 7, null, null, null]);
});

describe('layouts', () => {
  it('a column per account, ignoring the totals beside them', () => {
    const r = auto([
      ['My net worth'], [],
      ['Date', 'Checking', '401k', 'Chase Card', 'Total Assets', 'Net Worth', 'Change %'],
      [day(2020, 1, 31), 100, 900, 50, 1000, 950, 0.1],
      [day(2020, 2, 2), 150, null, -60, 1050, 990, 0.1],
      ['Notes', null, null, null, null, null, null],
      [day(2024, 1, 12), 1, 1, 1, 2, 1, 0],
    ]);
    expect(r.roles).toEqual(['date', 'asset', 'asset', 'liability', 'ignore', 'ignore', 'ignore']);
    expect([r.skipped, r.late]).toEqual([1, 1]);
    const s = importedSeries(r.data, day(2020, 2, 4).getTime());
    // The 1st carries January; February's blank 401(k) carries too, and a debt
    // counts the same whether it was typed as 60 or -60.
    expect(s.map(p => p.netWorth)).toEqual([950, 950, 990, 990]);
    expect(s[2]).toMatchObject({ assets: 1050, liabilities: 60, imported: true });
    const on = importedOnDay(r.data, day(2020, 2, 3).getTime());
    expect(on.netWorth).toBe(990);
    expect(on.lines[1]).toMatchObject({ name: '401k', balance: 900, asOf: day(2020, 1, 31).getTime() });
  });

  it('a row per account', () => {
    const r = auto([
      ['Date', 'Account', 'Class', 'Balance'],
      ['1/31/2020', 'Savings', 'Asset', '$500'],
      ['1/31/2020', 'Blue', 'Liability', '$20'],
      ['2/1/2020', 'savings', 'Asset', '$600'],
    ]);
    expect(r.roles).toEqual(['date', 'account', 'type', 'balance']);
    expect(r.data.accounts).toEqual([{ name: 'Savings', side: 'asset' }, { name: 'Blue', side: 'liability' }]);
    expect(importedSeries(r.data, day(2020, 2, 2).getTime()).map(p => p.netWorth)).toEqual([480, 580]);
  });

  it('dates across the top', () => {
    const r = auto([
      ['Account', day(2020, 1, 31), day(2020, 2, 1)],
      ['Checking', 100, 200],
      ['Car loan', 30, 20],
      ['Net worth', 70, 180],
    ]);
    expect(r.data.accounts.map(a => a.side)).toEqual(['asset', 'liability']);
    expect(importedSeries(r.data, day(2020, 2, 2).getTime()).map(p => p.netWorth)).toEqual([70, 180]);
  });

  it('totals, working out the missing one', () => {
    const r = auto([['Month', 'Assets', 'Net Worth'], ['Jan-20', 100, 70]]);
    expect(r.data).toEqual({ kind: 'totals', accounts: [], days: [['2020-01-01', 100, 30, 70]] });
    const only = auto([['Month', 'Net Worth'], ['Jan-20', 70]]);
    expect(importedSeries(only.data, day(2020, 1, 2).getTime())[0]).toMatchObject({ assets: null, netWorth: 70 });
  });
});

describe('mapping problems', () => {
  const rows = [['Date', 'A', 'Net'], ['1/31/2020', 1, 1]];
  const err = (roles, extra) => buildImport({ rows, header: 0, roles, before, ...extra }).error;
  it('explains each one', () => {
    expect(err(['ignore', 'asset', 'ignore'])).toMatch(/date/);
    expect(err(['date', 'asset', 'netWorth'])).toMatch(/not both/);
    expect(err(['date', 'balance', 'ignore'])).toMatch(/Account name/);
    expect(err(['date', 'totalAssets', 'ignore'])).toMatch(/Totals need/);
    expect(err(['date', 'asset', 'ignore'], { before: day(2019, 1, 1).getTime() })).toMatch(/already tracked/);
  });

  it('counts a day and account given two different balances', () => {
    const twice = [['Date', 'Account', 'Balance'], ['1/31/2020', 'Card', 5], ['1/31/2020', 'Card', 9]];
    expect(buildImport({ rows: twice, header: 0, roles: ['date', 'account', 'balance'], before }).repeats).toBe(1);
  });
});
