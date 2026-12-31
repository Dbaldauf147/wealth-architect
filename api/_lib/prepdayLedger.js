// The ledger as the page sees it, for the routes Prep Day reads: the sheet's
// transactions with the category rules and overrides applied, and the shared
// secret that guards them.
import { timingSafeEqual } from 'node:crypto';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { applyRulesToTransactions, applySubcategoryRulesToTransactions, applyOverrides } from '../../src/lib/categorize.js';

export function getFirestoreDb() {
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

/** Answers the request and returns false unless it carries the shared secret. */
export function fromPrepDay(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ error: 'Method not allowed' });
    return false;
  }
  res.setHeader('Cache-Control', 'no-store');
  const expected = (process.env.PREPDAY_SYNC_SECRET || '').trim();
  if (!expected) {
    res.status(503).json({ error: 'Prep Day is not connected yet. Set PREPDAY_SYNC_SECRET.' });
    return false;
  }
  if (!sameSecret(req.headers?.['x-wealth-sync-secret'], expected)) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
}

export async function loadTransactions(config) {
  let transactions = applyRulesToTransactions(await fetchTransactions(), config.categoryRules || []);
  transactions = applySubcategoryRulesToTransactions(transactions, config.subcategoryRules || []);
  return applyOverrides(transactions, config.categoryOverrides || {}, config.subcategoryOverrides || {}, config.dateOverrides || {});
}
