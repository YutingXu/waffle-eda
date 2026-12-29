"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Back-drill and via-stub report (Tools › Signal integrity › Via stub report…), after Allegro's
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
      const L = globalThis.WaffleResolvedLand, {at, angle, mirror} = L.place(p, parent), here = WaffleLayers.holeLayers(p, parent, doc, regions);
      for (const l of layers) {
        if (here && !here.includes(l)) continue;
        const g = L.geometry(p, l, keys);
        if (g) add(net, l, (q, r) => L.distance(g, q, at, angle, mirror) <= r + EPS);
      }
    };
    const keys = layerKeys(doc, defs), regions = WaffleLayers.regionsOf(doc);
    const evaluated = WaffleCopper.evaluated(doc), P = globalThis.WafflePCBPours;
    const flatRingHit = (rings, box, p, r) => {
      if (box && (p[0] < box[0] - r - EPS || p[0] > box[2] + r + EPS || p[1] < box[1] - r - EPS || p[1] > box[3] + r + EPS)) return false;
      let odd = false;
      for (let k = 0; k < rings.length; k++) if (globalThis.WaffleGeometry.inFlatRing(p[0], p[1], rings[k])) odd = !odd;
      if (odd) return true;
      const lim = (r + EPS) * (r + EPS), px = p[0], py = p[1], d2 = globalThis.WaffleGeometry.pointSegmentDistanceSquared;
      for (let k = 0; k < rings.length; k++) {
        const q = rings[k], n = q.length >> 1;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          if (d2(px, py, q[2 * j], q[2 * j + 1], q[2 * i], q[2 * i + 1]) <= lim) return true;
        }
      }
      return false;
    };
    if (P?.contours) {
      for (const reg of WaffleCopper.regions(doc)) {
        if (!reg.net || !reg.layer) continue;
        let rings;
        try { rings = P.contours(reg); } catch { /* silent: probe */ continue; }
        if (rings?.length) add(reg.net, reg.layer, (p, r) => flatRingHit(rings, reg.bounds, p, r));
      }
    }
    for (const i of doc.items || []) {
      if (i.kind === "track" || i.kind === "graphic" && i.net) path(i.net, i.layer, i.points, i.width, i.fill, i.closed ?? !!i.fill);
      else if (i.kind === "polygon" && i.net && !i.cutout && !i.shelved && (!evaluated.has(i.id) || !P?.contours) && Array.isArray(i.points)) path(i.net, i.layer, i.points, 0, true, true);
      else if (i.kind === "pad" && i.net) pad(i.net, i.drill > 0 || i.layer === "Multi" ? keys : [i.layer || "Top"], i);
      else if (i.kind === "part") {
        const def = globalThis.WafflePCBAppearance?.readDefinition?.(defs, i.def, doc, i) ?? defs?.get?.(i.def);
        const fp = A()?.resolveFootprint ? A().resolveFootprint(def, i) : def?.footprint;
        for (const p of fp?.pads || []) {
          const net = own(i.pinNets, p.number) ? i.pinNets[p.number] : p.net || "";
          if (!net) continue;
          const side = WaffleLayers.padLayer(i, p);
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

  // P: the layer positions of the stack the via is drilled in; here: WaffleLayers.holeLayers of it.
  function measureVia(v, P, here, keys, nets, maxFor, defaultMax, most) {
    const ends = spanOf(v), span = here?.length ? [here[0], here.at(-1)] : ends, [a, b] = span, inSpan = here ?? keys.filter(k => index(k) >= index(a) && index(k) <= index(b));
    const at = [v.x, v.y], r = Math.max(0, +v.diameter || 0) / 2;
    const used = inSpan.filter(k => (nets.get(v.net) || []).some(c => c.layer === k && c.test(at, r)));
    const top = P.copper.get(a), bottom = P.copper.get(b);
    const z0 = top ? top.z : 0, z1 = bottom ? bottom.z + bottom.t : here ? z0 : P.total;
    const row = {id: v.id, net: v.net || "", at, span, used, drill: v.drill || 0, depth: round(z1 - z0), stubTop: 0, stubBottom: 0, stub: 0,
      backdrill: null, backdrills: [], residual: 0, status: "ok", recommend: null, max: maxFor?.(v, span) ?? null};
    if (!used.length) { row.status = "unused"; row.stub = row.residual = row.depth; return row; }
    const u0 = P.copper.get(used[0]), u1 = P.copper.get(used.at(-1));
    row.stubTop = round(Math.max(0, (u0 ? u0.z : z0) - z0));
    row.stubBottom = round(Math.max(0, z1 - (u1 ? u1.z + u1.t : z1)));
    row.stub = Math.max(row.stubTop, row.stubBottom);
    let top2 = row.stubTop, bottom2 = row.stubBottom;
    for (const bd of A().backdrillsOf(v)) {
      if (here && !here.some(k => bd.side === "bottom" ? index(k) > index(bd.toLayer) : index(k) < index(bd.toLayer))) continue; // nothing to drill away there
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
    const max = most(row.max ?? defaultMax ?? DEFAULT_MAX, EPS);
    if (row.status !== "severed") {
      if (row.residual > max + EPS) {
        row.status = "over";
        const needTop = top2 > max + EPS && ends[0] === keys[0] && index(used[0]) > index(a);
        const needBot = bottom2 > max + EPS && ends[1] === keys.at(-1) && index(used.at(-1)) < index(b);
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
    const nets = copperIndex(doc, defs), regions = WaffleLayers.regionsOf(doc), stacks = new Map(), most = globalThis.WaffleRules?.kit?.judgement(doc).most ?? (v => v);
    const at = rows => {if (!stacks.has(rows)) stacks.set(rows, globalThis.WaffleViaStack.physical({layers: rows})); return stacks.get(rows);};
    for (const v of doc.items || []) if (v.kind === "via" && v.net) {
      const rows = globalThis.WaffleViaStack ? WaffleLayers.stackHere(v, null, doc, regions) : null;
      visit(v, measureVia(v, rows ? at(rows) : P, WaffleLayers.holeLayers(v, null, doc, regions), keys, nets, maxFor, defaultMax, most));
    }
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
    return {rows, total: round(P.total), thickness: round(P.total), estimated: !!P.estimated, layers: keys, max: options.max ?? null, counts: counts(rows)};
  }
  // The report's counts line for any set of its rows (the whole board, or the nets a caller filters to).
  const counts = rows => ({vias: rows.length, stubs: rows.filter(r => r.stub > EPS).length, over: rows.filter(r => r.status === "over").length,
    backdrilled: rows.filter(r => r.backdrill).length, unused: rows.filter(r => r.status === "unused").length, severed: rows.filter(r => r.status === "severed").length});
  // DRC hook (rules.js): flag(rule, violation) for vias over the Max Via Stub Length rule.
  function drc(doc, defs, {first, most = v => v, flag, notes} = {}) {
    const rows = [];
    let stack;
    try { stack = measureBoard(doc, defs, null, Infinity, (via, row) => rows.push([via, row])).P; }
    catch (e) { notes?.push("Via stub check skipped: " + e.message); return; }
    if (stack.estimated) notes?.push(["Via stub lengths assume an evenly spread ", stack.total, " stack: define the layer stack for exact values."]);
    for (const [via, row] of rows) {
      const r = first("viaStub", ruleSubject(via, row.span));
      if (!r || row.status === "unused") continue;
      if (row.status === "severed") {
        const stops = row.backdrills.map(b => b.side + "→" + b.stopLayer).join(", ");
        flag(r, {id: row.id, title: "Via " + row.net + " (" + row.span.join("–") + ")", what: "Back-drill", detail: "Back-drill to " + stops + " cuts a layer the via connects to (" + row.used.join(", ") + ")", at: row.at});
        continue;
      }
      if (row.residual > most(r.max, EPS) + EPS) flag(r, {id: row.id, title: "Via " + row.net + " (" + row.span.join("–") + ", used " + row.used.join(", ") + ")" + (row.backdrills.length ? " back-drilled from " + row.backdrills.map(b => b.side).join(" & ") : ""),
        what: "Via stub", actual: row.residual, required: r.max, limit: "max", at: row.at});
    }
  }
  // Set (or clear, with null) the back-drill of a via to a single or dual recommendation.
  function setBackdrill(via, recommend, stubMax = .2) {
    if (!recommend) { delete via.backdrill; return via; }
    const set = (side, spec) => A().setBackdrillSide(via, side, {toLayer: spec.toLayer, stubMax: spec.stubMax ?? stubMax});
    if (recommend.from === "both" || (recommend.top && recommend.bottom)) {
      set("top", recommend.top);
      set("bottom", recommend.bottom);
    } else set(recommend.from === "bottom" ? "bottom" : "top", recommend);
    return via;
  }

  // ---------------------------------------------------------------- dialog
  const STATUS = {ok: ["OK", "success"], over: ["Back-drill", "warning"], backdrilled: ["Back-drilled", "success"], severed: ["Cuts used layer", "danger"], unused: ["Unconnected"]};
  let openDialog = null;
  async function open(ctx) {
    const doc = ctx.doc;
    if (doc?.kind !== "pcb") { ctx.info?.("Open a board layout for the via stub report."); return null; }
    const K = await WaffleLazy.need("WaffleUIKit"), el = K.el;
    if (ctx.isCurrent?.() === false) return;
    openDialog?.close();
    const U = globalThis.Waffle?.units, unit = U ? U.normal(ctx.project?.units) : "mm";
    const fmt = mm => (U ? U.value(mm, unit, unit === "mil" ? 1 : 3) : round(mm)) + "\u00a0" + unit; // "0 mm", as elsewhere in the UI
    let max = DEFAULT_MAX, onlyIssues = false, rep = null, d = null;
    const say = text => d.update({status: text});
    const limitBox = K.field({type: "number", value: Waffle.units.value(max, unit), unit, label: "Limit without a rule"}), limit = limitBox.querySelector("input");
    limit.min = "0"; limit.step = unit === "mil" ? "any" : "0.05"; limit.dataset.numericUnit = unit;
    limit.onchange = () => { const v = Waffle.units.toMm(Number(limit.value), unit); if (v >= 0) { max = v; paint(); } };
    const filter = K.checkbox("Only vias that need attention", {onChange: on => { onlyIssues = on; paint(); }});
    const backdrillAll = K.button("Back-drill all flagged", {variant: "quiet", title: "Set back-drills from the exposed outer stub side(s) to the nearest used layer on every flagged via", run: () => {
      const byId = new Map(ctx.doc.items.map(i => [i.id, i])), locks = globalThis.Waffle.locks;
      const over = rep.rows.filter(r => r.status === "over" && r.recommend), flagged = over.filter(r => !locks.is(byId.get(r.id))), kept = locks.kept(over.length - flagged.length);
      if (!flagged.length) { say("No via needs back-drilling." + kept); return; }
      if (ctx.edit(() => { for (const r of flagged) setBackdrill(byId.get(r.id), r.recommend); }, undefined, [{doc: ctx.doc, items: flagged.map(r => r.id)}]) === false) { say(globalThis.WaffleNavHost.lastInfo()); return; }
      say(paint() + " · " + flagged.length + " back-drill" + (flagged.length === 1 ? "" : "s") + " added" + kept + ".");
    }});
    const table = el("table", "ui-table vstub-table"), tbody = el("tbody"), hr = el("tr");
    for (const [h, number] of [["Via", 1], ["Net"], ["Span"], ["Used layers"], ["Top stub", 1], ["Bottom stub", 1], ["Residual", 1], ["Back-drill"], ["Status"], ["", 0]]) {
      const th = el("th", number ? "is-number" : null, h); th.scope = "col"; hr.append(th);
    }
    const thead = el("thead"); thead.append(hr); table.append(thead, tbody);
    // Draws the rows and returns the counts line, the dialog's status.
    function paint() {
      try { rep = report(ctx.doc, ctx.defs, {project: ctx.project, defaultMax: max}); } catch (e) { return e.message; }
      const c = rep.counts;
      tbody.replaceChildren();
      const rows = onlyIssues ? rep.rows.filter(r => r.status === "over" || r.status === "severed") : rep.rows;
      rows.forEach((r, n) => {
        const tr = el("tr");
        const bd = el("input", "ui-checkbox");
        bd.type = "checkbox"; bd.setAttribute("aria-label", "Back-drill via " + (n + 1) + " on " + r.net);
        bd.checked = !!r.backdrill; bd.disabled = !r.backdrill && !r.recommend;
        bd.onchange = () => {
          const accepted = ctx.edit(() => { const v = ctx.doc.items.find(i => i.id === r.id); if (v) setBackdrill(v, bd.checked ? r.recommend || {from: "bottom", toLayer: r.used.at(-1)} : null); }, undefined, [{doc: ctx.doc, items: [r.id]}]) !== false, counts = paint();
          say(accepted ? counts : globalThis.WaffleNavHost.lastInfo());
        };
        const cell = el("td"); cell.append(bd);
        if (r.backdrills?.length) cell.append(" " + r.backdrills.map(b => b.side + " → " + b.stopLayer).join(", "));
        else if (r.recommend) {
          const recTxt = r.recommend.from === "both" ? "top → " + r.recommend.top.toLayer + ", bottom → " + r.recommend.bottom.toLayer : r.recommend.from + " → " + r.recommend.toLayer;
          cell.append(el("span", "vstub-hint", " " + recTxt));
        }
        const locate = K.iconButton("locate", "Locate via " + (n + 1) + " on " + r.net, {size: "sm", run: () => { try { ctx.locate ? ctx.locate(r.id, r.at) : ctx.select?.(r.id); } catch (e) { say(e.message); } }});
        const actions = el("span", "ui-row-actions"); actions.dataset.reveal = ""; actions.append(locate);
        const status = el("td"), [word, tone] = STATUS[r.status]; status.append(K.badge(word, tone));
        const num = text => el("td", "is-number", text), act = el("td"); act.append(actions);
        tr.append(num(String(n + 1)), el("td", null, r.net), el("td", null, r.span.join("–")), el("td", null, r.used.join(", ") || "—"),
          num(fmt(r.stubTop)), num(fmt(r.stubBottom)), num(fmt(r.residual)), cell, status, act);
        tbody.append(tr);
      });
      if (!rows.length) {
        const tr = el("tr"), td = el("td");
        td.colSpan = 10; td.append(K.empty({text: onlyIssues ? "No via needs attention." : "The board has no vias on a net.", centred: true})); tr.append(td); tbody.append(tr);
      }
      return c.vias + " via" + (c.vias === 1 ? "" : "s") + " · " + c.stubs + " with stubs · " + c.over + " over the limit · " + c.backdrilled + " back-drilled" +
        (c.severed ? " · " + c.severed + " cut a used layer" : "") + " · board " + fmt(rep.total) + (rep.estimated ? " (estimated stack)" : "");
    }
    const status = paint();
    d = openDialog = WaffleShell.dialog({title: "Via stub report", size: "large", body: [table], status, className: "vstub-dialog", initialFocus: limit,
      toolbar: [K.toolbarField("Limit without a rule", limitBox), filter, "->", backdrillAll],
      actions: [{label: "Close", role: "dismiss", default: false}], onClose: () => { if (openDialog === d) openDialog = null; }});
    return d;
  }
  return Object.freeze({DEFAULT_MAX, report, counts, drc, setBackdrill, open, physical});
})();
