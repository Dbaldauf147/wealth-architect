import { useEffect } from 'react';
import { breakdownSheets, breakdownFilename, linesTotal } from '../lib/calendarBreakdown';
import { downloadXlsx } from '../lib/xlsx';
import styles from './CalendarBreakdownModal.module.css';

const money = n => `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = d => (d ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—');
// Green when it's usually right, amber when it's a coin-flip-ish, red when
// it usually misses; grey with no figure.
const tone = c => (!c ? 'toneNone' : c.pct >= 80 ? 'toneHigh' : c.pct >= 50 ? 'toneMid' : 'toneLow');
const KIND = { card: 'Card payment', paycheck: 'Paycheck', rent: 'Rent (net)' };

/* The line items behind one Payment Calendar chip, with an Excel download.
   `breakdown` is one of lib/calendarBreakdown's shapes. */
export function CalendarBreakdownModal({ breakdown: b, onClose, privacy = false }) {
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const items = b.basis === 'items';
  const total = linesTotal(b);
  const ties = Math.abs(total - b.figure) <= 0.01;
  const show = n => (privacy ? '•••' : money(n));

  return (
    <div className={styles.overlay} onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-labelledby="cal-breakdown-title" data-testid="calendar-breakdown">
        <div className={styles.head}>
          <div>
            <div className={styles.eyebrow}>{KIND[b.kind]} · {b.status}</div>
            <h2 id="cal-breakdown-title" className={styles.title}>{b.title}</h2>
            <div className={styles.sub}>
              <b>{show(b.figure)}</b> on {day(b.date)}
              {b.note && <> · {b.note}</>}
            </div>
            {b.confidenceText && (
              <div className={styles.confidence} data-testid="calendar-breakdown-confidence">
                <span className={`${styles.confidencePill} ${styles[tone(b.confidence)]}`}>
                  {b.confidence ? `${b.confidence.pct}% confidence` : 'Confidence: not enough history'}
                </span>
                <span className={styles.confidenceText}>{b.confidenceText}</span>
              </div>
            )}
          </div>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.export}
              onClick={() => downloadXlsx(breakdownSheets(b), breakdownFilename(b))}
              disabled={!b.lines.length}
              data-testid="calendar-breakdown-export"
            >
              <span className="material-symbols-outlined">download</span>
              Export to Excel
            </button>
            <button type="button" className={styles.close} onClick={onClose} aria-label="Close">
              <span className="material-symbols-outlined">close</span>
            </button>
          </div>
        </div>

        {!items && b.lines.length > 0 && (
          <div className={styles.basis}>An estimate. These are the past amounts it’s worked out from, not charges that add up to it.</div>
        )}

        {b.lines.length ? (
          <table className={styles.table}>
            <thead>
              <tr><th>Date</th><th>Description</th><th>Category</th><th>Account</th><th className={styles.num}>Amount</th></tr>
            </thead>
            <tbody>
              {b.lines.map((l, i) => (
                <tr key={i}>
                  <td className={styles.date}>{day(l.date)}</td>
                  <td className={styles.desc} title={l.description}>{l.description}</td>
                  <td>{l.category}</td>
                  <td className={styles.muted}>{l.account}</td>
                  <td className={`${styles.num} ${l.amount < 0 ? styles.neg : ''}`}>{show(l.amount)}</td>
                </tr>
              ))}
            </tbody>
            {items && (
              <tfoot>
                <tr>
                  <td colSpan={4}>{b.lines.length} line{b.lines.length === 1 ? '' : 's'}{ties ? '' : ` · ${show(b.figure)} shown on the calendar`}</td>
                  <td className={styles.num} data-testid="calendar-breakdown-total">{show(total)}</td>
                </tr>
              </tfoot>
            )}
          </table>
        ) : (
          <div className={styles.empty}>No line items to show.</div>
        )}
      </div>
    </div>
  );
}
