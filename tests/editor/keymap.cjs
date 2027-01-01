"use strict";
const assert=require("node:assert/strict");
require("../../app/shell/prefs-theme-i18n/labs.js");
require("../../app/shell/commands-keymap/keymap.js");
require("../../app/shell/commands-keymap/keymap-presets.js"); // Waffle Classic and KiCad-like (lazy in the app)
require("../../app/shell/commands-keymap/editor-keys.js");

// Frozen copy of the pre-keymap handler (app/shell/commands-keymap/editor-keys.js before the keymap refactor).
// The keymap test replays every key in many editor states through both and compares.
const legacy=(()=>{
  const chords=[
    ["p","w","route","Wire","schematic"],["p","p","library","Component","schematic"],
    ["p","n","label","Net label","schematic"],["p","j","junction","Junction","schematic"],
    ["p","t","route","Route track","pcb"],["p","v","via","Via","pcb"],
    ["p","c","library","Component","pcb"],["p","s","label","String","pcb"],
    ["v","f","fit-objects","Fit objects"],["v","d","fit-document","Fit document"],
    ["m","m","move-object","Move object"],["x","a","deselect","Deselect all"],
    ["d","r","rules","Design rules","pcb"]
  ];
  const groups={p:"Place",v:"View",m:"Move",x:"Deselect",d:"Design"};
  const isForm=el=>!!(el?.isContentEditable||el?.closest?.("input,textarea,select,[contenteditable=true],[contenteditable=plaintext-only],[role=textbox]"));
  const dir={arrowleft:[-1,0],arrowright:[1,0],arrowup:[0,-1],arrowdown:[0,1]};
  function create(run,hint){
    let prefix="",owner=null;
    function clear(){
      if(prefix){prefix="";owner=null;hint("");}
    }
    function handle(e,s){
      if(e.defaultPrevented || e.isComposing || e.key==="Process" || !e.key)return false;
      if(s.modal || isForm(e.target)){
        clear();
        // Save commits the active inspector field. Text editing retains native undo/clipboard handling.
        if(!s.modal && (e.ctrlKey||e.metaKey) && !e.shiftKey&&!e.altKey && e.key.toLowerCase()==="s"){
          e.preventDefault();if(!e.repeat)run("save");return true;
        }
        return false;
      }
      const k=e.key.toLowerCase();
      if(["shift","control","meta","alt","capslock"].includes(k))return false;
      if(owner!==s.documentId)clear();
      function exec(action,param,repeatable=false){
        e.preventDefault();
        if(!e.repeat || repeatable)run(action,param);
        return true;
      }
      const canvasKey=s.canvas || e.target?.tagName==="BODY";
      if(e.altKey || (e.ctrlKey&&e.metaKey)){clear();return false;}
      if(e.ctrlKey||e.metaKey){
        clear();
        if(k==="m" && e.ctrlKey && !e.shiftKey)return exec("measure");
        if(k==="w" && e.ctrlKey && !e.shiftKey)return exec(s.tool==="route"?"keep-routing":"route");
        if(s.kind==="pcb" && k==="d" && !e.shiftKey)return exec("layer-controls");
        if(s.kind==="pcb" && k==="l" && !e.shiftKey)return exec("view-config");
        if(k==="pagedown" && !e.shiftKey)return exec(s.kind==="pcb"?"fit-document":"fit-objects");
        if((k==="\\" || e.code==="Backslash") && !e.shiftKey)return exec("split-toggle");
        if(k==="g" && s.kind==="schematic" && e.shiftKey && e.ctrlKey)return exec("grid");
        if(k==="g" && !e.shiftKey)return exec("grid-custom");
        if(k in dir && canvasKey && s.selected && e.ctrlKey)return exec("nudge",dir[k].map(n=>n*(e.shiftKey?10:1)),true);
        const action=({s:"save",o:"open",z:e.shiftKey?"redo":"undo",y:"redo",c:"copy",v:"paste",a:"select-all",d:"duplicate",x:"cut"})[k];
        if(action && (!e.shiftKey||k==="z"))return exec(action);
        return false;
      }
      if(k==="f1" || k==="?"){clear();return exec("shortcuts");}
      if(k==="escape"){
        if(prefix){clear();return exec("prefix-cancel");}
        return exec("escape");
      }
      if(!e.shiftKey && prefix){
        if(e.repeat){e.preventDefault();return true;}
        const choice=chords.find(([p,key,,,kind])=>prefix===p && key===k && (!kind || kind===s.kind));
        clear();
        if(choice)return exec(choice[2]);
        if(k.length===1){e.preventDefault();return true;}
      }
      if(k===" " || e.code==="Space"){
        if(!canvasKey && e.target?.closest?.("button,summary,[role=button]"))return false;
        if(s.tool==="route")return exec(e.shiftKey?"route-mode":"route-bend");
        if(s.rotatable)return exec(e.shiftKey?"rotate-cw":"rotate-ccw");
        if(!e.shiftKey)return exec("pan-hold");
        return false;
      }
      if(k==="enter" && canvasKey){
        if(s.interactive)return exec("place-at-pointer");
        if(s.cursorAt && s.tool==="select")return exec("select-at-pointer");
      }
      if(k==="tab" && !e.shiftKey && s.canProperties && canvasKey)return exec("tool-properties");
      if(k in dir && canvasKey){
        const step=dir[k].map(n=>n*(e.shiftKey?10:1));
        return exec("cursor-step",step,true);
      }
      if(k==="backspace"||k==="delete"){
        if(s.tool==="route")return exec("route-back",null,true);
        if(s.interactive)return false;
        return s.selected?exec("delete"):false;
      }
      if(k==="pageup"||k==="pagedown"){
        const scale=e.shiftKey && s.kind==="pcb"?1.1:1.25;
        return exec("zoom-at",k==="pageup"?scale:1/scale,true);
      }
      if(s.kind==="pcb" && k==="l" && !s.interactive && !e.shiftKey)return exec("layer-controls");
      if(s.kind==="pcb" && k==="s" && e.shiftKey)return exec("layer-mode");
      if(s.kind!=="pcb" && k==="g" && e.shiftKey)return exec("grid-next",-1);
      if(e.shiftKey && k!=="+")return false;
      const choices=chords.filter(([p,,,,kind])=>p===k && (!kind||kind===s.kind));
      if(choices.length){
        e.preventDefault();
        if(!e.repeat){prefix=k;owner=s.documentId;hint(groups[k]+" · "+choices.map(([,key,,label])=>key.toUpperCase()+" "+label).join("   "));}
        return true;
      }
      const aliases={w:"route",h:"pan",l:"label",r:"rotate",f:"fit",g:s.kind==="pcb"?"grid-picker":"grid-next",q:"toggle-units","+":"zoom-in","-":"zoom-out"};
      if(s.tool==="move-object" && k==="r")return s.rotatable?exec("rotate-cw"):false;
      if(s.interactive && (k==="l"||k==="w"&&s.tool==="route"))return false;
      if(Object.hasOwn(aliases,k))return exec(aliases[k]);
      return false;
    }
    return {clear,handle};
  }
  return {create};
})();

// ------------------------------------------------------------ equivalence with the legacy handler
// The comparison runs against the "Waffle Classic" preset, which keeps the defaults from before the
// Altium chord pass whole. The Altium-faithful default preset has its own assertions further down.
const KM=WaffleKeymap,hintFor=(...at)=>KM.display(KM.hintKey(...at));
KM.setPreset("classic");
const keys=[..."abcdefghijklmnopqrstuvwxyz0123456789",..." ?+-=\\/,.",
  "Enter","Escape","Tab","Backspace","Delete","ArrowLeft","ArrowRight","ArrowUp","ArrowDown","PageUp","PageDown","Home","End","F1","F2","Shift","Control"];
const codeOf=k=>/^[a-z]$/.test(k)?"Key"+k.toUpperCase():/^\d$/.test(k)?"Digit"+k:({" ":"Space","\\":"Backslash","-":"Minus","=":"Equal","/":"Slash",",":"Comma",".":"Period","?":"Slash","+":"Equal"})[k]||k;
const flagSets=[{},{shiftKey:true},{ctrlKey:true},{metaKey:true},{ctrlKey:true,shiftKey:true},{metaKey:true,shiftKey:true},{altKey:true},{altKey:true,shiftKey:true},
  {ctrlKey:true,altKey:true},{metaKey:true,altKey:true},{ctrlKey:true,metaKey:true},{repeat:true},{shiftKey:true,repeat:true},{ctrlKey:true,repeat:true}];
const targets={canvas:{tagName:"CANVAS",closest:()=>null},body:{tagName:"BODY",closest:()=>null},
  button:{tagName:"BUTTON",closest:q=>/button/.test(q)&&!/input/.test(q)?{}:null},form:{tagName:"INPUT",closest:q=>/input/.test(q)?{}:null}};
const states=[];
for(const kind of ["schematic","pcb"])for(const tool of ["select","route","place","move-object","pan","via"])for(const selected of [false,true])
  for(const rotatable of [false,true])for(const target of ["canvas","body","button","form"])for(const cursorAt of tool==="select"?[false,true]:[false])
    states.push({documentId:kind,kind,tool,selected,selectionCount:selected?1:0,rotatable,cursorAt,canvas:target==="canvas",target,
      interactive:!["select","pan"].includes(tool),canProperties:kind==="pcb"&&(tool==="route"||tool==="via")});
states.push({documentId:"m",kind:"pcb",tool:"select",modal:true,canvas:true,target:"canvas"});
// New in the keymap: T starts the Tools sequence, Alt+F / Alt+Shift+F / Mod+Alt+S swap.
// Ctrl+Cmd+S in a text field is no longer Save (Ctrl+Cmd chords are never shortcuts).
// New in the keymap: L opens View Configuration on boards (as in Altium); 1/2/3 switch board planning, 2D and 3D modes.
// New in the keymap: routing keys on boards (Shift+R, 2, 3, 4, comma, period) and P I / P G.
const plain=f=>!f.ctrlKey&&!f.metaKey&&!f.altKey;
const added=(k,f,s,prefix)=>s&&s.kind==="pcb"&&!s.modal&&s.target!=="form"&&plain(f)&&(
  prefix==="p"&&!f.shiftKey&&"ig".includes(k)||!prefix&&!f.shiftKey&&(k==="l"||"123".includes(k))||s.tool==="route"&&(f.shiftKey?k==="r":!prefix&&"234,.".includes(k)));
// New: Edit » Align chords Ctrl+Shift+L/R/T/B/H/V/D with a selection.
const aligned=(k,f,s)=>s&&!s.modal&&s.target!=="form"&&(s.selected||s.selectionCount>0)&&f.ctrlKey&&f.shiftKey&&!f.metaKey&&!f.altKey&&"lrtbhvd".includes(k);
// New: PCB editing keys. L flips while placing or moving; Shift+F/H/E, Ctrl+F and V B on boards.
const pcbEditKeys=(k,f,s,prefix)=>s&&s.kind==="pcb"&&!s.modal&&s.target!=="form"&&!f.metaKey&&!f.altKey&&(
  !f.ctrlKey&&!f.shiftKey&&k==="l"&&(s.tool==="place"||s.tool==="move-object")||
  !f.ctrlKey&&f.shiftKey&&k.length===1&&"fhe".includes(k)||f.ctrlKey&&!f.shiftKey&&k==="f"||prefix==="v"&&!f.ctrlKey&&!f.shiftKey&&k==="b");
// New: F1 and Ctrl/Cmd+Shift+P open the command palette, also from text fields (Shift+F1 and ? keep the cheat sheet);
// J starts the Jump sequence (J C object, J L location); N toggles unrouted connections on boards.
const navKeys=(k,f,s,prefix)=>s&&!s.modal&&(k==="F1"&&!f.shiftKey&&!f.ctrlKey&&!f.metaKey&&!f.altKey||
  k==="p"&&f.shiftKey&&(f.ctrlKey!==f.metaKey)&&!f.altKey||s.target!=="form"&&plain(f)&&!f.shiftKey&&(k==="/"||k==="j"&&!(prefix==="p"&&s.kind==="schematic")||k==="n"&&s.kind==="pcb"&&!s.interactive));
