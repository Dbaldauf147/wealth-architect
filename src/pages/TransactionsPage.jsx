import { useState, useMemo, useRef, useEffect, useCallback, useDeferredValue, memo } from 'react';
import { useData, useDataActions } from '../contexts/DataContext';
import { normalizeDesc } from '../lib/categorize';
import {
  ALL_CATEGORIES, SUBCATEGORIES, CATEGORY_ICONS, getCategoryIcon, catColor, catBg, PALETTE,
} from '../lib/categories';
import { findRentCollisions, txnKey } from '../lib/rentDuplicates';
import { parseTxnDate } from '../lib/monthFor';
import { detectCardKey } from '../lib/cardRewards';
import { statementLookup, statementLabel, ordinal, txnKey as statementKey } from '../lib/statementWindows';
import { uncatOver20RecentCutoff, isUncatOver20Recent, countUncatOver20Recent } from '../lib/uncategorized';
import { matchAmazonOrders, describeAmazonMatch, amazonOrderUrl, itemSummary, amazonImportStalled } from '../lib/amazonOrders';
import CardChoiceModal from '../components/CardChoiceModal';
import WatchVendorModal from '../components/WatchVendorModal';
import { matchingWatchRules, watchRuleCounts, describeWatchRule } from '../lib/watchedVendors';
import styles from './TransactionsPage.module.css';

const TXN_TAB_PREF_KEY = 'wa.transactions.tab';
const TXN_TABS = [
  { id: 'transactions', label: 'Transactions', icon: 'receipt_long' },
  { id: 'categories', label: 'Categories', icon: 'category' },
  { id: 'flagged', label: 'Flagged', icon: 'flag' },
];

const PAGE_SIZE = 50;

function fmt(n) {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
  }).format(n);
}

// Stable empty array so non-editing rows receive a referentially constant prop
// (lets the memoized TransactionRow skip re-rendering on unrelated edits).
const EMPTY_ARR = [];

/* Well-spaced palette for pie slices — rotates hues widely so adjacent slices always differ */
const PIE_PALETTE = [
  '#0058be', '#ea580c', '#16a34a', '#d946ef', '#e8a317',
  '#0891b2', '#dc2626', '#7c3aed', '#65a30d', '#db2777',
  '#2563eb', '#f59e0b', '#059669', '#9333ea', '#b91c1c',
  '#0d9488', '#c026d3', '#84cc16', '#6366f1', '#f97316',
];

/* Preset swatches shown in the category color picker */
const COLOR_PICKER_PRESETS = [
  '#0058be', '#2563eb', '#0891b2', '#0d9488', '#059669',
  '#16a34a', '#65a30d', '#84cc16', '#e8a317', '#f59e0b',
  '#f97316', '#ea580c', '#dc2626', '#b91c1c', '#db2777',
  '#d946ef', '#c026d3', '#9333ea', '#7c3aed', '#6366f1',
  '#475569', '#1f2937', '#000000',
];

/* Deterministic color for a category name — same category → same color across bar & pie */
function pieColor(name) {
  if (typeof name !== 'string') return PIE_PALETTE[(name | 0) % PIE_PALETTE.length];
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
  return PIE_PALETTE[Math.abs(hash) % PIE_PALETTE.length];
}

const CHART_MODES = [
  { key: 'stacked', label: 'Stacked', icon: 'stacked_bar_chart' },
  { key: 'grouped', label: 'Grouped', icon: 'bar_chart' },
  { key: 'line', label: 'Line', icon: 'show_chart' },
  { key: 'area', label: 'Area', icon: 'area_chart' },
];

/* Smooth curve helper — monotone cubic spline for natural-looking lines */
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

const OTHER_AGGREGATE_KEY = '__OTHER_AGGREGATE__';
function displayCat(name) { return name === OTHER_AGGREGATE_KEY ? 'Other' : name; }
function SpendingChart({ months, topCategories, maxTotal, width = 900, height = 280, mode = 'stacked', onMonthClick, onSegmentClick, selectedMonth, colorFor: colorForProp = pieColor }) {
  const colorFor = name => name === OTHER_AGGREGATE_KEY ? '#94a3b8' : colorForProp(name);
  const [hoverIdx, setHoverIdx] = useState(null);
  const [hoverSeg, setHoverSeg] = useState(null); // { mi, ci, x, y }
  if (!months.length) return null;
  const pad = { top: 16, right: 12, bottom: 40, left: 50 };
  const chartW = width - pad.left - pad.right;
  const chartH = height - pad.top - pad.bottom;

  /* Compute per-category max for grouped mode */
  let yMax = maxTotal;
  if (mode === 'grouped') {
    let catMax = 0;
    for (const m of months) {
      for (const cat of topCategories) {
        if ((m.byCategory[cat] || 0) > catMax) catMax = m.byCategory[cat];
      }
    }
    yMax = catMax;
  }

  /* Auto-zoom: snap to nearest "nice" ceiling with 5% headroom */
  const raw = yMax * 1.05;
  const mag = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  let niceMax = mag * 10;
  for (const s of steps) {
    if (mag * s >= raw) { niceMax = mag * s; break; }
  }
  if (niceMax === 0) niceMax = 1000;
  const ticks = [0, niceMax * 0.25, niceMax * 0.5, niceMax * 0.75, niceMax];

  /* Shared helpers */
  const yPos = v => pad.top + chartH - (v / niceMax) * chartH;
  const slotW = chartW / months.length;
  const xCenter = mi => pad.left + (mi + 0.5) * slotW;

  /* Format y-axis values */
  const fmtAxis = t => {
    if (t === 0) return '$0';
    if (t >= 1000) return `$${(t / 1000).toFixed(t % 1000 === 0 ? 0 : 1)}k`;
    return `$${t}`;
  };

  /* Alternating column bands for visual rhythm */
  const bands = months.map((_, mi) => {
    if (mi % 2 === 0) return null;
    const x = pad.left + mi * slotW;
    return <rect key={`band-${mi}`} x={x} y={pad.top} width={slotW} height={chartH} fill="var(--color-text-tertiary)" opacity={0.03} />;
  });

  /* Gridlines + Y-axis */
  const grid = ticks.map((t, i) => {
    const y = yPos(t);
    return (
      <g key={i}>
        {t > 0 && (
          <line x1={pad.left} y1={y} x2={width - pad.right} y2={y}
            stroke="var(--color-text-tertiary)" strokeOpacity={0.25}
            strokeWidth={1} />
        )}
        <text x={pad.left - 8} y={y + 4} textAnchor="end" fontSize={10}
          fontWeight={t === 0 ? 600 : 400} fill="var(--color-text-tertiary)" fontFamily="var(--font-headline)">
          {fmtAxis(t)}
        </text>
      </g>
    );
  });

  /* Baseline axis */
  const baseline = (
    <line x1={pad.left} y1={yPos(0)} x2={width - pad.right} y2={yPos(0)}
      stroke="var(--color-text-tertiary)" strokeOpacity={0.3} strokeWidth={1} />
  );

  /* X-axis labels + interactive hover/click zones */
  const xLabels = months.map((m, mi) => {
    const showYear = mi === 0 || m.year !== months[mi - 1].year;
    const isHovered = hoverIdx === mi;
    const isSelected = selectedMonth === m.key;
    const monthTotal = topCategories.reduce((s, cat) => s + (m.byCategory[cat] || 0), 0);
    return (
      <g key={mi}>
        {/* Invisible click/hover zone covering the full column */}
        <rect
          x={pad.left + mi * slotW} y={pad.top} width={slotW} height={chartH}
          fill={isSelected ? 'var(--color-secondary)' : isHovered ? 'var(--color-text-primary)' : 'transparent'}
          opacity={isSelected ? 0.08 : isHovered ? 0.04 : 0}
          style={{ cursor: 'pointer' }}
          onMouseEnter={() => setHoverIdx(mi)}
          onMouseLeave={() => setHoverIdx(null)}
          onClick={() => onMonthClick && onMonthClick(m.key)}
        />
        {/* Hover tooltip */}
        {isHovered && (
          <g>
            <line x1={xCenter(mi)} y1={pad.top} x2={xCenter(mi)} y2={pad.top + chartH}
              stroke="var(--color-text-tertiary)" strokeOpacity={0.3} strokeWidth={1} strokeDasharray="4 3" />
            <rect x={xCenter(mi) - 52} y={pad.top - 2} width={104} height={20} rx={4}
              fill="var(--color-text-primary)" opacity={0.85} />
            <text x={xCenter(mi)} y={pad.top + 12} textAnchor="middle"
              fontSize={10} fontWeight={700} fill="#fff" fontFamily="var(--font-headline)">
              {monthTotal >= 1000 ? `$${(monthTotal / 1000).toFixed(1)}k` : `$${Math.round(monthTotal)}`} — {m.label} {m.year}
            </text>
          </g>
        )}
        {/* Month label */}
        <text x={xCenter(mi)} y={height - (showYear ? 18 : 8)} textAnchor="middle"
          fontSize={11} fontWeight={isSelected ? 700 : 400}
          fill={isSelected ? 'var(--color-secondary)' : 'var(--color-text-secondary)'}
          fontFamily="var(--font-headline)"
          style={{ cursor: 'pointer' }}
          onMouseEnter={() => setHoverIdx(mi)}
          onMouseLeave={() => setHoverIdx(null)}
          onClick={() => onMonthClick && onMonthClick(m.key)}>
          {m.label}
        </text>
        {showYear && (
          <text x={xCenter(mi)} y={height - 4} textAnchor="middle"
            fontSize={10} fontWeight={700} fill="var(--color-text-tertiary)">
            {m.year}
          </text>
        )}
      </g>
    );
  });

  const svgProps = {
    width: '100%',
    height,
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: 'xMidYMid meet',
    style: { display: 'block' },
    onMouseLeave: () => setHoverSeg(null),
  };

  /* Custom segment tooltip — category + amount + month, anchored next to the hovered bar */
  function renderSegTooltip() {
    if (!hoverSeg) return null;
    const { mi, ci, x, y, xRight } = hoverSeg;
    const m = months[mi];
    const cat = topCategories[ci];
    const val = (m && cat) ? (m.byCategory[cat] || 0) : 0;
    const label = `${displayCat(cat)} — ${fmt(val)}`;
    const sub = m ? `${m.label} ${m.year}` : '';
    const boxW = Math.max(120, label.length * 6.4, sub.length * 6.4);
    const boxH = 40;
    // Position to the right of the bar; flip to the left if it would overflow.
    const anchorRight = xRight != null ? xRight : x;
    const anchorLeft = xRight != null ? (2 * x - xRight) : x;
    let tx = anchorRight + 10;
    if (tx + boxW > width - 4) tx = anchorLeft - boxW - 10;
    if (tx < 4) tx = 4;
    let ty = y - boxH / 2;
    if (ty < 2) ty = 2;
    if (ty + boxH > height - 2) ty = height - 2 - boxH;
    return (
      <g style={{ pointerEvents: 'none' }}>
        <rect x={tx} y={ty} width={boxW} height={boxH} rx={6}
          fill="var(--color-text-primary)" opacity={0.94} />
        <circle cx={tx + 10} cy={ty + 14} r={4} fill={colorFor(cat)} />
        <text x={tx + 18} y={ty + 17} fontSize={11} fontWeight={700} fill="#fff" fontFamily="var(--font-headline)">
          {label}
        </text>
        <text x={tx + 10} y={ty + 31} fontSize={9.5} fill="rgba(255,255,255,0.7)">
          {sub}
        </text>
      </g>
    );
  }

  /* ── Stacked bars ── */
  if (mode === 'stacked') {
    const barW = Math.min(44, slotW * 0.65);
    return (
      <svg {...svgProps}>
        {bands}{grid}{baseline}
        {xLabels}
        {months.map((m, mi) => {
          const cx = xCenter(mi);
          let yOffset = 0;
          const totalVal = topCategories.reduce((s, cat) => s + (m.byCategory[cat] || 0), 0);
          const hoverInThisMonth = hoverSeg && hoverSeg.mi === mi;
          const segs = topCategories.map((cat, ci) => {
            const val = m.byCategory[cat] || 0;
            const barH = (val / niceMax) * chartH;
            const y = pad.top + chartH - yOffset - barH;
            yOffset += barH;
            const isTop = ci === topCategories.length - 1 || topCategories.slice(ci + 1).every(c => (m.byCategory[c] || 0) === 0);
            const isHovered = hoverSeg && hoverSeg.mi === mi && hoverSeg.ci === ci;
            return { cat, ci, val, barH, y, isTop, isHovered };
          });
          // Find topmost segment to use for hit-zone hover anchor
          const topSeg = segs.filter(s => s.val > 0).slice(-1)[0];
          return (
            <g key={mi} className="chart-bar-group" style={{ transition: 'opacity 0.15s' }}>
              {/* Wide invisible hit zone — rendered FIRST so it sits behind the segments.
                  Individual segment rects (drawn after) receive their own hover events; the
                  hit zone only fires when the cursor is over empty column space. */}
              {topSeg && (
                <rect x={cx - slotW / 2} y={pad.top} width={slotW} height={chartH}
                  fill="transparent" pointerEvents="all"
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={() => {
                    if (hoverSeg && hoverSeg.mi === mi) return;
                    setHoverSeg({ mi, ci: topSeg.ci, x: cx, y: topSeg.y + topSeg.barH / 2, xRight: cx + barW / 2 });
                  }}
                  onClick={() => onMonthClick && onMonthClick(m.key)}
                />
              )}
              {segs.map(({ cat, ci, val, barH, y, isTop, isHovered }) => {
                const sameCat = hoverSeg && hoverSeg.ci === ci;
                return (
                  <rect key={ci} x={cx - barW / 2} y={y} width={barW} height={Math.max(barH, 0)}
                    rx={isTop ? 4 : 0} fill={colorFor(cat)}
                    opacity={hoverSeg && !sameCat ? 0.25 : 0.95}
                    stroke={isHovered ? 'var(--color-text-primary)' : 'none'}
                    strokeWidth={isHovered ? 2 : 0}
                    style={{ cursor: 'pointer', transition: 'opacity 0.12s' }}
                    onMouseEnter={() => setHoverSeg({ mi, ci, x: cx, y: y + barH / 2, xRight: cx + barW / 2 })}
                    onClick={() => {
                      if (onSegmentClick) onSegmentClick(cat);
                      else if (onMonthClick) onMonthClick(m.key);
                    }}
                  />
                );
              })}
              {/* Per-segment amount labels — visible only for the hovered month, drawn for
                  any segment with at least a sliver of height so small subs still get a value. */}
              {hoverInThisMonth && segs.map(({ ci, val, barH, y }) => {
                if (val <= 0) return null;
                const label = val >= 1000 ? `$${(val / 1000).toFixed(1)}k` : `$${Math.round(val)}`;
                // If the segment is too short to fit text inside, render the label to the right of the bar.
                const fitsInside = barH >= 11;
                const tx = fitsInside ? cx : (cx + barW / 2 + 4);
                const ty = fitsInside ? (y + barH / 2 + 3) : (y + barH / 2 + 3);
                const anchor = fitsInside ? 'middle' : 'start';
                return (
                  <text key={`lbl-${ci}`} x={tx} y={ty} textAnchor={anchor}
                    fontSize={9.5} fontWeight={700}
                    fill={fitsInside ? '#fff' : 'var(--color-text-primary)'} fontFamily="var(--font-headline)"
                    style={{
                      pointerEvents: 'none',
                      paintOrder: 'stroke',
                      stroke: fitsInside ? 'rgba(0,0,0,0.45)' : 'rgba(255,255,255,0.85)',
                      strokeWidth: 2,
                      strokeLinejoin: 'round',
                    }}>
                    {label}
                  </text>
                );
              })}
              {/* Total label above bar */}
              {totalVal > 0 && (
                <text x={cx} y={pad.top + chartH - yOffset - 6} textAnchor="middle"
                  fontSize={8} fontWeight={600} fill="var(--color-text-tertiary)" fontFamily="var(--font-headline)">
                  {totalVal >= 1000 ? `$${(totalVal / 1000).toFixed(1)}k` : `$${Math.round(totalVal)}`}
                </text>
              )}
            </g>
          );
        })}
        {renderSegTooltip()}
      </svg>
    );
  }

  /* ── Grouped bars ── */
  if (mode === 'grouped') {
    const n = topCategories.length;
    const groupW = slotW * 0.8;
    const singleW = groupW / n;
    return (
      <svg {...svgProps}>
        {bands}{grid}{baseline}
        {xLabels}
        {months.map((m, mi) => {
          const cx = xCenter(mi);
          const groupStart = cx - groupW / 2;
          const hoverInThisMonth = hoverSeg && hoverSeg.mi === mi;
          // Invisible per-month hit zone so the user doesn't have to land on a thin bar
          const monthHit = (
            <rect key={`hit-${mi}`} x={cx - slotW / 2} y={pad.top} width={slotW} height={chartH}
              fill="transparent" pointerEvents="all"
              style={{ cursor: 'pointer' }}
              onMouseEnter={() => setHoverSeg({ mi, ci: 0, x: cx, y: pad.top + chartH / 2 })}
              onClick={() => onMonthClick && onMonthClick(m.key)}
            />
          );
          return (
            <g key={mi}>
              {monthHit}
              {topCategories.map((cat, ci) => {
                const val = m.byCategory[cat] || 0;
                const barH = (val / niceMax) * chartH;
                const bx = groupStart + ci * singleW + 0.5;
                const by = yPos(val);
                const w = Math.max(singleW - 1, 2);
                const isHovered = hoverSeg && hoverSeg.mi === mi && hoverSeg.ci === ci;
                const sameCat = hoverSeg && hoverSeg.ci === ci;
                return (
                  <rect key={ci} x={bx} y={by}
                    width={w} height={Math.max(barH, 0)}
                    rx={3} fill={colorFor(cat)}
                    opacity={hoverSeg && !sameCat ? 0.25 : 0.95}
                    stroke={isHovered ? 'var(--color-text-primary)' : 'none'}
                    strokeWidth={isHovered ? 2 : 0}
                    style={{ cursor: 'pointer', transition: 'opacity 0.12s' }}
                    onMouseEnter={() => setHoverSeg({ mi, ci, x: bx + singleW / 2, y: by + Math.max(barH, 0) / 2, xRight: bx + w })}
                    onClick={() => {
                      if (onSegmentClick) onSegmentClick(cat);
                      else if (onMonthClick) onMonthClick(m.key);
                    }}
                  />
                );
              })}
              {/* Per-bar amount labels — only the hovered month, drawn above each bar */}
              {hoverInThisMonth && topCategories.map((cat, ci) => {
                const val = m.byCategory[cat] || 0;
                if (val <= 0) return null;
                const bx = groupStart + ci * singleW + 0.5;
                const by = yPos(val);
                const label = val >= 1000 ? `$${(val / 1000).toFixed(1)}k` : `$${Math.round(val)}`;
                return (
                  <text key={`lbl-${ci}`} x={bx + singleW / 2} y={by - 3} textAnchor="middle"
                    fontSize={9} fontWeight={700} fill="var(--color-text-primary)" fontFamily="var(--font-headline)"
                    style={{ pointerEvents: 'none' }}>
                    {label}
                  </text>
                );
              })}
            </g>
          );
        })}
        {renderSegTooltip()}
      </svg>
    );
  }

  /* ── Line chart ── */
  if (mode === 'line') {
    return (
      <svg {...svgProps}>
        {bands}{grid}{baseline}
        {topCategories.map((cat, ci) => {
          const points = months.map((m, mi) => ({ x: xCenter(mi), y: yPos(m.byCategory[cat] || 0) }));
          const d = smoothPath(points);
          const dim = hoverSeg && hoverSeg.ci !== ci;
          return (
            <g key={ci} opacity={dim ? 0.3 : 1} style={{ transition: 'opacity 0.12s' }}>
              <path d={d} fill="none" stroke={colorFor(cat)} strokeWidth={2.5}
                strokeLinecap="round" strokeLinejoin="round" opacity={0.85} />
              {points.map((p, pi) => {
                const isHovered = hoverSeg && hoverSeg.mi === pi && hoverSeg.ci === ci;
                return (
                  <g key={pi}>
                    <circle cx={p.x} cy={p.y} r={10} fill={colorFor(cat)} opacity={0}
                      style={{ cursor: 'pointer' }}
                      onMouseEnter={() => setHoverSeg({ mi: pi, ci, x: p.x, y: p.y })}
                    />
                    <circle cx={p.x} cy={p.y} r={isHovered ? 5.5 : 4}
                      fill="#fff" stroke={colorFor(cat)} strokeWidth={isHovered ? 2.5 : 2}
                      style={{ transition: 'r 0.12s' }}
                    />
                  </g>
                );
              })}
            </g>
          );
        })}
        {xLabels}
        {renderSegTooltip()}
      </svg>
    );
  }

  /* ── Area chart ── */
  if (mode === 'area') {
    const base = pad.top + chartH;
    return (
      <svg {...svgProps}>
        {bands}{grid}{baseline}
        {[...topCategories].reverse().map((cat, ri) => {
          const ci = topCategories.length - 1 - ri;
          const points = months.map((m, mi) => ({ x: xCenter(mi), y: yPos(m.byCategory[cat] || 0) }));
          const lineD = smoothPath(points);
          const areaD = `${lineD} L ${points[points.length - 1].x} ${base} L ${points[0].x} ${base} Z`;
          const dim = hoverSeg && hoverSeg.ci !== ci;
          return (
            <g key={ci} opacity={dim ? 0.25 : 1} style={{ transition: 'opacity 0.12s' }}>
              <defs>
                <linearGradient id={`area-grad-${ci}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={colorFor(cat)} stopOpacity={0.35} />
                  <stop offset="100%" stopColor={colorFor(cat)} stopOpacity={0.05} />
                </linearGradient>
              </defs>
              <path d={areaD} fill={`url(#area-grad-${ci})`} />
              <path d={lineD} fill="none" stroke={colorFor(cat)} strokeWidth={2.5}
                strokeLinecap="round" strokeLinejoin="round" opacity={0.85} />
              {points.map((p, pi) => {
                const isHovered = hoverSeg && hoverSeg.mi === pi && hoverSeg.ci === ci;
                return (
                  <g key={pi}>
                    <circle cx={p.x} cy={p.y} r={10} fill={colorFor(cat)} opacity={0}
                      style={{ cursor: 'pointer' }}
                      onMouseEnter={() => setHoverSeg({ mi: pi, ci, x: p.x, y: p.y })}
                    />
                    {isHovered && (
                      <circle cx={p.x} cy={p.y} r={5} fill="#fff" stroke={colorFor(cat)} strokeWidth={2.5} />
                    )}
                  </g>
                );
              })}
            </g>
          );
        })}
        {xLabels}
        {renderSegTooltip()}
      </svg>
    );
  }

  return null;
}

function PieChart({ entries, total, size = 160, onSliceClick, highlightedNames, colorFor = pieColor }) {
  const [hoverIdx, setHoverIdx] = useState(null);
  if (!entries.length || total === 0) return null;
  const cx = size / 2;
  const cy = size / 2;
  const r = size / 2 - 4;
  const inner = r * 0.55;
  let currentAngle = -Math.PI / 2;
  const slices = entries.map((e, i) => {
    const pct = e.value / total;
    const angle = pct * Math.PI * 2;
    const startAngle = currentAngle;
    const endAngle = currentAngle + angle;
    currentAngle = endAngle;
    const midAngle = (startAngle + endAngle) / 2;
    const x1 = cx + r * Math.cos(startAngle);
    const y1 = cy + r * Math.sin(startAngle);
    const x2 = cx + r * Math.cos(endAngle);
    const y2 = cy + r * Math.sin(endAngle);
    const xi1 = cx + inner * Math.cos(startAngle);
    const yi1 = cy + inner * Math.sin(startAngle);
    const xi2 = cx + inner * Math.cos(endAngle);
    const yi2 = cy + inner * Math.sin(endAngle);
    const largeArc = angle > Math.PI ? 1 : 0;
    const d = `M ${x1} ${y1} A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2} L ${xi2} ${yi2} A ${inner} ${inner} 0 ${largeArc} 0 ${xi1} ${yi1} Z`;
    return { d, color: colorFor(e.name), name: e.name, pct, value: e.value, midAngle };
  });
  const hovered = hoverIdx != null ? slices[hoverIdx] : null;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} onMouseLeave={() => setHoverIdx(null)}>
      {slices.map((s, i) => {
        const isHighlighted = highlightedNames && highlightedNames.has(s.name);
        const filterDim = highlightedNames && highlightedNames.size > 0 && !isHighlighted;
        const hoverDim = hoverIdx != null && hoverIdx !== i;
        const opacity = filterDim ? 0.3 : hoverDim ? 0.5 : 1;
        return (
          <path
            key={i}
            d={s.d}
            fill={s.color}
            stroke="#fff"
            strokeWidth="1.5"
            opacity={opacity}
            style={{ cursor: onSliceClick ? 'pointer' : 'default', transition: 'opacity 0.15s' }}
            onMouseEnter={() => setHoverIdx(i)}
            onClick={() => onSliceClick && onSliceClick(s.name)}
          />
        );
      })}
      {hovered && (() => {
        const tx = cx + (inner + (r - inner) / 2) * Math.cos(hovered.midAngle);
        const ty = cy + (inner + (r - inner) / 2) * Math.sin(hovered.midAngle);
        const label = `${hovered.name}`;
        const valTxt = `${fmt(hovered.value)} · ${Math.round(hovered.pct * 100)}%`;
        const boxW = Math.max(label.length, valTxt.length) * 5.5 + 16;
        const boxH = 34;
        let bx = tx - boxW / 2;
        let by = ty - boxH - 6;
        if (bx < 2) bx = 2;
        if (bx + boxW > size - 2) bx = size - 2 - boxW;
        if (by < 2) by = ty + 6;
        return (
          <g style={{ pointerEvents: 'none' }}>
            <rect x={bx} y={by} width={boxW} height={boxH} rx={5}
              fill="var(--color-text-primary)" opacity={0.92} />
            <text x={bx + boxW / 2} y={by + 14} textAnchor="middle"
              fontSize={10} fontWeight={700} fill="#fff" fontFamily="var(--font-headline)">{label}</text>
            <text x={bx + boxW / 2} y={by + 27} textAnchor="middle"
              fontSize={9} fill="rgba(255,255,255,0.85)">{valTxt}</text>
          </g>
        );
      })()}
    </svg>
  );
}

