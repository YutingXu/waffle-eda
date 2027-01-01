#!/bin/zsh
# Click-through safety net for menus and lazily loaded modules (headless Chrome).
# Opens app/index.html in a fresh profile, switches to a schematic or a board, then triggers every
# [data-action] once and checks that it raises no error and visibly does something: a dialog, a tool,
# a status message, a toggled control, a document change or a download request.
#
# Two passes per editor:
#   warm  every action in one session, in menu order (catches errors from state left by earlier actions)
#   cold  every action in its own fresh page (an iframe with cleared storage), so each action runs its
#         module's first load with nothing loaded before it. An action that only works after another
#         action has loaded its module fails here (round-3 bug 4: Update schematics from PCB).
# An action fails when it throws, logs console.error, rejects a promise, leaves "Loading…" behind, or
# shows a "missing feature" message ("unavailable in this build", "Couldn't load …", "did not load", …)
# at any point while it runs: in the status bar (every intermediate text, not only the last one) or
# anywhere new in the page text (dialogs, panels, the Messages dock).
#
# Usage: scripts/click-through.sh [schematic|pcb ...] [--via click|command] [--warm|--cold] [--json]
#   --via click    real clicks on the menu items (default)
#   --via command  the "atrium-command" event used by the command palette and extensions
#   --warm/--cold  run only that pass (default: both)
# Env: CHROME=/path/to/chrome   VTB=virtual-time budget in ms for the warm pass (default 6000000)
#      COLD_VTB=virtual-time budget for the cold pass (default 60000000)
#      CLICK_WALL_TIMEOUT=real seconds per Chromium launch (default 300).
#      APP=/path/to/app (default: this checkout's app/), e.g. to compare against an eager build
#      RENDERER=gpu|2d|auto  Preferences › Display › Renderer for every page (default: the app's own default).
#                            gpu runs Chrome with its GPU (no --disable-gpu) and reports the renderer in use.
# Exit status: 0 when every action passes, 1 otherwise.
root=${0:A:h:h}
via=click; json=0; kinds=(); passes=(warm cold)
while (( $# )); do case $1 in
  --via) via=$2; shift;; --json) json=1;; --warm) passes=(warm);; --cold) passes=(cold);; schematic|pcb) kinds+=$1;; *) print -u2 "unknown argument $1"; exit 2;;