// New: schematic place keys P O/R/C/S/A/B/U/T/F and the P V (directives) and P D (drawing tools) prefixes.
const schPlace=(k,f,s,prefix)=>s&&s.kind==="schematic"&&!s.modal&&s.target!=="form"&&plain(f)&&!f.shiftKey&&prefix==="p"&&"orcsabuvtfd".includes(k);
// New: X / Y mirror while placing on schematics (X no longer starts X A there); Mod+F finds on
// schematics, Mod+H finds and replaces, Mod+R rubber-stamps the clipboard (sch-place.js and friends).
const schPlaceKeys=(k,f,s)=>s&&!s.modal&&s.target!=="form"&&(s.kind==="schematic"&&s.interactive&&plain(f)&&!f.shiftKey&&(k==="x"||k==="y")||
  (f.ctrlKey||f.metaKey)&&!f.altKey&&!f.shiftKey&&(k==="h"||k==="r"||k==="f"&&s.kind==="schematic"));
// New: Mod+P prints (File » Print…), also over dialogs and from fields: it prints the open report (editor.js printTarget).
const printKey=(k,f,s)=>s&&k==="p"&&(f.ctrlKey!==f.metaKey)&&!f.shiftKey&&!f.altKey;
// New: board draw tools P P/F/R/L/A/E/N, P K (keepouts), P D (dimensions), D S (board shape), Ctrl+Shift+M measure primitives.
const drawKeys=(k,f,s,prefix)=>s&&s.kind==="pcb"&&!s.modal&&s.target!=="form"&&!f.metaKey&&!f.altKey&&(
  !f.ctrlKey&&!f.shiftKey&&(prefix==="p"&&"pfrlaenkd".includes(k)||prefix==="d"&&k==="s")||f.ctrlKey&&f.shiftKey&&k==="m");
// New: Shift+F finds similar objects on schematics too (sch-similar.js), as on boards.
const schSimilarKey=(k,f,s)=>s&&s.kind==="schematic"&&!s.modal&&s.target!=="form"&&plain(f)&&f.shiftKey&&k==="f";
// New: Shift+C clears the query filter (query-view.js), as in Altium.
const filterKeys=(k,f,s)=>s&&!s.modal&&s.target!=="form"&&plain(f)&&f.shiftKey&&k==="c";
// New: S starts the Select prefix (S L lasso select, lasso.js), as in Altium.
const selectPrefix=(k,f,s)=>s&&!s.modal&&s.target!=="form"&&plain(f)&&!f.shiftKey&&k==="s";
// New (integration): Altium Design keys D K (stack), D U (update PCB, also on schematics, so D is a schematic prefix), D C (classes).
const designKeys=(k,f,s,prefix)=>s&&!s.modal&&s.target!=="form"&&(prefix==="d"&&s.kind==="schematic"||plain(f)&&!f.shiftKey&&(prefix==="d"&&"kuc".includes(k)||!prefix&&k==="d"&&s.kind==="schematic"));
// Unified History keeps its former opt-in shortcut in every preset.
const historyKey=(k,f,s)=>s&&!s.modal&&s.target!=="form"&&k==="z"&&(f.ctrlKey!==f.metaKey)&&f.altKey&&!f.shiftKey;
// The native View menu exposes Mod+0 in Classic too.
const documentFitKey=(k,f,s)=>s&&!s.modal&&s.target!=="form"&&k==="0"&&(f.ctrlKey!==f.metaKey)&&!f.altKey&&!f.shiftKey;
// New: undo, redo and zoom repeat while held.
const heldKeys=(k,f,s)=>s&&!s.modal&&s.target!=="form"&&!f.altKey&&f.repeat&&("zy".includes(k)&&(f.ctrlKey!==f.metaKey)||"+-".includes(k));
// New: Shift that only types /, - or a digit, as on German and French layouts, is not part of the key.
const typedKeys=(k,f,s)=>s&&!s.modal&&s.target!=="form"&&plain(f)&&f.shiftKey&&/^[^a-z+?]$/.test(k);
// New: ⌘ arrows nudge as Ctrl arrows do, which macOS takes for Spaces; Mod+Alt+F finds and replaces, as macOS takes ⌘H;
// Mod++ zooms in, for keyboards with a + key; M D drags.
const clashKeys=(k,f,s,prefix)=>s&&!s.modal&&s.target!=="form"&&(f.metaKey&&!f.ctrlKey&&!f.altKey&&k.startsWith("Arrow")||
  (f.ctrlKey!==f.metaKey)&&(f.altKey&&!f.shiftKey&&k==="f"||!f.altKey&&k==="+")||prefix==="m"&&plain(f)&&!f.shiftKey&&k==="d");
// New: Tab opens the properties of what is held or being placed, as in the default set.
const heldTab=(k,f,s)=>s&&!s.modal&&["canvas","body"].includes(s.target)&&s.interactive&&!s.canProperties&&k==="Tab"&&plain(f)&&!f.shiftKey;
const intended=(k,f,inPrefix,s,prefix)=>heldTab(k,f,s)||clashKeys(k,f,s,prefix)||heldKeys(k,f,s)||typedKeys(k,f,s)||documentFitKey(k,f,s)||historyKey(k,f,s)||schSimilarKey(k,f,s)||designKeys(k,f,s,prefix)||selectPrefix(k,f,s)||filterKeys(k,f,s)||schPlaceKeys(k,f,s)||(prefix==="x"&&s&&s.kind==="schematic"&&s.interactive)||drawKeys(k,f,s,prefix)||printKey(k,f,s)||schPlace(k,f,s,prefix)||navKeys(k,f,s,prefix)||added(k,f,s,prefix)||aligned(k,f,s)||pcbEditKeys(k,f,s,prefix)||(k==="s"&&f.ctrlKey&&f.metaKey)||(inPrefix&&k==="+"&&!f.shiftKey&&!f.ctrlKey&&!f.metaKey&&!f.altKey)||(k==="t"&&!f.ctrlKey&&!f.metaKey&&!f.altKey&&!f.shiftKey)||
  (f.altKey&&!f.ctrlKey&&!f.metaKey&&k==="f")||(f.altKey&&(f.ctrlKey!==f.metaKey)&&!f.shiftKey&&k==="s")||
  // New (split-follow): Ctrl/⌘+Alt+\ opens the schematic | board split (split-counterpart); the legacy handler ignored Alt chords.
  (f.altKey&&(f.ctrlKey!==f.metaKey)&&!f.shiftKey&&k==="\\");
function event(k,f,target){
  const key=f.shiftKey&&/^[a-z]$/.test(k)?k.toUpperCase():k;
  return {key,code:codeOf(k),target:targets[target],...f,defaultPrevented:false,preventDefault(){this.defaultPrevented=true;}};
}
function trial(factory,seq,s){
  const out=[],hints=[];const h=factory((a,p)=>out.push(p==null?a:a+":"+JSON.stringify(p)),v=>hints.push(v));
  const res=[];for(const [k,f] of seq){const e=event(k,f,s.target);res.push(h.handle(e,s)+"/"+e.defaultPrevented);}
  return {out:out.join(","),res:res.join(","),hint:hints.find(Boolean)||""};
}
let compared=0,mismatches=[];
function compare(seq,s){
  const a=trial(legacy.create,seq,s),b=trial(WaffleEditorKeys.create,seq,s);compared++;
  // The board Place hint gains the new P I and P G entries at its end.
  const hintOk=a.hint===b.hint||(s.kind==="schematic"&&!!a.hint&&b.hint.startsWith(a.hint))||(a.hint&&b.hint===a.hint+"   I Differential pair   G Polygon pour")||(a.hint&&b.hint===a.hint+"   B Flip board")||
    // Board P and D hints gain the draw-tool entries (pcb-draw.js); every legacy entry stays.
    (s.kind==="pcb"&&!!a.hint&&b.hint.startsWith(a.hint.split(" · ")[0]+" · ")&&a.hint.split(" · ")[1].split("   ").every(x=>b.hint.includes(x)));
  if(a.out!==b.out||a.res!==b.res||!hintOk)mismatches.push({seq:seq.map(([k,f])=>JSON.stringify(f)+k).join(" "),state:JSON.stringify(s),legacy:a,keymap:b});
}
for(const s of states)for(const k of keys)for(const f of flagSets){
  if(intended(k,f,false,s))continue;
  compare([[k,f]],s);
}
// Sequences: every prefix letter followed by every key and modifier set.
for(const s of states.filter(s=>s.target!=="form"&&!s.modal))for(const p of "pvmxd")for(const k of keys)for(const f of flagSets){
  // Numpad + (no Shift) during a sequence now falls through to Zoom in like Shift+= does.
  if(intended(k,f,true,s,p))continue;
  // A shifted key during a prefix falls through and keeps the prefix in both; the keymap then clears it on a command.
  compare([[p,{}],[k,f]],s);
}
if(mismatches.length){console.log(JSON.stringify(mismatches.slice(0,8),null,1));}
assert.equal(mismatches.length,0,mismatches.length+" of "+compared+" key cases differ from the legacy handler");
console.log("PASS Waffle Classic reproduces the legacy handler on "+compared+" single keys and two-key sequences across "+states.length+" editor states.");
KM.setPreset("altium");

