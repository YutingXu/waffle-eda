"use strict";
// KiCad export fidelity: export a board with every exported object kind, read it back with
// Waffle's own KiCad importer (import-kicad.js) and compare counts, nets and geometry.
//   1. The built-in example board plus polygon pours (poured, holes and all), a hatched pour,
//      a pour cut-out, keep-outs, teardrops, net-assigned fills, text, linear / aligned / radial
//      dimensions, net classes, design rules and a differential pair.
//   2. The .kicad_pro and .kicad_dru companions: net classes come back as per-net rules.
//   3. exportProject: a whole KiCad project (board, rules, root sheet) in one zip.
//   4. Optional: --real <dir | board.kicad_pcb …> imports every .kicad_pcb (a .kicad_pro beside it too), exports it, imports the
//      export and compares. Prints one line per board.
// Runs under Node and under the JSC shim (scripts/test-jsc.sh).
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const f of ["model", "parts", "sch-objects", "hierarchy", "multichannel", "board-shape", "board-shape-sources", "stackup", "query", "viastack", "rooms", "component-classes", "pcb-pours", "polygon-pour",
  "net-intent", "signals", "rules", "pcb-text-rich", "pcb-text", "pcb-draw", "teardrops", "zip", "bom", "kicad-export", "kicad-schematic", "import-link", "sexpr", "import-formats", "import-kicad"])
  require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const A = Waffle, K = WaffleKiCad, I = WaffleImportFormats, PP = WafflePolygonPour, R = WaffleRules, D = WafflePCBDraw, enc = new TextEncoder();
const file = (name, text) => ({name, bytes: enc.encode(text)});
const near = (a, b, tol = 1e-3) => Math.abs(a - b) <= tol;
const nearP = (p, q, tol = 1e-3) => near(p[0], q[0], tol) && near(p[1], q[1], tol);
const defsOf = p => new Map(p.library.map(d => [d.id, d]));
const area = r => { let s = 0; for (let i = 0; i < r.length; i++) { const a = r[i], b = r[(i + 1) % r.length]; s += a[0] * b[1] - b[0] * a[1]; } return s / 2; };
// A region with true arcs (pcb-pours.js contourEdges) is measured along them, as the outputs plot it.
const ringsOf = region => region.arcs?.length ? WafflePCBPours.contourEdges(region).map(edges => WaffleGeometryCurves.project(edges, 1e-5).slice(0, -1)) :
  WafflePCBPours.contours(region).map(xy => { const r = []; for (let i = 0; i < xy.length; i += 2) r.push([xy[i], xy[i + 1]]); return r; });
// Copper area of a stored region: outline minus holes (or one fractured ring).
const regionArea = region => { const rs = ringsOf(region), a = rs.map(r => Math.abs(area(r))), big = Math.max(...a); return rs.length === 1 ? a[0] : 2 * big - a.reduce((s, v) => s + v, 0); };
function parse(text) {
  const tokens = text.match(/\(|\)|"(?:\\.|[^"\\])*"|[^()\s]+/g), stack = [[]];
  for (const t of tokens) {
    if (t === "(") { const v = []; stack.at(-1).push(v); stack.push(v); }
    else if (t === ")") { assert.ok(stack.length > 1, "unbalanced )"); stack.pop(); }
    else stack.at(-1).push(t.startsWith('"') ? JSON.parse(t) : t);
  }
  assert.equal(stack.length, 1, "unbalanced ("); return stack[0][0];
}
const kids = (v, name) => v.filter(i => Array.isArray(i) && i[0] === name);
function reimport(out) {
  const results = I.readSet([file(out.name, out.content), ...(out.files || []).filter(f => f.name.endsWith(".kicad_pro")).map(f => file(f.name, f.content))]);
  const p = A.project("Imported"); p.documents = results.flatMap(r => r.documents); p.library = results.flatMap(r => r.library);
  WaffleImportLink.reconcile(p, p.documents); A.validate(p);
  return {project: p, board: p.documents.find(d => d.kind === "pcb")};
}
const summary = doc => ({
  parts: doc.items.filter(i => i.kind === "part").length, tracks: doc.items.filter(i => i.kind === "track").reduce((s, t) => s + t.points.length - 1, 0),
  vias: doc.items.filter(i => i.kind === "via").length, pours: doc.items.filter(i => i.kind === "polygon" && !i.cutout).length,
  nets: new Set(doc.items.flatMap(i => [i.net, ...Object.values(i.pinNets || {})]).filter(Boolean)).size
});

// Preferred via sizes and DRC bounds are independently authored.
{
  for(const f of ["router","format-2-codec","format-2-units","format-2-values","format-2-model"])
    require(require("../support/app-source-paths.cjs").appFile(f+".js"));
  const native=A.project("Via classes"), d=A.sheet("pcb","F1");
  native.documents=[d];
  d.outline=[[0,0],[20,0],[20,14],[0,14]];
  d.items=[
    ...[[.95,.4],[.76,.4],[.95,.36]].map(([diameter,drill],i)=>({id:"via-"+i,kind:"via",layer:"Multi",net:"POWER",x:10+i*2,y:4,diameter,drill})),
    {id:"signal",kind:"track",layer:"Top",net:"SIGNAL",width:.25,points:[[1,10],[4,10]]}
  ];
  const power={kind:"netclass",value:"Power Class"}, signal={kind:"netclass",value:"Signal Class"}, all={kind:"all"};
  const rule=(name,scope,fields,priority)=>({id:name,name,type:"viaStyle",scope,enabled:true,priority,...fields});
  const preferences=[
    rule("POWER placement",{kind:"net",value:"POWER"},{diameterPreferred:1.1,holePreferred:.45},1),
    rule("SIGNAL placement",signal,{diameterPreferred:.54,holePreferred:.28},2),
    rule("Default placement",all,{diameterPreferred:.54,holePreferred:.28},3)
  ];
  const bounds=[
    rule("POWER limits",power,{diameterMin:.8,holeMin:.37},4),
    rule("SIGNAL limits",signal,{diameterMin:.42,holeMin:.24},5),
    rule("Board diameter",all,{diameterMin:.42},6)
  ];
  R.store(d,native,R.normalize({list:[...preferences,...bounds],netClasses:{"Power Class":["POWER"],"Signal Class":["SIGNAL"]}}));
  function verify(p,checks=true){
    const doc=p.documents.find(d=>d.kind==="pcb"), opts={project:p}, resolve=R.resolver(doc,opts);
    for(const [net,wanted] of [["POWER",[1.1,.45,.8,.37]],["SIGNAL",[.54,.28,.42,.24]]]){
      const {diameter,drill,minDiameter,minDrill}=resolve.viaLimits(net);
      assert.deepEqual([diameter,drill,minDiameter??0,minDrill],checks?wanted:[...wanted.slice(0,2),0,0]);
      const placed=WaffleViaStack.place(doc,{id:"new-via",net,x:4,y:4},{...opts,obeyRules:true});
      assert.deepEqual([placed.diameter,placed.drill],wanted.slice(0,2));
    }
    const plan=WaffleRouter.begin(doc,new Map(),{start:[3,2],layer:"Top",net:"POWER",project:p});
    assert.deepEqual(plan.state.via,{diameter:1.1,drill:.45});
    const result=R.drc(doc,new Map(),R.stored(doc,p),{...opts,types:["viaStyle","holeSize"],scopes:false});
    assert.deepEqual(result.violations.map(v=>[v.actual,v.required]).sort(),checks?[[.36,.37],[.76,.8]]:[]);
  }
  verify(native);
  const M=WaffleFormat2Model, F=WaffleFormat2, stored=M.fromEditor(native);
  const manifestBytes=F.serialize(stored.manifest), manifest=M.parse(manifestBytes), {project:read,members}=M.manifest(manifest);
  const boardBytes=F.serialize(stored.files.find(f=>f.path===members[0].path).file), boardFile=M.parse(boardBytes);
  const readBoard=M.document(boardFile,{name:members[0].name});
  read.documents.push(readBoard);
  assert.deepEqual(F.serialize(F.applyDelta(manifest,M.manifestEdits(manifest,read)).file),manifestBytes);
  assert.deepEqual(F.serialize(F.applyDelta(boardFile,M.documentEdits(boardFile,readBoard,{put:readBoard.items,settings:true})).file),boardBytes);
  verify(read);

  const out=K.exportBoard(native,d), inputs=[file(out.name,out.content),...out.files.map(f=>file(f.name,f.content))];
  const classRows=project=>{
    const {net_settings:net}=JSON.parse(K.exportBoard(project,project.documents[0]).files.find(f=>f.name.endsWith(".kicad_pro")).content);
    return net.classes.map(r=>[r.name,r.via_diameter,r.via_drill]);
  };
  assert.deepEqual(classRows(native),[["Default",.54,.28],["Power Class",1.1,.45],["Signal Class",.54,.28]]);
  {
    // A KiCad import writes a class's width and clearance as rules on each of its nets.
    const p=A.project("Class widths"), b=A.sheet("pcb","W");p.documents=[b];b.outline=[[0,0],[10,0],[10,10],[0,10]];
    b.items=["VBUS","VSYS"].map((net,i)=>({id:"t"+i,kind:"track",layer:"Top",net,width:.5,points:[[1,1+2*i],[4,1+2*i]]}));
    const own=(type,net,i,f)=>({id:type+i,name:net+" "+type,type,enabled:true,priority:i+1,scope:{kind:"net",value:net},...f});
    const list=["VBUS","VSYS"].flatMap((net,i)=>[own("width",net,i,{min:.2,preferred:.5,max:1}),own("clearance",net,i+2,{gap:.3,scope2:{kind:"all"}})]);
    R.store(b,p,R.normalize({list,netClasses:{Power:["VBUS","VSYS"]}}));
    const {net_settings:net}=JSON.parse(K.exportBoard(p,b).files.find(f=>f.name.endsWith(".kicad_pro")).content), power=net.classes.find(c=>c.name==="Power");
    assert.deepEqual([power.track_width,power.clearance],[.5,.3],"a class takes the width and clearance its nets' rules share");
    // A schematic net class directive can name a net the board does not have: it has no rule of its own.
    R.store(b,p,R.normalize({list,netClasses:{Power:["VBUS","VSYS","VAUX"]}}));
    const wider=JSON.parse(K.exportBoard(p,b).files.find(f=>f.name.endsWith(".kicad_pro")).content).net_settings.classes.find(c=>c.name==="Power");
    assert.deepEqual([wider.track_width,wider.clearance,wider.nets],[.5,.3,["VAUX","VBUS","VSYS"]],"a class member not on the board does not reset the class's sizes");
    // A KiCad import puts the board clearance above a smaller class clearance (rules.js migrate): the
    // class still writes its nets' own clearance, not the pair clearance the board rule raises.
    R.store(b,p,R.normalize({list:[own("clearance","Board",9,{priority:1,scope:{kind:"all"},scope2:{kind:"all"},gap:.4}),...list.map(r=>({...r,priority:r.priority+1}))],netClasses:{Power:["VBUS","VSYS"]}}));
    const thin=JSON.parse(K.exportBoard(p,b).files.find(f=>f.name.endsWith(".kicad_pro")).content).net_settings.classes.find(c=>c.name==="Power");
    assert.equal(thin.clearance,.3,"a class clearance below the board's is the class's own");
  }
  const imported=reimport(out);
  // Use the real selected-file link path with the custom rules companion included.
  const linked=I.readSet(inputs), p=A.project("Imported Via classes");
  p.documents=linked.flatMap(r=>r.documents);p.library=linked.flatMap(r=>r.library);
  WaffleImportLink.reconcile(p,p.documents);A.validate(p);
  verify(p);
  assert.deepEqual(classRows(p),classRows(native),"assigned class and actual preferred dimensions survive exchange");
  const projectFile=JSON.parse(out.files.find(f=>f.name.endsWith(".kicad_pro")).content);
  delete projectFile.board.design_settings.rules.min_via_diameter;
  const preferencesOnly=reimport({...out,files:[{name:inputs[1].name,content:JSON.stringify(projectFile)}]});
  verify(preferencesOnly.project,false);
  assert.equal(R.resolver(imported.board,{project:imported.project}).viaLimits("POWER").minDiameter,.42,"project minimum is independent of the class");
  console.log("PASS native bytes, authored via DRC, placement, router and KiCad class/constraint round trip");
}

// ------------------------------------------------------------------ 1. a board with everything
const project = WaffleParts.example(), board = project.documents.find(d => d.kind === "pcb"), defs = defsOf(project);
const o = board.outline;
// Pours: a GND plane on Bottom over the whole board (thermal reliefs, poured around every
// other-net pad, track and via, so its fill has holes), a VDD pour on Top with a higher
// priority and direct connections, a hatched GND pour on Top, and a cut-out.
const gnd = PP.make(o.map(p => [...p]), {net: "GND", layer: "Bottom", name: "GND plane", reliefAirGap: .3, reliefConductorWidth: .35, clearance: .25});
const vdd = PP.make([[2, 2], [12, 2], [12, 10], [2, 10]], {net: "VDD", layer: "Top", connectStyle: "direct", pourIndex: -1, removeDeadCopper: false});
const hatch = PP.make([[20, 12], [34, 12], [34, 20], [20, 20]], {net: "GND", layer: "Top", fillMode: "hatched", hatchPitch: .8, hatchWidth: .25, hatchAngle: 45, removeDeadCopper: false});
const cut = PP.make([[5, 15], [9, 15], [9, 19], [5, 19]], {layer: "Bottom", cutout: true});
board.items.push(gnd, vdd, hatch, cut);
PP.apply(board, defs, {project});
const fills = board.pcbDrawing.pours.filter(r => r.polygon);
assert.ok(fills.some(r => r.count > 1), "the GND plane fill has holes");
// Keep-outs: an all-layer region, a Top-only region and an all-layer keep-out track.
board.items.push({id: "ko-all", kind: "graphic", layer: "Keepout", points: [[30, 2], [34, 2], [34, 6], [30, 6], [30, 2]], fill: true, closed: true, width: 0});
board.items.push({id: "ko-top", kind: "graphic", layer: "Top", keepout: true, points: [[26, 2], [28, 2], [28, 4], [26, 4], [26, 2]], fill: true, closed: true, width: 0});
board.items.push({id: "ko-line", kind: "graphic", layer: "Keepout", points: [[14, 20.5], [20, 20.5]], width: .4});
// Teardrops on pads and vias (clearance checking needs the router; not loaded here).
const drops = WaffleTeardrops.plan(board, defs, {clearance: false});
assert.ok(drops.add.length > 0, "teardrops planned");
WaffleTeardrops.apply(board, drops);
const teardrops = board.items.filter(i => i.teardrop === true || /^teardrop:/.test(i.groupId || ""));
// A net-assigned copper fill, board text and dimensions.
board.items.push({id: "fill-vin", kind: "graphic", layer: "Top", net: "VIN", points: [[1, 12], [3, 12], [3, 14], [1, 14], [1, 12]], fill: true, closed: true, width: 0});
board.items.push({id: "note", kind: "label", x: 4, y: 21, text: "Rev A — round trip", size: 1, layer: "Silk"});
board.items.push(D.dimensionItem("linear", [[0, 0], [36, 0]], {id: "dim-w", offset: -3, layer: "Mechanical 2"}));
board.items.push(D.dimensionItem("aligned", [[0, 1.5], [1.5, 0]], {id: "dim-chamfer", offset: 2, layer: "Mechanical 2"}));
board.items.push(D.dimensionItem("radial", [[18, 11], [20, 11]], {id: "dim-r", layer: "Mechanical 2"}));
// Rules: a Power net class with its own width and clearance, a wider board clearance for one
// net, board minimums, mask expansion and a differential pair.
const rules = R.create();
rules.netClasses = {Power: ["VIN", "VDD", "GND"]};
rules.diffPairs = [{name: "OUT", positive: "BUF", negative: "VOUT"}];
const add = (type, props) => { const t = R.types[type], r = {id: type + "-x" + rules.list.length, type, name: props.name, comment: "", enabled: true, priority: 1, scope: {kind: "all"}, ...(t.two ? {scope2: {kind: "all"}} : {})};
  for (const f of t.fields) r[f.key] = Array.isArray(f.def) ? [...f.def] : f.def && typeof f.def === "object" ? {...f.def} : f.def;
  for (const x of rules.list.filter(x => x.type === type)) x.priority++;
  rules.list.push(Object.assign(r, props)); };
