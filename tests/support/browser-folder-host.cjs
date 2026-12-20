"use strict";
// A native host double for Chromium tests whose project folders live on disk: the app's folder
// grants (open, chooser, read lease, read, commit, release) read and write real files in a temporary
// directory, so a test can change the folder outside Waffle (an MCP server, a file edit) and tell
// the open project with the host's folderChanged event, as the macOS, Windows and Linux hosts do.
//   const host = folderHost(browser, {url});
//   host.pick(manifest)                  the folder the next Open chooses
//   host.create(dir => manifestPath)     what the next chooser creates (first Save, Save As)
//   const s = await host.session()       a fresh window: {page, errors, close()}
//   host.changed(before)                 paths that differ from a snapshot() taken before
//   await host.deliver(s, grant, paths)  the folderChanged event for those paths
//   const gate = host.hold(file)         the next read of file waits until gate.release(); gate.waiting() says it is
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");

const sha = bytes => createHash("sha256").update(bytes).digest("hex");

// path -> sha256 of every project file under a folder (the host's private .waffle state excluded).
function snapshot(dir) {
  const files = new Map();
  for (const name of fs.readdirSync(dir, {recursive: true})) {
    const file = path.join(dir, name), rel = name.split(path.sep).join("/");
    if (!rel.startsWith(".") && fs.statSync(file).isFile()) files.set(rel, sha(fs.readFileSync(file)));
  }
  return files;
}

function folderHost(browser, {url, viewport = {width: 1400, height: 900}}) {
  const grants = new Map();
  let picked = null, create = null, seq = 0, held = null;
  const staged = new Map();
  const offer = manifest => {
    const grant = "grant-" + grants.size;
    grants.set(grant, manifest);
    return {grant, manifest: path.basename(manifest), name: path.basename(path.dirname(manifest))};
  };
  const member = (grant, file) => path.resolve(path.dirname(grants.get(grant)), file);
  async function call(action, q = {}) {
    switch (action) {
      case "pick": return [{name: path.basename(picked), folderProject: offer(picked)}];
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
        const hashes = {};
        for (const item of q.plan) {
          const f = member(q.grant, item.path), was = fs.existsSync(f) ? fs.readFileSync(f) : null;
          assert.equal(item.expected, was ? sha(was) : null, "the app's base for " + item.path + " is the file on disk");
          if (item.remove) { fs.unlinkSync(f); continue; }
          let next;
          if (item.assetToken) { next = staged.get(item.assetToken); assert.ok(next, "a staged attachment is held for " + item.path); }
          else if (item.text != null) next = Buffer.from(item.text);
          else if (item.data != null) next = Buffer.from(item.data, "base64");
          else {
            let at = 0; const pieces = [];
            for (const e of item.splice.edits) { pieces.push(was.subarray(at, e.offset), Buffer.from(e.insert)); at = e.offset + e.remove; }
            pieces.push(was.subarray(at)); next = Buffer.concat(pieces);
          }
          fs.mkdirSync(path.dirname(f), {recursive: true}); fs.writeFileSync(f, next); hashes[item.path] = sha(next);
        }
        return {saved: true, hashes, transaction: "t" + (++seq)};
      }
      default: throw Error("Unexpected host action " + action);
    }
  }
  // touch: a touch screen (the library's touch sizes); theme: "dark" for the dark theme.
  async function session({touch = false, theme} = {}) {
    const context = await browser.newContext({viewport, hasTouch: touch}), page = await context.newPage(), errors = [];
    const dark = theme;
    page.on("pageerror", e => errors.push(String(e.stack || e.message).slice(0, 600)));
    page.setDefaultTimeout(20000);
    await page.exposeFunction("folderHostCall", call);
    await page.addInitScript(() => {
      const call = (action, q) => folderHostCall(action, q);
      globalThis.WaffleHost = {
        open: () => call("pick"), chooseProjectFolder: q => call("create", q),
        folderRead: q => call("read", q), folderCommit: q => call("commit", q),
        folderReadLease: async q => ({lease: q.grant + "/lease"}), folderRelease: async () => true,
        folderAdopt: async () => true, folderClose: async () => true, folderLocalState: async () => ({}),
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
  return {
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
  };
}

module.exports = {folderHost, snapshot, sha};