// ------------------------------------------------------------ Altium-faithful default preset
{
  const P={kind:"pcb",tool:"select",canvas:true},S={kind:"schematic",tool:"select",canvas:true},sel={selected:true,selectionCount:2};
  const routing={...P,tool:"route",interactive:true,canProperties:true},placing={...P,tool:"place",interactive:true,rotatable:true,carrying:true};
  const want=[
    // R is the Reports prefix; rotation stays on Space.
    ["R",P,"prefix"],["R",S,"prefix"],["R M",P,"measure"],["R M",S,"measure"],["R P",P,"measure-primitives"],["R S",P,"measure-selected"],["R B",S,"bom"],["R P",S,null],
    ["Space",{...P,rotatable:true},"rotate-ccw"],["Shift+Space",placing,"rotate-cw"],["Space",{...P,tool:"move-object",interactive:true,rotatable:true},"rotate-ccw"],
    ["Space",{...P,...sel,rotatable:true,carrying:true,dragging:true},"rotate-ccw"],["L",{...P,...sel,carrying:true},"flip-side"],["L",{...P,tool:"paste",interactive:true,carrying:true},"flip-side"],
    // Layers: + / − / * on boards (numpad and plain); schematics still zoom with + / −; PgUp/PgDn zoom.
    ["+",P,"layer-next"],["-",P,"layer-prev"],["*",P,"layer-signal-next"],["+",routing,"layer-next"],["*",routing,"layer-signal-next"],
    ["+",S,"zoom-in"],["-",S,"zoom-out"],["PageUp",P,"zoom-in-pointer"],["PageDown",P,"zoom-out-pointer"],
    // Routing presets.
    ["Shift+W",routing,"route-width-pick"],["Shift+V",routing,"route-via-pick"],["Shift+W",P,null],["3",routing,"route-width"],
    // Connected copper, find and replace, duplicate.
    ["Ctrl+H",P,"select-net"],["Ctrl+H",S,"find-replace"],["Mod+Shift+F",P,"find-replace"],["Mod+Shift+F",S,"find-replace"],
    ["Mod+D",P,"duplicate"],["Ctrl+D",P,"duplicate"],["Meta+D",P,"duplicate"],["Mod+D",S,"duplicate"],
    // E, S, M, A, C and U prefixes.
    ["E",P,"prefix"],["E D",P,"delete-pick"],["E D",S,"delete-pick"],["E S",P,"prefix"],["E S I",P,"select-inside"],["E S O",S,"select-outside"],["E S N",P,"select-net"],
    ["E S L",P,"lasso-select"],["E M",P,"prefix"],["E M M",P,"move-object"],["E M S",P,"move-selection"],["E M D",S,"drag-object"],
    ["S I",P,"select-inside"],["S O",P,"select-outside"],["S N",P,"select-net"],["S N",S,"select-net"],["S L",P,"lasso-select"],["S A",S,"select-all"],
    ["M M",P,"move-object"],["M S",P,"move-selection"],["M D",P,"drag-object"],
    ["A",S,"prefix"],["A L",{...S,...sel},"align-left"],["A R",S,"align-right"],["A T",P,"align-top"],["A B",P,"align-bottom"],["A C",S,"align-hcenter"],
    ["A V",S,"align-vcenter"],["A D",S,"distribute-h"],["A I",S,"distribute-v"],["A G",P,"align-grid"],["A A",P,"autoroute-all"],["A F",P,"fanout"],["A A",S,"align-dialog"],
    // Altium chords part 2: S T / S C / S P, E G …, U A M, Shift+Space and Tab while moving, pane focus (Mod+1…9 are selection memory).
    ["S T",P,"select-touching"],["S T",S,"select-touching"],["S C",P,"select-connection"],["S C",S,null],["S P",P,"select-physical"],["E S T",S,"select-touching"],["E S P",P,"select-physical"],
    ["E G",P,"prefix"],["E G A",S,"align-dialog"],["E G A",P,"align-dialog"],["E G L",P,"align-left"],["E G I",S,"distribute-v"],["E G G",P,"align-grid"],["U A M",P,"autoroute-room"],["U A M",S,null],
    ["Shift+Space",{...P,dragging:true},"move-corner-mode"],["Shift+Space",{...P,carrying:true},"move-corner-mode"],["Tab",{...P,busy:true},"move-properties"],["Tab",{...S,busy:true},"move-properties"],["Tab",P,null],
    ["Shift+Space",placing,"rotate-cw"],["Tab",routing,"tool-properties"],
    ["F6",P,"focus-part-next"],["Shift+F6",S,"focus-part-prev"],["Mod+K Z",P,"zen-mode"],["Mod+K Right",P,"focus-pane-next"],["Mod+K Left",S,"focus-pane-prev"],["Mod+1",P,"selmem-store-1"],["Mod+2",S,"selmem-store-2"],["Alt+3",P,"selmem-recall-3"],["J 4",S,"camera-recall-4"],["1",P,"view-planning"],
    ["C C",S,"compile"],["C C",P,"compile"],
    ["U",P,"prefix"],["U",S,null],["U T",P,"route"],["U I",P,"route-diffpair"],["U R",P,"length-tune"],["U A A",P,"autoroute-all"],["U A F",P,"fanout"],
    ["U U A",P,"unroute-all"],["U U N",P,"delete-net-copper"],["U U C",P,"unroute-connection"],["U U O",P,"unroute-component"],["U U R",P,"unroute-room"],
    // One macOS rule: Mod (⌘ or Ctrl) wherever Altium uses Ctrl, except ⌃W, ⌃M, ⌃H, which macOS keeps.
    ["Meta+F",P,"find"],["Ctrl+F",P,"find"],["Meta+F",S,"find"],["Meta+Shift+L",{...P,...sel},"align-left"],["Ctrl+Shift+L",{...P,...sel},"align-left"],
    ["Meta+Shift+M",P,"measure-primitives"],["Meta+Left",{...P,...sel},"nudge-left"],["Meta+Shift+G",S,"grid"],
    ["Ctrl+W",P,"route"],["Meta+W",P,null],["Ctrl+M",P,"measure"],["Meta+M",P,null],["Meta+H",P,null],
    // Unchanged Altium keys.
    ["P T",P,"route"],["P W",S,"route"],["T D",P,"drc"],["D R",P,"rules"],["Shift+C",P,"query-clear"],["Shift+C",S,"query-clear"],["X A",P,"deselect"],["L",P,"view-config"]
  ];
  for(const [k,s,id] of want)assert.equal(KM.resolve(k,s),id,"Altium preset: "+k+" on "+s.kind+(s.tool!=="select"?" ("+s.tool+")":""));
  KM.setPlatform(false);assert.equal(hintFor("duplicate","pcb"),"Ctrl+D");assert.equal(hintFor("select-net","pcb"),"Ctrl+H");
  KM.setPlatform(true);assert.equal(hintFor("duplicate","pcb"),"⌘D");assert.equal(hintFor("measure","pcb"),"⌃M");assert.equal(hintFor("flip-board","pcb"),"V, B");KM.setPlatform(false);
  // Status-bar hints name the new prefixes.
  const hk=[],hh=WaffleEditorKeys.create(()=>{},t=>hk.push(t));
  for(const [k,s,re] of [["r",P,/^Reports · M Measure distance   P Measure primitives   S Measure selected objects   B Bill of materials$/],["u",P,/^Route · .*A Auto route….*U Un-route…/],
    ["e",P,/^Edit · D Delete   S Select…   M Move…   G Align…$/],["a",S,/^Align · L Left/],["c",S,/^Project · C Validate project   M Annotate mode$/]]){
    hh.handle(event(k,{},"canvas"),{...s,documentId:"h"+k});assert.match(hk.at(-1),re);hh.clear();
  }
  // The classic preset keeps R rotate, + zoom and Ctrl+D layer controls; KiCad builds on it.
  KM.setPreset("classic");
  assert.equal(KM.resolve("R",P),"rotate");assert.equal(KM.resolve("+",P),"zoom-in");assert.equal(KM.resolve("Ctrl+D",P),"layer-controls");assert.equal(KM.resolve("E D",P),null);
  KM.setPreset("kicad");assert.equal(KM.resolve("R",P),"rotate-ccw","KiCad turns with bare R");assert.equal(KM.resolve("A",P),"library");
  KM.setPreset("vscode");assert.equal(KM.resolve("+",P),"layer-next");assert.equal(KM.resolve("+",S),"zoom-in");
  KM.setPreset("altium");
  console.log("PASS Altium-faithful default preset: "+want.length+" chords (R reports, layers, E/S/M/A/C/U, Ctrl+H, Ctrl+D, Shift+W/V, ⌘ rule).");
}

// KiCad-like: the keys of KiCad 10 for the commands that Waffle has, by what is going on. The tuning keys of each set.
{
  const on=(kind,facts)=>KM.stateOf({kind,canvas:true,...facts}),S=on("schematic"),P=on("pcb"),busy={route:on("pcb",{tool:"route"}),wire:on("schematic",{tool:"route"}),tune:on("pcb",{tool:"length-tune",tuning:true}),
    part:on("pcb",{count:1,rotatable:true}),locked:on("pcb",{count:1,allLocked:true}),held:on("pcb",{tool:"place",held:true}),symbol:on("schematic",{tool:"sch-place"}),moving:on("schematic",{count:1,held:true,dragging:true}),
    "3d":on("pcb",{view3d:true}),"3d part":on("pcb",{view3d:true,count:1}),"sheet part":on("schematic",{count:1})};
  const states={sheet:S,board:P,...busy},check=(set,rows)=>{KM.setPreset(set);for(const [where,keys] of Object.entries(rows))for(const [key,id] of Object.entries(keys))assert.equal(KM.resolve(key,states[where]),id,set+": "+key+", "+where);};
  const both={R:"rotate-ccw","Shift+R":"rotate-cw",E:"board-properties",M:"move-object",G:"drag-object",A:"library",N:"grid-next","Shift+N":"grid-prev","Mod+D":"duplicate","Mod+Shift+V":"paste-special","Mod+Shift+A":"deselect","Mod+Shift+S":"save-as",
    "`":"highlight-net","~":"query-clear",F1:"zoom-in-pointer",F2:"zoom-out-pointer","Mod+-":"zoom-out",Home:"fit",F8:"eco","Mod+Shift+F3":"drc-next","Shift+Left":"camera-pan-left","Mod+Up":"cursor-up-10","Mod+Shift+P":"command-palette",
    PageUp:"zoom-in-pointer",End:null};
  check("kicad",{
    sheet:{...both,W:"route",J:"junction",L:"label",P:"sch-power",T:"sch-text",S:"sch-sheet-symbol",B:"sch-bus",Z:"sch-bus-entry",Q:"sch-noerc",H:"sch-port",I:"sch-line",X:"mirror-x",Y:"mirror-y",U:"rename-object",F:"swap-variant-pick",
      "Mod+L":"sch-offsheet","Alt+Up":"sch-hierarchy-up","Alt+Backspace":"sch-hierarchy-up","Mod+F":"find-text","+":"zoom-in"},
    board:{...both,X:"route",L:"lock",U:"select-connection",B:"repour",6:"route-diffpair",7:"length-tune",8:"length-tune-pair",9:"length-tune-skew","Mod+F":"find","Mod+Shift+X":"via","Mod+Shift+L":"pcb-line","Mod+Shift+H":"pcb-dim-linear",
      "Mod+Shift+K":"pcb-keepout-region","Mod+Shift+T":"label","Alt+Z":"polygon-pour","Shift+C":"pcb-pour-cutout","+":"layer-next","-":"layer-prev",H:"layer-mode","Alt+3":"view-3d",
      D:"prefix","D S E":"board-edit-vertices","D R":"rules"}, // KiCad's D (drag at 45°) would take the D sequences; G drags
    route:{V:"route-via",W:"route-width","Shift+W":"route-width-prev",Q:"route-width-pick","'":"route-via-size","\\":"route-via-size-prev","/":"route-bend","Mod+/":"route-mode","Shift+R":"route-conflict",E:"tool-properties",End:"escape-done",
      R:null,L:null,U:null,B:null,X:null,6:null,"+":"layer-next"},
    wire:{"/":"route-bend","Mod+/":"route-mode",End:"escape-done",L:null,P:null,S:null,T:null,B:null},
    tune:{1:"length-gap-up",2:"length-gap-down",3:"length-amplitude-up",4:"length-amplitude-down",",":"length-miter-down",".":"length-miter-up",Tab:"length-properties","Mod+L":"length-properties",E:null},
    part:{L:"lock",F:"flip-side",R:"rotate-ccw","Mod+Up":"nudge-up",E:"board-properties"},locked:{L:"unlock"},held:{L:"flip-side",F:"flip-side",R:"rotate-ccw","Shift+R":"rotate-cw",E:"move-properties",U:null,B:null,End:"escape-done"},
    "3d":{Z:"view3d-top","Shift+Z":"view3d-bottom",9:"view3d-bottom","+":"zoom-in",L:null},"3d part":{L:"flip-side",F:"view3d-flip"},
    symbol:{X:"mirror-x",Y:"mirror-y",R:"rotate-ccw",E:"tool-properties",L:null,P:null,T:null,S:null},moving:{X:"mirror-x",R:"rotate-ccw",E:"move-properties",L:null,P:null,S:null},"sheet part":{X:"mirror-x",U:"rename-object","Mod+Up":"nudge-up"}});
  // Altium's own: , and . the amplitude, 1 and 2 the mitre. The sets that are not Altium's keep the earlier pairs.
  const pairs=(a,b,m,n)=>({tune:{[a]:"length-amplitude-down",[b]:"length-amplitude-up",[m]:"length-miter-down",[n]:"length-miter-up",3:"length-gap-down",4:"length-gap-up",Tab:"length-properties","[":"length-rounding-down","]":"length-rounding-up"}});
  for(const id of ["altium","rts","vscode","allegro"])check(id,pairs(",",".","1","2"));
  for(const id of ["classic","modern"])check(id,pairs("1","2",",","."));
  for(const id of ["altium","rts","vscode","allegro"])check(id,{board:{"Shift+F12":"pcb-list","Ctrl+Q":"selection-memory","Mod+E":id==="vscode"?"quick-open":"snap-options","Mod+Shift+G":"grid-custom","Mod+Alt+G":"route-gloss",F11:id==="allegro"?"zoom-in":null},
    route:{"Mod+Shift+G":"route-gloss-effort","Shift+F":"route-follow"},sheet:{"Shift+F12":"pcb-list","Ctrl+Q":"selection-memory","Mod+Shift+G":"grid"}});
  KM.setPlatform(true);KM.setPreset("altium");assert.equal(KM.resolve("Meta+Q",P),null,"⌘Q quits");KM.setPlatform(false);
  assert.ok(WaffleKeymapPresets.modernLeftOff.some(([what])=>/Move object, Move selection and Drag/.test(what)));
}

