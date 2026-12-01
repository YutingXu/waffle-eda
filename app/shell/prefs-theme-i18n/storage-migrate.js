"use strict";
// Silent first-open migration of persisted browser storage, IndexedDB databases, and environment
// flags from legacy `atrium*` / `ATRIUM_*` names to `waffle*` / `WAFFLE_*`.
// Always copy, verify, and switch without deleting legacy stores (retained for one release).
globalThis.WaffleStorageMigrate = (() => {
  const G = globalThis;
  const LEGACY_RE = /^atrium([.\-])(.+)$/;
  const RECEIPT = "waffle.storage-migration.v1";
  const IDB_MARK_PREFIX = "waffle.idb-migrated.";

  const storageOf = name => {
    try { return G[name] || null; } catch { return null; }
  };

  function toWaffleKey(key) {
    if (typeof key !== "string") return key;
    const m = LEGACY_RE.exec(key);
    return m ? "waffle" + m[1] + m[2] : key;
  }

  function migrateKey(storage, oldKey, newKey) {
    if (!storage || !oldKey || !newKey || oldKey === newKey) return false;
    let raw;
    try {
      if (storage.getItem(newKey) !== null) return false;
      raw = storage.getItem(oldKey);
      if (raw === null) return false;
      storage.setItem(newKey, raw);
      if (storage.getItem(newKey) !== raw) {
        try { storage.removeItem?.(newKey); } catch {}
        return false;
      }
      return true;
    } catch {
      try {
        if (storage.getItem(newKey) !== raw) storage.removeItem?.(newKey);
      } catch {}
      return false;
    }
  }

  function migrateWebStorage(storage, {receiptKey = null} = {}) {
    if (!storage || typeof storage.length !== "number" || typeof storage.key !== "function") {
      return {migrated: 0, verified: true};
    }
    const keys = [];
    try {
      for (let i = 0, n = storage.length; i < n; i++) {
        const k = storage.key(i);
        if (typeof k === "string" && LEGACY_RE.test(k)) keys.push(k);
      }
    } catch {
      return {migrated: 0, verified: false};
    }
    let migrated = 0, verified = true;
    for (const oldKey of keys) {
      const newKey = toWaffleKey(oldKey);
      if (storage.getItem(newKey) !== null) continue;
      if (migrateKey(storage, oldKey, newKey)) migrated++;
      else if (storage.getItem(oldKey) !== null && storage.getItem(newKey) === null) verified = false;
    }
    if (receiptKey && verified) {
      try {
        if (storage.getItem(receiptKey) === null) {
          storage.setItem(receiptKey, JSON.stringify({v: 1, migrated, verified: true}));
        }
      } catch {}
    }
    return {migrated, verified};
  }

  function run() {
    const local = migrateWebStorage(storageOf("localStorage"), {receiptKey: RECEIPT});
    const session = migrateWebStorage(storageOf("sessionStorage"));
    return {local, session};
  }

  function idbReq(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || Error("IndexedDB request failed."));
    });
  }

  function idbTx(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || Error("IndexedDB transaction failed."));
      tx.onabort = () => reject(tx.error || Error("IndexedDB transaction aborted."));
    });
  }

  function openRaw(name, version, onUpgrade) {
    return new Promise((resolve, reject) => {
      const req = version == null ? indexedDB.open(name) : indexedDB.open(name, version);
      if (typeof onUpgrade === "function") req.onupgradeneeded = event => onUpgrade(event, req);
      req.onsuccess = () => resolve(req.result);
      req.onblocked = () => reject(Error("IndexedDB open blocked: " + name));
      req.onerror = () => reject(req.error || Error("IndexedDB open failed: " + name));
    });
  }

  async function oldExists(oldName) {
    if (typeof indexedDB.databases === "function") {
      try {
        const list = await indexedDB.databases();
        if (Array.isArray(list)) return list.some(entry => entry?.name === oldName);
      } catch {}
    }
    let db;
    try {
      db = await openRaw(oldName);
      const emptyShell = db.objectStoreNames.length === 0 && db.version === 1;
      db.close();
      if (emptyShell) {
        try { await idbReq(indexedDB.deleteDatabase(oldName)); } catch {}
        return false;
      }
      return true;
    } catch {
      try { db?.close(); } catch {}
      return false;
    }
  }

  async function migrateIDB(oldName, newName, version, onUpgrade) {
    if (!G.indexedDB) throw Error("IndexedDB is unavailable.");
    const newDb = await openRaw(newName, version, onUpgrade);
    try {
      const markKey = IDB_MARK_PREFIX + newName;
      const ls = storageOf("localStorage");
      try { if (ls?.getItem(markKey) === "1") return newDb; } catch {}

      let hasOld = false;
      try { hasOld = await oldExists(oldName); } catch { hasOld = false; }
      if (!hasOld) {
        try { ls?.setItem(markKey, "1"); } catch {}
        return newDb;
      }

      let oldDb = null;
      try {
        oldDb = await openRaw(oldName);
        const newStores = new Set(Array.from(newDb.objectStoreNames));
        const shared = Array.from(oldDb.objectStoreNames).filter(name => newStores.has(name));
        for (const storeName of shared) {
          const checkTx = newDb.transaction(storeName, "readonly");
          const checkDone = idbTx(checkTx);
          const existingCount = await idbReq(checkTx.objectStore(storeName).count());
          await checkDone;
          if (existingCount > 0) continue;

          const readTx = oldDb.transaction(storeName, "readonly");
          const readDone = idbTx(readTx);
          const oldStore = readTx.objectStore(storeName);
          const inlineKey = oldStore.keyPath != null;
          const [keys, vals] = await Promise.all([
            inlineKey ? Promise.resolve(null) : idbReq(oldStore.getAllKeys()),
            idbReq(oldStore.getAll())
          ]);
          await readDone;
          if (!vals.length) continue;

          const writeTx = newDb.transaction(storeName, "readwrite");
          const writeDone = idbTx(writeTx);
          const newStore = writeTx.objectStore(storeName);
          for (let i = 0; i < vals.length; i++) {
            if (inlineKey) newStore.put(vals[i]);
            else newStore.put(vals[i], keys[i]);
          }
          const countReq = newStore.count();
          const [verifiedCount] = await Promise.all([idbReq(countReq), writeDone]);
          if (verifiedCount < vals.length) {
            throw Error("IndexedDB migration verification failed for " + newName + "." + storeName);
          }
        }
        try { ls?.setItem(markKey, "1"); } catch {}
      } finally {
        try { oldDb?.close(); } catch {}
      }
      return newDb;
    } catch (err) {
      try { newDb?.close(); } catch {}
      throw err;
    }
  }

  function env(waffleName, atriumName) {
    if (waffleName && G[waffleName] !== undefined) return G[waffleName];
    const penv = G.process?.env;
    if (waffleName && penv?.[waffleName] !== undefined) return penv[waffleName];
    if (atriumName && G[atriumName] !== undefined) return G[atriumName];
    if (atriumName && penv?.[atriumName] !== undefined) return penv[atriumName];
    return undefined;
  }

  run();
  return Object.freeze({run, migrateWebStorage, migrateKey, migrateIDB, toWaffleKey, env});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleStorageMigrate;
