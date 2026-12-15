"use strict";
// Which actions native/bridge.js can send to each host. The bridge runs in a VM once per platform shape (as
// native/tests/bridge.cjs runs it); the entry points that exist there are the WaffleHost members, the
// window.__waffle* callbacks a host calls, and the listeners the bridge registers. An entry point offers every
// action named in its source and in the source of the bridge functions it refers to, transitively. An action
// no entry point reaches is sent by the bridge's own start-up (launchReady), so every platform is offered it.
// A runtime branch inside one function (printPDF under WebView2) is not seen; baseline.json says why such a
// gap is safe.
//
//   node offered.cjs native/bridge.js   ->   {"macos":[...],"windows":[...],"linux":[...]}
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(process.argv[2], "utf8");
const end = source.lastIndexOf("})();");
if (end < 0) throw Error("bridge.js is no longer one function expression; update offered.cjs");
// A direct eval inside the bridge's function resolves the names its functions refer to.
const probed = source.slice(0, end) + "\n  window.__offeredScope = name => { try { return eval(name); } catch { return undefined; } };\n" +
  source.slice(end);
const SENDS = [/\b(?:request|importRequest|readGit|forFolder)\(\s*"(\w+)"/g, /\baction\s*:\s*"(\w+)"/g, /\\?"action\\?"\s*:\s*\\?"(\w+)/g];

function shape(platform) {
  const listeners = [];
  const listen = (_type, fn) => { if (typeof fn === "function") listeners.push(fn); };
  const document = {documentElement: {dataset: platform === "macos" ? {waffleNativeTitlebar: "macos"} : {}},
    addEventListener: listen, removeEventListener() {}};
  const window = {document, addEventListener: listen, removeEventListener() {}, dispatchEvent() {}, print() {},
    crypto: globalThis.crypto};
  window.top = window;
  const context = {window, document, File, atob, btoa, Uint8Array, CustomEvent: class {}, setTimeout, clearTimeout,
    queueMicrotask, console, navigator: {}};
  const post = () => {};
  if (platform !== "windows") window.webkit = {messageHandlers: {atriumHost: {postMessage: post}}};
  if (platform === "linux") context.__waffleTopFramePost = post;
  if (platform === "windows") window.chrome = {webview: {postMessage: post, addEventListener: listen, removeEventListener() {}}};
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(probed, context);
  const host = window.WaffleHost;
  if (!host || !window.__offeredScope) throw Error(`bridge.js installed no WaffleHost for ${platform}`);
  const entries = [...listeners];
  for (const name of Object.keys(host)) {
    const d = Object.getOwnPropertyDescriptor(host, name);
    entries.push(d.get, d.value);
  }
  for (const name of Object.keys(window)) if (name.startsWith("__waffle")) entries.push(window[name]);
  const actions = new Set(), seen = new Set(), queue = entries.filter(f => typeof f === "function");
  while (queue.length) {
    const fn = queue.pop();
    if (seen.has(fn)) continue;
    seen.add(fn);
    const text = Function.prototype.toString.call(fn);
    for (const pattern of SENDS) for (const m of text.matchAll(pattern)) actions.add(m[1]);
    for (const [name] of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
      const value = window.__offeredScope(name);
      if (typeof value === "function" && !seen.has(value)) queue.push(value);
    }
  }
  return [...actions].sort();
}

const offered = Object.fromEntries(["macos", "windows", "linux"].map(p => [p, shape(p)]));
const reached = new Set(Object.values(offered).flat());
const startup = [];
for (const pattern of SENDS) for (const m of source.matchAll(pattern)) if (!reached.has(m[1])) startup.push(m[1]);
for (const actions of Object.values(offered)) actions.push(...new Set(startup));
process.stdout.write(JSON.stringify(offered) + "\n");
