"use strict";

// Real Chromium smoke test with isolated profiles. Requires playwright-core and an installed Chrome/Chromium.
// Run: node tests/integration-browser.cjs [--group NAME | --step NAME] [--executable PATH] [--snapshot DIR]
// Each step runs in a process and a browser of its own. A failed step is named and the run carries on.
// --list-steps prints every group and step. --snapshot saves the pictures some steps take in DIR.
// demoProjectWorkflow also writes its performance capture to --performance-snapshot PATH.
// A module's own switches, such as --file-focus-only of browser-menu-toggle, need the module run by itself.
const assert=require("node:assert/strict");
const {spawn}=require("node:child_process");
const {once}=require("node:events");
const fs=require("node:fs/promises");
const path=require("node:path");
const {pathToFileURL}=require("node:url");
const {windowPanel,showPanel,closeTab}=require("./support/window-panels.cjs");
const {onDrawing}=require("./support/frame-keyboard.cjs");
const {readProjectZIP}=require("./support/browser-native-project.cjs");
const {projectFromRecords}=require("./support/native-cad.cjs");

const STEP_LIMIT=900; // seconds

// Loaded by a step, so that listing the steps needs only Node.
const playwright=()=>require("./support/playwright.cjs");

// Retry readiness observations in place. The action that produced the state and
// any assertions about it run once, so the same page retains any errors.
async function retryWait(wait){
  try{return await wait();}
  catch(error){
    if(!(error instanceof playwright().errors.TimeoutError))throw error;
    console.log("browser readiness retry after "+error.message.split("\n")[0]);
    return wait();
  }
}
const waitFor=(locator,options)=>retryWait(()=>locator.waitFor(options));
const waitForFunction=(page,check,arg,options)=>retryWait(()=>page.waitForFunction(check,arg,options));

function option(name){
  const i=process.argv.indexOf(name);
  if(i<0)return undefined;
  assert.ok(process.argv[i+1] && !process.argv[i+1].startsWith("--"),"missing value for "+name);
  return process.argv[i+1];
}
const snapshot=(file="")=>option("--snapshot")&&path.resolve(option("--snapshot"),file);

