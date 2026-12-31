"use strict";
// Private persistent thread storage of each project for the Agent view (WaffleAgentStore).
// Uses local IndexedDB (`waffle-agent-sessions-v1`) with an automatic in-memory fallback when
// IndexedDB is unavailable (headless tests / private mode). Never writes to .waffle project files.
globalThis.WaffleAgentStore = (() => {
  const G = globalThis;
  const RELOADED = "Session reloaded — ask again for a fresh suggestion.";
  const DB_NAME = "waffle-agent-sessions-v1";
  const DB_VERSION = 1;
  const STORE_NAME = "threads";
  const MAX_THREADS_PER_SCOPE = 32;
  const MAX_TURNS_PER_THREAD = 60;
  const MAX_TEXT = 4096;
  const MAX_QUESTION = 65536; // what is typed is kept whole, also over the limit of a question
  const MAX_THREAD_BYTES = 2 * 1024 * 1024;

  let dbPromise = null;
  let seq = 0;
  const memoryStore = new Map();

  /** Where the threads of a project are filed: under its own ID, so all its revisions share them, and its first save keeps them. */
  function scopeKey(hostOrId) {
    if (typeof hostOrId === "string") return hostOrId;
    const {project} = hostOrId ?? {};
    return String((typeof project === "function" ? hostOrId.project() : project)?.id || "untitled");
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
      ...(turn.id && {id: turn.id}),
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
      reads: Array.isArray(turn.reads) ? turn.reads.slice(0, 40).map(r => r?.note ? {note: cleanStr(r.note, 400), state: "done"} : ({
        tool: cleanStr(r?.tool, 80),
        state: cleanStr(r?.state, 24) || "done",
        summary: cleanStr(r?.summary, 120),
        rows: Number.isFinite(r?.rows) ? r.rows : undefined,
        ...(r?.did ? {did: cleanStr(r.did, 160)} : {}),
        ...(r?.args ? {args: cleanStr(r.args, 1024)} : {}),
        detail: cleanStr(r?.detail, 1024)
      })) : [],
      artifacts: Array.isArray(turn.artifacts)
        ? turn.artifacts.map(serializeArtifact).filter(Boolean)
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
        ? RELOADED
        : cleanStr(turn.proposalError, 320) || undefined;
      if (turn.applied != null) Object.assign(out, {applied: turn.applied, brought: turn.brought || 0, solved: turn.solved ?? null});
      if (turn.enabledOps) out.enabledOps = Array.from(turn.enabledOps);
      if (turn.ghostHidden) out.ghostHidden = true;
    }
    return out;
  }

  function hydrateTurn(raw, n) {
    if (!raw || typeof raw !== "object") return null;
    const t = cloneJson(raw);
    if (!t) return null;
    t.id ??= "turn-" + n; // kept before turns had one: every copy that reads it gives it the same
    if (Array.isArray(t.enabledOps)) t.enabledOps = new Set(t.enabledOps);
    if (!Array.isArray(t.reads)) t.reads = [];
    if (!Array.isArray(t.artifacts)) t.artifacts = [];
    if (t.proposal === "pending") {
      t.proposal = "stale";
      t.proposalBaseRevision = null;
      t.proposalError = RELOADED;
    }
    kept.set(t, mark(JSON.stringify(serializeTurn(t))));
    return t;
  }

  // Two copies of a project that are open, here or in another window, have one thread, and each saves what it asked itself.
  // So a save brings what is new or changed since this copy read or kept it, and leaves the rest as it is stored.
  // The draft is one text for both, and the last one typed is stored. `held` of a thread, which its snapshots share, has the draft of
  // this copy as it was last read or stored, the text that was then `stored`, and `theirs`: what the other copy typed and this one typed over.
  const kept = new WeakMap(), mark = text => G.WaffleGeometry.textDigest(text) + "." + text.length; // a turn as this copy last read or kept it
  /** The turns to store: those that are stored, with what this copy changed in them, then its new ones. */
  function merged(stored, turns, texts) {
    if (!stored) return turns.map(turn => JSON.parse(texts.get(turn)));
    const changed = new Map(turns.filter(turn => kept.get(turn) !== mark(texts.get(turn))).map(turn => [turn.id, turn])), take = turn => { changed.delete(turn.id); return JSON.parse(texts.get(turn)); };
    const old = (stored.turns || []).map((t, n) => { const id = t.id ?? "turn-" + n; return changed.has(id) ? take(changed.get(id)) : {...t, id}; });
    return [...old, ...[...changed.values()].filter(turn => !kept.has(turn)).map(take)]; // one that is stored no more made room for newer ones
  }

  /** The draft to store, and theirs. Once a copy has sent or cleared its own, what the other one typed is the draft again, unless it was asked meanwhile. */
  function draftOver(stored, all, {draftText, turns = [], held = {}}) {
    const own = cleanStr(draftText, MAX_QUESTION), was = stored?.draftText || "", theirs = !stored || was === held.stored ? held.theirs || "" : was;
    const [draft, other] = stored && draftText === held.draft ? [was, own] : [own, theirs], asked = t => t.prompt.trim().startsWith(other.trim()) && !turns.some(mine => mine.id === t.id);
    return {theirs, draft: draft || (all.some(asked) ? "" : other)};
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

  const newId = kind => kind + "-" + (++seq) + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
  function createThreadRecord(scope, opts = {}) {
    const now = Date.now();
    return {
      id: newId("thr"),
      scopeKey: scopeKey(scope),
      title: cleanStr(opts.title, 80) || "New thread",
      createdAt: now,
      updatedAt: now,
      draftText: cleanStr(opts.draftText, MAX_QUESTION),
      held: {},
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
  /** owner(): its session while the same project is open (WaffleProjectSession.hold). */
  function park(threads, owner) {
    for (const [id, p] of parked) if (!p.owner()) parked.delete(id);
    const id = owner()?.id;
    if (id != null) parked.set(id, {threads, owner});
  }

  /** The threads of a scope, the newest first. session: the project session that is in front. */
  async function listThreads(scope, session) {
    const key = scopeKey(scope), live = parked.get(session);
    if (live?.owner()) return live.threads;
    const rows = await rawScopeRows(key);
    return rows
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map(r => ({...r, held: {draft: r.draftText, stored: r.draftText}, turns: (r.turns || []).map(hydrateTurn).filter(Boolean)}));
  }

  async function saveThread(thread, {checkRetention = false} = {}) {
    if (!thread || !thread.id) return null;
    const id = String(thread.id), isNew = !memoryStore.has(id), turns = (thread.turns || []).filter(turn => turn && typeof turn === "object");
    for (const turn of turns) turn.id ??= newId("turn");
    const texts = new Map(turns.map(turn => [turn, JSON.stringify(serializeTurn(turn))]));
    let theirs;
    const recordOver = stored => {
      const all = merged(stored, turns, texts).slice(-MAX_TURNS_PER_THREAD), text = draftOver(stored, all, thread);
      theirs = text.theirs;
      return enforceThreadBudget({
        id,
        scopeKey: scopeKey(thread.scopeKey),
        title: deriveTitle(all, cleanStr(thread.title, 80) || "New thread"),
        createdAt: Number.isFinite(thread.createdAt) ? thread.createdAt : Date.now(),
        updatedAt: Date.now(),
        draftText: text.draft,
        trustMode: thread.trustMode === "read" || thread.trustMode === "write" ? thread.trustMode : "review",
        turns: all
      });
    };
    const db = await openDb();
    let persistError = null, record;
    if (db) {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite"), done = txDone(tx), rows = tx.objectStore(STORE_NAME);
        done.catch(() => { /* silent: optional-cache, a failed read below says it first */ });
        record = recordOver(await reqPromise(rows.get(id))); // in one transaction with the writing, so no other window comes between
        rows.put(record);
        await done;
      } catch (err) {
        // silent: optional-cache
        persistError = err?.message || "Unable to save agent thread to local storage.";
      }
    }
    record ??= recordOver(memoryStore.get(id));
    memoryStore.set(id, cloneJson(record));
    if (!persistError) {
      for (const [turn, text] of texts) kept.set(turn, mark(text));
      if (thread.held) Object.assign(thread.held, {draft: thread.draftText, stored: record.draftText, theirs});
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
    scopeKey, createThreadRecord, serializeTurn, hydrateTurn, deriveTitle,
    listThreads, park, saveThread, deleteThread, clearMemory
  });
})();
