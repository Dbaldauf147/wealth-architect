import { Fragment, useCallback, useMemo, useState } from 'react';
import { useData, useDataActions } from '../contexts/DataContext';
import { buildCardSchedule, projectLaterPayments } from '../lib/cardSchedule';
import { detectRent, projectRent, rentDetail } from '../lib/rentCalendar';
import { ACTUAL, BAND, blendConfidence } from '../lib/forecastConfidence';
import { detectPaychecks, projectPaychecks, paycheckDetail } from '../lib/upcomingCash';
import { priceFromSchedule } from '../lib/expectedDeposits';
import { expectedIncomeSchedule } from '../lib/overIncomeAlert';
import { paydayWarnings, describePayday } from '../lib/paydayCheck';
import { useCommissions } from '../hooks/useCommissions';
import { monthLabel } from '../lib/commissions';
import { payerKey } from '../lib/income';
import { postedDate } from '../lib/monthFor';
import { computeCardLookback } from '../lib/cashflowExport';
import { comparePaymentForCard, buildChargeSheets, buildPaymentHistory, auditPrediction } from '../lib/paymentReconcile';
import { resolveCloseDay, ordinal } from '../lib/statementWindows';
import { downloadXlsx } from '../lib/xlsx';
import {
  auditStatement, explainAudit, checkAgainstSummary, periodForStatement, accountForLast4, parseDate,
} from '../lib/statementAudit';
import { readStatementFile, isoDay } from '../lib/statementFile';
import { StatementCell, StatementAuditReport } from '../components/StatementAudit';
import HsaTracker from '../components/HsaTracker';
import { CalendarBreakdownModal } from '../components/CalendarBreakdownModal';
import {
  cardPaidBreakdown, cardNextBreakdown, cardTypicalBreakdown, cardFollowingBreakdown,
  paycheckPaidBreakdown, paycheckProjectedBreakdown, paycheckScheduledBreakdown, rentBreakdown,
} from '../lib/calendarBreakdown';
import { useHsa } from '../hooks/useHsa';
import { foldCards, splitByCard, cardFinder, parseAccountName } from '../lib/cardAccounts';
import { CARDS_VIEW_KEY } from '../lib/cardsView';
import styles from './CardsPage.module.css';

function fmt(n) {
  if (n == null) return '—';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(n);
}

function fmtDate(d) {
  if (!d) return '—';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// YYYY-MM-DD from the date's own calendar components, for filenames that sort.
function fmtCents(n) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n || 0);
}

/* How a payment's "Actual" side relates to the statement behind it: hover
   text for the figure, and a short note under it when they don't tie out.
   Closing-day statements say how far off they are; run-matched ones can only
   say whether they matched. */
function actualTip(act) {
  if (act.basis === 'closeDay') {
    return act.matched
      ? "The statement's charges sum exactly to the payment — download them"
      : `The statement's charges total ${fmtCents(act.total)} — download them`;
  }
  return act.matched
    ? 'These charges sum exactly to the payment — download them'
    : 'No run of charges sums to this payment, so the export is what it covered rather than the statement';
}

function actualNote(act) {
  if (act.matched) return null;
  if (act.basis !== 'closeDay') {
    return {
      text: 'unreconciled',
      title: "The charges we can see don't add up to this payment, so the export is a best effort rather than the statement.",
    };
  }
  const gap = fmtCents(Math.abs(act.drift));
  if (act.near) {
    return {
      text: `off by ${gap}`,
      title: `The statement's charges total ${fmtCents(act.total)}, ${gap} ${act.drift > 0 ? 'under' : 'over'} the payment — most likely interest, a fee or a credit that never reached the sheet.`,
    };
  }
  return {
    text: `charges ${fmt(act.total)}`,
    title: `The statement's charges total ${fmtCents(act.total)}, so this payment wasn't the statement balance — a balance carried over, a partial or extra payment, or charges missing from the sheet.`,
  };
}

function closeDayTitle(close) {
  if (!close || !close.day) return '';
  return close.source === 'set'
    ? `Closes on the ${ordinal(close.day)} — set on the Transactions page's Statement column.`
    : `Closes on the ${ordinal(close.day)} — estimated from this card's payments (${close.hits} of ${close.tested} match). Change it from the Transactions page's Statement column.`;
}

