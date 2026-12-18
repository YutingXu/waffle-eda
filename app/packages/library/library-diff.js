"use strict";
// Library update review: what a newer library copy of a component changes, drawn rather than
// listed. Replaces the text list (WaffleLibrary.diffDefs) in "Update from library".
//
// DOM-free core (MCP and tests):
//   compare(a, b)                 -> {fields, params, pins, pads, symbolArt, footprintArt, courtyard, model3d, changed}
//   impact(project, def, next)    -> {designators, lostNets: [{ref, pin, net, doc}], routedPads: [{ref, pad, net}], gates}
//   svg(a, b, "symbol"|"footprint") -> SVG text: the old drawing under the new one. Pins and pads
//                                    that were added are green, removed red, moved or resized amber.
//   applyUpdate(project, def, lib, src, refs?) -> report; refs: only these designators move to the
//                                    library copy (a new definition); the rest keep the project copy
// Dialog:
//   review(ctx, entries, o)       entries: [{def, lib, src}]; Update all / Update selected designators /
//                                 Keep project copy. One undo step, labelled "rev 3 → rev 5".
globalThis.WaffleLibraryDiff = (() => {
  const A = () => globalThis.Waffle, L = () => globalThis.WaffleLibrary;
  const obj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const r3 = v => Math.round(v * 1000) / 1000;
  const MPN = /^(mpn|manufacturer part( number)?|part number|manufacturer|mfr\.?|lcsc ?#?|supplier part( number)?)$/i;
  const stable = v => globalThis.WaffleLibraryStore ? WaffleLibraryStore.canonical(v) : JSON.stringify(v);
  const natural = (a, b) => String(a).localeCompare(String(b), "en", {numeric: true});
  const isCourtyard = s => /courtyard|mechanical ?15|mech15/i.test(String(s.layer || "") + " " + String(s.style || ""));

  // ------------------------------------------------------------------ comparison
  function pinMap(sym) { const m = new Map(); for (const p of sym?.pins || []) m.set(String(p.number) + "|" + (p.part || 0) + "|" + (p.alt == null ? "" : p.alt ? "a" : "n"), p); return m; }
  function padMap(fp) { const m = new Map(); for (const p of fp?.pads || []) { const k = String(p.number ?? ""); if (!k || p.thermalVia) continue; if (!m.has(k)) m.set(k, p); } return m; }
  function compare(a, b) {
    const out = {fields: [], params: [], pins: {added: [], removed: [], changed: [], moved: []}, pads: {added: [], removed: [], moved: [], resized: []},
      symbolArt: false, footprintArt: false, courtyard: false, model3d: null, symbol: null, footprint: null, changed: 0};
    for (const k of ["name", "prefix", "value", "category", "description", "state"]) if ((a?.[k] ?? "") !== (b?.[k] ?? "")) out.fields.push({key: k, before: a?.[k] ?? "", after: b?.[k] ?? ""});
    out.fields.push(...L().sourceChanges(a, b));
    const previousPackage = a?.footprint?.name || a?.footprintName, nextPackage = b?.footprint?.name || b?.footprintName;
    if ((previousPackage || "") !== (nextPackage || "")) out.fields.push({key: "Package", before: previousPackage || "", after: nextPackage || ""});
    if (stable(a?.pinMap || null) !== stable(b?.pinMap || null)) {
      const fmt = m => m ? Object.keys(m).length + " mapped" : "1:1";
      out.fields.push({key: "Pin map", before: fmt(a?.pinMap), after: fmt(b?.pinMap)});
    }
    const pa = obj(a?.parameters) ? a.parameters : {}, pb = obj(b?.parameters) ? b.parameters : {};
    for (const k of [...new Set([...Object.keys(pa), ...Object.keys(pb)])].sort(natural)) if (String(pa[k] ?? "") !== String(pb[k] ?? "")) out.params.push({key: k, before: pa[k] ?? "", after: pb[k] ?? "", sourcing: MPN.test(k.trim())});
    if (!!a?.symbol !== !!b?.symbol) {
      out.symbol = b?.symbol ? "added" : "removed";
      out.pins[out.symbol] = [...pinMap(b?.symbol || a?.symbol).values()];
    }
    if (a?.symbol && b?.symbol) {
      const ma = pinMap(a.symbol), mb = pinMap(b.symbol);
      for (const [k, p] of mb) {
        const q = ma.get(k);
        if (!q) { out.pins.added.push(p); continue; }
        // Each change of the pin as {key, before, after}; the visibility change has no key of its own.
        const what = [], type = v => L()?.ELECTRICAL[v ?? 4] || v;
        if ((q.name || "") !== (p.name || "")) what.push({key: "name", before: q.name || "", after: p.name || ""});
        if ((q.electrical ?? 4) !== (p.electrical ?? 4)) what.push({key: "type", before: type(q.electrical), after: type(p.electrical)});
        if (!!q.hidden !== !!p.hidden) what.push({key: "", before: q.hidden ? "hidden" : "shown", after: p.hidden ? "hidden" : "shown"});
        if (what.length) out.pins.changed.push({pin: p, before: q, what});
        if (Math.hypot(q.x - p.x, q.y - p.y) > 1e-6) out.pins.moved.push({pin: p, before: q});
      }
      for (const [k, q] of ma) if (!mb.has(k)) out.pins.removed.push(q);
      const art = s => stable((s.shapes || []).filter(x => !x.pinArt && x.style !== "pin"));
      out.symbolArt = art(a.symbol) !== art(b.symbol) || (A().unitCount(a) || 1) !== (A().unitCount(b) || 1);
    }
    out.pads = L().compareLands(a?.footprint, b?.footprint);
    if (!!a?.footprint !== !!b?.footprint) out.footprint = b?.footprint ? "added" : "removed";
    if (a?.footprint && b?.footprint) {
      const graphics = f => stable((f.shapes || []).filter(s => !isCourtyard(s)));
      out.footprintArt = graphics(a.footprint) !== graphics(b.footprint);
      out.courtyard = stable((a.footprint.shapes || []).filter(isCourtyard)) !== stable((b.footprint.shapes || []).filter(isCourtyard));
    }
    out.model3d = L().modelChange(a, b);
    out.changed = out.fields.length + out.params.length + out.pins.added.length + out.pins.removed.length + out.pins.changed.length + out.pins.moved.length +
      out.pads.added.length + out.pads.removed.length + out.pads.moved.length + out.pads.resized.length + (out.symbolArt ? 1 : 0) + (out.footprintArt ? 1 : 0) +
      (out.courtyard ? 1 : 0) + (out.model3d ? 1 : 0) + (out.symbol ? 1 : 0) + (out.footprint ? 1 : 0);
    return out;
  }

  // ------------------------------------------------------------------ impact on the design
  function impact(project, def, next, comparison) {
    const users = [], designators = new Set(), lostNets = [], routedPads = [], gates = [], joinedNets = [];
    const incoming = {...next, id: def.id}, mirror = project.library.find(x => x.mirrorOf === def.id);
    const pinsChanged = (A().unitCount(def) || 1) !== (A().unitCount(next) || 1) || !!def.symbol?.alternate !== !!next.symbol?.alternate ||
      stable(def.pinMap || null) !== stable(next.pinMap || null) || stable(def.symbol?.pins || []) !== stable(next.symbol?.pins || []);
    const keepPads = padMap(next.footprint);
    const lands = comparison?.pads || L().compareLands(def.footprint, next.footprint);
    const affectedPads = new Set([...lands.moved.map(m => m.before), ...lands.removed].map(p => String(p.number)));
    const parts = Math.max(1, A().unitCount(next) || 1);
    for (const d of project.documents || []) {
      const mine = (d.items || []).filter(i => i.kind === "part" && (i.def === def.id || d.kind === "pcb" && mirror && i.def === mirror.id));
      if (!mine.length) continue;
      for (const i of mine) { users.push({doc: d, item: i}); if (i.ref) designators.add(i.ref); }
      if (d.kind === "schematic" && def.symbol) {
        for (const i of mine) { const u = A().unitOf(i) || 1; if (u > parts) gates.push(i.ref + String.fromCharCode(64 + u)); }
        if (pinsChanged) {
          // Only items this operation can mutate need a copy. Preview uses the same electrical
          // update and connectivity as apply, including unit-specific pins and interior contacts.
          const sheet = {...d, items: d.items.map(i => i.kind === "wire" ? {...i} : i.kind === "part" ? {...i, pinNets: {...i.pinNets}} : i)};
          const model = {library: project.library.map(x => x.id === def.id ? incoming : x), documents: [sheet]};
          const result = L().updateParts(model, incoming, {oldDef: def, schematicPreview: true});
          lostNets.push(...result.lostNets); joinedNets.push(...result.joinedNets);
        }
      } else if (d.kind === "pcb") for (const i of mine) for (const [k, net] of Object.entries(i.pinNets || {})) {
        if (!net) continue;
        if (!keepPads.has(k)) lostNets.push({ref: i.ref, pin: k, net, doc: d.name});
        else if (affectedPads.has(k)) routedPads.push({ref: i.ref, pad: k, net});
      }
    }
    const sort = (x, y) => natural(x.ref, y.ref) || natural(x.pin ?? x.pad, y.pin ?? y.pad);
    return {designators: [...designators].sort(natural), parts: users.length, lostNets: lostNets.sort(sort), joinedNets, routedPads: routedPads.sort(sort), gates};
  }

  // ------------------------------------------------------------------ drawings
  const esc = s => String(s).replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[c]));
  const f = v => String(r3(v));
  function shapeSVG(s, cls) {
    if (s.kind === "circle") return '<circle class="' + cls + '" cx="' + f(s.x) + '" cy="' + f(s.y) + '" r="' + f(s.r) + '"/>';
    if (s.kind === "path" && s.points?.length > 1) return '<path class="' + cls + '" d="M' + s.points.map(p => f(p[0]) + " " + f(p[1])).join("L") + (s.closed ? "Z" : "") + '"/>';
    return "";
  }
  function padSVG(p, cls, label) {
    const w = p.w || .2, h = p.h || .2, rot = p.angle ? ' transform="rotate(' + f(-p.angle) + " " + f(p.x) + " " + f(p.y) + ')"' : "";
    const round = p.shape === "round" || p.shape === "circle" ? Math.min(w, h) / 2 : p.shape === "roundrect" || p.shape === "oval" || p.shape === "obround" ? Math.min(w, h) / 4 : 0;
    let s = '<rect class="' + cls + '" x="' + f(p.x - w / 2) + '" y="' + f(p.y - h / 2) + '" width="' + f(w) + '" height="' + f(h) + '" rx="' + f(round) + '"' + rot + "/>";
    if (label) s += '<text class="ld-num" x="' + f(p.x) + '" y="' + f(p.y) + '" font-size="' + f(Math.max(.35, Math.min(w, h) * .6)) + '">' + esc(p.number) + "</text>";
    return s;
  }
  const DIRS = {left: [1, 0], right: [-1, 0], up: [0, 1], down: [0, -1]};
  function pinEnd(p) {
    const [dx, dy] = DIRS[p.orientation] || [0, 0], length = p.length || 2.54;
    return [p.x + dx * length, p.y + dy * length];
  }
  function pinSVG(p, cls, label) {
    const [x2, y2] = pinEnd(p);
    let s = '<line class="' + cls + '" x1="' + f(p.x) + '" y1="' + f(p.y) + '" x2="' + f(x2) + '" y2="' + f(y2) + '"/><circle class="' + cls + ' ld-tip" cx="' + f(p.x) + '" cy="' + f(p.y) + '" r=".45"/>';
    if (label) s += '<text class="ld-num" x="' + f((p.x + x2) / 2) + '" y="' + f((p.y + y2) / 2 - .55) + '" font-size="1.1">' + esc(p.number) + "</text>";
    return s;
  }
  function svg(a, b, side, o = {}) {
    const c = o.compare || compare(a, b), body = [], pts = [];
    const extent = g => { for (const s of g?.shapes || []) for (const p of s.points || (s.kind === "circle" ? [[s.x - s.r, s.y - s.r], [s.x + s.r, s.y + s.r]] : s.x != null ? [[s.x, s.y]] : [])) pts.push(p); };
    if (side === "symbol") {
      const sa = a?.symbol, sb = b?.symbol;
      extent(sa); extent(sb);
      for (const p of [...sa?.pins || [], ...sb?.pins || []]) pts.push([p.x, p.y], pinEnd(p));
      for (const s of sa?.shapes || []) if (s.style !== "pin" && !s.pinArt) body.push(shapeSVG(s, "ld-old"));
      for (const s of sb?.shapes || []) if (s.style !== "pin" && !s.pinArt) body.push(shapeSVG(s, "ld-new"));
      const added = new Set(c.pins.added), moved = new Map(c.pins.moved.map(m => [m.pin, m.before])), changed = new Set(c.pins.changed.map(m => m.pin));
      for (const q of c.pins.removed) body.push(pinSVG(q, "ld-del", true));
      for (const [, q] of moved) body.push(pinSVG(q, "ld-was", false));
      for (const p of sb?.pins || []) body.push(pinSVG(p, added.has(p) ? "ld-add" : moved.has(p) || changed.has(p) ? "ld-mod" : "ld-same", added.has(p) || moved.has(p) || changed.has(p)));
    } else {
      const fa = a?.footprint, fb = b?.footprint;
      extent(fa); extent(fb);
      for (const p of [...fa?.pads || [], ...fb?.pads || []]) pts.push([p.x - (p.w || 0) / 2, p.y - (p.h || 0) / 2], [p.x + (p.w || 0) / 2, p.y + (p.h || 0) / 2]);
      for (const s of fa?.shapes || []) if (isCourtyard(s) && c.courtyard) body.push(shapeSVG(s, "ld-old ld-yard"));
      for (const s of fb?.shapes || []) if (isCourtyard(s)) body.push(shapeSVG(s, "ld-new ld-yard"));
      const added = new Set(c.pads.added), moved = new Set(c.pads.moved.map(m => m.pad)), resized = new Set(c.pads.resized.map(m => m.pad));
      for (const q of c.pads.removed) body.push(padSVG(q, "ld-del", true));
      for (const q of new Set([...c.pads.moved, ...c.pads.resized].map(m => m.before))) body.push(padSVG(q, "ld-was", false));
      for (const p of fb?.pads || []) { const k = added.has(p) ? "ld-add" : moved.has(p) || resized.has(p) ? "ld-mod" : "ld-same"; if (p.thermalVia && k === "ld-same") continue; body.push(padSVG(p, k, k !== "ld-same" || (fb.pads.length <= 64))); }
    }
    if (!pts.length) pts.push([-1, -1], [1, 1]);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of pts) { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); }
    const margin = 1.5, minSize = side === "symbol" ? 15 : 5;
    const w = Math.max(minSize, maxX - minX + 2 * margin), h = Math.max(minSize, maxY - minY + 2 * margin);
    const x0 = (minX + maxX - w) / 2, y0 = (minY + maxY - h) / 2;
    return '<svg xmlns="http://www.w3.org/2000/svg" class="ld-svg" viewBox="' + [x0, y0, w, h].map(f).join(" ") + '" role="img" aria-label="' + esc(side === "symbol" ? "Symbol: old and new" : "Footprint: old and new pads") + '">' + body.join("") + "</svg>";
  }

  // ------------------------------------------------------------------ apply
  // Update every placed part (refs null) or only the given designators. A partial update adds the
  // library copy as a new definition for those designators and keeps the project copy for the rest.
  // touched (optional): a list that receives what the call changed, as the undo journal's hints.
  function applyUpdate(project, def, lib, src, refs = null, touched = null) {
    L().checkUpdate(project, def, src, refs);
    const Lib = L(), users = Lib.usage(project, def.id);
    const all = !refs || users.every(u => !u.variant && refs.includes(u.item.ref));
    if (all) return {...Lib.updateFromLibrary(project, def, lib, src, {touched}), def: def.id};
    const pick = new Set(refs), selected = users.filter(u => !u.variant && pick.has(u.item.ref));
    const bottom = selected.find(u => u.mirrored), pci = globalThis.WafflePCBEdit;
    if (bottom && !pci?.counterpart) throw Error("The bottom-side footprint could not be prepared.");
    const next = JSON.parse(JSON.stringify(src));
    next.id = A().id(); delete next.rev;
    next.libraryRef = Lib.libraryRefFor(lib, src);
    Lib.replaceDef(project, next, {touched});
    const mirrors = [], mirrored = bottom && pci.counterpart(project, next, null, {inner: pci.innerCount(bottom.doc, new Map(project.library.map(x => [x.id, x]))), library: mirrors});
    if (mirrors.length) touched?.push({library: mirrors});
    for (const u of selected) { u.item.def = u.mirrored ? mirrored.id : next.id; touched?.push({doc: u.doc, items: [u.item]}); }
    return {...Lib.updateParts(project, next, {oldDef: def, touched}), def: next.id, split: true};
  }
  const revs = (def, src) => "rev " + (def.libraryRef?.rev || 1) + " → rev " + (src.rev || 1);

  // Shared by project updates and group revision reviews. The controls that approve the
  // change belong to the caller, so reviewing a library never mutates an open project.
  // Returns the sections of a review body: the two drawings in their wells, the key to the colours drawn, and the
  // property changes as a table of before → after values.
  const KEYS = [["ld-add", "Added"], ["ld-del", "Removed"], ["ld-mod", "Moved or changed"], ["ld-was", "Old position"]];
  function visualChanges(before, after, c = compare(before, after)) {
    const Lib = L(), K = globalThis.WaffleUIKit, el = K.el, out = document.createDocumentFragment();
    const pics = el("div", "ld-pics"), drawn = new Set();
    const pic = (title, side, note) => {
      const well = el("div", "ui-cad-well ld-draw"), markup = svg(before, after, side, {compare: c});
      if (side === "symbol") well.dataset.face = "paper";
      // The drawing inks in the well's own ink: the sheet's on the paper face, the canvas's on the CAD face.
      well.style.setProperty("--ink", side === "symbol" ? "var(--sheet-ink)" : "var(--canvas-ink)");
      well.innerHTML = markup;
      for (const [cls] of KEYS) if (markup.includes('class="' + cls)) drawn.add(cls);
      // A column each, so the second section takes no gap above it as if it followed the first.
      const column = el("div");
      column.append(K.section(title, {actions: [K.statusLine(note)]}, well));
      pics.append(column);
    };
    if (before.symbol || after.symbol) pic("Symbol", "symbol", c.symbol ? "Symbol " + c.symbol : [c.pins.added.length && "+" + c.pins.added.length + " pins", c.pins.removed.length && "−" + c.pins.removed.length + " pins",
      c.pins.moved.length && c.pins.moved.length + " moved", c.pins.changed.length && c.pins.changed.length + " changed", c.symbolArt && "graphics changed"].filter(Boolean).join(" · ") || "No pin changes");
    if (before.footprint || after.footprint) pic("Footprint", "footprint", c.footprint ? "Footprint " + c.footprint : [c.pads.added.length && "+" + c.pads.added.length + " pads", c.pads.removed.length && "−" + c.pads.removed.length + " pads",
      c.pads.moved.length && c.pads.moved.length + " moved", c.pads.resized.length && c.pads.resized.length + " resized", c.courtyard && "courtyard changed", c.model3d && "3D model " + c.model3d].filter(Boolean).join(" · ") || "No pad changes");
    if (pics.childElementCount) out.append(pics);
    // The key names only the colours the drawings use.
    if (drawn.size) {
      const legend = el("p", "ld-legend");
      for (const [cls, text] of KEYS.filter(([cls]) => drawn.has(cls))) {
        const label = el("span", "ld-key-label"), key = el("span", "ld-key " + cls);
        key.setAttribute("aria-hidden", "true"); label.append(key, text); legend.append(label);
      }
      out.append(legend);
    }
    // [caption, before, after, sourcing]; a pad's move has no before value, only how far it went.
    const rows = [], sentence = s => s.charAt(0).toUpperCase() + s.slice(1);
    for (const x of c.pins.changed) for (const w of x.what) rows.push(["Pin " + x.pin.number + (x.pin.part ? " (gate " + Lib.gateLetter(x.pin.part) + ")" : "") + (w.key ? " " + w.key : ""), w.before, w.after]);
    for (const x of c.pads.moved) rows.push(["Pad " + x.pad.number, null, "moved " + x.by + " mm"]);
    // A resized pad: its size as one pair, then each other land field that changed, as compareLands reads them.
    for (const x of c.pads.resized) {
      const pad = "Pad " + (x.pad.number || "(unnumbered)") + " ";
      if (x.fields.includes("w") || x.fields.includes("h")) rows.push([pad + "size", x.before.w + "×" + x.before.h, x.pad.w + "×" + x.pad.h]);
      for (const k of x.fields.filter(k => k !== "w" && k !== "h")) rows.push([pad + k.replace(/[A-Z]/g, s => " " + s.toLowerCase()), landValue(x.before, k), landValue(x.pad, k)]);
    }
    for (const x of c.fields) rows.push([sentence(x.key), x.before, x.after]);
    for (const x of c.params) rows.push([x.key, x.before, x.after, x.sourcing]);
    if (rows.length) {
      const t = el("table", "ui-table"), head = el("tr"), list = el("tbody");
      head.append(el("th", null, "Property"), el("th", null, "Change"));
      for (const th of head.children) th.scope = "col";
      for (const [k, was, now, sourcing] of rows.slice(0, 200)) {
        const tr = el("tr"), key = el("td", null, k), value = el("td");
        // MPN and supplier fields: the change that reaches the BOM is marked.
        if (sourcing) key.append(" ", K.badge("Sourcing", "warning"));
        value.append(was == null ? now : change(K, String(was), String(now)));
        tr.append(key, value); list.append(tr);
      }
      const thead = el("thead"); thead.append(head); t.append(thead, list);
      out.append(K.section("Properties", {}, t));
    }
    return out;
  }
  // A land field's value as the land comparison reads it: plated unless said otherwise, no drill or angle as 0.
  function landValue(p, k) {
    const v = k === "plated" ? p.plated !== false : k === "drill" || k === "angle" ? p[k] || 0 : p[k] ?? null;
    return v == null ? "default" : typeof v === "object" ? stable(v) : String(v);
  }
  // A before → after pair; a value with no before shows the after value alone with its tint (and a value removed, the
  // before alone, struck).
  function change(K, before, after) {
    if (before && after) return K.diff(before, after);
    const d = K.el("span", "ui-diff");
    d.append(after ? K.el("ins", "ui-diff-after", after) : K.el("del", "ui-diff-before", before));
    return d;
  }

  // ------------------------------------------------------------------ dialog
  function review(ctx, entries, o = {}) {
    const Lib = L(), K = globalThis.WaffleUIKit, project = () => ctx.currentProject ? ctx.currentProject() : ctx.project;
    entries = entries.filter(e => e?.def && e.src);
    if (!entries.length) { ctx.info?.("Every component is up to date."); return null; }
    const owner = project(), revision = ctx.revision?.();
    const many = entries.length > 1, first = entries[0];
    const upTo = (list, n) => list.slice(0, n).join(", ") + (list.length > n ? "…" : "");
    const body = [], picks = new Map(), keep = new Set();
    let placed = null;
    for (const e of entries) {
      const c = compare(e.def, e.src), imp = impact(project(), e.def, e.src, c);
      const where = imp.designators.length ? "Placed as " + upTo(imp.designators, 24) : "Not placed in this project.";
      const notices = [
        imp.lostNets.length && ["danger", "Would lose a net: " + upTo(imp.lostNets.map(x => x.ref + "." + x.pin + " (" + x.net + ")"), 16)],
        imp.joinedNets.length && ["warning", "This update joins " + imp.joinedNets.map(x => x.nets.join(" and ") + " on " + x.doc).join(", ")],
        imp.routedPads.length && ["warning", "Connected pads with moved or removed lands: " + upTo(imp.routedPads.map(x => x.ref + "." + x.pad), 16)],
        imp.gates.length && ["warning", "Gates that no longer exist: " + imp.gates.join(", ")]
      ].filter(Boolean).map(([tone, text]) => K.notice({tone, text}));
      const parts = [visualChanges(e.def, e.src, c)];
      // Update selected designators: everything ticked by default.
      if (imp.designators.length > 1) {
        const boxes = new Map(), refs = K.el("div", "ld-refs");
        for (const r of imp.designators) { const box = K.checkbox(r, {checked: true}); boxes.set(r, box.querySelector("input")); refs.append(box); }
        picks.set(e, boxes);
        parts.push(K.section("Designators to update", {}, refs, ...notices));
      } else parts.push(...notices);
      if (!many) { placed = where; body.push(...parts); continue; }
      const lost = imp.lostNets.length;
      const summary = revs(e.def, e.src) + " · " + c.changed + " change" + (c.changed === 1 ? "" : "s") + (lost ? " · " + lost + (lost === 1 ? " pin loses a net" : " pins lose a net") : "");
      parts.push(K.checkbox("Keep the project copy", {onChange: on => { if (on) keep.add(e); else keep.delete(e); }}));
      body.push(K.section(e.def.name, {collapsible: true, open: entries.length <= 3, note: where, actions: [K.statusLine(summary)]}, ...parts));
    }
    // A refused update says why in the footer status and keeps the review open.
    const fail = (d, err) => { d.update({status: K.statusLine(err.message, {tone: "danger"})}); return false; };
    const apply = selectedOnly => d => {
      const chosen = entries.filter(e => !keep.has(e));
      let done = 0, lost = 0, joined = 0;
      const label = many ? "Update " + chosen.length + " components from library" : "Update " + first.def.name + " (" + revs(first.def, first.src) + ")";
      try {
        if (project() !== owner || revision !== ctx.revision?.() || o.current && !o.current()) throw Error("The project or library changed. Reopen the update review.");
        const refsOf = e => selectedOnly && picks.has(e) ? [...picks.get(e)].filter(([, cb]) => cb.checked).map(([r]) => r) : null;
        for (const e of chosen) {
          if (owner.library.find(x => x.id === e.def.id) !== e.def) throw Error("The component changed. Reopen the update review.");
          const refs = refsOf(e);
          if (!refs || refs.length) Lib.checkUpdate(owner, e.def, e.src, refs);
        }
        const touched = [];
        ctx.edit(() => {
          for (const e of chosen) {
            const live = project().library.find(x => x.id === e.def.id);
            if (!live) continue;
            const refs = refsOf(e);
            if (refs && !refs.length) continue;
            const r = applyUpdate(project(), live, e.lib, e.src, refs, touched);
            done++; lost += r.disconnected?.length || 0; joined += r.joinedNets?.length || 0;
          }
        }, label, () => touched.length ? touched : [{fields: []}]);
      } catch (err) { return fail(d, err); }
      ctx.info?.(done ? label + (lost ? " · ⚠ " + lost + " pin(s) now unconnected" : "") + (joined ? " · ⚠ " + joined + " net merge(s)" : "") : "Nothing was updated.");
      o.done?.();
    };
    return WaffleShell.dialog({
      title: many ? "Review " + entries.length + " library updates" : "Update " + first.def.name,
      meta: many ? undefined : first.lib.name + " · " + revs(first.def, first.src) + (first.src.verified?.by ? " · verified by " + first.src.verified.by : ""),
      size: "large", body, status: placed,
      actions: [
        ...picks.size ? [{label: "Update selected designators", run: apply(true)}] : [],
        {label: "Keep project copy", role: "dismiss"},
        {label: many ? "Update all" : "Update all designators", role: "primary", run: apply(false)}
      ]
    });
  }

  return Object.freeze({compare, impact, svg, visualChanges, applyUpdate, review});
})();
