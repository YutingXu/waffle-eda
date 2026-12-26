"use strict";
// Compiled Channel Tabs (Editor | CH1 | CH2 … strip) & Live Zone Cross-References.
globalThis.WaffleChannelTabs = (() => {
  const G = globalThis;
  const H = () => G.WaffleHierarchy;
  const SC = () => G.WaffleSheetConnections;
  const CP = () => G.WaffleConnectionPreview;
  const fallbackCache = new WeakMap();
  const defsOf = (project, defs) => defs || new Map((project.library || []).map(d => [d.id, d]));
  const labelOf = (inst, fallback) => (inst.suffix || "").replace(/^_/, "") || inst.label || fallback;

  function stateFor(host, project = host?.project?.()) {
    const init = () => ({activeByDoc: new Map(), crossRefCache: null, viewCache: null, tabSig: null, tabInstSig: null});
    if (host?.projectCache) return host.projectCache("channelTabs", init);
    if (!project || typeof project !== "object") return init();
    let s = fallbackCache.get(project);
    if (!s) fallbackCache.set(project, s = init());
    return s;
  }

  const crossRefsEnabled = () => G.WafflePref ? G.WafflePref.get("schematic.crossReferences", true) !== false : true;
  const syncCrossRefMenu = () => G.WaffleNavCommon?.setChecked?.("sch-cross-refs", crossRefsEnabled());
  // The setting changed, here or in another window: the tick and the sheet follow.
  function crossRefsChanged(host) {
    syncCrossRefMenu();
    if (!host) return;
    stateFor(host).crossRefCache = null;
    host.invalidate?.(); host.redraw?.();
  }
  function toggleCrossRefs(host) {
    const next = !crossRefsEnabled();
    G.WafflePref?.set("schematic.crossReferences", next);
    crossRefsChanged(host);
    host?.info?.("Sheet cross-references " + (next ? "on" : "off") + ".");
    return next;
  }

  const instancesForDoc = (project, doc) => project && doc?.kind === "schematic" && H()
    ? H().instancesCached(project).instances.filter(i => i.doc.id === doc.id) : [];
  const activeInstance = (host, docId) => host && docId ? (stateFor(host).activeByDoc.get(docId) || null) : null;
  function setActiveInstance(host, docId, instanceId) {
    const st = stateFor(host), next = instanceId || null, changed = activeInstance(host, docId) !== next;
    if (changed) {
      if (next) st.activeByDoc.set(docId, next); else st.activeByDoc.delete(docId);
      st.crossRefCache = st.viewCache = null;
    }
    CP()?.activateInstance?.(docId, next); // also for the tab already chosen: a jump may have left its channel
    if (changed) host.instanceChanged();
    return changed;
  }

  function setCrossRefPaint(item, nextList) {
    const next = {...item.schPaint};
    if (nextList?.length) next.crossReferences = nextList; else delete next.crossReferences;
    if (Object.keys(next).length) item.schPaint = next; else delete item.schPaint;
  }

  function compiledView(project, doc, instanceId, defs, rev = null) {
    if (!project || !doc || !instanceId || !H()) return null;
    const inst = instancesForDoc(project, doc).find(i => i.id === instanceId);
    if (!inst) return null;
    const instMap = H().compileCached(project, {defs: defsOf(project, defs)}).byInstance?.get(inst.id) || null;
    const refOf = part => inst.designator ? inst.designator(part) : (part.ref + (inst.suffix || ""));
    const partViews = new WeakMap();
    return {
      instance: inst, instanceId: inst.id, rev, label: labelOf(inst, doc.name), refOf,
      displayPart(part) {
        if (!part || part.kind !== "part") return part;
        const ref = refOf(part);
        if (ref === part.ref) return part;
        let view = partViews.get(part);
        if (!view || view.ref !== ref) partViews.set(part, view = Object.assign(Object.create(part), {ref}));
        return view;
      },
      netOfPin: (partId, pinNum) => instMap?.byPin?.get(partId + "/" + pinNum) || "",
      netOfWire: wireId => instMap?.byWire?.get(wireId) || ""
    };
  }

  // Live cross-references come from the design worker, which holds the compiled hierarchy, so a paint never
  // compiles the hierarchy or indexes its connections. A sheet keeps its last labels until the reply for this
  // revision arrives, and that reply repaints.
  function liveCrossRefs(project, doc, instanceId, rev, host) {
    if (!crossRefsEnabled() || !host || !project || doc?.kind !== "schematic" || rev == null || !SC()?.crossReferenceLabels) return null;
    if (project.documents.filter(d => d.kind === "schematic").length < 2) return null;
    const st = stateFor(host, project), keyId = instanceId || null, c = st.crossRefCache;
    const same = !!c && c.docId === doc.id && c.instanceId === keyId;
    if (same && (c.rev === rev || c.pending === rev)) return c.map;
    const worker = G.WaffleDesignWorker || G.WaffleLazy?.need("WaffleDesignWorker");
    if (!worker) return null;
    const entry = st.crossRefCache = {rev: null, pending: rev, docId: doc.id, instanceId: keyId, map: same ? c.map : null};
    const isCurrent = () => st.crossRefCache === entry && host.project() === project && host.revision?.() === rev;
    Promise.resolve(worker).then(svc => svc.run(host, "schematic-connections", {crossRefs: {docId: doc.id, instanceId: keyId}}, {isCurrent})).then(located => {
      if (!isCurrent() || !Array.isArray(located)) return;
      const targets = new Map(located.map(([id, list]) => [id, list.map(t => SC().bindTarget(host, t)).filter(Boolean)]));
      const labels = SC().crossReferenceLabels(project, targets);
      Object.assign(entry, {rev, pending: null, map: labels.size ? new Map([...labels].map(([id, info]) => [id, info.text])) : null});
      host.invalidate?.();
    }).catch(() => { if (st.crossRefCache === entry) entry.pending = null; });
    return entry.map;
  }

  function walkCrossRefs(project, touched, visitSheet) {
    let count = 0, sheets = 0;
    G.Waffle.locks.automatic("crossReferences");
    for (const doc of project?.documents || []) {
      if (doc.kind !== "schematic") continue;
      const changed = visitSheet(doc);
      if (changed.length) { count += changed.length; sheets++; if (Array.isArray(touched)) touched.push({doc, items: changed}); }
    }
    return {count, sheets};
  }
  function updateCrossReferences(project, defs, {touched} = {}) {
    if (!H() || !SC()?.zoneCrossReferences) return {updated: 0, sheets: 0};
    const compiled = H().compile(project, {defs: defsOf(project, defs)});
    const {count, sheets} = walkCrossRefs(project, touched, doc => {
      const refs = SC().zoneCrossReferences(project, compiled, doc, null), changed = [];
      for (const item of doc.items) {
        const kind = H().sourceType(item);
        if (kind !== "port" && kind !== "offsheet") continue;
        const info = refs.get(item.id), existing = item.schPaint?.crossReferences || [];
        if (existing.some(c => !c.generated)) continue;
        if (info?.text) {
          const w = G.WaffleSchObjects?.portShape ? G.WaffleSchObjects.portShape(item).w : 10;
          const dx = G.Waffle.isOffsheet(item) && G.Waffle.offsheetIO(item.io) === "unspecified" ? w + 1.4 : w + 1.0;
          setCrossRefPaint(item, [{at: [dx, 0], text: "[" + info.text + "]", angle: 0, size: 1.58, family: "Times New Roman", align: "left", baseline: "middle", generated: true}]);
          changed.push(item);
        } else if (existing.length) { setCrossRefPaint(item, null); changed.push(item); }
      }
      return changed;
    });
    return {updated: count, sheets};
  }
  function clearCrossReferences(project, {touched} = {}) {
    return walkCrossRefs(project, touched, doc => {
      const changed = [];
      for (const item of doc.items) {
        const list = item.schPaint?.crossReferences;
        if (Array.isArray(list) && list.some(c => c.generated)) { setCrossRefPaint(item, list.filter(c => !c.generated)); changed.push(item); }
      }
      return changed;
    }).count;
  }

  function canvasOptions(host, doc) {
    if (!host || doc?.kind !== "schematic") return {};
    const project = host.project(), defs = host.defs?.(), instId = activeInstance(host, doc.id), rev = host.revision?.() ?? null;
    let view = null;
    if (instId) {
      const st = stateFor(host, project), vc = st.viewCache;
      if (vc && rev != null && vc.rev === rev && vc.docId === doc.id && vc.instanceId === instId && vc.defs === defs) view = vc.view;
      else { view = compiledView(project, doc, instId, defs, rev); if (rev != null) st.viewCache = {rev, docId: doc.id, instanceId: instId, defs, view}; }
    }
    const xrefs = liveCrossRefs(project, doc, instId, rev, host);
    return {...(view ? {compiledView: view} : {}), ...(xrefs ? {liveCrossRefs: xrefs} : {})};
  }

  // ------------------------------------------------------------------ bottom channel tab strip UI
  let barRefs = null;
  function ensureBar() {
    if (typeof document === "undefined") return null;
    if (barRefs?.bar.isConnected) return barRefs;
    const area = document.getElementById("editor-area"), N = G.WaffleNavCommon;
    if (!area || !N) return null;
    const bar = N.elWithAttributes("div", null, "channel-tab-bar", {id: "channel-tab-bar"}); bar.hidden = true;
    const tabs = N.elWithAttributes("div", null, "ui-tabs channel-tabs-strip", {role: "tablist", "aria-label": "Compiled sheet channels", "data-strip": ""});
    const meta = N.el("span", null, "channel-tab-meta");
    bar.append(tabs, meta);
    const layerBar = area.querySelector(".layer-bar");
    if (layerBar) area.insertBefore(bar, layerBar); else area.append(bar);
    return barRefs = {bar, tabs, meta};
  }
  const hide = () => { if (barRefs) barRefs.bar.hidden = true; };

  // The project leaves the editor. The same one shown again (a workspace window's refresh after an edit, a save that
  // reopens its folder) is a new object and keeps the tabs chosen, which are ids.
  let scoped = null;
  function leaveWith(host, scope) {
    const st = stateFor(host);
    scope.add(detail => {
      st.tabSig = st.tabInstSig = st.viewCache = st.crossRefCache = null; hide();
      if (detail?.sameProject) stateFor(host).activeByDoc = st.activeByDoc;
    });
  }

  function sync(host) {
    if (!host) return;
    syncCrossRefMenu();
    const doc = host.doc?.(), project = host.project?.();
    if (!doc || doc.kind !== "schematic" || !project) { hide(); return; }
    const st = stateFor(host, project);
    if (scoped !== host) { scoped = host; host.onProjectScope(scope => leaveWith(host, scope)); }
    const insts = instancesForDoc(project, doc), curId = st.activeByDoc.get(doc.id) || null;
    if (curId && !insts.some(i => i.id === curId)) setActiveInstance(host, doc.id, null);
    if (insts.length < 2) { st.tabSig = st.tabInstSig = null; hide(); return; }
    const refs = ensureBar();
    if (!refs) return;
    const {bar, tabs, meta} = refs, activeId = st.activeByDoc.get(doc.id) || null;
    const tabLabel = inst => labelOf(inst, "Instance " + (inst.ordinal || 1));
    const instSig = doc.id + "|" + doc.name + "|" + insts.map(i => i.id + ":" + tabLabel(i)).join(","), fullSig = instSig + "#" + (activeId || "");
    if (!bar.hidden && st.tabSig === fullSig) return;
    if (st.tabInstSig === instSig && tabs.children.length === insts.length + 1) {
      for (const btn of tabs.children) {
        const selected = (btn.dataset.instanceId || null) === activeId;
        btn.setAttribute("aria-selected", String(selected)); btn.tabIndex = selected ? 0 : -1;
      }
    } else {
      tabs.replaceChildren();
      const addTab = (id, label, title) => {
        const selected = (id || null) === activeId;
        const btn = G.WaffleNavCommon.elWithAttributes("button", label, "ui-tab", {type: "button", role: "tab", title, "aria-selected": String(selected)});
        if (id) btn.dataset.instanceId = id;
        btn.tabIndex = selected ? 0 : -1; btn.onclick = () => setActiveInstance(host, doc.id, id);
        tabs.append(btn);
      };
      addTab(null, "Editor", "Logical source sheet (" + doc.name + ")");
      for (const inst of insts) { const label = tabLabel(inst); addTab(inst.id, label, "Compiled channel " + label + " of " + doc.name); }
      st.tabInstSig = instSig;
    }
    const activeInst = activeId ? insts.find(i => i.id === activeId) : null;
    meta.textContent = activeInst ? "Compiled · " + tabLabel(activeInst) : insts.length + " compiled channels";
    st.tabSig = fullSig; bar.hidden = false;
  }

  function act(action, host) {
    if (!host) return;
    if (action === "sch-cross-refs") { toggleCrossRefs(host); return; }
    const touched = [];
    if (action === "sch-update-cross-refs") {
      let res;
      host.edit(() => { res = updateCrossReferences(host.project(), host.defs(), {touched}); }, "Update sheet cross-references", () => touched);
      host.info(res?.updated ? "Updated " + res.updated + " cross-reference" + (res.updated === 1 ? "" : "s") + " across " + res.sheets + " sheet" + (res.sheets === 1 ? "" : "s") + "." : "No cross-references to update.");
    } else if (action === "sch-clear-cross-refs") {
      let n = 0;
      host.edit(() => { n = clearCrossReferences(host.project(), {touched}); }, "Clear generated cross-references", () => touched);
      host.info(n ? "Cleared " + n + " generated cross-reference" + (n === 1 ? "" : "s") + "." : "No generated cross-references to clear.");
    }
  }

  return {crossRefsEnabled, crossRefsChanged, toggleCrossRefs, instancesForDoc, activeInstance, setActiveInstance, compiledView, liveCrossRefs, updateCrossReferences, clearCrossReferences, canvasOptions, sync, hide, act};
})();
if (globalThis.document) {
  const register = () => {
    const N = globalThis.WaffleNavCommon;
    N?.menuItem?.("view", "sch-cross-refs", "Port and off-sheet cross references", {scope: "schematic", checkable: true});
    N?.setChecked?.("sch-cross-refs", globalThis.WaffleChannelTabs.crossRefsEnabled());
    N?.menuItem?.("tools", "sch-update-cross-refs", "Cross references » Update sheet cross references", {scope: "schematic"});
    N?.menuItem?.("tools", "sch-clear-cross-refs", "Cross references » Clear generated cross references", {scope: "schematic"});
  };
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", register, {once: true});
  else register();
}
