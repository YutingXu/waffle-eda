"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const url = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const tolerance = .5;
const quickActions = ["open","save","undo","redo","history"];
const topControls = {
  ...Object.fromEntries(quickActions.map(action=>[action,`.quick-access button[data-action="${action}"]`])),
  share:"#collab-share"
};

async function measure(page,{peers = 0} = {}) {
  return page.evaluate(({top,peers}) => {
    if (peers) {
      const lock = globalThis.WaffleCollabLock, current = WaffleNavHost.currentId();
      // Feed presence data through the real renderer without starting a network session.
      globalThis.WaffleCollabLock = {manager:()=>({
        docState:()=>({viewers:[]}),
        people:()=>Array.from({length:peers},(_,index)=>({session:"fixture-"+index,name:"Reviewer "+index,viewing:[current],editing:[]}))
      })};
      try {WaffleCollabPresence.paintBadges();}
      finally {globalThis.WaffleCollabLock = lock;}
    }
    const one = selector => document.querySelector(selector);
    const box = element => {
      const r = element?.getBoundingClientRect();
      if (!r || !r.width || !r.height || getComputedStyle(element).visibility !== "visible") return null;
      return {x:r.x,y:r.y,w:r.width,h:r.height};
    };
    const styles = (element, props, pseudo) => {
      if (!element) return {};
      const css = getComputedStyle(element,pseudo);
      return Object.fromEntries(props.map(prop=>[prop,css.getPropertyValue(prop)]));
    };
    const pick = (element, props = []) => ({rect:box(element),...styles(element,props)});
    const all = (selector, map) => [...document.querySelectorAll(selector)].filter(box).map(map);
    const sizing = selector => pick(one(selector),["border-radius","font-size","font-weight","border-top-width","border-left-width"]);
    const icon = (node, centered) => {
      const glyph = [...node.querySelectorAll("svg.icon,img.brand-mark")].find(box);
      if (!glyph) return null;
      const from = box(node), to = box(glyph);
      return {name:node.getAttribute("aria-label") || node.dataset.action || node.dataset.dockTarget || node.className,
        regular:node.matches(".quick-access button,.dock-tab-more,.editor-tabbar .split-button,.document-tab"),
        dx:centered ? to.x + to.w/2 - from.x - from.w/2 : null,dy:to.y + to.h/2 - from.y - from.h/2,glyph:to};
    };
    const iconHosts = [".quick-access button", "#tools > button, #tools [role=group] > button",
      ".dock-tab-more", ".editor-tabbar .split-button", ".editor-tabbar [data-close-tab]",
      "#navigator .pane-heading button", "#properties .pane-heading button", ".view-palette button"];
    const labeledIconHosts = [".appbar .brand", "#collab-share", ".status-grid",
      ".document-tab", ".project-tree > summary", "#documents .doc-row"];
    const icons = [...iconHosts.flatMap(selector=>all(selector,node=>icon(node,true))),
      ...labeledIconHosts.flatMap(selector=>all(selector,node=>icon(node,false)))].filter(Boolean);
    const triangle = one("#tools .has-flyout");
    const tab = one('#document-tabs [role="tab"][aria-selected="true"]');
    const propertyTab = one('[data-dock-tab="properties"]');
    const propertyHeading = box(propertyTab) ? propertyTab.closest(".dock-tabs") : one("#properties > .pane-heading");
    const propertyTitle = box(propertyTab) ? propertyTab : propertyHeading?.querySelector("h2");
    // Projects is titled by its dock tab once the dock loads (every docked panel is a tab, 2026-12-01).
    const projectTab = one('[data-dock-tab="projects"]');
    const projectHeading = box(projectTab) ? projectTab.closest(".dock-tabs") : one(".panel-projects > .pane-heading");
    const projectTitle = box(projectTab) ? projectTab : projectHeading?.querySelector("h2");
    const tabRow = one(".editor-tabbar");
    const strip = one(".layer-bar"), activeLayer = one('.layer-tab.copper[aria-pressed="true"]');
    const tree = all(".project-tree > summary,#documents .doc-row",node => {
      const depth = node.matches(".doc-row") ? 1 + Number(node.dataset.depth || 0) : 0;
      const label = node.querySelector(".tree-label");
      const glyph = [...node.querySelectorAll(".tree-icon,svg.icon")].find(item=>!item.classList.contains("tree-chevron") && box(item));
      const row = box(node), parent = box(one(".panel-projects .panel-body"));
      return {depth,row,label:box(label),chevron:box(node.querySelector(".tree-chevron")),glyph:box(glyph),
        document:node.matches(".doc-row"),weight:getComputedStyle(node).fontWeight,
        selected:node.getAttribute("aria-current") === "true",inset:row.x - parent?.x,radius:styles(node,["border-radius"])["border-radius"]};
    });
    const colorProbe = document.createElement("span");
    colorProbe.hidden = true;
    document.body.append(colorProbe);
    const surface = document.createElement("canvas").getContext("2d",{willReadFrequently:true});
    const rgba = color => {
      if (!color || !CSS.supports("color",color)) return null;
      surface.clearRect(0,0,1,1);
      surface.fillStyle = color;
      surface.fillRect(0,0,1,1);
      return [...surface.getImageData(0,0,1,1).data];
    };
    const resolve = token => {
      colorProbe.style.color = token;
      return getComputedStyle(colorProbe).color;
    };
    const sampleTokens = ["--accent","--focus","--selection","--selection-ink","--raised","--ink","--muted",
      "--chrome","--bar-bg","--panel-head","--pressed","--layer-on","--line","--line-strong","--button-face-hover"];
    const colors = Object.fromEntries(sampleTokens.map(prop=>[prop,rgba(resolve("var("+prop+")"))]));
    for (const selector of [".appbar",".quick-access button","#collab-share",
      ".editor-tabbar",".document-tab[aria-selected=true]","#tools","#tools .tool[aria-pressed=true]",
      ".statusbar",".status-snap",
      "#documents [aria-current=true]","#inspector .pcb-edit-filter .ui-chip"]) {
      const node = one(selector);
      if (!box(node)) continue;
      const css = getComputedStyle(node);
      for (const prop of ["color","backgroundColor","borderTopColor","borderLeftColor"]) colors[selector+" "+prop] = rgba(css[prop]);
    }
    const chipStyles = node=>({height:box(node).h,radius:getComputedStyle(node).borderRadius,
      pressed:node.getAttribute("aria-pressed") === "true",hovered:node.matches(":hover"),
      fill:rgba(getComputedStyle(node).backgroundColor),outline:rgba(getComputedStyle(node).borderTopColor),ink:rgba(getComputedStyle(node).color),
      width:getComputedStyle(node).borderTopWidth});
    const chips = all("#inspector .pcb-edit-filter .ui-chip",chipStyles);
    const filter = one(".pcb-edit-filter-section"), filterHeading = filter?.querySelector(".inspect-section-heading");
    const filterBar = filter?.querySelector(".pcb-edit-filter"), filterAction = filterHeading?.querySelector(".selection-filter-all");
    const filterBody = box(filter?.querySelector(".ui-collapse")), barBox = box(filterBar), nextSection = box(filter?.nextElementSibling);
    const chipBoxes = all("#inspector .pcb-edit-filter .ui-chip",box);
    const layerDivider = one(".layer-group-divider");
    const activeTool = one('#tools .tool[aria-pressed="true"]');
    const chip = one("#inspector .pcb-edit-filter .ui-chip");
    const picker = one(".layer-menu-button");
    const hits = (node,scope) => {
      if (!box(node)) return null;
      const r = node.getBoundingClientRect(), x = r.left + r.width/2;
      const target = y => document.elementFromPoint(x,y)?.closest("button") === node;
      return {top:target(r.top-.5),bottom:target(r.bottom+.5),outside:scope && target(scope.getBoundingClientRect().top-.5)};
    };
    const indicators = {
      tab:rgba(styles(tab,["background-color"],"::after")["background-color"]),
      tool:rgba(styles(activeTool,["background-color"])["background-color"]),
      strong:rgba(resolve("var(--accent-strong,var(--primary))"))
    };
    const snap = one(".statusbar .status-snap");
    const snapInk = getComputedStyle(snap.querySelector(".status-snap-dot")).backgroundColor;
    const zero = one('#status-problems[data-state="ok"]');
    // Keycaps are measured on the palette's footer (the app bar has no Search field since 2026-11-23).
    const search = one(".nav-palette[open] .nav-palette-foot-btn:has(.ui-shortcut)"), share = one(top.share), shortcut = search?.querySelector(".ui-shortcut");
    const inlineText = node => {
      if (!node) return null;
      const range = document.createRange();
      range.selectNodeContents(node);
      return {rect:box(node),rects:[...range.getClientRects()].filter(r=>r.width && r.height).map(r=>({x:r.x,y:r.y,w:r.width,h:r.height})),
        text:node.textContent.trim()};
    };
    const snapColors = {snap:rgba(snapInk),zero:zero && rgba(getComputedStyle(zero).color),
      accent:rgba(resolve("var(--accent-text)")),success:rgba(resolve("var(--ok-ink)"))};
    const caps = !search ? [] : [...search.querySelectorAll(".ui-shortcut-cap")].map(cap=>{
      const css = getComputedStyle(cap);
      const glyph = cap.querySelector(".native-shortcut-ink") || cap.querySelector(".ui-shortcut-visual");
      const clipping = [];
      for (let element=glyph?.parentElement;element && element!==search;element=element.parentElement) {
        const css = getComputedStyle(element);
        if (["hidden","clip","auto","scroll"].includes(css.overflowX) && box(element)) clipping.push(box(element));
      }
      return {rect:box(cap),ink:box(glyph),font:cap.querySelector(".ui-shortcut-visual")?.textContent || "",
        native:!!glyph?.classList.contains("native-shortcut-ink"),shadow:css.boxShadow,clipping};
    });
    colorProbe.remove();
    const metrics = {
      kind:document.body.dataset.kind,
      coarse:matchMedia("(any-pointer:coarse)").matches,
      geometry:{
        menu:sizing(".appbar"),mark:sizing(".appbar .brand-mark"),brand:(node=>node && {...pick(node),tag:node.localName,label:node.getAttribute("aria-label"),role:node.getAttribute("role"),
          parent:box(node.parentElement),ink:getComputedStyle(node).stroke,color:getComputedStyle(node.parentElement).color})(one(".appbar .brand-wordmark")),
        project:pick(projectHeading,["border-radius","font-size","font-weight","border-top-width","border-left-width"]),projectTitle:pick(projectTitle,["border-radius","font-size","font-weight","border-top-width","border-left-width"]),
        properties:pick(propertyHeading),propertiesTitle:pick(propertyTitle,["font-size"]),
        tabs:box(tabRow),status:sizing(".statusbar"),
        bar:pick(one("#tools"),["padding","border-radius"]),split:sizing(".editor-tabbar .split-button")
      },
      menus:all(".menubar .work-menu > summary",node=>({
        ...pick(node,["font-size","padding-inline-start","padding-inline-end"]),label:node.textContent.trim()
      })),
      quick:all(".quick-access button",node=>({action:node.dataset.action,...pick(node,["border-radius"])})),
      toolbar:all("#tools button.tool",node=>pick(node,["border-radius"])),
      toolMarks:all("#tools button.tool[data-tool-group]",node=>styles(node,["width","height","opacity"],"::after")),
      activeToolInk:styles(activeTool,["color"]).color,
      tabsRight:tab?.parentElement.getBoundingClientRect().right,
      tabBarButtons:all(".editor-tabbar > button",node=>box(node)),
      splitControls:all(".editor-tabbar .split-button",node=>box(node)),
      dividers:all(".quick-access .tool-divider,#tools .tool-divider",node=>box(node).w),
      triangle:styles(triangle,["width","height","border-bottom-width","border-right-width","opacity","content"],"::after"),
      tops:Object.fromEntries(Object.entries(top).map(([key,selector])=>[key,box(one(selector))])),
      shareText:inlineText(share?.querySelector("span:not(.ui-dot)")),
      shareBorder:styles(share,["border-top-width","border-top-color","white-space"]),
      caps,capsHost:box(search),shortcutBox:box(shortcut),icons,tree,
      peerCount:document.querySelectorAll("#collab-faces .collab-person").length,
      more:box(one("#collab-more")),
      menuStructure:{
        theme:!!one('.work-menu[data-menu=view] #sub-view-theme [data-action=theme-preferences]'),
        panels:!!one('.work-menu[data-menu=window] #sub-window-panels')
      },
      // No icon rail: panels live in dock tabs and Window › Panels, and the right side bar meets the window edge.
      rightEdge:{rails:document.querySelectorAll(".panel-rail").length,columns:getComputedStyle(one("#workbench")).gridTemplateColumns.split(" ").length,
        properties:box(one("#properties")),workbench:box(one("#workbench"))},
      tabLine:Object.fromEntries(["::before","::after"].map(pseudo=>[pseudo,
        styles(tab,["height","inset-inline-start","inset-inline-end","background-color","content"],pseudo)])),
      tab:box(tab), close:pick(tab?.querySelector(".document-tab-close"),["opacity","pointer-events"]),
      closeGlyph:styles(tab?.querySelector(".document-tab-close"),["width","height"],"::before"),
      inactiveClose:all('#document-tabs .document-tab[aria-selected="false"] .document-tab-close',node=>styles(node,["opacity"])),
      docTabs:all("#document-tabs .document-tab",node=>({selected:node.getAttribute("aria-selected")==="true",
        fill:rgba(getComputedStyle(node).backgroundColor),weight:getComputedStyle(node).fontWeight})),
      coords:pick(one("#coords"),["font-variant-numeric","flex-shrink"]),
      statusButtons:all(".statusbar .status-action",node=>pick(node,["font-size","border-top-width"])),
      propertyRows:all("#inspector div.ui-prop-row:has(> .ui-prop-value)",node=>box(node)),
      snapColors,chips,colors,indicators,
      filterHeader:{rect:box(filterHeading),action:box(filterAction),text:styles(filterAction,["text-decoration-line"])["text-decoration-line"],
        edge:getComputedStyle(filterHeading || document.body).paddingInlineEnd,
        afterChips:barBox && chipBoxes.length ? barBox.y + barBox.h - Math.max(...chipBoxes.map(n=>n.y+n.h)) : null,
        beforeNext:filterBody && nextSection && nextSection.y - filterBody.y - filterBody.h},
      touchTargets:{chip:hits(chip),layer:hits(picker,strip)},
      layer:strip && {bar:box(strip),trigger:box(strip.querySelector(".layer-menu-button")),
        pills:all(".layer-bar .layer-tab",node=>box(node)),
        weights:all(".layer-bar .layer-tab.copper",node=>getComputedStyle(node).fontWeight),
        divider:layerDivider && {box:box(layerDivider),previous:box(layerDivider.previousElementSibling),next:box(layerDivider.nextElementSibling),
          hidden:layerDivider.getAttribute("aria-hidden")},
        swatches:all(".layer-bar .layer-swatch",node=>box(node)),
        swatchAlignment:all(".layer-bar .layer-tab",node=>{
          const sw=node.querySelector(".layer-swatch"),sp=node.querySelector("span"),tb=box(node),sb=box(sw),lb=box(sp);
          if(!tb||!sb||!lb)return null;
          return {layer:node.dataset.layer,tabMid:tb.y+tb.h/2,swatchMid:sb.y+sb.h/2,labelMid:lb.y+lb.h/2};
        }).filter(Boolean),
        active:styles(activeLayer,["outline-width","outline-color","border-top-width","border-top-color","box-shadow"])},
      insert:box(one(".palette-insert-launch"))
    };
    if (peers) WaffleCollabPresence.paintBadges();
    return metrics;
  },{top:topControls,peers});
}

