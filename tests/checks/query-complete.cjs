"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const f of [
  "model",
  "note-fields",
  "calculation-intent",
  "calculation-core",
  "design-query-record",
  "design-query-parser",
  "query-fields",
  "query-exchange",
  "query-complete"
]) {
  require(appFile(f + ".js"));
}

const C = globalThis.WaffleQueryComplete;
assert.ok(C && typeof C.suggest === "function" && typeof C.attach === "function", "WaffleQueryComplete exports suggest & attach");

const project = {
  library: [{id: "res", prefix: "R", parameters: {Ripple: {id: "p1", value: 12, unit: "mV"}}}],
  parameters: {BoardRating: {id: "p2", value: 24, unit: "V"}}
};
const working = {
  netClasses: {Power: ["VCC", "VBUS"], UncommittedHV: ["HV_RAIL"]},
  diffPairs: [{name: "USB_DP_DN", positive: "USB_D+", negative: "USB_D-"}],
  diffPairClasses: {HighSpeed: ["USB_DP_DN"]}
};
const entities = {
  nets: ["GND", "VCC", "VBUS", "SDA", "SCL", "Power 5V", "Bob's Net"],
  layers: ["Top", "Bottom", "Inner 1", "Multi"],
  components: ["U1", "R1", "C1", "J1"],
  componentClasses: ["Connectors"],
  signals: ["I2C", "USB_DP_DN"],
  tags: ["Critical", "Power"],
  rooms: ["AnalogZone"],
  polygons: ["GND_Pour"]
};
const opts = {project, working, entities};

function apply(text, caret, choiceIndex = 0, extra = {}) {
  const res = C.suggest(text, caret, {...opts, ...extra});
  assert.ok(res && res.options.length > choiceIndex, `Expected suggestion for ${JSON.stringify(text)} @ ${caret}`);
  const opt = res.options[choiceIndex];
  return {
    res,
    opt,
    next: text.slice(0, res.start) + opt.insert + text.slice(res.end)
  };
}

// 1. Empty input: quiet unless explicitly requested.
assert.equal(C.suggest("", 0, opts), null);
assert.equal(C.suggest("   ", 3, opts), null);
assert.ok(C.suggest("", 0, {...opts, explicit: true}).options.length > 0);

// 2. Start-of-input dual syntax: native kinds + classic predicates/functions/properties.
{
  const r = C.suggest("tr", 2, opts);
  assert.equal(r.options[0].label, "track");
  assert.equal(r.options[0].insert, "track ");
  assert.equal(r.options[0].syntax, "native");
  assert.equal(r.start, 0);
  assert.equal(r.end, 2);
}
{
  const r = C.suggest("IsTr", 4, opts);
  assert.equal(r.options[0].label, "IsTrack");
  assert.equal(r.options[0].syntax, "classic");
  assert.equal(r.options[0].detail, "predicate");
}
{
  const {opt, next} = apply("InNetC", 6);
  assert.equal(opt.label, "InNetClass");
  assert.equal(next, "InNetClass('");
}
{
  const r = C.suggest("Wi", 2, opts);
  assert.ok(r.options.some(o => o.label === "Width" && /mm/.test(o.detail)), "classic Width property carries mm unit");
}

// 3. Native keywords & field completions after kind / where / and / or / not.
{
  const r = C.suggest("track wh", 8, opts);
  assert.equal(r.options[0].label, "where");
  assert.equal(r.start, 6);
  assert.equal(r.end, 8);
}
{
  const r = C.suggest("track where ", 12, opts);
  assert.ok(r.options.some(o => o.label === "width" && /mm/.test(o.detail)), "offers width field with unit right after where");
  assert.ok(r.options.some(o => o.label === "BoardRating" && /V/.test(o.detail)) ||
    C.suggest("track where Board", 17, opts).options.some(o => o.label === "BoardRating" && /V/.test(o.detail)),
    "offers custom project parameters");
}
{
  const r = C.suggest("via where hole", 14, opts);
  assert.equal(r.options[0].label, "holeDiameter");
  assert.match(r.options[0].detail, /mm/);
}
{
  const r = C.suggest("track where width < 0.2 mm and ", 31, opts);
  assert.ok(r.options.length > 0, "offers fields and relations after 'and '");
}
{
  const r = C.suggest("track in ", 9, opts);
  const labels = r.options.map(o => o.label);
  assert.ok(labels.includes("net") && labels.includes("class") && labels.includes("component") && labels.includes("room"));
}
{
  const r = C.suggest("track on ", 9, opts);
  assert.equal(r.options[0].label, "layer");
}

