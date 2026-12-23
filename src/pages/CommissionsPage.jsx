import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useCommissions } from '../hooks/useCommissions';
import { useData, useDataActions } from '../contexts/DataContext';
import { monthLabel, dealDisplay } from '../lib/commissions';
import { computeIncome, commissionTakeHome, monthKeysEnding, monthKeyFor } from '../lib/income';
import {
  baseSalary, commissionRows, chartPoints, rawSheetRows, chartSheetRows,
  expectedVsActual, expectedVsActualTotals, expectedVsActualSheetRows,
  payByMonth, payByMonthSheetRows, payByMonthPaycheckRows, dealHistory, dealHistorySheetRows, monthEndBase, addMonths, gapReasonSheetRows,
  CHART_RANGES, STATUSES,
} from '../lib/commissionSchedule';
import { monthForecast, monthKeyFrom, paycheckActual, statementGap } from '../lib/commissionForecast';
import { downloadXlsx } from '../lib/xlsx';
import styles from './IncomePage.module.css';
import own from './CommissionsPage.module.css';
import modal from '../components/CategoryDrilldownModal.module.css';

/* The Prospect Tracker's Commissions table, read-only. It's edited in the
   tracker; this page reads it live through /api/commissions (lib/commissions
   decides which year each month column is and when it's paid). */

const money = n => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n);
const dayY = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const pct = r => (r == null ? '—' : `${Math.round(r * 1000) / 10}%`);
const cents = n => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
const dayShort = d => d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const axis = n => (n >= 1000 ? `$${Math.round(n / 100) / 10}k` : `$${Math.round(n)}`);
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortKey = key => { const [y, m] = key.split('-'); return `${MONTH_SHORT[m - 1]} ${y.slice(2)}`; };
const asDate = s => new Date(`${s}T00:00:00`);
// Chart series: paid and recorded solid, projected faded and dashed.
const STATUS_STYLE = {
  paid: { color: '#2a78d6' },
  recorded: { color: '#eb6834' },
  projected: { color: '#2a78d6', faded: true },
};

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map(s => s * p).find(s => s >= v);
}

function useMeasuredWidth() {
  const ref = useRef(null);
  const [width, setWidth] = useState(320);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const apply = () => setWidth(Math.max(320, Math.round(el.clientWidth || 320)));
    apply();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

/* One pay month's commission, deal by deal, with a total — the same figures
   api/commission-forecast emails on the 1st — and what the month-end paycheck
   actually carried: received (actual), still to come (expected), or gone by
   with no deposit (missing). The picker runs a year back (paychecks already
   paid, as the tracker recorded them) and a year ahead (as far as
   expectedPayouts projects). */
const FORECAST_BACK = 12;
const FORECAST_AHEAD = 12;
const PAYCHECK_STATUS = {
  actual: { label: 'Actual', className: own.badgeActual },
  expected: { label: 'Expected', className: own.badgeExpected },
  missing: { label: 'Missing', className: own.badgeMissing },
  ok: { label: '✓ OK', className: own.badgeOk },
};
// The Status column: Actual and Expected side by side in one pill. Green when
// the actual met or beat what was expected (or there was nothing to expect, or
// the month is checked OK on the tracker); red when it fell short, or payday
// passed with no figure; grey while it's only expected.
function dealGroupClass(d) {
  if (d.status === 'ok') return own.valueGroupGreen;
  if (d.status === 'missing') return own.valueGroupRed;
  if (d.actual == null) return own.valueGroupGrey;
  return d.expected == null || d.actual >= d.expected - 0.005 ? own.valueGroupGreen : own.valueGroupRed;
}
const DEAL_STATUS_HINT = {
  ok: 'Checked off: this month is marked OK on the Prospect Tracker',
  actual: 'Figured out: the tracker has this month’s amount',
  expected: 'Not in the tracker yet: carried forward from its last recorded month',
  missing: 'Payday has passed and the tracker still has no amount for this month',
};
const PAYMENT_LABEL = { overpaid: 'Overpaid', underpaid: 'Underpaid', exact: 'Paid as expected' };

/* The tracker's BFO popup status for the deal's opp: its Commission table,
   recorded + projected over the term against expected. */
function PaymentPill({ payment }) {
  if (!payment) return null;
  const { status, actual, expected, diff } = payment;
  return (
    <span className={`${own.payPill} ${status === 'underpaid' ? own.payBad : own.payGood}`} data-testid="deal-payment"
      title={`On the Prospect Tracker: ${cents(actual)} commission (recorded + projected) against ${cents(expected)} expected over the term`}>
      {PAYMENT_LABEL[status]}{status === 'exact' ? '' : ` by ${money(Math.abs(diff))}`}
    </span>
  );
}

const RELATIVE_TITLE = { [-1]: 'Last month’s commission', 0: 'This month’s commission', 1: 'Next month’s commission' };

/* A deal's company name; its scope shows only while hovered or focused. The
   tip is fixed-positioned so the table's scroll wrapper can't clip it. */
function ScopeHover({ company, scope }) {
  const [pos, setPos] = useState(null);
  const show = e => {
    const r = e.currentTarget.getBoundingClientRect();
    setPos({ left: Math.max(8, Math.min(r.left, window.innerWidth - 440)), top: r.bottom + 6 });
  };
  const hide = () => setPos(null);
  const open = pos != null;
  useEffect(() => {
    if (!open) return undefined;
    const close = () => setPos(null);
    window.addEventListener('scroll', close, true);
    return () => window.removeEventListener('scroll', close, true);
  }, [open]);
  return (
    <span className={own.scopeHover} tabIndex={0} aria-label={`${company}: ${scope}`} data-testid="deal-company"
      onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide}>
      {company}
      {pos && <span className={own.scopeTip} role="tooltip" style={pos}>{scope}</span>}
    </span>
  );
}

