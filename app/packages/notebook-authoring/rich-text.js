"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// Editing and canvas input are optional. Saved and printed notes use the same
// world-coordinate layout without installing this controller.
globalThis.WaffleRichText = (() => {
  const N=globalThis.WaffleNotebook, view=globalThis.WaffleRichTextView;
  const hit=view.hit;
  async function insert(request,style="paragraph") {
    const ctx=request.context || request,host=ctx.host || globalThis.WaffleNavHost,doc=host?.doc?.(),pt=ctx.point || [0,0];
    if(!doc || doc.kind!=="schematic" || doc.id!==ctx.docId) return false;
    const body=N.textBody(request.argument || "",style);
    if(request.argument) for(const block of body.blocks) block.runs=N.parseInline(block.runs[0]?.text || "",host.project(),doc);
    const item={id:globalThis.Waffle.id(),kind:"textframe",x:pt[0],y:pt[1],w:58,h:22,size:2.7,border:false,text:N.bodyText(body,null,null,{},true).text,richText:body};
    host.edit(()=>doc.items.push(item),"Insert "+(style==="check"?"checklist":"note"),[item]);host.select([item.id]);
    if(!request.argument) await edit(item,host);
    return item;
  }
  async function edit(item,host=globalThis.WaffleNavHost) {
    const editor=globalThis.WaffleRichTextEditor || await globalThis.WaffleLazy?.need("WaffleRichTextEditor");
    if(host?.doc?.()?.items.includes(item)) return editor?.open(host,item);
    return false;
  }
  function toggle(host,item,index) {
    const block=item.richText.blocks[index];if(block?.style!=="check") return false;
    host.edit(()=>{block.checked=!block.checked;item.text=N.bodyText(item.richText,null,null,{},true).text;},"Toggle checklist item",[item]);
    return true;
  }
  function followLink(host,target) {
    const url=N.safeURL(target?.r?.href);if(!url) return false;
    if (url.startsWith("waffle://")) {
      if (globalThis.WafflePrefs?.get("butter.links") !== true) return false;
      globalThis.WaffleLazy?.need("WaffleLinksDesktop").then(links => links.receive(url)).catch(e => host.info(e.message));
    } else host.openURL(url);
    return true;
  }
  function input(e) {
    const host=globalThis.WaffleNavHost;
    if(e.target!==host?.canvas?.() || e.button!==0 && e.type!=="contextmenu" || host.tool?.() && host.tool()!=="select")return;
    const r=e.target.getBoundingClientRect(),pt=host.view().screenToWorld([e.clientX-r.left,e.clientY-r.top]),item=host.hitAt(pt);
    if(!item?.richText)return;
    const target=hit(host.project(),host.doc(),item,pt);
    if(target?.check!=null && e.type==="click") toggle(host,item,target.check);
    else if((e.ctrlKey || e.metaKey) && target?.field) { const m = WaffleKernelHost.get("mentions"); if (!m || !m.followField(host,target.field)) return; }
    else if(!(e.ctrlKey || e.metaKey) || !followLink(host,target)) return;
    e.preventDefault();e.stopImmediatePropagation();
  }
  function tap(detail) {
    const h=globalThis.WaffleNavHost,i=detail?.item;
    if(!i?.richText || detail.canvas!==h?.canvas?.() || detail.docId!==h.currentId() || detail.tool!=="select") return false;
    const t=hit(h.project(),h.doc(),i,detail.world || detail.point);
    if(t?.check!=null)return toggle(h,i,t.check);
    if(t?.field) { const m = WaffleKernelHost.get("mentions"); return m ? m.followField(h,t.field) : false; }
    return followLink(h,t);
  }
  globalThis.document?.addEventListener?.("waffle-canvas-tap",e=>{if(tap(e.detail))e.preventDefault();});
  globalThis.document?.addEventListener?.("click",input,true);
  globalThis.document?.addEventListener?.("contextmenu",e=>{if(e.ctrlKey || e.metaKey) input(e);},true);
  return Object.freeze({...view,insert,edit,toggle,describe:N.describe});
})();
