"use strict";
// Messages › Problems after each check publication: a finding's row is kept from one publication to the
// next, a publication that leaves the rows as they were does not repaint the panel, a row's object, point
// and text are read from its finding only when the row is painted, and the selection, the scroll
// position, the filter, the sort and the counts hold across publications.
// Run: node tests/checks/problems-repaint.cjs
const assert = require("node:assert/strict");
const {createMiniDOM} = require("../library/support/mini-dom.cjs");

const dom = createMiniDOM({syncRaf: true});
const {doc: document, Node} = dom;
Node.prototype.cloneNode = function () { return document.createElement(this.tagName); };
// Rows 20 px high in a list 400 px high, each under the ones before it: the panel paints the rows in view and 16 either side.
const rowHeight = tr => tr.className === "msg-vpad" ? parseFloat(tr.children[0].style.cssText.slice("height:".length)) : 20;
Node.prototype.getBoundingClientRect = function () {
  if (this.tagName !== "TR" || !this.parentNode) return {left: 0, top: 0, width: 600, height: 400, right: 600, bottom: 400};
  const rows = this.parentNode.children, top = rows.slice(0, rows.indexOf(this)).reduce((sum, tr) => sum + rowHeight(tr), -(document.querySelector(".msg-grid")?.scrollTop || 0));
  return {left: 0, top, width: 600, height: rowHeight(this), right: 600, bottom: top + rowHeight(this)};
};
document.documentElement.clientWidth = 1280;
document.documentElement.clientHeight = 720;
document.dispatchEvent = () => {};
globalThis.document = document;
globalThis.requestAnimationFrame = fn => { fn(); return 0; };
globalThis.cancelAnimationFrame = dom.cancelAnimationFrame;
globalThis.WaffleNavCommon = {
  el(tag, text, cls) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; },
  icon: () => document.createElement("svg")
};

// A check store that publishes the findings given, and counts the reads of their objects and points.
const listeners = new Set();
let revision = 0, active = [], reads = 0, stale = [], named = true, drcStatus = null, uncheckedNote = null, layers = [];
const focused = [];
globalThis.WaffleChecks = {
  on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  problemReport() { return {revision, stamp: "", active, waived: [], stale: stale.map(r => ({...r}))}; },
  focus(_host, v) { focused.push(v); },
  reviewText: r => r.title,
  status: () => drcStatus,
  statusInfo: () => drcStatus && {kind: drcStatus === "Checking…" ? "checking" : "failed", text: drcStatus},
  note: () => null, hasAssemblyRows: () => false,
  unchecked: () => uncheckedNote ? {...uncheckedNote} : null, sources: () => layers,
  formatter: source => source === "drc" && globalThis.WaffleDRC?.message || null, formatters: () => globalThis.WaffleDRC ? "drc" : ""
};
// (named false: no engine has registered its checks, and a title is the check's id, as findings.js title())
require("../../app/kernel/findings/findings.js");
globalThis.WaffleFindings = {...WaffleFindings, text: v => v.text, title: check => !named ? check : check === "layout.clearance" ? "Clearance" : "Width"};
globalThis.WaffleNavHost = {on() {}};
const publish = list => { active = list; revision++; for (const fn of listeners) fn(revision); };
function finding(n, {severity = n % 3 ? "error" : "warning", text = "Finding " + n} = {}) {
  const v = {key: "k" + n, check: n % 2 ? "layout.clearance" : "layout.width", source: "dfm", severity, domain: "layout", doc: "b", text, ruleName: n % 4 ? "" : "Rule " + n};
  Object.defineProperty(v, "objects", {enumerable: true, get() { reads++; return [{doc: "b", id: "o" + n}]; }});
  Object.defineProperty(v, "at", {enumerable: true, get() { reads++; return [{doc: "b", point: [n, -n]}]; }});
  return v;
}
// The same finding, published again as a new object (a check that re-made it).
const again = v => finding(Number(v.key.slice(1)), {severity: v.severity, text: v.text});
const project = {id: "p", documents: [{id: "b", kind: "pcb", name: "Board", items: []}]};

require("../../app/shell/problems-diagnostics/messages.js");
const M = WaffleMessages;

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const grid = () => document.querySelector(".msg-grid");
const painted = () => document.querySelectorAll(".msg-grid tbody tr").filter(tr => tr.dataset.no);
const selectedNo = () => painted().find(tr => tr.getAttribute("aria-selected") === "true")?.dataset.no ?? null;
const summary = () => document.querySelector(".msg-foot span").textContent;
const keys = () => M.shownRows().map(m => m.problem.key);

