"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// WaffleCollabLock: document locking and presence for shared folders (SMB/NFS, Dropbox,
// OneDrive, iCloud) and Git teams (docs/collaboration.md). Lazy; the
// editor prefetches it when idle. Nothing here talks to a network: the only shared medium is
// the folder the project lives in.
//
// Lock sidecars. Beside "<name>.waffle" the native host keeps small JSON files
// "<name>.waffle.<key>.waffle-lock" (the only extra files it may write; ProjectWrites.swift,
// waffle.py, CollabLocks.cs). The host fills in its own machine id (random, generated once per
// machine), session id, process id and the write time; the page adds the display name from
// Preferences (never the OS account), the document and what it is doing.
//
//   d-<document id>   an edit lock, created with an atomic exclusive create and rewritten by its
//                     owner on a heartbeat. Stale when its heartbeat has not changed for STALE ms
//                     (seen from this machine, so clock skew between machines does not matter).
//                     The Windows and Linux hosts drop one of this machine whose Waffle has ended.
//   s-<session>       presence: which documents this window shows and the edit requests it makes.
//
// The adopted folder authorizes cooperative locks for its document IDs. The folder session
// watches and saves each owner independently, including external changes and conflict review.
//
//   WaffleCollabLock.create(env)            -> manager (DOM-free; tests drive it with a fake host)
//   WaffleCollabLock.merge(base, mine, theirs) -> {project, conflicts, theirs: [regions taken]}
//   WaffleCollabLock.parse(key, text, now)  -> record | null (lock text is untrusted)
//   WaffleCollabLock.docKey(id), .attach()  -> the app wiring (save, reload, document switches)
globalThis.WaffleCollabLock = (() => {
  const G = globalThis;
  const HEARTBEAT = 10000, STALE = 45000, FAR = 10 * 60000, POLL = 3000, ASK_TTL = 90000, IDLE_RELEASE = 120000;
  const KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
  const PREF_NAME = "collab.displayName", PREF_ON = "collab.locking";
  const canon = v => {
    if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "undefined";
    if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
    return "{" + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
  };
  const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  // A short stable hash for ids that are not key-safe.
  function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return (h >>> 0).toString(36); }
  const docKey = id => { const s = String(id); return /^[A-Za-z0-9_-]{1,60}$/.test(s) ? "d-" + s : "d-h" + hash(s) + "-" + s.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40); };
  const sessionKey = s => "s-" + String(s).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60);
  // Display text from another machine: plain, short, no control or bidi-override characters.
  const text = (v, n = 64) => typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, "").trim().slice(0, n) : "";
  const num = v => typeof v === "number" && Number.isFinite(v) ? v : 0;
  const sameStamp = (a, b) => !!a && !!b && a.size === b.size && a.modified === b.modified && (a.inode || 0) === (b.inode || 0);

  // A host-wrapped lock file: {"atrium-lock":1, machine, session, pid, written, data:{…}}.
  function parse(key, raw) {
    if (typeof key !== "string" || !KEY.test(key) || typeof raw !== "string" || raw.length > 16384) return null;
    let o; try { o = JSON.parse(raw); } catch { return null; }
    if (!isObj(o) || o["atrium-lock"] !== 1 || !isObj(o.data)) return null;
    const d = o.data, kind = key.startsWith("d-") ? "edit" : key.startsWith("s-") ? "presence" : null;
    if (!kind) return null;
    const rec = {key, kind, machine: text(o.machine, 80), session: text(o.session, 80), pid: num(o.pid), written: num(o.written),
      name: text(d.name) || "Someone", doc: text(d.doc, 128), docName: text(d.docName, 120), started: num(d.started), activity: text(d.activity, 80),
      viewing: Array.isArray(d.viewing) ? d.viewing.slice(0, 64).map(v => text(v, 128)).filter(Boolean) : [],
      asks: Array.isArray(d.asks) ? d.asks.slice(0, 16).filter(isObj).map(a => ({doc: text(a.doc, 128), at: num(a.at)})).filter(a => a.doc) : [],
      grant: isObj(d.grant) ? {doc: text(d.grant.doc, 128), to: text(d.grant.to, 80), at: num(d.grant.at)} : null};
    if (kind === "edit" && (!rec.doc || docKey(rec.doc) !== key)) return null;
    return rec;
  }

  // ------------------------------------------------------------------ three-way region merge
  function pick(b, m, t) {
    const cm = canon(m), ct = canon(t);
    if (cm === ct) return {v: m};
    const cb = canon(b);
    if (cb === cm) return {v: t, theirs: true};
    if (cb === ct) return {v: m};
    return {conflict: true};
  }
  function keyed(base = [], mine = [], theirs = [], region, conflicts, taken, label, owners = null) {
    const B = new Map(base.map(o => [o.id, o])), M = new Map(mine.map(o => [o.id, o])), T = new Map(theirs.map(o => [o.id, o]));
    const result = new Map();
    for (const id of new Set([...B.keys(), ...M.keys(), ...T.keys()])) {
      // A document's lock decides it: the holder's version wins (derived data, such as live
      // pours recomputed in a read-only window, never makes a conflict).
      const own = owners?.(id);
      const r = own === "mine" ? {v: M.get(id)} : own === "theirs" ? {v: T.get(id), theirs: canon(T.get(id)) !== canon(M.get(id))} : pick(B.get(id), M.get(id), T.get(id));
      if (r.conflict) { conflicts.push({region, id, name: label(M.get(id) || T.get(id) || B.get(id))}); if (M.has(id)) result.set(id, M.get(id)); continue; }
      if (r.theirs) taken.push({region, id, name: label(T.get(id) || B.get(id))});
      if (r.v !== undefined) result.set(id, r.v);
    }
    // Their order, then this side's new objects after their predecessor in this side's order.
    // An intrusive linked list keyed by id inserts each new item in O(1) after its nearest placed predecessor.
    let head = null, tail = null;
    const nodeById = new Map();
    for (const o of theirs) {
      if (!result.has(o.id)) continue;
      const node = {v: result.get(o.id), next: null};
      if (tail) tail.next = node; else head = node;
      tail = node;
      if (!nodeById.has(o.id)) nodeById.set(o.id, node);
    }
    let lastPlaced = null;
    for (const o of mine) {
      const existing = nodeById.get(o.id);
      if (existing) { lastPlaced = existing; continue; }
      if (!result.has(o.id)) continue;
      const node = {v: result.get(o.id), next: null};
      if (lastPlaced) { node.next = lastPlaced.next; lastPlaced.next = node; }
      else { node.next = head; head = node; }
      nodeById.set(o.id, node);
      lastPlaced = node;
    }
    const out = [];
    for (let cur = head; cur; cur = cur.next) out.push(cur.v);
    return out;
  }
  // o.owner(docId) -> "mine" (this window holds its lock), "theirs" (someone else does) or null.
  function merge(base, mine, theirs, o = {}) {
    const conflicts = [], taken = [], out = {};
    for (const k of new Set([...Object.keys(base || {}), ...Object.keys(mine), ...Object.keys(theirs)])) {
      if (k === "documents" || k === "library" || k === "review") continue;
      const r = pick(base?.[k], mine[k], theirs[k]);
      if (r.conflict) { conflicts.push({region: "project", id: k, name: k}); out[k] = mine[k]; }
      else { if (r.theirs) taken.push({region: "project", id: k, name: k}); if (r.v !== undefined) out[k] = r.v; }
    }
    out.library = keyed(base?.library, mine.library, theirs.library, "library", conflicts, taken, d => d?.name || "Library part");
    out.documents = keyed(base?.documents, mine.documents, theirs.documents, "document", conflicts, taken, d => d?.name || "Document", o.owner);
    // Review comments: records by id (review-comments.js keeps them as a keyed map).
    const rb = base?.review, rm = mine.review, rt = theirs.review;
    if (rm !== undefined || rt !== undefined) {
      const recs = o => isObj(o?.records) ? Object.entries(o.records).map(([id, v]) => ({id, v})) : [];
      if ((rm === undefined || isObj(rm?.records)) && (rt === undefined || isObj(rt?.records))) {
        const list = keyed(recs(rb), recs(rm), recs(rt), "comment", conflicts, taken, () => "Comment");
        const rest = pick({...rb, records: 0}, {...rm, records: 0}, {...rt, records: 0});
        out.review = {...(rest.conflict ? rm : rest.v), records: Object.fromEntries(list.map(x => [x.id, x.v]))};
        if (!list.length && rm === undefined && rt === undefined) delete out.review;
      } else {
        const r = pick(rb, rm, rt);
        if (r.conflict) conflicts.push({region: "project", id: "review", name: "Comments"}); else if (r.v !== undefined) out.review = r.v;
      }
    }
    return {project: out, conflicts, theirs: taken};
  }

  // ------------------------------------------------------------------ lock manager
  // env: {host: {list(), write(key, data, mode), remove(key, force)}, now(), name(), current(),
  //       open(): document ids shown, docName(id), changed(id): unsaved edits in that document}
  function create(env) {
    const now = env.now || (() => Date.now());
    const listeners = new Set();
    let session = null, machine = null, records = [], project = null, timer = 0, lastBeat = 0, stopped = false, busy = null;
    let lastSig = "", changedNow = true;   // the listing changed since the last poll was scheduled
    const seen = new Map();          // key -> {session, written, at, moved}: heartbeat observations on this machine
    const seenAsks = new Map();      // session\0doc\0at -> local observation time
    const corrupt = new Map();       // d-<key> -> {key, modified, observedAt}: unreadable/truncated edit lock files
    const held = new Map();          // doc id -> {started, lastShown, pending, promise}
    const asks = new Map();          // doc id -> time this window asked for it
    const pendingGrants = new Map(); // doc id -> owner record that offered handover while release is in flight
    const liveDocs = new Set();      // document ids held on behalf of an active live co-editing session
    let liveActive = false;
    const lost = new Set();          // documents whose lock someone took over
    const grants = new Map();        // doc id -> {doc, to, at}: hand-overs this window offered
    let refreshGen = 0, appliedGen = 0;
    const emit = why => { for (const f of [...listeners]) try { f(why); } catch (e) { G.console?.error?.(e); } };

    function observe(rec) {
      const s = seen.get(rec.key);
      if (!s || s.session !== rec.session) seen.set(rec.key, {session: rec.session, written: rec.written, at: now(), moved: false});
      else if (s.written !== rec.written) seen.set(rec.key, {session: rec.session, written: rec.written, at: now(), moved: true});
    }
    // Stale: the heartbeat has not moved for STALE ms here, or (if never observed advancing
    // locally) it is very old by the host clock.
    function stale(rec) {
      if (!rec) return false;
      const s = seen.get(rec.key);
      if (s && s.session === rec.session) {
        if (now() - s.at > STALE) return true;
        if (s.moved) return false;
      }
      return !!(listingNow && rec.written && listingNow - rec.written > FAR);
    }
    let listingNow = 0;
    const others = () => records.filter(r => r.session !== session);
    const lockOf = id => records.find(r => r.kind === "edit" && r.key === docKey(id)) || null;
    const corruptLock = id => corrupt.get(docKey(id)) || null;
    const granter = id => others().find(r => r.kind === "presence" && r.grant?.doc === id && r.grant.to === session) || null;
    function owner(id) { const r = lockOf(id); return r && r.session !== session ? r : null; }

    async function refresh() {
      if (stopped) return false;
      const gen = ++refreshGen;
      const r = await env.host.list();
      if (stopped || gen <= appliedGen || !r || !Array.isArray(r.locks)) return false;
      appliedGen = gen;
      session = text(r.session, 80) || session; machine = text(r.machine, 80) || machine; listingNow = num(r.now);
      const prev = project;
      project = isObj(r.project) ? {size: num(r.project.size), modified: num(r.project.modified), inode: num(r.project.inode)} : null;
      const parsed = [], nextCorrupt = new Map();
      for (const l of r.locks) {
        const rec = parse(l?.key, l?.text);
        if (rec) parsed.push(rec);
        else if (typeof l?.key === "string" && KEY.test(l.key) && l.key.startsWith("d-")) {
          nextCorrupt.set(l.key, {key: l.key, modified: num(l?.modified), observedAt: corrupt.get(l.key)?.observedAt ?? now()});
        }
      }
      records = parsed;
      corrupt.clear();
      for (const [k, v] of nextCorrupt) corrupt.set(k, v);
      // Other sessions' records, corrupt edit locks, and the project file's stamp: own heartbeats are not a change.
      const sig = JSON.stringify([others(), [...corrupt.keys()].sort(), project]);
      if (sig !== lastSig) { lastSig = sig; changedNow = true; }
      records.forEach(observe);
      for (const k of [...seen.keys()]) if (!records.some(r => r.key === k)) seen.delete(k);
      const liveAsks = new Set();
      for (const rec of others()) {
        if (rec.kind !== "presence") continue;
        for (const a of rec.asks) {
          const k = rec.session + "\0" + a.doc + "\0" + a.at;
          liveAsks.add(k);
          if (!seenAsks.has(k)) seenAsks.set(k, now());
        }
      }
      for (const k of [...seenAsks.keys()]) if (!liveAsks.has(k)) seenAsks.delete(k);
      // A lock this window held that now names another session was taken over.
      for (const [id, h] of [...held]) {
        if (h.pending) continue;
        const rec = lockOf(id);
        if (rec && rec.session !== session) { held.delete(id); lost.add(id); emit({type: "lost", doc: id, by: rec}); }
        else if (!rec && !stopped) { held.delete(id); emit({type: "lost", doc: id, by: null}); }
      }
      // An ask this window made: wait for the owner's lock to disappear before dropping the ask,
      // so polling between a grant write and the release delete never drops a handover.
      for (const [id, at] of [...asks]) {
        const o = owner(id);
        if (o && o.grant?.doc === id && o.grant.to === session && !stale(o) && now() - at <= ASK_TTL + STALE) {
          pendingGrants.set(id, o);
          continue;
        }
        if (!o && !corruptLock(id)) {
          const by = granter(id) || pendingGrants.get(id) || null;
          asks.delete(id);
          pendingGrants.delete(id);
          emit({type: "granted", doc: id, by});
        } else if (now() - at > ASK_TTL) {
          asks.delete(id);
          pendingGrants.delete(id);
        }
      }
      if (prev && project && !sameStamp(prev, project)) emit({type: "disk", project, prev});
      emit({type: "state"});
      return true;
    }
    // Wait until a listing started after this call has been applied to records.
    async function refreshFresh() {
      if (stopped) return false;
      const target = refreshGen + 1;
      for (;;) {
        const ok = await refresh();
        if (stopped) return false;
        if (appliedGen >= target) return true;
        if (!ok) return false;
      }
    }
    const data = (kind, extra = {}) => ({kind, name: env.name() || "Someone", ...extra});
    function activeGrant(id) {
      const g = grants.get(id);
      if (!g) return null;
      if (now() - g.at >= ASK_TTL) { grants.delete(id); return null; }
      return g;
    }
    function presence() {
      const mine = [...asks].filter(([, at]) => now() - at <= ASK_TTL).map(([doc, at]) => ({doc, at}));
      const viewing = liveDocs.size ? [...new Set([...env.open(), ...liveDocs])].slice(0, 64) : env.open().slice(0, 64);
      let latestGrant = null;
      for (const id of [...grants.keys()]) {
        const g = activeGrant(id);
        if (g && (!latestGrant || g.at >= latestGrant.at)) latestGrant = g;
      }
      return data("presence", {viewing, asks: mine, ...(latestGrant ? {grant: latestGrant} : {})});
    }
    async function writePresence() {
      const key = sessionKey(session || "pending");
      if (!session || stopped) return;
      const r = await env.host.write(key, presence(), "replace");
      if (!stopped && r?.missing) await env.host.write(key, presence(), "create");
    }
    const editData = id => {
      const g = activeGrant(id);
      return data("edit", {doc: id, docName: env.docName(id) || "", started: held.get(id)?.started || now(), ...(g ? {grant: g} : {})});
    };

    // Take the edit lock for a document: "held", "locked" (someone else, fresh), "stale", or "corrupt".
    async function acquire(id, {takeover = false} = {}) {
      if (stopped) return {state: "closed"};
      const before = held.get(id);
      if (before) return {state: before.pending ? "pending" : "held"};
      if (!session) await refresh();
      if (stopped || !session) return {state: "closed"};
      const existing = held.get(id);
      if (existing) return {state: existing.pending ? "pending" : "held"};
      const o = owner(id), c = corruptLock(id);
      if (o && !takeover) return {state: stale(o) ? "stale" : "locked", owner: o};
      if (c && !takeover) return {state: "corrupt", owner: null, corrupt: c};
      const started = now(), entry = {started, lastShown: started, pending: true, promise: null};
      held.set(id, entry);
      const work = (async () => {
        let r;
        try { r = await env.host.write(docKey(id), editData(id), o || c || takeover ? "takeover" : "create"); }
        catch (e) { if (held.get(id) === entry) held.delete(id); throw e; }
        if (stopped || held.get(id) !== entry) {
          if (r?.written) try { await env.host.remove(docKey(id), false); } catch { /* silent: best-effort-cleanup */ }
          return {state: stopped ? "closed" : "free"};
        }
        let fresh;
        try { fresh = await refreshFresh(); }
        catch (e) {
          if (held.get(id) === entry) {
            held.delete(id);
            if (r?.written) try { await env.host.remove(docKey(id), false); } catch { /* silent: best-effort-cleanup */ }
          }
          throw e;
        }
        if (stopped || !fresh) {
          if (held.get(id) === entry) {
            held.delete(id);
            if (r?.written) try { await env.host.remove(docKey(id), false); } catch { /* silent: best-effort-cleanup */ }
          }
          return {state: stopped ? "closed" : "free", owner: null};
        }
        const mine = lockOf(id);
        if (mine && mine.session === session) {
          if (held.get(id) !== entry) return {state: "free", owner: null};
          const t = now();
          entry.started = mine.started || entry.started || t;
          entry.lastShown = t;
          entry.pending = false;
          lost.delete(id); asks.delete(id); pendingGrants.delete(id); corrupt.delete(docKey(id));
          emit({type: "state"});
          return {state: "held"};
        }
        if (held.get(id) === entry) held.delete(id);
        const now2 = owner(id);
        if (now2) {
          if (!r?.written && now2.grant?.doc === id && now2.grant.to === session) {
            asks.set(id, now());
            pendingGrants.set(id, now2);
          }
          return {state: stale(now2) ? "stale" : "locked", owner: now2};
        }
        const c2 = corruptLock(id);
        if (c2) return {state: "corrupt", owner: null, corrupt: c2};
        return {state: "free", owner: null};
      })().finally(() => { entry.promise = null; });
      if (held.get(id) === entry) entry.promise = work;
      return work;
    }
    async function release(id) {
      if (stopped || !held.has(id)) return false;
      held.delete(id);
      grants.delete(id);
      await env.host.remove(docKey(id), false);
      if (!stopped) await refresh();
      return true;
    }
    async function ask(id) { if (stopped) return; asks.set(id, now()); await writePresence(); if (!stopped) emit({type: "state"}); }
    // Hand a document to the session that asked: the grant is published, then the lock released.
    async function handOver(id, to) {
      if (stopped || !held.has(id) || held.get(id).pending) return false;
      const entry = {doc: id, to, at: now()};
      grants.set(id, entry);
      try {
        const r = await env.host.write(docKey(id), editData(id), "replace");
        if (stopped) {
          if (grants.get(id) === entry) grants.delete(id);
          return false;
        }
        if (r && !r.written) {
          if (grants.get(id) === entry) grants.delete(id);
          held.delete(id); lost.add(id);
          await refresh();
          if (!stopped) emit({type: "lost", doc: id, by: owner(id)});
          return false;
        }
        await writePresence();
        if (stopped) {
          if (grants.get(id) === entry) grants.delete(id);
          return false;
        }
      } catch (e) {
        if (grants.get(id) === entry) grants.delete(id);
        throw e;
      }
      return release(id);
    }
    // Hold folder locks on behalf of an active live co-editing session without stealing other
    // folder collaborators' locks, and keep them from idle-releasing while guests edit them.
    async function coordinateLive(docIds) {
      if (docIds == null || docIds === false) {
        liveActive = false;
        liveDocs.clear();
        return {held: [], blocked: []};
      }
      liveActive = true;
      liveDocs.clear();
      for (const id of docIds) if (typeof id === "string" && id) liveDocs.add(id);
      if (stopped || !liveDocs.size) return {held: [], blocked: []};
      if (!session) await refresh();
      if (stopped || !session) return {held: [], blocked: []};
      const acquired = [], refused = [];
      for (const id of [...liveDocs]) {
        if (stopped || !liveActive || !liveDocs.has(id)) continue;
        const cur = held.get(id);
        if (cur && !cur.pending) {
          cur.lastShown = now();
          acquired.push(id);
          continue;
        }
        let res;
        if (cur?.pending && cur.promise) res = await cur.promise;
        else {
          res = await acquire(id);
          if (res.state === "pending" && held.get(id)?.promise) res = await held.get(id).promise;
        }
        if (stopped || !liveActive || !liveDocs.has(id)) break;
        if (res.state === "held") {
          const h = held.get(id);
          if (h) h.lastShown = now();
          acquired.push(id);
        } else if (res.state === "locked" || res.state === "stale" || res.state === "corrupt") {
          refused.push({id, state: res.state, owner: res.owner || null, corrupt: res.corrupt || null});
        }
      }
      return {held: acquired, blocked: refused};
    }
    // Heartbeat: rewrite held locks and presence; release idle, unchanged documents.
    async function beat() {
      if (stopped) return;
      lastBeat = now();
      const active = new Set([...env.open(), ...liveDocs]);
      for (const [id, h] of [...held]) {
        if (stopped) return;
        if (h.pending) continue;
        if (active.has(id)) h.lastShown = now();
        else if (now() - h.lastShown > IDLE_RELEASE && !env.changed(id)) { await release(id); continue; }
        const r = await env.host.write(docKey(id), editData(id), "replace");
        if (stopped || held.get(id) !== h) continue;
        if (r && !r.written) { held.delete(id); lost.add(id); emit({type: "lost", doc: id, by: owner(id)}); }
      }
      await writePresence();
    }
    // One poll: list the sidecars, and every HEARTBEAT write ours.
    function tick() {
      if (busy) return busy;
      busy = (async () => {
        try { if (await refresh() && now() - lastBeat >= HEARTBEAT) await beat(); }
        catch (e) { emit({type: "error", error: e}); }
        finally { busy = null; }
      })();
      return busy;
    }
    // Polling: every POLL ms while someone else is here or something just
    // changed; with nothing changing and nobody else, the wait doubles up to HEARTBEAT (each tick
    // also writes the heartbeat on time). The same longest wait while the window is hidden or
    // Efficiency mode is on. wake() (the window shown again, a host file event) polls at once.
    let wait = POLL;
    function next() {
      if (stopped || env.schedule === false || typeof G.setTimeout !== "function") return;
      if (timer) G.clearTimeout(timer);
      const quiet = !others().length && !asks.size && !corrupt.size && !changedNow;
      wait = !quiet ? POLL : Math.min(HEARTBEAT, wait * 2);
      let idle = false;
      try { idle = !!G.WafflePower?.idle?.(); } catch { idle = false; }
      const due = Math.max(250, Math.min(idle ? HEARTBEAT : wait, lastBeat + HEARTBEAT - now()));
      changedNow = false;
      timer = G.setTimeout(() => { timer = 0; Promise.resolve(tick()).then(next, next); }, due);
    }
    function wake() { if (stopped || env.schedule === false) return; if (timer) G.clearTimeout(timer); timer = 0; Promise.resolve(tick()).then(next, next); }
    function start() { stopped = false; const t = tick(); if (!timer && env.schedule !== false) Promise.resolve(t).then(next, next); return t; }
    async function stop() {
      stopped = true; if (timer) G.clearTimeout(timer); timer = 0;
      liveActive = false; liveDocs.clear(); pendingGrants.clear(); grants.clear(); asks.clear();
      const inFlight = [...held.values()].map(h => h.promise).filter(Boolean);
      const ids = [...held.keys()];
      held.clear();
      if (busy) try { await busy; } catch { /* silent: best-effort-cleanup */ }
      if (inFlight.length) await Promise.allSettled(inFlight);
      for (const id of ids) { try { await env.host.remove(docKey(id), false); } catch { /* silent: best-effort-cleanup */ } }
      if (session) try { await env.host.remove(sessionKey(session), false); } catch { /* silent: best-effort-cleanup */ }
    }
    // Who else is here, per document: the editor (lock owner) and the viewers (presence).
    function docState(id) {
      const o = owner(id), c = corruptLock(id), isHeld = held.has(id) && !held.get(id).pending;
      const viewers = others().filter(r => r.kind === "presence" && r.viewing.includes(id) && !stale(r));
      const askFresh = (r, a) => {
        const t = seenAsks.get(r.session + "\0" + a.doc + "\0" + a.at);
        return t !== undefined && now() - t <= ASK_TTL;
      };
      const askers = isHeld ? others().filter(r => r.kind === "presence" && !stale(r) && r.asks.some(a => a.doc === id && askFresh(r, a))) : [];
      return {held: isHeld, owner: o, stale: !!o && stale(o), corrupt: !!c, viewers, askers, asked: asks.has(id), lost: lost.has(id)};
    }
    // Edits to a document someone else holds a lock on (even if stale) or with a corrupt lock
    // remain refused until this window explicitly acquires it via Take Over or it disappears.
    const blocked = id => (!!owner(id) || !!corruptLock(id)) && (!held.has(id) || held.get(id).pending);
    const people = () => {
      const by = new Map();
      for (const r of others()) { if (stale(r)) continue; const p = by.get(r.session) || {session: r.session, name: r.name, machine: r.machine, editing: [], viewing: []}; if (r.kind === "edit") p.editing.push(r.doc); else { p.name = r.name; p.viewing = r.viewing; } by.set(r.session, p); }
      return [...by.values()];
    };
    return {refresh, refreshFresh, tick, wake, start, stop, acquire, release, ask, handOver, beat, coordinateLive, docState, blocked, owner, people, stale,
      on(f) { listeners.add(f); return () => listeners.delete(f); },
      held: () => [...held.keys()],
      session: () => session, machine: () => machine, project: () => project, records: () => records};
  }

  // ------------------------------------------------------------------ app wiring
  let nav = null, binding = null, stopping = Promise.resolve(), ro = null, reverting = false, liveSession = null;
  const pref = (k, d) => { try { return G.WafflePref?.get?.(k, d) ?? d; } catch { return d; } };
  const enabled = () => pref(PREF_ON, true) !== false;
  const host = () => G.WaffleHost;
  const name = () => text(pref(PREF_NAME, "")) || "Someone";
  const isLiveActive = () => liveSession !== null || !!G.WaffleKernelHost.get("collab")?.liveActive?.();
  function folder() {
    const session = nav?.folderProject?.();
    return session?.grant && !session.temporary && session.grant === host()?.folderGitGrant ? session : null;
  }
  function current(entry) {
    return !!entry && entry.host === host() && entry.folder === folder() && entry.generation === entry.host.projectGeneration;
  }
  const manager = () => current(binding) && !binding.folder.readOnly && enabled() ? binding.manager : null;
  const shown = () => [...new Set([nav?.currentId?.(), ...(nav?.panes?.() || []).map(p => p.docId), ...(G.WaffleProjectWindowClient?.detachedTabs?.() || [])].filter(Boolean))];
  const say = (message, kind) => {
    try { G.WaffleNavCommon?.toast?.(message, {kind, ms: 4200}); } catch { /* no DOM */ }
    nav?.info?.(message);
  };
  const extra = new Set();
  const emit = event => { for (const f of [...extra]) try { f(event); } catch (e) { G.console?.error?.(e); } };

  // Refresh a locked owner's rollback snapshot only when the folder installs its saved bytes.
  function roSync() {
    if (isLiveActive()) { ro = null; return; }
    const id = nav?.currentId?.(), doc = nav?.docById?.(id);
    ro = doc && manager()?.blocked(id) ? {id, text: JSON.stringify(doc)} : null;
  }
  function backstop(detail) {
    if (detail?.shown) return;
    if (reverting || isLiveActive()) { if (isLiveActive()) ro = null; return; }
    if (detail?.source === "pours") { roSync(); return; }
    const id = nav?.currentId?.(), doc = nav?.docById?.(id);
    if (!doc || !manager()?.blocked(id)) { ro = null; return; }
    if (!ro || ro.id !== id) { roSync(); return; }
    if (JSON.stringify(doc) === ro.text) return;
    reverting = true;
    try {
      const saved = JSON.parse(ro.text);
      for (const key of Object.keys(doc)) delete doc[key];
      Object.assign(doc, saved);
      nav.derive?.(() => {}, {source:"collaboration-lock", sealHistory: true});
    } finally { reverting = false; }
    guard(id);
  }
  function lockReason(m, id, saving = false) {
    const o = m.owner(id), docName = nav?.docById?.(id)?.name || "this document";
    if (!o) return "The editing lock for " + docName + " is unreadable. Use Repair lock to replace it.";
    const who = o.name || "Someone";
    if (saving) return who + " holds the editing lock for " + docName + ".";
    return who + " is editing " + docName + ". It is read-only here. " + (m.stale(o) ? "Use Take over." : "Use Ask to edit.");
  }
  // Why someone else's lock refuses an edit of this document, which it also says unless opts.silent; "" when none does.
  function guard(id, opts) {
    const m = manager();
    if (!m?.blocked(id)) return "";
    const reason = lockReason(m, id, false);
    if (!opts?.silent) {
      say(reason, "warning");
      emit({type:"blocked", doc:id});
    }
    return reason;
  }
  async function take(id, options, m = manager()) {
    const session = folder();
    if (!m || m !== manager() || !id || session.canEdit?.(id) === false) return null;
    try {
      const result = await m.acquire(id, options);
      if (m !== manager()) return null;
      emit({type:"doc", doc:id, result});
      return result;
    } catch (error) {
      if (m === manager() && error.name !== "AbortError") say("Could not lock the document. " + error.message, "error");
      return null;
    }
  }
  function takeShown() {
    roSync();
    for (const id of shown()) take(id);
  }
  async function coordinateLive(docIds, m = manager()) {
    if (docIds == null || docIds === false) {
      liveSession = null;
      if (m && m === manager()) await m.coordinateLive(null);
      roSync();
      return {held: [], blocked: []};
    }
    const ids = new Set([...docIds].filter(id => typeof id === "string" && id));
    liveSession = ids;
    ro = null;
    const session = folder();
    if (!m || m !== manager() || !session) return {held: [], blocked: []};
    const editable = [...ids].filter(id => session.canEdit?.(id) !== false);
    return m.coordinateLive(editable);
  }
  async function synchronize(id, m = manager()) {
    const session = folder(), ref = session?.getDocumentRef?.(id);
    if (ref?.path && m && m === manager()) await session.synchronize([ref.path]);
  }
  async function beforeSave(session, ids) {
    const m = manager();
    if (!m || session !== folder() || !ids.size) return;
    // An unavailable share can still use the folder transaction's own stale-write checks.
    try { await m.refreshFresh(); } catch (error) { if (error.name === "AbortError") throw error; }
    if (m !== manager()) throw new DOMException("The editing lock changed. Try saving again.", "AbortError");
    for (const id of ids) if (m.blocked(id)) throw Error(lockReason(m, id, true));
  }
  async function enable() {
    const H = host(), session = folder(), generation = H?.projectGeneration;
    if (!session || session.readOnly || !H.collabLocks || !H.collabLockWrite || !H.collabLockRemove || !enabled()) return;
    await stopping;
    if (binding || H !== host() || session !== folder() || generation !== H.projectGeneration || session.readOnly || !enabled()) return;
    const grant = session.grant;
    const m = create({host:{
      list: () => H.collabLocks(grant),
      write: (key, data, mode) => H.collabLockWrite(grant, key, data, mode),
      remove: key => H.collabLockRemove(grant, key)
    }, name, open: shown, docName: id => session.document?.(id)?.name || nav.docById?.(id)?.name || "",
      changed: id => session.modified?.(id) === true});
    const entry = binding = {folder:session, host:H, generation, manager:m};
    const onWorkspace = () => { if (m === manager()) takeShown(); };
    G.addEventListener?.("atrium-window-workspace-status", onWorkspace);
    const offSession = session.on?.((event, detail) => {
      if (session.readOnly) reconcile();
      else if (event === "loaded" && detail?.id === nav.currentId?.()) roSync();
    });
    entry.off = () => {
      offSession?.();
      G.removeEventListener?.("atrium-window-workspace-status", onWorkspace);
    };
    m.on(event => {
      if (m !== manager()) return;
      if (event.type === "state") {
        if (isLiveActive() || !m.blocked(nav.currentId?.())) ro = null;
        else if (!ro) roSync();
      }
      if (event.type !== "disk") emit(event);
    });
    await m.start();
    if (m !== manager()) return;
    if (liveSession) {
      await coordinateLive(liveSession, m);
      if (m !== manager()) return;
    }
    takeShown();
    emit({type:"enabled"});
    G.WaffleLazy?.need?.("WaffleCollabPresence").catch(() => {});
  }
  function disable() {
    const old = binding;
    binding = null; ro = null;
    if (old) {
      old.off?.();
      stopping = old.manager.stop();
      emit({type:"disabled"});
    }
    return stopping;
  }
  function reconcile() {
    if (manager()) return;
    if (binding) disable();
    return enable();
  }
  function attach(h) {
    if (nav) return;
    nav = h;
    G.addEventListener?.("atrium-git-binding", reconcile);
    G.addEventListener?.("pagehide", disable);
    let visible = G.WafflePower?.visible?.() !== false;
    G.WafflePower?.onChange?.(state => { if (state.visible && !visible) manager()?.wake(); visible = state.visible; });
    G.addEventListener?.("waffle-project-folder", () => manager()?.wake());
    G.addEventListener?.("folderChanged", event => { if (event.detail?.grant === folder()?.grant) manager()?.wake(); });
    h.on?.("replace", reconcile);
    h.on?.("document", takeShown);
    h.on?.("panes", takeShown);
    h.onEdit?.(backstop);
    reconcile();
  }
  // The UI (badges, bars, dialogs, live sessions) and the live-session engines load on demand.
  if (G.WaffleLazy?.register) {
    const mods = G.WaffleLazy.modules?.();
    if (!mods?.includes("WaffleCollabPresence")) {
      if (!mods?.includes("WaffleOrderKeys")) G.WaffleLazy.register("WaffleOrderKeys", {scripts: ["shared/encoding-crypto/order-keys.js"]});
      G.WaffleLazy.register("WaffleCollabPresence", {scripts: ["packages/collab-ui/collab-presence.js"], css: ["packages/collab-ui/collab.css"], deps: ["WaffleCollabLock"]});
      G.WaffleLazy.register("WaffleCollabCRDT", {scripts: ["packages/collab-ui/collab-crdt.js"], deps: ["WaffleOrderKeys"]});
      G.WaffleLazy.register("WaffleCollabTransport", {scripts: ["packages/collab-ui/collab-transport.js"]});
      G.WaffleLazy.register("WaffleCollabCursors", {scripts: ["packages/collab-ui/collab-cursors.js"]});
      G.WaffleLazy.register("WaffleCollabObjectMotion", {scripts: ["packages/collab-ui/collab-object-motion.js"]});
    }
  }
  if (G.document) G.WaffleNavCommon?.ready?.(attach);

  // Compose the canonical "collab" kernel service (Spec §1.1 names only). Both collab-lock.js (base
  // slot) and collab-presence.js (live upgrade) share this single builder and delegate dynamically
  // through WaffleCollabLock.
  const preSessionListeners = new Map();
  function composeCollabService(overrides = null) {
    const L = () => G.WaffleCollabLock;
    const base = {
      guardDocument: (id, opts) => L()?.guard?.(id, opts) || "",
      isDocumentBlocked: id => !!L()?.manager?.()?.blocked?.(id),
      beforeSave: (session, ids) => L()?.active?.() ? L().beforeSave(session, ids) : Promise.resolve(),
      lockingActive: () => !!L()?.active?.(),
      guardObjects: () => "",
      objectsBlocked: () => false,
      lockedIds: () => [],
      liveActive: () => false,
      undo: () => false,
      historyAvailability: () => null,
      flush: () => {},
      leave: () => {},
      reviewWarning: () => "",
      onSessionChange: fn => {
        if (typeof fn !== "function") return () => {};
        if (!preSessionListeners.has(fn)) preSessionListeners.set(fn, null);
        return () => {
          const off = preSessionListeners.get(fn);
          preSessionListeners.delete(fn);
          off?.();
        };
      },
      syncPoursExcluded: true
    };
    const merged = overrides && typeof overrides === "object" ? {...base, ...overrides, syncPoursExcluded: true} : base;
    if (overrides && typeof overrides.onSessionChange === "function" && preSessionListeners.size) {
      for (const [fn, off] of [...preSessionListeners]) if (!off) preSessionListeners.set(fn, overrides.onSessionChange(fn));
    }
    return Object.freeze(merged);
  }

  const api = Object.freeze({create, merge, parse, docKey, sessionKey, canon, composeCollabService,
    constants: Object.freeze({HEARTBEAT, STALE, POLL, ASK_TTL, IDLE_RELEASE, FAR}),
    attach, guard, enable, disable, take, coordinateLive, synchronize, beforeSave, folder, manager, active: () => !!manager(), name,
    on(f) { extra.add(f); return () => extra.delete(f); },
    release: id => manager()?.release(id), ask: id => manager()?.ask(id),
    takeOver: (id, m) => take(id, {takeover:true}, m),
    handOver: (id, to) => manager()?.handOver(id, to)});
  G.WaffleCollabLock = api;
  if (!G.WaffleKernelHost.get("collab")) G.WaffleKernelHost.provide("collab", composeCollabService());
  return api;
})();
