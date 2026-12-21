"use strict";
// Mounted by existing field editors and query inputs. A suggestion never changes the
// editor's text automatically. One explicit parameter edit goes through normal Undo.
globalThis.WaffleQueryFieldUI=(()=>{
  const G=globalThis,F=G.WaffleQueryFields;
  const states=new WeakMap();
  let serial=0,activeClose=null;
  function uiButton(doc,label,{variant="secondary",size="sm",ariaLabel,run}={}) {
    if(G.WaffleUI?.nativeButton)return G.WaffleUI.nativeButton(label,null,null,null,{variant,size,ariaLabel,run});
    const b=doc.createElement("button");
    b.type="button";b.className="ui-button";b.textContent=label;
    if(variant)b.dataset.variant=variant;
    if(size)b.dataset.size=size;
    if(ariaLabel)b.setAttribute("aria-label",ariaLabel);
    if(run)b.addEventListener("click",run);
    return b;
  }
  function positionPopover(panel,node,doc) {
    const rect=node.getBoundingClientRect?.(),view=doc.defaultView;
    if(!rect||!view)return;
    const caption=parseFloat(view.getComputedStyle(doc.documentElement).getPropertyValue("--window-caption-height")) || 0;
    const margin=8,pr=panel.getBoundingClientRect(),vw=view.innerWidth || 1200,vh=view.innerHeight || 800;
    const left=Math.max(margin,Math.min(rect.left,vw-pr.width-margin));
    const below=rect.bottom+4;
    const top=below+pr.height<=vh-margin ? Math.max(caption+margin,below) : Math.max(caption+margin,rect.top-pr.height-4);
    panel.style.left=Math.round(left)+"px";
    panel.style.top=Math.round(top)+"px";
  }
  function editor(node,field,{project,host=G.WaffleNavHost,changed,edit}={}) {
    activeClose?.(false);
    const d=node.ownerDocument,owner=typeof project==="function"?project():project,current=host&&G.WaffleProjectSession.capture(host);
    const panel=d.createElement("div"),row=d.createElement("label"),caption=d.createElement("span"),
      input=d.createElement("input"),status=d.createElement("div"),actions=d.createElement("div");
    panel.className="ui-popover query-field-declaration";
    panel.setAttribute("role","group");
    const scope=field.owner?.scope || "project";
    const title=(scope==="library"?"Library":scope==="placement"?"Component":"Project")+" parameter "+field.label+" unit";
    panel.setAttribute("aria-label","Declare unit");
    row.className="ui-prop-row";row.dataset.stacked="";
    caption.textContent=title;
    input.type="text";input.className="ui-field";input.maxLength=48;input.value=field.unit || "";input.autocomplete="off";
    row.append(caption,input);
    status.className="ui-status-line query-field-declaration-status";status.dataset.tone="danger";
    status.setAttribute("role","status");status.hidden=true;
    actions.className="query-field-declaration-actions";
    const ac=new AbortController();
    const close=(restoreFocus=true)=>{
      ac.abort();
      if(activeClose===close)activeClose=null;
      panel.remove();
      if(restoreFocus && node.isConnected)node.focus();
    };
    activeClose=close;
    const save=uiButton(d,"Save unit",{variant:"primary",size:"sm",run:()=>{
      try {
        // The unit belongs to the editor's project, as it was when the editor opened: same session, same draft.
        if(typeof project==="function" && project()!==owner || current && (host.project()!==owner || !current()))throw Error("This project has changed.");
        if(owner?.readOnly || owner?.atriumCompat?.readOnly)throw Error("This parameter is read-only.");
        const unit=input.value.trim();
        if(!unit || !G.WaffleCalculationCore.units(unit==="m"?"metre":unit))throw Error("Enter a recognized unit.");
        if(!edit && !host?.edit)throw Error("Open an editable project to declare this unit.");
        const write=()=>F.declare(owner,field,unit);
        // The unit is stored with the parameter's owner: the project, a library definition or a placed object.
        const at=field.owner,touched=at?.scope==="project"?[{fields:["parameters"]}]:at?.scope==="library"?[{library:[at.definitionId]}]:
          [{doc:owner.documents?.find(d=>d.id===at?.documentId),items:[at?.itemId]}];
        const accepted=edit?edit(write,"Declare parameter unit",touched):host.edit(write,"Declare parameter unit",touched);
        if(accepted===false)throw Error("This parameter is read-only.");
        close(true);changed?.();
      } catch(e) {
        status.textContent=e.message;status.hidden=false;
        input.setAttribute("aria-invalid","true");input.focus();
      }
    }});
    const cancel=uiButton(d,"Cancel",{variant:"secondary",size:"sm",run:()=>close(true)});
    actions.append(cancel,save);
    input.addEventListener("input",()=>{input.removeAttribute("aria-invalid");status.textContent="";status.hidden=true;});
    input.addEventListener("keydown",e=>{
      if(e.key==="Escape" || e.key==="Enter"){e.preventDefault();e.stopPropagation();if(e.key==="Escape")close(true);else save.click();}
    });
    panel.append(row,status,actions);
    (d.body || node.parentNode).append(panel);
    positionPopover(panel,node,d);
    d.addEventListener("pointerdown",e=>{if(!panel.contains(e.target) && !node.contains(e.target))close(false);},{capture:true,signal:ac.signal});
    d.defaultView?.addEventListener("resize",()=>positionPopover(panel,node,d),{signal:ac.signal});
    input.focus();
    return Object.assign(panel,{close});
  }
  function attach(input,options={}) {
    if(states.has(input))return states.get(input);
    const doc=input.ownerDocument,other=input.getAttribute("aria-describedby"),box=doc.createElement("span"),ghost=doc.createElement("span"),
      actions=doc.createElement("span");
    box.className="query-field-assist";box.hidden=true;ghost.id="query-field-hint-"+(++serial);
    ghost.className="query-field-ghost";ghost.setAttribute("role","status");ghost.setAttribute("aria-live","polite");
    actions.className="query-field-assist-actions";
    input.setAttribute("aria-describedby",[other,ghost.id].filter(Boolean).join(" "));box.append(ghost,actions);input.after(box);
    const project=()=>typeof options.project==="function"?options.project():options.project || options.host?.project?.();
    let pane,context,latest;
    function update(compiled={},extra) {
      latest=compiled;context=extra || (typeof options.context==="function"?options.context():options.context) || {};
      if(pane?.isConnected)return;
      const messages=[],ownerProject=project();
      actions.replaceChildren();
      function replaceButton(label,replacement,span) {
        const original=input.value,[a,b]=span || [];
        if(typeof replacement!=="string" || replacement.length>256 || !Number.isInteger(a) || !Number.isInteger(b) || a<0 || b<a || b>original.length)return;
        actions.append(uiButton(doc,label,{variant:"secondary",size:"sm",run:()=>{
          if(input.value!==original)return;
          input.focus();input.setRangeText(replacement,a,b,"end");
          input.dispatchEvent(new (doc.defaultView.Event)("input",{bubbles:true}));
        }}));
      }
      for(const hint of (compiled.hints || []).slice(0,12)) {
        if(hint.code==="case-alternative") {
          replaceButton(String(hint.label || "Use "+hint.replacement),hint.replacement,hint.span);continue;
        }
        const raw=typeof hint.field==="object"?hint.field.id:hint.field;
        if(typeof raw!=="string")continue;
        const owner=hint.owner && typeof hint.owner==="object"?hint.owner:null;
        const item=owner?.itemId && ownerProject?.documents?.find(d=>d.id===owner.documentId)?.items?.find(i=>i.id===owner.itemId);
        const field=F.describe(ownerProject,{...(ownerProject?.library?{definitions:ownerProject.library}:{}),
          ...context,...(owner || {}),...(item?{item}:{}),...(hint.context || {}),field:raw});
        if(field.type==="unavailable")continue;
        if(hint.code==="inferred-unit") {
          const u=hint.unit || field.unit;
          if(u){messages.push(field.label+" uses "+u);ghost.dataset.unit=u;}
        } else if(hint.code==="declare-unit" && field.type==="undeclared" && field.owner) {
          const fix=uiButton(doc,"Declare unit…",{variant:"secondary",size:"sm",ariaLabel:"Declare unit for "+field.label,run:()=>{
            pane=editor(fix,field,{...options,project,changed:()=>{options.changed?.();update(options.result?.() || latest,context);}});
          }});
          actions.append(fix);
        }
      }
      const completion=context.completion || compiled.completion;
      if(completion?.prefix && Array.isArray(completion.span)) {
        for(const field of F.complete(ownerProject,{...context,prefix:completion.prefix}).slice(0,8))
          replaceButton(field.label+(field.unit?" ("+field.unit+")":""),field.id,completion.span);
      }
      ghost.textContent=messages.join(" · ");if(!messages.length)delete ghost.dataset.unit;
      box.hidden=!messages.length && !actions.childNodes.length;
    }
    function dispose(){pane?.close?.(false);pane?.remove?.();box.remove();states.delete(input);if(other)input.setAttribute("aria-describedby",other);else input.removeAttribute("aria-describedby");}
    const handle={update,dispose};states.set(input,handle);if(options.result)update(options.result());return handle;
  }
  return Object.freeze({attach,editor});
})();