function rounded(value) {return typeof value === "number" ? Math.round(value * 1000)/1000 : value;}
function closeTo(actual,wanted) {return Number.isFinite(actual) && Math.abs(actual-wanted) <= tolerance;}
function equalPaletteColor(left,right) {
  return left && right && left.every((value,index)=>Math.abs(value-right[index])<=1);
}

function geometryProblems(m) {
  const problems = [];
  const check = (condition,label,data) => {if (!condition) problems.push(`${label}${data === undefined ? "" : " " + JSON.stringify(data)}`);};
  const dimension = (actual,wanted,label) => check(closeTo(actual,wanted),label,{actual:rounded(actual),wanted});
  const property = (node,key,expected,label) => dimension(parseFloat(node?.[key]),expected,label+" "+key);
  const rect = (node,w,h,label) => {
    if (w != null) dimension(node?.w,w,label+" width");
    if (h != null) dimension(node?.h,h,label+" height");
  };
  const g = m.geometry;
  rect(g.menu.rect,null,30,"menu bar");
  rect(g.mark.rect,16,16,"brand mark");
  check(g.brand?.tag==="svg" && g.brand.role==="img" && g.brand.label==="Waffle","the app bar brand is the SVG wordmark named Waffle",g.brand && {tag:g.brand.tag,role:g.brand.role,label:g.brand.label});
  rect(g.brand?.rect,51,18,"Waffle wordmark");
  check(g.brand && [g.brand.rect.x,g.brand.rect.y,g.brand.rect.w,g.brand.rect.h].every(Number.isInteger),"the wordmark box is whole pixels",g.brand?.rect);
  check(g.brand && Math.abs(g.brand.rect.y + g.brand.rect.h/2 - g.brand.parent.y - g.brand.parent.h/2) < 0.01,"the wordmark is centred in the brand row",g.brand?.rect);
  check(g.brand?.ink===g.brand?.color,"the wordmark takes the theme ink",g.brand && [g.brand.ink,g.brand.color]);
  check(m.menus.length>=5,"main menu headings are visible");
  check(m.menus[0]?.label==="File" && m.menus.at(-1)?.label==="Help",
    "the menu bar begins with File and ends with Help",m.menus.map(menu=>menu.label));
  check(m.menus.every(menu=>Number.isInteger(menu.rect.x) && Number.isInteger(menu.rect.w)),
    "top-level menu titles sit on whole pixels",m.menus);
  for (const menu of m.menus) {
    property(menu,"font-size",13,"menu label");
    property(menu,"padding-inline-start",8,"menu label");
    property(menu,"padding-inline-end",8,"menu label");
  }
  rect(g.project.rect,null,32,"Projects header");
  property(g.projectTitle,"font-size",12,"Projects title");
  rect(g.properties.rect,null,32,"Properties header");
  property(g.propertiesTitle,"font-size",12,"Properties title");
  rect(g.tabs,null,32,"document tabs");
  rect(g.status.rect,null,24,"status bar");
  for (const button of m.statusButtons) {
    property(button,"font-size",11,"status button");
    property(button,"border-top-width",0,"plain status button");
  }
  check(m.coords["font-variant-numeric"]?.includes("tabular-nums") && m.coords["flex-shrink"]==="0","fixed tabular coordinates",m.coords);
  const actions = m.quick.map(button=>button.action);
  check(actions.length===quickActions.length && actions.every((action,i)=>action===quickActions[i]),
    "quick access actions are Open, Save, Undo, Redo and History in order",actions);
  for (const button of m.quick) {
    rect(button.rect,28,24,"quick action");
    property(button,"border-radius",6,"quick action");
  }
  check(m.toolbar.length>=5,"real Active Bar tools are visible");
  for (const tool of m.toolbar) {
    rect(tool.rect,28,28,"active tool");
    property(tool,"border-radius",6,"active tool");
  }
  property(g.bar,"padding",3,"active tool group");
  property(g.bar,"border-radius",8,"active tool group");
  check(m.dividers.length>=2 && m.dividers.every(w=>closeTo(w,1)),"one-pixel tool dividers",m.dividers);
  const triangle = m.triangle;
  const triangleSize = Math.max(...["width","height","border-bottom-width","border-right-width"].map(key=>parseFloat(triangle[key])||0));
  dimension(triangleSize,5,"flyout triangle size");
  check(Math.abs(parseFloat(triangle.opacity)-.6)<=.01,"flyout triangle opacity",triangle.opacity);
  check(m.toolMarks.length>0 && m.toolMarks.every(mark=>parseFloat(mark.width)===5 &&
    parseFloat(mark.height)===5 && Number(mark.opacity)===.6),"all tool-group triangles are 5×5 at 0.6 opacity",m.toolMarks);

  const controls = Object.values(m.tops);
  check(controls.every(Boolean),"Open, Save, Undo, Redo, History and Share are present",m.tops);
  if (controls.every(Boolean)) {
    check(controls.every((control,i)=>!i || controls[i-1].x + controls[i-1].w <= control.x + tolerance),"top control order",m.tops);
  }
  const contains = (parent,child) => !!parent && !!child && child.x>=parent.x-tolerance && child.y>=parent.y-tolerance &&
    child.x+child.w<=parent.x+parent.w+tolerance && child.y+child.h<=parent.y+parent.h+tolerance;
  if (m.caps.length) check(contains(m.capsHost,m.shortcutBox),"the shortcut stays within its button",m.shortcutBox);
  for (const [index,cap] of m.caps.entries()) {
    rect(cap.rect,null,20,"keycap");
    check(cap.rect.w>=20,"keycap respects the shared minimum width",cap.rect.w);
    if (index>0) dimension(cap.rect.x-m.caps[index-1].rect.x-m.caps[index-1].rect.w,4,"keycap gap");
    check(contains(cap.rect,cap.ink),"shortcut glyph fits its keycap",cap);
    check(cap.clipping.every(clip=>contains(clip,cap.ink)),"shortcut glyph fits its clipping ancestors",cap);
    check(contains(m.capsHost,cap.ink),"shortcut glyph stays clear of its button edges",cap);
    if (cap.shadow !== "none") {
      const [x=0,y=0,blur=0,spread=0] = (cap.shadow.match(/-?(?:[0-9]*\.)?[0-9]+px/g)||[]).map(parseFloat);
      const extra = blur + spread;
      const shadow = {x:cap.rect.x+x-extra,y:cap.rect.y+y-extra,w:cap.rect.w+2*extra,h:cap.rect.h+2*extra};
      check(contains(m.capsHost,shadow),"shortcut shadow fits its button",shadow);
    }
  }
  check(m.shareText?.rects.length===1 && contains(m.tops.share,m.shareText.rects[0]),"Share label is a single unclipped line",m.shareText);
  property(m.shareBorder,"border-top-width",1,"outlined Share");
  check(m.shareBorder["white-space"]==="nowrap","Share prevents wrapping",m.shareBorder);
  check(m.menuStructure.theme,"Theme appears under View");
  check(m.menuStructure.panels,"Panels appears under Window");

  check(m.icons.length>=15,"visible chrome glyphs were sampled",m.icons.length);
  for (const glyph of m.icons) {
    dimension(glyph.dy,0,glyph.name+" icon y center");
    if (glyph.dx != null) dimension(glyph.dx,0,glyph.name+" icon x center");
    if (glyph.regular) rect(glyph.glyph,16,16,glyph.name+" chrome glyph");
  }
  const edge = m.rightEdge;
  check(edge.rails===0 && edge.columns<=3,"no panel rail column beside Properties",edge);
  if (edge.properties) dimension(edge.properties.x+edge.properties.w,edge.workbench.x+edge.workbench.w,"Properties meets the right window edge");
  check(equalPaletteColor(m.indicators.tool,m.indicators.strong),"active tool uses the filled accent",m.indicators.tool);
  check(m.activeToolInk==="rgb(255, 255, 255)","active tool foreground is white",m.activeToolInk);

  check(m.tree.length>=3,"real tree rows are present",m.tree.length);
  const depthX = new Map();
  for (const row of m.tree) {
    rect(row.row,null,m.coarse ? 36 : 24,"tree depth "+row.depth+" row");
    rect(row.glyph,16,16,"tree depth "+row.depth+" icon");
    if (!row.document) rect(row.chevron,12,12,"tree depth "+row.depth+" chevron");
    check(!!row.label,"tree depth "+row.depth+" has a label");
    if (row.label) {
      if (depthX.has(row.depth)) dimension(row.label.x,depthX.get(row.depth),"tree level "+row.depth+" x alignment");
      else depthX.set(row.depth,row.label.x);
    }
    if (row.selected) {
      dimension(row.inset,6,"selected tree inset");
      dimension(parseFloat(row.radius),6,"selected tree radius");
    }
  }
  const depths = [...depthX].sort((a,b)=>a[0]-b[0]);
  check(depths.length>=2,"the tree exercises the project and its documents",depths);
  // A level is 12px in from the arrow of the one above, to the middle of its own arrow or icon; its name is 12px on.
  const arrow = m.tree.find(row=>!row.document)?.chevron;
  for (const [depth,x] of depths) if (depth) dimension(x-arrow?.x-arrow?.w/2,12*depth+12,"tree depth step");
  const documents = m.tree.filter(row=>row.document);
  check(documents.some(row=>row.selected) && documents.some(row=>!row.selected) &&
    new Set(documents.map(row=>row.weight)).size===1,"selected and inactive tree rows share a weight",documents.map(row=>row.weight));

  const line = Object.values(m.tabLine).find(pseudo=>pseudo.content!=="none" && closeTo(parseFloat(pseudo.height),2));
  check(!!line,"active tab has a 2px underline",m.tabLine);
  if (line) {
    property(line,"inset-inline-start",8,"active tab line");
    property(line,"inset-inline-end",8,"active tab line");
    check(equalPaletteColor(m.indicators.tab,m.colors["--accent"]),"active tab underline uses accent",m.indicators.tab);
  }
  check(!!m.tab && !!g.split.rect && g.split.rect.x>m.tab.x,"split control follows document tabs");
  check(m.tabBarButtons.length>0 && m.tabBarButtons.every(control=>control.x>=m.tabsRight),
    "tab bar buttons stay after the document tab row",m.tabBarButtons);
  check(m.splitControls.length>=1,"editor split controls are visible",m.splitControls);
  for (const control of m.splitControls) {
    rect(control,28,24,"split control");
    dimension(control.y + control.h / 2,g.tabs?.y + g.tabs?.h / 2,"split control centered in tab strip");
  }
  check(m.docTabs.some(tab=>tab.selected) && m.docTabs.some(tab=>!tab.selected) &&
    m.docTabs.every(tab=>tab.weight==="400" && (tab.selected || tab.fill?.[3]===0)),
    "document tabs use regular weight and transparent inactive fill",m.docTabs);
  const luma = ([red,green,blue]) => .2126*red+.7152*green+.0722*blue;
  const activeFill=m.docTabs.find(tab=>tab.selected)?.fill, inactiveFill=m.docTabs.find(tab=>!tab.selected)?.fill;
  check(activeFill && inactiveFill && luma(activeFill)>luma(inactiveFill),"active tab fill is lighter than inactive fill");
  check(m.close.rect && m.close.opacity==="1" && m.close["pointer-events"]==="auto","active tab close is visible and reachable",m.close);
  property(m.closeGlyph,"width",14,"document tab close glyph");
  property(m.closeGlyph,"height",14,"document tab close glyph");
  if (!m.coarse) check(m.inactiveClose.every(node=>node.opacity==="0"),"inactive tab close rests hidden",m.inactiveClose);

  check(m.chips.length>0,"Properties selection filter is present");
  const filter = m.filterHeader;
  check(filter.action && filter.rect,"Select all is part of the Selection Filter header",filter);
  if (filter.action && filter.rect) {
    dimension(filter.action.y+filter.action.h/2,filter.rect.y+filter.rect.h/2,"Select all is vertically centered");
    dimension(filter.rect.x+filter.rect.w-filter.action.x-filter.action.w,parseFloat(filter.edge),"Select all aligns to the content edge");
    check(filter.text==="none","Select all has no idle underline",filter.text);
  }
  dimension(filter.afterChips,8,"space after Selection Filter chips");
  dimension(filter.beforeNext,8,"space between Selection Filter content and the next header");
  for (const chip of m.chips) {
    dimension(chip.height,22,"selection chip height (the shared 22 px toggle chip)");
    dimension(parseFloat(chip.radius),6,"selection chip radius");
    if (chip.pressed) {
      check(equalPaletteColor(chip.fill,m.colors["--raised"]),"selected chip uses a neutral fill",chip.fill);
      check(equalPaletteColor(chip.ink,m.colors["--ink"]),"selected chip uses ink text",chip.ink);
    }
    else {
      check(chip.fill?.[3]===0,"inactive chip has a transparent fill",chip.fill);
      dimension(parseFloat(chip.width),1,"inactive chip outline");
      check(equalPaletteColor(chip.outline,m.colors["--line"]),"inactive chip uses the muted outline",chip.outline);
      check(equalPaletteColor(chip.ink,m.colors["--muted"]),"inactive chip uses muted ink",chip.ink);
    }
  }
  for (const row of m.propertyRows) rect(row,null,m.coarse ? 44 : 32,"Properties row"); // a field row's height (docs/ui-library.md › Property rows)
  if (m.kind==="pcb") {
    const layer = m.layer;
    rect(layer?.bar,null,30,"PCB layer strip");
    rect(layer?.trigger,null,22,"PCB layer picker");
    check((layer?.pills.length||0)>=2,"visible copper layers");
    check(layer?.weights.length>=2 && new Set(layer.weights).size===1,"copper layer tabs share one weight",layer?.weights);
    const divider = layer?.divider;
    if (divider?.box && divider.previous && divider.next) {
      rect(divider.box,1,16,"copper group divider");
      dimension(divider.box.x-divider.previous.x-divider.previous.w,8,"space before copper group divider");
      dimension(divider.next.x-divider.box.x-divider.box.w,8,"space after copper group divider");
      check(divider.hidden==="true","cosmetic copper divider is hidden from accessibility APIs");
    } else check(false,"copper group divider is visible",divider);
    for (let i=1;i<(layer?.pills.length||0);i++) {
      const previous=layer.pills[i-1], current=layer.pills[i];
      const gap=current.x-previous.x-previous.w;
      if (divider?.box && previous.x < divider.box.x && current.x > divider.box.x) dimension(gap,17,"copper group gap");
      else dimension(gap,4,"ordinary layer pill gap");
    }
    for (const pill of layer?.pills || []) rect(pill,null,22,"layer pill");
    for (const swatch of layer?.swatches || []) rect(swatch,10,10,"layer swatch");
    for (const item of layer?.swatchAlignment || []) {
      dimension(item.swatchMid,item.tabMid,item.layer+" swatch centered in tab");
      dimension(item.swatchMid,item.labelMid,item.layer+" swatch centered with label");
    }
    check(layer?.active && (parseFloat(layer.active["outline-width"])===1 ||
      parseFloat(layer.active["border-top-width"])===1 || /\b1px\b/.test(layer.active["box-shadow"])),
    "active layer has a one-pixel outline",layer?.active);
    check(equalPaletteColor(m.snapColors.snap,m.snapColors.accent),"Snap on dot is the library accent dot",m.snapColors);
    if (m.snapColors.zero) check(equalPaletteColor(m.snapColors.zero,m.snapColors.success),"zero problems has its success color",m.snapColors.zero);
  } else check(!m.layer?.bar,"layer strip is hidden on schematics");
  if (m.coarse) {
    rect(m.insert,44,44,"touch Insert button");
    check(m.touchTargets.chip?.top && m.touchTargets.chip?.bottom,"touch chip has safe hit slop",m.touchTargets.chip);
    if (m.kind==="pcb") check(m.touchTargets.layer?.top && m.touchTargets.layer?.bottom && !m.touchTargets.layer.outside,
      "touch layer hit slop stays within the strip",m.touchTargets.layer);
  } else check(!m.insert,"desktop floating Insert is hidden");
  for (const [name,color] of Object.entries(m.colors)) {
    if (!color || !color[3]) continue;
    const [r,g,b] = color;
    const hue = r>b ? 60*(g-b)/(r-b) : -1;
    check(!(r>=g && g>b && r>=130 && r-b>=46 && hue>=28 && hue<=63),"amber found in ornamental chrome "+name,color);
  }
  return problems;
}

