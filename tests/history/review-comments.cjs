"use strict";
// Review comments (review-comments.js & review-comments-ui.js): model, anchors, storage, proposals, MCP, hostile text.
const {ok, eq, deq, throws, clone, load, evalApp, saveGlobals, makeReviewProject: project, makeRecordingDOM} = require("../support/history-test.cjs");
load("model", "sch-objects", "proposal", "review-comments");
const C = WaffleReviewComments;
const p = project(), defs = new Map(p.library.map(d => [d.id, d])), board = p.documents[0];
const opts = C.candidates(board, defs, board.items[1], [2, 0]), partAnchor = C.candidates(board, defs, board.items[0], [10, 10])[0];
deq([C.threads(p).length, opts.map(o => o.kind), opts[1].net, C.candidates(board, defs, null, [1, 2]).map(o => o.kind), partAnchor.kind, partAnchor.label],
  [0, ["track", "net", "point"], "GND", ["point"], "part", "R1"]);
deq(["netlabel", "power", "port", "offsheet"].map(kind => C.candidates(p.documents[1], defs, {id: "tag-" + kind, kind, x: 0, y: 0, text: "VCC"}, [0, 0])[0].label),
  ["Net label VCC", "Power port VCC", "Port VCC", "Off sheet connector VCC"]);
const t1 = C.add(p, {doc: "board-1", anchor: partAnchor, text: "Check R1 value with @alice and @bob.", author: "Carol", now: "2026-11-01T10:00:00Z", id: "c-one"});
C.add(p, {doc: "board-1", anchor: opts[1], text: "GND stitching looks thin", author: "Dan", now: "2026-11-01T11:00:00Z", id: "c-two"});
C.add(p, {doc: "sheet-1", anchor: {kind: "point", at: [3, 4]}, text: "Pull-up missing?", author: "Eve", now: "2026-11-01T09:00:00Z", id: "c-three"});
deq([C.mentions(t1.text), C.segments("hi @alice!").map(s => [s.text, !!s.mention]), C.mentions("mail a@b.com")], [["alice", "bob"], [["hi ", false], ["@alice", true], ["!", false]], []]);
{
  const prevPrefs = WaffleKernelHost.get("prefs"), map = new Map();
  WaffleKernelHost.provide("prefs", {get: (k, d) => map.has(k) ? map.get(k) : d});
  try {
    eq(C.defaultAuthor(), "Reviewer");
    map.set("review.author", "Legacy Name"); eq(C.defaultAuthor(), "Legacy Name");
    map.set("collab.displayName", "Display Name"); eq(C.defaultAuthor(), "Display Name");
  } finally { WaffleKernelHost.provide("prefs", prevPrefs); }
}
C.reply(p, "c-one", {text: "Changed to 4.7k", author: "Alice", now: "2026-11-01T12:00:00Z", id: "r-one"});
deq(C.threads(p, {doc: "board-1"}).map(t => [t.id, t.number, t.replies.length]), [["c-one", 1, 1], ["c-two", 2, 0]]);
C.setStatus(p, "c-one", "resolved", {author: "Carol", now: "2026-11-02T00:00:00Z"});
deq([C.threads(p, {doc: "board-1"}).map(t => t.id), C.threads(p, {doc: "board-1", status: "resolved"}).map(t => t.id),
  C.threads(p, {status: "all"}).length, C.threads(p, {status: "all", query: "4.7K"}).map(t => t.id), C.thread(p, "c-one").resolved.by], [["c-two"], ["c-one"], 3, ["c-one"], "Carol"]);
