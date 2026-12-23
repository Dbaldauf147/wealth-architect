import { useState, useEffect, useCallback, useRef, lazy, Suspense, Component } from 'react';
import styles from './App.module.css';
import { loadEmailPrefs, sendWeeklyEmail } from './lib/weeklyEmailClient';

function UpdatePill() {
  const [updateAvailable, setUpdateAvailable] = useState(false);

  useEffect(() => {
    const currentVersion = typeof __BUILD_VERSION__ !== 'undefined' ? __BUILD_VERSION__ : null;
    if (!currentVersion) return;

    const check = async () => {
      try {
        const res = await fetch('/version.json?t=' + Date.now(), { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        if (data.version && data.version !== currentVersion) {
          setUpdateAvailable(true);
        }
      } catch {}
    };

    const interval = setInterval(check, 60_000);
    // First check after 30s to avoid startup noise
    const timeout = setTimeout(check, 30_000);
    return () => { clearInterval(interval); clearTimeout(timeout); };
  }, []);

  if (!updateAvailable) return null;

  return (
    <div
      onClick={() => window.location.reload()}
      style={{
        position: 'fixed',
        bottom: 80,
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 9999,
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '10px 20px',
        background: 'var(--color-secondary, #0058be)',
        color: '#fff',
        borderRadius: 999,
        boxShadow: '0 4px 20px rgba(0,0,0,0.25)',
        cursor: 'pointer',
        fontSize: 13,
        fontWeight: 600,
        fontFamily: 'var(--font-body)',
        animation: 'slideUp 0.3s ease-out',
      }}
    >
      <span className="material-symbols-outlined" style={{ fontSize: 18 }}>update</span>
      New update available — click to refresh
    </div>
  );
}
import { useData, useDataActions } from './contexts/DataContext';
import { usePlaceAutoLink } from './hooks/usePlaceAutoLink';
import { RefreshButton, SyncProgressBar } from './components/SyncControls';
import { useNavBadges } from './hooks/useNavBadges';

// Pages are loaded on demand so the initial bundle doesn't include every
// page upfront. React.lazy expects a default export, so we adapt the named
// exports from each page module.
const OverviewPage = lazy(() => import('./pages/OverviewPage').then(m => ({ default: m.OverviewPage })));
const TransactionsPage = lazy(() => import('./pages/TransactionsPage').then(m => ({ default: m.TransactionsPage })));
const AlertsPage = lazy(() => import('./pages/AlertsPage').then(m => ({ default: m.AlertsPage })));
const CardsPage = lazy(() => import('./pages/CardsPage').then(m => ({ default: m.CardsPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then(m => ({ default: m.SettingsPage })));
const SpendingPage = lazy(() => import('./pages/SpendingPage').then(m => ({ default: m.SpendingPage })));
const RecurringPage = lazy(() => import('./pages/RecurringPage').then(m => ({ default: m.RecurringPage })));
const CashFlowPage = lazy(() => import('./pages/CashFlowPage').then(m => ({ default: m.CashFlowPage })));
const IncomePage = lazy(() => import('./pages/IncomePage').then(m => ({ default: m.IncomePage })));
const OvershotPage = lazy(() => import('./pages/OvershotPage').then(m => ({ default: m.OvershotPage })));
const CardPromosPage = lazy(() => import('./pages/CardPromosPage').then(m => ({ default: m.CardPromosPage })));
const SplitwisePage = lazy(() => import('./pages/SplitwisePage').then(m => ({ default: m.SplitwisePage })));
const EatingOutPage = lazy(() => import('./pages/EatingOutPage').then(m => ({ default: m.EatingOutPage })));
const NetWorthPage = lazy(() => import('./pages/NetWorthPage').then(m => ({ default: m.NetWorthPage })));
const ShortTermLoanPage = lazy(() => import('./pages/ShortTermLoanPage').then(m => ({ default: m.ShortTermLoanPage })));
const HomeBuyingPage = lazy(() => import('./pages/HomeBuyingPage').then(m => ({ default: m.HomeBuyingPage })));
const StockPerformancePage = lazy(() => import('./pages/StockPerformancePage').then(m => ({ default: m.StockPerformancePage })));

// Stale tabs after a deploy can throw ChunkLoadError when trying to fetch
// a page chunk that no longer exists at the cached hash. Reload once to
// pick up the fresh asset manifest; if it errors again we show a fallback.
class PageBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { errored: false, error: null, stack: null };
  }
  static getDerivedStateFromError(error) {
    return { errored: true, error };
  }
  componentDidCatch(error, info) {
    // A boundary that swallows the error leaves a blank page and nothing to
    // debug from, which is worse than the crash. Log it, and keep it for the
    // fallback to show — a stale-chunk reload is the only case worth hiding.
    console.error('Page crashed:', error, info?.componentStack);
    this.setState({ stack: info?.componentStack || null });
    const msg = (error && (error.message || '')) + ' ' + (error && error.name || '');
    const isChunk = /chunk|importing|dynamically imported module|failed to fetch/i.test(msg);
    if (isChunk && !sessionStorage.getItem('chunkReloaded')) {
      sessionStorage.setItem('chunkReloaded', '1');
      window.location.reload();
    }
  }
  render() {
    if (this.state.errored) {
      const { error, stack } = this.state;
      const detail = [
        error && (error.stack || `${error.name}: ${error.message}`),
        stack && `\nComponent stack:${stack}`,
      ].filter(Boolean).join('\n');
      return (
        <div style={{ padding: 40, color: 'var(--color-text-tertiary)' }}>
          <p style={{ textAlign: 'center' }}>Something went wrong loading this page.</p>
          <p style={{ textAlign: 'center' }}>
            <button onClick={() => { sessionStorage.removeItem('chunkReloaded'); window.location.reload(); }}>
              Reload
            </button>
          </p>
          {detail && (
            <details style={{ marginTop: 20, fontSize: 12 }}>
              <summary style={{ cursor: 'pointer', textAlign: 'center' }}>Show the error</summary>
              <pre style={{
                marginTop: 10, padding: 12, overflow: 'auto', maxHeight: 320,
                whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                background: 'var(--color-surface-alt)', borderRadius: 8,
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              }}>
                {detail}
              </pre>
            </details>
          )}
        </div>
      );
    }
    return this.props.children;
  }
}

function PageFallback() {
  return <div style={{ padding: 40, color: 'var(--color-text-tertiary)' }}>Loading…</div>;
}

const NAV_ITEMS = [
  { id: 'overview', label: 'Overview', icon: 'dashboard' },
  { id: 'transactions', label: 'Transactions', icon: 'receipt_long' },
  { id: 'alerts', label: 'Alerts', icon: 'notifications' },
  // Opens on its Commissions tab, the primary one; #income still opens Income.
  { id: 'income', label: 'Income', icon: 'account_balance_wallet', to: 'commissions' },
  { id: 'cashflow', label: 'Cash Flow', icon: 'payments' },
  { id: 'overshot', label: 'Overshot', icon: 'balance' },
  { id: 'networth', label: 'Net Worth', icon: 'show_chart' },
  { id: 'stocks', label: 'Stock Performance', icon: 'candlestick_chart' },
  { id: 'eatingout', label: 'Eating Out', icon: 'restaurant' },
  { id: 'budgets', label: 'Spending', icon: 'savings' },
  { id: 'recurring', label: 'Recurring', icon: 'autorenew' },
  { id: 'home', label: 'Buying a Home', icon: 'home_work' },
  { id: 'cards', label: 'Cards Overview', icon: 'credit_card' },
  { id: 'promos', label: 'Card Promotions', icon: 'redeem' },
  { id: 'splitwise', label: 'Splitwise', icon: 'group' },
  { id: 'loan', label: 'Short-Term Loan', icon: 'request_quote' },
];

const BOTTOM_NAV = [
  { id: 'overview', label: 'Overview', icon: 'dashboard' },
  { id: 'transactions', label: 'Txns', icon: 'receipt_long' },
  { id: 'budgets', label: 'Spending', icon: 'savings' },
  { id: 'cards', label: 'Cards', icon: 'credit_card' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
];

const BADGE_TITLES = {
  transactions: 'Uncategorized transactions over $20 in the last 30 days',
  eatingout: 'Restaurant charges with a suggested Prep Day place',
  alerts: 'Alerts that need your attention',
};

function NavBadge({ count, title, compact = false }) {
  if (!count) return null;
  return (
    <span className={compact ? styles.bottomNavBadge : styles.navBadge} title={title} aria-label={`${count} — ${title}`}>
      {count > 99 ? '99+' : count}
    </span>
  );
}

function getHashView() {
  const hash = window.location.hash.replace('#', '');
  return hash || 'overview';
}

// The sheet is read on mount, and a laptop tab stays mounted for weeks: left
// open, it showed whatever the sheet held the day it was loaded. So the desktop
// re-reads it when the tab comes back into view (as the phone app does on
// resume) and on a slow clock while it's in view.
const RESUME_SYNC_MS = 2 * 60 * 1000;
const OPEN_SYNC_MS = 15 * 60 * 1000;

function ago(date) {
  const mins = Math.round((Date.now() - new Date(date).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hr ago`;
  return new Date(date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/* Under the sync button: when the numbers on screen were read, and — loudly —
   when the last read failed, because a failed read leaves the previous copy on
   screen, which otherwise looks exactly like current data. */
function SyncStatus({ lastSync, syncError, busy }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick(n => n + 1), 60_000);
    return () => clearInterval(id);
  }, []);
  if (busy) return null;
  if (syncError) {
    return (
      <div className={`${styles.syncStatus} ${styles.syncStatusError}`} role="alert">
        Couldn't reach the sheet ({String(syncError)}).
        {lastSync ? ` Showing data from ${new Date(lastSync).toLocaleString()}.` : ''}
      </div>
    );
  }
  if (!lastSync) return null;
  return <div className={styles.syncStatus}>Synced {ago(lastSync)}</div>;
}

/* Sends last week's summary email now — the one the cron sends on the day set
   in Settings — to the recipient set there. Asks first, since it goes out
   for real, then reports how it went on the button itself. */
function SendWeeklyEmailButton() {
  const [status, setStatus] = useState(null); // null | 'sending' | 'ok' | 'err'
  const [detail, setDetail] = useState('');

  async function send() {
    if (status === 'sending') return;
    const { recipient } = loadEmailPrefs();
    if (!window.confirm(`Send last week's spending summary to ${recipient}?`)) return;
    setStatus('sending');
    const r = await sendWeeklyEmail({ recipient });
    setStatus(r.ok ? 'ok' : 'err');
    setDetail(r.ok ? `Sent to ${r.to}` : `Send failed: ${r.error}`);
    setTimeout(() => { setStatus(null); setDetail(''); }, r.ok ? 4000 : 8000);
  }

  const icon = { sending: 'hourglass_empty', ok: 'check_circle', err: 'error' }[status] || 'forward_to_inbox';
  const label = { sending: 'Sending…', ok: 'Sent', err: 'Failed' }[status] || 'Send Weekly Email';
  return (
    <button
      type="button"
      className={`${styles.sendEmailBtn} ${status === 'ok' ? styles.sendEmailOk : ''} ${status === 'err' ? styles.sendEmailErr : ''}`}
      onClick={send}
      disabled={status === 'sending'}
      title={detail || "Email last week's spending summary now, to the recipient set in Settings"}
      aria-live="polite"
    >
      <span className="material-symbols-outlined">{icon}</span>
      <span>{label}</span>
    </button>
  );
}

export function App() {
  const [view, setView] = useState(getHashView);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [headerTab, setHeaderTab] = useState('portfolio');
  const { loading, syncing, lastSync, syncError, privacyMode } = useData();
  // Charges from merchants you've matched to a Prep Day place match themselves
  // on every load, whichever page is open — see the hook.
  usePlaceAutoLink();
  const badges = useNavBadges();
  const { refresh, setPrivacyMode } = useDataActions();
  const busy = loading || syncing;

  const resumeRef = useRef({ refresh, busy, lastSync });
  useEffect(() => { resumeRef.current = { refresh, busy, lastSync }; }, [refresh, busy, lastSync]);
  useEffect(() => {
    const maybeSync = (minAge) => {
      if (document.visibilityState !== 'visible') return;
      const { refresh: run, busy: running, lastSync: last } = resumeRef.current;
      if (running) return;
      if (last && Date.now() - new Date(last).getTime() < minAge) return;
      run();
    };
    const onVisible = () => maybeSync(RESUME_SYNC_MS);
    const id = setInterval(() => maybeSync(OPEN_SYNC_MS), 60_000);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);

  useEffect(() => {
    const onHash = () => setView(getHashView());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // CSR Benefits is a tab of Card Promotions, so its link lights up that item.
  // Spending Trends is a tab of Spending; its old link still opens it.
  // Assets & Liabilities is a tab of Net Worth; same again.
  // Commissions and Other income are tabs of Income.
  const navActive = view === 'benefits' ? 'promos' : view === 'trends' ? 'budgets' : view === 'assets' ? 'networth' : view === 'commissions' || view === 'other-income' ? 'income' : view;

  function navigate(id) {
    window.location.hash = id;
    setView(id);
    setMobileOpen(false);
  }

  function renderPage() {
    switch (view) {
      case 'transactions': return <TransactionsPage />;
      case 'income': return <IncomePage key="income" initialTab="income" />;
      case 'commissions': return <IncomePage key="commissions" initialTab="commissions" />;
      case 'other-income': return <IncomePage key="other-income" initialTab="other-income" />;
      case 'cashflow': return <CashFlowPage />;
      case 'overshot': return <OvershotPage />;
      case 'networth': return <NetWorthPage key="networth" />;
      case 'stocks': return <StockPerformancePage />;
      case 'trends': return <SpendingPage key="trends" initialTab="trends" />;
      case 'eatingout': return <EatingOutPage />;
      case 'budgets': return <SpendingPage key="budgets" />;
      case 'recurring': return <RecurringPage />;
      case 'assets': return <NetWorthPage key="assets" initialTab="accounts" />;
      case 'cards': return <CardsPage />;
      case 'alerts': return <AlertsPage />;
      case 'benefits': return <CardPromosPage key="csr" mode="csr" />;
      case 'promos': return <CardPromosPage key="promos" mode="promos" />;
      case 'splitwise': return <SplitwisePage />;
      case 'home': return <HomeBuyingPage />;
      case 'loan': return <ShortTermLoanPage />;
      case 'settings': return <SettingsPage />;
      default: return <OverviewPage />;
    }
  }

  return (
    <div className={styles.layout}>
      {/* Sidebar Overlay (mobile) */}
      {mobileOpen && (
        <div className={styles.sidebarOverlay} onClick={() => setMobileOpen(false)} />
      )}

      {/* Sidebar */}
      <aside className={`${styles.sidebar} ${mobileOpen ? styles.sidebarOpen : ''}`}>
        <div className={styles.sidebarLogo}>
          <div className={styles.logoIcon}>W</div>
          <span className={styles.logoText}>Wealth Architect</span>
        </div>

        <nav className={styles.sidebarNav}>
          {NAV_ITEMS.map((item) => (
            <div
              key={item.id}
              className={`${styles.navItem} ${navActive === item.id ? styles.navItemActive : ''}`}
              onClick={() => navigate(item.to || item.id)}
            >
              <span className="material-symbols-outlined">{item.icon}</span>
              {item.label}
              <NavBadge count={badges[item.id]} title={BADGE_TITLES[item.id]} />
            </div>
          ))}
        </nav>

        <div className={styles.sidebarBottom}>
          <div className={styles.sidebarBottomItem} onClick={() => navigate('settings')}>
            <span className="material-symbols-outlined">settings</span>
            Settings
          </div>
          <button className={styles.syncButton} onClick={refresh} disabled={busy}>
            <span className="material-symbols-outlined" style={{ fontSize: 15 }}>{busy ? 'hourglass_empty' : 'sync'}</span>
            {busy ? 'Syncing...' : 'Force Sync Sheets'}
          </button>
          <SyncStatus lastSync={lastSync} syncError={syncError} busy={busy} />
        </div>

        <div className={styles.sidebarProfile}>
          <div className={styles.profileAvatar}>{privacyMode ? 'AS' : 'DB'}</div>
          <div className={styles.profileInfo}>
            <div className={styles.profileName}>{privacyMode ? 'Alex Stone' : 'Dan Baldauf'}</div>
            <div className={styles.profileEmail}>
              {privacyMode ? 'alex@example.com' : 'dan@wealtharchitect.io'}
            </div>
          </div>
        </div>
      </aside>

      {/* Main Area */}
      <div className={styles.main}>
        {/* Top Header */}
        <header className={styles.header}>
          <button className={styles.mobileMenuBtn} onClick={() => setMobileOpen(true)}>
            <span className="material-symbols-outlined">menu</span>
          </button>

          <span className={styles.headerBrand}>Executive Precision</span>

          <div className={styles.headerLinks}>
            {['portfolio', 'analytic', 'history'].map((tab) => (
              <div
                key={tab}
                className={`${styles.headerLink} ${headerTab === tab ? styles.headerLinkActive : ''}`}
                onClick={() => setHeaderTab(tab)}
              >
                {tab.charAt(0).toUpperCase() + tab.slice(1)}
              </div>
            ))}
          </div>

          <div className={styles.headerSpacer} />

          <div className={styles.searchBox}>
            <span className="material-symbols-outlined">search</span>
            <input
              className={styles.searchInput}
              type="text"
              placeholder="Search transactions..."
            />
          </div>

          <SendWeeklyEmailButton />

          <button className={styles.newEntryBtn}>
            <span className="material-symbols-outlined">add</span>
            <span>New Manual Entry</span>
          </button>

          <div className={styles.headerIcons}>
            <div
              className={styles.headerIconBtn}
              onClick={() => setPrivacyMode(!privacyMode)}
              title={privacyMode
                ? 'Demo mode is on — every amount is scaled and names are replaced. Click to show your real figures.'
                : 'Turn on demo mode to show this screen to someone without revealing your real figures.'}
              style={privacyMode ? { color: 'var(--color-secondary)' } : undefined}
            >
              <span className="material-symbols-outlined">
                {privacyMode ? 'visibility_off' : 'visibility'}
              </span>
            </div>
            <div className={styles.headerIconBtn}>
              <span className="material-symbols-outlined">notifications</span>
              <div className={styles.notifDot} />
            </div>
            <RefreshButton className={styles.headerIconBtn} iconOnly />
          </div>

          <div className={styles.headerAvatar}>DB</div>
          <SyncProgressBar />
        </header>

        {/* Page Content */}
        <main className={styles.content}>
          <PageBoundary>
            <Suspense fallback={<PageFallback />}>
              {renderPage()}
            </Suspense>
          </PageBoundary>
        </main>
      </div>

      {privacyMode && (
        <div
          onClick={() => setPrivacyMode(false)}
          title="Click to turn demo mode off"
          style={{
            position: 'fixed', bottom: 20, left: '50%', transform: 'translateX(-50%)',
            zIndex: 9998, display: 'flex', alignItems: 'center', gap: 8,
            padding: '8px 16px', background: 'var(--color-secondary, #0058be)',
            color: '#fff', borderRadius: 999, boxShadow: '0 4px 20px rgba(0,0,0,0.25)',
            cursor: 'pointer', fontSize: 12.5, fontWeight: 600,
            fontFamily: 'var(--font-body)',
          }}
        >
          <span className="material-symbols-outlined" style={{ fontSize: 17 }}>visibility_off</span>
          Demo mode — amounts are scaled, names replaced. Click to exit.
        </div>
      )}

      <UpdatePill />

      {/* Mobile Bottom Nav */}
      <nav className={styles.bottomNav}>
        {BOTTOM_NAV.map((item) => (
          <div
            key={item.id}
            className={`${styles.bottomNavItem} ${view === item.id ? styles.bottomNavItemActive : ''}`}
            onClick={() => navigate(item.to || item.id)}
          >
            <span className="material-symbols-outlined">{item.icon}</span>
            {item.label}
            <NavBadge count={badges[item.id]} title={BADGE_TITLES[item.id]} compact />
          </div>
        ))}
      </nav>
    </div>
  );
}

/* Placeholder pages for routes not yet built */
function SettingsPlaceholder() {
  return (
    <div style={{ padding: 40, textAlign: 'center', color: 'var(--color-text-tertiary)' }}>
      <span className="material-symbols-outlined" style={{ fontSize: 48, marginBottom: 16, display: 'block' }}>settings</span>
      <h2 style={{ fontFamily: 'var(--font-headline)', marginBottom: 8 }}>Settings</h2>
      <p>Configuration panel coming soon.</p>
    </div>
  );
}

export default App;
