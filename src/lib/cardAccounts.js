/* Which card a transaction belongs to, when the bank feed won't sit still.

   One card reaches the sheet under several names. The feed gets reconnected
   and "CREDIT CARD (-2222)" becomes "Store Visa"; a card is reissued and its
   charges move from ...1111 to ...3333, the old one now called "Expired ...".
   Matching on the name alone dropped everything after such a change: the new
   charges went missing from the next bill, and the payment that month from
   the calendar.

   So:
     • names carrying the same last four digits are one card, and a transaction
       is matched by its account number when its name isn't known;
     • a card named "Expired X" is folded into the card "… X" that takes over
       where its charges stop;
     • a payment only checking recorded — the card's side never arrived — is
       read from the checking row, when its wording is that of the autopays
       that have paid this one card before.

   Shared by the Cards page, the reminder and weekly emails and the calendar
   sync, so they agree. Pure: no React, no DOM. */

const DAY = 86400000;
const PAIR_DAYS = 5;    // the two sides of one payment post within this
const MIN_PAIRS = 2;    // times a wording must have paid a card before it's trusted…
const RECENT_DAYS = 120; // …and how recently
const OVERLAP_DAYS = 3; // a reissued card starts about when the old one stops…
const MAX_STRAYS = 3;   // …give or take a few late charges on the old number
export const CARD_PAYMENT = 'Credit Card Payment';

