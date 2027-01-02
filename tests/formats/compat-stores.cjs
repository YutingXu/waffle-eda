"use strict";
const {assert, eq, deq, ok, match, load, clone, readFixture, makeStorage, loadInContext} = require("../support/format2-test.cjs");
const fix = n => readFixture("compat/stores", n), same = (a, b, m) => deq(clone(a), b, m);
{ // Preferences export + newer unknown choices
  const local = makeStorage(), {WafflePrefs: P} = loadInContext(["theme.js", "prefs.js"], {localStorage: local});
  same(P.importJSON(fix("prefs-v1.atrium-prefs.json")).skipped, []);
  deq([P.get("general.units"), P.get("pcb.grid"), P.get("pcb.hud"), JSON.parse(local.getItem(P.STORE)).version], ["mil", 0.127, true, P.VERSION]);
  same(P.get("custom.module.key"), {kept: true});
  assert.throws(() => P.importJSON({...JSON.parse(fix("prefs-v1.atrium-prefs.json")), version: P.VERSION + 1}), /newer Waffle/);
  const l2 = makeStorage({"atrium.prefs": JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.units": "um", "pcb.grid": 0.5, "future.flag": true}})});
  const {WafflePrefs: P2} = loadInContext(["theme.js", "prefs.js"], {localStorage: l2}); eq(P2.get("general.units"), "mm"); P2.set("pcb.grid", 0.127);
  same(JSON.parse(l2.getItem("atrium.prefs")).values, {"general.units": "um", "pcb.grid": 0.127, "future.flag": true});
  P2.set("general.units", "mil"); eq(JSON.parse(l2.getItem("atrium.prefs")).values["general.units"], "mil");
}
{ // Settings bundle + key maps + rejected bindings
  const ctx = loadInContext(["theme.js", "command-rows.js", "keymap.js", "prefs.js"], {localStorage: makeStorage()}), P = ctx.WafflePrefs;
  const r = P.importSettings(fix("settings-v1.atrium-settings.json"));
  for (const k of ["preferences", "appearance", "key map"]) ok(r.applied.includes(k));
  deq([P.get("general.units"), P.get("pcb.smartGuides"), P.get("workbench.layouts")[0].name, ctx.WaffleTheme.get().preset], ["mil", false, "Mine", "dark"]);
  same(ctx.WaffleKeymap.bindingsFor("save").map(b => b.key), ["Mod+Shift+S"]); same(P.importSettings(fix("prefs-v1.atrium-prefs.json")).applied, ["preferences"]);
  const before = P.get("general.units"); assert.throws(() => P.importSettings(fix("settings-v2-newer.atrium-settings.json")), /newer Waffle/); eq(P.get("general.units"), before);
  const {WaffleKeymap: K} = loadInContext(["theme.js", "command-rows.js", "keymap.js"], {localStorage: makeStorage()});
  same(K.importJSON(fix("keymap-v1.atrium-keys")), []); const out = JSON.parse(K.exportJSON());
  deq([out.format, out.version], ["atrium-keys", 1]); same(out.bindings.save.map(b => b.key ?? b), ["Mod+S"]);
  same(K.importJSON(fix("keymap-unversioned.atrium-keys")), []); assert.throws(() => K.importJSON({format: "something-else"}), /not a Waffle key map/);
  const local = makeStorage(), st = {kind: "schematic", canvas: true, tool: "select"};
  const fresh = () => loadInContext(["theme.js", "command-rows.js", "keymap.js"], {localStorage: local}).WaffleKeymap;
  const km = fresh(), imp = save => km.importJSON({format: "atrium-keys", version: 1, bindings: {save}}), stored = () => JSON.parse(local.getItem("atrium-keymap-v1")).bindings;
  same(imp(["Ctrl+NotAKey"]), ["save: Unknown key “NotAKey”."]); deq([Object.hasOwn(stored(), "save"), fresh().resolve("Mod+S", st)], [false, "save"]);
  same(imp([{key: "Mod+Alt+F10 K", when: "schematic"}, {key: "Mod+S", when: "schematic &&"}]), ["save: Context “schematic &&” ends early."]);
  same(stored().save, [{key: "Mod+Alt+F10 K", when: "schematic"}]); const mixed = fresh();
  deq([mixed.resolve("Mod+Alt+F10 K", st), mixed.resolve("Mod+Alt+F10 K", {...st, kind: "pcb"}), mixed.resolve("Mod+S", st)], ["save", null, null]);
  same(imp([]), []); same(stored().save, []); eq(fresh().resolve("Mod+S", st), null);
}
{ // Themes, layouts, clipboard history, extension manifests
  const {WaffleTheme: T} = loadInContext(["theme.js"], {localStorage: makeStorage()}), {WaffleDock: D} = loadInContext(["dock.js"]);
  const newer = T.validate({...JSON.parse(fix("theme-v1.atrium-theme.json")), "atrium-theme": 2});
  const v1 = D.normalize(JSON.parse(fix("layout-v1.json"))), old = D.normalize(JSON.parse(fix("layout-unversioned.json")));
  deq([T.validate(JSON.parse(fix("theme-v1.atrium-theme.json"))).ok, T.validate(JSON.parse(fix("theme-unversioned.json"))).ok, newer.ok, v1.v, v1.name, old.v, old.name],
    [true, true, false, 1, "Mine", 1, "Old"]); match(newer.errors.join(" "), /Unsupported theme format 2/);
  // A theme of 0.8.9 may colour tokens that are gone; the rest of it is read.
  const older = T.validate({preset: "dark", fontSize: 13, tokens: {"msg-fatal": "#ff0000", "--msg-error": "#ff0000", accent: "#00ff00"}});
  deq([older.ok, older.value.fontSize, {...older.value.tokens}], [true, 13, {accent: "#00ff00"}], older.errors.join(" "));
  const local = makeStorage({"atrium.clipboard.v1": fix("clip-history-v1.json"), "atrium.clipboard.v2": '{"from":"a newer Waffle"}'});
  const {WaffleClipHistory: H} = loadInContext(["theme.js", "geometry.js", "uuid-v7.js", "sch-semantics.js", "model.js", "parts.js",
    "edit-selection.js", "selection-clipboard.js", "clip-history.js"], {localStorage: local, document: {querySelector: () => null, addEventListener: () => {}},
    window: {getSelection: () => ""}, crypto: require("node:crypto").webcrypto, __waffleUUIDSeed: globalThis.__waffleUUIDSeed, structuredClone, navigator: {}});
  deq([H.restore(), H.list()[0].id], [1, "c1"]); H.save();
  deq([JSON.parse(local.getItem("atrium.clipboard.v1")).version, local.getItem("atrium.clipboard.v2")], [1, '{"from":"a newer Waffle"}']);
  load("model", "parts", "spatial", "altium-rules", "rules", "connectivity", "zip", "keymap", "proposal", "commit", "headless-keeper", "atrium-api", "extension-host-worker", "extensions");
  const X = WaffleExtensions, m = JSON.parse(fix("extension-manifest-api1.json"));
  eq(WaffleAPI.VERSION, 1); eq(X.validateManifest(m, {"main.js": ""}), m);
  assert.throws(() => X.validateManifest({...m, apiVersion: 2}, {"main.js": ""}), /apiVersion 2 is not supported \(this editor provides 1\)/);
}
load("model", "parts", "library-store", "library-panel", "board-shape", "sexpr", "import-formats", "import-kicad", "library-import-kicad", "catalogue", "translator-table", "translator-registry", "library-sources");
require("../support/async-suite.cjs")(async () => {
  const S = WaffleLibrarySources, old = JSON.parse(fix("library-folder-index-v1.json")), [file] = Object.keys(old.files), folder = {id: "legacy-library", name: "Test library"};
  const offline = await S.refresh(folder, null, {index: old}), provider = S.providers.memory(new Map([[file, {data: readFixture("kicad", file), mtime: old.files[file].mtime}]]));
  const migrated = await S.refresh(folder, provider, {index: offline.index});
  deq([offline.library.defs[0].name, Boolean(offline.library.defs[0].stub), offline.index.version, migrated.index.version, migrated.stats.read,
    migrated.index.files[file].sha256, migrated.library.defs[0].id, (await S.refresh(folder, provider, {index: migrated.index})).stats.read],
  ["TestPad_Test", true, 1, 7, 1, old.files[file].sha256, offline.library.defs[0].id, 0]);
  for (const version of [2, 3, 4, 5, 6]) { const o = await S.refresh(folder, provider, {index: {...migrated.index, version}}); deq([o.index.version, o.stats.read], [7, 1]); }
  await assert.rejects(S.refresh(folder, provider, {index: {...old, version: 8}}), /newer version/);
});
