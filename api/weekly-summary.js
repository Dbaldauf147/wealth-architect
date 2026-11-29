import { readFileSync } from 'fs';
import { join } from 'path';
import nodemailer from 'nodemailer';
import { Resvg } from '@resvg/resvg-js';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { buildWeeklySummary, lastCompletedWeek } from '../src/lib/weeklySummary.js';
import { renderWeeklyEmailHtml } from '../src/lib/renderWeeklyEmail.js';
import { upcomingCardPayments, findPayingAccount } from '../src/lib/paymentReminder.js';
import { summarizeNextCardBill } from '../src/lib/nextCardBill.js';
import { readTrackerCommissions } from './_lib/trackerCommissions.js';
import {
  applyRulesToTransactions,
  applySubcategoryRulesToTransactions,
  applyOverrides,
} from '../src/lib/categorize.js';

const DAY_MAP = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

// Font for chart text, bundled so resvg can render labels without relying on
// (absent) system fonts in the serverless runtime. Loaded once per instance.
// Without it every chart comes out with its bars and no words, so it is
// looked for in both places a deployed function can find it — beside this
// module, and under the project root, where vercel.json's includeFiles puts
// it — and the response says whether it was found (chartText).
let FONT_BUFFER = null;
function getFontBuffer() {
  if (FONT_BUFFER) return FONT_BUFFER;
  const places = [
    () => new URL('./_assets/DejaVuSans.ttf', import.meta.url),
    () => join(process.cwd(), 'api', '_assets', 'DejaVuSans.ttf'),
  ];
  for (const place of places) {
    try {
      FONT_BUFFER = readFileSync(place());
      return FONT_BUFFER;
    } catch (err) {
      console.warn('Chart font load failed:', err.message);
    }
  }
  return null;
}

// Rasterize an SVG chart string to a PNG buffer at 2× the layout width for a
// crisp result on high-DPI displays.
function svgToPng(svg, width) {
  const font = getFontBuffer();
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: Math.round((width || 560) * 2) },
    font: font
      ? { fontBuffers: [font], loadSystemFonts: false, defaultFontFamily: 'DejaVu Sans' }
      : { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}

// Lazy singleton — Vercel may reuse the function instance across invocations.
function getFirestoreDb() {
  if (!getApps().length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw) return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON');
    }
    initializeApp({ credential: cert(parsed) });
  }
  return getFirestore();
}

async function fetchCategoryConfig() {
  const db = getFirestoreDb();
  if (!db) return null;
  try {
    const snap = await db.collection('config').doc('default').get();
    if (!snap.exists) return null;
    return snap.data() || null;
  } catch (err) {
    console.warn('Firestore config fetch failed:', err.message);
    return null;
  }
}

async function fetchTransactionsFromSheet() {
  const apiKey = process.env.SHEETS_API_KEY;
  const sheetId = process.env.SHEETS_SHEET_ID;
  if (!apiKey || !sheetId) throw new Error('Missing SHEETS_API_KEY or SHEETS_SHEET_ID env var');

  const url = `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent('Transactions')}!B1:O10000?key=${apiKey}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Sheets API error: ${res.status}`);
  const data = await res.json();
  const rows = data.values || [];
  if (rows.length < 2) return [];
  const headers = rows[0];
  return rows.slice(1).map(row => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = row[i] || ''; });
    return {
      date: obj['Date'] || '',
      description: obj['Description'] || '',
      category: obj['Category'] || '',
      amount: parseFloat((obj['Amount'] || '0').replace(/[$,]/g, '')) || 0,
      account: obj['Account'] || '',
      institution: obj['Institution'] || '',
      transactionId: obj['Transaction ID'] || '',
      // Full Description is what many category rules match against (the short
      // Description is often truncated). Without it, server-side rule matching
      // silently fails and the email shows transactions as uncategorized even
      // though the website categorizes them. Mirror sheets.js here.
      fullDescription: obj['Full Description'] || '',
    };
  }).filter(t => t.date && t.description);
}