/** Tolerant account-name parser: letters, and the last four digits if any. */
export function parseAccountName(s) {
  const lower = (s || '').toLowerCase();
  const digitMatch = lower.match(/\d{4,}(?!.*\d)/);
  const digits = digitMatch ? digitMatch[0].slice(-4) : '';
  const core = lower
    .replace(/[(){}[\],./\\_*×-]+/g, ' ')
    .replace(/\d+/g, ' ')
    .replace(/\bx+\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const full = digits ? `${core}#${digits}` : core;
  return { full, core, digits };
}

const last4 = v => (String(v || '').match(/(\d{4})\D*$/) || [])[1] || '';
const dateOf = v => {
  if (v instanceof Date) return v;
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? `${v}T00:00:00` : v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const isPayment = t => /^credit card payments?$/i.test(String(t.category || '').trim());
const isUncategorized = t => /^(uncategorized)?$/i.test(String(t.category || '').trim());

/** What a payment is worded like, without the ids that change each time. */
function wording(t) {
  return String(t.description || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w && !/\d/.test(w)).join(' ');
}

/**
 * One entry per real card.
 * @param cards  [{ name, balance?, … }] as listed on the Balances tab
 * @returns the cards, each the entry you've set up (visible, then nicknamed,
 *   then the busiest), with its current balance and
 *   aliases: every name it goes by, numbers: every last-four it has had
 */
export function foldCards(cards, { transactions = [], hiddenCards = [], nicknames = {} } = {}) {
  const hidden = new Set(hiddenCards || []);
  const groups = new Map(); // last four (or the whole name) -> members
  const seen = new Set();
  for (const c of cards || []) {
    const { full, digits } = parseAccountName(c.name);
    if (!full || seen.has(full)) continue;
    seen.add(full);
    const k = digits || full;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }

  // Activity by account name and by number.
  const count = new Map();
  const charges = new Map();
  for (const t of transactions || []) {
    const p = parseAccountName(t.account);
    const num = last4(t.accountNum) || p.digits;
    const nameKey = p.digits || !num ? p.full : `${p.core}#${num}`;
    count.set(nameKey, (count.get(nameKey) || 0) + 1);
    if (!groups.has(num) || !(Number(t.amount) < 0)) continue;
    const d = dateOf(t.date);
    if (!d) continue;
    if (!charges.has(num)) charges.set(num, []);
    charges.get(num).push(d.getTime());
  }

  // Reissued cards: "Expired X" continues as "… X".
  const successor = new Map();
  for (const [k, members] of groups) {
    const names = members.map(c => (parseAccountName(c.name).core.match(/^expired (.+)$/) || [])[1]).filter(Boolean);
    if (!names.length || !charges.has(k)) continue;
    const next = [...groups].filter(([other, list]) => {
      if (other === k || !charges.has(other)) return false;
      const cores = list.map(c => parseAccountName(c.name).core);
      if (cores.some(c => c.startsWith('expired ')) || !cores.some(c => names.some(n => c === n || c.endsWith(` ${n}`)))) return false;
      const start = charges.get(other).reduce((a, b) => Math.min(a, b));
      return charges.get(k).filter(d => d > start + OVERLAP_DAYS * DAY).length <= MAX_STRAYS;
    });
    if (next.length === 1) successor.set(k, next[0][0]);
  }

  const cardsOut = new Map(); // current number -> { members, numbers }
  for (const [k, members] of groups) {
    const now = successor.get(k) || k;
    if (!cardsOut.has(now)) cardsOut.set(now, { members: [], numbers: [] });
    cardsOut.get(now).members.push(...members);
    cardsOut.get(now).numbers.push(k);
  }
  const busy = c => count.get(parseAccountName(c.name).full) || 0;
  return [...cardsOut].map(([now, { members, numbers }]) => {
    const main = [...members].sort((a, b) =>
      hidden.has(a.name) - hidden.has(b.name)
      || !!nicknames?.[b.name] - !!nicknames?.[a.name]
      || busy(b) - busy(a))[0];
    // The feed's leftover rows for a card say $0; the live one has the balance.
    const live = groups.get(now).reduce((a, b) => (Math.abs(b.balance || 0) > Math.abs(a.balance || 0) ? b : a));
    return {
      ...main,
      ...(main.balance === undefined ? {} : { balance: live.balance, updated: live.updated }),
      aliases: members.map(c => c.name),
      numbers: numbers.filter(n => /^\d{4}$/.test(n)),
    };
  });
}

/** (account name, account number?) → the card's name, or null. */
export function cardFinder(cards) {
  const byFull = new Map();
  const byNumber = new Map();
  for (const c of cards || []) {
    for (const alias of c.aliases || [c.name]) {
      const { full, digits } = parseAccountName(alias);
      if (full) byFull.set(full, c.name);
      if (digits) byNumber.set(digits, byNumber.has(digits) && byNumber.get(digits) !== c.name ? null : c.name);
    }
  }
  return (name, number) => {
    const { full, digits } = parseAccountName(name);
    return byFull.get(full) || byNumber.get(digits || last4(number)) || null;
  };
}

/** Payments checking recorded and the card didn't. */
function paymentsFromChecking(cardTxns, others) {
  const paid = cardTxns.filter(t => isPayment(t) && Number(t.amount) > 0)
    .map(t => ({ card: t.account, amount: Number(t.amount), date: dateOf(t.date) })).filter(p => p.date);
  if (!paid.length) return [];
  const same = (p, amount, date) => Math.abs(p.amount - amount) < 0.005 && Math.abs(p.date - date) <= PAIR_DAYS * DAY;

  const byWording = new Map(); // wording -> its rows, each with the card it's known to have paid
  for (const t of others) {
    const amount = -Number(t.amount);
    const date = amount > 0 ? dateOf(t.date) : null;
    const w = date && wording(t);
    if (!w) continue;
    if (!byWording.has(w)) byWording.set(w, []);
    byWording.get(w).push({ t, amount, date, card: paid.find(p => same(p, amount, date))?.card || null });
  }

  const out = [];
  for (const rows of byWording.values()) {
    if (rows.filter(r => r.card).length < MIN_PAIRS) continue;
    for (const { t, amount, date, card } of rows) {
      if (card) continue;
      // Judged by the payments just before it: the same autopay may have paid
      // an older card years ago. They must all have paid this one card, and
      // a wording that's usually something else isn't an autopay at all.
      const before = rows.filter(r => r.date < date && date - r.date <= RECENT_DAYS * DAY);
      const known = before.filter(r => r.card);
      if (known.length < MIN_PAIRS || known.length < before.length - known.length) continue;
      if (new Set(known.map(r => r.card)).size !== 1) continue;
      out.push({ ...t, account: known[0].card, amount, category: CARD_PAYMENT, transactionId: t.transactionId ? `${t.transactionId}:card` : '', fromChecking: true });
    }
  }
  return out;
}

/**
 * Transactions with each card's own renamed to that card.
 * @param cards  foldCards()
 * @returns { onCards: the cards' transactions, others: everything else }
 */
export function splitByCard(transactions, cards) {
  const find = cardFinder(cards);
  const onCards = [];
  const others = [];
  for (const t of transactions || []) {
    const card = find(t.account, t.accountNum);
    if (card) onCards.push(t.account === card ? t : { ...t, account: card });
    else others.push(t);
  }
  // A payment nobody has categorised yet, worded like the ones that are.
  const known = new Set(onCards.filter(t => isPayment(t) && Number(t.amount) > 0).map(wording).filter(Boolean));
  const labelled = onCards.map(t => (Number(t.amount) > 0 && isUncategorized(t) && known.has(wording(t)) ? { ...t, category: CARD_PAYMENT } : t));
  return { onCards: [...labelled, ...paymentsFromChecking(labelled, others)], others };
}

/** The same, as one list. */
export function canonicalizeTransactionAccounts(transactions, cards) {
  const { onCards, others } = splitByCard(transactions, cards);
  return [...onCards, ...others];
}

/** The cards on the Balances tab, folded. */
export function cardsFromBalances(balances, opts) {
  return foldCards((balances?.liabilities || []).map(l => ({ name: l.name })), opts);
}
