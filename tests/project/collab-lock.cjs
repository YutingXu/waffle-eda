"use strict";
// Document locking and presence (app/packages/collab-ui/collab-lock.js) against an in-memory lock folder with the
// host's rules (exclusive create, owner-only replace and remove, explicit take-over), plus the
// three-way region merge a save uses when someone else saved first. Runs under Node and JSC.
const assert = require("node:assert/strict");
require("../../app/kernel/trace/kernel-host.js");
require("../../app/packages/collab-ui/collab-lock.js");
const L = globalThis.WaffleCollabLock, {STALE, HEARTBEAT, ASK_TTL, IDLE_RELEASE} = L.constants;

// ---- a shared folder and one host per window -------------------------------------------------
let clock = 1000000;
const folder = new Map();   // key -> {text, mtime}
function host(machine, session, pid, sidecars = folder) {
  const wrap = data => JSON.stringify({"atrium-lock": 1, machine, session, pid, written: clock, data});
  const ownerOf = key => { try { return JSON.parse(sidecars.get(key).text).session; } catch { return null; } };
  return {
    async list() { return {session, machine, now: clock, project: {size: 10, modified: 1}, locks: [...sidecars].map(([key, f]) => ({key, text: f.text, modified: f.mtime}))}; },
    async write(key, data, mode) {
      assert.ok(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(key), "a key the host accepts: " + key);
      const text = wrap(data);
      if (mode === "create") { if (sidecars.has(key)) return {written: false, exists: true}; sidecars.set(key, {text, mtime: clock}); return {written: true}; }
      if (mode === "replace") { if (!sidecars.has(key)) return {written: false, missing: true}; if (ownerOf(key) !== session) return {written: false, owner: false}; sidecars.set(key, {text, mtime: clock}); return {written: true}; }
      if (mode === "takeover") { sidecars.set(key, {text, mtime: clock}); return {written: true}; }
      throw Error("mode");
    },
    async remove(key, force) { if (!sidecars.has(key)) return {removed: false}; if (!force && ownerOf(key) !== session) return {removed: false, owner: false}; sidecars.delete(key); return {removed: true}; }
  };
}
function win(nameText, session, open = []) {
  const state = {open, changed: new Set()};
  const events = [];
  const m = L.create({host: host("machine-" + session, session, 4242), now: () => clock, name: () => nameText, open: () => state.open,
    docName: id => "Doc " + id, changed: id => state.changed.has(id), schedule: false});
  m.on(e => events.push(e));
  return {m, state, events};
}

