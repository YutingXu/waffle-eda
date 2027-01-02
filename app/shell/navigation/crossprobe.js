"use strict";
// Cross-probing UI between schematic and board (Altium: Ctrl+double-click, Cross Select Mode).
// Pure matching lives in app/kernel/model/counterparts.js (WaffleCounterparts).
//
// UI: Ctrl/Cmd+double-click probes the object under the pointer; Tools → Cross probe (T C,
// selection) and the context menu probe the selection. Alt+click (without dragging) highlights
// the net under the pointer in place, as in Altium: it no longer leaves the sheet.
// With the split view open the other pane eases to the object (split-follow.js) without taking
// focus; otherwise the editor switches to the other document. Tools → Cross select mode
// mirrors every selection change into the other document, live in a split view.
globalThis.WaffleCrossProbe = (() => {
  const C = globalThis.WaffleNavCommon;
  const M = () => globalThis.WaffleCounterparts, Hier = () => globalThis.WaffleHierarchy;

  let host = null, crossSelect = false, applying = false, shownDoc = null;
  const overrides = new Map();   // docId → ids to show (inactive pane) and apply when it activates
  const requests = {};           // kind → the newest request waiting for the design worker
  crossSelect = C.crossSelectEnabled();

  // The inactive split pane eases to the target (split-follow.js, when loaded); the camera keeps a flipped board flipped.
  const keyboardProbe = () => globalThis.document?.documentElement?.dataset?.motionInput === "keyboard";
  function zoomPane(pane, box, other, keyboard) {
    if (!pane?.view || !box) return;
    const F = globalThis.WaffleSplitFollow;
    if (other && F?.glide) { F.glide(pane, box, {kind: host?.docById(pane.docId)?.kind, force: true, level: keyboard ? "off" : null}); return; }
    const w = pane.canvas.clientWidth || 800, h = pane.canvas.clientHeight || 600, cam = pane.view.camera();
    const target = {...cam, ...C.cameraFor(box, w, h, cam)}, camera = globalThis.WaffleCamera;
    if (!other && camera?.flyTo) camera.flyTo(target, {view: pane.view, canvas: pane.canvas, ms: keyboard ? 0 : undefined});
    else pane.view.restoreCamera(target);
  }
  function otherLabel(kind) { return kind === "pcb" ? "schematic" : "board"; }
  function activateOccurrence(docId, instId) {
    if (!instId) return;
    const cp = globalThis.WaffleConnectionPreview;
    if (cp) { cp.activateInstance(docId, instId); return; }
    if (!globalThis.document?.createElement) return; // headless: no sheet occurrence to show
    const p = host.project(), target = host.docById(docId);
    globalThis.WaffleLazy.need("WaffleConnectionPreview").then(api => {
      if (host.project() === p && host.docById(docId) === target) {
        api.activateInstance(docId, instId);
        host.redraw();
      }
    }, error => host.info(error.message));
  }
  // Pins and nets read the compiled project from the design worker (WaffleLiveSchematic), never a compile on this thread.
  // run(hierarchy, current) goes ahead only while current(): a newer request of its kind, or a change of the project, of
  // document docId, of the active document, of the revision or of the selection drops it. Without need, or headless (no
  // worker), run(undefined, current) runs now and compiles what it needs. h: the navigation host (split-follow.js passes its own).
  // While objects are carried the worker cannot read the design. Unless it had, run(null, current) goes by the names of the
  // document where they are the project's: with one sheet, or for a highlight on a board.
  const oneSheet = p => Hier().instancesCached(p).instances.length <= 1;
  function withHierarchy(kind, docId, run, need = true, h = host) {
    const request = requests[kind] = {}, p = h.project(), from = h.docById?.(docId), active = h.currentId();
    const revision = h.revision?.(), selection = String(h.selection?.());
    const current = () => requests[kind] === request && h.project() === p && h.docById?.(docId) === from &&
      h.currentId() === active && h.revision?.() === revision && String(h.selection?.()) === selection;
    if (!need || !globalThis.document?.createElement) return run(undefined, current);
    const ask = (api, retries = 0) => api.request(h).then(r => r.hierarchy, error =>
      error?.name !== "AbortError" || !current() ? Promise.reject(error) :
        !h.drag?.()?.before ? retries < 3 ? ask(api, retries + 1) : Promise.reject(error) :
          oneSheet(p) || kind === "highlight" && from?.kind === "pcb" ? null :
            Promise.reject(Error("The nets of several sheets cannot be read while objects are being moved. Place them first.")));
    Promise.resolve(globalThis.WaffleLiveSchematic || globalThis.WaffleLazy.need("WaffleLiveSchematic"))
      .then(api => current() ? ask(api) : null).then(hierarchy => current() ? run(hierarchy, current) : null)
      .catch(error => { if (current()) h.info(error.message || String(error)); });
    return true;
  }
  // Carry out a resolved probe. Never steals focus from the active pane in split view.
  // `scope` is the net's highlight scope (null: none); without it, it comes from the compiled project (withHierarchy).
  function go(res, keyboard = keyboardProbe(), scope) {
    if (!host || !res) return false;
    if (globalThis.WaffleProjectWindowClient?.routeProbe(res, keyboard)) return true;
    if (scope === undefined && res.net)
      return withHierarchy("probe", res.docId, hierarchy => go(res, keyboard, M().compiledHighlightScope(host.project(), host.defs(), res.net, hierarchy)));
    const panes = host.panes(), active = panes.find(p => p.active), other = panes.find(p => !p.active);
    const targetDoc = host.docById?.(res.docId);
    const activateTargetInstance = () => {
      if (targetDoc?.kind !== "schematic") return;
      const occs = scope?.get(res.docId);
      const curInst = C.paletteInstance(host, res.docId) || null;
      const nextInst = res.instanceId || (occs && (!curInst || !occs.has(curInst)) ? occs.keys().next().value : null);
      if (nextInst) activateOccurrence(res.docId, nextInst);
    };
    if (active && active.docId === res.docId) {
      activateTargetInstance();
      if (res.net) host.setHighlight(res.net, scope);
      host.select(res.ids); zoomPane(active, res.box, false, keyboard); host.redraw();
    } else if (other && host.showInOther(res.docId)) {
      activateTargetInstance();
      if (res.net) host.setHighlight(res.net, scope);
      overrides.set(res.docId, res.ids);
      zoomPane(host.panes().find(p => !p.active), res.box, true, keyboard); host.invalidate();
    } else {
      overrides.delete(res.docId);
      host.selectDocument(res.docId);
      activateTargetInstance();
      if (res.net) host.setHighlight(res.net, scope);
      host.select(res.ids);
      zoomPane(host.panes().find(p => p.active), res.box, false, keyboard); host.redraw();
    }
    host.info("Cross-probe: " + res.label + " in " + (targetDoc?.name || "the other document"));
    return true;
  }
  function probe(target, keyboard = keyboardProbe()) {
    if (!host) return false;
    if (!target) { requests.probe = null; host.info("Select a component, pin or net to cross-probe."); return false; }
    const fromId = target.docId || host.currentId(), from = host.docById?.(fromId);
    const activeInstance = !target.instanceId && from?.kind === "schematic" ? C.paletteInstance(host, fromId) : null;
    const probeTarget = activeInstance ? {...target, instanceId: activeInstance} : target;
    if (globalThis.WaffleProjectWindowClient?.probeHere(probeTarget, keyboard)) return true;
    const fallback = hierarchy => {
      const p = host.project(), res = M().resolve(p, host.defs(), fromId, probeTarget, hierarchy);
      if (!res) {
        const what = probeTarget.kind === "net" ? "Net " + probeTarget.net : (probeTarget.ref || "This component") + (probeTarget.kind === "pin" ? "-" + probeTarget.pin : "");
        host.info(what + " has no match in the " + otherLabel(from?.kind) + ".");
        return false;
      }
      if (probeTarget.parts) { // several parts: every one that is in that document
        const to = p.documents.find(d => d.id === res.docId), ids = M().mirror(p, host.defs(), fromId, probeTarget.parts, res.docId, hierarchy), found = new Set(ids);
        Object.assign(res, {ids, label: ids.length + (ids.length === 1 ? " component" : " components"), box: to.items.filter(i => found.has(i.id)).reduce((box, i) => C.union(box, C.itemBox(to, host.defs(), i)), null)});
      }
      return go(res, keyboard, M().compiledHighlightScope(p, host.defs(), res.net, hierarchy));
    };
    // A part matches by link or designator. A pin or net reads the compiled project; board to sheet by net, the design
    // worker also finds the net's ports, labels and power objects (WaffleConnectionPreview), else resolve() takes it.
    const byNet = probeTarget.kind === "net" && from?.kind === "pcb";
    return withHierarchy("probe", fromId, (hierarchy, current) => {
      if (!byNet || !hierarchy) return fallback(hierarchy); // headless: no worker to ask
      const schematic = host.panes().find(pane => host.docById(pane.docId)?.kind === "schematic");
      return Promise.resolve(globalThis.WaffleConnectionPreview || globalThis.WaffleLazy.need("WaffleConnectionPreview")).then(api =>
        api.connectionsFor(probeTarget.net, schematic?.docId).then(targets => {
          if (targets && current() && !api.probe(targets, probeTarget.net, keyboard, M().highlightScopeIn(hierarchy, probeTarget.net))) fallback(hierarchy);
        }));
    }, probeTarget.kind !== "part");
  }
  function probeSelection() {
    const d = host.doc(), sel = host.selection(), selSet = new Set(sel), parts = d.items.filter(i => i.kind === "part" && selSet.has(i.id)).map(i => i.id);
    const target = M().targetForSelection(d, host.defs(), sel, host.highlight(), {project: host.project(), revisionHost: host});
    return probe(parts.length > 1 ? {...target, parts} : target);
  }
  function doubleClick(hit) {
    const item = hit?.item;
    const hierarchy = host.tool() === "select" && item && hit.doc.kind === "schematic" &&
      (globalThis.WaffleHierarchy.sourceType(item) ||
        item.kind === "sheetsymbol" && globalThis.WaffleSchObjects.entryAt(item, hit.point, 5 / hit.pane.view.scale()));
    if (hierarchy) {
      if (globalThis.WaffleConnectionPreview) globalThis.WaffleConnectionPreview.direct(hit);
      else globalThis.WaffleLazy.need("WaffleConnectionPreview").then(ui => {
        if (host.docById(hit.doc.id) === hit.doc) ui.direct(hit);
      }, err => host.info(err.message));
      return;
    }
    if (!hit?.item) { host.info("Nothing to cross-probe here."); return false; }
    return probe(M().targetAt(hit.doc, host.defs(), hit.item, hit.point, {project: host.project(), revisionHost: host}));
  }
  // Alt+click: highlight the net of the wire, pin, pad or track under the pointer (the editor dims the rest).
  function highlightHit(hit) {
    if (!hit?.item) { if (host.clearHighlight?.()) host.info("Net highlight cleared."); return false; }
    const t = M().targetAt(hit.doc, host.defs(), hit.item, hit.point, {project: host.project(), revisionHost: host}), localNet = t?.net || "";
    if (!localNet) { host.info((t?.ref || "This object") + (t?.kind === "pin" ? "-" + t.pin : "") + " is not on a net."); return false; }
    // The project's name for the net and the occurrences it lights come from the compiled project. The design worker
    // answers nothing while an object is carried; a board's net has the project's name already.
    const carried = hit.doc.kind === "pcb" && host.drag?.()?.before;
    return withHierarchy("highlight", hit.doc.id, (hierarchy = carried ? null : undefined) => {
      const activeInst = hit.doc.kind === "schematic" ? C.paletteInstance(host, hit.doc.id) || null : null;
      const resolved = M().compiledNetForHit(host.project(), host.defs(), hit, t, hierarchy, activeInst);
      const net = resolved?.net || localNet;
      if (resolved?.scope && hit.doc.kind === "pcb") {
        for (const pane of host.panes?.() || []) {
          if (host.docById?.(pane.docId)?.kind !== "schematic") continue;
          const occs = resolved.scope.get(pane.docId);
          if (!occs?.size) continue;
          const curInst = C.paletteInstance(host, pane.docId) || null;
          if (!curInst || !occs.has(curInst)) activateOccurrence(pane.docId, occs.keys().next().value);
        }
      }
      // (No sheet lights a net of a board whose occurrences are not known.)
      host.setHighlight(net, resolved?.scope || (hierarchy === null && !oneSheet(host.project()) ? new Map() : null));
      host.info("Net " + net + " highlighted. [{query-clear} or a click|A click] on empty canvas clears it.");
      return true;
    }, !carried);
  }
  function setCrossSelect(on) {
    crossSelect = !!on;
    try { globalThis.localStorage?.setItem("atrium-cross-select", crossSelect ? "1" : "0"); } catch { /* silent: probe */ }
    C.setChecked("cross-select", crossSelect);
    if (!crossSelect) { overrides.clear(); host?.invalidate(); } else selectionChanged();
    host?.info(crossSelect ? "Cross select mode on: selections mirror between schematic and board." : "Cross select mode off.");
  }
  function selectionChanged() {
    // A document switch reports its empty selection before the document itself: what was mirrored there waits for it.
    if (!host || applying || host.currentId() !== (shownDoc ??= host.currentId())) return;
    if (!crossSelect) { if (overrides.size) { overrides.clear(); host.invalidate(); } return; }
    const d = host.doc(), ids = host.selection(), want = new Set(ids);
    overrides.clear(); host.invalidate();
    // Parts mirror by link or designator; wires, tracks and net tags by net, from the compiled project.
    withHierarchy("select", d.id, hierarchy => {
      for (const other of host.project().documents) {
        if (other.kind === d.kind) continue;
        overrides.set(other.id, M().mirror(host.project(), host.defs(), d.id, ids, other.id, hierarchy));
      }
      host.invalidate();
    }, d.items.some(i => want.has(i.id) && i.kind !== "part"));
  }
  function documentChanged() {
    const id = shownDoc = host.currentId(), ids = overrides.get(id);
    overrides.delete(id);
    applying = true;
    try { if (ids) host.select(ids); } finally { applying = false; }
    if (crossSelect) selectionChanged();
  }

  // ---- context menu (right-click on the canvas, Shift+F10 or the Menu key)
  function openMenu(x, y, opts = {}) {
    const menuOpts = opts.hit?.item && opts.target === undefined
      ? {...opts, target: M().targetAt(opts.hit.doc, host.defs(), opts.hit.item, opts.hit.point, {project: host.project(), revisionHost: host})}
      : opts;
    globalThis.WaffleLazy.need("WaffleContextMenu").then(menu => menu.open(host, x, y, menuOpts), error => host.info(error.message));
  }
  function openMenuForSelection() {
    const c = host.canvas(), b = c.getBoundingClientRect(), d = host.doc(), sel = host.selection();
    let at = [b.left + b.width / 2, b.top + b.height / 2];
    const item = d.items.find(i => i.id === sel[0]), box = item && C.itemBox(d, host.defs(), item);
    if (box) { const s = host.view().worldToScreen([(box[0] + box[2]) / 2, (box[1] + box[3]) / 2]); at = [b.left + s[0], b.top + s[1]]; }
    return openMenu(at[0], at[1]);
  }

  function attach(h) {
    host = h;
    host.registerAction("cross-probe", probeSelection);
    host.registerAction("cross-select", () => setCrossSelect(!crossSelect));
    host.registerAction("context-menu", openMenuForSelection);
    host.on("selection", selectionChanged);
    host.on("document", documentChanged);
    // Inactive pane: show the probed or mirrored objects as its selection.
    host.addRenderer((d, info) => {
      if (info.active) return null;
      const ids = overrides.get(d.id);
      return ids ? {selectedIds: new Set(ids), selected: ids[0] ?? null} : null;
    });
    if (crossSelect) selectionChanged();
  }
  C.ready(attach);

  return {withHierarchy, go, probe, probeSelection, doubleClick, highlightHit,
    highlightAt: (canvas, x, y) => highlightHit(host.hit(canvas, x, y)), setCrossSelect, crossSelect: () => crossSelect, openMenu, attach};
})();
