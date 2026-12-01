"use strict";
// Keyboard shortcuts editor (Preferences › Keyboard Shortcuts), loaded on first use by
// WaffleKeymap.open() in keymap.js. open(api, internals, ctx): api is WaffleKeymap; internals are
// the key map's preset name and title, user-binding count, effective(id) and the open-dialog slot.
// A searchable, category-filtered table of every command. Defaults to Bound shortcuts so the
// dialog opens populated; searching automatically widens across all commands. Click a key chip
// to record a chord or sequence (Enter or a pause finishes, Esc cancels).
globalThis.WaffleKeymapEditor = (() => {
  const WHEN_WORDS={pcb:"on boards","!pcb":"not on boards",schematic:"on schematics","!schematic":"not on schematics",
    routing:"while routing","!routing":"not routing",placing:"while placing","!placing":"not placing",interactive:"while a tool is active","!interactive":"no tool active",
    moving:"while moving","!moving":"not moving",selection:"something selected","!selection":"nothing selected",canvas:"canvas focused","!canvas":"outside the canvas",
    rotatable:"selection can rotate","!rotatable":"nothing to rotate",tuning:"while length tuning","!tuning":"not tuning",canProperties:"tool has properties",
    suggestion:"route ghost shown",suggestTab:"route ghost shown, Tab accepts",busRouting:"while routing a bus",cursorAt:"keyboard cursor shown","!cursorAt":"no keyboard cursor",dragging:"while dragging","!dragging":"not dragging",true:"always",false:"never"};
  const TOOL_WORDS={select:"Select",route:"Route",via:"Via",place:"Place",pan:"Pan",label:"Label",measure:"Measure","move-object":"Move"};
  // Lists that run their own keymap commands (registerCommand `focus`).
  const FOCUS_WORDS={library:"in the Library list",views:"in the Saved views list",slides:"in the Slides strip"};
  const RAIL_MIN=148,RAIL_MAX=300,RAIL_DEFAULT=184,RAIL_KEY="waffle-km-rail-w";
  function describeTerm(t){
    t=t.trim();if(WHEN_WORDS[t])return WHEN_WORDS[t];
    let m=/^tool\s*(==|!=)\s*['"]?([\w-]+)['"]?$/.exec(t);
    if(m)return (m[1]==="=="?"with the ":"not with the ")+(TOOL_WORDS[m[2]]||m[2])+" tool";
    m=/^focus\s*==\s*['"]?([\w-]+)['"]?$/.exec(t);
    if(m)return FOCUS_WORDS[m[1]]||"in the "+m[1]+" list";
    m=/^selection\.count\s*(>=|<=|==|>|<)\s*(\d+)$/.exec(t);
    if(m)return ({">":"more than ","<":"fewer than ",">=":"at least ","<=":"at most ","==":"exactly "})[m[1]]+m[2]+" selected";
    return t;
  }
  // "pcb && !placing" → "On boards, not placing". Grouped expressions are returned as written.
  function describeWhen(src){
    src=String(src??"").trim();if(!src)return "";
    if(src.includes("(")||src.includes(")"))return src;
    const alts=src.split("||").map(a=>{const terms=a.split("&&").map(s=>s.trim()).filter(Boolean);
      const ctx=terms.filter(x=>/^!?(pcb|schematic)$/.test(x)),rest=terms.filter(x=>!/^!?(pcb|schematic)$/.test(x));
      return [...ctx,...rest].map(describeTerm).join(", ");});
    const text=alts.join(" or ");return text.charAt(0).toUpperCase()+text.slice(1);
  }
  function loadRailWidth(){
    try{const v=Number(globalThis.localStorage?.getItem(RAIL_KEY));return Number.isFinite(v)&&v>=RAIL_MIN&&v<=RAIL_MAX?v:RAIL_DEFAULT;}catch{return RAIL_DEFAULT;}
  }
  function saveRailWidth(w){
    try{globalThis.localStorage?.setItem(RAIL_KEY,String(Math.round(w)));}catch{}
  }

  function open(api,I,ctx={}){
    const doc=globalThis.document,el=(tag,text,cls)=>WaffleNavCommon.elementIn(doc, tag, text, cls);
    const button=(text,fn,cls,label)=>{const n=el("button",text,cls);n.type="button";n.onclick=fn;if(label){n.title=label;n.setAttribute("aria-label",label);}return n;};
    const d=el("dialog",null,"work-dialog keymap-dialog");d.setAttribute("aria-label","Keyboard shortcuts editor");I.setOpen(d);
    const presetPick=el("select",null,"ui-field");presetPick.setAttribute("aria-label","Key map preset");
    for(const p of api.presets())presetPick.add(new Option(p.title,p.id));presetPick.value=I.presetName();
    presetPick.onchange=()=>{api.setPreset(presetPick.value);status("Preset: "+I.presetTitle(presetPick.value)+". Your own bindings still apply on top.");};
    const head=el("header",null,"km-head"),title=el("h2","Keyboard shortcuts");
    const importBtn=button("Import…",importKeys,"ui-button");importBtn.dataset.size="sm";
    const exportBtn=button("Export…",exportKeys,"ui-button");exportBtn.dataset.size="sm";
    const resetAllBtn=button("Reset all",async()=>{
      if(!I.userCount())return;
      if(globalThis.WaffleShell?.confirm&&!await globalThis.WaffleShell.confirm("Remove all of your key bindings and return to the preset?",{title:"Reset key bindings",confirmLabel:"Reset all",danger:true}))return;
      api.resetAll();status("All bindings reset to the preset.");
    },"ui-button");resetAllBtn.dataset.size="sm";
    head.append(title,presetPick,importBtn,exportBtn,resetAllBtn);

    const search=el("input",null,"ui-field");search.type="search";search.placeholder="Search by command, key, or context…";search.setAttribute("aria-label","Search shortcuts");
    const searchWrap=WaffleUI.searchField(search,{cls:"km-find",type:true});

    let mode="bound",activeCat="__all__";
    const seg=el("div",null,"ui-segmented km-mode");seg.setAttribute("role","group");seg.setAttribute("aria-label","Filter bindings");
    const modeBtns={};
    for(const [id,label] of [["bound","Bound"],["all","All"],["modified","Modified"]]){
      const b=button(label,()=>{if(mode===id)return;mode=id;syncModes();render();},"ui-segment");
      b.dataset.mode=id;b.setAttribute("aria-pressed",String(id===mode));
      seg.append(b);modeBtns[id]=b;
    }
    const syncModes=()=>{for(const [id,b] of Object.entries(modeBtns))b.setAttribute("aria-pressed",String(id===mode));};

    const scope=el("select",null,"ui-field");scope.setAttribute("aria-label","Context");
    scope.add(new Option("All editors","all"));scope.add(new Option("Schematic","schematic"));scope.add(new Option("PCB layout","pcb"));
    const tools=el("div",null,"km-tools");tools.append(searchWrap,seg,scope);

    const rail=el("div",null,"ui-list km-rail");rail.setAttribute("role","listbox");rail.setAttribute("aria-label","Command categories");
    rail.addEventListener("keydown",e=>{
      const opts=[...rail.querySelectorAll(".km-cat")];
      const i=opts.indexOf(doc.activeElement);
      if(i<0)return;
      let next=-1;
      if(e.key==="ArrowDown")next=(i+1)%opts.length;
      else if(e.key==="ArrowUp")next=(i-1+opts.length)%opts.length;
      else if(e.key==="Home")next=0;
      else if(e.key==="End")next=opts.length-1;
      if(next<0)return;
      e.preventDefault();
      const id=opts[next].dataset.cat;
      if(id&&id!==activeCat){activeCat=id;render();}
      rail.querySelector('.km-cat[aria-selected="true"]')?.focus();
    });
    const splitter=el("div",null,"ui-splitter km-splitter");
    splitter.setAttribute("role","separator");splitter.setAttribute("aria-orientation","vertical");
    splitter.setAttribute("aria-label","Resize category list");splitter.tabIndex=0;

    const grid=el("table",null,"ui-table km-table"),thead=el("thead"),body=el("tbody");
    const hr=el("tr");
    for(const h of ["Command","Shortcut","Context","Actions"]){
      const th=el("th");th.scope="col";th.append(el("span",h,h==="Actions"?"visually-hidden":""));hr.append(th);
    }
    thead.append(hr);grid.append(thead,body);
    const wrap=el("div",null,"km-scroll");wrap.append(grid);
    const pane=el("div",null,"km-body");pane.append(rail,splitter,wrap);

    let railW=loadRailWidth();
    const setRailW=(w,persist)=>{
      railW=Math.max(RAIL_MIN,Math.min(RAIL_MAX,Math.round(w)));
      pane.style.setProperty("--km-rail-w",railW+"px");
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

    const note=el("p",null,"km-status");note.setAttribute("role","status");
    const hint=el("span","Click any shortcut chip to re-record, or switch to All to bind unassigned commands.","km-hint");
    const footMeta=el("div",null,"km-foot-meta");footMeta.append(note,hint);
    const done=button("Done",()=>d.close(),"km-done ui-button");done.dataset.variant="primary";
    const foot=el("footer",null,"ui-dialog-actions km-foot");foot.append(footMeta,done);

    d.append(head,tools,pane,foot);
    WaffleShell.adoptDialog(d,{title,body:[tools,pane],actions:foot,defaultAction:false,initialFocus:search});
    function status(t){note.textContent=t||"";}
    let recording=null;
    function issues(){
      const map=new Map();
      for(const c of api.conflicts())for(const side of [c.a,c.b]){const k=side.command+"\u0000"+side.key+"\u0000"+side.when;if(!map.has(k))map.set(k,[]);map.get(k).push(c);}
      return map;
    }
    function buildRail(allCount,conflictTotal,catCounts){
      rail.replaceChildren();
      const addItem=(id,label,n,opts={})=>{
        const selected=activeCat===id;
        const b=button(null,()=>{if(activeCat===id)return;activeCat=id;render();rail.querySelector('.km-cat[aria-selected="true"]')?.focus({preventScroll:true});},"ui-row km-cat");
        b.dataset.cat=id;
        b.setAttribute("role","option");
        b.setAttribute("aria-selected",String(selected));
        b.tabIndex=selected?0:-1;
        const text=el("span",null,"ui-row-text");
        text.append(el("span",label,"ui-row-title"));
        const meta=el("span",null,"ui-row-meta");
        const cnt=el("span",String(n),"ui-count");
        if(opts.danger&&n>0){cnt.dataset.tone="danger";cnt.dataset.strong="";}
        meta.append(cnt);
        b.append(text,meta);
        rail.append(b);
      };
      addItem("__all__","All categories",allCount);
      addItem("__conflicts__","Conflicts",conflictTotal,{danger:true});
      if(catCounts.size){
        const sep=el("hr",null,"km-rail-sep");sep.setAttribute("role","none");
        rail.append(sep);
        for(const [cat,n] of catCounts)addItem(cat,cat,n);
      }
    }
    function render(){
      const q=search.value.trim().toLowerCase(),kind=scope.value,problems=issues(),t=api.table();
      const spokenQuery=q.replace(/\bctrl\b/g,"control").replace(/\bcmd\b/g,"command");
      const conflictTotal=new Set([...problems.values()].flat()).size;
      let keyQ="";
      if(q)try{keyQ=api.normalize(q).toLowerCase();}catch{}

      // First pass: evaluate scope & counts so segment badges and category rail are always accurate.
      const entries=[];
      let boundTotal=0,allTotal=0,modTotal=0;
      for(const cmd of api.commands()){
        const all=t.byCommand.get(cmd.id)||[],src=I.effective(cmd.id).source;
        const recs=kind==="all"?all:all.filter(r=>api.kinds(r)[kind]);
        if(kind!=="all"&&!recs.length&&(all.length||cmd.when&&!cmd.when.includes(kind)))continue;
        const flagged=recs.map(r=>problems.get(cmd.id+"\u0000"+r.key+"\u0000"+r.when)||null);
        const hasConflict=flagged.some(Boolean);
        const titleText=cmd.titles?.[kind]||cmd.title;
        allTotal++;
        if(recs.length)boundTotal++;
        if(src==="user")modTotal++;
        entries.push({cmd,recs,src,flagged,hasConflict,title:titleText});
      }
      modeBtns.bound.textContent="Bound ("+boundTotal+")";
      modeBtns.all.textContent="All ("+allTotal+")";
      modeBtns.modified.textContent="Modified ("+modTotal+")";
      resetAllBtn.disabled=!I.userCount();

      // Mode filter (searching in Bound mode automatically widens to All so unbound commands are discoverable).
      const effectiveMode=q&&mode==="bound"?"all":mode;
      const modeMatches=e=>effectiveMode==="all"?true:effectiveMode==="bound"?e.recs.length>0:e.src==="user";
      const queryMatches=e=>{
        if(!q)return true;
        const hay=[e.title,e.cmd.title,e.cmd.id,e.cmd.category,e.cmd.when,api.describeWhen(e.cmd.when),
          ...e.recs.flatMap(r=>[r.key,api.display(r.key),api.display(r.key,true),r.when,api.describeWhen(r.when)])].filter(Boolean).join("  ").toLowerCase();
        return hay.includes(q)||hay.includes(spokenQuery)||!!(keyQ&&e.recs.some(r=>r.key.toLowerCase()===keyQ));
      };

      const catCounts=new Map();
      let poolCount=0,conflictEntries=0;
      const matching=[];
      for(const e of entries){
        if(!queryMatches(e))continue;
        if(e.hasConflict)conflictEntries++;
        if(activeCat!=="__conflicts__"&&!modeMatches(e))continue;
        if(activeCat==="__conflicts__"){
          if(modeMatches(e)){poolCount++;catCounts.set(e.cmd.category,(catCounts.get(e.cmd.category)||0)+1);}
          if(e.hasConflict)matching.push(e);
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
        body.append(row(e.cmd,e.recs,e.title,e.src,e.flagged));
      }
      if(!matching.length){
        const tr=el("tr"),td=el("td"),box=el("div",activeCat==="__conflicts__"?"No shortcut conflicts.":"No commands match.","ui-empty km-empty");
        box.dataset.centred="";
        td.colSpan=4;td.append(box);tr.append(td);body.append(tr);
      }
      if(q&&mode==="bound")hint.textContent="Showing matches across all "+allTotal+" commands. Click a shortcut chip to re-record, or + to bind.";
      else if(mode==="all")hint.textContent="Click any shortcut chip to re-record, or + to bind an unassigned command.";
      else if(mode==="modified")hint.textContent=modTotal?"Showing "+modTotal+" customized command"+(modTotal===1?"":"s")+". Click ↶ to reset a command.":"No customized bindings yet. Switch to Bound or All to re-record a shortcut.";
      else hint.textContent="Click any shortcut chip to re-record, or switch to All ("+allTotal+") to bind unassigned commands.";
      searchWrap.setCount?.(String(matching.length));
    }
    // One row per command: each binding is a library .ui-shortcut-chip (click to re-record, × to remove);
    // the Context column uses quiet Always for global scope, a .ui-chip for scoped contexts, or muted static text when unbound.
    function row(cmd,recs,title,src,flagged){
      const tr=el("tr");tr.dataset.command=cmd.id;
      const name=el("td",null,"km-name"),nameWrap=el("span",null,"km-name-wrap");
      nameWrap.append(el("span",title),el("small",cmd.id));
      name.append(nameWrap);
      const keyCell=el("td",null,"km-key"),chips=el("div",null,"km-chips");
      recs.forEach((rec,n)=>{
        const expr=[cmd.when,rec.when].filter(Boolean).join(" && "),words=api.describeWhen(expr);
        const chip=el("span",null,"ui-chip ui-shortcut-chip"),keys=el("button",null,"ui-shortcut-edit");keys.type="button";
        keys.dataset.binding=String(rec.index);
        const spoken=api.display(rec.key,true);
        keys.append(WaffleShortcut.render(rec.key, {variant:"inline"}));
        keys.setAttribute("aria-label","Change "+spoken+" for "+title+(words?", "+words:""));
        keys.title=(words||"Always")+(expr?" ("+expr+")":"")+"\nClick to record a new key.";
        keys.onclick=()=>record(tr,keyCell,cmd,rec.index,rec);
        chip.append(keys,button("×",()=>{api.removeBinding(cmd.id,rec.index);status("Removed "+spoken+" from "+title+".");},"ui-chip-remove","Remove "+spoken+" for "+title));
        if(flagged[n]){const why=flagged[n].map(c=>c.message).join("\n");chip.dataset.invalid="true";keys.title=why+"\n"+keys.title;keys.setAttribute("aria-description",why);tr.dataset.state="conflict";}
        chips.append(chip);
      });
      if(!recs.length)chips.append(el("span","Not set","ui-shortcut-none"));
      keyCell.append(chips);
      const whenCell=el("td",null,"km-when"),contexts=new Map(),whenWrap=el("div",null,"km-contexts");
      for(const rec of recs)if(!contexts.has(rec.when))contexts.set(rec.when,rec);
      if(!recs.length){
        const base=api.describeWhen(cmd.when);
        whenWrap.append(base?el("span",base,"km-ctx-static"):el("span","—","km-dash"));
      }
      for(const [w,rec] of contexts){
        const expr=[cmd.when,w].filter(Boolean).join(" && "),words=api.describeWhen(expr);
        const label=words||"Always";
        const cls=words?"ui-chip km-ctx":"ui-button km-ctx km-ctx-global";
        const b=button(null,()=>editWhen(whenCell,cmd,rec),cls,"Edit the context of "+api.display(rec.key,true)+": "+(expr||"always"));
        if(words)b.append(el("span",label,"ui-chip-label"));
        else{b.textContent=label;b.dataset.variant="quiet";b.dataset.size="sm";}
        whenWrap.append(b);
      }
      whenCell.append(whenWrap);
      const act=el("td",null,"km-actions");
      if(src==="user"){const b=el("span","User","ui-badge km-user-badge");b.dataset.tone="accent";act.append(b);}
      const K=globalThis.WaffleUIKit,add=K.iconButton("plus","Add a key for "+title,{size:"sm",run:()=>record(tr,keyCell,cmd,-1,null)});
      add.classList.add("km-add");act.append(add);
      if(src==="user")act.append(K.iconButton("undo","Reset "+title,{size:"sm",run:()=>{api.resetCommand(cmd.id);status(title+" reset.");}}));
      tr.append(name,keyCell,whenCell,act);return tr;
    }
    function record(tr,cell,cmd,index,rec){
      stopRecording();
      const chords=[],box=el("span",null,"ui-shortcut-recorder"),keysOut=el("span"),help=el("small");
      const title=cmd.titles?.[scope.value]||cmd.title,prevState=tr.dataset.state||"";
      help.append("Press keys · ",WaffleShortcut.render("Enter",{variant:"inline"})," · ",WaffleShortcut.render("Escape",{variant:"inline"}));
      help.id="km-recording-help";
      box.setAttribute("role","group");box.setAttribute("aria-label","Recording a shortcut for "+title);box.setAttribute("aria-describedby",help.id);
      box.title="Press keys, Enter to finish, Escape to cancel";
      keysOut.setAttribute("aria-live","polite");
      box.append(keysOut,help);box.tabIndex=-1;cell.replaceChildren(box);tr.dataset.state="recording";box.focus();
      let timer=0;
      const finish=()=>{
        stopRecording();
        try{
          if(!chords.length){render();return;}
          const text=chords.join(" ");
          if(index>=0)api.replaceBinding(cmd.id,index,text,rec?.when);else api.addBinding(cmd.id,text,rec?.when??"");
          const mine=api.conflicts().filter(c=>c.a.command===cmd.id&&c.a.key===api.normalize(text)||c.b.command===cmd.id&&c.b.key===api.normalize(text));
          status((mine.length?"⚠ ":"")+title+": "+api.display(text,true)+(mine.length?". "+mine.map(c=>c.message).join(" "):"."));
        }catch(e){status(e.message);render();}
        finally{
          const current=[...body.querySelectorAll("tr[data-command]")].find(row=>row.dataset.command===cmd.id);
          const opener=current?.querySelector(index>=0?'[data-binding="'+index+'"]':".km-add");
          (opener||current?.querySelector(".km-add")||search).focus();
        }
      };
      const onKey=e=>{
        e.preventDefault();e.stopPropagation();
        if(e.key==="Escape"&&!e.ctrlKey&&!e.metaKey&&!e.altKey){chords.length=0;finish();return;}
        if(e.key==="Enter"&&chords.length&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey){finish();return;}
        if(e.repeat)return;
        const c=api.chordFromEvent(e);if(!c)return;
        chords.push(c);keysOut.replaceChildren(WaffleShortcut.render(chords.join(" ")));
        clearTimeout(timer);
        // A chord with Ctrl/Cmd/Alt usually stands alone; plain keys wait for more of a sequence.
        timer=setTimeout(finish,chords.length>=4?0:/^(Mod|Ctrl|Alt|Meta)\+/.test(c)&&chords.length===1?900:1300);
      };
      d.addEventListener("keydown",onKey,true);
      recording={stop(){clearTimeout(timer);d.removeEventListener("keydown",onKey,true);if(prevState)tr.dataset.state=prevState;else delete tr.dataset.state;}};
    }
    function stopRecording(){if(recording){recording.stop();recording=null;}}
    function editWhen(cell,cmd,rec){
      const input=el("input",null,"ui-field");input.value=rec.when;input.placeholder="e.g. pcb && !placing";input.setAttribute("aria-label","Context for "+cmd.title);
      cell.replaceChildren(input);input.focus();
      input.onkeydown=e=>{
        if(e.key==="Enter"){e.preventDefault();e.stopPropagation();try{api.setWhen(cmd.id,rec.index,input.value);status("Context updated.");}catch(err){status(err.message);input.focus();}}
        else if(e.key==="Escape"){e.preventDefault();e.stopPropagation();render();}
      };
      input.onblur=()=>{if(input.isConnected)render();};
    }
    async function importKeys(){
      try{
        const file=ctx.pickFile?await ctx.pickFile([".waffle-keys",".json"]):await pick();
        if(!file)return;
        const problems=api.importJSON(typeof file==="string"?file:await file.text());
        presetPick.value=I.presetName();status(problems.length?"Imported with "+problems.length+" skipped: "+problems.join("; "):"Key bindings imported.");
      }catch(e){status("Import failed: "+e.message);}
    }
    function pick(){
      return new Promise(resolve=>{const f=el("input");f.type="file";f.accept=".waffle-keys,.json";f.hidden=true;d.append(f);
        f.addEventListener("change",()=>{resolve(f.files[0]||null);f.remove();},{once:true});f.addEventListener("cancel",()=>{resolve(null);f.remove();},{once:true});f.click();});
    }
    async function exportKeys(){
      const text=api.exportJSON(),name="keybindings.waffle-keys";
      try{
        if(ctx.exportFile)await ctx.exportFile(name,text);
        else{const a=el("a");a.href=URL.createObjectURL(new Blob([text],{type:"application/json"}));a.download=name;d.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),1000);}
        status("Exported "+name+".");
      }catch(e){status("Export failed: "+e.message);}
    }
    let pending=0;const later=()=>{clearTimeout(pending);pending=setTimeout(render,60);};
    search.oninput=later;scope.onchange=render;
    const off=api.onChange(()=>{if(!recording)render();});
    if(ctx.kind==="pcb"||ctx.kind==="schematic")scope.value=ctx.kind;
    if(ctx.query)search.value=ctx.query;
    d.addEventListener("close",()=>{stopRecording();off();clearTimeout(pending);I.setOpen(null);d.remove();ctx.onClose?.();});
    render();doc.body.append(d);d.showModal?.();
    return d;
  }
  return Object.freeze({open,describeWhen});
})();
