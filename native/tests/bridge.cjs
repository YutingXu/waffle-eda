"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// The desktop hosts save only the types of export-types.json. Every script that saves a file is walked: the types of the
// names it builds are read from it. Listed here are the types of a name built elsewhere (none: a caller's name, or a
// format of translators.json) and, after "!", endings in a script that are not of a file it saves.
const root = path.join(__dirname, "../.."), member = ".waffle .wsch .wpcb .wdraw .wpanel .wlib .wblock";
const namedElsewhere = {
  "kernel/runtime/atrium-api.js":"", "commands-keymap/editor-command-host.js":"", "extension-host/extensions.js":"!.js !.port",
  "project-io-staging/io-browser.js":"", "workbench/editor.js":"", "prefs-theme-i18n/prefs.js":"!.ui-settings-", "translator-worker/import-rules.js":"", "onboarding-compat/vscode-keys.js":"",
  "eco-netlist/netlist.js":"", "import-export-altium/altium-project-export.js":"", "library/library-panel-ui.js":"", "mcad-dxf/mcad-panel.js":"",
  "bom/bom-ui.js":".csv .xlsx .html", "review/revision-panel.js":".md .html .json", "bom-template/main.js":".csv .md", "spice/main.js":"!.end",
  "onboarding-compat/tutorial.js":".zip !.title !.body !.lead !.keys !.wait", "project-io-staging/project-archive-ui.js":".zip",
  "panelize/panel-ui.js":".svg .step .zip", "problems-diagnostics/messages.js":".csv .html", "project-io-staging/release-ui.js":".md .json",
  "history-diff-merge/merge-ui.js":member, "project-io-staging/folder-project-ui.js":member,
  "assemblies/assembly-view.js":".csv .xlsx .html .step", "assemblies/assembly-release-dialog.js":".zip",
  "workbench/update-check.js":"!.json !.sig" // A release's .dmg or .deb is a program: the host installs it itself or refuses it.
};
const read = file => fs.readFileSync(path.join(root, file), "utf8");
function sharedTypes(source) {
  for (const host of ["macos/main.swift", "windows/Waffle.Windows.csproj", "linux/waffle.py"]) assert.ok(read("native/" + host).includes(source), host + " reads " + source);
  const types = JSON.parse(read(source));
  assert.deepEqual(types.filter(type => !/^\.[a-z0-9_-]{1,30}$/.test(type)), [], "the hosts read every type of " + source);
  return types;
}
// Every script of the app and its bundled extensions whose code matches.
function* scripts(pattern) {
  for (const top of ["app/kernel", "app/shell", "app/packages", "extensions"]) for (const name of fs.readdirSync(path.join(root, top), {recursive:true})) {
    const file = path.join(top, name).replaceAll("\\", "/"), code = file.endsWith(".js") ? read(file) : "";
    if (pattern.test(code)) yield [file, code];
  }
}
function exportTypes() {
  const types = sharedTypes("app/shell/project-io-staging/export-types.json"), refused = [], callers = [];
  const written = (from, list) => refused.push(...list.filter(type => !types.includes(type.toLowerCase())).map(type => from + ": " + type));
  for (const [file, code] of scripts(/exportFile\b|files\.export\(/)) {
    const listed = Object.keys(namedElsewhere).find(end => file.endsWith("/" + end)), named = namedElsewhere[listed]?.split(" ").filter(Boolean) ?? [];
    const built = Array.from(code.matchAll(/(?:\+|\|\||\bname ?=|(?:exportFile|files\.export|download)\)?(?:\?\.)?\()\s*"[^"\n]*(\.[a-zA-Z][\w-]*)"|[?:] ?"(\.\w+)"/g), m => m[1] || m[2]);
    assert.ok(listed || built.length, file + " saves a file: name its types in namedElsewhere");
    callers.push(listed);
    written(file, [...built, ...named].filter(type => type[0] !== "!" && !named.includes("!" + type)));
  }
  assert.deepEqual(Object.keys(namedElsewhere).filter(end => !callers.includes(end)), [], "each script named here still saves a file");
  written("translators.json", JSON.parse(read("app/translators.json")).filter(row => row.export).flatMap(row => row.extensions));
  // Copper films, and a numbered film for each mechanical layer, the board regions and a panel's V-cuts.
  require("../../app/kernel/model/layers.js");
  const {keys, copperExtension} = globalThis.WaffleLayers, copper = ["Top", ...Array.from({length:126}, (_, i) => "Inner " + (i + 1)), "Bottom"];
  const numbered = keys([]).filter(key => key.startsWith("Mechanical")).length + 2;
  written("fabrication films", [...copper.map(copperExtension), ...Array.from({length:numbered}, (_, i) => "GM" + (i + 1))].map(type => "." + type));
  assert.deepEqual(refused, [], "the desktop hosts save every type that Waffle writes");
  assert.deepEqual(types.filter(type => /^\.(?:app|atrium|bash|bat|cjs|cmd|com|command|cpl|deb|desktop|dll|dmg|exe|hta|jar|jse?|lnk|mjs|msi|pif|pkg|ps1|py|reg|rpm|scpt|scr|sh|tool|url|vb[es]?|webloc|wsf|wsh|zsh)$/.test(type)), [], "and none that a system runs");
  console.log("Passed export types: the desktop hosts save what " + callers.length + " scripts write.");
}

// The other way: a script names the types when it asks a host for one file (pickFile) or for designs (open). The hosts
// pick the types of import-types.json, no more and no fewer, and open the import formats of translators.json. Listed here
// is each ask that does not spell its types out, by the argument it gives, with those types (none: a caller's).
const askedElsewhere = {
  "runtime/atrium-api.js":{"S.ext":"", "exts":".txt", "S":""}, "extension-host/extensions.js":{"accept":""},
  "project-io-staging/io-browser.js":{"exts":""}, "workbench/editor.js":{"exts":""}, "prefs-theme-i18n/prefs.js":{"exts":""}, "eco-netlist/eco-view.js":{"accept":""}, "insights/naming.js":{"extensions":""},
  "mcad-dxf/mcad-panel.js":{"exts":""}, "pcb-stackup/viastack-ui.js":{"exts":""},
  "project-io-staging/folder-project-ui.js":{"[detail.path.match(/\\.[^.]+$/)?.[0]]":".wsch .wpcb .wdraw .wpanel .wlib"}
};
// The types argument, as written, of every call in code that asks for a file: of the picker, of a name the script gives
// it, and of a function of its own that takes the types as exts.
function asks(code) {
  const places = {pickFile:0, pickText:0}, found = [];
  for (const [, alias] of code.matchAll(/\b(\w+) = [^\n(]*\bpickFile;/g)) places[alias] = 0;
  for (const [, name, before] of code.matchAll(/\bfunction (\w+)\(([^)\n]*)\bexts\b/g)) places[name] = before.split(",").length - 1;
  const call = new RegExp("(?:(?<!function )\\b(" + Object.keys(places).join("|") + ")\\)?(?:\\?\\.)?|\\)(?=\\(\\[\"\\.))\\(", "g");
  for (const {index, 0:{length}, 1:name} of code.matchAll(call)) {
    const given = [""];
    let end = index + length;
    for (let depth = 0; end < code.length && (depth || code[end] !== ")"); end++) {
      depth += "([{".includes(code[end]) ? 1 : ")]}".includes(code[end]) ? -1 : 0;
      if (!depth && code[end] === ",") given.push(""); else given[given.length - 1] += code[end];
    }
    // Not a method's own parameters, nor a call of another function with the same name, which starts with a text.
    if (!code.startsWith(") {", end) && given[0][0] !== '"') found.push((given[places[name] ?? 0] ?? "").trim());
  }
  return found;
}
function importTypes() {
  const types = sharedTypes("app/shell/project-io-staging/import-types.json"), asked = new Map(), callers = [];
  const literals = text => Array.from(text.matchAll(/"(\.[\w.-]+)"/g), m => m[1].toLowerCase());
  for (const [file, code] of scripts(/\bpick(?:File|Text)\b/)) {
    const listed = Object.keys(askedElsewhere).find(end => file.endsWith("/" + end)), named = askedElsewhere[listed] ?? {}, unnamed = [];
    for (const argument of asks(code)) {
      const list = /^(?:\{accept: ?)?\[([^\]]*)\](?:,[^\]]*\})?$/.exec(argument)?.[1].split(",").map(literals);
      if (list?.every(types => types.length)) for (const type of list.flat()) asked.set(type, file); else unnamed.push(argument);
    }
    assert.deepEqual(unnamed, Object.keys(named), file + " asks for a file: name the types of each ask in askedElsewhere");
    callers.push(listed);
    for (const type of Object.values(named).flatMap(types => types.split(" ").filter(Boolean))) asked.set(type, file);
  }
  assert.deepEqual(Object.keys(askedElsewhere).filter(end => !callers.includes(end)), [], "each script named here still asks for a file");
  assert.deepEqual([...asked].filter(([type]) => !types.includes(type)).map(([type, file]) => file + ": " + type), [], "the desktop hosts pick every type that Waffle asks for");
  assert.deepEqual(types.filter(type => !asked.has(type)), [], "and none that it never asks for");
  // Open: every script that names designs to a host, with the list it gives.
  globalThis.WaffleTranslatorTable = JSON.parse(read("app/translators.json"));
  for (const file of ["shell/project-io-staging/translator-registry.js", "packages/import-export-altium/altium-bridge.js"]) require("../../app/" + file);
  const registry = globalThis.WaffleTranslatorRegistry, members = literals(/nativeMemberSuffixes = [^\n]*/.exec(read("app/shell/project-io-staging/editor-files.js"))[0]);
  const opened = {
    "workbench/start-page.js":literals(/FOREIGN_EXTS = [^\n]*/.exec(read("app/shell/workbench/start-page.js"))[0]),
    "import-export-altium/altium-bridge.js":globalThis.WaffleAltiumBridge.EXTENSIONS,
    "workbench/context-menu.js":[...members, ...registry.list("import").filter(row => row.group === "design").flatMap(row => row.extensions)],
    "workbench/editor.js":[] // openFilePicker passes its caller's list on.
  };
  // (H.open({init, …}) opens a worker's session: that H is WaffleJobHost.)
  const opener = /(?:(?<!function )\bopenFilePicker|\b(?:WaffleHost|H)\.open)(?:\?\.)?\((?!\{init:)[^)\n]/g;
  const openers = Array.from(scripts(/openFilePicker|\.open\b/)).flatMap(([file, code]) => Array.from(code.matchAll(opener), () => file.split("/").slice(-2).join("/")));
  assert.deepEqual(openers.sort(), Object.keys(opened).sort(), "each ask that names designs to open is listed here");
  const formats = [...members, ...globalThis.WaffleTranslatorTable.filter(row => row.import).flatMap(row => row.extensions)];
  for (const [file, list] of Object.entries(opened)) {
    assert.deepEqual(list.filter(type => !formats.includes(type)), [], "the desktop hosts open every format that " + file + " names");
    assert.ok(list.length <= 64, "a host takes at most 64 types from " + file);
  }
  console.log("Passed import types: the desktop hosts take what " + (callers.length + openers.length) + " scripts ask for.");
}

async function main() {
  exportTypes();
  importTypes();
  const calls = [];
  const events = [];
  const window = {webkit:{messageHandlers:{atriumHost:{postMessage(s){calls.push(JSON.parse(s));}}}}, dispatchEvent(e){events.push(e);}};
  const CustomEvent = class {constructor(type,init){this.type=type;this.detail=init?.detail;}};
  const bridgeSource = fs.readFileSync(path.join(__dirname, "../bridge.js"), "utf8");
  const child = {...window, top: window};
  vm.runInNewContext(bridgeSource, {window: child, File, atob, btoa, Uint8Array, CustomEvent});
  assert.equal(child.WaffleHost, undefined, "the WebKit bridge is available only to the top frame");
  window.top = window;
  vm.runInNewContext(bridgeSource, {window, File, atob, btoa, Uint8Array, CustomEvent});
  const gtk = {...window};
  delete gtk.WaffleHost;
  gtk.top = gtk;
  const authenticated = [];
  vm.runInNewContext(bridgeSource, {window: gtk, File, atob, btoa, Uint8Array, CustomEvent, __waffleTopFramePost: s => authenticated.push(JSON.parse(s))});
  gtk.WaffleHost.setDirty(true, "Fixture");
  assert.equal(authenticated[0].action, "dirty", "GTK sends top-frame requests on its bound native channel");
  const host = window.WaffleHost;
  const reply = (result,error) => window.__waffleReceive(calls.at(-1).id,result,error);

  assert.equal(calls.length,0);
  const diagnostics=host.supportDiagnostics();
  assert.deepEqual(Object.keys(calls.at(-1)).sort(),["action","id"],"native support facts need no project or user arguments");
  assert.equal(calls.at(-1).action,"supportDiagnostics");
  reply({platform:"macos",architecture:"arm64",displayCount:"two",device:"Private device /fixtures/synthetic", at:73731,
    rendererTerminations:{terminated:27,unresponsive:1,memoryLimit:2,row:"/fixtures/synthetic/Private.waffle"}});
  const publicFacts=JSON.parse(JSON.stringify(await diagnostics));
  assert.deepEqual(publicFacts,{platform:"macos",architecture:"arm64",displayCount:"two",rendererTerminations:{unresponsive:1,terminated:27}});
  assert.equal(calls.length,1,"only the coarse native snapshot is requested; chronological history is never fetched");
  const older=host.supportDiagnostics();reply(null,"Unknown command.");assert.equal(await older,null);
  const partial=host.supportDiagnostics();reply({platform:"windows",architecture:"Private CPU",displayCount:"one",
    rendererTerminations:{exited:33,unresponsive:"1",browserExited:-1}});
  assert.deepEqual(JSON.parse(JSON.stringify(await partial)),{platform:"windows",architecture:"unknown"});
  const clipboardPacket={summary:"Waffle PCB · 1 object · R1",data:'{"format":"atrium-selection"}'};
  const written=host.writeSelection(clipboardPacket);
  assert.equal(calls.at(-1).action,"writeSelection");assert.equal(calls.at(-1).data,clipboardPacket.data);reply(true);assert.equal(await written,true);
  const pasted=host.readSelection();assert.equal(calls.at(-1).action,"readSelection");reply(clipboardPacket);assert.equal((await pasted).data,clipboardPacket.data);
  assert.equal(host.folderGitGrant,null);
  await assert.rejects(host.gitHead(),/Save or open/);
  const descriptor={grant:"selected-A",manifest:"A.waffle",name:"A"};
  const open = host.open();
  reply([{name:"A.waffle",folderProject:descriptor}]);
  const [file] = await open;
  assert.equal(host.folderGitGrant,null);
  const adopt=host.folderAdopt({grant:file.folderProject.grant});
  assert.equal(calls.at(-1).action,"folderAdopt");assert.equal(calls.at(-1).grant,"selected-A");
  reply(true);await adopt;assert.equal(host.folderGitGrant,"selected-A");
  const compare=host.gitHead();assert.equal(calls.at(-1).action,"gitHead");assert.ok(!("path" in calls.at(-1)));assert.equal(calls.at(-1).token,"selected-A");
  reply({revision:"abc",path:"design/A.waffle"});
  assert.equal((await compare).revision,"abc");
  const commit="0123456789abcdef0123456789abcdef01234567";
  const history=host.gitHistory();assert.equal(calls.at(-1).action,"gitHistory");assert.equal(calls.at(-1).token,"selected-A");assert.ok(!("path" in calls.at(-1)));
  reply({commits:[{revision:commit,subject:"Imported",date:"2026-01-01T00:00:00Z"}],path:"design/A.waffle"});
  assert.equal((await history).commits[0].revision,commit);
  await assert.rejects(host.gitRevision("HEAD"),/full commit/);
  const prior=host.gitRevision(commit);assert.equal(calls.at(-1).revision,commit);assert.equal(calls.at(-1).action,"gitRevision");
  reply({revision:commit,path:"design/A.waffle"});assert.equal((await prior).revision,commit);
  // gitQuery: an allowlisted operation with an object of arguments, bound to the project token.
  await assert.rejects(host.gitQuery("push",{}),/does not run/);
  await assert.rejects(host.gitQuery("log",[1]),/must be an object/);
  await assert.rejects(host.gitQuery("log",null),/must be an object/);
  const query=host.gitQuery("log",{limit:20,search:"Ana"});
  assert.equal(calls.at(-1).action,"gitQuery");assert.equal(calls.at(-1).op,"log");assert.equal(calls.at(-1).token,"selected-A");
  assert.deepEqual(calls.at(-1).args,{limit:20,search:"Ana"});assert.ok(!("path" in calls.at(-1)));
  reply({commits:[],path:"design/A.waffle"});assert.deepEqual((await query).commits,[]);
  const failing=host.gitQuery("refs");reply(null,"Git is unavailable.");await assert.rejects(failing,/Git is unavailable/);
  const detached=host.open(undefined,{into:true});reply([{name:"Other.waffle",folderProject:{grant:"detached-other",manifest:"Other.waffle",name:"Other"}}]);
  assert.equal((await detached)[0].name,"Other.waffle");assert.equal(host.folderGitGrant,"selected-A");
  const picked=host.pickFile([".schdoc"]);reply([{name:"design.SchDoc",data:"/wA=",sourceToken:"open-source"}]);
  const source=await picked;
  const content=Uint8Array.from({length:73731},(_,i)=>i%256).subarray(5,73719);
  const exporting=host.exportBinaryCopy("design-edited.SchDoc",content,source),packet=calls.at(-1);
  assert.equal(packet.action,"exportBinaryCopy");assert.equal(packet.sourceToken,"open-source");
  assert.deepEqual(Buffer.from(packet.data,"base64"),Buffer.from(content));
  reply(true);assert.equal(await exporting,true);
  const impostor = new File(["wrong"],"design.SchDoc");impostor.sourceToken="open-source";
  await assert.rejects(host.exportBinaryCopy("copy.SchDoc",content,impostor),/original Altium/);


  const cancelled=host.chooseProjectFolder({mode:"create",name:"Copy.waffle"});reply(false);
  assert.equal(await cancelled,false);assert.equal(host.folderGitGrant,"selected-A");
  const owner='{"kind":"schematic","formatVersion":"2.0","id":"owner"}\n';
  const plan=[{path:"Main.wsch",expected:"e".repeat(64),text:owner}];
  const conflict=host.folderCommit({grant:"selected-A",projectId:"project",manifest:"A.waffle",plan});
  assert.equal(calls.at(-1).plan[0].path,"Main.wsch");reply(null,"changed on disk");
  await assert.rejects(conflict,/changed on disk/);assert.equal(host.folderGitGrant,"selected-A");

  const copy=host.chooseProjectFolder({mode:"create",name:"Copy.waffle"});
  reply({manifest:"Copy.waffle",grant:"copy",name:"Copy"});const target=await copy;
  const commitCopy=host.folderCommit({grant:target.grant,manifest:target.manifest,projectId:"project",plan});
  reply({saved:true});assert.equal((await commitCopy).saved,true);
  const acceptCopy=host.folderAdopt({grant:target.grant});reply(true);await acceptCopy;
  const exportFile=host.exportFile("board.csv","A,B");reply(true);assert.equal(await exportFile,true);
  assert.equal(host.folderGitGrant,"copy");
  const staleCompare=host.gitHead(),lookupId=calls.at(-1).id;assert.equal(calls.at(-1).token,"copy");
  const late=host.folderAdopt({grant:"stale-selected-copy"}),saveId=calls.at(-1).id;
  host.clearProjectPath();assert.equal(calls.at(-1).action,"clearGitProject");
  window.__waffleReceive(lookupId,{revision:commit},null);await assert.rejects(staleCompare,/active project changed/);
  window.__waffleReceive(saveId,true,null);await assert.rejects(late,/active project changed/);
  assert.equal(host.folderGitGrant,null);

  const denied=host.folderAdopt({grant:"unselected"});reply(null,"Folder grant expired.");
  await assert.rejects(denied,/expired/);assert.equal(host.folderGitGrant,null);
  const againA=host.folderAdopt({grant:"selected-A"});reply(true);await againA;
  assert.equal(events.at(-1).type,"atrium-git-binding");
  const lease=host.folderReadLease({grant:"selected-A"});reply({lease:"snapshot-1"});
  const read=host.folderRead({grant:"selected-A",lease:(await lease).lease,paths:["Main.wsch"]});
  assert.equal(calls.at(-1).paths[0],"Main.wsch");assert.ok(!("path" in calls.at(-1)));
  reply({files:[{path:"Main.wsch",text:owner}]});assert.equal((await read).files[0].text,owner);
  const release=host.folderRelease({grant:"selected-A",lease:"snapshot-1"});reply(true);assert.equal(await release,true);
  // folderOpenChild: child grant does not disturb parent folderGitGrant and propagates structured error.code.
  const childFolder=host.folderOpenChild({grant:"selected-A",path:"Card/Card.waffle",projectId:"c1"});
  assert.equal(calls.at(-1).action,"folderOpenChild");assert.equal(calls.at(-1).grant,"selected-A");
  reply({grant:"child-1",manifest:"Card.waffle",name:"Card",draftScope:"scope1"});
  assert.equal((await childFolder).grant,"child-1");assert.equal(host.folderGitGrant,"selected-A");
  const closeChild=host.folderClose({grant:"child-1"});reply(true);assert.equal(await closeChild,true);
  assert.equal(host.folderGitGrant,"selected-A","closing a child grant leaves the parent folderGitGrant untouched");
  const badChild=host.folderOpenChild({grant:"selected-A",path:"../Outside/Outside.waffle",projectId:"out1"});
  reply({code:"no-access"},"The child project path is not allowed.");
  await assert.rejects(badChild,err=>err.code==="no-access" && /not allowed/.test(err.message));
  // folderOpenLocated: opaque read-only locator contract, preserving parent folderGitGrant and propagating error.code.
  const locatedFolder=host.folderOpenLocated({locator:"loc-uuid-1",projectId:"c1"});
  assert.equal(calls.at(-1).action,"folderOpenLocated");assert.equal(calls.at(-1).locator,"loc-uuid-1");assert.equal(calls.at(-1).projectId,"c1");
  reply({grant:"located-1",manifest:"Card.waffle",name:"Card",draftScope:"scope2",locator:"loc-uuid-1"});
  const gotLocated=await locatedFolder;
  assert.equal(gotLocated.grant,"located-1");assert.equal(gotLocated.locator,"loc-uuid-1");assert.equal(host.folderGitGrant,"selected-A");
  const childImportSrc=host.folderReadImportSource({grant:"located-1",lease:"lease-ro",bindingPath:".waffle/imports/abc/bindings-1.json",inputId:"input-000001"});
  assert.equal(calls.at(-1).action,"folderReadImportSource");assert.equal(calls.at(-1).grant,"located-1");assert.equal(calls.at(-1).lease,"lease-ro");
  reply({data:"SVNPLTEwMzAzLTIxOwo=",length:14,sha256:"0".repeat(64)});
  assert.equal((await childImportSrc).length,14);
  const closeLocated=host.folderClose({grant:"located-1"});reply(true);assert.equal(await closeLocated,true);
  assert.equal(host.folderGitGrant,"selected-A","closing a located read-only grant leaves the parent folderGitGrant untouched");
  const badLocated=host.folderOpenLocated({locator:"unknown-loc",projectId:"c1"});
  reply({code:"not-found"},"The located project folder is no longer available.");
  await assert.rejects(badLocated,err=>err.code==="not-found" && /no longer available/.test(err.message));
  const local=host.folderLocalState({grant:"selected-A",localState:{activeDocument:"owner"}});
  assert.equal(calls.at(-1).grant,"selected-A");reply({activeDocument:"owner"});assert.equal((await local).activeDocument,"owner");
  // A Git request pins the folder while git runs, and the host refuses a write meanwhile ("A project reader or
  // writer is busy"): Save right after History's log prefetch failed. A write in progress refuses a Git snapshot
  // in turn (and on Windows the two race for the folder). A write waits for the page's Git requests in flight,
  // and a Git request waits until every write is answered.
  const settle=()=>new Promise(resolve=>setImmediate(resolve)), receive=(id,result,error=null)=>window.__waffleReceive(id,result,error);
  const prefetch=host.gitQuery("projectLog",{limit:200}),prefetchId=calls.at(-1).id;
  const saving=host.folderCommit({grant:"selected-A",projectId:"project",manifest:"A.waffle",plan});
  const branch=host.gitQuery("refs");await settle();
  assert.equal(calls.at(-1).id,prefetchId,"a folder commit waits for a Git request in flight, and a new Git request for the commit");
  receive(prefetchId,{commits:[]});await settle();
  assert.equal(calls.at(-1).action,"folderCommit","the commit is sent once the Git request is answered");
  const savingId=calls.at(-1).id;
  receive(savingId,{saved:true});await settle();
  assert.equal(calls.at(-1).op,"refs","the waiting Git request is sent once the commit is answered");
  receive(calls.at(-1).id,{refs:[]});
  assert.deepEqual(await prefetch,{commits:[]});assert.equal((await saving).saved,true);assert.deepEqual(await branch,{refs:[]});
  const refused=host.folderCommit({grant:"selected-A",projectId:"project",manifest:"A.waffle",plan}),refusedId=calls.at(-1).id;
  assert.equal(calls.at(-1).action,"folderCommit","with no Git request in flight a write is sent at once");
  const afterRefusal=host.gitQuery("refs");await settle();
  assert.equal(calls.at(-1).id,refusedId,"a Git request is not sent while a commit is unanswered");
  receive(refusedId,null,"changed on disk");await assert.rejects(refused,/changed on disk/);await settle();
  assert.equal(calls.at(-1).op,"refs","a Git request is sent after a rejected commit");
  receive(calls.at(-1).id,{refs:[]});assert.deepEqual(await afterRefusal,{refs:[]});
  const first=host.folderCommit({grant:"selected-A",projectId:"project",manifest:"A.waffle",plan}),firstId=calls.at(-1).id;
  const between=host.gitQuery("refs");
  const second=host.folderLocalState({grant:"selected-A",localState:{activeDocument:"owner"}}),secondId=calls.at(-1).id;
  await settle();assert.equal(calls.at(-1).id,secondId,"a second write goes out while the Git request waits");
  receive(firstId,{saved:true});await settle();
  assert.equal(calls.at(-1).id,secondId,"a Git request between two writes waits for the second write too");
  receive(secondId,{activeDocument:"owner"});await settle();
  assert.equal(calls.at(-1).op,"refs","the Git request is sent once both writes are answered");
  receive(calls.at(-1).id,{refs:[]});
  assert.equal((await first).saved,true);assert.equal((await second).activeDocument,"owner");assert.deepEqual(await between,{refs:[]});
  const draft=host.folderRestoreDraftAsset({grant:"selected-A",ownerId:"owner",proof:"expired",data:"eA=="});
  assert.ok(!("path" in calls.at(-1)));reply(null,"The private draft proof expired.");await assert.rejects(draft,/proof expired/);
  const listed=host.refreshRecentFiles();assert.equal(calls.at(-1).action,"recentFiles");
  reply([{name:"A.waffle",path:"/design/A.waffle",openedAt:1}]);
  assert.equal((await listed)[0].path,"/design/A.waffle");
  const metadata=host.refreshRecentFiles({metadataOnly:true});assert.equal(calls.at(-1).metadataOnly,true);
  reply([{name:"B.waffle",path:"/design/B.waffle",openedAt:2}]);
  assert.equal((await metadata)[0].path,"/design/B.waffle");
  const reopened=host.openRecent({path:"/design/A.waffle"});
  assert.equal(calls.at(-1).action,"openRecent");assert.equal(calls.at(-1).path,"/design/A.waffle");assert.equal("readOnly" in calls.at(-1),false);
  reply([{name:"A.waffle",folderProject:{...descriptor,grant:"recent-A"}}]);
  const [again]=await reopened;const recentAdopt=host.folderAdopt({grant:again.folderProject.grant});
  assert.equal(calls.at(-1).action,"folderAdopt");assert.equal(calls.at(-1).grant,"recent-A");reply(true);
  await recentAdopt;assert.equal(host.folderGitGrant,"recent-A");
  const roRecent=host.openRecent({path:"/design/B.waffle"},{readOnly:true});
  assert.equal(calls.at(-1).action,"openRecent");assert.equal(calls.at(-1).path,"/design/B.waffle");assert.equal(calls.at(-1).activate,false);assert.equal(calls.at(-1).readOnly,true);
  reply([{name:"B.waffle",folderProject:{...descriptor,grant:"recent-B"}}]);
  await roRecent;
  // Library sources: picked files carry their path; readFile sends only absolute paths.
  await assert.rejects(host.readFile("../parts.atrlib"),/library file path/);
  await assert.rejects(host.readFile({path:"/x"}),/library file path/);
  const lib=host.pickFile([".atrlib",".json"]);reply([{name:"parts.atrlib",data:"e30=",path:"/libs/parts.atrlib"}]);
  assert.equal((await lib).path,"/libs/parts.atrlib");
  const reread=host.readFile("/libs/parts.atrlib");assert.equal(calls.at(-1).action,"readFile");assert.equal(calls.at(-1).path,"/libs/parts.atrlib");
  reply({name:"parts.atrlib",path:"/libs/parts.atrlib",text:'{"defs":[]}'});
  const reloaded=await reread;assert.equal(reloaded.path,"/libs/parts.atrlib");assert.equal(await reloaded.text(),'{"defs":[]}');
  // Library folders: a grant and relative paths; only the host names a folder.
  for(const [create,sent] of [[undefined,false],[true,true],["/x",false]]){
    const personal=host.personalLibraryFolder(create);const {id,...message}=calls.at(-1);
    assert.deepEqual(message,{action:"personalLibraryFolder",create:sent});reply(sent?{grant:"g",name:"My library",root:"/d"}:null);
    assert.equal((await personal)?.grant,sent?"g":undefined);
  }
  console.log("Passed native folder leases, private draft checks, recent files and library folder requests.");
  // Preferences › External tools: the tool id travels as toolId; the request id is always the bridge's
  // own number (a payload "id" once overwrote it, so Choose…, Use <path> and Forget never completed).
  const ids=new Set(calls.map(c=>c.id));
  const forgot=host.externalToolForget("kicad-cli");
  assert.equal(calls.at(-1).action,"externalToolForget");assert.equal(typeof calls.at(-1).id,"number");assert.ok(!ids.has(calls.at(-1).id));
  assert.equal(calls.at(-1).toolId,"kicad-cli");reply(true);assert.equal(await forgot,true);
  const chose=host.externalToolChoose({id:"kicad-cli",name:"KiCad CLI"});
  assert.equal(calls.at(-1).action,"externalToolChoose");assert.equal(typeof calls.at(-1).id,"number");
  assert.equal(calls.at(-1).toolId,"kicad-cli");assert.equal(calls.at(-1).name,"KiCad CLI");assert.ok(!("path" in calls.at(-1)));
  reply({path:"/usr/bin/kicad-cli"});assert.equal((await chose).path,"/usr/bin/kicad-cli");
  const used=host.externalToolChoose({id:"kicad-cli",name:"KiCad CLI",path:"/opt/kicad/bin/kicad-cli"});
  assert.equal(typeof calls.at(-1).id,"number");assert.equal(calls.at(-1).toolId,"kicad-cli");assert.equal(calls.at(-1).path,"/opt/kicad/bin/kicad-cli");
  reply(null);assert.equal(await used,null);
  // No payload can name the request id or action: every request's id is a fresh number, its action the method's.
  const numbered=calls.filter(c=>"id" in c);
  assert.ok(numbered.every(c=>typeof c.id==="number"),"request ids are numbers");
  // Local CLI agent bridge surface (Phase 2) — verified before numeric request-id invariant below
  assert.equal(host.agentAvailable,true);
  const aList=host.agentList();assert.equal(calls.at(-1).action,"agentList");reply({platform:"macos",executable:"/Waffle",tools:{}});assert.equal((await aList).platform,"macos");
  const aProbe=host.agentProbe([1,null,...Array.from({length:20},(_,i)=>"/bin/a"+i)]);assert.equal(calls.at(-1).paths.length,16);reply(["/bin/a0"]);assert.deepEqual(await aProbe,["/bin/a0"]);
  const aChoose=host.agentChoose({id:"claude-code",name:"Claude Code",path:"/opt/homebrew/bin/claude"});assert.equal(calls.at(-1).agentId,"claude-code");reply({path:"/opt/homebrew/bin/claude",sha256:"0".repeat(64)});assert.equal((await aChoose).path,"/opt/homebrew/bin/claude");
  const aPick=host.agentChoose({id:"codex",name:"Codex"});assert.equal("path" in calls.at(-1),false);reply(null);assert.equal(await aPick,null);
  const aForget=host.agentForget("claude-code");assert.equal(calls.at(-1).agentId,"claude-code");reply(true);assert.equal(await aForget,true);
  const aStart=host.agentStart({turnId:"t1",agentId:"claude-code",args:[]});assert.equal(calls.at(-1).action,"agentStart");reply({turnId:"t1",started:true});assert.equal((await aStart).started,true);
  const aSend=host.agentSend("t1","hi\n");assert.equal(calls.at(-1).action,"agentSend");assert.equal(calls.at(-1).text,"hi\n");reply(true);assert.equal(await aSend,true);
  host.agentMcpReply("t1:1",{jsonrpc:"2.0",id:1,result:{ok:true}});assert.equal(calls.at(-1).action,"agentMcpReply");assert.equal(calls.at(-1).requestId,"t1:1");
  host.agentCancel("t1");assert.equal(calls.at(-1).action,"agentCancel");assert.equal(calls.at(-1).turnId,"t1");
  const received=[];const off=host.onAgentEvent(ev=>received.push(ev));
  window.__waffleAgentEvent({type:"stdout",turnId:"t1",text:"hi\n"});
  off();
  window.__waffleAgentEvent({type:"exit",turnId:"t1",code:0});
  assert.deepEqual(received,[{type:"stdout",turnId:"t1",text:"hi\n"}]);
  assert.equal(new Set(numbered.map(c=>c.id)).size,numbered.length,"request ids are unique");
  const stray=host.writeSelection({id:"clip-7",action:"open",summary:"x",data:"{}"});
  assert.equal(calls.at(-1).action,"writeSelection");assert.equal(typeof calls.at(-1).id,"number");reply(true);assert.equal(await stray,true);
  console.log("Passed external tool requests (toolId) and request ids no payload can override.");
  console.log("Passed accepted native Git project binding, two-way binary transfer, stale responses, revision picking and file identity.");
}
require("../../tests/support/async-suite.cjs")(main);