// Shared groups: Classic projects one Altium ordering for both editors and a live route. Ctrl+M stays preset-owned.
{
  const sch={kind:"schematic",tool:"select",canvas:true},pcb={kind:"pcb",tool:"select",canvas:true},route={...pcb,tool:"route",interactive:true},schRoute={...sch,tool:"route",interactive:true},rot={...pcb,tool:"place",interactive:true,rotatable:true,carrying:true};
  const rows=[["P W",sch,"route"],["P T",pcb,"route"],["P T",sch,"sch-text"],["V D",sch,"fit-document"],["Mod+PageDown",pcb,"fit-document"],["Mod+PageDown",sch,"fit-objects"],["T R",pcb,"length-tune"],["T D",sch,"drc"],["Space",route,"route-bend"],["Space",rot,"rotate-ccw"],["Space",pcb,"pan-hold"],["4",route,"route-via-size"],["Backspace",route,"route-back"],["Delete",{...pcb,selected:true,selectionCount:1},"delete"],["PageUp",sch,"zoom-in-pointer"],["Shift+F1",sch,"shortcuts"]];
  for(const preset of ["altium","classic"]){KM.setPreset(preset);for(const [k,s,id] of rows)assert.equal(KM.resolve(k,s),id,preset+" "+k);}
  KM.setPreset("altium");assert.equal(KM.resolve("Ctrl+M",route),"measure");assert.equal(KM.resolve("Ctrl+W",schRoute),"start-wire");assert.equal(KM.resolve("R M",route),"measure");
  KM.setPreset("classic");assert.equal(KM.resolve("Ctrl+M",schRoute),"measure");assert.equal(KM.resolve("Ctrl+W",schRoute),"keep-routing");assert.equal(KM.resolve("R M",route),null);
}

// ------------------------------------------------------------ tables, conflicts, sequence trie
KM.useStorage(memory());
assert.deepEqual(KM.conflicts(),[],"default bindings have no conflicts");
for(const p of KM.presets()){
  KM.setPreset(p.id);
  assert.deepEqual(KM.conflicts().map(c=>c.message),[],p.id+" preset has no conflicts");
  assert.equal(KM.resolve("Mod+Alt+Z",{kind:"pcb",tool:"select",canvas:true}),"history",p.id+" retains the History shortcut");
}
KM.setPreset("altium");
const sch={kind:"schematic",tool:"select",canvas:true},pcb={kind:"pcb",tool:"select",canvas:true};
assert.equal(KM.resolve("P",sch),"prefix");assert.equal(KM.resolve("P W",sch),"route");assert.equal(KM.resolve("P T",pcb),"route");
assert.equal(KM.resolve("P T",sch),"sch-text");assert.equal(KM.resolve("P O",sch),"sch-power");assert.equal(KM.resolve("P V N",sch),"sch-noerc");
assert.equal(KM.resolve("P D L",sch),"sch-line");assert.equal(KM.resolve("P V",pcb),"via");assert.equal(KM.resolve("P S",sch),"sch-sheet-symbol");assert.equal(KM.resolve("P S",pcb),"label");assert.equal(KM.resolve("D U",sch),"eco","D U updates the PCB from a schematic (Altium Design » Update PCB Document)");assert.equal(KM.resolve("D R",sch),"rules","D R opens the Rules and Constraints Editor from either editor");
assert.equal(KM.resolve("T W",pcb),"prefix");assert.equal(KM.resolve("T W S",pcb),"swap-components");
assert.equal(KM.resolve("Ctrl+Alt+S",pcb),"swap-components");assert.equal(KM.resolve("Meta+Alt+S",pcb),"swap-components");
assert.equal(KM.resolve("Alt+F",{...pcb,selected:true}),"swap-variant");
assert.equal(KM.resolve("Space",{...pcb,tool:"route",interactive:true}),"route-bend");
assert.equal(KM.resolve("Space",{...pcb,rotatable:true}),"rotate-ccw");assert.equal(KM.resolve("Space",pcb),"pan-hold");
assert.equal(KM.resolve("Mod+S",sch),"save");assert.equal(KM.resolve("Ctrl+Shift+Z",sch),"redo");
assert.equal(KM.normalize("ctrl+shift+s"),"Ctrl+Shift+S");assert.equal(KM.normalize("Shift+?"),"?");assert.equal(KM.normalize("p, w"),"P W");
assert.equal(KM.normalize("Cmd+Option+F"),"Alt+Meta+F");assert.equal(KM.normalize("Mod++"),"Mod++");
assert.throws(()=>KM.parse("Hyper+Q"),/modifier/);assert.throws(()=>KM.parse("Ctrl+Nope"),/Unknown key/);
assert.equal(KM.display("Mod+Shift+Z"),"Ctrl+Shift+Z");assert.equal(KM.display("P W"),"P, W");
KM.setPlatform(true);assert.equal(KM.display("Mod+Shift+Z"),"⇧⌘Z");assert.equal(KM.display("Ctrl+M"),"⌃M");assert.equal(KM.display("Mod+Alt+S",true),"Option+Command+S");KM.setPlatform(false);
// Hints and menus follow the live map.
assert.equal(hintFor("route","pcb"),"P, T");assert.equal(hintFor("route","schematic"),"P, W");assert.equal(hintFor("rules","schematic"),"D, R");
assert.equal(hintFor("rotate-ccw","schematic"),"Space");assert.equal(hintFor("undo","pcb"),"Ctrl+Z");assert.equal(hintFor("shortcuts","pcb"),"Shift+F1");assert.equal(hintFor("swap-components","pcb"),"T, W, S");
// Length tuning: T R / T I on boards; session keys only while a tuning session is live.
assert.equal(KM.resolve("T R",pcb),"length-tune");assert.equal(KM.resolve("T I",pcb),"length-tune-pair");assert.equal(KM.resolve("T R",sch),null);
const tuning={...pcb,tool:"length-tune",interactive:true,tuning:true};
for(const [k,p] of [[",","1"],[".","2"],["3","3"],["4","4"],["1",","],["2","."],["Tab","Tab"]]){
  const ev=[],hk=WaffleEditorKeys.create((a,q)=>ev.push([a,q]),()=>{}),e=event(k==="Tab"?"Tab":k,{},"canvas");
  hk.handle(e,{...tuning,documentId:"b"});assert.deepEqual(ev,[["length-key",p]]);assert.equal(e.defaultPrevented,true);
}
assert.equal(KM.resolve("1",{...tuning,tuning:false}),null);
const routingPcb={...pcb,tool:"route",interactive:true,canProperties:true};
for(const [k,id] of [["Shift+R","route-conflict"],["*","layer-signal-next"/* Altium: * at any time on boards */],["2","route-via"],["3","route-width"],["4","route-via-size"],[".","route-arc-larger"],[",","route-arc-smaller"]])
  assert.equal(KM.resolve(k,routingPcb),id);
assert.equal(KM.resolve("Space",{...pcb,tool:"route-diffpair",interactive:true}),"route-bend","diff pair routing is routing");
assert.equal(KM.resolve("P I",pcb),"route-diffpair");assert.equal(KM.resolve("T G A",pcb),"repour");assert.equal(KM.resolve("3",sch),null);assert.equal(KM.resolve("Tab",{...pcb,tool:"route",interactive:true,canProperties:true}),"tool-properties");
// When expressions.
const w=KM.compileWhen("pcb && selection.count >= 2 && tool != route || (schematic && !placing)");
assert.equal(w({kind:"pcb",selectionCount:2,tool:"select"}),true);assert.equal(w({kind:"pcb",selectionCount:1,tool:"select"}),false);
assert.equal(w({kind:"pcb",selectionCount:3,tool:"route"}),false);assert.equal(w({kind:"schematic",interactive:false}),true);
assert.equal(KM.compileWhen("myExt.enabled")({myExt:{enabled:true}}),true);assert.throws(()=>KM.compileWhen("pcb &&"),/ends early/);

