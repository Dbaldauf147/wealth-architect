import { useCallback, useMemo, useState } from 'react';
import { useData } from '../contexts/DataContext';
import { NetWorthImport } from '../components/NetWorthImport';
import { NetWorthDayModal } from '../components/NetWorthDayModal';
import { NetWorthSnapshot } from '../components/NetWorthSnapshot';
import { useNetWorthImport } from '../hooks/useNetWorthImport';
import { importedSeries } from '../lib/netWorthImport';
import { buildDailyNetWorth } from '../lib/netWorthSeries';
import { AssetsPage } from './AssetsPage';
import styles from './NetWorthPage.module.css';

function fmt(n) {
  if (n == null || !Number.isFinite(n)) return '—';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(n);
}

function fmtSigned(n) {
  if (n == null || !Number.isFinite(n)) return '—';
  const sign = n > 0 ? '+' : n < 0 ? '−' : '';
  return sign + new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(Math.abs(n));
}

// `step` is the gap between ticks: a close-up range needs the decimals that
// tell neighbouring ticks apart, a wide one doesn't.
function fmtAxis(n, step) {
  if (n == null || !Number.isFinite(n)) return '';
  const abs = Math.abs(n);
  const sign = n < 0 ? '−' : '';
  const scaled = (unit, suffix) => {
    const decimals = Math.min(3, Math.max(0, Math.ceil(-Math.log10(step / unit / 2))));
    return `${sign}$${(abs / unit).toFixed(decimals)}${suffix}`;
  };
  if (abs >= 1_000_000) return scaled(1_000_000, 'M');
  if (abs >= 1_000) return scaled(1_000, 'k');
  return `${sign}$${Math.round(abs)}`;
}

function fmtPct(n) {
  if (n == null || !Number.isFinite(n)) return '—';
  const sign = n > 0 ? '+' : n < 0 ? '−' : '';
  return sign + Math.abs(n * 100).toFixed(1) + '%';
}

function fmtDateShort(d) {
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function smoothPath(points) {
  if (points.length < 2) return '';
  if (points.length === 2) return `M ${points[0].x} ${points[0].y} L ${points[1].x} ${points[1].y}`;
  let d = `M ${points[0].x} ${points[0].y}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[Math.max(i - 1, 0)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(i + 2, points.length - 1)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${cp1x} ${cp1y}, ${cp2x} ${cp2y}, ${p2.x} ${p2.y}`;
  }
  return d;
}

const RANGE_OPTIONS = [
  { id: '1m', label: '1M', days: 30 },
  { id: '3m', label: '3M', days: 90 },
  { id: '6m', label: '6M', days: 180 },
  { id: '1y', label: '1Y', days: 365 },
  { id: 'all', label: 'ALL', days: null },
];

const VIEW_OPTIONS = [
  { id: 'networth', label: 'Net Worth' },
  { id: 'breakdown', label: 'Assets vs Liabilities' },
];

// Three ways to read the same balances: the line over time, a
// month-against-month table of where the money actually sits, and today's
// balance sheet account by account (formerly its own Assets & Liabilities page).
const PAGE_TABS = [
  { id: 'trend', label: 'Trend', icon: 'show_chart' },
  { id: 'snapshot', label: 'Monthly Snapshot', icon: 'table_rows' },
  { id: 'accounts', label: 'Assets & Liabilities', icon: 'account_balance' },
];

