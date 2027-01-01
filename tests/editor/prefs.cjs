"use strict";
// WafflePrefs: one versioned preferences object, migration from older keys, change events,
// import/export without secrets, and sheet defaults.
const assert=require("node:assert/strict");
const {appFile}=require("../support/app-source-paths.cjs");
const store=new Map(),storage={getItem:k=>store.has(k)?store.get(k):null,setItem:(k,v)=>store.set(k,String(v)),removeItem:k=>store.delete(k)};
Object.defineProperty(globalThis,"localStorage",{value:storage,configurable:true,writable:true});
// An older install: object snap settings in their own key.
store.set("atrium.snap.v1",JSON.stringify({grid:true,objects:false,radius:12,pads:true}));
require(appFile("model.js"));
require(appFile("labs.js"));
require(appFile("prefs.js"));
const P=WafflePrefs;
require(appFile("diagnostics.js"));
const D=WaffleDiagnostics;
assert.equal(D.performance,null);
const lease=D.startPerformance(), telemetry=()=>D.performanceSnapshot().rows;
P.set("general.units","mil");
P.set("general.units","mil");
const setItem=storage.setItem;
storage.setItem=()=>{throw Error("private storage failure");};
try {P.set("general.units","mm");} finally {storage.setItem=setItem;}
const [settings]=telemetry();
assert.equal(telemetry().length,1);
assert.equal(settings.component,"settings");
assert.equal(settings.operation,"save");
assert.equal(settings.counts.started,2,"an unchanged preference is not saved");
assert.equal(settings.counts.completed,1);
assert.equal(settings.counts.failed,1);
assert.doesNotMatch(JSON.stringify(settings),/general.units|private storage failure/);
lease.stop();
P.set("general.units","mil");P.reset(["general.units"]); // restore the test's original file bytes

// Migration: the snap key becomes prefs; the old key stays for pcb-edit.js.
assert.equal(P.get("pcb.snapObjects"),false);
assert.equal(P.get("pcb.snapRadius"),12);
assert.equal(P.get("pcb.snapGrid"),true,"defaults are not stored");
const saved=JSON.parse(store.get(P.STORE));
assert.equal(saved.format,"atrium-prefs");assert.equal(saved.version,1);
assert.deepEqual(saved.values,{"pcb.snapObjects":false,"pcb.snapRadius":12});
assert.ok(store.has("atrium.snap.v1"));
// Migration runs once: a stored prefs object wins over the old key.
store.set("atrium.snap.v1",JSON.stringify({objects:true}));P.reload();
assert.equal(P.get("pcb.snapObjects"),false);

// The retired preference travels with settings as inert data, including a
// stored value equal to the former default and uninterpreted future values.
const retired = "pcb.violationDetails";
assert.equal(P.DEFAULTS[retired],undefined);
assert.equal(P.READERS[retired],undefined);
for (const value of ["hover","click",{mode:"future"}]) {
  const bundle={format:P.FORMAT,version:1,values:{[retired]:value}};
  store.set(P.STORE,JSON.stringify(bundle));P.reload();
  assert.deepEqual(JSON.parse(P.exportJSON()).values[retired],value);
  P.reset([retired]);P.importJSON(JSON.stringify(bundle));P.reload();
  assert.deepEqual(JSON.parse(P.exportJSON()).values[retired],value);
}
P.reset([retired]);

