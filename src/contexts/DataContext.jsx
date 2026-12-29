import { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { doc, onSnapshot, setDoc, updateDoc, collection, query, orderBy, limit } from 'firebase/firestore';
import { scrambleImport } from '../lib/netWorthImport';
import { dropReplacedAccounts, linkBalancesToHistory } from '../lib/netWorthSeries';
import { fetchTransactions, fetchBalances, fetchBalanceHistory, computeAnalytics } from '../utils/sheets';
import { db } from '../firebase';
import { startSync, stepSync, finishSync } from '../lib/syncProgress';
import { pendingApplications } from '../lib/alertMatch';
import { matchAmazonOrders, applyAmazonCategories } from '../lib/amazonOrders';
import {
  normalizeDesc,
  txnFallbackKey,
  ruleMatches,
  sameFilters,
  applyRulesToTransactions,
  applySubcategoryRulesToTransactions,
  applyOverrides,
} from '../lib/categorize';
import { normalizeEmailSections } from '../lib/renderWeeklyEmail';
import { normalizeSpendPrefs, mergeSpendPrefs, spendPrefsFromLegacy } from '../lib/monthFilter';
import { SEED_PROMOS } from '../lib/cardPromos';
import { keepRentDismissals } from '../lib/rentDuplicates';
import { paymentFromTransaction, mergeLoan, withBalanceEntry } from '../lib/loanInterest';
import { withMarginEntry } from '../lib/loanMargin';
import { mergePromos, mergeTrades } from '../lib/syncMerge';
import {
  normalizeExpenses as normalizeSplitwiseExpenses,
  summarizeBalances as summarizeSplitwiseBalances,
  summarizeExpenses as summarizeSplitwiseExpenses,
  attachTransactionMatches,
} from '../lib/splitwise';
import {
  makeScrambler, scrambleTransactions, scrambleBalances, scrambleBalanceHistory,
  scrambleRobinhood, scrambleCustomItems, scrambleLoan, scrambleAccountMaps,
  scrambleHiddenCards, scramblePaymentPrefs, scrambleNotes,
} from '../lib/privacy';

const CONFIG_DOC_PATH = ['config', 'default'];
const ALERTS_PATH = 'spendAlerts';
// What each day-before payment reminder actually told you it would be. Written
// by the cron that sends the email (Admin SDK, so rules don't apply to it);
// read here so the Cards schedule can show the emailed figure rather than a
// re-derivation of it. See firestore.rules.
const PAYMENT_REMINDERS_PATH = 'paymentReminders';
// One document per purchase, and every device reads the collection, so the
// subscription is capped rather than left to grow without limit.
const ALERTS_LIMIT = 60;
// Amazon orders read out of the user's Gmail by api/amazon-email. Read-only
// here; the review deck joins them to card rows to suggest categories. The cap
// is about a year and a half of ordering, which is also how far back a
// backfill is worth learning from.
const AMAZON_ORDERS_PATH = 'amazonOrders';
const AMAZON_ORDERS_LIMIT = 600;

const DataContext = createContext(null);
const DataActionsContext = createContext(null);

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch { return fallback; }
}

function saveJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

const loadHiddenIds = () => new Set(loadJSON('hiddenTransactionIds', []));
const saveHiddenIds = (ids) => saveJSON('hiddenTransactionIds', [...ids]);
const loadCategoryRules = () => loadJSON('categoryRules', []);
const saveCategoryRules = (v) => saveJSON('categoryRules', v);
const loadSubcategoryRules = () => loadJSON('subcategoryRules', []);
const saveSubcategoryRules = (v) => saveJSON('subcategoryRules', v);
const loadCategoryOverrides = () => loadJSON('categoryOverrides', {});
const saveCategoryOverrides = (v) => saveJSON('categoryOverrides', v);
const loadSubcategoryOverrides = () => loadJSON('subcategoryOverrides', {});
const saveSubcategoryOverrides = (v) => saveJSON('subcategoryOverrides', v);
const loadDateOverrides = () => loadJSON('dateOverrides', {});
const saveDateOverrides = (v) => saveJSON('dateOverrides', v);
const loadNotes = () => loadJSON('transactionNotes', {});
const saveNotes = (v) => saveJSON('transactionNotes', v);
// Charges flagged as needing to be split with other people. Keyed by
// transaction id; the value carries what was sent to Rally so a re-send is
// recognisable as the same expense rather than a second one.
// { [transactionId]: { note, event, pushedAt, rallyId, error } }
const loadSplitTags = () => loadJSON('splitTags', {});
const saveSplitTags = (v) => saveJSON('splitTags', v);
const loadAccountNicknames = () => {
  // One-time migration: the Assets/Overview pages historically wrote to
  // 'wa-account-nicknames' (localStorage only, no Firestore sync). Pull any
  // existing data into the synced 'accountNicknames' store the first time we
  // see it.
  const current = loadJSON('accountNicknames', null);
  if (current && Object.keys(current).length > 0) return current;
  const legacy = loadJSON('wa-account-nicknames', null);
  if (legacy && Object.keys(legacy).length > 0) {
    saveJSON('accountNicknames', legacy);
    try { localStorage.removeItem('wa-account-nicknames'); } catch { /* ignore */ }
    return legacy;
  }
  return current || {};
};
const saveAccountNicknames = (v) => saveJSON('accountNicknames', v);
const loadAccountGroups = () => loadJSON('accountGroups', {});
const saveAccountGroups = (v) => saveJSON('accountGroups', v);
const loadAssetClasses = () => loadJSON('assetClasses', {});
const saveAssetClasses = (v) => saveJSON('assetClasses', v);
// Net Worth snapshot labels. `netWorthCategories` maps an account name to
// Retirement / Liquid Assets / Non Liquid Assets / Liabilities / Excluded;
// `netWorthLiquidCategories` splits the liquid ones into Stocks - House /
// Stocks / Cash. Both hold only what the user explicitly set — the page falls
// back to a guess for anything unlisted, so an empty map still renders.
const loadNetWorthCategories = () => loadJSON('netWorthCategories', {});
const saveNetWorthCategories = (v) => saveJSON('netWorthCategories', v);
const loadNetWorthLiquidCategories = () => loadJSON('netWorthLiquidCategories', {});
const saveNetWorthLiquidCategories = (v) => saveJSON('netWorthLiquidCategories', v);
// Snapshot settings: the tax haircut applied to the "Stocks - House" bucket,
// and the earmarks (wedding, ring, …) charged against the investable total.
const DEFAULT_NET_WORTH_PREFS = { saleTaxRate: 0.10, earmarks: [] };
const loadNetWorthPrefs = () => {
  const stored = loadJSON('netWorthPrefs', null);
  if (!stored || typeof stored !== 'object') return { ...DEFAULT_NET_WORTH_PREFS };
  return {
    ...DEFAULT_NET_WORTH_PREFS,
    ...stored,
    earmarks: Array.isArray(stored.earmarks) ? stored.earmarks : [],
  };
};
const saveNetWorthPrefs = (v) => saveJSON('netWorthPrefs', v);

// Custom user-entered assets and liabilities — for things Tiller doesn't
// see (real estate, vehicles, private holdings, etc.). The values used to
// live on AssetsPage in localStorage only ('wa-custom-assets' /
// 'wa-custom-liabilities'); we now sync them through Firestore so they
// follow the user across devices, and migrate the legacy keys on first
// hydration if the user has anything stored there.
const loadCustomAssets = () => {
  const current = loadJSON('customAssets', null);
  if (Array.isArray(current) && current.length > 0) return current;
  const legacy = loadJSON('wa-custom-assets', null);
  if (Array.isArray(legacy) && legacy.length > 0) {
    saveJSON('customAssets', legacy);
    try { localStorage.removeItem('wa-custom-assets'); } catch { /* ignore */ }
    return legacy;
  }
  return Array.isArray(current) ? current : [];
};
const saveCustomAssets = (v) => saveJSON('customAssets', v);
const loadCustomLiabilities = () => {
  const current = loadJSON('customLiabilities', null);
  if (Array.isArray(current) && current.length > 0) return current;
  const legacy = loadJSON('wa-custom-liabilities', null);
  if (Array.isArray(legacy) && legacy.length > 0) {
    saveJSON('customLiabilities', legacy);
    try { localStorage.removeItem('wa-custom-liabilities'); } catch { /* ignore */ }
    return legacy;
  }
  return Array.isArray(current) ? current : [];
};
const saveCustomLiabilities = (v) => saveJSON('customLiabilities', v);
const loadCustomAssetClasses = () => loadJSON('customAssetClasses', []);
const saveCustomAssetClasses = (v) => saveJSON('customAssetClasses', v);

// Cards the user has marked hidden on the Cards Optimizer / Schedule
// pages. Synced via Firestore so the server-side payment-reminder cron
// respects the same hide list. Legacy 'wa-hidden-cards' is migrated.
const loadHiddenCards = () => {
  const current = loadJSON('hiddenCards', null);
  if (Array.isArray(current) && current.length > 0) return current;
  const legacy = loadJSON('wa-hidden-cards', null);
  if (Array.isArray(legacy) && legacy.length > 0) {
    saveJSON('hiddenCards', legacy);
    try { localStorage.removeItem('wa-hidden-cards'); } catch { /* ignore */ }
    return legacy;
  }
  return Array.isArray(current) ? current : [];
};
const saveHiddenCards = (v) => saveJSON('hiddenCards', v);

// Card payment reminder preferences — synced via Firestore so the
// server cron honors enable/disable and paying-account changes.
const DEFAULT_PAYMENT_REMINDER_PREFS = { enabled: true, payingAccountLast4: '1118' };
const loadPaymentReminderPrefs = () => {
  const stored = loadJSON('paymentReminderPrefs', null);
  return { ...DEFAULT_PAYMENT_REMINDER_PREFS, ...(stored || {}) };
};
const savePaymentReminderPrefs = (v) => saveJSON('paymentReminderPrefs', v);
// Google Calendar auto-sync preferences — synced via Firestore so the server
// cron (api/calendar-sync.js) honors enable/disable. Reuses the payment
// reminder's paying-account setting, so only an on/off flag lives here.
const DEFAULT_CALENDAR_SYNC_PREFS = { enabled: true };
const loadCalendarSyncPrefs = () => {
  const stored = loadJSON('calendarSyncPrefs', null);
  return { ...DEFAULT_CALENDAR_SYNC_PREFS, ...(stored || {}) };
};
const saveCalendarSyncPrefs = (v) => saveJSON('calendarSyncPrefs', v);
// Splitwise. Only the preferences are stored — the balances and expenses
// themselves are live data read through /api/splitwise on every load, never
// cached into the config doc, because a stale 'you are owed $340' is worse
// than no number at all. `inNetWorth` is a toggle rather than a constant
// because a split charge is already on a card statement, so counting the
// receivable too is a defensible choice but not the only one.
const DEFAULT_SPLITWISE_PREFS = { inNetWorth: true, days: 90 };
const loadSplitwisePrefs = () => {
  const stored = loadJSON('splitwisePrefs', null);
  return { ...DEFAULT_SPLITWISE_PREFS, ...(stored || {}) };
};
const saveSplitwisePrefs = (v) => saveJSON('splitwisePrefs', v);
// Spending → This month: the categories switched off and your own expected
// month totals (lib/monthFilter). Synced so Overshot and the weekly email
// project the same month. Before it synced it lived in three browser-only
// keys, which seed it the first time.
const loadSpendMonthPrefs = () => {
  const stored = loadJSON('spendMonthPrefs', null);
  if (stored) return normalizeSpendPrefs(stored);
  const raw = k => { try { return localStorage.getItem(k); } catch { return null; } };
  return spendPrefsFromLegacy({
    hidden: raw('wa-spend-month-hidden'),
    monthHidden: raw('wa-spend-month-hidden-this-month'),
    expected: raw('wa-spend-month-expected'),
  });
};
const saveSpendMonthPrefs = (v) => saveJSON('spendMonthPrefs', v);
// Commissions page: which deal columns have been checked off ("figured out")
// in the paycheck popup. { figured: { [dealKey]: 'YYYY-MM-DD' | null } } —
// unmarking stores null rather than deleting, so a device that still has the
// mark can't merge it back in.
const loadCommissionReview = () => loadJSON('commissionReview', null) || {};
const saveCommissionReview = (v) => saveJSON('commissionReview', v);
// Weekly-email section order + visibility — synced via Firestore so the server
// cron renders sections in the user's chosen order. Stored as [{id, enabled}];
// normalizeEmailSections fills in defaults / drops unknown ids.
const loadWeeklyEmailSections = () => normalizeEmailSections(loadJSON('weeklyEmailSections', null));
const saveWeeklyEmailSections = (v) => saveJSON('weeklyEmailSections', v);
// Day-of-week ('Sun'..'Sat') the weekly-summary cron sends on. Synced to
// Firestore so the Vercel Function reads the user's choice; null = server default.
const loadWeeklyEmailDay = () => loadJSON('weeklyEmailDay', null);
const saveWeeklyEmailDay = (v) => saveJSON('weeklyEmailDay', v);
const loadCustomCategories = () => loadJSON('customCategories', []);
const saveCustomCategories = (v) => saveJSON('customCategories', v);
const loadHiddenCategories = () => new Set(loadJSON('hiddenCategories', []));
const saveHiddenCategories = (cats) => saveJSON('hiddenCategories', [...cats]);
// Categories the user has opted out of the Normal Range Tracker. Synced via
// Firestore so the server-side weekly email also drops them from its
// "Above Normal Range" section. Stored as a plain string array.
const loadRangeExcludedCategories = () => loadJSON('rangeExcludedCategories', []);
const saveRangeExcludedCategories = (v) => saveJSON('rangeExcludedCategories', v);
// Transfer is money moving between the user's own accounts, not spending, so it
// has no business leading a list of categories that overspent. Added to the
// exclusion list exactly once per account (mergeConfig does it, since only the
// merge can see both sides), and this flag records that it happened — otherwise
// turning Transfer back on would be undone by the next device to load.
const RANGE_EXCLUDED_SEED = ['Transfer'];
const loadRangeExcludedSeeded = () => loadJSON('rangeExcludedSeeded', false) === true;
const saveRangeExcludedSeeded = (v) => saveJSON('rangeExcludedSeeded', !!v);
// Short-term loan tracker — a single loan the user is paying daily interest on.
// Stored as one object { name, lender, principal, rate, rateType, startDate,
// note, payments: [{ id, date, amount, note }] }, or null when no loan is set.
// Synced via Firestore so the loan + its payment log follow the user.
const loadShortTermLoan = () => loadJSON('shortTermLoan', null);
const saveShortTermLoan = (v) => saveJSON('shortTermLoan', v);
// Trades imported from a Robinhood activity export, used by the Stock
// Performance page to benchmark against the S&P 500. Stored as one object
// { trades: [{date, symbol, side, quantity, price, amount}], importedAt,
// source, skipped, truncated }, or null when nothing is imported. Synced so
// the import follows the user across devices.
// Which physical card each account maps to, for the Card Promotions reward
// analysis. Lived in localStorage under 'cardRateProfiles' and so was
// invisible to the server, which is why the weekly email could not report on
// it — the cron reads Firestore, not the browser. Migrated on first load.
const loadCardMap = () => {
  const current = loadJSON('cardMap', null);
  if (current && Object.keys(current).length > 0) return current;
  const legacy = loadJSON('cardRateProfiles', null);
  if (legacy && Object.keys(legacy).length > 0) {
    saveJSON('cardMap', legacy);
    return legacy;
  }
  return current || {};
};
const saveCardMap = (v) => saveJSON('cardMap', v);

// Statement closing day per card account (1–31), set on the Transactions
// page's Statement column when the estimate from payments is wrong.
const loadStatementCloseDays = () => loadJSON('statementCloseDays', {}) || {};
const saveStatementCloseDays = (v) => saveJSON('statementCloseDays', v);
// Eating-out charges matched to Prep Day spots (see lib/placeMatch.js and the
// Eating Out page). placeLinks: { [txnKey]: { placeId, placeName } } — one per
// charge sent to Prep Day as a visit. placeRules: { [merchantKey]: { placeId,
// placeName } } — "this merchant is this spot", so the next charge from it is
// suggested without asking.
const loadPlaceLinks = () => loadJSON('placeLinks', {}) || {};
const savePlaceLinks = (v) => saveJSON('placeLinks', v);
const loadPlaceRules = () => loadJSON('placeRules', {}) || {};
const savePlaceRules = (v) => saveJSON('placeRules', v);