// 4. Native entity value completions (including uncommitted working classes & pairs).
{
  const {next} = apply('track in net "GN', 16);
  assert.equal(next, 'track in net "GND" ');
}
{
  // Existing closing quote should not be duplicated.
  const {next} = apply('track in net "GN"', 16);
  assert.equal(next, 'track in net "GND" ');
}
{
  // Uncommitted working net class & its net member appear immediately.
  const r = C.suggest("track in class Uncom", 20, opts);
  assert.equal(r.options[0].label, "UncommittedHV");
  assert.equal(r.options[0].insert, '"UncommittedHV" ');
  const netR = C.suggest("track in net HV_", 16, opts);
  assert.equal(netR.options[0].label, "HV_RAIL");
}
{
  const r = C.suggest("track in pair ", 14, opts);
  assert.equal(r.options[0].label, "USB_DP_DN");
  const pc = C.suggest("track in pair class ", 20, opts);
  assert.ok(pc.options.some(o => o.label === "HighSpeed"));
  assert.ok(pc.options.some(o => o.label === "All Differential Pairs"));
}
{
  const r = C.suggest("track on layer ", 15, opts);
  assert.ok(r.options.some(o => o.label === "Top" && o.insert === '"Top" '));
}
{
  const r = C.suggest("object in room ", 15, opts);
  assert.equal(r.options[0].label, "AnalogZone");
  const sig = C.suggest("object in signal ", 17, opts);
  assert.ok(sig.options.some(o => o.label === "I2C"));
  const tag = C.suggest("object in tag ", 14, opts);
  assert.ok(tag.options.some(o => o.label === "Critical"));
  const poly = C.suggest("polygon in polygon ", 19, opts);
  assert.equal(poly.options[0].label, "GND_Pour");
}
{
  const {next} = apply("track near origin of U", 22);
  assert.equal(next, 'track near origin of "U1" within ');
}
{
  const r = C.suggest("track in component ", 19, opts);
  assert.ok(r.options.some(o => o.label === "class" && o.detail === "keyword"));
  assert.ok(r.options.some(o => o.label === "U1" && o.detail === "component"));
}

// 5. Classic / Altium syntax: function arguments, uncommitted classes, operators, connectors.
{
  const {next} = apply("InNet('GN", 9);
  assert.equal(next, "InNet('GND')");
}
{
  // Does not duplicate closing quote or paren when cursor is inside existing InNet('GN|').
  const {next} = apply("InNet('GN')", 9);
  assert.equal(next, "InNet('GND')");
}
{
  // Unquoted argument in classic syntax gets quoted cleanly.
  const {next} = apply("OnLayer(To", 10);
  assert.equal(next, "OnLayer('Top')");
}
{
  // Uncommitted working net class in classic InNetClass.
  const {next} = apply("InNetClass('Uncom", 17);
  assert.equal(next, "InNetClass('UncommittedHV')");
}
{
  const {next} = apply("InComponent('U", 14);
  assert.equal(next, "InComponent('U1')");
}
{
  const {next} = apply("InRoom('Ana", 11);
  assert.equal(next, "InRoom('AnalogZone')");
}
{
  const {next} = apply("InDifferentialPair('USB", 23);
  assert.equal(next, "InDifferentialPair('USB_DP_DN')");
}
{
  const {next} = apply("InDifferentialPairClass('High", 29);
  assert.equal(next, "InDifferentialPairClass('HighSpeed')");
}
{
  const {next} = apply("InxSignal('I2", 13);
  assert.equal(next, "InxSignal('I2C')");
}
{
  const {next} = apply("InxSignalClass('Crit", 20);
  assert.equal(next, "InxSignalClass('Critical')");
}
{
  // Classic boolean operator after complete term.
  const r = C.suggest("IsTrack A", 9, opts);
  assert.equal(r.options[0].label, "And");
  assert.equal(C.suggest("IsTrack ", 8, opts), null, "complete classic term stays quiet without typing");
}
{
  // Classic suggestions after connector.
  const r = C.suggest("IsTrack And OnL", 15, opts);
  assert.equal(r.options[0].label, "OnLayer");
  assert.equal(r.options[0].insert, "OnLayer('");
}

