"use strict";
// Updates (app/shell/workbench/update-check.js, docs/upgrading.md): hashing and Ed25519 verification, the signed
// release manifest, no network unless enabled and keyed, never trusting an unsigned or tampered
// manifest, downloads checked against the signed size and SHA-256, What's New after an update,
// and the compatibility notes. Fixtures: tests/fixtures/compat/release/ (a test key the app does
// not trust; its private key was discarded).
// Run: scripts/test-jsc.sh update-check   (or node tests/editor/update-check.cjs)
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
require("../../app/kernel/format2/format-2-codec.js"); require("../../app/shell/workbench/update-check.js");
require("../../app/shell/project-io-staging/leave-project.js");
const U = WaffleUpdate, REL = path.join(__dirname, "../fixtures/compat/release");
const bytes = name => new Uint8Array(fs.readFileSync(path.join(REL, name)));
const FEED = "https://github.com/example/waffle/releases/latest/download/waffle-release.json";
const enc = s => new TextEncoder().encode(s), hexOf = b => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
const unhex = s => Uint8Array.from(s.match(/../g) || [], b => parseInt(b, 16));
const TEST_KEY = fs.readFileSync(path.join(REL, "test-public-key.txt"), "utf8").trim().split("\n").pop();
if (!globalThis.atob) globalThis.atob = s => Buffer.from(s, "base64").toString("binary");
// A body reads once, in chunks, as with fetch(); stated: a Content-Length header; read: how many chunks were taken.
const response = (status, body, {stated = null, chunk = 4096} = {}) => {
  let reading = false;
  const bytes = typeof body === "string" ? enc(body) : body, r = {ok: status >= 200 && status < 300, status, read: 0, cancelled: false,
    headers: {get: name => (name === "content-length" && stated != null ? String(stated) : null)},
    body: {getReader() {
      assert.equal(reading, false, "a response body is read once"); reading = true;
      let at = 0;
      return {read: async () => { if (at >= bytes.length) return {done: true}; r.read++; const value = bytes.slice(at, at += chunk); return {done: false, value}; },
        cancel: async () => { r.cancelled = true; }};
    }}};
  return r;
};

