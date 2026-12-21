"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
globalThis.WaffleFolderDrafts = {foreignScope:"foreign"};
globalThis.WaffleI18n = {scope(){},define:messages => key => messages[key]};
for (const name of ["uuid-v7","project-session","format-2-codec","native-member-ui","leave-project","foreign-drafts","import-reports"])
  require(appFile(name + ".js"));

async function members() {
  const ui = WaffleNativeMemberUI, dialogs = [];
  let folder, saves = 0, selected = 0;
  const target = {memberAtPath:() => ({id:"doc",kind:"pcb"})};
  const host = {folderProject:() => folder, projects:() => [{id:"window"}],
    projectEntryInfo:() => ({folderProject:target}), activateProject:async () => true,
    selectDocument:() => selected++, saveProject:() => saves++, fileSession:() => folder,
    project:() => folder.model, revision:() => 1};
  const stale = ui.focusMember("a.wpcb",host);
  folder = {...target};
  assert.equal(await stale,false);
  assert.equal(selected,0);
  folder = null;
  const live = ui.focusMember("a.wpcb",host);
  folder = target;
  assert.equal(await live,true);
  assert.equal(selected,1);

  const el = () => ({dataset:{},append(){}});
  globalThis.WaffleLazy = {need:async () => [{record:() => ({f:{}}),sourced:() => null},
    {el,notice:el,section:el,empty:el,propRow:el}]};
  globalThis.WaffleShell = {dialog:spec => dialogs.push(spec)};
  globalThis.requestAnimationFrame = fn => fn();
  const library = () => ({model:{id:"p",library:[{id:"lib",name:"Example"}]}});
  const open = () => ui.showLibrary(folder.model.library[0],host,{readOnly:false});
  folder = library();
  const loading = open();
  folder = library();
  assert.equal(await loading,false);
  assert.equal(dialogs.length,0);
  assert.equal(await open(),true);
  const save = dialogs[0].actions.find(a => a.label === "Save");
  await save.run();
  assert.equal(saves,1);
  folder = library();
  await save.run();
  assert.equal(saves,1);
}

async function closeImport() {
  const pending = {id:"draft"}, session = {id:"window",imported:pending};
  const owner = {id:"owner"};
  let active = owner, saves = 0;
  const host = {activeSession:() => active,activeProjectId:() => active.id,fileSession:() => active,
    activateProject:async id => {active=id===owner.id ? owner : session;return true;},
    saveAll:async () => {assert.equal(active,session);saves++;}, isDirty:() => false};
  const save = () => WaffleForeignDrafts.resolveClose(host,pending,"save",false,session);
  for (const replacement of [{id:"other"}, {...pending}]) {
    const activating = save();
    session.imported = replacement;
    assert.equal(await activating,false);
    assert.equal(saves,0);
    assert.equal(active,owner);
    session.imported = pending;
  }
  session.authoredRevision = 1;
  globalThis.WaffleForeignDraftUI = {closeChoice:async () => "save"};
  const reviewing = WaffleForeignDrafts.review(host,true,session);
  session.authoredRevision++;
  assert.equal(await reviewing,false,"the answer covers the revision shown");
  assert.equal(saves,0);
  assert.equal(await save(),true);
  assert.equal(active,owner);
  assert.equal(saves,1);
}

async function reports() {
  const r = WaffleImportReports, buttons = [];
  const session = () => ({project:{id:"p",documents:[{id:"doc"}]}});
  let file = session(), edits = 0, uses = 0, reads = 0;
  const host = {project:() => file.project,doc:() => file.project.documents[0],currentId:() => "doc",
    revision:() => 1,fileSession:() => file,edit:fn => {edits++;fn();},on(){},registerAction(){},
    info:message => assert.fail(message)};
  r.attach(host);
  const remember = () => r.remember(file,{report:{translator:"altium",kinds:[]},
    provenance:{files:[{name:"source"}]}},["doc"],["source"]);
  remember();
  globalThis.WaffleLazy = {need:async () => [{toLegacy:p => p},{applyBinding(){}}]};
  const bind = () => r.bindSource(host.project(),host.doc(),{identities:[]});
  const linking = bind();
  remember();
  await assert.rejects(linking,/stale/);
  assert.equal(edits,0);
  await bind();
  assert.equal(edits,1);

  globalThis.WaffleNavCommon = {el(tag) {
    const node = {append(){},setAttribute(){},classList:{add(){}},querySelector(){}};
    if (tag === "button") buttons.push(node);
    return node;
  }};
  globalThis.WaffleTranslatorRegistry = {get:() => ({label:"Altium"})};
  globalThis.WaffleDocViews = {open(id,{mount}) {
    const view = WaffleNavCommon.el("div");
    mount(view);
    return view;
  }};
  globalThis.WaffleLazy.need = async () => ({useOriginal:() => uses++,originalFiles:() => {reads++;return [];}});
  const opening = r.openDocument();
  file = session();
  const entry = remember();
  assert.equal(await opening,null);
  assert.equal(buttons.length,0);
  await r.openDocument();
  await buttons[0].onclick();
  assert.equal(uses,1);
  entry.index = {};
  await r.withOriginals([entry.provenance]);
  assert.equal(reads,1);
  const comparing = buttons[0].onclick(), reading = r.withOriginals([entry.provenance]);
  file = session();
  await comparing;
  await assert.rejects(reading,/project changed/);
  assert.equal(uses,1);
  assert.equal(reads,1);
}

require("../support/async-suite.cjs")(async () => {
  await members();
  await closeImport();
  await reports();
  console.log("PASS native member and import ownership");
});