function MonthForecastCard({ commissions, takeHome, paychecks, offset, setOffset }) {
  const months = useMemo(() => {
    const now = new Date();
    return Array.from({ length: FORECAST_BACK + FORECAST_AHEAD + 1 }, (_, i) => ({ key: monthKeyFrom(now, i - FORECAST_BACK), offset: i - FORECAST_BACK }));
  }, []);
  const payMonth = months.find(m => m.offset === offset).key;
  const f = useMemo(() => monthForecast(commissions, payMonth, new Date()), [commissions, payMonth]);
  const act = useMemo(() => paycheckActual(f, paychecks, takeHome, new Date()), [f, paychecks, takeHome]);
  const rate = takeHome ?? 0.6;
  const badge = PAYCHECK_STATUS[act.status];
  const dealCounts = { ok: 0, actual: 0, expected: 0, missing: 0 };
  for (const d of f.deals) dealCounts[d.status] += 1;
  const compared = f.deals.filter(d => d.diff != null);
  const dealTotals = {
    expected: f.deals.reduce((t, d) => t + (d.expected ?? 0), 0),
    actual: f.deals.reduce((t, d) => t + (d.actual ?? 0), 0),
    compared: compared.length,
    diff: compared.reduce((t, d) => t + d.diff, 0),
  };
  const gap = statementGap(act, takeHome);
  const payDay = dayShort(asDate(f.payDate));
  return (
    <section className={styles.card} data-testid="commissions-month-forecast">
      <div className={styles.cardHead}>
        <div>
          <h2 className={styles.cardTitle}>{RELATIVE_TITLE[offset] || 'Commission'} · {monthLabel(f.payMonth)}</h2>
          {badge && (
            <div className={own.paycheckStatus} data-testid="month-forecast-status" data-status={act.status}>
              <span className={`${own.badge} ${badge.className}`}>{badge.label}</span>
              {act.status === 'actual' && <span>Month-end paycheck landed {dayShort(act.actual.date)}: {cents(act.actual.commission)} commission take-home, <span style={{ color: diffColor(act.diff) }}>{signed(act.diff)}</span> vs {cents(act.expectedTakeHome)} expected.</span>}
              {act.status === 'expected' && <span>Month-end paycheck due {payDay}: {cents(act.expectedTakeHome)} commission take-home expected.</span>}
              {gap && <span className={`${own.badge} ${own.badgeMissing}`} data-testid="statement-missing">Statement missing</span>}
              {act.status === 'missing' && <span>Payday {payDay} has passed with no month-end deposit on record; {cents(act.expectedTakeHome)} take-home was expected.</span>}
            </div>
          )}
          {gap && (
            <div className={own.statementGap} data-testid="statement-gap">
              About {cents(gap.preTax)} pre-tax ({cents(gap.takeHome)} take-home) was paid that the tracker doesn’t account for, so a commission statement for {monthLabel(f.earnedMonth, { month: 'long', year: 'numeric' })} is probably missing from it. Add those deals to the Prospect Tracker’s Commissions table.
            </div>
          )}
        </div>
        <div className={own.monthPicker} role="group" aria-label="Pay month">
          <button type="button" className={own.monthStep} aria-label="Previous month" disabled={offset === -FORECAST_BACK} onClick={() => setOffset(o => Math.max(-FORECAST_BACK, o - 1))}>‹</button>
          <select className={own.monthSelect} aria-label="Pay month" value={offset} onChange={e => setOffset(Number(e.target.value))}>
            {months.map(m => (
              <option key={m.key} value={m.offset}>{monthLabel(m.key)}{m.offset === 0 ? ' (this month)' : m.offset === 1 ? ' (next month)' : ''}</option>
            ))}
          </select>
          <button type="button" className={own.monthStep} aria-label="Next month" disabled={offset === FORECAST_AHEAD} onClick={() => setOffset(o => Math.min(FORECAST_AHEAD, o + 1))}>›</button>
        </div>
      </div>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Deal</th>
              <th>Status</th>
              <th className={styles.num}>Expected (pre-tax)</th>
              <th className={styles.num}>Actual (pre-tax)</th>
              <th className={styles.num}>Difference</th>
              <th className={styles.num}>Est. take-home</th>
            </tr>
          </thead>
          <tbody>
            {f.deals.map((d, i) => (
              <tr key={`${d.account}|${d.project}|${i}`} data-status={d.status}>
                <td>
                  {d.scope
                    ? <ScopeHover company={d.company} scope={d.scope} />
                    : d.company}
                  <PaymentPill payment={d.payment} />
                </td>
                <td>
                  <span className={`${own.valueGroup} ${dealGroupClass(d)}`} title={DEAL_STATUS_HINT[d.status]} data-testid="deal-status-values">
                    {d.status === 'ok' && <span className={own.valueItem}><b>✓ OK</b></span>}
                    <span className={own.valueItem}><span className={own.valueLabel}>Actual</span><b>{d.actual != null ? cents(d.actual) : '—'}</b></span>
                    <span className={own.valueItem}><span className={own.valueLabel}>Expected</span><b>{d.expected != null ? cents(d.expected) : '—'}</b></span>
                  </span>
                </td>
                <td className={styles.num}>{d.expected != null ? cents(d.expected) : <span className={styles.muted} title="New this month: no earlier month to project from">—</span>}</td>
                <td className={styles.num}>{d.actual != null ? cents(d.actual) : <span className={styles.muted}>—</span>}</td>
                <td className={styles.num}>{d.diff != null ? <span style={{ color: diffColor(d.diff) }}>{signed(d.diff)}</span> : <span className={styles.muted}>—</span>}</td>
                <td className={styles.num}>{cents(d.amount * rate)}</td>
              </tr>
            ))}
            {!f.deals.length && <tr><td colSpan={6} className={styles.muted}>The tracker {offset < 0 ? 'recorded' : 'expects'} no commission in this paycheck.</td></tr>}
          </tbody>
          <tfoot>
            {f.deals.length > 0 && (
              <tr data-testid="month-forecast-total">
                <td colSpan={2}>
                  <b>Total</b>{' '}
                  <span className={styles.muted}>· {f.deals.length} deal{f.deals.length === 1 ? '' : 's'}{dealCounts.ok ? `, ${dealCounts.ok} OK` : ''}{dealCounts.actual ? `, ${dealCounts.actual} actual` : ''}{dealCounts.expected ? `, ${dealCounts.expected} expected` : ''}{dealCounts.missing ? `, ${dealCounts.missing} missing` : ''}</span>
                </td>
                <td className={styles.num}><b>{cents(dealTotals.expected)}</b></td>
                <td className={styles.num}><b>{f.deals.some(d => d.actual != null) ? cents(dealTotals.actual) : '—'}</b></td>
                <td className={styles.num} title={`Across the ${dealTotals.compared} deal${dealTotals.compared === 1 ? '' : 's'} with both an expected and an actual figure`}>{dealTotals.compared ? <span style={{ color: diffColor(dealTotals.diff) }}>{signed(dealTotals.diff)}</span> : <span className={styles.muted}>—</span>}</td>
                <td className={styles.num}><b>{cents(f.total * rate)}</b></td>
              </tr>
            )}
            {badge && (
              <tr data-testid="month-forecast-actual">
                <td colSpan={2}>
                  <b>Paycheck</b>{' '}
                  <span className={styles.muted}>
                    · {act.actual ? `${cents(act.actual.deposit)} month-end deposit − ${cents(act.actual.base)} base` : act.status === 'missing' ? 'no month-end deposit on record' : `not paid yet, due ${payDay}`}
                  </span>
                </td>
                <td colSpan={3} />
                <td className={styles.num}>
                  {act.actual
                    ? <><b>{cents(act.actual.commission)}</b> <span style={{ color: diffColor(act.diff) }}>({signed(act.diff)})</span></>
                    : act.status === 'missing' ? <span className={own.statusMissing}>Missing</span> : <span className={own.statusExpected}>Expected</span>}
                </td>
              </tr>
            )}
            {gap && (
              <tr data-testid="month-forecast-gap">
                <td colSpan={2}><b>Not in tracker</b> <span className={styles.muted}>· paid but not recorded, at {Math.round((takeHome ?? 0.6) * 100)}% take-home</span></td>
                <td className={styles.num}><span className={styles.muted}>—</span></td>
                <td className={styles.num}><span className={own.statusMissing}>≈ {cents(gap.preTax)}</span></td>
                <td className={styles.num}><span className={styles.muted}>—</span></td>
                <td className={styles.num}><span className={own.statusMissing}>{cents(gap.takeHome)}</span></td>
              </tr>
            )}
          </tfoot>
        </table>
      </div>
    </section>
  );
}

/* Stacked bars by status, one per pay month. Click (or Enter) selects one. */
function CommissionChart({ points, selected, onSelect }) {
  const [ref, width] = useMeasuredWidth();
  const H = 260;
  const pad = { top: 14, right: 8, bottom: 26, left: 52 };
  const innerW = width - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;
  const max = niceMax(Math.max(1, ...points.map(p => p.amount)));
  const step = innerW / Math.max(1, points.length);
  const barW = Math.max(4, Math.min(30, step * 0.62));
  const y = v => pad.top + innerH - (v / max) * innerH;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map(f => f * max);
  const labelEvery = Math.max(1, Math.ceil(points.length / Math.max(1, Math.floor(innerW / 52))));
  const nowKey = monthKeyFor(new Date());

  return (
    <div ref={ref} className={styles.chartWrap} data-testid="commissions-chart">
      <svg width={width} height={H} role="img" aria-label="Commission by the paycheck it lands in">
        {ticks.map(t => (
          <g key={t}>
            <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} stroke="var(--color-surface-alt)" />
            <text x={pad.left - 8} y={y(t) + 4} textAnchor="end" className={styles.axisText}>{axis(t)}</text>
          </g>
        ))}
        {points.map((p, i) => {
          const cx = pad.left + step * i + step / 2;
          const x0 = cx - barW / 2;
          let acc = 0;
          const isSel = selected === p.payMonth;
          const dim = selected && !isSel;
          return (
            <g
              key={p.payMonth}
              className={own.bar}
              data-month={p.payMonth}
              tabIndex={p.amount > 0 ? 0 : -1}
              role="button"
              aria-pressed={isSel}
              aria-label={`${monthLabel(p.payMonth)} paycheck: ${cents(p.amount)} commission`}
              onClick={() => onSelect(isSel ? null : p.payMonth)}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(isSel ? null : p.payMonth); } }}
              opacity={dim ? 0.35 : 1}
            >
              <title>{`${monthLabel(p.payMonth)} paycheck · ${cents(p.amount)} · click for the deals`}</title>
              {['paid', 'recorded', 'projected'].map(s => {
                const v = p.byStatus[s];
                if (!(v > 0)) return null;
                const top = y(acc + v);
                const h = y(acc) - top;
                acc += v;
                const st = STATUS_STYLE[s];
                return (
                  <rect key={s} x={x0} y={top} width={barW} height={Math.max(0, h - 1)} rx={2}
                    fill={st.color} fillOpacity={st.faded ? 0.3 : 1}
                    stroke={st.faded ? st.color : 'none'} strokeDasharray={st.faded ? '3 2' : undefined} />
                );
              })}
              {/* Whole column is the hit target, so thin or empty bars are still clickable. */}
              <rect x={pad.left + step * i} y={pad.top} width={step} height={innerH} fill="transparent"
                stroke={isSel ? 'var(--color-text-primary)' : 'none'} strokeWidth={isSel ? 1 : 0} strokeDasharray="2 3" />
            </g>
          );
        })}
        {points.map((p, i) => i % labelEvery === 0 && (
          <text key={p.payMonth} x={pad.left + step * i + step / 2} y={H - 8} textAnchor="middle" className={styles.axisText}
            fontWeight={p.payMonth === nowKey ? 700 : undefined}>
            {shortKey(p.payMonth)}
          </text>
        ))}
        <line x1={pad.left} x2={width - pad.right} y1={y(0)} y2={y(0)} stroke="var(--color-text-muted)" />
      </svg>
    </div>
  );
}

/* Expected vs actual: two bars per pay month — what the tracker said the
   month-end paycheck would carry (take-home) and what it really carried above
   base salary. Click (or Enter) selects a month. */