// ------------------------------------------------------------ override precedence
KM.setBindings("toggle-units",[{key:"Alt+U"}]);
assert.equal(KM.resolve("Alt+U",sch),"toggle-units");assert.equal(KM.resolve("Q",sch),null,"user list replaces the defaults");
KM.setPreset("kicad");assert.equal(KM.resolve("Alt+U",sch),"toggle-units","user overrides apply over the preset");
assert.equal(KM.resolve("X",pcb),"route");assert.equal(KM.resolve("A",pcb),"library");assert.equal(KM.resolve("M",pcb),"move-object");
assert.equal(KM.resolve("P T",pcb),"route","Altium sequences the preset leaves alone remain");assert.equal(KM.resolve("P W",sch),null,"KiCad's P places a power port");
KM.resetCommand("toggle-units");assert.equal(KM.resolve("Mod+U",sch),"toggle-units","reset falls back to the preset");
KM.setPreset("vscode");assert.equal(KM.resolve("Mod+K",sch),"prefix");assert.equal(KM.resolve("Mod+K Mod+S",sch),"keyboard-shortcuts");
assert.equal(KM.resolve("Mod+B",sch),"toggle-left");assert.equal(KM.resolve("Q",sch),"toggle-units","VS Code preset keeps editor bindings");
KM.setPreset("altium");
// ------------------------------------------------------------ VS Code keys (docs/shortcuts.md "VS Code keys")
{
  const sel={...pcb,selected:true,selectionCount:1},route={...pcb,tool:"route",interactive:true};
  // The default keeps Altium meanings and adds the VS Code keys that clash with nothing.
  for(const [k,s,id] of [["Mod+Shift+P",sch,"command-palette"],["Mod+P",pcb,"quick-open"],["Mod+G",pcb,"grid-custom"],["Ctrl+W",pcb,"route"],["Mod+Shift+T",sel,"align-top"],
    ["Mod+Shift+M",pcb,"measure-primitives"],["Mod+PageDown",pcb,"fit-document"],
    ["Mod+B",pcb,"toggle-left"],["Mod+Alt+B",sch,"toggle-right"],["Mod+J",pcb,"messages"],["Mod+K Mod+S",pcb,"keyboard-shortcuts"],["Mod+K Mod+T",sch,"theme-picker"],
    ["Mod+K Z",pcb,"zen-mode"],["Mod+Shift+O",pcb,"goto-object"],["Mod+Shift+E",sch,"focus-projects"],["Mod+Shift+X",pcb,"focus-extensions"],["Mod+Shift+F",pcb,"find-replace"],
    ["Ctrl+Tab",pcb,"doc-next"],["Ctrl+Shift+Tab",sch,"doc-prev"],["Mod+Alt+Right",pcb,"doc-next"],["Mod+F4",pcb,"close-document"],["F2",sel,"rename-object"],
    ["Mod+=",sch,"zoom-in"],["Mod+-",pcb,"zoom-out"],[KM.documentFitBinding[0],pcb,"fit-document"],["Mod+N",sch,"new"],["Ctrl+`",pcb,"toggle-console"],["Mod+?",pcb,"shortcuts"],["Mod+Shift+/",sch,"shortcuts"],
    ["Mod+1",sel,"selmem-store-1"],["Mod+9",sel,"selmem-store-9"]])assert.equal(KM.resolve(k,s),id,"default: "+k);
  assert.equal(KM.resolve("F2",{...pcb,tool:"place",interactive:true}),null,"F2 is free while placing");
  // The VS Code-like preset takes VS Code meanings everywhere.
  KM.setPreset("vscode");
  for(const [k,s,id] of [["Mod+P",pcb,"quick-open"],["Mod+E",sch,"quick-open"],["Mod+G",pcb,"goto-location"],["Mod+Shift+O",sch,"goto-object"],["Mod+T",pcb,"goto-object"],
    ["Mod+F",pcb,"find"],["Mod+F",sch,"find"],["Ctrl+W",pcb,"close-document"],["Ctrl+W",route,"keep-routing"],["Mod+F4",sch,"close-document"],
    ["Mod+Shift+T",sel,"reopen-document"],["A T",sel,"align-top"],["Mod+J",pcb,"messages"],["Mod+Shift+M",pcb,"messages"],["R P",pcb,"measure-primitives"],
    ["Mod+PageDown",pcb,"doc-next"],["Mod+PageUp",sch,"doc-prev"],["V D",pcb,"fit-document"],["V B",pcb,"flip-board"],["Mod+Alt+F",pcb,"find-replace"],
    ["Ctrl+H",pcb,"select-net"],["P T",pcb,"route"],["W",pcb,"route"],["J L",pcb,"goto-location"],["Mod+B",sch,"toggle-left"],["Mod+?",pcb,"shortcuts"],
    ["Mod+1",sel,"selmem-store-1"],["Mod+K Mod+T",pcb,"theme-picker"],["+",pcb,"layer-next"],["Q",sch,"toggle-units"]])assert.equal(KM.resolve(k,s),id,"VS Code preset: "+k);
  assert.equal(KM.resolve("Mod+P",{...pcb}),"quick-open");assert.deepEqual(KM.bindingsFor("print"),[],"print stays on File › Print…");
  KM.setPlatform(true);assert.equal(KM.resolve("Meta+W",pcb),"close-document","⌘W closes the document in the VS Code preset");assert.deepEqual(KM.conflicts(),[]);KM.setPlatform(false);
  for(const p of ["altium","kicad","vscode","rts"]){KM.setPreset(p);assert.ok(KM.resolve("Mod+?",pcb)==="shortcuts","cheat sheet key in "+p);}
  for(const id of ["cheatsheet","shortcuts"])assert.equal(KM.command(KM.successor(id)).action,"shortcuts","a stored tool bar or a script that names "+id);
  const D=globalThis.WaffleKeymapPresets.vscodeDecisions;assert.ok(D.length>=30&&D.every(r=>r.length===5),"every VS Code key decision is documented");
  KM.setPreset("altium");
}
// ------------------------------------------------------------ Allegro-like and Modern (Mac) presets
{
  const KP=globalThis.WaffleKeymapPresets,P={kind:"pcb",tool:"select",canvas:true},S={kind:"schematic",tool:"select",canvas:true};
  const routing={...P,tool:"route",interactive:true,canProperties:true},placing={...P,tool:"place",interactive:true,rotatable:true,carrying:true};
  const sel={...P,selected:true,selectionCount:1},schPlacing={...S,tool:"place",interactive:true,rotatable:true,carrying:true};
  // Zero conflicts on PC and Mac; every binding parses; every bound action exists.
  for(const id of ["allegro","modern"]){
    KM.setPreset(id);assert.equal(KM.preset(),id);
    for(const mac of [false,true]){KM.setPlatform(mac);assert.deepEqual(KM.conflicts().map(c=>c.message),[],id+" has no conflicts ("+(mac?"Mac":"PC")+")");}
    KM.setPlatform(false);assert.deepEqual(KM.table().errors,[],id+": every binding parses");
    assert.equal(KM.resolve("Mod+?",P),"shortcuts","cheat sheet key in "+id);
  }
  for(const [keys,cid] of KP.modern)assert.ok(KM.command(cid),"Modern binds a real command: "+cid+" ("+keys+")");
  for(const [,cid] of KP.allegro)if(cid)assert.ok(KM.command(cid),"preset binds a real command: "+cid);
  for(const [cid] of KP.newCommands)assert.ok(KM.command(cid),"preset command registered: "+cid);
  // Allegro F-key semantics.
  KM.setPreset("allegro");
  for(const [k,s,id] of [["F2",P,"fit"],["F3",P,"route"],["F3",S,"route"],["F4",P,"toggle-right"],["F5",P,null],
    ["F6",P,"escape-done"],["F6",routing,"escape-done"],["F6",placing,"escape-done"],
    ["F7",routing,"route-back"],["F7",P,"undo"],["F7",S,"undo"],
    ["F8",routing,"escape-cancel"],["F9",routing,"escape-cancel"],["F8",placing,"escape-cancel"],["F9",S,"escape-cancel"],
    ["F10",P,"grid"],["F11",P,"zoom-in"],["F12",S,"zoom-out"],["Mod+F4",P,"close-document"],
    ["X",P,"command-bar"],["X",routing,"command-bar"],["X",placing,"command-bar"],["X",S,"command-bar"],["X",schPlacing,"mirror-x"],["X A",P,null],
    ["Ctrl+R",placing,"rotate-ccw"],["Ctrl+R",{...P,selected:true,selectionCount:2,rotatable:true},"rotate-ccw"],["Ctrl+R",{...P,tool:"paste",interactive:true,rotatable:true,carrying:true},"rotate-ccw"],["Ctrl+R",P,"rubber-stamp"],["Meta+R",P,"rubber-stamp"],["Mod+Shift+A",P,"deselect"],
    // The Altium-style default underneath stays.
    ["P T",P,"route"],["T D",P,"drc"],["Backspace",routing,"route-back"],["Escape",routing,"escape"],["Mod+K Mod+T",P,"theme-picker"]])
    assert.equal(KM.resolve(k,s),id,"Allegro preset: "+k+" on "+s.kind+(s.tool!=="select"?" ("+s.tool+")":""));
  assert.equal(hintFor("escape-done","pcb"),"F6");assert.equal(hintFor("escape-cancel","pcb"),"F8");
  const D=KP.allegroDecisions;assert.ok(D.length>=15&&D.every(r=>r.length===5),"every Allegro mapping is documented");
  for(const f of ["F2","F3","F4","F5","F6","F7","F8, F9","F10","F11, F12"])assert.ok(D.some(r=>r[0]===f),"Allegro "+f+" is documented");
  // Modern (Mac): macOS conventions, Figma tool letters, ⌘K palette with ⌘K chords, no Altium sequences.
  KM.setPreset("modern");
  const tuning={...P,tool:"length-tune",interactive:true,tuning:true},dragging={...P,dragging:true,carrying:true,selected:true,selectionCount:1};
  for(const [k,s,id] of [["Mod+S",P,"save"],["Mod+Shift+S",P,"save-as"],["Mod+Z",S,"undo"],["Mod+Shift+Z",P,"redo"],["Mod+C",P,"copy"],["Mod+X",P,"cut"],["Mod+V",P,"paste"],
    ["Mod+A",P,"select-all"],["Mod+F",S,"find"],["Mod+F",P,"find"],["Mod+G",sel,"union-create"],["Mod+W",P,"close-document"],["Mod+W",placing,"close-document"],["Mod+W",routing,"close-document"],["Mod+W",sel,"close-document"],["Mod+W",dragging,"close-document"],["Mod+N",P,"new"],["Mod+O",P,"open"],
    ["Mod+P",P,"print"],["Mod+K",P,"prefix"],["Mod+K Mod+T",P,"theme-picker"],["Mod+K Mod+S",S,"keyboard-shortcuts"],["Mod+Shift+P",P,"command-palette"],
    ["Mod+1",P,"doc-tab-1"],["Mod+9",S,"doc-tab-9"],["Mod+[",P,"view-back"],["Mod+]",P,"view-forward"],["Mod+=",P,"zoom-in"],["Mod+-",P,"zoom-out"],["Mod+0",P,"fit-document"],
    ["Mod+Shift+F",P,"find-replace"],["Mod+J",P,"messages"],["Mod+B",P,"toggle-left"],["Mod+Alt+I",P,"toggle-right"],["Mod+D",sel,"duplicate"],["Mod+E",sel,"find-similar"],
    ["Mod+L",P,"goto-location"],["Mod+L",routing,"command-bar"],["Mod+L",placing,"command-bar"],
    ["R",P,"route"],["R",sel,"route"],["R",placing,"rotate-ccw"],["Shift+R",placing,"rotate-cw"],["Shift+R",routing,"route-conflict"],["V",P,"select"],["V",routing,"route-via"],
    ["P",P,"library"],["W",S,"route"],["W",routing,"route-width-pick"],["N",S,"label"],["T",S,"sch-text"],["T",P,"label"],["M",P,"measure"],["M",routing,"route-mode"],
    ["L",P,"view-config"],["L",sel,"view-config"],["L",dragging,"view-config"],["L",{...P,view3d:true},"view-config"],["L",{...sel,view3d:true},"flip-side"],["L",{...dragging,view3d:true},"flip-side"],["F",sel,"flip-side"],["F",{...sel,view3d:true},"view3d-flip"],
    ["H",P,"pan"],["Space",P,"pan-hold"],["Space",routing,"pan-hold"],["Space",placing,"pan-hold"],["Shift+Space",routing,"route-bend"],
    ["Left",sel,"nudge-left"],["Left",placing,"cursor-left"],["Left",P,"camera-pan-left"],["Alt+A",sel,"align-left"],["]",P,"layer-next"],["]",tuning,"length-rounding-up"],
    ["Escape",routing,"escape"],["Backspace",routing,"route-back"],["Backspace",sel,"delete"],["Shift+Space",dragging,"move-corner-mode"],
    // No Altium sequences or Ctrl-isms.
    ["P T",P,null],["T D",P,null],["X A",P,null],["Ctrl+W",P,"close-document"],["Ctrl+M",P,null],["Ctrl+H",P,null],["F8",P,null]])
    assert.equal(KM.resolve(k,s),id,"Modern preset: "+k+" on "+s.kind+(s.tool!=="select"?" ("+s.tool+")":""));
  // ⌘W is bound in every context on a Mac, so it never falls through to the window's Close (which quits).
  KM.setPlatform(true);
  for(const s of [P,S,sel,placing,routing,tuning,dragging])assert.equal(KM.resolve("Meta+W",s),"close-document","Modern preset: ⌘W closes the tab ("+s.kind+(s.tool!=="select"?", "+s.tool:"")+")");
  KM.setPlatform(false);
  // ⌘K is a prefix whose lead opens the palette at once (editor-keys.js), and menus show ⌘K for the palette.
  const t=KM.table(),mk=t.root.get(KM.parse("Meta+K")[0].key*16+KM.META);
  assert.equal(KM.leadOf(mk,P,true)?.id,"command-palette");assert.ok(KM.isPrefix(mk,P,true));
  KM.setPlatform(true);assert.equal(hintFor("command-palette","pcb"),"⌘K");assert.equal(hintFor("route","pcb"),"R");KM.setPlatform(false);
  {
    const ev=[],hk=WaffleEditorKeys.create((a,q)=>ev.push(a),()=>{});
    hk.handle(event("k",{metaKey:true},"canvas"),{...P,documentId:"lead"});assert.deepEqual(ev,["command-palette"],"⌘K opens the palette at once");
    hk.handle(event("t",{metaKey:true},"canvas"),{...P,documentId:"lead"});assert.deepEqual(ev,["command-palette","theme-picker"],"⌘K ⌘T still runs the chord");
  }
  // No two-key Altium sequences: every sequence starts with ⌘K.
  for(const rec of t.all)if(rec.key.includes(" "))assert.match(rec.key,/^Mod\+K /,"Modern has only ⌘K chords: "+rec.key+" ("+rec.id+")");
  // Modern binds nothing that macOS takes, at any position of any binding (Mod expands to ⌘ and Ctrl). Elsewhere, and on Linux
  // with what GNOME takes, every command that has a key shows one that works, in the key list and in menus.
  const chord=x=>{const c=KM.parse(x)[0];return c.key*16+c.mods;},reserved={mac:new Set(KM.RESERVED.mac.map(chord)),linux:new Set(KM.RESERVED.linux.map(chord))};
  assert.ok(reserved.mac.size>=20&&reserved.linux.size>=8);
  for(const rec of t.all)assert.ok(!rec.seqs.some(q=>q.some(c=>reserved.mac.has(c))),"Modern binds a macOS reserved key: "+rec.key+" ("+rec.id+")");
  for(const [system,keys] of Object.entries(reserved)){
    KM.setPlatform(system);const taken=seq=>seq.some(c=>keys.has(c)),mod=system==="mac"?KM.META:KM.CTRL;
    for(const {id} of KM.presets()){
      KM.setPreset(id);for(const c of KM.commands()){
        const first=KM.table().byCommand.get(c.id)[0];assert.ok(!first||!taken(first.seqs[0]),id+" shows "+c.title+" with "+first?.key+", which "+system+" takes");
        for(const kind of ["pcb","schematic"]){const key=KM.hintKey(c.id,kind);assert.ok(!key||!taken(KM.parse(key).map(x=>x.key*16+(x.mods|(x.mod?mod:0)))),id+" shows "+c.title+" in a menu with "+key+", which "+system+" takes");}
      }
    }
  }
  for(const [system,key] of [["mac","⌥F8"],["linux","Ctrl+F8"],[false,"Alt+F8"]]){KM.setPlatform(system);for(const id of ["altium","rts"]){KM.setPreset(id);assert.equal(hintFor("insights-next","pcb"),key,id+" on "+system);}}
  KM.setPreset("allegro");KM.setPlatform("mac");assert.equal(hintFor("zoom-in","pcb"),"⌘=");assert.equal(KM.resolve("F11",P),"zoom-in");KM.setPlatform(false);assert.equal(hintFor("zoom-in","pcb"),"F11");KM.setPlatform("mac");
  for(const [id,rows] of Object.entries({altium:[["selmem-add-3","⇧3"],["selmem-add-8","⇧⌘8"]],classic:[["nudge-left","⌘←"],["nudge-up-10","⇧⌘↑"],["find-replace","⌥⌘F"],["drag-object","M, D"]],kicad:[["nudge-left","⌘←"],["find-replace","⌥⌘F"],["drag-object","G"]]})){
    KM.setPreset(id);for(const [command,key] of rows)for(const kind of ["pcb","schematic"])
      assert.equal(hintFor(command,kind),command==="selmem-add-8"&&kind==="schematic"?"⇧8":key,id+" "+command+" on a "+kind);
  }
  KM.setPlatform(false);
  // Windows and Linux go on showing Ctrl+H, which works there.
  for(const id of ["classic","kicad"]){KM.setPreset(id);for(const kind of ["pcb","schematic"])assert.equal(hintFor("find-replace",kind),"Ctrl+H",id+" on a "+kind);assert.equal(KM.resolve("Mod+Alt+F",P),"find-replace");}
  // The Ctrl arrows go on nudging, G and M D drag in both editors, and Mod++ zooms in in every set.
  for(const id of ["classic","kicad"]){KM.setPreset(id);for(const s of [P,S])for(const mac of [false,true]){
    KM.setPlatform(mac);const own={...s,selected:true,selectionCount:1};
    for(const [k,want] of [["Ctrl+Left","nudge-left"],["Ctrl+Shift+Down","nudge-down-10"],["Mod+H","find-replace"],[id==="kicad"?"G":"M D","drag-object"]])assert.equal(KM.resolve(k,own),want,id+" "+k+" on "+s.kind);
  }}
  KM.setPlatform(false);
  for(const {id} of KM.presets()){KM.setPreset(id);for(const s of [P,S])assert.equal(KM.resolve("Mod++",s),"zoom-in",id+" Mod++ on "+s.kind);}
  KM.setPreset("modern");
  for(const x of ["Meta+H","Meta+M","Meta+Q","Meta+Tab","Meta+Space","Ctrl+Meta+F","Alt+Meta+Escape","Meta+`"])assert.ok(KM.RESERVED.mac.includes(x),x+" is on the reserved list");
  // Every Modern binding has a documented reason (docs/keymap-modern-mac.md).
  for(const [keys,cid] of KP.modern){const k=KM.normalize(keys);assert.ok(KP.modernWhy[k],"Modern "+k+" ("+cid+") has a reason");}
  KM.setPreset("altium");
}
// Conflicts and shadowing.
KM.setBindings("toggle-units",[{key:"Mod+Z"}]);
let c=KM.conflicts();assert.equal(c.length,1);assert.equal(c[0].type,"conflict");assert.match(c[0].message,/Undo/);
assert.equal(KM.resolve("Mod+Z",sch),"toggle-units","a user binding wins its conflict");
KM.setBindings("toggle-units",[{key:"Mod+Z",when:"pcb"}]);assert.equal(KM.conflicts().length,1);assert.equal(KM.resolve("Mod+Z",sch),"undo");assert.equal(KM.resolve("Mod+Z",pcb),"toggle-units");KM.resetAll();
// Of two keys that the user set the one with the smaller place wins there, whichever command and order; the same place, or
// a key of Waffle's own, is a conflict.
{
  const at=["","schematic","pcb","pcb && view3d","!pcb && !schematic"],ids=["save","undo"],wide=when=>!when?2:when==="pcb && view3d"?0:1;
  for(const a of at)for(const b of at)for(const turn of [false,true]){
    const own=[["save",a],["undo",b]];for(const [id,when] of turn?[...own].reverse():own)KM.addBinding(id,"F11",when);
    for(const s of KM.contexts()){const on=own.filter(([,when])=>KM.statesOf(when)[KM.contexts().indexOf(s)]).sort((x,y)=>wide(x[1])-wide(y[1])),got=KM.resolve("F11",s);
      assert.ok(on.length?on.some(x=>x[0]===got&&wide(x[1])===wide(on[0][1])):!ids.includes(got),JSON.stringify([a,b,s.kind,got]));}
    const meet=KM.statesOf(a).some((v,i)=>v&&KM.statesOf(b)[i]),clash=meet&&wide(a)===wide(b),check=KM.checkKey("F11",a,"save");
    assert.equal(KM.conflicts().length,+clash,a+" / "+b);assert.equal(check.problems.length,+clash);assert.equal(check.notes.length,+(meet&&!clash));KM.resetAll();
  }
  // What the notes say of three keys is what the key map runs, in every state.
  const holds={"In the 3D view":s=>s.view3d,"On boards":s=>s.kind==="pcb","On schematics":s=>s.kind==="schematic","In drawings and panels":s=>s.kind!=="pcb"&&s.kind!=="schematic","Elsewhere on boards":s=>s.kind==="pcb",Elsewhere:()=>true},by=title=>["save","undo","redo"].find(id=>KM.command(id).title===title);
  // (U starts sequences on boards only, V everywhere but in drawings and panels.)
  for(const key of ["F11","U","V"])for(const a of at)for(const b of at)for(const c of at){
    [["save",a],["undo",b],["redo",c]].forEach(([id,when])=>KM.addBinding(id,key,when));
    if(!KM.conflicts().some(c=>c.type==="conflict")){const notes=KM.checkKey(key,a,"save").notes.map(n=>/^(.+), \w+ runs (.+?)(?: first)?\.$/.exec(n).slice(1)),mine=KM.statesOf(a);
      KM.contexts().forEach((s,i)=>{const note=notes.find(([where])=>!where.startsWith("Elsewhere")&&holds[where](s))||!mine[i]&&notes.find(([where])=>where.startsWith("Elsewhere")&&holds[where](s)),got=KM.resolve(key,s);
        if(note||mine[i]&&got!=="prefix")assert.equal(got,note?by(note[1]):"save",JSON.stringify([key,a,b,c,s.kind,notes]));
        // (A command in another place than this key's is named only beside a wider one.)
        const other={undo:b,redo:c}[got];if(key==="F11"&&other!==undefined&&!note)assert.ok(!KM.statesOf(other).some((v,i)=>v&&mine[i]),JSON.stringify([a,b,c,s.kind,got,notes]));});}
    KM.resetAll();
  }
  // A key keeps its place among the others of its command when one before it is removed.
  for(const id of ["align-left","select-all"]){KM.replaceBinding(id,KM.bindingsFor(id)[1],"F11","");const was=KM.bindingsFor(id).map(b=>b.key);assert.equal(was[1],"F11");KM.removeBinding(id,KM.bindingsFor(id)[0]);assert.deepEqual(KM.bindingsFor(id).map(b=>b.key),was.slice(1),id);KM.resetAll();}
  KM.addBinding("toggle-units","P W","");assert.ok(KM.conflicts().length);assert.equal(KM.resolve("P W",sch),"toggle-units");KM.resetAll();
}
KM.setBindings("toggle-units",[{key:"P"}]);c=KM.conflicts();assert.equal(c.length,26+16/*pcb-draw P sequences*/);assert.ok(c.every(x=>x.type==="shadow"));
assert.equal(KM.resolve("P",sch),"prefix","the sequence prefix hides the single key");
KM.setBindings("toggle-units",[{key:"D"}]);assert.equal(KM.resolve("D",sch),"prefix","D U (Update PCB Document) makes D a prefix in schematics too");
assert.equal(KM.conflicts().length,5/*D R, D S E, D K, D U, D C*/);
// A command that acts on the selection, or turns it, says what it needs on the same row as that it edits.
assert.deepEqual(KM.commands().filter(c=>/^(?:selection|turn)$/.test(c.edits)&&!c.needs).map(c=>c.id),[]);
assert.ok(KM.commands().some(c=>c.edits==="selection")&&KM.commands().some(c=>c.edits==="turn"));
// What a command needs from the selection, and how far its key reaches, are on its own row; a name nobody knows is refused.
assert.throws(()=>KM.registerCommand({id:"test:need",title:"x",needs:"somme"}),/^Error: Command test:need: needs "somme" is unknown\. Use one of: some, shown, /);
assert.throws(()=>KM.registerCommand({id:"test:reach",title:"x",reach:"view"}),/: reach "view" is unknown\. Use one of: drawing, lists, tools, views, fields, dialogs\.$/);
KM.registerCommand({id:"test:need",title:"x",needs:["Select a pin.",f=>f.pins>0]});
assert.equal(KM.refusal("test:need",{pins:0}),"Select a pin.");assert.equal(KM.refusal("test:need",{pins:1}),"");KM.unregisterCommand("test:need");
assert.equal(KM.refusal("test:need",{pins:0}),"");assert.equal(KM.refusal("delete",{items:[]}),"Select an object first.");
// A board tool asks for a board before anything else; what is not one is asked only for its own need.
{const board="Open a board layout first.",on=(a,kind,items=[])=>KM.refusal(a,{kind,items,parts:[],pours:[]});
  for(const a of ["via","pcb-pad","pcb-polygon","measure-primitives","measure-selected","polygon-combine","route-diffpair","length-tune-pair","fence-edge","room-move","rooms-fit","arrange-rect","autoroute-net","waffle-icon"])
    for(const kind of ["schematic","drawing","panel"])assert.equal(on(a,kind),board,a+" on a "+kind);
  assert.equal(on("pcb-pad","pcb"),"");assert.match(on("measure-selected","pcb"),/^Select tracks/);
  for(const a of ["measure","route","eco","drc","stackup","board-shape","pcb-annotate","pcb-list","route-gloss-effort","drag-reroute-toggle","view-3d"])assert.equal(on(a,"schematic"),"",a);}
