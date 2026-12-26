"use strict";
// A native host double for Chromium tests whose project folders live on disk: the app's folder
// grants (open, chooser, read lease, read, commit, release) read and write real files in a temporary
// directory, so a test can change the folder outside Waffle (an MCP server, a file edit) and tell
// the open project with the host's folderChanged event, as the macOS, Windows and Linux hosts do. A commit is
// refused where their writers would refuse it (folder-host-rules.cjs).
//   const host = folderHost(browser, {url});   drafts:true gives each folder an identity, as the hosts do, so the page keeps private drafts
//   host.pick(manifest)                  the folder the next Open chooses
//   host.create(dir => manifestPath)     what the next chooser creates (first Save, Save As)
//   const s = await host.session()       a fresh window: {page, errors, close()}; session({context: s.page.context()}) shares its storage
//   host.recents.push(manifest)          a project the hosts' recent list holds (linkRecentProjects, openRecent)
//   host.refuse = "text"                 openRecent refuses with it (no permission); null allows it again
//   host.opened                          the grants given out and not closed
//   host.changed(before)                 paths that differ from a snapshot() taken before
//   await host.deliver(s, grant, paths)  the folderChanged event for those paths
//   const gate = host.hold(file)         the next read of file waits until gate.release(); gate.waiting() says it is
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {nextFiles, sha} = require("./folder-host-rules.cjs");

// path -> sha256 of every project file under a folder (the host's private .waffle state excluded).
function snapshot(dir) {
  const files = new Map();
  for (const name of fs.readdirSync(dir, {recursive: true})) {
    const file = path.join(dir, name), rel = name.split(path.sep).join("/");
    if (!rel.startsWith(".") && fs.statSync(file).isFile()) files.set(rel, sha(fs.readFileSync(file)));
  }
  return files;
}

