// A year of money in numbers, for Prep Day's Year in Review page
// (GET ?year=YYYY → src/lib/yearReview.js wealthYear).
//
// The same shared secret that links the two apps for Eating Out, used the other
// way round: here Prep Day calls us, sending PREPDAY_SYNC_SECRET in the
// x-wealth-sync-secret header. With no secret set the route is closed, not open.
import { wealthYear } from '../src/lib/yearReview.js';
import { fromPrepDay, getFirestoreDb, loadTransactions } from './_lib/prepdayLedger.js';

export default async function handler(req, res) {
  if (!fromPrepDay(req, res)) return undefined;

  const year = Number(req.query?.year);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return res.status(400).json({ error: 'year (YYYY) is required' });

  try {
    const db = getFirestoreDb();
    // The config carries the category rules. Without it spending would be
    // counted wrong, so a failed read fails the request rather than guessing.
    const [configSnap, historySnap] = await Promise.all([
      db.collection('config').doc('default').get(),
      db.collection('portfolioHistory').doc('daily').get().catch(() => null),
    ]);
    const transactions = await loadTransactions(configSnap.exists ? configSnap.data() || {} : {});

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