KM.resetAll();assert.deepEqual(KM.conflicts(),[]);

// ------------------------------------------------------------ persistence, import and export
const store=memory();KM.useStorage(store);
KM.setPreset("kicad");KM.addBinding("swap-components","Alt+W");KM.removeBinding("measure",KM.bindingsFor("measure")[0]);
const saved=JSON.parse(store.getItem("atrium-keymap-v1"));
assert.equal(saved.preset,"kicad");assert.deepEqual(saved.bindings["swap-components"],[{key:"Alt+S"},{key:"Mod+Alt+S"},{key:"Alt+W"}]);
assert.deepEqual(saved.bindings.measure,[]);
KM.useStorage(memory());assert.equal(KM.preset(),"altium");assert.equal(KM.resolve("Alt+W",pcb),null);
KM.useStorage(store);assert.equal(KM.preset(),"kicad");assert.equal(KM.resolve("Alt+W",pcb),"swap-components");
const text=KM.exportJSON();KM.useStorage(memory());
const problems=KM.importJSON(JSON.stringify({...JSON.parse(text),bindings:{...JSON.parse(text).bindings,undo:[{key:"Ctrl+Bogus"},{key:"Mod+U",when:"pcb &&"}]}}));
assert.equal(problems.length,2);assert.equal(KM.resolve("Alt+W",pcb),"swap-components");
assert.deepEqual(KM.bindingsFor("undo"),[{key:"Mod+Z",when:"",source:"default"}],"rejected rows leave the preset binding in effect");
assert.equal(KM.resolve("Mod+Z",sch),"undo");
assert.equal(Object.hasOwn(JSON.parse(KM.exportJSON()).bindings,"undo"),false,"a rejected override is never saved as an unbind");
assert.deepEqual(KM.importJSON({...JSON.parse(text),bindings:{...JSON.parse(text).bindings,undo:[]}}),[]);
assert.deepEqual(KM.bindingsFor("undo"),[],"an explicit empty list still clears the binding");
assert.equal(KM.resolve("Mod+Z",sch),null);
assert.throws(()=>KM.importJSON("[1]"),/not a Waffle key map/);
KM.useStorage({getItem(){throw Error("blocked");},setItem(){throw Error("blocked");}});KM.setPreset("vscode");assert.equal(KM.preset(),"vscode","storage failures are ignored");
KM.useStorage(memory());

// ------------------------------------------------------------ extension commands
let ran=0;const reg=KM.registerCommand({id:"ext.hello",title:"Say hello",defaultKeys:"Alt+H",when:"pcb",run:()=>ran++});
assert.equal(KM.resolve("Alt+H",pcb),"ext.hello");assert.equal(KM.resolve("Alt+H",sch),null);
// The keys hand it to the editor as itself; the editor asks what it asks of all, and then runs it (executeKey).
const asked=[],h=WaffleEditorKeys.create((action,param)=>asked.push([action,param]),()=>{});
h.handle(event("h",{altKey:true},"canvas"),{...pcb,documentId:"b"});assert.deepEqual([asked,ran],[[[KM.command("ext.hello"),undefined]],0]);
// Its name says nothing about it: only the editor's own board tools are refused on a sheet.
{const own=KM.registerCommand({id:"fence-report",title:"Fence report",run(){}});assert.equal(KM.refusal(KM.command("fence-report"),{kind:"schematic"}),"");
  assert.notEqual(KM.refusal("fence-report",{kind:"schematic"}),"");own.dispose();}