function folderHost(browser, {url, drafts = false, viewport = {width: 1400, height: 900}}) {
  const grants = new Map(), api = {recents: [], refuse: null, opened: new Set()};
  let picked = null, create = null, seq = 0, held = null;
  const staged = new Map();
  const offer = manifest => {
    const grant = "grant-" + grants.size;
    grants.set(grant, manifest);
    api.opened.add(grant);
    return {grant, manifest: path.basename(manifest), name: path.basename(path.dirname(manifest)),
      ...(drafts && {draftScope: sha(String(fs.statSync(path.dirname(manifest)).ino))})};
  };
  const member = (grant, file) => path.resolve(path.dirname(grants.get(grant)), file);
  async function call(action, q = {}) {
    switch (action) {
      case "pick": return [{name: path.basename(picked), folderProject: offer(picked)}];
      case "linkRecent": return api.recents.filter(f => fs.existsSync(f) && JSON.parse(fs.readFileSync(f, "utf8").split("\n", 1)[0]).id === q.projectId).map(f => ({name: path.basename(f), path: f}));
      case "openRecent":
        assert.ok(api.recents.includes(q.path), "only a recent project opens by its path");
        if (api.refuse) throw Error(api.refuse);
        return [{name: path.basename(q.path), folderProject: offer(q.path)}];
      case "create": {
        assert.ok(create, "the test did not expect a folder chooser");
        const manifest = create(q); create = null;
        fs.mkdirSync(path.dirname(manifest), {recursive: true});
        return offer(manifest);
      }
      // Attachments a page stages (a pasted image): held by token until a commit writes one or the page drops it.
      case "stage": {
        const bytes = Buffer.from(q.data, "base64"), assetToken = "staged-" + (++seq);
        staged.set(assetToken, bytes);
        return {assetToken, ownerId: q.ownerId, assetRef: {sha256: sha(bytes), mediaType: q.mediaType, byteLength: bytes.length}};
      }
      case "close": return api.opened.delete(q.grant);
      case "drop": staged.delete(q.assetToken); return true;
      case "readAsset": {
        const bytes = q.assetToken ? staged.get(q.assetToken) : fs.readFileSync(member(q.grant, "assets/" + q.assetRef.sha256));
        const cut = bytes.subarray(q.offset || 0, (q.offset || 0) + (q.length ?? bytes.length));
        return {data: cut.toString("base64"), offset: q.offset || 0, length: cut.length, eof: (q.offset || 0) + cut.length === bytes.length};
      }
      case "read": if (held && q.paths.includes(held.path)) { held.waiting = true; await held.done; }
        return {files: q.paths.flatMap(file => {
        const f = member(q.grant, file);
        if (!fs.existsSync(f)) return [];
        const data = fs.readFileSync(f);
        return [{path: file, sha256: sha(data), length: data.length, data: data.toString("base64")}];
      })};
      case "commit": {
        const hashes = {}, read = file => { const f = member(q.grant, file); return fs.existsSync(f) ? fs.readFileSync(f) : null; };
        const next = nextFiles({...q, manifest: path.basename(grants.get(q.grant)), read, staged: token => staged.get(token)});
        for (const [file, bytes] of next) {
          const f = member(q.grant, file);
          if (!bytes) { fs.unlinkSync(f); continue; }
          fs.mkdirSync(path.dirname(f), {recursive: true}); fs.writeFileSync(f, bytes); hashes[file] = sha(bytes);
        }
        return {saved: true, hashes, transaction: "t" + (++seq)};
      }
      default: throw Error("Unexpected host action " + action);
    }
  }
  // touch: a touch screen (the library's touch sizes); theme: "dark" for the dark theme.
  async function session({touch = false, theme, context: shared} = {}) {
    const context = shared || await browser.newContext({viewport, hasTouch: touch}), page = await context.newPage(), errors = [];
    const dark = theme;
    page.on("pageerror", e => errors.push(String(e.stack || e.message).slice(0, 600)));
    page.setDefaultTimeout(20000);
    await page.exposeFunction("folderHostCall", call);
    await page.addInitScript(() => {
      const call = (action, q) => folderHostCall(action, q);
      globalThis.WaffleHost = {
        linkRecentProjects: projectId => call("linkRecent", {projectId}), openRecent: entry => call("openRecent", {path: entry.path}),
        open: () => call("pick"), chooseProjectFolder: q => call("create", q),
        folderRead: q => call("read", q), folderCommit: q => call("commit", q),
        folderReadLease: async q => ({lease: q.grant + "/lease"}), folderRelease: async () => true,
        folderAdopt: async () => true, folderClose: q => call("close", q), folderLocalState: async () => ({}),
        folderReadAsset: q => call("readAsset", q), folderDropAsset: q => call("drop", q),
        notebookTransfer: async ({grant, ownerId, file, mediaType}) => {
          const bytes = new Uint8Array(await file.arrayBuffer());
          return call("stage", {grant, ownerId, mediaType, data: btoa(String.fromCharCode(...bytes))});
        },
        setDirty() {}, finishedOpening() {}, markOpened() {}, clearProjectPath() {}};
    });
    await page.goto(url);
    const go = page.getByRole("button", {name: "Continue to editor", exact: true});
    if (await go.isVisible().catch(() => false)) await go.click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    // (The theme through the app's own setting, as a user picks it.)
    if (dark) await page.evaluate(preset => WaffleTheme.set({preset, followSystem: false}), dark);
    return {page, errors, close: () => context.close()};
  }
  // The folderChanged event a host sends after files change, then the reload it starts.
  async function deliver({page}, paths) {
    await page.evaluate(async paths => {
      const f = WaffleNavHost.folderProject();
      dispatchEvent(new CustomEvent("folderChanged", {detail: {grant: f.grant, seq: (globalThis.folderHostSeq = (globalThis.folderHostSeq || 0) + 1), paths, overflow: false}}));
      await new Promise(resolve => queueMicrotask(resolve));
      await f.synchronize([]).catch(() => {});
    }, paths);
  }
  return Object.assign(api, {
    pick(manifest) { picked = manifest; },
    hold(file) {
      let release;
      const gate = {path: file, waiting: false, done: new Promise(resolve => { release = resolve; })};
      held = gate;
      return {waiting: () => gate.waiting, release() { if (held === gate) held = null; release(); }};
    },
    create(fn) { create = fn; },
    session, deliver,
    changed(before, dir) {
      const after = snapshot(dir);
      return [...new Set([...before.keys(), ...after.keys()])].filter(k => before.get(k) !== after.get(k)).sort();
    }
  });
}

module.exports = {folderHost, snapshot, sha};