function formatDate(dateStr) {
  if (!dateStr) return '';
  // A bare 2026-12-01 (what the date picker writes) is that day here, not UTC
  // midnight — which would show as Nov 30 in US time zones.
  const d = parseTxnDate(dateStr);
  if (!d) return dateStr;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

/* Coerce any date string into YYYY-MM-DD for <input type="date"> */
function toIsoDate(dateStr) {
  if (!dateStr) return '';
  // Already in ISO form
  if (/^\d{4}-\d{2}-\d{2}/.test(dateStr)) return dateStr.slice(0, 10);
  const d = new Date(dateStr);
  if (isNaN(d)) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}


/* Set the day a card's statement closes, which decides the Statement column
   for every charge on it. "Use the estimate" clears the override. */
function StatementDayModal({ account, accountName, card, setDay, onSave, onClose }) {
  const [day, setDayDraft] = useState(String(setDay || card.day || 1));
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const estimate = card.source === 'estimated'
    ? `Estimated from payments: the ${ordinal(card.day)} (it explains ${card.hits} of ${card.tested} payments to within a couple of dollars).`
    : card.source === 'set' && !setDay
      ? ''
      : setDay
        ? 'You set this. Clear it to go back to the estimate from payments.'
        : "Couldn't be estimated from this card's payments — look up the closing date on a statement.";
  return (
    <div
      onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}
      style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.45)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
    >
      <div role="dialog" aria-modal="true" aria-labelledby="stmt-day-title" data-testid="statement-day-modal"
        style={{ background: 'var(--color-surface)', borderRadius: 'var(--radius-xl)', boxShadow: 'var(--shadow-lg)', width: 'min(420px, 100%)', padding: 20 }}>
        <div id="stmt-day-title" style={{ fontFamily: 'var(--font-headline)', fontSize: 16, fontWeight: 700, marginBottom: 2 }}>Statement closing day</div>
        <div style={{ fontSize: 12.5, color: 'var(--color-text-tertiary)', marginBottom: 14, overflowWrap: 'anywhere' }} title={account}>{accountName}</div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5 }}>
          Closes on the
          <select value={day} onChange={e => setDayDraft(e.target.value)} aria-label="Closing day"
            style={{ padding: '5px 8px', borderRadius: 6, border: '1px solid rgba(198, 198, 205, 0.7)', fontSize: 13.5, background: 'var(--color-surface)' }}>
            {Array.from({ length: 31 }, (_, i) => i + 1).map(n => <option key={n} value={n}>{ordinal(n)}</option>)}
          </select>
          of each month
        </label>
        <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', marginTop: 10, lineHeight: 1.5 }}>
          {estimate} A charge lands on the first statement that closes on or after its date; in months without that day, the last day of the month.
        </div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16, flexWrap: 'wrap' }}>
          {setDay && (
            <button type="button" onClick={() => onSave(null)}
              style={{ marginRight: 'auto', background: 'none', border: 'none', color: 'var(--color-secondary)', fontWeight: 600, fontSize: 13, cursor: 'pointer' }}>
              Use the estimate
            </button>
          )}
          <button type="button" onClick={onClose}
            style={{ padding: '7px 14px', borderRadius: 8, border: '1px solid rgba(198, 198, 205, 0.7)', background: 'var(--color-surface)', fontWeight: 600, fontSize: 13, cursor: 'pointer' }}>
            Cancel
          </button>
          <button type="button" onClick={() => onSave(Number(day))}
            style={{ padding: '7px 14px', borderRadius: 8, border: 'none', background: 'var(--color-secondary)', color: '#fff', fontWeight: 600, fontSize: 13, cursor: 'pointer' }}>
            Save
          </button>
        </div>
      </div>
    </div>
  );
}

/* The Amazon order an Amazon row was joined to, read out of Gmail by
   api/amazon-email and matched on the exact amount (lib/amazonOrders.js) —
   the same join the phone's Review deck uses. Every Amazon charge reads
   "AMAZON MKTPL*…", so this line is what says which one it was. */
function AmazonOrderLine({ match, onOpen }) {
  const { order } = match;
  const items = itemSummary(order);
  const label = `${match.via === 'refund' ? 'Refund' : 'Order'} ${order.orderId}`;
  return (
    <div
      className={styles.amazonOrderLine}
      title="Show what the Amazon emails said"
      data-testid="amazon-order-line"
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}
    >
      <span className="material-symbols-outlined">package_2</span>
      <span className={styles.amazonOrderId}>{label}</span>
      {items && <span className={styles.amazonOrderItems}>· {items}</span>}
    </div>
  );
}

/* What the Amazon emails said about the order a charge was joined to. Only
   what api/amazon-email keeps is here: order number, totals, shipment and
   refund amounts, item names. The email itself is never stored, since the
   collection is readable without signing in. */
