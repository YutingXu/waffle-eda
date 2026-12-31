"use strict";
// Clipboard history (app/packages/editor-tools/clip-history.js) with real selection clipboard.
const fs = require("node:fs"), vm = require("node:vm"), {webcrypto} = require("node:crypto");
const {ok, eq, deq, match, json, appFile} = require("../support/history-test.cjs");
const store = (init = {}) => {
  const m = new Map(Object.entries(init));
  return {getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), map: m};
};
function editor({local = store(), host} = {}) {
  const listeners = {}, timers = [];
  const env = vm.createContext({document: {querySelector: () => null, addEventListener: (n, f) => { listeners[n] = f; }},
    window: {getSelection: () => ""}, crypto: webcrypto, __waffleUUIDSeed: globalThis.__waffleUUIDSeed, structuredClone, navigator: {},
    WaffleHost: host, localStorage: local, setTimeout: f => { timers.push(f); return timers.length; }, clearTimeout: () => {}, console});
  for (const name of ["kernel-host", "geometry", "uuid-v7", "revision-record", "layers", "sch-semantics", "model", "body-models",
    "kernel/runtime/project-session", "theme", "parts", "placement", "paste-plan", "edit-selection", "selection-clipboard", "clip-history"])
    vm.runInContext(fs.readFileSync(appFile(name + ".js"), "utf8"), env);
  const {WaffleEditSelection: E, WaffleSelectionClipboard: C, WaffleClipHistory: H} = env;
  const project = env.WaffleParts.example(), docs = {sch: project.documents[0], pcb: project.documents[1]};
  let current = docs.pcb, clip = null, rev = 0, ids = new Set(); const placed = [], info = [], defs = () => new Map(project.library.map(d => [d.id, d]));
  const api = C.install({capture: cut => E.capture(current, defs(), ids, cut), local: () => clip, context: () => current, revision: () => rev,
    store: (v, cut) => { clip = v; if (cut) { current.items = current.items.filter(i => !ids.has(i.id)); rev++; } },
    place: v => { placed.push(E.prepare(project, current, v, defs()).items.length); }, report() {}});
  H.attach({project: () => project, doc: () => current, info: t => info.push(t), registerAction() {}, on() {}});
  return {env, C, H, api, project, docs, placed, info, local, flush: () => { while (timers.length) timers.shift()(); },
    select(k, fn) { current = docs[k]; ids = new Set(current.items.filter(fn).map(i => i.id)); return ids.size; }, use(k) { current = docs[k]; }, clip: () => clip};
}
require("../support/async-suite.cjs")(async () => {
  const bus = {packet: null, writes: 0}, host = {writeSelection: async p => { bus.packet = p; bus.writes++; return true; }, readSelection: async () => bus.packet};
  const ed = editor({host}), {H} = ed; eq(H.list().length, 0); ok(ed.select("pcb", i => i.kind === "part" || i.kind === "track") > 1); await ed.api.copy(false); let list = H.list();
  const pts = ed.docs.pcb.items.filter(i => i.kind === "part").length, trs = ed.docs.pcb.items.filter(i => i.kind === "track").length;
  deq([list.length, list[0].kind, list[0].source, list[0].summary, list[0].current],
    [1, "pcb", ed.docs.pcb.name, pts + (pts === 1 ? " part" : " parts") + " · " + trs + (trs === 1 ? " track" : " tracks"), true]);
  await ed.api.copy(false); eq(H.list().length, 1); ed.select("sch", i => i.kind === "part" || i.kind === "wire"); await ed.api.copy(false); list = H.list();
  ok(list.length === 2 && list[0].kind === "schematic" && list[0].current && !list[1].current && /parts? · \d+ wires?/.test(list[0].summary) && /^[A-Z]+\d/.test(list[0].name));
  const board = list[1].id, writes = bus.writes; eq(await H.recopy(board), true);
  deq([ed.clip().kind, bus.writes, JSON.parse(bus.packet.data).kind, H.current(), H.list().length], ["pcb", writes + 1, "pcb", board, 2]);
  match(ed.info.at(-1), /^Copied “.+” \(.+\) to the clipboard\.$/);
  ed.use("sch"); deq([await H.recopy(board, {paste: true}), ed.placed.length], [false, 0]); match(ed.info.at(-1), /layout \(PCB\) objects: open a PCB layout to paste it/);
  ed.use("pcb"); const cb = ed.C.active(), place = cb.place; let ready; cb.place = clip => new Promise(res => { ready = () => { place(clip); res(); }; });
  const pasting = H.recopy(board, {paste: true}); eq(await Promise.race([pasting, Promise.resolve("pending")]), "pending");
  ready(); deq([await pasting, ed.placed.length], [true, 1]); cb.place = place;
  const media = editor(); media.use("sch"); let cancelled = 0, placed = 0; media.env.WaffleLabs = {butterEnabled: () => true};
  media.env.WaffleClipboardMedia = {sync() {}, cancelClip() { cancelled++; }, prepare() { queueMicrotask(() => media.use("pcb")); }}; media.C.active().place = () => placed++;
  const img = media.H.recordImage({kind: "image", id: "i", x: 0, y: 0, w: 10, h: 10, extent: [10, 10], name: "Bench.png",
    asset: {sha256: "0".repeat(64), mediaType: "image/png", byteLength: 3}}, media.docs.sch);
  deq([await media.H.recopy(img.id, {paste: true}), cancelled, placed], [false, 1, 0]);
  eq(await H.recopy(H.list()[0].id, {paste: true}), false); match(ed.info.at(-1), /schematic objects: open a schematic sheet.*Update PCB/);
  const off = editor(); off.env.navigator.clipboard = {writeText: async () => { throw Error("Denied"); }};
  off.select("pcb", i => i.kind === "via" || i.kind === "track"); await off.api.copy(false); off.select("pcb", i => i.kind === "part"); await off.api.copy(false);
  const first = off.H.list()[1]; eq(await off.H.recopy(first.id), true);
  eq(off.clip().items.length, first.counts.track + (first.counts.via || 0)); match(off.info.at(-1), /inside Waffle; the system clipboard is unavailable\.$/);
  const sch = H.list()[0].id; eq(H.pin(sch).pinned, true); eq(H.rename(sch, "Power\nstage\u0007 " + "x".repeat(200)).name.length, 80); ok(!/[\n\u0007]/.test(H.list()[0].name));
  eq(H.rename(sch, "  ").custom, false); H.rename(sch, "Power stage"); deq([H.remove(board), H.list().length], [true, 1]); ed.flush();
  let saved = JSON.parse(ed.local.getItem(H.STORE));
  deq([saved.entries.length, saved.entries[0].name, saved.entries[0].pinned, ed.local.getItem("atrium.prefs")], [1, "Power stage", true, null]); ok(!json(ed.project).includes("Power stage"));
  const later = editor({local: store({[H.STORE]: ed.local.getItem(H.STORE)})});
  deq([later.H.restore(), later.H.list()[0].name, later.H.list()[0].pinned, await later.H.recopy(later.H.list()[0].id), later.clip().kind], [1, "Power stage", true, true, "schematic"]);
  const keepPrefs = store({"atrium.prefs": json({format: "atrium-prefs", version: 1, values: {"clipboard.keepHistory": true, "clipboard.historySize": 3}})});
  const big = editor({local: keepPrefs});
  for (const k of ["part", "track", "via", "pad", "label"]) { ok(big.select("pcb", i => i.kind === k)); await big.api.copy(false); }
  ok(big.H.list().filter(e => !e.pinned).length <= 3); big.H.pin(big.H.list().at(-1).id);
  for (const k of ["track", "via"]) { big.select("pcb", i => i.kind === k || i.kind === "pad"); await big.api.copy(false); }
  deq([big.H.list().filter(e => e.pinned).length, big.H.list().filter(e => !e.pinned).length], [1, 3]); big.flush(); saved = JSON.parse(keepPrefs.getItem(big.H.STORE)); eq(saved.entries.length, 4);
  eq(editor({local: store({[big.H.STORE]: keepPrefs.getItem(big.H.STORE), "atrium.prefs": keepPrefs.getItem("atrium.prefs")})}).H.restore(), 4);
  eq(editor({local: store({[big.H.STORE]: keepPrefs.getItem(big.H.STORE)})}).H.restore(), 1);
  const good = saved.entries[0], hostile = [null, 7, [], {...good, id: "<img src=x onerror=alert(1)>"}, {...good, kind: "html"}, {...good, data: "<script>"}, {...good, data: 5},
    {...good, id: "ok-name", pinned: true, name: "<b>bold</b>\u0000", source: "s".repeat(500), counts: {part: 3, "<x>": 4, track: -1, via: 1.5}},
    {...good, id: "tampered", pinned: true, data: good.data.replace('"items":[', '"items":[{"kind":"script","id":"x"},')}];
  const evil = editor({local: store({[H.STORE]: json({format: "atrium-clip-history", version: 1, entries: hostile})})});
  eq(evil.H.restore(), 2); const named = evil.H.list().find(e => e.id === "ok-name"); deq([named.name, named.source.length, json(named.counts)], ["<b>bold</b> ", 120, json({part: 3})]);
  deq([await evil.H.recopy("tampered"), evil.H.list().some(e => e.id === "tampered"), evil.clip()], [false, false, null]);
  for (const bad of ["{", json({format: "x"}), json({format: "atrium-clip-history", version: 2, entries: [good]})]) eq(editor({local: store({[H.STORE]: bad})}).H.restore(), 0);
  eq(ed.C.decode(json({format: "atrium-selection", version: 1, token: "t", kind: "pcb", origin: [0, 0], library: [],
    items: [{id: "p1", kind: "polygon", layer: "Top", net: "GND", points: [[0, 0], [5, 0], [5, 5]], closed: true}]})).items[0].kind, "polygon");
  const mem = editor(), pcb = mem.docs.pcb, base = pcb.items.find(i => i.kind === "track");
  for (let n = 0; n < 20; n++) {
    pcb.items.push(...Array.from({length: 2000}, (_, k) => ({...base, id: "m" + n + "-" + k, points: [[k * .5, n], [k * .5 + .4, n + 1]]})));
    mem.select("pcb", i => i.id.startsWith("m" + n + "-")); await mem.api.copy(false);
  }
  const s = mem.H.stats(); ok(s.entries === 20 && s.dataBytes < s.budget);
  const mkHuge = c => mem.H.record({data: '{"format":"atrium-selection","version":1,"token":"z","kind":"pcb","pad":"' + c.repeat(15 * 1048576) + '"}', kind: "pcb", items: []});
  let huge = null; for (const c of "abc") huge = mkHuge(c); ok(huge && mem.H.list().length < 23 && mem.H.stats().dataBytes <= s.budget && mem.H.list()[0].id === huge.id);
  eq(mem.H.record({data: "x".repeat(mem.H.limits.entryMax + 1), kind: "pcb"}), null);
  const pins = [..."defg"].map(c => mem.H.pin(mkHuge(c).id, true)); deq(pins.map(p => p.pinned), [true, true, true, false]);
  ok(mem.H.stats().dataBytes <= s.budget + mem.H.limits.entryMax); deq([mem.H.pin(pins[0].id, false).pinned, mem.H.pin(pins[3].id, true)?.pinned ?? true], [false, true]);
  console.log("PASS clipboard history");
});