add("width", {name: "PowerWidth", scope: {kind: "netclass", value: "Power"}, min: .4, preferred: .5, max: 2});
add("clearance", {name: "PowerClearance", scope: {kind: "netclass", value: "Power"}, gap: .3});
add("clearance", {name: "VINWide", scope: {kind: "net", value: "VIN"}, gap: .35});
add("diffPairsRouting", {name: "OUTPair", scope: {kind: "diffpair", value: "OUT"}, widthMin: .12, widthPreferred: .15, widthMax: .2, gapMin: .12, gapPreferred: .15, gapMax: .2, maxUncoupled: 3});
add("length", {name: "OUTLength", scope: {kind: "diffpair", value: "OUT"}, min: 0, max: 50});
add("viaStyle", {name: "ComponentVias", scope: {kind: "component", value: "U1"}, holeMin: .25});
rules.list.find(r => r.type === "solderMask").expansion = .05;
R.store(board, project, rules);  // the board's rules in the project rule book; classes and pairs go to the signal model
const frozen = JSON.stringify(project);
const out = K.exportBoard(project, board);
assert.equal(JSON.stringify(project), frozen, "export leaves the project unchanged");
assert.equal(out.content, K.exportBoard(project, board.id).content, "deterministic");
const tree = parse(out.content);
const stamps = [...out.content.matchAll(/\(tstamp ([0-9a-f-]+)\)/g)].map(m => m[1]);
assert.equal(new Set(stamps).size, stamps.length, "unique tstamps");
// Zones in the file.
const zones = kids(tree, "zone"), keepZones = zones.filter(z => kids(z, "keepout").length), copperZones = zones.filter(z => !kids(z, "keepout").length);
const nonCutPours = [gnd, vdd, hatch];
assert.equal(copperZones.length, nonCutPours.length + teardrops.length + 1, "zones: pours + teardrops + net fill");
assert.equal(keepZones.length, 4, "keep-out zones: the cut-out, two keep-out regions and the keep-out track band");
// KiCad 6 and later read a copper zone without (filled_areas_thickness no) as KiCad 5's, its fill stroked
// min_thickness wide, and refuse a zone on "*.Cu" (a pad's wildcard) as on an undefined layer.
assert.deepEqual(copperZones.map(z => kids(z, "filled_areas_thickness")[0]?.[1]), copperZones.map(() => "no"), "every copper zone's fill is its outline");
assert.deepEqual(keepZones.map(z => kids(z, "filled_areas_thickness").length), keepZones.map(() => 0), "a rule area has no fill");
assert.ok(zones.every(z => [...kids(z, "layer"), ...kids(z, "layers")].every(l => l.slice(1).every(n => /^(F|B|In\d+)\.Cu$/.test(n)))), "zones name their copper layers");
assert.deepEqual(kids(keepZones.find(z => kids(z, "layers").length), "layers")[0].slice(1), ["F.Cu", "B.Cu"], "an all-layer keep-out lists the board's copper");
const zoneOf = name => copperZones.find(z => kids(z, "name")[0]?.[1] === name);
const gz = zoneOf("GND plane");
assert.equal(kids(gz, "net_name")[0][1], "GND"); assert.equal(kids(gz, "layer")[0][1], "B.Cu");
assert.deepEqual(kids(gz, "connect_pads")[0].slice(1).filter(x => !Array.isArray(x)), [], "relief: no connect_pads mode");
assert.equal(+kids(kids(gz, "connect_pads")[0], "clearance")[0][1], .25);
const gfill = kids(gz, "fill")[0];
assert.equal(gfill[1], "yes"); assert.equal(+kids(gfill, "thermal_gap")[0][1], .3); assert.equal(+kids(gfill, "thermal_bridge_width")[0][1], .35);
assert.ok(kids(gz, "filled_polygon").length >= 1, "stored fill written");
const vz = copperZones.find(z => kids(z, "net_name")[0][1] === "VDD" && !/Teardrop/.test(kids(z, "name")[0]?.[1] || ""));
assert.equal(kids(vz, "connect_pads")[0][1], "yes"); assert.equal(+kids(vz, "priority")[0][1], 1);
assert.equal(+kids(kids(vz, "fill")[0], "island_removal_mode")[0][1], 1);
const hz = copperZones.find(z => kids(kids(z, "fill")[0], "mode")[0]?.[1] === "hatch");
assert.ok(hz, "hatched zone"); assert.equal(+kids(kids(hz, "fill")[0], "hatch_thickness")[0][1], .25); assert.ok(near(+kids(kids(hz, "fill")[0], "hatch_gap")[0][1], .55));
// Dimensions: linear -> orthogonal, aligned -> aligned, radial -> plain graphics.
const dims = kids(tree, "dimension");
assert.deepEqual(dims.map(d => kids(d, "type")[0][1]).sort(), ["aligned", "orthogonal"]);
assert.equal(out.counts.dimensions, 2);
assert.ok(out.diagnostics.some(m => /Radial and angular/.test(m)));
// Companions: .kicad_pro net classes and .kicad_dru rules.
const pro = JSON.parse(out.files.find(f => f.name.endsWith(".kicad_pro")).content), dru = out.files.find(f => f.name.endsWith(".kicad_dru")).content;
const power = pro.net_settings.classes.find(c => c.name === "Power"), dflt = pro.net_settings.classes.find(c => c.name === "Default");
assert.equal(power.track_width, .5); assert.equal(power.clearance, .3); assert.deepEqual(power.nets.sort(), ["GND", "VDD", "VIN"]);
assert.equal(dflt.clearance, .2);
assert.deepEqual(pro.net_settings.netclass_patterns.map(p => p.pattern).sort(), ["GND", "VDD", "VIN"]);
assert.equal(pro.board.design_settings.rules.solder_mask_clearance, .05);
assert.match(out.content, /\(pad_to_mask_clearance 0\.05\)/);
const druTree = parse("(dru " + dru + ")");
const druRules = kids(druTree, "rule"), ruleNamed = name => druRules.find(r => r[1] === name);
assert.equal(kids(druTree, "version")[0][1], "1");
assert.equal(kids(ruleNamed("PowerWidth"), "condition")[0][1], "A.NetClass == 'Power'");
assert.deepEqual(kids(ruleNamed("PowerWidth"), "constraint")[0].slice(1).map(x => Array.isArray(x) ? x.join(" ") : x), ["track_width", "min 0.4mm", "opt 0.5mm", "max 2mm"]);
assert.equal(kids(ruleNamed("VINWide"), "condition")[0][1], "A.NetName == 'VIN'");
assert.equal(kids(ruleNamed("OUTPair"), "condition")[0][1], "(A.NetName == 'BUF' || A.NetName == 'VOUT')");
assert.ok(kids(ruleNamed("OUTPair"), "constraint").some(c => c[1] === "diff_pair_gap"));
assert.ok(kids(ruleNamed("OUTPair"), "constraint").some(c => c[1] === "diff_pair_uncoupled"));
assert.ok(ruleNamed("OUTLength"), "length rule");
assert.ok(!ruleNamed("ComponentVias"), "component scopes are not guessed");
assert.ok(out.diagnostics.some(m => /components, component classes/.test(m)));
// Priority: later rules win in KiCad, so the highest Waffle priority comes last.
assert.ok(druRules.indexOf(ruleNamed("VINWide")) > druRules.indexOf(ruleNamed("PowerClearance")), "priority order");

// ------------------------------------------------------------------ 2. read it back
const back = reimport(out), b2 = back.board;
const s1 = summary(board), s2 = summary(b2);
// Every pour, teardrop and net fill comes back as a pour; the Waffle-only pour tags (teardrop) do not.
assert.equal(s2.pours, nonCutPours.length + teardrops.length + 1, "pours back");
assert.equal(s2.parts, s1.parts, "footprints (synthetic BoardPad wrappers unwrap back to free pads)");
assert.equal(b2.items.filter(i => i.kind === "pad").length, board.items.filter(i => i.kind === "pad").length, "free pads back");
assert.equal(s2.tracks, s1.tracks, "track segments");
assert.equal(s2.vias, s1.vias, "vias");
assert.equal(s2.nets, s1.nets, "nets");
const polys = b2.items.filter(i => i.kind === "polygon");
// The fill stored above is out of date by now: the keep-outs, teardrops, net fill and rules came
// after it. The file carries the fill the fabrication outputs plot for the board as it stands.
const fillOf = (regions, id) => regions.filter(r => r.polygon === id).reduce((s, r) => s + regionArea(r), 0);
// The saved fill_polygon holds each true arc as chords within 0.5 um of it (kicad-export.js FILL_CHORD).
const chordSlack = (regions, id) => 5e-4 * regions.filter(r => r.polygon === id && r.arcs?.length)
  .flatMap(r => WafflePCBPours.contourEdges(r).flat()).filter(e => e.kind === "arc").reduce((s, e) => s + e.radius * Math.abs(e.sweep) * Math.PI / 180, 0);
const plotted = PP.outputCopper(board, defs, {project, evaluatedOnly: true});
assert.ok(plotted.filled.includes(gnd.id), "the GND plane is out of date when it is saved");
assert.ok(Math.abs(fillOf(plotted.regions, gnd.id) - fillOf(fills, gnd.id)) > 1, "the stale and the current GND fill differ");
for (const src of nonCutPours) {
  const got = polys.find(p => p.layer === src.layer && p.net === src.net && p.points.length === src.points.length && src.points.every(q => p.points.some(r => nearP(q, r))));
  assert.ok(got, "pour " + (src.name || src.net + " " + src.layer) + " outline");
  assert.equal(got.connectStyle, src.connectStyle === "auto" ? "relief" : src.connectStyle, "connect style");
  assert.equal(got.fillMode, src.fillMode, "fill mode");
  assert.equal(got.removeDeadCopper, src.removeDeadCopper, "island removal");
  if (src.reliefAirGap) assert.ok(near(got.reliefAirGap, src.reliefAirGap), "relief gap");
  if (src.fillMode === "hatched") { assert.ok(near(got.hatchWidth, src.hatchWidth)); assert.ok(near(got.hatchPitch, src.hatchPitch)); assert.equal(got.hatchAngle, src.hatchAngle); }
  // The zone keeps its own clearance, as the least it fills at.
  if (src.clearance != null) assert.ok(near(got.clearance, src.clearance) && got.clearanceMode === "minimum", "clearance");
  // Saved fill: the same copper area as the outputs' (holes included, fractured into one ring per island).
  const before = fillOf(plotted.regions, src.id);
  const after = fillOf(b2.pcbDrawing?.pours || [], got.id);
  assert.ok(before > 0 && Math.abs(after - before) <= Math.max(1e-3, before * 1e-5) + chordSlack(plotted.regions, src.id), "fill area " + (src.name || src.net) + ": " + before + " -> " + after);
  src.back = got;
}
// Priority order survives: the VDD pour (lowest pour index) still pours first.
assert.ok(vdd.back.pourIndex < gnd.back.pourIndex, "pour order");
// Keep-outs come back as filled keep-out areas: on the Keep-Out layer, or on their one copper layer.
const backKeep = b2.items.filter(i => i.kind === "graphic" && (i.layer === "Keepout" || i.keepout === true));
assert.equal(backKeep.length, keepZones.length, "keep-outs back");
assert.ok(backKeep.every(i => i.fill === true), "keep-outs back as areas, not outlines");
assert.ok(backKeep.some(i => i.layer === "Top" && i.keepout === true), "the single-layer keep-out keeps its layer");
// Net classes come back as per-net rules with the same clearance and width.
assert.ok(back.project.rules, "rules back from the .kicad_pro");
const rq = (doc, p, type, net) => R.query(doc, type, {net}, {project: p});
for (const net of ["VDD", "GND"]) {
  assert.equal(rq(b2, back.project, "clearance", net).gap, rq(board, project, "clearance", net).gap, net + " clearance");
  assert.equal(rq(b2, back.project, "width", net).preferred, .5, net + " width (KiCad's class width is the preferred width)");
  assert.equal(rq(b2, back.project, "width", net).min, pro.board.design_settings.rules.min_track_width, net + " minimum width is the board's");
}
assert.equal(rq(b2, back.project, "clearance", "FILTER").gap, .2, "default class");
// Text and the dimension texts' labels survive as board text.
assert.ok(b2.items.some(i => i.kind === "label" && i.text === "Rev A — round trip"), "board text");
// Exporting the import again writes the same KiCad objects.
const again = K.exportBoard(back.project, b2);
for (const k of ["footprints", "pads", "segments", "vias", "zones", "zoneFills"]) assert.equal(again.counts[k], out.counts[k], "re-export " + k);
console.log("PASS KiCad round trip: " + [s2.parts + " footprints", s2.tracks + " segments", s2.vias + " vias", out.counts.zones + " zones (" + out.counts.zoneFills + " stored fills, " +
  teardrops.length + " teardrops)", keepZones.length + " keep-outs", out.counts.dimensions + " dimensions", s2.nets + " nets", druRules.length + " custom rules"].join(", "));