const base = Array.from({length: 2000}, (_, n) => finding(n));
let unit = "mm";
M.open({project, units: () => unit}, {view: "problems"});
grid().clientHeight = 400; grid().scrollTop = 0;

test("a publication paints the rows in view; their objects and points are read for those rows only", () => {
  reads = 0;
  publish(base.slice());
  const rows = M.problems();
  assert.equal(rows.length, 2000);
  assert.ok(painted().length > 0 && painted().length <= 60, "rows in view: " + painted().length);
  assert.ok(reads <= 2 * painted().length, "objects and points read for " + reads / 2 + " of 2000 rows");
  // The row has the fields, in the order and with the values, a row made whole had.
  const m = rows[4], v = base[4];
  assert.deepEqual(Object.keys(m), ["class", "source", "text", "document", "documentId", "objectId", "point", "time", "problem", "no", "group"]);
  assert.deepEqual({...m, time: null}, {class: "Error", source: "Width · Rule 4", text: "Finding 4", document: "Board", documentId: "b", objectId: "o4", point: [4, -4], time: null, problem: v, no: 5, group: "Problems"});
  assert.ok(m.time instanceof Date);
  assert.equal(summary(), "2000 messages · 1333 errors, 667 warnings");
});

test("a publication that leaves the rows as they were keeps the rows and the painted list", () => {
  const rows = M.problems(), shown = M.shownRows(), trs = painted();
  reads = 0;
  publish(base.slice());
  assert.equal(M.problems(), rows, "the same rows");
  assert.equal(M.shownRows(), shown, "no repaint");
  assert.deepEqual(painted(), trs, "the same row elements");
  assert.equal(reads, 0, "nothing read from the findings");
});

test("a finding that came gets a row; the others keep theirs, renumbered, and the selection follows its finding", () => {
  const rows = M.problems(), time = rows[0].time;
  painted().find(tr => tr.dataset.no === "6").click();
  assert.equal(selectedNo(), "6");
  assert.equal(focused.at(-1), base[5], "a click goes to the finding");
  const added = finding(5000);
  publish([added, ...base]);
  const next = M.problems();
  assert.equal(next.length, 2001);
  assert.equal(next[0].problem, added);
  assert.ok(next.slice(1).every((m, n) => m === rows[n] && m.no === n + 2), "the other rows are kept and renumbered");
  assert.notEqual(next[0].time, time, "a list that changed has the time of the publication");
  assert.ok(next.every(m => m.time === next[0].time));
  assert.equal(selectedNo(), "7", "the selected finding stays selected");
  assert.equal(painted().find(tr => tr.dataset.no === "7").lastChild.textContent, "7", "its number is repainted");
});

test("findings made again that show the same repaint with the time they had", () => {
  const rows = M.problems(), time = rows[0].time;
  publish(active.map(again));
  const next = M.problems();
  assert.ok(next.every((m, n) => m !== rows[n] && m.problem !== rows[n].problem && m.text === rows[n].text), "rows of the new findings");
  assert.ok(next.every(m => m.time === time), "the list shows what it showed: its time is kept");
  assert.equal(M.shownRows()[0], next[0], "the panel holds the new rows");
  assert.equal(selectedNo(), "7", "the selection holds");
});

test("the scroll position, the filter, the sort and the counts hold across publications", () => {
  grid().scrollTop = 2000; // row 100 at the top
  grid().dispatchEvent({type: "scroll"});
  const first = () => Number(painted()[0].dataset.no);
  assert.equal(first(), 101 - 16, "the rows in view of the scroll position, with 16 before");
  publish(active.slice(1)); // the first finding went
  assert.equal(grid().scrollTop, 2000, "the scroll position is kept");
  assert.equal(first(), 101 - 16, "the same window of rows");
  assert.equal(painted()[0].children.at(-1).textContent, String(101 - 16), "renumbered");
  // Warnings only, sorted by message, descending.
  const toggle = document.querySelectorAll(".msg-counter")[1]; // Error
  toggle.click();
  const message = document.querySelectorAll(".msg-col-text button")[0];
  message.click(); message.click();
  const expected = list => list.filter(v => v.severity === "warning").sort((a, b) => new Intl.Collator("en", {numeric: true}).compare(b.text, a.text) || 0).map(v => v.key);
  assert.deepEqual(keys(), expected(active));
  publish([finding(7000, {severity: "warning"}), ...active.slice(0, 500).map(again), ...active.slice(500)]);
  assert.deepEqual(keys(), expected(active), "the filter and sort apply to the published rows");
  assert.equal(summary(), active.length + " messages · " + active.filter(v => v.severity === "error").length + " errors, " + active.filter(v => v.severity === "warning").length + " warnings · " + expected(active).length + " shown");
  toggle.click();
});

