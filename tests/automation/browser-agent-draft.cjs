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
      session.clear();
      return {written, nodes: op.nodes, left: op.warnings, first: ac.signals.FILTER.db.points[0], ac: ac.warnings, untouched: !sheet.items.some(i => i.ref === "V1")};
    });
    assert.ok(seen.written > .02, "the writing is in the picture: " + seen.written);
    assert.deepEqual([seen.nodes.VIN, seen.nodes.FILTER, Math.abs(seen.first) < .01, seen.untouched], [5, 5, true, true], "the drafted source is simulated: " + JSON.stringify(seen));
    assert.match(seen.left.join(" "), /no SPICE model: U1/);
    assert.match(seen.ac.join(" "), /no net NOPE/);
    await figures(page);
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
};

// Nothing leaves the frame of a figure: neither by WebRTC, also of a frame that it makes, nor by going to another address.
async function figures(page) {
  const heard = [], stun = require("node:dgram").createSocket("udp4"), web = require("node:http").createServer((q, r) => { heard.push(q.url); r.end(); });
  stun.on("message", () => heard.push("STUN"));
  await Promise.all([new Promise(done => stun.bind(0, "127.0.0.1", done)), new Promise(done => web.listen(0, "127.0.0.1", done))]);
  try {
    const call = `var c = new RTCPeerConnection({iceServers: [{urls: "stun:127.0.0.1:${stun.address().port}"}]}); c.createDataChannel("x"); c.createOffer().then(o => c.setLocalDescription(o));`;
    const frame = `var f = document.createElement("iframe"); f.srcdoc = ${JSON.stringify("<script>" + call + "</script>").replace("</", "<\\/")};`, script = code => "<script>try { " + code + " } catch {}</script>";
    const tries = [script(call), script(frame + "document.body.append(f);"), script(frame + "MutationObserver.prototype.observe = Element.prototype.remove = () => {}; document.body.append(f); for (const e = Date.now() + 300; Date.now() < e;);"),
      "<p id=p></p>" + script(frame + "p.attachShadow({mode: \"closed\"}).append(f);"), script(`location.href = "http://127.0.0.1:${web.address().port}/away"`)];
    await page.evaluate(async all => { await WaffleLazy.need("WaffleAgentArtifact"); for (const html of all) document.body.append(WaffleAgentArtifact.renderInline({html, title: "Figure"})); }, tries);
    await page.waitForTimeout(1500);
    assert.deepEqual(heard, []);
    // The same call from outside a figure is heard, so the ears are open.
    await page.evaluate(code => { new Function(code)(); }, call);
    for (const end = Date.now() + 10000; Date.now() < end && !heard.length;) await page.waitForTimeout(50);
    assert.equal(heard[0], "STUN");
  } finally { stun.close(); web.close(); await page.evaluate(() => { for (const f of document.querySelectorAll("iframe.agent-artifact-frame")) f.remove(); }); }
}

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(() => ({headless: true, channel: "chrome"}), module.exports, e => { console.error(e); process.exit(1); });
}
