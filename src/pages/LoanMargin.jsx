import { useMemo, useState } from 'react';
import { marginHistory } from '../lib/loanMargin';
import styles from './ShortTermLoanPage.module.css';

/* "Margin": how much Robinhood margin is left, typed in by hand with the
   date it was read. One reading per date — entering a date again replaces
   it. Stored on the loan (loan.margin), so it syncs with the rest of it. */

const money = n => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n || 0);
const signed = n => `${n > 0 ? '+' : n < 0 ? '−' : ''}${money(Math.abs(n))}`;
function longDate(iso) {
  const [y, m, d] = (iso || '').split('-').map(Number);
  return y && m && d ? new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : (iso || '—');
}
const todayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const daysAgo = iso => {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(); t.setHours(0, 0, 0, 0);
  return Math.round((t - new Date(y, m - 1, d)) / 86400000);
};

export function LoanMargin({ loan, readOnly, onRecord }) {
  const rows = useMemo(() => marginHistory(loan.margin), [loan.margin]);
  const latest = rows[0] || null;
  const [date, setDate] = useState(todayISO());
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const replacing = rows.some(r => r.date === date);

  function submit(e) {
    e.preventDefault();
    if (amount === '' || !Number.isFinite(Number(amount)) || Number(amount) < 0) return;
    onRecord({ date: date || todayISO(), amount: Number(amount), note });
    setAmount(''); setNote(''); setDate(todayISO());
  }

  const age = latest ? daysAgo(latest.date) : null;
  // The change over the last 30 days: against the newest reading at least 30 days older than the latest.
  const monthBack = latest ? rows.find(r => daysAgo(r.date) - age >= 30) : null;

  return (
    <>
      <div className={styles.statGrid}>
        <div className={styles.statCard}>
          <div className={styles.statLabel}>Margin left</div>
          <div className={styles.statValue} data-testid="margin-latest">{latest ? money(latest.amount) : '—'}</div>
          <div className={styles.statSub}>
            {latest ? `as of ${longDate(latest.date)}${age === 0 ? ' (today)' : age === 1 ? ' (yesterday)' : ` (${age} days ago)`}` : 'no readings yet'}
          </div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statLabel}>Since the last reading</div>
          <div className={styles.statValue}>{latest?.change != null ? signed(latest.change) : '—'}</div>
          <div className={styles.statSub}>{rows[1] ? `from ${money(rows[1].amount)} on ${longDate(rows[1].date)}` : 'needs two readings'}</div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statLabel}>Over 30 days</div>
          <div className={styles.statValue}>{monthBack ? signed(latest.amount - monthBack.amount) : '—'}</div>
          <div className={styles.statSub}>{monthBack ? `from ${money(monthBack.amount)} on ${longDate(monthBack.date)}` : 'needs a reading 30+ days older'}</div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statLabel}>Readings</div>
          <div className={styles.statValue}>{rows.length}</div>
          <div className={styles.statSub}>{rows.length ? `since ${longDate(rows[rows.length - 1].date)}` : 'add one below'}</div>
        </div>
      </div>

      <form className={styles.card} onSubmit={submit} data-testid="margin-form">
        <div className={styles.cardTitle}>Record margin left</div>
        <div className={styles.queueSub}>The margin available in Robinhood, and the day you read it.</div>
        <div className={styles.marginFormGrid}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Date</span>
            <input className={styles.input} type="date" value={date} max={todayISO()} onChange={e => setDate(e.target.value)} required data-testid="margin-date" />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Margin left</span>
            <input className={styles.input} type="number" min="0" step="0.01" value={amount} onChange={e => setAmount(e.target.value)} placeholder="0.00" required data-testid="margin-amount" />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Note <span className={styles.optional}>(optional)</span></span>
            <input className={styles.input} value={note} onChange={e => setNote(e.target.value)} placeholder="e.g. after selling NVDA" />
          </label>
          <button type="submit" className={styles.btnPrimary} disabled={readOnly} data-testid="margin-save">
            {replacing ? 'Replace reading' : 'Save'}
          </button>
        </div>
        {replacing && <div className={styles.queueSub} style={{ marginTop: 8 }}>There’s already a reading for {longDate(date)}; saving replaces it.</div>}
      </form>

      <div className={styles.card} data-testid="margin-table">
        <div className={styles.cardTitle} style={{ marginBottom: 4 }}>Margin history</div>
        {rows.length === 0 ? (
          <div className={styles.emptyRow}>Nothing here yet. Record what Robinhood shows as margin left, and the date.</div>
        ) : (
          <div className={styles.tableScroll}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th className={styles.numCol}>Margin left</th>
                  <th className={styles.numCol}>Change</th>
                  <th>Note</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.date}>
                    <td className={styles.nowrap}>{longDate(r.date)}</td>
                    <td className={styles.numCol}>{money(r.amount)}</td>
                    <td className={styles.numCol} style={{ color: r.change > 0 ? 'var(--color-income, #15803d)' : r.change < 0 ? 'var(--color-critical, #b91c1c)' : undefined }}>
                      {r.change == null ? '—' : signed(r.change)}
                    </td>
                    <td className={styles.noteCell}>{r.note || '—'}</td>
                    <td className={styles.actionCol}>
                      <button className={styles.iconBtn} title="Delete" aria-label={`Delete the reading on ${longDate(r.date)}`}
                        disabled={readOnly} onClick={() => onRecord({ date: r.date, amount: null })}>
                        <span className="material-symbols-outlined" style={{ fontSize: 18 }}>delete</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