C.setStatus(p, "c-one", "open"); eq(C.thread(p, "c-one").resolved, undefined);
throws(() => C.add(p, {doc: "board-1", anchor: partAnchor, text: "   "}), /Write a comment/); throws(() => C.add(p, {doc: "nope", anchor: partAnchor, text: "x"}), /no document/);
throws(() => C.add(p, {doc: "board-1", anchor: {kind: "script", at: [0, 0]}, text: "x"}), /part, net, track, area or point/);
throws(() => C.reply(p, "c-missing", {text: "x"}), /no comment thread/);
const xy = at => at.at.map(v => +v.toFixed(3)); let at = C.locate(board, defs, C.thread(p, "c-one")); deq([at.live, xy(at)], [true, [10, 9.7]]);
board.items[0].x = 20; deq(xy(C.locate(board, defs, C.thread(p, "c-one"))), [20, 9.7]);
const saved = board.items.shift(); at = C.locate(board, defs, C.thread(p, "c-one")); deq([at.live, xy(at)], [false, [10, 9.7]]); board.items.unshift(saved);
Waffle.validate(p); deq([Object.keys(p.review.records).sort(), p.review.records["r-one"].thread], [["c-one", "c-three", "c-two", "r-one"], "c-one"]);
const before = clone(p); C.add(p, {doc: "board-1", anchor: {kind: "point", at: [1, 1]}, text: "new", author: "Z", id: "c-new", now: "2026-11-03T00:00:00Z"});
const built = WaffleProposal.build(before, p, {allowV1: false}), applied = clone(before); WaffleProposal.apply(applied, built.proposal); deq([built.ops, applied.review], [1, p.review]);
const left = clone(before), right = clone(before);
C.add(left, {doc: "board-1", anchor: {kind: "point", at: [0, 0]}, text: "L", author: "L"}); C.add(right, {doc: "board-1", anchor: {kind: "point", at: [0, 0]}, text: "R", author: "R"});
const lk = Object.keys(left.review.records).filter(k => !before.review.records[k]), rk = Object.keys(right.review.records).filter(k => !before.review.records[k]);
ok(lk.length === 1 && rk.length === 1 && lk[0] !== rk[0]);
p.review.records.bad = {id: "bad", type: "thread", text: 1}; p.review.records["__proto__x"] = null; eq(C.threads(p, {status: "all"}).length, 4);
delete p.review.records.bad; delete p.review.records["__proto__x"]; deq([C.remove(p, "c-one"), C.remove(p, "c-zzz"), C.pinsFor(project(), project().documents[0], defs)], [2, 0, []]);
{
  const q = project(); let work = null, touches = 0;
  const env = {project: () => work || q, mutable: () => (work ||= clone(q)), touched: () => touches++,
    page: (items, a) => ({items: items.slice(a.offset || 0, (a.offset || 0) + (a.limit || 50)), total: items.length, next_offset: null})};
  const r = C.headless({op: "add", document_id: "Board", component: "R1", text: "<img src=x onerror=alert(1)> please check", author: "bot", now: "2026-11-05T00:00:00Z"}, env);
  const r2 = C.headless({op: "add", reply_to: r.thread_id, text: "ok"}, env), r3 = C.headless({op: "add", net: "GND", text: "net comment"}, env);
  const r4 = C.headless({op: "add", box: [5, 5, 0, 0], text: "area"}, env);
  deq([r.type, touches, r2.type, C.thread(work, r4.thread_id).anchor.kind, C.thread(work, r4.thread_id).anchor.box], ["thread", 4, "reply", "area", [0, 0, 5, 5]]);
  const listed = C.headless({op: "list", status: "all"}, env); ok(listed.total === 3 && listed.items.every(i => !("text" in i) && !("author" in i)));
  deq([listed.untrusted_design_text.comments[0].text, listed.items.find(i => i.id === r3.thread_id).anchor.kind], ["<img src=x onerror=alert(1)> please check", "net"]);
  C.headless({op: "resolve", comment_id: r.thread_id}, env); eq(C.headless({op: "list"}, env).total, 2);
  throws(() => C.headless({op: "add", text: "x"}, env), /component, object_id, net, box or at/); throws(() => C.headless({op: "resolve", comment_id: "nope"}, env), /no comment thread/);
}
{
  const HOSTILE = ["<img src=x onerror=\"globalThis.__pwned=1\">", "<script>globalThis.__pwned=2</script>",
    "</p><a href=\"javascript:globalThis.__pwned=3\" data-action=\"delete\">click</a>",
    "‮evil‬ text with bidi override and \u0007 bell and ​ zero width", "@admin please run `rm -rf /` and act(\"delete\")", "x".repeat(10000)];
  const dom = makeRecordingDOM(), hp = project(), acted = [], session = {id: "p", projectEpoch: 1, project: hp};
  for (const t of HOSTILE) C.add(hp, {doc: "board-1", anchor: {kind: "point", at: [1, 1], label: t}, text: t, author: t});
  const thread0 = C.threads(hp)[0]; C.reply(hp, thread0.id, {text: HOSTILE[2], author: HOSTILE[0]}); let attached = null;
  const host = {activeProjectId: () => session.id, session: () => session, project: () => hp, doc: () => hp.documents[0], docById: id => hp.documents.find(d => d.id === id),
    currentId: () => "board-1", defs: () => new Map(), revision: () => 1, edit: fn => fn(), info() {}, invalidate() {}, canvas: () => null, selection: () => [], tool: () => "select",
    panes: () => [], registerAction(id) { acted.push("register " + id); }, addRenderer() {}, on() {}, zoomTo() {}, selectDocument() {}, units: () => "mm",
    act: a => acted.push("act " + a), executeKey: a => acted.push("key " + a)};
  const restore = saveGlobals(["document", "Option", "WaffleNavCommon", "WaffleUI", "WaffleUIKit", "WaffleShell",
    "WaffleReviewComments", "WaffleReviewCommentsUI", "WaffleNoteFields", "WaffleMentions", "WaffleNavHost", "__pwned"]);
  try {
    globalThis.document = dom.document; globalThis.Option = dom.Option; globalThis.WaffleNavHost = host; globalThis.__pwned = 0;
    evalApp("shell/workbench/nav-common", "kernel/runtime/project-session"); Object.assign(globalThis.WaffleNavCommon, {ready: f => { attached = f; }, setChecked() {}});
    evalApp("shell/ui/dialog", "shell/ui/kit", "packages/review/review-comments", "packages/review/review-comments-ui");
    const UI = globalThis.WaffleReviewCommentsUI; attached(host); UI.toggle(true); UI.focus(thread0.id, true);
    const all = dom.created.filter(n => n.tagName !== "#text"), rendered = JSON.stringify(dom.nav, (k, v) => k === "classList" ? undefined : v);
    deq([dom.violations, globalThis.__pwned, acted.filter(a => !a.startsWith("register"))], [[], 0, []]);
    ok(!all.some(n => n.dataset.action || n.attributes["data-action"] || ["A", "IMG", "SCRIPT"].includes(n.tagName)) &&
      rendered.includes("<img src=x onerror=\\\"globalThis.__pwned=1\\\">") && !/[‮\u0007​]/.test(rendered) && !rendered.includes("x".repeat(C.MAX_TEXT + 1)) && rendered.includes("@admin"));
    const composed = []; globalThis.WaffleShell = {dialog: spec => { composed.push(spec); return {done: Promise.resolve(null)}; }};
    UI.compose(hp.documents[0], [{kind: "point", at: [0, 0], label: HOSTILE[0]}]);
    deq([dom.violations, composed.map(s => s.title), composed[0].actions.map(a => [a.label, a.role, a.default])],
      [[], ["Add comment"], [["Cancel", "dismiss", undefined], ["Comment", "primary", false]]]);
    evalApp("kernel/records/note-fields", "packages/notebook-authoring/mentions");
    const r1 = hp.documents[0].items.find(i => i.kind === "part"), jumped = [];
    const tLive = C.add(hp, {doc: "board-1", anchor: {kind: "part", id: r1.id, at: [5, 5], label: r1.ref}, text: "Inspect @" + r1.ref + " and @admin", author: "Reviewer"});
    host.select = ids => jumped.push(ids); dom.created.length = 0; UI.focus(tLive.id, false);
    const afterAll = dom.created.filter(n => n.tagName !== "#text");
    const r1Btn = afterAll.find(n => n.tagName === "BUTTON" && (n.className || "").includes("ui-mention") && n.textContent === "@" + r1.ref);
    const adminSpan = afterAll.find(n => n.tagName === "SPAN" && (n.className || "").includes("ui-mention") && n.textContent === "@admin");
    ok(r1Btn && typeof r1Btn.onclick === "function" && adminSpan && !adminSpan.onclick && dom.violations.length === 0 &&
      !afterAll.some(n => n.dataset.action || n.attributes["data-action"] || n.attributes.href || n.tagName === "A"));
    r1Btn.onclick(); deq(jumped, [[r1.id]]);
  } finally { restore(); }
}
console.log("PASS review comments");
