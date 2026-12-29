"use strict";

// Accelerator letters are separate keystrokes. Keep their state until a command,
// an unrelated key, a pointer interaction, or a change of editor resolves them.
globalThis.WaffleEditorKeys = (() => {
  const KM=globalThis.WaffleKeymap,{REACH}=KM;
  const isForm=el=>!!(el?.isContentEditable||el?.closest?.("input,textarea,select,[contenteditable=true],[contenteditable=plaintext-only],[role=textbox]"));
  const ownsHistory=el=>el?.hasAttribute?.("data-editor-history")===true&&!isForm(el);
  // Editable document views (e.g. Assembly tab) mark their root with data-editor-history so Mod+Z/Shift+Mod+Z work outside form fields.
  const docHistory=(e,s)=>{
    if(!s.docView||isForm(e.target))return false;
    if(e.target?.closest?.("[data-editor-history]"))return true;
    const d=e.target?.ownerDocument;
    return e.target===d?.body&&!!d.querySelector(".doc-view:not([hidden]) [data-editor-history]");
  };
  // A control with nothing typed in it that handsBack() marked: Undo and Redo there are the design's.
  const untyped=el=>el?.dataset?.editorHistory==="field"&&isForm(el);
  // The docked panel a control is in. Properties shows the selection itself, so its keys are the drawing's.
  const panelOf=el=>el?.closest?.('[data-dock-panel]:not([data-dock-panel="properties"])')||null;
  // The one focus rule: where the keyboard is, and the commands whose `reach` (keymap.js) takes their keys there.
  function placeOf(e,s){
    const el=e.target;
    if(s.modal)return REACH.dialogs;
    if(isForm(el))return REACH.fields;
    if(s.docView)return REACH.views;
    if(s.docked)return REACH.tools;
    // A row that has just selected its object on the board (s.picked) and a grid that edits the design act on the drawing.
    return !s.canvas&&!s.picked&&!ownsHistory(el)&&panelOf(el)?REACH.lists:REACH.drawing;
  }
  // A design table inside a dialog keeps undo and redo.
  const acceptIn=(place,history)=>({command:{reach,action}})=>reach>=place||history&&(action==="undo"||action==="redo");
  // Dispatch runs through WaffleKeymap's compiled table: one Map lookup per key, then the
  // first binding whose context passes. A live sequence prefix wins over a single key.
  function create(run,hint,passThrough=null){
    let prefix=null,owner=null,ownerTable=null;
    const {MODS,MODIFIER,SPACE,ESCAPE}=KM;
    function clear(){
      if(prefix){prefix=null;owner=null;ownerTable=null;hint("");}
    }
    function fire(e,rec){
      clear();
      if(passThrough?.(e,rec.command))return true;
      e.preventDefault();
      if(!e.repeat || rec.repeatable)KM.invoke(rec,run);
      return true;
    }
    function invokeLead(rec,n,s,canvas){
      const next=globalThis.WaffleKeymapPresets?.continuation(rec,n,s,canvas,hint);
      KM.invoke(rec,(action,param)=>run(action,param,next));
    }
    function begin(e,s,canvas,n,t,accept){
      e.preventDefault();
      if(!e.repeat){prefix=n;owner=s.documentId;ownerTable=t;hint(KM.hintText(n,s,canvas,accept));
        const lead=KM.leadOf?.(n,s,canvas,accept);if(lead)invokeLead(lead,n,s,canvas);}
      return true;
    }
    function formBinding(e,s,t,k,accept){
      const n=k<0?null:KM.nodeFor(t.root,e,s,false,accept),rec=n&&KM.firstPass(n.bindings,s,false,accept);
      return rec?{n,rec}:null;
    }
    // Preserve normal text editing while a saved preset loads. Possible in-form shortcuts
    // include a saved custom binding and the primary modified letters used by other presets.
    function waitsForPreset(e,s){
      if(e.defaultPrevented||e.isComposing||e.key==="Process"||!e.key)return false;
      const k=KM.eventKey(e);
      if(k<0)return false;
      const place=placeOf(e,s),history=s.modal&&ownsHistory(e.target)||docHistory(e,s),accept=acceptIn(place,history||untyped(e.target));
      if(place>=REACH.fields&&!history){
        if(formBinding(e,s,KM.table(),k,accept))return true;
        return !s.modal&&(e.metaKey||!KM.mac&&e.ctrlKey)&&!e.altKey&&/^[a-z]$/i.test(e.key)&&!/[acvxyz]/i.test(e.key);
      }
      const m=KM.eventMask(e,k),canvas=!!(!s.docView&&(s.canvas||e.target?.tagName==="BODY"));
      if(place>=REACH.tools){
        const n=KM.nodeFor(KM.table().root,e,s,false,accept);
        return !!n&&KM.live(n,s,false,accept);
      }
      if(k===SPACE&&!canvas&&e.target?.closest?.("button,summary,[role=button]"))return false;
      // Let native controls keep their focus and activation keys unless the map owns them.
      const tab=e.key==="Tab"&&!(m&MODS)&&!s.busy;
      const activate=k===KM.ENTER&&!canvas&&e.target?.closest?.("a[href],button,summary,[role=button],[role^=menuitem]");
      if(!tab&&!activate)return true;
      const n=KM.nodeFor(KM.table().root,e,s,canvas);
      return !!n&&KM.live(n,s,canvas);
    }
    function sameBindings(before,after){
      return before.length===after.length&&before.every((a,i)=>{
        const b=after[i];
        return a.command===b.command&&a.key===b.key&&a.when===b.when&&a.source===b.source&&
          a.anyShift===b.anyShift&&a.lead===b.lead;
      });
    }
    function handle(e,s){
      if(e.defaultPrevented || e.isComposing || e.key==="Process" || !e.key)return false;
      const t=KM.table(),k=KM.eventKey(e),place=placeOf(e,s),history=s.modal&&ownsHistory(e.target)||docHistory(e,s),accept=acceptIn(place,history||untyped(e.target));
      if(place>=REACH.fields&&!history){
        clear();
        // Save commits the active inspector field. Text editing retains native undo/clipboard handling.
        // Print also runs over dialogs and fields: it prints the dialog's report (editor.js printTarget).
        const found=formBinding(e,s,t,k,accept);
        if(found){
          const {n,rec}=found;
          e.preventDefault();
          if(!e.repeat){if(rec.lead&&KM.isPrefix(n,s,false))invokeLead(rec,n,s,false);else KM.invoke(rec,run);}
          return true;
        }
        return false;
      }
      if(k===MODIFIER)return false;
      const m=k>=0?KM.eventMask(e,k):0,canvas=!!(!s.docView&&(s.canvas || e.target?.tagName==="BODY"));
      if(owner!==s.documentId)clear();
      else if(prefix&&ownerTable!==t){
        // Optional commands may register between two strokes. Keep an active prefix when
        // the selected bindings are unchanged, and look up continuations in the new table.
        const current=ownerTable.bindingRevision===t.bindingRevision&&
          prefix.path.reduce((at,chord)=>at?.children?.get(chord),t.rootNode);
        if(current&&KM.isPrefix(current,s,canvas,accept)&&sameBindings(prefix.any,current.any)){prefix=current;ownerTable=t;}
        else clear();
      }
      if(prefix){
        if(e.repeat && !e.shiftKey && !(m&MODS)){e.preventDefault();return true;}
        const child=k>=0&&KM.nodeFor(prefix.children,e,s,canvas,accept);
        if(child && KM.live(child,s,canvas,accept)){
          if(KM.isPrefix(child,s,canvas,accept))return begin(e,s,canvas,child,t,accept);
          const rec=KM.firstPass(child.bindings,s,canvas,accept);
          if(rec)return fire(e,rec);
        }
        if(k===ESCAPE && !(m&MODS)){clear();e.preventDefault();if(!e.repeat)run("prefix-cancel");return true;}
        // Other modified keys end the sequence; an unrelated letter is swallowed; a shifted
        // key (or one such as ? that implies Shift) falls through with the sequence pending.
        if(m&MODS)clear();
        else if(!e.shiftKey && !KM.impliesShift(k)){clear();if(e.key.length===1){e.preventDefault();return true;}}
      }
      if(k<0)return false;
      if(k===SPACE && !canvas && e.target?.closest?.("button,summary,[role=button]"))return false;
      const n=KM.nodeFor(t.root,e,s,canvas,accept);
      if(!n)return false;
      if(KM.isPrefix(n,s,canvas,accept))return begin(e,s,canvas,n,t,accept);
      const rec=KM.firstPass(n.bindings,s,canvas,accept);
      if(!rec&&place===REACH.lists&&KM.firstPass(n.bindings,s,canvas))run("drawing-only");
      return rec?fire(e,rec):false;
    }
    return {clear,handle,waitsForPreset,pending:()=>!!prefix};
  }
  // The one place that lets go of held keys. Once the window has lost the keyboard or the page is hidden no key-up comes:
  // `forget` drops what was kept for a key. Returns the function that ends this.
  function onLost(forget){
    const lost=()=>forget(),hidden=()=>{if(document.hidden)forget();};
    addEventListener("blur",lost);document.addEventListener("visibilitychange",hidden);
    return ()=>{removeEventListener("blur",lost);document.removeEventListener("visibilitychange",hidden);};
  }
  // A panel whose values are the design's, such as Properties: who has the keyboard after a value redrew it (K.redraw's
  // `keep`). A field that Tab moved on to keeps it, and Undo there is the design's until something is typed. The one whose
  // value made this edit does not: after Enter or a click the keys are the drawing's again. Another object's fields do not
  // take over what is typed for this one.
  function handsBack(panel){
    let given=null,moved=false;
    panel.addEventListener("focusin",e=>{given=null;if(moved)e.target.dataset.editorHistory="field";moved=false;});
    panel.addEventListener("input",e=>{if(e.isTrusted)delete e.target.dataset.editorHistory;},true);
    panel.addEventListener("change",e=>{given=e.target.form?null:e.target;},true); // (A form gives at its button.)
    return (from,alike)=>moved=alike&&from!==given;
  }
  let pendingDialog=0;
  function showDialog(open){
    const request=++pendingDialog,host=globalThis.WaffleNavHost,doc=host?.doc?.();
    const ready=globalThis.WaffleEditorKeyDialogs;
    if(ready)return open(ready);
    return globalThis.WaffleLazy?.need("WaffleEditorKeyDialogs").then(ui=>{
      if(request===pendingDialog&&doc===host?.doc?.())open(ui);
    },e=>host?.info?.(e.message));
  }
  const gridPicker=(current,customFirst,apply,opt={})=>showDialog(ui=>ui.gridPicker(current,customFirst,apply,opt));
  return {create,onLost,gridPicker,ownsHistory,panelOf,handsBack};
})();