// ------------------------------------------------------------------ 2b. edits and a KiCad source saved back
{
  // An edit after the pour: the save carries the copper the outputs plot, not the fill from before the move.
  const p3 = A.clone(project), b3 = p3.documents.find(d => d.id === board.id), d3 = defsOf(p3);
  const zoneFill = text => kids(kids(parse(text), "zone").find(z => kids(z, "name")[0]?.[1] === "GND plane"), "filled_polygon");
  const first = K.exportBoard(p3, b3), via = b3.items.find(i => i.kind === "via" && i.net !== "GND");
  via.x += 1.5; via.y += 1;
  const moved = K.exportBoard(p3, b3), want = PP.outputCopper(b3, d3, {project: p3, evaluatedOnly: true}).regions;
  assert.notDeepEqual(zoneFill(moved.content), zoneFill(first.content), "the saved fill follows a moved via");
  const m = reimport(moved), mg = m.board.items.find(i => i.kind === "polygon" && i.name === "GND plane");
  const got = fillOf(m.board.pcbDrawing.pours, mg.id), exact = fillOf(want, gnd.id);
  assert.ok(exact > 0 && Math.abs(got - exact) <= exact * 1e-5 + chordSlack(want, gnd.id), "saved fill after the move: " + exact + " -> " + got);
  // The repoured fill keeps its clearances as true arcs over sparse vertices; the Gerber plots the arcs. The saved
  // filled_polygon follows each arc to 0.5 um, where the sparse vertices alone leave chords up to 12 um inside a clearance.
  const arcs = want.filter(r => r.polygon === gnd.id).flatMap(r => WafflePCBPours.contourEdges(r).flat()).filter(e => e.kind === "arc");
  const savedRings = m.board.pcbDrawing.pours.filter(r => r.polygon === mg.id).flatMap(ringsOf);
  let worst = 0;
  for (const e of arcs) for (let k = 1; k < 8; k++) {
    const t = (e.start + e.sweep * k / 8) * Math.PI / 180, q = [e.center[0] + e.radius * Math.cos(t), e.center[1] - e.radius * Math.sin(t)];
    let d = Infinity;
    for (const ring of savedRings) for (let i = 0; i < ring.length; i++) d = Math.min(d, A.nearSegment(q, ring[i], ring[(i + 1) % ring.length]));
    worst = Math.max(worst, d);
  }
  assert.ok(arcs.length > 10 && worst <= 5e-4 + 2e-6, "the saved fill follows the pour's " + arcs.length + " arcs to " + worst + " mm");
  console.log("PASS KiCad save after an edit carries the outputs' pour fill, arcs included");
}
{
  // A designator laid out by its Altium source box (sourceTextBox, ink mode) after the part is renamed (a
  // duplicate, or an edited designator): the box no longer names the text, but its ink mode still places it
  // (pcb-text.js layout). KiCad justifies text by its glyph metrics, so the save writes the strokes Waffle plots.
  const p4 = A.clone(project), b4 = p4.documents.find(d => d.id === board.id), part = b4.items.find(i => i.kind === "part" && i.ref);
  const label = {field: "ref", at: [1.5, -2], angle: 0, layer: "Silk", size: .635, width: .1234, justify: "bottom-center", mirrored: false,
    sourceTextBox: {font: "stroke", strokeFont: "default", strokeWidth: .1234, mode: "ink", size: .635, height: .761794, width: 1.184991,
      sourceJustify: "bottom-center", text: part.ref + "0", writingOffset: [-.529, -.1234]}};
  part.boardLabels = [label];
  const text = WafflePCBAppearance.annotationText(part, label), put = q => A.world(q, {x: text.x, y: text.y, angle: text.angle});
  const want = WafflePCBText.layoutItem(text, "Silk").strokes.flatMap(s => s.points.slice(1).map((q, i) => [put(s.points[i]), put(q)]));
  const back = reimport({name: "renamed.kicad_pcb", content: K.exportBoard(p4, b4).content});
  const fp = back.board.items.find(i => i.kind === "part" && i.ref === part.ref), def = back.project.library.find(d => d.id === fp.def);
  const strokes = def.footprint.shapes.filter(s => s.kind === "path" && near(s.width, .1234, 1e-6));
  assert.ok(!def.footprint.shapes.some(s => s.kind === "text" && s.text === part.ref), "the designator is not saved as KiCad text");
  assert.equal(strokes.length, want.length, "one saved stroke per stroke Waffle plots");
  for (const [a, b] of want) assert.ok(strokes.some(s => nearP(s.points[0], a, 1e-5) && nearP(s.points.at(-1), b, 1e-5)), "stroke " + a + " " + b);
  console.log("PASS KiCad save of a renamed Altium designator writes the strokes Waffle plots");
}
{
  // demo.kicad_pcb (this repository's own fixture): an arc track, an oval through-hole pad, a
  // chamfered rectangle, a trapezoid and a custom pad are saved as the records they were read from.
  const demo = fs.readFileSync(path.join(__dirname, "../fixtures/import/demo.kicad_pcb"), "utf8");
  const src = reimport({name: "demo.kicad_pcb", content: demo}), saved = K.exportBoard(src.project, src.board), t = parse(saved.content);
  const nums = (v, name) => kids(v, name)[0].slice(1).map(Number), netName = id => kids(t, "net").find(n => n[1] === String(id))[2];
  const arcs = kids(t, "arc");
  assert.equal(arcs.length, 1, "one arc track");
  assert.equal(kids(t, "segment").length, kids(parse(demo), "segment").length, "no chords beside it");
  assert.deepEqual([nums(arcs[0], "start"), nums(arcs[0], "end"), nums(arcs[0], "width"), kids(arcs[0], "layer")[0][1], netName(nums(arcs[0], "net")[0])],
    [[20, 20], [25, 25], [.25], "F.Cu", "SIG"]);
  assert.ok(nearP(nums(arcs[0], "mid"), [21.464466, 23.535534], 1e-5), "arc midpoint");
  assert.equal(saved.counts.arcs, 1);
  const padsOf = (tree, ref) => kids(kids(tree, "footprint").find(f => f.some(c => Array.isArray(c) && c[2] === ref && /reference/i.test(c[1]))), "pad");
  const pad = (tree, ref, number) => padsOf(tree, ref).find(q => q[1] === number);
  const oval = pad(t, "J1", "2");
  assert.deepEqual([oval[3], nums(oval, "size"), kids(oval, "drill")[0].slice(1)], ["oval", [1.7, 2.2], ["oval", "1", "1.4"]], "a capsule is KiCad's oval");
  const chamfer = pad(t, "U2", "1");
  assert.deepEqual([chamfer[3], nums(chamfer, "size"), nums(chamfer, "chamfer_ratio"), kids(chamfer, "chamfer")[0].slice(1)], ["roundrect", [1.2, 1.2], [.25], ["top_left"]]);
  const trapezoid = pad(t, "U2", "2");
  assert.deepEqual([trapezoid[3], nums(trapezoid, "size"), nums(trapezoid, "rect_delta")], ["trapezoid", [1, 1.4], [0, .4]]);
  const custom = pad(t, "U2", "3"), poly = kids(kids(custom, "primitives")[0], "gr_poly")[0];
  assert.deepEqual([custom[3], nums(custom, "size"), kids(kids(custom, "options")[0], "anchor")[0][1]], ["custom", [.5, .5], "rect"], "a custom pad keeps its anchor");
  assert.deepEqual(kids(kids(poly, "pts")[0], "xy").map(v => v.slice(1).map(Number)), [[-.5, -.5], [.8, -.5], [.8, .9], [-.5, .5]]);
  assert.ok(!saved.diagnostics.some(m => /64-sided/.test(m)), "no ellipse stands in for a capsule");
  // The other forms, turned: a trapezoid along X, an octagon-like chamfer on every corner, and an
  // anchor that no longer fits its outline. Rounded corners beside a chamfer stay an outline.
  // A slot cut into the outline between the corners of a 0.5 mm anchor, and through it.
  const notch = [[-1, -1], [1, -1], [1, 1], [.05, 1], [.05, -.1], [-.05, -.1], [-.05, 1], [-1, 1]];
  const board2 = `(kicad_pcb (version 20221018) (generator test) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (net 0 "")
    (footprint "Forms" (layer "F.Cu") (at 10 10 30) (property "Reference" "U9" (at 0 -3) (layer "F.SilkS"))
      (pad "1" smd trapezoid (at 0 0) (size 1.4 1) (rect_delta 0.3 0) (layers "F.Cu"))
      (pad "2" smd roundrect (at 3 0 90) (size 2 1) (roundrect_rratio 0) (chamfer_ratio 0.2) (chamfer top_left top_right bottom_left bottom_right) (layers "F.Cu"))
      (pad "3" smd roundrect (at 6 0) (size 2 1) (roundrect_rratio 0.2) (chamfer_ratio 0.2) (chamfer bottom_right) (layers "F.Cu"))
      (pad "4" smd custom (at 9 0) (size 0.4 0.4) (layers "F.Cu") (options (clearance outline) (anchor circle))
        (primitives (gr_poly (pts (xy -1 -1) (xy 1 -1) (xy 0 1)) (width 0) (fill yes))))
      (pad "5" smd oval (at 12 0) (size 2 1) (layers "F.Cu"))
      (pad "6" smd custom (at 15 0) (size 0.5 0.5) (layers "F.Cu") (options (clearance outline) (anchor rect))
        (primitives (gr_poly (pts (xy -1 -1) (xy 1 -1) (xy 1 1) (xy 0 1.2) (xy -1 1)) (width 0) (fill yes))))
      (pad "7" smd custom (at 18 0) (size 0.5 0.5) (layers "F.Cu") (options (clearance outline) (anchor rect))
        (primitives (gr_poly (pts ${"NOTCH"}) (width 0) (fill yes))))
      (pad "8" smd roundrect (at 21 0) (size 2 1) (roundrect_rratio 0) (chamfer_ratio 0.5) (chamfer top_left top_right) (layers "F.Cu"))
      (pad "9" smd roundrect (at 24 0) (size 2 1) (roundrect_rratio 0) (chamfer_ratio 0.5) (chamfer top_left bottom_left) (layers "F.Cu"))))`
    .replace("NOTCH", notch.map(v => "(xy " + v.join(" ") + ")").join(" "));
  const forms = reimport({name: "forms.kicad_pcb", content: board2}), t2 = parse(K.exportBoard(forms.project, forms.board).content);
  const f = number => pad(t2, "U9", number);
  assert.deepEqual([f("1")[3], nums(f("1"), "size"), nums(f("1"), "rect_delta")], ["trapezoid", [1.4, 1], [.3, 0]]);
  assert.deepEqual([f("2")[3], nums(f("2"), "size"), nums(f("2"), "chamfer_ratio"), kids(f("2"), "chamfer")[0].slice(1)],
    ["roundrect", [2, 1], [.2], ["top_left", "top_right", "bottom_left", "bottom_right"]]);
  assert.equal(f("3")[3], "custom", "sampled round corners stay an outline");
  assert.deepEqual([f("4")[3], nums(f("4"), "size"), kids(kids(f("4"), "options")[0], "anchor")[0][1]], ["custom", [.4, .4], "circle"]);
  assert.deepEqual([f("5")[3], nums(f("5"), "size")], ["oval", [2, 1]]);
  const fp = forms.project.library.find(d => d.footprint?.pads.some(q => q.number === "4")).footprint;
  fp.pads.find(q => q.number === "4").poly = [[.5, .5], [2, .5], [1, 2]];  // the outline moved off its anchor
  const off = pad(parse(K.exportBoard(forms.project, forms.board).content), "U9", "4");
  assert.deepEqual([nums(off, "size"), kids(kids(off, "options")[0], "anchor")[0][1]], [[.01, .01], "circle"], "an anchor outside its outline is not written");
  // KiCad's copper is the anchor and the outline together. An anchor is kept only while the whole of
  // it lies within the outline: with a notch through it, it would fill copper Waffle does not have.
  const anchorOf = v => [nums(v, "size"), kids(kids(v, "options")[0], "anchor")[0][1]];
  assert.deepEqual(anchorOf(f("6")), [[.5, .5], "rect"]);
  const fpPad = number => fp.pads.find(q => q.number === number);
  fpPad("6").poly = notch.map(v => [...v]);
  assert.deepEqual(anchorOf(pad(parse(K.exportBoard(forms.project, forms.board).content), "U9", "6")), [[.01, .01], "circle"], "an anchor cut by its outline is not written");
  assert.deepEqual([fpPad("7").poly.length, fpPad("7").poly.filter(v => Math.abs(v[1] - .25) < 1e-6).length], [8, 2], "the same pad read from a file is the anchor and the outline together: the notch stops at the anchor");
  // A chamfer of half the short side reaches the middle of that side.
  for (const [number, corners] of [["8", ["top_left", "top_right"]], ["9", ["top_left", "bottom_left"]]])
    assert.deepEqual([f(number)[3], nums(f(number), "size"), nums(f(number), "chamfer_ratio"), kids(f(number), "chamfer")[0].slice(1)], ["roundrect", [2, 1], [.5], corners]);
  // Three points at the file's precision do not hold a sliver of an arc: 0.05 degrees of a 5 mm
  // radius reads back as 13.9 mm. Those keep their chords, and every arc written reads back as itself.
  const arcTrack = src.board.items.find(i => i.kind === "track" && A.pathArc(i));
  const sweeps = [.05, .5, 20];
  for (const [k, sweep] of sweeps.entries()) {
    const arc = {kind: "arc", c: [30.1234567, 40 + 12 * k + .7654321], r: 5, start: 17, end: 17 + sweep, ccw: true};
    src.board.items.push({...A.clone(arcTrack), id: "sliver" + k, arc, points: A.arcProjection(arc)});
  }
  const slivers = K.exportBoard(src.project, src.board), written = kids(parse(slivers.content), "arc");
  const radius = v => I.geom.circle3(nums(v, "start"), nums(v, "mid"), nums(v, "end")).r;
  assert.deepEqual(written.map(v => Math.round(radius(v) * 1000) / 1000), [5, 5], "the arcs written: " + written.map(radius));
  assert.equal(kids(parse(slivers.content), "segment").length, kids(t, "segment").length + 4, "two slivers as two chords each");
  assert.equal(slivers.counts.arcs, 2);
  console.log("PASS KiCad source saved back: arc track, oval, chamfered, trapezoid and custom pads in their own records");
}

// ------------------------------------------------------------------ 3. project export
{
  const zipOut = K.exportProject(project, board);
  const names = zipOut.files.map(f => f.name).sort();
  const base = K.nameFor(board.name, "");
  assert.deepEqual(names, [base + ".kicad_dru", base + ".kicad_pcb", base + ".kicad_pro", base + ".kicad_sch"].sort());
  assert.ok(zipOut.bytes instanceof Uint8Array && zipOut.bytes[0] === 0x50 && zipOut.bytes[1] === 0x4b, "zip");
  // The root sheet and the board import as one linked project.
  const res = I.readSet(zipOut.files.filter(f => /\.kicad_(pcb|sch|pro)$/.test(f.name)).map(f => file(f.name, f.content)));
  const p = A.project("Zip"); p.documents = res.flatMap(r => r.documents); p.library = res.flatMap(r => r.library); WaffleImportLink.reconcile(p, p.documents); A.validate(p);
  const sch = p.documents.find(d => d.kind === "schematic"), pcb = p.documents.find(d => d.kind === "pcb");
  const linked = sch.items.filter(i => i.kind === "part").filter(s => pcb.items.some(b => b.kind === "part" && b.link === s.link)).length;
  assert.equal(linked, sch.items.filter(i => i.kind === "part").length, "every symbol links to its footprint");
  console.log("PASS KiCad project export: " + names.join(", ") + "; " + linked + " linked parts");
}

// ------------------------------------------------------------------ 3a. a sheet placed twice
// A root sheet places child.kicad_sch twice; its resistor is R1 in one placement and R2 in the other,
// and its power symbol is #PWR02 and #PWR03. Saved as a KiCad project, every placement keeps its own
// designator (KiCad reported annotation errors and merged R1 and R2 in the netlist), every power symbol
// has its own reference across the sheets (the sheets numbered theirs from #PWR001 each), the board's
// footprints name their symbol through its sheet (a path without it links nothing), a part marked do
// not populate says so, the library symbol keeps its name, and the objects read from KiCad keep their UUIDs.
// Net and pin names keep KiCad's overbar markup (~{OUT} is a net of its own, not OUT). Two resistors with
// different footprints share one library symbol, as in the source.
{
  const u = (g, k) => g + "0000000-0000-4000-8000-0000000000" + String(k).padStart(2, "0"), ROOT = u(1, 1), SA = u(2, 1), SB = u(2, 2), R1 = u(4, 1);
  const font = "(effects (font (size 1.27 1.27)))", hidden = "(effects (font (size 1.27 1.27)) hide)";
  const gnd = `(symbol "power:GND" (power) (pin_names (offset 0)) (in_bom yes) (on_board yes)
      (property "Reference" "#PWR" (at 0 -6.35 0) ${hidden}) (property "Value" "GND" (at 0 -3.81 0) ${font})
      (symbol "GND_0_1" (polyline (pts (xy 0 0) (xy 0 -1.27) (xy 1.27 -1.27) (xy 0 -2.54) (xy -1.27 -1.27) (xy 0 -1.27)) (stroke (width 0) (type default)) (fill (type none))))
      (symbol "GND_1_1" (pin power_in line (at 0 0 270) (length 0) hide (name "GND" ${font}) (number "1" ${font}))))`;
  const res = `(symbol "Device:R" (pin_numbers hide) (pin_names (offset 0)) (in_bom yes) (on_board yes)
      (property "Reference" "R" (at 2.032 0 90) ${font}) (property "Value" "R" (at 0 0 90) ${font}) (property "Footprint" "" (at 0 0 0) ${hidden})
      (symbol "R_0_1" (rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none))))
      (symbol "R_1_1" (pin passive line (at 0 3.81 270) (length 1.27) (name "~" ${font}) (number "1" ${font}))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~{CS}" ${font}) (number "2" ${font}))))`;
  const placed = refs => `(instances (project "p" ${refs.map(([path, ref]) => `(path "${path}" (reference "${ref}") (unit 1))`).join(" ")}))`;
  const sheet = (id, x, name, page) => `(sheet (at ${x} 25.4) (size 25.4 12.7) (stroke (width 0.1524) (type solid)) (fill (color 0 0 0 0.0000)) (uuid ${id})
    (property "Sheetname" "${name}" (at ${x} 24.6884 0) ${font}) (property "Sheetfile" "child.kicad_sch" (at ${x} 38.6846 0) ${font})
    (instances (project "p" (path "/${ROOT}" (page "${page}")))))`;
  const rootSheet = `(kicad_sch (version 20230121) (generator test) (uuid ${ROOT}) (paper "A4")
  (lib_symbols ${gnd})
  (symbol (lib_id "power:GND") (at 50.8 76.2 0) (unit 1) (in_bom yes) (on_board yes) (uuid ${u(1, 2)})
    (property "Reference" "#PWR01" (at 50.8 82.55 0) ${hidden}) (property "Value" "GND" (at 50.8 80.01 0) ${font})
    (pin "1" (uuid ${u(1, 3)})) ${placed([["/" + ROOT, "#PWR01"]])})
  (no_connect (at 101.6 76.2) (uuid ${u(1, 4)}))
  ${sheet(SA, 25.4, "A", 2)} ${sheet(SB, 76.2, "B", 3)}
  (sheet_instances (path "/" (page "1"))))`;
  const childSheet = `(kicad_sch (version 20230121) (generator test) (uuid ${u(3, 1)}) (paper "A4")
  (lib_symbols ${res} ${gnd})
  (symbol (lib_id "Device:R") (at 101.6 101.6 90) (mirror y) (unit 1) (in_bom yes) (on_board yes) (dnp yes) (uuid ${R1})
    (property "Reference" "R1" (at 104.14 101.6 0) ${font}) (property "Value" "10k" (at 99.06 101.6 90) ${font}) (property "Footprint" "X:R" (at 101.6 101.6 0) ${hidden}) (property "MPN" "RC0402" (at 101.6 101.6 0) ${hidden})
    (pin "1" (uuid ${u(4, 2)})) (pin "2" (uuid ${u(4, 3)})) ${placed([["/" + ROOT + "/" + SA, "R1"], ["/" + ROOT + "/" + SB, "R2"]])})
  (symbol (lib_id "power:GND") (at 101.6 111.76 0) (unit 1) (in_bom yes) (on_board yes) (uuid ${u(4, 4)})
    (property "Reference" "#PWR02" (at 101.6 118.11 0) ${hidden}) (property "Value" "GND" (at 101.6 115.57 0) ${font})
    (pin "1" (uuid ${u(4, 5)})) ${placed([["/" + ROOT + "/" + SA, "#PWR02"], ["/" + ROOT + "/" + SB, "#PWR03"]])})
  (symbol (lib_id "Device:R") (at 127 101.6 0) (unit 1) (in_bom yes) (on_board yes) (uuid ${u(4, 9)})
    (property "Reference" "R3" (at 129.54 101.6 0) ${font}) (property "Value" "1k" (at 124.46 101.6 90) ${font}) (property "Footprint" "X:R0603" (at 127 101.6 0) ${hidden})
    (pin "1" (uuid ${u(4, 10)})) (pin "2" (uuid ${u(4, 11)})) ${placed([["/" + ROOT + "/" + SA, "R3"], ["/" + ROOT + "/" + SB, "R4"]])})
  (wire (pts (xy 101.6 105.41) (xy 101.6 111.76)) (stroke (width 0) (type default)) (uuid ${u(4, 6)}))
  (wire (pts (xy 101.6 97.79) (xy 101.6 91.44)) (stroke (width 0) (type default)) (uuid ${u(4, 7)}))
  (global_label "~{OUT}" (shape output) (at 101.6 91.44 90) (effects (font (size 1.27 1.27)) (justify left)) (uuid ${u(4, 8)})))`;
  const footprint = (ref, k, sheetId) => `(footprint "X:R" (layer "F.Cu") (uuid ${u(5, k)}) (at ${20 + k * 10} 30)
    (property "Reference" "${ref}" (at 0 -2 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15)))) (path "/${sheetId}/${R1}")
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu" "F.Mask") (net 1 "GND")) (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu" "F.Mask") (net 2 "~{OUT}")))`;
  const boardText = `(kicad_pcb (version 20221018) (generator test)
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user) (44 "Edge.Cuts" user))
  (net 0 "") (net 1 "GND") (net 2 "~{OUT}") ${footprint("R1", 1, SA)} ${footprint("R2", 2, SB)}
  (gr_rect (start 0 0) (end 100 100) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts")))`;
  const open = files => {
    const read = I.readSet(files.map(([name, text]) => file(name, text)));
    const p = A.project("p"); p.documents = read.flatMap(r => r.documents); p.library = read.flatMap(r => r.library);
    WaffleImportLink.reconcile(p, p.documents); A.validate(p);
    return p;
  };
  const save = files => { const p = open(files); return K.exportProject(p, p.documents.find(d => d.kind === "pcb")).files.filter(f => /\.kicad_(sch|pcb)$/.test(f.name)).map(f => [f.name, f.content]); };
  const source = [["p.kicad_sch", rootSheet], ["child.kicad_sch", childSheet], ["p.kicad_pcb", boardText], ["p.kicad_pro", "{}"]];
  const first = save(source), second = save(first);
  // The mirrored resistor's pins around it, as read and as its saved sheet puts them (the sheet may move on its page).
  const pinsOf = files => { const p = open(files), d = p.documents.find(x => x.name === "child"), r = d.items.find(i => i.kind === "part"); return [r.mirror, A.pins(r, p.library.find(x => x.id === r.def), "schematic").map(q => [+(q.at[0] - r.x).toFixed(4), +(q.at[1] - r.y).toFixed(4)])]; };
  assert.deepEqual(pinsOf(first), pinsOf(source), "a mirrored part is mirrored, its pins where they were");
  const names = files => { const p = open(files), d = p.documents.find(x => x.name === "child"), r = d.items.find(i => i.kind === "part");
    return [d.items.find(i => i.kind === "offsheet").text, p.library.find(x => x.id === r.def).symbol.pins.find(q => q.number === "2").name,
      ...new Set(p.documents.find(x => x.kind === "pcb").items.flatMap(i => Object.values(i.pinNets || {})))].sort(); };
  assert.deepEqual(names(source), ["GND", "~{CS}", "~{OUT}", "~{OUT}"], "a net, label and pin name keep their overbar markup");
  assert.deepEqual(names(first), names(source), "and read back the same");
  assert.equal(WaffleKiCadRecords.q("a\rb\nc"), '"a\\rb\\nc"', "a carriage return is written escaped");
  assert.equal(WaffleSexpr.parse("(t " + WaffleKiCadRecords.q("a\rb") + ")")[1], "a\rb", "and read back");
  const text = Object.fromEntries(first), child = parse(text["child.kicad_sch"]), pcbOut = parse(text["p.kicad_pcb"]);
  const symbols = [...kids(child, "symbol"), ...kids(parse(text["p.kicad_sch"]), "symbol")];
  const paths = s => kids(kids(kids(s, "instances")[0], "project")[0], "path").map(p => [p[1], kids(p, "reference")[0][1]]);
  const resistor = symbols.find(s => kids(s, "property").some(f => f[1] === "Reference" && /^R\d$/.test(f[2])));
  const byRef = Object.fromEntries(paths(resistor).map(([path, ref]) => [ref, path]));
  assert.deepEqual(Object.keys(byRef).sort(), ["R1", "R2"], "each placement keeps its designator");
  const powerRefs = symbols.filter(s => /GND/.test(kids(s, "lib_id")[0][1])).flatMap(s => paths(s).map(p => p[1]));
  assert.equal(powerRefs.length, 3, "the root's power symbol and the child's, once per placement");
  assert.equal(new Set(powerRefs).size, powerRefs.length, "power symbol references are unique across the sheets");
  assert.equal(kids(resistor, "lib_id")[0][1], "Waffle:R", "the library symbol keeps its name");
  assert.deepEqual(kids(kids(child, "lib_symbols")[0], "symbol").map(x => x[1]).filter(n => /^Waffle:R/.test(n)), ["Waffle:R"], "parts drawn the same share one library symbol");
  assert.deepEqual(kids(resistor, "mirror")[0], ["mirror", "y"], "KiCad mirrors it");
  assert.equal(kids(resistor, "dnp")[0]?.[1], "yes", "do not populate");
  assert.equal(kids(resistor, "property").find(f => f[1] === "MPN")?.[2], "RC0402", "the part's own fields");
  const uuidOf = v => kids(v, "uuid")[0]?.[1];
  assert.deepEqual([uuidOf(resistor), ...kids(child, "wire").map(uuidOf), uuidOf(kids(child, "global_label")[0])], [R1, u(4, 6), u(4, 7), u(4, 8)], "symbols, wires and labels keep their UUIDs");
  const fpPath = ref => kids(kids(pcbOut, "footprint").find(f => kids(f, "property").some(p => p[1] === "Reference" && p[2] === ref) || kids(f, "fp_text").some(p => p[2] === ref)), "path")[0]?.[1];
  for (const ref of ["R1", "R2"]) assert.equal(fpPath(ref), "/" + byRef[ref].split("/")[2] + "/" + R1, ref + "'s footprint names its symbol through its sheet");
  assert.deepEqual(second, first, "saved again, the same files");
  console.log("PASS KiCad sheet placed twice: per-placement designators, unique power references, footprint sheet paths, kept names and UUIDs");
}