// Card promotions — the credits each card gives back. Same story as cardMap
// above: these lived in localStorage, written straight from CardPromosPage, so
// the weekly-email cron (which reads Firestore, not a browser) had no way to
// see them. Synced now.
//
// null means "never configured", which is different from an empty list: null
// falls back to the seed benefits, [] is a user who deleted them all and meant
// it. Keeping that distinction is what stops a fresh device's seed list from
// overwriting a curated one during the hydration merge.
const loadCardPromos = () => loadJSON('cardPromos', null);
const saveCardPromos = (v) => saveJSON('cardPromos', v);
// When the promo list was last edited, so the load-time merge can tell a
// stale device's list from a newer one (see mergePromos).
const loadCardPromosUpdatedAt = () => loadJSON('cardPromosUpdatedAt', null);
const saveCardPromosUpdatedAt = (v) => saveJSON('cardPromosUpdatedAt', v);

// Vendor spend alerts — "tell me when I pass $X at Y" (see lib/vendorAlerts).
// Synced so the daily vendor-alerts cron can read them, and stamped like the
// promos so a stale device can't overwrite a newer list on load.
const loadVendorAlerts = () => loadJSON('vendorAlerts', []) || [];
const saveVendorAlerts = (v) => saveJSON('vendorAlerts', v);
const loadVendorAlertsUpdatedAt = () => loadJSON('vendorAlertsUpdatedAt', null);
const saveVendorAlertsUpdatedAt = (v) => saveJSON('vendorAlertsUpdatedAt', v);
// Watched vendors — rules (same filters as auto-categorization) whose matching
// transactions get flagged on the Transactions page (see lib/watchedVendors).
const loadWatchedVendors = () => loadJSON('watchedVendors', []) || [];
const saveWatchedVendors = (v) => saveJSON('watchedVendors', v);
const loadWatchedVendorsUpdatedAt = () => loadJSON('watchedVendorsUpdatedAt', null);
const saveWatchedVendorsUpdatedAt = (v) => saveJSON('watchedVendorsUpdatedAt', v);

// Transactions hand-tagged to a card promotion, as { [transactionId]: promoId }.
// The promos' match rules only get you so far — a $300 travel credit redeemed
// against one specific hotel charge has no rule that describes it. Synced so
// the Card Promotions page and the weekly email count the same redemptions.
const loadPromoTags = () => loadJSON('promoTags', {});
const savePromoTags = (v) => saveJSON('promoTags', v);

// Demo mode. Stored locally and *not* included in the Firestore payload:
// it is a property of the screen you are standing in front of, not of the
// account, so turning it on to show a colleague must not blank out the
// numbers on your phone. The seed lives alongside it so aliases and the
// scaling factor stay put while someone is looking at the page.
const loadPrivacyMode = () => loadJSON('privacyMode', false) === true;
const savePrivacyMode = (v) => saveJSON('privacyMode', !!v);
const loadPrivacySeed = () => {
  const existing = loadJSON('privacySeed', null);
  if (typeof existing === 'string' && existing) return existing;
  const seed = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  saveJSON('privacySeed', seed);
  return seed;
};

const loadRobinhoodTrades = () => {
  const stored = loadJSON('robinhoodTrades', null);
  if (!stored) return null;
  // Imports written before this shape change stored nonTradeCodes as
  // [code, count] pairs — an array of arrays, which Firestore refuses. That
  // rejection failed the entire config document, so nothing synced at all.
  // Normalize on read so existing data heals itself on the next write.
  const pairs = stored.skipped?.nonTradeCodes;
  if (Array.isArray(pairs) && pairs.some(Array.isArray)) {
    return {
      ...stored,
      skipped: {
        ...stored.skipped,
        nonTradeCodes: pairs.map(r => (Array.isArray(r) ? { code: r[0], count: r[1] } : r)),
      },
    };
  }
  return stored;
};
const saveRobinhoodTrades = (v) => saveJSON('robinhoodTrades', v);
// Transactions-page category triage buckets. A category sits in exactly one
// bucket: 'income', 'organized', or (default) 'needs review' = in neither set.
// Synced so the Needs-Review/Organized/Income split matches across devices.
const loadOrganizedCategories = () => new Set(loadJSON('organizedCategories', []));
const saveOrganizedCategories = (s) => saveJSON('organizedCategories', [...s]);
const loadIncomeCategories = () => new Set(loadJSON('incomeCategories', []));
const saveIncomeCategories = (s) => saveJSON('incomeCategories', [...s]);
// Saved filter/column views on the Transactions page, keyed by name.
const loadSavedTxnViews = () => loadJSON('savedTxnViews', {});
const saveSavedTxnViews = (v) => saveJSON('savedTxnViews', v);
// Categories/subcategories hidden from the Transactions-page charts, and the
// per-column widths of the transactions table. Synced so the chart hide-state
// and table layout match across devices. (Active view selection stays local.)
const loadChartHiddenCats = () => new Set(loadJSON('chartHiddenCats', []));
const saveChartHiddenCats = (s) => saveJSON('chartHiddenCats', [...s]);
const loadChartHiddenSubs = () => new Set(loadJSON('chartHiddenSubs', []));
const saveChartHiddenSubs = (s) => saveJSON('chartHiddenSubs', [...s]);
const loadTxnColumnWidths = () => loadJSON('txnColumnWidths', {});
const saveTxnColumnWidths = (v) => saveJSON('txnColumnWidths', v);
// Per-category chart color overrides (name -> hex) and which transaction-table
// columns are visible. Synced so colors and column selection match across
// devices. visibleColumns is an array of column keys, or null = "show all"
// (the page fills in its default column set when this is null).
const loadCategoryColors = () => loadJSON('categoryColors', {});
const saveCategoryColors = (v) => saveJSON('categoryColors', v);
// Colors chosen for the Cards page's Payment Calendar: { [card name]: '#hex' },
// plus a '__paycheck' entry for paycheck chips. Unset = the default.
const loadCalendarColors = () => loadJSON('calendarColors', {});
const saveCalendarColors = (v) => saveJSON('calendarColors', v);
const loadVisibleColumns = () => loadJSON('visibleColumns', null);
const saveVisibleColumns = (v) => saveJSON('visibleColumns', v);
// Active saved-view selection (string name; '' = none). Stored as a raw string
// (not JSON) to match the page's historical writes.
const loadActiveTxnView = () => { try { return localStorage.getItem('activeTxnView') || ''; } catch { return ''; } };
const saveActiveTxnView = (v) => { try { if (v) localStorage.setItem('activeTxnView', v); else localStorage.removeItem('activeTxnView'); } catch { /* ignore */ } };
// Transactions-page display toggles. Stored null when unset so the cross-device
// merge can fall back to the other device's value, then the default.
const loadShowAccounts = () => loadJSON('showAccounts', null);
const saveShowAccounts = (v) => saveJSON('showAccounts', v);
const loadPareto8020View = () => loadJSON('pareto8020View', null);
const savePareto8020View = (v) => saveJSON('pareto8020View', v);
// Rent-collision warnings the user has answered with "these are both real",
// keyed by the month the payments landed in. Synced rather than kept on the
// device: answering the warning is a decision about the ledger, and it has to
// stay answered on the phone as well as the laptop.
const loadRentDupeDismissed = () => new Set([
  ...(loadJSON('rentDupeDismissed', []) || []),
  // The first version keyed each dismissal to the payment offered for the move,
  // so a re-sync that renumbered transactions brought the answered warning
  // straight back. Carry those forward as dismissals of their month.
  ...(loadJSON('rentDupeDismissed:v1', []) || []).map(k => String(k).split(':').slice(0, 2).join(':')),
]);
const saveRentDupeDismissed = (s) => saveJSON('rentDupeDismissed', [...s]);

// ── Stale-while-revalidate cache for sheet data ─────────────────────────
// The Google Sheets fetch is the slowest part of a cold load. We persist
// the last successful result here so subsequent visits render instantly
// from disk while a fresh fetch runs in the background. Stored as a
// single blob so reads/writes stay atomic across the three datasets.
const SHEET_CACHE_KEY = 'sheetDataCache:v1';
function loadSheetCache() {
  const raw = loadJSON(SHEET_CACHE_KEY, null);
  if (!raw || typeof raw !== 'object') return null;
  return {
    transactions: Array.isArray(raw.transactions) ? raw.transactions : [],
    balances: raw.balances || null,
    balanceHistory: Array.isArray(raw.balanceHistory) ? raw.balanceHistory : [],
    lastSync: raw.lastSync || null,
  };
}
function saveSheetCache(payload) {
  try {
    saveJSON(SHEET_CACHE_KEY, {
      transactions: payload.transactions,
      balances: payload.balances,
      balanceHistory: payload.balanceHistory,
      lastSync: payload.lastSync,
    });
  } catch (err) {
    // localStorage can throw on quota; cache is a best-effort optimization.
    console.warn('Failed to cache sheet data:', err.message);
  }
}

// ── Union-merge helpers for two-way cross-device sync ────────────────────
function ruleKey(r) {
  return JSON.stringify([
    normalizeDesc(r.description || ''),
    r.sign || null,
    r.minAmount != null && r.minAmount !== '' ? Number(r.minAmount) : null,
    r.maxAmount != null && r.maxAmount !== '' ? Number(r.maxAmount) : null,
  ]);
}

function unionRules(local, remote) {
  const seen = new Set();
  const out = [];
  // Remote first so on duplicate filters remote's category target wins.
  for (const rule of remote || []) {
    const k = ruleKey(rule);
    if (seen.has(k)) continue;
    seen.add(k); out.push(rule);
  }
  for (const rule of local || []) {
    const k = ruleKey(rule);
    if (seen.has(k)) continue;
    seen.add(k); out.push(rule);
  }
  return out;
}

function unionMap(local, remote) {
  // Remote wins on overlapping keys (most recently synced).
  return { ...(local || {}), ...(remote || {}) };
}

function unionStringArray(local, remote) {
  const set = new Set();
  for (const s of remote || []) set.add(s);
  for (const s of local || []) set.add(s);
  return [...set];
}

function unionSet(localSet, remoteArray) {
  const out = new Set(localSet);
  for (const s of remoteArray || []) out.add(s);
  return out;
}

// Merge arrays of objects keyed by `name`. Local entries win on conflict —
// the assumption is that any edit happened on the device with the more
// recent local copy. Used for customAssets / customLiabilities.
function unionByName(local, remote) {
  const byName = new Map();
  for (const item of remote || []) {
    if (item && item.name) byName.set(item.name, item);
  }
  for (const item of local || []) {
    if (item && item.name) byName.set(item.name, item);
  }
  return Array.from(byName.values());
}

function mergedDiffersFromRemote(merged, remote) {
  const checks = [
    [merged.categoryRules, remote.categoryRules],
    [merged.subcategoryRules, remote.subcategoryRules],
    [merged.customCategories, remote.customCategories],
    [merged.customAssets, remote.customAssets],
    [merged.customLiabilities, remote.customLiabilities],
    [merged.customAssetClasses, remote.customAssetClasses],
    [merged.hiddenCards, remote.hiddenCards],
    [[...merged.hiddenCategories], remote.hiddenCategories],
    [merged.rangeExcludedCategories, remote.rangeExcludedCategories],
    [[...merged.organizedCategories], remote.organizedCategories],
    [[...merged.incomeCategories], remote.incomeCategories],
    [[...merged.chartHiddenCats], remote.chartHiddenCats],
    [[...merged.chartHiddenSubs], remote.chartHiddenSubs],
    [[...merged.hiddenTransactionIds], remote.hiddenTransactionIds],
    [[...merged.rentDupeDismissed], remote.rentDupeDismissed],
  ];
  for (const [a, b] of checks) {
    if (!Array.isArray(b) || a.length !== b.length) return true;
  }
  const maps = [
    [merged.categoryOverrides, remote.categoryOverrides],
    [merged.subcategoryOverrides, remote.subcategoryOverrides],
    [merged.dateOverrides, remote.dateOverrides],
    [merged.transactionNotes, remote.transactionNotes],
    [merged.accountNicknames, remote.accountNicknames],
    [merged.accountGroups, remote.accountGroups],
    [merged.cardMap, remote.cardMap],
    [merged.statementCloseDays, remote.statementCloseDays],
    [merged.placeLinks, remote.placeLinks],
    [merged.placeRules, remote.placeRules],
    [merged.promoTags, remote.promoTags],
    [merged.assetClasses, remote.assetClasses],
    [merged.netWorthCategories, remote.netWorthCategories],
    [merged.netWorthLiquidCategories, remote.netWorthLiquidCategories],
    [merged.paymentReminderPrefs, remote.paymentReminderPrefs],
    [merged.calendarSyncPrefs, remote.calendarSyncPrefs],
    [merged.splitwisePrefs, remote.splitwisePrefs],
    [merged.commissionReview, remote.commissionReview],
    [merged.savedTxnViews, remote.savedTxnViews],
    [merged.txnColumnWidths, remote.txnColumnWidths],
    [merged.categoryColors, remote.categoryColors],
    [merged.calendarColors, remote.calendarColors],
  ];
  if ((merged.rangeExcludedSeeded === true) !== (remote.rangeExcludedSeeded === true)) return true;
  for (const [a, b] of maps) {
    const bObj = b && typeof b === 'object' ? b : {};
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(bObj);
    if (aKeys.length !== bKeys.length) return true;
    for (const k of aKeys) {
      if (a[k] !== bObj[k]) return true;
    }
  }
  // Ordered email-section config — compare by serialized order + enabled flags.
  if (JSON.stringify(merged.weeklyEmailSections) !== JSON.stringify(Array.isArray(remote.weeklyEmailSections) ? remote.weeklyEmailSections : null)) {
    return true;
  }
  // Net Worth snapshot settings — single object, compare serialized.
  if (JSON.stringify(merged.netWorthPrefs ?? null) !== JSON.stringify(remote.netWorthPrefs ?? null)) {
    return true;
  }
  // Spending → This month filter — single object, compare normalized.
  if (JSON.stringify(normalizeSpendPrefs(merged.spendMonthPrefs)) !== JSON.stringify(normalizeSpendPrefs(remote.spendMonthPrefs))) {
    return true;
  }
  // Short-term loan — single object, compare serialized.
  if (JSON.stringify(merged.shortTermLoan ?? null) !== JSON.stringify(remote.shortTermLoan ?? null)) {
    return true;
  }
  // Card promotions — ordered list of objects, compare serialized.
  if (JSON.stringify(merged.cardPromos ?? null) !== JSON.stringify(remote.cardPromos ?? null)) {
    return true;
  }
  if ((merged.cardPromosUpdatedAt ?? null) !== (remote.cardPromosUpdatedAt ?? null)) {
    return true;
  }
  // Vendor alerts — ordered list of objects, compare serialized.
  if (JSON.stringify(merged.vendorAlerts ?? []) !== JSON.stringify(Array.isArray(remote.vendorAlerts) ? remote.vendorAlerts : [])) {
    return true;
  }
  if ((merged.vendorAlertsUpdatedAt ?? null) !== (remote.vendorAlertsUpdatedAt ?? null)) {
    return true;
  }
  if (JSON.stringify(merged.watchedVendors ?? []) !== JSON.stringify(Array.isArray(remote.watchedVendors) ? remote.watchedVendors : [])) {
    return true;
  }
  if ((merged.watchedVendorsUpdatedAt ?? null) !== (remote.watchedVendorsUpdatedAt ?? null)) {
    return true;
  }
  // Imported Robinhood trades — single object, compare serialized.
  if (JSON.stringify(merged.robinhoodTrades ?? null) !== JSON.stringify(remote.robinhoodTrades ?? null)) {
    return true;
  }
  // Visible columns — single array (or null), compare serialized.
  if (JSON.stringify(merged.visibleColumns ?? null) !== JSON.stringify(remote.visibleColumns ?? null)) {
    return true;
  }
  // Weekly-email send day — single scalar.
  if ((merged.weeklyEmailDay || '') !== (remote.weeklyEmailDay || '')) return true;
  // Active view + display toggles — single scalars.
  if ((merged.activeTxnView || '') !== (remote.activeTxnView || '')) return true;
  if ((merged.showAccounts ?? true) !== remote.showAccounts) return true;
  if ((merged.pareto8020View ?? false) !== remote.pareto8020View) return true;
  return false;
}