// get/set with validation and clamping.
assert.equal(P.get("general.units"),"mm");
assert.equal(P.get().general===undefined,true);
assert.equal(P.get()["pcb.smartGuides"],true);
assert.throws(()=>P.set("general.units","furlong"),/one of mm, mil/);
assert.equal(P.set("pcb.snapRadius",99),40,"clamped to the range");
assert.equal(P.set("general.autoIncrement","false"),false);
assert.throws(()=>P.set("schematic.grid","wide"),/number/);
// Change events, with an optional key prefix; unchanged values emit nothing.
const seen=[],pcb=[];
const off=P.on(e=>seen.push(e.key+"="+e.value)),offPcb=P.on("pcb.",e=>pcb.push(e.key));
P.set("general.units","mil");P.set("general.units","mil");P.set({"pcb.hud":true,"schematic.grid":2.54});
assert.deepEqual(seen,["general.units=mil","pcb.hud=true","schematic.grid=2.54"]);
assert.deepEqual(pcb,["pcb.hud"]);
off();offPcb();P.set("pcb.hud",false);assert.equal(seen.length,3);
// Setting a value back to its default removes it from storage.
assert.equal(JSON.parse(store.get(P.STORE)).values["pcb.hud"],undefined);
// Other modules may add their own keys.
P.set("bom.lastView","Grouped");assert.equal(P.get("bom.lastView"),"Grouped");

// Secrets never enter prefs, exports or imports.
assert.throws(()=>P.set("ai.apiKey","sk-123"),/secrets/);
assert.throws(()=>P.set("suppliers.token","x"),/secrets/);
const text=P.exportJSON(),data=JSON.parse(text);
assert.equal(data.format,"atrium-prefs");assert.equal(data.values["general.units"],"mil");
assert.doesNotMatch(text,/apiKey|sk-/i);
assert.doesNotMatch(JSON.stringify(JSON.parse(text).values),/token/i);
store.set(P.STORE,JSON.stringify({format:"atrium-prefs",version:1,values:{"general.units":"mil","ai.apiKey":"leak"}}));P.reload();
assert.equal(P.get("ai.apiKey"),undefined,"a stored secret is dropped on load");
assert.doesNotMatch(P.exportJSON(),/leak/);

// Import: validates, applies, skips secrets and bad values; refuses other files and newer versions.
P.reset();assert.equal(P.get("general.units"),"mm");
const r=P.importJSON(JSON.stringify({format:"atrium-prefs",version:1,values:{"general.units":"mil","pcb.trackWidth":.2,"ai.token":"x","general.startPage":"sometimes"}}));
assert.deepEqual(r.skipped.sort(),["ai.token","general.startPage"]);
assert.equal(P.get("general.units"),"mil");assert.equal(P.get("pcb.trackWidth"),.2);
assert.throws(()=>P.importJSON("{}"),/not a Waffle preferences file/);
assert.throws(()=>P.importJSON("nope"),/not valid JSON/);
assert.throws(()=>P.importJSON(JSON.stringify({format:"atrium-prefs",version:9,values:{}})),/newer Waffle/);
// Round trip.
const before=P.get();P.importJSON(P.exportJSON());assert.deepEqual(P.get(),before);