function ExpectedVsActualChart({ points, selected, onSelect }) {
  const [ref, width] = useMeasuredWidth();
  const H = 260;
  const pad = { top: 14, right: 8, bottom: 26, left: 52 };
  const innerW = width - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;
  const max = niceMax(Math.max(1, ...points.map(p => Math.max(p.expectedTakeHome, p.actual ? p.actual.commission : 0))));
  const step = innerW / Math.max(1, points.length);
  const barW = Math.max(3, Math.min(16, step * 0.32));
  const y = v => pad.top + innerH - (Math.max(0, v) / max) * innerH;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map(f => f * max);
  const labelEvery = Math.max(1, Math.ceil(points.length / Math.max(1, Math.floor(innerW / 52))));
  const nowKey = monthKeyFor(new Date());
  const bar = (x, v, style) => (v > 0 ? <rect x={x} y={y(v)} width={barW} height={Math.max(0, y(0) - y(v))} rx={2} {...style} /> : null);

  return (
    <div ref={ref} className={styles.chartWrap} data-testid="commissions-eva-chart">
      <svg width={width} height={H} role="img" aria-label="Expected versus actual commission by paycheck">
        {ticks.map(t => (
          <g key={t}>
            <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} stroke="var(--color-surface-alt)" />
            <text x={pad.left - 8} y={y(t) + 4} textAnchor="end" className={styles.axisText}>{axis(t)}</text>
          </g>
        ))}
        {points.map((p, i) => {
          const cx = pad.left + step * i + step / 2;
          const isSel = selected === p.payMonth;
          const dim = selected && !isSel;
          const label = `${monthLabel(p.payMonth)} paycheck: expected ${cents(p.expectedTakeHome)}, ${p.actual ? `actual ${cents(p.actual.commission)}` : 'not paid yet'}`;
          return (
            <g key={p.payMonth} className={own.bar} data-month={p.payMonth} tabIndex={0} role="button" aria-pressed={isSel} aria-label={label}
              onClick={() => onSelect(isSel ? null : p.payMonth)}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(isSel ? null : p.payMonth); } }}
              opacity={dim ? 0.35 : 1}>
              <title>{`${label} · click for details`}</title>
              {bar(cx - barW - 1, p.expectedTakeHome, { fill: EVA.expected, fillOpacity: 0.3, stroke: EVA.expected, strokeDasharray: '3 2' })}
              {p.actual && bar(cx + 1, p.actual.commission, { fill: EVA.actual })}
              <rect x={pad.left + step * i} y={pad.top} width={step} height={innerH} fill="transparent"
                stroke={isSel ? 'var(--color-text-primary)' : 'none'} strokeWidth={isSel ? 1 : 0} strokeDasharray="2 3" />
            </g>
          );
        })}
        {points.map((p, i) => i % labelEvery === 0 && (
          <text key={p.payMonth} x={pad.left + step * i + step / 2} y={H - 8} textAnchor="middle" className={styles.axisText}
            fontWeight={p.payMonth === nowKey ? 700 : undefined}>
            {shortKey(p.payMonth)}
          </text>
        ))}
        <line x1={pad.left} x2={width - pad.right} y1={y(0)} y2={y(0)} stroke="var(--color-text-muted)" />
      </svg>
    </div>
  );
}

const EVA = { expected: '#eb6834', actual: '#2a78d6' };
// Total pay: base and commission in their own colours; still-to-come is the
// same colour, faded and dashed.
const PAY = { base: '#2a78d6', commission: '#eb6834' };
const CHART_VIEWS = [
  { id: 'pay', label: 'Total pay' },
  { id: 'status', label: 'By status' },
  { id: 'eva', label: 'Expected vs actual' },
];
const pctOf = n => `${Math.round(n * 100)}%`;

/* Total pay, take-home: per paycheck (twice a month) or per month. Each slot
   has two bars side by side: on the left what it was expected to carry (faded,
   dashed), on the right what actually landed (solid). Base salary sits at the
   bottom of each bar with commission on top. A paycheck still to come has only
   its expected bar. Clicking either bar selects the whole month. */
const sumOf = v => (v ? v.base + v.commission : 0);
function TotalPayChart({ slots, selected, onSelect, perPaycheck }) {
  const [ref, width] = useMeasuredWidth();
  const H = 280;
  const pad = { top: 14, right: 8, bottom: 26, left: 52 };
  const innerW = width - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;
  const max = niceMax(Math.max(1, ...slots.map(s => Math.max(sumOf(s.expected), sumOf(s.actual)))));
  const step = innerW / Math.max(1, slots.length);
  const barW = Math.max(2, Math.min(perPaycheck ? 14 : 20, step * 0.36));
  const gap = Math.max(1, Math.min(3, step * 0.06));
  const y = v => pad.top + innerH - (v / max) * innerH;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map(f => f * max);
  const per = perPaycheck ? 2 : 1;
  const monthW = step * per;
  const months = slots.filter((s, i) => i % per === 0).map(s => s.payMonth);
  const labelEvery = Math.max(1, Math.ceil(months.length / Math.max(1, Math.floor(innerW / 52))));
  const nowKey = monthKeyFor(new Date());
  const stack = (x, v, faded, keyBase) => {
    if (!v) return null;
    let acc = 0;
    const segs = [{ k: 'base', v: v.base, color: PAY.base }, { k: 'comm', v: v.commission, color: PAY.commission }].filter(sg => sg.v > 0);
    return segs.map((sg, j) => {
      const top = y(acc + sg.v);
      const h = y(acc) - top;
      acc += sg.v;
      // 2px gap between stacked pieces so base and commission read as two.
      const hh = Math.max(0, h - (j > 0 ? 2 : 0));
      if (hh <= 0) return null;
      return (
        <rect key={`${keyBase}-${sg.k}`} data-part={`${keyBase}-${sg.k}`} x={x} y={top} width={barW} height={hh} rx={j === segs.length - 1 ? 2 : 0}
          fill={sg.color} fillOpacity={faded ? 0.28 : 1}
          stroke={faded ? sg.color : 'none'} strokeDasharray={faded ? '3 2' : undefined} />
      );
    });
  };

  return (
    <div ref={ref} className={styles.chartWrap} data-testid="commissions-pay-chart">
      <svg width={width} height={H} role="img" aria-label={`Total pay ${perPaycheck ? 'by paycheck' : 'by month'}: expected beside actual, base salary with commission on top`}>
        {ticks.map(t => (
          <g key={t}>
            <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} stroke="var(--color-surface-alt)" />
            <text x={pad.left - 8} y={y(t) + 4} textAnchor="end" className={styles.axisText}>{axis(t)}</text>
          </g>
        ))}
        {perPaycheck && months.map((m, i) => i > 0 && (
          <line key={`sep-${m}`} x1={pad.left + monthW * i} x2={pad.left + monthW * i} y1={pad.top} y2={y(0)} stroke="var(--color-surface-alt)" />
        ))}
        {slots.map((sl, i) => {
          const cx = pad.left + step * i + step / 2;
          const isSel = selected === sl.payMonth;
          const dim = selected && !isSel;
          const label = `${sl.label}: ${sl.expected ? `expected ${cents(sumOf(sl.expected))}` : 'no expected figure'}, ${sl.actual ? `actual ${cents(sumOf(sl.actual))}` : sl.status === 'expected' ? 'still to come' : 'nothing landed'}`;
          return (
            <g key={sl.id} className={own.bar} data-month={sl.payMonth} data-slot={sl.id} tabIndex={sl.expected || sl.actual ? 0 : -1} role="button" aria-pressed={isSel} aria-label={label}
              onClick={() => onSelect(sl.payMonth, sl)}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(sl.payMonth, sl); } }}
              opacity={dim ? 0.35 : 1}>
              <title>{`${label} · click for its commissions over 24 months`}</title>
              {stack(cx - barW - gap / 2, sl.expected, true, 'exp')}
              {stack(cx + gap / 2, sl.actual, false, 'act')}
              <rect x={pad.left + step * i} y={pad.top} width={step} height={innerH} fill="transparent" />
            </g>
          );
        })}
        {selected && months.includes(selected) && (
          <rect x={pad.left + monthW * months.indexOf(selected)} y={pad.top} width={monthW} height={innerH} fill="none" pointerEvents="none"
            stroke="var(--color-text-primary)" strokeWidth={1} strokeDasharray="2 3" />
        )}
        {months.map((m, i) => i % labelEvery === 0 && (
          <text key={m} x={pad.left + monthW * i + monthW / 2} y={H - 8} textAnchor="middle" className={styles.axisText}
            fontWeight={m === nowKey ? 700 : undefined}>
            {shortKey(m)}
          </text>
        ))}
        <line x1={pad.left} x2={width - pad.right} y1={y(0)} y2={y(0)} stroke="var(--color-text-muted)" />
      </svg>
    </div>
  );
}
const PAY_GRAINS = [
  { id: 'paycheck', label: 'Per paycheck' },
  { id: 'month', label: 'Per month' },
];
const STATUS_TEXT = { received: 'Received', expected: 'Expected', missed: 'Not found', 'no-data': 'Before history' };
const dealLabel = d => dealDisplay(d).label;
// The deal's key in the synced "figured out" marks: readable, and free of the
// control characters dealHistory uses internally.
const reviewKey = d => `${d.account || ''}|${d.project || ''}`;