// ------------------------------------------------------------------ 3b. locks
// A lock set in Waffle (or kept from the source) is written as KiCad 6's bare word and read back on
// the same object; an unlock made in Waffle leaves no lock in the file. A footprint's pads and
// drawings have no lock of their own, so none is written there.
{
  const lp = WaffleParts.example(), lb = lp.documents.find(d => d.kind === "pcb"), ldefs = defsOf(lp);
  const pour = PP.make([[2, 2], [12, 2], [12, 10], [2, 10]], {net: "GND", layer: "Bottom", name: "Locked plane"});
  lb.items.push(pour,
    {id: "lock-ko", kind: "graphic", layer: "Top", keepout: true, points: [[26, 2], [28, 2], [28, 4], [26, 4], [26, 2]], fill: true, closed: true, width: 0},
    {id: "lock-silk", kind: "graphic", layer: "Silk", points: [[20, 21], [24, 21]], width: .15},
    {id: "lock-fill", kind: "graphic", layer: "Top", net: "VIN", points: [[1, 12], [3, 12], [3, 14], [1, 14], [1, 12]], fill: true, closed: true, width: 0},
    {id: "lock-label", kind: "label", x: 4, y: 21, text: "Locked note", size: 1, layer: "Silk"},
    {id: "free-label", kind: "label", x: 4, y: 23, text: "Free note", size: 1, layer: "Silk"});
  PP.apply(lb, ldefs, {project: lp});
  const part = lb.items.find(i => i.kind === "part"), track = lb.items.find(i => i.kind === "track"), via = lb.items.find(i => i.kind === "via");
  assert.ok(part && track && via, "the example board has a part, a track and a via");
  const lockedKinds = [part, track, via, pour, ...lb.items.filter(i => /^lock-/.test(i.id))];
  for (const i of lockedKinds) i.locked = true;
  const key = i => i.kind === "part" ? "part " + i.ref : i.kind === "via" ? "via " + i.x + "," + i.y : i.kind === "label" ? "label " + i.text :
    i.kind === "polygon" ? "polygon " + i.layer + " " + i.net : i.kind + " " + (i.points?.[0] || []).map(v => Math.round(v * 1e4) / 1e4).join(",");
  const lockedKeys = d => d.items.filter(i => i.locked === true).map(key).sort();
  const want = lockedKinds.map(i => i.id === "lock-fill" ? "polygon Top VIN" : i.id === "lock-ko" ? "graphic 26,2" : key(i)).sort();
  const out = K.exportBoard(lp, lb), tree = parse(out.content);
  const flagged = (head, at = 1) => kids(tree, head).filter(n => n.slice(at).includes("locked"));
  assert.equal(flagged("footprint", 2).length, 1, "the locked footprint, after its name");
  assert.ok(kids(tree, "footprint").every(fp => fp.filter(Array.isArray).every(c => !c.includes("locked"))), "no lock inside a footprint");
  assert.equal(flagged("via").length, 1);
  assert.ok(flagged("segment").length + flagged("arc").length >= 1, "the locked track");
  assert.deepEqual(kids(tree, "gr_text").filter(n => n[1] === "locked").map(n => n[2]), ["Locked note"], "the locked label, its word before its text as KiCad reads it");
  assert.ok(kids(tree, "gr_text").every(n => !n.slice(2).includes("locked")), "no lock word after a text");
  assert.equal(flagged("gr_line").length, 1, "the locked silk line");
  assert.equal(flagged("zone").length, 3, "the locked pour, keep-out and net fill");
  const back = reimport(out);
  // The net fill comes back as a solid zone, which is a pour; the keep-out as a keep-out graphic.
  assert.deepEqual(lockedKeys(back.board).map(k => k.replace(/^polygon Top .*$/, "polygon Top VIN")).sort(), want, "each lock comes back on its own object");
  assert.equal(back.board.items.find(i => i.kind === "label" && i.text === "Free note").locked, undefined, "an unlocked object stays unlocked");
  // Unlock in Waffle, save again: no lock anywhere in the file, none on reimport.
  for (const i of lb.items) delete i.locked;
  const unlocked = K.exportBoard(lp, lb);
  assert.doesNotMatch(unlocked.content, /\blocked\b/, "an unlock is saved");
  assert.equal(reimport(unlocked).board.items.filter(i => i.locked).length, 0);
  // Reimport and save again: the source lock survives a second round.
  const twice = reimport(K.exportBoard(back.project, back.board));
  assert.equal(lockedKeys(twice.board).length, want.length, "a lock read from KiCad is written back");
  console.log("PASS KiCad locks: " + want.length + " locked objects round trip, and an unlock is saved");
}

// ------------------------------------------------------------------ 3b2. drawn arcs stay arcs
// A footprint's fp_arc, a silkscreen gr_arc and a copper gr_arc read from KiCad are saved back as the
// same three points, not as the lines they were sampled into.
{
  const source = `(kicad_pcb (version 20221018) (generator test)
 (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user) (44 "Edge.Cuts" user))
 (net 0 "")
 (footprint "X:ARCY" (layer "F.Cu") (at 20 20 90)
  (property "Reference" "U1" (at 0 -3) (layer "F.SilkS") (effects (font (size 1 1))))
  (fp_arc (start -2 0) (mid 0 -2) (end 2 0) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
  (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Paste" "F.Mask")))
 (gr_arc (start 5 30) (mid 10 25) (end 15 30) (stroke (width 0.15) (type solid)) (layer "F.SilkS"))
 (gr_arc (start 40 10) (mid 32.9289 7.0711) (end 30 0) (stroke (width 0.2) (type solid)) (layer "F.Cu"))
 (gr_rect (start 0 0) (end 50 40) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts")))`;
  const [read] = I.readSet([file("arcs.kicad_pcb", source)]), board = read.documents.find(d => d.kind === "pcb");
  const project = {...A.project("Arcs"), library: read.library, documents: [board]};
  const out = parse(K.exportBoard(project, board).content), src = parse(source);
  const through = v => ["start", "mid", "end"].map(k => kids(v, k)[0].slice(1).map(Number));
  // An arc-shaped outline that is closed or filled is a shape with its chord, not an arc.
  const silk = board.items.find(i => i.kind === "graphic" && A.pathArc(i));
  const shapes = {...board, items: [...board.items, {...silk, id: "closed", closed: true}, {...silk, id: "filled", fill: true}]};
  const outShapes = parse(K.exportBoard({...project, documents: [shapes]}, shapes).content);
  assert.deepEqual([kids(outShapes, "gr_arc").length, kids(outShapes, "gr_poly").length], [1, 2], "a closed or filled arc outline saves as a polygon");
  const footprintOf = t => kids(t, "footprint")[0];
  assert.deepEqual(kids(footprintOf(out), "fp_arc").map(through), kids(footprintOf(src), "fp_arc").map(through), "the footprint's arc");
  assert.equal(kids(footprintOf(out), "fp_line").length, 0);
  assert.deepEqual(kids(out, "gr_arc").map(through), [through(kids(src, "gr_arc")[0])], "the silkscreen arc");
  assert.deepEqual(kids(out, "arc").map(through), [through(kids(src, "gr_arc")[1])], "the copper arc, a track");
  assert.equal(kids(out, "gr_line").length, 4, "only the board edge is lines");
  console.log("PASS KiCad drawn arcs on a footprint, the silkscreen and copper save back as arcs");
}

// ------------------------------------------------------------------ 3c. what a KiCad board says about its footprints, text and keep-outs
// Read from KiCad, saved back and read again: the footprint's library identity, description, keywords,
// sheet path and attributes, a text's style, and a rule area's restrictions on the layers it names.
{
  const source = `(kicad_pcb (version 20240108)
   (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user) (49 "F.Fab" user))
   (net 1 "N")
   (footprint "Lib:Part_A" (layer "F.Cu") (uuid f101) (at 10 10)
     (descr "A described part") (tags "alpha beta")
     (property "Reference" "U1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness .15))))
     (path "/e1000000-0000-4000-8000-000000000001/e0000000-0000-4000-8000-000000000002")
     (attr smd exclude_from_bom)
     (fp_text user "NOTE" (at 0 2) (layer "F.SilkS") (effects (font (size .8 .6) (thickness .1) bold italic) (justify left)))
     (fp_line (start -1 -1) (end 1 -1) (stroke (width .05) (type solid)) (layer "F.CrtYd"))
     (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 1 "N")))
   (footprint "Lib:Tie" (layer "F.Cu") (uuid f102) (at 20 10) (attr board_only)
     (property "Reference" "NT1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness .15))))
     (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "N")))
   (gr_rect (start 40 40) (end 44 44) (stroke (width .1) (type solid)) (fill none) (layer "F.Fab") (locked yes))
   (gr_text "BOARD" (at 5 20) (layer "F.SilkS") (effects (font (size 1.5 1.2) (thickness .25) italic) (justify right bottom)))
   (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid z101) (name "Keep")
     (keepout (tracks not_allowed) (vias allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))
     (polygon (pts (xy 30 30) (xy 34 30) (xy 34 34) (xy 30 34)))))`;
  const first = reimport({name: "held.kicad_pcb", content: source}), saved = K.exportBoard(first.project, first.board), again = reimport(saved);
  for (const [label, {project: p, board: b}] of [["import", first], ["save and reimport", again]]) {
    const ds = defsOf(p), u1 = b.items.find(i => i.ref === "U1"), nt1 = b.items.find(i => i.ref === "NT1"), d1 = ds.get(u1.def);
    assert.deepEqual([d1.source?.entry, d1.description, d1.parameters?.Keywords], ["Lib:Part_A", "A described part", "alpha beta"], label + ": library identity, description, keywords");
    assert.equal(u1.kicadPath, "/e1000000-0000-4000-8000-000000000001/e0000000-0000-4000-8000-000000000002", label + ": the sheet path");
    assert.equal(u1.excludeFromBOM, true, label + ": out of the BOM");
    assert.equal(nt1.parameters?.["Board only"], "yes", label + ": not in the schematic");
    const note = d1.footprint.shapes.find(s => s.kind === "text" && s.text === "NOTE");
    assert.deepEqual([note.size, note.fontWidth, note.width, note.bold, note.italic, note.justify], [.8, .6, .1, true, true, "middle-left"], label + ": footprint text style");
    const text = b.items.find(i => i.kind === "label" && i.text === "BOARD");
    assert.deepEqual([text.size, text.fontWidth, text.width, text.italic, text.justify, text.mirrored], [1.5, 1.2, .25, true, "bottom-right", false], label + ": board text style");
    // Drawings on KiCad's technical layers (here F.Fab and F.CrtYd) are written back to them.
    assert.deepEqual(b.items.filter(i => i.kind === "graphic" && i.layer === "Mechanical 13").map(i => i.locked), [true], label + ": a locked F.Fab drawing");
    assert.ok(d1.footprint.shapes.some(s => s.layer === "Mechanical 15" && s.kind === "path"), label + ": the footprint courtyard");
    const keep = b.items.filter(i => i.kind === "graphic" && (i.keepout || i.layer === "Keepout"));
    assert.deepEqual(keep.map(k => [k.layer, k.keepoutRestrictions]).sort(), [["Bottom", 6], ["Top", 6]], label + ": an F.Cu and B.Cu rule area stays off the inner layers, with its own restrictions");
  }
  assert.match(saved.content, /\(footprint "Lib:Part_A"/, "the library identity is written");
  assert.match(saved.content, /\(keepout \(tracks not_allowed\) \(vias allowed\) \(pads allowed\) \(copperpour not_allowed\) \(footprints allowed\)\)/, "restrictions are written");
  console.log("PASS KiCad footprint identity, attributes, text style, technical-layer drawings and keep-out restrictions round trip");
}
// A KiCad custom pad whose copper is a plain rectangle stays a custom pad around its own anchor, and an
// unnumbered plated hole with no ring stays plated (the writers take an unnumbered netless hole for a
// mechanical one only when the model does not say it is plated).
{
  const source = `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal))
   (footprint "Lib:Pads" (layer "F.Cu") (uuid f201) (at 10 10)
     (property "Reference" "Q1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness .15))))
     (pad "" thru_hole circle (at -1.5 1) (size .9 .9) (drill .9) (layers "*.Cu" "*.Mask"))
     (pad "1" smd custom (at 0 -.3) (size 1.5 .95) (layers "F.Cu" "F.Mask") (options (clearance outline) (anchor rect))
       (primitives (gr_poly (pts (xy -1.1 -.475) (xy 1.1 -.475) (xy 1.1 .475) (xy -1.1 .475)) (width 0) (fill yes))))))`;
  const pads = text => kids(kids(parse(text), "footprint")[0], "pad").map(p => p.slice(1, 4).join(" ")).sort();
  const first = reimport({name: "pads.kicad_pcb", content: source}), saved = K.exportBoard(first.project, first.board), back = reimport(saved);
  assert.deepEqual(pads(saved.content), [" thru_hole circle", "1 smd custom"], "a plated hole and a custom pad are written as read");
  assert.deepEqual(pads(K.exportBoard(back.project, back.board).content), pads(saved.content), "and read back, written the same");
  if (!globalThis.WaffleKiCadLibraryExport) require(require("../support/app-source-paths.cjs").appFile("kicad-library-export.js"));
  const def = defsOf(first.project).get(first.board.items.find(i => i.ref === "Q1").def);
  const mod = WaffleKiCadLibraryExport.exportFootprint(def).content;
  assert.deepEqual(kids(parse(mod), "pad").map(p => p.slice(1, 4).join(" ")).sort(), pads(saved.content), "a library footprint writes them the same");
  console.log("PASS KiCad custom pads and unnumbered plated holes keep their pad type");
}

// The build of a flex board without its flex marks: coverlay with its adhesive is KiCad's mask layer, an adhesive
// between copper layers is a sheet of the dielectric, a dielectric keeps its colour, and drawing layers keep their names.
{
  const p = A.project("Flex"), d = A.sheet("pcb", "Flex"), l = (type, name, thickness, more = {}) => ({type, name, thickness, material: type === "Signal" ? "Copper" : type, ...more});
  p.documents = [d];
  d.stackup = {version: 1, layers: [l("Coverlay", "Top cover", .0125, {material: "Kapton HN"}), l("Adhesive", "Top glue", .025), l("Signal", "Top Layer", .018),
    l("Adhesive", "Glue 1", .012), l("Dielectric", "Base", .025, {material: "PP", dielectric: "Core", color: "Polyimide"}), l("Signal", "Bottom Layer", .018), l("Solder Mask", "Bottom Solder", .02, {color: "#4a2270"}), l("Overlay", "Bottom Overlay", 0, {color: "#e3c52b"})]};
  d.items.push({id: "s1", kind: "graphic", points: [[0, 0], [5, 0]], layer: "Mechanical 3", width: .1});
  d.layerNames = {"Mechanical 3": "B.Stiffener"};
  assert.ok(WaffleStackup.stored(d));
  const saved = K.exportBoard(p, d), back = reimport(saved).board;
  assert.match(saved.content, /"User\.3" user "B\.Stiffener"\)/);
  assert.match(saved.content, /"Bottom Solder Mask"\) \(color "#4A2270FF"\)/); assert.match(saved.content, /"Bottom Silk Screen"\) \(color "#E3C52BFF"\)/);
  assert.deepEqual(back.layerNames, d.layerNames);
  assert.deepEqual(back.stackup.layers.filter(x => x.type !== "Overlay").map(x => [x.type, x.thickness]), [["Coverlay", .0375], ["Signal", .018], ["Dielectric", .012], ["Dielectric", .025], ["Signal", .018], ["Solder Mask", .02]]);
  assert.equal(back.stackup.layers.find(x => x.type === "Coverlay").material, "Kapton HN coverlay");
  assert.equal(back.stackup.layers.find(x => x.material === "PP").color, "Polyimide");
  console.log("PASS KiCad flex build: coverlay, adhesive and dielectric colour, and the names of drawing layers");
}