// It never stands for the editor's action of that name, which many commands have (nudge-left, rooms:rooms-lock): what runs, what it needs and what it edits stay apart.
{const run=()=>{},before=["nudge","room-delete"].map(a=>[KM.edits(a),KM.refusal(a,{kind:"pcb",items:[]}),KM.needs().get(a)]);
  const own=["nudge","room-delete"].map(id=>KM.registerCommand({id,title:id,run,needs:"part",edits:"setting",owner:"a.b"}));
  assert.deepEqual(["nudge","room-delete"].map(a=>[KM.edits(a),KM.refusal(a,{kind:"pcb",items:[]}),KM.needs().get(a)]),before);
  assert.equal(KM.target(KM.command("nudge-left")),"nudge");const nudge=KM.command("nudge");assert.equal(KM.target(nudge),nudge);
  assert.deepEqual([KM.edits(nudge),KM.refusal(nudge,{kind:"pcb",items:[],parts:[]})],["setting","Select a component first."]);own.forEach(o=>o.dispose());}
// A module's key row has all that a built-in one has.
{const row=KM.registerCommand({id:"ext.row",title:"Long title",defaultKeys:[{key:"P F24",label:"Short",anyShift:true,lead:true},"Mod+F24"]});
  const [a,b]=KM.table().byCommand.get("ext.row");assert.deepEqual([a.label,a.anyShift,a.lead,b.label,b.anyShift,b.lead],["Short",true,true,undefined,false,false]);
  assert.match(KM.hintText(KM.table().root.get(KM.table().byCommand.get("ext.row")[0].seqs[0][0]),{...sch},true),/ Short/);row.dispose();}
for(const [field,value] of [["edits","all"],["needs",["Select a pin."]],["repeatable","yes"]])assert.throws(()=>KM.registerCommand({id:"ext.bad",title:"x",[field]:value}),RegExp("Command ext\\.bad: "+field+" "));
assert.throws(()=>KM.registerCommand({id:"undo"}),/built in/);
reg.dispose();assert.equal(KM.resolve("Alt+H",pcb),null);
// Whatever is wrong with a command's keys and contexts is said, a key that cannot be read is left out, and a clash names the command.
{
  const problems=(spec,id="ext.bad")=>{const h=KM.registerCommand({id,title:"Bad",owner:"acme.ext",...spec}),out=h.problems;h.dispose();return out;};
  assert.deepEqual(problems({defaultKeys:"Alt+Shift+F20"}),[]);
  assert.deepEqual(problems({defaultKeys:"Ctrl+Bogus"}),["Unknown key “Bogus”."]);assert.deepEqual(problems({defaultKeys:{key:"Alt+Shift+F20",when:"pcb &&"}}),["Context “pcb &&” ends early."]);
  assert.deepEqual(problems({defaultKeys:{key:"Alt+Shift+F20",when:"pbc"}}),["Unknown context “pbc”."]);assert.deepEqual(problems({when:"selectoin"}),["Unknown context “selectoin”."]);
  assert.deepEqual(problems({defaultKeys:"Ctrl+Z"}),["Control+Z also runs Undo."]);
  assert.match(problems({defaultKeys:"P"}).join(),/^P is hidden by \d+ sequences, such as P, then \S+ \([^)]+\)\.$/);assert.deepEqual(problems({defaultKeys:"Ctrl+Z X"}),["Control+Z, then X hides Control+Z (Undo)."]);
  const bad=KM.registerCommand({id:"ext.bad",title:"Bad",defaultKeys:["Ctrl+Bogus","Alt+Shift+F20"]});assert.deepEqual(KM.bindingsFor("ext.bad").map(b=>b.key),["Alt+Shift+F20"]);assert.deepEqual(KM.table().errors,[]);
  // Another owner cannot take the command; its own owner may register it again, and an old handle does not remove the new one.
  assert.throws(()=>KM.registerCommand({id:"ext.bad",title:"Mine",owner:"acme.ext"}),/belongs to Waffle/);bad.dispose();
  const one=KM.registerCommand({id:"ext.own",title:"One",owner:"acme.ext"}),two=KM.registerCommand({id:"ext.own",title:"Two",owner:"acme.ext"});
  assert.throws(()=>KM.registerCommand({id:"ext.own",title:"Mine",owner:"other.ext"}),/belongs to acme\.ext/);
  one.dispose();assert.equal(KM.command("ext.own").title,"Two");two.dispose();assert.equal(KM.command("ext.own"),null);
  for(const [name,key,text] of [["mac","Mod+Q",/^macOS keeps Command\+Q for itself\./],["mac","Mod+K Mod+H",/^macOS keeps Command\+H for itself\./],["mac","Ctrl+Alt+9 F11",/^macOS keeps F11 for itself\./],["linux","Alt+F8",/^The Linux desktop keeps Alt\+F8 for itself\./],["","Alt+F8",/^(?!.*keeps)/]]){KM.setPlatform(name);assert.match(KM.checkKey(key).problems.join(" "),text);}
  KM.setPlatform("");
  // checkKey and the list of clashes agree on every key that the user gives a command.
  for(const p of KM.presets())for(const key of ["P","Mod+Z","Mod+K","Delete","Tab","Space","X X","Mod+Z Y"]){KM.setPreset(p.id);KM.setBindings("toggle-units",[{key}]);
    const listed=KM.conflicts().filter(c=>[c.a.command,c.b.command].includes("toggle-units"));assert.equal(KM.checkKey(key,"","toggle-units").clashes.length,listed.length,p.id+" "+key);KM.resetAll();}
  KM.setPreset("altium");
}
// A file that is not a key map changes nothing.
KM.addBinding("save","F9");for(const file of ["{}","[]","not json",'{"format":"atrium-keys"}','{"format":"atrium-theme","bindings":{}}','{"name":"Dark","colors":{}}'])assert.throws(()=>KM.importJSON(file),/not a Waffle key map/,file);
assert.ok(KM.bindingsFor("save").some(b=>b.key==="F9"));KM.resetAll();