require("../support/async-suite.cjs")(async () => {
  // ---- exclusive edit locks --------------------------------------------------------------------
  const A = win("Alice", "sa", ["board"]), B = win("Bob", "sb", ["board"]);
  await A.m.tick(); await B.m.tick();
  assert.equal((await A.m.acquire("board")).state, "held", "the first window takes the lock");
  const rb = await B.m.acquire("board");
  assert.equal(rb.state, "locked"); assert.equal(rb.owner.name, "Alice");
  assert.ok(B.m.blocked("board"), "Bob is read-only on the board");
  assert.ok(!A.m.blocked("board"), "Alice edits");
  // Per-document granularity: Bob locks the schematic while Alice has the board.
  assert.equal((await B.m.acquire("sheet1")).state, "held");
  await A.m.tick();
  assert.ok(A.m.blocked("sheet1") && !B.m.blocked("sheet1"), "Alice is read-only on Bob's sheet");
  // Presence: each window's presence file names the documents it shows.
  clock += HEARTBEAT; await A.m.tick(); await B.m.tick(); await A.m.tick();
  const st = A.m.docState("board");
  assert.ok(st.held && st.viewers.some(v => v.name === "Bob"), "Alice sees Bob viewing the board");
  assert.ok(A.m.people().some(p => p.name === "Bob" && p.editing.includes("sheet1")));
  // Lock text is untrusted: a forged record with another key or junk is ignored.
  folder.set("d-board2", {text: JSON.stringify({"atrium-lock": 1, session: "x", written: clock, data: {doc: "board", name: "Mallory"}}), mtime: clock});
  folder.set("d-junk", {text: "{not json", mtime: clock});
  folder.set("s-evil", {text: JSON.stringify({"atrium-lock": 1, session: "evil", written: clock, data: {name: "E‮v\u0007il " + "x".repeat(500), viewing: ["board"]}}), mtime: clock});
  await A.m.tick();
  assert.ok(!A.m.records().some(r => r.key === "d-board2" || r.key === "d-junk"), "mismatched and malformed locks are ignored");
  const evil = A.m.records().find(r => r.key === "s-evil");
  assert.ok(evil.name.length <= 64 && !/[‮\u0007]/.test(evil.name), "display names are cleaned");
  folder.delete("d-board2"); folder.delete("d-junk"); folder.delete("s-evil");

  // ---- heartbeat, staleness and take-over ----------------------------------------------------
  for (let t = 0; t < 3; t++) { clock += HEARTBEAT; await A.m.tick(); await B.m.tick(); }
  assert.ok(!B.m.docState("board").stale, "a lock with a moving heartbeat is fresh");
  // Alice's window freezes (no more heartbeats); Bob's view of the lock goes stale.
  for (let t = 0; t < 6; t++) { clock += HEARTBEAT; await B.m.tick(); }
  assert.ok(B.m.docState("board").stale, "stale after " + STALE + " ms without a heartbeat");
  assert.ok(B.m.blocked("board"), "a stale lock stays blocked until explicit Take Over");
  assert.equal((await B.m.acquire("board")).state, "stale", "acquire reports the stale lock instead of taking it");
  assert.equal((await B.m.acquire("board", {takeover: true})).state, "held", "take over after the warning");
  // Alice's window wakes up: her next poll notices the lock is gone.
  await A.m.tick();
  assert.ok(A.events.some(e => e.type === "lost" && e.doc === "board" && e.by?.name === "Bob"), "Alice is told Bob took the board");
  assert.ok(A.m.blocked("board"));
  // A replace of a lock someone else owns is refused by the host: Alice cannot write over it.
  assert.deepEqual(await host("m", "sa", 1).write("d-board", {kind: "edit", doc: "board"}, "replace"), {written: false, owner: false});

  // ---- ask to edit and hand over --------------------------------------------------------------
  await A.m.ask("board");
  clock += 1000; await B.m.tick();
  const asking = B.m.docState("board").askers;
  assert.equal(asking.length, 1); assert.equal(asking[0].name, "Alice");
  await B.m.handOver("board", A.m.session());
  await A.m.tick();
  assert.ok(A.events.some(e => e.type === "granted" && e.doc === "board"), "Alice is told she can edit");
  assert.equal((await A.m.acquire("board")).state, "held");
  // An ask expires.
  await B.m.ask("board"); clock += ASK_TTL + 1000; await B.m.tick();
  assert.ok(!B.m.docState("board").asked);

  // ---- idle release ---------------------------------------------------------------------------
  const C = win("Carol", "sc", ["power"]);
  await C.m.tick(); await C.m.acquire("power");
  C.state.open = ["other"]; C.state.changed.add("power");
  clock += IDLE_RELEASE + HEARTBEAT; await C.m.tick();
  assert.ok(C.m.held().includes("power"), "a document with unsaved edits keeps its lock");
  C.state.changed.clear(); clock += HEARTBEAT; await C.m.tick();
  assert.ok(!C.m.held().includes("power"), "an idle, unchanged document's lock is released");

  // ---- closing removes this window's files only ------------------------------------------------
  await C.m.stop(); await B.m.stop();
  assert.ok(![...folder.keys()].some(k => k === "s-sc" || k === "s-sb" || k === "d-sheet1"));
  assert.ok(folder.has("d-board"), "Alice's lock stays");
  await A.m.stop();
  assert.equal(folder.size, 0);

  // ---- three-way region merge -------------------------------------------------------------------
  const doc = (id, n, items = []) => ({id, kind: "pcb", name: n, grid: .25, items, outline: [], notes: []});
  const base = {format: "atrium", version: 1, name: "P", library: [{id: "L1", name: "R"}], documents: [doc("sch", "Sheet"), doc("pcb", "Board")],
    review: {version: 1, records: {c1: {type: "thread", text: "hi"}}}};
  const clone = v => JSON.parse(JSON.stringify(v));
  // Alice edits the board; Bob edited and saved the sheet, added a comment and a library part.
  const mine = clone(base); mine.documents[1].items.push({id: "t", kind: "track"});
  const theirs = clone(base); theirs.documents[0].name = "Sheet (Bob)"; theirs.review.records.c2 = {type: "reply", thread: "c1"}; theirs.library.push({id: "L2", name: "C"});
  let r = L.merge(base, mine, theirs);
  assert.equal(r.conflicts.length, 0);
  assert.equal(r.project.documents[0].name, "Sheet (Bob)"); assert.equal(r.project.documents[1].items.length, 1);
  assert.ok(r.project.review.records.c2 && r.project.review.records.c1); assert.equal(r.project.library.length, 2);
  assert.ok(r.theirs.some(t => t.region === "document" && t.id === "sch"));
  // Both changed the same document: a conflict, and the save stops.
  const theirs2 = clone(base); theirs2.documents[1].name = "Board (Bob)";
  r = L.merge(base, mine, theirs2);
  assert.deepEqual(r.conflicts.map(c => c.id), ["pcb"]);
  // A document Alice added keeps its place; one Bob deleted (and Alice did not touch) goes.
  const mine3 = clone(base); mine3.documents.splice(1, 0, doc("new", "New sheet"));
  const theirs3 = clone(base); theirs3.documents.splice(0, 1);
  r = L.merge(base, mine3, theirs3);
  assert.deepEqual(r.project.documents.map(d => d.id), ["new", "pcb"]);
  // Project-level keys merge per key; identical changes are not conflicts.
  const m4 = clone(base), t4 = clone(base); m4.name = "Same"; t4.name = "Same"; m4.rules = {a: 1}; t4.units = "mil";
  r = L.merge(base, m4, t4);
  assert.equal(r.conflicts.length, 0); assert.equal(r.project.name, "Same"); assert.deepEqual(r.project.rules, {a: 1}); assert.equal(r.project.units, "mil");

  // ---- keys and parsing ---------------------------------------------------------------------------
  assert.equal(L.docKey("2b1f-aa_c"), "d-2b1f-aa_c");
  assert.ok(/^d-h[a-z0-9]+-/.test(L.docKey("we/ird id")), "unsafe ids are hashed");
  assert.ok(L.docKey("x".repeat(200)).length <= 64);
  assert.equal(L.parse("../x", "{}"), null); assert.equal(L.parse("d-a", "x".repeat(20000)), null);

  // ---- current native folder wiring, with two roots containing the same document ID ----
  const aSidecars = new Map(), bSidecars = new Map();
  const peer = host("peer", "alice", 42, aSidecars);
  const AHost = host("machine", "window-a", 7, aSidecars), BHost = host("machine", "window-b", 7, bSidecars);
  await peer.write("d-sheet", {kind:"edit", doc:"sheet", name:"Alice"}, "create");
  const calls = [], reads = [];
  const folderSession = (grant, readOnly = false) => {
    const documents = [{id:"sheet",name:"Visible",path:"Visible.wsch",kind:"schematic",items:[]},
      {id:"cold",name:"Cold",path:"Cold.wpcb",kind:"pcb",items:[]}];
    return {
      grant, readOnly, document:id => documents.find(doc => doc.id === id),
      project:{id:"same-project",documents:documents.slice(0,1)},
      getDocumentRef:id => documents.find(doc => doc.id === id),
      async synchronize(paths) { reads.push(...paths); },
      requireClosure() { throw Error("Opening or handing over a lock must keep the projected editor partial"); },
      modified: () => false, canEdit: () => !readOnly
    };
  };
  const first = folderSession("grant-a"), second = folderSession("grant-b");
  let current = null, slow = null;
  function bound(grant, action) {
    assert.equal(grant, H.folderGitGrant);
    calls.push([grant,action]);
    return grant === first.grant ? AHost : BHost;
  }
  const H = globalThis.WaffleHost = {
    folderGitGrant:null, projectGeneration:0, historyPath:"Detached.kicad_sch",
    async collabLocks(grant) { const result = bound(grant,"list"); if (slow) await slow; return result.list(); },
    collabLockWrite: (grant,key,data,mode) => bound(grant,"write").write(key,data,mode),
    collabLockRemove: (grant,key) => bound(grant,"remove").remove(key,false)
  };
  const listeners = new Map(), editListeners = [], notice = [];
  let lastDeriveOpts = null;
  const nav = {
    folderProject:() => current, currentId:() => current?.project?.documents?.[0]?.id || "sheet",
    docById:id => current?.project.documents.find(d => d.id === id),
    panes:() => [], on(event,fn) { listeners.set(event,fn); }, onEdit(fn) { editListeners.push(fn); },
    info:message => notice.push(message), derive(fn, opts) { lastDeriveOpts = opts || null; fn(); }
  };
  const select = (session, grant = session?.grant || null) => {
    current = session; H.folderGitGrant = grant; H.projectGeneration++;
    return listeners.get("replace")();
  };
  L.attach(nav);
  await L.enable();
  assert.equal(L.manager(),null);
  assert.deepEqual(calls, [], "a detached foreign source gets no lock I/O");
  await select(first,"not-the-session-grant");
  await select(folderSession("readonly",true));
  assert.deepEqual(calls, [], "wrong or read-only native folder gets no lock I/O");

  await select(first);
  const locked = L.manager();
  assert.ok(locked);
  assert.match(L.guard("sheet"),/^Alice is editing /,"the genuine current document is protected by Alice's lock");
  await assert.rejects(L.beforeSave(first,new Set(["sheet"])), /Alice holds the editing lock/);
  await L.beforeSave(first,new Set(["cold"]));
  await L.synchronize("sheet",locked);
  assert.deepEqual(reads,["Visible.wsch"],"hand-over refresh scopes the exact active owner");
  assert.equal(first.project.documents.length,1,"no cold owner was materialized");

  let finish;
  slow = new Promise(resolve => { finish = resolve; });
  const oldReply = locked.refresh();
  const reopen = select(second);
  slow = null; finish();
  await Promise.all([oldReply,reopen]);
  assert.notEqual(L.manager(),locked);
  assert.equal(L.guard("sheet"),"","a late response from the former grant cannot lock this project");
  assert.equal(await L.take("sheet",{},locked),null,"a stale dialog cannot reuse its manager on another folder");
  await select(null);
  await L.disable();
  assert.equal(L.manager(),null);
  assert.ok(!notice.some(message => /Could not lock/.test(message)));

  // ---- Track A regressions: stale-lock blocking, clock skew, pending-lock beat(), corrupt recovery, handover release-wait ----
  {
    const skewSidecars = new Map();
    const farPast = clock - L.constants.FAR - 120000;
    let skewStep = 0;
    const skewedPeerHost = {
      async list() { return {session: "peer-skew", machine: "m-skew", now: clock, project: {size: 10, modified: 1}, locks: [...skewSidecars].map(([key, f]) => ({key, text: f.text, modified: f.mtime}))}; },
      async write(key, data, mode) {
        const text = JSON.stringify({"atrium-lock": 1, machine: "m-skew", session: "peer-skew", pid: 9, written: farPast + (skewStep * HEARTBEAT), data});
        if (mode === "create" && skewSidecars.has(key)) return {written: false, exists: true};
        skewSidecars.set(key, {text, mtime: clock}); return {written: true};
      },
      async remove(key) { skewSidecars.delete(key); return {removed: true}; }
    };
    await skewedPeerHost.write("d-skew", {kind: "edit", doc: "skew", name: "Skewed"}, "create");
    const viewer = L.create({host: host("m-v", "viewer", 10, skewSidecars), now: () => clock, name: () => "Viewer", open: () => ["skew"], docName: () => "Skew", changed: () => false, schedule: false});
    await viewer.tick();
    assert.ok(viewer.docState("skew").stale, "an unmoving lock with far-past written time starts stale");
    assert.ok(viewer.blocked("skew"), "a stale lock still blocks editing until Take Over");
    // Peer's heartbeat moves forward (even though its wall clock is still far in the past): no longer stale.
    skewStep = 1;
    await skewedPeerHost.write("d-skew", {kind: "edit", doc: "skew", name: "Skewed"}, "replace");
    clock += HEARTBEAT;
    await viewer.tick();
    assert.ok(!viewer.docState("skew").stale, "a moving heartbeat clears staleness despite host clock skew");
    assert.ok(viewer.blocked("skew"));
    // Clock skew on ask timestamps: an ask written with a far-past timestamp stays fresh for ASK_TTL locally.
    assert.equal((await viewer.acquire("mine")).state, "held");
    skewSidecars.set("s-peer-skew", {text: JSON.stringify({"atrium-lock": 1, machine: "m-skew", session: "peer-skew", pid: 9, written: clock, data: {kind: "presence", name: "Skewed", viewing: ["mine"], asks: [{doc: "mine", at: farPast}]}}), mtime: clock});
    await viewer.tick();
    assert.equal(viewer.docState("mine").askers.length, 1, "ask freshness uses local observation time, not the peer's skewed clock");
    clock += ASK_TTL + 1000;
    await viewer.tick();
    assert.equal(viewer.docState("mine").askers.length, 0, "the ask expires after ASK_TTL on the local clock");
    await viewer.stop();
  }

  {
    // Pending-lock beat(): a slow acquire() in flight must not be lost, replaced, or idle-released by beat().
    const pSidecars = new Map(), baseHost = host("m-p", "sp", 11, pSidecars);
    let releaseWrite;
    const slowHost = {
      list: () => baseHost.list(),
      remove: (k, f) => baseHost.remove(k, f),
      async write(key, data, mode) {
        if (key === "d-slow" && mode === "create") {
          return new Promise(resolve => { releaseWrite = () => resolve(baseHost.write(key, data, mode)); });
        }
        return baseHost.write(key, data, mode);
      }
    };
    const evs = [];
    const pm = L.create({host: slowHost, now: () => clock, name: () => "Pending", open: () => [], docName: () => "Slow", changed: () => false, schedule: false});
    pm.on(e => evs.push(e));
    await pm.tick();
    const pendingAcquire = pm.acquire("slow");
    assert.equal((await pm.acquire("slow")).state, "pending", "second acquire sees pending");
    clock += IDLE_RELEASE + HEARTBEAT;
    await pm.beat();
    await pm.refresh();
    assert.ok(!evs.some(e => e.type === "lost"), "beat() and refresh() ignore in-flight pending acquires");
    releaseWrite();
    assert.equal((await pendingAcquire).state, "held", "pending acquire completes cleanly");
    assert.ok(pm.held().includes("slow"));
    // coordinateLive() keeps live-session docs from idle-releasing.
    await pm.coordinateLive(["slow"]);
    clock += IDLE_RELEASE + HEARTBEAT;
    await pm.beat();
    assert.ok(pm.held().includes("slow"), "coordinateLive() prevents idle release");
    await pm.coordinateLive(null);
    await pm.stop();
  }

  {
    // Corrupt/0-byte lock recovery: blocks edits, refuses save, and Take Over repairs it.
    const cSidecars = new Map();
    const cHost = host("m-c", "sc2", 12, cSidecars);
    cSidecars.set("d-broken", {text: "", mtime: clock});
    const cm = L.create({host: cHost, now: () => clock, name: () => "Repairer", open: () => ["broken"], docName: () => "Broken", changed: () => false, schedule: false});
    await cm.tick();
    assert.ok(cm.docState("broken").corrupt, "0-byte d-* file is tracked as corrupt");
    assert.ok(cm.blocked("broken"), "a corrupt lock blocks edits until explicit Take Over");
    assert.equal((await cm.acquire("broken")).state, "corrupt", "acquire reports corrupt without stealing");
    assert.equal((await cm.acquire("broken", {takeover: true})).state, "held", "explicit Take Over replaces corrupt lock");
    assert.ok(!cm.docState("broken").corrupt && !cm.blocked("broken"), "corrupt state clears once repaired");
    // Also verify app-wired guard() and beforeSave() refuse a corrupt lock.
    cSidecars.set("d-sheet", {text: "{truncated", mtime: clock});
    const corruptSession = folderSession("grant-corrupt");
    const corruptHost = host("m-c", "win-c", 12, cSidecars);
    const prevList = H.collabLocks, prevWrite = H.collabLockWrite, prevRemove = H.collabLockRemove;
    H.collabLocks = () => corruptHost.list();
    H.collabLockWrite = (g, k, d, m) => corruptHost.write(k, d, m);
    H.collabLockRemove = (g, k) => corruptHost.remove(k, false);
    await select(corruptSession);
    assert.match(L.guard("sheet"), /unreadable/i, "guard() refuses edits on a corrupt lock");
    await assert.rejects(L.beforeSave(corruptSession, new Set(["sheet"])), /unreadable/i, "beforeSave() refuses saving over a corrupt lock");
    assert.equal((await L.takeOver("sheet")).state, "held", "app takeOver repairs the corrupt lock");
    assert.equal(L.guard("sheet"), "", "edits allowed after corrupt lock repair");
    // Base "collab" kernel service registered by collab-lock.js alone (without collab-presence.js)
    // enforces folder locks, supports {silent: true}, and provides safe live-session no-ops.
    const svc = globalThis.WaffleKernelHost.get("collab");
    assert.ok(svc, "collab-lock.js registers the base collab service on WaffleKernelHost immediately on load");
    assert.equal(svc.lockingActive(), true, "lockingActive() reflects active folder lock manager");
    assert.equal(svc.lockActive, undefined, "deprecated lockActive alias is absent from collab service");
    assert.equal(svc.liveActive(), false, "base service reports liveActive() === false");
    assert.equal(svc.active, undefined, "deprecated active alias is absent from collab service");
    assert.equal(svc.held, undefined, "deprecated held alias is absent from collab service");
    assert.equal(svc.guardObjects(["x"]), "", "base service guardObjects is a safe no-op");
    assert.equal(svc.objectsBlocked(["x"]), false, "base service objectsBlocked is false");
    assert.equal(svc.undo(false), false, "base service undo is a safe no-op");
    assert.equal(svc.historyAvailability(), null, "base service historyAvailability is null");
    assert.equal(svc.syncPoursExcluded, true, "base service declares syncPoursExcluded");
    cSidecars.set("d-sheet", {text: JSON.stringify({"atrium-lock": 1, machine: "other-m", session: "other-s", pid: 99, written: clock, data: {doc: "sheet", name: "Dana"}}), mtime: clock});
    await L.manager().refresh();
    assert.equal(svc.isDocumentBlocked("sheet"), true, "base service isDocumentBlocked reflects remote lock");
    let blockedEvents = 0;
    const offBlocked = L.on(e => { if (e.type === "blocked") blockedEvents++; });
    const silentReason = svc.guardDocument("sheet", {silent: true});
    assert.match(silentReason, /Dana/, "silent guardDocument still returns refusal reason");
    assert.equal(blockedEvents, 0, "silent guardDocument does not emit blocked event or toast");
    const noisyReason = svc.guardDocument("sheet");
    assert.match(noisyReason, /Dana/, "non-silent guardDocument returns refusal reason");
    assert.equal(blockedEvents, 1, "non-silent guardDocument emits blocked event");
    offBlocked();
    await assert.rejects(svc.beforeSave(corruptSession, new Set(["sheet"])), /Dana/, "base service beforeSave rejects locked document");
    await select(null); await L.disable();
    H.collabLocks = prevList; H.collabLockWrite = prevWrite; H.collabLockRemove = prevRemove;
    await cm.stop();
  }

  {
    // Handover release-wait: polling between owner's grant-write and release-delete must keep the ask
    // alive until the lock actually disappears, then emit "granted".
    const hSidecars = new Map();
    const ownerBase = host("m-o", "owner-s", 13, hSidecars), askerBase = host("m-a", "asker-s", 14, hSidecars);
    let releaseRemove, onRemoveEntered;
    const removeEntered = new Promise(resolve => { onRemoveEntered = resolve; });
    const ownerHost = {
      list: () => ownerBase.list(),
      write: (k, d, m) => ownerBase.write(k, d, m),
      remove(k, f) {
        if (k === "d-handoff") {
          return new Promise(resolve => {
            releaseRemove = () => resolve(ownerBase.remove(k, f));
            onRemoveEntered();
          });
        }
        return ownerBase.remove(k, f);
      }
    };
    const O = L.create({host: ownerHost, now: () => clock, name: () => "Owner", open: () => ["handoff"], docName: () => "Handoff", changed: () => false, schedule: false});
    const K = L.create({host: askerBase, now: () => clock, name: () => "Asker", open: () => ["handoff"], docName: () => "Handoff", changed: () => false, schedule: false});
    const kEvents = [];
    K.on(e => kEvents.push(e));
    await O.tick(); await K.tick();
    assert.equal((await O.acquire("handoff")).state, "held");
    await K.ask("handoff");
    await O.tick();
    assert.equal(O.docState("handoff").askers.length, 1);
    const handingOver = O.handOver("handoff", K.session());
    await removeEntered;
    assert.ok(releaseRemove, "handOver wrote grant and is waiting to remove the lock");
    await K.refresh();
    assert.ok(K.docState("handoff").asked, "ask stays pending while owner's lock with grant is still on disk");
    assert.ok(!kEvents.some(e => e.type === "granted"), "granted does not fire before the lock is removed");
    releaseRemove();
    await handingOver;
    await K.refresh();
    const granted = kEvents.find(e => e.type === "granted" && e.doc === "handoff");
    assert.ok(granted && granted.by?.name === "Owner", "granted fires once the lock disappears, naming the owner");
    assert.equal((await K.acquire("handoff")).state, "held", "asker acquires cleanly after release");
    await O.stop(); await K.stop();
  }

  {
    // backstop() ignores derived pour updates (source: "pours") and refreshes its rollback snapshot
    // so subsequent unauthorized authored edits revert while keeping the poured copper intact.
    const pSidecars = new Map();
    const pPeer = host("m-p", "peer-pour", 20, pSidecars), pWin = host("m-p", "win-pour", 21, pSidecars);
    await pPeer.write("d-board", {kind: "edit", doc: "board", name: "Alice"}, "create");
    const boardDoc = {id: "board", name: "Board", kind: "pcb", items: [{id: "v1", kind: "via", x: 1, y: 1}]};
    const pSession = {
      grant: "grant-pour", readOnly: false,
      document: id => id === "board" ? boardDoc : null,
      project: {id: "pour-proj", documents: [boardDoc]},
      getDocumentRef: id => id === "board" ? boardDoc : null,
      modified: () => false, canEdit: () => true
    };
    const prevList = H.collabLocks, prevWrite = H.collabLockWrite, prevRemove = H.collabLockRemove;
    H.collabLocks = () => pWin.list();
    H.collabLockWrite = (g, k, d, m) => pWin.write(k, d, m);
    H.collabLockRemove = (g, k) => pWin.remove(k, false);
    const blockedEvs = [];
    const offBlocked = L.on(e => { if (e.type === "blocked") blockedEvs.push(e); });
    try {
      await select(pSession);
      assert.ok(L.manager()?.blocked("board"), "board is read-only under Alice's lock");
      assert.equal(editListeners.length, 1, "attach() subscribes backstop via nav.onEdit");
      const backstop = editListeners[0];
      // 1. Derived pour update updates ro snapshot without reverting or warning.
      boardDoc.sourcePourSignature = "0123456789abcdef";
      boardDoc.pcbDrawing = {annotations: {}, pours: [{id: "reg-1", polygon: "p1", layer: "Top"}]};
      backstop({source: "pours"});
      assert.equal(boardDoc.sourcePourSignature, "0123456789abcdef", "backstop({source: 'pours'}) keeps derived pour signature");
      assert.equal(boardDoc.pcbDrawing.pours.length, 1, "backstop({source: 'pours'}) keeps derived pours");
      assert.equal(blockedEvs.length, 0, "backstop({source: 'pours'}) emits no blocked warning");
      // 2. Shown-only detail is ignored.
      backstop({shown: true});
      assert.equal(blockedEvs.length, 0);
      // 3. Unauthorized authored edit reverts to the synced snapshot (keeping poured copper) and emits blocked.
      lastDeriveOpts = null;
      boardDoc.name = "Tampered";
      boardDoc.items[0].x = 999;
      backstop({});
      assert.equal(boardDoc.name, "Board", "backstop reverts unauthorized authored doc field");
      assert.equal(boardDoc.items[0].x, 1, "backstop reverts unauthorized authored item change");
      assert.equal(boardDoc.pcbDrawing.pours.length, 1, "backstop preserves poured copper synced by roSync()");
      assert.equal(blockedEvs.length, 1, "backstop emits blocked warning on reverted edit");
      assert.equal(lastDeriveOpts?.source, "collaboration-lock", "backstop derives with collaboration-lock source");
      assert.equal(lastDeriveOpts?.sealHistory, true, "backstop passes sealHistory: true when reverting");
      await select(null); await L.disable();
    } finally {
      offBlocked();
      H.collabLocks = prevList; H.collabLockWrite = prevWrite; H.collabLockRemove = prevRemove;
    }
  }

  {
    // acquire() sync-throw cleanup and !r?.written concurrent safety.
    const aSidecars = new Map(), baseHost = host("m-acq", "s-acq", 30, aSidecars);
    let throwSync = true, delayList = null, failList = false;
    const customHost = {
      async list() {
        if (delayList) await delayList;
        if (failList) throw Error("list failed");
        return baseHost.list();
      },
      write(key, data, mode) {
        if (key === "d-sync-err" && throwSync) throw Error("sync write failure");
        return baseHost.write(key, data, mode);
      },
      remove: (k, f) => baseHost.remove(k, f)
    };
    const am = L.create({host: customHost, now: () => clock, name: () => "Acq", open: () => [], docName: id => id, changed: () => false, schedule: false});
    await am.tick();
    // 1. Synchronous throw in env.host.write does not leak a stuck pending entry.
    await assert.rejects(am.acquire("sync-err"), /sync write failure/);
    assert.ok(!am.held().includes("sync-err"), "sync throw cleans up held entry");
    throwSync = false;
    assert.equal((await am.acquire("sync-err")).state, "held", "subsequent acquire succeeds after sync throw");

    // 2. !r?.written branch: keeps entry pending across await refresh(), cleans up if refresh() throws.
    await baseHost.write("d-owned", {kind: "edit", doc: "owned", name: "Acq"}, "create");
    // Refresh once BEFORE creating? No: don't refresh yet so acquire() tries "create" and gets {written: false, exists: true}!
    failList = true;
    await assert.rejects(am.acquire("owned"), /list failed/);
    assert.ok(!am.held().includes("owned"), "refresh failure in !r?.written cleans up pending entry");
    failList = false;

    // 3. !r?.written own-session re-adoption: concurrent acquire() sees pending while refresh() is in flight,
    //    and re-adoption updates the existing entry in place without overwriting a concurrent release().
    let resolveList;
    delayList = new Promise(r => { resolveList = r; });
    const firstAcq = am.acquire("owned");
    // Let write() settle and enter await refresh().
    await Promise.resolve(); await Promise.resolve();
    assert.equal((await am.acquire("owned")).state, "pending", "concurrent acquire during !r?.written refresh sees pending");
    resolveList(); delayList = null;
    assert.equal((await firstAcq).state, "held", "own-session lock on disk is re-adopted in place");
    assert.ok(am.docState("owned").held, "re-adopted lock is held (not pending)");

    // 4. Concurrent release() during !r?.written refresh() prevents stale acquire() from re-inserting into held.
    await am.release("owned");
    await baseHost.write("d-raced", {kind: "edit", doc: "raced", name: "Acq"}, "create");
    delayList = new Promise(r => { resolveList = r; });
    const racedAcq = am.acquire("raced");
    await Promise.resolve(); await Promise.resolve();
    const rel = am.release("raced");
    resolveList(); delayList = null;
    assert.equal((await racedAcq).state, "free", "released acquire does not re-adopt over concurrent release");
    await rel;
    assert.ok(!am.held().includes("raced"), "raced doc stays released");
    await am.stop();
  }

  console.log("collab-lock: ok");
});
