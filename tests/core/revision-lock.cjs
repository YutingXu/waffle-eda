"use strict";
// Edit lock on a released revision (WaffleRevisionRecord) and proposal commit (WaffleProposal).
const {assert, appFile, load, suite, throwsAll, withGlobals, withFakeLazy, docOf} = require("../support/kernel-test.cjs");
load("model", "parts", "source-file", "format-2-codec", "format-2-upgrades", "format-2-units",
  "format-2-values", "format-2-model", "revision-store", "proposal", "commit", "headless-keeper", "atrium-api");
const A = Waffle, R = WaffleRevisionRecord, S = WaffleRevisionStore, P = WaffleProposal, eq = assert.deepEqual, {test, finish} = suite("revision-lock");
const date = new Date(Date.UTC(2026, 10, 19, 12, 0, 0)), checks = [{id: "drc", status: "pass"}];
const READ_ONLY = {message: "Rev A is released and read-only. Start a new revision to edit it.", quiet: true};
const ed = {validate: A.validate, edit: fn => fn()}, nt = {validate: A.validate, trial: false};
const draft = () => { const p = WaffleParts.example(); S.start(p, {date}); return p; }, released = () => { const p = draft(); S.freeze(p, {date}); return p; };
const track = p => docOf(p, "pcb").items.find(i => i.kind === "track"), part = p => docOf(p, "schematic").items.find(i => i.kind === "part");
const build = (p, fn) => { const a = A.clone(p); fn(a); return P.build(p, a, {allowV1: false, tool: "test", summary: "Test"}).proposal; };
const widen = p => build(p, q => { track(q).width += 0.1; }), release = p => build(p, q => S.freeze(q, {date, checks}));

