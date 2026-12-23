"use strict";
// Auto placement user interface: the Auto place (proposal)… and Plan power planes (proposal)… dialogs with their
// drawings. The engine is WaffleAutoplace (autoplace.js), which the MCP server and WaffleAPI load without this file, and
// WafflePlanePlanner; app/index.html registers this file to load after them.
globalThis.WaffleAutoplaceUI = (() => {
  const A = () => globalThis.Waffle;
  const {STRATEGIES, ORDER, propose, applyMoves, stale, preview, boxesFor, round, norm, bbox, _internal: {localBoxes, rotBox}} = globalThis.WaffleAutoplace;

  // ------------------------------------------------------------------ dialogs (browser)
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  const SVGNS = "http://www.w3.org/2000/svg";
  function svgEl(tag, attrs) { const n = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; }
  // Visual diff: the board, fixed parts, and each moved part's old (dashed) and new (filled) courtyard.
  function diffSvg(doc, defs, moves, extra = {}) {
    const boxes = boxesFor(doc, defs, moves), moved = new Set(moves.map(m => m.id));
    const pts = [...(doc.outline || [])];
    for (const b of boxes) pts.push([b.from[0], b.from[1]], [b.from[2], b.from[3]], [b.to[0], b.to[1]], [b.to[2], b.to[3]]);
    for (const r of extra.regions || []) pts.push(...r.points);
    const v = bbox(pts) || [0, 0, 10, 10], pad = Math.max(v[2] - v[0], v[3] - v[1]) * 0.03 + 1;
    const svg = svgEl("svg", {viewBox: [v[0] - pad, v[1] - pad, v[2] - v[0] + 2 * pad, v[3] - v[1] + 2 * pad].map(x => round(x, 3)).join(" "), class: "autoplace-diff", role: "img",
      "aria-label": extra.label || "Proposed placement: dashed outlines are current positions, filled outlines the proposed ones."});
    const sw = round(Math.max(v[2] - v[0], v[3] - v[1]) / 400, 4);
    if (doc.outline?.length) svg.append(svgEl("polygon", {points: doc.outline.map(p => p.join(",")).join(" "), fill: "var(--ap-board, rgba(46,125,50,.12))", stroke: "var(--ap-edge, #6a9a5b)", "stroke-width": sw * 2}));
    for (const r of extra.regions || []) svg.append(svgEl("polygon", {points: r.points.map(p => p.join(",")).join(" "), fill: r.fill, stroke: r.stroke, "stroke-width": sw * 1.5, "fill-opacity": 0.35}));
    for (const i of doc.items) {
      if (i.kind !== "part" || moved.has(i.id)) continue;
      const def = globalThis.WafflePCBAppearance.readDefinition(defs, i.def, doc, i); if (!def?.footprint) continue;
      const b = rotBox(localBoxes(def, "courtyard").court, norm(+i.angle || 0));
      svg.append(svgEl("rect", {x: b[0] + i.x, y: b[1] + i.y, width: b[2] - b[0], height: b[3] - b[1], fill: "rgba(128,128,128,.25)", stroke: "rgba(128,128,128,.7)", "stroke-width": sw}));
    }
    for (const b of boxes) {
      svg.append(svgEl("rect", {x: b.from[0], y: b.from[1], width: b.from[2] - b.from[0], height: b.from[3] - b.from[1], fill: "none", stroke: "rgba(150,150,150,.9)", "stroke-width": sw, "stroke-dasharray": sw * 4 + " " + sw * 3}));
      svg.append(svgEl("line", {x1: (b.from[0] + b.from[2]) / 2, y1: (b.from[1] + b.from[3]) / 2, x2: (b.to[0] + b.to[2]) / 2, y2: (b.to[1] + b.to[3]) / 2, stroke: "rgba(47,129,247,.45)", "stroke-width": sw}));
      const r = svgEl("rect", {x: b.to[0], y: b.to[1], width: b.to[2] - b.to[0], height: b.to[3] - b.to[1], fill: "rgba(47,129,247,.35)", stroke: "#2f81f7", "stroke-width": sw * 1.5, "data-id": b.id});
      const t = svgEl("title", {}); t.textContent = b.ref; r.append(t); svg.append(r);
      const label = svgEl("text", {x: (b.to[0] + b.to[2]) / 2, y: (b.to[1] + b.to[3]) / 2, "font-size": round(Math.max(0.6, Math.min(b.to[2] - b.to[0], b.to[3] - b.to[1]) * 0.45), 3),
        "text-anchor": "middle", "dominant-baseline": "central", fill: "var(--ap-text, #e8eef7)", "pointer-events": "none"});
      label.textContent = b.ref; svg.append(label);
    }
    return svg;
  }
  function boardOf(h) {
    const d = h.doc();
    if (d?.kind === "pcb") return d;
    const b = A().currentBoard(h.project());
    if (!b) throw Error("Open a board layout first.");
    h.selectDocument?.(b.id);
    return b;
  }
  // Both dialogs are a settings rail beside the drawing (the library's rail and stage) at the large size.
  function workspace(K, rail) {
    const side = el("div", null, "ui-workspace-controls"), blocks = el("div"), well = el("div", null, "ui-cad-well autoplace-well"), stage = el("div", null, "ui-workspace-stage"), body = el("div", null, "ui-split-workspace");
    blocks.append(...rail); side.append(blocks); stage.append(well); body.append(side, stage);
    return {body, well};
  }
  // The placer's notes are data (the AI tool reads them); the dialog states the rip-up note in the user's words.
  const userNote = n => n.replace(/ kept in place \(constraints\.rip_up moves them; their copper is not moved\)\./, " stay in place; their copper is not moved.");
  const capital = s => s.charAt(0).toUpperCase() + s.slice(1);

  // Both dialogs apply to the board they were opened on, in its project and draft, or not at all (cmd).
  async function openPlacement(h) {
    const doc = boardOf(h), defs = h.defs(), sel = new Set(h.selection?.() || []), cmd = WaffleProjectSession.command(h);
    const K = await WaffleLazy.need("WaffleUIKit");
    if (!cmd.isCurrent()) return null;
    const selectedParts = doc.items.filter(i => i.kind === "part" && sel.has(i.id)).map(i => i.id);
    const scope = K.select([["auto", "Unplaced footprints (else all unlocked)"], ["selected", "Selected footprints (" + selectedParts.length + ")"], ["all", "All unlocked footprints"]]);
    if (selectedParts.length) scope.value = "selected"; else scope.options[1].disabled = true;
    const strategy = K.select(ORDER.map(k => [k, STRATEGIES[k].label]));
    const seed = K.field({type: "number", value: "1"});
    seed.min = "1";
    const rotation = K.checkbox("Allow rotation", {checked: true}), rotate = rotation.querySelector("input");
    const alts = K.list([], {label: "Alternatives", role: "radiogroup"}), moves = el("div");
    const {body, well} = workspace(K, [el("p", "Nothing changes until you apply. Locked footprints, locked rooms and footprints outside the chosen scope stay where they are. Applying is one undo step."),
      K.section("Alternatives", {}, alts), K.section("Moves", {}, moves)]);
    let result = null, chosen = 0, checks = [], d = null;
    const apply = {label: "Apply selected", role: "primary", default: false, run: () => {
      const alt = result?.alternatives[chosen];
      if (!alt) return false;
      const ids = checks.filter(([c]) => c.checked).map(([, id]) => id);
      if (!ids.length) { d.update({status: "Choose at least one footprint."}); return false; }
      const picked = alt.moves.filter(m => ids.includes(m.id)), gone = stale(doc, picked);
      if (gone.length) { d.update({status: "The board changed since this proposal was computed. Compute again."}); return false; }
      if (cmd.edit(() => applyMoves(doc, h.project(), picked, defs), undefined, [{doc, items: picked.map(m => m.id)}]) === false) return false;
      h.info?.("Auto place · " + picked.length + " footprint" + (picked.length === 1 ? "" : "s") + " moved");
    }};
    function show() {
      const alt = result?.alternatives[chosen];
      for (const [n, row] of [...alts.children].entries()) row.setAttribute("aria-checked", String(n === chosen));
      well.replaceChildren(); moves.replaceChildren(); checks = [];
      if (apply.button) apply.button.disabled = !alt?.moves.length;
      if (!alt) return;
      well.append(diffSvg(doc, defs, alt.moves));
      preview.show(doc, defs, alt.moves);
      for (const m of alt.moves.slice(0, 2000)) {
        const row = K.checkbox(m.ref, {checked: true, detail: "(" + m.from.map(v => round(v, 2)).join(", ") + ") " + m.from_angle + "° → (" + m.to.map(v => round(v, 2)).join(", ") + ") " + m.angle + "°"});
        moves.append(row); checks.push([row.querySelector("input"), m.id]);
      }
      if (!alt.moves.length) moves.append(K.empty({text: "No footprints move in this alternative."}));
      if (alt.moves.length > 2000) moves.append(el("p", "… and " + (alt.moves.length - 2000) + " more"));
      const u = alt.stats.unplaced.length;
      d.update({status: alt.moves.length + " footprints move." + (u ? " " + u + " could not be placed." : "") + (result.notes.length ? " " + result.notes.map(userNote).join(" ") : "")});
    }
    // Placing runs after the status has painted "Placing…".
    const compute = async () => {
      d.update({status: "Placing…"});
      await new Promise(resolve => setTimeout(resolve, 20));
      try {
        const o = {scope: scope.value === "auto" ? undefined : scope.value, strategy: strategy.value, seed: Math.max(1, Math.round(+seed.value || 1)), constraints: {rotate: rotate.checked}};
        if (scope.value === "selected") o.components = selectedParts;
        result = propose(cmd.project, doc, defs, o); chosen = 0;
        alts.replaceChildren(...result.alternatives.map((a, n) => {
          const s = a.score;
          return K.row({title: a.label, checked: n === 0, run: () => { chosen = n; show(); },
            detail: "Airwires " + s.wirelength_mm + " mm · DFA " + s.dfa_violations + " · overlaps " + s.overlaps + " · density " + Math.round(s.density * 100) + "% (peak " + Math.round(s.peak_density * 100) + "%)" + (a.stats.unplaced.length ? " · " + a.stats.unplaced.length + " not placed" : "")});
        }));
        show();
      } catch (e) { d.update({status: e.message}); }
      return false;
    };
    d = WaffleShell.dialog({title: "Auto place · " + doc.name, size: "large", height: 640, labelWidth: 120, className: "autoplace-dialog", body: [body], initialFocus: scope, scope: "project",
      toolbar: [K.toolbarField("Place", scope), K.toolbarField("Strategy", strategy), K.toolbarField("Seed", seed), rotation],
      actions: [{label: "Compute", run: compute}, {label: "Cancel", role: "dismiss"}, apply], onClose: () => preview.clear()});
    compute();
    return d;
  }

  const LAYER_COLORS = ["#d4553a", "#3a7bd4", "#c9a227", "#4caf50", "#9c27b0", "#00897b", "#e91e63", "#795548"];
  async function openPlanes(h) {
    const doc = boardOf(h), defs = h.defs(), cmd = WaffleProjectSession.command(h);
    const PL = globalThis.WafflePlanePlanner;
    if (!PL) { h.info?.("Plane planning is unavailable in this build."); return null; }
    const K = await WaffleLazy.need("WaffleUIKit");
    let planned;
    try { await PL.ready(); if (!cmd.isCurrent()) return null; planned = PL.plan(doc, defs, {project: cmd.project}); } catch (e) { h.info?.(e.message); return null; }
    const layers = [...new Set(planned.assignments.map(a => a.layer))], color = l => LAYER_COLORS[Math.max(0, layers.indexOf(l)) % LAYER_COLORS.length];
    const rows = planned.assignments.map(a => {
      const swatch = K.dot(); swatch.style.setProperty("--swatch", color(a.layer));
      return K.checkbox(a.layer + " · " + a.net + (a.region === "local" ? " (local)" : ""), {checked: !a.exists, disabled: !!a.exists, meta: swatch,
        detail: capital(a.reason) + (a.current != null ? " · " + round(a.current, 2) + " A" : "") + (a.width != null ? " → " + round(a.width, 2) + " mm track" : "")});
    });
    const checks = rows.map(row => row.querySelector("input"));
    const {body, well} = workspace(K, [K.section("Pours", {}, ...rows, ...planned.notes.map(n => el("p", n)))]);
    const redraw = () => {
      const on = planned.assignments.filter((a, n) => checks[n].checked && !a.exists);
      well.replaceChildren(diffSvg(doc, defs, [], {regions: on.map(a => ({points: a.points, fill: color(a.layer), stroke: color(a.layer)})), label: "Proposed pours, coloured by layer."}));
    };
    for (const c of checks) c.addEventListener("change", redraw);
    redraw();
    let d = null;
    const create = () => {
      const pick = checks.flatMap((c, n) => c.checked && !c.disabled ? [n] : []);
      if (!pick.length) { d.update({status: "Choose at least one pour."}); return false; }
      let made = null;
      // The undo journal is told the pours made and the board's poured copper.
      try { if (cmd.edit(() => { made = PL.apply(doc, defs, planned, {select: pick}); }, undefined, () => [{doc, items: made?.polygons || [], fields: ["pcbDrawing", "sourcePourSignature"]}]) === false) return false; }
      catch (e) { d.update({status: e.message}); return false; }
      h.info?.("Power planes · " + (made?.polygons.length || 0) + " pour" + ((made?.polygons.length || 0) === 1 ? "" : "s") + " created");
    };
    d = WaffleShell.dialog({title: "Plan power planes · " + doc.name, size: "large", labelWidth: 120, className: "autoplace-dialog", body: [body], status: planned.summary, scope: "project",
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Create pours", role: "primary", default: false, run: create}], onClose: () => preview.clear()});
    return d;
  }

  function install(h) {
    h.registerAction("autoplace-proposal", () => { openPlacement(h).catch(e => h.info?.(e.message)); });
    h.registerAction("plan-power-planes", () => { openPlanes(h).catch?.(e => h.info?.(e.message)); });
  }
  if (typeof document !== "undefined" && globalThis.WaffleNavCommon?.ready) {
    WaffleNavCommon.ready(install);
    if (!document.getElementById("autoplace-style")) {
      // The drawing fills the stage's well (the library sizes a well's drawing by its width only).
      const s = document.createElement("style"); s.id = "autoplace-style";
      s.textContent = ".autoplace-well{flex:1 1 auto;min-block-size:0}.autoplace-well > svg{block-size:100%}";
      document.head.append(s);
    }
  }

  return Object.freeze({diffSvg, openPlacement, openPlanes});
})();