async function keyboardProfiles(browser){
  const page=await browser.newPage({viewport:{width:1400,height:960}});
  const errors=[],engineRequests=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("request",r=>{if(/\/engine-(core|mvp|simd128)\.js$/.test(r.url()))engineRequests.push(r.url());});
  page.setDefaultTimeout(6000);
  try{
    await page.goto(pathToFileURL(path.join(__dirname,"..","app","index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await waitFor(page.locator("#doc-name").filter({hasText:"Sensor board"}));
    await page.evaluate(async()=>{
      await WaffleLazy.need(["WaffleKeymapPresets","WafflePalette","WaffleVSKeys","WaffleCamera","WafflePrefs"]);
    });
    const primary=await page.evaluate(()=>WaffleKeymap.mac?"Meta":"Control");
    const press=key=>page.keyboard.press(key.replace(/^Mod\+/,primary+"+"));
    const focus=()=>page.locator("#canvas").focus();
    const tool=name=>waitForFunction(page,name=>WaffleNavHost.tool()===name,name);
    const editor=async kind=>{await page.locator(`#document-tabs [data-kind=${kind}]:visible`).first().click();await focus();};
    const profile=async name=>{
      await page.evaluate(name=>{WaffleKeymap.setPreset(name);WaffleNavHost.act("select");},name);
      await focus();
    };
    const chain=async(...keys)=>{for(const key of keys)await press(key);};
    const palette=page.locator("dialog.nav-palette[open]");

    await profile("altium");
    await editor("pcb");
    const [anchor,other]=await page.evaluate(()=>{
      if(globalThis.WaffleRouter)throw Error("Expected the board to open with the router still cold.");
      const head=document.head,append=head.append.bind(head),held=[];
      const routerFiles=new Set(["packages/pcb-routing/router.js","packages/pcb-routing/diffpair.js","packages/pcb-routing/route-feel.js","packages/pcb-routing/drag-reroute.js"]);
      head.append=(...nodes)=>{
        for(const node of nodes){
          if(node.tagName==="SCRIPT"&&routerFiles.has(node.getAttribute("src")))held.push(node);
          else append(node);
        }
      };
      globalThis.releaseRouterScripts=()=>{delete head.append;append(...held);};
      const H=WaffleNavHost,b=H.canvas().getBoundingClientRect();
      WaffleCamera.takeCamera(H.view());
      return [[b.left+b.width*.44,b.top+b.height*.48],[b.left+b.width*.57,b.top+b.height*.53]];
    });
    const conflict=()=>press("Shift+KeyR");
    const routeState=()=>page.evaluate(()=>{
      const s=WaffleNavHost.routeSessionNow();
      return s?{mode:s.state.mode,net:s.state.net,...s.anchor()}:null;
    });
    const exitRoute=async()=>{await press("Escape");await press("Escape");await tool("select");};
    await chain("p","t");await tool("route");
    await page.mouse.click(...other);
    await conflict();
    assert.equal(await routeState(),null);
    await press("Escape");await tool("select");
    await chain("p","t");await tool("route");
    await conflict();
    await page.mouse.click(...anchor);
    await page.mouse.move(...other);
    assert.equal(await routeState(),null);
    await page.evaluate(()=>releaseRouterScripts());
    await waitForFunction(page,()=>!!WaffleNavHost.routeTool());
    const coldRoute=await routeState();
    assert.equal(coldRoute.mode,"push","only the active cold route keeps its Shift+R");
    await exitRoute();
    await chain("p","t");await tool("route");
    await page.mouse.click(...anchor);
    assert.deepEqual(await routeState(),coldRoute,"the queued click anchors the same route as a warm click");
    await exitRoute();

    const modes=["walkaround","push","hug","stop","ignore"];
    const advance=mode=>modes[(modes.indexOf(mode)+1)%modes.length];
    let mode="push";
    for(const [name,keys] of [
      ["altium",["p","t"]],["classic",["w"]],["kicad",["x"]],["vscode",["w"]],
      ["allegro",["F3"]],["modern",["r"]],["rts",["p","t"]]
    ]){
      await profile(name);
      await chain(...keys);await tool("route");
      await conflict();mode=advance(mode);
      await page.mouse.click(...anchor);
      assert.equal((await routeState())?.mode,mode,name+" arms the first anchor in "+mode);
      for(let i=0;i<modes.length;i++){
        await conflict();mode=advance(mode);
        assert.equal((await routeState())?.mode,mode,name+" cycles the live route to "+mode);
      }
      await exitRoute();
    }
    assert.deepEqual(engineRequests,[],"Home, opening the board and interactive routing leave WASM unloaded");

    await profile("altium");
    await editor("schematic");
    await chain("p","w");await tool("route");await press("Escape");
    await press("Control+m");await tool("measure");await press("Escape");
    await press("Control+w");await tool("route");await press("Escape");

    await profile("classic");
    await editor("pcb");
    await press("Mod+d");
    await waitFor(page.locator('#inspector details[open] > summary[data-t="Layers"]'));

    await profile("kicad");
    await press("x");await tool("route");await press("Escape");
    await editor("schematic");
    await press("w");await tool("route");await press("Escape");

    await profile("vscode");
    await press("Mod+p");await waitFor(palette);
    await press("Escape");
    const docId=await page.evaluate(()=>WaffleNavHost.currentId());
    await press("Mod+w");
    await waitForFunction(page,id=>WaffleNavHost.currentId()!==id,docId);
    await press("Mod+Shift+t");
    await waitForFunction(page,id=>WaffleNavHost.currentId()===id,docId);

    await profile("allegro");
    await editor("pcb");
    await press("F3");await tool("route");
    await press("F6");await tool("select");
    const scale=await page.evaluate(()=>WaffleNavHost.view().camera().scale);
    await press("F11");await waitForFunction(page,scale=>WaffleNavHost.view().camera().scale>scale,scale);

    await profile("modern");
    await press("t");await tool("label");await press("Escape");
    await editor("schematic");
    await press("t");await waitFor(page.getByRole("dialog",{name:"Place text",exact:true}));await press("Escape");
    await focus();await press("Mod+Shift+p");await waitFor(palette);
    await press("Mod+s");assert.equal(await palette.count(),1,"ordinary palette opening does not start a Modern chord");
    await press("Escape");await focus();
    await press("Mod+k");await palette.waitFor();await press("Mod+s");
    await waitFor(page.getByRole("dialog",{name:"Keyboard shortcuts",exact:true}));
    await press("Escape");

    await profile("rts");
    const y=await page.evaluate(()=>WaffleNavHost.view().camera().cy);
    await press("w");await waitForFunction(page,y=>WaffleNavHost.view().camera().cy!==y,y);
    await chain("p","w");await tool("route");await press("Escape");

    await profile("altium");
    const units=()=>page.evaluate(()=>WaffleNavHost.units());
    const initialUnits=await units();
    await page.evaluate(()=>{
      WaffleKeymap.setBindings("toggle-units",["Mod+C"]);
      window.__keyTestCopies=0;
      document.addEventListener("copy",()=>window.__keyTestCopies++);
    });
    await press("Mod+c");
    assert.notEqual(await units(),initialUnits,"custom keyboard binding overrides browser copy on canvas");
    const copies=()=>page.evaluate(()=>window.__keyTestCopies);
    assert.equal(await copies(),0);
    await page.evaluate(()=>{
      WaffleKeymap.resetCommand("toggle-units");WaffleKeymap.setBindings("copy",[]);
    });
    await press("Mod+c");assert.equal(await copies(),0,"removing Copy disables its design shortcut");
    await page.evaluate(()=>{
      WaffleKeymap.setBindings("toggle-units",["Mod+Alt+Left","Mod+Z"]);
      document.querySelector("#current-document-tab").focus();
    });
    await press("Mod+Alt+ArrowLeft");assert.equal(await units(),initialUnits,"tab focus preserves a modified arrow shortcut");
    await page.evaluate(()=>{
      const input=document.createElement("input");input.id="keymap-test-input";
      document.body.append(input);input.focus();
    });
    // One native insertion creates one undo unit regardless of how browser timers group keystrokes.
    await page.keyboard.insertText("text");await press("Mod+z");
    assert.equal(await page.locator("#keymap-test-input").inputValue(),"");
    assert.equal(await units(),initialUnits,"editing text retains native undo");

    await editor("pcb");
    const reference=page.locator("dialog.kcs-dialog[open]");
    const scope=reference.getByRole("combobox",{name:"Shortcut scope"});
    const search=reference.getByRole("searchbox",{name:"Filter shortcuts"});
    const row=id=>reference.locator('.kcs-row[data-q*="'+id+'"]');
    assert.equal(await page.locator('.work-menu[data-menu="help"] [data-action="cheatsheet"]').count(),0);
    await page.evaluate(()=>document.querySelector('.work-menu[data-menu="help"] [data-action="shortcuts"]').click());
    await reference.waitFor();
    assert.equal(await scope.inputValue(),"pcb");
    assert.ok(await row("pcb-arc-center").count()>0);
    assert.equal(await row("sch-power").count(),0);
    // Filtering keeps the window and its field where they are, and a filter that finds nothing says so.
    await reference.evaluate(d=>Promise.all(d.getAnimations({subtree:true}).map(a=>a.finished)));
    const place=async()=>JSON.stringify([await reference.boundingBox(),await search.boundingBox()]),opened=await place();
    await search.fill("rout");
    assert.equal(await place(),opened);
    await search.fill("sch-power");
    assert.equal(await reference.locator(".kcs-row:visible").count(),0);
    await reference.getByText("No shortcuts match.",{exact:true}).waitFor();
    assert.equal(await place(),opened);
    await scope.selectOption("schematic");
    assert.equal(await row("pcb-arc-center").count(),0);
    await row("sch-power").first().waitFor();
    await reference.getByRole("button",{name:"Customise…",exact:true}).click();
    const custom=page.getByRole("dialog",{name:"Keyboard shortcuts",exact:true});
    assert.equal(await custom.getByRole("combobox",{name:"Where",exact:true}).inputValue(),"schematic");
    await custom.getByRole("button",{name:"Close",exact:true}).click();
    await focus();
    await press("Mod+Shift+/");
    await reference.waitFor();
    await reference.getByRole("button",{name:"Close shortcut reference"}).click();
    await reference.waitFor({state:"hidden"});
    await press("Mod+Shift+/");
    await reference.waitFor();
    await press("Escape");
    await reference.waitFor({state:"hidden"});
    await page.evaluate(()=>WafflePrefs.set("keyboard.peekCheatsheet",true));
    await page.keyboard.down(primary);
    await reference.waitFor();
    await page.keyboard.up(primary);
    await reference.waitFor({state:"hidden"});
    assert.deepEqual(errors,[]);
    console.log("PASS real browser shortcuts for all seven profiles, cold first anchor, routing modes, Modern palette chords, custom bindings and native text undo");
  }finally{await page.close();}
  await require("./schematic/browser-wire-finish.cjs")(browser);
  await require("./schematic/browser-net-tags.cjs")(browser);
}

async function extensionPackages(browser){
  for(const mode of ["auto","always"]){
    const page=await browser.newPage(),sources=[],remote=[],errors=[];
    page.setDefaultTimeout(8000);
    page.on("request",r=>{
      if(/\/extensions\/(?:bundled\.js|packages\/[^/]+\.js)$/.test(r.url()))sources.push(r.url().split("/").at(-1));
      if(/^https?:/.test(r.url()))remote.push(r.url());
    });
    page.on("pageerror",e=>errors.push(e.message));
    try{
      await page.addInitScript(mode=>{
        if(window!==window.top)return;
        localStorage.setItem("atrium.prefs",JSON.stringify({format:"atrium-prefs",version:1,values:{"general.efficiency":mode}}));
      },mode);
      await page.goto(pathToFileURL(path.join(__dirname,"..","app","index.html")).href);
      await waitForFunction(page,()=>globalThis.WaffleStartPage?.isOpen());
      assert.equal(await page.evaluate(()=>!!globalThis.WaffleExtensions),false,"Welcome keeps the runtime cold on a fresh profile");
      assert.deepEqual(sources,[],"Welcome requests no extension packages");
      await page.getByRole("button",{name:"Continue to editor",exact:true}).click();
      await waitForFunction(page,()=>!WaffleStartPage.isOpen()&&globalThis.WaffleExtensions?.attached);
      assert.deepEqual(await page.evaluate(()=>[WafflePower.mode(),WaffleExtensions.workers.length,
        !!WaffleKeymap.command("ai.askSelection"),WaffleExtensions.commands().some(c=>c.id==="calculators.show")]),[mode,0,true,true]);
      assert.deepEqual(sources,[],"the workbench registers commands without reading inactive extension source");
      if(mode==="always"){
        await page.evaluate(()=>{
          const head=document.head,append=head.append;
          head.append=function(...nodes){
            const script=nodes.find(n=>n.tagName==="SCRIPT"&&n.src.endsWith("/extensions/packages/waffle.calculators.js"));
            if(!script)return append.apply(this,nodes);
            delete head.append;
            queueMicrotask(()=>script.onerror(new Event("error")));
          };
        });
        await assert.rejects(page.evaluate(()=>WaffleExtensions.execute("calculators.compute","track",{current:1})),/Couldn't load the built-in extension/);
        assert.equal(await page.evaluate(()=>WaffleExtensions.workers.length),0,"failed source load starts no worker");
      }
      await page.evaluate(()=>WaffleExtensions.execute("calculators.show"));
      const panel=page.locator(".panel-calc:visible"),picker=panel.getByRole("combobox",{name:"Calculator",exact:true});
      assert.equal(await panel.count(),1,"the legacy command opens one native calculator panel");
      await require("./analysis/browser-calculators.js").assertCatalog(picker);
      assert.ok(await picker.evaluate(node=>node===document.activeElement),"the native calculator picker receives focus");
      await picker.selectOption({label:"Voltage divider"});
      await panel.getByRole("textbox",{name:"Input voltage",exact:true}).fill("9");
      await panel.getByRole("textbox",{name:"Upper resistor",exact:true}).fill("2000");
      await panel.getByRole("textbox",{name:"Lower resistor",exact:true}).fill("1000");
      await panel.locator(".calc-out .ui-prop-value[data-headline]").getByText("3 V",{exact:true}).waitFor();
      assert.deepEqual(await panel.locator(".calc-out .ui-prop-value").allTextContents(),["3 V","3 mA"]);
      await picker.selectOption({label:"LED series resistor"});
      await panel.getByRole("textbox",{name:"Supply voltage",exact:true}).fill("12");
      await panel.getByRole("textbox",{name:"Forward voltage",exact:true}).fill("2");
      await panel.getByRole("textbox",{name:"LED current",exact:true}).fill("20");
      await panel.locator(".calc-out .ui-prop-value[data-headline]").getByText("500 Ω",{exact:true}).waitFor();
      assert.deepEqual(await panel.locator(".calc-out .ui-prop-value").allTextContents(),["500 Ω","200 mW"]);
      assert.deepEqual(sources,[],"opening the view never activates a script worker");
      assert.equal(await page.evaluate(()=>WaffleExtensions.workers.length),0,"opening and using native forms starts no extension worker");
      const amps=await page.evaluate(async()=>(await WaffleExtensions.execute("calculators.compute","via",{drill:.3,plating:25,rise:10})).current);
      assert.ok(Math.abs(amps-1.9)<.05,"the offline script API still runs");
      assert.deepEqual(sources,["waffle.calculators.js"]);
      assert.deepEqual(remote,[]);
      assert.deepEqual(errors,[]);
    }finally{await page.close();}
  }
  await installedExtensionStartup(browser);
  await require("./extensions/browser-extension-themes.js")(browser);
  await require("./extensions/browser-extension-dialogs.cjs")(browser);
  await require("./extensions/browser-script-transactions.js")(browser);
  await require("./extensions/browser-held-part-scripts.cjs")(browser);
  await require("./extensions/browser-engine-calls.js")(browser);
  console.log("PASS cold extension runtime at Welcome, installed activation, offline first use and load retry");
}

async function installedExtensionStartup(browser){
  const page=await browser.newPage(),errors=[];
  page.setDefaultTimeout(8000);
  page.on("pageerror",e=>errors.push(e.message));
  try{
    await page.addInitScript(()=>{
      if(window!==window.top)return;
      localStorage.setItem("atrium.prefs",JSON.stringify({format:"atrium-prefs",version:1,
        values:{"general.efficiency":"always","general.startPage":"always"}}));
    });
    await page.goto(pathToFileURL(path.join(__dirname,"..","app","index.html")).href);
    await page.getByRole("button",{name:"Continue to editor",exact:true}).click();
    await waitForFunction(page,()=>!WaffleStartPage.isOpen()&&globalThis.WaffleExtensions?.attached);
    const activations=[
      ["startup","onStartup",[]],
      ["command","onCommand:startup.command",[{key:"Alt+Shift+F7",command:"startup.command"}]],
      ["board","onDocumentKind:pcb",[]]
    ];
    for(const [name,event,keybindings] of activations){
      const command="startup."+name;
      const manifest={id:"test.startup-"+name,name:"Startup "+name,version:"1.0.0",apiVersion:1,main:"main.js",
        activationEvents:[event],permissions:["ui:command"],contributes:{commands:[{command,title:"Run "+name}],keybindings,
          // A group written for the Title Case menus still lands in the sentence-case submenu.
          ...(name==="board"?{menus:{tools:[{command,group:"Polygon Pours"}]}}:{})}};
      const files={"waffle-extension.json":JSON.stringify(manifest),
        "main.js":`exports.activate = api => {api.commands.register(${JSON.stringify(command)}, () => "ran");};`};
      const install=page.evaluate(files=>WaffleExtensions.install(files).then(record=>record.id),files);
      await page.locator("dialog.ext-consent[open]").getByRole("button",{name:"Install",exact:true}).click();
      assert.equal(await install,manifest.id);
    }
    await page.reload();
    await waitForFunction(page,()=>globalThis.WaffleStartPage?.isOpen()&&
      globalThis.WaffleExtensions?.list().some(row=>row.id==="test.startup-startup"&&!["inactive","activating"].includes(row.status)));
    assert.deepEqual(await page.evaluate(()=>WaffleExtensions.list().filter(row=>row.id.startsWith("test.startup-"))
      .map(row=>[row.id,row.status,...row.errors])),[
      ["test.startup-startup","active"],["test.startup-command","inactive"],["test.startup-board","inactive"]
    ]);
    assert.equal(await page.evaluate(()=>WaffleExtensions.execute("startup.startup")),"ran");

    // The board becomes active by loading the demo directly from Welcome.
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await waitForFunction(page,()=>WaffleNavHost.doc().kind==="pcb"&&!WaffleStartPage.isOpen()&&
      WaffleExtensions.list().some(row=>row.id==="test.startup-board"&&row.status==="active"));
    assert.equal(await page.evaluate(()=>WaffleExtensions.execute("startup.board")),"ran");
    assert.equal(await page.evaluate(()=>document.querySelector('.menubar [data-menu="tools"] [data-extension="test.startup-board"]')
      ?.closest(".submenu")?.querySelector(":scope > .submenu-trigger")?.textContent.trim()),"Polygon pours","a Title Case group finds its submenu");
    assert.equal(await page.evaluate(()=>WaffleExtensions.list().find(row=>row.id==="test.startup-command").status),"inactive");
    await page.locator("#canvas").focus();
    await page.keyboard.press("Alt+Shift+F7");
    await waitForFunction(page,()=>WaffleExtensions.list().some(row=>row.id==="test.startup-command"&&row.status==="active"));
    assert.equal(await page.evaluate(()=>WaffleExtensions.execute("startup.command")),"ran");
    assert.deepEqual(errors,[]);
  }finally{await page.close();}
}

async function firstUseDialogs(browser){
  await require("./library/browser-component-demand.js")(browser);
  await require("./editor/browser-active-bar.cjs")(browser);
  await require("./library/browser-library-drag.cjs")(browser);
  await require("./formats/browser-step-worker.cjs")(browser);
  const prefsPage=await browser.newPage(),errors=[];
  let releaseSettings;
  const settingsReady=new Promise(resolve=>{releaseSettings=resolve;});
  try{
    prefsPage.setDefaultTimeout(6000);
    prefsPage.on("pageerror",e=>errors.push(e.message));
    await prefsPage.addInitScript(()=>localStorage.setItem("atrium.prefs",JSON.stringify({format:"atrium-prefs",version:1,values:{"general.startPage":"never","general.efficiency":"always"}})));
    await prefsPage.route(/\/(camera|prefs-storage)\.js$/,async route=>{await settingsReady;await route.continue();});
    await prefsPage.goto(pathToFileURL(path.join(__dirname,"..","app","index.html")).href, {waitUntil:"domcontentloaded"});
    await waitForFunction(prefsPage,()=>!!globalThis.WafflePrefs&&!!globalThis.WaffleNavHost);
    const menu=prefsPage.locator('.work-menu[data-menu="file"]');
    const save=menu.locator('[data-action="save"]'), undo=prefsPage.locator('.work-menu[data-menu="edit"] [data-action="undo"]');
    await prefsPage.evaluate(()=>WaffleKeymap.setBindings("save",["Mod+Alt+9"]));
    assert.equal(await save.getAttribute("aria-description"),null,"changing a shortcut leaves closed File rows untouched");
    await menu.locator("summary").press("ArrowDown");
    const shortcut=key=>prefsPage.evaluate(key=>[WaffleKeymap.display(key),WaffleKeymap.display(key,true)],key);
    const saveLabel=()=>save.evaluate(button=>[button.dataset.hint,button.getAttribute("aria-description")]);
    assert.deepEqual(await saveLabel(),await shortcut("Mod+Alt+9"),"cold keyboard open presents the current binding");
    await prefsPage.evaluate(()=>WaffleKeymap.setBindings("save",["Mod+Shift+Y"]));
    assert.deepEqual(await saveLabel(),await shortcut("Mod+Shift+Y"),"the active menu's visual and spoken bindings change together");
    assert.equal(await undo.getAttribute("aria-description"),null,"Edit stays untouched while File is open");
    await menu.locator('[data-action="preferences"]').click();
    const prefs=prefsPage.getByRole("dialog",{name:"Preferences"}), search=prefs.getByRole("searchbox");
    assert.ok(await search.evaluate(input=>document.activeElement===input));
    const interval=prefs.getByRole("spinbutton",{name:"Autosave interval",exact:true});
    await interval.fill("9");releaseSettings();
    await waitFor(prefs.getByRole("button",{name:"Mouse and Camera"}));
    await waitFor(prefs.getByRole("button",{name:"Reset all settings…"}));
    assert.ok(await interval.evaluate(input=>document.activeElement===input&&input.value==="9"),"late pages preserve the unfinished edit and focus");
    assert.equal(await prefsPage.evaluate(()=>!!globalThis.WaffleThemePicker),false,"General leaves the Appearance gallery unloaded");
    await search.press("ArrowDown");await prefsPage.keyboard.press("ArrowDown");
    assert.ok(await prefs.getByRole("button",{name:"Appearance",exact:true}).evaluate(b=>b===document.activeElement&&b.getAttribute("aria-current")==="page"));
    await search.fill("unpacked");await prefs.getByRole("button",{name:"Extensions and tools",exact:true}).click();
    await waitFor(prefs.getByRole("switch",{name:"Developer mode: load unpacked extensions from a folder",exact:true}));
    assert.deepEqual(errors,[]);
  }finally{releaseSettings();await prefsPage.close();}
  for(const changeSheets of [false,true]){
    const context=await browser.newContext({viewport:{width:1400,height:960}});
    try{
      const page=await context.newPage(),errors=[];
      page.on("pageerror",e=>errors.push(e.message));
      page.setDefaultTimeout(6000);
      // Hold the real inner script until the outer disclosure fragment is in the live DOM.
      await page.addInitScript(()=>{
        const append=Element.prototype.append;
        Element.prototype.append=function(...nodes){
          const script=nodes[0];
          if(this===document.head && nodes.length===1 && script?.src?.endsWith("/sheet-inspector.js")){
            window.releaseSheetInspector=()=>{Element.prototype.append=append;append.call(this,script);};
            return;
          }
          return append.apply(this,nodes);
        };
      });
      await page.goto(pathToFileURL(path.join(__dirname,"..","app","index.html")).href);
      await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
      await waitFor(page.locator("#doc-name").filter({hasText:"Sensor board"}));
      assert.deepEqual(await page.evaluate(()=>[!!globalThis.WaffleEditorKeyDialogs,!!globalThis.WaffleDocumentInspector,!!globalThis.WaffleSchObjectForms]),[false,false,false]);
      if(!changeSheets){
        const boardGrid=()=>page.evaluate(()=>WaffleNavHost.doc().grid);
        const initialGrid=await boardGrid();
        await page.evaluate(()=>WaffleNavHost.executeKey("grid-custom"));
        const grid=page.getByRole("dialog",{name:"PCB snap grid",exact:true});
        await grid.getByLabel(/Custom grid spacing/).fill("0.4mm");await grid.getByRole("button",{name:"Apply"}).click();
        // Numeric submission may await its evaluator before the form commits and closes.
        await grid.waitFor({state:"hidden"});
        assert.equal(await boardGrid(),.4);
        await page.evaluate(()=>WaffleNavHost.act("undo"));
        assert.equal(await boardGrid(),initialGrid);
        await page.evaluate(()=>WaffleNavHost.act("redo"));
        assert.equal(await boardGrid(),.4);
        await page.evaluate(()=>WaffleNavHost.act("shortcuts"));
        const reference=page.getByRole("dialog",{name:"Shortcut reference",exact:true});
        await reference.getByRole("button",{name:"Close shortcut reference"}).click();
        await reference.waitFor({state:"hidden"});
        assert.equal(await page.evaluate(()=>!!globalThis.WafflePCBSelectionInspector),false);
        await page.getByRole("button",{name:"Snap options",exact:true}).click();
        const snaps=page.getByRole("dialog",{name:"Snap options",exact:true});
        const distance=snaps.getByLabel("Snap distance in pixels");
        await distance.fill("11");await distance.press("Tab");
        assert.equal(await page.evaluate(()=>WafflePCBEdit.snapPrefs.radius),11);
        await snaps.locator("input").first().press("Escape");
        const via=await page.evaluate(()=>{const h=WaffleNavHost,item=h.doc().items.find(i=>i.kind==="via");h.select([item.id]);return {id:item.id,net:item.net};});
        const net=page.locator('#inspector [aria-label="Net"]').first();
        await net.fill("TEST_VIA");await net.press("Tab");
        assert.equal(await page.evaluate(id=>WaffleNavHost.doc().items.find(i=>i.id===id).net,via.id),"TEST_VIA");
        // (Properties follows the undo once the field that was left has given its value.)
        await page.evaluate(()=>WaffleNavHost.act("undo"));await page.waitForFunction(net=>document.querySelector('#inspector [aria-label="Net"]').value===net,via.net);
        await page.evaluate(()=>WaffleNavHost.act("find-similar"));
        await page.getByRole("dialog",{name:"Find similar objects"}).getByRole("button",{name:"Cancel",exact:true}).click();
      }
      const sheet=page.locator("#documents button").filter({hasText:"Analog front end"});
      await sheet.click();
      const settings=page.locator("#inspector summary").filter({hasText:"Document settings"});
      if(!await settings.isVisible())await showPanel(page,"properties");
      await settings.click();
      await waitFor(page.locator('#inspector [aria-label="Name"]'));
      await waitForFunction(page,()=>typeof window.releaseSheetInspector==="function");
      const orientation=page.locator('#inspector [aria-label="Orientation"]');
      assert.equal(await orientation.count(),0);
      if(changeSheets){
        await page.locator("#documents button").filter({hasText:"Sensor board"}).click();
        assert.equal(await orientation.count(),0);
        await sheet.click();
        await waitFor(page.locator('#inspector [aria-label="Name"]'));
      }
      await page.evaluate(()=>window.releaseSheetInspector());
      await waitFor(orientation);
      const initial=await orientation.inputValue(),other=initial==="landscape"?"portrait":"landscape";
      await orientation.selectOption(other);
      assert.equal(await page.evaluate(()=>WaffleNavHost.doc().sheet.orientation),other);
      await page.evaluate(()=>{WaffleNavHost.act("undo");WaffleNavHost.flushChrome();});assert.equal(await orientation.inputValue(),initial);
      if(changeSheets){
        await page.evaluate(()=>WaffleNavHost.act("sch-sheet-symbol"));
        const symbol=page.getByRole("dialog",{name:"Place sheet symbol"});
        await waitFor(symbol.getByLabel("Child sheet"));await symbol.getByRole("button",{name:"Cancel"}).click();
        await page.evaluate(()=>WaffleNavHost.act("sch-text"));
        const form=page.getByRole("dialog",{name:"Place text"});await form.getByLabel("Text",{exact:true}).fill("Cold form text");
        await form.getByRole("button",{name:"Place"}).click();
        await page.locator("#canvas").click({position:{x:180,y:120}});
        assert.ok(await page.evaluate(()=>WaffleNavHost.doc().items.some(i=>i.text==="Cold form text")));
      }
      assert.deepEqual(errors,[]);
    }finally{await context.close();}
  }
  console.log("PASS cold Preferences focus and settings search, grid, shortcut, snap, via, matching-object and schematic placement dialogs, and nested sheet settings after a document switch");
}

async function accessibility(browser){
  const check = require("./editor/browser-accessibility.js");
  await check(browser, {screenshotDir:snapshot()});
  let scans = 0;
  const audit = async (page, state) => {await check.check(page, state); scans++;};
  await require("./pcb/browser-routing-polish.js")(browser, {audit});
  for (const theme of ["light", "dark"]) await require("./checks/browser-insights-polish.js")(browser, {theme, audit});
  assert.equal(scans, 10, "routing and Insights accessibility scans run in both themes");
  console.log("PASS accessibility: ten live routing and Design Insights axe scans");
}

async function demoProjectWorkflow(browser){
  const context=await browser.newContext({viewport:{width:1400,height:960},acceptDownloads:true});
  const page=await context.newPage(),errors=[];
  page.setDefaultTimeout(5000);
  page.on("pageerror",e=>errors.push(e.message));
  context.on("page",next=>next.on("pageerror",e=>errors.push(e.message)));
  await page.goto(pathToFileURL(path.join(__dirname,"..","app","index.html")).href);
  const action=async name=>{
    const selector='[data-action="'+name+'"]';
    if(!await page.locator(selector+":visible").count()){
      const menu=page.locator(".work-menu").filter({has:page.locator(selector+":not([hidden])")}).first();
      if(await menu.count())await menu.locator("summary").click();
    }
    await page.locator(selector+":visible").first().click();
  };
  const save=async()=>{
    const wait=page.waitForEvent("download");
    await action("save");const file=await wait;
    assert.match(file.suggestedFilename(),/\.zip$/);
    await waitFor(page.locator("#status").filter({hasText:"Saved "+file.suggestedFilename()+"."}));
    assert.equal(await file.failure(),null);
    const {manifest,files}=await readProjectZIP(await fs.readFile(await file.path()));
    return projectFromRecords(manifest,name=>files.get(name),{nativeAssets:true});
  };
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await waitFor(page.locator("#doc-name").filter({hasText:"Sensor board"}));
  // The final picture can use more than one canvas when the GPU draws the board.
  // Sample a browser screenshot so both supported rendering paths count.
  await retryWait(async()=>{
    const deadline=performance.now()+5000;
    do {
      const png=await page.locator("#canvas").screenshot();
      const painted=await page.evaluate(async encoded=>{
        const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
        const img=await createImageBitmap(new Blob([bytes],{type:"image/png"}));
        const c=document.createElement("canvas");c.width=96;c.height=64;
        const ctx=c.getContext("2d");
        ctx.drawImage(img,0,0,c.width,c.height);img.close();
        const colours=new Set(new Uint32Array(ctx.getImageData(0,0,c.width,c.height).data.buffer));
        return colours.size>10;
      },png.toString("base64"));
      if(painted)return;
    } while(performance.now()<deadline);
    throw new (playwright().errors.TimeoutError)("Timed out waiting for copper, silkscreen and substrate on the visible board canvas");
  });
  if(snapshot())await page.screenshot({path:snapshot("demo.png")});
  const initial=await page.evaluate(async()=>{
    const D=globalThis.WaffleDiagnostics;
    const off=D.performanceSnapshot(), enabledWhileOff=D.performance!==null;
    const loadedWhileOff=!!globalThis.WafflePerformanceDiagnostics;
    await WaffleLazy.need("WafflePerformanceDiagnostics");
    globalThis.demoPerformanceLease=D.startPerformance();
    return {off,enabledWhileOff,loadedWhileOff,active:D.performanceSnapshot()};
  });
  assert.deepEqual(initial.off,{version:1,recording:false,rows:[]},"the ordinary Demo opens and paints without recording");
  assert.equal(initial.enabledWhileOff,false);
  assert.equal(initial.loadedWhileOff,false,"the recorder stays unloaded during ordinary Demo startup");
  assert.deepEqual(initial.active,{version:1,recording:true,rows:[]});
  assert.deepEqual(await page.evaluate(()=>[!!globalThis.WafflePCBTextInspector,!!globalThis.WafflePCBSelectionInspector,
    !!globalThis.WaffleSchObjectInspector,!!globalThis.WaffleSheetInspector]),[false,false,false,false]);
  const pcbText=await page.evaluate(async()=>{
    const host=WaffleNavHost,[first,second]=host.doc().items.filter(i=>i.kind==="label");
    host.select([first.id]);host.flushChrome(); // Properties is drawn when the task ends, or on request
    const stale=document.querySelector("#inspector .pcbtext-inspector");
    const requested=["WafflePCBTextInspector","WafflePCBSelectionInspector"].every(n=>WaffleLazy.pending(n));
    const clipboard=new DataTransfer();
    document.querySelector("#canvas").dispatchEvent(new ClipboardEvent("copy",{bubbles:true,cancelable:true,clipboardData:clipboard}));
    const copied=JSON.parse(clipboard.getData(WaffleSelectionClipboard.mime)).items[0];
    host.select([second.id]);host.flushChrome(); // the reselection replaces Properties (in its frame, or now)
    await WaffleLazy.need("WafflePCBTextInspector");
    return {id:second.id,text:second.text,requested,staleEmpty:!stale.children.length,copiedFirst:copied.id===first.id};
  });
  assert.ok(pcbText.requested && pcbText.staleEmpty,"first PCB text selection requests controls and a superseded selection gets none");
  assert.ok(pcbText.copiedFirst,"the very first selection can be copied while its Properties controls load");
  const silk=page.locator('#inspector .pcbtext-inspector [aria-label="Text"]');
  assert.equal(await silk.inputValue(),pcbText.text);
  await silk.fill("Assembly\nA");await silk.press("Tab");
  assert.equal(await page.evaluate(id=>WaffleNavHost.doc().items.find(i=>i.id===id).text,pcbText.id),"Assembly\nA");
  // (Properties follows an undo or redo in its frame.)
  await action("undo");await page.evaluate(()=>WaffleNavHost.flushChrome());assert.equal(await silk.inputValue(),pcbText.text);
  const tracks=await page.evaluate(async()=>{
    const host=WaffleNavHost,ids=host.doc().items.filter(i=>i.kind==="track").slice(0,2).map(i=>i.id);
    await WaffleLazy.need("WaffleRules");
    host.select(ids);
    return ids;
  });
  const width=page.locator('#inspector [aria-label="Width"]');
  await width.fill("0.001mm");await width.press("Tab");
  await page.getByRole("dialog",{name:"Design rule check"}).getByRole("button",{name:"Cancel"}).click();
  const lock=page.locator('#inspector [aria-label="Locked"]');
  await lock.check();
  assert.ok(await page.evaluate(ids=>ids.every(id=>WaffleNavHost.doc().items.find(i=>i.id===id).locked),tracks));
  await action("undo");await page.evaluate(()=>WaffleNavHost.flushChrome());assert.equal(await lock.isChecked(),false);
  await page.evaluate(()=>WaffleNavHost.select([]));
  const priorDrc=await page.evaluate(()=>WaffleDiagnostics.performanceSnapshot().rows.find(
    row=>row.component==="drc" && row.operation==="publish")?.counts.completed ?? 0);
  await action("drc");
  const messages=page.getByRole("region",{name:"Messages",exact:true});
  await waitForFunction(page,prior=>{
    const row=WaffleDiagnostics.performanceSnapshot().rows.find(row=>row.component==="drc" && row.operation==="publish");
    return row?.counts.completed>prior && globalThis.WaffleMessages?.messages().some(m=>m.group==="DRC" && m.source==="Rule summary");
  },priorDrc);
  const messagesTab=page.getByRole("tab",{name:"Messages",exact:true});
  const dock=page.locator("#properties .dock-group").filter({has:messagesTab});
  await waitFor(dock);
  await waitFor(messages);
  assert.equal(await messagesTab.getAttribute("aria-selected"),"true","DRC activates the right-dock Messages tab");
  assert.equal(await messagesTab.getAttribute("aria-controls"),await messages.getAttribute("id"),"the selected Messages tab controls the result region");
  await waitForFunction(page,()=>document.activeElement?.matches(".msg-panel .msg-grid"));
  const closeName={name:"Close Messages",exact:true};
  const closeMessages=dock.getByRole("button",closeName);
  assert.equal(await page.getByRole("button",closeName).count(),1,"a docked Messages panel exposes one Close control");
  assert.equal(await closeMessages.getAttribute("data-dock-close"),"messages","the selected tab owns the visible Close control");
  await closeTab(page,"messages");
  await waitFor(messages,{state:"hidden"});
  await waitFor(messagesTab,{state:"hidden"});
  await waitForFunction(page,()=>!WaffleMessages.isOpen() &&
    document.querySelector('#properties [data-dock-tab="properties"][aria-selected="true"]'));
  await waitForFunction(page,onDrawing);
  await page.locator("#project-name").click({button:"right"});
  await waitFor(page.getByRole("menuitem",{name:"Add existing document to project…",exact:true}));
  assert.equal(await page.locator(".nav-menu-portal > .nav-menu [aria-haspopup=menu]",{hasText:"Add new to project"}).count(),1);
  await page.keyboard.press("Escape");
  const sheet=page.locator("#documents button").filter({hasText:"Analog front end"});
  await sheet.click({button:"right"});
  await waitFor(page.getByRole("menuitem",{name:/Rename/}));
  assert.equal(await page.getByRole("menuitem",{name:/^Validate project/}).getAttribute("data-menu-action"),"compile");
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.evaluate(()=>[!!globalThis.WaffleNetsTable,!!globalThis.WafflePartInspector]),[false,false]);
  for(const panel of ["nets","library"]){
    await windowPanel(page,panel);
    await waitFor(page.locator('#properties .dock-tabs [aria-selected="true"]').filter({hasText:new RegExp(panel,"i")}));
    if(panel==="nets")await waitForFunction(page,()=>WaffleNetsPanel.rows().some(r=>r.name==="VIN"));
  }
  await sheet.click();
  await showPanel(page,"properties");
  const settings=page.locator('#inspector summary').filter({hasText:"Document settings"});
  assert.equal(await page.evaluate(()=>!!globalThis.WaffleSheetInspector),false);
  await settings.click();
  const orientation=page.locator('#inspector [aria-label="Orientation"]');
  const originalOrientation=await orientation.inputValue(),other=originalOrientation==="portrait"?"landscape":"portrait";
  await orientation.selectOption(other);
  assert.equal(await page.evaluate(()=>WaffleNavHost.doc().sheet.orientation),other);
  // (Properties follows the undo in its frame.)
  await action("undo");await page.evaluate(()=>WaffleNavHost.flushChrome());assert.equal(await orientation.inputValue(),originalOrientation);
  assert.ok(await page.evaluate(async()=>{
    const host=WaffleNavHost,first=host.doc().items.find(i=>i.kind==="part" && i.id!=="s-R1");
    host.select([first.id]);host.flushChrome(); // Properties is drawn when the task ends, or on request
    const requested=WaffleLazy.pending("WaffleSchObjectInspector");
    WaffleNavHost.select(["s-R1"]);host.flushChrome();
    const input=document.querySelector('#inspector [aria-label="Comment"]');
    input.focus();
    await WaffleLazy.need(["WafflePartInspector","WaffleSchObjectInspector"]);
    return requested && document.activeElement===input && !!document.querySelector('#inspector [aria-label="Show designator"]') &&
      document.querySelectorAll("#inspector .sch-params").length===1;
  }),"first-use fields preserve input focus and attach only to the current schematic part");
  await showPanel(page,"components");
  await page.locator('#parts [data-part="s-R1"]').click();
  await showPanel(page,"properties");
  const value=page.getByRole("textbox",{name:"Comment",exact:true});
  const readComment=()=>page.evaluate(()=>WaffleNavHost.doc().items.find(i=>i.id==="s-R1")?.value);
  const orig=await value.inputValue(), updatedComment="47 kΩ";
  await value.fill(updatedComment);await value.press("Tab");
  await waitForFunction(page,expected=>WaffleNavHost.doc().items.find(i=>i.id==="s-R1")?.value===expected,updatedComment);
  await action("undo");await page.evaluate(()=>WaffleNavHost.flushChrome());assert.equal(await value.inputValue(),orig);assert.equal(await readComment(),orig);
  await action("redo");await page.evaluate(()=>WaffleNavHost.flushChrome());assert.equal(await value.inputValue(),updatedComment);assert.equal(await readComment(),updatedComment);
  await action("eco");
  await page.getByRole("button",{name:/^Execute \d+ changes?$/}).click();
  const confirm=page.getByRole("button",{name:"Execute anyway",exact:true});
  if(await confirm.isVisible())await confirm.click();
  await waitForFunction(page,()=>globalThis.WaffleNavHost.doc().kind==="pcb");
  await showPanel(page,"components");
  const boardRef=await page.evaluate(()=>WaffleNavHost.doc().items.find(i=>i.kind==="part"&&i.ref==="R1").id);
  await page.locator('#parts [data-part="'+boardRef+'"]').click();
  await showPanel(page,"properties");
  assert.equal(await value.inputValue(),updatedComment);
  const before=await save();const board=p=>p.documents.find(d=>d.kind==="pcb");
  const catalogue=page.getByRole("dialog",{name:"Component library",exact:true}),librarySearch=catalogue.getByRole("searchbox",{name:"Search component library"});
  await action("library-catalogue");
  await librarySearch.fill("test point");
  // The library search field: Escape clears the query first, then closes the dialog.
  await librarySearch.press("Escape");
  assert.equal(await librarySearch.inputValue(),"","Escape clears the library search first");
  assert.ok(await catalogue.isVisible(),"the dialog stays open while the search had text");
  await librarySearch.press("Escape");
  await waitFor(catalogue,{state:"hidden"});
  // A press selects a row; a double-click (or Enter, or Place) places it.
  await action("library-catalogue");await librarySearch.fill("test point");
  await catalogue.locator(".library-row").filter({hasText:/Test point/i}).first().dblclick();
  const canvas=page.locator("#canvas");await canvas.click({position:{x:60,y:100}});
  const [start,end]=await page.evaluate(()=>{
    const h=WaffleNavHost, part=h.doc().items.find(i=>i.kind==="part"&&i.ref==="J1");
    const pad=Waffle.pins(part,h.defs().get(part.def),"pcb").find(p=>part.pinNets[p.number]);
    const to=[pad.at[0]+3,pad.at[1]],view=h.view();
    view.restoreCamera({...view.camera(),cx:pad.at[0]+1.5,cy:pad.at[1],scale:40});h.redraw();
    return [pad.at,to].map(p=>{const [x,y]=view.worldToScreen(p);return {x,y};});
  });
  await action("route");
  await canvas.click({position:start});
  await waitForFunction(page,()=>!!WaffleNavHost.liveRoute());
  await canvas.click({position:end});await canvas.press("Escape");
  const after=await save(), count=(p,kind)=>board(p).items.filter(i=>i.kind===kind).length;
  assert.equal(count(after,"part"),count(before,"part")+1,"placed Test point");
  assert.ok(count(after,"track")>count(before,"track"),"committed copper from J1");
  const capture=await page.evaluate(()=>{
    const D=globalThis.WaffleDiagnostics, running=D.performanceSnapshot();
    const stopped=globalThis.demoPerformanceLease.stop();
    delete globalThis.demoPerformanceLease;
    return {running,stopped,retained:D.performanceSnapshot()};
  });
  assert.equal(capture.running.recording,true);
  assert.equal(capture.stopped,true);
  assert.deepEqual(capture.retained,{...capture.running,recording:false});
  for(const [component,operation,outcome] of [
    ["pcb","draw","visible"],["schematic","draw","visible"],["drc","publish","completed"],
    ["library","search","completed"],["routing","compute","completed"],["save","save","completed"]
  ]){
    const row=capture.running.rows.find(row=>row.component===component && row.operation===operation);
    assert.ok(row?.counts[outcome]>0,component+"/"+operation+" records "+outcome+" real work");
    assert.ok(Number.isFinite(row.runP95) && row.runP95>=0,component+"/"+operation+" has a run duration");
    assert.ok(Number.isFinite(row.endToEndP95) && row.endToEndP95>=0,component+"/"+operation+" has an end-to-end duration");
    if(component==="save"){
      assert.ok(row.counts.completed>=2 && row.counts.queued>0,"both downloads complete, including a queued folder save");
      assert.equal(row.counts.durable,0,"browser ZIP downloads do not report native durable writes");
    }
  }
  await action("library-catalogue");
  await librarySearch.fill("resistor");
  await waitFor(catalogue.locator(".library-row").filter({hasText:/resistor/i}).first());
  await librarySearch.press("Escape");
  await librarySearch.press("Escape");
  const afterStop=await page.evaluate(async()=>{
    const D=globalThis.WaffleDiagnostics, R=await WaffleLazy.need("WaffleRecover");
    return {snapshot:D.performanceSnapshot(), disabled:D.performance===null,
      shareable:D.performanceSnapshot({shareable:true}), report:JSON.parse(await R.report()).performance.activity};
  });
  assert.equal(afterStop.disabled,true);
  assert.deepEqual(afterStop.snapshot,capture.retained,"a real catalogue search after Stop leaves the capture unchanged");
  assert.deepEqual(afterStop.report,afterStop.shareable,"Crash Diagnostics reads the shared, bucketed capture");
  const performancePath=option("--performance-snapshot");
  if(performancePath)await fs.writeFile(performancePath,JSON.stringify(capture.retained,null,2)+"\n");
  const sibling="Second project.kicad_pcb";
  const buffer=await fs.readFile(path.join(__dirname,"fixtures/import/demo.kicad_pcb"));
  await page.locator("#file-input").setInputFiles({name:sibling,mimeType:"application/octet-stream",buffer});
  const popup=page.waitForEvent("popup");
  await page.getByRole("button",{name:"Open in new window"}).click();
  const second=await popup;
  await waitForFunction(second,name=>globalThis.WaffleNavHost?.project().name==="Second project" &&
    WaffleNavHost.importSession()?.sourceLabel===name,sibling,{timeout:10000}).catch(async error=>{
    const details=await Promise.all([page,second].map(p=>p.evaluate(()=>({
      project:globalThis.WaffleNavHost?.project().name,status:document.querySelector("#status")?.textContent,
      dialog:document.querySelector("dialog[open]")?.textContent?.slice(0,150),explicitOpen:!!window.__waffleOpeningProject
    }))));
    throw Error(error.message+" "+JSON.stringify({windows:details,errors}));
  });
  assert.equal(await second.locator("dialog.sp-dialog[open]").count(),0);
  assert.equal(await page.evaluate(()=>WaffleNavHost.project().name),after.name);
  await second.close();
  assert.deepEqual(errors,[]);
  console.log("PASS browser canvas pixels, schematic edits, undo/redo, DRC, ECO, cross-probe, placement, routing, downloads, shared performance capture, explorer menus, panels, Escape, and separate project windows");
}

function resolvedGeometry(browser){return require("./e2e/a1-resolved-geometry.cjs").checkResolvedGeometry(browser);}
// One step for each window size: all of them in one would run out of time.
const titlebar=(name,size,platform)=>Object.defineProperty(browser=>{
  const check=require("./editor/browser-titlebar-safe-area.cjs");
  return check(browser,{platform,viewports:[check.WINDOWS[size]]});
},"name",{value:"titlebar"+name});

// A step is a module that takes the browser, [module, browser => its arguments], or a function in this file.
// Its name is the name of the module's file or of the function. Write each path in full: ci-suites.py reads them.
// The groups of browser-typed-text.js that one step takes (all of them would run out of time).
const typedText=(name,...groups)=>Object.defineProperty(()=>require("./editor/browser-typed-text.js").alone(...groups),"name",{value:"typedText"+name});
// The walk of browser-dialog-refresh.cjs, on a board and on a sheet.
const dialogRefresh=(name,kind)=>Object.defineProperty(browser=>require("./editor/browser-dialog-refresh.cjs")(browser,kind),"name",{value:"dialogRefresh"+name});
// The checks of browser-live-tools.cjs in two halves.
const liveTools=(name,part)=>Object.defineProperty(browser=>require("./pcb/browser-live-tools.cjs")(browser,part,2),"name",{value:"liveTools"+name});
const groups={
  projects:[
    extensionPackages,
    "./editor/browser-startup-demand.js",
    firstUseDialogs,
    "./ui/browser-ui-tooltips.js",
    "./history/browser-review-composer.js",
    "./project/browser-collab-review-dialogs.js",
    "./notebook/browser-notebook-integration.js",
    "./formats/browser-print-unify.js",
    "./formats/browser-outputs-dialogs.js",
    "./motion/diff-blink-browser.cjs",
    "./analysis/browser-calculators.js",
    "./formats/browser-import-demand.js",
    "./formats/browser-import-report-only.js",
    "./formats/browser-damaged-json.cjs",
    "./automation/browser-agent-draft.cjs",
    "./pcb/browser-pour-open-connectivity.js",
    "./pcb/browser-near-rule-open.js",
    "./formats/browser-translator-surfaces.js",
    "./formats/browser-kicad-models.cjs",
    "./pcb/browser-placement-identity.js",
    "./formats/browser-translator-exchange.js",
    "./formats/browser-translator-rule-views.js",
    "./editor/browser-menu-downloads.js",
    "./project/browser-project-archive.js",
    "./editor/browser-doc-tabs-saved.js",
    demoProjectWorkflow,
  ],
  "editor-interaction":[
    "./editor/browser-touch-navigation.js",
    "./editor/browser-touch-precision.js",
    "./editor/browser-touch-gestures.js",
    "./editor/browser-touch-scheme.js",
    ["./checks/browser-problem-hover.js",browser=>[browser,{screenshotDir:snapshot()}]],
    "./checks/browser-overlay-press.js",
    "./editor/browser-canvas-hover.js",
    "./editor/browser-cursor-ownership.js",
    "./editor/browser-mirror-window-tools.js",
    "./checks/browser-annular-problems.js",
    "./checks/browser-drc-messages.js",
    "./checks/browser-drc-unrouted.js",
    "./checks/browser-insights-refill.js",
    "./checks/browser-show-in-messages.js",
    "./canvas/browser-schematic-net-navigation.js",
    "./canvas/browser-minimap-clusters.js",
    "./editor/browser-schematic-worker.cjs",
    "./editor/browser-sheet-net-colours.cjs",
    ["./canvas/browser-view3d-open.js",browser=>[browser,["navigation","open","folder","shade"]]],
    "./editor/browser-editing-input.js",
    "./schematic/browser-sch-terminal-drag.js",
    "./schematic/browser-sch-transform.js",
    "./schematic/browser-sch-one-change.js",
    "./schematic/browser-scripted-poses.js",
    "./checks/browser-rule-check-selection.js",
    "./analysis/browser-spice-plot.js",
    "./checks/browser-rules-query-ui.cjs",
    "./notebook/browser-annotate-quick.cjs",
    "./canvas/browser-dense-edit-refresh.js",
    "./editor/browser-properties-keep.js",
    "./editor/browser-views-frame.js",
  ],
  "editor-windows":[
    "./editor/browser-command-targets.cjs",
    "./project/browser-detached-commands.cjs",
    dialogRefresh("Sheet","schematic"),
  ],
  "dialog-refresh":[dialogRefresh("Board","pcb")],
  "live-commands":["./editor/browser-live-commands.cjs"],
  "editor-commands":[
    "./editor/browser-state-follows.cjs",
    "./editor/browser-settings-follow.cjs",
    "./editor/browser-catalogue-commands.cjs",
    "./editor/browser-silent-press.cjs",
    "./editor/browser-command-edits.cjs",
    "./editor/browser-panel-edits.cjs",
  ],
  "editor-board":[
    "./pcb/browser-route-no-op.cjs",
    "./pcb/browser-cold-drag-reroute.js",
    "./pcb/browser-track-slide.js",
    "./pcb/browser-bus-reroute.cjs",
    "./pcb/browser-route-corridor.js",
    "./pcb/browser-polygon-actions.cjs",
    "./pcb/browser-board-cutouts.cjs",
    "./pcb/browser-pour-cutout.cjs",
    "./pcb/browser-waffle-icon.cjs",
    "./pcb/browser-board-transform.cjs",
    "./pcb/browser-view3d-editing.cjs",
    "./pcb/browser-keepout-restrictions.cjs",
    "./pcb/browser-property-edits.cjs",
    "./pcb/browser-stackup-field-solver.cjs",
    "./pcb/browser-pcb-tool-dialogs.cjs",
  ],
  "live-tools":[
    liveTools("One",1),
    liveTools("Two",2),
  ],
  "editor-gpu":[
    ["./canvas/browser-zoom-geometry.js",()=>[["surfaces","settle"]]],
    ["./canvas/browser-gpu-pour-lod.cjs",()=>[]],
  ],
  "editor-interface":[
    "./schematic/browser-sch-fields.js",
    "./schematic/browser-part-links.js",
    "./schematic/browser-channels.js",
    "./notebook/browser-infinite-frames.js",
    "./notebook/browser-calculation-bindings.js",
    "./pcb/browser-pcb-text.js",
    "./project/browser-welcome-open.js",
    "./library/browser-library-families.js",
    "./library/browser-library-preview.js",
    "./library/browser-symbol-wizard.js",
    "./library/browser-library-editors.js",
    "./project/browser-close-editors.js",
    "./library/browser-library-dialogs.js",
    "./library/browser-library-demand.js",
    "./library/browser-library-choice.js",
    "./library/browser-library-harvest.js",
    "./library/browser-group-library.js",
    "./library/browser-component-match.js",
    "./library/browser-generic-unused.js",
    "./editor/browser-ux-consistency.js",
    "./ui/browser-ui-kit.js",
    "./ui/browser-ui-gallery.cjs",
    "./editor/browser-preferences-layout.js",
    "./adaptive/browser-adaptive.js",
    "./editor/browser-prefs-held.js",
    "./editor/browser-prefs-search.js",
    "./editor/browser-editor-chrome.js",
    "./editor/browser-chrome-pixels.js",
    "./editor/browser-menu-toggle.js",
    "./editor/browser-messages-fonts.js",
    "./editor/browser-messages-filter.js",
    "./editor/browser-inline-stack.js",
    "./editor/browser-panel-chrome.js",
    "./ui/browser-owner-layers.cjs",
    "./ui/browser-pointer-drag.js",
    "./ui/browser-composition.js",
    "./editor/browser-scripting-console.cjs",
  ],
  audits:[
    accessibility,
    "./editor/browser-focus-rings.js",
    "./editor/browser-no-quirks.js",
    "./editor/browser-inspector-layout.js",
    "./checks/browser-class-filter.js",
    "./formats/browser-bom-ui.js",
    "./analysis/browser-analysis-dialogs.cjs",
    "./formats/browser-gerber-tools.js",
    "./editor/browser-interface-field-alignment.js",
    "./editor/browser-workbench-tree.js",
    "./editor/browser-panels-menu.js",
    "./editor/browser-tab-overflow.js",
    ["./canvas/browser-frame-monitor.js",browser=>[browser,snapshot("frame-monitor.png")]],
    "./project/browser-project-connections.js",
    "./editor/browser-shortcut-labels.js",
    "./editor/browser-keymap-cold.js",
    "./editor/browser-status-bar.js",
    "./canvas/browser-object-snap.js",
    "./editor/browser-palette-engine.js",
    "./checks/browser-query-filter.js",
    "./editor/browser-update-demand.js",
    "./editor/browser-workbench-dialogs.js",
    "./editor/browser-palette-lifecycle.js",
    "./project/browser-crash-safety.js",
    "./editor/browser-soak.js",
    "./project/browser-home-projects.js",
    keyboardProfiles,
  ],
  history:[
    "./history/browser-project-history.js",
    "./history/browser-visual-history.js",
    "./history/browser-history-refs.js",
    "./history/browser-butter-history.cjs",
    "./history/browser-compare-release.js",
    "./history/browser-history-dialogs.cjs",
  ],
  // First-party edits recorded from what they declare, under strict journal verification, with undo and redo.
  "declared-edits":[
    "./history/browser-declared-edits-board.cjs",
    "./history/browser-declared-edits-board2.cjs",
    "./history/browser-declared-edits-rules.cjs",
    "./history/browser-declared-edits-rules2.cjs",
    "./history/browser-declared-edits-schematic.cjs",
    "./history/browser-declared-edits-library.cjs",
    "./history/browser-declared-edits-library2.cjs",
    "./history/browser-declared-edits-shell.cjs",
    "./history/browser-declared-edits-shell2.cjs",
  ],
  "object-locks":["./editor/browser-object-locks.cjs"],
  "lock-scope":["./editor/browser-lock-scope.cjs"],
  "resolved-geometry":[resolvedGeometry],
  saveback:[["./formats/browser-saveback-journey.js",browser=>[browser,{screenshotDir:snapshot()}]]],
  titlebar:[
    titlebar("Roomy","roomy"),
    titlebar("Smallest","smallest"),
    titlebar("Touch","touch"),
    titlebar("Windows","smallest","windows"),
    "./editor/browser-windows-caption.cjs",
    "./editor/browser-appbar-contrast.js",
    "./editor/browser-search-keys.js",
    "./project/browser-split-controls.js",
  ],
  "late-openers":["./editor/browser-late-openers.js"],
  typing:[
    typedText("Properties","pcb properties","schematic properties","drawing properties"),
    typedText("Panels","panels","preferences"),
    typedText("Extensions","extension panels"),
    typedText("Fixtures","fixtures"),
  ],
  "typing-dialogs":[
    typedText("BoardDialogs","pcb dialogs","panel dialogs"),
    typedText("SheetDialogs","schematic dialogs","drawing dialogs"),
    typedText("Numbers","numbers","units"),
    typedText("Forms","forms"),
  ],
};

const stepName=step=>typeof step==="function"?step.name:path.parse([].concat(step)[0]).name;

async function runStep(step){
  let ended=false;
  // A wait that a failed step left pending rejects when its page closes. It must not end Node before the
  // step's own error is printed.
  process.on("unhandledRejection",e=>{console.error("Unhandled rejection:",e);process.exitCode=1;});
  // A wait that never ends leaves Node with nothing to do. That is not a pass.
  process.once("beforeExit",()=>{if(!ended){console.error("The step stopped before its end.");process.exitCode=1;}});
  // Out of time: Playwright closes the browser, so the waiting call reports where it stood. Then exit.
  process.once("SIGTERM",()=>setTimeout(()=>process.exit(1),10000).unref());
  // The runner was stopped, however that happened: end the same way. The channel alone must not keep Node running.
  process.once("disconnect",()=>process.kill(process.pid,"SIGTERM"));
  process.channel?.unref();
  const executable=option("--executable")&&path.resolve(option("--executable"));
  if(executable)process.env.CHROME=executable; // for a step that starts a Chromium of its own
  const browser=await retryWait(()=>playwright().chromium.launch({
    headless:true, timeout:process.env.CI?30000:8000, ...(executable?{executablePath:executable}:{channel:"chrome"})
  }));
  try{
    const [run,args=browser=>[browser]]=[].concat(step);
    await (typeof run==="function"?run:require(run))(...args(browser));
  }finally{await browser.close();}
  ended=true;
}

async function runSteps(steps,passOn){
  const failed=[];
  for(const step of steps){
    const name=stepName(step),start=performance.now();
    // The channel carries no messages. It closes when this process ends, which tells the step to end too.
    const child=spawn(process.execPath,[...process.execArgv,__filename,"--step",name,...passOn],
      {stdio:["inherit","inherit","inherit","ipc"],timeout:STEP_LIMIT*1000});
    // A step stuck in a loop of its own never acts on the SIGTERM.
    const hard=setTimeout(()=>child.kill("SIGKILL"),(STEP_LIMIT+30)*1000);
    const [status,signal,error]=await once(child,"exit").catch(error=>[null,null,error]);
    clearTimeout(hard);
    const ok=status===0&&!child.killed,seconds=((performance.now()-start)/1000).toFixed(1);
    // Playwright handles SIGTERM, so only child.killed tells that the time ran out.
    const why=child.killed?`, ran out of time (limit ${STEP_LIMIT} s)`:error?", "+error.message:signal?", "+signal:"";
    if(!ok)failed.push(name);
    console.log(`${ok?"ok  ":"FAIL"}  ${name}: ${seconds} s${why}`);
  }
  if(!failed.length)return;
  console.error(`FAIL ${failed.length} of ${steps.length} steps: ${failed.join(", ")}`);
  process.exitCode=1;
}

async function main(){
  const all=Object.values(groups).flat();
  assert.equal(new Set(all.map(stepName)).size,all.length,"Two steps have the same name.");
  const given=(...names)=>names.flatMap(name=>option(name)?[name,option(name)]:[]);
  const passOn=given("--executable","--snapshot","--performance-snapshot");
  const known=["--list-steps",...given("--step","--group"),...passOn];
  const unknown=process.argv.slice(2).filter(word=>!known.includes(word));
  assert.ok(!unknown.length,"Unknown argument: "+unknown.join(" ")+". Use --step NAME for one step.");
  if(process.argv.includes("--list-steps")){
    for(const [group,steps] of Object.entries(groups))for(const step of steps)console.log(group,stepName(step));
    return;
  }
  const name=option("--step"),group=option("--group");
  assert.ok(!name||!group,"Use --step or --group, not both.");
  if(name){
    const step=all.find(step=>stepName(step)===name);
    assert.ok(step,"Unknown step: "+name+". --list-steps prints them.");
    return runStep(step);
  }
  assert.ok(!group||Object.hasOwn(groups,group),"Unknown group: "+group+". --list-steps prints them.");
  return runSteps(group?groups[group]:all,passOn);
}
// Exit at once: a failed step may leave a server or a timer behind.
main().catch(e=>{console.error(e.stack||e.message);process.exit(1);});
