"use strict";
(() => {
  const A=Waffle, $=id=>document.getElementById(id);
  // The active pane's canvas and view. Split view swaps these when another pane is activated.
  let canvas=$("canvas"), view=WaffleCanvas.create(canvas);
  if(matchMedia("(max-width:620px)").matches)document.body.classList.add("hide-left","hide-right");
  const uid=A.id;
  const {el, appendPropertyRow: row, measure, button: navButton, icon} = WaffleNavCommon;
  function btn(text,act,cls) {const n=el("button",text,cls);n.type="button";if(typeof act==="function")n.onclick=act;else n.dataset.action=act;return n;}
  function inspectorButton(text,act,cls) {const n=btn(text,act,cls);return globalThis.WaffleUI?.button(n,"secondary")??n;}
  function info(text) {const node=$("status");if(node&&node.textContent!==text)node.textContent=text;}
  // i18n: the status text may be shown translated (i18n-dom.js); compare with both.
  const loadingStatus=()=>{const t=$("status")?.textContent;return t==="Loading…"||t===globalThis.WaffleI18n?.text?.("Loading…","status");};
  let project, current, defs, selected=null,tool="select",pending=null,ghostAngle=0,drag=null,chain=[],routeNet="",routeWidth=globalThis.WafflePref?.get("pcb.trackWidth",.25)||.25,layer="Top",grid=true,highlight="",hidden=new Set(),refScale=1,showUnrouted=globalThis.WafflePref?.get("pcb.showRatsnest",true)!==false,focusedPart=null,swapFootprint=null;
  let revision=0,authoredRevision=0,pointer=null,dirty=false,history=[],future=[],frame=0,openBusy=false,libraryTarget=null;
  let schematicNetHighlight=null;
  const emptyHighlightMembers={ids:new Set(),pins:[]};
  const dialog=$("library-dialog"), query=$("library-search");
  let selectedIds=new Set(),clipboard=null,paste=null,layerMode="all",activeMeanderId=null;
  let guideSession=null,guideResult=null,smartGuides=true,designatorFollow=false;
  let pcbEdit=null; // WafflePCBEdit controller (flip, lock, unions, multi-edit, Find Similar, snap, HUD)
  let layerCache=null,measureStart=null,measureEnd=null,selectionVersion=0,highlightSelectionVersion=-1;
  // Navigation modules (nav-common.js): events, render contributions and registered actions.
  const navListeners=new Map(),navRenderers=new Set(),navActions=new Map();let navVersion=0;
  // Listeners that show something (on(t,f,{frame:true})) run once in the next animation frame callback for all
  // the events of their type since the last one, before that frame paints (flushChrome brings them at once).
  const frameListeners=new Map(),framed=new Map();
  // What the views owe (flushChrome): asked by a call in the task, drawn in the frame.
  const PAINT_AFTER_VIEWS=-1;
  let viewFrame=0,viewTimer=0,viewsOwed=false,flushing=false,inViewsFrame=false,chromePanel=false,chromeTools=false,chromeReuse=true,componentsAsked=false,followAsked=false;
  let editedAsked=false,editedReuse=true,dirtyAsked=false,markAsked=false,autosaveAsked=false;
  let canvasInput=null, inputLoad=null, pendingInput=[];
  const coldContacts=new Map();
  function navEmit(t,detail){if(t==="replace"||t==="document")cancelInput();else if(t==="panes")canvasInput?.prune();for(const f of navListeners.get(t)||[])try{f(detail);}catch(e){globalThis.console?.error?.(e);}
    if(frameListeners.get(t)?.size)frameEmit(t,detail);}
  // Events of one type between two frames reach a frame listener once: with their detail when they all carry the
  // same one (the same object, or objects with the same source), else with none.
  function frameEmit(t,detail){
    if(!framed.has(t))framed.set(t,detail);
    else{const was=framed.get(t);if(was!==detail)framed.set(t,was&&detail&&typeof was==="object"&&typeof detail==="object"&&was.source===detail.source?detail:undefined);}
    viewsLater();
  }
  function navRender(d,info){let o=null;for(const f of navRenderers){let r=null;try{r=f(d,info);}catch(e){globalThis.console?.error?.(e);}if(!r)continue;o??={};for(const k in r){if(k==="overlay")(o.overlay??=[]).push(r.overlay);else o[k]=r[k];}}return o;}
  function assignSelection(ids,primary=null,keepHighlight=false){
    const netChosen=keepHighlight&&highlightSelectionVersion===selectionVersion;
    selectedIds=new Set(ids);selectionVersion++;if(netChosen)highlightSelectionVersion=selectionVersion;fieldSel=null;
    selected=selectedIds.has(primary)?primary:selectedIds.values().next().value??null;
    if(activeMeanderId&&pcb()&&!globalThis.WaffleLength?.meandersOfSelection?.(doc(),selectedIds).includes(activeMeanderId))activeMeanderId=null;
    globalThis.WaffleExtensions?.notify("selectionChanged");navEmit("selection");
  }
  function single(id){assignSelection(id?[id]:[],id);}
  let documentViews=new Map();
  // Split view. Each pane owns a canvas and a view (camera and render caches). The active
  // pane's canvas, view, document and visual state live in the editor globals; an inactive
  // pane keeps a copy of its state and re-renders only when its inputs change.
  const panes=[{canvas,stage:$("canvas-stage"),view,docId:null,state:null,version:0,sig:""}];
  // A view asks for an exact frame after a pan or zoom gesture and after deferred airwires (canvas.js).
  function paneRepaint(p, cameraMoving=false, inFrame=false){
    if(!p.view)return;
    // A superseded GPU text job must not settle the camera before its queued gesture draws.
    if(cameraMoving&&p===activePane&&activeDirty&&frame&&viewportVisible&&!homeFit&&!p.covered&&!in3D(p))return;
    p.version++;if(p.covered)return;
    if(p===activePane){activeDirty=true;prepareDraw();}
    if(!inFrame)schedule();
  }
  view.onRepaint?.(cameraMoving=>paneRepaint(panes[0],cameraMoving));
  let activePane=panes[0],splitState=null;
  function paneCoverage(c,covered){
    const p=panes.find(p=>p.canvas===c);
    if(!p||!!p.covered===covered)return;
    p.covered=covered;
    if(!covered){paneRepaint(p);navEmit("pane-revealed");return;}
    pendingInput=pendingInput.filter(q=>q.p!==p);
    for(const [id,owner] of coldContacts)if(owner===p)coldContacts.delete(id);
    canvasInput?.prune();
    globalThis.WaffleCamera?.takeCamera?.(p.view);
    p.view.pausePaint?.();
  }
  const splitKey="atrium-split-v1";
  let homeFit=null,openFit=null;
  // A pane whose size changed with nothing else (a dock or split sash, the window, a panel shown or hidden)
  // draws a retained frame: the view keeps its centre, so the renderers move the pixels they hold, paint
  // what a larger pane uncovers, and draw the exact frame once the size has rested (as after a pan).
  function paneResized(p,rect){
    const quiet=p.size?.width&&p.size.height&&(p===activePane?!activeDirty:p.sig===otherSig(p));
    p.size={width:rect.width,height:rect.height};p.view?.resized?.(rect);
    if(quiet)p.view?.moving?.();
    p.version++;if(p===activePane)activeDirty=true;
  }
  // A pane that changes size (a dock or split sash, a panel opening, the window) is redrawn in this
  // same frame: the observer runs after layout and before paint, so the canvas never shows a stretched,
  // cleared or stale bitmap, or a void beside it, for one frame.
  const paneObserver=new ResizeObserver(entries=>{
    let sized=false;
    for(const e of entries||[]){
      const p=panes.find(q=>q.canvas===e.target);if(!p)continue;
      const w=e.contentRect.width,h=e.contentRect.height;
      p.view?.placed?.(p.canvas.offsetLeft,p.canvas.offsetTop);
      if(p.size?.width===w&&p.size.height===h)continue; // this frame's paint already measured and drew it
      paneResized(p,e.contentRect);
      if(homeFit&&p===panes[0]&&e.contentRect.width&&e.contentRect.height){
        const target=homeFit;homeFit=null;
        if(p===activePane&&doc()===target&&starter)fit(e.contentRect);
      }
      if(!p.covered)sized=true;
    }
    if(!sized)return;
    if(viewportVisible&&!homeFit){if(frame){cancelAnimationFrame(frame);frame=0;}paintFrame();}else schedule();
  });
  const otherPane=()=>panes[1]?(activePane===panes[0]?panes[1]:panes[0]):null;
  const docById=id=>folder()?.loadedDocument(id)||project.documents.find(d=>d.id===id);
  function invalidateViews(d,items){for(const p of panes)if(p.view&&(p===activePane||p.docId===d.id))p.view.invalidate(d,items);}
  // Selection follows component links across a schematic and its board.
  function linkedIds(target,source,ids){
    if(target===source)return [...ids];
    const base=l=>l.split("@")[0],links=new Set();for(const i of source.items)if(i.link&&ids.has(i.id))links.add(base(i.link));
    return links.size?target.items.filter(i=>i.link&&links.has(base(i.link))).map(i=>i.id):[];
  }
  const otherSig=p=>[revision,p.docId,highlight,showUnrouted,grid,selectionVersion,p.version,navVersion].join("|");
  function renderOther(trace){
    const p=otherPane(),d=p&&!p.covered&&docById(p.docId);if(!d)return;
    const same=d===doc(),sig=otherSig(p);
    if(!same&&sig===p.sig)return;
    p.sig=sig;
    const st=p.state,ids=same?selectedIds:new Set(linkedIds(d,doc(),selectedIds));
    const schematicHighlightIds=schematicHighlight(d)?.ids;
    const netByWire=d.kind!=="pcb"&&highlight&&!schematicHighlightIds?nets(d).byWire:undefined;
    const opts={hidden:st.hidden,layer:st.layer,layerMode:st.layerMode,grid,selected:same?selected:ids.values().next().value??null,selectedIds:ids,highlight,showUnrouted,
      transientGeometry:same&&!!drag?.before,routing:false,width:routeWidth,netByWire,schematicHighlightIds,...navRender(d,{active:false,same}),editorPane:true};
    const started=trace?performance.now():0;
    p.view.render(d,defs,opts,p.size);
    if(trace&&p.size?.width&&p.size.height)trace.draw(p.canvas,started,performance.now());
  }
  function activatePane(p){
    if(!p?.view||p===activePane)return;
    if(drag)endDrag(true);
    const prev=activePane,oldDoc=doc(),oldIds=new Set(selectedIds);
    rememberDocumentView();
    prev.docId=current;prev.state={refScale,hidden,layer,layerMode};prev.version++;
    resetTools();
    activePane=p;view=p.view;canvas=p.canvas;current=p.docId;
    ({refScale,hidden,layer,layerMode}=p.state);layerCache=null;
    const d=doc();assignSelection(linkedIds(d,oldDoc,oldIds));globalThis.WaffleExtensions?.notify("activeDocumentChanged");
    p.stage.append($("tools"));
    refresh();navEmit("document");
  }
  function counterpart(){
    const d=doc(),kind=d.kind==="pcb"?"schematic":"pcb";
    return A.preferredDocument(project,kind,null)?.id||folder()?.documents().find(x=>x.kind===kind)?.id||project.documents.find(x=>x!==d)?.id||d.id;
  }
  function saveSplit(){
    const split=splitState?{...splitState,doc:otherPane()?.docId}:null;
    if(folder())folder().setView({split});
    else try{globalThis.sessionStorage?.setItem(splitKey,JSON.stringify(split));}catch{}
  }
  function clampRatio(r){return Math.min(.9,Math.max(.1,Number.isFinite(r)?r:.5));}
  function applySplitLayout(){
    const host=$("editor-panes"),second=panes[1];
    host?.classList.toggle("is-split",!!second);host?.classList.toggle("split-down",splitState?.orientation==="down");
    const first=panes[0].stage;
    first.style.flex="";
    if(second){
      const ratio=splitState.ratio, basis=`round(nearest,calc((100% - var(--s-2)) * ${ratio}),1px)`;
      if(globalThis.CSS?.supports?.("flex-basis","round(nearest,100%,1px)")){
        first.style.flex="0 1 "+basis;
        second.stage.style.flex="1 1 0px";
      }else{
        first.style.flex=ratio+" 1 0px";
        second.stage.style.flex=(1-ratio)+" 1 0px";
      }
      const sash=$("canvas-sash");sash.setAttribute("aria-orientation",splitState.orientation==="down"?"horizontal":"vertical");
      sash.setAttribute("aria-valuenow",String(Math.round(splitState.ratio*100)));
    }
  }
  function bindSash(sash){
    const host=$("editor-panes"),stacked=()=>getComputedStyle(host).flexDirection==="column";
    sash.addEventListener("pointerdown",e=>{
      if(e.button!==0)return;e.preventDefault();sash.classList.add("is-dragging");
      let last=null,raf=0;
      const apply=()=>{
        raf=0;const ev=last;if(!ev||!splitState)return;last=null;
        const b=host.getBoundingClientRect(),down=stacked(),size=down?b.height:b.width,min=down?120:240;
        const at=(down?ev.clientY-b.top:ev.clientX-b.left)/size;
        splitState.ratio=size>2*min+4?Math.min(1-min/size,Math.max(min/size,at)):.5;applySplitLayout();
      };
      // One layout per frame; the panes then redraw in that frame (paneObserver).
      const follow=ev=>{last={clientX:ev.clientX,clientY:ev.clientY};if(!raf)raf=requestAnimationFrame(apply);};
      // It ends with its capture (released, cancelled or taken), never on a later hover.
      globalThis.WafflePointerDrag.follow(sash,e,{move:follow,end:()=>{if(raf)cancelAnimationFrame(raf);apply();sash.classList.remove("is-dragging");saveSplit();}});
    });
    sash.addEventListener("dblclick",()=>{splitState.ratio=.5;applySplitLayout();saveSplit();});
    sash.addEventListener("keydown",e=>{
      const down=stacked(),step=({ArrowLeft:-1,ArrowRight:1,ArrowUp:-1,ArrowDown:1})[e.key];
      if(!step||(down!==(e.key==="ArrowUp"||e.key==="ArrowDown")))return;
      e.preventDefault();e.stopPropagation();splitState.ratio=clampRatio(splitState.ratio+step*.02);applySplitLayout();saveSplit();
    });
  }
  function openSplit(orientation="right",docId=null,{focus=true,ratio,refit=true,quiet=false,savedView=null,savedState=null}={}){
    const session=folder(), requested=docId||counterpart();
    if(session?.getDocumentRef(requested)&&!docById(requested)){
      return session.ensureDocument(requested,{purpose:"view"}).then(()=>folder()===session&&openSplit(orientation,requested,{focus,ratio,refit,quiet,savedView,savedState}),e=>info(e.message));
    }
    if(panes[1]){
      splitState.orientation=orientation;if(ratio!==undefined)splitState.ratio=clampRatio(ratio);applySplitLayout();
      if(docId&&focus){const p=panes[1];if(activePane!==p)activatePane(p);selectDocument(docId);}
      else if(docId)showInOther(docId);
      saveSplit();syncSplit();return;
    }
    const host=$("editor-panes");if(!host)return;
    const id=docById(docId)?docId:counterpart(),d=docById(id);
    const stage=el("div",null,"split-pane"),c=el("canvas",null,"ui-viewport"),sash=el("div",null,"split-sash");
    stage.id="canvas-stage-2";stage.setAttribute("role","region");
    c.id="canvas-2";c.dataset.interaction="design";c.tabIndex=0;c.setAttribute("aria-label","Second design canvas");stage.append(c);
    sash.id="canvas-sash";sash.tabIndex=0;sash.setAttribute("role","separator");sash.setAttribute("aria-label","Resize split editor");
    sash.setAttribute("aria-valuemin","10");sash.setAttribute("aria-valuemax","90");
    host.append(sash,stage);
    const saved=documentViews.get(id), paneState=savedState||saved;
    const p={canvas:c,stage,view:WaffleCanvas.create(c),docId:id,version:0,sig:"",
      state:paneState?{refScale:paneState.refScale,hidden:new Set(paneState.hidden),layer:paneState.layer,layerMode:paneState.layerMode}:{refScale:1,hidden:new Set(),layer:"Top",layerMode:"all"}};
    panes.push(p);p.view.saveWritePending?.(folderPending||folderSaving);p.view.onRepaint?.(cameraMoving=>paneRepaint(p,cameraMoving));splitState={orientation,ratio:clampRatio(ratio)};applySplitLayout();
    bindCanvas(c);bindSash(sash);paneObserver.observe(c);
    // The new pane is narrower than the canvas any saved camera came from: fit it unless restoring a split.
    const camView=savedView||saved?.view;
    if(!refit&&camView){p.view.restoreCamera(camView);}
    else{p.view.fit(d,defs);p.state.refScale=p.view.scale()||1;}
    /* chords-refit */if(refit&&activePane===panes[0])fit();
    if(focus){activatePane(p);canvas.focus();}else{refresh();navEmit("panes");}
    saveSplit();if(!quiet)info("Split "+(orientation==="down"?"down":"right")+" · "+d.name);
  }
  function closeSplit(quiet=false,remember=true){
    const p=panes[1];if(!p)return;
    if(drag)endDrag(true);
    const first=panes[0];
    if(activePane===p){
      // Keep the document being worked on: the primary pane adopts it and its camera.
      if(first.state)documentViews.set(first.docId,{view:first.view.camera(),...first.state});
      const cam=view.camera();resetTools();
      activePane=first;view=first.view;canvas=first.canvas;first.docId=current;view.restoreCamera(cam);
      first.stage.append($("tools"));
    }else if(docById(p.docId))documentViews.set(p.docId,{view:p.view.camera(),...p.state});
    paneObserver.unobserve?.(p.canvas);globalThis.WaffleCanvasGPU?.release?.(p.view.internals());p.view.dispose();p.stage.remove();$("canvas-sash")?.remove();
    p.view=null;panes.length=1;splitState=null;applySplitLayout();
    for(const n of document.querySelectorAll(".pane-caption"))n.remove();
    if(remember)saveSplit();
    if(!quiet){refresh();canvas.focus();info("Split closed");}navEmit("panes");
  }
  function validatePanes(){
    const other=otherPane();
    if(other&&!docById(other.docId))closeSplit(true);
  }
  function restoreSplit(){
    let saved=null;try{saved=JSON.parse(globalThis.sessionStorage?.getItem(splitKey)||"null");}catch{}
    if(saved&&docById(saved.doc))openSplit(saved.orientation==="down"?"down":"right",saved.doc,{focus:false,ratio:saved.ratio});
  }
  const shortcutBinding=(action,kind=doc()?.kind)=>globalThis.WaffleKeymap?.hintKey(action,kind);
  function chromeAttribute(node,name,value){if(node.getAttribute(name)!==value)node.setAttribute(name,value);}
  function chromeFlag(node,name,value){if(node[name]!==value)node[name]=value;}
  const actionSelector=actions=>actions.map(action=>'[data-action="'+action+'"]').join(",");
  let toolControls,checkedMenuControls;
  // The controls a selector names. The document is asked once, and again only after an element carrying one
  // of the actions has joined or left it: the same list back means the same controls as last time.
  const controlLists=new Map(),controlActions=new Set();let controlsStale=true,controlWatch=null,controlSeen=null;
  function controlsOf(selector){
    if(!controlLists.has(selector))for(const m of selector.matchAll(/data-action="([^"]+)"/g))controlActions.add(m[1]);
    if(!controlWatch&&typeof MutationObserver!=="undefined"){
      const carries=nodes=>{for(const n of nodes){if(n.nodeType!==1)continue;if(controlActions.has(n.dataset.action))return true;
        for(const m of n.querySelectorAll("[data-action]"))if(controlActions.has(m.dataset.action))return true;}return false;};
      controlSeen=records=>{if(!controlsStale)for(const r of records)if(r.type==="attributes"||carries(r.addedNodes)||carries(r.removedNodes)){controlsStale=true;break;}};
      controlWatch=new MutationObserver(controlSeen);
      controlWatch.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:["data-action"]});
    }
    if(controlWatch)controlSeen(controlWatch.takeRecords());else controlsStale=true;
    if(controlsStale){controlLists.clear();controlsStale=false;}
    let list=controlLists.get(selector);
    if(!list)controlLists.set(selector,list=[...document.querySelectorAll(selector)]);
    return list;
  }
  function syncSplitTitles(force=false){
    const isSplit=!!panes[1],kind=doc().kind;
    if(!force&&lastSplitTitleKind===kind&&lastSplitTitleState===isSplit)return;
    lastSplitTitleKind=kind;lastSplitTitleState=isSplit;
    const C=globalThis.WaffleNavCommon;
    const toggle=document.querySelector('.editor-tabbar [data-action="split-toggle"]');
    if(toggle){
      const label=isSplit?"Close split":"Split editor right";
      C?.shortcutTitle(toggle,label,shortcutBinding("split-toggle",kind));
      toggle.setAttribute("aria-label",label);
    }
    const counterpart=pcb()?"Split with Schematic":"Split with Board";
    const label=globalThis.WaffleI18n?.text?.(counterpart,"menu")??counterpart;
    for(const n of document.querySelectorAll('[data-action="split-counterpart"]')){
      if(n.getAttribute("role")==="menuitem"){
        if(n.textContent!==label)n.textContent=label;
      }else{
        C?.shortcutTitle(n,label,shortcutBinding("split-counterpart",kind));
        n.setAttribute("aria-label",label);
      }
    }
  }
  let lastSplitTitleKind,lastSplitTitleState;
  function syncSplit(){
    const second=panes[1],other=otherPane(),toggle=document.querySelector('.editor-tabbar [data-action="split-toggle"]');
    if(toggle)chromeAttribute(toggle,"aria-pressed",String(!!second));
    syncSplitTitles();
    for(const n of document.querySelectorAll('[data-action="split-close"]'))chromeFlag(n,"disabled",!second);
    for(const t of document.querySelectorAll("#document-tabs [data-tab]")){
      const inOther=other&&t.dataset.tab===other.docId&&t.dataset.tab!==current;
      if(inOther&&t.dataset.pane!=="other")t.dataset.pane="other";
      if(!inOther&&t.dataset.pane)delete t.dataset.pane;
    }
    for(const p of panes){
      p.stage.classList.toggle("is-active",!!second&&p===activePane);
      let cap=[...p.stage.children].find(n=>n.classList.contains("pane-caption"));
      if(!second){cap?.remove();continue;}
      const d=docById(p===activePane?current:p.docId);
      if(!cap){cap=el("div",null,"pane-caption");cap.setAttribute("aria-hidden","true");cap.append(el("i"),el("span"));p.stage.append(cap);}
      const name=d?.name||"";
      if(cap.lastChild.textContent!==name)cap.lastChild.textContent=name;
      if(cap.title!==name)cap.title=name;
      if(p!==first())chromeAttribute(p.stage,"aria-label",(name||"Design")+" (second view)");
    }
    /* chords-tabs */const T=globalThis.WaffleSplitTabs;if(T)T.sync();else if(second)globalThis.WaffleLazy?.need?.("WaffleSplitTabs").then(()=>syncSplit(),()=>{});
    /* split-follow */const F=globalThis.WaffleSplitFollow;if(F)F.sync();else if(second)globalThis.WaffleLazy?.need?.("WaffleSplitFollow").then(()=>syncSplit(),()=>{});
  }
  const first=()=>panes[0];
  let tabDropInstalled=false;
  function installTabDrop(){
    if(tabDropInstalled || !globalThis.WaffleTabDrop)return;
    WaffleTabDrop.install({panes,docById,activatePane,selectDocument,openSplit,showInOther,info,el,
      splitState:()=>splitState,activePane:()=>activePane,current:()=>current,canvas:()=>canvas});
    tabDropInstalled=true;
  }
  let starter=true;
  if(!project)project=A.project("Untitled",WaffleParts.catalogue);
  current=starter?project.documents[0].id:A.preferredDocument(project,"pcb")?.id||project.documents[0].id;
  // Multi-project workspace: one window holds several open projects, each with its own documents,
  // undo history, autosave slot, camera views, split layout and file/folder session.
  const workspaceProjects=[];
  let activeEntry=null;
  function makeProjectEntry(p,docId,o={}){
    return {
      id:uid(),project:p,current:docId,starter:!!o.starter,dirty:!!o.dirty,
      revision:o.revision||0,authoredRevision:o.authoredRevision||0,
      fileSession:o.fileSession||{},documentViews:o.documentViews||new Map(),
      hidden:o.hidden||new Set(),layer:o.layer||"Top",layerMode:o.layerMode||"all",refScale:o.refScale||1,
      selected:null,selectedIds:new Set(),history:o.history||[],future:o.future||[],
      undoState:null,autosaveState:null,split:null
    };
  }
  activeEntry=makeProjectEntry(project,current,{starter,documentViews});
  workspaceProjects.push(activeEntry);
  function syncActiveEntry(){
    if(!activeEntry)return;
    activeEntry.project=project;activeEntry.current=current;activeEntry.starter=starter;
    activeEntry.dirty=dirty;activeEntry.revision=revision;activeEntry.authoredRevision=authoredRevision;
    activeEntry.fileSession=fileSession;activeEntry.documentViews=documentViews;
    activeEntry.hidden=hidden;activeEntry.layer=layer;activeEntry.layerMode=layerMode;
    activeEntry.refScale=refScale;activeEntry.selected=selected;activeEntry.selectedIds=new Set(selectedIds);
    activeEntry.history=history;activeEntry.future=future;
  }
  const isNativeFolderSession=s=>!!(s?.folder&&s.nativeHost);
  const isNativeImportSession=s=>!!(s?.imported&&globalThis.WaffleHost);
  const hasNativeFolder=()=>workspaceProjects.some(e=>isNativeFolderSession(e.fileSession));
  const hasOtherNativeFolder=(exclude=activeEntry)=>workspaceProjects.some(e=>e!==exclude&&isNativeFolderSession(e.fileSession));
  const hasNativeBindings=()=>workspaceProjects.some(e=>isNativeFolderSession(e.fileSession)||isNativeImportSession(e.fileSession));
  const hasOtherNativeBindings=(exclude=activeEntry)=>workspaceProjects.some(e=>e!==exclude&&(isNativeFolderSession(e.fileSession)||isNativeImportSession(e.fileSession)));
  const entryDirty=e=>e===activeEntry?!!dirty:!!(e.fileSession?.folder?e.fileSession.folder.dirty:e.dirty);
  const hasAnyDirty=()=>workspaceProjects.some(entryDirty);
  function syncHostDirty(){
    const anyDirty=hasAnyDirty();
    const titleName=starter&&workspaceProjects.length===1?null:project.name;
    globalThis.WaffleHost?.setDirty?.(anyDirty,titleName);
  }
  function notifyGitBindingChanged(fromSave=false){
    if(typeof CustomEvent==="function")globalThis.dispatchEvent?.(new CustomEvent("atrium-git-binding",{detail:{fromSave}}));
  }
  function findProjectEntry(target){
    if(!target)return null;
    return workspaceProjects.find(e=>e===target||e.id===target||e.project===target)
      || workspaceProjects.find(e=>e.project?.id===target) || null;
  }
  function explorerProjects(){
    syncActiveEntry();
    return workspaceProjects.map(e=>({
      id:e.id,project:e.project,name:e.project.name||"Untitled",dirty:entryDirty(e),active:e===activeEntry,
      starter:!!e.starter,currentId:e.current,revision:e.revision,
      refs:e.fileSession?.folder?FUI()?.explorerDocuments?.(e.fileSession.folder):null
    }));
  }
  function enterNewProjectEntry(nextEntry,{verifiedProject=null}={}){
    parkActiveProject();
    workspaceProjects.push(nextEntry);activeEntry=nextEntry;
    fileSession=nextEntry.fileSession;documentViews=nextEntry.documentViews;
    history=nextEntry.history;future=nextEntry.future;
    hidden=nextEntry.hidden;layer=nextEntry.layer;layerMode=nextEntry.layerMode;refScale=nextEntry.refScale;
    revision=nextEntry.revision;authoredRevision=nextEntry.authoredRevision;
    routeCorridor=null;
    resetHistory(verifiedProject);
  }
  function parkActiveProject(){
    if(drag)endDrag(true);
    rememberDocumentView();
    const splitTabs=globalThis.WaffleSplitTabs?.captureState?.()||null;
    const clonePaneState=s=>s?{refScale:s.refScale,hidden:new Set(s.hidden),layer:s.layer,layerMode:s.layerMode}:null;
    const livePaneState=()=>({refScale,hidden:new Set(hidden),layer,layerMode});
    activeEntry.split=splitState&&panes[1]?{
      orientation:splitState.orientation,ratio:splitState.ratio,
      primary:panes[0]===activePane?current:panes[0].docId,
      secondary:panes[1]===activePane?current:panes[1].docId,
      primaryView:panes[0].view?.camera?.()||null,
      secondaryView:panes[1].view?.camera?.()||null,
      primaryState:panes[0]===activePane?livePaneState():clonePaneState(panes[0].state),
      secondaryState:panes[1]===activePane?livePaneState():clonePaneState(panes[1].state),
      activePaneIndex:activePane===panes[1]?1:0,
      tabs:splitTabs
    }:null;
    closeSplit(true,false);
    syncActiveEntry();
    folder()?.setParked?.(true);
    globalThis.WaffleForeignDrafts?.park?.(navHost);
    activeEntry.undoState=(UNDO||=globalThis.WaffleUndoStore)?.park?.(project)??null;
    scheduleAutosave();activeEntry.autosaveState=globalThis.WaffleAutosave?.park?.()??null;
    setFolderPending(false);setFolderSaving(false);
    lockRevert=null;scopeCheckpoint=false;
  }
  function releaseProjectEntry(entry){
    if(!entry)return;
    entry.fileSession?.imported?.operation?.controller?.abort?.();
    entry.project=null;entry.undoState=null;entry.autosaveState=null;entry.split=null;
    entry.history=[];entry.future=[];entry.selected=null;entry.selectedIds=new Set();
    entry.documentViews?.clear?.();entry.fileSession={};
  }
  function restoreProjectEntry(entry){
    const prevProject=project;
    globalThis.WafflePCBLayerBar?.release($("layer-tabs"));
    for(const pane of panes){pane.view?.invalidate?.();if(pane.view)globalThis.WaffleCanvasGPU?.release?.(pane.view.internals());}
    activeEntry=entry;
    const savedSplit=entry.split;entry.split=null;
    const savedSelected=entry.selected,savedSelectedIds=[...(entry.selectedIds||[])];
    const restoreSplitValid=!!(savedSplit&&entry.project.documents.some(d=>d.id===savedSplit.primary)&&entry.project.documents.some(d=>d.id===savedSplit.secondary));
    project=entry.project;current=restoreSplitValid?savedSplit.primary:entry.current;starter=entry.starter;
    revision=entry.revision;authoredRevision=entry.authoredRevision;
    fileSession=entry.fileSession;documentViews=entry.documentViews;
    history=entry.history;future=entry.future;lockRevert=null;scopeCheckpoint=false;routeCorridor=null;
    const primarySaved=restoreSplitValid?savedSplit.primaryState||null:null;
    hidden=primarySaved?new Set(primarySaved.hidden):entry.hidden;
    layer=primarySaved?primarySaved.layer:entry.layer;
    layerMode=primarySaved?primarySaved.layerMode:entry.layerMode;
    refScale=primarySaved?primarySaved.refScale:entry.refScale;
    const restoredDirty=folder()?folder().dirty:entry.dirty;
    dirty=restoredDirty;activeEntry.dirty=restoredDirty;
    refreshDefs(true);
    (UNDO||=globalThis.WaffleUndoStore)?.resume?.(entry.undoState,folder()&&!restoredDirty?project:null);
    entry.undoState=null;
    folder()?.setParked?.(false);
    globalThis.WaffleAutosave?.resume?.(entry.autosaveState);
    entry.autosaveState=null;
    if(fileSession.imported){
      const s=fileSession.imported, H=globalThis.WaffleHost;
      if(s.sourceFile&&H?.isImportBound?.(s.sourceFile)){/* native source session still bound */}
      else if(H?.bindRestoredImportSave){
        if(s.sourceFile){s.restored=true;s.sourceFile=null;}
        H.bindRestoredImportSave({id:s.id,sourceKey:s.sourceKey,format:s.translator});
      }
    }
    navEmit("replace",prevProject===project?{sameProject:true}:{switched:true});
    globalThis.WaffleMessages?.clear?.(null,{replacement:true});
    highlight="";schematicNetHighlight=null;layerCache=null;resetTools();
    const restoreSelection=()=>{
      const have=new Set(doc().items.map(i=>i.id));
      assignSelection(savedSelectedIds.filter(id=>have.has(id)),savedSelected);
    };
    const deferSelection=restoreSplitValid&&savedSplit.activePaneIndex===1;
    if(deferSelection)assignSelection([]);else restoreSelection();
    dirtyState(restoredDirty,true);
    let hadView=false;
    if(restoreSplitValid&&savedSplit.primaryView){view.restoreCamera(savedSplit.primaryView);hadView=true;}
    else hadView=restoreDocumentView(false);
    refresh();
    if(!hadView)fit();
    if(restoreSplitValid){
      globalThis.WaffleSplitTabs?.restoreState?.(savedSplit.tabs);
      openSplit(savedSplit.orientation,savedSplit.secondary,{focus:false,ratio:savedSplit.ratio,refit:false,quiet:true,savedView:savedSplit.secondaryView,savedState:savedSplit.secondaryState});
      if(savedSplit.activePaneIndex===1&&panes[1]){activatePane(panes[1]);restoreSelection();selectComponent();inspect();syncTools();draw();}
    }
    importSessionChanged();
    notifyGitBindingChanged(false);
    globalThis.WaffleExtensions?.notify("documentChanged");
    globalThis.WaffleExtensions?.notify("activeDocumentChanged");
  }
  async function activateProject(target,o={}){
    const entry=findProjectEntry(target);
    if(!entry)return false;
    const finishDoc=async ()=>{
      if(o.docId&&o.docId!==current){
        if(o.fromExplorer)await selectExplorerDocument(o.docId);
        else await selectDocument(o.docId);
      }else if(o.fromExplorer&&matchMedia("(max-width:620px)").matches){
        document.body.classList.add("hide-left");syncTools();canvas.focus();
      }
    };
    if(entry===activeEntry){
      await finishDoc();
      return true;
    }
    const t=leave({reason:"activate",settled:true});
    try{
      if(!await t.ask())return false;
      const L=globalThis.WaffleLazy,readers=L?.boardRenderers(entry.project)||[];
      if(entry.project.rules!=null&&!globalThis.WaffleDesignQueryRecord)readers.push("WaffleDesignQueryRecord");
      await Promise.all([readers.length&&L?.need(readers),prepareWorkbench(entry.project,{starterView:entry.starter})]);
      if(!t.current()||!workspaceProjects.includes(entry)||!await t.ready()||!workspaceProjects.includes(entry))return false;
      if(entry===activeEntry){t.commit();await finishDoc();return true;}
      parkActiveProject();
      restoreProjectEntry(entry);
      t.commit();
      await finishDoc();
      return true;
    }finally{t.cancel();}
  }
  function cycleProject(step){
    if(workspaceProjects.length<2){info("Only one project is open.");return Promise.resolve(false);}
    const idx=workspaceProjects.indexOf(activeEntry);
    const next=workspaceProjects[(idx+step+workspaceProjects.length)%workspaceProjects.length];
    return activateProject(next.id);
  }
  let pendingNativeClose=Promise.resolve();
  function trackNativeClose(hadNative,closing){
    if(!hadNative)return closing;
    const clear=()=>{if(!hasNativeBindings())globalThis.WaffleHost?.clearProjectPath?.();};
    if(!closing?.then){clear();return closing;}
    const settled=closing.then(clear,clear);
    pendingNativeClose=pendingNativeClose.then(()=>settled,()=>settled);
    return settled;
  }
  function closeOtherEntry(entry,o={}){
    if(!entry||entry===activeEntry||workspaceProjects.length<2)return false;
    const idx=workspaceProjects.indexOf(entry);
    if(idx<0)return false;
    const closedImport=entry.fileSession?.imported||null;
    const hadNative=isNativeFolderSession(entry.fileSession)||isNativeImportSession(entry.fileSession);
    const closing=entry.fileSession?.close?.();
    workspaceProjects.splice(idx,1);
    releaseProjectEntry(entry);
    if(closedImport)globalThis.WaffleForeignDrafts?.release?.(closedImport);
    const settled=trackNativeClose(hadNative,closing);
    syncHostDirty();
    renderExplorer();
    return o.closingPromise?settled:true;
  }
  function detachActiveEntry(o={}){
    if(workspaceProjects.length<2)return false;
    const old=activeEntry,idx=workspaceProjects.indexOf(old);
    const next=workspaceProjects[idx+1]||workspaceProjects[idx-1];
    if(!next)return false;
    if(drag)endDrag(true);
    closeSplit(true,false);
    const hadNative=isNativeFolderSession(fileSession)||isNativeImportSession(fileSession);
    const closing=fileSession.close?.();setFolderPending(false);setFolderSaving(false);
    resetHistory();
    workspaceProjects.splice(idx,1);
    releaseProjectEntry(old);
    trackNativeClose(hadNative,closing);
    restoreProjectEntry(next);
    return true;
  }
  let lengthSession=null,lengthPointer=null,lengthPrefs={style:"accordion"};
  // PCB interactive router (WaffleRouter / WaffleDiffPair). Schematic wires keep the chain code.
  let fencePreview=null;   // WaffleViaFence preview overlay while the Via Fencing panel is open
  let routeFromNet=null,routeSession=null,routePreview=null,routePointer=null,routeArm=null,routeCornerOverride=null,routeModeOverride=null,routePrefs={},routeWidthSet=false,clickCtrl=false;
  // Route in Corridor (route-feel.js corridorOf): later single-track routes on this board stay inside a room or closed
  // shape. Editor session state, not saved; kept by reference ({docId, room | item}) so edits to the shape follow.
  let routeCorridor=null;
  const corridorHere=()=>!!routeCorridor&&routeCorridor.docId===doc()?.id;
  const corridorNow=()=>{const c=routeCorridor;if(!corridorHere()||!globalThis.WaffleRouteFeel)return null;const r=WaffleRouteFeel.corridorOf(doc(),c.room?{room:c.room}:{ids:[c.item]});return r.points?r:null;};
  // Its room deleted, or its shape deleted or no longer closed: the corridor goes, and the status says so once.
  function corridorLost(){if(!corridorHere()||!globalThis.WaffleRouteFeel||corridorNow())return false;const room=!!routeCorridor.room;routeCorridor=null;syncChecks();draw();
    info(room?"The corridor's room was deleted; routing is no longer confined.":"The corridor's shape was deleted or is no longer closed; routing is no longer confined.");return true;}
  for(const t of ["change","replace"]){if(!navListeners.has(t))navListeners.set(t,new Set());navListeners.get(t).add(()=>corridorLost());}
  // Dynamic re-route on component drag (WaffleRouter.dragSession) and tabbed-routing defaults.
  let dragPreview=null,dragPrefs={enabled:true,maxConnections:32};
  // Part text (sch-fields.js): a sheet field (Designator, Comment, visible parameter) that is selected or under
  // the pointer, and a press on part text on a sheet or a board, which moves that text and not the part.
  var fieldSel=null,fieldHover=null;
  const SF=()=>globalThis.WaffleSchFields;
  function fieldFocus(){
    const t=drag?.kind==="text"&&drag.t.key&&drag.t;
    return pcb()?null:t?{id:t.item.id,key:t.key,mode:"drag"}:fieldSel?{...fieldSel,mode:"selected"}:fieldHover&&tool==="select"&&!drag?{...fieldHover,mode:"hover"}:null;
  }
  function textAt(p){
    const d=doc();
    if(d.kind!=="schematic"&&d.kind!=="pcb")return null;
    if(!SF())globalThis.WaffleLazy?.need?.("WaffleSchFields").catch(()=>{});
    return tool==="select"?SF()?.pick(view,d,defs,p,{...lineOpts(),selectable:i=>selectable(i)}):null;
  }
  const routing=()=>tool==="route"||tool==="route-diffpair";
  const useRouter=()=>pcb()&&routing()&&!!globalThis.WaffleRouter;
  let movingObject=null,keyboardPoint=false,routeStops=[],routeMode="",reverseBend=false,shortcutStatus="",wireAtCursor=false;
  const doc=()=>docById(current)||project.documents[0];
  const documentItems=d=>globalThis.WaffleUndoStore?.documentItems?.(d,project);
  // The selected object, from the journal's index of the document when it has one (it is withheld
  // while an edit is unrecorded); else by reading the list.
  const active=()=>{if(selected==null)return undefined;const d=doc();return documentItems(d)?.byId.get(selected)??d.items.find(i=>i.id===selected);};
  const pcb=()=>doc().kind==="pcb";
  const screen=(e,c=canvas)=>{const b=c.getBoundingClientRect();return [e.clientX-b.left,e.clientY-b.top];};
  const round=n=>Number(n.toFixed(4));
  // Units are a display and entry concern; the model stays in millimetres.
  const U=A.units,unit=()=>U.normal(project.units),len=(mm,digits)=>U.format(mm,unit(),digits),unitLabel=name=>name+" ("+unit()+")";
  const coordX=$("coord-x"),coordY=$("coord-y"),coordinatePrecision={fixed:true};
  // The readout shows the last point in the next frame, once for all the moves before it.
  let coordsDue=false,coordsAt=null;
  function showCoords(p){
    coordsAt=p;
    if(coordsDue)return;
    coordsDue=true;
    requestAnimationFrame(()=>{coordsDue=false;writeCoords(coordsAt);});
  }
  function writeCoords(p){
    coordsAt=p;
    if(p&&globalThis.WaffleBoardShape&&pcb())p=WaffleBoardShape.toUser(doc(),p);
    const u=unit(),mm=u==="mm",digits=mm?2:1,precision=mm?coordinatePrecision:undefined;
    const x=p?U.format(p[0],u,digits,precision):"—",y=p?U.format(p[1],u,digits,precision):"—";
    if(coordX&&coordX.textContent!==x)coordX.textContent=x;
    if(coordY&&coordY.textContent!==y)coordY.textContent=y;
  }
  function syncUnits(){
    const label=$("unit-toggle-label"), I=globalThis.WaffleI18n;
    if(label){
      const key=unit()==="mil"?"status.switch_to_mm":"status.switch_to_mil";
      const text=I?.t(key)??(unit()==="mil"?"Switch to mm":"Switch to mil");
      if(label.textContent!==text)label.textContent=text;
    }
  }
  function toggleUnits(){
    const next=unit()==="mil"?"mm":"mil";
    if(next==="mil")project.units="mil";else delete project.units;
    // (Every readout changes its unit: they are brought up to date with the status line that names the new one.)
    change({touched:{fields:["units"]}});flushChrome();if(pointer)writeCoords(pointer);
    info("Units "+(next==="mil"?"mils":"millimetres")+" · "+gridText());
  }
  const gridText=()=>"Snap grid "+len(doc().grid);
  const overview=()=>pcb()?"Board layout":"Schematic";
  const propLabel={frame:"Frame",...(globalThis.WaffleSchObjects?.LABELS||{}),part:"Component",wire:"Wire",track:"Track",via:"Via",pad:"Pad",label:"Text",netlabel:"Net label",junction:"Junction",graphic:"Graphic"};
  const lineOpts=()=>({hidden,layer,layerMode,grid,selected,selectedIds,highlight,showUnrouted,transientGeometry:!!drag?.before,routing:routing()||tool==="via",width:routeWidth,
    ...(!pcb()&&globalThis.WaffleChannelTabs?WaffleChannelTabs.canvasOptions(navHost,doc()):{})});
  const blockOverlay=()=>globalThis.WaffleBlocks?.overlay(pointer)||null;
  const touchFree=()=>globalThis.WaffleCanvasInput?.ignoreSnap() || globalThis.WaffleTouchPrecision?.free(canvas);
  const snapAt=p=>touchFree()?p:useRouter()&&globalThis.WaffleRouteFeel?WaffleRouteFeel.snap(p):(pcbEdit&&pcb()&&pcbEdit.snap(p))||view.snapPoint(doc(),defs,p,{...lineOpts(),grid:pcbEdit&&pcb()?pcbEdit.snapPrefs.grid:true});
  function nets(d=doc()){return A.sheetNets(project,d,defs,globalThis.WaffleNavHost);}
  function schematicHighlight(d){
    if(!schematicNetHighlight||d.kind!=="schematic")return;
    const occurrences=schematicNetHighlight.get(d.id), instance=WaffleNavCommon.paletteInstance(navHost,d.id);
    const members=instance?occurrences?.get(instance):occurrences?.values().next().value;
    return members||emptyHighlightMembers;
  }
  // Keep the definition index stable across item edits. Library changes and outer journal records invalidate it.
  let defsKey=null,defsOuter,defsTold,observedLibraryStore=null;
  function libraryKey(){const L=project.library,k=[project,L,L.length];for(const d of L)k.push(d,d?.id,d?.footprint,d?.footprints,d?.symbol);return k;}
  function syncDefinitionIndex(store,force){
    // The journal counts the library's changes. While its count stands and nothing is unrecorded, the
    // library is the one indexed, and it is not read again.
    const outer=store?.outer?.(),L=project.library;
    const told=store?.libraryVersion&&store.root?.()===project&&!store.unrecorded?.()?store.libraryVersion():undefined;
    if(force!==true&&defs&&told!==undefined&&told===defsTold&&defsKey&&defsKey[0]===project&&defsKey[1]===L&&defsKey[2]===L.length){defsOuter=outer;return;}
    defsTold=told;
    const key=libraryKey();
    if(force===true||!defs||!defsKey||defsOuter!==outer||key.length!==defsKey.length||key.some((value,i)=>value!==defsKey[i]))
      defs=new Map(project.library.map(d=>[d.id,d]));
    defsKey=key;defsOuter=outer;
  }
  function refreshDefs(force,libraryPossible=true){
    const store=globalThis.WaffleUndoStore;
    if(store&&store!==observedLibraryStore){
      observedLibraryStore=store;
      store.onLibraryChange?.(()=>{refreshDefs(true);if(viewportVisible)redraw(true);});
    }
    layerCache=null;globalThis.WaffleCanvas?.edited?.(libraryPossible);syncDefinitionIndex(store,force);
  }
  // Related copies keep document IDs. A separate identity follows Undo across File › Open.
  let fileSession={}, folderDerived=false, folderPending=false, folderSaving=false, releaseSavedWork=null;
  const folder=()=>fileSession.folder,FUI=()=>globalThis.WaffleFolderProjectUI;
  const folderUI=()=>WaffleLazy.need("WaffleFolderProjectUI");
  function importSession(){
    return globalThis.WaffleEditorFiles?.importStatus(fileSession.imported,navHost) || null;
  }
  function importSessionChanged(){
    navEmit("import-session",importSession());
    globalThis.WaffleEditorFiles?.syncImportHint(navHost);
  }
  function setFileSession(next){
    if(next===fileSession)return;
    fileSession.imported?.operation?.controller.abort();
    fileSession=next;
    if(activeEntry)activeEntry.fileSession=next;
    if(!next.imported)globalThis.WaffleImportSaveView?.clearHint();
  }
  function folderContext(documentId){
    return {project:()=>project,current:()=>documentId??current,host:()=>navHost,session:folder,derived:()=>folderDerived,leave,info,dirty:dirtyState,
      hasNativeFolder,
      hasOtherNativeFolder:()=>hasOtherNativeFolder(),
      nativeFolderProjectId:()=>workspaceProjects.find(e=>isNativeFolderSession(e.fileSession))?.id||null,
      async closeOtherNativeFolderForSave(){
        const other=workspaceProjects.find(e=>e!==activeEntry&&isNativeFolderSession(e.fileSession));
        if(!other)return true;
        const savingEntry=activeEntry;
        if(!entryDirty(other)){
          await Promise.resolve(closeOtherEntry(other,{closingPromise:true})).catch(()=>{});
          await pendingNativeClose.catch(()=>{});
          return !hasOtherNativeFolder();
        }
        const menu=await WaffleLazy.need("WaffleContextMenu");
        const closed=await menu.closeProject(navHost,other.id);
        await pendingNativeClose.catch(()=>{});
        if(activeEntry!==savingEntry&&workspaceProjects.includes(savingEntry))await activateProject(savingEntry.id);
        return !!closed&&!hasOtherNativeFolder();
      },
      syncEntryDirty(session){
        const entry=workspaceProjects.find(e=>e.fileSession?.folder===session);
        if(!entry)return;
        entry.dirty=!!session.dirty;
        syncHostDirty();
        if(workspaceProjects.length>1)renderExplorer();
      },
      flush:()=>UNDO?.sync(project),
      pending:setFolderPending,
      saving:setFolderSaving,
      updated(detail){refreshDefs();refresh();
        const schematic=detail?.kind==="schematic"||detail?.kind==="project"||detail?.kind==="library";
        if(schematic)WaffleHierarchy.invalidatePublished(project);
        // A board reloaded from disk can change the ECO without an editor edit or navigation.
        if(schematic||detail?.kind==="pcb"&&detail.purpose==="disk")navEmit("folder-owner",detail);
      },explorer:renderExplorer,
      // fromSave: the project just saved, reopened from its folder; its editor tabs stay (doc-views.js).
      adopt(session,close,{fromSave=false,nativeHost=false}={}){
        const replacingStarter=workspaceProjects.length===1&&starter;
        const nativeReplaces=!fromSave&&nativeHost&&hasNativeFolder();
        if(!fromSave&&!replacingStarter&&!nativeReplaces){
          const nextEntry=makeProjectEntry(session.project,session.activeId,{starter:false,dirty:session.dirty,fileSession:{folder:session,close,nativeHost}});
          enterNewProjectEntry(nextEntry,{verifiedProject:session.dirty?null:session.project});
          showProject(session.project,session.activeId,false,true,false);importSessionChanged();
          FUI().restoreView?.(session,documentViews);if(restoreDocumentView(false))draw();
          notifyGitBindingChanged(false);
          return;
        }
        closeSplit(true,false);leaveFolder();setFileSession({folder:session,close,nativeHost});resetHistory(session.dirty?null:session.project);
        showProject(session.project,session.activeId,false,true,fromSave);importSessionChanged();
        FUI().restoreView?.(session,documentViews);if(restoreDocumentView(false))draw();
        notifyGitBindingChanged(fromSave);}
    };
  }
  function updateFolderProjectionHold(){
    for(const pane of panes)pane.view?.saveWritePending?.(folderPending||folderSaving);
  }
  function setFolderPending(on){
    if(folderPending===on)return;
    folderPending=on;updateFolderProjectionHold();navEmit("saved-write-pending",on);
  }
  function setFolderSaving(on){
    if(folderSaving===on)return;
    folderSaving=on;updateFolderProjectionHold();
    if(on)releaseSavedWork=editPipeline?.holdFrom("pours");
    else if(releaseSavedWork){
      editPipeline.suspend();releaseSavedWork();releaseSavedWork=null;
    }
  }
  function leaveFolder(){fileSession.close?.();setFolderPending(false);setFolderSaving(false);}
  // What the window title, the host and the unsaved marker were last told: the same again is not said twice.
  let dirtyTold=null;
  // A call that leaves the state as it was (each edit of an unsaved project) leaves the title and the marker to
  // the frame, where they follow what else changed (the project's name, the other projects).
  function dirtyState(v,forceNotify=false){const changed=dirty!==v;if(changed||forceNotify)navEmit("dirty",v);/* doc-tabs: saved state */dirty=v;if(activeEntry)activeEntry.dirty=v;
    if(!changed&&!forceNotify){dirtyAsked=true;viewsLater();return;}
    showDirty(forceNotify,changed);}
  function showDirty(forceNotify=false,changed=false){dirtyAsked=false;
    const told=(dirty?"1":"0")+(hasAnyDirty()?"1":"0")+(starter?"s":"p")+workspaceProjects.length+current+"\n"+project.name,title=starter?"Waffle":(dirty?"• ":"")+project.name+" — Waffle";
    if(!forceNotify&&told===dirtyTold&&document.title===title&&$("unsaved"))return;
    dirtyTold=told;
    syncHostDirty();document.title=title;
    // Status-bar marker for unsaved changes; click to save.
    let u=document.getElementById("unsaved");
    if(!u){const st=document.getElementById("status");if(st){
      const chrome=globalThis.WaffleNavCommon;
      u=chrome.elWithAttributes("button",null,"status-unsaved status-action",{id:"unsaved",type:"button","aria-label":"Save unsaved changes"});
      u.append(chrome.elWithAttributes("span","●","",{"aria-hidden":"true"}),chrome.el("span","Unsaved","status-unsaved-label"));
      u.onclick=()=>save();st.before(u);
    }}
    if(u){chromeFlag(u,"hidden",!dirty);syncUnsavedTitle();}
    if(changed&&workspaceProjects.length>1)renderExplorer();}
  function syncUnsavedTitle(){
    const button=$("unsaved");
    if(button)globalThis.WaffleNavCommon?.shortcutTitle(button,"Save unsaved changes",shortcutBinding("save",folder()?.document(current)?.kind));
  }
  function persist(){return folder()?.flushDrafts() ?? globalThis.WaffleAutosave?.flush();}
  const mirrorWorkspace=()=>globalThis.WaffleProjectWindowClient?.isMirror() ? globalThis.WaffleProjectWindowClient : null;
  function forwardMirror(kind,data){return mirrorWorkspace().forward(kind,data).catch(e=>{info(e.message);return false;});}
  function change(options){
    const span=globalThis.WaffleDiagnostics?.performance?.begin("editor","edit");
    return span ? span.run(applyChange,options) : applyChange(options);
  }
  function applyChange({undoRecorded=false,source,touched,persistDerived=false}={}){
    if(lockRevert){
      const r=lockRevert;lockRevert=null;
      if(r.project===project&&r.mirror){
        const after=r.mirror.copyProject(project);
        project=UNDO?.reject(r.state) ?? revive(r.state);current=r.state.current;
        if(source!=="pours")r.mirror.submit(project,after,r.label).catch(e=>info(e.message));
        assignSelection(r.state.ids||[],r.state.selected);revision++;refreshDefs();refresh();return;
      }
      if(r.project===project){project=revive(r.state);current=r.state.current;assignSelection(r.state.ids||[r.state.selected].filter(Boolean),r.state.selected);revision++;refreshDefs();refresh();globalThis.WaffleRevisions?.guard?.(project);return;}
      checkpoint0(r.state,r.label);
    }
    const trace=globalThis.__waffleFrameTrace,started=trace?performance.now():0;
    revision++;if(source!=="pours")authoredRevision++;starter=false;
    // Navigator highlights describe the compiled design on the revision that was selected.
    const clearNet=!!schematicNetHighlight&&source!=="pours";
    if(clearNet){highlight="";schematicNetHighlight=null;highlightSelectionVersion=-1;}
    if(source==="pours")editPipeline?.suspend();else editPipeline?.supersede();
    if(!undoRecorded){
      const store=(UNDO||=globalThis.WaffleUndoStore);
      folderDerived=!!folder()&&source==="pours"&&!persistDerived;
      try{
        // A declared edit is recorded when the journal is next read (recordLater): by the frame (followJournal),
        // the next action, or whatever reads it first.
        if(store?.record&&store.root()===project&&(folder()||source==="numeric-field"||source==="pours"&&touched||source==null&&(touched||visibleBoard()))&&source!=="undo"){if(touched&&store.recordLater)store.recordLater(project,touched);else store.record(project,touched);}
        else{
          store?.touch?.(project,touched,source==="undo");
          // The editor's own change after an undo (the units it keeps) is recorded at once, as it declares it: left
          // for later, the journal could not be read until then and every reader of it would read the board.
          if(source==="undo"&&touched)store?.sync?.(project);
        }
      }finally{folderDerived=false;}
    }
    const scopeStep = scopeCheckpoint ? history.at(-1) : null; scopeCheckpoint = false;
    if (!source && globalThis.WaffleWorkbench?.reviewScope?.(project,revision,scopeStep)) {if(folder())UNDO?.record(project,{fields:["rules"]});else UNDO?.touch(project,{fields:["rules"]});}
    refreshDefs(false,source!=="pours");followAsked=markAsked=autosaveAsked=true;
    refreshEdited(!source||source==="undo");dirtyState(folder()?folder().dirty:true);editPipeline?.resume();globalThis.WaffleExtensions?.notify("documentChanged");navEmit("change",{source,touched});
    if(clearNet)navEmit("highlight");
    trace?.commit(started,performance.now());
  }
  // Keep JSON snapshots until the lazy undo store can lift them into shared history.
  let UNDO=globalThis.WaffleUndoStore;const revive=(s,h)=>UNDO?UNDO.rollback(s,h):JSON.parse(s.project);
  const snapshot=()=>{followJournal();const meta={current,selected,ids:[...selectedIds],fileSession,imports:globalThis.WaffleImportReports?.capture()};
    if(!(UNDO||=globalThis.WaffleUndoStore))return {project:JSON.stringify(project),...meta};
    const state=UNDO.mark(project,meta);
    // Align the index to the journal before a command caches geometry.
    if(defsOuter!==UNDO.outer?.())syncDefinitionIndex(UNDO);
    return state;
  };
  // revisions: a released revision is read-only. Direct edits (drags, placement) that checkpoint are
  // reverted at their change(); a project replaced meanwhile (Open) keeps its undo step.
  var lockRevert=null,scopeCheckpoint=false;function checkpoint(state=snapshot(),label,targets=[current],amend=false){const mirror=mirrorWorkspace();if(mirror||targets.some(id=>folder()?.canEdit(id)===false||globalThis.WaffleCollabLock?.guard(id))||globalThis.WaffleRevisions?.guard?.(project,true)){lockRevert={state,label,project,mirror};return;}if(!amend)return checkpoint0(state,label);}
  function checkpoint0(state,label){scopeCheckpoint=true;if(UNDO)return UNDO.checkpoint(history,future,state,label);globalThis.WaffleLazy?.need?.("WaffleUndoStore");history.push(state);let size=state.project.length;for(let i=history.length-2;i>=0;i--){size+=history[i].project.length;if(size>16000000||history.length-i>45){history.splice(0,i+1);break;}}future=[];}
  function resetHistory(verifiedProject=null){
    history=[];future=[];lockRevert=null;scopeCheckpoint=false;
    (UNDO||=globalThis.WaffleUndoStore)?.reset(verifiedProject);
  }
  // n<0 undoes and n>0 redoes |n| steps in one restore (History panel jumps); tree switches to an alternate branch's state.
  function undo(redo=false,n=redo?1:-1,tree=null){
    if(mirrorWorkspace())return !starter&&forwardMirror(redo?"redo":"undo");
    if(drag)endDrag(true);
    globalThis.WaffleCanvasInput?.cancelSketch?.(canvas);
    if(routeSession){if(!redo&&!tree)executeKey("route-back");return;}
    if(globalThis.WaffleCollabLock?.guard(current))return;
    if(!tree&&globalThis.WaffleCollabLive?.undo(redo))return;
    if(tree)navEmit("replace",{sameProject:true,reason:"branch"});/* a private branch of this project */
    const source=n>0?future:history,target=n>0?history:future;
    if(!tree&&!source.length)return;
    const units0=project.units,here=snapshot(),saved=!UNDO?(target.push(here),source.pop()):tree?UNDO.adopt(history,future,here,tree):UNDO.jump(history,future,here,n),switching=current!==saved?.current;if(!saved)return;
    if(switching)rememberDocumentView();
    const restored=UNDO?UNDO.root():JSON.parse(saved.project);
    // The display units stay as they were: a change the restore did not make, declared as such.
    const unitsKept=restored.units!==units0;
    if(units0)restored.units=units0;else delete restored.units;
    const newSession=saved.fileSession!==fileSession;
    if(newSession){if(!hasOtherNativeBindings())globalThis.WaffleHost?.clearProjectPath?.();setFileSession(saved.fileSession);}
    const reports=globalThis.WaffleImportReports, imports=reports?.capture();
    reports?.restore(fileSession,saved.imports);
    if(imports!==saved.imports)folder()?.markSidecarsDirty();
    project=restored;current=saved.current;folder()?.focus(current);
    assignSelection(saved.ids||[saved.selected].filter(Boolean),saved.selected);resetTools();
    const needsFit=switching && !restoreDocumentView(false);
    change({source:"undo",touched:unitsKept?{fields:["units"]}:undefined});
    if(newSession){if(fileSession.imported)globalThis.WaffleEditorFiles?.bindSource(fileSession.imported);importSessionChanged();}
    if(needsFit)fit();globalThis.WaffleMotion?.undone?.(doc(),UNDO?.motion);
    info(tree?"Switched to the other branch":Math.abs(n)>1&&UNDO?(n>0?"Redone ":"Undone ")+Math.abs(n)+" steps":redo?"Redone":"Undone");
  }
  function routePath(a,b){
    const mode=routeMode || (pcb()?"45":"90");
    if(mode==="free")return [a,b];
    return reverseBend ? A.pathBetween(b,a,mode==="45").reverse() : A.pathBetween(a,b,mode==="45");
  }
  function moveProjection(p){
    if(!movingObject)return null;
    const {item,anchor}=movingObject,dx=p[0]-anchor[0],dy=p[1]-anchor[1];
    if(item.points){const ghost={...item};A.moveItem(ghost,dx,dy);return ghost;}
    return {...item,x:item.x+dx,y:item.y+dy,...(item.kind==="part"?{angle:ghostAngle}:{})};
  }
  // One animation frame renders every pane that needs it. draw() marks the active pane;
  // the inactive pane renders only when its own inputs change (see renderOther).
  let activeDirty=false, viewportVisible=globalThis.WafflePower?.visible?.()!==false, opening3D=null;
  const editPipeline=globalThis.WaffleEditPipeline?.create(globalThis.WaffleIdle,()=>viewportVisible);
  let rendererPref;
  function renderedBoard(pane){
    if(!pane.canvas?.isConnected||in3D(pane))return null;
    const root=pane===activePane?doc():docById(pane.docId);
    return root?.kind==="pcb"||root?.kind==="panel"?root:null;
  }
  const visibleBoard=()=>viewportVisible&&panes.some(renderedBoard);
  const visibleBoardForPaint=p=>!p.covered&&renderedBoard(p);
  const needsBoardRenderer=()=>viewportVisible&&panes.some(visibleBoardForPaint);
  function requestBoardRenderer(){
    if(globalThis.WaffleCanvasGPU||!needsBoardRenderer())return;
    const p=globalThis.WaffleCanvasGPUPref;
    if(p&&globalThis.WafflePrefs)p.request(needsBoardRenderer);
    else rendererPref??=globalThis.WaffleLazy?.need?.(["WafflePrefs","WaffleCanvasGPUPref"]).then(requestBoardRenderer,()=>{});
  }
  function draw(){activeDirty=true;prepareDraw();schedule();}
  function prepareDraw(){pointerOnly=false;for(const p of panes)p.view?.settle?.();}
  function redraw(all=false){if(all===true)for(const p of panes)p.version++;draw();}
  function redrawPourLOD(){
    const d=viewportVisible&&panes.length===1&&visibleBoardForPaint(activePane);
    // An already queued same-pane GPU settle also publishes the new display contours.
    if(d?.kind!=="pcb"||!globalThis.WaffleCanvasGPU?.canDeferPourLODRedraw?.(view.internals(),d))redraw();
  }
  // perf1: a frame asked for only because the pointer moved (no other draw() before it) may reuse the board layer.
  var pointerOnly=false;
  function drawPointer(){const fresh=!activeDirty||pointerOnly;draw();if(fresh)pointerOnly=true;}
  // While the views have asked for a frame, the canvas paints in theirs, after the work they start (viewsFrame).
  function schedule(){if(frame||!viewportVisible)return;if(viewFrame||inViewsFrame){frame=PAINT_AFTER_VIEWS;return;}frame=requestAnimationFrame(()=>paintFrame());}
  // A layout change made since the last frame (a document switch shows the layer bar, a panel opens) is
  // measured before painting, so the pane draws once, at its new size, rather than once stale and again
  // from paneObserver. The frame measures before the views write (viewsFrame, paintFrame): the page is then
  // laid out for what the task changed, and what the views change (Properties) is laid out once, after the
  // frame's callbacks, not forced here. A pane the views resize is redrawn by paneObserver in the same frame.
  function measurePanes(){
    for(const p of panes){
      const c=p.canvas;if(!p.view||!c?.isConnected)continue;
      const r=c.getBoundingClientRect(),w=r.width,h=r.height;
      p.view.placed?.(c.offsetLeft,c.offsetTop);
      if(p.size?.width===w&&p.size.height===h)continue;
      paneResized(p,r);
    }
  }
  function paintFrame(launch=false,measured=false){
    frame=0;
    if(!measured&&(viewportVisible||launch)&&!homeFit)measurePanes();
    if(viewsOwed)flushChrome();if((!viewportVisible&&!launch)||homeFit)return;
    const trace=globalThis.__waffleFrameTrace;
    fitRevealed();globalThis.Waffle3D?.refresh?.();
    if(activeDirty&&!activePane.covered){
      activeDirty=false;
      if(!in3D(activePane))renderActive(trace);
    }
    if(!in3D(otherPane()))renderOther(trace);
    if(viewportVisible){requestBoardRenderer();navEmit("frame");}
  }
  globalThis.WafflePower?.onChange?.(({visible})=>{
    if(visible===viewportVisible)return;
    viewportVisible=visible;
    if(visible){syncLayerControl();redraw(true);editPipeline?.resume();renderComponents();if(inspectorDirty)inspectInBackground();}
    else {cancel3DIntent();editPipeline?.suspend();if(frame){cancelAnimationFrame(frame);frame=0;}}
  });
  function updateTuning(p){
    if(!lengthSession||!p||lengthPointer&&lengthPointer[0]===p[0]&&lengthPointer[1]===p[1])return;
    const r=lengthSession.move(p);lengthPointer=p;if(r?.gauge?.text)info(r.gauge.text);
  }
  function renderActive(trace){let route=chain;
    const renderedPane=trace&&activePane;
    updateTuning(pointer);
    if(routeSession&&pointer&&pcb()&&pointer!==routePointer){routePointer=pointer;try{routePreview=routeSession.move(snapAt(pointer));routeStatus();}catch(e){info(e.message);}}
    if(chain.length&&pointer)route=[...chain,...routePath(chain.at(-1),snapAt(pointer)).slice(1)];
    const ghost=tool==="label"&&!pcb()&&pointer&&globalThis.WaffleSchPlace?WaffleSchPlace.labelGhost(snapAt(pointer)):tool==="sch-place"&&pointer?globalThis.WaffleSchObjects?.preview(snapAt(pointer)):movingObject&&pointer?moveProjection(snapAt(pointer)):pending&&pointer?{kind:"part",id:"preview",def:pending.id,ref:focusedPart?.ref||(pending.prefix||"U")+"?",value:pending.value||"",x:snapAt(pointer)[0],y:snapAt(pointer)[1],angle:ghostAngle,...(!pcb()&&!focusedPart&&globalThis.WaffleSchPlace?WaffleSchPlace.ghostPart(pending,project,doc()):{})}:null;
    const measureTo=measureEnd||(tool==="measure"&&measureStart&&pointer?snapAt(pointer):null);
    const measure=measureStart&&measureTo?{a:measureStart,b:measureTo,text:measureText(measureStart,measureTo)}:null;
    const d=doc(),schematicHighlightIds=schematicHighlight(d)?.ids,drawDefs=pcbEdit&&ghost?pcbEdit.renderDefs(defs,ghost):defs,opts={...lineOpts(),measure,block:blockOverlay()||(routeCorridor&&pcb()?corridorNow():null),marquee:drag?.kind==="box"&&drag.moved?boxOf(drag.origin,pointer||drag.origin):pickFrom&&pointer?boxOf(pickFrom,pointer):null,paste:drag?.copy?.plan||paste,pasteAt:drag?.copy?.at||(paste&&pointer?pastePoint(pointer):null),route,routePreview:pcb()&&globalThis.WaffleRouteFeel?WaffleRouteFeel.frame(routeSession?routePreview:dragPreview,!!routeSession,!routeSession&&useRouter()&&pointer?snapAt(pointer):null):routeSession?routePreview:dragPreview,pointer,lengthTuning:lengthSession?.overlay?.()||(drag?.kind==="meander-resize"?drag.session.overlay():null),viaFence:fencePreview,guides:drag?.kind==="move"?guideResult:null,fieldFocus:fieldFocus(),ghost,netByWire:!pcb()&&highlight&&!schematicHighlightIds?nets().byWire:undefined,schematicHighlightIds,snapAt:(chain.length||keyboardPoint)&&pointer?snapAt(pointer):null,...navRender(doc(),{active:true,ghost}),reuseBase:pointerOnly};
    const started=trace?performance.now():0;
    const reused=view.render(d,drawDefs,opts,activePane.size);pointerOnly=false;
    if(renderedPane?.size?.width&&renderedPane.size.height)trace.draw(renderedPane.canvas,started,performance.now());
    if(viewportVisible&&folder())FUI().present(folder(),current);
    const zoom=$("zoom-value");
    if(zoom){const z=view.scale()/(96/25.4)*100,label=(z>=10?Math.round(z):+z.toFixed(1))+"%";if(zoom.textContent!==label)zoom.textContent=label;}
    return reused;
  }
  const glide=(f,options)=>globalThis.WaffleCamera?.glideTo?WaffleCamera.glideTo(view,f,options):f();
  function fit(measured){homeFit=openFit=null;const d=doc();/* draftsman: a drawing fits all its sheets (sheet 1 until drawing.js loads) */if(d.kind==="drawing"){const b=globalThis.WaffleDrawing?.fitBox?.(d),N=globalThis.WaffleNavCommon;if(b&&N?.cameraFor){view.restoreCamera(N.cameraFor(b,canvas.clientWidth||800,canvas.clientHeight||600,view.camera(),{margin:.06}));refScale=view.scale()||1;draw();return;}view.fit({...d,kind:"schematic"},defs,"document");refScale=view.scale()||1;draw();return;}/* newfix F3: nothing to fit -> the sheet frame (or the board outline) */view.fit(d,defs,d.kind!=="panel"&&!d.items.length?"document":undefined,measured);refScale=view.scale()||1;draw();}
  function fitLayout(){const rect=canvas.getBoundingClientRect();view.resized(rect);fit(rect);}
  // The import report can resize the pane when it opens and again when the design is revealed.
  function fitOpened(){fitLayout();if(activePane.covered)openFit={view,doc:doc()};}
  function fitRevealed(){
    if(!openFit||activePane.covered)return;
    const target=openFit;openFit=null;
    if(target.view===view&&target.doc===doc())fitLayout();
  }
  function resetTools(){globalThis.WaffleCamera?.stopWheel?.();if(drag)endDrag(true);paste?.cancel?.();lengthPointer=null;globalThis.WaffleSchPlace?.closePopover();schPlacementClicks=null;pickFrom=null;if(pickResolve){const r=pickResolve;pickResolve=null;r(null);}routeSession?.cancel?.();routeSession=null;routePreview=null;routeArm=null;routeFromNet=null;routeCornerOverride=null;routeModeOverride=null;lengthSession?.cancel?.();lengthSession=null;measureStart=null;measureEnd=null;globalThis.WaffleBlocks?.cancel();globalThis.WaffleSchObjects?.cancel();tool="select";paste=null;movingObject=null;keyboardPoint=false;pending=null;chain=[];routeStops=[];routeMode="";reverseBend=wireAtCursor=false;routeNet="";focusedPart=null;pointer=null;ghostAngle=0;drag=null;pcbEdit?.reset();}
  function toolName(t){/* newfix F10 */if(t==="sch-place"){const m=globalThis.WaffleSchObjects?.floating?.()?.mode,l=m&&globalThis.WaffleSchObjects?.COMMANDS?.["sch-"+m];return l?"Place "+l.toLowerCase():"Place object";}if(t==="pcb-draw")return "Draw shape";return {select:"Select",pan:"Pan",paste:"Place copy",measure:"Measure distance",junction:"Place junction","split-wire":"Split wire",route:pcb()?"Route track":"Draw wire",place:"Place component","move-object":"Move object",label:pcb()?"Place text":"Place net label",via:"Place via","length-tune":"Interactive length tuning","route-diffpair":"Interactive differential pair routing","length-tune-pair":"Interactive diff pair length tuning","length-tune-skew":"Diff pair skew tuning","length-tune-phase":"Interactive phase tuning"}[t]||t;}
  // One-shot point pick for workflows (board origin). Resolves null on Escape or tool change.
  var pickResolve=null,pickFrom=null;
  // o.from draws a rectangle from that corner to the pointer while picking (area selections, Arrange).
  function pickPoint(prompt,o){
    const signal=o?.signal;if(signal?.aborted)return Promise.resolve(null);
    setTool("pick-point");pickFrom=o?.from||null;info(prompt||"Click a point.");canvas.focus();
    return new Promise(resolve=>{
      const abort=()=>{if(pickResolve===finish)setTool("select");};
      const finish=point=>{signal?.removeEventListener("abort",abort);resolve(point);};
      pickResolve=finish;signal?.addEventListener("abort",abort,{once:true});
    });
  }
  function setTool(t){if(doc().kind==="drawing"&&t!=="select"&&t!=="pan"){info("A drawing shows views of the board. Use Place › Drawing View… and the dimension tools, or the Properties panel.");return;}if(doc().kind==="panel"&&t!=="select"&&t!=="pan"){info("A panel shows its boards. Edit them in their own layout, or change the panel with Tools › Panelize….");return;}const at=pointer;resetTools();pointer=at;tool=t;if(t!=="select"&&t!=="pick-point")single(null);info(t==="route"?(pcb()?"Click to start routing. Space changes the corner direction.":"Click a pin to start a wire. Space changes the corner direction."):t==="move-object"?"Click the object to move.":t==="measure"?"Click the first measurement point.":t==="select"?"Ready":"Escape returns to Select.");syncTools();inspect();draw();}
  let lastToolTitleKind,lastToolTitle;
  function syncToolTitles(force=false){
    const kind=doc().kind,C=globalThis.WaffleNavCommon;
    const newKind=force||kind!==lastToolTitleKind;
    if(newKind)for(const action of ["route","label"]){
      const button=$("tools")?.querySelector('[data-action="'+action+'"]');
      if(!button)continue;
      const title=toolName(action),label=button.querySelector(".tool-label");
      C?.shortcutTitle(button,title,shortcutBinding(action,kind));
      button.setAttribute("aria-label",title);
      if(label&&label.textContent!==title)label.textContent=title;
      if(action==="label"){const u=button.querySelector("use");if(u)u.setAttribute("href",kind==="pcb"?"#i-label":"#i-netlabel");}
    }
    const status=$("tool-value"),text=toolName(tool);
    if(status&&(newKind||lastToolTitle!==tool||status.textContent!==text)){
      C?.shortcutTitle(status,"Active tool",shortcutBinding(tool==="place"?"library":tool,kind));
      if(status.textContent!==text)status.textContent=text;
    }
    lastToolTitleKind=kind;lastToolTitle=tool;
  }
  function syncToolCursor(){canvas.style.cursor=tool==="pan"?"var(--ui-cursor-pan)":tool==="select"?"default":"crosshair";}
  // edited: the call follows an edit that changed only objects (refreshEdited). The controls are then those
  // of the last sync, and they are visited again only when a state they show has moved since.
  let toolState=null,toolNodes=null,layerState=null,checkState=null,checkNodes=null;
  function syncTools(edited=false){chromeTools=false;if(!edited)pcbEdit?.sync?.();const h=globalThis.WaffleCollabLive?.historyAvailability?.();
    selectComponent();
    // What the layer control shows: the lists are the same objects for as long as the board uses the same layers.
    const layersNow=()=>pcb()&&globalThis.WafflePCBLayerBar?[currentLayers(),WafflePCBLayerBar.otherLayers(navHost),layer,layerMode,viewportVisible,[...hidden].join("\n")]:null;
    const layers=edited&&layerState&&layersNow();
    if(!layers||layers.some((v,i)=>v!==layerState[i])){syncLayerControl();layerState=layersNow();}
    toolControls??=actionSelector(["select","pan","route","via","label","junction","split-wire","measure","grid","library",
      "toggle-left","toggle-right","undo","redo","close-project","rotate","delete","layer-mode","copy","cut","duplicate","paste"]);
    const board=pcb(), item=active(),classes=document.body.classList;
    const state=[tool,grid,classes.contains("hide-left"),classes.contains("hide-right"),h?h.undo:!!history.length,h?h.redo:!!future.length,
      starter,!!pending,selectedIds.size,item?.kind,!!board,layerMode,doc().kind].join("|");
    const nodes=controlsOf(toolControls),stands=state===toolState&&nodes===toolNodes;
    if(edited&&stands)return;
    toolState=state;toolNodes=nodes;
    if(!stands)for(const n of nodes){
      const a=n.dataset.action;
      if(["select","pan","route","via","label","junction","split-wire","measure","grid","library"].includes(a)){
        const inMenu=!!n.closest(".menu-items")||/^menuitem/.test(n.getAttribute("role")||"");
        if(a==="grid"&&n.getAttribute("role")==="menuitemcheckbox")chromeAttribute(n,"aria-checked",String(grid));
        else if(!inMenu)chromeAttribute(n,"aria-pressed",String(a==="grid"?grid:a==="library"?tool==="place":tool===a));
      }
      if((a==="toggle-left"||a==="toggle-right")&&n.getAttribute("role")!=="menuitemcheckbox")chromeAttribute(n,"aria-expanded",String(!document.body.classList.contains(a==="toggle-left"?"hide-left":"hide-right")));
      if(a==="undo")chromeFlag(n,"disabled",!(h?h.undo:history.length));if(a==="redo")chromeFlag(n,"disabled",!(h?h.redo:future.length));
      if(a==="close-project")chromeFlag(n,"disabled",starter);
      if(a==="rotate")chromeFlag(n,"disabled",!pending&&(selectedIds.size!==1||item?.kind!=="part"));if(a==="delete")chromeFlag(n,"disabled",!item);
      if(a==="via"||a==="layer-mode")chromeFlag(n,"hidden",!board);
      if(a==="junction"||a==="split-wire")chromeFlag(n,"hidden",board);
      if(["copy","cut","duplicate"].includes(a))chromeFlag(n,"disabled",!selectedIds.size);
      if(a==="paste")chromeFlag(n,"disabled",false);
      if(a==="layer-mode")chromeAttribute(n,"title","Layer display · "+({all:"All layers",dim:"Dim other layers",single:"Active layer only"})[layerMode]);
    }
    syncToolTitles();
    syncChecks();syncToolCursor();
    if(globalThis.WaffleViewConfig){if(pcb())WaffleViewConfig.refresh();else WaffleViewConfig.close();}
  }
  function rememberDocumentView(){
    if(openFit?.view===view&&openFit.doc===doc())return;
    documentViews.set(current,{view:view.camera(),refScale,hidden,layer,layerMode});
  }
  function restoreDocumentView(fitMissing=true){
    const saved=documentViews.get(current);
    hidden=saved?.hidden||new Set();layer=saved?.layer||"Top";layerMode=saved?.layerMode||"all";
    highlight="";schematicNetHighlight=null;layerCache=null;
    if(saved){refScale=saved.refScale;view.restoreCamera(saved.view);}else if(fitMissing)fitLayout();
    return !!saved;
  }
  function selectDocument(id,added=false){
    const session=folder();
    if(session&&id!==current&&!docById(id)&&session.getDocumentRef(id)&&session.activeId!==id){
      return session.activate(id).then(()=>session===folder()&&selectDocument(id,added),e=>{if(e.name!=="AbortError")info(e.message);});
    }
    const other=otherPane();
    if(other&&other.docId===id&&current!==id){activatePane(other);return;}
    if(current===id||!project.documents.some(d=>d.id===id))return;
    rememberDocumentView();
    resetTools();current=id;single(null);restoreDocumentView();globalThis.WaffleExtensions?.notify("activeDocumentChanged");
    if(added)change(added===true?undefined:{touched:added});else {if(session)refreshDefs();refresh();}
    if(session){session.focus(current);FUI().rememberView(session,current,documentViews);}
    info("Ready");navEmit("document");
  }
  const partsList=$("parts"),partCount=$("part-count");
  let componentNav=null,componentsLoading=false,componentsVisible=false;
  let inspectorVisible=true,inspectorDirty=false,inspectorStamp=null;
  function selectComponent(){if(componentsVisible&&viewportVisible)componentNav?.select(selected);}
  function renderComponents(){componentsAsked=false;
    if(!componentsVisible||!viewportVisible)return;
    const d=doc(),items=documentItems(d);
    if(!componentNav){
      if(!(items?items.components.length:d.items.some(i=>i.kind==="part"))){
        const note=partsList.firstElementChild;
        if(note.textContent!=="No components placed")note.textContent="No components placed";
        partsList.removeAttribute("aria-busy");return;
      }
      if(!globalThis.WaffleNavigator){
        if(componentsLoading)return;
        componentsLoading=true;partsList.setAttribute("aria-busy","true");partsList.firstElementChild.textContent="Loading components…";
        globalThis.WaffleLazy.need("WaffleNavigator").then(()=>{
          componentsLoading=false;partsList.removeAttribute("aria-busy");renderComponents();
        },e=>{componentsLoading=false;partsList.removeAttribute("aria-busy");partsList.firstElementChild.textContent=e.message;});
        return;
      }
      componentNav=globalThis.WaffleNavigator.create(partsList,(id,activate)=>{choose(id,true);if(activate)canvas.focus();});
    }
    const count=String(componentNav.refresh(d,defs,selected,revision,items));
    if(partCount.textContent!==count)partCount.textContent=count;
  }
  const dockObserver=new ResizeObserver(entries=>{
    for(const {target,contentRect:r} of entries){
      const visible=r.width>0&&r.height>0;
      if(target===partsList.parentElement){if(visible!==componentsVisible){componentsVisible=visible;renderComponents();}}
      else {inspectorVisible=visible;if(visible&&inspectorDirty)inspectInBackground();}
    }
  });
  dockObserver.observe(partsList.parentElement);dockObserver.observe($("inspector"));
  function selectExplorerDocument(id){
    function focus(){ $("documents")?.querySelector('[aria-current="true"]')?.focus();
      if(matchMedia("(max-width:620px)").matches){document.body.classList.add("hide-left");syncTools();canvas.focus();} }
    const pending=selectDocument(id);
    if(pending?.then)return pending.then(focus);
    focus();
  }
  function renderExplorer(){
    globalThis.WaffleWorkbench?.syncExplorer(project,current,selectExplorerDocument,revision,folder()&&FUI().explorerDocuments(folder()),
      explorerProjects(),(id,docId)=>activateProject(id,{docId,fromExplorer:true}));
  }
  // A selection a click or a key makes shows in Properties and the tool controls in the next frame (chromeLater).
  function choose(id,center=false){single(id);const i=active();if(center&&i){
    const at=view.worldToScreen(i.points?i.points[0]:[i.x,i.y]);if(at[0]<30||at[1]<30||at[0]>canvas.clientWidth-30||at[1]>canvas.clientHeight-30)view.pan(canvas.clientWidth/2-at[0],canvas.clientHeight/2-at[1]);}
    chromeLater("selection");draw();}
  const expanded=new Set();
  function disclosure(parent,title,build) {
    const details=el("details",null,"inspector-disclosure"),summary=el("summary",title,"ui-disclosure-marker"),body=el("div",null,"inspector-disclosure-body");summary.dataset.t=title;
    const collapse=el("div",null,"ui-collapse"),content=el("div",null,"ui-collapse-content");content.append(body);collapse.append(content);
    // Whether a disclosure is open is remembered for each object: the key names the document, the object and
    // the title. The element carries the document and the title; the object is the one shown now.
    let key=doc().id+"/"+(selected||"document")+"/"+title,populated=false;
    details.dataset.disclosureKey=doc().id+"/"+title;details._key=()=>key;
    function populate(){if(!populated){build(body);populated=details._built=true;}}
    details.append(summary,collapse);details.open=expanded.has(key);if(details.open)populate();
    details.ontoggle=()=>{if(!details.isConnected)return;if(details.open){expanded.add(key);populate();}else expanded.delete(key);};
    // A form shown for another object (showForm): the disclosure is that object's, under the title it has
    // for it, and open when the user left that object's open.
    details._retitle=text=>{if(text!==title){title=text;summary.textContent=text;summary.dataset.t=text;details.dataset.disclosureKey=doc().id+"/"+title;}};
    details._rekey=()=>{key=doc().id+"/"+(selected||"document")+"/"+title;if(expanded.has(key)&&!details.open){details.open=true;populate();}};
    formBuilding?.folds.push(details);
    parent.append(details);return details;
  }
  function section(parent,title){const s=el("section",null,"inspect-section");s.append(el("h3",title));parent.append(s);return s;}
  // The options of a list of values, made once for each list and copied for each field that offers it.
  const optionSets=new Map();
  function optionsOf(values){
    const key=JSON.stringify(values);let made=optionSets.get(key);
    if(!made){
      made=document.createDocumentFragment();
      for(const entry of values){const [v,t]=Array.isArray(entry)?entry:[entry,entry];made.append(new Option(t,v));}
      if(optionSets.size>=256)optionSets.clear();
      optionSets.set(key,made);
    }
    return made.cloneNode(true);
  }
  // The label names the field; a unit suffix, "X (mm)", moves into the field.
  function field(parent,label,value,update,opt={}) {
    const m=/ \(([^()]{1,4})\)$/.exec(label),u=opt.values?"":opt.length?unit():m?.[1],l=el("label",null,"ui-prop-row"), inp=el(opt.values?"select":"input",null,"ui-field");
    const c=el("span",m?label.slice(0,m.index):label);c.title=c.textContent;l.append(c);if(opt.values)inp.append(optionsOf(opt.values));
    else if(opt.length){inp.type="text";inp.inputMode="decimal";inp.autocomplete="off";inp.spellcheck=false;inp.dataset.unit=unit();inp.title="Value in "+unit()+". Suffixes such as mil, mm or in are accepted.";value=value==null?"":String(U.value(value,unit()));}
    else {inp.type=opt.number?"number":"text";if(opt.number)inp.step=String(opt.step||"any");if(opt.min!=null)inp.min=String(opt.min);if(opt.max!=null)inp.max=String(opt.max);}
    inp.value=value??"";inp.setAttribute("aria-label",label);
    // A field that shows one property of the object says which, and can be given its new value (showPlaced, showForm).
    // (opt.or: what the field shows of an object that does not carry the property.)
    inp._show=v=>{v??=opt.or;value=opt.length?v==null?"":String(U.value(v,unit())):v;inp.value=value??"";};if(opt.key)inp._shows=opt.key;
    if(opt.length || opt.number || opt.numericUnit) {
      // The entry is wired to the object selected now. A form shown for another object is wired again (showForm).
      // A unit that follows the object (opt.numericUnit as a function) is asked for then: without one the entry is plain text.
      const wire=()=>{
        const item=active(),d=doc(),u=opt.length?unit():(typeof opt.numericUnit==="function"?opt.numericUnit():opt.numericUnit) || "";
        if(!opt.length&&!opt.number&&!u){delete inp.waffleNumeric;return;}
        const target=opt.key && item ? {scope:"item",documentId:d.id,itemId:item.id,path:[opt.key]} : undefined;
        globalThis.WaffleLazy?.numericField?.(inp,{unit:u,storageUnit:opt.length?"mm":u,nanometres:!!opt.length,
          declaration:opt.valueUnit ? {kind:"part",item,definition:defs.get(item.def),field:"value",documentId:d.id}:undefined,
          min:opt.min,max:opt.max??(opt.length||opt.number?1e7:undefined),period:opt.period,optional:!!opt.allowEmpty,integer:opt.step===1,target,textValue:!!opt.valueUnit,allowText:!!opt.valueUnit,
          locals:()=>globalThis.WaffleNumericFields.geometryLocals(item,d.id)});
      };
      wire();inp._rewire=wire;
    }
    inp.onchange=()=>{
      if(opt.length){
        if(opt.allowEmpty && !inp.value.trim()){if(update(null)===false)inp.value=value??"";return;}
        const v=U.parse(inp.value,unit());
        if(!Number.isFinite(v)||Math.abs(v)>1e7||v<(opt.min??-Infinity)||v>(opt.max??Infinity)){
          inp.value=value??"";
          info(!Number.isFinite(v)?"Enter a length such as 0.25mm or 10mil.":Math.abs(v)>1e7?"This length is too large.":opt.minMessage||"Enter a length of at least "+len(opt.min)+".");
          return;
        }
        if(update(v)===false)inp.value=value??"";return;
      }
      const raw=inp.value.trim(),v=opt.number?Number(raw):opt.values?inp.value:raw;
      if((opt.number&&(!raw||!Number.isFinite(v)||Math.abs(v)>1e7||v<(opt.min??-Infinity)||v>(opt.max??Infinity)))||(!opt.number&&!v&&!opt.allowEmpty)){inp.value=value??"";return;}
      if(update(v)===false)inp.value=value??"";};
    l.append(u?measure(inp,u):inp);parent.append(l);return inp;
  }
  function amend(fn,label,touched,scope){
    if(globalThis.WaffleRevisions?.guard?.(project))return false;
    return applyEdit(fn,label,touched,true,scope);
  }
  // A proposal supplies its exact write footprint before mutation. A checkpoint token is
  // issued to the host only and is valid for the current project, step and revision.
  function edit(fn,label,touched,scope){
    if(globalThis.WaffleRevisions?.guard?.(project))return false;
    const prior=scope?.previous,amending=!!(prior&&prior.project===project&&prior.step===history.at(-1)&&prior.revision===revision&&!future.length);
    return applyEdit(fn,label,touched,amending,scope);
  }
  function applyEdit(fn,label,touched,amending,scope){
    const mirror=mirrorWorkspace();
    if(mirror){
      const state=snapshot();let after;
      try{fn();after=mirror.copyProject(project);}
      finally{project=UNDO?.reject(state)??revive(state);current=state.current;refreshDefs();refresh();}
      mirror.submit(project,after,label).catch(e=>info(e.message));return true;
    }
    const targets=scope?.documents?.length?scope.documents:[current];
    if(folder()&&targets.some(id=>!folder().canEdit(id))){info("This Waffle document is read-only.");return false;}
    if(targets.some(id=>globalThis.WaffleCollabLock?.guard(id)))return false;
    const live=globalThis.WaffleCollabLive;
    if(scope&&live?.guardObjects?.(scope.items))return false;
    // The review of an Automatic connection scope after the edit compares with what the Projects panel last drew:
    // an action still owed to it (a script's undo just before) is drawn first.
    if(viewsOwed&&globalThis.WaffleHierarchy?.scopeSetting?.(project)==="automatic")flushChrome();
    const before=snapshot(),d0=doc(),blocked={};let settle,prunedMeanderDocs=null;
    const apply=()=>{
      fn();
      if(typeof touched==="function")touched=touched();
      globalThis.WaffleNumericFields?.capture(project);
      const docs=scope?targets.map(docById).filter(Boolean):[doc()];
      for(const d of docs){
        const hadMeanders=d.kind==="pcb"?d.lengthTuning?.meanders?.length||0:0;
        const r=pcbEdit?.settle?.(d,d===d0||scope?touched:undefined),changedDefs=[];globalThis.WaffleDynamicSymbol?.settle?.(project,d,changedDefs);
        if(d.kind==="pcb"&&d.lengthTuning?.meanders?.length)A.pruneOrphanMeanders(d);
        if(hadMeanders&&(d.lengthTuning?.meanders?.length||0)<hadMeanders)(prunedMeanderDocs??=[]).push(d);
        if(scope&&r?.teardrops?.length&&live?.guardObjects?.(r.teardrops))throw blocked;
        if(touched){
          const s=settled(r,changedDefs);
          if(settle!==null)settle=s&&{library:settle?[...settle.library,...s.library]:s.library};
        }
      }
      // A generic definition the edit took the last part from leaves the library with it (generic-definitions.js).
      const gone=globalThis.WaffleGenericDefinitions?.settle(project,touched,d0,UNDO);
      if(gone?.length&&settle!==null)settle={library:[...(settle?.library||[]),...gone]};
    };
    globalThis.WaffleGenericDefinitions?.before(project,UNDO);
    try{if(UNDO?.duringEdit)UNDO.duringEdit(apply);else apply();}
    catch(error){project=error===blocked && UNDO?UNDO.reject(before):revive(before);current=before.current;assignSelection(before.ids||[before.selected].filter(Boolean),before.selected);refreshDefs();refresh();if(error===blocked)return false;globalThis.WaffleDiagnostics?.failed(error);throw error;}
    if(amending){if(UNDO)UNDO.fork(future);else future=[];}else checkpoint(before,label,targets);
    change({touched:hintOf(touched,d0,settle,prunedMeanderDocs)});
    return scope?{checkpoint:{project,step:history.at(-1),revision},amended:amending}:true;
  }
  // What the settling after an edit changed in the library (mirrored footprints, dynamic connectors' pins), or
  // null when the board's settle failed.
  function settled(r,defs){return pcbEdit&&!r?null:{library:[...(r?.library||[]),...defs]};}
  // What an edit declares, for the undo journal (undo-store.js), with the definitions settling changed. An
  // empty list says only that no item's content changed; the journal then compares everything else.
  function hintOf(t,d,s,prunedDocs){
    if(typeof t==="function")t=t();
    if(!t||!s)return;
    const library=s.library.length?s.library:false;
    const scopes=Array.isArray(t)&&t.some(h=>h&&!h.kind&&(h.doc?.items||h.library===true||Array.isArray(h.library)||h.fields));
    const pruned=prunedDocs?.length&&(!Array.isArray(t)||t.length)?prunedDocs.map(x=>({doc:x,items:[],fields:["lengthTuning"]})):null;
    if(scopes)return [...t,...(pruned||[]),...(library?[{library}]:[])];
    if(pruned)return [{doc:d,items:t},...pruned,...(library?[{library}]:[])];
    return {doc:d,items:t,library};
  }
  function schWireFinish(d,items,allowSplit=false){
    const W=globalThis.WaffleWireEdit,out=[];if(pcb()||!W)return out;
    const ws=items.filter(x=>x.kind==="wire");
    if(ws.length&&W.autoJunctions)out.push(...W.autoJunctions(d,ws));
    if(allowSplit&&items.length===1&&items[0].kind==="part"&&W.splitForPart){const sp=W.splitForPart(d,defs,items[0],{query:b=>view.query(d,defs,b)});if(sp.changed)out.push(...sp.touched);}
    return out;
  }
  // A part transform reports its attached wires as well as the part; following designators may move neighbours.
  function editTransform(item,props,follow=false,ghost=false){
    const d=doc();let moved=[],library=false;
    edit(()=>{moved=A.transformPart(d,item,defs.get(item.def),props,undefined,{defs,query:b=>view.query(d,defs,b),avoidPinShorts:true});
      moved.push(...schWireFinish(d,moved));
      if(follow)moved.push(...followDesignators([item.id]));
      if(ghost)library=pcbEdit?.commitGhost(item)||false;
    },undefined,()=>[{doc:d,items:moved,library}]);
  }
  // git-blame: under Properties, who last changed the selected object (blame.js, lazy; desktop with a Git project only).
  function revealInspector(launch=false){if(inspectorDirty&&$("inspector").getClientRects().length){inspectorVisible=true;inspectInBackground(false,launch);}}
  // A rebuild that Properties did not ask for does not replace a draft there: that would drop the draft and
  // its selection. Background rebuilds are a module arriving (moduleLoaded), a resize, reveal or wake that
  // catches up a dirty panel, and an appearance or Labs change. The rebuild waits until focus leaves the
  // panel, unless an edit or a selection change rebuilds it first. A length field commits on blur through the
  // calculations worker, once numeric-fields.js has loaded, so the held rebuild waits for that commit:
  // rebuilding under it would drop the value. A rejected value keeps its field and its message until it is
  // corrected. Held means dirty too, so a panel hidden before focus leaves still rebuilds when shown again.
  let backgroundInspect=false,inspectorHeld=false,heldPanel=null;
  function typingInInspector(panel){const a=document.activeElement;return !!a&&panel.contains(a)&&a.matches("textarea,[contenteditable=true],input:not([type=checkbox],[type=radio],[type=range],[type=button],[type=color])");}
  function draftInInspector(panel){const N=globalThis.WaffleNumericFields;return typingInInspector(panel)||!!N?.draft&&[...panel.querySelectorAll("input")].some(i=>N.draft(i));}
  function holdInspector(panel){
    inspectorHeld=true;inspectorDirty=true;if(heldPanel===panel)return;heldPanel=panel;
    panel.addEventListener("focusout",e=>{if(!inspectorHeld||panel.contains(e.relatedTarget))return;
      setTimeout(()=>Promise.resolve(globalThis.WaffleLazy?.finishNumericEdits?.(navHost)).catch(()=>true)
        .then(ok=>{if(ok!==false&&inspectorHeld&&!draftInInspector(panel))inspect();}),0);});
  }
  function inspectInBackground(reuseOverview=false,launch=false){
    const was=backgroundInspect;backgroundInspect=true;try{inspect(reuseOverview,launch);}finally{backgroundInspect=was;}
  }
  // reuseOverview: true after an edit (what the panel shows stays where the change summary names nothing it
  // shows), "selection" after a change of selection alone, false when the caller knows of something else.
  function inspect(reuseOverview=false,launch=false){
    chromePanel=false;chromeReuse=true;
    inspectorDirty=!inspectorVisible||!viewportVisible&&!launch;if(inspectorDirty)return;
    if(backgroundInspect&&draftInInspector($("inspector"))){holdInspector($("inspector"));return;}
    inspectorHeld=false;
    const panel=$("inspector"),d=doc(),overview=pcb()&&tool==="select"&&!selectedIds.size&&!globalThis.WafflePCBDraw?.session;
    const facts=overview&&overviewFacts(d),shown=inspectorStamp,aside=!shown&&overviewAside||null;
    // An overview set aside while a selection was shown is put back when it would be built the same.
    inspectorStamp=facts&&globalThis.WaffleUndoStore?.trackOverview?.(d,project,aside?aside.stamp:shown,
      [unit(),globalThis.WaffleBoardShape,globalThis.WaffleComponentClasses,globalThis.WaffleRooms,
        pcbEdit,JSON.stringify(globalThis.WafflePCBEdit?.filters?.pcb),...facts],
      // The Links section joins the built panel on its own and reads no board geometry: open, it holds nothing back.
      aside?true:reuseOverview&&!panel.querySelector("details[open]:not(.intel-links)"));
    if(inspectorStamp?.keep){
      if(aside){setAside(panel,null);overviewAside=null;globalThis.WaffleTooltip?.standing?.(aside.nodes);panel.replaceChildren(...aside.nodes);selectionBuilt=null;}
      return;
    }
    if(!overview&&reuseOverview===true&&selectionStands(panel,d))return;
    if(!overview&&showForm(panel,d,reuseOverview==="selection",shown))return;
    // A control that had the keyboard focus has it again in the panel built anew (a selection filter, a keep-out
    // restriction: the panel is built in the frame after the change, after the control's own handler).
    const focused=document.activeElement,mine=panel.contains(focused),filter=mine&&focused.getAttribute("data-selection-kind"),restriction=mine&&focused.getAttribute("data-keepout-restriction");
    // (A form built again for the object it shows is not kept beside the new one.)
    if(formShown&&!overview&&selectedIds.size===1&&formShown.built.items[0]===selectedItems()[0])forget(formShown);
    setAside(panel,shown);if(overview)overviewAside=null;
    const form=formBuilding=overview?null:{binders:[],folds:[],ok:true};
    try{inspectBody(panel);}finally{formBuilding=null;}
    selectionBuilt=overview?null:selectionStamp(d);
    if(form?.ok&&form.binders.length&&selectionBuilt&&selectionBuilt.items.length===1){
      form.built=selectionBuilt;form.kind=selectionBuilt.items[0].kind;form.mark=panel.querySelector(":scope > .inspect-section:not(.pcb-edit-filter-section)");form.nodes=null;
      const list=forms.get(form.kind)||[];if(!list.length)forms.set(form.kind,list);
      list.unshift(formShown=form);if(list.length>FORMS)list.pop();
    }
    gitBlameLine();if(selected&&selectedIds.size===1&&!pcb())globalThis.WaffleConnectionPreview?.properties(panel,d,active());
    if(filter&&document.activeElement===document.body)panel.querySelector(`[data-selection-kind="${filter}"]`)?.focus({preventScroll:true});
    if(restriction&&document.activeElement===document.body)panel.querySelector(`[data-keepout-restriction="${restriction}"]`)?.focus({preventScroll:true});
  }
  // A form built for one object serves the next of its kind. Each part of the panel that can be given another
  // object says so while it builds (ui.rebinds): which properties may differ between the two objects and
  // still leave what it built right (free), a test of its own (can), and how it takes the object (to). A part
  // that says nothing is built again for every object. The fields that show one property are given the new
  // values; the rest of the form stands, because every other property is the same. A few forms are kept for
  // each kind of object (vias of two sizes, tracks on outer and on inner layers; a large board can have a
  // score of via constructions), and the board's overview beside them: the panel shows one and the others
  // wait, set aside.
  const forms=new Map(),FORMS=32;let formShown=null,formBuilding=null,overviewAside=null;
  // The Links section and the history line join a built panel on their own and follow the selection: they
  // are not the form's, and are made again for each selection.
  const own=n=>!n.classList?.contains("intel-links")&&!n.classList?.contains("blame-line");
  // Nothing in these nodes is under the caret, holds a draft or a control of its own, or has been opened.
  function atRest(nodes,panel){
    const N=globalThis.WaffleNumericFields,busy=i=>i===document.activeElement||N?.draft?.(i)||N?.attached?.(i);
    // (The panel's own lists of its elements are kept by the browser from one call to the next.)
    if(panel){
      for(const x of panel.getElementsByTagName("details"))if((x.open||x._built)&&!x.classList.contains("intel-links"))return false;
      for(const tag of ["input","select","textarea"])for(const i of panel.getElementsByTagName(tag))if(busy(i))return false;
      return true;
    }
    for(const n of nodes){
      if(n.nodeType!==1)continue;
      for(const x of n.matches("details")?[n]:n.querySelectorAll("details"))if(x.open||x._built)return false;
      for(const i of n.querySelectorAll("input,select,textarea"))if(busy(i))return false;
    }
    return true;
  }
  const forget=form=>{
    if(form===formShown)formShown=null;
    const list=forms.get(form.kind),at=list?list.indexOf(form):-1;if(at>=0)list.splice(at,1);
  };
  // What the panel shows, before it is replaced.
  function setAside(panel,overviewStamp){
    const form=formShown;formShown=null;
    if(!overviewStamp&&!form)return;
    const nodes=[...panel.childNodes].filter(own),whole=nodes.length&&atRest(nodes);
    if(overviewStamp)overviewAside=whole?{stamp:overviewStamp,nodes}:null;
    else if(whole&&form.mark?.parentNode===panel)form.nodes=nodes;
    else forget(form);
  }
  // Another project: nothing built for the last one is kept, shown or set aside.
  function dropForms(){forms.clear();formShown=null;overviewAside=null;inspectorStamp=null;selectionBuilt=null;}
  const SELECTION_OWN=2;
  function changedKeys(a,b){
    const keys=[];
    for(const k in a)if(!(k in b))keys.push(k);
    for(const k in b){
      if(!(k in a)){keys.push(k);continue;}
      const u=a[k],v=b[k];
      if(u!==v&&k!=="id"&&!(u&&v&&typeof u==="object"&&typeof v==="object"&&JSON.stringify(u)===JSON.stringify(v)))keys.push(k);
    }
    return keys;
  }
  function showForm(panel,d,same,overviewStamp){
    const E=globalThis.WaffleEditSummary;
    if(!E||selectedIds.size!==1||!pcb()||tool!=="select"||globalThis.WafflePCBDraw?.session||project.numericExpressions?.length)return false;
    const next=selectedItems()[0],list=next&&forms.get(next.kind);
    if(!list?.length)return false;
    let inputs=null;
    for(const form of [...list]){
      const built=form.built,was=built.items[0],there=form===formShown;
      if(built.doc!==d||built.project!==project||there&&form.mark?.parentNode!==panel){forget(form);continue;}
      // The form shown, asked for its own object again, is the caller's to decide: after a change of
      // selection alone it stands, otherwise it is built again.
      if(was===next&&there&&!same)continue;
      // Can this form serve the object? Each part of it is asked. (Which properties differ is worked out
      // only for a part that names the ones it may take.)
      let changed=null;let serves=true;
      for(const b of form.binders){
        const free=typeof b.free==="function"?b.free():b.free;
        if(free!=="*"&&(changed??=changedKeys(was,next)).some(k=>!free.includes(k))||b.can&&!b.can(next)){serves=false;break;}
      }
      if(!serves)continue;
      // Does it still stand? What it reads besides the object is as it was, and nothing in it is in use.
      inputs||=selectionInputs();
      let stands=inputs.length===built.inputs.length;
      for(let i=SELECTION_OWN;stands&&i<inputs.length;i++)stands=inputs[i]===built.inputs[i];
      const S=stands?E.of(d,built.cursor,{project,defs}):null;
      if(!S?.outside||S.outside.any||S.outside.pours||S.objects.has(was.id)||!(there?atRest(null,panel):form.nodes&&atRest(form.nodes))){forget(form);continue;}
      // The form is in the panel before its parts take the object: a part may add a row beside what stands there.
      // (Nothing touched the form while it waited: its tooltips stand, tooltip.js.)
      if(!there){setAside(panel,overviewStamp);globalThis.WaffleTooltip?.standing?.(form.nodes);panel.replaceChildren(...form.nodes);form.nodes=null;formShown=form;}
      else panel.querySelector(":scope > .intel-links")?.remove();
      for(const b of form.binders)b.to(next);
      // (A field shows a plain value: one that differs is given the new value.)
      for(const tag of ["input","select"])for(const i of panel.getElementsByTagName(tag)){const k=i._shows;if(k&&next[k]!==was[k])i._show(next[k]);i._rewire?.();}
      for(const fold of form.folds)fold._rekey();
      if(list[0]!==form){list.splice(list.indexOf(form),1);list.unshift(form);}
      built.items=[next];built.cursor=S.cursor;built.inputs=inputs;selectionBuilt=built;
      gitBlameLine();navEmit("properties");
      return true;
    }
    return false;
  }
  // What Properties shows of a board selection: the selected objects, fields of the document, the project and
  // the library, and of other objects only how many share a union, a group or a via fence, and a tuned
  // length (those selections are not kept). While the change summary names none of these since the panel
  // was built, an edit leaves the panel as it is.
  let selectionBuilt=null;
  const selectionInputs=()=>[selectionVersion,selected,tool,unit(),defs,currentLayers(),globalThis.WafflePCBLayerBar?.otherLayers(navHost),layer,[...hidden].join("\n"),
    JSON.stringify(globalThis.WafflePCBEdit?.filters?.pcb),globalThis.WaffleComponentClasses?.filterValue?.(),globalThis.WaffleComponentClasses?.names?.(doc(),project).join("\n"),
    // The modules that build parts of the panel: one that arrives later adds its rows at the next build.
    pcbEdit,globalThis.WafflePCBSelectionInspector,globalThis.WaffleViaStack,globalThis.WafflePartInspector,globalThis.WaffleSupportPlace,globalThis.WafflePCBDraw,
    globalThis.WafflePCBText,globalThis.WaffleSchObjects,globalThis.WaffleLength,globalThis.WaffleViaFence,globalThis.WaffleDocumentInspector,globalThis.WaffleRules,globalThis.WaffleStackup,
    globalThis.WaffleSchObjectInspector,globalThis.WaffleMultichannel,globalThis.WaffleLibraryStore,globalThis.WaffleGenericPartsUI,globalThis.WafflePCBTextInspector];
  function selectionStamp(d){
    const E=globalThis.WaffleEditSummary;
    if(!E||!pcb()||tool!=="select"||!selectedIds.size||globalThis.WafflePCBDraw?.session)return null;
    const items=selectedItems(),tuned=!!d.lengthTuning?.meanders?.length;
    if(items.some(i=>i.unionId||i.groupId||tuned&&i.kind==="track"))return null;
    const cursor=E.cursor(d,{project,defs});
    return cursor?.stamp?{doc:d,project,cursor,inputs:selectionInputs(),items}:null;
  }
  // Where an object is: what an edit changed of it when it only moved or turned it. Each has its own field
  // in Properties and nothing else there reads it, so the fields are given the new values and the panel stays.
  const PLACED=new Set(["x","y","angle"]);
  function placedOnly(a,b){
    const keys=[];
    for(const k in a)if(!(k in b))return null;
    for(const k in b){
      if(!(k in a))return null;
      const u=a[k],v=b[k];
      if(u===v)continue;
      if(PLACED.has(k)&&typeof u==="number"&&typeof v==="number")keys.push(k);
      else if(!(u&&v&&typeof u==="object"&&typeof v==="object"&&JSON.stringify(u)===JSON.stringify(v)))return null;
    }
    return keys;
  }
  function showPlaced(panel,item,keys){
    // A field under the caret, one holding a draft, and fields bound to expressions are built again as before.
    if(!keys.length)return true;
    if(project.numericExpressions?.length)return false;
    const N=globalThis.WaffleNumericFields,inputs=[...panel.querySelectorAll("input")],todo=[];
    for(const k of keys){
      const shown=inputs.filter(i=>i._shows===k);
      if(shown.length!==1||shown[0]===document.activeElement||N?.draft?.(shown[0]))return false;
      todo.push([shown[0],item[k]]);
    }
    for(const [input,value] of todo)input._show(value);
    return true;
  }
  function selectionStands(panel,d){
    const built=selectionBuilt,E=globalThis.WaffleEditSummary;
    if(!built||!E||built.doc!==d||built.project!==project||panel.querySelector("details[open]:not(.intel-links)"))return false;
    const inputs=selectionInputs();
    if(inputs.length!==built.inputs.length||inputs.some((value,i)=>value!==built.inputs[i]))return false;
    const S=E.of(d,built.cursor,{project,defs});
    if(!S?.outside||S.outside.any||S.outside.pours)return false;
    // The fields act on the objects the panel was built for: another object under a selected id is a new panel.
    const items=selectedItems();
    if(items.length!==built.items.length||items.some((item,k)=>item!==built.items[k]))return false;
    // A part's panel says what the part serves (its placement role, support-placement.js), which follows
    // the other parts: what each is, its nets, its value. A part that only moved or turned leaves that as it was.
    if(items.some(i=>i.kind==="part"))for(const x of S.objects.values()){
      if(x.was?.kind!=="part"&&x.now?.kind!=="part")continue;
      if(!x.was||!x.now||!placedOnly(x.was.item,x.now.item))return false;
    }
    let placed=null;
    for(const id of selectedIds){
      const x=S.objects.get(id);if(!x)continue;
      const keys=selectedIds.size===1&&x.was&&x.now&&x.now.item===items[0]?placedOnly(x.was.item,x.now.item):null;
      if(!keys)return false;
      placed=keys;
    }
    if(placed&&!showPlaced(panel,items[0],placed))return false;
    built.cursor=S.cursor;return true;
  }
  // What a board's collapsed overview shows of its objects. While these stand, an edit leaves the panel as it is.
  function overviewFacts(d){
    const counts=documentItems(d)?.counts;if(!counts)return null;
    const parts=counts.get("part")||0;
    return [parts,counts.get("track")||0,
      !parts&&project.documents.some(x=>x.kind==="schematic"&&x.items.some(i=>i.kind==="part")),
      globalThis.WaffleComponentClasses?.names?.(d,project).join("\n")??""];
  }
  // The objects of the other kind of document that carry a part's link: its symbols on the sheets, its
  // footprints on the boards. A link names a channel after "@"; the objects of that very channel come first,
  // else every object of the link. They are found through an index of each document's links that the change
  // summary keeps from edit to edit (WaffleEditSummary.index): selecting a part reads no list.
  let linkIndex=null;
  function linkedObjects(d,item){
    if(!item.link)return [];
    const M=globalThis.WaffleMultichannel,E=globalThis.WaffleEditSummary,base=l=>M?.baseLink?M.baseLink(l):String(l||"").split("@")[0],want=base(item.link);
    if(E?.index&&(!linkIndex||linkIndex.M!==M))linkIndex={M,index:E.index({keys:(i,x,f,add)=>{if(i.link)add(base(i.link));},outside:()=>false})};
    const channel=item.link.includes("@"),exact=[],all=[];
    for(const x of project.documents){
      if(x.kind===d.kind)continue;
      const list=E?.index?linkIndex.index.read(x,{project,defs}).get(want):x.items.filter(y=>y.link&&base(y.link)===want);
      for(const y of list){if(channel&&y.link===item.link)exact.push([x,y]);if(want)all.push([x,y]);}
    }
    return exact.length?exact:all;
  }
  // The selected objects, found by the journal's index of the document's items (the list is read only
  // when the index does not have them all, as before an added object is recorded).
  function selectedItems(){
    const d=doc(),byId=selectedIds.size?documentItems(d)?.byId:null,out=[];
    if(byId)for(const id of selectedIds){const i=byId.get(id);if(i)out.push(i);}
    return out.length===selectedIds.size?out:d.items.filter(i=>selectedIds.has(i.id));
  }
  function gitBlameLine(){const H=globalThis.WaffleHost,L=globalThis.WaffleLazy;if(!(H?.gitQuery&&H.folderGitGrant||H?.historyQuery&&H.historyPath)||!L||selectedIds.size>1)return;const item=active(),panel=$("inspector");if(!item||!panel)return;
    (globalThis.WaffleBlame?Promise.resolve():L.need("WaffleBlame")).then(()=>{if(active()===item&&panel.isConnected)globalThis.WaffleBlame?.inspector(panel,navHost,item);},()=>{});}
  function documentControls(panel,title,render){
    disclosure(panel,title,s=>{
      if(globalThis.WaffleDocumentInspector)render(globalThis.WaffleDocumentInspector,s);
      else globalThis.WaffleLazy?.appendOnLoad("WaffleDocumentInspector",s,render,info);
    });
  }
  function inspectBody(panel){
    // A lazy extension or selection refresh can rebuild the panel before the browser's toggle event.
    for(const details of panel.querySelectorAll("details[data-disclosure-key]")){
      const key=details._key();
      if(details.open)expanded.add(key);else expanded.delete(key);
      details.ontoggle=null;
    }
    panel.replaceChildren();let item=active(),last=null;const d=doc();if(d.kind==="panel"){globalThis.WafflePanel?.inspect(panel,navHost);return;}if(d.kind==="drawing"&&globalThis.WaffleDrawing){WaffleDrawing.inspect(panel,navHost);return;}pcbEdit?.filterBar(panel);if(pcb()&&globalThis.WafflePCBDraw?.inspectTool(panel))return;
    if(fieldSel&&d.kind==="schematic"&&SF()?.inspect(panel,{doc,defs:()=>defs,edit:(fn,touched)=>edit(fn,undefined,touched),field,section,row,select:id=>{choose(id);inspect();syncTools();draw();}},fieldSel))return;
    if(d.kind==="schematic" && selectedIds.size===1 && globalThis.WaffleReviewNotes?.inspect(panel,item,navHost))return;
    const availableCopper=()=>currentLayers();
    if(selectedIds.size>1){
      // (The selected objects are found through the journal's index, in the order they were selected.)
      const s=section(panel,selectedIds.size+" objects selected"),counts=new Map(),items=selectedItems();
      for(const obj of items){const k=globalThis.WaffleSchObjects?.isFrame(obj)?"frame":obj.kind;counts.set(k,(counts.get(k)||0)+1);}
      for(const [kind,n] of counts)row(s,propLabel[kind]||kind,String(n));
      // A whole via fence is selected (clicking one fence via selects its group): fence properties.
      const fenceId=pcb()&&globalThis.WaffleViaFence?WaffleViaFence.fenceOfSelection(d,selectedIds,items):null;
      const meanderId=!fenceId?activeMeander(d,null,items):null;
      if(fenceId)WaffleViaFence.inspector(panel,{...fenceCtx(),fenceId});
      else if(meanderId)inspectMeander(panel,d,meanderId,items);
      else pcbEdit?.inspectMulti(panel,s);
      return;
    }
    if((routing()&&pcb())||tool==="via"){
      const options=availableCopper().filter(name=>!hidden.has(name));
      const changeLayer=v=>{if(routeSession){routerLayer(v);return;}if(chain.length){chain=[];routeStops=[];routeNet="";info("Layer changed. Click to start a new route.");}layer=v;};
      if(!options.includes(layer))changeLayer(options[0]||"");
      const s=section(panel,toolName(tool));
      field(s,"Copper layer",layer,v=>{changeLayer(v);syncLayerControl();inspect();draw();},{values:options}).disabled=!options.length;
      if(routing())field(s,unitLabel("Width"),routeWidth,v=>{routeWidth=v;routeWidthSet=true;routeSession?.setWidth?.(v);routePointer=null;draw();},{length:true,min:.001});
      field(s,"Net",routeNet,v=>{routeNet=v;},{allowEmpty:true});}
    if(item){
      // A form built for one object serves the next of its kind (showForm). This part of it reads the object's
      // kind and where it is, and takes the next object as its own; a part's rows are given the next part's
      // values (whatNext), and a row whose make-up differs is made again in its place. The parts built
      // elsewhere say the same for themselves (bound): one that says nothing ends the form's keeping.
      const titleOf=i=>i.kind==="part"?i.ref:globalThis.WaffleSchObjects?.isFrame(i)?"Frame":i.calculation?"Calculation":propLabel[i.kind]||"Object";
      const board=pcb()&&item.kind==="part",title=titleOf(item);
      const formed=pcb()&&(item.kind==="via"||item.kind==="track"||item.kind==="graphic"||item.kind==="polygon"||item.kind==="label"||item.kind==="pad"||board)&&!item.calculation,placed="x" in item,arc=!!A.pathArc(item),whatNext=[];
      let def=defs.get(item.def);
      if(formBuilding){
        if(formed)formBuilding.binders.push({free:"*",can:next=>!next.calculation&&("x" in next)===placed&&!!A.pathArc(next)===arc&&(board?!!defs.get(next.def):titleOf(next)===title),
          to:next=>{item=next;def=defs.get(item.def);for(const show of whatNext)show();}});
        else formBuilding.ok=false;
      }
      const bound=fn=>{const f=formBuilding;if(!f){fn();return;}const n=f.binders.length;fn();if(f.binders.length===n)f.ok=false;};
      const editItem=(fn,label,touched)=>edit(fn,label,touched??[item]);const s=section(panel,title);
      // group(key): a named section in a fixed order, whoever asks first; another key is s. A module that
      // loads after shell.js has made the section collapsible gets its body, so its rows collapse too.
      // (A group follows the nearest group before it that stands beside the object's section: one that its
      // owner moved into a section is not a place for the next.)
      const order=board?["Placement","Show on board","3D body","Parameters","Web links"]:item.kind==="part"?["Web links"]:pcb()&&item.kind==="track"?["Mask expansion"]:[],at={};
      const group=(key,node)=>{if(!order.includes(key))return s;const g=at[key]||=((order.slice(0,order.indexOf(key)).reverse().map(k=>at[k]).find(n=>n&&n.parentNode===s.parentNode)||s).after(node||=section(document.createDocumentFragment(),key)),node);
        return g.querySelector(":scope > .ui-collapse > .ui-collapse-content")||g;};
      let linkedParts=null;
      if(item.kind==="part"){
        if(pcb()&&!globalThis.WaffleSupportPlace)globalThis.WaffleLazy?.need?.("WaffleSupportPlace").catch(()=>{});
        const activeFp=board?A.resolveFootprint(def,item):null,fps=A.footprintsOf(def);
        const lib=board?["Footprint",activeFp?.name||def.name]:["Symbol",def.name];
        if(!board)row(s,...lib);
        field(s,"Designator",item.ref,v=>{const share=A.canShareDesignator?A.canShareDesignator(doc(),item,v,defs):{ok:!doc().items.some(i=>i!==item&&i.kind==="part"&&i.ref===v),link:null};if(!share.ok){info("This designator is already in use.");inspect();return;}editItem(()=>{item.ref=v;if(share.link)item.link=share.link;});},{key:"ref"});
        // (The unit a comment is read in follows the part: its family, else the letter its designator begins with.)
        field(s,"Comment",item.value,v=>editItem(()=>{item.value=v;}),{allowEmpty:true,key:"value",valueUnit:true,
          numericUnit:()=>({R:"Ω",C:"F",L:"H"})[String(defs.get(item.def)?.prefix || item.ref || "").charAt(0).toUpperCase()]});
        if(board){
          // The footprints the part can take: a choice of several, or the name of the one.
          const footprint=parent=>{
            const activeFp=A.resolveFootprint(def,item),fps=A.footprintsOf(def);
            if(fps.length>1){
              const fpSel=field(parent,"Footprint",activeFp?.name||fps[0].name,v=>{
                if(pcbEdit&&!pcbEdit.guardLocked([item.id],"Change footprint")){inspect();return;}
                editItem(()=>{
                  const isDef=def.footprint&&String(def.footprint.name||"").trim().toUpperCase()===String(v).trim().toUpperCase();
                  if(isDef)delete item.footprintName;else item.footprintName=v;
                  if(item.pinNets){const next=A.resolveFootprint(def,item);const keep=new Set((next?.pads||[]).map(p=>String(p.number)));item.pinNets=Object.fromEntries(Object.entries(item.pinNets).filter(([k])=>keep.has(k)));}
                });
              },{values:fps.map(f=>f.name)});
              fpSel.dataset.partFootprint="1";
            }else row(parent,"Footprint",activeFp?.name||def.name);
            return parent.lastChild;
          };
          let shown=footprint(s),of=def,named=item.footprintName,choice=A.footprintsOf(def).length>1;
          whatNext.push(()=>{
            if(def===of&&item.footprintName===named)return;
            const several=A.footprintsOf(def).length>1;
            // (The name of the one footprint is written into the row that stands; a choice is made again.)
            if(!several&&!choice)WaffleNavCommon.setPropertyRow(shown,A.resolveFootprint(def,item)?.name||def.name);
            else {const made=footprint(document.createDocumentFragment());shown.replaceWith(made);shown=made;}
            of=def;named=item.footprintName;choice=several;
          });
        }
        let matches=linkedObjects(d,item);
        linkedParts=matches.map(([,y])=>y).filter(y=>y.kind==="part");
        const go=async()=>{
          const owner=doc(), version=selectionVersion;
          let probe=globalThis.WaffleCrossProbe;
          try{probe??=await globalThis.WaffleLazy?.need("WaffleCrossProbe");}catch{/* use the existing matched component */}
          if(doc()!==owner||selectionVersion!==version||probe?.probeSelection())return;
          const [od,oi]=matches[0];selectDocument(od.id);choose(oi.id,true);
        };
        if(board){
          // The section's title is the part's designator; beside it, the way to its symbol when it has one.
          const head=s.firstChild,name=head.firstChild||head.appendChild(document.createTextNode(""));let heading=null;
          const probe=()=>{
            if(!!matches.length===!!heading)return;
            if(heading){heading.replaceWith(head);heading=null;return;}
            heading=el("div",null,"inspect-section-heading");const b=navButton("",go,"ui-icon-button","Show in schematic");b.append(icon("schematic"));
            head.replaceWith(heading);heading.append(head,b);
          };
          probe();
          whatNext.push(()=>{
            name.data=String(item.ref??"");
            matches=linkedObjects(d,item);linkedParts=matches.map(([,y])=>y).filter(y=>y.kind==="part");probe();
          });
        }
        else if(matches.length)s.append(inspectorButton("Show on board",go));
        else if(!pcb()){s.append(inspectorButton("Place footprint on board",()=>{focusedPart=item;if(def.footprint)placeLinked(def);else {swapFootprint=item;showLibrary("pcb");}}));}
      }
      if(globalThis.WaffleSchObjects){
        if(item.kind==="part"){
          // (A part's own schematic rows are built anew for each part.)
          if(!pcb()){if(formBuilding)formBuilding.ok=false;WaffleSchObjects.inspector(s,item,schCtx(editItem));}
          bound(()=>WaffleSchObjects.partParameters(panel,item,def,{...schCtx(editItem),linked:()=>linkedParts,place:node=>group("Web links",node),displace:()=>{delete at["Web links"];}}));
        }
        else if(!pcb())WaffleSchObjects.inspector(s,item,schCtx(editItem));
      }else if(board&&formBuilding)formBuilding.ok=false;
      if(item.kind==="label"&&pcb()&&globalThis.WafflePCBText)bound(()=>WafflePCBText.inspector(s,item,fn=>editItem(()=>fn(item)),unit(),{info}));
      else if(item.kind==="label"||item.kind==="netlabel"){if(formBuilding)formBuilding.ok=false;field(s,"Text",item.text,v=>editItem(()=>{item.text=v;if(item.autoName)delete item.autoName;}));}
      if(!pcb())globalThis.WaffleSchObjects?.directives?.(s,item,schCtx(editItem));
      if("x" in item){
        const p=group("Placement");
        for(const k of ["x","y"])field(p,unitLabel(k.toUpperCase()),item[k],v=>{if(pcbEdit&&!pcbEdit.guardLocked([item.id],"Move")){inspect();return;}item.kind==="part"?editTransform(item,{[k]:v}):globalThis.WaffleSchObjects?.isFrame(item)?nudgeSelection(k==="x"?v-item.x:0,k==="y"?v-item.y:0):editItem(()=>{item[k]=v;});},{length:true,key:k});
        if(item.kind==="part")field(p,"Rotation (°)",item.angle||0,v=>{if(pcbEdit&&!pcbEdit.guardLocked([item.id],"Rotate")){inspect();return;}editTransform(item,{angle:v%360});},{number:true,numericUnit:"deg",key:"angle",or:0,period:360});
      }
      bound(()=>{if(pcb())globalThis.WafflePCBDraw?.inspectItem(s,item);});
      bound(()=>pcbEdit?.inspectItem(s,item,group));
      if(pcb()&&item.kind==="track"&&d.lengthTuning?.meanders?.length&&globalThis.WaffleLength){const meanderId=activeMeander(d,null,[item]);if(meanderId)inspectMeander(panel,d,meanderId,[item]);}
      if(item.kind==="part"){
        const extend=(inspector,target)=>inspector.extend(target,item,def,{pcb:pcb(),unit:unit(),edit:editItem,info,group,definition:i=>defs.get(i.def)});
        if(globalThis.WafflePartInspector)bound(()=>extend(WafflePartInspector,s));
        else {if(formBuilding)formBuilding.ok=false;globalThis.WaffleLazy?.appendOnLoad("WafflePartInspector",s,extend,info);}
        // What the part serves (its placement role) goes after everything else the panel shows.
        if(board)last=()=>bound(()=>globalThis.WaffleSupportPlace?.inspect?.(panel,item));
      }
      if(item.kind==="wire"&&nets().byWire.has(item.id))row(s,"Connected net",nets().byWire.get(item.id));
      if(item.points && ["wire","track"].includes(item.kind) && !A.pathArc(item)){
        disclosure(panel,"Vertices",vs=>{item.points.forEach((p,j)=>{const group=el("div",null,"vertex-row");vs.append(group);for(const [axis,k]of ["X","Y"].map((a,k)=>[a,k]))field(group,axis+(j+1),p[k],v=>editItem(()=>p[k]=v),{length:true});});});}
      
    }else{
      const s=section(panel,pcb()?"Board":"Sheet");
      const b=A.bounds(d.outline);if(pcb()&&b)row(s,"Dimensions",U.value(b[2]-b[0],unit())+" × "+len(b[3]-b[1]));
      const kind=pcb()?"track":"wire",counts=documentItems(d)?.counts;
      let parts=counts?.get("part")||0,lines=counts?.get(kind)||0;
      if(!counts)for(const i of d.items){if(i.kind==="part")parts++;else if(i.kind===kind)lines++;}
      row(s,"Components",String(parts));row(s,pcb()?"Tracks":"Wires",String(lines));
      {/* integ-next: the next step on an empty sheet or board */const sch=pcb()&&!parts&&project.documents.some(x=>x.kind==="schematic"&&x.items.some(i=>i.kind==="part"));
        const next=pcb()?(!parts&&sch?["This board has no components yet. Pull them in from the schematic.","Update PCB Document (Design › Update PCB Document…)","eco"]:!parts?["Empty board. Place a component, or draw on a schematic first.","Place Component (P, C)","library"]:!d.outline.length?["Set the board shape before routing.","Define Board Shape…","board-wizard"]:null)
          :!d.items.length?["Empty sheet. Place a component to start, then wire it up.","Place Component (P, P)","library"]:null;
        if(next)s.append(el("p",next[0],"side-note empty-hint"),inspectorButton(next[1],next[2]));}
      if(pcb()&&!d.outline.length){/* newfix F17: the wizard once, typed coordinates as the alternative */if(!parts)s.append(inspectorButton("Define Board Shape…","board-wizard"));s.append(inspectorButton("Enter Coordinates…",()=>outlineDialog(d)));}
      const parentSheet=!pcb()&&globalThis.WaffleHierarchy?.parentOf(project,d.id);if(parentSheet)s.append(inspectorButton("Up to "+parentSheet.doc.name+" · "+parentSheet.symbol.name,"sch-hierarchy-up"));
    }
    if(!item&&pcb()&&globalThis.WaffleBoardShape&&d.outline.length)disclosure(panel,"Board Shape",s=>{s.classList.add("bsh-section");WaffleBoardShape.properties(s,{doc:d,project,edit:(fn,label,touched)=>edit(fn,undefined,touched),info,pickPoint},{compact:true});});
    if(pcb())documentControls(panel,"Layers",(ui,s)=>ui.layers(s,{d,defs,view,hidden,availableCopper,btn,el,toggle(k,prune){
      if(hidden.has(k))hidden.delete(k);else hidden.add(k);
      if(prune){pruneSelection();syncTools();}inspect();draw();
    }}));
    if(!item&&pcb())documentControls(panel,"Connectivity",(ui,s)=>ui.connectivity(s,showUnrouted,el,inspectorButton));
    if(!item&&!pcb()){
      const conflicts=nets().nets.filter(n=>n.conflict);
      if(conflicts.length){const s=section(panel,"Connectivity");s.append(el("p",conflicts.length+" connected net"+(conflicts.length===1?" has":"s have")+" conflicting labels.","side-note"));}
    }
    if(!item){
      documentControls(panel,"Document settings",(ui,s)=>ui.settings(s,{d,project,pcb:pcb(),field,edit:(fn,touched)=>edit(fn,undefined,touched),unitLabel,btn:inspectorButton,el,outlineDialog}));
      documentControls(panel,"Nets",(ui,s)=>ui.netList(s,{d,pcb:pcb(),nets,highlight,setHighlight,field,row}));
    }
    last?.();
  }
  function refresh(reuseOverview=false,structure=true){globalThis.WaffleSchAppearance?.setProject?.(project);validatePanes();const tabs=folder()?FUI().tabs(folder(),current):project.documents;globalThis.WaffleWorkbench?.sync(globalThis.WaffleProjectWindowClient?.visibleTabs(tabs)??tabs,current,selectDocument,doc().grid,unit());syncUnits();
    if(structure)renderExplorer();
    const projectName=$("project-name"),kind=$("doc-kind"),kindLabel=overview();
    if(projectName&&projectName.textContent!==project.name)projectName.textContent=project.name;
    if(kind&&kind.textContent!==kindLabel)kind.textContent=kindLabel;
    renderComponents();inspect(reuseOverview);syncTools();if(structure)syncSplit();
    syncChannelTabs();
    draw();}
  // A sheet's channel tabs (one per instance of a repeated sheet), also after an edit of a sheet's objects
  // (showEdited), since a port or an off-sheet connector placed or removed can make or end the hierarchy.
  function syncChannelTabs(){
    if(!pcb()){if(globalThis.WaffleChannelTabs)WaffleChannelTabs.sync(navHost);else if(globalThis.WaffleHierarchy&&globalThis.WaffleLazy&&project.documents.filter(d=>d.kind==="schematic").length>1){const insts=WaffleHierarchy.instancesCached(project).instances;if(insts.filter(i=>i.doc.id===current).length>1||doc().items.some(i=>i.kind==="port"||i.kind==="offsheet"||i.schPaint?.offSheet||i.schPaint?.type==="port"))WaffleLazy.need("WaffleChannelTabs").then(m=>{m.sync(navHost);navHost.redraw?.();},()=>{});}}else globalThis.WaffleChannelTabs?.hide?.();
  }
  // After a recorded edit the change summary (edit-summary.js) says what it changed. An edit that changed
  // only objects of the open document, the library or both leaves the tabs, the explorer, the menus and the
  // split as they are (none of them shows the library); the parts list, Properties and the tool controls each
  // redo only what they show of the change.
  let chromeAt=null,summaryAsked=false;
  function editedObjectsOnly(){
    const E=globalThis.WaffleEditSummary,d=doc(),was=chromeAt;
    if(!E){chromeAt=null;if(!summaryAsked){summaryAsked=true;globalThis.WaffleLazy?.need?.("WaffleEditSummary")?.catch?.(()=>{});}return false;}
    const env={project,defs},S=was&&was.doc===d&&was.project===project?E.of(d,was.cursor,env):null;
    const cursor=S?S.cursor:E.cursor(d,env);
    chromeAt=cursor?.stamp?{doc:d,project,cursor}:null;
    const o=S?.outside;
    return !!o&&!o.project&&!o.parameters&&!o.documents&&!o.keys.size;
  }
  // The views follow an edit in the frame (flushChrome); the canvas is asked for that frame at once.
  function refreshEdited(reuseOverview){
    const was=editedAsked?editedReuse:true;
    editedReuse=!was||!reuseOverview?false:was===true?reuseOverview:was;editedAsked=true;viewsLater();draw();
  }
  function showEdited(){
    if(!editedAsked)return;
    const reuse=editedReuse;editedAsked=false;editedReuse=true;
    if(!editedObjectsOnly()){refresh(reuse);return;}
    componentsAsked=true;chromeLater(reuse);if(!pcb())syncChannelTabs();
  }
  // Properties, the tool controls, the parts list and the frame listeners are views of the selection and the
  // document. A call that changes one of those asks for the views, and they are brought up to date once, in the
  // next animation frame callback, before that frame paints (at once on flushChrome(), and whenever something
  // calls inspect() or syncTools() itself): an action does in its own task only what the next call reads, and
  // many edits or selections between two frames draw the views once. A hidden page, which runs no frames,
  // brings them up to date when its task is over.
  // The views have a frame callback of their own, asked for before the canvas asks for its own: the work they
  // start (Properties' observers, a check request) then runs before the canvas paints, and the page is laid out
  // once, after the frame's callbacks: the panes are measured before the views write. (A frame the canvas asked
  // for earlier brings the views up to date first: paintFrame.)
  function viewsLater(){
    if(flushing)return;
    viewsOwed=true;
    if(viewFrame||viewTimer)return;
    if(document.visibilityState==="hidden")viewTimer=setTimeout(flushChrome,0);else viewFrame=requestAnimationFrame(viewsFrame);
  }
  // The views' frame callback. A paint asked for meanwhile follows the work the views started (Properties'
  // observers, a check request) in the same frame, as a microtask queued after theirs. It does not measure the
  // panes again when they were measured before the views wrote: a pane the views resize is redrawn by
  // paneObserver.
  function viewsFrame(){
    viewFrame=0;
    const paints=frame===PAINT_AFTER_VIEWS&&viewportVisible&&!homeFit;
    if(paints)measurePanes();
    inViewsFrame=true;
    try{flushChrome();}finally{inViewsFrame=false;}
    if(frame===PAINT_AFTER_VIEWS)queueMicrotask(()=>{if(frame===PAINT_AFTER_VIEWS)paintFrame(false,paints);});
  }
  function chromeLater(reuseOverview){
    // (An edit and a change of selection in one task: the panel is asked as for the selection.)
    const was=chromePanel?chromeReuse:true;
    chromeReuse=!was||!reuseOverview?false:was===true?reuseOverview:was;chromePanel=chromeTools=true;viewsLater();
  }
  function flushChrome(){
    if(viewFrame){cancelAnimationFrame(viewFrame);viewFrame=0;if(frame===PAINT_AFTER_VIEWS){frame=0;schedule();}}
    if(viewTimer){clearTimeout(viewTimer);viewTimer=0;}
    if(flushing)return;
    flushing=true;viewsOwed=false;
    try{
      followJournal();showEdited();
      if(dirtyAsked)showDirty();
      if(componentsAsked)renderComponents();
      if(chromePanel)inspect(chromeReuse);if(chromeTools)syncTools(true);
      if(framed.size){
        const events=[...framed];framed.clear();
        for(const [t,detail] of events)for(const f of frameListeners.get(t)||[])try{f(detail);}catch(e){globalThis.console?.error?.(e);}
      }
      prepareMark();scheduleAutosave();
    }finally{flushing=false;}
    // What a view asked for while the views were drawn is drawn in the next frame.
    if(editedAsked||dirtyAsked||componentsAsked||chromePanel||chromeTools||framed.size)viewsLater();
  }
  // The journal records the last declared edit, and what the board's own settling keeps from edit to edit
  // (pcb-edit.js recorded()) is brought to its position, in the frame, or before the next edit when that comes
  // first (snapshot()).
  function followJournal(){UNDO?.settleLater?.();if(followAsked){followAsked=false;pcbEdit?.recorded?.();}}
  // In the frame, after the views: the hash the next action's snapshot stores (undo-store.js prepareMark).
  function prepareMark(){if(markAsked){markAsked=false;UNDO?.prepareMark?.();}}
  // The recovery snapshot an edit makes due is asked for in the frame after it (or before its project is parked):
  // it is due seconds later, and the edit's own task does not set it.
  function scheduleAutosave(){if(autosaveAsked){autosaveAsked=false;if(!folder())globalThis.WaffleAutosave?.schedule();}}
  // An input event the browser sends leaves the views it asks for to the frame, like an action a script calls
  // (the host's edit, act and select): a person meets the page only after it. Code that reads a view to act (a
  // menu built from what a panel shows) draws the views first (flushChrome). An event a script sends (a
  // control's click()) ends with them current, as its caller reads them next.
  if(typeof window!=="undefined")for(const type of ["click","dblclick","change","input","submit","keydown","keyup","pointerdown","pointerup","pointercancel","contextmenu"])
    window.addEventListener(type,e=>{if(!e.isTrusted&&viewsOwed)flushChrome();});
  const isObsoleteDef=def=>globalThis.WaffleLibraryStore?.isPlaceable?!WaffleLibraryStore.isPlaceable(def):String(def?.state||"").trim().toLowerCase()==="obsolete";
  const obsoleteDefMessage=def=>globalThis.WaffleLibraryStore?.obsoleteMessage?WaffleLibraryStore.obsoleteMessage(def):(def?.name||def?.id||"This component")+" is marked obsolete and cannot be placed. Replace it with another component or change its lifecycle state.";
  function placeLinked(def){if(isObsoleteDef(def)){info(obsoleteDefMessage(def));return;}const part=focusedPart||swapFootprint,board=A.preferredDocument(project,"pcb",current);if(!board){info("Add a board layout first.");return;}selectDocument(board.id);beginPlace(def,part);swapFootprint=null;}
  let schPlacementClicks=null;
  const prepareSchPlacement=()=>globalThis.WaffleSchPlace?null:globalThis.WaffleLazy?.need("WaffleSchPlace");
  function beginPlace(def,other=null){
    if(isObsoleteDef(def)){info(obsoleteDefMessage(def));return false;}
    resetTools();
    if(!pcb()){
      const ready=prepareSchPlacement();
      if(!ready)globalThis.WaffleSchPlace?.beginPart(def);
      else {
        // On a cold dock placement the first canvas click can arrive before the script.
        const clicks=schPlacementClicks=[],sheet=doc(),owner=project;
        const resume=()=>{
          if(schPlacementClicks!==clicks)return;
          schPlacementClicks=null;
          if(doc()!==sheet||project!==owner){resetTools();syncTools();draw();return;}
          globalThis.WaffleSchPlace?.beginPart(def);
          const angle=ghostAngle;
          for(const click of clicks){
            if(tool!=="place"||pending!==def)break;
            ghostAngle=click.angle;clickTool(click.at,{amend:click.amend});
            if(click.once){if(tool==="place")setTool("select");return;}
          }
          if(tool==="place"&&pending===def){ghostAngle=angle;draw();}
        };
        ready.then(resume,resume);
      }
    }
    tool="place";canvas.focus();pending=def;focusedPart=other;single(null);syncTools();inspect();info("Click to place "+(other?.ref||def.name)+". Space rotates.");draw();
  }
  function placeDefinition(def,kind=doc().kind,close=false){
    if(!def&&!close)return false;
    if(isObsoleteDef(def)){info(obsoleteDefMessage(def));return false;}
    if(!A.geometries(def,kind)){info("This component has no "+(kind==="pcb"?"footprint":"symbol")+".");return false;}
    if(doc().kind!==kind){
      const target=A.preferredDocument(project,kind,current);
      if(!target){info("Add a "+(kind==="pcb"?"board layout":"schematic sheet")+" first.");return false;}
      selectDocument(target.id);
    }
    if(close&&dialog.open)dialog.close();
    beginPlace(defs.get(def.id)||def);
    return true;
  }
  function locateDocumentItem(id){
    const owner=project.documents.find(d=>d.items.some(i=>i.id===id));
    if(owner&&owner.id!==current)selectDocument(owner.id);
    choose(id,true);
  }
  // New component: the symbol editor (schematic) or the IPC wizard (board); library-editor.js is the fallback.
  function newComponent(){const L=globalThis.WaffleLazy,ready=globalThis.WaffleSymbolEditor&&globalThis.WaffleLibrary?Promise.resolve():L?.modules?.().includes("WaffleLibrary")?L.need("WaffleLibrary"):null;if(!ready)return false;const board=libraryTarget==="pcb";dialog.close();ready.then(()=>workflow(board?"footprint-wizard":"component-new"),e=>info(e.message));return true;}
  function showLibrary(kind=null){
    const session=folder();
    if(session && FUI().workflow(session,"library-catalogue",()=>{if(folder()===session)showLibrary(kind);},info))return;
    libraryTarget=kind||doc().kind;query.value="";
    if(libraryTarget==="schematic")prepareSchPlacement()?.catch(()=>{});
    $("new-library-component").onclick=()=>newComponent()||(globalThis.WaffleLibraryEditor||!globalThis.WaffleLazy?Promise.resolve(globalThis.WaffleLibraryEditor):WaffleLazy.need("WaffleLibraryEditor")).then(E=>E.open({
      library:project.library,target:libraryTarget,commit:(def,place)=>{
        edit(()=>project.library.push(def),undefined,[{library:[def]}]);query.value=def.name;renderLibrary();info(def.name+" added to the project library");
        return ()=>{
          if(place){dialog.close();if(swapFootprint)placeLinked(def);else beginPlace(def);}
          else query.focus();
        };
      }
    }),e=>info(e.message));
    globalThis.WaffleShell?.adoptDialog?.(dialog,{title:$("library-heading"),body:[$("library-list"),query.closest("label")],initialFocus:query});
    dialog.showModal();renderLibrary();query.focus();
  }
  function renderLibrary(){
    const C=globalThis.WaffleCatalogue,list=$("library-list"),target=libraryTarget||doc().kind;
    if(!C){
      list.replaceChildren(el("p","Loading component library…","side-note"));
      globalThis.WaffleLazy?.need("WaffleCatalogue").then(()=>{if(dialog.open)renderLibrary();},()=>{
        if(dialog.open)list.replaceChildren(el("p","The component library could not be loaded.","side-note"));
      });
      return;
    }
    const pool=project.library.filter(d=>!d.mirrorOf&&A.geometries(d,target));
    C.render(list,{owner:project,pool,query:query.value,target,ids:new Set(project.library.map(d=>d.id)),footprints:target==="pcb"&&!!swapFootprint,key:"dialog",onChange:renderLibrary,manage:{currentProject:()=>project,edit,info},
      onPick:choice=>{const def=defs.get(choice.id);if(isObsoleteDef(def)){info(obsoleteDefMessage(def));return;}if(!A.geometries(def,target)){renderLibrary();return;}dialog.close();if(swapFootprint)placeLinked(def);else beginPlace(def);}});
  }
  const fileUI=()=>WaffleLazy.need("WaffleEditorFiles");
  const fileDialog=(method,args)=>globalThis.WaffleEditorFiles?WaffleEditorFiles[method](...args):fileUI().then(ui=>ui[method](...args));
  const report=(...args)=>fileDialog("report",args),promptValue=(...args)=>fileDialog("promptValue",args);
  function addDocument(kind){
    const owner=project;
    const open=ui=>{if(project===owner)ui.addDocument(kind,navHost,added=>{
      if(project!==owner)return;
      checkpoint();project.documents.push(added);selectDocument(added.id,[{doc:added,items:[],fields:true}]);canvas.focus();info(added.name+" added");
    });};
    return globalThis.WaffleEditorFiles?open(WaffleEditorFiles):fileUI().then(open);
  }
  // load: the new project's own preparation (its fab preset), done before the last check so nothing closes while it runs.
  function newProject(){return fileDialog("newProject",[{async before(load,newProj){
    const replacingStarter=workspaceProjects.length===1&&starter;
    const t=leave(replacingStarter?{}:{reason:"activate",settled:true});
    try{
      if(!await t.ask())return false;
      await Promise.all([prepareWorkbench(newProj||project,{starterView:false}),WaffleLazy.need("WaffleConnectivity"),load?.()]);
      if(!await t.ready()||!t.current())return false;
      if(replacingStarter){
        if(drag)endDrag(true);checkpoint();leaveFolder();setFileSession({});if(!hasOtherNativeBindings())globalThis.WaffleHost?.clearProjectPath?.();importSessionChanged();
        if(newProj){showProject(newProj,newProj.documents[0].id);t.commit();return "shown";}
      }else{
        const target=newProj||project, docId=target.documents[0].id;
        const nextEntry=makeProjectEntry(target,docId,{starter:false});
        enterNewProjectEntry(nextEntry);
        if(!hasOtherNativeBindings())globalThis.WaffleHost?.clearProjectPath?.();
        globalThis.WaffleAutosave?.detach?.(target);
        showProject(target,docId);
        importSessionChanged();
        notifyGitBindingChanged(false);
        t.commit();return "shown";
      }
      t.commit();return true;
    }finally{t.cancel();}
  },units:()=>globalThis.WafflePref?.get("general.units",project.units)||project.units,fab:newFab,show(p,id){
    if(activeEntry){activeEntry.project=p;activeEntry.current=id;globalThis.WaffleAutosave?.detach?.(p);}
    showProject(p,id);
  },info}]);}
  function outlineDialog(d){
    const show=ui=>{if(d===doc())ui.perimeter(d,{project,apply(points){if(d!==doc())return;edit(()=>{d.outline=points;delete d.boardShape;},undefined,[{doc:d,items:[],fields:["outline","boardShape"]}]);fit();}});};
    if(globalThis.WaffleBoardShapeUI)show(WaffleBoardShapeUI);
    else globalThis.WaffleLazy?.need("WaffleBoardShapeUI").then(show,e=>info(e.message));
  }
  // Every switch to another project is one leave-project transaction (shell/project-io-staging/leave-project.js): editor tabs,
  // notes, notebook editors, foreign drafts, then this prompt, asked in order and again just before the commit.
  const projectPrompt=({dirty:d})=>fileUI().then(ui=>ui.confirmReplace({name:project.name||"Untitled",dirty:d,isDirty:()=>dirty,save:()=>save({all:true})}));
  const leave=(o={})=>globalThis.WaffleLeaveProject.begin(navHost,{prompt:projectPrompt,...o});
  // The commit of replaceProject, in one task after the transaction's last check. mirror: the same project again.
  function switchProject(p,o,mirror){
    if(drag)endDrag(true);if(!starter&&!o.workspaceMirror&&!o.closeProject)checkpoint();
    const H=globalThis.WaffleHost;
    leaveFolder();
    if((o.copy||fileSession.imported||o.importFileSession)&&!hasOtherNativeBindings())H?.clearProjectPath?.();
    if(o.copy)globalThis.WaffleAutosave?.detach?.(p);
    if(o.copy||folder()||fileSession.imported||o.importFileSession)setFileSession(o.importFileSession||{});
    // Close Project: the closed project's Undo journal and layer tabs go with it.
    if(o.closeProject)resetHistory();
    starter=false;showProject(p,(o.workspaceMirror&&o.document)||(!o.starter&&A.preferredDocument(p,"pcb")?.id)||p.documents[0].id,false,false,mirror);
    if(o.starter)starter=true;if(o.dirty===false||o.starter)dirtyState(false);
    importSessionChanged();
    notifyGitBindingChanged(false);
  }
  function attachNewProject(p,o={}){
    const replacingStarter=workspaceProjects.length===1&&starter&&!o.forceNewSlot;
    if(replacingStarter){switchProject(p,o,false);return;}
    const docId=(o.workspaceMirror&&o.document)||(!o.starter&&A.preferredDocument(p,"pcb")?.id)||p.documents[0].id;
    const nextEntry=makeProjectEntry(p,docId,{starter:!!o.starter,dirty:o.dirty!==false&&!o.starter,fileSession:o.importFileSession||{}});
    enterNewProjectEntry(nextEntry,{verifiedProject:o.verifiedProject||null});
    if(o.copy||!o.keepAutosave)globalThis.WaffleAutosave?.detach?.(p);
    if((o.copy||o.importFileSession)&&!hasOtherNativeBindings())globalThis.WaffleHost?.clearProjectPath?.();
    starter=false;
    showProject(p,docId,!!o.deferFit,!!o.clean,false);
    if(o.starter)starter=true;if(o.dirty===false||o.starter)dirtyState(false);
    importSessionChanged();
    notifyGitBindingChanged(false);
  }
  const boxOf=(a,b)=>[Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[0],b[0]),Math.max(a[1],b[1])];
  const pastePoint=p=>touchFree()?p:p.map(v=>A.snap(v,doc().grid));
  function selectable(i,opts=lineOpts()){return view.selectable(i,doc(),opts,defs)&&(!pcbEdit||pcbEdit.selectable(i));}
  function pruneSelection(){const opts=lineOpts();assignSelection(doc().items.filter(i=>selectedIds.has(i.id)&&selectable(i,opts)).map(i=>i.id),selected,true);}
  // (The selected objects by id, not by a pass over the document: a nudge costs what it moves. Inside an edit the
  // journal's index waits for the edit, so a caller there looks them up before it: nudgeSelection.)
  function makeTranslation(frameOnly=false,detach=false,items=selectedItems()){
    return WaffleEditSelection.translation(doc(),defs,items,
      {frameOnly,detach,query:b=>view.query(doc(),defs,b)});
  }
  function nudgeSelection(dx,dy){
    if(!selectedIds.size)return;
    if(pcbEdit&&!pcbEdit.guardLocked(selectedIds,"Nudge",()=>nudgeSelection(dx,dy)))return;
    const items=selectedItems();
    let moved=[];edit(()=>{const t=makeTranslation(false,false,items);t.apply(dx,dy);t.finish();moved=[...t.affected,...followDesignators(t.affected.filter(i=>i.kind==="part").map(i=>i.id))];},undefined,()=>moved);
  }
  // What smart guides read at the start of a drag: the selected objects in list order (by the journal's places for
  // them) and the objects near the view (the spatial index), not the whole list; nothing when the journal
  // cannot place them all.
  function guideSources(){
    const d=doc(),items=selectedItems(),at=new Map();
    for(const i of items){const k=UNDO?.placeOf?.(d,i)??-1;if(k<0)return {};at.set(i,k);}
    return {moving:items.sort((a,b)=>at.get(a)-at.get(b)),query:b=>view.query(d,defs,b)};
  }
  // Re-place the designators of moved or rotated parts (and any they now cover). Call inside edit().
  function followDesignators(ids){
    if(!designatorFollow||!pcb()||!ids.length||!globalThis.WaffleDesignators)return [];
    return WaffleDesignators.apply(doc(),WaffleDesignators.relayout(doc(),defs,ids,{project}))||[];
  }
  function alignCommand(a){
    const guides=globalThis.WaffleGuides;
    if(!guides){info("This feature is unavailable in this build.");return;}
    guides.command(a,{doc,defs:()=>defs,selection:selectedIds,unit,info,promptValue,edit,
      guard:(ids,retry)=>!pcbEdit||pcbEdit.guardLocked(ids,"Move",retry),wires:part=>view.connectedWires(doc(),defs,part),followDesignators});
  }
  function deleteSelection(){
    if(!selectedIds.size)return;
    if(pcbEdit&&!pcbEdit.guardLocked(selectedIds,"Delete",()=>deleteSelection()))return;
    const d=doc(),targets=selectedItems();
    const ids=new Set(targets.map(i=>i.id)),left=[...selectedIds].filter(id=>!ids.has(id));
    const gone=[...targets];
    for(const w of A.implicitPinWires(d,defs,targets,{selected:ids,query:b=>view.query(d,defs,b)}))if(!ids.has(w.id)){ids.add(w.id);gone.push(w);}
    const removedAssertions=targets.some(i=>i.calculation?.primaryAssertionId||i.calculation?.assertions?.length);
    let prunedMeanders=0;
    // The edit names what it removes (the wires that only joined a removed part's pins go with it), and
    // the rule book when a calculation's checks go with it.
    const touched=()=>prunedMeanders||removedAssertions?[{doc:d,items:gone,...(prunedMeanders?{fields:["lengthTuning"]}:null)},...(removedAssertions?[{fields:["rules"]}]:[])]:gone;
    // (Takes them off the list by the places the journal keeps; many, or two objects under one id, by one
    // pass over the list, which removes both.)
    edit(()=>{A.takeItems(doc(),ids);if(pcb()&&d.lengthTuning?.meanders?.length)prunedMeanders=A.pruneOrphanMeanders(doc(),ids);if(removedAssertions)globalThis.WaffleCalculations?.syncRules(project);assignSelection(left);},undefined,touched);
  }
  function storeSelection(copy,cut){
    if(!copy)return;
    const explicit=copy.items.filter(item=>!A.isImplicitWire?.(item)||selectedIds.has(item.id));
    if(cut && (copy.doc!==current || selectedItems().length!==explicit.length || explicit.some(item=>!selectedIds.has(item.id))))
      throw Error("Selection changed. Cut again to remove the selected objects.");
    clipboard=copy;if(cut)deleteSelection();syncTools();
    info(explicit.length+(explicit.length===1?" object":" objects")+(cut?" cut":" copied"));return copy;
  }
  function placePlan(plan){
    if(!plan)return;
    const at=pointer,refreshProperties=tool!=="select"||selectedIds.size||fieldSel;
    resetTools();single(null);paste=plan;pointer=at;tool="paste";
    if(document.activeElement!==canvas)canvas.focus();
    syncTools();if(refreshProperties)inspect();drawPointer();
  }
  async function beginPaste(clip){
    if(!clip)return;
    if(clip.items.some(i=>i.calculation)&&!globalThis.WaffleCalculations){
      const owner=project,sheet=doc(),rev=revision;
      globalThis.WaffleLazy.need("WaffleCalculations").then(()=>{if(owner===project&&sheet===doc()&&rev===revision)beginPaste(clip);},e=>info(e.message));return;
    }
    try{
      const target=doc(), pending=WaffleEditSelection.demand(clip);
      if(pending){await pending;if(doc()!==target)return;}
      const plan=WaffleEditSelection.prepare(project,target,clip,defs);
      placePlan(plan);
      const count=plan.items.filter(i=>!A.isImplicitWire?.(i)).length||plan.items.length;
      info("Click to place "+count+(count===1?" object.":" objects."));
    }catch(error){info(error.message);}
  }
  function currentLayers(){return layerCache??=WaffleCanvas.routingLayers(doc(),defs,{project});}
  // View Configuration (Ctrl+L) reads and drives the same hidden-layer state as the layer tabs.
  const viewConfigCtx={
    hidden:()=>hidden,layer:()=>layer,layerMode:()=>layerMode,
    layers:()=>[...currentLayers(),...WafflePCBLayerBar.otherLayers(navHost)],doc:()=>doc(),defs:()=>defs,
    setLayerMode:m=>{layerMode=m;pruneSelection();inspect();syncTools();draw();},
    redraw:()=>{pruneSelection();syncTools();inspect();draw();}
  };
  globalThis.addEventListener?.("atrium-pcb-appearance",()=>{const bar=$("layer-tabs");if(bar)bar.dataset.layers="";syncTools();inspectInBackground();for(const p of panes)p.version++;draw();});
  // Theme and appearance changes repaint every pane, not just the active one.
  globalThis.addEventListener?.("atrium-theme",()=>{for(const p of panes)p.version++;draw();});
  let shortcutTitlesPending=false;
  globalThis.WaffleKeymap?.onChange?.(()=>{
    if(shortcutTitlesPending)return;
    shortcutTitlesPending=true;
    queueMicrotask(()=>{
      shortcutTitlesPending=false;
      syncSplitTitles(true);syncToolTitles(true);syncUnits();syncUnsavedTitle();pcbEdit?.sync?.();
    });
  });
  const isCopperLayer=k=>WafflePCBAppearance.index(k)>=0;
  const firstCopper=()=>currentLayers().find(k=>!hidden.has(k))||"";
  function ensureCopperLayer(){
    if(isCopperLayer(layer)&&!hidden.has(layer))return true;
    const next=firstCopper();
    if(!next){info("Show a copper layer first.");return false;}
    layer=next;navEmit("layer",layer);
    return true;
  }
  // Copper-only tools can't stay armed on a non-signal layer: Route becomes Place Line there (Multi has
  // nothing to draw on, so Select), and diff pairs and vias go back to Select. Returns the action to run
  // once the layer change has been drawn.
  function leaveCopperTool(v){
    if(isCopperLayer(v)||!["route","route-diffpair","via"].includes(tool))return "";
    const line=tool==="route"&&v&&v!=="Multi";
    setTool("select");
    return line?"pcb-line":"";
  }
  function setActiveLayer(v){
    if(routeSession){
      if(v===layer)return;
      if(!isCopperLayer(v)){info("Routing stays on copper layers.");return;}
      routerLayer(v);return;
    }
    if(v===layer&&!hidden.has(v))return;
    if(chain.length){chain=[];routeStops=[];routeNet="";info("Layer changed. Click to start a new route.");}
    layer=v;navEmit("layer",layer);
    const then=leaveCopperTool(v);
    pruneSelection();inspect();syncTools();draw();
    if(then)dispatchAction(then);
  }
  let loadingLayerBar=false;
  function syncLayerControl(){
    const bar=$("layer-tabs");if(!bar||!pcb())return;
    const prev=layer,copper=currentLayers().filter(k=>!hidden.has(k)),ui=globalThis.WafflePCBLayerBar;
    if(ui&&viewportVisible){
      layer=ui.sync(bar,navHost,copper,layerMode,{refresh:syncLayerControl,setMode:viewConfigCtx.setLayerMode,visibilityChanged:viewConfigCtx.redraw});
    }else if(!copper.includes(layer)&&(isCopperLayer(layer)||hidden.has(layer))){
      layer=(ui?ui.copperTabs(copper,doc(),layer):copper)[0]||"";
    }
    if(layer!==prev){
      navEmit("layer",layer);
      // The layer being routed was hidden. Switching the router would drop a via into the route the
      // user never asked for, so stop the route instead and say why.
      if(routeSession){routeSession.cancel();routeSession=null;routePreview=null;routePointer=null;info("Route cancelled because its layer was hidden.");}
      const then=leaveCopperTool(layer);
      if(then)dispatchAction(then);
    }
    if(ui&&viewportVisible)return;
    if(viewportVisible&&!loadingLayerBar&&globalThis.WaffleLazy){
      loadingLayerBar=true;
      WaffleLazy.need("WafflePCBLayerBar").then(()=>{loadingLayerBar=false;syncLayerControl();},e=>{loadingLayerBar=false;if(pcb()&&viewportVisible)info(e.message);});
    }
  }
  function measureText(a,b){
    const dx=b[0]-a[0],dy=b[1]-a[1],d=Math.hypot(dx,dy),other=unit()==="mil"?"mm":"mil";
    return (pcb()?"Board":"Sheet")+" distance "+len(d)+" ("+U.format(d,other)+")   Δx "+len(dx)+"   Δy "+len(dy);
  }
  // Schematic route completion needs contact geometry only. PCB routes and vias also need the net.
  function netAt(p) {
    const board=pcb(),opts=lineOpts();
    for(const i of view.query?.(doc(),defs,[p[0]-.001,p[1]-.001,p[0]+.001,p[1]+.001])||doc().items){
      if(i.kind==="part")for(const pin of A.pins(i,defs.get(i.def),doc().kind)){
        if(!pin.hidden&&(!board||WaffleCanvas.canContact(pin,i,opts))&&A.same(pin.at,p))return {hit:true,net:board?(i.pinNets?.[pin.number]??pin.net??""):""};
      }
      if(board&&!WaffleCanvas.canContact(i,null,opts))continue;
      if(["pad","via","junction","netlabel"].includes(i.kind)&&A.same([i.x,i.y],p))return {hit:true,net:i.net||i.text||""};
      if(!board&&i.kind!=="bus"&&globalThis.WaffleSchObjects?.KINDS.has(i.kind)&&WaffleSchObjects.hotspots(i).some(q=>A.same(q,p)))return {hit:true,net:i.text||""};
      if((i.kind==="track"||i.kind==="wire"&&!A.isImplicitWire?.(i))&&i.points.some((q,n)=>n&&A.nearSegment(p,i.points[n-1],q)<.00011))return {hit:true,net:i.net||""};}
    return {hit:false,net:""};
  }
  function commitRoute(){
    routeStops=[];
    if(chain.length<2){
      chain=[];
      if(wireAtCursor)setTool("select");else draw();
      return;
    }
    checkpoint();
    const made=pcb()?{id:uid(),kind:"track",points:chain,width:routeWidth,layer,net:routeNet}:{id:uid(),kind:"wire",points:chain};
    doc().items.push(made);
    // (A wire may gain junctions where it meets others: they are added with it.)
    const added=[made,...(pcb()?[]:globalThis.WafflePrefs?.junctions?.(doc(),made)||[])];
    chain=[];routeNet="";
    if(wireAtCursor){const at=pointer;resetTools();pointer=at;}
    change({touched:{doc:doc(),items:added}});
    info(pcb()?"Track placed":"Wire placed");
  }
  function clickTool(p,opts){
    if(tool==="pick-point"){const r=pickResolve;pickResolve=null;setTool("select");r?.(p);return;}
    if(tool==="sch-place"){Promise.resolve(globalThis.WaffleSchObjects?.click(p)).catch(e=>info(e.message));return;}
    if(tool.startsWith?.("length-tune")){lengthClick(p);return;}
    if(tool==="measure"){
      if(!measureStart || measureEnd){measureStart=p;measureEnd=null;info("Click the second measurement point.");}
      else {measureEnd=p;info(measureText(measureStart,measureEnd));}
      draw();return;
    }
    if(tool==="move-object"){
      if(!movingObject){
        const item=view.hit(doc(),defs,pointer||p,lineOpts());if(!item)return;
        if(pcbEdit&&!pcbEdit.guardLocked([item.id],"Move",()=>{movingObject={item,anchor:p};ghostAngle=item.angle||0;choose(item.id);draw();}))return;
        movingObject={item,anchor:p};ghostAngle=item.angle||0;choose(item.id);
        info("Click to place. Escape cancels the move.");draw();return;
      }
      const item=movingObject.item,preview=moveProjection(p),delta=p.map((n,i)=>n-movingObject.anchor[i]);
      if(delta.some(n=>n!==0) || item.kind==="part"&&preview.angle!==(item.angle||0) || pcbEdit?.state.ghostFlip){
        if(item.kind==="part")editTransform(item,{x:preview.x,y:preview.y,angle:preview.angle},false,true);
        else if(globalThis.WaffleSchObjects?.isFrame(item)){const move=makeTranslation(clickCtrl);edit(()=>{move.apply(...delta);move.finish();},undefined,()=>move.affected);}
        else edit(()=>A.moveItem(item,...delta),undefined,[item]);
      }
      setTool("select");choose(item.id);return;
    }
    if(tool==="paste"&&paste){
      const placed=paste;
      // (On a sheet, pasted wires get their junctions and a pasted part splits the wire it lands on.)
      let ids,wired=[];
      if(!edit(()=>{ids=placed.commit(p);const d=doc();if(!pcb()){const idSet=new Set(ids);wired=schWireFinish(d,d.items.filter(i=>idSet.has(i.id)),true);}resetTools();assignSelection(ids);},undefined,()=>{const t=globalThis.WafflePastePlan?.touched(doc(),ids,placed)||[];return wired.length?[...t,{doc:doc(),items:wired}]:t;}))return;
      const again=placed.again?.(),count=placed.items.filter(i=>!A.isImplicitWire?.(i)).length||placed.items.length;
      if(again){paste=again;pointer=p;tool="paste";syncTools();draw();info("Stamped "+count+(count===1?" object":" objects")+". Click for another; Escape or right-click ends.");return;}
      info(count+" placed");return;
    }
    if(tool==="split-wire"||tool==="junction"){
      const plan=WaffleWireEdit.place(doc(),tool,p,5/view.scale(),bounds=>view.query(doc(),defs,bounds));
      let made;if(plan.changed)edit(()=>{made=plan.apply();},undefined,()=>made);info(plan.message);return;
    }
    if(pcb()&&(routing()||tool==="via")&&!layer){info("Show a copper layer to route or place a via.");return;}
    if(tool==="place"&&pending){if(schPlacementClicks){schPlacementClicks.push({at:p,angle:ghostAngle,amend:!!opts?.amend});return;}if(focusedPart&&doc().items.some(i=>i.kind==="part"&&i.ref===focusedPart.ref)){info(focusedPart.ref+" already exists on this board.");return;}checkpoint(undefined,undefined,undefined,!!opts?.amend);const part=A.instantiate(project,pending,p,ghostAngle,focusedPart),repeat=!pcb()&&!focusedPart&&globalThis.WaffleSchPlace;if(repeat)WaffleSchPlace.decorate(part,pending,project,doc());else if(!pcb()&&!focusedPart&&(A.unitCount(pending)||1)>1)part.unit=1;
      if(pcb()&&focusedPart){const sd=project.documents.find(d=>d.items.includes(focusedPart));if(sd){const n=globalThis.WaffleHierarchy?WaffleHierarchy.sheetNets(project,sd,defs):A.connectivity(sd,defs);for(const pad of A.pins(part,pending,"pcb"))part.pinNets[pad.number]=n.byPin.get(focusedPart.id+"/"+pad.number)||"";}}
      doc().items.push(part);const wired=schWireFinish(doc(),[part],true),placed={doc:doc(),items:[part,...wired],library:pcbEdit?.commitGhost(part)||false};if(repeat){change({touched:placed});const placedLabel=A.gateLabel?A.gateLabel(part,pending).ref:part.ref,nextGhost=WaffleSchPlace.ghostPart(pending,project,doc()),nextLabel=A.gateLabel?A.gateLabel({...nextGhost,def:pending.id},pending).ref:nextGhost.ref;info(placedLabel+" placed. Click to place "+nextLabel+"; Tab edits, Escape or right-click ends.");return;}resetTools();single(part.id);change({touched:placed});info((!pcb()&&A.gateLabel?A.gateLabel(part,pending).ref:part.ref)+" placed");}
    else if(routeArm)routeArm.anchor??={point:pointer||p,revision,layer};
    else if(useRouter())routerClick(p);
    else if(tool==="route"){const n=netAt(p);if(chain.length){if(pcb()&&n.net&&routeNet&&routeNet!==n.net){info("This terminal belongs to "+n.net+".");return;}if(!routeNet&&pcb())routeNet=n.net;
      const a=chain.at(-1);if(A.same(a,p)){commitRoute();return;}chain.push(...routePath(a,p).slice(1));routeStops.push(chain.length);if(n.hit)commitRoute();else draw();}
      else {chain=[p];routeStops=[1];if(pcb()&&n.net)routeNet=n.net;info("Click or Enter adds a corner. Escape finishes the placed path.");draw();}}
    else if(tool==="via"){
      const net=netAt(p).net||routeNet, at={id:uid(),x:p[0],y:p[1],net};
      let via;
      try { via=globalThis.WaffleViaStack?WaffleViaStack.place(doc(),at,{project,defs,obeyRules:true}):{...at,kind:"via",diameter:.84,drill:.4,layer:"Multi"}; }
      catch(e){info(e.message);return;}
      edit(()=>doc().items.push(via),undefined,[via]);
    }
    else if(tool==="label"&&!pcb()&&globalThis.WaffleSchPlace)WaffleSchPlace.placeLabel(p,{edit,doc,info});
    else if(tool==="label"){
      const target=doc(),owner=project,board=pcb();
      const prompt=()=>{
        if(project!==owner||doc()!==target||tool!=="label")return;
        promptValue(board?"Board text":"Net name",board?"Text":"SIGNAL",text=>{
          // Text follows the current non-signal layer, except keep-out layers: an item there is a keep-out.
          const textLayer=board?(layer&&layer!=="Multi"&&!isCopperLayer(layer)&&!/^keep-?out/i.test(layer)?layer:"Silk"):undefined;
          const made={id:uid(),kind:board?"label":"netlabel",x:p[0],y:p[1],text,...(board?{layer:textLayer,size:1}:{})};
          if(project===owner&&doc()===target)edit(()=>target.items.push(made),undefined,[made]);
        });
      };
      if(!board||!lazyRetry("place-board-text","WafflePCBText",prompt))prompt();
    }
  }
  // Interactive routing on boards. First click starts a session on the net under the cursor;
  // each click anchors, Ctrl+click auto-completes, Escape or right-click commits as one undo step.
  function routerClick(p){
    if(!routeSession){
      const at=routeStart(p),o={net:at.net,layer,start:at.point,revision,project,...routePrefs,...WaffleRouteFeel.routeOptions(routePrefs.corner,routePrefs.mode)};
      if(routeFromNet&&!routeFromNet.includes(at.net)){info("Choose a pad or track of "+routeFromNet.join(" or ")+".");return;}
      if(routeCornerOverride)o.corner=routeCornerOverride;
      if(routeModeOverride)o.mode=routeModeOverride;
      if(routeWidthSet)o.width=routeWidth;
      try{
        if(tool==="route-diffpair"){if(!globalThis.WaffleDiffPair)throw Error("Differential pair routing is unavailable in this build.");routeSession=WaffleDiffPair.begin(doc(),defs,o);}
        else{if(corridorLost())return;routeSession=WaffleRouter.begin(doc(),defs,corridorHere()?{...o,corridor:corridorNow()?.points}:o);}
      }catch(e){routeSession=null;info(e.message);return;}
      routeCornerOverride=null;routeModeOverride=null;routePreview=routeSession.move(p);routeStatus();draw();return;
    }
    if(clickCtrl&&routeSession.complete){const r=routeSession.complete(p);routePointer=null;if(r?.done){finishRoute();return;}if(r?.ok){routePreview=routeSession.move(p);if(r.message)info(r.message);else routeStatus();}else info(r?.message||"Couldn't complete this connection automatically.");draw();return;}
    routePreview=routeSession.move(p);const r=routeSession.click();routePointer=null;
    if(r?.done)finishRoute();else{routeStatus();draw();}
  }
  // Altium starts a route from the pad or track under the cursor (route-feel.js start).
  function routeStart(p){return WaffleRouteFeel.start(p,{netAt,pointer,opts:lineOpts(),view,doc:doc(),defs});}
  function finishRoute(){
    const s=routeSession;if(!s)return;const pre=routePreview;routeSession=null;routePreview=null;
    const st=s.state||{};if(st.mode)routePrefs.mode=st.mode;if(st.corner)routePrefs.corner=st.corner;
    const plan=s.commit();
    if(plan&&(plan.add?.length||plan.modify?.length||plan.remove?.length)){
      const touched=[];
      if(!edit(()=>WaffleRouter.apply(doc(),plan,touched),undefined,touched))return;
      globalThis.WaffleRouteFeel?.committed(plan,pre);
      const meta=plan.lengthP!=null?" · "+len(plan.lengthP)+" (skew "+len(Math.abs(plan.skew||0))+")":plan.length?" · "+len(plan.length):"";
      info((tool==="route-diffpair"?"Differential pair placed":"Track placed")+meta);
    }
    else draw();
  }
  function routerLayer(v){
    const r=routeSession.switchLayer(v);
    if(!r?.ok){info(r?.message||"Can't change layer here.");syncTools();return;}
    layer=v;routePointer=null;info(r.message||"Layer "+v);syncTools();inspect();draw();
  }
  function routeStatus(){if(routePreview&&globalThis.WaffleRouteFeel)info(WaffleRouteFeel.status(routePreview,len));}
  // Track tools pick tracks only (view.hit kinds), so a track running inside a footprint's
  // courtyard is found rather than the footprint (round 3, bug 2).
  function trackHit(p){return view.hit(doc(),defs,p,{...lineOpts(),kinds:["track"]});}
  // Interactive length tuning (Route menu, T R / T I): the first click picks a track
  // segment, moving previews the meander, the second click commits as one undo step.
  function activeMeander(d=doc(),at=null,items=null){
    const L=globalThis.WaffleLength;
    if(!pcb()||!d?.lengthTuning?.meanders?.length||!L)return null;
    if(at){
      const hit=L.meanderOfSelection?.(d,selectedIds,at,true,items)||L.meanderOfItem?.(d,active(),at,true);
      if(hit){activeMeanderId=hit;return hit;}
    }
    const list=L.meandersOfSelection?L.meandersOfSelection(d,selectedIds,items):[];
    if(activeMeanderId&&list.includes(activeMeanderId))return activeMeanderId;
    if(list.length)return activeMeanderId=list[0];
    return (!items||items.length<=1)&&L.meanderOfItem?.(d,active(),at)||null;
  }
  function inspectMeander(panel,d,meanderId,items=null){
    const L=globalThis.WaffleLength;
    if(!L||!meanderId)return;
    const list=(L.meandersOfSelection?.(d,selectedIds,items)||[]).map(id=>L.meanderById(d,id)).filter(Boolean);
    L.inspector(panel,{doc:d,defs,project,edit,info,len,units:unit(),
      ui:{section,row,field,button,actions:(...b)=>{const a=el("div",null,"inspect-actions");a.append(...b);return a;}},
      meanders:list,selectMeander:id=>{activeMeanderId=id;inspect();draw();},
      guard:(ids,label)=>!pcbEdit||pcbEdit.guardLocked(ids,label),
      startRetune:startMeanderRetune,
      select:ids=>{assignSelection(ids);inspect();syncTools();draw();},meanderId});
  }
  function commitLengthPlan(d,plan,label){
    const L=globalThis.WaffleLength;
    if(!L?.hasPlanChanges?.(plan))return false;
    const byId=documentItems(d)?.byId;
    const touched=L.planHint?L.planHint(d,planItems(plan)):[{doc:d,items:planItems(plan),fields:["lengthTuning"]}];
    return edit(()=>L.applyPlan(d,plan,{byId}),label,touched);
  }
  function meanderSelection(d,plan,meanderId){
    const next=meanderId?WaffleLength.meanderById?.(d,meanderId):null;
    return next?WaffleLength.meanderItems(d,next).map(i=>i.id):plan.add?.length?plan.add.map(i=>i.id):plan.modify?.length?plan.modify.map(m=>m.id):[];
  }
  function finishMeanderPlan(d,plan,label,meanderId,okMsg,failMsg){
    if(commitLengthPlan(d,plan,label)){
      assignSelection(meanderSelection(d,plan,meanderId));syncTools();
      if(plan.failed?.length)info(plan.failed[0].reason);else if(okMsg)info(okMsg);
      return true;
    }
    if(plan?.failed?.length)info(plan.failed[0].reason||failMsg);
    return false;
  }
  function startMeanderRetune(meanderId,kind){
    if(!pcb()||!globalThis.WaffleLength)return;
    const d=doc(),def=WaffleLength.meanderById?.(d,meanderId);
    const lockedIds=def?WaffleLength.meanderItems(d,def).map(i=>i.id):[];
    if(pcbEdit&&lockedIds.length&&!pcbEdit.guardLocked(lockedIds,"Retune meander"))return;
    let sess;
    try{
      sess=WaffleLength.begin(d,defs,{meanderId,pair:kind==="pair"||kind==="skew",skew:kind==="skew",revision,project});
    }catch(e){info(e.message);return;}
    resetTools();
    tool=kind==="pair"?"length-tune-pair":kind==="skew"?"length-tune-skew":"length-tune";
    lengthSession=sess;lengthPointer=null;syncTools();inspect();draw();
    info("Move cursor to retune meander; click to commit, Tab for properties, Escape to cancel.");
  }
  function lengthClick(p){
    if(lengthSession){
      updateTuning(pointer||p);const s=lengthSession,plan=s.commit(),pr=s.properties();lengthSession=null;lengthPointer=null;
      for(const k of ["style","amplitude","gap","miter","sides","rounding"])if(pr[k]!=null&&!(pr.phase&&k==="style"))lengthPrefs[k]=pr[k];
      if(commitLengthPlan(doc(),plan,"Length tuning")){
        const d=doc(),nextId=plan.meanders?.set?.[0]?.id;
        if(selectedIds.size&&[...selectedIds].some(id=>plan.remove?.includes(id)||plan.modify?.some(m=>m.id===id))){
          const sel=meanderSelection(d,plan,nextId);
          if(sel.length)assignSelection(sel);syncTools();inspect();
        }
      }
      info("Click another track to tune, or Escape to finish.");draw();return;
    }
    const d=doc(),at=pointer||p,item=trackHit(at);
    if(!item){info("Click a track to tune.");return;}
    const hitId=tool!=="length-tune-phase"&&WaffleLength.meanderOfItem?.(d,item,at,true);
    const me=hitId?WaffleLength.meanderById?.(d,hitId):null;
    if(me){startMeanderRetune(me.id,me.kind);return;}
    const guardIds=[item.id];
    if(tool==="length-tune-pair"||tool==="length-tune-skew"){
      const partner=WaffleLength.pairPartner?.(d,item.net)?.partner;
      if(partner)for(const t of d.items||[])if(t.kind==="track"&&t.net===partner&&t.layer===item.layer)guardIds.push(t.id);
    }else if(tool==="length-tune-phase"&&item.net){
      for(const t of d.items||[])if(t.kind==="track"&&t.net===item.net&&t.layer===item.layer&&t.id!==item.id)guardIds.push(t.id);
    }
    if(pcbEdit&&!pcbEdit.guardLocked(guardIds,"Length tuning"))return;
    try{lengthSession=WaffleLength.begin(d,defs,{trackId:item.id,at,pair:tool!=="length-tune",skew:tool==="length-tune-skew",phase:tool==="length-tune-phase",revision,project,...lengthPrefs});
      lengthPointer=null;updateTuning(at);draw();}
    catch(e){lengthSession=null;info(e.message);}
  }
  function lengthProperties(pr){
    const session=lengthSession;
    WaffleLength.properties(pr,{unit:unit(),info,closed:()=>canvas.focus(),apply(values){
      if(session!==lengthSession)return;updateTuning(pointer);const r=session.set(values);if(r?.gauge?.text)info(r.gauge.text);draw();
    }});
  }
  function prewarmRouter(){if(useRouter()){
    globalThis.WaffleLazy?.need?.("WaffleRouteSuggest").catch(()=>{});
    if(!globalThis.WafflePower?.efficient?.())try{WaffleRouter.world(doc(),defs,{revision,project});}catch{}
  }}
  // Arm the real tool immediately. Only its first anchor is retained if the JS is still loading.
  function armRouter(){
    const L=globalThis.WaffleLazy;
    if(!L||L.has("WaffleRouter")){prewarmRouter();return;}
    const request=routeArm={anchor:null,steps:0},status=$("status").textContent;
    info("Loading…");
    L.need("WaffleRouter").then(()=>{
      if(routeArm!==request)return;
      routeArm=null;
      if(loadingStatus())info(status);
      prewarmRouter();
      if(request.steps)cycleConflict(request.steps);
      const at=request.anchor;
      if(at&&at.revision===revision&&at.layer===layer){
        const next=pointer;
        pointer=at.point;
        try{clickTool(snapAt(pointer));}catch(error){info(error.message);}finally{pointer=next;}
      }
      drawPointer();
    },error=>{if(routeArm!==request)return;setTool("select");info(error.message);});
  }
  function cycleConflict(step){
    if(!useRouter())return;
    const ms=WaffleRouter.modes;
    if(routeSession){routeSession.cycleMode(step);routePrefs.mode=routeSession.state?.mode;routePointer=null;}
    else {
      const cur=routeModeOverride||WaffleRouteFeel.routeOptions(routePrefs.corner,routePrefs.mode).mode||ms[0];
      routeModeOverride=routePrefs.mode=ms[(ms.indexOf(cur)+step+ms.length)%ms.length];
    }
    info(WaffleRouter.modeNames?.[routePrefs.mode]||routePrefs.mode);draw();
  }
  let webPicker;
  async function openWebFiles(input){
    let handles;
    try{handles=await showOpenFilePicker({multiple:input.multiple});}
    catch(error){if(error.name!=="AbortError")input.click();return;}
    const files=await Promise.all(handles.map(async handle=>
      Object.defineProperty(await handle.getFile(),"fileHandle",{value:handle})));
    return importFiles(files);
  }
  function openFilePicker(extensions){
    if(openBusy||webPicker)return;
    const source=$("file-input"), input=extensions?document.createElement("input"):source;
    if(extensions){input.type="file";input.multiple=true;input.accept=extensions.join(",");input.onchange=()=>importFiles(input.files);}
    if(globalThis.WaffleHost)WaffleHost.open(extensions).then(files=>importFiles(files)).catch(error=>info(error.message));
    // The browser API rejects KiCad's underscore suffixes in a type filter. The
    // normal intake still validates selected formats after this multi-file chooser.
    else if(!extensions&&location.protocol!=="file:"&&globalThis.isSecureContext&&typeof showOpenFilePicker==="function")
      webPicker=openWebFiles(input).catch(error=>info(error.message)).finally(()=>{webPicker=null;});
    else input.click();
  }
  async function importFiles(files,o={}){
    if(openBusy||!files?.length&&!o.directories?.length)return false;
    const selection=Array.from(files || []);
    openBusy=true;
    // Something is opening: the start page waiting on a chooser closes now (start-page.js).
    try{globalThis.dispatchEvent?.(new CustomEvent("atrium-opening",{detail:{into:!!o.into}}));}catch{}
    try{
      if(!o.directories?.length&&selection.length&&selection.every(f=>/\.(stackup|rul)$/i.test(f?.name||""))){
        if(selection.length!==1){info("Open one .stackup or .RUL file at a time.");return false;}
        const file=selection[0],isStackup=/\.stackup$/i.test(file.name);
        const board=pcb()?doc():A.preferredDocument(project,"pcb",current);
        if(!board){info("Open a PCB document to import "+file.name+".");return false;}
        if(board.id!==current)selectDocument(board.id);
        const action=isStackup?"import-stackup":"import-rules";
        const wf=globalThis.WaffleEditorWorkflows&&(isStackup?globalThis.WaffleAltiumStackup&&globalThis.WaffleStackup&&globalThis.WaffleImpedance&&globalThis.WaffleRigidFlex:globalThis.WaffleRules)
          ? WaffleEditorWorkflows
          : await WaffleLazy.need(isStackup?["WaffleEditorWorkflows","WaffleAltiumStackup","WaffleStackup","WaffleImpedance","WaffleRigidFlex"]:["WaffleEditorWorkflows","WaffleRules"]).then(()=>WaffleEditorWorkflows);
        await (isStackup?wf.importStackup(workflowContext(action),file):wf.importRules(workflowContext(action),file));
        return true;
      }
      return await (await fileUI()).open(selection,o,{host:navHost,info,folderUI,folderContext,context:workflowContext,leave,adopt,fitOpened});
    }
    finally{openBusy=false;}
    function adopt({after,newDoc,openLib,libraryTarget:target},imported){
      if(drag)endDrag(true);
      const session=folder();
      if(session&&(openLib||o.into)){
        FUI().mergeImported(session,after,navHost);
        if(openLib)libraryTarget=target;else selectDocument(newDoc);
        return;
      }
      if(!openLib&&!o.into){
        const replacingStarter=workspaceProjects.length===1&&starter;
        if(replacingStarter){
          checkpoint();leaveFolder();setFileSession(imported||{});
        }else{
          const nextEntry=makeProjectEntry(after,newDoc,{starter:false,fileSession:imported||{}});
          enterNewProjectEntry(nextEntry);
          globalThis.WaffleAutosave?.detach?.(after);
        }
        showProject(after,newDoc,true);if(!imported)importSessionChanged();
        notifyGitBindingChanged(false);
        return;
      }
      checkpoint();
      project=after;
      if(!openLib&&newDoc!==current)selectDocument(newDoc,true);else change();
      if(openLib){libraryTarget=target;const d=A.preferredDocument(project,target,current);if(d&&d.id!==current)selectDocument(d.id);}
    }
  }
  // same: the same project again (a workspace window's mirror refresh, a save reopening its folder); open
  // document views stay (doc-views.js).
  function showProject(p,id,deferFit=false,clean=false,same=false){
    const replacement=p!==project;
    if(replacement){
      globalThis.WafflePCBLayerBar?.release($("layer-tabs"));
      for(const pane of panes){pane.view?.invalidate?.();if(pane.view)globalThis.WaffleCanvasGPU?.release?.(pane.view.internals());}
    }
    project=p;current=id;dropForms();if(activeEntry){activeEntry.project=p;activeEntry.current=id;}navEmit("replace",replacement&&!same?undefined:{sameProject:true});documentViews.clear();globalThis.WaffleMessages?.clear?.(null,{replacement});single(null);
    hidden=new Set();highlight="";schematicNetHighlight=null;resetTools();
    if(clean){
      revision++;starter=false;dirtyState(false);refreshDefs(true);refresh();
      globalThis.WaffleExtensions?.notify("documentChanged");
    }else change();
    globalThis.WaffleExtensions?.notify("activeDocumentChanged");
    if(!deferFit)fit();
  }
  function save(o={}){
    const mirror=mirrorWorkspace();
    if(mirror&&o.as){info("Use Save As in the project’s main window.");return Promise.resolve(false);}
    const field=document.activeElement, session=fileSession, documentId=current;
    const pending=session.imported;
    if(pending)o={...o,anchor:o.anchor||field};
    field?.blur?.();
    const numeric=globalThis.WaffleNumericFields;
    const commit=field?.waffleNumericWaiting ? WaffleLazy.need("WaffleNumericFields").then(ui=>ui.commitField(field)) :
      numeric?.draft?.(field) ? numeric.commitField(field) : null;
    const fail=error=>{info(error.message);return false;};
    const write=()=>afterWorkspaceGesture(()=>{
      if(fileSession!==session||mirror&&current!==documentId)return false;
      if(mirror)return forwardMirror("save",{all:o.all===true});
      const target=current===documentId?doc():docById(documentId)||doc(), whole=o.all||o.as||!folder(), owner=project;
      const copper=globalThis.WafflePolygonPour?.live?.pendingSave?.(whole||o.only?undefined:target,o.only);
      if(copper){info("Updating copper pours…");return copper.then(()=>fileSession===session&&project===owner&&saveCommitted(o,pending,target.id),fail);}
      return saveCommitted(o,pending);
    });
    const settle=()=>{const edits=globalThis.WaffleLazy?.finishNumericEdits?.(navHost);return edits?edits.then(ok=>ok&&write(),fail):write();};
    return commit?commit.then(ok=>ok&&settle(),fail):settle();
  }
  function saveCommitted(o,pending,documentId){
    if(folder()?.standalone && o.as)return folder().standalone.copyOriginal();
    const context=()=>folderContext(documentId);
    if(folder()&&!o.as)return FUI().save(folder(),context(),o);
    if(pending){
      return fileUI().then(ui=>pending.current()&&ui.saveImported(pending,o,{
        host:navHost,folderUI,folderContext:context,clean:()=>dirtyState(false)}));
    }
    return folderUI().then(ui=>ui.create(context(),{download:o.download})).catch(e=>{info(e.message);return false;});
  }
  // Print prints what has focus: a report (an element marked data-print-target that holds the focus,
  // else the topmost open dialog marked so: BOM, Messages, the Print dialogs) before the document.
  function printTarget(a){
    const focused=document.activeElement?.closest?.("[data-print-target]"),open=[...document.querySelectorAll("dialog[open][data-print-target]")].pop();
    const modal=document.querySelector("dialog:modal"),t=focused||open;
    if(!t){if(modal){info("Close this dialog to print the document.");return true;}return false;}
    t.dispatchEvent(new CustomEvent("atrium-print",{detail:{mode:a==="export-pdf"?"pdf":"print"}}));return true;
  }
  function workflow(a){
    const session=folder();
    if(session&&FUI().workflow(session,a,()=>{if(folder()===session)workflow(a);},info))return;
    if(lazyRetry(a,"WaffleEditorWorkflows",()=>workflow(a)))return;
    pcbEdit?.beforeOutput?.(a);
    const selectBoard=()=>{
      if(pcb())return true;
      const board=A.preferredDocument(project,"pcb",current);
      if(!board){info("Open a board layout first.");return false;}
      selectDocument(board.id);return true;
    };
    return globalThis.WaffleEditorWorkflows?.open(a,{selectBoard,info,context:()=>workflowContext(a),retry:name=>lazyRetry(a,name,()=>workflow(a))});
  }
  function workflowContext(action){
    document.querySelectorAll(".project-tools[open]").forEach(e=>e.open=false);
    resetTools();syncTools();
    const session=folder(), apply=session&&(action==="eco"||action==="eco-reverse"||action.startsWith("annotate"))?(...args)=>FUI().atomicEdit(session,()=>edit(...args)):edit;
    return {project,doc:doc(),defs,edit:apply,info,refresh,revision:()=>revision,folderProject:session,
      exportBinaryCopy:WaffleIO.exportBinaryCopy,
      onBinaryCopySaved:saved=>{
        const at=typeof saved==="number"?saved:saved?.revision;
        const docId=typeof saved==="object"?saved?.documentId:doc()?.id;
        const durable=typeof saved==="object"?saved?.durable===true:!!globalThis.WaffleHost;
        if(at!==revision || folder() || !durable)return;
        const designDocs=project.documents.filter(d=>(d.kind==="schematic"||d.kind==="pcb")&&!A.pristineImportPlaceholder(d));
        if(designDocs.length!==1 || (docId && designDocs[0].id!==docId))return;
        dirtyState(false);
        if(fileSession?.imported){
          fileSession.imported.state="exported";
          fileSession.imported.exported=true;
          fileSession.imported.savedRevision=revision;
          importSessionChanged();
          fileUI().then(ui=>fileSession?.imported?.current?.()&&ui?.retireDraft?.(fileSession.imported,navHost,revision)).catch(()=>{});
        }
      },
      connections:()=>view.boardConnectivity(doc(),defs),
      showUnrouted:()=>showUnrouted,toggleUnrouted:()=>{showUnrouted=!showUnrouted;inspect();draw();navEmit("unrouted");},
      locate:(id,point)=>{choose(id);const at=view.worldToScreen(point);glide(()=>view.pan(canvas.clientWidth/2-at[0],canvas.clientHeight/2-at[1]));canvas.focus();draw();},
      select:locateDocumentItem,selection:()=>[...selectedIds],currentProject:()=>project,
      showCatalogue:k=>{swapFootprint=null;showLibrary(k);},exportFile:WaffleIO.exportFile,pickFile:WaffleIO.pickFile,
      units:unit(),documentKind:()=>doc().kind,placeDef:(def,k)=>{placeDefinition(def,k,true);},
      place:items=>beginPaste({kind:"pcb",doc:current,cut:false,origin:[0,0],items,library:[]}),fit,pickPoint};
  }
  // What via fences need from the editor, for their commands and for a selected fence's Properties.
  function fenceCtx(){
    return {project,doc:doc(),defs,edit,info,pickPoint,revision:()=>revision,units:unit(),selection:()=>[...selectedIds],
      preview:p=>{fencePreview=p;draw();},select:ids=>{assignSelection(ids);inspect();syncTools();draw();}};
  }
  function boardCommand(action,name,run){
    const feature=globalThis[name];
    if(!feature){
      if(lazyRetry(action,name,()=>boardCommand(action,name,run)))return;
      info("This feature is unavailable in this build.");
      return;
    }
    if(!pcb()){
      const board=A.preferredDocument(project,"pcb",current);
      if(!board){info("Open a board layout first.");return;}
      selectDocument(board.id);
    }
    const selection=[...selectedIds];
    resetTools();syncTools();
    return run(feature,{project,doc:doc(),defs,edit,info,selection,pickPoint,
      select:ids=>{assignSelection(ids);inspect();syncTools();draw();}});
  }
  // Feature modules load on first use (lazy.js). An action whose module is missing shows
  // "Loading…" and runs once it arrives; repeats are ignored while it loads.
  const lazyWaiting=new Map();
  // Lazy-dispatch audit: a handler whose module is not loaded yet (an action missing from
  // lazy.js's map, or reached another way) awaits WaffleLazy.need and runs again, instead of
  // reporting the feature unavailable. True when a load started.
  function lazyRetry(a,name,run){
    const L=globalThis.WaffleLazy;if(!name||!L||globalThis[name]!=null||!L.modules?.().includes(name))return false;
    if(lazyWaiting.has(a))return true;lazyWaiting.set(a,null);info("Loading…");
    L.need(name).then(()=>{lazyWaiting.delete(a);if(loadingStatus())info("Ready");attachExtensions();run();syncChecks();},e=>{lazyWaiting.delete(a);info(e.message);});
    return true;
  }
  // The fab preset for new projects (Get set up › Fab house, "start.fabPreset"), applied as the start page applies it to a blank project.
  async function newFab(p){const id=globalThis.WafflePref?.get("start.fabPreset","");if(!id)return null;try{const S=globalThis.WaffleStartPage||await globalThis.WaffleLazy.need("WaffleStartPage");return await S.withFab(p);}catch(e){info(e.message);return null;}}
  function cancel3DIntent(){opening3D?.release?.();opening3D=null;}
  function lazyGate(a,run,nextChord){
    if(a==="view-2d"||a==="escape")cancel3DIntent();
    if(a==="view-3d"&&!viewportVisible)return true;
    if(WaffleNavCommon.openPaletteAction(a,nextChord))return true;
    if(a==="route"&&pcb()||a==="route-diffpair")return false; // armRouter retains the first input while loading
    const L=globalThis.WaffleLazy,names=L?.forAction(a,doc().kind);
    if(!names||L.has(names))return false;
    if(a==="view-3d"&&(!opening3D||opening3D.pane!==activePane||opening3D.board!==doc())){
      cancel3DIntent();opening3D={pane:activePane,board:doc(),release:editPipeline?.holdIdle(250)};
    }
    if(lazyWaiting.has(a))return true;
    const was=$("status")?.textContent,token={};
    lazyWaiting.set(a,token);info("Loading…");
    const loaded=L.isDiagnosticAction?.(a)?L.need(names,{measure:false}):L.need(names);
    loaded.then(()=>{
      if(lazyWaiting.get(a)!==token)return;
      lazyWaiting.delete(a);if(loadingStatus())info(was||"Ready");attachExtensions();
      if(a==="view-3d"){const open=opening3D?.pane===activePane&&opening3D?.board===doc()&&viewportVisible;cancel3DIntent();if(!open)return;}
      run(a);
      syncChecks();
    },e=>{if(lazyWaiting.get(a)!==token)return;lazyWaiting.delete(a);if(a==="view-3d")cancel3DIntent();info(e.message);});
    return true;
  }
  let extensionHost=null;
  function attachExtensions(){if(extensionHost&&globalThis.WaffleExtensions){const h=extensionHost;extensionHost=null;WaffleExtensions.attach(h);}}
  // Schematic place objects and the sheet hierarchy (sch-objects.js, hierarchy.js).
  function schCtx(change=edit){return {project:()=>project,doc,defs:()=>defs,edit:change,info,draw,setTool,selectDocument,canvas,view,unit,refresh,
    choose:(id,center)=>choose(id,center),selected:()=>active(),pickFile:WaffleIO.pickFile};}
  // Mirror X / Y, the Tab placement popover (sch-place.js) and checked toggle menu items.
  function placeCtx(){return {tool:()=>tool,pending:()=>pending,project:()=>project,doc,defs:()=>defs,draw,info,canvas};}
  function mirrorCommand(a){
    const S=globalThis.WaffleSchPlace;
    if(!S){if(lazyRetry(a,"WaffleSchPlace",()=>mirrorCommand(a)))return;info("This feature is unavailable in this build.");return;}
    S.mirrorCommand(a,{doc,defs:()=>defs,pcb,tool,pending,paste,drag,movingObject,pointer,selection:selectedIds,ghostAngle,
      setGhostAngle:angle=>{ghostAngle=angle;},edit,invalidateViews,makeTranslation,draw,info});
  }
  const prefOut=(k,v)=>{if(k)globalThis.WafflePref?.set(k,v);}; // menu toggles -> Preferences
  function syncChecks(){try{
    const S=globalThis.WaffleSchPlace,auto=S?S.prefs().autoIncrement:globalThis.WafflePref?.get("general.autoIncrement",true)!==false;
    const snapObj=pcbEdit?!!pcbEdit.snapPrefs?.objects:globalThis.WafflePref?.get("pcb.snapObjects",true)!==false;
    const hudOn=pcbEdit?!!pcbEdit.state?.hud:globalThis.WafflePref?.get("pcb.hud",false)===true;
    const dockActive=!!globalThis.WaffleDock?.current?.();
    const on={"drag-reroute-toggle":dragPrefs.enabled,"route-corridor":corridorHere(),"smart-guides":smartGuides,"designators-follow":designatorFollow,"sch-hop-overs":!!doc()?.hopOvers,
      grid,"toggle-left":!document.body.classList.contains("hide-left"),"toggle-right":!document.body.classList.contains("hide-right"),messages:!!globalThis.WaffleMessages?.isOpen?.(),"library-panel":document.body.classList.contains("library-panel-open"),"scripting-console":document.body.classList.contains("script-console-open"),
      "view-planning":pcb()&&!in3D(activePane)&&!!globalThis.WaffleStackup?.isPlanning?.(),"view-3d":pcb()&&in3D(activePane),"view-2d":pcb()&&!in3D(activePane)&&!globalThis.WaffleStackup?.isPlanning?.(),/* integ-checks */
      hud:hudOn,"snap-object":snapObj,unrouted:showUnrouted,"gerber-overlay":!!globalThis.WaffleGerberOverlay?.state?.()?.active,"sch-auto-increment":auto,
      "sch-cross-refs":globalThis.WaffleChannelTabs?WaffleChannelTabs.crossRefsEnabled():globalThis.WafflePref?.get("schematic.crossReferences",true)!==false};
    checkedMenuControls??=".menu-items :is("+actionSelector(Object.keys(on))+")";
    // The same answers for the same controls: they already show them.
    const nodes=controlsOf(checkedMenuControls),state=JSON.stringify(on)+(dockActive?"+dock":"");
    if(state===checkState&&nodes===checkNodes)return;
    checkState=state;checkNodes=nodes;
    for(const n of nodes){
      if(dockActive&&n.hasAttribute("data-dock-target"))continue;
      const checked=String(!!on[n.dataset.action]);
      chromeAttribute(n,"role","menuitemcheckbox");
      chromeAttribute(n,"aria-checked",checked);
      if(n.hasAttribute("data-checkable"))chromeAttribute(n,"data-checked",checked);
    }
    if(dockActive)globalThis.WaffleDock.syncMenus?.();
  }catch{}}
  function schObjects(a){const S=globalThis.WaffleSchObjects;if(!S){info("This feature is unavailable in this build.");return;}Promise.resolve(S.command(a,schCtx())).catch(e=>info(e.message));}
  // A command that throws is rolled back unless it recorded a step (edit() rolls back its own).
  let acting=0;
  function act(a){
    // Opening diagnostics never edits the board. Taking an undo snapshot here
    // can synchronize the journal and invalidate the board's render cache.
    if(globalThis.WaffleLazy?.isDiagnosticAction?.(a)){
      if(!lazyGate(a,act))navActions.get(a)?.();
      return;
    }
    const perf=globalThis.WaffleDiagnostics?.performance;
    const component=perf&&globalThis.WaffleLazy?.diagnosticAction?.(a,in3D(activePane)?"3d":doc()?.kind);
    const span=component&&perf.begin(component,"command");
    // Command spans measure dispatch only. Promises and queued work retain their owners.
    return span?span.run(dispatchAction,a):dispatchAction(a);
  }
  function dispatchAction(a){
    if(drag?.finishing&&!/^(?:save|save-all|save-as)$/.test(a))return afterWorkspaceGesture(()=>dispatchAction(a));
    if(folder()&&(a==="save"||a==="save-all"||a==="save-as"))return save({all:a==="save-all",as:a==="save-as"});
    if(acting||!(UNDO||=globalThis.WaffleUndoStore))return act0(a);
    const before=snapshot(),n=history.length,top=history[n-1];
    acting=1;
    try{return act0(a);}
    catch(e){
      if(history.length===n&&history[n-1]===top){project=revive(before);current=before.current;assignSelection(before.ids||[],before.selected);refreshDefs();refresh();}
      globalThis.WaffleDiagnostics?.failed(e);
      throw e;
    }finally{acting=0;}
  }
  function act0(a){globalThis.WaffleMotion?.action?.(a);(UNDO||=globalThis.WaffleUndoStore)?.action(a);if(in3D(activePane)&&Waffle3D.command(a,activePane.stage))return;
    // Shift+C clears the Filter and the net highlight; Select Net picks a net when none is in scope.
    if(a==="query-clear")a="highlight-filter-clear";else if(a==="select-net")a="select-net-pick";
    if(a==="drc")return workflow(a);
    if(lazyGate(a,dispatchAction))return;installPCBEdit();const i=active();if(pcbEdit?.act(a)){if(a==="hud")prefOut("pcb.hud",!!pcbEdit.state?.hud);return;}switch(a){
    case "unrouted":showUnrouted=!showUnrouted;prefOut("pcb.showRatsnest",showUnrouted);inspect();draw();navEmit("unrouted");info(showUnrouted?"Unrouted connections shown":"Unrouted connections hidden");break;
    case "extensions":globalThis.WaffleExtensions?.openManager();break;
    case "scripting-console":globalThis.WaffleScripting?.toggle();break;
    case "print":case "export-pdf":if(!printTarget(a))workflow(a);break;
    case "board-shape":case "board-dimensions":case "board-cutouts":case "board-wizard":case "import-dxf":case "export-dxf":
    case "compare":case "connectivity":case "export":case "symbols":case "blocks":case "eco":case "eco-reverse":case "rules":case "import-rules":case "mcp":case "bom":case "annotate":case "annotate-quiet":case "annotate-force":case "annotate-reset":case "pcb-annotate":case "board-channel-overrides":case "fab":case "fab-outputs":case "output-jobs":case "step":case "logo":case "stackup":case "import-stackup":case "viaStack":case "viaTemplates":case "fabProfiles":case "rule-sets":case "via-stubs":case "compile":case "erc":case "messages":case "length":case "autoroute":case "autoroute-all":case "autoroute-net":case "autoroute-connection":case "autoroute-component":case "autoroute-area":case "fanout":workflow(a);break;
    case "phase-tune-static":
      if(!globalThis.WaffleLength||!pcb()){info("Open a board layout to match pair phase.");break;}
      WaffleLength.matchPhase(doc(),defs,{rounding:lengthPrefs.rounding,edit,info});break;
    case "diffpair-retrace":case "diffpair-gloss":case "route-tabs":case "route-tabs-trapezoid":case "route-gloss":case "route-retrace":
      if(globalThis.WaffleRouteFeel)WaffleRouteFeel.editTracks(a,navHost,{trackHit,promptValue,len,transition:()=>routePrefs.transition,mode:()=>routePrefs.mode});
      else info("This feature is unavailable in this build.");break;
    case "route-corridor":{
      if(!pcb()){info("Open a board layout to route in a corridor.");break;}
      if(corridorHere()){routeCorridor=null;syncChecks();info("Route corridor cleared.");draw();break;}
      const d=doc(),set=c=>{if(!c.points){info(c.message);return;}routeCorridor={docId:d.id,room:c.room,item:c.item};syncChecks();draw();info("Routes stay inside the "+c.name+". Run Route in Corridor again to clear it.");};
      // Nothing selected: click inside a room, as Move Room and Arrange Within Room ask (rooms.js pickRoom).
      if(!selectedIds.size&&globalThis.WaffleRooms?.list(d).length){pickPoint("Route in Corridor: click inside a room. Escape cancels.").then(p=>{if(p&&doc()===d)set(WaffleRouteFeel.corridorOf(d,{point:pointer||p}));});break;}
      set(WaffleRouteFeel.corridorOf(d,{ids:[...selectedIds]}));break;}
    case "drag-reroute-toggle":dragPrefs.enabled=!dragPrefs.enabled;prefOut("pcb.rerouteOnDrag",dragPrefs.enabled);info(dragPrefs.enabled?"Re-route on component drag: on (up to "+dragPrefs.maxConnections+" connections)":"Re-route on component drag: off");break;
    case "length-tune":case "length-tune-pair":case "length-tune-skew":case "length-tune-phase":
      if(!globalThis.WaffleLength){if(lazyRetry(a,"WaffleLength",()=>dispatchAction(a)))break;info("This feature is unavailable in this build.");break;}
      if(!pcb()){const board=A.preferredDocument(project,"pcb",current);if(!board){info("Open a board layout first.");break;}selectDocument(board.id);}
      setTool(a);info(a==="length-tune-phase"?"Click a track of a differential pair: bumps keep it in phase up to the cursor. 1/2 distance, 3/4 tolerance, [/] rounding, Tab properties.":"Click a track to tune its length. 1/2 amplitude, 3/4 gap, ,/. miter, [/] sawtooth rounding, Tab properties.");break;
    case "meander-retune":case "meander-regenerate":case "meander-remove":{
      if(!pcb()||!globalThis.WaffleLength)break;
      const d=doc(),ctxTarget=WaffleLength.takeContextTarget?.();
      const mid=ctxTarget?.id&&WaffleLength.meanderById(d,ctxTarget.id)?ctxTarget.id:activeMeander(d,ctxTarget?.at||pointer);
      if(!mid){info("Select a placed meander first.");break;}
      const def=WaffleLength.meanderById(d,mid);
      const lockedIds=def?WaffleLength.meanderItems(d,def).map(x=>x.id):[];
      const label=a==="meander-remove"?"Remove meander":a==="meander-regenerate"?"Regenerate meander":"Retune meander";
      if(pcbEdit&&lockedIds.length&&!pcbEdit.guardLocked(lockedIds,label))break;
      if(a==="meander-retune"){startMeanderRetune(mid,def?.kind);break;}
      const plan=a==="meander-remove"?WaffleLength.removeMeanderPlan(d,[mid]):WaffleLength.retune(d,defs,[mid],{project});
      finishMeanderPlan(d,plan,label,a==="meander-remove"?null:mid,a==="meander-remove"?"Meander removed":"Meander regenerated","Could not regenerate meander");
      inspect();draw();break;}
    case "layer-controls":if(!pcb()){info("Layer controls are for board layouts.");break;}executeKey(a);break;
    case "view-config":case "view-2d":case "view-3d":case "view-planning":case "grid-picker":case "grid-custom":case "grid-next":/* integ-grid */executeKey(a);break;
    case "polygon-pour":case "repour":
      boardCommand(a,"WafflePolygonPour",(p,ctx)=>p.command(a,ctx,active(),isCopperLayer(layer)?layer:firstCopper()||"Top"));break;
    case "via-fence":case "fence-selected":case "fence-edge":case "fence-area":case "fence-return":case "fence-regenerate":case "fence-remove":
      boardCommand(a,"WaffleViaFence",(f,ctx)=>f.command(a,{...ctx,...fenceCtx()}));break;
    case "about":globalThis.WaffleAbout?.about();break;case "licenses":globalThis.WaffleAbout?.licenses();break;
    case "add-schematic":addDocument("schematic");break;case "add-pcb":addDocument("pcb");break;
    case "rename-document":fileDialog("renameDocument",[navHost]);break;
    case "next-project":cycleProject(1);break;case "prev-project":cycleProject(-1);break;
    case "new":newProject();break;
    case "save":save();break;case "save-all":save({all:true});break;case "save-as":save({as:true});break;case "open":openFilePicker();break;case "undo":undo();break;case "redo":undo(true);break;
    case "save-project-zip":case "discard-import-data":WaffleLazy.need("WaffleProjectArchiveUI").then(ui=>ui[a==="save-project-zip"?"save":"discard"]({host:navHost})).catch(e=>info(e.message));break;
    case "theme-preferences":case "theme-gallery":WaffleTheme.open();break;
    case "keyboard-shortcuts":WaffleKeymap.open({kind:doc().kind,exportFile:WaffleIO.exportFile,pickFile:WaffleIO.pickFile});break;
    case "swap-components":case "swap-components-origin":case "swap-variant":case "swap-variant-back":case "swap-variant-pick":case "swap-library":
      WaffleSwap.run(a,{project:()=>project,doc,defs:()=>defs,selection:()=>[...selectedIds],edit,info});break;
    case "move-object":setTool("move-object");canvas.focus();break;
    case "library-panel":case "library-sources":case "footprint-wizard":case "footprint-editor":case "symbol-editor":case "edit-footprint":case "edit-symbol":case "symbol-wizard":workflow(a);break;
    case "library":swapFootprint=null;workflow("library-place");break;case "library-catalogue":swapFootprint=null;showLibrary();break;case "close-dialog":dialog.close();swapFootprint=null;break;
    case "copy":designClipboard.copy(false);break;
    case "cut":designClipboard.copy(true);break;
    case "paste":designClipboard.paste();break;
    case "measure":setTool("measure");break;
    case "split-region":case "add-bend-line":
      if(!pcb()||!globalThis.WaffleRigidFlex){info("Open a board layout first.");break;}
      WaffleRigidFlex.pickPlanningLine(a,{doc,defs:()=>defs,edit,draw,info,pickPoint});break;
    case "fit-objects":case "fit-document":executeKey(a);break;
    case "duplicate":beginPaste(WaffleEditSelection.capture(doc(),defs,selectedIds,false,project.blobs,project));break;
    case "select-all":assignSelection(doc().items.filter(item=>selectable(item)).map(i=>i.id));inspect();syncTools();draw();break;
    case "layer-mode":if(pcb()){layerMode=({all:"dim",dim:"single",single:"all"})[layerMode];pruneSelection();inspect();syncTools();draw();info(({all:"All layers",dim:"Other layers dimmed",single:"Active layer only"})[layerMode]);}break;
    case "junction":case "split-wire":if(!pcb())setTool(a);break;
    case "start-wire":{
      if(doc().kind!=="schematic")break;
      const at=pointer&&snapAt(pointer);
      if(chain.length){const finishing=wireAtCursor;commitRoute();if(finishing)break;}
      setTool("route");wireAtCursor=true;canvas.focus();
      if(at)clickTool(at);
      break;}
    case "select":case "pan":case "label":setTool(a);break;
    case "route":
      if(pcb()&&layer&&!isCopperLayer(layer)){
        if(layer!=="Multi"){dispatchAction("pcb-line");break;}
        if(!ensureCopperLayer())break;
      }
      setTool(a);if(pcb())armRouter();break;
    case "route-diffpair":
      if(!pcb()){const board=A.preferredDocument(project,"pcb",current);if(!board){info("Open a board layout first.");break;}selectDocument(board.id);}
      if(!ensureCopperLayer())break;
      setTool(a);info("Click a pad or track of a differential pair to start routing it.");armRouter();break;case "via":if(pcb()&&ensureCopperLayer())setTool(a);break;
    case "rotate":executeKey("rotate-cw");break;
    case "align-left":case "align-right":case "align-top":case "align-bottom":case "align-hcenter":case "align-vcenter":
    case "distribute-h":case "distribute-v":case "align-grid":case "make-row":case "make-column":alignCommand(a);break;
    case "designators-place":
      if(!globalThis.WaffleDesignators){info("This feature is unavailable in this build.");break;}
      if(!pcb()){info("Open a board layout first.");break;}
      WaffleDesignators.placeSelection(doc(),defs,{project,selection:selectedIds,edit,info});break;
    case "arrange-room":case "arrange-board":case "arrange-rect":
      boardCommand(a,"WaffleArrange",(arrange,ctx)=>arrange.command(a,ctx).catch(e=>info(e.message)));break;
    case "designators-follow":designatorFollow=!designatorFollow;prefOut("pcb.designatorsFollow",designatorFollow);info(designatorFollow?"Designators follow moved and rotated parts.":"Designators stay where they are.");break;
    case "mirror-x":case "mirror-y":mirrorCommand(a);break;
    case "smart-guides":smartGuides=!smartGuides;prefOut("pcb.smartGuides",smartGuides);info(smartGuides?"Smart guides on. Hold Ctrl (⌘) while dragging to suspend them.":"Smart guides off.");break;
    case "sch-hop-overs":schObjects(a);prefOut("schematic.hopOvers",!!doc()?.hopOvers);break;
    case "sch-cross-refs":case "sch-update-cross-refs":case "sch-clear-cross-refs":globalThis.WaffleChannelTabs?.act?.(a,navHost);break;
    case "delete":deleteSelection();break;
    case "sch-calculation":globalThis.WaffleCalculationSheet?.compose(navHost);break;
    case "fit":glide(fit);break;case "zoom-in":case "zoom-out":glide(()=>view.zoom(a==="zoom-in"?1.25:0.8),{relative:true});draw();break;case "grid":grid=!grid;syncTools();draw();break;case "toggle-units":toggleUnits();break;
    case "split-toggle":if(panes[1])closeSplit();else openSplit("right");break;
    case "split-right":case "split-down":openSplit(a==="split-down"?"down":"right");break;
    case "split-close":closeSplit();break;
    case "toggle-left":case "toggle-right":{
      // Projects panel / Properties panel toggle their side bar. Unfolding it, a closed Projects or Properties opens
      // too (dock.js), so the side bar never comes back without the panel the command names.
      const side=a==="toggle-left"?"left":"right";
      if(document.body.classList.contains("hide-"+side)&&globalThis.WaffleDock?.reopen?.(side==="left"?"projects":"properties"))break;
      document.body.classList.toggle("hide-"+side);
      if(matchMedia("(max-width:620px)").matches&&!document.body.classList.contains("hide-"+side))document.body.classList.add("hide-"+(side==="left"?"right":"left"));
      revealInspector();syncTools();break;}
    default:if(navActions.has(a))navActions.get(a)();else if(globalThis.WaffleSchObjects?.handles?.(a))schObjects(a);
  }}
  document.addEventListener("click",e=>{const b=e.target.closest("[data-action]");if(b&&!b.disabled&&b.dataset.action&&!e.target.closest("[data-extension]")){act(b.dataset.action);syncChecks();}});
  $("file-input").onchange=e=>{importFiles(e.target.files);e.target.value="";};
  query.oninput=renderLibrary;
  dialog.addEventListener("cancel",()=>{swapFootprint=null;});
  dialog.addEventListener("click",e=>{if(e.target===dialog){dialog.close();swapFootprint=null;}});
  // Net highlight (Ctrl/⌘+click on board copper, Alt+click, context menu, Nets panel). altium-keys.js
  // (lazy) dims everything else, names the net in the status bar and owns the Altium pick tools.
  function setHighlight(n,scope=null){
    n=n||"";
    if(n===highlight&&scope===schematicNetHighlight){
      if(n&&highlightSelectionVersion!==selectionVersion){highlightSelectionVersion=selectionVersion;navEmit("highlight");}
      return;
    }
    if(scope!==schematicNetHighlight)navVersion++;
    highlight=n;schematicNetHighlight=n?scope:null;highlightSelectionVersion=selectionVersion;inspect();draw();navEmit("highlight");
    if(n&&globalThis.WaffleLazy&&!globalThis.WaffleAltiumKeys)WaffleLazy.need("WaffleAltiumKeys").then(()=>draw(),()=>{});
  }
  function clearHighlight(){const had=!!highlight;if(had)setHighlight("");return had;}
  const isRerouteTarget=it=>it&&(it.kind==="part"||it.kind==="via"||it.kind==="pad");
  // A pointer drag on one copper track segment (that track alone selected, not on an end vertex) slides it
  // (WaffleRouter.slideSession); Alt held as the drag starts moves it rigidly, as does a slide the router refuses.
  // Slide is the default until a preference is declared (a stored "routing.dragTrack" of "move" swaps the two).
  function slideDrag(d){
    const it=d.item,pts=it?.points||[],r=6/view.scale();
    if(d.sticky||d.slideRefused||it?.kind!=="track"||!isCopperLayer(it.layer)||selectedIds.size!==1||!selectedIds.has(it.id)||pts.length<2||pts.slice(0,1).concat(pts.slice(-1)).some(p=>Math.hypot(p[0]-d.origin[0],p[1]-d.origin[1])<=Math.max(r,(it.width||0)/2)))return false;
    return (globalThis.WafflePref?.get("routing.dragTrack","slide")!=="move")!==!!d.alt;
  }
  // A track that was to slide is not moved rigidly instead when the router cannot load.
  function slideUnloaded(){endDrag(true);info("The router did not load, so the track was not moved.");}
  function needsDragReroute(d=drag){
    if(!pcb()||d?.kind!=="move"||d.segment)return false;
    const items=doc().items;
    return [...selectedIds].some(id=>isRerouteTarget(items.find(i=>i.id===id)))||slideDrag(d);
  }
  function moveReroute(d,delta){
    if(!d?.reroute)return;
    try{
      dragPreview=d.reroute.move(delta);
      if(dragPreview?.statusText)info(dragPreview.statusText);
    }catch{
      d.reroute.cancel();d.reroute=null;dragPreview=null;
    }
  }
  function attachReroute(d,firstMove=false){
    if(drag!==d||d.cancelled||d.reroute||!d.before||!needsDragReroute(d))return false;
    const slide=slideDrag(d),R=slide?globalThis.WaffleRouter:globalThis.WaffleDragReroute||globalThis.WaffleRouter;
    if(!globalThis.WaffleRouter?.dragSession||!R?.dragSession)return false;
    const delta=d.lastDelta,shifted=d.translation&&delta&&(delta[0]||delta[1]);
    if(shifted)d.translation.apply(0,0);
    try{
      const board=doc();
      const options={
        revision,project,enabled:dragPrefs.enabled,maxConnections:dragPrefs.maxConnections,
        mode:routePrefs.mode,corner:routePrefs.corner,shift:!!d.shift,
        onUpdate:p=>{if(drag===d&&d.reroute){dragPreview=p;if(p.statusText)info(p.statusText);drawPointer();}}
      };
      if(firstMove)options.world=WaffleRouter.takeDragWorld(board,defs,options);
      const rf=slide&&globalThis.WaffleRouteFeel?.routeOptions(routePrefs.corner,routePrefs.mode)||{};
      d.reroute=slide?R.slideSession(board,defs,{...options,mode:rf.mode||routePrefs.mode,pushVias:rf.pushVias,glossEffort:rf.glossEffort,id:d.item.id,at:d.origin}):R.dragSession(board,defs,[...selectedIds],options);
      // A slide the router refuses (arc, pair, meander) is today's rigid move for the rest of this drag.
      if(slide&&d.reroute?.refused){d.slideRefused=d.reroute.refused;d.reroute=null;}
      d.slide=slide&&!!d.reroute;
    }catch{d.reroute=null;d.slide=false;}
    finally{if(shifted&&!d.slide)d.translation.apply(...delta);if(shifted&&slide)invalidateViews(doc(),[d.item]);}
    if(d.slideRefused&&slide)info(d.slideRefused.replace(/\.+$/,"")+"; moving the track.");
    if(!d.reroute)return false;
    if(delta)moveReroute(d,delta);
    return true;
  }
  function beginMoveDrag(next){
    drag=next;
    navEmit("move-intent",drag);
    if(globalThis.WaffleRouter?.dragSession||!needsDragReroute(drag))return;
    const L=globalThis.WaffleLazy;
    if(!L?.need){drag.rerouteFailed=true;return;}
    const ownerDoc=doc(),ownerProject=project,d=drag;
    d.reroutePending=true;
    d.rerouteLoad=L.need("WaffleRouter").then(()=>{
      d.reroutePending=false;
      if(drag!==d||d.cancelled||doc()!==ownerDoc||project!==ownerProject)return false;
      if(d.finishing||!d.before||d.reroute)return true;
      if(attachReroute(d))draw();
      return true;
    },()=>{
      d.reroutePending=false;
      d.rerouteFailed=true;
      // A track that waited to slide is not moved rigidly instead.
      if(drag===d&&d.slide&&!d.reroute)slideUnloaded();
      return false;
    });
  }
  // Move Selection / Drag (M S, M D, altium-keys.js): the objects follow the pointer until a click.
  function beginStickyMove(item,p,opts={}){
    if(drag?.finishing)return;
    globalThis.WaffleCollabLive?.flush?.();
    const detach=!!opts.detach;
    const wire=!detach&&item.kind==="wire"&&selectedIds.size===1,segment=wire?WaffleWireEdit.begin(doc(),item,defs,p,b=>view.query(doc(),defs,b)):null;
    beginMoveDrag({kind:"move",item,detach,start:view.worldToScreen(p),origin:p,anchor:WaffleEditSelection.originOf(item).slice(),segment,before:null,sticky:true,shift:false});draw();
  }
  const gripCursor=g=>!g?"":g.v===.5?"ew-resize":g.u===.5?"ns-resize":g.u===g.v?"nwse-resize":"nesw-resize";
  function meanderGripCursor(grip){
    const f=grip?.grip?.f;
    if(!f)return grip?.handle==="amplitude"?"ns-resize":"ew-resize";
    const dx=grip.handle==="amplitude"?f.vx:f.ux,dy=grip.handle==="amplitude"?f.vy:f.uy;
    const a=view.worldToScreen([0,0]),b=view.worldToScreen([dx,dy]);
    const ang=((Math.atan2(b[1]-a[1],b[0]-a[0])*180/Math.PI)%180+180)%180;
    if(ang<22.5||ang>=157.5)return "ew-resize";
    if(ang<67.5)return "nwse-resize";
    if(ang<112.5)return "ns-resize";
    return "nesw-resize";
  }
  function hitList(v,d,p,o,limit=8){return v.hits(d,defs,p,o,limit);}
  function pointerDown(e){
    if(drag?.finishing)return;
    if(e.button===2){rightDown(e);return;}
    if(e.button!==0&&e.button!==1)return;e.preventDefault();
    if(document.activeElement!==canvas)canvas.focus();
    const s=screen(e),p=view.screenToWorld(s);pointer=p;
    if(!globalThis.WaffleCanvasInput?.isReplay(e))canvas.setPointerCapture(e.pointerId);
    // Move Selection / Drag (M S, M D): the objects follow the pointer and this click places them.
    if(drag?.sticky){const moved=!!drag.before;endDrag(false);if(!drag?.finishing)info(moved?"Moved.":"Ready");return;}
    if(tool==="pan"||e.button===1||e.altKey&&e.pointerType!=="touch"||space){beginPan(e,false);return;}
    pcbEdit?.pointerDown(p);
    if(globalThis.WaffleBlocks?.canvasClick(p.map(n=>A.snap(n,doc().grid)))){draw();return;}
    if(tool!=="select"){clickCtrl=e.ctrlKey||e.metaKey;clickTool(tool==="paste"?pastePoint(p):snapAt(p));clickCtrl=false;return;}
    globalThis.WaffleCollabLive?.flush?.();
    // Altium: Ctrl+click (⌘+click on macOS) on copper highlights its net and dims the rest.
    if(pcb()&&e.pointerType!=="touch"&&(e.ctrlKey||e.metaKey)&&!e.shiftKey&&e.button===0){act("net-click");return;}
    const gripRadius=6/view.scale(),selectedWire=!pcb()&&!e.shiftKey&&selectedIds.size===1?active():null;
    const copy=e.pointerType==="touch"&&e.ctrlKey&&globalThis.WaffleTouchPrecision;
    // Schematic: clicking any grip of the selected resizable card resizes it even on the grip's outer half.
    const gripResize=!pcb()&&!e.shiftKey&&!copy&&selectedWire&&!(e.ctrlKey||e.metaKey)&&globalThis.WaffleSchObjects?.resizeAt?.(selectedWire,p,7/view.scale(),doc(),defs);
    if(gripResize){drag={kind:"resize",id:e.pointerId,item:selectedWire,start:s,resize:gripResize,before:null};canvas.style.cursor=gripCursor(gripResize.grip);info("Drag to size. Escape cancels.");return;}
    // PCB: clicking a grip handle on a selected parametric meander resizes its span or amplitude.
    const meanderGrip=pcb()&&!e.shiftKey&&!copy&&!(e.ctrlKey||e.metaKey)&&selectedIds.size>0&&doc().lengthTuning?.meanders?.length&&globalThis.WaffleLength?.resizeAt?.(doc(),selectedIds,p,7/view.scale());
    if(meanderGrip){
      if(pcbEdit&&!pcbEdit.guardLocked(WaffleLength.meanderItems(doc(),meanderGrip.def).map(i=>i.id),"Resize meander"))return;
      activeMeanderId=meanderGrip.meanderId;
      const sess=WaffleLength.beginResize(doc(),defs,meanderGrip.meanderId,meanderGrip.handle,{project,revision});
      if(sess){drag={kind:"meander-resize",id:e.pointerId,start:s,session:sess,moved:false};canvas.style.cursor=meanderGripCursor(meanderGrip);info("Drag handle to resize meander. Escape cancels.");return;}
    }
    const onGrip=WaffleWireEdit.endpointAt(selectedWire,p,gripRadius)!==null;
    // Altium: a press on a part's Designator, Comment or visible parameter takes that text, not the part
    // (unless the part is one of several selected objects, which then move together).
    const t=!onGrip&&!e.shiftKey&&e.pointerType!=="touch"?textAt(p):null;
    if(t&&!(selectedIds.size>1&&selectedIds.has(t.item.id))){
      if(t.key){assignSelection([]);fieldSel={id:t.item.id,key:t.key};syncTools();inspect();draw();info(SF().label(t.key)+" of "+(t.item.ref||"the part")+". Drag to move it; Space rotates it.");}
      else choose(t.item.id);
      drag={kind:"text",id:e.pointerId,t,item:t.item,start:s,origin:p,before:null};return;
    }
    // A finger that starts on any selected object under it moves the selection (docs/design-system.md, Touch).
    let hit=onGrip?selectedWire:e.pointerType==="touch"&&selectedIds.size?(l=>l.find(i=>selectedIds.has(i.id))||l[0])(hitList(view,doc(),p,lineOpts())):view.hit(doc(),defs,p,lineOpts());if(hit&&pcbEdit&&!pcbEdit.selectable(hit))hit=null;
    if(!hit){
      if(!e.shiftKey&&clearHighlight())info("Net highlight cleared.");
      const previous=new Set(selectedIds);
      if(!e.shiftKey)choose(null);
      drag={kind:"box",id:e.pointerId,origin:p,start:s,previous:e.shiftKey?previous:new Set(),moved:false};
      return;
    }
    const frameOnly=(e.ctrlKey||e.metaKey)&&globalThis.WaffleSchObjects?.isFrame(hit);
    if(frameOnly && selectedIds.size>1)choose(hit.id);
    // Schematic: a grip of the selected rectangle resizes it.
    const resize=!pcb()&&selectedIds.size===1&&selectedIds.has(hit.id)&&globalThis.WaffleSchObjects?.resizeAt?.(hit,p,7/view.scale(),doc(),defs);
    if(resize&&!e.shiftKey&&!copy&&!frameOnly){drag={kind:"resize",id:e.pointerId,item:hit,start:s,resize,before:null};canvas.style.cursor=gripCursor(resize.grip);info("Drag to size. Escape cancels.");return;}
    if(e.shiftKey){
      const ids=new Set(selectedIds);if(ids.has(hit.id))ids.delete(hit.id);else ids.add(hit.id);
      assignSelection(ids,hit.id);chromeLater("selection");draw();return;
    }
    const clickedMeander=pcb()&&hit.kind==="track"&&doc().lengthTuning?.meanders?.length?globalThis.WaffleLength?.meanderOfItem?.(doc(),hit,p,true):null;
    if(!selectedIds.has(hit.id)){
      activeMeanderId=clickedMeander;
      if(hit.groupId||hit.unionId){assignSelection((pcbEdit?.mates?pcbEdit.mates(doc(),hit):doc().items.filter(i=>i.groupId===hit.groupId)).filter(i=>selectable(i)).map(i=>i.id),hit.id);chromeLater("selection");draw();}
      else choose(hit.id);
    }
    else {selected=hit.id;if(clickedMeander&&clickedMeander!==activeMeanderId){activeMeanderId=clickedMeander;chromeLater("selection");}else{chromeTools=true;viewsLater();}if(highlight&&highlightSelectionVersion===selectionVersion){highlightSelectionVersion=-1;navEmit("selection");}}
    if(copy){drag={kind:"copy",id:e.pointerId,start:s,copy:copy.duplicate(navHost,p)};return;}
    const wire=hit.kind==="wire" && selectedIds.size===1;
    const segment=wire?WaffleWireEdit.begin(doc(),hit,defs,p,b=>view.query(doc(),defs,b),{
      tolerance:gripRadius,snap:at=>touchFree()?at:view.snapPoint(doc(),defs,at,{...lineOpts(),grid:true,exclude:hit.id})
    }):null;
    if(wire&&!segment){info("Edit this wire in Properties → Vertices.");return;}
    beginMoveDrag({kind:"move",id:e.pointerId,item:hit,frameOnly,start:s,origin:p,anchor:WaffleEditSelection.originOf(hit).slice(),segment,before:null,shift:!!e.shiftKey});
  }
  // Delay the native context menu until release distinguishes a right click from a pan.
  let rightPress=null,rightReplay=false,rightDrop=null;
  function beginPan(e,right){
    globalThis.WaffleCamera?.takeCamera?.(view);
    drag={kind:"pan",id:e.pointerId,at:[e.clientX,e.clientY],right};
    if(!right)canvas.style.cursor="var(--ui-cursor-panning)";
  }
  function rightDown(e){
    if(drag||rightPress)return;
    canvas.setPointerCapture?.(e.pointerId);
    rightDrop=null;rightPress={id:e.pointerId,x:e.clientX,y:e.clientY,t:performance.now(),moved:false,held:null};
    beginPan(e,true);
  }
  function movePan(e){
    if(e.pointerId!==drag.id)return;
    if(drag.right && !rightPress?.moved){
      if(!rightPress || Math.hypot(e.clientX-rightPress.x,e.clientY-rightPress.y)<4)return;
      drag.moved=rightPress.moved=true;canvas.style.cursor="var(--ui-cursor-panning)";
    }
    const dx=e.clientX-drag.at[0],dy=e.clientY-drag.at[1];
    if(!dx&&!dy)return;
    view.pan(dx,dy);drag.at=[e.clientX,e.clientY];
    pointer=view.screenToWorld(screen(e));keyboardPoint=false;showCoords(pointer);
    cameraFrame(activePane);
  }
  addEventListener("pointerup",e=>{
    const r=rightPress;if(!r||r.id!==e.pointerId||e.button!==2)return;
    if(drag?.right)movePan(e);rightPress=null;
    const click=!r.moved&&performance.now()-r.t<(globalThis.WaffleCamera?.clickMs?.()||250);
    if(!click)rightDrop={canvas,until:performance.now()+800};
    if(!r.held)return;
    // After the release has run (the pan ends), as if the menu had opened on mouse-up.
    if(click)setTimeout(()=>{rightReplay=true;try{r.held.target.dispatchEvent(new MouseEvent("contextmenu",r.held.init));}finally{rightReplay=false;}},0);
  },true);
  addEventListener("pointercancel",e=>{if(rightPress?.id===e.pointerId)rightPress=null;},true);
  addEventListener("contextmenu",e=>{
    if(rightReplay)return;
    const r=rightPress;
    if(r&&e.target===canvas){e.preventDefault();e.stopImmediatePropagation();
      r.held??={target:e.target,init:{bubbles:true,cancelable:true,composed:true,view:window,button:2,clientX:e.clientX,clientY:e.clientY,screenX:e.screenX,screenY:e.screenY,ctrlKey:e.ctrlKey,shiftKey:e.shiftKey,altKey:e.altKey,metaKey:e.metaKey}};return;}
    if(rightDrop?.canvas===e.target&&rightDrop.until>performance.now()){rightDrop=null;e.preventDefault();e.stopImmediatePropagation();}
  },true);
  // Mouse back/forward thumb buttons step the view history (camera.js); the browser's history never moves.
  for(const t of ["pointerdown","pointerup","mousedown","mouseup","auxclick"])addEventListener(t,e=>{
    if(e.button!==3&&e.button!==4)return;e.preventDefault();e.stopPropagation();
    if(t==="pointerup"&&!document.querySelector("dialog:modal"))executeKey(e.button===3?"view-back":"view-forward");
  },true);
  function move(e){
    if(drag?.finishing){
      const s=screen(e),p=view.screenToWorld(s);pointer=p;keyboardPoint=false;showCoords(p);pcbEdit?.pointerMove(p);if(pointerArtwork())drawPointer();return;
    }
    if(drag?.kind==="pan"){movePan(e);return;}
    const s=screen(e);let p=view.screenToWorld(s);pointer=p;keyboardPoint=false;
    showCoords(p);
    /* chords-corner */if(drag?.corner&&drag.kind==="move"&&globalThis.WaffleAltiumTools)p=WaffleAltiumTools.constrain(drag.corner,drag.origin,p);
    if(drag?.kind==="box" && Math.hypot(s[0]-drag.start[0],s[1]-drag.start[1])>3)drag.moved=true;
    if(drag?.kind==="copy"&&(drag.copy.plan||Math.hypot(s[0]-drag.start[0],s[1]-drag.start[1])>3))drag.copy.move(p);
    if(drag?.kind==="meander-resize"&&(drag.moved||Math.hypot(s[0]-drag.start[0],s[1]-drag.start[1])>3)){
      drag.moved=true;
      const r=drag.session.move(p);
      if(r?.gauge?.text)info(r.gauge.text);
      drawPointer();return;
    }
    if(drag?.kind==="resize"&&(drag.before||Math.hypot(s[0]-drag.start[0],s[1]-drag.start[1])>3)){
      if(!drag.before)drag.before=snapshot();
      const smoothCard=drag.item.kind==="textframe"||drag.item.kind==="image";
      const step=touchFree()||(smoothCard&&!e.shiftKey)?0:doc().grid;
      drag.resize.move(p,step);
      const boxKey=drag.item.x+","+drag.item.y+","+drag.item.w+","+drag.item.h;
      if(boxKey!==drag.lastBox){
        drag.lastBox=boxKey;
        invalidateViews(doc(),drag.resize.changed===undefined?[drag.item]:drag.resize.changed);
        info("Size "+len(drag.item.w)+" × "+len(drag.item.h));
      }
    }
    if(drag?.kind==="text"&&(drag.before||Math.hypot(s[0]-drag.start[0],s[1]-drag.start[1])>3)){
      if(!drag.before){drag.before=snapshot();drag.session=SF().session(doc(),defs,drag.t);if(!drag.session){drag=null;return;}}
      // Snaps to the grid like Altium; Ctrl/⌘ or Shift (or the touch modifier) places it freely.
      const free=touchFree()||e.ctrlKey||e.metaKey||e.shiftKey||pcb()&&pcbEdit&&!pcbEdit.snapPrefs.grid;
      const at=drag.session.anchor.map((v,k)=>free?v+p[k]-drag.origin[k]:A.snap(v+p[k]-drag.origin[k],doc().grid));
      if(""+at!==""+drag.last){drag.session.move(at);drag.last=at;invalidateViews(doc(),[drag.item]);}
    }
    else if(!drag&&!space&&tool==="select"&&e.pointerType!=="touch"){
      if(!pcb()){
        const selItem=selectedIds.size===1?active():null;
        const g=selItem&&globalThis.WaffleSchObjects?.grips?.(selItem).find(q=>Math.hypot(q.at[0]-p[0],q.at[1]-p[1])<=7/view.scale());
        const gCur=gripCursor(g);
        const f=!gCur?textAt(p):null,was=fieldHover;fieldHover=f?{id:f.item.id,key:f.key}:null;
        const nextCur=gCur||(fieldHover?"move":"default");
        if(canvas.style.cursor!==nextCur)canvas.style.cursor=nextCur;
        if(was?.id!==fieldHover?.id||was?.key!==fieldHover?.key)drawPointer();
      }else{
        const mg=selectedIds.size>0&&doc().lengthTuning?.meanders?.length&&globalThis.WaffleLength?.resizeAt?.(doc(),selectedIds,p,7/view.scale());
        const nextCur=mg?meanderGripCursor(mg):"default";
        if(canvas.style.cursor!==nextCur)canvas.style.cursor=nextCur;
      }
    }
    if(drag?.kind==="move"&&(drag.before||Math.hypot(s[0]-drag.start[0],s[1]-drag.start[1])>3)){
      drag.shift=!!e.shiftKey;
      if(!drag.before){
        if(pcbEdit&&!pcbEdit.guardLocked(drag.segment?[drag.item.id]:selectedIds,"Move")){drag=null;return;}
        drag.before=snapshot();
        if(drag.segment)drag.originalPoints=drag.item.points;
        else {
          // Parts keep their tracks: re-route each pad's connection while dragging (one undo step on drop).
          drag.reroute=null;dragPreview=null;
          const detach=drag.detach ?? (!pcb() && (e.ctrlKey||e.metaKey) && !globalThis.WaffleSchObjects?.isFrame(drag.item));
          drag.detach=detach;
          drag.translation=makeTranslation(drag.frameOnly ?? (e.ctrlKey||e.metaKey),detach);drag.alt=!!e.altKey;
          attachReroute(drag,true);
          // The router is still loading: the track waits where it is (the drop waits too) and slides once it arrives.
          if(!drag.reroute&&!globalThis.WaffleRouter?.slideSession&&slideDrag(drag)){if(!drag.reroutePending){slideUnloaded();return;}drag.slide=true;info("Loading…");}
          guideSession=smartGuides&&globalThis.WaffleGuides?WaffleGuides.begin(doc(),defs,selectedIds,{viewport:boxOf(view.screenToWorld([0,0]),view.screenToWorld([canvas.clientWidth,canvas.clientHeight])),...guideSources()}):null;
        }
      }
      if(drag.segment){
        const step=touchFree()?0:doc().grid;
        drag.item.points=drag.segment.pointsAt(p,step);
        const F=drag.segment.followers||[];for(const f of F)f.wire.points=f.session.pointsAt(p,step);
        invalidateViews(doc(),[drag.item,...F.map(f=>f.wire)]);
      }else{
        const freeCards=!pcb()&&!e.shiftKey&&drag.translation.affected.length>0&&drag.translation.affected.every(x=>x.kind==="textframe"||x.kind==="image");
        const snapGrid=freeCards?0:doc().grid;
        let d=drag.anchor.map((v,k)=>{const raw=v+p[k]-drag.origin[k];return (touchFree()||freeCards||pcbEdit&&pcb()&&!pcbEdit.snapPrefs.grid?raw:A.snap(raw,snapGrid))-v;});
        // Smart guides override the grid on the axis they snap; Ctrl/Cmd suspends them.
        guideResult=guideSession&&!touchFree()?guideSession.snap([p[0]-drag.origin[0],p[1]-drag.origin[1]],{scale:view.scale(),threshold_px:6,grid:snapGrid,anchor:drag.anchor,suspend:e.ctrlKey||e.metaKey,gridOnly:!pcb()&&!freeCards}):null;
        const osnap=!touchFree()&&pcbEdit&&pcb()&&!(e.ctrlKey||e.metaKey)?pcbEdit.snap([drag.anchor[0]+p[0]-drag.origin[0],drag.anchor[1]+p[1]-drag.origin[1]],{exclude:selectedIds}):null;
        if(osnap){d=[osnap[0]-drag.anchor[0],osnap[1]-drag.anchor[1]];guideResult=null;}
        else if(guideResult)d=guideResult.delta;
        if(e.pointerType==="touch")drag.touchPoint=p.map((_,k)=>drag.origin[k]+d[k]);
        if(!drag.lastDelta||d[0]!==drag.lastDelta[0]||d[1]!==drag.lastDelta[1]){
          if(!drag.slide)invalidateViews(doc(),drag.translation.apply(...d));drag.lastDelta=d;
        }
        moveReroute(drag,d);
      }
    }
    pcbEdit?.pointerMove(p);
    if(pointerArtwork())drawPointer();
  }
  function pointerArtwork(){
    return drag||paste||measureStart||movingObject||keyboardPoint||pending||chain.length||routeSession||
      useRouter()||lengthSession||pickFrom||blockOverlay()||tool==="sch-place"||tool==="label"&&!pcb();
  }
  // Include earlier mirror positions and their attached wires, even after the translation was restarted.
  function dragHint(routed,follow,r,d=drag){
    if(pcbEdit&&!r||!d?.resize&&!d?.segment&&!d?.translation)return;
    const items=d.resize?d.resize.affected||[d.item]:d.segment?[d.item,...(d.segment.followers||[]).map(f=>f.wire)]:[...d.translation.affected];
    return {doc:doc(),items:[...items,...(d.mirrorItems||[]),...(routed||[]),...follow],library:[...(d.flipLibrary||[]),...(r?.library||[])]};
  }
  // The objects a plan changes or removes, by id (a hint takes ids); what it adds is found at the end of the list.
  function planItems(plan){return [...new Set([...(plan?.modify||[]).map(m=>m.id),...(plan?.remove||[])])];}
  function sameCopperLayer(term,trackLayer){
    if(term.via){
      if(!term.via.fromLayer&&!term.via.toLayer)return true;
      if(globalThis.WafflePCBAppearance?.copperSpan){
        const span=WafflePCBAppearance.copperSpan(term.via),li=WafflePCBAppearance.index(trackLayer);
        return !!(span&&li>=span[0]&&li<=span[1]);
      }
      return term.via.fromLayer===trackLayer||term.via.toLayer===trackLayer;
    }
    return term.layer==="Multi"||term.layer===trackLayer;
  }
  function touchesTerminal(term,pt){
    const tol=1e-4,dxp=pt[0]-term.x,dyp=pt[1]-term.y;
    if(term.r!=null)return Math.hypot(dxp,dyp)<=term.r+tol;
    if(Math.hypot(dxp,dyp)<=tol)return true;
    const [lx,ly]=term.angle?A.rotate([dxp,dyp],-term.angle):[dxp,dyp];
    const hw=(term.w||0)/2,hh=(term.h||0)/2;
    if(term.shape==="circle"||term.shape==="round")return Math.hypot(lx,ly)<=Math.max(hw,hh)+tol;
    return Math.abs(lx)<=hw+tol&&Math.abs(ly)<=hh+tol;
  }
  function stretchAttachedTracks(d){
    const delta=d.lastDelta;
    if(!delta||(!delta[0]&&!delta[1]))return null;
    const [dx,dy]=delta,board=doc(),edits=[];
    d.translation?.apply(0,0);
    try{
      const terms=[];
      for(const id of selectedIds){
        const it=board.items.find(i=>i.id===id);
        if(!it)continue;
        if(it.kind==="via")terms.push({x:it.x,y:it.y,r:(it.diameter||.6)/2,net:it.net||"",via:it});
        else if(it.kind==="pad")terms.push({x:it.x,y:it.y,w:it.w||0,h:it.h||0,angle:it.angle||0,shape:it.shape,net:it.net||"",layer:it.layer||(it.drill>0?"Multi":"Top")});
        else if(it.kind==="part")for(const pad of A.pins(it,defs.get(it.def),"pcb"))terms.push({x:pad.at[0],y:pad.at[1],w:pad.w||0,h:pad.h||0,angle:(it.angle||0)+(pad.angle||0),shape:pad.shape,net:it.pinNets?.[pad.number]??pad.net??"",layer:pad.layer||(pad.drill>0?"Multi":it.layer||"Top")});
      }
      if(terms.length){
        for(const tr of board.items){
          if(tr.kind!=="track"||selectedIds.has(tr.id)||tr.locked||!Array.isArray(tr.points)||tr.points.length<2)continue;
          const tNet=tr.net||"",hit=pt=>terms.some(term=>(term.net||"")===tNet&&sameCopperLayer(term,tr.layer)&&touchesTerminal(term,pt));
          const e0=hit(tr.points[0]),e1=hit(tr.points[tr.points.length-1]);
          if(e0||e1)edits.push({tr,e0,e1});
        }
      }
    }finally{d.translation?.apply(...delta);}
    for(const {tr,e0,e1} of edits){
      tr.points=e0&&e1?tr.points.map(p=>[p[0]+dx,p[1]+dy]):tr.points.map((p,idx)=>((idx===0&&e0)||(idx===tr.points.length-1&&e1))?[p[0]+dx,p[1]+dy]:[p[0],p[1]]);
    }
    return edits.map(({tr})=>tr);
  }
  function commitDragReroute(d){
    if(d.reroute){
      try{
        const plan=d.reroute.commit();
        const touched=[];
        if(plan.modify.length||plan.add.length||plan.remove.length)WaffleRouter.apply(doc(),plan,touched);
        if(plan.message)info(plan.message);
        return touched;
      }catch(error){info(error.message);return false;}
    }
    if(!globalThis.WaffleRouter?.dragSession&&needsDragReroute(d)){
      const touched=stretchAttachedTracks(d);
      if(touched?.length){
        const message="Moved; tracks stretched (router unavailable)";
        invalidateViews(doc(),touched);info(message);
      }
      return touched;
    }
    return null;
  }
  function finalizeDrag(d,cancel){
    if(d?.kind==="meander-resize"){
      drag=null;syncToolCursor();
      if(d.moved&&!cancel){
        const plan=d.session.commit();
        finishMeanderPlan(doc(),plan,"Resize meander",d.session.meanderId,null,"Could not resize meander");
      }else d.session.cancel();
      inspect();draw();return;
    }
    if(d?.copy&&!cancel)d.copy.commit();
    if(d?.kind==="text"){
      const hint={doc:doc(),items:[d.item]};drag=null;
      if(d.before){
        if(cancel){project=revive(d.before,hint);refreshDefs();invalidateViews(doc());refresh();if(fieldSel)fieldSel={...fieldSel};}
        else if(typeof UNDO?.unchanged==="function"&&d.before.pos!=null&&UNDO.unchanged(d.before,project,hint))info("No change");
        else{checkpoint(d.before);change({undoRecorded:typeof UNDO?.unchanged==="function"&&d.before.pos!=null,touched:hint});info((d.t.key?SF().label(d.t.key):"Label")+" moved.");}
      }
      navEmit("move-end");syncTools();inspect();draw();return;
    }
    if(d?.kind==="box" && d.moved && !cancel && pointer){
      const ids=view.enclosed(doc(),defs,boxOf(d.origin,pointer),lineOpts()).filter(i=>!pcbEdit||pcbEdit.selectable(i)).map(i=>i.id);
      assignSelection([...d.previous,...ids]);inspect();
    }
    if(d?.before){
      if(cancel){
        if(d.segment){d.item.points=d.originalPoints;for(const f of d.segment.followers||[])f.wire.points=f.original;}else if(d.resize)d.resize.cancel();else {d.translation.apply(0,0);d.translation.finish();}
        // Back to the mark, with what changed while dragging (a mirror, a live repour's commit).
        project=revive(d.before,dragHint(null,[],{},d));refreshDefs();invalidateViews(doc());refresh();
      }else{
        let follow=[],schAuto=[];
        const routed=commitDragReroute(d);
        if(d.resize?.finish?.())invalidateViews(doc());
        if(!pcb()){
          const sd=doc();
          if(d.segment)schAuto.push(...schWireFinish(sd,[d.item,...(d.segment.followers||[]).map(f=>f.wire)]));
          else if(d.translation){
            if(d.translation.finish())invalidateViews(sd);
            schAuto.push(...schWireFinish(sd,d.translation.affected,true));
          }
          if(schAuto.length)invalidateViews(sd);
        }else if(!d.segment&&d.translation){
          if(d.translation.finish())invalidateViews(doc());
          follow=followDesignators(d.translation.affected.filter(i=>i.kind==="part").map(i=>i.id));
        }
        const moved=schAuto.length?[...follow,...schAuto]:follow;
        const named=routed===false?undefined:dragHint(routed,moved,{},d);
        const st=pcbEdit?.settle?.(undefined,named&&[named]),hint=routed===false?undefined:dragHint(routed,moved,st,d);
        // Dropped back where it started (nothing differs from the mark): no undo step, no unsaved change.
        const undoRecorded=typeof UNDO?.unchanged==="function"&&d.before.pos!=null;
        // A pointer move names its own step.
        if(d.kind==="move"&&!d.sticky)UNDO?.action(d.segment?"drag-object":"move-selection");
        if(undoRecorded&&UNDO.unchanged(d.before,project,hint))info("No change");else{checkpoint(d.before);change({undoRecorded,touched:hint});}
      }
    }
    if(d?.reroute&&cancel)d.reroute.cancel();
    const ended=d?.kind;drag=null;dragPreview=null;guideSession=null;guideResult=null;pcbEdit?.reset();
    if(ended)navEmit("move-end");
    // A completed pan changed only the view; restore the tool cursor it borrowed.
    // A press that only selected (it moved nothing) leaves the tool controls to the frame, as the press did.
    if(ended==="pan"&&!cancel)syncToolCursor();else if(ended==="move"&&!d.before&&!cancel){chromeTools=true;viewsLater();}else syncTools();
    draw();
  }
  function endDrag(cancel){
    // A stationary right press never changed the camera or its canvas cursor.
    if(drag?.right&&!drag.moved){drag=null;return;}
    const d=drag;
    if(d?.finishing){
      if(!cancel)return;
      d.cancelled=true;
      finalizeDrag(d,true);
      return;
    }
    if(!cancel&&d?.kind==="move"&&d.before&&!d.segment&&!d.reroute&&!attachReroute(d)&&d.reroutePending&&d.rerouteLoad){
      d.finishing=true;
      const ownerDoc=doc(),ownerProject=project;
      d.rerouteLoad.then(()=>{
        if(drag!==d||d.cancelled||doc()!==ownerDoc||project!==ownerProject)return;
        attachReroute(d);
        finalizeDrag(d,false);
      });
      return;
    }
    finalizeDrag(d,cancel);
  }
  function afterWorkspaceGesture(action){
    // Drag previews mutate the live model under an Undo mark until placement or Escape.
    if(!drag?.before)return action();
    return new Promise(resolve=>{
      const off=navHost.on("move-end",()=>{off();resolve();});
    }).then(()=>afterWorkspaceGesture(action));
  }
  function cameraFrame(p,inFrame,wheelEnd){
    if(p.covered)return;
    // The wheel animation already runs inside a frame. Include its camera in that paint.
    const now=inFrame&&viewportVisible;
    paneRepaint(p,false,now);p.view.moving?.(wheelEnd);
    if(now){if(frame)cancelAnimationFrame(frame);paintFrame();}
  }
  function cameraEnd(p){
    if(!p.covered)p.view.finishMoving?.(!!frame);
  }
  // Preserve first-contact ordering and its document while the idle camera module loads.
  const inputOps={find:c=>panes.find(q=>q.canvas===c),host:()=>navHost,docId:p=>p===activePane?current:p.docId,active:p=>p===activePane,
    activate:activatePane,frame:cameraFrame,finish:cameraEnd,busy:()=>!!drag&&!drag.sticky};
  let precisionLoad=null;
  // One contact recogniser for every profile. Taps select and cycle, drags pan or move the selection, and
  // a hold picks up the object or opens the context menu on release. Two fingers pan and pinch.
  const createInput=()=>globalThis.WaffleCamera&&globalThis.WaffleCanvasInput?.create(inputOps);
  function inputEvent(e){
    if(globalThis.WaffleCanvasInput?.isReplay(e))return;
    if(e.type==="pointerdown"&&e.pointerType==="touch"&&fieldHover){fieldHover=null;drawPointer();}
    const p=inputOps.find(e.target)||globalThis.WaffleCanvasInput?.surface(e.target)||coldContacts.get(e.pointerId);
    if(p?.covered){e.preventDefault();e.stopImmediatePropagation();return;}
    if(!canvasInput&&!inputLoad)canvasInput=createInput();
    const firstTouch=p?.view&&e.type==="pointerdown"&&e.pointerType==="touch"&&!globalThis.WaffleTouchPrecision&&(!canvasInput||canvasInput.needsTouchPrecision(p.canvas));
    if(firstTouch) {
      precisionLoad??=WaffleLazy.need("WaffleTouchPrecision").catch(error=>info(error.message)).finally(()=>{precisionLoad=null;});
    }
    if(canvasInput&&!inputLoad&&!(firstTouch&&p?.view)){if(!canvasInput.handle(e,p))return;}
    else{
      if(!p?.view)return;
      const direct=e.pointerType==="touch"||e.pointerType==="pen";
      if(e.type==="pointerdown"){
        if(!direct||e.button!==0)return;
        coldContacts.set(e.pointerId,p);
        try{p.canvas.setPointerCapture(e.pointerId);}catch{}
      }else if(e.type.startsWith("pointer")||e.type==="lostpointercapture"){
        if(!coldContacts.has(e.pointerId))return;
      }else if(/^(click|dblclick|auxclick|contextmenu)$/.test(e.type)&&
          (!inputLoad||!direct&&!e.sourceCapabilities?.firesTouchEvents))return;
      const last=pendingInput.at(-1);
      if(pendingInput.length>=128&&e.type==="pointermove"&&last?.e.type===e.type&&last.e.pointerId===e.pointerId)last.e=e;
      else pendingInput.push({e,p,id:inputOps.docId(p)});
      if(!inputLoad){
        const load=inputLoad=WaffleLazy.need(["WaffleCamera","WaffleCanvasInput"]).then(()=>precisionLoad).then(()=>{
          if(inputLoad!==load)return;
          canvasInput??=createInput();
          const waiting=pendingInput;pendingInput=[];coldContacts.clear();inputLoad=null;
          for(const q of waiting)if(!q.p.covered&&q.p.canvas.isConnected&&inputOps.docId(q.p)===q.id)canvasInput?.handle(q.e,q.p);
        },error=>{if(inputLoad===load){pendingInput=[];coldContacts.clear();inputLoad=null;info(error.message);}});
      }
    }
    e.preventDefault();e.stopImmediatePropagation();
  }
  for(const type of ["pointerdown","pointerover","pointermove","pointerup","pointercancel","lostpointercapture","wheel",
    "touchstart","touchmove","touchend","touchcancel","gesturestart","gesturechange","gestureend","click","dblclick","auxclick","contextmenu"])
    addEventListener(type,inputEvent,{capture:true,passive:false});
  // A host whose web view reports touchscreen contacts as mouse input (macOS WKWebView) forwards them here
  // as [id,clientX,clientY] rows. The page takes a contact that starts on a design canvas and replays it as
  // touch pointers; anything else returns false and the host delivers its ordinary mouse events.
  const hostTouches=new Map();
  globalThis.__waffleDirectTouch=(phase,contacts)=>{
    const types={start:"pointerdown",move:"pointermove",end:"pointerup",cancel:"pointercancel"},type=types[phase];
    if(!type||!Array.isArray(contacts))return false;
    let taken=false;
    for(const [id,x,y] of contacts){
      if(!Number.isFinite(id)||!Number.isFinite(x)||!Number.isFinite(y))continue;
      let target=phase==="start"?null:hostTouches.get(id);
      if(phase==="start"){
        hostTouches.delete(id);
        const hit=document.elementFromPoint(x,y);
        if(!(hit instanceof HTMLCanvasElement)||!panes.some(p=>p.canvas===hit)&&!globalThis.WaffleCanvasInput?.surface(hit))continue;
        hostTouches.set(id,target=hit);
      }
      if(!target)continue;
      const end=phase==="end"||phase==="cancel";
      target.dispatchEvent(new PointerEvent(type,{bubbles:true,cancelable:true,composed:true,pointerId:1e6+id,pointerType:"touch",
        isPrimary:hostTouches.size===1,button:type==="pointermove"?-1:0,buttons:end?0:1,clientX:x,clientY:y,
        pressure:end?0:.5,width:20,height:20}));
      if(end)hostTouches.delete(id);
      taken=true;
    }
    return taken;
  };
  function cancelInput(){pendingInput=[];coldContacts.clear();canvasInput?.clear();}
  addEventListener("blur",()=>{cancelInput();rightPress=null;if(drag?.kind==="pan")endDrag(true);});
  document.addEventListener("visibilitychange",()=>{if(document.hidden)cancelInput();});
  function bindCanvas(c){
    const pane=()=>panes.find(p=>p.canvas===c),mine=()=>c===canvas;
    c.addEventListener("pointerdown",e=>{const p=pane();if(!p?.view)return;if(!mine()){if(e.button!==0&&e.button!==1&&e.button!==2)return;activatePane(p);}pointerDown(e);});
    c.addEventListener("pointermove",e=>{if(mine()&&(!drag||drag.sticky||drag.id===e.pointerId))move(e);});
    c.addEventListener("pointerup",e=>{if(mine()&&(!drag||!drag.sticky&&drag.id===e.pointerId))endDrag(false);});
    const cancelContact=e=>{if(mine()&&drag&&!drag.finishing&&!drag.sticky&&drag.id===e.pointerId){rightPress=null;endDrag(true);}};
    c.addEventListener("pointercancel",cancelContact);
    c.addEventListener("lostpointercapture",cancelContact);
    c.addEventListener("pointerleave",e=>{
      if(e.pointerType==="touch"||!mine()||drag)return;
      const repaint=!pcb()||pointerArtwork();
      if(pointer)activePane.palettePoint={doc:doc(),xy:pointer.slice()};
      pointer=null;if(repaint)draw();
    });
    c.addEventListener("contextmenu",e=>{
      e.preventDefault();
      if(!mine()){activatePane(pane());return;}
      if(drag?.sticky){endDrag(true);info("Move cancelled.");return;}
      if(routeSession&&e.ctrlKey&&!e.metaKey&&e.button===0)return;
      if(routeSession)finishRoute();
      else if(chain.length)commitRoute();
      else if(tool==="sch-place"&&globalThis.WaffleSchObjects?.finish())draw();
      else if(tool!=="select"||drag||keyboardPoint||blockOverlay())setTool("select");
      else{
        // Opening a menu in Select still clears transient tools. The menu's own hit
        // handler refreshes Properties and the board if it changes the selection.
        const at=pointer;
        resetTools();pointer=at;
        info("Ready");
      }
    });
    c.addEventListener("dblclick",e=>{if(!mine()||tool!=="select")return;const p=view.screenToWorld(screen(e));
      // Altium: double-click a board object to edit it in Properties (Ctrl/⌘+double-click cross-probes).
      if(e.ctrlKey||e.metaKey)return;
      if(pcb()){if(view.hit(doc(),defs,p,lineOpts())){pointer=p;act("board-properties");e.preventDefault();}return;}if(globalThis.WaffleSchObjects?.dblclick(view.hit(doc(),defs,p,lineOpts()),p,schCtx()))e.preventDefault();});
    c.addEventListener("focus",()=>{if(!mine())activatePane(pane());fitRevealed();});
  }
  let space=false;
  function pointerHere(){
    return pointer || view.screenToWorld([canvas.clientWidth/2,canvas.clientHeight/2]);
  }
  // 3D layout view: view3d.js loads on the first press of 3 and overlays the pane's stage.
  function in3D(p){return !!(p&&globalThis.Waffle3D?.isOpen?.(p.stage));}
  let load3DBusy=false;
  function load3D(then){
    const L=globalThis.WaffleLazy;
    if(L?.has("Waffle3D")){then();return;}
    if(load3DBusy)return;
    const fail=()=>{load3DBusy=false;info("The 3D view could not be loaded. Use File → Export 3D STEP… instead.");};
    if(!L){fail();return;}
    load3DBusy=true;info("Loading 3D view…");
    L.need("Waffle3D").then(()=>{load3DBusy=false;then();},fail);
  }
  function view3dCtx(){
    const p=activePane,paneDoc=()=>p===activePane?doc():panes.includes(p)?docById(p.docId):null;
    return {doc:doc(),defs,defsOf:()=>defs,project,stage:p.stage||$("canvas-stage"),info,revision:()=>revision,document:()=>paneDoc()||null,currentProject:()=>project,units:unit,
      alive:()=>panes.includes(p),holdIdle:editPipeline?.holdIdle,view2d:()=>p.view?.camera(),folder,activate:()=>{if(p!==activePane&&panes.includes(p))activatePane(p);},closed:()=>draw(),exportFile:WaffleIO.exportFile,
      edit:(fn,label,touched)=>{if(p!==activePane&&panes.includes(p))activatePane(p);return edit(fn,label,touched);},
      afterFlip:ids=>followDesignators(ids),
      guardLocked:(ids,label)=>{
        const d=paneDoc();if(!d)return false;
        const set=ids instanceof Set?ids:new Set(ids||[]);
        const locked=(d.items||[]).filter(i=>set.has(i.id)&&i.locked===true);
        if(!locked.length)return true;
        if(p===activePane){installPCBEdit();if(pcbEdit)return pcbEdit.guardLocked(ids,label);}
        info(locked.length===1?(locked[0].ref||"Component")+" is locked — unlock in Inspector":locked.length+" objects are locked — unlock in Inspector");
        return false;
      },
      selection:()=>{const d=paneDoc();return !d?[]:p===activePane?[...selectedIds]:linkedIds(d,doc(),selectedIds);},
      select:ids=>{if(p!==activePane&&panes.includes(p))activatePane(p);const have=new Set(doc().items.map(i=>i.id));assignSelection(ids.filter(id=>have.has(id)));inspect();syncTools();draw();}};
  }
  let keyEvent=null;
  function executeKey(action,param=undefined,nextChord=null){
    if(drag?.finishing&&action!=="escape")return afterWorkspaceGesture(()=>executeKey(action,param,nextChord));
    if(keyEvent&&globalThis.WaffleRouteFeel&&useRouter())action=WaffleRouteFeel.spaceAction(action,keyEvent);
    if(in3D(activePane)&&Waffle3D.command(action,activePane.stage,param))return;
    if(lazyGate(action,()=>executeKey(action,param,nextChord),nextChord))return;
    switch(action){
      case "escape":
        if(lengthSession){lengthSession.cancel();lengthSession=null;info("Length tuning cancelled.");draw();return;}
        if(routeSession){finishRoute();info("Click to start another route, or Escape to select.");return;}
        if(tool==="route"&&chain.length){commitRoute();if(tool==="route")info(pcb()?"Click to start another route, or Escape to select.":"Click a pin to start another wire, or Escape to select.");return;}
        if(tool==="sch-place"&&globalThis.WaffleSchObjects?.finish()){info("Placed. Click to start another, or Escape to select.");return;}
        endDrag(true);setTool("select");choose(null);return;
      case "deselect":setTool("select");choose(null);return;
      case "fit-document":case "fit-objects":{
        const scope=action==="fit-document"?"document":pcb()?"board":"objects";
        glide(()=>{view.fit(doc(),defs,scope);refScale=view.scale()||1;});draw();return;}
      case "rotate-ccw":case "rotate-cw":{
        const step=action==="rotate-ccw"?-90:90;
        // A moving or selected text field turns about its anchor; its part stays put (sch-fields.js).
        if(drag?.kind==="text"&&drag.t.key||fieldSel&&!drag){const ref=drag?{id:drag.item.id,key:drag.t.key}:fieldSel;
          if(drag?.session)drag.session.rotate(step);else edit(()=>SF().turn(doc(),defs,ref,step),undefined,[doc().items.find(i=>i.id===ref.id)]);
          invalidateViews(doc());inspect();draw();return;}
        if(tool==="sch-place"&&globalThis.WaffleSchObjects?.rotate(step))draw();
        else if(!pcb()&&tool==="select"&&selectedIds.size>1){
          const d=doc(),targets=d.items.filter(i=>selectedIds.has(i.id)&&(i.kind==="part"||globalThis.WaffleSchObjects?.rotatable(i)));
          if(targets.length){
            const touched=[];
            edit(()=>{
              for(const it of targets){
                if(it.kind==="part")touched.push(...A.transformPart(d,it,defs.get(it.def),{angle:((it.angle||0)+step+360)%360},undefined,{defs,query:b=>view.query(d,defs,b),avoidPinShorts:true}));
                else{WaffleSchObjects.rotateItem(it,step);touched.push(it);}
              }
              touched.push(...schWireFinish(d,touched));
            },undefined,()=>touched);
          }
        }
        else if(!pcb()&&globalThis.WaffleSchObjects?.rotatable(active())&&tool==="select"){const item=active();edit(()=>WaffleSchObjects.rotateItem(item,step),undefined,[item]);}
        else if(pending || movingObject){ghostAngle=(ghostAngle+step+360)%360;draw();}
        else if(active()?.kind==="part"){const item=active();if(pcbEdit&&!pcbEdit.guardLocked([item.id],"Rotate",()=>executeKey(action,param)))return;editTransform(item,{angle:((item.angle||0)+step+360)%360},true);}
        return;}
      case "grid-next":{
        // G steps up through the presets of the current unit; Shift+G steps down.
        const sizes=U.presets(unit(),doc().kind),g=doc().grid;
        const next=param===-1?[...sizes].reverse().find(n=>n<g-1e-9)??sizes.at(-1):sizes.find(n=>n>g+1e-9)??sizes[0];
        edit(()=>{doc().grid=next;},undefined,[{doc:doc(),items:[],fields:["grid"]}]);info(gridText());return;}
      case "grid-picker":case "grid-custom":{
        const d=doc(),target={scope:"document",documentId:d.id,path:["grid"]};
        WaffleEditorKeys.gridPicker(d.grid,action==="grid-custom",(value,entry)=>{
          const fields=globalThis.WaffleNumericFields;
          // The grid, and what was typed for it (kept with the document or the project).
          if(value!==d.grid || entry || fields?.stored(project,target))edit(()=>{d.grid=value;fields?.remember(project,target,entry);},undefined,[{doc:d,items:[],fields:true},{fields:true}]);
          info(gridText());
        },{unit:unit(),kind:d.kind,target});return;}
      case "layer-controls":if(pcb()){WafflePCBLayerBar.controls();syncTools();}return;
      case "length-key":{if(!lengthSession)return;updateTuning(pointer);const r=lengthSession.key(param);if(r?.properties){lengthProperties(r.properties);return;}if(r?.gauge?.text)info(r.gauge.text);draw();return;}
      case "view-2d":if(in3D(activePane))Waffle3D.close(activePane.stage);if(globalThis.WaffleStackup?.setPlanning)WaffleStackup.setPlanning(false);info("2D layout mode");draw();return;
      case "view-3d":if(!pcb())return;load3D(()=>{if(pcb())Waffle3D.open(view3dCtx());});return;
      case "view-planning":if(!pcb())return;if(in3D(activePane))Waffle3D.close(activePane.stage);if(globalThis.WaffleStackup?.setPlanning){if(WaffleStackup.setPlanning(true)===false)info("Rigid-flex support is not loaded.");else{info("Board planning mode: regions and bend lines");draw();}}else info("Board planning mode arrives with rigid-flex support.");return;
      case "view-config":if(pcb()&&globalThis.WaffleViewConfig)WaffleViewConfig.toggle(viewConfigCtx);return;
      case "pan-hold":space=true;return;
      case "route-bend":if(routeSession){routeSession.toggleBend();routePointer=null;draw();return;}reverseBend=!reverseBend;draw();return;
      case "route-mode":{
        if(useRouter()){const cs=WaffleRouter.corners;
          if(routeSession){routeSession.cycleCorner(1);routePrefs.corner=routeSession.state?.corner;routePointer=null;}
          else {
            const corner=routeCornerOverride||WaffleRouteFeel.routeOptions(routePrefs.corner).corner||cs[0];
            routeCornerOverride=routePrefs.corner=cs[(cs.indexOf(corner)+1)%cs.length];
          }
          info(WaffleRouter.cornerNames?.[routePrefs.corner]||routePrefs.corner);draw();return;}
        const modes=pcb()?["45","90","free"]:["90","45","free"];
        routeMode=modes[(modes.indexOf(routeMode||modes[0])+1)%modes.length];
        info(routeMode==="free"?"Free-angle routing":routeMode+"° routing");draw();return;}
      case "route-conflict":if(routeArm)routeArm.steps++;else cycleConflict(1);return;
      case "route-gloss-effort":if(globalThis.WaffleRouteFeel){info(WaffleRouteFeel.glossKey(routeSession));draw();}return;
      case "route-follow":if(globalThis.WaffleRouteFeel&&useRouter()){info(WaffleRouteFeel.followKey(routeSession));routePointer=null;draw();}return;
      case "route-layer-next":case "route-layer-prev":{
        if(!routeSession)return;const all=currentLayers();if(all.length<2)return;
        const st=routeSession.state||{},nets=Array.isArray(st.nets)&&st.nets.length?st.nets:st.pair?[st.pair.positive,st.pair.negative].filter(Boolean):[st.net||""];
        const at=routeSession.anchor?.()?.point||routePreview?.end||routeSession.cursor||st.cursor||pointer,R=globalThis.WaffleRouter;
        const ok=R?.routingLayers?new Set(R.routingLayers(doc(),defs,R.core?.rulesFor?.(doc(),{},project,defs),nets,at)):null;
        const k=Math.max(0,all.indexOf(layer)),step=action==="route-layer-next"?1:-1;
        let next=null;for(let i=1;i<all.length;i++){const c=all[(k+step*i+all.length*i)%all.length];if(!ok||ok.has(c)){next=c;break;}}
        if(!next){info("No other copper layer is allowed for routing.");return;}
        routerLayer(next);return;}
      case "route-via":if(routeSession?.addVia){const r=routeSession.addVia();if(r?.ok&&r.layer){layer=r.layer;syncTools();}if(r?.message)info(r.message);routePointer=null;draw();}return;
      case "route-autoshrink":if(routeSession?.toggleAutoShrink){routePrefs.autoShrink=routeSession.toggleAutoShrink();info("Diff pair auto-shrink "+(routePrefs.autoShrink?"on":"off"));routePointer=null;draw();}else{routePrefs.autoShrink=routePrefs.autoShrink===false;info("Diff pair auto-shrink "+(routePrefs.autoShrink?"on":"off"));}return;
      case "route-transition":{const list=globalThis.WaffleDiffPair?.transitions||["mitered","rounded","step"];
        routePrefs.transition=routeSession?.cycleTransition?routeSession.cycleTransition(1):list[(list.indexOf(routePrefs.transition||list[0])+1)%list.length];
        info(globalThis.WaffleDiffPair?.transitionNames?.[routePrefs.transition]||routePrefs.transition);routePointer=null;draw();return;}
      case "route-width":if(routeSession?.nextWidth){const w=routeSession.nextWidth(param===-1?-1:1);routePointer=null;if(Number.isFinite(w))info("Track width "+len(w));inspect();draw();}return;
      case "route-via-size":if(routeSession?.nextVia){const v=routeSession.nextVia(param===-1?-1:1);routePointer=null;if(v?.diameter)info("Via "+len(v.diameter)+" / "+len(v.drill));inspect();draw();}return;
      case "route-arc":if(routeSession&&globalThis.WaffleRouteFeel){info(WaffleRouteFeel.arcKey(routeSession,param));routePointer=null;draw();}return;
      case "route-back":
        if(routeSession){if(!routeSession.back()){routeSession.cancel();routeSession=null;routePreview=null;}routePointer=null;const bl=routeSession?.state?.layer;if(bl&&bl!==layer){layer=bl;syncTools();inspect();}draw();return;}
        if(routeStops.length){routeStops.pop();chain.length=routeStops.at(-1)||0;if(!chain.length)routeNet="";draw();}return;
      case "cursor-step":{
        pointer=pointerHere().map((v,n)=>A.snap(v+(n||!view.flipped?.()?1:-1)*param[n]*doc().grid,doc().grid));keyboardPoint=true;
        showCoords(pointer);
        draw();return;}
      case "nudge":nudgeSelection((view.flipped?.()?-1:1)*param[0]*doc().grid,param[1]*doc().grid);return;
      case "place-at-pointer":{
        pointer=param??pointerHere();clickTool(tool==="paste"?pastePoint(pointer):snapAt(pointer));return;}
      case "select-at-pointer":choose(view.hit(doc(),defs,pointerHere(),lineOpts())?.id||null);return;
      case "tool-properties":{
        if(!pcb()&&globalThis.WaffleSchPlace?.popover(placeCtx()))return;
        globalThis.WaffleWorkbench?.revealPanel?.("properties");syncTools();
        const field=$("inspector").querySelector('[aria-label^="Width ("],[aria-label="Net"]');
        field?.focus();field?.select?.();return;}
      case "zoom-at":view.zoom(param,view.worldToScreen(pointerHere()));draw();return;
      case "keep-routing":case "prefix-cancel":return;
      case "route":case "via":case "label":case "junction":case "measure":case "pan":
        act(action);canvas.focus();return;
      default:act(action);
    }
  }
  function captureImageHost(host){
    const doc=host.doc(),session=host.folderProject?.(),op=new AbortController();
    const current=()=>!op.signal.aborted&&host.doc()===doc&&host.folderProject?.()===session;
    const offDoc=host.on("document",()=>{if(!current())op.abort();});
    const offProject=host.on("replace",()=>op.abort());
    return {doc,session,signal:op.signal,current,close(){offDoc();offProject();}};
  }
  globalThis.WaffleNotebookImageDrop={capture:captureImageHost};
  function placeAttachment(file,point,source){
    if(!file || !globalThis.WaffleNavHost?.folderProject?.() || doc().kind!=="schematic" ||
       !/^(image\/(heic|heif|png|jpeg|webp|svg\+xml)|application\/pdf)$/.test(file.type) && !/\.(heic|heif|png|jpe?g|webp|svg|pdf)$/i.test(file.name))return false;
    const scope=captureImageHost(navHost);
    WaffleLazy.need("WaffleNotebookImageUI").then(ui=>scope.current()&&ui.insert({host:navHost,file,point,source,signal:scope.signal}))
      .catch(e=>{if(!scope.signal.aborted)info(e.message);}).finally(scope.close);
    return true;
  }
  const designClipboard=WaffleSelectionClipboard.install({capture:cut=>WaffleEditSelection.capture(doc(),defs,selectedIds,cut,project.blobs,project),
    store:storeSelection,local:()=>clipboard,attachment:file=>placeAttachment(file,pointer,"paste"),memberFiles:rows=>globalThis.__waffleCopyNativeDocuments(rows),
    place:clip=>beginPaste(clip),report:info,context:()=>doc(),revision:()=>revision});
  const shortcuts=WaffleEditorKeys.create(executeKey,text=>{
    if(text){shortcutStatus||=$("status")?.textContent||"Ready";info(text);}
    else if(shortcutStatus){info(shortcutStatus);shortcutStatus="";}
  },(event,command)=>!command.run&&designClipboard.nativeShortcut(event,command.action));
  let heldShortcuts=null;
  function clearShortcuts(){heldShortcuts=null;shortcuts.clear();}
  window.addEventListener("blur",()=>{space=false;clearShortcuts();});
  document.addEventListener("pointerdown",clearShortcuts,true);
  document.addEventListener("focusin",clearShortcuts);
  // A modal dialog or an open work menu. The dialogs and menus that are open are followed by their open
  // attribute (a dialog is shown modally only in the page; the menus are the page's own), so a key asks
  // them and not the page, whose lists the browser walks again after any change to it.
  let openWatch=null;const opened=new Set();
  function noteOpen(n){if((n.localName==="dialog"||n.localName==="details"&&n.classList.contains("work-menu"))&&n.open)opened.add(n);else opened.delete(n);}
  function modalOpen(){
    if(!openWatch){
      for(const d of document.getElementsByTagName("dialog"))noteOpen(d);
      for(const m of document.getElementsByClassName("work-menu"))noteOpen(m);
      openWatch=new MutationObserver(records=>{for(const r of records)noteOpen(r.target);});
      openWatch.observe(document,{subtree:true,attributes:true,attributeFilter:["open"]});
    }
    for(const r of openWatch.takeRecords())noteOpen(r.target);
    for(const n of opened){
      if(!n.isConnected||!n.open){opened.delete(n);continue;}
      if(n.localName==="details"||n.matches(":modal"))return true;
    }
    return false;
  }
  function keyState(e){
    const docView=!!(e.target?.closest?.(".doc-view:not([hidden])")
      || (document.body.classList.contains("document-view-active") && (e.target===document.body||e.target===document.documentElement||e.target===canvas)));
    return {kind:doc().kind,documentId:current,
      modal:!!(modalOpen()||e.target.closest?.("dialog[open], .ui-tool-surface, .ui-tool-strip-lead, .ui-tool-strip-end")),docView,canvas:!docView&&e.target===canvas,
      interactive:!["select","pan"].includes(tool),tool,selected:selectedIds.size>0,selectionCount:selectedIds.size,tuning:!!lengthSession,cursorAt:keyboardPoint,view3d:in3D(activePane),busRouting:!!routeSession?.bus,
      get rotatable(){
        if(pending||drag?.kind==="text"&&drag.t.key||fieldSel&&!drag||movingObject?.item.kind==="part"||tool==="sch-place")return true;
        if(tool!=="select"||drag||!selectedIds.size)return false;
        if(in3D(activePane))return doc().items.some(i=>selectedIds.has(i.id)&&i.kind==="part");
        if(!pcb())return doc().items.some(i=>selectedIds.has(i.id)&&(i.kind==="part"||!!globalThis.WaffleSchObjects?.rotatable(i)));
        return selectedIds.size===1&&active()?.kind==="part";
      },
      canProperties:pcb() && (routing() || tool==="via") || !pcb() && (tool==="place"&&!!pending || tool==="sch-place" || tool==="label"),dragging:drag?.kind==="move"&&!!drag.before,sticky:!!drag?.sticky};
  }
  // Save the first real key strokes until the selected profile can resolve them.
  function holdShortcut(e,ready){
    const preset=WaffleKeymap.preset();
    if(!heldShortcuts||heldShortcuts.preset!==preset){
      const waiting=heldShortcuts={doc:doc(),pane:activePane,preset,target:e.target,focus:document.activeElement,events:[]};
      ready.then(loaded=>{
        if(heldShortcuts!==waiting)return;
        heldShortcuts=null;
        if(!loaded||waiting.focus!==document.activeElement||!waiting.target.isConnected)return;
        for(const event of waiting.events){
          if(waiting.doc!==doc()||waiting.pane!==activePane||waiting.preset!==WaffleKeymap.preset())break;
          // A lead shortcut can focus an input. Send the next stroke to the same target
          // it would have reached if the preset had already been loaded.
          const target=document.activeElement===waiting.focus?waiting.target:document.activeElement;
          target?.dispatchEvent(event);
        }
      });
    }
    heldShortcuts.events.push(new KeyboardEvent(e.type,e));
    e.preventDefault();
  }
  document.addEventListener("keyup",e=>{
    if(e.code!=="Space"&&e.key!==" ")return;
    space=false;
    if(heldShortcuts)heldShortcuts.events.push(new KeyboardEvent(e.type,e));
  });
  function handleShortcut(e){
    if(designClipboard.textShortcut(e)){shortcuts.clear();return;}
    const state=keyState(e),ready=WaffleKeymap.pendingPreset();
    if(ready){
      if(shortcuts.waitsForPreset(e,state))holdShortcut(e,ready);
      return;
    }
    keyEvent=e;try{
      if(!shortcuts.handle(e,state))designClipboard.preventUnboundShortcut(e);
    }finally{keyEvent=null;}
  }
  // A grid that owns design history resolves those bindings before its cell keys.
  document.addEventListener("keydown",e=>{if(WaffleEditorKeys.ownsHistory(e.target))handleShortcut(e);},true);
  document.addEventListener("keydown",e=>{if(!WaffleEditorKeys.ownsHistory(e.target))handleShortcut(e);});
  window.addEventListener("atrium-command",e=>{act(e.detail);syncChecks();});
  window.addEventListener("dragover",e=>e.preventDefault());
  window.addEventListener("drop",e=>{
    e.preventDefault();
    if(dialog.open)return;
    const files=Array.from(e.dataTransfer.files);
    const receiver=globalThis.WaffleDropEditor;
    const token=e.isTrusted && receiver && e.dataTransfer.getData(receiver.type);
    if (token && e.target===canvas) {
      const b=canvas.getBoundingClientRect(),hit=navHost.hit(canvas,e.clientX,e.clientY);
      const kind=doc().kind==="pcb" ? "board" : doc().kind==="schematic" ? "sheet" : doc().kind;
      const point=hit?.point || view.screenToWorld([e.clientX-b.left,e.clientY-b.top]);
      receiver.reference({token,isTrusted:e.isTrusted},navHost,{kind,point}).catch(error=>info(error.message));
      return;
    }
    const directories=Array.from(e.dataTransfer.items||[],item=>item.webkitGetAsEntry?.())
      .filter(entry=>entry?.isDirectory).map(entry=>entry.name);
    const fallback=()=>{
      if(e.target===canvas && files.length===1){const b=canvas.getBoundingClientRect();
        if(placeAttachment(files[0],view.screenToWorld([e.clientX-b.left,e.clientY-b.top])))return;}
      importFiles(files,{drop:true,directories});
    };
    if(e.isTrusted && files.length && !directories.length && globalThis.WafflePrefs?.get("butter.drop")===true){
      const target={isTrusted:e.isTrusted,target:e.target,clientX:e.clientX,clientY:e.clientY,files};
      const source=doc(), stamp=revision, start=drop=>doc()===source&&revision===stamp
        ? drop.handle(target,navHost,()=>true) : true;
      (receiver ? Promise.resolve(start(receiver)) : WaffleLazy.need("WaffleDropEditor").then(start))
        .then(handled=>{if(!handled)fallback();}).catch(error=>info(error.message));
    }else fallback();
  });
  function flushParkedProjects(reason="exit"){
    for(const e of workspaceProjects){
      if(e===activeEntry)continue;
      if(e.fileSession?.folder&&entryDirty(e))e.fileSession.folder.flushDrafts?.();
      else if(e.fileSession?.imported){
        const entries=globalThis.WaffleImportReports?.retainedForSession?.(e.fileSession)
          ||(e.fileSession.imported.entry?[e.fileSession.imported.entry]:[]);
        globalThis.WaffleForeignDrafts?.flushParked?.(e.fileSession.imported,e.project,e.revision,entries,entryDirty(e))?.catch?.(()=>{});
      }else if(e.autosaveState?.hadPending&&entryDirty(e)&&!e.starter){
        globalThis.WaffleAutosave?.flushParked?.(e.project,e.autosaveState,{dirty:true,revision:e.revision,reason})?.catch?.(()=>{});
      }
    }
  }
  window.addEventListener("pagehide",()=>{if(dirty)persist();flushParkedProjects("exit");});
  matchMedia("(max-width:620px)").addEventListener?.("change",e=>{
    document.body.classList.toggle("hide-left",e.matches);document.body.classList.toggle("hide-right",e.matches);syncTools();draw();});
  const pcbEditContext={doc,defs:()=>defs,
    // selectable with the view's options read once, for a pass over many objects (an object snap).
    selector:()=>{const d=doc(),o=lineOpts();return i=>view.selectable(i,d,o,defs)&&(!pcbEdit||pcbEdit.selectable(i));},project:()=>project,pcb,view:()=>view,canvas:()=>canvas,stage:()=>activePane.stage,
    selection:()=>selectedIds,selectedItems,primary:()=>selected,selectionVersion:()=>selectionVersion,
    select:(ids,primary)=>{assignSelection(ids,primary);inspect();syncTools();draw();},selectable,pruneSelection:()=>{pruneSelection();syncTools();draw();},
    edit,field,info,draw,syncChecks,inspect:()=>inspect(),refreshDefs:()=>refreshDefs(true),unit,len:mm=>len(mm),parseLength:t=>U.parse(t,unit()),unitValue:mm=>U.value(mm,unit()),
    layers:()=>currentLayers(),hiddenLayers:()=>hidden,layerName:l=>WafflePCBAppearance.name(l),revision:()=>revision,drag:()=>drag,hit:p=>view.hit(doc(),defs,p,lineOpts()),
    mode:()=>tool==="place"&&pending?"place":tool==="move-object"&&movingObject?"move-object":drag?.kind==="move"&&drag.before&&!drag.finishing?"drag":"select",
    afterFlip:ids=>{const placed=doc().items.filter(i=>ids.includes(i.id)&&i.designator).map(i=>i.id);return placed.length&&globalThis.WaffleDesignators?WaffleDesignators.apply(doc(),WaffleDesignators.relayout(doc(),defs,placed,{project})):[];},
    onFlipBoard:f=>{const want=f?"Bottom":"Top";if(currentLayers().includes(want)&&!hidden.has(want))setActiveLayer(want);},
    zoomTo:ids=>{const s=new Set(ids),items=doc().items.filter(i=>s.has(i.id));if(items.length){glide(()=>view.fit({...doc(),outline:[],items},defs,"objects"));draw();}}};
  function installPCBEdit(){
    if(pcbEdit || !globalThis.WafflePCBEdit)return;
    pcbEdit=WafflePCBEdit.install(pcbEditContext);
    syncChecks();
    inspectInBackground();
  }
  // Navigation host for palette.js, crossprobe.js, drc-view.js, nets-panel.js and pcb-list.js.
  function paneInfo(p){
    const active=p===activePane;
    return {canvas:p.canvas,view:p.view,docId:active?current:p.docId,active,
      options:active?{hidden,layer,layerMode,transientGeometry:!!drag?.before}:{...p.state,transientGeometry:p.docId===current&&!!drag?.before}};
  }
  function paneOwner({view,docId,active}){
    return panes.find(p=>p.view===view&&(p===activePane)===active&&(active?current:p.docId)===docId);
  }
  // Show a document in the inactive split pane without activating it (cross-probe keeps focus).
  function showInOther(id){
    const p=otherPane();if(!p?.view||!docById(id))return false;
    if(p.docId!==id){
      globalThis.WaffleCamera?.stopWheel?.(p.view);
      if(p.state&&docById(p.docId))documentViews.set(p.docId,{view:p.view.camera(),...p.state});
      const saved=documentViews.get(id);p.docId=id;p.sig="";
      p.state=saved?{refScale:saved.refScale,hidden:new Set(saved.hidden),layer:saved.layer,layerMode:saved.layerMode}:{refScale:1,hidden:new Set(),layer:"Top",layerMode:"all"};
      if(saved)p.view.restoreCamera(saved.view);else{p.view.fit(docById(id),defs);p.state.refScale=p.view.scale()||1;}
      syncSplit();saveSplit();navEmit("panes");
    }
    p.version++;schedule();return true;
  }
  function prepareWorkbench(p=project,{starterView=starter}={}){
    const modules=["WafflePCBEdit","WaffleDock","WaffleWireEdit","WaffleTabDrop","WaffleTooltip","WaffleSurfaceMotion","WaffleExtensions"];
    // A PCB can be activated synchronously from another document or a split pane.
    if(p.documents.some(d=>d.kind==="pcb"))modules.push("WaffleConnectivity");
    if(!starterView)modules.push("WaffleProjectTree");
    if(p.documents.some(d=>d.items.some(i=>i.kind==="part")))modules.push("WaffleSchFields");
    // pcb-edit.js settle rebuilds stale teardrops with WaffleTeardrops (and its router): load it with the board.
    if(p.documents.some(d=>d.kind==="pcb"&&d.items.some(i=>i.teardropStyle)))modules.push("WaffleTeardrops");
    const install=()=>{installPCBEdit();installTabDrop();attachExtensions();};
    if(globalThis.WaffleLazy?.has(modules)){install();return Promise.resolve();}
    return WaffleLazy.need(modules).then(install);
  }
  const navHost={
    placing:()=>tool==="place"&&!!pending,
    // The active design canvas under a client point. An inactive split pane counts only when asked to
    // activate it, so a library drag that merely crosses a pane leaves it alone; the release activates it.
    canvasAt(x,y,activate=false){const el=document.elementFromPoint(x,y),p=panes.find(p=>p.view&&p.canvas===el);if(!p||p!==activePane&&!activate)return null;if(p!==activePane)activatePane(p);return canvas;},
    // A library drag ends with one part where the pointer was released, then returns to Select.
    placeAt(x,y,opts){
      if(tool!=="place"||!pending)return false;
      const p=snapAt(pointer=view.screenToWorld(screen({clientX:x,clientY:y})));
      if(schPlacementClicks){schPlacementClicks.push({at:p,angle:ghostAngle,once:true,amend:!!opts?.amend});return true;}
      clickTool(p,opts);if(tool==="place")setTool("select");return true;
    },
    canvasGeometryRoots:()=>panes.map(visibleBoardForPaint).filter(Boolean),
    hasBoardArtwork:d=>d?.kind==="panel"||d?.kind==="pcb"&&!!(d.items?.length||d.outline?.length||d.boardShape||d.pcbDrawing?.pours?.length),
    boardGeometry(root=doc(),defaults){return globalThis.WaffleResolvedGeometry?.readEditor(project,root,defaults)??null;},
    async prepareBoardGeometry(root=doc(),defaults){
      if((root?.kind!=="pcb"&&root?.kind!=="panel")||!project.documents.includes(root))return null;
      const owner=project;
      const geometry=await WaffleLazy.need("WaffleResolvedGeometry");
      return geometry.prepareEditor(navHost,owner,root,defaults);
    },
    project:()=>project,projects:explorerProjects,activeProjectId:()=>activeEntry?.id||null,activateProject,doc,docById,documentRefs:()=>folder()?.documents()||project.documents,currentId:()=>current,defs:()=>defs,revision:()=>revision,
    authoredRevision:()=>authoredRevision,afterWorkspaceGesture,
    folderProject:folder,saveAll:o=>save({...o,all:true}),savedWritePending:()=>folderPending,
    requireProjectClosure:o=>folder()?.requireClosure(o)||Promise.resolve(project),
    selection:()=>[...selectedIds],selectedItems,fieldFocus,tool:()=>tool,
    // The tool buttons' pressed, disabled, hidden and named states, as after an action (bars.js redraws the Active Bar).
    syncTools:()=>{syncToolTitles(true);syncTools();},syncChecks,units:unit,info,edit,act,executeKey,revealInspector,prepareWorkbench,
    // A transparent native window is occluded until its first frame is ready.
    async prepareLaunch(){
      await prepareWorkbench();
      revealInspector(true);
      if(!activeDirty&&!frame)return;
      if(frame)cancelAnimationFrame(frame);
      paintFrame(true);
    },
    palettePoint:()=>pointer||(activePane.palettePoint?.doc===doc()?activePane.palettePoint.xy:null),
    // DRC markers and Timing Vision: layer visibility, the selection filter and the live route or tuning session.
    hiddenLayers:()=>hidden,selectable:i=>selectable(i),liveRoute:()=>routeSession?{preview:routePreview,net:routeSession.state?.net??null,pair:routeSession.state?.pair??null}:null,
    liveTune:()=>lengthSession?{net:lengthSession.net,mode:lengthSession.mode,overlay:lengthSession.overlay?.()||null}:null,
    exportFile:(name,text)=>WaffleIO.exportFile(name,text),
    canvas:()=>canvas,view:()=>view,panes:()=>panes.filter(p=>p.view).map(paneInfo),paneCoverage,
    cameraPanSize(){const kind=doc().kind;return kind==="schematic"||kind==="drawing"?activePane.size:undefined;},
    viewportDiagnostics(){
      const kind=starter?"home":in3D(activePane)?"3d":doc().kind;
      const node=kind==="3d"?activePane.stage:canvas;
      const presentation=starter?"not-applicable":activePane.covered?"covered":viewportVisible&&node?.isConnected?"foreground":"hidden";
      return {kind,presentation,width:node?.clientWidth,height:node?.clientHeight,
        gpu:globalThis.WaffleCanvasGPU?.diagnosticState(view?.internals())??{
          state:viewportVisible?"2d":"paused",contexts:0,losses:0,activeBytes:0,parkedScenes:0,warmupPending:false}};
    },
    ownsPane:owner=>!!paneOwner(owner),activatePane(owner){const p=paneOwner(owner);if(!p)return false;activatePane(p);return true;},repaintPane(owner){const p=paneOwner(owner);if(p)paneRepaint(p);},
    editInProgress:()=>!!drag||!!routeSession||chain.length>0,
    captureViewState(){
      if(in3D(activePane)||!canvas.clientWidth||!canvas.clientHeight)return null;
      return {documentId:current,camera:view.camera(),viewport:{pixelWidth:canvas.clientWidth,pixelHeight:canvas.clientHeight},
        ...(pcb()?{layers:{hidden:[...hidden],active:layer,mode:layerMode}}:{})};
    },
    applyViewState(state){
      if(state.documentId!==current||navHost.editInProgress()||in3D(activePane))return false;
      if(pcb()&&state.layers){
        hidden=new Set(state.layers.hidden);layer=state.layers.active;layerMode=state.layers.mode;
      }
      homeFit=openFit=null;refScale=state.camera.referenceScale;view.restoreCamera(state.camera);
      assignSelection(state.selection,state.selection[0]??null);setHighlight(state.netHighlight||"");
      selectComponent();syncTools();inspect();draw();return true;
    },
    captureWorkspaceSplit(){return splitState&&otherPane()?.docId?{direction:splitState.orientation,ratio:splitState.ratio,secondary:otherPane().docId}:null;},
    async applyWorkspaceSplit(active,split){
      if(!split){closeSplit(true);if(folder()?.localState.split)saveSplit();}
      await selectDocument(active);
      if(split)await openSplit(split.direction,split.secondary,{focus:false,ratio:split.ratio});
      refresh();
    },
    select(ids,primary=null,{afterMenu=false}={}){
      const owner=doc(),byId=documentItems(owner)?.byId;
      assignSelection(ids.filter(id=>byId?.has(id)||owner.items.some(i=>i.id===id)),primary);
      chromeLater("selection");
      if(!afterMenu){draw();return;}
      // A warm menu is ready to paint. Submit the selection's canvas update on
      // the following frame, provided the same pane and selection still own it.
      const pane=activePane,selection=selectedIds;
      requestAnimationFrame(()=>{if(activePane===pane&&doc()===owner&&selectedIds===selection)draw();});
    },
    flushChrome,selectDocument:id=>selectDocument(id),showInOther,/* split-follow */openSplit:(o,id,f)=>openSplit(o||"right",id,{focus:false,...f}),
    // Start page and Preferences (prefs.js): the untouched starter project, and the PCB toggles Preferences owns.
    isStarter:()=>starter,setPref(k,v){if(k==="pcb.trackWidth"){if(!routeWidthSet&&v>0)routeWidth=+v;return true;}v=!!v;if(k==="routing.liveReturnPath"){globalThis.WaffleNavCommon?.setChecked?.("return-path-live",v);if(v&&routeSession&&!globalThis.WaffleReturnPath)WaffleLazy.need("WaffleReturnPath").then(()=>draw(),()=>{});else draw();return true;}if(k==="schematic.hopOvers"){const d=doc();if(d?.kind==="schematic"&&!!d.hopOvers!==v)edit(()=>{if(v)d.hopOvers=true;else delete d.hopOvers;},undefined,[{doc:d,items:[],fields:["hopOvers"]}]);return true;}if(k==="pcb.rerouteOnDrag")dragPrefs.enabled=v;else if(k==="pcb.smartGuides")smartGuides=v;else if(k==="pcb.designatorsFollow")designatorFollow=v;else if(k==="pcb.showRatsnest"){if(showUnrouted!==v){showUnrouted=v;inspect();draw();navEmit("unrouted");}}else if(k==="pcb.hud"){if(pcbEdit?.state&&!!pcbEdit.state.hud!==v)pcbEdit.act("hud");}else return false;syncTools();return true;},
    highlight:()=>highlight,highlightMembers:schematicHighlight,highlightSelected:()=>!!highlight&&highlightSelectionVersion===selectionVersion,setHighlight,clearHighlight:()=>clearHighlight(),
    // altium-keys.js: point picks, hit tests in world coordinates and the live router's presets.
    pickPoint:(t,o)=>pickPoint(t,o),hitAt:p=>view.hit(doc(),defs,p,lineOpts()),enclosed:b=>view.enclosed(doc(),defs,b,lineOpts()).filter(i=>selectable(i)),
    selectableItems:()=>doc().items.filter(i=>selectable(i)),beginStickyMove,drag:()=>drag,setLayer:v=>setActiveLayer(v),
    routeTool:()=>routeSession?{presets:()=>routeSession?.presets?.()||null,state:()=>routeSession?.state||{},
      refresh(){routePointer=null;draw();},
      setWidth(w){const r=routeSession?.setWidth?.(w);routeWidth=r||routeWidth;routeWidthSet=true;routePointer=null;draw();return r;},
      setVia(v){const r=routeSession?.setVia?.(v);routePointer=null;draw();return r;}}:null,
    showUnrouted:()=>showUnrouted,
    connections:()=>pcb()?view.boardConnectivity(doc(),defs):null,
    allowsHover:c=>tool==="select"&&!drag&&!space&&!in3D(panes.find(p=>p.canvas===c))&&!dialog.open,
    hit(c,x,y,all){
      const p=panes.find(q=>q.canvas===c);if(!p?.view)return null;
      const b=c.getBoundingClientRect(),pt=p.view.screenToWorld([x-b.left,y-b.top]),d=p===activePane?doc():docById(p.docId);if(!d)return null;
      const o=p===activePane?lineOpts():{hidden:p.state.hidden,layer:p.state.layer,layerMode:p.state.layerMode};
      // all: every object under the point, topmost first (touch taps cycle through them).
      if(all)return hitList(p.view,d,pt,o);
      return {doc:d,item:p.view.hit(d,defs,pt,o),point:pt,pane:paneInfo(p)};
    },
    zoomTo(box,options){if(!box||!globalThis.WaffleNavCommon)return;glide(()=>view.restoreCamera(WaffleNavCommon.cameraFor(box,canvas.clientWidth||800,canvas.clientHeight||600,view.camera(),options)));draw();},
    centerOn(p){glide(()=>view.restoreCamera({...view.camera(),cx:p[0],cy:p[1]}));pointer=p;keyboardPoint=true;writeCoords(p);canvas.focus();draw();},
    messageContext:()=>({project,currentProject:()=>project,info,exportFile:WaffleIO.exportFile,
      select:id=>{const owner=project.documents.find(d=>d.items.some(i=>i.id===id));if(owner&&owner.id!==current)selectDocument(owner.id);choose(id,true);},
      locate:(id,point)=>{choose(id);const at=view.worldToScreen(point);glide(()=>view.pan(canvas.clientWidth/2-at[0],canvas.clientHeight/2-at[1]));canvas.focus();draw();}}),
    redraw,redrawPourLOD,invalidate({overlay=false}={}){navVersion++;if(overlay)drawPointer();else draw();},
    invalidateDocument(id,artwork=false){
      for(const p of panes)if((p===activePane?current:p.docId)===id){
        if(artwork)p.view?.invalidate?.(docById(id));
        paneRepaint(p);
      }
    },
    /* annotate: pointer-only overlay frame */redrawOverlay:()=>drawPointer(),
    // Derived data (live pours): change the document without an undo checkpoint and without
    // clearing redo; history keeps the copper that matched each snapshot. A clean project stays clean.
    derive(fn,{source,touched,persistDerived}={}){const was=dirty;fn();change({source,touched,persistDerived});if(!was)dirtyState(false);},
    // The declaration of an edit that rewrites the project as a whole (an import merged in, a revision
    // or a draft restored): every document with all its objects and fields, the library and the
    // project's fields. Pass the function itself, so that it names the documents the edit leaves. library: the
    // library as a whole (true, the default), the definitions the edit changed (a list), or none (false).
    touchedAll:(library=true)=>[...project.documents.map(d=>({doc:d,items:d.items,fields:true})),{library},{fields:true}],
    stageEdit:editPipeline?.stage,holdEditFrom:editPipeline?.holdFrom,
    // {frame:true}: the listener shows something and need not run in the task that changed it (frameEmit).
    on(t,f,o){const all=o?.frame?frameListeners:navListeners;if(!all.has(t))all.set(t,new Set());all.get(t).add(f);return ()=>all.get(t).delete(f);},
    routeSelectedNet(net){
      if(!pcb()||!net)return;
      if(!ensureCopperLayer())return;
      const pair=globalThis.WaffleDiffPair?.find(doc(),net);
      setTool(pair?"route-diffpair":"route");routeFromNet=pair?[pair.positive,pair.negative]:[net];
      setHighlight(net);armRouter();canvas.focus();info("Choose a pad or track of "+routeFromNet.join(" or ")+".");
    },
    addRenderer(f){navRenderers.add(f);return ()=>navRenderers.delete(f);},routeSessionNow:()=>routeSession,startRoute(s){const p=pointer;resetTools();pointer=p;tool="route";routeSession=s;const sl=s?.state?.layer;if(sl&&sl!==layer){layer=sl;navEmit("layer",layer);}syncTools();draw();},
    registerAction(id,f){navActions.set(id,f);},
    // integ-ui: the Properties panel's row helpers, so module sections look like the editor's.
    ui:{section:(p,t)=>section(p,t),row:(p,l,v)=>row(p,l,v),field:(...a)=>field(...a),disclosure:(...a)=>disclosure(...a),button:inspectorButton,
      // What a part of the Properties form says while it builds, so that the form can serve the next object (showForm).
      rebinds:binder=>{formBuilding?.binders.push(binder);}},
    // Autosave and recovery (autosave.js), recent projects (palette.js), board modules that load after first paint (lazy.js).
    // History panel (history-panel.js): the undo states, and jumps of n steps or to an alternate branch's state.
    undoSteps:()=>({history,future}),historyGo:(n,tree)=>undo(n>0,n,tree),
    fileSession:()=>fileSession,importSession,importSessionChanged,
    restoreImportSession:input=>fileUI().then(ui=>ui.restoreImported(input,navHost)),
    showImportReport(result,ids,names,options){const s=fileSession;return WaffleLazy.need("WaffleImportReports").then(r=>s===fileSession&&r.show(r.remember(s,result,ids,names,options)));},
    isDirty:()=>dirty,markUnsaved(){dirtyState(true);},openFiles:importFiles,openFilePicker,saveProject:save,
    moduleLoaded(name){const lazy=!!name;refreshDefs(!lazy);backgroundInspect=lazy;try{refresh(lazy,!lazy||name==="WaffleMultichannel");}finally{backgroundInspect=false;}},
    async openProject(p,o={}){
      if(workspaceProjects.length===1&&starter&&!o.forceNewSlot)return navHost.replaceProject(p,{force:true,...o});
      const t=o.leave||leave({reason:"activate",settled:true});
      try{
        if(!o.leave&&!await t.ask()||o.current&&!o.current())return false;
        const L=globalThis.WaffleLazy,readers=L?.boardRenderers(p)||[];
        if(p.rules!=null&&!globalThis.WaffleDesignQueryRecord)readers.push("WaffleDesignQueryRecord");
        await Promise.all([readers.length&&L?.need(readers),prepareWorkbench(p,{starterView:!!o.starter})]);
        if(!t.current()||o.current&&!o.current()||!await t.ready()||o.current&&!o.current())return false;
        attachNewProject(p,o);t.commit();return true;
      }finally{t.cancel();}
    },
    closeProjectEntry(target){
      const entry=target!=null?findProjectEntry(target):activeEntry;
      if(!entry||workspaceProjects.length<2)return false;
      return entry===activeEntry?detachActiveEntry():closeOtherEntry(entry);
    },
    projectEntryInfo(target){
      const entry=target!=null?findProjectEntry(target):activeEntry;
      if(!entry)return null;
      syncActiveEntry();
      return {id:entry.id,project:entry.project,name:entry.project.name||"Untitled",dirty:entryDirty(entry),active:entry===activeEntry,
        starter:!!entry.starter,imported:!!entry.fileSession?.imported,importedId:entry.fileSession?.imported?.id||null,
        needsForeignReview:!!(entry.fileSession?.imported&&(!entry.fileSession.imported.exported&&entry.fileSession.imported.state!=="export-preferred"||entryDirty(entry))),
        fileSession:entry.fileSession,folderProject:entry.fileSession?.folder||null};
    },
    hasAnyDirty,syncHostDirty,hasNativeFolder,hasOtherNativeBindings,flushParkedProjects,
    openImportIds:()=>workspaceProjects.map(e=>e.fileSession?.imported?.id).filter(Boolean),
    openImportEntries:()=>workspaceProjects.filter(e=>e.fileSession?.imported).map(e=>({id:e.id,pending:e.fileSession.imported,dirty:entryDirty(e)})),
    firstReviewImportId:()=>{
      for(const e of workspaceProjects){
        const p=e.fileSession?.imported;
        if(p&&(!p.exported&&p.state!=="export-preferred"||entryDirty(e)))return p.id;
      }
      return null;
    },
    importRevision(importId){
      if(!importId)return undefined;
      const e=workspaceProjects.find(x=>x.fileSession?.imported?.id===importId);
      return e?(e===activeEntry?revision:e.revision):undefined;
    },
    autosaveSlots:()=>workspaceProjects.map(e=>e===activeEntry?globalThis.WaffleAutosave?.slot?.():e.autosaveState?.slot).filter(Boolean),
    parkedAutosaveSlots:()=>workspaceProjects.filter(e=>e!==activeEntry).map(e=>e.autosaveState?.slot).filter(Boolean),
    projectIdForAutosaveSlot:s=>s?(workspaceProjects.find(e=>(e===activeEntry?globalThis.WaffleAutosave?.slot?.():e.autosaveState?.slot)===s)?.id||null):null,
    markAutosavePending(targetProject){
      const entry=workspaceProjects.find(e=>e!==activeEntry&&e.project===targetProject);
      if(entry?.autosaveState)entry.autosaveState.hadPending=true;
    },
    // o.leave: a transaction the caller began and asked (Close Project); otherwise this replace asks its own.
    // o.force: the caller settled the project's own changes; tabs, notes and notebook editors still ask.
    // A forced or mirror replace asks nobody about the project, so an edit made while the destination loads stops it.
    async replaceProject(p,o={}){
      if(o.add)return navHost.openProject(p,o);
      const mirror=!!(o.workspaceMirror&&p.id&&project?.id===p.id);
      const t=o.leave||leave({reason:mirror?"mirror":"switch",settled:!!o.force});
      const old=project, stamp=authoredRevision, unasked=t.settled||t.sameProject;
      try{
        if(!o.leave&&!await t.ask()||o.current&&!o.current())return false;
        const L=globalThis.WaffleLazy, readers=L?.boardRenderers(p) || [];
        // The first schematic refresh can resolve the project's net scope synchronously.
        if(p.rules!=null&&!globalThis.WaffleDesignQueryRecord)readers.push("WaffleDesignQueryRecord");
        await Promise.all([readers.length && L?.need(readers),prepareWorkbench(p,{starterView:!!o.starter})]);
        if(!t.current() || o.current&&!o.current() || !await t.ready() || o.current&&!o.current())return false;
        if(project!==old || unasked&&authoredRevision!==stamp)return false;
        // (The promise settles with the views showing the new project.)
        switchProject(p,o,mirror);t.commit();flushChrome();return true;
      }finally{t.cancel();}
    },
    // Draw tools (pcb-draw.js): tool state, snapping, active layer, cursor and amend for repours.
    setTool,snapAt,netAt,
    // search: place a library part from the palette's search box (palette.js).
    placeDef:(def,kind)=>placeDefinition(def,kind),
    // Paste Special / rubber stamp (paste-special.js): the clipboard and a ready paste plan on the cursor.
    clipboard:()=>clipboard,placePlan,activeLayer:()=>layer,copperLayers:()=>currentLayers(),pointer:()=>pointer,amend,inspect
  };
  globalThis.WaffleNavHost=navHost;
  globalThis.__waffleCopyNativeDocuments=rows=>fileUI().then(ui=>importFiles(ui.nativeFiles(rows),{into:true})).catch(error=>{info(error.message);return false;});
  globalThis.__waffleFocusNativeMember=path=>WaffleLazy.need("WaffleNativeMemberUI").then(ui=>ui.focusMember(path,navHost)).catch(error=>{info(error.message);return false;});
  // git-status: a project opened from disk: merge conflicts and "what changed since I last opened" (git-picker.js, lazy).
  let gitOpen = 0;
  function detectGitProject(event){
    const host=globalThis.WaffleHost,grant=host?.folderGitGrant,request=++gitOpen;
    if(event.detail?.fromSave||!grant||!host.gitQuery){globalThis.WaffleGit?.reset();return;}
    const active=()=>request===gitOpen&&host===globalThis.WaffleHost&&grant===host.folderGitGrant;
    globalThis.WaffleIdle?.afterFrame(()=>WaffleIdle.idle(async()=>{
      if(!active()||!folder())return;
      try{const picker=await WaffleLazy.need("WaffleGitPicker");if(active())await picker.onProjectOpened(navHost);}
      catch{/* Git remains optional for an opened folder. */}
    }));
  }
  addEventListener("atrium-host-project",detectGitProject);
  addEventListener("atrium-git-binding",detectGitProject);
  // Layer Controls lost Ctrl+D to Duplicate (Altium): View › Layer Controls keeps it reachable.
  globalThis.WaffleNavCommon?.menuItem("view","layer-controls","Layer Controls",{after:"view-config",scope:"pcb"});
  globalThis.WaffleNavCommon?.hostReady(navHost);
  // The empty Home canvas can take its first fit from layout, before its first painted frame.
  if(starter&&!globalThis.__waffleOpeningProject&&globalThis.WafflePref?.get("general.startPage","auto")!=="never")homeFit=doc();
  refreshDefs();refresh();if(!homeFit)fit();bindCanvas(canvas);paneObserver.observe(canvas);restoreSplit();
  if(!homeFit&&!globalThis.__waffleOpeningProject)prepareWorkbench().then(()=>{inspectInBackground();syncTools();},e=>info(e.message));
  extensionHost=({
    project:()=>project,documentId:()=>current,defs:()=>defs,revision:()=>revision,selection:()=>[...selectedIds],
    documentRefs:()=>folder()?.documents()||project.documents,folderProject:folder,
    select:ids=>{const have=new Set(doc().items.map(i=>i.id));assignSelection(ids.filter(id=>have.has(id)));inspect();syncTools();draw();},
    edit,amend,editInProgress:()=>!!drag,info,units:unit,activate:id=>selectDocument(id),
    locate:locateDocumentItem,
    runAction:a=>executeKey(a),exportFile:WaffleIO.exportFile,pickFile:WaffleIO.pickFile
  });attachExtensions();
  // Installed extensions can declare startup activation or a command available on Home.
  // Built-in editor commands attach when the workbench is entered.
  let installedExtensions=false;
  try{installedExtensions=JSON.parse(localStorage.getItem("atrium.extensions.v1")||"[]").some(row=>row?.enabled!==false);}catch{}
  if(extensionHost&&installedExtensions)WaffleLazy.need("WaffleExtensions").then(attachExtensions,e=>info(e.message));
  globalThis.WaffleWorkbench?.onOpen?.(()=>syncChecks());
})();
