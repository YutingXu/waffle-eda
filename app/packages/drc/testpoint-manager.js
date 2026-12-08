"use strict";
// Testpoint Manager (Tools › Testpoint Manager…):
// Inspects per-net fabrication and assembly testpoint coverage, validates
// assignments against fabricationTestpoint / assemblyTestpoint style and usage
// rules, auto-assigns probes to eligible pads and vias in one declared edit,
// clears assignments, and exports a CSV testpoint report.
//
// API (DOM-free):
//   WaffleTestpointManager.analyze(doc, defs, rules?, opts?)
//   WaffleTestpointManager.autoAssign(doc, defs, rules?, opts?)
//   WaffleTestpointManager.clear(doc, opts?)
//   WaffleTestpointManager.toggle(doc, defs, target, kind, side)
//   WaffleTestpointManager.csv(report)
//   WaffleTestpointManager.headless(args, host)
//   WaffleTestpointManager.open(ctx)
globalThis.WaffleTestpointManager = (() => {
  const G = globalThis;
  const EPS = 1e-5;
  const R = () => G.WaffleRules || fail("Design rules (rules.js) are not loaded.");
  const fail = m => { throw Error(m); };
  const r4 = v => typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  function padLayerSides(item, parent) {
    const layer = item.layer || (item.drill > 0 ? "Multi" : "Top");
    if (layer === "Multi" || item.drill > 0) return ["Top", "Bottom"];
    const flip = parent?.layer === "Bottom";
    if (layer === "Top") return [flip ? "Bottom" : "Top"];
    if (layer === "Bottom") return [flip ? "Top" : "Bottom"];
    return [];
  }

  function viaLayerSides(item) {
    const from = item.fromLayer || "Top", to = item.toLayer || "Bottom";
    const sides = [];
    if (from === "Top" || to === "Top" || (!item.fromLayer && !item.toLayer)) sides.push("Top");
    if (from === "Bottom" || to === "Bottom" || (!item.fromLayer && !item.toLayer)) sides.push("Bottom");
    return sides;
  }

  function resolveCandidates(doc, defs) {
    const PCB = G.WafflePCBAppearance, VS = G.WaffleViaStack;
    const byNet = new Map();
    const ensure = net => {
      let e = byNet.get(net);
      if (!e) byNet.set(net, e = {net, fab: [], assy: [], candidates: []});
      return e;
    };

    for (const item of doc.items || []) {
      if (item.kind === "via" && item.net) {
        const e = ensure(item.net);
        const sides = viaLayerSides(item);
        const at = [item.x, item.y];
        const dia = VS?.padOn?.(item, sides[0] || "Top")?.diameter ?? item.diameter ?? 0;
        const cand = {
          kind: "via", itemId: item.id, item, pin: null, ref: "Via", label: "Via (" + r4(at[0]) + ", " + r4(at[1]) + ")",
          net: item.net, at, sides, diameter: dia, drill: item.drill || 0,
          fab: item.fabTestpoint || null, assy: item.assyTestpoint || null,
          isDedicatedTP: false, tentTop: !!item.tent?.top, tentBottom: !!item.tent?.bottom
        };
        e.candidates.push(cand);
        if (cand.fab) e.fab.push(cand);
        if (cand.assy) e.assy.push(cand);
      } else if (item.kind === "pad" && item.net) {
        const e = ensure(item.net);
        const sides = padLayerSides(item, null);
        const at = [item.x, item.y];
        const dia = Math.min(item.w || 0, item.h || 0);
        const cand = {
          kind: "pad", itemId: item.id, item, pin: item.number || "1", ref: "Pad", label: "Pad " + (item.number || item.id),
          net: item.net, at, sides, diameter: dia, drill: item.drill || 0,
          fab: item.fabTestpoint || null, assy: item.assyTestpoint || null,
          isDedicatedTP: false, tentTop: !!item.tent?.top, tentBottom: !!item.tent?.bottom
        };
        e.candidates.push(cand);
        if (cand.fab) e.fab.push(cand);
        if (cand.assy) e.assy.push(cand);
      } else if (item.kind === "part") {
        const def = defs?.get?.(item.def);
        const fp = def?.footprint;
        const isTP = /^TP\d*/i.test(item.ref || "") || /testpoint/i.test(fp?.name || def?.name || "");
        const pads = fp?.pads || [];
        for (const [pin, net] of Object.entries(item.pinNets || {})) {
          if (!net) continue;
          const e = ensure(net);
          const p = pads.find(x => String(x.number) === String(pin));
          if (!p) continue;
          const sides = padLayerSides(p, item);
          const at = PCB?.padCenter ? PCB.padCenter(p, item) : [item.x + (p.x || 0), item.y + (p.y || 0)];
          const dia = Math.min(p.w || 0, p.h || 0);
          const fab = item.padFabTestpoints?.[pin] ?? p.fabTestpoint ?? null;
          const assy = item.padAssyTestpoints?.[pin] ?? p.assyTestpoint ?? null;
          const cand = {
            kind: "partPad", itemId: item.id, item, pin: String(pin), ref: item.ref || item.id,
            label: (item.ref || item.id) + "." + pin,
            net, at, sides, diameter: dia, drill: p.drill || 0,
            fab, assy, isDedicatedTP: isTP,
            tentTop: !!p.tent?.top, tentBottom: !!p.tent?.bottom
          };
          e.candidates.push(cand);
          if (cand.fab) e.fab.push(cand);
          if (cand.assy) e.assy.push(cand);
        }
      } else if (item.kind === "track" && item.net) {
        ensure(item.net);
      }
    }
    return byNet;
  }

  function styleRulesFor(doc, rules, opts) {
    const Rl = R();
    const set = rules ?? Rl.effective(doc, opts?.project);
    const q = Rl.resolver(doc, {project: opts?.project, rules: set});
    const list = (set?.list || []).filter(r => r.enabled !== false);
    const first = type => list.filter(r => r.type === type).sort((a, b) => a.priority - b.priority)[0] || null;
    return {
      set, q,
      fabStyle: first("fabricationTestpoint"),
      fabUsage: first("fabricationTestpointUsage"),
      assyStyle: first("assemblyTestpoint"),
      assyUsage: first("assemblyTestpointUsage")
    };
  }

  function sideEligible(cand, side, rule) {
    if (!cand.sides.includes(side)) return false;
    if (side === "Top" && cand.tentTop) return false;
    if (side === "Bottom" && cand.tentBottom) return false;
    if (rule) {
      if (side === "Top" && rule.allowTop === false) return false;
      if (side === "Bottom" && rule.allowBottom === false) return false;
      if (rule.minSize != null && cand.diameter + EPS < rule.minSize) return false;
      if (rule.maxSize != null && cand.diameter - EPS > rule.maxSize) return false;
      if (rule.minHole != null && cand.drill + EPS < rule.minHole) return false;
      if (rule.maxHole != null && cand.drill - EPS > rule.maxHole) return false;
      if (rule.grid > EPS) {
        const rx = Math.abs(cand.at[0] - Math.round(cand.at[0] / rule.grid) * rule.grid);
        const ry = Math.abs(cand.at[1] - Math.round(cand.at[1] / rule.grid) * rule.grid);
        if (rx > 1e-3 || ry > 1e-3) return false;
      }
    }
    return true;
  }

  function analyze(doc, defs, rules, opts = {}) {
    if (doc?.kind !== "pcb") fail("Open a PCB layout to manage testpoints.");
    const byNet = resolveCandidates(doc, defs);
    const sr = styleRulesFor(doc, rules, opts);
    const fabNeed = sr.fabUsage?.required ? (sr.fabUsage.minCount ?? 1) : 1;
    const assyNeed = sr.assyUsage?.required ? (sr.assyUsage.minCount ?? 1) : 1;

    const nets = [];
    let fabCovered = 0, assyCovered = 0, violations = 0;

    for (const name of [...byNet.keys()].sort((a, b) => a.localeCompare(b, undefined, {numeric: true}))) {
      const e = byNet.get(name);
      const issues = [];
      for (const c of e.fab) {
        const sides = c.fab === "Both" ? ["Top", "Bottom"] : [c.fab];
        for (const s of sides) {
          if (sr.fabStyle && !sideEligible(c, s, sr.fabStyle)) {
            issues.push("Fab TP " + c.label + " (" + s + ") violates style rule");
          }
        }
      }
      for (const c of e.assy) {
        const sides = c.assy === "Both" ? ["Top", "Bottom"] : [c.assy];
        for (const s of sides) {
          if (sr.assyStyle && !sideEligible(c, s, sr.assyStyle)) {
            issues.push("Assy TP " + c.label + " (" + s + ") violates style rule");
          }
        }
      }
      const fabOk = e.fab.length >= fabNeed;
      const assyOk = e.assy.length >= assyNeed;
      if (fabOk) fabCovered++;
      if (assyOk) assyCovered++;
      if (sr.fabUsage?.required && !fabOk) issues.push("Missing fabrication testpoint");
      if (sr.assyUsage?.required && !assyOk) issues.push("Missing assembly testpoint");
      violations += issues.length;

      const status = issues.length ? "fail" : (fabOk || assyOk) ? "pass" : "missing";
      nets.push({
        net: name,
        fab: e.fab.map(c => ({itemId: c.itemId, pin: c.pin, kind: c.kind, label: c.label, side: c.fab, at: c.at, diameter: c.diameter, drill: c.drill})),
        assy: e.assy.map(c => ({itemId: c.itemId, pin: c.pin, kind: c.kind, label: c.label, side: c.assy, at: c.at, diameter: c.diameter, drill: c.drill})),
        candidates: e.candidates.map(c => ({itemId: c.itemId, pin: c.pin, kind: c.kind, label: c.label, sides: c.sides, at: c.at, diameter: c.diameter, drill: c.drill, fab: c.fab, assy: c.assy, isDedicatedTP: c.isDedicatedTP})),
        fabCount: e.fab.length,
        assyCount: e.assy.length,
        candidateCount: e.candidates.length,
        status,
        issues
      });
    }

    const totalNets = nets.length;
    return {
      nets,
      summary: {
        totalNets,
        fabCovered,
        assyCovered,
        fabPercent: totalNets ? Math.round((fabCovered / totalNets) * 1000) / 10 : 100,
        assyPercent: totalNets ? Math.round((assyCovered / totalNets) * 1000) / 10 : 100,
        violations
      }
    };
  }

  function applyAssignment(cand, kind, side) {
    const field = kind === "assy" ? "assyTestpoint" : "fabTestpoint";
    const mapField = kind === "assy" ? "padAssyTestpoints" : "padFabTestpoints";
    if (cand.kind === "via" || cand.kind === "pad") {
      if (side) cand.item[field] = side;
      else delete cand.item[field];
    } else if (cand.kind === "partPad") {
      if (side) {
        (cand.item[mapField] ||= {})[cand.pin] = side;
      } else if (cand.item[mapField]) {
        delete cand.item[mapField][cand.pin];
        if (!Object.keys(cand.item[mapField]).length) delete cand.item[mapField];
      }
    }
    return cand.item;
  }

  // Auto-assign testpoints to uncovered nets (mutates `doc` in place, returning
  // the exact touched items so callers commit ONE declared edit).
  function autoAssign(doc, defs, rules, opts = {}) {
    if (doc?.kind !== "pcb") fail("Open a PCB layout to assign testpoints.");
    const kind = opts.kind === "assy" ? "assy" : "fab";
    const preferSide = opts.side || "Bottom"; // ICT probes most commonly contact Bottom side
    const allowTop = opts.allowTop !== false;
    const allowBottom = opts.allowBottom !== false;
    const minSpacing = Number.isFinite(opts.clearance) ? opts.clearance : 0;
    const onlyNets = opts.nets ? new Set(opts.nets) : null;

    const byNet = resolveCandidates(doc, defs);
    const sr = styleRulesFor(doc, rules, opts);
    const styleRule = kind === "assy" ? sr.assyStyle : sr.fabStyle;
    const usageRule = kind === "assy" ? sr.assyUsage : sr.fabUsage;
    const minNeed = opts.minCount ?? usageRule?.minCount ?? 1;
    const reqSpacing = Math.max(minSpacing, styleRule?.clearance || 0);

    // Track already-assigned probe positions per side to enforce spacing.
    const placed = {Top: [], Bottom: []};
    for (const e of byNet.values()) {
      for (const c of (kind === "assy" ? e.assy : e.fab)) {
        const tag = kind === "assy" ? c.assy : c.fab;
        if (tag === "Top" || tag === "Both") placed.Top.push(c.at);
        if (tag === "Bottom" || tag === "Both") placed.Bottom.push(c.at);
      }
    }

    const sideOrder = preferSide === "Top" ? ["Top", "Bottom"] : ["Bottom", "Top"];
    const allowedSides = sideOrder.filter(s =>
      (s === "Top" ? allowTop && styleRule?.allowTop !== false && usageRule?.allowTop !== false
        : allowBottom && styleRule?.allowBottom !== false && usageRule?.allowBottom !== false)
    );

    // Rank candidates: dedicated TP footprint > standalone pad > via > through-hole pad > SMD pad,
    // then larger diameter.
    const score = (c, side) => {
      let s = 0;
      if (c.isDedicatedTP) s += 1000;
      else if (c.kind === "pad") s += 500;
      else if (c.kind === "via") s += 400;
      else if (c.drill > 0) s += 300;
      else s += 100;
      if (side === preferSide) s += 50;
      s += Math.min(20, (c.diameter || 0) * 10);
      return s;
    };

    const spacedOk = (at, side) => {
      if (!(reqSpacing > EPS)) return true;
      for (const pt of placed[side]) {
        if (dist(at, pt) + EPS < reqSpacing) return false;
      }
      return true;
    };

    const touchedSet = new Set();
    let assigned = 0;
    const skipped = [];

    for (const name of [...byNet.keys()].sort((a, b) => a.localeCompare(b, undefined, {numeric: true}))) {
      if (onlyNets && !onlyNets.has(name)) continue;
      const e = byNet.get(name);
      const existing = kind === "assy" ? e.assy : e.fab;
      let have = existing.length;
      if (have >= minNeed) continue;

      // Gather eligible unassigned candidates scored by priority.
      const options = [];
      for (const c of e.candidates) {
        if (kind === "assy" ? c.assy : c.fab) continue;
        for (const side of allowedSides) {
          if (!sideEligible(c, side, styleRule)) continue;
          options.push({c, side, score: score(c, side)});
        }
      }
      options.sort((a, b) => b.score - a.score);

      const usedCand = new Set();
      for (const opt of options) {
        if (have >= minNeed) break;
        if (usedCand.has(opt.c)) continue;
        if (!spacedOk(opt.c.at, opt.side)) continue;
        const item = applyAssignment(opt.c, kind, opt.side);
        touchedSet.add(item);
        placed[opt.side].push(opt.c.at);
        usedCand.add(opt.c);
        have++;
        assigned++;
      }
      if (have < minNeed) skipped.push(name);
    }

    const touched = [...touchedSet];
    return {
      kind,
      assigned,
      skipped,
      touched,
      touchedIds: touched.map(i => i.id),
      report: analyze(doc, defs, rules, opts)
    };
  }

  // Clear fabrication and/or assembly testpoint assignments.
  function clear(doc, opts = {}) {
    if (doc?.kind !== "pcb") fail("Open a PCB layout to clear testpoints.");
    const kind = opts.kind || "both"; // "fab" | "assy" | "both"
    const onlyNets = opts.nets ? new Set(opts.nets) : null;
    const touched = [];
    let cleared = 0;

    for (const item of doc.items || []) {
      let hit = false;
      if (item.kind === "via" || item.kind === "pad") {
        if (onlyNets && !onlyNets.has(item.net)) continue;
        if ((kind === "fab" || kind === "both") && item.fabTestpoint) { delete item.fabTestpoint; hit = true; cleared++; }
        if ((kind === "assy" || kind === "both") && item.assyTestpoint) { delete item.assyTestpoint; hit = true; cleared++; }
      } else if (item.kind === "part") {
        for (const [k, mapField] of [["fab", "padFabTestpoints"], ["assy", "padAssyTestpoints"]]) {
          if (kind !== "both" && kind !== k) continue;
          const map = item[mapField];
          if (!map) continue;
          for (const pin of Object.keys(map)) {
            if (onlyNets && !onlyNets.has(item.pinNets?.[pin])) continue;
            delete map[pin];
            hit = true;
            cleared++;
          }
          if (!Object.keys(map).length) delete item[mapField];
        }
      }
      if (hit) touched.push(item);
    }
    return {cleared, touched, touchedIds: touched.map(i => i.id)};
  }

  // Toggle or set a single candidate's testpoint side.
  function toggle(doc, defs, target, kind = "fab", side = "Bottom") {
    const item = (doc.items || []).find(i => i.id === target.itemId);
    if (!item) fail("Testpoint object not found.");
    const cand = {
      kind: target.pin != null && item.kind === "part" ? "partPad" : item.kind,
      item,
      pin: target.pin != null ? String(target.pin) : null
    };
    applyAssignment(cand, kind, side);
    return {touched: [item], touchedIds: [item.id]};
  }

  function csvCell(v) {
    let s = v == null ? "" : typeof v === "number" ? String(r4(v)) : String(v);
    if (/^[=+\-@\t\r]/.test(s) && typeof v !== "number") s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function csv(report) {
    const lines = [["Net", "Type", "Object", "Side", "X (mm)", "Y (mm)", "Diameter (mm)", "Drill (mm)"].map(csvCell).join(",")];
    for (const row of report?.nets || []) {
      for (const tp of row.fab || []) {
        lines.push([row.net, "Fabrication", tp.label, tp.side, tp.at[0], tp.at[1], tp.diameter, tp.drill].map(csvCell).join(","));
      }
      for (const tp of row.assy || []) {
        lines.push([row.net, "Assembly", tp.label, tp.side, tp.at[0], tp.at[1], tp.diameter, tp.drill].map(csvCell).join(","));
      }
    }
    return lines.join("\r\n") + "\r\n";
  }

  function headless(a, H) {
    const action = a.action || "analyze";
    const p = action === "analyze" || action === "csv" ? H.project() : H.mutable();
    const doc = H.board(p, a.document_id), defs = H.defsOf(p);
    const rules = R().effective(doc, p);
    if (action === "analyze") {
      const rep = analyze(doc, defs, rules, {project: p});
      return {document_id: doc.id, summary: rep.summary, ...H.page(rep.nets, a)};
    }
    if (action === "csv") {
      return {document_id: doc.id, csv: csv(analyze(doc, defs, rules, {project: p}))};
    }
    if (action === "auto_assign") {
      const res = autoAssign(doc, defs, rules, {project: p, kind: a.kind, side: a.side, allowTop: a.allow_top, allowBottom: a.allow_bottom, clearance: a.clearance, nets: a.nets});
      H.touched();
      return {document_id: doc.id, assigned: res.assigned, skipped: res.skipped, summary: res.report.summary};
    }
    if (action === "clear") {
      const res = clear(doc, {kind: a.kind, nets: a.nets});
      H.touched();
      return {document_id: doc.id, cleared: res.cleared};
    }
    fail("Unknown testpoint_manager action " + action + ".");
  }

  // ------------------------------------------------------------------ UI (WaffleUIKit / docs/ui-library.md)
  let openDialog = null;
  function open(ctx) {
    const host = G.WaffleNavHost;
    if (openDialog?.isConnected) { openDialog.querySelector(".tpm-search")?.focus(); return openDialog; }
    const project = () => host?.project?.() || ctx.project;
    const board0 = ctx.doc?.kind === "pcb" ? ctx.doc : project().documents.find(d => d.kind === "pcb");
    if (!board0) { ctx.info?.("Open a PCB layout to manage testpoints."); return null; }
    const boardId = board0.id;
    const board = () => project().documents.find(d => d.id === boardId) || board0;
    const defs = () => host?.defs?.() || ctx.defs;
    const el = (tag, text, cls) => G.WaffleNavCommon.el(tag, text, cls);

    const state = {kind: "fab", side: "Bottom", filter: "all", query: "", selected: new Set()};

    const d = el("dialog", null, "ui-dialog work-dialog tpm-dialog");
    d.setAttribute("aria-label", "Testpoint Manager");

    const head = el("div", null, "tpm-head");
    const titles = el("div");
    const title = el("h2", "Testpoint Manager", "ui-dialog-title");
    const summary = el("p", "", "tpm-summary");
    summary.setAttribute("role", "status");
    titles.append(title, summary);
    const closeBtn = el("button", "×", "ui-close");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.onclick = () => d.close();
    head.append(titles, closeBtn);

    const toolbar = el("div", null, "tpm-toolbar");
    const kindSeg = el("div", null, "ui-segmented");
    kindSeg.setAttribute("role", "group");
    kindSeg.setAttribute("aria-label", "Testpoint type");
    const fabBtn = el("button", "Fabrication", "ui-button");
    const assyBtn = el("button", "Assembly", "ui-button");
    fabBtn.type = assyBtn.type = "button";
    kindSeg.append(fabBtn, assyBtn);

    const sideSel = el("select", null, "ui-field");
    sideSel.setAttribute("aria-label", "Preferred probe side");
    sideSel.add(new Option("Prefer Bottom", "Bottom"));
    sideSel.add(new Option("Prefer Top", "Top"));
    sideSel.value = state.side;
    sideSel.onchange = () => { state.side = sideSel.value; };

    const filterSel = el("select", null, "ui-field");
    filterSel.setAttribute("aria-label", "Filter coverage");
    for (const [val, lbl] of [["all", "All nets"], ["missing", "Uncovered"], ["covered", "Covered"], ["fail", "Violations"]]) {
      filterSel.add(new Option(lbl, val));
    }
    filterSel.onchange = () => { state.filter = filterSel.value; paint(); };

    const search = el("input", null, "ui-field tpm-search");
    search.type = "search";
    search.placeholder = "Filter nets";
    search.setAttribute("aria-label", "Filter nets");
    search.oninput = () => { state.query = search.value.trim().toLowerCase(); paint(); };

    toolbar.append(kindSeg, sideSel, filterSel, search);

    const wrap = el("div", null, "tpm-table-wrap");
    const table = el("table", null, "ui-table tpm-table");
    const thead = el("thead"), tbody = el("tbody");
    const hr = el("tr");
    for (const h of ["Net", "Status", "Assigned", "Side", "Candidates", "Action"]) hr.append(el("th", h));
    thead.append(hr);
    table.append(thead, tbody);
    wrap.append(table);

    const statusLine = el("p", "", "ui-status-line tpm-status");
    statusLine.setAttribute("role", "status");

    const footer = el("div", null, "tpm-footer");
    const btn = (label, fn, variant = "secondary") => {
      const b = el("button", label, "ui-button");
      b.type = "button";
      b.dataset.variant = variant;
      b.onclick = fn;
      return b;
    };

    const runEdit = (label, fn) => {
      try {
        const doc = board();
        let touched = [], msg = "";
        (ctx.edit || host?.edit)(() => {
          const out = fn(doc);
          touched = out.touched || [];
          msg = out.msg || label;
        }, label, [{doc, items: touched}]);
        statusLine.textContent = msg;
        delete statusLine.dataset.tone;
        paint();
      } catch (e) {
        statusLine.textContent = e.message;
        statusLine.dataset.tone = "danger";
      }
    };

    const autoBtn = btn("Auto-Assign", () => {
      runEdit("Auto-assign testpoints", doc => {
        const res = autoAssign(doc, defs(), R().effective(doc, project()), {
          project: project(), kind: state.kind, side: state.side,
          nets: state.selected.size ? [...state.selected] : undefined
        });
        return {
          touched: res.touched,
          msg: "Assigned " + res.assigned + " " + (state.kind === "assy" ? "assembly" : "fabrication") + " testpoint" + (res.assigned === 1 ? "" : "s") +
            (res.skipped.length ? " (" + res.skipped.length + " net" + (res.skipped.length === 1 ? "" : "s") + " had no eligible candidate)." : ".")
        };
      });
    }, "primary");

    const clearBtn = btn("Clear All", () => {
      runEdit("Clear testpoints", doc => {
        const res = clear(doc, {kind: state.kind, nets: state.selected.size ? [...state.selected] : undefined});
        return {touched: res.touched, msg: "Cleared " + res.cleared + " testpoint assignment" + (res.cleared === 1 ? "" : "s") + "."};
      });
    });

    const csvBtn = btn("Export CSV", async () => {
      try {
        const doc = board();
        const rep = analyze(doc, defs(), R().effective(doc, project()), {project: project()});
        const name = (doc.name || "Board").replace(/[\\/:*?"<>|]/g, "-") + "-testpoints.csv";
        await (host?.exportFile || ctx.exportFile)(name, csv(rep));
        statusLine.textContent = "Exported " + name;
        delete statusLine.dataset.tone;
      } catch (e) {
        statusLine.textContent = e.message;
        statusLine.dataset.tone = "danger";
      }
    });

    const doneBtn = btn("Close", () => d.close(), "quiet");
    footer.append(autoBtn, clearBtn, csvBtn, doneBtn);

    d.append(head, toolbar, wrap, statusLine, footer);

    function paint() {
      fabBtn.setAttribute("aria-pressed", String(state.kind === "fab"));
      assyBtn.setAttribute("aria-pressed", String(state.kind === "assy"));
      clearBtn.textContent = state.selected.size ? "Clear Selected" : "Clear All";
      const doc = board();
      const rep = analyze(doc, defs(), R().effective(doc, project()), {project: project()});
      const cov = state.kind === "assy" ? rep.summary.assyCovered : rep.summary.fabCovered;
      const pct = state.kind === "assy" ? rep.summary.assyPercent : rep.summary.fabPercent;
      summary.textContent = doc.name + " · " + cov + " of " + rep.summary.totalNets + " nets covered (" + pct + "%)" +
        (rep.summary.violations ? " · " + rep.summary.violations + " issue" + (rep.summary.violations === 1 ? "" : "s") : "");

      const rows = rep.nets.filter(row => {
        if (state.query && !row.net.toLowerCase().includes(state.query)) return false;
        const list = state.kind === "assy" ? row.assy : row.fab;
        if (state.filter === "missing") return list.length === 0;
        if (state.filter === "covered") return list.length > 0;
        if (state.filter === "fail") return row.issues.length > 0;
        return true;
      });

      tbody.replaceChildren();
      for (const row of rows) {
        const tr = el("tr");
        if (state.selected.has(row.net)) tr.dataset.selected = "true";
        const list = state.kind === "assy" ? row.assy : row.fab;
        const tdNet = el("td", row.net);
        const tdStatus = el("td");
        const badge = el("span", row.issues.length ? "Issue" : list.length ? "Covered" : "Uncovered", "ui-badge");
        badge.dataset.tone = row.issues.length ? "danger" : list.length ? "success" : "warning";
        if (row.issues.length) badge.title = row.issues.join("; ");
        tdStatus.append(badge);

        const tdAssigned = el("td", list.length ? list.map(t => t.label).join(", ") : "—");
        const tdSide = el("td", list.length ? [...new Set(list.map(t => t.side))].join(", ") : "—");
        const tdCands = el("td", String(row.candidateCount));
        const tdAct = el("td");
        const actBtn = el("button", list.length ? "Clear" : "Assign", "ui-button");
        actBtn.type = "button";
        actBtn.dataset.variant = "quiet";
        actBtn.dataset.size = "sm";
        actBtn.disabled = !list.length && !row.candidateCount;
        actBtn.onclick = ev => {
          ev.stopPropagation();
          if (list.length) {
            runEdit("Clear testpoint on " + row.net, doc2 => {
              const res = clear(doc2, {kind: state.kind, nets: [row.net]});
              return {touched: res.touched, msg: "Cleared testpoint on " + row.net + "."};
            });
          } else {
            runEdit("Assign testpoint on " + row.net, doc2 => {
              const res = autoAssign(doc2, defs(), R().effective(doc2, project()), {project: project(), kind: state.kind, side: state.side, nets: [row.net]});
              return {touched: res.touched, msg: res.assigned ? "Assigned testpoint on " + row.net + "." : "No eligible candidate on " + row.net + "."};
            });
          }
        };
        tdAct.append(actBtn);
        tr.append(tdNet, tdStatus, tdAssigned, tdSide, tdCands, tdAct);
        tr.onclick = ev => {
          if (ev.metaKey || ev.ctrlKey) {
            state.selected.has(row.net) ? state.selected.delete(row.net) : state.selected.add(row.net);
          } else {
            state.selected = new Set([row.net]);
          }
          if (host) {
            if (host.currentId?.() !== boardId) host.selectDocument?.(boardId);
            host.setHighlight?.(row.net);
            const first = list[0] || row.candidates[0];
            if (first?.at) host.centerOn?.(first.at);
          }
          paint();
        };
        tbody.append(tr);
      }
      if (!rows.length) {
        const empty = el("tr");
        const td = el("td", "No matching nets.");
        td.colSpan = 6;
        empty.append(td);
        tbody.append(empty);
      }
    }

    fabBtn.onclick = () => { state.kind = "fab"; paint(); };
    assyBtn.onclick = () => { state.kind = "assy"; paint(); };

    const off = host?.on?.("change", () => { if (d.isConnected) paint(); });
    d.addEventListener("close", () => { off?.(); if (openDialog === d) openDialog = null; d.remove(); });
    document.body.append(d);
    openDialog = d;
    G.WaffleShell?.adoptDialog?.(d, {initialFocus: search});
    d.showModal();
    paint();
    return d;
  }

  if (G.WaffleNavCommon?.ready && typeof document !== "undefined") {
    G.WaffleNavCommon.ready(h => h.registerAction("testpoint-manager", () => open({
      project: h.project(), doc: h.doc(), defs: h.defs(), info: h.info, edit: h.edit, exportFile: h.exportFile
    })));
  }

  return Object.freeze({analyze, autoAssign, clear, toggle, csv, headless, open});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleTestpointManager;
