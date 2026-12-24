"use strict";
globalThis.WaffleConnectionPreview = (() => {
  const G = globalThis, H = G.WaffleHierarchy, C = G.WaffleNavCommon, S = G.WaffleSheetConnections, T = G.WaffleConnectionThumbnails;
  const hover = G.WaffleCanvasHover;
  const DWELL = 300, LEAVE = 180, PAGE = 8, POWER = 3, LARGE = 60000;
  let host, prepared, preparation, card, pinned, focusEntry = null, occurrence = null, pendingProbe = null, flash, pendingHover, chooser = false;

  const visible = () => document.visibilityState !== "hidden" && G.WafflePower?.visible?.() !== false;
  const efficient = () => !!G.WafflePower?.efficient?.();
  const sameGen = p => p && p.project === host.project() && p.rev === host.revision();
  const current = () => sameGen(prepared) && !host.drag?.()?.before ? prepared : null;
  const manual = () => efficient() && host.project().documents.reduce((n, d) => n + (d.kind === "schematic" ? d.items.length : 0), 0) > LARGE;
  const cancelPreparation = () => { preparation?.controller.abort(); preparation = null; };
  const cancelHover = () => { pendingHover?.controller.abort(); pendingHover = null; };
  const stopList = view => { view?.abort?.abort(); view?.observer?.disconnect(); };
  const disposeView = view => { view?.request?.controller.abort(); stopList(view); };
  const sameSource = (a, b) => a && b && a.pane.canvas === b.pane.canvas && a.doc === b.doc && a.item === b.item && a.entry === b.entry;
  const cameraChanged = (a, b) => a.cx !== b.cx || a.cy !== b.cy || a.scale !== b.scale || a.rotation !== b.rotation || a.flipped !== b.flipped;
  const sheetName = t => t.doc.name + (t.instance?.suffix ? " · " + t.instance.suffix.slice(1) : t.instance?.repeated ? " · " + t.instance.label : "");
  const describe = t => (S.labels[t.kind] || "Wire") + (t.name ? " " + t.name : "") + (t.kind === "port" || t.kind === "entry" || (t.kind === "offsheet" && t.io !== "unspecified") ? " · " + t.io : "");
  const bind = targets => targets.map(t => S.bindTarget(host, t)).filter(Boolean);

  async function prepare(explicit = false) {
    if (!host || !visible() || host.drag?.()?.before) return null;
    if (current()) return prepared;
    if (sameGen(preparation)) return preparation.promise;
    if (!explicit && (efficient() || !host.panes().some(p => host.docById(p.docId)?.kind === "schematic") ||
        !host.project().documents.some(d => d.kind === "schematic" && d.items?.length))) return null;
    cancelPreparation();
    const project = host.project(), controller = new AbortController(), {signal} = controller;
    const request = preparation = {project, rev: host.revision(), controller, promise: null};
    const isCurrent = () => preparation === request && sameGen(request) && visible() && !host.drag?.()?.before;
    const worker = G.WaffleDesignWorker || G.WaffleLazy.need("WaffleDesignWorker");
    request.promise = Promise.resolve(worker).then(svc => svc.run(host, "schematic-connections", {}, {signal, isCurrent})).then(ready => {
      if (!ready || !isCurrent()) return null;
      prepared = {project, rev: request.rev, partial: host.folderProject?.()?.completeFor("schematic-connections") === false};
      updateLists(); return prepared;
    }).catch(err => {
      if (err?.name === "AbortError" && isCurrent()) { preparation = null; return prepare(explicit); }
      if (explicit && isCurrent() && err?.name !== "AbortError") host.info(err.message || String(err));
      return null;
    }).finally(() => { if (preparation === request) preparation = null; });
    return request.promise;
  }

  async function read(args, signal) {
    const gen = current() || await prepare(true);
    if (!gen || gen !== current() || signal?.aborted) return null;
    return G.WaffleDesignWorker.run(host, "schematic-connections", args, {signal, isCurrent: () => gen === current()});
  }
  const connectionsFor = async (net, docId) => { const r = await read({net, docId}); return r && bind(r); };
  const lookup = async (target, signal) => {
    const r = await read({target}, signal);
    return r && {...r, source: S.bindTarget(host, r.source), targets: bind(r.targets), destination: S.bindTarget(host, r.destination)};
  };

  // Whether the design still places this channel. With sheets still unread it may, so it counts.
  const placed = (docId, instanceId) => host.folderProject?.()?.completeFor("schematic-connections") === false ||
    H.instancesCached(host.project()).instances.some(i => i.id === instanceId && i.doc.id === docId);
  const tabChannel = docId => G.WaffleChannelTabs?.activeInstance(host, docId);
  // The channel on view: the one named, while the design places it, else the one whose tab is chosen on the sheet.
  function setOccurrence(docId, instanceId) {
    const id = [instanceId, tabChannel(docId)].find(id => id && placed(docId, id)), next = id ? {docId, instanceId: id} : null;
    const changed = occurrence?.docId !== next?.docId || occurrence?.instanceId !== next?.instanceId;
    occurrence = next;
    if (changed) { G.WaffleNetsTable?.schedule(); host.instanceChanged(); }
  }
  function activateInstance(docId, instanceId) {
    setOccurrence(docId, instanceId);
    updateLists();
  }
  // byTab: the channel is the chosen tab's, so a return to this view shows the tab chosen by then.
  const location = () => ({occurrence, entry: focusEntry, byTab: !!occurrence && tabChannel(occurrence.docId) === occurrence.instanceId});
  function restoreLocation(l) {
    setOccurrence(l?.occurrence?.docId ?? host.currentId(), l?.byTab ? null : l?.occurrence?.instanceId);
    focusEntry = l?.entry || null;
  }
  function setTarget(t) {
    setOccurrence(t.doc.id, t.instance?.id);
    focusEntry = t.entry ? {docId: t.doc.id, itemId: t.item.id, entryId: t.entry.id} : null;
  }

  function sourceOf(hit) {
    if (hit?.doc.kind !== "schematic" || !hit.item) return null;
    const item = hit.item;
    const entry = item.kind === "sheetsymbol" ? G.WaffleSchObjects.entryAt(item, hit.point, 5 / hit.pane.view.scale()) : null;
    const kind = entry ? "entry" : H.sourceType(item);
    return kind ? {doc: hit.doc, item, entry, kind, name: entry?.name ?? item.text, io: S.direction(entry || item), pane: hit.pane} : null;
  }
  function targetOf(view, brief = view === card) {
    const {t} = view, instanceId = occurrence?.docId === t.doc.id ? occurrence.instanceId : null;
    return {docId: t.doc.id, itemId: t.item.id, entryId: t.entry?.id, instanceId, power: t.kind === "power", direct: view.direct, brief, limit: t.kind === "power" ? POWER : PAGE};
  }

  function requestRows(view, target, key, offset = 0) {
    const gen = current();
    if (!gen) { prepare(true); return; }
    if (view.request?.key === key && view.request.generation === gen && view.request.offset === offset) return;
    view.request?.controller.abort();
    const controller = new AbortController(), request = view.request = {key, generation: gen, offset, controller};
    const fresh = () => view.request === request && current() === gen && view.root.isConnected;
    lookup({...target, offset}, controller.signal).then(result => {
      if (!fresh()) return;
      view.request = null;
      if (!result?.source) return;
      if (offset && view.result) result.targets = [...view.result.targets, ...result.targets];
      view.result = result; view.generation = gen; view.key = key;
      if (view === card && view.awaitDirect) {
        view.awaitDirect = false;
        if (result.destination && (!target.power || result.count === 1)) { jump(result.destination); return; }
      }
      render(view);
      if (offset) view.body.querySelectorAll(".sheet-connection-target")[offset]?.focus();
      else if (view === card && chooser && !view.root.contains(document.activeElement)) view.root.querySelector("button")?.focus({preventScroll: true});
    }).catch(err => { if (fresh()) { view.request = null; if (err?.name !== "AbortError") host.info(err.message || String(err)); } });
  }

  function screenBox(t, pane) {
    const r = pane.canvas.getBoundingClientRect(), b = T.bounds(t);
    const a = pane.view.worldToScreen(b.slice(0, 2)), z = pane.view.worldToScreen(b.slice(2));
    return [r.left + Math.min(a[0], z[0]), r.top + Math.min(a[1], z[1]), r.left + Math.max(a[0], z[0]), r.top + Math.max(a[1], z[1])];
  }
  const clearFlash = () => { if (flash) { clearTimeout(flash.timer); flash.node.remove(); flash = null; } };
  function placeFlash() {
    if (!flash) return;
    const pane = host.panes().find(p => p.docId === flash.target.doc.id);
    if (!pane) { clearFlash(); return; }
    const [x, y, right, bottom] = screenBox(flash.target, pane), layer = G.WaffleLayer;
    layer.attach(flash.node, pane.canvas);
    Object.assign(flash.node.style, {width: (right - x + 8) + "px", height: (bottom - y + 8) + "px"});
    layer.at(flash.node, x - 4, y - 4); layer.clip(flash.node, pane.canvas);
  }
  function flashTarget(t) {
    clearFlash();
    const node = C.el("div", null, "sheet-connection-flash"); node.setAttribute("aria-hidden", "true");
    flash = {target: t, node, timer: setTimeout(clearFlash, 740)}; placeFlash();
  }
  function jump(t) {
    if (!host || host.docById(t.doc.id) !== t.doc || !t.doc.items.includes(t.item)) return false;
    close();
    return G.WaffleCamera.jump(t.doc.id, () => {
      setTarget(t); host.select([t.item.id]); host.zoomTo(C.grow(T.bounds(t), 3));
      host.canvas().focus({preventScroll: true}); flashTarget(t);
    });
  }
  // scope: the net's highlight scope, from the worker's compiled nets (WaffleCrossProbe.probe).
  function probe(targets, net, keyboard, scope) {
    if (!targets.length) return false;
    const pane = host.panes().find(p => host.docById(p.docId)?.kind === "schematic");
    const t = targets.find(x => x.doc.id === pane?.docId) || targets[0];
    if (!pane || pane.active) {
      const ok = jump(t);
      if (ok) host.setHighlight(net, scope);
      return ok;
    }
    const ok = G.WaffleCrossProbe?.go({docId: t.doc.id, ids: [t.item.id], net, box: C.grow(T.bounds(t), 3), label: describe(t), kind: "net", ...(t.instance ? {instanceId: t.instance.id} : {})}, keyboard, scope) ?? false;
    if (ok) { if (t.instance) activateInstance(t.doc.id, t.instance.id); pendingProbe = t; flashTarget(t); }
    return ok;
  }

  function close() {
    cancelHover(); hover.cancel("connection"); hover.release("connection"); chooser = false;
    if (!card) return;
    const {root} = card; disposeView(card); card = null;
    const focused = root.contains(document.activeElement);
    root.remove();
    if (focused) host.canvas()?.focus({preventScroll: true});
  }
  function settleLeave() {
    cancelHover(); hover.cancel("connection");
    if (card && !chooser && !card.root.contains(document.activeElement)) hover.leave("connection", LEAVE, close);
  }
  function position(view) {
    const {root, t} = view, area = t.pane.canvas.getBoundingClientRect();
    const [x, y, r, b] = screenBox(t, t.pane), w = root.offsetWidth, h = root.offsetHeight, margin = 4;
    const top = margin + (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--window-caption-height")) || 0);
    const box = {left: margin, top, right: innerWidth - margin, bottom: innerHeight - margin};
    const anchor = {left: x, top: y, right: r, bottom: b}, spec = {gap: 9, order: ["right", "left", "bottom", "top"], ranks: ["start"]};
    const inside = rect => rect.left >= area.left && rect.right <= area.right && rect.top >= area.top && rect.bottom <= area.bottom;
    const p = hover.firstFit(anchor, w, h, box, {...spec, clear: inside}) || hover.firstFit(anchor, w, h, box, spec);
    if (!p) { close(); return; }
    root.style.left = p.left + "px"; root.style.top = p.top + "px";
    view.rect = [p.left, p.top, p.left + w, p.top + h];
  }

  function targetRow(view, t) {
    const row = C.button(null, () => jump(t), "sheet-connection-target ui-button");
    row.dataset.doc = t.doc.id; row.dataset.item = t.item.id; row.dataset.instance = t.instance.id;
    if (t.entry) row.dataset.entry = t.entry.id;
    const thumb = C.el("canvas"); thumb.setAttribute("aria-hidden", "true");
    const text = C.el("span", null, "sheet-connection-caption"); text.append(C.el("strong", sheetName(t)), C.el("small", describe(t)));
    row.append(thumb, text); view.targets.set(thumb, t);
    return row;
  }
  function thumbnails(view) {
    const signal = view.abort.signal;
    if (!view.root.isConnected) return;
    if (typeof IntersectionObserver === "undefined") { for (const [node, t] of view.targets) T.request(host, node, t, signal); return; }
    view.observer = new IntersectionObserver(entries => {
      if (signal.aborted) return;
      for (const e of entries) if (e.isIntersecting) { view.observer.unobserve(e.target); T.request(host, e.target, view.targets.get(e.target), signal); }
    });
    for (const n of view.targets.keys()) view.observer.observe(n);
  }
  function render(view) {
    stopList(view); view.abort = new AbortController(); view.targets = new Map();
    const {body, t} = view, target = targetOf(view), key = JSON.stringify(target);
    const res = view.generation === current() && view.key === key ? view.result : null;
    const oldTop = body.scrollTop; body.replaceChildren();
    const note = (text, cls = "sheet-connection-summary") => body.append(C.el("p", text, cls));
    const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");
    if (!res) {
      note("Waiting for sheet connections…");
      if (view === card && !chooser && !current() && manual()) body.append(C.button("Load connections", () => prepare(true), "sheet-connection-more ui-button"));
      else requestRows(view, target, key);
    } else {
      if (t.kind === "power") note(t.name + ": " + plural(res.count, "connection") + " on " + plural(res.sheets, "sheet"));
      if (prepared?.partial) note("Showing connections on loaded sheets");
      else if (!res.otherSheet) note("Not connected to any other sheet");
      if (res.count && t.kind !== "power") note(plural(res.listCount, "connection"));
      for (const dest of res.targets) body.append(targetRow(view, dest));
      if (t.kind !== "power" && res.listCount > res.targets.length)
        body.append(C.button("Show more connections (" + (res.listCount - res.targets.length) + ")", () => requestRows(view, target, key, res.targets.length), "sheet-connection-more ui-button"));
      for (const msg of res.ignored) note(msg, "sheet-connection-reason");
    }
    body.scrollTop = oldTop; thumbnails(view);
    if (view === card) position(view);
  }
  function updateLists() {
    if (card) render(card);
    if (card && chooser && !card.root.contains(document.activeElement)) card.root.querySelector("button")?.focus({preventScroll: true});
    if (pinned?.root.isConnected) render(pinned); else { disposeView(pinned); pinned = null; }
  }

  function open(t, direct = false, explicit = direct) {
    if (explicit) hover.dismiss();
    close();
    function present(result) {
      chooser = explicit;
      const root = C.el("section", null, "ui-tooltip is-card sheet-connection-card"), title = C.el("h3", describe(t), "sheet-connection-title");
      root.setAttribute("role", "region"); root.setAttribute("aria-label", "Connections for " + describe(t));
      const body = C.el("div", null, "sheet-connection-list"); root.append(title, body); document.body.append(root);
      root.addEventListener("pointerenter", () => hover.stay("connection"));
      root.addEventListener("pointerleave", settleLeave);
      root.addEventListener("focusout", e => { if (!root.contains(e.relatedTarget) && !root.matches(":hover")) hover.leave("connection", LEAVE, close); });
      card = {root, body, t, direct, camera: t.pane.view.camera()};
      if (result) Object.assign(card, {result, generation: current(), key: JSON.stringify(targetOf(card))});
      render(card);
      if (direct) root.querySelector("button")?.focus({preventScroll: true});
      return !!card;
    }
    if (explicit) present();
    else if (manual() && !current()) hover.show("connection", t.pane.canvas, () => present());
    else {
      const scope = hover.locate(t.pane.canvas);
      if (!scope) return;
      const controller = new AbortController(), intent = pendingHover = {t, controller};
      lookup(targetOf({t, direct}, true), controller.signal).then(result => {
        if (pendingHover !== intent) return;
        pendingHover = null;
        if (result?.source && hover.valid(scope)) hover.show("connection", t.pane.canvas, () => present(result));
      }).catch(() => { if (pendingHover === intent) pendingHover = null; });
    }
  }
  function direct(hit) {
    const t = sourceOf(hit); if (!t) return false;
    open(t, true); if (card) card.awaitDirect = true; return true;
  }

  function properties(panel, doc, item) {
    if (!item || doc.kind !== "schematic") return;
    disposeView(pinned); pinned = null;
    panel.querySelector(".sheet-connection-properties")?.remove();
    let entry = null;
    if (item.kind === "sheetsymbol") {
      if (!item.entries?.length) return;
      entry = item.entries.find(e => e.id === focusEntry?.entryId && item.id === focusEntry.itemId && doc.id === focusEntry.docId) || item.entries[0];
    }
    const kind = entry ? "entry" : H.sourceType(item);
    if (!kind) return;
    const root = host.ui.section(panel, "Connects to"); root.classList.add("sheet-connection-properties");
    if (entry && item.entries.length > 1) {
      const select = C.el("select"); select.setAttribute("aria-label", "Sheet entry for connections");
      for (const e of item.entries) select.add(new Option(e.name, e.id));
      select.value = entry.id;
      select.onchange = () => { focusEntry = {docId: doc.id, itemId: item.id, entryId: select.value}; properties(panel, doc, item); panel.querySelector(".sheet-connection-properties select")?.focus(); };
      root.append(select);
    }
    const body = C.el("div", null, "sheet-connection-list"); root.append(body);
    pinned = {root, body, t: {doc, item, entry, kind, name: entry?.name ?? item.text}};
    render(pinned);
  }
  function refreshProperties() {
    const [id, ...rest] = host.selection(), d = host.doc();
    if (id && !rest.length && d.kind === "schematic") properties(document.getElementById("inspector"), d, d.items.find(i => i.id === id));
  }

  function attach(h) {
    if (host === h) return;
    host = h;
    hover.register("connection", {hide: close, contains: target => card?.root.contains(target), over: (_c, _x, _y, hit) => sourceOf(hit), reset: cancelHover});
    const paneAt = e => e.target?.tagName === "CANVAS" && e.target.closest("#editor-panes") && h.panes().find(p => p.canvas === e.target && h.docById(p.docId)?.kind === "schematic");
    let lastControl = null, pendingControl = null, completedControl = null;
    const near = (a, e) => a && a.canvas === e.target && Math.hypot(a.x - e.clientX, a.y - e.clientY) < 5;
    document.addEventListener("contextmenu", e => {
      if (!e.ctrlKey || e.button !== 0 || h.tool() !== "select" || !paneAt(e)) return;
      const hit = h.hit(e.target, e.clientX, e.clientY), t = sourceOf(hit);
      if (!t) { lastControl = null; return; }
      const rec = {canvas: e.target, x: e.clientX, y: e.clientY, at: performance.now(), hit, t};
      if (near(lastControl, e) && rec.at - lastControl.at < 500 && sameSource(lastControl.t, t)) { pendingControl = rec; lastControl = null; }
      else lastControl = rec;
      e.preventDefault();
    }, true);
    document.addEventListener("pointerup", e => {
      const rec = pendingControl; pendingControl = null;
      if (near(rec, e) && e.ctrlKey && !h.drag?.()?.before) { completedControl = rec; direct(rec.hit); }
    });
    document.addEventListener("dblclick", e => {
      if (e.ctrlKey && near(completedControl, e) && performance.now() - completedControl.at < 200) { completedControl = null; e.preventDefault(); }
    }, true);
    document.addEventListener("pointermove", e => {
      if (card && (card.root.contains(e.target) || C.inside([e.clientX, e.clientY], card.rect))) { hover.stay("connection"); return; }
      const pane = paneAt(e);
      if (e.pointerType === "touch" || e.buttons || h.tool() !== "select" || h.drag() || !pane) { settleLeave(); return; }
      if (chooser || card?.root.contains(document.activeElement)) return;
      const canvas = e.target, x = e.clientX, y = e.clientY;
      if (pendingHover && sameSource(pendingHover.t, sourceOf(h.hit(canvas, x, y)))) return;
      if (card) {
        const t = sourceOf(h.hit(canvas, x, y));
        if (sameSource(card.t, t)) { hover.stay("connection"); return; }
        if (!t) { settleLeave(); return; }
      }
      const pendingPt = hover.pending("connection");
      if (pendingPt?.canvas === canvas && Math.hypot(x - pendingPt.x, y - pendingPt.y) < 4) return;
      close();
      hover.queue("connection", canvas, DWELL, {canvas, x, y}, () => {
        const t = sourceOf(h.hit(canvas, x, y));
        if (t && hover.preferred("connection", canvas, x, y)) open(t);
      });
    }, {passive: true});
    document.addEventListener("pointerout", e => { if (paneAt(e) && !card?.root.contains(e.relatedTarget)) settleLeave(); }, {passive: true});
    document.addEventListener("pointerdown", e => {
      if (card?.root.contains(e.target)) return;
      close();
      if (e.button === 0 && paneAt(e) && h.tool() === "select" && !h.panHeld?.()) {
        const t = sourceOf(h.hit(e.target, e.clientX, e.clientY));
        if (t?.entry) { focusEntry = {docId: t.doc.id, itemId: t.item.id, entryId: t.entry.id}; queueMicrotask(() => { if (pinned?.t.item === t.item && pinned.t.entry !== t.entry) refreshProperties(); }); }
      }
    }, {capture: true, passive: true});
    document.addEventListener("keydown", e => {
      if (e.key === "Tab" && !e.shiftKey && card && e.target === card.t.pane.canvas) {
        const first = card.root.querySelector("button"); if (first) { e.preventDefault(); first.focus({preventScroll: true}); return; }
      }
      if (e.key === "Escape" && chooser && !e.defaultPrevented && !e.isComposing) { e.preventDefault(); e.stopPropagation(); close(); }
    }, true);
    document.addEventListener("wheel", e => { if (chooser && !card?.root.contains(e.target)) close(); }, {capture: true, passive: true});
    document.addEventListener("waffle-canvas-hold", e => {
      const d = e.detail, canvas = d?.canvas || e.target;
      if (e.defaultPrevented || !canvas?.closest?.("#editor-panes") || !Number.isFinite(d?.clientX) || !Number.isFinite(d?.clientY)) return;
      const t = sourceOf(h.hit(canvas, d.clientX, d.clientY));
      if (t) { e.preventDefault(); open(t, false, true); }
    });
    h.on("document", () => {
      close(); setOccurrence(h.currentId());
      if (pendingProbe?.doc === h.doc()) { setTarget(pendingProbe); pendingProbe = null; refreshProperties(); }
      prepare();
    });
    h.on("panes", () => { close(); prepare(); });
    h.on("folder-owner", () => { close(); cancelPreparation(); prepared = null; updateLists(); prepare(); });
    // The same project shown again (a workspace window's refresh after each edit) keeps the sheet entry chosen in the
    // Inspector and the active sheet instance, which are ids; the Inspector builds its connections again.
    h.on("replace", detail => {
      close(); clearFlash(); cancelPreparation(); disposeView(pinned); prepared = pinned = pendingProbe = null; T.reset();
      if (!detail?.sameProject) { focusEntry = null; setOccurrence(h.currentId()); }
    });
    h.on("change", () => { if (occurrence) setOccurrence(occurrence.docId, occurrence.instanceId); close(); cancelPreparation(); if (!current()) { updateLists(); prepare(!!pinned?.root.isConnected); } });
    h.on("move-end", () => { if (!current()) prepare(!!pinned?.root.isConnected); });
    h.on("frame", () => {
      if (flash) placeFlash();
      if (card && chooser) { const cam = card.t.pane.view.camera(); if (cameraChanged(cam, card.camera)) { card.camera = cam; position(card); } }
    });
    G.addEventListener("resize", close); G.addEventListener("blur", close);
    G.addEventListener("atrium-theme", () => { T.reset(); updateLists(); });
    document.addEventListener("visibilitychange", () => { if (visible()) prepare(); else { close(); cancelPreparation(); } });
    G.WafflePower?.onChange?.(() => { if (efficient()) cancelPreparation(); if (visible()) prepare(); });
    refreshProperties(); prepare();
  }
  if (G.document?.createElement) C.ready(attach);
  return {current, lookup, connectionsFor, sourceOf, jump, direct, probe, properties, activateInstance, location, restoreLocation};
})();
