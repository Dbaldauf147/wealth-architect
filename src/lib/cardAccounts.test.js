import { describe, it, expect } from 'vitest';
import { foldCards, splitByCard, cardFinder } from './cardAccounts.js';
import { buildCardSchedule } from './cardSchedule.js';
import { upcomingCardPayments } from './paymentReminder.js';

const tx = (date, amount, description, account, accountNum, category = '') => ({ date, amount, description, account, accountNum, category, transactionId: `${date}${amount}${account}` });
const PAY = 'Credit Card Payment';

// Two cards paid by autopay from one checking account. In December the store
// card's account is renamed, and the travel card is reissued under a new
// number — its side of the December payment never arrives.
const LISTED = [
  { name: 'Store Visa (xxxx2222)', balance: 300 },
  { name: 'Expired Travel Card (xxxx1111)', balance: 900 },
  { name: 'Big Travel Card (xxxx3333)', balance: 450 },
  { name: 'CREDIT CARD (-1111) (xxxx1111)', balance: 0 },
  { name: 'CREDIT CARD (-2222) (xxxx2222)', balance: 0 },
];
function ledger() {
  const out = [];
  for (let m = 6; m <= 11; m++) {
    out.push(tx(`${m}/12/2026`, 1000 + m, 'Automatic Payment - Thank', 'CREDIT CARD (-1111)', 'xxxx1111', PAY));
    out.push(tx(`${m}/13/2026`, -1000 - m, `Bank Autopay ID:x${m}771 Indn:Sam Lee Ppd`, 'Checking', 'xxxx9999', PAY));
    out.push(tx(`${m}/26/2026`, 200 + m, 'Automatic Payment - Thank', 'CREDIT CARD (-2222)', 'xxxx2222', PAY));
    out.push(tx(`${m}/27/2026`, -200 - m, `Bank Autopay ID:x${m}882 Indn:Sam Ppd`, 'Checking', 'xxxx9999', PAY));
    out.push(tx(`${m}/20/2026`, -50, 'Cafe', 'CREDIT CARD (-1111)', 'xxxx1111', 'Restaurants'));
    out.push(tx(`${m}/21/2026`, -20, 'Books', 'CREDIT CARD (-2222)', 'xxxx2222', 'Shopping'));
  }
  out.push(tx('12/14/2026', -1500, 'Bank Autopay ID:x12771 Indn:Sam Lee Ppd', 'Checking', 'xxxx9999'));
  out.push(tx('12/14/2026', -70, 'Hotel', 'Big Travel Card', 'xxxx3333', 'Travel'));
  out.push(tx('12/20/2026', -30, 'Books', 'Store Visa', 'xxxx2222', 'Shopping'));
  out.push(tx('12/25/2026', 230, 'Automatic Payment - Thank', 'Store Visa', 'xxxx2222')); // not categorised yet
  return out;
}
const TRAVEL = 'CREDIT CARD (-1111) (xxxx1111)';
const STORE = 'CREDIT CARD (-2222) (xxxx2222)';

describe('foldCards', () => {
  it('makes one card of a renamed or reissued one, with the live balance', () => {
    const cards = foldCards(LISTED, { transactions: ledger() });
    expect(cards.map(c => [c.name, c.balance, [...c.numbers].sort()])).toEqual([
      [STORE, 300, ['2222']],
      [TRAVEL, 450, ['1111', '3333']],
    ]);
  });
  it('keeps the entry you have set up: visible first, then nicknamed', () => {
    const opts = { transactions: ledger() };
    expect(foldCards(LISTED, { ...opts, hiddenCards: [STORE] })[0].name).toBe('Store Visa (xxxx2222)');
    expect(foldCards(LISTED, { ...opts, nicknames: { 'Store Visa (xxxx2222)': 'Books card' } })[0].name).toBe('Store Visa (xxxx2222)');
  });
  it('leaves an expired card alone when the other was in use alongside it', () => {
    const both = [...ledger(), ...[7, 8, 9].map(m => tx(`${m}/02/2026`, -10, 'Taxi', 'Big Travel Card', 'xxxx3333', 'Travel'))];
    expect(foldCards(LISTED, { transactions: both })).toHaveLength(3);
  });
  it('finds a card by any of its names, or by its number', () => {
    const find = cardFinder(foldCards(LISTED, { transactions: ledger() }));
    expect(find('Store Visa', 'xxxx2222')).toBe(STORE);
    expect(find('Big Travel Card (xxxx3333)')).toBe(TRAVEL);
    expect(find('Checking', 'xxxx9999')).toBe(null);
  });
});

describe('payments after a card changes', () => {
  const split = txs => splitByCard(txs, foldCards(LISTED, { transactions: txs }));
  const december = (txs, card) => split(txs).onCards.filter(t => t.account === card && t.category === PAY && t.date.startsWith('12/')).map(t => [t.date, t.amount]);

  it('sees a payment on the renamed account, categorised or not', () => {
    expect(december(ledger(), STORE)).toEqual([['12/25/2026', 230]]);
  });
  it('reads a payment only checking recorded, for the right card', () => {
    expect(december(ledger(), TRAVEL)).toEqual([['12/14/2026', 1500]]);
  });
  it('does not count it twice once the card side arrives', () => {
    const late = [...ledger(), tx('12/12/2026', 1500, 'Automatic Payment - Thank', 'Big Travel Card', 'xxxx3333', PAY)];
    expect(december(late, TRAVEL)).toEqual([['12/12/2026', 1500]]);
  });
  it('ignores other money leaving checking', () => {
    const other = [...ledger(), tx('12/15/2026', -1500, 'Zelle payment to Landlord', 'Checking', 'xxxx9999', 'Rent')];
    expect(split(other).onCards.filter(t => t.fromChecking)).toHaveLength(1);
  });
  it('bills charges on both numbers together, on the page and in the email', () => {
    const txs = ledger();
    const cards = foldCards(LISTED, { transactions: txs });
    const asOf = new Date(2026, 11, 29);
    const page = buildCardSchedule({ cards, transactions: splitByCard(txs, cards).onCards, asOf, closeDays: { [TRAVEL]: 15 } }).find(s => s.card === TRAVEL);
    expect(page.estimatedNextAmount).toBe(120); // Nov 20 on the old number, Dec 14 on the new
    const email = upcomingCardPayments({ transactions: txs, balances: { liabilities: LISTED }, asOf, closeDays: { 'CREDIT CARD (-1111)': 15 } });
    expect(email.find(p => p.card === TRAVEL).amount).toBe(120);
  });
});
