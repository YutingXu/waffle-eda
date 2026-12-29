"use strict";
// Design › Update PCB document / Update schematics from PCB (a tool surface) and Design › Sync settings… (a dialog).
// The comparison, the change list and its execution are the engine, eco.js (WaffleECO); this module is the UI: it loads on demand and needs WaffleECO (app/lazy.js).
//   open(ctx, {reverse, direction, settings})   the tool, or with settings the Sync settings page in a dialog
//   workflows                                     the "eco-reverse" editor workflow
globalThis.WaffleECOView = (() => {
  const A=Waffle;
  const {ACTIONS:ACTION_LABEL,KINDS,kindOf,describe,show,up,own,footprintBox,serialize,reopen,report:reportText,planAsync,decide,
    validate:validateChanges,warnings,execute,executeHint,scopeStored,syncHint,baseOf,neverSync,syncAgain,forgetBase,ignores:ignoresOf,ruleOf}=globalThis.WaffleECO;
  // ------------------------------------------------------------------ dialog
  const remembered=new Map();  // unticked change IDs per board (a unique ID) and direction
  const memoKey=(b,dir)=>b+"\u0000"+dir;
  function loadMemo(k){
    if(remembered.has(k))return remembered.get(k);
    let s=new Set();try{s=new Set(JSON.parse(localStorage.getItem("atrium-eco-unticked:"+k)||"[]"));}catch{}
    remembered.set(k,s);return s;
  }
  function saveMemo(k,s){remembered.set(k,s);try{localStorage.setItem("atrium-eco-unticked:"+k,JSON.stringify([...s].slice(-2000)));}catch{}}
  // Dialog defaults remembered per user: "rooms" (a room per sheet), "arrange" (pack new parts inside the board).
  const pref=(k,d)=>{try{const v=localStorage.getItem("atrium.eco."+k);return v==null?d:v==="1";}catch{return d;}};
  const setPref=(k,v)=>{try{localStorage.setItem("atrium.eco."+k,v?"1":"0");}catch{}};
  // "schematic.afterUpdatePcb": "show" (switch to the board and fit it) or "stay".
  function afterUpdate(){
    const k="schematic.afterUpdatePcb",P=globalThis.WafflePrefs;
    try{return P?.get?P.get(k):globalThis.WafflePref?.get?.(k,"show")??"show";}catch{return "show";}
  }
  function showBoard(boardId,msg){
    const H=globalThis.WaffleNavHost;if(!H?.selectDocument)return;
    globalThis.WaffleToolSurface?.get?.("eco")?.close?.();
    for(const d of document.querySelectorAll("dialog.eco-dialog[open]"))d.close();
    const current=WaffleProjectSession.capture(H,{document:true,revision:true});
    setTimeout(async()=>{try{
      if(!current())return;
      if(H.currentId?.()!==boardId){
        const sameDesign=WaffleProjectSession.capture(H,{revision:true});
        await H.selectDocument(boardId);
        if(!sameDesign()||H.currentId()!==boardId)return;
      }
      H.act?.("fit-document");
      H.info?.(msg+" · showing "+(H.doc?.()?.name||"the board")+". Undo reverts the whole update.");
    }catch{}},0);
  }
  const kindName=k=>KINDS.find(x=>x[0]===k)?.[1]||k.slice(2);
  const HELP={add:"Footprints the board does not have yet. They arrive grouped by schematic sheet beside the board.",remove:"Footprints with no schematic part. Locked footprints are never removed.",
    footprint:"The footprint (land pattern) differs between the schematic and the board.",component:"Designator (the name, such as R12) or comment (the value, such as 10k).",
    param:"Component parameters such as Tolerance or MPN.",nets:"Which net each pad is on.",rename:"A net with a new name; its copper follows.",classes:"Net classes from schematic directives.",
    rules:"Differential pairs from schematic directives.",rooms:"A room (placement area) per sheet, or removing a room whose channel is gone.",link:"The hidden link that ties a symbol to its footprint."};
  const ORIGIN={schematic:"Changed on the schematic",board:"Changed on the board",both:"Conflict"};
  // A row as the user reads it: the sentence for what Execute will do.
  function sentence(c){
    if(c.use==="reverse"&&c.alt)return describe(c.alt);
    return describe(c);
  }
  const hostCtx=H=>({currentProject:()=>H.project(),project:H.project(),doc:H.doc(),edit:H.edit,info:H.info,lastInfo:H.lastInfo,
    pickFile:(accept,opts)=>globalThis.WaffleIO?.pickFile?.(accept,opts),exportFile:(name,text)=>globalThis.WaffleIO?.exportFile?.(name,text)});
  function itemBox(item,def,kind){
    const g=A.geometries(def,kind,item);if(!g)return null;
    const pts=A.symbolPoints(g).map(p=>A.world(p,item));
    return A.bounds(pts.length?pts:[[item.x,item.y]]);
  }
  let pendingOpen=null;
  function open(ctx,o={}){
    const proj=()=>ctx.currentProject?.()||ctx.project;
    const project=proj(),sheets=project.documents.filter(d=>d.kind==="schematic"),boards=project.documents.filter(d=>d.kind==="pcb");
    if(!sheets.length||!boards.length){ctx.info("Add a schematic and a board to compare.");return null;}
    const directionInit=o.reverse||o.direction==="sch"?"sch":"pcb";
    if(ctx.isCurrent?.()===false)return null;
    if(o.settings)return globalThis.WaffleLazy.need("WaffleUIKit").then(()=>ctx.isCurrent?.()===false?null:mountECO(ctx,o));
    // A reopen hands its context to the live instance through onReuse; a build always uses its own.
    const handoff=pendingOpen={ctx,o};
    const opened=globalThis.WaffleShell.openTool({
      id:"eco",
      isCurrent: ctx.isCurrent,
      title:directionInit==="sch"?"Update schematics from PCB":"Update PCB from schematics",
      scope:"any",
      args:{reverse:directionInit==="sch",docId:ctx.doc?.id||null},
      defaultHost:"float",
      preferredDockArea:"right",
      defaultSize:{w:840,h:640},
      minSize:{w:360,h:320},
      rememberPosition:true,
      tearable:true,
      className:"ui-split-dialog eco-dialog",
      build(sctx){
        if(pendingOpen===handoff)pendingOpen=null;
        return mountECO(ctx,o,sctx);
      },
      onReuse(sctx,args){
        const cur=pendingOpen;
        pendingOpen=null;
        mountReuse?.(cur?.ctx||ctx,args);
      },
      onClose(){
        mountClose?.();
      }
    });
    // An open that built nothing does not keep its context alive.
    const release=()=>{if(pendingOpen===handoff)pendingOpen=null;};
    Promise.resolve(opened).then(release,release);
    return opened;
  }
  let mountReuse=null,mountClose=null;
  // One build for two hosts: the tool surface (sctx: Update PCB / Update schematics) or a medium banded dialog
  // (Design › Sync settings…, which can dock to the side). Either shows the change list or the Sync settings page.
  function mountECO(ctx,o={},sctx=null){
    const K=globalThis.WaffleUIKit;
    const proj=()=>ctx.currentProject?.()||ctx.project;
    let project=proj(),sheets=project.documents.filter(d=>d.kind==="schematic"),boards=project.documents.filter(d=>d.kind==="pcb");
    if(!sheets.length||!boards.length){ctx.info("Add a schematic and a board to compare.");return sctx?sctx.doc().createDocumentFragment():null;}
    const H=globalThis.WaffleNavHost;
    const tDoc=()=>sctx?sctx.doc():document;
    const tWin=()=>sctx?sctx.win():window;
    const node=(tag,text,cls)=>WaffleNavCommon.elementIn(tDoc(),tag,text,cls);
    const icon=name=>{
      const ns="http://www.w3.org/2000/svg",svg=tDoc().createElementNS(ns,"svg"),use=tDoc().createElementNS(ns,"use");
      svg.setAttribute("class","icon");svg.setAttribute("aria-hidden","true");
      if(name)use.setAttribute("href","#i-"+name);
      svg.append(use);return svg;
    };
    const opt=(label,value)=>{const x=node("option",label);x.value=value;return x;};
    const button=(label,act,title,cls,variant)=>{
      const b=node("button",label,cls?"ui-button "+cls:"ui-button");
      b.type="button";b.onclick=act;
      if(title)b.title=title;
      if(variant)b.dataset.variant=variant;
      if(cls==="eco-pick"||cls==="eco-never"){b.dataset.size="sm";}
      return b;
    };
    const check=(label,value,title)=>{const l=node("label",null,"ui-checkbox-row eco-opt"),c=node("input",null,"ui-checkbox");c.type="checkbox";c.checked=value;l.append(c,node("span",label));if(title)l.title=title;return [l,c];};
    let dialog=null;
    let direction=o.reverse||o.direction==="sch"?"sch":"pcb";
    // The Schematics choices: All schematics ("*", no stored scope), each sheet, and, when the board's stored
    // scope is several sheets, that scope itself (STORED), so executing keeps it.
    const STORED="stored",storedOf=id=>{const b=proj().documents.find(d=>d.id===id);return b?A.boardScope(proj(),b):"*";};
    const choiceOf=(scope,id)=>scope==="*"?"*":scope.length===1?scope[0]:JSON.stringify(scope)===JSON.stringify(storedOf(id))?STORED:"*";
    const storedChoice=id=>choiceOf(storedOf(id),id);
    const planScopeOf=choice=>choice===STORED?storedOf(boardId):choice;
    // Sheet names for a label: as many as fit in about 40 characters, then "and N more".
    const sheetNames=ids=>{
      const names=ids.map(id=>proj().documents.find(d=>d.id===id)?.name||id);let k=0,len=0;
      while(k<names.length&&(k===0||len+names[k].length<=40))len+=names[k++].length+2;
      return k===names.length?names.join(", "):names.slice(0,k).join(", ")+" and "+(names.length-k)+" more";
    };
    let boardId=A.currentBoard(project,ctx.doc).id;
    // Each board opens with the sheets it implements (its stored scope); Altium's default is the whole project.
    let scope=storedChoice(boardId);
    let current=null,result=null,checked=null,executed=false,filter="all",query="",focus=null,warned=null,diff=null,settings=!!o.settings;
    let stale=false,executing=false;
    const startDoc=H?.currentId?.(),startSel=H?.selection?.()||[];
    const collapsed=new Set();
    let matchDecisions=[],planToken=0,closed=false,matchPage=0,planScope="";
    const isOpen=()=>sctx?!closed:!!dialog?.open;
    const sub=node("span","Comparing…","ui-badge eco-sub");
    // Sync settings… opens the settings page; on that page the same head button goes back to the changes.
    const gear=button("",()=>{settings=!settings;render();},"Never-sync rules, defaults for new parts and the sync history","eco-gear","secondary");
    const gearIcon=icon("settings"),gearLabel=node("span");
    gear.dataset.size="sm";gear.append(gearIcon,gearLabel);
    // Docking is an option of the dialog host: the icon button beside the head's command.
    let dockBtn=null;
    if(sctx){
      sctx.setBadge(sub);
      sctx.setHeaderActions(gear);
    }else{
      dockBtn=K.iconButton("right","Dock to side",{size:"sm",pressed:false,run:()=>{
        const docked=dialog.dataset.docked!=="true";
        if(docked)dialog.dataset.docked="true";else delete dialog.dataset.docked;
        dockBtn.setAttribute("aria-pressed",String(docked));
        dockBtn.title=docked?"Float dialog":"Dock to side";dockBtn.setAttribute("aria-label",dockBtn.title);
      }});
    }
    const source=node("select",null,"ui-field"),target=node("select",null,"ui-field");source.setAttribute("aria-label","Schematics");target.setAttribute("aria-label","Board");
    const populateDocs=()=>{
      const p=proj();
      sheets=p.documents.filter(d=>d.kind==="schematic");boards=p.documents.filter(d=>d.kind==="pcb");
      target.replaceChildren(...boards.map(b=>opt(b.name,b.id)));
      if(!boards.some(b=>b.id===boardId))boardId=boards[0]?.id||"";
      const stored=storedOf(boardId),several=stored!=="*"&&stored.length>1;
      source.replaceChildren(opt("All schematics","*"),...(several?[opt(sheetNames(stored),STORED)]:[]),...sheets.map(s=>opt(s.name,s.id)));
      if(scope===STORED&&!several)scope=storedChoice(boardId);
      if(scope!=="*"&&scope!==STORED&&!sheets.some(s=>s.id===scope))scope="*";
      source.value=scope;target.value=boardId;
    };
    populateDocs();
    const [removeLabel,removeBox]=check("Remove footprints without schematic parts",false,"Lists unlinked board footprints as Remove changes, ticked. Locked footprints are never removed.");
    const [removeRoomsLabel,removeRoomsBox]=check("Remove rooms of deleted channels",false,"Lists rooms whose channel is no longer in the schematic as Remove room changes, ticked. Locked rooms are never removed.");
    const roomsAvailable=!!globalThis.WaffleRooms;
    // On by default only when a sheet has inline channel groups: their rooms are what Copy Room Formats pairs.
    const inline=sheets.some(s=>s.channelGroups?.length),hasChannels=inline||globalThis.WaffleMultichannel?.channels?.(project)?.length>0;
    const [roomsLabel,roomsBox]=check(hasChannels?"Create a room per channel / sheet":"Create a room per sheet",roomsAvailable&&pref("rooms",inline),!roomsAvailable?"Rooms need the multichannel module.":hasChannels?"Adds a room (placement area) around each channel or sheet's footprints, enabling Copy Room Formats.":"Adds a room (placement area) around each sheet's new footprints, as Altium does.");
    roomsBox.disabled=!roomsAvailable;
    // After Execute, pack the added footprints inside the outline (arrange.js, Tools › Component placement).
    const [arrangeLabel,arrangeBox]=check("Arrange new parts inside the board",pref("arrange",false),"After Execute, packs the added footprints inside the board outline (Tools › Component placement › Arrange within board), in the same undo step. Off: they wait beside the board, grouped by sheet.");
    if(!globalThis.WaffleArrange&&globalThis.WaffleLazy?.need)WaffleLazy.need("WaffleArrange").catch(()=>{});
    const bar=node("div",null,"eco-bar");
    const route=node("span",null,"eco-route"),arrow=node("span","→","eco-arrow");
    // The two lists stand in the direction of the update: what it reads, then what it changes.
    const orderRoute=()=>{const [from,to]=direction==="pcb"?[source,target]:[target,source];if(route.firstChild!==from)route.append(from,arrow,to);};
    orderRoute();
    // The direction is the tool's title; Swap direction turns it round.
    const swap=K.button("Swap direction",{variant:"quiet",size:"sm",run:()=>{direction=direction==="pcb"?"sch":"pcb";executed=false;compare();}});
    bar.append(route,swap);
    const opts=node("div",null,"eco-opts");opts.append(removeLabel,removeRoomsLabel,roomsLabel,arrangeLabel);
    // Search and filters.
    const tools=node("div",null,"eco-tools"),search=node("input");search.type="search";search.placeholder="Search changes (R12, GND, footprint…)";search.setAttribute("aria-label","Search changes");
    const chips=node("div",null,"ui-chips eco-chips");chips.setAttribute("role","group");chips.setAttribute("aria-label","Show");
    tools.append(WaffleUI.searchField(search),chips);
    const disposeQF = globalThis.WaffleLazy?.queryFilter?.(search, {project: proj, doc: () => board(), onReady: () => render(), onAccept: () => { query = search.value.trim(); render(); }});
    const controls=node("div",null,"eco-controls");controls.append(bar,opts,tools);
    const staleBox=node("div",null,"ui-notice eco-stale");staleBox.dataset.tone="info";staleBox.hidden=true;
    const staleDot=node("span",null,"ui-dot");staleDot.dataset.tone="info";staleDot.setAttribute("aria-hidden","true");
    const staleText=node("div",null,"ui-notice-text");staleText.append(node("p","The design changed while ECO was open. Re-compare before you validate or execute."));
    const staleActions=node("div",null,"ui-notice-actions");
    const recompareBtn=button("Re-compare",()=>{stale=false;staleBox.hidden=true;compare();},"Re-compare schematic and board",null,"secondary");
    recompareBtn.dataset.size="sm";staleActions.append(recompareBtn);
    staleBox.append(staleDot,staleText,staleActions);
    const body=node("div",null,"eco-body");
    const wrap=node("div",null,"eco-table-wrap"),table=node("table",null,"ui-table eco-table eco-changes-table"),thead=node("thead"),tbody=node("tbody");
    const all=node("input");all.type="checkbox";all.setAttribute("aria-label","Include all changes");
    const hr=node("tr"),th0=node("th",null,"eco-enable");th0.append(all);hr.append(th0);
    for(const [t,c] of [["Change","eco-what"],["Where","eco-doc"],["Check","eco-state"],["Done","eco-state"],["Message","eco-msg"],["","eco-row-tools"]])hr.append(node("th",t,c));
    thead.append(hr);table.append(thead,tbody);
    const emptyWrap=node("div",null,"eco-empty-wrap"),emptyBox=node("div",null,"ui-empty eco-empty");
    emptyBox.dataset.centred="";emptyWrap.append(emptyBox);emptyWrap.hidden=true;
    wrap.append(table,emptyWrap);
    const matchCount=K.count(0),matchBody=node("div");
    const matchBox=K.section("Component matches",{collapsible:true,open:false,actions:[matchCount]},matchBody),matchLabel=matchBox.querySelector(".ui-section-title");
    matchBox.classList.add("eco-matches");
    const detail=node("aside",null,"eco-detail");detail.setAttribute("aria-live","polite");
    const page=node("div",null,"eco-settings");
    body.append(wrap,page);
    const warnBox=node("div",null,"ui-notice eco-warn"),reportBox=node("div",null,"ui-notice eco-report"),diffList=node("ul"),diffBox=K.section("",{collapsible:true,open:false},diffList),diffTitle=diffBox.querySelector(".ui-section-title");
    warnBox.dataset.tone="warning";reportBox.dataset.tone="success";diffBox.classList.add("eco-diff");diffBox.hidden=true;
    const notesList=node("ul"),notes=K.section("",{collapsible:true,open:false},notesList),notesTitle=notes.querySelector(".ui-section-title");notes.classList.add("eco-notes");
    const status=K.statusLine(""),say=t=>{status.querySelector(".ui-status-text").textContent=t;};
    const doOpenFile=async()=>{
      try{
        const token=planToken;
        const f=await ctx.pickFile([".waffle-eco"],{doc:tDoc()});if(!f)return;
        const text=await f.text();
        if(!isOpen()||token!==planToken||ctx.isCurrent?.()===false)return;
        const r=reopen(proj(),globalThis.Waffle.readJSON(text,"ECO file"));
        direction=r.plan.direction;boardId=r.plan.board;scope=choiceOf(r.plan.scope,boardId);populateDocs();
        planToken++;current=r.plan;matchDecisions=current.options.matchDecisions||[];planScope=JSON.stringify([scope,boardId,direction]);
        if(current.review?.pending)matchBox.open=true;
        result=checked=warned=null;resetDiff();executed=false;stale=false;render();
        say("Opened "+f.name+(r.stale?". "+r.stale+" outdated change"+(r.stale===1?" was":"s were")+" left out.":". Review and validate the changes."));
      }catch(e){say(e.message);}
    };
    const doExportFile=async()=>{
      try{const p={...current,changes:current.changes.filter(c=>c.selected).map(({alt,...c})=>c)};
        const ok=await ctx.exportFile(proj().name.replace(/[\\/:*?"<>|]/g,"-")+".waffle-eco",serialize(p));if(ok)say("Selected changes exported.");}catch(e){say(e.message);}
    };
    const doReport=async()=>{
      try{const ok=await ctx.exportFile(proj().name.replace(/[\\/:*?"<>|]/g,"-")+"-ECO-report.txt",reportText(current,result||checked));if(ok)say("Report saved.");}catch(e){say(e.message);}
    };
    const ecoFileBtn=K.menuButton("ECO file",()=>[
      {label:"Open ECO…",run:doOpenFile},
      {label:"Export ECO…",enabled:!!(current?.changes||[]).some(c=>!c.ignored&&c.selected),run:doExportFile},
      {label:"Report changes…",enabled:!!current,run:doReport}
    ]);
    ecoFileBtn.title="Open, export, or save a report of this change list";
    const board=()=>proj().documents.find(d=>d.id===boardId);
    // ---- the diff engine's preview of the result (WaffleDiff, lazy)
    let diffToken=0;
    function resetDiff(){
      diffToken++;diff=null;diffBox.hidden=true;
    }
    function previewResult(copy){
      resetDiff();
      const token=diffToken;
      const run=D=>{
        if(token!==diffToken||!isOpen())return;
        const opts={geometry:true,validate:false,worker:false};
        const p=D.compareAsync?D.compareAsync(proj(),copy,opts,()=>token===diffToken&&isOpen()):Promise.resolve(D.compare(proj(),copy,opts));
        return p.then(r=>{if(!r||token!==diffToken)return;diff=r;renderDiff();});
      };
      const D=globalThis.WaffleDiff;
      (D?run(D):globalThis.WaffleLazy?.need?.("WaffleDiff").then(run))?.catch?.(e=>{if(token===diffToken&&isOpen())ctx.info?.(e.message);});
    }
    function renderDiff(){
      diffBox.hidden=!diff;if(!diff)return;
      const s=diff.summary;
      diffTitle.textContent=(executed?"What changed: ":"What Execute will change: ")+(s.identical?"nothing":s.text);
      diffList.replaceChildren(...(s.headline||[]).slice(0,10).map(t=>node("li",t)));
    }
    // ---- linked preview on the target canvas
    let ghosts=null,offRender=null,shownDoc=null,previewSel=null;
    function paintGhosts(ctx2,info){
      if(!ghosts||H?.currentId?.()!==ghosts.doc)return;
      const px=1/info.scale,css=k=>{try{return tWin().getComputedStyle(tDoc().documentElement).getPropertyValue(k).trim()||globalThis.getComputedStyle(document.documentElement).getPropertyValue(k).trim();}catch{return "";}};
      ctx2.save();ctx2.lineWidth=1.5*px;ctx2.setLineDash([4*px,3*px]);ctx2.strokeStyle=css("--accent")||"#2f81f7";ctx2.fillStyle=ctx2.strokeStyle;
      for(const b of ghosts.boxes){ctx2.globalAlpha=.12;ctx2.fillRect(b[0],b[1],b[2]-b[0],b[3]-b[1]);ctx2.globalAlpha=1;ctx2.strokeRect(b[0],b[1],b[2]-b[0],b[3]-b[1]);}
      ctx2.restore();
    }
    function clearPreview(){ghosts=null;H?.clearHighlight?.();H?.redraw?.();}
    function previewRow(c){
      if(!H?.selectDocument||!c)return;
      const p=proj(),defs=new Map(p.library.map(d=>[d.id,d])),toBoard=direction==="pcb"?c.use!=="reverse":c.use==="reverse";
      const sheetIds=new Set(c.sourceIds||[]);
      const doc=toBoard?board():(p.documents.find(d=>d.id===c.sheet)||p.documents.find(d=>d.kind==="schematic"&&d.items.some(i=>sheetIds.has(i.id))));
      if(!doc){say("This change has nothing to show on a canvas.");return;}
      if(H.currentId()!==doc.id){H.selectDocument(doc.id);shownDoc=doc.id;}
      const ids=new Set(),boxes=[],ghost=[];
      if(toBoard){for(const id of [c.targetId,...(c.members||[])])if(id)ids.add(id);}
      else for(const id of sheetIds)ids.add(id);
      if(c.action==="addComponent"||c.action==="room"){
        const adds=c.action==="room"?current.changes.filter(x=>x.action==="addComponent"&&c.members?.includes(x.partId)):[c];
        for(const a of adds){const fp=A.placedFootprint(defs,a),b=fp&&footprintBox(fp);if(b)ghost.push([b[0]+a.at[0],b[1]+a.at[1],b[2]+a.at[0],b[3]+a.at[1]]);}
        boxes.push(...ghost);
      }else if(c.action==="removeRoom"&&doc.kind==="pcb"){
        const rm=(doc.rooms||[]).find(r=>r.id===c.roomId),rb=rm?.points?.length?A.bounds(rm.points):null;
        if(rb){ghost.push(rb);boxes.push(rb);}
      }
      const items=doc.items.filter(i=>ids.has(i.id));
      for(const i of items){const b=itemBox(i,defs.get(i.def),doc.kind);if(b)boxes.push(b);}
      // The diff engine's geometry for the same object, when the preview has it.
      for(const id of ids)for(const k of diff?.byObject?.[id]||[]){const g=diff.changes[k]?.geometry;if(g?.box&&g.doc===doc.id)boxes.push(g.box);}
      previewSel=items.map(i=>i.id);
      H.select(previewSel,items[0]?.id||null);
      const net=c.action==="padNet"||c.action==="renameNet"||c.action==="removeNet"?(toBoard?(c.before||c.after):(c.after||c.before)):c.action==="addNet"?c.object:"";
      if(net&&doc.kind==="pcb")H.setHighlight?.(net);else H.clearHighlight?.();
      if(!offRender&&H.addRenderer)offRender=H.addRenderer(d=>ghosts&&d?.id===ghosts.doc?{overlay:paintGhosts}:null);
      ghosts={doc:doc.id,boxes:ghost};
      const all2=A.bounds(boxes.flatMap(b=>[[b[0],b[1]],[b[2],b[3]]]));
      if(all2){
        // Fit the box into the part of the canvas the docked surface leaves visible (its left side).
        const m=Math.max(3,(all2[2]-all2[0])*.4,(all2[3]-all2[1])*.4),z=[all2[0]-m,all2[1]-m,all2[2]+m,all2[3]+m];
        const cr=H.canvas?.()?.getBoundingClientRect?.();
        const surfaceEl=sctx?(sctx.hostState().host!=="window"?body.closest?.(".ui-tool-surface"):null):dialog;
        const dr=surfaceEl?.getBoundingClientRect?.();
        const f=cr?.width&&dr&&dr.left>cr.left+cr.width*.2&&dr.left<cr.right?Math.max(.2,Math.min(1,(dr.left-cr.left-16)/cr.width)):1;
        if(f<.9){const w=Math.max(z[2]-z[0],(z[3]-z[1])*(cr.width*f)/Math.max(1,cr.height));z[0]=(z[0]+z[2])/2-w/2;z[2]=z[0]+w/f;}
        H.zoomTo?.(z);
      }
      H.redraw?.();
      say(items.length||boxes.length?"Shown on "+doc.name+(net&&doc.kind==="pcb"?" · net "+net+" highlighted":"")+".":"Nothing to show yet on "+doc.name+".");
    }
    // ---- validate and execute
    function runValidate(){
      checked=validateChanges(proj(),current);
      warned=warnings(proj(),current,checked);
      previewResult(checked.result);
      return checked;
    }
    // Validate and Execute: the tool's foot builds their buttons; the dialog's footer builds them as builder actions.
    let validate=null,run2=null,footStart=null,footEnd=null;
    const doValidate=()=>{
      try{runValidate();render();
        say(checked.error||(warned.length?warned.length+" thing"+(warned.length===1?"":"s")+" to know before Execute (above).":checked.applied===1?"The ticked change can be executed.":"All "+checked.applied+" ticked changes can be executed."));
      }catch(e){say(e.message);}
    };
    let confirmArmed=false;
    const doExecute=()=>{
      try{
        if(!current||current.review?.pending||!current.changes.some(c=>c.selected)&&scopeStored(board(),current.scope))return;
        // The list was computed before the design changed: it would write the old values.
        if(stale){say("The design changed. Re-compare, then execute.");return;}
        // Validate first; warnings are shown and explained, and a second click executes.
        if(!checked||!warned){runValidate();if(checked.error){render();say(checked.error);return;}}
        if(warned.length&&!confirmArmed){confirmArmed=true;render();say("Read the notes above, then Execute again to apply.");run2.focus();return;}
        let r=null;const p=current;
        let arranged=null;
        executing=true;
        try{
          Waffle.editOrThrow(ctx,()=>{const had=new Set((proj().documents.find(d=>d.id===p.board)?.items||[]).map(i=>i.id));r=execute(proj(),p);
            const bd=proj().documents.find(d=>d.id===p.board),AR=globalThis.WaffleArrange;
            if(arrangeBox.checked&&!arrangeLabel.hidden&&AR&&bd?.outline?.length>=3){const ids=bd.items.filter(i=>i.kind==="part"&&!had.has(i.id)).map(i=>i.id);if(ids.length)try{arranged=AR.arrange(bd,null,{project:proj(),ids,region:"board"});}catch{}}},undefined,()=>executeHint(proj(),r));
        }finally{executing=false;}
        result=r;checked=r;executed=true;confirmArmed=false;stale=false;clearPreview();render();renderDiff();
        if(sctx){
          const d=tDoc(),active=d.activeElement;
          if(!active||active===d.body||active===run2){
            const targetFocus=!reportBox.hidden?reportBox:(body.closest?.(".ui-tool-surface")||body);
            if(targetFocus){targetFocus.tabIndex=-1;targetFocus.focus({preventScroll:true});}
          }
        }
        const now=[...A.boardSheets(proj(),board())],names=now.length===sheets.length?"all schematics":now.length?sheetNames(now):"no sheet";
        const msg=[r.applied||r.failed||!r.scopeChanged?r.applied+" change"+(r.applied===1?"":"s")+" executed"+(r.failed?", "+r.failed+" failed":""):"",
          arranged?.moved?arranged.moved+" arranged inside the board"+(arranged.failed.length?" ("+arranged.failed.length+" did not fit)":""):"",
          r.scopeChanged?p.boardName+" now updates from "+names:""].filter(Boolean).join(" · ");
        say(msg+". Undo reverts the whole ECO.");ctx.info(msg);
        const added=p.changes.filter(c=>c.action==="addComponent"&&r.rows.find(x=>x.id===c.id)?.state==="done").length;
        // First import (or many new parts): the grouping hint, once the board is showing.
        if(p.direction!=="sch"&&added&&!arranged?.moved&&H){
          const current=WaffleProjectSession.capture(H,{revision:true});
          setTimeout(()=>globalThis.WaffleLazy?.need?.("WaffleSyncStatus").then(S=>{
            if(current()&&H.currentId()===p.board)S.hint?.({board:p.board,added,clusters:p.clusters?.length||0});
          },()=>{}),60);
        }
        // Preferences › Schematic: after Update PCB, show the board fitted to the parts (default) or stay here.
        if(p.direction!=="sch"&&r.applied&&afterUpdate()!=="stay")showBoard(p.board,msg);
      }catch(e){say(e.message);}
    };
    const VALIDATE_TIP="Check every ticked change without applying anything, and explain what to know first",EXECUTE_TIP="Apply the ticked changes (one undo step)";
    if(sctx){
      validate=button("Validate changes",doValidate,VALIDATE_TIP,null,"secondary");
      run2=button("Execute changes",doExecute,EXECUTE_TIP,"is-primary","primary");run2.dataset.uiDefault="false";
      footStart=node("div",null,"ui-split-foot-start");footEnd=node("div",null,"ui-split-foot-end work-actions");
      footStart.append(ecoFileBtn,status);footEnd.append(validate,run2);
    }
    // The dialog's footer: a lone Close on the settings page, Close · Validate · Execute on the changes.
    let footFor=null;
    const dialogActions=()=>settings?[{label:"Close",role:"primary"}]:[{label:"Close",role:"dismiss"},
      {label:"Validate changes",title:VALIDATE_TIP,run:()=>{doValidate();return false;}},
      {label:"Execute changes",title:EXECUTE_TIP,role:"primary",default:false,run:()=>{doExecute();return false;}}];
    const syncFooter=()=>{
      if(sctx||!dialog||footFor===settings)return;
      footFor=settings;
      const list=dialogActions();dialog.update({actions:list});
      validate=list[1]?.button||null;run2=list[2]?.button||null;
    };
    const memo=()=>loadMemo(memoKey(boardId,direction)),saveMemoNow=()=>saveMemo(memoKey(boardId,direction),memo());
    async function compare(){
      scope=source.value;boardId=target.value;
      stale=false;staleBox.hidden=true;
      const key=JSON.stringify([scope,boardId,direction]),token=++planToken;
      if(key!==planScope){matchDecisions=[];matchPage=0;planScope=key;}
      const active=()=>token===planToken&&!closed;
      current=null;result=checked=warned=null;resetDiff();confirmArmed=false;syncTotals();
      say("Comparing components…");
      shown.clear();
      try{
        const next=await planAsync(proj(),{board:boardId,scope:planScopeOf(scope),direction,removeExtras:removeBox.checked,removeRooms:removeRoomsBox.checked,rooms:roomsBox.checked,matchDecisions},active);
        if(!active()||!next)return;
        current=next;if(current.review.pending)matchBox.open=true;
        const off=memo();for(const c of current.changes)if(off.has(c.id)&&!c.conflict)c.selected=false;
        executed=false;confirmArmed=false;focus=null;say("");
      }catch(e){if(!active())return;current=null;say(e.message);}
      render();
    }
    function toggle(c,on){c.selected=on;const off=memo();if(on)off.delete(c.id);else off.add(c.id);}
    const PAGE=200,shown=new Map();
    let ui={groups:new Map(),rows:new Map()};
    function invalidate(){if((checked||warned)&&!executed){checked=warned=null;resetDiff();confirmArmed=false;render();return true;}return false;}
    function syncGroup(g){
      const u=ui.groups.get(g);if(!u)return;
      const on=u.list.filter(c=>c.selected).length;
      u.box.checked=on===u.list.length&&on>0;u.box.indeterminate=on>0&&on<u.list.length;u.count.textContent=on+" of "+u.list.length;
    }
    function syncTotals(){
      const changes=(current?.changes||[]).filter(c=>!c.ignored),on=changes.filter(c=>c.selected).length;
      all.checked=on===changes.length&&on>0;all.indeterminate=on>0&&on<changes.length;all.disabled=executed||!changes.length;
      // A new scope is stored by executing, even with no change to make.
      if(!run2)return; // the dialog's settings page has no Execute
      run2.disabled=executed||stale||!on&&(!current||scopeStored(board(),current.scope))||!!current?.review?.pending;validate.disabled=run2.disabled;
      run2.textContent=executed?"Executed":confirmArmed?"Execute anyway":on?"Execute "+on+" change"+(on===1?"":"s"):"Execute changes";
      run2.classList.toggle("is-armed",confirmArmed);
    }
    function syncRow(c){const r=ui.rows.get(c.id);if(r){r.box.checked=!!c.selected;r.tr.classList.toggle("is-off",!c.selected);}}
    function setMany(list,on){
      for(const c of list){if(c.conflict&&on&&c.use!=="forward"&&c.use!=="reverse")continue;toggle(c,on);}
      saveMemoNow();
      if(invalidate())return;
      for(const c of list)syncRow(c);
      for(const g of new Set(list.map(kindOf)))syncGroup(g);
      syncTotals();
    }
    const counts=()=>{
      const ch=current?.changes||[],st=new Map((result||checked)?.rows?.map(r=>[r.id,r])||[]);
      return {all:ch.filter(c=>!c.ignored).length,conflicts:ch.filter(c=>c.conflict).length,board:ch.filter(c=>c.origin==="board"||c.origin==="schematic").length,
        off:ch.filter(c=>!c.selected&&!c.ignored).length,ignored:ch.filter(c=>c.ignored).length,problems:ch.filter(c=>{const r=st.get(c.id);return r&&(r.state==="failed"||r.held);}).length};
    };
    let searchTimer = 0;
    function getEcoFilter(){
      const raw = String(query || "").trim();
      if (!raw || !globalThis.WaffleQueryFilter?.looksLikeQuery?.(raw)) return null;
      return globalThis.WaffleQueryFilter.compile(raw, proj(), board(), {revision: H?.revision?.()});
    }
    function visible(c,st){
      if(filter==="all"&&c.ignored)return false;
      if(filter==="conflicts"&&!c.conflict)return false;
      if(filter==="board"&&!(c.origin==="board"||c.origin==="schematic"))return false;
      if(filter==="off"&&(c.selected||c.ignored))return false;
      if(filter==="ignored"&&!c.ignored)return false;
      if(filter==="problems"){const r=st.get(c.id);if(!r||!(r.state==="failed"||r.held))return false;}
      if(query){
        const qf=getEcoFilter();
        if(qf&&(qf.mode==="query"||qf.mode==="error")){
          const hit = (c.component && qf.matchesPart(c.component))
            || (c.object && (qf.matchesPart(c.object) || qf.matchesNet(c.object)))
            || (c.net && qf.matchesNet(c.net))
            || (c.pin != null && qf.matchesPin(c.targetId, c.pin, c.after || c.before))
            || ((c.action === "padNet" || c.action === "renameNet") && ((c.before && qf.matchesNet(c.before)) || (c.after && qf.matchesNet(c.after))));
          if(!hit)return false;
        } else {
          const q=query.toLowerCase(),hay=(sentence(c)+" "+(c.component||"")+" "+(c.object||"")+" "+(ACTION_LABEL[c.action]||"")+" "+kindName(kindOf(c))).toLowerCase();
          if(!q.split(/\s+/).every(w=>hay.includes(w)))return false;
        }
      }
      return true;
    }
    function renderChips(){
      const n=counts();chips.replaceChildren();
      if(!n.all&&!n.ignored&&filter==="all")return;
      for(const [k,label] of [["all","All"],["conflicts","Conflicts"],["board","Changed since last sync"],["off","Excluded"],["ignored","Never sync"],["problems","Problems"]]){
        if(k!=="all"&&!n[k]&&filter!==k)continue;
        const b=node("button",label+" "+n[k],"ui-chip eco-chip");b.type="button";b.onclick=()=>{filter=k;render();};
        b.setAttribute("aria-pressed",String(filter===k));chips.append(b);
      }
    }
    function choice(c,td){
      const box=node("span",null,"ui-segmented eco-choice");box.setAttribute("role","radiogroup");box.setAttribute("aria-label","Keep which value for "+c.object);
      const pcbDir=direction==="pcb";
      const opts=[[pcbDir?"forward":"reverse","Schematic: "+show(c.conflict.schematic)],[pcbDir?"reverse":"forward","Board: "+show(c.conflict.board)]];
      for(const [use,label] of opts){
        const b=node("button",label,"ui-segment");b.type="button";b.dataset.size="sm";
        b.onclick=e=>{e.stopPropagation();c.use=use;c.selected=true;if(!invalidate())render();};
        b.title="Keep this value on both sides";
        b.setAttribute("role","radio");b.setAttribute("aria-checked",String(c.use===use));
        if(use==="reverse"&&!c.alt){b.disabled=true;b.title="This value cannot be copied to the other side.";}
        box.append(b);
      }
      td.append(box);
    }
    function neverButton(c){
      const never=button(c.ignored?"Sync again":"Never sync",e=>{e.stopPropagation();
        const was=!!c.ignored;if(!committed(()=>{if(was)syncAgain(board(),ruleOf(c));else neverSync(board(),c);},syncHint(board())))return;
        compare();say(was?"“"+describe(c)+"” is back in the list.":"“"+describe(c)+"” will not be synced. Sync settings lists it and can bring it back.");},
        c.ignored?"Bring this change back into updates":"Leave this difference alone in every future update (listed in Sync settings)","eco-never","quiet");
      never.disabled=executed;
      return never;
    }
    function renderDetail(){
      detail.replaceChildren();const c=focus&&current?.changes.find(x=>x.id===focus);detail.hidden=!c||settings;
      if(!c)return;
      const k=kindOf(c);
      const term=ACTION_LABEL[c.action]||c.action;
      detail.append(node("strong",sentence(c)),node("span"," · "+term+(kindName(k)!==term?" · "+kindName(k):""),"eco-term"));
      const why=[];
      if(HELP[k])why.push(HELP[k]);
      if(c.conflict)why.push("Both sides changed since the last sync (it was "+show(c.conflict.base)+"). Pick the value to keep; the other side is updated to match.");
      else if(c.use==="reverse")why.push("This was changed on the "+(direction==="pcb"?"board":"schematic")+" since the last sync, so the newer value is copied back instead of being overwritten. Untick to leave both sides as they are.");
      else if(c.origin)why.push(ORIGIN[c.origin]+" since the last sync.");
      if(c.ignored)why.push("You chose never to sync this. Sync settings lists it; Sync again brings it back.");
      detail.append(node("p",why.join(" "),"eco-why"));
      // A narrow (docked) tool drops the Message and Never sync columns: the focused change
      // carries both here, where the stylesheet shows them only at that width.
      const row=(result||checked)?.rows?.find(x=>x.id===c.id),narrow=node("div",null,"eco-detail-narrow");
      if(row?.message)narrow.append(node("p",row.message,"eco-detail-msg"));
      narrow.append(neverButton(c));
      detail.append(narrow);
    }
    // An edit whose result this dialog reports: false, with the reason shown, when it was refused.
    const committed=(fn,touched)=>{if(ctx.edit(fn,undefined,touched)!==false)return true;say(globalThis.WaffleNavHost.lastInfo());return false;};
    // Sync settings: three sections, each command on its section's head; the options for new parts are settings rows
    // whose switches save at once (their help is what the change-list checkboxes say as tooltips).
    function renderSettings(){
      const b=board(),rules=ignoresOf(b);
      const quiet=(label,run,title)=>{const q=K.button(label,{variant:"quiet",size:"sm",run});if(title)q.title=title;return q;};
      const s1=K.section("Never sync",{note:"Changes you chose to keep different on the schematic and the board. They are left out of every update until you sync them again."},
        rules.length?K.list(rules.map(r=>K.row({title:r.label||(r.object+" · "+(ACTION_LABEL[r.action]||r.action)),actions:[K.button("Sync again",{size:"sm",title:"Remove this rule",
          run:()=>{if(!committed(()=>syncAgain(board(),r),syncHint(board())))return;compare();say("“"+(r.label||r.object)+"” is synced again.");}})]})),{label:"Never sync"})
          :K.empty({text:"Use “Never sync” on a change to add one."}));
      const option=(labelNode,box,onChange)=>K.settingRow(labelNode.textContent,K.switchRow(labelNode.textContent,{checked:box.checked,disabled:box.disabled,hideLabel:true,
        onChange:on=>{box.checked=on;onChange(on);}}),{help:labelNode.title||labelNode.dataset.tooltip});
      const s2=K.section("New parts",{note:"How footprints arrive on the board the first time.",actions:[quiet("Show the grouping hint again",()=>{
        try{localStorage.removeItem("atrium.hint.ecoClusters");}catch{}say("The hint shows after the next update that adds parts.");})]},
        option(roomsLabel,roomsBox,on=>{setPref("rooms",on);compare();}),option(arrangeLabel,arrangeBox,on=>setPref("arrange",on)));
      const base=baseOf(b),n=base?Object.keys(base).length:0;
      const s3=K.section("Sync history",{note:n?"Waffle remembers the last values both sides agreed on for "+n+" part"+(n===1?"":"s")+". It uses them to tell schematic edits from board edits and to spot conflicts.":"Nothing yet. After the first Execute, Waffle remembers the values both sides agreed on, to tell schematic edits from board edits.",
        actions:n?[quiet("Forget sync history",()=>{if(!committed(()=>forgetBase(board()),syncHint(board())))return;compare();say("Sync history cleared. Differences now follow the update direction.");},"Differences no longer show which side changed")]:[]});
      page.replaceChildren(s1,s2,s3);
    }
    function chooseMatch(source,target,action){
      try{matchDecisions=decide(current,source,target,action);compare();}catch(e){say(e.message);}
    }
    function renderMatches(){
      const r=current?.review,ms=current?.matches||[],required=r?.pending||0;
      matchBox.hidden=settings||!(ms.length||r?.sources.length);
      matchLabel.textContent=required?"Review component matches · "+required+" decision"+(required===1?"":"s")+" needed":"Component matches";
      matchCount.textContent=String(required||ms.length);
      if(required)matchCount.dataset.tone="warning";else delete matchCount.dataset.tone;
      matchBody.replaceChildren();if(matchBox.hidden||!matchBox.open)return;
      const targets=new Map(r.targets.map(x=>[x.target,x])),reviewed=new Set(r.sources.map(x=>x.source));
      const records=[...r.sources.map(row=>({source:row})),...r.targets.filter(t=>!t.assigned&&!t.waiting).map(row=>({target:row})),
        ...ms.filter(m=>!reviewed.has(m.source)).map(row=>({pair:row}))];
      const size=50;matchPage=Math.max(0,Math.min(matchPage,Math.ceil(records.length/size)-1));
      const t=node("table",null,"ui-table eco-table"),thead=node("thead"),head=node("tr"),tb=node("tbody");
      for(const h of ["Schematic component","Board footprint","Match evidence","Decision"])head.append(node("th",h));
      thead.append(head);t.append(thead,tb);
      function duplicates(refs) {
        const seen=new Set(), repeated=new Set();
        for(const value of refs){const ref=up(value);if(seen.has(ref))repeated.add(ref);seen.add(ref);}
        return repeated;
      }
      const sameSource=duplicates([...r.sources.map(s=>s.ref), ...ms.filter(m=>!reviewed.has(m.source)).map(m=>m.sourceRef)]);
      const sameTarget=duplicates([...r.targets.map(t=>t.ref), ...ms.filter(m=>!targets.has(m.target)).map(m=>m.targetRef)]);
      const at=point=>point?" "+Waffle.units.sentence([Waffle.units.point(point,2)],ctx.units):"";
      const coordinates=(row,repeated)=>repeated.has(up(row.ref))?at(row.at):"";
      const name=t=>[t.ref,t.value,t.footprint].filter(Boolean).join(" · ")+coordinates(t,sameTarget);
      for(const entry of records.slice(matchPage*size,(matchPage+1)*size)){
        const tr=node("tr"),origin=node("td"),destination=node("td"),why=node("td"),action=node("td");
        tr.append(origin,destination,why,action);tb.append(tr);
        if(entry.source){
          const row=entry.source;
          origin.textContent=row.ref+" · "+row.sheet+coordinates(row,sameSource);
          const pick=node("select",null,"ui-field");pick.setAttribute("aria-label","Footprint for "+row.ref);
          pick.add(opt("New schematic component",""));
          for(const id of row.candidates){const target=targets.get(id),op=opt(name(target),id);
            op.disabled=target.assigned&&row.choice!==id;pick.add(op);}
          pick.value=(own(row,"choice")?row.choice:row.proposed)||"";destination.append(pick);
          const explain=()=>{const e=row.evidence.find(e=>e.target===pick.value);
            if(e)evidenceCell(why,e.confidence,e.reasons);else why.textContent="No board footprint paired";};
          explain();
          const accept=button(own(row,"choice")?"Confirmed":"Accept",()=>chooseMatch(row.source,pick.value||null),null,"eco-pick","secondary");
          accept.disabled=executed||own(row,"choice");pick.disabled=executed;
          pick.onchange=()=>{explain();accept.disabled=false;accept.textContent=pick.value?"Accept pairing":"Mark new";};
          action.append(accept);
        }else if(entry.target){
          const t=entry.target;origin.textContent="—";destination.textContent=name(t);
          why.textContent=t.locked?"Locked footprint":"No schematic component paired";
          const pick=node("select",null,"ui-field");pick.setAttribute("aria-label","Unpaired footprint "+t.ref);
          pick.add(opt("Choose…",""));pick.add(opt("Keep on board","keep"));
          if(!t.locked&&direction==="pcb")pick.add(opt("Remove footprint","remove"));pick.value=t.choice||"";
          pick.disabled=executed||t.locked||direction==="sch";pick.onchange=()=>{if(pick.value)chooseMatch(null,t.target,pick.value);};action.append(pick);
        }else{
          const m=entry.pair;origin.textContent=m.sourceRef+" · "+m.sheet+at(m.sourceAt);destination.textContent=m.targetRef+at(m.targetAt);
          evidenceCell(why,m.confidence,m.reasons);action.textContent="Matched";
        }
      }
      matchBody.append(t);
      if(records.length>size){
        const nav=node("div",null,"eco-match-pages"),prev=button("Previous",()=>{matchPage--;renderMatches();},null,"eco-pick","secondary"),
          next=button("Next",()=>{matchPage++;renderMatches();},null,"eco-pick","secondary");
        prev.disabled=matchPage===0;next.disabled=(matchPage+1)*size>=records.length;
        nav.append(prev,node("span",(matchPage*size+1)+"–"+Math.min((matchPage+1)*size,records.length)+" of "+records.length),next);matchBody.append(nav);
      }
    }
    // Confidence first, then the evidence; reasons that argue against the pairing read as cautions.
    function evidenceCell(td,confidence,reasons){
      td.replaceChildren();
      if(confidence!=null){const c=node("span",Math.round(100*confidence)+"%","eco-conf");if(confidence<.8)c.classList.add("is-low");td.append(c);}
      reasons.forEach((r,i)=>{
        if(i)td.append(" · ");
        const label=globalThis.WaffleI18n?.text?.(r,"diff")||r;
        td.append(/^(Same|Nearby|Unique|Distinct|Numbered|Non-polar) /.test(r)?label:node("span",label,"eco-caution"));
      });
    }
    matchBox.ontoggle=renderMatches;
    const render=()=>K.keepFocus(body.parentElement||body,draw);
    function draw(){
      const b=boards.find(x=>x.id===boardId);
      const nextTitle=settings?"Sync settings":direction==="sch"?"Update schematics from PCB":"Update PCB from schematics";
      orderRoute();
      if(sctx){
        sctx.setTitle(nextTitle);
        sctx.setFooterHidden(settings);
      }else if(dialog){
        dialog.update({title:nextTitle});
        syncFooter();
      }
      const totalChanges=(current?.changes||[]).filter(c=>!c.ignored).length,conflicts=(current?.changes||[]).filter(c=>c.conflict).length,pending=current?.review?.pending||0;
      if(settings){sub.textContent=b?.name||"";delete sub.dataset.tone;}
      else if(!current){sub.textContent="Comparing…";delete sub.dataset.tone;}
      else if(pending){sub.textContent=pending+" match"+(pending===1?"":"es")+" to review";sub.dataset.tone="warning";}
      else if(conflicts){sub.textContent=conflicts+" conflict"+(conflicts===1?"":"s");sub.dataset.tone="warning";}
      else if(!totalChanges){sub.textContent="In sync";sub.dataset.tone="success";}
      else {sub.textContent=totalChanges+" change"+(totalChanges===1?"":"s");sub.dataset.tone="accent";}
      gearLabel.textContent=settings?"Back to changes":"Sync settings…";gear.setAttribute("aria-label",gearLabel.textContent);gearIcon.toggleAttribute("hidden",settings);gear.dataset.variant=settings?"quiet":"secondary";
      removeLabel.hidden=roomsLabel.hidden=arrangeLabel.hidden=direction==="sch";
      removeRoomsLabel.hidden=direction==="sch"||!(removeRoomsBox.checked||(current?.changes||[]).some(c=>c.action==="removeRoom"));
      for(const n of [controls,matchBox,wrap,notes,warnBox,diffBox,reportBox,validate,run2,ecoFileBtn])n?.classList.toggle("is-hidden",settings);
      staleBox.hidden=settings||!stale;
      page.hidden=!settings;
      if(settings){renderSettings();detail.hidden=true;return;}
      renderMatches();renderChips();
      tbody.replaceChildren();ui={groups:new Map(),rows:new Map()};
      const changes=current?.changes||[],st=new Map((result||checked)?.rows?.map(r=>[r.id,r])||[]);
      const stCell=(c,r,which)=>{
        const td=node("td",null,"eco-state");if(!r||which==="done"&&!executed)return td;
        const ok=r.state==="done",bad=r.state==="failed",held=r.state==="skipped"&&c.selected||r.held;
        const mark=node("span",ok?"✓":bad?"✕":held?"!":"–",ok?"eco-ok":bad?"eco-bad":held?"eco-held":"eco-skip");
        mark.setAttribute("aria-label",ok?"OK":bad?"Failed":held?"Will be skipped":"Not selected");mark.title=mark.getAttribute("aria-label");td.append(mark);return td;
      };
      const order=[...KINDS.map(k=>k[0])];for(const c of changes){const k=kindOf(c);if(!order.includes(k))order.push(k);}
      let visibleN=0;
      for(const g of order){
        const every=changes.filter(c=>kindOf(c)===g),list=every.filter(c=>visible(c,st));
        if(!list.length)continue;
        visibleN+=list.length;
        const gr=node("tr",null,"eco-group"),gc=node("td",null,"eco-enable"),gb=node("input",null,"ui-checkbox");gb.type="checkbox";gb.disabled=executed;gr.dataset.key=g;
        gb.setAttribute("aria-label","Include all: "+kindName(g));gb.onchange=()=>setMany(list.filter(c=>!c.ignored||filter==="ignored"),gb.checked);gc.append(gb);
        const name=node("td",null,"eco-group-name");name.colSpan=6;
        const tw=button(kindName(g),()=>{if(collapsed.has(g))collapsed.delete(g);else collapsed.add(g);render();},null,"eco-twisty","quiet");tw.prepend(node("span",null,"ui-disclosure"));tw.setAttribute("aria-expanded",String(!collapsed.has(g)));
        const count=node("span","","eco-count"),line=node("span",null,"eco-group-line");line.append(tw,count);name.append(line);if(HELP[g])name.append(node("span",HELP[g],"eco-group-help"));gr.append(gc,name);tbody.append(gr);
        ui.groups.set(g,{box:gb,count,list});syncGroup(g);
        if(collapsed.has(g))continue;
        // Long groups render a page at a time, so a 2,000-part ECO stays a light table.
        const limit=shown.get(g)||PAGE;
        for(const c of list.slice(0,limit)){
          const tr=node("tr",null,"eco-row"+(c.selected?"":" is-off")+(focus===c.id?" is-focus":"")+(c.conflict?" is-conflict":"")),cb=node("input"),c0=node("td",null,"eco-enable");
          tr.dataset.key=c.id;cb.type="checkbox";cb.checked=!!c.selected;cb.setAttribute("aria-label","Include: "+sentence(c));cb.disabled=executed||(c.conflict&&c.use!=="forward"&&c.use!=="reverse");
          cb.onchange=()=>setMany([c],cb.checked);cb.onclick=e=>e.stopPropagation();c0.append(cb);
          const r=st.get(c.id),what=node("td",null,"eco-what");
          const text=node("span",null,"ui-row-text"),badges=node("span",null,"eco-badges");
          text.append(node("span",sentence(c),"ui-row-title"),node("span",ACTION_LABEL[c.action]||c.action,"ui-row-detail"));
          // Origin and "Never sync" are library badges: schematic info, board accent, both warning, ignored neutral.
          if(c.origin)badges.append(K.badge(c.use==="reverse"?(direction==="pcb"?"Board → schematic":"Schematic → board"):ORIGIN[c.origin],{schematic:"info",board:"accent",both:"warning"}[c.origin]));
          if(c.ignored){const b=K.badge("Never sync");b.classList.add("eco-badge-ignored");badges.append(b);}
          if(badges.childElementCount)text.append(badges);
          what.append(text);
          if(c.conflict&&!executed)choice(c,what);
          const never=neverButton(c);
          const tdN=node("td",null,"eco-row-tools");tdN.append(never);
          tr.append(c0,what,node("td",c.use==="reverse"?(direction==="pcb"?(c.sheetName||"Schematic"):current.boardName):(c.document||""),"eco-doc"),
            stCell(c,r,"check"),stCell(c,r,"done"),node("td",r?.message||"","eco-msg"),tdN);
          tr.tabIndex=-1;
          tr.onclick=()=>{focus=c.id;for(const x of tbody.querySelectorAll(".is-focus"))x.classList.remove("is-focus");tr.classList.add("is-focus");renderDetail();previewRow(c);};
          tbody.append(tr);ui.rows.set(c.id,{tr,box:cb});
        }
        if(list.length>limit){
          const tr=node("tr",null,"eco-more"),td=node("td");td.colSpan=7;
          const more=button("Show "+Math.min(list.length-limit,PAGE*5)+" more of "+(list.length-limit)+" "+kindName(g).toLowerCase(),()=>{shown.set(g,limit+PAGE*5);render();},null,null,"secondary");
          td.append(more);tr.append(td);tbody.append(tr);
        }
      }
      table.hidden=!visibleN;
      emptyWrap.hidden=!!visibleN;
      wrap.classList.toggle("is-empty",!visibleN);
      if(!visibleN){
        emptyBox.replaceChildren();
        const headingText=!current?"Comparing…":current.review.pending?"Component matches need review":!changes.length?"Schematic and board are in sync":query?"No matching changes":"No changes in this view";
        const detailText=!current?"Checking components, nets, and footprints across the project.":current.review.pending?"Resolve the component matches above to complete this change list.":!changes.length?"No differences to apply.":query?"No change matches “"+query+"”.":"Switch filter chips above to inspect other categories.";
        emptyBox.append(node("p",headingText,"ui-empty-title"),node("p",detailText));
      }
      // Warnings Validate found, explained; and the report after Execute.
      warnBox.replaceChildren();warnBox.hidden=executed||!warned?.length;
      if(warned?.length&&!executed){
        warnBox.append(node("h3",confirmArmed?"Before you execute":"To know before Execute"));
        const ul=node("ul");for(const w of warned){const li=node("li",null,"eco-w eco-w-"+w.kind);li.append(node("strong",w.text),node("span"," "+w.why));ul.append(li);}warnBox.append(ul);
      }
      reportBox.replaceChildren();reportBox.hidden=!executed;
      if(executed&&result){
        reportBox.append(node("h3","Executed: "+result.applied+" applied"+(result.failed?", "+result.failed+" failed":"")+(result.skipped?", "+result.skipped+" skipped":"")));
        const bad=result.rows.filter(r=>r.state==="failed");
        if(bad.length){const ul=node("ul");for(const r of bad.slice(0,20))ul.append(node("li",r.object+": "+r.message));reportBox.append(ul);}
        const why=node("p",null,"eco-why");why.append(...WaffleNavCommon.shortcutParts("Undo[ ({undo})] reverts the whole update. ECO file › Report changes… saves this list."));reportBox.append(why);
      }
      notes.hidden=!current?.issues.length;notesTitle.textContent=(current?.issues.length||0)+" note"+(current?.issues.length===1?"":"s")+" (not changed)";
      notesList.replaceChildren(...(current?.issues||[]).slice(0,500).map(i=>node("li",i)));
      renderDetail();
      syncTotals();
    }
    all.onchange=()=>setMany((current?.changes||[]).filter(c=>!c.ignored),all.checked);
    search.oninput=()=>{
      query=search.value.trim();
      clearTimeout(searchTimer);
      if(globalThis.WaffleQueryFilter?.looksLikeQuery?.(query)) searchTimer=setTimeout(render,90);
      else render();
    };
    source.onchange=removeBox.onchange=removeRoomsBox.onchange=compare;
    // Another board opens on its own stored scope.
    target.onchange=()=>{boardId=target.value;scope=storedChoice(boardId);populateDocs();compare();};
    roomsBox.onchange=()=>{setPref("rooms",roomsBox.checked);compare();};
    arrangeBox.onchange=()=>setPref("arrange",arrangeBox.checked);
    let offChange=null,offDoc=null,offReplace=null;
    const cleanup=()=>{
      closed=true;planToken++;diffToken++;
      clearTimeout(searchTimer);searchTimer=0;
      disposeQF?.();
      offChange?.();offChange=null;
      offDoc?.();offDoc=null;
      offReplace?.();offReplace=null;
      clearPreview();offRender?.();offRender=null;
      // The preview switched documents or selection: go back unless the update ran. The tool is
      // not modal, so only what the preview set is undone; a document or selection the user has
      // since moved to stays as it is.
      if(!executed&&H&&previewSel&&ctx.isCurrent?.()!==false){try{
        const now=H.selection?.()||[],mine=now.length===previewSel.length&&now.every(id=>previewSel.includes(id));
        if(mine){
          if(shownDoc&&startDoc&&shownDoc!==startDoc&&H.currentId()===shownDoc)H.selectDocument(startDoc);
          if(!startDoc||H.currentId()===startDoc)H.select?.(startSel);
        }
      }catch{}}
    };
    const ensureRules=()=>{if(!globalThis.WaffleRules&&globalThis.WaffleLazy?.need)WaffleLazy.need("WaffleRules").then(()=>{if(isOpen()&&!executed&&!checked)compare();},()=>{});};
    if(sctx){
      if(H?.on){
        offChange=H.on("change",detail=>{
          if(closed||executing||detail?.source==="pours")return;
          // The change list, its validation and the "what Execute will change" preview all describe
          // the design as it was: drop them, and hold Validate and Execute until a re-compare.
          if(!stale){stale=true;if(!invalidate())render();}
        });
        offDoc=H.on("document",()=>{
          if(closed)return;
          const prevSig=JSON.stringify([sheets.map(s=>[s.id,s.name]),boards.map(b=>[b.id,b.name])]);
          const p=proj();
          const nextSig=JSON.stringify([p.documents.filter(d=>d.kind==="schematic").map(s=>[s.id,s.name]),p.documents.filter(d=>d.kind==="pcb").map(b=>[b.id,b.name])]);
          if(nextSig===prevSig)return;
          const prevBoard=boardId;
          populateDocs();
          if(!sheets.length||!boards.length){sctx.close();return;}
          if(boardId!==prevBoard)compare();
        });
        offReplace=H.on("replace",detail=>{
          // Another project: the surface closes every tool. Only undo, redo and branch switches re-compare.
          if(closed||!detail?.sameProject)return;
          populateDocs();
          if(!sheets.length||!boards.length){sctx.close();return;}
          if(!executing)compare();
        });
      }
      mountReuse=(nextCtx,args)=>{
        if(closed)return;
        if(nextCtx)ctx=nextCtx;
        populateDocs();
        let needCompare=false,needRender=false;
        if(args&&typeof args.reverse==="boolean"){
          const nextDir=args.reverse?"sch":"pcb";
          if(nextDir!==direction){direction=nextDir;executed=false;needCompare=true;}
        }
        if(args?.docId&&boards.some(b=>b.id===args.docId)&&args.docId!==boardId){
          boardId=args.docId;scope=storedChoice(boardId);populateDocs();executed=false;needCompare=true;
        }
        if(settings){settings=false;needRender=true;}
        if(needCompare||stale||executed)compare();
        else if(needRender)render();
      };
      mountClose=()=>{
        mountReuse=null;mountClose=null;
        cleanup();
      };
      const content=tDoc().createDocumentFragment();
      content.append(controls,staleBox,matchBox,body,detail,warnBox,diffBox,reportBox,notes);
      const footer=tDoc().createDocumentFragment();
      footer.append(footStart,footEnd);
      compare();
      // Net class and pair directives need the rules module, which the editor loads on demand.
      ensureRules();
      return {content,footer};
    }
    // The dialog host: the same parts in one body, the board as a badge, Sync settings… (or Back to changes) and the
    // dock toggle on the head; the footer follows the page (syncFooter).
    const content=node("div",null,"eco-host");
    content.append(controls,staleBox,matchBox,body,detail,warnBox,diffBox,reportBox,notes);
    footFor=settings;
    const first=dialogActions();
    dialog=WaffleShell.dialog({title:settings?"Sync settings":direction==="sch"?"Update schematics from PCB":"Update PCB from schematics",
      frame:"banded",size:"medium",height:560,className:"eco-dialog",badges:[sub],headActions:[gear,dockBtn],
      body:[content],footStart:[ecoFileBtn],status,actions:first,onClose:cleanup});
    validate=first[1]?.button||null;run2=first[2]?.button||null;
    compare();
    // Net class and pair directives need the rules module, which the editor loads on demand.
    ensureRules();
    return dialog;
  }
  const workflows={"eco-reverse":{open:c=>open(c,{reverse:true})}};
  // Design › Sync settings… (the dialog's settings page).
  if(typeof document!=="undefined"&&globalThis.WaffleNavCommon?.ready)WaffleNavCommon.ready(h=>h.registerAction("sync-settings",()=>open(hostCtx(h),{settings:true})));
  return {open,workflows};
})();