esac; shift; done
(( $#kinds )) || kinds=(schematic pcb)
chrome=${CHROME:-}
for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" "/Applications/Chromium.app/Contents/MacOS/Chromium" ${commands[google-chrome]:-} ${commands[chromium]:-} ${commands[chromium-browser]:-}; do
  [[ -n $c && -z $chrome && -x $c ]] && chrome=$c
done
[[ -x $chrome ]] || { print -u2 "Chrome or Chromium not found; set CHROME=/path/to/chrome"; exit 2; }
tmp=$(mktemp -d "${TMPDIR:-/tmp}/atrium-click.XXXXXX"); trap 'rm -rf $tmp' EXIT
fail=0
gpuflag=--disable-gpu; [[ ${RENDERER:-} == gpu ]] && gpuflag=--ignore-gpu-blocklist
wall=${CLICK_WALL_TIMEOUT:-300}
cold_real=(save save-all save-as save-project-zip export-netlist-kicad export-netlist-protel export-netlist-csv export-idx-baseline export-idf
  messages navigator-panel library-panel find-similar start-page check-design)
timeout_bin=${commands[timeout]:-${commands[gtimeout]:-}}
for t in /opt/homebrew/bin/gtimeout /usr/local/bin/gtimeout; do
  [[ -z $timeout_bin && -x $t ]] && timeout_bin=$t
done
capture() {
  local label=$1 output=$2
  shift 2
  local trace="$output.chrome.log" began=$SECONDS rc
  if [[ -n $timeout_bin ]]; then
    "$timeout_bin" -k 5 "$wall" "$@" > "$output" 2> "$trace"
    rc=$?
  else
    python3 -c 'import subprocess,sys
p=subprocess.Popen(sys.argv[2:])
try:
  rc=p.wait(timeout=float(sys.argv[1]))
except subprocess.TimeoutExpired:
  p.terminate()
  try: p.wait(timeout=5)
  except subprocess.TimeoutExpired:
    p.kill(); p.wait()
  sys.exit(124)
sys.exit(128 - rc if rc < 0 else rc)' "$wall" "$@" > "$output" 2> "$trace"
    rc=$?
  fi
  if (( rc != 0 )); then
    if (( rc == 124 || rc == 137 )); then
      print -u2 -- "$label reached the ${wall}s Chromium wall-clock deadline"
    else
      print -u2 -- "$label Chromium exited $rc"
    fi
    print -u2 -- "Elapsed $((SECONDS - began))s"
    [[ -s $trace ]] && tail -n 12 "$trace" >&2
  fi
  return "$rc"
}
dump_chrome() {
  local label=$1 output=$2
  shift 2
  capture "$label" "$output" "$chrome" --enable-logging=stderr "$@"
}
for kind in $kinds; do
  python3 - "${APP:-$root/app}" "$tmp" "$kind" "$via" "${RENDERER:-}" <<'PY'
import sys,json
app,tmp,kind,via,renderer=sys.argv[1:6]
h=open(app+"/index.html").read()
# ONE: the cold pass loads this page once per action as page.html#one=<action>; storage is cleared
# before any app script runs so each load is a first launch.
pre='''<base href="file://%s/"><script>window.__errs=[];
window.ONE=location.hash.startsWith("#one=")?decodeURIComponent(location.hash.slice(5)):null;
if(ONE){try{localStorage.clear();sessionStorage.clear();}catch{}}
// Counts the workers started, and keeps those asked for something that have not answered yet, with the number of the
// request. A cold frame refuses new ones once it has reported (see settleWorkers).
window.__workers={started:0,closed:false,asked:new Map(),requests:0};
if(window.Worker)window.Worker=class extends Worker{
  constructor(...a){if(__workers.closed)throw Error("The click-through frame has reported");super(...a);__workers.started++;
    this.addEventListener("message",e=>{if(!("progress" in Object(e.data)))__workers.asked.delete(this);});
    this.addEventListener("error",()=>__workers.asked.delete(this));}
  postMessage(...a){super.postMessage(...a);__workers.asked.set(this,++__workers.requests);}
  terminate(){__workers.asked.delete(this);super.terminate();}
};
const RENDERER=%s;if(RENDERER){try{const k="atrium.prefs",o=JSON.parse(localStorage.getItem(k)||"null")||{format:"atrium-prefs",version:1,values:{}};o.values["display.renderer"]=RENDERER;localStorage.setItem(k,JSON.stringify(o));}catch{}}
addEventListener("error",e=>__errs.push("error: "+e.message+" @"+(e.filename||"").split("/").pop()+":"+e.lineno));
addEventListener("unhandledrejection",e=>__errs.push("rejection: "+(e.reason&&e.reason.message||e.reason)));
{const ce=console.error;console.error=(...a)=>{__errs.push("console.error: "+a.map(String).join(" "));ce.apply(console,a);};}
</script>'''%(app,json.dumps(renderer))
probe=r'''
const KIND=%s, VIA=%s, TURN=%s;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
// Exports run in workers, on the real clock, while Chromium's virtual time jumps ahead whenever the page is
// idle: a timer wait of seconds passes in milliseconds. A message task runs at once without moving virtual
// time, so the export waits yield through those and let the page's own timers run every 100 of them.
const tick=()=>new Promise(r=>{const c=new MessageChannel();c.port1.onmessage=()=>r();c.port2.postMessage(0);});
// Some real time for the page's workers and its next frame, and 10 ms for its timers: a script being loaded holds
// virtual time. (With many messages in a row virtual time can jump to the end of its budget.)
const load=()=>new Promise(r=>{const s=document.createElement("script");s.src=TURN;s.onload=s.onerror=()=>{s.remove();r();};document.head.append(s);});
async function turn(){for(let k=0;k<20;k++)await load();await wait(10);}
// Actions that legitimately change nothing in a fresh, unselected starter project.
const QUIET=new Set(["open","close-dialog","copy","cut","duplicate","delete","paste","rotate","redo","undo","fit","fit-objects","fit-document",
  "align-left","align-right","align-top","align-bottom","align-hcenter","align-vcenter","distribute-h","distribute-v","align-grid","make-row","make-column",
  "lock","unlock","union-create","union-break","union-add","flip-side","select-all","snap-options","save","zoom-in","zoom-out","theme-dark","split-close",
  "drc-clear", // drc-clear with no markers is a valid no-op
  // View-only camera commands: turning the view changes no DOM, and Zoom to Selected Object keeps a fitted view.
  "camera-zoom-selection","camera-turn-left","camera-turn-right","camera-turn-reset"]);
// The menu rows of a feature that a browser has not (WaffleNavCommon.showMenuRow): project windows. Any other hidden row fails.
const HIDDEN=new Set(["list-windows","move-tab-to-new-window","merge-all-windows"].map(command=>"butter.windows."+command));
// A module that failed to load, or a feature reported missing, is a failure even with a status.
const MISSING=/unavailable in this build|Couldn.t load|did not load|is not loaded|not available in this build|support is not loaded|on the way/i;
// Board-only actions do nothing on a schematic, and schematic-only ones nothing on a board.
const QUIET_KIND={schematic:new Set(["find-similar","view-config","view-planning","view-3d","layer-mode","flip-board","via","pour-live","dfa-live","z-clearance-overlay","arrange-board","arrange-rect"]),pcb:new Set(["split-wire","junction"])};
const EXPORTS = {
  "save-project-zip": [".zip"],
  "export-netlist-kicad": [".net"],
  "export-netlist-protel": ["-protel.net"],
  "export-netlist-csv": [".csv"],
  "export-idx-baseline": ["-baseline.idx"],
  "export-idf": [".emn", ".emp"],
  // Library and test-netlist exports (#305, #322, #321) show nothing until their worker hands over the file.
  "export-schlib": [".SchLib"],
  "export-pcblib": [".PcbLib"],
  "export-kicad-sym": [".kicad_sym"],
  "export-kicad-mod": [".pretty.zip"],
  "export-ipc356": [".d356"]
};
// A fresh browser Save creates a temporary folder and then downloads its archive.
const COLD_SAVES = new Set(["save", "save-all", "save-as"]);
// The DOM dump can observe a non-empty download request, without writing into Downloads.
// Browser integration separately verifies real completed downloads and reads their contents.
const blobs=new Map(), downloadRequests=[], pickerRequests=[];
const createURL=URL.createObjectURL.bind(URL), revokeURL=URL.revokeObjectURL.bind(URL);
URL.createObjectURL=blob=>{const url=createURL(blob);if(blob instanceof Blob)blobs.set(url,blob.size);return url;};
URL.revokeObjectURL=url=>{blobs.delete(url);revokeURL(url);};
document.addEventListener("click",event=>{
  const link=event.target.closest?.("a[download]");
  if(!link || !blobs.has(link.href))return;
  downloadRequests.push({name:link.download,bytes:blobs.get(link.href)});
  event.preventDefault();
},true);
function exportOutcome(a,from,status,suffixes){
  const files=downloadRequests.slice(from);
  if(suffixes.every(suffix=>files.some(file=>file.bytes>0&&file.name.endsWith(suffix))))return "download requested";
  if(a==="save-project-zip" && document.querySelector('dialog[open]:is([aria-label="Save project first"],[aria-label="Use saved project"])'))
    return "awaiting a save decision";
  if(a.startsWith("export-netlist-") && /^There are no annotated components to list\./.test(status))return "no annotated components";
  if(["export-idf","export-idx-baseline"].includes(a) && status==="Define a closed board outline before exporting to MCAD.")
    return "needs board outline";
  return "";
}
// Every status text while an action runs, so a "missing" message later overwritten (or restored
// by the lazy gate) still counts.
const seen=[];
new MutationObserver(()=>{const t=document.getElementById("status")?.textContent;if(t&&t!=="·")seen.push(t);}).observe(document.getElementById("status"),{childList:true,characterData:true,subtree:true});
const missingCount=()=>((document.body.innerText||"").match(new RegExp(MISSING.source,"gi"))||[]).length;
function sig(){
  const st=document.getElementById("status")?.textContent||"";
  const state=[...document.querySelectorAll("[aria-pressed],[aria-expanded],[aria-checked]")].map(n=>(n.getAttribute("aria-pressed")||"")+(n.getAttribute("aria-expanded")||"")+(n.getAttribute("aria-checked")||"")).join("");
  const dialogs=[...document.querySelectorAll("dialog[open]")].length+":"+[...document.querySelectorAll("dialog")].length;
  return {st,state,dialogs,body:document.body.className+"|"+document.body.dataset.kind+"|"+document.title,theme:(document.documentElement.dataset.theme||"")+"|"+(document.documentElement.dataset.themeId||""),
    camera3d:JSON.stringify([...(globalThis.Waffle3D?.viewers?.values()||[])].map(v=>v.camera?.())),nodes:document.body.getElementsByTagName("*").length,zoom:document.getElementById("zoom-value")?.textContent,
    panels:[...document.querySelectorAll("[hidden]")].length};
}
function cleanup(){
  for(const d of document.querySelectorAll("dialog[open]")){try{d.close();}catch{}}
  // Tools are dockable surfaces rather than dialogs since #250: close them too, so the next command opens its
  // tool afresh instead of reaching the one an earlier command left open.
  const tools=globalThis.WaffleToolSurface;
  for(const id of tools?.list?.()||[]){try{tools.get(id)?.close();}catch{}}
  for(const d of document.querySelectorAll("details[open]"))d.open=false;
  if(document.querySelector('[data-action="split-close"]')&&!document.querySelector('[data-action="split-close"]').disabled)window.dispatchEvent(new CustomEvent("atrium-command",{detail:"split-close"}));
  const c=document.getElementById("canvas");c.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",code:"Escape",bubbles:true}));
}
function toKind(){const t=[...document.querySelectorAll("#document-tabs [data-tab]")].find(t=>t.dataset.kind===KIND);t?.click();}
const actionList=()=>[...new Set([...document.querySelectorAll(".menu-items [data-action],.toolbar [data-action],[role=menuitem][data-action],header [data-action],#tools [data-action]")].map(n=>n.dataset.action))].filter(Boolean);
// What the page still does by itself, such as closing the last action's dialog, must not count as the next one's answer:
// wait until a drawn frame changes nothing. (Chromium tells a dialog that it closed with the next frame, on the real clock.)
async function settle(){
  for(let i=100,last="";i>0&&(last!==(last=JSON.stringify(sig()))||__workers.asked.size);i--){
    for(const running of document.getAnimations())try{running.finish();}catch{} // an endless one cannot finish
    let drawn=false;requestAnimationFrame(()=>{drawn=true;});
    for(let k=50;k>0&&!drawn;k--)await turn();
  }
}
// The app loads some packages only when the page is idle after its first frame (watchEditor in app/lazy.js), and they add
// buttons, such as History. Wait for the button asked for, or until those packages have finished.
async function packages(found=()=>false){
  let begun=false;
  requestAnimationFrame(()=>requestIdleCallback(()=>{begun=true;},{timeout:2000})); // after the app's own request
  const L=globalThis.WaffleLazy,loading=()=>!begun||L?.modules().some(name=>L.pending(name));
  for(let i=600;i>0&&!found()&&loading();i--)await turn();
}
// The errors, status texts (seen) and missing features on the page up to the last judgement. What comes after it, while
// the page is cleaned up or settles, fails the next action, or after the last one that one (lastLook).
let judged=0,shown=0;
const judge=(errs,marks)=>{
  const errors=__errs.slice(errs),missing=seen.splice(0).filter(t=>MISSING.test(t)).map(t=>t.slice(0,90)),now=missingCount();
  if(now>marks)missing.push(("page text: "+((document.body.innerText||"").match(MISSING)||[""])[0]).slice(0,90));
  judged=__errs.length;shown=now;
  return {errors,missing};
};
const lastLook=r=>{
  const {errors,missing}=judge(judged,shown);
  return errors.length||missing.length?{...r,ok:false,skip:undefined,missing:[...r.missing||[],...missing],errors:[...r.errors||[],...errors]}:r;
};
async function runOne(a,loadWait){
  const errs=judged,marks=Math.min(shown,missingCount());
  toKind();await wait(5);await settle();
  const buttons=()=>[...document.querySelectorAll('[data-action="'+a+'"]')].filter(node=>!node.closest("[data-extension]"));
  if(!buttons().length)await packages(()=>buttons().length);
  const candidates=buttons();
  // The cold roster comes from the warm session. A nested menu may still contain
  // commands for another editor even though the active editor cannot offer them.
  const otherScope='[data-scope]:not([data-scope~="'+KIND+'"])';
  const offered=candidates.filter(node=>!node.closest(otherScope));
  if(!offered.length && candidates.length)return {a,skip:"out-of-scope"};
  const n=offered.find(node=>!node.closest(".work-menu [hidden]"));
  if(!n && offered.length)return HIDDEN.has(a)?{a,skip:"hidden"}:{a,ok:false,changed:false,status:"",missing:[],errors:["its menu row is hidden"]};
  const startPageVisible=()=>document.querySelector("dialog.sp-dialog[open]")?.getClientRects().length>0;
  const startPageWasOpen=a==="start-page"&&startPageVisible();
  const suffixes=EXPORTS[a] || (ONE&&COLD_SAVES.has(a)&&!globalThis.WaffleHost?.chooseProjectFolder ? [".zip"] : null);
  // A panel item (data-dock-target) opens a closed panel, brings an open one to the front, or closes the front
  // one (dock.js toggle). Since #249 its check marks an open panel rather than the front one, so bringing a
  // panel forward changes no check: the dock itself must show the step.
  const panelId=!/^toggle-(left|right)$/.test(a)&&n?.dataset.dockTarget;
  const panelView=()=>{
    const D=globalThis.WaffleDock,open=!!D?.panels?.().find(p=>p.id===panelId)?.open,L=open&&D.current?.(),at=L&&D.locate(L,panelId);
    return {open,front:!!at&&at.group.active===panelId&&!document.body.classList.contains("hide-"+at.where)};
  };
  const panelWas=panelId&&panelView();
  const before=JSON.stringify(sig()),from=downloadRequests.length,pickerStart=pickerRequests.length,asked=__workers.requests;
  document.getElementById("status").textContent="·";
  const t0=performance.now();
  try{
    // A disabled menu item is not offered by the menus or the palette either.
    if(VIA==="command"){if(n?.disabled)return {a,skip:"disabled"};window.dispatchEvent(new CustomEvent("atrium-command",{detail:a}));}
    else{if(!n)return {a,skip:"absent"};if(n.disabled)return {a,skip:"disabled"};n.click();}
  }catch(e){__errs.push("throw: "+e.message);}
  // Workers answer on the real clock: wait while "Loading…" stands or a worker asked since the click owes its answer,
  // until an action that has to show something does. One that started nothing is judged at once. (A script being
  // loaded holds virtual time by itself. What the actions below wait for themselves is not asked here.)
  await wait(30);
  const st=()=>document.getElementById("status").textContent;
  const quiet=QUIET.has(a)||QUIET_KIND[KIND].has(a);
  const own=suffixes||panelId||["add-existing","insights-panel","find-similar","start-page"].includes(a), was=JSON.parse(before).st;
  const answered=()=>quiet||own||st()!=="·"||JSON.stringify({...sig(),st:was})!==before;
  const open=()=>/^Loading/.test(st())||!answered()&&[...__workers.asked.values()].some(request=>request>asked);
  for(let i=ONE?2000:600;i>0&&open()&&__errs.length===errs;i--)await turn();
  if(suffixes){
    // Keep the cold frame alive until its save worker and archive request have completed.
    const exportBudget=ONE?20000:6000;
    for(let i=0;i<exportBudget*10&&!exportOutcome(a,from,st(),suffixes)&&__errs.length===errs;i++)await(i%%100===99?wait(10):tick());
  }
  if(a==="add-existing"){
    for(let i=0;i<loadWait&&pickerRequests.length===pickerStart&&__errs.length===errs;i++)await wait(10);
  }
  const panelStepped=()=>!/^Loading/.test(st())&&(panelWas.front?!panelView().open:panelView().front);
  if(panelId){
    for(let i=0;i<loadWait&&!panelStepped()&&__errs.length===errs;i++)await wait(10);
  }
  const insights=a==="insights-panel";
  const insightsInView=()=>{
    const list=document.querySelector(".msg-panel .msg-grid");
    const docId=globalThis.WaffleNavHost?.doc()?.id;
    return list?.getClientRects().length && list===document.activeElement &&
      document.querySelector('#msg-tab-problems[aria-selected="true"]') &&
      globalThis.WaffleMessages?.messages().some(m=>m.group==="Insights"&&m.documentId===docId&&m.insightSummary);
  };
  if(insights){
    // The Messages dock may already be open and render the same number of rows.
    for(let i=0;i<loadWait&&!insightsInView()&&__errs.length===errs;i++)await wait(10);
  }
  const similar=a==="find-similar"&&KIND==="pcb";
  const similarReady=()=>/^Select an object, then Find similar objects/.test(st())||document.querySelector(".pcb-edit-similar[open]");
  if(similar){
    // The selection inspector-demand path does not write "Loading…" to the status.
    for(let i=0;i<loadWait&&!similarReady()&&__errs.length===errs;i++)await wait(10);
  }
  // Check design says what it found once every check has run, some of them in workers (see tick).
  const checked=()=>/^Check design/.test(st());
  if(a==="check-design"){
    for(let i=0;i<loadWait*100&&!checked()&&__errs.length===errs;i++)await(i%%100===99?wait(10):tick());
  }
  if(a==="start-page"&&!startPageWasOpen){
    // Help > Start page opens through Preferences without setting a loading status.
    for(let i=0;i<loadWait&&!startPageVisible()&&__errs.length===errs;i++)await wait(10);
  }
  await wait(30);
  const after=sig();
  const s=st();after.st=s==="·"?JSON.parse(before).st:s;
  const changed=s!=="·"||JSON.stringify(after)!==before;
  const picks=pickerRequests.slice(pickerStart), picker=picks[0];
  const outcome=a==="add-existing" ? (picks.length===1 && picker.multiple &&
    [".wpcb",".wsch",".kicad_pcb"].every(ext=>picker.accept.includes(ext)) &&
    ![".waffle",".prjpcb",".kicad_pro"].some(ext=>picker.accept.includes(ext)) ? "document chooser requested" : "") :
    panelId ? (panelStepped() ? (panelWas.front ? "panel closed" : "panel in front") : "") :
    insights ? (insightsInView() ? "Design Insights shown in the focused Messages dock" : "") :
    similar ? (similarReady() ? "selection hint or matching dialog shown" : "") :
    a==="check-design" ? (checked() ? "design checked" : "") :
    a==="start-page" ? (!startPageWasOpen && startPageVisible() ? "Start Page opened" : "") :
    suffixes?exportOutcome(a,from,s,suffixes):null;
  const {errors:e,missing}=judge(errs,marks);
  if(/^Loading/.test(s))e.push("still loading");
  return {a,ok:!e.length&&!missing.length&&(outcome===null?(changed||quiet):!!outcome),changed,status:s==="·"?"":s.slice(0,90),
    ...(outcome===null?{}:{outcome,downloadRequests:downloadRequests.slice(from)}),
    missing,ms:Math.round(performance.now()-t0),errors:e};
}
async function runAction(a,loadWait){
  if(a!=="insert-palette")return runOne(a,loadWait);
  const button=document.querySelector('[data-action="insert-palette"]');
  const palette=()=>document.getElementById("palette");
  const fail=(result,error)=>({...result,ok:false,skip:undefined,errors:[...(result.errors||[]),error]});
  const menu=button?.closest("details.work-menu");
  if(menu)menu.open=true;
  const available=button && !button.disabled && button.getClientRects().length>0;
  const on=await runOne(a,loadWait);
  const dialog=palette(),input=dialog?.querySelector("[role=combobox]");
  if(!available||!dialog?.open||dialog.dataset.mode!=="insert"||document.activeElement!==input)
    return fail(on,"Insert or Search must be available and focus the open insert palette");
  return on;
}
// Chromium's virtual time never moves again once a frame goes away with a worker it started since virtual time last
// moved, so the cold driver's next frame and its 60 s fallback never run (Export starts its translator worker just as
// its frame reports). Report after a timer that ran with no worker started meanwhile, and start none after that.
async function settleWorkers(){
  for(let i=0,n=-1;i<100&&n!==__workers.started;i++){n=__workers.started;await wait(10);}
  __workers.closed=true;
}
async function probe(){
  await wait(300);
  // Observe the real input request without raising the system dialog.
  HTMLInputElement.prototype.click=function(){
    if(this.type==="file")pickerRequests.push({multiple:this.multiple,accept:this.accept.toLowerCase().split(",")});
  };window.print=()=>{};
  const welcome=document.querySelector("dialog.sp-dialog[open]");
  if(welcome){
    welcome.querySelector('[data-start-action="close"]').click();
    for(let i=0;i<500&&welcome.open;i++)await wait(10);
    if(welcome.open)throw Error("Welcome did not finish opening the editor");
  }
  toKind();await wait(50);judge(0,0);
  if(ONE){cleanup();await wait(50);let r=await runAction(ONE,500);await settleWorkers();r=lastLook(r);parent.postMessage({one:r},"*");return {one:r};}
  await packages();
  const out=[];
  for(const a of actionList()){out.push(await runAction(a,200));cleanup();await wait(10);}
  await settle();out.push(lastLook(out.pop()));
  return {kind:KIND,via:VIA,pass:"warm",count:out.length,actions:actionList(),loaded:Object.keys(globalThis).filter(k=>/^Waffle/.test(k)).length,results:out,
    renderer:globalThis.WaffleCanvasGPUPref?.describe?.()||"2D (canvas-gpu-pref.js not loaded)"};
}
'''%(json.dumps(kind),json.dumps(via),json.dumps("file://"+tmp+"/turn.js"))
open(tmp+"/turn.js","w").close()
h=h.replace("<head>","<head>"+pre,1)
h=h.replace("</body>","<script>%s\nsetTimeout(async()=>{let r;try{r=JSON.stringify(await probe())}catch(e){r=JSON.stringify({fatal:e.message+' '+e.stack});if(ONE){await settleWorkers();parent.postMessage({one:{a:ONE,ok:false,changed:false,status:'',missing:[],errors:['fatal: '+e.message]}},'*')}}const p=document.createElement('pre');p.id='CLICK';p.textContent=r;document.body.append(p)},500)</script></body>"%probe)
open(tmp+"/page.html","w").write(h)
PY
  for pass in $passes; do
    if [[ $pass == cold ]]; then
      # The action list comes from the warm pass when it ran, else from a quick listing run.
      if [[ ! -s $tmp/dom-$kind-warm.html ]]; then
        if ! dump_chrome "$kind cold action listing" "$tmp/dom-$kind-warm.html" --headless=new $gpuflag --no-first-run --use-mock-keychain --allow-file-access-from-files --user-data-dir=$tmp/profile-$kind-list \
          --window-size=1440,900 --virtual-time-budget=${VTB:-6000000} --dump-dom "file://$tmp/page.html"; then
          fail=1; continue
        fi
      fi
      python3 - "$tmp" "$kind" "${cold_real[@]}" <<'PY' || { print "$kind cold: no action list"; fail=1; continue; }
import sys,re,html,json
from pathlib import Path
tmp,kind,*real=sys.argv[1:]
m=re.search(r'<pre id="CLICK">(.*?)</pre>',open(tmp+"/dom-%s-warm.html"%kind).read(),re.S)
acts=json.loads(html.unescape(m.group(1)))["actions"]
Path(tmp, "cold-actions.json").write_text(json.dumps(acts))
driver='''<!doctype html><meta charset="utf-8"><body style="margin:0"><script>
const acts=%s,out=[];
let running=false;
async function runCold(){
  if(running)throw Error("Cold actions already started");
  running=true;
  for(const a of acts){console.info("click-through cold action "+a);const f=document.createElement("iframe");f.style.cssText="border:0;width:1440px;height:900px";
  const r=await new Promise(res=>{const t=setTimeout(()=>res({a,ok:false,changed:false,status:"",missing:[],errors:["no result (page did not finish)"]}),300000);
    onmessage=e=>{if(e.data&&e.data.one&&e.data.one.a===a){clearTimeout(t);res(e.data.one);}};f.src="page.html#one="+encodeURIComponent(a);document.body.append(f);});
  f.remove();out.push(r);}
  const p=document.createElement("pre");p.id="CLICK";p.textContent=JSON.stringify({kind:%s,via:"",pass:"cold",count:out.length,results:out});document.body.append(p);return p.textContent;
}
%s
</script>'''
virtual=[a for a in acts if a not in real]
for page, actions in (("cold", virtual[::4]), ("cold-2", virtual[1::4]), ("cold-3", virtual[2::4]), ("cold-4", virtual[3::4]),
                      ("cold-real", [a for a in acts if a in real])):
    path=Path(tmp, page+".html")
    if actions or page == "cold":
        path.write_text(driver % (json.dumps(actions), json.dumps(kind), "" if page == "cold-real" else "runCold();"))
    else:
        path.unlink(missing_ok=True)
PY
      # Browser workers and cold inspector/panel setup can lag behind Chromium virtual time.
      # Keep those frames alive on a real clock until the request has an observable outcome.
      if [[ -f $tmp/cold-real.html ]]; then
        if ! capture "$kind cold outputs" "$tmp/dom-$kind-cold-real.html" python3 "$root/scripts/click-through-real.py" \
          "$chrome" "$gpuflag" "$tmp/profile-$kind-cold-real" "$tmp/cold-real.html" "$wall"; then
          fail=1; continue
        fi
      fi
      # Four browsers share the actions, two at a time: more side by side is no faster on four cores,
      # and in two rounds each has half as many actions to finish within its own time limit.
      ended=0
      for pair in "cold cold-2" "cold-3 cold-4"; do
        pids=()
        for page in ${=pair}; do
          [[ -f $tmp/$page.html ]] || continue
          dump_chrome "$kind $page" "$tmp/dom-$kind-$page.html" --headless=new $gpuflag --no-first-run --use-mock-keychain --allow-file-access-from-files --user-data-dir=$tmp/profile-$kind-$page \
            --window-size=1440,900 --virtual-time-budget=${COLD_VTB:-60000000} --dump-dom "file://$tmp/$page.html" &
          pids+=$!
        done
        for pid in $pids; do wait $pid || ended=1; done
        (( ended )) && break
      done
      if (( ended )); then fail=1; continue; fi
    else
      if ! dump_chrome "$kind warm" "$tmp/dom-$kind-warm.html" --headless=new $gpuflag --no-first-run --use-mock-keychain --allow-file-access-from-files --user-data-dir=$tmp/profile-$kind \
        --window-size=1440,900 --virtual-time-budget=${VTB:-6000000} --dump-dom "file://$tmp/page.html"; then
        fail=1; continue
      fi
    fi
    python3 - "$tmp/dom-$kind-$pass.html" "$json" "$via" <<'PY' || fail=1
import sys,re,html,json
from pathlib import Path
def read_result(path):
    m=re.search(r'<pre id="CLICK">(.*?)</pre>',path.read_text(),re.S)
    if not m: sys.exit("no result (page did not finish)")
    return json.loads(html.unescape(m.group(1)))
path=Path(sys.argv[1])
r=read_result(path)
if "fatal" in r: print("FATAL",r["fatal"]); sys.exit(1)
if r["pass"]=="cold":
    rows=[row for part in (path, *path.parent.glob(path.stem+"-*.html")) for row in read_result(part)["results"]]
    order=json.loads(path.with_name("cold-actions.json").read_text())
    by_action={row["a"]:row for row in rows}
    if len(by_action)!=len(rows) or by_action.keys()!=set(order):
        sys.exit("cold actions returned duplicate or missing results")
    r.update(count=len(order),results=[by_action[a] for a in order])
if sys.argv[2]=="1": print(json.dumps(r,indent=1))
bad=[x for x in r["results"] if not x.get("skip") and not x["ok"]]
skipped={}
for row in r["results"]:
    if row.get("skip"):
        skipped.setdefault(row["skip"],[]).append(row["a"])
skips=sum(map(len,skipped.values()))
details="; ".join(reason+": "+" ".join(actions) for reason,actions in skipped.items())
print("%s via %s (%s): %d actions, %d passed, %d failed, %d skipped%s"%(r["kind"],sys.argv[3],r["pass"],r["count"],r["count"]-len(bad)-skips,len(bad),skips," ("+details+")" if details else ""))
if r.get("renderer"): print("  board renderer: %s"%r["renderer"])
for x in bad: print("  FAIL %-24s changed=%s status=%r missing=%s errors=%s"%(x["a"],x["changed"],x["status"],x.get("missing"),x["errors"]))
sys.exit(1 if bad else 0)
PY
  done
done
exit $fail