// Which popup columns are shown and how wide: a view preference, kept in this
// browser only.
const COL_PREF_KEY = 'wa-commission-deal-columns';
function loadColPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(COL_PREF_KEY) || 'null');
    if (p && typeof p === 'object') return { hidden: p.hidden || {}, widths: p.widths || {} };
  } catch { /* private mode */ }
  return { hidden: {}, widths: {} };
}
function saveColPrefs(p) {
  try { localStorage.setItem(COL_PREF_KEY, JSON.stringify(p)); } catch { /* private mode */ }
}
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
// "6 payments · 4 paid, 2 projected" for a deal's header.
const paymentsLine = p => {
  const parts = [p.paid ? `${p.paid} paid` : '', p.recorded ? `${p.recorded} recorded` : '', p.projected ? `${p.projected} projected` : ''].filter(Boolean);
  return `${plural(p.total, 'payment')}${parts.length ? ` · ${parts.join(', ')}` : ''}`;
};
const MIN_COL = 60;
const MAX_COL = 600;
const clampW = w => Math.max(MIN_COL, Math.min(MAX_COL, Math.round(w)));

/* The popup's month-by-month table: gridded, columns that can be hidden and
   resized (drag a header's right edge, or set a width under Columns), and a
   "Figured out" toggle on every deal column that turns the column green. The
   marks sync across devices; widths and hidden columns stay in this browser. */