// Sheet defaults for sheets the user adds: only values that differ from the defaults.
P.reset();
let s=P.sheetDefaults(Waffle.sheet("schematic","S"));assert.equal(s.grid,1.27);assert.equal(s.sheet,undefined);
P.set({"schematic.grid":2.54,"schematic.sheetSize":"A3","schematic.orientation":"portrait","pcb.grid":.1});
s=P.sheetDefaults(Waffle.sheet("schematic","S"));assert.equal(s.grid,2.54);assert.deepEqual(s.sheet,{size:"A3",orientation:"portrait"});
assert.equal(P.sheetDefaults(Waffle.sheet("pcb","B")).grid,.1);
assert.deepEqual(Object.keys(P.changed()).sort(),["pcb.grid","schematic.grid","schematic.orientation","schematic.sheetSize"]);
const usualPages = ["general","schematic","pcb","routing","appearance","keyboard","extensions","library"];
const pageIds = () => P.pages().map(p => p.id);
assert.deepEqual(pageIds(), usualPages);
const labs = WaffleLabs;
const optIns = {"butter.visualHistory":true, "butter.numericFields":true};
store.set(P.STORE,JSON.stringify({format:P.FORMAT,version:P.VERSION,values:optIns}));
P.reload();
assert.equal(labs.butterEnabled("visualHistory"), true);
assert.equal(labs.butterEnabled("numericFields"), true);
assert.deepEqual(JSON.parse(P.exportJSON()).values, optIns);
P.reset();
// A graduated Butter feature (WafflePrefs.GRADUATED) is on by default in prefs and labs alike.
// A stored false still turns it off; Reset brings the default back. Beta features stay off.
assert.deepEqual(P.GRADUATED, ["links", "query", "tables", "slides", "datasheets", "drop", "odb"]);
assert.ok(Object.isFrozen(P.GRADUATED));
assert.equal(P.get("butter.odb"), true);
assert.equal(labs.butterEnabled("odb"), true);
assert.equal(P.get("butter.links"), true);
assert.equal(labs.butterEnabled("links"), true);
assert.equal(P.get("butter.query"), true);
assert.equal(labs.butterEnabled("query"), true);
assert.equal(P.get("butter.macros"), false);
assert.equal(labs.butterEnabled("macros"), false);
for (const feature of P.GRADUATED) {
  const key = "butter." + feature;
  const graduatedEvents = [], offGraduated = P.on(key, event => graduatedEvents.push(event.value));
  P.set(key, true);
  assert.equal(JSON.parse(store.get(P.STORE) ?? "{\"values\":{}}").values[key], undefined, "the default is not stored");
  P.set(key, false);
  assert.equal(P.get(key), false);
  assert.equal(labs.butterEnabled(feature), false);
  assert.equal(JSON.parse(store.get(P.STORE)).values[key], false);
  P.reload();
  assert.equal(P.get(key), false, "an explicit off switch survives a reload");
  P.reset([key]);
  assert.equal(P.get(key), true);
  assert.deepEqual(graduatedEvents, [false, true]);
  offGraduated();
  store.set(P.STORE, JSON.stringify({format:P.FORMAT, version:P.VERSION, values:{[key]:"false"}}));
  P.reload();
  assert.equal(P.get(key), true, "only a stored boolean false turns a graduated feature off");
  P.reset();
}
const page=P.registerPage({id:"demo",title:"Demo",order:50,render(){}});
assert.ok(P.pages().some(p=>p.id==="demo"));page.dispose();assert.ok(!P.pages().some(p=>p.id==="demo"));
// Lazy-loaded and small.
const size=require("node:fs").readFileSync(require("../support/app-source-paths.cjs").appFile("prefs.js")).length;
// Raised from 40,000 on 2026-11-19 after four features added settings. New feature pages should
// self-register from their own lazy module with WafflePrefs.registerPage (as camera.js does) rather than grow prefs.js.
// 50,500 on 2026-11-19: the extend() hook that lets prefs-storage.js add tools' own keys to export and reset.
// 51,000 on 2026-11-20: Schematic › General › Single "\" negation (a row on an existing page; the redraw lives in sch-appearance.js).
// The Settings sidebar, responsive page picker and per-setting reset share the same lazy Preferences module.
// 57,500 on 2026-11-29: the list of Butter features out of beta (GRADUATED), which get() and startup read before any lazy module loads.
// 58,000 on 2026-11-30: Routing › Interactive routing defaults (conflictMode, glossEffort, pushVias) in DEFAULTS, CHOICES and READERS.
// 60,500 on 2026-12-07: Schematic › separate visible/electrical grid defaults, autoSplitWire and convertSpecialStrings on the existing Schematic page.
// 61,000 on 2026-12-18: the page api builds rows from the library's settings parts (setting, actionRow, a group's actions
// and note), which the pages in other modules now use instead of their own row markup.
// 61,500 on 2026-12-24: the open page follows a change made elsewhere, and keeps the sections that keep themselves current.
// 61,700 on 2026-12-26: Preferences that opens late leaves the keyboard where it went.
// 62,000 on 2026-12-26: a length is shown and typed in the project's unit.
// 62,200 on 2026-12-28: registers WafflePrefs with WaffleKernelHost so kernel modules do not reach up to prefs.js.
// 65,200 on 2026-12-29: epoch-scoped Preferences search cache, nav reuse and mounted body reuse (#594); what a group has
// learned is shown by one builder (facts).
assert.ok(size<65200,"prefs.js "+size+" bytes");
console.log("SHIM-OK prefs");
