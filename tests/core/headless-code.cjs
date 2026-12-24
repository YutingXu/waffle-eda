"use strict";
// Headless code: a script that MCP or a worker loads runs where there is no page, so it may not use page code.
// Such code can only be dead there, or make a result depend on the window it was started from.
// Checked: the scripts of the four layers that mcp/*.py or a worker names (headlessScripts in
// tests/support/app-scripts.cjs), except the page code among them (PAGE).
// A use is, in the script's code (comments do not count):
//   - a Waffle* global of the shell or a package that only page code defines, however it is reached or guarded
//     (G.WaffleUIKit?.f()), or its name as a whole string (WaffleLazy.need("WaffleUIKit")). In app/shared and
//     app/kernel tests/core/layer-direction.cjs counts these already;
//   - the page itself: document.body, window.addEventListener, localStorage (DOCUMENT, WINDOW and BROWSER).
// The way out: move the page part into a script that only the page loads (x-ui.js beside x.js), or let the caller
// pass the value in, as a preference or a callback.
// Not seen: an element a caller hands over, a script path, and location, navigator, Path2D and OffscreenCanvas,
// which a worker has too or which are common local names.
// Today's uses are counted per file and target in headless-code-baseline.json, which may only shrink
// (tests/support/ratchet.cjs). A script that becomes headless brings its uses with it, so it must have none.
// Runs under Node only: the JavaScriptCore shim cannot list mcp/.
const assert = require("node:assert/strict");
const path = require("node:path");
const {appScripts, headlessScripts, scan, GLOBAL} = require("../support/app-scripts.cjs");
const {settle, lower} = require("../support/ratchet.cjs");

// Page code that a headless host loads all the same, with the host that does.
const PAGE = {
  "shell/prefs-theme-i18n/theme.js": "preferences and colours; the MCP extension host loads it for the keymap",
  "shell/commands-keymap/keymap.js": "shortcuts; the MCP extension host reads the key names",
  "shell/workbench/nav-common.js": "window controls and toasts; cross-probing in the design worker and history in MCP use its helpers",
  "shell/workbench/editor-motion.js": "animation; MCP reads its motion policy",
  "shell/problems-diagnostics/messages.js": "the Messages panel; ERC in MCP loads it",
};
const DOCUMENT = new Set(["createElement", "createElementNS", "createTextNode", "createDocumentFragment", "createRange", "getElementById",
  "querySelector", "querySelectorAll", "documentElement", "body", "head", "activeElement", "visibilityState", "hidden", "fonts", "readyState",
  "addEventListener", "removeEventListener", "dispatchEvent"]);
const WINDOW = new Set(["addEventListener", "removeEventListener", "dispatchEvent", "open", "innerWidth", "innerHeight", "devicePixelRatio"]);
const BROWSER = new Set(["localStorage", "sessionStorage", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "matchMedia",
  "HTMLElement", "MutationObserver", "ResizeObserver", "IntersectionObserver"]);
const ROOT = new Set(["globalThis", "G", "window", "self", "root"]); // x.localStorage is the page's only on one of these