test("the rows follow a change of unit and of a document's name", () => {
  const rows = M.problems();
  project.documents[0].name = "Main board";
  publish(active.slice());
  const named = M.problems();
  assert.ok(named.every((m, n) => m !== rows[n] && m.problem === rows[n].problem && m.document === "Main board"));
  unit = "mil";
  publish(active.slice());
  assert.ok(M.problems().every((m, n) => m !== named[n] && m.problem === named[n].problem), "rows made again in the new unit");
});

test("a design rule finding's text is formatted once the module that formats it has loaded, whichever came first", () => {
  const v = {...finding(9000), source: "drc", raw: {type: "clearance", actual: 0.1}, text: "Clearance: stored"};
  Object.defineProperty(v, "objects", {get: () => [{doc: "b", id: "o9000"}]});
  Object.defineProperty(v, "at", {get: () => []});
  publish([v]);
  assert.equal(M.problems()[0].text, "Clearance: stored", "the stored text while nothing formats it");
  globalThis.WaffleDRC = {message: (raw, u) => "Clearance " + raw.actual + " " + u};
  publish([v]);
  assert.equal(M.problems()[0].text, "Clearance 0.1 mil", "formatted, in the unit");
  delete globalThis.WaffleDRC;
});

test("a waiver to review and a finding listed twice keep their rows while they show the same", () => {
  stale = [{id: "w1", check: "layout.clearance", title: "Clearance", note: "", doc: "b", objects: [{doc: "b", id: "o1"}], record: {at: [1, 2]}}];
  const list = base.slice(0, 100);
  publish([...list.slice(0, 50), list[3], ...list.slice(50)]);
  const rows = M.problems(), shown = M.shownRows();
  assert.equal(rows.length, 102, "every finding, the one listed twice twice, and the waiver to review");
  assert.equal(rows.filter(m => m.problem === list[3]).length, 2);
  assert.notEqual(rows[3], rows[50], "a row for each place");
  publish(active.slice());
  assert.equal(M.problems(), rows, "the same rows");
  assert.equal(M.shownRows(), shown, "no repaint");
  stale = [];
});

test("a row made before its check had a title is made again once it has one", () => {
  const v = {...finding(9101), check: "layout.ring"};
  named = false;
  publish([v]);
  assert.equal(M.problems()[0].source, "layout.ring", "the id while nothing names the check");
  named = true;
  publish([v]);
  assert.equal(M.problems()[0].source, "Width", "the title once the check is named");
  const rows = M.problems();
  publish([v]);
  assert.equal(M.problems(), rows, "and kept from then on");
});

test("fresh {text, busy} unchecked note objects with equal values do not trigger redundant repaints", () => {
  const tbody = document.querySelector(".msg-grid tbody"), origReplace = tbody.replaceChildren.bind(tbody);
  let repaints = 0;
  tbody.replaceChildren = (...args) => { repaints++; return origReplace(...args); };
  try {
    publish([]);
    uncheckedNote = {text: "1 part not fully checked in 3D: run DRC for details", busy: false};
    publish([]);
    const notice = document.querySelector(".msg-notice");
    assert.equal(notice.hidden, false);
    assert.equal(document.querySelector(".msg-notice .ui-notice-text").textContent, uncheckedNote.text);
    assert.equal(notice.dataset.tone, "warning");
    repaints = 0;
    // Unchecked returns a fresh object each time; 3 unchanged publications must trigger 0 repaints.
    publish([]); publish([]); publish([]);
    assert.equal(repaints, 0, "equal {text, busy} note objects must not trigger redundant render() repaints");
    // Changing busy flips tone and triggers exactly 1 repaint.
    uncheckedNote = {text: "1 part not fully checked in 3D: run DRC for details", busy: true};
    publish([]);
    assert.equal(repaints, 1);
    assert.equal(notice.dataset.tone, "info");
    // Limits that are not the board's own are told as well, while their findings are listed, not one or the other.
    const own = uncheckedNote.text, limits = "Waffle has no DFM limits for PCBWay Standard.";
    layers = [{source: "dfm", meta: {instead: limits}}];
    publish([]);
    assert.equal(notice.textContent.includes(own) && notice.textContent.includes(limits), true, notice.textContent);
    layers = [];
    publish([]);
    assert.equal(document.querySelector(".msg-notice .ui-notice-text").textContent, own);
    repaints = 1;
    // Transitioning drcStatus hides the notice and triggers 1 repaint; unchanged stay quiet.
    drcStatus = "Checking…";
    publish([]);
    assert.equal(repaints, 2);
    assert.equal(notice.hidden, true);
    publish([]);
    assert.equal(repaints, 2);
    // Clearing status restores the notice; clearing note hides it.
    drcStatus = null;
    publish([]);
    assert.equal(repaints, 3);
    assert.equal(notice.hidden, false);
    uncheckedNote = null;
    publish([]);
    assert.equal(repaints, 4);
    assert.equal(notice.hidden, true);
  } finally {
    tbody.replaceChildren = origReplace;
    drcStatus = null; uncheckedNote = null;
  }
});

