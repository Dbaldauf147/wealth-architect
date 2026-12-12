/* Matching eating-out charges to Prep Day spots.

   A card statement names the merchant the way the payment processor files
   it: "TST*FEED AND GRAIN", "SQ *COPPER MUG COFFEE", "DD *DOORDASH NARACHICK",
   "TST* RADEGAST HALL AND BI" — a processor prefix, then the name, often cut
   off mid-word. A Prep Day spot is "Radegast Hall & Biergarten".

   So a merchant is reduced to a key (prefix, store numbers and city tail
   stripped), and a spot matches when one name, squeezed of spaces and
   punctuation, starts with the other — that survives the truncation — or
   failing that, by how many words they share.

   Once you've matched a merchant by hand, that's remembered as a rule keyed
   by the same merchant key, so the next charge from it needs no guessing.

   Pure: no React, no network. */

// Processor and wallet prefixes, longest first so "DD *DOORDASH" beats "DD *".
const PREFIXES = [
  /^dd \*doordash\s*/, /^doordash\*?\s*/, /^dd \*\s*/,
  /^tst\*\s*/, /^sq \*\s*/, /^sq\*\s*/, /^fsp\*\s*/, /^sp \*?\s*/, /^pp\*\s*/,
  /^paypal \*\s*/, /^py \*\s*/, /^grubhub\*?\s*/, /^ubr\* ?eats\s*/, /^uber \*?eats\s*/,
  /^toast\*?\s*/, /^clover\*?\s*/, /^bt\*\s*/, /^ckt\*\s*/,
];

