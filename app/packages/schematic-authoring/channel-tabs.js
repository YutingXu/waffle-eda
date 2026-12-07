"use strict";
// Compiled Channel Tabs (Altium-style Editor | CH1 | CH2 ... strip at bottom of repeated schematic sheets)
// and Live Zone Cross-References for Ports & Off-Sheet Connectors.
// Per-project state uses host.projectCache with WeakMap fallback (#328/#329 compatible).
globalThis.WaffleChannelTabs = (() => {
  const G = globalThis;
  const H = () => G.WaffleHierarchy;
  const SC = () => G.WaffleSheetConnections;
  const CP = () => G.WaffleConnectionPreview;
  const fallbackCache = new WeakMap();

  function stateFor(host, project = host?.project?.()) {
    const init = () => ({activeByDoc: new Map(), crossRefCache: null, viewCache: null, tabSig: null, tabInstSig: null});
    if (host?.projectCache) return host.projectCache("channelTabs", init);
    if (!project || typeof project !== "object") return init();
    let s = fallbackCache.get(project);
    if (!s) { s = init(); fallbackCache.set(project, s); }
    return s;
  }

  function crossRefsEnabled() {
    return G.WafflePref ? G.WafflePref.get("schematic.crossReferences", true) !== false : true;
  }
  function syncCrossRefMenu() {
    G.WaffleNavCommon?.setChecked?.("sch-cross-refs", crossRefsEnabled());
  }
  function toggleCrossRefs(host) {
    const next = !crossRefsEnabled();
    if (G.WafflePref) G.WafflePref.set("schematic.crossReferences", next);
    syncCrossRefMenu();
    if (host) {
      stateFor(host).crossRefCache = null;
      host.invalidate?.();
      host.redraw?.();
      host.info?.("Sheet cross-references " + (next ? "on" : "off") + ".");
    }
    return next;
  }

  function instancesForDoc(project, doc) {
    if (!project || !doc || doc.kind !== "schematic" || !H()) return [];
    const all = H().instancesCached(project).instances;
    return all.filter(i => i.doc.id === doc.id);
  }
  function activeInstance(host, docId) {
    if (!host || !docId) return null;
    return stateFor(host).activeByDoc.get(docId) || null;
  }
  function setActiveInstance(host, docId, instanceId) {
    const st = stateFor(host);
    const next = instanceId || null;
    if (st.activeByDoc.get(docId) === next) return false;
    if (next) st.activeByDoc.set(docId, next);
    else st.activeByDoc.delete(docId);
    st.crossRefCache = null;
    st.viewCache = null;
    CP()?.activateInstance?.(docId, next);
    host.invalidate?.();
    host.refresh?.(true, false);
    return true;
  }

  // Compiled view projection for rendering physical designators & nets of a chosen channel instance.
  function compiledView(project, doc, instanceId, defs, rev = null) {
    if (!project || !doc || !instanceId || !H()) return null;
    const inst = instancesForDoc(project, doc).find(i => i.id === instanceId);
    if (!inst) return null;
    const compiled = H().compileCached(project, {defs: defs || new Map((project.library || []).map(d => [d.id, d]))});
    const instMap = compiled.byInstance?.get(inst.id) || null;
    const refOf = part => inst.designator ? inst.designator(part) : (part.ref + (inst.suffix || ""));
    const partViews = new WeakMap();
    return {
      instance: inst,
      instanceId: inst.id,
      rev,
      label: (inst.suffix || "").replace(/^_/, "") || inst.label || doc.name,
      refOf,
      displayPart(part) {
        if (!part || part.kind !== "part") return part;
        const ref = refOf(part);
        if (ref === part.ref) return part;
        let view = partViews.get(part);
        if (!view || view.ref !== ref) {
          view = Object.assign(Object.create(part), {ref});
          partViews.set(part, view);
        }
        return view;
      },
      netOfPin: (partId, pinNum) => instMap?.byPin?.get(partId + "/" + pinNum) || "",
      netOfWire: wireId => instMap?.byWire?.get(wireId) || ""
    };
  }

  function liveCrossRefs(project, doc, defs, instanceId, rev = null, host = null) {
    if (!crossRefsEnabled() || !project || !doc || doc.kind !== "schematic" || !H() || !SC()?.zoneCrossReferences) return null;
    const sheets = project.documents.filter(d => d.kind === "schematic");
    if (sheets.length < 2) return null;
    const st = host ? stateFor(host, project) : null;
    if (st?.crossRefCache && rev != null && st.crossRefCache.rev === rev &&
        st.crossRefCache.docId === doc.id && st.crossRefCache.instanceId === (instanceId || null)) {
      return st.crossRefCache.map;
    }
    const compiled = H().compileCached(project, {defs: defs || new Map((project.library || []).map(d => [d.id, d]))});
    const full = SC().zoneCrossReferences(project, compiled, doc, instanceId || null);
    const map = new Map();
    for (const [id, info] of full) map.set(id, info.text);
    if (st && rev != null) st.crossRefCache = {rev, docId: doc.id, instanceId: instanceId || null, map};
    return map.size ? map : null;
  }

  // Materialize computed zone cross-references onto port/offsheet items (schPaint.crossReferences)
  // or clear generated cross-references, in one undo step.
  function updateCrossReferences(project, defs, {touched} = {}) {
    if (!H() || !SC()?.zoneCrossReferences) return {updated: 0, sheets: 0};
    const dMap = defs || new Map((project.library || []).map(d => [d.id, d]));
    const compiled = H().compile(project, {defs: dMap});
    let updated = 0, sheetsTouched = 0;
    for (const doc of project.documents) {
      if (doc.kind !== "schematic") continue;
      const refs = SC().zoneCrossReferences(project, compiled, doc, null);
      const changed = [];
      for (const item of doc.items) {
        const kind = H().sourceType(item);
        if (kind !== "port" && kind !== "offsheet") continue;
        const info = refs.get(item.id);
        const existing = item.schPaint?.crossReferences || [];
        const hasStatic = existing.some(c => !c.generated);
        if (hasStatic) continue;
        if (info?.text) {
          const off = G.Waffle.isOffsheet(item);
          const w = G.WaffleSchObjects?.portShape ? G.WaffleSchObjects.portShape(item).w : 10;
          const dx = off && G.Waffle.offsheetIO(item.io) === "unspecified" ? w + 1.4 : w + 1.0;
          const caption = {at: [dx, 0], text: "[" + info.text + "]", angle: 0, size: 1.58, family: "Times New Roman", align: "left", baseline: "middle", generated: true};
          item.schPaint = {...(item.schPaint || {}), crossReferences: [caption]};
          changed.push(item);
          updated++;
        } else if (existing.length) {
          const next = {...item.schPaint};
          delete next.crossReferences;
          if (Object.keys(next).length) item.schPaint = next; else delete item.schPaint;
          changed.push(item);
          updated++;
        }
      }
      if (changed.length) {
        sheetsTouched++;
        if (Array.isArray(touched)) touched.push({doc, items: changed});
      }
    }
    return {updated, sheets: sheetsTouched};
  }
  function clearCrossReferences(project, {touched} = {}) {
    let cleared = 0;
    for (const doc of project.documents || []) {
      if (doc.kind !== "schematic") continue;
      const changed = [];
      for (const item of doc.items) {
        const list = item.schPaint?.crossReferences;
        if (!Array.isArray(list) || !list.some(c => c.generated)) continue;
        const kept = list.filter(c => !c.generated);
        const next = {...item.schPaint};
        if (kept.length) next.crossReferences = kept; else delete next.crossReferences;
        if (Object.keys(next).length) item.schPaint = next; else delete item.schPaint;
        changed.push(item);
        cleared++;
      }
      if (changed.length && Array.isArray(touched)) touched.push({doc, items: changed});
    }
    return cleared;
  }

  function canvasOptions(host, doc) {
    if (!host || !doc || doc.kind !== "schematic") return {};
    const project = host.project(), defs = host.defs?.(), instId = activeInstance(host, doc.id), rev = host.revision?.() ?? null;
    let view = null;
    if (instId) {
      const st = stateFor(host, project);
      const vc = st.viewCache;
      if (vc && rev != null && vc.rev === rev && vc.docId === doc.id && vc.instanceId === instId && vc.defs === defs) {
        view = vc.view;
      } else {
        view = compiledView(project, doc, instId, defs, rev);
        if (rev != null) st.viewCache = {rev, docId: doc.id, instanceId: instId, defs, view};
      }
    }
    const xrefs = liveCrossRefs(project, doc, defs, instId, rev, host);
    return {
      ...(view ? {compiledView: view} : {}),
      ...(xrefs ? {liveCrossRefs: xrefs} : {})
    };
  }

  // ------------------------------------------------------------------ bottom channel tab strip UI
  let barEl = null;
  function ensureBar() {
    if (typeof document === "undefined") return null;
    if (barEl && barEl.isConnected) return barEl;
    const area = document.getElementById("editor-area");
    if (!area) return null;
    const bar = document.createElement("div");
    bar.id = "channel-tab-bar";
    bar.className = "channel-tab-bar";
    bar.hidden = true;
    const tabs = document.createElement("div");
    tabs.className = "ui-tabs channel-tabs-strip";
    tabs.dataset.strip = "";
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Compiled sheet channels");
    const badge = document.createElement("span");
    badge.className = "channel-tab-meta";
    bar.append(tabs, badge);
    const layerBar = area.querySelector(".layer-bar");
    if (layerBar) area.insertBefore(bar, layerBar);
    else area.append(bar);
    G.WaffleTabOverflow?.watch?.(tabs);
    return barEl = bar;
  }
  function hide() {
    if (barEl) barEl.hidden = true;
  }
  function sync(host) {
    if (!host) return;
    syncCrossRefMenu();
    const doc = host.doc?.(), project = host.project?.();
    if (!doc || doc.kind !== "schematic" || !project) { hide(); return; }
    const st = stateFor(host, project);
    if (!st.scopeBound) {
      st.scopeBound = true;
      const cleanup = () => { st.tabSig = null; st.tabInstSig = null; st.viewCache = null; st.crossRefCache = null; hide(); };
      if (host.onProjectScope) host.onProjectScope(s => s.add(cleanup));
      else host.on?.("replace", cleanup);
    }
    const insts = instancesForDoc(project, doc);
    const curId = st.activeByDoc.get(doc.id) || null;
    if (curId && !insts.some(i => i.id === curId)) st.activeByDoc.delete(doc.id);
    if (insts.length < 2) { st.tabSig = null; st.tabInstSig = null; hide(); return; }

    const bar = ensureBar();
    if (!bar) return;
    const tabs = bar.firstElementChild, meta = bar.lastElementChild;
    const activeId = st.activeByDoc.get(doc.id) || null;
    const labelOf = inst => (inst.suffix || "").replace(/^_/, "") || inst.label || ("Instance " + (inst.ordinal || 1));
    const instSig = doc.id + "|" + doc.name + "|" + insts.map(i => i.id + ":" + labelOf(i)).join(",");
    const fullSig = instSig + "#" + (activeId || "");
    if (!bar.hidden && st.tabSig === fullSig) return;

    if (st.tabInstSig === instSig && tabs.children.length === insts.length + 1) {
      for (const btn of tabs.children) {
        const selected = (btn.dataset.instanceId || null) === activeId;
        btn.setAttribute("aria-selected", String(selected));
        btn.tabIndex = selected ? 0 : -1;
      }
    } else {
      tabs.replaceChildren();
      const addTab = (id, label, title) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ui-tab";
        btn.setAttribute("role", "tab");
        if (id) btn.dataset.instanceId = id;
        const selected = (id || null) === activeId;
        btn.setAttribute("aria-selected", String(selected));
        btn.tabIndex = selected ? 0 : -1;
        btn.textContent = label;
        btn.title = title;
        btn.onclick = () => {
          setActiveInstance(host, doc.id, id);
        };
        tabs.append(btn);
      };
      addTab(null, "Editor", "Logical source sheet (" + doc.name + ")");
      for (const inst of insts) {
        const label = labelOf(inst);
        addTab(inst.id, label, "Compiled channel " + label + " of " + doc.name);
      }
      st.tabInstSig = instSig;
    }
    const activeInst = activeId ? insts.find(i => i.id === activeId) : null;
    meta.textContent = activeInst
      ? "Compiled · " + labelOf(activeInst)
      : insts.length + " compiled channels";
    st.tabSig = fullSig;
    bar.hidden = false;
  }

  function act(action, host) {
    if (!host) return;
    if (action === "sch-cross-refs") { toggleCrossRefs(host); return; }
    if (action === "sch-update-cross-refs") {
      const touched = [];
      let res;
      host.edit(() => { res = updateCrossReferences(host.project(), host.defs(), {touched}); }, "Update sheet cross-references", () => touched);
      host.info(res?.updated ? "Updated " + res.updated + " cross-reference" + (res.updated === 1 ? "" : "s") + " across " + res.sheets + " sheet" + (res.sheets === 1 ? "" : "s") + "." : "No cross-references to update.");
      return;
    }
    if (action === "sch-clear-cross-refs") {
      const touched = [];
      let n = 0;
      host.edit(() => { n = clearCrossReferences(host.project(), {touched}); }, "Clear generated cross-references", () => touched);
      host.info(n ? "Cleared " + n + " generated cross-reference" + (n === 1 ? "" : "s") + "." : "No generated cross-references to clear.");
    }
  }

  return {
    crossRefsEnabled, toggleCrossRefs, instancesForDoc, activeInstance, setActiveInstance,
    compiledView, liveCrossRefs, updateCrossReferences, clearCrossReferences, canvasOptions, sync, hide, act
  };
})();
if (globalThis.document) {
  const register = () => {
    const N = globalThis.WaffleNavCommon;
    N?.menuItem?.("view", "sch-cross-refs", "Port & Off-Sheet Cross References", {scope: "schematic", checkable: true});
    N?.setChecked?.("sch-cross-refs", globalThis.WaffleChannelTabs.crossRefsEnabled());
    N?.menuItem?.("tools", "sch-update-cross-refs", "Cross References » Update Sheet Cross References", {scope: "schematic"});
    N?.menuItem?.("tools", "sch-clear-cross-refs", "Cross References » Clear Generated Cross References", {scope: "schematic"});
  };
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", register, {once: true});
  else register();
}
