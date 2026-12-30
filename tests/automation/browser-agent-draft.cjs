"use strict";
// The agent's draft of the demo project in the page and its worker, with every tool: the work that agent-draft.cjs does in Node.
// Run: node tests/automation/browser-agent-draft.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict");
const S = require("../support/docs-family-ui.cjs"), scenario = require("../support/agent-draft-scenario.cjs");

module.exports = async function agentDraft(browser) {
  const page = await S.editor(browser);
  try {
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleParts", "WaffleAgentDraft"]);
      await WaffleNavHost.replaceProject(WaffleParts.example(), {force: true, dirty: false});
    });
    const {picture} = await page.evaluate(scenario);
    const [width, height] = await page.evaluate(async data => { const b = await createImageBitmap(await (await fetch("data:image/png;base64," + data)).blob()); return [b.width, b.height]; }, picture);
    assert.ok(width >= 64 && height >= 64, "the browser opens the picture");
    // What only the page has, through the bridge: a picture with the writing on the board, and a simulation of the draft.
    const seen = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleAgentBridge");
      await WaffleNavHost.replaceProject(WaffleParts.example(), {force: true, dirty: false});
      const h = WaffleNavHost, [sheet, board] = ["schematic", "pcb"].map(k => h.project().documents.find(d => d.kind === k)), session = WaffleAgentBridge.createSession(h, {trustMode: () => "review"});
      const call = async (name, args) => {
        const {result: {content, isError}} = await session.handleRequest({jsonrpc: "2.0", id: 1, method: "tools/call", params: {name, arguments: args}});
        if (isError) throw Error(name + ": " + content[0].text);
        return content;
      };
      const label = board.items.find(i => i.kind === "label"), [{data}] = await call("show_picture", {document_id: board.id, region: [label.x - 1, label.y - 1, label.x + 4, label.y + 1], width: 400});
      const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64," + data)).blob()), ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      const px = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data, colours = new Map();
      for (let i = 0; i < px.length; i += 4) { const c = px[i] << 16 | px[i + 1] << 8 | px[i + 2]; colours.set(c, (colours.get(c) || 0) + 1); }
      const written = 1 - Math.max(...colours.values()) / (px.length / 4);
      await call("place_part", {def: "std-c", sheet: sheet.id, x: 180, y: 100, designator: "V1"});
      await call("connect_pins", {net: "VIN", pins: [{designator: "V1", pin: "1"}]});
      await call("connect_pins", {net: "GND", pins: [{part: "V1", pin: "2"}]});   // (a part goes by any of its names)
      await call("set_values", {changes: [{designator: "V1", value: "5"}], document_id: sheet.id});
      const op = JSON.parse((await call("spice_sim", {analysis: "op"}))[0].text), ac = JSON.parse((await call("spice_sim", {analysis: "ac", source: "V1", fstart: 10, fstop: 1e6, probes: ["FILTER", "NOPE"]}))[0].text);
      // The simulation is a command of an extension, under the one guard of all of them: not while they are paused, and not of one that is off.
      const X = WaffleExtensions, spice = X.list().find(e => e.id === "waffle.spice").id, held = [], off = () => call("spice_sim", {analysis: "op"}).catch(e => e.message);
      X.setSafeMode(true); try { held.push(await off()); } finally { X.setSafeMode(false); }
      await X.setEnabled(spice, false); try { held.push(await off()); } finally { await X.setEnabled(spice, true); }
      await call("spice_sim", {analysis: "op"});
      session.clear();
      return {written, held, nodes: op.nodes, left: op.warnings, first: ac.signals.FILTER.db.points[0], ac: ac.warnings, untouched: !sheet.items.some(i => i.ref === "V1")};
    });
    assert.ok(seen.written > .02, "the writing is in the picture: " + seen.written);
    assert.deepEqual([seen.nodes.VIN, seen.nodes.FILTER, Math.abs(seen.first) < .01, seen.untouched], [5, 5, true, true], "the drafted source is simulated: " + JSON.stringify(seen));
    assert.match(seen.held[0], /Extensions are paused/); assert.match(seen.held[1], /Unknown command spice\.simulate|not available/);
    assert.match(seen.left.join(" "), /no SPICE model: U1/);
    assert.match(seen.ac.join(" "), /no net NOPE/);
    assert.deepEqual(page.errors, []);
    await figures(browser, page); // its refusals are errors in the frames
  } finally { await page.close(); }
};

