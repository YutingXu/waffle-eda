"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Back-drill and via-stub report (Tools › Via Stub Report…), after Allegro's
// backdrill analysis. A via's plated barrel that runs past the last copper
// layer it connects to is a stub: an open-ended transmission line that
// resonates at high data rates. For each via this module finds the copper
// layers it really connects to (tracks, pads, polygons and fills of its net
// touching its land), measures the stubs above the first and below the last
// used layer from the layer stack (WaffleViaStack.physical, top surface = 0),
// takes a back-drill (via.backdrill, viastack.js) into account and flags vias
// whose remaining stub exceeds the limit. The Max Via Stub Length rule
// (rules.js type viaStub) reports the same numbers in the DRC.
//
// WaffleViaStubs.report(board, defs, {max}) ->
//   {rows:[{id, net, at, span:[from,to], used:[layers], stubTop, stubBottom, stub,
//           backdrill:null|{side, stopLayer, stubMax}, residual, status, recommend}],
//    total, thickness, max, counts:{vias, stubs, over, backdrilled, unused, severed}}
// status: "ok" | "over" (stub > max, back-drill recommended) | "backdrilled" |
//   "severed" (the back-drill cuts a layer the via uses) | "unused".
globalThis.WaffleViaStubs = (() => {
  const EPS = 1e-6, DEFAULT_MAX = .25;
  const round = v => Math.round(v * 1e4) / 1e4 + 0;
  const finite = v => typeof v === "number" && Number.isFinite(v);
  const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const COPPER = /^(Top|Bottom|Inner (?:[1-9]\d?|1[01]\d|12[0-6]))$/;
  const index = k => { if (k === "Top") return 0; if (k === "Bottom") return 127; const m = /^Inner (\d+)$/.exec(k || ""); return m ? Number(m[1]) : null; };
  const A = () => globalThis.Waffle;

  const inside = globalThis.WaffleGeometry.inRing;
  // Copper of each net by layer: [{layer, net, test(p, r)}], built once per report.
  function copperIndex(doc, defs) {
    const {nearSegment} = A();
    const byNet = new Map(), add = (net, layer, test) => {
      if (!net || !COPPER.test(layer || "")) return;
      if (!byNet.has(net)) byNet.set(net, []);
      byNet.get(net).push({layer, test});
    };
    const path = (net, layer, pts, width, fill, closed) => {
      if (!Array.isArray(pts) || pts.length < 2) return;
      const w = Math.max(0, +width || 0) / 2;
      add(net, layer, (p, r) => {
        if (fill && closed !== false && pts.length > 2 && inside(p, pts)) return true;
        for (let n = 1; n < pts.length; n++) if (nearSegment(p, pts[n - 1], pts[n]) <= r + w + EPS) return true;
        return closed && pts.length > 2 && nearSegment(p, pts.at(-1), pts[0]) <= r + w + EPS;
      });
    };
    // The via land touches the pad's real land on that layer (shape, size, rotation and mirror).
    const pad = (net, layers, p, parent) => {
      const L = globalThis.WaffleResolvedLand, {at, angle, mirror} = L.place(p, parent);
      for (const l of layers) {
        const g = L.geometry(p, l, keys);
        if (g) add(net, l, (q, r) => L.distance(g, q, at, angle, mirror) <= r + EPS);
      }
    };
    const keys = layerKeys(doc, defs);
    for (const i of doc.items || []) {
      if (i.kind === "track" || i.kind === "graphic" && i.net) path(i.net, i.layer, i.points, i.width, i.fill, i.closed ?? !!i.fill);
      else if (i.kind === "polygon" && i.net && !i.cutout && !i.shelved && Array.isArray(i.points)) path(i.net, i.layer, i.points, 0, true, true);
      else if (i.kind === "pad" && i.net) pad(i.net, i.drill > 0 || i.layer === "Multi" ? keys : [i.layer || "Top"], i);
      else if (i.kind === "part") {
        const fp = defs?.get?.(i.def)?.footprint;
        for (const p of fp?.pads || []) {
          const net = own(i.pinNets, p.number) ? i.pinNets[p.number] : p.net || "";
          if (!net) continue;
          const side = WafflePCBAppearance.padLayer(i, p);
          pad(net, p.drill > 0 || p.layer === "Multi" ? keys : [side], p, i);
        }
        for (const s of fp?.shapes || []) if (s.net && s.kind === "path") path(s.net, s.layer, s.points.map(q => A().world(q, i)), s.width, s.fill, s.closed);
      }
    }
    return byNet;
  }
  function layerKeys(doc, defs) {
    try { const k = globalThis.WaffleStackup?.copperLayers?.(doc, defs); if (Array.isArray(k) && k.length >= 2) return k; } catch { /* fall back */ }
    const set = new Set(["Top", "Bottom"]);
    for (const i of doc.items || []) for (const k of [i.layer, i.fromLayer, i.toLayer]) if (COPPER.test(k || "")) set.add(k);
    return [...set].sort((a, b) => index(a) - index(b));
  }
  // Physical layer positions: WaffleViaStack.physical when loaded, else a
  // stack spread evenly over the board thickness.
  function physical(doc, defs) {
    const VS = globalThis.WaffleViaStack;
    if (VS?.physical) { try { const P = VS.physical(doc, defs); if (P?.copper?.size) return P; } catch { /* fall back */ } }
    const keys = layerKeys(doc, defs), total = finite(doc.thickness) && doc.thickness > 0 ? doc.thickness : 1.6, t = .035;
    const copper = new Map(keys.map((k, n) => [k, {key: k, z: keys.length > 1 ? n * (total - t) / (keys.length - 1) : 0, t}]));
    return {copper, total, keys, estimated: true};
  }
  const spanOf = v => {
    const VS = globalThis.WaffleViaStack;
    if (VS?.spanOf) return VS.spanOf(v);
    const a = v.fromLayer, b = v.toLayer;
    if (!COPPER.test(a || "") || !COPPER.test(b || "") || a === b) return ["Top", "Bottom"];
    return index(a) < index(b) ? [a, b] : [b, a];
  };
  function ruleSubject(via, span) {
    const at = [via.x, via.y];
    const subject = globalThis.WaffleRules?.kit.copperSubject(via, null, "via", at);
    return {...(subject || via), layer: "Multi", span: span.map(index), at};
  }

  function measureVia(v, P, keys, nets, maxFor, defaultMax) {
    const span = spanOf(v), [a, b] = span, inSpan = keys.filter(k => index(k) >= index(a) && index(k) <= index(b));
    const at = [v.x, v.y], r = Math.max(0, +v.diameter || 0) / 2;
    const used = inSpan.filter(k => (nets.get(v.net) || []).some(c => c.layer === k && c.test(at, r)));
    const top = P.copper.get(a), bottom = P.copper.get(b);
    const z0 = top ? top.z : 0, z1 = bottom ? bottom.z + bottom.t : P.total;
    const row = {id: v.id, net: v.net || "", at, span, used, drill: v.drill || 0, depth: round(z1 - z0), stubTop: 0, stubBottom: 0, stub: 0,
      backdrill: null, backdrills: [], residual: 0, status: "ok", recommend: null, max: maxFor?.(v, span) ?? null};
    if (!used.length) { row.status = "unused"; row.stub = row.residual = row.depth; return row; }
    const u0 = P.copper.get(used[0]), u1 = P.copper.get(used.at(-1));
    row.stubTop = round(Math.max(0, (u0 ? u0.z : z0) - z0));
    row.stubBottom = round(Math.max(0, z1 - (u1 ? u1.z + u1.t : z1)));
    row.stub = Math.max(row.stubTop, row.stubBottom);
    let top2 = row.stubTop, bottom2 = row.stubBottom;
    const VS = globalThis.WaffleViaStack;
    const bds = VS?.backdrillsOf ? VS.backdrillsOf(v) : (() => {
      const bd = v.backdrill;
      if (!bd || typeof bd !== "object") return [];
      if (Array.isArray(bd)) return bd.filter(e => e && COPPER.test(e.toLayer || "")).map(e => ({side: (e.side ?? e.from) === "bottom" ? "bottom" : "top", toLayer: e.toLayer, stubMax: e.stubMax}));
      const list = [];
      if (bd.top && COPPER.test(bd.top.toLayer || "")) list.push({side: "top", toLayer: bd.top.toLayer, stubMax: bd.top.stubMax});
      if (bd.bottom && COPPER.test(bd.bottom.toLayer || "")) list.push({side: "bottom", toLayer: bd.bottom.toLayer, stubMax: bd.bottom.stubMax});
      if (!list.length && COPPER.test(bd.toLayer || "")) list.push({side: bd.from === "bottom" ? "bottom" : "top", toLayer: bd.toLayer, stubMax: bd.stubMax});
      return list;
    })();
    for (const bd of bds) {
      if (!COPPER.test(bd.toLayer || "")) continue;
      const stop = P.copper.get(bd.toLayer), stubMax = finite(bd.stubMax) ? bd.stubMax : .2;
      row.backdrills.push({side: bd.side, stopLayer: bd.toLayer, stubMax});
      if (stop) {
        const severs = bd.side === "bottom" ? used.some(k => index(k) > index(bd.toLayer)) : used.some(k => index(k) < index(bd.toLayer));
        if (severs) row.status = "severed";
        if (bd.side === "bottom") { const end = Math.min(z1, stop.z + stop.t + stubMax); bottom2 = round(Math.max(0, end - (u1 ? u1.z + u1.t : z1))); }
        else { const end = Math.max(z0, stop.z - stubMax); top2 = round(Math.max(0, (u0 ? u0.z : z0) - end)); }
      }
    }
    row.backdrill = row.backdrills[0] || null;
    row.residualTop = top2; row.residualBottom = bottom2;
    row.residual = Math.max(top2, bottom2);
    const max = row.max ?? defaultMax ?? DEFAULT_MAX;
    if (row.status !== "severed") {
      if (row.residual > max + EPS) {
        row.status = "over";
        const needTop = top2 > max + EPS && a === keys[0] && index(used[0]) > index(a);
        const needBot = bottom2 > max + EPS && b === keys.at(-1) && index(used.at(-1)) < index(b);
        if (needTop && needBot) {
          row.recommend = {from: "both", top: {toLayer: used[0]}, bottom: {toLayer: used.at(-1)}};
        } else if (needBot) {
          row.recommend = {from: "bottom", toLayer: used.at(-1)};
        } else if (needTop) {
          row.recommend = {from: "top", toLayer: used[0]};
        }
      } else if (row.backdrills.length) row.status = "backdrilled";
    }
    return row;
  }
  function measureBoard(doc, defs, maxFor, defaultMax, visit) {
    if (doc?.kind !== "pcb") throw Error("Choose a PCB layout for the via stub report.");
    const P = physical(doc, defs), keys = P.keys?.length ? P.keys.filter(k => COPPER.test(k)) : layerKeys(doc, defs);
    const nets = copperIndex(doc, defs);
    for (const v of doc.items || []) if (v.kind === "via" && v.net) visit(v, measureVia(v, P, keys, nets, maxFor, defaultMax));
    return {P, keys};
  }

  function report(doc, defs = new Map(), options = {}) {
    const rows = [];
    let rules;
    function maximum(via, span) {
      if (finite(options.max)) return options.max;
      try {
        rules ??= globalThis.WaffleRules?.compiled(doc, {defs, project: options.project});
        return rules?.first("viaStub", ruleSubject(via, span))?.max ?? null;
      } catch { return null; }
    }
    const {P, keys} = measureBoard(doc, defs, maximum, options.defaultMax, (_, row) => rows.push(row));
    const counts = {vias: rows.length, stubs: rows.filter(r => r.stub > EPS).length, over: rows.filter(r => r.status === "over").length,
      backdrilled: rows.filter(r => r.backdrill).length, unused: rows.filter(r => r.status === "unused").length, severed: rows.filter(r => r.status === "severed").length};
    return {rows, total: round(P.total), thickness: round(P.total), estimated: !!P.estimated, layers: keys, max: options.max ?? null, counts};
  }
  // DRC hook (rules.js): flag(rule, violation) for vias over the Max Via Stub Length rule.
  function drc(doc, defs, {first, flag, notes} = {}) {
    const rows = [];
    let stack;
    try { stack = measureBoard(doc, defs, null, Infinity, (via, row) => rows.push([via, row])).P; }
    catch (e) { notes?.push("Via stub check skipped: " + e.message); return; }
    if (stack.estimated) notes?.push("Via stub lengths assume an evenly spread " + round(stack.total) + " mm stack: define the layer stack for exact values.");
    for (const [via, row] of rows) {
      const r = first("viaStub", ruleSubject(via, row.span));
      if (!r || row.status === "unused") continue;
      if (row.status === "severed") {
        const stops = row.backdrills.map(b => b.side + "→" + b.stopLayer).join(", ");
        flag(r, {id: row.id, title: "Via " + row.net + " (" + row.span.join("–") + ")", what: "Back-drill", detail: "Back-drill to " + stops + " cuts a layer the via connects to (" + row.used.join(", ") + ")", at: row.at});
        continue;
      }
      if (row.residual > r.max + EPS) flag(r, {id: row.id, title: "Via " + row.net + " (" + row.span.join("–") + ", used " + row.used.join(", ") + ")" + (row.backdrills.length ? " back-drilled from " + row.backdrills.map(b => b.side).join(" & ") : ""),
        what: "Via stub", actual: row.residual, required: r.max, limit: "max", at: row.at});
    }
  }
  // Set (or clear, with null) the back-drill of a via to a single or dual recommendation.
  function setBackdrill(via, recommend, stubMax = .2) {
    if (!recommend) { delete via.backdrill; return via; }
    const VS = globalThis.WaffleViaStack;
    const applyOne = (side, spec) => {
      if (VS?.setBackdrillSide) {
        VS.setBackdrillSide(via, side, spec);
        return;
      }
      const cur = via.backdrill && typeof via.backdrill === "object" ? via.backdrill : null;
      const otherSide = side === "bottom" ? "top" : "bottom";
      let other = null;
      if (cur && !Array.isArray(cur)) {
        if (cur[otherSide]?.toLayer) other = {toLayer: cur[otherSide].toLayer, ...(cur[otherSide].stubMax != null ? {stubMax: cur[otherSide].stubMax} : {}), ...(cur[otherSide].diameter != null ? {diameter: cur[otherSide].diameter} : {})};
        else if (cur.toLayer && (cur.from === "bottom" ? "bottom" : "top") === otherSide) other = {toLayer: cur.toLayer, ...(cur.stubMax != null ? {stubMax: cur.stubMax} : {}), ...(cur.diameter != null ? {diameter: cur.diameter} : {})};
      }
      via.backdrill = other
        ? {[side]: spec, [otherSide]: other}
        : {from: side, ...spec};
    };
    if (recommend.from === "both" || (recommend.top && recommend.bottom)) {
      applyOne("top", {toLayer: recommend.top.toLayer, stubMax: recommend.top.stubMax ?? stubMax});
      applyOne("bottom", {toLayer: recommend.bottom.toLayer, stubMax: recommend.bottom.stubMax ?? stubMax});
      return via;
    }
    const side = recommend.from === "bottom" ? "bottom" : "top";
    applyOne(side, {toLayer: recommend.toLayer, stubMax: recommend.stubMax ?? stubMax});
    return via;
  }

  // ---------------------------------------------------------------- dialog
  function el(tag, text, cls, attrs) { return WaffleNavCommon.elWithAttributes(tag, text, cls, attrs); }
  function button(text, act, cls, title) { const b = el("button", text, cls); b.classList.add("ui-button"); b.type = "button"; b.onclick = act; if (title) b.title = title; return b; }
  const STATUS = {ok: "OK", over: "Back-drill", backdrilled: "Back-drilled", severed: "Cuts used layer", unused: "Unconnected"};
  function open(ctx) {
    const doc = ctx.doc;
    if (doc?.kind !== "pcb") { ctx.info?.("Open a board layout for the via stub report."); return null; }
    document.querySelectorAll("dialog.vstub-dialog").forEach(x => x.close());
    const U = globalThis.Waffle?.units, unit = U ? U.normal(ctx.project?.units) : "mm";
    const fmt = mm => U ? U.value(mm, unit, unit === "mil" ? 1 : 3) + " " + unit : round(mm) + " mm"; // "0 mm", as elsewhere in the UI
    let max = DEFAULT_MAX, onlyIssues = false, rep = null;
    const d = el("dialog", null, "ui-dialog work-dialog vstub-dialog", {"aria-label": "Via stub report"});
    const head = el("div", null, "vstub-head"), summary = el("p", null, "vstub-summary", {role: "status", "aria-live": "polite"});
    head.append(el("h2", "Via Stub Report", "ui-dialog-title"), summary);
    const tools = el("div", null, "work-toolbar vstub-tools");
    const limit = el("input", null, "vstub-limit ui-field", {type: "number", min: "0", step: "0.05", "aria-label": "Default stub limit in mm"});
    limit.dataset.numericUnit = "mm"; limit.value = String(max);
    limit.onchange = () => { const v = Number(limit.value); if (v >= 0) { max = v; paint(); } };
    const filter = el("label", null, "vstub-filter"), box = el("input", null, "ui-checkbox", {type: "checkbox"});
    box.onchange = () => { onlyIssues = box.checked; paint(); };
    filter.append(box, el("span", " Only vias that need attention"));
    const limitLabel = el("label", null, "vstub-filter");
    limitLabel.append(el("span", "Limit without a rule (mm) "), limit);
    tools.append(limitLabel, filter, button("Back-drill all flagged", () => {
      const flagged = rep.rows.filter(r => r.status === "over" && r.recommend);
      if (!flagged.length) { summary.textContent = "No via needs back-drilling."; return; }
      ctx.edit(() => { for (const r of flagged) { const v = ctx.doc.items.find(i => i.id === r.id); if (v) setBackdrill(v, r.recommend); } });
      paint(); summary.textContent += " · " + flagged.length + " back-drill" + (flagged.length === 1 ? "" : "s") + " added.";
    }, "", "Set back-drills from the exposed outer stub side(s) to the nearest used layer on every flagged via"));
    const wrap = el("div", null, "vstub-table-wrap ui-dialog-body"), table = el("table", null, "ui-table vstub-table"), tbody = el("tbody");
    const hr = el("tr");
    for (const h of ["Via", "Net", "Span", "Used layers", "Top stub", "Bottom stub", "Residual", "Back-drill", "Status", ""]) hr.append(el("th", h, null, {scope: "col"}));
    const thead = el("thead"); thead.append(hr); table.append(thead, tbody); wrap.append(table);
    const footer = el("div", null, "work-actions ui-dialog-actions");
    footer.append(button("Close", () => d.close()));
    d.append(head, tools, wrap, footer);
    d.addEventListener("close", () => d.remove(), {once: true});
    d.addEventListener("keydown", e => { if (e.key === "Escape") { e.preventDefault(); d.close(); } });
    function paint() {
      try { rep = report(ctx.doc, ctx.defs, {project: ctx.project, defaultMax: max}); } catch (e) { summary.textContent = e.message; return; }
      const c = rep.counts;
      summary.textContent = c.vias + " via" + (c.vias === 1 ? "" : "s") + " · " + c.stubs + " with stubs · " + c.over + " over the limit · " + c.backdrilled + " back-drilled" +
        (c.severed ? " · " + c.severed + " cut a used layer" : "") + " · board " + fmt(rep.total) + (rep.estimated ? " (estimated stack)" : "");
      tbody.replaceChildren();
      const rows = onlyIssues ? rep.rows.filter(r => r.status === "over" || r.status === "severed") : rep.rows;
      rows.forEach((r, n) => {
        const tr = el("tr", null, "vstub-" + r.status);
        const bd = el("input", null, "ui-checkbox", {type: "checkbox", "aria-label": "Back-drill via " + (n + 1) + " on " + r.net});
        bd.checked = !!r.backdrill; bd.disabled = !r.backdrill && !r.recommend;
        bd.onchange = () => {
          ctx.edit(() => { const v = ctx.doc.items.find(i => i.id === r.id); if (v) setBackdrill(v, bd.checked ? r.recommend || {from: "bottom", toLayer: r.used.at(-1)} : null); });
          paint();
        };
        const cell = el("td"); cell.append(bd);
        if (r.backdrills?.length) cell.append(el("span", " " + r.backdrills.map(b => b.side + " → " + b.stopLayer).join(", ")));
        else if (r.recommend) {
          const recTxt = r.recommend.from === "both" ? "top → " + r.recommend.top.toLayer + ", bottom → " + r.recommend.bottom.toLayer : r.recommend.from + " → " + r.recommend.toLayer;
          cell.append(el("span", " " + recTxt, "vstub-hint"));
        }
        const locate = button("Locate", () => { try { ctx.locate ? ctx.locate(r.id, r.at) : ctx.select?.(r.id); } catch (e) { summary.textContent = e.message; } });
        locate.setAttribute("aria-label", "Locate via " + (n + 1) + " on " + r.net);
        const act = el("td"); act.append(locate);
        tr.append(el("td", String(n + 1), "n"), el("td", r.net), el("td", r.span.join("–")), el("td", r.used.join(", ") || "—"),
          el("td", fmt(r.stubTop), "n"), el("td", fmt(r.stubBottom), "n"), el("td", fmt(r.residual), "n"), cell,
          el("td", STATUS[r.status] + (r.note ? " *" : ""), "vstub-status", r.note ? {title: r.note} : null), act);
        tbody.append(tr);
      });
      if (!rows.length) { const tr = el("tr"), td = el("td", null, null, {colspan: "10"}), box = el("div", onlyIssues ? "No via needs attention." : "The board has no vias on a net.", "ui-empty vstub-empty", {"data-centred": ""}); td.append(box); tr.append(td); tbody.append(tr); }
    }
    document.body.append(d); paint(); globalThis.WaffleShell?.adoptDialog?.(d); d.showModal();
    return d;
  }
  return Object.freeze({DEFAULT_MAX, report, drc, setBackdrill, open, physical});
})();
