"use strict";
// One project in several real windows of the app: the main window, whose folder is on disk (browser-folder-host.cjs), and
// the detached windows it opens, over a stand-in for the hosts' workspace channel (native/macos/main.swift,
// performWorkspaceAction). Nothing of the app is replaced: every edit and command crosses as in the desktop app.
//   const t = await twoWindows(browser, {example, prepare(dir)})
//   t.main                         the main window's page
//   const w = await t.detach(id)   moves that document's tab to a new window: {page, tab, errors}
//   t.log                          what crossed: {from, operation, kind, action, focused: the window it brought forward}
//   await t.ran(action)            what the main window answered to that command of a detached window
//   await t.said(page)             the messages a window showed since the last call
//   t.windows()                    the detached windows open now      ·      await t.stop()
const crypto = require("node:crypto"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {folderHost} = require("./browser-folder-host.cjs"), {createStaticServer} = require("./browser-app-server.cjs");
const ROOT = path.resolve(__dirname, "../..");

async function twoWindows(browser, {example, prepare, viewport = {width: 1400, height: 900}}) {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-windows-"))), dir = path.join(temporary, "project");
  fs.cpSync(path.join(ROOT, example), dir, {recursive: true});
  prepare?.(dir);
  const server = createStaticServer({root: path.join(ROOT, "app"), decode: true, requireFile: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html", drafts: true, viewport});
  const windows = new Map(), log = [], main = crypto.randomUUID();
  let project = null, opening = null, context = null;

  const receive = (w, event) => w.page.evaluate(event => WaffleLazy.need("WaffleProjectWindowClient").then(client => client.receive(event)), event)
    .catch(error => { if (!w.page.isClosed()) w.errors.push(String(error)); });
  async function wire(page, id) {
    await page.exposeFunction("workspaceChannel", async request => {
      try { return {value: await perform(id, request)}; } catch (error) { return {error: error.message}; }
    });
    await page.evaluate(() => {
      WaffleHost.workspaceWindow = async request => {
        const answer = await workspaceChannel(JSON.parse(JSON.stringify(request)));
        if (answer.error !== undefined) throw Error(answer.error);
        return answer.value;
      };
      const status = document.getElementById("status");
      window.__said = [];
      new MutationObserver(() => window.__said.push(status.textContent)).observe(status, {childList: true, subtree: true, characterData: true});
      WafflePrefs.set("butter.windows", true);
    });
  }
  async function open(id, tab) {
    const session = await host.session({context}), w = {id, tab, page: session.page, errors: session.errors};
    windows.set(id, w);
    await wire(w.page, id);
    await receive(w, {type: "arrival", tab});
    w.ready = true;
  }
  async function perform(id, request) {
    const w = windows.get(id), {operation, value} = request;
    const row = {from: id === main ? "main" : "detached", operation, kind: value?.kind ?? value?.type, action: value?.data?.action,
      ...(operation === "apply-layout" && {focused: request.focused === main ? "main" : "detached"})};
    log.push(row);
    if (operation === "describe") {
      project ??= request.project;
      return {project, window: id, writer: id === main, ...(id === main ? {frames: []} : {tab: w.tab})};
    }
    if (operation === "apply-layout") {
      for (const row of request.windows) {
        if (row.id === main) continue;
        const known = windows.get(row.id);
        if (!known) opening = open(row.id, row.active);
        else { known.tab = row.active; if (known.ready) receive(known, {type: "view", tab: row.active}); }
      }
      for (const [key, other] of [...windows]) if (key !== main && other.ready && !request.windows.some(row => row.id === key)) {
        windows.delete(key);
        other.page.close();
      }
      return true;
    }
    if (operation === "broadcast") {
      for (const [key, other] of windows) if (key !== id && other.ready) receive(other, value);
      return true;
    }
    if (operation !== "snapshot" && operation !== "command") throw Error("Unexpected workspace operation " + operation);
    try { return row.answer = await windows.get(main).page.evaluate(packet => WaffleProjectWindowClient.serve(packet), {operation, from: id, value: value ?? null}); }
    catch (error) { throw Error(String(error.message).replace(/^(?:page|frame)\.evaluate: (?:Error: )?/, "").split("\n")[0]); }
  }

  host.pick(path.join(dir, fs.readdirSync(dir).find(name => name.endsWith(".waffle"))));
  const session = await host.session();
  context = session.page.context();
  windows.set(main, {id: main, page: session.page, errors: session.errors, ready: true});
  await wire(session.page, main);
  await session.page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); });
  await session.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId) && f.workspaceRecoveryReady && globalThis.WaffleProjectWindowClient; }, null, {timeout: 30000});

  async function detach(id) {
    const refused = await session.page.evaluate(async tab => {
      const moved = await (await WaffleLazy.need("WaffleButterEditor")).apply("butter.windows.move-tab-to-new-window", {tab});
      return WaffleButter.failure?.(moved?.result)?.message;
    }, id);
    if (refused) throw Error(refused);
    await opening;
    const w = [...windows.values()].find(row => row.tab === id);
    await w.page.waitForFunction(id => WaffleProjectWindowClient.isMirror() && WaffleNavHost.currentId() === id, id)
      .catch(async error => { throw Error(["The detached window did not open.", error.message, ...w.errors, ...await said(w.page)].join("\n")); });
    return w;
  }
  // (The status line is emptied, so that the same words are heard again.)
  const said = page => page.evaluate(async () => { WaffleNavHost.info(""); await null; return window.__said.splice(0).filter(Boolean); });
  async function ran(action) {
    for (const until = Date.now() + 15000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 20))) {
      const row = log.find(row => row.action === action);
      if (row && "answer" in row) return row.answer;
    }
  }
  return {main: session.page, mainErrors: session.errors, detach, said, ran, log, dir,
    windows: () => [...windows.values()].filter(w => w.id !== main),
    async stop() { await context.close(); server.close(); fs.rmSync(temporary, {recursive: true, force: true}); }};
}

module.exports = {twoWindows};
