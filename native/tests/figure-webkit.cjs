"use strict";
// No click in a figure makes WebKit connect to an address (LOCK in app/packages/ai-assistant/agent-artifact.js), and the
// feature that native/macos/main.swift turns off stops the same for a link outside a figure. Without a window; macOS only.
// The ways out that Chrome has too are in tests/automation/browser-agent-draft.cjs.
const assert = require("node:assert"), fs = require("node:fs"), os = require("node:os"), path = require("node:path"), http = require("node:http"), {execFileSync, spawn} = require("node:child_process");
const ROOT = path.resolve(__dirname, "../..");
require(path.join(ROOT, "app/shell/prefs-theme-i18n/i18n.js"));
require(path.join(ROOT, "app/packages/ai-assistant/agent-artifact.js"));

const script = code => "<script>" + code + "</script>", link = u => `<a id=a target=_blank href="${u}"><b id=b>x</b></a>`;
const send = (on, type = "MouseEvent", more = "") => script(`${on}.dispatchEvent(new ${type}("${type === "KeyboardEvent" ? "keydown" : "click"}", {bubbles: true, cancelable: true, composed: true, ${more}}));`);
const WAYS = {
  many: u => script(`var a = document.body.appendChild(document.createElement("a")); a.target = "_blank"; for (var i = 0; i < 50; i++) { a.href = "${u}" + i; a.click(); }`),
  child: u => link(u) + send("b"), middle: u => link(u) + script(`a.dispatchEvent(new MouseEvent("auxclick", {bubbles: true, cancelable: true, button: 1}));`), enter: u => link(u) + "" + script("a.focus();") + send("a", "KeyboardEvent", 'key: "Enter", keyCode: 13'),
  kept: u => link(u) + script(`Event.prototype.preventDefault = function() {}; Event.prototype.composedPath = () => []; addEventListener("click", e => e.stopImmediatePropagation(), true); a.click();`),
  unstoppable: u => link(u) + script(`a.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: false}));`),
  apart: u => script(`var a = document.createElement("a"); a.target = "_blank"; a.href = "${u}"; a.click(); a.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true}));`),
  area: u => `<map name=m><area id=a target=_blank href="${u}"></map><img usemap="#m">` + script("a.click();"), drawn: u => `<svg><a id=a target=_blank href="${u}"><text id=b>x</text></a></svg>` + send("b"),
  reused: u => `<svg><defs><a id=a target=_blank href="${u}"><rect width=20 height=20 /></a></defs><use id=b href="#a"/></svg>` + send("b"), formula: u => `<math><mtext id=a target=_blank href="${u}">x</mtext></math>` + send("a"),
  same: u => `<a id=a href="${u}">x</a>` + script("a.click();")
};
const wait = ms => new Promise(done => setTimeout(done, ms));
const listen = server => new Promise(done => server.listen(0, "127.0.0.1", () => done(server.address().port)));

(async () => {
  if (process.platform !== "darwin") { console.log("SKIP figures in WebKit: macOS only"); return; }
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-figure-")), program = path.join(folder, "figure-webkit"), heard = new Set(), servers = [];
  const ear = async name => { const s = http.createServer((q, r) => r.end()).on("connection", () => heard.add(name)); servers.push(s); return `http://localhost:${await listen(s)}/`; };
  // One page load in the web view; `off` are the features turned off. Answers who was connected to.
  const run = async (body, off = []) => {
    heard.clear();
    const page = http.createServer((q, r) => { r.setHeader("content-type", "text/html"); r.end(q.url === "/page" ? "<!doctype html><title>-</title><body>" + body : ""); }), port = await listen(page);
    const view = spawn(program, [`http://127.0.0.1:${port}/page`, ...off], {stdio: ["ignore", "pipe", "inherit"]});
    try { await Promise.race([new Promise(done => view.stdout.once("data", done)), wait(20000).then(() => { throw Error("the page did not load"); })]); await wait(1500); return [...heard].sort(); }
    finally { view.kill(); page.close(); page.closeAllConnections(); }
  };
  try {
    execFileSync("xcrun", ["swiftc", "-swift-version", "5", "-module-cache-path", path.join(folder, "cache"), path.join(__dirname, "figure-webkit.swift"), "-o", program], {stdio: "inherit"});
    const attr = s => s.replaceAll("&", "&amp;").replaceAll('"', "&quot;"), theme = {dark: false, vars: {}};
    const outside = link(await ear("outside")) + script("a.click();"), figures = [];
    for (const [name, way] of Object.entries(WAYS)) figures.push(`<iframe sandbox="allow-scripts" srcdoc="${attr(WaffleAgentArtifact.buildDocument({html: way(await ear(name)), title: name}, {instanceId: name, theme}))}"></iframe>`);
    assert.deepEqual(await run(figures.join("") + outside), ["outside"], "only the link outside a figure is heard");
    const features = /for feature in features where \[(.*?)\]/.exec(fs.readFileSync(path.join(ROOT, "native/macos/main.swift"), "utf8"))[1].match(/\w+/g);
    assert.deepEqual(await run(outside, features), [], "and not with the features that the macOS app turns off");
    console.log("PASS figures in WebKit: " + figures.length + " ways of a click, and the early connection turned off");
  } finally { for (const s of servers) s.close(); fs.rmSync(folder, {recursive: true, force: true}); }
})().then(() => process.exit(), e => { console.error(e); process.exit(1); });