export function NetWorthPage({ initialTab = 'trend' }) {
  const { balances, balanceHistory, accountNicknames, loading, privacyMode, scrambleNetWorthImport } = useData();
  const { imported: storedImport, save: saveImport, error: importError } = useNetWorthImport();
  // Days are held by timestamp, not index: changing the range re-indexes them.
  const [hoverT, setHoverT] = useState(null);
  const [openT, setOpenT] = useState(null);
  const [rangeId, setRangeId] = useState('1y');
  const [viewId, setViewId] = useState('networth');
  const [tabId, setTabId] = useState(PAGE_TABS.some(t => t.id === initialTab) ? initialTab : 'trend');

  // One point per day, every asset less every liability, ending on the same
  // figure as the headline.
  const tracked = useMemo(
    () => buildDailyNetWorth({ balances, balanceHistory }),
    [balances, balanceHistory],
  );
  // Imported history leads up to the first tracked day and stops there.
  const trackedFrom = tracked[0]?.t ?? null;
  const imported = useMemo(() => scrambleNetWorthImport(storedImport), [scrambleNetWorthImport, storedImport]);
  const series = useMemo(
    () => [...importedSeries(imported, trackedFrom), ...tracked],
    [imported, trackedFrom, tracked],
  );
  // What today's debts are called, so a column of the same name maps as one.
  const knownLiabilities = useMemo(
    () => new Set((balances?.liabilities || [])
      .flatMap(l => [l.name, accountNicknames?.[l.name]])
      .filter(Boolean).map(n => n.toLowerCase())),
    [balances, accountNicknames],
  );

  // Items with no recorded past sit in the line at today's value throughout;
  // the note under the chart names them.
  const flatItems = useMemo(
    () => [...(balances?.assets || []), ...(balances?.liabilities || [])]
      .filter(a => !a.historyId && Math.abs(a.balance || 0) >= 0.5),
    [balances],
  );

  // Apply the active range pill by trimming to the last N days. ALL uses the
  // full series.
  const filtered = useMemo(() => {
    if (!series.length) return series;
    const opt = RANGE_OPTIONS.find(o => o.id === rangeId) || RANGE_OPTIONS[3];
    // Days imported as a bare net worth figure have no split to draw.
    if (!opt.days) return viewId === 'breakdown' ? series.filter(p => p.assets != null) : series;
    const cutoff = series[series.length - 1].t - opt.days * 24 * 60 * 60 * 1000;
    const trimmed = series.filter(p => p.t >= cutoff && (viewId !== 'breakdown' || p.assets != null));
    return trimmed.length >= 2 ? trimmed : series.slice(-2);
  }, [series, rangeId, viewId]);

  const stats = useMemo(() => {
    if (!filtered.length) return null;
    const first = filtered[0];
    const last = filtered[filtered.length - 1];
    const change = last.netWorth - first.netWorth;
    const pct = first.netWorth !== 0 ? change / Math.abs(first.netWorth) : null;
    let hi = filtered[0], lo = filtered[0];
    let sum = 0;
    for (const p of filtered) {
      if (p.netWorth > hi.netWorth) hi = p;
      if (p.netWorth < lo.netWorth) lo = p;
      sum += p.netWorth;
    }
    return { first, last, change, pct, hi, lo, avg: sum / filtered.length };
  }, [filtered]);

  // Chart geometry. Picked to match the surface size used on Cash Flow /
  // Spending Trends — wide enough to read, short enough not to dominate.
  const chartW = 880;
  const chartH = 280;
  const pad = { top: 16, right: 16, bottom: 32, left: 64 };
  const innerW = chartW - pad.left - pad.right;
  const innerH = chartH - pad.top - pad.bottom;

  const chart = useMemo(() => {
    if (filtered.length < 2) return null;

    const seriesA = viewId === 'breakdown'
      ? filtered.map(p => p.assets)
      : filtered.map(p => p.netWorth);
    const seriesB = viewId === 'breakdown' ? filtered.map(p => p.liabilities) : null;

    const values = seriesB ? [...seriesA, ...seriesB] : seriesA;
    // The lowest value in view is the bottom of the axis, so the line uses the
    // whole height. A flat line gets a little room to sit in.
    const yMin = Math.min(...values);
    const rawMax = Math.max(...values);
    const yMax = rawMax + Math.max((rawMax - yMin) * 0.08, 1);

    const tMin = filtered[0].t;
    const tMax = filtered[filtered.length - 1].t;
    const tSpan = Math.max(tMax - tMin, 1);

    const xPos = (t) => pad.left + ((t - tMin) / tSpan) * innerW;
    const yPos = (v) => pad.top + (1 - (v - yMin) / (yMax - yMin)) * innerH;

    const ticks = (() => {
      const count = 5;
      const out = [];
      for (let i = 0; i < count; i++) {
        out.push(yMin + ((yMax - yMin) * i) / (count - 1));
      }
      return out;
    })();

    const pointsA = filtered.map((p, i) => ({ x: xPos(p.t), y: yPos(seriesA[i]), v: seriesA[i], t: p.t }));
    const pointsB = seriesB ? filtered.map((p, i) => ({ x: xPos(p.t), y: yPos(seriesB[i]), v: seriesB[i], t: p.t })) : null;

    const baselineY = yPos(yMin);
    const areaPathA = (() => {
      const top = smoothPath(pointsA);
      if (!top) return '';
      return `${top} L ${pointsA[pointsA.length - 1].x} ${baselineY} L ${pointsA[0].x} ${baselineY} Z`;
    })();

    return { ticks, pointsA, pointsB, areaPathA, yPos, xPos, yMin, yMax, tMin, tMax };
  }, [filtered, viewId, innerH, innerW, pad.left, pad.top]);

  const xAxisLabels = useMemo(() => {
    if (!chart || filtered.length < 2) return [];
    const count = Math.min(6, filtered.length);
    const step = (filtered.length - 1) / (count - 1);
    const out = [];
    for (let i = 0; i < count; i++) {
      const idx = Math.round(i * step);
      const p = filtered[idx];
      out.push({ t: p.t, x: chart.xPos(p.t) });
    }
    return out;
  }, [chart, filtered]);

  // Under about six months the ticks fall within the same month or two, so they
  // need the day to tell them apart.
  const shortRange = !!chart && chart.tMax - chart.tMin < 170 * 24 * 60 * 60 * 1000;

  // Pick a handful of evenly-spaced points to render hover dots. With many
  // history rows the chart can get noisy; the dots are visual anchors, not
  // every snapshot.
  const dotPoints = useMemo(() => {
    if (!chart) return [];
    const max = 14;
    if (chart.pointsA.length <= max) return chart.pointsA.map((p, i) => ({ ...p, idx: i }));
    const step = (chart.pointsA.length - 1) / (max - 1);
    const out = [];
    for (let i = 0; i < max; i++) {
      const idx = Math.round(i * step);
      out.push({ ...chart.pointsA[idx], idx });
    }
    return out;
  }, [chart]);

  const hoverIdx = hoverT == null ? -1 : filtered.findIndex(p => p.t === hoverT);
  const openIdx = openT == null ? -1 : series.findIndex(p => p.t === openT);
  const closeDay = useCallback(() => setOpenT(null), []);
  const stepDay = useCallback(
    (by) => setOpenT(cur => series[series.findIndex(p => p.t === cur) + by]?.t ?? cur),
    [series],
  );

  // The day under the pointer. Goes through the SVG's own matrix because the
  // drawing is centred and scaled inside a wider element.
  function dayAt(e) {
    const svg = e.currentTarget.ownerSVGElement;
    const x = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse()).x;
    const frac = Math.min(1, Math.max(0, (x - pad.left) / innerW));
    return filtered[Math.round(frac * (filtered.length - 1))].t;
  }

  function onChartKey(e) {
    const last = filtered.length - 1;
    const at = hoverIdx === -1 ? last : hoverIdx;
    if (e.key === 'ArrowLeft') setHoverT(filtered[Math.max(0, at - 1)].t);
    else if (e.key === 'ArrowRight') setHoverT(filtered[Math.min(last, at + 1)].t);
    else if (e.key === 'Enter' || e.key === ' ') setOpenT(filtered[at].t);
    else return;
    e.preventDefault();
  }

  function renderHover() {
    if (!chart || hoverIdx === -1) return null;
    const p = filtered[hoverIdx];
    const a = chart.pointsA[hoverIdx];
    const b = chart.pointsB?.[hoverIdx];
    const prev = hoverIdx > 0 ? filtered[hoverIdx - 1] : null;
    const lines = viewId === 'breakdown'
      ? [`Assets ${fmt(p.assets)}`, `Liabilities ${fmt(p.liabilities)}`]
      : [fmt(p.netWorth), prev ? `${fmtSigned(p.netWorth - prev.netWorth)} from the day before` : null].filter(Boolean);
    const w = 172;
    const h = 40 + lines.length * 16;
    const x = a.x + 12 + w > chartW ? a.x - 12 - w : a.x + 12;
    const y = Math.min(a.y + 12, chartH - pad.bottom - h);
    return (
      <g pointerEvents="none" data-testid="networth-hover">
        <line x1={a.x} x2={a.x} y1={pad.top} y2={chartH - pad.bottom}
          stroke="var(--color-text-tertiary)" strokeOpacity={0.6} strokeWidth={1} />
        <circle cx={a.x} cy={a.y} r={4.5} fill={viewId === 'breakdown' ? '#34d399' : 'var(--color-secondary, #0058be)'}
          stroke="var(--color-surface, #fff)" strokeWidth={2} />
        {b && <circle cx={b.x} cy={b.y} r={4.5} fill="#f87171" stroke="var(--color-surface, #fff)" strokeWidth={2} />}
        <rect x={x} y={y} width={w} height={h} rx={8} fill="#0f172a" fillOpacity={0.94} />
        <text x={x + 10} y={y + 17} fontSize={11} fill="#94a3b8">{fmtDateShort(new Date(p.t))}</text>
        {lines.map((l, i) => (
          <text key={i} x={x + 10} y={y + 33 + i * 16} fontSize={i === 0 || viewId === 'breakdown' ? 13 : 11}
            fontWeight={i === 0 || viewId === 'breakdown' ? 700 : 400} fill="#fff">{l}</text>
        ))}
        <text x={x + 10} y={y + h - 7} fontSize={10} fill="#94a3b8">Click for every account</text>
      </g>
    );
  }

  const tabBar = (
    <div className={styles.tabBar}>
      {PAGE_TABS.map(t => (
        <button
          key={t.id}
          type="button"
          className={`${styles.tab} ${tabId === t.id ? styles.tabActive : ''}`}
          onClick={() => setTabId(t.id)}
          data-testid={`networth-tab-${t.id}`}
        >
          <span className="material-symbols-outlined" style={{ fontSize: 17 }}>{t.icon}</span>
          {t.label}
        </button>
      ))}
    </div>
  );

  // Today's balance sheet doesn't need the history, so it isn't held up
  // waiting for it.
  if (tabId === 'accounts') {
    return (
      <div className={styles.page}>
        {tabBar}
        <AssetsPage embedded />
      </div>
    );
  }

  if (loading && (!balanceHistory || balanceHistory.length === 0)) {
    return (
      <div className={styles.page}>
        <div className={styles.emptyState}>Loading balance history…</div>
      </div>
    );
  }


  if (tabId === 'snapshot') {
    return (
      <div className={styles.page}>
        {tabBar}
        <NetWorthSnapshot />
      </div>
    );
  }

  if (!series.length) {
    return (
      <div className={styles.page}>
        {tabBar}
        <div className={styles.hero}>
          <div className={styles.heroLabel}>Net Worth Over Time</div>
          <div className={styles.heroTitle}>No balance history available</div>
          <div className={styles.heroSubtitle}>
            Add the "Balance History" tab in your Tiller sheet to start tracking net worth over time.
          </div>
        </div>
      </div>
    );
  }

  const currentNetWorth = balances?.netWorth ?? stats?.last?.netWorth ?? 0;

  return (
    <div className={styles.page}>
      {tabBar}

      {/* Hero */}
      <div className={styles.hero}>
        <div className={styles.heroLabel}>Net Worth Over Time</div>
        <div className={styles.heroValue}>{fmt(currentNetWorth)}</div>
        {stats && (
          <div className={styles.heroChange}>
            <span className={stats.change >= 0 ? styles.changeUp : styles.changeDown}>
              <span className="material-symbols-outlined" style={{ fontSize: 16, verticalAlign: 'middle' }}>
                {stats.change >= 0 ? 'trending_up' : 'trending_down'}
              </span>
              {' '}
              {fmtSigned(stats.change)}
              {stats.pct != null && <span style={{ opacity: 0.8 }}>{' '}({fmtPct(stats.pct)})</span>}
            </span>
            <span className={styles.changeRange}>
              · {fmtDateShort(new Date(stats.first.t))} → {fmtDateShort(new Date(stats.last.t))}
            </span>
          </div>
        )}
      </div>

      {/* Controls */}
      <div className={styles.controls}>
        <div className={styles.pillGroup}>
          {RANGE_OPTIONS.map(o => (
            <button
              key={o.id}
              type="button"
              className={`${styles.pill} ${rangeId === o.id ? styles.pillActive : ''}`}
              onClick={() => setRangeId(o.id)}
            >
              {o.label}
            </button>
          ))}
        </div>
        <div className={styles.pillGroup}>
          {VIEW_OPTIONS.map(o => (
            <button
              key={o.id}
              type="button"
              className={`${styles.pill} ${viewId === o.id ? styles.pillActive : ''}`}
              onClick={() => setViewId(o.id)}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>

      {/* Chart */}
      <div className={styles.chartCard}>
        {!chart ? (
          <div className={styles.emptyState}>
            Not enough history in this range to draw a chart.
          </div>
        ) : (
          <svg width="100%" height={chartH} viewBox={`0 0 ${chartW} ${chartH}`} preserveAspectRatio="xMidYMid meet" style={{ display: 'block' }}>
            {chart.ticks.map((t, i) => {
              const y = chart.yPos(t);
              return (
                <g key={i}>
                  <line x1={pad.left} y1={y} x2={chartW - pad.right} y2={y}
                    stroke="var(--color-text-tertiary)" strokeOpacity={0.18} strokeWidth={1} />
                  <text x={pad.left - 8} y={y + 4} textAnchor="end" fontSize={11}
                    fill="var(--color-text-tertiary)" fontFamily="var(--font-headline)">
                    {fmtAxis(t, chart.ticks[1] - chart.ticks[0])}
                  </text>
                </g>
              );
            })}

            {chart.yMin < 0 && chart.yMax > 0 && (
              <line x1={pad.left} y1={chart.yPos(0)} x2={chartW - pad.right} y2={chart.yPos(0)}
                stroke="var(--color-text-tertiary)" strokeOpacity={0.4} strokeWidth={1} strokeDasharray="3 3" />
            )}

            {viewId === 'networth' && (
              <path d={chart.areaPathA} fill="url(#nw-area)" opacity={0.55} />
            )}

            <defs>
              <linearGradient id="nw-area" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--color-secondary, #0058be)" stopOpacity={0.35} />
                <stop offset="100%" stopColor="var(--color-secondary, #0058be)" stopOpacity={0} />
              </linearGradient>
            </defs>

            <path d={smoothPath(chart.pointsA)} fill="none"
              stroke={viewId === 'breakdown' ? '#34d399' : 'var(--color-secondary, #0058be)'}
              strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" />

            {chart.pointsB && (
              <path d={smoothPath(chart.pointsB)} fill="none" stroke="#f87171"
                strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" />
            )}

            {dotPoints.map((p, i) => (
              <circle key={i} cx={p.x} cy={p.y} r={3}
                fill="var(--color-surface, #fff)"
                stroke={viewId === 'breakdown' ? '#34d399' : 'var(--color-secondary, #0058be)'}
                strokeWidth={1.5} />
            ))}

            {xAxisLabels.map((l, i) => (
              <text key={i} x={l.x} y={chartH - 10} textAnchor="middle"
                fontSize={11} fill="var(--color-text-secondary)" fontFamily="var(--font-headline)">
                {new Date(l.t).toLocaleDateString('en-US', shortRange
                  ? { month: 'short', day: 'numeric' }
                  : { month: 'short', year: '2-digit' })}
              </text>
            ))}

            {renderHover()}

            {/* Takes the pointer for the whole plot, so any day can be picked,
                not just the ones with a dot. */}
            <rect
              className={styles.hitArea}
              x={pad.left} y={pad.top} width={innerW} height={innerH}
              fill="transparent"
              tabIndex={0} role="button"
              aria-label="Net worth by day. Arrow keys move between days, Enter shows every account on that day."
              data-testid="networth-hit"
              onPointerMove={e => setHoverT(dayAt(e))}
              onPointerLeave={() => setHoverT(null)}
              onBlur={() => setHoverT(null)}
              // The day in the tooltip, not a second reading: click coordinates
              // are rounded and can land on the day next door. Touch has no hover.
              onClick={e => setOpenT(hoverT ?? dayAt(e))}
              onKeyDown={onChartKey}
            />
          </svg>
        )}

        {viewId === 'breakdown' && (
          <div className={styles.legend}>
            <span><span className={styles.legendDot} style={{ background: '#34d399' }} /> Assets</span>
            <span><span className={styles.legendDot} style={{ background: '#f87171' }} /> Liabilities</span>
          </div>
        )}
      </div>

      {flatItems.length > 0 && (
        <div className={styles.chartNote}>
          {flatItems.map(a => `${a.name} (${fmt(a.balance)})`).join(', ')}
          {flatItems.length === 1 ? ' has' : ' have'} no balance history, so today&rsquo;s value is used for every day.
        </div>
      )}

      {/* Hidden in demo mode, where the file's real figures would be on screen. */}
      {!privacyMode && tracked.length > 0 && (
        <NetWorthImport
          imported={storedImport}
          before={trackedFrom}
          joinValue={tracked[0].netWorth}
          knownLiabilities={knownLiabilities}
          onSave={data => { saveImport(data); if (data) setRangeId('all'); }}
          error={importError}
        />
      )}

      {/* Stat strip */}
      {stats && (
        <div className={styles.statGrid}>
          <div className={styles.statCard}>
            <div className={styles.statLabel}>Current</div>
            <div className={styles.statValue}>{fmt(stats.last.netWorth)}</div>
            <div className={styles.statSub}>{fmtDateShort(new Date(stats.last.t))}</div>
          </div>
          <div className={styles.statCard}>
            <div className={styles.statLabel}>Highest in range</div>
            <div className={styles.statValue}>{fmt(stats.hi.netWorth)}</div>
            <div className={styles.statSub}>{fmtDateShort(new Date(stats.hi.t))}</div>
          </div>
          <div className={styles.statCard}>
            <div className={styles.statLabel}>Lowest in range</div>
            <div className={styles.statValue}>{fmt(stats.lo.netWorth)}</div>
            <div className={styles.statSub}>{fmtDateShort(new Date(stats.lo.t))}</div>
          </div>
          <div className={styles.statCard}>
            <div className={styles.statLabel}>Average</div>
            <div className={styles.statValue}>{fmt(stats.avg)}</div>
            <div className={styles.statSub}>{filtered.length} days</div>
          </div>
        </div>
      )}

      {openIdx !== -1 && (
        <NetWorthDayModal
          t={openT}
          balances={balances}
          balanceHistory={balanceHistory}
          nicknames={accountNicknames}
          onStep={stepDay}
          imported={series[openIdx].imported ? imported : null}
          canPrev={openIdx > 0}
          canNext={openIdx < series.length - 1}
          onClose={closeDay}
        />
      )}
    </div>
  );
}

export default NetWorthPage;
