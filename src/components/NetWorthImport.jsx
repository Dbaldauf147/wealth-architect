import { useEffect, useMemo, useRef, useState } from 'react';
import { readXlsx } from '../lib/readXlsx';
import { splitCsv } from '../lib/statementAudit';
import {
  ROLES, buildImport, datesAcross, findHeader, guessRoles, importedSeries, transpose,
} from '../lib/netWorthImport';
import dialog from './CategoryDrilldownModal.module.css';
import styles from './NetWorthImport.module.css';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const fmtDay = (t) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const fmtCell = (v) => {
  if (v == null || v === '') return '';
  if (v instanceof Date) return fmtDay(v);
  return typeof v === 'number' ? v.toLocaleString('en-US', { maximumFractionDigits: 2 }) : String(v);
};
const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

async function readFile(file) {
  if (/\.xls$/i.test(file.name)) throw new Error('This is the older .xls format. Open it in Excel, save it as .xlsx, and drop that in.');
  const sheets = /\.(csv|txt)$/i.test(file.name)
    ? [{ name: file.name, rows: splitCsv(await file.text()) }]
    : await readXlsx(await file.arrayBuffer());
  const filled = sheets.filter(s => s.rows.some(r => r.length));
  if (!filled.length) throw new Error('There is nothing in it to read.');
  return filled;
}

/** The sheet as it will be mapped, with a first guess at every column. */
function layoutOf(sheet, knownLiabilities, across = datesAcross(sheet.rows)) {
  const rows = across ? transpose(sheet.rows, findHeader(sheet.rows)) : sheet.rows;
  const header = findHeader(rows);
  return { across, rows, header, roles: guessRoles(rows, header, knownLiabilities) };
}