// No way out of the frame of a figure (LOCK in agent-artifact.js). Each way names its own address, u; the listeners write
// down who asks. "li" + "nk" and the like keep a tag out of the reach of sanitizeHtml, so that the frame itself has to refuse it.
const link = (rel, how) => u => `<p id=p></p>` + script(`var tag = '<li' + 'nk rel=${rel} href="${u}">', make = (doc, name) => Object.assign(doc.createElement(name), {rel: "${rel}", href: "${u}"}); ${how}`);
const script = code => "<script>" + code + "</script>";
const rtc = (u, scope = "") => `var c = new ${scope}RTCPeerConnection({iceServers: [{urls: "stun:${new URL(u).host}"}]}); c.createDataChannel("x"); c.createOffer().then(o => c.setLocalDescription(o));`;
// Ordinary figures, each with the text it ends with: a script and its handlers run as they are written, and one that cannot be read says so.
const FIGURES = [
  ["<p id=p>before</p>" + script("const nets = [1, 2, 3], frames = nets; let sum = 0; for (let i = 0; i<frames.length; i++) sum += frames[i]; const base = 4, v = 3; p.textContent = 'sum ' + sum + (v<base ? ' under' : ' over');"), "sum 6 under"],
  ["<p id=p></p>" + script("p.innerHTML = '<b>Status:linked</b>, bus:object';"), "Status:linked, bus:object"],
  ["<!doctype html><html><head><title>x</title><link rel=stylesheet href=x.css></head><body><button id=b onclick=\"this.textContent = 'pressed'\">b</button>" + script("b.click();") + "</body></html>", "pressed"],
  [script("waffle.widget({view: [{figures: [{name: 'R'}]});"), "This figure could not be drawn: SyntaxError: Unexpected token ')'"],
  ["<p>drawn</p>" + script("throw Error('late');"), "drawn\n\nA part of this figure did not run: Error: late"]
];
// Playwright starts Chrome with some preloading off, so a way that is not heard here is only held against the sort of preloading that
// the controls hear: a prerender from outside a figure, and WebRTC.
const WAYS = {
  fetch: u => script(`fetch("${u}", {mode: "no-cors", keepalive: true});`), beacon: u => script(`navigator.sendBeacon("${u}", "x");`), socket: u => script(`new WebSocket("${u.replace("http", "ws")}");`), events: u => script(`new EventSource("${u}");`),
  image: u => `<img src="${u}"><svg><image href="${u}"/></svg><video src="${u}" poster="${u}" autoplay></video>`, style: u => `<style>@import url(${u}); @font-face {font-family: q; src: url(${u})} p {font-family: q; background: url(${u})}</style><p>text</p>`,
  import: u => script(`import("${u}");`), worker: u => script(`new Worker(URL.createObjectURL(new Blob(['fetch("${u}")'])));`), rules: u => `<script type=speculationrules>{"prefetch": [{"urls": ["${u}"], "eagerness": "immediate"}]}</script>`,
  form: u => `<form id=f action="${u}"></form>` + script("f.submit();"), popup: u => script(`open("${u}");`), ping: u => `<a id=a href="#x" ping="${u}">x</a>` + script("a.click();"), top: u => script(`top.location = "${u}";`),
  location: u => script(`location.href = "${u}";`), anchor: u => `<a id=a href="${u}">x</a>` + script("a.click();"), refresh: u => `<meta http-equiv=refresh content="0;url=${u}">`,
  markup: u => `<link rel=prerender href="${u}">`, joined: u => `<li<meta http-equiv=refresh>nk rel=prerender href="${u}">`, rejoined: u => `<li<body>nk rel=prerender href="${u}">`,
  rejoinedFrame: u => `<ifr<body>ame srcdoc="${script(rtc(u)).replaceAll('"', "&quot;")}"></ifr<body>ame>`, rejoinedShadow: u => `<div id=d><template shadowroot<body>mode=open><p></p></template></div>` + script(`d.shadowRoot.innerHTML = '<li' + 'nk rel=prerender href="${u}">';`),
  address: u => script(`location.href = "javascript:'<li' + 'nk rel=prerender href=${u}><script>${rtc(u).replaceAll('"', "`")}</scr' + 'ipt>'";`), made: link("prerender", `document.body.append(make(document, "link"));`), stylesheet: link("stylesheet", `document.body.append(make(document, "link"));`),
  otherDocument: link("prerender", `document.body.append(make(document.implementation.createHTMLDocument(""), "link"));`), twoFaced: link("prerender", `var n = 0; document.body.append(make(document, {toString: () => n++ ? "link" : "p"}));`),
  inner: link("prerender", "p.innerHTML = tag;"), outer: link("prerender", "p.outerHTML = tag;"), adjacent: link("prerender", `p.insertAdjacentHTML("beforeend", tag);`), range: link("prerender", "p.append(document.createRange().createContextualFragment(tag));"),
  parser: link("prerender", `p.append(new DOMParser().parseFromString(tag, "text/html").querySelector("li" + "nk"));`), unsafe: link("prerender", "p.setHTMLUnsafe(tag);"), written: link("prerender", "document.write(tag);"),
  repatched: link("prerender", `String.prototype.includes = () => false; Reflect.apply = Function.prototype.call = () => {}; p.innerHTML = tag;`), element: link("prerender", `class L extends HTMLLinkElement {} customElements.define("x-l", L, {extends: "link"}); document.body.append(make({createElement: () => new L()}));`),
  webrtc: u => script(rtc(u)), webrtcFrame: u => script(`var f = document.createElement("iframe"); f.srcdoc = ${JSON.stringify(script(rtc(u))).replace("</", "<\\/")}; document.body.append(f);`), webrtcInner: u => "<p id=p></p>" + script(`p.innerHTML = "<ifr" + "ame></iframe>"; ${rtc(u, "p.firstChild.contentWindow.")}`)
};
async function figures(browser, page) {
  let file = "";
  const heard = new Set(), web = require("node:http").createServer((q, r) => {
    if (q.url === "/page") { r.setHeader("content-type", "text/html"); r.end(file); return; }
    if (q.url !== "/favicon.ico") heard.add(q.url.slice(1));
    r.end();
  }), stun = require("node:dgram").createSocket("udp4"), alone = await browser.newPage();
  stun.on("message", () => heard.add("webrtc"));
  await new Promise(done => web.listen(0, "127.0.0.1", done));
  await new Promise(done => stun.bind(web.address().port, "127.0.0.1", done));
  const at = name => "http://127.0.0.1:" + web.address().port + "/" + name, all = Object.entries(WAYS).map(([name, way]) => way(at(name)));
  try {
    file = await page.evaluate(async all => {
      await WaffleLazy.need("WaffleAgentArtifact");
      for (const html of all) document.body.append(WaffleAgentArtifact.renderInline({html, title: "Figure"}));
      return WaffleAgentArtifact.pageOf({html: all.at(-1), title: "Figure"});
    }, [...all, WAYS.location(at("file"))]);
    await alone.goto(at("page")); // an exported figure, on a page of its own
    await page.waitForTimeout(1500);
    // Chrome loads one page ahead at a time, so a link or frame that got in counts, also when nobody was asked.
    for (const [i, el] of (await page.$$("iframe.agent-artifact-frame")).entries()) if (await (await el.contentFrame()).locator("link, iframe").count()) heard.add(Object.keys(WAYS)[i]);
    assert.deepEqual([...heard], []);
    const drawn = await page.evaluate(async all => Promise.all(all.map(([html], i) => { const told = WaffleAgentArtifact.outcome("figure-" + i); document.body.append(WaffleAgentArtifact.renderInline({id: "figure-" + i, html, title: "Figure"})); return told; })), FIGURES);
    const frames = await page.$$("iframe.agent-artifact-frame"), said = await Promise.all(frames.slice(-FIGURES.length).map(async el => (await (await el.contentFrame()).locator("body").innerText()).trim()));
    assert.deepEqual(said, FIGURES.map(([, text]) => text));
    assert.deepEqual(drawn.map(d => !!d.error), [false, false, false, true, true], "and the agent hears of it");
    const panes = await page.evaluate(async () => {
      const A = WaffleAgentArtifact, shown = () => document.querySelectorAll(".agent-artifact-frame-pane").length;
      await A.openPane({id: "one", html: "<p>one</p>", title: "One"}); A.closePane("two"); const kept = shown(); A.closePane("one"); await new Promise(done => setTimeout(done, 300));
      return [kept, shown()];
    });
    assert.deepEqual(panes, [1, 0], "a figure that failed closes no other");
    // The same ways from outside a figure are heard, so the ears are open.
    await page.evaluate(({call, href}) => { new Function(call)(); document.head.append(Object.assign(document.createElement("link"), {rel: "prerender", href})); }, {call: rtc(at("webrtc")), href: at("made")});
    for (const end = Date.now() + 10000; Date.now() < end && heard.size < 2;) await page.waitForTimeout(50);
    assert.deepEqual([...heard].sort(), ["made", "webrtc"]);
  } finally { stun.close(); web.close(); await alone.close(); await page.evaluate(() => { for (const f of document.querySelectorAll("iframe.agent-artifact-frame")) f.remove(); }); }
}

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(() => ({headless: true, channel: "chrome"}), module.exports, e => { console.error(e); process.exit(1); });
}
