"use strict";

globalThis.WaffleConnectionPreview = (() => {
  const G=globalThis, H=G.WaffleHierarchy, C=G.WaffleNavCommon, S=G.WaffleSheetConnections, T=G.WaffleConnectionThumbnails;
  const hover=G.WaffleCanvasHover;
  const DWELL=300, LEAVE=180, PAGE=8, POWER=3, LARGE=60000;
  let host, prepared, preparation;
  let card, pinned, focusEntry=null, occurrence=null, pendingProbe=null, flash, pendingHover;
  let chooser=false;
  const visible=()=>document.visibilityState!=="hidden" && G.WafflePower?.visible?.()!==false;
  const efficient=()=>!!G.WafflePower?.efficient?.();
  const sameGeneration=p=>p && p.project===host.project() && p.rev===host.revision();
  const current=()=>sameGeneration(prepared) && !host.drag?.()?.before ? prepared : null;
  // A hover that dwells on a connector asks for its connections, in Efficiency mode too; only a very
  // large project there waits for an explicit Load, since its compile is the costly part.
  const sheetItems=p=>p.documents.reduce((n,d)=>n+(d.kind==="schematic" ? d.items.length : 0),0);
  const manual=()=>efficient() && sheetItems(host.project())>LARGE;
  function cancelPreparation() {
    preparation?.controller.abort();
    preparation=null;
  }
  // The design worker shares the committed topology with Navigator and live ERC.
  async function prepare(explicit=false) {
    if (!host || !visible() || host.drag?.()?.before) return null;
    const ready=current();
    if (ready) return ready;
    if (sameGeneration(preparation)) return preparation.promise;
    // The warm-up waits for a schematic with something on it: a blank project starts no design worker.
    if (!explicit && (efficient() || !host.panes().some(p=>host.docById(p.docId)?.kind==="schematic") ||
        !host.project().documents.some(d=>d.kind==="schematic" && d.items?.length))) return null;
    cancelPreparation();
    const project=host.project(), controller=new AbortController(), {signal}=controller;
    const request=preparation={project,rev:host.revision(),controller,promise:null};
    const isCurrent=()=>preparation===request && sameGeneration(request) && visible() && !host.drag?.()?.before;
    const worker=G.WaffleDesignWorker || G.WaffleLazy.need("WaffleDesignWorker");
    request.promise=Promise.resolve(worker).then(service=>service.run(host,"schematic-connections",{},{signal,isCurrent})).then(ready=>{
      if (!ready || !isCurrent()) return null;
      const partial=host.folderProject?.()?.completeFor("schematic-connections")===false;
      prepared={project,rev:request.rev,partial};
      updateLists();
      return prepared;
    }).catch(error=>{
      // The worker also cancels when the journal commits a record without an editor revision (a camera or
      // browsing record). Nothing else announces that, so a request that is still wanted starts again.
      if (error?.name==="AbortError" && isCurrent()) {preparation=null; return prepare(explicit);}
      if (explicit && isCurrent() && error?.name!=="AbortError") host.info(error.message || String(error));
      return null;
    }).finally(()=>{if (preparation===request) preparation=null;});
    return request.promise;
  }
  async function read(args, signal) {
    const generation=current() || await prepare(true);
    if (!generation || generation!==current() || signal?.aborted) return null;
    return G.WaffleDesignWorker.run(host,"schematic-connections",args,{signal,isCurrent:()=>generation===current()});
  }
  function bind(targets) {return targets.map(t=>S.bindTarget(host,t)).filter(Boolean);}
  async function connectionsFor(net, docId) {
    const result=await read({net,docId});
    return result && bind(result);
  }
  async function lookup(target, signal) {
    const result=await read({target},signal);
    return result && {...result, source:S.bindTarget(host,result.source), targets:bind(result.targets),
      destination:S.bindTarget(host,result.destination)};
  }
  function setOccurrence(next) {
    const changed = occurrence?.docId !== next?.docId || occurrence?.instanceId !== next?.instanceId;
    occurrence = next;
    if (changed) G.WaffleNetsTable?.schedule();
    return changed;
  }
  function activateInstance(docId,instanceId) {
    const changed = setOccurrence(instanceId ? {docId,instanceId} : null);
    updateLists();
    if (changed && host?.highlight?.()) host.invalidate();
  }
  const location=()=>({occurrence,entry:focusEntry});
  function restoreLocation(l) {setOccurrence(l?.occurrence || null); focusEntry=l?.entry || null;}
  function setTarget(t) {
    setOccurrence(t.instance ? {docId:t.doc.id,instanceId:t.instance.id} : null);
    focusEntry=t.entry ? {docId:t.doc.id,itemId:t.item.id,entryId:t.entry.id} : null;
  }
  function describe(t) {
    const dir=t.kind==="port" || t.kind==="entry" || t.kind==="offsheet" && t.io!=="unspecified";
    return (S.labels[t.kind] || "Wire") + (t.name ? " " +t.name : "") + (dir ? " · "+t.io : "");
  }
  const sheetName=t=>t.doc.name+(t.instance?.suffix ? " · "+t.instance.suffix.slice(1) : t.instance?.repeated ? " · "+t.instance.label : "");
  function sourceOf(hit) {
    if (hit?.doc.kind!=="schematic" || !hit.item) return null;
    const item=hit.item;
    const entry=item.kind==="sheetsymbol" ? G.WaffleSchObjects.entryAt(item,hit.point,5/hit.pane.view.scale()) : null;
    const kind=entry ? "entry" : H.sourceType(item);
    return kind ? {doc:hit.doc,item,entry,kind,name:entry?.name ?? item.text,io:S.direction(entry || item),pane:hit.pane} : null;
  }
  const sameSource=(a,b)=>a && b && a.pane.canvas===b.pane.canvas && a.doc===b.doc && a.item===b.item && a.entry===b.entry;
  const cameraChanged=(a,b)=>a.cx!==b.cx || a.cy!==b.cy || a.scale!==b.scale || a.rotation!==b.rotation || a.flipped!==b.flipped;
  function targetOf(view, brief=view===card) {
    const {t}=view, instanceId=occurrence?.docId===t.doc.id ? occurrence.instanceId : null;
    return {docId:t.doc.id,itemId:t.item.id,entryId:t.entry?.id,instanceId,
      power:t.kind==="power",direct:view.direct,brief,limit:t.kind==="power" ? POWER : PAGE};
  }
  function requestRows(view, target, key, offset=0) {
    const generation=current();
    if (!generation) {prepare(true); return;}
    if (view.request?.key===key && view.request.generation===generation && view.request.offset===offset) return;
    view.request?.controller.abort();
    const controller=new AbortController(), request=view.request={key,generation,offset,controller};
    const fresh=()=>view.request===request && current()===generation && view.root.isConnected;
    lookup({...target,offset},controller.signal).then(result=>{
      if (!fresh()) return;
      view.request=null;
      if (!result?.source) return;
      if (offset && view.result) result.targets=[...view.result.targets,...result.targets];
      view.result=result; view.generation=generation; view.key=key;
      if (view===card && view.awaitDirect) {
        view.awaitDirect=false;
        if (result.destination && (!target.power || result.count===1)) {jump(result.destination);return;}
      }
      render(view);
      if (offset) view.body.querySelectorAll(".sheet-connection-target")[offset]?.focus();
      else if (view===card && chooser && !view.root.contains(document.activeElement)) view.root.querySelector("button")?.focus({preventScroll:true});
    }).catch(error=>{
      if (!fresh()) return;
      view.request=null;
      if (error?.name!=="AbortError") host.info(error.message || String(error));
    });
  }
  function screenBox(t,pane) {
    const r=pane.canvas.getBoundingClientRect(), b=T.bounds(t);
    const a=pane.view.worldToScreen(b.slice(0,2)), z=pane.view.worldToScreen(b.slice(2));
    return [r.left+Math.min(a[0],z[0]),r.top+Math.min(a[1],z[1]),r.left+Math.max(a[0],z[0]),r.top+Math.max(a[1],z[1])];
  }
  function clearFlash() {if (flash) {clearTimeout(flash.timer); flash.node.remove(); flash=null;}}
  function placeFlash() {
    if (!flash) return;
    const pane=host.panes().find(p=>p.docId===flash.target.doc.id);
    if (!pane) {clearFlash(); return;}
    const [x,y,right,bottom]=screenBox(flash.target,pane);
    // The flash belongs to its pane's canvas: it joins that canvas's layer and is cut to the canvas, so it
    // never draws over panels beside it or menus over it (shell/ui/owner-layer.js).
    const layer=G.WaffleLayer;layer.attach(flash.node,pane.canvas);
    Object.assign(flash.node.style,{width:(right-x+8)+"px",height:(bottom-y+8)+"px"});
    layer.at(flash.node,x-4,y-4);layer.clip(flash.node,pane.canvas);
  }
  function flashTarget(t) {
    clearFlash();
    const node=C.el("div",null,"sheet-connection-flash"); node.setAttribute("aria-hidden","true");
    flash={target:t,node,timer:setTimeout(clearFlash,740)}; placeFlash();
  }
  function jump(t) {
    if (!host || host.docById(t.doc.id)!==t.doc || !t.doc.items.includes(t.item)) return false;
    close();
    return G.WaffleCamera.jump(t.doc.id,()=>{
      setTarget(t); host.select([t.item.id]); host.zoomTo(C.grow(T.bounds(t),3));
      host.canvas().focus({preventScroll:true}); flashTarget(t);
    });
  }
  // With an inactive split pane, cross-probing keeps its focus on the board.
  function probe(targets,net,keyboard) {
    if (!targets.length) return false;
    const pane=host.panes().find(p=>host.docById(p.docId)?.kind==="schematic");
    const t=targets.find(t=>t.doc.id===pane?.docId) || targets[0];
    if (!pane || pane.active) {
      const ok=jump(t);
      if (ok) host.setHighlight(net, G.WaffleCrossProbe?.compiledHighlightScope?.(host.project(), host.defs(), net) ?? null);
      return ok;
    }
    const ok=G.WaffleCrossProbe?.go({docId:t.doc.id,ids:[t.item.id],net,box:C.grow(T.bounds(t),3),label:describe(t),kind:"net",...(t.instance ? {instanceId:t.instance.id} : {})},keyboard) ?? false;
    if (ok) {if (t.instance) activateInstance(t.doc.id, t.instance.id); pendingProbe=t; flashTarget(t);}
    return ok;
  }
  function stopList(view) {view?.abort?.abort(); view?.observer?.disconnect();}
  function cancelHover() {pendingHover?.controller.abort(); pendingHover=null;}
  function close() {
    cancelHover();
    hover.cancel("connection"); hover.release("connection"); chooser=false;
    if (!card) return;
    const {root}=card; card.request?.controller.abort(); stopList(card); card=null;
    const focused=root.contains(document.activeElement);
    root.remove(); if (focused) host.canvas()?.focus({preventScroll:true});
  }
  function settleLeave() {
    cancelHover();
    hover.cancel("connection");
    if (card && !chooser && !card.root.contains(document.activeElement)) hover.leave("connection",LEAVE,close);
  }
  function position(view) {
    const {root,t}=view, area=t.pane.canvas.getBoundingClientRect();
    const [x,y,r,b]=screenBox(t,t.pane), w=root.offsetWidth,h=root.offsetHeight, gap=9, margin=4;
    const top=margin+parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--window-caption-height"))||margin; // below the title bar
    const box={left:margin, top, right:innerWidth-margin, bottom:innerHeight-margin};
    const anchor={left:x, top:y, right:r, bottom:b};
    const spec={gap, order:["right", "left", "bottom", "top"], ranks:["start"]};
    const inside=rect=>rect.left>=area.left && rect.right<=area.right && rect.top>=area.top && rect.bottom<=area.bottom;
    const p=hover.firstFit(anchor, w, h, box, {...spec, clear:inside}) || hover.firstFit(anchor, w, h, box, spec);
    if (!p) {close(); return;}
    root.style.left=p.left+"px"; root.style.top=p.top+"px";
    view.rect=[p.left, p.top, p.left+w, p.top+h];
  }
  function targetRow(view,t) {
    const row=C.button(null,()=>jump(t),"sheet-connection-target ui-button");
    row.dataset.doc=t.doc.id; row.dataset.item=t.item.id; row.dataset.instance=t.instance.id;
    if (t.entry) row.dataset.entry=t.entry.id;
    const thumbnail=C.el("canvas"); thumbnail.setAttribute("aria-hidden","true");
    const text=C.el("span",null,"sheet-connection-caption"); text.append(C.el("strong",sheetName(t)),C.el("small",describe(t)));
    row.append(thumbnail,text); view.targets.set(thumbnail,t);
    return row;
  }
  function thumbnails(view) {
    const signal=view.abort.signal;
    if (!view.root.isConnected) return;
    if (typeof IntersectionObserver==="undefined") {for (const [node,t] of view.targets) T.request(host,node,t,signal); return;}
    view.observer=new IntersectionObserver(entries=>{
      if (signal.aborted) return;
      for (const e of entries) if (e.isIntersecting) {
        view.observer.unobserve(e.target); T.request(host,e.target,view.targets.get(e.target),signal);
      }
    });
    for (const n of view.targets.keys()) view.observer.observe(n);
  }
  function render(view) {
    stopList(view); view.abort=new AbortController(); view.targets=new Map();
    const {body,t}=view, target=targetOf(view), key=JSON.stringify(target);
    const res=view.generation===current() && view.key===key ? view.result : null;
    const oldTop=body.scrollTop; body.replaceChildren();
    if (!res) {
      body.append(C.el("p","Waiting for sheet connections…","sheet-connection-summary"));
      if (view===card && !chooser && !current() && manual()) body.append(C.button("Load connections",()=>prepare(true),"sheet-connection-more ui-button"));
      else requestRows(view,target,key);
    } else {
      if (t.kind==="power") body.append(C.el("p",t.name+": "+res.count+" "+(res.count===1?"connection":"connections")+" on "+res.sheets+" "+(res.sheets===1?"sheet":"sheets"),"sheet-connection-summary"));
      if (prepared?.partial) body.append(C.el("p","Showing connections on loaded sheets","sheet-connection-summary"));
      else if (!res.otherSheet) body.append(C.el("p","Not connected to any other sheet","sheet-connection-summary"));
      if (res.count && t.kind!=="power") body.append(C.el("p",res.listCount+" "+(res.listCount===1?"connection":"connections"),"sheet-connection-summary"));
      for (const dest of res.targets) body.append(targetRow(view,dest));
      if (t.kind!=="power" && res.listCount>res.targets.length) body.append(C.button("Show more connections ("+(res.listCount-res.targets.length)+")",()=>{
        requestRows(view,target,key,res.targets.length);
      },"sheet-connection-more ui-button"));
      for (const msg of res.ignored) body.append(C.el("p",msg,"sheet-connection-reason"));
    }
    body.scrollTop=oldTop; thumbnails(view);
    if (view===card) position(view);
  }
  function updateLists() {
    if (card) render(card);
    if (card && chooser && !card.root.contains(document.activeElement)) card.root.querySelector("button")?.focus({preventScroll:true});
    if (pinned?.root.isConnected) render(pinned); else {pinned?.request?.controller.abort(); stopList(pinned); pinned=null;}
  }
  function open(t,direct=false,explicit=direct) {
    if (explicit) hover.dismiss();
    close();
    function present(result) {
      chooser=explicit;
      const root=C.el("section",null,"ui-tooltip is-card sheet-connection-card"), title=C.el("h3",describe(t),"sheet-connection-title");
      root.setAttribute("role","region"); root.setAttribute("aria-label","Connections for "+describe(t));
      const body=C.el("div",null,"sheet-connection-list"); root.append(title,body); document.body.append(root);
      root.addEventListener("pointerenter",()=>hover.stay("connection")); root.addEventListener("pointerleave",settleLeave);
      root.addEventListener("focusout",e=>{
        if (!root.contains(e.relatedTarget) && !root.matches(":hover")) hover.leave("connection",LEAVE,close);
      });
      card={root,body,t,direct,camera:t.pane.view.camera()};
      if (result) Object.assign(card,{result,generation:current(),key:JSON.stringify(targetOf(card))});
      render(card);
      if (direct) root.querySelector("button")?.focus({preventScroll:true});
      return !!card;
    }
    if (explicit) present();
    else if (manual() && !current()) hover.show("connection",t.pane.canvas,() => present());
    else {
      const scope=hover.locate(t.pane.canvas);
      if (!scope) return;
      const controller=new AbortController(), intent=pendingHover={t,controller};
      lookup(targetOf({t,direct},true),controller.signal).then(result=>{
        if (pendingHover!==intent) return;
        pendingHover=null;
        if (result?.source && hover.valid(scope)) hover.show("connection",t.pane.canvas,() => present(result));
      }).catch(()=>{if (pendingHover===intent) pendingHover=null;});
    }
  }
  function direct(hit) {
    const t=sourceOf(hit); if (!t) return false;
    open(t,true);
    if (card) card.awaitDirect=true;
    return true;
  }
  function properties(panel,doc,item) {
    if (!item || doc.kind!=="schematic") return;
    pinned?.request?.controller.abort(); stopList(pinned); pinned=null;
    const existing=panel.querySelector(".sheet-connection-properties"); existing?.remove();
    let entry=null;
    if (item.kind==="sheetsymbol") {
      if (!item.entries?.length) return;
      entry=item.entries.find(e=>e.id===focusEntry?.entryId && item.id===focusEntry.itemId && doc.id===focusEntry.docId) || item.entries[0];
    }
    const kind=entry ? "entry" : H.sourceType(item);
    if (!kind) return;
    const root=host.ui.section(panel,"Connects to"); root.classList.add("sheet-connection-properties");
    if (entry && item.entries.length>1) {
      const select=C.el("select"); select.setAttribute("aria-label","Sheet entry for connections");
      for (const e of item.entries) select.add(new Option(e.name,e.id));
      select.value=entry.id;
      select.onchange=()=>{focusEntry={docId:doc.id,itemId:item.id,entryId:select.value}; properties(panel,doc,item); panel.querySelector(".sheet-connection-properties select")?.focus();};
      root.append(select);
    }
    const body=C.el("div",null,"sheet-connection-list");
    root.append(body);
    pinned={root,body,t:{doc,item,entry,kind,name:entry?.name ?? item.text}};
    render(pinned);
  }
  function refreshProperties() {
    const [id,...rest]=host.selection(), d=host.doc();
    if (id && !rest.length && d.kind==="schematic") properties(document.getElementById("inspector"),d,d.items.find(i=>i.id===id));
  }
  function attach(h) {
    if (host===h) return;
    host=h;
    hover.register("connection",{
      hide:close, contains:target=>card?.root.contains(target),
      over:(_canvas,_x,_y,hit)=>sourceOf(hit), reset:cancelHover
    });
    const paneAt=e=>e.target?.tagName==="CANVAS" && e.target.closest("#editor-panes") && h.panes().find(p=>p.canvas===e.target && h.docById(p.docId)?.kind==="schematic");
    // macOS Chromium sends contextmenu for Control+primary click, without a
    // click/dblclick. Finish a matching pair after the editor releases the drag.
    let lastControl=null, pendingControl=null, completedControl=null;
    const near=(a,e)=>a && a.canvas===e.target && Math.hypot(a.x-e.clientX,a.y-e.clientY)<5;
    document.addEventListener("contextmenu",e=>{
      if (!e.ctrlKey || e.button!==0 || h.tool()!=="select" || !paneAt(e)) return;
      const hit=h.hit(e.target,e.clientX,e.clientY), t=sourceOf(hit);
      if (!t) {lastControl=null;return;}
      const rec={canvas:e.target,x:e.clientX,y:e.clientY,at:performance.now(),hit,t};
      if (near(lastControl,e) && rec.at-lastControl.at<500 && sameSource(lastControl.t,t)) {pendingControl=rec;lastControl=null;}
      else lastControl=rec;
      e.preventDefault();
    },true);
    document.addEventListener("pointerup",e=>{
      const rec=pendingControl;pendingControl=null;
      if (near(rec,e) && e.ctrlKey && !h.drag?.()?.before) {completedControl=rec;direct(rec.hit);}
    });
    document.addEventListener("dblclick",e=>{
      if (e.ctrlKey && near(completedControl,e) && performance.now()-completedControl.at<200) {completedControl=null;e.preventDefault();}
    },true);
    document.addEventListener("pointermove",e=>{
      if (card && (card.root.contains(e.target) || C.inside([e.clientX,e.clientY],card.rect))) {hover.stay("connection"); return;}
      const pane=paneAt(e);
      if (e.pointerType==="touch" || e.buttons || h.tool()!=="select" || h.drag() || !pane) {settleLeave(); return;}
      if (chooser || card?.root.contains(document.activeElement)) return;
      const canvas=e.target, x=e.clientX, y=e.clientY;
      if (pendingHover && sameSource(pendingHover.t,sourceOf(h.hit(canvas,x,y)))) return;
      if (card) {
        const t=sourceOf(h.hit(canvas,x,y));
        if (sameSource(card.t,t)) {hover.stay("connection"); return;}
        if (!t) {settleLeave(); return;}
      }
      const pendingPoint=hover.pending("connection");
      if (pendingPoint?.canvas===canvas && Math.hypot(x-pendingPoint.x,y-pendingPoint.y)<4) return;
      // A sweep over thousands of objects needs no hit tests or thumbnail work.
      close();
      hover.queue("connection",canvas,DWELL,{canvas,x,y},()=>{
        const t=sourceOf(h.hit(canvas,x,y));
        if (t && hover.preferred("connection",canvas,x,y)) open(t);
      });
    },{passive:true});
    document.addEventListener("pointerout",e=>{if (paneAt(e) && !card?.root.contains(e.relatedTarget)) settleLeave();},{passive:true});
    document.addEventListener("pointerdown",e=>{
      if (card?.root.contains(e.target)) return;
      close();
      if (e.button===0 && paneAt(e) && h.tool()==="select") {
        const t=sourceOf(h.hit(e.target,e.clientX,e.clientY));
        if (t?.entry) {focusEntry={docId:t.doc.id,itemId:t.item.id,entryId:t.entry.id}; queueMicrotask(()=>{if(pinned?.t.item===t.item && pinned.t.entry!==t.entry)refreshProperties();});}
      }
    },{capture:true,passive:true});
    document.addEventListener("keydown",e=>{
      if (e.key==="Tab" && !e.shiftKey && card && e.target===card.t.pane.canvas) {
        const first=card.root.querySelector("button"); if (first) {e.preventDefault();first.focus({preventScroll:true});return;}
      }
      if (e.key==="Escape" && chooser && !e.defaultPrevented && !e.isComposing) {e.preventDefault(); e.stopPropagation(); close();}
    },true);
    document.addEventListener("wheel",e=>{if (chooser && !card?.root.contains(e.target)) close();},{capture:true,passive:true});
    document.addEventListener("waffle-canvas-hold",e=>{
      const detail=e.detail, canvas=detail?.canvas || e.target;
      if (e.defaultPrevented || !canvas?.closest?.("#editor-panes") || !Number.isFinite(detail?.clientX) || !Number.isFinite(detail?.clientY)) return;
      const t=sourceOf(h.hit(canvas,detail.clientX,detail.clientY));
      if (t) {e.preventDefault();open(t,false,true);}
    });
    h.on("document",()=>{
      close(); occurrence=null;
      if (pendingProbe?.doc===h.doc()) {setTarget(pendingProbe);pendingProbe=null;refreshProperties();}
      prepare();
    });
    h.on("panes",()=>{close(); prepare();});
    h.on("folder-owner",()=>{close(); cancelPreparation(); prepared=null; updateLists(); prepare();});
    h.on("replace",()=>{close(); clearFlash(); cancelPreparation(); prepared=pinned=focusEntry=occurrence=pendingProbe=null; T.reset();});
    h.on("change",()=>{close(); cancelPreparation(); if (!current()) {updateLists(); prepare(!!pinned?.root.isConnected);} });
    h.on("move-end",()=>{if (!current()) prepare(!!pinned?.root.isConnected);});
    h.on("frame",()=>{
      if (flash) placeFlash();
      if (card && chooser) {
        const cam=card.t.pane.view.camera(), old=card.camera;
        if (cameraChanged(cam,old)) {card.camera=cam;position(card);}
      }
    });
    G.addEventListener("resize",close);
    G.addEventListener("blur",close);
    G.addEventListener("atrium-theme",()=>{T.reset();updateLists();});
    document.addEventListener("visibilitychange",()=>{if (visible()) prepare(); else {close();cancelPreparation();}});
    G.WafflePower?.onChange?.(()=>{if (efficient()) cancelPreparation(); if (visible()) prepare();});
    refreshProperties(); prepare();
  }
  if (G.document?.createElement) C.ready(attach);
  return {current, lookup, connectionsFor, sourceOf, jump, direct, probe, properties, activateInstance, location, restoreLocation};
})();
