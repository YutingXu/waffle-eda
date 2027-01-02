"use strict";
// Pairing round trip, Starter host, reviewed edit locks, and same-network sessions (direct & host
// sockets) in two Chrome windows through the real Share dialog, served by the relay's --dev mode.
//   NODE_PATH=…/node_modules node tests/project/collab-pair-browser.cjs [--shots docs/images | --edit-locks]
const assert = require("node:assert/strict"), {spawn} = require("node:child_process"), fs = require("node:fs"), path = require("node:path");
const ROOT = path.resolve(__dirname, "../.."), shots = (i => i >= 0 ? path.resolve(process.argv[i + 1]) : null)(process.argv.indexOf("--shots")); let chromium;
try { ({chromium} = require("../support/playwright.cjs")); } catch { console.log("collab-pair-browser: SKIP (no playwright-core)"); process.exit(0); }
const chrome = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(c => c && fs.existsSync(c));
if (!chrome) { console.log("collab-pair-browser: SKIP (no Chrome)"); process.exit(0); }
function relay() {
  return new Promise((resolve, reject) => {
    const p = spawn("python3", ["-I", path.join(ROOT, "collab/relay/waffle_relay.py"), "--dev", "--port", "0", "--quiet"], {stdio: ["ignore", "pipe", "pipe"]}); let out = "";
    const seen = d => { out += d; const m = /ws:\/\/127\.0\.0\.1:(\d+)/.exec(out); if (m) resolve({p, port: +m[1]}); };
    p.stdout.on("data", seen); p.stderr.on("data", seen); p.on("exit", c => reject(Error("relay exited " + c + ": " + out)));
  });
}
async function editor(browser, port, name, relayUrl, {prefs = {}, setup} = {}) {
  const ctx = await browser.newContext({viewport: {width: 1280, height: 860}});
  await ctx.addInitScript(([name, relayUrl, prefs]) => {
    try {
      localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1,
        values: {"general.startPage": "never", "collab.displayName": name, "collab.realtime": true, "collab.relay": relayUrl, ...prefs}}));
    } catch {}
  }, [name, relayUrl, prefs]);
  const page = await ctx.newPage(), errors = []; page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(15000); const setupResult = await setup?.(page);
  await page.goto("http://127.0.0.1:" + port + "/app/index.html"); await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.() && globalThis.WaffleLazy);
  await page.evaluate(() => WaffleLazy.need(["WaffleCollabPresence", "WaffleCollabTransport"])); return {ctx, page, errors, setup: setupResult};
}
const dialog = page => page.locator("dialog.collab-dialog[open]"); const networkExplanation = page => page.getByRole("dialog", {name: "Let Waffle use the local network?", exact: true});
const docIds = page => page.evaluate(() => WaffleNavHost.project().documents.map(d => d.id).join());
const addVia = (page, via) => page.evaluate(v => {
  const h = WaffleNavHost, b = h.project().documents.find(d => d.kind === "pcb") || h.project().documents[0]; h.edit(() => b.items.push(v));
}, via);
const hasItem = (page, id, timeout = 10000) => page.waitForFunction(id => WaffleNavHost.project().documents.some(d => d.items.some(i => i.id === id)), id, {timeout});
const quietNudge = page => page.evaluate(() => {
  const it = WaffleNavHost.project().documents.find(d => d.kind === "pcb").items.find(i => typeof i.x === "number"); it.x += 0.125; return {id: it.id, x: it.x};
});
const closeAll = editors => Promise.all(editors.map(e => e.ctx.close())); const allErrors = editors => editors.flatMap(e => e.errors);
async function autosaved(page, id) {
  for (let t = 0; t < 40; t++) {
    if (await page.evaluate(async id => {
      const slot = WaffleNavHost.activeSession()?.autosave?.slot; const latest = (await WaffleAutosave.list()).filter(m => m.slot === slot).sort((a, b) => b.ts - a.ts)[0];
      return !!latest && JSON.stringify(await WaffleAutosave.read(latest.id)).includes(id);
    }, id)) return true;
    await page.waitForTimeout(250);
  }
  return false;
}
async function shoot(page, name, target = dialog(page)) {
  if (!shots) return;
  for (const theme of ["dark", "light"]) {
    await page.evaluate(t => WaffleTheme.set({preset: t}, {persist: false}), theme); await target.screenshot({path: path.join(shots, name + "-" + theme + ".png"), animations: "disabled"});
  }
  await page.evaluate(() => WaffleTheme.set({preset: "dark"}, {persist: false}));
}
async function pairByCode(A, B, {relayUrl = "", label = "", checkField = false} = {}) {
  await A.click("#collab-share"); await dialog(A).getByRole("button", {name: "Start session"}).click(); await A.waitForFunction(() => WaffleCollabLive.session()?.t?.state === "open");
  if (relayUrl) { await dialog(A).locator("summary", {hasText: "Other ways to connect"}).click(); assert.equal(await dialog(A).locator("svg.collab-qr").count(), 1, label + ": QR code"); }
  await dialog(A).getByRole("button", {name: "Create pairing code"}).click();
  await A.waitForFunction(() => /^atrium-offer\./.test(document.querySelector("dialog.collab-dialog[open] textarea[readonly]")?.value || ""));
  const code = await dialog(A).getByLabel("Pairing code").inputValue(); await B.click("#collab-share"); const field = dialog(B).locator("textarea").first();
  if (checkField) {
    for (const [val, re] of [["atrium-reply.z.abc", /pairing reply/], ["192.168.1.20:48765", /An address/], [code.replace(/(.{70})/g, "$1\n"), /A pairing code/]]) {
      await field.fill(val); assert.match(await dialog(B).locator(".ui-prop-help[aria-live]").textContent(), re, label + ": recognise " + re);
    }
    if (!relayUrl) await shoot(B, "collab-share");
  } else await field.fill(code);
  await field.press("Enter"); await B.waitForFunction(() => /^atrium-reply\./.test(document.querySelector("dialog.collab-dialog[open] textarea")?.value || ""));
  const reply = await dialog(B).getByLabel("Your reply").inputValue(); if (checkField) assert.ok(!reply.includes(code.slice(14, 60)), label + ": reply differs from code");
  const replyField = dialog(A).getByLabel("Their reply"); await replyField.fill(reply); if (checkField && !relayUrl) await shoot(A, "collab-pairing"); await replyField.press("Enter");
  await B.waitForFunction(() => WaffleCollabLive.session()?.r, null, {timeout: 30000});
}
async function pairing(browser, port, relayUrl, label) {
  const [alice, bob] = await Promise.all(["Alice", "Bob"].map(n => editor(browser, port, n, relayUrl))), A = alice.page, B = bob.page;
  await A.evaluate(() => WaffleNavHost.replaceProject(WaffleParts.example(), {force: true, copy: true, dirty: false}));
  for (const page of [A, B]) await page.locator("#collab-share").waitFor({state: "visible"}).catch(async () => {
    const info = await page.evaluate(() => {
      const b = document.querySelector("#collab-share"), r = b.getBoundingClientRect();
      return {hidden: b.hidden, w: r.width, h: r.height, d: getComputedStyle(b).display, parent: b.parentElement?.id};
    });
    throw Error("Share not visible: " + JSON.stringify(info));
  });
  await pairByCode(A, B, {relayUrl, label, checkField: true}); assert.equal(await docIds(B), await docIds(A), label + ": Bob has Alice's project");
  assert.equal(await A.evaluate(() => WaffleCollabLive.session().t.protocol), 6, label + ": Alice uses protocol 6");
  assert.equal(await B.evaluate(() => WaffleCollabLive.session().t.protocol), 6, label + ": Bob uses protocol 6");
  assert.ok(await autosaved(B, (await docIds(B)).split(",")[0]), label + ": Bob's copy autosaved"); await addVia(A, {id: "paired-via", kind: "via", x: 5, y: 5, diameter: .8});
  const viaSeen = await hasItem(B, "paired-via", 8000).then(() => true, () => false);
  if (viaSeen) {
    assert.equal(await B.evaluate(() => WaffleNavHost.isDirty()), false, label + ": Alice's edit leaves Bob saved");
    assert.ok(await autosaved(B, "paired-via"), label + ": Bob autosaved with Alice's edit");
  }
  const chip = await A.waitForFunction(() => [...document.querySelectorAll("dialog.collab-dialog[open] .collab-chip")]
    .map(c => c.textContent).join("|"), null, {timeout: 8000}).then(h => h.jsonValue());
  assert.match(chip, /Bob · /, label + ": Bob listed"); await dialog(A).locator(".collab-chip").first().press("Enter");
  assert.match(await dialog(A).locator('[aria-label="People in this session"] + p').textContent(), /end-to-end encrypted/); const quiet = await quietNudge(A);
  await A.evaluate(() => WaffleCollabLive.leave());
  const repaired = await B.waitForFunction(q => WaffleNavHost.project().documents.flatMap(d => d.items)
    .find(i => i.id === q.id)?.x === q.x, quiet, {timeout: 8000}).then(() => true, () => false);
  assert.ok(repaired, label + ": audit repair reached Bob before leave"); await B.waitForFunction(() => !WaffleCollabLive.active(), null, {timeout: 15000});
  assert.deepEqual(allErrors([alice, bob]), [], label + ": no page errors"); await closeAll([alice, bob]); return {viaSeen, chip};
}
async function starterHost(browser, port) {
  const [alice, bob] = await Promise.all(["Alice", "Bob"].map(n => editor(browser, port, n, ""))), A = alice.page, B = bob.page;
  assert.equal(await A.evaluate(() => WaffleNavHost.isStarter()), true); await pairByCode(A, B); await addVia(B, {id: "bob-via", kind: "via", x: 5, y: 5, diameter: .8, drill: .4});
  await hasItem(A, "bob-via"); assert.deepEqual(await A.evaluate(() => ({starter: WaffleNavHost.isStarter(), dirty: WaffleNavHost.isDirty()})), {starter: false, dirty: true});
  assert.ok(await autosaved(A, "bob-via"));
  const opened = await A.evaluate(async () => {
    const p = WaffleParts.example(); p.name = "Other"; await WaffleNavHost.openProject(p, {copy: true});
    return WaffleNavHost.sessions().some(s => s.project.documents.some(d => d.items.some(i => i.id === "bob-via")));
  });
  assert.equal(opened, true); await A.evaluate(() => WaffleCollabLive.leave()); assert.deepEqual(allErrors([alice, bob]), []); await closeAll([alice, bob]);
}
async function reviewedEditLocks(browser, port) {
  const url = "ws://127.0.0.1:" + port, [reviewer, holder] = await Promise.all(["Reviewer", "Holder"].map(n => editor(browser, port, n, url))); const A = reviewer.page, B = holder.page;
  const state = page => page.evaluate(() => (WaffleCollabLive.flush(),
    {design: WaffleNavHost.project(), steps: WaffleNavHost.undoSteps().history.length, personal: WaffleCollabLive.historyAvailability()}));
  const width = p => p.documents.find(d => d.id === "board").items.find(i => i.id === "clock").width;
  const claim = async id => {
    await B.evaluate(id => { const h = WaffleNavHost; h.selectDocument("board"); h.setTool("move-object"); h.select([id]); }, id);
    await A.waitForFunction(id => WaffleCollabLive.peers().some(p => p.lock?.length === 1 && p.lock[0] === id), id);
  };
  const peerWidth = v => B.waitForFunction(v => WaffleNavHost.docById("board").items.find(i => i.id === "clock").width === v, v);
  try {
    await Promise.all([A, B].map(p => p.evaluate(() => {
      globalThis.ATRIUM_UNDO_VERIFY = "throw"; return WaffleLazy.need(["WaffleRules", "WaffleUndoStore", "WaffleExtensions", "WaffleAI"]);
    })));
    const bench = await A.evaluate(require("../analysis/calculator-design.js"));
    await A.evaluate(async p => { Waffle.validate(p); await WaffleNavHost.replaceProject(p, {force: true, dirty: false}); WaffleNavHost.selectDocument("board"); }, bench);
    const invite = await A.evaluate(async u => (await WaffleCollabLive.start(u)).link, url); await B.evaluate(link => WaffleCollabLive.join(link), invite);
    await Promise.all([A, B].map(p => p.waitForFunction(() => WaffleCollabLive.session()?.r && WaffleCollabLive.peers().some(x => x.personalUndo) && WaffleNavHost.docById("board"))));
    await A.locator("details[data-menu=tools] > summary").click(); await A.locator('details[data-menu=tools] [data-action="calculators"]').click();
    await A.evaluate(() => WaffleNavHost.select(["clock"])); const apply = A.locator(".panel-calc:visible").getByRole("button", {name: "Apply", exact: true});
    await A.waitForFunction(() => document.querySelector(".calc-proposal:not([hidden]) .ui-notice-text")?.textContent.startsWith("Track width"));
    const base = await state(A), remote = await state(B); assert.deepEqual([remote.design, base.personal], [base.design, {undo: false, redo: false}]);
    await claim("clock"); await apply.click(); assert.match(await A.locator("#status").textContent(), /Holder.*CLOCK/); assert.deepEqual(await state(A), base);
    const denied = await A.evaluate(async () => {
      const h = WaffleNavHost, p = h.project(), i = h.docById("board").items.find(x => x.id === "clock");
      const ops = [{op: "set", target: "item", document: "board", id: i.id, path: ["width"], before: i.width, after: .18}];
      const saved = WaffleAI.apply({project: p, currentProject: h.project, defs: h.defs(), edit: h.edit}, {format: "atrium-ai", version: 2, project: p.name, ops});
      const script = await WaffleExtensions.runScript('return await api.transaction("Edit width", tx => tx.update("clock", {width: .18}));');
      return {saved, script: script.ok, blocked: script.value?.blocked, applied: script.value?.applied, steps: script.undoSteps};
    });
    assert.deepEqual([denied, await state(A), await state(B)], [{saved: 0, script: true, blocked: true, applied: 0, steps: 0}, base, remote]); await claim("spare"); await apply.click();
    const accepted = await state(A), after = width(accepted.design); assert.notEqual(after, width(base.design)); const expected = structuredClone(base.design);
    expected.documents.find(d => d.id === "board").items.find(i => i.id === "clock").width = after;
    assert.deepEqual(accepted, {design: expected, steps: base.steps + 1, personal: {undo: true, redo: false}}); await peerWidth(after); assert.deepEqual((await state(B)).design, expected);
    await A.evaluate(() => WaffleNavHost.act("undo")); await peerWidth(width(base.design)); const undone = await state(A);
    assert.deepEqual([undone.design, (await state(B)).design, undone.personal], [base.design, remote.design, {undo: false, redo: true}]);
    await B.evaluate(() => { const h = WaffleNavHost; h.setTool("select"); h.select([]); }); await A.waitForFunction(() => WaffleCollabLive.peers().every(p => !p.lock?.length));
    await A.bringToFront();
    for (const cancel of [true, false]) {
      const initial = (await state(A)).design;
      const at = await A.evaluate(() => {
        const h = WaffleNavHost, track = h.doc().items.find(i => i.id === "clock"); h.setTool("select"); h.select([track.id]); h.view().fit(h.doc(), h.defs()); h.redraw();
        const [a, b] = track.points, [x, y] = h.view().worldToScreen(a.map((v, axis) => v + (b[axis] - v) / 4)), rect = h.canvas().getBoundingClientRect();
        return [x + rect.left, y + rect.top];
      });
      await A.mouse.move(...at); await A.mouse.down(); await A.mouse.move(at[0] + 35, at[1] + 22, {steps: 3}); await A.waitForFunction(() => WaffleNavHost.drag()?.before);
      const nextWidth = await B.evaluate(() => {
        const h = WaffleNavHost, spare = h.docById("board").items.find(i => i.id === "spare");
        h.edit(() => { spare.width += .01; }, "Set spare track width", [spare]); WaffleCollabLive.flush(); return spare.width;
      });
      await A.waitForFunction(() => WaffleCollabLive.session()?.dragMessages?.messages.length > 0);
      assert.notEqual(await A.evaluate(() => WaffleNavHost.docById("board").items.find(i => i.id === "spare").width), nextWidth); if (cancel) await A.keyboard.press("Escape");
      await A.mouse.up(); await A.waitForFunction(v => !WaffleNavHost.drag() && WaffleNavHost.docById("board").items.find(i => i.id === "spare").width === v, nextWidth);
      const exp = structuredClone(initial); exp.documents.find(d => d.id === "board").items.find(i => i.id === "spare").width = nextWidth;
      if (!cancel) {
        const pts = (await state(A)).design.documents.find(d => d.id === "board").items.find(i => i.id === "clock").points;
        assert.notDeepEqual(pts, exp.documents.find(d => d.id === "board").items.find(i => i.id === "clock").points);
        await B.waitForFunction(pts => JSON.stringify(WaffleNavHost.docById("board").items.find(i => i.id === "clock").points) === JSON.stringify(pts), pts);
        await A.evaluate(() => WaffleNavHost.act("undo"));
      }
      assert.deepEqual((await state(A)).design, exp); await B.waitForFunction(exp => WaffleProposal.equal(WaffleNavHost.project(), exp), exp);
      assert.deepEqual((await state(B)).design, exp);
    }
    assert.deepEqual(allErrors([reviewer, holder]), []);
  } finally { await closeAll([reviewer, holder]); }
}
const LAN_HELPER = ["import json, sys", "sys.path.insert(0, sys.argv[1])", "import lan_relay as L",
  'opts = json.loads(sys.argv[5]) if len(sys.argv) > 5 and sys.argv[5] else {}',
  'lan = L.LanRelay(addresses=[], advertise=False)', 'r = lan.start(sys.argv[2], sys.argv[3], sys.argv[4], host=opts.get("host"), proto=opts.get("proto"))', 'r["addresses"] = ["127.0.0.1"]', "print(json.dumps(r), flush=True)",
  "for line in sys.stdin:", "    line = line.strip()", '    if line.startswith("host "): lan.set_host(line[5:])',
  '    elif line == "stop": break', 'lan.stop()', 'print("stopped", flush=True)'].join("\n") + "\n";
