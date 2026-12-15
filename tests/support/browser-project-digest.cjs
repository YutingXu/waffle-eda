"use strict";
// What a user can see of an open project, as plain data, so two windows can be compared:
//   model   the project's name and document list, every loaded document's items, and every library
//           definition those items reference (present or missing);
//   scene   the active schematic as the canvas paints it: each item drawn with the editor's own
//           artwork (WaffleCanvas.schematicArtwork, the function the canvas and thumbnails use) into
//           a recording 2D context, kept as the drawing calls and the text it writes, not pixels;
//           a PCB's scene is its model (the board paints through GPU batches);
//   chrome  the window title, project tree header and rows, document tabs and their dirty marks.
// digest(page) reads a window; differences(a, b) lists the parts that differ, worst first.

// Keys that hold run-time caches or session state rather than design data.
const VOLATILE = /^_|^(?:revision|version|epoch|cache|loaded|ready)$/;

async function digest(page, {documents} = {}) {
  return page.evaluate(async ({documents, volatile}) => {
    const V = new RegExp(volatile), h = WaffleNavHost, p = h.project(), f = h.folderProject?.();
    const stable = value => JSON.stringify(value, (key, x) => {
      if (typeof x === "function") return undefined;
      if (x && typeof x === "object" && !Array.isArray(x) && !ArrayBuffer.isView(x))
        return Object.fromEntries(Object.keys(x).filter(k => !V.test(k)).sort().map(k => [k, x[k]]));
      return x;
    });
    if (documents) for (const id of documents) if (f && p.documents.some(d => d.id === id)) await f.ensureDocument(id);
    const loaded = d => !f || f.ownerReady(d.id) && Array.isArray(d.items);
    const library = new Map(p.library.map(def => [def.id, def]));
    const docs = {}, defs = {};
    for (const d of p.documents) {
      if (!loaded(d) || documents && !documents.includes(d.id)) continue;
      docs[d.id] = Object.fromEntries([...d.items].map(i => [i.id, stable(i)]).sort());
      for (const i of d.items) if (i.def != null) defs[i.def] = library.has(i.def) ? stable(library.get(i.def)) : "missing";
    }
    // A folder project lists every member, loaded or not; the project holds the loaded ones.
    const listed = f ? f.documents() : p.documents;
    const model = {project: {name: p.name, documents: listed.map(d => d.kind + " " + d.id + " " + d.name)}, docs, defs};
    // The scene of the active schematic, drawn item by item with the canvas's artwork.
    const active = h.doc(), scene = {document: active?.id, items: {}};
    const art = globalThis.WaffleCanvas?.schematicArtwork;
    if (active?.kind === "schematic" && art && Array.isArray(active.items)) {
      const defMap = typeof h.defs === "function" ? h.defs() : library;
      const target = new OffscreenCanvas(64, 64).getContext("2d");
      let calls = [];
      const recorder = new Proxy(target, {
        get(t, key) {
          const v = t[key];
          if (typeof v !== "function") return v;
          return (...args) => { calls.push(key === "fillText" || key === "strokeText" ? key + " " + args[0] : key); return v.apply(t, args); };
        },
        set(t, key, value) { t[key] = value; return true; }
      });
      art.prepare();
      for (const i of active.items) {
        calls = [];
        try { art.draw(recorder, i, active, defMap, 10, {}, false); }
        catch (e) { calls.push("throws " + e.message); }
        const counts = {};
        for (const c of calls) counts[c] = (counts[c] || 0) + 1;
        scene.items[i.id] = Object.entries(counts).sort().map(([c, n]) => n + "x " + c).join(", ");
      }
    }
    const text = el => el?.textContent.replace(/\s+/g, " ").trim() ?? null;
    const chrome = {
      title: document.title,
      header: text(document.getElementById("project-name")),
      addLabel: document.querySelector(".project-entry[data-active=true] [data-project-menu=add]")?.getAttribute("aria-label") ?? null,
      tree: [...document.querySelectorAll("#documents [role=treeitem]")].map(r => text(r) + (r.matches(".dirty,[data-dirty=true]") || r.querySelector(".dirty") ? " (dirty)" : "")),
      tabs: [...document.querySelectorAll("#document-tabs [role=tab]")].map(t => text(t) + (t.matches(".dirty,[data-dirty=true]") || t.querySelector(".dirty") ? " (dirty)" : ""))
    };
    return {model, scene, chrome, active: active?.id, loaded: Object.keys(docs)};
  }, {documents, volatile: VOLATILE.source});
}

// The parts of two digests that differ, worst first: a definition missing or different (parts not
// drawn or drawn wrong), document items, the project, the painted scene, then the chrome.
function differences(live, cold) {
  const out = [];
  const keys = (a, b) => [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].sort();
  const short = v => v === undefined ? "(absent)" : String(v).length > 160 ? String(v).slice(0, 157) + "..." : String(v);
  for (const id of keys(live.model.defs, cold.model.defs))
    if (live.model.defs[id] !== cold.model.defs[id]) out.push({part: "model.defs." + id, live: short(live.model.defs[id]), cold: short(cold.model.defs[id])});
  for (const doc of keys(live.model.docs, cold.model.docs)) {
    const a = live.model.docs[doc], b = cold.model.docs[doc];
    if (!a || !b) { out.push({part: "model.docs." + doc, live: a ? "loaded" : "(absent)", cold: b ? "loaded" : "(absent)"}); continue; }
    for (const id of keys(a, b)) if (a[id] !== b[id]) out.push({part: "model.docs." + doc + "." + id, live: short(a[id]), cold: short(b[id])});
  }
  if (JSON.stringify(live.model.project) !== JSON.stringify(cold.model.project))
    out.push({part: "model.project", live: short(JSON.stringify(live.model.project)), cold: short(JSON.stringify(cold.model.project))});
  if (live.scene.document === cold.scene.document)
    for (const id of keys(live.scene.items, cold.scene.items))
      if (live.scene.items[id] !== cold.scene.items[id]) out.push({part: "scene." + live.scene.document + "." + id, live: short(live.scene.items[id]), cold: short(cold.scene.items[id])});
  for (const key of keys(live.chrome, cold.chrome))
    if (JSON.stringify(live.chrome[key]) !== JSON.stringify(cold.chrome[key])) out.push({part: "chrome." + key, live: short(JSON.stringify(live.chrome[key])), cold: short(JSON.stringify(cold.chrome[key]))});
  return out;
}

module.exports = {digest, differences};
