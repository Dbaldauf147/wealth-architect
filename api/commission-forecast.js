// Monthly email: this month's expected commission, deal by deal, with a total.
//
// Runs on the 1st (vercel.json). The month's commission is the one paid in
// its month-end paycheck (earned the month before), read live from the
// Prospect Tracker and projected exactly as the Commissions page does
// (lib/commissionForecast) — recorded amounts where the tracker has them,
// each live deal's last recorded month carried forward where it doesn't.
//
// The send is recorded in commissionForecastEmails/{YYYY-MM}, written only
// here through the Admin SDK, so a retried or repeated run doesn't email the
// month twice. If the tracker can't be read nothing is sent and nothing is
// recorded, so a manual re-run can still send it.
//
// Query:
//   ?dry=1         return the numbers and subject without emailing or recording
//   ?month=YYYY-MM another pay month instead of the current one
//   ?force=1       send even if this month was already emailed
//
// Env (all already used by the other crons):
//   FIREBASE_SERVICE_ACCOUNT_JSON, GMAIL_USER, GMAIL_APP_PASSWORD,
//   EMAIL_TO (optional), CRON_SECRET (optional), PUBLIC_SITE_URL (optional)

import nodemailer from 'nodemailer';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { monthForecast, monthKeyFrom, renderCommissionForecastEmail } from '../src/lib/commissionForecast.js';
import { readTrackerCommissions } from './_lib/trackerCommissions.js';

const SENT = 'commissionForecastEmails';

function getFirestoreDb() {
  if (!getApps().some(a => a.name === '[DEFAULT]')) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw) return null;
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON'); }
    initializeApp({ credential: cert(parsed) });
  }
  return getFirestore();
}

// Today in the owner's time zone: the cron runs in UTC.
function easternNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: 'numeric', day: 'numeric',
  }).formatToParts(new Date()).map(p => [p.type, p.value]));
  return new Date(Number(parts.year), Number(parts.month) - 1, Number(parts.day), 12);
}

export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const q = req.query || {};
  const dry = q.dry === '1' || q.dry === 'true';
  const force = q.force === '1' || q.force === 'true';
  const today = easternNow();
  const payMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(q.month || '')) ? String(q.month) : monthKeyFrom(today);

  try {
    let commissions;
    try { commissions = await readTrackerCommissions(); }
    catch (err) {
      console.warn('commission-forecast: tracker unreadable:', err?.message || err);
      return res.status(200).json({ sent: false, skipped: true, reason: 'The Prospect Tracker could not be read' });
    }

    const f = monthForecast(commissions, payMonth, today);
    const numbers = {
      month: f.payMonth, earnedMonth: f.earnedMonth, total: f.total, recorded: f.recorded, projected: f.projected,
      deals: f.deals.map(d => ({ deal: d.label, amount: d.amount, projected: d.projected })),
    };
    const rendered = renderCommissionForecastEmail(f, {
      siteUrl: process.env.PUBLIC_SITE_URL || 'https://wealth-architect-delta.vercel.app',
    });
    if (dry) return res.status(200).json({ sent: false, dry: true, subject: rendered.subject, ...numbers });

    const db = getFirestoreDb();
    if (!db) throw new Error('Missing FIREBASE_SERVICE_ACCOUNT_JSON env var');
    const ref = db.collection(SENT).doc(payMonth);
    if (!force) {
      const prior = await ref.get();
      if (prior.exists) return res.status(200).json({ sent: false, alreadySent: prior.data()?.sentAt || true, ...numbers });
    }

    const user = process.env.GMAIL_USER;
    const pass = process.env.GMAIL_APP_PASSWORD;
    if (!user || !pass) throw new Error('Missing GMAIL_USER or GMAIL_APP_PASSWORD env var');
    const to = process.env.EMAIL_TO || user;
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com', port: 465, secure: true, auth: { user, pass },
    });
    await transporter.sendMail({ from: `"Wealth Architect" <${user}>`, to, subject: rendered.subject, html: rendered.html, text: rendered.text });

    // Recorded only after the send succeeds, so a failed send can be re-run.
    await ref.set({ sentAt: new Date().toISOString(), month: f.payMonth, total: f.total, deals: f.deals.length }).catch(err => {
      console.warn('commission-forecast record failed:', err?.message || err);
    });

    return res.status(200).json({ sent: true, to, subject: rendered.subject, ...numbers });
  } catch (err) {
    console.error('commission-forecast error:', err);
    return res.status(500).json({ error: err.message || 'Unknown error' });
  }
}
