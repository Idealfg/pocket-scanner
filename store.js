/* Pocket Scanner – on-phone storage (IndexedDB). Stage 1 keeps the current document only. */
const DB = 'pocket-scanner';
const STORE = 'kv';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => { db.close(); resolve(req && req.result); };
    t.onerror = t.onabort = () => { db.close(); reject(t.error); };
  });
}

export const loadDraft = () => tx('readonly', (s) => s.get('draft'));
export const saveDraft = (draft) => tx('readwrite', (s) => s.put(draft, 'draft'));
export const clearDraft = () => tx('readwrite', (s) => s.delete('draft'));
