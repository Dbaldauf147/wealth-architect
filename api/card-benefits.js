// How much of a year's card benefits were used, for Prep Day's Finance goals
// (GET ?year=YYYY&today=YYYY-MM-DD → src/lib/cardPromos.js cardBenefitsYear).
// Read from the Card Promotions page's own list, so one added there shows up.
//
// Guarded like year-review.js: PREPDAY_SYNC_SECRET in x-wealth-sync-secret.
import { cardBenefitsYear, promoIsTracked } from '../src/lib/cardPromos.js';
import { fromPrepDay, getFirestoreDb, loadTransactions } from './_lib/prepdayLedger.js';

export default async function handler(req, res) {
  if (!fromPrepDay(req, res)) return undefined;

  const year = Number(req.query?.year);
  const today = String(req.query?.today || '');
  if (!Number.isInteger(year) || year < 2000 || year > 2100 || !/^\d{4}-\d{2}-\d{2}$/.test(today)) {
    return res.status(400).json({ error: 'year (YYYY) and today (YYYY-MM-DD) are required' });
  }

  try {
    const snap = await getFirestoreDb().collection('config').doc('default').get();
    const config = snap.exists ? snap.data() || {} : {};
    const promos = Array.isArray(config.cardPromos) ? config.cardPromos : [];
    const promoTags = config.promoTags || null;
    // Only benefits that follow charges need the ledger.
    const transactions = promos.some(p => promoIsTracked(p, promoTags)) ? await loadTransactions(config) : [];
    return res.status(200).json({ year, benefits: cardBenefitsYear({ promos, transactions, promoTags, year, today }) });
  } catch (err) {
    console.error('card-benefits failed:', err);
    // Not err.message: a Sheets failure can carry the request URL and its key.
    return res.status(500).json({ error: 'Could not read the card benefits' });
  }
}
