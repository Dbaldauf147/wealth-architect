import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const docs = {};
vi.mock('firebase-admin/app', () => ({ initializeApp: vi.fn(), cert: vi.fn(), getApps: () => [{}] }));
vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => ({
    collection: c => ({ doc: d => ({ get: async () => ({ exists: !!docs[`${c}/${d}`], data: () => docs[`${c}/${d}`] }) }) }),
  }),
}));
const { default: handler } = await import('./card-benefits.js');

function run({ secret = 's', query = { year: '2027', today: '2027-03-10' } } = {}) {
  return new Promise(resolve => {
    const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(body) { resolve({ code: this.code, body }); } };
    handler({ method: 'GET', query, headers: { 'x-wealth-sync-secret': secret } }, res);
  });
}
const sheet = rows => vi.fn(async () => ({ ok: true, json: async () => ({ values: [['Date', 'Description', 'Category', 'Amount', 'Account', 'Transaction ID'], ...rows] }) }));

const lounge = { id: 'pp', card: 'Chase Sapphire Reserve', name: 'Priority Pass', value: 469, period: 'annual', completedAt: '2027-02-01' };

describe('card-benefits export', () => {
  beforeEach(() => {
    vi.stubEnv('PREPDAY_SYNC_SECRET', 's'); vi.stubEnv('SHEETS_API_KEY', 'sheetkey'); vi.stubEnv('SHEETS_SHEET_ID', 'id');
    for (const k of Object.keys(docs)) delete docs[k];
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('is closed without the secret, and needs a year and a day', async () => {
    expect((await run({ secret: 'no' })).code).toBe(401);
    expect((await run({ query: { year: '2027' } })).code).toBe(400);
  });

  it('leaves the ledger alone when every benefit is ticked by hand', async () => {
    docs['config/default'] = { cardPromos: [lounge] };
    const fetched = sheet([]);
    vi.stubGlobal('fetch', fetched);
    const { code, body } = await run();
    expect(code).toBe(200);
    expect(body.benefits).toMatchObject([{ id: 'pp', card: 'Chase Sapphire Reserve', full: 1, total: 1, done: true }]);
    expect(fetched).not.toHaveBeenCalled();
  });

  it('counts charges tagged to a benefit', async () => {
    docs['config/default'] = { cardPromos: [{ ...lounge, completedAt: '', value: 300 }], promoTags: { x1: 'pp' } };
    vi.stubGlobal('fetch', sheet([['3/1/2027', 'Delta', 'Travel', '-$150.00', 'Chase', 'x1']]));
    expect((await run()).body.benefits[0]).toMatchObject({ used: 0.5, full: 0, done: false });
  });

  it('answers with no benefits when there are none saved', async () => {
    expect((await run()).body.benefits).toEqual([]);
  });

  it('keeps the Sheets key out of an error', async () => {
    docs['config/default'] = { cardPromos: [lounge], promoTags: { x1: 'pp' } };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('failed: ?key=sheetkey'); }));
    const { code, body } = await run();
    expect(code).toBe(500);
    expect(JSON.stringify(body)).not.toContain('sheetkey');
  });
});
