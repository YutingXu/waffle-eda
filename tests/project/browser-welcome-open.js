"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),{pathToFileURL}=require("node:url");

// Welcome stays up while New, Open and Import wait on their prompt or file chooser, and a
// cancelled chooser leaves it as it was. Opening a multi-document project shows a determinate
// accent bar in the status bar that is gone once the project is open.
module.exports=async function welcomeOpen(browser){
  const page=await browser.newPage({viewport:{width:1280,height:800}});
  const errors=[];page.on("pageerror",e=>errors.push(e.message));
  const welcome=()=>page.evaluate(()=>!!document.querySelector("dialog.sp-dialog[open]"));
  const action=name=>page.locator(`dialog.sp-dialog[open] [data-start-action="${name}"]`);
  // Surface motion holds a dialog's close event until its exit animation ends, and the Start Page
  // and Help walkthrough tear down in their close handlers. Checks that depend on a close wait for
  // that event; checks that expect no close wait for every dialog's motion to finish.
  const armClose=dialog=>dialog.evaluate(d=>{globalThis.__dialogClosed=false;d.addEventListener("close",()=>{globalThis.__dialogClosed=true;},{once:true});});
  const closed=()=>page.waitForFunction(()=>globalThis.__dialogClosed===true,null,{timeout:3000});
  const dialogsSettled=()=>page.evaluate(async()=>{
    await Promise.all([...document.querySelectorAll("dialog")].flatMap(d=>d.getAnimations()).map(a=>a.finished.catch(()=>{})));
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  });
  try{
    await page.goto(pathToFileURL(path.join(__dirname,"../../app/index.html")).href);
    await action("import").waitFor();
    const status=await page.evaluate(()=>document.getElementById("status").textContent);
    for(const name of ["open","import"]){
      const choosing=page.waitForEvent("filechooser");
      await action(name).click();
      const chooser=await choosing;
      assert.equal(await welcome(),true,`${name}: Welcome stays up while the chooser is open`);
      await chooser.setFiles([]);
      assert.equal(await welcome(),true,`${name}: a cancelled chooser keeps Welcome`);
      assert.equal(await page.evaluate(()=>document.getElementById("status").textContent),status);
      assert.equal(await page.locator(".status-progress").count(),0);
    }
    await action("new").click();
    const prompt=page.locator('dialog[open] input[aria-label="New project"]');
    await prompt.waitFor();
    assert.equal(await welcome(),true,"New Project keeps Welcome behind its prompt");
    await page.keyboard.press("Escape");
    await prompt.waitFor({state:"detached"});
    assert.equal(await welcome(),true,"a cancelled New Project prompt keeps Welcome");

    await page.evaluate(()=>{globalThis.__progress=[];
      const probe=document.createElement("i");probe.style.color="var(--accent)";document.body.append(probe);
      const accent=getComputedStyle(probe).color;probe.remove();
      new MutationObserver(()=>{
      const n=document.querySelector(".status-progress");if(!n)return;
      const bar=n.getBoundingClientRect(),fill=getComputedStyle(n,"::before"),foot=document.querySelector("footer.statusbar").getBoundingClientRect();
      __progress.push({label:n.getAttribute("aria-label"),now:n.getAttribute("aria-valuenow"),max:n.getAttribute("aria-valuemax"),
        indeterminate:n.hasAttribute("data-indeterminate"),fill:Math.round(parseFloat(fill.width)*100)/100,width:bar.width,height:bar.height,top:bar.top,foot:foot.height,
        status:document.getElementById("status").textContent,color:fill.backgroundColor,
        accent,
        events:getComputedStyle(n).pointerEvents});
    }).observe(document.body,{subtree:true,childList:true,attributes:true,characterData:true});});
    const directory=path.join(__dirname,"../fixtures/altium/pidp11-io-expander");
    const fixtureNames=["PCB-PiDP11IOExpander.PrjPcb","PiDP11IOExpander.SchDoc","PiDP11IOExpander.PcbDoc"];
    const choosing=page.waitForEvent("filechooser");
    await action("import").click();
    const chooser=await choosing;
    await chooser.setFiles(fixtureNames.map(n=>path.join(directory,n)));
    await page.waitForFunction(()=>globalThis.WaffleNavHost?.project().name==="PCB-PiDP11IOExpander",null,{timeout:30000});
    await page.waitForFunction(()=>!document.querySelector(".status-progress"));
    assert.equal(await welcome(),false,"Welcome closes once the project opens");
    const states=await page.evaluate(()=>__progress);
    assert.ok(states.length,"the status bar showed opening progress");
    const counted=states.filter(s=>!s.indeterminate);
    assert.ok(counted.length,"progress turns determinate once file counts are known");
    // The bar shows the whole open: reading files fills only the first part, later stages fill the
    // rest, and it never moves backwards (it used to sit at 100% once the files were read).
    let last=-1;
    for(const s of counted){
      assert.equal(s.max,"100");
      assert.equal(s.status,s.label);
      assert.ok(Number(s.now)>=last,"opening progress never moves backwards");last=Number(s.now);
      assert.ok(Math.abs(s.fill-s.width*Number(s.now)/100)<=1,"determinate fill matches the overall fraction");
      assert.equal(s.fill,Math.round(s.fill),"determinate fill is whole pixels");
    }
    const reading=counted.filter(s=>/^Opening PCB-PiDP11IOExpander… [1-3] of 3$/.test(s.label));
    assert.ok(reading.length,"file reading reports its counts");
    for(const s of reading)assert.ok(Number(s.now)<=55,"reading files fills only the first part of the bar, not all of it");
    assert.ok(counted.some(s=>!reading.includes(s)&&Number(s.now)>55),"the later stages of the open advance the bar");
    for(const s of states){
      assert.equal(s.color,s.accent,"the bar fills with the accent colour");
      assert.equal(s.foot,24);assert.equal(s.height,4);assert.equal(s.top,Math.round(s.top));assert.equal(s.events,"none");
    }
    const documentId = await page.evaluate(() => WaffleNavHost.currentId());
    const help = page.locator('details[data-menu="help"]');
    await help.locator("summary").click();
    await help.getByRole("menuitem", {name:"Customise Waffle",exact:true}).click();
    const setup = page.getByRole("dialog", {name:"Customise Waffle",exact:true});
    const finish = setup.getByRole("button", {name:"Finish setup",exact:true});
    await finish.waitFor();
    assert.equal(await setup.getByRole("navigation", {name:"Start",exact:true}).count(), 0,
      "Help opens setup without project navigation");
    // Count the settings listeners the walkthrough registers, so closing it can be checked to
    // release every one of them.
    await page.evaluate(() => {
      const prefs = globalThis.__realPrefs = WafflePrefs, live = globalThis.__walkthroughListeners = new Set();
      globalThis.WafflePrefs = Object.freeze({...prefs, on(...args) {
        const off = prefs.on(...args);
        if (!/onboarding-compat\/welcome\.js/.test(new Error().stack)) return off;
        const token = {}; live.add(token);
        return () => { live.delete(token); return off(); };
      }});
    });
    await page.evaluate(() => WaffleNavHost.act("start-page"));
    await armClose(setup);
    await action("customise").click();
    const startSetup = page.locator("dialog.sp-dialog[open] .wl-panel");
    await startSetup.waitFor({timeout:3000});
    await closed();
    assert.equal(await page.locator(".wl-panel").count(), 1, "closing the Help walkthrough keeps the Start Page panel");
    assert.equal(await startSetup.locator(".wl-head:focus").count(), 1, "setup focus follows the Start Page");
    await startSetup.getByRole("button", {name:"Finish setup",exact:true}).click();
    await startSetup.waitFor({state:"detached"});
    assert.equal(await page.evaluate(() => WaffleWelcome.isMounted()), false, "Finish setup unmounts the Start Page walkthrough");

    // Overlap order 2: Start Page walkthrough open -> Help / native menu bar Customise Waffle.
    await action("customise").click();
    await startSetup.waitFor({timeout:3000});
    await armClose(page.locator("dialog.sp-dialog[open]"));
    await page.evaluate(() => WaffleNavHost.act("customise-waffle"));
    await setup.waitFor({state:"visible", timeout:3000});
    await closed();
    assert.equal(await welcome(), false, "opening Customise Waffle from Help closes Start Page");
    assert.equal(await page.locator("dialog[open]").count(), 1, "only the Help walkthrough dialog stays open");
    assert.equal(await page.locator(".wl-panel").count(), 1, "only one walkthrough panel stays mounted");
    assert.equal(await setup.locator(".wl-head:focus").count(), 1, "focus moves to the Help walkthrough after Start closes");
    assert.equal(await page.evaluate(() => __walkthroughListeners.size), 1, "only the Help walkthrough keeps a settings listener");

    // Overlap order 3: Help walkthrough already open -> Help / native menu bar Customise Waffle again.
    await setup.getByRole("button", {name:"Finish setup",exact:true}).focus();
    await setup.evaluate(d => { globalThis.__helpDialog = d; d.addEventListener("close", () => { d.__closedAgain = true; }, {once:true}); });
    await page.evaluate(() => WaffleNavHost.act("customise-waffle"));
    await dialogsSettled();
    assert.equal(await page.evaluate(() => __helpDialog.open && !__helpDialog.__closedAgain), true, "re-invoking Customise Waffle reuses the open dialog");
    assert.equal(await page.locator("dialog[open]").count(), 1, "re-invoking Customise Waffle keeps a single open dialog");
    assert.equal(await page.locator(".wl-panel").count(), 1, "re-invoking Customise Waffle keeps a single mounted panel");
    assert.equal(await setup.locator(".wl-head:focus").count(), 1, "re-invoking Customise Waffle returns focus to the step heading");
    await armClose(setup);
    await setup.getByRole("button", {name:"Finish setup",exact:true}).click();
    await closed();
    assert.equal(await page.evaluate(() => WaffleWelcome.isMounted()), false, "closing the Help walkthrough cleans up its panel");
    assert.equal(await page.evaluate(() => __walkthroughListeners.size), 0, "closing the walkthrough releases its settings listeners");
    await page.evaluate(() => { globalThis.WafflePrefs = __realPrefs; });
    assert.equal(await welcome(),false,"closing setup returns to the project");
    assert.equal(await page.evaluate(() => WaffleNavHost.currentId()), documentId);

    // Recent rows on a fresh launch Start Page: clicking immediately shows a spinner and Opening…,
    // disables other rows, ignores a second click while opening is in flight, recovers cleanly on
    // error, and closes on atrium-opening so the status-bar progress is immediately visible.
    // The page stands in for a native host (WaffleHost below), so it is served as a host serves the app: a host's
    // project opens start script workers beside the app (worker-pool.js), which Chrome refuses from file://.
    const recentPage = await browser.newPage({viewport:{width:1280,height:800}});
    recentPage.on("pageerror", e => errors.push(e.message));
    const served = await require("../support/browser-app-server.cjs")();
    try {
      await recentPage.goto(served.url);
      await recentPage.locator('dialog.sp-dialog[open] [data-start-action="import"]').waitFor();
      await recentPage.evaluate(() => {
        localStorage.setItem("atrium.welcome.v1", JSON.stringify({v:1, seen:true}));
        globalThis.__recentCalls = 0;
        globalThis.__recentResolvers = [];
        globalThis.WaffleHost = {
          refreshRecentFiles: async () => [
            {name:"PCB-PiDP11IOExpander.PrjPcb", path:"/recent/PCB-PiDP11IOExpander.PrjPcb", openedAt:Date.now()},
            {name:"Other.waffle", path:"/recent/Other.waffle", openedAt:Date.now() - 60000},
          ],
          openRecent: (entry, opts) => {
            globalThis.__recentCalls++;
            globalThis.__lastRecentOpts = opts;
            return new Promise((resolve, reject) => globalThis.__recentResolvers.push({resolve, reject, entry}));
          },
        };
        WaffleStartPage.close();
        WaffleStartPage.open({launch:true});
      });
      const recentRows = recentPage.locator("dialog.sp-dialog[open] .sp-recent-item");
      await recentRows.first().waitFor();
      assert.equal(await recentRows.count(), 2);
      // Focus the first row via keyboard/click and double-click while openRecent is still in flight.
      await recentRows.first().focus();
      await recentRows.first().click();
      await recentRows.first().click({force: true});
      // Competing Start Page actions (e.g. Try the Demo) are ignored while a recent open is in flight.
      await recentPage.locator('dialog.sp-dialog[open] [data-start-action="demo"]').click();
      const busyState = await recentPage.evaluate(() => {
        const [first, second] = document.querySelectorAll("dialog.sp-dialog[open] .sp-recent-item");
        const filter = document.querySelector("dialog.sp-dialog[open] .sp-filter input");
        const clear = document.querySelector("dialog.sp-dialog[open] .sp-filter .ui-search-clear");
        const status = document.querySelector("dialog.sp-dialog[open] .sp-status");
        const time = first.querySelector(".sp-recent-time");
        const list = document.querySelector("dialog.sp-dialog[open] .sp-recent");
        return {
          calls: globalThis.__recentCalls,
          activate: globalThis.__lastRecentOpts?.activate,
          ariaBusy: first.getAttribute("aria-busy"),
          ariaDisabled: first.getAttribute("aria-disabled"),
          hasDatetime: time.hasAttribute("datetime"),
          hasSpinner: !!first.querySelector(".sp-recent-busy .ui-spinner[data-size='sm']"),
          busyText: first.querySelector(".sp-recent-busy")?.textContent,
          noOverflow: list.scrollWidth <= list.clientWidth,
          secondDisabled: second.disabled,
          filterDisabled: filter.disabled,
          clearDisabled: clear ? clear.disabled : true,
          statusText: status.textContent,
          stillStarter: WaffleNavHost.isStarter(),
        };
      });
      assert.deepEqual(busyState, {
        calls: 1,
        activate: true,
        ariaBusy: "true",
        ariaDisabled: "true",
        hasDatetime: false,
        hasSpinner: true,
        busyText: "Opening…",
        noOverflow: true,
        secondDisabled: true,
        filterDisabled: true,
        clearDisabled: true,
        statusText: "Opening PCB-PiDP11IOExpander…",
        stillStarter: true,
      }, "clicking a recent row immediately shows busy feedback, blocks competing actions, and ignores a second click");
      // Error from openRecent leaves the Start Page open, reports the error, restores the rows,
      // and preserves keyboard focus on the activated row.
      await recentRows.first().focus();
      await recentPage.evaluate(() => globalThis.__recentResolvers.shift().reject(new Error("Project file moved")));
      await recentPage.waitForFunction(() => document.querySelector("dialog.sp-dialog[open] .sp-status")?.classList.contains("sp-error"));
      const recoveredState = await recentPage.evaluate(() => {
        const [first, second] = document.querySelectorAll("dialog.sp-dialog[open] .sp-recent-item");
        const filter = document.querySelector("dialog.sp-dialog[open] .sp-filter input");
        return {
          open: !!document.querySelector("dialog.sp-dialog[open]"),
          error: document.querySelector("dialog.sp-dialog[open] .sp-status")?.textContent,
          ariaBusy: first.getAttribute("aria-busy"),
          focusedFirst: document.activeElement === first,
          secondDisabled: second.disabled,
          filterDisabled: filter.disabled,
        };
      });
      assert.deepEqual(recoveredState, {
        open: true,
        error: "Project file moved",
        ariaBusy: null,
        focusedFirst: true,
        secondDisabled: false,
        filterDisabled: false,
      }, "a failed recent open restores the list, reports the error, and preserves keyboard focus");
      // Reopening after closing mid-open clears any stale busy DOM immediately.
      await recentRows.first().click();
      const reopenState = await recentPage.evaluate(() => {
        WaffleStartPage.close();
        WaffleStartPage.open({launch:true});
        const [first, second] = document.querySelectorAll("dialog.sp-dialog[open] .sp-recent-item");
        return {ariaBusy: first.getAttribute("aria-busy"), secondDisabled: second.disabled};
      });
      assert.deepEqual(reopenState, {ariaBusy: null, secondDisabled: false}, "reopening Start Page shows no stale busy row");
      // Resolve the cancelled open from before reopen: it must not hijack the new Start Page session.
      await recentPage.evaluate(() => globalThis.__recentResolvers.shift().resolve([]));
      await recentPage.waitForTimeout(50);
      assert.equal(await recentPage.evaluate(() => WaffleStartPage.isOpen()), true, "a stale cancelled recent open does not close a reopened Start Page");
      const fixturePayload = fixtureNames.map(n => ({name:n, bytes:[...fs.readFileSync(path.join(directory,n))]}));
      await recentRows.first().click();
      const closedOnOpening = await recentPage.evaluate(payload => new Promise(resolve => {
        window.addEventListener("atrium-opening", () => {
          const d = document.querySelector("dialog.sp-dialog");
          resolve({seenOpening:true, closingOrClosed: !d?.open || !d.classList.contains("sp-launch")});
        }, {once:true});
        const files = payload.map(f => new File([new Uint8Array(f.bytes)], f.name));
        globalThis.__recentResolvers.shift().resolve(files);
      }), fixturePayload);
      assert.deepEqual(closedOnOpening, {seenOpening:true, closingOrClosed:true},
        "recent row closes Start Page on atrium-opening so opening progress is visible");
      await recentPage.waitForFunction(() => !document.querySelector("dialog.sp-dialog[open]"), null, {timeout:5000});
      await recentPage.waitForFunction(() => globalThis.WaffleNavHost?.project().name === "PCB-PiDP11IOExpander", null, {timeout:30000});
      await recentPage.waitForFunction(() => !document.querySelector(".status-progress"));
    } finally { await recentPage.close(); await served.close(); }
    await launchOpenEnds(browser,errors);
    assert.deepEqual(errors,[]);
  }finally{await page.close();}
};

