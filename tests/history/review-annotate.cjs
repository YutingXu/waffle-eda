"use strict";
// Annotate mode (review-annotate.js): labels, target hierarchy, anchors, nearby order, drawing helpers, mode UI.
const {ok, eq, deq, throws, match, load, evalApp, saveGlobals, makeReviewProject, makeRecordingDOM} = require("../support/history-test.cjs");
load("model", "project-session", "sch-objects", "nav-common", "keymap", "shell/ui/shortcut", "counterparts", "crossprobe", "review-comments", "review-annotate");
const C = WaffleReviewComments, N = WaffleReviewAnnotate; globalThis.WaffleReviewCommentsUI = {};
const project = () => makeReviewProject({name: "Annotate", withSheet: false, withRooms: true});
for (const [ref, v, want] of [["R12", "10k", "10 kΩ"], ["R1", "4k7", "4.7 kΩ"], ["R1", "100", "100 Ω"], ["C3", "100n", "100 nF"],
  ["C3", "1u", "1 µF"], ["U1", "LM358", "LM358"], ["R1", "10k 1%", "10k 1%"]]) eq(N.prettyValue(ref, v), want);
deq([N.describe({kind: "track", width: .25}, "GND", "mm"), N.describe({kind: "via", diameter: .6}, "GND", "mm"),
  ...[{kind: "offsheet", text: "CLK"}, {kind: "power", text: "GND"}, {kind: "label", text: "Rev A"}, {kind: "textframe", text: "Notes"}].map(i => N.describe(i, "", "mm"))],
  ["Track · 0.25 mm · GND", "Via · 0.6 mm · GND", "Off sheet connector CLK", "Power port GND", "Text", "Text frame"]);
const p = project(), board = p.documents[0], defs = new Map(p.library.map(d => [d.id, d]));
let L = N.levels(board, defs, board.items[0], [9, 10]);
deq([L.map(l => l.kind), L.map(l => l.label), L.map(l => l.crumb), N.levels(board, defs, board.items[0], [10, 10]).map(l => l.kind)],
  [["pin", "part", "net", "room"], ["Pin R12.1 A", "R12 · 10 kΩ", "Net VDD", "Room PSU"], ["R12.1", "R12", "VDD", "PSU"], ["part", "room"]]);
