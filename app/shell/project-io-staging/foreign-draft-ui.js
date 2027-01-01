"use strict";
// The dialogs of an unsaved foreign import (foreign-drafts.js): the close question, and the recovery of imported
// drafts, whose rows File › Recover… (recover.js) shows too. Built with WaffleShell.dialog and WaffleUIKit rows.
globalThis.WaffleForeignDraftUI = (() => {
  const G=globalThis;
  const WaffleI18n=G.WaffleI18n || {define:e=>(key,args)=>e[key].replace(/\{(\w+)\}/g,(s,k)=>args?.[k]??s)};
  const t=WaffleI18n.define({
    "foreignDraft.status":"Not saved yet (imported from {format})",
    "foreignDraft.close":"Save changes to “{name}” before closing?",
    "foreignDraft.closeDetail":"“{name}” was imported from {format} and is not saved yet. Keep it as a draft to decide later, or close it without saving.",
    "foreignDraft.recover":"Recover imported projects",
    "foreignDraft.restore":"Restore draft",
    "foreignDraft.keep":"Keep for later",
    "foreignDraft.dontSave":"Don’t save",
    "foreignDraft.discard":"Discard draft",
    "foreignDraft.discardAsk":"Discard draft…",
    "foreignDraft.discardTitle":"Discard the draft of “{name}”?",
    "foreignDraft.discardDetail":"It was never saved as a project, so this draft is the only copy of its changes.",
    "foreignDraft.save":"Save",
    "foreignDraft.cancel":"Cancel"
  });
  const status=p=>t("foreignDraft.status",{format:p.formatLabel});
  // Each button keeps its answer as data-choice, which the native harnesses and tests press.
  const choices=actions=>{for(const a of actions)a.button.dataset.choice=a.value;};

  // Closing an unsaved import asks Save, Don't save (discard), Keep for later or Cancel. Escape, or a close from
  // outside, is Cancel.
  function closeChoice(p) {
    const detail=document.createElement("p");
    detail.textContent=t("foreignDraft.closeDetail",{name:p.name,format:p.formatLabel});
    const actions=[{label:t("foreignDraft.keep"),value:"keep"},{label:t("foreignDraft.dontSave"),value:"discard"},
      {label:t("foreignDraft.cancel"),role:"dismiss",value:"cancel"},{label:t("foreignDraft.save"),role:"primary",value:"save"}];
    const d=G.WaffleShell.dialog({title:t("foreignDraft.close",{name:p.name}),body:[detail],actions,className:"foreign-import-close"});
    choices(actions);
    return d.done.then(choice=>choice||"cancel");
  }
  // One row per imported draft: its name, its state, Restore draft and Discard draft. A restore that worked runs
  // restored (which closes the dialog); a discarded row leaves, then discarded runs. A failure shows under the row's text.
  function rows(heads,host,{restored,discarded}) {
    const K=G.WaffleUIKit;
    return heads.map(head=>{
      let row;
      const busy=async fn=>{
        const buttons=[...row.querySelectorAll("button")];
        for(const b of buttons)b.disabled=true;
        try { await fn(); } catch(e) {
          host.info?.(e.message);
          let error=row.querySelector("[role=alert]");
          if(!error){error=K.el("span","ui-row-detail");error.setAttribute("role","alert");row.querySelector(".ui-row-text").append(error);}
          error.textContent=e.message;
        }
        finally { for(const b of buttons)b.disabled=false; }
      };
      const restore=K.button(t("foreignDraft.restore"),{size:"sm",run:()=>busy(async()=>{if(await G.WaffleForeignDrafts.restore(head,host))restored();})});
      const discard=K.button(t("foreignDraft.discardAsk"),{size:"sm",run:()=>busy(async()=>{
        if(!await G.WaffleShell.confirm(t("foreignDraft.discardDetail"),{title:t("foreignDraft.discardTitle",{name:head.pending.name}),scope:"app",confirmLabel:t("foreignDraft.discard"),danger:true}))return;
        await G.WaffleForeignDrafts.discard(head);row.remove();discarded();})});
      restore.dataset.choice="restore"; discard.dataset.choice="discard";
      row=K.row({title:head.pending.name,detail:status(head.pending),actions:[restore,discard]});
      row.classList.add("foreign-import-draft");
      row.tabIndex=0;
      return row;
    });
  }
  // At launch: every unsaved import, kept for later unless the user restores or discards it.
  function prompt(heads,host) {
    const K=G.WaffleUIKit, keep={label:t("foreignDraft.keep"),role:"primary dismiss",value:"keep"};
    const list=K.list(rows(heads,host,{restored:()=>d.close(),discarded:()=>{if(!list.childElementCount)d.close();}}),{label:t("foreignDraft.recover")});
    list.firstElementChild?.setAttribute("aria-selected","true");
    // The selected row shows its actions (hover and focus do too): the row the user moves to becomes the selected one.
    // To remove when the library's list keyboard navigation lands (it selects the row in focus; rows then need no tabindex).
    list.addEventListener("focusin",e=>{for(const r of list.children)r.setAttribute("aria-selected",String(r.contains(e.target)));});
    const d=G.WaffleShell.dialog({scope:"app", title:t("foreignDraft.recover"),frame:"banded",className:"foreign-import-recovery",body:[list],
      actions:[keep],initialFocus:()=>keep.button});
    return d;
  }
  return Object.freeze({status,closeChoice,rows,prompt});
})();
