"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
// The board's polygon pours as the Pours panel lists and edits them: rows with state, area and islands,
// inline edits, pour order, shelving and repour. The panel is pour-manager-ui.js (WafflePourManagerUI).
//
// DOM-free API (panel, tests, MCP headless.js):
//   WafflePourManager.rows(doc, defs)               -> [{id, name, net, layer, priority, ..., area, islands, dead, state, reason, warning, refill}]
//   WafflePourManager.setField(doc, id, key, value) -> mutates one polygon (validated); call inside edit()
//   WafflePourManager.reorder(doc, ids)             -> pour order follows ids (priority 1 first)
//   WafflePourManager.move(doc, ids, step)          -> moves those pours up (-1) or down (+1) in pour order
//   WafflePourManager.shelve(doc, ids, on)          -> shelves (its copper goes with the edit, WaffleCopper) or restores; returns the changed ids
//   WafflePourManager.affected(doc, ids)            -> ids plus the poured pours after them on their layers
//   WafflePourManager.repour(doc, defs, ids|null, o)-> WafflePolygonPour.apply result
globalThis.WafflePourManager = (() => {
  const G = globalThis;
  const PP = () => G.WafflePolygonPour || fail("The polygon pour engine is not loaded.");
  const fail = m => { throw Waffle.units.refusal(m, {quiet: true}); }; // a refusal: the caller shows the reason
  const STYLES = ["relief", "direct", "none", "auto"], FILLS = ["solid", "hatched", "outline"];
  // Editable fields: key -> [polygon field, kind]. "minWidth" is Altium's Min Prim Length;
  // "neckWidth" Remove Necks When Copper Width Less Than (blank or 0: off).
  const FIELDS = {name: ["name", "shared"], net: ["net", "shared"], layer: ["layer", "shared"], connectStyle: ["connectStyle", "style"],
    clearance: ["clearance", "length?"], minWidth: ["minPrimLength", "length"], fill: ["fillMode", "fill"], removeIslands: ["removeDeadCopper", "bool"],
    islandArea: ["islandAreaThreshold", "area"], neckWidth: ["neckWidth", "length?"], arcApproximation: ["arcApproximation", "length+"],
    enabled: ["shelved", "notbool"], locked: ["locked", "shared"]};

  // ------------------------------------------------------------------ model
  function ringArea(r) { let s = 0; const n = r.length >> 1; for (let i = 0, j = n - 1; i < n; j = i++) s += r[2 * j] * r[2 * i + 1] - r[2 * i] * r[2 * j + 1]; return Math.abs(s) / 2; }
  // Copper area of poured regions in mm²: each outline minus its holes.
  function area(regions) {
    let a = 0;
    for (const reg of regions) { const rs = PP().rings(reg); rs.forEach((r, k) => { a += k ? -ringArea(r) : ringArea(r); }); }
    return a;
  }
  function order(doc) {
    const P = PP();
    return (doc.items || []).map((item, index) => ({item, index})).filter(e => e.item.kind === "polygon")
      .sort((a, b) => (!!a.item.cutout - !!b.item.cutout) || P.settings(a.item).pourIndex - P.settings(b.item).pourIndex || a.index - b.index).map(e => e.item);
  }
  function rows(doc, defs, o = {}) {
    const P = PP(), list = order(doc), pours = WaffleCopper.regions(doc);
    const failed = P.failures(doc), refills = P.refills(doc);
    let report = o.report;
    if(!report)try { report = P.inspectCopper(doc, defs, o); } catch { /* copper could not be verified */ }
    const by = new Map();
    for (const r of pours) if (r.polygon != null) { if (!by.has(r.polygon)) by.set(r.polygon, []); by.get(r.polygon).push(r); }
    const pending = new Set(P.live.running?.doc===doc ? P.live.running.ids : []);
    let rank = 0;
    return list.map(p => {
      const s = P.settings(p), regions = by.get(p.id) || [];
      const state = p.cutout ? "cutout" : p.shelved ? "shelved" : pending.has(p.id) ? "pending" :
        failed[p.id] ? "failed" : report ? P.ownerState(report,p.id) : "unknown";
      // A dead island: copper of a pour with a net that touches no object of that net (it stays when Remove Dead Copper is off).
      const dead = s.net ? regions.filter(r => !(r.links || []).length).length : 0;
      return {id: p.id, name: s.name || "", net: s.net, layer: s.layer, priority: p.cutout ? null : ++rank, pourIndex: s.pourIndex,
        connectStyle: s.connectStyle, clearance: s.clearance, minWidth: s.minPrimLength, fill: s.fillMode, removeIslands: s.removeDeadCopper,
        islandArea: s.islandAreaThreshold, neckWidth: s.neckWidth || 0, arcApproximation: s.arcApproximation, locked: p.locked === true,
        enabled: !p.shelved, cutout: !!p.cutout, regions: regions.length, islands: regions.length, dead, area: regions.length ? area(regions) : 0, state,
        reason: failed[p.id]?.reason || null, warning: p.cutout || p.shelved ? "" : P.regionsWarning(doc, defs, {project: o.project}, [p]), refill: refills[p.id] || null};
    });
  }
  const find = (doc, id) => (doc.items || []).find(i => i.id === id && i.kind === "polygon") || fail("No polygon pour has the ID " + id + ".");
  // One field of one pour. Values: lengths in mm (clearance and neck width null = from the rules / off), area in mm².
  // touched (optional, here and below): a list that receives the pours the call changed.
  function setField(doc, id, key, value, touched, defs = new Map()) {
    const f = FIELDS[key] || fail("Unknown pour field " + key + ".");
    const p = find(doc, id), [prop, kind] = f, next = {...p};
    const numberOf = v => { const n = typeof v === "number" ? v : parseFloat(v); if (!Number.isFinite(n) || n < 0 || n > 1000) fail("Enter a value from 0 to 1000."); return n; };
    if (kind === "shared") {
      const E = G.WafflePCBEdit, text = String(value ?? ""), r = E.applyField(doc, null, [id], prop, key === "locked" ? !!value : key === "name" ? text.slice(0, 200) : text, defs);
      if (!r.changed) fail(E.resultText(r));
      touched?.push(p);
      return p;
    }
    if (kind === "style") { if (!STYLES.includes(value)) fail("Connect style must be one of " + STYLES.join(", ") + "."); next[prop] = value; }
    else if (kind === "fill") { if (!FILLS.includes(value)) fail("Fill must be solid, hatched or outline."); next[prop] = value; }
    else if (kind === "bool") next[prop] = !!value;
    else if (kind === "notbool") next[prop] = !value;
    else if (kind === "length?") next[prop] = value == null || value === "" || (prop === "neckWidth" && +value === 0) ? null : numberOf(value);
    else if (kind === "length+") { const n = numberOf(value); if (!(n > 0)) fail("Enter a value above 0."); next[prop] = n; }
    else next[prop] = numberOf(value);
    if (prop === "neckWidth" && next[prop] != null && next[prop] > 5) fail(["Min neck width needs a width up to ", 5, "."]);
    if (next[prop] === null) delete next[prop];
    PP().validate(next);
    if (next[prop] === undefined) delete p[prop]; else p[prop] = next[prop];
    touched?.push(p);
    return p;
  }
  // Pour order (priority 1 pours first and wins) follows `ids`; pours not listed keep their
  // relative order after them. Cutouts have no order. Throws when a locked pour would lose or gain copper.
  function reorder(doc, ids, touched) {
    const list = WafflePCBPours.pourOrder(doc), pos = new Map(ids.map((id, i) => [id, i]));
    const sorted = [...list.filter(p => pos.has(p.id)).sort((a, b) => pos.get(a.id) - pos.get(b.id)), ...list.filter(p => !pos.has(p.id))];
    PP().checkOrder(list, sorted);
    let changed = false;
    sorted.forEach((p, i) => { if (p.pourIndex !== i) { p.pourIndex = i; changed = true; } if ("priority" in p) delete p.priority; });
    touched?.push(...sorted);
    return changed;
  }
  // Move the pours `ids` one place up (step -1, poured earlier) or down (+1) in pour order.
  function move(doc, ids, step, touched) {
    const idSet = new Set(ids), now = order(doc).filter(p => !p.cutout).map(p => p.id), sel = now.filter(id => idSet.has(id));
    if (!sel.length) return false;
    const pos = new Map(now.map((id, i) => [id, i])), idx = sel.map(id => pos.get(id));
    if (step < 0 ? idx[0] === 0 : idx.at(-1) === now.length - 1) return false;
    for (const i of step < 0 ? idx : idx.slice().reverse()) [now[i], now[i + step]] = [now[i + step], now[i]];
    return reorder(doc, now, touched);
  }
  // Shelve (on) or restore the pours `ids` (all pours when null); returns the ids that changed.
  function shelve(doc, ids, on, touched) {
    const idSet = ids ? new Set(ids) : null, changed = [];
    for (const p of order(doc)) {
      if (p.cutout || (idSet && !idSet.has(p.id)) || !!p.shelved === !!on) continue;
      setField(doc, p.id, "enabled", !on, touched); changed.push(p.id);
    }
    return changed;
  }
  // The pours to repour with `ids`: each one and every poured pour after it in pour order on its
  // layer (a cutout affects every pour on its layer). Mirrors WafflePCBDraw.affectedPours.
  function affected(doc, ids) {
    const P = PP(), list = P.polygons(doc), poured = new Set(WaffleCopper.regions(doc).map(r => r.polygon).filter(v => v != null)), out = new Set();
    const byId = new Map(), pos = new Map();
    for (const i of doc.items || []) if (i.kind === "polygon") byId.set(i.id, i);
    for (let k = 0; k < list.length; k++) pos.set(list[k], k);
    for (const id of ids) {
      const poly = byId.get(id);
      if (!poly) continue;
      const same = p => poly.layer === "Multi" || p.layer === poly.layer;
      if (poly.cutout) { for (const p of list) if (same(p) && poured.has(p.id)) out.add(p.id); continue; }
      const k = pos.get(poly);
      if (k === undefined) continue;
      for (let j = k; j < list.length; j++) { const p = list[j]; if (p === poly || same(p) && poured.has(p.id)) out.add(p.id); }
    }
    return list.filter(p => out.has(p.id)).map(p => p.id);
  }
  function repour(doc, defs, ids, o = {}) {
    const P = PP();
    if (!P.polygons(doc).length) fail("This board has no poured polygons (shelved and cutout polygons do not pour).");
    return P.apply(doc, defs, ids ? {...o, only: affected(doc, ids)} : o);
  }
  // Outline bounds of a pour [x0, y0, x1, y1].
  function bounds(p) {
    const pts = PP().outline(p);
    let b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of pts) b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)];
    return b;
  }
  // A small SVG (string) of a pour: outline dashed, poured copper filled.
  function thumbnail(doc, id, w = 64, h = 44) {
    const p = find(doc, id), b = bounds(p), pad = Math.max(b[2] - b[0], b[3] - b[1]) * 0.06 + 0.01;
    const vb = [b[0] - pad, b[1] - pad, b[2] - b[0] + 2 * pad, b[3] - b[1] + 2 * pad].map(v => +v.toFixed(4));
    const regions = WaffleCopper.regions(doc).filter(r => r.polygon === id);
    const outline = PP().outline(p).map((q, i) => (i ? "L" : "M") + (+q[0]).toFixed(4) + " " + (+q[1]).toFixed(4)).join("") + "Z";
    const sw = (vb[2] + vb[3]) / 120;
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + vb.join(" ") + '" width="' + w + '" height="' + h + '" preserveAspectRatio="xMidYMid meet" aria-hidden="true">' +
      (regions.length ? '<path class="pm-copper" fill-rule="evenodd" d="' + PP().svgPath(regions) + '"/>' : "") +
      '<path class="pm-outline" fill="none" stroke-width="' + sw.toFixed(4) + '" stroke-dasharray="' + (sw * 3).toFixed(4) + '" d="' + outline + '"/></svg>';
  }

  return Object.freeze({PP, fail, STYLES, FILLS, order, find, rows, setField, reorder, move, shelve, affected, repour, area, bounds, thumbnail, FIELDS});
})();