test("fit() skips header width reads in narrow list mode and reads once when wide, and 5k rows sort cleanly", () => {
  const panel = document.querySelector(".msg-panel"), head = panel.querySelector(".msg-head");
  let panelW = 320, headScrollW = 900, headClientW = 320, scrollReads = 0, clientReads = 0;
  Object.defineProperty(panel, "clientWidth", {configurable: true, get() { return panelW; }});
  Object.defineProperty(head, "scrollWidth", {configurable: true, get() { scrollReads++; return headScrollW; }});
  Object.defineProperty(head, "clientWidth", {configurable: true, get() { clientReads++; return headClientW; }});

  // Narrow dock (< 480 px): list mode + compact header with zero scrollWidth/clientWidth probes on head.
  const fiveK = Array.from({length: 5000}, (_, n) => finding(n));
  publish(fiveK);
  assert.equal(M.problems().length, 5000);
  assert.equal(panel.classList.contains("msg-list"), true, "narrow panel enters list mode");
  assert.equal(panel.classList.contains("msg-compact"), true, "narrow panel uses compact header");
  assert.equal(scrollReads, 0, "narrow list mode skips head.scrollWidth probe");
  assert.equal(clientReads, 0, "narrow list mode skips head.clientWidth probe");

  // Default ascending sort on 5,000 rows and descending reversal match exact row numbers.
  const asc = M.sort(M.problems(), "no", 1), desc = M.sort(M.problems(), "no", -1);
  assert.equal(asc[0].no, 1); assert.equal(asc[4999].no, 5000);
  assert.equal(desc[0].no, 5000); assert.equal(desc[4999].no, 1);

  // Equal or non-numeric row numbers keep stable ES2019 sort order on both directions.
  const ties = [{no: 1, text: "A"}, {no: 1, text: "B"}, {no: 2, text: "C"}];
  assert.deepEqual(M.sort(ties, "no", 1).map(m => m.text), ["A", "B", "C"], "ascending sort preserves tie order");
  assert.deepEqual(M.sort(ties, "no", -1).map(m => m.text), ["C", "A", "B"], "descending sort preserves tie order");
  const badNo = [{no: 2, text: "B"}, {no: NaN, text: "N"}, {no: 1, text: "A"}];
  assert.deepEqual(M.sort(badNo, "no", 1).map(m => m.text),
    badNo.slice().sort((a, b) => a.no - b.no).map(m => m.text), "NaN row numbers fall back to Array.sort");

  // Wide dock (1200 px) where header fits (900 <= 1200): exits list and compact mode with one scrollWidth read.
  panelW = 1200; headClientW = 1200; headScrollW = 900;
  publish(fiveK.slice(0, 4999));
  assert.equal(panel.classList.contains("msg-list"), false, "wide panel leaves list mode");
  assert.equal(panel.classList.contains("msg-compact"), false, "wide header that fits leaves compact mode");
  assert.equal(scrollReads, 1, "wide header measures scrollWidth once when content changed");
  assert.equal(clientReads, 1, "wide header reads clientWidth once in the same pass");

  // Wide dock (760 px) where header overflows (900 > 760): keeps table mode and enables compact header.
  scrollReads = 0; clientReads = 0;
  panelW = 760; headClientW = 760; headScrollW = 900;
  publish(fiveK.slice(0, 4998));
  assert.equal(panel.classList.contains("msg-list"), false, "760 px stays in table mode");
  assert.equal(panel.classList.contains("msg-compact"), true, "overflowing wide header turns compact on");
  assert.equal(scrollReads, 1, "measures scrollWidth once");
  assert.equal(clientReads, 1, "reads clientWidth once without toggling compact back first");
});

console.log(passed + " problems-repaint tests passed");
