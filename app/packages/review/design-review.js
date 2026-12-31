"use strict";
globalThis.WaffleDesignReview = (() => {
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function button(text, fn, variant="secondary"){
    const b=globalThis.WaffleUI.button(el("button",text),variant);
    b.onclick=fn;
    return b;
  }
  const count=(n,one,many=one+"s")=>globalThis.WaffleI18n?.plural?.(n,one,many)??n+" "+(n===1?one:many);
  // Board connectivity: the filter in the toolbar band, the connections (or the empty state) and the geometry notes as
  // the body, the unrouted filter first in the footer and the counts as its status. Each row's First and Second locate
  // its ends; Enter or a double-click on a row runs First.
  let connectivityDialog=null;
  async function connectivity(ctx){
    if(connectivityDialog?.isConnected){connectivityDialog.focus();return;}
    const K=globalThis.WaffleUIKit;
    let result=ctx.connections?.()??null,d=null;
    const search=el("input", null, "ui-field");search.type="search";search.placeholder="Filter nets or terminals";search.setAttribute("aria-label","Filter nets or terminals");
    const list=el("div");
    const unrouted=K.checkbox("Show unrouted connections",{checked:ctx.showUnrouted(),onChange:(on,box)=>{ctx.toggleUnrouted();box.checked=ctx.showUnrouted();}});
    const unfollow=globalThis.WaffleNavHost.on("unrouted",()=>{unrouted.querySelector("input").checked=ctx.showUnrouted();});
    function locate(id,at){d.close();ctx.locate(id,at);}
    function pair(issue,label){
      // (a short through copper of no net names that copper alone)
      const small=(text,id,at,name)=>{const b=button(text,()=>locate(id,at));b.dataset.size="sm";b.setAttribute("aria-label","Locate "+name);return b;};
      const first=small("First",issue.fromId,issue.from,issue.fromLabel);
      const row=K.row({title:label,detail:issue.bridge?issue.fromLabel+" (no net)":issue.fromLabel+" ↔ "+issue.toLabel,
        actions:[first,small("Second",issue.toId,issue.to,issue.toLabel)]});
      // The list's keys (K.list) click the focused row on Enter or Space: that runs First, as a double-click does.
      // A press on the row only reveals its actions.
      row.addEventListener("click",e=>{if(e.target===row&&!e.detail)first.click();});
      row.addEventListener("dblclick",e=>{if(!e.target.closest("button"))first.click();});
      return row;
    }
    const owner=()=>ctx.project||globalThis.WaffleNavHost?.project?.();
    function paint(){
      if(!result)return;
      const rawQ=search.value.trim(),q=rawQ.toLowerCase(),rows=[];let found=0;
      const qf=rawQ?globalThis.WaffleQueryFilter?.compile?.(rawQ,owner(),ctx.doc,{domain:"nets"}):null;
      const useQuery=!!(qf&&(qf.mode==="query"||qf.mode==="error"));
      function match(values,nets){
        if(!rawQ)return true;
        if(useQuery)return nets.some(n=>qf.matchesNet(n));
        return values.join(" ").toLowerCase().includes(q);
      }
      for(const s of result.shorts){if(match([...s.nets,s.fromLabel,s.toLabel],s.nets)&&++found<=100)rows.push(pair(s,"Short · "+s.nets.join(" / ")));}
      for(const a of result.airwires){if(match([a.net,a.fromLabel,a.toLabel],[a.net])&&++found<=100)rows.push(pair(a,a.net+" · "+Waffle.units.format(a.distance,owner()?.units,2)));}
      if(!found)list.replaceChildren(q?K.empty({text:"No matching connections."}):K.empty({title:"No shorts or unrouted connections",text:"All named copper is connected within the checked geometry."}));
      else list.replaceChildren(K.list(rows,{label:"Shorts and unrouted connections"}),...found>100?[el("p","Showing 100 of "+found+" connections. Search to narrow the list.")]:[]);
    }
    const coverageOf=r=>K.section("Geometry checked",{collapsible:true,open:false},
      el("p",count(r.excluded,"unsupported copper object")+" excluded. "+count(r.unassigned,"unassigned copper object")+" checked for physical contact."),
      ...r.sourceNotes.map(note=>el("p",note)));
    const summaryOf=r=>count(r.nets.length,"net")+" · "+count(r.shorts.length,"short")+" · "+count(r.airwires.length,"unrouted connection");
    const disposeQF=globalThis.WaffleLazy?.queryFilter?.(search,{domain:"nets",project:owner,doc:()=>ctx.doc,onReady:paint,onAccept:paint});
    search.oninput=paint;
    if(result)paint();
    // Enter in the filter commits nothing; Escape closes, as before.
    d=connectivityDialog=globalThis.WaffleShell.dialog({title:"Board connectivity · "+ctx.doc.name,frame:"banded",toolbar:[WaffleUI.searchField(search)],
      body:result?[list,coverageOf(result)]:[K.statusLine("Reading board connectivity…",{busy:true})],
      footStart:[unrouted],status:result?summaryOf(result):K.statusLine("Reading…",{busy:true}),
      initialFocus:search,onClose:()=>{if(connectivityDialog===d)connectivityDialog=null;unfollow();disposeQF?.();},actions:[{label:"Close",role:"primary",default:false}]});
    if(result)return;
    try{result=await ctx.readConnections();}
    catch(error){
      if(d.isConnected)d.update({body:[K.notice({tone:"danger",text:error.message})],status:K.statusLine("Could not read connectivity.",{tone:"danger"})});
      else ctx.info(error.message);
      return;
    }
    if(!ctx.isCurrent()||!d.isConnected){if(d.isConnected)d.close();return;}
    paint();
    d.update({body:[list,coverageOf(result)],status:summaryOf(result)});
  }
  // Export design: the choices (documents, format) beside the export notes, the counts or the work under way as the
  // footer's status. Enter in the format select exports, as before.
  function exportDesign(ctx){
    const K=globalThis.WaffleUIKit;
    const host=globalThis.WaffleNavHost, session=host?.project()===ctx.project ? host.folderProject?.() : null;
    const documents=(session?.documents() || ctx.project.documents).filter(doc=>doc.kind==="pcb"||doc.kind==="schematic");
    if(!documents.length){ctx.info("Open a schematic or PCB document to export.");return;}
    let d=null;

    // Hidden synced select keeps legacy test/scripted callers ([aria-label="Document"]) working alongside the visible checklist.
    const select=el("select",null,"ui-field");
    select.setAttribute("aria-label","Document");select.hidden=true;select.tabIndex=-1;
    for(const doc of documents)select.add(new Option(doc.name,doc.id));
    if(documents.some(doc=>doc.id===ctx.doc.id))select.value=ctx.doc.id;
    const checkedIds=new Set([select.value]);

    const format=el("select",null,"ui-field");format.setAttribute("aria-label","Format");
    const docCount=el("span","1 of "+documents.length,"ui-split-meta");
    const toggleAllBtn=button("Select all",()=>{
      if(checkedIds.size===documents.length){
        checkedIds.clear();checkedIds.add(select.value);
      }else{
        for(const doc of documents)checkedIds.add(doc.id);
      }
      syncChecks();frameExport=undefined;formats();
    },"quiet");
    toggleAllBtn.dataset.size="sm";
    if(documents.length<=1)toggleAllBtn.hidden=true;

    // The checkbox is each document's state: option rows with the kind as their badge, no selection fill.
    const checklist=el("div");
    checklist.setAttribute("role","group");checklist.setAttribute("aria-label","Documents to export");
    const checkRows=[];
    for(const doc of documents){
      const row=K.checkbox(doc.name,{checked:checkedIds.has(doc.id),meta:K.badge(doc.kind==="pcb"?"PCB":"Schematic")}),cb=row.querySelector("input");
      cb.value=doc.id;
      cb.onchange=()=>{
        if(cb.checked)checkedIds.add(doc.id);
        else if(checkedIds.size>1)checkedIds.delete(doc.id);
        else { cb.checked=true; return; }
        if(!checkedIds.has(select.value))select.value=[...checkedIds][0];
        syncChecks();frameExport=undefined;formats();
      };
      checklist.append(row);
      checkRows.push({doc,cb});
    }
    function syncChecks(){
      for(const {doc,cb} of checkRows)cb.checked=checkedIds.has(doc.id);
      docCount.textContent=checkedIds.size+" of "+documents.length;
      toggleAllBtn.textContent=checkedIds.size===documents.length?"Only current":"Select all";
    }
    syncChecks();

    const selected=()=>ctx.project.documents.find(doc=>doc.id===select.value) || documents.find(doc=>doc.id===select.value);
    const abort=new AbortController();
    async function loadSelected(scope, frames) {
      const id = select.value;
      if(!session)return selected();
      if(scope==="project" || frames) {
        const purpose=scope==="project"?"export":"schematic-export";
        if(!session.completeFor(purpose)) await session.requireClosure({purpose,signal:abort.signal});
      } else if(!host.docById(id)) await session.ensureDocument(id,{purpose:"export",signal:abort.signal});
      return current() && host.docById(id);
    }
    const current=ctx.isCurrent || (()=>!session || host.project()===ctx.project);
    const version=()=>ctx.revision?.() ?? 0;
    const registered=id=>globalThis.WaffleTranslatorRegistry.get(id)?.export;
    const imported=doc=>globalThis.WaffleImportReports?.sourceDocument(doc)||doc;
    const translate=(id,options)=>globalThis.WaffleTranslatorClient.export(id,ctx.project,{
      ...options,provenance:globalThis.WaffleImportReports?.provenance()||[]
    });
    let output=null,source=null,binding=null,reviewedVersion=null,request=0,saving=false;
    let frameExport;

    const split=button("One sheet per frame",()=>{
      frameExport={pageMode:"frames",scope:format.value==="kicad-project"?"project":"document"};
      format.value="kicad-project";
      preview();
    });
    split.hidden=true;
    const more=button("More changes",showMore);
    more.hidden=true;
    const isolateBtn=button("Export accepted edits only",()=>prepare(true));
    isolateBtn.hidden=true;
    let nextChange=0;
    // One status line in the footer: the work under way, or what stopped it, else the export's summary.
    let message="",busy=false,summary="";
    const footer=()=>d?.update({status:message?K.statusLine(message,busy?{busy}:{tone:"danger"}):summary||null});
    function setStatus(text,working=false){message=text||"";busy=working;footer();}
    async function waitCopper(doc){
      if(!doc || doc.kind!=="pcb")return;
      const pending=globalThis.WafflePolygonPour?.live?.pendingSave?.(doc);
      if(!pending)return;
      setStatus("Updating copper pours…",true);
      await pending;
    }
    const choose=button("Choose original…",async()=>{
      const ticket=++request, doc=selected();
      try{
        const file=await ctx.pickFile([doc.kind==="pcb"?".PcbDoc":".SchDoc"]);
        if(!file || !active(ticket))return;
        clear();source=null;setStatus("Reading original…",true);
        const bytes=new Uint8Array(await file.arrayBuffer());
        if(!active(ticket))return;
        source={file,bytes};await prepare();
      }catch(error){if(active(ticket)){clear();setStatus(error.message);}}
    });
    choose.hidden=true;
    const link=button("Link source to document",async()=>{
      if(!current())return;
      if(!binding || reviewedVersion!==version()){await prepare();return;}
      try{
        await WaffleImportReports.bindSource(ctx.project,selected(),binding);
        await prepare();
      }
      catch(error){clear();setStatus(error.message);}
    });
    link.hidden=true;

    const write={label:"Export",role:"primary",disabled:true,async run(){
      if(!output || saving || !current())return false;
      const binary=format.value==="altium", ticket=request;
      if(reviewedVersion!==version()){await(binary?prepare():preview());if(output)setStatus("The design changed. Review the export again.");return false;}
      saving=true;format.disabled=true;select.disabled=true;choose.disabled=true;
      for(const {cb} of checkRows)cb.disabled=true;
      try{
        const saved=binary?await ctx.exportBinaryCopy(output.name,output.bytes,source.file):await ctx.exportFile(output.name,output.content);
        if(!saved || ticket!==request || !current())return false;
        if(binary && !output.isolated)ctx.onBinaryCopySaved?.({revision:reviewedVersion,documentId:select.value,durable:!!globalThis.WaffleHost});
        ctx.info("Exported "+output.name);
      }catch(error){setStatus(error.message);return false;}
      finally{
        saving=false;format.disabled=false;select.disabled=false;choose.disabled=false;
        for(const {cb} of checkRows)cb.disabled=false;
      }
    }};
    const ready=on=>{if(write.button)write.button.disabled=!on;};

    const notesCount=K.count(0);
    const notes=el("ul",null,"exp-list");
    const emptyNotes=K.empty({title:"No export warnings",text:"All checked items translate cleanly to this format."});
    emptyNotes.hidden=true;

    function active(ticket){return ticket===request && d.isConnected && current();}
    function clear(){
      output=null;binding=null;reviewedVersion=null;link.hidden=true;isolateBtn.hidden=true;ready(false);
      notes.replaceChildren();notesCount.textContent="0";nextChange=0;more.hidden=true;emptyNotes.hidden=true;
      summary="";setStatus("");
    }
    function setSummaryText(text){summary=text||"";footer();}
    function note(text){notes.append(el("li",text));}
    function renderGroupedNotes(messages){
      const unsupportedRe=/^1 design rule not transferred: rule types KiCad has no constraint for \((.+)\)\.?$/;
      const unsupported=[], regular=[];
      for(const m of messages){
        const hit=unsupportedRe.exec(String(m||""));
        if(hit)unsupported.push(hit[1]); else regular.push(m);
      }
      for(const m of regular)note(m);
      if(unsupported.length===1){
        note("1 design rule not transferred: rule types KiCad has no constraint for ("+unsupported[0]+").");
      }else if(unsupported.length>1){
        // The one warning: the rule loss, with every rule under it in a collapsible.
        const li=el("li"),ul=el("ul");for(const r of unsupported)ul.append(el("li",r));
        const shown=unsupported.slice(0,5).join(", ")+(unsupported.length>5?", +"+(unsupported.length-5)+" more…":"");
        li.append(K.notice({tone:"warning",title:unsupported.length+" design rules not transferred",text:"(no KiCad equivalent) "+shown}),
          K.section("Show all "+unsupported.length+" rules",{collapsible:true,open:false},ul));
        notes.append(li);
      }
      const total=regular.length+(unsupported.length?1:0);
      notesCount.textContent=String(total);
      emptyNotes.hidden=total>0;
    }
    const roundVal=n=>Number.isFinite(n)?String(Number(n.toFixed(4))):String(n);
    function field(value, name){
      if(typeof value==="string")return value;
      if(typeof value==="boolean")return String(value);
      if(value==null && name==="locked")return "false";
      if(typeof value==="number")return roundVal(value);
      if(Array.isArray(value))return "["+value.map(v=>field(v)).join(", ")+"]";
      if(value && typeof value==="object"){
        if(typeof value.x==="number" && typeof value.y==="number" && Object.keys(value).length<=3){
          const rest=Object.keys(value).filter(k=>k!=="x"&&k!=="y");
          if(!rest.length)return "("+roundVal(value.x)+", "+roundVal(value.y)+")";
        }
        return JSON.stringify(value,(k,v)=>typeof v==="number"?Number(v.toFixed(4)):v);
      }
      return "–";
    }
    function showMore(){
      if(!output?.changes)return;
      const end=Math.min(nextChange+40,output.changes.length);
      while(nextChange<end){
        const entry=output.changes[nextChange++],row=el("li");
        row.append(el("strong",entry.object?(entry.object+" · "+entry.field):(entry.field+" · "+entry.record)));
        const values=field(entry.before,entry.field)+" → "+field(entry.after,entry.field);
        if(values.length>150){
          const expand=el("details",null,"exp-group-more");expand.append(el("summary","Show values","ui-disclosure-marker"),el("small",values));row.append(expand);
        }else row.append(el("small"," "+values));
        notes.append(row);
      }
      more.hidden=nextChange===output.changes.length;
      notesCount.textContent=String(notes.childElementCount);
      emptyNotes.hidden=notes.childElementCount>0;
    }
    async function prepare(isolate=false){
      if(!source || !current())return;
      const ticket=++request;clear();
      try{
        const doc=await loadSelected("document",false);
        if(!active(ticket))return;
        await waitCopper(doc);
        if(!active(ticket))return;
        const at=version();
        setStatus("Checking native records…",true);
        const r=await translate("altium-source-copy",{documentId:doc.id,original:{name:source.file.name,bytes:source.bytes},...(isolate?{isolate:true}:{})});
        const value={...r.details,name:r.files[0]?.name,bytes:r.files[0]?.bytes};
        if(!active(ticket))return;
        if(at!==version())throw Error("The design changed during review. Choose the original again.");
        reviewedVersion=at;setStatus("");
        if(value.binding){
          binding=value.binding;link.hidden=false;
          setSummaryText("This older import matches the original. Link it to enable native copies.");
          return;
        }
        output=value;const edits=value.changes;
        setSummaryText(edits.length?count(edits.length,"edited field")+(value.isolated?" (accepted edits only)":"")+" · "+value.name:"No native changes. The copy is byte-identical to the original.");
        for(const message of value.diagnostics)note(message);
        for(const skipped of value.skipped || [])note("Skipped blocked edit: "+skipped);
        if(edits.length && value.records?.length===0)note("The edits round to the original Altium coordinate precision. The copy is byte-identical.");
        if(value.records?.length){
          const row=el("li"),records=el("details",null,"exp-group-more");
          records.append(el("summary",count(value.records.length,"source record")+" changed","ui-disclosure-marker"));
          if(value.records.length<=200)records.append(el("small",value.records.join(", ")));
          else records.ontoggle=()=>{if(records.open && records.childElementCount===1)records.append(el("small",value.records.join(", ")));};
          row.append(records);notes.append(row);
        }
        showMore();
        notesCount.textContent=String(notes.childElementCount);
        emptyNotes.hidden=notes.childElementCount>0;
        ready(true);
      }catch(error){
        if(active(ticket)){
          clear();
          setStatus(error.message);
          if(!isolate && error?.code==="altium_copy_isolatable")isolateBtn.hidden=false;
        }
      }
    }
    async function preview(){
      const ticket=++request;source=null;clear();split.hidden=true;
      const binary=format.value==="altium";choose.hidden=!binary;
      if(binary){setSummaryText("Choose the original "+imported(selected()).sourceName+" to review changes.");return;}
      if(!format.value)return;
      setStatus("Preparing export…",true);
      try{
        const whole=format.value==="kicad-project", scope=frameExport?.scope || (whole?"project":"document");
        const doc=await loadSelected(scope, !!frameExport);
        if(!active(ticket))return;
        if(!doc) throw Error("The selected document is unavailable.");
        const pourDoc=whole?(Waffle.boardSelection(ctx.project,{}).board||doc):doc;
        await waitCopper(pourDoc);
        if(!active(ticket))return;
        setStatus("Preparing export…",true);
        const at=version();
        const tooLarge=globalThis.WaffleSchematicOutput?.oversized(ctx.project,"kicad",scope==="project"?null:doc.id) || [];
        if(tooLarge.length && !frameExport){
          split.hidden=tooLarge.some(doc=>!doc.items.some(i=>i.kind==="textframe"&&i.role==="frame"));
          setStatus(tooLarge.map(doc=>doc.name).join(", ")+" exceeds KiCad’s 3048 mm page limit. "+(split.hidden?"Add named frames to divide the drawing.":"Export a KiCad project with one sheet per frame."));
          return;
        }
        const r=await translate("kicad",{scope,documentId:doc.id,pageMode:frameExport?.pageMode});
        if(!active(ticket))return;
        if(at!==version())throw Error("The design changed during export. Select the format again.");
        const primary=r.files[0],meta=r.details;
        if(!primary)throw Error("The translator returned no design files.");
        output=whole?{name:meta.name,content:WaffleZip.create(r.files.map(f=>({
          name:(meta.archivePrefix?meta.archivePrefix.replace(/\/$/,"")+"/":"")+f.name,data:f.bytes??f.text
        })))}:{name:primary.name,content:primary.bytes??primary.text};
        reviewedVersion=at;
        const c=meta.counts||{},totals=(doc.kind==="pcb"||whole&&c.footprints!=null)?
          [[c.footprints,"footprint"],[c.pads,"pad"],[c.segments,"track"],[c.vias,"via"]]:
          [[c.symbols,"symbol"],[c.pins,"pin"],[c.wires,"wire"],[c.junctions,"junction"]];
        summary=totals.filter(([n])=>n!=null).map(([n,lbl])=>count(n,lbl)).join(" · ");
        const msgs=[...(r.report.notes||[])];
        if(!whole && r.files.length>1)msgs.push("Use KiCad project (.zip) to include "+r.files.slice(1).map(f=>f.name).join(", ")+".");
        renderGroupedNotes(msgs);
        setStatus("");ready(true);
      }catch(error){if(active(ticket)){clear();setStatus(error.message);}}
    }
    function formats(){
      const old=format.value,doc=selected(),primary=doc.kind==="pcb"?"board":"schematic";
      const multi=checkedIds.size>1;
      format.replaceChildren();
      const original=imported(doc),native=!multi&&registered("altium-source-copy")&&original.sourceEncoding!=="ascii"&&/\.(pcbdoc|schdoc)$/i.test(original.sourceName||"");
      if(native)format.add(new Option("Altium source copy (."+ (doc.kind==="pcb"?"PcbDoc":"SchDoc")+")","altium"));
      if(registered("kicad")){
        if(!multi&&(doc.kind==="pcb"||doc.kind==="schematic"))format.add(new Option(primary==="board"?"KiCad board (.kicad_pcb)":"KiCad schematic (.kicad_sch)",primary));
        format.add(new Option("KiCad project (.zip: board, rules and sheets)","kicad-project"));
      }
      format.value=multi?"kicad-project":native&&(!old||old==="altium")?"altium":(doc.kind==="pcb"||doc.kind==="schematic")?primary:"kicad-project";
      preview();
    }
    select.onchange=()=>{
      checkedIds.clear();checkedIds.add(select.value);syncChecks();
      frameExport=undefined;formats();
    };
    format.onchange=()=>{
      if(format.value==="kicad-project" && documents.length>1){
        for(const doc of documents)checkedIds.add(doc.id);
        syncChecks();
      }
      frameExport=undefined;preview();
    };

    // A manager split, each pane scrolling: the choices, and the notes on what the format cannot carry.
    const side=el("div",null,"exp-pane"),notesPane=el("div",null,"exp-pane");
    side.append(K.section("Documents",{actions:[docCount,toggleAllBtn]},checklist,select),
      K.section("Format",{note:"Select multiple documents to bundle into a KiCad project (.zip)."},format,K.toolbar([choose,split,link,isolateBtn],{label:"Source",wrap:true})));
    notesPane.append(K.section("Export notes",{actions:[notesCount]},notes,more,emptyNotes));
    const body=el("div",null,"ui-split-manager"),choices=el("div",null,"ui-manager-side"),main=el("div",null,"ui-manager-main");
    choices.append(side);main.append(notesPane);body.append(choices,main);

    d=globalThis.WaffleShell.dialog({title:"Export design",size:"large",height:660,className:"exp-dialog",body:[body],initialFocus:format,onClose:()=>abort.abort(),
      actions:[{label:"Open active BOM…",role:"utility",run(dialog){dialog.close();globalThis.WaffleNavHost?.act?.("bom");}},{label:"Cancel",role:"dismiss"},write]});
    if (session?.ensureImportReports) {
      setStatus("Preparing export…",true);
      session.ensureImportReports().catch(error=>{if(current())ctx.info(error.message);}).then(()=>{if(d.open && current())formats();});
    } else formats();
  }
  async function exportBinaryCopy(name,bytes,sourceFile) {
    const sourceName=sourceFile?.name || "";
    const ext=/\.(schdoc|pcbdoc)$/i.exec(sourceName)?.[1].toLowerCase();
    if(!ext || !(bytes instanceof Uint8Array))throw Error("Select the original Altium document to export a binary copy.");
    let filename=String(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g,"-").trim();
    if(!filename.toLowerCase().endsWith("."+ext))throw Error("Use the same document extension as the source.");
    if(filename.normalize("NFC").toLowerCase()===sourceName.normalize("NFC").toLowerCase()){
      const dot=filename.lastIndexOf(".");
      filename=filename.slice(0,dot)+"-edited"+filename.slice(dot);
    }
    if(globalThis.WaffleHost)return await WaffleHost.exportBinaryCopy(filename,bytes,sourceFile);
    return globalThis.WaffleIO.exportFile(filename,bytes);
  }
  return {connectivity,exportDesign,exportBinaryCopy};
})();