function fmtDateKey(d) {
  if (!d) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtDateFull(d) {
  if (!d) return '—';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

const CARD_COLORS = [
  '#0058be', '#e8a317', '#009668', '#ba1a1a', '#7c3aed',
  '#475569', '#0891b2', '#c026d3', '#ea580c', '#059669',
];

// calendarColors key for paycheck chips; card names are the other keys.
const PAYCHECK_COLOR_KEY = '__paycheck';
const RENT_TOGGLE_KEY = 'wa-calendar-rent';
const RENT_COLOR = '#64748b';
const DEFAULT_PAYCHECK_COLOR = '#16a34a';

/* A legend swatch that is also a color picker. The native input sits over
   the swatch, invisible, so clicking the swatch opens the picker. */
function ColorSwatch({ color, label, custom, onChange, onReset }) {
  return (
    <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', gap: 2 }}>
      <span className={styles.legendSwatch} style={{ background: color, cursor: 'pointer', boxShadow: '0 0 0 1px rgba(0,0,0,0.12)' }} />
      <input
        type="color"
        aria-label={`Color for ${label}`}
        title={`Choose a color for ${label}`}
        value={/^#[0-9a-f]{6}$/i.test(color) ? color : '#000000'}
        onChange={e => onChange(e.target.value)}
        style={{ position: 'absolute', left: 0, top: '50%', transform: 'translateY(-50%)', width: 14, height: 14, opacity: 0, cursor: 'pointer', padding: 0, border: 'none' }}
      />
      {custom && (
        <button
          type="button"
          aria-label={`Reset color for ${label}`}
          title="Back to the default color"
          onClick={onReset}
          style={{ border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', color: 'var(--color-text-tertiary)', fontSize: 11, lineHeight: 1 }}
        >↺</button>
      )}
    </span>
  );
}

// Tolerant matching across Tiller's Balances vs Transactions tabs. The two
// tabs commonly write the same card differently — e.g. "Cash Rewards
// (xxxx9568)" in Balances and "Cash Rewards 9568" in Transactions, or
// "CREDIT CARD (-0664) (xxxx0664)" vs "CREDIT CARD (-0664)". We extract two
// signals from a raw name:
//   • core   — alphabetic word run with digits/punctuation/x/* stripped
//   • digits — last 4 digits found anywhere in the string
// A "full" key combines both for the strong match; the digit suffix alone
// serves as a fallback when one side omits the alphabetic core, etc.
/* Payment History's Audit column: how many charges the estimate got wrong for
   this payment, and their net effect. Opens the per-charge breakdown. */
/* Under the audit: how the schedule's current method — the statement cycle —
   would have done on this payment. Its only miss is what no charge explains. */
function CurrentMethodNote({ current }) {
  if (!current) return null;
  const off = Math.abs(current.variance);
  const good = off < 1;
  return (
    <div
      className={styles.figureNote}
      style={{ color: good ? '#16a34a' : off <= 25 ? 'var(--color-text-tertiary)' : '#a36b00' }}
      title={`Today's estimate bills the statement cycle: ${fmtCents(current.amount)} for this payment. `
        + (good ? 'That matches the payment.' : `The ${fmtCents(off)} left over is interest, a fee, a carried balance or a partial payment — not a charge.`)}
    >
      now: {good ? 'exact' : `off ${fmtCents(off)}`}
    </div>
  );
}

function HistoryAuditCell({ audit, open, onToggle }) {
  if (!audit || audit.status === 'unknown') {
    return (
      <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12 }} title={audit?.note || ''}>
        can't audit
      </span>
    );
  }
  if (audit.status === 'ok') {
    return (
      <span style={{ color: '#16a34a', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 3 }}
        title="Every charge the estimate counted is the one the statement billed">
        <span className="material-symbols-outlined" style={{ fontSize: 14 }}>verified</span>
        correct
      </span>
    );
  }
  const n = audit.items.length;
  const label = n ? `${n} charge${n === 1 ? '' : 's'}` : 'non-charge gap';
  return (
    <button
      type="button"
      className={styles.figureBtn}
      onClick={onToggle}
      aria-expanded={open}
      title="Show which charges the estimate got wrong and why"
      style={{ color: '#a36b00' }}
    >
      <span className="material-symbols-outlined" style={{ fontSize: 14 }}>report</span>
      {label}
      <span className="material-symbols-outlined" style={{ fontSize: 14 }}>{open ? 'expand_less' : 'expand_more'}</span>
    </button>
  );
}

const AUDIT_KIND = {
  missed: { label: 'Missed by estimate', color: '#ba1a1a' },
  extra: { label: 'Counted, not billed', color: '#a36b00' },
  changed: { label: 'Amount changed', color: '#6b4fbb' },
  residual: { label: 'Not a charge', color: 'var(--color-text-secondary)' },
};

function signedMoney(n) {
  if (!n) return fmtCents(0);
  return `${n > 0 ? '+' : '−'}${fmtCents(Math.abs(n))}`;
}

function HistoryAuditDetail({ audit }) {
  const rows = audit.items.map(i => ({ ...i, date: i.charge._date, description: i.charge.description }));
  if (audit.residual) {
    rows.push({ kind: 'residual', date: null, description: 'Payment vs. statement charges', impact: audit.residual, reason: audit.residualReason });
  }
  return (
    <div data-testid="history-audit">
      {audit.note && <div className={styles.emptyDrill} style={{ paddingBottom: 0 }}>{audit.note}</div>}
      <table className={styles.drillTable}>
        <thead>
          <tr>
            <th>Date</th>
            <th>Charge</th>
            <th>What went wrong</th>
            <th style={{ textAlign: 'right' }} title="Effect on the payment vs. the estimate: + made the real payment bigger">Effect</th>
            <th>Why it wasn't predicted correctly</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td style={{ whiteSpace: 'nowrap' }}>{r.date ? fmtDate(r.date) : '—'}</td>
              <td>
                {r.description || '—'}
                {r.charge && (
                  <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>{fmtCents(-r.charge.amount)}</div>
                )}
              </td>
              <td style={{ whiteSpace: 'nowrap', color: AUDIT_KIND[r.kind].color, fontWeight: 600 }}>{AUDIT_KIND[r.kind].label}</td>
              <td style={{ whiteSpace: 'nowrap', textAlign: 'right', fontWeight: 700, color: r.impact > 0 ? '#ba1a1a' : '#16a34a' }}>
                {signedMoney(r.impact)}
              </td>
              <td style={{ color: 'var(--color-text-secondary)', minWidth: 280 }}>{r.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* Where a scheduled paycheck's amount comes from. */
function scheduledDetail(s) {
  if (!s.commissionPreTax) return `On the Commissions schedule: ${fmt(s.base)} base salary`;
  return `On the Commissions schedule: ${fmt(s.base)} base + ${fmt(s.commissionTakeHome)} commission (${monthLabel(s.earnedMonth, { month: 'long' })}’s ${fmt(s.commissionPreTax)} before tax)`;
}

// How far ahead the income-vs-bills table can be moved.
const SUMMARY_MONTHS_AHEAD = 12;

export function CardsPage() {
  const { transactions, balances, accountNicknames, accountNumbers, accountGroups, loading, hiddenCards, paymentReminders, statementCloseDays, privacyMode, incomeCategories, calendarColors } = useData();
  const { setAccountNickname, toggleHideCard, setCalendarColor } = useDataActions();
  const paycheckColor = calendarColors?.[PAYCHECK_COLOR_KEY] || DEFAULT_PAYCHECK_COLOR;
  // The Alerts page can send you straight to a sub-tab (e.g. HSA) by leaving
  // its key in sessionStorage just before switching to #cards.
  const [view, setView] = useState(() => {
    try {
      const v = sessionStorage.getItem(CARDS_VIEW_KEY);
      if (v) { sessionStorage.removeItem(CARDS_VIEW_KEY); return v; }
    } catch { /* storage blocked: default view */ }
    return 'schedule';
  });
  const hsa = useHsa();
  const [scheduleView, setScheduleView] = useState('calendar');
  const [calendarOffset, setCalendarOffset] = useState(0); // 2-month window shift, in months
  // Net rent on the calendar: off until asked for, and remembered.
  const [showRent, setShowRent] = useState(() => { try { return localStorage.getItem(RENT_TOGGLE_KEY) === '1'; } catch { return false; } });
  const toggleRent = () => setShowRent(v => { try { localStorage.setItem(RENT_TOGGLE_KEY, v ? '0' : '1'); } catch { /* ignore */ } return !v; });
  const [expanded, setExpanded] = useState(() => new Set());
  const [expandedLookback, setExpandedLookback] = useState(() => new Set());
  const [renamingCard, setRenamingCard] = useState(null);
  const [renameValue, setRenameValue] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  // Statements dropped on the schedule, by card: { fileName, busy, error, parsed, from, to }.
  // Session-only: read in the browser, never saved or synced.
  const [statements, setStatements] = useState({});
  const [auditOpen, setAuditOpen] = useState(() => new Set());
  const [historyAuditOpen, setHistoryAuditOpen] = useState(() => new Set());
  const hiddenSet = useMemo(() => new Set(hiddenCards || []), [hiddenCards]);

  function startRename(originalName) {
    setRenamingCard(originalName);
    setRenameValue((accountNicknames && accountNicknames[originalName]) || originalName);
  }
  function saveRename() {
    if (!renamingCard) return;
    const val = renameValue.trim();
    setAccountNickname(renamingCard, val && val !== renamingCard ? val : null);
    setRenamingCard(null);
    setRenameValue('');
  }
  function cancelRename() {
    setRenamingCard(null);
    setRenameValue('');
  }

  const displayName = useCallback(
    (name) => (accountGroups && accountGroups[name]) || (accountNicknames && accountNicknames[name]) || name,
    [accountNicknames, accountGroups],
  );

  // Tooltip showing the raw account / card number for a renamed card so
  // the user can recover what's behind a nickname. Falls back to the
  // last-4 digits parsed from the card name when the transaction stream
  // doesn't carry an Account # for this card.
  const cardNumberTitle = useCallback(
    (cardName) => {
      const fromTxns = accountNumbers && accountNumbers[cardName];
      const fromName = parseAccountName(cardName).digits;
      const num = fromTxns || (fromName ? `…${fromName}` : '');
      return num ? `${cardName} · ${num}` : cardName;
    },
    [accountNumbers],
  );

  // Derive credit card accounts from liabilities. Tiller's Balances tab
  // sometimes lists the same card on multiple rows; dedup by parsed identity
  // so each card renders once. Colors are assigned from this stable full
  // list so toggling hide/show doesn't reshuffle a card's color — unless the
  // user picked one on the Payment Calendar legend, which wins everywhere.
  const allCreditCards = useMemo(() => {
    if (!balances?.liabilities) return [];
    const seen = new Set();
    const out = [];
    for (const l of balances.liabilities) {
      const key = parseAccountName(l.name).full;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({
        name: l.name,
        balance: l.balance,
        updated: l.updated,
        color: calendarColors?.[l.name] || CARD_COLORS[out.length % CARD_COLORS.length],
        customColor: !!calendarColors?.[l.name],
      });
    }
    // A renamed or reissued card is still one card (lib/cardAccounts).
    return foldCards(out, { transactions, hiddenCards, nicknames: { ...(accountNicknames || {}), ...(accountGroups || {}) } });
  }, [balances, calendarColors, transactions, hiddenCards, accountNicknames, accountGroups]);

  // The list every downstream computation uses. When showHidden is on, the
  // full list is exposed so the user sees what hiding currently affects;
  // otherwise hidden cards are excluded from everything (spend charts,
  // schedule, optimization).
  const creditCards = useMemo(() => {
    if (showHidden) {
      return allCreditCards.map(c => ({ ...c, hidden: hiddenSet.has(c.name) }));
    }
    return allCreditCards.filter(c => !hiddenSet.has(c.name));
  }, [allCreditCards, hiddenSet, showHidden]);

  const hiddenCardCount = useMemo(
    () => allCreditCards.reduce((n, c) => n + (hiddenSet.has(c.name) ? 1 : 0), 0),
    [allCreditCards, hiddenSet],
  );

  // Transactions that belong to credit card accounts, with t.account rewritten
  // to the canonical card name so every downstream lookup just works. Matched
  // against every card, then narrowed to the ones shown.
  const cardTransactions = useMemo(() => {
    const shown = new Set(creditCards.map(c => c.name));
    return splitByCard(transactions, allCreditCards).onCards.filter(t => shown.has(t.account));
  }, [transactions, allCreditCards, creditCards]);

  /* Each card's statement closing day, decided the way the Transactions page's
     Statement column decides it: the day set there, else the estimate from the
     card's payments. Set days are keyed by the raw account name, so they're
     looked up through the same name matching as cardTransactions. */
  const closeDays = useMemo(() => {
    const find = cardFinder(creditCards);
    const setFor = new Map();
    for (const [raw, day] of Object.entries(statementCloseDays || {})) {
      const canonical = find(raw, accountNumbers?.[raw]);
      if (canonical && !setFor.has(canonical)) setFor.set(canonical, day);
    }
    const byCard = new Map();
    for (const t of cardTransactions) {
      if (!byCard.has(t.account)) byCard.set(t.account, []);
      byCard.get(t.account).push(t);
    }
    const out = new Map();
    for (const card of creditCards) {
      out.set(card.name, resolveCloseDay({ transactions: byCard.get(card.name) || [], setDay: setFor.get(card.name) }));
    }
    return out;
  }, [cardTransactions, creditCards, accountNumbers, statementCloseDays]);

  // Spending by card account (only expenses, i.e. negative amounts)
  const spendByCard = useMemo(() => {
    const map = {};
    for (const t of cardTransactions) {
      if (t.amount >= 0) continue; // skip income/credits
      const acct = t.account;
      if (!map[acct]) map[acct] = 0;
      map[acct] += Math.abs(t.amount);
    }
    return Object.entries(map)
      .map(([name, total]) => ({ name, total }))
      .sort((a, b) => b.total - a.total);
  }, [cardTransactions]);

  // Spending by category across all credit cards
  const spendByCategory = useMemo(() => {
    const map = {};
    for (const t of cardTransactions) {
      if (t.amount >= 0) continue;
      const cat = t.category || 'Uncategorized';
      if (!map[cat]) map[cat] = 0;
      map[cat] += Math.abs(t.amount);
    }
    return Object.entries(map)
      .map(([name, total]) => ({ name, total }))
      .sort((a, b) => b.total - a.total);
  }, [cardTransactions]);

  // Category spending per card
  const categoryPerCard = useMemo(() => {
    const map = {}; // { cardName: { category: amount } }
    for (const t of cardTransactions) {
      if (t.amount >= 0) continue;
      const acct = t.account;
      const cat = t.category || 'Uncategorized';
      if (!map[acct]) map[acct] = {};
      if (!map[acct][cat]) map[acct][cat] = 0;
      map[acct][cat] += Math.abs(t.amount);
    }
    return map;
  }, [cardTransactions]);

  // Optimization alert: find top spending category and suggest the best card
  const optimization = useMemo(() => {
    if (!spendByCategory.length || !creditCards.length) return null;
    const topCat = spendByCategory[0];
    let bestCard = null;
    let bestAmount = 0;
    for (const card of creditCards) {
      const cardCats = categoryPerCard[card.name];
      const amt = cardCats?.[topCat.name] || 0;
      if (amt > bestAmount) {
        bestAmount = amt;
        bestCard = card.name;
      }
    }
    let worstCard = null;
    let worstAmount = Infinity;
    for (const card of creditCards) {
      const cardCats = categoryPerCard[card.name];
      const amt = cardCats?.[topCat.name] || 0;
      if (amt > 0 && amt < worstAmount) {
        worstAmount = amt;
        worstCard = card.name;
      }
    }
    return {
      category: topCat.name,
      monthlySpend: topCat.total,
      bestCard,
      worstCard,
    };
  }, [spendByCategory, creditCards, categoryPerCard]);

  // ── Schedule view data ────────────────────────────────────────────────────
  // The closing days set on the Transactions page, by card. Cards without one
  // are estimated inside the schedule the same way closeDays estimates them.
  const setCloseDays = useMemo(() => {
    const out = {};
    for (const [card, c] of closeDays) if (c.source === 'set') out[card] = c.day;
    return out;
  }, [closeDays]);

  const schedule = useMemo(
    () => buildCardSchedule({ cards: creditCards, transactions: cardTransactions, closeDays: setCloseDays }),
    [creditCards, cardTransactions, setCloseDays],
  );

  /* Expected vs actual for each card's most recent payment.
     "Expected" is what the reminder email said, when we recorded one for that
     card and date; otherwise it's reconstructed from the ledger and labelled
     as such, because a re-derivation can't see the charges that arrived after
     the email went out — which is usually the very reason the two differ. */
  const comparisons = useMemo(() => {
    const byCard = new Map();
    for (const t of cardTransactions) {
      const acct = (t.account || '').trim();
      if (!acct) continue;
      if (!byCard.has(acct)) byCard.set(acct, []);
      byCard.get(acct).push(t);
    }
    const out = new Map();
    for (const card of creditCards) {
      const txs = byCard.get(card.name) || [];
      // Match a recorded reminder to this card's last payment by date: the
      // email goes out the day before, so the record is keyed to the payment's
      // own day.
      const payDates = txs
        .filter(t => /credit card payments?/i.test(t.category || '') && Number(t.amount) > 0)
        .map(t => String(t.date).slice(0, 10))
        .sort();
      const lastKey = payDates[payDates.length - 1] || null;
      const recorded = lastKey
        ? (paymentReminders || []).find(r => r.card === card.name && r.dateKey === lastKey) || null
        : null;
      out.set(card.name, comparePaymentForCard({ transactions: txs, recorded, closeDay: closeDays.get(card.name)?.day }));
    }
    return out;
  }, [cardTransactions, creditCards, paymentReminders, closeDays]);

  /* One downloader for both tables: the schedule row and every history row are
     the same question asked of a different payment. */
  const downloadFigure = useCallback((cardName, kind, side) => {
    if (!side) return;
    const label = displayName(cardName) || cardName;
    const meta = kind === 'expected'
      ? {
        'Figure source': side.source === 'emailed' ? 'As sent in the reminder email' : 'Reconstructed from the ledger',
        'Email sent': side.sentAt ? new Date(side.sentAt).toLocaleString('en-US') : '',
        'Window start': side.windowStart ? fmtDateFull(side.windowStart) : '',
        'Window end': side.windowEnd ? fmtDateFull(side.windowEnd) : '',
      }
      : {
        'Payment date': fmtDateFull(side.date),
        'Reconciled': side.basis === 'closeDay'
          ? (side.matched
            ? "Yes — the statement's charges sum to the payment"
            : side.near
              ? `Nearly — the statement's charges are ${fmtCents(Math.abs(side.drift))} ${side.drift > 0 ? 'under' : 'over'} the payment (interest or fees not in the sheet)`
              : `No — the statement's charges total ${fmtCents(side.total)}; the payment wasn't the statement balance`)
          : side.matched
            ? (side.anchored
              ? 'Yes — these charges sum to the payment'
              : 'Yes — these charges sum to the payment, but the window does not follow on from the previous statement')
            : 'No — no run of charges sums to this payment',
        'Statement opened': side.openDate ? fmtDateFull(side.openDate) : '',
        'Statement closed': side.closeDate ? fmtDateFull(side.closeDate) : '',
        'Charges skipped before the window': (side.skipped || []).length || '',
      };
    const sheets = buildChargeSheets({ cardName: label, kind, figure: side.amount, charges: side.charges, meta });
    const slug = String(label).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'card';
    const stamp = side.date ? `-${fmtDateKey(side.date)}` : '';
    downloadXlsx(sheets, `${slug}-${kind}${stamp}-charges.xlsx`);
  }, [displayName]);

  const downloadCharges = useCallback((cardName, kind) => {
    const cmp = comparisons.get(cardName);
    if (!cmp) return;
    const side = kind === 'expected' ? cmp.expected : cmp.actual;
    // The schedule's Expected has no payment date of its own; stamp the file
    // with the payment it relates to so two downloads can't collide.
    downloadFigure(cardName, kind, side && kind === 'expected' && cmp.actual
      ? { ...side, date: cmp.actual.date }
      : side);
  }, [comparisons, downloadFigure]);

  /* Every payment on every card, newest first — the schedule row's question
     asked of the whole history. */
  const paymentHistory = useMemo(() => {
    const byCard = new Map();
    for (const t of cardTransactions) {
      const acct = (t.account || '').trim();
      if (!acct) continue;
      if (!byCard.has(acct)) byCard.set(acct, []);
      byCard.get(acct).push(t);
    }
    const rows = [];
    for (const card of creditCards) {
      const recorded = (paymentReminders || []).filter(r => r.card === card.name);
      const close = closeDays.get(card.name);
      for (const row of buildPaymentHistory({ transactions: byCard.get(card.name) || [], recorded, closeDay: close?.day })) {
        rows.push({ ...row, card: card.name, color: card.color || null, close });
      }
    }
    rows.sort((a, b) => b.date - a.date);
    return rows;
  }, [cardTransactions, creditCards, paymentReminders, closeDays]);

  /* Per payment: which charges the estimate got wrong, and why. */
  const historyAudits = useMemo(() => {
    const out = new Map();
    for (const h of paymentHistory) out.set(`${h.card}-${h.dateKey}`, auditPrediction(h));
    return out;
  }, [paymentHistory]);

  const toggleHistoryAudit = useCallback((key) => {
    setHistoryAuditOpen(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }, []);

  // ── Statement audits ──────────────────────────────────────────────────────
  // Everything on an account other than the given card, for spotting a charge
  // the tracker filed on the wrong one. Card accounts carry their canonical
  // name so the reason reads the way the table does.
  const otherAccountTxns = useMemo(() => {
    const onCards = new Set(cardTransactions.map(t => t.transactionId).filter(Boolean));
    const rest = (transactions || []).filter(t => !(t.transactionId && onCards.has(t.transactionId)));
    return card => [...cardTransactions.filter(t => t.account !== card), ...rest];
  }, [transactions, cardTransactions]);

  const statementResults = useMemo(() => {
    const out = new Map();
    for (const [card, entry] of Object.entries(statements)) {
      if (!entry.parsed) continue;
      const start = parseDate(entry.from);
      const end = parseDate(entry.to);
      if (!start || !end || start > end) continue;
      const period = { start, end };
      const mine = cardTransactions.filter(t => t.account === card);
      const audit = auditStatement({ statementLines: entry.parsed.lines, transactions: mine, period });
      const { findings } = explainAudit({ audit, period, cardTransactions: mine, otherTransactions: otherAccountTxns(card) });
      const owner = accountForLast4(entry.parsed.last4, creditCards.map(c => c.name), accountNumbers || {});
      // The payment that settled this statement, once it has posted: the one
      // whose statement closes within a few days of the dropped one's.
      const paid = paymentHistory.find(r => r.card === card && r.actual.closeDate
        && Math.abs(r.actual.closeDate - end) <= 3 * 86400000);
      out.set(card, {
        audit, findings, period,
        check: checkAgainstSummary(entry.parsed.lines, entry.parsed.summary),
        wrongCard: owner && owner !== card ? displayName(owner) : null,
        payment: paid ? { date: paid.date, actual: paid.actual.amount, expected: paid.expected ? paid.expected.amount : null } : null,
      });
    }
    return out;
  }, [statements, cardTransactions, otherAccountTxns, creditCards, accountNumbers, displayName, paymentHistory]);

  const patchStatement = useCallback((card, patch) => {
    setStatements(prev => ({ ...prev, [card]: { ...(prev[card] || {}), ...patch } }));
  }, []);

  const dropStatement = useCallback(async (card, file) => {
    patchStatement(card, { fileName: file.name, busy: true, error: '', parsed: null });
    try {
      const parsed = await readStatementFile(file);
      if (!parsed.lines.length) {
        patchStatement(card, { busy: false, error: parsed.warnings[0] || 'No transactions could be read from this file.' });
        return;
      }
      const period = parsed.period || periodForStatement(parsed.lines, closeDays.get(card)?.day);
      patchStatement(card, { busy: false, parsed, from: isoDay(period.start), to: isoDay(period.end) });
      setAuditOpen(prev => new Set(prev).add(card));
    } catch (err) {
      patchStatement(card, { busy: false, error: err.message });
    }
  }, [patchStatement, closeDays]);

  const clearStatement = useCallback((card) => {
    setStatements(prev => { const next = { ...prev }; delete next[card]; return next; });
    setAuditOpen(prev => { const next = new Set(prev); next.delete(card); return next; });
  }, []);

  const toggleAudit = useCallback((card) => {
    setAuditOpen(prev => {
      const next = new Set(prev);
      if (next.has(card)) next.delete(card); else next.add(card);
      return next;
    });
  }, []);

  // ── Look-back view data ─────  // ── Look-back view data ───────────────────────────────────────────────────
  // The retrospective mirror of the Schedule's "charges since last payment":
  // for each card, every past credit-card payment and the charges it covered.
  // A payment is treated as covering the charges between the prior payment and
  // itself — (prevPayment, thisPayment] — so charges before the very first
  // payment fold into that first cycle. Charges after the most recent payment
  // are not shown here (they're the upcoming charges on the Schedule tab).
  const lookback = useMemo(() => {
    const base = computeCardLookback({
      transactions: cardTransactions,
      cardNames: creditCards.map(c => c.name),
    });
    const colorByName = new Map(creditCards.map(c => [c.name, c.color]));
    return base.map(entry => ({
      card: entry.card,
      color: colorByName.get(entry.card) || null,
      paymentCount: entry.payments.length,
      totalPaid: entry.payments.reduce((s, p) => s + p.amount, 0),
      cycles: entry.cycles.map(cyc => ({ ...cyc, key: `${entry.card}|${cyc.date.getTime()}` })),
    }));
  }, [cardTransactions, creditCards]);

  function toggleLookback(key) {
    setExpandedLookback(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  // BoA Checking ending in 1118 — surfaced on the schedule view so the user
  // can compare upcoming card payments against available cash. Matched by
  // the last-4 digits in the asset's name so a rename or institution-format
  // change in Tiller doesn't break the lookup.
  const payingAccount = useMemo(() => {
    const assets = balances?.assets;
    if (!Array.isArray(assets)) return null;
    return assets.find(a => /1118\b/.test(a.name || '')) || null;
  }, [balances]);

  // Total estimated outflow across all projected next payments — what the
  // user needs to cover from their checking account this cycle.
  const upcomingTotal = useMemo(() => {
    let sum = 0;
    let count = 0;
    for (const s of schedule) {
      if (!s.nextPaymentDate || !s.estimatedNextAmount) continue;
      sum += s.estimatedNextAmount;
      count += 1;
    }
    return { sum, count };
  }, [schedule]);

  // Sort schedule rows by next-payment-date asc (no-payment-history rows last).
  const sortedSchedule = useMemo(() => {
    return [...schedule].sort((a, b) => {
      if (!a.nextPaymentDate && !b.nextPaymentDate) return 0;
      if (!a.nextPaymentDate) return 1;
      if (!b.nextPaymentDate) return -1;
      return a.nextPaymentDate - b.nextPaymentDate;
    });
  }, [schedule]);

  // 60-day timeline: payment dots + week markers
  const timeline = useMemo(() => {
    const days = 60;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const endMs = today.getTime() + days * 86400000;
    const dots = [];
    for (const s of schedule) {
      if (!s.nextPaymentDate) continue;
      const ms = s.nextPaymentDate.getTime();
      if (ms < today.getTime() || ms > endMs) continue;
      const pct = ((ms - today.getTime()) / (days * 86400000)) * 100;
      dots.push({
        card: s.card,
        color: s.color,
        date: s.nextPaymentDate,
        amount: s.estimatedNextAmount,
        pct,
      });
    }
    // Stagger dots vertically when two are within ~5% of each other.
    dots.sort((a, b) => a.pct - b.pct);
    let lastPct = -100;
    let row = 0;
    for (const d of dots) {
      if (d.pct - lastPct < 5) row = (row + 1) % 3;
      else row = 0;
      d.row = row;
      lastPct = d.pct;
    }
    const weekMarks = [];
    for (let d = 0; d <= days; d += 7) {
      const t = new Date(today.getTime() + d * 86400000);
      weekMarks.push({
        label: t.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
        pct: (d / days) * 100,
      });
    }
    return { dots, weekMarks };
  }, [schedule]);

  // Regular paychecks, found in the ledger; the ones still to come are priced
  // from the Commissions tab's pay schedule, as on Overshot.
  const paychecks = useMemo(
    () => (transactions?.length ? detectPaychecks({ transactions, incomeCategories, today: new Date() }) : []),
    [transactions, incomeCategories],
  );
  const { commissions } = useCommissions();
  const pay = useMemo(
    () => (transactions?.length ? expectedIncomeSchedule({ transactions, incomeCategories, commissions, today: new Date(), months: 24 }) : null),
    [transactions, incomeCategories, commissions],
  );

  // Two-month calendar window. `calendarOffset` shifts the window in months so
  // the user can cycle back through history (or forward); offset 0 is the
  // default current + next month. Past cells show actual payments pulled from
  // history (solid chips); the projected next payment shows as a dashed chip.
  // Rent paid less rent received, by month (lib/rentCalendar).
  const rent = useMemo(
    () => (transactions?.length ? detectRent({ transactions, today: new Date() }) : null),
    [transactions],
  );

  // The calendar's months, built from `offset` months ahead of this one. The
  // summary above the tables reads the same build, so the two always agree.
  const buildCalendar = useCallback((offset, includeRent, count = 2) => {
    const now = new Date();
    const todayMid = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const sameDay = (a, b) =>
      a.getFullYear() === b.getFullYear() &&
      a.getMonth() === b.getMonth() &&
      a.getDate() === b.getDate();
    const cellKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

    const months = [];
    const cellIndex = new Map(); // cellKey -> in-month cell, for fast slotting
    for (let m = 0; m < count; m++) {
      const monthDate = new Date(now.getFullYear(), now.getMonth() + offset + m, 1);
      const year = monthDate.getFullYear();
      const monthIdx = monthDate.getMonth();
      const firstDow = monthDate.getDay();
      const daysInMonth = new Date(year, monthIdx + 1, 0).getDate();

      const cells = [];
      for (let i = 0; i < 42; i++) {
        const dayOffset = i - firstDow + 1; // 1..daysInMonth for in-month
        const cellDate = new Date(year, monthIdx, dayOffset);
        const inMonth = dayOffset >= 1 && dayOffset <= daysInMonth;
        const cell = {
          date: cellDate,
          dayNum: cellDate.getDate(),
          inMonth,
          isToday: sameDay(cellDate, now),
          payments: [],
          paychecks: [],
          rent: [],
        };
        cells.push(cell);
        if (inMonth) cellIndex.set(cellKey(cellDate), cell);
      }
      // Drop the trailing week if every cell in it is out-of-month (keeps the grid tighter).
      while (cells.length > 35 && cells.slice(-7).every(c => !c.inMonth)) {
        cells.length -= 7;
      }

      months.push({
        label: monthDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
        cells,
      });
    }

    const windowEnd = months[months.length - 1].cells.filter(c => c.inMonth).pop().date;
    for (const s of schedule) {
      // Actual historical payments (on or before today).
      for (const p of s.payments || []) {
        if (!p.date || p.date.getTime() > todayMid.getTime()) continue;
        const cell = cellIndex.get(cellKey(p.date));
        if (cell) cell.payments.push({
          card: s.card, color: s.color, amount: p.amount, actual: true, confidence: ACTUAL,
          breakdown: () => cardPaidBreakdown({ card: s.card, label: displayName(s.card), date: p.date, amount: p.amount, history: paymentHistory }),
        });
      }
      // Projected next payment (always after today).
      if (s.nextPaymentDate) {
        const cell = cellIndex.get(cellKey(s.nextPaymentDate));
        if (cell) cell.payments.push({
          card: s.card, color: s.color, amount: s.estimatedNextAmount, actual: false, confidence: s.nextConfidence,
          breakdown: () => cardNextBreakdown({ entry: s, label: displayName(s.card) }),
        });
      }
      // And the ones after it, through the end of the window, at the card's
      // typical bill — their statements haven't closed (or started) yet.
      for (const p of projectLaterPayments(s, windowEnd)) {
        const cell = cellIndex.get(cellKey(p.date));
        if (!cell) continue;
        // The first one's statement is open now: its charges so far plus the
        // rest at the recent pace. Past it, the card's usual bill.
        if (p.following) {
          cell.payments.push({
            card: s.card, color: s.color, amount: p.amount, actual: false, following: s.following, confidence: s.following.confidence,
            breakdown: () => cardFollowingBreakdown({ entry: s, label: displayName(s.card) }),
          });
        } else {
          cell.payments.push({
            card: s.card, color: s.color, amount: p.amount, actual: false, typical: true, confidence: s.typicalConfidence,
            breakdown: () => cardTypicalBreakdown({ entry: s, label: displayName(s.card), date: p.date, amount: p.amount }),
          });
        }
      }
    }

    if (includeRent && rent) {
      const windowStart = months[0].cells.find(c => c.inMonth).date;
      for (const r of projectRent(rent, windowStart, windowEnd, now)) {
        const cell = cellIndex.get(cellKey(r.date));
        if (cell) cell.rent.push({
          ...r,
          breakdown: () => rentBreakdown({ rent, ev: r, monthName: new Date(Number(r.key.slice(0, 4)), Number(r.key.slice(5)) - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) }),
        });
      }
    }

    // Paychecks: deposits already landed from each regular payer (solid), and
    // the ones expected from today to the end of the window (dashed).
    if (paychecks.length) {
      const keys = new Map(paychecks.map(p => [payerKey(p.rows[0].description), p.payer]));
      for (const t of transactions || []) {
        const amount = Number(t.amount);
        if (!(amount > 0) || !t.date) continue;
        const payer = keys.get(payerKey(t.description));
        if (!payer) continue;
        // The day it landed, even when "which month is this for?" moved it to
        // the 1st for reporting (a bare ISO date is read as a local day).
        const posted = postedDate(t);
        const date = posted && new Date(posted.getFullYear(), posted.getMonth(), posted.getDate());
        if (!date || date.getTime() > now.getTime()) continue;
        const cell = cellIndex.get(cellKey(date));
        if (cell) cell.paychecks.push({ payer, amount, actual: true, txn: t, breakdown: () => paycheckPaidBreakdown({ payer, date, txns: [t] }) });
      }
      // Projected from the start of this month, so a payday that's gone by
      // without its deposit showing up still shows — as overdue, not as nothing.
      // A month whose deposit already landed (on any day) isn't projected.
      const due = priceFromSchedule({
        projected: projectPaychecks(paychecks, new Date(now.getFullYear(), now.getMonth(), 1), windowEnd),
        paychecks, pay, commissions, today: now,
      });
      for (const p of due) {
        const cell = cellIndex.get(cellKey(p.date));
        // Already landed today? Then the solid chip is enough.
        if (!cell || cell.paychecks.some(x => x.actual && x.payer === p.payer)) continue;
        const overdue = p.date.getTime() < todayMid.getTime();
        const detail = (overdue ? 'Not in your transactions yet.\n' : '') + (p.scheduled ? scheduledDetail(p.scheduled) : paycheckDetail(p.slot));
        cell.paychecks.push({
          payer: p.payer, amount: p.amount, actual: false, detail,
          breakdown: () => (p.scheduled
            ? paycheckScheduledBreakdown({ payer: p.payer, date: p.date, scheduled: p.scheduled, detail: detail.replace('\n', ' ') })
            : paycheckProjectedBreakdown({ payer: p.payer, date: p.date, amount: p.amount, slot: p.slot, detail: detail.replace('\n', ' ') })),
        });
      }
    }
    return months;
  }, [schedule, paychecks, pay, commissions, transactions, rent, paymentHistory, displayName]);
  const calendarMonths = useMemo(() => buildCalendar(calendarOffset, showRent), [buildCalendar, calendarOffset, showRent]);
  // Paychecks that didn't arrive on their payday: the months on screen, and
  // always this month and last.
  const paydayAlerts = useMemo(() => {
    if (!pay) return [];
    const now = new Date();
    const shown = calendarMonths[0].cells.find(c => c.inMonth).date;
    const recent = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    return paydayWarnings({ paychecks: pay.paychecks, base: pay.base, since: shown < recent ? shown : recent, today: now });
  }, [pay, calendarMonths]);
  const alertByTxn = useMemo(() => new Map(paydayAlerts.filter(w => w.t).map(w => [w.t, w])), [paydayAlerts]);
  // Last month, this one and next (rent always in): money in against card
  // bills and rent. The shorter spans start at this month; the arrows shift
  // whichever is showing, from the first month with data to a year ahead.
  const [summarySpan, setSummarySpan] = useState(3);
  const [summaryOffset, setSummaryOffset] = useState(0);
  const summaryMin = useMemo(() => {
    const now = new Date();
    let min = -1;
    for (const t of transactions || []) {
      const d = t.date && postedDate(t);
      if (d && !isNaN(d)) min = Math.min(min, (d.getFullYear() - now.getFullYear()) * 12 + d.getMonth() - now.getMonth());
    }
    return min;
  }, [transactions]);
  const summaryHome = summarySpan === 3 ? -1 : 0;
  const summaryStart = Math.max(summaryMin, Math.min(SUMMARY_MONTHS_AHEAD - summarySpan + 1, summaryHome + summaryOffset));
  const summaryMonths = useMemo(() => buildCalendar(summaryStart, true, summarySpan), [buildCalendar, summaryStart, summarySpan]);
  const summaryNav = {
    atHome: summaryStart === summaryHome,
    canBack: summaryStart > summaryMin,
    canForward: summaryStart + summarySpan - 1 < SUMMARY_MONTHS_AHEAD,
    step: n => setSummaryOffset(summaryStart + n - summaryHome),
    home: () => setSummaryOffset(0),
  };
  // The two detail tables start closed.
  const [showScheduleTable, setShowScheduleTable] = useState(false);
  const [showHistoryTable, setShowHistoryTable] = useState(false);

  // The chip whose line items are open, as its breakdown.
  const [openBreakdown, setOpenBreakdown] = useState(null);
  const chipProps = (item) => ({
    role: 'button',
    tabIndex: 0,
    onClick: () => setOpenBreakdown(item.breakdown()),
    onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpenBreakdown(item.breakdown()); } },
  });

  // Color legend for the calendar — every card with payment activity, so it
  // stays stable as the user navigates the month window.
  const calendarLegend = useMemo(
    () => schedule.filter(s => s.color && (s.payments.length > 0 || s.nextPaymentDate)),
    [schedule],
  );

  function toggleExpand(cardName) {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(cardName)) next.delete(cardName);
      else next.add(cardName);
      return next;
    });
  }

  // Total spend across all cards
  const totalCardSpend = useMemo(() => {
    return spendByCard.reduce((sum, c) => sum + c.total, 0);
  }, [spendByCard]);

  // Loading state
  if (loading) {
    return (
      <div className={styles.page} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60vh' }}>
        <div style={{ textAlign: 'center' }}>
          <span className="material-symbols-outlined" style={{ fontSize: 48, animation: 'spin 1s linear infinite', display: 'block', marginBottom: 16, color: 'var(--color-text-tertiary)' }}>progress_activity</span>
          <div style={{ color: 'var(--color-text-secondary)', fontFamily: 'var(--font-body)', fontSize: 14 }}>Loading your card data...</div>
        </div>
      </div>
    );
  }

  // Chart data: spending by card
  const yieldData = spendByCard.map((d, i) => {
    const card = creditCards.find(c => c.name === d.name);
    const label = displayName(d.name);
    return {
      key: d.name,
      card: label.length > 18 ? label.slice(0, 16) + '...' : label,
      amount: d.total,
      color: card?.color || CARD_COLORS[i % CARD_COLORS.length],
    };
  });
  const maxSpend = Math.max(...yieldData.map(d => d.amount), 1);

  return (
    <div className={styles.page}>
      {/* Header + sub-tabs */}
      <div>
        <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div>
            <div style={{ fontFamily: 'var(--font-headline)', fontSize: 24, fontWeight: 700, marginBottom: 4 }}>Cards</div>
            <div style={{ fontSize: 13, color: 'var(--color-text-tertiary)' }}>
              {view === 'optimizer'
                ? 'Spending breakdown, portfolio matrix, and reward optimization'
                : view === 'lookback'
                ? 'Past credit card payments and the charges each one covered'
                : view === 'hsa'
                ? 'HSA contributions and spending, pasted from your HSA provider'
                : 'Projected payment dates and the charges feeding each one'}
            </div>
          </div>
          <div style={{ display: 'inline-flex', gap: 2, background: 'var(--color-surface-alt)', padding: 2, borderRadius: 10 }}>
            {[{ key: 'optimizer', label: 'Optimizer' }, { key: 'schedule', label: 'Schedule' }, { key: 'lookback', label: 'Look Back' }, { key: 'hsa', label: 'HSA' }].map(t => (
              <button
                key={t.key}
                onClick={() => setView(t.key)}
                style={{
                  padding: '6px 14px',
                  border: 'none',
                  background: view === t.key ? 'var(--color-surface)' : 'transparent',
                  boxShadow: view === t.key ? 'var(--shadow-xs)' : 'none',
                  borderRadius: 8,
                  cursor: 'pointer',
                  fontSize: 12,
                  fontWeight: 600,
                  color: view === t.key ? 'var(--color-text-primary)' : 'var(--color-text-secondary)',
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {view === 'hsa' && <HsaTracker hsa={hsa} />}

      {view === 'optimizer' && (<>
      {/* Optimization Alert Hero */}
      <div className={styles.hero}>
        <div className={styles.heroIcon}>
          <span className="material-symbols-outlined">auto_awesome</span>
        </div>
        <div className={styles.heroContent}>
          <div className={styles.heroLabel}>Optimization Alert</div>
          <div className={styles.heroTitle}>
            {optimization
              ? `Consolidate "${optimization.category}" spending to ${displayName(optimization.bestCard)} for maximum rewards`
              : 'Connect credit card accounts to see optimization tips'}
          </div>
          <div className={styles.heroSubtitle}>
            {optimization
              ? `Your top category is ${optimization.category} with ${fmt(optimization.monthlySpend)} in total card spend`
              : 'No credit card transaction data available yet'}
          </div>
        </div>
        <button className={styles.heroAction}>View Analysis</button>
      </div>

      {/* Reward Yield Chart — Spending by Card */}
      <div className={styles.chartCard}>
        <div className={styles.chartHeader}>
          <div>
            <div className={styles.chartTitle}>Spending by Card</div>
            <div className={styles.chartSubtitle}>Total spend across all credit card accounts</div>
          </div>
        </div>
        <div className={styles.barChart}>
          {yieldData.length > 0 ? yieldData.map((d) => (
            <div key={d.key} className={styles.barGroup}>
              <div className={styles.barValue}>{fmt(d.amount)}</div>
              <div
                className={styles.bar}
                style={{
                  height: `${(d.amount / maxSpend) * 100}%`,
                  background: d.color,
                }}
              />
              <div className={styles.barLabel}>{d.card}</div>
            </div>
          )) : (
            <div style={{ width: '100%', textAlign: 'center', color: 'var(--color-text-tertiary)', fontSize: 13, paddingBottom: 16 }}>
              No credit card transactions found
            </div>
          )}
        </div>
      </div>

      {/* Active Portfolio Matrix — from liabilities */}
      <div className={styles.matrixCard}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 8 }}>
          <div className={styles.matrixTitle} style={{ marginBottom: 0 }}>Card Portfolio</div>
          {hiddenCardCount > 0 && (
            <button
              type="button"
              onClick={() => setShowHidden(v => !v)}
              style={{
                background: 'transparent',
                border: 'none',
                color: 'var(--color-text-tertiary)',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
                padding: '4px 8px',
                borderRadius: 6,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
              }}
              title={showHidden ? 'Hide inactive cards from view' : 'Show inactive cards'}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
                {showHidden ? 'visibility_off' : 'visibility'}
              </span>
              {hiddenCardCount} hidden — {showHidden ? 'hide' : 'show'}
            </button>
          )}
        </div>
        <table className={styles.matrixTable}>
          <thead>
            <tr>
              <th>Card</th>
              <th>Balance</th>
              <th>Top Categories</th>
              <th>Last Updated</th>
            </tr>
          </thead>
          <tbody>
            {creditCards.length > 0 ? creditCards.map((c, i) => {
              const cats = categoryPerCard[c.name] || {};
              const topCats = Object.entries(cats)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 3);
              return (
                <tr key={i} style={c.hidden ? { opacity: 0.55 } : undefined}>
                  <td>
                    <div className={styles.cardIdent}>
                      <div className={styles.cardStripe} style={{ background: c.color }} />
                      <div className={styles.cardNameWrap}>
                        {renamingCard === c.name ? (
                          <div className={styles.cardRenameRow}>
                            <input
                              className={styles.cardRenameInput}
                              value={renameValue}
                              onChange={e => setRenameValue(e.target.value)}
                              onKeyDown={e => { if (e.key === 'Enter') saveRename(); if (e.key === 'Escape') cancelRename(); }}
                              autoFocus
                            />
                            <button className={styles.cardRenameSave} onClick={saveRename} title="Save">
                              <span className="material-symbols-outlined" style={{ fontSize: 16 }}>check</span>
                            </button>
                            <button className={styles.cardRenameCancel} onClick={cancelRename} title="Cancel">
                              <span className="material-symbols-outlined" style={{ fontSize: 16 }}>close</span>
                            </button>
                          </div>
                        ) : (
                          <div className={styles.cardNameRow}>
                            <span className={styles.cardName} title={cardNumberTitle(c.name)}>{displayName(c.name)}</span>
                            <button className={styles.cardRenameBtn} onClick={() => startRename(c.name)} title="Rename card">
                              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>edit</span>
                            </button>
                            <button
                              className={styles.cardRenameBtn}
                              onClick={() => toggleHideCard(c.name)}
                              title={c.hidden ? 'Show this card' : 'Hide this inactive card'}
                            >
                              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>
                                {c.hidden ? 'visibility' : 'visibility_off'}
                              </span>
                            </button>
                          </div>
                        )}
                        {accountNicknames && accountNicknames[c.name] && (
                          <div className={styles.cardOriginalName}>{c.name}</div>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className={styles.cardFee}>{fmt(c.balance)}</td>
                  <td>
                    <div className={styles.accelerators}>
                      {topCats.length > 0 ? topCats.map(([cat, amt], j) => (
                        <span key={j} className={styles.accelBadge}>{cat} {fmt(amt)}</span>
                      )) : (
                        <span className={styles.accelBadge}>No spend</span>
                      )}
                    </div>
                  </td>
                  <td>
                    <span className={styles.statusBadge + ' ' + styles.statusActive}>
                      {c.updated || 'N/A'}
                    </span>
                  </td>
                </tr>
              );
            }) : (
              <tr>
                <td colSpan={4} style={{ textAlign: 'center', color: 'var(--color-text-tertiary)' }}>
                  No credit card accounts found in liabilities
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Card Utilization + Category Breakdown */}
      <div className={styles.perfGrid}>
        <div className={styles.perfCard}>
          <div className={styles.perfTitle}>Card Utilization</div>
          {creditCards.length > 0 ? creditCards.map((c, i) => {
            const spend = spendByCard.find(s => s.name === c.name)?.total || 0;
            const maxBal = Math.max(...creditCards.map(cc => Math.abs(cc.balance)), 1);
            const pct = Math.min(100, (Math.abs(c.balance) / maxBal) * 100);
            return (
              <div key={i} className={styles.perfItem}>
                <div className={styles.perfHeader}>
                  <span className={styles.perfLabel} title={cardNumberTitle(c.name)}>{displayName(c.name)}</span>
                  <span className={styles.perfValue}>{fmt(c.balance)}</span>
                </div>
                <div className={styles.perfBar}>
                  <div
                    className={styles.perfFill}
                    style={{ width: `${pct}%`, background: c.color }}
                  />
                </div>
              </div>
            );
          }) : (
            <div style={{ color: 'var(--color-text-tertiary)', fontSize: 13 }}>No card data available</div>
          )}
        </div>

        <div className={styles.perfCard}>
          <div className={styles.perfTitle}>Top Spending Categories</div>
          {spendByCategory.length > 0 ? spendByCategory.slice(0, 6).map((cat, i) => {
            const maxCat = spendByCategory[0].total || 1;
            const pct = (cat.total / maxCat) * 100;
            return (
              <div key={i} className={styles.perfItem}>
                <div className={styles.perfHeader}>
                  <span className={styles.perfLabel}>{cat.name}</span>
                  <span className={styles.perfValue}>{fmt(cat.total)}</span>
                </div>
                <div className={styles.perfBar}>
                  <div
                    className={styles.perfFill}
                    style={{ width: `${pct}%`, background: CARD_COLORS[i % CARD_COLORS.length] }}
                  />
                </div>
              </div>
            );
          }) : (
            <div style={{ color: 'var(--color-text-tertiary)', fontSize: 13 }}>No category data available</div>
          )}
        </div>
      </div>

      {/* Category Spending per Card */}
      <div className={styles.bottomRow}>
        {creditCards.slice(0, 2).map((card, idx) => {
          const cats = categoryPerCard[card.name] || {};
          const sorted = Object.entries(cats)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5);
          const maxAmt = sorted.length > 0 ? sorted[0][1] : 1;
          return (
            <div key={idx} className={styles.infoCard}>
              <div className={styles.infoHeader}>
                <div className={styles.infoIcon} style={{ background: `${card.color}14`, color: card.color }}>
                  <span className="material-symbols-outlined">credit_card</span>
                </div>
                <div className={styles.infoTitle} title={cardNumberTitle(card.name)}>{displayName(card.name)}</div>
              </div>
              {sorted.length > 0 ? sorted.map(([cat, amt], j) => (
                <div key={j} className={styles.perfItem}>
                  <div className={styles.perfHeader}>
                    <span className={styles.perfLabel}>{cat}</span>
                    <span className={styles.perfValue}>{fmt(amt)}</span>
                  </div>
                  <div className={styles.perfBar}>
                    <div
                      className={styles.perfFill}
                      style={{ width: `${(amt / maxAmt) * 100}%`, background: card.color }}
                    />
                  </div>
                </div>
              )) : (
                <div className={styles.infoRow}>
                  <span className={styles.infoLabel}>No transactions found</span>
                </div>
              )}
            </div>
          );
        })}
        {creditCards.length > 2 && creditCards.slice(2).map((card, idx) => {
          const cats = categoryPerCard[card.name] || {};
          const sorted = Object.entries(cats)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5);
          const maxAmt = sorted.length > 0 ? sorted[0][1] : 1;
          return (
            <div key={idx + 2} className={styles.infoCard}>
              <div className={styles.infoHeader}>
                <div className={styles.infoIcon} style={{ background: `${card.color}14`, color: card.color }}>
                  <span className="material-symbols-outlined">credit_card</span>
                </div>
                <div className={styles.infoTitle} title={cardNumberTitle(card.name)}>{displayName(card.name)}</div>
              </div>
              {sorted.length > 0 ? sorted.map(([cat, amt], j) => (
                <div key={j} className={styles.perfItem}>
                  <div className={styles.perfHeader}>
                    <span className={styles.perfLabel}>{cat}</span>
                    <span className={styles.perfValue}>{fmt(amt)}</span>
                  </div>
                  <div className={styles.perfBar}>
                    <div
                      className={styles.perfFill}
                      style={{ width: `${(amt / maxAmt) * 100}%`, background: card.color }}
                    />
                  </div>
                </div>
              )) : (
                <div className={styles.infoRow}>
                  <span className={styles.infoLabel}>No transactions found</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
      </>)}

      {view === 'schedule' && (<>
      {/* Paying account: BoA Checking ••1118 vs. projected card outflow */}
      {payingAccount && (
        <div className={styles.matrixCard} style={{ display: 'flex', alignItems: 'center', gap: 20, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <div
              className={styles.infoIcon}
              style={{ background: 'rgba(0, 150, 104, 0.12)', color: '#009668', flexShrink: 0 }}
            >
              <span className="material-symbols-outlined">account_balance</span>
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 2 }}>
                Paying from
              </div>
              <div
                style={{ fontFamily: 'var(--font-headline)', fontSize: 16, fontWeight: 600, color: 'var(--color-text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                title={cardNumberTitle(payingAccount.name)}
              >
                {displayName(payingAccount.name)}
              </div>
              {payingAccount.updated && (
                <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)', marginTop: 2 }}>
                  Updated {payingAccount.updated}
                </div>
              )}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'baseline', gap: 24, marginLeft: 'auto', flexWrap: 'wrap' }}>
            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.4 }}>
                Balance
              </div>
              <div style={{ fontFamily: 'var(--font-headline)', fontSize: 22, fontWeight: 700, color: 'var(--color-text-primary)' }}>
                {fmt(payingAccount.balance)}
              </div>
            </div>
            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.4 }}>
                Projected outflow ({upcomingTotal.count})
              </div>
              <div style={{ fontFamily: 'var(--font-headline)', fontSize: 22, fontWeight: 700, color: 'var(--color-text-primary)' }}>
                {fmt(upcomingTotal.sum)}
              </div>
            </div>
            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.4 }}>
                After payments
              </div>
              <div
                style={{
                  fontFamily: 'var(--font-headline)',
                  fontSize: 22,
                  fontWeight: 700,
                  color: (payingAccount.balance - upcomingTotal.sum) < 0 ? '#ba1a1a' : 'var(--color-text-primary)',
                }}
              >
                {fmt(payingAccount.balance - upcomingTotal.sum)}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Upcoming payments — Calendar or Timeline */}
      <div className={styles.chartCard}>
        <div className={styles.chartHeader}>
          <div>
            <div className={styles.chartTitle}>
              {scheduleView === 'calendar' ? 'Payment Calendar' : 'Upcoming Payments — Next 60 Days'}
            </div>
            <div className={styles.chartSubtitle}>
              {scheduleView === 'calendar'
                ? 'Solid = actual · Dashed = projected from each card’s cadence and your usual paydays · +$ chips = paychecks'
                : 'Projected from each card’s historical payment cadence'}
            </div>
          </div>
          <div style={{ display: 'inline-flex', gap: 2, background: 'var(--color-surface-alt)', padding: 2, borderRadius: 10 }}>
            {[{ key: 'calendar', label: 'Calendar' }, { key: 'timeline', label: 'Timeline' }].map(t => (
              <button
                key={t.key}
                onClick={() => setScheduleView(t.key)}
                style={{
                  padding: '5px 12px',
                  border: 'none',
                  background: scheduleView === t.key ? 'var(--color-surface)' : 'transparent',
                  boxShadow: scheduleView === t.key ? 'var(--shadow-xs)' : 'none',
                  borderRadius: 8,
                  cursor: 'pointer',
                  fontSize: 11.5,
                  fontWeight: 600,
                  color: scheduleView === t.key ? 'var(--color-text-primary)' : 'var(--color-text-secondary)',
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {paydayAlerts.length > 0 && (
          <div className={styles.paydayAlert} role="status" data-testid="payday-alert">
            <span className="material-symbols-outlined" aria-hidden="true">warning</span>
            <ul>
              {paydayAlerts.map((w, i) => <li key={i}>{describePayday(w, fmt)}</li>)}
            </ul>
          </div>
        )}

        {scheduleView === 'timeline' ? (
          <div className={styles.timeline}>
            {timeline.weekMarks.map((w, i) => (
              <div key={i} className={styles.weekMark} style={{ left: `${w.pct}%` }}>
                <div className={styles.weekTick} />
                <div className={styles.weekLabel}>{w.label}</div>
              </div>
            ))}
            {timeline.dots.length === 0 ? (
              <div className={styles.timelineEmpty}>
                No projected payments fall within the next 60 days.
              </div>
            ) : timeline.dots.map((d, i) => (
              <div
                key={i}
                className={styles.paymentDot}
                style={{ left: `${d.pct}%`, top: `${20 + (d.row || 0) * 28}px`, background: d.color }}
                title={`${displayName(d.card)} — ${fmt(d.amount)} on ${fmtDate(d.date)}`}
              >
                <div className={styles.paymentDotInfo}>
                  <div className={styles.paymentDotAmount}>{fmt(d.amount)}</div>
                  <div className={styles.paymentDotCard}>{displayName(d.card)}</div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <>
          <div className={styles.calendarNav}>
            <button
              type="button"
              className={styles.calendarNavBtn}
              onClick={() => setCalendarOffset(o => o - 1)}
              title="Earlier months"
            >
              <span className="material-symbols-outlined" style={{ fontSize: 20 }}>chevron_left</span>
            </button>
            <button
              type="button"
              className={styles.calendarNavToday}
              onClick={() => setCalendarOffset(0)}
              disabled={calendarOffset === 0}
            >
              Today
            </button>
            <button
              type="button"
              className={styles.calendarNavBtn}
              onClick={() => setCalendarOffset(o => o + 1)}
              title="Later months"
            >
              <span className="material-symbols-outlined" style={{ fontSize: 20 }}>chevron_right</span>
            </button>
          </div>
          {(calendarLegend.length > 0 || paychecks.length > 0 || rent) && (
            <div className={styles.calendarLegend}>
              {paychecks.length > 0 && (
                <div className={styles.legendItem}>
                  <ColorSwatch
                    color={paycheckColor}
                    label="Paycheck"
                    custom={!!calendarColors?.[PAYCHECK_COLOR_KEY]}
                    onChange={hex => setCalendarColor(PAYCHECK_COLOR_KEY, hex)}
                    onReset={() => setCalendarColor(PAYCHECK_COLOR_KEY, null)}
                  />
                  <span className={styles.legendLabel}>Paycheck</span>
                </div>
              )}
              {calendarLegend.map(s => (
                <div key={s.card} className={styles.legendItem}>
                  <ColorSwatch
                    color={s.color}
                    label={displayName(s.card)}
                    custom={!!calendarColors?.[s.card]}
                    onChange={hex => setCalendarColor(s.card, hex)}
                    onReset={() => setCalendarColor(s.card, null)}
                  />
                  <span className={styles.legendLabel} title={cardNumberTitle(s.card)}>{displayName(s.card)}</span>
                </div>
              ))}
              {rent && (
                <button
                  type="button"
                  className={`${styles.rentToggle} ${showRent ? styles.rentToggleOn : ''}`}
                  aria-pressed={showRent}
                  onClick={toggleRent}
                  data-testid="calendar-rent-toggle"
                  title={showRent ? 'Hide rent' : `Show rent: ${fmt(rent.paid)} paid${rent.received ? ` − ${fmt(rent.received)} received` : ''} = ${fmt(rent.paid - rent.received)} net a month`}
                >
                  <span className="material-symbols-outlined">{showRent ? 'check_box' : 'check_box_outline_blank'}</span>
                  Rent (net)
                </button>
              )}
              <span style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>Click a color to change it</span>
            </div>
          )}
          <div className={styles.calendarWrap} style={{ '--paycheck-color': paycheckColor }}>
            {calendarMonths.map((m, mi) => (
              <div key={mi} className={styles.calendarMonth}>
                <div className={styles.calendarMonthTitle}>{m.label}</div>
                <div className={styles.calendarDow}>
                  {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => (
                    <div key={d} className={styles.calendarDowCell}>{d}</div>
                  ))}
                </div>
                <div className={styles.calendarGrid}>
                  {m.cells.map((c, ci) => {
                    const classes = [styles.calendarDay];
                    if (!c.inMonth) classes.push(styles.calendarDayOut);
                    if (c.isToday) classes.push(styles.calendarDayToday);
                    return (
                      <div key={ci} className={classes.join(' ')}>
                        <div className={styles.calendarDayNum}>{c.dayNum}</div>
                        {c.inMonth && c.paychecks.map((p, pi) => (
                          <div
                            key={`pay${pi}`}
                            data-testid="calendar-paycheck"
                            {...chipProps(p)}
                            className={`${styles.calendarChip} ${styles.calendarChipPaycheck} ${p.actual ? '' : styles.calendarChipProjected} ${alertByTxn.has(p.txn) ? styles.calendarChipFlagged : ''}`}
                            title={`${alertByTxn.has(p.txn) ? `Warning: ${describePayday(alertByTxn.get(p.txn), fmt)}\n` : ''}${p.payer} paycheck — ${fmt(p.amount)} ${p.actual ? 'deposited' : 'expected'} on ${fmtDate(c.date)}${p.detail ? `\n${p.detail}` : ''}\nClick for the line items`}
                          >
                            +{fmt(p.amount)}
                          </div>
                        ))}
                        {c.inMonth && c.payments.map((p, pi) => (
                          <div
                            key={pi}
                            data-testid="calendar-card"
                            {...chipProps(p)}
                            className={p.actual ? styles.calendarChip : `${styles.calendarChip} ${styles.calendarChipProjected}`}
                            style={p.actual ? { background: p.color } : { color: p.color, borderColor: p.color }}
                            title={`${displayName(p.card)} — ${fmt(p.amount)} ${p.actual ? 'paid' : 'projected'} on ${fmtDate(c.date)}${p.typical ? '\nIts usual bill (median of the last 3 payments) — that statement hasn’t opened yet.' : ''}${p.following ? `\n${fmt(p.following.soFar)} charged so far + ~${fmt(p.following.rest)} for the ${p.following.daysLeft} days left on the statement` : ''}\nClick for the line items`}
                          >
                            {fmt(p.amount)}
                          </div>
                        ))}
                        {c.inMonth && c.rent.map((r, ri) => (
                          <div
                            key={`rent${ri}`}
                            data-testid="calendar-rent"
                            {...chipProps(r)}
                            className={r.actual ? styles.calendarChip : `${styles.calendarChip} ${styles.calendarChipProjected}`}
                            style={r.actual ? { background: RENT_COLOR } : { color: RENT_COLOR, borderColor: RENT_COLOR }}
                            title={`Rent for ${new Date(Number(r.key.slice(0, 4)), Number(r.key.slice(5)) - 1, 1).toLocaleDateString('en-US', { month: 'long' })} — ${r.actual ? 'paid' : 'due'} ${fmtDate(c.date)}\n${rentDetail(r, fmt)}\nClick for the line items`}
                          >
                            Rent {fmt(r.net)}
                          </div>
                        ))}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
          </>
        )}
      </div>

      {openBreakdown && (
        <CalendarBreakdownModal breakdown={openBreakdown} privacy={privacyMode} onClose={() => setOpenBreakdown(null)} />
      )}

      <CashSummary months={summaryMonths} nav={summaryNav} span={summarySpan} setSpan={setSummarySpan} displayName={displayName} hasRent={!!rent} />

      {/* Per-card schedule table */}
      <div className={styles.matrixCard}>
        <SectionToggle title="Card Payment Schedule" open={showScheduleTable} onToggle={() => setShowScheduleTable(v => !v)} testid="toggle-schedule-table" />
        {showScheduleTable && (
        <table className={styles.matrixTable}>
          <thead>
            <tr>
              <th>Card</th>
              <th>Last Payment</th>
              <th title="What the day-before reminder email said this payment would be. Click to download the charges behind it.">Expected</th>
              <th title="What actually left your account. Click to download the charges that add up to it.">Actual</th>
              <th title="Drop this card's statement (PDF or CSV) to see which charges were misallocated, and why">Statement</th>
              <th>Next (est.)</th>
              <th>In</th>
              <th>Charges</th>
              <th>Est. Next Payment</th>
              <th style={{ width: 32 }}></th>
            </tr>
          </thead>
          <tbody>
            {sortedSchedule.length === 0 ? (
              <tr>
                <td colSpan={10} style={{ textAlign: 'center', color: 'var(--color-text-tertiary)' }}>
                  No credit card accounts found in liabilities
                </td>
              </tr>
            ) : sortedSchedule.map((s) => {
              const isOpen = expanded.has(s.card);
              return (
                <Fragment key={s.card}>
                  <tr className={styles.scheduleRow} onClick={() => toggleExpand(s.card)}>
                    <td>
                      <div className={styles.cardIdent}>
                        <div className={styles.cardStripe} style={{ background: s.color }} />
                        <div className={styles.cardNameWrap}>
                          <div className={styles.cardName} title={cardNumberTitle(s.card)}>{displayName(s.card)}</div>
                          {s.recurrence && (
                            <div className={styles.cardRecurrence}>
                              <span className="material-symbols-outlined" style={{ fontSize: 12 }}>event_repeat</span>
                              {s.recurrence}
                            </div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td style={{ color: 'var(--color-text-secondary)' }}>
                      {s.lastPayment ? fmtDate(s.lastPayment.date) : '—'}
                    </td>
                    {(() => {
                      const cmp = comparisons.get(s.card);
                      const exp = cmp && cmp.expected;
                      const act = cmp && cmp.actual;
                      // The download is the point of the cell, so the number is
                      // the button rather than carrying one beside it.
                      const figureButton = (kind, amount, enabled, tip) => (
                        <button
                          type="button"
                          disabled={!enabled}
                          title={tip}
                          onClick={(e) => { e.stopPropagation(); downloadCharges(s.card, kind); }}
                          className={styles.figureBtn}
                        >
                          {fmt(amount)}
                          {enabled && (
                            <span className="material-symbols-outlined" style={{ fontSize: 13 }}>download</span>
                          )}
                        </button>
                      );
                      return (
                        <>
                          <td>
                            {exp ? (
                              <>
                                {figureButton('expected', exp.amount, (exp.charges || []).length > 0,
                                  exp.source === 'emailed'
                                    ? 'As sent in the reminder email — download the charges behind it'
                                    : 'Reconstructed from the ledger — download the charges behind it')}
                                <div className={styles.figureNote}>
                                  {exp.source === 'emailed' ? 'emailed' : 'reconstructed'}
                                </div>
                              </>
                            ) : '—'}
                          </td>
                          <td>
                            {act ? (
                              <>
                                {figureButton('actual', act.amount, (act.charges || []).length > 0, actualTip(act))}
                                {cmp.variance != null && Math.abs(cmp.variance) >= 1 && (
                                  <div
                                    className={styles.figureNote}
                                    style={{ color: cmp.variance > 0 ? '#ba1a1a' : '#16a34a', fontWeight: 700 }}
                                    title={`${fmt(Math.abs(cmp.variance))} ${cmp.variance > 0 ? 'more' : 'less'} than expected`}
                                  >
                                    {cmp.variance > 0 ? '+' : '−'}{fmt(Math.abs(cmp.variance))}
                                  </div>
                                )}
                                {actualNote(act) && (
                                  <div className={styles.figureNote} title={actualNote(act).title}>
                                    {actualNote(act).text}
                                  </div>
                                )}
                              </>
                            ) : '—'}
                          </td>
                        </>
                      );
                    })()}
                    <td>
                      <StatementCell
                        entry={statements[s.card]}
                        result={statementResults.get(s.card)}
                        open={auditOpen.has(s.card)}
                        onFile={(f) => dropStatement(s.card, f)}
                        onToggle={() => toggleAudit(s.card)}
                      />
                    </td>
                    <td>{s.nextPaymentDate ? fmtDate(s.nextPaymentDate) : '—'}</td>
                    <td style={{ color: 'var(--color-text-secondary)' }}>
                      {s.daysUntilNext != null ? `${s.daysUntilNext}d` : '—'}
                    </td>
                    <td
                      style={{ color: 'var(--color-text-secondary)' }}
                      title="Charges on the statement this payment settles — not everything since your last payment"
                    >
                      {s.nextPaymentCharges.length}
                    </td>
                    <td className={styles.cardFee}>
                      {fmt(s.estimatedNextAmount)}
                      {/* Which statement this settles. The figure looks wrong
                          without it — a card bills on a lag, so it won't match
                          what's been spent since the last payment. */}
                      {s.statementOpen && s.statementClose && (
                        <div
                          className={styles.figureNote}
                          title={s.windowSource === 'closeDay'
                            ? `The statement cycle for this payment. ${closeDayTitle(s.close)}`
                            : s.windowSource === 'reconciled'
                              ? 'Window recovered from the charges that summed exactly to past payments — set a closing day on the Transactions page for an exact one'
                              : 'Approximated from the gap between your last two payments — set a closing day on the Transactions page for an exact one'}
                        >
                          {fmtDate(s.statementFrom)} – {fmtDate(s.statementClose)}
                          {s.statementClosed ? ' · billed' : ' · open'}
                        </div>
                      )}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <span className="material-symbols-outlined" style={{ fontSize: 18, color: 'var(--color-text-tertiary)' }}>
                        {isOpen ? 'expand_less' : 'expand_more'}
                      </span>
                    </td>
                  </tr>
                  {auditOpen.has(s.card) && statementResults.has(s.card) && (
                    <tr>
                      <td colSpan={10} className={styles.expandedCell}>
                        <StatementAuditReport
                          cardLabel={displayName(s.card)}
                          entry={statements[s.card]}
                          result={statementResults.get(s.card)}
                          payment={statementResults.get(s.card).payment}
                          privacyMode={privacyMode}
                          onPeriod={(from, to) => patchStatement(s.card, { from, to })}
                          onClear={() => clearStatement(s.card)}
                        />
                      </td>
                    </tr>
                  )}
                  {isOpen && (
                    <tr>
                      <td colSpan={10} className={styles.expandedCell}>
                        {s.nextPaymentCharges.length === 0 ? (
                          <div className={styles.emptyDrill}>
                            {s.lastPayment
                              ? `No charges since ${fmtDate(s.lastPayment.date)}.`
                              : 'No payment history on this card yet — record a payment to start projecting.'}
                          </div>
                        ) : (
                          (() => {
                            // Compute running total in chronological order, render newest first.
                            const oldestFirst = [...s.nextPaymentCharges].reverse();
                            let total = 0;
                            const withRunning = oldestFirst.map(t => {
                              total += -t.amount;
                              return { ...t, runningTotal: total };
                            }).reverse();
                            return (
                              <table className={styles.drillTable}>
                                <thead>
                                  <tr>
                                    <th>Date</th>
                                    <th>Description</th>
                                    <th>Category</th>
                                    <th style={{ textAlign: 'right' }}>Amount</th>
                                    <th style={{ textAlign: 'right' }}>Running Total</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {withRunning.map((t, j) => (
                                    <tr key={j}>
                                      <td>{fmtDate(t._date)}</td>
                                      <td>{t.description}</td>
                                      <td style={{ color: 'var(--color-text-secondary)' }}>{t.category || '—'}</td>
                                      <td style={{ textAlign: 'right', color: t.amount < 0 ? 'var(--color-text-primary)' : 'var(--color-success)' }}>
                                        {fmt(t.amount)}
                                      </td>
                                      <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmt(t.runningTotal)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            );
                          })()
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        )}
      </div>

      {/* Payment history — the schedule's question asked of every past payment.
          One row per payment, so a card whose actual runs over its estimate
          every month reads as a pattern rather than as one bad month. */}
      <div className={styles.matrixCard}>
        <SectionToggle title="Payment History" open={showHistoryTable} onToggle={() => setShowHistoryTable(v => !v)} testid="toggle-history-table" />
        {showHistoryTable && (<>
        <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', margin: '-4px 0 12px' }}>
          Every payment that has posted, newest first. Each figure downloads the charges behind it. A payment's statement is the cycle ending on the card's closing day — set it from the Statement column on Transactions.
        </div>
        <table className={styles.matrixTable}>
          <thead>
            <tr>
              <th>Card</th>
              <th>Payment</th>
              <th>Expected</th>
              <th>Actual</th>
              <th>Difference</th>
              <th title="Charges the estimate counted wrongly for this payment — open a row to see each one and why">Audit</th>
              <th>Charges</th>
              <th>Statement window</th>
            </tr>
          </thead>
          <tbody>
            {paymentHistory.length === 0 ? (
              <tr>
                <td colSpan={8} style={{ textAlign: 'center', color: 'var(--color-text-tertiary)' }}>
                  No payments have posted yet.
                </td>
              </tr>
            ) : paymentHistory.map((h) => {
              const key = `${h.card}-${h.dateKey}`;
              const audit = historyAudits.get(key);
              const auditIsOpen = historyAuditOpen.has(key);
              return (
              <Fragment key={key}>
              <tr>
                <td>
                  <div className={styles.cardIdent}>
                    <div className={styles.cardStripe} style={{ background: h.color }} />
                    <div className={styles.cardName} title={cardNumberTitle(h.card)}>{displayName(h.card)}</div>
                  </div>
                </td>
                <td style={{ color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>{fmtDateFull(h.date)}</td>
                <td>
                  {h.expected ? (
                    <>
                      <button
                        type="button"
                        className={styles.figureBtn}
                        disabled={(h.expected.charges || []).length === 0}
                        title={h.expected.source === 'emailed'
                          ? 'As sent in the reminder email — download the charges behind it'
                          : 'Reconstructed from the ledger — download the charges behind it'}
                        onClick={() => downloadFigure(h.card, 'expected', { ...h.expected, date: h.date })}
                      >
                        {fmt(h.expected.amount)}
                        {(h.expected.charges || []).length > 0 && (
                          <span className="material-symbols-outlined" style={{ fontSize: 13 }}>download</span>
                        )}
                      </button>
                      <div className={styles.figureNote}>
                        {h.expected.source === 'emailed' ? 'emailed' : 'reconstructed'}
                      </div>
                    </>
                  ) : '—'}
                </td>
                <td>
                  <button
                    type="button"
                    className={styles.figureBtn}
                    disabled={(h.actual.charges || []).length === 0}
                    title={actualTip(h.actual)}
                    onClick={() => downloadFigure(h.card, 'actual', h.actual)}
                  >
                    {fmt(h.actual.amount)}
                    {(h.actual.charges || []).length > 0 && (
                      <span className="material-symbols-outlined" style={{ fontSize: 13 }}>download</span>
                    )}
                  </button>
                  {actualNote(h.actual) && (
                    <div className={styles.figureNote} title={actualNote(h.actual).title}>
                      {actualNote(h.actual).text}
                    </div>
                  )}
                </td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  {h.variance == null || Math.abs(h.variance) < 1 ? (
                    <span style={{ color: 'var(--color-text-tertiary)' }}>—</span>
                  ) : (
                    <span style={{ color: h.variance > 0 ? '#ba1a1a' : '#16a34a', fontWeight: 700 }}>
                      {h.variance > 0 ? '+' : '−'}{fmt(Math.abs(h.variance))}
                    </span>
                  )}
                </td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <HistoryAuditCell audit={audit} open={auditIsOpen} onToggle={() => toggleHistoryAudit(key)} />
                  <CurrentMethodNote current={h.current} />
                </td>
                <td style={{ color: 'var(--color-text-secondary)' }}>{(h.actual.charges || []).length}</td>
                <td style={{ color: 'var(--color-text-secondary)', whiteSpace: 'nowrap', fontSize: 12 }}>
                  {h.actual.basis === 'closeDay' ? (
                    <span title={closeDayTitle(h.close)}>
                      {fmtDate(h.actual.openDate)} – {fmtDate(h.actual.closeDate)}
                    </span>
                  ) : h.actual.matched ? (
                    <>
                      {fmtDate(h.actual.openDate)} – {fmtDate(h.actual.closeDate)}
                      {!h.actual.anchored && (
                        <span
                          className="material-symbols-outlined"
                          title={`Doesn't follow on from the previous statement — ${(h.actual.skipped || []).length} earlier charge(s) sit outside it`}
                          style={{ fontSize: 13, marginLeft: 4, color: '#a36b00', verticalAlign: '-2px' }}
                        >
                          error_outline
                        </span>
                      )}
                    </>
                  ) : '—'}
                </td>
              </tr>
              {auditIsOpen && audit && (
                <tr>
                  <td colSpan={8} className={styles.expandedCell}>
                    <HistoryAuditDetail audit={audit} />
                  </td>
                </tr>
              )}
              </Fragment>
              );
            })}
          </tbody>
        </table>
        </>)}
      </div>
      </>)}

      {view === 'lookback' && (<>
      {lookback.length === 0 ? (
        <div className={styles.matrixCard}>
          <div style={{ textAlign: 'center', color: 'var(--color-text-tertiary)', fontSize: 13, padding: '24px 0' }}>
            No credit card payment history found yet. Once a card has at least one Credit Card Payment transaction, its past payments will appear here.
          </div>
        </div>
      ) : lookback.map((cardEntry) => (
        <div key={cardEntry.card} className={styles.matrixCard}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
            <div className={styles.cardIdent}>
              <div className={styles.cardStripe} style={{ background: cardEntry.color }} />
              <div className={styles.cardName} title={cardNumberTitle(cardEntry.card)}>{displayName(cardEntry.card)}</div>
            </div>
            <div style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
              {cardEntry.paymentCount} payment{cardEntry.paymentCount === 1 ? '' : 's'} · {fmt(cardEntry.totalPaid)} paid
            </div>
          </div>
          <table className={styles.matrixTable}>
            <thead>
              <tr>
                <th>Payment Date</th>
                <th>Amount</th>
                <th>Charges</th>
                <th>Charges Total</th>
                <th style={{ width: 32 }}></th>
              </tr>
            </thead>
            <tbody>
              {cardEntry.cycles.map((cyc) => {
                const isOpen = expandedLookback.has(cyc.key);
                return (
                  <Fragment key={cyc.key}>
                    <tr className={styles.scheduleRow} onClick={() => toggleLookback(cyc.key)}>
                      <td style={{ fontWeight: 600 }}>{fmtDateFull(cyc.date)}</td>
                      <td className={styles.cardFee}>{fmt(cyc.amount)}</td>
                      <td style={{ color: 'var(--color-text-secondary)' }}>{cyc.charges.length}</td>
                      <td style={{ color: 'var(--color-text-secondary)' }}>{fmt(cyc.chargeTotal)}</td>
                      <td style={{ textAlign: 'right' }}>
                        <span className="material-symbols-outlined" style={{ fontSize: 18, color: 'var(--color-text-tertiary)' }}>
                          {isOpen ? 'expand_less' : 'expand_more'}
                        </span>
                      </td>
                    </tr>
                    {isOpen && (
                      <tr>
                        <td colSpan={5} className={styles.expandedCell}>
                          {cyc.charges.length === 0 ? (
                            <div className={styles.emptyDrill}>
                              No charges recorded for this payment
                              {cyc.periodStart ? ` (since ${fmtDate(cyc.periodStart)})` : ''}.
                            </div>
                          ) : (
                            <table className={styles.drillTable}>
                              <thead>
                                <tr>
                                  <th>Date</th>
                                  <th>Description</th>
                                  <th>Category</th>
                                  <th style={{ textAlign: 'right' }}>Amount</th>
                                  <th style={{ textAlign: 'right' }}>Running Total</th>
                                </tr>
                              </thead>
                              <tbody>
                                {cyc.charges.map((t, j) => (
                                  <tr key={j}>
                                    <td>{fmtDate(t._date)}</td>
                                    <td>{t.description}</td>
                                    <td style={{ color: 'var(--color-text-secondary)' }}>{t.category || '—'}</td>
                                    <td style={{ textAlign: 'right', color: t.amount < 0 ? 'var(--color-text-primary)' : 'var(--color-success)' }}>
                                      {fmt(t.amount)}
                                    </td>
                                    <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmt(t.runningTotal)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      ))}
      </>)}
    </div>
  );
}

/* How far to trust a card's figure: each bill's confidence (the same
   estimate replayed on that card's past statements — lib/forecastConfidence),
   weighted by its amount; a bill already paid counts as certain. */
function ConfidenceTag({ items }) {
  const b = blendConfidence(items);
  if (!b) return null;
  const tone = b.pct >= 75 ? 'High' : b.pct >= 50 ? 'Mid' : 'Low';
  const parts = items.filter(i => !i.actual).map(i => (i.confidence ? `${fmt(i.amount)}: ${i.confidence.pct}% (${i.confidence.hits} of ${i.confidence.n} past bills within ${Math.round(BAND * 100)}%)` : `${fmt(i.amount)}: not enough history to score`));
  const title = [
    `${b.pct}% confidence${b.unscored ? ` in the ${fmt(b.scoredAmount)} that can be scored` : ''}, weighted by amount.`,
    items.some(i => i.actual) ? 'Bills already paid count as 100%.' : null,
    ...parts,
  ].filter(Boolean).join('\n');
  return (
    <div className={`${styles.confTag} ${styles[`conf${tone}`]}`} title={title} data-testid="card-confidence">
      {b.pct}% confidence{b.unscored ? '*' : ''}
    </div>
  );
}

/* A detail table's title that opens and closes it. */
function SectionToggle({ title, open, onToggle, testid }) {
  return (
    <button type="button" className={`${styles.matrixTitle} ${styles.sectionToggle}`} aria-expanded={open} onClick={onToggle} data-testid={testid}>
      <span className="material-symbols-outlined" style={{ fontSize: 20 }}>{open ? 'expand_less' : 'expand_more'}</span>
      {title}
      {!open && <span className={styles.sectionToggleHint}>Show</span>}
    </button>
  );
}

/* A month or a few (last, this and next to start): every paycheck against every card bill and the net
   rent, read off the same calendar build as the chips above, so the two can't
   disagree. Each figure is what has happened plus what's still expected. */
function CashSummary({ months, nav, span, setSpan, displayName, hasRent }) {
  const sums = months.map(m => {
    const add = (acc, x) => { acc[x.actual ? 'done' : 'due'] += x.amount; return acc; };
    const cells = m.cells.filter(c => c.inMonth);
    const income = { done: 0, due: 0 };
    const rent = { done: 0, due: 0, paid: 0, received: 0 };
    const cards = new Map();
    for (const c of cells) {
      for (const p of c.paychecks) add(income, p);
      for (const p of c.payments) {
        if (!cards.has(p.card)) cards.set(p.card, { color: p.color, done: 0, due: 0, items: [] });
        add(cards.get(p.card), p);
        cards.get(p.card).items.push(p);
      }
      for (const r of c.rent) {
        add(rent, { actual: r.actual, amount: r.net });
        rent.paid += r.paid;
        rent.received += r.received;
      }
    }
    const cardTotal = [...cards.values()].reduce((s, x) => s + x.done + x.due, 0);
    const out = cardTotal + rent.done + rent.due;
    return { label: m.label, income, cards, rent, out, left: income.done + income.due - out };
  });
  const cardNames = [...new Set(sums.flatMap(x => [...x.cards.keys()]))];
  const total = key => sums.reduce((s, x) => s + key(x), 0);
  const both = span > 1;
  const cell = (v, due, items) => (
    <td className={styles.summaryNum}>
      {fmt(v)}
      {due > 0.5 && <div className={styles.summaryDue}>{fmt(due)} to come</div>}
      {/* All paid (a past month): nothing projected to rate. */}
      {items?.some(i => !i.actual) && <ConfidenceTag items={items} />}
    </td>
  );
  const left = total(x => x.left);

  return (
    <div className={styles.matrixCard} data-testid="cash-summary">
      <div className={styles.summaryHead}>
        <div>
          <div className={styles.matrixTitle} style={{ padding: 0 }}>Income vs. card bills &amp; rent</div>
        </div>
        <div className={styles.summaryControls}>
        <div className={styles.summaryNav} role="group" aria-label="Change months">
          <button type="button" className={styles.calendarNavBtn} onClick={() => nav.step(-1)} disabled={!nav.canBack} title="Earlier month" aria-label="Earlier month" data-testid="summary-prev">
            <span className="material-symbols-outlined" style={{ fontSize: 20 }}>chevron_left</span>
          </button>
          <button type="button" className={styles.calendarNavToday} onClick={nav.home} disabled={nav.atHome} data-testid="summary-today">Today</button>
          <button type="button" className={styles.calendarNavBtn} onClick={() => nav.step(1)} disabled={!nav.canForward} title="Later month" aria-label="Later month" data-testid="summary-next">
            <span className="material-symbols-outlined" style={{ fontSize: 20 }}>chevron_right</span>
          </button>
        </div>
        <div className={styles.summarySpan} role="group" aria-label="Months shown">
          {[1, 2, 3].map(n => (
            <button key={n} type="button" aria-pressed={span === n} className={span === n ? styles.summarySpanOn : ''} onClick={() => setSpan(n)} data-testid={`summary-span-${n}`}>
              {n} month{n === 1 ? '' : 's'}
            </button>
          ))}
        </div>
        </div>
      </div>
      <table className={styles.matrixTable}>
        <thead>
          <tr>
            <th />
            {sums.map(x => <th key={x.label} className={styles.summaryNum}>{x.label}</th>)}
            {both && <th className={styles.summaryNum}>Total</th>}
          </tr>
        </thead>
        <tbody>
          <tr className={styles.summaryStrong}>
            <td>Income (paychecks)</td>
            {sums.map(x => <Fragment key={x.label}>{cell(x.income.done + x.income.due, x.income.due)}</Fragment>)}
            {both && cell(total(x => x.income.done + x.income.due), total(x => x.income.due))}
          </tr>
          {cardNames.map(name => (
            <tr key={name}>
              <td><span className={styles.summaryDot} style={{ background: sums.find(x => x.cards.has(name)).cards.get(name).color }} />{displayName(name)}</td>
              {sums.map(x => { const c = x.cards.get(name); return <Fragment key={x.label}>{cell(c ? c.done + c.due : 0, c ? c.due : 0, c?.items)}</Fragment>; })}
              {both && cell(total(x => { const c = x.cards.get(name); return c ? c.done + c.due : 0; }), total(x => x.cards.get(name)?.due || 0), sums.flatMap(x => x.cards.get(name)?.items || []))}
            </tr>
          ))}
          {hasRent && (
            <tr>
              <td title="Rent paid less rent received">
                <span className={styles.summaryDot} style={{ background: RENT_COLOR }} />Rent (net)
              </td>
              {sums.map(x => (
                <td key={x.label} className={styles.summaryNum} title={`${fmt(x.rent.paid)} paid − ${fmt(x.rent.received)} received`}>
                  {fmt(x.rent.done + x.rent.due)}
                  {x.rent.due > 0.5 && <div className={styles.summaryDue}>{fmt(x.rent.due)} to come</div>}
                </td>
              ))}
              {both && cell(total(x => x.rent.done + x.rent.due), total(x => x.rent.due))}
            </tr>
          )}
          <tr className={styles.summaryStrong}>
            <td>Going out</td>
            {sums.map(x => <td key={x.label} className={styles.summaryNum}>{fmt(x.out)}</td>)}
            {both && <td className={styles.summaryNum}>{fmt(total(x => x.out))}</td>}
          </tr>
          <tr className={styles.summaryStrong} data-testid="cash-summary-left">
            <td>Left over</td>
            {sums.map(x => <td key={x.label} className={styles.summaryNum} style={{ color: x.left < 0 ? 'var(--color-danger, #b91c1c)' : 'var(--color-success, #16a34a)' }}>{x.left < 0 ? '−' : '+'}{fmt(Math.abs(x.left))}</td>)}
            {both && <td className={styles.summaryNum} style={{ color: left < 0 ? 'var(--color-danger, #b91c1c)' : 'var(--color-success, #16a34a)' }}>{left < 0 ? '−' : '+'}{fmt(Math.abs(left))}</td>}
          </tr>
        </tbody>
      </table>
    </div>
  );
}