async function checkManifestBuilder() {
  const {spawnSync} = require("node:child_process");
  const {tmpdir} = require("node:os");
  const dir = fs.mkdtempSync(path.join(tmpdir(), "waffle-update-manifest-"));
  try {
    const root = path.join(__dirname, "../.."), script = path.join(root, "scripts", "release-manifest.py");
    const python = process.platform === "win32" ? "python" : "python3";
    const output = path.join(dir, "waffle-release.json");
    const filenames = ["Waffle-0.8.0.dmg", "Waffle-0.8.0-windows.zip", "waffle-eda_0.8.0_all.deb"];
    const asset = (name, text) => { const file = path.join(dir, name); fs.writeFileSync(file, text); return file; };
    const installers = filenames.map(name => asset(name, "sample bytes for " + name));
    const archive = asset("Waffle-0.8.0-src.tar.gz", "sample source bytes");
    const identity = spawnSync(python, ["-B", path.join(root, "scripts", "release-version.py"), "--check", "--notes"], {encoding:"utf8"});
    assert.equal(identity.status, 0, identity.stderr);
    const rawNotes = fs.readFileSync(path.join(root, identity.stdout.trim()));
    const empty = asset("optional.zip", "");
    const build = (files, options = []) => spawnSync(python, [
      "-B", script, "build", "--version", "0.8.0", "--date", "2026-11-23", "--out", output,
      "--url-base", "https://github.com/example/waffle/releases/download/v0.8.0-preview.1", ...options, ...files
    ], {encoding: "utf8"});

    const buildAndRead = (files, options) => {
      const result = build(files, options);
      if (result.error) throw result.error;
      assert.equal(result.status, 0, result.stderr);
      return U.parseManifest(fs.readFileSync(output, "utf8"));
    };
    const plain = buildAndRead(installers);
    assert.deepEqual(plain.assets.map(row => row.name), filenames);
    assert.deepEqual(plain.notes, []);
    const withNote = buildAndRead([...installers, archive], ["--notes", "Preview notes stay separate from downloads."]);
    assert.equal(withNote.assets.at(-1).platform, "source");
    assert.deepEqual(withNote.notes, ["Preview notes stay separate from downloads."]);
    assert.deepEqual(withNote.assets.slice(0, 3), plain.assets);

    const macDigest = U.sha256(new Uint8Array(fs.readFileSync(installers[0])));
    asset(filenames[0] + ".sha256", `${macDigest}  ${filenames[0]}\n`);
    const packageScript = [
      "import runpy, sys",
      "from pathlib import Path",
      "packager = runpy.run_path(sys.argv[1])",
      "packager['write_preview_checksums'](*map(Path, sys.argv[2:]))"
    ].join("\n");
    const packaged = spawnSync(python, ["-B", "-c", packageScript, path.join(root, "scripts", "release-preview.py"),
      root, dir, ...installers], {encoding: "utf8"});
    if (packaged.error) throw packaged.error;
    assert.equal(packaged.status, 0, packaged.stderr);
    assert.equal(fs.existsSync(path.join(dir, "Release Notes.md")), false);
    assert.deepEqual(fs.readFileSync(path.join(dir, "Release-Notes.md")), rawNotes);

    const rows = fs.readFileSync(path.join(dir, "SHA256SUMS"), "utf8").trimEnd().split(/\r?\n/).map(row => row.split("  "));
    assert.deepEqual(rows.map(([, name]) => name), [...filenames, "Release-Notes.md"]);
    const downloads = buildAndRead(rows.map(([, name]) => path.join(dir, name))).assets;
    assert.deepEqual(downloads.map(row => [row.sha256, row.name]), rows);
    const saved = [];
    for (const target of downloads) {
      assert.equal(target.url.split("/").at(-1), target.name);
      const payload = new Uint8Array(fs.readFileSync(path.join(dir, target.name)));
      const result = await U.download(target, {
        fetch: async url => { assert.equal(url, target.url); return response(200, payload); },
        save: async (name, contents) => { assert.deepEqual(contents, payload); saved.push(name); return true; },
        noSubtle: true
      });
      assert.equal(result.saved, true);
    }
    assert.deepEqual(saved, rows.map(([, name]) => name));

    const existing = fs.readFileSync(output);
    const notes = asset("Release Notes.md", rawNotes);
    const noteResult = build([...installers, notes]);
    assert.equal(noteResult.status, 1, noteResult.stderr);
    assert.match(noteResult.stderr, /Release Notes\.md.*--notes/);
    assert.deepEqual(fs.readFileSync(output), existing, "invalid input preserves the last manifest");
    fs.unlinkSync(output);
    const emptyResult = build([...installers, empty]);
    assert.equal(emptyResult.status, 1, emptyResult.stderr);
    assert.match(emptyResult.stderr, /optional\.zip.*size/);
    assert.equal(fs.existsSync(output), false, "invalid input does not publish a new manifest");
    const beta = build(installers, ["--version", "0.8.0-beta.1"]);
    assert.equal(beta.status, 1, "a pre-release version is never published to the updater");
    assert.match(beta.stderr, /plain version/);
    // Nothing a Waffle reader would refuse is written: 51 downloads, or one listed twice.
    const many = Array.from({length: 51}, (_, i) => asset(`part-${i}.zip`, "part " + i));
    const tooMany = build(many);
    assert.equal(tooMany.status, 1, tooMany.stderr);
    assert.match(tooMany.stderr, /would not read this manifest/);
    const twice = build([installers[0], installers[0]]);
    assert.equal(twice.status, 1, twice.stderr);
    assert.match(twice.stderr, /listed twice/);
    assert.equal(fs.existsSync(output), false, "a refused manifest is never written");
    // keygen creates the key file private from the first byte. openssl is replaced: no key is made here.
    const keygen = spawnSync(python, ["-B", "-c", [
      "import importlib.util, os, sys",
      "spec = importlib.util.spec_from_file_location('release_manifest', sys.argv[1])",
      "rm = importlib.util.module_from_spec(spec); spec.loader.exec_module(rm)",
      "rm.openssl = lambda *args, **options: b'placeholder, not a key\\n'",
      "rm.public_hex = lambda path: '00' * 32",
      "fdopen = os.fdopen",
      "def checked(fd, *args): assert os.name == 'nt' or os.fstat(fd).st_mode & 0o777 == 0o600, oct(os.fstat(fd).st_mode); return fdopen(fd, *args)",
      "rm.os.fdopen = checked",
      "os.umask(0)",
      "rm.main(['keygen', sys.argv[2]])",
      "print(oct(os.stat(sys.argv[2]).st_mode & 0o777))"].join("\n"), script, path.join(dir, "signing.pem")], {encoding: "utf8"});
    assert.equal(keygen.status, 0, keygen.stderr);
    if (process.platform !== "win32") assert.match(keygen.stdout, /^public key[^\n]*\n0o600\n$/, keygen.stdout);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

require("../support/async-suite.cjs")(async () => {
  // ---- hashes (FIPS 180-4 test vectors) -----------------------------------------------------------------------
  assert.equal(U.sha256(enc("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(U.sha256(enc("")), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(U.sha256(enc("a".repeat(1000))), "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3");
  assert.equal(hexOf(U.sha512(enc("abc"))), "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f");
  assert.equal(U.sha256(bytes("Atrium-macOS.zip")), JSON.parse(new TextDecoder().decode(bytes("atrium-release.json"))).assets[0].sha256);

  // ---- Ed25519 (RFC 8032 test 1 and 2, then an openssl signature) ---------------------------------------------------
  assert.equal(U.verify(new Uint8Array(0), unhex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"),
    "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"), true, "RFC 8032 test 1");
  assert.equal(U.verify(unhex("72"), unhex("92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
    "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"), true, "RFC 8032 test 2");
  assert.equal(U.verify(unhex("73"), unhex("92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
    "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"), false, "another message");
  const manifest = bytes("atrium-release.json"), sig = Uint8Array.from(atob(new TextDecoder().decode(bytes("atrium-release.json.sig")).trim()), c => c.charCodeAt(0));
  assert.equal(U.verify(manifest, sig, TEST_KEY), true, "openssl-signed manifest");
  const tampered = manifest.slice(); tampered[40] ^= 1;
  assert.equal(U.verify(tampered, sig, TEST_KEY), false, "a changed byte fails");
  assert.equal(U.verify(manifest, sig, "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"), false, "another key fails");
  assert.equal(U.verify(manifest, sig.slice(0, 63), TEST_KEY), false); assert.equal(U.verify(manifest, sig, ""), false);
  assert.equal(U.verify(manifest, sig, TEST_KEY.toUpperCase()), false, "the key is lower-case hex, as the hosts read it");
  // The cases every verifier shares (the hosts' tests read the same file): RFC 8032, non-canonical S, R and A,
  // the eight small-order points as key and as R, small-order keys refused, mixed order.
  const vectors = JSON.parse(fs.readFileSync(path.join(REL, "ed25519-vectors.json"), "utf8")).vectors;
  assert.ok(vectors.length > 60);
  for (const v of vectors) assert.equal(U.verify(unhex(v.msg), unhex(v.sig), unhex(v.pub)), v.expect, v.name);
  // The .sig file and manifest rules the hosts apply identically.
  const rules = JSON.parse(fs.readFileSync(path.join(REL, "manifest-rules.json"), "utf8"));
  for (const c of rules.signatures) assert.equal(U.signatureText(c.text) !== null, c.ok, "signature: " + c.name);
  for (const c of rules.manifests) {
    let ok = true;
    try { U.readManifest(Uint8Array.from(Buffer.from(c.base64, "base64"))); } catch { ok = false; }
    assert.equal(ok, c.ok, "manifest: " + c.name);
  }
  // At most 512 KiB, as the hosts.
  const padded = size => { const m = bytes("atrium-release.json"), out = new Uint8Array(size).fill(0x20); out.set(m); return out; };
  assert.equal(U.readManifest(padded(512 * 1024)).app, "0.5.0", "a manifest of 512 KiB is read");
  assert.throws(() => U.readManifest(padded(512 * 1024 + 1)), /too large/, "one byte more is not");

  // ---- the shipped build trusts nothing until the maintainer sets a key ------------------------------------------------
  assert.equal(U.PUBLIC_KEY === "" || /^[0-9a-f]{64}$/.test(U.PUBLIC_KEY), true);
  assert.notEqual(U.PUBLIC_KEY, TEST_KEY, "the test key is never the release key");
  let calls = 0;
  const counting = async () => { calls++; return response(404, ""); };
  if (!U.PUBLIC_KEY) {
    const r = await U.check({fetch: counting});
    assert.equal(r.status, "unavailable"); assert.equal(calls, 0, "no key: nothing is fetched");
  }

  // ---- check(): signed, unsigned, tampered, newer, same --------------------------------------------------------------
  const server = (files) => async url => { calls++; const name = url.split("/").pop(); return files[name] ? response(200, files[name]) : response(404, ""); };
  const files = {"waffle-release.json": manifest, "waffle-release.json.sig": bytes("atrium-release.json.sig")};
  let r = await U.check({fetch: server(files), publicKey: TEST_KEY, url: FEED, current: "0.4.0"});
  assert.equal(r.status, "available"); assert.equal(r.manifest.app, "0.5.0");
  // An authentic older update lists its own format without promising this build can open it.
  assert.ok(r.notes.includes("Waffle 0.5.0 saves projects in format 1.1. This build uses format 2.0."));
  assert.ok(r.notes.includes("Extensions using apiVersion 1 still work."));
  assert.equal((await U.check({fetch: server(files), publicKey: TEST_KEY, url: FEED, current: "0.5.0"})).status, "up-to-date");
  await assert.rejects(U.check({fetch: server({"waffle-release.json": manifest}), publicKey: TEST_KEY, url: FEED}), /not signed/);
  await assert.rejects(U.check({fetch: server({...files, "waffle-release.json": tampered}), publicKey: TEST_KEY, url: FEED}), /signature is not valid/);
  await assert.rejects(U.check({fetch: server({...files, "waffle-release.json.sig": enc("not base64 !!")}), publicKey: TEST_KEY, url: FEED}), /signature is not valid/);
  await assert.rejects(U.check({fetch: server({}), publicKey: TEST_KEY, url: FEED}), /could not be downloaded \(404\)/);
  const huge = response(200, new Uint8Array(600 * 1024), {chunk: 65536});
  await assert.rejects(U.check({fetch: async url => url.endsWith(".sig") ? response(200, bytes("atrium-release.json.sig")) : huge, publicKey: TEST_KEY, url: FEED}), /too large/);
  assert.ok(huge.cancelled && huge.read <= 9, "a manifest over 512 KiB stops being read");
  await assert.rejects(U.check({fetch: async url => url.endsWith(".sig") ? response(200, enc("A".repeat(2000)), {stated: 2000}) : response(200, manifest), publicKey: TEST_KEY, url: FEED}),
    /signature is not valid/, "a .sig over 1 KiB is refused unread");
  await assert.rejects(U.check({fetch: async url => url.endsWith(".sig") ? response(200, bytes("atrium-release.json.sig")) : response(200, manifest, {stated: 600 * 1024}), publicKey: TEST_KEY, url: FEED}), /too large/);

  // ---- manifest validation ------------------------------------------------------------------------------------------
  const good = JSON.parse(new TextDecoder().decode(manifest));
  assert.throws(() => U.parseManifest(JSON.stringify({...good, version: 2})), /needs a newer Waffle/);
  assert.throws(() => U.parseManifest(JSON.stringify({...good, assets: [{...good.assets[0], url: "http://github.com/x"}]})), /https GitHub/);
  assert.throws(() => U.parseManifest(JSON.stringify({...good, assets: [{...good.assets[0], url: "https://evil.example/x"}]})), /https GitHub/);
  assert.throws(() => U.parseManifest(JSON.stringify({...good, assets: [{...good.assets[0], sha256: "x"}]})), /checksum/);
  assert.throws(() => U.parseManifest("{"), /not valid JSON/);

  // ---- downloads: only what the signed manifest describes --------------------------------------------------------------
  const asset = good.assets.find(a => a.platform === "macos");
  const saved = [];
  const dl = await U.download(asset, {fetch: async () => response(200, bytes("Atrium-macOS.zip")), save: async (n, b) => { saved.push([n, b.length]); return true; }, noSubtle: true});
  assert.deepEqual(saved, [["Atrium-macOS.zip", asset.size]]); assert.match(dl.how, /Applications/);
  const evil = bytes("Atrium-macOS.zip").slice(); evil[0] ^= 1;
  await assert.rejects(U.download(asset, {fetch: async () => response(200, evil), save: async () => assert.fail("must not save"), noSubtle: true}), /does not match the signed checksum/);
  await assert.rejects(U.download(asset, {fetch: async () => response(200, enc("short")), save: async () => assert.fail("must not save"), noSubtle: true}), /wrong size/);
  // Bodies are read as they arrive and refused past their limit: a stated length first, then the bytes counted.
  const big = new Uint8Array(asset.size + 50000), longer = response(200, big, {chunk: 1024});
  await assert.rejects(U.download(asset, {fetch: async () => longer, save: async () => assert.fail("must not save"), noSubtle: true}), /wrong size/);
  assert.ok(longer.cancelled && longer.read <= Math.ceil(asset.size / 1024) + 1, "a longer package stops being read at its signed size");
  const stated = response(200, bytes("Atrium-macOS.zip"), {stated: asset.size + 1});
  await assert.rejects(U.download(asset, {fetch: async () => stated, save: async () => assert.fail("must not save"), noSubtle: true}), /wrong size/);
  assert.equal(stated.read, 0, "a stated length over the signed size is refused before reading");
  // ---- Install Update: only through a host that installs, with the exact signed bytes ---------------------------------------
  assert.equal(await U.installer("0.5.0", {host: {capabilities: {toolWindows: true}}}), null, "macOS and browsers have no installer");
  assert.equal(await U.installer("0.5.0", {host: {capabilities: {installUpdate: true}, updateCapability: async () => { throw Error("gone"); }}}), null);
  const can = {canInstall: true, platform: "windows", reason: null, asset: "Atrium-0.5.0-windows.zip"}, askedFor = [];
  assert.deepEqual(await U.installer("0.5.0", {host: {capabilities: {installUpdate: true}, updateCapability: async v => { askedFor.push(v); return can; }}}), can);
  assert.deepEqual(askedFor, ["0.5.0"], "the host is asked about the offered version");
  const handed = [];
  const installing = {capabilities: {installUpdate: true}, installUpdate: async request => { handed.push(request); return {outcome: "restarting"}; }};
  assert.deepEqual(r.signed.manifest, manifest, "check() keeps the exact signed bytes");
  assert.equal(r.signed.signature, new TextDecoder().decode(bytes("atrium-release.json.sig")).trim());
  const offered = r.manifest.assets.find(a => a.platform === "macos");
  const done = await U.install(offered, r.signed, {host: installing, fetch: async () => response(200, bytes("Atrium-macOS.zip")), noSubtle: true});
  assert.deepEqual(done, {outcome: "restarting"});
  assert.equal(handed.length, 1); assert.deepEqual(handed[0].manifest, manifest); assert.deepEqual(handed[0].data, bytes("Atrium-macOS.zip"));
  assert.equal(handed[0].signature, r.signed.signature);
  await assert.rejects(U.install(offered, r.signed, {host: installing, fetch: async () => response(200, evil), noSubtle: true}), /does not match the signed checksum/);
  await assert.rejects(U.install(offered, r.signed, {host: installing, fetch: async () => response(200, enc("short")), noSubtle: true}), /wrong size/);
  await assert.rejects(U.install(offered, r.signed, {host: installing, fetch: async () => response(503, ""), noSubtle: true}), /could not be downloaded \(503\)/);
  assert.equal(handed.length, 1, "a truncated or changed download never reaches the host");
  if (process.versions.node) await checkManifestBuilder();

  // Open <dialog>s as the restart lock sees them: modal or not, their classes, a title.
  function surface(classes, {modal = false, label = null, title = null} = {}) {
    const names = new Set(classes.split(" "));
    return {open: true, getAttribute: k => (k === "aria-label" ? label : null), querySelector: () => (title ? {textContent: title} : null),
      matches: sel => sel === ":modal" ? modal : sel.split(",").some(s => names.has(s.trim().slice(1)))};
  }
  const doc = dialogs => ({readyState: "complete", documentElement: {inert: false}, activeElement: {blur() {}},
    querySelectorAll: sel => (assert.equal(sel, "dialog[open]"), dialogs)});

  // ---- the dialog: Install Update once, and never again once Waffle is restarting ---------------------------------------
  const element = tag => ({tag, textContent: "", children: [], disabled: false, attributes: {},
    append(...c) { this.children.push(...c); }, prepend(c) { this.children.unshift(c); }, replaceChildren(...c) { this.children = c; },
    setAttribute(k, v) { this.attributes[k] = v; }});
  const globals = {navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"), common: globalThis.WaffleNavCommon,
    shell: globalThis.WaffleShell, document: globalThis.document};
  Object.defineProperty(globalThis, "navigator", {value: {userAgent: "Macintosh"}, configurable: true, writable: true});
  globalThis.document = {};
  const node = (tag, text, cls) => Object.assign(element(tag), {textContent: text ?? "", className: cls});
  globalThis.WaffleNavCommon = {elementIn: (d, tag, text, cls) => node(tag, text, cls)};
  // The library builders the dialog uses, as plain nodes: a section keeps its actions and its rows.
  const kit = {button: (label, o = {}) => Object.assign(node("button", label), {disabled: !!o.disabled}),
    switchRow: () => Object.assign(node("switch"), {querySelector: () => ({})}),
    notice: o => Object.assign(node("notice", o.text), {tone: o.tone}),
    section: (title, o, ...rows) => Object.assign(node("section", title), {actions: o.actions || [], children: rows}),
    propRow: (label, value) => node("row", label)};
  globals.lazy = globalThis.WaffleLazy;
  globalThis.WaffleLazy = {need: async name => { assert.equal(name, "WaffleUIKit"); return kit; }};
  let dialog;
  globalThis.WaffleShell = {dialog: options => (dialog = options)};

  const said = status => status.children.map(c => c.textContent).join("");
  try {
    const dialogFiles = {...files, "Atrium-macOS.zip": bytes("Atrium-macOS.zip")};
    const offer = async capability => {
      const asked = [];
      const host = {capabilities: {installUpdate: true}, updateCapability: async () => capability,
        installUpdate: async request => { asked.push(request); return host.outcome; }};
      await U.open(null, {fetch: server(dialogFiles), publicKey: TEST_KEY, url: FEED, current: "0.4.0", host, noSubtle: true});
      const updates = dialog.body[1], [now] = updates.actions, [, status, result] = updates.children;
      await now.onclick();
      return {install: result.children.find(b => b.tag === "button" && /^Install/.test(b.textContent)), now, status, asked, host, result};
    };
    const opened = async outcome => {
      const shown = await offer({...can, platform: "macos", asset: "Atrium-macOS.zip"});
      assert.ok(shown.install, "Install Update is offered through an installing host");
      shown.host.outcome = outcome;
      await shown.install.onclick();
      return shown;
    };
    // The host names the download it installs; the page never picks one by the platform label.
    assert.equal((await offer({...can, canInstall: false, reason: "Download it.", asset: "Atrium-macOS.zip"})).install, undefined, "no Install where the host can't install");
    assert.equal((await offer({...can, asset: "Waffle-0.5.0-windows.zip"})).install, undefined, "no Install when the named download isn't offered");
    assert.match((await offer(can)).install.textContent, /^Install/, "Install for the download the host names, whatever this browser reports");
    const restarting = await opened({outcome: "restarting"});
    assert.equal(restarting.asked.length, 1);
    assert.equal(said(restarting.status), "Restarting Waffle…");
    assert.equal(restarting.install.disabled, true, "Install stays disabled once Waffle is restarting");
    assert.equal(restarting.now.disabled, true, "and so does Check Now");
    // An open modal other than this dialog and Home is closed first; the host is not asked.
    const blocking = await offer({...can, platform: "macos", asset: "Atrium-macOS.zip"});
    globalThis.document = doc([surface("update-dialog", {modal: true}), surface("ui-dialog polygon-pour-dialog", {modal: true, label: "Polygon pour"})]);
    blocking.host.outcome = {outcome: "restarting"};
    await blocking.install.onclick();
    assert.equal(said(blocking.status), "Close “Polygon pour”, then click Install update again.");
    assert.equal(blocking.asked.length, 0, "the host is not asked while a modal holds edits");
    globalThis.document = {};
    const holding = await offer({...can, platform: "macos", asset: "Atrium-macOS.zip"});
    const leave = globalThis.WaffleLeaveProject;
    globalThis.WaffleLeaveProject = {holding: (host, o) => (assert.equal(o.reason, "close"), "R_0603")};
    try { await holding.install.onclick(); } finally { globalThis.WaffleLeaveProject = leave; }
    assert.equal(said(holding.status), "Save or close “R_0603”, then click Install update again.");
    assert.equal(holding.asked.length, 0, "the host is not asked while an editor tab holds unsaved work");
    const cancelled = await opened({outcome: "cancelled"});
    assert.equal(said(cancelled.status), "Install cancelled.");
    assert.equal(cancelled.install.disabled, false, "a cancelled install can be tried again");
  } finally {
    if (globals.navigator) Object.defineProperty(globalThis, "navigator", globals.navigator); else delete globalThis.navigator;
    Object.assign(globalThis, {WaffleNavCommon: globals.common, WaffleShell: globals.shell, document: globals.document, WaffleLazy: globals.lazy});
  }

  // ---- the restart lock: only a modal or unsaved work stops it ----------------------------------------------------------
  {
    const clean = {isDirty: () => false, hasAnyDirty: () => false, savedWritePending: () => false, folderProject: () => null};
    const element = surface, none = {holding: () => null};
    // Help › Check for updates… over Home, with a dock tool, a document tab and a stage card open: it locks.
    const open = doc([element("work-dialog sp-dialog", {modal: true}), element("work-dialog shell-dialog update-dialog", {modal: true}),
      element("ui-dialog work-dialog rules-editor rules-window", {label: "Rules and constraints"}), element("ui-panel lib-editor-surface"),
      element("shell-dialog constraint-manager", {title: "Constraint manager"}), element("stage-card")]);
    assert.deepEqual(U.lockForRestart({document: open, editor: clean, leave: none}), {locked: true});
    assert.equal(open.documentElement.inert, true, "a locked window takes no input");
    assert.equal(U.blockingDialog(doc([element("sp-dialog", {modal: true}), element("update-dialog", {modal: true})])), null, "Home alone over the update dialog");
    const modal = doc([element("update-dialog", {modal: true}), element("ui-dialog polygon-pour-dialog", {modal: true, label: "Polygon pour"})]);
    assert.deepEqual(U.lockForRestart({document: modal, editor: clean, leave: none}), {dialog: "Polygon pour"});
    assert.equal(modal.documentElement.inert, false);
    assert.deepEqual(U.lockForRestart({document: doc([element("work-dialog", {modal: true, title: "Layer stack manager"})]), editor: clean, leave: none}), {dialog: "Layer stack manager"});
    assert.deepEqual(U.lockForRestart({document: doc([element("work-dialog", {modal: true})]), editor: clean, leave: none}), {dialog: "the open dialog"});
    assert.deepEqual(U.lockForRestart({document: doc([]), editor: {...clean, savedWritePending: () => true}, leave: none}), {saving: true});
    assert.deepEqual(U.lockForRestart({document: doc([]), editor: {...clean, folderProject: () => ({pendingSave: true})}, leave: none}), {saving: true});
    assert.deepEqual(U.lockForRestart({document: doc([]), editor: {...clean, hasAnyDirty: () => true}, leave: none}), {unsaved: true}, "another project's changes");
    assert.deepEqual(U.lockForRestart({document: doc([]), editor: {...clean, isDirty: () => true}, leave: none}), {unsaved: true});
    assert.deepEqual(U.lockForRestart({document: {...doc([]), readyState: "loading"}, editor: clean, leave: none}), {loading: true});
    // A field being edited is committed before the unsaved test: its blur makes the project dirty, so it is counted.
    let typed = false;
    const editing = {...doc([]), activeElement: {blur() { typed = true; }}};
    assert.deepEqual(U.lockForRestart({document: editing, editor: {...clean, isDirty: () => typed}, leave: none}), {unsaved: true});
    assert.equal(editing.documentElement.inert, false);
    // Torn-off tool windows are the window's documents too: blurred, searched for modals and locked with it.
    const tool = doc([]), toolModal = doc([element("work-dialog", {modal: true, label: "Coordinate entry"})]);
    let toolBlurred = false;
    tool.activeElement = {blur() { toolBlurred = true; }};
    const saved = {document: globalThis.document, docs: globalThis.WaffleHostDocuments};
    try {
      const main = doc([]);
      globalThis.document = main;
      globalThis.WaffleHostDocuments = {list: () => [main, tool]};
      assert.deepEqual(U.lockForRestart({editor: clean, leave: none}), {locked: true});
      assert.ok(toolBlurred && tool.documentElement.inert && main.documentElement.inert, "every document is blurred and locked");
      U.unlockRestart();
      assert.ok(!tool.documentElement.inert && !main.documentElement.inert, "and unlocked again");
      globalThis.WaffleHostDocuments = {list: () => [main, toolModal]};
      assert.deepEqual(U.lockForRestart({editor: clean, leave: none}), {dialog: "Coordinate entry"});
    } finally { Object.assign(globalThis, {document: saved.document, WaffleHostDocuments: saved.docs}); }

    // Unsaved work Save All does not save: the Symbol and Footprint editor tabs (createHistory), the Rules and
    // constraints tab (a document view with unsaved), through the real leave-project participants.
    if (process.versions.node) {
      const {parseHTML} = require("linkedom"), page = parseHTML("<!doctype html><html><body></body></html>");
      const before = {document: globalThis.document, window: globalThis.window, common: globalThis.WaffleNavCommon};
      try {
        Object.assign(globalThis, {document: page.document, window: page.window, WaffleNavCommon: {
          elementIn: (d, tag, text, cls) => { const n = d.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; },
          icon: () => page.document.createElement("i")}});
        require("../../app/shell/navigation/doc-views.js"); require("../../app/packages/library/footprint-editor.js");
        const tab = (name, snapshot) => ({open: true, isConnected: true, addEventListener() {}, name, snapshot});
        let symbol = "s", footprint = "f", rules = false;
        const H = WaffleFootprintEditor._shared.createHistory;
        H({snapshot: () => symbol, restore() {}, refresh() {}, dlg: tab(), name: () => "R_0603", save() {}, reveal() {}});
        H({snapshot: () => footprint, restore() {}, refresh() {}, dlg: tab(), name: () => "SOT-23", save() {}, reveal() {}});
        WaffleDocViews.open("rules", {title: "Rules and constraints", mount() {}, unsaved: () => rules});
        const host = {...clean};
        assert.deepEqual(U.lockForRestart({document: doc([]), editor: host}), {locked: true}, "clean editor tabs install");
        symbol = "s2";
        assert.deepEqual(U.lockForRestart({document: doc([]), editor: host}), {unsaved: "“R_0603”"}, "an unsaved Symbol editor tab refuses");
        symbol = "s"; footprint = "f2";
        assert.deepEqual(U.lockForRestart({document: doc([]), editor: host}), {unsaved: "“SOT-23”"}, "an unsaved Footprint editor tab refuses");
        footprint = "f"; rules = true;
        assert.deepEqual(U.lockForRestart({document: doc([]), editor: host}), {unsaved: "“Rules and constraints”"}, "an unsaved Rules tab refuses");
        assert.equal(U.holder(host), "“Rules and constraints”");
        rules = false;
        assert.equal(U.holder(host), null);
        const source = fs.readFileSync(path.join(__dirname, "../../app/packages/drc/rules.js"), "utf8");
        assert.match(source, /V\.open\("rules",\{[^}]*\bunsaved\b/, "the Rules tab tells the switch and the update what it holds");
      } finally { Object.assign(globalThis, {document: before.document, window: before.window, WaffleNavCommon: before.common}); }
    }
  }

  // ---- startup: What's New after an update; no network unless enabled ---------------------------------------------------
  const store = new Map(), storage = {getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v)};
  const shown = [];
  calls = 0;
  let s = await U.startup({force: true, storage, enabled: false, fetch: counting, showWhatsNew: v => shown.push(v), now: 1e12});
  assert.equal(s.whatsNew, false, "a fresh install shows nothing"); assert.equal(JSON.parse(store.get(U.STORE)).lastVersion, U.APP_VERSION);
  assert.equal(calls, 0, "disabled: no request");
  store.set(U.STORE, JSON.stringify({format: "atrium-update", version: 1, lastVersion: "0.3.0"}));
  s = await U.startup({force: true, storage, enabled: false, fetch: counting, showWhatsNew: v => shown.push(v), now: 1e12});
  assert.equal(s.whatsNew, true); assert.deepEqual(shown, ["0.3.0"], "What's New after an update, with the previous version");
  s = await U.startup({force: true, storage, enabled: false, fetch: counting, showWhatsNew: v => shown.push(v), now: 1e12});
  assert.equal(shown.length, 1, "once");
  s = await U.startup({force: true, storage, enabled: true, fetch: server(files), publicKey: TEST_KEY, url: FEED, current: "0.4.0", showWhatsNew: () => {}, now: 2e12});
  assert.equal(s.checked, true); assert.equal(s.result.status, "available");
  calls = 0;
  s = await U.startup({force: true, storage, enabled: true, fetch: counting, publicKey: TEST_KEY, url: FEED, showWhatsNew: () => {}, now: 2e12 + 3600e3});
  assert.equal(s.checked, false); assert.equal(calls, 0, "at most once a day");

  // ---- versions and notes ----------------------------------------------------------------------------------------------
  assert.ok(U.compare("0.10.0", "0.9.9") > 0 && U.compare("1.0.0", "1.0.0") === 0 && U.compare("0.4.0", "0.4.1") < 0);
  assert.equal(U.compare(U.APP_VERSION, U.APP_VERSION + "-preview.1"), 0, "updates compare package versions numerically");
  const about = fs.readFileSync(path.join(__dirname, "../../app/shell/workbench/about.js"), "utf8");
  assert.equal(/const VERSION = "([^"]+)"/.exec(about)[1], U.APP_VERSION, "app/shell/workbench/update-check.js APP_VERSION matches app/shell/workbench/about.js");
  const page = fs.readFileSync(path.join(__dirname, "../../app/index.html"), "utf8");
  assert.equal(/name="application-version" content="([^"]+)"/.exec(page)[1], U.APP_VERSION, "the launch gate uses the installed version");
  assert.equal(U.FORMATS.at(-1)[0], WaffleFormat2.FORMAT, "the format history names the current format");
  const own = U.notes();
  assert.equal(own[0], "Projects saved with Waffle " + U.APP_VERSION + " (format " + WaffleFormat2.FORMAT + ") open in Waffle 0.7.0 and later.");
  assert.equal(own[1], "Extensions using apiVersion 1 still work.");
  const major = U.notes({...good, formats: {writes: "3.0"}, apiVersions: [2]});
  assert.ok(major.some(n => /need an update/.test(n)) && major.some(n => /format 3\.0\. This build uses format 2\.0\./.test(n)), major.join("\n"));
});