// A project the host opens at launch (Finder, Open Recent, a new window) holds back Home, recovery and the
// workbench until that open ends. Refused by the host, failed after selection, or with nothing selected, it
// ends once: the editor clears the flag, the reason stays readable, Home follows as for a launch with no file,
// and Open works again. A later Open while the launch open is still being read does not end it; a superseded
// refusal does not report; an open that adopted its project and then failed leaves that project showing.
async function launchOpenEnds(browser,errors){
  const refused="Opening the selected project folder failed: Operation not permitted.";
  const board={name:"Launch board.kicad_pcb",bytes:[...fs.readFileSync(path.join(__dirname,"../fixtures/import/demo.kicad_pcb"))]};
  const served=await require("../support/browser-app-server.cjs")();
  const reason=page=>page.getByRole("dialog",{name:"Couldn’t open this file",exact:true});
  const state=page=>page.evaluate(()=>({held:window.__waffleOpeningProject,acks:__acks,status:document.getElementById("status").textContent,
    home:!!document.querySelector("dialog.sp-dialog[open]"),reason:[...document.querySelectorAll("dialog[open]")].some(d=>d.textContent.includes("Couldn’t open this file")),
    starter:WaffleNavHost.isStarter()}));
  const opened=async page=>{
    await page.waitForFunction(()=>!WaffleNavHost.isStarter()&&!document.querySelector(".status-progress"),null,{timeout:30000});
  };
  try{
    for(const first of ["refuse","fail","cancel","pending","stale","adopted"]){
      const page=await browser.newPage({viewport:{width:1280,height:800}});
      page.on("pageerror",e=>errors.push(first+": "+e.message));
      try{
        // The host's launch flag and a host whose Opens answer from a queue: "refuse", "fail", "pending" (settled by
        // the test with __settle), a file list, or nothing. It never clears the flag: the editor owns it.
        await page.addInitScript(({refused,board})=>{
          window.__waffleOpeningProject=true;
          Object.assign(globalThis,{__acks:[],__opens:0,__answers:[],__pending:[],__board:board});
          globalThis.WaffleHost={
            open(){
              globalThis.__opens++;
              const next=globalThis.__answers.shift();
              if(next==="refuse")return Promise.reject(Error(refused));
              if(next==="fail")return Promise.resolve([new File(["{}"],"a.wsch"),new File(["{}"],"b.wsch")]);
              if(next==="pending")return new Promise((resolve,reject)=>globalThis.__pending.push({resolve,reject}));
              return Promise.resolve(next==="board"?[new File([new Uint8Array(board.bytes)],board.name)]:[]);
            },
            finishedOpening(ok){globalThis.__acks.push(ok);},
            acceptHistorySource(){if(globalThis.__failAfterAdopt)throw Error("Adopted, then failed.");},
            refreshRecentFiles:async()=>[],recentFiles:()=>[]
          };
        },{refused,board});
        await page.goto(served.url);
        await page.waitForFunction(()=>globalThis.WaffleNavHost&&globalThis.WafflePrefs&&document.readyState==="complete");
        await page.waitForTimeout(300);
        assert.deepEqual(await page.evaluate(()=>({held:window.__waffleOpeningProject,home:!!document.querySelector("dialog.sp-dialog[open]")})),
          {held:true,home:false},first+": the launch open holds Home back");
        // The host's own Open command, as main.swift issue("open") sends it.
        const open=answer=>page.evaluate(answer=>{__answers.push(answer);WaffleNavHost.act("open");},answer);
        const settle=(index,how)=>page.evaluate(([index,how,refused])=>{const p=__pending[index];
          how==="board"?p.resolve([new File([new Uint8Array(__board.bytes)],__board.name)]):p.reject(Error(how));},[index,how,refused]);
        if(first==="pending"){
          await open("pending");
          await open("cancel");
          await open("refuse");
          await page.waitForFunction(refused=>document.getElementById("status").textContent===refused,refused);
          await page.waitForTimeout(300);
          assert.deepEqual(await state(page),{held:true,acks:[],status:refused,home:false,reason:false,starter:true},
            "a later Open while the launch open is read reports its own answer and leaves the launch open held");
          await settle(0,"board");
          await opened(page);
          assert.deepEqual(await page.evaluate(()=>({held:window.__waffleOpeningProject,acks:__acks,opens:__opens})),{held:false,acks:[true],opens:3},
            "the launch open then opens normally and ends once");
          continue;
        }
        if(first==="stale"){
          await open("pending");
          await open("pending");
          await settle(1,"board");
          await opened(page);
          const imported=await page.evaluate(()=>document.getElementById("status").textContent);
          await settle(0,"Superseded refusal.");
          await page.waitForTimeout(300);
          assert.deepEqual(await state(page),{held:false,acks:[true],status:imported,home:false,reason:false,starter:false},
            "a refusal of a superseded Open neither reports nor ends anything");
          continue;
        }
        if(first==="adopted")await page.evaluate(()=>{WafflePrefs.set("general.startPage","always");globalThis.__failAfterAdopt=true;});
        await open({refuse:"refuse",fail:"fail",cancel:"cancel",adopted:"board"}[first]);
        if(first!=="cancel"){
          await reason(page).waitFor({timeout:30000});
          const message={refuse:refused,fail:"Open or add one Waffle document or component file at a time.",adopted:"Adopted, then failed."}[first];
          assert.ok((await reason(page).textContent()).includes(message),first+": the dialog says why");
          assert.deepEqual(await state(page),{held:false,acks:first==="refuse"?[]:[false],status:message,home:false,reason:true,starter:first!=="adopted"},
            first+": the editor ended the open once, the host heard only of a selection it handed over, and Home waits for the reason");
          await reason(page).getByRole("button",{name:"Done",exact:true}).click();
        }
        if(first==="adopted"){
          await page.waitForTimeout(500);
          assert.deepEqual(await state(page),{held:false,acks:[false],status:"Adopted, then failed.",home:false,reason:false,starter:false},
            "an open that adopted its project before failing leaves it showing: no Home over it, even when Home always shows");
          continue;
        }
        const home=page.locator("dialog.sp-dialog[open]");
        await home.waitFor({timeout:10000});
        await page.waitForFunction(()=>WaffleLazy.has(["WafflePCBEdit","WaffleDock","WaffleTabDrop"]),null,{timeout:10000});
        assert.deepEqual(await page.evaluate(()=>({held:window.__waffleOpeningProject,acks:__acks,opens:__opens,starter:WaffleNavHost.isStarter()})),
          {held:false,acks:first==="fail"?[false]:[],opens:1,starter:true},first+": Home and the workbench start as for a launch with no file");
        await page.evaluate(()=>__answers.push("board"));
        await home.locator('[data-start-action="open"]').click();
        await opened(page);
        await page.waitForFunction(()=>!document.querySelector("dialog.sp-dialog[open]"));
        assert.deepEqual(await page.evaluate(()=>({acks:__acks,opens:__opens})),
          {acks:first==="fail"?[false,true]:[true],opens:2},first+": Open works again and is acknowledged once");
      }finally{await page.close();}
    }
  }finally{await served.close();}
}
