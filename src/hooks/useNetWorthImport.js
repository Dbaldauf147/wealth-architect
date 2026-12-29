import { useCallback, useEffect, useState } from 'react';
import { doc, onSnapshot, setDoc, deleteDoc } from 'firebase/firestore';
import { db } from '../firebase';

/* The older net worth history imported on the Net Worth page.

   Its own doc, not config/default: it is a bulk table that has no business in
   that doc's merge rules or its 1 MB. It sits in `portfolios`, whose published
   rules already allow it. Stored as one JSON string because Firestore can't
   hold arrays inside arrays. A localStorage copy makes it show instantly and
   survive being offline; Firestore wins whenever it answers. */

const REF = ['portfolios', 'netWorthHistory'];
const CACHE = 'netWorthHistory:v1';
const MAX_BYTES = 900_000;

function parse(json) {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v?.days) && Array.isArray(v?.accounts) ? v : null;
  } catch { return null; }
}
function readCache() {
  try { return parse(localStorage.getItem(CACHE)); } catch { return null; }
}
function writeCache(json) {
  try {
    if (json) localStorage.setItem(CACHE, json);
    else localStorage.removeItem(CACHE);
  } catch { /* private mode or full: Firestore still has it */ }
}

export function useNetWorthImport() {
  const [imported, setImported] = useState(readCache);
  const [error, setError] = useState(null);

  useEffect(() => onSnapshot(
    doc(db, ...REF),
    (snap) => {
      if (snap.metadata.hasPendingWrites) return;
      // Offline, "no such doc" only means the SDK's cache is empty. Only the
      // server gets to say the import is gone.
      if (!snap.exists() && snap.metadata.fromCache) return;
      const json = snap.exists() ? snap.data()?.json || null : null;
      setImported(json ? parse(json) : null);
      writeCache(json);
      setError(null);
    },
    (err) => setError(err.message),
  ), []);

  /** Replace the import, or clear it with null. Throws if it's too big. */
  const save = useCallback((next) => {
    const json = next ? JSON.stringify(next) : null;
    if (json && new Blob([json]).size > MAX_BYTES) {
      throw new Error('This is more history than can be stored. Try a file with month-end rows instead of daily ones.');
    }
    setImported(next || null);
    writeCache(json);
    setError(null);
    const write = json
      ? setDoc(doc(db, ...REF), { json, updatedAt: new Date().toISOString() })
      : deleteDoc(doc(db, ...REF));
    write.catch(err => setError(`Couldn't save to the cloud: ${err.message}`));
  }, []);

  return { imported, save, error };
}