function parseMoney(str) {
  if (!str) return 0;
  return parseFloat(String(str).replace(/[$,]/g, '')) || 0;
}

// Same Balances-tab parse as api/payment-reminder.js (which mirrors the
// client's fetchBalances), so the card list and checking balance match it.
async function fetchBalancesFromSheet() {
  const apiKey = process.env.SHEETS_API_KEY;
  const sheetId = process.env.SHEETS_SHEET_ID;
  if (!apiKey || !sheetId) throw new Error('Missing SHEETS_API_KEY or SHEETS_SHEET_ID env var');
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent('Balances')}!A1:H50?key=${apiKey}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Sheets API error: ${res.status}`);
  const rows = (await res.json()).values || [];
  const assets = [], liabilities = [];
  let section = null;
  for (const row of rows) {
    const colB = (row[1] || '').trim();
    const colC = (row[2] || '').trim();
    const colD = (row[3] || '').trim();
    const colF = (row[5] || '').trim();
    const colG = (row[6] || '').trim();
    const colH = (row[7] || '').trim();
    if (colB === 'UNGROUPED ASSET') { section = 'assets'; continue; }
    if (section === 'assets') {
      if (colB && colC && colD) assets.push({ name: colB, updated: colC, balance: parseMoney(colD) });
      if (colF && colG) liabilities.push({ name: colF, updated: colG, balance: parseMoney(colH) });
    }
  }
  return { assets, liabilities };
}

// The next card bill and what checking holds after it. Never allowed to cost
// the weekly email itself: any failure just leaves the block out.
async function buildNextCardBill(transactions, config, tz) {
  try {
    const balances = await fetchBalancesFromSheet();
    const prefs = (config && config.paymentReminderPrefs) || {};
    const last4 = process.env.PAYMENT_REMINDER_ACCOUNT_LAST4 || prefs.payingAccountLast4 || '1118';
    const asOf = new Date();
    const payments = upcomingCardPayments({
      transactions,
      balances,
      hiddenCards: (config && Array.isArray(config.hiddenCards)) ? config.hiddenCards : [],
      nicknames: { ...((config && config.accountNicknames) || {}), ...((config && config.accountGroups) || {}) },
      closeDays: (config && config.statementCloseDays) || {},
      asOf,
    });
    return summarizeNextCardBill({ payments, payingAccount: findPayingAccount(balances, last4), asOf, tz });
  } catch (err) {
    console.warn('Next card bill skipped:', err.message);
    return null;
  }
}

function inTodayInZone(zone = 'America/New_York') {
  // Returns the local weekday (0=Sun..6=Sat) in the given TZ
  const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short' });
  const name = f.format(new Date()).toLowerCase();
  return DAY_MAP[name.slice(0, 3)] ?? 0;
}

export default async function handler(req, res) {
  try {
    const isTest = req.query?.test === '1' || req.query?.test === 'true';
    // "Send Weekly Email" in the app: the real email, sent now rather than on
    // the configured day. Same content and subject as the cron's.
    const isManual = req.query?.manual === '1' || req.query?.manual === 'true';
    const recipientOverride = req.body?.recipient;

    // Firestore config (synced from the website). Read first so the send-day
    // gate can honor the day the user picked in Settings; env var and 'mon' are
    // fallbacks when nothing is set.
    //
    // Monday, not Sunday: the report covers the last *completed* Mon–Sun week,
    // and Sunday morning is the one moment that week has not finished yet. A
    // Sunday send therefore reports the week that ended six days earlier, while
    // Monday reports the one that ended the previous night.
    const config = await fetchCategoryConfig();

    // Cron-invoked calls come as GET from Vercel. Unless sent by hand, gate on day-of-week.
    if (!isTest && !isManual) {
      const configuredDay = ((config && config.weeklyEmailDay) || process.env.WEEKLY_EMAIL_DAY || 'mon').toLowerCase().slice(0, 3);
      const configuredIdx = DAY_MAP[configuredDay] ?? 0;
      const todayIdx = inTodayInZone(process.env.WEEKLY_EMAIL_TZ || 'America/New_York');
      if (configuredIdx !== todayIdx) {
        return res.status(200).json({ skipped: true, reason: `Today (${todayIdx}) != configured (${configuredIdx})` });
      }
    }

    const rawTransactions = await fetchTransactionsFromSheet();

    // Apply the same category rules + per-transaction overrides the website
    // applies, so the email reflects the same categorized view.
    let transactions = rawTransactions;
    if (config) {
      transactions = applyRulesToTransactions(transactions, config.categoryRules || []);
      transactions = applySubcategoryRulesToTransactions(transactions, config.subcategoryRules || []);
      transactions = applyOverrides(
        transactions,
        config.categoryOverrides || {},
        config.subcategoryOverrides || {},
        config.dateOverrides || {},
      );
    }

    // The commission still to be paid, for the month's projected income. If the
    // tracker can't be read the email still goes: the projection then carries
    // base salary only and says so.
    let commissions = null;
    try { commissions = await readTrackerCommissions(); }
    catch (err) { console.warn('weekly-summary: tracker unreadable:', err?.message || err); }

    const { start, end } = lastCompletedWeek();
    const summary = buildWeeklySummary({
      transactions,
      start,
      end,
      accountNicknames: (config && config.accountNicknames) || {},
      accountGroups: (config && config.accountGroups) || {},
      rangeExcludedCategories: (config && config.rangeExcludedCategories) || [],
      cardMap: (config && config.cardMap) || {},
      // null (not {}) so buildWeeklySummary can tell 'never configured' — which
      // falls back to the seed benefits — from a deliberately empty list.
      cardPromos: (config && config.cardPromos) || null,
      promoTags: (config && config.promoTags) || null,
      incomeCategories: (config && Array.isArray(config.incomeCategories)) ? config.incomeCategories : [],
      commissions,
    });

    summary.nextCardBill = await buildNextCardBill(transactions, config, process.env.WEEKLY_EMAIL_TZ || 'America/New_York');

    // Render charts to PNG and attach them inline (cid:) — Gmail and others
    // strip inline <svg>. If rasterizing a chart fails for any reason, fall
    // back to the inline SVG so the email still sends (chart just won't show
    // in SVG-stripping clients) rather than failing the whole send.
    const attachments = [];
    const html = renderWeeklyEmailHtml(summary, {
      sections: config && config.weeklyEmailSections,
      chart: (key, svg, meta) => {
        try {
          const png = svgToPng(svg, meta && meta.w);
          const cid = `${key}@wealth-architect`;
          attachments.push({ filename: `${key}.png`, content: png, cid, contentType: 'image/png' });
          const widthAttr = meta && meta.w ? ` width="${meta.w}"` : '';
          return `<img src="cid:${cid}"${widthAttr} style="display:block;max-width:100%;height:auto;border:0;" alt="" />`;
        } catch (err) {
          console.warn(`Chart "${key}" rasterize failed:`, err.message);
          return svg;
        }
      },
    });

    const user = process.env.GMAIL_USER;
    const pass = process.env.GMAIL_APP_PASSWORD;
    const to = recipientOverride || process.env.EMAIL_TO || user;
    if (!user || !pass) throw new Error('Missing GMAIL_USER or GMAIL_APP_PASSWORD env var');

    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user, pass },
    });

    const subject = isTest
      ? `[Test] Weekly Spending Summary — ${start.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}–${end.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`
      : `Weekly Spending Summary — ${start.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}–${end.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;

    await transporter.sendMail({
      from: `"Wealth Architect" <${user}>`,
      to,
      subject,
      html,
      attachments,
    });

    return res.status(200).json({
      sent: true,
      to,
      range: { start: start.toISOString(), end: end.toISOString() },
      transactionCount: summary.transactionCount,
      chartText: !!getFontBuffer(),
    });
  } catch (err) {
    console.error('weekly-summary error:', err);
    return res.status(500).json({ error: err.message || 'Unknown error' });
  }
}
