"use strict";
// A script that MCP or a worker loads runs without a page, so it may not use page code: a Waffle* global that only
// page scripts of the shell or a package define (also by name, need("WaffleUIKit")), or the DOM, browser storage and
// animation frames. Way out: move that part into a script only the page loads (x-ui.js), or let the caller pass it in.
// layer-direction.cjs counts the globals in app/shared and app/kernel. Today's uses are in headless-code-baseline.json,
// which may only shrink (tests/support/ratchet.cjs). Node only: the JavaScriptCore shim cannot list mcp/.
const assert = require("node:assert/strict");
const path = require("node:path");
const {appScripts, headlessScripts, scan, GLOBAL} = require("../support/app-scripts.cjs");
const {settle, lower} = require("../support/ratchet.cjs");

// Page code that MCP or a worker loads all the same: preferences and colours, shortcuts, window controls, animation, Messages.
const PAGE = new Set(["prefs-theme-i18n/theme", "commands-keymap/keymap", "workbench/nav-common", "workbench/editor-motion", "problems-diagnostics/messages"].map(f => "shell/" + f + ".js"));
const BROWSER = /^(?:(?:local|session)Storage|(?:request|cancel)AnimationFrame|getComputedStyle|matchMedia|HTMLElement|(?:Mutation|Resize|Intersection)Observer)$/;
// Members that tell the page's document and window from a design document or a tuning window.
const MEMBER = /^(?:create[A-Z]\w*|getElementById|querySelector(?:All)?|documentElement|body|head|activeElement|visibilityState|hidden|fonts|readyState|(?:add|remove)EventListener|dispatchEvent)$/;
const ROOT = /^(?:globalThis|G|window|self|root)$/;

// The uses of page code in one parsed script: target -> its lines.
function pageUses(tok, globals) {
  const uses = new Map(), dot = k => /^\??\.$/.test(tok[k]?.v);
  tok.forEach(({t, v, line}, k) => {
    const own = t === "id" && (!dot(k - 1) || ROOT.test(tok[k - 2]?.v));
    if ((t === "id" || t === "str") && globals.has(v) || own && (BROWSER.test(v) || /^(?:document|window)$/.test(v) && dot(k + 1) && MEMBER.test(tok[k + 2]?.v)))
      uses.set(v, [...uses.get(v) || [], line]);
  });
  return uses;
}
const of = src => [...pageUses(scan(src), new Set(["WaffleAUI"]))].map(([t, l]) => t + ":" + l.join());
assert.deepEqual(of("G.WaffleAUI?.f(); need('WaffleAUI');\nglobalThis.document?.body; window.addEventListener('x', f); G.localStorage.x;"),
  ["WaffleAUI:1,1", "document:2", "window:2", "localStorage:2"]);
assert.deepEqual(of("WaffleA.f(); say('WaffleAUI is missing'); document.items; window[0]; window.map(f); ctx.document.body; host.matchMedia(q); // WaffleAUI"), []);

const {files, source, definedBy} = appScripts(), off = headlessScripts();
assert.deepEqual([...PAGE].filter(f => !off.has(f)), [], "PAGE entries that MCP and the workers no longer load: remove them");
const names = keep => new Set(files.filter(f => f.includes("/") && keep(f)).flatMap(f => [...definedBy(f)].filter(name => GLOBAL.test(name))));
const listed = names(f => PAGE.has(f)), other = names(f => off.has(f) || !/^(?:shell|packages)\//.test(f));
const globals = new Set([...listed, ...[...names(f => !off.has(f))].filter(name => !other.has(name))]);
const found = new Map(), checked = files.filter(f => off.has(f) && !PAGE.has(f) && /^(?:shared|kernel|shell|packages)\//.test(f));
for (const f of checked) for (const [target, lines] of pageUses(scan(source(f)), /^(?:shared|kernel)\//.test(f) ? new Set() : globals)) found.set(f + "|" + target, lines);

const counts = new Map([...found].map(([key, lines]) => [key, lines.length]));
const {over, fallen} = settle(path.join(__dirname, "headless-code-baseline.json"), counts, process.argv.includes("--update"));
const problems = over.map(({key, n, known}) => {
  const [f, target] = key.split("|");
  return "app/" + f + ":" + found.get(key).join(", :") + " uses " + target + " (" + n + ", baseline " + known + "), but " + off.get(f) +
    " runs this script without a page. Move that part into a script only the page loads, or let the caller pass it in.";
});
assert.deepEqual(problems, [], "\n" + problems.join("\n"));
if (fallen.length) assert.fail(lower(fallen));
console.log("headless code: " + [...counts.values()].reduce((a, n) => a + n, 0) + " uses of page code in " + checked.length + " scripts that MCP or a worker loads (baseline, " + found.size + " file|target pairs)");
