// A year of money in numbers, for Prep Day's Year in Review page
// (GET ?year=YYYY → src/lib/yearReview.js wealthYear).
//
// The same shared secret that links the two apps for Eating Out, used the other
// way round: here Prep Day calls us, sending PREPDAY_SYNC_SECRET in the
// x-wealth-sync-secret header. With no secret set the route is closed, not open.
import { timingSafeEqual } from 'node:crypto';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { wealthYear } from '../src/lib/yearReview.js';
import { applyRulesToTransactions, applySubcategoryRulesToTransactions, applyOverrides } from '../src/lib/categorize.js';

function getFirestoreDb() {
  if (!getApps().length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new Error('Missing FIREBASE_SERVICE_ACCOUNT_JSON');
    initializeApp({ credential: cert(JSON.parse(raw)) });
  }
  return getFirestore();
}

// Same Transactions-tab read as api/weekly-summary.js.
async function fetchTransactions() {
  const apiKey = process.env.SHEETS_API_KEY;
  const sheetId = process.env.SHEETS_SHEET_ID;
  if (!apiKey || !sheetId) throw new Error('Missing SHEETS_API_KEY or SHEETS_SHEET_ID env var');
  const range = encodeURIComponent('Transactions');
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}!B1:O10000?key=${apiKey}`);
  if (!r.ok) throw new Error(`Sheets API error: ${r.status}`);
  const [headers = [], ...rows] = (await r.json()).values || [];
  return rows.map(row => {
    const get = h => row[headers.indexOf(h)] || '';
    return {
      date: get('Date'),
      description: get('Description'),
      category: get('Category'),
      amount: parseFloat((get('Amount') || '0').replace(/[$,]/g, '')) || 0,
      account: get('Account'),
      transactionId: get('Transaction ID'),
      fullDescription: get('Full Description'),
    };
  }).filter(t => t.date && t.description);
}

function sameSecret(got, expected) {
  const a = Buffer.from(String(got || '').trim());
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'no-store');
  const expected = (process.env.PREPDAY_SYNC_SECRET || '').trim();
  if (!expected) return res.status(503).json({ error: 'Prep Day is not connected yet. Set PREPDAY_SYNC_SECRET.' });
  if (!sameSecret(req.headers?.['x-wealth-sync-secret'], expected)) return res.status(401).json({ error: 'Unauthorized' });

  const year = Number(req.query?.year);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return res.status(400).json({ error: 'year (YYYY) is required' });

  try {
    const db = getFirestoreDb();
    // The config carries the category rules. Without it spending would be
    // counted wrong, so a failed read fails the request rather than guessing.
    const [raw, configSnap, historySnap] = await Promise.all([
      fetchTransactions(),
      db.collection('config').doc('default').get(),
      db.collection('portfolioHistory').doc('daily').get().catch(() => null),
    ]);
    const config = configSnap.exists ? configSnap.data() || {} : {};
    let transactions = applyRulesToTransactions(raw, config.categoryRules || []);
    transactions = applySubcategoryRulesToTransactions(transactions, config.subcategoryRules || []);
    transactions = applyOverrides(transactions, config.categoryOverrides || {}, config.subcategoryOverrides || {}, config.dateOverrides || {});

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
    return res.status(200).json({
      year,
      ...wealthYear({ transactions, portfolioRows: historySnap?.exists ? historySnap.data()?.rows : [], year, today }),
    });
  } catch (err) {
    console.error('year-review failed:', err);
    // Not err.message: a Sheets failure can carry the request URL and its key.
    return res.status(500).json({ error: 'Could not read the ledger' });
  }
}
