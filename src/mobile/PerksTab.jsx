import { useMemo, useState, useCallback, useEffect } from 'react';
import { useData, useDataActions } from '../contexts/DataContext';
import {
  PROMO_PERIODS, PROMO_PERIOD_LABELS, effectiveUsedFor, nextResetDate,
  syncCompletionLog, promoStatus, setPromoStatus, PROMO_STATUSES, PROMO_STATUS_LABELS,
} from '../lib/cardPromos';
import { useKeyboardInset, sheetStyle } from './sheetKeyboard';
import { fmtCompact, fmtDate } from './format';
import styles from './MobileApp.module.css';

/* Card perks, on the phone.

   The same promo list the desktop Card Promotions page edits — it goes through
   the provider's setCardPromos, so a tick here is the tick the desktop table,
   the usage history and the weekly email see. The phone's job is the moment
   you actually use a credit: find it, tick it, and fix its frequency or value
   if the card changed the terms. Match rules and transaction tagging stay on
   the desktop, where there is room to see the transactions. */

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function isoOf(d) {
  if (!d) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const SHORT_PERIOD = {
  weekly: 'Weekly', monthly: 'Monthly', quarterly: 'Quarterly', semiannual: 'Semi-annual', annual: 'Annual', 'one-time': 'One-time',
};

/* Red / yellow / green. Yellow text is darkened: the brand amber on a pale
   amber pill is unreadable in sunlight. */
const STATUS_STYLE = {
  unused: { color: 'var(--color-error)', background: 'rgba(186, 26, 26, 0.10)', icon: 'radio_button_unchecked' },
  spent: { color: '#8a5a00', background: 'rgba(232, 163, 23, 0.20)', icon: 'schedule' },
  confirmed: { color: 'var(--color-success)', background: 'rgba(0, 150, 104, 0.12)', icon: 'check_circle' },
};

const FILTERS = [
  { id: 'open', label: 'To use' },
  { id: 'all', label: 'All' },
];

export function PerksTab() {
  const { transactions, cardPromos, promoTags } = useData();
  const { setCardPromos, clearPromoTagsFor } = useDataActions();
  const promos = useMemo(() => (Array.isArray(cardPromos) ? cardPromos : []), [cardPromos]);
  const [filter, setFilter] = useState('open');
  const [editing, setEditing] = useState(null); // { promo, isNew }
  const [undo, setUndo] = useState(null); // { label, before }

  // Writes are by id against the list as it stands now, so two quick ticks in
  // a row can't each start from the same stale copy.
  const update = useCallback((id, fn) => {
    setCardPromos(promos.map(p => (p.id === id ? fn(p) : p)));
  }, [promos, setCardPromos]);

  useEffect(() => {
    if (!undo) return undefined;
    const t = setTimeout(() => setUndo(null), 6000);
    return () => clearTimeout(t);
  }, [undo]);

  const rows = useMemo(() => {
    const now = new Date();
    return promos.map(p => {
      const value = Number(p.value) || 0;
      const status = promoStatus(p, now);
      const done = status !== 'unused';
      const used = Math.min(effectiveUsedFor(p, transactions, now, promoTags), value || Infinity);
      const next = nextResetDate(p, now);
      return { p, value, status, done, used, remaining: Math.max(0, value - used), next };
    });
  }, [promos, transactions, promoTags]);

  const totals = useMemo(() => {
    let value = 0; let remaining = 0; let done = 0; let confirmed = 0;
    for (const r of rows) {
      value += r.value;
      remaining += r.done ? 0 : r.remaining;
      if (r.done) done += 1;
      if (r.status === 'confirmed') confirmed += 1;
    }
    return { value, remaining, done, confirmed, count: rows.length };
  }, [rows]);

  const groups = useMemo(() => {
    // "To use" is everything still needing you: not used yet, or spent with
    // the statement credit not confirmed.
    const shown = filter === 'open' ? rows.filter(r => r.status !== 'confirmed') : rows;
    const byCard = new Map();
    for (const r of shown) {
      const card = (r.p.card || '').trim() || 'No card';
      if (!byCard.has(card)) byCard.set(card, []);
      byCard.get(card).push(r);
    }
    for (const list of byCard.values()) {
      // Soonest reset first — that's the one you lose if you forget it.
      list.sort((a, b) => {
        const rank = { unused: 0, spent: 1, confirmed: 2 };
        if (a.status !== b.status) return rank[a.status] - rank[b.status];
        const da = a.next ? a.next.getTime() : Infinity;
        const db = b.next ? b.next.getTime() : Infinity;
        if (da !== db) return da - db;
        return b.value - a.value;
      });
    }
    return [...byCard.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [rows, filter]);

  const cards = useMemo(
    () => [...new Set(promos.map(p => (p.card || '').trim()).filter(Boolean))].sort(),
    [promos],
  );

  const changeStatus = useCallback((p, status) => {
    if (promoStatus(p) === status) return;
    const before = promos;
    update(p.id, x => setPromoStatus(x, status, { date: todayISO() }));
    setUndo({ label: `${p.name || 'Perk'}: ${PROMO_STATUS_LABELS[status]}`, before });
  }, [promos, update]);

  const startAdd = useCallback(() => {
    const card = cards.length === 1 ? cards[0] : '';
    const sibling = card ? promos.find(p => p.card === card) : null;
    setEditing({
      isNew: true,
      promo: {
        id: `promo-${Date.now()}`,
        card,
        name: '',
        value: '',
        used: 0,
        period: 'monthly',
        notes: '',
        color: sibling?.color || '#475569',
        renewsOn: '',
      },
    });
  }, [cards, promos]);

  const save = useCallback((draft, isNew) => {
    const card = (draft.card || '').trim();
    const sibling = promos.find(p => p.id !== draft.id && (p.card || '').trim() === card);
    const clean = syncCompletionLog({
      ...draft,
      card,
      name: (draft.name || '').trim() || 'New Benefit',
      value: Number(draft.value) || 0,
      used: Number(draft.used) || 0,
      // A new perk on an existing card takes that card's colour, so it groups
      // with its siblings on the desktop table too.
      color: isNew && sibling?.color ? sibling.color : draft.color,
    });
    setCardPromos(isNew ? [clean, ...promos] : promos.map(p => (p.id === clean.id ? clean : p)));
    setEditing(null);
  }, [promos, setCardPromos]);

  const remove = useCallback((p) => {
    if (!window.confirm(`Delete "${p.name || 'this perk'}"? Its usage history goes with it.`)) return;
    setCardPromos(promos.filter(x => x.id !== p.id));
    clearPromoTagsFor(p.id);
    setEditing(null);
  }, [promos, setCardPromos, clearPromoTagsFor]);

  return (
    <div>
      <div className={styles.statGrid}>
        <div className={styles.stat}>
          <div className={styles.statLabel}>Left to use</div>
          <div className={styles.statValue} style={{ color: 'var(--color-secondary)' }}>{fmtCompact(totals.remaining)}</div>
          <div className={styles.statSub}>of {fmtCompact(totals.value)} this cycle</div>
        </div>
        <div className={styles.stat}>
          <div className={styles.statLabel}>Used</div>
          <div className={styles.statValue}>{totals.done}<span style={{ fontSize: 15, color: 'var(--color-text-tertiary)' }}> / {totals.count}</span></div>
          <div className={styles.statSub}>{totals.confirmed} confirmed · {totals.done - totals.confirmed} spent</div>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)', margin: '0 var(--space-4)' }}>
        <div className={styles.segmented} style={{ margin: 0, flex: 1 }} role="tablist" aria-label="Which perks">
          {FILTERS.map(f => (
            <button
              key={f.id}
              role="tab"
              aria-selected={filter === f.id}
              className={`${styles.segment} ${filter === f.id ? styles.segmentOn : ''}`}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
              <span className={styles.segmentCount}>{f.id === 'open' ? totals.count - totals.confirmed : totals.count}</span>
            </button>
          ))}
        </div>
        <button className={styles.installBtn} style={{ marginLeft: 0, display: 'flex', alignItems: 'center', gap: 4 }} onClick={startAdd}>
          <span className="material-symbols-outlined" style={{ fontSize: 18 }}>add</span>
          Add
        </button>
      </div>

      {groups.length === 0 ? (
        <div className={styles.empty}>
          <span className={`material-symbols-outlined ${styles.emptyIcon}`}>{promos.length ? 'task_alt' : 'redeem'}</span>
          <div className={styles.emptyTitle}>{promos.length ? 'Every perk is confirmed' : 'No perks yet'}</div>
          <div className={styles.emptyText}>
            {promos.length
              ? 'Nothing left to claim this cycle. Switch to All to see them.'
              : 'Add the credits your cards give back, and mark them as you use them.'}
          </div>
        </div>
      ) : groups.map(([card, list]) => (
        <section key={card}>
          <div className={styles.sectionLabel} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ width: 8, height: 8, borderRadius: 4, background: list[0].p.color || '#475569', flex: 'none' }} />
            {card}
          </div>
          <div className={styles.list}>
            {list.map(r => (
              <PerkRow key={r.p.id} row={r} onStatus={st => changeStatus(r.p, st)} onOpen={() => setEditing({ promo: r.p, isNew: false })} />
            ))}
          </div>
        </section>
      ))}

      {undo && (
        <div className={styles.toast} role="status">
          <span className={styles.toastText}>{undo.label}</span>
          <button className={styles.toastBtn} onClick={() => { setCardPromos(undo.before); setUndo(null); }}>Undo</button>
        </div>
      )}

      {editing && (
        <PerkSheet
          promo={editing.promo}
          isNew={editing.isNew}
          cards={cards}
          onSave={save}
          onDelete={remove}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

function StatusSelect({ status, onChange, label }) {
  const look = STATUS_STYLE[status];
  return (
    <span
      style={{
        position: 'relative', flex: 'none', display: 'inline-flex', alignItems: 'center', gap: 3,
        height: 32, padding: '0 6px 0 8px', borderRadius: 'var(--radius-full)',
        background: look.background, color: look.color, fontSize: 12.5, fontWeight: 700, whiteSpace: 'nowrap',
      }}
    >
      <span className="material-symbols-outlined" style={{ fontSize: 16, fontVariationSettings: status === 'confirmed' ? "'FILL' 1" : undefined }}>{look.icon}</span>
      {PROMO_STATUS_LABELS[status]}
      <span className="material-symbols-outlined" style={{ fontSize: 16 }}>expand_more</span>
      {/* The real control, stretched invisibly over the pill: a native select
          gets the iOS wheel picker for free. 16px so Safari doesn't zoom. */}
      <select
        value={status}
        onChange={e => onChange(e.target.value)}
        aria-label={label}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: 0, fontSize: 16, cursor: 'pointer', appearance: 'none', border: 'none' }}
      >
        {PROMO_STATUSES.map(v => <option key={v} value={v}>{PROMO_STATUS_LABELS[v]}</option>)}
      </select>
    </span>
  );
}

function PerkRow({ row, onStatus, onOpen }) {
  const { p, value, status, done, used, remaining, next } = row;
  const confirmed = status === 'confirmed';
  const meta = [SHORT_PERIOD[p.period] || 'One-time'];
  if (done) meta.push(`${confirmed ? 'used' : 'spent'} ${fmtDate(p.completedAt)}${p.completedNote ? ` · ${p.completedNote}` : ''}`);
  else if (used > 0 && value > 0) meta.push(`${fmtCompact(used)} of ${fmtCompact(value)} used`);
  if (next) meta.push(`${p.period === 'one-time' ? 'due' : 'resets'} ${fmtDate(isoOf(next))}`);

  return (
    <div className={styles.listRow} style={{ cursor: 'default' }}>
      <button
        onClick={onOpen}
        style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)', flex: 1, minWidth: 0, border: 'none', background: 'none', padding: 0, textAlign: 'left', fontFamily: 'inherit', cursor: 'pointer', opacity: confirmed ? 0.62 : 1 }}
        aria-label={`Edit ${p.name}`}
      >
        <span className={styles.listMain}>
          <span className={styles.listDesc} style={confirmed ? { textDecoration: 'line-through' } : undefined}>{p.name || 'Untitled perk'}</span>
          <span className={styles.listMeta}>{meta.join(' · ')}</span>
        </span>
        <span className={styles.listAmount} style={{ color: done ? 'var(--color-text-tertiary)' : 'var(--color-text-primary)' }}>
          {value ? fmtCompact(done ? value : remaining) : '—'}
        </span>
      </button>
      <StatusSelect status={status} onChange={onStatus} label={`Status of ${p.name}`} />
    </div>
  );
}

function PerkSheet({ promo, isNew, cards, onSave, onDelete, onClose }) {
  const [draft, setDraft] = useState(() => ({ ...promo, value: promo.value === '' ? '' : String(promo.value ?? '') }));
  const keyboardInset = useKeyboardInset();
  const set = (k, v) => setDraft(d => ({ ...d, [k]: v }));
  // Only a date inside this cycle counts as used, same as the list.
  const status = promoStatus(draft);
  const setStatus = (next) => setDraft(d => (next === 'unused'
    ? { ...d, completedAt: '', completedStatus: '' }
    : { ...d, completedAt: promoStatus(d) === 'unused' ? todayISO() : d.completedAt, completedStatus: next }));

  return (
    <>
      <div className={styles.sheetBackdrop} onClick={onClose} />
      <div className={styles.sheet} style={sheetStyle(keyboardInset)} role="dialog" aria-label={isNew ? 'Add perk' : 'Edit perk'}>
        <div className={styles.sheetGrip} />
        <div className={styles.sheetHead}>
          <div className={styles.sheetTitle}>{isNew ? 'Add perk' : 'Edit perk'}</div>
          <button className={styles.iconBtn} onClick={onClose} aria-label="Close">
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>
        <form
          className={styles.sheetList}
          style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}
          onSubmit={e => { e.preventDefault(); onSave(draft, isNew); }}
        >
          <label>
            <div className={styles.fieldLabel}>Perk</div>
            <input className={styles.textField} value={draft.name || ''} onChange={e => set('name', e.target.value)} placeholder="$10 Monthly Lyft Credit" autoFocus={isNew} />
          </label>
          <label>
            <div className={styles.fieldLabel}>Card</div>
            <input className={styles.textField} value={draft.card || ''} onChange={e => set('card', e.target.value)} list="perk-cards" placeholder="Chase Sapphire Reserve" />
            <datalist id="perk-cards">{cards.map(c => <option key={c} value={c} />)}</datalist>
          </label>
          <label>
            <div className={styles.fieldLabel}>Value ($)</div>
            <input className={styles.textField} type="number" inputMode="decimal" min="0" step="any" value={draft.value} onChange={e => set('value', e.target.value)} placeholder="0" />
          </label>
          <div>
            <div className={styles.fieldLabel} id="perk-freq">How often it renews</div>
            <div role="radiogroup" aria-labelledby="perk-freq" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6 }}>
              {PROMO_PERIODS.map(v => {
                const on = (draft.period || 'one-time') === v;
                return (
                  <button
                    key={v}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => set('period', v)}
                    style={{
                      minHeight: 40, borderRadius: 10, fontFamily: 'inherit', fontSize: 13, fontWeight: 650, cursor: 'pointer',
                      border: on ? '1.5px solid var(--color-secondary)' : 'var(--border-medium)',
                      background: on ? 'rgba(0, 88, 190, 0.08)' : 'var(--color-surface)',
                      color: on ? 'var(--color-secondary)' : 'var(--color-text-secondary)',
                    }}
                  >
                    {SHORT_PERIOD[v]}
                  </button>
                );
              })}
            </div>
            <div className={styles.fieldHint}>
              {draft.period === 'semiannual' ? 'Resets Jan 1 and Jul 1, unless you set a renewal date below.'
                : draft.period === 'one-time' ? 'Never resets — once used, it stays used.'
                  : `${PROMO_PERIOD_LABELS[draft.period] || ''} — resets at the start of each calendar ${draft.period === 'weekly' ? 'week' : draft.period === 'monthly' ? 'month' : draft.period === 'quarterly' ? 'quarter' : 'year'} unless you set a renewal date.`}
            </div>
          </div>
          <label>
            <div className={styles.fieldLabel}>Renews on (optional)</div>
            <input className={styles.textField} type="date" value={draft.renewsOn || ''} onChange={e => set('renewsOn', e.target.value)} />
            <div className={styles.fieldHint}>For a card-anniversary reset. It rolls forward by the frequency each time it passes.</div>
          </label>
          <div style={{ padding: 'var(--space-3)', borderRadius: 12, background: 'var(--color-surface-alt)', display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--space-3)' }}>
              <span style={{ fontSize: 14, fontWeight: 600 }}>This cycle</span>
              <StatusSelect status={status} onChange={setStatus} label="Status this cycle" />
            </div>
            {status !== 'unused' && (
              <>
                <label>
                  <div className={styles.fieldLabel}>{status === 'spent' ? 'Spent on' : 'Used on'}</div>
                  <input className={styles.textField} type="date" value={draft.completedAt || ''} onChange={e => set('completedAt', e.target.value)} />
                </label>
                <label>
                  <div className={styles.fieldLabel}>Where (optional)</div>
                  <input className={styles.textField} value={draft.completedNote || ''} onChange={e => set('completedNote', e.target.value)} placeholder="Delta flight to SFO" />
                </label>
              </>
            )}
          </div>
          <label>
            <div className={styles.fieldLabel}>Notes</div>
            <textarea className={styles.textField} rows={3} value={draft.notes || ''} onChange={e => set('notes', e.target.value)} style={{ resize: 'vertical' }} />
          </label>
          <div style={{ display: 'flex', gap: 'var(--space-3)', paddingBottom: 'var(--space-2)' }}>
            {!isNew && (
              <button type="button" className={styles.actionBtn} style={{ flex: 'none', width: 56, justifyContent: 'center', color: 'var(--color-error)' }} onClick={() => onDelete(promo)}>
                <span className="material-symbols-outlined">delete</span>
              </button>
            )}
            <button type="submit" className={`${styles.actionBtn} ${styles.actionPrimary}`} style={{ flex: 1 }}>
              {isNew ? 'Add perk' : 'Save'}
            </button>
          </div>
        </form>
      </div>
    </>
  );
}

export default PerksTab;
