"use strict";
// Document locking, presence, three-way region merge, and native folder wiring (collab-lock.js; Node + JSC).
const assert = require("node:assert/strict"), {loadApp, clone} = require("../support/project-test.cjs"); loadApp("collab-lock");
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
  for (let t = 0; t < 6; t++) { clock += HEARTBEAT; await B.m.tick(); } assert.ok(B.m.docState("board").stale && !B.m.blocked("board"), "stale after " + STALE + " ms");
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
  const aSidecars = new Map(), bSidecars = new Map(), calls = [], reads = [], listeners = new Map(), notice = [];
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
  L.attach({folderProject: () => current, currentId: () => "sheet", docById: id => current?.project.documents.find(d => d.id === id),
    panes: () => [], on(ev, fn) { listeners.set(ev, fn); }, info: m => notice.push(m), derive: fn => fn()});
  await L.enable(); assert.deepEqual([L.manager(), calls], [null, []]);
  await select(first, "not-the-session-grant"); await select(folderSession("readonly", true)); assert.deepEqual(calls, []);
  await select(first); const locked = L.manager(); assert.ok(locked); assert.match(L.guard("sheet"), /^Alice is editing /);
  await assert.rejects(L.beforeSave(first, new Set(["sheet"])), /Alice holds the editing lock/); await L.beforeSave(first, new Set(["cold"])); await L.synchronize("sheet", locked);
  assert.deepEqual([reads, first.project.documents.length], [["Visible.wsch"], 1]); let finish; slow = new Promise(resolve => { finish = resolve; });
  const oldReply = locked.refresh(), reopen = select(second); slow = null; finish(); await Promise.all([oldReply, reopen]);
  assert.ok(L.manager() !== locked && L.guard("sheet") === "" && await L.take("sheet", {}, locked) === null); await select(null); await L.disable();
  assert.ok(L.manager() === null && !notice.some(m => /Could not lock/.test(m))); console.log("collab-lock: ok");
});
