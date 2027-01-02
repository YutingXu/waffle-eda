"use strict";

// Board and project workflow dialogs resolve their tools only after a menu or keyboard command requests them.
globalThis.WaffleEditorWorkflows = (() => {
  // The module each workflow action opens (workflow() below).
  const WORKFLOW_NEEDS={compare:"WaffleRevisionReview",connectivity:"WaffleDesignReview",export:"WaffleDesignReview",symbols:"WaffleSymbols",blocks:"WaffleBlocks",
    eco:"WaffleECOView","eco-reverse":"WaffleECOView",rules:"WaffleRulesEditor","import-rules":"WaffleRulesEditor",bom:"WaffleBOMUI",annotate:"WaffleAnnotate","annotate-quiet":"WaffleAnnotate","annotate-force":"WaffleAnnotate","annotate-reset":"WaffleAnnotate","pcb-annotate":"WafflePCBAnnotate","board-channel-overrides":"WafflePCBAnnotate","fab-outputs":"WaffleFabOutputs",fab:"WaffleFabOutputs",
    print:"WafflePrintUI","export-pdf":"WafflePrintUI",step:"WaffleSTEP",logo:"WaffleLogo","waffle-icon":"WaffleLogo","waffle-typemark":"WaffleLogo","waffle-lockup":"WaffleLogo","waffle-icon-copper":"WaffleLogo",stackup:"WaffleStackupUI","import-stackup":"WaffleAltiumStackup",viaStack:"WaffleViaStackUI",
    viaTemplates:"WaffleViaStackUI",fabProfiles:"WaffleFabProfilesUI","fab-preset":"WaffleFabProfilesUI","rule-sets":"WaffleRuleSets","via-stubs":"WaffleViaStubs",compile:"WaffleERCUI",erc:"WaffleERCUI",
    messages:"WaffleMessages",length:"WaffleLengthUI",mcp:"WaffleAI",autoroute:"WaffleAutorouter","autoroute-all":"WaffleAutorouter","autoroute-net":"WaffleAutorouter",
    "autoroute-connection":"WaffleAutorouter","autoroute-component":"WaffleAutorouter","autoroute-area":"WaffleAutorouter",fanout:"WaffleAutorouter",
    "library-panel":"WaffleLibrary","library-place":"WaffleLibrary","library-sources":"WaffleLibrary","footprint-wizard":"WaffleLibrary","footprint-editor":"WaffleLibrary","symbol-editor":"WaffleLibrary",
    "edit-footprint":"WaffleLibrary","edit-symbol":"WaffleLibrary","component-new":"WaffleLibrary","symbol-wizard":"WaffleSymbolWizardUI",
    "board-shape":"WaffleBoardShapeUI","board-dimensions":"WaffleBoardShapeUI","board-cutouts":"WaffleBoardShapeUI","board-wizard":"WaffleBoardShapeUI","import-dxf":"WaffleBoardShapeUI","export-dxf":"WaffleBoardShapeUI"};
  const boardShapeTabs={"board-shape":"define","board-dimensions":"dims","board-cutouts":"cutouts","board-wizard":"wizard","import-dxf":"import","export-dxf":"export"};
  // Windows, outputs and checks of a board open it. (Its tools do not: keymap.js refuses them first.)
  const boardActions=new Set(["step","blocks","connectivity","stackup","import-stackup","import-rules","viaStack","viaTemplates","fabProfiles","fab-preset","rule-sets","via-stubs","length"]);
  async function importStackup(ctx,file){
    try{
      const picked=file||await ctx.pickFile?.([".stackup"]);
      if(!picked || ctx.isCurrent?.()===false)return false;
      const parser=globalThis.WaffleAltiumStackup||await globalThis.WaffleLazy?.need("WaffleAltiumStackup");
      const stackUI=globalThis.WaffleStackupUI||await globalThis.WaffleLazy?.need("WaffleStackupUI");
      if(!parser||!stackUI){ctx.info?.("Altium stackup import is unavailable in this build.");return false;}
      const data=typeof picked.arrayBuffer==="function"?new Uint8Array(await picked.arrayBuffer()):picked.bytes instanceof Uint8Array?picked.bytes:typeof picked.text==="function"?await picked.text():picked.data||picked.content||"";
      return ctx.isCurrent?.()!==false && !!await stackUI.open(Object.assign(ctx,{importStackup:parser.parse(data)}));
    }catch(error){ctx.info?.(error?.message||String(error));return false;}
  }
  async function importRules(ctx,file){
    try{
      // The file picker still belongs to the requesting document until the editor opens.
      const host=globalThis.WaffleNavHost;
      const current=()=>ctx.isCurrent?.()!==false&&(!host||host.doc()===ctx.doc);
      const picked=file||await ctx.pickFile?.([".rul"]);
      if(!picked||!current())return false;
      const rulesUI=globalThis.WaffleRulesEditor||await globalThis.WaffleLazy?.need("WaffleRulesEditor");
      if(!rulesUI){ctx.info?.("Design rules editor is unavailable in this build.");return false;}
      return current() && !!await rulesUI.open(Object.assign(ctx,{importRulesFile:picked}));
    }catch(error){ctx.info?.(error?.message||String(error));return false;}
  }
  async function checkDRC(ctx) {
    const host = globalThis.WaffleNavHost, d = ctx?.doc;
    const current = () => !host || globalThis.WaffleNavHost === host && ctx.isCurrent();
    const L = globalThis.WaffleLazy, M = () => globalThis.WaffleMessages, at = host?.messageContext() || ctx;
    const status = text => {
      if (!current()) return;
      ctx?.info?.(text);
      M()?.show(at, {title:"Design rule check", group:"DRC", detail:true, status:text,
        rerun:host && (() => host.act("drc"))});
    };
    if (!host) {
      try {if (!M()) await L?.need("WaffleMessages");} catch { /* status can still use the caller */ }
      status("Open a board in the editor to run the design rule check.");
      return null;
    }
    ctx.info?.("Checking…");
    try {
      if (!M()) await L?.need("WaffleMessages");
      if (!current()) return null;
      const names = L?.forAction("drc", d?.kind);
      if (names && !L.has(names)) {
        status("Checking…");
        await L.need(names);
      }
      if (!current()) return null;
      if (!globalThis.WaffleDRCView) throw Error("Design rule check is unavailable.");
      return await WaffleDRCView.run({...ctx, focusMoved:at.focusMoved});
    } catch (error) {status("Could not run the design rule check. " + error.message); return null;}
  }
  function open(a,{selectBoard,retry,context,info,kind}){
    if (a === "drc") return selectBoard() ? checkDRC(context()) : null;
    const shapeTab=boardShapeTabs[a];
    const shapeUI=shapeTab && (globalThis.WaffleLazy?.pending?.("WaffleBoardShapeUI") ? null : globalThis.WaffleBoardShapeUI);
    const lazyNames=!WORKFLOW_NEEDS[a] && WaffleLazy.forAction(a,kind);
    const mod=shapeTab?shapeUI&&{open:c=>shapeUI.open(c,{tab:shapeTab})}:{compare:globalThis.WaffleRevisionReview,connectivity:globalThis.WaffleDesignReview&&{open:WaffleDesignReview.connectivity},export:globalThis.WaffleDesignReview&&{open:WaffleDesignReview.exportDesign},symbols:globalThis.WaffleSymbols,blocks:globalThis.WaffleBlocks,eco:globalThis.WaffleECOView,...(globalThis.WaffleECOView?.workflows||{}),rules:globalThis.WaffleRulesEditor,"import-rules":globalThis.WaffleRulesEditor&&{open:c=>importRules(c)},bom:globalThis.WaffleBOMUI,annotate:globalThis.WaffleAnnotate,...(globalThis.WaffleAnnotate?.workflows||{}),...(globalThis.WafflePCBAnnotate?.workflows||{}),"fab-outputs":globalThis.WaffleFabOutputs,print:globalThis.WafflePrintUI&&{open:c=>WafflePrintUI.open(c,{mode:"print"})},"export-pdf":globalThis.WafflePrintUI&&{open:c=>WafflePrintUI.open(c,{mode:"pdf"})},fab:globalThis.WaffleFabOutputs,step:globalThis.WaffleSTEP,logo:globalThis.WaffleLogo,...(globalThis.WaffleLogo?.workflows||{}),stackup:globalThis.WaffleStackupUI,"import-stackup":globalThis.WaffleAltiumStackup&&globalThis.WaffleStackupUI&&{open:c=>importStackup(c)},viaStack:globalThis.WaffleViaStackUI,viaTemplates:globalThis.WaffleViaStackUI&&{open:WaffleViaStackUI.templatesDialog},fabProfiles:globalThis.WaffleFabProfilesUI,"fab-preset":globalThis.WaffleFabProfilesUI,"rule-sets":globalThis.WaffleRuleSets,"via-stubs":globalThis.WaffleViaStubs,compile:globalThis.WaffleERCUI,erc:globalThis.WaffleERCUI&&{open:WaffleERCUI.options},messages:globalThis.WaffleMessages&&{open:c=>WaffleMessages.isOpen?.()?WaffleMessages.close():WaffleMessages.open(c)/* integ-msg */},length:globalThis.WaffleLengthUI,...(globalThis.WaffleAutorouter?.workflows||{}),mcp:globalThis.WaffleAI,...(globalThis.WaffleLibraryPanelUI?.workflows||{}),...(globalThis.WaffleSymbolWizardUI?.workflows||{}),"component-new":globalThis.WaffleLibraryPanelUI?.openSymbolEditor&&{open:c=>WaffleLibraryPanelUI.openSymbolEditor(c,null)}}[a] || (lazyNames && lazyNames.filter(n=>WaffleLazy.has(n)).map(n=>globalThis[n]).find(m=>typeof m?.open==="function"));
    if(!mod){
      if(retry(WORKFLOW_NEEDS[a] || (lazyNames && (lazyNames.find(n=>!WaffleLazy.has(n)) || lazyNames[0]))))return;
      info("This feature is unavailable in this build.");return;
    }
    if((shapeTab || boardActions.has(a)) && !selectBoard())return;
    // These tools refresh their targets from currentProject() on undo.
    const live=!!shapeTab || a==="eco" || a==="eco-reverse" || a==="bom";
    mod.open(context(live));
  }
  return {open,checkDRC,importStackup,importRules};
})();
