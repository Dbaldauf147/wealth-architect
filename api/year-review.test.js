import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const docs = {};
vi.mock('firebase-admin/app', () => ({ initializeApp: vi.fn(), cert: vi.fn(), getApps: () => [{}] }));
vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => ({
    collection: c => ({ doc: d => ({ get: async () => ({ exists: !!docs[`${c}/${d}`], data: () => docs[`${c}/${d}`] }) }) }),
  }),
}));
const { default: handler } = await import('./year-review.js');

function run({ secret = 's', query = { year: '2025' } } = {}) {
  return new Promise(resolve => {
    const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(body) { resolve({ code: this.code, body }); } };
    handler({ method: 'GET', query, headers: { 'x-wealth-sync-secret': secret } }, res);
  });
}
const sheet = rows => vi.fn(async () => ({ ok: true, json: async () => ({ values: [['Date', 'Description', 'Category', 'Amount', 'Account', 'Transaction ID'], ...rows] }) }));

describe('year-review export', () => {
  beforeEach(() => {
    vi.stubEnv('PREPDAY_SYNC_SECRET', 's'); vi.stubEnv('SHEETS_API_KEY', 'sheetkey'); vi.stubEnv('SHEETS_SHEET_ID', 'id');
    for (const k of Object.keys(docs)) delete docs[k];
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('is closed without the secret, and when none is set', async () => {
    expect((await run({ secret: 'no' })).code).toBe(401);
    vi.stubEnv('PREPDAY_SYNC_SECRET', '');
    expect((await run({ secret: '' })).code).toBe(503);
  });

  it('applies the category rules and overrides before counting', async () => {
    docs['config/default'] = { categoryRules: [{ description: 'mystery', category: 'Transfer' }], categoryOverrides: { x2: 'Travel' } };
    vi.stubGlobal('fetch', sheet([
      ['3/1/2025', 'Mystery', '', '-$1,000.00', 'Chase Checking', 'x1'],
      ['3/2/2025', 'Delta', 'Shopping', '-$250.00', 'Chase Checking', 'x2'],
    ]));
    const { code, body } = await run();
    expect(code).toBe(200);
    expect(body.spending).toBe(250);
    expect(body.topCategories).toEqual([{ name: 'Travel', amount: 250 }]);
    expect(body.months).toHaveLength(12);
  });

  it('keeps the Sheets key out of an error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('failed: ?key=sheetkey'); }));
    const { code, body } = await run();
    expect(code).toBe(500);
    expect(JSON.stringify(body)).not.toContain('sheetkey');
  });
});