// Local values with everything "empty". Passing these to mergeConfig() makes
// it return the remote doc verbatim (union with nothing), which is how live
// snapshots from another device are adopted — so deletes propagate too.
const EMPTY_LOCALS = {
  categoryRules: [], subcategoryRules: [], categoryOverrides: {}, subcategoryOverrides: {},
  dateOverrides: {}, transactionNotes: {}, splitTags: {}, accountNicknames: {}, accountGroups: {},
  assetClasses: {}, netWorthCategories: {}, netWorthLiquidCategories: {}, netWorthPrefs: null,
  customAssets: [], customLiabilities: [], customAssetClasses: [],
  hiddenCards: [], paymentReminderPrefs: {}, calendarSyncPrefs: {}, splitwisePrefs: {}, spendMonthPrefs: null, commissionReview: {}, weeklyEmailSections: null, weeklyEmailDay: null, customCategories: [],
  cardPromos: null, cardPromosUpdatedAt: null, promoTags: {}, vendorAlerts: [], vendorAlertsUpdatedAt: null, watchedVendors: [], watchedVendorsUpdatedAt: null,
  hiddenCategories: new Set(), rangeExcludedCategories: [], rangeExcludedSeeded: false, shortTermLoan: null, robinhoodTrades: null,
  organizedCategories: new Set(), incomeCategories: new Set(), savedTxnViews: {},
  chartHiddenCats: new Set(), chartHiddenSubs: new Set(), txnColumnWidths: {},
  categoryColors: {}, calendarColors: {}, visibleColumns: null, activeTxnView: '', showAccounts: null,
  pareto8020View: null, hiddenTransactionIds: new Set(), rentDupeDismissed: new Set(),
};

// Snapshot of every synced field from localStorage — the "local" side of the
// hydration merge.
function readLocalConfig() {
  return {
    categoryRules: loadCategoryRules(),
    subcategoryRules: loadSubcategoryRules(),
    categoryOverrides: loadCategoryOverrides(),
    subcategoryOverrides: loadSubcategoryOverrides(),
    dateOverrides: loadDateOverrides(),
    transactionNotes: loadNotes(),
    splitTags: loadSplitTags(),
    accountNicknames: loadAccountNicknames(),
    accountGroups: loadAccountGroups(),
    cardMap: loadCardMap(),
    statementCloseDays: loadStatementCloseDays(),
    placeLinks: loadPlaceLinks(),
    placeRules: loadPlaceRules(),
    cardPromos: loadCardPromos(),
    cardPromosUpdatedAt: loadCardPromosUpdatedAt(),
    promoTags: loadPromoTags(),
    vendorAlerts: loadVendorAlerts(),
    vendorAlertsUpdatedAt: loadVendorAlertsUpdatedAt(),
    watchedVendors: loadWatchedVendors(),
    watchedVendorsUpdatedAt: loadWatchedVendorsUpdatedAt(),
    assetClasses: loadAssetClasses(),
    netWorthCategories: loadNetWorthCategories(),
    netWorthLiquidCategories: loadNetWorthLiquidCategories(),
    netWorthPrefs: loadNetWorthPrefs(),
    customAssets: loadCustomAssets(),
    customLiabilities: loadCustomLiabilities(),
    customAssetClasses: loadCustomAssetClasses(),
    hiddenCards: loadHiddenCards(),
    paymentReminderPrefs: loadPaymentReminderPrefs(),
    calendarSyncPrefs: loadCalendarSyncPrefs(),
    splitwisePrefs: loadSplitwisePrefs(),
    spendMonthPrefs: loadSpendMonthPrefs(),
    commissionReview: loadCommissionReview(),
    weeklyEmailSections: loadJSON('weeklyEmailSections', null),
    weeklyEmailDay: loadJSON('weeklyEmailDay', null),
    customCategories: loadCustomCategories(),
    hiddenCategories: loadHiddenCategories(),
    rangeExcludedCategories: loadRangeExcludedCategories(),
    rangeExcludedSeeded: loadRangeExcludedSeeded(),
    shortTermLoan: loadShortTermLoan(),
    robinhoodTrades: loadRobinhoodTrades(),
    organizedCategories: loadOrganizedCategories(),
    incomeCategories: loadIncomeCategories(),
    savedTxnViews: loadSavedTxnViews(),
    chartHiddenCats: loadChartHiddenCats(),
    chartHiddenSubs: loadChartHiddenSubs(),
    txnColumnWidths: loadTxnColumnWidths(),
    categoryColors: loadCategoryColors(),
    calendarColors: loadCalendarColors(),
    visibleColumns: loadVisibleColumns(),
    activeTxnView: loadActiveTxnView(),
    showAccounts: loadShowAccounts(),
    pareto8020View: loadPareto8020View(),
    hiddenTransactionIds: loadHiddenIds(),
    rentDupeDismissed: loadRentDupeDismissed(),
  };
}

// Combine a remote Firestore doc with local values. With real localStorage
// this is the union-merge used at hydration (no data loss); with EMPTY_LOCALS
// it returns remote verbatim (used to adopt live updates from other devices).
function mergeConfig(remote, locals) {
  return {
    categoryRules: unionRules(locals.categoryRules, Array.isArray(remote.categoryRules) ? remote.categoryRules : []),
    subcategoryRules: unionRules(locals.subcategoryRules, Array.isArray(remote.subcategoryRules) ? remote.subcategoryRules : []),
    categoryOverrides: unionMap(locals.categoryOverrides, remote.categoryOverrides),
    subcategoryOverrides: unionMap(locals.subcategoryOverrides, remote.subcategoryOverrides),
    dateOverrides: unionMap(locals.dateOverrides, remote.dateOverrides),
    transactionNotes: unionMap(locals.transactionNotes, remote.transactionNotes),
    splitTags: unionMap(locals.splitTags, remote.splitTags),
    accountNicknames: unionMap(locals.accountNicknames, remote.accountNicknames),
    accountGroups: unionMap(locals.accountGroups, remote.accountGroups),
    cardMap: unionMap(locals.cardMap, remote.cardMap),
    statementCloseDays: unionMap(locals.statementCloseDays, remote.statementCloseDays),
    placeLinks: unionMap(locals.placeLinks, remote.placeLinks),
    placeRules: unionMap(locals.placeRules, remote.placeRules),
    // Merged rather than either copy whole, like the loan: a device with an
    // older list used to win here and write it over everyone else's edits.
    ...(() => {
      const m = mergePromos(
        locals.cardPromos, Array.isArray(remote.cardPromos) ? remote.cardPromos : null,
        locals.cardPromosUpdatedAt, remote.cardPromosUpdatedAt,
      );
      return { cardPromos: m.promos, cardPromosUpdatedAt: m.at };
    })(),
    // Same merge as the promos: newer cloud list wins, otherwise union by id.
    ...(() => {
      const m = mergePromos(
        locals.vendorAlerts, Array.isArray(remote.vendorAlerts) ? remote.vendorAlerts : null,
        locals.vendorAlertsUpdatedAt, remote.vendorAlertsUpdatedAt,
      );
      return { vendorAlerts: m.promos || [], vendorAlertsUpdatedAt: m.at };
    })(),
    ...(() => {
      const m = mergePromos(
        locals.watchedVendors, Array.isArray(remote.watchedVendors) ? remote.watchedVendors : null,
        locals.watchedVendorsUpdatedAt, remote.watchedVendorsUpdatedAt,
      );
      return { watchedVendors: m.promos || [], watchedVendorsUpdatedAt: m.at };
    })(),
    promoTags: unionMap(locals.promoTags, remote.promoTags),
    assetClasses: unionMap(locals.assetClasses, remote.assetClasses),
    netWorthCategories: unionMap(locals.netWorthCategories, remote.netWorthCategories),
    netWorthLiquidCategories: unionMap(locals.netWorthLiquidCategories, remote.netWorthLiquidCategories),
    netWorthPrefs: {
      ...DEFAULT_NET_WORTH_PREFS,
      ...(remote.netWorthPrefs || {}),
      ...(locals.netWorthPrefs || {}),
      earmarks: (locals.netWorthPrefs?.earmarks?.length ? locals.netWorthPrefs.earmarks
        : (Array.isArray(remote.netWorthPrefs?.earmarks) ? remote.netWorthPrefs.earmarks : [])),
    },
    customAssets: unionByName(locals.customAssets, Array.isArray(remote.customAssets) ? remote.customAssets : []),
    customLiabilities: unionByName(locals.customLiabilities, Array.isArray(remote.customLiabilities) ? remote.customLiabilities : []),
    customAssetClasses: unionStringArray(locals.customAssetClasses, remote.customAssetClasses),
    hiddenCards: unionStringArray(locals.hiddenCards, remote.hiddenCards),
    paymentReminderPrefs: { ...DEFAULT_PAYMENT_REMINDER_PREFS, ...(remote.paymentReminderPrefs || {}), ...(locals.paymentReminderPrefs || {}) },
    calendarSyncPrefs: { ...DEFAULT_CALENDAR_SYNC_PREFS, ...(remote.calendarSyncPrefs || {}), ...(locals.calendarSyncPrefs || {}) },
    splitwisePrefs: { ...DEFAULT_SPLITWISE_PREFS, ...(remote.splitwisePrefs || {}), ...(locals.splitwisePrefs || {}) },
    spendMonthPrefs: mergeSpendPrefs(locals.spendMonthPrefs, remote.spendMonthPrefs),
    commissionReview: {
      figured: { ...(remote.commissionReview?.figured || {}), ...(locals.commissionReview?.figured || {}) },
    },
    weeklyEmailSections: normalizeEmailSections(locals.weeklyEmailSections || remote.weeklyEmailSections),
    weeklyEmailDay: locals.weeklyEmailDay || remote.weeklyEmailDay || null,
    customCategories: unionStringArray(locals.customCategories, remote.customCategories),
    hiddenCategories: unionSet(locals.hiddenCategories, remote.hiddenCategories),
    ...(() => {
      // One-time seed of the Normal Range exclusions (see RANGE_EXCLUDED_SEED).
      // Once the flag is set, whatever the user has chosen is the whole answer.
      const seeded = locals.rangeExcludedSeeded || remote.rangeExcludedSeeded === true;
      const excluded = unionStringArray(locals.rangeExcludedCategories, remote.rangeExcludedCategories);
      return {
        rangeExcludedCategories: seeded ? excluded : [...new Set([...excluded, ...RANGE_EXCLUDED_SEED])],
        rangeExcludedSeeded: true,
      };
    })(),
    // Merged, not either copy whole — a device with an older loan used to win
    // here and then write it over the cloud, erasing tags made elsewhere.
    shortTermLoan: mergeLoan(locals.shortTermLoan, remote.shortTermLoan),
    robinhoodTrades: mergeTrades(locals.robinhoodTrades, remote.robinhoodTrades),
    organizedCategories: unionSet(locals.organizedCategories, remote.organizedCategories),
    incomeCategories: unionSet(locals.incomeCategories, remote.incomeCategories),
    savedTxnViews: unionMap(locals.savedTxnViews, remote.savedTxnViews),
    chartHiddenCats: unionSet(locals.chartHiddenCats, remote.chartHiddenCats),
    chartHiddenSubs: unionSet(locals.chartHiddenSubs, remote.chartHiddenSubs),
    txnColumnWidths: unionMap(locals.txnColumnWidths, remote.txnColumnWidths),
    categoryColors: unionMap(locals.categoryColors, remote.categoryColors),
    calendarColors: unionMap(locals.calendarColors, remote.calendarColors),
    visibleColumns: locals.visibleColumns ?? remote.visibleColumns ?? null,
    activeTxnView: locals.activeTxnView || remote.activeTxnView || '',
    showAccounts: locals.showAccounts ?? remote.showAccounts ?? true,
    pareto8020View: locals.pareto8020View ?? remote.pareto8020View ?? false,
    hiddenTransactionIds: unionSet(locals.hiddenTransactionIds, remote.hiddenTransactionIds),
    rentDupeDismissed: unionSet(locals.rentDupeDismissed, remote.rentDupeDismissed),
  };
}

// The Firestore doc shape (Sets → arrays). `updatedAt` is added at write time.
function buildSyncPayload(v) {
  return {
    categoryRules: v.categoryRules,
    subcategoryRules: v.subcategoryRules,
    categoryOverrides: v.categoryOverrides,
    subcategoryOverrides: v.subcategoryOverrides,
    dateOverrides: v.dateOverrides,
    transactionNotes: v.transactionNotes,
    splitTags: v.splitTags,
    accountNicknames: v.accountNicknames,
    accountGroups: v.accountGroups,
    cardMap: v.cardMap,
    statementCloseDays: v.statementCloseDays,
    placeLinks: v.placeLinks || {},
    placeRules: v.placeRules || {},
    cardPromos: v.cardPromos ?? null,
    cardPromosUpdatedAt: v.cardPromosUpdatedAt ?? null,
    promoTags: v.promoTags,
    vendorAlerts: v.vendorAlerts || [],
    vendorAlertsUpdatedAt: v.vendorAlertsUpdatedAt ?? null,
    watchedVendors: v.watchedVendors || [],
    watchedVendorsUpdatedAt: v.watchedVendorsUpdatedAt ?? null,
    assetClasses: v.assetClasses,
    netWorthCategories: v.netWorthCategories,
    netWorthLiquidCategories: v.netWorthLiquidCategories,
    netWorthPrefs: v.netWorthPrefs || null,
    customAssets: v.customAssets,
    customLiabilities: v.customLiabilities,
    customAssetClasses: v.customAssetClasses,
    hiddenCards: v.hiddenCards,
    paymentReminderPrefs: v.paymentReminderPrefs,
    calendarSyncPrefs: v.calendarSyncPrefs,
    splitwisePrefs: v.splitwisePrefs,
    spendMonthPrefs: normalizeSpendPrefs(v.spendMonthPrefs),
    commissionReview: v.commissionReview || {},
    weeklyEmailSections: v.weeklyEmailSections,
    weeklyEmailDay: v.weeklyEmailDay ?? null,
    customCategories: v.customCategories,
    hiddenCategories: [...v.hiddenCategories],
    rangeExcludedCategories: v.rangeExcludedCategories,
    rangeExcludedSeeded: v.rangeExcludedSeeded === true,
    shortTermLoan: v.shortTermLoan || null,
    robinhoodTrades: v.robinhoodTrades || null,
    organizedCategories: [...v.organizedCategories],
    incomeCategories: [...v.incomeCategories],
    savedTxnViews: v.savedTxnViews,
    chartHiddenCats: [...v.chartHiddenCats],
    chartHiddenSubs: [...v.chartHiddenSubs],
    txnColumnWidths: v.txnColumnWidths,
    categoryColors: v.categoryColors,
    calendarColors: v.calendarColors || {},
    visibleColumns: v.visibleColumns ?? null,
    activeTxnView: v.activeTxnView || '',
    showAccounts: v.showAccounts ?? true,
    pareto8020View: v.pareto8020View ?? false,
    hiddenTransactionIds: [...v.hiddenTransactionIds],
    rentDupeDismissed: [...v.rentDupeDismissed],
  };
}

// Firestore rejects any array whose elements are arrays, and rejects the
// whole document when it finds one — so a single bad field silently disables
// sync for every setting. Report the offending path instead of letting the
// write fail with a message that names no field.
function findNestedArrays(value, path = '', found = []) {
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      if (Array.isArray(item)) found.push(`${path}[${i}]`);
      else findNestedArrays(item, `${path}[${i}]`, found);
    });
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      findNestedArrays(item, path ? `${path}.${key}` : key, found);
    }
  }
  return found;
}

// Stable serialization used to detect "did anything actually change" and to
// suppress write/read echoes between this device and Firestore.
function serializeConfig(v) {
  return JSON.stringify(buildSyncPayload(v));
}

