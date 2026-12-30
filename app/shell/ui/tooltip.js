"use strict";
// One native-top-layer tooltip serves late menus, dialogs, disabled controls and canvas cards.
globalThis.WaffleTooltip = (() => {
  const G = globalThis, doc = G.document;
  if (!doc?.body) return;
  const docOf = n => G.WaffleHostDocuments?.docOf ? G.WaffleHostDocuments.docOf(n) : (n?.ownerDocument || (n?.nodeType === 9 ? n : doc) || null);
  const winOf = n => G.WaffleHostDocuments?.winOf ? G.WaffleHostDocuments.winOf(n) : (docOf(n)?.defaultView || G.window || G);
  const onDoc = fn => {
    if (G.WaffleHostDocuments?.onDocument) return G.WaffleHostDocuments.onDocument(fn);
    if (doc) fn({type: "attach", doc, win: G.window || G});
    return () => {};
  };
  const canvasHover = G.WaffleCanvasHover;
  const attributes = ["title", "data-tooltip", "data-tooltip-label", "data-tooltip-shortcut", "data-tooltip-shortcut-suffix", "disabled", "aria-disabled"];
  const selector = "[title], [data-tooltip], [data-tooltip-label]";
  const labels = new WeakMap(), descriptions = new WeakMap(), boxes = new WeakMap(), cleanups = new WeakMap();
  // Controls, and the hosts whose text cut short shows in full when they have no tooltip of their own (lazy.js).
  const {interactive, controls, hosts, quiet, held} = G.WaffleLazy.tooltipTargets;
  const unseen = "svg, .visually-hidden, .sr-only, [hidden]", unread = unseen + ", [aria-hidden=true]:not(.ui-shortcut-step)";
  const disabled = ":disabled, [aria-disabled=true]", lettering = /[\p{L}\p{N}]/u;
  const halo = 8, slop = 4;
  // asked: when and how trigger was asked for, and the list that has the focus while trigger is its active row.
  let trigger, asked, visible, timer, warmUntil = 0, repeating = false, acted = false, touch, spatial, following;
  // Where the pointer was last, and whether a key has been the last input since.
  let pointer = {}, keyed = false;
  const remaining = (event,ms) => {
    const now = (winOf(event?.target)?.performance || performance).now();
    return Math.max(0,ms-Math.max(0,now-event.timeStamp));
  };
  const motion = () => G.WaffleMotion?.ui || G.WaffleMotionUI;
  const canFade = (source,fx) => source === "hover" && fx.hover("pointer");

  function manage(element) {
    if (!element?.hasAttribute || element.localName === "title") return;
    if (element.hasAttribute("title")) {
      const title = element.getAttribute("title");
      if (title) { if (element.getAttribute("data-tooltip") !== title) element.setAttribute("data-tooltip", title); }
      else element.removeAttribute("data-tooltip");
      element.removeAttribute("title");
    }
    const text = label(element), previous = labels.get(element);
    if (previous && element.getAttribute("aria-label") === previous) {
      if (text) element.setAttribute("aria-label", text);
      else element.removeAttribute("aria-label");
      labels.delete(element);
      if (text) labels.set(element, text);
    } else if (text && element.matches(interactive) && !element.hasAttribute("aria-label") &&
      !element.hasAttribute("aria-labelledby") && !element.labels?.length && !lettering.test(element.textContent) &&
      !element.getAttribute("alt") && !element.querySelector("svg > title, img[alt]")) {
      element.setAttribute("aria-label", text);
      labels.set(element, text);
    }
    const priorDescription = descriptions.get(element), unavailable = element.matches(disabled);
    if (!priorDescription && !unavailable) return;
    const description = element.getAttribute("aria-description");
    if (description && description !== priorDescription) return;
    const name = element.getAttribute("aria-label") || element.textContent.trim();
    if (unavailable && name && text && name !== text) {
      if (description !== text) element.setAttribute("aria-description",text);
      descriptions.set(element,text);
    } else if (priorDescription) {
      if (description === priorDescription) element.removeAttribute("aria-description");
      descriptions.delete(element);
    }
  }
  function label(element) {
    return element.getAttribute("data-tooltip-label") || element.getAttribute("data-tooltip") || "";
  }
  const keycap = node => node.parentElement?.closest(".ui-shortcut-cap");
  // The boxes a text node is drawn in, or null when it is not drawn (hidden, display:none) or sits inside `skip`.
  // The Mac app draws a keycap's glyph over its hidden text, so a key is drawn when its cap is.
  function drawn(node, skip) {
    const parent = keycap(node) || node.parentElement, d = docOf(node) || doc, css = winOf(d).getComputedStyle || getComputedStyle;
    if (!parent || parent.closest(skip) || css(parent).visibility !== "visible") return null;
    const range = d.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter(rect=>rect.width && rect.height);
    return rects.length ? rects : null;
  }
  // The text nodes of root that are drawn, in order, with their boxes. A key that stands in a sentence reads with it;
  // the shortcut that ends a control's label (a menu entry, a button) does not.
  function runs(root, element, skip) {
    const walker = (docOf(root) || doc).createTreeWalker(root,NodeFilter.SHOW_TEXT), found = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const rects = drawn(node,skip);
      if (rects) found.push({node,rects,cap:keycap(node)});
    }
    if (element.matches(controls)) while (found.at(-1)?.cap) found.pop();
    return found;
  }
  // Each word of element's text that is drawn, with the box that cuts it short (null while it shows whole).
  function words(element) {
    const css = winOf(element).getComputedStyle || getComputedStyle, found = [];
    for (const {node,rects} of runs(element,element,unseen)) {
      if (!lettering.test(node.textContent)) continue;
      const parent = node.parentElement;
      let cut = null;
      for (let clip = parent; !cut && element.contains(clip); clip = clip.parentElement) {
        const style = css(clip);
        if (style.overflowX === "visible" || !clip.clientWidth) continue;
        const bounds = clip.getBoundingClientRect();
        let left = bounds.left+clip.clientLeft, right = left+clip.clientWidth, spare = 1;
        // An ellipsis takes the last letters as soon as the text is a fraction of a pixel wider than the box's own room.
        if (style.textOverflow === "ellipsis" && !/flex|grid/.test(style.display)) {
          left = bounds.left+parseFloat(style.borderLeftWidth)+parseFloat(style.paddingLeft);
          right = bounds.right-parseFloat(style.borderRightWidth)-parseFloat(style.paddingRight);
          spare = .02;
        }
        if (rects.some(rect=>rect.left < left-spare || rect.right > right+spare)) cut = clip;
      }
      found.push(cut);
    }
    return found;
  }
  function hasVisibleLabel(element) {
    if (!element.matches(controls)) return false;
    const found = words(element);
    return found.length > 0 && found.every(cut => !cut);
  }
  // The drawn text of each box that cuts element's text short (a row's detail with its title), or a closed
  // select's chosen option when its field is too narrow for it; "" while everything shows whole, inside a
  // [data-no-cut-tooltip] surface, and for any field's value (a password is never read).
  let ink;
  function clipped(element) {
    if (!element.matches(hosts) || element.matches("input, textarea, [contenteditable]") || element.closest(quiet)) return "";
    if (element.localName === "select") {
      const text = element.multiple || element.size > 1 ? "" : element.selectedOptions[0]?.label.trim() || "";
      if (!lettering.test(text) || !element.clientWidth) return "";
      const css = (winOf(element).getComputedStyle || getComputedStyle)(element);
      ink ||= doc.createElement("canvas").getContext("2d");
      ink.font = [css.fontStyle, css.fontWeight, css.fontSize, css.fontFamily].join(" ");
      const room = element.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
      return ink.measureText(text).width > room + 1 ? text : "";
    }
    const boxes = [];
    for (const box of words(element)) if (box && !boxes.includes(box)) {
      // A row's detail reads with its title.
      const title = box.matches(".ui-row-detail") && box.parentElement.querySelector(":scope > .ui-row-title");
      if (title && !boxes.includes(title)) boxes.push(title);
      boxes.push(box);
    }
    // A key reads as it is drawn, its caps one space apart.
    const said = ({node,cap}) => (cap && (cap.previousElementSibling || cap.parentElement.previousElementSibling) ? " " : "") + node.textContent;
    return boxes.map(box => runs(box,element,unread).map(said).join("").replace(/\s+/g," ").trim()).filter(Boolean).join(" · ");
  }
  // What the tooltip says for element: its own tooltip unless its label already shows whole, else its cut text.
  // A tooltip that only repeats a fully visible label stays hidden. A menu entry's title (context-menu.js marks it
  // data-tooltip-describe, and only when it says more than the label) explains the entry and shows whatever the label;
  // the mark does nothing on any other element.
  function tip(element) {
    const own = label(element);
    return own ? (hasVisibleLabel(element) && !element.matches(".nav-menu-item[data-tooltip-describe]") ? "" : own) : clipped(element);
  }
  // The element whose tooltip a pointer or focus on node asks for: the nearest with a tooltip of its own (it
  // always wins), else the nearest host that may hold cut text, when node is that host or part of its text (a
  // column's resize grip, an icon or another child with no text of its own does not ask for it). No layout.
  function anchor(node) {
    const own = node?.closest?.(selector), host = !own && node?.closest?.(hosts);
    if (!host) return own || null;
    for (let n = node; n !== host; n = n.parentElement) if (!lettering.test(n.textContent)) return null;
    return host;
  }
  // While cut text shows, it follows its host's text: new text replaces it, text that now fits hides it.
  function follow(element) {
    following?.disconnect();
    following = null;
    if (!element || label(element)) return;
    const MO = winOf(element).MutationObserver || G.MutationObserver;
    if (typeof MO !== "function") return;
    following = new MO(() => {
      if (visible?.element !== element) return;
      if (tip(element)) show(element,null,visible.source); else hide();
    });
    following.observe(element,{subtree:true,childList:true,characterData:true});
  }
  // Nodes that were scanned while they stood in the document, were taken out whole and are put back as they
  // were (a Properties form kept for the next object, editor.js): their owner says so, and they are not
  // scanned again when they return. What changes in them after that is seen like any other change.
  const standing = new WeakSet();
  function scan(root) {
    if (root?.nodeType !== 1) return;
    if (root.matches(selector)) manage(root);
    for (const element of root.querySelectorAll(selector)) manage(element);
  }
  function describe(element, add, targetBox) {
    if (!element || !targetBox) return;
    const ids = (element.getAttribute("aria-describedby") || "").split(/\s+/).filter(id => id && id !== targetBox.id);
    if (add) ids.push(targetBox.id);
    if (ids.length) element.setAttribute("aria-describedby", ids.join(" "));
    else element.removeAttribute("aria-describedby");
  }
  function ensureBox(targetDoc = doc) {
    let b = boxes.get(targetDoc);
    if (b && b.ownerDocument === targetDoc) {
      if (!b.isConnected && targetDoc.body) targetDoc.body.append(b);
      return b;
    }
    b = targetDoc.createElement("div");
    b.id = "waffle-tooltip";
    b.className = "ui-tooltip";
    b.setAttribute("role", "tooltip");
    b.hidden = true;
    if (typeof b.showPopover === "function") b.popover = "manual";
    targetDoc.body?.append(b);
    boxes.set(targetDoc, b);
    return b;
  }
  function conceal(targetBox) {
    if (visible || !targetBox) return;
    try { if (targetBox.popover === "manual" && targetBox.matches(":popover-open")) targetBox.hidePopover(); } catch {}
    targetBox.hidden = true;
    canvasHover.release("object");
  }
  function hide(instant = false) {
    clearTimeout(timer);
    trigger = asked = null;
    follow(null);
    const last = visible;
    if (!last && !instant) return;
    visible = null;
    const targetBox = last?.box || boxes.get(doc);
    if (last?.element) {
      describe(last.element, false, targetBox);
      warmUntil = performance.now() + 1000;
    }
    const fx = motion();
    if (fx && last && !instant && canFade(last.source,fx) && targetBox) {
      const to = {opacity:0};
      if (last.offset && fx.moves("pointer")) to.transform = last.offset;
      fx.exit(targetBox,{to,duration:last.card ? 100 : 80,intent:"pointer",done:() => conceal(targetBox)});
    } else {
      if (targetBox) { fx?.cancel(targetBox); conceal(targetBox); }
    }
  }
  function position(bounds, width, height, clear, targetDoc = doc) {
    const w = winOf(targetDoc), viewport = w.visualViewport, css = w.getComputedStyle || getComputedStyle;
    // The top edge stays below the macOS title bar (--window-caption-height).
    const x = viewport?.offsetLeft || 0, y = (viewport?.offsetTop || 0) + (parseFloat(css(targetDoc.documentElement).getPropertyValue("--window-caption-height")) || 0);
    const right = x + (viewport?.width || w.innerWidth), bottom = y + (viewport?.height || w.innerHeight);
    return canvasHover.firstFit(bounds, width, height, {
      left: x + halo, top: y + halo, right: right - halo, bottom: bottom - halo
    }, {
      gap: halo,
      order: ["bottom", "top", "right", "left"],
      rtl: targetDoc.documentElement.dir === "rtl",
      clear
    });
  }
  function contents(targetBox, targetDoc, element, card, text) {
    targetBox.replaceChildren();
    if (card) {
      const title = targetDoc.createElement("strong"), detail = targetDoc.createElement("div");
      title.textContent = card.label;
      detail.className = "ui-tooltip-detail";
      detail.textContent = card.detail;
      targetBox.append(title);
      if (card.detail) targetBox.append(detail);
      return;
    }
    targetBox.append(text);
    const binding = element.getAttribute("data-tooltip-shortcut");
    const key = binding && G.WaffleShortcut?.render(binding,{variant:"keycap"});
    if (key) targetBox.append(" ", key);
    const suffix = element.getAttribute("data-tooltip-shortcut-suffix");
    if (suffix) targetBox.append(suffix);
  }
  function show(element, card, source) {
    const text = !card && element?.isConnected ? tip(element) : "";
    if (!card && !text) {
      if (element && visible?.element === element) hide(true);
      return false;
    }
    const targetDoc = element ? (docOf(element) || doc) : doc;
    if (visible && visible.box?.ownerDocument !== targetDoc) hide(true);
    const targetBox = ensureBox(targetDoc);
    if (!targetBox) return false;
    if (!card) canvasHover.release("object");
    const refresh = element && visible?.element === element;
    if (visible?.element && visible.element !== element) describe(visible.element, false, visible.box);
    const moving = motion();
    targetBox.lang = targetDoc.documentElement.lang;
    targetBox.classList.toggle("is-card", !!card);
    targetBox.hidden = false;
    if (targetBox.popover === "manual" && !targetBox.matches(":popover-open")) try { targetBox.showPopover(); } catch {}
    else if (targetBox.popover !== "manual") {
      const layer = element?.closest("dialog[open]") || targetDoc.body;
      if (targetBox.parentElement !== layer) layer.append(targetBox);
    }
    contents(targetBox, targetDoc, element, card, text);
    const bounds = card?.bounds || element.getBoundingClientRect();
    const place = (bounds.width || bounds.height || card) && position(bounds,targetBox.offsetWidth,targetBox.offsetHeight,card?.clear,targetDoc);
    if (!place) {
      moving?.cancel(targetBox);
      try { if (targetBox.popover === "manual" && targetBox.matches(":popover-open")) targetBox.hidePopover(); } catch {}
      targetBox.hidden = true;
      if (visible?.element) describe(visible.element, false, visible.box);
      visible = null;
      follow(null);
      return false;
    }
    targetBox.style.left = place.left + "px";
    targetBox.style.top = place.top + "px";
    // Cut text is already in the element's name; only a tooltip of its own describes it.
    if (element && label(element) && (element.hasAttribute("data-tooltip-shortcut") ||
      text !== element.getAttribute("aria-label") && text !== element.textContent.trim())) describe(element, true, targetBox);
    const offset = card && {bottom:"translateY(2px)", top:"translateY(-2px)", right:"translateX(2px)", left:"translateX(-2px)"}[place.side];
    visible = {element, card, source, offset, box: targetBox};
    if (!refresh || !following) follow(card ? null : element);
    if (!refresh && moving) {
      if (canFade(source,moving)) {
        const from = {opacity:0};
        if (offset && moving.moves("pointer")) from.transform = offset;
        moving.enter(targetBox,{from,duration:card ? 150 : 125,intent:"pointer"});
      } else moving.cancel(targetBox);
    }
    return true;
  }
  function queue(element, delay, source, list) {
    if (element === trigger || visible?.element === element) return;
    hide(source === "keyboard");
    if (!element) return;
    manage(element);
    trigger = element;
    asked = {at:performance.now(),source,list};
    if (delay <= 0) show(element,null,source);
    else timer = setTimeout(() => show(element,null,source), delay);
  }
  function stopSpatial(instant = false) {
    canvasHover.cancel("object");
    spatial = null;
    const b = visible?.box || boxes.get(doc);
    if (visible?.card || instant && b?.classList.contains("is-card") && !b.hidden) hide(instant);
  }
  function hoverCard(canvas,x,y) {
    const nav = G.WaffleNavHost;
    if (!nav?.allowsHover(canvas)) return;
    const hit = nav.hit(canvas,x,y);
    if (!hit?.item || !canvasHover.preferred("object",canvas,x,y,hit)) return;
    const {doc:design,item,point,pane:{view}} = hit;
    const A = G.Waffle, defs = nav.defs(), board = design.kind === "pcb", origin = canvas.getBoundingClientRect();
    const nets = board ? null : G.WaffleHierarchy.sheetNets(nav.project(),design,defs,nav,G.WaffleNavCommon.paletteInstance(nav,design.id));
    const netFor = row => A.itemNet(design,row,() => nets);
    const pinNet = (row,pin) => board ? row.pinNets?.[pin.number] ?? pin.net : nets?.byPin.get(row.id+"/"+pin.number);
    const definition = item.kind === "part" ? defs.get(item.def) : null;
    let pin, distance = Infinity;
    if (definition) for (const candidate of A.pins(item,definition,design.kind)) {
      if (candidate.hidden) continue;
      const d = Math.hypot(candidate.at[0]-point[0],candidate.at[1]-point[1]);
      if (d > Math.max(candidate.w || 0,candidate.h || 0)/2 + 5/view.scale() || d >= distance) continue;
      pin = candidate; distance = d;
    }
    const net = netFor(item) || (pin && pinNet(item,pin));
    const rawKind = {part:"Component",pad:"Pad",via:"Via",wire:"Wire",track:"Track",netlabel:"Net label",zone:"Copper area"}[item.kind] ||
      item.kind.replace(/^./,letter=>letter.toUpperCase());
    const kind = G.WaffleI18n?.text?.(rawKind) || rawKind;
    const label = item.ref || item.text || net || kind;
    const detail = [item.ref && (item.value || definition?.name), pin && (pin.name || pin.number),
      item.layer && board && WaffleLayers.name(item.layer),
      net && net !== label && net].filter(Boolean).join(" · ");
    // A card that would only repeat text already drawn in full (a note, a text frame, a label) adds
    // nothing: no card. A minimized note hides its text, so it keeps one.
    if (!detail && !item.ref && typeof item.text === "string" && label === item.text && !minimized(design,item)) return;
    const corners = ([l,t,r,b]) => [[l,t],[r,t],[r,b],[l,b]];
    const itemBox = row => G.WaffleCanvas.schematicArtwork.box(row,design,defs);
    const screen = world => A.bounds(corners(world).map(point => {
      const [sx,sy] = view.worldToScreen(point); return [origin.left+sx,origin.top+sy];
    }));
    const world = itemBox(item);
    if (!world) return;
    const [left,top,right,bottom] = anchorBox(screen(anchorWorld(item,design,defs) || world),origin,x,y);
    function clear(rect) {
      if (!net) return true;
      const area = [rect.left-3,rect.top-3,rect.right+3,rect.bottom+3];
      const query = A.bounds(corners(area).map(([sx,sy]) => view.screenToWorld([sx-origin.left,sy-origin.top])));
      function overlaps(object) {
        const [l,t,r,b] = screen(object);
        return l<area[2] && r>area[0] && t<area[3] && b>area[1];
      }
      for (const row of view.query(design,defs,query)) {
        if (row === item) continue;
        const sameNet = netFor(row) === net || row.kind === "part" &&
          A.pins(row,defs.get(row.def),design.kind).some(pin=>!pin.hidden && pinNet(row,pin) === net);
        if (!sameNet) continue;
        if ((row.kind === "wire" || row.kind === "track") && row.points?.length > 1) {
          const pad = Math.max(.13,(row.width || 0)/2);
          if (row.points.some(([a,b],i) => {
            if (!i) return false;
            const [x,y] = row.points[i-1];
            return overlaps([Math.min(x,a)-pad,Math.min(y,b)-pad,Math.max(x,a)+pad,Math.max(y,b)+pad]);
          })) return false;
        } else {
          const obstacle = anchorWorld(row,design,defs) || itemBox(row);
          if (obstacle && overlaps(obstacle)) return false;
        }
      }
      return true;
    }
    return {label,detail,bounds:{left,top,right,bottom},clear};
  }
  function minimized(design, item) {
    try { return !!G.WaffleMarkup?.kind?.(item) && !!G.WaffleMarkup.localView?.(design)?.minimized?.has?.(item.id); } catch { return false; }
  }
  // The painted box (canvas.js objectBox) is deliberately generous for redraw invalidation: text
  // halos and pin-name discs can make it many times the object's size, which put cards far from the
  // pointer. Anchor on the object's own geometry instead.
  function anchorWorld(item, design, defs) {
    const A = G.Waffle, look = G.WaffleSchAppearance;
    try {
      if (design.kind !== "pcb" && (item.kind === "netlabel" || item.kind === "label") && look?.labelBox)
        return look.labelBox(look.displayItem?.(design,item) || item);
      const b = A.bounds(A.itemPoints(item,defs.get(item.def),design.kind));
      return b && (b[2] > b[0] || b[3] > b[1]) ? b : null;
    } catch { return null; }
  }
  // Keep the anchor on the visible canvas and next to the pointer. An object larger than the card's
  // reach (a big part at high zoom), or geometry that does not contain the pointer, anchors on the
  // pointer itself, so a card never appears away from what is under it.
  function anchorBox([l,t,r,b], origin, x, y) {
    const reach = 24, pointer = [x-12,y-12,x+12,y+12];
    l = Math.max(l-2,origin.left); t = Math.max(t-2,origin.top); r = Math.min(r+2,origin.right); b = Math.min(b+2,origin.bottom);
    if (!(r > l && b > t) || r-l > 320 || b-t > 200) return pointer;
    if (x < l-reach || x > r+reach || y < t-reach || y > b+reach) return pointer;
    return [l,t,r,b];
  }
  function spatialAt(event) {
    const nav = G.WaffleNavHost;
    if (!event.target.matches?.(".split-pane > canvas") || !nav?.allowsHover || event.buttons) {
      stopSpatial();
      return;
    }
    const canvas = event.target, x = event.clientX, y = event.clientY;
    if (spatial?.canvas === canvas && Math.hypot(spatial.x-x,spatial.y-y) <= slop) return;
    stopSpatial();
    spatial = {canvas,x,y};
    canvasHover.queue("object",canvas,remaining(event,300),spatial,() => {
      const card = hoverCard(canvas,x,y);
      if (card) canvasHover.show("object",canvas,() => show(null,card,"hover"));
    });
  }
  canvasHover.register("object", {
    hide() { const b = visible?.box || boxes.get(doc); if (b?.classList.contains("is-card")) hide(true); },
    reset(reason) { if (reason !== "frame") spatial = null; }
  });

  // Whether the pointer has not moved since the last key: the event is about what that key brought under it.
  function rests({clientX:x,clientY:y}) {
    if (keyed && pointer.x === x && pointer.y === y) return true;
    pointer = {x,y};
    return keyed = false;
  }
  function pointerOver(event) {
    if (event.pointerType === "touch" || event.buttons) return;
    const element = rests(event) ? null : anchor(event.target);
    if (element) {
      stopSpatial();
      queue(element,performance.now() < warmUntil || visible?.element ? 0 : remaining(event,500),"hover");
    } else if (trigger && !(keyed && asked?.source === "keyboard")) hide();
    if (!element) spatialAt(event);
  }
  // Whether a key moves the active row of such a list: in a text field, the keys along the line move the caret.
  function steps({key,target}) {
    return /^(Arrow(Up|Down)|Page)/.test(key) || /^(Arrow|Home$|End$)/.test(key) && !target.matches?.("input, textarea, [contenteditable]");
  }
  // The row or cell that a list which keeps the focus itself names as active, while its text is cut.
  function activeRow(list) {
    const id = list.getAttribute("aria-activedescendant"), row = id && anchor(docOf(list).getElementById(id));
    return row && !row.contains(list) && tip(row) ? row : null;
  }
  // A held key moves on before anyone can read: the tooltip waits until it rests.
  function keyboard(event, focus) {
    if (!focus?.matches?.(":focus-visible")) return;
    const row = activeRow(focus), element = row || event.type === "focusin" && anchor(focus);
    if (element) queue(element,repeating ? 500 : performance.now() < warmUntil ? 0 : remaining(event,500),"keyboard",row && focus);
  }
  // A key step asks for the tooltip of what it reaches; the focus that a window takes as it opens or gives back does not.
  const focusIn = event => { if (!acted) keyboard(event,event.target); };
  function cancelTouch() {
    if (touch) clearTimeout(touch.timer);
    touch = null;
  }
  function pointerDown(event) {
    keyed = false;
    cancelTouch();
    stopSpatial();
    hide();
    if (event.pointerType !== "touch" || !event.isPrimary) return;
    // A hold shows a tooltip of its own, and cut text only in the hosts that had it before (`held`): elsewhere
    // a hold belongs to the surface (its menu, a drag).
    const element = anchor(event.target);
    if (!element || element.matches("input, textarea, select, [contenteditable], .has-flyout") ||
        !element.matches(selector) && !element.matches(held)) return;
    manage(element);
    if (!tip(element)) return;
    touch = {x:event.clientX,y:event.clientY,pointer:event.pointerId,element,timer:setTimeout(() => {
      trigger = element;
      touch.shown = show(element,null,"touch");
    },remaining(event,500))};
  }
  function dismiss() { stopSpatial(true); cancelTouch(); hide(true); }

  onDoc(({type, doc: d, win: w}) => {
    if (!d) return;
    const win = w || d.defaultView || G;
    if (type === "attach") {
      if (cleanups.has(d)) return;
      const onOut = event => {
        if (event.pointerType === "touch") return;
        if (trigger && anchor(event.target) === trigger && !trigger.contains(event.relatedTarget)) {
          const next = anchor(event.relatedTarget);
          if (!next) hide();
        }
        if (spatial?.canvas === event.target && event.relatedTarget !== event.target) stopSpatial();
      };
      const onFocusOut = event => {
        const from = asked?.list || trigger;
        if (from?.contains(event.target) && !from.contains(event.relatedTarget)) hide(true);
      };
      const onMove = event => {
        if (event.pointerType === "touch") {
          if (touch && !touch.shown && Math.hypot(touch.x-event.clientX,touch.y-event.clientY)>slop) cancelTouch();
          return;
        }
        // The first move after a key asks for what is under the pointer, which that key may have brought there.
        const asks = keyed;
        if (!rests(event) && asks) pointerOver(event);
        if (spatial || event.target.tagName === "CANVAS") spatialAt(event);
      };
      const onUp = event => {
        if (!touch || touch.pointer !== event.pointerId) return;
        if (touch.shown) {
          clearTimeout(touch.timer);
          touch.timer = setTimeout(() => {cancelTouch(); hide();},1600);
        } else cancelTouch();
      };
      const onContext = event => {
        if (touch?.element.contains(event.target)) event.preventDefault();
        else { stopSpatial(); hide(); }
      };
      const onClick = event => {
        if (touch?.shown && touch.element.contains(event.target)) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      };
      const onKey = event => {
        // A hint never costs an Escape: it hides, and the press goes on.
        if (event.key === "Escape") dismiss();
        else if (spatial) stopSpatial(true);
        // The key leaves the row that shows, whether the pointer or an earlier key asked for it.
        if (asked?.list || steps(event) && d.activeElement?.hasAttribute("aria-activedescendant")) hide(true);
        repeating = event.repeat;
        acted = !/^(Tab|F6)$/.test(event.key) && !steps(event);
        keyed = true;
      };
      const onWheel = () => { keyed = false; dismiss(); };
      // By now a list that keeps the focus has moved its active row.
      const onKeyUp = event => { if (keyed && steps(event)) keyboard(event,d.activeElement); };
      // The key or the pointer that asked for the tooltip may bring its element into view: it is asked for again.
      const onScroll = event => {
        const element = trigger, last = asked;
        dismiss();
        if (last && performance.now()-last.at < 500 && event.target !== element && event.target.contains(element)) queue(element,500,last.source,last.list);
      };
      d.addEventListener("pointerover", pointerOver, true);
      d.addEventListener("pointerout", onOut, true);
      d.addEventListener("focusin", focusIn);
      d.addEventListener("focusout", onFocusOut);
      d.addEventListener("pointermove", onMove, {capture:true,passive:true});
      d.addEventListener("pointerdown", pointerDown, true);
      d.addEventListener("pointerup", onUp, true);
      d.addEventListener("contextmenu", onContext, true);
      d.addEventListener("click", onClick, true);
      d.addEventListener("pointercancel", dismiss, true);
      d.addEventListener("visibilitychange", dismiss);
      d.addEventListener("scroll", onScroll, {capture:true,passive:true});
      d.addEventListener("keydown", onKey, true);
      d.addEventListener("keyup", onKeyUp, true);
      d.addEventListener("wheel", onWheel, {capture:true,passive:true});
      win.addEventListener?.("resize", dismiss, {passive:true});
      win.addEventListener?.("blur", dismiss);
      win.visualViewport?.addEventListener("resize", dismiss, {passive:true});
      win.visualViewport?.addEventListener("scroll", dismiss, {passive:true});
      let obs = null;
      const startObs = () => {
        if (!d.body) return;
        scan(d.body);
        const MO = win.MutationObserver || G.MutationObserver;
        if (typeof MO !== "function") return;
        obs = new MO(records => {
          let changed = false;
          for (const record of records) {
            if (record.type === "attributes") {
              if ((record.attributeName === "disabled" || record.attributeName === "aria-disabled") && !record.target.matches(selector)) continue;
              if (record.target.hasAttribute("title") || record.attributeName !== "title") manage(record.target);
              if (visible?.element === record.target && record.attributeName !== "title") changed = true;
            } else {
              for (const element of record.addedNodes) if (!standing.delete(element)) scan(element);
            }
          }
          if (trigger && !trigger.isConnected) hide();
          else if (changed && visible?.element) {
            if (tip(visible.element)) show(visible.element,null,visible.source);
            else hide();
          }
        });
        obs.observe(d.body,{subtree:true,childList:true,attributes:true,attributeFilter:attributes});
      };
      if (d.body) startObs();
      else d.addEventListener("DOMContentLoaded", startObs, {once:true});
      cleanups.set(d, () => {
        d.removeEventListener("pointerover", pointerOver, true);
        d.removeEventListener("pointerout", onOut, true);
        d.removeEventListener("focusin", focusIn);
        d.removeEventListener("focusout", onFocusOut);
        d.removeEventListener("pointermove", onMove, true);
        d.removeEventListener("pointerdown", pointerDown, true);
        d.removeEventListener("pointerup", onUp, true);
        d.removeEventListener("contextmenu", onContext, true);
        d.removeEventListener("click", onClick, true);
        d.removeEventListener("pointercancel", dismiss, true);
        d.removeEventListener("visibilitychange", dismiss);
        d.removeEventListener("scroll", onScroll, true);
        d.removeEventListener("keydown", onKey, true);
        d.removeEventListener("keyup", onKeyUp, true);
        d.removeEventListener("wheel", onWheel, true);
        win.removeEventListener?.("resize", dismiss);
        win.removeEventListener?.("blur", dismiss);
        win.visualViewport?.removeEventListener("resize", dismiss);
        win.visualViewport?.removeEventListener("scroll", dismiss);
        d.removeEventListener("DOMContentLoaded", startObs);
        obs?.disconnect();
        if (touch && docOf(touch.element) === d) cancelTouch();
        if (visible?.box === boxes.get(d) || (trigger && docOf(trigger) === d)) hide(true);
        const box = boxes.get(d);
        if (box) {
          motion()?.cancel?.(box);
          box.remove();
          boxes.delete(d);
        }
      });
    } else if (type === "detach") {
      cleanups.get(d)?.();
      cleanups.delete(d);
    }
  });
  function begin(event) {
    const d = docOf(event.target) || doc;
    if (event.type === "focusin") {
      if (d.activeElement === event.target) focusIn(event);
    } else if (event.target.contains(d.elementFromPoint(event.clientX,event.clientY))) {
      if (event.type === "pointerover") pointerOver(event);
      else if (event.type === "pointerdown") pointerDown(event);
    }
  }
  // text(element): what the tooltip says for element now, "" for none (tests and audits ask the owner).
  return Object.freeze({dismiss, begin, text: element => element?.isConnected ? tip(element) : "", standing(nodes) { for (const node of nodes) if (node.nodeType === 1) standing.add(node); }});
})();
