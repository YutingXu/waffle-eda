"use strict";
// Host and browser file controls used directly by the editor.
Object.assign(globalThis.WaffleIO ??= {}, (() => {
  function browserSave(name,text) {
    const url=URL.createObjectURL(new Blob([text],{type:"application/octet-stream"}));
    const a=document.createElement("a");a.href=url;a.download=name;document.body.append(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
  // Incremental saving (save-cache.js, loaded on first use): the canonical text is rebuilt from
  // cached per-object text, and a native host gets a patch for the file it opened (Save) or the
  // save panel (Save As, a new project). o.as: always show the save panel.
  const G=globalThis;
  if(G.WaffleLazy?.register&&!G.WaffleSaveCache)WaffleLazy.register("WaffleSaveCache",{scripts:["shell/project-io-staging/save-cache.js"]});
  async function serializer(){
    if(G.WaffleSaveCache)return G.WaffleSaveCache;
    try{return G.WaffleLazy?await WaffleLazy.need("WaffleSaveCache"):null;}catch{return null;}
  }
  async function exportFile(name,text,options){
    const timing=options?.diagnostics===true?null:G.WaffleDiagnostics?.performance?.begin(options?.manufacturing===true?"manufacturing":"export","publish");
    let outcome="failed";
    try {
      if(G.WaffleHost?.exportFile){
        const saved=await G.WaffleHost.exportFile(name,text,options);
        outcome=saved?"durable":"cancelled";
        return saved;
      }
      browserSave(name,text);outcome="completed";return true;
    } finally {timing?.end(outcome);}
  }
  async function exportBinaryCopy(name,bytes,sourceFile){
    const review=G.WaffleDesignReview||await WaffleLazy.need("WaffleDesignReview");
    return review.exportBinaryCopy(name,bytes,sourceFile);
  }
  // A browser opens the file chooser only for a click made in the same window. A tool torn off
  // into its own window passes its document, so the hidden input is clicked where the user clicked.
  // multiple: gives a list of files. A host's own picker opens one, so the input stands in for it.
  function pickFile(exts,{doc,multiple=false}={}){
    if(globalThis.WaffleHost?.pickFile&&!multiple)return WaffleHost.pickFile(exts);
    // A host picker needs no document, so look one up only for the browser input.
    const d=doc||document;
    return new Promise(resolve=>{const f=d.createElement("input");f.type="file";f.accept=exts.join(",");f.multiple=multiple;f.hidden=true;d.body.append(f);
      const done=v=>{f.remove();resolve(v);};f.addEventListener("change",()=>done(multiple?[...f.files]:f.files[0]||null),{once:true});f.addEventListener("cancel",()=>done(null),{once:true});f.click();
    });
  }
  return {serializer,pickFile,exportFile,exportBinaryCopy};
})());