function fixedProblems(before,after) {
  return Object.keys(topControls).flatMap(key=>{
    const previous = before[key], current = after[key];
    return previous && current && ["x","y","w","h"].every(prop=>closeTo(current[prop],previous[prop]))
      ? [] : [`${key} moved ${JSON.stringify({before:previous,after:current})}`];
  });
}

async function settle(page) {
  await page.evaluate(async()=>{
    await document.fonts.ready;
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  });
}

async function withStyle(page,css,fn) {
  const style = await page.addStyleTag({content:css});
  try {await fn();}
  finally {await style.evaluate(node=>node.remove());}
}

async function proveSensitivity(page,baseline) {
  const baselineProblems = geometryProblems(baseline), proof = {};
  await withStyle(page,".quick-access [data-action=open]{translate:1px 0 !important}",async()=>{
    proof.open = fixedProblems(baseline.tops,(await measure(page)).tops).find(line=>line.startsWith("open moved"));
    assert.ok(proof.open,"one-pixel toolbar drift must fail");
  });
  const mutations = [
    ["history",`${topControls.history}{display:none !important}`,/^quick access actions/],
    ["historyIcon",`${topControls.history} .icon{translate:1px 0 !important}`,/^History icon x center/],
    ["icon","#tools [data-action=select] .icon{translate:0 1px !important}",/icon y center/],
    ["tree","#documents .doc-row:first-child .tree-label{translate:1px 0 !important}",/^tree (level|depth step)/],
    ["tab",'#document-tabs .document-tab[aria-selected="true"]::after{inset-inline-start:9px !important}',/^active tab line inset-inline-start/],
    ["status",".statusbar{height:25px !important}",/^status bar height/]
  ];
  for (const [name,css,reason] of mutations) {
    await withStyle(page,css,async()=>{
      proof[name] = geometryProblems(await measure(page)).find(problem=>!baselineProblems.includes(problem)&&reason.test(problem));
      assert.ok(proof[name],`${name} regression must fail`);
    });
  }
  return proof;
}