function AmazonOrderModal({ txn, match, charges, onClose }) {
  // The second click of a double-click lands on the backdrop that the first
  // one just opened; don't let it close the popup straight away.
  const settled = useRef(false);
  useEffect(() => {
    const t = setTimeout(() => { settled.current = true; }, 400);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const { order } = match;
  const url = amazonOrderUrl(order);
  const cents = x => Math.round(Math.abs(Number(x)) * 100);
  const own = cents(txn.amount);
  // The figure the charge was matched on, so it can be picked out below.
  const hit = (via, amount) => match.via === via && cents(amount) === own;
  const byDate = (a, b) => String(a.date || '').localeCompare(String(b.date || ''));
  const shipments = Object.values(order.shipments || {}).filter(s => Number(s?.total) > 0).sort(byDate);
  const refunds = Object.values(order.refunds || {}).filter(r => Number(r?.total) > 0).sort(byDate);
  const items = order.items || [];
  const figures = [
    ...(Number(order.total) > 0 ? [{ key: 'total', label: 'Order total', amount: order.total, date: order.orderDate, on: hit('order', order.total) || match.via === 'split' || match.via === 'grocery' }] : []),
    ...(Number(match.tip ?? order.tip) > 0 ? [{ key: 'tip', label: 'Tip (charged separately)', amount: match.tip ?? order.tip, on: match.via === 'tip' }] : []),
    ...shipments.map((s, i) => ({ key: `s${i}`, label: 'Shipment', amount: s.total, date: s.date, on: hit('shipment', s.total) })),
    ...refunds.map((r, i) => ({ key: `r${i}`, label: 'Refund', amount: r.total, date: r.date, on: hit('refund', r.total) })),
  ];
  const sectionHead = { fontSize: 11, fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--color-text-tertiary)', margin: '16px 0 6px' };
  const line = { display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 13.5, padding: '5px 0' };
  return (
    <div
      onMouseDown={e => { if (e.target === e.currentTarget && settled.current) onClose(); }}
      style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.45)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
    >
      <div role="dialog" aria-modal="true" aria-labelledby="amazon-order-title" data-testid="amazon-order-modal"
        style={{ background: 'var(--color-surface)', borderRadius: 'var(--radius-xl)', boxShadow: 'var(--shadow-lg)', width: 'min(460px, 100%)', maxHeight: 'calc(100vh - 32px)', overflowY: 'auto', padding: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="material-symbols-outlined" style={{ color: '#b45309', fontSize: 20 }}>package_2</span>
          <div id="amazon-order-title" style={{ fontFamily: 'var(--font-headline)', fontSize: 16, fontWeight: 700 }}>
            Amazon order {order.orderId}
          </div>
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--color-text-tertiary)', marginTop: 2 }}>
          {order.orderDate ? `Ordered ${formatDate(order.orderDate)} · ` : ''}from your Gmail
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginTop: 14, padding: '10px 12px', borderRadius: 10, background: 'rgba(180, 83, 9, 0.07)', fontSize: 13, lineHeight: 1.45 }}>
          <span className="material-symbols-outlined" style={{ fontSize: 16, color: '#b45309', marginTop: 1 }}>mark_email_read</span>
          <span>
            <strong>{fmt(txn.amount)}</strong> on {formatDate(txn.date)}: {describeAmazonMatch(match).replace(/ \(from Gmail\)$/, '')}.
          </span>
        </div>

        <div style={sectionHead}>Items</div>
        {items.length ? items.map((it, i) => (
          <div key={i} style={line}>
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{it.name}</span>
            {Number(it.price) > 0 && <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmt(it.price)}</span>}
          </div>
        )) : (
          <div style={{ fontSize: 13, color: 'var(--color-text-tertiary)' }}>The emails didn't name the items.</div>
        )}

        {figures.length > 0 && <>
          <div style={sectionHead}>Amounts in the emails</div>
          {figures.map(f => (
            <div key={f.key} style={{ ...line, fontWeight: f.on ? 700 : 400 }} data-matched={f.on ? 'true' : undefined}>
              <span>{f.label}{f.date ? <span style={{ color: 'var(--color-text-tertiary)', fontWeight: 400 }}> · {formatDate(f.date)}</span> : null}</span>
              <span style={{ fontVariantNumeric: 'tabular-nums', color: f.on ? '#b45309' : undefined }}>
                {f.label === 'Refund' ? '+' : ''}{fmt(f.amount)}{f.on ? ' ✓' : ''}
              </span>
            </div>
          ))}
        </>}

        {charges.length > 0 && <>
          <div style={sectionHead}>Card charges joined to this order</div>
          {charges.map(c => (
            <div key={c.transactionId} style={{ ...line, fontWeight: c.transactionId === txn.transactionId ? 700 : 400 }}>
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {formatDate(c.date)} · {c.description}
              </span>
              <span style={{ fontVariantNumeric: 'tabular-nums' }}>{c.amount >= 0 ? '+' : ''}{fmt(c.amount)}</span>
            </div>
          ))}
        </>}

        <div style={{ fontSize: 11.5, color: 'var(--color-text-tertiary)', marginTop: 14, lineHeight: 1.5 }}>
          Only the order number, amounts and item names are saved from Amazon's emails. The emails themselves stay in Gmail.
        </div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
          {url && (
            <a href={url} target="_blank" rel="noopener noreferrer"
              style={{ marginRight: 'auto', alignSelf: 'center', color: 'var(--color-secondary)', fontWeight: 600, fontSize: 13, textDecoration: 'none' }}>
              View on Amazon ↗
            </a>
          )}
          <button type="button" onClick={onClose}
            style={{ padding: '7px 14px', borderRadius: 8, border: '1px solid rgba(198, 198, 205, 0.7)', background: 'var(--color-surface)', fontWeight: 600, fontSize: 13, cursor: 'pointer' }}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

/* A double-click on a row opens the "right card?" popup — unless it landed on
   something the row already uses clicks for (inputs, the category and
   subcategory badges, rule chips, the date picker). Those all show a pointer
   cursor or are form controls, which is a truer test than a list of classes. */
function isRowChrome(el) {
  if (!(el instanceof Element)) return false;
  if (el.closest('input, select, textarea, button, a, label')) return true;
  return getComputedStyle(el).cursor === 'pointer';
}

// Memoized table row. Non-editing rows receive referentially stable props
// (editing-only state is null/empty unless this row is being edited), so a
// category edit — which only changes the edited transaction object — re-renders
// just that one row instead of the whole visible page.
const TransactionRow = memo(function TransactionRow({
  t, i, selectedIds, visibleColumns, categoryRules, subcategoryRules, transactionNotes, accountNicknames, editingId, editingSubId, newCategoryText, manageCategoriesMode, renamingCategory, renameText, showHiddenCategories, subSearchText, categoryOptions, hiddenCategoryList, transactions, dropdownRef, subDropdownRef, findMatchingRules, toggleSelect, setEditingRule, setEditingId, setNewCategoryText, setManageCategoriesMode, setRenamingCategory, setRenameText, setShowHiddenCategories, handleCategorySelect, removeCategoryRule, flashSaved, updateTransactionCategory, renameCategory, removeCategory, unhideCategory, setEditingSubId, setSubSearchText, handleSubcategorySelect, removeSubcategoryRule, addSubcategoryRule, updateTransactionDate, updateTransactionNote, setAccountNickname, toggleHideTransaction, splitTag, tagForSplit, untagSplit, onExplainCard, statement, onEditStatement, amazonMatch, onOpenAmazonOrder, watchMatches, onWatch,
}) {
  const icon = getCategoryIcon(t.category);
  const color = catColor(t.category || 'Uncategorized');
  const bg = catBg(t.category || 'Uncategorized');
  const { catRules: rowCatRules, subRules: rowSubRules } = findMatchingRules(t);
  // The hand-off to Rally is per-row and asynchronous, so the in-flight state
  // lives on the row: one slow POST must not freeze the other buttons on the
  // page, and the table shows fifty rows at a time.
  const [splitBusy, setSplitBusy] = useState(false);
  // Only a charge can be split — the bridge rejects income and zero outright —
  // and a row with no transaction ID has nothing Rally could key on.
  const canSplit = t.amount < 0 && !!t.transactionId;
  const splitFailed = !!splitTag?.error;
  const splitSending = splitBusy || !!splitTag?.sending;

  /* A tag that reached Rally toggles back off; a tag that did not gets retried,
     which is what the same state offers on the phone's Splits tab. Undoing an
     unsent one is a second click: retry first, then untag. */
  const onSplitClick = async () => {
    if (splitSending) return;
    if (splitTag && !splitFailed) {
      untagSplit(t.transactionId);
      flashSaved();
      return;
    }
    setSplitBusy(true);
    const res = await tagForSplit(t, {});
    setSplitBusy(false);
    if (res.ok) flashSaved();
  };
  return (
    <tr
      className={[selectedIds.has(t.transactionId) ? styles.selectedRow : '', watchMatches ? styles.flaggedRow : ''].filter(Boolean).join(' ')}
      onDoubleClick={e => {
        if (isRowChrome(e.target)) return;
        window.getSelection?.()?.removeAllRanges();
        onExplainCard(t);
      }}
    >
      <td>
        <input
          type="checkbox"
          className={styles.checkbox}
          checked={selectedIds.has(t.transactionId)}
          onChange={() => toggleSelect(t.transactionId)}
        />
      </td>
      {visibleColumns.has('merchant') && <td>
        <div className={styles.merchantCell}>
          <div
            className={styles.merchantIcon}
            style={{ background: bg, color }}
          >
            <span className="material-symbols-outlined">{icon}</span>
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              className={`${styles.merchantName} ${styles.merchantClickable}`}
              role="button"
              tabIndex={0}
              title={watchMatches ? `Watched vendor — ${watchMatches.map(r => r.note || describeWatchRule(r)).join('; ')}. Click to edit.` : 'Click to flag this vendor to watch'}
              onClick={() => onWatch(t)}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onWatch(t); } }}
            >
              {watchMatches && (
                <span className={`material-symbols-outlined ${styles.watchFlag}`} aria-label="Flagged">flag</span>
              )}
              {t.description}
            </div>
            <div className={styles.merchantSub}>
              {t.fullDescription && t.fullDescription !== t.description
                ? t.fullDescription.slice(0, 60)
                : t.category}
            </div>
            {amazonMatch && <AmazonOrderLine match={amazonMatch} onOpen={() => onOpenAmazonOrder(t)} />}
            <div
              style={{ display: 'flex', gap: 3, marginTop: 2, cursor: 'pointer', alignItems: 'center' }}
              onDoubleClick={e => {
                e.stopPropagation();
                const toCatItem = r => ({
                  index: categoryRules.indexOf(r),
                  pattern: r.description || '',
                  target: r.category || '',
                  sign: r.sign || '',
                  min: r.minAmount != null ? String(r.minAmount) : '',
                  max: r.maxAmount != null ? String(r.maxAmount) : '',
                });
                const toSubItem = r => ({
                  index: subcategoryRules.indexOf(r),
                  pattern: r.description || '',
                  target: r.subcategory || '',
                  sign: r.sign || '',
                  min: r.minAmount != null ? String(r.minAmount) : '',
                  max: r.maxAmount != null ? String(r.maxAmount) : '',
                });
                const catItems = rowCatRules.map(toCatItem);
                const subItems = rowSubRules.map(toSubItem);
                setEditingRule({
                  catRules: catItems,
                  subRules: subItems,
                  _origCatIdxs: catItems.map(r => r.index).filter(i => i >= 0),
                  _origSubIdxs: subItems.map(r => r.index).filter(i => i >= 0),
                  txnDescription: t.description,
                  txnCategory: t.category || '',
                  txnSubcategory: t.subcategory || '',
                });
              }}
              title="Double-click to manage auto-categorization rules"
            >
              <span
                className="material-symbols-outlined"
                style={{ fontSize: 13, color: rowCatRules.length ? 'var(--color-secondary, #0058be)' : 'var(--color-text-tertiary)', opacity: rowCatRules.length ? 1 : 0.4 }}
              >auto_fix_high</span>
              {rowCatRules.length > 1 && (
                <span style={{ fontSize: 9.5, color: 'var(--color-secondary, #0058be)', fontWeight: 700, lineHeight: 1 }}>×{rowCatRules.length}</span>
              )}
              <span
                className="material-symbols-outlined"
                style={{ fontSize: 13, color: rowSubRules.length ? '#7c3aed' : 'var(--color-text-tertiary)', opacity: rowSubRules.length ? 1 : 0.4, marginLeft: 1 }}
              >bookmark</span>
              {rowSubRules.length > 1 && (
                <span style={{ fontSize: 9.5, color: '#7c3aed', fontWeight: 700, lineHeight: 1 }}>×{rowSubRules.length}</span>
              )}
            </div>
          </div>
        </div>
      </td>}
      {visibleColumns.has('description') && <td className={`${styles.institutionCell} ${styles.merchantClickable}`} title={`${t.fullDescription || t.description}\n\nClick to flag this vendor to watch`} onClick={() => onWatch(t)}>
        {t.fullDescription || t.description}
      </td>}
      {visibleColumns.has('category') && <td style={{ position: 'relative', overflow: 'visible' }}>
        <span
          className={styles.categoryBadge}
          style={{ background: bg, color, cursor: 'pointer' }}
          title="Click to change category"
          onClick={() => setEditingId(editingId === (t.transactionId || i) ? null : (t.transactionId || i))}
        >
          {t.category || 'Uncategorized'}
          <span className="material-symbols-outlined" style={{ fontSize: 12, marginLeft: 2 }}>edit</span>
        </span>
        {editingId === (t.transactionId || i) && (() => {
          const { catRule, subRule } = findMatchingRules(t);
          const catRuleIdx = catRule ? categoryRules.indexOf(catRule) : -1;
          return (
          <div className={styles.categoryDropdown} ref={dropdownRef}>
            <div style={{ display: 'flex', alignItems: 'center', borderBottom: 'var(--border-ghost)' }}>
              <input
                className={styles.categorySearch}
                type="text"
                placeholder={manageCategoriesMode ? 'Manage categories' : 'Search or type new...'}
                value={newCategoryText}
                onChange={e => setNewCategoryText(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && newCategoryText.trim() && !manageCategoriesMode) {
                    handleCategorySelect(t, i, newCategoryText.trim());
                  }
                }}
                disabled={manageCategoriesMode}
                style={{ borderBottom: 'none', flex: 1 }}
                autoFocus
              />
              <button
                type="button"
                title={manageCategoriesMode ? 'Done' : 'Manage categories'}
                onClick={() => {
                  setManageCategoriesMode(v => !v);
                  setRenamingCategory(null);
                  setRenameText('');
                  setShowHiddenCategories(false);
                }}
                style={{
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  padding: '6px 10px',
                  color: manageCategoriesMode ? 'var(--color-secondary, #0058be)' : 'var(--color-text-tertiary)',
                  display: 'flex',
                  alignItems: 'center',
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
                  {manageCategoriesMode ? 'check' : 'settings'}
                </span>
              </button>
            </div>
            {!manageCategoriesMode && catRule && (
              <div style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                padding: '6px 12px',
                fontSize: 11.5,
                background: 'rgba(0, 88, 190, 0.06)',
                borderBottom: 'var(--border-ghost)',
                color: 'var(--color-secondary, #0058be)',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className="material-symbols-outlined" style={{ fontSize: 14 }}>auto_fix_high</span>
                  <span>Rule: <strong>"{catRule.description}"</strong> → {catRule.category}</span>
                </div>
                <button
                  type="button"
                  title="Remove rule"
                  onClick={() => { removeCategoryRule(catRuleIdx); flashSaved(); }}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 2, color: '#ba1a1a', display: 'flex' }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: 14 }}>close</span>
                </button>
              </div>
            )}
            {!manageCategoriesMode && t.category && (
              <div
                className={styles.categoryOption}
                style={{ color: '#ba1a1a' }}
                onClick={() => {
                  updateTransactionCategory(t.transactionId, i, '');
                  flashSaved();
                  setEditingId(null);
                  setNewCategoryText('');
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>close</span>
                Clear category
              </div>
            )}
            {!manageCategoriesMode && newCategoryText.trim() && !categoryOptions.some(c => c.toLowerCase() === newCategoryText.trim().toLowerCase()) && (
              <div
                className={styles.categoryOption}
                style={{ color: '#0058be', fontWeight: 600 }}
                onClick={() => handleCategorySelect(t, i, newCategoryText.trim())}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>add</span>
                Create "{newCategoryText.trim()}"
              </div>
            )}
            {categoryOptions
              .filter(cat => manageCategoriesMode || !newCategoryText || cat.toLowerCase().includes(newCategoryText.toLowerCase()))
              .map(cat => (
              <div
                key={cat}
                className={`${styles.categoryOption} ${cat === t.category && !manageCategoriesMode ? styles.categoryOptionActive : ''}`}
                onClick={() => {
                  if (manageCategoriesMode) return;
                  handleCategorySelect(t, i, cat);
                }}
                style={manageCategoriesMode ? { cursor: 'default' } : undefined}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 14, color: catColor(cat) }}>
                  {getCategoryIcon(cat)}
                </span>
                {renamingCategory === cat ? (
                  <input
                    type="text"
                    value={renameText}
                    autoFocus
                    onChange={e => setRenameText(e.target.value)}
                    onClick={e => e.stopPropagation()}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        const newName = renameText.trim();
                        if (newName && newName !== cat) renameCategory(cat, newName);
                        setRenamingCategory(null);
                        setRenameText('');
                      } else if (e.key === 'Escape') {
                        setRenamingCategory(null);
                        setRenameText('');
                      }
                    }}
                    onBlur={() => {
                      const newName = renameText.trim();
                      if (newName && newName !== cat) renameCategory(cat, newName);
                      setRenamingCategory(null);
                      setRenameText('');
                    }}
                    style={{
                      flex: 1,
                      border: '1px solid var(--color-secondary, #0058be)',
                      borderRadius: 4,
                      padding: '2px 6px',
                      fontSize: 12.5,
                      fontFamily: 'var(--font-body)',
                      outline: 'none',
                    }}
                  />
                ) : (
                  <span style={{ flex: 1 }}>{cat}</span>
                )}
                {manageCategoriesMode && renamingCategory !== cat && (
                  <>
                    <button
                      type="button"
                      title="Rename"
                      onClick={e => {
                        e.stopPropagation();
                        setRenamingCategory(cat);
                        setRenameText(cat);
                      }}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 2, color: 'var(--color-text-tertiary)', display: 'flex' }}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: 14 }}>edit</span>
                    </button>
                    <button
                      type="button"
                      title="Remove"
                      onClick={e => {
                        e.stopPropagation();
                        const count = (transactions || []).filter(tx => (tx.category || '') === cat).length;
                        const msg = count > 0
                          ? `Remove "${cat}"? ${count} transaction${count === 1 ? '' : 's'} will be set to Uncategorized.`
                          : `Remove "${cat}"?`;
                        if (window.confirm(msg)) removeCategory(cat, '');
                      }}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 2, color: '#ba1a1a', display: 'flex' }}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: 14 }}>delete</span>
                    </button>
                  </>
                )}
              </div>
            ))}
            {manageCategoriesMode && hiddenCategoryList.length > 0 && (
              <>
                <div
                  onClick={() => setShowHiddenCategories(v => !v)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 6,
                    padding: '8px 12px',
                    fontSize: 11.5,
                    color: 'var(--color-text-tertiary)',
                    cursor: 'pointer',
                    borderTop: 'var(--border-ghost)',
                    textTransform: 'uppercase',
                    letterSpacing: 0.5,
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: 14 }}>
                    {showHiddenCategories ? 'expand_less' : 'expand_more'}
                  </span>
                  Hidden ({hiddenCategoryList.length})
                </div>
                {showHiddenCategories && hiddenCategoryList.map(cat => (
                  <div key={`hidden-${cat}`} className={styles.categoryOption} style={{ opacity: 0.7, cursor: 'default' }}>
                    <span className="material-symbols-outlined" style={{ fontSize: 14, color: catColor(cat) }}>
                      {getCategoryIcon(cat)}
                    </span>
                    <span style={{ flex: 1, textDecoration: 'line-through' }}>{cat}</span>
                    <button
                      type="button"
                      title="Restore"
                      onClick={e => { e.stopPropagation(); unhideCategory(cat); }}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 2, color: 'var(--color-secondary, #0058be)', display: 'flex' }}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: 14 }}>undo</span>
                    </button>
                  </div>
                ))}
              </>
            )}
          </div>
          );
        })()}
      </td>}
      {visibleColumns.has('subcategory') && <td style={{ position: 'relative', overflow: 'visible' }}>
        {(() => {
          const subKey = t.transactionId || i;
          const isEditingSub = editingSubId === subKey;
          // Only the open subcategory editor needs the full subcategory
          // list (which scans every transaction) and the matching rule.
          // Computing these for every row was O(rows × transactions) of
          // wasted work on each render.
          let allSubs = [];
          let subRule = null;
          let subRuleIdx = -1;
          if (isEditingSub) {
            const subs = SUBCATEGORIES[t.category] || [];
            allSubs = [...new Set([...subs, ...(transactions || []).filter(tx => tx.category === t.category && tx.subcategory).map(tx => tx.subcategory)])].sort();
            subRule = findMatchingRules(t).subRule;
            subRuleIdx = subRule ? subcategoryRules.indexOf(subRule) : -1;
          }
          return (
            <>
              <span
                className={styles.subcategoryBadge}
                onClick={() => { setEditingSubId(editingSubId === subKey ? null : subKey); setSubSearchText(''); }}
                title="Click to set subcategory"
              >
                {t.subcategory || '—'}
                <span className="material-symbols-outlined" style={{ fontSize: 11, marginLeft: 2 }}>edit</span>
              </span>
              {editingSubId === subKey && (
                <div className={styles.categoryDropdown} ref={subDropdownRef}>
                  <input
                    className={styles.categorySearch}
                    type="text"
                    placeholder="Search or type new..."
                    value={subSearchText}
                    onChange={e => setSubSearchText(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && subSearchText.trim()) {
                        handleSubcategorySelect(t, subSearchText.trim());
                      }
                    }}
                    autoFocus
                  />
                  {subRule && (
                    <div style={{
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                      padding: '6px 12px',
                      fontSize: 11.5,
                      background: 'rgba(0, 88, 190, 0.06)',
                      borderBottom: 'var(--border-ghost)',
                      color: 'var(--color-secondary, #0058be)',
                    }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span className="material-symbols-outlined" style={{ fontSize: 14 }}>auto_fix_high</span>
                        <span>Rule: <strong>"{subRule.description}"</strong> → {subRule.subcategory}</span>
                      </div>
                      <button
                        type="button"
                        title="Remove rule"
                        onClick={() => { removeSubcategoryRule(subRuleIdx); flashSaved(); }}
                        style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 2, color: '#ba1a1a', display: 'flex' }}
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: 14 }}>close</span>
                      </button>
                    </div>
                  )}
                  {t.subcategory && (
                    <div
                      className={styles.categoryOption}
                      style={{ color: '#ba1a1a' }}
                      onClick={() => handleSubcategorySelect(t, '')}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: 14 }}>close</span>
                      Clear subcategory
                    </div>
                  )}
                  {subSearchText.trim() && !allSubs.some(s => s.toLowerCase() === subSearchText.trim().toLowerCase()) && (
                    <div
                      className={styles.categoryOption}
                      style={{ color: '#0058be', fontWeight: 600 }}
                      onClick={() => handleSubcategorySelect(t, subSearchText.trim())}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: 14 }}>add</span>
                      Create "{subSearchText.trim()}"
                    </div>
                  )}
                  {allSubs
                    .filter(s => !subSearchText || s.toLowerCase().includes(subSearchText.toLowerCase()))
                    .map(sub => (
                    <div
                      key={sub}
                      className={`${styles.categoryOption} ${sub === t.subcategory ? styles.categoryOptionActive : ''}`}
                    >
                      <span
                        style={{ flex: 1, cursor: 'pointer' }}
                        onClick={() => handleSubcategorySelect(t, sub)}
                      >
                        {sub}
                      </span>
                      <button
                        className={styles.ruleSmallBtn}
                        title="Apply to all matching + create rule"
                        onClick={e => {
                          e.stopPropagation();
                          addSubcategoryRule(t.description, sub);
                          flashSaved();
                          setEditingSubId(null);
                          setSubSearchText('');
                        }}
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: 13 }}>auto_fix_high</span>
                        + Rule
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </>
          );
        })()}
      </td>}
      {visibleColumns.has('amount') && <td>
        <span className={t.amount >= 0 ? styles.amountCredit : styles.amountDebit}>
          {t.amount >= 0 ? '+' : ''}{fmt(t.amount)}
        </span>
        {amazonMatch && (
          <span
            className={`material-symbols-outlined ${styles.amazonMatchFlag}`}
            title={describeAmazonMatch(amazonMatch)}
            aria-label={describeAmazonMatch(amazonMatch)}
            data-testid="amazon-match-flag"
            role="button"
            onClick={() => onOpenAmazonOrder(t)}
          >mark_email_read</span>
        )}
      </td>}
      {visibleColumns.has('date') && <td className={styles.dateCell}>
        {(() => {
          const isoVal = toIsoDate(t.date);
          // The shared helper rather than a second copy of the format, and off
          // the *original* date where one exists: a row already carrying an
          // override shows its new date, but the raw row this is looked up
          // against still has the old one. Building the key from what's on
          // screen would file the second edit under a key nothing reads, so
          // moving a date twice would silently stop working after the first.
          const overrideKey = txnKey(t);
          const isOverridden = !!t.originalDate && t.originalDate !== t.date;
          const tooltip = isOverridden
            ? `Original: ${formatDate(t.originalDate)}\nClick to edit (current: ${formatDate(t.date)})`
            : `Click to edit date (current: ${formatDate(t.date)})`;
          return (
            <span style={{ display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap' }}>
            <label
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', position: 'relative', padding: '2px 4px', borderRadius: 4 }}
              title={tooltip}
              onClick={e => {
                const input = e.currentTarget.querySelector('input[type="date"]');
                if (input && typeof input.showPicker === 'function') {
                  e.preventDefault();
                  try { input.showPicker(); } catch {}
                }
              }}
            >
              <span style={isOverridden ? { borderBottom: '1px dotted var(--color-text-tertiary)' } : undefined}>
                {formatDate(t.date) || '—'}
              </span>
              {/* A moved date gets the reset button below in this icon's place. */}
              {!isOverridden && (
                <span className="material-symbols-outlined" style={{ fontSize: 12, color: 'var(--color-text-tertiary)' }}>edit_calendar</span>
              )}
              <input
                type="date"
                value={isoVal}
                onChange={e => {
                  if (!e.target.value) return;
                  updateTransactionDate(t.transactionId, e.target.value, overrideKey);
                  flashSaved();
                }}
                style={{
                  position: 'absolute',
                  inset: 0,
                  opacity: 0,
                  width: '100%',
                  height: '100%',
                  cursor: 'pointer',
                  colorScheme: 'light',
                }}
                tabIndex={-1}
              />
            </label>
            {isOverridden && (
              // Back to the day it posted. Stored as an override of that same
              // date rather than cleared, so the phone's "which month is this
              // for?" counts it as answered and doesn't ask again.
              <button
                type="button"
                className={styles.dateReset}
                title={`Reset to the date it posted: ${formatDate(t.originalDate)}`}
                aria-label={`Reset date to ${formatDate(t.originalDate)}`}
                data-testid="txn-date-reset"
                onClick={() => { updateTransactionDate(t.transactionId, t.originalDate, overrideKey); flashSaved(); }}
              >
                <span className="material-symbols-outlined">history</span>
              </button>
            )}
            </span>
          );
        })()}
      </td>}
      {visibleColumns.has('notes') && <td>
        <input
          type="text"
          className={styles.noteInput}
          value={transactionNotes[t.transactionId] || ''}
          placeholder="Add note..."
          onChange={e => updateTransactionNote(t.transactionId, e.target.value)}
        />
      </td>}
      {visibleColumns.has('institution') && <td className={styles.institutionCell}>{t.institution}</td>}
      {visibleColumns.has('account') && <td>
        <div className={styles.accountCell}>
          <div className={styles.accountDot} style={{ background: catColor(t.account || 'Unknown') }} />
          <input
            type="text"
            className={styles.noteInput}
            value={accountNicknames[t.account] || ''}
            placeholder={t.account}
            title={`Original: ${t.account}`}
            onChange={e => setAccountNickname(t.account, e.target.value)}
          />
        </div>
      </td>}
      {visibleColumns.has('statement') && <td className={styles.statementCell}>
        {statement && (
          <button
            type="button"
            className={styles.statementBtn}
            title={`${statement.title} Click to change the closing day.`}
            onClick={() => onEditStatement(t.account)}
          >
            <div className={statement.muted ? styles.statementMuted : styles.statementMain}>{statement.main}</div>
            {statement.sub && <div className={styles.statementSub}>{statement.sub}</div>}
          </button>
        )}
      </td>}
      <td>
        <div className={styles.rowActions}>
          {canSplit && (
            <button
              className={[
                styles.splitBtn,
                splitTag && !splitFailed ? styles.splitBtnOn : '',
                splitFailed ? styles.splitBtnFailed : '',
              ].filter(Boolean).join(' ')}
              title={splitFailed
                ? 'Tagged to split — not sent to Rally yet. Click to retry.'
                : splitTag
                  ? 'Splitting in Rally — click to undo'
                  : 'Split with Rally'}
              aria-pressed={!!splitTag}
              disabled={splitSending}
              onClick={onSplitClick}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
                {splitSending ? 'progress_activity'
                  : splitFailed ? 'sync_problem'
                    : splitTag ? 'group' : 'call_split'}
              </span>
            </button>
          )}
          <button
            className={styles.hideBtn}
            title="Hide from reporting"
            onClick={() => { toggleHideTransaction(t.transactionId); flashSaved(); }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: 16 }}>visibility_off</span>
          </button>
        </div>
      </td>
    </tr>
  );
});

/* A month of rent, as a bar.

   The clash and its neighbours are the whole argument: "two payments in
   December" says nothing about whether the hole is in November or January, and
   that is what decides between pushing the later payment forward and dragging
   the earlier one back. A run of months makes the doubled bar and the empty one
   obvious at a glance, which a paragraph never did.

   The doubled bar is drawn in two pieces — what stays and what the button would
   move — and the month it would land in carries a dashed ghost of the same
   amount, so the proposal is a shape rather than a sentence. */
function RentBar({ month, collision, scale, money, showYear }) {
  const isCollision = month.role === 'collision';
  const isTarget = month.role === 'after';
  const moving = collision.suggestedDate ? collision.moveAmount : 0;
  const staying = isCollision ? Math.max(month.total - moving, 0) : month.total;
  const ghost = isTarget ? moving : 0;
  const pct = (v) => `${Math.max(0, (v / scale) * 100)}%`;
  // Which piece is on top, so only the data end gets rounded corners.
  const top = ghost > 0 ? 'ghost' : (isCollision && moving > 0) ? 'moving' : 'fill';

  // The bar is the shape; the hover carries the detail a shape can't — which
  // payments, on what days, described how. That is what exposes a false
  // positive: a parking reimbursement caught by the word "rent" is only
  // recognisable by what it says.
  const title = [
    `${month.label} — ${money(month.total)}`,
    ...month.payments.map(p => `${formatDate(p.date)}   ${money(p.amount)}   ${p.description || ''}`.trim()),
    month.payments.length ? '' : 'no rent credited',
  ].filter(Boolean).join('\n');

  const [y, m] = month.key.split('-');
  const short = new Date(Date.UTC(Number(y), Number(m) - 1, 1))
    .toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });

  return (
    <div className={styles.rentBarCol} title={title}>
      <div className={styles.rentBarStack}>
        {/* Every month carries its figure, so a gap next door reads as a
            number and not just a short bar. The collision's stays the loud one. */}
        <div className={`${styles.rentBarValue} ${isCollision ? '' : styles.rentBarValueQuiet}`}>
          {money(month.total)}
        </div>
        {ghost > 0 && (
          <div
            className={`${styles.rentBarGhost} ${top === 'ghost' ? styles.rentBarTop : ''}`}
            style={{ height: pct(ghost) }}
          />
        )}
        {isCollision && moving > 0 && (
          <div
            className={`${styles.rentBarMoving} ${top === 'moving' ? styles.rentBarTop : ''}`}
            style={{ height: pct(moving) }}
          />
        )}
        {staying > 0 ? (
          <div
            className={[
              styles.rentBarFill,
              isCollision ? styles.rentBarFillCollision : '',
              top === 'fill' ? styles.rentBarTop : '',
            ].filter(Boolean).join(' ')}
            style={{ height: pct(staying) }}
          />
        ) : ghost > 0 ? null : (
          // A month with no rent in it is the point of the chart, not a gap in
          // it — a hairline on the baseline says "measured, and it was zero".
          // Skipped under the ghost, which would otherwise float off the axis.
          <div className={styles.rentBarEmpty} />
        )}
      </div>
      <div className={`${styles.rentBarLabel} ${isCollision ? styles.rentBarLabelCollision : ''}`}>
        {showYear ? `${short} '${String(y).slice(2)}` : short}
      </div>
    </div>
  );
}

/**
 * Two rent payments credited to one month.
 *
 * Shown rather than fixed, because the same data has two readings: a payment
 * that drifted across a month boundary wants moving, and two tenants — or a
 * tenant clearing arrears — is genuinely two payments and must be left alone.
 */
/* The Gmail import runs as the user's own Apps Script, which Vercel can't see
   or restart. When its hourly trigger is missing or failing, new Amazon
   charges just stop getting orders, so say so here, where that shows. */
function AmazonImportNotice({ stall }) {
  const last = new Date(stall.lastImport).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return (
    <div className={styles.amazonImportNotice} role="status" data-testid="amazon-import-notice">
      <span className="material-symbols-outlined" style={{ fontSize: 17 }}>mail_lock</span>
      <div>
        <strong>Amazon email import has stopped.</strong>{' '}
        No orders have come in from Gmail since {last}, but {stall.missed} Amazon
        charge{stall.missed === 1 ? ' has' : 's have'} posted since. Open the
        "Amazon to Wealth Architect" project at{' '}
        <a href="https://script.google.com/home" target="_blank" rel="noopener noreferrer">script.google.com</a>{' '}
        and run <code>sync</code> once: it catches up and reinstalls its hourly trigger.
        If it errors, the project's Executions page says why.
      </div>
    </div>
  );
}

