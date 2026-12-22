"use strict";
globalThis.WaffleSheetWidgetEditor=(()=>{
  const G=globalThis,W=G.WaffleSheetWidgets;
  let session=null;
  const tablesEnabled=()=>G.WafflePrefs?.get("butter.tables")===true;
  const el=(name,t,cl)=>WaffleNavCommon.el(name, t, cl);
  const button=(t,fn)=>{const b=el("button",t,"ui-button");b.type="button";b.addEventListener("click",fn);return b;};
  const id=()=>G.Waffle.id();
  function input(parent,label,value,fn,{type="text",options,max=2048,numeric}={}) {
    const l=el("label",null,"sw-field"),caption=el("span",label);caption.id="sw-label-"+id();l.append(caption);
    const e=el(options?"select":"input",null,"ui-field");e.setAttribute("aria-labelledby",caption.id);
    if (options) for (const [v,t] of options) e.append(new Option(t,v));
    else {e.type=type;e.maxLength=max;if(type==="number")e.step="any";}
    if(numeric)G.WaffleLazy?.numericField?.(e,numeric);
    e.value=value ?? "";e.onchange=()=>fn(e.value,e);l.append(e);parent.append(l);return e;
  }
  // A control alone, named by its aria-label: the to-do list's detail rows and the simple table's cells place it themselves.
  function control(label,value,fn,{type="text",options,max=2048}={}) {
    const e=el(options?"select":"input",null,"ui-field");e.setAttribute("aria-label",label);
    if (options) for (const [v,t] of options) e.append(new Option(t,v));
    else {e.type=type;e.maxLength=max;}
    e.value=value ?? "";e.onchange=()=>fn(e.value,e);return e;
  }
  const find=(h,docId,itemId)=>h.project().documents.find(d=>d.id===docId)?.items.find(i=>i.id===itemId);
  // The widget editors (docs/ui-library.md › Dialogs): the to-do list is a side list beside the selected item, the simple
  // table one table with its commands in the toolbar, the other widgets their rows. Edits apply as they are made, so the
  // footer holds a lone Close, which Enter never presses; focus starts on it, as Done's did.
  let opening=0;
  async function open(itemId,h=G.WaffleNavHost) {
    let project=h.project(),doc=h.doc();const found=find(h,doc.id,itemId);
    if (!W.isWidget(found)) return false;
    const ticket=++opening,current=G.WaffleProjectSession.capture(h,{document:true});
    session?.close();
    if(found.widget.type==="table" && found.widget.state.tableVersion===1){
      if(!tablesEnabled())return false;
      const enter=editor=>{if(ticket===opening && current() && find(h,doc.id,itemId)===found)editor.open(h,doc.id,itemId);};
      if(G.WaffleTableEditor)enter(G.WaffleTableEditor);else G.WaffleLazy.need("WaffleTableEditor").then(enter);
      return true;
    }
    // A second open while the kit loads wins; this one stops, so two editors never stack.
    const K=await G.WaffleLazy.need("WaffleUIKit");
    if(ticket!==opening || !current() || find(h,doc.id,itemId)!==found)return false;
    const widgetType=found.widget.type,status=K.statusLine("");
    const say=text=>{status.querySelector(".ui-status-text").textContent=text||"";};
    // The dialog's one body node: the to-do split, the simple table (the body's only content, so it is flush) or the
    // rows of any other widget.
    const side=el("div",null,"ui-manager-side"),detail=el("div",null,"ui-manager-main ui-manager-detail");
    const content=widgetType==="todo"?el("div",null,"ui-split-manager"):widgetType==="table"?el("table",null,"ui-table sw-table"):el("div",null,"sw-body");
    if(widgetType==="todo")content.append(side,detail);
    const get=()=>h.project()===project && find(h,doc.id,itemId);
    // focusAfter names what takes the focus once the to-do list is drawn again: a row's id, or "add" for its + button.
    let detached=false, frame=0, authored=false, selfWriting=0, mentionCleanups=[], selectedRow=null, focusAfter=null, dlg=null;
    const clearMentions=()=>{while(mentionCleanups.length)try{mentionCleanups.pop()();}catch{}};
    const schedule=(force=false)=>{
      if(selfWriting && force!==true)return;
      authored ||= force===true;
      if(!detached && !frame)frame=requestAnimationFrame(()=>{
        frame=0;const active=document.activeElement;
        const editing=content.contains(active) && (active?.waffleNumeric || active?.tagName==="INPUT" || active?.tagName==="TEXTAREA");
        if(!detached && !G.WaffleNumericFields?.pending(content) && (authored || !editing))render();
        authored=false;
      });
    };
    const write=(label,fn,rebuild=false)=>{
      const item=get();if(!item){dlg.close();return;}
      try {
        const previous=JSON.stringify(item.widget.state), next=JSON.parse(previous);fn(next);
        if (JSON.stringify(next)===previous && !G.WaffleNumericFields?.editingBinding()) return;
        if (!W.valid({...item,widget:{...item.widget,state:next}})) throw Error("This value falls outside the widget’s allowed bounds.");
        if(!rebuild)selfWriting++;
        try{h.edit(()=>{const live=get();if(!live)throw Error("Widget unavailable.");live.widget.state=next;} ,label,[item]);}
        finally{if(!rebuild)selfWriting--;}
        say("");if(rebuild)schedule(true);
      } catch(e){say(e.message);}
    };
    function links(current,fn) {
      const choices=[["","No link"]];
      for(const d of project.documents)for(const i of d.items) {
        if(i.id===itemId)continue;
        if(choices.length>1024)break;
        choices.push([JSON.stringify([d.id,i.id]),d.name+" · "+(i.ref || i.name || i.text || i.kind)+" · "+i.id]);
      }
      if(current&&!choices.some(c=>c[0]===JSON.stringify([current.docId,current.itemId]))) choices.push([JSON.stringify([current.docId,current.itemId]),"Unavailable object"]);
      return control("Linked object",current?JSON.stringify([current.docId,current.itemId]):"",v=>{const pair=v?JSON.parse(v):null;fn(pair?{docId:pair[0],itemId:pair[1]}:null);},{options:choices});
    }
    // A cell's source and value. In the simple table each cell stacks its source over its value, so every field in a
    // column starts on the column's edge; the power budget keeps its captioned rows (rows: true).
    function cell(form,data,replace,{rows=true}={}) {
      const v=data || {kind:"literal",text:""}, choices=[["literal","Text or quantity"],["field","Design field"],["calculation","Calculation"]];
      const at=(label,value,fn,options)=>rows?input(form,label,value,fn,options):control(label,value,fn,options);
      const source=at("Cell source",v.kind,k=>replace(k==="literal"?{kind:k,text:""}:k==="field"?{kind:k,expression:"{sheet.Title}"}:{kind:k,documentId:doc.id,blockId:"unbound"},true),{options:choices});
      let first=null;
      if(v.kind==="literal")first=at("Text",v.text,t=>replace({kind:"literal",text:t}));
      if(v.kind==="field") {
        const field=first=at("Field",v.expression,expression=>{
          const f=G.WaffleNoteFields?.resolve(project,doc,expression);replace({kind:"field",expression,...(f?.binding?{binding:f.binding}:{})});
        });
        const list=el("datalist");list.id="sw-complete-"+id();field.setAttribute("list",list.id);form.append(list);
        field.oninput=()=>{list.replaceChildren();for(const c of (G.WaffleNoteFields?.complete(project,doc,field.value)||[]).slice(0,24))list.append(new Option(c.label,c.expression));};
      }
      const rest=[];
      if(v.kind==="calculation"){
        first=at("Calculation sheet",v.documentId,documentId=>replace({...v,documentId},true),{options:project.documents.filter(d=>d.kind==="schematic").map(d=>[d.id,d.name])});
        const target=project.documents.find(d=>d.id===v.documentId), blocks=target?.items.filter(i=>i.calculation || i.kind==="calculation" || i.calc) || [];
        if(blocks.length) rest.push(at("Calculation",v.blockId,blockId=>replace({...v,blockId}),{options:[["unbound","Choose a calculation"],...blocks.map(i=>[i.id,i.text || i.name || i.id])]}));
        else rest.push(at("Calculation block ID",v.blockId==="unbound"?"":v.blockId,blockId=>replace({...v,blockId:blockId || "unbound"})));
        rest.push(at("Instance (optional)",v.instanceId || "",instanceId=>{const n={...v};if(instanceId)n.instanceId=instanceId;else delete n.instanceId;replace(n);}));
      }
      if(!rows)form.prepend(source,first,...rest);
    }
    // The to-do list: the items in the side list (done box, title, assignee · due), the selected item's fields beside it.
    let items=null;
    const dueText=due=>{const d=due&&new Date(due+"T00:00:00Z");return d&&!isNaN(d)?d.toLocaleDateString(undefined,{timeZone:"UTC"}):"";};
    const rowDetail=r=>[r.assignee || "No assignee",dueText(r.due)].filter(Boolean).join(" · ");
    // Removing an item selects and focuses the next one, else the one before it, else the + of the empty list.
    const removeRow=r=>{
      const rows=get()?.widget.state.rows||[],at=rows.findIndex(x=>x.id===r.id),next=rows[at+1]||rows[at-1];
      selectedRow=next?.id ?? null;focusAfter=next?.id ?? "add";
      write("Remove checklist row",n=>{n.rows=n.rows.filter(x=>x.id!==r.id);},true);
    };
    function choose(rowId){if(rowId===selectedRow)return;selectedRow=focusAfter=rowId;render();}
    function addItem(add){
      // A new item is named in place: Enter adds it, Escape or an empty name drops it.
      const row=K.row({title:"New item"});items.append(row);
      K.nameRow(row,{value:"New item",label:"Item"}).then(name=>{
        row.remove();
        if(!name){add.focus();return;}
        const rowId=id();selectedRow=focusAfter=rowId;
        write("Add checklist row",n=>n.rows.push({id:rowId,text:name,done:false}),true);
      });
    }
    function todo(item,s) {
      if(!s.rows.some(r=>r.id===selectedRow))selectedRow=s.rows[0]?.id ?? null;
      const add=K.iconButton("plus","Add item",{size:"sm",run:()=>addItem(add)});
      items=K.list(s.rows.map(r=>{
        const check=el("input",null,"ui-checkbox");check.type="checkbox";check.checked=W.checked(project,r)===true;check.disabled=W.checked(project,r)===null;
        check.setAttribute("aria-label",r.text);check.onclick=e=>e.stopPropagation();
        check.onchange=()=>{const live=get();focusAfter=r.id;try{h.edit(()=>W.setDone(project,live,r.id,check.checked),"Check to-do",r.threadId?[{fields:["review"]}]:[live]);}catch(e){say(e.message);}};
        const row=K.row({icon:check,title:r.text,detail:rowDetail(r),selected:r.id===selectedRow,menu:[{label:"Remove item",run:()=>removeRow(r)}]});
        row.dataset.rowId=r.id;
        // Space toggles the item's done box, as the box's own Space did on main; Enter and a click choose the item.
        row.addEventListener("keydown",e=>{if(e.target===row&&e.key===" "&&!check.disabled){e.preventDefault();check.click();}});
        return row;
      }),{label:"Items",onSelect:row=>choose(row.dataset.rowId)});
      items.classList.add("ui-manager-side-list");
      side.replaceChildren(K.section("Items",{quiet:true,actions:[add]},items));
      if(focusAfter){(focusAfter==="add"?add:items.querySelector(`[data-row-id="${focusAfter}"]`))?.focus();focusAfter=null;}
      const r=s.rows.find(x=>x.id===selectedRow);
      if(!r){detail.replaceChildren();return;}
      const title=()=>[items.querySelector(`[data-row-id="${r.id}"] .ui-row-title`),section.querySelector(".ui-section-title")];
      const prop=(k,v)=>write("Edit checklist row",n=>{const live=n.rows.find(x=>x.id===r.id);if(v==null||v===""&&k!=="text")delete live[k];else live[k]=v;if(k==="text")for(const t of title())if(t)t.textContent=v;});
      const itemInput=control("Item",r.text,v=>prop("text",v));
      const assigneeInput=control("Assignee",r.assignee,v=>prop("assignee",v),{max:128});
      const linkSelect=links(r.link,v=>prop("link",v));
      const rows=[K.propRow("Item",itemInput),K.propRow("Assignee",assigneeInput),K.propRow("Due",control("Due",r.due,v=>prop("due",v),{type:"date"})),K.propRow("Linked object",linkSelect)];
      const detachItem=G.WaffleMentions?.attachInput?.(itemInput,{host:h,project:()=>project,doc:()=>doc,onPick:picked=>{
        const refTarget=picked?.target || picked?.binding || picked;
        const nextLink=refTarget?.docId && refTarget?.itemId ? {docId:refTarget.docId,itemId:refTarget.itemId} : null;
        write("Edit checklist row",n=>{
          const live=n.rows.find(x=>x.id===r.id);
          live.text=itemInput.value;for(const t of title())if(t)t.textContent=itemInput.value;
          if(nextLink)live.link=nextLink;
        });
        if(nextLink){
          const val=JSON.stringify([nextLink.docId,nextLink.itemId]);
          if(![...linkSelect.options].some(o=>o.value===val))linkSelect.append(new Option(picked.label || nextLink.itemId,val));
          linkSelect.value=val;
        }
      }});
      if(detachItem)mentionCleanups.push(detachItem);
      const detachAssignee=G.WaffleMentions?.attachInput?.(assigneeInput,{host:h,project:()=>project,doc:()=>doc,kinds:["person"],onPick:()=>prop("assignee",assigneeInput.value)});
      if(detachAssignee)mentionCleanups.push(detachAssignee);
      // The Review thread row comes from the review package; its one button moves to the item's heading with the other
      // item commands: Open in Comments, as an icon, when the item has its thread, else Create Review thread.
      const thread=el("div"),actions=[];
      G.WaffleReviewNotes?.links(thread,{project,doc,item,row:r,closeDialog:close,refresh:schedule,
        input:(parent,label,value,fn,options)=>{const c=control(label,value,fn,options);parent.append(K.propRow(label,c));return c;},
        edit(fn){
          const live=get(),target=live?.widget.state.rows.find(v=>v.id===r.id);
          if(!target)throw Error("Checklist row unavailable.");
          // The row takes or drops its thread; a thread made here is a new record of project.review.
          h.edit(()=>fn(target),"Link Review thread",[{doc,items:[live]},{fields:["review"]}]);
        }});
      const linked=!!(r.threadId && G.WaffleReviewComments?.thread(project,r.threadId));
      for(const b of thread.querySelectorAll("button")){
        b.remove();
        actions.push(linked?K.iconButton("comment",b.textContent,{size:"sm",run:()=>b.click()}):K.button(b.textContent,{variant:"quiet",size:"sm",run:()=>b.click()}));
      }
      if(r.link){
        const target=find(h,r.link.docId,r.link.itemId);
        actions.push(K.iconButton("link",target?"Open linked object":"Linked object unavailable",{size:"sm",disabled:!target,run:()=>{
          dlg.close();h.selectDocument?.(r.link.docId);h.select?.([r.link.itemId]);}}));
      }
      actions.push(K.iconButton("delete","Remove item",{size:"sm",run:()=>removeRow(r)}));
      const section=K.section(r.text,{actions},...rows,...thread.childNodes);
      detail.replaceChildren(section);
    }
    // The simple table: the column titles head the columns; a row's remove glyph shows on hover, focus and touch. Its
    // preview (the widget's text, with fields and calculations resolved) is the table's foot row.
    function table(s) {
      const t=content,head=el("tr"),body=el("tbody"),thead=el("thead");
      for(const c of s.columns){const th=el("th");th.append(control("Column title",c.title,v=>write("Rename table column",n=>{n.columns.find(x=>x.id===c.id).title=v;})));head.append(th);}
      head.append(el("th"));thead.append(head);
      for(const [idx,r] of s.rows.entries()) {
        const tr=el("tr");
        for(const c of s.columns){const td=el("td");cell(td,r[W.keyFor(c.id)],(v,refresh)=>write("Edit table cell",n=>{n.rows.find(x=>x.id===r.id)[W.keyFor(c.id)]=v;},refresh),{rows:false});tr.append(td);}
        const td=el("td"),reveal=el("span",null,"ui-row-actions");reveal.dataset.reveal="";
        reveal.append(K.iconButton("delete","Remove row "+(idx+1),{size:"sm",run:()=>write("Remove table row",n=>{n.rows=n.rows.filter(x=>x.id!==r.id);},true)}));
        td.append(reveal);tr.append(td);body.append(tr);
      }
      t.append(thead,body);
    }
    function budget(s) {
      content.append(el("p","Parts with Power rail and Supply current or Output current rating parameters contribute automatically."));
      for(const r of s.sources) {
        const b=el("fieldset"),put=(k,v,repaint)=>write("Edit power budget",n=>{n.sources.find(x=>x.id===r.id)[k]=v;},repaint);
        input(b,"Rail",r.rail,v=>put("rail",v));input(b,"Current",r.use,v=>put("use",v),{options:[["load","Load"],["rating","Regulator rating"]]});
        cell(b,r.input,(v,refresh)=>put("input",v,refresh));b.append(button("Remove source",()=>write("Remove power source",n=>{n.sources=n.sources.filter(x=>x.id!==r.id);},true)));content.append(b);
      }
      content.append(button("Add source",()=>write("Add power source",n=>n.sources.push({id:id(),rail:"VDD",use:"load",input:{kind:"literal",text:"0 mA"}}),true)));
    }
    function render() {
      const item=get();if(!item){dlg.close();return;}
      if(item.widget.type==="table" && item.widget.state.tableVersion===1){open(itemId,h);return;}
      clearMentions();const {type,state:s}=item.widget;
      if(type==="todo"){todo(item,s);return;}
      content.replaceChildren();
      const put=(k,v,r=false)=>write("Edit "+(W.types[type] || "widget"),n=>{n[k]=v;},r);
      if(type==="table")table(s);
      else if(type==="power-budget")budget(s);
      else if(type==="pin-map"){
        const choices=[["","Choose a part"]];for(const d of project.documents.filter(d=>d.kind==="schematic"))for(const i of d.items.filter(i=>i.kind==="part"))choices.push([JSON.stringify([d.id,i.id]),d.name+" · "+i.ref]);
        input(content,"Part",s.part?JSON.stringify([s.part.docId,s.part.itemId]):"",v=>{const ref=v?JSON.parse(v):null;put("part",ref?{docId:ref[0],itemId:ref[1]}:null,true);},{options:choices});
      } else if(type==="calculator"){
        const presets=G.WaffleWidgetCatalogue.calculatorPresets;
        input(content,"Calculator",s.calculator,v=>write("Change calculator",n=>{Object.keys(n).forEach(k=>delete n[k]);n.calculator=v;},true),{options:presets});
        const spec=G.WaffleCalc?.list().find(c=>c.id===s.calculator);
        for(const f of spec?.inputs || []){if(f.key==="l")continue;input(content,f.label+(f.unit?" ("+f.unit+")":""),s[f.key] ?? f.default,v=>put(f.key,+v,true),{type:"number",numeric:{unit:f.unit || "",min:f.min,max:f.max,host:h,project,
            target:{scope:"item",documentId:doc.id,itemId,path:["widget","state",f.key]}}});}
      } else if(type==="bode"){
        input(content,"SPICE bench",s.bench,v=>put("bench",v,true),{options:[["","Active circuit"],...(project.simulation?.benches || []).map(b=>[b.id,b.name || b.id])]});
        input(content,"Probe net",s.probe,v=>put("probe",v,true));input(content,"Vertical axis",s.channel,v=>put("channel",v,true),{options:[["both","Magnitude and phase"],["db","Magnitude (dB)"],["phase","Phase (°)"]]});
      } else if(type==="link"){
        input(content,"Caption",s.caption,v=>put("caption",v));input(content,"Datasheet or URL",s.url,v=>put("url",v,true),{type:"url"});
        const go=button("Open link",async()=>{try{await W.openURL(get().widget.state.url);}catch(e){say(e.message);}});go.disabled=!W.safeURL(s.url);content.append(go);
      }
      const result=el("div",null,"sw-result");result.setAttribute("aria-live","polite");
      if(type==="table"){const foot=el("tfoot"),tr=el("tr"),td=el("td");td.colSpan=s.columns.length+1;td.append(result);tr.append(td);foot.append(tr);content.append(foot);}
      else content.append(result);
      const revision=h.revision(),ctx={host:h,revision,defs:h.defs(),dark:document.documentElement.dataset.theme==="dark"},runtime=G.WaffleSheetWidgetRuntime;
      const prepared=type.startsWith("ext.") && runtime.preparedView(project,doc,item,revision);
      Promise.resolve(prepared || runtime.prepare(project,doc,item,ctx)).then(view=>{
        if(!result.isConnected || revision!==h.revision())return;
        if(!view){setTimeout(()=>{if(result.isConnected)schedule();},G.WaffleExtensionWidgets.limits.interval);return;}
        if(type.startsWith("ext."))for(const r of view.rows){
          const label=r.cells.map(c=>c.text).join(" · ");if(!r.action){result.append(el("p",label));continue;}
          const send=async(event,action)=>{
            try{const live=get();if(live && h.revision()===revision && await runtime.interact(h,doc,live,{type:event.type,action,key:event.key}))schedule();
            }catch(e){say(e.message);}
          };
          let pointer="",key="";
          const b=button(label,ev=>{const kind=ev.detail===0?"key":["touch","pen"].includes(pointer)?"touch":"activate";
            send({type:kind,key:kind==="key"?key || "Enter":undefined},r.action);pointer="";key="";});
          b.onpointerdown=ev=>{pointer=ev.pointerType;};b.onkeydown=ev=>{if(ev.key==="Enter" || ev.key===" ")key=ev.key;};
          b.onfocus=()=>send({type:"focus"},r.action);result.append(b);
        }else if(type!=="link") {const out=el("pre",view.fallback.text);result.append(out);}
      }).catch(e=>{if(result.isConnected)say(e.message);});
    }
    function close(){if(dlg?.open)dlg.close();else cleanup();}
    const offChange=h.on?.("change",schedule);
    const off=h.on?.("document",()=>{if(h.project()!==project || h.doc().id!==doc.id)close();});
    // The same project shown again (a secondary window's refresh after each edit) keeps the dialog on it; another closes it.
    const offProject=h.on?.("replace",detail=>{if(detail?.sameProject && h.doc()?.id===doc.id){project=h.project();doc=h.doc();}else close();});
    function cleanup(){detached=true;cancelAnimationFrame(frame);clearMentions();offChange?.();off?.();offProject?.();if(session?.dialog===dlg)session=null;}
    // A body that can grow (a list, a table, sources, an extension's rows) takes the banded frame; the others are plain.
    const grows=["todo","table","power-budget"].includes(widgetType)||widgetType.startsWith("ext."),isTable=widgetType==="table";
    const toolbar=isTable?[K.button("Add row",{variant:"quiet",run:()=>write("Add table row",n=>n.rows.push({id:id()}),true)}),
      K.button("Add column",{variant:"quiet",run:()=>write("Add table column",n=>n.columns.push({id:"c"+id().replace(/-/g,"").slice(0,32),title:"Column "+(n.columns.length+1)}),true)}),
      "->",...(tablesEnabled()?[K.button("Upgrade to full table",{variant:"quiet",run:async()=>{
        try{
          const live=get();
          if(!tablesEnabled() || !live || h.doc().id!==doc.id || h.folderProject?.()?.canEdit?.(doc.id)===false)return;
          const available=G.WaffleProjectSession.capture(h,{document:true,revision:true});
          await G.WaffleLazy.need("WaffleButterEditor");
          if(!available() || !dlg.open || !tablesEnabled() || get()!==live)return;
          // The full table opens in the table editor when it is shown here (render): at once, or in a secondary
          // window with the refresh that brings the owner's upgrade.
          await G.WaffleButterEditor.apply("butter.tables.upgrade",{documentId:doc.id,itemId});
        }catch(error){say(error.message);}
      }})]:[])]:undefined;
    dlg=G.WaffleShell.dialog({title:isTable?"Edit table":W.types[widgetType] || found.text,className:"sw-editor",frame:grows?"banded":"plain",size:isTable?"large":"medium",
      labelWidth:widgetType==="todo"?96:undefined,toolbar,body:[content],status,onClose:cleanup,
      actions:[{label:"Close",role:"primary",default:false,focus:true,run:async()=>{const ui=G.WaffleNumericFields;if(ui?.pending(dlg) && !await ui.flush(dlg))return false;}}]});
    session={dialog:dlg,close};render();
    Promise.all(["WaffleCalc","WaffleNoteFields","WaffleReviewCommentsUI","WaffleReviewNotes","WaffleMentions"].filter(n=>G.WaffleLazy.modules().includes(n) && !G[n] &&
      (found.widget.type==="calculator"?n==="WaffleCalc":found.widget.type==="todo"?["WaffleReviewCommentsUI","WaffleReviewNotes","WaffleMentions"].includes(n):n==="WaffleNoteFields")).map(n=>G.WaffleLazy.need(n))).then(schedule);
    return true;
  }
  return Object.freeze({open});
})();