async function switchTo(page,kind,touch = false) {
  const target = page.locator(`#document-tabs [data-kind="${kind}"]`).first();
  if (touch) await target.tap();
  else await target.click();
  await page.waitForFunction(kind=>document.body.dataset.kind===kind && WaffleNavHost.doc().kind===kind,kind);
  await settle(page);
}

// data-scope alone decides which tools and rows a kind of document shows, however often its tab is left and chosen again.
async function scopePerKind(page) {
  await page.evaluate(async () => {
    await WaffleLazy.need(["WafflePanel","WaffleDrawing"]);
    const host = WaffleNavHost, project = host.project();
    for (const doc of [WafflePanel.create(project),WaffleDrawing.create(project)])
      host.edit(() => {project.documents.push(doc);},undefined,[{doc,items:[],fields:true}]);
  });
  for (const kind of ["panel","drawing","schematic","panel","pcb","drawing","schematic"]) {
    await switchTo(page,kind);
    const wrong = await page.evaluate(kind => [...document.querySelectorAll("#tools > [data-scope],.menubar .menu-items > [data-action][data-scope]")]
      .filter(n => n.hidden === WaffleNavCommon.inScope(n.dataset.scope,kind)).map(n => n.dataset.action + (n.hidden ? " hidden" : " shown")),kind);
    assert.deepEqual(wrong,[],"tools and rows on a " + kind);
  }
}

