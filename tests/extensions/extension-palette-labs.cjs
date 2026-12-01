"use strict";
const assert=require("node:assert/strict");
require("../../app/shell/prefs-theme-i18n/labs.js");
require("../../app/shell/prefs-theme-i18n/prefs.js");
const examples=__dirname+"/../../extensions/examples/", harness=require(examples+"harness.cjs");
async function run() {
  const h=await harness.setup(), X=h.X;
  let provider, shown;
  globalThis.WafflePalette={registerProvider(id,value){if (id==="extensions") provider=value;},invalidateProvider(){},present(model){shown=model;}};
  const ordinary={command:"mixed.regular",title:"Ordinary command"}, id="test.mixed-labs";
  const manifest={id,name:"Mixed notebook package",version:"1.0.0",apiVersion:1,main:"main.js",permissions:["ui:command"],
    contributes:{commands:[ordinary],paletteCommands:[{id:"lookup",name:"Notebook lookup",command:"mixed.lookup"}]}};
  const files={"waffle-extension.json":JSON.stringify(manifest),"main.js":'exports.activate=api=>{api.commands.register("mixed.regular",()=>"regular");api.commands.register("mixed.lookup",()=>({kind:"detail",title:"Notebook details",text:"Ready"}));};'};
  await X.install(files);await h.installFolder(examples+"palette-footprints",["thumbnail.js"]);
  assert.ok(X.list().some(e=>e.id==="waffle.spice"),"the ordinary R3–5 extension is available");
  assert.equal(await X.execute(ordinary.command),"regular");
  const invalid={...manifest,id:"test.mixed-invalid",contributes:{commands:[{command:"invalid.regular",title:"Ordinary fallback"}],paletteCommands:[{id:"invalid",name:"Unknown command",command:"waffle.reserved"}]}};
  await assert.rejects(X.install({"waffle-extension.json":JSON.stringify(invalid),"main.js":'exports.activate=api=>api.commands.register("invalid.regular",()=>"fallback");'}),/extension-owned command/);
  await X.readyNotebook();
  assert.ok(provider);
  const ctx={kind:"pcb",docId:h.board().id,point:[0,0],selection:[]};
  const keys=()=>provider.entries(ctx).map(r=>r.key);
  assert.ok(keys().includes("command:ext:test.mixed-labs:lookup"));
  assert.ok(keys().includes("insert:ext:example.footprints:footprint"));
  assert.ok(!keys().includes("command:ext:test.mixed-invalid:invalid"));
  assert.equal(await X.execute("mixed.regular"),"regular");
  await provider.entries(ctx).find(row=>row.key==="command:ext:test.mixed-labs:lookup").run({query:"check",context:ctx});
  assert.deepEqual(shown,{kind:"detail",title:"Notebook details",text:"Ready",actions:[],blocks:[]});
  const ext="command:ext:test.mixed-labs:lookup", K=WaffleKeymap;
  K.setBindings(ext,["Ctrl+Alt+F9"]);const stored=K.exportJSON();
  assert.equal(K.resolve("Ctrl+Alt+F9",{kind:"pcb",canvas:true}),ext);
  assert.equal(K.exportJSON(),stored);await X.shutdown();
  console.log("PASS mixed extensions, validation, shortcut storage and ordinary SPICE");
}
run().catch(error=>{console.error(error);throw error;});