async function lanBridge(ctx, state) {
  await ctx.exposeFunction("testLanStart", (room, salt, name, options) => new Promise((resolve, reject) => {
    const proc = spawn("python3", ["-I", "-c", LAN_HELPER, path.join(ROOT, "native/linux"), room, salt, name, JSON.stringify(options || {})], {stdio: ["pipe", "pipe", "inherit"]});
    state.proc = proc; state.name = name; let out = "";
    proc.stdout.on("data", d => {
      out += d; if (!state.started && out.includes("\n")) { state.started = JSON.parse(out.split("\n")[0]); resolve(state.started); }
      if (out.includes("stopped")) state.stopped = true;
    });
    proc.on("exit", c => { if (!state.started) reject(Error("lan helper exited " + c)); });
  }));
  await ctx.exposeFunction("testLanHost", h => { state.host = h; state.proc?.stdin.write("host " + h + "\n"); return {ok: true}; });
  await ctx.exposeFunction("testLanStop", () => { state.proc?.stdin.write("stop\n"); return {stopped: true}; });
  await ctx.exposeFunction("testLanBrowse", () => ({sessions: state.started ? [{name: state.name, address: "127.0.0.1", port: state.started.port}] : []}));
}
const BRIDGE = fs.readFileSync(path.join(ROOT, "native/bridge.js"), "utf8");
const LAN_SOCKET_CODE = BRIDGE.slice(BRIDGE.indexOf("  const lanSockets = new Map();"), BRIDGE.indexOf("  window.__waffleFolderChanged"));
const LAN_SOCKET_CLASS = /async lanSocket\((?:options)?\)\{return (.+?);\}\}/.exec(BRIDGE)?.[1];
async function hostSockets(ctx, state) {
  state.connects = []; state.held = null; state.release = () => { const h = state.held || []; state.held = null; for (const f of h) f(); };
  const sockets = new Map(), queues = new Map(); let next = 0;
  const emit = (page, m) => queues.set(page, (queues.get(page) || Promise.resolve()).then(() => page.evaluate(m => window.__testLanEvent(m), m)).catch(() => {}));
  await ctx.exposeBinding("testLanRequest", async ({page}, action, payload) => {
    assert.equal(action, "lanConnect"); const url = new URL(payload.url); state.connects.push(payload.url);
    if (url.protocol !== "ws:" || url.hostname !== "127.0.0.1") throw Error("Waffle connects only to ws:// addresses on this computer or the local network.");
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(payload.url), id = ++next; let opened = false;
      ws.binaryType = "arraybuffer";
      ws.onopen = () => { opened = true; sockets.set(id, ws); resolve({socket: id}); };
      ws.onerror = () => { if (!opened) reject(Error("No Waffle session answered at " + url.host + ".")); };
      ws.onmessage = e => {
        if (e.data instanceof ArrayBuffer || ArrayBuffer.isView(e.data)) {
          const buf = e.data instanceof ArrayBuffer ? Buffer.from(e.data) : Buffer.from(e.data.buffer, e.data.byteOffset, e.data.byteLength);
          emit(page, {type: "lanSocket", socket: id, event: "message", data: buf.toString("base64"), binary: true});
        } else {
          emit(page, {type: "lanSocket", socket: id, event: "message", data: String(e.data)});
        }
      };
      ws.onclose = () => { if (sockets.delete(id)) emit(page, {type: "lanSocket", socket: id, event: "close"}); };
    });
  });
  await ctx.exposeBinding("testLanPost", ({page}, text) => {
    const m = JSON.parse(text), ws = sockets.get(m.socket); if (!ws) return;
    if (m.action === "lanSend") {
      const payload = m.binary === true ? Buffer.from(m.data, "base64") : m.data;
      const bytes = m.binary === true ? payload.byteLength : payload.length;
      ws.send(payload);
      const drain = () => emit(page, {type: "lanSocket", socket: m.socket, event: "drain", bytes});
      if (state.held) state.held.push(drain); else drain();
    } else if (m.action === "lanClose") { sockets.delete(m.socket); ws.close(); }
  });
}
const listening = port => new Promise(resolve => {
  const s = require("node:net").connect(port, "127.0.0.1"); s.on("connect", () => { s.destroy(); resolve(true); }); s.on("error", () => resolve(false));
});
async function sameNetwork(browser, port, viaHost = false) {
  const state = {}, editors = await Promise.all(["Alice", "Bob", "Carol"].map(n => editor(browser, port, n, ""))), [alice, bob, carol] = editors;
  if (viaHost) assert.ok(LAN_SOCKET_CODE.includes("async function lanOpen") && LAN_SOCKET_CLASS);
  for (const e of editors) {
    await lanBridge(e.ctx, state); if (viaHost) await hostSockets(e.ctx, state);
    await e.page.evaluate(() => {
      window.WaffleHost = {lanAvailable: true, lanStart: (r, s, n, o) => testLanStart(r, s, n, o), lanHost: h => testLanHost(h), lanStop: () => testLanStop(), lanBrowse: () => testLanBrowse()};
    });
    if (viaHost) await e.page.evaluate(`(() => {
      const request = (a, p) => testLanRequest(a, p), send = t => testLanPost(t), stringify = JSON.stringify;
      ${LAN_SOCKET_CODE}
      window.__testLanEvent = lanSocketEvent; window.__testLanSockets = lanSockets; window.WaffleHost.lanSocket = async options => ${LAN_SOCKET_CLASS};
      const Plain = window.WebSocket; window.__plainSockets = []; window.WebSocket = new Proxy(Plain, {construct(t, a) { window.__plainSockets.push(String(a[0])); return new t(...a); }});
    })()`);
  }
  const A = alice.page, B = bob.page, C = carol.page; await A.evaluate(() => WaffleNavHost.replaceProject(WaffleParts.example(), {force: true, copy: true, dirty: false}));
  await A.click("#collab-share"); assert.equal(state.proc, undefined); await dialog(A).getByLabel("Visible on this network").check();
  await dialog(A).getByLabel("Session name").fill("Board review"); await dialog(A).getByRole("button", {name: "Start session"}).click();
  if (await A.evaluate(() => /Mac/i.test(navigator.platform))) {
    const sheet = networkExplanation(A); await sheet.waitFor(); assert.equal(state.proc, undefined);
    await shoot(A, "collab-lan-permission", sheet); await sheet.getByRole("button", {name: "Continue"}).click();
  }
  await A.waitForFunction(() => WaffleCollabLive.session()?.t?.state === "open" && document.querySelector("dialog.collab-dialog[open] .collab-code"));
  const code = (await dialog(A).locator(".collab-code").textContent()).trim(); assert.match(code, /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/); assert.equal(state.name, "Board review");
  await A.waitForFunction(() => true); assert.ok(state.host); await shoot(A, "collab-lan-host"); await B.click("#collab-share");
  await dialog(B).getByRole("button", {name: "Find sessions on this network"}).click();
  if (await B.evaluate(() => /Mac/i.test(navigator.platform))) await networkExplanation(B).getByRole("button", {name: "Continue"}).click();
  await dialog(B).getByRole("button", {name: /^Board review — 127\.0\.0\.1:/}).click(); await dialog(B).getByLabel("Session code").fill(code.toLowerCase().replace(/-/g, ""));
  await shoot(B, "collab-lan-join"); await dialog(B).getByLabel("Session code").press("Enter"); await B.waitForFunction(() => WaffleCollabLive.session()?.r, null, {timeout: 30000});
  assert.equal(await A.evaluate(() => WaffleCollabLive.session().t.protocol), 6, "sameNetwork: Alice uses protocol 6");
  assert.equal(await B.evaluate(() => WaffleCollabLive.session().t.protocol), 6, "sameNetwork: Bob uses protocol 6");
  assert.deepEqual([await docIds(B), await B.evaluate(() => WaffleCollabLive.session().host)], [await docIds(A), state.host]); await C.click("#collab-share");
  await dialog(C).locator("textarea").first().fill("127.0.0.1:" + state.started.port); assert.match(await dialog(C).locator(".ui-prop-help[aria-live]").textContent(), /An address/);
  await dialog(C).getByLabel("Session code").fill("AAAA-BBBB-CCCC-DDDD"); await dialog(C).getByRole("button", {name: "Join session"}).click();
  await C.waitForFunction(() => /room key does not match|Relay:/i.test(WaffleCollabLive.session()?.status
    || document.querySelector("dialog.collab-dialog[open]")?.textContent || ""), null, {timeout: 20000});
  assert.ok(!await C.evaluate(() => !!WaffleCollabLive.session()?.r)); await C.evaluate(() => WaffleCollabLive.leave());
  if (viaHost) {
    if (!await dialog(C).count()) await C.click("#collab-share"); await dialog(C).locator("textarea").first().fill("127.0.0.1:9");
    await dialog(C).getByLabel("Session code").fill("AAAA-BBBB-CCCC-DDDD"); await dialog(C).getByRole("button", {name: "Join session"}).click();
    await C.waitForFunction(() => /No Waffle session answered at 127\.0\.0\.1:9/.test(document.querySelector("dialog.collab-dialog[open]")?.textContent || ""), null, {timeout: 10000});
    const lan = "ws://127.0.0.1:" + state.started.port; assert.ok(state.connects.filter(u => u === lan).length >= 5 && state.connects.includes("ws://127.0.0.1:9"));
    const live = () => B.evaluate(() => { const t = WaffleCollabLive.session()?.t; return {joined: t?.joined?.(), stalls: t?.stats.stalls}; });
    const buffered = () => B.evaluate(() => [...window.__testLanSockets.values()].reduce((n, s) => n + s.bufferedAmount, 0)); assert.equal((await live()).joined, true);
    const before = {connects: state.connects.length, stalls: (await live()).stalls}, stalledAt = Date.now(); state.held = []; state.proc.kill("SIGSTOP");
    await addVia(B, {id: "stalled-via", kind: "via", x: 7, y: 7, diameter: .7}); let pending = 0;
    for (let k = 0; k < 150 && (await live()).joined !== false; k++) { pending = Math.max(pending, await buffered()); await new Promise(r => setTimeout(r, 100)); }
    const detectMs = Date.now() - stalledAt; assert.ok((await live()).joined === false && detectMs < 10000 && (await live()).stalls > before.stalls && pending > 0);
    for (let k = 0; k < 60 && state.connects.length === before.connects; k++) await new Promise(r => setTimeout(r, 100)); assert.ok(state.connects.length > before.connects);
    state.proc.kill("SIGCONT"); state.release(); const resumedAt = Date.now(); for (let k = 0; k < 200 && (await live()).joined !== true; k++) await new Promise(r => setTimeout(r, 100));
    assert.equal((await live()).joined, true); const rejoinMs = Date.now() - resumedAt;
    // What it sends on joining counts as buffered until the host reports that it left.
    for (let k = 0; k < 50 && await buffered(); k++) await new Promise(r => setTimeout(r, 100));
    assert.equal(await buffered(), 0); await hasItem(A, "stalled-via", 15000);
    state.stallRound = {detectMs, rejoinMs, redials: state.connects.length - before.connects, pending};
    for (const e of editors) assert.deepEqual((await e.page.evaluate(() => window.__plainSockets)).filter(u => !u.includes(":" + port)), []);
  }
  const quiet = await quietNudge(A), stopped = new Promise(resolve => state.proc.once("close", resolve)); await A.evaluate(() => WaffleCollabLive.leave());
  await B.waitForFunction(() => !WaffleCollabLive.active() && /ended the session/.test(document.querySelector(".collab-bar:not([hidden])")?.textContent || ""),
    null, {timeout: 15000}).catch(() => {});
  const ended = await B.evaluate(id => ({active: WaffleCollabLive.active(), bar: document.querySelector(".collab-bar:not([hidden])")?.textContent || "",
    x: WaffleNavHost.project().documents.flatMap(d => d.items).find(i => i.id === id)?.x, dirty: WaffleNavHost.isDirty()}), quiet.id);
  assert.deepEqual([ended.dirty, ended.x, ended.active], [true, quiet.x, false]); assert.match(ended.bar, /Alice ended the session/);
  assert.deepEqual([await stopped, state.stopped, await listening(state.started.port)], [0, true, false]); assert.deepEqual(allErrors(editors), []); await closeAll(editors);
  return state.stallRound;
}
module.exports = {relay, editor};
if (require.main === module) (async () => {
  const {p, port} = await relay();
  const browser = await chromium.launch({executablePath: chrome, headless: true, args: ["--disable-features=WebRtcHideLocalIpsWithMdns", "--no-first-run"]});
  try {
    await reviewedEditLocks(browser, port); console.log("collab-pair-browser: reviewedEditLocks ok"); if (process.argv.includes("--edit-locks")) return; await starterHost(browser, port);
    const a = await pairing(browser, port, "", "no server"); assert.ok(a.viaSeen && /through the host/.test(a.chip));
    const b = await pairing(browser, port, "ws://127.0.0.1:" + port, "relay"); const probe = await editor(browser, port, "Probe", "");
    assert.match(await probe.page.evaluate(u => WaffleCollabLive.testConnection(u), "ws://127.0.0.1:" + port), /^Connected in \d+ ms \(relay protocol 2\)\. TURN is off/);
    assert.match(await probe.page.evaluate(() => WaffleCollabLive.testConnection("ws://127.0.0.1:9")), /Couldn't connect/); await probe.ctx.close(); assert.ok(b.viaSeen);
    await sameNetwork(browser, port); console.log("collab-pair-browser: ok " + JSON.stringify(await sameNetwork(browser, port, true)));
  } finally { await browser.close(); p.kill(); }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
