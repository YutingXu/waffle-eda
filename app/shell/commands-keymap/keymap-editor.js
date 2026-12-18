"use strict";
// Keyboard shortcuts editor (Preferences › Keyboard Shortcuts), loaded on first use by
// WaffleKeymap.open() in keymap.js. open(api, internals, ctx): api is WaffleKeymap; internals are
// the key map's preset name and title, user-binding count, effective(id) and the open-dialog slot.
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
      if(globalThis.WaffleShell?.confirm&&!await globalThis.WaffleShell.confirm("Remove all of your key bindings and return to the preset?",{title:"Restore defaults for keyboard shortcuts?",confirmLabel:"Restore defaults",danger:true}))return false;
      api.resetAll();status("All bindings reset to the preset.");return false;
    }};

    const searchWrap=K.search({placeholder:"Search by command, key or context",label:"Search shortcuts"}),search=searchWrap.input;

    let mode="bound",activeCat="__all__";
    const seg=K.segmented([["bound","Bound"],["all","All"],["modified","Modified"]],{value:mode,label:"Filter bindings",onChange:id=>{if(mode===id)return;mode=id;render();}});
    const modeBtns=Object.fromEntries([...seg.children].map(b=>[b.value,b]));

    const scope=K.select([["all","All editors"],["schematic","Schematic"],["pcb","PCB layout"]],{value:"all",label:"Context"});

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
    let note="",hint="";
    const showStatus=()=>{lineText.textContent=note||hint;};
    let recording=null,pending=0,off=()=>{};
    // Enter in the search or a select changes nothing, as before the builder: Close is not the Enter default.
    const d=WaffleShell.dialog({title:"Keyboard shortcuts",label:"Keyboard shortcuts editor",className:"keymap-dialog",size:"large",height:720,
      // The preset select stays at the head's end: at 880 px the band cannot hold it beside the search whole.
      headActions:[presetPick],toolbar:[searchWrap,seg,scope],body:[pane],status:line,initialFocus:search,
      actions:[{label:"Import…",role:"utility",run:()=>importKeys().then(()=>false)},{label:"Export…",role:"utility",run:()=>exportKeys().then(()=>false)},restore,
        {label:"Close",role:"primary",default:false}],
      onClose:()=>{stopRecording();off();clearTimeout(pending);I.setOpen(null);ctx.onClose?.();}});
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
      restore.button.disabled=!I.userCount();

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
    function row(cmd,recs,title,src,flagged){
      const tr=el("tr");tr.dataset.command=cmd.id;
      const name=el("td",null,"km-name"),nameWrap=el("span",null,"km-name-wrap");
      nameWrap.append(el("span",title),el("small",cmd.id));
      name.append(nameWrap);
      const keyCell=el("td",null,"km-key"),chips=el("div",null,"km-chips");
      recs.forEach((rec,n)=>{
        const expr=api.contextOf(cmd.when,rec.when),words=api.describeWhen(expr);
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
        const expr=api.contextOf(cmd.when,w),words=api.describeWhen(expr);
        const b=K.button(words||"Always",{variant:"quiet",size:"sm",title:"Edit the context of "+api.display(rec.key,true)+": "+(expr||"always"),run:()=>editWhen(whenCell,cmd,rec)});
        b.classList.add("km-ctx");whenWrap.append(b);
      }
      whenCell.append(whenWrap);
      // + shows on hover and keyboard focus (always on touch); a modified command keeps its User badge and reset in view.
      const act=el("td",null,"km-actions"),reveal=el("span",null,"ui-row-actions");reveal.dataset.reveal="";
      if(src==="user")act.append(K.badge("User","accent"));
      const add=K.iconButton("plus","Add a key for "+title,{size:"sm",run:()=>record(tr,keyCell,cmd,-1,null)});
      add.classList.add("km-add");reveal.append(add);act.append(reveal);
      if(src==="user"){const kept=el("span",null,"ui-row-actions");kept.append(K.iconButton("undo","Reset "+title,{size:"sm",run:()=>{api.resetCommand(cmd.id);status(title+" reset.");}}));act.append(kept);}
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
    const later=()=>{clearTimeout(pending);pending=setTimeout(render,60);};
    search.oninput=later;scope.onchange=render;
    off=api.onChange(()=>{if(!recording)render();});
    if(ctx.kind==="pcb"||ctx.kind==="schematic")scope.value=ctx.kind;
    if(ctx.query)search.value=ctx.query;
    render();
    return d;
  }
  return Object.freeze({open});
})();