async function menuScopeRefresh(page) {
  await switchTo(page,"schematic");
  const result=await page.evaluate(()=>{
    const host=WaffleNavHost,view=document.querySelector('.menubar .work-menu[data-menu="view"]');
    const refresh=()=>WaffleWorkbench.sync(host.project().documents,host.currentId(),host.selectDocument,host.doc().grid,host.units());
    refresh();
    const query=view.querySelectorAll;
    let walks=0;
    view.querySelectorAll=function(selector){if(selector===".menu-items")walks++;return query.call(this,selector);};
    try{refresh();}
    finally{delete view.querySelectorAll;}
    const menu=document.createElement("details"),list=document.createElement("div");
    menu.className="work-menu";list.className="menu-items";menu.append(list);
    const rows=[["hr","leading"],["button","first","schematic"],["hr","group"],["span","hidden"],
      ["hr","adjacent"],["button","board","pcb"],["hr","extra"],["button","last","schematic"],["hr","end"]];
    for(const [tag,name,scope] of rows){
      const node=document.createElement(tag);
      node.dataset.label=name;
      if(scope)node.dataset.scope=scope;
      if(tag==="span")node.hidden=true;
      list.append(node);
    }
    document.body.append(menu);
    refresh();
    const separators=[...list.children].filter(node=>!node.hidden).map(node=>node.dataset.label);
    menu.remove();
    refresh();
    // Mount a real action after the schematic's scope is already cached.
    const item=document.createElement("button");
    item.id="scope-refresh-board-grid";
    item.dataset.scope="pcb";
    item.dataset.action="grid";
    item.setAttribute("role","menuitem");
    view.querySelector(".menu-items").append(item);
    return {walks,separators};
  });
  assert.deepEqual(result,{walks:0,separators:["first","group","last"]});
  const menu=page.locator('.menubar .work-menu[data-menu="view"]');
  await menu.locator("summary").click();
  const added=menu.locator("#scope-refresh-board-grid");
  assert.deepEqual(await added.evaluate(node=>[node.hidden,node.getAttribute("role")]),[true,"menuitemcheckbox"]);
  const grid=menu.locator('[data-action="grid"]:not(#scope-refresh-board-grid)').first();
  const initial=await grid.getAttribute("aria-checked");
  await grid.click();
  await menu.locator("summary").click();
  assert.equal(await grid.getAttribute("aria-checked"),initial==="true"?"false":"true");
  await grid.click();
  await added.evaluate(node=>node.remove());
}

