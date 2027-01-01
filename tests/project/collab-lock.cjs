"use strict";
// Document locking, presence, three-way region merge, and native folder wiring (collab-lock.js; Node + JSC).
const assert = require("node:assert/strict"), {loadApp, clone} = require("../support/project-test.cjs"); loadApp("kernel-host", "collab-lock");
const L = WaffleCollabLock, {STALE, HEARTBEAT, ASK_TTL, IDLE_RELEASE} = L.constants; let clock = 1000000; const folder = new Map();
function host(machine, session, pid, sidecars = folder) {
  const wrap = data => JSON.stringify({"atrium-lock": 1, machine, session, pid, written: clock, data});
  const ownerOf = key => { try { return JSON.parse(sidecars.get(key).text).session; } catch { return null; } };
  return {
    async list() { return {session, machine, now: clock, project: {size: 10, modified: 1}, locks: [...sidecars].map(([key, f]) => ({key, text: f.text, modified: f.mtime}))}; },
    async write(key, data, mode) {
      assert.ok(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(key), "host-accepted key: " + key);
      if (mode === "create") { if (sidecars.has(key)) return {written: false, exists: true}; }
      else if (mode === "replace") {
        if (!sidecars.has(key)) return {written: false, missing: true}; if (ownerOf(key) !== session) return {written: false, owner: false};
      } else if (mode !== "takeover") throw Error("mode");
      sidecars.set(key, {text: wrap(data), mtime: clock}); return {written: true};
    }, async remove(key, force) {
      if (!sidecars.has(key)) return {removed: false}; if (!force && ownerOf(key) !== session) return {removed: false, owner: false}; sidecars.delete(key); return {removed: true};
    }
  };
}
function win(nameText, session, open = []) {
  const state = {open, changed: new Set()}, events = [];
  const m = L.create({host: host("machine-" + session, session, 4242), now: () => clock, name: () => nameText,
    open: () => state.open, docName: id => "Doc " + id, changed: id => state.changed.has(id), schedule: false});
  m.on(e => events.push(e)); return {m, state, events};
}
require("../support/async-suite.cjs")(async () => {
  // Exclusive edit locks, per-document granularity, presence, and untrusted sidecars
  const A = win("Alice", "sa", ["board"]), B = win("Bob", "sb", ["board"]); await A.m.tick(); await B.m.tick(); assert.equal((await A.m.acquire("board")).state, "held");
  const rb = await B.m.acquire("board"); assert.deepEqual([rb.state, rb.owner.name, B.m.blocked("board"), A.m.blocked("board")], ["locked", "Alice", true, false]);
  assert.equal((await B.m.acquire("sheet1")).state, "held"); await A.m.tick(); assert.ok(A.m.blocked("sheet1") && !B.m.blocked("sheet1"));
  clock += HEARTBEAT; await A.m.tick(); await B.m.tick(); await A.m.tick(); const st = A.m.docState("board");
  assert.ok(st.held && st.viewers.some(v => v.name === "Bob") && A.m.people().some(p => p.name === "Bob" && p.editing.includes("sheet1")));
  folder.set("d-board2", {text: JSON.stringify({"atrium-lock": 1, session: "x", written: clock, data: {doc: "board", name: "Mallory"}}), mtime: clock});
  folder.set("d-junk", {text: "{not json", mtime: clock});
  folder.set("s-evil", {text: JSON.stringify({"atrium-lock": 1, session: "evil", written: clock, data: {name: "E\u202ev\u0007il " + "x".repeat(500), viewing: ["board"]}}), mtime: clock});
  await A.m.tick(); const evil = A.m.records().find(r => r.key === "s-evil");
  assert.ok(!A.m.records().some(r => r.key === "d-board2" || r.key === "d-junk") && evil.name.length <= 64 && !/[\u202e\u0007]/.test(evil.name));
  for (const k of ["d-board2", "d-junk", "s-evil"]) folder.delete(k);

  // Heartbeat, staleness, take-over, owner-only replace, ask/handover, expiry, idle release & stop cleanup
  for (let t = 0; t < 3; t++) { clock += HEARTBEAT; await A.m.tick(); await B.m.tick(); } assert.ok(!B.m.docState("board").stale);
  for (let t = 0; t < 6; t++) { clock += HEARTBEAT; await B.m.tick(); } assert.ok(B.m.docState("board").stale && B.m.blocked("board"), "stale after " + STALE + " ms; stays blocked until Take Over");
  assert.deepEqual([(await B.m.acquire("board")).state, (await B.m.acquire("board", {takeover: true})).state], ["stale", "held"]); await A.m.tick();
  assert.ok(A.events.some(e => e.type === "lost" && e.doc === "board" && e.by?.name === "Bob") && A.m.blocked("board"));
  assert.deepEqual(await host("m", "sa", 1).write("d-board", {kind: "edit", doc: "board"}, "replace"), {written: false, owner: false});
  await A.m.ask("board"); clock += 1000; await B.m.tick(); assert.deepEqual(B.m.docState("board").askers.map(x => x.name), ["Alice"]);
  await B.m.handOver("board", A.m.session()); await A.m.tick(); assert.ok(A.events.some(e => e.type === "granted" && e.doc === "board") && (await A.m.acquire("board")).state === "held");
  await B.m.ask("board"); clock += ASK_TTL + 1000; await B.m.tick(); assert.ok(!B.m.docState("board").asked); const C = win("Carol", "sc", ["power"]);
  await C.m.tick(); await C.m.acquire("power"); C.state.open = ["other"]; C.state.changed.add("power");
  clock += IDLE_RELEASE + HEARTBEAT; await C.m.tick(); assert.ok(C.m.held().includes("power"));
  C.state.changed.clear(); clock += HEARTBEAT; await C.m.tick(); assert.ok(!C.m.held().includes("power")); await C.m.stop(); await B.m.stop();
  assert.ok(![...folder.keys()].some(k => ["s-sc", "s-sb", "d-sheet1"].includes(k)) && folder.has("d-board")); await A.m.stop(); assert.equal(folder.size, 0);

  // Three-way region merge + keys/parsing
  const doc = (id, n, items = []) => ({id, kind: "pcb", name: n, grid: .25, items, outline: [], notes: []});
  const base = {format: "atrium", version: 1, name: "P", library: [{id: "L1", name: "R"}], documents: [doc("sch", "Sheet"), doc("pcb", "Board")],
    review: {version: 1, records: {c1: {type: "thread", text: "hi"}}}};
  const mine = clone(base); mine.documents[1].items.push({id: "t", kind: "track"});
  const theirs = clone(base); theirs.documents[0].name = "Sheet (Bob)"; theirs.review.records.c2 = {type: "reply", thread: "c1"}; theirs.library.push({id: "L2", name: "C"});
  let r = L.merge(base, mine, theirs);
  assert.deepEqual([r.conflicts.length, r.project.documents[0].name, r.project.documents[1].items.length, r.project.library.length], [0, "Sheet (Bob)", 1, 2]);
  assert.ok(r.project.review.records.c2 && r.project.review.records.c1 && r.theirs.some(t => t.region === "document" && t.id === "sch"));
  const theirs2 = clone(base); theirs2.documents[1].name = "Board (Bob)"; assert.deepEqual(L.merge(base, mine, theirs2).conflicts.map(c => c.id), ["pcb"]);
  const mine3 = clone(base), theirs3 = clone(base); mine3.documents.splice(1, 0, doc("new", "New sheet")); theirs3.documents.splice(0, 1);
  assert.deepEqual(L.merge(base, mine3, theirs3).project.documents.map(d => d.id), ["new", "pcb"]);
  const m4 = clone(base), t4 = clone(base); m4.name = t4.name = "Same"; m4.rules = {a: 1}; t4.units = "mil"; r = L.merge(base, m4, t4);
  assert.deepEqual([r.conflicts.length, r.project.name, r.project.rules, r.project.units], [0, "Same", {a: 1}, "mil"]);
  { // Oracle parity & O(N) scaling for keyed merge ordering (vs old O(N^3)/O(N^2) findIndex + splice)
    function naiveOrder(mineList, theirsList, resultMap) {
      const out = theirsList.filter(o => resultMap.has(o.id)).map(o => resultMap.get(o.id));
      const placed = new Set(out.map(o => o.id));
      mineList.forEach((o, i) => {
        if (placed.has(o.id) || !resultMap.has(o.id)) return;
        let at = 0;
        for (let k = i - 1; k >= 0; k--) {
          const j = out.findIndex(x => x.id === mineList[k].id);
          if (j >= 0) { at = j + 1; break; }
        }
        out.splice(at, 0, resultMap.get(o.id));
        placed.add(o.id);
      });
      return out.map(o => o.id);
    }
    function runMergeOrder(baseIds, mineIds, theirsIds) {
      const mk = id => ({id, name: "Part_" + id});
      const b = {format: "atrium", version: 1, name: "P", library: baseIds.map(mk), documents: []};
      const m = {format: "atrium", version: 1, name: "P", library: mineIds.map(mk), documents: []};
      const t = {format: "atrium", version: 1, name: "P", library: theirsIds.map(mk), documents: []};
      const merged = L.merge(b, m, t);
      const resMap = new Map(merged.project.library.map(o => [o.id, o]));
      assert.deepEqual(merged.project.library.map(o => o.id), naiveOrder(m.library, t.library, resMap));
    }
    // Edge cases: empty, single-element, head inserts, deleted predecessors, reordered anchors, duplicate ids.
    runMergeOrder([], [], []);
    runMergeOrder([], ["a"], []);
    runMergeOrder([], [], ["a"]);
    runMergeOrder(["a", "b", "c"], ["x1", "x2", "a", "b", "y1", "c"], ["a", "b", "c"]);
    runMergeOrder(["d1", "d2", "a", "d3", "b"], ["d1", "d2", "x1", "d3", "x2", "a", "b"], ["a", "b"]);
    runMergeOrder(["a", "b", "c"], ["c", "x1", "a", "x2", "b", "x3"], ["b", "c", "a"]);
    runMergeOrder(["a", "b"], ["a", "x1", "a", "x2", "b"], ["a", "b"]);
    // Randomized stress parity across 25 seeded cases.
    let s = 0x51a7c0de;
    const rng = n => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) % n);
    for (let trial = 0; trial < 25; trial++) {
      const bIds = Array.from({length: 20}, (_, i) => "b" + i);
      const mIds = [], tIds = [];
      for (const id of bIds) {
        if (rng(4) !== 0) mIds.push(id);
        if (rng(4) !== 0) tIds.push(id);
      }
      for (let i = 0; i < 15; i++) mIds.splice(rng(mIds.length + 1), 0, "m" + i);
      for (let i = 0; i < 15; i++) tIds.splice(rng(tIds.length + 1), 0, "t" + i);
      // Shuffle a few anchors in mine to exercise reordered predecessors.
      for (let i = 0; i < 5 && mIds.length > 1; i++) {
        const a = rng(mIds.length), b = rng(mIds.length);
        [mIds[a], mIds[b]] = [mIds[b], mIds[a]];
      }
      runMergeOrder(bIds, mIds, tIds);
    }
    // Scaling check: N = 2,000 new items in mine with deleted predecessors (old O(N^3) took seconds; O(N) takes milliseconds).
    const N = 2000;
    const delIds = Array.from({length: N}, (_, i) => ({id: "d" + i, name: "D" + i}));
    const newMine = Array.from({length: N}, (_, i) => ({id: "m" + i, name: "M" + i}));
    const keptTheirs = Array.from({length: N}, (_, i) => ({id: "t" + i, name: "T" + i}));
    const bigBase = {format: "atrium", version: 1, name: "S", library: delIds, documents: []};
    const bigMine = {format: "atrium", version: 1, name: "S", library: [...delIds, ...newMine], documents: []};
    const bigTheirs = {format: "atrium", version: 1, name: "S", library: keptTheirs, documents: []};
    const bigOut = L.merge(bigBase, bigMine, bigTheirs);
    assert.equal(bigOut.conflicts.length, 0);
    assert.equal(bigOut.project.library.length, 2 * N);
    assert.equal(bigOut.project.library[0].id, "m0");
    assert.equal(bigOut.project.library[N - 1].id, "m" + (N - 1));
    assert.equal(bigOut.project.library[N].id, "t0");
    // Regression (Round 2): delete-vs-modify conflict must report a conflict without inserting undefined into documents/library/review.
    const dmBase = {format: "atrium", version: 1, name: "P", library: [{id: "L1", name: "R"}, {id: "L2", name: "C"}],
      documents: [doc("sch", "Sheet"), doc("pcb", "Board")],
      review: {version: 1, records: {c1: {type: "thread", text: "old"}, c2: {type: "thread", text: "keep"}}}};
    const dmMine = clone(dmBase), dmTheirs = clone(dmBase);
    dmMine.documents = dmMine.documents.filter(d => d.id !== "pcb");
    dmMine.library = dmMine.library.filter(l => l.id !== "L2");
    delete dmMine.review.records.c1;
    dmTheirs.documents[1].name = "Board (edited)";
    dmTheirs.library[1].name = "C (edited)";
    dmTheirs.review.records.c1.text = "edited";
    const dmOut = L.merge(dmBase, dmMine, dmTheirs);
    assert.equal(dmOut.conflicts.length, 3, "delete-vs-modify reports all 3 conflicts");
    assert.ok(dmOut.project.documents.every(Boolean), "no undefined document in merged documents");
    assert.ok(dmOut.project.library.every(Boolean), "no undefined part in merged library");
    assert.deepEqual(dmOut.project.documents.map(d => d.id), ["sch"]);
    assert.deepEqual(dmOut.project.library.map(l => l.id), ["L1"]);
    assert.equal("c1" in dmOut.project.review.records, false, "deleted conflicted comment is not left as undefined");
    assert.equal(dmOut.project.review.records.c2.text, "keep");
  }
  assert.ok(L.docKey("2b1f-aa_c") === "d-2b1f-aa_c" && /^d-h[a-z0-9]+-/.test(L.docKey("we/ird id")) && L.docKey("x".repeat(200)).length <= 64);
  assert.deepEqual([L.parse("../x", "{}"), L.parse("d-a", "x".repeat(20000))], [null, null]);

  // Native folder wiring: two roots with the same document ID
  const aSidecars = new Map(), bSidecars = new Map(), calls = [], reads = [], listeners = new Map(), editListeners = [], notice = [];
  let lastDeriveOpts = null;
  const AHost = host("machine", "window-a", 7, aSidecars), BHost = host("machine", "window-b", 7, bSidecars);
  await host("peer", "alice", 42, aSidecars).write("d-sheet", {kind: "edit", doc: "sheet", name: "Alice"}, "create");
  const folderSession = (grant, readOnly = false) => {
    const docs = [{id: "sheet", name: "Visible", path: "Visible.wsch", kind: "schematic", items: []}, {id: "cold", name: "Cold", path: "Cold.wpcb", kind: "pcb", items: []}];
    return {
      grant, readOnly, document: id => docs.find(d => d.id === id), project: {id: "same-project", documents: docs.slice(0, 1)},
      getDocumentRef: id => docs.find(d => d.id === id), async synchronize(paths) { reads.push(...paths); },
      requireClosure() { throw Error("Opening or handing over a lock must keep the projected editor partial"); }, modified: () => false, canEdit: () => !readOnly
    };
  };
  const first = folderSession("grant-a"), second = folderSession("grant-b"); let current = null, slow = null;
  const bound = (grant, action) => { assert.equal(grant, H.folderGitGrant); calls.push([grant, action]); return grant === first.grant ? AHost : BHost; };
  const H = globalThis.WaffleHost = {
    folderGitGrant: null, projectGeneration: 0, historyPath: "Detached.kicad_sch", async collabLocks(grant) { const res = bound(grant, "list"); if (slow) await slow; return res.list(); },
    collabLockWrite: (grant, key, data, mode) => bound(grant, "write").write(key, data, mode), collabLockRemove: (grant, key) => bound(grant, "remove").remove(key, false)
  };
  const select = (session, grant = session?.grant || null) => { current = session; H.folderGitGrant = grant; H.projectGeneration++; return listeners.get("replace")(); };
  async function withLockHost(mockHost, fn) {
    const prev = [H.collabLocks, H.collabLockWrite, H.collabLockRemove];
    H.collabLocks = () => mockHost.list();
    H.collabLockWrite = (g, k, d, m) => mockHost.write(k, d, m);
    H.collabLockRemove = (g, k) => mockHost.remove(k, false);
    try { return await fn(); }
    finally {
      try { await select(null); await L.disable(); } finally {
        [H.collabLocks, H.collabLockWrite, H.collabLockRemove] = prev;
      }
    }
  }
  L.attach({folderProject: () => current, currentId: () => current?.project?.documents?.[0]?.id || "sheet", docById: id => current?.project.documents.find(d => d.id === id),
    panes: () => [], on(ev, fn) { listeners.set(ev, fn); }, onEdit(fn) { editListeners.push(fn); }, info: m => notice.push(m), derive(fn, opts) { lastDeriveOpts = opts || null; fn(); }});
  await L.enable(); assert.deepEqual([L.manager(), calls], [null, []]);
  await select(first, "not-the-session-grant"); await select(folderSession("readonly", true)); assert.deepEqual(calls, []);
  await select(first); const locked = L.manager(); assert.ok(locked); assert.match(L.guard("sheet"), /^Alice is editing /);
  await assert.rejects(L.beforeSave(first, new Set(["sheet"])), /Alice holds the editing lock/); await L.beforeSave(first, new Set(["cold"])); await L.synchronize("sheet", locked);
  assert.deepEqual([reads, first.project.documents.length], [["Visible.wsch"], 1]); let finish; slow = new Promise(resolve => { finish = resolve; });
  const oldReply = locked.refresh(), reopen = select(second); slow = null; finish(); await Promise.all([oldReply, reopen]);
  assert.ok(L.manager() !== locked && L.guard("sheet") === "" && await L.take("sheet", {}, locked) === null); await select(null); await L.disable();
  assert.ok(L.manager() === null && !notice.some(m => /Could not lock/.test(m)));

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
    await withLockHost(corruptHost, async () => {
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
      try {
        const silentReason = svc.guardDocument("sheet", {silent: true});
        assert.match(silentReason, /Dana/, "silent guardDocument still returns refusal reason");
        assert.equal(blockedEvents, 0, "silent guardDocument does not emit blocked event or toast");
        const noisyReason = svc.guardDocument("sheet");
        assert.match(noisyReason, /Dana/, "non-silent guardDocument returns refusal reason");
        assert.equal(blockedEvents, 1, "non-silent guardDocument emits blocked event");
      } finally { offBlocked(); }
      await assert.rejects(svc.beforeSave(corruptSession, new Set(["sheet"])), /Dana/, "base service beforeSave rejects locked document");
    });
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
    const blockedEvs = [];
    const offBlocked = L.on(e => { if (e.type === "blocked") blockedEvs.push(e); });
    try {
      await withLockHost(pWin, async () => {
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
      });
    } finally {
      offBlocked();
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
    failList = true;
    await assert.rejects(am.acquire("owned"), /list failed/);
    assert.ok(!am.held().includes("owned"), "refresh failure in !r?.written cleans up pending entry");
    failList = false;

    // 3. !r?.written own-session re-adoption: concurrent acquire() sees pending while refresh() is in flight,
    //    and re-adoption updates the existing entry in place without overwriting a concurrent release().
    let resolveList;
    delayList = new Promise(r => { resolveList = r; });
    const firstAcq = am.acquire("owned");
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

  {
    // acquire() vs pre-write in-flight refresh() race:
    // A background refresh() started before write() (returning locks: []) resolves BEFORE the
    // post-write refresh() — must be discarded without emitting "lost" or dropping held("doc1").
    const rSidecars = new Map(), baseHost = host("m-race", "s-race", 31, rSidecars);
    let deferLists = false, failList = false;
    const listQueue = [];
    const raceHost = {
      async list() {
        if (failList) throw Error("post-write list failed");
        const snapshot = await baseHost.list();
        if (!deferLists) return snapshot;
        return new Promise(resolve => { listQueue.push(() => resolve(snapshot)); });
      },
      write: (k, d, m) => baseHost.write(k, d, m),
      remove: (k, f) => baseHost.remove(k, f)
    };
    const raceEvents = [];
    const rm = L.create({host: raceHost, now: () => clock, name: () => "Racer", open: () => ["doc1"], docName: id => id, changed: () => false, schedule: false});
    rm.on(e => raceEvents.push(e));
    await rm.tick();

    deferLists = true;
    const preWriteRefresh = rm.refresh();
    await Promise.resolve();
    assert.equal(listQueue.length, 1, "pre-write refresh is in flight with locks: []");

    const acqPromise = rm.acquire("doc1");
    await Promise.resolve(); await Promise.resolve();
    assert.equal(listQueue.length, 2, "post-write refresh is in flight with d-doc1");
    assert.ok(rSidecars.has("d-doc1"), "write placed d-doc1 on disk");

    // Resolve the pre-write refresh FIRST, then the post-write refresh.
    listQueue[0]();
    await preWriteRefresh;
    assert.equal(raceEvents.filter(e => e.type === "lost").length, 0, "pre-write refresh does not emit lost");

    listQueue[1]();
    const res = await acqPromise;
    assert.deepEqual(res, {state: "held"}, "acquire returns {state: 'held'}");
    assert.ok(rm.held().includes("doc1"), "held() includes doc1");
    assert.equal(rm.docState("doc1").held, true, "docState('doc1').held is true");
    assert.equal(raceEvents.filter(e => e.type === "lost").length, 0, "zero lost events emitted");

    // Post-write refresh() throwing after write() cleans up held entry and removes the written lock.
    deferLists = false;
    failList = true;
    await assert.rejects(rm.acquire("doc-err"), /post-write list failed/);
    assert.ok(!rm.held().includes("doc-err"), "failed post-write refresh cleans up held entry");
    assert.ok(!rSidecars.has("d-doc-err"), "failed post-write refresh removes orphaned lock from disk");
    failList = false;
    await rm.stop();
  }

  {
    // M2: Concurrent acquire("doc1") + acquire("doc2") overlapping refresh(), and beforeSave() overlapping acquire().
    const m2Sidecars = new Map(), baseHost = host("m-m2", "s-m2", 32, m2Sidecars);
    let deferLists = false;
    const listQueue = [];
    const m2Host = {
      async list() {
        const snapshot = await baseHost.list();
        if (!deferLists) return snapshot;
        return new Promise(resolve => { listQueue.push(() => resolve(snapshot)); });
      },
      write: (k, d, m) => baseHost.write(k, d, m),
      remove: (k, f) => baseHost.remove(k, f)
    };
    const m2Events = [];
    const m2 = L.create({host: m2Host, now: () => clock, name: () => "M2", open: () => ["doc1", "doc2"], docName: id => id, changed: () => false, schedule: false});
    m2.on(e => m2Events.push(e));
    await m2.tick();

    // 1. Overlapping acquire("doc1") and acquire("doc2"): doc1's post-write refresh is captured BEFORE doc2's write;
    //    resolving doc1's list before doc2's list must NOT drop doc1 or doc2 or emit "lost".
    deferLists = true;
    const acq1 = m2.acquire("doc1");
    await Promise.resolve(); await Promise.resolve();
    assert.equal(listQueue.length, 1, "doc1 post-write refresh queued (contains d-doc1, not d-doc2)");
    const acq2 = m2.acquire("doc2");
    await Promise.resolve(); await Promise.resolve();
    assert.equal(listQueue.length, 2, "doc2 post-write refresh queued (contains d-doc1 and d-doc2)");
    // Resolving listQueue[0] (captured before d-doc2) then listQueue[1] (with both) keeps both held!
    listQueue[0]();
    await Promise.resolve(); await Promise.resolve();
    listQueue[1]();
    const [r1, r2] = await Promise.all([acq1, acq2]);
    assert.deepEqual([r1.state, r2.state], ["held", "held"], "concurrent acquire('doc1') + acquire('doc2') both settle as held");
    assert.ok(m2.held().includes("doc1") && m2.held().includes("doc2"), "both doc1 and doc2 remain held");
    assert.equal(m2Events.filter(e => e.type === "lost").length, 0, "concurrent acquires emit zero spurious lost events");
    deferLists = false;
    await m2.stop();

    // 2. beforeSave() overlapping an in-flight acquire(): beforeSave's refresh must see a remote lock on disk
    //    even while another doc's acquire() is mid-flight, and must not drop the acquiring doc.
    const bsSidecars = new Map(), bsWinBase = host("m-bs", "win-bs", 33, bsSidecars), bsPeer = host("m-bs", "peer-bs", 34, bsSidecars);
    let bsDefer = false;
    const bsQueue = [];
    const bsWin = {
      async list() {
        const snap = await bsWinBase.list();
        if (!bsDefer) return snap;
        return new Promise(resolve => { bsQueue.push(() => resolve(snap)); });
      },
      write: (k, d, m) => bsWinBase.write(k, d, m),
      remove: (k, f) => bsWinBase.remove(k, f)
    };
    const bsSession = folderSession("grant-bs");
    await withLockHost(bsWin, async () => {
      await select(bsSession);
      // Peer takes lock on "sheet" on disk right before beforeSave() overlaps with acquire("cold").
      await bsPeer.write("d-sheet", {kind: "edit", doc: "sheet", name: "Eve"}, "takeover");
      bsDefer = true;
      const savePromise = L.beforeSave(bsSession, new Set(["sheet"]));
      await Promise.resolve();
      const coldAcq = L.manager().acquire("cold");
      await Promise.resolve(); await Promise.resolve();
      assert.ok(bsQueue.length >= 1, "beforeSave refresh queued alongside acquire('cold')");
      while (bsQueue.length) { bsQueue.shift()(); await Promise.resolve(); await Promise.resolve(); }
      bsDefer = false;
      await assert.rejects(savePromise, /Eve holds the editing lock/, "beforeSave overlapping acquire() still detects remote lock on sheet");
      assert.equal((await coldAcq).state, "held", "acquire('cold') overlapping beforeSave() still finishes held");
    });
  }

  {
    // M11: Detached windows' tabs (WaffleProjectWindowClient.detachedTabs()) are included in shown()
    // so the main writer window acquires and keeps locks for documents open in detached windows.
    const detSidecars = new Map(), detWin = host("m-det", "win-det", 35, detSidecars);
    const detSession = folderSession("grant-det");
    const prevPWC = globalThis.WaffleProjectWindowClient;
    globalThis.WaffleProjectWindowClient = {detachedTabs: () => new Set(["cold"])};
    try {
      await withLockHost(detWin, async () => {
        await select(detSession);
        await Promise.resolve(); await Promise.resolve();
        const heldNow = L.manager().held();
        assert.ok(heldNow.includes("sheet") && heldNow.includes("cold"),
          "shown() includes detachedTabs() so detached document 'cold' is acquired alongside main window 'sheet': " + JSON.stringify(heldNow));
      });
    } finally {
      globalThis.WaffleProjectWindowClient = prevPWC;
    }
  }

  console.log("collab-lock: ok");
});