export function DataProvider({ children }) {
  // Synchronously hydrate sheet data from the SWR cache so the first paint
  // can render real numbers instead of "Loading…". The background fetch
  // started below will overwrite this with fresh data when it returns.
  const initialCache = loadSheetCache();
  // Whether localStorage already contains the user's categorization rules
  // and overrides. If yes, we can paint with them immediately and let
  // Firestore reconcile in the background. If no (fresh device), we still
  // need to block on Firestore so the user doesn't see uncategorized data
  // flash in before the cross-device sync arrives.
  const hasLocalConfigRef = useRef(
    (loadCategoryRules().length + loadSubcategoryRules().length) > 0
    || Object.keys(loadCategoryOverrides()).length > 0
    || Object.keys(loadSubcategoryOverrides()).length > 0,
  );
  const [rawTransactions, setRawTransactions] = useState(initialCache?.transactions || []);
  const [hiddenIds, setHiddenIds] = useState(loadHiddenIds);
  const [categoryRules, setCategoryRules] = useState(loadCategoryRules);
  const [subcategoryRules, setSubcategoryRules] = useState(loadSubcategoryRules);
  const [categoryOverrides, setCategoryOverrides] = useState(loadCategoryOverrides);
  const [subcategoryOverrides, setSubcategoryOverrides] = useState(loadSubcategoryOverrides);
  const [dateOverrides, setDateOverrides] = useState(loadDateOverrides);
  const [customCategories, setCustomCategories] = useState(loadCustomCategories);
  const [hiddenCategories, setHiddenCategories] = useState(loadHiddenCategories);
  const [rangeExcludedCategories, setRangeExcludedCategories] = useState(loadRangeExcludedCategories);
  const [rangeExcludedSeeded, setRangeExcludedSeeded] = useState(loadRangeExcludedSeeded);
  const [shortTermLoan, setShortTermLoan] = useState(loadShortTermLoan);
  const [robinhoodTrades, setRobinhoodTradesState] = useState(loadRobinhoodTrades);
  const [privacyMode, setPrivacyModeState] = useState(loadPrivacyMode);
  const [privacySeed, setPrivacySeed] = useState(loadPrivacySeed);
  const [organizedCategories, setOrganizedCategories] = useState(loadOrganizedCategories);
  const [incomeCategories, setIncomeCategories] = useState(loadIncomeCategories);
  const [savedTxnViews, setSavedTxnViews] = useState(loadSavedTxnViews);
  const [chartHiddenCats, setChartHiddenCatsState] = useState(loadChartHiddenCats);
  const [chartHiddenSubs, setChartHiddenSubsState] = useState(loadChartHiddenSubs);
  const [columnWidths, setColumnWidthsState] = useState(loadTxnColumnWidths);
  const [categoryColors, setCategoryColorsState] = useState(loadCategoryColors);
  const [calendarColors, setCalendarColorsState] = useState(loadCalendarColors);
  const [visibleColumns, setVisibleColumnsState] = useState(loadVisibleColumns);
  const [activeTxnView, setActiveTxnViewState] = useState(loadActiveTxnView);
  const [showAccounts, setShowAccountsState] = useState(() => loadShowAccounts() ?? true);
  const [pareto8020View, setPareto8020ViewState] = useState(() => loadPareto8020View() ?? false);
  const [rentDupeDismissed, setRentDupeDismissedState] = useState(loadRentDupeDismissed);
  const [transactionNotes, setTransactionNotes] = useState(loadNotes);
  const [splitTags, setSplitTags] = useState(loadSplitTags);
  const [accountNicknames, setAccountNicknames] = useState(loadAccountNicknames);
  const [accountGroups, setAccountGroups] = useState(loadAccountGroups);
  const [cardMap, setCardMapState] = useState(loadCardMap);
  const [statementCloseDays, setStatementCloseDaysState] = useState(loadStatementCloseDays);
  const [placeLinks, setPlaceLinksState] = useState(loadPlaceLinks);
  const [placeRules, setPlaceRulesState] = useState(loadPlaceRules);
  const [cardPromos, setCardPromosState] = useState(loadCardPromos);
  const [cardPromosUpdatedAt, setCardPromosUpdatedAt] = useState(loadCardPromosUpdatedAt);
  const [vendorAlerts, setVendorAlertsState] = useState(loadVendorAlerts);
  const [vendorAlertsUpdatedAt, setVendorAlertsUpdatedAt] = useState(loadVendorAlertsUpdatedAt);
  const [watchedVendors, setWatchedVendorsState] = useState(loadWatchedVendors);
  const [watchedVendorsUpdatedAt, setWatchedVendorsUpdatedAt] = useState(loadWatchedVendorsUpdatedAt);
  const [promoTags, setPromoTags] = useState(loadPromoTags);
  const [assetClasses, setAssetClasses] = useState(loadAssetClasses);
  const [netWorthCategories, setNetWorthCategories] = useState(loadNetWorthCategories);
  const [netWorthLiquidCategories, setNetWorthLiquidCategories] = useState(loadNetWorthLiquidCategories);
  const [netWorthPrefs, setNetWorthPrefsState] = useState(loadNetWorthPrefs);
  const [customAssets, setCustomAssets] = useState(loadCustomAssets);
  const [customLiabilities, setCustomLiabilities] = useState(loadCustomLiabilities);
  const [customAssetClasses, setCustomAssetClasses] = useState(loadCustomAssetClasses);
  const [hiddenCards, setHiddenCards] = useState(loadHiddenCards);
  const [paymentReminderPrefs, setPaymentReminderPrefs] = useState(loadPaymentReminderPrefs);
  const [calendarSyncPrefs, setCalendarSyncPrefs] = useState(loadCalendarSyncPrefs);
  const [splitwisePrefs, setSplitwisePrefs] = useState(loadSplitwisePrefs);
  const [spendMonthPrefs, setSpendMonthPrefs] = useState(loadSpendMonthPrefs);
  const [commissionReview, setCommissionReview] = useState(loadCommissionReview);
  // Live Splitwise data. Deliberately not persisted anywhere: a balance is
  // only worth showing if it is current.
  const [splitwiseRaw, setSplitwiseRaw] = useState(null);
  const [splitwiseLoading, setSplitwiseLoading] = useState(true);
  const [weeklyEmailSections, setWeeklyEmailSections] = useState(loadWeeklyEmailSections);
  const [weeklyEmailDay, setWeeklyEmailDay] = useState(loadWeeklyEmailDay);
  // Purchase alerts pushed from the phone, newest first. Server-written, so
  // there is nothing to hydrate from localStorage — an alert that has not
  // reached Firestore does not exist.
  const [spendAlerts, setSpendAlerts] = useState([]);
  const [amazonOrders, setAmazonOrders] = useState([]);
  const [paymentReminders, setPaymentReminders] = useState([]);
  const [rawBalances, setRawBalances] = useState(initialCache?.balances || null);
  const [balanceHistory, setBalanceHistory] = useState(initialCache?.balanceHistory || []);
  // Only true on the first cold load when we have nothing on disk to show.
  // Subsequent refreshes flip `syncing` instead so consumers can render the
  // cached data immediately and reflect "Syncing…" in the chrome.
  const [dataLoading, setDataLoading] = useState(!initialCache);
  const [syncing, setSyncing] = useState(false);
  const [configHydrated, setConfigHydrated] = useState(false);
  const [error, setError] = useState(null);
  // A failed refresh while cached numbers are on screen. Kept apart from
  // `error`, which replaces the page, so the chrome can say the tap did not
  // land instead of quietly showing the old data as if it were current.
  const [syncError, setSyncError] = useState(null);
  const [lastSync, setLastSync] = useState(initialCache?.lastSync ? new Date(initialCache.lastSync) : null);

  // ── Firestore real-time sync of all per-user categorization state ──────
  // The Vercel weekly-summary Function reads this same doc so the email
  // applies the user's rules/overrides. localStorage is the fast read
  // source on the client; Firestore is the cross-device source of truth.
  //
  // A live onSnapshot listener keeps devices in sync in real time. The first
  // server snapshot hydrates via a *union merge* with localStorage so a device
  // opening with empty localStorage can't clobber another device's data; once
  // hydrated, snapshots from other devices are adopted verbatim, so live edits
  // (including deletions) propagate. A debounced writer pushes local changes
  // back, and a serialized "last synced" shadow breaks read/write echo loops.
  const syncHydrated = useRef(false);
  // Serialized snapshot of the config we last wrote to or received from
  // Firestore. Echo guard: skip writes when state already matches it, and skip
  // applying snapshots that merely reflect our own write.
  const lastSyncedRef = useRef(null);

  // Push a merged/adopted config object into React state + localStorage.
  const applyConfig = useCallback((m) => {
    setCategoryRules(m.categoryRules); saveCategoryRules(m.categoryRules);
    setSubcategoryRules(m.subcategoryRules); saveSubcategoryRules(m.subcategoryRules);
    setCategoryOverrides(m.categoryOverrides); saveCategoryOverrides(m.categoryOverrides);
    setSubcategoryOverrides(m.subcategoryOverrides); saveSubcategoryOverrides(m.subcategoryOverrides);
    setDateOverrides(m.dateOverrides); saveDateOverrides(m.dateOverrides);
    setTransactionNotes(m.transactionNotes); saveNotes(m.transactionNotes);
    setSplitTags(m.splitTags); saveSplitTags(m.splitTags);
    setAccountNicknames(m.accountNicknames); saveAccountNicknames(m.accountNicknames);
    setAccountGroups(m.accountGroups); saveAccountGroups(m.accountGroups);
    setCardMapState(m.cardMap); saveCardMap(m.cardMap);
    setStatementCloseDaysState(m.statementCloseDays || {}); saveStatementCloseDays(m.statementCloseDays || {});
    setPlaceLinksState(m.placeLinks || {}); savePlaceLinks(m.placeLinks || {});
    setPlaceRulesState(m.placeRules || {}); savePlaceRules(m.placeRules || {});
    setCardPromosState(m.cardPromos); saveCardPromos(m.cardPromos);
    setCardPromosUpdatedAt(m.cardPromosUpdatedAt ?? null); saveCardPromosUpdatedAt(m.cardPromosUpdatedAt ?? null);
    setVendorAlertsState(m.vendorAlerts || []); saveVendorAlerts(m.vendorAlerts || []);
    setVendorAlertsUpdatedAt(m.vendorAlertsUpdatedAt ?? null); saveVendorAlertsUpdatedAt(m.vendorAlertsUpdatedAt ?? null);
    setWatchedVendorsState(m.watchedVendors || []); saveWatchedVendors(m.watchedVendors || []);
    setWatchedVendorsUpdatedAt(m.watchedVendorsUpdatedAt ?? null); saveWatchedVendorsUpdatedAt(m.watchedVendorsUpdatedAt ?? null);
    setPromoTags(m.promoTags); savePromoTags(m.promoTags);
    setAssetClasses(m.assetClasses); saveAssetClasses(m.assetClasses);
    setNetWorthCategories(m.netWorthCategories); saveNetWorthCategories(m.netWorthCategories);
    setNetWorthLiquidCategories(m.netWorthLiquidCategories); saveNetWorthLiquidCategories(m.netWorthLiquidCategories);
    setNetWorthPrefsState(m.netWorthPrefs); saveNetWorthPrefs(m.netWorthPrefs);
    setCustomAssets(m.customAssets); saveCustomAssets(m.customAssets);
    setCustomLiabilities(m.customLiabilities); saveCustomLiabilities(m.customLiabilities);
    setCustomAssetClasses(m.customAssetClasses); saveCustomAssetClasses(m.customAssetClasses);
    setHiddenCards(m.hiddenCards); saveHiddenCards(m.hiddenCards);
    setPaymentReminderPrefs(m.paymentReminderPrefs); savePaymentReminderPrefs(m.paymentReminderPrefs);
    setCalendarSyncPrefs(m.calendarSyncPrefs); saveCalendarSyncPrefs(m.calendarSyncPrefs);
    setSplitwisePrefs(m.splitwisePrefs); saveSplitwisePrefs(m.splitwisePrefs);
    setSpendMonthPrefs(m.spendMonthPrefs); saveSpendMonthPrefs(m.spendMonthPrefs);
    setCommissionReview(m.commissionReview); saveCommissionReview(m.commissionReview);
    setWeeklyEmailSections(m.weeklyEmailSections); saveWeeklyEmailSections(m.weeklyEmailSections);
    setWeeklyEmailDay(m.weeklyEmailDay); saveWeeklyEmailDay(m.weeklyEmailDay);
    setCustomCategories(m.customCategories); saveCustomCategories(m.customCategories);
    setHiddenCategories(m.hiddenCategories); saveHiddenCategories(m.hiddenCategories);
    setRangeExcludedCategories(m.rangeExcludedCategories); saveRangeExcludedCategories(m.rangeExcludedCategories);
    setRangeExcludedSeeded(m.rangeExcludedSeeded); saveRangeExcludedSeeded(m.rangeExcludedSeeded);
    setShortTermLoan(m.shortTermLoan); saveShortTermLoan(m.shortTermLoan);
    setRobinhoodTradesState(m.robinhoodTrades); saveRobinhoodTrades(m.robinhoodTrades);
    setOrganizedCategories(m.organizedCategories); saveOrganizedCategories(m.organizedCategories);
    setIncomeCategories(m.incomeCategories); saveIncomeCategories(m.incomeCategories);
    setSavedTxnViews(m.savedTxnViews); saveSavedTxnViews(m.savedTxnViews);
    setChartHiddenCatsState(m.chartHiddenCats); saveChartHiddenCats(m.chartHiddenCats);
    setChartHiddenSubsState(m.chartHiddenSubs); saveChartHiddenSubs(m.chartHiddenSubs);
    setColumnWidthsState(m.txnColumnWidths); saveTxnColumnWidths(m.txnColumnWidths);
    setCategoryColorsState(m.categoryColors); saveCategoryColors(m.categoryColors);
    setCalendarColorsState(m.calendarColors || {}); saveCalendarColors(m.calendarColors || {});
    setVisibleColumnsState(m.visibleColumns); saveVisibleColumns(m.visibleColumns);
    setActiveTxnViewState(m.activeTxnView); saveActiveTxnView(m.activeTxnView);
    setShowAccountsState(m.showAccounts); saveShowAccounts(m.showAccounts);
    setPareto8020ViewState(m.pareto8020View); savePareto8020View(m.pareto8020View);
    setHiddenIds(m.hiddenTransactionIds); saveHiddenIds(m.hiddenTransactionIds);
    setRentDupeDismissedState(m.rentDupeDismissed); saveRentDupeDismissed(m.rentDupeDismissed);
  }, []);

  /* The purchase-alert queue, live.

     Bounded to the most recent slice rather than the whole collection: it
     grows by one document per purchase forever, and every device subscribes
     to it. Anything old enough to fall outside this window has either been
     applied to its transaction already or was never going to be.

     Deliberately not merged into the config doc. The page writes that one
     back whole, so a server-written field there would be wiped by the next
     save from any device. */
  useEffect(() => {
    const q = query(collection(db, ALERTS_PATH), orderBy('receivedAt', 'desc'), limit(ALERTS_LIMIT));
    const unsub = onSnapshot(
      q,
      (snap) => setSpendAlerts(snap.docs.map(d => ({ id: d.id, ...d.data() }))),
      (err) => {
        // A missing rule or an offline start is not worth taking the app
        // down for — the rest of it does not depend on alerts existing.
        console.warn('Purchase alerts unavailable:', err?.message || err);
        setSpendAlerts([]);
      },
    );
    return unsub;
  }, []);

  /* Amazon orders, newest first. Same failure posture as the alerts: until the
     rule is published the read is denied, and the deck simply falls back to
     its ordinary merchant suggestions. */
  useEffect(() => {
    const q = query(collection(db, AMAZON_ORDERS_PATH), orderBy('orderDate', 'desc'), limit(AMAZON_ORDERS_LIMIT));
    const unsub = onSnapshot(
      q,
      (snap) => setAmazonOrders(snap.docs.map(d => ({ id: d.id, ...d.data() }))),
      (err) => {
        console.warn('Amazon orders unavailable:', err?.message || err);
        setAmazonOrders([]);
      },
    );
    return unsub;
  }, []);

  /* The reminder emails that have gone out, newest first. Small and slow-moving
     — one document per card per payment — so the whole collection is fine to
     hold. Same failure posture as the alerts above: a missing rule leaves the
     Cards schedule falling back to a reconstructed estimate, which is a labelled
     downgrade rather than a broken page. */
  useEffect(() => {
    const q = query(collection(db, PAYMENT_REMINDERS_PATH), orderBy('sentAt', 'desc'), limit(200));
    const unsub = onSnapshot(
      q,
      (snap) => setPaymentReminders(snap.docs.map(d => ({ id: d.id, ...d.data() }))),
      (err) => {
        console.warn('Payment reminder history unavailable:', err?.message || err);
        setPaymentReminders([]);
      },
    );
    return unsub;
  }, []);

  // Live Firestore subscription. The first server snapshot hydrates via a
  // union-merge with localStorage (so a fresh device can't clobber another
  // device's data); later snapshots from other devices are adopted verbatim,
  // so edits — including deletions — show up here in real time.
  useEffect(() => {
    const ref = doc(db, ...CONFIG_DOC_PATH);
    const unsub = onSnapshot(ref, { includeMetadataChanges: true }, (snap) => {
      // Ignore our own optimistic local writes echoing back, and cache-only
      // fires — we reconcile against server truth.
      if (snap.metadata.hasPendingWrites) return;
      if (snap.metadata.fromCache) return;
      const remote = snap.exists() ? (snap.data() || {}) : {};

      if (!syncHydrated.current) {
        const merged = mergeConfig(remote, readLocalConfig());
        applyConfig(merged);
        lastSyncedRef.current = serializeConfig(merged);
        syncHydrated.current = true;
        setConfigHydrated(true);
        // Self-heal: if the union restored anything missing from the remote
        // doc, push it back so other devices see it.
        if (mergedDiffersFromRemote(merged, remote)) {
          setDoc(ref, { ...buildSyncPayload(merged), updatedAt: new Date().toISOString() })
            .catch(err => console.warn('Firestore config self-heal failed:', err));
        }
        return;
      }

      // Live update from another device — adopt remote as the source of truth.
      const adopted = mergeConfig(remote, EMPTY_LOCALS);
      const serialized = serializeConfig(adopted);
      if (serialized === lastSyncedRef.current) return; // our own echo / no change
      lastSyncedRef.current = serialized;
      // Rent dismissals only ever grow, so one missing from the remote copy was
      // overwritten by a stale save, not undone. Keep ours; since that leaves
      // state ahead of lastSyncedRef, the writer puts it back for everyone.
      adopted.rentDupeDismissed = keepRentDismissals(loadRentDupeDismissed(), adopted.rentDupeDismissed);
      applyConfig(adopted);
    }, (err) => {
      console.warn('Firestore onSnapshot failed:', err);
      // Don't strand the UI on a fresh device if the listener errors out.
      if (!syncHydrated.current) { syncHydrated.current = true; setConfigHydrated(true); }
    });
    return () => unsub();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Debounced writer. Serializes current state and writes only when it differs
  // from what we last synced — which also prevents re-writing values we just
  // adopted from a remote snapshot (no feedback loop).
  useEffect(() => {
    if (!syncHydrated.current) return;
    const currentConfig = {
      categoryRules, subcategoryRules, categoryOverrides, subcategoryOverrides, dateOverrides,
      transactionNotes, splitTags, accountNicknames, accountGroups, cardMap, statementCloseDays, placeLinks, placeRules, cardPromos, cardPromosUpdatedAt, promoTags, vendorAlerts, vendorAlertsUpdatedAt, watchedVendors, watchedVendorsUpdatedAt, assetClasses,
      netWorthCategories, netWorthLiquidCategories, netWorthPrefs, customAssets,
      customLiabilities, customAssetClasses, hiddenCards, paymentReminderPrefs, calendarSyncPrefs, splitwisePrefs, spendMonthPrefs, commissionReview, weeklyEmailSections, weeklyEmailDay,
      customCategories, hiddenCategories, rangeExcludedCategories, rangeExcludedSeeded, shortTermLoan, robinhoodTrades, organizedCategories,
      incomeCategories, savedTxnViews, chartHiddenCats, chartHiddenSubs, txnColumnWidths: columnWidths,
      categoryColors, calendarColors, visibleColumns, activeTxnView, showAccounts, pareto8020View,
      hiddenTransactionIds: hiddenIds,
      rentDupeDismissed,
    };
    const serialized = serializeConfig(currentConfig);
    if (serialized === lastSyncedRef.current) return; // nothing actually changed
    const handle = setTimeout(() => {
      const payload = buildSyncPayload(currentConfig);
      const illegal = findNestedArrays(payload);
      if (illegal.length) {
        // Writing would fail wholesale and take every other setting with it.
        console.error(
          'Firestore config sync blocked: nested arrays are not supported. '
          + `Offending field(s): ${illegal.slice(0, 5).join(', ')}. `
          + 'No settings will sync across devices until this is fixed.',
        );
        return;
      }
      lastSyncedRef.current = serialized;
      setDoc(doc(db, ...CONFIG_DOC_PATH), { ...payload, updatedAt: new Date().toISOString() })
        .catch(err => console.error('Firestore config sync (write) failed — settings will not reach other devices or the server jobs:', err));
    }, 500);
    return () => clearTimeout(handle);
  }, [
    categoryRules,
    subcategoryRules,
    categoryOverrides,
    subcategoryOverrides,
    dateOverrides,
    transactionNotes,
    splitTags,
    accountNicknames,
    accountGroups,
    cardMap,
    statementCloseDays,
    placeLinks,
    placeRules,
    cardPromos,
    cardPromosUpdatedAt,
    promoTags,
    vendorAlerts,
    vendorAlertsUpdatedAt,
    watchedVendors,
    watchedVendorsUpdatedAt,
    assetClasses,
    netWorthCategories,
    netWorthLiquidCategories,
    netWorthPrefs,
    customAssets,
    customLiabilities,
    customAssetClasses,
    hiddenCards,
    paymentReminderPrefs,
    calendarSyncPrefs,
    splitwisePrefs,
    spendMonthPrefs,
    commissionReview,
    weeklyEmailSections,
    weeklyEmailDay,
    customCategories,
    hiddenCategories,
    rangeExcludedCategories,
    rangeExcludedSeeded,
    shortTermLoan,
    robinhoodTrades,
    organizedCategories,
    incomeCategories,
    savedTxnViews,
    chartHiddenCats,
    chartHiddenSubs,
    columnWidths,
    categoryColors,
    calendarColors,
    visibleColumns,
    activeTxnView,
    showAccounts,
    pareto8020View,
    hiddenIds,
    rentDupeDismissed,
  ]);

  // Apply the categorization *rules* to the raw data. This is the expensive
  // pass — O(transactions × rules) with regex normalization per comparison —
  // so it is memoized separately and only re-runs when the raw data or the
  // rules themselves change. Crucially it does NOT depend on the per-txn
  // overrides, so recategorizing a single transaction (which only touches
  // overrides) skips this work entirely.
  const ruledTransactions = useMemo(() => {
    if (!rawTransactions.length) return rawTransactions;
    const withRules = applyRulesToTransactions(rawTransactions, categoryRules);
    return applySubcategoryRulesToTransactions(withRules, subcategoryRules);
  }, [rawTransactions, categoryRules, subcategoryRules]);

  // Amazon rows filed by their order emails: Whole Foods deliveries under
  // Groceries, everything else from Amazon under Shopping. The join is over
  // the few hundred Amazon rows only, and keyed on the rules pass and the
  // orders, so an override edit doesn't redo it.
  const amazonMatches = useMemo(
    () => matchAmazonOrders(amazonOrders, ruledTransactions),
    [amazonOrders, ruledTransactions],
  );
  const orderedTransactions = useMemo(
    () => applyAmazonCategories(ruledTransactions, amazonMatches, categoryOverrides, subcategoryOverrides),
    [ruledTransactions, amazonMatches, categoryOverrides, subcategoryOverrides],
  );

  // Layer the per-transaction overrides on top. This is the cheap pass (O(n)
  // map lookups), and it's the only thing that re-runs when the user edits a
  // single category/subcategory/date. Keeping it split from the rule pass is
  // what makes recategorization feel instant. Late-arriving Firestore
  // hydration still re-applies everything automatically via the deps.
  const allTransactions = useMemo(
    () => applyOverrides(orderedTransactions, categoryOverrides, subcategoryOverrides, dateOverrides),
    [orderedTransactions, categoryOverrides, subcategoryOverrides, dateOverrides],
  );

  const visibleTransactions = useMemo(
    () => allTransactions.filter(t => !hiddenIds.has(t.transactionId)),
    [allTransactions, hiddenIds],
  );

  // Everything below this line is what the pages actually see. Scrambling
  // here rather than in each page's formatter means a page added later is
  // covered by default — twelve files format currency independently, and one
  // of them missing the treatment would leak the real figures.
  const scrambler = useMemo(
    () => (privacyMode ? makeScrambler(privacySeed) : null),
    [privacyMode, privacySeed],
  );

  const revealTicker = useCallback(
    (sym) => (scrambler ? scrambler.realTicker(sym) : sym),
    [scrambler],
  );
  // The same demo-mode treatment for a trade set held outside this context
  // (another person's portfolio), so it can't leak real figures either.
  const scrambleTrades = useCallback(
    (stored) => (scrambler ? scrambleRobinhood(stored, scrambler) : stored),
    [scrambler],
  );

  // Likewise for net worth history imported from a spreadsheet.
  const scrambleNetWorthImport = useCallback(
    (data) => (scrambler ? scrambleImport(data, scrambler) : data),
    [scrambler],
  );

  const transactions = useMemo(
    () => (scrambler ? scrambleTransactions(visibleTransactions, scrambler) : visibleTransactions),
    [visibleTransactions, scrambler],
  );

  // Recomputed from the scrambled set, so every derived total, average and
  // chart series is scaled without a second code path.
  const analytics = useMemo(
    () => transactions.length ? computeAnalytics(transactions) : null,
    [transactions],
  );

  // Map of accountName → raw account number string (e.g. "1118" or
  // "XXXX1118"), derived from the transaction stream. Used to show the
  // underlying account / card number in hover tooltips on nicknamed
  // accounts, so the user can always recover what's behind a rename.
  // Picks the most recent non-empty `accountNum` per account so a clean
  // value beats an empty one from earlier rows.
  const accountNumbers = useMemo(() => {
    const out = {};
    for (const t of transactions || []) {
      if (!t.account || !t.accountNum) continue;
      // Latest-write-wins; transactions arrive newest-first in most cases,
      // but we explicitly compare so order doesn't matter.
      if (!out[t.account]) out[t.account] = t.accountNum;
    }
    return out;
  }, [transactions]);

  // Stable handle on the latest `allTransactions` so action callbacks that
  // need to inspect transactions (renameCategory, removeCategory,
  // getMatchCount) don't have to list it in their deps. Without this, those
  // callbacks would change identity on every transaction update, defeating
  // the point of the stable actions context.
  const allTransactionsRef = useRef(allTransactions);
  allTransactionsRef.current = allTransactions;

  /* Pull Splitwise, and read it from this account's point of view.

     The route returns raw Splitwise JSON; what any of it means is decided in
     lib/splitwise so the page, the mobile tab and the tests can't disagree. */
  const loadSplitwise = useCallback(async (days) => {
    setSplitwiseLoading(true);
    try {
      const res = await fetch(`/api/splitwise?days=${encodeURIComponent(days || 90)}`);
      const data = await res.json();
      setSplitwiseRaw(data && typeof data === 'object' ? data : { connected: false, error: 'Splitwise sent nothing back' });
    } catch (err) {
      // A dead route must not take the rest of the app down with it — every
      // other number on the page is still good.
      setSplitwiseRaw({ connected: false, error: `Could not reach Splitwise: ${err.message}` });
    } finally {
      setSplitwiseLoading(false);
    }
  }, []);

  useEffect(() => { loadSplitwise(splitwisePrefs.days); }, [loadSplitwise, splitwisePrefs.days]);


  const splitwise = useMemo(() => {
    const raw = splitwiseRaw;
    const base = {
      loading: splitwiseLoading,
      connected: !!raw?.connected,
      error: raw?.error || null,
      asOf: raw?.asOf || null,
      user: raw?.user || null,
      days: raw?.days || splitwisePrefs.days,
      balances: summarizeSplitwiseBalances({ friends: [], groups: [], defaultCurrency: 'USD' }),
      expenses: [],
      summary: summarizeSplitwiseExpenses([]),
    };
    if (!raw || !raw.connected || raw.error) return base;

    const currency = raw.user?.default_currency || 'USD';
    const expenses = attachTransactionMatches(
      normalizeSplitwiseExpenses(raw.expenses, raw.user?.id),
      transactions,
    );
    return {
      ...base,
      balances: summarizeSplitwiseBalances({
        friends: raw.friends,
        groups: raw.groups,
        defaultCurrency: currency,
      }),
      expenses,
      summary: summarizeSplitwiseExpenses(expenses),
    };
  }, [splitwiseRaw, splitwiseLoading, splitwisePrefs.days, transactions]);

  // Merge user-entered customs into the sheet-derived balances so every
  // consumer (Overview Net Worth, Asset Allocation, etc.) sees them
  // automatically. Recomputes totals + netWorth so custom entries are
  // first-class instead of a separate sidecar.
  const balances = useMemo(() => {
    if (!rawBalances) return rawBalances;
    // Tied to their history here, while the names are still the real ones.
    const { lines: sheetAssets, replacedBy } = dropReplacedAccounts(linkBalancesToHistory(rawBalances.assets, balanceHistory));
    const assets = [...sheetAssets, ...(customAssets || [])];
    const liabilities = [...linkBalancesToHistory(rawBalances.liabilities, balanceHistory), ...(customLiabilities || [])];
    // What Splitwise says you are net owed, as one line. It goes in on the side
    // it actually falls on rather than always as an asset, so a month where you
    // owe people reads as the liability it is. Worth knowing: the charge behind
    // a receivable is usually already on a card statement, so this line and that
    // spend describe the same money from two ends — which is why it is a toggle.
    const swNet = splitwisePrefs.inNetWorth ? (splitwise.connected ? splitwise.balances.net : 0) : 0;
    if (Math.abs(swNet) >= 0.005) {
      const row = {
        name: swNet > 0 ? 'Splitwise — owed to you' : 'Splitwise — you owe',
        balance: Math.abs(swNet),
        updated: 'Splitwise',
        splitwise: true,
      };
      if (swNet > 0) assets.push(row); else liabilities.push(row);
    }
    const totalAssets = assets.reduce((s, a) => s + (a.balance || 0), 0);
    const totalLiabilities = liabilities.reduce((s, l) => s + (l.balance || 0), 0);
    const merged = {
      ...rawBalances,
      assets,
      liabilities,
      replacedBy,
      totalAssets,
      totalLiabilities,
      netWorth: totalAssets - totalLiabilities,
    };
    // Scrambled after the customs merge so user-entered assets are covered too.
    return scrambler ? scrambleBalances(merged, scrambler) : merged;
  }, [rawBalances, balanceHistory, customAssets, customLiabilities, scrambler, splitwise, splitwisePrefs.inNetWorth]);

  // Used inside loadData() so we can suppress the error surface when the
  // background refresh fails but cached data is still on screen — better
  // UX than blowing away the cached numbers with an error page.
  const hasUsableDataRef = useRef(rawTransactions.length > 0 || !!rawBalances);
  useEffect(() => {
    hasUsableDataRef.current = rawTransactions.length > 0 || !!rawBalances;
  }, [rawTransactions, rawBalances]);

  // Each load takes a ticket; only the newest may write. The mount load and a
  // tap (or a resume) can overlap, and a slow earlier response landing last
  // would otherwise put older rows back on screen after the newer ones.
  const loadSeqRef = useRef(0);

  const loadData = useCallback(async () => {
    // If we already have data in memory (from cache), prefer a non-blocking
    // refresh so the UI stays interactive. The "loading" gate is reserved
    // for truly cold loads with nothing to show.
    const seq = ++loadSeqRef.current;
    setSyncing(true);
    setError(null);
    setSyncError(null);
    const tabs = [fetchTransactions(), fetchBalances(), fetchBalanceHistory()];
    startSync(tabs.length);
    // Rejections are handled by the Promise.all below; this only counts arrivals.
    const count = () => { if (seq === loadSeqRef.current) stepSync(); };
    tabs.forEach(p => p.then(count, () => {}));
    let failure = null;
    try {
      const [txns, bal, hist] = await Promise.all(tabs);
      if (seq !== loadSeqRef.current) return;
      const syncedAt = new Date();
      setRawTransactions(txns);
      setRawBalances(bal);
      setBalanceHistory(hist || []);
      setLastSync(syncedAt);
      saveSheetCache({
        transactions: txns,
        balances: bal,
        balanceHistory: hist || [],
        lastSync: syncedAt.toISOString(),
      });
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      console.error('Failed to load sheet data:', err);
      failure = err.message;
      // Only surface the error to consumers when we have nothing else to
      // show. With SWR cached data already on screen, a transient sync
      // failure shouldn't replace real numbers with an error page — but it
      // is still reported, so the old numbers are not mistaken for new ones.
      if (!hasUsableDataRef.current) setError(err.message);
      else setSyncError(err.message);
    } finally {
      if (seq === loadSeqRef.current) {
        setDataLoading(false);
        setSyncing(false);
        finishSync(failure);
      }
    }
  }, []);

  // The sync button means "make everything on screen current", which now
  // includes the balances owed to and by other people.
  const refreshAll = useCallback(() => {
    loadSplitwise(splitwisePrefs.days);
    return loadData();
  }, [loadSplitwise, splitwisePrefs.days, loadData]);

  // Block first paint on the Firestore config hydration *only* when
  // localStorage had no rules to render with — that's the case where a
  // fresh device could otherwise flash uncategorized data. When local
  // config exists we paint with it immediately and let Firestore reconcile
  // in the background; the SWR sheet cache uses the same principle.
  const loading = dataLoading || (!configHydrated && !hasLocalConfigRef.current);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const updateTransactionCategory = useCallback((transactionId, _index, newCategory) => {
    if (!transactionId) return;
    setCategoryOverrides(prev => {
      const next = { ...prev, [transactionId]: newCategory };
      saveCategoryOverrides(next);
      return next;
    });
  }, []);

  /* Write a decision onto an alert. Firestore rather than local state, so a
     category chosen on the phone is not asked for again on the laptop. */
  const categorizeAlert = useCallback((id, category) => {
    if (!id) return Promise.resolve();
    return updateDoc(doc(db, ALERTS_PATH, id), { category: category || null })
      .catch(err => console.warn('Could not save the alert category:', err?.message || err));
  }, []);

  const dismissAlert = useCallback((id) => {
    if (!id) return Promise.resolve();
    return updateDoc(doc(db, ALERTS_PATH, id), { dismissed: true })
      .catch(err => console.warn('Could not dismiss the alert:', err?.message || err));
  }, []);

  const updateTransactionSubcategory = useCallback((transactionId, newSubcategory) => {
    if (!transactionId) return;
    setSubcategoryOverrides(prev => {
      const next = { ...prev, [transactionId]: newSubcategory };
      saveSubcategoryOverrides(next);
      return next;
    });
  }, []);

  const addCategoryRule = useCallback((description, amount, category, options) => {
    const opts = options || {};
    const ruleObj = {
      description: description || '',
      amount: amount != null ? Math.abs(amount) : null,
      sign: opts.sign || null,
      minAmount: opts.minAmount != null && opts.minAmount !== '' ? Number(opts.minAmount) : null,
      maxAmount: opts.maxAmount != null && opts.maxAmount !== '' ? Number(opts.maxAmount) : null,
      category,
    };
    setCategoryRules(prev => {
      const filtered = prev.filter(r => !sameFilters(r, ruleObj));
      const next = [...filtered, ruleObj];
      saveCategoryRules(next);
      return next;
    });
  }, []);

  const updateTransactionDate = useCallback((transactionId, newDate, fallbackKey) => {
    const key = transactionId || fallbackKey;
    if (!key) return;
    setDateOverrides(prev => {
      const next = { ...prev };
      if (newDate) next[key] = newDate;
      else delete next[key];
      saveDateOverrides(next);
      return next;
    });
  }, []);

  const updateTransactionNote = useCallback((transactionId, note) => {
    if (!transactionId) return;
    setTransactionNotes(prev => {
      const next = { ...prev };
      if (note) next[transactionId] = note;
      else delete next[transactionId];
      saveNotes(next);
      return next;
    });
  }, []);

  /* ── Split expenses ───────────────────────────────────────────────
     Flagging a charge as "someone owes me for part of this" and handing it
     to Rally, where the actual splitting happens.

     The tag is written before the network call and kept whatever the call
     does. A charge you have decided to split is a fact about your money; a
     failed POST is a fact about the network, and losing the first to the
     second would mean re-finding the charge later. A tag carrying `error`
     is a tag that still needs sending, which is exactly what the UI shows. */
  const tagForSplit = useCallback(async (txn, options) => {
    const id = txn?.transactionId;
    if (!id) return { ok: false, error: 'This transaction has no ID, so it can\'t be tracked.' };
    const note = options?.note || '';

    const stamp = (patch) => setSplitTags(prev => {
      // A tag cleared while the request was in flight stays cleared — the
      // later decision wins rather than being resurrected by the response.
      if (patch.rallyId != null && !prev[id]) return prev;
      const next = { ...prev, [id]: { ...(prev[id] || {}), ...patch } };
      saveSplitTags(next);
      return next;
    });

    stamp({ note, taggedAt: new Date().toISOString(), error: null, sending: true });

    try {
      const res = await fetch('/api/rally-expense', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transactionId: id,
          description: txn.description || '',
          fullDescription: txn.fullDescription || '',
          amount: txn.amount,
          date: txn.date || '',
          account: txn.account || '',
          category: txn.category || '',
          subcategory: txn.subcategory || '',
          note,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Rally returned ${res.status}`);
      stamp({ sending: false, error: null, rallyId: body.id || null, pushedAt: new Date().toISOString() });
      return { ok: true, id: body.id };
    } catch (err) {
      const message = err?.message || 'Could not reach Rally';
      stamp({ sending: false, error: message });
      return { ok: false, error: message };
    }
  }, []);

  const untagSplit = useCallback((transactionId) => {
    if (!transactionId) return;
    setSplitTags(prev => {
      if (!prev[transactionId]) return prev;
      const next = { ...prev };
      delete next[transactionId];
      saveSplitTags(next);
      return next;
    });
  }, []);

  // Assign an account to a physical card (or clear it with a falsy value).
  const setCardForAccount = useCallback((accountName, cardKey) => {
    if (!accountName) return;
    setCardMapState(prev => {
      const next = { ...prev };
      if (cardKey) next[accountName] = cardKey;
      else delete next[accountName];
      saveCardMap(next);
      return next;
    });
  }, []);

  // Set a card account's statement closing day, or clear it (falsy) to go
  // back to the estimate.
  const setStatementCloseDay = useCallback((accountName, day) => {
    if (!accountName) return;
    setStatementCloseDaysState(prev => {
      const next = { ...prev };
      const d = Math.round(Number(day));
      if (d >= 1 && d <= 31) next[accountName] = d;
      else delete next[accountName];
      saveStatementCloseDays(next);
      return next;
    });
  }, []);

  // Record which charges were sent to Prep Day, and which merchants map to
  // which spot. `links` / `rules`: { [key]: value | null } — null removes.
  const updatePlaceLinks = useCallback((links) => {
    setPlaceLinksState(prev => {
      const next = { ...prev };
      for (const [k, v] of Object.entries(links || {})) { if (v) next[k] = v; else delete next[k]; }
      savePlaceLinks(next);
      return next;
    });
  }, []);
  const updatePlaceRules = useCallback((rules) => {
    setPlaceRulesState(prev => {
      const next = { ...prev };
      for (const [k, v] of Object.entries(rules || {})) { if (v) next[k] = v; else delete next[k]; }
      savePlaceRules(next);
      return next;
    });
  }, []);

  const setCardPromos = useCallback((promos) => {
    const next = Array.isArray(promos) ? promos : [];
    const at = new Date().toISOString();
    setCardPromosState(next);
    saveCardPromos(next);
    setCardPromosUpdatedAt(at);
    saveCardPromosUpdatedAt(at);
  }, []);

  const setVendorAlerts = useCallback((alerts) => {
    const next = Array.isArray(alerts) ? alerts : [];
    const at = new Date().toISOString();
    setVendorAlertsState(next);
    saveVendorAlerts(next);
    setVendorAlertsUpdatedAt(at);
    saveVendorAlertsUpdatedAt(at);
  }, []);

  const setWatchedVendors = useCallback((rules) => {
    const next = Array.isArray(rules) ? rules : [];
    const at = new Date().toISOString();
    setWatchedVendorsState(next);
    saveWatchedVendors(next);
    setWatchedVendorsUpdatedAt(at);
    saveWatchedVendorsUpdatedAt(at);
  }, []);

  // Tag transactions to a card promotion so their spend counts against that
  // credit on the Card Promotions page. A falsy promoId clears the tag.
  const setPromoTagForTransactions = useCallback((transactionIds, promoId) => {
    const ids = (Array.isArray(transactionIds) ? transactionIds : [transactionIds]).filter(Boolean);
    if (ids.length === 0) return;
    setPromoTags(prev => {
      const next = { ...prev };
      for (const id of ids) {
        if (promoId) next[id] = promoId;
        else delete next[id];
      }
      savePromoTags(next);
      return next;
    });
  }, []);

  // Drop every tag pointing at a promo — used when that promo is deleted, so
  // its tags don't linger as orphans that quietly suppress other promos' rules.
  const clearPromoTagsFor = useCallback((promoId) => {
    if (!promoId) return;
    setPromoTags(prev => {
      const next = {};
      let changed = false;
      for (const id in prev) {
        if (prev[id] === promoId) { changed = true; continue; }
        next[id] = prev[id];
      }
      if (!changed) return prev;
      savePromoTags(next);
      return next;
    });
  }, []);

  const setAccountNickname = useCallback((accountName, nickname) => {
    setAccountNicknames(prev => {
      const next = { ...prev };
      if (nickname) next[accountName] = nickname;
      else delete next[accountName];
      saveAccountNicknames(next);
      return next;
    });
  }, []);

  // ── Custom assets / liabilities — user-entered items that aren't pulled
  // from the sheet feed. Used for things like real estate, vehicles,
  // private holdings, etc. Each entry is { name, balance, updated, custom: true }.
  const addCustomAsset = useCallback(({ name, balance, className }) => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    const item = { name: trimmed, balance: Number(balance) || 0, updated: 'Manual', custom: true };
    setCustomAssets(prev => {
      // Replace by name if it already exists, else append.
      const idx = prev.findIndex(a => a.name === trimmed);
      const next = idx === -1 ? [...prev, item] : prev.map((a, i) => i === idx ? { ...a, ...item } : a);
      saveCustomAssets(next);
      return next;
    });
    if (className) {
      setAssetClasses(prev => {
        const next = { ...prev, [trimmed]: className };
        saveAssetClasses(next);
        return next;
      });
    }
  }, []);

  const updateCustomAsset = useCallback((name, patch) => {
    if (!name) return;
    setCustomAssets(prev => {
      const next = prev.map(a => a.name === name ? { ...a, ...patch, balance: patch.balance != null ? Number(patch.balance) || 0 : a.balance } : a);
      saveCustomAssets(next);
      return next;
    });
    if (patch && patch.name && patch.name !== name) {
      setAssetClasses(prev => {
        if (!prev[name]) return prev;
        const next = { ...prev, [patch.name]: prev[name] };
        delete next[name];
        saveAssetClasses(next);
        return next;
      });
    }
  }, []);

  const removeCustomAsset = useCallback((name) => {
    if (!name) return;
    setCustomAssets(prev => {
      const next = prev.filter(a => a.name !== name);
      saveCustomAssets(next);
      return next;
    });
    setAssetClasses(prev => {
      if (!prev[name]) return prev;
      const next = { ...prev };
      delete next[name];
      saveAssetClasses(next);
      return next;
    });
  }, []);

  const addCustomLiability = useCallback(({ name, balance }) => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    const item = { name: trimmed, balance: Number(balance) || 0, updated: 'Manual', custom: true };
    setCustomLiabilities(prev => {
      const idx = prev.findIndex(a => a.name === trimmed);
      const next = idx === -1 ? [...prev, item] : prev.map((a, i) => i === idx ? { ...a, ...item } : a);
      saveCustomLiabilities(next);
      return next;
    });
  }, []);

  const updateCustomLiability = useCallback((name, patch) => {
    if (!name) return;
    setCustomLiabilities(prev => {
      const next = prev.map(a => a.name === name ? { ...a, ...patch, balance: patch.balance != null ? Number(patch.balance) || 0 : a.balance } : a);
      saveCustomLiabilities(next);
      return next;
    });
  }, []);

  const removeCustomLiability = useCallback((name) => {
    if (!name) return;
    setCustomLiabilities(prev => {
      const next = prev.filter(a => a.name !== name);
      saveCustomLiabilities(next);
      return next;
    });
  }, []);

  const updatePaymentReminderPrefs = useCallback((patch) => {
    setPaymentReminderPrefs(prev => {
      const next = { ...prev, ...(patch || {}) };
      savePaymentReminderPrefs(next);
      return next;
    });
  }, []);

  const updateCalendarSyncPrefs = useCallback((patch) => {
    setCalendarSyncPrefs(prev => {
      const next = { ...prev, ...(patch || {}) };
      saveCalendarSyncPrefs(next);
      return next;
    });
  }, []);

  // Mark (or unmark) a commission deal as figured out on the Commissions page.
  const setCommissionFigured = useCallback((key, on) => {
    setCommissionReview(prev => {
      const next = { ...prev, figured: { ...(prev?.figured || {}), [key]: on ? new Date().toISOString().slice(0, 10) : null } };
      saveCommissionReview(next);
      return next;
    });
  }, []);

  const updateSplitwisePrefs = useCallback((patch) => {
    setSplitwisePrefs(prev => {
      const next = { ...prev, ...(patch || {}) };
      saveSplitwisePrefs(next);
      return next;
    });
  }, []);

  // Change the Spending → This month filter or expected totals. `change` is a
  // patch, or a function of the current prefs returning one.
  const updateSpendMonthPrefs = useCallback((change) => {
    setSpendMonthPrefs(prev => {
      const patch = typeof change === 'function' ? change(prev) : change;
      const next = normalizeSpendPrefs({ ...prev, ...(patch || {}), updatedAt: Date.now() });
      saveSpendMonthPrefs(next);
      return next;
    });
  }, []);

  // Replace the full ordered email-section config (order + enabled). Always
  // normalized so a bad input can't desync from the canonical section list.
  const updateWeeklyEmailSections = useCallback((nextSections) => {
    const normalized = normalizeEmailSections(nextSections);
    setWeeklyEmailSections(normalized);
    saveWeeklyEmailSections(normalized);
  }, []);

  // Set the weekly-summary send day ('Sun'..'Sat'); null clears back to the
  // server default. Persists locally and (via the sync effect) to Firestore,
  // where the Vercel cron reads it.
  const updateWeeklyEmailDay = useCallback((day) => {
    const next = day || null;
    setWeeklyEmailDay(next);
    saveWeeklyEmailDay(next);
  }, []);

  const toggleHideCard = useCallback((cardName) => {
    if (!cardName) return;
    setHiddenCards(prev => {
      const next = prev.includes(cardName)
        ? prev.filter(n => n !== cardName)
        : [...prev, cardName];
      saveHiddenCards(next);
      return next;
    });
  }, []);

  // Add/remove a category from the Normal Range Tracker exclusion list. An
  // excluded category disappears from the tracker on the Budgets page and from
  // the weekly email's "Above Normal Range" section.
  const toggleRangeExcludedCategory = useCallback((cat) => {
    if (!cat) return;
    setRangeExcludedCategories(prev => {
      const next = prev.includes(cat)
        ? prev.filter(c => c !== cat)
        : [...prev, cat];
      saveRangeExcludedCategories(next);
      return next;
    });
  }, []);

  // ── Short-term loan tracker actions ───────────────────────────────────
  // Save/replace the loan's terms while preserving any existing payment log.
  const saveLoanDetails = useCallback((details) => {
    setShortTermLoan(prev => {
      const next = {
        name: '',
        lender: '',
        note: '',
        startDate: '',
        ...(prev || {}),
        ...details,
        principal: Number(details.principal) || 0,
        rate: Number(details.rate) || 0,
        rateType: details.rateType === 'apr' ? 'apr' : 'daily',
        payments: (prev && Array.isArray(prev.payments)) ? prev.payments : [],
        updatedAt: new Date().toISOString(),
      };
      saveShortTermLoan(next);
      return next;
    });
  }, []);

  // Remove the loan entirely (terms + payment log).
  const clearLoan = useCallback(() => {
    setShortTermLoan(null);
    saveShortTermLoan(null);
  }, []);

  const addLoanPayment = useCallback(({ date, amount, note } = {}) => {
    setShortTermLoan(prev => {
      if (!prev) return prev;
      const payment = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        date: date || new Date().toISOString().slice(0, 10),
        amount: Number(amount) || 0,
        note: (note || '').trim(),
      };
      const next = { ...prev, payments: [...(prev.payments || []), payment], updatedAt: new Date().toISOString() };
      saveShortTermLoan(next);
      return next;
    });
  }, []);

  // Record the loan's balance on a date (from a statement), replacing any
  // already entered for that date; amount null removes it. A rate passed
  // along updates the loan's terms too.
  const recordLoanBalance = useCallback(({ date, amount, rate, rateType } = {}) => {
    if (!date) return;
    setShortTermLoan(prev => {
      if (!prev) return prev;
      const next = {
        ...prev,
        balanceHistory: withBalanceEntry(prev.balanceHistory, date, amount == null ? null : Number(amount) || 0),
        updatedAt: new Date().toISOString(),
      };
      if (rate != null && rate !== '') next.rate = Number(rate) || 0;
      if (rateType) next.rateType = rateType === 'apr' ? 'apr' : 'daily';
      saveShortTermLoan(next);
      return next;
    });
  }, []);

  // Robinhood margin left on a date, typed in by hand (lib/loanMargin):
  // replaces any reading for that date; amount null removes it.
  const recordLoanMargin = useCallback(({ date, amount, note } = {}) => {
    if (!date) return;
    setShortTermLoan(prev => {
      if (!prev) return prev;
      const next = { ...prev, margin: withMarginEntry(prev.margin, { date, amount, note }), updatedAt: new Date().toISOString() };
      saveShortTermLoan(next);
      return next;
    });
  }, []);

  // The loan ledger: new loans taken out and payments toward the balance
  // (see loanLedger in lib/loanInterest). Interest stays in `payments`.
  const addLoanLedgerEntry = useCallback(({ date, type, amount, label, note } = {}) => {
    if (!(Number(amount) > 0) || (type !== 'loan' && type !== 'payment')) return;
    setShortTermLoan(prev => {
      if (!prev) return prev;
      const entry = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        date: date || new Date().toISOString().slice(0, 10),
        type,
        amount: Number(amount),
        label: (label || '').trim(),
        note: (note || '').trim(),
      };
      const next = { ...prev, ledger: [...(prev.ledger || []), entry], updatedAt: new Date().toISOString() };
      saveShortTermLoan(next);
      return next;
    });
  }, []);

  const removeLoanLedgerEntry = useCallback((id) => {
    if (!id) return;
    setShortTermLoan(prev => {
      if (!prev) return prev;
      const next = { ...prev, ledger: (prev.ledger || []).filter(e => e.id !== id), updatedAt: new Date().toISOString() };
      saveShortTermLoan(next);
      return next;
    });
  }, []);

  const removeLoanPayment = useCallback((id) => {
    if (!id) return;
    setShortTermLoan(prev => {
      if (!prev) return prev;
      const next = { ...prev, payments: (prev.payments || []).filter(p => p.id !== id), updatedAt: new Date().toISOString() };
      saveShortTermLoan(next);
      return next;
    });
  }, []);

  // Tag interest charges from the ledger to the loan: each becomes a payment
  // that remembers its transactionId (see lib/loanInterest). A charge already
  // tagged is skipped, so a double click can't log it twice.
  const tagLoanTransactions = useCallback((txns) => {
    if (!Array.isArray(txns) || !txns.length) return;
    setShortTermLoan(prev => {
      if (!prev) return prev;
      const have = new Set((prev.payments || []).map(p => p.transactionId).filter(Boolean));
      const added = [];
      for (const t of txns) {
        const pay = paymentFromTransaction(t);
        if (have.has(pay.transactionId)) continue;
        have.add(pay.transactionId);
        added.push({ id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, ...pay });
      }
      if (!added.length) return prev;
      // Tagging something un-ignores it, in case it was ignored on another device.
      const tagged = new Set(added.map(p => p.transactionId));
      const next = {
        ...prev,
        payments: [...(prev.payments || []), ...added],
        ignoredTransactionIds: (prev.ignoredTransactionIds || []).filter(id => !tagged.has(id)),
        updatedAt: new Date().toISOString(),
      };
      saveShortTermLoan(next);
      return next;
    });
  }, []);

  // Ignore (or restore) interest charges that aren't this loan's, by key.
  const setLoanTransactionsIgnored = useCallback((keys, ignored) => {
    if (!Array.isArray(keys) || !keys.length) return;
    setShortTermLoan(prev => {
      if (!prev) return prev;
      const set = new Set(prev.ignoredTransactionIds || []);
      for (const k of keys) { if (ignored) set.add(k); else set.delete(k); }
      const next = { ...prev, ignoredTransactionIds: [...set], updatedAt: new Date().toISOString() };
      saveShortTermLoan(next);
      return next;
    });
  }, []);

  // Replace (or clear, with null) the imported Robinhood trade set. The page
  // owns parsing and normalization; this just persists whatever it produced.
  const setRobinhoodTrades = useCallback((payload) => {
    const next = payload && Array.isArray(payload.trades) && payload.trades.length ? payload : null;
    setRobinhoodTradesState(next);
    saveRobinhoodTrades(next);
  }, []);

  // ── Transactions-page triage + saved views actions ────────────────────
  // Move a category into exactly one bucket: 'income', 'organized', or
  // 'review' (the default — removed from both sets).
  const setCategoryBucket = useCallback((category, bucket) => {
    if (!category) return;
    setIncomeCategories(prev => {
      const next = new Set(prev);
      if (bucket === 'income') next.add(category); else next.delete(category);
      saveIncomeCategories(next);
      return next;
    });
    setOrganizedCategories(prev => {
      const next = new Set(prev);
      if (bucket === 'organized') next.add(category); else next.delete(category);
      saveOrganizedCategories(next);
      return next;
    });
  }, []);

  const saveTxnView = useCallback((name, view) => {
    const trimmed = (name || '').trim();
    if (!trimmed || !view) return;
    setSavedTxnViews(prev => {
      const next = { ...prev, [trimmed]: view };
      saveSavedTxnViews(next);
      return next;
    });
  }, []);

  const deleteTxnView = useCallback((name) => {
    if (!name) return;
    setSavedTxnViews(prev => {
      if (!(name in prev)) return prev;
      const next = { ...prev };
      delete next[name];
      saveSavedTxnViews(next);
      return next;
    });
  }, []);

  const updateTxnView = useCallback((name, patch) => {
    if (!name) return;
    setSavedTxnViews(prev => {
      const current = prev[name];
      if (!current) return prev;
      const next = { ...prev, [name]: { ...current, ...patch } };
      saveSavedTxnViews(next);
      return next;
    });
  }, []);

  // Chart hide-state + column widths. These accept either a value or a
  // (prev) => next updater so the Transactions page can keep its existing
  // call sites; persistence + Firestore sync happen here.
  const setChartHiddenCats = useCallback((updater) => {
    setChartHiddenCatsState(prev => {
      const raw = typeof updater === 'function' ? updater(prev) : updater;
      const next = raw instanceof Set ? raw : new Set(raw || []);
      saveChartHiddenCats(next);
      return next;
    });
  }, []);

  const setChartHiddenSubs = useCallback((updater) => {
    setChartHiddenSubsState(prev => {
      const raw = typeof updater === 'function' ? updater(prev) : updater;
      const next = raw instanceof Set ? raw : new Set(raw || []);
      saveChartHiddenSubs(next);
      return next;
    });
  }, []);

  const setColumnWidths = useCallback((updater) => {
    setColumnWidthsState(prev => {
      const next = typeof updater === 'function' ? updater(prev) : (updater || {});
      saveTxnColumnWidths(next);
      return next;
    });
  }, []);

  const setCategoryColor = useCallback((name, hex) => {
    if (!name) return;
    setCategoryColorsState(prev => {
      const next = { ...prev, [name]: hex };
      saveCategoryColors(next);
      return next;
    });
  }, []);

  // hex falsy = back to the default color.
  const setCalendarColor = useCallback((key, hex) => {
    if (!key) return;
    setCalendarColorsState(prev => {
      if (!hex && !(key in prev)) return prev;
      const next = { ...prev };
      if (hex) next[key] = hex;
      else delete next[key];
      saveCalendarColors(next);
      return next;
    });
  }, []);

  const resetCategoryColor = useCallback((name) => {
    if (!name) return;
    setCategoryColorsState(prev => {
      if (!(name in prev)) return prev;
      const next = { ...prev };
      delete next[name];
      saveCategoryColors(next);
      return next;
    });
  }, []);

  // Replace the visible-column selection. Pass an array of column keys, or
  // null to reset to the page's default (all columns).
  const setVisibleColumns = useCallback((value) => {
    const next = Array.isArray(value) ? value : null;
    setVisibleColumnsState(next);
    saveVisibleColumns(next);
  }, []);

  const setActiveTxnView = useCallback((name) => {
    const v = name || '';
    setActiveTxnViewState(v);
    saveActiveTxnView(v);
  }, []);

  const setShowAccounts = useCallback((value) => {
    setShowAccountsState(prev => {
      const next = typeof value === 'function' ? !!value(prev) : !!value;
      saveShowAccounts(next);
      return next;
    });
  }, []);

  const setPareto8020View = useCallback((value) => {
    setPareto8020ViewState(prev => {
      const next = typeof value === 'function' ? !!value(prev) : !!value;
      savePareto8020View(next);
      return next;
    });
  }, []);

  // "These are both real" on a rent-collision warning. Recorded per month, so
  // the answer survives the payments being re-imported under new ids.
  const dismissRentCollision = useCallback((key) => {
    if (!key) return;
    setRentDupeDismissedState(prev => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      saveRentDupeDismissed(next);
      return next;
    });
  }, []);

  const addCustomAssetClass = useCallback((className) => {
    const trimmed = (className || '').trim();
    if (!trimmed) return;
    setCustomAssetClasses(prev => {
      if (prev.includes(trimmed)) return prev;
      const next = [...prev, trimmed];
      saveCustomAssetClasses(next);
      return next;
    });
  }, []);

  const removeCustomAssetClass = useCallback((className) => {
    if (!className) return;
    setCustomAssetClasses(prev => {
      const next = prev.filter(c => c !== className);
      saveCustomAssetClasses(next);
      return next;
    });
    // Also clear any account assignments to that class.
    setAssetClasses(prev => {
      const next = {};
      let changed = false;
      for (const [k, v] of Object.entries(prev)) {
        if (v === className) { changed = true; continue; }
        next[k] = v;
      }
      if (!changed) return prev;
      saveAssetClasses(next);
      return next;
    });
  }, []);

  // Assign `accountName` to an asset class (Cash / Stocks / Retirement), or
  // remove the assignment when className is falsy.
  const setAssetClass = useCallback((accountName, className) => {
    setAssetClasses(prev => {
      const next = { ...prev };
      const trimmed = (className || '').trim();
      if (trimmed) next[accountName] = trimmed;
      else delete next[accountName];
      saveAssetClasses(next);
      return next;
    });
  }, []);

  // Net Worth snapshot: label an account's category, or clear the label so
  // the page falls back to its guess. Same shape for the liquid split.
  const setNetWorthCategory = useCallback((accountName, category) => {
    setNetWorthCategories(prev => {
      const next = { ...prev };
      const trimmed = (category || '').trim();
      if (trimmed) next[accountName] = trimmed;
      else delete next[accountName];
      saveNetWorthCategories(next);
      return next;
    });
  }, []);

  const setNetWorthLiquidCategory = useCallback((accountName, liquidCategory) => {
    setNetWorthLiquidCategories(prev => {
      const next = { ...prev };
      const trimmed = (liquidCategory || '').trim();
      if (trimmed) next[accountName] = trimmed;
      else delete next[accountName];
      saveNetWorthLiquidCategories(next);
      return next;
    });
  }, []);

  // Patch-merge so a caller changing only the tax rate can't drop the
  // earmarks it never mentioned.
  const updateNetWorthPrefs = useCallback((patch) => {
    setNetWorthPrefsState(prev => {
      const base = prev || DEFAULT_NET_WORTH_PREFS;
      const next = { ...base, ...(patch || {}) };
      next.earmarks = Array.isArray(next.earmarks) ? next.earmarks : [];
      saveNetWorthPrefs(next);
      return next;
    });
  }, []);

  // Assign `accountName` to `groupName`, or remove from any group when null.
  const setAccountGroup = useCallback((accountName, groupName) => {
    setAccountGroups(prev => {
      const next = { ...prev };
      const trimmed = (groupName || '').trim();
      if (trimmed) next[accountName] = trimmed;
      else delete next[accountName];
      saveAccountGroups(next);
      return next;
    });
  }, []);

  // Rename a group: every account that points at oldName now points at newName.
  const renameGroup = useCallback((oldName, newName) => {
    const trimmed = (newName || '').trim();
    if (!trimmed || trimmed === oldName) return;
    setAccountGroups(prev => {
      const next = {};
      for (const [acct, g] of Object.entries(prev)) {
        next[acct] = g === oldName ? trimmed : g;
      }
      saveAccountGroups(next);
      return next;
    });
  }, []);

  // Disband a group: clear membership for every member.
  const deleteGroup = useCallback((groupName) => {
    setAccountGroups(prev => {
      const next = {};
      for (const [acct, g] of Object.entries(prev)) {
        if (g !== groupName) next[acct] = g;
      }
      saveAccountGroups(next);
      return next;
    });
  }, []);

  const addSubcategoryRule = useCallback((description, subcategory, options) => {
    const opts = options || {};
    const ruleObj = {
      description: description || '',
      sign: opts.sign || null,
      minAmount: opts.minAmount != null && opts.minAmount !== '' ? Number(opts.minAmount) : null,
      maxAmount: opts.maxAmount != null && opts.maxAmount !== '' ? Number(opts.maxAmount) : null,
      subcategory,
    };
    setSubcategoryRules(prev => {
      const filtered = prev.filter(r => !sameFilters(r, ruleObj));
      const next = [...filtered, ruleObj];
      saveSubcategoryRules(next);
      return next;
    });
  }, []);

  const removeCategoryRule = useCallback((index) => {
    setCategoryRules(prev => {
      const next = prev.filter((_, i) => i !== index);
      saveCategoryRules(next);
      return next;
    });
  }, []);

  const removeSubcategoryRule = useCallback((index) => {
    setSubcategoryRules(prev => {
      const next = prev.filter((_, i) => i !== index);
      saveSubcategoryRules(next);
      return next;
    });
  }, []);

  const updateCategoryRule = useCallback((index, newDescription, newCategory, options) => {
    const opts = options || {};
    const patch = {
      description: newDescription || '',
      category: newCategory,
      sign: opts.sign || null,
      minAmount: opts.minAmount != null && opts.minAmount !== '' ? Number(opts.minAmount) : null,
      maxAmount: opts.maxAmount != null && opts.maxAmount !== '' ? Number(opts.maxAmount) : null,
    };
    setCategoryRules(prev => {
      const next = prev.map((r, i) => i === index ? { ...r, ...patch } : r);
      saveCategoryRules(next);
      return next;
    });
  }, []);

  const updateSubcategoryRule = useCallback((index, newDescription, newSubcategory, options) => {
    const opts = options || {};
    const patch = {
      description: newDescription || '',
      subcategory: newSubcategory,
      sign: opts.sign || null,
      minAmount: opts.minAmount != null && opts.minAmount !== '' ? Number(opts.minAmount) : null,
      maxAmount: opts.maxAmount != null && opts.maxAmount !== '' ? Number(opts.maxAmount) : null,
    };
    setSubcategoryRules(prev => {
      const next = prev.map((r, i) => i === index ? { ...r, ...patch } : r);
      saveSubcategoryRules(next);
      return next;
    });
  }, []);

  const bulkUpdateCategoryByIds = useCallback((transactionIds, newCategory) => {
    setCategoryOverrides(prev => {
      const next = { ...prev };
      for (const id of transactionIds) {
        if (id) next[id] = newCategory;
      }
      saveCategoryOverrides(next);
      return next;
    });
  }, []);

  const addCustomCategory = useCallback((category) => {
    setCustomCategories(prev => {
      if (prev.includes(category)) return prev;
      const next = [...prev, category];
      saveCustomCategories(next);
      return next;
    });
    setHiddenCategories(prev => {
      if (!prev.has(category)) return prev;
      const next = new Set(prev);
      next.delete(category);
      saveHiddenCategories(next);
      return next;
    });
  }, []);

  const renameCategory = useCallback((oldName, newName) => {
    const trimmed = (newName || '').trim();
    if (!trimmed || trimmed === oldName) return;
    const affectedIds = allTransactionsRef.current
      .filter(t => (t.category || '') === oldName && t.transactionId)
      .map(t => t.transactionId);

    setCategoryOverrides(prev => {
      const next = { ...prev };
      for (const id of affectedIds) next[id] = trimmed;
      saveCategoryOverrides(next);
      return next;
    });

    setCustomCategories(prev => {
      const withoutOld = prev.filter(c => c !== oldName);
      const next = withoutOld.includes(trimmed) ? withoutOld : [...withoutOld, trimmed];
      saveCustomCategories(next);
      return next;
    });

    setHiddenCategories(prev => {
      const next = new Set(prev);
      next.add(oldName);
      next.delete(trimmed);
      saveHiddenCategories(next);
      return next;
    });

    setCategoryRules(prev => {
      const next = prev.map(r => r.category === oldName ? { ...r, category: trimmed } : r);
      saveCategoryRules(next);
      return next;
    });
  }, []);

  const removeCategory = useCallback((name, reassignTo = '') => {
    const affectedIds = allTransactionsRef.current
      .filter(t => (t.category || '') === name && t.transactionId)
      .map(t => t.transactionId);

    setCategoryOverrides(prev => {
      const next = { ...prev };
      for (const id of affectedIds) next[id] = reassignTo;
      saveCategoryOverrides(next);
      return next;
    });

    setCustomCategories(prev => {
      const next = prev.filter(c => c !== name);
      saveCustomCategories(next);
      return next;
    });

    setHiddenCategories(prev => {
      const next = new Set(prev);
      next.add(name);
      saveHiddenCategories(next);
      return next;
    });

    setCategoryRules(prev => {
      const next = prev.filter(r => r.category !== name);
      saveCategoryRules(next);
      return next;
    });
  }, []);

  const unhideCategory = useCallback((name) => {
    setHiddenCategories(prev => {
      if (!prev.has(name)) return prev;
      const next = new Set(prev);
      next.delete(name);
      saveHiddenCategories(next);
      return next;
    });
  }, []);

  const getMatchCount = useCallback((description, options) => {
    const opts = options || {};
    const ruleLike = {
      description: description || '',
      sign: opts.sign || null,
      minAmount: opts.minAmount != null && opts.minAmount !== '' ? Number(opts.minAmount) : null,
      maxAmount: opts.maxAmount != null && opts.maxAmount !== '' ? Number(opts.maxAmount) : null,
    };
    return allTransactionsRef.current.filter(t => ruleMatches(ruleLike, t)).length;
  }, []);

  const toggleHideTransaction = useCallback((transactionId) => {
    if (!transactionId) return;
    setHiddenIds(prev => {
      const next = new Set(prev);
      if (next.has(transactionId)) next.delete(transactionId);
      else next.add(transactionId);
      saveHiddenIds(next);
      return next;
    });
  }, []);

  const hiddenTransactions = useMemo(
    () => allTransactions.filter(t => hiddenIds.has(t.transactionId)),
    [allTransactions, hiddenIds],
  );

  // Remaining surfaces that carry money or identify an account. Derived here
  // so `reads` below hands every page the demo-safe version.
  const shownBalanceHistory = useMemo(
    () => (scrambler ? scrambleBalanceHistory(balanceHistory, scrambler) : balanceHistory),
    [balanceHistory, scrambler],
  );
  const shownRobinhood = useMemo(
    () => (scrambler ? scrambleRobinhood(robinhoodTrades, scrambler) : robinhoodTrades),
    [robinhoodTrades, scrambler],
  );
  const shownCustomAssets = useMemo(
    () => (scrambler ? scrambleCustomItems(customAssets, scrambler) : customAssets),
    [customAssets, scrambler],
  );
  const shownCustomLiabilities = useMemo(
    () => (scrambler ? scrambleCustomItems(customLiabilities, scrambler) : customLiabilities),
    [customLiabilities, scrambler],
  );
  const shownLoan = useMemo(
    () => (scrambler ? scrambleLoan(shortTermLoan, scrambler) : shortTermLoan),
    [shortTermLoan, scrambler],
  );
  const shownMaps = useMemo(
    () => (scrambler
      ? { ...scrambleAccountMaps({ accountNicknames, accountNumbers, accountGroups, assetClasses, netWorthCategories, netWorthLiquidCategories }, scrambler),
          cardMap: Object.fromEntries(
            Object.entries(cardMap || {}).map(([k, v]) => [scrambler.accountName(k), v]),
          ),
          statementCloseDays: Object.fromEntries(
            Object.entries(statementCloseDays || {}).map(([k, v]) => [scrambler.accountName(k), v]),
          ) }
      : { accountNicknames, accountNumbers, accountGroups, assetClasses, netWorthCategories, netWorthLiquidCategories, cardMap, statementCloseDays }),
    [accountNicknames, accountNumbers, accountGroups, assetClasses, netWorthCategories, netWorthLiquidCategories, cardMap, statementCloseDays, scrambler],
  );
  const shownHiddenCards = useMemo(
    () => (scrambler ? scrambleHiddenCards(hiddenCards, scrambler) : hiddenCards),
    [hiddenCards, scrambler],
  );
  const shownPaymentPrefs = useMemo(
    () => (scrambler ? scramblePaymentPrefs(paymentReminderPrefs, scrambler) : paymentReminderPrefs),
    [paymentReminderPrefs, scrambler],
  );
  const shownNotes = useMemo(
    () => (scrambler ? scrambleNotes(transactionNotes) : transactionNotes),
    [transactionNotes, scrambler],
  );
  const shownHiddenTransactions = useMemo(
    () => (scrambler ? scrambleTransactions(hiddenTransactions, scrambler) : hiddenTransactions),
    [hiddenTransactions, scrambler],
  );

  // Turning demo mode on re-seeds, so a second showing never reuses the
  // aliases or the scaling factor from the first.
  const setPrivacyMode = useCallback((value) => {
    setPrivacyModeState(prev => {
      const next = typeof value === 'function' ? !!value(prev) : !!value;
      savePrivacyMode(next);
      if (next && !prev) {
        const seed = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        saveJSON('privacySeed', seed);
        setPrivacySeed(seed);
      }
      return next;
    });
  }, []);

  // Stable bag of action callbacks. Every callback is wrapped in useCallback
  // with [] deps (or reads state via refs), so this object's identity never
  // changes after mount. Components that only need to write can subscribe to
  // DataActionsContext via useDataActions() and skip re-renders entirely
  // when reads (transactions, overrides, etc.) change.
  /* Hand a decided alert its transaction, once that transaction exists.

     This is the whole point of the feature: the category was chosen at the
     till, when the purchase was still a memory, and it waits here until the
     sheet catches up days later. pendingApplications is the careful half —
     it will not match ambiguously and will not overwrite a category already
     set by hand.

     The ref guards the gap between writing the override and Firestore
     echoing appliedTo back, which is several hundred milliseconds of renders
     during which the alert still looks unapplied. */
  const appliedAlerts = useRef(new Set());
  useEffect(() => {
    const ready = pendingApplications(spendAlerts, transactions);
    for (const { alert, transaction, category } of ready) {
      if (appliedAlerts.current.has(alert.id)) continue;
      appliedAlerts.current.add(alert.id);
      updateTransactionCategory(transaction.transactionId, null, category);
      updateDoc(doc(db, ALERTS_PATH, alert.id), {
        appliedTo: transaction.transactionId,
        appliedAt: new Date().toISOString(),
      }).catch(err => {
        // The override is already written locally and syncs through the
        // config doc; failing to stamp the alert only risks it being
        // reapplied, which is idempotent.
        console.warn('Could not stamp the alert as applied:', err?.message || err);
      });
    }
  }, [spendAlerts, transactions, updateTransactionCategory]);

  const actions = useMemo(() => ({
    refresh: refreshAll,
    setPrivacyMode,
    updateTransactionCategory,
    updateTransactionSubcategory,
    categorizeAlert,
    dismissAlert,
    updateTransactionDate,
    bulkUpdateCategoryByIds,
    addCategoryRule,
    removeCategoryRule,
    updateCategoryRule,
    addSubcategoryRule,
    removeSubcategoryRule,
    updateSubcategoryRule,
    addCustomCategory,
    renameCategory,
    removeCategory,
    unhideCategory,
    updateTransactionNote,
    tagForSplit,
    untagSplit,
    setAccountNickname,
    setCardForAccount,
    setStatementCloseDay,
    updatePlaceLinks,
    updatePlaceRules,
    setCardPromos,
    setVendorAlerts,
    setWatchedVendors,
    setPromoTagForTransactions,
    clearPromoTagsFor,
    setAccountGroup,
    setAssetClass,
    setNetWorthCategory,
    setNetWorthLiquidCategory,
    updateNetWorthPrefs,
    addCustomAsset,
    updateCustomAsset,
    removeCustomAsset,
    addCustomLiability,
    updateCustomLiability,
    removeCustomLiability,
    addCustomAssetClass,
    removeCustomAssetClass,
    toggleHideCard,
    toggleRangeExcludedCategory,
    saveLoanDetails,
    clearLoan,
    addLoanPayment,
    removeLoanPayment,
    recordLoanBalance,
    recordLoanMargin,
    addLoanLedgerEntry,
    removeLoanLedgerEntry,
    tagLoanTransactions,
    setLoanTransactionsIgnored,
    setRobinhoodTrades,
    setCategoryBucket,
    saveTxnView,
    deleteTxnView,
    updateTxnView,
    setChartHiddenCats,
    setChartHiddenSubs,
    setColumnWidths,
    setCategoryColor,
    resetCategoryColor,
    setCalendarColor,
    setVisibleColumns,
    setActiveTxnView,
    setShowAccounts,
    setPareto8020View,
    dismissRentCollision,
    updatePaymentReminderPrefs,
    updateCalendarSyncPrefs,
    updateSplitwisePrefs,
    updateSpendMonthPrefs,
    setCommissionFigured,
    updateWeeklyEmailSections,
    updateWeeklyEmailDay,
    renameGroup,
    deleteGroup,
    toggleHideTransaction,
    getMatchCount,
  }), [
    refreshAll,
    setPrivacyMode,
    updateTransactionCategory,
    updateTransactionSubcategory,
    categorizeAlert,
    dismissAlert,
    updateTransactionDate,
    bulkUpdateCategoryByIds,
    addCategoryRule,
    removeCategoryRule,
    updateCategoryRule,
    addSubcategoryRule,
    removeSubcategoryRule,
    updateSubcategoryRule,
    addCustomCategory,
    renameCategory,
    removeCategory,
    unhideCategory,
    updateTransactionNote,
    tagForSplit,
    untagSplit,
    setAccountNickname,
    setCardForAccount,
    setStatementCloseDay,
    updatePlaceLinks,
    updatePlaceRules,
    setCardPromos,
    setVendorAlerts,
    setWatchedVendors,
    setPromoTagForTransactions,
    clearPromoTagsFor,
    setAccountGroup,
    setAssetClass,
    setNetWorthCategory,
    setNetWorthLiquidCategory,
    updateNetWorthPrefs,
    addCustomAsset,
    updateCustomAsset,
    removeCustomAsset,
    addCustomLiability,
    updateCustomLiability,
    removeCustomLiability,
    addCustomAssetClass,
    removeCustomAssetClass,
    toggleHideCard,
    toggleRangeExcludedCategory,
    saveLoanDetails,
    clearLoan,
    addLoanPayment,
    removeLoanPayment,
    recordLoanBalance,
    recordLoanMargin,
    addLoanLedgerEntry,
    removeLoanLedgerEntry,
    tagLoanTransactions,
    setLoanTransactionsIgnored,
    setRobinhoodTrades,
    setCategoryBucket,
    saveTxnView,
    deleteTxnView,
    updateTxnView,
    setChartHiddenCats,
    setChartHiddenSubs,
    setColumnWidths,
    setCategoryColor,
    resetCategoryColor,
    setCalendarColor,
    setVisibleColumns,
    setActiveTxnView,
    setShowAccounts,
    setPareto8020View,
    dismissRentCollision,
    updatePaymentReminderPrefs,
    updateCalendarSyncPrefs,
    updateSplitwisePrefs,
    updateSpendMonthPrefs,
    setCommissionFigured,
    updateWeeklyEmailSections,
    updateWeeklyEmailDay,
    renameGroup,
    deleteGroup,
    toggleHideTransaction,
    getMatchCount,
  ]);

  // Read-side value also memoized so consumers don't see a new object
  // identity unless something they actually depend on changed.
  const reads = useMemo(() => ({
    transactions,
    spendAlerts,
    amazonOrders,
    paymentReminders,
    balances,
    balanceHistory: shownBalanceHistory,
    analytics,
    loading,
    // True once the synced config (Firestore) has been read on this device —
    // before that, maps like placeLinks may only hold what localStorage had.
    configHydrated,
    syncing,
    error,
    syncError,
    lastSync,
    categoryRules,
    subcategoryRules,
    customCategories,
    hiddenCategories,
    rangeExcludedCategories,
    shortTermLoan: shownLoan,
    robinhoodTrades: shownRobinhood,
    organizedCategories,
    incomeCategories,
    savedTxnViews,
    chartHiddenCats,
    chartHiddenSubs,
    columnWidths,
    categoryColors,
    calendarColors,
    visibleColumns,
    activeTxnView,
    showAccounts,
    pareto8020View,
    rentDupeDismissed,
    transactionNotes: shownNotes,
    splitTags,
    accountNicknames: shownMaps.accountNicknames,
    accountNumbers: shownMaps.accountNumbers,
    accountGroups: shownMaps.accountGroups,
    cardMap: shownMaps.cardMap,
    statementCloseDays: shownMaps.statementCloseDays,
    placeLinks,
    placeRules,
    cardPromos: cardPromos ?? SEED_PROMOS,
    vendorAlerts,
    watchedVendors,
    promoTags,
    assetClasses: shownMaps.assetClasses,
    netWorthCategories: shownMaps.netWorthCategories,
    netWorthLiquidCategories: shownMaps.netWorthLiquidCategories,
    netWorthPrefs,
    customAssets: shownCustomAssets,
    customLiabilities: shownCustomLiabilities,
    customAssetClasses,
    hiddenCards: shownHiddenCards,
    paymentReminderPrefs: shownPaymentPrefs,
    calendarSyncPrefs,
    splitwisePrefs,
    spendMonthPrefs,
    commissionReview,
    splitwise,
    weeklyEmailSections,
    weeklyEmailDay,
    hiddenTransactions: shownHiddenTransactions,
    privacyMode,
    // Demo mode aliases ticker symbols, so anything fetching prices has to
    // turn a displayed symbol back into the real one first. Identity when
    // demo mode is off, which keeps the call sites free of conditionals.
    revealTicker,
    scrambleTrades,
    scrambleNetWorthImport,
    hiddenCount: hiddenIds.size,
  }), [
    transactions,
    spendAlerts,
    amazonOrders,
    paymentReminders,
    balances,
    analytics,
    loading,
    configHydrated,
    syncing,
    error,
    syncError,
    lastSync,
    categoryRules,
    subcategoryRules,
    customCategories,
    hiddenCategories,
    rangeExcludedCategories,
    organizedCategories,
    incomeCategories,
    savedTxnViews,
    chartHiddenCats,
    chartHiddenSubs,
    columnWidths,
    categoryColors,
    calendarColors,
    visibleColumns,
    activeTxnView,
    showAccounts,
    pareto8020View,
    rentDupeDismissed,
    customAssetClasses,
    netWorthPrefs,
    calendarSyncPrefs,
    splitwisePrefs,
    spendMonthPrefs,
    commissionReview,
    splitwise,
    weeklyEmailSections,
    weeklyEmailDay,
    hiddenIds,
    splitTags,
    cardPromos,
    vendorAlerts,
    watchedVendors,
    placeLinks,
    placeRules,
    promoTags,
    privacyMode,
    revealTicker,
    scrambleTrades,
    scrambleNetWorthImport,
    shownBalanceHistory,
    shownRobinhood,
    shownCustomAssets,
    shownCustomLiabilities,
    shownLoan,
    shownMaps,
    shownHiddenCards,
    shownPaymentPrefs,
    shownNotes,
    shownHiddenTransactions,
  ]);

  return (
    <DataActionsContext.Provider value={actions}>
      <DataContext.Provider value={reads}>
        {children}
      </DataContext.Provider>
    </DataActionsContext.Provider>
  );
}

export function useData() {
  const ctx = useContext(DataContext);
  if (!ctx) throw new Error('useData must be used within DataProvider');
  return ctx;
}

export function useDataActions() {
  const ctx = useContext(DataActionsContext);
  if (!ctx) throw new Error('useDataActions must be used within DataProvider');
  return ctx;
}