async function menuCheckboxes(browser,url) {
  const page = await browser.newPage({viewport:{width:1440,height:900},colorScheme:"light",reducedMotion:"reduce"});
  const errors = [];
  page.setDefaultTimeout(10000);
  page.on("pageerror", error=>errors.push(error.message));
  page.on("console", message=>{if (message.type()==="error") errors.push(message.text());});
  try {
    await page.goto(url);
    // Cold-start hud preference fallback before WafflePCBEdit loads.
    await page.waitForFunction(()=>!!globalThis.WaffleNavHost?.syncChecks && !!globalThis.WafflePref);
    const coldHud = await page.evaluate(()=>{
      const unloaded = !globalThis.WafflePCBEdit;
      const n = document.querySelector('.menubar [data-action="hud"]');
      WafflePref.set("pcb.hud", true);
      WaffleNavHost.syncChecks();
      const onState = [n.getAttribute("aria-checked"), n.getAttribute("data-checked")];
      WafflePref.set("pcb.hud", false);
      WaffleNavHost.syncChecks();
      const offState = [n.getAttribute("aria-checked"), n.getAttribute("data-checked")];
      return {unloaded, onState, offState};
    });
    assert.deepEqual(coldHud, {unloaded:true, onState:["true","true"], offState:["false","false"]},
      "syncChecks honors pcb.hud preference before WafflePCBEdit installs");
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(()=>WaffleNavHost.doc()?.kind==="pcb");
    const cold = await page.evaluate(()=>{
      const items = [...document.querySelectorAll(".menubar .menu-items [data-checkable]")];
      const plainItems = [...document.querySelectorAll('.menubar .menu-items [role="menuitem"]')];
      const stateOf = action => {
        const n = document.querySelector(`.menubar [data-action="${action}"]`);
        return n ? [n.getAttribute("role"), n.getAttribute("aria-checked"), n.getAttribute("data-checked")] : null;
      };
      return {
        syncChecks: typeof WaffleNavHost.syncChecks === "function",
        count: items.length,
        badRole: items.filter(n=>n.getAttribute("role")!=="menuitemcheckbox").map(n=>n.dataset.action),
        badChecked: items.filter(n=>!["true","false"].includes(n.getAttribute("aria-checked"))).map(n=>n.dataset.action),
        badDataChecked: items.filter(n=>n.getAttribute("data-checked")!==n.getAttribute("aria-checked")).map(n=>[n.dataset.action,n.getAttribute("aria-checked"),n.getAttribute("data-checked")]),
        badLabel: items.filter(n=>/\((?:on|off)\)$/.test(n.getAttribute("aria-label")||"")).map(n=>[n.dataset.action,n.getAttribute("aria-label")]),
        badAria: items.filter(n=>n.hasAttribute("aria-pressed")||n.hasAttribute("aria-expanded")).map(n=>n.dataset.action),
        badPlainPressed: plainItems.filter(n=>n.hasAttribute("aria-pressed")).map(n=>n.dataset.action),
        stubs: {
          insights: stateOf("insights-markers"),
          drcOnline: stateOf("drc-online"),
          rooms: stateOf("rooms-show"),
          snapObject: stateOf("snap-object"),
          splitFollow: stateOf("split-follow")
        },
        unloaded: {
          nets: !globalThis.WaffleNetsPanel,
          drcMarkers: !globalThis.WaffleDRCMarkers,
          timing: !globalThis.WaffleTimingVision,
          gerber: !globalThis.WaffleGerberOverlay,
          splitFollow: !globalThis.WaffleSplitFollow,
          insights: !globalThis.WaffleInsightsUI,
          drcView: !globalThis.WaffleDRCView,
          workflows: !globalThis.WaffleEditorWorkflows
        }
      };
    });
    assert.equal(cold.syncChecks, true, "WaffleNavHost exposes syncChecks");
    assert.ok(cold.count >= 40, "expected all static and stubbed checkable menu items on cold start");
    assert.deepEqual(cold.badRole, [], "every checkable menu item has role=menuitemcheckbox on cold start");
    assert.deepEqual(cold.badChecked, [], "every checkable menu item has aria-checked true/false on cold start");
    assert.deepEqual(cold.badDataChecked, [], "every checkable menu item keeps data-checked aligned with aria-checked on cold start");
    assert.deepEqual(cold.badLabel, [], "checkable menu items do not append (on)/(off) to aria-label");
    assert.deepEqual(cold.badAria, [], "checkable menu items do not carry stray aria-pressed or aria-expanded");
    assert.deepEqual(cold.badPlainPressed, [], "plain role=menuitem items in .menu-items never receive aria-pressed");
    assert.deepEqual(cold.stubs, {
      insights: ["menuitemcheckbox", "true", "true"],
      drcOnline: ["menuitemcheckbox", "true", "true"],
      rooms: ["menuitemcheckbox", "true", "true"],
      snapObject: ["menuitemcheckbox", "true", "true"],
      splitFollow: ["menuitemcheckbox", "true", "true"]
    }, "default-on lazy stubs and static toggles initialize checked on cold start");
    assert.deepEqual(cold.unloaded, {
      nets:true, drcMarkers:true, timing:true, gerber:true, splitFollow:true, insights:true, drcView:true, workflows:true
    }, "lazy modules start unloaded");

    const openOverlays = async () => {
      const view = page.locator('.menubar .work-menu[data-menu="view"]');
      await view.locator(":scope > summary").click();
      await page.locator("#sub-view-overlays > .submenu-trigger").hover();
      const list = page.locator("#sub-view-overlays > .submenu-items");
      await list.waitFor({state:"visible"});
      return list;
    };
    const readItem = action => page.evaluate(action=>{
      const n = document.querySelector(`#sub-view-overlays [data-action="${action}"]`);
      return {
        role: n.getAttribute("role"),
        ariaChecked: n.getAttribute("aria-checked"),
        dataChecked: n.getAttribute("data-checked"),
        ariaLabel: n.getAttribute("aria-label"),
        checkmark: getComputedStyle(n, "::before").content.includes("✓")
      };
    }, action);
    const verifyToggle = async (action, firstExpected, secondExpected) => {
      const list = await openOverlays();
      const before = await readItem(action);
      assert.equal(before.role, "menuitemcheckbox", action + " role before toggle");
      assert.equal(before.ariaChecked, secondExpected, action + " cold aria-checked");
      assert.equal(before.checkmark, secondExpected === "true", action + " cold checkmark");
      await list.locator(`[data-action="${action}"]`).click();
      await page.waitForFunction(({action, want})=>{
        const n = document.querySelector(`#sub-view-overlays [data-action="${action}"]`);
        return n?.getAttribute("aria-checked") === want && n?.getAttribute("data-checked") === want;
      }, {action, want:firstExpected});
      const list2 = await openOverlays();
      const afterFirst = await readItem(action);
      assert.deepEqual(afterFirst, {role:"menuitemcheckbox",ariaChecked:firstExpected,dataChecked:firstExpected,ariaLabel:null,checkmark:firstExpected==="true"},
        action + " state after first lazy toggle");
      await list2.locator(`[data-action="${action}"]`).click();
      await page.waitForFunction(({action, want})=>{
        const n = document.querySelector(`#sub-view-overlays [data-action="${action}"]`);
        return n?.getAttribute("aria-checked") === want && n?.getAttribute("data-checked") === want;
      }, {action, want:secondExpected});
      await openOverlays();
      const afterSecond = await readItem(action);
      assert.deepEqual(afterSecond, {role:"menuitemcheckbox",ariaChecked:secondExpected,dataChecked:secondExpected,ariaLabel:null,checkmark:secondExpected==="true"},
        action + " state after second toggle");
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
    };

    // Exercise unrouted BEFORE WaffleNetsPanel loads so editor.js:syncChecks() alone is verified.
    assert.equal(await page.evaluate(()=>!!globalThis.WaffleNetsPanel), false, "WaffleNetsPanel stays cold before unrouted toggle");
    await verifyToggle("unrouted", "false", "true");
    assert.equal(await page.evaluate(()=>!!globalThis.WaffleNetsPanel), false, "toggling unrouted does not load WaffleNetsPanel");

    // Cold split-follow click: starts checked ("true"), first click loads WaffleSplitFollow and toggles to "false".
    const winMenu = page.locator('.menubar .work-menu[data-menu="window"]');
    await winMenu.locator(":scope > summary").click();
    await winMenu.locator('[data-action="split-follow"]').click();
    await page.waitForFunction(()=>{
      const n = document.querySelector('.menubar [data-action="split-follow"]');
      return !!globalThis.WaffleSplitFollow && n?.getAttribute("aria-checked") === "false" && n?.getAttribute("data-checked") === "false";
    });
    await winMenu.locator(":scope > summary").click();
    await winMenu.locator('[data-action="split-follow"]').click();
    await page.waitForFunction(()=>{
      const n = document.querySelector('.menubar [data-action="split-follow"]');
      return n?.getAttribute("aria-checked") === "true" && n?.getAttribute("data-checked") === "true";
    });

    await verifyToggle("net-colours", "false", "true");
    await verifyToggle("drc-markers", "false", "true");
    await verifyToggle("timing-vision", "true", "false");
    // Dynamically installed timing-vision-live exposes checkbox ARIA state and toggles cleanly.
    await verifyToggle("timing-vision-live", "false", "true");
    await verifyToggle("gerber-overlay", "true", "false");

    // lazyRetry(): messages hits workflow() -> lazyRetry("messages", "WaffleEditorWorkflows") and syncs checkboxes.
    assert.equal(await page.evaluate(()=>!!globalThis.WaffleEditorWorkflows), false, "WaffleEditorWorkflows starts cold");
    await page.evaluate(()=>WaffleNavHost.act("messages"));
    await page.waitForFunction(()=>{
      const n = document.querySelector('.menubar [data-action="messages"]');
      return !!globalThis.WaffleEditorWorkflows && n?.getAttribute("aria-checked") === "true" && n?.getAttribute("data-checked") === "true";
    });
    await page.evaluate(()=>WaffleNavHost.act("messages"));
    await page.waitForFunction(()=>{
      const n = document.querySelector('.menubar [data-action="messages"]');
      return n?.getAttribute("aria-checked") === "false" && n?.getAttribute("data-checked") === "false";
    });

    // scripting-console uses menuitemcheckbox without stray aria-pressed.
    await page.evaluate(()=>WaffleNavHost.act("scripting-console"));
    await page.waitForFunction(()=>{
      const n = document.querySelector('.menubar [data-action="scripting-console"]');
      return n?.getAttribute("aria-checked") === "true" && n?.getAttribute("data-checked") === "true" && !n.hasAttribute("aria-pressed");
    });
    await page.evaluate(()=>WaffleNavHost.act("scripting-console"));
    await page.waitForFunction(()=>{
      const n = document.querySelector('.menubar [data-action="scripting-console"]');
      return n?.getAttribute("aria-checked") === "false" && n?.getAttribute("data-checked") === "false" && !n.hasAttribute("aria-pressed");
    });

    // Dynamic Datasheet item from editor-command-host.js initializes as menuitemcheckbox.
    await page.evaluate(async ()=>{
      const P = await WaffleLazy.need("WafflePrefs");
      P.set("butter.datasheets", true);
    });
    await page.waitForFunction(()=>!!document.querySelector('#sub-window-panels [data-dock-target="datasheet"]:not([hidden])'));
    const datasheetState = await page.evaluate(()=>{
      const n = document.querySelector('#sub-window-panels [data-dock-target="datasheet"]');
      return [n.getAttribute("role"), n.getAttribute("aria-checked"), n.getAttribute("data-checked")];
    });
    assert.deepEqual(datasheetState, ["menuitemcheckbox", "false", "false"], "dynamic Datasheet item exposes checkbox ARIA state");
    await page.evaluate(()=>WafflePrefs.set("butter.datasheets", false));

    // route-suggest-toggle keeps aria-checked and data-checked aligned across action and Preferences changes.
    await page.evaluate(async ()=>{ await WaffleLazy.need("WaffleRouteSuggest"); });
    await page.waitForFunction(()=>!!document.querySelector('.menubar [data-action="route-suggest-toggle"]'));
    const routeSuggestState = () => page.evaluate(()=>{
      const n = document.querySelector('.menubar [data-action="route-suggest-toggle"]');
      return [n.getAttribute("role"), n.getAttribute("aria-checked"), n.getAttribute("data-checked")];
    });
    assert.deepEqual(await routeSuggestState(), ["menuitemcheckbox", "true", "true"], "route-suggest-toggle starts checked");
    await page.evaluate(()=>WaffleNavHost.act("route-suggest-toggle"));
    assert.deepEqual(await routeSuggestState(), ["menuitemcheckbox", "false", "false"], "route-suggest-toggle action syncs both attributes");
    await page.evaluate(()=>WafflePrefs.set("routing.suggest", true));
    assert.deepEqual(await routeSuggestState(), ["menuitemcheckbox", "true", "true"], "routing.suggest preference change syncs menu checkbox");

    // Dock-owned [data-dock-target] items: closing Properties while Components stays open in right dock
    // must keep toggle-right unchecked even after editor.js:syncChecks() runs.
    await page.waitForFunction(()=>!!globalThis.WaffleDock?.current?.());
    const dockSync = await page.evaluate(()=>{
      if (!WaffleDock.panels().find(p=>p.id==="components")?.open) WaffleDock.toggle("components");
      if (WaffleDock.panels().find(p=>p.id==="properties")?.open) WaffleDock.toggle("properties");
      WaffleNavHost.syncChecks();
      const right = document.querySelector('.menubar [data-action="toggle-right"]');
      return {
        rightHidden: document.body.classList.contains("hide-right"),
        propsOpen: !!WaffleDock.panels().find(p=>p.id==="properties")?.open,
        compOpen: !!WaffleDock.panels().find(p=>p.id==="components")?.open,
        ariaChecked: right.getAttribute("aria-checked"),
        dataChecked: right.getAttribute("data-checked")
      };
    });
    assert.deepEqual(dockSync, {rightHidden:false, propsOpen:false, compOpen:true, ariaChecked:"false", dataChecked:"false"},
      "syncChecks delegates [data-dock-target] items to WaffleDock without overwriting closed Properties");

    // Tools › Calculators and Window › Panels › Calculators share data-dock-target="calculators"
    // so opening Calculators checks both and collapsing the sidebar unchecks both consistently.
    await page.evaluate(()=>WaffleNavHost.act("calculators"));
    await page.waitForFunction(()=>{
      const both = [...document.querySelectorAll('.menubar [data-action="calculators"]')];
      return both.length === 2 && both.every(n=>n.dataset.dockTarget === "calculators" && n.getAttribute("aria-checked") === "true" && n.getAttribute("data-checked") === "true");
    });

    // No aria-expanded on menuitemcheckbox after dock sidebar collapse or narrow viewport (max-width: 620px).
    await page.evaluate(()=>{
      if (WaffleDock.panels().find(p=>p.id==="projects")?.open) WaffleDock.toggle("projects");
    });
    await page.setViewportSize({width:600, height:800});
    await page.waitForFunction(()=>document.body.classList.contains("hide-left") && document.body.classList.contains("hide-right"));
    const narrowCheck = await page.evaluate(()=>{
      const badExpanded = [...document.querySelectorAll(".menubar .menu-items [role=menuitemcheckbox]")].filter(n=>n.hasAttribute("aria-expanded")).map(n=>n.dataset.action);
      const left = document.querySelector('.menubar [data-action="toggle-left"]');
      const right = document.querySelector('.menubar [data-action="toggle-right"]');
      const calcs = [...document.querySelectorAll('.menubar [data-action="calculators"]')].map(n=>[n.getAttribute("aria-checked"), n.getAttribute("data-checked")]);
      return {
        badExpanded,
        left: [left.getAttribute("aria-checked"), left.getAttribute("data-checked")],
        right: [right.getAttribute("aria-checked"), right.getAttribute("data-checked")],
        calcs
      };
    });
    assert.deepEqual(narrowCheck, {badExpanded:[], left:["false","false"], right:["false","false"], calcs:[["false","false"],["false","false"]]},
      "dock collapse and narrow viewport never stamp aria-expanded on menuitemcheckboxes and uncheck both Calculators entries");
    assert.deepEqual(errors, [], "no page errors during checkable menu verification");
  } finally {
    await page.close();
  }
}

async function preferences(page,touch) {
  const file = page.locator('.menubar .work-menu[data-menu="file"]');
  const action = touch ? "tap" : "click";
  await file.locator("summary")[action]();
  await file.locator('[data-action="preferences"]')[action]();
  const dialog = page.getByRole("dialog",{name:"Preferences",exact:true});
  await dialog.waitFor();
  return dialog;
}

async function openSearch(page) {
  const view = page.locator('.work-menu[data-menu="view"]');
  await view.locator("summary").click();
  await view.locator('[data-action="search"]').click();
  return page.locator("#palette");
}

