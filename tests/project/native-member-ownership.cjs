"use strict"; const assert = require("node:assert/strict"), {loadApp} = require("../support/project-test.cjs"); globalThis.WaffleFolderDrafts = {foreignScope: "foreign"};
globalThis.WaffleI18n = {scope() {}, define: m => k => m[k]};
loadApp("uuid-v7", "project-session", "format-2-codec", "native-member-ui", "leave-project", "foreign-drafts", "import-reports");
async function members() {
  const ui = WaffleNativeMemberUI, dialogs = [], target = {memberAtPath: () => ({id: "doc", kind: "pcb"})}; let folder, saves = 0, selected = 0;
  const host = {folderProject: () => folder, projects: () => [{id: "window"}], projectEntryInfo: () => ({folderProject: target}), activateProject: async () => true,
    selectDocument: () => selected++, saveProject: () => saves++, fileSession: () => folder, project: () => folder.model, revision: () => 1};
  const stale = ui.focusMember("a.wpcb", host); folder = {...target}; assert.deepEqual([await stale, selected], [false, 0]);
  folder = null; const live = ui.focusMember("a.wpcb", host); folder = target; assert.deepEqual([await live, selected], [true, 1]);
  const el = () => ({dataset: {}, append() {}}), lib = () => ({model: {id: "p", library: [{id: "lib", name: "Example"}]}});
  Object.assign(globalThis, {WaffleLazy: {need: async () => [{record: () => ({f: {}}), sourced: () => null}, {el, notice: el, section: el, empty: el, propRow: el}]},
    WaffleShell: {dialog: spec => dialogs.push(spec)}, requestAnimationFrame: fn => fn()});
  const open = () => ui.showLibrary(folder.model.library[0], host, {readOnly: false});
  folder = lib(); const loading = open(); folder = lib(); assert.deepEqual([await loading, dialogs.length], [false, 0]);
  assert.equal(await open(), true); const save = dialogs[0].actions.find(a => a.label === "Save");
  await save.run(); assert.equal(saves, 1); folder = lib(); await save.run(); assert.equal(saves, 1);
}
async function closeImport() {
  const pending = {id: "draft"}, session = {id: "window", imported: pending}, owner = {id: "owner"}; let active = owner, saves = 0;
  const host = {activeSession: () => active, activeProjectId: () => active.id, fileSession: () => active, isDirty: () => false,
    activateProject: async id => { active = id === owner.id ? owner : session; return true; }, saveAll: async () => { assert.equal(active, session); saves++; }};
  const save = () => WaffleForeignDrafts.resolveClose(host, pending, "save", false, session);
  for (const replacement of [{id: "other"}, {...pending}]) {
    const act = save(); session.imported = replacement; assert.deepEqual([await act, saves, active], [false, 0, owner]); session.imported = pending;
  }
  session.authoredRevision = 1; globalThis.WaffleForeignDraftUI = {closeChoice: async () => "save"};
  const reviewing = WaffleForeignDrafts.review(host, true, session); session.authoredRevision++;
  assert.deepEqual([await reviewing, saves, await save(), active, saves], [false, 0, true, owner, 1]);
}
async function reports() {
  const r = WaffleImportReports, buttons = [], mkSess = () => ({project: {id: "p", documents: [{id: "doc"}]}}); let file = mkSess(), edits = 0, uses = 0, reads = 0;
  const host = {project: () => file.project, doc: () => file.project.documents[0], currentId: () => "doc", revision: () => 1,
    fileSession: () => file, edit: fn => { edits++; fn(); }, on() {}, registerAction() {}, info: m => assert.fail(m)};
  r.attach(host); const remember = () => r.remember(file, {report: {translator: "altium", kinds: []}, provenance: {files: [{name: "source"}]}}, ["doc"], ["source"]);
  remember(); globalThis.WaffleLazy = {forAction: () => null, need: async () => [{toLegacy: p => p}, {applyBinding() {}}]};
  const bind = () => r.bindSource(host.project(), host.doc(), {identities: []}), linking = bind(); remember();
  await assert.rejects(linking, /stale/); assert.equal(edits, 0); await bind(); assert.equal(edits, 1);
  Object.assign(globalThis, {
    WaffleNavCommon: {el(tag) { const n = {append() {}, setAttribute() {}, classList: {add() {}}, querySelector() {}}; if (tag === "button") buttons.push(n); return n; }},
    WaffleTranslatorRegistry: {get: () => ({label: "Altium"})}, WaffleDocViews: {open(_id, {mount}) { const v = WaffleNavCommon.el("div"); mount(v); return v; }},
    WaffleLazy: {forAction: () => null, need: async () => ({useOriginal: () => uses++, originalFiles: () => (reads++, [])})}
  });
  const opening = r.openDocument(); file = mkSess(); const entry = remember(); assert.deepEqual([await opening, buttons.length], [null, 0]);
  await r.openDocument(); await buttons[0].onclick(); assert.equal(uses, 1); entry.index = {}; await r.withOriginals([entry.provenance]); assert.equal(reads, 1);
  const comparing = buttons[0].onclick(), reading = r.withOriginals([entry.provenance]); file = mkSess();
  await comparing; await assert.rejects(reading, /project changed/); assert.deepEqual([uses, reads], [1, 1]);
}
require("../support/async-suite.cjs")(async () => { await members(); await closeImport(); await reports(); console.log("PASS native member and import ownership"); });