function RentCollisionNotice({ collisions, onMove, onDismiss }) {
  if (!collisions.length) return null;

  const money = (n) => new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD', maximumFractionDigits: 0,
  }).format(Number(n) || 0);

  return (
    <div className={styles.rentNotices}>
      {collisions.map(c => {
        // Headroom above the tallest bar so the value label and the usual-rent
        // line have somewhere to sit.
        const peak = Math.max(
          ...c.series.map(m => m.total + (m.role === 'after' ? c.moveAmount : 0)),
          c.typical || 0,
          1,
        );
        const scale = peak * 1.22;

        return (
          <div key={c.key} className={styles.rentNotice}>
            <div className={styles.rentNoticeHead}>
              <span className="material-symbols-outlined" style={{ fontSize: 17 }}>event_repeat</span>
              {c.payments.length} rent payments land in {c.month}
              <span className={styles.rentNoticeFigure}>
                {money(c.total)}
                {c.typical ? ` vs ${money(c.typical)} usual` : ''}
              </span>
            </div>

            <div className={styles.rentPlot}>
              {c.typical > 0 && (
                <div
                  className={styles.rentTypicalLine}
                  style={{ bottom: `${(c.typical / scale) * 100}%` }}
                >
                  <span className={styles.rentTypicalLabel}>usual {money(c.typical)}</span>
                </div>
              )}
              {c.series.map((m, i) => (
                <RentBar
                  key={m.key}
                  month={m}
                  collision={c}
                  scale={scale}
                  money={money}
                  showYear={i === 0 || m.key.endsWith('-01')}
                />
              ))}
            </div>

            <div className={styles.rentPayments}>
              {c.payments.map(p => {
                const leaving = p === c.later && !!c.suggestedDate;
                return (
                  <span
                    key={txnKey(p)}
                    className={`${styles.rentPaymentChip} ${leaving ? styles.rentPaymentChipMoving : ''}`}
                  >
                    <span className={styles.rentPaymentDate}>{formatDate(p.date)}</span>
                    <span className={styles.rentPaymentAmount}>{money(p.amount)}</span>
                    <span className={styles.rentPaymentDesc}>{p.description || '—'}</span>
                    {leaving && (
                      <span className="material-symbols-outlined" style={{ fontSize: 13 }}>east</span>
                    )}
                  </span>
                );
              })}
            </div>

            <div className={styles.rentActions}>
              <button
                type="button"
                className={styles.rentMoveBtn}
                onClick={() => onMove(c)}
                disabled={!c.suggestedDate}
                title={`Credits this payment to ${c.suggestedMonth} instead, keeping the same day of the month. If it is the earlier payment that arrived late, edit its date in the table below instead.`}
              >
                Move {formatDate(c.later.date)} → {formatDate(c.suggestedDate)}
              </button>
              <button
                type="button"
                className={styles.rentKeepBtn}
                onClick={() => onDismiss(c.key)}
                title={`Two tenants, or a tenant clearing arrears, is genuinely two payments. ${c.month} stays as it is and this warning does not come back.`}
              >
                These are both real
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function TransactionsPage() {
  const { transactions, analytics, loading, categoryRules, subcategoryRules, customCategories, hiddenCategories, transactionNotes, splitTags, accountNicknames, accountNumbers, accountGroups, hiddenTransactions, hiddenCount, organizedCategories, incomeCategories, savedTxnViews: savedViews, chartHiddenCats, chartHiddenSubs, columnWidths, categoryColors, visibleColumns: visibleColumnsRaw, activeTxnView: activeViewName, showAccounts, pareto8020View, rentDupeDismissed, cardPromos, promoTags, cardMap, statementCloseDays, amazonOrders, watchedVendors } = useData();
  const { updateTransactionCategory, updateTransactionSubcategory, updateTransactionDate, bulkUpdateCategoryByIds, addCategoryRule, removeCategoryRule, updateCategoryRule, addSubcategoryRule, removeSubcategoryRule, updateSubcategoryRule, addCustomCategory, renameCategory, removeCategory, unhideCategory, updateTransactionNote, setAccountNickname, getMatchCount, toggleHideTransaction, tagForSplit, untagSplit, setCategoryBucket, saveTxnView, deleteTxnView, updateTxnView, setChartHiddenCats, setChartHiddenSubs, setColumnWidths, setCategoryColor, resetCategoryColor, setVisibleColumns, setActiveTxnView, setShowAccounts, setPareto8020View, dismissRentCollision, setPromoTagForTransactions, setStatementCloseDay, setWatchedVendors } = useDataActions();
  // Run over every transaction, not the filtered view — a rent clash is a fact
  // about the ledger and shouldn't disappear because the search box is narrow.
  const rentCollisions = useMemo(
    () => findRentCollisions(transactions, (k) => rentDupeDismissed.has(k)),
    [transactions, rentDupeDismissed],
  );
  const [editingSubId, setEditingSubId] = useState(null);
  const [subSearchText, setSubSearchText] = useState('');
  const subDropdownRef = useRef(null);
  const [activeAccount, setActiveAccount] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [page, setPage] = useState(0);
  const [editingId, setEditingId] = useState(null);
  const [newCategoryText, setNewCategoryText] = useState('');
  const [manageCategoriesMode, setManageCategoriesMode] = useState(false);
  const [showHiddenCategories, setShowHiddenCategories] = useState(false);
  const [renamingCategory, setRenamingCategory] = useState(null);
  const [renameText, setRenameText] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [sortCol, setSortCol] = useState('date');
  const [sortDir, setSortDir] = useState('desc');
  const [pendingRule, setPendingRule] = useState(null);
  const [pendingRulePattern, setPendingRulePattern] = useState('');
  const [pendingSubRule, setPendingSubRule] = useState(null);
  const [pendingSubRulePattern, setPendingSubRulePattern] = useState('');
  // The transaction whose "was this the right card?" popup is open.
  const [cardChoiceTxn, setCardChoiceTxn] = useState(null);
  const closeCardChoice = useCallback(() => setCardChoiceTxn(null), []);
  const [editingRule, setEditingRule] = useState(null); // { catRules: [...], subRules: [...], txnDescription }
  const [editingAccountName, setEditingAccountName] = useState(null);
  const [editingAccountText, setEditingAccountText] = useState('');
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [bulkCategoryOpen, setBulkCategoryOpen] = useState(false);
  const [bulkSplitBusy, setBulkSplitBusy] = useState(false);
  const [bulkCategorySearch, setBulkCategorySearch] = useState('');
  const [noSubOnly, setNoSubOnly] = useState(false);
  const [uncatRecentOnly, setUncatRecentOnly] = useState(false);
  // Inclusive date-range filter (ISO yyyy-mm-dd). Empty string = open-ended.
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [bulkSubOpen, setBulkSubOpen] = useState(false);
  const [bulkSubSearch, setBulkSubSearch] = useState('');
  const bulkSubRef = useRef(null);
  const [bulkPromoOpen, setBulkPromoOpen] = useState(false);
  const bulkPromoRef = useRef(null);
  const [savedToast, setSavedToast] = useState(false);
  // A bulk hand-off has a real result to report — how many went, how many
  // didn't — and "Saved!" cannot carry that. Null keeps the old wording for
  // every other caller.
  const [toastMsg, setToastMsg] = useState(null);
  const [includedCategories, setIncludedCategories] = useState(new Set());
  // Which subtab is showing: the transaction table, or the category buckets.
  // A view preference, remembered in this browser.
  const [txnTab, setTxnTab] = useState(() => {
    try { return TXN_TABS.some(t => t.id === localStorage.getItem(TXN_TAB_PREF_KEY)) ? localStorage.getItem(TXN_TAB_PREF_KEY) : 'transactions'; } catch { return 'transactions'; }
  });
  function chooseTxnTab(id) {
    setTxnTab(id);
    try { localStorage.setItem(TXN_TAB_PREF_KEY, id); } catch { /* private mode */ }
  }
  const [includedSubcategories, setIncludedSubcategories] = useState(new Set());
  const [chartMode, setChartMode] = useState('stacked');
  const [chartMonthCount, setChartMonthCount] = useState(13);
  const [selectedMonth, setSelectedMonth] = useState(null);
  // columnWidths now comes from DataContext (synced across devices).
  const [columnFilters, setColumnFilters] = useState({
    merchant: '',
    description: '',
    category: '',
    subcategory: '',
    amount: '',
    date: '',
    notes: '',
    institution: '',
    account: '',
    statement: '',
  });
  const ALL_COLUMNS = [
    { key: 'merchant', label: 'Merchant' },
    { key: 'description', label: 'Description' },
    { key: 'category', label: 'Category' },
    { key: 'subcategory', label: 'Subcategory' },
    { key: 'amount', label: 'Amount' },
    { key: 'date', label: 'Date' },
    { key: 'notes', label: 'Notes' },
    { key: 'institution', label: 'Institution' },
    { key: 'account', label: 'Account' },
    { key: 'statement', label: 'Statement' },
  ];
  // visibleColumns is synced via DataContext as an array of keys, or null =
  // "show all". Derive the Set the rest of the page expects, defaulting to all.
  //
  // Statement arrived after most column lists were saved, so a list without it
  // shows it anyway. Hiding it writes a '!statement' marker instead, which is
  // the only way to tell "hidden on purpose" from "saved before it existed".
  const visibleColumns = useMemo(() => {
    if (!Array.isArray(visibleColumnsRaw)) return new Set(ALL_COLUMNS.map(c => c.key));
    const set = new Set(visibleColumnsRaw);
    if (!set.has('!statement')) set.add('statement');
    return set;
  }, [visibleColumnsRaw]); // eslint-disable-line react-hooks/exhaustive-deps
  const [columnPickerOpen, setColumnPickerOpen] = useState(false);
  const columnPickerRef = useRef(null);
  const toggleColumn = (key) => {
    const next = new Set(visibleColumns);
    if (next.has(key)) { if (next.size > 1) next.delete(key); } else next.add(key);
    if (next.has('statement')) next.delete('!statement'); else next.add('!statement');
    setVisibleColumns([...next]);
  };
  const resizingColRef = useRef(null);
  // showAccounts now comes from DataContext (synced across devices).
  // organizedCategories / incomeCategories now come from DataContext (synced
  // across devices). The "needs review" bucket is anything in neither set.
  const [draggedCategory, setDraggedCategory] = useState(null);
  const [dragOverBucket, setDragOverBucket] = useState(null);
  const dropdownRef = useRef(null);
  const confirmRef = useRef(null);
  const bulkDropdownRef = useRef(null);
  const savedTimer = useRef(null);

  /* ── Memos (ordered by dependency) ── */

  /* All categories from data + defaults + custom (excludes hidden) */
  const categoryOptions = useMemo(() => {
    const fromData = (transactions || []).map(t => t.category).filter(Boolean);
    const all = [...new Set([...ALL_CATEGORIES, ...fromData, ...customCategories])];
    return all.filter(c => !hiddenCategories.has(c)).sort();
  }, [transactions, customCategories, hiddenCategories]);

  /* Hidden category list (for restore in manage mode) */
  const hiddenCategoryList = useMemo(
    () => [...hiddenCategories].sort(),
    [hiddenCategories],
  );

  /* Account pill list */
  const accountNames = useMemo(
    () => analytics?.accountNames || [],
    [analytics],
  );

  /* Unique categories in current data for filter boxes */
  const activeCategories = useMemo(() => {
    const cats = (transactions || []).map(t => t.category || 'Uncategorized');
    return [...new Set(cats)].sort();
  }, [transactions]);

  // categoryTotals is defined further down so it can use barChartData.visibleKeys for
  // the same chart-month-window scope the pie uses.

  function splitPareto(cats) {
    const sorted = cats.slice().sort((a, b) => (categoryTotals.get(b) || 0) - (categoryTotals.get(a) || 0));
    const total = sorted.reduce((s, c) => s + (categoryTotals.get(c) || 0), 0);
    if (total === 0) return { top: sorted, bottom: [], total: 0 };
    const threshold = total * 0.8;
    const top = [];
    const bottom = [];
    let cum = 0;
    for (const c of sorted) {
      if (cum < threshold) {
        top.push(c);
        cum += categoryTotals.get(c) || 0;
      } else {
        bottom.push(c);
      }
    }
    return { top, bottom, total };
  }

  // pareto8020View now comes from DataContext (synced across devices).
  function togglePareto() {
    setPareto8020View(prev => !prev);
  }

  /* Categories/subcategories hidden from bar + pie charts (and Pareto chip
     totals) now come from DataContext (synced across devices). */

  /* Per-category / per-subcategory color overrides */
  // categoryColors + setCategoryColor/resetCategoryColor now come from
  // DataContext (synced across devices).
  const colorFor = useCallback(
    name => (categoryColors[name]) || pieColor(name),
    [categoryColors],
  );
  const [colorPicker, setColorPicker] = useState(null); // { name, x, y } | null
  const colorPickerRef = useRef(null);

  /* Saved filter views — name -> snapshot of all filter state. View
     definitions and the active selection both live in DataContext (synced). */
  const [viewsOpen, setViewsOpen] = useState(false);
  const [viewNameInput, setViewNameInput] = useState('');
  const [editingViewName, setEditingViewName] = useState(null);
  const viewsRef = useRef(null);
  function hideFromCharts(name, isSub) {
    const setter = isSub ? setChartHiddenSubs : setChartHiddenCats;
    setter(prev => {
      const next = new Set(prev);
      next.add(name);
      return next;
    });
  }
  function unhideFromCharts(name, isSub) {
    const setter = isSub ? setChartHiddenSubs : setChartHiddenCats;
    setter(prev => {
      const next = new Set(prev);
      next.delete(name);
      return next;
    });
  }

  /* Saved views — capture / apply / persist */
  function captureView() {
    return {
      activeAccount,
      includedCategories: [...includedCategories],
      includedSubcategories: [...includedSubcategories],
      selectedMonth,
      searchQuery,
      columnFilters: { ...columnFilters },
      noSubOnly,
      dateFrom,
      dateTo,
      chartHiddenCats: [...chartHiddenCats],
      chartHiddenSubs: [...chartHiddenSubs],
    };
  }
  function applyView(view) {
    if (!view) return;
    setActiveAccount(view.activeAccount ?? 'all');
    setIncludedCategories(new Set(view.includedCategories || []));
    setIncludedSubcategories(new Set(view.includedSubcategories || []));
    setSelectedMonth(view.selectedMonth ?? null);
    setSearchQuery(view.searchQuery ?? '');
    setColumnFilters(view.columnFilters || {
      merchant: '', description: '', category: '', subcategory: '',
      amount: '', date: '', notes: '', institution: '', account: '', statement: '',
    });
    setNoSubOnly(!!view.noSubOnly);
    setDateFrom(view.dateFrom || '');
    setDateTo(view.dateTo || '');
    setChartHiddenCats(new Set(view.chartHiddenCats || []));
    setChartHiddenSubs(new Set(view.chartHiddenSubs || []));
    setPage(0);
  }
  function saveView(name) {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    saveTxnView(trimmed, captureView());
    setActiveTxnView(trimmed);
    setViewNameInput('');
  }
  function deleteView(name) {
    deleteTxnView(name);
    if (activeViewName === name) setActiveTxnView('');
    if (editingViewName === name) setEditingViewName(null);
  }
  function updateSavedView(name, patch) {
    const current = savedViews[name];
    if (!current) return;
    updateTxnView(name, patch);
    if (activeViewName === name) applyView({ ...current, ...patch });
  }
  function viewFilterChips(name, view) {
    if (!view) return [];
    const chips = [];
    if (view.activeAccount && view.activeAccount !== 'all') {
      chips.push({
        key: 'account',
        label: `Account: ${view.activeAccount}`,
        onRemove: () => updateSavedView(name, { activeAccount: 'all' }),
      });
    }
    (view.includedCategories || []).forEach(cat => {
      chips.push({
        key: `cat:${cat}`,
        label: `Category: ${cat}`,
        onRemove: () => updateSavedView(name, {
          includedCategories: (view.includedCategories || []).filter(c => c !== cat),
        }),
      });
    });
    (view.includedSubcategories || []).forEach(sub => {
      chips.push({
        key: `sub:${sub}`,
        label: `Subcategory: ${sub}`,
        onRemove: () => updateSavedView(name, {
          includedSubcategories: (view.includedSubcategories || []).filter(s => s !== sub),
        }),
      });
    });
    if (view.selectedMonth) {
      chips.push({
        key: 'month',
        label: `Month: ${view.selectedMonth}`,
        onRemove: () => updateSavedView(name, { selectedMonth: null }),
      });
    }
    if (view.searchQuery) {
      chips.push({
        key: 'search',
        label: `Search: ${view.searchQuery}`,
        onRemove: () => updateSavedView(name, { searchQuery: '' }),
      });
    }
    if (view.columnFilters) {
      Object.entries(view.columnFilters).forEach(([col, val]) => {
        if (val && String(val).trim()) {
          chips.push({
            key: `col:${col}`,
            label: `${col}: ${val}`,
            onRemove: () => updateSavedView(name, {
              columnFilters: { ...view.columnFilters, [col]: '' },
            }),
          });
        }
      });
    }
    if (view.noSubOnly) {
      chips.push({
        key: 'noSubOnly',
        label: 'No subcategory only',
        onRemove: () => updateSavedView(name, { noSubOnly: false }),
      });
    }
    (view.chartHiddenCats || []).forEach(cat => {
      chips.push({
        key: `hcat:${cat}`,
        label: `Chart hides cat: ${cat}`,
        onRemove: () => updateSavedView(name, {
          chartHiddenCats: (view.chartHiddenCats || []).filter(c => c !== cat),
        }),
      });
    });
    (view.chartHiddenSubs || []).forEach(sub => {
      chips.push({
        key: `hsub:${sub}`,
        label: `Chart hides sub: ${sub}`,
        onRemove: () => updateSavedView(name, {
          chartHiddenSubs: (view.chartHiddenSubs || []).filter(s => s !== sub),
        }),
      });
    });
    return chips;
  }
  function clearAllFilters() {
    setActiveAccount('all');
    setIncludedCategories(new Set());
    setIncludedSubcategories(new Set());
    setSelectedMonth(null);
    setSearchQuery('');
    setColumnFilters({
      merchant: '', description: '', category: '', subcategory: '',
      amount: '', date: '', notes: '', institution: '', account: '', statement: '',
    });
    setNoSubOnly(false);
    setDateFrom('');
    setDateTo('');
    setActiveTxnView('');
    setPage(0);
  }

  /* Typed inputs drive the full filter → sort → chart recompute over every
     transaction. Deferring them keeps the input responsive: React renders the
     keystroke immediately and re-runs the heavy chain at low priority (and can
     interrupt it if you keep typing). */
  const deferredSearch = useDeferredValue(searchQuery);
  const deferredColumnFilters = useDeferredValue(columnFilters);
  // Which card statement each charge landed on: each card's closing day (set
  // by the user, or estimated from its payments) decides the cycle a charge
  // falls in (lib/statementWindows). Labels are built once here so memoized
  // rows get the same object back on every render. A card whose closing day
  // couldn't be estimated gets a prompt to set one instead of a guess.
  const statements = useMemo(
    () => statementLookup(transactions, statementCloseDays),
    [transactions, statementCloseDays],
  );
  const statementLabels = useMemo(() => {
    const out = new Map();
    for (const [k, info] of statements.byTxn) out.set(k, statementLabel(info));
    const needsDay = { main: 'Set closing day', sub: '', muted: true, sortKey: '', title: "This card's statement closing day couldn't be estimated from its payments." };
    const unplaced = new Set([...statements.cards].filter(([, c]) => !c.day).map(([a]) => a));
    if (unplaced.size) {
      for (const t of transactions) {
        if (unplaced.has((t.account || '').trim())) out.set(statementKey(t), needsDay);
      }
    }
    return out;
  }, [statements, transactions]);
  const [editingStatementAcct, setEditingStatementAcct] = useState(null);
  // Amazon rows joined to their order emails, keyed by transaction id. Each
  // value is the Map's own object, so a row's prop only changes when its join does.
  const amazonMatches = useMemo(
    () => matchAmazonOrders(amazonOrders, transactions),
    [amazonOrders, transactions],
  );
  const [amazonOrderTxn, setAmazonOrderTxn] = useState(null);
  // Watched vendors: the transaction whose flag popup is open. The Flagged
  // subtab (txnTab === 'flagged') shows the table narrowed to flagged rows.
  const [watchTxn, setWatchTxn] = useState(null);
  const watchRules = useMemo(() => (Array.isArray(watchedVendors) ? watchedVendors : []), [watchedVendors]);
  // Transaction object → the watch rules it trips. Keyed by object so rows
  // without a transactionId flag too.
  const watchMatchMap = useMemo(() => {
    const m = new Map();
    if (!watchRules.length) return m;
    for (const t of transactions || []) {
      const hits = matchingWatchRules(t, watchRules);
      if (hits.length) m.set(t, hits);
    }
    return m;
  }, [transactions, watchRules]);
  const watchCounts = useMemo(() => watchRuleCounts(transactions, watchRules), [transactions, watchRules]);
  // Every card row joined to the open order: a split shipment is two or three.
  const amazonOrderCharges = useMemo(() => {
    const order = amazonOrderTxn && amazonMatches.get(amazonOrderTxn.transactionId)?.order;
    if (!order) return [];
    return transactions
      .filter(t => amazonMatches.get(t.transactionId)?.order === order)
      .sort((a, b) => new Date(a.date) - new Date(b.date));
  }, [amazonOrderTxn, amazonMatches, transactions]);
  const amazonStall = useMemo(
    () => amazonImportStalled(amazonOrders, transactions, amazonMatches),
    [amazonOrders, transactions, amazonMatches],
  );
  const statementText = useCallback((t) => {
    const l = statementLabels.get(statementKey(t));
    return l ? `${l.main} ${l.sub}` : '';
  }, [statementLabels]);
  const deferredNotes = useDeferredValue(transactionNotes);

  /* Filtered + sorted transactions */
  const filtered = useMemo(() => {
    let list = transactions || [];
    if (txnTab === 'flagged') {
      list = list.filter(t => watchMatchMap.has(t));
    }
    if (activeAccount !== 'all') {
      list = list.filter(t => t.account === activeAccount);
    }
    if (includedCategories.size > 0) {
      list = list.filter(t => includedCategories.has(t.category || 'Uncategorized'));
    }
    if (includedSubcategories.size > 0) {
      list = list.filter(t => includedSubcategories.has(t.subcategory || 'Uncategorized'));
    }
    if (selectedMonth) {
      list = list.filter(t => {
        if (!t.date) return false;
        const d = new Date(t.date);
        if (isNaN(d)) return false;
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        return key === selectedMonth;
      });
    }
    // Inclusive date range. ISO yyyy-mm-dd strings compare lexicographically.
    if (dateFrom || dateTo) {
      list = list.filter(t => {
        if (!t.date) return false;
        const iso = toIsoDate(t.date);
        if (!iso) return false;
        if (dateFrom && iso < dateFrom) return false;
        if (dateTo && iso > dateTo) return false;
        return true;
      });
    }
    if (deferredSearch.trim()) {
      const q = deferredSearch.toLowerCase();
      list = list.filter(
        t =>
          (t.description || '').toLowerCase().includes(q) ||
          (t.category || '').toLowerCase().includes(q) ||
          (t.account || '').toLowerCase().includes(q) ||
          (t.institution || '').toLowerCase().includes(q) ||
          (t.fullDescription || '').toLowerCase().includes(q) ||
          String(t.amount).includes(q) ||
          formatDate(t.date).toLowerCase().includes(q),
      );
    }
    // Per-column filters
    const cf = deferredColumnFilters;
    const anyCol = Object.values(cf).some(v => v && String(v).trim());
    if (anyCol) {
      const matchText = (val, q) => !q || (String(val || '').toLowerCase().includes(String(q).toLowerCase()));
      const matchAmount = (amt, q) => {
        if (!q || !String(q).trim()) return true;
        const raw = String(q).trim();
        const num = parseFloat(raw.replace(/[$,\s]/g, ''));
        if (!isNaN(num)) {
          if (raw.startsWith('>')) return amt > num;
          if (raw.startsWith('<')) return amt < num;
          return Math.abs(Math.abs(amt) - Math.abs(num)) < 0.005;
        }
        return String(amt).includes(raw);
      };
      list = list.filter(t =>
        matchText(t.description, cf.merchant) &&
        matchText(t.fullDescription || t.description, cf.description) &&
        matchText(t.category || 'Uncategorized', cf.category) &&
        matchText(t.subcategory, cf.subcategory) &&
        matchAmount(t.amount, cf.amount) &&
        (cf.date ? formatDate(t.date).toLowerCase().includes(cf.date.toLowerCase()) || String(t.date || '').includes(cf.date) : true) &&
        matchText(deferredNotes[t.transactionId] || '', cf.notes) &&
        matchText(t.institution, cf.institution) &&
        matchText(t.account, cf.account) &&
        (cf.statement ? matchText(statementText(t), cf.statement) : true)
      );
    }
    if (noSubOnly) {
      list = list.filter(t => !t.subcategory);
    }
    if (uncatRecentOnly) {
      const cutoff = uncatOver20RecentCutoff();
      list = list.filter(t => isUncatOver20Recent(t, cutoff));
    }
    const sorted = [...list].sort((a, b) => {
      let cmp = 0;
      switch (sortCol) {
        case 'merchant': cmp = (a.description || '').localeCompare(b.description || ''); break;
        case 'description': cmp = (a.fullDescription || '').localeCompare(b.fullDescription || ''); break;
        case 'category': cmp = (a.category || '').localeCompare(b.category || ''); break;
        case 'amount': cmp = a.amount - b.amount; break;
        case 'date': cmp = new Date(a.date || 0) - new Date(b.date || 0); break;
        case 'account': cmp = (a.account || '').localeCompare(b.account || ''); break;
        case 'subcategory': cmp = (a.subcategory || '').localeCompare(b.subcategory || ''); break;
        case 'institution': cmp = (a.institution || '').localeCompare(b.institution || ''); break;
        case 'statement': cmp = (statementLabels.get(statementKey(a))?.sortKey || '0').localeCompare(statementLabels.get(statementKey(b))?.sortKey || '0'); break;
        default: cmp = 0;
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
    return sorted;
  }, [transactions, activeAccount, deferredSearch, includedCategories, includedSubcategories, selectedMonth, deferredColumnFilters, sortCol, sortDir, deferredNotes, noSubOnly, uncatRecentOnly, dateFrom, dateTo, statementLabels, statementText, txnTab, watchMatchMap]);

  const paginated = useMemo(
    () => filtered.slice(0, (page + 1) * PAGE_SIZE),
    [filtered, page],
  );

  const hasMore = paginated.length < filtered.length;

  /* Bar chart data — by category (or subcategory when single category filtered) over time */
  const barChartData = useMemo(() => {
    let source = filtered.filter(t => t.date && t.amount !== 0);
    // Match the pie chart: exclude Income entirely from the spending chart.
    source = source.filter(t => (t.category || '') !== 'Income');
    // Exclude categories the user has hidden from charts
    source = source.filter(t => !chartHiddenCats.has(t.category || 'Uncategorized'));
    if (!source.length) return { months: [], topCategories: [], maxTotal: 0, drillDown: false, parent: null, visibleKeys: new Set() };

    // Detect single-category drill-down (same logic as pie chart)
    const visibleCats = [...new Set(source.map(t => t.category || 'Uncategorized'))];
    const drillDown = visibleCats.length === 1;
    // When drilled into a single category, also exclude hidden subcategories
    if (drillDown) {
      source = source.filter(t => !chartHiddenSubs.has(t.subcategory || 'Uncategorized'));
      if (!source.length) return { months: [], topCategories: [], maxTotal: 0, drillDown: false, parent: null, visibleKeys: new Set() };
    }

    // Aggregate by month + (category or subcategory).
    // Sum signed amounts so refunds/reimbursements net against expenses,
    // then take the absolute value for display magnitude.
    const signedBuckets = {};
    const signedTotals = {};
    for (const t of source) {
      const d = new Date(t.date);
      if (isNaN(d)) continue;
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const group = drillDown
        ? (t.subcategory || 'Uncategorized')
        : (t.category || 'Uncategorized');
      if (!signedBuckets[key]) signedBuckets[key] = {};
      signedBuckets[key][group] = (signedBuckets[key][group] || 0) + t.amount;
      signedTotals[group] = (signedTotals[group] || 0) + t.amount;
    }
    // Convert to absolute magnitudes for bar heights
    const buckets = {};
    const catTotals = {};
    for (const k of Object.keys(signedBuckets)) {
      buckets[k] = {};
      for (const g of Object.keys(signedBuckets[k])) {
        buckets[k][g] = Math.abs(signedBuckets[k][g]);
      }
    }
    for (const g of Object.keys(signedTotals)) {
      catTotals[g] = Math.abs(signedTotals[g]);
    }

    // Match the pie chart's category filter: keep only categories whose net is
    // a true expense (negative overall), plus any 'Uncategorized' that's non-zero.
    const qualifying = Object.keys(signedTotals).filter(g => (
      signedTotals[g] < 0 || (g === 'Uncategorized' && signedTotals[g] !== 0)
    ));

    // Top 6 qualifying groups by total spend; the rest fold into 'Other'
    // so the column total matches the pie's total exactly.
    const sortedQualifying = qualifying.slice().sort((a, b) => catTotals[b] - catTotals[a]);
    const topQualifying = sortedQualifying.slice(0, 6);
    const otherQualifying = sortedQualifying.slice(6);
    // Distinct internal key so a real category named 'Other' doesn't collide
    const OTHER_KEY = '__OTHER_AGGREGATE__';
    const hasOther = otherQualifying.length > 0;
    const topCategories = hasOther ? [...topQualifying, OTHER_KEY] : topQualifying;

    // Build continuous month range (fill gaps where no data exists)
    const sortedKeys = Object.keys(buckets).sort();
    const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    // Generate all months between first and last data point
    const allKeys = [];
    if (sortedKeys.length > 0) {
      const [startY, startM] = sortedKeys[0].split('-').map(Number);
      const [endY, endM] = sortedKeys[sortedKeys.length - 1].split('-').map(Number);
      let cy = startY, cm = startM;
      while (cy < endY || (cy === endY && cm <= endM)) {
        allKeys.push(`${cy}-${String(cm).padStart(2, '0')}`);
        cm++;
        if (cm > 12) { cm = 1; cy++; }
      }
    }

    const recentKeys = allKeys.slice(-chartMonthCount);
    let maxTotal = 0;
    const months = recentKeys.map(key => {
      const [y, m] = key.split('-');
      const byCategory = {};
      let monthTotal = 0;
      for (const cat of topQualifying) {
        const val = (buckets[key] && buckets[key][cat]) || 0;
        byCategory[cat] = val;
        monthTotal += val;
      }
      if (hasOther) {
        let otherVal = 0;
        for (const cat of otherQualifying) {
          otherVal += (buckets[key] && buckets[key][cat]) || 0;
        }
        byCategory[OTHER_KEY] = otherVal;
        monthTotal += otherVal;
      }
      if (monthTotal > maxTotal) maxTotal = monthTotal;
      return { key, label: MONTH_SHORT[parseInt(m, 10) - 1], year: y, byCategory };
    });

    return { months, topCategories, otherKey: hasOther ? OTHER_KEY : null, otherMembers: otherQualifying, maxTotal, drillDown, parent: drillDown ? visibleCats[0] : null, totalMonths: allKeys.length, visibleKeys: new Set(recentKeys) };
  }, [filtered, chartMonthCount, chartHiddenCats, chartHiddenSubs]);

  /* Per-category spend totals for Pareto 80/20 bucketing.
     Mirrors the Subcategories pie convention exactly so chip totals always agree with
     the pie that's paired with the bar chart:
       - Excludes Income transactions
       - Restricted to the months currently visible on the bar chart (visibleKeys)
       - Respects active account / single-month / search scope
       - Per category, sums |net signed| over its subcategories that net negative,
         plus its 'Uncategorized' sub regardless of sign (matches pie's Uncategorized rule)
     Category/subcategory filters are deliberately NOT applied — that would hide chips. */
  const categoryTotals = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const chartKeys = barChartData.visibleKeys;
    const subSigned = new Map(); // key = `${cat}\u0001${sub}`
    for (const t of (transactions || [])) {
      if ((t.category || '') === 'Income') continue;
      if (activeAccount !== 'all' && t.account !== activeAccount) continue;
      if (!t.date) continue;
      const d = new Date(t.date);
      if (isNaN(d)) continue;
      const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      if (selectedMonth && monthKey !== selectedMonth) continue;
      if (chartKeys && chartKeys.size > 0 && !chartKeys.has(monthKey)) continue;
      if (q) {
        const hay = [t.description, t.category, t.account, t.institution, t.fullDescription, String(t.amount), formatDate(t.date)]
          .map(v => String(v || '').toLowerCase());
        if (!hay.some(h => h.includes(q))) continue;
      }
      const cat = t.category || 'Uncategorized';
      const sub = t.subcategory || 'Uncategorized';
      if (chartHiddenCats.has(cat)) continue;
      if (chartHiddenSubs.has(sub)) continue;
      const k = `${cat}\u0001${sub}`;
      subSigned.set(k, (subSigned.get(k) || 0) + (Number(t.amount) || 0));
    }
    const map = new Map();
    for (const [k, v] of subSigned) {
      const sub = k.split('\u0001')[1];
      if (!(v < 0 || (sub === 'Uncategorized' && v !== 0))) continue;
      const cat = k.split('\u0001')[0];
      map.set(cat, (map.get(cat) || 0) + Math.abs(v));
    }
    return map;
  }, [transactions, activeAccount, selectedMonth, searchQuery, barChartData.visibleKeys, chartHiddenCats, chartHiddenSubs]);

  /* Pie chart data — scoped to the same months visible in the spending chart */
  const pieData = useMemo(() => {
    const chartKeys = barChartData.visibleKeys;
    // Only expenses in the category breakdown — ignore income entirely.
    // Refunds/reimbursements (positive) against an expense category still net.
    let source = filtered.filter(t => {
      if (t.amount === 0 || !t.date) return false;
      if ((t.category || '') === 'Income') return false;
      if (chartHiddenCats.has(t.category || 'Uncategorized')) return false;
      if (!chartKeys || chartKeys.size === 0) return true;
      const d = new Date(t.date);
      if (isNaN(d)) return false;
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      return chartKeys.has(key);
    });
    const visibleCats = [...new Set(source.map(t => t.category || 'Uncategorized'))];
    const drillDown = visibleCats.length === 1;
    if (drillDown) {
      source = source.filter(t => !chartHiddenSubs.has(t.subcategory || 'Uncategorized'));
    }
    // Sum signed amounts per category, then keep only categories whose net is a true expense (negative overall)
    const signed = {};
    for (const t of source) {
      const key = drillDown
        ? (t.subcategory || 'Uncategorized')
        : (t.category || 'Uncategorized');
      signed[key] = (signed[key] || 0) + t.amount;
    }
    const entries = Object.entries(signed)
      // Include any category that's a net expense; always show Uncategorized if present
      .filter(([name, v]) => v < 0 || (name === 'Uncategorized' && v !== 0))
      .map(([name, v]) => ({ name, value: Math.abs(v) }))
      .sort((a, b) => b.value - a.value);
    const total = entries.reduce((s, e) => s + e.value, 0);
    return { entries, total, drillDown, parent: drillDown ? visibleCats[0] : null };
  }, [filtered, barChartData.visibleKeys, chartHiddenCats, chartHiddenSubs]);

  /* All subcategories available for selected transactions */
  const bulkSubOptions = useMemo(() => {
    const selected = filtered.filter(t => selectedIds.has(t.transactionId));
    const cats = [...new Set(selected.map(t => t.category).filter(Boolean))];
    const subs = new Set();
    for (const cat of cats) {
      for (const s of (SUBCATEGORIES[cat] || [])) subs.add(s);
    }
    for (const t of (transactions || [])) {
      if (t.subcategory) subs.add(t.subcategory);
    }
    return [...subs].sort();
  }, [selectedIds, filtered, transactions]);

  /* ── Effects ── */

  /* Clear selection when search changes */
  useEffect(() => { setSelectedIds(new Set()); }, [searchQuery, activeAccount]);

  /* Close subcategory dropdown on outside click */
  useEffect(() => {
    function handleClick(e) {
      if (subDropdownRef.current && !subDropdownRef.current.contains(e.target)) {
        setEditingSubId(null);
        setSubSearchText('');
      }
    }
    if (editingSubId !== null) document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [editingSubId]);

  /* Close views dropdown on outside click */
  useEffect(() => {
    function handleClick(e) {
      if (viewsRef.current && !viewsRef.current.contains(e.target)) {
        setViewsOpen(false);
        setEditingViewName(null);
      }
    }
    if (viewsOpen) document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [viewsOpen]);

  /* Close color picker on outside click */
  useEffect(() => {
    function handleClick(e) {
      if (colorPickerRef.current && !colorPickerRef.current.contains(e.target)) {
        setColorPicker(null);
      }
    }
    if (colorPicker) document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [colorPicker]);

  /* Close dropdown / confirm on outside click */
  useEffect(() => {
    function handleClick(e) {
      if (confirmRef.current && confirmRef.current.contains(e.target)) return;
      if (dropdownRef.current && !dropdownRef.current.contains(e.target)) {
        setEditingId(null);
        setManageCategoriesMode(false);
        setRenamingCategory(null);
        setRenameText('');
        setShowHiddenCategories(false);
      }
    }
    if (editingId !== null) document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [editingId]);

  useEffect(() => {
    function handleClick(e) {
      if (confirmRef.current && !confirmRef.current.contains(e.target)) {
        setPendingRule(null);
      }
    }
    if (pendingRule) document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [pendingRule]);

  /* Close bulk dropdowns on outside click */
  useEffect(() => {
    function handleClick(e) {
      if (bulkDropdownRef.current && !bulkDropdownRef.current.contains(e.target)) {
        setBulkCategoryOpen(false);
        setBulkCategorySearch('');
      }
      if (bulkSubRef.current && !bulkSubRef.current.contains(e.target)) {
        setBulkSubOpen(false);
        setBulkSubSearch('');
      }
      if (bulkPromoRef.current && !bulkPromoRef.current.contains(e.target)) {
        setBulkPromoOpen(false);
      }
    }
    if (bulkCategoryOpen || bulkSubOpen || bulkPromoOpen) document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [bulkCategoryOpen, bulkSubOpen, bulkPromoOpen]);

  useEffect(() => {
    function handleClick(e) {
      if (columnPickerRef.current && !columnPickerRef.current.contains(e.target)) {
        setColumnPickerOpen(false);
      }
    }
    if (columnPickerOpen) document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [columnPickerOpen]);

  /* ── Handler functions ── */

  const flashSaved = useCallback((message, ok = true) => {
    setToastMsg(message ? { text: message, ok } : null);
    setSavedToast(true);
    clearTimeout(savedTimer.current);
    // A sentence needs longer on screen than a tick does.
    savedTimer.current = setTimeout(() => setSavedToast(false), message ? 4000 : 1500);
  }, []);

  function handleSort(col) {
    if (sortCol === col) {
      setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    } else {
      setSortCol(col);
      setSortDir(col === 'date' ? 'desc' : 'asc');
    }
    setPage(0);
  }

  const toggleSelect = useCallback((id) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  function toggleSelectAll() {
    const filteredIds = filtered.filter(t => t.transactionId).map(t => t.transactionId);
    if (selectedIds.size === filteredIds.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredIds));
    }
  }

  function toggleCategoryFilter(cat) {
    setIncludedCategories(prev => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat); else next.add(cat);
      return next;
    });
    setPage(0);
  }

  function clearCategoryFilters() {
    setIncludedCategories(new Set());
    setPage(0);
  }

  function handleDropCategory(bucket) {
    if (!draggedCategory) return;
    // A category lives in exactly one bucket: income, organized, or review
    // (default). Synced through DataContext so it matches across devices.
    setCategoryBucket(draggedCategory, bucket);
    setDraggedCategory(null);
    setDragOverBucket(null);
    flashSaved();
  }

  // Precompute each rule's normalized description once per rules change, so the
  // per-row matching below doesn't re-run the normalization regex over every
  // rule for every visible row. These memos stay cached across category edits
  // (which don't touch the rule lists), so recategorizing skips this work.
  const normCatRules = useMemo(
    () => categoryRules.map(rule => ({ rule, nd: normalizeDesc(rule.description) })),
    [categoryRules],
  );
  const normSubRules = useMemo(
    () => subcategoryRules.map(rule => ({ rule, nd: normalizeDesc(rule.description) })),
    [subcategoryRules],
  );

  const findMatchingRules = useCallback((t) => {
    const desc = normalizeDesc(t.description);
    const full = normalizeDesc(t.fullDescription);
    const descMatches = nd => {
      if (!nd) return false;
      if (desc && (desc.includes(nd) || nd.includes(desc))) return true;
      if (full && full.includes(nd)) return true;
      return false;
    };
    const amtPasses = r => {
      const amt = typeof t.amount === 'number' ? t.amount : parseFloat(t.amount);
      if (r.sign === 'positive' && !(amt > 0)) return false;
      if (r.sign === 'negative' && !(amt < 0)) return false;
      const abs = Math.abs(amt);
      if (r.minAmount != null && !Number.isNaN(Number(r.minAmount)) && abs < Number(r.minAmount)) return false;
      if (r.maxAmount != null && !Number.isNaN(Number(r.maxAmount)) && abs > Number(r.maxAmount)) return false;
      return true;
    };
    // All rules whose description matches this txn (regardless of sign/amount filters).
    const catRules = normCatRules.filter(x => descMatches(x.nd)).map(x => x.rule);
    const subRules = normSubRules.filter(x => descMatches(x.nd)).map(x => x.rule);
    // The single rule that actually applies right now (matches description AND amount/sign filters).
    // Mirrors applyRulesToTransactions: first match in array order wins.
    const catRule = catRules.find(amtPasses) || null;
    const subRule = subRules.find(amtPasses) || null;
    return { catRule, subRule, catRules, subRules };
  }, [normCatRules, normSubRules]);

  const handleCategorySelect = useCallback((t, i, newCategory) => {
    if (newCategory === t.category) {
      setEditingId(null);
      setNewCategoryText('');
      return;
    }
    if (!ALL_CATEGORIES.includes(newCategory)) addCustomCategory(newCategory);
    const matchCount = getMatchCount(t.description, t.amount);
    if (matchCount > 1) {
      setPendingRule({
        transactionId: t.transactionId,
        index: i,
        description: t.description,
        amount: t.amount,
        newCategory,
        matchCount,
      });
      setPendingRulePattern(t.description);
      setEditingId(null);
      setNewCategoryText('');
    } else {
      updateTransactionCategory(t.transactionId, i, newCategory);
      flashSaved();
      setEditingId(null);
      setNewCategoryText('');
    }
  }, [addCustomCategory, getMatchCount, updateTransactionCategory, flashSaved]);

  function startResizeColumn(e, key, currentWidth) {
    e.preventDefault();
    e.stopPropagation();
    resizingColRef.current = {
      key,
      startX: e.clientX,
      startWidth: currentWidth,
    };
    const onMove = moveEvent => {
      if (!resizingColRef.current) return;
      const { key: k, startX, startWidth } = resizingColRef.current;
      const newWidth = Math.max(60, startWidth + (moveEvent.clientX - startX));
      setColumnWidths(prev => ({ ...prev, [k]: newWidth }));
    };
    const onUp = () => {
      resizingColRef.current = null;
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }

  const handleSubcategorySelect = useCallback((t, newSub) => {
    if (newSub === t.subcategory) {
      setEditingSubId(null);
      setSubSearchText('');
      return;
    }
    const matchCount = getMatchCount(t.description);
    if (newSub && matchCount > 1) {
      // Show confirmation dialog like categories — apply to just this one, or all + rule
      updateTransactionSubcategory(t.transactionId, newSub);
      flashSaved();
      setEditingSubId(null);
      setSubSearchText('');
      setPendingSubRule({
        transactionId: t.transactionId,
        description: t.description,
        newSubcategory: newSub,
        matchCount,
      });
      setPendingSubRulePattern(t.description);
    } else {
      updateTransactionSubcategory(t.transactionId, newSub);
      flashSaved();
      setEditingSubId(null);
      setSubSearchText('');
    }
  }, [getMatchCount, updateTransactionSubcategory, flashSaved]);

  function handleBulkCategory(cat) {
    if (!ALL_CATEGORIES.includes(cat)) addCustomCategory(cat);
    bulkUpdateCategoryByIds([...selectedIds], cat);
    flashSaved();
    setBulkCategoryOpen(false);
    setBulkCategorySearch('');
  }

  function handleBulkCategoryAndRule(cat) {
    if (!ALL_CATEGORIES.includes(cat)) addCustomCategory(cat);
    const selected = filtered.filter(t => selectedIds.has(t.transactionId));
    const seen = new Set();
    for (const t of selected) {
      const key = `${t.description.toLowerCase().trim()}|${Math.abs(t.amount)}`;
      if (!seen.has(key)) {
        seen.add(key);
        addCategoryRule(t.description, t.amount, cat);
      }
    }
    flashSaved();
    setSelectedIds(new Set());
    setBulkCategoryOpen(false);
    setBulkCategorySearch('');
  }

  function handleBulkSubcategory(sub) {
    const ids = [...selectedIds];
    ids.forEach(id => updateTransactionSubcategory(id, sub));
    flashSaved();
    setBulkSubOpen(false);
    setBulkSubSearch('');
  }

  // Tag the selection to a card promotion (or clear the tag with a null promo).
  // The Card Promotions page counts tagged spend against that credit.
  function handleBulkPromoTag(promo) {
    const ids = [...selectedIds];
    setPromoTagForTransactions(ids, promo ? promo.id : null);
    flashSaved(promo
      ? `Tagged ${ids.length} transaction${ids.length === 1 ? '' : 's'} to ${promo.name}`
      : `Cleared promo tag on ${ids.length} transaction${ids.length === 1 ? '' : 's'}`);
    setBulkPromoOpen(false);
    setSelectedIds(new Set());
  }

  function handleBulkSubcategoryAndRule(sub) {
    const selected = filtered.filter(t => selectedIds.has(t.transactionId));
    const seen = new Set();
    for (const t of selected) {
      const key = t.description.toLowerCase().trim();
      if (!seen.has(key)) {
        seen.add(key);
        addSubcategoryRule(t.description, sub);
      }
    }
    flashSaved();
    setSelectedIds(new Set());
    setBulkSubOpen(false);
    setBulkSubSearch('');
  }

  /* Send every selected charge to Rally in one go.

     Income and rows with no transaction ID are skipped rather than counted as
     failures: the bridge rejects both by design, and a selection made by
     dragging down a column will routinely catch a few. Charges already sitting
     in Rally are skipped too, so running this again after a partial failure
     retries only the stragglers instead of double-posting the rest. */
  async function handleBulkSplit() {
    if (bulkSplitBusy) return;
    const chosen = filtered.filter(t => selectedIds.has(t.transactionId));
    const eligible = chosen.filter(t => t.amount < 0 && t.transactionId);
    const skipped = chosen.length - eligible.length;
    const pending = eligible.filter(t => !splitTags[t.transactionId] || splitTags[t.transactionId].error);

    if (pending.length === 0) {
      flashSaved(
        skipped > 0 && eligible.length === 0
          ? `Nothing to send — ${skipped} of those can't be split`
          : 'Those are already with Rally',
        eligible.length > 0,
      );
      return;
    }

    setBulkSplitBusy(true);
    let sent = 0;
    let failed = 0;
    // One at a time. A bulk tag is still a queue of individual hand-offs, and
    // firing fifty at once is fifty ways for one flaky moment to go wrong.
    for (const t of pending) {
      const res = await tagForSplit(t, {});
      if (res.ok) sent += 1;
      else failed += 1;
    }
    setBulkSplitBusy(false);
    setSelectedIds(new Set());

    const parts = [];
    if (sent > 0) parts.push(`${sent} sent to Rally`);
    if (failed > 0) parts.push(`${failed} tagged but not sent — retry from Splits`);
    if (skipped > 0) parts.push(`${skipped} skipped`);
    flashSaved(parts.join(' · '), failed === 0);
  }

  /* Count of uncategorized transactions over $20 in the past 30 days */
  const uncategorizedRecentCount = useMemo(() => countUncatOver20Recent(transactions), [transactions]);

  /* Loading state */
  if (loading) {
    return (
      <div className={styles.page} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60vh' }}>
        <div style={{ textAlign: 'center', opacity: 0.6 }}>
          <span className="material-symbols-outlined" style={{ fontSize: 40, marginBottom: 12, display: 'block' }}>hourglass_empty</span>
          Loading transactions...
        </div>
      </div>
    );
  }

  return (
    <div className={styles.page}>
      {/* Header */}
      <div className={styles.pageHeader}>
        <div>
          <div className={styles.pageTitle}>Transactions</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 2 }}>
            <div className={styles.pageSubtitle} style={{ marginTop: 0 }}>
              {filtered.length} transaction{filtered.length !== 1 ? 's' : ''} across {accountNames.length} account{accountNames.length !== 1 ? 's' : ''}
            </div>
            {uncategorizedRecentCount > 0 && (
              <button
                type="button"
                className={styles.uncategorizedAlert}
                aria-pressed={uncatRecentOnly}
                title={uncatRecentOnly
                  ? 'Showing uncategorized over $20 · past 30 days — click to clear'
                  : 'Click to filter: uncategorized over $20 · past 30 days'}
                onClick={() => { setUncatRecentOnly(v => !v); setPage(0); }}
                style={uncatRecentOnly ? { background: '#ba1a1a', color: '#fff', borderColor: '#ba1a1a' } : undefined}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 16 }}>error</span>
                {uncategorizedRecentCount} uncategorized over $20 · past 30 days
                {uncatRecentOnly && (
                  <span className="material-symbols-outlined" style={{ fontSize: 15, marginLeft: 1 }}>close</span>
                )}
              </button>
            )}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button
            className={styles.exportBtn}
            onClick={() => window.location.reload()}
            title="Reload the page to pull the latest version"
          >
            <span className="material-symbols-outlined">refresh</span>
            Refresh
          </button>
          <button
            className={styles.exportBtn}
            onClick={() => {
              const next = !showAccounts;
              setShowAccounts(next);
              if (!next) setActiveAccount('all');
            }}
          >
            <span className="material-symbols-outlined">{showAccounts ? 'visibility' : 'visibility_off'}</span>
            {showAccounts ? 'Hide' : 'Show'} Accounts
          </button>
          <button
            className={styles.exportBtn}
            onClick={() => { setNoSubOnly(v => !v); setPage(0); }}
            style={noSubOnly ? { background: 'rgba(0, 88, 190, 0.1)', color: 'var(--color-secondary, #0058be)', borderColor: 'var(--color-secondary, #0058be)' } : undefined}
          >
            <span className="material-symbols-outlined">filter_list</span>
            {noSubOnly ? 'Show All' : 'No Subcategory'}
          </button>
          <div style={{ position: 'relative' }} ref={columnPickerRef}>
            <button
              className={styles.exportBtn}
              onClick={() => setColumnPickerOpen(v => !v)}
            >
              <span className="material-symbols-outlined">view_column</span>
              Columns
            </button>
            {columnPickerOpen && (
              <div style={{
                position: 'absolute', top: '100%', right: 0, marginTop: 4, zIndex: 100,
                minWidth: 180, background: 'var(--color-surface, #fff)',
                border: 'var(--border-ghost)', borderRadius: 'var(--radius-lg)',
                boxShadow: 'var(--shadow-md, 0 4px 16px rgba(0,0,0,0.12))',
                padding: '6px 0',
              }}>
                {ALL_COLUMNS.map(col => (
                  <label key={col.key} style={{
                    display: 'flex', alignItems: 'center', gap: 8, padding: '6px 14px',
                    fontSize: 12.5, cursor: 'pointer', color: 'var(--color-text-secondary)',
                  }}>
                    <input
                      type="checkbox"
                      checked={visibleColumns.has(col.key)}
                      onChange={() => toggleColumn(col.key)}
                      style={{ accentColor: 'var(--color-secondary, #0058be)' }}
                    />
                    {col.label}
                  </label>
                ))}
              </div>
            )}
          </div>
          <button className={styles.exportBtn}>
            <span className="material-symbols-outlined">download</span>
            Export CSV
          </button>
        </div>
      </div>

      {amazonStall && <AmazonImportNotice stall={amazonStall} />}

      <RentCollisionNotice
        collisions={rentCollisions}
        onMove={(c) => {
          // The same key the date cell writes, so a move made here and one made
          // by hand in the table are the same override rather than two.
          updateTransactionDate(c.later.transactionId, c.suggestedDate, txnKey(c.later));
        }}
        onDismiss={dismissRentCollision}
      />

      {/* Filter Bar */}
      {showAccounts && (
        <div className={styles.filterBar}>
          <div
            className={`${styles.filterPill} ${activeAccount === 'all' ? styles.filterPillActive : ''}`}
            onClick={() => { setActiveAccount('all'); setPage(0); }}
          >
            All Accounts
          </div>
          {accountNames.map(acc => {
            const num = accountNumbers && accountNumbers[acc];
            // Tooltip surfaces the raw account name + number behind any
            // nickname/group label, so the user can recover what the pill
            // represents on hover.
            const title = num ? `${acc} · ${num}` : acc;
            return (
              <div
                key={acc}
                className={`${styles.filterPill} ${activeAccount === acc ? styles.filterPillActive : ''}`}
                onClick={() => { setActiveAccount(acc); setPage(0); }}
                title={title}
              >
                {(accountGroups && accountGroups[acc]) || accountNicknames[acc] || acc}
              </div>
            );
          })}
        </div>
      )}

      <div className={styles.subTabBar} role="tablist" aria-label="Transactions views">
        {TXN_TABS.map(t => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={txnTab === t.id}
            className={`${styles.subTab} ${txnTab === t.id ? styles.subTabActive : ''}`}
            onClick={() => chooseTxnTab(t.id)}
          >
            <span className="material-symbols-outlined" style={{ fontSize: 16 }}>{t.icon}</span>
            {t.label}
            {t.id === 'flagged' && <span className={styles.subTabCount}>{watchMatchMap.size}</span>}
          </button>
        ))}
      </div>

      {/* Category Review Buckets */}
      {txnTab === 'categories' && (() => {
        const paretoGroupLabelStyle = {
          width: '100%',
          fontSize: 10,
          fontWeight: 700,
          letterSpacing: '0.08em',
          textTransform: 'uppercase',
          color: 'var(--color-text-tertiary)',
          marginTop: 4,
          marginBottom: 2,
          paddingBottom: 3,
          borderBottom: '1px dashed var(--border-ghost)',
        };
        const paretoGroupMetaStyle = { fontWeight: 500, textTransform: 'none', letterSpacing: 0, marginLeft: 6, color: 'var(--color-text-tertiary)' };
        function renderChip(cat) {
          const color = catColor(cat);
          const bg = catBg(cat);
          const selected = includedCategories.has(cat);
          return (
            <div
              key={cat}
              className={styles.bucketChip}
              draggable="true"
              onDragStart={e => {
                setDraggedCategory(cat);
                if (e.dataTransfer) {
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', cat);
                }
              }}
              onDragEnd={() => setDraggedCategory(null)}
              onClick={() => { toggleCategoryFilter(cat); setPage(0); }}
              style={{
                background: selected ? bg : 'var(--color-surface-alt)',
                color: selected ? color : 'var(--color-text-tertiary)',
                borderColor: selected ? color + '30' : 'transparent',
                opacity: selected ? 1 : 0.5,
              }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 13, pointerEvents: 'none' }}>{getCategoryIcon(cat)}</span>
              <span style={{ pointerEvents: 'none' }}>{cat}</span>
              {pareto8020View && (
                <span style={{ fontSize: 10.5, opacity: 0.75, marginLeft: 4, pointerEvents: 'none' }}>
                  {fmt(categoryTotals.get(cat) || 0)}
                </span>
              )}
            </div>
          );
        }
        function renderBucketBody(cats, emptyMsg) {
          if (cats.length === 0) return <span className={styles.bucketEmpty}>{emptyMsg}</span>;
          if (!pareto8020View) return cats.map(renderChip);
          const { top, bottom, total } = splitPareto(cats);
          const topTotal = top.reduce((s, c) => s + (categoryTotals.get(c) || 0), 0);
          const bottomTotal = total - topTotal;
          const pct = v => total ? Math.round((v / total) * 100) : 0;
          return (
            <>
              <div style={paretoGroupLabelStyle}>
                Top 80%
                <span style={paretoGroupMetaStyle}>{top.length} {top.length === 1 ? 'category' : 'categories'} · {fmt(topTotal)} ({pct(topTotal)}%)</span>
              </div>
              {top.length ? top.map(renderChip) : <span className={styles.bucketEmpty}>—</span>}
              <div style={paretoGroupLabelStyle}>
                Bottom 20%
                <span style={paretoGroupMetaStyle}>{bottom.length} {bottom.length === 1 ? 'category' : 'categories'} · {fmt(bottomTotal)} ({pct(bottomTotal)}%)</span>
              </div>
              {bottom.length ? bottom.map(renderChip) : <span className={styles.bucketEmpty}>—</span>}
            </>
          );
        }
        const incomeCats = activeCategories.filter(c => incomeCategories.has(c));
        const reviewCats = activeCategories.filter(c => !organizedCategories.has(c) && !incomeCategories.has(c));
        const organizedCats = activeCategories.filter(c => organizedCategories.has(c) && !incomeCategories.has(c));
        return (
          <>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 6 }}>
              <button
                type="button"
                onClick={togglePareto}
                title={pareto8020View ? 'Show flat list' : 'Group each bucket into Top 80% and Bottom 20% of spend'}
                style={{
                  display: 'flex', alignItems: 'center', gap: 4,
                  background: pareto8020View ? 'var(--color-surface-alt)' : 'none',
                  border: '1px solid var(--border-ghost)',
                  borderRadius: 6,
                  padding: '4px 10px',
                  fontSize: 11,
                  fontWeight: 600,
                  color: pareto8020View ? 'var(--color-text-primary)' : 'var(--color-text-tertiary)',
                  cursor: 'pointer',
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>stacked_bar_chart</span>
                80/20 view {pareto8020View ? 'on' : 'off'}
              </button>
            </div>
            <div
              className={`${styles.bucket} ${dragOverBucket === 'income' ? styles.bucketActive : ''}`}
              onDragOver={e => { e.preventDefault(); setDragOverBucket('income'); }}
              onDragLeave={() => setDragOverBucket(null)}
              onDrop={() => handleDropCategory('income')}
              style={{ marginBottom: 12 }}
            >
              <div className={styles.bucketHeader}>
                <span className="material-symbols-outlined" style={{ fontSize: 16, color: '#2563eb' }}>trending_up</span>
                <span className={styles.bucketTitle}>Income & Investments</span>
                <span className={styles.bucketCount}>{incomeCats.length}</span>
                {(() => {
                  const allSelected = incomeCats.length > 0 && incomeCats.every(c => includedCategories.has(c));
                  return (
                    <button
                      className={styles.categoryFilterClear}
                      style={{ marginLeft: 'auto', padding: 0, fontSize: 9 }}
                      onClick={() => {
                        setIncludedCategories(prev => {
                          const next = new Set(prev);
                          if (allSelected) { for (const c of incomeCats) next.delete(c); }
                          else { for (const c of incomeCats) next.add(c); }
                          return next;
                        });
                        setPage(0);
                      }}
                      type="button"
                    >
                      {allSelected ? 'Deselect All' : 'Select All'}
                    </button>
                  );
                })()}
              </div>
              <div className={styles.bucketItems}>
                {renderBucketBody(incomeCats, 'Drag revenue, investment, or transfer-style categories here to keep them out of the spending review.')}
              </div>
            </div>
            <div className={styles.bucketGrid}>
              <div
                className={`${styles.bucket} ${dragOverBucket === 'review' ? styles.bucketActive : ''}`}
                onDragOver={e => { e.preventDefault(); setDragOverBucket('review'); }}
                onDragLeave={() => setDragOverBucket(null)}
                onDrop={() => handleDropCategory('review')}
              >
                <div className={styles.bucketHeader}>
                  <span className="material-symbols-outlined" style={{ fontSize: 16, color: '#e8a317' }}>pending</span>
                  <span className={styles.bucketTitle}>Needs Review</span>
                  <span className={styles.bucketCount}>{reviewCats.length}</span>
                  {(() => {
                    const allSelected = reviewCats.length > 0 && reviewCats.every(c => includedCategories.has(c));
                    return (
                      <button
                        className={styles.categoryFilterClear}
                        style={{ marginLeft: 'auto', padding: 0, fontSize: 9 }}
                        onClick={() => {
                          setIncludedCategories(prev => {
                            const next = new Set(prev);
                            if (allSelected) { for (const c of reviewCats) next.delete(c); }
                            else { for (const c of reviewCats) next.add(c); }
                            return next;
                          });
                          setPage(0);
                        }}
                        type="button"
                      >
                        {allSelected ? 'Deselect All' : 'Select All'}
                      </button>
                    );
                  })()}
                </div>
                <div className={styles.bucketItems}>
                  {renderBucketBody(reviewCats, 'All categories organized! Drop here to move back.')}
                </div>
              </div>
              <div
                className={`${styles.bucket} ${dragOverBucket === 'organized' ? styles.bucketActive : ''}`}
                onDragOver={e => { e.preventDefault(); setDragOverBucket('organized'); }}
                onDragLeave={() => setDragOverBucket(null)}
                onDrop={() => handleDropCategory('organized')}
              >
                <div className={styles.bucketHeader}>
                  <span className="material-symbols-outlined" style={{ fontSize: 16, color: '#16a34a' }}>check_circle</span>
                  <span className={styles.bucketTitle}>Organized</span>
                  <span className={styles.bucketCount}>{organizedCats.length}</span>
                  {(() => {
                    const allSelected = organizedCats.length > 0 && organizedCats.every(c => includedCategories.has(c));
                    return (
                      <button
                        className={styles.categoryFilterClear}
                        style={{ marginLeft: 'auto', padding: 0, fontSize: 9 }}
                        onClick={() => {
                          setIncludedCategories(prev => {
                            const next = new Set(prev);
                            if (allSelected) { for (const c of organizedCats) next.delete(c); }
                            else { for (const c of organizedCats) next.add(c); }
                            return next;
                          });
                          setPage(0);
                        }}
                        type="button"
                      >
                        {allSelected ? 'Deselect All' : 'Select All'}
                      </button>
                    );
                  })()}
                </div>
                <div className={styles.bucketItems}>
                  {renderBucketBody(organizedCats, "Drag categories here when they're organized")}
                </div>
              </div>
            </div>
          </>
        );
      })()}

      {(txnTab === 'transactions' || txnTab === 'flagged') && <>
      {txnTab === 'flagged' && (
        <div className={styles.watchPanel}>
          <div className={styles.watchPanelHead}>
            <span className="material-symbols-outlined" style={{ fontSize: 18, color: '#c2410c' }}>visibility</span>
            <strong>Watched vendors</strong>
            <span className={styles.watchPanelHint}>Click any merchant or description in the table to flag it. New matching transactions are emailed once a day.</span>
          </div>
          {watchRules.length === 0 ? (
            <div className={styles.watchPanelEmpty}>
              No vendors flagged yet. Switch to Transactions and click a merchant to start watching it.
            </div>
          ) : (
            <div className={styles.watchChips}>
              {watchRules.map(r => (
                <div key={r.id} className={styles.watchChip} title={r.note || undefined}>
                  <span className="material-symbols-outlined" style={{ fontSize: 14 }}>flag</span>
                  <span className={styles.watchChipText}>{describeWatchRule(r)}</span>
                  {r.note && <span className={styles.watchChipNote}>· {r.note}</span>}
                  <span className={styles.watchChipCount}>{watchCounts[r.id] || 0}</span>
                  <button
                    type="button"
                    className={styles.watchChipRemove}
                    style={{ opacity: r.email === false ? 0.45 : 1 }}
                    title={r.email === false ? 'Email off — click to email new transactions' : 'Emailing new transactions — click to turn off'}
                    aria-label={r.email === false ? 'Turn on email' : 'Turn off email'}
                    aria-pressed={r.email !== false}
                    onClick={() => {
                      setWatchedVendors(watchRules.map(x => (x.id === r.id ? { ...x, email: x.email === false } : x)));
                      flashSaved();
                    }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: 14 }}>{r.email === false ? 'notifications_off' : 'mail'}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.watchChipRemove}
                    title="Stop watching"
                    aria-label={`Stop watching ${r.description || 'this vendor'}`}
                    onClick={() => {
                      if (!window.confirm(`Stop watching ${describeWatchRule(r)}?`)) return;
                      setWatchedVendors(watchRules.filter(x => x.id !== r.id));
                      flashSaved();
                    }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: 14 }}>close</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Search + Views */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16, flexWrap: 'wrap' }}>
        <input
          type="text"
          placeholder="Search transactions..."
          value={searchQuery}
          onChange={e => { setSearchQuery(e.target.value); setPage(0); }}
          style={{
            flex: '1 1 260px',
            maxWidth: 400,
            padding: '10px 14px',
            borderRadius: 10,
            border: '1px solid var(--border, #e2e2e2)',
            background: 'var(--surface, #fff)',
            fontSize: 14,
            outline: 'none',
          }}
        />
        {/* Date range filter */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span
            className="material-symbols-outlined"
            style={{ fontSize: 18, color: (dateFrom || dateTo) ? 'var(--color-secondary, #0058be)' : 'var(--color-text-tertiary)' }}
            title="Filter by date range"
          >date_range</span>
          <input
            type="date"
            value={dateFrom}
            max={dateTo || undefined}
            onChange={e => { setDateFrom(e.target.value); setPage(0); }}
            title="From date"
            style={{
              padding: '8px 10px', borderRadius: 10,
              border: `1px solid ${dateFrom ? 'var(--color-secondary, #0058be)' : 'var(--border, #e2e2e2)'}`,
              background: 'var(--surface, #fff)', fontSize: 13, outline: 'none', colorScheme: 'light',
            }}
          />
          <span style={{ color: 'var(--color-text-tertiary)', fontSize: 13 }}>–</span>
          <input
            type="date"
            value={dateTo}
            min={dateFrom || undefined}
            onChange={e => { setDateTo(e.target.value); setPage(0); }}
            title="To date"
            style={{
              padding: '8px 10px', borderRadius: 10,
              border: `1px solid ${dateTo ? 'var(--color-secondary, #0058be)' : 'var(--border, #e2e2e2)'}`,
              background: 'var(--surface, #fff)', fontSize: 13, outline: 'none', colorScheme: 'light',
            }}
          />
          {(dateFrom || dateTo) && (
            <button
              type="button"
              onClick={() => { setDateFrom(''); setDateTo(''); setPage(0); }}
              title="Clear date filter"
              style={{
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                padding: 4, borderRadius: 8, border: 'none', background: 'transparent',
                cursor: 'pointer', color: 'var(--color-text-tertiary)',
              }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 18 }}>close</span>
            </button>
          )}
        </div>
        <div ref={viewsRef} className={styles.viewsWrap}>
          <button
            type="button"
            className={styles.viewsBtn}
            onClick={() => setViewsOpen(o => !o)}
            title="Saved views"
          >
            <span className="material-symbols-outlined" style={{ fontSize: 16 }}>bookmark</span>
            <span>{activeViewName || 'Views'}</span>
            <span className="material-symbols-outlined" style={{ fontSize: 16, opacity: 0.6 }}>
              {viewsOpen ? 'expand_less' : 'expand_more'}
            </span>
          </button>
          {viewsOpen && (
            <div className={styles.viewsDropdown}>
              <div className={styles.viewsSection}>
                <div className={styles.viewsSectionLabel}>Save current as</div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    type="text"
                    value={viewNameInput}
                    onChange={e => setViewNameInput(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { saveView(viewNameInput); } }}
                    placeholder="View name..."
                    className={styles.viewsInput}
                    autoFocus
                  />
                  <button
                    type="button"
                    className={styles.viewsSaveBtn}
                    onClick={() => saveView(viewNameInput)}
                    disabled={!viewNameInput.trim()}
                  >
                    Save
                  </button>
                </div>
                {activeViewName && savedViews[activeViewName] && (
                  <button
                    type="button"
                    className={styles.viewsUpdateBtn}
                    onClick={() => saveView(activeViewName)}
                    title={`Overwrite "${activeViewName}" with current filters`}
                  >
                    Update "{activeViewName}"
                  </button>
                )}
              </div>
              <div className={styles.viewsDivider} />
              <div className={styles.viewsSection}>
                <div className={styles.viewsSectionLabel}>Saved views</div>
                {Object.keys(savedViews).length === 0 && (
                  <div className={styles.viewsEmpty}>No saved views yet</div>
                )}
                {Object.keys(savedViews).sort().map(name => {
                  const isEditing = editingViewName === name;
                  const chips = isEditing ? viewFilterChips(name, savedViews[name]) : [];
                  return (
                    <div key={name}>
                      <div className={`${styles.viewsItem} ${activeViewName === name ? styles.viewsItemActive : ''}`}>
                        <button
                          type="button"
                          className={styles.viewsItemName}
                          onClick={() => {
                            applyView(savedViews[name]);
                            setActiveTxnView(name);
                            setViewsOpen(false);
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: 14 }}>
                            {activeViewName === name ? 'check' : 'bookmark'}
                          </span>
                          {name}
                        </button>
                        <button
                          type="button"
                          className={`${styles.viewsItemEdit} ${isEditing ? styles.viewsItemEditActive : ''}`}
                          onClick={() => setEditingViewName(prev => (prev === name ? null : name))}
                          title={isEditing ? 'Close editor' : `Edit filters in "${name}"`}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: 14 }}>
                            {isEditing ? 'expand_less' : 'edit'}
                          </span>
                        </button>
                        <button
                          type="button"
                          className={styles.viewsItemDelete}
                          onClick={() => deleteView(name)}
                          title={`Delete "${name}"`}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: 14 }}>close</span>
                        </button>
                      </div>
                      {isEditing && (
                        <div className={styles.viewsEditPanel}>
                          {chips.length === 0 ? (
                            <div className={styles.viewsEditEmpty}>
                              No filters saved in this view. Apply it, change filters, then click "Update".
                            </div>
                          ) : (
                            <div className={styles.viewsChipList}>
                              {chips.map(c => (
                                <span key={c.key} className={styles.viewsChip}>
                                  <span className={styles.viewsChipLabel}>{c.label}</span>
                                  <button
                                    type="button"
                                    className={styles.viewsChipRemove}
                                    onClick={c.onRemove}
                                    title="Remove this filter from view"
                                  >
                                    <span className="material-symbols-outlined" style={{ fontSize: 12 }}>close</span>
                                  </button>
                                </span>
                              ))}
                            </div>
                          )}
                          <div className={styles.viewsEditHint}>
                            Tip: to add filters, apply this view, change filters, then click "Update".
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              {(activeViewName || Object.keys(savedViews).length > 0) && (
                <>
                  <div className={styles.viewsDivider} />
                  <button
                    type="button"
                    className={styles.viewsClearBtn}
                    onClick={() => { clearAllFilters(); setViewsOpen(false); }}
                  >
                    Clear all filters
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Bulk action bar */}
      {selectedIds.size > 0 && (
        <div className={styles.bulkBar} style={{ position: 'relative' }}>
          <span className={styles.bulkCount}>{selectedIds.size} selected</span>
          <button
            className={styles.bulkBtn}
            onClick={() => setBulkCategoryOpen(!bulkCategoryOpen)}
          >
            <span className="material-symbols-outlined" style={{ fontSize: 16 }}>category</span>
            Recategorize
          </button>
          <button
            className={styles.bulkBtn}
            onClick={() => { setBulkSubOpen(!bulkSubOpen); setBulkCategoryOpen(false); }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: 16 }}>label</span>
            Set Subcategory
          </button>
          <button
            className={styles.bulkBtn}
            onClick={() => { setBulkPromoOpen(!bulkPromoOpen); setBulkCategoryOpen(false); setBulkSubOpen(false); }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: 16 }}>sell</span>
            Tag to Promo
          </button>
          <button
            className={styles.bulkBtn}
            onClick={handleBulkSplit}
            disabled={bulkSplitBusy}
          >
            <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
              {bulkSplitBusy ? 'progress_activity' : 'call_split'}
            </span>
            {bulkSplitBusy ? 'Sending…' : 'Split with Rally'}
          </button>
          <button
            className={styles.bulkBtn}
            onClick={() => {
              selectedIds.forEach(id => toggleHideTransaction(id));
              setSelectedIds(new Set());
              flashSaved();
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: 16 }}>visibility_off</span>
            Hide selected
          </button>
          <button
            className={styles.bulkBtnGhost}
            onClick={() => setSelectedIds(new Set())}
          >
            Clear
          </button>
          {bulkCategoryOpen && (
            <div className={styles.bulkCategoryDropdown} ref={bulkDropdownRef}>
              <input
                className={styles.categorySearch}
                type="text"
                placeholder="Search or type new..."
                value={bulkCategorySearch}
                onChange={e => setBulkCategorySearch(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && bulkCategorySearch.trim()) {
                    handleBulkCategory(bulkCategorySearch.trim());
                  }
                }}
                autoFocus
              />
              {bulkCategorySearch.trim() && !categoryOptions.some(c => c.toLowerCase() === bulkCategorySearch.trim().toLowerCase()) && (
                <div
                  className={styles.categoryOption}
                  style={{ color: '#0058be', fontWeight: 600 }}
                  onClick={() => handleBulkCategory(bulkCategorySearch.trim())}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: 14 }}>add</span>
                  Create "{bulkCategorySearch.trim()}"
                </div>
              )}
              {categoryOptions
                .filter(cat => !bulkCategorySearch || cat.toLowerCase().includes(bulkCategorySearch.toLowerCase()))
                .map(cat => (
                <div key={cat} className={styles.categoryOption}>
                  <span
                    style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}
                    onClick={() => handleBulkCategory(cat)}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: 14, color: catColor(cat) }}>
                      {getCategoryIcon(cat)}
                    </span>
                    {cat}
                  </span>
                  <button
                    className={styles.ruleSmallBtn}
                    title="Apply + create auto-rule"
                    onClick={() => handleBulkCategoryAndRule(cat)}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: 13 }}>auto_fix_high</span>
                    + Rule
                  </button>
                </div>
              ))}
            </div>
          )}
          {bulkSubOpen && (
            <div className={styles.bulkCategoryDropdown} ref={bulkSubRef}>
              <input
                className={styles.categorySearch}
                type="text"
                placeholder="Search or type new subcategory..."
                value={bulkSubSearch}
                onChange={e => setBulkSubSearch(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && bulkSubSearch.trim()) {
                    handleBulkSubcategory(bulkSubSearch.trim());
                  }
                }}
                autoFocus
              />
              <div
                className={styles.categoryOption}
                style={{ color: '#ba1a1a' }}
                onClick={() => handleBulkSubcategory('')}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>close</span>
                Clear subcategory
              </div>
              {bulkSubSearch.trim() && !bulkSubOptions.some(s => s.toLowerCase() === bulkSubSearch.trim().toLowerCase()) && (
                <div
                  className={styles.categoryOption}
                  style={{ color: '#0058be', fontWeight: 600 }}
                  onClick={() => handleBulkSubcategory(bulkSubSearch.trim())}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: 14 }}>add</span>
                  Create "{bulkSubSearch.trim()}"
                </div>
              )}
              {bulkSubOptions
                .filter(s => !bulkSubSearch || s.toLowerCase().includes(bulkSubSearch.toLowerCase()))
                .map(sub => (
                <div key={sub} className={styles.categoryOption}>
                  <span
                    style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}
                    onClick={() => handleBulkSubcategory(sub)}
                  >
                    {sub}
                  </span>
                  <button
                    className={styles.ruleSmallBtn}
                    title="Apply + create auto-rule"
                    onClick={() => handleBulkSubcategoryAndRule(sub)}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: 13 }}>auto_fix_high</span>
                    + Rule
                  </button>
                </div>
              ))}
            </div>
          )}
          {bulkPromoOpen && (
            <div className={styles.bulkCategoryDropdown} ref={bulkPromoRef}>
              <div
                className={styles.categoryOption}
                style={{ color: '#ba1a1a' }}
                onClick={() => handleBulkPromoTag(null)}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>close</span>
                Remove promo tag
              </div>
              {(cardPromos || []).length === 0 && (
                <div className={styles.categoryOption} style={{ color: 'var(--color-text-tertiary)', cursor: 'default' }}>
                  No promos yet — add one on the Card Promotions page.
                </div>
              )}
              {(cardPromos || []).map(promo => {
                // How much of the selection already sits on this promo, so
                // re-tagging a partly-tagged batch isn't a blind action.
                const already = [...selectedIds].filter(id => promoTags[id] === promo.id).length;
                return (
                  <div
                    key={promo.id}
                    className={styles.categoryOption}
                    onClick={() => handleBulkPromoTag(promo)}
                  >
                    <span style={{ width: 8, height: 8, borderRadius: 2, background: promo.color || '#475569', flexShrink: 0 }} />
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{promo.name}</span>
                      <span style={{ display: 'block', fontSize: 10.5, color: 'var(--color-text-tertiary)' }}>{promo.card}</span>
                    </span>
                    {already > 0 && (
                      <span style={{ fontSize: 10.5, fontWeight: 700, color: '#7c3aed', whiteSpace: 'nowrap' }}>
                        {already} tagged
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Hidden transactions toggle */}
      {hiddenCount > 0 && (
        <div>
          <button
            className={styles.hiddenToggle}
            onClick={() => setShowHidden(!showHidden)}
          >
            <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
              {showHidden ? 'visibility' : 'visibility_off'}
            </span>
            {hiddenCount} hidden transaction{hiddenCount !== 1 ? 's' : ''}
            <span className="material-symbols-outlined" style={{ fontSize: 14 }}>
              {showHidden ? 'expand_less' : 'expand_more'}
            </span>
          </button>
          {showHidden && (
            <div className={styles.hiddenPanel}>
              {hiddenTransactions.map((t, i) => (
                <div key={t.transactionId || i} className={styles.hiddenRow}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <span className={styles.merchantName}>{t.description}</span>
                    <span style={{ margin: '0 8px', color: 'var(--color-text-tertiary)' }}>&middot;</span>
                    <span className={styles.dateCell}>{formatDate(t.date)}</span>
                    <span style={{ margin: '0 8px', color: 'var(--color-text-tertiary)' }}>&middot;</span>
                    <span className={t.amount >= 0 ? styles.amountCredit : styles.amountDebit}>
                      {t.amount >= 0 ? '+' : ''}{fmt(t.amount)}
                    </span>
                  </div>
                  <button
                    className={styles.unhideBtn}
                    onClick={() => { toggleHideTransaction(t.transactionId); flashSaved(); }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: 14 }}>visibility</span>
                    Unhide
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Charts row — Spending Over Time beside Category Breakdown */}
      {(barChartData.months.length > 0 || pieData.entries.length > 0) && (
        <div className={styles.chartRow}>
        {/* Spending Over Time Chart */}
        {barChartData.months.length > 0 && (
          <div className={styles.barCard}>
            <div className={styles.barCardHeader}>
              <div className={styles.sectionLabel} style={{ marginBottom: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
                <span>{barChartData.drillDown ? `${barChartData.parent} — Subcategories Over Time` : 'Spending Over Time'}</span>
                {selectedMonth && (
                  <button
                    className={styles.categoryFilterClear}
                    style={{ padding: '2px 8px', fontSize: 10 }}
                    onClick={() => { setSelectedMonth(null); setPage(0); }}
                    type="button"
                  >
                    {(() => {
                      const [y, m] = selectedMonth.split('-');
                      const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
                      return `${MONTH_SHORT[parseInt(m, 10) - 1]} ${y}`;
                    })()} ✕
                  </button>
                )}
              </div>
              <div className={styles.barCardHeaderRight}>
                <div className={styles.monthControl}>
                  <button
                    className={styles.monthBtn}
                    onClick={() => setChartMonthCount(c => Math.max(1, c - 1))}
                    disabled={chartMonthCount <= 1}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: 16 }}>remove</span>
                  </button>
                  <span className={styles.monthLabel}>{chartMonthCount}mo</span>
                  <button
                    className={styles.monthBtn}
                    onClick={() => setChartMonthCount(c => Math.min(barChartData.totalMonths || 24, c + 1))}
                    disabled={chartMonthCount >= (barChartData.totalMonths || 24)}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: 16 }}>add</span>
                  </button>
                </div>
                <div className={styles.barLegend}>
                  {barChartData.topCategories.map((cat, i) => {
                    const isOther = cat === '__OTHER_AGGREGATE__';
                    const display = isOther ? 'Other' : cat;
                    const dotColor = isOther ? '#94a3b8' : colorFor(cat);
                    const active = isOther || includedCategories.size === 0 || includedCategories.has(cat);
                    const isSub = barChartData.drillDown;
                    const otherTip = isOther && barChartData.otherMembers && barChartData.otherMembers.length > 0
                      ? `Click to zoom in on: ${barChartData.otherMembers.join(', ')}`
                      : null;
                    return (
                      <div
                        key={cat}
                        className={styles.barLegendItem}
                        onClick={isOther
                          ? () => {
                              const members = barChartData.otherMembers || [];
                              if (members.length === 0) return;
                              setIncludedSubcategories(new Set());
                              setIncludedCategories(new Set(members));
                              setPage(0);
                            }
                          : () => { toggleCategoryFilter(cat); setPage(0); }
                        }
                        style={{ cursor: 'pointer', opacity: active ? 1 : 0.4 }}
                        title={otherTip || undefined}
                      >
                        <span className={styles.barLegendDot} style={{ background: dotColor }} />
                        <span className={styles.barLegendName}>{display}</span>
                        {!isOther && (
                          <>
                            <button
                              type="button"
                              className={styles.legendColorBtn}
                              title={`Change color for ${cat}`}
                              onClick={e => {
                                e.stopPropagation();
                                const r = e.currentTarget.getBoundingClientRect();
                                setColorPicker({ name: cat, x: r.left, y: r.bottom + 4 });
                              }}
                              style={{ background: colorFor(cat) }}
                            />
                            <button
                              type="button"
                              className={styles.legendHideBtn}
                              title={`Hide ${cat} from charts`}
                              onClick={e => { e.stopPropagation(); hideFromCharts(cat, isSub); }}
                            >
                              <span className="material-symbols-outlined" style={{ fontSize: 12 }}>visibility_off</span>
                            </button>
                          </>
                        )}
                      </div>
                    );
                  })}
                  {includedCategories.size > 0 && (
                    <button
                      className={styles.categoryFilterClear}
                      style={{ padding: 0, fontSize: 10, marginLeft: 4 }}
                      onClick={() => { clearCategoryFilters(); setPage(0); }}
                      type="button"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <div className={styles.chartModeGroup}>
                  {CHART_MODES.map(m => (
                    <button
                      key={m.key}
                      className={`${styles.chartModeBtn} ${chartMode === m.key ? styles.chartModeBtnActive : ''}`}
                      onClick={() => setChartMode(m.key)}
                      title={m.label}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: 16 }}>{m.icon}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
            {(chartHiddenCats.size > 0 || chartHiddenSubs.size > 0) && (
              <div className={styles.chartHiddenStrip}>
                <span className={styles.chartHiddenLabel}>Hidden from charts:</span>
                {[...chartHiddenCats].sort().map(name => (
                  <button
                    key={`cat-${name}`}
                    type="button"
                    className={styles.chartHiddenChip}
                    onClick={() => unhideFromCharts(name, false)}
                    title={`Show ${name} in charts`}
                  >
                    {name}
                    <span className="material-symbols-outlined" style={{ fontSize: 12 }}>close</span>
                  </button>
                ))}
                {[...chartHiddenSubs].sort().map(name => (
                  <button
                    key={`sub-${name}`}
                    type="button"
                    className={styles.chartHiddenChip}
                    onClick={() => unhideFromCharts(name, true)}
                    title={`Show ${name} in charts`}
                  >
                    {name}
                    <span className="material-symbols-outlined" style={{ fontSize: 12 }}>close</span>
                  </button>
                ))}
              </div>
            )}
            <SpendingChart
              months={barChartData.months}
              topCategories={barChartData.topCategories}
              maxTotal={barChartData.maxTotal}
              width={960}
              height={300}
              mode={chartMode}
              selectedMonth={selectedMonth}
              colorFor={colorFor}
              onMonthClick={key => {
                setSelectedMonth(prev => prev === key ? null : key);
                setPage(0);
              }}
              onSegmentClick={name => {
                // Clicking the synthetic 'Other' aggregate zooms into those categories
                // by setting them as the included-category filter.
                if (name === '__OTHER_AGGREGATE__') {
                  const members = barChartData.otherMembers || [];
                  if (members.length === 0) return;
                  setIncludedSubcategories(new Set());
                  setIncludedCategories(new Set(members));
                  setPage(0);
                  return;
                }
                if (barChartData.drillDown) {
                  setIncludedSubcategories(prev => {
                    const next = new Set(prev);
                    if (next.has(name)) next.delete(name); else next.add(name);
                    return next;
                  });
                } else {
                  setIncludedSubcategories(new Set());
                  setIncludedCategories(prev => {
                    const next = new Set(prev);
                    if (next.has(name)) next.delete(name); else next.add(name);
                    return next;
                  });
                }
                setPage(0);
              }}
            />
          </div>
        )}

        {/* Pie Chart */}
        {pieData.entries.length > 0 && (
          <div className={`${styles.pieCard} ${styles.chartRowPie}`}>
            <div className={styles.sectionLabel} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>{pieData.drillDown ? `${pieData.parent} — Subcategories` : 'Category Breakdown'}</span>
              {((pieData.drillDown && includedSubcategories.size > 0) || (!pieData.drillDown && includedCategories.size > 0)) && (
                <button
                  className={styles.categoryFilterClear}
                  style={{ padding: 0, fontSize: 10 }}
                  onClick={() => {
                    if (pieData.drillDown) setIncludedSubcategories(new Set());
                    else setIncludedCategories(new Set());
                    setPage(0);
                  }}
                >
                  Clear
                </button>
              )}
            </div>
            <div className={styles.pieChartWrap}>
              <PieChart
                entries={pieData.entries}
                total={pieData.total}
                size={160}
                colorFor={colorFor}
                highlightedNames={pieData.drillDown ? includedSubcategories : includedCategories}
                onSliceClick={name => {
                  if (pieData.drillDown) {
                    setIncludedSubcategories(prev => {
                      const next = new Set(prev);
                      if (next.has(name)) next.delete(name); else next.add(name);
                      return next;
                    });
                  } else {
                    // Clear subcategory filter when toggling categories — avoids stale filter mismatches
                    setIncludedSubcategories(new Set());
                    setIncludedCategories(prev => {
                      const next = new Set(prev);
                      if (next.has(name)) next.delete(name); else next.add(name);
                      return next;
                    });
                  }
                  setPage(0);
                }}
              />
              <div className={styles.pieCenter}>
                <div className={styles.pieCenterValue}>{fmt(pieData.total)}</div>
                <div className={styles.pieCenterLabel}>total</div>
              </div>
            </div>
            <div className={styles.pieLegend}>
              {pieData.entries.slice(0, 8).map((e, i) => {
                const highlightSet = pieData.drillDown ? includedSubcategories : includedCategories;
                const isActive = highlightSet.has(e.name);
                const dimmed = highlightSet.size > 0 && !isActive;
                return (
                  <div
                    key={e.name}
                    className={styles.pieLegendItem}
                    style={{ cursor: 'pointer', opacity: dimmed ? 0.5 : 1, fontWeight: isActive ? 700 : undefined }}
                    onClick={() => {
                      if (pieData.drillDown) {
                        setIncludedSubcategories(prev => {
                          const next = new Set(prev);
                          if (next.has(e.name)) next.delete(e.name); else next.add(e.name);
                          return next;
                        });
                      } else {
                        setIncludedSubcategories(new Set());
                        setIncludedCategories(prev => {
                          const next = new Set(prev);
                          if (next.has(e.name)) next.delete(e.name); else next.add(e.name);
                          return next;
                        });
                      }
                      setPage(0);
                    }}
                  >
                    <span className={styles.pieLegendDot} style={{ background: colorFor(e.name) }} />
                    <span className={styles.pieLegendName}>{e.name}</span>
                    <span className={styles.pieLegendPct}>{Math.round((e.value / pieData.total) * 100)}%</span>
                    <button
                      type="button"
                      className={styles.legendColorBtn}
                      title={`Change color for ${e.name}`}
                      onClick={ev => {
                        ev.stopPropagation();
                        const r = ev.currentTarget.getBoundingClientRect();
                        setColorPicker({ name: e.name, x: r.left, y: r.bottom + 4 });
                      }}
                      style={{ background: colorFor(e.name) }}
                    />
                    <button
                      type="button"
                      className={styles.legendHideBtn}
                      title={`Hide ${e.name} from charts`}
                      onClick={ev => { ev.stopPropagation(); hideFromCharts(e.name, pieData.drillDown); }}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: 12 }}>visibility_off</span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
        </div>
      )}

      {/* Main Grid */}
      <div className={styles.mainGrid}>
        {/* Table */}
        <div className={styles.tableCard}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th style={{ width: 36 }}>
                  <input
                    type="checkbox"
                    className={styles.checkbox}
                    checked={filtered.length > 0 && selectedIds.size === filtered.filter(t => t.transactionId).length}
                    onChange={toggleSelectAll}
                  />
                </th>
                {ALL_COLUMNS.filter(c => visibleColumns.has(c.key)).map(col => {
                  const w = columnWidths[col.key];
                  return (
                    <th key={col.key} style={{
                      width: w ? w : undefined,
                      minWidth: w ? w : undefined,
                      maxWidth: w ? w : undefined,
                      position: 'relative',
                    }}>
                      <button
                        className={styles.sortableHeader}
                        onClick={() => handleSort(col.key)}
                        type="button"
                      >
                        {col.label}
                        <span className="material-symbols-outlined" style={{
                          fontSize: 14,
                          opacity: sortCol === col.key ? 1 : 0,
                          transition: 'opacity 0.15s',
                        }}>
                          {sortDir === 'asc' ? 'arrow_upward' : 'arrow_downward'}
                        </span>
                      </button>
                      <span
                        onMouseDown={e => startResizeColumn(e, col.key, w || e.currentTarget.parentElement.offsetWidth)}
                        style={{
                          position: 'absolute',
                          top: 0,
                          right: 0,
                          width: 6,
                          height: '100%',
                          cursor: 'col-resize',
                          userSelect: 'none',
                          zIndex: 2,
                        }}
                        title="Drag to resize"
                      />
                    </th>
                  );
                })}
                <th style={{ width: 72 }}></th>
              </tr>
              <tr className={styles.filterRow}>
                <th></th>
                {[
                  { key: 'merchant', placeholder: 'Filter merchant' },
                  { key: 'description', placeholder: 'Filter description' },
                  { key: 'category', placeholder: 'Filter category' },
                  { key: 'subcategory', placeholder: 'Filter sub' },
                  { key: 'amount', placeholder: '$, >100, <50' },
                  { key: 'date', placeholder: 'yyyy or mon' },
                  { key: 'notes', placeholder: 'Filter notes' },
                  { key: 'institution', placeholder: 'Filter institution' },
                  { key: 'account', placeholder: 'Filter account' },
                  { key: 'statement', placeholder: 'e.g. Sep 3, current' },
                ].filter(c => visibleColumns.has(c.key)).map(col => (
                  <th key={col.key} style={{ padding: '4px 8px', background: 'var(--color-surface)' }}>
                    <input
                      type="text"
                      value={columnFilters[col.key] || ''}
                      onChange={e => {
                        const v = e.target.value;
                        setColumnFilters(prev => ({ ...prev, [col.key]: v }));
                        setPage(0);
                      }}
                      placeholder={col.placeholder}
                      style={{
                        width: '100%',
                        padding: '4px 8px',
                        fontSize: 11,
                        border: '1px solid var(--border-ghost)',
                        borderRadius: 4,
                        background: 'var(--color-surface-alt)',
                        color: 'var(--color-text-primary)',
                        fontWeight: 400,
                        textTransform: 'none',
                        letterSpacing: 'normal',
                      }}
                    />
                  </th>
                ))}
                <th style={{ padding: '4px 8px', background: 'var(--color-surface)' }}>
                  {Object.values(columnFilters).some(v => v) && (
                    <button
                      onClick={() => {
                        setColumnFilters({ merchant: '', description: '', category: '', subcategory: '', amount: '', date: '', institution: '', account: '', statement: '' });
                        setPage(0);
                      }}
                      title="Clear all column filters"
                      style={{ width: 24, height: 24, border: 'none', background: 'var(--color-surface-alt)', borderRadius: 4, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--color-text-secondary)' }}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: 14 }}>filter_alt_off</span>
                    </button>
                  )}
                </th>
              </tr>
            </thead>
            <tbody>
              {paginated.map((t, i) => {
                const rowId = t.transactionId || i;
                const isCatRow = editingId === rowId;
                const isSubRow = editingSubId === rowId;
                return (
                  <TransactionRow
                    key={rowId}
                    t={t}
                    i={i}
                    selectedIds={selectedIds}
                    visibleColumns={visibleColumns}
                    categoryRules={categoryRules}
                    subcategoryRules={subcategoryRules}
                    transactionNotes={transactionNotes}
                    accountNicknames={accountNicknames}
                    dropdownRef={dropdownRef}
                    subDropdownRef={subDropdownRef}
                    findMatchingRules={findMatchingRules}
                    toggleSelect={toggleSelect}
                    setEditingRule={setEditingRule}
                    setEditingId={setEditingId}
                    setNewCategoryText={setNewCategoryText}
                    setManageCategoriesMode={setManageCategoriesMode}
                    setRenamingCategory={setRenamingCategory}
                    setRenameText={setRenameText}
                    setShowHiddenCategories={setShowHiddenCategories}
                    handleCategorySelect={handleCategorySelect}
                    removeCategoryRule={removeCategoryRule}
                    flashSaved={flashSaved}
                    updateTransactionCategory={updateTransactionCategory}
                    renameCategory={renameCategory}
                    removeCategory={removeCategory}
                    unhideCategory={unhideCategory}
                    setEditingSubId={setEditingSubId}
                    setSubSearchText={setSubSearchText}
                    handleSubcategorySelect={handleSubcategorySelect}
                    removeSubcategoryRule={removeSubcategoryRule}
                    addSubcategoryRule={addSubcategoryRule}
                    updateTransactionDate={updateTransactionDate}
                    updateTransactionNote={updateTransactionNote}
                    setAccountNickname={setAccountNickname}
                    toggleHideTransaction={toggleHideTransaction}
                    splitTag={splitTags[t.transactionId]}
                    tagForSplit={tagForSplit}
                    untagSplit={untagSplit}
                    onExplainCard={setCardChoiceTxn}
                    statement={statementLabels.get(statementKey(t))}
                    amazonMatch={amazonMatches.get(t.transactionId)}
                    onOpenAmazonOrder={setAmazonOrderTxn}
                    watchMatches={watchMatchMap.get(t)}
                    onWatch={setWatchTxn}
                    onEditStatement={setEditingStatementAcct}
                    editingId={isCatRow ? editingId : null}
                    editingSubId={isSubRow ? editingSubId : null}
                    newCategoryText={isCatRow ? newCategoryText : ''}
                    manageCategoriesMode={isCatRow ? manageCategoriesMode : false}
                    renamingCategory={isCatRow ? renamingCategory : null}
                    renameText={isCatRow ? renameText : ''}
                    showHiddenCategories={isCatRow ? showHiddenCategories : false}
                    subSearchText={isSubRow ? subSearchText : ''}
                    categoryOptions={isCatRow ? categoryOptions : EMPTY_ARR}
                    hiddenCategoryList={isCatRow ? hiddenCategoryList : EMPTY_ARR}
                    transactions={(isCatRow || isSubRow) ? transactions : null}
                  />
                );
              })}
            </tbody>
          </table>

          {/* Load more */}
          {hasMore && (
            <div style={{ textAlign: 'center', padding: '20px 0' }}>
              <button
                onClick={() => setPage(p => p + 1)}
                style={{
                  padding: '10px 28px',
                  borderRadius: 10,
                  border: '1px solid var(--border, #e2e2e2)',
                  background: 'var(--surface, #fff)',
                  cursor: 'pointer',
                  fontSize: 14,
                  fontWeight: 500,
                }}
              >
                Load more ({filtered.length - paginated.length} remaining)
              </button>
            </div>
          )}
        </div>
      </div>

      </>}

      {/* Bulk category rule confirmation */}
      {pendingRule && (() => {
        const liveCount = getMatchCount(pendingRulePattern);
        return (
        <div className={styles.ruleOverlay}>
          <div className={styles.ruleDialog} ref={confirmRef}>
            <div className={styles.ruleDialogIcon}>
              <span className="material-symbols-outlined" style={{ fontSize: 24 }}>category</span>
            </div>
            <div className={styles.ruleDialogTitle}>
              Recategorize as "{pendingRule.newCategory}"
            </div>
            <div className={styles.ruleDialogDesc}>
              Match transactions containing:
            </div>
            <input
              type="text"
              value={pendingRulePattern}
              onChange={e => setPendingRulePattern(e.target.value)}
              style={{
                width: '100%', boxSizing: 'border-box', padding: '8px 12px',
                fontSize: 13, fontFamily: 'var(--font-body)',
                border: '1px solid var(--border-ghost)', borderRadius: 8,
                outline: 'none', background: 'var(--color-surface-alt, #f5f5f5)',
                marginBottom: 8,
              }}
              autoFocus
            />
            <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', marginBottom: 12 }}>
              <strong>{liveCount}</strong> transaction{liveCount !== 1 ? 's' : ''} match this pattern
            </div>
            <div className={styles.ruleDialogActions}>
              <button
                className={styles.ruleBtn}
                onClick={() => {
                  updateTransactionCategory(pendingRule.transactionId, pendingRule.index, pendingRule.newCategory);
                  flashSaved();
                  setPendingRule(null);
                }}
              >
                Just this one
              </button>
              <button
                className={styles.ruleBtnPrimary}
                disabled={!pendingRulePattern.trim()}
                onClick={() => {
                  addCategoryRule(pendingRulePattern.trim(), pendingRule.amount, pendingRule.newCategory);
                  flashSaved();
                  setPendingRule(null);
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 16 }}>auto_fix_high</span>
                Apply to all {liveCount} + create rule
              </button>
            </div>
            <div className={styles.ruleDialogHint}>
              Shorten the pattern to match more transactions (e.g. "DoorDash" instead of the full name)
            </div>
          </div>
        </div>
        );
      })()}

      {/* Subcategory rule confirmation */}
      {pendingSubRule && (() => {
        const liveSubCount = getMatchCount(pendingSubRulePattern);
        return (
        <div className={styles.ruleOverlay}>
          <div className={styles.ruleDialog}>
            <div className={styles.ruleDialogIcon}>
              <span className="material-symbols-outlined" style={{ fontSize: 24 }}>bookmark</span>
            </div>
            <div className={styles.ruleDialogTitle}>
              Set subcategory to "{pendingSubRule.newSubcategory}"
            </div>
            <div className={styles.ruleDialogDesc}>
              Match transactions containing:
            </div>
            <input
              type="text"
              value={pendingSubRulePattern}
              onChange={e => setPendingSubRulePattern(e.target.value)}
              style={{
                width: '100%', boxSizing: 'border-box', padding: '8px 12px',
                fontSize: 13, fontFamily: 'var(--font-body)',
                border: '1px solid var(--border-ghost)', borderRadius: 8,
                outline: 'none', background: 'var(--color-surface-alt, #f5f5f5)',
                marginBottom: 8,
              }}
              autoFocus
            />
            <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', marginBottom: 12 }}>
              <strong>{liveSubCount}</strong> transaction{liveSubCount !== 1 ? 's' : ''} match this pattern
            </div>
            <div className={styles.ruleDialogActions}>
              <button
                className={styles.ruleBtn}
                onClick={() => setPendingSubRule(null)}
              >
                Just this one
              </button>
              <button
                className={styles.ruleBtnPrimary}
                disabled={!pendingSubRulePattern.trim()}
                onClick={() => {
                  addSubcategoryRule(pendingSubRulePattern.trim(), pendingSubRule.newSubcategory);
                  flashSaved();
                  setPendingSubRule(null);
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 16 }}>auto_fix_high</span>
                Apply to all {liveSubCount} + create rule
              </button>
            </div>
            <div className={styles.ruleDialogHint}>
              Shorten the pattern to match more transactions (e.g. "DoorDash" instead of the full name)
            </div>
          </div>
        </div>
        );
      })()}

      {watchTxn && (
        <WatchVendorModal
          txn={watchTxn}
          rules={watchRules}
          transactions={transactions}
          onClose={() => setWatchTxn(null)}
          onSave={next => { setWatchedVendors(next); setWatchTxn(null); flashSaved(); }}
        />
      )}

      {/* Edit Rules Dialog */}
      {amazonOrderTxn && amazonMatches.get(amazonOrderTxn.transactionId) && (
        <AmazonOrderModal
          txn={amazonOrderTxn}
          match={amazonMatches.get(amazonOrderTxn.transactionId)}
          charges={amazonOrderCharges}
          onClose={() => setAmazonOrderTxn(null)}
        />
      )}
      {editingStatementAcct && (
        <StatementDayModal
          account={editingStatementAcct}
          accountName={accountNicknames[editingStatementAcct] || editingStatementAcct}
          card={statements.cards.get(editingStatementAcct.trim()) || { day: null, source: null }}
          setDay={statementCloseDays?.[editingStatementAcct.trim()] || null}
          onSave={day => { setStatementCloseDay(editingStatementAcct.trim(), day); setEditingStatementAcct(null); flashSaved(); }}
          onClose={() => setEditingStatementAcct(null)}
        />
      )}
      {cardChoiceTxn && (() => {
        // Same account → card resolution as the Card Promotions tab: an
        // explicit mapping wins, otherwise guess from the name or nickname.
        const acct = cardChoiceTxn.account || '';
        const shown = (accountGroups && accountGroups[acct]) || (accountNicknames && accountNicknames[acct]) || acct;
        return (
          <CardChoiceModal
            txn={cardChoiceTxn}
            usedKey={(cardMap && cardMap[acct]) || detectCardKey(acct, shown)}
            accountName={shown}
            onClose={closeCardChoice}
          />
        );
      })()}
      {editingRule && (() => {
        const inputStyle = {
          width: '100%', boxSizing: 'border-box', padding: '8px 12px',
          fontSize: 13, fontFamily: 'var(--font-body)',
          border: '1px solid var(--border-ghost)', borderRadius: 8,
          outline: 'none', background: 'var(--color-surface-alt, #f5f5f5)',
        };
        const labelStyle = { display: 'block', fontSize: 11, fontWeight: 600, color: 'var(--color-text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 };
        const ruleOpts = r => ({ sign: r.sign || null, minAmount: r.min, maxAmount: r.max });
        const ruleHasFilter = r => !!(r.pattern && r.pattern.trim()) || !!r.sign || (r.min !== '' && r.min != null) || (r.max !== '' && r.max != null);
        const subsForCategory = forCat => {
          const allSubs = new Set();
          if (forCat) {
            (SUBCATEGORIES[forCat] || []).forEach(s => allSubs.add(s));
            (transactions || []).forEach(t => {
              if ((t.category || '') === forCat && t.subcategory) allSubs.add(t.subcategory);
            });
          } else {
            for (const cat in SUBCATEGORIES) (SUBCATEGORIES[cat] || []).forEach(s => allSubs.add(s));
            (transactions || []).forEach(t => { if (t.subcategory) allSubs.add(t.subcategory); });
          }
          return [...allSubs].sort();
        };
        const updateCatRule = (i, patch) => setEditingRule(prev => ({
          ...prev,
          catRules: prev.catRules.map((r, idx) => idx === i ? { ...r, ...patch } : r),
        }));
        const updateSubRule = (i, patch) => setEditingRule(prev => ({
          ...prev,
          subRules: prev.subRules.map((r, idx) => idx === i ? { ...r, ...patch } : r),
        }));
        const removeCatItem = i => setEditingRule(prev => ({ ...prev, catRules: prev.catRules.filter((_, idx) => idx !== i) }));
        const removeSubItem = i => setEditingRule(prev => ({ ...prev, subRules: prev.subRules.filter((_, idx) => idx !== i) }));
        const addCatItem = () => setEditingRule(prev => ({
          ...prev,
          catRules: [...prev.catRules, { index: -1, pattern: prev.txnDescription || '', target: prev.txnCategory || '', sign: '', min: '', max: '' }],
        }));
        const addSubItem = () => setEditingRule(prev => ({
          ...prev,
          subRules: [...prev.subRules, { index: -1, pattern: prev.txnDescription || '', target: prev.txnSubcategory || '', sign: '', min: '', max: '' }],
        }));
        return (
          <div className={styles.ruleOverlay}>
            <div className={styles.ruleDialog} style={{ maxWidth: 480, maxHeight: '90vh', overflowY: 'auto' }}>
              <div className={styles.ruleDialogIcon}>
                <span className="material-symbols-outlined" style={{ fontSize: 24, color: 'var(--color-secondary, #0058be)' }}>tune</span>
              </div>
              <div className={styles.ruleDialogTitle}>Edit Auto-Categorization Rules</div>
              <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)', marginTop: -4, marginBottom: 12, lineHeight: 1.4 }}>
                Add multiple rules with different filters (e.g. positive vs. negative amounts). The first matching rule wins.
              </div>

              {/* Category Rules Section */}
              <div style={{ border: '1px solid var(--border-ghost)', borderRadius: 10, padding: 14, marginBottom: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 700, color: 'var(--color-secondary, #0058be)' }}>
                    <span className="material-symbols-outlined" style={{ fontSize: 16 }}>auto_fix_high</span>
                    Category Rules{editingRule.catRules.length > 0 ? ` (${editingRule.catRules.length})` : ''}
                  </div>
                  <button
                    type="button"
                    onClick={addCatItem}
                    style={{ background: 'none', border: '1px solid var(--color-secondary, #0058be)', borderRadius: 6, cursor: 'pointer', padding: '3px 10px', color: 'var(--color-secondary, #0058be)', display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 600 }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: 13 }}>add</span>
                    Add rule
                  </button>
                </div>
                {editingRule.catRules.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', fontStyle: 'italic' }}>No category rules</div>
                ) : editingRule.catRules.map((r, i) => {
                  const hasFilter = ruleHasFilter(r);
                  const matchCount = hasFilter ? getMatchCount(r.pattern, ruleOpts(r)) : 0;
                  return (
                    <div key={i} style={{ border: '1px solid var(--border-ghost)', borderRadius: 8, padding: 10, marginBottom: i === editingRule.catRules.length - 1 ? 0 : 8, background: 'var(--color-surface, #fff)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-secondary)' }}>Rule {i + 1}</div>
                        <button
                          type="button"
                          title="Remove this rule"
                          onClick={() => removeCatItem(i)}
                          style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 2, color: '#ba1a1a', display: 'flex', alignItems: 'center', gap: 4, fontSize: 11 }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: 14 }}>delete</span>
                        </button>
                      </div>
                      <div style={{ marginBottom: 6 }}>
                        <label style={labelStyle}>Pattern (contains)</label>
                        <input type="text" value={r.pattern} onChange={e => updateCatRule(i, { pattern: e.target.value })} style={inputStyle} />
                      </div>
                      <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                        <div style={{ flex: 1 }}>
                          <label style={labelStyle}>Sign</label>
                          <select value={r.sign || ''} onChange={e => updateCatRule(i, { sign: e.target.value })} style={{ ...inputStyle, cursor: 'pointer' }}>
                            <option value="">Any</option>
                            <option value="positive">Positive (+)</option>
                            <option value="negative">Negative (−)</option>
                          </select>
                        </div>
                        <div style={{ flex: 1 }}>
                          <label style={labelStyle}>Min |amt|</label>
                          <input type="number" placeholder="—" value={r.min} onChange={e => updateCatRule(i, { min: e.target.value })} style={inputStyle} />
                        </div>
                        <div style={{ flex: 1 }}>
                          <label style={labelStyle}>Max |amt|</label>
                          <input type="number" placeholder="—" value={r.max} onChange={e => updateCatRule(i, { max: e.target.value })} style={inputStyle} />
                        </div>
                      </div>
                      <div>
                        <label style={labelStyle}>Assigns to category</label>
                        <select value={r.target} onChange={e => updateCatRule(i, { target: e.target.value })} style={{ ...inputStyle, cursor: 'pointer' }}>
                          <option value="">— Select —</option>
                          {categoryOptions.map(o => <option key={o} value={o}>{o}</option>)}
                          {r.target && !categoryOptions.includes(r.target) && <option value={r.target}>{r.target}</option>}
                        </select>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)', marginTop: 6 }}><strong>{matchCount}</strong> match{matchCount !== 1 ? 'es' : ''}</div>
                    </div>
                  );
                })}
              </div>

              {/* Subcategory Rules Section */}
              <div style={{ border: '1px solid var(--border-ghost)', borderRadius: 10, padding: 14, marginBottom: 16 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 700, color: '#7c3aed' }}>
                    <span className="material-symbols-outlined" style={{ fontSize: 16 }}>bookmark</span>
                    Subcategory Rules{editingRule.subRules.length > 0 ? ` (${editingRule.subRules.length})` : ''}
                  </div>
                  <button
                    type="button"
                    onClick={addSubItem}
                    style={{ background: 'none', border: '1px solid #7c3aed', borderRadius: 6, cursor: 'pointer', padding: '3px 10px', color: '#7c3aed', display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 600 }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: 13 }}>add</span>
                    Add rule
                  </button>
                </div>
                {editingRule.subRules.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', fontStyle: 'italic' }}>No subcategory rules</div>
                ) : editingRule.subRules.map((r, i) => {
                  const hasFilter = ruleHasFilter(r);
                  const matchCount = hasFilter ? getMatchCount(r.pattern, ruleOpts(r)) : 0;
                  // Subcategory options derive from the matching category rule's target if any,
                  // otherwise from the txn's current category.
                  const matchedCatRule = editingRule.catRules.find(cr => ruleHasFilter(cr) && cr.target);
                  const forCat = (matchedCatRule && matchedCatRule.target) || editingRule.txnCategory || '';
                  const subOptions = subsForCategory(forCat);
                  return (
                    <div key={i} style={{ border: '1px solid var(--border-ghost)', borderRadius: 8, padding: 10, marginBottom: i === editingRule.subRules.length - 1 ? 0 : 8, background: 'var(--color-surface, #fff)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-secondary)' }}>Rule {i + 1}</div>
                        <button
                          type="button"
                          title="Remove this rule"
                          onClick={() => removeSubItem(i)}
                          style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 2, color: '#ba1a1a', display: 'flex', alignItems: 'center', gap: 4, fontSize: 11 }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: 14 }}>delete</span>
                        </button>
                      </div>
                      <div style={{ marginBottom: 6 }}>
                        <label style={labelStyle}>Pattern (contains)</label>
                        <input type="text" value={r.pattern} onChange={e => updateSubRule(i, { pattern: e.target.value })} style={inputStyle} />
                      </div>
                      <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                        <div style={{ flex: 1 }}>
                          <label style={labelStyle}>Sign</label>
                          <select value={r.sign || ''} onChange={e => updateSubRule(i, { sign: e.target.value })} style={{ ...inputStyle, cursor: 'pointer' }}>
                            <option value="">Any</option>
                            <option value="positive">Positive (+)</option>
                            <option value="negative">Negative (−)</option>
                          </select>
                        </div>
                        <div style={{ flex: 1 }}>
                          <label style={labelStyle}>Min |amt|</label>
                          <input type="number" placeholder="—" value={r.min} onChange={e => updateSubRule(i, { min: e.target.value })} style={inputStyle} />
                        </div>
                        <div style={{ flex: 1 }}>
                          <label style={labelStyle}>Max |amt|</label>
                          <input type="number" placeholder="—" value={r.max} onChange={e => updateSubRule(i, { max: e.target.value })} style={inputStyle} />
                        </div>
                      </div>
                      <div>
                        <label style={labelStyle}>Assigns to subcategory</label>
                        <select value={r.target} onChange={e => updateSubRule(i, { target: e.target.value })} style={{ ...inputStyle, cursor: 'pointer' }}>
                          <option value="">— Select —</option>
                          {subOptions.map(o => <option key={o} value={o}>{o}</option>)}
                          {r.target && !subOptions.includes(r.target) && <option value={r.target}>{r.target}</option>}
                        </select>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)', marginTop: 6 }}><strong>{matchCount}</strong> match{matchCount !== 1 ? 'es' : ''}</div>
                    </div>
                  );
                })}
              </div>

              <div className={styles.ruleDialogActions}>
                <button className={styles.ruleBtn} onClick={() => setEditingRule(null)}>Cancel</button>
                <button
                  className={styles.ruleBtnPrimary}
                  onClick={() => {
                    // Three-way diff against the snapshot of indices we opened with:
                    // 1. Original index missing from the kept list → remove.
                    // 2. Original index present → update in place.
                    // 3. New entry (index === -1) with valid filter+target → add.
                    const keptCatIdxs = new Set(editingRule.catRules.filter(r => r.index >= 0).map(r => r.index));
                    const keptSubIdxs = new Set(editingRule.subRules.filter(r => r.index >= 0).map(r => r.index));
                    const origCatIdxs = editingRule._origCatIdxs || [];
                    const origSubIdxs = editingRule._origSubIdxs || [];
                    const catToRemove = origCatIdxs.filter(idx => !keptCatIdxs.has(idx));
                    const subToRemove = origSubIdxs.filter(idx => !keptSubIdxs.has(idx));

                    // Remove highest-first so earlier indices remain stable until we touch them.
                    [...catToRemove].sort((a, b) => b - a).forEach(idx => removeCategoryRule(idx));
                    [...subToRemove].sort((a, b) => b - a).forEach(idx => removeSubcategoryRule(idx));

                    const remapIndex = (origIdx, removed) => {
                      let shift = 0;
                      for (const r of removed) if (r < origIdx) shift++;
                      return origIdx - shift;
                    };

                    for (const r of editingRule.catRules) {
                      if (!ruleHasFilter(r) || !r.target) continue;
                      const pat = (r.pattern || '').trim();
                      const optsOut = { sign: r.sign || null, minAmount: r.min, maxAmount: r.max };
                      if (r.index >= 0) {
                        updateCategoryRule(remapIndex(r.index, catToRemove), pat, r.target, optsOut);
                      } else {
                        addCategoryRule(pat, null, r.target, optsOut);
                      }
                    }
                    for (const r of editingRule.subRules) {
                      if (!ruleHasFilter(r) || !r.target) continue;
                      const pat = (r.pattern || '').trim();
                      const optsOut = { sign: r.sign || null, minAmount: r.min, maxAmount: r.max };
                      if (r.index >= 0) {
                        updateSubcategoryRule(remapIndex(r.index, subToRemove), pat, r.target, optsOut);
                      } else {
                        addSubcategoryRule(pat, r.target, optsOut);
                      }
                    }
                    flashSaved();
                    setEditingRule(null);
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: 16 }}>save</span>
                  Save
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Saved toast */}
      <div className={`${styles.savedToast} ${savedToast ? styles.savedToastVisible : ''}`}>
        <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
          {toastMsg && !toastMsg.ok ? 'error' : 'check_circle'}
        </span>
        {toastMsg ? toastMsg.text : 'Saved!'}
      </div>

      {/* Color picker popover */}
      {colorPicker && (
        <div
          ref={colorPickerRef}
          className={styles.colorPickerPopover}
          style={{ left: colorPicker.x, top: colorPicker.y }}
        >
          <div className={styles.colorPickerLabel}>{colorPicker.name}</div>
          <div className={styles.colorPickerSwatches}>
            {COLOR_PICKER_PRESETS.map(hex => (
              <button
                key={hex}
                type="button"
                className={styles.colorPickerSwatch}
                style={{ background: hex }}
                title={hex}
                onClick={() => {
                  setCategoryColor(colorPicker.name, hex);
                  setColorPicker(null);
                }}
              />
            ))}
          </div>
          <div className={styles.colorPickerRow}>
            <label className={styles.colorPickerCustom}>
              <span>Custom</span>
              <input
                type="color"
                value={colorFor(colorPicker.name)}
                onChange={e => setCategoryColor(colorPicker.name, e.target.value)}
              />
            </label>
            <button
              type="button"
              className={styles.colorPickerReset}
              onClick={() => {
                resetCategoryColor(colorPicker.name);
                setColorPicker(null);
              }}
              disabled={!categoryColors[colorPicker.name]}
            >
              Reset
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