async function controlsWork(page) {
  const palette = await openSearch(page);
  await palette.getByRole("combobox").waitFor();
  assert.ok(await palette.getByRole("combobox").evaluate(input=>input===document.activeElement));
  await page.keyboard.press("Escape");
  await palette.waitFor({state:"hidden"});
  const [picking] = await Promise.all([page.waitForEvent("filechooser"),page.locator(topControls.open).click()]);
  await picking.setFiles([]);
  const before = await measure(page);
  const identity = await page.evaluate(()=>{
    const host=WaffleNavHost, item=host.doc().items.find(item=>item.kind==="part"&&!item.locked);
    const x=item.x;
    host.edit(()=>{item.x+=1;},"Chrome fixture move");
    return {id:item.id,x};
  });
  const position = () => page.evaluate(id=>WaffleNavHost.doc().items.find(item=>item.id===id).x,identity.id);
  const moved = await measure(page);
  assert.deepEqual(fixedProblems(before.tops,moved.tops),[],"enabling Undo never shifts controls");
  await page.locator(topControls.undo).click();
  assert.equal(await position(),identity.x);
  await page.locator(topControls.redo).click();
  assert.equal(await position(),identity.x+1);
  assert.deepEqual(fixedProblems(moved.tops,(await measure(page)).tops),[],"Undo/Redo availability never shifts controls");
  await page.evaluate(async()=>{if (!await WaffleNavHost.saveAll({download:false})) throw Error("Scratch project save failed");});
  await page.evaluate(()=>WaffleNavHost.edit(()=>{WaffleNavHost.doc().name+=" edited";}));
  await page.locator(topControls.save).click();
  await page.waitForFunction(()=>!WaffleNavHost.isDirty());
  await page.locator(topControls.share).click();
  const sharing = page.getByRole("dialog",{name:/live session|share/i}).first();
  await sharing.waitFor();
  await page.keyboard.press("Escape");
  await sharing.waitFor({state:"hidden"});
}

function mockMacShortcutHost() {
  Object.defineProperty(navigator,"platform",{value:"MacIntel"});
  document.documentElement.dataset.waffleNativeTitlebar="macos";
  document.documentElement.style.setProperty("--macos-caption-inset","78px");
  // Replay an AppKit-sized mask through the real host bridge and shared presentation.
  const bitmap=document.createElement("canvas");
  bitmap.width=45; bitmap.height=45;
  bitmap.getContext("2d").fillRect(0,0,45,45);
  const png=bitmap.toDataURL().split(",")[1];
  // Width ratios are from 12-point AppKit menu-key artwork on macOS.
  const widths={"⇧":1.25,"⌘":14/12,"P":8/12,"K":8/12,"⏎":1};
  window.webkit={messageHandlers:{atriumHost:{postMessage(text) {
    const {action,id,labels}=JSON.parse(text);
    if (id==null) return;
    const value=action==="macShortcutGlyphs" ? Object.fromEntries(labels.filter(label=>widths[label]).map(label=>
      [label,{png,width:widths[label],height:1.25,descent:.25}])) : null;
    window.__waffleReceive(id,value,null);
  }}}};
}

async function verifyNativeSearch(browser,viewport,errors) {
  // WKWebView provides the bridge at document start. Use a separate page so the native
  // fixture starts before the palette is built and the ordinary web checks keep their own host.
  const page = await browser.newPage({viewport,colorScheme:"light",reducedMotion:"reduce"});
  page.setDefaultTimeout(7000);
  page.on("pageerror", error=>errors.push(error.message));
  page.on("console", message=>{if (message.type()==="error") errors.push(message.text());});
  try {
    const [html,bridge] = await Promise.all([
      fs.readFile(path.join(__dirname,"../../app/index.html"),"utf8"),
      fs.readFile(path.join(__dirname,"../../native/bridge.js"),"utf8")
    ]);
    const body = html.replace("<head>", `<head><script>(${mockMacShortcutHost})();
${bridge}</script>`);
    await page.route(url, route=>route.fulfill({contentType:"text/html; charset=utf-8",body}), {times:1});
    await page.goto(url);
    const welcome = page.locator("dialog.sp-dialog[open]");
    await welcome.locator("[data-start-action=demo]").click();
    await welcome.waitFor({state:"hidden"});

    const nativeInk = key=>`.nav-palette-foot-btn .ui-shortcut-cap[data-native-shortcut="${key}"][data-native-rendered] .native-shortcut-ink`;
    const issues = m=>geometryProblems(m).filter(line=>/shortcut|Share|Search icon/i.test(line));
    async function openAndMeasure() {
      const dialog = await openSearch(page);
      await dialog.getByRole("combobox").fill(">Fit document");
      await dialog.getByRole("button",{name:"Actions",exact:true}).waitFor();
      for (const key of ["⏎","⌘","K"]) await dialog.locator(nativeInk(key)).waitFor();
      const metrics=await measure(page);
      assert.ok(metrics.caps.length && metrics.caps.every(cap=>cap.native),"every native mask uses the real shared renderer");
      assert.deepEqual(issues(metrics),[],"native Search ink and Share label fit");
      return metrics;
    }
    const cold = await openAndMeasure();
    await page.keyboard.press("Escape");
    await page.locator("#palette").waitFor({state:"hidden"});
    const warm = await openAndMeasure();

    const cap=warm.caps[0], offset=cap.ink.x-cap.rect.x+1;
    let rejected;
    await withStyle(page,`.nav-palette-foot-btn .ui-shortcut-cap:first-child .native-shortcut-ink{translate:${-offset}px 0 !important}`,async()=>{
      rejected=issues(await measure(page)).find(line=>line.includes("glyph fits its keycap"));
      assert.ok(rejected,"one pixel of native mask clipping fails");
    });
    return {coldCaps:cold.caps,caps:warm.caps,search:warm.capsHost,share:warm.tops.share,rejected};
  } finally { await page.close(); }
}

async function zeroProblems(page) {
  await page.evaluate(async()=>{
    const host=WaffleNavHost;
    await host.replaceProject(Waffle.project("No problems",[]),{force:true,dirty:false});
    await WaffleLazy.need("WaffleChecks");
  });
  await page.locator('#status-problems[data-state="ok"]').waitFor();
  const {zero,success}=(await measure(page)).snapColors;
  assert.ok(equalPaletteColor(zero,success) && zero[1]>zero[0] && zero[1]>zero[2],"zero problems uses the green success token");
}

async function selectionAndSnap(page) {
  const chip=page.locator('#inspector .pcb-edit-filter .ui-chip[aria-pressed="true"]').first();
  const label=await chip.textContent();
  await chip.click();
  const off=page.locator('#inspector .pcb-edit-filter .ui-chip[aria-pressed="false"]').filter({hasText:label}).first();
  await off.waitFor();
  // The click rebuilds the filter, and the pointer can hover the replacement chip.
  await page.mouse.move(1,1);
  await page.locator("#inspector .pcb-edit-filter .ui-chip:hover").waitFor({state:"hidden"});
  // The fill eases back over --motion-instant; under load a measure can land inside that fade.
  await page.locator("#inspector .pcb-edit-filter .ui-chip").evaluateAll(nodes=>Promise.all(nodes.flatMap(node=>node.getAnimations()).map(animation=>animation.finished)));
  assert.deepEqual(geometryProblems(await measure(page)).filter(x=>x.startsWith("inactive chip")),[]);
  await off.hover();
  await off.and(page.locator(":hover")).waitFor();
  // Hover changes the fill over --motion-instant and keeps the resting border (docs/ui-library.md › Chips).
  await off.evaluate(node=>Promise.all(node.getAnimations().map(animation=>animation.finished)));
  const hover=await measure(page),hovered=hover.chips.find(chip=>!chip.pressed && chip.hovered);
  assert.deepEqual(hovered?.outline,hover.colors["--line"],"hovered inactive chip keeps its resting outline");
  assert.ok(equalPaletteColor(hovered.fill,hover.colors["--button-face-hover"]) && hovered.fill[3]>0,
    "hovered inactive chip takes the library hover fill: "+hovered.fill);
  await off.click();
  const snap=page.locator(".statusbar .status-snap:visible");
  await snap.click();
  const options=page.getByRole("dialog",{name:"Snap options",exact:true});
  const objects=options.getByRole("checkbox",{name:"Snap to objects",exact:true});
  await objects.uncheck();
  assert.equal(await snap.getAttribute("aria-pressed"),"false");
  const disabled=await measure(page);
  assert.ok(!equalPaletteColor(disabled.snapColors.snap,disabled.snapColors.accent),"Snap Off loses the accent dot");
  await objects.check();
  assert.equal(await snap.getAttribute("aria-pressed"),"true");
  await page.keyboard.press("Escape");
  await options.waitFor({state:"hidden"});
  const layers=page.locator(".layer-menu-button");
  await layers.click();
  const menu=page.getByRole("menu",{name:"All layers",exact:true});
  await menu.waitFor();
  assert.ok(await menu.getByRole("menuitemradio").count()>=3);
  await page.keyboard.press("Escape");
  await menu.waitFor({state:"hidden"});
}