ok(L[0].box[2] - L[0].box[0] < 1); L = N.levels(board, defs, board.items[2], [2, 0]);
deq([L.map(l => l.kind), L[0].label, N.levels(board, defs, null, [1, 1])], [["track", "net", "room"], "Track · 0.25 mm · GND", []]);
const netBox = N.levelBox(board, defs, L[1], [2, 0]); ok(netBox && netBox[0] <= 0 && netBox[2] >= 5.3);
const pinAnchor = N.anchorFor(N.levels(board, defs, board.items[0], [9, 10])[0], [9, 10]); deq([pinAnchor.kind, pinAnchor.pin, pinAnchor.id], ["pin", "1", "r1"]);
const t1 = C.add(p, {doc: "board-1", anchor: pinAnchor, text: "Check the pull-up", author: "A"}); board.items[0].x = 14;
const at1 = C.locate(board, defs, C.thread(p, t1.id)); ok(at1.live && Math.abs((at1.box[0] + at1.box[2]) / 2 - 13) < 1e-9);
const g = [N.levels(board, defs, board.items[0], [14, 10]).find(l => l.kind === "part"), N.levels(board, defs, board.items[1], [20, 10])[0]];
for (const x of g) N.levelBox(board, defs, x, null);
const groupAnchor = N.anchorFor({group: g, kind: "group"}, [0, 0]); deq([groupAnchor.kind, groupAnchor.ids], ["group", ["r1", "c1"]]); match(groupAnchor.label, /^2 objects: R12, C3$/);
const t2 = C.add(p, {doc: "board-1", anchor: groupAnchor, text: "Same footprint?", author: "A"}); board.items[1].x = 30; ok(C.locate(board, defs, C.thread(p, t2.id)).box[2] > 30);
const t3 = C.add(p, {doc: "board-1", anchor: N.anchorFor(N.levels(board, defs, board.items[2], [2, 0]).find(l => l.kind === "room"), [2, 0]), text: "Keep clear", author: "A"});
board.rooms[0].points = board.rooms[0].points.map(([x, y]) => [x + 1, y]); eq(C.locate(board, defs, C.thread(p, t3.id)).box[0], 1);
const area = N.areaLevel([4, 6], [1, 2], "mm"), point = N.anchorFor(N.pointLevel([3, 4]), [3, 4]);
deq([area.box, area.label, N.anchorFor(area, [0, 0]).kind, point.kind, point.at], [[1, 2, 4, 6], "Area 3 mm × 4 mm", "area", "point", [3, 4]]);
throws(() => C.add(p, {doc: "board-1", anchor: {kind: "group", ids: [], at: [0, 0]}, text: "x"}), /group comment names 1 to/);
throws(() => C.add(p, {doc: "board-1", anchor: {kind: "group", ids: Array.from({length: 201}, (_, i) => "i" + i), at: [0, 0]}, text: "x"}), /group comment/); Waffle.validate(p);
const head = C.headless({op: "list", status: "all"}, {project: () => p, mutable: () => p, touched() {}, page: items => ({items, total: items.length, next_offset: null})});
deq([head.items.map(i => i.anchor.kind).sort(), N.nearby(board, defs, board.items, [5.2, .2]).slice(0, 2).map(i => i.id)], [["group", "pin", "room"], ["v1", "t1"]]);
const calls = [], ctx = new Proxy({}, {get: (o, k) => k in o ? o[k] : () => calls.push(k), set: (o, k, v) => { o[k] = v; return true; }});
C.drawTarget(ctx, 0, 0, 2, 1, .1, "rgb(1,2,3)", 1, {halo: "rgb(0,0,0)"}); ok(calls.includes("arcTo") && calls.includes("fill") && calls.includes("stroke"));
calls.length = 0; C.drawPins(ctx, [{id: "x", at: [0, 0], number: 1, status: "open"}], {scale: 10},
  {drop: new Map([["x", .5]]), colours: {accent: "#000", on: "#fff", muted: "#888", ring: "#fff", shadow: "#000"}}); ok(calls.includes("fill"));
{
  const dom = makeRecordingDOM(), listeners = new Map(), q = project(), qb = q.documents[0], qdefs = new Map(q.library.map(d => [d.id, d]));
  const view = {scale: () => 10, flipped: () => false, worldToScreen: ([x, y]) => [x * 10, y * 10], screenToWorld: ([x, y]) => [x / 10, y / 10], query: () => qb.items};
  const renderers = new Set(), infos = [], session = {id: "p", projectEpoch: 1, project: q}; let edits = 0, mode = null;
  const host = {focusMoved: () => false, activeProjectId: () => session.id, session: () => session, project: () => q, doc: () => qb, defs: () => qdefs, units: () => "mm",
    tool: () => "select", setTool() {}, canvas: () => dom.canvas, view: () => view, panes: () => [{canvas: dom.canvas, view, docId: qb.id, active: true}],
    selectable: () => true, edit: fn => { edits++; fn(); }, info: t => infos.push(t), redraw() {}, redrawOverlay() {}, invalidate() {},
    addRenderer: f => { renderers.add(f); return () => renderers.delete(f); }, registerAction() {}, on() {}, pointer: () => null, addLiveTool: t => { mode = t; },
    hit: (_c, x, y) => {
      const pt = [x / 10, y / 10], item = qb.items.find(i => {
        const b = WaffleNavCommon.itemBox(qb, qdefs, i); return b && pt[0] >= b[0] - .2 && pt[0] <= b[2] + .2 && pt[1] >= b[1] - .2 && pt[1] <= b[3] + .2;
      }) || null; return {doc: qb, item, point: pt};
    }};
  const restore = saveGlobals(["document", "WaffleNavCommon", "WaffleReviewAnnotate", "addEventListener", "removeEventListener", "requestAnimationFrame", "WaffleUI", "WaffleUIKit"]);
  const origNC = globalThis.WaffleNavCommon; globalThis.document = dom.document;
  globalThis.addEventListener = (t, f) => { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t).add(f); };
  globalThis.removeEventListener = (t, f) => listeners.get(t)?.delete(f); globalThis.requestAnimationFrame = () => 1;
  globalThis.WaffleNavCommon = {...origNC, ready: () => {}, setChecked() {}, isMac: () => false};
  try {
    evalApp("shell/ui/dialog", "shell/ui/kit", "packages/review/review-annotate");
    const M = globalThis.WaffleReviewAnnotate, count = () => [...listeners.values()].reduce((n, s) => n + s.size, 0);
    const fire = (t, e) => { for (const f of [...(listeners.get(t) || [])]) f({target: dom.canvas, button: 0, buttons: 0, pointerId: 1, preventDefault() {}, stopImmediatePropagation() {}, ...e}); };
    const at = (clientX, clientY, shiftKey = false) => [[clientX / 10, clientY / 10], {target: dom.canvas, clientX, clientY, shiftKey}];
    M.attach(host); deq([count(), renderers.size], [0, 0]); M.enter(); deq([M.isOn(), renderers.size, count()], [true, 1, 2]);
    mode.move(...at(90, 100)); deq([M.state().label, M.state().crumbs], ["Pin R12.1 A", ["R12.1", "R12", "VDD", "PSU"]]);
    fire("keydown", {key: "Alt"}); deq([M.state().label, M.state().level], ["R12 · 10 kΩ", 1]); fire("keydown", {key: "Alt"}); eq(M.state().label, "Net VDD");
    fire("keydown", {key: "Alt", shiftKey: true}); fire("keydown", {key: "Alt", shiftKey: true}); eq(M.state().level, 0);
    mode.press(...at(90, 100)); mode.drop(...at(90, 100)); ok(M.state().locked === "Pin R12.1 A" && M.state().composer);
    const composer = dom.stage.children.find(n => n.matches(".ann-composer")), text = composer.querySelector(".ann-c-text");
    eq(composer.querySelector(".ui-section-title").textContent, "Comment · Pin R12.1 A");
    ok(!composer.querySelectorAll(".ui-button").some(b => b.textContent === "Cancel") && dom.document.activeElement === text);
    text.value = "<img src=x onerror=alert(1)> check"; text.oninput();
    composer.handlers.keydown({key: "Enter", ctrlKey: true, preventDefault() {}, stopPropagation() {}}); ok(edits === 1 && !M.state().composer);
    const list = C.threads(q, {status: "all"}); deq([list.length, list[0].anchor.kind, list[0].text], [1, "pin", "<img src=x onerror=alert(1)> check"]);
    for (const x of [100, 200]) { mode.move(...at(x, 95)); mode.press(...at(x, 95, true)); mode.drop(...at(x, 95, true)); }
    ok(M.state().group === 2 && /^2 objects/.test(M.state().locked));
    text.value = "Same value?"; composer.handlers.keydown({key: "Enter", metaKey: true, preventDefault() {}, stopPropagation() {}});
    deq(C.threads(q, {status: "all"}).find(t => t.anchor.kind === "group").anchor.ids, ["r1", "c1"]);
    mode.move(...at(400, 400)); mode.press(...at(400, 400)); mode.move(...at(450, 430)); ok(mode.drag); mode.cancel(); ok(!mode.drag && mode.live());
    mode.move(...at(400, 400)); mode.press(...at(400, 400)); mode.move(...at(450, 430)); mode.drop(...at(450, 430));
    match(M.state().locked, /^Area 5 mm × 3 mm$/); eq(composer.querySelector(".ui-section-title").textContent, "Comment · area 5 mm × 3 mm");
    ok(mode.live()); mode.cancel(); ok(!M.state().composer && !M.state().locked); fire("keydown", {key: "Tab", target: dom.canvas}); ok(M.state().label);
    mode.cancel(); deq([M.isOn(), mode.live(), count(), renderers.size], [false, false, 0, 0]);
    M.commentOn(qb.items[2], [2, 0]); deq([M.isOn(), !!M.state().composer, M.state().locked], [true, true, "Track · 0.25 mm · GND"]); M.exit(); deq(dom.violations, []);
  } finally { restore(); }
}
console.log("PASS review annotate");
