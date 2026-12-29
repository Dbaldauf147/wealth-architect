import { useEffect, useMemo } from 'react';
import { importedOnDay } from '../lib/netWorthImport';
import { netWorthOnDay } from '../lib/netWorthSeries';
import dialog from './CategoryDrilldownModal.module.css';
import styles from './NetWorthDayModal.module.css';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const fmt = (n) => (n == null ? '—' : usd.format(n));
const fmtChange = (n) => (Math.round(n) === 0 ? '$0' : `${n > 0 ? '+' : '−'}${usd.format(Math.abs(n))}`);
const fmtDay = (t, opts) => new Date(t).toLocaleDateString('en-US', opts);

function Change({ value, debt = false }) {
  const flat = Math.round(value) === 0;
  const good = (value > 0) !== debt;
  return <td className={`${styles.num} ${flat ? styles.flat : good ? styles.up : styles.down}`}>{fmtChange(value)}</td>;
}

/**
 * Every account's balance on one day of the net worth chart, against today's.
 * `imported` is the imported history when the day comes from it; those accounts
 * have no counterpart today, so only the net worth is compared.
 */
export function NetWorthDayModal({ t, balances, balanceHistory, imported, nicknames, onStep, canPrev, canNext, onClose }) {
  useEffect(() => {
    const onKey = e => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft' && canPrev) onStep(-1);
      else if (e.key === 'ArrowRight' && canNext) onStep(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, onStep, canPrev, canNext]);

  const day = useMemo(
    () => (imported ? importedOnDay(imported, t) : netWorthOnDay({ balances, balanceHistory, t })),
    [imported, balances, balanceHistory, t],
  );

  const section = (side, label, total, todayTotal) => {
    const debt = side === 'liability';
    const lines = day.lines
      .filter(l => l.side === side && (Math.abs(l.balance || 0) >= 0.5 || Math.abs(l.today || 0) >= 0.5))
      .sort((a, b) => (b.balance ?? -Infinity) - (a.balance ?? -Infinity) || (b.today || 0) - (a.today || 0));
    return (
      <tbody>
        <tr className={styles.sectionRow}>
          <td>{label}</td>
          <td className={styles.num}>{fmt(total)}</td>
          <td className={styles.num}>{fmt(todayTotal)}</td>
          {total == null ? <td /> : <Change value={todayTotal - total} debt={debt} />}
        </tr>
        {lines.map(l => (
          <tr key={l.id}>
            <td>
              {nicknames?.[l.name] || l.name}
              {l.asOf != null && l.asOf < t && (
                <span className={styles.note}>as of {fmtDay(l.asOf, { month: 'short', day: 'numeric', year: 'numeric' })}</span>
              )}
              {l.noHistory && <span className={styles.note}>today&rsquo;s value, no history</span>}
              {l.balance == null && !imported && <span className={styles.note}>not tracked on this day</span>}
            </td>
            <td className={styles.num}>{fmt(l.balance)}</td>
            {imported ? <td colSpan={2} /> : (
              <>
                <td className={styles.num}>{fmt(l.today)}</td>
                <Change value={(l.today || 0) - (l.balance || 0)} debt={debt} />
              </>
            )}
          </tr>
        ))}
      </tbody>
    );
  };

  return (
    <div className={dialog.overlay} onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={dialog.dialog} role="dialog" aria-modal="true" aria-labelledby="networth-day-title" data-testid="networth-day">
        <div className={dialog.head}>
          <div>
            <div className={dialog.eyebrow}>Net worth snapshot</div>
            <h2 id="networth-day-title" className={dialog.title}>
              {fmtDay(t, { weekday: 'short', month: 'long', day: 'numeric', year: 'numeric' })}
            </h2>
            <div className={styles.total}>{fmt(day.netWorth)}</div>
            {imported && <div className={dialog.sub}>From {imported.fileName}</div>}
          </div>
          <div className={styles.buttons}>
            <button type="button" className={styles.step} onClick={() => onStep(-1)} disabled={!canPrev} aria-label="Previous day">
              <span className="material-symbols-outlined">chevron_left</span>
            </button>
            <button type="button" className={styles.step} onClick={() => onStep(1)} disabled={!canNext} aria-label="Next day">
              <span className="material-symbols-outlined">chevron_right</span>
            </button>
            <button type="button" className={dialog.close} onClick={onClose} aria-label="Close" autoFocus>
              <span className="material-symbols-outlined">close</span>
            </button>
          </div>
        </div>
        <div className={styles.scroll}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Account</th>
                <th className={styles.num}>{fmtDay(t, { month: 'short', day: 'numeric' })}</th>
                <th className={styles.num}>Today</th>
                <th className={styles.num}>Change since</th>
              </tr>
            </thead>
            {section('asset', 'Assets', day.assets, balances.totalAssets)}
            {section('liability', 'Liabilities', day.liabilities, balances.totalLiabilities)}
            <tfoot>
              <tr className={styles.sectionRow}>
                <td>Net worth</td>
                <td className={styles.num}>{fmt(day.netWorth)}</td>
                <td className={styles.num}>{fmt(balances.netWorth)}</td>
                <Change value={balances.netWorth - day.netWorth} />
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </div>
  );
}

export default NetWorthDayModal;