test("locked states, allow scoping, commit refusal, applyChecked/prepare/applyReviewed & chunk rollback", () => {
  const p = WaffleParts.example(), s0 = R.locked(p); S.start(p, {date}); const s1 = R.locked(p); S.freeze(p, {date}); const s2 = R.locked(p); S.setStatus(p, "A", "obsolete");
  eq([s0, s1, s2, R.locked(p), R.locked({revision: " A "}), R.locked({revision: {letter: "A", status: "approved"}})], [false, false, true, true, false, true]);
  const rel = released(), other = released(), copy = A.clone(rel); assert.equal(R.blocked(rel), true);
  assert.equal(R.allow(() => {
    eq([R.blocked(rel), R.blocked(copy), R.blocked(other)], [false, true, true]); R.allow(() => assert.equal(R.blocked(rel), true), other); assert.equal(R.blocked(rel), false); return "value";
  }, rel), "value");
  assert.throws(() => R.allow(() => { throw Error("failed"); }, rel), /failed/);
  let ran = false, error; try { R.commit(rel, () => { ran = true; }); } catch (e) { error = e; }
  eq([R.blocked(rel), R.blocked(draft()), ran, R.refused(error), R.refused(Object.assign(Error(error.message), {quiet: true})),
    R.allow(() => R.commit(rel, () => "kept"), rel), R.commit(draft(), () => "kept")], [true, false, false, true, false, "kept", "kept"]);
  for (const [fn, expectLocked] of [[q => S.freeze(q, {date}), true], [q => { S.freeze(q, {date}); S.newFrom(q, null, {date}); }, false]]) {
    const q = draft(), r = draft(); assert.throws(() => R.commit(q, () => fn(q)), READ_ONLY);
    R.allow(() => R.commit(r, () => fn(r)), r); eq([R.locked(r), S.list(r).map(e => e.letter + ":" + e.status)], [expectLocked, ["A:released"]]);
  }
  for (const project of [released(), draft()]) {
    const notices = [], h = WaffleAPI.headless(A.clone(project), {info: m => notices.push(m)});
    const prop = R.locked(project) ? widen(project) : build(project, q => { S.freeze(q, {date, checks}); S.newFrom(q, null, {date}); });
    eq([P.applyChecked(h.project, prop, {validate: A.validate, edit: fn => h.host.edit(fn)}), notices, h.steps, h.project.revisions ?? []], [0, [READ_ONLY.message], [], project.revisions ?? []]);
  }
  const width = track(rel).width, prop = widen(rel), via = {id: A.id(), kind: "via", x: 1, y: 1, diameter: 0.6, drill: 0.3, layer: "Multi", net: "GND"}; let kept = false;
  const staged = P.prepare(rel, prop, A.validate), forked = P.prepare(rel, build(rel, q => docOf(q, "pcb").items.push(via)), A.validate);
  throwsAll([[() => P.applyChecked(rel, prop, nt), READ_ONLY], [() => P.applyChecked(rel, prop, {validate: A.validate, edit: fn => { fn(); kept = true; }}), READ_ONLY],
    [() => P.applyChecked(rel, build(rel, q => { q.revisions = []; }), nt), /never deleted/], [() => staged.apply(fn => fn()), READ_ONLY], [() => forked.apply(fn => fn()), READ_ONLY]]);
  eq([track(rel).width, kept, !!staged.validate, forked.validate, docOf(rel, "pcb").items.some(i => i.id === via.id)], [width, false, true, undefined, false]);
  const q = draft(), relProp = release(q), d = draft(), w0 = track(d).width;
  throwsAll([[() => P.applyChecked(A.clone(q), relProp, nt), READ_ONLY], [() => P.prepare(A.clone(q), relProp, A.validate).apply(fn => fn()), READ_ONLY]]);
  assert.ok(P.applyReviewed(q, relProp, ed) > 0 && R.locked(q) && R.working(q).letter === "A"); assert.throws(() => P.applyReviewed(q, widen(q), ed), READ_ONLY);
  const reviewed = fn => { const x = released(); P.applyReviewed(x, build(x, fn), ed); return x; };
  eq([R.working(reviewed(x => S.newFrom(x, null, {date}))).letter, R.working(reviewed(x => S.setStatus(x, "A", "obsolete"))).status,
    reviewed(x => { x.releases = [{id: "r1", name: "Package", packages: []}]; }).releases.length, P.applyChecked(d, widen(d), nt), track(d).width],
    ["B", "obsolete", 1, 1, w0 + 0.1]);
  throwsAll([x => { x.revision.status = "draft"; }, x => { x.revision = {...x.revision, id: A.id(), status: "draft"}; }, x => { delete x.revision; }].map(fn => [() => reviewed(fn), /read-only/]));
  const asset = k => ({[k]: {mediaType: "image/png", data: "iVBORw0KGgo="}});
  const fields = x => ["revisionStore", "revisionAssets"].map(k => [k, Object.hasOwn(x, k), x[k], Object.keys(x[k] || {}).sort().join()]);
  const mkPair = () => {
    const pr = draft(); R.allow(() => { S.freeze(pr, {date}); S.newFrom(pr, null, {date}); }, pr);
    assert.ok(Object.keys(pr.revisionStore).length); pr.revisionAssets = asset("drop/kept.png"); return [draft(), pr];
  };
  for (const x of mkPair()) {
    const rp = release(x), bf = fields(x); assert.ok(rp.ops.some(o => o.path?.[0] === "revisionStore"));
    assert.throws(() => P.applyChecked(x, rp, nt), /is released and read-only/); eq(fields(x), bf);
  }
  for (const x of mkPair()) {
    const bf = fields(x), fn = () => { S.freeze(x, {date}); if (x.revisionAssets) Object.assign(x.revisionAssets, asset("drop/new.png")); else x.revisionAssets = asset("drop/new.png"); };
    assert.throws(() => R.commit(x, fn, S.markChunks(x)), /is released and read-only/); eq(fields(x), bf);
  }
});