// ------------------------------------------------------------ no allocation on the hot path (structural)
const t1=KM.table();assert.equal(KM.table(),t1,"the compiled table is reused until the map changes");
KM.setBindings("fit",[{key:"F"}]);assert.notEqual(KM.table(),t1);KM.resetAll();
// ------------------------------------------------------------ keys lazy modules register (rooms, multichannel, bus routing)
// Commands registered after load still have no conflict or hidden key in any preset (KiCad N, RTS D).
{
  const before=KM.preset();
  for(const [id,key,when] of [["rooms:room-move","D M M","pcb"],["rooms:rooms-fit","D M F","pcb"],["multichannel:mc-sync","D M U",""],
    ["multichannel:room-replicate","D M C","pcb"],["bus:neck","N","routing"],["bus:via-pattern","B","routing"],["bus:reverse","Alt+/","routing"]])
    if(!KM.command(id))KM.registerCommand({id,title:id,category:"Test",when,defaultKeys:[{key,when}]});
  for(const p of KM.presets()){KM.setPreset(p.id);for(const mac of [false,true]){KM.setPlatform(mac);assert.deepEqual(KM.conflicts().map(c=>c.message),[],p.id+" with lazy module keys ("+(mac?"Mac":"PC")+")");}}
  KM.setPreset("altium");
  require("../../app/packages/onboarding-compat/vscode-keys.js"); const {sheet} = WaffleVSKeys, help = () => sheet("pcb").flatMap(group=>group.rows.map(row=>row.id));
  const power=net=>({dataset:{action:"sch-power",powerNet:net}});
  assert.equal(KM.menuHintKey(power("GND"),"schematic"),"","a net placement cannot advertise the generic Power Port picker");
  let placed=0;
  const port=KM.registerCommand({id:"power:GND",title:"Place power port: GND",defaultKeys:"Alt+F12",when:"schematic",run:()=>placed++});
  assert.equal(KM.menuHintKey(power("GND"),"schematic"),"Alt+F12");
  assert.equal(KM.menuHintKey(power("VCC"),"schematic"),"");
  assert.ok(KM.hintKey("sch-power","schematic"),"the picker keeps its own shortcut");
  assert.equal(placed,0,"querying a resolved menu binding cannot invoke it");
  port.dispose();
  for(const p of KM.presets()){
    KM.setPreset(p.id);
    // The default and the presets built on it search everything with / (insert-aware on notebook sheets); Classic keeps Insert.
    assert.ok(["insert-palette","search"].includes(KM.resolve("/",pcb)),p.id+" inserts at the pointer or searches");
    assert.equal(KM.resolve(p.id==="kicad"?"Mod+Shift+P":"F1",sch),"command-palette",p.id+" searches commands");
    assert.ok(help().includes("insert-palette")||help().includes("search"),p.id+" documents Insert or Search");
  }
  KM.setPlatform(false);KM.setPreset(before);
}
// ------------------------------------------------------------ a set's own keys and the keys it inherits
// No inherited key, also of a module, meets an own key of the set where both can act: neither the same key nor one that
// starts the other's sequence. (An own key that also starts sequences by itself is marked `lead`.)
{
  const states=KM.contexts(),starts=(a,b)=>a.length<=b.length&&a.every((chord,i)=>chord===b[i]);
  let compared=0;
  for(const {id} of KM.presets().filter(p=>p.id!=="altium")){
    KM.setPreset(id);const all=KM.table().all.filter(r=>!r.command.focus&&!r.command.priority),inherited=all.filter(r=>r.order>=1e4),own=all.filter(r=>r.order<1e4);
    assert.ok(inherited.length&&own.length>5,id+" has "+own.length+" keys of its own and "+inherited.length+" others");
    for(const a of own)for(const b of inherited){
      if(a.id===b.id||!a.seqs.some(x=>b.seqs.some(y=>starts(x,y)&&!(a.lead&&y.length>x.length)||starts(y,x))))continue;
      compared++;const both=states.find(s=>a.test(s,s.canvas)&&b.test(s,s.canvas));
      assert.ok(!both,id+": inherited "+b.key+" ("+b.id+", "+b.when+") meets "+a.key+" ("+a.id+", "+a.when+") in "+JSON.stringify(both));
    }
  }
  assert.ok(compared>10,"the sets share keys with what they inherit: "+compared);KM.setPreset("altium");
}
// ------------------------------------------------------------ the keyboards of other countries
// Every shown key can be pressed on these keyboards, apart from this list: there the layout types another key of the map
// (Shift+1 types 1 on a French keyboard, Ctrl+Shift+/ types Ctrl+?). The commands in `none` have no other key there.
{
  const {LAYOUTS,presses,event}=require("../support/keyboard-layouts.cjs"),states=KM.contexts().filter(s=>s.canvas||s.view3d);
  const us="Mod+Shift+/ Mod+Shift+' Mod+Shift+[ Mod+Shift+]",german="Shift+7 Mod+] Mod+} Mod+{",french="Shift+1 Shift+2 Shift+3 Shift+4 Shift+5 Shift+6 Shift+7 Shift+8 Shift+9 Mod+} Mod+{ Mod+\"";
  const UNREACHABLE={pc:{US:us,UK:"Mod+Shift+/ Mod+Shift+[ Mod+Shift+]",German:german,French:french+" Mod+6",Russian:"Shift+7 Mod+? Mod+} Mod+{ ~"},
    mac:{US:us,UK:us,German:german+" ~",French:french+" ~",Russian:"* Mod+Shift+/ Mod+} Mod+{ Ctrl+` ` ~"}};
  // (On a French keyboard the digit row keeps its digits with Ctrl, though it types " and ' there; only - zooms out.)
  const NONE={"pc French":"doc-tab-6 selmem-store-6","mac Russian":"highlight-net layer-signal-next route-layer-next toggle-console"};
  let checked=0;
  for(const system of ["pc","mac"])for(const layout of Object.keys(LAYOUTS[system])){
    KM.setPlatform(system);
    // By key of the map: the presses that type it and those on its place.
    const near=new Map(),missing=new Set(),none=new Set(),where=system+" "+layout;
    for(const e of presses(system,layout))for(const key of new Set([KM.eventKey(e),KM.eventKey({key:e.key}),KM.eventKey({key:"",code:e.code})])){if(!near.has(key))near.set(key,[]);near.get(key).push(e);}
    for(const {id} of KM.presets()){
      KM.setPreset(id);const {root,all}=KM.table(),works=new Map();
      for(const r of all.filter(r=>!r.command.focus)){
        const s=states.find(s=>r.test(s,s.canvas)&&KM.resolve(r.key,s)===r.id);if(!s)continue;
        const pressed=r.seqs.some(seq=>{let map=root;return seq.every(chord=>{
          const n=map.get(chord),typed=(near.get(chord>>4)||[]).some(e=>KM.nodeFor(map,e,s,s.canvas)===n);map=n.children;return typed;
        });});
        checked++;if(!pressed)missing.add(r.key);works.set(r.id,works.get(r.id)||pressed);
      }
      for(const [command,ok] of works)if(!ok)none.add(command);
      // On a US keyboard a press is the chord on its keys. Only Shift and a digit, which type a symbol, can be two.
      if(layout==="US")for(const e of presses(system,layout)){
        const key=KM.eventKey(e),n=root.get(key*16+KM.eventMask(e,key));
        for(const s of states)if(n&&KM.live(n,s,s.canvas))assert.equal(KM.nodeFor(root,e,s,s.canvas),n,id+": "+JSON.stringify(e)+" on "+where);
        else{const other=KM.nodeFor(root,e,s,s.canvas);assert.ok(!other||!KM.live(other,s,s.canvas)||e.shiftKey&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&e.code.startsWith("Digit"),id+": "+JSON.stringify(e)+" on "+where+" also runs "+other?.bindings[0]?.id);}
      }
      if(layout==="French"){const e=system==="mac"?event("-","Equal",8):event("-","Digit6",1),s={kind:"schematic",tool:"select",canvas:true};
        assert.equal(KM.resolve("Mod+-",s),id==="classic"?null:"zoom-out");assert.equal(KM.firstPass(KM.nodeFor(root,e,s,true)?.bindings||[],s,true)?.id,KM.resolve("Mod+-",s)||undefined,id+": Ctrl+- on "+where);}
    }
    assert.deepEqual([...missing].sort(),UNREACHABLE[system][layout].split(" ").sort(),"keys that cannot be pressed on "+where);
    assert.deepEqual([...none].sort(),(NONE[where]||"").split(" ").filter(Boolean),"commands without a key on "+where);
  }
  assert.ok(checked>20000);KM.setPlatform(false);KM.setPreset("altium");
}
// ------------------------------------------------------------ one key that turns when tapped and pans when held; keys of what is held
{
  const word=id=>[id,KM.command(id).title,...KM.bindingsFor(id).map(b=>KM.describeWhen(b.when))].join(" "),clashes=(key,when,id)=>KM.checkKey(key,when,id).clashes.map(c=>c.command);
  for(const {id} of KM.presets()){
    KM.setPreset(id);assert.match(word("pan-hold"),/hold/i);assert.doesNotMatch(word("pan-hold"),/nothing to rotate/,id+": Space held pans whatever is selected");
    const at=f=>KM.stateOf({kind:"pcb",canvas:true,count:1,rotatable:true,...f});
    assert.equal(KM.resolve("Space",at()),id==="modern"?"pan-hold":"rotate-ccw",id);
    assert.deepEqual(KM.conflicts(),[],id);
    assert.equal(KM.pansToo(event(" ",{},"canvas"),at()),true,id+": Space with a selection also pans");
    // Tab in a mode, during a box drag or with something in hand is the canvas's; at rest it moves on.
    assert.equal(KM.resolve("Tab",KM.stateOf({kind:"schematic",canvas:true})),null,id);
    for(const kind of ["schematic","pcb"])assert.equal(KM.resolve("Tab",KM.stateOf({kind,canvas:true,busy:true})),"move-properties",id+": Tab in Lasso on a "+kind);
  }
  KM.setPreset("altium");assert.deepEqual(clashes("Space","rotatable","save").sort(),["pan-hold","rotate-ccw"],"the user's own key on it still clashes");
  // What Move Object holds on a sheet follows the pointer: two keys for that time clash.
  const moved="schematic && sticky && tool == move-object";KM.setBindings("save",[{key:"X",when:moved}]);KM.setBindings("fit",[{key:"X",when:moved}]);
  assert.ok(clashes("X",moved,"save").includes("fit"),"both run on X while Move Object holds a part on a sheet");KM.resetAll();
  // Altium's own keys for Zen mode and a simulation; Allegro-like keeps its F9.
  const run=(key,kind)=>KM.resolve(key,KM.stateOf({kind,canvas:true}));
  for(const id of ["altium","vscode","rts"]){KM.setPreset(id);assert.deepEqual([run("Alt+F5","pcb"),run("Alt+F5","schematic"),run("F9","schematic"),run("F9","pcb")],["zen-mode","zen-mode","simulate",null],id);}
  KM.setPreset("allegro");assert.equal(run("F9","schematic"),"escape-cancel");KM.setPreset("altium");
  assert.equal(KM.hintKey("zen-mode"),"Mod+K Z","a desktop may keep Alt+F5, so the other key is the one named");
  assert.deepEqual(WaffleKeymapPresets.altiumLeftOff.map(([key])=>key),["Home","Z","O","F3"]);
  for(const [key] of WaffleKeymapPresets.altiumLeftOff)assert.equal(run(key,"schematic"),null,key+" on a sheet");
}
// ------------------------------------------------------------ a sentence names a command, and gets the key it has
{
  const say=(text,at)=>KM.phrase(text,{kind:"pcb",...at}),facts={tool:"route",count:0};
  const plain="No {names} here: DATA[0] of ~{RESET}";
  assert.equal(say("Ready"),"Ready");assert.equal(say(plain),plain,"only the id of a command counts, and brackets without one are text");
  const bend="Click to start routing.[ {route-bend} changes the corner direction.]";
  assert.equal(say(bend,{facts}),"Click to start routing. Space changes the corner direction.");
  KM.setPreset("modern");assert.equal(say(bend,{facts}),"Click to start routing. Shift+Space changes the corner direction.");
  assert.equal(say(bend),say(bend,{facts}),"without the facts it is the key in the first state that has one");
  KM.setPreset("altium");KM.setBindings("route-bend",[]);assert.equal(say(bend,{facts}),"Click to start routing.");
  assert.equal(say("[Press {route-bend}|Click] to turn it; {route-bend}."),"Click to turn it; Turn the next corner.","the second part without a key, and outside brackets the title");
  KM.setBindings("route-bend",[{key:"F9",when:"routing"}]);assert.equal(say(bend,{facts}),"Click to start routing. F9 changes the corner direction.");
  KM.resetAll();
  assert.deepEqual(KM.parts("{escape}[ or {again}] closes, {step} moves",{keys:{escape:"Escape",again:"",step:["J","K"]}}),[{key:"Escape"}," closes, ",{key:"J"}," / ",{key:"K"}," moves"]);
  // Translated first: the sentence in another language has the same ids.
  globalThis.WaffleI18n={text:s=>s===bend?"[Klicken.[ {route-bend} dreht die Ecke.]]":s};
  assert.equal(say(bend,{facts}),"[Klicken. Space dreht die Ecke.]");delete globalThis.WaffleI18n;
  // At the moment it is said, the state of the editor decides.
  globalThis.WaffleNavHost={doc:()=>({kind:"pcb"}),canvas:()=>null,keyState:()=>KM.stateOf({kind:"pcb",canvas:true,tool:"place",held:true,rotatable:true}),in3D:()=>false};
  assert.equal(say("{my-net} placed.[ {of-a-module} moves it.] {n} left"),"{my-net} placed. {n} left","a command that no loaded module has yet has no key, and a name is only a name");
  KM.setPreset("modern");assert.equal(KM.phrase("{rotate-ccw}"),"R");assert.equal(say("{rotate-ccw}",{facts:{count:1}}),"Ctrl+R");
  delete globalThis.WaffleNavHost;KM.setPreset("altium");
}
// ------------------------------------------------------------ Space cycles corner style (Preferences, Routing)
{
  const route=KM.stateOf({kind:"pcb",tool:"route",canvas:true,suggestion:false,suggestTab:false}),drawing=KM.stateOf({...route,tool:"pcb-draw",corners:true}),wire=KM.stateOf({...route,kind:"schematic"});
  const at=(s,key="Space")=>KM.resolve(key,s),saved=KM.exportJSON();
  for(const {id} of KM.presets()){
    KM.setPreset(id);delete globalThis.WafflePref;KM.setPlatform();
    const was=["Space","Shift+Space"].map(k=>at(route,k)),others=[drawing,wire,sch,pcb].map(s=>[at(s),at(s,"Shift+Space")]);
    globalThis.WafflePref={get:(k,d)=>k==="routing.spaceCyclesCorner"||d};KM.setPlatform();
    // The Modern set pans with Space and turns the corner with Shift+Space: there is nothing to exchange.
    assert.deepEqual(["Space","Shift+Space"].map(k=>at(route,k)),id==="modern"?was:["route-mode","route-bend"],id);
    if(id!=="modern")assert.deepEqual(was,["route-bend","route-mode"],id);
    assert.deepEqual([drawing,wire,sch,pcb].map(s=>[at(s),at(s,"Shift+Space")]),others,id+": only while a board is routed");
    for(const id of ["route-mode","route-bend"])assert.equal(at(route,KM.parts("{"+id+"}",{kind:"pcb",facts:{tool:"route",count:0}})[0].key),id,"the key named is the one that does it");
    assert.deepEqual(KM.conflicts(),[],id);
  }
  KM.setPreset("altium");
  assert.deepEqual(KM.bindingsFor("route-bend").map(x=>x.key),["Space"],"the user's rows stay as they are");
  assert.deepEqual(KM.table().byCommand.get("route-bend").map(r=>[r.key,r.row.key]),[["Space","Space"],["Shift+Space","Space"]]);
  KM.setBindings("route-bend",["F9"]);assert.equal(at(route,"Shift+Space"),"route-mode","a command with another key keeps it, and so does the other");KM.resetAll();
  delete globalThis.WafflePref;KM.setPlatform();assert.equal(KM.exportJSON(),saved);
}
// ------------------------------------------------------------ the cheat sheet
{
  KM.setPreset("altium");
  const {sheet}=WaffleVSKeys,rows=kind=>sheet(kind).flatMap(g=>g.rows.map(r=>({...r,group:g.group}))),row=(kind,id)=>rows(kind).find(r=>r.id===id);
  assert.match(row("pcb","route-bend").where,/while routing/i);assert.ok(row("pcb","rotate-ccw").where,"Space is on more than one row");
  assert.equal(row("pcb","save").where,"","Ctrl+S is on one");
  // Keys that apply in other places have a row each: here the two corner commands exchange theirs while a board is routed.
  globalThis.WafflePref={get:(k,d)=>k==="routing.spaceCyclesCorner"||d};KM.setPlatform();
  const corners=id=>rows("pcb").filter(r=>r.id===id).map(r=>[r.keys.join(),/^On boards, while routing$/.test(r.where)]);
  assert.deepEqual(corners("route-bend"),[["Space",false],["Shift+Space",true]]);assert.deepEqual(corners("route-mode"),[["Shift+Space",false],["Space",true]]);
  delete globalThis.WafflePref;KM.setPlatform();
  const list=KM.registerCommand({id:"test-list",title:"Rename in the list",focus:"views",when:"pcb",defaultKeys:"F2"});
  assert.equal(row("pcb","test-list").group,"Lists");assert.match(row("pcb","test-list").where,/Saved views list/);list.dispose();
}
// The shortcuts pages show a key with a backtick in it as such a key: two backticks around it, each with a space.
for(const page of ["shortcuts.md","keymap-modern-mac.md"])assert.doesNotMatch(require("node:fs").readFileSync(require("node:path").join(__dirname,"../../docs",page),"utf8"),/```|[^ `]``/,page);
console.log("PASS key map: conflicts, sequence trie, presets, override precedence, import/export, storage failures, extension commands and platform text.");
function memory(){const m=new Map();return {getItem:k=>m.has(k)?m.get(k):null,setItem:(k,v)=>m.set(k,String(v)),removeItem:k=>m.delete(k)};}