// 6. Edge cases: inside arbitrary string literal, spaces & quotes in names, mid-string caret, limit cap, dedupe.
{
  assert.equal(C.suggest("Comment Like '10k", 17, opts), null, "no keyword popup inside arbitrary string literal");
  assert.equal(C.suggest('part where comment = "res', 25, opts), null, "no popup inside native string literal");
  assert.equal(C.suggest("Comment Like 'see InNet(", 24, opts), null, "no classic entity popup inside outer string literal");
  assert.equal(C.suggest('part where text = "track in net GN', 34, opts), null, "no native entity popup inside outer string literal");
}
{
  // Entity names containing spaces and embedded quotes in both native and classic syntax.
  assert.equal(apply("InNet('Power ", 13).next, "InNet('Power 5V')");
  assert.equal(apply("InNet('Bob", 10).next, "InNet('Bob''s Net')");
  assert.equal(apply('track in net "Power ', 20).next, 'track in net "Power 5V" ');
  assert.equal(apply('track in net "Bob', 17).next, 'track in net "Bob\'s Net" ');
  assert.equal(apply("OnLayer('Inner", 14).next, "OnLayer('Inner 1')");
  assert.equal(apply('track on layer "Inner', 21).next, 'track on layer "Inner 1" ');
}
{
  // Mid-string caret preserves suffix after caret without inserting a double space.
  const full = "IsTr And OnLayer('Top')";
  const {next} = apply(full, 4);
  assert.equal(next, "IsTrack And OnLayer('Top')");
}
{
  const full = 'track in net "GN" and width < 1';
  const {next} = apply(full, 16);
  assert.equal(next, 'track in net "GND" and width < 1');
}
{
  const r = C.suggest("track where ", 12, {...opts, limit: 4});
  assert.equal(r.options.length, 4, "respects limit cap");
}
{
  // Built-in classes present even when not passed in entities.
  const r = C.suggest("InNetClass('All", 15, {entities: {}});
  assert.ok(r.options.some(o => o.label === "All Nets"));
  const rc = C.suggest("InComponentClass('All", 21, {entities: {}});
  assert.ok(rc.options.some(o => o.label === "All Components"));
}

// Accepting "where" offers the next list at once. The debounce its input event started must not run after that:
// it would put the row chosen with ArrowDown back to the first.
async function arrowAfterAccept() {
  let parseHTML;
  try { ({parseHTML} = require("linkedom")); } catch { console.log("SKIP query-complete list: linkedom is not installed"); return; }
  const {window, document} = parseHTML("<!doctype html><html><body><input></body></html>");
  const input = document.querySelector("input");
  let caret = 0;
  for (const p of ["selectionStart", "selectionEnd"]) Object.defineProperty(input, p, {get: () => caret});
  input.focus = () => {};
  input.setRangeText = (text, a, b) => { input.value = input.value.slice(0, a) + text + input.value.slice(b); caret = a + text.length; };
  const key = k => input.dispatchEvent(Object.assign(new window.Event("keydown", {bubbles: true, cancelable: true}), {key: k}));
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const c = C.attach(input, {project: () => null, debounceMs: 20});
  const chosen = () => [...c.list.children].findIndex(n => n.getAttribute("aria-selected") === "true");
  input.value = "track wh"; caret = input.value.length;
  input.dispatchEvent(new window.Event("input", {bubbles: true}));
  assert.equal(c.isOpen(), false, "typing waits for a pause");
  await wait(60);
  assert.equal(c.isOpen(), true);
  key("Enter");
  assert.equal(input.value, "track where ");
  assert.equal(c.isOpen(), true, "the next list is offered at once");
  key("ArrowDown");
  assert.equal(chosen(), 1);
  await wait(60);
  assert.equal(chosen(), 1, "the chosen row stays");
  c.dispose();
}

require("../support/async-suite.cjs")(async () => {
  await arrowAfterAccept();
  console.log("PASS query-complete: native & classic suggestions, working classes, spans, edge cases and the list's keys");
});
