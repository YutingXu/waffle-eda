"use strict";
// Private per-project / per-draft persistent thread storage for the Agent view (WaffleAgentStore).
// Uses local IndexedDB (`waffle-agent-sessions-v1`) with an automatic in-memory fallback when
// IndexedDB is unavailable (headless tests / private mode). Never writes to .waffle project files.
globalThis.WaffleAgentStore = (() => {
  const G = globalThis;
  const DB_NAME = "waffle-agent-sessions-v1";
  const DB_VERSION = 1;
  const STORE_NAME = "threads";
  const MAX_THREADS_PER_SCOPE = 32;
  const MAX_TURNS_PER_THREAD = 60;
  const MAX_TEXT = 4096;
  const MAX_QUESTION = 65536; // what is typed is kept whole, also over the limit of a question
  const MAX_ARTIFACTS_PER_TURN = 6;
  const MAX_THREAD_BYTES = 2 * 1024 * 1024;

  let dbPromise = null;
  let seq = 0;
  const memoryStore = new Map();

  function scopeKey(hostOrSpec) {
    if (typeof hostOrSpec === "string") return hostOrSpec || "default";
    const project = typeof hostOrSpec?.project === "function" ? hostOrSpec.project() : hostOrSpec?.project;
    const projectId = String(project?.id || hostOrSpec?.projectId || "untitled");
    const folder = typeof hostOrSpec?.folderProject === "function" ? hostOrSpec.folderProject() : hostOrSpec?.folderProject;
    const projectScope = folder?.path || folder?.name || folder?.rootName || (project?.filePath ? "file:" + project.filePath : "session");
    const working = project ? G.WaffleRevisionRecord.working(project) : null;
    const draftId = String(
      working?.id ||
      working?.letter ||
      (project ? G.WaffleRevisionRecord.workingId(project) : "") ||
      hostOrSpec?.draftId ||
      "base"
    );
    return [projectScope, projectId, draftId].join("\0");
  }

  function cleanStr(v, max = MAX_TEXT) {
    return typeof v === "string" ? v.slice(0, max) : "";
  }

  function cloneJson(v) {
    if (v == null || typeof v !== "object") return v;
    try { return JSON.parse(JSON.stringify(v)); } catch { return null; } // silent: optional-cache
  }

  function serializeArtifact(art) {
    if (!art || typeof art !== "object" || typeof art.html !== "string") return null;
    return {
      id: cleanStr(art.id, 64),
      title: cleanStr(art.title, 120) || "Interactive visual",
      summary: cleanStr(art.summary, 240),
      kind: cleanStr(art.kind, 40) || "html",
      placement: art.placement === "pane" ? "pane" : "inline",
      height: Number.isFinite(art.height) ? art.height : null,
      html: art.html.slice(0, 262144)
    };
  }

  function serializeTurn(turn) {
    if (!turn || typeof turn !== "object") return null;
    const status = turn.status === "working" ? "failed" : (turn.status || "answered");
    const code = turn.status === "working" ? "cancelled" : (turn.code || null);
    const out = {
      prompt: cleanStr(turn.prompt, MAX_QUESTION),
      provider: cleanStr(turn.provider, 120),
      providerLabel: cleanStr(turn.providerLabel, 120),
      kind: turn.kind === "local" ? "local" : "butter",
      status,
      ...(code ? {code} : {}),
      context: cleanStr(turn.context, 320),
      ...(turn.partial ? {partial: cleanStr(turn.partial, 320)} : {}),
      ...(turn.errorDetail ? {errorDetail: cleanStr(turn.errorDetail, 500)} : {}),
      ...(turn.loginCmd ? {loginCmd: cleanStr(turn.loginCmd, 160)} : {}),
      reads: Array.isArray(turn.reads) ? turn.reads.slice(0, 40).map(r => ({
        tool: cleanStr(r?.tool, 80),
        state: cleanStr(r?.state, 24) || "done",
        summary: cleanStr(r?.summary, 120),
        rows: Number.isFinite(r?.rows) ? r.rows : undefined,
        ...(r?.did ? {did: cleanStr(r.did, 160)} : {}),
        ...(r?.args ? {args: cleanStr(r.args, 1024)} : {}),
        detail: cleanStr(r?.detail, 1024)
      })) : [],
      artifacts: Array.isArray(turn.artifacts)
        ? turn.artifacts.slice(0, MAX_ARTIFACTS_PER_TURN).map(serializeArtifact).filter(Boolean)
        : []
    };
    if (turn.result && typeof turn.result === "object") {
      // Ephemeral in-memory revision counters reset on reopen, so persisted proposals are never pending.
      const keepProposal = turn.proposal && turn.proposal !== "pending";
      out.result = {
        status: turn.result.status || "answered",
        text: cleanStr(turn.result.text, MAX_TEXT),
        citations: Array.isArray(turn.result.citations) ? cloneJson(turn.result.citations.slice(0, 16)) || [] : [],
        ...(turn.result.citationsOmitted ? {citationsOmitted: turn.result.citationsOmitted} : {}),
        ...(turn.result.suggestionRefused ? {suggestionRefused: cleanStr(turn.result.suggestionRefused, 400)} : {}),
        ...(turn.result.proposal ? {proposal: keepProposal ? cloneJson(turn.result.proposal) : {format: "atrium-ai", version: 2, summary: cleanStr(turn.result.proposal.summary, 240), ops: []}} : {})
      };
    }
    if (turn.proposal) {
      const wasPending = turn.proposal === "pending";
      out.proposal = wasPending ? "stale" : turn.proposal;
      out.proposalBaseRevision = null;
      out.proposalError = wasPending
        ? "Session reloaded — ask again for a fresh suggestion."
        : cleanStr(turn.proposalError, 320) || undefined;
      if (turn.applied != null) out.applied = turn.applied;
      if (turn.enabledOps) out.enabledOps = Array.from(turn.enabledOps);
      if (turn.ghostHidden) out.ghostHidden = true;
    }
    return out;
  }

  function hydrateTurn(raw) {
    if (!raw || typeof raw !== "object") return null;
    const t = cloneJson(raw);
    if (!t) return null;
    if (Array.isArray(t.enabledOps)) t.enabledOps = new Set(t.enabledOps);
    if (!Array.isArray(t.reads)) t.reads = [];
    if (!Array.isArray(t.artifacts)) t.artifacts = [];
    if (t.proposal === "pending") {
      t.proposal = "stale";
      t.proposalBaseRevision = null;
      t.proposalError = "Session reloaded — ask again for a fresh suggestion.";
    }
    return t;
  }

  function enforceThreadBudget(record) {
    let encoded = JSON.stringify(record);
    if (encoded.length <= MAX_THREAD_BYTES) return record;
    // Evict oldest artifact HTML payloads first, then oldest turns, keeping recent context intact.
    for (const turn of record.turns) {
      if (encoded.length <= MAX_THREAD_BYTES) break;
      if (turn.artifacts?.length) {
        turn.artifacts = [];
        encoded = JSON.stringify(record);
      }
    }
    while (encoded.length > MAX_THREAD_BYTES && record.turns.length > 1) {
      record.turns.shift();
      encoded = JSON.stringify(record);
    }
    return record;
  }

  function deriveTitle(turns, fallback = "New thread") {
    const first = Array.isArray(turns) ? turns.find(t => t?.prompt)?.prompt : "";
    if (!first) return fallback;
    const oneLine = first.replace(/\s+/g, " ").trim();
    return oneLine.length > 48 ? oneLine.slice(0, 47) + "…" : oneLine;
  }

  function createThreadRecord(scope, opts = {}) {
    const now = Date.now();
    return {
      id: "thr-" + (++seq) + "-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 6),
      scopeKey: scopeKey(scope),
      title: cleanStr(opts.title, 80) || "New thread",
      createdAt: now,
      updatedAt: now,
      draftText: cleanStr(opts.draftText, MAX_QUESTION),
      trustMode: opts.trustMode === "read" || opts.trustMode === "write" ? opts.trustMode : "review",
      turns: []
    };
  }

  function openDb() {
    if (typeof G.indexedDB === "undefined" || !G.indexedDB?.open) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(resolve => {
      try {
        const req = G.indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, {keyPath: "id"});
            store.createIndex("scopeKey", "scopeKey", {unique: false});
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => { dbPromise = null; resolve(null); };
      } catch {
        // silent: optional-cache
        dbPromise = null;
        resolve(null);
      }
    });
    return dbPromise;
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || Error("IndexedDB transaction failed."));
      tx.onabort = () => reject(tx.error || Error("IndexedDB transaction aborted."));
    });
  }

  function reqPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || Error("IndexedDB request failed."));
    });
  }

  async function rawScopeRows(key) {
    const db = await openDb();
    if (db) {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const idx = tx.objectStore(STORE_NAME).index("scopeKey");
        return (await reqPromise(idx.getAll(key))) || [];
      } catch {
        // silent: optional-cache
      }
    }
    return [...memoryStore.values()].filter(r => r.scopeKey === key);
  }

  // The threads of a project that stays open behind another one, as they stand: what waits and what was applied there still
  // holds. The database keeps them for the next start, when no revision and no Undo step is what it was.
  const parked = new Map();
  /** owner(): its session while the same project and draft is open (WaffleProjectSession.holdDraft). */
  function park(key, threads, owner) {
    for (const [other, p] of parked) if (!p.owner()) parked.delete(other);
    parked.set(key, {threads, owner});
  }

  /** The threads of a scope, the newest first. session: the project session that is in front. */
  async function listThreads(scope, session) {
    const key = scopeKey(scope), live = parked.get(key);
    if (live && live.owner()?.id === session) return live.threads;
    const rows = await rawScopeRows(key);
    return rows
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map(r => ({...r, turns: (r.turns || []).map(hydrateTurn).filter(Boolean)}));
  }

  async function saveThread(thread, {checkRetention = false} = {}) {
    if (!thread || !thread.id) return null;
    const isNew = !memoryStore.has(String(thread.id));
    const serializedTurns = (thread.turns || [])
      .slice(-MAX_TURNS_PER_THREAD)
      .map(serializeTurn)
      .filter(Boolean);
    const record = enforceThreadBudget({
      id: String(thread.id),
      scopeKey: scopeKey(thread.scopeKey),
      title: deriveTitle(serializedTurns, cleanStr(thread.title, 80) || "New thread"),
      createdAt: Number.isFinite(thread.createdAt) ? thread.createdAt : Date.now(),
      updatedAt: Date.now(),
      draftText: cleanStr(thread.draftText, MAX_QUESTION),
      trustMode: thread.trustMode === "read" || thread.trustMode === "write" ? thread.trustMode : "review",
      turns: serializedTurns
    });
    memoryStore.set(record.id, cloneJson(record));
    const db = await openDb();
    let persistError = null;
    if (db) {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(record);
        await txDone(tx);
      } catch (err) {
        // silent: optional-cache
        persistError = err?.message || "Unable to save agent thread to local storage.";
      }
    }
    if (isNew || checkRetention) await enforceRetention(record.scopeKey);
    return persistError ? {...record, persistError} : record;
  }

  async function deleteThread(id) {
    if (!id) return false;
    memoryStore.delete(String(id));
    const db = await openDb();
    if (db) {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(String(id));
        await txDone(tx);
      } catch { /* silent: optional-cache */ }
    }
    return true;
  }

  async function enforceRetention(scope) {
    const key = scopeKey(scope);
    const rows = (await rawScopeRows(key)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (rows.length <= MAX_THREADS_PER_SCOPE) return;
    for (const stale of rows.slice(MAX_THREADS_PER_SCOPE)) {
      await deleteThread(stale.id);
    }
  }

  function clearMemory() { memoryStore.clear(); }

  return Object.freeze({
    DB_NAME, MAX_THREADS_PER_SCOPE, MAX_TURNS_PER_THREAD, MAX_THREAD_BYTES,
    scopeKey, createThreadRecord, serializeTurn, hydrateTurn, deriveTitle,
    listThreads, park, saveThread, deleteThread, clearMemory
  });
})();
