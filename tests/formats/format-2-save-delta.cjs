"use strict";

// Exercise the production canonical writer and save planner after opening all five regular owner kinds.
// Count encoded native rows independently of the planner's reported metrics.
const assert = require("node:assert/strict");
for (const name of ["model", "source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "folder-project-engine"])
  require(require("../support/app-source-paths.cjs").appFile(name + ".js"));

const F = WaffleFormat2, M = WaffleFormat2Model, E = WaffleFolderProjectEngine;
const utf8 = new TextEncoder(), decoder = new TextDecoder();
const fileBytes = file => F.serialize(file);
const asText = file => decoder.decode(fileBytes(file));
const published = (path, file) => {
  const bytes = fileBytes(file);
  return {path, bytes, sha256: F.sha256(bytes), length: bytes.length};
};
function splice(bytes, edits) {
  const portions = [];
  let offset = 0;
  for (const edit of edits) {
    portions.push(decoder.decode(bytes.subarray(offset, edit.offset)), edit.insert);
    offset = edit.offset + edit.remove;
  }
  portions.push(decoder.decode(bytes.subarray(offset)));
  return portions.join("");
}

function owner(kind, name, count) {
  const doc = {...Waffle.sheet(kind, name), id: "owner-" + kind};
  if (kind === "drawing") doc.drawing = {views:[{id:"drawing-view", at:[3.81,5.08]}]};
  if (kind === "panel") doc.panel = {cells:[{id:"panel-cell", x:3.81, y:5.08}]};
  doc.items = Array.from({length:count}, (_, i) => kind === "pcb"
    ? {kind:"part", id:"part-" + i, ref:"R" + i, def:"definition", x:i / 10, y:3.81}
    : {kind:"label", id:kind + "-label-" + i, x:i / 10, y:3.81, text:"Étude"});
  return doc;
}

// A save of the settings (every refill of a pour is one), and one of a poured region alone, read the settings and the
// region from the saved file, not the board's objects.
async function objectsUnread() {
  const board = owner("pcb","Settings board",64), basis = "a".repeat(64);
  for (const item of board.items) item.id = "-" + item.id; // before the settings' row in the file
  board.items.push({kind:"polygon",id:"pour",layer:"Top",net:"GND",points:[[0,0],[9,0],[9,9]],copperBasis:basis});
  const design = Waffle.project("Objects unread");
  design.documents = [board];
  const {manifest,manifestPath,files} = M.fromEditor(design), {path,file} = files.find(row => row.file.header.kind === "pcb"), engine = E.create();
  const root = await engine.run({op:"manifest",record:published(manifestPath,manifest)});
  const {owner:open} = await engine.run({op:"owner",record:published(path,file),ref:root.members.find(row => row.id === board.id)});
  const objects = new Set([...file.records()].filter(row => row.kind === "part").map(row => row.id));
  assert.equal(objects.size,64);
  const settings = {...open,memo:"A new memo"}, pour = open.items.find(item => item.id === "pour");
  delete settings.items;
  assert.equal(pour.copperBasis,basis);
  for (const [change,wanted] of [[{put:[],settings,copperBases:[]},/A new memo/], [{put:[{...pour,net:"VCC"}]},/VCC/]]) {
    const parse = JSON.parse, read = [];
    JSON.parse = (text,...args) => { const value = parse(text,...args); if (objects.has(value?.id)) read.push(value.id); return value; };
    let planned;
    try {
      planned = await engine.run({op:"plan",changes:[{id:open.id,kind:"pcb",remove:[],...change}],attachments:[]});
    } finally { JSON.parse = parse; }
    assert.equal(planned.plan.length,1);
    assert.match(planned.plan[0].splice.edits.map(edit => edit.insert).join(""),wanted);
    assert.deepEqual(read,[],"a save leaves the objects it does not change unread");
  }
}

// The STEP models a board gets with its settings (a pasted part, a body raised in 3D) are written with them, on the
// desktop and by MCP, whether the file was text or packed. The same model again, in a later save, is the same file.
async function boardModels() {
  for (const name of ["revisions","proposal","sexpr","zip","shared/encoding-crypto/vendor/zipjs-deflate","format-2-models"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
  require("../../mcp/folder-save.js");
  const board = owner("pcb","Board",1), design = Waffle.project("Models");
  design.documents = [board];
  const {manifest,manifestPath,files} = M.fromEditor(design), {path,file} = files.find(row => row.file.header.kind === "pcb"), engine = E.create();
  await engine.run({op:"manifest",record:published(manifestPath,manifest)});
  const model = M.manifest(manifest), {owner:open} = await engine.run({op:"owner",record:published(path,file),ref:model.members.find(row => row.id === board.id)});
  const text = "ISO-10303-21;\nbody\nEND-ISO-10303-21;", latin = Uint8Array.from("ISO-10303-21;\nK\u00f6rper\nEND-ISO-10303-21;", c => c.charCodeAt(0));
  const bodyModels = [{id:"text",file:"text.step",stepText:text},{id:"packed",file:"packed.step",zlib:WaffleImportFormats.stepZlib(latin)}];
  const {items,...settings} = {...open,bodyModels}, wanted = [utf8.encode(text),latin].map(F.sha256);
  const saved = {root:manifest,manifest:model,version:"2.1",files:new Map([[path,file]])}, project = doc => ({...model.project,documents:[doc],library:[]});
  const before = project(M.document(file)), after = project({...M.document(file),bodyModels});
  const writes = [WaffleMCPFolderSave.plan(saved,before,after,manifestPath,WaffleProposal.diff(before,after)),
    (await engine.run({op:"plan",changes:[{id:open.id,kind:"pcb",put:[],remove:[],settings}],attachments:[]})).plan];
  for (const plan of writes) {
    assert.deepEqual(plan.map(row => row.path),[...plan.slice(0,2).map(row => row.path),path],"the models before the board that names them");
    for (const bytes of [utf8.encode(text),latin]) {
      const sha256 = F.sha256(bytes), row = plan.find(row => row.path === "models/" + sha256 + ".step.gz");
      assert.deepEqual([...WaffleFormat2Models.decode(E.bytesOf(row),{sha256,byteLength:bytes.length})],[...bytes]);
    }
  }
  const inserted = writes.map(plan => plan.at(-1)).map(row => (row.splice?.edits ?? row.edits).map(edit => edit.insert).join(""));
  for (const row of inserted) for (const sha of wanted) assert.ok(row.includes(sha),"the board names " + sha);
  assert.equal(await engine.run({op:"matchesSaved",change:{id:open.id,kind:"pcb",put:[],remove:[],settings}}),false);
}

async function sharedDocumentSettings() {
  for (const name of ["revisions","proposal","collab-crdt","widget-fallback","widget-catalogue","sheet-widgets","table-data","table-format"])
    require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
  require("../../mcp/folder-save.js");
  const T = WaffleTableData, P = WaffleProposal, S = WaffleMCPFolderSave;
  const design = Waffle.project("Shared settings");
  const sheet = owner("schematic","Shared sheet",1), sibling = owner("pcb","Untouched board",0);
  const table = T.upgrade(WaffleSheetWidgets.make("table",[1,2])), state = table.widget.state;
  const {id:row} = state.rows[0], {id:column} = state.columns[0];
  table.widget.state = T.change(state,row,column,{content:{kind:"literal",text:"Before cell"}});
  sheet.sheet = {size:"A4",titleBlock:"ansi"};
  sheet.items.push(table);
  design.documents = [sheet,sibling];
  const {manifest,manifestPath,files}=M.fromEditor(design);
  const {path,file}=files.find(entry=>entry.file.header.id===sheet.id);
  const manifestModel=M.manifest(manifest), ref=manifestModel.members.find(row=>row.id===sheet.id);
  const settings=[...file.records()].find(row=>row.kind==="documentSettings");
  const rawSettings='{"kind":"documentSettings","id":'+JSON.stringify(settings.id)+
    ',"value":{"memo":"Before metadata","x-settings":[3.40e-6]}}\n';
  const opaque='{"kind":"futureOwnerRecord","id":"zz-future-owner","unrecognized":[1.2300e-4,"\\u0061"]}\n';
  const raw=asText(file).replace(file.rawRecord(settings.id),rawSettings)
    .replace('"sheet":{"size":"A4","titleBlock":"ansi"}',
      '"sheet":{"infinite":false,"size":"A4","titleBlock":"ansi","x-print":[1.20e-4]}')+opaque;
  const physical=(path,text)=>{const bytes=utf8.encode(text);return {path,bytes,sha256:F.sha256(bytes)};};
  const board=files.find(entry=>entry.file.header.id===sibling.id);

  for (const useCRLF of [false,true]) {
    const eol=useCRLF?"\r\n":"\n", original=raw.replaceAll("\n",eol), originalEntry=physical(path,original);
    const parsed=M.parse(originalEntry.bytes), engine=E.create(), savedFiles=new Map(files.map(entry=>[entry.path,entry.file]));
    savedFiles.set(path,parsed);
    const saved={root:manifest,manifest:manifestModel,version:"2.1",files:savedFiles};
    await engine.run({op:"manifest",record:published(manifestPath,manifest)});
    const {owner:desktop}=await engine.run({op:"owner",record:originalEntry,ref});
    const project=doc=>({...manifestModel.project,documents:[doc,M.document(board.file)],library:[]});
    const edit=(before,after,stored,put=[])=>{
      const {items,...settings}=after; void items;
      const headlessBefore=project({...before,headlessDefault:false}), headlessAfter=project({...after,headlessDefault:false});
      const cli=()=>S.plan(saved,headlessBefore,headlessAfter,manifestPath,P.diff(headlessBefore,headlessAfter));
      const plan=()=>engine.run({op:"plan",changes:[{id:after.id,kind:after.kind,put,remove:[],settings}],attachments:[]});
      return {cli,plan,stored};
    };
    async function compare(request,wanted) {
      const {cli,plan,stored}=request;
      const fromMCP=cli(), fromDesktop=await plan();
      assert.deepEqual(fromMCP.map(entry=>entry.path),[path]);
      assert.deepEqual(fromDesktop.plan.map(entry=>entry.path),[path]);
      const [mcp]=fromMCP, [editor]=fromDesktop.plan;
      if(useCRLF){
        assert.equal(mcp.text,wanted,"MCP uses the physical rewrite fallback");
        const bytes=Uint8Array.from(atob(editor.data),char=>char.charCodeAt(0));
        assert.equal(decoder.decode(bytes),wanted,"desktop fallback preserves CRLF");
      } else {
        assert.equal(splice(stored.bytes,mcp.edits),wanted);
        assert.deepEqual(editor.splice,{base:stored.sha256,edits:mcp.edits});
      }
      const committed=physical(path,wanted);
      await engine.run({op:"accepted",token:fromDesktop.token,hashes:{[path]:committed.sha256}});
      const reopened=M.parse(committed.bytes);
      savedFiles.set(path,reopened);
      assert.equal(reopened.rawRecord("zz-future-owner"),opaque.replaceAll("\n",eol));
      assert.equal(reopened.get(settings.id).value.grid,undefined,"projection defaults remain implicit");
      assert.equal(reopened.get(settings.id).value.headlessDefault,undefined);
      return {record:committed,doc:M.document(reopened)};
    }
    const paper={...desktop,sheet:{...desktop.sheet,size:"A3"}};
    const paperText=original.replace('"size":"A4"','"size":"A3"');
    const updated=await compare(edit(desktop,paper,originalEntry),paperText);
    const moved=structuredClone(updated.doc), item=moved.items.find(item=>item.id===table.id);
    item.widget.state=T.change(item.widget.state,row,column,{content:{kind:"literal",text:"After cell"}});
    moved.memo="After metadata";
    const mixed=await compare(edit(updated.doc,moved,updated.record,[JSON.stringify(item)]),
      paperText.replace('"Before cell"','"After cell"').replace('"Before metadata"','"After metadata"'));
    assert.equal(mixed.doc.sheet.size,"A3");
    const rollback=await compare(edit(mixed.doc,desktop,mixed.record,[table]),original);
    const corrupt={...rollback.doc,sheet:{...rollback.doc.sheet,"x-print":[2]}};
    const malformed=edit(rollback.doc,corrupt,rollback.record);
    assert.throws(malformed.cli,/extension value requires/);
    await assert.rejects(malformed.plan(),/extension value requires/);
    assert.equal(savedFiles.get(path).header.sheet.size,"A4","a refused edit keeps the owned bytes");
    // Issue 577: a folder save keeps a frozen revision. The MCP planner writes the chunk pack before the manifest, whose
    // boardRevision.<id> setting names the revision and its pack; a revision whose chunks the session never read is
    // refused, and so is a changed project identity (folder-save.js unsaved). Every writer keeps the history rule.
    if (!useCRLF) {
      // (Without the fixture's foreign extension numbers, which only a delta save keeps: a snapshot is a full write.)
      const R = WaffleRevisions, before=JSON.parse(JSON.stringify(project(rollback.doc),(k,v)=>k.startsWith("x-")?undefined:v));
      for (const [after,wanted] of [[{...before,id:"another-project"},/id, format/],[{...before,formatVersion:"9.9"},/id, format/]]) {
        const ops=P.diff(before,after), message=S.unsaved(ops);
        assert.match(message,wanted);
        assert.throws(()=>S.plan(saved,before,after,manifestPath,ops),error=>error.code==="read-only-revision" && error.message===message);
      }
      const released=JSON.parse(JSON.stringify(before));
      R.freeze(released,{letter:"D",date:"2026-12-19",time:1});
      const ops=P.diff(before,released);
      assert.equal(S.unsaved(ops),null);
      const plan=S.plan({...saved,packIndex:[]},before,released,manifestPath,ops);
      assert.equal(plan.length,2);
      assert.match(plan[0].path,/^assets\/[0-9a-f]{64}$/,"the pack comes first");
      assert.equal(plan[1].path,manifestPath,"the manifest that lists it last");
      const pack=Buffer.from(plan[0].data,"base64"), text=splice(F.serialize(manifest),plan[1].edits);
      const read=M.manifest(M.parse(utf8.encode(text)));
      assert.deepEqual(read.project.revisions,released.revisions);
      assert.deepEqual(Object.keys(M.revisionPackChunks(pack,read.revisionPacks[0])).sort(),Object.keys(released.revisionStore).sort());
      assert.deepEqual(read.revisionPacksOf,{[released.revisions[0].id]:read.revisionPacks});
      // A session that holds a revision whose chunks it never read cannot save it.
      const unread={...released}; delete unread.revisionStore;
      assert.throws(()=>S.plan(saved,before,unread,manifestPath,P.diff(before,unread)),/has no saved frozen copy/);
      // Saved, Rev D is never deleted or rewritten by a later save, and a root no pack holds is never written.
      const nextRoot=M.parse(utf8.encode(text)), next={...saved,root:nextRoot,manifest:M.manifest(nextRoot)};
      for (const edit of [q=>{q.revisions=[];},q=>{q.revisions[0].letter="Q";},q=>{q.revisions[0].notes="rewritten";}]) {
        const after=JSON.parse(JSON.stringify(released)); edit(after);
        assert.throws(()=>S.plan(next,released,after,manifestPath,P.diff(released,after)),/never deleted|frozen: only its status/);
      }
      {
        const after=JSON.parse(JSON.stringify(released)); delete after.revisionStore; after.revisions.push({...after.revisions[0],id:"forged",letter:"F",root:"f".repeat(32)});
        assert.throws(()=>S.plan(next,released,after,manifestPath,P.diff(released,after)),/has no saved frozen copy/);
      }
      const draft={...before,revision:{letter:"E",status:"draft",date:"2026-12-19"}}, draftOps=P.diff(before,draft);
      assert.equal(S.unsaved(draftOps),null);
      assert.deepEqual(S.plan(saved,before,draft,manifestPath,draftOps).map(entry=>entry.path),[manifestPath]);
    }
  }
  console.log("desktop and MCP share sheet/header/metadata and table writes, with exact LF/CRLF recovery");
}

require("../support/async-suite.cjs")(async () => {
  const definition = {id:"definition", name:"Library",
    footprint:{name:"Fixture", pads:[{id:"pad-a", number:"1", x:1.2, y:0, w:1, h:1, shape:"rect"},
      {id:"pad-b", number:"2", x:2.4, y:0, w:1, h:1, shape:"rect"}]}};
  const design = Waffle.project("Deltas", [definition]);
  const counts = [512, 2048, 12, 12];
  design.documents = ["schematic", "pcb", "drawing", "panel"].map((kind, i) => owner(kind, kind[0].toUpperCase() + kind.slice(1), counts[i]));
  const {manifest, files} = M.fromEditor(design);
  const engine = E.create();
  const root = await engine.run({op:"manifest", record:published("Deltas.waffle", manifest)});
  const baseline = new Map();
  for (const ref of root.members) {
    const file = files.find(row => row.path === ref.path).file;
    const physical = published(ref.path, file);
    const projected = await engine.run({op:"owner", record:physical, ref});
    baseline.set(ref.kind, {projected, physical, file});
  }
  for (const [kind, {projected, physical, file}] of baseline) {
    const existingLines = new Set(Array.from(F.lines(file), text => text.trimEnd()));
    const moved = Waffle.clone(projected.owner), change = {id:moved.id, kind, put:[], remove:[]};
    const oldPhysicalText = decoder.decode(physical.bytes);
    let full;
    if (kind === "library") {
      moved.footprint.pads[1].x += 0.127;
      change.owner = moved;
      full = asText(M.createLibrary(moved, {previous:file, allocate:id => id}));
    } else {
      const middle = Math.floor(moved.items.length / 2);
      moved.items[middle].x += 0.127;
      change.put.push(JSON.stringify(moved.items[middle]));
      // Full recomputation must use the persisted IDs, including generated settings
      // and nested drawing/panel records, rather than creating a second owner.
      const settings = [...file.records()].find(row => row.kind === "documentSettings");
      const nestedIds = [...file.records()].filter(row => ["drawingView","panelCell"].includes(row.kind)).map(row => row.id);
      nestedIds.push(settings.id);
      full = asText(M.createDocument(moved, {allocate:() => nestedIds.shift()}));
    }
    const writtenLines = new Set(full.split("\n").filter(text => !existingLines.has(text)));
    const parse = JSON.parse, decoded = [], encoded = [];
    let planned;
    JSON.parse = (text, ...args) => {
      const value = parse(text, ...args);
      if (typeof text === "string" && existingLines.has(text)) decoded.push(value.id);
      if (writtenLines.has(text)) encoded.push(value.id);
      return value;
    };
    try {
      planned = await engine.run({op:"plan", changes:[change], attachments:[]});
    } finally {
      JSON.parse = parse;
    }
    assert.equal(planned.plan.length, 1, kind + " writes only its owner");
    const [entry] = planned.plan;
    assert.equal(entry.path, physical.path);
    assert.equal(entry.splice.base, physical.sha256);
    assert.equal(entry.splice.edits.length, 1);
    assert.equal(planned.metrics.rowsEncoded, 1);
    assert.equal(planned.metrics.unrelatedVisits, 0);
    // The open let go of the parsed records: a save reads the row it changes from its text, and no other row of a
    // document. A library is one definition, compared whole, so its rows are read and nothing is asserted of them.
    if (kind !== "library") assert.deepEqual(decoded, [change.put.map(row => parse(row).id)[0]], kind + " reads only the edited row, once");
    assert.equal(encoded.length, 1, kind + " constructs one canonical native row");
    assert.ok(splice(physical.bytes, entry.splice.edits) === full, kind + " matches full recalculation byte for byte");
    const priorLines = oldPhysicalText.trimEnd().split("\n"), nextLines = full.trimEnd().split("\n");
    assert.equal(priorLines.length, nextLines.length);
    assert.equal(priorLines.filter((line, i) => line !== nextLines[i]).length, 1);
    await engine.run({op:"accepted", token:planned.token, hashes:{[entry.path]:F.sha256(utf8.encode(full))}});
    console.log(kind + ": 1 encoded row, " + decoded.length + " decoded, " + planned.metrics.transferBytes + " bytes of splice text for " + file.byteLength + " authored bytes");
  }
  await objectsUnread();
  await boardModels();
  await sharedDocumentSettings();
});
