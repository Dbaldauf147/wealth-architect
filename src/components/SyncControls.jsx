import { useSyncExternalStore } from 'react';
import { useDataActions } from '../contexts/DataContext';
import { subscribeSync, getSyncProgress } from '../lib/syncProgress';
import styles from './SyncControls.module.css';

const LOOK = {
  idle: { icon: 'sync', label: 'Refresh', title: 'Pull the latest transactions and balances from your sheet' },
  busy: { icon: 'sync', label: 'Refreshing…', title: 'Pulling the latest from your sheet…' },
  done: { icon: 'check', label: 'Up to date', title: 'Up to date with your sheet' },
  error: { icon: 'sync_problem', label: 'Retry', title: '' },
};

/* Re-reads the sheet in place. `iconOnly` is the header's version; the caller
   passes its own button class so it matches its neighbours. */
export function RefreshButton({ className, iconOnly = false }) {
  const { refresh } = useDataActions();
  const { phase, error } = useSyncExternalStore(subscribeSync, getSyncProgress);
  const { icon, label, title } = LOOK[phase];
  const hint = phase === 'error' ? `Couldn't reach the sheet (${error}). Click to try again.` : title;
  return (
    <button
      type="button"
      className={`${className} ${styles.button} ${iconOnly ? '' : styles.labelled} ${styles[phase] || ''}`}
      onClick={refresh}
      disabled={phase === 'busy'}
      title={hint}
      aria-label={iconOnly ? label : undefined}
    >
      <span className={`material-symbols-outlined ${phase === 'busy' ? styles.spin : ''}`}>{icon}</span>
      {!iconOnly && label}
    </button>
  );
}

/* Fills as each sheet tab arrives. Sits on the header's bottom edge so it is
   in view from any page, however far down it is scrolled. */
export function SyncProgressBar() {
  const { phase, done, total } = useSyncExternalStore(subscribeSync, getSyncProgress);
  if (phase === 'idle') return null;
  // Starts a little way in, so there is a bar to see before the first arrives.
  const pct = phase === 'busy' ? 10 + (done / total) * 90 : 100;
  return (
    <div
      className={`${styles.track} ${styles[phase] || ''}`}
      role="progressbar"
      aria-label="Refreshing from your sheet"
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={done}
    >
      <div className={styles.fill} style={{ width: `${pct}%` }} />
    </div>
  );
}