// The Waffle* globals that only page code of the shell or a package defines. definitions: [global, file] pairs.
function pageGlobals(definitions, headless) {
  const page = new Set(), other = new Set();
  for (const [name, file] of definitions) (!headless(file) && /^(shell|packages)\//.test(file) ? page : other).add(name);
  // A worker's stand-in for the preferences (drc-worker.js) does not make them headless code.
  const listed = new Set(definitions.filter(([, file]) => PAGE[file]).map(([name]) => name));
  return new Set([...page].filter(name => listed.has(name) || !other.has(name)));
}
// The uses of page code in one parsed script: target -> its lines.
function pageUses(tok, globals) {
  const uses = new Map(), dot = k => tok[k]?.v === "." || tok[k]?.v === "?.";
  tok.forEach(({t, v, line}, k) => {
    const add = target => uses.set(target, [...uses.get(target) || [], line]);
    if ((t === "id" || t === "str") && globals.has(v)) return add(v);
    if (t !== "id" || dot(k - 1) && !ROOT.has(tok[k - 2]?.v)) return;
    if (BROWSER.has(v) && !(tok[k + 1]?.v === ":" && ["{", ","].includes(tok[k - 1]?.v))) add(v);
    else if (dot(k + 1) && (v === "document" && DOCUMENT || v === "window" && WINDOW || null)?.has(tok[k + 2]?.v)) add(v);
  });
  return uses;
}

// ---- Self-test -------------------------------------------------------------------------------
{
  const headless = f => f === "packages/a/a.js" || f === "packages/a/a-worker.js";
  const globals = pageGlobals([["WaffleA", "packages/a/a.js"], ["WaffleAUI", "packages/a/a-ui.js"], ["WaffleShell", "shell/s.js"], ["WaffleIdle", "kernel/i.js"],
    ["WaffleLazy", "lazy.js"], ["WaffleBoth", "shell/b.js"], ["WaffleBoth", "packages/a/a.js"],
    ["WafflePref", "shell/prefs-theme-i18n/theme.js"], ["WafflePref", "packages/a/a-worker.js"]], headless);
  assert.deepEqual([...globals].sort(), ["WaffleAUI", "WafflePref", "WaffleShell"]);
  const of = src => [...pageUses(scan(src), globals)].map(([t, l]) => t + ":" + l.join());
  assert.deepEqual(of("WaffleAUI.f();\nG.WaffleShell?.g(); const {WafflePref} = G; need('WaffleAUI');"), ["WaffleAUI:1,2", "WaffleShell:2", "WafflePref:2"]);
  assert.deepEqual(of("WaffleA.f(); WaffleIdle.f(); WaffleLazy.need('WaffleA'); // WaffleAUI\nsay('WaffleAUI is missing');"), []);
  assert.deepEqual(of("document.body.append(x);\nglobalThis.document?.createElement('a'); window.addEventListener('x', f); localStorage.x; G.localStorage.y;"),
    ["document:1,2", "window:2", "localStorage:2,2"]);
  // A design document, a tuning window and an object's own members are not the page's.
  assert.deepEqual(of("document.items; document.id; window[0]; window.map(f); ctx.document.body; host.requestAnimationFrame(f); f({matchMedia: 1});"), []);
  assert.deepEqual(of("function f(prefs) { return prefs.get('pcb.trackWidth'); }"), []);
}

// ---- The app ---------------------------------------------------------------------------------
const {files, source, definedBy} = appScripts(), off = headlessScripts();
const scripts = files.filter(f => /^(shared|kernel|shell|packages)\//.test(f)), headless = f => off.has(f) && !PAGE[f];
assert.deepEqual(Object.keys(PAGE).filter(f => !scripts.includes(f) || !off.has(f)), [],
  "PAGE entries that no headless host loads any more, or that no longer exist: remove them from tests/core/headless-code.cjs");
const globals = pageGlobals(files.filter(f => f.includes("/")).flatMap(f => [...definedBy(f)].filter(name => GLOBAL.test(name)).map(name => [name, f])), headless);
const BASELINE = path.join(__dirname, "headless-code-baseline.json"), update = process.argv.includes("--update");
const found = new Map(), checked = scripts.filter(headless);
for (const f of checked) for (const [target, lines] of pageUses(scan(source(f)), /^(shared|kernel)\//.test(f) ? new Set() : globals)) found.set(f + "|" + target, lines);

// ---- The ratchet -----------------------------------------------------------------------------
const {over, fallen} = settle(BASELINE, new Map([...found].map(([key, lines]) => [key, lines.length])), update);
const problems = over.map(({key, n, known}) => {
  const [f, target] = key.split("|");
  return "app/" + f + ":" + [...new Set(found.get(key))].join(", :") + " uses " + target + (GLOBAL.test(target) ? ", which only page code defines" : ", which only a page has") +
    (known ? " (" + n + " uses, baseline " + known + ")" : "") + "; " + off.get(f) + " runs this script without a page. " +
    "Move the page part into a script that only the page loads, or let the caller pass the value in.";
});
assert.deepEqual(problems, [], "\n" + problems.join("\n"));
if (fallen.length) assert.fail(lower(fallen));
let total = 0; for (const lines of found.values()) total += lines.length;
console.log("headless code: " + total + " uses of page code in " + new Set([...found.keys()].map(key => key.split("|")[0])).size + " of " + checked.length +
  " scripts that MCP or a worker loads (baseline, " + found.size + " file|target pairs)");
