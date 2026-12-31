"use strict";

globalThis.WaffleWorkbench = (() => {
  const G = globalThis;
  G.WaffleI18n?.define({"status.grid": "Grid {value}", "shell.schematic_points_snap_to_the_grid_change_grid_sp": "Schematic points snap to the grid. Change grid spacing.", "status.snap_off": "Schematic snap grid is off. Change grid spacing.", "status.switch_to_mm": "Switch to mm", "status.switch_to_mil": "Switch to mil", "project.connection_scope": "Connections: {value}", "project.add_to": "Add to {name}", "project.actions_for": "Project actions for {name}"}); // i18n
  const docOf = n => G.WaffleHostDocuments?.docOf ? G.WaffleHostDocuments.docOf(n) : (n?.ownerDocument || (n?.nodeType === 9 ? n : G.document) || null);
  const winOf = n => G.WaffleHostDocuments?.winOf ? G.WaffleHostDocuments.winOf(n) : (docOf(n)?.defaultView || G.window || G);
  const onDoc = fn => {
    if (G.WaffleHostDocuments?.onDocument) return G.WaffleHostDocuments.onDocument(fn);
    if (G.document) fn({type: "attach", doc: G.document, win: G.window || G});
    return () => {};
  };
  const tablist=document.getElementById("document-tabs"),stage=document.getElementById("canvas-stage"),explorerPane=document.getElementById("navigator"),gridReadout=document.getElementById("grid-value"),schSnap=document.querySelector('.status-snap[data-scope="schematic"]');
  let initialProjectEntry=document.getElementById("documents")?.closest(".project-entry")||null;
  const projectsBody=initialProjectEntry?.parentElement||null, projectIds=new WeakMap();
  const projectEntryTemplate=initialProjectEntry?.cloneNode(true)||null;
  if(projectEntryTemplate){
    projectEntryTemplate.querySelector("#project-name")?.removeAttribute("id");
    const docs=projectEntryTemplate.querySelector("#documents");
    if(docs){docs.removeAttribute("id");docs.replaceChildren();}
  }
  const projectEntries=new Map();
  let activateProjectFn=null;
  function wrapProjectEntry(root){
    return {
      root, details:root.querySelector(".project-tree"),
      summary:root.querySelector(".project-tree > summary"),
      title:root.querySelector(".project-tree > summary > .tree-label"),
      docs:root.querySelector(".project-documents")||root.querySelector("#documents"),
      addBtn:root.querySelector('[data-project-menu="add"]'),
      moreBtn:root.querySelector('[data-project-menu="more"]'),
      dirtyDot:null, menuName:null
    };
  }
  const menus=Array.from(document.querySelectorAll(".work-menu"));
  // Without calc-size() (WebKit), shell/ui/whole-pixels.js rounds tabs and menus up as style.css does.
  const roundsInCSS=!globalThis.ResizeObserver||globalThis.CSS?.supports?.("inline-size","calc-size(max-content, size)")!==false;
  const wholePixels=(box,label)=>{if(!roundsInCSS)WaffleLazy.need("WaffleWholePixels").then(w=>w.observe(box,label));};
  for(const m of menus)wholePixels(m.firstElementChild);
  const tabs=new Map();
  let currentId=null, selectDocument=null, activeMenu=null, menuBack=null;
  // WebKit forwards a label's click with detail 0; after a press it is still a pointer action.
  const pointerAt=new WeakMap();
  function motionInput(event, targetDoc = document){
    // Input that waited for a number field to commit is replayed (lazy.js) and still came from the person.
    if(!event.isTrusted&&event.type!=="keydown"&&!globalThis.WaffleLazy?.isReplay?.(event))return;
    const state=targetDoc.documentElement.dataset;
    const now=(winOf(event.target||targetDoc)?.performance||performance).now();
    if(event.type==="pointerdown")pointerAt.set(targetDoc,now);
    const last=pointerAt.get(targetDoc)??-Infinity;
    if(event.type==="keydown" || event.detail===0&&event.type==="click"&&now-last>1000){
      if(state.motionInput!=="keyboard")state.motionInput="keyboard";
    }else if(event.type!=="click"&&state.motionInput)delete state.motionInput;
  }
  if (window.opener && /^#open-project=[0-9a-f]{32}$/.test(window.location.hash)) {
    window.__waffleOpeningProject = true;
    const token = window.location.hash.slice("#open-project=".length);
    window.addEventListener("load", () => globalThis.WaffleLazy.need("WaffleProjectWindows").then(w => w.receive(token)), {once:true});
  }
  const opened=new Set(); // onOpen(fn): refresh checked toggles before a menu shows
  const hoverSubmenus = new WeakSet();
  // Window › Panels: each docked panel's item opens it, brings it to the front, or closes it (dock.js toggle).
  function togglePanel(id) {
    const dock = globalThis.WaffleDock;
    if (dock?.current?.()) dock.toggle(id);
    else globalThis.WaffleLazy.need("WaffleDock").then(dock => dock.toggle(id));
  }
  document.addEventListener("click", e => {
    const button = e.target.closest?.("[data-dock-target]");
    if (!button) return;
    // Before the dock loads, Projects and Properties are the side bars themselves.
    if (!globalThis.WaffleDock?.current?.() && /^toggle-(left|right)$/.test(button.dataset.action)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    globalThis.WaffleWorkbench?.dismiss();
    togglePanel(button.dataset.dockTarget);
  });
  // Components has no module of its own: the command palette and key bindings reach it through this action.
  const componentsAction = () => globalThis.WaffleNavCommon?.ready?.(host => host.registerAction?.("components-panel", () => togglePanel("components")));
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", componentsAction, {once:true}); else queueMicrotask(componentsAction);
  function explorerTarget(e) {
    return e.target.closest?.(":is(#documents,.project-documents) [data-doc], #document-tabs [data-tab], .pane-tabs [data-tab], .project-tree summary, .project-entry, .panel-projects") ||
      (e.target === explorerPane ? explorerPane.firstElementChild : null) || // the empty left pane, as in Altium
      emptyProjectsDock(e.target) || projectsTab(e.target);
  }
  // The Projects tab titles the panel, as its header did: it opens the same menu as the panel background.
  function projectsTab(node) {
    return node?.closest?.('[data-dock-tab="projects"]') ? document.querySelector(".panel-projects") : null;
  }
  // The space below the Projects tree belongs to its dock group: a right-click there is on the tree background.
  function emptyProjectsDock(node) {
    if (!node?.matches?.("#navigator :is(.dock-group,.dock-body)")) return null;
    const panel = node.querySelector(".panel-projects");
    return panel?.getClientRects().length ? panel : null;
  }
  function explorerMenu(e, target, keyboard) {
    e.preventDefault();
    const box = target.getBoundingClientRect();
    const x = keyboard ? box.left + 8 : e.clientX;
    const y = keyboard ? box.bottom : e.clientY;
    const host = globalThis.WaffleNavHost;
    // A right-click leaves focus where it was (Finder): Escape returns there, not to the clicked row.
    // A keyboard menu (Shift+F10, the menu key) has no press before it and returns to the row.
    const press = rightPress && e.timeStamp - rightPress.at < 2000 ? rightPress : null, before = press?.focus;
    rightPress = null;
    const prior = keyboard || !press ? target : before?.isConnected && before !== document.body ? before : null;
    if (!host) return;
    const entry = target.closest(".project-entry"), owner = entryOwner(entry, host);
    if (!owner && projectIds.has(entry)) return; // closed since the panel last synced
    const project = owner?.project ?? host.project(), projectId = owner?.id ?? host.activeProjectId?.();
    if (project) globalThis.WaffleLazy.need("WaffleContextMenu").then(
      menu => menu.explorer(host, target, x, y, {project, projectId, returnFocus:prior, pointer:!keyboard}), error => host.info(error.message));
  }
  // Read before the press focuses the row (Chrome focuses on mousedown; WebKit does not). A press while a
  // menu is open keeps the focus from before that menu.
  let rightPress = null, lastFocus = null;
  document.addEventListener("pointerdown", e => {
    if (e.button !== 2 && !(e.button === 0 && e.ctrlKey)) return;
    if (!document.activeElement?.closest?.(".nav-menu-portal")) lastFocus = document.activeElement;
    rightPress = {at:e.timeStamp, focus:lastFocus};
  }, true);
  document.addEventListener("contextmenu", e => {
    const target = explorerTarget(e);
    if (target) explorerMenu(e, target, false);
  });
  const textField = "textarea,input:not([type]),input:is([type=text],[type=search],[type=url],[type=email],[type=tel],[type=password],[type=number]),[contenteditable=true]";
  let textMenuRequest;
  function textMenu(e, keyboard) {
    const node = e.target.closest ? e.target : e.target.parentElement;
    const d = docOf(node) || document, w = winOf(d);
    const field = node?.closest(textField), selection = w.getSelection?.() || getSelection();
    if (!field && !(selection?.toString().trim() && selection.containsNode(node, true))) return false;
    e.preventDefault();
    const target = field || node, box = target.getBoundingClientRect(), focus = d.activeElement;
    textMenuRequest?.abort();
    const request = textMenuRequest = new AbortController(), stop = () => request.abort();
    // A cold menu must not interrupt typing or an IME composition that began while it loaded.
    for (const type of ["beforeinput", "compositionstart"]) target.addEventListener(type, stop, {signal:request.signal});
    globalThis.WaffleLazy.need("WaffleContextMenu").then(menu => {
      if (!request.signal.aborted && target.isConnected && d.activeElement === focus)
        menu.editing(target, field, keyboard ? box.left : e.clientX, keyboard ? box.bottom : e.clientY, !keyboard);
    }, err => globalThis.WaffleNavHost?.info(err.message)).finally(() => {
      stop(); if (textMenuRequest === request) textMenuRequest = null;
    });
    return true;
  }
  const docCleanups = new WeakMap();
  // A context menu (a right-click, the menu key) opens after its module loads, a promise later. An Escape pressed in
  // between dismisses it before it appears: it must not open afterwards and stay open (context-menu.js asks here).
  // The request ends at the next press or any other key, so a menu opened by those is never refused.
  const contextRequests = new WeakMap();
  const consumeContextRequest = d => { const request = contextRequests.get(d); contextRequests.delete(d); return !!request?.dismissed; };
  onDoc(({type, doc: d, win: w}) => {
    if (!d?.addEventListener) return;
    const win = w || d.defaultView || G;
    if (type === "detach") {
      docCleanups.get(d)?.();
      docCleanups.delete(d);
      return;
    }
    if (docCleanups.has(d)) return;
    const onRequest = () => contextRequests.set(d, {dismissed:false});
    const onIntent = event => {
      const request = contextRequests.get(d);
      if (!request) return;
      if (event.type === "keydown" && event.key === "Escape") request.dismissed = true;
      else if (event.type === "pointerdown" || !["Shift", "Control", "Alt", "Meta"].includes(event.key)) contextRequests.delete(d);
    };
    win.addEventListener?.("contextmenu", onRequest, true);
    win.addEventListener?.("keydown", onIntent, true);
    win.addEventListener?.("pointerdown", onIntent, true);
    const onMotion = event => motionInput(event, d);
    // Classify the input before the editor handles canvas events at window capture.
    for (const ev of ["keydown", "click", "pointerdown", "wheel"]) win.addEventListener?.(ev, onMotion, {capture:true, passive:true});
    const onWinContext = e => {
      if (!e.defaultPrevented && !e.target.closest?.("canvas, .panel-projects, .nav-menu")) textMenu(e, false);
      e.preventDefault();
    };
    const onDocKey = e => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      if (!e.isComposing && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
        const target = d === document ? explorerTarget(e) : null;
        if (target) explorerMenu(e, target, true);
        else if (textMenu(e, true)) return;
      }
      // WebKit search fields can consume Escape before the default dialog dismissal.
      // Preserve a nested editor's Escape handler and each dialog's cancel/discard guard.
      if (e.key !== "Escape" || e.repeat || e.isComposing || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      const dialog = e.target.closest?.("dialog[open]");
      if (!dialog || e.target.matches?.("select")) return;
      e.preventDefault();
      if (dialog.dispatchEvent(new (win.Event || Event)("cancel", {cancelable:true})) && dialog.open) dialog.close();
    };
    win.addEventListener?.("contextmenu", onWinContext);
    d.addEventListener("keydown", onDocKey);
    docCleanups.set(d, () => {
      win.removeEventListener?.("contextmenu", onRequest, true);
      win.removeEventListener?.("keydown", onIntent, true);
      win.removeEventListener?.("pointerdown", onIntent, true);
      for (const ev of ["keydown", "click", "pointerdown", "wheel"]) win.removeEventListener?.(ev, onMotion, {capture:true});
      win.removeEventListener?.("contextmenu", onWinContext);
      d.removeEventListener("keydown", onDocKey);
    });
  });
  function menuState(menu,open,instant){
    if(!globalThis.WaffleSurfaceMotion?.menu(menu,open,instant))menu.open=open;
    menu.querySelector("summary").setAttribute("aria-expanded",String(open));if(!open)closeSubs(menu);
  }
  function dismiss(focus=false,instant=false){
    if(!activeMenu)return;
    const menu=activeMenu,back=menuBack,at=document.activeElement;activeMenu=menuBack=null;menuState(menu,false,instant);
    // Opened with a click, the menu gives the keyboard back to the drawing, also when one of its items was chosen.
    if(focus||back&&(at===document.body||menu.contains(at)))(back||menu.querySelector("summary")).focus();
  }
  function openMenu(menu){
    syncMenuScopes(document.body.dataset.kind);
    const entering=menu!==activeMenu,switching=entering&&!!activeMenu;
    const trigger=menu.querySelector("summary"),opener=globalThis.WaffleShell.opener(trigger);
    const back=activeMenu?menuBack:opener===trigger?null:opener;
    menuBack=null;if(entering)dismiss(false,switching);
    activeMenu=menu;menuBack=back;menuState(menu,true,switching);for(const f of opened)try{f(menu);}catch{}
    if(entering)menuHints(document.body.dataset.kind);
    for (const item of menu.querySelectorAll('[role^="menuitem"]')) item.tabIndex = -1;
    keepFitted(menu.querySelector(".menu-items"));
  }
  // menu-fit: keep menus and submenus inside the window (WaffleContextMenu, lazy; loads on the first open)
  const fit=(l,r,how="fitMenu")=>{const C=globalThis.WaffleContextMenu;if(C)C[how](l,r);else globalThis.WaffleLazy?.need("WaffleContextMenu").then(C=>C[how](l,r),()=>{});};
  const keepFitted=(l,r)=>fit(l,r,"keepFitted");
  // integ-submenu: arrow keys move within one level; Right/Enter opens a submenu, Left/Escape closes it.
  function level(menu,node){return node?.closest?.(".submenu.open > .menu-items")||menu.querySelector(".menu-items");}
  function commands(menu,node){
    const list=level(menu,node);
    return Array.from(list?.children||[]).map(n=>n.classList?.contains("submenu")?n.querySelector(":scope > .submenu-trigger"):n)
      .filter(n=>n&&n.matches?.('[role^="menuitem"]')&&!n.hidden&&!n.disabled&&!n.closest("[hidden]")&&n.getClientRects().length);
  }
  function closeSub(sub) {
    hoverSubmenus.delete(sub);
    sub.classList.remove("open");
    sub.querySelector(":scope > .submenu-trigger")?.setAttribute("aria-expanded", "false");
  }
  function closeSubs(root) {for (const sub of root.querySelectorAll(".submenu.open")) closeSub(sub);}
  function openSub(sub,focus){for(const s of sub.parentElement.querySelectorAll(":scope > .submenu.open"))if(s!==sub)closeSubs(s.parentElement);
    if (focus) hoverSubmenus.delete(sub);
    sub.classList.add("open");sub.querySelector(":scope > .submenu-trigger").setAttribute("aria-expanded","true");
    const inner=sub.querySelector(":scope > .menu-items");sub.classList.remove("flip");keepFitted(inner,sub.querySelector(":scope > .submenu-trigger"));
    // As in a context menu: a submenu with no enabled item takes the focus itself, so Escape closes only the submenu.
    if(focus){const first=commands(sub.closest(".work-menu"),inner)[0];if(first)first.focus();else{inner.tabIndex=-1;inner.focus();}}}
  for(const menu of menus){
    const trigger=menu.querySelector("summary");
    trigger.setAttribute("aria-expanded","false");
    trigger.onclick=event=>{
      event.preventDefault();
      if(activeMenu===menu) dismiss(true);
      else {
        openMenu(menu);
        if (event.detail === 0) commands(menu)[0]?.focus();
        else if (document.activeElement !== trigger) trigger.focus({preventScroll:true});
      }
    };
    menu.addEventListener("pointerenter",event=>{
      if(event.pointerType==="mouse"&&activeMenu?.parentElement===menu.parentElement&&menu!==activeMenu)openMenu(menu);
    });
    menu.addEventListener("click", event => {
      const trigger = event.target.closest?.(".submenu-trigger");
      if (!trigger) return;
      event.preventDefault();
      const sub = trigger.parentElement;
      // Pointer entry often opens the submenu just before a deliberate click.
      const wasHover = hoverSubmenus.delete(sub);
      if (sub.classList.contains("open") && !wasHover) closeSubs(sub.parentElement);
      else openSub(sub, event.detail === 0);
    });
    menu.addEventListener("pointerover", event => {
      const item = event.target.closest?.(".menu-items > *");
      if (!item || event.pointerType !== "mouse") return;
      for (const sub of item.parentElement.querySelectorAll(":scope > .submenu.open")) if (sub !== item) {
        closeSub(sub);
        closeSubs(sub);
      }
      if (item.matches(".submenu:not(.open)")) {
        openSub(item);
        hoverSubmenus.add(item);
      }
    });
    menu.addEventListener("scroll",event=>{for(const s of event.target.querySelectorAll?.(":scope > .submenu.open")||[])openSub(s);},true);
    menu.addEventListener("keydown",event=>{
      if(event.defaultPrevented||event.altKey||event.ctrlKey||event.metaKey)return;
      const key=event.key;
      // Tab leaves the menu from its trigger, including when focus is deep in a submenu.
      if (key === "Tab" && activeMenu === menu) {dismiss(true); return;}
      if (event.shiftKey) return;
      const trig=event.target.closest?.(".submenu-trigger"),inSub=event.target.closest?.(".submenu.open > .menu-items")?.parentElement;
      if(trig&&(key==="ArrowRight"||key==="Enter"||key===" ")){openSub(trig.parentElement,true);event.preventDefault();event.stopPropagation();return;}
      if(inSub&&(key==="ArrowLeft"||key==="Escape")){closeSub(inSub);closeSubs(inSub);inSub.querySelector(":scope > .submenu-trigger").focus();event.preventDefault();event.stopPropagation();return;}
      if(inSub&&key==="ArrowRight"){event.preventDefault();event.stopPropagation();return;}
      if(key==="Escape"){if(!activeMenu)return;dismiss(true);}
      else if(key==="ArrowLeft"||key==="ArrowRight"){
        const available=menus.filter(m=>m.parentElement===menu.parentElement&&!m.closest("[hidden]"));
        const step=key==="ArrowRight"?1:-1,target=available[(available.indexOf(menu)+step+available.length)%available.length];
        if(!target)return;
        if(activeMenu){openMenu(target);commands(target)[0]?.focus();}else target.querySelector("summary").focus();
      }else if(["ArrowDown","ArrowUp","Home","End"].includes(key)){
        openMenu(menu);
        const items=commands(menu,event.target),index=items.indexOf(event.target);
        const dest=key==="Home"?0:key==="End"?items.length-1:key==="ArrowUp"?(index<=0?items.length-1:index-1):(index+1)%items.length;
        items[dest]?.focus();
      }else return;
      event.preventDefault();event.stopPropagation();
    });
  }
  document.addEventListener("click",event=>{
    if(!activeMenu)return;
    if(!activeMenu.contains(event.target)) dismiss();
    else if (event.target.closest("[data-action]")) {
      dismiss(event.detail === 0 && activeMenu.id === "status-grid-menu");
      // Menu commands may load a dialog asynchronously. Give an opened document a
      // reliable focus origin instead of leaving focus on its now hidden menu item.
      if (event.detail === 0 && document.activeElement === document.body) globalThis.WaffleShell?.focusEditor();
    }
  });
  document.addEventListener("focusin",event=>{
    if(activeMenu&&!activeMenu.contains(event.target)) dismiss();
  });
  const narrow=matchMedia("(max-width:620px)");
  let desktopPanels={left:false,right:false};
  function viewportChanged(event){
    const dockActive=!!globalThis.WaffleDock?.current?.();
    for(const side of ["left","right"]){
      const hidden="hide-"+side;
      if(event.matches){
        desktopPanels[side]=document.body.classList.contains(hidden);
        document.body.classList.add(hidden);
      }else document.body.classList.toggle(hidden,desktopPanels[side]);
      const open=!document.body.classList.contains(hidden),expanded=String(open);
      for(const toggle of document.querySelectorAll('[data-action="toggle-'+side+'"]')){
        if(toggle.getAttribute("role")!=="menuitemcheckbox"&&!toggle.hasAttribute("data-checkable"))toggle.setAttribute("aria-expanded",expanded);
      }
      if(!dockActive)globalThis.WaffleNavCommon?.setChecked?.("toggle-"+side,open);
    }
    if(dockActive)globalThis.WaffleDock.syncMenus?.();
  }
  if(narrow.addEventListener)narrow.addEventListener("change",viewportChanged);
  else narrow.addListener?.(viewportChanged);
  tablist.replaceChildren();
  // Keep an active document label available before the first editor refresh.
  const starter=document.createElement("span");starter.id="doc-name";tablist.append(starter);
  function documentIcon() {
    const svg=WaffleNavCommon.icon();
    return {svg,use:svg.firstElementChild};
  }
  async function closeDocumentTab(tab){
    const host=globalThis.WaffleNavHost,project=host?.project(),focused=document.activeElement===tab;
    if(!host)return;
    try {
      const tabs=globalThis.WaffleDocTabs||await WaffleLazy.need("WaffleDocTabs");
      if(host.project()!==project||!tab.isConnected||tab.hidden)return;
      if(await tabs.run(host,"close",{id:tab.dataset.tab,pane:null})&&focused)tablist.querySelector('[aria-selected="true"]:not([hidden])')?.focus();
    } catch(error) { host.info(error.message); }
  }
  function tabEntry(doc){
    const tab=document.createElement("button"),label=document.createElement("span"),close=document.createElement("span");
    tab.type="button";tab.className="document-tab ui-document-tab ui-tab editor-chrome-tab";tab.setAttribute("role","tab");tab.setAttribute("aria-controls","canvas-stage");
    const closeKey=globalThis.WaffleKeymap?.mac?"Backspace":"Delete";
    tab.setAttribute("aria-keyshortcuts","Delete Backspace");
    tab.setAttribute("aria-description","Use " + (globalThis.WaffleKeymap?.display(closeKey,true)||"Delete") + " to close this tab.");
    tab.dataset.tab=doc.id;tab.draggable=true;
    close.className="document-tab-close ui-chrome-action ui-dismiss-glyph";close.setAttribute("aria-hidden","true");
    close.title="Close tab";
    const {svg,use}=documentIcon();
    tab.append(svg,label,close);wholePixels(tab,label);
    tab.onclick=event=>{
      if(close.contains(event.target))closeDocumentTab(tab);
      else selectDocument?.(tab.dataset.tab);
    };
    tab.onauxclick=event=>{if(event.button===1){event.preventDefault();closeDocumentTab(tab);}};
    return {tab,label,use};
  }
  tablist.addEventListener("keydown",event=>{
    if(event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;
    const selected=event.target.closest('[role="tab"]');
    if(!selected)return;
    const options=Array.from(tablist.querySelectorAll(':scope > [role="tab"]:not([hidden])')),at=options.indexOf(selected);
    if(at<0)return;
    if(event.key==="Delete"||event.key==="Backspace"){event.preventDefault();event.stopPropagation();closeDocumentTab(selected);return;}
    const index=event.key==="Home"?0:event.key==="End"?options.length-1:event.key==="ArrowRight"?(at+1)%options.length:event.key==="ArrowLeft"?(at-1+options.length)%options.length:-1;
    if(index<0)return;
    event.preventDefault();event.stopPropagation();const next=options[index];
    next.click();next.focus();
  });
  function syncQuickAccessHints(kind) {
    const C=globalThis.WaffleNavCommon,K=globalThis.WaffleKeymap;
    if(!C||!K)return;
    for(const button of document.querySelectorAll(".quick-access [data-action]")) {
      C.shortcutTitle(button,button.getAttribute("aria-label"),K.hintKey(button.dataset.action,kind));
    }
  }
  let quickHintsPending=false;
  globalThis.WaffleKeymap?.onChange(()=>{
    if(quickHintsPending)return;
    quickHintsPending=true;
    queueMicrotask(()=>{quickHintsPending=false;syncQuickAccessHints(document.body.dataset.kind);});
  });
  function menuHints(kind){
    if(activeMenu)globalThis.WaffleKeymap?.applyMenuHints(activeMenu,kind);
  }
  globalThis.WaffleKeymap?.onChange(()=>menuHints(document.body.dataset.kind));
  let tabDocuments, tabOrder = [];
  const tabOrders = new WeakMap();
  const spatial = () => globalThis.WaffleSpatialMotion;
  const bindTabMotion = motion => motion?.tabs(tablist, order => {
    tabOrder = order;
    const p = globalThis.WaffleNavHost?.project?.();
    if (p) tabOrders.set(p, order);
    globalThis.WaffleDocViews?.rememberOrder(tablist);
  });
  tablist.addEventListener("pointerenter", () => {
    if (spatial()) bindTabMotion(spatial());
    else globalThis.WaffleLazy?.need("WaffleSpatialMotion").then(bindTabMotion, () => {});
  }, {once:true});
  function syncTabs(documents,id) {
    const p = globalThis.WaffleNavHost?.project?.();
    if (p) tabOrder = tabOrders.get(p) || [];
    const motion = spatial();
    const order = motion?.dragOrder(tablist) || tabOrder;
    if (order.length) {
      const byId = new Map(documents.map(doc => [doc.id,doc]));
      const preferred = order.flatMap(key => byId.has(key) ? [byId.get(key)] : []);
      const known = new Set(preferred.map(doc => doc.id));
      documents = [...preferred,...documents.filter(doc => !known.has(doc.id))];
      tabOrder = tabOrder.filter(key => byId.has(key));
      if (p) tabOrders.set(p, tabOrder);
    }
    const moved = tabDocuments && (tabDocuments.length !== documents.length ||
      documents.some((doc,index) => tabDocuments[index].id !== doc.id));
    const apply = () => reconcileTabs(documents,id);
    bindTabMotion(motion);
    if (moved && motion && !motion.dragOrder(tablist)) motion.tabLayout(tablist,apply);
    else apply();
  }
  function reconcileTabs(documents,id) {
    const changed=!Waffle.sameDocumentMetadata(documents,tabDocuments);
    if(!changed&&currentId===id)return;
    if(changed)tabDocuments=Waffle.documentMetadata(documents);
    const focused=document.activeElement;
    starter.remove();
    const previous=tabs.get(currentId);
    if(previous&&currentId!==id)previous.label.removeAttribute("id");
    let insertion=tablist.firstChild;
    const keep=new Set();
    for(const doc of documents){
      keep.add(doc.id);
      let entry=tabs.get(doc.id);
      if(!entry){entry=tabEntry(doc);tabs.set(doc.id,entry);}
      const {tab,label,use}=entry,chosen=doc.id===id;
      if(tab!==insertion)tablist.insertBefore(tab,insertion);else insertion=insertion.nextSibling;
      if(label.textContent!==doc.name)label.textContent=doc.name;
      if(tab.dataset.kind!==doc.kind){
        tab.dataset.kind=doc.kind;use.setAttribute("href",G.WaffleNavCommon.documentIcon(doc.kind));
      }
      tab.title=doc.sourceName||doc.name;
      tab.setAttribute("aria-selected",String(chosen));tab.tabIndex=chosen?0:-1;
      if(chosen){
        label.id="doc-name";
        tab.id="current-document-tab";
        stage.setAttribute("aria-labelledby",tab.id);
        document.body.dataset.kind=doc.kind;
      }else tab.removeAttribute("id");
    }
    for(const [key,item] of tabs)if(!keep.has(key)){item.tab.remove();tabs.delete(key);}
    // The first tab starts in view. Scrolling it forces layout before the menus and panels have finished updating.
    if(currentId!==id && (currentId!==null || id!==documents[0]?.id))tabs.get(id)?.tab.scrollIntoView?.({block:"nearest",inline:"nearest"});
    currentId=id;
    if(focused&&tablist.contains(focused)&&document.activeElement!==focused)focused.focus({preventScroll:true});
  }
  function openProjectDetails(details, summary, event) {
    if (!details) return;
    const body = details.querySelector(":scope > .ui-collapse");
    if (WaffleUI.disclosed(details)) {
      if (body) body.inert = false;
      return;
    }
    const motion = globalThis.WaffleMotionUI;
    if (motion?.disclosure && body) {
      motion.disclosure(details, summary, body, event);
      return;
    }
    details.open = true;
    details.classList.remove("ui-detail-closing");
    summary?.removeAttribute("aria-expanded");
    if (body) body.inert = false;
  }
  projectsBody?.addEventListener("click", event => {
    const trigger = event.target.closest?.("[data-project-menu]");
    if (trigger) {
      const host = globalThis.WaffleNavHost, owner = entryOwner(trigger.closest(".project-entry"), host);
      if (owner) globalThis.WaffleLazy.need("WaffleContextMenu").then(
        menu => menu.projectActions(host, trigger, owner.project, owner.id), error => host.info(error.message));
      return;
    }
    const summary = event.target.closest?.(".project-tree > summary");
    if (!summary) return;
    const chevron = summary.querySelector(".tree-chevron")?.getBoundingClientRect();
    const coarse = event.pointerType ? event.pointerType === "touch" : matchMedia("(any-pointer:coarse)").matches;
    const pad = coarse ? Math.max(4, (44 - (chevron?.width || 12)) / 2) : 4;
    const hitChevron = !!(chevron && event.detail > 0 && event.clientX >= chevron.left - pad && event.clientX <= chevron.right + pad);
    if (hitChevron) return;
    const entry = summary.closest(".project-entry"), id = projectIds.get(entry);
    if (entry?.dataset.active === "false" && id != null) {
      event.preventDefault();
      const details = summary.parentElement;
      Promise.resolve(activateProjectFn?.(id)).then(ok => {
        if (ok !== false && details?.isConnected) openProjectDetails(details, summary, event);
      }, () => {});
    }
  });
  // The open project an entry of the Projects panel stands for, asked of the workspace when a press arrives. The
  // panel syncs in the frame after a change, and a change can replace the project object (Add Existing, undo and
  // redo do), so the panel keeps only each entry's id: a project object kept here would be the one before such a
  // change until that frame, and a menu opened on it would find it closed and open nothing. Null for an entry not
  // synced yet or closed since.
  function entryOwner(entry, host) {
    const id = entry ? projectIds.get(entry) : undefined, session = id != null && host ? host.session(id) : null;
    return session ? {id, project: session.project} : null;
  }
  let treeLoading, latestExplorer;
  function updateProjectEntryLabels(dom, name) {
    if (dom.title && dom.title.textContent !== name) dom.title.textContent = name;
    if (dom.menuName === name) return;
    dom.menuName = name;
    if (dom.docs) dom.docs.setAttribute("aria-label", name + " documents");
    for (const button of [dom.addBtn, dom.moreBtn]) {
      if (!button) continue;
      const add = button.dataset.projectMenu === "add";
      const label = globalThis.WaffleI18n?.t(add ? "project.add_to" : "project.actions_for", {name}) ||
        (add ? "Add to " + name : "Project actions for " + name);
      button.setAttribute("aria-label", label);
      button.dataset.tooltipLabel = label;
    }
  }
  function reconcileProjectEntries(list, select, activate) {
    if (!projectsBody || !projectEntryTemplate) return [];
    const ownerDoc = docOf(projectsBody) || document;
    const activeEl = ownerDoc.activeElement;
    const keep = new Set(), multi = list.length > 1, pairs = [];
    let cursor = projectsBody.firstElementChild, activeDom = null;
    for (const item of list) {
      keep.add(item.id);
      let dom = projectEntries.get(item.id);
      if (!dom) {
        const root = initialProjectEntry || ownerDoc.importNode(projectEntryTemplate, true);
        initialProjectEntry = null;
        dom = wrapProjectEntry(root);
        projectEntries.set(item.id, dom);
      }
      if (item.active) activeDom = dom;
      if (dom.root === cursor) cursor = cursor.nextElementSibling;
      else projectsBody.insertBefore(dom.root, cursor);
      dom.root.dataset.projectId = item.id;
      dom.root.dataset.active = String(!!item.active);
      dom.root.dataset.dirty = String(!!item.dirty);
      if (dom.title) {
        if (item.active) { if (dom.title.id !== "project-name") dom.title.id = "project-name"; }
        else if (dom.title.id === "project-name") dom.title.removeAttribute("id");
      }
      if (dom.docs) {
        if (item.active) { if (dom.docs.id !== "documents") dom.docs.id = "documents"; }
        else if (dom.docs.id === "documents") dom.docs.removeAttribute("id");
      }
      if (dom.summary) {
        const desc = multi ? (item.active ? (item.dirty ? "Active project, unsaved changes" : "Active project") : (item.dirty ? "Unsaved changes" : "")) : "";
        if (desc) dom.summary.setAttribute("aria-description", desc);
        else dom.summary.removeAttribute("aria-description");
      }
      if (multi && item.dirty) {
        if (!dom.dirtyDot && dom.summary) {
          const dot = ownerDoc.createElement("span");
          dot.className = "ui-dot project-dirty-dot"; dot.dataset.tone = "warning";
          dot.dataset.tooltip = "Unsaved changes"; dot.setAttribute("aria-hidden", "true");
          dom.summary.append(dot); dom.dirtyDot = dot;
        }
      } else if (dom.dirtyDot) { dom.dirtyDot.remove(); dom.dirtyDot = null; }
      updateProjectEntryLabels(dom, item.name || item.project.name || "Untitled");
      projectIds.set(dom.root, item.id);
      const onSelect = item.active ? select : docId => activate?.(item.id, docId);
      pairs.push([dom, item, onSelect]);
    }
    let lostFocus = false;
    for (const [id, dom] of projectEntries) if (!keep.has(id)) {
      if (activeEl && dom.root.contains(activeEl)) lostFocus = true;
      projectIds.delete(dom.root);
      globalThis.WaffleProjectTree?.release?.(dom.docs);
      dom.root.remove();
      projectEntries.delete(id);
    }
    if (lostFocus && activeDom) {
      const isReachable = el => !!(el && !el.closest("[inert], [hidden], details:not([open]) > :not(summary)") && el.getClientRects().length);
      const target = [
        activeDom.docs?.querySelector('[aria-current="true"]'),
        activeDom.root.querySelector(".tree-folder > summary"),
        activeDom.summary
      ].find(isReachable);
      target?.focus?.({preventScroll:true});
    }
    return pairs;
  }
  function syncExplorer(project, id, select, revision, refs, projectsList, activate) {
    if (!projectsBody) return;
    if (activate) activateProjectFn = activate;
    const list = Array.isArray(projectsList) && projectsList.length ? projectsList :
      [{id: projectEntries.keys().next().value || "primary", project, name: project.name || "Untitled", dirty: false, active: true, currentId: id, revision, refs}];
    const pairs = reconcileProjectEntries(list, select, activateProjectFn);
    latestExplorer = {pairs};
    const show = tree => {
      for (const [dom, item, onSelect] of latestExplorer.pairs) {
        if (!dom.docs) continue;
        tree.syncPanel(dom.docs, documentIcon, item.project, item.active ? item.currentId : null, onSelect, item.revision, item.refs);
      }
    };
    if (globalThis.WaffleProjectTree) show(WaffleProjectTree);
    else if (!treeLoading && (!globalThis.WaffleNavHost?.isStarter?.() || list.length > 1)) {
      treeLoading = globalThis.WaffleLazy?.need("WaffleProjectTree").then(tree => {treeLoading = null; show(tree);},
        e => {treeLoading = null; globalThis.WaffleNavHost?.info(e.message);});
    }
  }
  function setHidden(node,hidden) {
    if(node.hidden!==hidden)node.hidden=hidden;
  }
  let scopedMenus,menuKind,menuScopeObserver,menuScopeDirty=false;
  function syncMenuScopes(kind) {
    const roots=document.querySelectorAll(".work-menu");
    const pending=menuScopeObserver?.takeRecords().length;
    if(menuScopeObserver&&!pending&&!menuScopeDirty&&menuKind===kind&&scopedMenus.length===roots.length&&
        Array.prototype.every.call(roots,(node,index)=>node===scopedMenus[index]))return;
    // Refresh on a document kind or menu subtree change. Do not observe our own visibility writes.
    menuScopeObserver?.disconnect();
    if(scopedMenus&&typeof MutationObserver==="function")
      menuScopeObserver??=new MutationObserver(()=>{menuScopeDirty=true;});
    scopedMenus=roots;menuKind=kind;menuScopeDirty=false;
    for(const menu of roots){
      if(menu.hasAttribute("data-scope"))setHidden(menu,!G.WaffleNavCommon.inScope(menu.dataset.scope,kind));
      for(const node of menu.querySelectorAll("[data-scope]:not(.menu-items > :is(hr,.submenu))"))
        setHidden(node,!G.WaffleNavCommon.inScope(node.dataset.scope,kind));
      // A menu whose items are all out of scope disappears, and separators never double up or dangle.
      // integ-scope: nested lists first, so a submenu with nothing in scope hides with its separators.
      const lists=Array.from(menu.querySelectorAll(".menu-items")).reverse(),some=new Map();
      for(const list of lists){
        let separator=null,any=false;
        for(const n of list.children){
          if(n.tagName==="HR"){
            if(any&&!separator)separator=n;
            else setHidden(n,true);
            continue;
          }
          if(n.classList.contains("submenu"))
            setHidden(n,!G.WaffleNavCommon.inScope(n.dataset.scope,kind)||!some.get(n.querySelector(":scope > .menu-items")));
          if(n.hidden)continue;
          if(separator){setHidden(separator,false);separator=null;}
          any=true;
        }
        if(separator)setHidden(separator,true);
        some.set(list,any);
      }
      if(lists.length&&!menu.dataset.dynamic)setHidden(menu,!some.get(lists.at(-1)));
      menuScopeObserver?.observe(menu,{subtree:true,childList:true,attributes:true,
        attributeFilter:["hidden","data-scope","data-dynamic","class"]});
    }
  }
  function sync(documents,id,select,grid,unit,snapOn){
    selectDocument=select;
    const priorKind=document.body.dataset.kind;
    syncTabs(documents,id);
    const kind=document.body.dataset.kind;
    if(kind!==priorKind)syncQuickAccessHints(kind);
    if(kind!==priorKind)menuHints(kind);
    for(const node of document.querySelectorAll("[data-scope]:not(.work-menu,.work-menu *)")){
      setHidden(node,!G.WaffleNavCommon.inScope(node.dataset.scope,kind));
    }
    // A divider stands between tools: a kind that hides a whole group shows no second one.
    let tools=false;
    for(const node of document.querySelectorAll("#tools > *"))
      if(node.classList.contains("tool-divider")){setHidden(node,!tools);tools=false;}else tools||=!node.hidden;
    syncMenuScopes(kind);
    // The model grid is millimetres. Display it in the same unit as the coordinates.
    const U=globalThis.Waffle?.units,I=globalThis.WaffleI18n;
    const value=U?U.format(grid,unit):Number(grid.toPrecision(5))+" mm";
    const label=I?I.t("status.grid",{value}):"Grid "+value; // i18n: status.grid
    if(gridReadout&&gridReadout.textContent!==label)gridReadout.textContent=label;
    // The sheet's Snap item shares the board's path (WaffleNavCommon.statusSnap).
    if(schSnap&&kind==="schematic"){
      const on=snapOn!==false,tip=on?"shell.schematic_points_snap_to_the_grid_change_grid_sp":"status.snap_off"; // i18n: shell.schematic_points_snap_to_the_grid_change_grid_sp, status.snap_off
      G.WaffleNavCommon?.statusSnap(schSnap,on,I?I.t(tip):on?"Schematic points snap to the grid. Change grid spacing.":"Schematic snap grid is off. Change grid spacing.");
    }
  }
  // dismiss(): close the open menu (dock.js closes Window › Layouts after a saved layout is chosen).
  // Show a panel for a command that needs it (the Properties menu item, F2 rename, the DRC inspector, Focus Projects): one
  // helper, so a closed panel opens, a folded side bar unfolds and the panel's tab comes to the front (dock.js reveal).
  // Before the dock loads, Projects and Properties are their side bars and cannot be closed: their side unfolds.
  // {front:false} keeps the group's front tab (the DRC inspector beside Messages).
  function revealPanel(id, options) {
    const dock = globalThis.WaffleDock;
    if (dock?.current?.()) return dock.reveal(id, options);
    const side = {projects:"left", properties:"right"}[id];
    if (side && document.body.classList.contains("hide-" + side)) globalThis.WaffleNavHost?.act?.("toggle-" + side);
    return !!side;
  }
  return {sync,syncExplorer,wholePixels,consumeContextRequest,fitMenu:fit,revealPanel,reviewScope:(...args)=>globalThis.WaffleProjectTree?.reviewScope(...args),dismiss,onOpen:f=>{opened.add(f);return ()=>opened.delete(f);}};
})();