test("revisions keep promises across 160 seeded operation & proposal walks", () => {
  let seed, made = 1, hidden = [];
  const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % n; }, pick = l => l[rnd(l.length)];
  const row = (p, isD) => pick(S.list(p).filter(r => isD === undefined || S.isDraft(r) === isD)) || assert.fail("no rev");
  const label = () => pick(hidden.length ? hidden.map(r => r.letter) : ["A", "B", "C", "D", "E"]), maybe = () => rnd(3) ? undefined : label();
  const PASSED = {checks}, FAILED = {checks: [{id: "drc", status: "fail"}]}, excused = r => ({...FAILED, overrides: [{check: "drc", reason: r}]});
  const SOUND = [PASSED, excused("Agreed with the fab.")], POOR = [{}, FAILED, excused(" "), {checks: [null]}, {checks: "passed"}];
  const rec = (e, c) => Object.assign(e, pick(c && rnd(2) ? POOR : SOUND));
  const spare = p => {
    const sh = docOf(p, "schematic"), {def} = part(p);
    if (p.library.some(d => d.id === "spare")) { sh.items = sh.items.filter(i => i.def !== "spare"); p.library = p.library.filter(d => d.id !== "spare"); return; }
    p.library.push({...A.clone(p.library.find(d => d.id === def)), id: "spare"}); sh.items.push({...A.clone(part(p)), id: "spare-part", def: "spare", ref: "R99"});
  };
  const OPS = {edit: p => { assert.ok(!R.locked(p)); part(p).value = made + "k"; track(p).width = made++ / 1e4; if (rnd(2)) spare(p); },
    notes: p => S.setNotes(p, "Note " + made++), release: (p, c) => rec(S.freeze(p, {date}), c), "release a parked draft": (p, c) => rec(S.freezeEntry(p, row(p, true), {date}), c),
    next: p => S.newFrom(p, null, {date, letter: maybe()}), "start from": p => S.newFrom(p, row(p), {date, letter: maybe()}),
    open: p => S.switchTo(p, row(p, true), {date}), delete: p => S.remove(p, row(p, true)),
    relabel: p => S.relabel(p, pick(["working", ...S.list(p).filter(S.isDraft)]), label()),
    status: p => { const r = row(p, false); S.setStatus(p, r, r.status === "released" ? "obsolete" : "released"); }};
  const after = (p, nm, c) => {
    const q = A.clone(p); hidden = c ? S.list(q).filter(() => rnd(2)) : [];
    if (hidden.length) { q.revisions = q.revisions.filter(r => !hidden.includes(r)); delete q.revision.issued; }
    try { R.allow(() => OPS[nm](q, c), q); } catch (e) { if (!e.quiet && e.code !== "ERR_ASSERTION") throw e; return null; }
    if (hidden.length) q.revisions = [...hidden, ...q.revisions]; return q;
  };
  const mark = (p, r) => { const d = r ? S.designOf(p, r) : p; return part(d).value + " " + track(d).width; };
  const whole = p => S.canon({...p, revisionStore: Object.keys(p.revisionStore || {}).sort()}), frozen = p => S.list(p).filter(r => !S.isDraft(r));
  const TWICE = "two labels", UNCHECKED = "unchecked", STUCK = "stuck", faults = new Map(), tally = {}, count = k => { tally[k] = (tally[k] || 0) + 1; };
  const broken = (bf, p) => {
    const w = S.working(p), out = [], ls = S.list(p).map(r => S.normalizeLetter(r.letter));
    if (new Set(ls).size < ls.length) out.push(TWICE);
    for (const r of frozen(bf)) { const nw = S.list(p).find(x => x.id === r.id); if (!nw || mark(p, nw) !== mark(bf, r)) out.push("changed"); }
    if (frozen(p).some(r => !SOUND.some(s => S.canon(s) === S.canon({checks: r.checks, overrides: r.overrides})))) out.push(UNCHECKED);
    if (!R.locked(p)) try { S.freeze(A.clone(p), {date}); } catch { out.push(STUCK); }
    else { const e = S.list(p).find(r => r.id === w.id); if (e?.letter !== w.letter || e.status !== w.status || mark(p, e) !== mark(p)) out.push("mismatch"); }
    return out;
  };
  const walk = s => {
    seed = s; let p = draft(); const trail = [];
    for (let step = 0; step < 10; step++) {
      const bf = p, careless = !rnd(2), arrives = pick(["direct", "whole", "whole", "part", "file"]), names = [];
      const choices = [...Object.keys(OPS), "edit", "edit", "release", "next", ...(careless ? ["relabel", "relabel"] : [])];
      let q = p, found = [];
      for (let n = arrives === "direct" ? 1 : 1 + rnd(4); n--;) { const nm = pick(choices), nx = after(q, nm, careless && arrives !== "direct"); if (nx) { q = nx; names.push(nm); } }
      if (!names.length) continue;
      if (arrives === "direct") p = q;
      else {
        let {proposal} = P.build(bf, q, {allowV1: false}), select;
        const left = proposal?.ops.flatMap((_, n) => rnd(4) ? [n] : []), cut = left?.length && left.length < proposal.ops.length;
        if (!proposal || arrives !== "whole" && !cut) continue;
        const rev = proposal.ops.some(P.revisionEdit);
        if (arrives === "part") select = left; else if (arrives === "file") proposal = {...proposal, ops: left.map(n => proposal.ops[n])};
        p = A.clone(bf); let applied = true;
        try { P.applyReviewed(p, proposal, {select, ...ed}); } catch (e) { applied = false; if (e.constructor !== Error) found.push("internal: " + e.message); }
        count(arrives + (rev ? " revisions " : " design ") + (applied ? "applied" : "refused")); if (applied) names.forEach(count);
        const risks = careless && arrives === "whole" ? broken(bf, q) : []; if (risks.length === 1) count(risks[0]);
        if (!applied && whole(p) !== whole(bf)) found.push("refused left state");
        if (!applied && arrives === "whole" && !careless) found.push("sound refused");
        if (applied && rev && arrives !== "file" && whole(p) !== whole(q)) found.push("partial revision");
        if (applied && arrives === "whole") { const cp = A.clone(bf); P.apply(cp, proposal); if ([p, cp].some(x => whole(x) !== whole(q))) found.push("diff mismatch"); }
      }
      trail.push(arrives + " [" + names + "]"); found.push(...broken(bf, p));
      for (const w of new Set(found)) { const f = faults.get(w); if (!f || trail.length < f.length) faults.set(w, [...trail]); }
      if (found.length) { p = bf; trail.pop(); }
    }
  };
  A.withRevisionIds("0".repeat(64), () => { for (let s = 1; s <= 160; s++) walk(s); });
  eq([...faults].map(([w, t]) => w + ": " + t.join(" > ")), []);
  for (const k of [...Object.keys(OPS), TWICE, UNCHECKED, STUCK, "whole revisions applied", "part design applied", "part revisions refused", "file revisions applied", "file revisions refused"])
    assert.ok(tally[k] >= 5, k + ": " + tally[k]);
});

