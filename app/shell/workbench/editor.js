"use strict";
(() => {
  const A=Waffle, $=id=>document.getElementById(id);
  // The active pane's canvas and view. Split view swaps these when another pane is activated.
  let canvas=$("canvas"), view=WaffleCanvas.create(canvas);
  if(matchMedia("(max-width:620px)").matches)document.body.classList.add("hide-left","hide-right");
  const uid=A.id;
  const {el} = WaffleNavCommon;
  let said="",refusedFor="";
  function info(text) {text=refusedFor||WaffleKeymap.phrase(text);said=text;const node=$("status");if(node&&node.textContent!==text)node.textContent=text;return text;}
  // Why an edit was refused. It stands until the command that made the edit has finished, or the next key or press:
  // most commands report what they did without asking whether it was accepted.
  function refuse(text){refusedFor=WaffleKeymap.phrase(text);info(text);setTimeout(()=>{refusedFor="";});return false;}
  // i18n: the status text may be shown translated (i18n-dom.js); compare with both.
  const loadingStatus=()=>{const t=$("status")?.textContent;return t==="Loading…"||t===globalThis.WaffleI18n?.text?.("Loading…","status");};
  let project, current, defs, selected=null,tool="select",pending=null,ghostAngle=0,drag=null,pan=null,chain=[],routeNet="",routeWidth=globalThis.WafflePref?.get("pcb.trackWidth",.25)||.25,layer="Top",grid=true,highlight="",hidden=new Set(),refScale=1,showUnrouted=globalThis.WafflePref?.get("pcb.showRatsnest",true)!==false,focusedPart=null,swapFootprint=null;
  let revision=0,authoredRevision=0,pointer=null,dirty=false,dirtySaid=false,history=[],future=[],frame=0,openBusy=false,libraryTarget=null;
  let schematicNetHighlight=null;
  const emptyHighlightMembers={ids:new Set(),pins:[]};
  let dialog=null; // the open Component library (WaffleCatalogue.open builds it)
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
  const SHOWN=Object.freeze({shown:true});// a "change" that edits nothing (announceChange)
  function navEmit(t,detail){if(t==="replace"){rotateProjectScope(detail);if(!detail?.sameProject&&framed.has("change"))framed.set("change",SHOWN);}if(t==="replace"||t==="document")cancelInput();else if(t==="panes")canvasInput?.prune();for(const f of navListeners.get(t)||[])try{f(detail);}catch(e){globalThis.console?.error?.(e);}
    if(frameListeners.get(t)?.size)frameEmit(t,detail);}
  // Events of one type between two frames reach a frame listener once: with their detail when they all carry the
  // same one (the same object, or objects with the same source), else with none. An edit and a project shown
  // (SHOWN) in one frame reach it as the edit. An edit of the project left for another (navEmit "replace") is not
  // this one's: what the frame owes for it reaches its listeners as SHOWN.
  let changeCause=(f,...a)=>f(...a); // in the trace the listeners of "change" work for the edit, not for a later command
  function frameEmit(t,detail){
    if(t==="change"&&(detail!==SHOWN||!framed.has(t)))changeCause=carry(call);
    if(!framed.has(t))framed.set(t,detail);
    else{const was=framed.get(t);if(was!==detail)framed.set(t,was===SHOWN?detail:detail===SHOWN?was:was&&detail&&typeof was==="object"&&typeof detail==="object"&&was.source===detail.source?detail:undefined);}
    viewsLater();
  }
  function navRender(d,info){let o=null;for(const f of navRenderers){let r=null;try{r=f(d,info);}catch(e){globalThis.console?.error?.(e);}if(!r)continue;o??={};for(const k in r){if(k==="overlay")(o.overlay??=[]).push(r.overlay);else if(k==="hide"&&r.hide)o.hide=o.hide?new Set([...o.hide,...r.hide]):r.hide;else o[k]=r[k];}}return o;}
  function assignSelection(ids,primary=null,keepHighlight=false){
    const netChosen=keepHighlight&&highlightSelectionVersion===selectionVersion;
    selectedIds=new Set(ids);selectionVersion++;selectedFrom=inputPanel;if(netChosen)highlightSelectionVersion=selectionVersion;fieldSel=null;
    selected=selectedIds.has(primary)?primary:selectedIds.values().next().value??null;
    if(activeMeanderId&&pcb()&&!globalThis.WaffleLength?.meandersOfSelection?.(doc(),selectedIds).includes(activeMeanderId))activeMeanderId=null;
    globalThis.WaffleExtensions?.notify("selectionChanged");navEmit("selection");
  }
  // The docked panel that has the current key or press, the one that selected something with it, and the one that had
  // done so when the current key came: Delete and Cut in that panel act on what it selected. Copy does not end that.
  let inputPanel=null,selectedFrom=null,keyFrom=null;
  const nextInput=e=>{if(/^(?:Shift|Control|Alt|Meta)$/.test(e.key)||(e.ctrlKey||e.metaKey)&&/^c$/i.test(e.key))return;keyFrom=selectedFrom;selectedFrom=null;inputPanel=WaffleEditorKeys.panelOf(e.target);};
  function single(id){assignSelection(id?[id]:[],id);}
  let documentViews=new Map();
  let homeFit=null,openFit=null;
  // An open asked for at launch holds back the Home start-up below until a project opens or an open ends with
  // Home still showing (finishedOpening). A detached window's launch ends with its arrival instead (bridge.js).
  let launchHeld=globalThis.__waffleOpeningProject===true&&!globalThis.__waffleWorkspaceLaunch;
  const docById=id=>folder()?.loadedDocument(id)||project.documents.find(d=>d.id===id);
  const shortcutBinding=(action,kind=doc()?.kind)=>globalThis.WaffleKeymap?.hintKey(action,kind);
  const {chromeAttribute, chromeFlag, linkedIds} = WafflePaneHost;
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
      // A control that joins after the last sync, with a lazy module's menu rows, takes its state in the next frame.
      controlWatch=new MutationObserver(records=>{controlSeen(records);if(controlsStale){chromeTools=true;viewsLater();}});
      controlWatch.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:["data-action"]});
    }
    if(controlWatch)controlSeen(controlWatch.takeRecords());else controlsStale=true;
    if(controlsStale){controlLists.clear();controlsStale=false;}
    let list=controlLists.get(selector);
    if(!list)controlLists.set(selector,list=[...document.querySelectorAll(selector)]);
    return list;
  }
  const otherSig=p=>[revision,p.docId,highlight,showUnrouted,grid,selectionVersion,p.version,navVersion].join("|");
  // Split view & pane lifecycle (app/shell/workbench/pane-host.js).
  const primaryPane={canvas,stage:$("canvas-stage"),view,docId:null,state:null,version:0,sig:""};
  const paneHost=WafflePaneHost.create(primaryPane,{
    canDeferCameraRepaint:p=>activeDirty&&frame&&viewportVisible&&!homeFit&&!p.covered&&!in3D(p),
    markActiveDirty:()=>{activeDirty=true;prepareDraw();},
    setActiveDirty:()=>{activeDirty=true;},
    isActiveDirty:()=>activeDirty,
    schedule,
    navEmit,
    onPaneCovered:p=>{
      pendingInput=pendingInput.filter(q=>q.p!==p);
      for(const [id,owner] of coldContacts)if(owner===p)coldContacts.delete(id);
      canvasInput?.prune();
      if(hold?.canvas===p.canvas)hold.stop();   // (it hears no release now: inputEvent)
    },
    onPaneResized:(p,rect)=>{
      if(homeFit&&p===panes[0]&&rect.width&&rect.height){
        const target=homeFit;homeFit=null;
        if(p===paneHost.activePane()&&doc()===target&&starter)fit(rect);
      }
    },
    afterPaneResize:()=>{
      if(viewportVisible&&!homeFit){if(frame){cancelAnimationFrame(frame);frame=0;}paintFrame();}else schedule();
    },
    otherSig,
    docById,doc:()=>doc(),defs:()=>defs,project:()=>project,folder:()=>folder(),currentId:()=>current,
    selectedIds:()=>selectedIds,isPcb:()=>pcb(),documentViews:()=>documentViews,
    isSavePending:()=>folderPending||folderSaving,
    view:()=>view,canvas:()=>canvas,
    otherRenderOptions:(d,p,st,ids,same)=>{
      const schematicHighlightIds=schematicHighlight(d)?.ids;
      const netByWire=d.kind!=="pcb"&&highlight&&!schematicHighlightIds?nets(d).byWire:undefined;
      return {hidden:st.hidden,layer:st.layer,layerMode:st.layerMode,grid,selected:same?selected:ids.values().next().value??null,selectedIds:ids,highlight,showUnrouted,
        transientGeometry:same&&!!drag?.before,routing:false,width:routeWidth,netByWire,schematicHighlightIds,...navRender(d,{active:false,same}),editorPane:true};
    },
    beforePaneSwitch:()=>settle(),
    rememberDocumentView,
    getLivePaneState:()=>({refScale,hidden:new Set(hidden),layer,layerMode}),
    resetTools,
    adoptActivePane:p=>{activePane=p;view=p.view;canvas=p.canvas;current=p.docId;({refScale,hidden,layer,layerMode}=p.state);layerCache=null;},
    adoptPrimaryAfterSplitClose:(first,cam)=>{activePane=first;view=first.view;canvas=first.canvas;view.restoreCamera(cam);},
    assignSelection,refresh,selectDocument,bindCanvas,fit,info,shortcutBinding
  });
  const {panes,paneObserver,otherPane,paneRepaint,paneCoverage,paneResized,invalidateViews,renderOther,activatePane,openSplit,closeSplit,validatePanes,restoreSplit,syncSplitTitles,syncSplit,showInOther,installTabDrop}=paneHost;
  let activePane=paneHost.activePane();
  view.onRepaint?.(cameraMoving=>paneRepaint(panes[0],cameraMoving));
  let starter=true;
  if(!project)project=A.project(globalThis.WaffleProjectSession.untitledName(),WaffleParts.catalogue);
  current=starter?project.documents[0].id:A.preferredDocument(project,"pcb")?.id||project.documents[0].id;
  // Multi-project workspace (app/shell/workbench/workspace.js + project-session.js).
  const PS=globalThis.WaffleProjectSession;
  let activeEntry=null, restoringSession=false;
  function makeProjectEntry(p,docId,o={}){return PS.create(p,docId,o);}
  function ensureUndo(entry){
    const store=(UNDO||=globalThis.WaffleUndoStore);
    if(!store||!entry)return null;
    if(!entry.undo||entry.undo.isDisposed?.()){
      const cur=store.currentInstance?.();
      entry.undo=cur&&!cur.isDisposed?.()&&!workspace.list.some(e=>e.undo===cur)?cur:store.create();
    }
    return entry.undo;
  }
  function ensureAutosave(entry){
    const A=globalThis.WaffleAutosave;
    if(!A||!entry)return null;
    return entry.autosave||=A.createSessionState();
  }
  activeEntry=makeProjectEntry(project,current,{starter,documentViews});
  if(globalThis.WaffleAutosave)globalThis.WaffleAutosave.useSession(ensureAutosave(activeEntry));
  const workspace=WaffleWorkspace.create(activeEntry);
  const workspaceProjects=workspace.list;
  function syncActiveEntry(){
    if(!activeEntry||restoringSession)return;
    activeEntry.project=project;activeEntry.current=current;activeEntry.starter=starter;
    activeEntry.dirty=dirty;activeEntry.revision=revision;activeEntry.authoredRevision=authoredRevision;
    activeEntry.fileSession=fileSession;activeEntry.documentViews=documentViews;
    activeEntry.hidden=hidden;activeEntry.layer=layer;activeEntry.layerMode=layerMode;
    activeEntry.refScale=refScale;activeEntry.selected=selected;activeEntry.selectedIds=new Set(selectedIds);
    activeEntry.history=history;activeEntry.future=future;
  }
  const {rotateScope:rotateProjectScope,onProjectScope,hasNativeFolder,hasOtherNativeFolder,hasOtherNativeBindings,find:findProjectEntry}=workspace;
  const entryDirty=e=>workspace.entryDirty(e,isDirty());
  const hasAnyDirty=()=>workspace.hasAnyDirty(isDirty());
  function syncHostDirty(){
    if(!globalThis.WaffleHost?.setDirty)return;
    const editors=!!globalThis.WaffleLeaveProject.unsaved(navHost,{reason:"close",settled:true});
    const titleName=starter&&workspaceProjects.length===1?null:project.name;
    globalThis.WaffleHost.setDirty(hasAnyDirty()||editors,titleName,editors);
  }
  function notifyGitBindingChanged(fromSave=false){
    if(typeof CustomEvent==="function")globalThis.dispatchEvent?.(new CustomEvent("atrium-git-binding",{detail:{fromSave}}));
  }
  function explorerProjects(){
    syncActiveEntry();
    return workspace.explorerProjects(f=>FUI()?.explorerDocuments?.(f),dirty);
  }
  function enterNewProjectEntry(nextEntry,{verifiedProject=null}={}){
    parkActiveProject();
    workspace.pushSession(nextEntry);activeEntry=nextEntry;
    fileSession=nextEntry.fileSession;documentViews=nextEntry.documentViews;
    history=nextEntry.history;future=nextEntry.future;
    hidden=nextEntry.hidden;layer=nextEntry.layer;layerMode=nextEntry.layerMode;refScale=nextEntry.refScale;
    revision=nextEntry.revision;authoredRevision=nextEntry.authoredRevision;
    routeCorridor=null;
    globalThis.WaffleAutosave?.useSession?.(ensureAutosave(nextEntry));
    resetHistory(verifiedProject);
  }
  function evictProjectViews(p){
    const docs=p?.documents;
    if(!docs?.length)return;
    for(const pane of panes){
      if(!pane.view)continue;
      for(const d of docs)pane.view.invalidate?.(d);
      globalThis.WaffleCanvasFast?.evictDocuments?.(pane.view.internals(),docs);
      globalThis.WaffleCanvasGPU?.evictDocuments?.(pane.view.internals(),docs);
    }
  }
  function parkActiveProject(){
    settle();scheduleAutosave();
    rememberDocumentView();
    activeEntry.split=paneHost.captureSplitState();
    closeSplit(true,false);
    syncActiveEntry();
    folder()?.setParked?.(true);
    globalThis.WaffleForeignDrafts?.park?.(navHost);
    activeEntry.defs=defs;activeEntry.defsKey=defsKey;activeEntry.defsOuter=defsOuter;
    const u=ensureUndo(activeEntry);
    restoringSession=true;
    try{u?.pause?.(project);}finally{restoringSession=false;}
    if(activeEntry.defsOuter===undefined&&u)activeEntry.defsOuter=u.outer?.();
    globalThis.WaffleAutosave?.pauseSession?.(ensureAutosave(activeEntry));
    setFolderPending(false);setFolderSaving(false);
    lockRevert=null;scopeCheckpoint=false;
  }
  function releaseProjectEntry(entry){
    if(!entry)return;
    evictProjectViews(entry.project);
    workspace.disposeSession(entry);
  }
  function restoreProjectEntry(entry){
    const prevProject=project,prevCurrent=current;
    globalThis.WafflePCBLayerBar?.release($("layer-tabs"));
    restoringSession=true;
    try{
    workspace.setActive(entry);activeEntry=entry;
    const savedSplit=entry.split;
    const savedSelected=entry.selected,savedSelectedIds=[...(entry.selectedIds||[])];
    const restoreSplitValid=!!(savedSplit&&entry.project.documents.some(d=>d.id===savedSplit.primary)&&entry.project.documents.some(d=>d.id===savedSplit.secondary));
    project=entry.project;current=restoreSplitValid?savedSplit.primary:entry.current;dropForms();starter=entry.starter;
    revision=entry.revision;authoredRevision=entry.authoredRevision;
    fileSession=entry.fileSession;documentViews=entry.documentViews;
    history=entry.history;future=entry.future;lockRevert=null;scopeCheckpoint=false;routeCorridor=null;
    const primarySaved=restoreSplitValid?savedSplit.primaryState||null:null;
    hidden=primarySaved?new Set(primarySaved.hidden):entry.hidden;
    layer=primarySaved?primarySaved.layer:entry.layer;
    layerMode=primarySaved?primarySaved.layerMode:entry.layerMode;
    refScale=primarySaved?primarySaved.refScale:entry.refScale;
    const restoredDirty=folder()?folder().dirty:entry.dirty;
    dirty=dirtySaid=restoredDirty;activeEntry.dirty=restoredDirty;
    const u=ensureUndo(entry);if(u)UNDO.use(u,folder()&&!restoredDirty?project:null);
    if(entry.defs){defs=entry.defs;defsKey=entry.defsKey;defsOuter=entry.defsOuter;defsTold=undefined;refreshDefs(false,false,false);}
    else refreshDefs(true);
    folder()?.setParked?.(false);
    globalThis.WaffleAutosave?.useSession?.(ensureAutosave(entry));
    if(fileSession.imported){
      const s=fileSession.imported, H=globalThis.WaffleHost;
      if(s.sourceFile&&H?.isImportBound?.(s.sourceFile)){/* native source session still bound */}
      else if(H?.bindRestoredImportSave){
        if(s.sourceFile){s.restored=true;s.sourceFile=null;}
        H.bindRestoredImportSave({id:s.id,sourceKey:s.sourceKey,format:s.translator});
      }
    }
    const replaced=prevProject===project?{sameProject:true}:{switched:true};
    navEmit("replace",replaced);
    globalThis.WaffleMessages?.clear?.(null,{replacement:true});
    highlight="";schematicNetHighlight=null;layerCache=null;resetTools(current===prevCurrent?replaced:undefined);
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
    if(!restoreSplitValid)entry.split=null;
    refresh();
    if(!hadView)fit();
    if(restoreSplitValid){
      openSplit(savedSplit.orientation,savedSplit.secondary,{focus:false,ratio:savedSplit.ratio,refit:false,quiet:true,savedView:savedSplit.secondaryView,savedState:savedSplit.secondaryState});
      entry.split=null;
      if(savedSplit.activePaneIndex===1&&panes[1]){activatePane(panes[1]);restoreSelection();selectComponent();inspect();syncTools();draw();}
    }
    }finally{restoringSession=false;syncActiveEntry();}
    importSessionChanged();
    notifyGitBindingChanged(false);
    announceChange(SHOWN);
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
      if(!t.current()||!workspace.has(entry)||!await t.ready()||!t.current()||!workspace.has(entry))return false;
      if(entry===activeEntry){t.commit();await finishDoc();return true;}
      parkActiveProject();
      restoreProjectEntry(entry);
      t.commit();
      await finishDoc();
      return true;
    }finally{t.cancel();}
  }
  function cycleProject(step){
    const next=workspace.cycleTarget(step);
    if(!next){info("Only one project is open.");return Promise.resolve(false);}
    return activateProject(next.id);
  }
  function closeOtherEntry(entry,o={}){
    if(!entry||entry===activeEntry||workspace.count()<2||!workspace.has(entry))return false;
    const closedImport=entry.fileSession?.imported||null;
    const hadNative=entry.hasNativeBinding();
    const closing=entry.fileSession?.close?.();
    workspace.removeSession(entry);
    releaseProjectEntry(entry);
    if(closedImport)globalThis.WaffleForeignDrafts?.release?.(closedImport);
    const settled=workspace.trackNativeClose(hadNative,closing);
    syncHostDirty();
    renderExplorer();
    return o.closingPromise?settled:true;
  }
  function detachActiveEntry(o={}){
    if(workspace.count()<2)return false;
    const old=activeEntry,next=workspace.adjacentFor(old);
    if(!next)return false;
    settle();
    closeSplit(true,false);
    const hadNative=old.hasNativeBinding();
    const closing=fileSession.close?.();setFolderPending(false);setFolderSaving(false);
    resetHistory();
    workspace.removeSession(old);
    releaseProjectEntry(old);
    workspace.trackNativeClose(hadNative,closing);
    restoreProjectEntry(next);
    return true;
  }
  let lengthSession=null,lengthPointer=null,lengthDialog=null,lengthPrefs={style:"accordion"};
  // PCB interactive router (WaffleRouter / WaffleDiffPair). Schematic wires keep the chain code.
  let fencePreview=null;   // WaffleViaFence preview overlay while the Via Fencing panel is open
  let routeFromNet=null,routeSession=null,routeRead=0,routePreview=null,routePointer=null,routeArm=null,routeCornerOverride=null,routeModeOverride=null,routePrefs={},routeWidthSet=false,clickCtrl=false;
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
  function textAt(p,q=activePane){
    const d=paneDoc(q),opts=paneOpts(q);
    if(d.kind!=="schematic"&&d.kind!=="pcb")return null;
    if(!SF())globalThis.WaffleLazy?.need?.("WaffleSchFields").catch(()=>{});
    return tool==="select"?SF()?.pick(q.view,d,defs,p,{...opts,selectable:i=>selectable(i,opts,q)}):null;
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
    // Every window of a project has its units: the main window sets them, and this one shows them.
    if(mirrorWorkspace()){forwardMirror("units",{units:next}).then(set=>{if(set)sayUnits();});return;}
    if(next==="mil")project.units="mil";else delete project.units;
    // (Every readout changes its unit: they are brought up to date with the status line that names the new one.)
    change({touched:{fields:["units"]}});flushChrome();if(pointer)writeCoords(pointer);
    sayUnits();
  }
  const sayUnits=()=>info("Units "+(unit()==="mil"?"mils":"millimetres")+" · "+gridText());
  const gridText=()=>"Snap grid "+len(doc().grid);
  const overview=()=>pcb()?"Board layout":"Schematic";
  const propLabel={frame:"Frame",...(globalThis.WaffleSchObjects?.LABELS||{}),part:"Component",wire:"Wire",track:"Track",via:"Via",pad:"Pad",label:"Text",netlabel:"Net label",junction:"Junction",graphic:"Graphic"};
  const lineOpts=()=>({hidden,hide:pcb()?null:globalThis.WaffleSchChannels?.hiddenItems?.(doc()),layer,layerMode,grid,selected,selectedIds,highlight,showUnrouted,transientGeometry:!!drag?.before,routing:routing()||tool==="via",width:routeWidth,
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
    if(force===true||!defs||!defsKey||(defsOuter!==undefined&&defsOuter!==outer)||key.length!==defsKey.length||key.some((value,i)=>value!==defsKey[i]))
      defs=new Map(project.library.map(d=>[d.id,d]));
    defsKey=key;defsOuter=outer;
  }
  function refreshDefs(force,libraryPossible=true,notifyCanvas=true){
    const store=globalThis.WaffleUndoStore;
    if(store&&store!==observedLibraryStore){
      observedLibraryStore=store;
      store.onLibraryChange?.(()=>{refreshDefs(true);if(viewportVisible&&!restoringSession)redraw(true);});
    }
    layerCache=null;
    const prevDefs=defs;
    syncDefinitionIndex(store,force);
    if(notifyCanvas||defs!==prevDefs)globalThis.WaffleCanvas?.edited?.(libraryPossible);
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
      hasNativeFolder,hasOtherNativeFolder,
      nativeFolderProjectId:()=>workspaceProjects.find(e=>e.isNativeFolder())?.id||null,
      async closeOtherNativeFolderForSave(){
        const other=workspaceProjects.find(e=>e!==activeEntry&&e.isNativeFolder());
        if(!other)return true;
        // A first save must not evict a native project whose editor tabs may still be kept.
        if(other===globalThis.WaffleDocViews?.parkedOwner)return false;
        const owner=PS.capture(navHost),target=PS.hold(navHost,other.id);
        if(!entryDirty(other)){
          await Promise.resolve(closeOtherEntry(other,{closingPromise:true})).catch(()=>{});
          await workspace.awaitNativeClose();
          return owner()&&!hasOtherNativeFolder();
        }
        const menu=await WaffleLazy.need("WaffleContextMenu");
        if(!owner()||target()!==other)return false;
        const closed=await menu.closeProject(navHost,other.id);
        await workspace.awaitNativeClose();
        return !!closed&&owner()&&!hasOtherNativeFolder();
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
      // What is read from disk into the project shown (run), and all of it that comes together, as an outside change.
      outside(run){
        const {resume}=clearForEdit(undefined,{derived:true,disk:true});
        try{return run();}finally{if(resume){refreshDefs();refresh();resume();}}
      },
      // Disk edits invalidate the same pending commands and release checks as local edits.
      updated(detail){if(detail?.purpose==="disk")advanceRevision();followLive();refreshDefs();refresh();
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
          showProject(session.project,session.activeId,{clean:true});importSessionChanged();
          FUI().restoreView?.(session,documentViews);if(restoreDocumentView(false))draw();
          notifyGitBindingChanged(false);
          return;
        }
        closeSplit(true,false);leaveFolder();setFileSession({folder:session,close,nativeHost});resetHistory(session.dirty?null:session.project);
        showProject(session.project,session.activeId,{clean:true,same:fromSave});importSessionChanged();
        FUI().restoreView?.(session,documentViews);if(restoreDocumentView(false))draw();
        notifyGitBindingChanged(fromSave);}
    };
  }
  function updateFolderProjectionHold(){
    for(const pane of panes)pane.view?.saveWritePending?.(folderPending||folderSaving);
  }
  // The host retires the old grant before its adoption promise resolves.
  // Keep the final leave decision valid until the editor installs that grant.
  let folderAdoption=null;
  function beginFolderAdoption(leave){
    const field=document.activeElement;
    if(folderAdoption||folderPending||folderSaving||folder()?.pendingSync||navHost.editInProgress()||liveTool()||
       field?.waffleNumericWaiting||globalThis.WaffleNumericFields?.draft?.(field))return null;
    folderAdoption=leave;
    return ()=>{if(folderAdoption===leave)folderAdoption=null;};
  }
  // Until then no command or edit is taken, and the status bar says why.
  const adopting=()=>!!folderAdoption&&!refuse(globalThis.WaffleI18n.text("Opening…","start"));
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
  // A folder project's unsaved state is what its session read from the journal, and an edit leaves its record to
  // whoever reads the journal next (recordLater): asking whether the project is unsaved reads it.
  function isDirty(){if(folder())UNDO?.settleLater?.();return dirty;}
  // A call that leaves the state as it was (each edit of an unsaved project) leaves the title and the marker to
  // the frame, where they follow what else changed (the project's name, the other projects).
  function dirtyState(v,forceShow=false){dirty=v;if(activeEntry)activeEntry.dirty=v;
    if(dirtySaid===v&&!forceShow){dirtyAsked=true;viewsLater();return;}
    showDirty(forceShow);}
  // Tells the "dirty" listeners of a state they have not heard (dirtySaid), also when the edit that set it failed.
  function showDirty(forceShow=false){dirtyAsked=false;const changed=dirtySaid!==dirty;
    if(changed){dirtySaid=dirty;navEmit("dirty",dirty);/* doc-tabs: saved state */}
    const told=(dirty?"1":"0")+(hasAnyDirty()?"1":"0")+(starter?"s":"p")+workspaceProjects.length+current+"\n"+project.name,title=starter?"Waffle":(dirty?"• ":"")+project.name+" — Waffle";
    if(!forceShow&&told===dirtyTold&&document.title===title&&$("unsaved"))return;
    dirtyTold=told;
    syncHostDirty();document.title=title;
    // Status-bar marker for unsaved changes; click to save.
    let u=document.getElementById("unsaved");
    if(!u){const st=document.getElementById("status");if(st){
      const chrome=globalThis.WaffleNavCommon;
      u=chrome.elWithAttributes("button",null,"status-unsaved status-action",{id:"unsaved",type:"button","aria-label":"Save unsaved changes"});
      u.append(chrome.elWithAttributes("span",null,"ui-dot",{"data-tone":"warning","data-size":"sm","aria-hidden":"true"}),chrome.el("span","Unsaved","status-unsaved-label"));
      u.onclick=()=>save();st.before(u);
    }}
    if(u){chromeFlag(u,"hidden",!dirty);syncUnsavedTitle();}
    if(changed&&workspaceProjects.length>1)renderExplorer();}
  function syncUnsavedTitle(){
    const button=$("unsaved");
    if(button)globalThis.WaffleNavCommon?.shortcutTitle(button,"Save unsaved changes",shortcutBinding("save",folder()?.document(current)?.kind));
  }
  function persist(){return folder()?.flushDrafts() ?? globalThis.WaffleAutosave?.flush();}
  const WHOLE_PROJECT="This needs the whole project. Run it in the main window.";
  const mirrorWorkspace=()=>globalThis.WaffleProjectWindowClient?.isMirror() ? globalThis.WaffleProjectWindowClient : null;
  function forwardMirror(kind,data){return mirrorWorkspace().forward(kind,data).catch(e=>{info(e.message);return false;});}
  // Null unless someone records. carry: what fn asks for later, after a wait, still belongs to the work that runs now.
  const recorder=()=>globalThis.WaffleDiagnostics?.performance, carry=fn=>recorder()?.carry(fn)??fn;
  function change(options){
    const span=recorder()?.begin("editor","edit",options?.source??"");
    return span ? span.run(applyChange,options) : applyChange(options);
  }
  // What a frame shows was asked for by the last command or edit that asked for it.
  const call=(fn,...a)=>fn(...a), byFrame=fn=>(...a)=>frameCause(fn,...a);
  let frameCause=call;
  function askFrame(){const cause=carry(call);if(cause!==call||!frame&&!viewFrame)frameCause=cause;}
  function advanceRevision(authored=true){
    revision++;
    if(authored)authoredRevision++;
  }
  function applyChange({undoRecorded=false,source,touched,derived=false,persistDerived,shown=false,sameRevision=false}={}){
    if(lockRevert){
      const r=lockRevert;lockRevert=null;
      if(r.project===project&&r.mirror){
        const after=r.mirror.copyProject(project);
        project=UNDO?.reject(r.state) ?? revive(r.state);current=r.state.current;
        if(source!=="pours")submitEdit(r.mirror,after,r.label);
        assignSelection(r.state.ids||[],r.state.selected);revision++;refreshDefs();refresh();announceChange(SHOWN);return;
      }
      if(r.project===project){project=revive(r.state);current=r.state.current;assignSelection(r.state.ids||[r.state.selected].filter(Boolean),r.state.selected);revision++;refreshDefs();refresh();if(r.why)refuse(r.why);else revisionBlocked();announceChange(SHOWN);return;}
      checkpoint0(r.state,r.label);
    }
    const trace=globalThis.__waffleFrameTrace,started=trace?performance.now():0,wasDirty=dirty;
    advanceRevision(source!=="pours"&&!sameRevision);if(!derived)starter=false;
    // The unsaved mark and the recovery snapshot come before anything that can fail. A folder project's mark is its
    // session's, which reads it from the journal. The "dirty" event, the title and the host follow the journal too, in
    // the frame when the edit fails.
    const markDirty=!derived||wasDirty;
    if(!folder()){dirty=markDirty;if(activeEntry)activeEntry.dirty=dirty;}
    if(markDirty||persistDerived)autosaveAsked=true;
    dirtyAsked=true;viewsLater();
    // Navigator highlights describe the compiled design on the revision that was selected.
    const clearNet=!!schematicNetHighlight&&source!=="pours";
    if(clearNet){highlight="";schematicNetHighlight=null;highlightSelectionVersion=-1;}
    if(source==="pours")editPipeline?.suspend();else editPipeline?.supersede();
    if(!undoRecorded){
      const store=(UNDO||=globalThis.WaffleUndoStore);
      folderDerived=!!folder()&&!(persistDerived??source!=="pours");
      try{
        // A declared edit is recorded when the journal is next read (recordLater): by the frame (followJournal),
        // the next action, or whatever reads it first.
        if(store?.record&&store.root()===project&&(folder()||source==="numeric-field"||source==="pours"&&touched||source==null&&(touched||visibleBoard()))&&source!=="undo"){
          // (Copper can land under a drag: what the drag has moved so far is the step of its mark.)
          const held=derived?drag?.before:undefined;
          if(touched&&store.recordLater)store.recordLater(project,touched,held);else store.record(project,touched,held);
        }
        else{
          store?.touch?.(project,touched,source==="undo");
          // The editor's own change after an undo (the units it keeps) is recorded at once, as it declares it: left
          // for later, the journal could not be read until then and every reader of it would read the board.
          if(source==="undo"&&touched)store?.sync?.(project);
        }
      }finally{folderDerived=false;}
    }
    const scopeStep = scopeCheckpoint ? history.at(-1) : null; scopeCheckpoint = false;
    if (!source && apart(()=>globalThis.WaffleWorkbench?.reviewScope?.(project,revision,scopeStep))) {if(folder())UNDO?.record(project,{fields:["rules"]});else UNDO?.touch(project,{fields:["rules"]});}
    apart(refreshDefs,false,source!=="pours");followAsked=markAsked=true;
    apart(refreshEdited,!source||source==="undo");
    apart(dirtyState,folder()?folder().recordedDirty:markDirty);
    editPipeline?.resume();announceChange(shown?SHOWN:{source,touched});
    if(clearNet)navEmit("highlight");
    trace?.commit(started,performance.now());
  }
  // Every path that changes the project or shows one announces it here, once: "change" means "what you show may
  // be stale". An edit's detail is {source,touched}. SHOWN marks one that edits nothing in this window: a project
  // shown (a workspace tab, an open, a window's refresh from its owner) or put back as it was (a refused edit, a
  // branch that was not there); a module that works only after edits subscribes with onEdit and never sees it.
  function announceChange(detail){apart(followLive);globalThis.WaffleExtensions?.notify("documentChanged");navEmit("change",detail);}
  // Keep JSON snapshots until the lazy undo store can lift them into shared history.
  let UNDO=globalThis.WaffleUndoStore;const revive=(s,h)=>UNDO?UNDO.rollback(s,h):JSON.parse(s.project);
  const snapshot=()=>{followJournal();A.locks.begin();const meta={current,selected,ids:[...selectedIds],fileSession,imports:globalThis.WaffleImportReports?.capture(),projectEpoch:activeEntry.projectEpoch,draft:WaffleRevisionRecord.draftState(project)};
    if(!(UNDO||=globalThis.WaffleUndoStore))return {project:JSON.stringify(project),...meta};
    const state=UNDO.mark(project,meta);
    // Align the index to the journal before a command caches geometry.
    if(defsOuter!==UNDO.outer?.())syncDefinitionIndex(UNDO);
    return state;
  };
  function revisionBlocked(){
    if(adopting())return true;
    if(!WaffleRevisionRecord.blocked(project))return false;
    const R=globalThis.WaffleRevisions;R?.guard(project);
    refuse(R?R.message(project):WaffleRevisionRecord.message(project));
    return true;
  }
  // Why these documents take no edit, or "": their files are read-only, or someone else holds one.
  function whyClosed(targets){
    const files=folder();
    if(files&&targets.some(id=>!files.canEdit(id)))return "This Waffle document is read-only.";
    for(const id of targets){const why=globalThis.WaffleCollabLock?.guard(id);if(why)return why;}
    return "";
  }
  // revisions: a released revision is read-only. Direct edits (drags, placement) that checkpoint are
  // reverted at their change(); a project replaced meanwhile (Open) keeps its undo step.
  var lockRevert=null,scopeCheckpoint=false;
  function checkpoint(state=snapshot(),label,targets=[current],amend=false){
    const blocked=WaffleRevisionRecord.blocked(project),mirror=blocked?null:mirrorWorkspace(),why=blocked||mirror?"":whyClosed(targets);
    if(blocked||mirror||why){
      lockRevert={state,label,project,mirror,why};
      return;
    }
    if(!amend)return checkpoint0(state,label);
  }
  function checkpoint0(state,label){scopeCheckpoint=true;if(UNDO)return UNDO.checkpoint(history,future,state,label);globalThis.WaffleLazy?.need?.("WaffleUndoStore");history.push(state);let size=state.project.length;for(let i=history.length-2;i>=0;i--){size+=history[i].project.length;if(size>16000000||history.length-i>45){history.splice(0,i+1);break;}}future=[];}
  function resetHistory(verifiedProject=null){
    history=[];future=[];lockRevert=null;scopeCheckpoint=false;
    const u=ensureUndo(activeEntry);
    if(u){UNDO.use(u);u.reset(verifiedProject);}
  }
  // n<0 undoes and n>0 redoes |n| steps in one restore (History panel jumps); tree switches to an alternate branch's state.
  function undo(redo=false,n=redo?1:-1,tree=null){
    if(adopting())return false;
    const live=liveTool();
    if(live){if(redo||tree||n<-1)info("Finish or cancel the "+live.name+" first.");else if(live.back)live.back();else live.cancel();return;}
    if(mirrorWorkspace())return !starter&&forwardMirror(redo?"redo":"undo");
    if(drag)endDrag(true);
    globalThis.WaffleCanvasInput?.cancelSketch?.(canvas);
    if(globalThis.WaffleCollabLock?.guard(current))return;
    if(!tree&&globalThis.WaffleCollabLive?.undo(redo))return;
    const source=n>0?future:history,target=n>0?history:future;
    if(!tree&&!source.length)return;
    // A step that brings another project back (an Open undone or redone; a branch of the history across one) is a
    // switch to it that cannot wait for answers: while a tab, note or editor holds unsaved work a switch would ask
    // about, it does not happen. Otherwise it is announced as an Open is: a "replace" that is not sameProject, once
    // the project is restored.
    const next=tree||n&&source[source.length-Math.min(Math.abs(n),source.length)],other=!!next&&next.projectEpoch!==activeEntry.projectEpoch;
    const leavesDraft=next&&!WaffleRevisionRecord.returnsToDraft(next.draft,project);
    if((other||leavesDraft)&&globalThis.WaffleLeaveProject.unsaved(navHost,{settled:true})){info(globalThis.WaffleI18n.text("Kept the current project.","start"));return;}
    // The other pane already shows the document the step belongs to: it becomes the active one, as when its tab is chosen.
    const beside=otherPane();
    if(next&&!other&&next.current!==current&&beside?.docId===next.current)activatePane(beside);
    const branch=tree&&!other?{sameProject:true,reason:"branch"}:null;
    if(branch)navEmit("replace",branch);/* a private branch of this project */
    const units0=project.units,here=snapshot(),saved=!UNDO?(target.push(here),source.pop()):tree?UNDO.adopt(history,future,here,tree):UNDO.jump(history,future,here,n),switching=current!==saved?.current;
    if(!saved){if(tree)announceChange(SHOWN);return;}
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
    if(saved.projectEpoch!==activeEntry.projectEpoch){activeEntry.projectEpoch=saved.projectEpoch;navEmit("replace");}
    assignSelection(saved.ids||[saved.selected].filter(Boolean),saved.selected);resetTools(switching?undefined:branch);
    const needsFit=switching && !restoreDocumentView(false);
    change({source:"undo",touched:unitsKept?{fields:["units"]}:undefined});
    if(newSession){if(fileSession.imported)globalThis.WaffleEditorFiles?.bindSource(fileSession.imported);importSessionChanged();}
    if(needsFit)fit();if(switching)announceDocument();globalThis.WaffleMotion?.undone?.(doc(),UNDO?.motion);
    info(tree?"Switched to the other branch":Math.abs(n)>1&&UNDO?(n>0?"Redone ":"Undone ")+Math.abs(n)+" steps":redo?"Redone":"Undone");
  }
  function routePath(a,b){
    const mode=routeMode || (pcb()?"45":"90");
    if(mode==="free")return [a,b];
    return reverseBend ? A.pathBetween(b,a,mode==="45").reverse() : A.pathBetween(a,b,mode==="45");
  }
  // What is on the cursor until a click places it: a paste, an object picked up by Move object, or a part being placed.
  function inHand(){
    const plan=drag?.copy?.plan||paste;
    if(plan)return {source:plan,items:plan.items,defs:plan.defs,bounds:plan.bounds,about:[0,0]};
    if(movingObject)return {source:movingObject.item,items:[movingObject.item],defs};
    return {source:pending,items:[{kind:"part",id:"preview",def:pending.id,ref:focusedPart?.ref||(pending.prefix||"U")+"?",value:pending.value||"",x:0,y:0,angle:0,...(!pcb()&&!focusedPart&&globalThis.WaffleSchPlace?WaffleSchPlace.ghostPart(pending,project,doc()):{})}],defs:placingDefs()};
  }
  // The same, turned and flipped as R and L left it. (On a sheet only a part turns in the hand, by ghostAngle.)
  const posed=()=>pcb()&&pcbEdit?pcbEdit.pose():inHand();
  function ghostAt(p){
    const ghost={...posed().items[0]},from=movingObject?.anchor||[0,0];
    A.moveItem(ghost,p[0]-from[0],p[1]-from[1]);
    if(!pcb()&&ghost.kind==="part")ghost.angle=ghostAngle;
    return ghost;
  }
  // One animation frame renders every pane that needs it. draw() marks the active pane;
  // the inactive pane renders only when its own inputs change (see renderOther).
  let activeDirty=false, viewportVisible=globalThis.WafflePower?.visible?.()!==false;
  // The commands that wait for their code (waitForAction), the one that runs after its wait, and when the tool in hand
  // was asked for.
  const lazyWaiting=new Map();let commandsAsked=0,replaying=null,startedAt=0;
  const modalDialog=()=>!!document.querySelector("dialog:modal");
  // Whether a command that has waited must leave the canvas alone: since it was asked a tool was taken up, or a dialog
  // or a drag begun is still there. What it does without the canvas (an export, a report, a check) it still does.
  const late=(wait=replaying)=>!!wait&&(wait.order<startedAt||!wait.under&&modalDialog()||!wait.held&&!!drag?.before);
  // Whether the person has given the keyboard to something else since a command was asked: what it opens then comes to the
  // front without taking it. A command with steps of its own to wait for takes watchFocus() as it starts and asks the
  // answer after them, or runs what is left in afterWait(); focusMoved() is false outside a wait.
  // (The drawing gets the keyboard back from a menu or a palette that closed.)
  let keyboardAsked=null;
  const watchFocus=()=>{
    if(keyboardAsked)return keyboardAsked;
    const from=document.activeElement;
    return ()=>{
      const now=document.activeElement;
      return !!from&&!!now&&now!==from&&now!==document.body&&!(now.localName==="canvas"&&(from===document.body||!WaffleUI.available(from)));
    };
  };
  const focusMoved=()=>!!keyboardAsked?.();
  // The rest (run) of a command that has waited: what it opens then asks the answer the command took as it started.
  function afterWait(moved,run){const outer=keyboardAsked;keyboardAsked=moved;try{return run();}finally{keyboardAsked=outer;}}
  const focusCanvas=(moved=focusMoved)=>{if(!moved())canvas.focus();};
  function noteStart(){if(replaying)startedAt=replaying.order;else {startedAt=++commandsAsked;takeBack("view-3d");}}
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
  function schedule(){askFrame();if(frame||!viewportVisible)return;if(viewFrame||inViewsFrame){frame=PAINT_AFTER_VIEWS;return;}frame=requestAnimationFrame(byFrame(()=>paintFrame()));}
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
    if(!measured&&(viewportVisible||launch)&&!homeFit)apart(measurePanes);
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
    if(visible){syncLayerControl();redraw(true);editPipeline?.resume();renderComponents();if(inspectorHost.isDirty())inspect();}
    else {takeBack("view-3d");editPipeline?.suspend();if(frame){cancelAnimationFrame(frame);frame=0;}}
  });
  function updateTuning(p){
    if(!lengthSession||!p||lengthPointer&&lengthPointer[0]===p[0]&&lengthPointer[1]===p[1])return;
    const r=lengthSession.move(p);lengthPointer=p;if(r?.gauge?.text)info(r.gauge.text);
  }
  function renderActive(trace){let route=chain;
    const renderedPane=trace&&activePane;
    updateTuning(pointer);
    if(routeSession&&pointer&&pcb()&&pointer!==routePointer){
      // What a key answered stays until the pointer moves.
      const show=routePointer||said===routeLine;routePointer=pointer;
      try{routePreview=routeSession.move(snapAt(pointer));if(show)routeStatus();}catch(e){info(e.message);}}
    if(chain.length&&pointer)route=[...chain,...routePath(chain.at(-1),snapAt(pointer)).slice(1)];
    const ghost=tool==="label"&&!pcb()&&pointer&&globalThis.WaffleSchPlace?WaffleSchPlace.labelGhost(snapAt(pointer)):tool==="sch-place"&&pointer?globalThis.WaffleSchObjects?.preview(snapAt(pointer)):(movingObject||pending)&&pointer?ghostAt(snapAt(pointer)):null;
    const measureTo=measureEnd||(tool==="measure"&&measureStart&&pointer?snapAt(pointer):null);
    const measure=measureStart&&measureTo?{a:measureStart,b:measureTo,text:measureText(measureStart,measureTo)}:null;
    const d=doc(),schematicHighlightIds=schematicHighlight(d)?.ids,drawDefs=ghost&&(movingObject||pending)?posed().defs:defs,opts={...lineOpts(),measure,block:blockOverlay()||(routeCorridor&&pcb()?corridorNow():null),marquee:drag?.kind==="box"&&drag.moved?{from:drag.origin,to:pointer||drag.origin}:picking?.from&&pointer?boxOf(picking.from,pointer):null,paste:(drag?.copy?.plan||paste)&&posed(),pasteAt:drag?.copy?.at||(paste&&pointer?pastePoint(pointer):null),route,routePreview:pcb()&&globalThis.WaffleRouteFeel?WaffleRouteFeel.frame(routeSession?routePreview:dragPreview,!!routeSession,!routeSession&&useRouter()&&pointer?snapAt(pointer):null):routeSession?routePreview:dragPreview,pointer,lengthTuning:lengthSession?.overlay?.()||(drag?.kind==="meander-resize"?drag.session.overlay():null),viaFence:fencePreview,guides:drag?.kind==="move"?guideResult:null,fieldFocus:fieldFocus(),ghost,netByWire:!pcb()&&highlight&&!schematicHighlightIds?nets().byWire:undefined,schematicHighlightIds,snapAt:(chain.length||keyboardPoint)&&pointer?snapAt(pointer):null,...navRender(doc(),{active:true,ghost}),reuseBase:pointerOnly};
    const started=trace?performance.now():0;
    const reused=view.render(d,drawDefs,opts,activePane.size);pointerOnly=false;
    if(renderedPane?.size?.width&&renderedPane.size.height)trace.draw(renderedPane.canvas,started,performance.now());
    if(viewportVisible&&folder())FUI().present(folder(),current);
    const zoom=$("zoom-value");
    if(zoom){const z=zoomPercent(),label=(z>=10?Math.round(z):+z.toFixed(1))+"%";if(zoom.textContent!==label)zoom.textContent=label;}
    return reused;
  }
  // Zoom relative to real size (96 px per inch); null in 3D, whose camera has no absolute zoom.
  const REAL=96/25.4;
  function zoomPercent(){return in3D(activePane)?null:view.scale()/REAL*100;}
  function setZoomPercent(pct){const target=+pct/100*REAL,cur=view?.scale?.();if(in3D(activePane)||!(target>0&&cur>0))return;glide(()=>view.zoom(target/cur),{relative:true});draw();}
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
  // Keeps a sheet's channel copies in step after a placement or drag on it (channels.js). Returns the items it changed.
  function chSettle(){const r=pcb()?null:globalThis.WaffleSchChannels?.settle?.(project,doc(),defs);if(!r)return [];chNote(r.message);return r;}
  // Which channels an edit unlinked: shown after the edit's own message, which follows it synchronously.
  function chNote(m){if(m)queueMicrotask(()=>info(m));}
  // An operation is live while its steps are not in the document. Its owner supplies
  //   live()           whether anything is under way;
  //   back()           takes one step back, and ends the operation with the last;
  //   finish(leaving)  keeps what is laid and returns what became of it. leaving: the tool goes too, so it neither
  //                    asks nor leaves anything under way;
  //   cancel()         keeps nothing, and returns the message;
  //   again            what Escape offers next, where the tool stays;
  //   enter(p)         takes a typed point, or the pointer's by key; false when it cannot. For the module's tool, or
  //                    while it is live where the editor has no tool of that name.
  //   press(p,e)       a press at board point p with Select or its own tool and nothing in the hand, before the design's
  //                    own objects get it: true when it is this one's. One with a grip there is asked first,
  //                    then what is drawn last;
  //   double(p,e)      a double click, whatever the tool: true when it took it;
  //   at(p,scale,e)    what of its own lies at p, or is selected where there is no p, for the menu, touch and Zoom:
  //                    {item, box, label, pick, remove, tool}, each as it applies. grip: a press, or the press e with its
  //                    keys, takes hold of it at once, also under a marker or a label. "press": not by a finger while it
  //                    is not selected. It is asked often and changes nothing;
  //   drag             true while the pointer holds it. It can only be put back, so cancel() stands for back, finish and
  //                    Delete. The shell follows the pointer of its press: move(p,e) once it has gone far enough to mean
  //                    it, on a design that takes edits, then drop(p,e), or cancel() for a pointer that was lost;
  //   holds()          for one that writes back a copy it took up, while it has one: the original, as the design has it
  //                    now. It is taken up when a press of its own begins it, or when its module adds it again
  //                    (addLiveTool), and a change to the original ends it (followLive);
  //   mode             true for a mode of the module's own over Select (Lasso, Annotate); one is live at a time. Only
  //                    Escape goes to it: cancel() takes one step back, and ends the mode with the last.
  //                    edits: what it is for changes the design, so a read-only document refuses it;
  //                    viewOnly: it shows the design (presenting). While it is live a press on a canvas pans, only the
  //                    camera's commands run, and nothing that the user does there selects or edits;
  //   commands         the commands it takes itself, action to function, as they are at this moment (toolCommand). A tool
  //                    has no keys of its own: the key map finds the command, and its contexts read what is offered here.
  // Escape, right-click, undo, a change of tool, document or project and every command that edits go through these.
  // An edit that lands by itself (a refill, a script) ends none of them.
  const liveTools=[
    {name:"route",again:"Click to start another route, or Escape to select.",live:()=>!!routeSession,back:routeBack,finish:finishRoute,cancel:dropRoute},
    {name:"length tuning",live:()=>!!lengthSession,holds:tunedCopper,back:dropTuning,finish:dropTuning,cancel:dropTuning},
    {name:"wire",get again(){return pcb()?"Click to start another route, or Escape to select.":"Click a pin to start another wire, or Escape to select.";},live:()=>chain.length>0,
      back(){routeStops.pop();chain.length=routeStops.at(-1)||0;if(!chain.length)routeNet="";draw();},finish:commitRoute,cancel(){chain=[];routeStops=[];routeNet="";draw();return "";}},
    {name:"shape",again:"Click to start another, or Escape to select.",live:()=>tool==="sch-place"&&!!WaffleSchObjects.floating()?.points.length,
      back(){WaffleSchObjects.floating().points.pop();draw();},finish:()=>WaffleSchObjects.finish(),cancel(){WaffleSchObjects.floating().points=[];draw();return "The unfinished shape was discarded.";}}
  ];
  // What the pointer holds: a drag, or an object being placed. It can only be put back. (A tool that places one after
  // another, as Via does, holds nothing yet.)
  const repeatsPlacing=()=>!pcb()&&!focusedPart&&globalThis.WaffleSchPlace;
  const held={
    get name(){return drag||movingObject?"move":"placement";},
    get holds(){return drag?.kind==="meander-resize"&&tunedCopper;},
    live:()=>!!drag&&drag.kind!=="box"||!!movingObject||tool==="place"&&!repeatsPlacing()||!!paste&&!paste.again||!!blockOverlay(),
    cancel(){const moving=drag||movingObject;if(drag)dropDrag();if(!moving||tool==="move-object")setTool("select");return moving?info("Move cancelled."):info("Placement cancelled.");}
  };
  const laid=()=>liveTools.find(t=>!t.mode&&t.live()),showing=()=>liveTools.some(t=>t.viewOnly&&t.live());
  // What the newest tool or mode that offers it does for a command, if any does. No other command can be offered.
  const TOOL_COMMANDS=new Set(["rotate-ccw","rotate-cw","mirror-x","mirror-y","route-bend","route-mode","route-back","delete","tool-properties","place-at-pointer","nudge","select-all","select-at-pointer"]);
  function toolCommand(action){
    if(action==="rotate")action="rotate-cw";
    if(!TOOL_COMMANDS.has(action)||in3D(activePane)||showing())return undefined;
    const own=heldDrag();
    if(own)return own.commands?.[action]||(action==="delete"?()=>own.cancel():undefined);
    for(const t of liveTools){const run=t.commands?.[action];if(run)return run;}
  }
  const liveTool=()=>laid()||(held.live()?held:undefined);
  const finishLive=(live,leaving)=>live.finish?live.finish(leaving):live.cancel();
  function endModes(but){for(const m of liveTools)if(m.mode&&m!==but)while(m.live())m.cancel();}
  // Select was chosen: it ends the tool and every mode. (A tool that is done, or Escape, leaves the mode under it: setTool.)
  function rest(){endModes();setTool("select");}
  const heldDrag=()=>liveTools.find(t=>t.drag&&t.live());
  // Whether a tool was taken up after every mode of a module's: Escape asks the newest first.
  let toolNewest=false;
  function dropDrag(){endPan();if(drag)endDrag(true);}
  // For what comes next to find the design without a drag in it. A drop that waits for the router has been made: it
  // lands without it. Any other drag is put back. Returns whether a move was.
  function releaseDrag(){
    const d=drag;
    if(!d?.finishing){dropDrag();return !!(d?.before||d?.session);}
    endPan();finalizeDrag(d,false);return false;
  }
  // Ends what is live before the tool, the document or the draft goes, or for an edit the user makes elsewhere.
  function settle(){
    if(!docById(current)){dropLive("its document is gone");return;}
    const moving=releaseDrag();
    if(!settleTool()&&moving)noteEnded("Move cancelled.");
  }
  function settleTool(){
    const live=laid();
    if(live)noteEnded(finishLive(live,true));
    return !!live;
  }
  // The event in which the user acts outside the canvases (a panel, a dialog, a menu), until its task and what it
  // awaits are over. An edit made meanwhile is the user's own; any other lands by itself (a refill, a script).
  let panelAct=null;
  for(const type of ["pointerdown","pointerup","click","dblclick","change","input","submit","keydown","focusout","drop","paste","close","toggle"])addEventListener(type,e=>{
    const t=e.target;
    if(type==="keydown"||type==="pointerdown")refusedFor="";
    if(!e.isTrusted||!(t instanceof Element))return;
    const canvas=t instanceof HTMLCanvasElement&&(panes.some(p=>p.canvas===t)||globalThis.WaffleCanvasInput?.surface(t));
    panelAct=canvas||t===document.body||t===document.documentElement?null:e;
    setTimeout(()=>{if(panelAct===e)panelAct=null;});
  },true);
  // Every edit passes here first, so a panel need not know what is live. A move in the hand is put back, because
  // Escape would take the edit back with it; resume() takes it up again where it was. For an edit of the user's in a
  // panel, what is laid goes in first, as a step of its own (ended), as for a command (ready). A document setting,
  // such as the grid (with what was typed for it), touches none of it, and in a second window the route goes on after
  // the refresh (followTools).
  // disk: the change was read from the project's files. It must meet no unsaved work of this window's, so a drop that
  // waits for the router is taken up again too, and what it changed of the objects held stands: the move is cancelled.
  let clearing=false,putBack=null; // putBack: the move an edit put back, until resume(); no view has let go of it
  // What a move holds, as the design has it now. (A drop has been made: it gives way only to another place or side.)
  const holding=d=>{const here=new Set(doc().items);return JSON.stringify((d.items||[d.item]).map(i=>here.has(i)&&(d.finishing?[i.x,i.y,i.angle,i.layer,i.points,i.arc,i.regionShape]:i)));};
  function clearForEdit(touched,{derived=false,disk=false}={}){
    const d=drag,setting=Array.isArray(touched)&&touched.length&&touched.every(t=>t.items?!t.items.length:""+t.fields==="numericExpressions");
    let ended=false,resume=null;
    if(clearing)return {ended,resume};
    clearing=true;
    try{
      if(d?.finishing&&!disk)releaseDrag();
      else if(d?.before||d?.segment||d?.resize){   // (The last two hold a copy of the place from the press on.)
        // In a panel the user may have typed the angle or the side itself: a turn made in the hand is then not added to
        // it, unless the edit is a setting and reaches no object.
        const turns=d.turns||[],keep=setting||disk||!panelAct,owned=PS.holdDraft(navHost);
        putBack=d;endDrag(true);
        const was=disk&&holding(d);
        resume=()=>{
          const closed=putBack!==d;putBack=null;
          if(drag)return;
          const why=closed?"its 3D view was closed":!owned()?DRAFT_LEFT:!doc().items.includes(d.item)?"what it holds is gone":disk&&holding(d)!==was&&"what it holds was changed meanwhile";
          if(!why)holdAgain(d,keep?turns:[]);
          if(drag&&d.finishing)endDrag(false);
          else if(!drag){drag3DEnded?.();noteEnded("The move was cancelled: "+(why||"what it holds was changed meanwhile")+".");}
          else if(!keep&&turns.length)noteEnded("The turn or flip made during the move was put back.");
        };
      }
      if(panelAct&&!derived&&!setting&&!mirrorWorkspace())ended=settleTool();
    }finally{clearing=false;}
    return {ended,resume};
  }
  // Ends what is live on a design that is being replaced or was left behind: nothing is kept. (What is on the cursor
  // goes with the tool: resetTools.)
  function dropLive(why="the project changed in another window"){
    const live=liveTool(),name=live?.name||pickResolve&&"point pick";
    dropDrag();if(live!==held)live?.cancel();
    if(name)noteEnded("The "+name+" was cancelled: "+why+".");
  }
  // After every change, whoever made it: what is live belongs to the draft it was begun in, and one that holds a copy
  // to the original as it took it up. A draft opened keeps the project and its documents as objects, so only this tells.
  const DRAFT_LEFT="another board revision was opened";
  let inDraft=null,takenUp;
  const original=live=>JSON.stringify(live.holds());
  function takeUp(live){if(live.holds)takenUp=original(live);}
  function followLive(){
    const live=liveTool();
    if(inDraft&&!inDraft())resetTools({why:DRAFT_LEFT});
    else if(live?.holds&&original(live)!==takenUp)dropLive("what it holds was changed meanwhile");
    inDraft=PS.holdDraft(navHost);
  }
  // What became of it, ahead of the message of the command that ended it.
  function noteEnded(text){
    if(!text)return;
    text=text.replace(/\.?$/,".");info(text);
    queueMicrotask(()=>{if(said!==text&&!loadingStatus())info(said==="Ready"?text:text+" "+said);});
  }
  // Whether a command may run. One that edits the design (keymap.js edits) ends what is live first: it then finds that
  // copper in the document and has an undo step of its own. (One with nothing to act on is refused before: refused.)
  // In a second window the copper goes to the writer first, and the command runs (run) on the refreshed project.
  function ready(a,run){
    panelAct=null;
    const edits=globalThis.WaffleKeymap?.edits(a),live=edits&&liveTool();
    if(!live||live===held&&edits==="turn"||edits==="setting")return true;
    // (What was live when it was asked has ended by now: this was begun while the command loaded, so the command goes.)
    if(replaying?.live===live){info("The command that was loading did not start: the "+live.name+" goes on.");return false;}
    if(live===held){if(drag||movingObject)noteEnded(held.cancel());return true;}
    submitted=null;settle();
    submitted?.then(made=>made.held&&run?.());
    return !submitted;
  }
  // Ends the tool in hand. After a replace of the same project and document (replaced: the "replace" detail with
  // sameProject; a workspace window's refresh after each edit, from it or another window, a History branch switch,
  // Save As reopening its folder) the tool is kept when what it holds is positions, ids and options, as the open
  // views and tool surfaces are (followTools), and the channel picker and cards follow (channels.js cancel). The two
  // signals answer two questions: "replace" says whether the project shown is still this one (what belongs to it
  // stays); the "change" after it says whether this window edited it (SHOWN when it did not).
  function resetTools(replaced){if(replaced?.sameProject){refreshDefs(false,true,false);if(followTools()){globalThis.WaffleSchChannels?.cancel?.(replaced);return;}}globalThis.WaffleCamera?.stopWheel?.();if(replaced)dropLive(replaced.why);else settle();routeNet="";paste?.cancel?.();globalThis.WaffleSchPlace?.closePopover();schPlacementClicks=null;picking=null;if(pickResolve){const r=pickResolve;pickResolve=null;r(null);}dropRouteArm();routeFromNet=null;routeCornerOverride=null;routeModeOverride=null;measureStart=null;measureEnd=null;globalThis.WaffleBlocks?.cancel();globalThis.WaffleSchObjects?.cancel();globalThis.WaffleSchChannels?.cancel?.(replaced);useTool("select");paste=null;movingObject=null;keyboardPoint=false;pending=null;routeMode="";reverseBend=wireAtCursor=false;focusedPart=null;pointer=null;ghostAngle=0;drag=null;clearHoverCursors();pcbEdit?.reset();}
  // What a same-project replace keeps: positions (a wire's corners, measure points, the pointer, the ghost's angle),
  // names and options (the route net, an object being placed). What the tool reads from the document is read again
  // by id, and it ends when that is gone: the definition being placed, the linked part, a rubber stamp's next copy.
  // A tool holding the old document's objects ends, as on any reset: a drag or move, a tuning session, a plain
  // paste's plan, a point pick, a placement waiting for its script, a router still loading. A route in progress is
  // laid again on the new document (resumeRoute).
  const FOLLOWED_TOOLS=new Set(["select","pan","measure","route","route-diffpair","place","paste","junction","split-wire","via","label","sch-place"]);
  const holdsObjects=()=>!FOLLOWED_TOOLS.has(tool)||!!drag||!!movingObject||!!heldDrag();
  function followTools(){
    if(holdsObjects()||lengthSession||routeArm||pickResolve||schPlacementClicks)return false;
    const def=pending&&(defs.get(pending.id)||bringing&&pending);let part=null;
    if(focusedPart)for(const d of project.documents)if(part=d.items.find(i=>i.id===focusedPart.id))break;
    if(pending&&!def||focusedPart&&!part)return false;
    const stamp=paste&&paste.again?.();if(paste&&!stamp)return false;
    if(paste){paste.cancel?.();paste=stamp;}
    pending=def||null;focusedPart=part;
    if(routeSession)resumeRoute();
    globalThis.WaffleBlocks?.cancel();
    return true;
  }
  function toolName(t){/* newfix F10 */if(t==="sch-place"){const m=globalThis.WaffleSchObjects?.floating?.()?.mode,l=m&&globalThis.WaffleSchObjects?.COMMANDS?.["sch-"+m];return l?"Place "+l.toLowerCase():"Place object";}if(t==="pcb-draw")return "Draw shape";return {select:"Select",pan:"Pan",paste:"Place copy",measure:"Measure distance",junction:"Place junction","split-wire":"Split wire",route:pcb()?"Route track":"Draw wire",place:"Place component","move-object":"Move object",label:pcb()?"Place text":"Place net label",via:"Place via","length-tune":"Interactive length tuning","route-diffpair":"Interactive differential pair routing","length-tune-pair":"Interactive diff pair length tuning","length-tune-skew":"Diff pair skew tuning","length-tune-phase":"Interactive phase tuning"}[t]||t;}
  // One-shot point pick for workflows (board origin). Resolves null on Escape or tool change.
  var pickResolve=null,picking=null;
  // What a command's pickPoint gives once its project, draft or document is gone.
  const NO_POINT=Promise.resolve(null);
  // o.from draws a rectangle from that corner to the pointer while picking (area selections, Arrange); o.moved(p) hears
  // the pointer's moves, not the keyboard cursor's, for what the caller draws to it; o.reads: as for setTool.
  function pickPoint(prompt,o){
    const signal=o?.signal;if(signal?.aborted)return Promise.resolve(null);
    if(setTool("pick-point",o)===false)return Promise.resolve(null);
    picking=o||null;info(prompt||"Click a point.");focusCanvas(o?.focusMoved);
    return new Promise(resolve=>{
      const abort=()=>{if(pickResolve===finish)setTool("select");};
      const finish=point=>{signal?.removeEventListener("abort",abort);resolve(point);};
      pickResolve=finish;signal?.addEventListener("abort",abort,{once:true});
    });
  }
  // The 3D view covers the canvas a tool, a paste or a placement would work on: says so, and true, when it is open.
  const covered3D=()=>pcb()&&in3D(activePane);
  function only2D(){if(!covered3D())return false;info("[Press {view-2d} to return|Return] to the 2D layout for that command.");return true;}
  // Whether the document takes no edit (said why). What an edit would only refuse at its end then does not begin. In a
  // second window the owner answers for the files.
  function readOnly(){if(revisionBlocked())return true;const why=showing()?SHOWING:mirrorWorkspace()?"":whyClosed([current]);return !!why&&!refuse(why);}
  // The gate of every tool, paste, placement and mode: false, said why, when the view or the document refuses it (edits:
  // it changes the design), or when it comes late.
  function mayStart(edits=true){if(late()||only2D()||(edits||showing())&&readOnly())return false;noteStart();return true;}
  const READING=new Set(["pan","measure"]);
  // False when the document or its view refuses the tool; the caller then starts nothing and adds no prompt. (reads: a
  // module's tool that measures, or a point picked for a command that changes nothing.)
  function setTool(t,{reads=false}={}){if(doc().kind==="drawing"&&t!=="select"&&t!=="pan"){info("A drawing shows views of the board. Use Place › Drawing view… and the dimension tools, or the Properties panel.");return false;}if(doc().kind==="panel"&&t!=="select"&&t!=="pan"){info("A panel shows its boards. Edit them in their own layout, or change the panel with Tools › Panelize….");return false;}if(t!=="select"&&!mayStart(!reads&&!READING.has(t)))return false;const at=pointer;resetTools();pointer=at;useTool(t);globalThis.WaffleAdaptiveSensors?.noteTool?.(t,doc().kind);if(t!=="select"&&t!=="pick-point")single(null);info(t==="route"?(pcb()?"Click to start routing.[ {route-bend} changes the corner direction.]":"Click a pin to start a wire.[ {route-bend} changes the corner direction.]"):t==="move-object"?"Click the object to move.":t==="measure"?"Click the first measurement point.":t==="select"?"Ready":"Escape returns to Select.");syncTools();inspect();draw();}
  // What length tuning says of its keys, under the names that the pattern has for them.
  const tuningKeys=(amplitude,gap,mitre)=>[["amplitude",amplitude],["gap",gap],["miter",mitre],["rounding","rounding"]].map(([id,word])=>word?"[ {length-"+id+"-down}/{length-"+id+"-up}: "+word+".]":"").join("")+"[ {length-properties} opens the properties.]";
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
  // Canvas cursors (#361): each owner holds one slot on one canvas and the highest layer wins (gesture > mode > hover,
  // the latest of a layer first). Without a slot the active canvas shows the tool cursor and other panes the default.
  // The Pan tool shows through hover slots.
  const cursorSlots=new Map(),CURSOR_RANK={hover:1,mode:2,gesture:3};
  function applyCanvasCursor(c){
    let best=null;
    for(const s of cursorSlots.values())if(s.canvas===c&&(tool!=="pan"||s.layer!=="hover")&&CURSOR_RANK[s.layer]>=(CURSOR_RANK[best?.layer]||0))best=s;
    const next=best?best.value:c!==canvas||tool==="select"?"default":tool==="pan"?"var(--ui-cursor-pan)":"crosshair";
    if(c.style.cursor!==next)c.style.cursor=next;
  }
  function setCursor(owner,value,{canvas:c=canvas,layer="hover"}={}){
    const was=cursorSlots.get(owner);
    if(!value||!c){clearCursor(owner);return;}
    if(was?.canvas===c&&was.layer===layer&&was.value===value)return;
    cursorSlots.delete(owner);cursorSlots.set(owner,{canvas:c,layer,value});
    if(was&&was.canvas!==c)applyCanvasCursor(was.canvas);
    applyCanvasCursor(c);
  }
  function clearCursor(owner){const was=cursorSlots.get(owner);if(was){cursorSlots.delete(owner);applyCanvasCursor(was.canvas);}}
  // Hover ends when the pointer leaves a canvas (c) or a gesture or tool change takes it (all canvases).
  function clearHoverCursors(c){for(const [owner,s] of cursorSlots)if(s.layer==="hover"&&(!c||s.canvas===c))clearCursor(owner);}
  function syncToolCursor(){for(const p of panes)applyCanvasCursor(p.canvas);}
  function useTool(t){if(tool===t)return;tool=t;toolNewest=t!=="select";navEmit("tool",t);syncToolCursor();}
  // edited: the call follows an edit that changed only objects (refreshEdited). The controls are then those
  // of the last sync, and they are visited again only when a state they show has moved since.
  let toolState=null,toolNodes=null,toolNeeds=null,toolAsks=[],layerState=null,checkState=null,checkNodes=null;
  function syncTools(edited=false){chromeTools=false;if(!edited)pcbEdit?.sync?.();const h=globalThis.WaffleCollabLive?.historyAvailability?.();
    selectComponent();
    // What the layer control shows: the lists are the same objects for as long as the board uses the same layers.
    const layersNow=()=>pcb()&&globalThis.WafflePCBLayerBar?[currentLayers(),WafflePCBLayerBar.otherLayers(navHost),layer,layerMode,viewportVisible,[...hidden].join("\n")]:null;
    const layers=edited&&layerState&&layersNow();
    if(!layers||layers.some((v,i)=>v!==layerState[i])){syncLayerControl();layerState=layersNow();}
    const needs=WaffleKeymap.needs();
    if(needs!==toolNeeds){toolNeeds=needs;toolControls=actionSelector(["select","pan","route","via","label","junction","split-wire","measure","grid","library",
      "toggle-left","toggle-right","undo","redo","close-project","layer-mode","paste",...needs.keys()]);}
    const board=pcb(), item=active(),classes=document.body.classList;
    const nodes=controlsOf(toolControls);
    if(nodes!==toolNodes){const shown=new Set(nodes.map(n=>n.dataset.action));toolAsks=[...shown].filter(a=>needs.has(a));}
    const barred=new Map(toolAsks.map(a=>[a,!!refusal(a)]));
    const state=[tool,grid,classes.contains("hide-left"),classes.contains("hide-right"),h?h.undo:!!history.length,h?h.redo:!!future.length,
      starter,selectedIds.size,!!board,layerMode,doc().kind,[...barred.values()]].join("|");
    const stands=state===toolState&&nodes===toolNodes;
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
      if(a==="via"||a==="layer-mode")chromeFlag(n,"hidden",!board);
      if(a==="junction"||a==="split-wire")chromeFlag(n,"hidden",board);
      if(barred.has(a))chromeFlag(n,"disabled",barred.get(a));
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
  // Another document is shown, with its view and its layers: whatever follows the shown document hears of it here.
  function announceDocument(){globalThis.WaffleExtensions?.notify("activeDocumentChanged");navEmit("document");}
  function selectDocument(id,added=false){
    const session=folder();
    if(session&&id!==current&&!docById(id)&&session.getDocumentRef(id)&&session.activeId!==id){
      return session.activate(id).then(()=>session===folder()&&selectDocument(id,added),e=>{if(e.name!=="AbortError")info(e.message);});
    }
    const other=otherPane();
    if(other&&other.docId===id&&current!==id){activatePane(other);return;}
    if(current===id||!project.documents.some(d=>d.id===id))return;
    rememberDocumentView();
    resetTools();current=id;single(null);restoreDocumentView();
    if(added)change(added===true?undefined:{touched:added});else {if(session)refreshDefs();refresh();}
    if(session){session.focus(current);FUI().rememberView(session,current,documentViews);}
    info("Ready");announceDocument();
  }
  const partsList=$("parts"),partCount=$("part-count");
  let componentNav=null,componentsLoading=false,componentsVisible=false;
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
  // Properties inspector controller (app/shell/workbench/inspector-host.js).
  function selectedItems(ids=selectedIds){
    const d=doc(),byId=ids.size?documentItems(d)?.byId:null,out=[];
    if(byId)for(const id of ids){const i=byId.get(id);if(i)out.push(i);}
    return out.length===ids.size?out:d.items.filter(i=>ids.has(i.id));
  }
  // What the commands' needs (keymap.js SELECTION) read. The objects are kept until the selection or the document changes;
  // the rest is as it stands.
  let facts=null,factsKey="";
  function selectionFacts(){
    const key=[selectionVersion,revision,current].join("|");if(key===factsKey)return facts;
    const d=doc(),items=selectedItems();factsKey=key;
    return facts={kind:d.kind,items,parts:items.filter(i=>i.kind==="part"),pours:items.filter(i=>i.kind==="polygon"&&!i.cutout),
      unions:new Set(items.map(i=>i.unionId||(String(i.groupId).startsWith("union:")?i.groupId:""))),
      get primary(){return active();},get highlight(){return highlight;},get held(){return carrying()||!pcb()&&(!!drag||!!fieldSel||tool==="label");},
      get turns(){return canRotate(true);},
      // Why nothing selected on a sheet turns, and the component whose own text is selected.
      get stays(){const S=globalThis.WaffleSchPlace;return pcb()||!S?"":S.report(S.transformItems(d,defs,selectedIds,90,undefined,undefined,{trial:true}),90);},
      get textOf(){return pcb()||!fieldSel?"":d.items.find(i=>i.id===fieldSel.id)?.ref||"its component";},
      get corridor(){return corridorHere()||!!d.rooms?.length;},
      get net(){return highlight||globalThis.WaffleContextMenu?.net(navHost)||(this.own??=items.find(i=>i.kind!=="part"&&A.itemNet(d,i,nets))||"");}};
  }
  const SHOWING="End the presentation first.",CAMERA=/^(?:escape|fit(?:-objects|-document)?|zoom-(?:in|out|at)|camera-.+|view-(?:back|forward)|pan-hold)$/;
  const refusal=a=>showing()&&!CAMERA.test(a)?SHOWING:WaffleKeymap.refusal(a,selectionFacts());
  const refused=a=>{const why=refusal(a),live=why&&WaffleKeymap.edits(a)&&liveTool();if(why)info(live?why+" The "+live.name+" is still under way.":why);return !!why;};
  const inspectorHost=WaffleInspectorHost.create({
    doc,active,defs:()=>defs,project:()=>project,view:()=>view,pcb,unit,
    unitsUtil:U,len,unitLabel,
    selected:()=>selected,selectedIds:()=>selectedIds,selectedItems,selectionVersion:()=>selectionVersion,
    viewportVisible:()=>viewportVisible,tool:()=>tool,pcbEdit:()=>pcbEdit,fieldSel:()=>fieldSel,
    SF,navHost:()=>navHost,navEmit,propLabel:()=>propLabel,fenceCtx:()=>fenceCtx(),currentLayers,
    hidden:()=>hidden,layer:()=>layer,routing,toolName,
    routeWidth:()=>routeWidth,routeNet:()=>routeNet,showUnrouted:()=>showUnrouted,
    highlight:()=>highlight,setHighlight,nets,
    documentItems,schCtx,info,
    edit,nudgeSelection,
    assignSelection,choose,selectDocument,
    pruneSelection,syncTools,syncLayerControl,draw,outlineDialog,pickPoint,
    onInspectStart:()=>{chromePanel=false;chromeReuse=true;},
    activeMeander,inspectMeander,
    changeRouteLayer:v=>{if(routeSession)routerLayer(v);else showLayer(v);},
    setRouteWidth:v=>{routeWidth=v;routeWidthSet=true;routeSession?.setWidth?.(v);routePointer=null;draw();},
    setRouteNet:v=>{routeNet=v;},
    placeLinkedFromInspector:(item,def)=>{focusedPart=item;if(def.footprint)placeLinked(def);else {swapFootprint=item;showLibrary("pcb");}}
  });
  const {inspect,revealInspector,dropForms,field}=inspectorHost;
  const dockObserver=new ResizeObserver(entries=>{
    for(const {target,contentRect:r} of entries){
      const visible=r.width>0&&r.height>0;
      if(target===partsList.parentElement){if(visible!==componentsVisible){componentsVisible=visible;renderComponents();}}
      else inspectorHost.setVisible(visible);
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
  // A place in the middle of the view, and its object selected; without an object, documentId says whose place it is.
  function locatePoint(id,point,documentId){
    if(!id&&documentId)selectDocument(documentId);
    choose(id);
    const at=view.worldToScreen(point);glide(()=>view.pan(canvas.clientWidth/2-at[0],canvas.clientHeight/2-at[1]));canvas.focus();draw();
  }
  function amend(fn,label,touched,scope){
    if(revisionBlocked())return false;
    const {ended,resume}=clearForEdit(touched);
    try{return applyEdit(fn,label,touched,!ended,scope);}finally{resume?.();}
  }
  // A proposal supplies its exact write footprint before mutation. A checkpoint token is
  // issued to the host only and is valid for the current project, step and revision.
  // A release is a point Undo does not cross (revisions-ui.js): every edit that adds a released revision, whatever made
  // it (Release, a proposal, a merge, a restored version), seals the history, so a released label is never free again.
  // read: changes read from disk are recorded first (as a change with no step of its own), so Undo stops after them and
  // no later step holds them. Documents and library entries read from disk are recorded as they are installed
  // (folder-project-ui.js install, uninstall: U.reconcile); what is left is the project's own fields (its settings, the
  // revision list and record), so the seal names those: what was read asks for no whole-project comparison.
  function sealHistory(read=false){if(UNDO?.seal)UNDO.seal(history,future,read?[{fields:true}]:undefined,drag?.before);else{history=[];future=[];}lockRevert=null;refresh();}
  function edit(fn,label,touched,scope){
    if(revisionBlocked())return false;
    const {resume}=clearForEdit(touched);
    const prior=scope?.previous,amending=!!(prior&&prior.project===project&&prior.step===history.at(-1)&&prior.revision===revision&&!future.length);
    try{return applyEdit(fn,label,touched,amending,scope);}finally{resume?.();}
  }
  // The locked objects (Waffle.locks) an edit changed since `before`, its snapshot. hint: what it declared. Until the
  // undo store has loaded, the snapshot's own text has the objects as they were.
  const lockedChanges=(before,hint)=>UNDO?UNDO.lockedChanges(hint):before.project.includes('"locked":true')?A.locks.changes(A.locks.held(JSON.parse(before.project)),project):[];
  const lockBroken=(before,hint)=>A.locks.refused(lockedChanges(before,hint));
  // Says which locked objects refused an edit, once it is back as it was.
  function sayLocked(items){
    pcbEdit?.guardLocked(items.map(i=>i.id));
    return refuse(A.locks.message(items));
  }
  // For work that edits the project outside applyEdit (a drag, a placement), before it settles and is recorded:
  // puts it back as it was at `before`, with the reason, when it changed a locked object.
  function rejectLocked(before,hint){
    const broken=lockBroken(before,hint);if(!broken.length)return false;
    project=UNDO?UNDO.reject(before):revive(before);refreshDefs();invalidateViews(doc());refresh();sayLocked(broken);return true;
  }
  // A second window's last edit: what the main window made of it (submitEdit).
  let submitted=null;
  // The receipt of an edit sent to the main window, once it shows here (ProjectWindowClient.submit); false when it was
  // refused, {changed} when it was because the design changed, {unknown} when no answer came. What went wrong is said.
  // Null for an edit this window may not make.
  function submitEdit(mirror,after,label,scope){
    let sent;
    try{sent=mirror.submit(project,after,label,scope);}catch(error){refuse(info(error.message));return null;}
    return sent.then(made=>{if(made.error)info(made.error);return made;},
      error=>{info(error.message);return error.unknown?{unknown:true,error:error.message}:error.changed?{changed:true}:false;});
  }
  function applyEdit(fn,label,touched,amending,scope){
    const mirror=mirrorWorkspace();
    if(mirror){
      const state=snapshot(),d0=doc();let after,broken,refused;
      try{fn();broken=lockBroken(state,hintOf(touched,d0));after=mirror.copyProject(project);}
      catch(error){if(!WaffleRevisionRecord.refused(error))throw error;refused=error;}
      finally{project=UNDO?.reject(state)??revive(state);current=state.current;refreshDefs();refresh();}
      if(refused)return refuse(refused.message);
      if(broken.length)return sayLocked(broken);
      submitted=submitEdit(mirror,after,label,scope);
      return !!submitted&&(scope?{shown:submitted}:true);
    }
    const targets=scope?.documents?.length?scope.documents:[current];
    const live=globalThis.WaffleCollabLive,why=whyClosed(targets)||scope&&live?.guardObjects?.(scope.items);
    if(why)return refuse(why);
    // The review of an Automatic connection scope after the edit compares with what the Projects panel last drew:
    // an action still owed to it (a script's undo just before) is drawn first.
    if(viewsOwed&&globalThis.WaffleHierarchy?.scopeSetting?.(project)==="automatic")flushChrome();
    const before=snapshot(),d0=doc(),blocked={},frozenBefore=WaffleRevisionRecord.releasedIds(project.revisions),chNotes=[];let settled=true,followed=false,opened=[];
    // Every sheet with channel groups settles, whichever document is current: an edit can reach a Master from anywhere.
    const CH=globalThis.WaffleSchChannels,chDocs=()=>CH?project.documents.filter(d=>d.channelGroups?.length):[];
    for(const d of chDocs())CH.prepareSettle(d);
    const wasLocked=scope&&WaffleRevisionRecord.locked(project);
    const apply=()=>{
      fn();
      if(typeof touched==="function")touched=touched();
      // Checked before the edit settles: what settling does to a locked object follows from the edit.
      const broken=lockBroken(before,hintOf(touched,d0));
      if(broken.length){blocked.locked=broken;throw blocked;}
      globalThis.WaffleNumericFields?.capture(project);
      const docs=scope?targets.map(docById).filter(Boolean):[doc()];
      for(const d of docs){
        const r=pcbEdit?.settle?.(d,d===d0||scope?touched:undefined);globalThis.WaffleDynamicSymbol?.settle?.(project,d);
        if(!r)A.pruneOrphanMeanders(d);
        if(pcbEdit&&!r)settled=false;
        const peer=scope&&r?.teardrops?.length&&live?.guardObjects?.(r.teardrops);
        if(peer){refuse(peer);throw blocked;}
      }
      // A draft opened or started can hold boards another program left behind: the dimensions of them all follow.
      if(!WaffleRevisionRecord.sameState(before.draft,WaffleRevisionRecord.draftState(project)))opened=globalThis.WaffleBoardEdit?.followDimensions(project)||[];
      for(const d of chDocs()){const ch=CH.settle(project,d,defs);if(ch.length)followed=true;if(ch.message)chNotes.push(ch.message);}
      // A generic definition the edit took the last part from leaves the library with it (generic-definitions.js).
      globalThis.WaffleGenericDefinitions?.settle(project,touched,d0,UNDO);
      if(revisionBlocked())throw blocked;
      if(scope&&!wasLocked&&WaffleRevisionRecord.locked(project)){
        const store=globalThis.WaffleRevisionStore;
        if(!store)throw Error("Load revision history before releasing a design.");
        store.checkWorkingRelease(project);
      }
    };
    globalThis.WaffleGenericDefinitions?.before(project,UNDO);
    try{if(UNDO?.duringEdit)UNDO.duringEdit(apply);else apply();}
    // An edit the revision lock refused (WaffleRevisionRecord.commit) was never authored: it is answered as one refused here.
    catch(error){const lock=WaffleRevisionRecord.refused(error);project=(error===blocked||lock)&&UNDO?UNDO.reject(before):revive(before);current=before.current;assignSelection(before.ids||[before.selected].filter(Boolean),before.selected);refreshDefs();refresh();if(error===blocked)return blocked.locked?sayLocked(blocked.locked):false;if(lock)return refuse(error.message);if(!error.quiet)globalThis.WaffleDiagnostics?.failed(error);throw error;}
    // What settling changed, it declares itself (WaffleUndoStore.wrote); a settling that failed cannot say.
    const named=settled?hintOf(touched,d0):undefined,hint=named&&opened.length?[named,opened].flat():named;
    if(followed)A.locks.settled(lockedChanges(before,hint));
    if(amending){if(UNDO)UNDO.fork(future);else future=[];}else checkpoint(before,label,targets);
    change({touched:hint});
    chNote(chNotes.join(" "));
    if(WaffleRevisionRecord.newReleases(frozenBefore,project.revisions).length)sealHistory();
    return scope?{checkpoint:{project,step:history.at(-1),revision},amended:amending}:true;
  }
  // What an edit declares, for the undo journal (undo-store.js). An empty list says only that no item's content
  // changed; the journal then compares everything else.
  function hintOf(t,d){
    if(typeof t==="function")t=t();
    if(!t)return;
    return Array.isArray(t)&&t.some(h=>h&&!h.kind&&(h.doc?.items||h.library===true||Array.isArray(h.library)||h.fields))?t:{doc:d,items:t};
  }
  function schWireFinish(d,items,allowSplit=false,beforePolys=[]){
    const W=globalThis.WaffleWireEdit;if(pcb()||!W?.finish)return [];
    return W.finish(d,defs,items,{allowSplit,beforePolys,query:b=>view.query(d,defs,b),invalidate:xs=>invalidateViews(d,xs)});
  }
  // The wire paths and terminals of `items` before an edit, for schWireFinish to prune orphaned junctions along.
  const schSnapshot=(d,items)=>pcb()?[]:globalThis.WaffleWireEdit?.wireSnapshot?.(d,defs,items,b=>view.query(d,defs,b))||[];
  // After any whole-design change (a draft opened, Undo or Redo of one, a history restore, a merge, a reload from disk)
  // the current document may be gone. The other pane's document is shown if it is still there, else the first; tools,
  // the selection, the document's view and the folder session's active document follow, as when a tab is chosen.
  function ensureCurrent(){
    // (A folder project's document that is listed and not loaded yet is still there: it is shown once it is read.)
    if(docById(current)||!project.documents.length||folder()?.documentWindow?.(Infinity,null).some(d=>d.id===current))return;
    // (The folder session's active document first: activating a pane paints the tabs and the Projects tree from it.)
    const other=otherPane();
    if(other&&docById(other.docId)){folder()?.focus(other.docId);activatePane(other);validatePanes();if(docById(current))return;}
    const next=project.documents[0].id;
    folder()?.focus(next);resetTools();current=next;single(null);restoreDocumentView();
    announceDocument();
  }
  // Runs one view, or one step of an edit, by itself: a failure is reported as an uncaught one is (the console and
  // Crash diagnostics), and what comes after it still runs.
  function apart(run,...args){
    try{return run(...args);}
    catch(e){if(globalThis.reportError)globalThis.reportError(e);else globalThis.console?.error?.(e);}
  }
  function syncTabs(){const tabs=folder()?FUI().tabs(folder(),current):project.documents,cur=doc();globalThis.WaffleWorkbench?.sync(globalThis.WaffleProjectWindowClient?.visibleTabs(tabs)??tabs,current,selectDocument,cur.grid,unit(),cur.snapGridOn!==false);}
  function refresh(reuseOverview=false,structure=true){apart(()=>globalThis.WaffleSchAppearance?.setProject?.(project));apart(validatePanes);apart(ensureCurrent);apart(syncTabs);apart(syncUnits);
    if(structure)apart(renderExplorer);
    const projectName=$("project-name"),kind=$("doc-kind"),kindLabel=overview();
    // The project's name, in the header and the window title at once (showDirty says nothing when nothing changed).
    if(projectName&&projectName.textContent!==project.name)projectName.textContent=project.name;
    apart(showDirty);
    if(kind&&kind.textContent!==kindLabel)kind.textContent=kindLabel;
    apart(renderComponents);apart(inspect,reuseOverview);apart(syncTools);if(structure)apart(syncSplit);
    apart(syncChannelTabs);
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
    if(!E){chromeAt=null;if(!summaryAsked){summaryAsked=true;globalThis.WaffleLazy?.need?.("WaffleEditSummary")?.catch?.(()=>{/* silent: optional-cache */});}return false;}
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
    if(!apart(editedObjectsOnly)){refresh(reuse);return;}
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
    askFrame();viewsOwed=true;
    if(viewFrame||viewTimer)return;
    if(document.visibilityState==="hidden")viewTimer=setTimeout(flushChrome,0);else viewFrame=requestAnimationFrame(byFrame(viewsFrame));
  }
  // The views' frame callback. A paint asked for meanwhile follows the work the views started (Properties'
  // observers, a check request) in the same frame, as a microtask queued after theirs. It does not measure the
  // panes again when they were measured before the views wrote: a pane the views resize is redrawn by
  // paneObserver.
  function viewsFrame(){
    viewFrame=0;
    const paints=frame===PAINT_AFTER_VIEWS&&viewportVisible&&!homeFit;
    if(paints)apart(measurePanes);
    inViewsFrame=true;
    try{flushChrome();}finally{inViewsFrame=false;}
    if(frame===PAINT_AFTER_VIEWS)queueMicrotask(carry(()=>{if(frame===PAINT_AFTER_VIEWS)paintFrame(false,paints);}));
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
      // The recovery snapshot is asked for before anything is drawn, and each view is drawn by itself: one that fails
      // stops neither the next, the listeners nor the paint.
      apart(scheduleAutosave);apart(followJournal);apart(showEdited);
      if(dirtyAsked)apart(showDirty);
      if(componentsAsked)apart(renderComponents);
      if(chromePanel)apart(inspect,chromeReuse);if(chromeTools)apart(syncTools,true);
      if(framed.size){
        const events=[...framed];framed.clear();
        for(const [t,detail] of events)for(const f of frameListeners.get(t)||[])t==="change"?changeCause(apart,f,detail):apart(f,detail);
      }
      apart(prepareMark);
    }finally{flushing=false;}
    // What a view asked for while the views were drawn is drawn in the next frame, a snapshot included.
    if(autosaveAsked||editedAsked||dirtyAsked||componentsAsked||chromePanel||chromeTools||framed.size)viewsLater();
  }
  // The journal records the last declared edit, and what the board's own settling keeps from edit to edit
  // (board-edit.js recorded()) is brought to its position, in the frame, or before the next edit when that comes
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
  // control's click()) ends with them current, as its caller reads them next. A number field's change is a person's:
  // it can come while the browser moves the keyboard on, and views drawn then would take the next field away.
  if(typeof window!=="undefined")for(const type of ["click","dblclick","change","input","submit","keydown","keyup","pointerdown","pointerup","pointercancel","contextmenu"])
    window.addEventListener(type,e=>{if(!e.isTrusted&&viewsOwed&&!globalThis.WaffleNumericFields?.isReplay?.(e))flushChrome();});
  const isObsoleteDef=def=>globalThis.WaffleLibraryStore?.isPlaceable?!WaffleLibraryStore.isPlaceable(def):String(def?.state||"").trim().toLowerCase()==="obsolete";
  const obsoleteDefMessage=def=>globalThis.WaffleLibraryStore?.obsoleteMessage?WaffleLibraryStore.obsoleteMessage(def):(def?.name||def?.id||"This component")+" is marked obsolete and cannot be placed. Replace it with another component or change its lifecycle state.";
  // Runs again once the project's first board (a sheet) has been read, when none has been yet. False when it has none to read.
  function readFirst(kind,again){
    const session=folder(),reading=session&&FUI().readFirst(session,kind);
    if(!reading)return false;
    const current=PS.capture(navHost,{document:true});
    reading.then(()=>{if(current())again();},e=>info(e.message));
    return true;
  }
  // Says why there is no board or sheet to place on: another window has it, or the project has none.
  function sayMissing(kind){
    if(A.everyDocument(project).some(d=>d.kind===kind))info(WHOLE_PROJECT);
    else if(kind==="pcb")info("Add a board layout first.");
    else info("Add a schematic sheet first.");
  }
  function placeLinked(def,part=focusedPart||swapFootprint){if(isObsoleteDef(def)){info(obsoleteDefMessage(def));return;}const board=A.currentBoard(project,current);if(!board){if(!readFirst("pcb",()=>placeLinked(def,part)))sayMissing("pcb");return;}selectDocument(board.id);beginPlace(def,part);swapFootprint=null;}
  let schPlacementClicks=null;
  // Whether the definition being placed is new to the library: the first part of it brings it in, in the same edit.
  let bringing=false;
  const brings=()=>bringing&&!defs.has(pending.id);
  let heldDefs=null; // the library with it, for its ghost
  function placingDefs(){
    if(!brings())return defs;
    if(heldDefs?.of!==defs||!heldDefs.defs.has(pending.id))heldDefs={of:defs,defs:new Map([...defs,[pending.id,pending]])};
    return heldDefs.defs;
  }
  const prepareSchPlacement=()=>globalThis.WaffleSchPlace?null:globalThis.WaffleLazy?.need("WaffleSchPlace");
  function beginPlace(def,other=null){
    if(isObsoleteDef(def)){info(obsoleteDefMessage(def));return false;}
    if(!mayStart())return false;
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
    useTool("place");focusCanvas();pending=def;bringing=!defs.has(def.id);focusedPart=other;single(null);syncTools();inspect();info("Click to place "+(other?.ref||def.name)+".[ {rotate-ccw} rotates.]");draw();
  }
  function placeDefinition(def,kind=doc().kind,close=false){
    if(!def&&!close)return false;
    if(isObsoleteDef(def)){info(obsoleteDefMessage(def));return false;}
    if(!A.geometries(def,kind)){info("This component has no "+(kind==="pcb"?"footprint":"symbol")+".");return false;}
    if(doc().kind!==kind){
      const target=kind==="pcb"?A.currentBoard(project,current):A.preferredDocument(project,kind,current);
      if(!target){if(!readFirst(kind,()=>placeDefinition(def,kind,close)))sayMissing(kind);return false;}
      selectDocument(target.id);
    }
    if(close&&dialog?.open)dialog.close();
    return beginPlace(defs.get(def.id)||def)!==false;
  }
  function locateDocumentItem(id){
    const owner=project.documents.find(d=>d.items.some(i=>i.id===id));
    if(owner&&owner.id!==current)selectDocument(owner.id);
    choose(id,true);
  }
  // New component: the symbol editor (schematic) or the IPC wizard (board); library-editor.js is the fallback.
  function newComponent(owner){const L=globalThis.WaffleLazy,ready=globalThis.WaffleSymbolEditor&&globalThis.WaffleLibrary?Promise.resolve():L?.modules?.().includes("WaffleLibrary")?L.need("WaffleLibrary"):null;if(!ready)return false;const board=libraryTarget==="pcb";dialog?.close();ready.then(()=>owner()&&workflow(board?"footprint-wizard":"component-new"),e=>info(e.message));return true;}
  function showLibrary(kind=null){
    const session=folder(),owner=PS.capture(navHost,{document:true});
    if(session && FUI().workflow(session,"library-catalogue",()=>{if(owner())showLibrary(kind);},info))return;
    if(dialog?.open){dialog.search.focus();return;}
    libraryTarget=kind||doc().kind;
    if(libraryTarget==="schematic")prepareSchPlacement()?.catch(()=>{});
    const newPart=()=>!owner()||newComponent(owner)||(globalThis.WaffleLibraryEditor||!globalThis.WaffleLazy?Promise.resolve(globalThis.WaffleLibraryEditor):WaffleLazy.need("WaffleLibraryEditor")).then(E=>owner()&&E.open({
      library:project.library,target:libraryTarget,commit:(def,place)=>{
        if(!owner()||!edit(()=>project.library.push(def),undefined,[{library:[def]}]))return;if(dialog?.open)dialog.search.value=def.name;renderLibrary();info(def.name+" added to the project library");
        return ()=>{
          if(place){dialog?.close();if(swapFootprint)placeLinked(def);else beginPlace(def);}
          else dialog?.search.focus();
        };
      }
    }),e=>info(e.message));
    // The New menu: the four ways to make a component; Manage families… once the catalogue has the project's families.
    const commands=sh=>[{label:"New component…",run:newPart},{label:"Manage families…",enabled:!!sh.manage,run:()=>sh.manage()},
      {label:"Symbol wizard…",title:"Symbol from a datasheet pin table",run:()=>act("symbol-wizard")},{label:"IPC wizard…",title:"IPC-7351B footprint wizard",run:()=>act("footprint-wizard")}];
    WaffleLazy.need("WaffleCatalogue").then(()=>{
      if(!owner()||dialog?.open)return;
      dialog=WaffleCatalogue.open({commands,onCancel:()=>{swapFootprint=null;},onSearch:renderLibrary});
      renderLibrary();
    },()=>info("The component library could not be loaded."));
  }
  function renderLibrary(){
    const C=globalThis.WaffleCatalogue,target=libraryTarget||doc().kind;
    if(!C||!dialog?.open)return;
    const pool=project.library.filter(d=>!d.mirrorOf&&A.geometries(d,target));
    C.render(dialog.list,{owner:project,pool,query:dialog.search.value,target,ids:new Set(project.library.map(d=>d.id)),footprints:target==="pcb"&&!!swapFootprint,key:"dialog",onChange:renderLibrary,manage:{currentProject:()=>project,edit,info},
      onPick:choice=>{const def=defs.get(choice.id);if(isObsoleteDef(def)){info(obsoleteDefMessage(def));return;}if(!A.geometries(def,target)){renderLibrary();return;}dialog.close();if(swapFootprint)placeLinked(def);else beginPlace(def);}});
  }
  const fileUI=()=>WaffleLazy.need("WaffleEditorFiles");
  const fileDialog=(method,args)=>globalThis.WaffleEditorFiles?WaffleEditorFiles[method](...args):fileUI().then(ui=>ui[method](...args));
  const report=(...args)=>fileDialog("report",args),promptValue=(...args)=>fileDialog("promptValue",args);
  // (The name dialog checks, just before it adds, that the project is still the one it was opened for.)
  function addDocument(kind){
    const held=PS.holdDraft(navHost);
    const open=ui=>{if(held()===activeEntry)ui.addDocument(kind,navHost,added=>{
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
        settle();resetHistory();leaveFolder();setFileSession({});if(!hasOtherNativeBindings())globalThis.WaffleHost?.clearProjectPath?.();importSessionChanged();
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
    const show=ui=>{
      if(d!==doc())return;
      const current=PS.capture(navHost,{document:true,revision:true});
      ui.perimeter(d,{project,apply(points){
        if(current()&&edit(()=>{d.outline=points;delete d.boardShape;},undefined,[{doc:d,items:[],fields:["outline","boardShape"]}]))fit();
      }});
    };
    if(globalThis.WaffleBoardShapeUI)show(WaffleBoardShapeUI);
    else globalThis.WaffleLazy?.need("WaffleBoardShapeUI").then(show,e=>info(e.message));
  }
  // Every switch to another project is one leave-project transaction (shell/project-io-staging/leave-project.js): editor tabs,
  // notes, notebook editors, foreign drafts, then this prompt, asked in order and again just before the commit.
  async function projectPrompt({dirty}) {
    const current = PS.capture(navHost), ui = await fileUI();
    return current() && ui.confirmReplace({name:project.name || "Untitled", dirty, isDirty,
      save:() => current() && save({all:true})});
  }
  const leave=(o={})=>{if(o.reason!=="mirror")settle();return globalThis.WaffleLeaveProject.begin(navHost,{prompt:projectPrompt,...o});};
  const targetDocId=(p,o)=>(o.workspaceMirror&&o.document)||(!o.starter&&A.preferredDocument(p,"pcb")?.id)||p.documents[0].id;
  // A project in a new autosave slot is written there once, also when it opens clean: Reopen last project finds it.
  function newAutosaveSlot(p){globalThis.WaffleAutosave?.detach?.(p);autosaveAsked=true;}
  // The commit of replaceProject, in one task after the transaction's last check. mirror: the same project again.
  function switchProject(p,o,mirror){
    if(!mirror){settle();closeSplit(true,!!o.closeProject);}
    const wasStarter=starter;
    if(!wasStarter&&!o.workspaceMirror&&!o.closeProject)checkpoint();
    const H=globalThis.WaffleHost;
    leaveFolder();
    if((o.copy||fileSession.imported||o.importFileSession)&&!hasOtherNativeBindings())H?.clearProjectPath?.();
    if(o.copy)newAutosaveSlot(p);
    if(o.copy||folder()||fileSession.imported||o.importFileSession)setFileSession(o.importFileSession||{});
    // Close Project or replacing Starter: drop any prior Undo journal and start from a clean baseline.
    if(o.closeProject||wasStarter)resetHistory();
    showProject(p,targetDocId(p,o),{quiet:o.dirty===false||!!o.starter,same:mirror,sameRevision:mirror&&!!o.sameRevision,nextStarter:!!o.starter});
    importSessionChanged();
    notifyGitBindingChanged(false);
  }
  function attachNewProject(p,o={}){
    const replacingStarter=workspaceProjects.length===1&&starter&&!o.forceNewSlot;
    if(replacingStarter){switchProject(p,o,false);return;}
    const docId=targetDocId(p,o),quiet=o.dirty===false||!!o.starter;
    const nextEntry=makeProjectEntry(p,docId,{starter:!!o.starter,dirty:!quiet,fileSession:o.importFileSession||{}});
    enterNewProjectEntry(nextEntry,{verifiedProject:o.verifiedProject||null});
    if(o.copy||!o.keepAutosave)newAutosaveSlot(p);
    if((o.copy||o.importFileSession)&&!hasOtherNativeBindings())globalThis.WaffleHost?.clearProjectPath?.();
    showProject(p,docId,{deferFit:!!o.deferFit,quiet,nextStarter:!!o.starter});
    importSessionChanged();
    notifyGitBindingChanged(false);
  }
  const boxOf=(a,b)=>[Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[0],b[0]),Math.max(a[1],b[1])];
  const pastePoint=p=>touchFree()?p:p.map(v=>A.snap(v,A.snapStep(doc())));
  // The document a pane shows and how it is drawn there. Of the active pane: opts, the picking options where asked.
  const paneDoc=q=>q===activePane?doc():docById(q.docId);
  const paneOpts=(q,opts=lineOpts)=>q===activePane?opts():{hidden:q.state.hidden,layer:q.state.layer,layerMode:q.state.layerMode};
  function selectable(i,opts=lineOpts(),q=activePane){return q.view.selectable(i,paneDoc(q),opts,defs)&&(q!==activePane||!pcbEdit||pcbEdit.selectable(i));}
  // What picking these objects selects: each with its whole union and group, less what the filter or a hidden layer
  // keeps out. Every route that picks by place asks it; navHost.select takes the ids as given.
  // allowed: what may be picked, where the 2D view does not decide it (the 3D view has layers of its own).
  function picked(items,allowed,q=activePane){
    const opts=paneOpts(q),may=allowed||(i=>selectable(i,opts,q)),hits=[].concat(items??[]).filter(i=>may(i));
    if(!pcbEdit||!hits.some(i=>i.groupId||i.unionId))return hits.map(i=>i.id);
    return pcbEdit.mates(paneDoc(q),hits).filter(i=>may(i)).map(i=>i.id);
  }
  // The object a pick at p takes: one the filter keeps out never hides what is under it.
  const pickOpts=()=>({...lineOpts(),only:i=>!pcbEdit||pcbEdit.selectable(i)});
  const pickAt=p=>view.hit(doc(),defs,p,pickOpts());
  const gripRadius=()=>6/view.scale(); // of a wire's end
  // What a press at p with Select takes in a pane: {item, ids: all that picking it selects, text: when it is a part's
  // text}, or null where nothing is. The editor acts on it (pointerDown); an overlay there asks it first
  // (WaffleNavCommon.press). The end of the selected wire comes before what it ends on.
  function pressTakes(p,e,q=activePane){
    const d=paneDoc(q),opts=paneOpts(q,pickOpts),touch=e.pointerType==="touch";
    const wire=q===activePane&&!pcb()&&!e.shiftKey&&selectedIds.size===1?active():null;
    if(WaffleWireEdit.endpointAt(wire,p,gripRadius())!==null)return {item:wire,ids:[wire.id]};
    // Altium: a press on a part's Designator, Comment or visible parameter takes that text, not the part
    // (unless the part is one of several selected objects, which then move together).
    const text=!e.shiftKey&&!touch?textAt(p,q):null;
    if(text&&!(selectedIds.size>1&&selectedIds.has(text.item.id)))return {item:text.item,ids:[text.item.id],text};
    // A finger that starts on any selected object under it moves the selection (docs/design-system.md, Touch).
    const list=touch&&selectedIds.size?hitList(q.view,d,p,opts):null;
    const item=list?list.find(i=>selectedIds.has(i.id))||list[0]:q.view.hit(d,defs,p,opts),ids=picked(item,null,q);
    return ids.length?{item,ids}:null;
  }
  function pruneSelection(){const opts=lineOpts();assignSelection(doc().items.filter(i=>selectedIds.has(i.id)&&selectable(i,opts)).map(i=>i.id),selected,true);}
  // (The selected objects by id, not by a pass over the document: a nudge costs what it moves. Inside an edit the
  // journal's index waits for the edit, so a caller there looks them up before it: nudgeSelection.)
  function makeTranslation(frameOnly=false,detach=false,items=selectedItems()){
    return WaffleEditSelection.translation(doc(),defs,items,
      {frameOnly,detach,query:b=>view.query(doc(),defs,b)});
  }
  // The meanders of tracks moved as they are go along (moves: Waffle.moveMeanders). Null when there are none, else with the number that lost its tuning.
  function carryMeanders(moves){
    const r=pcb()?A.moveMeanders(doc(),moves):null;
    if(r?.dropped)info(A.lostMeanders(r.dropped));
    return r;
  }
  // What a move says when locked objects stayed or went along (kept: Waffle.locks.group).
  const movedText=(n,kept,meanders,done)=>[(done||n+(n===1?" object moved":" objects moved"))+kept+".",A.lostMeanders(meanders?.dropped)].filter(Boolean).join(" ");
  // What a wire finish that set a part into a wire says: it returns the part with the wires it cut.
  const insertedText=changed=>{const part=changed.find(i=>i.kind==="part");return part?(part.ref||"The part")+" inserted into the wire.":"";};
  // The objects (the selected ones) an edit of them together changes, with what it says of the locked ones it leaves. Null, said why, when it changes none.
  const unlocked=(ids=selectedIds,options)=>pcbEdit?pcbEdit.unlocked(ids,options):{items:selectedItems(new Set(ids)),held:[],blame:"",kept:""};
  // onward: on a sheet, a step that would land on another net goes on to the next free grid point.
  const NUDGE_ONWARD=8;
  function nudgeSelection(dx,dy,onward=false){
    const free=unlocked();if(!free)return;
    const d=doc(),t=makeTranslation(false,false,free.items),beforePolys=schSnapshot(d,t.affected),ahead=[dx,dy].map(v=>Math.sign(v)*d.grid);
    // A loose two-pin part that reaches a wire in line is inserted, as by a drop. One already connected would join nets.
    const WE=globalThis.WaffleWireEdit,loose=onward&&t.affected.length===1&&!!WE?.loose(d,defs,t.affected[0]);
    let on=0,insert=false,why="";
    const go=()=>{t.apply(dx+on*ahead[0],dy+on*ahead[1]);why=t.conflict();};
    go();
    const near=why;
    if(onward&&t.landed){
      insert=loose&&!t.conflict({joins:true})&&WE.inserts(d,defs,t.affected,beforePolys);
      if(insert)why="";else while(why&&on<NUDGE_ONWARD){on++;go();}
    }
    t.restore();
    if(why){info("Not moved: "+near+"."+free.blame+" Edit › Move without wires leaves the wires behind.");return;}
    let moved=[],inserted="",meanders;
    if(edit(()=>{t.settle();t.finish();meanders=carryMeanders(t.affected.map(i=>[i.id,dx,dy]));const schAuto=schWireFinish(d,t.affected,insert,beforePolys);inserted=insertedText(schAuto);moved=[...t.affected,...schAuto,...followDesignators(t.affected.filter(i=>i.kind==="part").map(i=>i.id))];},undefined,()=>moved)===false)return;
    const kept=free.kept;
    if(kept)info(movedText(free.items.length,kept,meanders));
    if(inserted)info(inserted+kept);
    if(on)info("Moved on "+on+(on===1?" grid point":" grid points")+" to the next free place: before it, "+near+"."+kept);
  }
  // What smart guides read at the start of a drag: the selected objects in list order (by the journal's places for
  // them) and the objects near the view (the spatial index), not the whole list; nothing when the journal
  // cannot place them all.
  function guideSources(){
    const d=doc(),items=drag.items.slice(),at=new Map();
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
      unlocked,query:b=>view.query(doc(),defs,b),followDesignators,boardStep});
  }
  // What a deletion or a cut takes ({items, kept}), or null when a lock or a linked channel stops it, which says so.
  function deletable(how){
    const free=selectedIds.size>0&&unlocked();
    return free&&!(!pcb()&&globalThis.WaffleSchChannels?.guardDelete?.(doc(),free,how))?free:null;
  }
  // Returns whether objects went: a lock, a linked channel or a read-only document keeps them.
  function deleteSelection(){
    const free=deletable();if(!free)return false;
    const d=doc(),targets=free.items;
    const ids=new Set(targets.map(i=>i.id)),left=[...selectedIds].filter(id=>!ids.has(id));
    let touched;
    const gone=edit(()=>{
      ({touched}=WaffleEditSelection.remove(project,d,defs,targets,{query:b=>view.query(d,defs,b),invalidate:xs=>invalidateViews(d,xs)}));
      assignSelection(left);
    },undefined,()=>touched)!==false;
    if(gone&&free.kept)info(targets.length+(targets.length===1?" object deleted":" objects deleted")+free.kept);
    return gone;
  }
  function storeSelection(copy,cut){
    if(!copy)return;
    const explicit=copy.items.filter(item=>!A.isImplicitWire?.(item)||selectedIds.has(item.id));
    const free=cut?A.locks.group(selectedItems()):null,taken=new Set(free?.items.map(i=>i.id));
    if(cut && (copy.doc!==current || taken.size!==explicit.length || explicit.some(item=>!taken.has(item.id))))
      throw Error("Selection changed. Cut again to remove the selected objects.");
    if(cut && !deleteSelection())return;
    clipboard=copy;syncTools();
    info(explicit.length+(explicit.length===1?" object":" objects")+(cut?" cut"+free.kept:" copied"));
    return copy;
  }
  function placePlan(plan){
    if(!plan)return;
    if(!mayStart())throw Error(said);
    const at=pointer,refreshProperties=tool!=="select"||selectedIds.size||fieldSel;
    resetTools();single(null);paste=plan;pointer=at;useTool("paste");
    if(document.activeElement!==canvas)focusCanvas();
    syncTools();if(refreshProperties)inspect();drawPointer();
  }
  function beginPaste(clip,message){
    if(!clip)return;
    try{
      const pending=WaffleEditSelection.demand(clip);
      if(pending){waitForAction("paste",pending,()=>beginPaste(clip,message));return;}
      const plan=WaffleEditSelection.prepare(project,doc(),clip,defs);
      placePlan(plan);
      const count=plan.items.filter(i=>!A.isImplicitWire?.(i)).length||plan.items.length;
      info(message||"Click to place "+count+(count===1?" object.":" objects."));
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
  globalThis.addEventListener?.("atrium-pcb-appearance",()=>{const bar=$("layer-tabs");if(bar)bar.dataset.layers="";syncTools();inspect();for(const p of panes)p.version++;draw();});
  // Theme and appearance changes repaint every pane, not just the active one.
  globalThis.addEventListener?.("atrium-theme",()=>{for(const p of panes)p.version++;draw();});
  let shortcutTitlesPending=false,shownKeys=WaffleKeymap.revision;
  globalThis.WaffleKeymap?.onChange?.(()=>{
    if(shortcutTitlesPending)return;
    shortcutTitlesPending=true;
    queueMicrotask(()=>{
      shortcutTitlesPending=false;
      syncSplitTitles(true);syncToolTitles(true);syncUnits();syncUnsavedTitle();pcbEdit?.sync?.();
      // A lazy module's command changes no key that Properties names, so what is shown can stand.
      const keys=WaffleKeymap.revision;inspect(keys===shownKeys);shownKeys=keys;
    });
  });
  const isCopperLayer=k=>WaffleLayers.index(k)>=0;
  const firstCopper=()=>currentLayers().find(k=>!hidden.has(k))||"";
  function ensureCopperLayer(){
    if(only2D())return false;
    if(isCopperLayer(layer)&&!hidden.has(layer))return true;
    const next=firstCopper();
    if(!next){info("Show a copper layer first.");return false;}
    showLayer(next);
    return true;
  }
  // Copper-only tools can't stay armed on a non-signal layer: Route becomes Place Line there (Multi has
  // nothing to draw on, so Select), and diff pairs and vias go back to Select. Returns the action to run
  // once the layer change has been drawn.
  function leaveCopperTool(v){
    if(isCopperLayer(v)||!["route","route-diffpair","via"].includes(tool))return "";
    const line=tool==="route"&&v&&v!=="Multi",via=tool==="via";
    setTool("select");
    if(via)info("Via placement ended: "+WaffleLayers.name(v)+" is not a copper layer.");
    return line?"pcb-line":"";
  }
  // Makes a layer the active one and says so. (A document or a project shown brings its own layer, and says that.)
  function showLayer(v){if(v!==layer){layer=v;navEmit("layer",layer);}}
  function setActiveLayer(v){
    if(routeSession){
      if(v===layer)return;
      if(!isCopperLayer(v)){info("Routing stays on copper layers.");return;}
      routerLayer(v);return;
    }
    if(v===layer&&!hidden.has(v))return;
    if(chain.length)settleTool();
    showLayer(v);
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
      // user never asked for, so end the route instead and say why.
      if(routeSession){finishRoute();info("Route ended because its layer was hidden.");}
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
      return "";
    }
    if(!pcb())globalThis.WaffleSchChannels?.captureBaselines?.(doc());
    checkpoint();
    const made=pcb()?{id:uid(),kind:"track",points:chain,width:routeWidth,layer,net:routeNet}:{id:uid(),kind:"wire",points:chain};
    doc().items.push(made);
    // (A wire may gain junctions where it meets others: they are added with it.)
    const added={doc:doc(),items:[made,...(pcb()?[]:schWireFinish(doc(),[made]))]};
    chSettle();
    chain=[];routeNet="";
    if(wireAtCursor){const at=pointer;resetTools();pointer=at;}
    change({touched:added});
    return info(pcb()?"Track placed":"Wire placed");
  }
  function clickTool(p,opts){
    panelAct=null;   // a typed point is the tool's own
    const own=liveTools.find(t=>t.enter&&(t.tool?t.tool===tool:t.live()));if(own)return own.enter(p);
    if(tool==="pick-point"){const r=pickResolve;pickResolve=null;setTool("select");r?.(p);return;}
    if(tool==="sch-place"){Promise.resolve(globalThis.WaffleSchObjects?.click(p)).catch(e=>info(e.message));return;}
    if(tool.startsWith?.("length-tune")){lengthClick(p);return;}
    if(tool==="measure"){
      if(!measureStart || measureEnd){measureStart=p;measureEnd=null;info("Click the second measurement point.");}
      else {measureEnd=p;info(measureText(measureStart,measureEnd));}
      draw();return;
    }
    if(tool==="move-object"){
      if(drag?.sticky){moveDrag(pointer||p,view.worldToScreen(pointer||p));dropSticky();return;}
      if(!movingObject){
        const item=view.hit(doc(),defs,pointer||p,lineOpts());if(!item)return;
        if(!pcb()){
          if(pcbEdit&&!pcbEdit.guardLocked([item.id],"Move"))return;
          choose(item.id);beginStickyMove(item,pointer||p,{detach:true});info("Move without wires: click to place. Escape cancels the move.");return;
        }
        if(pcbEdit&&!pcbEdit.guardLocked([item.id],"Move",()=>{movingObject={item,anchor:p};ghostAngle=item.angle||0;choose(item.id);draw();}))return;
        movingObject={item,anchor:p};ghostAngle=item.angle||0;choose(item.id);
        info("Move without tracks: click to place. Escape cancels the move.");draw();return;
      }
      const item=movingObject.item,delta=p.map((n,i)=>n-movingObject.anchor[i]);
      if(delta.some(n=>n!==0) || pcbEdit?.state.held){
        let held;edit(()=>{held=pcbEdit?.commitHeld([item.id]);A.moveItem(item,...delta);carryMeanders([[item.id,...delta]]);},undefined,()=>[{doc:doc(),items:[item]},...held||[]]);
      }
      setTool("select");choose(item.id);return;
    }
    if(tool==="paste"&&paste){
      const placed=paste,held=pcb()&&pcbEdit?.state.held;
      // (On a sheet, pasted wires get their junctions and a pasted part splits the wire it lands on.)
      let ids,wired=[],turned=[];
      if(!edit(()=>{ids=placed.commit(p);const d=doc();turned=held?pcbEdit.commitHeld(ids,p):[];if(!pcb()){const idSet=new Set(ids);wired=schWireFinish(d,d.items.filter(i=>idSet.has(i.id)),true);}resetTools();assignSelection(ids);},undefined,()=>[...globalThis.WafflePastePlan?.touched(doc(),ids,placed,wired)||[],...turned]))return;
      const again=placed.again?.(),count=placed.items.filter(i=>!A.isImplicitWire?.(i)).length||placed.items.length;
      if(again){paste=again;if(held)pcbEdit.reset(held);pointer=p;useTool("paste");syncTools();draw();info("Stamped "+count+(count===1?" object":" objects")+". Click for another; Escape or right-click ends.");return;}
      info(count+" placed");return;
    }
    if(tool==="split-wire"||tool==="junction"){
      const plan=WaffleWireEdit.place(doc(),tool,p,5/view.scale(),bounds=>view.query(doc(),defs,bounds),defs);
      let made;if(plan.changed)edit(()=>{made=plan.apply();},undefined,()=>made);info(plan.message);return;
    }
    if(pcb()&&(routing()||tool==="via")&&!layer){info("Show a copper layer to route or place a via.");return;}
    if(tool==="place"&&pending){if(schPlacementClicks){schPlacementClicks.push({at:p,angle:ghostAngle,amend:!!opts?.amend});return;}if(focusedPart&&doc().items.some(i=>i.kind==="part"&&i.ref===focusedPart.ref)){info(focusedPart.ref+" already exists on this board.");return;}if(!pcb())globalThis.WaffleSchChannels?.captureBaselines?.(doc());const before=snapshot(),brought=brings()?[pending]:null;if(brought){project.library.push(pending);refreshDefs(true);}const part=A.instantiate(project,pending,p,ghostAngle,focusedPart),repeat=repeatsPlacing();if(repeat)repeat.decorate(part,pending,project,doc());else if(!pcb()&&!focusedPart&&(A.unitCount(pending)||1)>1)part.unit=1;
      if(pcb()&&focusedPart){const sd=project.documents.find(d=>d.items.includes(focusedPart));if(sd){const n=globalThis.WaffleHierarchy?WaffleHierarchy.sheetNets(project,sd,defs):A.connectivity(sd,defs);for(const pad of A.pins(part,pending,"pcb"))part.pinNets[pad.number]=n.byPin.get(focusedPart.id+"/"+pad.number)||"";}}
      doc().items.push(part);const wired=schWireFinish(doc(),[part],true),placed={doc:doc(),items:[part,...wired],library:brought||pcb()&&pcbEdit?.commitHeld([part.id])[0]?.library||false};if(rejectLocked(before,placed))return;checkpoint(before,undefined,undefined,!!opts?.amend);chSettle();if(repeat){change({touched:placed});const placedLabel=A.gateLabel?A.gateLabel(part,pending).ref:part.ref,nextGhost=repeat.ghostPart(pending,project,doc()),nextLabel=A.gateLabel?A.gateLabel({...nextGhost,def:pending.id},pending).ref:nextGhost.ref;info(placedLabel+" placed. Click to place "+nextLabel+".[ {tool-properties} edits it.] Escape or right-click ends.");return;}resetTools();single(part.id);change({touched:placed});info((!pcb()&&A.gateLabel?A.gateLabel(part,pending).ref:part.ref)+" placed");}
    else if(routeArm)routeArm.anchor??={point:pointer||p,revision,layer};
    else if(useRouter())routerClick(p);
    else if(tool==="route"){const n=netAt(p);if(chain.length){if(pcb()&&n.net&&routeNet&&routeNet!==n.net){info("This terminal belongs to "+n.net+".");return;}if(!routeNet&&pcb())routeNet=n.net;
      const a=chain.at(-1);if(A.same(a,p)){commitRoute();return;}chain.push(...routePath(a,p).slice(1));routeStops.push(chain.length);if(n.hit)commitRoute();else draw();}
      else {chain=[p];routeStops=[1];if(pcb()&&n.net)routeNet=n.net;info("Click[ or {place-at-pointer}] adds a corner.[ {route-bend} changes the corner direction.][ {route-back} removes the last corner.] Escape finishes the placed path.");draw();}}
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
          const textLayer=board?(layer==="Bottom"?"Bottom silk":layer&&layer!=="Multi"&&!isCopperLayer(layer)&&!/^keep-?out/i.test(layer)?layer:"Silk"):undefined;
          const made={id:uid(),kind:board?"label":"netlabel",x:p[0],y:p[1],text,...(board?{layer:textLayer,size:1}:{})};
          if(project!==owner||doc()!==target||!edit(()=>target.items.push(made),undefined,[made])||!board)return;
          if(hidden.delete(textLayer))globalThis.dispatchEvent(new Event("atrium-pcb-appearance"));
          info("Text placed on "+WaffleLayers.name(textLayer)+".");
        });
      };
      if(!board||!lazyRetry("place-board-text","WafflePCBText",prompt))prompt();
    }
  }
  // Interactive routing on boards. First click starts a session on the net under the cursor;
  // each click anchors, Ctrl+click auto-completes, Escape or right-click commits as one undo step.
  function routerClick(p){
    if(!routeSession){
      const F=WaffleRouteFeel,at=routeStart(p),from=pointer,o={net:at.net,layer,start:at.point,...routePrefs,...F.routeOptions(routePrefs.corner,routePrefs.mode)};
      if(routeFromNet&&!routeFromNet.includes(at.net)){info("Choose a pad or track of "+routeFromNet.join(" or ")+".");return;}
      if(routeCornerOverride)o.corner=routeCornerOverride;
      if(routeModeOverride)o.mode=routeModeOverride;
      if(routeWidthSet)o.width=routeWidth;
      try{
        const pair=tool==="route-diffpair";
        if(pair&&!globalThis.WaffleDiffPair)throw Error("Differential pair routing is unavailable in this build.");
        if(!pair&&corridorLost())return;
        // (Run again by resumeRoute: from the same copper on the same net, or not at all.)
        routeRead=authoredRevision;
        routeSession=F.restartable(()=>{
          layer=o.layer;const now=routeStart(p,from);
          if(!A.same(now.point,o.start)||now.net!==o.net)throw Error();
          Object.assign(o,{revision,project,unit:unit()});
          return pair?WaffleDiffPair.begin(doc(),defs,o):WaffleRouter.begin(doc(),defs,corridorHere()?{...o,corridor:corridorNow()?.points}:o);
        });
      }catch(e){routeSession=null;info(e.message);return;}
      routeCornerOverride=null;routeModeOverride=null;routePreview=routeSession.move(p);routeStatus();draw();return;
    }
    if(clickCtrl&&routeSession.complete){const r=routeSession.complete(p);routePointer=null;if(r?.done){finishRoute();return;}if(r?.ok){routePreview=routeSession.move(p);if(r.message)info(r.message);else routeStatus();}else info(r?.message||"Couldn't complete this connection automatically.");draw();return;}
    routePreview=routeSession.move(p);const r=routeSession.click();routePointer=null;
    if(r?.done)finishRoute();else{routeStatus();draw();}
  }
  // Altium starts a route from the pad or track under the cursor (route-feel.js start).
  function routeStart(p,at=pointer){return WaffleRouteFeel.start(p,{netAt,pointer:at,opts:lineOpts(),view,doc:doc(),defs});}
  // Places what the route has laid, as one undo step. Returns what was placed, "" with nothing laid.
  function finishRoute(){
    const touched=[];let s=routeSession,pre=routePreview,plan=s.commit(),lost="";
    // It read the copper it pushed when it began: after a change it is laid again on the board as it is.
    if(plan?.modify?.length&&routeRead!==authoredRevision){
      lost=resumeRoute();if(!routeSession)return lost;
      s=routeSession;pre=null;plan=s.commit();
    }
    const st=s.state||{};routeSession=null;routePreview=null;routePointer=null;
    if(st.mode)routePrefs.mode=st.mode;if(st.corner)routePrefs.corner=st.corner;
    if(!(plan&&(plan.add?.length||plan.modify?.length||plan.remove?.length))){draw();return "";}
    if(!edit(()=>WaffleRouter.apply(doc(),plan,touched),undefined,touched))return "";
    globalThis.WaffleRouteFeel?.committed(plan,pre);plan.applied?.();
    const meta=plan.lengthP!=null?" · "+len(plan.lengthP)+" (skew "+len(Math.abs(plan.skew||0))+")":plan.length?" · "+len(plan.length):"";
    const bend=globalThis.WaffleRouteFeel?.bendNote([...plan.add||[],...touched]);
    const text=(plan.message||(tool==="route-diffpair"?"Differential pair placed":"Track placed")+meta)+(bend?" · "+bend:"");
    return info(lost?text+". Part of the route no longer fits: the board changed meanwhile.":text);
  }
  function dropRoute(){routeSession.cancel();routeSession=null;routePreview=null;routePointer=null;draw();return "";}
  // The document was read again with a route under way: the route goes on from the corners and vias laid so far.
  function resumeRoute(){
    const s=routeSession,was=layer;dropRoute();
    try{
      const {session,whole}=s.restart();
      routeSession=session;routeRead=authoredRevision;layer=session.state?.layer||layer;
      if(layer!==was)navEmit("layer",layer);
      return whole?"":info("The project changed in another window, and part of the route no longer fits. It goes on from the part that does.");
    }catch(e){layer=was;return e.message?info(e.message):info("Route cancelled: the project changed in another window.");}
  }
  function routeBack(){
    if(!routeSession.back()){dropRoute();return;}
    routePointer=null;const l=routeSession.state?.layer;if(l&&l!==layer){showLayer(l);syncTools();inspect();}draw();
  }
  function tunedCopper(){return (lengthSession||drag.session).copper(doc());}
  function dropTuning(){lengthSession.cancel();lengthSession=null;lengthPointer=null;draw();return info("Length tuning cancelled.");}
  function routerLayer(v){
    const r=routeSession.switchLayer(v);
    if(!r?.ok){info(r?.message||"Can't change layer here.");syncTools();return;}
    showLayer(v);routePointer=null;info(r.message||"Layer "+v);syncTools();inspect();draw();
  }
  function sayWidth(w){if(w===null)info("The bus width is fixed once it has left its start.");else if(Number.isFinite(w))info("Track width "+len(w));}
  let routeLine="";
  function routeStatus(){if(routePreview&&globalThis.WaffleRouteFeel)info(routeLine=WaffleRouteFeel.status(routePreview,len));}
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
    const build=(ui,target)=>ui.inspector(target,{doc:d,defs,project,edit,info,len,units:unit(),
      ui:{...inspectorHost.ui,actions:(...b)=>{const a=el("div",null,"inspect-actions");a.append(...b);return a;}},
      meanders:list,selectMeander:id=>{activeMeanderId=id;inspect();draw();},
      guard:(ids,label)=>!pcbEdit||pcbEdit.guardLocked(ids,label),
      startRetune:startMeanderRetune,
      select:ids=>{assignSelection(ids);inspect();syncTools();draw();},meanderId});
    if(globalThis.WaffleLengthUI)build(WaffleLengthUI,panel);else WaffleLazy.appendOnLoad("WaffleLengthUI",panel,build,info);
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
    if(!pcb()||!globalThis.WaffleLength||!mayStart())return;
    const d=doc(),def=WaffleLength.meanderById?.(d,meanderId);
    const lockedIds=def?WaffleLength.meanderItems(d,def).map(i=>i.id):[];
    if(pcbEdit&&lockedIds.length&&!pcbEdit.guardLocked(lockedIds,"Retune meander"))return;
    let sess;
    try{
      sess=WaffleLength.begin(d,defs,{meanderId,pair:kind==="pair"||kind==="skew",skew:kind==="skew",revision,project,unit:unit()});
    }catch(e){info(e.message);return;}
    resetTools();
    useTool(kind==="pair"?"length-tune-pair":kind==="skew"?"length-tune-skew":"length-tune");
    lengthSession=sess;lengthPointer=null;takeUp(liveTool());syncTools();inspect();draw();
    info("Move cursor to retune meander; click to commit[, {length-properties} for properties], Escape to cancel.");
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
    try{lengthSession=WaffleLength.begin(d,defs,{trackId:item.id,at,pair:tool!=="length-tune",skew:tool==="length-tune-skew",phase:tool==="length-tune-phase",revision,project,unit:unit(),...lengthPrefs});
      lengthPointer=null;takeUp(liveTool());updateTuning(at);draw();}
    catch(e){lengthSession=null;info(e.message);}
  }
  function lengthProperties(pr){
    // The dialog is modal: of several requests while its file loads, only the last opens it, and none once the tuning has ended.
    const session=lengthSession,request=lengthDialog={};
    WaffleLazy.need("WaffleLengthUI").then(ui=>{
      if(request!==lengthDialog||session!==lengthSession)return;
      ui.properties(pr,{unit:unit(),info,closed:()=>canvas.focus(),apply(values){
        if(session!==lengthSession)return;updateTuning(pointer);const r=session.set(values);if(r?.gauge?.text)info(r.gauge.text);draw();
      }});
    }).catch(e=>info(e.message));
  }
  function prewarmRouter(){if(useRouter()){
    globalThis.WaffleLazy?.need?.("WaffleRouteSuggest").catch(()=>{});
    if(!globalThis.WafflePower?.efficient?.())try{WaffleRouter.world(doc(),defs,{revision,project});}catch{}
  }}
  // Arm the real tool immediately. Only its first anchor is retained if the JS is still loading.
  function armRouter(){
    const L=globalThis.WaffleLazy;
    if(!L||L.has("WaffleRouter")){prewarmRouter();return;}
    const request=routeArm={anchor:null,steps:0,was:$("status").textContent};
    info("Loading…");
    L.need("WaffleRouter").then(()=>{
      if(routeArm!==request)return;
      routeArm=null;
      if(loadingStatus())info(request.was);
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
  // The tool ended while the router was still loading: nothing else will replace "Loading…".
  function dropRouteArm(){if(!routeArm)return;routeArm=null;if(!lazyWaiting.size&&loadingStatus())info("Ready");}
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
  const importTarget=()=>PS.capture(navHost,{document:true,revision:true});
  function pickInput(input,open){
    const reset=()=>{input.onchange=onFileInput;input.oncancel=null;};
    input.oncancel=reset;
    input.onchange=()=>{reset();open(Array.from(input.files));input.value="";};
    input.click();
  }
  function onFileInput(e){importFiles(e.target.files);e.target.value="";}
  async function openWebFiles(input,open){
    let handles;
    try{handles=await showOpenFilePicker({multiple:input.multiple});}
    catch(error){if(error.name!=="AbortError")pickInput(input,open);return;}
    const files=await Promise.all(handles.map(async handle=>
      Object.defineProperty(await handle.getFile(),"fileHandle",{value:handle})));
    return open(files);
  }
  let hostOpens=0,heldOpen=0;
  function openFilePicker(extensions){
    if(openBusy||webPicker)return;
    const source=$("file-input"), input=extensions?document.createElement("input"):source;
    const documentCurrent=importTarget(), open=files=>importFiles(files,{documentCurrent});
    if(extensions){input.type="file";input.multiple=true;input.accept=extensions.join(",");}
    if(globalThis.WaffleHost){
      // The first Open while the page is held is the host's own (Finder, Open Recent): only its refused or empty
      // answer ends the opening state, which the host has already settled. A later attempt's answer reports.
      const attempt=++hostOpens, owns=globalThis.__waffleOpeningProject===true&&!heldOpen;
      if(owns)heldOpen=attempt;
      const answered=()=>{if(heldOpen===attempt)heldOpen=0;};
      const none=error=>{answered();if(error&&attempt===hostOpens)info(error.message);if(owns)finishedOpening(false,{selected:false,error});};
      WaffleHost.open(extensions).then(files=>{if(!files?.length)return none();answered();return open(files);},none).catch(error=>info(error.message));
    }
    // The browser API rejects KiCad's underscore suffixes in a type filter. The
    // normal intake still validates selected formats after this multi-file chooser.
    else if(!extensions&&location.protocol!=="file:"&&globalThis.isSecureContext&&typeof showOpenFilePicker==="function")
      webPicker=openWebFiles(input,open).catch(error=>info(error.message)).finally(()=>{webPicker=null;});
    else pickInput(input,open);
  }
  async function importFiles(files,o={}){
    if(openBusy||!files?.length&&!o.directories?.length)return false;
    const selection=Array.from(files || []),documentCurrent=o.documentCurrent||importTarget();
    openBusy=true;
    // selected: the file reader ran, so the host hears how it ended, except for a selection without files.
    let opened=false,selected=false;
    // Something is opening: the start page waiting on a chooser closes now (start-page.js).
    try{globalThis.dispatchEvent?.(new CustomEvent("atrium-opening",{detail:{into:!!o.into}}));}catch{}
    try{
      if(!o.directories?.length&&selection.length&&selection.every(f=>/\.(stackup|rul)$/i.test(f?.name||""))){
        if(selection.length!==1){info("Open one .stackup or .RUL file at a time.");return false;}
        const session=folder();
        if(session)await FUI().readFirst(session,"pcb");
        if(!documentCurrent())return false;
        const file=selection[0],isStackup=/\.stackup$/i.test(file.name);
        const board=A.currentBoard(project,current);
        if(!board){info("Open a PCB document to import "+file.name+".");return false;}
        if(board.id!==current)selectDocument(board.id);
        const action=isStackup?"import-stackup":"import-rules",owner=PS.capture(navHost,{document:true});
        const wf=globalThis.WaffleEditorWorkflows&&(isStackup?globalThis.WaffleAltiumStackup&&globalThis.WaffleStackupUI&&globalThis.WaffleImpedance&&globalThis.WaffleRigidFlex:globalThis.WaffleRulesEditor)
          ? WaffleEditorWorkflows
          : await WaffleLazy.need(isStackup?["WaffleEditorWorkflows","WaffleAltiumStackup","WaffleStackupUI","WaffleImpedance","WaffleRigidFlex"]:["WaffleEditorWorkflows","WaffleRulesEditor"]).then(()=>WaffleEditorWorkflows);
        if(!owner())return false;
        return opened=await (isStackup?wf.importStackup:wf.importRules)(workflowContext(action),file);
      }
      const ui=await fileUI();
      selected=true;
      opened=await ui.open(selection,{...o,documentCurrent},{host:navHost,info,folderUI,folderContext,context:workflowContext,leave,adopt,fitOpened});
      selected=selection.length>0;
      return opened;
    }
    finally{openBusy=false;finishedOpening(opened,{selected});}
    function adopt({after,newDoc,openLib,libraryTarget:target},imported){
      settle();
      const session=folder();
      if(session&&(openLib||o.into)){
        FUI().mergeImported(session,after,navHost);
        if(openLib)libraryTarget=target;else selectDocument(newDoc);
        return;
      }
      if(!openLib&&!o.into){
        const replacingStarter=workspaceProjects.length===1&&starter;
        if(replacingStarter){
          resetHistory();leaveFolder();setFileSession(imported||{});
        }else{
          const nextEntry=makeProjectEntry(after,newDoc,{starter:false,fileSession:imported||{}});
          enterNewProjectEntry(nextEntry);
          globalThis.WaffleAutosave?.detach?.(after);
        }
        showProject(after,newDoc,{deferFit:true});if(!imported)importSessionChanged();
        notifyGitBindingChanged(false);
        // The views show the adopted project when adopt returns, as replaceProject's do when it settles: the
        // reader then shows the Import Report and closes the new project's tabs (import-reports.js showImport)
        // in this task, before a frame could paint them.
        flushChrome();
        return;
      }
      checkpoint();
      project=after;
      if(!openLib&&newDoc!==current)selectDocument(newDoc,true);else change();
      if(openLib){libraryTarget=target;const d=A.preferredDocument(project,target,current);if(d&&d.id!==current)selectDocument(d.id);}
    }
  }
  // Layer names that no layer has, told once when a project opens.
  const layersTold=new WeakSet();
  function tellLayers(){
    const owner=project,ctx=navHost.messageContext(),notes=layersTold.has(owner)?[]:WaffleLayers.unknownNotes(owner);
    layersTold.add(owner);
    if(notes.length)WaffleLazy.need("WaffleMessages").then(M=>{if(project===owner)M.show(ctx,{title:"Layers",group:"Layers",messages:notes.map(text=>({class:"Warning",source:"Layers",text}))});},e=>info(e.message));
  }
  // same: the same project again (a workspace window's mirror refresh, a save reopening its folder); open
  // document views stay (doc-views.js). clean: a folder's saved project. quiet: a project that opens without
  // unsaved changes (the Starter, a copy opened clean). Each is announced as shown (SHOWN), not as an edit.
  // sameRevision: the design is as it was, only its copper refilled, as a refill in this window leaves it.
  function showProject(p,id,{deferFit=false,clean=false,quiet=false,same=false,sameRevision=false,nextStarter=false}={}){
    const oldProject=project, oldCurrent=current, replacement=p!==project, replaced=replacement&&!same?undefined:{sameProject:true};
    // (Before the modules let go of the old project, so that what ends is named.)
    if(oldProject&&(!replaced||id!==oldCurrent||holdsObjects()))dropLive(replaced?undefined:"another project was opened");
    project=p;current=id;starter=!!nextStarter;dropForms();if(activeEntry){activeEntry.project=p;activeEntry.current=id;activeEntry.starter=starter;if(replacement){activeEntry.defs=null;activeEntry.defsKey=null;activeEntry.defsOuter=undefined;if(!same){activeEntry.tabState={split:null};activeEntry.newProjectEpoch();}}}
    if(replacement){
      globalThis.WafflePCBLayerBar?.release($("layer-tabs"));
      if(oldProject&&!workspaceProjects.some(e=>e.project===oldProject))evictProjectViews(oldProject);
    }
    if(replacement&&oldProject&&!history.length&&!future.length)workspace.clearProjectCacheIfUnused(oldProject);
    if(clean||quiet)dirtyState(false,starter);
    globalThis.WaffleBoardEdit?.followDimensions(p);
    navEmit("replace",replaced);documentViews.clear();globalThis.WaffleMessages?.clear?.(null,{replacement});
    // (The same document again keeps what is selected in it, and so what is being typed for it.)
    const kept=replaced&&id===oldCurrent?selectedIds:null;assignSelection(kept?.size?doc().items.filter(i=>kept.has(i.id)).map(i=>i.id):[],selected);
    if(replacement&&!same)tellLayers();
    hidden=new Set();highlight="";schematicNetHighlight=null;resetTools(id===oldCurrent?replaced:undefined);
    if(clean){revision++;refreshDefs(true);refresh();announceChange(SHOWN);}
    else change({derived:quiet,shown:true,sameRevision});
    globalThis.WaffleExtensions?.notify("activeDocumentChanged");
    if(!deferFit)fit();
  }
  function save(o={}){
    if(folderAdoption)return Promise.resolve(false);
    const mirror=mirrorWorkspace(), session=fileSession, documentId=current;
    if(mirror&&o.as)return inMainWindow("save-as");
    const pending=session.imported;
    if(pending)o={...o,anchor:o.anchor||document.activeElement};
    const fail=error=>{info(error.message);return false;}, commit=commitFields();
    if(drag?.before)info("Saving when the move ends.");
    const write=()=>afterWorkspaceGesture(()=>{
      if(folderAdoption||fileSession!==session||mirror&&current!==documentId)return false;
      if(mirror)return forwardMirror("save",{all:o.all===true});
      // A first save and Save As reopen the project from where it was written.
      if(!folder()||o.as)settleTool();
      const target=docById(documentId), whole=o.all||o.as||!folder(), owner=project;
      if(!target)return false;
      const commitSave=()=>fileSession===session&&project===owner&&docById(documentId)===target&&saveCommitted(o,pending,documentId);
      const copper=globalThis.WafflePolygonPour?.live?.pendingSave?.(whole||o.only?undefined:target,o.only);
      if(copper){info("Updating copper pours…");return copper.then(commitSave,fail);}
      return commitSave();
    });
    return commit?commit.then(ok=>ok&&write(),fail):write();
  }
  // The field with the keyboard commits, and the values still being worked out: a promise of whether all did, or
  // nothing when none was waiting. The drawing keeps the keyboard.
  function commitFields(){
    const field=document.activeElement,numeric=globalThis.WaffleNumericFields;
    if(field?.tagName!=="CANVAS")field?.blur?.();
    const commit=field?.waffleNumericWaiting?WaffleLazy.need("WaffleNumericFields").then(ui=>ui.commitField(field)):
      numeric?.draft?.(field)?numeric.commitField(field):null;
    const rest=()=>globalThis.WaffleLazy?.finishNumericEdits?.(navHost);
    return commit?commit.then(ok=>ok&&(rest()||true)):rest();
  }
  function saveCommitted(o,pending,documentId){
    // A refused direct edit may still be waiting for change() to restore the snapshot.
    if(lockRevert?.project===project&&revisionBlocked())return false;
    if(folder()?.standalone && o.as)return folder().standalone.copyOriginal();
    const context=()=>folderContext(documentId);
    if(folder()&&!o.as)return FUI().save(folder(),context(),o);
    if(pending){
      return fileUI().then(ui=>pending.current()&&ui.saveImported(pending,o,{
        host:navHost,folderUI,folderContext:context,clean:()=>dirtyState(false)}));
    }
    const owner=PS.capture(navHost);
    return folderUI().then(ui=>owner()&&ui.create(context(),{download:o.download})).catch(e=>{info(e.message);return false;});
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
    if(session){
      const current=PS.capture(navHost,{document:true});
      if(FUI().workflow(session,a,()=>{if(current())workflow(a);},info))return;
    }
    if(lazyRetry(a,"WaffleEditorWorkflows",()=>workflow(a)))return;
    pcbEdit?.beforeOutput?.(a);
    const selectBoard=()=>{
      if(pcb())return true;
      const board=A.currentBoard(project,current);
      if(!board){info("Open a board layout first.");return false;}
      selectDocument(board.id);return true;
    };
    return globalThis.WaffleEditorWorkflows?.open(a,{selectBoard,info,context:live=>workflowContext(a,live),retry:name=>lazyRetry(a,name,()=>workflow(a))});
  }
  function workflowContext(action,live=false){
    document.querySelectorAll(".project-tools[open]").forEach(e=>e.open=false);
    if(action!=="messages"&&action!=="library-panel")endTool();   // (they only show a panel)
    const session=folder(), apply=session&&(action==="eco"||action==="eco-reverse"||action.startsWith("annotate"))?(...args)=>FUI().atomicEdit(session,()=>edit(...args)):edit;
    // The Rules tab checks its original board even when another canvas is active.
    const target=PS.command(navHost,{edit:apply,live,document:action!=="rules"&&action!=="import-rules"});
    // Showing an item or arming a part follows the person to another tab of the project and draft that asked: the
    // Library panel outlives a change of document, and select opens the document the item is in.
    const front=PS.command(navHost,{live:true});
    return Object.assign(target,{refresh,revision:()=>revision,folderProject:session,
      exportBinaryCopy:WaffleIO.exportBinaryCopy,
      onBinaryCopySaved:saved=>{
        const at=typeof saved==="number"?saved:saved?.revision;
        const docId=typeof saved==="object"?saved?.documentId:doc()?.id;
        const durable=typeof saved==="object"?saved?.durable===true:!!globalThis.WaffleHost;
        if(!target.isCurrent() || at!==revision || session || !durable)return;
        const designDocs=project.documents.filter(d=>(d.kind==="schematic"||d.kind==="pcb")&&!A.pristineImportPlaceholder(d));
        if(designDocs.length!==1 || (docId && designDocs[0].id!==docId))return;
        dirtyState(false);
        if(fileSession?.imported){
          fileSession.imported.state="exported";
          fileSession.imported.exported=true;
          fileSession.imported.savedRevision=revision;
          importSessionChanged();
          const imported=fileSession.imported;
          fileUI().then(ui=>target.isCurrent()&&imported.current?.()&&ui?.retireDraft?.(imported,navHost,at)).catch(()=>{});
        }
      },
      connections:()=>view.boardConnectivity(doc(),defs),
      showUnrouted:()=>showUnrouted,toggleUnrouted:()=>dispatchAction("unrouted"),
      locate:front.whileCurrent(locatePoint),
      select:front.whileCurrent(locateDocumentItem),selection:()=>[...selectedIds],currentProject:()=>project,
      showCatalogue:front.whileCurrent(k=>{swapFootprint=null;showLibrary(k);}),exportFile:WaffleIO.exportFile,pickFile:WaffleIO.pickFile,
      units:unit(),documentKind:()=>doc().kind,placeDef:front.whileCurrent((def,k)=>{placeDefinition(def,k,true);}),
      place:target.whileCurrent((items,message)=>beginPaste({kind:"pcb",doc:current,cut:false,origin:[0,0],items,library:[]},message)),
      placePlan:target.whileCurrent(placePlan),fit,pickPoint:target.whileCurrent(pickPoint,NO_POINT)});
  }
  // What via fences need from the editor, for their commands and for a selected fence's Properties.
  function fenceCtx(){
    const target=PS.command(navHost,{live:true});
    return Object.assign(target,{pickPoint:target.whileCurrent(pickPoint,NO_POINT),revision:()=>revision,units:unit(),selection:()=>[...selectedIds],
      preview:p=>{fencePreview=p&&{...p,unit:unit()};draw();},select:target.whileCurrent(selectItems)});
  }
  function selectItems(ids){assignSelection(ids);inspect();syncTools();draw();}
  // For a command that reads the finished design. One that comes late leaves the tool taken up since.
  // The prompt of what ended goes with it, also where it was to stand again after a load (waitForAction).
  function endTool(){
    if(late())return;
    const live=tool!=="select"||!!liveTool(),prompt=$("status")?.textContent;
    resetTools();syncTools();
    if(!live)return;
    for(const wait of lazyWaiting.values())wait.was="Ready";
    if($("status")?.textContent===prompt&&!(lazyWaiting.size&&loadingStatus()))info("Ready");
  }
  function boardCommand(action,name,run){
    const feature=globalThis[name];
    if(!feature){
      if(lazyRetry(action,name,()=>boardCommand(action,name,run)))return;
      info("This feature is unavailable in this build.");
      return;
    }
    const selection=[...selectedIds];
    endTool();
    const target=PS.command(navHost);
    return run(feature,Object.assign(target,{selection,pickPoint:target.whileCurrent(pickPoint,NO_POINT),select:target.whileCurrent(selectItems)}));
  }
  // Runs a command once its code (names, or the promise of it) is here. Repeats coalesce only in the document that
  // asked: another project shares the load and owns its replay. was: the status text to return to, which is what stood
  // there before the first of those still loading.
  function waitForAction(a,names,run){
    const asked=lazyWaiting.get(a);
    if(asked?.current()){asked.focusMoved=watchFocus();return true;}
    const was=loadingStatus()?(routeArm||[...lazyWaiting.values()].at(-1))?.was:$("status")?.textContent;
    takeBack(a);
    const L=globalThis.WaffleLazy,current=PS.capture(navHost,{document:true}),wait={order:replaying?.order??++commandsAsked,was,current,under:replaying?.under??modalDialog(),
      held:replaying?.held??!!(drag?.before||drag?.sticky),focusMoved:watchFocus()};
    if(a==="view-3d"){
      const pane=activePane,board=doc();
      Object.assign(wait,{pane,release:editPipeline?.holdIdle(250),current:()=>current()&&pane===activePane&&board===doc()&&viewportVisible});
    }
    lazyWaiting.set(a,wait);info("Loading…");
    const take=()=>{
      const wanted=lazyWaiting.get(a)===wait,runs=wanted&&wait.current()&&!(a==="view-3d"&&late(wait));
      if(wanted)takeBack(a);
      return runs;
    };
    (names.then?names:L.isDiagnosticAction?.(a)?L.need(names,{measure:false}):L.need(names)).then(carry(()=>{
      attachExtensions();
      if(!take())return;
      replaying=wait;wait.live=liveTool();
      try{afterWait(wait.focusMoved,()=>run(a));}finally{replaying=null;}
      syncChecks();
    }),e=>{if(take())info(e.message);});
    return true;
  }
  // Withdraws a command that waits for its code: the one named, or every one. True when there was one.
  function takeBack(a){
    let last=null;
    for(const [name,wait] of lazyWaiting)if(!a||name===a){lazyWaiting.delete(name);wait.release?.();last=wait;}
    if(last&&!lazyWaiting.size&&!routeArm&&loadingStatus())info(last.current()&&last.was||"Ready");
    return !!last;
  }
  const escapeLoading=()=>takeBack()&&!!info("The command that was loading was cancelled.");
  // A handler can also discover a missing dependency after the initial dispatch.
  function lazyRetry(a,name,run){
    const L=globalThis.WaffleLazy;if(!name||!L||globalThis[name]!=null||!L.modules?.().includes(name))return false;
    return waitForAction(a,name,run);
  }
  // The fab preset for new projects (Get set up › Fab house, "start.fabPreset"), applied as the start page applies it to a blank project.
  async function newFab(p){const id=globalThis.WafflePref?.get("start.fabPreset","");if(!id)return null;try{const S=globalThis.WaffleStartPage||await globalThis.WaffleLazy.need("WaffleStartPage");return await S.withFab(p);}catch(e){info(e.message);return null;}}
  function lazyGate(a,run,nextChord){
    if(a==="view-2d")takeBack("view-3d");
    if(a==="view-3d"&&!viewportVisible)return true;
    if(WaffleNavCommon.openPaletteAction(a,nextChord))return true;
    if(a==="route"&&pcb()||a==="route-diffpair")return false; // armRouter retains the first input while loading
    const L=globalThis.WaffleLazy,names=L?.forAction(a,doc().kind);
    if(!names||L.has(names))return false;
    return waitForAction(a,names,run);
  }
  let extensionHost=null;
  function attachExtensions(){if(extensionHost&&globalThis.WaffleExtensions){const h=extensionHost;extensionHost=null;WaffleExtensions.attach(h);}}
  // Schematic place objects and the sheet hierarchy (sch-objects.js, hierarchy.js).
  // project, doc and defs read what is in front, so a placement tool follows Undo; what changes the design or the view
  // acts only in the project and draft that asked.
  function schCtx(change=edit){
    const target=PS.command(navHost,{edit:change,live:true});
    return {project:()=>project,doc,defs:()=>defs,edit:target.edit,isCurrent:target.isCurrent,handOver,info,lastInfo:()=>said,draw,setTool:target.whileCurrent(setTool,false),
      selectDocument:target.whileCurrent(selectDocument),canvas,view,unit,refresh,
      activeProjectId:navHost.activeProjectId,projectEpoch:navHost.projectEpoch,authoredRevision:navHost.authoredRevision,folderProject:folder,
      choose:target.whileCurrent((id,center)=>choose(id,center)),selected:()=>active(),pickFile:WaffleIO.pickFile};
  }
  // Mirror X / Y, the Tab placement popover (sch-place.js) and checked toggle menu items.
  function placeCtx(){return {tool:()=>tool,pending:()=>pending,project:()=>project,doc,defs:()=>defs,draw,info,canvas};}
  // Rotate and mirror on a sheet, for whatever is held or selected.
  function transformSheet(a){
    const S=globalThis.WaffleSchPlace;
    if(!S){if(!lazyRetry(a,"WaffleSchPlace",()=>transformSheet(a)))info("This feature is unavailable in this build.");return;}
    const held=drag?.kind==="text"&&drag.t.key,ref=held?{id:drag.item.id,key:drag.t.key}:!drag&&fieldSel,guardLocked=ids=>!pcbEdit||pcbEdit.guardLocked(ids);
    const field=ref&&(step=>{
      if(!guardLocked([ref.id]))return;
      if(drag?.session)drag.session.rotate(step);else edit(()=>SF().turn(doc(),defs,ref,step),undefined,[doc().items.find(i=>i.id===ref.id)]);
      invalidateViews(doc());inspect();draw();
    });
    S.transformCommand(a,{doc,defs:()=>defs,tool,pending,paste,drag,field,ghostAngle,setGhostAngle:angle=>{ghostAngle=angle;},
      liftDrag:()=>liftDrag(),unlocked:()=>unlocked(),query:b=>view.query(doc(),defs,b),edit,invalidateViews,draw,info});
    if(drag?.before)(drag.turns??=[]).push(()=>transformSheet(a));
  }
  // Whether rotate would turn what is held on a sheet, or else what is selected.
  function sheetTurns(){
    const S=globalThis.WaffleSchObjects,turns=items=>!!S?.turnable(items);
    if(drag)return drag.kind==="text"?!!drag.t.key:drag.kind==="move"&&!drag.segment&&turns(drag.translation?.affected||selectedItems(drag.ids));
    if(pending||fieldSel||tool==="label")return true;
    if(tool==="paste"&&paste)return turns(paste.items);
    if(tool==="sch-place")return !!S?.floatingTurns();
    return tool==="select"&&selectedIds.size>0&&turns(selectedItems());
  }
  // Takes hold of what a drag moves, at its first movement or turn. False when it cannot: locked, or no router to slide with.
  function liftDrag(e={}){
    // A locked object is not a handle to drag the others by.
    if(readOnly()||pcbEdit&&!pcbEdit.guardLocked([drag.item.id])){drag=null;return false;}
    const free=drag.segment?A.locks.group([drag.item]):unlocked(drag.ids);if(!free){drag=null;return false;}
    drag.items=free.items;drag.free=free;drag.designators=designatorFollow&&pcb();
    if(!pcb())globalThis.WaffleSchChannels?.captureBaselines?.(doc());
    drag.before=snapshot();
    if(drag.segment)drag.originalPoints=drag.item.points;
    else {
      // Parts keep their tracks: re-route each pad's connection while dragging (one undo step on drop).
      drag.reroute=null;dragPreview=null;
      const detach=drag.detach ?? (!pcb() && (e.ctrlKey||e.metaKey) && !globalThis.WaffleSchObjects?.isFrame(drag.item));
      drag.detach=detach;
      drag.translation=makeTranslation(drag.frameOnly??=!!(e.ctrlKey||e.metaKey),detach,drag.items);drag.alt??=!!e.altKey;
      drag.beforePolys=schSnapshot(doc(),drag.translation.affected);
      attachReroute(drag,true);
      // The router is still loading: the track waits where it is (the drop waits too) and slides once it arrives.
      if(!drag.reroute&&!globalThis.WaffleRouter?.slideSession&&slideDrag(drag)){if(!drag.reroutePending){slideUnloaded();return false;}drag.slide=true;info("Loading…");}
      beginGuides();
    }
    navEmit("move-intent",drag);
    return true;
  }
  // Turns or flips what a drag holds on a board: change(touched,riders) runs on the objects, and the tracks between
  // them (riders: ids), where the drag began. Then they are moved along again, with a new translation and their
  // other tracks re-routed from where they now stand. The drag
  // records it all as its one step (touched: what it has changed so far). Returns what to tell of tracks that cannot follow.
  function turnDrag(change){
    const d=drag;if(!d.before&&!liftDrag())return "";
    const delta=d.lastDelta||=[0,0],touched=d.mirrorItems??=new Set();
    for(const item of d.translation.affected)touched.add(item);
    d.translation.apply(0,0);d.translation.finish();
    if(d.slide){d.reroute?.cancel();d.reroute=null;d.slide=false;d.slideRefused="A turned track moves as it is";}
    change(touched,d.reroute?.carried||[]);
    d.translation=makeTranslation(d.frameOnly,d.detach,d.items);
    // The click that places a held move snaps the turned shape: snap it at once, so that it is shown where it will land.
    const held=d.sticky&&!d.finishing&&pointer;
    if(held)beginGuides();   // they are read where the drag began, as when it starts
    d.translation.apply(...delta);
    let left="";
    if(d.reroute)try{d.reroute=d.reroute.restart(doc(),defs);}catch(error){d.reroute.cancel();d.reroute=null;left=" The tracks are left where they were.";info(error.message);}
    if(d.reroute)moveReroute(d,delta);else dragPreview=d.preview=null;
    if(held)moveDrag(pointer,view.worldToScreen(pointer),{shiftKey:d.shift});else beginGuides();
    invalidateViews(doc());navEmit("move-preview",d);draw();
    return left;
  }
  function beginGuides(){
    guideSession=smartGuides&&globalThis.WaffleGuides?WaffleGuides.begin(doc(),defs,new Set(drag.items.map(i=>i.id)),{unit:unit(),viewport:boxOf(view.screenToWorld([0,0]),view.screenToWorld([canvas.clientWidth,canvas.clientHeight])),...guideSources()}):null;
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
  function schObjects(a){const S=globalThis.WaffleSchObjects;if(!S){info("This feature is unavailable in this build.");return;}if(lazyRetry(a,"WaffleSchObjectTools",()=>dispatchAction(a)))return;Promise.resolve(S.command(a,schCtx())).catch(e=>info(e.message));}
  // A command that throws is rolled back unless it recorded a step (edit() rolls back its own).
  let acting=0;
  function act(a){
    if(adopting())return false;
    // Opening diagnostics never edits the board. Taking an undo snapshot here
    // can synchronize the journal and invalidate the board's render cache.
    if(globalThis.WaffleLazy?.isDiagnosticAction?.(a)){
      if(!lazyGate(a,act))navActions.get(a)?.();
      return;
    }
    const perf=recorder();
    const component=perf&&globalThis.WaffleLazy?.diagnosticAction?.(a,in3D(activePane)?"3d":doc()?.kind);
    const span=component&&perf.begin(component,"command",a);
    // Command spans measure dispatch only. Promises and queued work retain their owners.
    return span?span.run(dispatchAction,a):dispatchAction(a);
  }
  // The main window runs a command about the whole project, after what is typed here, for this document and selection.
  // param: what else was chosen here, as the command's own run takes it ({row:true}: a menu row with a function of its own).
  function inMainWindow(action,param){
    const asked={action,...(param!==undefined&&{param}),document:current,selection:[...selectedIds]};
    return Promise.resolve(commitFields()||true).then(ok=>ok&&afterWorkspaceGesture(()=>forwardMirror("tool-action",asked)),e=>info(e.message));
  }
  // Whether this command starts elsewhere or later: from a detached window in the main window, which is asked to run it,
  // and here (again) once what it reads of a folder project has been read.
  function handOver(a,param,again=()=>act(a)){
    if(!mirrorWorkspace()){
      const session=folder(),current=session&&PS.capture(navHost,{document:true});
      return !!session&&FUI().workflow(session,a,()=>{if(current())again();},info);
    }
    if(!WaffleKeymap.handsOver(a,doc()?.kind))return false;
    // (A report open here is printed here.)
    if(!((a==="print"||a==="export-pdf")&&printTarget(a))&&!refused(a))inMainWindow(a,param);
    return true;
  }
  function dispatchAction(a){
    if(drag?.finishing&&!/^(?:save|save-all|save-as)$/.test(a))return afterDocumentGesture(()=>dispatchAction(a));
    if(handOver(a))return;
    if(folder()&&(a==="save"||a==="save-all"||a==="save-as"))return save({all:a==="save-all",as:a==="save-as"});
    if(acting||!(UNDO||=globalThis.WaffleUndoStore))return act0(a);
    const before=snapshot(),n=history.length,top=history[n-1],wasDirty=dirty;
    acting=1;
    try{return act0(a);}
    catch(e){
      // (What is taken back here takes its unsaved mark with it. A folder project keeps its mark: its session still
      // holds the edit and the way back as unsaved.)
      if(history.length===n&&history[n-1]===top){project=revive(before);current=before.current;assignSelection(before.ids||[],before.selected);refreshDefs();refresh();if(!folder())dirtyState(wasDirty);}
      globalThis.WaffleDiagnostics?.failed(e);
      throw e;
    }finally{acting=0;}
  }
  function act0(a){globalThis.WaffleMotion?.action?.(a);(UNDO||=globalThis.WaffleUndoStore)?.action(a);const own=/^(?:rotate|select-all)/.test(a)&&toolCommand(a);if(own){own();return;}if(in3D(activePane)&&Waffle3D.command(a,activePane.stage)||refused(a))return;
    // Shift+C clears the Filter and the net highlight; Select Net picks a net when none is in scope.
    if(a==="query-clear")a="highlight-filter-clear";else if(a==="select-net")a="select-net-pick";
    if(a==="drc"||a==="erc")globalThis.WaffleAdaptiveSensors?.noteAction?.(a);
    if(a==="drc")return workflow(a);
    if(!ready(a,()=>dispatchAction(a))||lazyGate(a,dispatchAction))return;installPCBEdit();const i=active();if(pcbEdit?.act(a)){if(a==="hud")prefOut("pcb.hud",!!pcbEdit.state?.hud);return;}switch(a){
    case "unrouted":showUnrouted=!showUnrouted;prefOut("pcb.showRatsnest",showUnrouted);inspect();draw();navEmit("unrouted");info(showUnrouted?"Unrouted connections shown":"Unrouted connections hidden");break;
    case "extensions":globalThis.WaffleExtensions?.openManager();break;
    case "scripting-console":globalThis.WaffleScripting?.toggle(undefined,watchFocus());break;
    case "print":case "export-pdf":if(!printTarget(a))workflow(a);break;
    case "board-shape":case "board-dimensions":case "board-cutouts":case "board-wizard":case "import-dxf":case "export-dxf":
    case "compare":case "connectivity":case "export":case "symbols":case "blocks":case "eco":case "eco-reverse":case "rules":case "import-rules":case "mcp":case "bom":case "annotate":case "annotate-quiet":case "annotate-force":case "annotate-reset":case "pcb-annotate":case "board-channel-overrides":case "fab":case "fab-outputs":case "output-jobs":case "step":case "logo":case "waffle-icon":case "waffle-typemark":case "waffle-lockup":case "waffle-icon-copper":case "stackup":case "import-stackup":case "viaStack":case "viaTemplates":case "fabProfiles":case "rule-sets":case "via-stubs":case "compile":case "erc":case "messages":case "length":case "autoroute":case "autoroute-all":case "autoroute-net":case "autoroute-connection":case "autoroute-component":case "autoroute-area":case "fanout":workflow(a);break;
    case "phase-tune-static":
      if(!globalThis.WaffleLength){info("This feature is unavailable in this build.");break;}
      WaffleLength.matchPhase(doc(),defs,{rounding:lengthPrefs.rounding,edit,info});break;
    case "diffpair-retrace":case "diffpair-gloss":case "route-tabs":case "route-tabs-trapezoid":case "route-gloss":case "route-retrace":
      if(globalThis.WaffleRouteFeel)WaffleRouteFeel.editTracks(a,navHost,{trackHit,promptValue,len,transition:()=>routePrefs.transition,mode:()=>routePrefs.mode});
      else info("This feature is unavailable in this build.");break;
    case "route-corridor":{
      if(corridorHere()){routeCorridor=null;syncChecks();info("Route corridor cleared.");draw();break;}
      const d=doc(),set=c=>{if(!c.points){info(c.message);return;}routeCorridor={docId:d.id,room:c.room,item:c.item};syncChecks();draw();info("Routes stay inside the "+c.name+". Run Route in Corridor again to clear it.");};
      // Nothing selected: click inside a room, as Move Room and Arrange Within Room ask (rooms.js pickRoom).
      if(!selectedIds.size&&globalThis.WaffleRooms?.list(d).length){pickPoint("Route in Corridor: click inside a room. Escape cancels.",{reads:true}).then(p=>{if(p&&doc()===d)set(WaffleRouteFeel.corridorOf(d,{point:pointer||p}));});break;}
      set(WaffleRouteFeel.corridorOf(d,{ids:[...selectedIds]}));break;}
    case "drag-reroute-toggle":dragPrefs.enabled=!dragPrefs.enabled;prefOut("pcb.rerouteOnDrag",dragPrefs.enabled);info(dragPrefs.enabled?"Re-route on component drag: on (up to "+dragPrefs.maxConnections+" connections)":"Re-route on component drag: off");break;
    case "length-tune":case "length-tune-pair":case "length-tune-skew":case "length-tune-phase":
      if(!globalThis.WaffleLength){if(lazyRetry(a,"WaffleLength",()=>dispatchAction(a)))break;info("This feature is unavailable in this build.");break;}
      if(setTool(a)!==false)info(a==="length-tune-phase"?"Click a track of a differential pair: bumps keep it in phase up to the cursor."+tuningKeys("distance","tolerance"):"Click a track to tune its length."+tuningKeys("amplitude","gap","mitre"));break;
    case "meander-retune":case "meander-regenerate":case "meander-remove":{
      if(!pcb()||!globalThis.WaffleLength)break;
      settle();
      const d=doc(),ctxTarget=WaffleLength.takeContextTarget?.();
      const mid=ctxTarget?.id&&WaffleLength.meanderById(d,ctxTarget.id)?ctxTarget.id:activeMeander(d,ctxTarget?.at||pointer);
      if(!mid){info("Select a placed meander first.");break;}
      const def=WaffleLength.meanderById(d,mid);
      const lockedIds=def?WaffleLength.meanderItems(d,def).map(x=>x.id):[];
      const label=a==="meander-remove"?"Remove meander":a==="meander-regenerate"?"Regenerate meander":"Retune meander";
      if(pcbEdit&&lockedIds.length&&!pcbEdit.guardLocked(lockedIds,label))break;
      if(a==="meander-retune"){startMeanderRetune(mid,def?.kind);break;}
      const plan=a==="meander-remove"?WaffleLength.removeMeanderPlan(d,[mid]):WaffleLength.retune(d,defs,[mid],{project,unit:unit()});
      finishMeanderPlan(d,plan,label,a==="meander-remove"?null:mid,a==="meander-remove"?"Meander removed":"Meander regenerated","Could not regenerate meander");
      inspect();draw();break;}
    case "layer-controls":if(!pcb()){info("Layer controls are for board layouts.");break;}executeKey(a);break;
    case "view-config":case "view-2d":case "view-3d":case "view-planning":case "grid-picker":case "grid-custom":case "grid-next":/* integ-grid */executeKey(a);break;
    case "polygon-pour":case "repour":
      boardCommand(a,"WafflePolygonPourUI",(p,ctx)=>p.command(a,ctx,active(),isCopperLayer(layer)?layer:firstCopper()||"Top"));break;
    case "via-fence":case "fence-selected":case "fence-edge":case "fence-area":case "fence-return":case "fence-regenerate":case "fence-remove":
      settle();boardCommand(a,"WaffleViaFenceUI",f=>f.command(a,fenceCtx()));break;
    case "about":globalThis.WaffleAbout?.about();break;case "licenses":globalThis.WaffleAbout?.licenses();break;
    case "add-schematic":addDocument("schematic");break;case "add-pcb":addDocument("pcb");break;
    case "rename-document":fileDialog("renameDocument",[navHost]);break;
    case "next-project":cycleProject(1);break;case "prev-project":cycleProject(-1);break;
    case "new":newProject();break;
    case "save":save();break;case "save-all":save({all:true});break;case "save-as":save({as:true});break;case "open":openFilePicker();break;case "undo":undo();break;case "redo":undo(true);break;
    case "save-project-zip":case "discard-import-data":{
      const owner=PS.capture(navHost);
      WaffleLazy.need("WaffleProjectArchiveUI").then(ui=>owner()&&ui[a==="save-project-zip"?"save":"discard"]({host:navHost})).catch(e=>info(e.message));break;
    }
    case "theme-preferences":case "theme-gallery":WaffleTheme.open();break;
    case "keyboard-shortcuts":WaffleKeymap.open({kind:doc().kind,exportFile:WaffleIO.exportFile,pickFile:WaffleIO.pickFile});break;
    case "swap-components":case "swap-components-origin":case "swap-variant":case "swap-variant-back":case "swap-variant-pick":case "swap-library":
      WaffleSwap.run(a,{project:()=>project,doc,defs:()=>defs,selection:()=>[...selectedIds],edit,info});break;
    case "move-object":if(setTool("move-object")!==false)focusCanvas();break;
    case "library-panel":case "library-sources":case "footprint-wizard":case "footprint-editor":case "symbol-editor":case "edit-footprint":case "edit-symbol":case "symbol-wizard":workflow(a);break;
    case "library":swapFootprint=null;workflow("library-place");break;case "library-catalogue":swapFootprint=null;showLibrary();break;case "close-dialog":dialog?.close();swapFootprint=null;break;
    case "copy":designClipboard.copy(false);break;
    case "cut":designClipboard.copy(true);break;
    case "paste":designClipboard.paste();break;
    case "measure":setTool("measure");break;
    case "fit-objects":case "fit-document":executeKey(a);break;
    case "duplicate":beginPaste(WaffleEditSelection.capture(doc(),defs,selectedIds,false,project.blobs,project));break;
    case "select-all":assignSelection(doc().items.filter(item=>selectable(item)).map(i=>i.id));inspect();syncTools();draw();break;
    case "layer-mode":if(pcb()){const had=selectedIds.size;layerMode=({all:"dim",dim:"single",single:"all"})[layerMode];pruneSelection();inspect();syncTools();draw();
      const gone=had-selectedIds.size;info(({all:"All layers",dim:"Other layers dimmed",single:"Active layer only"})[layerMode]+(gone?". "+gone+(gone===1?" hidden object":" hidden objects")+" no longer selected.":""));}break;
    case "junction":case "split-wire":if(!pcb())setTool(a);break;
    case "start-wire":{
      if(doc().kind!=="schematic")break;
      const at=pointer&&snapAt(pointer);
      if(chain.length){const finishing=wireAtCursor;commitRoute();if(finishing)break;}
      if(setTool("route")===false)break;
      wireAtCursor=true;focusCanvas();
      if(at)clickTool(at);
      break;}
    case "select":noteStart();rest();break;
    case "pan":case "label":setTool(a);break;
    case "route":
      if(pcb()&&layer&&!isCopperLayer(layer)){
        if(layer!=="Multi"){dispatchAction("pcb-line");break;}
        if(!ensureCopperLayer())break;
      }
      if(setTool(a)!==false&&pcb())armRouter();break;
    case "route-diffpair":
      if(!ensureCopperLayer()||setTool(a)===false)break;
      info("Click a pad or track of a differential pair to start routing it.");armRouter();break;case "via":{
      const was=layer;
      if(ensureCopperLayer()&&setTool(a)!==false&&layer!==was)info("Vias go on copper: the layer is now "+WaffleLayers.name(layer)+". Escape returns to Select.");
      break;}
    case "rotate":executeKey("rotate-cw");break;
    case "align-left":case "align-right":case "align-top":case "align-bottom":case "align-hcenter":case "align-vcenter":
    case "distribute-h":case "distribute-v":case "align-grid":case "make-row":case "make-column":alignCommand(a);break;
    case "designators-place":
      if(!globalThis.WaffleDesignators){info("This feature is unavailable in this build.");break;}
      WaffleDesignators.placeSelection(doc(),defs,{project,selection:selectedIds,edit,info});break;
    case "arrange-room":case "arrange-board":case "arrange-rect":
      boardCommand(a,"WaffleArrange",(arrange,ctx)=>arrange.command(a,ctx).catch(e=>info(e.message)));break;
    case "designators-follow":designatorFollow=!designatorFollow;prefOut("pcb.designatorsFollow",designatorFollow);info(designatorFollow?"Designators follow moved and rotated parts.":"Designators stay where they are.");break;
    case "mirror-x":case "mirror-y":if(pcb())info("Mirror X/Y is for schematics.[ {flip-side} flips a component to the other side while you move it.]");else transformSheet(a);break;
    case "smart-guides":smartGuides=!smartGuides;prefOut("pcb.smartGuides",smartGuides);info(smartGuides?"Smart guides on. Hold Ctrl (⌘) while dragging to suspend them.":"Smart guides off.");break;
    case "sch-hop-overs":schObjects(a);prefOut("schematic.hopOvers",!!doc()?.hopOvers);break;
    case "sch-cross-refs":case "sch-update-cross-refs":case "sch-clear-cross-refs":globalThis.WaffleChannelTabs?.act?.(a,navHost);break;
    case "delete":deleteSelection();break;
    case "sch-calculation":if(!readOnly())globalThis.WaffleCalculationSheet?.compose(navHost);break;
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
  document.addEventListener("click",e=>{const b=e.target.closest("[data-action]");if(b&&!b.disabled&&b.dataset.action&&!e.target.closest("[data-extension]")){
    act(b.dataset.action);syncChecks();}});
  $("file-input").onchange=onFileInput;
  // Net highlight (Ctrl/⌘+click on board copper, Alt+click, context menu, Nets panel). altium-keys.js
  // (lazy) dims everything else, names the net in the status bar and owns the Altium pick tools.
  function setHighlight(n,scope=null){
    n=n||"";
    if(n===highlight&&scope===schematicNetHighlight){
      if(n&&highlightSelectionVersion!==selectionVersion){highlightSelectionVersion=selectionVersion;navEmit("highlight");}
      return;
    }
    if(scope!==schematicNetHighlight)navVersion++;
    highlight=n;schematicNetHighlight=n?scope:null;highlightSelectionVersion=selectionVersion;chromeTools=true;viewsLater();inspect();draw();navEmit("highlight");
    if(n&&globalThis.WaffleLazy&&!globalThis.WaffleAltiumKeys)WaffleLazy.need("WaffleAltiumKeys").then(()=>draw(),()=>{});
  }
  function clearHighlight(){const had=!!highlight;if(had)setHighlight("");return had;}
  const isRerouteTarget=it=>it&&(it.kind==="part"||it.kind==="via"||it.kind==="pad");
  // A pointer drag on one copper track segment (that track alone selected, not on an end vertex) slides it
  // (WaffleRouter.slideSession); Alt held as the drag starts moves it rigidly, as does a slide the router refuses.
  // Slide is the default until a preference is declared (a stored "routing.dragTrack" of "move" swaps the two).
  function slideDrag(d){
    const it=d.item,pts=it?.points||[],r=6/view.scale();
    if(d.sticky||d.slideRefused||it?.kind!=="track"||!isCopperLayer(it.layer)||d.ids.size!==1||!d.ids.has(it.id)||pts.length<2||pts.slice(0,1).concat(pts.slice(-1)).some(p=>Math.hypot(p[0]-d.origin[0],p[1]-d.origin[1])<=Math.max(r,(it.width||0)/2)))return false;
    return (globalThis.WafflePref?.get("routing.dragTrack","slide")!=="move")!==!!d.alt;
  }
  // A track that was to slide is not moved rigidly instead when the router cannot load.
  function slideUnloaded(){endDrag(true);info("The router did not load, so the track was not moved.");}
  function needsDragReroute(d=drag){
    if(!pcb()||d?.kind!=="move"||d.segment||d.detach)return false;
    const items=doc().items;
    return [...d.ids].some(id=>isRerouteTarget(items.find(i=>i.id===id)))||slideDrag(d);
  }
  function moveReroute(d,delta){
    if(!d?.reroute)return;
    try{
      dragPreview=d.preview=d.reroute.move(delta);
      if(dragPreview?.statusText)info(dragPreview.statusText);
    }catch{
      d.reroute.cancel();d.reroute=null;dragPreview=d.preview=null;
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
        revision,project,unit:unit(),enabled:dragPrefs.enabled,maxConnections:dragPrefs.maxConnections,
        mode:routePrefs.mode,corner:routePrefs.corner,shift:!!d.shift,
        onUpdate:p=>{if(drag===d&&d.reroute){dragPreview=d.preview=p;if(p.statusText)info(p.statusText);drawPointer();navEmit("move-preview",d);}}
      };
      if(firstMove)options.world=WaffleRouter.takeDragWorld(board,defs,options);
      const rf=slide&&globalThis.WaffleRouteFeel?.routeOptions(routePrefs.corner,routePrefs.mode)||{};
      d.reroute=slide?R.slideSession(board,defs,{...options,mode:rf.mode||routePrefs.mode,pushVias:rf.pushVias,glossEffort:rf.glossEffort,id:d.item.id,at:d.origin}):R.dragSession(board,defs,d.items.map(i=>i.id),options);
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
  // (It holds what is selected now, ids, whatever is selected before it is dropped.)
  function beginMoveDrag(next){
    drag=next;drag.ids??=new Set(selectedIds);
    navEmit("move-intent",drag);
    if(globalThis.WaffleRouter?.dragSession||!needsDragReroute(drag))return;
    const L=globalThis.WaffleLazy;
    if(!L?.need){drag.rerouteFailed=true;return;}
    const ownerDoc=doc(),ownerProject=project,d=drag;
    d.reroutePending=true;
    d.rerouteLoad=L.need("WaffleRouter").then(()=>{
      d.reroutePending=false;
      if(drag!==d||d.cancelled||doc()!==ownerDoc||project!==ownerProject)return false;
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
  // Move Selection / Drag (M S, M D, altium-keys.js): the objects follow the pointer until a click. detach leaves the
  // attached wires or tracks where they are.
  function beginStickyMove(item,p,opts={}){
    if(drag?.finishing||readOnly())return;
    globalThis.WaffleCollabLive?.flush?.();
    beginHeld(item,p,{detach:!!opts.detach,sticky:true,shift:false});
  }
  function beginHeld(item,p,how){
    const wire=!how.detach&&item.kind==="wire"&&(how.ids||selectedIds).size===1,segment=wire?WaffleWireEdit.begin(doc(),item,defs,p,b=>view.query(doc(),defs,b),how.pick):null;
    beginMoveDrag({kind:"move",item,start:view.worldToScreen(p),origin:p,anchor:WaffleEditSelection.originOf(item).slice(),segment,before:null,...how});draw();
  }
  function beginResize(item,resize,id,start){
    drag={kind:"resize",id,item,start,resize,before:null,beforePolys:schSnapshot(doc(),[item])};
    setCursor("editor-gesture",gripCursor(resize.grip),{layer:"gesture"});info("Drag to size. Escape cancels.");
  }
  const gripAt=(item,p,tolerance=7/view.scale())=>globalThis.WaffleSchObjects?.resizeAt?.(item,p,tolerance,doc(),defs);
  // Takes up a move, a text or a grip that an edit interrupted (clearForEdit), at the pointer that steers it (at: where the
  // 3D view last had it). turns: turns and flips to make again. (The grip can be gone from its place.)
  function holdAgain({kind,t,resize,item,origin,start,id,at,ids,detach,frameOnly,corner,pick,sticky,shift,alt,by,done,finishing,lastDelta},turns){
    if(kind==="text"){drag={kind,id,t,item,start,origin,before:null};liftText();}
    else if(kind==="resize"){const grip=gripAt(item,resize.grip.at,1e-6);if(grip)beginResize(item,grip,id,start);}
    else beginHeld(item,origin,{id,ids,detach,frameOnly,corner,pick,sticky,shift,alt,done});
    for(const turn of turns)if(drag)turn();
    if(finishing){if(lastDelta&&drag&&(drag.before||liftDrag()))shiftDrag(drag,lastDelta);}   // (It lies where it was dropped.)
    else if(id==="3d"){if(drag&&(drag.before||liftDrag())&&at)drag3D.move(...at);}
    else if(drag&&pointer)followPointer(pointer,view.worldToScreen(pointer),by||{shiftKey:shift});
  }
  function dropSticky(){
    const d=drag,picked=tool==="move-object";endDrag(false);
    if(drag?.finishing)return;
    if(picked){setTool("select");choose(d.item.id);}
    info(d.says||(d.before?"Moved.":"Ready"));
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
  // The press that one of liveTools took. It is over as soon as nothing of it is live, whoever ended it, though the
  // button may still be down.
  let hold=null;
  function pressHeld(){if(hold&&!hold.live())hold.stop();return hold;}
  function holdPress(t,down){
    const from=screen(down),live=()=>t.live();let moved=false;
    takeUp(t);
    hold={canvas,live,stop:WafflePointerDrag.follow(canvas,down,{
      move(e){
        const s=screen(e);
        if(!live()||!moved&&Math.hypot(s[0]-from[0],s[1]-from[1])<=3)return;
        if(!moved&&readOnly()){t.cancel();return;}
        moved=true;pointer=view.screenToWorld(s);keyboardPoint=false;showCoords(pointer);t.move(pointer,e);pcbEdit?.pointerMove(pointer);draw();
      },
      end(e){hold=null;if(live())e?.type==="pointerup"?t.drop(view.screenToWorld(screen(e)),e):t.cancel();}
    })};
  }
  // own: its pane was the active one already. What a module draws to take hold of shows only there.
  function pointerDown(e,own){
    if(folderAdoption||drag?.finishing||pressHeld())return;
    if(e.button===2){rightDown(e);return;}
    if(e.button!==0&&e.button!==1)return;e.preventDefault();
    if(document.activeElement!==canvas)canvas.focus();
    const s=screen(e),p=view.screenToWorld(s);pointer=p;
    if(!globalThis.WaffleCanvasInput?.isReplay(e))canvas.setPointerCapture(e.pointerId);
    // Which module loaded first decides what is drawn last, so a grip is asked for before the presses.
    const asked=own&&e.button===0&&!drag&&!held.live()&&!panHeld()?liveTools.filter(t=>t.press&&(tool==="select"||t.tool===tool)):[];
    const taker=asked.find(t=>t.at?.(p,view.scale(),e)?.grip&&t.press(p,e))||asked.find(t=>t.press(p,e));
    if(taker){e.stopPropagation();if(taker.live()&&taker.drag)holdPress(taker,e);return;}
    if(tool==="pan"||e.button===1||e.altKey&&e.pointerType!=="touch"||panHeld()){beginPan(e,false);return;}
    // Move Selection / Drag (M S, M D): the objects follow the pointer and this click places them.
    if(drag?.sticky){moveDrag(p,s,e);if(drag)dropSticky();return;}
    pcbEdit?.pointerDown(p);
    if(globalThis.WaffleBlocks?.canvasClick(p.map(n=>A.snap(n,A.snapStep(doc()))))){draw();return;}
    if(tool!=="select"){clickCtrl=e.ctrlKey||e.metaKey;clickTool(tool==="paste"?pastePoint(p):snapAt(p));clickCtrl=false;return;}
    globalThis.WaffleCollabLive?.flush?.();
    // Altium: Ctrl+click (⌘+click on macOS) on copper highlights its net and dims the rest.
    if(pcb()&&e.pointerType!=="touch"&&(e.ctrlKey||e.metaKey)&&!e.shiftKey&&e.button===0){act("net-click");return;}
    const selectedWire=!pcb()&&!e.shiftKey&&selectedIds.size===1?active():null;
    const copy=e.pointerType==="touch"&&e.ctrlKey&&globalThis.WaffleTouchPrecision;
    // Schematic: clicking any grip of the selected resizable card resizes it even on the grip's outer half.
    const gripResize=!pcb()&&!e.shiftKey&&!copy&&selectedWire&&!(e.ctrlKey||e.metaKey)&&gripAt(selectedWire,p);
    if(gripResize){beginResize(selectedWire,gripResize,e.pointerId,s);return;}
    // PCB: clicking a grip handle on a selected parametric meander resizes its span or amplitude.
    const meanderGrip=pcb()&&!e.shiftKey&&!copy&&!(e.ctrlKey||e.metaKey)&&selectedIds.size>0&&doc().lengthTuning?.meanders?.length&&globalThis.WaffleLength?.resizeAt?.(doc(),selectedIds,p,7/view.scale());
    if(meanderGrip){
      if(readOnly()||pcbEdit&&!pcbEdit.guardLocked(WaffleLength.meanderItems(doc(),meanderGrip.def).map(i=>i.id),"Resize meander"))return;
      activeMeanderId=meanderGrip.meanderId;
      const sess=WaffleLength.beginResize(doc(),defs,meanderGrip.meanderId,meanderGrip.handle,{project,revision,unit:unit()});
      if(sess){drag={kind:"meander-resize",id:e.pointerId,start:s,session:sess,moved:false};takeUp(held);setCursor("editor-gesture",meanderGripCursor(meanderGrip),{layer:"gesture"});info("Drag handle to resize meander. Escape cancels.");return;}
    }
    const {item:hit=null,ids,text:t}=pressTakes(p,e)||{};
    if(t){
      if(t.key){assignSelection([]);fieldSel={id:t.item.id,key:t.key};syncTools();inspect();draw();info(SF().label(t.key)+" of "+(t.item.ref||"the part")+". Drag to move it.[ {rotate-ccw} rotates it.]");}
      else choose(t.item.id);
      drag={kind:"text",id:e.pointerId,t,item:t.item,start:s,origin:p,before:null};return;
    }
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
    const resize=!pcb()&&selectedIds.size===1&&selectedIds.has(hit.id)&&gripAt(hit,p);
    if(resize&&!e.shiftKey&&!copy&&!frameOnly){beginResize(hit,resize,e.pointerId,s);return;}
    if(e.shiftKey){
      const next=new Set(selectedIds),drop=next.has(hit.id);for(const id of ids)drop?next.delete(id):next.add(id);
      assignSelection(next,hit.id);chromeLater("selection");draw();return;
    }
    const clickedMeander=pcb()&&hit.kind==="track"&&doc().lengthTuning?.meanders?.length?globalThis.WaffleLength?.meanderOfItem?.(doc(),hit,p,true):null;
    if(!selectedIds.has(hit.id)){
      activeMeanderId=clickedMeander;
      if(ids.length>1){assignSelection(ids,hit.id);chromeLater("selection");draw();}
      else choose(hit.id);
    }
    else {selected=hit.id;if(clickedMeander&&clickedMeander!==activeMeanderId){activeMeanderId=clickedMeander;chromeLater("selection");}else{chromeTools=true;viewsLater();}if(highlight&&highlightSelectionVersion===selectionVersion){highlightSelectionVersion=-1;navEmit("selection");}}
    if(copy&&readOnly())return;
    if(copy){drag={kind:"copy",id:e.pointerId,start:s,copy:copy.duplicate(navHost,p,(ids,at)=>pcb()&&pcbEdit?.commitHeld(ids,at)||[])};return;}
    const wire=hit.kind==="wire" && selectedIds.size===1;
    const pick={tolerance:gripRadius(),snap:at=>touchFree()?at:view.snapPoint(doc(),defs,at,{...lineOpts(),grid:true,exclude:hit.id})};
    const segment=wire?WaffleWireEdit.begin(doc(),hit,defs,p,b=>view.query(doc(),defs,b),pick):null;
    if(wire&&!segment){info("Edit this wire in Properties → Vertices.");return;}
    beginMoveDrag({kind:"move",id:e.pointerId,item:hit,frameOnly,start:s,origin:p,anchor:WaffleEditSelection.originOf(hit).slice(),segment,pick,before:null,shift:!!e.shiftKey});
  }
  // Delay the native context menu until release distinguishes a right click from a pan.
  let rightPress=null,rightReplay=false,rightDrop=null;
  function beginPan(e,right){
    globalThis.WaffleCamera?.takeCamera?.(view);
    pan={kind:"pan",id:e.pointerId,at:[e.clientX,e.clientY],right};
    if(!right)panningCursor();
  }
  // A pan that starts (a right press only once it moves) takes the cursor from any hover.
  function panningCursor(){clearHoverCursors();setCursor("editor-gesture","var(--ui-cursor-panning)",{layer:"gesture"});}
  function rightDown(e){
    if(pan||drag&&!drag.sticky||rightPress)return;
    canvas.setPointerCapture?.(e.pointerId);
    rightDrop=null;rightPress={id:e.pointerId,x:e.clientX,y:e.clientY,t:performance.now(),moved:false,held:null};
    beginPan(e,true);
  }
  function movePan(e){
    if(e.pointerId!==pan.id)return;
    if(pan.right && !rightPress?.moved){
      if(!rightPress || Math.hypot(e.clientX-rightPress.x,e.clientY-rightPress.y)<4)return;
      pan.moved=rightPress.moved=true;panningCursor();
    }
    const dx=e.clientX-pan.at[0],dy=e.clientY-pan.at[1];
    if(!dx&&!dy)return;
    view.pan(dx,dy);pan.at=[e.clientX,e.clientY];
    pointer=view.screenToWorld(screen(e));keyboardPoint=false;showCoords(pointer);
    cameraFrame(activePane);
  }
  function endPan(){
    if(!pan)return;
    // A stationary right press never changed the camera or its canvas cursor.
    const still=pan.right&&!pan.moved;pan=null;
    if(!still){clearCursor("editor-gesture");draw();}
  }
  addEventListener("pointerup",e=>{
    const r=rightPress;if(!r||r.id!==e.pointerId||e.button!==2)return;
    if(pan?.right)movePan(e);rightPress=null;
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
    if(t==="pointerup"&&!modalDialog())executeKey(e.button===3?"view-back":"view-forward");
  },true);
  // The grid a drag keeps its anchor on, 0 with grid snap off; how far it then moves for the pointer at p; and the move.
  const moveStep=()=>pcbEdit&&pcb()&&!pcbEdit.snapPrefs.grid?0:A.snapStep(doc());
  const gridDelta=(d,p,step)=>d.anchor.map((v,k)=>A.snap(v+p[k]-d.origin[k],step)-v);
  function shiftDrag(d,delta){
    const moved=!d.lastDelta||delta[0]!==d.lastDelta[0]||delta[1]!==d.lastDelta[1];
    if(moved){if(!d.slide)invalidateViews(doc(),d.translation.apply(...delta));d.lastDelta=delta;}
    moveReroute(d,delta);
    if(moved||d.reroute)navEmit("move-preview",d);
  }
  // A drag the 3D view starts and steers (view3d-edit.js). It is the 2D drag in all but its pointer: p is a board point,
  // moved() follows each step, ended() comes once, also when something else ends it.
  let drag3DEnded=null;
  const drag3D={
    begin(item,p,{moved,ended,detach}){
      installPCBEdit();
      const offs=[navHost.on("move-preview",moved),navHost.on("move-end",()=>{if(!putBack)drag3DEnded?.();})];
      drag3DEnded=()=>{drag3DEnded=null;for(const off of offs)off();ended();};
      beginHeld(item,p,{id:"3d",shift:false,detach});
    },
    // The ids of what it moves; null when it moves nothing.
    lift(){if(liftDrag())return drag.items.map(i=>i.id);drag3DEnded?.();return null;},
    move(p,free){drag.at=[p,free];shiftDrag(drag,gridDelta(drag,p,free?0:moveStep()));},
    turn(op){installPCBEdit();pcbEdit.transform(op);},
    change:run=>pcbEditContext.turnDrag(run,()=>drag3D.change(run)),
    // Runs now, or once the router the tracks need has loaded, if the drag still stands then.
    ready(run){
      const own=drag3DEnded,go=()=>{if(drag3DEnded!==own||drag.finishing)return;if(drag.reroutePending)drag.rerouteLoad.then(go);else run();};
      go();
    },
    // done: what the caller did, for the status line; what became of the tracks follows it.
    end(cancel,done){if(done){drag.done=done;info(done);}endDrag(cancel);if(!drag){putBack=null;drag3DEnded?.();}}
  };
  function move(e){
    if(drag?.finishing){
      const s=screen(e),p=view.screenToWorld(s);pointer=p;keyboardPoint=false;showCoords(p);pcbEdit?.pointerMove(p);if(pointerArtwork())drawPointer();return;
    }
    if(pan){movePan(e);return;}
    const s=screen(e),p=view.screenToWorld(s);pointer=p;keyboardPoint=false;
    showCoords(p);
    if(drag?.kind==="box" && Math.hypot(s[0]-drag.start[0],s[1]-drag.start[1])>3)drag.moved=true;
    if(drag?.kind==="copy"&&(drag.copy.plan||Math.hypot(s[0]-drag.start[0],s[1]-drag.start[1])>3))drag.copy.move(p);
    if(drag?.kind==="meander-resize"&&(drag.moved||Math.hypot(s[0]-drag.start[0],s[1]-drag.start[1])>3)){
      drag.moved=true;
      const r=drag.session.move(p);
      if(r?.gauge?.text)info(r.gauge.text);
      drawPointer();return;
    }
    if(drag){followPointer(p,s,e);if(!drag)return;}
    else if(!panHeld()&&tool==="select"&&e.pointerType!=="touch"){
      if(doc().kind==="schematic"){
        const selItem=selectedIds.size===1?active():null;
        const g=selItem&&globalThis.WaffleSchObjects?.grips?.(selItem).find(q=>Math.hypot(q.at[0]-p[0],q.at[1]-p[1])<=7/view.scale());
        const gCur=gripCursor(g);
        const f=!gCur?textAt(p):null,was=fieldHover;fieldHover=f?{id:f.item.id,key:f.key}:null;
        setCursor("editor-hover",gCur||(fieldHover?"move":""));
        if(was?.id!==fieldHover?.id||was?.key!==fieldHover?.key)drawPointer();
      }else if(pcb()){
        const mg=selectedIds.size>0&&doc().lengthTuning?.meanders?.length&&globalThis.WaffleLength?.resizeAt?.(doc(),selectedIds,p,7/view.scale());
        setCursor("editor-hover",mg?meanderGripCursor(mg):"");
      }
    }
    picking?.moved?.(p);
    pcbEdit?.pointerMove(p);
    if(pointerArtwork())drawPointer();
  }
  // What a drag that changes the document as it goes does for the pointer at p. It can end there: nothing to take hold of.
  function followPointer(p,s,e){
    drag.by=e;   // with the keys held, for a drag put back to go on as it was (holdAgain)
    if(drag.kind==="move")moveDrag(p,s,e);
    else if(!drag.before&&Math.hypot(s[0]-drag.start[0],s[1]-drag.start[1])<=3)return;
    else if(drag.kind==="resize")resizeDrag(p,e);
    else if(drag.kind==="text")textDrag(p,e);
  }
  function resizeDrag(p,e){
    if(!drag.before){if(readOnly()){drag=null;clearCursor("editor-gesture");return;}if(!pcb())globalThis.WaffleSchChannels?.captureBaselines?.(doc());drag.free=A.locks.group([drag.item]);drag.before=snapshot();}
    const smoothCard=drag.item.kind==="textframe"||drag.item.kind==="image";
    const step=touchFree()||(smoothCard&&!e.shiftKey)?0:A.snapStep(doc());
    drag.resize.move(p,step);
    const boxKey=drag.item.x+","+drag.item.y+","+drag.item.w+","+drag.item.h;
    if(boxKey!==drag.lastBox){
      drag.lastBox=boxKey;
      invalidateViews(doc(),drag.resize.changed===undefined?[drag.item]:drag.resize.changed);
      info("Size "+len(drag.item.w)+" × "+len(drag.item.h));
    }
  }
  function liftText(){
    if(readOnly()){drag=null;return;}
    if(!pcb())globalThis.WaffleSchChannels?.captureBaselines?.(doc());
    drag.before=snapshot();drag.session=SF().session(doc(),defs,drag.t);
    if(drag.session)navEmit("move-intent",drag);else drag=null;
  }
  function textDrag(p,e){
    if(!drag.before){liftText();if(!drag)return;}
    // Snaps to the grid like Altium; Ctrl/⌘ or Shift (or the touch modifier) places it freely.
    const step=touchFree()||e.ctrlKey||e.metaKey||e.shiftKey||(pcb()&&pcbEdit&&!pcbEdit.snapPrefs.grid)?0:A.snapStep(doc());
    const at=drag.session.anchor.map((v,k)=>A.snap(v+p[k]-drag.origin[k],step));
    if(""+at!==""+drag.last){drag.session.move(at);drag.last=at;invalidateViews(doc(),[drag.item]);navEmit("move-preview",drag);}
  }
  function moveDrag(p,s,e={}){
    if(!drag.before&&Math.hypot(s[0]-drag.start[0],s[1]-drag.start[1])<=3)return;
    /* chords-corner */if(drag.corner&&globalThis.WaffleAltiumTools)p=WaffleAltiumTools.constrain(drag.corner,drag.origin,p);
    drag.shift=!!e.shiftKey;
    if(!drag.before&&!liftDrag(e))return;
    if(drag.segment){
      const step=touchFree()?0:A.snapStep(doc());
      drag.item.points=drag.segment.pointsAt(p,step);
      const F=drag.segment.followers||[];for(const f of F)f.wire.points=f.session.pointsAt(p,step);
      invalidateViews(doc(),[drag.item,...F.map(f=>f.wire)]);
      navEmit("move-preview",drag);
    }else{
      const freeCards=!pcb()&&!e.shiftKey&&drag.translation.affected.length>0&&drag.translation.affected.every(x=>x.kind==="textframe"||x.kind==="image");
      const gridStep=freeCards||touchFree()?0:moveStep();
      let d=gridDelta(drag,p,gridStep);
      // Smart guides override the grid on the axis they snap; Ctrl/Cmd suspends them.
      guideResult=guideSession&&!touchFree()?guideSession.snap([p[0]-drag.origin[0],p[1]-drag.origin[1]],{scale:view.scale(),threshold_px:6,grid:gridStep,anchor:drag.anchor,suspend:e.ctrlKey||e.metaKey,gridOnly:!pcb()&&!freeCards}):null;
      const osnap=!touchFree()&&pcbEdit&&pcb()&&!(e.ctrlKey||e.metaKey)?pcbEdit.snap([drag.anchor[0]+p[0]-drag.origin[0],drag.anchor[1]+p[1]-drag.origin[1]],{exclude:drag.ids}):null;
      if(osnap){d=[osnap[0]-drag.anchor[0],osnap[1]-drag.anchor[1]];guideResult=null;}
      else if(guideResult)d=guideResult.delta;
      if(e.pointerType==="touch")drag.touchPoint=p.map((_,k)=>drag.origin[k]+d[k]);
      shiftDrag(drag,d);
    }
  }
  function pointerArtwork(){
    return drag||paste||measureStart||movingObject||keyboardPoint||pending||chain.length||routeSession||
      useRouter()||lengthSession||picking?.from||blockOverlay()||tool==="sch-place"||tool==="label"&&!pcb();
  }
  // Include earlier mirror positions and their attached wires, even after the translation was restarted.
  function dragHint(routed,follow,r,d=drag){
    if(pcbEdit&&!r||!d?.resize&&!d?.segment&&!d?.translation)return;
    const items=d.resize?d.resize.affected||[d.item]:d.segment?[d.item,...(d.segment.followers||[]).map(f=>f.wire)]:[...d.translation.affected];
    return {doc:doc(),items:[...items,...(d.mirrorItems||[]),...(routed||[]),...follow],library:d.flipLibrary||false,...(d.flipFields?.length&&{fields:d.flipFields})};
  }
  // The objects a plan changes or removes, by id (a hint takes ids); what it adds is found at the end of the list.
  function planItems(plan){return [...new Set([...(plan?.modify||[]).map(m=>m.id),...(plan?.remove||[])])];}
  function sameCopperLayer(term,trackLayer){
    if(term.via){
      if(!term.via.fromLayer&&!term.via.toLayer)return true;
      const span=WaffleLayers.copperSpan(term.via),li=WaffleLayers.index(trackLayer);
      return !!(span&&li>=span[0]&&li<=span[1]);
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
      for(const id of d.ids){
        const it=board.items.find(i=>i.id===id);
        if(!it)continue;
        if(it.kind==="via")terms.push({x:it.x,y:it.y,r:(it.diameter||.6)/2,net:it.net||"",via:it});
        else if(it.kind==="pad")terms.push({x:it.x,y:it.y,w:it.w||0,h:it.h||0,angle:it.angle||0,shape:it.shape,net:it.net||"",layer:it.layer||(it.drill>0?"Multi":"Top")});
        else if(it.kind==="part")for(const pad of A.pins(it,defs.get(it.def),"pcb"))terms.push({x:pad.at[0],y:pad.at[1],w:pad.w||0,h:pad.h||0,angle:(it.angle||0)+(pad.angle||0),shape:pad.shape,net:it.pinNets?.[pad.number]??pad.net??"",layer:pad.layer||(pad.drill>0?"Multi":it.layer||"Top")});
      }
      if(terms.length){
        for(const tr of board.items){
          if(tr.kind!=="track"||d.ids.has(tr.id)||tr.locked||!Array.isArray(tr.points)||tr.points.length<2)continue;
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
        d.routing=[plan.message,globalThis.WaffleRouteFeel?.bendNote([...plan.add,...touched])].filter(Boolean).join(" · ");
        return touched;
      }catch(error){info(d.routing=error.message);return false;}
    }
    if(!globalThis.WaffleRouter?.dragSession&&needsDragReroute(d)){
      const touched=stretchAttachedTracks(d);
      if(touched?.length){
        invalidateViews(doc(),touched);d.routing="Moved; tracks stretched (router unavailable)";
      }
      return touched;
    }
    return null;
  }
  // Records what a drag changed since `before`. Returns whether it stands: change() puts it back and says why when the
  // project is a released revision, read-only or held by another person. (An owner window's answer comes later.)
  function recordMove(before,hint,undoRecorded){
    checkpoint(before);
    const stands=!lockRevert||!!lockRevert.mirror;
    change({undoRecorded,touched:hint});
    return stands;
  }
  function finalizeDrag(d,cancel){
    if(d?.kind==="meander-resize"){
      drag=null;clearCursor("editor-gesture");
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
        else if(!rejectLocked(d.before,hint)){
          // Settled first, so the check for no change (which records the step) sees what settling changed.
          chSettle();const undoRecorded=typeof UNDO?.unchanged==="function"&&d.before.pos!=null;
          if(undoRecorded&&UNDO.unchanged(d.before,project,hint))info("No change");
          else if(recordMove(d.before,hint,undoRecorded))info((d.t.key?SF().label(d.t.key):"Label")+" moved.");
        }
      }
      navEmit("move-end");syncTools();inspect();draw();return;
    }
    if(d?.kind==="box" && d.moved && !cancel && pointer){
      assignSelection([...d.previous,...picked(view.enclosed(doc(),defs,{from:d.origin,to:pointer},lineOpts()))]);inspect();
    }
    if(d?.before){
      // A sheet's move or resize that would change which pins share a net goes back.
      const held=!cancel&&!pcb()&&(d.resize||d.translation),why=held?.conflict?.({joins:!d.resize});
      if(!why&&held?.rerouted)d.says="Wires rerouted to keep the nets.";
      if(why){cancel=true;d.says="Not moved: "+why+"."+(d.resize?"":d.free.blame+" Ctrl+drag moves objects without their wires.");}
      if(cancel){
        if(d.segment){d.item.points=d.originalPoints;for(const f of d.segment.followers||[])f.wire.points=f.original;}else if(d.resize)d.resize.cancel();else d.translation.restore();
        // Back to the mark, with what changed while dragging (a mirror, a live repour's commit). (No drag from here: the
        // refresh can close its pane, which would put it back again.)
        drag=null;project=revive(d.before,dragHint(null,[],{},d));refreshDefs();invalidateViews(doc());refresh();
      }else{
        const schAuto=[];
        const routed=commitDragReroute(d);
        if(d.resize?.finish?.())invalidateViews(doc());
        if(!pcb()){
          const sd=doc();
          if(d.segment){
            const origPolys=[d.originalPoints,...(d.segment.followers||[]).map(f=>f.original)].filter(pts=>pts?.length>=2);
            schAuto.push(...schWireFinish(sd,[d.item,...(d.segment.followers||[]).map(f=>f.wire)],false,origPolys));
          }else if(d.resize?.affected?.length){
            schAuto.push(...schWireFinish(sd,d.resize.affected,false,d.beforePolys||[]));
          }else if(d.translation){
            if(d.translation.finish())invalidateViews(sd);
            schAuto.push(...schWireFinish(sd,d.translation.affected,true,d.beforePolys||[]));
            d.says=[insertedText(schAuto),d.says].filter(Boolean).join(" ");
          }
          if(schAuto.length)invalidateViews(sd);
        }else if(!d.segment&&d.translation){
          if(d.translation.finish())invalidateViews(doc());
          d.meanders=carryMeanders([...d.translation.affected.map(i=>i.id),...routed&&d.reroute?.carried||[]].map(id=>[id,...d.lastDelta||[0,0]]));
        }
        if(d.segment)A.locks.automatic("attached",(d.segment.followers||[]).map(f=>f.wire));
        const named=routed===false?undefined:dragHint(routed,schAuto,{},d);
        if(rejectLocked(d.before,named))d.says="";
        else{
          const st=pcbEdit?.settle?.(undefined,named&&[named],globalThis.WaffleBoardEdit?.designatorsOf(d)),hint=routed===false?undefined:dragHint(routed,schAuto,st,d);
          // (A drag deletes nothing: a meander that went with its track was routed away.)
          if(st?.meanders?.gone)d.routing=[d.routing,A.lostMeanders(st.meanders.gone,true)].filter(Boolean).join(" · ");
          const ch=chSettle();
          if(ch.length){invalidateViews(doc(),ch);A.locks.settled(lockedChanges(d.before,hint));}
          // Dropped back where it started (nothing differs from the mark): no undo step, no unsaved change.
          const undoRecorded=typeof UNDO?.unchanged==="function"&&d.before.pos!=null;
          // A pointer move names its own step.
          if(d.kind==="move"&&!d.sticky)UNDO?.action(d.segment?"drag-object":"move-selection");
          if(undoRecorded&&UNDO.unchanged(d.before,project,hint))info("No change");
          else{
            // (The move is done: an edit that follows from it is one of its own and does not put it back.)
            const was=clearing;let stands;clearing=true;
            try{stands=recordMove(d.before,hint,undoRecorded);}finally{clearing=was;}
            const kept=d.free.kept;
            if(!stands)d.says="";
            else if(kept)d.says=[movedText(d.items?.length,kept,d.meanders,d.resize?"Resized":d.done),d.says,d.routing].filter(Boolean).join(" ");
            else if(d.routing)d.says=[[d.done,d.routing].filter(Boolean).join(" · "),A.lostMeanders(d.meanders?.dropped)].filter(Boolean).join(" ");
          }
        }
      }
    }
    if(d?.reroute&&cancel)d.reroute.cancel();
    if(d)d.preview=null;
    const ended=d?.kind;drag=null;dragPreview=null;guideSession=null;guideResult=null;clearCursor("editor-gesture");pcbEdit?.reset(ended!=="copy"&&pcbEdit.state.held);
    if(ended)navEmit("move-end");
    if(d?.says)info(d.says);
    // A press that only selected (it moved nothing) leaves the tool controls to the frame, as the press did.
    if(ended==="move"&&!d.before&&!cancel){chromeTools=true;viewsLater();}else syncTools();
    draw();
  }
  function endDrag(cancel){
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
        if(drag===d&&!d.cancelled&&doc()===ownerDoc&&project===ownerProject)finalizeDrag(d,false);
      });
      return;
    }
    finalizeDrag(d,cancel);
  }
  function afterDocumentGesture(action){
    const owner=PS.capture(navHost,{document:true});
    return afterWorkspaceGesture(()=>owner()&&action());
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
    activate:activatePane,frame:cameraFrame,finish:cameraEnd,busy:()=>!!pan||!!pressHeld()||!!drag&&!drag.sticky};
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
  addEventListener("blur",()=>{cancelInput();rightPress=null;endPan();});
  // (A frame asked for before the page was hidden does not run: what it owes is done now, and later edits take the timer.)
  document.addEventListener("visibilitychange",()=>{if(document.hidden){cancelInput();if(viewFrame)flushChrome();}});
  function bindCanvas(c){
    const pane=()=>panes.find(p=>p.canvas===c),mine=()=>c===canvas,gesture=()=>pan||drag||pressHeld();
    c.addEventListener("pointerdown",e=>{const p=pane();if(!p?.view)return;const own=mine();if(!own){if(e.button!==0&&e.button!==1&&e.button!==2)return;activatePane(p);}pointerDown(e,own);});
    c.addEventListener("pointermove",e=>{const g=gesture();if(mine()&&(!g||g.sticky||g.id===e.pointerId))move(e);});
    c.addEventListener("pointerup",e=>{const g=gesture();if(mine()&&(!g||!g.sticky&&g.id===e.pointerId)){if(pan)endPan();else endDrag(false);}});
    const cancelContact=e=>{const g=gesture();if(mine()&&g&&!g.finishing&&!g.sticky&&g.id===e.pointerId){rightPress=null;if(pan)endPan();else endDrag(true);}};
    c.addEventListener("pointercancel",cancelContact);
    c.addEventListener("lostpointercapture",cancelContact);
    c.addEventListener("pointerleave",e=>{
      clearHoverCursors(c);
      if(e.pointerType==="touch"||!mine()||gesture())return;
      const repaint=!pcb()||pointerArtwork();
      if(pointer)activePane.palettePoint={doc:doc(),xy:pointer.slice()};
      pointer=null;if(repaint)draw();
    });
    c.addEventListener("contextmenu",e=>{
      e.preventDefault();
      if(!mine()){activatePane(pane());return;}
      if(drag?.sticky){endDrag(true);info("Move cancelled.");return;}
      if(routeSession&&e.ctrlKey&&!e.metaKey&&e.button===0)return;
      // (A shape that this finishes may leave Select in hand: the menu is not for this click.)
      const place=toolCommand("place-at-pointer");if(place){e.stopPropagation();place();return;}
      if(finishStage())return;
      if(tool!=="select"||drag||keyboardPoint||blockOverlay())setTool("select");
      else{
        // Opening a menu in Select still clears transient tools. The menu's own hit
        // handler refreshes Properties and the board if it changes the selection.
        const at=pointer;
        resetTools();pointer=at;
        info("Ready");
      }
    });
    c.addEventListener("dblclick",e=>{if(!mine())return;const p=view.screenToWorld(screen(e));
      if(liveTools.some(t=>t.double?.(p,e))){e.preventDefault();e.stopPropagation();return;}
      if(tool!=="select")return;
      // Altium: double-click a board object to edit it in Properties (Ctrl/⌘+double-click cross-probes).
      if(e.ctrlKey||e.metaKey)return;
      if(pcb()){const hit=pickAt(p);if(hit){pointer=p;choose(hit.id);act("board-properties");e.preventDefault();}return;}if(globalThis.WaffleSchObjects?.dblclick(pickAt(p),p,schCtx()))e.preventDefault();});
    c.addEventListener("focus",()=>{if(!mine())activatePane(pane());fitRevealed();});
  }
  // The key held for Pan, until it is let go. One that also turns the selection turns it then (tap), unless a press came first.
  let panKey=null;
  const panHeld=()=>!!panKey||showing(),keyName=e=>e.code||e.key;
  function holdPan(e,tap=null){panKey={key:keyName(e),tap};}
  function endPanKey(){const tap=panKey?.tap;panKey=null;tap?.();}
  addEventListener("pointerdown",()=>{if(panKey)panKey.tap=null;},true);
  // (macOS sends no key-up for a key let go while ⌘ is down.)
  addEventListener("keyup",e=>{if(panKey&&(keyName(e)===panKey.key||e.key==="Meta"))endPanKey();},true);
  // Another key: what was tapped comes before it.
  addEventListener("keydown",e=>{
    if(!panKey?.tap||keyName(e)===panKey.key||/^(?:Shift|Control|Alt|Meta)$/.test(e.key))return;
    const {tap}=panKey;panKey.tap=null;if(e.key!=="Escape")tap();
  },true);
  function pointerHere(){
    return pointer || view.screenToWorld([canvas.clientWidth/2,canvas.clientHeight/2]);
  }
  // The keyboard's cursor: the pointer stands at the grid point nearest to p until the mouse moves.
  function cursorTo(p){
    if(only2D())return;
    const step=A.snapStep(doc());
    pointer=p.map(v=>A.snap(v,step));keyboardPoint=true;
    if(drag?.sticky)moveDrag(pointer,view.worldToScreen(pointer));
    showCoords(pointer);draw();
  }
  // 3D layout view: view3d.js loads on the first press of 3 and overlays the pane's stage.
  function in3D(p){return !!(p&&globalThis.Waffle3D?.isOpen?.(p.stage));}
  const close3D=()=>{if(in3D(activePane))Waffle3D.close(activePane.stage);};
  // Which way the screen shows the board: a step along the screen's axes as one along the board's, in the view that is
  // open; and a turn as the screen shows it as one of the board, the other way round when it is seen from below.
  const boardStep=v=>in3D(activePane)?Waffle3D.boardStep(v,activePane.stage):view.boardStep(v);
  function boardTurn(deg){const [a,b]=boardStep([1,0]),[c,d]=boardStep([0,1]);return a*d-b*c<0?-deg:deg;}
  let load3DBusy=false;
  function load3D(then){
    const L=globalThis.WaffleLazy;
    if(L?.has("Waffle3D")){then();return;}
    if(load3DBusy)return;
    const fail=()=>{load3DBusy=false;info("The 3D view could not be loaded. Use File → Export → 3D model… instead.");};
    if(!L){fail();return;}
    load3DBusy=true;info("Loading 3D view…");
    L.need("Waffle3D").then(()=>{load3DBusy=false;then();},fail);
  }
  function view3dCtx(){
    const p=activePane,owner=project,ownerFolder=folder();
    const paneDoc=()=>project!==owner?null:p===activePane?doc():panes.includes(p)?docById(p.docId):null;
    return {doc:doc(),defs,defsOf:()=>defs,project:owner,stage:p.stage||$("canvas-stage"),info,revision:()=>revision,document:()=>paneDoc()||null,currentProject:()=>project,units:unit,
      alive:()=>panes.includes(p)&&project===owner,holdIdle:editPipeline?.holdIdle,view2d:()=>p.view?.camera(),folder:()=>project===owner?folder():ownerFolder,activate:()=>{if(p!==activePane&&panes.includes(p))activatePane(p);},closed:()=>draw(),exportFile:WaffleIO.exportFile,
      edit:(fn,label,touched)=>{if(p!==activePane&&panes.includes(p))activatePane(p);return edit(fn,label,touched);},
      readOnly:()=>{if(p!==activePane&&panes.includes(p))activatePane(p);return readOnly();},
      only2D,refused,boardTurn,drag:drag3D,
      selection:()=>{const d=paneDoc();return !d?[]:p===activePane?[...selectedIds]:linkedIds(d,doc(),selectedIds);},
      // What a press on an object selects in 3D. The filter counts; the layers hidden in 2D do not.
      pick:id=>{if(p!==activePane&&panes.includes(p))activatePane(p);installPCBEdit();return picked(doc().items.find(i=>i.id===id),i=>!pcbEdit||pcbEdit.selectable(i));},
      select:ids=>{if(p!==activePane&&panes.includes(p))activatePane(p);const have=new Set(doc().items.map(i=>i.id));assignSelection(ids.filter(id=>have.has(id)));inspect();syncTools();draw();}};
  }
  // Escape or a right-click ends the stage under way; the tool stays. False with nothing under way but what is held.
  function finishStage(){
    const live=liveTool();if(!live||live===held)return false;
    const text=finishLive(live);
    if(live.again&&tool!=="select")info((text?text.replace(/\.?$/,". "):"")+live.again);
    return true;
  }
  let keyEvent=null;
  function executeKey(action,param=undefined,nextChord=null){
    if(drag?.finishing&&action!=="escape")return afterDocumentGesture(()=>executeKey(action,param,nextChord));
    if(keyEvent&&globalThis.WaffleRouteFeel&&useRouter())WaffleRouteFeel.spaceTapped(action,keyEvent);
    const own=(param===undefined||action==="nudge")&&toolCommand(action);
    if(own){own(param);return;}
    if(action==="escape"&&escapeLoading()||in3D(activePane)&&Waffle3D.command(action,activePane.stage,param)||refused(action))return;
    // At rest a key that also means Pan turns when it is let go. What is in the hand turns at once.
    if(/^rotate(?:-c?cw)?$/.test(action)&&keyEvent&&tool==="select"&&!drag&&!carrying()&&!in3D(activePane)&&WaffleKeymap.pansToo(keyEvent,keyState(keyEvent))){
      const at=current;holdPan(keyEvent,()=>{if(current===at)executeKey(action);});return;
    }
    const again=()=>executeKey(action,param,nextChord);
    if(!ready(action,again)||lazyGate(action,again,nextChord))return;
    switch(action){
      case "escape":{
        // One press does one thing: the drag in the hand, then the newest of a module's mode and the tool's stage, then
        // the tool, then the selection. (What is open and has the focus took the key before it came here.)
        const moved=!!drag,newest=heldDrag()||!moved&&liveTools.find(t=>t.live());
        if(newest?.drag||newest?.mode&&!toolNewest){newest.cancel();return;}
        if(!moved&&finishStage())return;
        endDrag(true);setTool("select");if(!moved)choose(null);return;}
      case "deselect":noteStart();rest();choose(null);return;
      case "fit-document":case "fit-objects":{
        const scope=action==="fit-document"?"document":pcb()?"board":"objects";
        glide(()=>{view.fit(doc(),defs,scope);refScale=view.scale()||1;});draw();return;}
      case "rotate-ccw":case "rotate-cw":{
        if(!pcb())transformSheet(action);else {installPCBEdit();pcbEdit?.act(action);}
        return;}
      case "grid-next":{
        // G steps up through the presets of the current unit; Shift+G steps down.
        const sizes=U.presets(unit(),doc().kind),g=doc().grid;
        const next=param===-1?[...sizes].reverse().find(n=>n<g-1e-9)??sizes.at(-1):sizes.find(n=>n>g+1e-9)??sizes[0];
        edit(()=>{doc().grid=next;},undefined,[{doc:doc(),items:[],fields:["grid"]}]);info(gridText());return;}
      case "grid-picker":case "grid-custom":{
        const target={scope:"document",documentId:doc().id,path:["grid"]};
        WaffleEditorKeys.gridPicker(doc().grid,action==="grid-custom",(value,entry)=>{
          const fields=globalThis.WaffleNumericFields,d=docById(target.documentId);
          if(!d)return;
          // The grid, and what was typed for it (kept with the document or the project).
          if(value!==d.grid || entry || fields?.stored(project,target))edit(()=>{d.grid=value;fields?.remember(project,target,entry);},undefined,[{doc:d,items:[],fields:["grid"]},{fields:["numericExpressions"]}]);
          info(gridText());
        },{unit:unit(),kind:doc().kind,target});return;}
      case "layer-controls":if(pcb()){WafflePCBLayerBar.controls();syncTools();}return;
      case "length-key":{if(!lengthSession)return;updateTuning(pointer);const r=lengthSession.key(param);if(r?.properties){lengthProperties(r.properties);return;}if(r?.gauge?.text)info(r.gauge.text);draw();return;}
      case "view-2d":close3D();if(globalThis.WaffleStackup?.isPlanning()){WaffleStackup.setPlanning(false);inspect();}info("2D layout mode");draw();return;
      case "view-3d":{if(!pcb())return;const focusMoved=watchFocus();load3D(()=>{if(!pcb())return;rest();Waffle3D.open({...view3dCtx(),focusMoved});});return;}
      case "view-planning":if(!pcb())return;close3D();if(globalThis.WaffleStackup?.setPlanning){if(WaffleStackup.setPlanning(true)===false)info("Rigid-flex support is not loaded.");else{info("Board planning mode: regions and bend lines");draw();}}else info("Board planning mode arrives with rigid-flex support.");return;
      case "view-config":if(pcb()&&globalThis.WaffleViewConfig)WaffleViewConfig.toggle(viewConfigCtx);return;
      case "pan-hold":if(keyEvent)holdPan(keyEvent);return;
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
      case "route-via":if(routeSession?.addVia){const r=routeSession.addVia();if(r?.ok&&r.layer){showLayer(r.layer);syncTools();}if(r?.message)info(r.message);routePointer=null;draw();}return;
      case "route-autoshrink":if(routeSession?.toggleAutoShrink){routePrefs.autoShrink=routeSession.toggleAutoShrink();info("Diff pair auto-shrink "+(routePrefs.autoShrink?"on":"off"));routePointer=null;draw();}else{routePrefs.autoShrink=routePrefs.autoShrink===false;info("Diff pair auto-shrink "+(routePrefs.autoShrink?"on":"off"));}return;
      case "route-transition":{const list=globalThis.WaffleDiffPair?.transitions||["mitered","rounded","step"];
        routePrefs.transition=routeSession?.cycleTransition?routeSession.cycleTransition(1):list[(list.indexOf(routePrefs.transition||list[0])+1)%list.length];
        info(globalThis.WaffleDiffPair?.transitionNames?.[routePrefs.transition]||routePrefs.transition);routePointer=null;draw();return;}
      case "route-width":if(routeSession?.nextWidth){sayWidth(routeSession.nextWidth(param===-1?-1:1));routePointer=null;inspect();draw();}return;
      case "route-via-size":if(routeSession?.nextVia){const v=routeSession.nextVia(param===-1?-1:1);routePointer=null;if(v?.diameter)info("Via "+len(v.diameter)+" / "+len(v.drill));inspect();draw();}return;
      case "route-arc":if(routeSession&&globalThis.WaffleRouteFeel){info(WaffleRouteFeel.arcKey(routeSession,param));routePointer=null;draw();}return;
      case "route-back":laid()?.back?.();return;
      case "cursor-step":{
        const by=boardStep(param);
        cursorTo(pointerHere().map((v,n)=>v+by[n]*doc().grid));return;}
      case "nudge":nudgeSelection(...boardStep(param).map(v=>v*doc().grid),true);return;
      case "place-at-pointer":{
        pointer=param??pointerHere();return clickTool(tool==="paste"?pastePoint(pointer):snapAt(pointer));}
      case "select-at-pointer":assignSelection(picked(pickAt(pointerHere())));chromeLater("selection");draw();return;
      case "tool-properties":{
        if(!pcb()&&globalThis.WaffleSchPlace?.popover(placeCtx()))return;
        // With objects selected the panel shows theirs, not the tool's.
        if(pcb()&&tool!=="select"&&selectedIds.size){single(null);inspect();}
        globalThis.WaffleWorkbench?.revealPanel?.("properties");syncTools();
        const field=$("inspector").querySelector('[aria-label^="Width ("],[aria-label="Net"]');
        field?.focus();field?.select?.();return;}
      case "zoom-at":view.zoom(param,view.worldToScreen(pointerHere()));draw();return;
      case "keep-routing":case "prefix-cancel":return;
      case "drawing-only":info("Delete and Cut here leave the drawing alone. Click the drawing, then press the key again.");return;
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
  const designClipboard=WaffleSelectionClipboard.install({
    // A cut holds what it takes off the document, so that a paste puts back just that.
    capture(cut){
      const free=!cut?{}:!refused("cut")&&ready("cut")&&deletable({cut:true});
      return free&&WaffleEditSelection.capture(doc(),defs,free.items?new Set(free.items.map(i=>i.id)):selectedIds,cut,project.blobs,project);
    },
    store:storeSelection,local:()=>clipboard,attachment:file=>showing()&&readOnly()||placeAttachment(file,pointer,"paste"),memberFiles:rows=>globalThis.__waffleCopyNativeDocuments(rows),
    place:clip=>beginPaste(clip),report:info,context:()=>doc(),revision:()=>revision});
  const shortcuts=WaffleEditorKeys.create(executeKey,text=>{
    if(text){shortcutStatus||=$("status")?.textContent||"Ready";info(text);}
    else if(shortcutStatus){info(shortcutStatus);shortcutStatus="";}
  },(event,command)=>{
    if(!command.run)return !showing()&&designClipboard.nativeShortcut(event,command.action);
    if(!showing()||!refused(command.id))return false; // an extension's own command, or a macro
    event.preventDefault();return true;
  });
  let heldShortcuts=null;
  function clearShortcuts(){heldShortcuts=null;shortcuts.clear();}
  WaffleEditorKeys.onLost(()=>{panKey=null;clearShortcuts();});
  document.addEventListener("pointerdown",clearShortcuts,true);
  for(const type of ["pointerdown","keydown"])document.addEventListener(type,nextInput,true);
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
  // Whether objects follow the pointer: placed, pasted, picked up by Move object, or dragged.
  const carrying=()=>!!(drag?.copy?.plan||tool==="place"&&pending||tool==="paste"&&paste||tool==="move-object"&&movingObject||tool==="sch-place"||
    drag?.kind==="move"&&!drag.segment&&!drag.finishing);
  // Whether Rotate turns something now, or (ended) once the live operation that it ends first is over.
  function canRotate(ended){
    return !!toolCommand("rotate-ccw")||(pcb()?(carrying()||tool==="select"&&!drag&&(ended||!liveTool())&&selectedIds.size>0)&&(!pcbEdit||pcbEdit.turns()):sheetTurns());
  }
  function keyState(e){
    const docView=!!(e.target?.closest?.(".doc-view:not([hidden])")
      || (document.body.classList.contains("document-view-active") && (e.target===document.body||e.target===document.documentElement||e.target===canvas)));
    return Object.assign(WaffleKeymap.stateOf({
      kind:doc().kind,documentId:current,canvas:!docView&&e.target===canvas,tool,count:selectedIds.size||+!!toolCommand("nudge"),field:!!fieldSel,held:carrying(),
      dragging:drag?.kind==="move"&&!!drag.before,sticky:!!drag?.sticky,busy:!!(pan||drag||laid()||!showing()&&liveTools.some(t=>t.live())),tuning:!!lengthSession,cursorAt:keyboardPoint,view3d:in3D(activePane),bus:!!routeSession?.bus,get rotatable(){return canRotate();},
      get corners(){return !!toolCommand("route-bend");},get takesBack(){return !!toolCommand("delete");},get canProperties(){return !!toolCommand("tool-properties");},
      get allLocked(){return selectedIds.size>0&&selectedItems().every(A.locks.is);}}),{
      picked:!!keyFrom&&keyFrom===WaffleEditorKeys.panelOf(e.target),
      modal:!!(modalOpen()||(pop=>!!pop&&(pop.contains(e.target)||e.target===document.body))(document.querySelector(".ui-popover[data-modal]"))),docView,docked:!!e.target.closest?.("dialog[open], .ui-tool-surface, .ui-tool-strip-lead, .ui-tool-strip-end")});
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
    if(heldShortcuts)heldShortcuts.events.push(new KeyboardEvent(e.type,e));
  });
  function handleShortcut(e){
    if(!e.defaultPrevented)inputPanel=null; // the panel left the key to the key map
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
  // A tool in its own window takes the keys a docked one does: true when a command took this one.
  const toolShortcut=e=>shortcuts.handle(e,{...keyState(e),docked:true});
  // A command that is still loading, then the drag in the hand, takes Escape before a 3D tool or anything open over the
  // canvas, and before a finger's contact is let go (canvas-input.js). In a dialog Escape is the dialog's.
  // Listeners on the window still hear it: extensions.js counts each one.
  addEventListener("keydown",e=>{
    if(e.key!=="Escape"||e.isComposing||modalDialog())return;
    const inHand=heldDrag();
    if(!inHand&&(!drag||drag.sticky||drag.finishing)&&!lazyWaiting.size)return;
    e.preventDefault();e.stopPropagation();clearShortcuts();
    if(escapeLoading())return;
    if(inHand)inHand.cancel();else executeKey("escape");
  },true);
  // A grid that owns design history resolves those bindings before its cell keys.
  document.addEventListener("keydown",e=>{if(WaffleEditorKeys.ownsHistory(e.target))handleShortcut(e);},true);
  document.addEventListener("keydown",e=>{if(!WaffleEditorKeys.ownsHistory(e.target))handleShortcut(e);});
  window.addEventListener("atrium-command",e=>{act(e.detail);syncChecks();});
  window.addEventListener("dragover",e=>e.preventDefault());
  window.addEventListener("drop",e=>{
    e.preventDefault();
    if(dialog?.open||showing()&&readOnly())return;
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
      const owner=PS.capture(navHost,{revision:true}),source=doc();
      const start=drop=>owner()&&doc()===source?drop.handle(target,navHost,()=>true):true;
      (receiver ? Promise.resolve(start(receiver)) : WaffleLazy.need("WaffleDropEditor").then(start))
        .then(handled=>{if(!handled&&owner())fallback();}).catch(error=>info(error.message));
    }else fallback();
  });
  const flushParkedProjects=(reason="exit")=>workspace.flushParked(reason,dirty,info);
  window.addEventListener("pagehide",()=>{if(isDirty())persist();flushParkedProjects("exit");});
  matchMedia("(max-width:620px)").addEventListener?.("change",e=>{
    document.body.classList.toggle("hide-left",e.matches);document.body.classList.toggle("hide-right",e.matches);syncTools();draw();});
  const pcbEditContext={shared:globalThis.WaffleShared,doc,onLost:WaffleEditorKeys.onLost,defs:()=>defs,
    activeProjectId:()=>activeEntry?.id||null,projectEpoch:()=>activeEntry?.projectEpoch,authoredRevision:()=>authoredRevision,folderProject:folder,
    // selectable with the view's options read once, for a pass over many objects (an object snap).
    selector:()=>{const d=doc(),o=lineOpts();return i=>view.selectable(i,d,o,defs)&&(!pcbEdit||pcbEdit.selectable(i));},project:()=>project,pcb,view:()=>view,canvas:()=>canvas,stage:()=>activePane.stage,
    selection:()=>selectedIds,selectedItems,primary:()=>selected,selectionVersion:()=>selectionVersion,
    select:(ids,primary)=>{assignSelection(ids,primary);inspect();syncTools();draw();},selectable,selectionFiltered:()=>inspectorHost.selectionFiltered(),
    edit,settle:()=>settle(),field,info,lastInfo:()=>said,draw,syncChecks,inspect:()=>inspect(),refreshDefs:()=>refreshDefs(true),unit,len:mm=>len(mm),parseLength:t=>U.parse(t,unit()),unitValue:mm=>U.value(mm,unit()),
    layers:()=>currentLayers(),hiddenLayers:()=>hidden,layerName:l=>WaffleLayers.name(l),revision:()=>revision,drag:()=>drag||pan,held:()=>selectedItems(drag.ids),hit:p=>view.hit(doc(),defs,p,lineOpts()),
    // (A dropped drag that waits for the router is still one: a turn pressed before the drop waits with it.)
    mode:()=>carrying()&&drag?.kind!=="move"?"hand":drag?.kind==="move"&&!drag.segment?"drag":"select",
    inHand,followDesignators,boardTurn,
    // run(riders) changes the objects and returns the undo journal's hint for it; again() turns them the same way later.
    turnDrag:(run,again)=>turnDrag((touched,riders)=>{
      const d=drag,{items,library,fields}=run(riders);
      for(const item of items)touched.add(item);
      if(library){(d.flipLibrary??=[]).push(...library);refreshDefs(true);}
      d.flipFields=[...new Set([...(d.flipFields||[]),...(fields||[])])];
      d.anchor=WaffleEditSelection.originOf(d.item).slice();
      (d.turns??=[]).push(again);
    }),
    onFlipBoard:f=>{const want=f?"Bottom":"Top";if(!routeSession&&currentLayers().includes(want)&&!hidden.has(want))setActiveLayer(want);},
    zoomTo:ids=>{const s=new Set(ids),items=doc().items.filter(i=>s.has(i.id));if(items.length){glide(()=>view.fit({...doc(),outline:[],items},defs,"objects"));draw();}}};
  function installPCBEdit(){
    if(pcbEdit || !globalThis.WafflePCBEdit)return;
    pcbEdit=WafflePCBEdit.install(pcbEditContext);
    syncChecks();
    inspect();
  }
  // Navigation host for palette.js, crossprobe.js, drc-view.js, nets-panel.js and pcb-list.js.
  function paneInfo(p){
    const active=p===activePane;
    // covered: the 2D canvas is out of sight (a document view, or the 3D view open or loading), so its background work waits.
    return {canvas:p.canvas,view:p.view,docId:active?current:p.docId,active,covered:!!p.covered||in3D(p)||lazyWaiting.get("view-3d")?.pane===p,
      options:active?{hidden,layer,layerMode,transientGeometry:!!drag?.before}:{...p.state,transientGeometry:p.docId===current&&!!drag?.before}};
  }
  function paneOwner({view,docId,active}){
    return panes.find(p=>p.view===view&&(p===activePane)===active&&(active?current:p.docId)===docId);
  }
  // window.__waffleOpeningProject: the native host (Finder, Open Recent, a new window) or a project window asked
  // this page to open a project. Every open ends here once; `selected` when the host handed over files and waits
  // for the outcome. One of those opens that the host refused shows why in a dialog (Home covers the status bar).
  // While Home still shows, the launch start-up then runs as for a launch with no file (each step runs once).
  function finishedOpening(opened,{selected=true,error=null}={}){
    const held=globalThis.__waffleOpeningProject===true;
    if(selected)globalThis.WaffleHost?.finishedOpening?.(opened);
    globalThis.__waffleOpeningProject=false;
    if(!held)return;
    if(opened===true||!starter)launchHeld=false;
    const resume=launchHeld;
    const start=()=>{if(resume&&starter){startWorkbench();WaffleAutosave.resumeLaunch();}};
    if(error)fileUI().then(ui=>ui.report([error.message],"Couldn’t open this file")).catch(e=>info(e.message)).finally(start);
    else start();
  }
  // Without a Home fit waiting for layout, the workbench loads at once.
  function startWorkbench(){
    if(!homeFit&&!globalThis.__waffleOpeningProject)prepareWorkbench().then(()=>{inspect();syncTools();},e=>info(e.message));
  }
  function prepareWorkbench(p=project,{starterView=starter}={}){
    const modules=["WafflePCBEdit","WaffleDock","WaffleWireEdit","WaffleAutoWire","WaffleTabDrop","WaffleTooltip","WaffleSurfaceMotion","WaffleExtensions"];
    // A PCB can be activated synchronously from another document or a split pane.
    if(p.documents.some(d=>d.kind==="pcb"))modules.push("WaffleConnectivity");
    if(!starterView)modules.push("WaffleProjectTree");
    if(p.documents.some(d=>d.items.some(i=>i.kind==="part")))modules.push("WaffleSchFields");
    // board-edit.js settle rebuilds stale teardrops with WaffleTeardrops (and its router): load it with the board.
    if(p.documents.some(d=>d.kind==="pcb"&&d.items.some(i=>i.teardropStyle)))modules.push("WaffleTeardrops");
    // It takes attached dimensions along with WafflePCBDraw.
    if(p.documents.some(d=>d.kind==="pcb"&&d.items.some(i=>i.dimension)))modules.push("WafflePCBDraw");
    const install=()=>{installPCBEdit();installTabDrop();attachExtensions();};
    if(globalThis.WaffleLazy?.has(modules)){install();return Promise.resolve();}
    return WaffleLazy.need(modules).then(install);
  }
  const navHost={
    in3D:covered3D,only2D,mayStart,cursorTo,unlocked,
    setField(items,key,value,o){
      // A sheet that has just opened may still be loading its transform.
      if((o?.doc||doc()).kind==="schematic"&&["x","y","angle","mirror","vertex"].includes(key)&&!globalThis.WaffleSchPlace){
        const owner=PS.capture(navHost,{document:true,revision:true});
        return WaffleLazy.need("WaffleSchPlace").then(()=>owner()&&navHost.setField(items,key,value,o));
      }
      installPCBEdit();return pcbEdit.setField(items,key,value,o);
    },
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
    projectEpoch:()=>activeEntry?.projectEpoch,authoredRevision:()=>authoredRevision,afterWorkspaceGesture,
    folderProject:folder,saveAll:o=>save({...o,all:true}),savedWritePending:()=>folderPending,
    beginFolderAdoption,canLeave:t=>!folderAdoption||t===folderAdoption,
    requireProjectClosure:o=>folder()?.requireClosure(o)||(mirrorWorkspace()?Promise.reject(Error(WHOLE_PROJECT)):Promise.resolve(project)),
    // The frozen revisions' chunks, which a folder project reads on demand (folder-project.js revisionStore).
    requireRevisions:()=>folder()?.revisionStore?.()||Promise.resolve(project.revisionStore),
    // The saved bytes of unchanged documents, which a revision's snapshot reuses (folder-project.js savedOwners).
    savedDocuments:()=>folder()?.savedOwners?.()||Promise.resolve(null),
    // The design's files as a save would leave them (folder-project.js designFiles): a revision's snapshot.
    designFiles:override=>folder()?.designFiles?.(override)||Promise.resolve(null),
    // A release is a point Undo does not cross (revisions-ui.js): a released revision's label is never free again.
    sealHistory:o=>sealHistory(!!o?.read),
    selection:()=>[...selectedIds],selectedItems,fieldFocus,tool:()=>tool,
    // The tool buttons' pressed, disabled, hidden and named states, as after an action (bars.js redraws the Active Bar).
    // lastInfo: what the status bar was last told; after edit() returned false, why.
    syncTools:()=>{syncToolTitles(true);syncTools();},syncChecks,units:unit,info,lastInfo:()=>said,edit,act,handOver,refusal,showing,commitFields,executeKey,keyState,toolShortcut,clearShortcuts,
    // Whether a key sequence has begun and waits for its next key.
    sequencePending:shortcuts.pending,
    // Whether the key for Pan is held, or a presentation runs: a press then pans, so a tool leaves it alone. A surface
    // with keys of its own (a library editor) tells of the key with holdPan(event, tap); tap is what the key does when it
    // is let go without a press.
    panHeld,holdPan,revealInspector,prepareWorkbench,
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
    exportFile:(name,text)=>WaffleIO.exportFile(name,text),openURL:url=>WaffleShell.openURL(url),
    canvas:()=>canvas,view:()=>view,zoomPercent,setZoomPercent,panes:()=>panes.filter(p=>p.view).map(paneInfo),paneCoverage,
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
    editInProgress:()=>!!pan||!!drag||!!laid(),
    // The contract of a live operation kept by a module (pcb-draw-ui.js, drawing-ui.js): see liveTools. A mode is added
    // each time before it starts, which ends what is live and puts it first; its keys come from the canvas, as a tool's
    // do, not from a field used before. False when the view or the document refuses the mode: it then does not start.
    addLiveTool(t){
      if(t.mode){if(!mayStart(!!t.edits))return false;endModes(t);setTool("select");}
      if(liveTools.includes(t))liveTools.splice(liveTools.indexOf(t),1);
      liveTools.unshift(t);takeUp(t);
      if(t.mode){toolNewest=false;focusCanvas();}
    },
    toolAt(p,scale,e){for(const t of liveTools){const hit=t.at?.(p,scale,e);if(hit)return hit;}return null;},
    // (In a second window, what it laid shows once the promise it gives settles.)
    liveTool,settle(){submitted=null;settle();return submitted;},
    focusMoved,watchFocus,afterWait,
    // Whether Escape has something to end before it comes to the selection.
    takesEscape:()=>lazyWaiting.size>0||tool!=="select"||held.live()||liveTools.some(t=>t.live()),
    captureViewState(){
      if(in3D(activePane)||!canvas.clientWidth||!canvas.clientHeight)return null;
      return {documentId:current,camera:view.camera(),viewport:{pixelWidth:canvas.clientWidth,pixelHeight:canvas.clientHeight},
        ...(pcb()?{layers:{hidden:[...hidden],active:layer,mode:layerMode}}:{})};
    },
    applyViewState(state){
      if(state.documentId!==current||navHost.editInProgress()||in3D(activePane))return false;
      if(pcb()&&state.layers){
        hidden=new Set(state.layers.hidden);layerMode=state.layers.mode;showLayer(state.layers.active);
      }
      homeFit=openFit=null;refScale=state.camera.referenceScale;view.restoreCamera(state.camera);
      assignSelection(state.selection,state.selection[0]??null);setHighlight(state.netHighlight||"");
      selectComponent();syncTools();inspect();draw();return true;
    },
    captureWorkspaceSplit(){const s=paneHost.splitState();return s&&otherPane()?.docId?{direction:s.orientation,ratio:s.ratio,secondary:otherPane().docId}:null;},
    async applyWorkspaceSplit(active,split){
      const owner=PS.capture(navHost);
      if(!split){closeSplit(true);if(folder()?.localState.split)paneHost.saveSplit();}
      await selectDocument(active);
      if(!owner()||current!==active)return;
      if(split)await openSplit(split.direction,split.secondary,{focus:false,ratio:split.ratio});
      if(owner())refresh();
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
    handOver,shared:globalThis.WaffleShared,isStarter:()=>starter,setPref(k,v){if(k==="pcb.trackWidth"){if(!routeWidthSet&&v>0)routeWidth=+v;return true;}v=!!v;if(k==="routing.liveReturnPath"){globalThis.WaffleNavCommon?.setChecked?.("return-path-live",v);if(v&&routeSession&&!globalThis.WaffleReturnPath)WaffleLazy.need("WaffleReturnPath").then(()=>draw(),()=>{});else draw();return true;}if(k==="schematic.hopOvers"){const d=doc();if(d?.kind==="schematic"&&!!d.hopOvers!==v)edit(()=>{if(v)d.hopOvers=true;else delete d.hopOvers;},undefined,[{doc:d,items:[],fields:["hopOvers"]}]);return true;}if(k==="pcb.rerouteOnDrag")dragPrefs.enabled=v;else if(k==="pcb.smartGuides")smartGuides=v;else if(k==="pcb.designatorsFollow")designatorFollow=v;else if(k==="pcb.showRatsnest"){if(showUnrouted!==v){showUnrouted=v;inspect();draw();navEmit("unrouted");}}else if(k==="pcb.hud"){if(pcbEdit?.state&&!!pcbEdit.state.hud!==v)pcbEdit.act("hud");}else return false;syncTools();return true;},
    highlight:()=>highlight,highlightMembers:schematicHighlight,highlightSelected:()=>!!highlight&&highlightSelectionVersion===selectionVersion,setHighlight,clearHighlight:()=>clearHighlight(),
    // altium-keys.js: point picks, hit tests in world coordinates and the live router's presets.
    pickPoint:(t,o)=>pickPoint(t,o),hitAt:p=>view.hit(doc(),defs,p,lineOpts()),enclosed:b=>view.enclosed(doc(),defs,b,lineOpts()),picked,pickAt,
    selectableItems:()=>doc().items.filter(i=>selectable(i)),beginStickyMove,boardStep,boardTurn,drag:()=>drag||pan,dragPreview:()=>dragPreview,setLayer:v=>setActiveLayer(v),
    routeTool:()=>routeSession?{presets:()=>routeSession?.presets?.()||null,state:()=>routeSession?.state||{},
      refresh(){routePointer=null;draw();},
      setWidth(w){const r=routeSession?.setWidth?.(w);sayWidth(r);routeWidth=r||routeWidth;routeWidthSet=true;routePointer=null;draw();return r;},
      setVia(v){const r=routeSession?.setVia?.(v);routePointer=null;draw();return r;}}:null,
    showUnrouted:()=>showUnrouted,
    connections:()=>pcb()?view.boardConnectivity(doc(),defs):null,
    allowsHover:c=>tool==="select"&&!drag&&!pan&&!panHeld()&&!in3D(panes.find(p=>p.canvas===c))&&!dialog?.open,
    hit(c,x,y,all){
      const p=panes.find(q=>q.canvas===c);if(!p?.view)return null;
      const b=c.getBoundingClientRect(),pt=p.view.screenToWorld([x-b.left,y-b.top]),d=paneDoc(p);if(!d)return null;
      const o=paneOpts(p,all?pickOpts:lineOpts);
      // all: every object under the point, topmost first (touch taps cycle through them).
      if(all)return hitList(p.view,d,pt,o);
      return {doc:d,item:p.view.hit(d,defs,pt,o),point:pt,pane:paneInfo(p)};
    },
    pressTakes(e){const q=panes.find(q=>q.canvas===e.target);return q?.view&&paneDoc(q)?pressTakes(q.view.screenToWorld(screen(e,q.canvas)),e,q):null;},
    zoomTo(box,options){if(!box||!globalThis.WaffleNavCommon)return;glide(()=>view.restoreCamera(WaffleNavCommon.cameraFor(box,canvas.clientWidth||800,canvas.clientHeight||600,view.camera(),options)));draw();},
    centerOn(p){glide(()=>view.restoreCamera({...view.camera(),cx:p[0],cy:p[1]}));pointer=p;keyboardPoint=true;writeCoords(p);canvas.focus();draw();},
    // Taken as a command starts: focusMoved then tells Messages whether to take the keyboard.
    messageContext:()=>({project,currentProject:()=>project,info,exportFile:WaffleIO.exportFile,focusMoved:watchFocus(),
      select:id=>{const owner=project.documents.find(d=>d.items.some(i=>i.id===id));if(owner&&owner.id!==current)selectDocument(owner.id);choose(id,true);},
      locate:locatePoint}),
    redraw,redrawPourLOD,invalidate({overlay=false}={}){navVersion++;if(overlay)drawPointer();else draw();},
    // The channel (sheet instance) on view changed (channel-tabs.js, connection-preview.js): the tabs, Properties, the
    // canvas and the "instance" listeners follow it, in one frame however often it is said.
    instanceChanged(){syncChannelTabs();chromeLater(false);navHost.invalidate();navEmit("instance");},
    invalidateDocument(id,artwork=false,changed){
      for(const p of panes)if((p===activePane?current:p.docId)===id){
        if(artwork)p.view?.invalidate?.(docById(id),changed);
        paneRepaint(p);
      }
    },
    /* annotate: pointer-only overlay frame */redrawOverlay:()=>drawPointer(),
    // Derived data (live pours): change the document without an undo checkpoint and without
    // clearing redo; history keeps the copper that matched each snapshot. A clean project stays clean.
    // persistDerived: whether Save keeps the change (default: all but live pour copper, which Save reads);
    // true also asks an autosave (interruptedRefill's marker, a collaborator's edit). In a folder the journal
    // is synced first, so a kept change reaches the folder session even right after the folder opened.
    // Returns the hints of the dimensions that followed it (WaffleBoardEdit.followDimensions).
    derive(fn,{source,touched,persistDerived}={}){
      // (Copper touches nothing a move holds, so it lands under it.)
      const pours=source==="pours",resume=pours?null:clearForEdit(touched,{derived:true}).resume;
      if(folder())(UNDO||=globalThis.WaffleUndoStore)?.sync?.(project);
      try{
        fn();
        const followed=!pours&&globalThis.WaffleBoardEdit?.followDimensions(project,touched)||[];
        change({source,touched:touched&&[].concat(touched,followed),derived:true,persistDerived});
        return followed;
      }finally{resume?.();}
    },
    // The declaration of an edit that rewrites the project as a whole (an import merged in, a revision
    // or a draft restored): every document with all its objects and fields, the library and the
    // project's fields. Pass the function itself, so that it names the documents the edit leaves. library: the
    // library as a whole (true, the default), the definitions the edit changed (a list), or none (false).
    touchedAll:(library=true)=>[...project.documents.map(d=>({doc:d,items:d.items,fields:true})),{library},{fields:true}],
    stageEdit:editPipeline?.stage,holdEditFrom:editPipeline?.holdFrom,
    // {frame:true}: the listener shows something and need not run in the task that changed it (frameEmit).
    on(t,f,o){const all=o?.frame?frameListeners:navListeners;if(!all.has(t))all.set(t,new Set());all.get(t).add(f);return ()=>all.get(t).delete(f);},
    // Edits only: the "change" of an edit, without those that show a project (announceChange).
    onEdit(f,o){return navHost.on("change",d=>{if(d!==SHOWN)f(d);},o);},
    routeSelectedNet(net){
      if(!pcb()||!net)return;
      if(!ensureCopperLayer())return;
      const pair=globalThis.WaffleDiffPair?.find(doc(),net);
      if(setTool(pair?"route-diffpair":"route")===false)return;
      routeFromNet=pair?[pair.positive,pair.negative]:[net];
      setHighlight(net);armRouter();focusCanvas();info("Choose a pad or track of "+routeFromNet.join(" or ")+".");
    },
    addRenderer(f){navRenderers.add(f);return ()=>navRenderers.delete(f);},setCursor,clearCursor,routeSessionNow:()=>routeSession,startRoute(s){if(!mayStart()){s.cancel();return false;}const p=pointer;resetTools();pointer=p;single(null);useTool("route");routeSession=s;routeRead=authoredRevision;if(s?.state?.layer)showLayer(s.state.layer);syncTools();inspect();draw();},
    registerAction(id,f){navActions.set(id,f);},
    // integ-ui: the Properties panel's row helpers, so module sections look like the editor's.
    ui:inspectorHost.ui,
    // Autosave and recovery (autosave.js), recent projects (palette.js), board modules that load after first paint (lazy.js).
    // History panel (history-panel.js): the undo states, and jumps of n steps or to an alternate branch's state.
    undoSteps:()=>({history,future}),historyGo:(n,tree)=>undo(n>0,n,tree),
    fileSession:()=>fileSession,importSession,importSessionChanged,
    restoreImportSession:input=>fileUI().then(ui=>ui.restoreImported(input,navHost)),
    showImportReport(result,ids,names,options){const s=fileSession;return WaffleLazy.need("WaffleImportReports").then(r=>s===fileSession&&r.show(r.remember(s,result,ids,names,options)));},
    isDirty,markUnsaved(){starter=false;autosaveAsked=true;dirtyState(true);viewsLater();},openFiles:importFiles,openFilePicker,finishedOpening,saveProject:save,
    moduleLoaded(name){const lazy=!!name;refreshDefs(!lazy);refresh(lazy,!lazy||name==="WaffleMultichannel");},
    async openProject(p,o={}){
      if(workspaceProjects.length===1&&starter&&!o.forceNewSlot)return navHost.replaceProject(p,{force:true,...o});
      const t=o.leave||leave({reason:"activate",settled:true});
      try{
        if(!o.leave&&!await t.ask()||o.current&&!o.current())return false;
        const L=globalThis.WaffleLazy,readers=L?.boardRenderers(p)||[];
        if(p.rules!=null&&!globalThis.WaffleDesignQueryRecord)readers.push("WaffleDesignQueryRecord");
        await Promise.all([readers.length&&L?.need(readers),prepareWorkbench(p,{starterView:!!o.starter})]);
        if(!t.current()||o.current&&!o.current()||!await t.ready()||!t.current()||o.current&&!o.current())return false;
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
      return entry.info(entry===activeEntry);
    },
    activeSession:()=>{syncActiveEntry();return activeEntry;},
    sessions:()=>{syncActiveEntry();return workspace.sessions();},
    session(target){syncActiveEntry();return target!=null?findProjectEntry(target):activeEntry;},
    projectCache:(key,create)=>workspace.projectCache(project,key,create),
    onProjectScope,
    hasAnyDirty,syncHostDirty,hasNativeFolder,hasOtherNativeBindings,flushParkedProjects,
    firstReviewImportId:()=>workspace.firstReviewImportId(),
    // o.leave: a transaction the caller began and asked (Close Project); otherwise this replace asks its own.
    // o.force: the caller settled the project's own changes; tabs, notes and notebook editors still ask.
    // A forced or mirror replace asks nobody about the project, so an edit made while the destination loads stops it.
    async replaceProject(p,o={}){
      if(o.add)return navHost.openProject(p,o);
      const mirror=!!(o.workspaceMirror&&p.id&&project?.id===p.id);
      const t=o.leave||leave({reason:mirror?"mirror":o.workspaceMirror?"arrival":"switch",settled:!!o.force});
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
  globalThis.__waffleCopyNativeDocuments=rows=>{
    const owner=PS.capture(navHost);
    const current=()=>{if(!owner())throw new DOMException("The project changed.","AbortError");};
    return fileUI().then(ui=>owner()&&importFiles(ui.nativeFiles(rows),{into:true,current})).catch(error=>{info(error.message);return false;});
  };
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
  // Layer Controls lost Ctrl+D to Duplicate (Altium): View › Layer controls keeps it reachable.
  globalThis.WaffleNavCommon?.menuItem("view","layer-controls","Layer controls",{after:"view-config",scope:"pcb"});
  globalThis.WaffleNavCommon?.hostReady(navHost);
  // The empty Home canvas can take its first fit from layout, before its first painted frame.
  if(starter&&!globalThis.__waffleOpeningProject&&globalThis.WafflePref?.get("general.startPage","auto")!=="never")homeFit=doc();
  followLive();refreshDefs();refresh();if(!homeFit)fit();bindCanvas(canvas);paneObserver.observe(canvas);restoreSplit();
  startWorkbench();
  extensionHost=({
    project:navHost.project,documentId:navHost.currentId,defs:navHost.defs,revision:navHost.revision,selection:navHost.selection,
    documentRefs:navHost.documentRefs,folderProject:folder,projectEpoch:navHost.projectEpoch,capture:o=>PS.capture(navHost,o),
    select:ids=>{const have=new Set(doc().items.map(i=>i.id));assignSelection(ids.filter(id=>have.has(id)));inspect();syncTools();draw();},
    edit,amend,editInProgress:()=>!!(drag||pan),afterWorkspaceGesture,info,lastInfo:navHost.lastInfo,units:unit,activate:id=>selectDocument(id),
    locate:locateDocumentItem,revealPanel:id=>WaffleWorkbench.revealPanel(id),
    runAction:a=>executeKey(a),handOver,exportFile:WaffleIO.exportFile,pickFile:WaffleIO.pickFile
  });attachExtensions();
  // Installed extensions can declare startup activation or a command available on Home.
  // Built-in editor commands attach when the workbench is entered.
  let installedExtensions=false;
  try{installedExtensions=JSON.parse(localStorage.getItem("atrium.extensions.v1")||"[]").some(row=>row?.enabled!==false);}catch{}
  if(extensionHost&&installedExtensions)WaffleLazy.need("WaffleExtensions").then(attachExtensions,e=>info(e.message));
  globalThis.WaffleWorkbench?.onOpen?.(()=>syncChecks());
  // Preferences load once the page has. A sheet redraws its cross-references when another window turns them on or off.
  addEventListener("load",()=>WaffleLazy.need("WafflePrefs").then(P=>P.on("schematic.crossReferences",()=>globalThis.WaffleChannelTabs?.crossRefsChanged(navHost)),e=>info(e.message)));
})();
