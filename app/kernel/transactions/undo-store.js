"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../geometry/copper.js");
if (!globalThis.WaffleJournal && typeof require === "function") require("../journal/journal.js");
// Delta-based undo/redo history, branches, saved moments, and budget management (app/kernel/transactions/undo-store.js).
globalThis.WaffleUndoStore = (() => {
  const MAX_STEPS = 500, MAX_BRANCHES = 8, G = globalThis, Host = G.WaffleKernelHost, now = () => Date.now();
  function followed(key, fallback) {
    let known = false, value, seenVer = -1;
    Host.when("prefs", P => { seenVer = Host.version("prefs"); if (typeof P?.on !== "function") { known = false; return; } known = true; value = Host.pref(key, fallback); }, "undo-pref-" + key);
    Host.onPref(key, e => { if (e?.key === key) { known = true; value = e.value ?? fallback; seenVer = Host.version("prefs"); } }, "undo-pref-on-" + key);
    return () => (known && seenVer === Host.version("prefs") ? value : Host.pref(key, fallback));
  }
  const budgetMB = followed("history.undoBudgetMB", 64), verifyHints = followed("history.verifyHints", false);
  const budget = () => Math.max(4, +budgetMB() || 64) * 1048576, strict = () => G.ATRIUM_UNDO_VERIFY ?? G.process?.env?.ATRIUM_UNDO_VERIFY ?? verifyHints();
  const listeners = new Set(), authoredListeners = new Set(); let sched = null;
  function scheduler(next) { const prev = sched; if (arguments.length) sched = next && typeof next.idle === "function" && typeof next.cancel === "function" ? next : null; return prev; }
  const emit = () => { for (const f of listeners) try { f(); } catch (e) { G.console?.error?.(e); } };
  const state = () => ({J: null, H: null, F: null, branches: [], seq: 0, disposed: false, liveAct: null, action: null, liveFrom: -1, liveState: null, motionSince: null, motionEnd: 0,
    logBytes: 0, logCopper: null, lastDropped: undefined, trimOwed: null, rejecting: 0, timer: 0, touchIdle: null, touchSched: null, warm: false, warming: null, warmSched: null, owedHash: null, framed: false, verified: 0, mismatch: 0, lifted: new WeakSet(), legacyMade: false});

  const countCopper = (S, a, r, d, redo) => { for (const c of S.J.coppersOf(r, redo)) S.J.pourSizes(c, (run, n) => { const k = (a.refs.get(run) || 0) + d; if (k > 0) a.refs.set(run, k); else a.refs.delete(run); if (d > 0 && k === 1) a.bytes += n; else if (d < 0 && k === 0) a.bytes -= n; }); };
  const logHeld = S => { const {J} = S, a = S.logCopper ??= {to: J.start(), refs: new Map(), bytes: 0}, end = J.end();
    for (let i = Math.max(J.start(), a.to); i < end; i++) countCopper(S, a, J.recordAt(i), 1);
    a.to = end; return a; };
  const logReleases = (S, from, recs, cut) => { const a = S.logCopper; if (!a) return;
    for (let i = 0; i < recs.length && from + i < a.to; i++) countCopper(S, a, recs[i], -1);
    if (cut) a.to = Math.min(a.to, from); };
  const branchRecs = br => [...(br.ancestry || []), ...br.trees.flatMap(t => t.recs || [])], recsBytes = (S, recs) => recs.reduce((a, r) => a + S.J.weigh(r), 0);
  const coppersIn = (S, recs) => { const l = []; for (const r of recs) for (const c of S.J.coppersOf(r, true)) l.push(c); return l; };
  function copperHeld(S) {
    const {J} = S, kept = logHeld(S), more = new Map(), bump = (c, d) => J.pourSizes(c, (run, n) => { const k = (more.get(run)?.[0] || 0) + d; if (k > 0) more.set(run, [k, n]); else more.delete(run); });
    if (S.F) for (const f of S.F) if (f.recs) for (const c of f.coppers ??= coppersIn(S, f.recs)) bump(c, 1);
    for (const br of S.branches) for (const c of br.coppers ??= coppersIn(S, branchRecs(br))) bump(c, 1);
    return {get bytes() { let b = kept.bytes; for (const [run, e] of more) if (!kept.refs.has(run)) b += e[1];
        return b; }, drop: recs => { for (const r of recs || []) for (const c of J.coppersOf(r, true)) bump(c, -1); }};
  }
  function copperCounted(S) {
    const a = {refs: new Map(), bytes: 0};
    for (const r of S.J.records()) countCopper(S, a, r, 1);
    for (const r of [...(S.F || []).flatMap(f => f.recs || []), ...S.branches.flatMap(branchRecs)]) countCopper(S, a, r, 1, true);
    return a.bytes;
  }
  const recordBytes = S => { let b = S.logBytes; if (S.F) for (const f of S.F) if (f.recs) b += f.bytes ??= recsBytes(S, f.recs); for (const br of S.branches) b += br.bytes; return b; };
  const clearTouchIdle = S => { if (S.touchIdle == null) return; const id = S.touchIdle, s = S.touchSched; S.touchIdle = S.touchSched = null; s?.cancel(id); };
  function recordSoon(S) {
    if (S.timer || typeof setTimeout !== "function") return;
    let ran = false; const finish = fromIdle => { ran = true; G.clearTimeout?.(S.timer); S.timer = 0;
      if (fromIdle) S.touchIdle = S.touchSched = null; else clearTouchIdle(S); S.J.syncWaiting(); };
    if (!sched) { S.timer = setTimeout(() => finish(false), 30); return; }
    const h = sched.idle(() => finish(true), {timeout: 400}); if (ran) return;
    if (h != null) { S.touchIdle = h; S.touchSched = sched; } S.timer = setTimeout(() => finish(false), 400);
  }
  const prime = (S, d) => { const ok = S.J.prime(d); if (ok) S.warm = true; return ok; };
  function warmLater(S) {
    S.warm = false; if (S.warming != null || typeof setTimeout !== "function") return;
    let ran = false; const I = sched, step = d => { ran = true; S.warming = S.warmSched = null;
      if (d?.didTimeout) { const clock = () => G.performance?.now?.() ?? Date.now(), end = clock() + 4;
        d = {timeRemaining: () => end - clock()}; } if (S.J.node() && !S.warm && !prime(S, d)) warmLater(S); };
    const h = I ? I.idle(step, {timeout: 4000}) : setTimeout(() => step({timeRemaining: () => 8}), 50);
    if (!ran && h != null) { S.warming = h; S.warmSched = I; }
  }
  const cancelTimers = S => { G.clearTimeout?.(S.timer); S.timer = 0; clearTouchIdle(S); if (S.warming != null) { const id = S.warming, s = S.warmSched;
      S.warming = S.warmSched = null; if (s) s.cancel(id); else G.clearTimeout?.(id); } };
  const markHash = S => (S.warm ? S.J.rootHash() : null);
  const compareHash = (S, st) => { S.verified++; const h = S.J.rootHash(); if (h === st.hash) return;
    S.mismatch++; const msg = "undo: the restored project differs from the saved state (hash " + h + " ≠ " + st.hash + ")";
    if (strict() === "throw") throw Error(msg); G.console?.error?.(msg); };
  const checkHash = (S, st) => { const {J} = S; if (!S.warm || st?.hash == null || !J.node() || st.diskEpoch !== J.diskEpoch()) return;
    if (S.framed && !strict()) S.owedHash = {state: st, root: J.node(), gen: J.shadowGen()};
    else compareHash(S, st); };
  const settleHash = S => { const o = S.owedHash, {J} = S; S.owedHash = null;
    if (o && o.root === J.node() && o.gen === J.shadowGen() && S.warm && o.state.diskEpoch === J.diskEpoch()) compareHash(S, o.state); };
  const authored = (S, out, dir, restored = false) => { if (S.rejecting || !out.length || !authoredListeners.size) return;
    for (const fn of authoredListeners) try { fn(out, dir, S.J.node()?.ref, S.liveAct?.action, restored); } catch (e) { G.console?.error?.(e); } };
  const replay = (S, recs, dir, held) => { S.J.run(recs, dir, held); authored(S, recs, dir, true); };
  function cutTo(S, pos) {
    const from = Math.max(S.J.start(), pos), recs = S.J.cut(from); logReleases(S, from, recs, true);
    for (const br of S.branches) if (br.anchor > pos) { const anc = recs.slice(0, br.anchor - pos);
      br.ancestry = anc.concat(br.ancestry); br.coppers = undefined; br.bytes += recsBytes(S, anc);
      br.anchor = pos; br.fork.pos = undefined; }
    replay(S, recs, -1); S.logBytes -= recsBytes(S, recs); return recs;
  }
  const append = (S, recs, held) => { replay(S, recs, 1, held); S.logBytes += recsBytes(S, recs); S.J.extend(recs); };
  const keepMark = (S, held) => { if (held && held.pos < S.J.start()) { held.pos = S.J.start(); held.hash = null; } };
  const reconcile = (S, project, fn, options) => { const out = S.J.reconcile(project, fn, options, !S.H && !S.F);
    if (!out) return 0; const lost = yieldTo(S, out); keepMark(S, options?.held); return lost; };
  const inLibrary = r => !r.node?.doc && r.node?.path === "library", ofLibrary = r => r.t === "s" && inLibrary(r);
  function touches(S, r) {
    if (r.t === "r") return [""];
    const at = (r.node.doc ? "/documents/" + r.node.doc.ref.id : "") + (r.node.path && "/" + r.node.path.replaceAll(".", "/"));
    if (r.t === "k") return r.before === r.after ? [] : [at + "/" + r.key];
    // Of an element that only moved, its place: a step inside it still undoes.
    const all = S.J.elements(r), [was, is] = r.t === "s" ? [r.removed, r.inserted].map(ops => new Map(ops.map(op => [op[1], op[2]]))) : [];
    const place = e => was?.has(e) && is.has(e) && was.get(e) === is.get(e) ? "/order" : "";
    return all.every(e => e?.id != null) ? all.map(e => at + "/" + e.id + place(e)) : [at];
  }
  function yieldTo(S, out) {
    const {J, H, F, branches} = S, log = J.records(), base = J.start();
    const hit = new Set(), over = new Set(), held = new Set(), came = new Set(), up = p => p.slice(0, p.lastIndexOf("/"));
    for (const r of out) {
      for (const path of touches(S, r)) { hit.add(path); for (let p = path; p;) over.add(p = up(p)); }
      for (const e of r.t === "s" ? r.inserted.map(op => op[1]) : J.elements(r)) { if (ofLibrary(r)) { held.add(e?.id);
          came.add(e?.id); } for (const item of e?.items || [e]) if (item?.kind === "part") held.add(item.def); }
    }
    for (const r of out) if (ofLibrary(r)) for (const op of r.removed) { held.delete(op[1]?.id); came.delete(op[1]?.id); }
    const other = new Set();
    if (held.size) {
      const sides = r => (r.t === "e" ? [[r.ref], [r.ref]] : [r.removed, r.inserted].map(ops => ops.map(op => op[1]))).map(l => new Map(l.filter(e => held.has(e?.id)).map(e => [e.id, e])));
      const follow = (defs, r, dir) => { if (!inLibrary(r)) return defs; const [from, to] = dir > 0 ? sides(r) : sides(r).reverse(), next = new Map(defs);
        for (const id of [...from.keys(), ...to.keys()]) if (defs.has(id)) { if (defs.get(id) && defs.get(id) !== (from.get(id) || to.get(id))) other.add(r);
          next.set(id, to.get(id) || from.get(id)); } return next; };
      const along = (defs, recs) => recs.reduce((d, r) => follow(d, r, 1), defs), redo = (F || []).slice().reverse().flatMap(s => s.recs || []);
      let defs = new Map(J.libraryRefs().filter(e => held.has(e?.id)).map(e => [e.id, came.has(e.id) ? null : e]));
      along(defs, redo);
      for (let i = log.length; i >= 0; i--) { for (const br of branches) if (br.anchor === base + i) along(defs, branchRecs(br)); if (i) defs = follow(defs, log[i - 1], -1); }
      for (const r of [log, redo, ...branches.map(branchRecs)].flat()) if (ofLibrary(r)) { const [was, is] = sides(r), own = op => !held.has(op[1]?.id) || was.has(op[1].id) && is.has(op[1].id);
        if (was.size || is.size) { r.removed = r.removed.filter(own); r.inserted = r.inserted.filter(own);
          J.markLibraryShared(); } }
    }
    const taken = path => { if (hit.has("") || over.has(path)) return true; for (let p = path; p; p = up(p)) if (hit.has(p)) return true; return false; };
    const clash = r => hit.has("") || other.has(r) || touches(S, r).some(taken), at = log.findLastIndex(clash) + 1, drop = (l, n) => l?.splice(0, n).length || 0;
    let lost = 0;
    if (at) { lost = drop(H, H?.filter(s => s.pos < base + at).length); dropBefore(S, H?.length ? H[0].pos : base + at); }
    lost += drop(F, F && F.findLastIndex(s => s.recs?.some(clash)) + 1);
    for (let i = branches.length - 1; i >= 0; i--) if (branchRecs(branches[i]).some(clash)) branches.splice(i, 1);
    if (lost) { S.liveState = null; emit(); }
    return lost;
  }
  function mark(S, project, meta = {}) {
    const {J} = S; J.syncTold(project); J.opened();
    if (!J.node()) { S.legacyMade = true; return {project: JSON.stringify(project), ...meta}; }
    return {id: ++S.seq, pos: J.end(), current: meta.current, selected: meta.selected, ids: meta.ids, fileSession: meta.fileSession, imports: meta.imports, projectEpoch: meta.projectEpoch, draft: meta.draft, act: S.liveAct, time: now(), diskEpoch: J.diskEpoch(), libraryEpoch: J.libraryVersion(), hash: markHash(S)};
  }
  const compareAll = (S, here) => { const {J} = S; if (J.compareAll() && here) { here.pos = J.end(); here.hash = markHash(S); here.libraryEpoch = J.libraryVersion(); } };
  const trimLater = (S, h) => { if (S.framed && !strict()) S.trimOwed = h; else trim(S, h); };
  const trimNow = S => { const h = S.trimOwed; S.trimOwed = null; if (h && h === S.H) trim(S, h); };
  function dropBefore(S, pos, copper) {
    const {J, branches} = S, from = J.start(); if (!(pos > from)) return;
    const gone = J.records(from, pos); if (gone.length) S.lastDropped = gone.at(-1);
    S.logBytes -= recsBytes(S, gone); logReleases(S, from, gone); J.dropFirst(gone.length);
    for (let i = branches.length - 1; i >= 0; i--) if (branches[i].anchor < J.start()) { const [br] = branches.splice(i, 1); copper?.drop(branchRecs(br)); }
  }
  function trim(S, history) {
    const {J, branches} = S; while (history.length > MAX_STEPS) history.shift();
    const max = budget(), copper = copperHeld(S), over = () => recordBytes(S) + copper.bytes > max;
    while (over() && branches.length) copper.drop(branchRecs(branches.shift()));
    while (over() && history.length > 1) { history.shift(); dropBefore(S, history[0].pos, copper); }
    dropBefore(S, history.length ? history[0].pos : S.F?.length && S.liveFrom >= J.start() ? S.liveFrom : J.end(), copper);
  }
  function seal(S, history, future, read, held) {
    const {J, branches} = S, synced = read === "synced";
    if (read && !synced) J.addScope(read);
    const canSkipCompare = synced && !J.uncompared() && !history.length && !future.length && !branches.length && !S.H?.length && !S.F?.length;
    if (held) J.sync(undefined, held);
    else if (canSkipCompare) { J.syncTold(); J.markCompared(); }
    else compareAll(S);
    history.length = future.length = 0; const copper = copperHeld(S);
    while (branches.length) copper.drop(branchRecs(branches.shift()));
    dropBefore(S, J.end(), copper); keepMark(S, held); emit();
  }
  const retainBranch = (S, fork, trees) => { S.branches.push({id: "b" + ++S.seq, time: now(), fork: {...fork, id: ++S.seq, fork: true}, anchor: fork.pos, ancestry: [], trees, bytes: trees.reduce((sum, t) => sum + (t.bytes ??= recsBytes(S, t.recs)), 0)});
    while (S.branches.length > MAX_BRANCHES) S.branches.shift(); };
  const fork = (S, future, keep) => { if (!future.length) return; const trees = future.slice().reverse();
    future.length = 0; if (keep && S.liveFrom >= S.J.start() && trees.every(t => t.recs)) retainBranch(S, {pos: S.liveFrom, time: now(), act: null}, trees); };
  function checkpoint(S, history, future, st, label) {
    if (history.length) trimNow(S); S.H = history; S.F = future; history.push(st); lift(S, history, future); fork(S, future, true);
    S.liveAct = {label: label || "", action: S.action && now() - S.action.at < 120000 ? S.action.id : "", time: now(), id: ++S.seq};
    S.liveFrom = -1; trimLater(S, history); emit();
  }
  const done = (S, history) => { trimLater(S, history); S.J.restored(); emit(); };
  function jump(S, history, future, here, n) {
    const {J} = S; trimNow(S); S.H = history; S.F = future; lift(S, history, future); compareAll(S, here); S.motionSince = J.position();
    if (n < 0) {
      const k = Math.min(-n || 1, history.length); if (!k) return null;
      const target = history[history.length - k], above = future.at(-1);
      if (above && S.liveFrom >= J.start() && S.liveFrom < J.end()) { above.recs = J.records(S.liveFrom).reverse().map(J.invert).concat(above.recs); above.bytes = above.coppers = undefined; }
      let top = J.end(); here.pos = undefined; const moved = [here, ...history.splice(history.length - k + 1).reverse()]; history.pop();
      const recs = cutTo(S, target.pos); S.motionEnd = J.position();
      moved.forEach((s, idx) => { const from = moved[idx + 1]?.pos ?? target.pos; s.recs = recs.slice(from - target.pos, top - target.pos); s.bytes = s.coppers = s.pos = undefined; top = from; future.push(s); });
      S.liveFrom = J.end(); S.liveAct = target.act; target.pos = undefined; checkHash(S, target); done(S, history); return target;
    }
    const k = Math.min(n, future.length); if (!k) return null;
    if (S.liveFrom >= J.start() && S.liveFrom < J.end()) { cutTo(S, S.liveFrom); here.hash = markHash(S); }
    here.pos = J.end(); history.push(here); let t = null, at = J.end(); const all = [];
    for (let i = 0; i < k; i++) { t = future.pop(); for (const r of t.recs) all.push(r); at += t.recs.length;
      if (i < k - 1) { t.pos = at; history.push(t); } t.recs = t.bytes = t.coppers = undefined; }
    append(S, all); S.motionEnd = J.position(); S.liveFrom = J.end(); S.liveAct = t.act; checkHash(S, t); done(S, history); return t;
  }
  function adopt(S, history, future, here, tip, label) {
    S.H = history; S.F = future; if (!S.branches.some(b => b.trees.includes(tip))) return null;
    compareAll(S, here); const path = pathTo(S, tip); if (!path) return null;
    checkpoint(S, history, future, here, label || "Switch to branch");
    S.liveAct.branch = true; S.motionSince = S.J.position(); append(S, path.back.map(S.J.invert).concat(path.forward)); S.motionEnd = S.J.position(); done(S, history);
    return {current: tip.current, selected: tip.selected, ids: tip.ids, fileSession: here.fileSession, imports: here.imports, projectEpoch: tip.projectEpoch, draft: tip.draft, act: S.liveAct};
  }
  function jumpDocuments(S, history, future, n) {
    const {J} = S; J.syncTold(); if (!J.node() || !n) return !J.node() ? null : new Set();
    if (n < 0) {
      const k = Math.min(-n, history?.length || 0); if (!k) return new Set();
      for (let i = history.length - k; i < history.length; i++) if (history[i]?.project != null) return null;
      const target = history[history.length - k], path = pathTo(S, target);
      return path ? J.changedDocuments(path) : null;
    }
    const k = Math.min(n, future?.length || 0); if (!k) return new Set();
    const back = S.liveFrom >= J.start() && S.liveFrom < J.end() ? J.records(S.liveFrom, J.end()).reverse() : [], forward = [];
    for (let i = future.length - 1; i >= future.length - k; i--) {
      const step = future[i]; if (!step || step.project != null || !Array.isArray(step.recs)) return null;
      for (const r of step.recs) forward.push(r);
    }
    return J.changedDocuments({back, forward});
  }
  function adoptDocuments(S, tip) {
    const {J} = S; J.syncTold(); if (!J.node() || !tip || !S.branches.some(b => b.trees.includes(tip))) return null;
    const path = pathTo(S, tip); return path ? J.changedDocuments(path) : null;
  }
  function rollback(S, st, hint) {
    const {J} = S; if (J.node()) J.hinted(hint); J.sync(); if (!hint) J.markCompared(); S.motionSince = null;
    if (st.project != null) { if (!J.node()) return JSON.parse(st.project);
      append(S, [{t: "r", before: J.node(), after: J.capture(JSON.parse(st.project), J.node())}], false);
      return J.node().ref; }
    if (st.pos >= J.start() && st.pos <= J.end()) cutTo(S, st.pos); return J.node().ref;
  }
  const reject = (S, st) => { S.rejecting++; try { return rollback(S, st); } finally { S.rejecting--; } }, discard = (_S, f) => { f.length = 0; };
  function lift(S, history, future) {
    const {J} = S; if (!S.legacyMade && S.lifted.has(history) && S.lifted.has(future)) return;
    if (S.legacyMade) S.lifted = new WeakSet(); S.legacyMade = false;
    const old = history.filter(s => s.project != null); if (!old.length && !future.some(s => s.project != null)) { S.lifted.add(history); S.lifted.add(future); return; }
    J.sync(); if (!J.node()) return;
    const first = J.records().find(r => r.t === "r")?.before ?? J.node(), nodes = old.map(s => J.capture(JSON.parse(s.project), first));
    const recs = nodes.map((nd, i) => ({t: "r", before: nd, after: nodes[i + 1] || first})); J.prepend(recs); S.logCopper = null; S.logBytes += recsBytes(S, recs);
    const whole = s => ({current: s.current, selected: s.selected, ids: s.ids, fileSession: s.fileSession, imports: s.imports, projectEpoch: s.projectEpoch, draft: s.draft, act: null, time: now()});
    let k = 0; for (let i = 0; i < history.length; i++) if (history[i].project != null) history[i] = {id: ++S.seq, pos: J.start() + k++, ...whole(history[i])};
    if (future.some(s => s.project != null)) { let below = J.node(); S.liveFrom = J.end();
      for (let i = future.length - 1; i >= 0; i--) { const s = future[i]; if (s.project == null) continue;
        const nd = J.capture(JSON.parse(s.project), below); future[i] = {id: ++S.seq, recs: [{t: "r", before: below, after: nd}], ...whole(s)};
        below = nd; } }
  }
  const live = (S, rev) => (!S.liveState || S.liveState.rev !== rev || rev === undefined ? (S.liveState = {id: ++S.seq, live: true, rev, time: S.liveAct?.time || now(), act: S.liveAct}) : S.liveState);
  const timeline = (S, host) => { const {history, future} = host.undoSteps(), current = live(S, host.revision?.()), list = [...history, current, ...future.slice().reverse()], alt = S.branches.slice();
    return {history, future, current, list, at: history.length, branches: alt, has: m => list.includes(m) || alt.some(b => b.fork === m || b.trees.includes(m))}; };
  const recordsOf = (S, a, b) => { if (!b) return []; if (b.recs) return b.recs; const {J} = S;
    J.sync(); const from = a?.pos ?? (a?.recs ? J.end() : J.start()), to = b.live ? J.end() : b.pos;
    return from == null || to == null || from < J.start() ? [] : J.records(from, to); };
  const changes = (S, a, b) => S.J.describe(recordsOf(S, a, b)), changeSummary = (S, a, b) => { const r = recordsOf(S, a, b);
    return {rows: S.J.describe(r, true), details: () => S.J.describe(r)}; };
  function pathTo(S, s) {
    if (!s || s.live) return {back: [], forward: []};
    const {J, F} = S; let pos = s.pos, forward = [];
    if (s.recs || s.fork) {
      const fi = F?.indexOf(s) ?? -1;
      if (fi >= 0) { pos = S.liveFrom >= J.start() ? S.liveFrom : J.end(); for (let i = F.length - 1; i >= fi; i--) forward = forward.concat(F[i].recs); }
      else { const br = S.branches.find(b => b.fork === s || b.trees.includes(s)); if (!br) return null;
        pos = br.anchor; forward = br.ancestry; if (s !== br.fork) for (const t of br.trees) { forward = forward.concat(t.recs);
          if (t === s) break; } }
    }
    return !Number.isInteger(pos) || pos < J.start() || pos > J.end() ? null : {back: J.records(pos).reverse(), forward};
  }
  const recordBefore = (S, pos) => (pos > S.J.start() ? S.J.recordAt(pos - 1) : pos === S.J.start() ? S.lastDropped : null);
  const reviewMark = (S, p) => ({...mark(S, p), lastRecord: recordBefore(S, S.J.end())});
  const sinceReview = (S, s) => { const {J} = S; J.sync(); return s.diskEpoch !== J.diskEpoch() || s.pos > J.end() || recordBefore(S, s.pos) !== s.lastRecord ? null : J.records(s.pos); };
  const savedMark = (S, p) => { const {J} = S; J.sync(p); const serial = J.shadowSerial();
    return serial ? {serial, pos: J.end(), last: recordBefore(S, J.end()), diskEpoch: J.diskEpoch()} : null; };
  function savedPath(S, m) {
    const {J, F} = S; J.sync();
    if (!m || !J.node() || J.shadowSerial() !== m.serial || m.diskEpoch !== J.diskEpoch()) return null;
    if (m.pos >= J.start() && m.pos <= J.end() && recordBefore(S, m.pos) === m.last) return {back: J.records(m.pos).reverse(), forward: []};
    if (m.last === undefined) return null;
    const logAt = J.records().lastIndexOf(m.last); if (logAt >= 0) return {back: J.records(J.start() + logAt + 1).reverse(), forward: []};
    const lines = [];
    if (F?.length && S.liveFrom >= J.start()) { const recs = []; for (let i = F.length - 1; i >= 0 && F[i].recs; i--) for (const r of F[i].recs) recs.push(r); lines.push([S.liveFrom, recs]); }
    for (const br of S.branches) lines.push([br.anchor, branchRecs(br)]);
    for (const [from, recs] of lines) if (from >= J.start() && from <= J.end()) { const j = m.pos - from - 1, at = j >= 0 && j < recs.length && recs[j] === m.last ? j : recs.indexOf(m.last);
      if (at >= 0) return {back: J.records(from).reverse(), forward: recs.slice(0, at + 1)}; }
    return null;
  }
  const savedChanges = (S, m) => { const p = savedPath(S, m); return p && S.J.changedDocuments(p); }, savedView = (S, m) => { const p = savedPath(S, m); return p && S.J.read(p); };
  const outsideSince = (S, m) => { const {J} = S; J.sync();
    if (!m || J.shadowSerial() !== m.serial || m.diskEpoch === J.diskEpoch() || m.pos > J.end() || m.pos >= J.start() && recordBefore(S, m.pos) !== m.last) return null;
    const from = Math.max(m.pos, J.start()); return {project: J.read({back: J.records(from).reverse(), forward: []}).project(), cursor: J.cursorAt(from)}; };
  const readState = (S, s, libOnly) => { S.J.sync(); const p = pathTo(S, s); return p && S.J.read(p, libOnly); }, viewState = (S, s) => readState(S, s, false);
  const libraryAt = (S, s) => { S.J.sync(); return s?.live || s?.libraryEpoch === S.J.libraryVersion() ? S.J.node()?.ref.library : readState(S, s, true)?.library(); };
  const project = (S, s) => { const v = viewState(S, s); return v ? JSON.parse(JSON.stringify(v.project())) : null; };
  function preserveLine(S, s, history, here) {
    const {J} = S; J.sync();
    const alt = S.branches.find(b => b.trees.includes(s)), anchor = history.includes(s) ? s : alt && history.findLast(m => m.pos === alt.anchor), i = history.indexOf(anchor);
    if (!Number.isInteger(anchor?.pos) || i < 0 || anchor.pos < J.start() || anchor.pos >= here.pos) return false;
    const trees = []; let pos = anchor.pos;
    for (const next of [...history.slice(i + 1), here]) { const stop = next.pos ?? J.end(), recs = J.records(pos, stop);
      trees.push({...next, id: ++S.seq, pos: undefined, recs, bytes: recsBytes(S, recs)});
      pos = stop; }
    retainBranch(S, anchor, trees); trim(S, S.H || history); emit(); return true;
  }
  function motion(S, doc, limit) {
    const since = S.motionSince; S.motionSince = null; if (!doc || since == null || S.motionEnd - since > limit) return null;
    const touched = new Map();
    for (const [owner, item, before, present] of S.J.entries(since, S.motionEnd) || []) if (owner === doc) { const existed = before !== undefined, edited = existed && present, st = touched.get(item);
      if (st) { st.present = present; st.edited ||= edited; } else touched.set(item, {existed, present, edited}); }
    const changed = [], removed = [];
    for (const [item, st] of touched) { if (st.present && (!st.existed || st.edited)) changed.push(item); else if (!st.present && st.existed) removed.push(item); }
    return changed.length || removed.length ? {changed, removed} : null;
  }
  const unchanged = (S, m, proj, hint) => (!m || m.pos == null ? false : (S.J.hinted(hint), S.J.sync(proj), changes(S, m, {live: true}).every(c => !c.replaced && !c.docAdded && !c.docRemoved && !c.keys?.length && !c.added?.length && !c.removed?.length && (c.modified || []).every(([a, b]) => JSON.stringify(a) === JSON.stringify(b)))));
  const pause = (S, p) => { trimNow(S); S.J.pause(p); cancelTimers(S); S.motionSince = null; };
  const activate = S => { cancelTimers(S); S.J.activate(); S.trimOwed = S.motionSince = null; if (S.J.node() && !S.warm) warmLater(S); emit(); };
  const forgetSteps = S => { S.owedHash = S.trimOwed = S.logCopper = S.liveAct = S.H = S.F = S.motionSince = S.liveState = null;
    S.lifted = new WeakSet(); S.framed = S.warm = false; S.lastDropped = undefined; S.logBytes = 0;
    S.liveFrom = -1; cancelTimers(S); S.branches.length = 0; };
  const reset = (S, verified = null) => { S.verified = S.mismatch = 0; forgetSteps(S); S.J.reset(verified); emit(); };
  const stats = S => { const history = recordBytes(S) + copperHeld(S).bytes, shadow = S.J.shadowBytes();
    return {bytes: history + shadow, history, budget: budget(), records: S.J.end() - S.J.start(), branches: S.branches.length, shadow, verified: S.verified, mismatch: S.mismatch, warm: S.warm}; };

  function createInstance() {
    const S = state(), J = S.J = WaffleJournal.create({verify: strict,
      isDerived: k => !!G.WaffleCopper?.isDerived(k),
      authoredDrawing: d => G.WaffleCopper ? G.WaffleCopper.authoredDrawing(d) : d,
      hasStaticArtwork: d => !!G.WaffleCopper?.hasStaticArtwork(d),
      pours: () => G.WafflePCBPours, tables: () => G.WaffleTableData,
      wireStretch: i => G.Waffle?.wireStretchState?.(i), restoreWireStretch: (i, st) => G.Waffle?.restoreWireStretch?.(i, st),
      waiting: () => recordSoon(S), recording() { G.clearTimeout?.(S.timer); S.timer = 0; clearTouchIdle(S); },
      captured(first) { warmLater(S); if (first && S.H) lift(S, S.H, S.F || []); }, weigh: r => { S.logBytes += recsBytes(S, r); }, recorded: r => authored(S, r, 1)});
    const api = {journal: J.api}, calls = {mark, checkpoint, jump, jumpDocuments, adopt, adoptDocuments, rollback, reject, seal, reconcile, changes, changeSummary, unchanged, live, timeline, project, viewState, libraryAt, reviewMark, sinceReview, savedMark, savedChanges, savedView, outsideSince, preserveLine, motion, reset, stats, discard, fork: discard,
      action: (S, id) => { S.action = id ? {id: String(id), at: now()} : null; }, current: S => S.liveAct, branches: S => S.branches.slice(),
      copperBytes: (S, fresh) => (fresh ? copperCounted(S) : copperHeld(S).bytes), prime: S => prime(S, null),
      prepareMark(S) { S.framed = true; trimNow(S); if (J.node() && S.warm && !J.noted()) { settleHash(S); J.rootHash(); } }};
    for (const k of Object.keys(calls)) api[k] = (a, b, c, d, e) => { J.settleLater(); return calls[k](S, a, b, c, d, e); };
    api.pause = p => pause(S, p); api.activate = () => activate(S); api.isDisposed = () => S.disposed;
    api.dispose = () => { if (S.disposed) return; S.disposed = true; forgetSteps(S); J.dispose(); if (active === api) front(createInstance()); };
    return Object.freeze(api);
  }
  let active; const front = next => { active = next; WaffleJournal.use(next.journal); }; front(createInstance());
  function use(next, verifiedProject = null) {
    if (next?.isDisposed()) next = null;
    const stands = next && next === active; if (!stands) { active.pause(active.journal.root()); front(next || createInstance()); }
    const {journal} = active;
    if (verifiedProject !== null && !journal.root() && !journal.isCleanFolder(verifiedProject)) active.reset(verifiedProject);
    else if (!stands) active.activate();
    return active;
  }
  const facade = {create: createInstance, use, scheduler, currentInstance: () => active, onAuthored: fn => { authoredListeners.add(fn);
      return () => authoredListeners.delete(fn); }, on: f => { listeners.add(f); return () => listeners.delete(f); }, limits: Object.freeze({MAX_STEPS, MAX_BRANCHES})};
  for (const k of Object.keys(active)) if (!(k in facade) && typeof active[k] === "function") facade[k] = (...a) => active[k](...a);
  return Object.freeze(facade);
})();
