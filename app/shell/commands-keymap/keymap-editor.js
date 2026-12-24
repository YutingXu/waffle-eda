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

  function open(api,I,ctx={}){
    const doc=globalThis.document,K=globalThis.WaffleUIKit,el=(tag,text,cls)=>WaffleNavCommon.elementIn(doc, tag, text, cls);
    const button=(text,fn,cls,label)=>{const n=el("button",text,cls);n.type="button";n.onclick=fn;if(label){n.title=label;n.setAttribute("aria-label",label);}return n;};
    const presetPick=K.select(api.presets().map(p=>[p.id,p.title]),{value:I.presetName(),label:"Key map preset"});
    presetPick.onchange=()=>{api.setPreset(presetPick.value);status("Preset: "+I.presetTitle(presetPick.value)+". Your own bindings still apply on top.");};
    const restore={label:"Restore defaults…",role:"utility",run:async()=>{
      if(!I.userCount())return false;
      if(globalThis.WaffleShell?.confirm&&!await globalThis.WaffleShell.confirm("Remove all of your key bindings and return to the preset?",{title:"Restore defaults for keyboard shortcuts?",scope:"app",confirmLabel:"Restore defaults",danger:true}))return false;
      api.resetAll();status("All bindings reset to the preset.");return false;
    }};

    const searchWrap=K.search({placeholder:"Search by command, key or context",label:"Search shortcuts"}),search=searchWrap.input;

    let mode="bound",activeCat="__all__";
    const seg=K.segmented([["bound","Bound"],["all","All"],["modified","Modified"]],{value:mode,label:"Filter bindings",onChange:id=>{if(mode===id)return;mode=id;render();}});
    const modeBtns=Object.fromEntries([...seg.children].map(b=>[b.value,b]));

    const scope=K.select([["all","All editors"],["schematic","Schematic"],["pcb","PCB layout"]],{value:"all",label:"Context"});

    // The categories are a radio group: one tab stop, and the arrows, Home and End choose a category (the library's keys).
    const rail=K.list([],{label:"Command categories",role:"radiogroup"});rail.classList.add("km-rail");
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
    // `editing`: a shortcut being recorded or a context being typed. `pressed`: the pointer is down, and its click is to come.
    // The table is not drawn again under either: a change of the key map meanwhile makes it stale, and it is drawn after that.
    let editing=null,pressed=false,stale=false,pending=0,off=()=>{};
    const live=new AbortController();
    // Enter in the search or a select changes nothing, as before the builder: Close is not the Enter default.
    const d=WaffleShell.dialog({scope:"app", title:"Keyboard shortcuts",label:"Keyboard shortcuts editor",className:"keymap-dialog",size:"large",height:720,
      // The preset select stays at the head's end: at 880 px the band cannot hold it beside the search whole.
      headActions:[presetPick],toolbar:[searchWrap,seg,scope],body:[pane],status:line,initialFocus:search,
      actions:[{label:"Import…",role:"utility",run:()=>importKeys().then(()=>false)},{label:"Export…",role:"utility",run:()=>exportKeys().then(()=>false)},restore,
        {label:"Close",role:"primary",default:false}],
      onClose:()=>{stopEditing();off();live.abort();clearTimeout(pending);I.setOpen(null);ctx.onClose?.();}});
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
          run:()=>{if(activeCat===id)return;activeCat=id;render();}});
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
    const render=()=>K.keepFocus(pane,draw);
    function draw(){
      stopEditing();clearTimeout(pending);stale=false;
      const q=search.value.trim().toLowerCase(),kind=scope.value,problems=issues(),t=api.table();
      const spokenQuery=q.replace(/\bctrl\b/g,"control").replace(/\bcmd\b/g,"command");
      const conflictTotal=new Set([...problems.values()].flat()).size;
      let keyQ="";
      if(q)try{keyQ=api.normalize(q).toLowerCase();}catch{}

      // First pass: evaluate scope & counts so segment badges and category rail are always accurate.
      const entries=[];
      let boundTotal=0,allTotal=0,modTotal=0;
      for(const cmd of api.commands()){
        const all=t.byCommand.get(cmd.id)||[],modified=api.isModified(cmd.id);
        const recs=kind==="all"?all:all.filter(r=>api.kinds(r)[kind]);
        if(kind!=="all"&&!recs.length&&(all.length||cmd.when&&!cmd.when.includes(kind)))continue;
        const flagged=recs.map(r=>problems.get(cmd.id+"\u0000"+r.key+"\u0000"+r.when)||null);
        const hasConflict=flagged.some(Boolean);
        const titleText=cmd.titles?.[kind]||cmd.title;
        allTotal++;
        if(recs.length)boundTotal++;
        if(modified)modTotal++;
        entries.push({cmd,recs,modified,flagged,hasConflict,title:titleText});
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
        body.append(row(e.cmd,e.recs,e.title,e.modified,e.flagged));
      }
      if(!matching.length){
        const tr=el("tr"),td=el("td"),box=K.empty({text:activeCat==="__conflicts__"?"No shortcut conflicts.":"No commands match.",centred:true});
        td.colSpan=4;td.append(box);tr.append(td);body.append(tr);
      }
      if(q&&mode==="bound")hint="Showing matches across all "+allTotal+" commands. Click a shortcut to re-record it, or + to bind.";
      else if(mode==="all")hint="Click a shortcut to re-record it, or + to bind an unassigned command.";
      else if(mode==="modified")hint=modTotal?"Showing "+modTotal+" customised command"+(modTotal===1?"":"s")+". Click ↶ to reset a command.":"No customised bindings yet. Switch to Bound or All to re-record a shortcut.";
      else hint="Click a shortcut to re-record it, or switch to All ("+allTotal+") to bind unassigned commands.";
      showStatus();
      searchWrap.setCount(String(matching.length));
    }
    // One row per command: its name over its id, each binding a library .ui-shortcut-chip (click to re-record, × to
    // remove), each context one quiet button that edits it (muted static text when unbound), then its actions.
    function row(cmd,shown,title,modified,flagged){
      const recs=shown.map(({key,when,row})=>({key,when,row:{key:row.key,when:row.when||""}})); // `row`: what the controls change. It follows an edit made here
      const tr=el("tr");tr.dataset.command=cmd.id;
      const name=el("td",null,"km-name"),nameText=el("span",null,"ui-row-text");
      nameText.append(el("span",title,"ui-row-title"),el("span",cmd.id,"ui-row-detail"));
      name.append(nameText);
      const keyCell=el("td",null,"km-key"),chips=el("div",null,"km-chips");
      // A long set of bindings may run past the visible column. Each chip can reveal the whole set.
      const bindings=recs.map(rec=>api.display(rec.key,true)),summary=bindings.length>1?bindings.join(" · ")+"\n":"";
      recs.forEach((rec,n)=>{
        const expr=api.contextOf(cmd.when,rec.when),words=api.describeWhen(expr);
        const chip=el("span",null,"ui-chip ui-shortcut-chip"),keys=el("button",null,"ui-shortcut-edit");keys.type="button";
        const spoken=bindings[n];
        keys.append(WaffleShortcut.render(rec.key, {variant:"inline"}));
        keys.setAttribute("aria-label","Change "+spoken+" for "+title+(words?", "+words:""));
        keys.title=summary+(words||"Always")+(expr?" ("+expr+")":"")+"\nClick to record a new key.";
        keys.onclick=()=>record(tr,keyCell,cmd,rec,keys);
        chip.append(keys,button("×",()=>status(api.removeBinding(cmd.id,rec.row)?"Removed "+spoken+" from "+title+".":GONE),"ui-chip-remove","Remove "+spoken+" for "+title));
        if(flagged[n]){const why=api.checkKey(rec.key,rec.when,cmd.id).problems.join(" ");chip.dataset.invalid="true";keys.title=why+"\n"+keys.title;keys.setAttribute("aria-description",why);tr.dataset.state="conflict";}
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
        const expr=api.contextOf(cmd.when,w),words=api.describeWhen(expr);
        const label="Edit the context of "+api.display(rec.key,true)+": "+(expr||"always");
        const b=K.button(words||"Always",{variant:"quiet",size:"sm",title:words?words+"\n"+label:label,run:()=>editWhen(whenCell,cmd,rec,b)});
        b.setAttribute("aria-label",label);b.classList.add("km-ctx");whenWrap.append(b);
      }
      whenCell.append(whenWrap);
      // + shows on hover and keyboard focus (always on touch); a modified command keeps its User badge and reset in view.
      const act=el("td",null,"km-actions"),reveal=el("span",null,"ui-row-actions");reveal.dataset.reveal="";
      if(modified)act.append(K.badge("User","accent"));
      const add=K.iconButton("plus","Add a key for "+title,{size:"sm",run:()=>record(tr,keyCell,cmd,null,add)});
      add.classList.add("km-add");reveal.append(add);act.append(reveal);
      if(modified){const kept=el("span",null,"ui-row-actions");kept.append(K.iconButton("undo","Reset "+title,{size:"sm",run:()=>{api.resetCommand(cmd.id);status(title+" reset.");}}));act.append(kept);}
      tr.append(name,keyCell,whenCell,act);return tr;
    }
    function record(tr,cell,cmd,rec,opener){
      stopEditing();
      const chords=[],presses=[],box=el("span",null,"ui-shortcut-recorder"),keysOut=el("span"),help=el("small");
      const title=cmd.titles?.[scope.value]||cmd.title,prevState=tr.dataset.state||"";
      help.append("Press keys · ",WaffleShortcut.render("Enter",{variant:"inline"})," · ",WaffleShortcut.render("Escape",{variant:"inline"}));
      help.id="km-recording-help";
      box.setAttribute("role","group");box.setAttribute("aria-label","Recording a shortcut for "+title);box.setAttribute("aria-describedby",help.id);
      box.title="Press keys, Enter to finish, Escape to cancel";
      keysOut.setAttribute("aria-live","polite");
      const chips=[...cell.childNodes];
      box.append(keysOut,help);box.tabIndex=-1;cell.replaceChildren(box);tr.dataset.state="recording";
      let timer=0;
      const finish=()=>{
        stopEditing();opener.focus();
        try{
          if(!chords.length)return;
          const text=chords.join(" "),press=presses.join(" ");
          if(!rec)api.addBinding(cmd.id,text,"",press);else if(!api.replaceBinding(cmd.id,rec.row,text,rec.row.when,press)){status(GONE);return;}
          const {problems}=api.checkKey(text,rec?.row.when,cmd.id);
          status((problems.length?"⚠ ":"")+[title+": "+api.display(text,true)+".",...problems].join(" "));
        }catch(e){status(e.message);}
      };
      const onKey=e=>{
        e.preventDefault();e.stopPropagation();
        if(e.key==="Escape"&&!e.ctrlKey&&!e.metaKey&&!e.altKey){chords.length=0;finish();return;}
        if(e.key==="Enter"&&chords.length&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey){finish();return;}
        if(e.repeat)return;
        const c=api.chordFromEvent(e);if(!c)return;
        chords.push(c);presses.push(api.chordFromEvent(e,true));keysOut.replaceChildren(WaffleShortcut.render(chords.join(" ")));
        clearTimeout(timer);
        // A chord with Ctrl/Cmd/Alt usually stands alone; plain keys wait for more of a sequence.
        timer=setTimeout(finish,chords.length>=4?0:/^(Mod|Ctrl|Alt|Meta)\+/.test(c)&&chords.length===1?900:1300);
      };
      box.onkeydown=onKey;
      editing={stop(){clearTimeout(timer);cell.replaceChildren(...chips);if(prevState)tr.dataset.state=prevState;else delete tr.dataset.state;}};
      // The keyboard going elsewhere in Waffle cancels it. The row takes its keys back in place: what was clicked stays there.
      box.onblur=()=>{if(doc.activeElement!==box&&box.isConnected)stopEditing();};
      box.focus();
    }
    function stopEditing(){if(editing){const {stop}=editing;editing=null;stop();if(stale)later();}}
    function editWhen(cell,cmd,rec,opener){
      stopEditing();
      const input=el("input",null,"ui-field");input.value=rec.row.when;input.placeholder="e.g. pcb && !placing";input.setAttribute("aria-label","Context for "+cmd.title);
      const shown=[...cell.childNodes];cell.replaceChildren(input);input.focus();
      const own=editing={stop(){cell.replaceChildren(...shown);}};
      // Leaving the field saves it, as Enter does. One that cannot be read stays open, with the reason.
      const save=()=>{
        const when=input.value.trim();
        try{if(when!==rec.row.when){const done=api.setWhen(cmd.id,rec.row,when);if(done)rec.row.when=when;status(done?"Context updated.":GONE);}stopEditing();}
        catch(err){input.setAttribute("aria-invalid","true");status(err.message);}
      };
      input.onkeydown=e=>{
        if(e.key!=="Enter"&&e.key!=="Escape")return;
        e.preventDefault();e.stopPropagation();
        if(e.key==="Enter")save();else stopEditing();
        if(!input.isConnected)opener.focus();
      };
      input.onblur=()=>{if(editing===own&&doc.activeElement!==input)save();};
    }
    async function importKeys(){
      try{
        const file=ctx.pickFile?await ctx.pickFile([".waffle-keys",".json"]):await pick();
        if(!file)return;
        const map=api.readMap(typeof file==="string"?file:await file.text());
        if(I.userCount()&&!await WaffleShell.confirm("Your custom shortcuts and the key preset are replaced with the ones in this file.",{title:"Import key bindings?",scope:"app",confirmLabel:"Import",danger:true}))return;
        const problems=api.importJSON(map);
        presetPick.value=I.presetName();status(problems.length?"Key bindings imported. "+problems.join(" "):"Key bindings imported.");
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
    const refresh=()=>{if(editing||pressed)stale=true;else render();};
    const later=()=>{clearTimeout(pending);pending=setTimeout(refresh,60);};
    search.oninput=()=>{stopEditing();later();};scope.onchange=render;
    for(const type of ["pointerdown","pointerup","pointercancel"])
      doc.addEventListener(type,()=>{pressed=type==="pointerdown";if(!pressed&&stale)later();},{capture:true,signal:live.signal});
    off=api.onChange(refresh);
    if(ctx.kind==="pcb"||ctx.kind==="schematic")scope.value=ctx.kind;
    if(ctx.query)search.value=ctx.query;
    render();
    return d;
  }
  return Object.freeze({open});
})();