test("missing revision store refuses revision edits; ready() loads it; Node loads store with proposal", () => {
  const MISSING = /changes the board revisions, which needs the revisions model/, asked = [];
  const rels = draft(), relg = release(rels), open = draft(), wid = widen(open), lkd = released(), lkdE = widen(lkd);
  withGlobals({WaffleRevisionStore: undefined}, () => withFakeLazy(n => (asked.push(n), "loading"), () => {
    const bf = JSON.stringify(rels);
    throwsAll([[() => P.inspect(relg, rels), MISSING], [() => P.apply(rels, relg), MISSING], [() => P.prepare(rels, relg, A.validate), MISSING],
      [() => P.applyChecked(rels, relg, ed), MISSING], [() => P.applyChecked(rels, relg, {...ed, trial: false}), MISSING],
      [() => P.applyReviewed(rels, relg, ed), MISSING], [() => P.releasesAdded(rels, relg), MISSING], [() => P.applyChecked(lkd, lkdE, ed), READ_ONLY]]);
    eq([JSON.stringify(rels), P.ready(wid, open), P.applyChecked(open, wid, ed), P.applyReviewed(open, widen(open), ed),
      P.prepare(open, widen(open), A.validate).apply(fn => (fn(), 1)), asked], [bf, undefined, 1, 1, 1, []]);
    assert.ok(P.ready(relg, rels) instanceof Promise); eq(asked, ["WaffleRevisionStore"]);
  }));
  assert.ok(P.ready(relg, rels) === undefined && P.applyReviewed(rels, relg, ed) > 0);
  const loaded = require("node:child_process").execFileSync(process.execPath, ["-e",
    "require(" + JSON.stringify(appFile("proposal.js")) + "); console.log(typeof WaffleRevisionStore.checkHistory)"], {encoding: "utf8"});
  assert.equal(loaded.trim(), "function");
});
finish();