// Touch: Insert at pointer and the minimap share the canvas's bottom-right corner. While the minimap is open, Insert
// sits above it, 8 px clear, and both take every press inside them; closed, Insert is back in its corner. The move is a
// transition of the library's motion (--motion-base, --ease-standard) and is instant under Reduced motion.
async function insertClearOfMinimap(page) {
  const problems = [];
  const check = (condition,label,data) => {if (!condition) problems.push(`${label}${data === undefined ? "" : " " + JSON.stringify(data)}`);};
  const state = () => page.evaluate(() => {
    const insert = document.querySelector("#editor-panes > .palette-insert-launch"), map = [...document.querySelectorAll(".cam-minimap")].find(n => !n.hidden);
    const panes = document.getElementById("editor-panes").getBoundingClientRect();
    // Points on a 9 × 9 grid inside the control (inside its circle for the round Insert): the share that reach it.
    const reach = (node, round) => {
      if (!node) return null;
      const r = node.getBoundingClientRect(); let hits = 0, points = 0;
      for (let i = 1; i <= 9; i++) for (let j = 1; j <= 9; j++) {
        if (round && (i / 10 - .5) ** 2 + (j / 10 - .5) ** 2 > .25) continue;
        const hit = document.elementFromPoint(r.left + r.width * i / 10, r.top + r.height * j / 10);
        points++; if (hit === node || node.contains(hit)) hits++;
      }
      return hits + "/" + points;
    };
    const r = insert.getBoundingClientRect(), m = map?.getBoundingClientRect(), css = getComputedStyle(insert);
    const at = css.transitionProperty.split(",").map(s => s.trim()).indexOf("translate");
    const list = text => text.split(/,(?![^(]*\))/).map(s => s.trim()); // commas between entries, not inside a curve
    return {insert:reach(insert, true), map:reach(map), gap:m && Math.round(m.top - r.bottom), right:Math.round(panes.right - r.right), bottom:Math.round(panes.bottom - r.bottom),
      duration:at < 0 ? null : list(css.transitionDuration)[at], easing:at < 0 ? null : list(css.transitionTimingFunction)[at],
      base:getComputedStyle(document.documentElement).getPropertyValue("--motion-base").trim(), standard:getComputedStyle(document.documentElement).getPropertyValue("--ease-standard").trim(),
      moving:insert.getAnimations().some(a => a.transitionProperty === "translate")};
  });
  const every = share => !!share && share.split("/")[0] === share.split("/")[1];
  const show = on => page.evaluate(async on => {await WaffleLazy.need("WaffleMinimap"); WaffleMinimap.show(on); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));}, on);
  for (const kind of ["pcb","schematic"]) {
    await switchTo(page,kind,true);
    await show(true);
    const open = await state();
    check(every(open.insert) && open.map === "81/81" && open.gap === 8 && open.right === 12, kind+" with the minimap open, Insert sits 8 px above it and both take every press inside them", open);
    check(open.duration === "0s" && !open.moving, kind+" under Reduced motion, Insert moves at once", open);
    await show(false);
    const closed = await state();
    check(every(closed.insert) && closed.right === 12 && closed.bottom === 12, kind+" with the minimap closed, Insert is back in its corner", closed);
    const face = await page.evaluate(() => ["#editor-panes > .palette-insert-launch", "#tools"].map(s => {
      const css = getComputedStyle(document.querySelector(s)); return [css.backgroundColor, css.borderTopColor, css.boxShadow].join();
    }));
    check(face[0] === face[1], kind+" Insert has the canvas tool bar's solid face", face);
    if (kind !== "pcb") continue;
    const inView = async on => {
      await page.evaluate(on => WaffleNavHost.act(on ? "view-3d" : "view-2d"), on);
      await page.waitForFunction(on => !!document.querySelector("#editor-panes .ui-viewport-layer:not([hidden])") === on, on);
      return page.locator("#editor-panes > .palette-insert-launch").isVisible();
    };
    check(await inView(true) === false && await inView(false), "Insert leaves the 3D view and returns with the board");
  }
  // Full motion: the move is a translate transition over --motion-base on --ease-standard.
  await page.emulateMedia({reducedMotion:"no-preference"});
  try {
    await show(true);
    const moving = await state();
    const curve = text => String(text?.match(/[\d.]+/g)?.map(Number));
    check(moving.moving && moving.duration === (parseFloat(moving.base) / 1000) + "s" && curve(moving.easing) === curve(moving.standard), "Insert slides above the minimap with the library's motion", moving);
    await page.waitForTimeout(400);
    check((await state()).gap === 8, "the slide ends 8 px above the minimap");
    await show(false);
    check((await state()).moving, "Insert slides back to its corner");
  } finally {await page.emulateMedia({reducedMotion:"reduce"});}
  return problems;
}

module.exports = async function editorChrome(browser,{report} = {}) {
  const results = [];
  const failures = [];
  for (const [width,height] of [[1440,900],[1280,800]]) {
    for (const [theme,touch] of [["light",false],["dark",false],["light",true]]) {
      const page = await browser.newPage({viewport:{width,height},colorScheme:theme,hasTouch:touch,reducedMotion:"reduce"});
      const errors = [], title = `${width}×${height} ${touch ? "touch" : theme}`;
      const tested = {width,height,theme,touch,documents:{}};
      results.push(tested);
      page.setDefaultTimeout(7000);
      page.on("pageerror", error=>errors.push(error.message));
      page.on("console", message=>{if (message.type()==="error") errors.push(message.text());});
      await page.addInitScript(()=>{Object.defineProperty(navigator,"platform",{value:"MacIntel"});});
      // A list that 0.8.9 stored, when these titles had other capitals.
      if (theme==="dark") await page.addInitScript(()=>{if (location.protocol==="file:") localStorage.setItem("atrium.collapsed-sections",'["Selection Filter","Board"]');});
      try {
        await page.goto(url);
        await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
        await page.waitForFunction(()=>!!WaffleNavHost.project()?.documents.length);
        await page.evaluate(theme=>WaffleTheme.set({preset:theme,followSystem:false},{persist:false}),theme);
        const selectionFilter = page.locator("#inspector .pcb-edit-filter-section .section-toggle");
        await selectionFilter.waitFor();
        assert.equal(await selectionFilter.getAttribute("aria-expanded"), "false", "the Selection filter is collapsed at first, and as the user left it");
        await selectionFilter[touch ? "tap" : "click"]();
        assert.equal(await selectionFilter.getAttribute("aria-expanded"), "true");
        let reference;
        for (const kind of ["pcb","schematic"]) {
          await switchTo(page,kind,touch);
          const metrics = await measure(page);
          const problems = geometryProblems(metrics);
          assert.equal(metrics.coarse,touch,"the browser really uses the requested pointer profile");
          tested.documents[kind] = {metrics,problems};
          if (!reference) reference=metrics;
          else problems.push(...fixedProblems(reference.tops,metrics.tops));
          failures.push(...problems.map(message=>title+" "+kind+" "+message));
        }
        if (!touch && theme==="light") {
          await page.evaluate(()=>WaffleLazy.need("WaffleCollabPresence"));
          const withPeople = await measure(page,{peers:5});
          assert.equal(withPeople.peerCount,3,"real presence renderer shows three avatars");
          assert.ok(withPeople.more,"presence overflow control is visible");
          failures.push(...fixedProblems(reference.tops,withPeople.tops).map(line=>title+" with peers "+line));
        }
        const settings = await preferences(page,touch);
        const onSettings = await measure(page);
        failures.push(...fixedProblems(reference.tops,onSettings.tops).map(line=>title+" while Preferences is open "+line));
        await page.keyboard.press("Escape");
        await settings.waitFor({state:"hidden"});
        failures.push(...fixedProblems(reference.tops,(await measure(page)).tops).map(line=>title+" after Preferences "+line));
        if (theme==="light" && !touch && width===1440) {
          await switchTo(page,"pcb");
          const baseline = await measure(page);
          tested.perturbations=await proveSensitivity(page,baseline);
          await selectionAndSnap(page);
          await controlsWork(page);
          await zeroProblems(page);
          await menuScopeRefresh(page);
          await scopePerKind(page);
          tested.actions=["Search","Open","Save","Undo","Redo","Share","Preferences","Selection chip","Snap","PCB layers","Zero problems"];
        }
        if (theme==="light" && !touch) tested.nativeSearch=await verifyNativeSearch(browser,{width,height},errors);
        if (touch) failures.push(...(await insertClearOfMinimap(page)).map(line=>title+" "+line));
      } catch (error) {failures.push(`${title} ${error.message}`);}
      finally {
        failures.push(...errors.map(message=>title+" browser error "+message));
        tested.errors = errors;
        await page.close();
      }
    }
  }
  await menuCheckboxes(browser,url);
  if (report) await fs.writeFile(report,JSON.stringify({results,failures},null,2)+"\n");
  assert.equal(failures.length,0,failures.slice(0,25).join("\n"));
  console.log("PASS editor chrome in both themes and on touch for schematic and PCB at 1440×900 and 1280×800");
};

if (require.main===module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
    browser => module.exports(browser,{report:process.env.ATRIUM_EDITOR_CHROME_REPORT}),
    error => {console.error(error);process.exitCode=1;});
}