function MappingDialog({ fileName, sheets, before, knownLiabilities, joinValue, replacing, onSave, onClose }) {
  // Open on the first sheet that already maps, past any cover page or notes.
  const [sheetIdx, setSheetIdx] = useState(() => Math.max(0, sheets.findIndex(sh => (
    !buildImport({ ...layoutOf(sh, knownLiabilities), before, knownLiabilities }).error
  ))));
  const [layout, setLayout] = useState(() => layoutOf(sheets[sheetIdx], knownLiabilities));
  const [saveError, setSaveError] = useState(null);

  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const { rows, header, roles, across } = layout;
  const result = useMemo(
    () => buildImport({ rows, header, roles, before, knownLiabilities }),
    [rows, header, roles, before, knownLiabilities],
  );
  const series = useMemo(() => (result.data ? importedSeries(result.data, before) : []), [result, before]);
  const samples = useMemo(
    () => roles.map((_, c) => rows.slice(header + 1).map(r => fmtCell(r?.[c])).filter(Boolean).slice(0, 3)),
    [rows, header, roles],
  );

  const setRole = (c, role) => setLayout(l => ({ ...l, roles: l.roles.map((r, i) => (i === c ? role : r)) }));
  const last = series[series.length - 1];

  function commit() {
    try {
      onSave({ fileName, importedAt: new Date().toISOString(), ...result.data });
    } catch (err) {
      setSaveError(err.message);
    }
  }

  return (
    <div className={dialog.overlay} onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={dialog.dialog} role="dialog" aria-modal="true" aria-labelledby="nw-import-title" data-testid="networth-import">
        <div className={dialog.head}>
          <div>
            <div className={dialog.eyebrow}>Add net worth history</div>
            <h2 id="nw-import-title" className={dialog.title}>{fileName}</h2>
            <div className={dialog.sub}>
              Check what each column holds. Rows before {fmtDay(before)} are added; from then on your live balances are used.
            </div>
          </div>
          <button type="button" className={dialog.close} onClick={onClose} aria-label="Close">
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>

        <div className={styles.options}>
          {sheets.length > 1 && (
            <label>
              Sheet
              <select value={sheetIdx} onChange={e => {
                const i = Number(e.target.value);
                setSheetIdx(i);
                setLayout(layoutOf(sheets[i], knownLiabilities));
              }}>
                {sheets.map((s, i) => <option key={i} value={i}>{s.name}</option>)}
              </select>
            </label>
          )}
          <label>
            Column names are in row
            <input type="number" min="1" max={rows.length} value={header + 1} onChange={e => {
              const h = Math.min(rows.length, Math.max(1, Number(e.target.value) || 1)) - 1;
              setLayout(l => ({ ...l, header: h, roles: guessRoles(l.rows, h, knownLiabilities) }));
            }} />
          </label>
          <label>
            <input type="checkbox" checked={across}
              onChange={e => setLayout(layoutOf(sheets[sheetIdx], knownLiabilities, e.target.checked))} />
            Dates run across the top
          </label>
        </div>

        <div className={styles.mapScroll}>
          <table className={styles.map}>
            <thead><tr><th>Column</th><th>Holds</th><th>Examples</th></tr></thead>
            <tbody>
              {roles.map((role, c) => {
                const name = fmtCell(rows[header]?.[c]);
                if (!name && !samples[c].length) return null;
                return (
                  <tr key={c} className={role === 'ignore' ? styles.ignored : ''}>
                    <td>{name || `Column ${c + 1}`}</td>
                    <td>
                      <select value={role} onChange={e => setRole(c, e.target.value)} aria-label={`What ${name || `column ${c + 1}`} holds`}>
                        {ROLES.map(r => <option key={r.id} value={r.id}>{r.label}</option>)}
                      </select>
                    </td>
                    <td className={styles.samples}>{samples[c].join(' · ')}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {result.error ? (
          <div className={styles.error} role="alert">{result.error}</div>
        ) : (
          <div className={styles.preview} data-testid="networth-import-preview">
            <div>
              <b>{plural(result.data.days.length, 'date')}</b>
              {result.data.kind === 'accounts' && <> across <b>{plural(result.data.accounts.length, 'account')}</b></>}
              , starting {fmtDay(series[0].t)} at <b>{usd.format(series[0].netWorth)}</b>.
            </div>
            <div>
              The last imported value is <b>{usd.format(last.netWorth)}</b>; live tracking picks up
              on {fmtDay(before)} at <b>{usd.format(joinValue)}</b>.
            </div>
            {result.late > 0 && <div>{plural(result.late, 'row')} from {fmtDay(before)} on left out, because live balances cover them.</div>}
            {result.skipped > 0 && <div>{plural(result.skipped, 'row')} without a usable date and amount skipped.</div>}
            {result.repeats > 0 && (
              <div className={styles.warn}>
                {plural(result.repeats, 'balance')} repeated for the same account and day with a different amount; the last one is used.
                If two accounts share a name, give them different names in the file.
              </div>
            )}
          </div>
        )}
        {saveError && <div className={styles.error} role="alert">{saveError}</div>}

        <div className={styles.actions}>
          {replacing && <span className={styles.replacing}>Replaces the history from {replacing}.</span>}
          <button type="button" className={styles.secondary} onClick={onClose}>Cancel</button>
          <button type="button" className={styles.primary} disabled={!!result.error} onClick={commit}>Add history</button>
        </div>
      </div>
    </div>
  );
}

/**
 * Drop an Excel or CSV file anywhere on the page to add history from before live
 * tracking began (`before`, a day's timestamp; `joinValue`, net worth that day).
 */
export function NetWorthImport({ imported, before, joinValue, knownLiabilities, onSave, error }) {
  const inputRef = useRef(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState(null);
  const [opened, setOpened] = useState(null); // { fileName, sheets }

  async function take(file) {
    if (!file) return;
    setBusy(true);
    setReadError(null);
    try {
      setOpened({ fileName: file.name, sheets: await readFile(file) });
    } catch (err) {
      console.error('Net worth import failed:', err);
      setReadError(`Couldn't read ${file.name}: ${err.message}`);
    } finally {
      setBusy(false);
    }
  }

  // The whole window takes the drop. Missing a small target would otherwise
  // make the browser navigate away to the file.
  useEffect(() => {
    const hasFile = e => [...(e.dataTransfer?.types || [])].includes('Files');
    const over = e => { if (hasFile(e)) { e.preventDefault(); setDragging(true); } };
    const leave = e => { if (!e.relatedTarget) setDragging(false); };
    const drop = e => {
      if (!hasFile(e)) return;
      e.preventDefault();
      setDragging(false);
      take(e.dataTransfer.files[0]);
    };
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, []);

  const problem = readError || error;
  return (
    <>
      <div className={`${styles.zone} ${dragging ? styles.zoneActive : ''}`} data-testid="networth-dropzone">
        <span className="material-symbols-outlined">upload_file</span>
        <div className={styles.zoneText}>
          {busy ? 'Reading…' : dragging ? 'Drop the file to map its columns'
            : imported ? <>History before {fmtDay(before)} comes from <b>{imported.fileName}</b>. Drop another file to replace it.</>
              : <>Have older history? Drag an Excel (.xlsx) or CSV file onto this page to extend the chart before {fmtDay(before)}.</>}
          {problem && <div className={styles.error} role="alert">{problem}</div>}
        </div>
        <button type="button" className={styles.secondary} onClick={() => inputRef.current?.click()}>Choose file</button>
        {imported && (
          <button type="button" className={styles.secondary} onClick={() => {
            if (window.confirm(`Remove the history imported from ${imported.fileName}? The file itself isn't affected.`)) onSave(null);
          }}>Remove</button>
        )}
        <input ref={inputRef} type="file" accept=".xlsx,.csv" hidden
          onChange={e => { take(e.target.files?.[0]); e.target.value = ''; }} />
      </div>
      {opened && (
        <MappingDialog
          key={opened.fileName}
          fileName={opened.fileName}
          sheets={opened.sheets}
          before={before}
          joinValue={joinValue}
          knownLiabilities={knownLiabilities}
          replacing={imported?.fileName}
          onSave={data => { onSave(data); setOpened(null); }}
          onClose={() => setOpened(null)}
        />
      )}
    </>
  );
}

export default NetWorthImport;
