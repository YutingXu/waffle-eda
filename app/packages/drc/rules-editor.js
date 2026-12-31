"use strict";
// The Rules and Constraints Editor (Design › Design rules…, rules-editor.css): the dialog that edits a board's design rules.
// The rule engine is rules.js (WaffleRules), which loads first; workers and the MCP server load only the engine.
//   WaffleRulesEditor.open(ctx)          the editor, non-modal and one at a time
//   WaffleRulesEditor.rulesFor(subject)  "Rules for this…": the next open() shows the rules for {net, component, layer} first
globalThis.WaffleRulesEditor = (() => {
  const A=globalThis.Waffle;
  const {kit:{compile,extract,EPS},types:TYPES,categories:CATEGORIES,scopeKinds:SCOPE_KINDS,clearanceKey:clearKey,
    units:{parse:parseLength,format:formatLength,value:lengthValue,initial:initialUnit,remember:rememberUnit},
    validate,migrate,fromFile,normalize,stored,effective,make,placeRule,ruleActive,ruleSetOf,DEFAULT_RULE_SET,BATCH_ONLY,checkOff,defaultsLeft,stockRule,WHILE_DEFAULT,scopeQuery,layerLabel,
    constraintLabel,sentence,
    ALL_CHECK_TYPES,BUILTIN_CHECKS,CHECKABLE_TYPES,isCheckableType,ORDER,MAX_LENGTH,CLEAR_KINDS,CK_INDEX,CONNECT_KINDS,CONNECT_KEYS,layerValueKey,
    boardLayers,boardNets,canonical,checkField,checkLength,checkRanges,emptyScopes,optedIn,sideSpan,newId,cmp,own,plain,setOwn}=globalThis.WaffleRules;
  const {replaceWithSource,sourceOrigin,sourceOrigins,sourceCheckSelection,withoutDefaults,defaultsNote,adoptSourcePours,sourceConversions}=globalThis.WaffleAltiumRuleConversion;
  const legacyCandidate={trackWidth:["width","min"],viaDrill:["viaStyle","holeMin"],clearance:["clearance","gap"]};
  // ---------------------------------------------------------------- editor dialog
  const severityWord=s=>globalThis.WaffleFindings.SEVERITY[s].word;
  function el(tag,text,cls){ return WaffleNavCommon.el(tag, text, cls); }
  function button(text,click,cls){const b=el("button",text,cls);if(cls!=="ui-segment")b.classList.add("ui-button");b.type="button";b.onclick=click;return b;}
  // A cell that is one check box: all of the cell ticks it (the library's .ui-check-cell).
  function checkCell(box){const l=el("label",null,"ui-check-cell");l.append(box);return l;}
  function unitToggle(get,set){
    const box=el("div",null,"rules-units ui-segmented");box.setAttribute("role","group");box.setAttribute("aria-label","Display units");
    const buttons=["mm","mil"].map(u=>button(u,()=>{set(u);paint();},"ui-segment"));
    function paint(){buttons.forEach(b=>b.setAttribute("aria-pressed",String(b.textContent===get())));}
    box.append(...buttons);paint();return {node:box,paint};
  }
  const keyOf=s=>s.kind+":"+(s.category||s.type||s.id||s.what||"");

  // "Rules for this…" (context-menu.js): the next open() shows the rules that apply to this object first.
  let nextSubject=null,openEditor=null,ercTurn=0;
  function rulesFor(subject){nextSubject=subject&&typeof subject==="object"?subject:null;}
  const ASM_SEVS=[...["fatal","error","warning","hint"].map(s=>[s,severityWord(s)]),["off","Off"]];
  function assemblyClearanceDialog(ctx,K,P){
    const project=ctx.project,cur=P.betweenBoards(project),unit=initialUnit(ctx);
    const gap=el("input",null,"ui-field");gap.type="text";gap.value=String(lengthValue(cur.gap,unit));gap.setAttribute("aria-label","Clearance between boards");
    const sev=K.select(ASM_SEVS,{value:cur.severity,label:"Severity"});
    const body=[el("p","Minimum gap between installed boards in this product. Collisions are always reported as errors.","rules-help"),
      K.propRow("Clearance",WaffleNavCommon.measure(gap,unit),{help:"Minimum distance between boards."}),
      K.propRow("Severity",sev,{help:"Off turns off clearance warnings without disabling collisions."})];
    const S=globalThis.WaffleShell;
    if(!S?.dialog)return null;
    const held=WaffleProjectSession.capture(globalThis.WaffleNavHost,{object:false});
    return S.dialog({title:"Clearance between boards",className:"rules-asm-clearance-dialog",labelWidth:120,body,
      actions:[{label:"Cancel",role:"dismiss"},{label:"Save",role:"primary",run:async dlg=>{
        const report=e=>{dlg.update({status:e?.message||String(e)});return false;};
        const parsed=parseLength(gap.value,unit);
        if(!Number.isFinite(parsed)||parsed<0||parsed>1e6){gap.focus();return report("Enter a non-negative clearance.");}
        let Asm;
        try{Asm=await globalThis.WaffleLazy.need("WaffleAssembly");}catch(e){return report(e);}
        if(ctx.isCurrent?.()===false||!held())return false;
        let keys=[];
        try{A.editOrThrow(ctx,()=>{keys=Asm.edit(ctx.project,{op:"set_clearance",gap:parsed,severity:sev.value}).keys;},"Set clearance between boards",()=>[{fields:keys}]);}
        catch(e){return report(e);}
        ctx.info?.("Clearance between boards updated.");
        return true;
      }}]});
  }
  // The Rules and Constraints Editor: non-modal, from the schematic or the layout (the project's board), one
  // at a time. With project rules (project-rules.js) it edits the project's rule book: this board's rules,
  // their severity and boards, and the schematic (ERC) rules; Signals and Tags are the signal model's.
  function open(ctx,focusMoved=globalThis.WaffleNavHost.watchFocus()) {
    if(ctx.isCurrent?.()===false)return null;
    const lazy=globalThis.WaffleLazy;
    if(!globalThis.WaffleQueryView && lazy?.modules?.().includes("WaffleQueryView"))return lazy.need("WaffleQueryView").then(()=>open(ctx,focusMoved),e=>ctx.info?.(e.message));
    if(!globalThis.WaffleUIKit && lazy)return lazy.need("WaffleUIKit").then(()=>open(ctx,focusMoved),e=>ctx.info?.(e.message));
    const K=globalThis.WaffleUIKit;
    // A library property row; unit: a number's unit, inside its box.
    function field(label,control,{note=null,unit=null}={}){
      if(control.matches?.("input,select"))control.classList.add(control.type==="checkbox"?"ui-checkbox":"ui-field");
      return K.propRow(label,unit?WaffleNavCommon.measure(control,unit):control,{help:note});
    }
    let {project}=ctx;
    const D=globalThis.WaffleAltiumRules,emptySources=[],P=globalThis.WaffleProjectRules,E=globalThis.WaffleERC;
    const subject=nextSubject;nextSubject=null;
    // Project options is modal: of several clicks while its file loads, only the last opens it.
    const ercOptions=()=>{
      const turn=++ercTurn;
      return globalThis.WaffleERCUI?WaffleERCUI.options(ctx):lazy.need("WaffleERCUI").then(()=>turn===ercTurn?WaffleERCUI.options(ctx):null,e=>ctx.info?.(e.message));
    };
    let doc=A.currentBoard(project,ctx.doc);
    if(!doc){
      if(globalThis.WaffleLazy.hasAssemblyRows(project)&&P)return assemblyClearanceDialog(ctx,K,P);
      if(E)return ercOptions();
      ctx.info?.("Rules apply to a board layout; this project has none yet.");return null;
    }
    const V=globalThis.WaffleDocViews;
    if(openEditor){
      if(openEditor.open&&openEditor.unsaved?.()){
        V.show("rules");
        if(ctx.importRulesFile){ctx.info?.("Save or discard the open Rules changes before importing another file.");return null;}
        return openEditor;
      }
      if(openEditor.open)openEditor.close();
      // The native close event is queued. Release the old view before mounting its replacement.
      V?.close("rules");
    }
    const allBoards=project.documents.filter(x=>x.kind==="pcb");
    const book=P?P.book(project):null,extras=new Map();
    const readExtras=book=>{extras.clear();for(const r of book.list)if(!P.isErc(r.type)&&r.where!=="schematic"&&P.appliesToBoard(r,doc.id)){const x={};for(const k of ["severity","where","boards","exceptBoards","origin"])if(r[k]!==undefined)x[k]=JSON.parse(JSON.stringify(r[k]));extras.set(r.id,x);}};
    if(book)readExtras(book);
    const copyRules=rules=>JSON.parse(JSON.stringify(rules));
    let ercWork=book?copyRules(book.list.filter(r=>P.isErc(r.type)&&r.type!==P.CALCULATION)):[];
    const calcRules=book?copyRules(book.list.filter(r=>r.type===P.CALCULATION)):[],calcDefaults={...book?.calculationTolerances};
    let calcBase=copyRules(calcRules),calcDefaultsBase={...calcDefaults},calcLoading=null;
    const hasAsm=globalThis.WaffleLazy.hasAssemblyRows(project)&&!!P;
    let asmClear=hasAsm?P.betweenBoards(project):null,asmBase=JSON.stringify(asmClear);
    let extrasBase=JSON.stringify([...extras]),ercBase=JSON.stringify(ercWork),sourceAdoption=null;
    let openedRules=stored(doc,project);
    let working=migrate(openedRules),baseline=JSON.stringify(working);
    const readCheckSel=src=>({
      batch:new Set(Array.isArray(src?.batch)?src.batch:[]),
      online:new Set(Array.isArray(src?.online)?src.online:[])
    });
    const normalizeCheckSel=s=>{
      const batch=[...s.batch].sort(cmp),online=[...s.online].sort(cmp);
      return batch.length||online.length?{batch,online}:null;
    };
    let checkSel=readCheckSel(doc.ruleCheckSelection),checkSelBase=JSON.stringify(normalizeCheckSel(checkSel));
    const rulesInEffect=()=>({...working,list:working.list.filter(r=>extras.get(r.id)?.severity!=="off")});
    const isBatchExcluded=t=>checkOff([...checkSel.batch],t,rulesInEffect);
    const isOnlineExcluded=t=>!BATCH_ONLY.has(t)&&checkOff([...checkSel.online],t,rulesInEffect);
    const selectCheck=(mode,t,on)=>{if(on){checkSel[mode].delete(t);checkSel[mode].delete(t+WHILE_DEFAULT);}else checkSel[mode].add(t);};
    const leftOut=(mode,t)=>!(mode==="online"&&BATCH_ONLY.has(t))&&defaultsLeft([...checkSel[mode]],t,rulesInEffect);
    const defaultReason=t=>["batch","online"].some(mode=>leftOut(mode,t))?
      "Not checked where only Waffle's default rule applies. What another rule governs is checked.":"";
    // A check that leaves out only what the default governs is neither on nor off.
    const showCheck=(cb,mode,t)=>{const off=mode==="online"?isOnlineExcluded(t):isBatchExcluded(t);cb.indeterminate=!off&&leftOut(mode,t);cb.checked=!off&&!cb.indeterminate;};
    const excludedCheckCount=()=>{let n=0;for(const t of ALL_CHECK_TYPES)if(isBatchExcluded(t)||isOnlineExcluded(t))n++;return n;};
    const fieldDrafts=new Map(),scopeControllers=[];
    const disposeScopes=()=>{while(scopeControllers.length){try{scopeControllers.pop()?.dispose?.();}catch{}}};
    // Rules a newer Waffle wrote (setAside): shown read-only, written back unchanged on save (compat.js).
    const newer=(project?.atriumCompat?.rules?.[""]?.rules||[]).map(([,r])=>r).filter(r=>plain(r)&&!P?.isErc(r.type)&&(!P||P.appliesToBoard(r,doc.id)));
    const sourceView=()=>{const s=P?.sourceDocument(doc)||doc;return doc.sourceRuleLayers&&s!==doc?Object.assign(Object.create(s),{sourceRuleLayers:doc.sourceRuleLayers}):s;};
    const editorProject=globalThis.WaffleNavHost?.project?.()===project?()=>globalThis.WaffleNavHost.project():null;
    const current=()=>{
      if(openEditor!==d||!d.open||ctx.isCurrent?.()===false)return false;
      follow();
      return (!editorProject||editorProject()===project)&&project.documents.includes(doc);
    };
    const sourcesNow=()=>sourceView().sourceRules||emptySources;
    let openedSources=sourcesNow(), sources=openedSources, pickedRuleFile;
    // The project came back as new objects (a workspace window's refresh): the editor goes on with them. Rules or source
    // rules that changed on the way are not what it was opened on, and store() refuses.
    function follow(){
      if(ctx.project===project)return;
      const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b),rules=()=>[P?.book(project),stored(doc,project)],held=stored(doc,project)===openedRules&&rules(),heldSources=sourcesNow()===openedSources;
      project=ctx.project;doc=project.documents.find(x=>x.id===doc.id)||doc;
      if(held&&same(held,rules()))openedRules=stored(doc,project);
      if(heldSources&&same(openedSources,sourcesNow())){const mine=sources!==openedSources;openedSources=sourcesNow();if(!mine)sources=openedSources;}
    }
    let unit=initialUnit(ctx),sel=subject?{kind:"for"}:{kind:"root"},sourceQuery="";
    const components=[...new Set(doc.items.filter(i=>i.kind==="part"&&i.ref).map(i=>i.ref))].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));
    const componentClassNames=globalThis.WaffleComponentClasses?[...WaffleComponentClasses.map(doc,project).keys()].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})):[];
    // Signal and tag names for the Signal and Tag scopes (signals.js; the legacy model without a store).
    const signalNames=(()=>{try{const M=globalThis.WaffleSignals?.model(project,doc);if(!M)return {signals:[],tags:[]};const tags=new Set([...(M.store.tags||[]).map(t=>t.name)]);for(const s of M.signals)for(const t of s.tags)tags.add(t);
      return {signals:M.signals.map(s=>s.name).sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})),tags:[...tags].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}))};}catch{return {signals:[],tags:[]};}})();
    const collapsed=new Set(),baseNets=boardNets(doc,null),copperLayers=boardLayers(doc),otherLayers=["Silk","Bottom silk","Top mask","Bottom mask","Top paste","Bottom paste"];
    const d=el("dialog",null,"ui-dialog work-dialog rules-editor rules-window");d.setAttribute("aria-label","Rules and constraints");openEditor=d;
    const units=unitToggle(()=>unit,u=>{unit=u;rememberUnit(u);paintPane();});
    const act=a=>globalThis.WaffleNavHost?.act?.(a);
    // The tab names the editor and closes it: the head holds the other windows' Open menu and the units.
    const head=K.toolbar(["->",K.menuButton("Open",[{label:"Constraint manager…",run:()=>act("constraints")},{label:"Rule sets…",run:()=>act("rule-sets")},
      {label:"Signals panel",run:()=>act("signals-panel")}]),units.node],{label:"Rules and constraints"});
    head.classList.add("rules-head");
    const body=el("div",null,"rules-body ui-dialog-body"),nav=el("div",null,"rules-nav"),tree=el("div",null,"rules-tree"),pane=el("section",null,"rules-pane");pane.dataset.labelWidth="160";
    const treeSearch=el("input",null,"ui-field");treeSearch.type="search";treeSearch.placeholder="Filter rules";treeSearch.setAttribute("aria-label","Filter rules");
    let treeQuery="";
    const treeFindWrap=el("div",null,"rules-tree-find");
    const searchBox=globalThis.WaffleUI?.searchField?globalThis.WaffleUI.searchField(treeSearch,{cls:"rules-tree-search",type:true}):treeSearch;
    treeFindWrap.append(searchBox);
    tree.setAttribute("role","tree");tree.setAttribute("aria-label","Design rules");
    nav.append(treeFindWrap,tree);
    const splitter=el("div",null,"ui-splitter rules-splitter");
    splitter.setAttribute("role","separator");splitter.setAttribute("aria-orientation","vertical");splitter.setAttribute("aria-label","Resize rules tree");splitter.tabIndex=0;
    const DEFAULT_TREE_W=224;
    const maxTreeW=()=>Math.min(460,Math.max(180,Math.round((body.clientWidth||880)*0.45)));
    const clampTreeW=w=>Math.round(Math.max(180,Math.min(maxTreeW(),w)));
    let treeW=DEFAULT_TREE_W;
    try{const saved=Number(localStorage.getItem("atrium.rules.treeWidth"));if(Number.isFinite(saved)&&saved>=180)treeW=clampTreeW(saved);}catch{/* storage unavailable */}
    const applyTreeW=w=>{treeW=clampTreeW(w);body.style.setProperty("--rules-tree-w",treeW+"px");splitter.setAttribute("aria-valuemin","180");splitter.setAttribute("aria-valuemax",String(maxTreeW()));splitter.setAttribute("aria-valuenow",String(treeW));};
    applyTreeW(treeW);
    splitter.addEventListener("pointerdown",e=>{
      if(e.button!==0)return;
      e.preventDefault();splitter.classList.add("is-dragging");
      const startX=e.clientX,startW=nav.getBoundingClientRect().width||treeW;
      globalThis.WafflePointerDrag?.follow(splitter,e,{
        move:ev=>applyTreeW(startW+(ev.clientX-startX)),
        end:()=>{splitter.classList.remove("is-dragging");try{localStorage.setItem("atrium.rules.treeWidth",String(treeW));}catch{}}
      });
    });
    splitter.addEventListener("dblclick",()=>{applyTreeW(DEFAULT_TREE_W);try{localStorage.setItem("atrium.rules.treeWidth",String(DEFAULT_TREE_W));}catch{}});
    splitter.addEventListener("keydown",e=>{
      const step=e.shiftKey?32:16;
      if(e.key==="ArrowLeft"){e.preventDefault();applyTreeW(treeW-step);}
      else if(e.key==="ArrowRight"){e.preventDefault();applyTreeW(treeW+step);}
      else if(e.key==="Home"){e.preventDefault();applyTreeW(180);}
      else if(e.key==="End"){e.preventDefault();applyTreeW(maxTreeW());}
      else return;
      try{localStorage.setItem("atrium.rules.treeWidth",String(treeW));}catch{}
    });
    body.append(nav,splitter,pane);
    // The footer's status: the rule count or a message (role status), and a standing alert region, empty until an
    // error, as main's alert line was (a region that exists before its text is announced; one that changes role is not).
    const line=K.statusLine(""),lineText=line.querySelector(".ui-status-text"),alert=K.statusLine("",{tone:"danger"}),alertText=alert.querySelector(".ui-status-text");
    alert.setAttribute("role","alert");
    let said="",failed="";
    const paintStatus=()=>{lineText.textContent=line.title=failed?"":said||working.list.length+" rule"+(working.list.length===1?"":"s");alertText.textContent=alert.title=failed;};
    const status={get textContent(){return said;},set textContent(t){said=t||"";paintStatus();}};
    const feedback={get textContent(){return failed;},set textContent(t){failed=t||"";paintStatus();}};
    const report=e=>{feedback.textContent=e?.message?Waffle.units.told(e,"message",unit):String(e||"");};
    const safe=fn=>async(...a)=>{try{feedback.textContent="";return await fn(...a);}catch(e){report(e);return false;}finally{sync();}};
    const rulesOf=type=>working.list.filter(r=>r.type===type).sort((a,b)=>a.priority-b.priority);
    const byId=id=>working.list.find(r=>r.id===id);
    // Scopes that match no object on this board (rule id -> ["scope" | "scope2"]), recomputed
    // when a scope or class changes. The board geometry is read once, on first need.
    let coverageGeo=null,coverageKey=null,coverageMap=new Map(),coverageRevision=ctx.revision?.();
    function invalidateCoverage(){
      const rev=ctx.revision?.();
      if(rev!==coverageRevision){coverageGeo=null;coverageKey=null;coverageRevision=rev;}
    }
    function coverage(){
      invalidateCoverage();
      const scopes=globalThis.WaffleDesignQueryRecord;
      if(!working.list.some(r=>!scopes.isAll(r.scope)||r.scope2&&!scopes.isAll(r.scope2)))return coverageMap=new Map();
      const key=JSON.stringify([working.list.map(r=>[r.id,r.scope,r.scope2]),working.netClasses,working.diffPairs,working.diffPairClasses]);
      if(key===coverageKey)return coverageMap;
      const m=new Map();
      try{
        const defs=ctx.defs||new Map();coverageGeo??=extract(doc,defs);
        for(const e of emptyScopes(doc,defs,compile(working,{doc,project,explicit:true}),coverageGeo)){if(!m.has(e.id))m.set(e.id,[]);m.get(e.id).push(e.which);}
      }catch{/* a scope still being typed: report nothing until it is valid */}
      coverageKey=key;return coverageMap=m;
    }
    const emptyText=(r,which)=>{
      const q=w=>scopeQuery(r[w]),both=which.length>1;
      return (both?"Neither scope ("+q("scope")+", "+q("scope2")+") matches":"The "+(TYPES[r.type].two?(which[0]==="scope2"?"second ":"first "):"")+"scope "+q(which[0])+" matches")+" no objects on "+(doc.name||"this board")+", so this rule checks nothing.";
    };
    const netList=()=>{const s=new Set(baseNets);for(const p of working.diffPairs||[]){s.add(p.positive);s.add(p.negative);}for(const m of Object.values(working.netClasses||{}))m.forEach(n=>s.add(n));return [...s].sort(cmp);};
    function uniqueName(base,taken=[...working.list,...newer].map(r=>String(r.name))){
      const names=new Set(taken.map(n=>n.toLowerCase()));base=base.trim().slice(0,120)||"Rule";let name=base,n=1;
      while(names.has(name.toLowerCase()))name=base+"_"+(n++);return name;
    }
    const place=(r,position)=>placeRule(working.list,r,position);
    // The keyboard goes to what is chosen: the pane now shows another thing than the button that chose it was in.
    function select(s){
      sel=s;status.textContent=feedback.textContent="";paintTree();paintPane();
      [...tree.querySelectorAll(".rules-node")].find(row=>row.dataset.key===keyOf(s))?.focus();
    }

    // Tree of categories, rule types and rules, then definitions and source rules.
    const paintTree=()=>K.keepFocus(tree,drawTree);
    function drawTree(){
      tree.replaceChildren();
      const q=treeQuery.trim().toLowerCase();
      const matches=t=>!q||String(t||"").toLowerCase().includes(q);
      const add=(label,s,level,opts={})=>{
        const row=el("div",null,"rules-node ui-row ui-tree-row"+(opts.muted?" is-muted":"")),key=keyOf(s),selected=key===keyOf(sel);
        row.setAttribute("role","treeitem");row.setAttribute("aria-level",String(level));row.setAttribute("aria-selected",String(selected));
        row.dataset.key=key;row.dataset.level=String(level);row.style.setProperty("--ui-depth",String(level-1));row.tabIndex=selected?0:-1;
        const twisty=el("span",null,"ui-disclosure rules-twisty");twisty.setAttribute("aria-hidden","true");
        if(opts.expandable){row.setAttribute("aria-expanded",String(!collapsed.has(key)||!!q));twisty.onclick=e=>{e.stopPropagation();toggle(key);};}
        const text=el("span",null,"ui-row-text");text.append(el("span",label,"ui-row-title rules-node-label"));row.append(twisty,text);
        const meta=el("span",null,"ui-row-meta");
        if(opts.warn){const w=K.count("!",{tone:"warning",label:"Warning: "+opts.warn});w.classList.add("rules-node-warn");w.title=opts.warn;meta.append(w);}
        if(opts.count)meta.append(K.count(opts.count));
        if(meta.childNodes.length)row.append(meta);
        row._sel=s;row.onclick=()=>select(s);tree.append(row);
      };
      if(subject&&matches("Rules for this…"))add("Rules for this…",{kind:"for"},1);
      if(!q||matches("Design rules"))add("Design rules",{kind:"root"},1,{count:working.list.length});
      if(!q||matches("Rule hints"))add("Rule hints",{kind:"hints"},2);
      const excludedCount=excludedCheckCount();
      if(!q||matches("Check selection"))add("Check selection",{kind:"checks"},2,excludedCount?{count:excludedCount}:{});
      for(const category of CATEGORIES){
        const catTypes=ORDER.filter(t=>TYPES[t].category===category);
        const catMatch=matches(category);
        const visibleTypes=q&&!catMatch?catTypes.filter(t=>matches(TYPES[t].title)||rulesOf(t).some(r=>matches(r.name))):catTypes;
        if(q&&!catMatch&&!visibleTypes.length)continue;
        const s={kind:"category",category};add(sentence(category),s,2,{expandable:true});if(collapsed.has(keyOf(s))&&!q)continue;
        for(const type of visibleTypes){
          const rs=rulesOf(type),ts={kind:"type",type};
          const typeMatch=catMatch||matches(TYPES[type].title);
          const shownRules=q&&!typeMatch?rs.filter(r=>matches(r.name)):rs;
          add(sentence(TYPES[type].title),ts,3,{expandable:shownRules.length>0,count:rs.length});
          if(!collapsed.has(keyOf(ts))||q){const cov=coverage();for(const r of shownRules)add(r.name+(working.ruleSets&&r.set?" · "+r.set:""),{kind:"rule",id:r.id},4,{muted:!ruleActive(working,r),warn:cov.has(r.id)?emptyText(r,cov.get(r.id)):null});}
        }
      }
      // Net classes, differential pairs and their classes are signals and tags (signals.js), edited there.
      if(!q||matches("Signals and tags"))add("Signals and tags",{kind:"signals"},1);
      if(E&&(!q||matches("Schematic")))add("Schematic",{kind:"schematic"},1,{count:ercWork.length});
      if(hasAsm&&(!q||matches("Clearance between boards")))add("Clearance between boards",{kind:"assembly-clearance"},1);
      if(project.documents.some(d=>d.kind==="schematic")&&(!q||matches("Calculations"))){
        const calc={kind:"calculations"};
        add("Calculations",calc,1,{expandable:calcRules.length>0,count:calcRules.length});
        if(!collapsed.has(keyOf(calc))||q)for(const sheet of project.documents){
          const count=calcRules.filter(r=>r.origin.sheet===sheet.id).length;
          if(count)add(sheet.name,{kind:"calculation-sheet",id:sheet.id},2,{count});
        }
      }
      if(!q||matches("Altium source rules"))add("Altium source rules",{kind:"sources"},1,{count:sources.length});
      if(newer.length&&(!q||matches("From a newer version")))add("From a newer version",{kind:"newer"},1,{count:newer.length,muted:true});
      const matchCount=q?tree.children.length:0;
      searchBox.setCount?.(q?String(matchCount):"");
      if(q&&!tree.children.length){
        const empty=el("div",null,"ui-empty");
        empty.append(el("p","No rules match \""+treeQuery.trim()+"\"."));
        tree.append(empty);
      }
    }
    treeSearch.oninput=()=>{treeQuery=treeSearch.value;paintTree();};
    function toggle(key){if(collapsed.has(key))collapsed.delete(key);else collapsed.add(key);paintTree();}
    tree.onkeydown=e=>{
      const rows=[...tree.querySelectorAll(".rules-node")],i=rows.indexOf(document.activeElement);if(i<0)return;
      const row=rows[i],go=n=>{if(rows[n]){e.preventDefault();select(rows[n]._sel);}};
      if(e.key==="ArrowDown")go(i+1);else if(e.key==="ArrowUp")go(i-1);else if(e.key==="Home")go(0);else if(e.key==="End")go(rows.length-1);
      else if(e.key==="ArrowRight"&&row.hasAttribute("aria-expanded")){
        if(row.getAttribute("aria-expanded")==="false"){e.preventDefault();toggle(row.dataset.key);}
        else if(Number(rows[i+1]?.dataset.level)>Number(row.dataset.level))go(i+1);
      }
      else if(e.key==="ArrowLeft"){
        e.preventDefault();
        if(row.getAttribute("aria-expanded")==="true")toggle(row.dataset.key);
        else{const level=Number(row.dataset.level);for(let n=i-1;n>=0;n--)if(Number(rows[n].dataset.level)<level){select(rows[n]._sel);break;}}
      }
      else if(e.key==="Enter"||e.key===" "){e.preventDefault();select(row._sel);}
    };

    const paintPane=()=>K.keepFocus(pane,drawPane);
    function drawPane(){
      disposeScopes();
      pane.replaceChildren();units.paint();
      paintStatus();
      renderSelection();
      const title=pane.querySelector(":scope > h3");
      if(title)WaffleUI.nameTables(pane,title);
    }
    function renderSelection(){
      if(sel.kind==="rule"&&!byId(sel.id))sel={kind:"root"};
      if(sel.kind==="root")return summaryView(working.list,"Design rules","Every rule on this board by category and priority. Select a rule to edit it.");
      if(sel.kind==="hints")return hintView();
      if(sel.kind==="checks")return checksView();
      if(sel.kind==="category")return summaryView(working.list.filter(r=>TYPES[r.type].category===sel.category),sentence(sel.category));
      if(sel.kind==="type")return typeView(sel.type);
      if(sel.kind==="rule")return ruleView(byId(sel.id));
      if(sel.kind==="signals")return signalsView();
      if(sel.kind==="schematic")return schematicView();
      if(sel.kind==="assembly-clearance")return assemblyClearanceView();
      if(sel.kind==="calculations"||sel.kind==="calculation-sheet")return calculationView();
      if(sel.kind==="for")return forView();
      if(sel.kind==="newer")return newerView();
      sourcesView();
    }
    function ruleTable(rules,{type=null,order=null}={}){
      const table=el("table",null,"ui-table rules-table rules-list"),thead=el("thead"),hr=el("tr"),tbody=el("tbody");
      for(const [h,cls] of [["Name","rules-name-col"],["Priority","is-number rules-priority-col"],["Enabled","rules-col-center rules-enabled-col"],...(type?[["Type","rules-type-col"]]:[]),["Scope","rules-scope-col"],["Attributes","rules-attr-col"],...(order?[["Order","rules-order-col"]]:[])]){
        const th=el("th",h);if(cls)th.className=cls;hr.append(th);
      }
      thead.append(hr);table.append(thead,tbody);
      for(const r of rules.slice().sort((a,b)=>ORDER.indexOf(a.type)-ORDER.indexOf(b.type)||a.priority-b.priority)){
        const tr=el("tr",null,r.enabled?"":"is-muted");tr.dataset.key=r.id;
        const cell=(...n)=>{const td=el("td");td.append(...n);tr.append(td);return td;};
        const nameCell=cell(button(r.name,()=>select({kind:"rule",id:r.id}),"rules-link"));
        nameCell.className="rules-name-col";
        const prioCell=cell(String(r.priority));
        prioCell.className="is-number rules-priority-col";
        const on=el("input");on.type="checkbox";on.checked=r.enabled;on.setAttribute("aria-label","Enable "+r.name);
        on.onchange=()=>{r.enabled=on.checked;tr.classList.toggle("is-muted",!r.enabled);paintTree();};
        const enCell=cell(checkCell(on));
        enCell.className="rules-col-center";
        if(type)cell(sentence(TYPES[r.type].title));
        const first=scopeQuery(r.scope),scopeCell=cell(/^[a-z]+$/.test(first)?first[0].toUpperCase()+first.slice(1):first);
        if(r.scope2)scopeCell.append(" ↔ "+scopeQuery(r.scope2));
        scopeCell.className="rules-scope-col";
        const cov=coverage().get(r.id);if(cov){const w=el("span","Matches nothing","rules-scope-flag");w.title=emptyText(r,cov);scopeCell.append(" ",w);}
        const attrs=constraintLabel(r,unit),attrCell=cell(attrs);
        attrCell.className="rules-attr-col";attrCell.title=attrs;
        if(order){
          const up=button("▲",()=>move(r,-1),"rules-icon"),down=button("▼",()=>move(r,1),"rules-icon");
          up.setAttribute("aria-label","Increase priority of "+r.name);down.setAttribute("aria-label","Decrease priority of "+r.name);
          up.disabled=r.priority===1;down.disabled=r.priority===rulesOf(r.type).length;cell(up,down);
        }
        tbody.append(tr);
      }
      const wrap=el("div",null,"rules-table-wrap");wrap.append(table);return wrap;
    }
    function hintView(){
      pane.append(el("h3","Rule hints"),el("p","Scope, priority and limit checks for the enabled rules on "+doc.name+". Select a rule to inspect its settings.","rules-help"));
      const L=globalThis.WaffleRuleLint;
      if(!L){
        const loading=el("p","Checking rules…","rules-help");pane.append(loading);
        globalThis.WaffleLazy.need("WaffleRuleLint").then(()=>{if(loading.isConnected)paintPane();},report);return;
      }
      invalidateCoverage();
      const set={...working,list:working.list.filter(r=>extras.get(r.id)?.severity!=="off")};
      const {hints,limited}=L.analyze(set,{board:doc,project,defs:ctx.defs,geometry:coverageGeo});
      if(!hints.length)pane.append(el("p","No rule hints found.","rules-help"));
      const list=el("ul",null,"rules-hints");
      for(const hint of hints){
        const li=el("li"),title=el("strong",hint.title);
        li.append(title,button(byId(hint.rule).name,()=>select({kind:"rule",id:hint.rule}),"rules-link"),el("p",Waffle.units.told(hint,"explanation",unit)));
        list.append(li);
      }
      if(hints.length)pane.append(list);
      if(limited)pane.append(el("p","Some scope checks reached the analysis limit. Their coverage is undetermined.","rules-help"));
    }
    function newerView(){
      pane.append(el("h3","From a newer version"),el("p","A newer Waffle wrote these rules. This version doesn't check them and can't edit them; they are kept unchanged when you save.","rules-help"));
      const table=el("table",null,"ui-table rules-table"),hr=el("tr"),tbody=el("tbody"),head=el("thead");
      for(const h of ["Name","Type","Enabled","Priority"])hr.append(el("th",h));head.append(hr);table.append(head,tbody);
      for(const r of newer){const tr=el("tr",null,"is-muted");for(const v of [r.name,r.type,r.enabled===false?"No":"Yes",r.priority])tr.append(el("td",v==null?"":String(v)));tbody.append(tr);}
      const wrap=el("div",null,"rules-table-wrap");wrap.append(table);pane.append(wrap);
    }
    function summaryView(rules,heading,help){
      pane.append(el("h3",heading));if(help)pane.append(el("p",help,"rules-help"));
      pane.append(rules.length?ruleTable(rules,{type:true}):el("p","No rules in this category.","rules-help"));
    }
    function checksView(){
      pane.append(el("h3","Check selection"),el("p","Choose which rule types run live while editing (Online) and during a design rule check (Batch). Active rules still govern interactive routing, polygon pours and Release pre-flight checks.","rules-help"));
      const tools=el("div",null,"rules-toolbar");
      const updateAll=fn=>{fn();paintTree();paintPane();};
      tools.append(
        button("Enable all",()=>updateAll(()=>{checkSel.batch.clear();checkSel.online.clear();})),
        button("Online: all",()=>updateAll(()=>{checkSel.online.clear();})),
        button("Online: none",()=>updateAll(()=>{for(const t of ALL_CHECK_TYPES)if(!BATCH_ONLY.has(t))checkSel.online.add(t);})),
        button("Batch: all",()=>updateAll(()=>{checkSel.batch.clear();})),
        button("Batch: none",()=>updateAll(()=>{for(const t of ALL_CHECK_TYPES)checkSel.batch.add(t);}))
      );
      pane.append(tools);
      const table=el("table",null,"ui-table rules-table rules-checks-table"),thead=el("thead"),hr=el("tr"),tbody=el("tbody");
      for(const [h,cls] of [["Check or rule type"],["Active rules","rules-col-center"],["Online","rules-col-center"],["Batch","rules-col-center"]]){
        const th=el("th",h);if(cls)th.className=cls;hr.append(th);
      }
      thead.append(hr);table.append(thead,tbody);
      const courtyardOff=!optedIn("courtyard",{});
      const addRow=({type,title:name,help,builtin})=>{
        const title=sentence(name);
        const batchOnly=BATCH_ONLY.has(type);
        const rowMuted=()=>isBatchExcluded(type)&&(batchOnly||isOnlineExcluded(type));
        const tr=el("tr",null,rowMuted()?"is-muted":"");
        const nameCell=el("td");
        if(builtin){
          const label=el("span",title);if(help)label.title=help;nameCell.append(label);
          if(type==="courtyard"&&courtyardOff){
            if(globalThis.WafflePrefs?.open||globalThis.WaffleLazy?.modules?.().includes("WafflePrefs")){
              const note=el("div",null,"rules-check-note");
              const prefBtn=button("Off in Preferences › Design checks",safe(async()=>{
                const prefs=globalThis.WafflePrefs||await globalThis.WaffleLazy?.need?.("WafflePrefs");
                prefs?.open?.("checks");
              }));
              prefBtn.dataset.variant="quiet";prefBtn.dataset.size="sm";
              note.append(prefBtn);nameCell.append(note);
            }else{
              nameCell.append(el("span","Off in Preferences › Design checks","rules-check-note"));
            }
          }
        }else{
          nameCell.append(button(title,()=>select({kind:"type",type}),"rules-link"));
          const reason=defaultReason(type);if(reason)nameCell.append(el("div",reason,"rules-check-note"));
        }
        const activeCell=el("td",builtin?"Built-in":String(rulesOf(type).filter(r=>ruleActive(working,r)&&extras.get(r.id)?.severity!=="off").length),"rules-col-center rules-priority-col");
        const onlineCell=el("td",null,"rules-col-center");
        if(batchOnly){
          const box=el("label",null,"ui-checkbox-row rules-check-batch-only");
          const cb=el("input",null,"ui-checkbox");cb.type="checkbox";cb.disabled=true;cb.checked=false;
          cb.setAttribute("aria-label",title+" Online DRC (batch only)");
          box.title="Only checked during a batch design rule check.";
          box.append(cb,el("span","Batch only"));
          onlineCell.append(box);
        }else{
          const cb=el("input",null,"ui-checkbox");cb.type="checkbox";showCheck(cb,"online",type);
          cb.setAttribute("aria-label",title+" Online DRC");
          cb.onchange=()=>{selectCheck("online",type,cb.checked);tr.classList.toggle("is-muted",rowMuted());paintTree();};
          onlineCell.append(checkCell(cb));
        }
        const batchCell=el("td",null,"rules-col-center");
        const bcb=el("input",null,"ui-checkbox");bcb.type="checkbox";showCheck(bcb,"batch",type);
        bcb.setAttribute("aria-label",title+" Batch DRC");
        bcb.onchange=()=>{selectCheck("batch",type,bcb.checked);tr.classList.toggle("is-muted",rowMuted());paintTree();};
        batchCell.append(checkCell(bcb));
        tr.append(nameCell,activeCell,onlineCell,batchCell);
        tbody.append(tr);
      };
      const addGroup=(heading,rows)=>{
        if(!rows.length)return;
        const gtr=el("tr",null,"rules-checks-group"),gtd=el("td",heading);gtd.colSpan=4;gtr.append(gtd);tbody.append(gtr);
        for(const r of rows)addRow(r);
      };
      for(const category of CATEGORIES){
        const rows=CHECKABLE_TYPES.filter(t=>TYPES[t].category===category).map(t=>({type:t,title:TYPES[t].title,builtin:false}));
        addGroup(sentence(category),rows);
      }
      addGroup("Built-in checks",BUILTIN_CHECKS.map(c=>({...c,builtin:true})));
      const wrap=el("div",null,"rules-table-wrap");wrap.append(table);pane.append(wrap);
    }
    function typeView(type){
      const t=TYPES[type],title=sentence(t.title),rs=rulesOf(type),tools=el("div",null,"rules-toolbar");
      tools.append(button("New rule",()=>newRule(type)));
      pane.append(el("h3",title),el("p",t.help,"rules-help"));
      if(isCheckableType(type)){
        const modes=el("div",null,"rules-check-modes"),batchOnly=BATCH_ONLY.has(type);
        modes.setAttribute("role","group");modes.setAttribute("aria-label","Design rule check modes");
        const onlineRow=el("label",null,"ui-checkbox-row"),onlineCb=el("input",null,"ui-checkbox");
        onlineCb.type="checkbox";
        if(batchOnly){
          onlineCb.disabled=true;onlineCb.checked=false;
          onlineCb.setAttribute("aria-label",title+" Online DRC (batch only)");
          onlineRow.title="Only checked during a batch design rule check.";
          onlineRow.append(onlineCb,el("span","Online DRC (batch only)"));
        }else{
          showCheck(onlineCb,"online",type);
          onlineCb.setAttribute("aria-label",title+" Online DRC");
          onlineCb.onchange=()=>{selectCheck("online",type,onlineCb.checked);paintTree();};
          onlineRow.append(onlineCb,el("span","Online DRC"));
        }
        const batchRow=el("label",null,"ui-checkbox-row"),batchCb=el("input",null,"ui-checkbox");
        batchCb.type="checkbox";showCheck(batchCb,"batch",type);
        batchCb.setAttribute("aria-label",title+" Batch DRC");
        batchCb.onchange=()=>{selectCheck("batch",type,batchCb.checked);paintTree();};
        batchRow.append(batchCb,el("span","Batch DRC"));
        modes.append(onlineRow,batchRow);
        pane.append(modes);
        const reason=defaultReason(type);if(reason)pane.append(el("p",reason,"rules-help"));
      }
      pane.append(tools);
      pane.append(rs.length?ruleTable(rs,{order:true}):el("p","No "+title+" rules. Nothing is checked for this rule type.","rules-help"));
    }
    function newRule(type){
      const r=make(type,uniqueName(TYPES[type].altium));place(r,1);
      select({kind:"rule",id:r.id});status.textContent=r.name+" added with the highest priority.";
    }
    function move(r,delta){
      const rs=rulesOf(r.type),i=rs.indexOf(r),j=i+delta;if(j<0||j>=rs.length)return;
      [rs[i].priority,rs[j].priority]=[rs[j].priority,rs[i].priority];paintTree();paintPane();
    }
    function ruleView(r){
      const t=TYPES[r.type],title=sentence(t.title),count=rulesOf(r.type).length,heading=el("h3",r.name),tools=el("div",null,"rules-toolbar");
      const dup=button("Duplicate",()=>{
        const copy=canonical(r);copy.id=newId();copy.name=uniqueName(r.name);place(copy,r.priority);
        select({kind:"rule",id:copy.id});status.textContent=copy.name+" added above "+r.name+".";
      });
      const del=button("Delete",()=>{
        working.list=working.list.filter(x=>x!==r);rulesOf(r.type).forEach((x,i)=>x.priority=i+1);
        select({kind:"type",type:r.type});status.textContent=r.name+" deleted. Close without saving to keep it.";
      });
      const up=button("Increase priority",()=>move(r,-1)),down=button("Decrease priority",()=>move(r,1));
      up.disabled=r.priority===1;down.disabled=r.priority===count;tools.append(dup,del,up,down);
      pane.append(heading,el("p",sentence(t.category)+" › "+title+". "+t.help,"rules-help"),tools);
      const unheld=stockRule(r)&&!!defaultReason(r.type);
      if(isCheckableType(r.type)&&(isOnlineExcluded(r.type)||isBatchExcluded(r.type)||unheld)){
        const onlineOff=isOnlineExcluded(r.type),batchOff=isBatchExcluded(r.type);
        const notice=el("div",null,"ui-notice rules-check-notice");notice.dataset.tone="warning";notice.setAttribute("role","status");
        const dot=el("span",null,"ui-dot");dot.setAttribute("aria-hidden","true");
        const msg=onlineOff&&batchOff?"Online and Batch DRC are off for "+title+" on this board."
          :onlineOff?"Online DRC is off for "+title+" on this board."
          :batchOff?"Batch DRC is off for "+title+" on this board.":"",reason=defaultReason(r.type);
        const actions=el("div",null,"ui-notice-actions"),jump=button("Check selection",()=>select({kind:"checks"}));
        jump.dataset.variant="quiet";jump.dataset.size="sm";actions.append(jump);
        notice.append(dot,el("div",[msg,reason].filter(Boolean).join(" "),"ui-notice-text"),actions);
        pane.append(notice);
      }
      const form=el("div",null,"rules-form"),name=el("input"),comment=el("input"),enabled=el("input");
      name.value=r.name;name.maxLength=128;name.setAttribute("aria-label","Rule name");
      name.onchange=()=>{
        const v=name.value.trim();
        if(!v){name.value=r.name;return report(Error("A rule needs a name."));}
        if(working.list.some(x=>x!==r&&x.name.toLowerCase()===v.toLowerCase())){name.value=r.name;return report(Error("Another rule is already named "+v+"."));}
        r.name=v;name.value=v;heading.textContent=v;feedback.textContent="";paintTree();
      };
      comment.value=r.comment||"";comment.maxLength=4000;comment.setAttribute("aria-label","Rule comment");comment.onchange=()=>{r.comment=comment.value;};
      enabled.type="checkbox";enabled.checked=r.enabled;enabled.setAttribute("aria-label","Rule enabled");enabled.onchange=()=>{r.enabled=enabled.checked;paintTree();};
      form.append(field("Name",name),field("Comment",comment),field("Enabled",enabled),
        ...(working.ruleSets?.length?[field("Rule set",(()=>{const s=el("select");s.setAttribute("aria-label","Rule set");for(const g of working.ruleSets)s.add(new Option(g.name+(g.enabled===false?" (disabled)":""),g.name));
          s.value=working.ruleSets.find(g=>g.name.toLowerCase()===ruleSetOf(r).toLowerCase())?.name||DEFAULT_RULE_SET;s.onchange=()=>{if(s.value.toLowerCase()==="default")delete r.set;else r.set=s.value;paintTree();};return s;})())]:[]),
        field("Priority",r.priority+" of "+count),...v3Fields(r));
      pane.append(form);
      const scopes=t.two?[scopeEditor(r,"scope","Where the first object matches"),scopeEditor(r,"scope2","Where the second object matches")]:[scopeEditor(r,"scope","Where the object matches")];
      const warn=el("p",null,"ui-notice rules-scope-warning");warn.dataset.tone="warning";warn.setAttribute("role","status");warn.setAttribute("aria-live","polite");
      let soon=0;
      const refresh=()=>{const w=coverage().get(r.id);warn.hidden=!w;warn.textContent=w?emptyText(r,w):"";
        const node=[...tree.querySelectorAll(".rules-node")].find(n=>n.dataset.key===keyOf({kind:"rule",id:r.id}));if(node&&!!node.querySelector(".rules-node-warn")!==!!w)paintTree();};
      for(const fs of scopes){fs.addEventListener("change",()=>{clearTimeout(soon);soon=setTimeout(refresh,60);});fs.addEventListener("input",()=>{clearTimeout(soon);soon=setTimeout(refresh,250);});}
      pane.append(...scopes,warn);refresh();
      pane.append(constraintsEditor(r));
      if(r.type==="polygonConnect")pane.append(connectHelp(),currentsEditor());
    }
    function scopeEditor(r,key,legend){
      const fs=el("fieldset",null,"rules-scope"),kind=el("select"),value=el("select"),preview=el("code",scopeQuery(r[key]),"rules-query");
      fs.append(el("legend",legend));kind.setAttribute("aria-label",legend+": object kind");value.setAttribute("aria-label",legend+": value");
      const records=globalThis.WaffleDesignQueryRecord, selected=()=>records.toSelector(r[key]);
      for(const [k,label] of SCOPE_KINDS)kind.add(new Option(label,k));kind.value=selected()?.kind||"query";
      // "All Nets" and "All Components" are built-in classes, as in Altium.
      const builtin=(name,list)=>[name,...list.filter(n=>n.toLowerCase()!==name.toLowerCase())];
      const choices=k=>k==="net"?netList():k==="netclass"?builtin("All Nets",Object.keys(working.netClasses||{})):k==="diffpair"?(working.diffPairs||[]).map(p=>p.name):
        k==="diffpairclass"?builtin("All Differential Pairs",Object.keys(working.diffPairClasses||{})):k==="layer"?[...copperLayers,...otherLayers]:k==="component"?components:k==="componentclass"?builtin("All Components",componentClassNames):k==="signal"?signalNames.signals:k==="tag"?signalNames.tags:[];
      const empty={signal:"Declare a signal in the Signals panel first.",tag:"Tag a signal or net first.",componentclass:"Create a component class first (Design → Component classes…).",component:"This board has no components.",net:"This board has no named nets.",netclass:"Create a net class under Net classes first.",diffpair:"Define a differential pair under Differential pairs first.",diffpairclass:"Create a differential pair class first."};
      function fill(){
        value.replaceChildren();const k=kind.value,list=choices(k),choice=selected(),current=choice?.kind===k?choice.value:undefined;value.hidden=k==="all"||!choice;
        if(current!=null&&!list.includes(current))value.add(new Option(current+" (not on this board)",current));
        for(const v of list)value.add(new Option(k==="layer"?layerLabel(v):v,v));
        if(current!=null)value.value=current;
      }
      kind.onchange=()=>{
        const k=kind.value;
        if(k==="all")r[key]=records.selector("all");
        else{const list=choices(k);if(!list.length){kind.value=selected()?.kind||"query";return report(Error(empty[k]));}r[key]=records.selector(k,list[0]);}
        feedback.textContent="";fill();preview.textContent=scopeQuery(r[key]);
      };
      value.onchange=()=>{r[key]=records.selector(kind.value,value.value);preview.textContent=scopeQuery(r[key]);};
      fill();const row=el("div",null,"rules-scope-row");row.append(kind,value);
      const scopeEntities=()=>{
        let eff=null;try{eff=effective(doc,project);}catch{eff=null;}
        const mergeNames=(...lists)=>{
          const seen=new Set(),out=[];
          for(const list of lists)for(const raw of list||[]){
            if(typeof raw!=="string")continue;
            const v=raw.trim(),k=v.toLowerCase();
            if(!k||seen.has(k))continue;
            seen.add(k);out.push(v);
          }
          return out;
        };
        const xs=globalThis.WaffleSignals?.xsView?.(doc,project,ctx.store?{store:ctx.store}:undefined)||doc.lengthTuning;
        return {
          nets:mergeNames(netList(),Object.values(eff?.netClasses||{}).flat(),(eff?.diffPairs||[]).flatMap(p=>[p?.positive,p?.negative])),
          netClasses:builtin("All Nets",mergeNames(Object.keys(eff?.netClasses||{}),Object.keys(working.netClasses||{}))),
          diffPairs:mergeNames((eff?.diffPairs||[]).map(p=>p?.name),(working.diffPairs||[]).map(p=>p?.name)),
          diffPairClasses:builtin("All Differential Pairs",mergeNames(Object.keys(eff?.diffPairClasses||{}),Object.keys(working.diffPairClasses||{}))),
          layers:[...copperLayers,...otherLayers],
          components,
          componentClasses:builtin("All Components",componentClassNames),
          signals:signalNames.signals,
          tags:signalNames.tags,
          xsignals:mergeNames((xs?.xSignals||[]).map(x=>x?.name)),
          xsignalClasses:mergeNames(Object.keys(xs?.xSignalClasses||{}),(xs?.xSignals||[]).map(x=>x?.class)),
          rooms:(doc.rooms||[]).map(x=>x.name).filter(Boolean),
          polygons:[...new Set((doc.items||[]).filter(i=>i.kind==="polygon"&&i.name).map(i=>i.name))]
        };
      };
      const ctrl=globalThis.WaffleQueryView?.scopeField?.({row,kind,value,preview,rule:r,key,scopeQuery,project,doc,defs:ctx.defs,working,entities:scopeEntities,host:globalThis.WaffleNavHost,legend});
      if(ctrl)scopeControllers.push(ctrl);
      fs.append(row,el("span","Query","rules-field-label"),preview);return fs;
    }
    function numberField(input, r, path, options) {
      const target={scope:"rule",documentId:doc.id,ruleId:r.id,path};
      globalThis.WaffleLazy?.numericField?.(input,{...options,target,project,rejectedScope:d,
        onError:m=>{if(m){if(!feedback.textContent)report(Error(m));}else feedback.textContent="";},
        prior:()=>{const ui=globalThis.WaffleNumericFields, k=ui.key(target);return fieldDrafts.has(k)?fieldDrafts.get(k).entry:ui.stored(project,target);},
        stage:entry=>{const ui=globalThis.WaffleNumericFields,k=ui.key(target);
          if(entry || ui.stored(project,target))fieldDrafts.set(k,{target,entry});else fieldDrafts.delete(k);sync();}
      });
    }
    function lengthInput(r,f,target,key,label,inherit,path=[key]){
      const input=el("input"),optional=f.optional||inherit!==undefined;
      input.type="text";input.inputMode="decimal";input.autocomplete="off";input.setAttribute("aria-label",label+" ("+unit+")");
      input.placeholder=inherit!==undefined?(inherit==null?"—":String(lengthValue(inherit,unit))):optional?"No limit":"";
      numberField(input,r,path,{unit,storageUnit:"mm",nanometres:true,optional,max:f.signed?100:f.upper ?? MAX_LENGTH,min:f.signed?-100:0});
      const show=()=>{input.value=target()?.[key]==null?"":String(lengthValue(target()[key],unit));};show();
      const bad=m=>{input.setAttribute("aria-invalid","true");input.dataset.numericError=m;report(Error(m));};
      input.onchange=()=>{
        const text=input.value.trim();let v=null;
        if(text){v=parseLength(text,unit);if(!Number.isFinite(v))return bad("Enter a length such as 0.2, 0.2mm or 8mil.");}
        else if(!optional)return bad(label+" requires a value.");
        const obj=target(true),had=own(obj,key),before=obj[key];
        if(v==null&&inherit!==undefined)delete obj[key];else obj[key]=v;
        try{if(v!=null)checkLength(f,v,label);checkRanges(r);}
        catch(e){if(had)obj[key]=before;else delete obj[key];target(false);return bad(Waffle.units.told(e,"message",unit));}
        target(false);input.removeAttribute("aria-invalid");delete input.dataset.numericError;feedback.textContent="";show();
      };
      input.classList.add("ui-field");return WaffleNavCommon.measure(input,unit);
    }
    function constraintsEditor(r){
      const t=TYPES[r.type],fs=el("fieldset",null,"rules-constraints"),grid=el("div",null,"rules-form"),extras=[];
      fs.append(el("legend","Constraints"));
      if(!t.fields.length){fs.append(el("p","This rule has no values to set. Everything in its scope is checked.","rules-help"));return fs;}
      for(const f of t.fields){
        if(f.kind==="length")grid.append(field(f.label,lengthInput(r,f,()=>r,f.key,f.label),f.info?{note:"Used by routing tools. Not checked."}:{}));
        else if(f.kind==="ps"){const n=el("input");n.type="number";n.min=f.signed?"-1000000":"0";n.max="1000000";n.step="0.1";n.value=r[f.key]==null?"":String(r[f.key]);n.placeholder=f.optional?"none":"";n.setAttribute("aria-label",f.label+" ("+f.unit+")");
          numberField(n,r,[f.key],{unit:f.unit,min:f.signed?-1e6:0,max:1e6,optional:!!f.optional});
          n.onchange=()=>{const t=n.value.trim(),had=own(r,f.key),before=r[f.key],v=!t?null:Number(t);
            if(v==null)r[f.key]=null;else r[f.key]=v;
            try{checkField(f,v,f.label);checkRanges(r);}
            catch(e){if(had)r[f.key]=before;else delete r[f.key];n.value=before==null?"":String(before);n.setAttribute("aria-invalid","true");n.dataset.numericError=e.message;return report(e);}
            n.removeAttribute("aria-invalid");delete n.dataset.numericError;feedback.textContent="";};
          grid.append(field(f.label,n,{unit:f.unit,note:f.help}));}
        else if(f.kind==="volts"){const n=el("input");n.type="number";n.step="any";n.value=String(r[f.key]);n.setAttribute("aria-label",f.label+" ("+f.unit+")");
          numberField(n,r,[f.key],{unit:f.unit});
          n.onchange=()=>{const v=n.valueAsNumber;if(!Number.isFinite(v)){n.value=String(r[f.key]);return report(Error("Enter a finite supply voltage."));}r[f.key]=v;};grid.append(field(f.label,n,{unit:f.unit,note:f.help}));}
        else if(f.kind==="amps"){const n=el("input");n.type="number";n.min="0";n.max="1000";n.step="0.1";n.value=String(r[f.key]??0);n.setAttribute("aria-label",f.label+" ("+f.unit+")");
          numberField(n,r,[f.key],{unit:f.unit,min:0,max:1000});
          n.onchange=()=>{const v=Number(n.value.trim()||0);if(!Number.isFinite(v)||v<0||v>1000){n.value=String(r[f.key]??0);return report(Error(f.label+" must be a current from 0 to 1000 A."));}r[f.key]=v;feedback.textContent="";};
          grid.append(field(f.label,n,{unit:f.unit,note:f.help}));}
        else if(f.kind==="bool"&&f.optional){
          const c=el("select");for(const [label,value] of [["Unspecified",""],["Yes","true"],["No","false"]])c.add(new Option(label,value));
          c.value=r[f.key]==null?"":String(r[f.key]);c.setAttribute("aria-label",f.label);
          c.onchange=()=>{if(c.value==="")delete r[f.key];else r[f.key]=c.value==="true";};grid.append(field(f.label,c));
        }
        else if(f.kind==="bool"){const c=el("input");c.type="checkbox";c.checked=r[f.key];c.setAttribute("aria-label",f.label);c.onchange=()=>{r[f.key]=c.checked;};grid.append(field(f.label,c));}
        else if(f.kind==="choice"){const s=el("select");s.setAttribute("aria-label",f.label);for(const [k,label] of f.options)s.add(new Option(label,k));s.value=String(r[f.key]);
          s.onchange=()=>{r[f.key]=f.options.find(([k])=>String(k)===s.value)[0];};grid.append(field(f.label,s));}
        else if(f.kind==="integer"){
          const n=el("input");n.type="number";n.min=String(f.min);n.max=String(f.max);n.step="1";n.value=String(r[f.key]);n.setAttribute("aria-label",f.label+(f.unit?" ("+f.unit+")":""));
          numberField(n,r,[f.key],{unit:"",min:f.min,max:f.max,integer:true});
          n.onchange=()=>{const v=Number(n.value);if(!Number.isInteger(v)||v<f.min||v>f.max){n.value=String(r[f.key]);return report(Error(f.label+" must be a whole number from "+f.min+" to "+f.max+"."));}r[f.key]=v;feedback.textContent="";};
          grid.append(field(f.label,n,{unit:f.unit,note:f.help}));
        }
        else if(f.kind==="profile")grid.append(field(f.label,profileSelect(r,f),{note:"Min, preferred and max come from the stack-up profile on each layer."}));
        else if(f.kind==="layers")grid.append(field(f.label,layersEditor(r,f)));
        else if(f.kind==="connectTable")extras.push(connectTable(r,f));
        else if(f.kind==="dfaMatrix")extras.push(el("p",WaffleI18n.plural((r[f.key]||[]).length, "package pair")+". Edit the matrix in Design → Constraint manager → DFA.","rules-help"));
        else if(f.kind==="clearanceMatrix")extras.push(clearanceMatrix(r,f));
        else if(f.kind==="layerTable"&&(!f.optional||r[f.key]&&Object.keys(r[f.key]).length))extras.push(layerTable(r,f));
      }
      fs.append(grid,...extras);
      // A new minimum clearance shows at once in the matrix's empty cells.
      const mx=extras.find(x=>x.refresh);if(mx)fs.addEventListener("change",e=>{if(!mx.contains(e.target))mx.refresh();});
      return fs;
    }
    // Clearance object-kind matrix: "Single value for all" (the default, no matrix stored)
    // or a lower-triangular grid of gaps; an empty cell uses the minimum clearance.
    const SHORT={track:"Track",arc:"Arc",smd:"SMD",th:"TH",via:"Via",fill:"Fill",poly:"Poly",region:"Region",text:"Text",hole:"Hole"};
    function clearanceMatrix(r,f){
      const box=el("div"),mode=el("div",null,"ui-segmented"),row=field(f.label,mode,{note:" "}),note=row.querySelector(".ui-prop-help");
      const wrap=el("div",null,"rules-table-wrap"),table=el("table",null,"rules-matrix ui-matrix");
      mode.setAttribute("role","group");mode.setAttribute("aria-label",f.label);wrap.append(table);
      let stash=r.objects?{...r.objects}:{};
      const single=button("Single value for all",()=>use(false),"ui-segment"),perKind=button("Per object kind",()=>use(true),"ui-segment");
      mode.append(single,perKind);
      function use(on){
        if(on===!!r.objects)return;
        if(on)r.objects={...stash};else{stash={...r.objects};r.objects=null;}
        const kept=on?0:Object.keys(stash).length;
        status.textContent=kept?"Switch back before closing to keep the "+WaffleI18n.plural(kept, "cell value")+".":"";
        paint();(on?perKind:single).focus();
      }
      function cellInput(a,b){
        const k=clearKey(a,b),input=el("input",null,"ui-field-number"),label="Clearance "+CLEAR_KINDS[CK_INDEX.get(a)][1]+" to "+CLEAR_KINDS[CK_INDEX.get(b)][1];
        input.type="text";input.inputMode="decimal";input.autocomplete="off";input.setAttribute("aria-label",label+" ("+unit+")");
        numberField(input,r,["objects",k],{unit,storageUnit:"mm",nanometres:true,optional:true,min:0,max:MAX_LENGTH});
        // An empty hole cell is not checked (a plated hole lies inside its pad); others inherit the gap.
        const hole=a==="hole"||b==="hole";
        input.placeholder=hole?"—":String(lengthValue(r.gap,unit));input.value=own(r.objects,k)?String(lengthValue(r.objects[k],unit)):"";
        input.dataset.valueSource=own(r.objects,k)?"override":"inherited";input.title=label+(hole?": empty = not checked":": empty = minimum clearance");
        input.onchange=()=>{
          const text=input.value.trim();
          if(!text){delete r.objects[k];input.dataset.valueSource="inherited";input.removeAttribute("aria-invalid");delete input.dataset.numericError;feedback.textContent="";return;}
          const v=parseLength(text,unit);
          if(!Number.isFinite(v)||v<0||v>MAX_LENGTH){const msg=label+": enter a length from 0 to "+Waffle.units.format(MAX_LENGTH,unit)+", such as 0.2, 0.2mm or 8mil.";input.setAttribute("aria-invalid","true");input.dataset.numericError=msg;return report(Error(msg));}
          r.objects[k]=v;input.value=String(lengthValue(v,unit));input.dataset.valueSource="override";input.removeAttribute("aria-invalid");delete input.dataset.numericError;feedback.textContent="";
        };
        return input;
      }
      function paint(){
        const on=!!r.objects;
        single.setAttribute("aria-pressed",String(!on));perKind.setAttribute("aria-pressed",String(on));wrap.hidden=!on;
        note.textContent=on?"Gap between two kinds of object, in "+unit+". Empty cells use the minimum clearance ("+formatLength(r.gap,unit)+"), except Hole cells (—), which are checked only where set. Poly cells are kept for Altium: pours use their own clearance. Text cells apply to text on copper layers, which has no net."
          :"The minimum clearance applies to every pair of objects. Choose Per object kind for a different gap between, for example, SMD pads and vias.";
        table.replaceChildren();if(!on)return;
        const thead=el("thead"),hr=el("tr"),tbody=el("tbody");
        hr.append(el("th",""));for(const [k,label] of CLEAR_KINDS){const th=el("th",SHORT[k]);th.title=label;th.scope="col";hr.append(th);}
        thead.append(hr);
        CLEAR_KINDS.forEach(([a,label],i)=>{
          const tr=el("tr"),th=el("th",label);th.scope="row";tr.append(th);
          CLEAR_KINDS.forEach(([b],j)=>{const td=el("td");if(j<=i&&!(a==="hole"&&b==="hole"))td.append(cellInput(a,b));else td.className="is-blank";tr.append(td);});
          tbody.append(tr);
        });
        table.append(thead,tbody);
      }
      box.refresh=paint;
      box.append(row,wrap);WaffleUI.nameTables(box,row.firstElementChild);paint();
      return box;
    }
    function profileSelect(r,f){
      const s=el("select");s.setAttribute("aria-label",f.label);s.add(new Option("None (use the values below)",""));
      let list=[];try{list=globalThis.WaffleStackup?.impedanceProfiles?.(doc,ctx.defs)||[];}catch{list=[];}
      for(const p of list.filter(p=>f.profileTypes.includes(p.type)))s.add(new Option(p.name+" · "+p.target+" Ω "+(p.type.includes("diff")?"differential":"single-ended"),p.id));
      if(r.impedanceProfile&&!list.some(p=>p.id===r.impedanceProfile))s.add(new Option(r.impedanceProfile+" (not in the stack-up)",r.impedanceProfile));
      s.value=r.impedanceProfile||"";
      if(!list.length)s.title="Define profiles in the Impedance tab of the Layer stack manager.";
      s.onchange=()=>{r.impedanceProfile=s.value||null;};
      return s;
    }
    function layersEditor(r,f){
      const box=el("div",null,"rules-checks");box.setAttribute("role","group");box.setAttribute("aria-label",f.label);
      for(const layer of [...new Set([...copperLayers,...r.excluded])]){
        const c=el("input",null,"ui-checkbox"),l=el("label",null,"rules-check");c.type="checkbox";c.checked=!r.excluded.includes(layer);
        c.onchange=()=>{r.excluded=c.checked?r.excluded.filter(x=>x!==layer):[...r.excluded,layer];};
        l.append(c,el("span",layerLabel(layer)));box.append(l);
      }
      return box;
    }
    // Polygon Connect Style rows for through-hole pads, SMD pads and vias. An
    // empty cell inherits the rule value.
    function connectTable(r,f){
      const wrap=el("div",null,"rules-table-wrap"),table=el("table",null,"ui-table rules-table"),hr=el("tr"),tbody=el("tbody");
      const fields=CONNECT_KEYS.map(k=>TYPES.polygonConnect.fields.find(x=>x.key===k));
      for(const h of ["Object",...fields.map(x=>x.label)])hr.append(el("th",h));
      const thead=el("thead");thead.append(hr);table.append(thead,tbody);
      for(const [kind,title] of CONNECT_KINDS){
        const tr=el("tr");tr.append(el("td",title));
        let row=r.kinds[kind]?{...r.kinds[kind]}:{};
        const target=write=>{
          if(write===true)return row;
          if(write===false){if(Object.keys(row).length)setOwn(r.kinds,kind,row);else delete r.kinds[kind];}
          return row;
        };
        for(const x of fields){
          const td=el("td");
          if(x.kind==="length")td.append(lengthInput(r,{...x,optional:true},target,x.key,title+" "+x.label,r[x.key],["kinds",kind,x.key]));
          else{
            const sel=el("select");sel.setAttribute("aria-label",title+" "+x.label);
            const inherited=x.options.find(([k])=>k===r[x.key])?.[1]??"";
            sel.add(new Option("Rule ("+inherited+")",""));for(const [k,label] of x.options)sel.add(new Option(label,k));
            sel.value=row[x.key]==null?"":String(row[x.key]);
            sel.onfocus=()=>{sel.options[0].text="Rule ("+(x.options.find(([k])=>k===r[x.key])?.[1]??"")+")";};
            sel.onchange=()=>{const opt=x.options.find(([k])=>String(k)===sel.value);if(opt)target(true)[x.key]=opt[0];else delete target(true)[x.key];target(false);};
            td.append(sel);
          }
          tr.append(td);
        }
        tbody.append(tr);
      }
      wrap.append(table);
      return K.section(f.label,{quiet:true,level:4,note:"Leave a cell empty to use the rule value."},wrap);
    }
    function disclosure(title,cls){
      const box=el("details",null,cls),summary=el("summary",title);
      WaffleUI.labelBy(summary,box);
      box.append(summary);return box;
    }
    function connectHelp(){
      const box=disclosure("How “Auto (smart)” decides","rules-auto-help");box.open=true;
      const list=el("ol");
      for(const line of [
        "Per-pad overrides stored on the polygon win, then the highest-priority matching rule, then the polygon's connect style.",
        "Vias connect directly: they are not soldered, and a direct joint has the lowest impedance.",
        "Exposed and thermal pads (EP, PAD, or the largest pad of a QFN or DPAK) connect directly for heat transfer, with a via-array hint.",
        "Small SMD passives (0201 to 0805) get reliefs on every net, so both ends heat evenly and do not tombstone.",
        "Through-hole pads get reliefs for hand soldering.",
        "Other SMD pads connect directly on power and high-current nets: a Power net class, a current of 0.5 A or more, names such as VCC, VDD, VIN, VBUS, VBAT, PWR, +5V or 3V3, a Width rule preferring at least the power width above, or nets of inductors, fuses, transistors, regulators, shunts and paralleled connector pins. Ground counts only when a class, current or width flags it as a current return.",
        "Relief spokes are widened so their total cross-section carries the net current (Net currents or Class currents, IPC-2221/2152 approximation with the stackup copper thickness and the temperature rise above), clamped to the pad width."
      ])list.append(el("li",line));
      box.append(list);return box;
    }
    // Net currents (A) used by Auto spoke sizing. Class currents are set under Net Classes.
    function currentsEditor(){
      const fs=el("fieldset",null,"rules-scope rules-currents"),list=el("div",null,"rules-form");
      fs.append(el("legend","Net currents"),el("p","The current each net carries. Auto widens relief spokes to carry it and treats 0.5 A or more as a power net.","rules-help"));
      const currents=working.netCurrents||(working.netCurrents={});
      function paint(){
        list.replaceChildren();
        for(const net of Object.keys(currents).sort(cmp)){
          const amps=el("input");amps.type="number";amps.min="0.001";amps.step="any";amps.dataset.numericUnit="A";amps.value=String(currents[net]);amps.setAttribute("aria-label","Current of "+net+" in amperes");
          amps.onchange=()=>{const v=Number(amps.value);if(!(v>0)||v>10000){amps.value=String(currents[net]);return report(Error("Enter a current between 0 and 10000 A."));}currents[net]=v;feedback.textContent="";};
          const remove=button("Remove",()=>{delete currents[net];paint();});remove.setAttribute("aria-label","Remove current of "+net);
          amps.classList.add("ui-field");list.append(field(net,K.fieldWith(WaffleNavCommon.measure(amps,"A"),remove)));
        }
        const pick=el("select"),amps=el("input");pick.setAttribute("aria-label","Net");amps.type="number";amps.min="0.001";amps.step="any";amps.dataset.numericUnit="A";amps.setAttribute("aria-label","Current in amperes");
        for(const n of netList().filter(n=>!own(currents,n)))pick.add(new Option(n,n));
        const add=button("Add",()=>{const v=Number(amps.value);if(!pick.value)return report(Error("This board has no other named nets."));
          if(!(v>0)||v>10000)return report(Error("Enter a current between 0 and 10000 A."));setOwn(currents,pick.value,v);feedback.textContent="";paint();});
        pick.classList.add("ui-field");amps.classList.add("ui-field");
        const row=K.fieldWith(pick,WaffleNavCommon.measure(amps,"A"));row.append(add);list.append(field("Add net",row));
      }
      paint();fs.append(list);return fs;
    }
    function layerTable(r,f){
      const wrap=el("div",null,"rules-table-wrap"),table=el("table",null,"ui-table rules-table"),hr=el("tr"),tbody=el("tbody");
      const keys=f.keys,labels=keys.map(k=>TYPES[r.type].fields.find(x=>x.key===layerValueKey(r.type,k)));
      for(const h of ["Layer",...labels.map(x=>x.label)])hr.append(el("th",h));
      const thead=el("thead");thead.append(hr);table.append(thead,tbody);
      for(const layer of [...new Set([...copperLayers,...Object.keys(r.layers)])]){
        const tr=el("tr"),name=el("td",layerLabel(layer));tr.append(name);
        let row=r.layers[layer]?{...r.layers[layer]}:{};
        // Edits go to a row object that is attached only while it has values.
        const target=write=>{
          if(write===true)return row;
          if(write===false){if(Object.keys(row).length)setOwn(r.layers,layer,row);else delete r.layers[layer];}
          return row;
        };
        labels.forEach((x,i)=>{const td=el("td");td.append(lengthInput(r,{...x,optional:true},target,keys[i],layerLabel(layer)+" "+x.label,r[layerValueKey(r.type,keys[i])],["layers",layer,keys[i]]));tr.append(td);});
        tbody.append(tr);
      }
      wrap.append(table);
      return K.section(f.label,{quiet:true,level:4,note:"Leave a cell empty to use the rule value shown in grey."},wrap);
    }

    // Altium source rules: browse, copy a minimum, or convert whole records.
    function useCandidate(c){
      const records=globalThis.WaffleDesignQueryRecord, [type,key]=legacyCandidate[c.key];
      const scope=records.selector(c.net?"net":"all",c.net);
      let r=rulesOf(type).find(x=>{const s=records.toSelector(x.scope);return (c.net?s?.kind==="net"&&s.value===c.net:s?.kind==="all")&&(!x.scope2||records.isAll(x.scope2));});
      if(!r){r=make(type,uniqueName(TYPES[type].altium+(c.net?"_"+c.net:"")),{scope});place(r,c.net?1:rulesOf(type).length+1);}
      r[key]=c.value;
      for(const group of TYPES[type].ranges||[])if(group.includes(key)){const i=group.indexOf(key);
        group.forEach((k,j)=>{if(r[k]!=null&&(j<i&&r[k]>c.value+EPS||j>i&&r[k]<c.value-EPS))r[k]=null;});}
      return r;
    }
    function sourcesView(){
      pane.append(el("h3","Altium source rules"));
      if(!sources.length){pane.append(el("p","Import an Altium .RUL file with Import rules, or open an Altium PCB, to browse its rules here.","rules-help"));return;}
      pane.append(el("p","Use copies a supported minimum into the matching Waffle rule. Add as rule converts the whole record with its scope. Apply to keep the changes and the source records.","rules-help"));
      const tools=el("div",null,"rules-toolbar");
      tools.append(button("Replace with supported rules",()=>{
        const originalSet=sources===openedSources&&JSON.stringify(normalize(working))===baseline&&JSON.stringify([...extras])===extrasBase;
        const r=replaceWithSource(working,sources,sourceView());
        for(const [id,x] of sourceOrigins(doc,r))extras.set(id,x);
        if(sources===openedSources){
          checkSel=readCheckSel(withoutDefaults(sourceCheckSelection(sourceView())??normalizeCheckSel(checkSel),r.defaults));
        }
        sourceAdoption=originalSet&&r.converted?{rules:JSON.stringify(normalize(working)),extras:JSON.stringify([...extras])}:null;
        status.textContent=r.converted+" of "+WaffleI18n.plural(r.total, "source rule")+" converted. "+WaffleI18n.plural(r.types, "rule type")+" replaced."+(sources===openedSources&&r.defaults.length?" "+defaultsNote(r.defaults,unit):"");paintTree();paintPane();
      }),button("Export source .RUL",safe(async()=>{await ctx.exportFile((doc.name||"Board").replace(/[\\/:*?"<>|]/g,"-")+".RUL",D.write(sources));})));
      const conversions=sourceConversions(sources,sourceView()),search=el("input"),list=el("div",null,"work-list rules-sources");
      search.type="search";search.placeholder="Find by name, kind or scope";search.setAttribute("aria-label","Find Altium rules");search.value=sourceQuery;
      search.oninput=()=>{sourceQuery=search.value;paintSources();};
      pane.append(tools,WaffleUI.searchField(search,{cls:"rules-find",type:true}),list);
      const paintSources=()=>K.keepFocus(list,drawSources);
      function drawSources(){
        list.replaceChildren();const needle=sourceQuery.trim().toLowerCase();
        const rows=sources.map((line,i)=>({line,i,r:D.describe(line)})).filter(({r})=>[r.name,r.kind,r.first,r.second].join(" ").toLowerCase().includes(needle));
        for(const {i,r} of rows.slice(0,100)){
          const card=disclosure(r.name+(r.enabled?"":" · Disabled"),"source-rule"),scopeText=r.first+(r.second&&r.second!=="All"?" ↔ "+r.second:"");
          card.dataset.key=String(i);card.append(el("p",r.kind+" · "+(scopeText||"Unspecified scope")+(r.priority?" · Priority "+r.priority:"")));
          const actions=el("div",null,"rules-toolbar"),converted=conversions[i];
          if(r.candidate&&converted.rule&&!converted.warning){const c=r.candidate;
            actions.append(button("Use "+formatLength(c.value,unit)+" for "+c.label.toLowerCase(),safe(()=>{
              const rule=useCandidate(c);paintTree();
              status.textContent=c.label+" set for "+(c.net||doc.name)+" in "+rule.name+". Apply to save this minimum.";
            })));}
          if(converted.rule){
            const records=rulesOf(converted.rule.type).map(rule=>extras.get(rule.id)?.origin).map(origin=>origin?.board===doc.id?origin.record:null);
            if(!records.includes(i+1))actions.append(button("Add as rule",()=>{
              const rule={...converted.rule,id:newId(),name:uniqueName(converted.rule.name)};
              let position=1;
              for(const [j,record] of records.entries()){
                const prior=record&&conversions[record-1];if(!prior)continue;
                if(prior.priority>converted.priority||prior.priority===converted.priority&&prior.index>i){position=j+1;break;}
                position=j+2;
              }
              extras.set(rule.id,sourceOrigin(doc,i+1,rule,converted.above));place(rule,position);
              status.textContent=rule.name+" added at priority "+rule.priority+".";paintTree();paintSources();
            }));
          }else card.append(el("small","Not converted: "+converted.reason,"rules-note"));
          if(converted.warning)card.append(el("small",Waffle.units.told(converted,"warning",unit),"rules-note"));
          if(actions.childElementCount)card.append(actions);
          const raw=disclosure("Source fields"),pairsList=el("dl",null,"rule-properties");raw.append(pairsList);
          raw.ontoggle=()=>{if(!raw.open||pairsList.childElementCount)return;for(const [key,value] of Object.entries(r.fields))pairsList.append(el("dt",key),el("dd",value||"—"));};
          card.append(raw);list.append(card);
        }
        if(rows.length>100)list.append(el("p","Showing 100 of "+rows.length+" matches. Refine the search to see more.","rules-help"));
        if(!rows.length)list.append(el("p","No matching rules.","rules-help"));
      }
      paintSources();
    }

    // Replacing a .RUL file can reorder records or remove them. Index only
    // unambiguous originals, so a previous native edit never attaches to an unrelated rule.
    function sourcePositions(next){
      const positions=new Map();
      next.forEach((line,i)=>positions.set(line,positions.has(line)?null:i+1));
      return positions;
    }
    async function store(){
      const ui=globalThis.WaffleNumericFields;
      if(ui?.pending(d) && !await ui.flush(d))return false;
      for(const ctrl of [...scopeControllers])if(ctrl?.flush)await ctrl.flush();
      // Accepting the source rules re-signs the stored copper under them: their scopes need the compiler.
      if(sourceAdoption&&!globalThis.WaffleDesignQuery&&globalThis.WaffleLazy?.need)await WaffleLazy.need("WaffleDesignQuery");
      const invalidScope=d.querySelector(".rules-query-input:not([hidden]):invalid");
      if(invalidScope){invalidScope.focus();throw Error(invalidScope.validationMessage);}
      const data=normalize(working);validate(data);
      const json=JSON.stringify(data),extrasNow=JSON.stringify([...extras]),ercNow=JSON.stringify(ercWork);
      const nextCheckSel=normalizeCheckSel(checkSel),checkSelNow=JSON.stringify(nextCheckSel),checkSelChanged=checkSelNow!==checkSelBase;
      const limitsChanged=json!==baseline||extrasNow!==extrasBase||ercNow!==ercBase,sourcesChanged=sources!==openedSources;
      const calculationChanged=JSON.stringify([calcRules,calcDefaults])!==JSON.stringify([calcBase,calcDefaultsBase]);
      const asmChanged=hasAsm&&JSON.stringify(asmClear)!==asmBase;
      const writesRules=limitsChanged||calculationChanged||fieldDrafts.size;
      let AsmMod=null;
      if(asmChanged)AsmMod=await globalThis.WaffleLazy.need("WaffleAssembly");
      if(!current()||sourcesNow()!==openedSources||
          (writesRules&&stored(doc,project)!==openedRules)||
          (checkSelChanged&&JSON.stringify(normalizeCheckSel(readCheckSel(doc.ruleCheckSelection)))!==checkSelBase))
        throw Error("The board or its original rules have changed. Reopen the Rules editor to use the current source.");
      if(sourcesChanged&&doc.sourceRules===undefined&&!globalThis.WaffleImportReports?.setSourceRules)
        throw Error("The import report is unavailable. Reopen the Rules editor to import this rule file.");
      const applyCheckSel=()=>{
        if(!checkSelChanged)return;
        if(nextCheckSel)doc.ruleCheckSelection=nextCheckSel;
        else delete doc.ruleCheckSelection;
      };
      let ids=null;
      if(writesRules||sourcesChanged||checkSelChanged||asmChanged)A.editOrThrow(ctx,()=>{
        let adopted;
        if(sourcesChanged){
          const positions=sourcePositions(sources);
          adopted=new Set((doc.appliedSourceRuleRecords||[]).map(n=>positions.get(openedSources[n-1])).filter(Boolean));
        }
        if(limitsChanged || fieldDrafts.size){
          // The project rule book: this board's rules and the schematic rules.
          const commit=()=>{
            P.edit(project,b=>{P.setBoard(b,project,doc,JSON.parse(json),extras);P.setErc(b,[...ercWork,...b.list.filter(r=>r.type===P.CALCULATION)]);});
            // The default rules, and this board's own copy of a shared rule, are stored under new ids; names are unique here.
            const now=new Map(stored(doc,project).list.map(r=>[r.name,r.id]));
            ids=new Map(data.list.map(r=>[r.id,now.get(r.name)]));
            applyCheckSel();
          };
          if(!sourcesChanged&&sourceAdoption?.rules===json&&sourceAdoption.extras===extrasNow)adoptSourcePours(doc,project,ctx.defs,commit);
          else commit();
        }else if(checkSelChanged){
          applyCheckSel();
        }
        const at=t=>({...t,ruleId:ids?.get(t.ruleId)??t.ruleId});
        for(const {target,entry} of fieldDrafts.values())globalThis.WaffleNumericFields.remember(project,at(target),entry&&{...entry,target:at(entry.target)});
        if(calculationChanged)P.edit(project,b=>P.setCalculationOptions(b,calcRules,calcBase,calcDefaults,calcDefaultsBase));
        if(asmChanged&&AsmMod)AsmMod.edit(project,{op:"set_clearance",gap:asmClear.gap,severity:asmClear.severity});
        if(adopted){
          if(sources.length!==openedSources.length||sources.some((line,i)=>line!==openedSources[i]))doc.sourceRulesReplaced=true;
          if(doc.sourceRules!==undefined)doc.sourceRules=sources.slice();
          else globalThis.WaffleImportReports.setSourceRules(doc,sources,pickedRuleFile);
          pickedRuleFile=undefined;
          openedSources=sources=sourcesNow();
          for(const r of project.rules?.list||[]){
            const o=r.origin;
            if(o?.kind==="import"&&o.tool==="Altium"&&o.board===doc.id&&Number.isInteger(o.record)&&o.record>=1&&o.record<=sources.length)adopted.add(o.record);
          }
          if(adopted.size)doc.appliedSourceRuleRecords=[...adopted].sort((a,b)=>a-b);
          else delete doc.appliedSourceRuleRecords;
        }
      // The project's fields (the rule book, what was typed in the fields) and the board's own (its source rules, its
      // stored copper's signature): no object's content.
      },undefined,[{doc,items:[],fields:true},{fields:true}]);
      if(fieldDrafts.size){fieldDrafts.clear();globalThis.WaffleNumericFields.attachHost(globalThis.WaffleNavHost);}
      if(writesRules)openedRules=stored(doc,project);
      if(ids&&[...ids].some(([from,to])=>from!==to)){
        working=migrate(openedRules);readExtras(P.book(project));
        if(sel.kind==="rule")sel={...sel,id:ids.get(sel.id)??sel.id};
        paintTree();paintPane();
      }
      calcBase=copyRules(calcRules);calcDefaultsBase={...calcDefaults};asmBase=JSON.stringify(asmClear);
      baseline=JSON.stringify(normalize(working));extrasBase=JSON.stringify([...extras]);savedDraft=snapshot();ercBase=ercNow;checkSelBase=checkSelNow;sourceAdoption=null;return true;
    }
    // ---- project rule fields: severity, and (with several boards) the boards a rule applies to
    function v3Fields(r){
      if(!P)return [];
      const x=extras.get(r.id)||{},out=[],sev=el("select");sev.setAttribute("aria-label","Severity");
      for(const [v,label] of [["",severityWord("error")+" (default)"],...["fatal","error","warning","hint"].map(s=>[s,severityWord(s)]),["off","Off"]])sev.add(new Option(label,v));
      sev.value=x.severity||"";sev.onchange=()=>{const y={...(extras.get(r.id)||{})};if(sev.value)y.severity=sev.value;else delete y.severity;extras.set(r.id,y);};
      out.push(field("Severity",sev,{note:"Off turns the rule off; Warning and Hint report without failing the check."}));
      if(allBoards.length>1){
        const box=el("div",null,"rules-boards"),now=allBoards.filter(b=>P.appliesToBoard(x,b.id)).map(b=>b.id);
        for(const b of allBoards){const l=el("label"),c=el("input");c.type="checkbox";c.checked=now.includes(b.id);c.disabled=b===doc;
          c.onchange=()=>{const y={...(extras.get(r.id)||{})},set=new Set(allBoards.filter(b=>P.appliesToBoard(y,b.id)).map(b=>b.id));y.exceptBoards=null;if(c.checked)set.add(b.id);else set.delete(b.id);set.add(doc.id);
            y.boards=allBoards.map(q=>q.id).filter(id=>set.has(id));if(y.boards.length===allBoards.length)delete y.boards;extras.set(r.id,y);};
          l.append(c," "+b.name);box.append(l);}
        out.push(field("Boards",box,{note:"The boards this rule applies to."}));
      }
      return out;
    }
    // ---- Rules for This…: the rules that apply to the object, the winner of each type first
    function forView(){
      pane.append(el("h3","Rules for this…"),el("p","The rules that apply to "+subjectText()+", by rule type in priority order. The first of each type applies; the others are shadowed.","rules-help"));
      const R2=compile(working,{doc,project,explicit:true}),o={net:subject.net||"",component:subject.component,layer:subject.layer,span:subject.layer?sideSpan(subject.layer):undefined,pair:R2.pairOfNet.get(subject.net)?.name};
      const table=el("table",null,"ui-table rules-table"),hr=el("tr"),tbody=el("tbody"),thead=el("thead");
      for(const h of ["Type","Rule","Scope","Status"])hr.append(el("th",h));thead.append(hr);table.append(thead,tbody);
      let n=0;
      for(const type of ORDER){
        const hits=R2.byType[type].filter(r=>r.m1(o)||(r.m2&&r.m2(o)));
        hits.forEach((r,i)=>{n++;const tr=el("tr",null,i?"is-muted":"");tr.append(el("td",sentence(TYPES[type].title)));const td=el("td");td.append(button(r.name,()=>select({kind:"rule",id:r.id}),"rules-link"));tr.append(td,el("td",scopeQuery(r.scope)+(r.scope2?" , "+scopeQuery(r.scope2):"")),el("td",i?"Shadowed by "+hits[0].name:"Applies"));tbody.append(tr);});
      }
      const wrap=el("div",null,"rules-table-wrap");wrap.append(table);pane.append(n?wrap:el("p","No rule applies to this object.","rules-help"));
    }
    const subjectText=()=>[subject.component&&"component "+subject.component,subject.net&&"net "+subject.net,subject.layer&&"layer "+subject.layer].filter(Boolean).join(", ")||"the selection";
    // ---- Signals and Tags: the signal model's view (signals.js); edits in the Signals panel
    function signalsView(){
      pane.append(el("h3","Signals and tags"),el("p","Net classes, differential pairs, their classes and xSignals are signals and tags. Rules scope to them with Signal and Tag (InSignal, HasTag); Net class, Differential pair and xSignal scopes read the same model. Edit them in the Signals panel.","rules-help"));
      pane.append(button("Open the signals panel",()=>act("signals-panel")));
      const S=globalThis.WaffleSignals;if(!S)return;
      let M=null;try{M=S.model(project,doc);}catch(e){pane.append(el("p",e.message,"rules-help"));return;}
      const table=el("table",null,"ui-table rules-table"),hr=el("tr"),tbody=el("tbody"),thead=el("thead");
      for(const h of ["Signal","Kind","Tags","Nets"])hr.append(el("th",h));thead.append(hr);table.append(thead,tbody);
      for(const s of M.signals.slice(0,500)){const tr=el("tr");for(const v of [s.name,s.kind,s.tags.join(", "),[...M.netsOfSignal(s.name)].join(", ")])tr.append(el("td",v));tbody.append(tr);}
      const L=M.legacy(),tags=el("table",null,"ui-table rules-table"),th=el("tr"),tb=el("tbody"),tt=el("thead");
      for(const h of ["Net class (tag)","Nets"])th.append(el("th",h));tt.append(th);tags.append(tt,tb);
      for(const [c,nets] of Object.entries(L.netClasses)){const tr=el("tr");tr.append(el("td",c),el("td",nets.join(", ")));tb.append(tr);}
      const w1=el("div",null,"rules-table-wrap"),w2=el("div",null,"rules-table-wrap");w1.append(table);w2.append(tags);
      const signalTitle=el("h4","Signals"),tagTitle=el("h4","Tags as net classes");
      WaffleUI.labelBy(signalTitle,table);WaffleUI.labelBy(tagTitle,tags);
      pane.append(signalTitle,M.signals.length?w1:el("p","No signals declared.","rules-help"),tagTitle,Object.keys(L.netClasses).length?w2:el("p","No tags.","rules-help"));
    }
    // ---- Schematic: ERC checks as rules (severity per check), the connection matrix and net scope
    function schematicView(){
      pane.append(el("h3","Schematic"),el("p","Electrical rule checks as rules. Each check's severity applies to the whole schematic; a check can also be scoped (for example off for InComponentClass('TestPoints')). Off turns the check off.","rules-help"));
      const levels=E.fromStored(P.erc(project,{format:"atrium-rules",version:3,units:"mm",list:ercWork})).checks;
      const table=el("table",null,"ui-table rules-table"),hr=el("tr"),tbody=el("tbody"),thead=el("thead");
      for(const h of ["Group","Check","Severity","Scoped rules"])hr.append(el("th",h));thead.append(hr);table.append(thead,tbody);
      for(const c of E.CHECKS.filter(c=>!c.authored)){
        const type=P.ercType(c.id),sev=el("select");sev.setAttribute("aria-label",c.name+" severity");
        for(const [v,label] of [["off","Off"],...["warning","error","fatal"].map(s=>[s,severityWord(s)])])sev.add(new Option(label,v));
        sev.value=P.LEVEL_SEVERITY[levels[c.id]]||"warning";
        const records=globalThis.WaffleDesignQueryRecord;
        sev.onchange=()=>{ercWork=ercWork.filter(r=>!(r.type===type&&records.isAll(r.scope)));if(sev.value!==P.LEVEL_SEVERITY[c.level])ercWork.push({id:"erc-"+c.id,type,name:type.slice(3),enabled:true,priority:1,scope:records.selector("all"),severity:sev.value,where:"schematic"});paintTree();};
        const scoped=ercWork.filter(r=>r.type===type&&r.scope&&!records.isAll(r.scope)).map(r=>scopeQuery(r.scope)+" → "+(r.severity||"error")).join("; ");
        const tr=el("tr"),td=el("td");td.append(sev);tr.append(el("td",c.group),el("td",c.name),td,el("td",scoped||"—"));tbody.append(tr);
      }
      const wrap=el("div",null,"rules-table-wrap");wrap.append(table);
      pane.append(wrap,button("Connection matrix and options…",ercOptions,"rules-view-link"));
    }
    function assemblyClearanceView(){
      pane.append(el("h3","Clearance between boards"),el("p","Minimum gap between installed boards in this product. Collisions are always reported as errors.","rules-help"));
      const gap=el("input",null,"ui-field");gap.type="text";gap.value=String(lengthValue(asmClear.gap,unit));gap.setAttribute("aria-label","Clearance between boards");
      gap.onchange=()=>{const v=parseLength(gap.value,unit);if(!Number.isFinite(v)||v<0||v>1e6){gap.value=String(lengthValue(asmClear.gap,unit));return report(Error("Enter a non-negative clearance."));}asmClear={...asmClear,gap:v};gap.value=String(lengthValue(v,unit));feedback.textContent="";};
      const sev=K.select(ASM_SEVS,{value:asmClear.severity,label:"Severity"});
      sev.onchange=()=>{asmClear={...asmClear,severity:sev.value};};
      pane.append(K.propRow("Clearance",WaffleNavCommon.measure(gap,unit),{help:"Minimum distance between boards."}),
        K.propRow("Severity",sev,{help:"Off turns off clearance warnings without disabling collisions."}));
    }
    function calculationView(){
      const C=globalThis.WaffleCalculationChecks,L=globalThis.WaffleLazy;
      if(!C){
        if(!calcLoading&&L?.modules?.().includes("WaffleCalculationChecks"))calcLoading=L.need("WaffleCalculationChecks").then(()=>{
          if(sel.kind==="calculations"||sel.kind==="calculation-sheet")paintPane();
        },report).finally(()=>{calcLoading=null;});
        return;
      }
      const documentId=sel.kind==="calculation-sheet"?sel.id:null;
      pane.append(el("h3",documentId?project.documents.find(x=>x.id===documentId)?.name:C.t("calculations.rules.title")));
      C.render(pane,{project,rules:calcRules,defaults:calcDefaults,documentId,kit:K,
        onEdit:safe(target=>C.focus(globalThis.WaffleNavHost,target))});
    }
    async function loadRuleFile(f){
      if(/\.rul$/i.test(f.name)){
        if(doc.sourceRules===undefined&&!globalThis.WaffleImportReports?.setSourceRules&&globalThis.WaffleLazy)
          await globalThis.WaffleLazy.need("WaffleImportReports");
        const bytes=typeof f.arrayBuffer==="function"?new Uint8Array(await f.arrayBuffer()):f.bytes instanceof Uint8Array?f.bytes:new Uint8Array(f.bytes||[]);
        const imported=D.read(bytes),positions=sourcePositions(imported);
        if(doc.sourceRules===undefined){
          const sidecars=globalThis.WaffleImportSidecars || await globalThis.WaffleLazy?.need("WaffleImportSidecars");
          if(!sidecars)throw Error("The original rule file could not be verified.");
          pickedRuleFile={file:f,bytes,sha256:await sidecars.sha(bytes)};
        }
        const linked=P.originRecords({...doc,sourceRules:sources},working.list.map(r=>({...r,origin:extras.get(r.id)?.origin})));
        for(const [id,x] of extras){
          const o=x.origin;
          if(o?.kind!=="import"||o.tool!=="Altium"||o.board!==doc.id)continue;
          const n=positions.get(sources[(o.record||linked.get(id))-1]);
          if(n)x.origin={...o,record:n};else x.origin=null;
        }
        sources=imported;sourceQuery="";select({kind:"sources"});
        status.textContent=WaffleI18n.plural(imported.length, "source rule")+" loaded. Use a minimum or add rules, then Apply to keep the source rules for this board.";return;
      }
      const content=f.text?await f.text():typeof f.arrayBuffer==="function"?new TextDecoder().decode(await f.arrayBuffer()):new TextDecoder().decode(f.bytes||[]);
      const data=validate(Waffle.readJSON(content,"rules file"));working=fromFile(data);select({kind:"root"});
      status.textContent="Imported "+f.name+(data.version===1?" (version 1, converted to rule records)":"")+". Apply to store these rules in the project.";
    }
    // The footer, as a document tab's: Import rules… and Export rules… and the status line, then Save and run DRC,
    // Apply (stores and stays open) and Save (stores and closes). No Cancel: the tab's × asks when there are unsaved changes.
    const footer=el("footer",null,"ui-split-foot rules-footer"),footStart=el("div",null,"ui-split-foot-start"),footEnd=el("div",null,"ui-split-foot-end");
    const saveRules=async()=>{if(!await store()||!current())return false;ctx.info("Rules updated");d.close();return true;};
    footStart.append(K.button("Import rules…",{run:safe(async()=>{
      const f=await ctx.pickFile([".waffle-rules",".rul"]);if(!f)return;
      await loadRuleFile(f);
    })}),K.button("Export rules…",{run:safe(async()=>{
      for(const ctrl of [...scopeControllers])if(ctrl?.flush)await ctrl.flush();
      const data=normalize(working);validate(data);
      await ctx.exportFile((project.name||"Board").replace(/[\\/:*?"<>|]/g,"-")+".waffle-rules",JSON.stringify(data,null,2));
    })}),line,alert);
    footEnd.append(K.button("Save and run DRC",{run:safe(async()=>{
      if(doc.kind!=="pcb")throw Error("Open a PCB layout to run checks on that board.");
      if(!await store()||!current())return;
      const host=globalThis.WaffleNavHost;
      if(host&&host.doc()!==doc){
        await host.selectDocument(doc.id);
        if(!current()||host.doc()!==doc)return;
      }
      d.close();
      if(host)await host.act("drc");
      else if(globalThis.WaffleEditorWorkflows)await WaffleEditorWorkflows.checkDRC(ctx);
      else ctx.info("Open a board in the editor to run the design rule check.");
    })}),K.button("Apply",{run:safe(async()=>{if(!await store()||!current())return;status.textContent="Rules applied.";ctx.info("Rules updated");})}),
    K.button("Save",{variant:"primary",run:safe(saveRules)}));
    footer.append(footStart,footEnd);
    // What Save would write: the rules, their project fields, the schematic and calculation rules, the check selection,
    // adopted source rules and typed field values.
    const snapshot=()=>JSON.stringify([working,[...extras],ercWork,normalizeCheckSel(checkSel),sources===openedSources?null:sources,
      [...fieldDrafts],calcRules,calcDefaults,asmClear]);
    let savedDraft=snapshot();
    const tabbed=!!(V&&globalThis.document&&ctx.tab!==false);
    const guard=tabbed&&WaffleLeaveProject.editor(d,{name:()=>"Rules and constraints",reveal:()=>V.show("rules"),save:safe(saveRules),
      state(){const now=snapshot();return now!==savedDraft||globalThis.WaffleNumericFields.pending(d)?now:null;}});
    const canClose=()=>{if(!d.unsaved())return true;guard.tryClose().catch(report);return false;};
    function sync(){if(guard&&d.open)guard.sync();}
    // Controls can repaint the pane in their handlers. Observe the result even if the target was removed.
    for(const event of ["change","click","input"])d.addEventListener(event,()=>queueMicrotask(sync),true);
    d.addEventListener("keydown",e=>{if(e.key==="Escape"){e.preventDefault();if(tabbed)V.hide("rules");else d.close();}});
    d.append(head,body,footer);
    d.addEventListener("close",()=>{
      disposeScopes();
      // Closed from its tab (no button inside it took the focus): the keyboard goes back to the canvas, not the page.
      const focused=d.contains(document.activeElement);
      d.remove();
      if(focused)globalThis.WaffleNavHost?.canvas?.()?.focus({preventScroll:true});
      if(openEditor!==d)return;
      openEditor=null;
      if(tabbed)V.close("rules");
    },{once:true});
    const moved=focusMoved();
    if(tabbed)V.open("rules",{title:"Rules and constraints",icon:"book",mount:box=>box.append(d),canClose,onClose:()=>{if(d.open)d.close();}});else document.body.append(d);
    if(ctx.section==="sources"&&sources.length)sel={kind:"sources"};/* import-rules.js: Review… */
    else if(ctx.section==="checks")sel={kind:"checks"};
    globalThis.WaffleShell?.adoptDialog?.(d,{defaultAction:false});
    paintTree();paintPane();
    // show() takes the keyboard; the attribute does not.
    if(!moved&&typeof d.show==="function")d.show();else d.setAttribute("open","");
    applyTreeW(treeW);
    if(ctx.importRulesFile)safe(loadRuleFile)(ctx.importRulesFile);
    if(!moved)(tree.querySelector('.rules-node[tabindex="0"]')||tree.querySelector(".rules-node"))?.focus();
    return d;
  }
  return {open,rulesFor};
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleRulesEditor;
