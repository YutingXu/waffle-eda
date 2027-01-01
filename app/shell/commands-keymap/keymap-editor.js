"use strict";
// Keyboard shortcuts editor (Preferences › Keyboard Shortcuts), loaded on first use by
// WaffleKeymap.open() in keymap.js. open(api, internals, ctx): api is WaffleKeymap; internals are
// the key map's preset name and title, user-binding count and the open-dialog slot.
// A searchable, category-filtered table of every command. Defaults to Bound shortcuts so the
// dialog opens populated; searching automatically widens across all commands. Click a key chip
// to record a chord or sequence (Enter or a pause finishes, Esc cancels).
globalThis.WaffleKeymapEditor = (() => {
  const RAIL_MIN=148,RAIL_MAX=300,RAIL_DEFAULT=184,RAIL_KEY="atrium-km-rail-w";
  function loadRailWidth(){
    try{const v=Number(globalThis.localStorage?.getItem(RAIL_KEY));return Number.isFinite(v)&&v>=RAIL_MIN&&v<=RAIL_MAX?v:RAIL_DEFAULT;}catch{return RAIL_DEFAULT;}
  }
  function saveRailWidth(w){
    try{globalThis.localStorage?.setItem(RAIL_KEY,String(Math.round(w)));}catch{}
  }

  // ---------------------------------------------------------------- where a shortcut works
  // The places a user can choose, each with the condition that the key map stores for it. A later one lies within an earlier one.
  const PLACES=[{id:"all",label:"Everywhere",when:"",says:"everywhere",tip:"Works in every editor."},
    {id:"schematic",label:"Schematics",when:"schematic",says:"on schematics",tip:"Works on schematics."},
    {id:"pcb",label:"Boards",when:"pcb",says:"on boards",tip:"Works on boards, also in the 3D view."},
    {id:"view3d",label:"3D view",when:"pcb && view3d",says:"in the 3D view",tip:"Works while the board is shown in 3D."}];
  // What is left for a shortcut that works on neither of them. It is read, and never offered.
  const ELSEWHERE={id:"other",label:"Drawings and panels",when:"!pcb && !schematic",says:"in drawings and panels",tip:"Works in drawings and panels."};
  // The lists that run their own commands (keymap.js `focus`).
  const LISTS={library:"Library list",views:"Saved views",slides:"Slides strip"};
  // Splits a shortcut's condition into its place and the rest, the finer rule, as a list of clauses.
  function places(api){
    const PLACE=new Set(["pcb","schematic","view3d","!pcb","!schematic"]),cut=new Map(),shorter=new Map(),design=api.contexts().map(s=>s.kind==="pcb"||s.kind==="schematic");
    const clauses=when=>{if(!cut.has(when)){const e=api.parseWhen(api.contextOf("",when));cut.set(when,e?(e.and||[e]).map(x=>api.whenText(x,1)):[]);}return cut.get(when);};
    // The states in which a condition holds. One that names an extension's own tool has them a second time, with that tool active.
    const tools=new Set(api.contexts().map(s=>s.tool)),states=when=>{
      const active=when.replace(/\btool == ([\w.-]+)/g,(text,tool)=>tools.has(tool)?text:"true");
      return active===when?api.statesOf(when):[...api.statesOf(when),...api.statesOf(active)];
    };
    const alike=(a,b)=>a.length===b.length&&a.every(x=>b.includes(x)),acts=when=>states(when).includes(true);
    const ruleOf=(cmd,when)=>clauses(when).filter(x=>!PLACE.has(x)&&!clauses(cmd.when).includes(x));
    // The place of a condition is the smallest that holds it on schematics and boards: what is only kept off boards reads
    // Schematics, though it works in drawings and panels too. `strict` counts those.
    const within=(when,p,strict)=>{const at=api.statesOf(p.when),n=at.length;return states(when).every((v,i)=>!v||at[i%n]||!strict&&!design[i%n]);};
    const smallest=when=>[...PLACES,ELSEWHERE].findLast(p=>within(when,p));
    // A rule that holds in no state the key map knows says nothing about the place.
    const known=(cmd,rule)=>acts(api.contextOf(cmd.when,rule.join(" && ")))?rule.join(" && "):"";
    const choices=(cmd,rule)=>PLACES.filter(p=>{const when=api.contextOf(api.contextOf(cmd.when,p.when),known(cmd,rule));return acts(when)&&smallest(when)===p;});
    // Waffle's own rules for a command, in every key set, now and in 0.8.7.
    const everySet=cmd=>api.presets().flatMap(set=>api.setRows(cmd.id,set.id)),rules=cmd=>everySet(cmd).flatMap(x=>[x.when,x.wasWhen??x.when]).map(when=>ruleOf(cmd,when));
    // A rule in few words: without what changes nothing while the canvas has the keyboard, and without the place.
    function short(expr){
      if(!shorter.has(expr)){
        const e=api.parseWhen(expr),top={and:e?e.and||[e]:[]},canvas=api.contexts().map(s=>s.canvas),held=()=>states(api.whenText(top)).filter((v,i)=>canvas[i%canvas.length]).join(),all=held();
        (function trim(e){
          const list=e.and||e.or||(e.not?[e.not]:[]);
          list.forEach(trim);
          if(!e.not)for(const x of [...list])if(list.length>1||e===top){const i=list.indexOf(x);list.splice(i,1);if(held()!==all)list.splice(i,0,x);}
        })(top);
        shorter.set(expr,api.describeWhen(api.whenText({and:top.and.filter(x=>!PLACE.has(api.whenText(x,1)))})));
      }
      return shorter.get(expr);
    }
    // The full rule for a tooltip, after the few words wherever those put it differently, as they may be cut in their row.
    const full=expr=>{const words=short(expr),all=api.describeWhen(expr);return all.toLowerCase().includes(words.toLowerCase())?all:words+"\n"+all;};
    // What the dialog says of a command's shortcut with this condition. `when` is the condition, and `expr` the same with the command's own.
    function of(cmd,when){
      const expr=api.contextOf(cmd.when,when);
      if(cmd.focus)return {label:LISTS[cmd.focus]||cmd.focus,when,expr,words:"",choices:[],tip:api.describeWhen(expr)};
      // (A condition that holds in no state the key map knows has its place from its clauses of a place.)
      const rule=ruleOf(cmd,when),placing=clauses(expr).filter(x=>PLACE.has(x)).join(" && "),at=acts(expr)?expr:placing,place=smallest(at),
        sure=within(at,place,true)&&(place!==ELSEWHERE||["drawing","panel"].every(kind=>acts(api.contextOf(at,"kind == "+kind))));
      const custom=!acts(placing)||rule.length>0&&!rules(cmd).some(x=>alike(x,rule)),mine=custom?[]:rule,list=choices(cmd,mine),open=custom||list.length>1&&list.includes(place);
      const only=!open&&sure&&place.when?"This shortcut only works "+place.says+".":"",plain=sure&&clauses(expr).every(x=>PLACE.has(x));
      return {label:custom?"Custom":place.label,place,custom,rule:mine,when,expr,words:custom?"":short(expr),choices:open?list:[],
        tip:custom?api.describeWhen(expr)+"\n"+when:plain?only||place.tip:full(expr)+(only&&"\n"+only)};
    }
    // The condition to store for a place with a finer rule: none for the place where the command works anyway, and Waffle's
    // own spelling where the set has this key there.
    function when(cmd,rule,place,key){
      const text=api.contextOf(smallest(api.contextOf(cmd.when,known(cmd,rule)))===place?"":place.when,rule.join(" && "));
      return api.setRows(cmd.id).find(x=>{if(!x.key||api.normalize(x.key)!==key)return false;const at=of(cmd,x.when);return at.place===place&&alike(at.rule,rule);})?.when??text;
    }
    // Where a new key starts: everywhere, or the command's only place, with the finer rule that all of the set's own keys for
    // it share, or those of every set where this one has none.
    function fresh(cmd){
      const keyed=list=>list.filter(x=>x.key),own=keyed(api.setRows(cmd.id)),[rule=[],...others]=(own.length?own:keyed(everySet(cmd))).map(x=>ruleOf(cmd,x.when)),shared=others.every(x=>alike(x,rule))?rule:[],[place]=cmd.focus?[]:choices(cmd,shared);
      return of(cmd,place?when(cmd,shared,place,""):shared.join(" && "));
    }
    return {of,when,fresh,short,full,
      // Whether two shortcuts can meet by their places alone, and whether a command can act in a place at all.
      meet:(a,b)=>acts(api.contextOf(a.place.when,b.place.when)),acts:(cmd,id)=>acts(api.contextOf(cmd.when,PLACES.find(p=>p.id===id).when))};
  }

  function open(api,I,ctx={}){
    const doc=globalThis.document,K=globalThis.WaffleUIKit,el=(tag,text,cls)=>WaffleNavCommon.elementIn(doc, tag, text, cls);
    const button=(text,fn,cls,label)=>{const n=el("button",text,cls);n.type="button";n.onclick=fn;if(label){n.title=label;n.setAttribute("aria-label",label);}return n;};
    const presetPick=K.select(api.presets().map(p=>[p.id,p.title]),{value:I.presetName(),label:"Key map preset"});
    presetPick.onchange=()=>{api.setPreset(presetPick.value);status("Preset: "+I.presetTitle(presetPick.value)+". Your own bindings still apply on top.");};
    const restore={label:"Restore defaults…",role:"utility",run:async()=>{
      if(!I.userCount())return false;
      if(!await WaffleShell.confirm("Your own key bindings are removed, and the preset's keys apply again.",{title:"Restore defaults for keyboard shortcuts?",scope:"app",confirmLabel:"Restore defaults",danger:true}))return false;
      api.resetAll();status("All bindings reset to the preset.");return false;
    }};

    const searchWrap=K.search({placeholder:"Search by command, key or place",label:"Search shortcuts"}),search=searchWrap.input;

    let mode="bound",activeCat="__all__";
    const seg=K.segmented([["bound","Bound"],["all","All"],["modified","Modified"]],{value:mode,label:"Filter bindings",onChange:id=>{if(mode===id)return;mode=id;show();}});
    const modeBtns=Object.fromEntries([...seg.children].map(b=>[b.value,b]));

    const scope=K.select(PLACES.map(p=>[p.id,p.when?p.label:"All places"]),{value:"all",label:"Where"});
    const kindOf=()=>({all:"all",schematic:"schematic"})[scope.value]||"pcb",where=places(api),seen=new WeakMap();
    // Where a shortcut of the key map works. (The key map makes its shortcuts anew with each change.)
    const at=r=>{
      if(!seen.has(r)){
        const here=where.of(r.command,r.row.when||""),expr=api.contextOf(r.command.when,r.when);
        // (While a board is routed a key may stand in for another, routing.spaceCyclesCorner: it says when, and has its place from there.)
        if(expr!==here.expr)Object.assign(here,{words:where.short(expr),tip:where.full(expr)});
        if(r.key!==api.normalize(r.row.key)){const {place}=where.of(r.command,r.when);Object.assign(here,{place,label:place.label,choices:[],tip:here.tip+"\nThis key stands in for "+api.display(r.row.key)+"."});}
        seen.set(r,here);
      }
      return seen.get(r);
    };
    const rule=r=>api.describeWhen(api.contextOf(r.command.when,r.when)); // in words
    // What was changed or added here stays in view, whatever the filters say, until one of them changes: a command's ID, and
    // for each shortcut its identity.
    const touched=new Set(),identity=(cmd,key,when)=>[cmd.id,key,when].join("\n");

    // The categories are a radio group: one tab stop, and the arrows, Home and End choose a category (the library's keys).
    const rail=K.list([],{label:"Command categories",role:"radiogroup"});rail.classList.add("km-rail");
    const splitter=el("div",null,"ui-splitter km-splitter");
    splitter.setAttribute("role","separator");splitter.setAttribute("aria-orientation","vertical");
    splitter.setAttribute("aria-label","Resize category list");splitter.tabIndex=0;

    const grid=el("table",null,"ui-table km-table"),thead=el("thead"),body=el("tbody");
    const hr=el("tr");
    for(const h of ["Command","Shortcut","Where","Actions"]){
      const th=el("th");th.scope="col";th.append(el("span",h,h==="Actions"?"visually-hidden":""));hr.append(th);
    }
    thead.append(hr);grid.append(thead,body);
    const wrap=el("div",null,"km-scroll");wrap.append(grid);
    // A list-detail split: the categories, the splitter that resizes them, and the table.
    const pane=el("div",null,"ui-split km-body");pane.append(rail,splitter,wrap);

    let railW=loadRailWidth();
    const setRailW=(w,persist)=>{
      railW=Math.max(RAIL_MIN,Math.min(RAIL_MAX,Math.round(w)));
      pane.style.setProperty("--ui-split-list",railW+"px");
      splitter.setAttribute("aria-valuenow",String(railW));
      splitter.setAttribute("aria-valuemin",String(RAIL_MIN));
      splitter.setAttribute("aria-valuemax",String(RAIL_MAX));
      if(persist)saveRailWidth(railW);
    };
    setRailW(railW,false);
    splitter.addEventListener("pointerdown",e=>{
      if(e.button!==0)return;
      const startX=e.clientX,startW=railW;
      splitter.dataset.dragging="";
      globalThis.WafflePointerDrag?.follow(splitter,e,{
        move:ev=>setRailW(startW+(ev.clientX-startX),false),
        end:()=>{delete splitter.dataset.dragging;saveRailWidth(railW);}
      });
    });
    splitter.addEventListener("dblclick",()=>setRailW(RAIL_DEFAULT,true));
    splitter.addEventListener("keydown",e=>{
      const step=e.shiftKey?32:12;
      if(e.key==="ArrowLeft"){e.preventDefault();setRailW(railW-step,true);}
      else if(e.key==="ArrowRight"){e.preventDefault();setRailW(railW+step,true);}
      else if(e.key==="Home"){e.preventDefault();setRailW(RAIL_MIN,true);}
      else if(e.key==="End"){e.preventDefault();setRailW(RAIL_MAX,true);}
    });

    // The footer status is the last message, or else the hint for the current filter.
    const line=K.statusLine(""),lineText=line.querySelector(".ui-status-text");
    const GONE="That shortcut has changed meanwhile. Nothing was changed.";
    let note="",hint="";
    const showStatus=()=>{lineText.textContent=note||hint;};
    // `editing`: a shortcut being recorded, in a cell marked so for K.redraw.
    let editing=null,pending=0,off=()=>{};
    // Enter in the search or a select changes nothing, as before the builder: Close is not the Enter default.
    const d=WaffleShell.dialog({scope:"app", title:"Keyboard shortcuts",className:"keymap-dialog",size:"large",height:720,
      // The preset select stays at the head's end: at 880 px the band cannot hold it beside the search whole.
      headActions:[presetPick],toolbar:[searchWrap,seg,scope],body:[pane],status:line,initialFocus:search,
      actions:[{label:"Import…",role:"utility",run:()=>importKeys().then(()=>false)},{label:"Export…",role:"utility",run:()=>exportKeys().then(()=>false)},restore,
        {label:"Close",role:"primary",default:false}],
      onClose:()=>{stopEditing();off();clearTimeout(pending);I.setOpen(null);ctx.onClose?.();}});
    I.setOpen(d);
    function status(t){note=t||"";showStatus();}
    function issues(){
      const map=new Map();
      for(const c of api.conflicts())for(const side of [c.a,c.b]){const k=side.command+"\u0000"+side.key+"\u0000"+side.when;if(!map.has(k))map.set(k,[]);map.get(k).push(c);}
      return map;
    }
    function buildRail(allCount,conflictTotal,catCounts){
      rail.replaceChildren();
      const addItem=(id,label,n,opts={})=>{
        const r=K.row({title:label,meta:K.count(n,opts.danger&&n>0?{tone:"danger",strong:true}:{}),checked:activeCat===id,
          run:()=>{if(activeCat===id)return;activeCat=id;show();}});
        r.classList.add("km-cat");r.dataset.key=id;
        rail.append(r);
      };
      addItem("__all__","All categories",allCount);
      addItem("__conflicts__","Conflicts",conflictTotal,{danger:true});
      if(catCounts.size){
        const sep=el("hr",null,"km-rail-sep");sep.setAttribute("role","none");
        rail.append(sep);
        for(const [cat,n] of catCounts)addItem(cat,cat,n);
      }
    }
    // Another filter: what was kept in view goes.
    const show=()=>{touched.clear();K.keepFocus(pane,draw);};
    function draw(){
      stopEditing();clearTimeout(pending);presetPick.value=I.presetName();
      const q=search.value.trim().toLowerCase(),kind=kindOf(),place=scope.value,problems=issues(),t=api.table();
      const spokenQuery=q.replace(/\bctrl\b/g,"control").replace(/\bcmd\b/g,"command");
      const conflictTotal=new Set([...problems.values()].flat()).size;
      let keyQ="";
      if(q)try{keyQ=api.normalize(q).toLowerCase();}catch{}

      // The shortcuts that have each key. (A list has its keys for itself.)
      const users=new Map();
      for(const r of t.all)if(!r.command.focus)for(const seq of r.seqs.map(String))users.set(seq,[...users.get(seq)||[],r]);
      const shares=r=>!r.command.focus&&r.seqs.some(seq=>users.get(String(seq)).some(x=>x.id!==r.id&&where.meet(at(r),at(x))));

      // First pass: evaluate scope & counts so segment badges and category rail are always accurate.
      const entries=[];
      let boundTotal=0,allTotal=0,modTotal=0;
      for(const cmd of api.commands()){
        const all=t.byCommand.get(cmd.id)||[],modified=api.isModified(cmd.id);
        let recs=place==="all"?all:all.filter(r=>api.kinds(r)[place]||touched.has(identity(cmd,r.key,r.row.when||"")));
        // (A command that stays in view without a shortcut here shows those it has elsewhere.)
        if(!recs.length&&touched.has(cmd.id))recs=all;
        else if(place!=="all"&&!recs.length&&(all.length||!where.acts(cmd,place)))continue;
        const flagged=recs.map(r=>problems.get(cmd.id+"\u0000"+r.key+"\u0000"+r.when)||null);
        const hasConflict=flagged.some(Boolean);
        const titleText=api.nameOf(cmd,kind,true);
        allTotal++;
        if(recs.length)boundTotal++;
        if(modified)modTotal++;
        entries.push({cmd,recs,modified,flagged,hasConflict,title:titleText,kept:touched.has(cmd.id)});
      }
      modeBtns.bound.textContent="Bound ("+boundTotal+")";
      modeBtns.all.textContent="All ("+allTotal+")";
      modeBtns.modified.textContent="Modified ("+modTotal+")";
      restore.button.disabled=!I.userCount();

      // Mode filter (searching in Bound mode automatically widens to All so unbound commands are discoverable).
      const effectiveMode=q&&mode==="bound"?"all":mode;
      const modeMatches=e=>effectiveMode==="all"?true:effectiveMode==="bound"?e.recs.length>0:e.modified;
      const queryMatches=e=>{
        if(!q)return true;
        const hay=[e.title,e.cmd.title,e.cmd.id,e.cmd.category,api.describeWhen(e.cmd.when),
          ...e.recs.flatMap(r=>[r.key,api.display(r.key),api.display(r.key,true),at(r).label,at(r).words,rule(r)])].filter(Boolean).join("  ").toLowerCase();
        return hay.includes(q)||hay.includes(spokenQuery)||!!(keyQ&&e.recs.some(r=>r.key.toLowerCase()===keyQ));
      };

      const catCounts=new Map();
      let poolCount=0,conflictEntries=0;
      const matching=[];
      for(const e of entries){
        if(!e.kept&&!queryMatches(e))continue;
        if(e.hasConflict)conflictEntries++;
        if(activeCat!=="__conflicts__"&&!e.kept&&!modeMatches(e))continue;
        if(activeCat==="__conflicts__"){
          if(modeMatches(e)){poolCount++;catCounts.set(e.cmd.category,(catCounts.get(e.cmd.category)||0)+1);}
          if(e.hasConflict||e.kept)matching.push(e);
        }else{
          poolCount++;
          catCounts.set(e.cmd.category,(catCounts.get(e.cmd.category)||0)+1);
          if(activeCat==="__all__"||e.cmd.category===activeCat)matching.push(e);
        }
      }
      if(activeCat!=="__all__"&&activeCat!=="__conflicts__"&&!catCounts.has(activeCat))activeCat="__all__";
      buildRail(poolCount,conflictTotal||conflictEntries,catCounts);

      body.replaceChildren();
      const showGroups=activeCat==="__all__"||activeCat==="__conflicts__";
      let category="";
      for(const e of matching){
        if(showGroups&&e.cmd.category!==category){
          category=e.cmd.category;
          const g=el("tr",null,"km-group"),th=el("th",category);th.colSpan=4;g.append(th);body.append(g);
        }
        body.append(...rows(e,shares));
      }
      if(!matching.length){
        const tr=el("tr"),td=el("td"),box=K.empty({text:activeCat==="__conflicts__"?"No shortcut conflicts.":"No commands match.",centred:true});
        td.colSpan=4;td.append(box);tr.append(td);body.append(tr);
      }
      if(q&&mode==="bound")hint="Showing matches across all "+allTotal+" commands. Click a shortcut to re-record it, or + to bind.";
      else if(mode==="all")hint="Click a shortcut to re-record it, or + to bind an unassigned command.";
      else if(mode==="modified")hint=modTotal?"Showing "+modTotal+" customised command"+(modTotal===1?"":"s")+". Click ↶ to reset a command.":"No customised bindings yet. Switch to Bound or All to re-record a shortcut.";
      else if(place!=="all")hint="Showing what works "+PLACES.find(p=>p.id===place).says+", including shortcuts that work everywhere.";
      else hint="Click a shortcut to re-record it, or switch to All ("+allTotal+") to bind unassigned commands.";
      showStatus();
      searchWrap.setCount(String(matching.length));
    }
    // One row per shortcut: the command's name over its id (in its first row), the binding as a library .ui-shortcut-chip
    // (click to re-record, × to remove), where it works, then the command's actions (in its first row).
    function rows({cmd,recs:shown,title,modified,flagged},shares){
      return (shown.length?shown:[null]).map((rec,n)=>{
        const tr=el("tr"),name=el("td",null,"km-name"),keyCell=el("td",null,"km-key"),whereCell=el("td",null,"km-where"),act=el("td",null,"km-actions");
        tr.append(name,keyCell,whereCell,act);
        // (data-key: K.keepFocus tells the rows of one command apart by it.)
        if(n){tr.dataset.more=cmd.id;tr.dataset.key=cmd.id+" "+n;name.append(el("span",title,"visually-hidden"));}
        else{
          tr.dataset.command=cmd.id;
          const text=el("span",null,"ui-row-text");text.append(el("span",title,"ui-row-title"),el("span",cmd.id,"ui-row-detail"));name.append(text);
          // + shows on hover and keyboard focus (always on touch); a modified command keeps its User badge and reset in view.
          const reveal=el("span",null,"ui-row-actions");reveal.dataset.reveal="";
          if(modified)act.append(K.badge("User","accent"));
          const add=K.iconButton("plus","Add a key for "+title,{size:"sm",run:()=>record(tr,cmd,null,add)});
          add.classList.add("km-add");reveal.append(add);act.append(reveal);
          if(modified){const kept=el("span",null,"ui-row-actions");kept.append(K.iconButton("undo","Reset "+title,{size:"sm",run:()=>{touched.add(cmd.id);api.resetCommand(cmd.id);status(title+" reset.");}}));act.append(kept);}
        }
        if(!rec){
          const own=where.of(cmd,"");
          keyCell.append(el("span","Not set","ui-shortcut-none"));whereCell.append(own.place?.when?el("span",own.label,"km-ctx-static"):el("span","—","km-dash"));
          return tr;
        }
        const row={key:rec.row.key,when:rec.row.when||""},here=at(rec),spoken=api.display(rec.key,true),words=rule(rec);
        tr.dataset.shortcut=identity(cmd,rec.key,row.when);
        const chip=el("span",null,"ui-chip ui-shortcut-chip"),keys=el("button",null,"ui-shortcut-edit");keys.type="button";
        keys.append(WaffleShortcut.render(rec.key,{variant:"inline"}));
        keys.setAttribute("aria-label","Change "+spoken+" for "+title+(words?", "+words:""));
        keys.title=spoken+"\nClick to record a new key.";
        keys.onclick=()=>record(tr,cmd,{key:rec.key,row},keys);
        chip.append(keys,button("×",()=>{
          // The last row goes: the keyboard moves up to the one before it.
          if(n&&n===shown.length-1)tr.previousElementSibling.querySelector(".ui-chip-remove").focus();
          touched.add(cmd.id);status(api.removeBinding(cmd.id,row)?"Removed "+spoken+" from "+title+".":GONE);},"ui-chip-remove","Remove "+spoken+" for "+title));
        if(flagged[n]){const why=api.checkKey(rec.key,rec.when,cmd.id).problems.join(" ");chip.dataset.invalid="true";keys.title=why+"\n"+keys.title;keys.setAttribute("aria-description",why);tr.dataset.state="conflict";}
        keyCell.append(chip);
        whereCell.append(placeControl(title,spoken,here,rec.source==="user"||shares(rec),place=>{
          if(place===here.place&&!here.custom)return;
          const when=where.when(cmd,here.rule,place,api.normalize(row.key));
          if(change(cmd,rec.key,when,title+": "+api.display(rec.key)+" now works "+place.says+".",()=>api.setWhen(cmd.id,row,when)))focusRow(cmd,rec.key,when);
        }));
        return tr;
      });
    }
    function focusRow(cmd,key,when){
      const tr=[...body.rows].find(r=>r.dataset.shortcut===identity(cmd,key,when));
      (tr?.querySelector("[data-key=where]")||tr?.querySelector(".ui-shortcut-edit"))?.focus();
    }
    const joined=words=>words&&", "+words.charAt(0).toLowerCase()+words.slice(1);
    // Where a shortcut works: the place as a menu button, or as text when there is nothing to choose, then the finer rule in
    // grey. The element around them has the tooltip: a button whose label shows whole never shows its own.
    function placeControl(title,spoken,at,explain,choose){
      const box=el("span",null,"km-place"),says=at.label+joined(at.words);
      box.title=at.tip;
      if(at.choices.length){
        const b=K.menuButton(at.label,()=>at.choices.map(p=>({label:p.label,radio:true,checked:!at.custom&&p===at.place,run:()=>choose(p)})));
        b.dataset.key="where";b.setAttribute("aria-label","Where "+spoken+" works for "+title+": "+says);b.setAttribute("aria-description",at.tip);box.append(b);
      }else box.append(el("span",at.label));
      // (A rule of several parts shows its first; the tooltip has them all. A screen reader has them from the button's name, or else reads them here.)
      if(explain&&at.words){
        const [first,...more]=at.words.split(", "),n=el("span",first,"km-rule");if(more.length)n.dataset.more="";
        if(at.choices.length)n.setAttribute("aria-hidden","true");else if(more.length)n.append(el("span",", "+more.join(", "),"visually-hidden"));
        box.append(n);
      }
      return box;
    }
    // Gives a command a key or a place, and says so with what is wrong with the key. The row stays in view. False when it
    // was not done.
    function change(cmd,key,when,text,run){
      touched.add(cmd.id).add(identity(cmd,key,when));
      try{
        if(run()===false){status(GONE);return false;}
        const {problems}=api.checkKey(key,when,cmd.id);
        status((problems.length?"⚠ ":"")+[text,...problems].join(" "));return true;
      }catch(e){status(e.message);return false;}
    }
    // Records a key for a shortcut (`rec`) in its row, or a new one: under the command's last shortcut, or in the row of a
    // command that has none.
    function record(tr,cmd,rec,opener){
      stopEditing();
      const title=api.nameOf(cmd,kindOf(),true);
      if(!rec&&tr.dataset.shortcut){
        let last=tr;while(last.nextElementSibling?.dataset.more)last=last.nextElementSibling;
        tr=el("tr");tr.dataset.more=cmd.id;tr.dataset.added="";
        const name=el("td",null,"km-name");name.append(el("span",title,"visually-hidden"));
        tr.append(name,el("td",null,"km-key"),el("td",null,"km-where"),el("td",null,"km-actions"));last.after(tr);
      }
      const chords=[],presses=[],box=el("span",null,"ui-shortcut-recorder"),keysOut=el("span"),help=el("small"),ask=el("span","Press keys");
      const cell=tr.querySelector(".km-key"),whereCell=tr.querySelector(".km-where"),prevState=tr.dataset.state||"";
      help.append(ask," · ",WaffleShortcut.render("Enter",{variant:"inline"})," · ",WaffleShortcut.render("Escape",{variant:"inline"}));
      help.id="km-recording-help";
      box.setAttribute("role","group");box.setAttribute("aria-label","Recording a shortcut for "+title);box.setAttribute("aria-describedby",help.id);
      box.title="Press keys, Enter to finish, Escape to cancel";
      keysOut.setAttribute("aria-live","polite");
      const chips=[...cell.childNodes],shown=[...whereCell.childNodes];
      box.append(keysOut,help);box.tabIndex=-1;cell.replaceChildren(box);tr.dataset.state="recording";
      // `here`: where the key will work. Until another place is chosen that is its start, and a shortcut keeps its condition.
      const start=rec?where.of(cmd,rec.row.when):where.fresh(cmd);
      let timer=0,here=start;
      const finish=()=>{
        // The menu of places, or a press on its button, stops the clock.
        if(chords.length&&(whereCell.matches(":active")||whereCell.querySelector("[aria-expanded=true]"))){timer=setTimeout(finish,60);return;}
        // (The keyboard stays where the user has taken it meanwhile.)
        const mine=doc.activeElement===doc.body||tr.contains(doc.activeElement);
        stopEditing();if(mine)opener.focus();
        if(!chords.length)return;
        const key=chords.join(" "),press=presses.join(" ");
        const when=rec&&here===start||!here.place?here.when:where.when(cmd,here.rule,here.place,key),words=api.describeWhen(api.contextOf(cmd.when,when));
        const done=change(cmd,key,when,title+": "+api.display(key)+joined(words)+".",
          ()=>rec?api.replaceBinding(cmd.id,rec.row,key,when,press):api.addBinding(cmd.id,key,when,press));
        if(!rec&&done&&mine)focusRow(cmd,key,when);
      };
      // The place can be chosen meanwhile. Once its menu is closed the key and the place are saved as one change, or without a
      // key yet the recorder goes on.
      const drawPlace=()=>{
        const control=placeControl(title,rec?api.display(rec.key,true):"the new shortcut",here,true,p=>{here=p===start.place&&!start.custom?start:where.of(cmd,where.when(cmd,here.rule,p,""));drawPlace();}),b=control.querySelector("button");
        whereCell.replaceChildren(control);
        if(!b)return;
        b.onmousedown=e=>e.preventDefault(); // the keyboard stays in the recorder until the menu takes it
        new MutationObserver(()=>{
          if(editing!==own||b.getAttribute("aria-expanded")==="true")return;
          clearTimeout(timer);if(chords.length)timer=setTimeout(finish);else box.focus();
        }).observe(b,{attributeFilter:["aria-expanded"]});
      };
      const onKey=e=>{
        e.preventDefault();e.stopPropagation();
        if(e.key==="Escape"&&!e.ctrlKey&&!e.metaKey&&!e.altKey){chords.length=0;finish();return;}
        if(e.key==="Enter"&&chords.length&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey){finish();return;}
        if(e.repeat)return;
        const c=api.chordFromEvent(e);if(!c)return;
        chords.push(c);presses.push(api.chordFromEvent(e,true));keysOut.replaceChildren(WaffleShortcut.render(chords.join(" "),{variant:"inline"}));ask.remove();
        clearTimeout(timer);
        // A chord with Ctrl/Cmd/Alt usually stands alone; plain keys wait for more of a sequence.
        timer=setTimeout(finish,chords.length>=4?0:/^(Mod|Ctrl|Alt|Meta)\+/.test(c)&&chords.length===1?900:1300);
      };
      box.onkeydown=onKey;
      const own=editing={stop(){
        clearTimeout(timer);delete cell.dataset.editing;cell.replaceChildren(...chips);whereCell.replaceChildren(...shown);
        if(prevState)tr.dataset.state=prevState;else delete tr.dataset.state;
        // (Under a press a new row goes after it: what was clicked stays there.)
        if("added" in tr.dataset){if(wrap.matches(":active"))doc.addEventListener("mouseup",()=>setTimeout(()=>tr.remove()),{once:true,capture:true});else tr.remove();}
      }};
      cell.dataset.editing="";drawPlace();
      // The keyboard going elsewhere in Waffle, but for the menu of places, cancels it. The row takes its keys back in place:
      // what was clicked stays there.
      box.onblur=e=>{if(doc.activeElement!==box&&box.isConnected&&!e.relatedTarget?.closest?.("[role=menu]"))stopEditing();};
      box.focus();
    }
    function stopEditing(){if(editing){const {stop}=editing;editing=null;stop();}}
    async function importKeys(){
      try{
        const file=ctx.pickFile?await ctx.pickFile([".waffle-keys",".json"]):await pick();
        if(!file)return;
        const problems=await api.importAsked(typeof file==="string"?file:await file.text());
        if(problems)status(problems.length?"Key bindings imported. "+problems.join(" "):"Key bindings imported.");
      }catch(e){status("Import failed: "+e.message);}
    }
    function pick(){
      return new Promise(resolve=>{const f=el("input");f.type="file";f.accept=".waffle-keys,.json";f.hidden=true;d.append(f);
        f.addEventListener("change",()=>{resolve(f.files[0]||null);f.remove();},{once:true});f.addEventListener("cancel",()=>{resolve(null);f.remove();},{once:true});f.click();});
    }
    async function exportKeys(){
      const text=api.exportJSON(),name="keybindings.waffle-keys";status("");
      try{
        if(ctx.exportFile){if(await ctx.exportFile(name,text)===false)return;}
        else{const a=el("a");a.href=URL.createObjectURL(new Blob([text],{type:"application/json"}));a.download=name;d.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),1000);}
        status("Exported "+name+".");
      }catch(e){status("Export failed: "+e.message);}
    }
    // (Not under a shortcut being recorded, an open menu of places or a press: after them.)
    const refresh=()=>grid.querySelector("[aria-expanded=true]")?later():K.redraw(pane,draw,()=>["keys"]);
    const later=()=>{clearTimeout(pending);pending=setTimeout(refresh,60);};
    search.oninput=()=>{stopEditing();touched.clear();later();};scope.onchange=show;
    // A change of the keys shows at once. A run of commands that register while the app loads draws once.
    let revision=api.revision;
    off=api.onChange(()=>{const same=api.revision===revision;revision=api.revision;if(same)later();else refresh();});
    if(ctx.kind==="pcb"||ctx.kind==="schematic")scope.value=ctx.kind;
    if(ctx.query)search.value=ctx.query;
    refresh();
    return d;
  }
  return Object.freeze({open,places});
})();
