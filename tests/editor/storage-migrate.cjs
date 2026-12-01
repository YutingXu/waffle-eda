"use strict";
// WaffleStorageMigrate: copy-verify-switch first-open migration for localStorage, sessionStorage,
// IndexedDB stores, legacy settings bundle keys, and WAFFLE_* / ATRIUM_* env precedence.
// Runs under both Node and JavaScriptCore (scripts/test-jsc.sh storage-migrate).
const assert = require("node:assert/strict");

function makeStorage(seed = {}, opts = {}) {
  const map = new Map(Object.entries(seed));
  return {
    get length() { return map.size; },
    key(i) { return [...map.keys()][i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) {
      if (opts.throwOnSet?.(k, v)) throw Object.assign(Error("QuotaExceededError"), {name: "QuotaExceededError"});
      const stored = opts.corruptOnSet?.(k, v) ?? String(v);
      map.set(k, stored);
    },
    removeItem(k) { map.delete(k); },
    _map: map,
  };
}

// Mock IndexedDB implementation covering both inline keyPath and out-of-line key stores.
function makeMockIndexedDB(initial = {}) {
  const dbs = new Map();
  for (const [name, spec] of Object.entries(initial)) {
    const stores = new Map();
    for (const [sName, sSpec] of Object.entries(spec.stores || {})) {
      stores.set(sName, {
        keyPath: sSpec.keyPath ?? null,
        records: new Map(sSpec.records || []),
      });
    }
    dbs.set(name, {version: spec.version || 1, stores});
  }
  const req = (value) => {
    const r = {result: undefined, error: null, onsuccess: null, onerror: null};
    queueMicrotask(() => { r.result = value; r.onsuccess?.({target: r}); });
    return r;
  };
  const wrapDB = (record) => {
    const api = {
      get version() { return record.version; },
      get objectStoreNames() {
        const names = [...record.stores.keys()];
        return names;
      },
      createObjectStore(name, options = {}) {
        if (!record.stores.has(name)) {
          record.stores.set(name, {keyPath: options.keyPath ?? null, records: new Map()});
        }
        return {name, keyPath: record.stores.get(name).keyPath, createIndex() {}};
      },
      transaction(storeNames) {
        const list = Array.isArray(storeNames) ? storeNames : [storeNames];
        const tx = {
          oncomplete: null, onerror: null, onabort: null,
          objectStore(name) {
            if (!list.includes(name) || !record.stores.has(name)) throw Error("Missing store: " + name);
            const store = record.stores.get(name);
            return {
              keyPath: store.keyPath,
              count() { return req(store.records.size); },
              getAll() { return req([...store.records.values()]); },
              getAllKeys() { return req([...store.records.keys()]); },
              put(val, explicitKey) {
                const key = store.keyPath != null ? val[store.keyPath] : explicitKey;
                store.records.set(key, val);
                return req(key);
              },
            };
          },
        };
        queueMicrotask(() => tx.oncomplete?.({target: tx}));
        return tx;
      },
      close() {},
    };
    return api;
  };
  return {
    _dbs: dbs,
    _opens: [],
    async databases() {
      return [...dbs.entries()].map(([name, rec]) => ({name, version: rec.version}));
    },
    open(name, version) {
      this._opens.push(name);
      const r = {result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null};
      queueMicrotask(() => {
        let rec = dbs.get(name);
        const existed = !!rec;
        if (!rec) {
          rec = {version: version || 1, stores: new Map()};
          dbs.set(name, rec);
        }
        const wrapped = wrapDB(rec);
        r.result = wrapped;
        if (!existed || (version != null && version > rec.version)) {
          rec.version = version || rec.version;
          r.onupgradeneeded?.({target: r}, r);
        }
        r.onsuccess?.({target: r});
      });
      return r;
    },
    deleteDatabase(name) {
      dbs.delete(name);
      return req(undefined);
    },
  };
}

// Install initial seeded storage before loading storage-migrate.js so initial run() executes automatically.
const local = makeStorage({
  "atrium.prefs": JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.units": "mil"}}),
  "atrium.theme": JSON.stringify({"atrium-theme": 1, preset: "light"}),
  "waffle.theme": JSON.stringify({"atrium-theme": 1, preset: "dark"}),
  "atrium-keymap-v1": JSON.stringify({format: "atrium-keys", version: 1, preset: "kicad", bindings: {}}),
  "atrium.eco.autoCluster": "false",
  "custom.keep": "untouched",
});
const session = makeStorage({
  "atrium-split-follow-v1": JSON.stringify({on: true}),
});
Object.defineProperty(globalThis, "localStorage", {value: local, configurable: true, writable: true});
Object.defineProperty(globalThis, "sessionStorage", {value: session, configurable: true, writable: true});

const M = require("../../app/shell/prefs-theme-i18n/storage-migrate.js");

// 1. Auto-run migrated atrium.* and atrium-* without overwriting existing waffle.* or removing legacy keys.
assert.equal(local.getItem("waffle.prefs"), local.getItem("atrium.prefs"));
assert.equal(local.getItem("waffle-keymap-v1"), local.getItem("atrium-keymap-v1"));
assert.equal(local.getItem("waffle.eco.autoCluster"), "false");
assert.equal(local.getItem("waffle.theme"), JSON.stringify({"atrium-theme": 1, preset: "dark"}), "existing waffle.theme is never overwritten");
assert.ok(local._map.has("atrium.prefs") && local._map.has("atrium.theme") && local._map.has("atrium-keymap-v1"), "legacy keys preserved for one release");
assert.equal(local.getItem("waffle.custom.keep"), null);
assert.equal(session.getItem("waffle-split-follow-v1"), JSON.stringify({on: true}));
assert.ok(session._map.has("atrium-split-follow-v1"), "legacy session key preserved");
const receipt = JSON.parse(local.getItem("waffle.storage-migration.v1"));
assert.deepEqual(receipt, {v: 1, migrated: 3, verified: true});

// 2. toWaffleKey helper (including v0.8.3 workspace splitter/hint keys).
assert.equal(M.toWaffleKey("atrium.si.options"), "waffle.si.options");
assert.equal(M.toWaffleKey("atrium-online-drc"), "waffle-online-drc");
for (const [oldK, newK] of [
  ["atrium.rules.treeWidth", "waffle.rules.treeWidth"],
  ["atrium.hint.ecoClusters", "waffle.hint.ecoClusters"],
  ["atrium-km-rail-w", "waffle-km-rail-w"],
  ["atrium-rel-insp-w", "waffle-rel-insp-w"],
  ["atrium-stk-side-w", "waffle-stk-side-w"],
]) {
  assert.equal(M.toWaffleKey(oldK), newK);
}
assert.equal(M.toWaffleKey("waffle.prefs"), "waffle.prefs");

// 3. Verification failure and quota rollback on migrateKey / migrateWebStorage.
{
  const corruptStore = makeStorage(
    {"atrium.fail.v1": "{\"ok\":1}", "atrium.ok.v1": "\"yes\""},
    {corruptOnSet: k => k === "waffle.fail.v1" ? "corrupted" : undefined},
  );
  const res = M.migrateWebStorage(corruptStore, {receiptKey: "waffle.storage-migration.v1"});
  assert.equal(res.verified, false, "failed verification marks batch unverified");
  assert.equal(res.migrated, 1, "uncorrupted key still succeeds");
  assert.equal(corruptStore.getItem("waffle.fail.v1"), null, "corrupt copy rolled back");
  assert.equal(corruptStore.getItem("atrium.fail.v1"), "{\"ok\":1}", "legacy key remains untouched after rollback");
  assert.equal(corruptStore.getItem("waffle.ok.v1"), "\"yes\"");
  assert.equal(corruptStore.getItem("waffle.storage-migration.v1"), null, "no completion receipt when verification failed");

  const quotaStore = makeStorage(
    {"atrium.big.v1": "payload"},
    {throwOnSet: k => k === "waffle.big.v1"},
  );
  assert.equal(M.migrateKey(quotaStore, "atrium.big.v1", "waffle.big.v1"), false);
  assert.equal(quotaStore.getItem("waffle.big.v1"), null);
  assert.equal(quotaStore.getItem("atrium.big.v1"), "payload");
}

// 4. WAFFLE_* / ATRIUM_* env precedence.
{
  const hadW = Object.getOwnPropertyDescriptor(globalThis, "WAFFLE_TEST_FLAG");
  const hadA = Object.getOwnPropertyDescriptor(globalThis, "ATRIUM_TEST_FLAG");
  const hadEnvW = process.env.WAFFLE_TEST_ENV, hadEnvA = process.env.ATRIUM_TEST_ENV;
  try {
    delete globalThis.WAFFLE_TEST_FLAG; delete globalThis.ATRIUM_TEST_FLAG;
    delete process.env.WAFFLE_TEST_ENV; delete process.env.ATRIUM_TEST_ENV;
    assert.equal(M.env("WAFFLE_TEST_FLAG", "ATRIUM_TEST_FLAG"), undefined);
    globalThis.ATRIUM_TEST_FLAG = "legacy";
    assert.equal(M.env("WAFFLE_TEST_FLAG", "ATRIUM_TEST_FLAG"), "legacy");
    globalThis.WAFFLE_TEST_FLAG = "waffle";
    assert.equal(M.env("WAFFLE_TEST_FLAG", "ATRIUM_TEST_FLAG"), "waffle", "globalThis WAFFLE_* wins over ATRIUM_*");

    process.env.ATRIUM_TEST_ENV = "legacy-env";
    assert.equal(M.env("WAFFLE_TEST_ENV", "ATRIUM_TEST_ENV"), "legacy-env");
    process.env.WAFFLE_TEST_ENV = "waffle-env";
    assert.equal(M.env("WAFFLE_TEST_ENV", "ATRIUM_TEST_ENV"), "waffle-env", "process.env WAFFLE_* wins over ATRIUM_*");
  } finally {
    if (hadW) Object.defineProperty(globalThis, "WAFFLE_TEST_FLAG", hadW); else delete globalThis.WAFFLE_TEST_FLAG;
    if (hadA) Object.defineProperty(globalThis, "ATRIUM_TEST_FLAG", hadA); else delete globalThis.ATRIUM_TEST_FLAG;
    if (hadEnvW === undefined) delete process.env.WAFFLE_TEST_ENV; else process.env.WAFFLE_TEST_ENV = hadEnvW;
    if (hadEnvA === undefined) delete process.env.ATRIUM_TEST_ENV; else process.env.ATRIUM_TEST_ENV = hadEnvA;
  }
}

// 5. Prefs bundle legacy storage remapping.
{
  require("../../app/kernel/model/model.js");
  require("../../app/shell/prefs-theme-i18n/theme.js");
  require("../../app/shell/prefs-theme-i18n/prefs.js");
  require("../../app/shell/prefs-theme-i18n/prefs-storage.js");
  const r = WafflePrefs.importSettings(JSON.stringify({
    format: "atrium-settings",
    version: 1,
    prefs: {"general.units": "mm", "pcb.grid": 0.25},
    storage: {"atrium-online-drc": "false", "atrium.eco.autoCluster": "true"},
  }));
  assert.ok(r.applied.includes("preferences"), r.applied.join(", "));
  assert.ok(r.applied.some(a => /^tool settings/.test(a)), r.applied.join(", "));
  assert.equal(local.getItem("waffle-online-drc"), "false");
  assert.equal(local.getItem("waffle.eco.autoCluster"), "true");
}

// 6. IndexedDB migrateIDB (inline keyPath + out-of-line keys + idempotence + legacy preservation).
async function checkIDB() {
  const mockIDB = makeMockIndexedDB({
    "atrium-project-history": {
      version: 1,
      stores: {
        summaries: {keyPath: "id", records: [["p1", {id: "p1", head: "abc"}], ["p2", {id: "p2", head: "def"}]]},
      },
    },
    "atrium-library-sources": {
      version: 1,
      stores: {
        index: {keyPath: "id", records: [["s1", {id: "s1", name: "Folder"}]]},
        handles: {keyPath: null, records: [["h1", {kind: "dir"}], ["h2", {kind: "zip"}]]},
      },
    },
    "atrium-group-libraries": {
      version: 2,
      stores: {
        records: {keyPath: "id", records: [["g1", {id: "g1", title: "Team"}]]},
      },
    },
    "waffle-group-libraries": {
      version: 2,
      stores: {
        records: {keyPath: "id", records: [["g-existing", {id: "g-existing", title: "Keep"}]]},
      },
    },
  });
  Object.defineProperty(globalThis, "indexedDB", {value: mockIDB, configurable: true, writable: true});

  const histDb = await M.migrateIDB("atrium-project-history", "waffle-project-history", 1, e => {
    const db = e.target.result;
    if (!db.objectStoreNames.includes("summaries")) db.createObjectStore("summaries", {keyPath: "id"});
  });
  assert.equal(local.getItem("waffle.idb-migrated.waffle-project-history"), "1");
  const copiedHist = mockIDB._dbs.get("waffle-project-history").stores.get("summaries").records;
  assert.deepEqual([...copiedHist.keys()], ["p1", "p2"]);
  assert.equal(mockIDB._dbs.get("atrium-project-history").stores.get("summaries").records.size, 2, "legacy IDB kept");
  histDb.close();

  // Second call hits the migration marker and does not re-open atrium-project-history.
  mockIDB._opens.length = 0;
  const histAgain = await M.migrateIDB("atrium-project-history", "waffle-project-history", 1, () => {});
  assert.deepEqual(mockIDB._opens, ["waffle-project-history"]);
  histAgain.close();

  // Out-of-line key store migration preserves explicit keys cleanly.
  const libDb = await M.migrateIDB("atrium-library-sources", "waffle-library-sources", 1, e => {
    const db = e.target.result;
    for (const s of ["index", "handles", "archives"]) {
      if (!db.objectStoreNames.includes(s)) db.createObjectStore(s, s === "index" ? {keyPath: "id"} : undefined);
    }
  });
  const libRec = mockIDB._dbs.get("waffle-library-sources").stores;
  assert.deepEqual([...libRec.get("index").records.keys()], ["s1"]);
  assert.deepEqual([...libRec.get("handles").records.entries()], [["h1", {kind: "dir"}], ["h2", {kind: "zip"}]]);
  libDb.close();

  // Non-empty destination store is never clobbered by old records.
  const grpDb = await M.migrateIDB("atrium-group-libraries", "waffle-group-libraries", 2, () => {});
  const grpRecords = mockIDB._dbs.get("waffle-group-libraries").stores.get("records").records;
  assert.deepEqual([...grpRecords.keys()], ["g-existing"]);
  grpDb.close();

  // Missing legacy DB completes cleanly and marks migration done.
  const extDb = await M.migrateIDB("atrium-extensions", "waffle-extensions", 1, e => {
    const db = e.target.result;
    if (!db.objectStoreNames.includes("packages")) db.createObjectStore("packages", {keyPath: "id"});
  });
  assert.equal(local.getItem("waffle.idb-migrated.waffle-extensions"), "1");
  extDb.close();
}

globalThis.__testDone = checkIDB().then(() => {
  console.log("SHIM-OK storage-migrate");
}).catch(err => {
  console.error(err);
  if (typeof process !== "undefined") process.exitCode = 1;
});
