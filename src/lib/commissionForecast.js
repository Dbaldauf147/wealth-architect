/* One pay month's expected commission, deal by deal, with a total.

   Read from the Prospect Tracker's Commissions table the same way the
   Commissions page's chart and pay schedule read it (lib/commissions
   expectedPayouts): what the tracker records for a month not yet paid, plus
   each live commission carried forward at its last recorded amount until its
   Comm End. A pay month's commission is the one earned the month before,
   paid in that month's month-end paycheck. Amounts are pre-tax.

   Used by the "Next month's commission" card on the Commissions page and by
   api/commission-forecast, which emails the month's figure on the 1st — the
   same numbers in both places.

   Pure: no React, no DOM. */

import { expectedPayouts, payouts, dealDisplay, monthLabel, monthEnd } from './commissions.js';
import { businessDayOnOrBefore } from './upcomingCash.js';

const round2 = n => Math.round(n * 100) / 100;
const pad = n => String(n).padStart(2, '0');

/** "YYYY-MM" of a date, shifted by whole months. */
export function monthKeyFrom(today = new Date(), offset = 0) {
  const d = new Date(today.getFullYear(), today.getMonth() + offset, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

/**
 * The commission due in one pay month.
 * @param commissions  parseCommissionRows() output
 * @param payMonth     "YYYY-MM" of the paycheck
 * @returns { payMonth, payDate (YYYY-MM-DD), earnedMonth, total, recorded, projected,
 *            deals: [{ account, project, company, scope, label, amount, projected,
 *                      expected, actual, diff, status: 'ok'|'actual'|'expected'|'missing',
 *                      payment: { status, actual, expected, diff } | null }] }
 *          amount is actual where the tracker has it, else expected; expected is
 *          null for a deal with no earlier month to project from.
 *          (deals biggest first; an empty month has deals [] and total 0)
 */
export function monthForecast(commissions, payMonth, today = new Date()) {
  // A paycheck that has been and gone isn't in expectedPayouts: read it from
  // what the tracker recorded for its month.
  const p = expectedPayouts(commissions, today).find(x => x.payMonth === payMonth)
    || payouts(commissions).find(x => x.payMonth === payMonth) || null;
  const [y, m] = payMonth.split('-').map(Number);
  const earned = new Date(y, m - 2, 1);
  // The month's last business day: a weekend payday moves to the Friday before.
  const pay = businessDayOnOrBefore(monthEnd(payMonth));
  const earnedMonth = p ? p.earnedMonth : `${earned.getFullYear()}-${pad(earned.getMonth() + 1)}`;
  const payDate = `${pay.getFullYear()}-${pad(pay.getMonth() + 1)}-${pad(pay.getDate())}`;
  const t0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const paydayPassed = new Date(`${payDate}T00:00:00`) < t0;
  const deals = (p ? p.rows : []).map(r => {
    const amount = round2(r.amount);
    const projected = !!r.projected;
    // Expected = what the projection said: the deal's last recorded month
    // before this one, carried forward. Actual = what the tracker recorded
    // for this month. A projected deal has no actual yet.
    const c = (commissions || []).find(x => x.account === r.account && x.project === r.project
      && (projected || x.months?.[earnedMonth] != null));
    const review = c?.review || null;
    const { company, scope, label } = dealDisplay({ ...r, trackerScope: review?.scope });
    // Marked OK on the tracker's BFO popup for this month: checked off,
    // whatever the figures say.
    const ok = !!review?.okMonths?.includes(earnedMonth);
    const prior = c ? Object.keys(c.months || {}).filter(k => k < earnedMonth).sort().pop() : null;
    const expected = projected ? amount : prior ? round2(c.months[prior]) : null;
    const actual = projected ? null : amount;
    return {
      account: r.account, project: r.project, company, scope, label, amount, projected,
      expected, actual, diff: actual != null && expected != null ? round2(actual - expected) : null,
      // ok: marked OK on the tracker · actual: the tracker has this month's
      // figure · expected: not yet, payday ahead · missing: payday has passed
      // and the tracker still has no figure
      status: ok ? 'ok' : !projected ? 'actual' : paydayPassed ? 'missing' : 'expected',
      // The opp's Commission table on the tracker, recorded + projected
      // against expected over the whole term ("Overpaid by $567").
      payment: review?.payment || null,
    };
  }).sort((a, b) => b.amount - a.amount || a.label.localeCompare(b.label));
  const sum = list => round2(list.reduce((s, d) => s + d.amount, 0));
  return {
    payMonth,
    payDate,
    earnedMonth,
    total: sum(deals),
    recorded: sum(deals.filter(d => !d.projected)),
    projected: sum(deals.filter(d => d.projected)),
    deals,
  };
}

/**
 * What the month-end paycheck of a forecast's pay month actually carried.
 *   actual    — a month-end deposit for that month is on record
 *   expected  — its payday hasn't come yet
 *   missing   — its payday has passed with no month-end deposit on record
 *   unknown   — no paychecks on record that far back (or none loaded)
 * The actual commission is the deposit less usual base salary, take-home
 * (computeIncome().paychecks `commission`), as the Expected vs actual chart reads it.
 * @param f          monthForecast() output
 * @param paychecks  computeIncome().paychecks
 * @param takeHome   share of pre-tax commission that lands, or null for 0.6
 * @returns { status, expectedTakeHome, actual: { date, deposit, base, commission } | null, diff }
 */
export function paycheckActual(f, paychecks, takeHome, today = new Date()) {
  const expectedTakeHome = round2(f.total * (takeHome ?? 0.6));
  const ends = (paychecks || []).filter(p => {
    const d = p.date;
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}` === f.payMonth && d.getDate() > 20;
  });
  if (ends.length) {
    const actual = {
      date: ends.reduce((a, p) => (p.date > a ? p.date : a), ends[0].date),
      deposit: round2(ends.reduce((s, p) => s + p.amount, 0)),
      base: round2(ends[0].base ?? ends[0].amount),
      commission: round2(ends.reduce((s, p) => s + (p.commission || 0), 0)),
    };
    return { status: 'actual', expectedTakeHome, actual, diff: round2(actual.commission - expectedTakeHome) };
  }
  const t0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const payDay = new Date(`${f.payDate}T00:00:00`);
  // Only a payday inside the deposits on record can be called missing: one
  // before the earliest paycheck loaded is simply out of view.
  const first = (paychecks || []).reduce((a, p) => (!a || p.date < a ? p.date : a), null);
  const status = payDay >= t0 ? 'expected' : first && payDay >= new Date(first.getFullYear(), first.getMonth(), 1) ? 'missing' : 'unknown';
  return { status, expectedTakeHome, actual: null, diff: null };
}

/**
 * Whether a landed month-end paycheck carried commission the tracker doesn't
 * account for — the sign of a commission statement not entered yet. Only an
 * overage counts (a shortfall is a deal paid late or not at all, not a
 * missing statement), and only past a margin wide enough to absorb the usual
 * swing in tax withholding: $100 or a quarter of what was expected.
 * @param act       paycheckActual() output
 * @param takeHome  share of pre-tax commission that reaches the paycheck
 * @returns null, or { takeHome, preTax } — the unaccounted amount
 */
export function statementGap(act, takeHome) {
  if (!act || act.status !== 'actual' || !(act.diff > 0)) return null;
  if (act.diff <= Math.max(STATEMENT_GAP_MIN, act.expectedTakeHome * STATEMENT_GAP_SHARE)) return null;
  const rate = takeHome > 0 ? takeHome : 0.6;
  return { takeHome: act.diff, preTax: round2(act.diff / rate) };
}
export const STATEMENT_GAP_MIN = 100;
export const STATEMENT_GAP_SHARE = 0.25;

const money = n => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * The monthly email: each deal's expected commission in the month's
 * month-end paycheck, and the total.
 * @param f  monthForecast() output
 * @returns { subject, html, text }
 */
export function renderCommissionForecastEmail(f, { siteUrl = '' } = {}) {
  const month = monthLabel(f.payMonth);
  const earned = monthLabel(f.earnedMonth, { month: 'long' });
  const subject = `${month} expected commission: ${money(f.total)}`;
  const payDay = new Date(`${f.payDate}T00:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const cell = 'padding:7px 10px;border-bottom:1px solid #e2e8f0';
  const rows = f.deals.map(d => `
        <tr>
          <td style="${cell};color:#0f172a">${esc(d.company)}${d.scope ? `<div style="font-size:11px;color:#64748b">${esc(d.scope)}</div>` : ''}</td>
          <td style="${cell};color:#64748b;font-size:12px">${d.projected ? 'Projected' : 'Recorded'}</td>
          <td style="${cell};text-align:right;white-space:nowrap;color:#0f172a">${money(d.amount)}</td>
        </tr>`).join('');
  const body = f.deals.length
    ? `<table style="border-collapse:collapse;width:100%;font-size:13px;margin-top:12px">
        <thead><tr>
          <th style="${cell};text-align:left;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.06em">Deal</th>
          <th style="${cell};text-align:left;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.06em">Source</th>
          <th style="${cell};text-align:right;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.06em">Pre-tax</th>
        </tr></thead>
        <tbody>${rows}
        <tr>
          <td style="padding:9px 10px;font-weight:700;color:#0f172a" colspan="2">Total · ${f.deals.length} deal${f.deals.length === 1 ? '' : 's'}</td>
          <td style="padding:9px 10px;text-align:right;white-space:nowrap;font-weight:700;color:#0f172a">${money(f.total)}</td>
        </tr></tbody>
      </table>`
    : `<div style="font-size:13px;color:#475569;margin-top:12px">The tracker expects no commission in this paycheck.</div>`;
  const split = f.recorded && f.projected
    ? `<div style="font-size:12px;color:#64748b;margin-top:8px">${money(f.recorded)} recorded in the tracker, ${money(f.projected)} projected from each deal's last recorded month.</div>`
    : '';
  const html = `<!doctype html><html><body style="margin:0;padding:24px;font-family:Inter,Arial,sans-serif;background:#f9f9f8">
    <div style="max-width:560px;margin:0 auto">
      <div style="font-size:11px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#94a3b8;margin-bottom:12px">Wealth Architect · Commissions</div>
      <div style="padding:16px 18px;border:1px solid #e2e8f0;border-radius:8px;background:#fff">
        <div style="font-size:16px;font-weight:700;color:#0f172a">${esc(month)}: ${money(f.total)} expected commission</div>
        <div style="font-size:13px;color:#475569;margin-top:4px">${esc(earned)}'s commission, paid in the month-end paycheck (${esc(payDay)}). Before tax.</div>
        ${body}
        ${split}
      </div>
      <div style="font-size:12px;color:#94a3b8;margin-top:12px">From the Prospect Tracker's Commissions table. Projected deals carry their last recorded month forward until the commission's end date. Sent on the 1st of each month.${siteUrl ? ` See <a href="${esc(siteUrl)}/#commissions" style="color:#0058be">Commissions</a>.` : ''}</div>
    </div></body></html>`;
  const text = [
    `${month}: ${money(f.total)} expected commission (pre-tax), paid ${payDay}.`,
    '',
    ...f.deals.map(d => `${d.label}: ${money(d.amount)}${d.projected ? ' (projected)' : ''}`),
    '',
    `Total: ${money(f.total)}`,
  ].join('\n');
  return { subject, html, text };
}