// ------------------------------------------------------------------ 3c2. a board KiCad 8 and later open, saved the same each time
// A footprint text that turns with its footprint is "unlocked" inside its position, where every KiCad
// from 6 on reads it (KiCad 8 refuses a bare word after it). A footprint, its pads and drawings, a
// track, an arc and a via keep the UUIDs they were read with. Saved, read and saved again, the file
// is the same: an arc's middle is one a reader fits back to itself (these three arcs moved by the
// last digit on every round trip), and the rules file does not repeat what the project file sets.
// A part's own fields and do not populate, a hole's own mask margin and a silk dot are written; board
// drawings, texts and zones keep their UUIDs, and a rule area its outline as read. Text in a TrueType face
// is text in that face (it was written as stroke segments, which the fab outputs drew differently).
{
  const id = k => "b0000000-0000-4000-8000-0000000000" + String(k).padStart(2, "0");
  const source = `(kicad_pcb (version 20221018) (generator test)
 (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user) (38 "B.Mask" user) (39 "F.Mask" user) (44 "Edge.Cuts" user) (49 "F.Fab" user))
 (setup (pad_to_mask_clearance 0.05))
 (net 0 "") (net 1 "N")
 (footprint "X:H" (layer "F.Cu") (uuid ${id(12)}) (at 60 60 -90) (attr smd dnp) (property "MFR" "ERJ-2RKF22R0X") (property "ki_fp_filters" "R_*")
  (fp_text reference "H1" (at 0 -3) (layer "F.SilkS") (uuid ${id(13)}) (effects (font (size 1 1) (thickness 0.15))))
  (fp_text value "Hole" (at 0 3) (layer "F.Fab") (uuid ${id(14)}) (effects (font (size 1 1) (thickness 0.15))))
  (fp_line (start -1.6 -0.3) (end -1.6 -0.3) (stroke (width 0.15) (type solid)) (layer "F.SilkS") (uuid ${id(15)}))
  (fp_poly (pts (xy -1 1) (xy 1 1) (xy 1 2) (xy -1 1)) (stroke (width 0.1) (type solid)) (fill solid) (layer "F.SilkS") (uuid ${id(22)}))
  (pad "" np_thru_hole circle (at 0 0) (size 2.2 2.2) (drill 2.2) (layers "*.Cu" "*.Mask") (solder_mask_margin 1.2) (uuid ${id(16)})))
 (gr_line (start 50 50) (end 55 50) (stroke (width 0.15) (type solid)) (layer "F.SilkS") (uuid ${id(17)}))
 (gr_text "TOP" (at 50 55) (layer "F.SilkS") (uuid ${id(18)}) (effects (font (size 1 1) (thickness 0.15))))
 (gr_text "nanoComp" (at 86 100.5) (layer "F.SilkS") (uuid ${id(21)}) (effects (font (face "Arimo") (size 3 3) (thickness 0.5) bold) (justify left bottom)))
 (zone (net 1) (net_name "N") (layer "F.Cu") (uuid ${id(19)}) (hatch edge 0.5) (connect_pads (clearance 0.2)) (min_thickness 0.25) (filled_areas_thickness no)
  (fill (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon (pts (xy 100 100) (xy 150 100) (xy 150 150) (xy 100 150))))
 (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid ${id(20)}) (hatch edge 0.5) (connect_pads (clearance 0)) (min_thickness 0.25)
  (keepout (tracks not_allowed) (vias not_allowed) (pads not_allowed) (copperpour not_allowed) (footprints allowed))
  (fill (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon (pts (xy 160 160) (xy 170 160) (xy 170 170) (xy 160 170))))
 (footprint "X:R" (layer "F.Cu") (uuid ${id(1)}) (at 30 30 90)
  (fp_text reference "R1" (at 0 -1.5 90 unlocked) (layer "F.SilkS") (uuid ${id(2)}) (effects (font (size 1 1) (thickness 0.15))))
  (fp_text value "10k" (at 0 1.5 90 unlocked) (layer "F.Fab") (uuid ${id(3)}) (effects (font (size 1 1) (thickness 0.15))))
  (fp_line (start -1 -0.5) (end 1 -0.5) (stroke (width 0.12) (type solid)) (layer "F.SilkS") (uuid ${id(4)}))
  (pad "1" smd rect (at -0.8 0 90) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "N") (uuid ${id(5)}))
  (pad "2" smd rect (at 0.8 0 90) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "N") (uuid ${id(6)})))
 (segment (start 10 10) (end 20 10) (width 0.25) (layer "F.Cu") (net 1) (uuid ${id(7)}))
 (arc (start 118.584655 116.238383) (mid 117.026845 115.826283) (end 115.995682 114.588018) (width 0.2) (layer "F.Cu") (net 1) (uuid ${id(8)}))
 (arc (start 126.115275 77.773604) (mid 126.059050 77.767294) (end 126.006036 77.747533) (width 0.2) (layer "F.Cu") (net 1) (uuid ${id(9)}))
 (arc (start 146.645406 108.754561) (mid 145.740998 108.458437) (end 145.041380 107.813317) (width 0.2) (layer "F.Cu") (net 1) (uuid ${id(10)}))
 (via (at 20 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (uuid ${id(11)}))
 (gr_rect (start 0 0) (end 200 200) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts")))`;
  const pro = JSON.stringify({board: {design_settings: {rules: {min_via_diameter: 0.5}}},
    net_settings: {classes: [{name: "Default", clearance: 0.2, track_width: 0.25, via_diameter: 0.6, via_drill: 0.3}]}});
  const save = (pcb, kicadPro, dru) => {
    const res = I.readSet([file("ids.kicad_pcb", pcb), file("ids.kicad_pro", kicadPro), ...(dru ? [file("ids.kicad_dru", dru)] : [])]);
    const p = A.project("ids"); p.documents = res.flatMap(r => r.documents); p.library = res.flatMap(r => r.library);
    WaffleImportLink.reconcile(p, p.documents); A.validate(p);
    const out = K.exportProject(p, p.documents.find(d => d.kind === "pcb"));
    return Object.fromEntries(out.files.map(f => [f.name.replace(/^.*\./, ""), f.content]));
  };
  const first = save(source, pro), second = save(first.kicad_pcb, first.kicad_pro, first.kicad_dru), third = save(second.kicad_pcb, second.kicad_pro, second.kicad_dru);
  const t = parse(first.kicad_pcb), uuidOf = v => (kids(v, "tstamp")[0] || kids(v, "uuid")[0])?.[1], fp = kids(t, "footprint").find(f => uuidOf(f) === id(1));
  const ref = kids(fp, "fp_text").find(x => x[1] === "reference");
  assert.deepEqual(kids(ref, "at")[0].slice(1), ["0", "-1.5", "90", "unlocked"], "unlocked inside the position");
  assert.doesNotMatch(first.kicad_pcb, /\) unlocked/, "never a bare word after the position");
  assert.deepEqual([uuidOf(fp), uuidOf(kids(t, "segment")[0]), ...kids(t, "arc").map(uuidOf), uuidOf(kids(t, "via")[0])],
    [id(1), id(7), id(8), id(9), id(10), id(11)], "the footprint, track, arcs and via keep their UUIDs");
  // A pair rule for every net binds the members of Waffle's pairs only: KiCad's track_width binds every track it matches.
  const native = A.project("pairs"), plain = A.sheet("pcb", "pairs");
  native.documents = [plain]; plain.outline = [[0, 0], [10, 0], [10, 10], [0, 10]];
  require(require("../support/app-source-paths.cjs").appFile("altium-rules.js"));
  plain.sourceClasses = ["RECORD=DifferentialPair|NAME=D|POSITIVENETNAME=D_P|NEGATIVENETNAME=D_N"];
  const pairRules = kids(parse("(rules " + K.exportBoard(native, plain).files.find(f => f.name.endsWith(".kicad_dru")).content + ")"), "rule").filter(r => kids(r, "constraint").some(c => c[1] === "diff_pair_gap"));
  assert.ok(pairRules.length && pairRules.every(r => /^\(A\.NetName == 'D_P' \|\| A\.NetName == 'D_N'\)$/.test(kids(r, "condition")[0]?.[1] || "")), "a board-wide pair rule binds pair members");
  const hole = kids(t, "footprint").find(f => uuidOf(f) === id(12));
  assert.deepEqual(kids(hole, "attr")[0].slice(1), ["dnp"], "do not populate");
  assert.deepEqual(kids(hole, "property").map(p => p.slice(1, 3)), [["MFR", "ERJ-2RKF22R0X"], ["ki_fp_filters", "R_*"]], "the part's own fields");
  assert.deepEqual(kids(kids(hole, "pad")[0], "solder_mask_margin")[0]?.[1], "1.2", "the hole's own mask margin");
  assert.equal(kids(kids(t, "footprint").find(f => uuidOf(f) === id(1)), "pad").filter(p => kids(p, "solder_mask_margin").length).length, 0, "pads with the board's margin write none");
  assert.deepEqual(kids(hole, "fp_line").map(l => [kids(l, "start")[0].slice(1), kids(l, "end")[0].slice(1)]), [[["-1.6", "-0.3"], ["-1.6", "-0.3"]]], "a silk dot");
  assert.equal(kids(kids(kids(hole, "fp_poly")[0], "pts")[0], "xy").length, 4, "a polygon keeps the points it was read with");
  assert.deepEqual([...kids(t, "gr_line").filter(l => kids(l, "layer")[0][1] !== "Edge.Cuts"), ...kids(t, "gr_text"), ...kids(t, "zone")].map(uuidOf).sort(), [id(17), id(18), id(19), id(20), id(21)], "drawings, texts and zones keep their UUIDs");
  const face = kids(t, "gr_text").find(x => x[1] === "nanoComp");
  assert.deepEqual(kids(kids(kids(face, "effects")[0], "font")[0], "face")[0]?.[1], "Arimo", "TrueType text is text in its face");
  assert.equal(kids(t, "gr_poly").length + kids(t, "gr_line").filter(l => kids(l, "layer")[0][1] === "F.SilkS").length, 1, "not polygons or strokes");
  assert.equal(kids(kids(kids(t, "zone").find(z => kids(z, "keepout").length), "polygon")[0], "pts")[0].length - 1, 4, "a rule area's outline as read");
  const angleOf = text => I.readSet([file("a.kicad_pcb", text)])[0].documents[0].items.find(i => i.kind === "part" && i.ref === "H1").angle;
  assert.equal(angleOf(first.kicad_pcb), angleOf(source), "a footprint written at 270 reads back at the angle it was read at");
  for (const ext of ["kicad_pcb", "kicad_dru"]) assert.equal(third[ext], second[ext], "." + ext + " saved again is the same");
  assert.equal(second.kicad_pcb, first.kicad_pcb, "the board is the same from its first save");
  console.log("PASS KiCad board for KiCad 8 and later: unlocked text in its position, kept UUIDs, settled arcs and rules, the same file each save");
}

