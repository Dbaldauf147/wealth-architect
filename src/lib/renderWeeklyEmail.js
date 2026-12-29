/* Render a weekly summary object (from buildWeeklySummary) to HTML suitable
   for an email client. Inline styles only — email clients strip <style> tags. */

function money(n) {
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/* A date-only string is parsed as UTC midnight, and every timezone west of
   Greenwich then renders it as the day before — a charge on the 24th printed
   as "Aug 23" in the mail. Pin those to local noon so the calendar day
   survives; timestamps that carry a real instant are left alone. */
function emailDate(value) {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-').map(Number);
    return new Date(y, m - 1, d, 12);
  }
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d;
}

function shortDate(iso) {
  const d = emailDate(iso);
  if (!d) return String(iso ?? '');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

// Table cells want "Aug 24", not "Aug 24, 2026" — the section is a 30-day
// window, so the year is noise in every row.
function dayMonth(iso) {
  const d = emailDate(iso);
  if (!d) return String(iso ?? '');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Under Top Categories' "Uncategorized" bar: the transactions that make it
// up, indented, so the row explains itself. Ten at most; the rest counted.
const UNCAT_SHOWN = 10;
function uncatCategoryRows(txns) {
  const rows = txns.slice(0, UNCAT_SHOWN).map(t => `
            <tr>
              <td style="padding:2px 12px 2px 0;font-size:12px;color:#64748b;white-space:nowrap;vertical-align:top;">${dayMonth(t.date)}</td>
              <td style="padding:2px 0;font-size:12px;color:#334155;vertical-align:top;">${escapeHtml(t.description)}${t.account ? `<span style="color:#94a3b8;"> · ${escapeHtml(t.account)}</span>` : ''}</td>
              <td style="padding:2px 0 2px 12px;font-size:12px;color:#111;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;vertical-align:top;">${money(Math.abs(t.amount))}</td>
            </tr>`).join('');
  const more = txns.length > UNCAT_SHOWN
    ? `<div style="font-size:12px;color:#64748b;padding-top:4px;">…and ${txns.length - UNCAT_SHOWN} more.</div>`
    : '';
  return `
      <tr data-uncategorized-txns>
        <td colspan="3" style="padding:0 0 8px 16px;">
          <div style="border-left:2px solid #e2e8f0;padding-left:12px;">
            <table role="presentation" width="100%" style="border-collapse:collapse;">${rows}
            </table>${more}
          </div>
        </td>
      </tr>`;
}

// Pick an axis maximum and tick step that land on round dollar amounts ($250,
// $500, $1,000 …) rather than arbitrary fractions of the data max, so the Y
// labels read as real money.
function niceScale(rawMax, targetTicks = 4) {
  const max = Math.max(rawMax, 1);
  const rough = max / targetTicks;
  const mag = Math.pow(10, Math.floor(Math.log10(rough)));
  const norm = rough / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const count = Math.max(1, Math.ceil(max / step));
  return { yMax: step * count, step, ticks: Array.from({ length: count + 1 }, (_, i) => i * step) };
}

// Axis money label: whole dollars with thousands separators, keeping a decimal
// only when the step itself is fractional (e.g. a $2.50 step on a tiny week).
function fmtAxisDollar(v, step) {
  const digits = step >= 1 ? (Number.isInteger(step) ? 0 : 1) : 2;
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

// Shared chart geometry. The extra bottom padding leaves room for a second
// line of X labels (the calendar dates / axis caption).
const CHART = {
  w: 560,
  h: 236,
  pad: { top: 16, right: 16, bottom: 44, left: 62 },
};

// Build an inline SVG of the cumulative-daily-spend comparison (this month
// vs. last month), mirroring the Overview page chart. Inline SVG renders
// in most modern email clients (Apple Mail, Gmail web, iOS Mail). For
// clients that strip it (older Outlook), the text headline below provides
// the same information.
function renderMonthCompareSvg(mc) {
  const VB_W = CHART.w;
  const VB_H = CHART.h;
  const pad = CHART.pad;
  const cW = VB_W - pad.left - pad.right;
  const cH = VB_H - pad.top - pad.bottom;
  const maxDay = Math.max(mc.thisMonthDays, mc.lastMonthDays);
  const scale = niceScale(Math.max(
    mc.cumThis[mc.today] || 0,
    mc.cumLast[mc.lastMonthDays] || 0,
    1,
  ));
  const yMax = scale.yMax;

  const xPos = day => pad.left + ((day - 1) / Math.max(1, maxDay - 1)) * cW;
  const yPos = amt => pad.top + cH - (amt / yMax) * cH;

  const thisPts = [];
  for (let i = 1; i <= mc.today; i++) thisPts.push({ x: xPos(i), y: yPos(mc.cumThis[i]) });
  const lastPts = [];
  for (let i = 1; i <= mc.lastMonthDays; i++) lastPts.push({ x: xPos(i), y: yPos(mc.cumLast[i]) });
  const lastPath = lastPts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const thisPath = thisPts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');

  const yTicks = scale.ticks;
  // Day-of-month ticks. The last one is dropped when it would collide with the
  // month-end tick that always gets a label.
  const xTickDays = [1, 5, 10, 15, 20, 25, maxDay]
    .filter((v, i, a) => a.indexOf(v) === i)
    .filter(d => d === maxDay || maxDay - d >= 3);

  const gridLines = yTicks.map((t, i) => {
    const y = yPos(t).toFixed(1);
    const dash = i === 0 ? '0' : '2 4';
    return `<line x1="${pad.left}" x2="${VB_W - pad.right}" y1="${y}" y2="${y}" stroke="#e2e8f0" stroke-width="1" stroke-dasharray="${dash}" />`;
  }).join('');

  const yLabels = yTicks.map(t => {
    const y = (yPos(t) + 4).toFixed(1);
    return `<text x="${pad.left - 8}" y="${y}" text-anchor="end" font-size="10" fill="#94a3b8" font-family="-apple-system,'Segoe UI',sans-serif">${fmtAxisDollar(t, scale.step)}</text>`;
  }).join('');

  // Both months share a day-of-month axis, so the ticks are day numbers with a
  // caption underneath saying what they are, rather than a single month's dates.
  const xLabelY = VB_H - pad.bottom + 16;
  const xLabels = xTickDays.map(d => {
    return `<text x="${xPos(d).toFixed(1)}" y="${xLabelY}" text-anchor="middle" font-size="10" fill="#94a3b8" font-family="-apple-system,'Segoe UI',sans-serif">${d}</text>`;
  }).join('')
    + `<text x="${(pad.left + (VB_W - pad.right)) / 2}" y="${xLabelY + 16}" text-anchor="middle" font-size="10" fill="#94a3b8" font-family="-apple-system,'Segoe UI',sans-serif">Day of month · ${escapeHtml(mc.thisMonthLabel)} vs ${escapeHtml(mc.lastMonthLabel)}</text>`;

  const lastLine = lastPts.length >= 2
    ? `<path d="${lastPath}" fill="none" stroke="#94a3b8" stroke-width="2" stroke-dasharray="4 4" stroke-linecap="round" stroke-linejoin="round" />`
    : '';
  const thisLine = thisPts.length >= 2
    ? `<path d="${thisPath}" fill="none" stroke="#0058be" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />`
    : '';

  let todayDot = '';
  if (thisPts.length > 0) {
    const last = thisPts[thisPts.length - 1];
    todayDot = `
      <line x1="${last.x.toFixed(1)}" x2="${last.x.toFixed(1)}" y1="${pad.top}" y2="${VB_H - pad.bottom}" stroke="#0058be" stroke-width="1" stroke-dasharray="2 3" opacity="0.4" />
      <circle cx="${last.x.toFixed(1)}" cy="${last.y.toFixed(1)}" r="5" fill="#0058be" stroke="#ffffff" stroke-width="2" />`;
  }
  let priorDot = '';
  if (mc.today <= mc.lastMonthDays) {
    const x = xPos(mc.today).toFixed(1);
    const y = yPos(mc.cumLast[mc.today] || 0).toFixed(1);
    priorDot = `<circle cx="${x}" cy="${y}" r="4" fill="#94a3b8" stroke="#ffffff" stroke-width="2" />`;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${VB_W} ${VB_H}" width="100%" preserveAspectRatio="xMidYMid meet" style="display:block;max-width:100%;height:auto;">${gridLines}${yLabels}${xLabels}${lastLine}${thisLine}${priorDot}${todayDot}</svg>`;
}

// Inline SVG of this-week-vs-normal cumulative spend (Mon→Sun), mirroring the
// Overview page Weekly view. Solid blue = this week through today; dotted gray
// = the recent-average ("normal") week.
function renderWeekCompareSvg(wc) {
  const VB_W = CHART.w;
  const VB_H = CHART.h;
  const pad = CHART.pad;
  const cW = VB_W - pad.left - pad.right;
  const cH = VB_H - pad.top - pad.bottom;
  const { dayLabels, dayDates, todayIdx, thisCum, normalCum } = wc;
  const scale = niceScale(Math.max(thisCum[todayIdx] || 0, normalCum[6] || 0, 1));
  const yMax = scale.yMax;

  const xPos = idx => pad.left + (idx / 6) * cW;
  const yPos = amt => pad.top + cH - (amt / yMax) * cH;

  const thisPts = [];
  for (let i = 0; i <= todayIdx; i++) thisPts.push({ x: xPos(i), y: yPos(thisCum[i]) });
  const normalPts = [];
  for (let i = 0; i < 7; i++) normalPts.push({ x: xPos(i), y: yPos(normalCum[i]) });
  const normalPath = normalPts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const thisPath = thisPts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');

  const yTicks = scale.ticks;

  const gridLines = yTicks.map((t, i) => {
    const y = yPos(t).toFixed(1);
    const dash = i === 0 ? '0' : '2 4';
    return `<line x1="${pad.left}" x2="${VB_W - pad.right}" y1="${y}" y2="${y}" stroke="#e2e8f0" stroke-width="1" stroke-dasharray="${dash}" />`;
  }).join('');

  const yLabels = yTicks.map(t => {
    const y = (yPos(t) + 4).toFixed(1);
    return `<text x="${pad.left - 8}" y="${y}" text-anchor="end" font-size="10" fill="#94a3b8" font-family="-apple-system,'Segoe UI',sans-serif">${fmtAxisDollar(t, scale.step)}</text>`;
  }).join('');

  // Weekday name on the first line, the actual calendar date (M/D) beneath it.
  const xLabelY = VB_H - pad.bottom + 16;
  const xLabels = dayLabels.map((lbl, i) => {
    const x = xPos(i).toFixed(1);
    const isToday = i === todayIdx;
    const name = `<text x="${x}" y="${xLabelY}" text-anchor="middle" font-size="10" fill="${isToday ? '#0058be' : '#64748b'}" font-weight="${isToday ? '700' : '400'}" font-family="-apple-system,'Segoe UI',sans-serif">${lbl}</text>`;
    const date = dayDates && dayDates[i]
      ? `<text x="${x}" y="${xLabelY + 14}" text-anchor="middle" font-size="9" fill="${isToday ? '#0058be' : '#94a3b8'}" font-family="-apple-system,'Segoe UI',sans-serif">${dayDates[i]}</text>`
      : '';
    return name + date;
  }).join('');

  const normalLine = normalPts.length >= 2
    ? `<path d="${normalPath}" fill="none" stroke="#94a3b8" stroke-width="2" stroke-dasharray="4 4" stroke-linecap="round" stroke-linejoin="round" />`
    : '';
  const thisLine = thisPts.length >= 2
    ? `<path d="${thisPath}" fill="none" stroke="#0058be" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />`
    : '';

  let todayDot = '';
  if (thisPts.length > 0) {
    const last = thisPts[thisPts.length - 1];
    todayDot = `
      <line x1="${last.x.toFixed(1)}" x2="${last.x.toFixed(1)}" y1="${pad.top}" y2="${VB_H - pad.bottom}" stroke="#0058be" stroke-width="1" stroke-dasharray="2 3" opacity="0.4" />
      <circle cx="${last.x.toFixed(1)}" cy="${last.y.toFixed(1)}" r="5" fill="#0058be" stroke="#ffffff" stroke-width="2" />`;
  }
  const nx = xPos(todayIdx).toFixed(1);
  const ny = yPos(normalCum[todayIdx] || 0).toFixed(1);
  const priorDot = `<circle cx="${nx}" cy="${ny}" r="4" fill="#94a3b8" stroke="#ffffff" stroke-width="2" />`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${VB_W} ${VB_H}" width="100%" preserveAspectRatio="xMidYMid meet" style="display:block;max-width:100%;height:auto;">${gridLines}${yLabels}${xLabels}${normalLine}${thisLine}${priorDot}${todayDot}</svg>`;
}

// Categorical slots, in fixed order (dataviz reference palette; adjacent pairs
// validated for colour-blind separation). Three of them sit under 3:1 against
// white, which is why every chart using them has a legend table with the
// figures beside it. The fold-in "everything else" row is always the gray.
const SERIES = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#6250d6'];
const SERIES_OTHER = '#94a3b8';
// Base salary and commission keep their colour whether or not the other is there.
// The Overshot chart's colours, for the month block that mirrors its hover card.
const MONTH_COLOURS = { base: '#2a78d6', commission: '#8dbcf2', other: '#0e9aa7', spending: '#eb6834', due: '#5b97de' };

// Drawn 720 wide and shown across the email's full width (`show`), so its
// type reads larger than the half-width charts above it.
const SOFAR = { w: 720, h: 236, show: 904, pad: { top: 44, right: 112, bottom: 34, left: 92 } };

// The month in progress as two horizontal bars on one dollar axis. Income is
// stacked: what has arrived (base salary, commission, other income) solid, the
// income still due dashed, so the bar ends at the month's expected income.
// Spending sits under it, with the distance to expected income marked.
function renderMonthSoFarSvg(ms) {
  const { w, h, pad } = SOFAR;
  const { parts: p, expected: e } = ms;
  const whole = n => `$${Math.round(n).toLocaleString('en-US')}`;
  const incomeEnd = e ? Math.max(e.projected, ms.income) : ms.income;
  // The longer bar runs the full width; ticks stop where the data does.
  const max = Math.max(incomeEnd, ms.spending, 1);
  const scale = niceScale(max, 5);
  const cW = w - pad.left - pad.right;
  const x = v => pad.left + (v / max) * cW;
  const barH = 46;
  const top1 = pad.top;
  const top2 = pad.top + barH + 34;
  const base = h - pad.bottom;
  const font = `font-family="-apple-system,'Segoe UI',sans-serif"`;
  const CH = 0.62; // a character's width, as a share of the font size (DejaVu Sans runs wide)

  const grid = scale.ticks.filter(t => t <= max).map((t, i) => `
    <line x1="${x(t).toFixed(1)}" x2="${x(t).toFixed(1)}" y1="${top1 - 6}" y2="${base}" stroke="#e2e8f0" stroke-width="1" stroke-dasharray="${i === 0 ? '0' : '2 4'}" />
    <text x="${x(t).toFixed(1)}" y="${base + 20}" text-anchor="middle" font-size="13" fill="#64748b" ${font}>${fmtAxisDollar(t, scale.step)}</text>`).join('');

  // One bar: segments 2px apart, the last one rounded at the data end.
  const stack = (top, segs) => {
    const live = segs.filter(s2 => s2.v > 0.005);
    let acc = 0;
    return live.map((s2, i) => {
      const x0 = x(acc) + (i > 0 ? 2 : 0);
      acc += s2.v;
      const x1 = x(acc);
      const wd = x1 - x0;
      if (wd <= 0) return '';
      const last = i === live.length - 1;
      if (s2.due) {
        // Still to come: a tint of its colour inside a dashed outline.
        return `<rect x="${(x0 + 1).toFixed(1)}" y="${top + 1}" width="${Math.max(0, wd - 2).toFixed(1)}" height="${barH - 2}" rx="${Math.min(5, wd / 2).toFixed(1)}" fill="${s2.color}" fill-opacity="0.16" stroke="${s2.color}" stroke-width="2" stroke-dasharray="6 4" />`;
      }
      if (last) {
        const r = Math.min(5, wd, barH / 2);
        return `<path d="M${x0.toFixed(1)},${top} H${(x1 - r).toFixed(1)} Q${x1.toFixed(1)},${top} ${x1.toFixed(1)},${top + r} V${top + barH - r} Q${x1.toFixed(1)},${top + barH} ${(x1 - r).toFixed(1)},${top + barH} H${x0.toFixed(1)} Z" fill="${s2.color}" />`;
      }
      return `<rect x="${x0.toFixed(1)}" y="${top}" width="${wd.toFixed(1)}" height="${barH}" fill="${s2.color}" />`;
    }).join('');
  };
  const income = stack(top1, [
    { v: p.base, color: MONTH_COLOURS.base },
    { v: p.commission, color: MONTH_COLOURS.commission },
    { v: p.other, color: MONTH_COLOURS.other },
    ...(e ? [{ v: e.base, color: MONTH_COLOURS.base, due: true }, { v: e.commission, color: MONTH_COLOURS.due, due: true }, { v: e.other || 0, color: MONTH_COLOURS.other, due: true }] : []),
  ]);
  const spending = stack(top2, [{ v: ms.spending, color: MONTH_COLOURS.spending }]);

  const label = (xp, yp, text, { anchor = 'start', bold = false, fill = '#334155', size = 14 } = {}) =>
    `<text x="${xp.toFixed(1)}" y="${yp}" text-anchor="${anchor}" font-size="${size}" ${bold ? 'font-weight="700" ' : ''}fill="${fill}" ${font}>${text}</text>`;
  const rowLabels = label(pad.left - 12, top1 + barH / 2 + 5, 'Income', { anchor: 'end', size: 15 })
    + label(pad.left - 12, top2 + barH / 2 + 5, 'Spending', { anchor: 'end', size: 15 });
  const totals = label(x(incomeEnd) + 10, top1 + barH / 2 + 6, whole(incomeEnd), { bold: true, fill: '#111111', size: 17 })
    + label(x(ms.spending) + 10, top2 + barH / 2 + 6, whole(ms.spending), { bold: true, fill: '#111111', size: 17 });

  // Captions over the income bar's two halves, when both fit side by side.
  let captions = '';
  if (e && e.stillDue > 0) {
    const inText = `In so far ${whole(ms.income)}`;
    const dueText = `Still due ${whole(e.stillDue)}`;
    const est = t => t.length * 14 * CH;
    const dueX = Math.max(x(ms.income) + 6, x(0) + est(inText) + 18);
    if (dueX + est(dueText) <= w - 4) {
      captions = label(x(0), top1 - 13, inText) + label(dueX, top1 - 13, dueText);
    }
  }

  // Expected income carried down to the spending bar, and the room left.
  let mark = '';
  if (e) {
    const xe = x(e.projected);
    mark = `<line x1="${xe.toFixed(1)}" x2="${xe.toFixed(1)}" y1="${top1 + barH + 4}" y2="${top2 + barH + 6}" stroke="#ffffff" stroke-width="5" />
    <line x1="${xe.toFixed(1)}" x2="${xe.toFixed(1)}" y1="${top1 + barH + 4}" y2="${top2 + barH + 6}" stroke="#334155" stroke-width="2" stroke-dasharray="4 4" />`;
    // In the gap between the bars, against the line it measures up to.
    const text = `${whole(e.left)} left`;
    if (!e.over && xe - 8 - text.length * 14 * CH >= pad.left) {
      mark += label(xe - 8, top2 - 11, text, { anchor: 'end', bold: true });
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="100%" preserveAspectRatio="xMidYMid meet" style="display:block;max-width:100%;height:auto;">${grid}${captions}${rowLabels}${income}${spending}${mark}${totals}</svg>`;
}

// Inline range sparkline mirroring the Budgets page "Normal Range Tracker"
// graphic: a shaded green ±25% band, dashed average line, the 6-month spend
// line, and dots with the current month accented (red when above range).
function renderRangeSparklineSvg(item) {
  const w = 180, h = 56, padX = 4, padY = 4;
  const { series, high, low, avg } = item;
  if (!series || series.length === 0) return '';
  const allVals = [...series.map(s => s.value), high, avg, low].filter(v => v > 0);
  const max = allVals.length ? Math.max(...allVals) * 1.15 : 1;
  const range = max || 1;
  const yPos = v => padY + (h - 2 * padY) * (1 - v / range);
  const xStep = (w - 2 * padX) / Math.max(series.length - 1, 1);
  const xPos = i => padX + i * xStep;
  const path = series.map((s, i) => `${i === 0 ? 'M' : 'L'} ${xPos(i).toFixed(1)} ${yPos(s.value).toFixed(1)}`).join(' ');
  const yHigh = yPos(high), yLow = yPos(low), yAvg = yPos(avg);
  const band = avg > 0 ? `<rect x="${padX}" y="${yHigh.toFixed(1)}" width="${w - 2 * padX}" height="${Math.max(yLow - yHigh, 1).toFixed(1)}" fill="#16a34a" opacity="0.12" rx="2" />` : '';
  const avgLine = avg > 0 ? `<line x1="${padX}" y1="${yAvg.toFixed(1)}" x2="${w - padX}" y2="${yAvg.toFixed(1)}" stroke="#16a34a" stroke-width="1" stroke-dasharray="3 3" opacity="0.7" />` : '';
  const spend = `<path d="${path}" fill="none" stroke="#64748b" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />`;
  const dots = series.map((s, i) => {
    const above = avg > 0 && s.value > high;
    const below = avg > 0 && s.value < low && s.value > 0;
    const color = s.isCurrent ? (above ? '#ba1a1a' : below ? '#e8a317' : '#16a34a') : '#94a3b8';
    const r = s.isCurrent ? 3.5 : 2.5;
    return `<circle cx="${xPos(i).toFixed(1)}" cy="${yPos(s.value).toFixed(1)}" r="${r}" fill="${color}" />`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" style="display:block;">${band}${avgLine}${spend}${dots}</svg>`;
}

/* "Next credit card bill" — the block at the very top of the email. `bill` is
   summarizeNextCardBill() output (src/lib/nextCardBill.js), or null. */
function renderNextCardBill(bill) {
  if (!bill || !bill.cards || !bill.cards.length) return '';
  const label = 'font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#64748b;';
  const big = 'font-size:26px;font-weight:800;color:#111;font-variant-numeric:tabular-nums;line-height:1.2;';
  const sub = 'font-size:12px;color:#64748b;margin-top:4px;';

  // Only a bill split across cards lists them, so the total can be told apart.
  const cardLines = bill.cards.length > 1 ? bill.cards.map(c =>
    `<div style="${sub}"><strong style="color:#334155;">${escapeHtml(c.name)}</strong> <strong style="color:#111;">${money(c.amount)}</strong></div>`,
  ).join('') : '';

  const hasChecking = bill.checking && bill.leftAfter != null;
  const leftColor = !hasChecking ? '#111' : bill.leftAfter < 0 ? '#b91c1c' : '#16a34a';
  const checkingCells = hasChecking ? `
              <td width="33%" valign="top" style="padding:0 8px;">
                <div style="${label}">Checking now</div>
                <div style="${big}">${money(bill.checking.balance)}</div>
              </td>
              <td width="33%" valign="top" style="padding-left:8px;">
                <div style="${label}">Left after payment</div>
                <div style="${big}color:${leftColor};">${money(bill.leftAfter)}</div>
                ${bill.leftAfter < 0 ? `<div style="${sub}">Short by ${money(-bill.leftAfter)}</div>` : ''}
              </td>` : `
              <td width="66%" valign="top" style="padding-left:8px;">
                <div style="${sub}">The checking account wasn't found in the Balances sheet, so the amount left can't be shown.</div>
              </td>`;

  const laterRows = (bill.later || []).map(p => `
            <tr>
              <td style="padding:5px 0;font-size:12px;color:#64748b;white-space:nowrap;">${dayMonth(p.dateKey)}</td>
              <td style="padding:5px 8px;font-size:13px;color:#111;">${escapeHtml(p.name)}${p.statementClosed ? '' : ' <span style="color:#94a3b8;">(estimate)</span>'}</td>
              <td style="padding:5px 0;font-size:13px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;">${money(p.amount)}</td>
              ${hasChecking ? `<td style="padding:5px 0 5px 12px;font-size:12px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;color:${p.leftAfter < 0 ? '#b91c1c' : '#64748b'};">${money(p.leftAfter)} left</td>` : ''}
            </tr>`).join('');
  const later = laterRows ? `
          <div style="${label}margin-top:16px;margin-bottom:4px;">Then</div>
          <table role="presentation" width="100%" style="border-collapse:collapse;">${laterRows}
          </table>` : '';

  return `
    <tr>
      <td style="padding:0 28px 20px;">
        <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
          <table role="presentation" width="100%" style="border-collapse:collapse;">
            <tr>
              <td width="34%" valign="top" style="padding-right:8px;">
                <div style="${label}">Next card bill</div>
                <div style="${big}">${money(bill.total)}</div>
                ${cardLines}
              </td>${checkingCells}
            </tr>
          </table>${later}
        </div>
      </td>
    </tr>`;
}

// Canonical list of reorderable / toggleable weekly-email sections. The header
// (total + WoW) and footer are fixed and not part of this list. `id` is the
// stable key persisted in config; `label` is what the Settings UI shows.
export const WEEKLY_EMAIL_SECTIONS = [
  { id: 'spendCharts', label: 'Spend charts (weekly + monthly)' },
  { id: 'monthProjection', label: 'This month so far (income vs spending)' },
  { id: 'aboveRange', label: 'Above Normal Range' },
  { id: 'suboptimalCards', label: 'Suboptimal Card Usage' },
  { id: 'cardPromos', label: 'Card Promotions' },
  { id: 'topCategories', label: 'Top Categories' },
  { id: 'topMerchants', label: 'Top Merchants' },
  { id: 'monthlyTrends', label: 'Month-to-Date & Movers' },
  { id: 'uncategorized', label: 'Uncategorized Transactions' },
];

export const DEFAULT_EMAIL_SECTIONS = WEEKLY_EMAIL_SECTIONS.map(s => ({ id: s.id, enabled: true }));

// Legacy ids that were merged into a single section, so older saved configs
// migrate to the combined section at the same position instead of being dropped.
const LEGACY_SECTION_MAP = { monthCompare: 'spendCharts', weekCompare: 'spendCharts' };

// Reconcile a stored [{id, enabled}] config with the canonical list: keep the
// stored order/enabled for known ids (migrating legacy ids), drop unknown ids,
// and slot any new section in (enabled) right after the section it follows in
// the canonical list, so a section added later shows up where it was designed
// to sit rather than at the bottom of an existing layout.
export function normalizeEmailSections(stored) {
  const known = new Set(WEEKLY_EMAIL_SECTIONS.map(s => s.id));
  const out = [];
  const seen = new Set();
  for (const s of Array.isArray(stored) ? stored : []) {
    if (!s) continue;
    const id = LEGACY_SECTION_MAP[s.id] || s.id;
    if (known.has(id) && !seen.has(id)) {
      out.push({ id, enabled: s.enabled !== false });
      seen.add(id);
    }
  }
  WEEKLY_EMAIL_SECTIONS.forEach((s, i) => {
    if (seen.has(s.id)) return;
    const prev = i > 0 ? out.findIndex(o => o.id === WEEKLY_EMAIL_SECTIONS[i - 1].id) : -1;
    out.splice(prev + 1, 0, { id: s.id, enabled: true });
    seen.add(s.id);
  });
  return out;
}

/* `opts.chart(key, svgString, meta)` lets the caller decide how each chart is
   embedded. The default inlines the SVG (fine for the in-app preview / browsers
   that support it). The email sender passes a function that rasterizes the SVG
   to a PNG and returns an <img src="cid:…"> instead, because Gmail and others
   strip inline <svg>.

   `opts.sections` is a [{id, enabled}] config controlling which sections show
   and in what order (see WEEKLY_EMAIL_SECTIONS). Defaults to all, in order. */
export function renderWeeklyEmailHtml(summary, opts = {}) {
  const chart = opts.chart || ((key, svg) => svg);
  const sections = normalizeEmailSections(opts.sections);
  const { topCategories, topMerchants, uncategorized, monthlyTrends, monthCompare, weekCompare, aboveRange, suboptimalCards, cardPromos, monthSoFar } = summary;

  const catBarMax = topCategories.length ? topCategories[0].amount : 1;

  const catRows = topCategories.map(c => {
    const pct = Math.max(4, Math.round((c.amount / catBarMax) * 100));
    return `
      <tr>
        <td style="padding:8px 0;font-size:13px;color:#111;white-space:nowrap;">${escapeHtml(c.name)}</td>
        <td style="padding:8px 12px;width:60%;">
          <div style="background:#f1f5f9;border-radius:4px;height:10px;overflow:hidden;">
            <div style="background:#0058be;height:10px;width:${pct}%;"></div>
          </div>
        </td>
        <td style="padding:8px 0;font-size:13px;color:#111;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;">
          <strong>${money(c.amount)}</strong> <span style="color:#64748b;">(${c.pct.toFixed(0)}%)</span>
        </td>
      </tr>${c.transactions?.length ? uncatCategoryRows(c.transactions) : ''}`;
  }).join('');

  const merchRows = topMerchants.map(m => `
    <tr>
      <td style="padding:6px 0;font-size:13px;color:#111;">${escapeHtml(m.name)}</td>
      <td style="padding:6px 0;font-size:12px;color:#64748b;white-space:nowrap;">${m.count}×</td>
      <td style="padding:6px 0;font-size:13px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;"><strong>${money(m.amount)}</strong></td>
    </tr>`).join('');

  const uncatRows = uncategorized.slice(0, 25).map(t => `
    <tr>
      <td style="padding:6px 0;font-size:12px;color:#64748b;white-space:nowrap;">${shortDate(t.date)}</td>
      <td style="padding:6px 8px;font-size:13px;color:#111;">${escapeHtml(t.description)}</td>
      <td style="padding:6px 0;font-size:13px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;">${money(t.amount)}</td>
    </tr>`).join('');

  const uncatExtra = uncategorized.length > 25
    ? `<p style="margin:8px 0 0;font-size:12px;color:#64748b;">…and ${uncategorized.length - 25} more. <a href="#" style="color:#0058be;">Review them all in the app.</a></p>`
    : '';

  const parts = {};

  // Weekly + monthly cumulative-spend charts, side by side (weekly left,
  // monthly right). Compact stat lines under each keep the two columns narrow
  // enough to sit together in a 600px email.
  parts.spendCharts = (() => {
    const wc = weekCompare;
    const mc = monthCompare;
    const hasWeek = wc && (wc.thisTotalToDate > 0 || wc.normalFull > 0);
    const hasMonth = mc && (mc.thisTotalToDate > 0 || mc.lastTotalFinal > 0);
    if (!hasWeek && !hasMonth) return '';

    const weekCell = hasWeek ? (() => {
      const paceColor = wc.paceDelta > 0 ? '#b91c1c' : '#16a34a';
      const paceSign = wc.paceDelta >= 0 ? '▲' : '▼';
      return `
          <div style="font-size:15px;font-weight:700;letter-spacing:0.03em;text-transform:uppercase;color:#334155;margin-bottom:10px;">This Week vs Normal</div>
          ${chart('weekChart', renderWeekCompareSvg(wc), { w: CHART.w, h: CHART.h })}
          <div style="font-size:15px;color:#475569;margin-top:10px;line-height:1.5;font-variant-numeric:tabular-nums;">
            <strong style="color:#111;">${money(wc.thisTotalToDate)}</strong> this wk · ${money(wc.normalFull)} normal · <span style="color:${paceColor};font-weight:700;">${paceSign} ${money(Math.abs(wc.paceDelta))}</span>
          </div>`;
    })() : '';

    const monthCell = hasMonth ? (() => {
      const paceColor = mc.paceDelta > 0 ? '#b91c1c' : '#16a34a';
      const paceSign = mc.paceDelta >= 0 ? '▲' : '▼';
      return `
          <div style="font-size:15px;font-weight:700;letter-spacing:0.03em;text-transform:uppercase;color:#334155;margin-bottom:10px;">${escapeHtml(mc.thisMonthLabel)} vs ${escapeHtml(mc.lastMonthLabel)}</div>
          ${chart('monthChart', renderMonthCompareSvg(mc), { w: CHART.w, h: CHART.h })}
          <div style="font-size:15px;color:#475569;margin-top:10px;line-height:1.5;font-variant-numeric:tabular-nums;">
            <strong style="color:#111;">${money(mc.thisTotalToDate)}</strong> ${escapeHtml(mc.thisMonthLabel)} · ${money(mc.lastTotalFinal)} ${escapeHtml(mc.lastMonthLabel)} · <span style="color:${paceColor};font-weight:700;">${paceSign} ${money(Math.abs(mc.paceDelta))}</span>
          </div>`;
    })() : '';

    const inner = (hasWeek && hasMonth)
      ? `<table role="presentation" width="100%" style="border-collapse:collapse;">
            <tr>
              <td width="50%" valign="top" style="padding-right:8px;">${weekCell}</td>
              <td width="50%" valign="top" style="padding-left:8px;">${monthCell}</td>
            </tr>
          </table>`
      : `${weekCell}${monthCell}`;

    return `
    <tr>
      <td style="padding:0 28px 20px;">
        <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
          ${inner}
          <div style="font-size:11px;color:#94a3b8;margin-top:8px;">Excludes transfers, card payments, rent, investments, and retirement.</div>
        </div>
      </td>
    </tr>`;
  })();

  // The month in progress as a chart: the figures on the hover card of
  // Overshot's Income vs spending chart (weeklySummary monthSoFar), with a
  // legend that carries every amount.
  parts.monthProjection = (() => {
    const ms = monthSoFar;
    if (!ms) return '';
    const whole = n => money(Math.round(n)).replace(/\.00$/, '');
    const dot = color => `<span style="display:inline-block;width:10px;height:10px;border-radius:3px;background:${color};margin-right:6px;"></span>`;
    const dashed = color => `<span style="display:inline-block;width:7px;height:7px;border-radius:3px;border:1.5px dashed ${color};background:#eaf2fc;margin-right:6px;"></span>`;
    const item = (swatch, label, value, sub = '') => `<span style="display:inline-block;margin:0 22px 8px 0;font-size:14px;color:#475569;white-space:nowrap;">${swatch}${escapeHtml(label)} <strong style="color:#111;font-variant-numeric:tabular-nums;">${whole(value)}</strong>${sub}</span>`;
    const { parts: p, expected: e } = ms;
    const shown = p.otherBy.slice(0, 4);
    const more = p.otherBy.slice(4);
    const otherList = [
      ...shown.map(o => `${escapeHtml(o.category)} ${whole(o.amount)}`),
      ...(more.length ? [`${more.length} more ${whole(more.reduce((s, o) => s + o.amount, 0))}`] : []),
    ].join(' · ');
    const legend = [
      p.base > 0 ? item(dot(MONTH_COLOURS.base), 'Base salary', p.base) : '',
      p.commission > 0 ? item(dot(MONTH_COLOURS.commission), 'Commission', p.commission) : '',
      p.other > 0 ? item(dot(MONTH_COLOURS.other), 'Other income', p.other, otherList ? ` <span style="color:#94a3b8;">(${otherList})</span>` : '') : '',
      e && e.base > 0 ? item(dashed(MONTH_COLOURS.base), 'Base salary still due', e.base) : '',
      e && e.commission > 0 ? item(dashed(MONTH_COLOURS.due), 'Commission still due', e.commission) : '',
      e && e.other > 0 ? item(dashed(MONTH_COLOURS.other), 'Other income still due', e.other) : '',
      item(dot(MONTH_COLOURS.spending), 'Spending', ms.spending),
    ].join('');
    const over = e ? e.over : ms.over;
    const verdict = e
      ? (e.over ? `Over expected income by ${whole(e.gap)}` : `${whole(e.left)} of expected income left`)
      : (ms.over ? `Spending ahead by ${whole(ms.gap)} so far` : `${whole(ms.net)} ahead so far`);
    // Only what's out of the ordinary gets a note.
    const notes = [
      e ? '' : 'No pay schedule to project income from yet.',
      ms.commissionsKnown ? '' : 'The commission tracker couldn’t be read, so no commission still to come is included.',
    ].filter(Boolean).join(' ');
    return `
    <tr>
      <td style="padding:0 28px 20px;">
        <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#64748b;margin-bottom:6px;">${escapeHtml(ms.label)} — So Far</div>
          <div style="font-size:22px;font-weight:800;color:${over ? '#b91c1c' : '#111'};margin-bottom:12px;">${verdict}</div>
          ${chart('monthSoFarChart', renderMonthSoFarSvg(ms), { w: SOFAR.show, h: Math.round(SOFAR.h * SOFAR.show / SOFAR.w) })}
          <div style="margin-top:12px;line-height:1.4;">${legend}</div>${notes ? `
          <div style="font-size:11px;color:#94a3b8;margin-top:4px;">${notes}</div>` : ''}
        </div>
      </td>
    </tr>`;
  })();

  parts.aboveRange = (aboveRange && aboveRange.length) ? `
    <tr>
      <td style="padding:0 28px 20px;">
        <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#64748b;margin-bottom:14px;">Above Normal Range</div>
          ${aboveRange.map((item, i) => `
          <table role="presentation" width="100%" style="border-collapse:collapse;margin-bottom:14px;">
            <tr>
              <td style="vertical-align:middle;padding-right:12px;">
                <div style="font-size:13px;font-weight:700;color:#111;">${escapeHtml(item.name)}</div>
                <div style="font-size:12px;color:#b91c1c;margin-top:2px;font-variant-numeric:tabular-nums;">▲ ${money(item.current)} <span style="color:#64748b;">(${item.overPct >= 0 ? '+' : ''}${Math.round(item.overPct)}% vs avg)</span></div>
                <div style="font-size:11px;color:#94a3b8;margin-top:2px;font-variant-numeric:tabular-nums;">Normal range ${money(item.low)} – ${money(item.high)}</div>
              </td>
              <td style="vertical-align:middle;text-align:right;width:188px;">
                ${chart('rangeChart' + i, renderRangeSparklineSvg(item), { w: 180, h: 56 })}
              </td>
            </tr>
          </table>`).join('')}
        </div>
      </td>
    </tr>` : '';

  /* One row per charge, one fact per column.

     This was a two-column layout with the category, the amount and the card all
     run together in a grey sub-line, which reads fine for one row and turns to
     soup at six. A real table also lets the date carry its own column, which is
     what separates two genuine same-price charges from one booked twice. */
  parts.suboptimalCards = (suboptimalCards && suboptimalCards.items && suboptimalCards.items.length) ? (() => {
    const th = 'padding:0 10px 6px 0;text-align:left;font-size:10px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#94a3b8;border-bottom:1px solid #e2e8f0;white-space:nowrap;';
    const thR = th.replace('text-align:left', 'text-align:right');
    const td = 'padding:8px 10px 8px 0;font-size:12px;color:#334155;border-bottom:1px solid #f1f5f9;vertical-align:top;';
    const tdR = td.replace('font-size', 'text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;font-size');

    const rows = suboptimalCards.items.map(item => `
            <tr>
              <td style="${td}white-space:nowrap;color:#94a3b8;">${escapeHtml(dayMonth(item.date))}</td>
              <td style="${td}font-weight:600;color:#111;">${escapeHtml(item.description)}</td>
              <td style="${td}color:#64748b;">${escapeHtml(item.categoryLabel)}</td>
              <td style="${tdR}">${money(item.spend)}</td>
              <td style="${td}white-space:nowrap;">${escapeHtml(item.usedLabel)} <span style="color:#94a3b8;">(${item.usedRate}%)</span></td>
              <td style="${td}white-space:nowrap;">${escapeHtml(item.bestLabel)} <span style="color:#16a34a;font-weight:600;">(${item.bestRate}%)</span></td>
              <td style="${tdR}font-weight:700;color:#b91c1c;">-${money(item.missed)}</td>
            </tr>`).join('');

    return `
    <tr>
      <td style="padding:0 28px 20px;">
        <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#64748b;margin-bottom:4px;">Suboptimal Card Usage</div>
          <div style="font-size:12px;color:#64748b;margin-bottom:14px;">Charges in the last 30 days that would have earned more on another card. <strong>${money(suboptimalCards.totalMissed)}</strong> left on the table across ${suboptimalCards.evaluatedCount} charge${suboptimalCards.evaluatedCount === 1 ? '' : 's'}.</div>
          <table role="presentation" width="100%" style="border-collapse:collapse;">
            <tr>
              <th style="${th}">Date</th>
              <th style="${th}">Merchant</th>
              <th style="${th}">Category</th>
              <th style="${thR}">Spend</th>
              <th style="${th}">Charged to</th>
              <th style="${th}">Better card</th>
              <th style="${thR}">Missed</th>
            </tr>
            ${rows}
          </table>
          ${suboptimalCards.moreCount ? `<div style="font-size:11px;color:#94a3b8;margin-top:10px;font-style:italic;">and ${suboptimalCards.moreCount} more on the Card Promotions tab.</div>` : ''}
          ${suboptimalCards.unknownCount ? `<div style="font-size:11px;color:#94a3b8;margin-top:6px;font-style:italic;">${suboptimalCards.unknownCount} card account${suboptimalCards.unknownCount === 1 ? ' is' : 's are'} unassigned, so their charges were not checked.</div>` : ''}
        </div>
      </td>
    </tr>`;
  })() : '';

  /* Card credits: what each benefit is worth, how much of it is claimed, and
     the most recent charge that counted toward it.

     The last-charge line is the point of the section. "$300 travel credit, $0
     used" says nothing about whether the benefit is being forgotten or simply
     hasn't come round yet; "last used May 3" answers that in a glance. It
     deliberately reaches back past the current cycle — a monthly credit with no
     hits this month is exactly when the previous month's date is worth seeing —
     and marks anything older than the cycle so the two can't be confused. */
  parts.cardPromos = (cardPromos && cardPromos.items && cardPromos.items.length) ? (() => {
    const cycleWord = p => (p === 'weekly' ? 'week' : p === 'monthly' ? 'month' : p === 'quarterly' ? 'quarter' : p === 'semiannual' ? 'half-year' : 'year');

    // Days from the summary's day to an expiry, both read as local days.
    const daysUntil = iso => {
      const from = emailDate(cardPromos.asOf) || new Date();
      const to = emailDate(iso);
      if (!to) return null;
      return Math.round((new Date(to.getFullYear(), to.getMonth(), to.getDate()) - new Date(from.getFullYear(), from.getMonth(), from.getDate())) / 86400000);
    };
    const inDays = n => (n == null ? '' : n < 0 ? `${-n} day${n === -1 ? '' : 's'} ago` : n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`);
    const cell = 'padding:9px 8px;vertical-align:top;border-top:1px solid #f1f5f9;';

    const promoRow = item => {
      const capped = Math.min(item.used, item.value);
      // Marked done on the page, or used up by matching charges. A promo with
      // no dollar value set has nothing remaining, but it isn't "used" either.
      const done = item.done ?? (item.completed || (item.value > 0 && item.remaining <= 0));
      const noValue = !done && !(item.value > 0);
      const last = item.lastTransaction;
      const warn = item.id != null && (cardPromos.nextExpiringIds || [cardPromos.nextExpiringId]).includes(item.id);

      // Three states that mean genuinely different things: a benefit with no
      // match rule cannot have a last charge, one with rules but no hits has
      // never been used, and one whose last hit predates the current cycle is
      // the case actually worth flagging.
      let lastLine;
      if (item.completed) {
        lastLine = `<span style="color:#16a34a;font-weight:600;">Marked done${item.completedAt ? ` ${shortDate(item.completedAt)}` : ''}</span>${item.completedNote ? ` · ${escapeHtml(item.completedNote)}` : ''}`;
      } else if (!last) {
        lastLine = item.tracked ? 'No matching charge yet' : 'Tracked by hand';
      } else {
        const stale = last.inCurrentCycle
          ? ''
          : ` <span style="color:#b45309;">(before this ${cycleWord(item.period)})</span>`;
        lastLine = `${shortDate(last.date)} · ${escapeHtml(last.description || 'charge')} · ${money(last.amount)}${stale}`;
      }

      const n = daysUntil(item.expires);
      const expires = item.expires
        ? `<div style="font-size:12px;color:${done ? '#94a3b8' : '#111'};white-space:nowrap;">${dayMonth(item.expires)}</div>
                <div style="font-size:11px;color:${warn ? '#b45309' : '#94a3b8'};white-space:nowrap;${warn ? 'font-weight:700;' : ''}">${done ? 'renews after' : inDays(n)}</div>`
        : '<div style="font-size:11px;color:#94a3b8;">—</div>';
      const amount = noValue
        ? '<div style="font-size:11px;color:#94a3b8;">No value set</div>'
        : `<div style="font-size:12.5px;font-weight:700;color:#111;white-space:nowrap;font-variant-numeric:tabular-nums;">${money(capped)} <span style="color:#64748b;font-weight:400;">of ${money(item.value)}</span></div>
                <div style="font-size:11px;color:${done ? '#16a34a' : '#64748b'};white-space:nowrap;">${item.completed ? 'Done' : done ? 'Fully used' : `${money(item.remaining)} left`}</div>`;

      return `
            <tr style="${warn ? 'background:#fffbeb;' : ''}">
              <td style="${cell}${warn ? 'border-left:3px solid #f59e0b;' : ''}">
                <div style="font-size:12.5px;font-weight:600;color:${done ? '#475569' : '#111'};">${done ? '<span style="color:#16a34a;">&#10003;</span> ' : ''}${escapeHtml(item.name)}</div>
                <div style="font-size:11px;color:#94a3b8;margin-top:2px;">${escapeHtml(item.card)} · ${escapeHtml(item.period)}</div>
                ${warn ? `<div style="display:inline-block;margin-top:5px;padding:1px 7px;border-radius:999px;background:#fef3c7;color:#92400e;font-size:10.5px;font-weight:700;">&#9888; Expires next${n != null ? ` · ${inDays(n)}` : ''}</div>` : ''}
              </td>
              <td style="${cell}font-size:11px;color:#64748b;">${lastLine}</td>
              <td style="${cell}text-align:right;">${amount}</td>
              <td style="${cell}text-align:right;">${expires}</td>
            </tr>`;
    };

    const isDone = i => i.done ?? (i.completed || (i.value > 0 && i.remaining <= 0));
    const open = cardPromos.items.filter(i => !isDone(i));
    const used = cardPromos.items.filter(isDone);
    const groupRow = (label, sub, color) => `
            <tr>
              <td colspan="4" style="padding:14px 0 6px;font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:${color};">${label}<span style="font-weight:400;letter-spacing:0;text-transform:none;color:#64748b;"> · ${sub}</span></td>
            </tr>`;
    const openLeft = open.reduce((s, i) => s + (i.remaining || 0), 0);
    const promoRows = `
            <tr>
              <th align="left" style="padding:0 8px 6px 0;font-size:10.5px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#94a3b8;">Benefit</th>
              <th align="left" style="padding:0 8px 6px;font-size:10.5px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#94a3b8;">Last used</th>
              <th align="right" style="padding:0 8px 6px;font-size:10.5px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#94a3b8;">Used</th>
              <th align="right" style="padding:0 8px 6px;font-size:10.5px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#94a3b8;">Expires</th>
            </tr>${open.length ? groupRow('Still to use', `${open.length} · ${money(openLeft)} left`, '#b45309') + open.map(promoRow).join('') : ''}${used.length ? groupRow('Used', `${used.length}`, '#16a34a') + used.map(promoRow).join('') : ''}`;

    const more = cardPromos.moreCount
      ? `<div style="font-size:11px;color:#94a3b8;margin-top:10px;font-style:italic;">and ${cardPromos.moreCount} more on the Card Promotions tab.</div>`
      : '';

    return `
    <tr>
      <td style="padding:0 28px 20px;">
        <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#64748b;margin-bottom:4px;">Card Promotions</div>
          <div style="font-size:12px;color:#64748b;margin-bottom:14px;"><strong>${money(cardPromos.remaining)}</strong> still unclaimed of ${money(cardPromos.totalValue)} across ${cardPromos.count} benefit${cardPromos.count === 1 ? '' : 's'}${cardPromos.completedCount ? ` · ${cardPromos.completedCount} marked done` : ''}.</div>
          <table role="presentation" width="100%" style="border-collapse:collapse;font-size:12px;">
            ${promoRows}
          </table>
          ${more}
        </div>
      </td>
    </tr>`;
  })() : '';

  parts.topCategories = topCategories.length ? `
    <tr>
      <td style="padding:0 28px 20px;">
        <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#64748b;margin-bottom:8px;">Top Categories</div>
          <table role="presentation" width="100%" style="border-collapse:collapse;">
            ${catRows}
          </table>
        </div>
      </td>
    </tr>` : '';

  parts.topMerchants = topMerchants.length ? `
    <tr>
      <td style="padding:0 28px 20px;">
        <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#64748b;margin-bottom:8px;">Top Merchants</div>
          <table role="presentation" width="100%" style="border-collapse:collapse;">
            ${merchRows}
          </table>
        </div>
      </td>
    </tr>` : '';

  parts.monthlyTrends = (monthlyTrends && (monthlyTrends.mtdTotal > 0 || monthlyTrends.priorMtdTotal > 0)) ? (() => {
    const mt = monthlyTrends;
    const UP = '#b91c1c';
    const DOWN = '#16a34a';
    const up = mt.mtdDelta >= 0;
    const headlineColor = up ? UP : DOWN;

    // "Oct 1–26" / "Sep 1–26": the two windows being compared, spelled out so
    // the reader knows this is like-for-like and not a full month vs. a partial one.
    const span = r => {
      const s = r && emailDate(r.start);
      const e = r && emailDate(r.end);
      if (!s || !e) return '';
      return `${s.toLocaleDateString('en-US', { month: 'short' })} ${s.getDate()}–${e.getDate()}`;
    };
    const curSpan = span(mt.mtdRange) || 'This month';
    const priorSpan = span(mt.priorMtdRange) || 'Last month';
    const priorMonthName = mt.priorMtdRange && emailDate(mt.priorMtdRange.start)
      ? emailDate(mt.priorMtdRange.start).toLocaleDateString('en-US', { month: 'long' })
      : 'last month';

    const headlineDelta = mt.mtdPct == null
      ? `${money(mt.mtdTotal)} so far this month (no prior data)`
      : `${up ? '▲' : '▼'} ${money(Math.abs(mt.mtdDelta))} ${up ? 'more' : 'less'} (${mt.mtdPct >= 0 ? '+' : ''}${mt.mtdPct.toFixed(1)}%) than by this point in ${escapeHtml(priorMonthName)}`;

    // Two bars on one scale: this month so far vs. the same days last month.
    const totalMax = Math.max(mt.mtdTotal, mt.priorMtdTotal, 1);
    const totalBar = (label, amount, color, sub) => `
          <tr>
            <td style="padding:4px 12px 4px 0;font-size:12px;color:#475569;white-space:nowrap;width:1%;">${escapeHtml(label)}</td>
            <td style="padding:4px 0;">
              <div style="background:#f1f5f9;border-radius:4px;height:14px;overflow:hidden;">
                <div style="background:${color};height:14px;width:${Math.max(2, Math.round((amount / totalMax) * 100))}%;border-radius:4px;"></div>
              </div>
            </td>
            <td style="padding:4px 0 4px 12px;font-size:13px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;width:1%;color:${sub ? '#64748b' : '#111'};">${sub ? '' : '<strong>'}${money(amount)}${sub ? '' : '</strong>'}</td>
          </tr>`;
    const totalsTable = mt.priorMtdTotal > 0 ? `
          <table role="presentation" width="100%" style="border-collapse:collapse;margin-top:12px;">
            ${totalBar(curSpan, mt.mtdTotal, '#0058be', false)}
            ${totalBar(priorSpan, mt.priorMtdTotal, '#cbd5e1', true)}
          </table>` : '';

    // Diverging bars: each category's change in dollars, drawn from a centre
    // line — left (green) means it cost less than the same days last month,
    // right (red) means it cost more. Bar length is the size of the change, so
    // the categories that drove the headline number stand out at a glance.
    const moverMax = Math.max(...mt.topMovers.map(m => Math.abs(m.delta)), 1);
    const moverRows = mt.topMovers.map(m => {
      const isUp = m.delta >= 0;
      const color = isUp ? UP : DOWN;
      const w = Math.max(3, Math.round((Math.abs(m.delta) / moverMax) * 100));
      const bar = `<div style="background:${color};height:12px;width:${w}%;border-radius:3px;${isUp ? '' : 'margin-left:auto;'}"></div>`;
      const change = `<span style="color:${color};font-weight:600;white-space:nowrap;">${isUp ? '+' : '−'}${money(Math.abs(m.delta))}</span>`;
      const note = m.pct == null
        ? 'new this month'
        : m.current === 0
          ? `nothing yet vs. ${money(m.prior)}`
          : `${money(m.prior)} → ${money(m.current)}`;
      return `
          <tr>
            <td style="padding:7px 10px 7px 0;font-size:13px;color:#111;">${escapeHtml(m.name)}</td>
            <td style="padding:7px 0;width:20%;border-right:1px solid #94a3b8;">${isUp ? '' : bar}</td>
            <td style="padding:7px 0;width:20%;">${isUp ? bar : ''}</td>
            <td style="padding:7px 0 7px 12px;font-size:12px;text-align:right;font-variant-numeric:tabular-nums;">
              ${change}<div style="font-size:11px;color:#64748b;margin-top:2px;">${note}</div>
            </td>
          </tr>`;
    }).join('');

    return `
    <tr>
      <td style="padding:0 28px 20px;">
        <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#64748b;margin-bottom:8px;">${escapeHtml(mt.monthLabel)} — Month-to-Date</div>
          <div style="font-size:24px;font-weight:700;color:#111;letter-spacing:-0.01em;line-height:1;">${money(mt.mtdTotal)}</div>
          <div style="font-size:12px;color:${headlineColor};margin-top:6px;">${headlineDelta}</div>
          ${totalsTable}
          ${mt.topMovers.length ? `
          <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#64748b;margin:18px 0 2px;">What Changed Most</div>
          <div style="font-size:12px;color:#64748b;margin-bottom:6px;">Each bar is how much a category moved compared with ${escapeHtml(priorSpan)}.</div>
          <table role="presentation" width="100%" style="border-collapse:collapse;">
            <tr>
              <td></td>
              <td style="padding:0 6px 4px 0;font-size:10px;font-weight:600;color:${DOWN};text-align:right;text-transform:uppercase;letter-spacing:0.06em;">◀ Spent less</td>
              <td style="padding:0 0 4px 6px;font-size:10px;font-weight:600;color:${UP};text-transform:uppercase;letter-spacing:0.06em;">Spent more ▶</td>
              <td style="padding:0 0 4px 12px;font-size:10px;color:#94a3b8;text-align:right;">last month → this month</td>
            </tr>
            ${moverRows}
          </table>` : ''}
        </div>
      </td>
    </tr>`;
  })() : '';

  parts.uncategorized = uncategorized.length ? `
    <tr>
      <td style="padding:0 28px 20px;">
        <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#64748b;margin-bottom:8px;">Uncategorized Transactions</div>
          <table role="presentation" width="100%" style="border-collapse:collapse;">
            ${uncatRows}
          </table>
          ${uncatExtra}
        </div>
      </td>
    </tr>` : `
    <tr>
      <td style="padding:0 28px 20px;">
        <div style="border-top:1px solid #e2e8f0;padding-top:20px;font-size:13px;color:#16a34a;">✓ Everything categorized this week — nice.</div>
      </td>
    </tr>`;

  const enabled = sections.filter(s => s.enabled).map(s => parts[s.id]).filter(Boolean);
  // The next card bill sits above everything, outside the reorderable list.
  const billBlock = renderNextCardBill(summary.nextCardBill);
  if (billBlock) enabled.unshift(billBlock);
  // The fixed header block is intentionally omitted, so strip the first visible
  // section's top divider (otherwise a stray rule sits flush at the card's top
  // edge) and give it a little breathing room instead.
  if (enabled.length) {
    enabled[0] = enabled[0].replace('border-top:1px solid #e2e8f0;padding-top:20px;', 'padding-top:24px;');
  }
  const body = enabled.join('\n');

  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Weekly Spending Summary</title></head>
<body style="margin:0;padding:24px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#111;">
  <table role="presentation" width="100%" style="max-width:960px;margin:0 auto;background:#ffffff;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,0.06);overflow:hidden;">
    ${body}
    <tr>
      <td style="padding:16px 28px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;">
        <div style="font-size:11px;color:#94a3b8;text-align:center;">Wealth Architect · Automated weekly summary</div>
      </td>
    </tr>
  </table>
</body>
</html>`;
}