function DealHistoryTable({ history, point }) {
  const { commissionReview } = useData();
  const { setCommissionFigured } = useDataActions();
  const figured = commissionReview?.figured || {};
  const [prefs, setPrefs] = useState(loadColPrefs);
  const [panel, setPanel] = useState(false);
  const [dragging, setDragging] = useState(null);
  const update = fn => setPrefs(prev => { const next = fn(prev); saveColPrefs(next); return next; });

  const cols = useMemo(() => [
    { id: 'month', label: 'Pay month', w: 175, locked: true },
    ...history.deals.map(d => ({ id: `deal:${reviewKey(d)}`, label: dealLabel(d), name: dealDisplay(d), w: 180, deal: d, review: reviewKey(d) })),
    { id: 'total', label: 'Total pre-tax', w: 130, num: true },
    { id: 'takeHome', label: 'Est. take-home', w: 130, num: true },
    { id: 'status', label: 'Status', w: 170 },
    { id: 'taxRate', label: 'Expected tax rate', w: 140, num: true },
  ], [history.deals]);
  const widthOf = c => prefs.widths[c.id] || c.w;
  const shown = cols.filter(c => c.locked || !prefs.hidden[c.id]);
  const isFig = c => !!(c.review && figured[c.review]);
  const doneCount = cols.filter(isFig).length;
  const dealCount = history.deals.length;

  const setWidth = (id, w) => update(p => ({ ...p, widths: { ...p.widths, [id]: clampW(w) } }));
  const toggleHidden = id => update(p => ({ ...p, hidden: { ...p.hidden, [id]: !p.hidden[id] } }));
  const startResize = (e, c) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = widthOf(c);
    setDragging(c.id);
    const move = ev => setPrefs(p => ({ ...p, widths: { ...p.widths, [c.id]: clampW(startW + ev.clientX - startX) } }));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setDragging(null);
      setPrefs(p => { saveColPrefs(p); return p; });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // Open with the paycheck's month as the first row under the sticky header;
  // the rest scrolls from there. Late months have too few rows below them to
  // reach the top, so the spacer adds just the room that's missing.
  const wrapRef = useRef(null);
  const spacerRef = useRef(null);
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const spacer = spacerRef.current;
    const row = wrap?.querySelector('[data-this-month]');
    if (!row || !spacer) return;
    const target = row.offsetTop - wrap.querySelector('thead').offsetHeight;
    // At full height first, so the wrapper is measured at its maximum.
    spacer.style.height = '100vh';
    const tableHeight = wrap.scrollHeight - spacer.offsetHeight;
    spacer.style.height = `${Math.max(0, target + wrap.clientHeight - tableHeight)}px`;
    wrap.scrollTop = target;
  }, [point.payMonth]);

  const cell = (c, p) => {
    if (c.id === 'month') return <>{monthLabel(p.payMonth, { month: 'short', year: 'numeric' })}{p.payMonth === point.payMonth && <span className={styles.muted}> · this paycheck</span>}</>;
    if (c.deal) return p.byDeal[c.deal.key] ? cents(p.byDeal[c.deal.key].amount) : <span className={styles.muted}>—</span>;
    if (c.id === 'total') return p.amount ? cents(p.amount) : <span className={styles.muted}>—</span>;
    if (c.id === 'takeHome') return p.amount ? cents(p.takeHome) : <span className={styles.muted}>—</span>;
    if (c.id === 'taxRate') return p.amount ? pct(history.taxRate) : <span className={styles.muted}>—</span>;
    return p.status ? STATUSES.find(st => st.id === p.status)?.label : <span className={styles.muted}>—</span>;
  };
  const foot = c => {
    if (c.id === 'month') return '24 months';
    if (c.deal) return <>{cents(c.deal.total)}<div className={own.payCount}>{plural(c.deal.payments.total, 'payment')}</div></>;
    if (c.id === 'total') return <>{cents(history.total)}<div className={own.payCount}>{plural(history.payments, 'month')} with a payment</div></>;
    if (c.id === 'takeHome') return cents(history.takeHome);
    if (c.id === 'taxRate') return <>{pct(history.taxRate)}<div className={own.payCount}>1 − take-home rate</div></>;
    return '';
  };
  const cls = c => [c.num || c.deal ? own.num : '', isFig(c) ? own.figured : ''].filter(Boolean).join(' ') || undefined;

  return (
    <>
      <div className={own.tableTools}>
        <span data-testid="figured-count">
          {doneCount} of {dealCount} deal{dealCount === 1 ? '' : 's'} figured out
          {cols.length - shown.length > 0 && <> · {cols.length - shown.length} column{cols.length - shown.length === 1 ? '' : 's'} hidden</>}
        </span>
        <button type="button" className={own.exportBtn} onClick={() => setPanel(v => !v)} aria-expanded={panel} data-testid="columns-toggle">
          {panel ? 'Done' : 'Columns'}
        </button>
      </div>
      {panel && (
        <div className={own.colPanel} data-testid="columns-panel">
          {cols.map(c => (
            <label key={c.id} className={own.colRow} title={c.label}>
              <input type="checkbox" checked={c.locked || !prefs.hidden[c.id]} disabled={c.locked} onChange={() => toggleHidden(c.id)} aria-label={`Show ${c.label}`} />
              <span style={isFig(c) ? { color: '#00684a', fontWeight: 700 } : undefined}>{isFig(c) ? '✓ ' : ''}{c.label}</span>
              <input type="number" min={MIN_COL} max={MAX_COL} step={10} value={widthOf(c)} aria-label={`${c.label} width in pixels`}
                onChange={e => { const v = Number(e.target.value); if (v) setWidth(c.id, v); }} />
              <span className={styles.muted}>px</span>
            </label>
          ))}
          <div className={own.colPanelFoot}>
            <button type="button" className={styles.linkBtn} style={{ marginTop: 0 }} onClick={() => update(p => ({ ...p, hidden: {} }))}>Show all</button>
            <button type="button" className={styles.linkBtn} style={{ marginTop: 0 }} onClick={() => update(p => ({ ...p, hidden: Object.fromEntries(cols.filter(isFig).map(c => [c.id, true])) }))}>Hide figured out</button>
            <button type="button" className={styles.linkBtn} style={{ marginTop: 0 }} onClick={() => update(p => ({ ...p, widths: {} }))}>Reset widths</button>
            <span>Totals always count every deal, shown or not. Drag a header’s right edge to resize.</span>
          </div>
        </div>
      )}
      <div ref={wrapRef} className={own.dealTableWrap} data-testid="deal-history-scroll">
        <table className={own.dealTable} style={{ width: shown.reduce((s, c) => s + widthOf(c), 0) }} data-testid="deal-history-table">
          <colgroup>{shown.map(c => <col key={c.id} style={{ width: widthOf(c) }} />)}</colgroup>
          <thead>
            <tr>
              {shown.map(c => (
                <th key={c.id} className={cls(c)} title={c.name ? c.name.full : c.label} data-col={c.id}>
                  <div className={own.thInner}>
                    {c.name ? <>{c.name.company}{c.name.scope && <div className={own.scope}>{c.name.scope}</div>}</> : c.label}
                    {c.deal && <div className={own.payCount} data-testid="deal-payments">{paymentsLine(c.deal.payments)}</div>}
                    {c.review && (
                      <div>
                        <button type="button" className={own.figureBtn} aria-pressed={isFig(c)} data-testid="figure-btn"
                          title={isFig(c) ? `Figured out ${figured[c.review]} · click to unmark` : 'Mark this deal as figured out'}
                          onClick={() => setCommissionFigured(c.review, !isFig(c))}>
                          {isFig(c) ? '✓ Figured out' : 'Mark figured out'}
                        </button>
                      </div>
                    )}
                    <span className={own.resize} data-active={dragging === c.id} onPointerDown={e => startResize(e, c)} aria-hidden="true" />
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {history.points.map(p => (
              <tr key={p.payMonth} data-this-month={p.payMonth === point.payMonth || undefined} className={p.payMonth === point.payMonth ? own.thisRow : undefined}>
                {shown.map(c => <td key={c.id} className={cls(c)}>{cell(c, p)}</td>)}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>{shown.map(c => <td key={c.id} className={cls(c)}>{foot(c)}</td>)}</tr>
          </tfoot>
        </table>
        <div ref={spacerRef} aria-hidden="true" />
      </div>
    </>
  );
}

// Column widths for the "Why the gap" export sheet.
const GAP_COLS = [10, 12, 12, 14, 14, 12, 90];

// One colour per deal in the popup (the app's categorical dataviz slots).
const DEAL_COLORS = ['#2a78d6', '#eb6834', '#1baf7a', '#8b5cf6', '#e0a40b', '#e0457b', '#0ea5b7', '#6b7280'];

/* Click a paycheck: the commissions it carries (for a mid-month paycheck, the
   ones in that month's month-end paycheck), each deal's payouts across 24 pay
   months — the last 12 and the next 12, or around the paycheck if it's further
   out — so the paycheck can be read against its deals' past and future. */
// Whether the popup's chart stacks base salary under the commission: a view
// preference, kept in this browser only.
const SHOW_BASE_KEY = 'wa-commission-deal-base';
// The chart's number labels (each bar's total, each segment's value): on
// unless turned off, also kept in this browser only.
const SHOW_TOTALS_KEY = 'wa-commission-deal-totals';
const SHOW_VALUES_KEY = 'wa-commission-deal-values';
const BASE_COLOR = '#475569';
function useStoredFlag(key, fallback) {
  const [on, setOn] = useState(() => {
    try { const v = localStorage.getItem(key); return v == null ? fallback : v === '1'; } catch { return fallback; }
  });
  const toggle = () => setOn(v => {
    try { localStorage.setItem(key, v ? '0' : '1'); } catch { /* private mode */ }
    return !v;
  });
  return [on, toggle];
}
function PaycheckDealsModal({ slot: openedSlot, point: openedPoint, rows, takeHome, paychecks, base, onClose }) {
  const [ref, width] = useMeasuredWidth();
  const [showBase, toggleBase] = useStoredFlag(SHOW_BASE_KEY, false);
  const [showTotals, toggleTotals] = useStoredFlag(SHOW_TOTALS_KEY, true);
  const [showValues, toggleValues] = useStoredFlag(SHOW_VALUES_KEY, true);
  const rate = takeHome ?? 0.6;
  const nowKey = monthKeyFor(new Date());
  // The window and its deals are set by the paycheck that was clicked. Picking
  // another month in the chart moves the heading and the table to that month's
  // month-end paycheck and adds any deals only it carries, so its total is
  // whole while the bars already on screen stay put.
  const [pickedMonth, setPickedMonth] = useState(null);
  const [addedDeals, setAddedDeals] = useState([]);
  const pointBy = useMemo(() => {
    const at = range => payByMonth({ rows, paychecks, base, takeHome, range, today: new Date() });
    return new Map([...at('all'), ...at('around')].map(p => [p.payMonth, p]));
  }, [rows, paychecks, base, takeHome]);
  const picked = pickedMonth ? pointBy.get(pickedMonth) : null;
  const point = picked || openedPoint;
  const slot = picked ? picked.slots[1] : openedSlot;
  const pickMonth = key => {
    const next = pointBy.get(key);
    if (!next || key === point.payMonth) return;
    setPickedMonth(key);
    setAddedDeals(prev => [...prev, ...next.rows]);
  };
  const from = useMemo(() => {
    const start = addMonths(nowKey, -12);
    return openedSlot.payMonth >= start && openedSlot.payMonth <= addMonths(start, 23) ? start : addMonths(openedSlot.payMonth, -12);
  }, [openedSlot.payMonth, nowKey]);
  const history = useMemo(() => dealHistory({ rows, deals: [...openedPoint.rows, ...addedDeals], takeHome, from, months: 24 }), [rows, openedPoint.rows, addedDeals, takeHome, from]);
  const colorOf = Object.fromEntries(history.deals.map((d, i) => [d.key, DEAL_COLORS[i % DEAL_COLORS.length]]));
  const baseBy = useMemo(() => monthEndBase({ paychecks, base, from, months: 24 }), [paychecks, base, from]);
  const hasBase = Object.keys(baseBy).length > 0;
  const baseAt = p => (showBase && baseBy[p.payMonth]) || null;
  const figured = useData().commissionReview?.figured || {};
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Value labels need segments tall and wide enough to hold a number.
  const H = showValues ? 320 : 220;
  const pad = { top: showTotals ? 20 : 12, right: 8, bottom: 26, left: 52 };
  const innerW = width - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;
  const max = niceMax(Math.max(1, ...history.points.map(p => p.takeHome + (baseAt(p)?.amount || 0))));
  const step = innerW / history.points.length;
  const barW = showValues ? Math.max(4, Math.min(50, step * 0.8)) : Math.max(4, Math.min(26, step * 0.62));
  const y = v => pad.top + innerH - (v / max) * innerH;
  // Whole dollars where there's room, "$2.7k" where there isn't, nothing below that.
  const fit = (v, w) => (w >= 42 ? money(v) : w >= 30 ? axis(v) : null);
  const valueLabel = (key, v, top, h, faded) => {
    const text = showValues && h >= 12 ? fit(v, barW) : null;
    return text && (
      <text key={key} data-value-label x={0} y={top + (h - 1) / 2 + 3.5} textAnchor="middle" fontSize={10} fontWeight={700} pointerEvents="none"
        fill={faded ? 'var(--color-text-primary)' : '#fff'} stroke={faded ? 'none' : 'rgba(0,0,0,0.35)'} strokeWidth={faded ? undefined : 2} paintOrder="stroke">{text}</text>
    );
  };
  const labelEvery = Math.max(1, Math.ceil(history.points.length / Math.max(1, Math.floor(innerW / 52))));
  const when = slot.date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const isMidSlot = slot.kind === 'mid';
  // The heading is the highlighted bar's own total, so the two always agree.
  const thisPoint = history.points.find(p => p.payMonth === point.payMonth);
  const monthTotal = thisPoint ? thisPoint.takeHome + (baseAt(thisPoint)?.amount || 0) : 0;
  const exportIt = () => downloadXlsx([
    { name: '24 months', rows: [[{ v: `Commissions in the ${monthLabel(point.payMonth)} month-end paycheck, by pay month`, s: 'title' }], [{ v: `Pre-tax; take-home at ${Math.round(rate * 100)}%`, s: 'muted' }], [], ...dealHistorySheetRows(history)], cols: [12, ...history.deals.map(() => 22), 16, 14, 18, 16] },
    { name: 'Why the gap', rows: [[{ v: `${monthLabel(point.payMonth)} paychecks: expected vs actual, and why`, s: 'title' }], [{ v: `Expected = usual base + the tracker's commission at ${Math.round(rate * 100)}% take-home. Reasons are best guesses from the deposits and the tracker, most likely first.`, s: 'muted' }], [], ...gapReasonSheetRows([point])], cols: GAP_COLS },
  ], `commissions-${point.payMonth}-deals-24-months`);

  return (
    <div className={modal.overlay} onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={modal.dialog} style={{ width: 'min(1560px, 100%)', height: 'calc(100vh - 32px)' }} role="dialog" aria-modal="true" aria-labelledby="paycheck-deals-title" data-testid="paycheck-deals-modal">
        <div className={modal.head}>
          <div>
            <div className={modal.eyebrow}>{when} · {isMidSlot ? 'Mid-month' : 'Month-end'} paycheck</div>
            <h2 id="paycheck-deals-title" className={modal.title}>
              {monthLabel(point.payMonth)}: <span data-testid="paycheck-month-total">{cents(monthTotal)}</span>
            </h2>
            {slot.actual && slot.why?.length > 0 && (
              <div className={own.why} data-testid="gap-why">
                <b>{slot.diff != null && Math.abs(slot.diff) >= 1 ? <>Why the gap <span style={{ color: diffColor(slot.diff) }}>({signed(slot.diff)})</span></> : 'Check'}</b>
                <ul>{slot.why.map(w => <li key={w}>{w}</li>)}</ul>
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
            <button type="button" className={own.exportBtn} onClick={exportIt} disabled={!history.deals.length} data-testid="export-deal-history">Export</button>
            <button type="button" className={modal.close} onClick={onClose} aria-label="Close" data-testid="close-deal-history">
              <span className="material-symbols-outlined">close</span>
            </button>
          </div>
        </div>

        {!history.deals.length ? (
          <div className={styles.muted}>The tracker has no commission in {monthLabel(point.payMonth)}’s month-end paycheck.</div>
        ) : (
          <>
            <div className={own.filters} style={{ marginBottom: 4 }}>
              {history.deals.map(d => (
                <span key={d.key} className={own.chip} style={{ cursor: 'default', ...(figured[reviewKey(d)] ? { color: '#00684a', fontWeight: 700 } : null) }}><i style={{ background: colorOf[d.key] }} /><span title={dealDisplay(d).full}>{figured[reviewKey(d)] ? '✓ ' : ''}{dealLabel(d)}</span></span>
              ))}
              <span className={own.chip} style={{ cursor: 'default' }}><i style={{ background: 'transparent', border: '1.5px dashed var(--color-text-secondary)' }} />Projected</span>
              {hasBase && (
                <button type="button" className={`${own.chip} ${showBase ? '' : own.chipOff}`} aria-pressed={showBase} onClick={toggleBase} data-testid="toggle-base-salary"
                  title={showBase ? 'Hide base salary: show commission only' : 'Stack the month-end paycheck’s base salary under the commission'}>
                  <i style={{ background: BASE_COLOR }} />Base salary
                </button>
              )}
              <button type="button" className={`${own.chip} ${showTotals ? '' : own.chipOff}`} aria-pressed={showTotals} onClick={toggleTotals} data-testid="toggle-total-labels"
                title={showTotals ? 'Hide the total above each bar' : 'Show the total above each bar'}>Totals</button>
              <button type="button" className={`${own.chip} ${showValues ? '' : own.chipOff}`} aria-pressed={showValues} onClick={toggleValues} data-testid="toggle-value-labels"
                title={showValues ? 'Hide the value on each segment' : 'Show each segment’s value where it fits'}>Values</button>
            </div>
            <div ref={ref} className={styles.chartWrap} data-testid="deal-history-chart">
              <svg width={width} height={H} role="group" aria-label={`Take-home commission from these deals by pay month${showBase ? ', on top of base salary' : ''}`}>
                {[0, 0.25, 0.5, 0.75, 1].map(f => f * max).map(t => (
                  <g key={t}>
                    <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} stroke="var(--color-surface-alt)" />
                    <text x={pad.left - 8} y={y(t) + 4} textAnchor="end" className={styles.axisText}>{axis(t)}</text>
                  </g>
                ))}
                {history.points.map((p, i) => {
                  const x0 = pad.left + step * i + step / 2 - barW / 2;
                  const isThis = p.payMonth === point.payMonth;
                  const b = baseAt(p);
                  let acc = b ? b.amount : 0;
                  const canPick = pointBy.has(p.payMonth);
                  return (
                    <g key={p.payMonth} data-month={p.payMonth} {...(canPick ? {
                      className: own.bar, role: 'button', tabIndex: 0, 'aria-pressed': isThis,
                      'aria-label': `${monthLabel(p.payMonth)}: ${cents(p.takeHome + (b ? b.amount : 0))}`,
                      onClick: () => pickMonth(p.payMonth),
                      onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickMonth(p.payMonth); } },
                    } : null)}>
                      <title>{`${monthLabel(p.payMonth)} month-end: ${cents(p.takeHome)} take-home (${cents(p.amount)} pre-tax)${p.status === 'projected' ? ', projected' : ''}${b ? ` + ${cents(b.amount)} base salary${b.status === 'projected' ? ' (expected)' : ''} = ${cents(p.takeHome + b.amount)}` : ''}`}</title>
                      {isThis && <rect x={pad.left + step * i} y={pad.top} width={step} height={innerH} fill="var(--color-surface-alt)" />}
                      {b && b.amount > 0 && (
                        <rect data-base={b.status} x={x0} y={y(b.amount)} width={barW} height={Math.max(0, y(0) - y(b.amount) - 1)} rx={2} fill={BASE_COLOR}
                          fillOpacity={b.status === 'projected' ? 0.28 : 1} stroke={b.status === 'projected' ? BASE_COLOR : 'none'} strokeDasharray={b.status === 'projected' ? '3 2' : undefined} />
                      )}
                      {history.deals.map(d => {
                        const v = p.byDeal[d.key];
                        if (!v || !(v.amount > 0)) return null;
                        const amt = v.amount * rate;
                        const top = y(acc + amt);
                        const h = y(acc) - top;
                        acc += amt;
                        const faded = v.status === 'projected';
                        return <rect key={d.key} x={x0} y={top} width={barW} height={Math.max(0, h - 1)} rx={2} fill={colorOf[d.key]} fillOpacity={faded ? 0.28 : 1} stroke={faded ? colorOf[d.key] : 'none'} strokeDasharray={faded ? '3 2' : undefined} />;
                      })}
                      <g transform={`translate(${x0 + barW / 2} 0)`}>
                        {b && b.amount > 0 && valueLabel('base', b.amount, y(b.amount), y(0) - y(b.amount), b.status === 'projected')}
                        {history.deals.reduce((st, d) => {
                          const v = p.byDeal[d.key];
                          if (!v || !(v.amount > 0)) return st;
                          const amt = v.amount * rate;
                          const top = y(st.acc + amt);
                          st.out.push(valueLabel(d.key, amt, top, y(st.acc) - top, v.status === 'projected'));
                          st.acc += amt;
                          return st;
                        }, { acc: b ? b.amount : 0, out: [] }).out}
                        {showTotals && p.takeHome + (b ? b.amount : 0) > 0 && fit(1, step) && (
                          <text data-total-label x={0} y={y(p.takeHome + (b ? b.amount : 0)) - 5} textAnchor="middle" fontSize={10.5} fontWeight={700} pointerEvents="none" fill="var(--color-text-primary)">
                            {fit(p.takeHome + (b ? b.amount : 0), step)}
                          </text>
                        )}
                      </g>
                      {/* The whole column is the target, month label included. */}
                      <rect x={pad.left + step * i} y={pad.top} width={step} height={H - pad.top} fill="transparent" />
                    </g>
                  );
                })}
                {history.points.map((p, i) => i % labelEvery === 0 && (
                  <text key={p.payMonth} x={pad.left + step * i + step / 2} y={H - 8} textAnchor="middle" pointerEvents="none" className={styles.axisText}
                    fontWeight={p.payMonth === point.payMonth || p.payMonth === nowKey ? 700 : undefined}>
                    {shortKey(p.payMonth)}
                  </text>
                ))}
                <line x1={pad.left} x2={width - pad.right} y1={y(0)} y2={y(0)} stroke="var(--color-text-muted)" />
              </svg>
            </div>
            <DealHistoryTable history={history} point={point} />
          </>
        )}
      </div>
    </div>
  );
}

const signed = n => `${n > 0 ? '+' : n < 0 ? '−' : ''}${cents(Math.abs(n))}`;
const diffColor = n => (n < -0.5 ? '#b91c1c' : n > 0.5 ? '#16a34a' : 'var(--color-text-secondary)');

function CommissionChartCard({ commissions, takeHome, paychecks, base, focusMonth = null, onPickMonth }) {
  const [chartView, setChartView] = useState('pay');
  const [popup, setPopup] = useState(null);
  const [payGrain, setPayGrain] = useState('paycheck');
  const [range, setRange] = useState('around');
  const [account, setAccount] = useState('');
  const [statuses, setStatuses] = useState(() => new Set(STATUSES.map(s => s.id)));
  // The month picked on the card below is the chart's selection too, and
  // picking a month here moves that card to it.
  const [selected, setSelected] = useState(focusMonth);
  useEffect(() => { setSelected(focusMonth); }, [focusMonth]);
  const pick = month => { setSelected(month); if (month && onPickMonth) onPickMonth(month); };

  const rows = useMemo(() => commissionRows(commissions, new Date()), [commissions]);
  const accounts = useMemo(() => [...new Set(rows.map(r => r.account).filter(Boolean))].sort((a, b) => a.localeCompare(b)), [rows]);
  const statusPoints = useMemo(
    () => chartPoints({ rows, accounts: account ? new Set([account]) : null, statuses, range, today: new Date() }),
    [rows, account, statuses, range],
  );
  const evaPoints = useMemo(
    () => expectedVsActual({ rows, paychecks, takeHome, range, today: new Date() }),
    [rows, paychecks, takeHome, range],
  );
  const payPoints = useMemo(
    () => payByMonth({ rows, paychecks, base, takeHome, range, today: new Date() }),
    [rows, paychecks, base, takeHome, range],
  );
  const eva = chartView === 'eva';
  const isPay = chartView === 'pay';
  // Views that are about whole paychecks can't be narrowed to one account.
  const wholePaycheck = eva || isPay;
  const points = eva ? evaPoints : isPay ? payPoints : statusPoints;
  const evaTotals = useMemo(() => expectedVsActualTotals(evaPoints), [evaPoints]);
  const sel = points.find(p => p.payMonth === selected) || null;
  const perPaycheck = payGrain === 'paycheck';
  const paySlots = useMemo(() => (perPaycheck
    ? payPoints.flatMap(p => p.slots.map(sl => ({
      ...sl,
      label: `${sl.date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })} ${sl.kind === 'mid' ? 'mid-month' : 'month-end'} paycheck`,
    })))
    : payPoints.map(p => ({
      id: p.payMonth, payMonth: p.payMonth, label: monthLabel(p.payMonth),
      status: p.landed.length ? 'received' : p.expectedSlots ? 'expected' : 'missed',
      expected: p.planned,
      actual: p.landed.length ? { base: p.base.actual, commission: p.commission.actual } : null,
    }))), [payPoints, perPaycheck]);
  const total = statusPoints.reduce((s, p) => s + p.amount, 0);
  const rate = takeHome ?? 0.6;

  const toggleStatus = id => setStatuses(prev => {
    const next = new Set(prev);
    if (next.has(id)) { if (next.size > 1) next.delete(id); } else next.add(id);
    return next;
  });
  const filterNote = [
    CHART_RANGES.find(r => r.id === range)?.label,
    account || 'all accounts',
    STATUSES.filter(s => statuses.has(s.id)).map(s => s.label).join(', '),
  ].join(' · ');

  const today = new Date().toISOString().slice(0, 10);
  const rateNote = `Take-home at ${Math.round(rate * 100)}% of pre-tax, the share past month-end paychecks carried`;
  const PAY_COLS = [10, 16, 16, 20, 20, 14, 16, 18, 18];
  const PAYCHECK_COLS = [10, 12, 12, 14, 14, 16, 14, 14, 14, 14, 12, 80];
  const exportChart = () => downloadXlsx(isPay ? [
    { name: 'Total pay', rows: [[{ v: 'Total pay: base salary + commission (take-home)', s: 'title' }], [{ v: `${CHART_RANGES.find(r => r.id === range)?.label} · received = what landed; expected = usual base + ${rateNote.toLowerCase()}`, s: 'muted' }], [], ...payByMonthSheetRows(points)], cols: PAY_COLS },
    { name: 'Paychecks', rows: payByMonthPaycheckRows(points), cols: PAYCHECK_COLS },
    { name: 'Why the gap', rows: gapReasonSheetRows(points), cols: GAP_COLS },
    { name: 'Deals', rows: rawSheetRows(points, takeHome), cols: [12, 10, 12, 28, 28, 20, 20, 14] },
  ] : eva ? [
    { name: 'Expected vs actual', rows: [[{ v: 'Commission: expected vs actual', s: 'title' }], [{ v: `${CHART_RANGES.find(r => r.id === range)?.label} · ${rateNote}. Actual = month-end deposit minus base salary.`, s: 'muted' }], [], ...expectedVsActualSheetRows(points)], cols: [12, 10, 12, 16, 16, 16, 14, 22, 12, 8] },
    { name: 'Raw data', rows: rawSheetRows(points, takeHome), cols: [12, 10, 12, 28, 28, 20, 20, 14] },
  ] : [
    { name: 'Chart', rows: [[{ v: 'Commissions by paycheck', s: 'title' }], [{ v: filterNote, s: 'muted' }], [], ...chartSheetRows(points, takeHome)], cols: [12, 10, 12, 12, 20, 12, 16, 14, 8] },
    { name: 'Raw data', rows: rawSheetRows(points, takeHome), cols: [12, 10, 12, 28, 28, 20, 20, 14] },
  ], `commissions-${isPay ? 'total-pay' : eva ? 'expected-vs-actual' : 'chart'}-${today}`);
  const exportPoint = () => sel && downloadXlsx([
    ...(isPay ? [
      { name: 'Total pay', rows: payByMonthSheetRows([sel]), cols: PAY_COLS },
      { name: 'Paychecks', rows: payByMonthPaycheckRows([sel]), cols: PAYCHECK_COLS },
      { name: 'Why the gap', rows: [[{ v: `${monthLabel(sel.payMonth)} paychecks: expected vs actual, and why`, s: 'title' }], [{ v: 'Reasons are best guesses from the deposits and the tracker, most likely first.', s: 'muted' }], [], ...gapReasonSheetRows([sel])], cols: GAP_COLS },
    ] : []),
    ...(eva ? [{ name: 'Expected vs actual', rows: expectedVsActualSheetRows([sel]), cols: [12, 10, 12, 16, 16, 16, 14, 22, 12, 8] }] : []),
    { name: wholePaycheck ? 'Deals' : monthLabel(sel.payMonth, { month: 'short', year: 'numeric' }), rows: rawSheetRows([sel], takeHome), cols: [12, 10, 12, 28, 28, 20, 20, 14] },
  ], `commissions-${sel.payMonth}${isPay ? '-total-pay' : eva ? '-paycheck-expected-vs-actual' : '-paycheck'}`);
  const switchView = id => { setChartView(id); setSelected(focusMonth); setPopup(null); };

  return (
    <section className={styles.card} data-testid="commissions-chart-card">
      <div className={styles.cardHead}>
        <div>
          <h2 className={styles.cardTitle}>{isPay ? 'Total pay: base + commission' : eva ? 'Expected vs actual commissions' : 'Expected commissions'}</h2>
          {!isPay && <div className={styles.cardHint}>
            {eva ? (
              <>
                Each month-end paycheck: the commission the tracker expected (take-home) beside what the paycheck actually carried above base salary.
                {evaTotals.months > 0 && (
                  <> Across the {evaTotals.months} paid month{evaTotals.months === 1 ? '' : 's'} shown: expected {money(evaTotals.expected)}, received {money(evaTotals.actual)}{' '}
                    (<span style={{ color: diffColor(evaTotals.diff), fontWeight: 700 }}>{signed(evaTotals.diff)}</span>).</>
                )}
              </>
            ) : (
              <>Pre-tax, by the month-end paycheck each lands in. {money(total)} across what’s shown. Click a bar to see the deals behind it and export them.</>
            )}
          </div>}
        </div>
        <button type="button" className={own.exportBtn} onClick={exportChart} disabled={!points.length} data-testid="export-chart">
          Export chart data
        </button>
      </div>

      <div className={own.filters}>
        <div className={styles.segment} role="group" aria-label="Chart view" data-testid="chart-view">
          {CHART_VIEWS.map(v => (
            <button key={v.id} type="button" className={`${styles.segmentBtn} ${chartView === v.id ? styles.segmentActive : ''}`} aria-pressed={chartView === v.id} onClick={() => switchView(v.id)}>
              {v.label}
            </button>
          ))}
        </div>
        <div className={styles.segment} role="group" aria-label="Range">
          {CHART_RANGES.map(r => (
            <button key={r.id} type="button" className={`${styles.segmentBtn} ${range === r.id ? styles.segmentActive : ''}`} onClick={() => { setRange(r.id); setSelected(focusMonth); }}>
              {r.label}
            </button>
          ))}
        </div>
        {isPay ? (
          <>
            <div className={styles.segment} role="group" aria-label="Pay grouping" data-testid="pay-grain">
              {PAY_GRAINS.map(g => (
                <button key={g.id} type="button" className={`${styles.segmentBtn} ${payGrain === g.id ? styles.segmentActive : ''}`} aria-pressed={payGrain === g.id} onClick={() => setPayGrain(g.id)}>
                  {g.label}
                </button>
              ))}
            </div>
            <span className={own.chip} style={{ cursor: 'default' }}><i style={{ background: PAY.base }} />Base salary</span>
            <span className={own.chip} style={{ cursor: 'default' }}><i style={{ background: PAY.commission }} />Commission</span>
            <span className={own.chip} style={{ cursor: 'default' }}><i style={{ background: 'transparent', border: '1.5px dashed var(--color-text-secondary)' }} />Expected (left)</span>
            <span className={own.chip} style={{ cursor: 'default' }}><i style={{ background: 'var(--color-text-secondary)' }} />Actual (right)</span>
            <span className={own.hint} style={{ marginTop: 0 }}>All accounts: a paycheck can’t be split by account.</span>
          </>
        ) : eva ? (
          <>
            <span className={own.chip} style={{ cursor: 'default' }}><i style={{ background: EVA.expected, opacity: 0.35, border: `1px dashed ${EVA.expected}` }} />Expected (take-home)</span>
            <span className={own.chip} style={{ cursor: 'default' }}><i style={{ background: EVA.actual }} />Actual, in the paycheck</span>
            <span className={own.hint} style={{ marginTop: 0 }}>All accounts: a paycheck can’t be split by account.</span>
          </>
        ) : (
        <select className={own.select} value={account} onChange={e => { setAccount(e.target.value); setSelected(focusMonth); }} aria-label="Account" data-testid="account-filter">
          <option value="">All accounts</option>
          {accounts.map(a => <option key={a} value={a}>{a}</option>)}
        </select>
        )}
        {!wholePaycheck && STATUSES.map(s => {
          const st = STATUS_STYLE[s.id];
          const on = statuses.has(s.id);
          return (
            <button key={s.id} type="button" className={`${own.chip} ${on ? '' : own.chipOff}`} aria-pressed={on} onClick={() => toggleStatus(s.id)}>
              <i style={{ background: st.color, opacity: st.faded ? 0.35 : 1, border: st.faded ? `1px dashed ${st.color}` : 'none' }} />
              {s.label}
            </button>
          );
        })}
      </div>

      {!points.length ? (
        <div className={styles.muted}>Nothing matches these filters.</div>
      ) : isPay ? (
        <TotalPayChart slots={paySlots} selected={selected} onSelect={(month, slot) => { pick(month); setPopup(slot); }} perPaycheck={perPaycheck} />
      ) : eva ? (
        <ExpectedVsActualChart points={points} selected={selected} onSelect={pick} />
      ) : (
        <CommissionChart points={points} selected={selected} onSelect={pick} />
      )}

      {sel && !isPay ? (
        <div className={own.detail} data-testid="commissions-chart-detail">
          <div className={own.detailHead}>
            <div>
              <div className={own.detailTitle}>
                {isPay
                  ? <>{monthLabel(sel.payMonth)} · {cents(sel.total)} total pay · {pctOf(sel.commissionShare)} commission</>
                  : eva
                  ? <>{monthLabel(sel.payMonth)} paycheck · expected {cents(sel.expectedTakeHome)}, {sel.actual ? <>actual {cents(sel.actual.commission)} <span style={{ color: diffColor(sel.diff) }}>({signed(sel.diff)})</span></> : 'not paid yet'}</>
                  : <>{monthLabel(sel.payMonth)} paycheck · {cents(sel.amount)} pre-tax</>}
              </div>
              <div className={styles.cardHint}>
                {isPay
                  ? <>Base {cents(sel.base.actual + sel.base.expected)}{sel.base.expected ? ` (${cents(sel.base.expected)} still to come)` : ''} · commission {cents(sel.commission.actual + sel.commission.expected)}{sel.commission.expected ? ` expected, ${cents(sel.expectedPreTax)} pre-tax × ${Math.round(rate * 100)}%` : ' received'}</>
                  : eva
                  ? (sel.actual
                    ? <>Landed {dayY(sel.actual.date)}: {cents(sel.actual.deposit)} deposit − {cents(sel.actual.base)} base salary = {cents(sel.actual.commission)} commission. Expected {cents(sel.expectedPreTax)} pre-tax × {Math.round(rate * 100)}%.</>
                    : <>Due {dayY(asDate(sel.payDate))}. Expected {cents(sel.expectedPreTax)} pre-tax × {Math.round(rate * 100)}%. No month-end deposit yet.</>)
                  : <>Lands {dayY(asDate(sel.payDate))} · about {cents(sel.amount * rate)} take-home · {sel.rows.length} deal{sel.rows.length === 1 ? '' : 's'}</>}
              </div>
            </div>
            <div className={own.detailActions}>
              <button type="button" className={own.exportBtn} onClick={exportPoint} disabled={!sel.rows.length && !(eva && sel.actual) && !(isPay && sel.total > 0)} data-testid="export-point">{isPay ? 'Export this month' : 'Export this paycheck'}</button>
              <button type="button" className={styles.linkBtn} style={{ marginTop: 0 }} onClick={() => setSelected(null)}>Close</button>
            </div>
          </div>
          {isPay && sel.slots.some(sl => sl.expected || sl.actual) && (
            <div className={styles.tableWrap} style={{ marginBottom: 12 }}>
              <table className={styles.table} data-testid="pay-paychecks">
                <thead>
                  <tr>
                    <th>Paycheck</th>
                    <th>Status</th>
                    <th className={styles.num}>Expected</th>
                    <th className={styles.num}>Deposit</th>
                    <th className={styles.num}>Base</th>
                    <th className={styles.num}>Commission</th>
                    <th className={styles.num}>Difference</th>
                  </tr>
                </thead>
                <tbody>
                  {sel.slots.map(sl => (
                    <tr key={sl.id}>
                      <td className={styles.nowrap}><i className={sl.kind === 'mid' ? own.kindMid : own.kindEnd} />{sl.kind === 'mid' ? 'Mid-month' : 'Month-end'} <span className={styles.muted}>· {dayY(sl.date)}</span></td>
                      <td>{sl.status === 'received' ? <span className={own.statusReceived}>Received</span> : <span className={own.statusExpected}>{STATUS_TEXT[sl.status]}</span>}</td>
                      <td className={styles.num}>{sl.expected ? <>{cents(sumOf(sl.expected))}{sl.expected.commission > 0 && <span className={styles.muted}> ({cents(sl.expected.commission)} comm.)</span>}</> : <span className={styles.muted}>—</span>}</td>
                      <td className={styles.num}>{sl.actual ? cents(sl.actual.deposit) : <span className={styles.muted}>—</span>}</td>
                      <td className={styles.num}>{sl.actual ? cents(sl.actual.base) : <span className={styles.muted}>—</span>}</td>
                      <td className={styles.num}>{sl.actual ? (sl.actual.commission ? cents(sl.actual.commission) : <span className={styles.muted}>—</span>) : <span className={styles.muted}>—</span>}</td>
                      <td className={styles.num} style={{ color: sl.diff == null ? undefined : diffColor(sl.diff), fontWeight: sl.diff == null ? undefined : 700 }}>{sl.diff == null ? <span className={styles.muted}>—</span> : signed(sl.diff)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {sel.rows.length ? (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Account</th>
                    <th>Project</th>
                    <th>Earned</th>
                    <th>Status</th>
                    <th className={styles.num}>Pre-tax</th>
                    <th className={styles.num}>Est. take-home</th>
                  </tr>
                </thead>
                <tbody>
                  {sel.rows.map((r, i) => (
                    <tr key={`${r.account}-${r.project}-${i}`}>
                      <td>{r.account || '—'}</td>
                      <td className={styles.muted}>{r.project || '—'}</td>
                      <td className={styles.nowrap}>{monthLabel(r.earnedMonth, { month: 'short', year: 'numeric' })}</td>
                      <td className={styles.nowrap}>{STATUSES.find(s => s.id === r.status)?.label}</td>
                      <td className={styles.num}>{cents(r.amount)}</td>
                      <td className={styles.num}>{cents(r.amount * rate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className={styles.muted}>{wholePaycheck ? 'The tracker expected no commission in this paycheck.' : 'No commission in this paycheck with the current filters.'}</div>
          )}
        </div>
      ) : !sel && points.length > 0 && <div className={own.hint}>Tip: click any bar to see {isPay ? 'the commissions in that paycheck across 24 months, past and projected.' : eva ? 'how the paycheck compares and export its deals.' : 'and export its deals.'}</div>}
      {isPay && popup && (() => {
        const point = payPoints.find(p => p.payMonth === popup.payMonth);
        // Per month, a click means the month: show it through its month-end paycheck.
        const slot = popup.kind ? popup : point?.slots[1];
        return point && slot ? <PaycheckDealsModal slot={slot} point={point} rows={rows} takeHome={takeHome} paychecks={paychecks} base={base} onClose={() => setPopup(null)} /> : null;
      })()}
    </section>
  );
}

export function CommissionsPage() {
  const { loading, error, commissions, payouts } = useCommissions();
  const { transactions, incomeCategories } = useData();
  // The pay month shown on the monthly card, as months from this one; the
  // chart above selects the same month.
  const [forecastOffset, setForecastOffset] = useState(1);
  const focusMonth = monthKeyFrom(new Date(), forecastOffset);
  const pickMonth = useCallback(key => {
    const now = new Date();
    const [y, m] = key.split('-').map(Number);
    const off = (y - now.getFullYear()) * 12 + (m - 1 - now.getMonth());
    if (off >= -FORECAST_BACK && off <= FORECAST_AHEAD) setForecastOffset(off);
  }, []);
  // Paychecks split into base + commission exactly as the Income page does.
  const pay = useMemo(() => {
    if (!transactions?.length) return { base: null, takeHome: null, paychecks: [] };
    const now = new Date();
    const { paychecks } = computeIncome({ transactions, incomeCategories, monthKeys: monthKeysEnding(monthKeyFor(now), 13), today: now });
    const base = baseSalary(paychecks, now);
    const takeHome = commissionTakeHome(paychecks, payouts, now);
    return { base, takeHome, paychecks };
  }, [transactions, incomeCategories, payouts]);

  if (loading && !commissions.length) return <div className={styles.empty}>Reading the Prospect Tracker…</div>;
  if (error && !commissions.length) return <div className={styles.empty}>Couldn’t read the Prospect Tracker: {error}</div>;
  if (!commissions.length) return <div className={styles.empty}>The tracker’s Commissions table is empty.</div>;

  return (
    <div className={styles.page}>
      {/* Total pay (base + commission) first; the month's deals below. */}
      <CommissionChartCard commissions={commissions} takeHome={pay.takeHome} paychecks={pay.paychecks} base={pay.base} focusMonth={focusMonth} onPickMonth={pickMonth} />
      <MonthForecastCard commissions={commissions} takeHome={pay.takeHome} paychecks={pay.paychecks} offset={forecastOffset} setOffset={setForecastOffset} />

    </div>
  );
}
