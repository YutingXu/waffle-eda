"use strict";
globalThis.WaffleDesignReview = (() => {
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function button(text, fn, variant="secondary"){
    const b=globalThis.WaffleUI.button(el("button",text),variant);
    b.onclick=fn;
    return b;
  }
  function modal(title){
    const d=el("dialog",null,"work-dialog ui-dialog"), heading=el("h2",title);
    const body=el("div",null,"ui-dialog-body"), actions=el("div",null,"work-actions ui-dialog-actions");
    d.append(heading,body,actions);
    return {d,heading,body,actions};
  }
  const count=(n,one,many=one+"s")=>globalThis.WaffleI18n?.plural?.(n,one,many)??n+" "+(n===1?one:many);
  function connectivity(ctx){
    const {d,heading,body,actions}=modal("Board connectivity"), result=ctx.connections();
    body.append(el("p",ctx.doc.name+" · "+count(result.nets.length,"net")+" · "+count(result.shorts.length,"short")+" · "+count(result.airwires.length,"unrouted connection")));
    const search=el("input", null, "ui-field");search.type="search";search.placeholder="Find a net or terminal";search.setAttribute("aria-label","Find a net or terminal");
    const list=el("div",null,"work-list"), coverage=el("details");
    const coverageNotes=el("ul");for(const note of result.sourceNotes)coverageNotes.append(el("li",note));
    coverage.append(el("summary","Geometry checked"),el("p",count(result.excluded,"unsupported copper object")+" excluded. "+count(result.unassigned,"unassigned copper object")+" checked for physical contact."),coverageNotes);
    const show=button("",()=>{ctx.toggleUnrouted();showText();});
    function showText(){show.textContent=ctx.showUnrouted()?"Hide unrouted connections":"Show unrouted connections";show.setAttribute("aria-pressed",String(ctx.showUnrouted()));}
    function locate(id,at){d.close();ctx.locate(id,at);}
    function pair(issue,label){
      // (a short through copper of no net names that copper alone)
      const line=el("div",null,"review-line"),names=el("div");names.append(el("strong",label),el("small",issue.bridge?issue.fromLabel+" (no net)":issue.fromLabel+" ↔ "+issue.toLabel));
      const buttons=el("div",null,"pair-actions");buttons.append(button("First",()=>locate(issue.fromId,issue.from)),button("Second",()=>locate(issue.toId,issue.to)));
      buttons.firstChild.setAttribute("aria-label","Locate "+issue.fromLabel);buttons.lastChild.setAttribute("aria-label","Locate "+issue.toLabel);
      line.append(names,buttons);list.append(line);
    }
    function paint(){
      list.replaceChildren();const rawQ=search.value.trim(),q=rawQ.toLowerCase();let found=0;
      const qf=rawQ?globalThis.WaffleQueryFilter?.compile?.(rawQ,ctx.project||globalThis.WaffleNavHost?.project?.(),ctx.doc,{domain:"nets"}):null;
      const useQuery=!!(qf&&(qf.mode==="query"||qf.mode==="error"));
      function match(values,nets){
        if(!rawQ)return true;
        if(useQuery)return nets.some(n=>qf.matchesNet(n));
        return values.join(" ").toLowerCase().includes(q);
      }
      for(const s of result.shorts){if(match([...s.nets,s.fromLabel,s.toLabel],s.nets)&&++found<=100)pair(s,"Short · "+s.nets.join(" / "));}
      for(const a of result.airwires){if(match([a.net,a.fromLabel,a.toLabel],[a.net])&&++found<=100)pair(a,a.net+" · "+Number(a.distance.toFixed(2))+" mm");}
      if(!found)list.append(el("p",q?"No matching connections.":"All named copper is connected within the checked geometry."));
      if(found>100)list.append(el("p","Showing 100 of "+found+" connections. Search to narrow the list."));
    }
    body.append(WaffleUI.searchField(search),list,coverage);actions.append(show,button("Done",()=>d.close(),"primary"));
    const disposeQF=globalThis.WaffleLazy?.queryFilter?.(search,{domain:"nets",project:()=>ctx.project||globalThis.WaffleNavHost?.project?.(),doc:()=>ctx.doc,onReady:paint,onAccept:paint});
    search.oninput=paint;showText();paint();
    globalThis.WaffleShell.openDialog(d,{title:heading,body,actions,initialFocus:search,onClose:()=>disposeQF?.()});
  }
  function exportDesign(ctx){
    const d=el("dialog",null,"ui-dialog ui-split-dialog exp-dialog");
    d.setAttribute("aria-label","Export Design");
    const heading=el("h2","Export Design","ui-dialog-title");
    const closeX=el("button","×","ui-close");
    closeX.type="button";closeX.setAttribute("aria-label","Close Export Design");closeX.onclick=()=>d.close();
    const head=el("header",null,"ui-split-head");
    head.append(heading,closeX);

    const host=globalThis.WaffleNavHost, session=host?.project()===ctx.project ? host.folderProject?.() : null;
    const documents=(session?.documents() || ctx.project.documents).filter(doc=>doc.kind==="pcb"||doc.kind==="schematic");
    if(!documents.length){d.remove();ctx.info("Open a schematic or PCB document to export.");return;}

    // Hidden synced select keeps legacy test/scripted callers ([aria-label="Document"]) working alongside the visible checklist.
    const select=el("select",null,"ui-field");
    select.setAttribute("aria-label","Document");select.hidden=true;select.tabIndex=-1;
    for(const doc of documents)select.add(new Option(doc.name,doc.id));
    if(documents.some(doc=>doc.id===ctx.doc.id))select.value=ctx.doc.id;
    const checkedIds=new Set([select.value]);

    const format=el("select",null,"ui-field");format.setAttribute("aria-label","Format");
    const docCount=el("span","1 / "+documents.length,"ui-count");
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

    const checklist=el("div",null,"exp-docs");
    checklist.setAttribute("role","group");checklist.setAttribute("aria-label","Documents to export");
    const checkRows=[];
    for(const doc of documents){
      const row=el("label",null,"ui-checkbox-row exp-doc-row");
      const cb=el("input",null,"ui-checkbox");cb.type="checkbox";cb.value=doc.id;cb.checked=checkedIds.has(doc.id);
      cb.onchange=()=>{
        if(cb.checked)checkedIds.add(doc.id);
        else if(checkedIds.size>1)checkedIds.delete(doc.id);
        else { cb.checked=true; return; }
        if(!checkedIds.has(select.value))select.value=[...checkedIds][0];
        syncChecks();frameExport=undefined;formats();
      };
      const kindBadge=el("span",doc.kind==="pcb"?"PCB":"Schematic","ui-badge");
      row.append(cb,el("span",doc.name,"exp-doc-name"),kindBadge);
      checklist.append(row);
      checkRows.push({doc,cb});
    }
    function syncChecks(){
      for(const {doc,cb} of checkRows)cb.checked=checkedIds.has(doc.id);
      docCount.textContent=checkedIds.size+" / "+documents.length;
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
      return host.docById(id);
    }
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
    function setStatus(text,busy=false){
      status.replaceChildren();
      if(!text){status.className="exp-status";return;}
      if(busy){
        const s=el("span",null,"ui-spinner");
        s.dataset.size="sm";
        s.setAttribute("aria-hidden","true");
        status.className="exp-status ui-status-line";
        status.append(s,el("span",text,"ui-status-text"));
      }else{
        status.className="exp-status";
        status.textContent=text;
      }
    }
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
      if(!binding || reviewedVersion!==version()){await prepare();return;}
      try{
        await WaffleImportReports.bindSource(ctx.project,selected(),binding);
        await prepare();
      }
      catch(error){clear();setStatus(error.message);}
    });
    link.hidden=true;

    const write=button("Export",async()=>{
      if(!output || saving)return;
      const binary=format.value==="altium";
      if(reviewedVersion!==version()){if(binary)await prepare();else await preview();return;}
      saving=true;write.disabled=true;format.disabled=true;select.disabled=true;choose.disabled=true;
      for(const {cb} of checkRows)cb.disabled=true;
      try{
        const saved=binary?await ctx.exportBinaryCopy(output.name,output.bytes,source.file):await ctx.exportFile(output.name,output.content);
        if(saved){
          if(binary && !output.isolated)ctx.onBinaryCopySaved?.({revision:reviewedVersion,documentId:select.value,durable:!!globalThis.WaffleHost});
          ctx.info("Exported "+output.name);
          d.close();
        }
      }catch(error){setStatus(error.message);}
      finally{
        saving=false;write.disabled=!output;format.disabled=false;select.disabled=false;choose.disabled=false;
        for(const {cb} of checkRows)cb.disabled=false;
      }
    },"primary");
    write.disabled=true;

    const countsBox=el("div",null,"exp-counts");
    const summaryText=el("p",null,"exp-summary-text");summaryText.hidden=true;
    const notesCount=el("span","0","ui-count");
    const notes=el("ul",null,"exp-list");
    const emptyNotes=el("div",null,"ui-empty");emptyNotes.dataset.centred="";
    emptyNotes.append(el("p","No export warnings","ui-empty-title"),el("p","All checked items translate cleanly to this format."));
    emptyNotes.hidden=true;
    const status=el("p",null,"exp-status");status.setAttribute("role","status");

    function active(ticket){return ticket===request && d.isConnected && format.value==="altium";}
    function clear(){
      output=null;binding=null;reviewedVersion=null;link.hidden=true;isolateBtn.hidden=true;write.disabled=true;
      notes.replaceChildren();notesCount.textContent="0";nextChange=0;more.hidden=true;emptyNotes.hidden=true;
      countsBox.replaceChildren();setSummaryText("");setStatus("");
    }
    function setSummaryText(text){
      countsBox.replaceChildren();
      summaryText.textContent=text||"";
      summaryText.hidden=!text;
    }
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
        const li=el("li",null,"exp-grouped ui-notice");li.dataset.tone="warning";
        const bodyWrap=el("div",null,"ui-notice-text exp-group-body");
        const hd=el("div",null,"exp-group-hd");
        hd.append(el("strong",unsupported.length+" design rules not transferred"),el("span","(no KiCad equivalent)","ui-split-meta"));
        const shown=unsupported.slice(0,5).join(", ")+(unsupported.length>5?", +"+(unsupported.length-5)+" more…":"");
        const det=el("details",null,"exp-group-more");
        det.append(el("summary","Show all "+unsupported.length+" rules","ui-disclosure-marker"));
        const ul=el("ul");for(const r of unsupported)ul.append(el("li",r));
        det.append(ul);
        bodyWrap.append(hd,el("div",shown,"exp-group-preview"),det);
        li.append(el("span",null,"ui-dot"),bodyWrap);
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
      if(!source)return;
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
        write.disabled=false;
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
        if(ticket!==request||!d.isConnected)return;
        if(session && host.project()!==ctx.project) throw Error("Open Export Design again for this project.");
        if(!doc) throw Error("The selected document is unavailable.");
        const pourDoc=whole?(ctx.project.documents.find(x=>x.kind==="pcb")||doc):doc;
        await waitCopper(pourDoc);
        if(ticket!==request||!d.isConnected)return;
        setStatus("Preparing export…",true);
        const at=version();
        const tooLarge=globalThis.WaffleSchematicOutput?.oversized(ctx.project,"kicad",scope==="project"?null:doc.id) || [];
        if(tooLarge.length && !frameExport){
          split.hidden=tooLarge.some(doc=>!doc.items.some(i=>i.kind==="textframe"&&i.role==="frame"));
          setStatus(tooLarge.map(doc=>doc.name).join(", ")+" exceeds KiCad’s 3048 mm page limit. "+(split.hidden?"Add named frames to divide the drawing.":"Export a KiCad project with one sheet per frame."));
          return;
        }
        const r=await translate("kicad",{scope,documentId:doc.id,pageMode:frameExport?.pageMode});
        if(ticket!==request||!d.isConnected)return;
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
        countsBox.textContent=totals.filter(([n])=>n!=null).map(([n,lbl])=>count(n,lbl)).join(" · ");
        summaryText.hidden=true;
        const msgs=[...(r.report.notes||[])];
        if(!whole && r.files.length>1)msgs.push("Use KiCad project (.zip) to include "+r.files.slice(1).map(f=>f.name).join(", ")+".");
        renderGroupedNotes(msgs);
        setStatus("");write.disabled=false;
      }catch(error){if(ticket===request){clear();setStatus(error.message);}}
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

    const body=el("div",null,"ui-split-workspace");
    const side=el("div",null,"ui-workspace-controls");
    const secDocs=el("div",null,"ui-workspace-sec");
    const docsHd=el("div",null,"ui-workspace-sec-hd");
    const docsLabel=el("span");docsLabel.append("Documents ",docCount);
    docsHd.append(docsLabel,toggleAllBtn);
    secDocs.append(docsHd,checklist,select);

    const secFmt=el("div",null,"ui-workspace-sec");
    const fmtHd=el("div",null,"ui-workspace-sec-hd");fmtHd.append(el("span","Format"));
    const inlineActs=el("div",null,"exp-actions-inline");inlineActs.append(choose,split,link,isolateBtn);
    secFmt.append(fmtHd,format,inlineActs,el("p","Select multiple documents to bundle into a KiCad project (.zip).","exp-help"));

    const secSum=el("div",null,"ui-workspace-sec");
    const sumHd=el("div",null,"ui-workspace-sec-hd");sumHd.append(el("span","Summary"));
    secSum.append(sumHd,countsBox,summaryText);
    side.append(secDocs,secFmt,secSum);

    const right=el("div",null,"exp-notes-pane");
    const rightHd=el("div",null,"exp-notes-hd");
    const rightTitle=el("span",null,"exp-notes-title");rightTitle.append("Export notes ",notesCount);
    rightHd.append(rightTitle);
    right.append(rightHd,status,notes,more,emptyNotes);
    body.append(side,right);

    const bomBtn=button("Open Active BOM…",()=>{d.close();globalThis.WaffleNavHost?.act?.("bom");},"quiet");
    bomBtn.classList.add("review-bom-note");
    const foot=el("footer",null,"ui-split-foot");
    const footLeft=el("div",null,"ui-split-foot-start");footLeft.append(bomBtn);
    const actions=el("div",null,"work-actions ui-split-foot-end");
    actions.append(button("Cancel",()=>d.close()),write);
    foot.append(footLeft,actions);

    d.append(head,body,foot);
    globalThis.WaffleShell.openDialog(d,{title:heading,body,actions,order:"provided",initialFocus:format,onClose:()=>abort.abort()});
    if (session?.ensureImportReports) {
      setStatus("Preparing export…",true);
      session.ensureImportReports().catch(error=>ctx.info(error.message)).then(()=>{if(d.open)formats();});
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