/** "TST* RADEGAST HALL AND BI" → "radegast hall and bi". */
export function merchantKey(description) {
  let s = String(description || '').toLowerCase().replace(/\s+/g, ' ').trim();
  for (const p of PREFIXES) {
    if (p.test(s)) { s = s.replace(p, ''); break; }
  }
  return s
    .replace(/(^|\s)(x+\d+|#\s?\d+|\d{3,})\b.*$/, '') // store numbers and whatever follows
    .replace(/,.*$/, '')                          // "uber, *trip" / ", city st"
    .replace(/\s+-\s+.*$/, '')                    // "abe's pagoda bar - 1"
    .replace(/[^a-z0-9&' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const squeeze = s => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
const STOP = new Set(['the', 'and', 'cafe', 'restaurant', 'bar', 'grill', 'kitchen', 'nyc', 'new', 'york']);
const words = s => new Set(String(s || '').toLowerCase().replace(/&/g, ' and ').split(/[^a-z0-9]+/).filter(w => w.length > 2 && !STOP.has(w)));

/** 0–1: how well a merchant key names a spot. */
export function nameScore(key, placeName) {
  const a = squeeze(key);
  const b = squeeze(placeName);
  if (!a || !b) return 0;
  if (a === b) return 1;
  // One starts with the other: the bank truncated it, or the spot's name is
  // the short form. Needs enough letters that "bar" doesn't match "barbuto".
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length >= 5 && long.startsWith(short)) return 0.9;
  const A = words(key);
  const B = words(placeName);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const w of A) if ([...B].some(v => v === w || (w.length >= 4 && (v.startsWith(w) || w.startsWith(v))))) hit++;
  return 0.8 * (hit / Math.max(A.size, B.size));
}

export const SUGGEST_MIN = 0.5;

/**
 * The spot a charge most likely belongs to.
 * @returns { place, via: 'rule' | 'name', score } or null
 */
export function suggestPlace(description, places, rules = {}) {
  const key = merchantKey(description);
  const rule = key && rules[key];
  if (rule) {
    const place = places.find(p => p.id === rule.placeId);
    if (place) return { place, via: 'rule', score: 1 };
  }
  let best = null;
  for (const p of places) {
    const score = nameScore(key, p.name);
    if (score >= SUGGEST_MIN && (!best || score > best.score)) best = { place: p, via: 'name', score };
  }
  return best;
}

// Bars tend to be filed as Alcohol; a liquor-store charge that lands here is one
// click to Ignore, which beats the bar visits never showing up.
const EATING_OUT = /restaurant|dining|food|coffee|cafe|bar|alcohol|drinks|fast food|takeout|delivery/i;

/** A charge (not a refund) in a category that reads as eating out. */
export function isEatingOutCharge(t) {
  return Number(t.amount) < 0 && EATING_OUT.test(t.category || '');
}

/** "2026-09-22" for the ledger's "9/22/2026" — what Prep Day stores. */
export function isoDay(dateStr) {
  const s = String(dateStr || '');
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (!m) return '';
  const y = m[3].length === 2 ? `20${m[3]}` : m[3];
  return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

/**
 * The Eating Out page's rows: charges since `months` back (all time when null),
 * eating-out categories only unless `allCategories`, newest first, each with its
 * link (null when unmatched or deliberately unlinked) and, when unmatched, the
 * place suggested for it. Shared with the sidebar badge so the two agree.
 * @returns [{ t, key, date, link, skipAuto, suggestion }]
 */
export function eatingOutRows(transactions, { months = null, allCategories = false, placeLinks = {}, placeRules = {}, places = null, keyOf, now = new Date() } = {}) {
  const since = months ? new Date(now.getFullYear(), now.getMonth() - months, now.getDate()) : null;
  const out = [];
  for (const t of transactions || []) {
    if (Number(t.amount) >= 0) continue;
    if (!allCategories && !isEatingOutCharge(t)) continue;
    const date = isoDay(t.date);
    if (!date) continue;
    if (since && new Date(`${date}T00:00:00`) < since) continue;
    const key = keyOf(t);
    // A charge you unlinked keeps a { skipAuto } marker so a remembered
    // merchant doesn't match it straight back; here it reads as unmatched.
    const raw = placeLinks?.[key] || null;
    const link = raw?.skipAuto ? null : raw;
    out.push({
      t, key, date, link, skipAuto: !!raw?.skipAuto,
      suggestion: link || !places?.length ? null : suggestPlace(t.description, places, placeRules || {}),
    });
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/**
 * Charges a remembered merchant should match without being asked: every charge
 * (any category, any date) whose merchant has a rule and that isn't already
 * matched, ignored, or deliberately unlinked (`skipAuto`). `keyOf` gives a
 * charge's stable key — the same one the visit is stored under in Prep Day.
 * @returns [{ key, t, placeId, placeName, date, amount, merchant }]
 */
export function autoLinkCandidates(transactions, placeLinks = {}, placeRules = {}, keyOf) {
  if (!placeRules || !Object.keys(placeRules).length) return [];
  const out = [];
  for (const t of transactions || []) {
    if (!(Number(t.amount) < 0)) continue;
    const rule = placeRules[merchantKey(t.description)];
    if (!rule?.placeId) continue;
    const key = keyOf(t);
    if (placeLinks[key]) continue;
    const date = isoDay(t.date);
    if (!date) continue;
    out.push({ key, t, placeId: rule.placeId, placeName: rule.placeName || '', date, amount: Math.abs(Number(t.amount)), merchant: t.description });
  }
  return out;
}

const cents2 = n => Math.round(Math.abs(Number(n)) * 100);

/**
 * Matches Prep Day already has that this app has lost track of.
 *
 * Every match is sent to Prep Day as a visit keyed by the charge
 * (externalId = keyOf(t)), and Prep Day keeps it. The record here
 * (placeLinks, placeRules) lives in the synced config, which can miss them:
 * made on a device whose config write never landed, or a browser whose
 * storage was cleared. Then the page offered charges for matching that were
 * already matched. So Prep Day's visits are read back in:
 *
 *   - a visit whose externalId is a charge here, with no link for it, is
 *     adopted as that charge's link;
 *   - failing that (the charge's key changed since: a new transaction ID), a
 *     visit is matched to the one unlinked charge with the same day and
 *     amount — and the same merchant, when the visit names one — and the link
 *     remembers the visit's own id (remoteId) so it isn't offered for resending;
 *   - each adopted merchant becomes a rule, unless it already has one, so its
 *     next charge matches itself the way one matched here would.
 *
 * A charge marked here as ignored or deliberately unlinked (skipAuto) is left
 * alone. Visits for places Prep Day no longer lists are skipped.
 *
 * @param visits  { [externalId]: { placeId, date?, amount?, merchant? } } from GET /api/prepday
 * @param places  [{ id, name }] from the same call
 * @returns { links: { [key]: link }, rules: { [merchantKey]: rule } } — empty when nothing to adopt
 */
export function adoptRemoteVisits(transactions, { placeLinks = {}, placeRules = {}, visits = {}, places = [], keyOf }) {
  const links = {};
  const rules = {};
  const placeById = new Map((places || []).map(p => [p.id, p]));
  const charges = [];
  const byKey = new Map();
  for (const t of transactions || []) {
    if (!(Number(t.amount) < 0)) continue;
    const key = keyOf(t);
    const c = { t, key, date: isoDay(t.date) };
    charges.push(c);
    byKey.set(key, c);
  }
  // Visits already accounted for: linked under their own key, or adopted earlier by remoteId.
  const claimed = new Set(Object.keys(placeLinks || {}));
  for (const l of Object.values(placeLinks || {})) if (l?.remoteId) claimed.add(l.remoteId);

  const adopt = (c, v, remoteId) => {
    const place = placeById.get(v.placeId);
    links[c.key] = { placeId: v.placeId, placeName: place.name, sentAt: v.loggedAt || v.createdAt || null, fromPrepDay: true, ...(remoteId ? { remoteId } : {}) };
    const mk = merchantKey(c.t.description);
    if (mk && !placeRules?.[mk] && !rules[mk]) rules[mk] = { placeId: v.placeId, placeName: place.name };
  };

  const leftover = [];
  for (const [id, v] of Object.entries(visits || {})) {
    if (!v?.placeId || !placeById.has(v.placeId) || claimed.has(id)) continue;
    const c = byKey.get(id);
    if (c) { adopt(c, v, null); claimed.add(id); } else leftover.push([id, v]);
  }

  for (const [id, v] of leftover) {
    const day = isoDay(v.date);
    if (!day || v.amount == null) continue;
    const want = cents2(v.amount);
    const merchant = v.merchant ? String(v.merchant).trim().toLowerCase() : null;
    const hits = charges.filter(c => c.date === day && cents2(c.t.amount) === want && !placeLinks[c.key] && !links[c.key]
      && (!merchant || String(c.t.description || '').trim().toLowerCase() === merchant));
    if (hits.length === 1) adopt(hits[0], v, id);
  }
  return { links, rules };
}
