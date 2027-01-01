"use strict";
// Run the registered foreign writers and re-import their actual output. Simulated host
// methods expose just the receipt contract exercised independently by the native host tests.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
for (const m of ['model','i18n','i18n-core','translator-table','translator-registry','import-export','import-link','translator-provenance','design-reader']) require(require("../support/app-source-paths.cjs").appFile(m+'.js'));
let workers = 0;
const cleanup = require('../support/import-worker.cjs')({client:true,configureWorker:()=>workers++});
const E = WaffleImportExport, C = WaffleTranslatorClient;
const root = path.join(__dirname,'../fixtures/import'), bytes = name => new Uint8Array(fs.readFileSync(path.join(root,name)));
const file = {name:'demo.kicad_pcb',bytes:bytes('demo.kicad_pcb')};
async function test() {
  const original = await C.import([file]), p = original.model, board = p.documents[0];
  const placeholder = WaffleImportLink.placeholder('schematic','Schematic'); p.documents.push(placeholder);
  const wire = board.items.find(i => i.kind === 'track'); assert.ok(wire);
  let revision=0, open=true, target=null, cancel=false, duringReview, duringWrite;
  const session = {sourceKey:'verified-demo',name:'Demo',sourceFile:file,sourceFiles:[file],translator:original.report.translator,
    entry:original,current:()=>open,revision:()=>revision};
  p.bomViews = [{id:'bench',name:'Bench purchasing'}];
  const reviewed = [], writes = [], remembers=[];
  globalThis.WaffleImportSaveView = {async report(o) { reviewed.push(o); duringReview?.(); return {proceed:!cancel,remember:true}; }};
  globalThis.WaffleHost = {platform:'test', recalledImportExport:async()=>target,
    async writeImportExport(request){
      assert.strictEqual(request.file,file); assert.strictEqual(request.sources[0],file);
      if (request.destination) assert.equal(request.destination,target.destination);
      writes.push(request); duringWrite?.(); return {destination:'separate-grant',name:request.name};
    },rememberImportExport:async o=>{remembers.push(o);target={destination:o.destination,name:'Demo export'};return true;},
    forgetImportExport:async()=>{target=null;return true;}};
  assert.deepEqual(await E.exportImported({session,project:p}),{status:'unconfigured'});
  const explicit=()=>E.exportImported({session,project:p,choice:'export'});
  cancel=true; assert.equal((await explicit()).status,'cancelled'); assert.equal(writes.length,0);assert.equal(remembers.length,0);
  cancel=false; duringReview=()=>revision++;
  assert.equal((await explicit()).status,'stale'); assert.equal(writes.length,0); duringReview=null;
  const first=await explicit(); assert.equal(first.status,'exported'); assert.equal(first.remembered,true);
  assert.equal(first.revision,revision); assert.equal(writes.length,1);assert.equal(remembers.length,1);
  const before=reviewed.at(-1);
  assert.ok(before.kept.some(row=>row.label==='Track' && row.count>0));
  assert.equal(before.lost.find(row=>row.label==='BOM view').count,1);
  assert.ok(!before.lost.some(row=>row.label==='Output job'));
  assert.ok(!before.kept.some(row=>row.label==='Schematic document'));
  assert.ok(!before.kept.some(row=>row.label.startsWith('KiCad ')));
  assert.ok(!writes[0].files && writes[0].name.endsWith('.kicad_pcb') && writes[0].bytes instanceof Uint8Array);
  const primary = write => write.files ? write.files.find(f=>f.name.endsWith('.kicad_pcb')) : {name:write.name,bytes:write.bytes};
  const savedTrack = async row => (await C.import([{name:row.name,bytes:row.bytes}])).model.documents[0].items.find(i=>i.kind==='track');
  const firstTrack=await savedTrack(primary(writes[0])); assert.equal(firstTrack.width,wire.width);
  wire.width = .729; revision++;
  const previouslyReviewed=reviewed.length, second=await E.exportImported({session,project:p});
  assert.equal(second.status,'exported');assert.equal(writes.length,2);assert.equal(reviewed.length,previouslyReviewed);
  assert.equal(writes[1].destination,'separate-grant');assert.equal((await savedTrack(primary(writes[1]))).width,.729);
  assert.equal(remembers.length,1); assert.equal(new TextDecoder().decode(file.bytes),fs.readFileSync(path.join(root,file.name),'utf8'));
  // Multi-file KiCad projects keep ZIP output with .kicad_pro.
  const multiSession={...session,sourceKey:'verified-multi',sourceFiles:[file,{name:'demo.kicad_pro',bytes:new TextEncoder().encode('{}')}]};
  const multiWrite=await E.exportImported({session:multiSession,project:p,choice:'export'});
  assert.equal(multiWrite.status,'exported');
  assert.ok(writes.at(-1).files.some(f=>f.name.endsWith('.kicad_pro')));
  writes.pop(); target={destination:'separate-grant',name:'Demo export'};
  duringWrite=()=>revision++;
  const third=await E.exportImported({session,project:p});assert.equal(third.revision,revision-1);duringWrite=null;
  const duplicate=await Promise.all([E.exportImported({session,project:p}),E.exportImported({session,project:p})]);
  assert.deepEqual(duplicate[0],duplicate[1]);assert.equal(writes.length,4);
  const committed=WaffleHost.writeImportExport;
  WaffleHost.writeImportExport=async request=>({...await committed(request),preferenceError:'Preference store unavailable'});
  const partial=await E.exportImported({session,project:p});
  assert.equal(partial.status,'exported');assert.equal(partial.remembered,false);assert.match(partial.preferenceError,/Preference store unavailable/);
  WaffleHost.writeImportExport=committed;
  const altered={...session,translator:'altium'};assert.equal((await E.exportImported({session:altered,project:p,choice:'export'})).status,'unavailable');
  open=false;assert.equal((await E.exportImported({session,project:p,choice:'export'})).status,'stale');open=true;
  placeholder.name='User sheet';assert.equal(E.snapshot(p).documents.length,2);
  await E.forget(session);assert.equal(await E.recall(session),null);

  // Altium uses its live ASCII project writer. The real wire is retained while the
  // actual output-only connector direction and project BOM view are counted separately.
  const a=Waffle.project('Lab'), sheet=a.documents[0];a.documents=[sheet];
  sheet.items.push({id:'edge',kind:'offsheet',text:'LINK',x:2,y:3,angle:0,io:'input'},
    {id:'w',kind:'wire',points:[[0,3],[2,3]]},{id:'frame',kind:'textframe',role:'frame',text:'Inputs',x:0,y:0,w:10,h:8});
  a.bomViews=[{id:'v',name:'Inspection'}];
  const plan=await E.prepare({format:'altium',project:a,translate:C.export});
  assert.ok(plan.formatLabel.includes('ASCII'));assert.ok(plan.files.some(f=>f.name.endsWith('.PrjPcb')));
  assert.ok(plan.summary.lost.find(r=>r.label==='Off-sheet connector direction'&&r.count===1));
  assert.ok(plan.summary.converted.find(r=>r.label==='Named frame'&&r.count===1));
  assert.ok(plan.summary.kept.find(r=>r.label==='Wire'&&r.count===1));
  const sheetFile=plan.files.find(f=>f.name.endsWith('.SchDoc'));
  assert.ok(new TextDecoder().decode(sheetFile.bytes).includes('LINK'));
  const placed=board.items.find(item=>item.kind==='part');
  const definition=p.library.find(def=>def.id===placed.def);
  // Altium sets no limit to mechanical layers, but its layer ID counts them up to 32767: a drawing on one of those comes
  // back on its layer, and one on a layer past them is counted as lost.
  const drawnOn=async layer=>{
    const footprint={...definition.footprint,shapes:[{kind:'path',layer,points:[[0,0],[1,0]],width:.1}]};
    const project=Waffle.project('Footprint artwork');
    project.documents=project.documents.filter(d=>d.kind==='pcb');
    project.documents[0].items=[placed];
    project.library=[{...definition,footprint}];
    const {summary,files}=await E.prepare({format:'altium',project}), file=files.find(f=>f.name.endsWith('.PcbDoc'));
    const again=await C.import([{name:file.name,bytes:file.bytes}]);
    return {...summary,layers:again.model.library.flatMap(def=>def.footprint.shapes).map(s=>s.layer)};
  };
  for(const n of [17,33]){
    const drawn=await drawnOn('Mechanical '+n);
    assert.deepEqual(drawn.lost,[]);assert.deepEqual([...drawn.layers],['MECHANICAL'+n]);
  }
  const altiumArtwork=await drawnOn('Mechanical 32768');
  assert.equal(altiumArtwork.layers.length,0);
  assert.deepEqual(altiumArtwork.lost,[{label:'Footprint graphic',count:1,
    detail:'Graphics on layers Altium has no equivalent for (Mechanical 32768) omitted.'}]);
  assert.ok(altiumArtwork.kept.some(row=>row.label==='Component' && row.count===1));

  // The ordinary worker's source-format action also handles EAGLE pairs. Its verified
  // originals can contribute otherwise uneditable records while live edits take precedence.
  const pair=await C.import(['demo-eagle.sch','demo-eagle.brd'].map(name=>({name,bytes:bytes(name)})));
  const eb=pair.model.documents.find(d=>d.kind==='pcb'), tr=eb.items.find(i=>i.kind==='track');
  tr.width=.682;
  const eagle=await E.prepare({format:pair.report.translator,project:pair.model,provenance:pair.provenance,translate:C.export});
  assert.equal(eagle.files.length,2);
  assert.ok(eagle.files.some(f=>f.name.endsWith('.sch')) && eagle.files.some(f=>f.name.endsWith('.brd')));
  const again=await C.import(eagle.files.map(f=>({name:f.name,bytes:new TextEncoder().encode(f.text)})));
  assert.ok(again.model.documents.find(d=>d.kind==='pcb').items.some(i=>i.kind==='track' && i.width===.682));

  const rawFile = name=>({name,bytes:bytes(name)}), outputBytes = row=>({name:row.name,bytes:row.bytes || new TextEncoder().encode(row.text)});
  const std=['demo-easyeda-pcb.json','demo-easyeda-sch.json'].map(rawFile), pro=rawFile('demo-easyeda.epro');
  for (const [edition,inputs] of [['standard',std],['pro',[pro]]]) {
    const source=await C.import(inputs), board=source.model.documents.find(d=>d.kind==='pcb');
    board.items.find(i=>i.kind==='track').width=.6813;
    const saved=await E.prepare({format:source.report.translator,project:source.model,provenance:source.provenance});
    assert.equal(saved.formatLabel,edition==='pro'?'EasyEDA Pro':'EasyEDA Standard');
    assert.equal(saved.details.edition,edition);assert.equal(saved.files.length,edition==='pro'?1:2);
    assert.ok(saved.files.every(f=>f.name.endsWith(edition==='pro'?'.epro':'.json')));
    assert.ok(!Object.values(saved.summary).flat().some(r=>/flex|stiffener|bendCrossing/i.test(r.label)));
    const reopened=await C.import(saved.files.map(outputBytes));
    assert.ok(reopened.model.documents.find(d=>d.kind==='pcb').items.some(i=>i.kind==='track' && Math.abs(i.width-.6813)<.0002));
    if (edition==='standard') {
      const flex=source.model.rules.list.find(r=>r.type==='flexVias');
      assert.ok(WaffleUUID.isV7(flex.id));
      assert.equal(flex.origin.kind,'default');assert.equal(flex.origin.key,'flexVias-1');
      flex.name='Checked fabrication rule';
      const changed=await E.prepare({format:source.report.translator,project:source.model,provenance:source.provenance});
      assert.equal(changed.summary.lost.filter(r=>/flex/i.test(r.label)).length,1);
    }
  }
  const files=[std[0],pro], mixed=await C.import(files), originalHost=WaffleHost;
  globalThis.WaffleHost={platform:'test',writeImportExport:async input=>({destination:'chosen-target',name:input.name})};
  for (const [primary,edition,converted] of [[std[0],'Standard',2],[pro,'Pro',1]]) {
    const session={sourceKey:'mixed',sourceFile:primary,sourceFiles:files,entry:mixed,translator:mixed.report.translator};
    assert.equal((await E.exportImported({session,project:mixed.model,choice:'export'})).status,'exported');
    assert.equal(reviewed.at(-1).formatLabel,'EasyEDA '+edition);
    assert.equal(reviewed.at(-1).converted.find(r=>r.label==='EasyEDA document edition').count,converted);
  }
  // An imported binary board goes back as a copy of its original. What the copy lacks is in the review, by part and pad.
  const source={name:'PiDP11IOExpander.PcbDoc',bytes:new Uint8Array(fs.readFileSync(path.join(root,'../altium/pidp11-io-expander/PiDP11IOExpander.PcbDoc')))};
  const native=await C.import([source]), connector=native.model.documents[0].items.find(i=>i.ref==='J4');
  const nativeSession={sourceKey:'binary',sourceFile:source,sourceFiles:[source],entry:native,translator:native.report.translator};
  const lostPads=async()=>{
    assert.equal((await E.exportImported({session:nativeSession,project:native.model,choice:'export'})).status,'exported');
    return reviewed.at(-1).lost.filter(row=>row.label==='Pad shape');
  };
  assert.deepEqual(await lostPads(),[]);
  native.model.library.find(def=>def.id===connector.def).footprint.pads[0].w=3;
  const [lostPad,...others]=await lostPads();
  assert.equal(lostPad.count,1);assert.match(lostPad.detail,/^Component J4 .* pad 1: its own size or shape is not in the copy/);
  assert.deepEqual(others,[]);

  // First-time save-back of an unlinked binary Altium import calls bindSource(), which bumps
  // host.revision() synchronously. The save-back must refresh its revision for that bindSource
  // transition alone, while still aborting as stale if any edit or project switch happens asynchronously.
  {
    const {appFile} = require('../support/app-source-paths.cjs');
    for (const m of ['sha256', 'source-file', 'uuid-v7', 'project-session', 'translator-provenance', 'source-copy', 'import-reports']) require(appFile(m + '.js'));
    const prevLazy = globalThis.WaffleLazy;
    const unlinked = await C.import([source]);
    const docId = unlinked.model.documents[0].id;
    for (const row of unlinked.provenance.fields || []) {
      if (row.type === 'document' && row.id === docId) delete row.values.sourceSha256;
      if (row.type === 'item') { delete row.values.sourceRecord; delete row.values.schSource; }
    }
    let rev = 10, sessOpen = true, fileSess = {}, editCount = 0;
    const fakeHost = {
      project: () => unlinked.model, doc: () => unlinked.model.documents[0], currentId: () => docId,
      revision: () => rev, fileSession: () => fileSess,
      edit(fn) { editCount++; fn(); rev++; return true; },
      on() {}, registerAction() {}, info() {}
    };
    WaffleImportReports.attach(fakeHost);
    const rememberUnlinked = () => {
      fileSess = {};
      return WaffleImportReports.remember(fileSess, {report: unlinked.report, provenance: structuredClone(unlinked.provenance), files: [source]}, [docId], [source.name]);
    };
    try {
      // 1. Happy path: bindSource bumps rev (10 -> 11), save-back succeeds with revision 11.
      rememberUnlinked();
      globalThis.WaffleLazy = {need: async () => [WaffleTranslatorProvenance, WaffleSourceCopy]};
      const bindSession = {sourceKey: 'binary-bind', sourceFile: source, sourceFiles: [source], entry: unlinked,
        translator: unlinked.report.translator, current: () => sessOpen, revision: () => rev};
      const firstBind = await E.exportImported({session: bindSession, project: unlinked.model, getProject: () => unlinked.model, choice: 'export'});
      assert.equal(firstBind.status, 'exported', 'first-time unlinked binary Altium save-back succeeds instead of aborting as stale');
      assert.equal(firstBind.binaryCopy, true);
      assert.equal(firstBind.revision, rev);
      assert.equal(editCount, 1);

      // 2. Concurrent external edit DURING bindSource's async lazy load must still abort as stale.
      rememberUnlinked();
      let lazyBumped = false;
      globalThis.WaffleLazy = {need: async () => { if (!lazyBumped) { lazyBumped = true; rev++; } return [WaffleTranslatorProvenance, WaffleSourceCopy]; }};
      const editsBefore = editCount;
      const staleDuringBind = await E.exportImported({session: bindSession, project: unlinked.model, getProject: () => unlinked.model, choice: 'export'});
      assert.equal(staleDuringBind.status, 'stale', 'external edit during bindSource aborts as stale');
      assert.equal(editCount, editsBefore, 'stale bindSource did not apply binding edit');

      // 3. Concurrent external edit AFTER bindSource (during review dialog) must still abort as stale.
      rememberUnlinked();
      globalThis.WaffleLazy = {need: async () => [WaffleTranslatorProvenance, WaffleSourceCopy]};
      duringReview = () => { rev++; };
      const staleAfterBind = await E.exportImported({session: bindSession, project: unlinked.model, getProject: () => unlinked.model, choice: 'export'});
      duringReview = null;
      assert.equal(staleAfterBind.status, 'stale', 'external edit after bindSource aborts as stale');

      // 4. Project switch after bindSource must still abort as stale.
      rememberUnlinked();
      duringReview = () => { sessOpen = false; };
      const switchedAfterBind = await E.exportImported({session: bindSession, project: unlinked.model, getProject: () => unlinked.model, choice: 'export'});
      duringReview = null; sessOpen = true;
      assert.equal(switchedAfterBind.status, 'stale', 'project switch after bindSource aborts as stale');

      // 5. Session without a revision getter must not falsely abort as stale after bindSource.
      rememberUnlinked();
      const bindSessionNoRev = {sourceKey: 'binary-bind-norev', sourceFile: source, sourceFiles: [source], entry: unlinked,
        translator: unlinked.report.translator, current: () => sessOpen};
      const noRevBind = await E.exportImported({session: bindSessionNoRev, project: unlinked.model, getProject: () => unlinked.model, choice: 'export'});
      assert.equal(noRevBind.status, 'exported', 'session without revision getter succeeds after bindSource');
      assert.equal(noRevBind.binaryCopy, true);
    } finally {
      if (prevLazy !== undefined) globalThis.WaffleLazy = prevLazy; else delete globalThis.WaffleLazy;
      delete globalThis.WaffleImportReports;
    }
  }
  globalThis.WaffleHost=originalHost;

  // The writers may emit required target defaults even when none were chosen. Source-explicit
  // equal-to-stock values, edited names, disabled rules and newly authored rules do belong here.
  const bare=Waffle.project('Single track');bare.library=[];bare.documents=bare.documents.filter(d=>d.kind==='pcb');
  bare.documents[0].items.push({id:'t',kind:'track',width:.25,points:[[0,0],[5,0]],layer:'Top'});
  const pads=Waffle.project('Standalone pads');pads.library=[];pads.documents=pads.documents.filter(d=>d.kind==='pcb');
  const pad={kind:'pad',w:1,h:1,layer:'Top',shape:'round'};
  pads.documents[0].items.push({...pad,id:'usable',x:0,y:0},{...pad,id:'hole',x:3,y:0,drill:2},{...pad,id:'omitted',x:6,y:0,w:0});
  const padPlan=await E.prepare({format:'kicad',project:pads});
  assert.deepEqual(padPlan.summary.kept.filter(row=>row.label==='Pad'),[{label:'Pad',count:2}]);
  assert.deepEqual(padPlan.summary.lost,[{label:'Pad',count:1,detail:'Pads without a valid position, size or drill omitted.'}]);
  assert.ok(!Object.values(padPlan.summary).flat().some(row=>row.label==='Footprint pad'));
  const boardText=padPlan.files.find(f=>f.name.endsWith('.kicad_pcb')).text;
  assert.equal(boardText.match(/\(footprint\s/g).length,2);assert.match(boardText,/np_thru_hole circle [^\n]*\(drill 2\)/);
  const artwork=Waffle.project('Two fabrication layers');
  artwork.documents=[{...bare.documents[0],items:Array.from({length:18},(_,i)=>({id:'fab-'+i,kind:'graphic',
    points:[[i,0],[i,1]],width:.1,layer:i===0?'Mechanical 14':'Mechanical 13'}))}];
  artwork.library=[];
  const fab=await E.prepare({format:'kicad',project:artwork});
  const graphics=fab.summary.lost.filter(row=>row.label==='Graphic');
  assert.deepEqual(graphics,[{label:'Graphic',count:18,
    detail:'×17 Graphic on unsupported layer Mechanical 13 omitted. · ×1 Graphic on unsupported layer Mechanical 14 omitted.'}]);
  // A board read from KiCad: its Mechanical 13 and 14 are the importer's F.Fab and B.Fab, and go back there.
  const kicadArtwork=Waffle.clone(artwork);kicadArtwork.documents[0].sourceName='fab.kicad_pcb';
  const kicadFab=await E.prepare({format:'kicad',project:kicadArtwork});
  assert.deepEqual(kicadFab.summary.lost.filter(row=>row.label==='Graphic'),[]);
  const fabText=kicadFab.files.find(f=>f.name.endsWith('.kicad_pcb')).text;
  assert.equal(fabText.match(/\(gr_line [^\n]*\(layer "F\.Fab"\)/g).length,17);
  assert.equal(fabText.match(/\(gr_line [^\n]*\(layer "B\.Fab"\)/g).length,1);
  // The full report can pack many identities into one reference. The review counts
  // represented objects, including any which have no detailed reason of their own.
  const packedReasons=E.summary({kinds:[{kind:'graphic',dropped:5021,references:[
    {status:'dropped',reason:'Layer A',count:4},{status:'dropped',reason:'Layer B',grouped:true,count:5000},
    {status:'dropped',reason:'Layer A',count:8},{status:'dropped',reason:'Layer C',count:7},{status:'dropped',count:2}
  ]}]}).lost;
  assert.deepEqual(packedReasons,[{label:'Graphic',count:5021,detail:'×'+WaffleI18n.number(5000)+' Layer B · ×12 Layer A',additionalDetails:['×7 Layer C']}]);
  const usedRules=plan=>Object.values(plan.summary).flat().filter(r=>r.label==='Design rule').reduce((n,r)=>n+r.count,0);
  for (const format of ['kicad','altium','eagle','easyeda']) assert.equal(usedRules(await E.prepare({format,project:bare})),0,format);
  require('../../app/packages/drc/rules.js');
  const book=WaffleRules.migrate(null);
  bare.rules={format:book.format,version:3,units:book.units,list:book.list};
  const clearance=book.list.find(r=>r.type==='clearance');
  clearance.name='Renamed exact stock value';
  book.list.find(r=>r.type==='width').enabled=false;
  book.list.push({...clearance,id:'authored-rule',name:'Authored clearance',priority:2});
  for (const format of ['kicad','altium']) {
    const actual=await E.prepare({format,project:bare});
    assert.equal(usedRules(actual),3,format+' named or modified rules');
    if (format==='kicad') assert.equal(actual.summary.lost.find(r=>r.label==='Design rule').count,2,'the disabled rule, and the one below a rule for the same objects');
  }
  const classic='(kicad_pcb (version 20211014) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (net_class "Default" "" (clearance 0.2)) (segment (start 0 0) (end 5 0) (width 0.2) (layer "F.Cu")))';
  const sourceRule=await C.import([{name:'one.kicad_pcb',bytes:new TextEncoder().encode(classic)}]);
  const owned=sourceRule.provenance.classRuleDefaults[0].rules;
  assert.deepEqual(Array.from(owned).filter(r=>r.explicit).map(r=>r.type),['clearance']);
  for (const format of ['kicad','altium'])
    assert.equal(usedRules(await E.prepare({format,project:sourceRule.model,provenance:sourceRule.provenance})),1,
      'Source provided the stock clearance, while the importer supplied the width and silkscreen defaults.');
  const editedDefault=Waffle.clone(sourceRule.model);
  editedDefault.rules.list.find(rule=>rule.type==='silkToMask').name='Authored silkscreen gap';
  const explicitWidth=await C.import([{name:'one.kicad_pcb',bytes:new TextEncoder().encode(
    classic.replace('(clearance 0.2)','(clearance 0.2) (trace_width 0.25)'))}]);
  for (const format of ['kicad','altium']) {
    assert.equal(usedRules(await E.prepare({format,project:editedDefault,provenance:sourceRule.provenance})),2,
      'An edited importer default becomes an authored rule even while it retains its template identity.');
    assert.equal(usedRules(await E.prepare({format,project:explicitWidth.model,provenance:explicitWidth.provenance})),2,
      'Source width and clearance both count even when they equal the importer defaults.');
  }

  // The actual catalog formatter receives stable feature and diagnostic keys.
  WaffleI18n.add('en-XA',{'import_feature.track':'[Trace]','import_feature.bomView':'[Parts view]',
    'import_export.originalEagle':'[Original {record}]','import_export.missingDefinition':'[Native definition omitted]',
    'import_export.sourceMissing':'[Choose source again]'});
  await WaffleI18n.setLocale('en-XA');
  const localized=E.summary(eagle.report);
  assert.ok(localized.kept.some(row=>row.label==='[Trace]'));
  assert.ok(localized.kept.some(row=>row.label.startsWith('[Original ')) ||
    localized.converted.some(row=>row.label.startsWith('[Original ')) || localized.lost.some(row=>row.label.startsWith('[Original ')));
  assert.equal(E.summary(plan.report).lost.find(row=>row.label==='[Parts view]').detail,'[Native definition omitted]');
  assert.equal((await E.exportImported({session:altered,project:p,choice:'export'})).reason,'[Choose source again]');
}
// A sheet placed more than once: each writer runs with only the scripts that its worker loads, and the pins of every net, the
// designators of every placement and the board parts that belong to them come back.
async function repeatedSheets() {
  for (const m of ['parts','sch-objects','hierarchy','multichannel']) require(require("../support/app-source-paths.cjs").appFile(m+'.js'));
  const A=Waffle, H=WaffleHierarchy, symbolPins=[{number:'1',name:'1',x:0,y:0},{number:'2',name:'2',x:5.08,y:0}], defs=p=>new Map(p.library.map(d=>[d.id,d]));
  const nets=p=>H.compile(p,{defs:defs(p)}).nets.map(n=>n.pins.map(q=>q.ref+'.'+q.pin.number).sort().join(' ')).filter(Boolean).sort();
  const placedParts=p=>H.instances(p).instances.flatMap(inst=>inst.doc.items.filter(i=>i.kind==='part').map(part=>({inst,part,ref:H.refIn(inst,part),link:WaffleMultichannel.chLink(part.link,inst)})));
  const once=list=>[...new Map(list.map(q=>[q.link,q])).values()]; // the sections of a part are one part on the board
  // Each sheet has R1 on its own net LOC, whose name all sheets use, and R2 from LOC to the ground.
  const design=({scope,tree,other,annotate})=>{
    const p=A.project('Twice',[{id:'res',name:'RES',prefix:'R',value:'1k',symbol:{pins:symbolPins,shapes:[]},footprint:{name:'R',pads:symbolPins.map(q=>({number:q.number,x:q.x,y:0,w:1,h:1,shape:'rect',layer:'Top'})),shapes:[]}}]);
    p.documents=[...Object.keys(tree),...(other?['Other']:[])].map(name=>({...A.sheet('schematic',name),id:name}));
    p.rules={version:3,list:[{id:'ns',type:'ercNetScope',enabled:true,scope:{languageVersion:1,source:'object'},netScope:scope}]};
    for (const [n,d] of p.documents.entries()) {
      const part=(k,x)=>({id:d.id+k,kind:'part',def:'res',ref:'R'+(n*10+k),value:'1k',link:'link'+d.id+k,x,y:0,angle:0,pinNets:{}});
      d.items=[part(1,0),part(2,10.16),{id:d.id+'w',kind:'wire',points:[[5.08,0],[10.16,0]]},{id:d.id+'l',kind:'netlabel',x:5.08,y:0,text:'LOC'},
        {id:d.id+'g',kind:'power',style:'bar',direction:1,x:15.24,y:0,text:'GND'},
        ...(tree[d.id]||[]).map(([name,sheet,key=name],k)=>({id:d.id+key,kind:'sheetsymbol',x:k*40,y:40,w:30,h:20,name,sheet,entries:[]}))];
    }
    annotate(p,H.instances(p).instances);
    const board={...A.sheet('pcb','Board'),outline:[[0,0],[200,0],[200,40],[0,40]]}, owner=new Map(H.compile(p,{defs:defs(p)}).nets.flatMap(n=>n.pins.map(q=>[q.ref+'.'+q.pin.number,n.name])));
    board.items=once(placedParts(p)).map(({ref,link,part:{def}},k)=>({id:'b'+k,kind:'part',def,ref,value:'1k',link,x:5+k*8,y:10,angle:0,layer:'Top',pinNets:Object.fromEntries(['1','2','3','4','5','6'].flatMap(n=>owner.has(ref+'.'+n)?[[n,owner.get(ref+'.'+n)]]:[]))}));
    p.documents.push(board); return p;
  };
  const twice={Top:[['CH1','Leaf'],['CH2','Leaf']],Leaf:[]}, nested={Top:[['A','Mid'],['B','Mid']],Mid:[['L','Leaf'],['R','Leaf']],Leaf:[]}, leaf=(p,k)=>p.documents.find(d=>d.id==='Leaf').items[k];
  const cases={
    // Hidden pins: U1 is on the net of its pin's name, U2 on another one. U3 has three sections, the second drawn first.
    'hidden power pins and a part in sections':{scope:'hierarchical',tree:twice,annotate:p=>{
      const [res]=p.library, add=(id,pins,more)=>p.library.push({...A.clone(res),id,name:id,prefix:'U',symbol:{pins,shapes:[],...(more&&{parts:3})},...more}), supply=(name,more)=>[symbolPins[0],{number:'2',name,x:5.08,y:0,hidden:true,electrical:'power',...more}];
      add('NAMED',supply('VDD')); add('OTHER',supply('2',{connectTo:'VDD'}));
      add('DUAL',[1,2,3].flatMap(part=>symbolPins.map((q,k)=>({...q,number:String(2*part-1+k),name:String(2*part-1+k),part}))),{unitCount:3,footprint:{...res.footprint,pads:['1','2','3','4','5','6'].map((number,k)=>({...res.footprint.pads[0],number,x:k*2}))}});
      for (const d of p.documents) [['NAMED','1'],['OTHER','2'],['DUAL','3',2],['DUAL','3',1],['DUAL','3',3]].forEach(([def,ref,unit],k)=>d.items.push({id:d.id+'U'+k,kind:'part',def,ref:'U'+p.documents.indexOf(d)+ref,value:'1k',link:'link'+d.id+'U'+ref,...(unit&&{unit}),x:0,y:100+k*10.16,angle:0,pinNets:{}},
        {id:d.id+'n'+k,kind:'netlabel',x:0,y:100+k*10.16,text:'N'+(k>>1)}));},
      altium:(says,files)=>{ assert.match(says,/Hidden pins on other nets are written with a power port\./); // U2 of both sheets, not U1
        assert.equal(files.filter(f=>/\.SchDoc$/.test(f.name)).flatMap(f=>text(f).match(/\|RECORD=17\|[^\r]*\|TEXT=VDD\b/g)||[]).length,2); },
      kicad:(says,files)=>{ // The path of a board part ends with the first section, as KiCad has it.
        const sections=files.filter(f=>/_sch$/.test(f.name)).flatMap(f=>text(f).split(/\n(?=\s*\(symbol\s+\(lib_id)/).slice(1)).filter(s=>/DUAL/.test(s.split('\n')[0])), first=sections.filter(s=>/\(unit 1\)/.test(s)).map(s=>/\(uuid "?([0-9a-f-]+)/.exec(s)[1]);
        assert.equal(first.length,2); const board=text(files.find(f=>/_pcb$/.test(f.name))); for (const id of first) assert.ok(board.includes(id+'")'),'the first section of a part'); }},
    'two parts with one link':{scope:'hierarchical',tree:twice,only:'kicad',unlinked:true,annotate:()=>{},change:p=>{leaf(p,1).link=leaf(p,0).link;},kicad:says=>assert.match(says,/Ambiguous schematic links omitted from footprint paths\./)},
    'designators for each sheet symbol':{scope:'hierarchical',tree:twice,annotate:p=>{leaf(p,0).instanceRefs={TopCH1:'R101',TopCH2:'R201'};leaf(p,1).instanceRefs={TopCH1:'R102',TopCH2:'R202'};}},
    'the net labels of a project-wide net scope':{scope:'global',tree:twice,annotate:p=>{leaf(p,0).instanceRefs={TopCH1:'R101',TopCH2:'R201'};}},
    'two levels, with an override and parts without a designator of their own':{scope:'global',tree:nested,annotate:(p,all)=>{
      const own=all.filter(i=>i.doc.id==='Leaf'); leaf(p,0).instanceRefs=Object.fromEntries(own.map((i,k)=>[i.id,'R'+(301+k)]));
      assert.ok(WaffleMultichannel.setOverride(p,own[1],leaf(p,0),'R900')!==false);}},
    'two top sheets':{scope:'hierarchical',tree:nested,other:true,annotate:(p,all)=>{leaf(p,0).instanceRefs=Object.fromEntries(all.filter(i=>i.doc.id==='Leaf').map((i,k)=>[i.id,'R'+(301+k)]));},
      altium:says=>assert.match(says,/Mid: written as one Altium sheet for each place it is used \(2\), because a sheet above or below it is\./)},
    // A label of one sheet is on the net of its power port, port, hidden pin or bus, and its new name is not another net's.
    'net labels with the names of other objects':{scope:'global',tree:{Top:[['CH1','Leaf'],['CH2','Leaf'],['CH1','Sub','S1'],['CH2','Sub','S2']],Leaf:[],Sub:[]},only:'altium',annotate:p=>{
      p.library.push({...A.clone(p.library[0]),id:'hidden',name:'HID',prefix:'U',symbol:{pins:[symbolPins[0],{number:'2',name:'VDD',x:5.08,y:0,hidden:true,electrical:'power'}],shapes:[]}});
      const [top,leafSheet,sub]=p.documents, at=new Map(), add=(d,tags,def='res')=>{const k=at.get(d)||0,y=100+10.16*k,ref=(def==='res'?'R':'U')+(100*p.documents.indexOf(d)+100+k); at.set(d,k+1);
        d.items.push({id:d.id+ref,kind:'part',def,ref,value:'1k',link:'link'+d.id+ref,x:0,y,angle:0,pinNets:{}},...tags.map(([kind,text],n)=>({id:d.id+ref+n,kind,x:0,y,text,...(kind==='power'&&{style:'bar',direction:1}),...(kind==='port'&&{io:'input',width:3,angle:180})})));};
      for (const d of [top,leafSheet]) { add(d,[['netlabel','VCC']]); add(d,[['power','VCC']]); add(d,[['netlabel','SDA']]); add(d,[['port','SDA']]); add(d,[['netlabel','VDD']]); add(d,[],'hidden');
        add(d,[['netlabel','B0']]); add(d,[['netlabel','B1']]); d.items.push({id:d.id+'bus',kind:'bus',points:[[60,0],[60,20]]},{id:d.id+'port',kind:'port',io:'input',width:3,angle:180,x:60,y:0,text:'B[0..1]'}); }
      add(leafSheet,[['power','LOC_CH1']]); add(leafSheet,[['netlabel','VCC'],['netlabel','AUX']]); add(top,[['netlabel','AUX']]); for (const n of ['VCC','SDA','VDD','B0','B1']) add(sub,[['netlabel',n]]);
      sub.items.push({id:'Subbus',kind:'bus',points:[[60,0],[60,20]]},{id:'Sublabel',kind:'netlabel',x:60,y:0,text:'B[0..1]'});},
      altium:says=>assert.match(says,/Sub: the nets of bus B\[0\.\.1\] have the channel's name in their labels and the bus has not/)},
    // Such a label can have another name, as the wire joins it to the port.
    'a label on the wire of a power port of its name':{scope:'global',tree:twice,only:'altium',annotate:p=>p.documents[1].items.push({id:'n1',kind:'power',style:'bar',direction:1,x:10.16,y:0,text:'LOC'}),altium:says=>assert.doesNotMatch(says,/which Waffle keeps apart/)},
    'ordinary channel designators under a project-wide net scope':{scope:'global',tree:twice,annotate:()=>{},altium:(says,files)=>{
      assert.match(says,/Leaf: written as one Altium sheet for each place it is used \(2\), because its net labels are on other nets in each\./);
      assert.deepEqual(files.filter(f=>/\.SchDoc$/.test(f.name)).map(f=>[f.name,...new Set(text(f).match(/LOC(?:_CH\d)?(?=[|\r])/g))]),[['Top.SchDoc','LOC'],['Leaf-CH1.SchDoc','LOC_CH1'],['Leaf-CH2.SchDoc','LOC_CH2']]);}},
    'Repeat() channels under a project-wide net scope':{scope:'global',tree:{Top:[['Repeat(CH,1,2)','Leaf']],Leaf:[]},only:'altium',annotate:()=>{},altium:says=>{ assert.match(says,/these nets, which Waffle keeps apart: LOC and LOC_CH1 and LOC_CH2\./); assert.match(says,/Altium's own ids for the parts of Repeat\(\) channels are not known\./); }},
    // A symbol opens one file, so the sheets next to a Repeat() sheet are written once as well.
    'a Repeat() sheet below and beside ordinary channels':{scope:'global',tree:{Top:[['A','Mid'],['B','Mid'],['Repeat(K,1,2)','Sub']],Mid:[['Repeat(CH,1,2)','Leaf']],Leaf:[],Sub:[['X','Leaf']]},only:'altium',annotate:()=>{},
      altium:(says,files)=>assert.deepEqual(files.filter(f=>/\.SchDoc$/.test(f.name)).map(f=>f.name),['Top.SchDoc','Mid.SchDoc','Leaf.SchDoc','Sub.SchDoc'])},
    // Top joins the ports of the placements with a label on its sheet symbols; a pin there has no wire or label of its own. Two nets have a tag LOC and two a tag EN.
    'a net with a port on one sheet and a label or hidden pin on another':{scope:'global',tree:twice,annotate:p=>{
      const [top,sheet]=p.documents, add=(d,ref,y,...tags)=>d.items.push({id:d.id+ref,kind:'part',def:'res',ref,value:'1k',link:'link'+d.id+ref,x:0,y,angle:0,pinNets:{}},...tags.map(([kind,text,x=0],k)=>({id:d.id+ref+k,kind,x,y,text,...(kind==='power'&&{style:'bar',direction:1}),...(kind==='port'&&{io:'input',width:3,angle:180})})));
      add(sheet,'R91',100,['port','BUSY']); add(top,'R92',100,['power','BUSY']); add(top,'R93',120,['power','LOC']); add(sheet,'R94',120,['power','LOC']); add(top,'R95',140,['netlabel','EN']); add(top,'R96',160,['port','EN']); add(top,'R97',180,['power','VDD']);
      p.library.push({...A.clone(p.library[0]),id:'hidden',symbol:{pins:[symbolPins[0],{number:'2',name:'VDD',x:5.08,y:0,hidden:true,electrical:'power'}],shapes:[]}}); add(sheet,'U9',220); sheet.items.at(-1).def='hidden';
      for (const s of top.items.filter(i=>i.kind==='sheetsymbol')) { s.entries=[{id:s.id+'e',name:'BUSY',side:'left',offset:5.08,io:'input'}]; const [x,y]=WaffleSchObjects.entryPoint(s,s.entries[0]); top.items.push({id:s.id+'t',kind:'netlabel',x,y,text:'BUSY'}); }}},
    // Formats without hierarchy join all tags of one name, so the nets of a label and a port of one name get two names.
    'a label and a port of one name on two sheets':{scope:'global',tree:{Top:[],Sub:[]},annotate:p=>p.documents.forEach((d,k)=>{d.items[3].text='SIG'+k;d.items.push({id:d.id+'t',kind:k?'port':'netlabel',io:'input',width:3,angle:180,x:0,y:0,text:'EN'});}),
      eagle:(says,files)=>assert.match(text(files.find(f=>/sch$/.test(f.name))),/<net name="EN_(?:2|Sub)"/),easyeda:(says,files)=>assert.match(files.map(text).join(),/EN_(?:2|Sub)/)},
    // The labels LOC of Top and Other are one net, the hidden pins on LOC another, and the port of the channels' bus has a net of the name B0, as Top does.
    'names that KiCad would join across the project':{scope:'global',tree:twice,other:true,only:'kicad',annotate:p=>{
      p.library.push({...A.clone(p.library[0]),id:'hidden',symbol:{pins:[symbolPins[0],{number:'2',name:'P',x:5.08,y:0,hidden:true,electrical:'power',connectTo:'LOC'}],shapes:[]}});
      const [top,sheet]=p.documents; sheet.items[3].text='SIG'; for (const [k,d] of [top,sheet,sheet].entries()) d.items.push({id:'x'+k,kind:'part',def:k===2?'hidden':'res',ref:'R9'+k,value:'1k',link:'lx'+k,x:0,y:100+k*20,angle:0,pinNets:{}},...(k<2?[{id:'xl'+k,kind:'netlabel',x:0,y:100+k*20,text:'B0'}]:[]));
      for (const d of [top,sheet]) d.items.push({id:d.id+'bus',kind:'bus',points:[[60,0],[60,20]]},{id:d.id+'tag',kind:d===top?'netlabel':'port',io:'input',width:3,angle:180,x:60,y:0,text:'B[0..1]'});
      top.items.push({id:'x3',kind:'part',def:'res',ref:'R93',value:'1k',link:'lx3',x:0,y:160,angle:0,pinNets:{}},{id:'xl3',kind:'netlabel',x:0,y:160,text:'LOC_CH1'});}},
    // A power port is on its sheet only, and so is the hidden pin that is wired to it.
    'a wired hidden pin under a strict net scope':{scope:'strict-hierarchical',tree:twice,annotate:p=>{
      p.library.push({...A.clone(p.library[0]),id:'hidden',symbol:{pins:[symbolPins[1],{number:'1',name:'GND',x:0,y:0,hidden:true,electrical:'power'}],shapes:[]}});
      for (const d of p.documents) { d.items[1].def='hidden'; d.items.splice(2,3,{id:d.id+'g',kind:'power',style:'bar',direction:1,x:10.16,y:0,text:'GND'}); }}},
    // KiCad has no label for the sheets of one channel.
    'a label on two sheets of one channel':{scope:'global',tree:{Top:[['A','Mid'],['B','Mid']],Mid:[['L','Leaf']],Leaf:[]},apart:'kicad',annotate:()=>{},kicad:says=>assert.match(says,/come apart: LOC_A, LOC_B\. Join them with sheet pins\./)},
    // The board's designators are its own, so only the ids say which placement a part is.
    'ordinary channels that keep one sheet':{scope:'hierarchical',tree:nested,only:'altium',annotate:()=>{},saved:files=>{
        const symbols=files.flatMap(f=>[...text(f).matchAll(/\|RECORD=15\|[^\r]*?\|UNIQUEID=([^|\r]*)/g)].map(m=>m[1])); return files.map(f=>({name:f.name,text:symbols.reduce((all,id,k)=>all.replaceAll(id,'SYMBOLI'+'ABCD'[k]),text(f))})); },
      change:p=>p.documents.at(-1).items.forEach((i,k)=>{i.ref='R'+(700+k);}),altium:(says,files)=>{
      const ids=name=>files.filter(f=>f.name.endsWith(name)).flatMap(idsOf), paths=pathsOf(files);
      assert.ok(paths.length===14&&paths.every(p=>p.every((id,k)=>ids(['Top','Mid','Leaf'][k]+'.SchDoc').includes(id)))&&new Set(paths.map(String)).size===14,'the ids of the sheet symbols above a part, then its own'); },
      again:async(read,files)=>{
        const sheets=list=>list.filter(f=>/\.SchDoc$/.test(f.name)), {model,provenance}=read, write=(m=model)=>C.export('altium',m,{scope:'project',provenance});
        const kept=[...(await write()).files];
        const ids=list=>[...sheets(list).map(f=>idsOf(f).sort()),pathsOf(list).map(String).sort()]; assert.deepEqual(ids(kept),ids(files),'an export keeps the ids of the source');
        // Each copy of a sheet has ids of its own.
        const copies=[...(await write({...model,rules:{version:3,list:[{id:'ns',type:'ercNetScope',enabled:true,scope:{languageVersion:1,source:'object'},netScope:'global'}]}})).files], all=sheets(copies).flatMap(idsOf);
        assert.ok(sheets(copies).length===7&&new Set(all).size===all.length&&pathsOf(copies).flat().every(id=>all.includes(id)),'ids of copied sheets'); }},
    // Altium can give the first channel the designators of the sheet.
    'a channel with the designators of its sheet':{scope:'hierarchical',tree:twice,only:'altium',annotate:()=>{},change:p=>p.documents.at(-1).items.forEach(i=>{i.ref=i.ref.replace('_CH1','');})},
    // The label D0 and the bus of the port are one net in Waffle. In KiCad a sheet pin joins a bus only to the same bus.
    'a label beside the bus of a port':{scope:'global',tree:twice,only:'kicad',annotate:p=>{
      const [top,sheet]=p.documents, [symbol]=top.items.filter(i=>i.kind==='sheetsymbol'), entry={id:'e',name:'D0',side:'left',offset:5.08,io:'input'}, [x,y]=WaffleSchObjects.entryPoint(symbol,entry);
      symbol.entries.push(entry); top.items.push({id:'dt',kind:'netlabel',x,y,text:'D0'});
      for (const d of [top,sheet]) d.items.push({id:d.id+'d',kind:'netlabel',x:0,y:0,text:'D0'},{id:d.id+'bus',kind:'bus',points:[[60,0],[60,20],[70,20]]},{id:d.id+'tag',kind:d===top?'netlabel':'port',io:'input',width:3,angle:180,x:60,y:0,text:'D[0..1]'});}},
    // KiCad does not join a net by a second name that it has from a bus, so the sheets share one name that is written on both.
    'a net with two names on a bus':{scope:'global',tree:twice,only:'kicad',annotate:p=>{
      const [top,sheet]=p.documents; top.items.push({id:'x',kind:'power',style:'bar',direction:1,x:0,y:0,text:'X'}); sheet.items.push({id:'d1',kind:'power',style:'bar',direction:1,x:0,y:0,text:'D1'});
      for (const d of [top,sheet]) d.items.push({id:d.id+'d',kind:'netlabel',x:0,y:0,text:'D0'},{id:d.id+'bus',kind:'bus',points:[[60,0],[60,20]]},{id:d.id+'tag',kind:'port',io:'input',width:3,angle:180,x:60,y:0,text:'D[0..1]'});},
      kicad:(says,files)=>{ const shared=files.filter(f=>/_sch$/.test(f.name)).map(f=>[...text(f).matchAll(/\(global_label "([^"[]+)"|\(lib_id "Atrium_Power:([^"]+)_bar"/g)].map(m=>m[1]||m[2])); assert.ok(shared.length===2&&shared[0].some(n=>n!=='GND'&&shared[1].includes(n)),JSON.stringify(shared)); }},
    'two sheet symbols with one name':{scope:'hierarchical',tree:{Top:[['CH1','Leaf','S1'],['CH1','Leaf','S2']],Leaf:[]},annotate:()=>{},kicad:says=>assert.match(says,/a second sheet symbol CH1 is written as CH1_2\./)},
    // A copied sheet file keeps the ids of its parts, so only the path of a board part or a variant row says which sheet it is of.
    'two sheets whose parts have the same ids':{scope:'hierarchical',tree:{Top:[['A','Left'],['B','Right']],Left:[],Right:[]},only:'altium',annotate:p=>{p.variants=[{id:'v1',name:'One',parts:{linkRight1:{fitted:false}}}];},change:p=>p.documents.at(-1).items.forEach((i,k)=>{i.ref='R'+(700+k);}),saved:files=>{
      const ids=name=>[...text(files.find(f=>f.name===name)).matchAll(/\|RECORD=1\|[^\r]*?\|UNIQUEID=([^|\r]*)/g)].map(m=>m[1]), left=ids('Left.SchDoc'), right=ids('Right.SchDoc'); assert.equal(left.length,2);
      return files.map(f=>({name:f.name,text:right.reduce((all,id,k)=>all.replaceAll(id,left[k]),text(f)).replace(/(Designator=)R21(?=\|)/,'$1R999')})); },
      // The same links come from one import and from files that are added later, in any order.
      again:async(read,files,expected)=>{
        const open=list=>C.import(list.map(f=>({name:f.name,bytes:f.bytes||new TextEncoder().encode(f.text)})),{source_rules:'use'}), named=(...names)=>names.map(n=>files.find(f=>f.name.startsWith(n))), board=['Board'], was=globalThis.WaffleImportReports;
        const links=m=>[...m.documents].flatMap(d=>d.items.filter(i=>i.kind==='part').map(i=>d.name+' '+i.ref+' '+i.link)).sort();
        assert.deepEqual(links((await open([...files].reverse())).model),links(read.model),'the order of the files');
        const add=async(project,provenance,names)=>{ const next={files:named(...names),...await open(named(...names))}; globalThis.WaffleImportReports={provenance:()=>provenance,sourceDocument:d=>d};
          try { return {...await WaffleDesignReader.assemble(next,project,project.documents[0].id,{into:true}),notes:next.report.notes,provenance:[...provenance,next.provenance]}; } finally { globalThis.WaffleImportReports=was; } };
        for (const [first,later] of [[board,['Right','Left','Top']],[['Top','Right','Left'],board],[['Top','Right','Board'],['Left']]]) {
          const start=await open(named(...first)), {after}=await add(start.model,[start.provenance],later);
          assert.deepEqual(onBoard(after),expected,first+', then '+later); assert.ok(after.documents.every(d=>!d.sourceName&&d.items.every(i=>!i.altiumSourceId)));
        }
        // Without the sheet symbols the paths say nothing, so the parts are named until the sheet with the symbols comes.
        const loose=await open(named('Left','Right','Board')), old=A.clone(loose.model), note=/without a place on it; [^·]* · R702, R703, R704, R705\./;
        assert.match(loose.provenance.notes.join(),note);
        assert.deepEqual(onBoard((await add(loose.model,[loose.provenance],['Top'])).after),expected);
        // Sheets that an earlier Waffle imported with the same links keep them.
        for (const d of old.documents) for (const i of d.items) if (i.kind==='part') i.link=loose.provenance.fields.find(f=>f.id===i.id).values.altiumSourceId;
        const ours=m=>links(m).filter(l=>!l.startsWith('Top')); assert.deepEqual(ours((await add(old,[loose.provenance],['Top'])).after),ours(old)); }},
    // An entry of a variant for a part's link is for all its placements, but not for one that has its own.
    'variants':{scope:'hierarchical',tree:twice,only:'altium',variant:true,annotate:p=>{p.multichannel={naming:'index'};}},
    'variants without a board':{scope:'hierarchical',tree:twice,only:'altium',variant:true,annotate:p=>{p.multichannel={naming:'index'};},change:p=>p.documents.pop()},
    'variants of a sheet that is written once':{scope:'hierarchical',tree:twice,only:'altium',variant:true,annotate:()=>{}},
    'the same without a board':{scope:'hierarchical',tree:twice,only:'altium',variant:true,annotate:()=>{},change:p=>p.documents.pop()}
  };
  const text=f=>f.text??new TextDecoder().decode(f.bytes), idsOf=f=>text(f).split(/\r\n/).flatMap(l=>/\|RECORD=(?:1|15)\|/.test(l)?[/\|UNIQUEID=([^|]*)/.exec(l)[1]]:[]), pathsOf=files=>text(files.find(f=>/\.PcbDoc$/.test(f.name))).match(/SOURCEUNIQUEID=[^|\r]*/g).map(s=>s.split('\\').slice(1));
  let made; const onBoard=m=>{ const placed=new Map(placedParts(m).map(q=>[q.link,q])); return [...m.documents].filter(d=>d.kind==='pcb').flatMap(d=>[...d.items]).filter(i=>i.kind==='part').map(i=>{ const at=placed.get(i.link); if (m!==made&&at) assert.equal(i.channel||'',at.inst.channelScope||'',i.ref); return i.ref+' of '+at?.ref; }).sort(); };
  const notFitted=p=>[...p.variants].map(({name,parts})=>[name,...placedParts(p).filter(q=>(parts[q.link]||parts[q.part.link])?.fitted===false).map(q=>q.ref).sort()]);
  for (const [name,plan] of Object.entries(cases)) for (const [format,edition] of [['kicad'],['altium'],['eagle'],['easyeda','standard'],['easyeda','pro']]) if (!plan.only||plan.only===format) {
    const p=made=design(plan); plan.change?.(p);
    if (plan.variant) p.variants=[{id:'v1',name:'All',parts:{linkLeaf1:{fitted:false}}},{id:'v2',name:'One',parts:{'linkLeaf1@Top/TopCH1':{fitted:true},linkLeaf1:{fitted:false},'linkLeaf2@Top/TopCH2':{fitted:false},gone:{fitted:false}}}];
    const at=name+', '+[format,edition].filter(Boolean).join(' ');
    // A worker that failed is not used again, so this export starts one, which has loaded nothing for another format.
    await assert.rejects(C.export(format,{...p,documents:[]},{scope:'project'})); const before=workers;
    const out=await C.export(format,p,{scope:'project',...(edition&&{edition})});
    assert.equal(workers,before+1,at+': a new worker');
    await assert.rejects(C.export(format,{...p,documents:[]},{scope:'project'}));
    const files=plan.saved?.([...out.files])||[...out.files], read=await C.import(files.map(f=>({name:f.name,bytes:f.bytes||new TextEncoder().encode(f.text??f.content)})),{source_rules:'use'}), back=read.model;
    if (plan.apart!==format) assert.deepEqual(nets(back),nets(p),at);
    plan[format]?.(JSON.stringify(out.report),[...out.files]);
    // KiCad joins the nets of sheets with one name in a parent, and does not open a sheet with a bus of more than two points.
    if (format==='kicad') for (const sheet of files.filter(f=>/_sch$/.test(f.name)).map(text)) {
      const names=[...sheet.matchAll(/"Sheetname" "([^"]*)"/g)].map(m=>m[1].toLowerCase()); assert.equal(new Set(names).size,names.length,at);
      for (const [,points] of sheet.matchAll(/\(bus \(pts ((?:\(xy [^)]*\)\s*)+)/g)) assert.equal(points.match(/xy/g).length,2,at);
    }
    if (p.variants) assert.deepEqual(notFitted(back),notFitted(p),at);
    if (plan.variant) assert.match(JSON.stringify(out.report),/Variant One: 1 part that no sheet or board has was not written\./);
    if (plan.unlinked) continue;
    assert.deepEqual(onBoard(back),onBoard(p),at+': board parts and their placements');
    await plan.again?.(read,files,onBoard(p));
  }
  // A wire carries the name of its net, so a flat sheet gets a joining label only where it has no wire.
  const wired=design({scope:'hierarchical',tree:twice,annotate:p=>{ const [top,sheet]=p.documents; Object.assign(sheet.items[3],{kind:'port',io:'input',width:3,angle:180});
    for (const s of top.items.filter(i=>i.kind==='sheetsymbol')) { const e={id:s.id+'e',name:'LOC',side:'left',offset:5.08,io:'input'}, [x,y]=WaffleSchObjects.entryPoint(s,e); s.entries.push(e); top.items.push({id:s.id+'t',kind:'netlabel',x,y,text:'LOC'}); } }});
  const flat=p=>WaffleMultichannel.flatSheets(p,p.documents.filter(d=>d.kind==='schematic'),defs(p)).flatMap(d=>d.items).filter(i=>/#\d+$/.test(i.id)).length;
  assert.equal(flat(wired),0,'joining labels beside wires');
}
require("../support/async-suite.cjs")(async()=>{
  try{await test();await repeatedSheets();}finally{cleanup();}
});