// Altium-imported rule bounds exceeding KiCad's +-2147.483647 mm range (e.g. 2540 mm = 100,000 mil)
// omit out-of-range bounds or skip rules cleanly with diagnostics rather than throwing.
{
  const p = WaffleParts.example(), d = p.documents.find(x => x.kind === "pcb"), rset = R.create();
  for (const r of rset.list) r.priority += 3;
  rset.list.push(
    {id: "len-default", type: "length", name: "DefaultLength", comment: "", enabled: true, priority: 1, scope: {kind: "all"}, min: 0, max: 2540},
    {id: "len-min", type: "length", name: "MinLength", comment: "", enabled: true, priority: 2, scope: {kind: "net", value: "VDD"}, min: 10, max: 2540},
    {id: "w-unbounded", type: "width", name: "WideCap", comment: "", enabled: true, priority: 3, scope: {kind: "net", value: "GND"}, min: 0.2, preferred: 0.25, max: 3000}
  );
  R.store(d, p, rset);
  const maskRule = p.rules.list.find(r => r.type === "solderMask");
  maskRule.expansion = 2540;
  const seen = [];
  const observer = {
    observed(doc, item, kind, status, reason) { seen.push({id: item.id, kind, status, reason}); },
    items: (_, list) => list,
    diagnostics: fn => fn
  };
  const out = K.exportBoard(p, d, observer);
  const dru = out.files.find(f => f.name.endsWith(".kicad_dru")).content;
  const druRules = kids(parse("(dru " + dru + ")"), "rule");
  const byName = name => druRules.find(r => r[1] === name);
  assert.ok(!byName("DefaultLength"), "rule with only out-of-range bound is omitted");
  assert.deepEqual(kids(byName("MinLength"), "constraint")[0].slice(1).map(x => Array.isArray(x) ? x.join(" ") : x), ["length", "min 10mm"]);
  assert.deepEqual(kids(byName("WideCap"), "constraint")[0].slice(1).map(x => Array.isArray(x) ? x.join(" ") : x), ["track_width", "min 0.2mm", "opt 0.25mm"]);
  assert.equal(seen.find(s => s.id === "len-default")?.status, "dropped");
  assert.match(seen.find(s => s.id === "len-default")?.reason || "", /2147\.483647/);
  assert.equal(seen.find(s => s.id === "len-min")?.status, "approximated");
  assert.equal(seen.find(s => s.id === "w-unbounded")?.status, "approximated");
  assert.equal(seen.find(s => s.id === maskRule.id)?.status, "dropped");
  assert.match(seen.find(s => s.id === maskRule.id)?.reason || "", /2147\.483647/);
  assert.match(out.content, /\(pad_to_mask_clearance 0\)/);
  assert.ok(out.diagnostics.some(m => /Solder mask expansion exceeds KiCad's ±2147\.483647 mm range/.test(m)));
  assert.ok(out.diagnostics.some(m => /1 design rule not transferred: constraint bounds exceed KiCad's ±2147\.483647 mm range \(/.test(m)));
  assert.ok(out.diagnostics.some(m => /Constraint bounds exceeding KiCad's ±2147\.483647 mm range were omitted\./.test(m)));
  const imported = reimport(out);
  assert.ok(imported.board, "re-imports and validates cleanly");
  console.log("PASS KiCad rule bounds exceeding ±2147.483647 mm omit/skip cleanly and re-import");
}

// Switchable footprints and paste apertures of a placed part
{
  const fpPrimary = {
    name: "SOIC-8",
    pads: [
      {number: "1", x: -2, y: 0, w: 1.2, h: 0.6, shape: "rect", layer: "Top"},
      {number: "2", x: 2, y: 0, w: 1.2, h: 0.6, shape: "rect", layer: "Top"}
    ],
    shapes: []
  };
  const fpAlt = {
    name: "QFN-16",
    pads: [
      {
        number: "1", x: -1, y: 0, w: 2.4, h: 2.4, shape: "rect", angle: 90,
        pasteApertures: [{x: -0.5, y: 0, w: 0.8, h: 1.2}, {x: 0.5, y: 0, w: 0.8, h: 1.2}]
      },
      {number: "2", x: 1, y: 0, w: 0.7, h: 0.4, shape: "rect", layer: "Top"},
      {number: "3", x: 0, y: 1.5, w: 0.8, h: 0.8, shape: "circle", layer: "Inner 2"}
    ],
    shapes: []
  };
  const fpPrecisionSentinel = {
    name: "SOIC-8",
    pads: [
      {number: "1", x: -2.125, y: 0, w: 1.2, h: 0.6, shape: "rect", layer: "Top"},
      {number: "2", x: 2.125, y: 0, w: 1.2, h: 0.6, shape: "rect", layer: "Top"}
    ],
    shapes: []
  };
  const def = {
    id: "def-switch",
    name: "SWITCH_IC",
    prefix: "U",
    value: "SW1",
    footprint: fpPrimary,
    footprints: [fpPrimary, fpAlt],
    activeFootprint: "SOIC-8",
    source: {kind: "kicad-footprint", entry: "Pkg:SOIC-8"},
    symbol: {
      pins: [{x: -5.08, y: 0, number: "1", name: "A", electrical: 0}, {x: 5.08, y: 0, number: "2", name: "B", electrical: 2}],
      shapes: []
    }
  };
  const p = A.project("SwitchableFP", [def]);
  const sch = p.documents[0], pcb = p.documents[1];
  pcb.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  sch.items.push(
    {id: "s1", kind: "part", def: def.id, ref: "U1", value: "SW1", link: "lnk-1", x: 10, y: 10, angle: 0},
    {id: "s2", kind: "part", def: def.id, ref: "U2", value: "SW1", link: "lnk-2", x: 30, y: 10, angle: 0, footprintName: "QFN-16"}
  );
  pcb.items.push(
    {id: "b1", kind: "part", def: def.id, ref: "U1", value: "SW1", link: "lnk-1", x: 8, y: 10, angle: 0, layer: "Top", pinNets: {"1": "N1", "2": "N2"}},
    {id: "b2", kind: "part", def: def.id, ref: "U2", value: "SW1", link: "lnk-2", x: 20, y: 10, angle: 90, layer: "Top", footprintName: "QFN-16", pinNets: {"1": "N1", "3": "ALT_ONLY_NET"}},
    {id: "b3", kind: "part", def: def.id, ref: "U3", value: "SW1", x: 25, y: 10, angle: 0, layer: "Bottom", mirror: true, footprintName: "QFN-16", pinNets: {"1": "N1"}}
  );
  const observer = {
    precision: {footprint: () => fpPrecisionSentinel, rule: (_, r) => r, angle: () => undefined},
    items: (_, list) => list,
    diagnostics: fn => fn,
    observed() {}
  };
  const out = K.exportBoard(p, pcb, observer);
  const tree = parse(out.content);
  const layerNames = kids(tree, "layers")[0].slice(1).map(l => l[1]);
  assert.ok(layerNames.includes("In2.Cu"), "inner copper layer from alternate footprint is declared");
  const netNames = kids(tree, "net").map(x => x[2]);
  assert.ok(netNames.includes("ALT_ONLY_NET"), "pad net from alternate footprint is declared");
  const fps = kids(tree, "footprint");
  const fpU1 = fps.find(f => kids(f, "fp_text").some(t => t[1] === "reference" && t[2] === "U1"));
  const fpU2 = fps.find(f => kids(f, "fp_text").some(t => t[1] === "reference" && t[2] === "U2"));
  const fpU3 = fps.find(f => kids(f, "fp_text").some(t => t[1] === "reference" && t[2] === "U3"));
  assert.equal(fpU1[1], "Pkg:SOIC-8", "primary placement preserves def.source.entry");
  assert.ok(kids(fpU1, "pad").some(pd => Math.abs(Number(kids(pd, "at")[0][1]) - (-2.125)) < 1e-4), "primary placement applies observer.precision.footprint");
  assert.equal(fpU2[1], "Waffle:QFN-16", "alternate placement uses resolved alternate footprint name, not def.source.entry");
  const u2Pads = kids(fpU2, "pad");
  assert.equal(u2Pads.length, 5, "U2 emits 3 QFN-16 pads + 2 paste-only aperture pads");
  const u2Pad1 = u2Pads.find(pd => pd[1] === "1");
  const u2Pad1Layers = kids(u2Pad1, "layers")[0].slice(1);
  assert.ok(u2Pad1Layers.includes("F.Cu") && u2Pad1Layers.includes("F.Mask") && !u2Pad1Layers.includes("F.Paste"), "board export suppresses F.Paste on copper pad with pasteApertures");
  const u2PastePads = u2Pads.filter(pd => pd[1] === "" && kids(pd, "layers")[0].slice(1).join(",") === "F.Paste");
  assert.equal(u2PastePads.length, 2, "board export emits 2 F.Paste aperture pads");
  // Pad 1 at (-1, 0) rotated 90 deg CW: apertures (-0.5, 0) -> (-1, -0.5) and (0.5, 0) -> (-1, 0.5); global angle = 90+90=180
  const u2PastePts = u2PastePads.map(pd => kids(pd, "at")[0].slice(1).map(Number)).sort((a, b) => a[1] - b[1]);
  assert.ok(nearP(u2PastePts[0], [-1, -0.5]) && near(u2PastePts[0][2], 180), "rotated board paste aperture 0 position & global angle");
  assert.ok(nearP(u2PastePts[1], [-1, 0.5]) && near(u2PastePts[1][2], 180), "rotated board paste aperture 1 position & global angle");
  // Mirrored bottom part U3 emits B.Paste aperture pads and suppresses B.Paste on copper pad
  const u3Pads = kids(fpU3, "pad");
  const u3Pad1 = u3Pads.find(pd => pd[1] === "1");
  assert.ok(!kids(u3Pad1, "layers")[0].slice(1).includes("B.Paste"), "mirrored bottom copper pad suppresses B.Paste");
  assert.equal(u3Pads.filter(pd => pd[1] === "" && kids(pd, "layers")[0].slice(1).join(",") === "B.Paste").length, 2, "mirrored bottom part emits 2 B.Paste aperture pads");
  assert.ok(reimport(out).board, "board with alternate footprint & pasteApertures re-imports cleanly");

  // The parts list resolves the placed alternate footprint
  const listed = source => Object.fromEntries(WaffleBOM.collect(p, {source}).parts.map(r => [r.ref, r.footprint]));
  assert.deepEqual([listed("pcb").U1, listed("pcb").U2, listed("schematic").U2], ["SOIC-8", "QFN-16", "QFN-16"]);
  console.log("PASS KiCad board export and parts list (switchable footprints + pasteApertures)");
}

// ------------------------------------------------------------------ 4. real designs (optional)
const at = process.argv.indexOf("--real");
if (at >= 0) {
  // A directory (Node) or the .kicad_pcb files themselves (any runner; jsc cannot list folders).
  const found = [];
  const walk = dir => { for (const n of fs.readdirSync(dir)) { const p = path.join(dir, n); if (fs.statSync(p).isDirectory()) walk(p); else if (n.endsWith(".kicad_pcb")) found.push(p); } };
  for (const arg of process.argv.slice(at + 1)) { if (arg.startsWith("--")) break; if (arg.endsWith(".kicad_pcb")) found.push(arg); else walk(arg); }
  for (const f of found.sort()) {
    const text = fs.readFileSync(f, "utf8"), pro = f.replace(/\.kicad_pcb$/, ".kicad_pro");
    const set = [file(path.basename(f), text)];
    if (fs.existsSync(pro)) set.push(file(path.basename(pro), fs.readFileSync(pro, "utf8")));
    const res = I.readSet(set), p = A.project("Real"); p.documents = res.flatMap(r => r.documents); p.library = res.flatMap(r => r.library); WaffleImportLink.reconcile(p, p.documents);
    const b = p.documents.find(d => d.kind === "pcb"), x = K.exportBoard(p, b), y = reimport(x), s = summary(b), t = summary(y.board);
    const fillArea = d => (d.pcbDrawing?.pours || []).reduce((sum, r) => sum + regionArea(r), 0);
    const fa = fillArea(b), fb = fillArea(y.board);
    const line = path.basename(f) + ": parts " + s.parts + "→" + t.parts + ", segments " + s.tracks + "→" + t.tracks + ", vias " + s.vias + "→" + t.vias +
      ", pours " + s.pours + "→" + t.pours + ", nets " + s.nets + "→" + t.nets + ", fill " + fa.toFixed(2) + "→" + fb.toFixed(2) + " mm²";
    console.log(line);
    assert.equal(t.parts, s.parts, line); assert.equal(t.tracks, s.tracks, line); assert.equal(t.vias, s.vias, line);
    assert.equal(t.pours, s.pours, line); assert.equal(t.nets, s.nets, line);
    assert.ok(Math.abs(fa - fb) <= Math.max(.01, fa * 1e-4), line);
    // Net classes (read from the source .kicad_pro) survive the exported .kicad_pro.
    let ruled = 0;
    if (p.rules) for (const net of new Set(b.items.flatMap(i => [i.net, ...Object.values(i.pinNets || {})]).filter(Boolean))) {
      for (const [type, key] of [["clearance", "gap"], ["width", "min"]]) assert.equal(rq(y.board, y.project, type, net)?.[key], rq(b, p, type, net)?.[key], line + " " + net + " " + type);
      ruled++;
    }
    if (ruled) console.log("  net class clearance and width equal on " + ruled + " nets");
  }
  console.log("PASS " + found.length + " real KiCad boards round trip");
}

// A mains board's rules: a class width is no minimum, a bare hole keeps the board's hole clearance, and
// custom clearances between classes (an isolation distance) reach the design check.
{
  for (const f of ["design-query", "drc-pours"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
  const pcb = gap => `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
    (net 0 "") (net 1 "HV") (net 2 "SEC") (net 3 "PRI") (net 4 "SEC2")
    (gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts") (stroke (width 0.1) (type solid)))
    (segment (start 5 5) (end 15 5) (width 0.5) (layer "F.Cu") (net 1))
    (segment (start 5 7.4) (end 15 7.4) (width 0.5) (layer "F.Cu") (net 2))
    (segment (start 5 3.8) (end 15 3.8) (width 0.5) (layer "F.Cu") (net 3))
    (segment (start 20 5) (end 30 5) (width 0.1) (layer "F.Cu") (net 4))
    (via (at 17 23) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1))
    (footprint "M:Hole" (layer "F.Cu") (at 10 20) (property "Reference" "H1" (at 0 0) (layer "F.SilkS"))
      (pad "" np_thru_hole circle (at 0 0) (size 3 3) (drill 3) (layers "*.Cu" "*.Mask")))
    (zone (net 1) (net_name "HV") (layer "B.Cu") (name "HV pour") (connect_pads (clearance 0.4)) (min_thickness 0.2)
      (fill yes (thermal_gap 0.3) (thermal_bridge_width 0.3)) (polygon (pts (xy 4 14) (xy 20 14) (xy 20 26) (xy 4 26)))
      (filled_polygon (layer "B.Cu") (pts (xy ${11.5 + gap} 14) (xy 20 14) (xy 20 26) (xy ${11.5 + gap} 26)))))`;
  const classes = [["Default", .2, .25], ["P_HV", .6, 1], ["P_SIG", .2, .3], ["S_HI", .4, 1.5], ["S_SIG", .2, .3]].map(([name, clearance, track_width]) => ({name, clearance, track_width}));
  const pro = limits => JSON.stringify({board: {design_settings: {rules: limits}}, net_settings: {classes, netclass_assignments: {HV: "P_HV", PRI: "P_SIG", SEC: "S_HI", SEC2: "S_SIG"}}});
  const dru = `(version 1)
    (rule "loose" (condition "A.NetName == 'SEC2'") (constraint clearance (min 0.1mm)))
    (rule "repeats the class" (condition "A.NetName == 'SEC2' && B.NetName == 'KEEP'") (constraint clearance (min 0.5mm)))
    (rule "repeats the board" (condition "A.NetName == 'HV'") (constraint clearance (min 0.6mm)))
    (rule "primary pairs" (condition "(A.NetClass == 'P_HV' || A.NetClass == 'P_SIG') && B.NetClass == 'P_SIG'") (constraint clearance (min 0.3mm)))
    (rule "isolation" (condition "(A.NetClass == 'P_HV' || A.NetClass == 'P_SIG') && (B.NetClass == 'S_HI' || B.NetClass == 'S_SIG')") (constraint clearance (min 2.5mm)))
    (rule "vias to pads" (condition "A.Type == 'Via' && B.Type != 'Zone' && !(B.Type == 'Track')") (constraint clearance (min 0.7mm)))
    (rule "jumper" (condition "A.intersectsCourtyard('J1') && B.intersectsCourtyard('J1')") (constraint clearance (min 0.5mm)))
    (rule "either side" (condition "A.NetClass == 'P_HV' || B.NetClass == 'S_HI'") (constraint clearance (min 3mm)))
    (rule "thin" (condition "A.NetClass == 'P_SIG'") (constraint track_width (min 0.2mm)))`;
  const open = (limits, gap = .26) => {
    const p = A.project("Mains");
    const results = I.readSet([file("mains.kicad_pcb", pcb(gap)), file("mains.kicad_pro", pro(limits)), file("mains.kicad_dru", dru)]);
    p.documents = results.flatMap(r => r.documents); p.library = results.flatMap(r => r.library);
    WaffleImportLink.reconcile(p, p.documents); A.validate(p);
    return {p, doc: p.documents[0]};
  };
  const {p, doc} = open({min_track_width: 0, min_hole_clearance: .25});
  const rules = R.resolver(doc, {project: p}), on = (net, kind = "track", ck = kind) => ({net, kind, ck, layer: "Top"});
  const gap = (a, b) => rules.clearanceBetween(a, b);
  for (const [a, b] of [["HV", "SEC"], ["SEC", "HV"], ["HV", "SEC2"], ["SEC2", "PRI"]]) assert.equal(gap(on(a), on(b)), 2.5, a + " to " + b + " isolation");
  assert.equal(gap(on("HV"), on("PRI")), .3, "a custom rule replaces the larger class clearance, as KiCad does");
  assert.equal(gap(on("SEC2"), on("OTHER")), .1);
  assert.equal(gap(on("SEC2"), on("KEEP")), .5, "a later custom rule wins over an earlier one");
  assert.equal(gap(on("HV"), on("OTHER")), .6, "other nets keep the class clearance");
  assert.equal(gap(on("OTHER", "via"), on("OTHER2", "pad", "smd")), .7, "object types on both sides");
  assert.equal(gap(on("OTHER", "via"), on("OTHER2", "arc")), .2, "an arc track is a Track");
  assert.equal(gap(on("OTHER", "via"), on("OTHER2")), .2, "a type the condition excludes keeps the class clearance");
  const width = net => { const r = R.query(doc, "width", {net}, {project: p}); return [r.min, r.preferred]; };
  assert.deepEqual(["HV", "SEC2", "PRI", "OTHER"].map(width), [[0, 1], [0, .3], [.2, .3], [0, .25]], "class widths route, the board and custom minimums check");
  assert.deepEqual(doc.notes.filter(n => /^Clearance rule/.test(n)).map(n => /"([^"]+)" \((.*?)\)/.exec(n).slice(1)), [["either side", "min 3mm"], ["jumper", "min 0.5mm"]], "an unread clearance is named");
  const found = R.drc(doc, defsOf(p), null, {project: p}).violations.filter(v => v.type === "clearance" || v.type === "width");
  assert.deepEqual(found.map(v => [v.type, v.required]), [["clearance", 2.5]], "only the isolation gap is too small; thin tracks pass a zero minimum");
  // KiCad's saved fill keeps the board's 0.25 mm from the bare hole, not the zone's 0.4 mm.
  const poured = o => WaffleDRCPours.verify(o.doc, defsOf(o.p), null, {project: o.p}).violations.filter(v => v.what === "Hole clearance").map(v => [v.required, +v.actual.toFixed(2)]);
  assert.deepEqual(poured({p, doc}), [], "a fill at the hole clearance passes");
  assert.deepEqual(poured(open({min_hole_clearance: .25}, .2)), [[.25, .2]], "a fill inside it is found");
  // Waffle's own fill of a zone with no clearance of its own keeps the same gap, not the class's 0.6 mm.
  require(require("../support/app-source-paths.cjs").appFile("polygon-pour.js"));
  const own = open({min_hole_clearance: .25}), PP = WafflePolygonPour; delete own.doc.items.find(i => i.kind === "polygon").clearance;
  PP.apply(own.doc, defsOf(own.p), {project: own.p, reuse: false});
  const from = Math.min(...own.doc.pcbDrawing.pours.flatMap(r => PP.rings(r).flatMap(g => Array.from({length: g.length / 2}, (_, i) => Math.hypot(g[2 * i] - 10, g[2 * i + 1] - 20)))));
  assert.ok(Math.abs(from - 1.75) < .02, "the fill stands " + from + " mm from the middle of the hole"); assert.deepEqual(poured(own), []);
  // The export states both board limits, so the next import holds them.
  const saved = K.exportBoard(p, doc), limits = JSON.parse(saved.files.find(f => f.name.endsWith(".kicad_pro")).content).board.design_settings.rules;
  assert.deepEqual([limits.min_track_width, limits.min_hole_clearance], [0, .25]);
  assert.ok(!saved.diagnostics?.some(d => /object-kind matrices/.test(d.message ?? d)), "one hole clearance is no matrix");
  const strict = open({min_track_width: .15});
  assert.equal(R.query(strict.doc, "width", {net: "HV"}, {project: strict.p}).min, .15);
  assert.equal(R.resolver(strict.doc, {project: strict.p}).holeClearance, false, "no hole clearance is invented");
  console.log("PASS KiCad class widths, hole clearance and custom clearances between classes reach the design check and the export");
}

// Waffle's clearance rules come back from its own KiCad files as they were, however often: a rule the project file states but for its
// hole clearance, one between two nets, and those that keep a zone's own clearance beside them.
{
  const Q = WaffleDesignQueryRecord, p = A.project("Trips"), b = p.documents.find(d => d.kind === "pcb"), box = [[5, 2], [40, 2], [40, 30], [5, 30]];
  b.outline = [[0, 0], [60, 0], [60, 60], [0, 60]];
  b.items = ["HV", "HI", "SEL", "LO"].map((net, i) => ({kind: "track", id: "t" + net, layer: "Top", net, width: .2, points: [[5, 5 + 5 * i], [15, 5 + 5 * i]]}));
  b.items.push(Object.assign(PP.make(box, {layer: "Top", net: "SEL", clearance: .5}), {id: "own"}), Object.assign(PP.make(box, {layer: "Bottom", net: "SEL", clearance: .7}), {id: "least", clearanceMode: "minimum"}));
  const kinds = R.clearanceKinds.filter(k => k.key !== "hole"), stock = X => R.kit.migrate(R.defaults()).list.filter(r => r.type !== X);
  const rule = (name, priority, scope, scope2, gap, hole) => ({id: name, name, type: "clearance", enabled: true, priority, scope: Q.create(scope), scope2: Q.create(scope2), gap, objects: Object.fromEntries(kinds.map(k => [R.clearanceKey(k.key, "hole"), hole]))});
  R.store(b, p, R.normalize({netClasses: {HV: ["HV"]}, list: [...stock("clearance"), rule("near", 1, 'object where net.name = "HI"', 'object where net.name = "LO"', .1, .25),
    rule("vias", 2, 'object where kind = "via" and net.name = "LO"', "object", .4, .6), rule("class", 3, 'object where in class "HV"', "object", .3, .45), rule("all", 4, "object", "object", .2, .25)]}));
  const list = [["near", .1, .25], ["vias", .4, .6], ["Clearance_HV", .3, .45], ["Clearance", .2, .25]], sizes = [];
  for (let trip = 1, q = p, d = b; trip <= 3; trip++) {
    const out = K.exportBoard(q, d);
    const read = I.readSet([file("t.kicad_pcb", out.content), ...out.files.map(f => file("t" + /\.\w+$/.exec(f.name)[0], f.content))]);
    q = A.project("Trip"); q.documents = read.flatMap(r => r.documents); q.library = read.flatMap(r => r.library); WaffleImportLink.reconcile(q, q.documents); d = q.documents[0];
    const rules = R.stored(d, q).list;
    assert.deepEqual(rules.filter(r => r.type === "clearance").map(r => [r.name, r.gap, r.objects["track-hole"]]), list, "trip " + trip);
    assert.deepEqual(d.notes.filter(n => /learance|onstraint|ondition/.test(n)), []);
    sizes.push(rules.length);
  }
  assert.equal(new Set(sizes).size, 1, "no rule is added on the way: " + sizes);
  console.log("PASS KiCad clearance rules of Waffle's own files, three times out and back");
}

// Custom rules as KiCad 10.0.9's own check applies them (kicad-cli pcb drc names the winning rule), and none
// of them stops the import.
{
  const classes = [["Default", .2, .25], ["HV", .6, 1], ["LV", .3, .3]].map(([name, clearance, track_width]) => ({name, clearance, track_width}));
  const open = (dru, {limits = {}, nets = ["HV", "LV", "X", "/A{slash}B"], assign = {HV: "HV", LV: "LV"}} = {}) => {
    const pcb = `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
      (net 0 "") ${nets.map((n, i) => `(net ${i + 1} "${n}")`).join(" ")}
      ${nets.map((n, i) => `(segment (start 5 ${5 + i * 5}) (end 15 ${5 + i * 5}) (width 0.25) (layer "F.Cu") (net ${i + 1}))`).join("\n")})`;
    const p = A.project("Rules"), pro = {board: {design_settings: {rules: limits}}, net_settings: {classes, netclass_assignments: assign}};
    const results = I.readSet([file("r.kicad_pcb", pcb), file("r.kicad_pro", JSON.stringify(pro)), file("r.kicad_dru", "(version 1)\n" + dru)]);
    p.documents = results.flatMap(r => r.documents); p.library = results.flatMap(r => r.library);
    WaffleImportLink.reconcile(p, p.documents); A.validate(p);
    const doc = p.documents[0], rules = R.resolver(doc, {project: p}), on = net => ({net, kind: "track", ck: "track", layer: "Top"});
    return {p, doc, gap: (a, b) => rules.clearanceBetween(on(a), on(b)), width: net => { const r = R.query(doc, "width", {net}, {project: p}); return [r.min, r.preferred, r.max ?? null]; },
      named: doc.notes.filter(n => /^Clearance rule/.test(n)).length, list: doc.rules?.list ?? p.rules.list};
  };
  const rule = (name, condition, constraint) => `(rule "${name}" ${condition && `(condition "${condition}")`} (constraint ${constraint}))\n`;
  const gapOf = (condition, a = "HV", min = "3mm") => { const o = open(rule("r", condition, `clearance (min ${min})`)); return [o.gap(a, "X"), o.named]; };

  // Names: KiCad allows a repeated one, and one Waffle's own rules use.
  let o = open(rule("a", "A.NetClass == 'HV'", "clearance (min 1mm)") + rule("a", "", "clearance (min 2mm)") + rule("clearance", "A.NetClass == 'LV'", "clearance (min 4mm)") +
    ["1", "2"].map(n => rule("n".repeat(119) + " " + n, `A.NetName == 'X${n}'`, "clearance (min 5mm)")).join(""));
  assert.deepEqual([o.gap("HV", "X"), o.gap("LV", "X"), o.gap("X1", "X")], [2, 4, 5], "repeated names keep every rule, and the later one wins");
  assert.equal(new Set(o.list.map(r => r.name.toLowerCase())).size, o.list.length);

  // KiCad's manual and program read && beside || differently: left out and named, unless brackets settle it.
  assert.deepEqual(gapOf("A.NetClass == 'HV' || A.NetClass == 'LV' && A.Type == 'Via'"), [.6, 1]);
  assert.deepEqual(gapOf("A.NetClass == 'HV' || (A.NetClass == 'LV' && A.Type == 'Via')"), [3, 0]);
  assert.deepEqual(gapOf("A.NetClass == 'LV' && A.Type == 'Via' || A.NetClass == 'HV'"), [.6, 1]);
  // == ignores case, hasNetclass does not; a net name is compared as KiCad stores it.
  assert.deepEqual(gapOf("A.NetClass == 'hv'"), [3, 0]);
  assert.deepEqual(gapOf("A.NetName == 'hv'"), [3, 0]);
  assert.deepEqual(gapOf("A.hasNetclass('hv')"), [.6, 0]);
  assert.deepEqual(gapOf("A.NetName == '/A{slash}B'", "/A/B"), [3, 0]);
  // A footprint and a pad number name pads; a clearance to holes counts with the clearance it stands beside.
  const named = open(rule("r", "A.Type == 'Pad' && (A.memberOfFootprint('U1') && A.Pad_Number == '2')", "clearance (min 0.7mm)) (constraint hole_clearance (min 0.9mm)"));
  const own = named.list.find(r => r.name === "r");
  assert.deepEqual([own.scope.source, own.gap, own.objects["track-hole"], named.named], ['pad where component.designator = "U1" and pin.number = "2"', .7, .9, 0]);
  const twins = open(rule("r", "A.NetName == 'hv'", "clearance (min 3mm)"), {nets: ["HV", "hv", "X"]});
  assert.deepEqual([twins.gap("HV", "X"), twins.gap("hv", "X")], [3, 3], "both nets the comparison matches");
  // KiCad applies none of these: they are left out and named.
  assert.deepEqual(gapOf("A.Net == 'HV'"), [.6, 1]);
  assert.deepEqual(gapOf("!A.Type == 'Via' && A.NetClass == 'HV'"), [.6, 1]);
  assert.deepEqual(gapOf("A.NetClass == 'HV'", "HV", "0.5"), [.6, 1]);
  assert.deepEqual(gapOf("!(A.Type == 'Via') && !A.hasNetclass('LV') && A.NetClass == 'HV'"), [3, 0]);
  // A custom clearance replaces the board minimum, as a custom track width does.
  assert.equal(open(rule("r", "", "clearance (min 0.1mm)"), {limits: {min_clearance: .4}}).gap("HV", "X"), .1);

  // A hole clearance alone in a rule: in the clearance rules of its scope, or in every one but those above it with their own.
  const holesOf = (...args) => { const o = open(...args); return {rows: o.list.filter(r => r.type === "clearance").map(r => [r.name, r.gap, r.objects?.["track-hole"]]), named: o.doc.notes.filter(n => /^(Hole c|C)learance rule|Unsupported/.test(n))}; };
  const alone = (condition, min) => rule("holes", condition, `hole_clearance (min ${min})`), hv = "A.NetClass == 'HV'";
  assert.deepEqual(holesOf(alone("", "0.5mm") + rule("far", "A.NetName == 'X'", "clearance (min 2mm)) (constraint hole_clearance (min 0.4mm)") + rule("near", "A.NetName == 'LV'", "clearance (min 1mm)")),
    {rows: [["near", 1, .5], ["far", 2, .4], ["Clearance_HV", .6, .5], ["Clearance_LV", .3, .5], ["Clearance", .2, .5]], named: []});
  assert.deepEqual(holesOf(rule("far", "A.NetName == 'X'", "clearance (min 2mm)) (constraint hole_clearance (min 0.4mm)") + alone("", "0.5mm")).rows[0], ["far", 2, .5], "the later rule holds");
  assert.deepEqual(holesOf(alone(hv, "0.5mm"), {limits: {min_hole_clearance: .25}}), {rows: [["Clearance_HV", .6, .5], ["Clearance_LV", .3, .25], ["Clearance", .2, .25]], named: []});
  const single = holesOf(alone("A.Type == 'Via'", "0.5mm"), {limits: {min_hole_clearance: .25}});
  assert.deepEqual([single.rows, single.named.length], [[["Clearance_HV", .6, .25], ["Clearance_LV", .3, .25], ["holes", .2, .5], ["Clearance", .2, .25]], 1], "a scope of its own has the board's clearance");
  // A rule that repeats a zone's own clearance is the zone's: no rule and no note. A user's other rule on zones is named.
  const zones = v => `((A.Type == 'Zone' && A.Clearance == ${v}) || (B.Type == 'Zone' && B.Clearance == ${v}))`, both = v => `clearance (min ${v})) (constraint hole_clearance (min ${v})`;
  const plain = holesOf(rule("r", "A.NetName == 'X'", "clearance (min 0.1mm)"));
  assert.deepEqual(holesOf(rule("r", "A.NetName == 'X'", "clearance (min 0.1mm)") + rule("r (zones of 0.5mm)", "A.NetName == 'X' && " + zones("0.5mm"), both("0.5mm")) + rule("h", zones("0.5mm"), "hole_clearance (min 0.5mm)")), plain);
  assert.deepEqual(holesOf(rule("z", zones("0.5mm"), "clearance (min 0.4mm)")).named.length, 1);

  // Widths against the board minimum.
  o = open(rule("w", "A.NetClass == 'HV'", "track_width (opt 0.15mm)") + rule("m", "A.NetClass == 'LV'", "track_width (max 0.15mm)"), {limits: {min_track_width: .2}});
  assert.deepEqual([o.width("HV"), o.width("LV")], [[.2, .2, null], [.2, .3, null]], "a preferred width is held to the board minimum, a maximum below it is left out");
  // A board-wide width takes the place of the class widths: one rule each, however many nets.
  const many = Array.from({length: 1700}, (_, i) => "N" + i), assign = Object.fromEntries(many.map(n => [n, "HV"]));
  const wide = rule("one", "A.NetName == 'N0'", "track_width (min 0.5mm)") + rule("all", "", "track_width (min 0.127mm)");
  const before = open("", {nets: many, assign}), after = open(wide, {nets: many, assign});
  assert.deepEqual([after.width("N0"), after.width("N9"), after.width("X")], [[.127, 1, null], [.127, 1, null], [.127, .25, null]]);
  assert.equal(before.list.length, open("", {nets: ["N0"], assign: {N0: "HV"}}).list.length, "a class of 1700 nets has as many rules as a class of one");
  assert.equal(after.list.length, before.list.length + 1, "only the custom rule for one net is added");
  console.log("PASS KiCad custom rules: names, brackets, letter case, units and board minimums as KiCad applies them");
}

// Net classes and board limits as KiCad 10.0.9's own check applies them (each value below was read off
// kicad-cli pcb drc on the same nets, 0.05 mm apart).
{
  const cls = (name, clearance, more) => ({name, clearance, track_width: .25, via_diameter: .8, via_drill: .4, ...more});
  const D = cls("Default", .2), HV = cls("HV", .6, {priority: 0, track_width: 1}), LV = cls("LV", .3, {priority: 1, track_width: .5}), Thin = cls("Thin", .1, {priority: 2});
  const open = (nets, classes, {patterns = [], assign, limits, extra = "", project = {}, dru} = {}) => {
    const pcb = `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user) (44 "Edge.Cuts" user))
      (net 0 "") ${nets.map((n, i) => `(net ${i + 1} "${n}")`).join(" ")}
      (gr_rect (start 0 0) (end 60 60) (layer "Edge.Cuts") (stroke (width 0.1) (type solid)))
      ${nets.slice(0, 40).map((n, i) => `(segment (start 5 ${5 + i}) (end 15 ${5 + i}) (width 0.25) (layer "F.Cu") (net ${i + 1}))`).join("\n")}
      ${nets.slice(40).map((n, i) => `(via (at ${20 + i % 60 * .5} ${5 + Math.floor(i / 60) * .5}) (size 0.4) (drill 0.2) (layers "F.Cu" "B.Cu") (net ${i + 41}))`).join("\n")}
      ${extra})`;
    const files = [file("n.kicad_pcb", pcb)];
    if (classes) files.push(file("n.kicad_pro", JSON.stringify({board: {design_settings: {rules: limits}}, net_settings: {classes, netclass_assignments: assign,
      netclass_patterns: patterns.map(([pattern, netclass]) => ({pattern, netclass}))}, ...project})));
    if (dru) files.push(file("n.kicad_dru", "(version 1)\n" + dru));
    const results = I.readSet(files), p = A.project("Classes"), notes = results.flatMap(r => r.notes);
    p.documents = results.flatMap(r => r.documents); p.library = results.flatMap(r => r.library);
    WaffleImportLink.reconcile(p, p.documents); A.validate(p);
    const doc = p.documents[0], rules = R.resolver(doc, {project: p});
    const on = net => ({net, kind: "track", ck: "track", layer: "Top"}), stored = R.stored(doc, p);
    return {p, doc, notes, stored, gap: (a, b) => rules.clearanceBetween(on(a), on(b)), width: net => R.query(doc, "width", {net}, {project: p}).preferred,
      all: type => stored.list.filter(r => r.type === type), drc: (...types) => R.drc(doc, defsOf(p), null, {project: p}).violations.filter(v => types.includes(v.type))};
  };
  const rules = [D, LV, HV, Thin];

  // A net keeps every class a pattern or an assignment gives it. Each value comes from the first class by priority, then by name.
  const both = [["X", "LV"], ["X*", "HV"]];
  let o = open(["X", "Y"], rules, {patterns: both});
  assert.deepEqual([o.gap("X", "Y"), o.width("X")], [.6, 1], "patterns X (LV) and X* (HV): HV is first");
  assert.deepEqual(R.effective(o.doc, o.p).netClasses, {HV: ["X"], LV: ["X"]}, "the net is in both classes");
  assert.equal(open(["X", "Y"], rules, {patterns: [["X", "HV"]], assign: {X: "LV"}}).gap("X", "Y"), .6, "an assignment does not stop a pattern");
  assert.equal(open(["X", "Y"], rules, {assign: {X: ["LV", "HV"]}}).gap("X", "Y"), .6, "every assigned class counts");
  assert.equal(open(["X", "Y"], [D, {...HV, priority: 3}, LV], {patterns: both}).gap("X", "Y"), .3, "a smaller clearance of an earlier class wins");
  assert.equal(open(["X", "Y"], [D, {...HV, clearance: null}, LV], {patterns: both}).gap("X", "Y"), .3, "a class without a clearance leaves it to the next");
  assert.equal(open(["X", "Y"], [D, cls("b", .6), cls("C", .3)], {patterns: [["X", "b"], ["X", "C"]]}).gap("X", "Y"), .3, "equal priorities go by name");
  assert.equal(open(["X", "Y"], rules, {patterns: both, dru: `(rule "far" (condition "A.hasNetclass('LV')") (constraint clearance (min 3mm)))`}).gap("X", "Y"), 3, "a custom rule finds the net in its second class");

  // Classes tighter than Default hold among themselves; against any other net the larger clearance counts.
  o = open(["T1", "T2", "U", "Y", "X"], [...rules, cls("Thin2", .15, {priority: 3})], {patterns: [["T?", "Thin"], ["U", "Thin2"], ["X", "HV"]]});
  assert.deepEqual([["T1", "T2"], ["T1", "U"], ["T1", "Y"], ["T1", "X"], ["Y", "Z"]].map(([a, b]) => o.gap(a, b)), [.1, .15, .2, .6, .2]);
  // The board minimum raises every class.
  o = open(["T1", "T2", "X", "Y"], rules, {patterns: [["T?", "Thin"], ["X", "HV"]], limits: {min_clearance: .4}});
  assert.deepEqual([o.gap("T1", "T2"), o.gap("Y", "Z"), o.gap("X", "Y")], [.4, .4, .6]);

  // Patterns and rule names compare with the net name as KiCad stores it.
  const slash = ["/A{slash}B", "Y"], far = name => `(rule "far" (condition "A.NetName == '${name}'") (constraint clearance (min 3mm)))`;
  assert.equal(open(slash, rules, {patterns: [["/A{slash}B", "HV"]]}).gap("/A/B", "Y"), .6);
  assert.equal(open(slash, rules, {assign: {"/A{slash}B": "HV"}}).gap("/A/B", "Y"), .6);
  assert.equal(open(slash, rules, {patterns: [["/A/B", "HV"]]}).gap("/A/B", "Y"), .2);
  assert.equal(open(slash, rules, {dru: far("/A{slash}B")}).gap("/A/B", "Y"), 3);
  assert.equal(open(slash, rules, {dru: far("/A/B")}).gap("/A/B", "Y"), .2);

  // A pattern is a wildcard or a regular expression over the whole name; one Waffle cannot bound is named.
  const matches = (pattern, net) => open([net, "Y"], rules, {patterns: [[pattern, "HV"]]}).gap(net, "Y") === .6;
  assert.deepEqual([["(X|Q)", "X"], ["(X|Q)", "XY"], ["X[0-9]+", "X12"], ["x.", "X1"], ["XY*", "X"], ["+5V", "+5V"], ["/A(1)", "/A(1)"], ["*V?", "+5V1"], ["X{2}", "XX"]].map(c => matches(...c)),
    [true, false, true, false, true, true, true, true, false]);
  o = open(["XX", "Y"], rules, {patterns: [["(X+)+", "HV"]]});
  assert.ok(o.notes.some(n => n.includes('"(X+)+"')), "an expression that is not matched is named");
  // Every pattern counts, and a class has the same rules however many nets it holds.
  const many = Array.from({length: 2600}, (_, i) => "N" + i);
  o = open(many, rules, {patterns: many.map(n => [n, "HV"])});
  assert.equal(o.gap("N2599", "Y"), .6);
  assert.equal(o.stored.list.length, open(["N0"], rules, {patterns: [["N0", "HV"]]}).stored.list.length);

  // A class without a priority comes before priority 0.
  const {priority: _, ...LV0} = LV;
  assert.equal(open(["X", "Y"], [D, HV, LV0], {patterns: both}).gap("X", "Y"), .3);

  // Two nets that differ in an escape alone stay two, each with its own class and rules.
  o = open(["/A{slash}B", "/A/B", "Y"], rules, {patterns: [["/A{slash}B", "HV"], ["/A/B", "LV"]], dru: `(rule "far" (condition "A.NetName == '/A{slash}B' && B.NetName == '/A/B'") (constraint clearance (min 3mm)))`});
  assert.deepEqual([o.gap("/A{slash}B", "Y"), o.gap("/A/B", "Y"), o.gap("/A{slash}B", "/A/B")], [.6, .3, 3]);
  assert.deepEqual(o.doc.items.filter(i => i.kind === "track").map(i => i.net), ["/A{slash}B", "/A/B", "Y"]);
  assert.deepEqual(o.notes.filter(n => /as KiCad stores it/.test(n)), ['Net "/A{slash}B" keeps its name as KiCad stores it: "/A/B" is another net']);
  assert.ok(!open(slash, rules).notes.some(n => /as KiCad stores it/.test(n)), "an escape alone is no clash");

  // Classes that differ in letter case alone: both import. hasNetclass tells them apart; == does not.
  const cased = [D, HV, cls("hv", .4, {priority: 1})], split = {patterns: [["X", "HV"], ["Y", "hv"]]}, far3 = test => `(rule "far" (condition "${test}") (constraint clearance (min 3mm)))`;
  o = open(["X", "Y", "Z"], cased, split);
  assert.deepEqual([o.gap("X", "Z"), o.gap("Y", "Z")], [.6, .4]);
  assert.equal(o.notes.filter(n => n === 'Net class "hv" is named "hv (2)": another class has its name in other letter case').length, 1);
  o = open(["X", "Y", "Z"], cased, {...split, dru: far3("A.hasNetclass('hv')")});
  assert.deepEqual([o.gap("X", "Z"), o.gap("Y", "Z")], [.6, 3]);
  o = open(["X", "Y", "Z"], cased, {...split, dru: far3("A.NetClass == 'hv'")});
  assert.deepEqual([o.gap("X", "Z"), o.gap("Y", "Z")], [3, 3]);

  // A hole rule with a maximum alone keeps the board's minimum. The board's own properties are known.
  o = open(["X"], rules, {limits: {min_through_hole_diameter: .3}, extra: '(property "REV" "B")', dru: `(rule "big" (constraint hole_size (max 6mm)))`});
  assert.deepEqual(o.all("holeSize").map(r => [r.min, r.max ?? null])[0], [.3, 6]);
  assert.ok(!o.notes.some(n => /property/.test(n)));

  // The project's board limits replace Waffle's stock ones, and none is made up.
  const hole = (x, y, drill, size = drill) => `(footprint "M:H" (layer "F.Cu") (at ${x} ${y}) (pad "1" ${size > drill ? "thru_hole" : "np_thru_hole"} circle (at 0 0) (size ${size} ${size}) (drill ${drill}) (layers "*.Cu" "*.Mask")))`;
  const holes = hole(30, 30, 7) + hole(40, 30, 1) + hole(41.252, 30, 1) + hole(50, 30, 1, 1.1) + `(segment (start 5 59.55) (end 9 59.55) (width 0.3) (layer "F.Cu") (net 1))`;
  const limits = ["holeSize", "holeToHole", "annularRing", "boardOutlineClearance"];
  assert.deepEqual(open(["X"], rules, {extra: holes}).drc(...limits), [], "no limit the project does not state");
  assert.deepEqual(open(["X"], null, {extra: holes}).drc(...limits), [], "nor for a board without its project");
  o = open(["X"], rules, {extra: holes, limits: {min_through_hole_diameter: 1.2, min_hole_to_hole: .3, min_via_annular_width: .1, min_copper_edge_clearance: .5}});
  assert.deepEqual(o.drc(...limits).map(v => [v.type, v.required]).sort(), [["annularRing", .1], ["boardOutlineClearance", .5], ["holeSize", 1.2], ["holeSize", 1.2], ["holeSize", 1.2], ["holeToHole", .3]]);
  const again = JSON.parse(K.exportBoard(o.p, o.doc).files.find(f => f.name.endsWith(".kicad_pro")).content).board.design_settings.rules;
  assert.deepEqual([again.min_through_hole_diameter, again.min_hole_to_hole, again.min_via_annular_width, again.min_copper_edge_clearance], [1.2, .3, .1, .5], "the limits are written back");
  // A limit of 0 comes back as 0, and Waffle's stock rules are not added to the project.
  o = open(["X"], rules, {limits: {min_silk_clearance: 0, min_hole_to_hole: 0}, extra: "(setup (solder_mask_min_width 0.09))"});
  const back = K.exportBoard(o.p, o.doc).files, limited = JSON.parse(back.find(f => f.name.endsWith(".kicad_pro")).content).board.design_settings.rules;
  assert.deepEqual([limited.min_silk_clearance, limited.min_hole_to_hole, o.all("diffPairsRouting").length], [0, 0, 0]);
  assert.doesNotMatch(back.find(f => f.name.endsWith(".kicad_dru"))?.content ?? "", /silk_clearance|diff_pair/);
  assert.equal(o.notes.filter(n => /minimum solder mask web \(0\.09 mm\)/.test(n)).length, 1);

  // A zone keeps its own clearance as the least: each neighbour gets the larger of it and its rule.
  const zone = `(zone (net 1) (net_name "X") (layer "B.Cu") (name "P") (connect_pads (clearance 0.4)) (min_thickness 0.2) (fill yes) (polygon (pts (xy 20 20) (xy 28 20) (xy 28 28) (xy 20 28))))`;
  o = open(["X"], rules, {extra: zone, patterns: [["X", "HV"]]});
  const poured = o.doc.items.find(i => i.kind === "polygon");
  assert.deepEqual([poured.clearance, poured.clearanceMode], [.4, "minimum"]);
  assert.match(K.exportBoard(o.p, o.doc).content, /\(connect_pads (?:\w+ )?\(clearance 0\.4\)\)/, "the file's own value is written back");
  o = open(["X", "Y", "T1"], rules, {limits: {min_hole_clearance: .5}, patterns: [["X", "HV"], ["T?", "Thin"]],
    extra: `(zone (net 2) (net_name "Y") (layer "B.Cu") (name "P") (connect_pads (clearance 0.3)) (min_thickness 0.2) (fill yes (island_removal_mode 1)) (polygon (pts (xy 20 20) (xy 50 20) (xy 50 50) (xy 20 50))))
      (segment (start 25 25) (end 45 25) (width 0.2) (layer "B.Cu") (net 1)) (segment (start 25 30) (end 45 30) (width 0.2) (layer "B.Cu") (net 3)) ${hole(35, 40, 1)}`});
  PP.apply(o.doc, defsOf(o.p), {project: o.p});
  // The height of each opening in the zone: the object's and twice its gap.
  const openingsOf = o => o.doc.pcbDrawing.pours.flatMap(r => PP.rings(r).slice(1)).map(ring => { const ys = ring.filter((_, i) => i % 2); return +(Math.max(...ys) - Math.min(...ys)).toFixed(1); }).sort();
  assert.deepEqual(openingsOf(o), [.2 + 2 * .3, .2 + 2 * .6, 1 + 2 * .5], "a class below the zone's own, class HV, and the board's hole clearance");
  // A custom rule below the classes replaces the zone's clearance, a class below Default (Thin) does not, and the zone fills up
  // to the edge of a rule area (KiCad's refill gives the same gaps).
  o = open(["X", "Y", "T1"], rules, {patterns: [["X", "HV"], ["T?", "Thin"]], dru: `(rule "near" (condition "A.NetClass == 'HV'") (constraint clearance (min 0.15mm)))`,
    extra: `(zone (net 2) (net_name "Y") (layer "B.Cu") (name "P") (connect_pads (clearance 0.4)) (min_thickness 0.2) (fill yes (island_removal_mode 1)) (polygon (pts (xy 20 20) (xy 50 20) (xy 50 50) (xy 20 50))))
      (zone (net 0) (net_name "") (layer "B.Cu") (name "K") (keepout (tracks allowed) (vias allowed) (pads allowed) (copperpour not_allowed) (footprints allowed)) (polygon (pts (xy 30 35) (xy 34 35) (xy 34 37) (xy 30 37))))
      (segment (start 25 25) (end 45 25) (width 0.2) (layer "B.Cu") (net 1)) (segment (start 25 30) (end 45 30) (width 0.2) (layer "B.Cu") (net 3))`});
  PP.apply(o.doc, defsOf(o.p), {project: o.p});
  assert.deepEqual(openingsOf(o), [.2 + 2 * .15, .2 + 2 * .4, 2], "the custom rule, the class, the rule area");
  // A pad's clearance, or its footprint's, comes before class and custom rules, and the board's minimum holds (KiCad's refill gives
  // the same gaps). Before KiCad 9 a pad's 0 takes the footprint's. Pads that a rule cannot tell apart are named.
  const fitted = (ref, x, own, pads) => `(footprint "M:P" (layer "B.Cu") (at ${x} 25) ${own} (property "Reference" "${ref}" (at 0 0) (layer "B.SilkS")) ${pads})`;
  const land = (number, y, own = "") => `(pad "${number}" smd rect (at 0 ${y}) (size 1 1) (layers "B.Cu") ${own})`;
  o = open(["Y"], rules, {limits: {min_clearance: .15, min_hole_clearance: .25}, dru: `(rule "far" (condition "A.Type == 'Pad'") (constraint clearance (min 0.3mm)))`,
    extra: `(zone (net 1) (net_name "Y") (layer "B.Cu") (name "P") (connect_pads (clearance 0.1)) (min_thickness 0.2) (fill yes (island_removal_mode 1)) (polygon (pts (xy 20 20) (xy 50 20) (xy 50 50) (xy 20 50))))
      ${fitted("U1", 23, "", land(1, 0, "(clearance 0.7)") + land(2, 5) + land(3, 10, "(clearance 0.1)"))}
      ${fitted("U2", 30, "(clearance 0.6)", land(1, 0, "(clearance 0)") + '(pad "" np_thru_hole circle (at 0 5) (size 1 1) (drill 1) (layers "*.Cu")) (pad "" np_thru_hole circle (at 0 10) (size 1 1) (drill 0.5) (layers "*.Cu"))')}
      ${fitted("U3", 36, "(clearance 0.5)", land(1, 0)) + fitted("U3", 42, "", land(1, 0)) + fitted("", 48, "(clearance 0.5)", land(1, 0))}
      ${fitted("U4", 40, "", '(pad "1" thru_hole oval (at 0 15) (size 1 3) (drill 1) (layers "*.Cu"))')}`});
  PP.apply(o.doc, defsOf(o.p), {project: o.p});
  assert.deepEqual(openingsOf(o), [1.3, 1.6, 1.6, 1.6, 1.6, 2.2, 2.2, 2.2, 2.4, 3.6], "the last is a land as narrow as its hole, but longer");
  assert.equal(o.notes.filter(n => /Clearances of single pads were not imported.*: U3, \?$/.test(n)).length, 1, o.notes.join("\n"));
  // Pads of the same numbers and clearance share one rule, whatever their part.
  const same = ref => fitted(ref, 25 + 5 * ref.length, "", land(1, 0, "(clearance 0.8)") + land(2, 5, "(clearance 0.8)") + land(3, 10));
  o = open(["Y"], rules, {extra: same("U") + same("UU") + same("UUU")});
  assert.deepEqual((o.doc.rules ?? o.p.rules).list.filter(r => r.name.startsWith("KiCad pad clearance")).map(r => [r.gap, r.scope.source]),
    [[.8, 'pad where (pin.number = "1" or pin.number = "2") and (component.designator = "U" or component.designator = "UU" or component.designator = "UUU")']]);
  // A via diameter rule below the board minimum applies, as KiCad does with it.
  o = open(["X"], rules, {limits: {min_via_diameter: .5}, dru: `(rule "small" (constraint via_diameter (min 0.3mm)))`});
  assert.equal(R.resolver(o.doc, {project: o.p}).viaLimits("X").minDiameter, .3);

  // A class rule is the project's own, also on a board that sets its mask margin.
  const [masked] = I.readSet([file("n.kicad_pcb", '(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal)) (setup (pad_to_mask_clearance 0.07)) (net 0 ""))'), file("n.kicad_pro", JSON.stringify({net_settings: {classes: [D]}}))]);
  assert.deepEqual(masked.documents[0].rules.list.filter(r => r.id.startsWith("KiCadClass-")).map(r => r.origin), [undefined]);
  assert.equal(masked.documents[0].rules.list.find(r => r.type === "solderMask").expansion, .07);

  // A net or a class may be called what JavaScript calls its own.
  o = open(["constructor", "valueOf"], [D, {...HV, name: "constructor"}], {patterns: [["constructor", "constructor"], ["valueOf", "constructor"]]});
  assert.equal(o.gap("constructor", "Y"), .6);

  // Export writes each class's own values, also below Default's.
  o = open(["T1", "X", "Y"], rules, {patterns: [["T1", "Thin"], ["X", "HV"]]});
  const written = JSON.parse(K.exportBoard(o.p, o.doc).files.find(f => f.name.endsWith(".kicad_pro")).content).net_settings.classes;
  assert.deepEqual(written.map(c => [c.name, c.clearance, c.track_width]).sort(), [["Default", .2, .25], ["HV", .6, 1], ["Thin", .1, .25]]);
  o = open(["X", "Y"], rules, {patterns: both});
  const pair = JSON.parse(K.exportBoard(o.p, o.doc).files.find(f => f.name.endsWith(".kicad_pro")).content).net_settings;
  assert.deepEqual(pair.classes.filter(c => c.name !== "Default").sort((a, b) => a.priority - b.priority).map(c => [c.name, c.clearance, c.track_width]), [["HV", .6, 1], ["LV", .3, .5]]);
  assert.deepEqual(pair.netclass_patterns.map(p => p.netclass).sort(), ["HV", "LV"], "a net leaves in every class it came in");
  console.log("PASS KiCad net classes by priority, stored net names, pattern expressions and board limits");
}

// A selection of KiCad files says what it lacks, and a damaged file is refused or named.
{
  const board = extra => `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user)) (net 0 "") (net 1 "A")
    (segment (start 0 0) (end 5 0) (width 0.25) (layer "F.Cu") (net 1))
    ${extra || ""})`;
  const pro = JSON.stringify({net_settings: {classes: [{name: "Default", clearance: 1.5, track_width: .2}]}});
  const sheet = extra => `(kicad_sch (version 20250114) (uuid "00000000-0000-4000-8000-000000000001") (paper "A4") ${extra || ""})`;
  const read = (...files) => I.readSet(files.map(([name, text]) => file(name, text)));
  const said = (results, pattern) => results.map(r => r.notes.filter(n => pattern.test(n)).length);
  const gap = result => result.documents[0].rules.list.find(r => r.type === "clearance").gap;

  // Only the project file with the board's name applies to it.
  let r = read(["a.kicad_pcb", board()], ["b.kicad_pcb", board()], ["b.kicad_pro", pro]);
  assert.deepEqual([gap(r[0]) === 1.5, gap(r[1])], [false, 1.5]);
  assert.deepEqual(said(r, /a\.kicad_pro, which was not selected\. b\.kicad_pro is another board's/), [1, 0, 0]);
  assert.deepEqual(said(read(["a.kicad_pcb", board()]), /Net classes and board limits were not read: .* a\.kicad_pro/), [1]);
  assert.deepEqual(said(read(["a.kicad_pcb", board('(net_class "Default" "" (clearance 0.3) (trace_width 0.2))')]), /not read/), [0], "a KiCad 5 board holds its own classes");
  // A rules file without its board, and a sheet without its file.
  r = read(["a.kicad_pcb", board()], ["b.kicad_dru", '(version 1) (rule "far" (constraint clearance (min 8mm))) (rule "wide" (constraint track_width (min 1mm)))']);
  assert.deepEqual(said(r, /rules were not read: no selected board is named b\.kicad_pcb/), [0, 1]);
  const child = `(sheet (at 10 10) (size 20 10) (uuid "00000000-0000-4000-8000-000000000002") (property "Sheetname" "Power" (at 10 9 0)) (property "Sheetfile" "power.kicad_sch" (at 10 21 0)))`;
  assert.deepEqual(said(read(["top.kicad_sch", sheet(child)]), /without their file: power\.kicad_sch/), [1]);
  assert.deepEqual(said(read(["top.kicad_sch", sheet(child)], ["power.kicad_sch", sheet()]), /without their file/), [0, 0]);
  // Every note reaches the import report once.
  r = read(["old.kicad_pcb", board().replace("20240108", "20171130")]);
  assert.deepEqual(said(r, /predates KiCad 6/), [1]);

  // A file in the middle of a merge holds both sides: KiCad refuses it, and so does the import.
  const merge = '<<<<<<< HEAD\n(gr_text "ours" (at 0 0) (layer "F.Cu"))\n=======\n(gr_text "theirs" (at 0 0) (layer "F.Cu"))\n>>>>>>> feature\n';
  assert.throws(() => read(["a.kicad_pcb", board(merge)]), /a\.kicad_pcb — The file has unresolved merge conflict markers/);
  assert.throws(() => read(["a.kicad_sch", sheet(merge)]), /merge conflict markers/);
  assert.throws(() => read(["a.kicad_pcb", board()], ["a.kicad_pro", "{\n<<<<<<< HEAD\n}"]), /merge conflict markers/);
  assert.throws(() => read(["a.kicad_pcb", board("stray")]), /"stray" stands between its records/);
  assert.equal(read(["a.kicad_pcb", board('(gr_text "<<<<<<< not a marker" (at 0 0) (layer "F.Cu"))')])[0].documents[0].items.length, 2);

  // A number that is no number drops its object, with a note, and never becomes another value.
  const items = extra => { const [x] = read(["a.kicad_pcb", board(extra)]); return [x.documents[0].items.length - 1, x.notes.filter(n => /were skipped/.test(n)).length]; };
  for (const bad of ['(segment (start 0 0) (end 5 0) (width -3) (layer "F.Cu") (net 1))', '(segment (start 0 0) (end 5 0) (width nan) (layer "F.Cu") (net 1))',
    '(via (at 1 1) (size nan) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))', '(zone (net 1) (layer "F.Cu") (polygon (pts (xy 0 0) (xy nan 5) (xy 5 5) (xy 5 0))))'])
    assert.deepEqual(items(bad), [0, 1], bad);
  assert.deepEqual(items('(via (at 1 1) (layers "F.Cu" "B.Cu") (net 1))'), [1, 0], "a size left out has KiCad's default");
  console.log("PASS KiCad selections name what is missing; merge conflicts and damaged numbers");
}
