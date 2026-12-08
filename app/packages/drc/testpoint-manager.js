"use strict";
if (!globalThis.WaffleMoreRules && typeof require === "function") require("./more-rules.js");
// Testpoint Manager (Tools › Testpoint Manager…):
// Reuses WaffleMoreRules.collectTestpoints / sideEligible for per-net fabrication
// and assembly testpoint coverage, scoped rule validation, single-declared-edit
// auto-assignment and clearing, CSV reporting, and UI built from WaffleUIKit.
globalThis.WaffleTestpointManager = (() => {
  const G = globalThis;
  const fail = m => { throw Error(m); };
  const R = () => G.WaffleRules || fail("Design rules (rules.js) are not loaded.");
  const MR = () => G.WaffleMoreRules || fail("More rules (more-rules.js) are not loaded.");
  const EPS = () => R().kit?.EPS ?? 1e-5;
  const r4 = v => typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const VALID_SIDES = new Set(["Top", "Bottom", "Both"]);

  function compiledFor(doc, defs, rules, opts) {
    const Rl = R();
    const set = rules ?? Rl.effective(doc, opts?.project);
    return Rl.compiled(doc, {rules: set, defs, project: opts?.project});
  }

  function styleRuleFor(compiled, type, cand, side) {
    const idx = side === "Top" ? 0 : 127;
    return compiled.first(type, {id: cand.itemId, item: cand.item, kind: cand.kind === "via" ? "via" : "pad", net: cand.net, layer: side, span: [idx, idx]});
  }

  function usageRuleFor(compiled, type, net) {
    return compiled.first(type, {net, kind: "net", span: [0, 127]});
  }

  function analyze(doc, defs, rules, opts = {}) {
    if (doc?.kind !== "pcb") fail("Open a PCB layout to manage testpoints.");
    const {byNet} = MR().collectTestpoints(doc, defs);
    const compiled = compiledFor(doc, defs, rules, opts);
    const eps = EPS();

    // Collect assembly probes by side to check probe-to-probe spacing violations.
    const assyBySide = {Top: [], Bottom: []};
    for (const e of byNet.values()) {
      for (const c of e.assy) {
        const sides = c.assy === "Both" ? ["Top", "Bottom"] : [c.assy];
        for (const s of sides) {
          const sr = styleRuleFor(compiled, "assemblyTestpoint", c, s);
          if (sr?.clearance > eps) assyBySide[s].push({net: e.net, c, clearance: sr.clearance});
        }
      }
    }
    const spacingIssues = new Map();
    for (const side of ["Top", "Bottom"]) {
      const list = assyBySide[side];
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const req = Math.max(list[i].clearance, list[j].clearance);
          if (dist(list[i].c.at, list[j].c.at) + eps < req) {
            for (const x of [list[i], list[j]]) {
              const arr = spacingIssues.get(x.net) || [];
              arr.push("Assy TP " + x.c.label + " (" + side + ") closer than " + req + " mm to another probe");
              spacingIssues.set(x.net, arr);
            }
          }
        }
      }
    }

    const nets = [];
    let fabCovered = 0, assyCovered = 0, violations = 0;

    for (const name of [...byNet.keys()].sort((a, b) => a.localeCompare(b, undefined, {numeric: true}))) {
      const e = byNet.get(name);
      const fabUsage = usageRuleFor(compiled, "fabricationTestpointUsage", name);
      const assyUsage = usageRuleFor(compiled, "assemblyTestpointUsage", name);
      const fabNeed = fabUsage?.required ? (fabUsage.minCount ?? 1) : 1;
      const assyNeed = assyUsage?.required ? (assyUsage.minCount ?? 1) : 1;
      const issues = [...(spacingIssues.get(name) || [])];

      const checkKind = (list, prop, styleType, usage, tagLabel) => {
        let top = 0, bottom = 0, valid = 0;
        for (const c of list) {
          const tag = c[prop];
          const sides = tag === "Both" ? ["Top", "Bottom"] : [tag];
          let anyOkSide = false;
          for (const s of sides) {
            if (s === "Top") top++;
            else if (s === "Bottom") bottom++;
            const sr = styleRuleFor(compiled, styleType, c, s);
            if (!c.sides.includes(s) || (sr && !MR().sideEligible(c, s, sr))) {
              issues.push(tagLabel + " TP " + c.label + " (" + s + ") violates style rule");
            }
            if (c.sides.includes(s) && (s === "Top" ? usage?.allowTop !== false : usage?.allowBottom !== false)) anyOkSide = true;
          }
          if (anyOkSide) valid++;
        }
        if (usage?.singleSided && top > 0 && bottom > 0) issues.push(tagLabel + " testpoints must be on one side");
        return valid;
      };

      const fabValid = checkKind(e.fab, "fab", "fabricationTestpoint", fabUsage, "Fab");
      const assyValid = checkKind(e.assy, "assy", "assemblyTestpoint", assyUsage, "Assy");
      const fabOk = fabValid >= fabNeed, assyOk = assyValid >= assyNeed;
      if (fabOk) fabCovered++;
      if (assyOk) assyCovered++;
      if (fabUsage?.required && !fabOk) issues.push("Missing fabrication testpoint");
      if (assyUsage?.required && !assyOk) issues.push("Missing assembly testpoint");
      violations += issues.length;

      const proj = (c, side) => ({itemId: c.itemId, pin: c.pin, kind: c.kind, label: c.label, side, at: c.at, diameter: c.diameter, drill: c.drill});
      nets.push({
        net: name,
        fab: e.fab.map(c => proj(c, c.fab)),
        assy: e.assy.map(c => proj(c, c.assy)),
        candidates: e.candidates.map(c => ({itemId: c.itemId, pin: c.pin, kind: c.kind, label: c.label, sides: c.sides, at: c.at, diameter: c.diameter, drill: c.drill, fab: c.fab, assy: c.assy, isDedicatedTP: c.isDedicatedTP})),
        fabCount: e.fab.length, assyCount: e.assy.length, candidateCount: e.candidates.length,
        status: issues.length ? "fail" : (fabOk || assyOk) ? "pass" : "missing",
        issues
      });
    }

    const totalNets = nets.length;
    return {
      nets,
      summary: {
        totalNets, fabCovered, assyCovered,
        fabPercent: totalNets ? Math.round((fabCovered / totalNets) * 1000) / 10 : 100,
        assyPercent: totalNets ? Math.round((assyCovered / totalNets) * 1000) / 10 : 100,
        violations
      }
    };
  }

  function applyAssignment(cand, kind, side) {
    if (side != null && !VALID_SIDES.has(side)) fail("Testpoint side must be Top, Bottom, Both, or null.");
    const field = kind === "assy" ? "assyTestpoint" : "fabTestpoint";
    const mapField = kind === "assy" ? "padAssyTestpoints" : "padFabTestpoints";
    if (cand.kind === "via" || cand.kind === "pad") {
      if (side) cand.item[field] = side;
      else delete cand.item[field];
    } else if (cand.kind === "partPad") {
      if (side) (cand.item[mapField] ||= {})[cand.pin] = side;
      else if (cand.item[mapField]) {
        delete cand.item[mapField][cand.pin];
        if (!Object.keys(cand.item[mapField]).length) delete cand.item[mapField];
      }
    }
    return cand.item;
  }

  function autoAssign(doc, defs, rules, opts = {}) {
    if (doc?.kind !== "pcb") fail("Open a PCB layout to assign testpoints.");
    const kind = opts.kind === "assy" ? "assy" : "fab";
    const styleType = kind === "assy" ? "assemblyTestpoint" : "fabricationTestpoint";
    const usageType = kind === "assy" ? "assemblyTestpointUsage" : "fabricationTestpointUsage";
    const preferSide = opts.side || "Bottom";
    const allowTop = opts.allowTop !== false, allowBottom = opts.allowBottom !== false;
    const minSpacing = Number.isFinite(opts.clearance) ? opts.clearance : 0;
    const onlyNets = opts.nets ? new Set(opts.nets) : null;

    const {byNet} = MR().collectTestpoints(doc, defs);
    const compiled = compiledFor(doc, defs, rules, opts);
    const eps = EPS();

    const placed = {Top: [], Bottom: []};
    for (const e of byNet.values()) {
      for (const c of e[kind]) {
        const tag = c[kind];
        if (tag === "Top" || tag === "Both") placed.Top.push(c.at);
        if (tag === "Bottom" || tag === "Both") placed.Bottom.push(c.at);
      }
    }

    const sideOrder = preferSide === "Top" ? ["Top", "Bottom"] : ["Bottom", "Top"];
    const score = (c, side) => {
      let s = c.isDedicatedTP ? 1000 : c.kind === "pad" ? 500 : c.kind === "via" ? 400 : c.drill > 0 ? 300 : 100;
      if (side === preferSide) s += 50;
      const d = MR().landSizeOnSide(c, side) ?? c.diameter ?? 0;
      return s + Math.min(20, d * 10);
    };

    const touchedSet = new Set();
    let assigned = 0;
    const skipped = [];

    for (const name of [...byNet.keys()].sort((a, b) => a.localeCompare(b, undefined, {numeric: true}))) {
      if (onlyNets && !onlyNets.has(name)) continue;
      const e = byNet.get(name);
      const usage = usageRuleFor(compiled, usageType, name);
      const minNeed = opts.minCount ?? usage?.minCount ?? 1;
      const existing = e[kind];
      let have = existing.length;
      if (have >= minNeed) continue;

      let lockedSide = null;
      if (usage?.singleSided && existing.length) {
        const firstTag = existing[0][kind];
        if (firstTag === "Top" || firstTag === "Bottom") lockedSide = firstTag;
      }

      const allowedSides = sideOrder.filter(s =>
        (!lockedSide || s === lockedSide) &&
        (s === "Top" ? allowTop && usage?.allowTop !== false : allowBottom && usage?.allowBottom !== false)
      );

      const options = [];
      for (const c of e.candidates) {
        if (c[kind]) continue;
        for (const side of allowedSides) {
          const sr = styleRuleFor(compiled, styleType, c, side);
          if (!MR().sideEligible(c, side, sr)) continue;
          const reqSpacing = Math.max(minSpacing, sr?.clearance || 0);
          options.push({c, side, reqSpacing, score: score(c, side)});
        }
      }
      options.sort((a, b) => b.score - a.score);

      const usedCand = new Set();
      for (const opt of options) {
        if (have >= minNeed) break;
        if (usedCand.has(opt.c)) continue;
        if (usage?.singleSided && lockedSide && opt.side !== lockedSide) continue;
        if (opt.reqSpacing > eps && placed[opt.side].some(pt => dist(opt.c.at, pt) + eps < opt.reqSpacing)) continue;
        touchedSet.add(applyAssignment(opt.c, kind, opt.side));
        placed[opt.side].push(opt.c.at);
        if (usage?.singleSided && !lockedSide) lockedSide = opt.side;
        usedCand.add(opt.c);
        have++;
        assigned++;
      }
      if (have < minNeed) skipped.push(name);
    }

    const touched = [...touchedSet];
    return {kind, assigned, skipped, touched, touchedIds: touched.map(i => i.id), report: analyze(doc, defs, rules, opts)};
  }

  function clear(doc, opts = {}) {
    if (doc?.kind !== "pcb") fail("Open a PCB layout to clear testpoints.");
    const kind = opts.kind || "both", onlyNets = opts.nets ? new Set(opts.nets) : null;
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
            delete map[pin]; hit = true; cleared++;
          }
          if (!Object.keys(map).length) delete item[mapField];
        }
      }
      if (hit) touched.push(item);
    }
    return {cleared, touched, touchedIds: touched.map(i => i.id)};
  }

  function csvCell(v) {
    let s = v == null ? "" : typeof v === "number" ? String(r4(v)) : String(v);
    if (/^[=+\-@\t\r]/.test(s) && typeof v !== "number") s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function csv(report) {
    const lines = [["Net", "Type", "Object", "Side", "X (mm)", "Y (mm)", "Diameter (mm)", "Drill (mm)"].map(csvCell).join(",")];
    for (const row of report?.nets || []) {
      for (const [label, list] of [["Fabrication", row.fab], ["Assembly", row.assy]]) {
        for (const tp of list || []) {
          lines.push([row.net, label, tp.label, tp.side, tp.at[0], tp.at[1], tp.diameter, tp.drill].map(csvCell).join(","));
        }
      }
    }
    return lines.join("\r\n") + "\r\n";
  }

  function headless(a, H) {
    const action = a.action || "analyze";
    const p = action === "analyze" || action === "csv" ? H.project() : H.mutable();
    const doc = H.board(p, a.document_id), defs = H.defsOf(p), rules = R().effective(doc, p);
    if (action === "analyze") { const rep = analyze(doc, defs, rules, {project: p}); return {document_id: doc.id, summary: rep.summary, ...H.page(rep.nets, a)}; }
    if (action === "csv") return {document_id: doc.id, csv: csv(analyze(doc, defs, rules, {project: p}))};
    if (action === "auto_assign") {
      const res = autoAssign(doc, defs, rules, {project: p, kind: a.kind, side: a.side, allowTop: a.allow_top, allowBottom: a.allow_bottom, clearance: a.clearance, nets: a.nets});
      H.touched();
      return {document_id: doc.id, assigned: res.assigned, skipped: res.skipped, summary: res.report.summary};
    }
    if (action === "clear") { const res = clear(doc, {kind: a.kind, nets: a.nets}); H.touched(); return {document_id: doc.id, cleared: res.cleared}; }
    fail("Unknown testpoint_manager action " + action + ".");
  }

  // ------------------------------------------------------------------ UI (WaffleUIKit + WaffleShell.openDialog)
  let openDialog = null;
  function open(ctx) {
    const host = G.WaffleNavHost;
    if (openDialog?.isConnected) { openDialog.querySelector(".tpm-search input, .tpm-search")?.focus(); return openDialog; }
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

    const title = el("h2", "Testpoint Manager", "ui-dialog-title");
    const summary = el("span", "", "ui-dialog-status tpm-summary");
    summary.setAttribute("role", "status");

    // Proper .ui-segmented with .ui-segment children (per docs/ui-library.md).
    const kindSeg = el("div", null, "ui-segmented");
    kindSeg.setAttribute("role", "radiogroup");
    kindSeg.setAttribute("aria-label", "Testpoint type");
    const makeSeg = (val, lbl) => {
      const b = el("button", lbl, "ui-segment");
      b.type = "button";
      b.setAttribute("role", "radio");
      b.onclick = () => { state.kind = val; paint(); };
      return b;
    };
    const fabBtn = makeSeg("fab", "Fabrication"), assyBtn = makeSeg("assy", "Assembly");
    kindSeg.append(fabBtn, assyBtn);

    const makeSelect = (opts, label, val, onChange) => {
      const s = el("select", null, "ui-field");
      s.setAttribute("aria-label", label);
      for (const [v, l] of opts) s.add(new Option(l, v));
      s.value = val;
      s.onchange = () => onChange(s.value);
      return s;
    };
    const sideSel = makeSelect([["Bottom", "Prefer Bottom"], ["Top", "Prefer Top"]], "Preferred probe side", state.side, v => { state.side = v; });
    const filterSel = makeSelect([["all", "All nets"], ["missing", "Uncovered"], ["covered", "Covered"], ["fail", "Violations"]], "Filter coverage", state.filter, v => { state.filter = v; paint(); });

    const searchInput = el("input", null, "ui-field");
    searchInput.type = "search";
    searchInput.placeholder = "Filter nets";
    searchInput.setAttribute("aria-label", "Filter nets");
    searchInput.oninput = () => { state.query = searchInput.value.trim().toLowerCase(); paint(); };
    const searchWrap = G.WaffleUI?.searchField ? G.WaffleUI.searchField(searchInput, {cls: "tpm-search"}) : searchInput;

    const toolbar = el("div", null, "ui-toolbar tpm-toolbar");
    toolbar.setAttribute("data-wrap", "");
    toolbar.append(kindSeg, sideSel, filterSel, searchWrap);

    const wrap = el("div", null, "ui-manager-table-wrap tpm-table-wrap");
    const table = el("table", null, "ui-table tpm-table");
    const thead = el("thead"), tbody = el("tbody"), hr = el("tr");
    for (const [h, num] of [["Net"], ["Status"], ["Assigned"], ["Side"], ["Candidates", true], ["Action"]]) {
      const th = el("th", h, num ? "is-number" : null);
      th.scope = "col";
      hr.append(th);
    }
    thead.append(hr);
    table.append(thead, tbody);
    wrap.append(table);

    const setStatus = (msg, tone) => {
      summary.textContent = msg;
      if (tone) summary.dataset.tone = tone;
      else delete summary.dataset.tone;
    };

    const runEdit = (label, fn) => {
      try {
        const doc = board();
        let touched = [], msg = "";
        // Pass a thunk so `touched` is read AFTER `fn(doc)` populates it, and scope to `doc.id`.
        const ok = (ctx.edit || host?.edit)(() => {
          const out = fn(doc);
          touched = out.touched || [];
          msg = out.msg || label;
        }, label, () => [{doc, items: touched}], {documents: [doc.id]});
        if (ok === false) { setStatus("This board is read-only.", "warning"); return; }
        paint();
        if (msg) setStatus(msg);
      } catch (e) { setStatus(e.message, "danger"); }
    };

    const footer = el("div", null, "ui-dialog-actions tpm-footer");
    const btn = (label, fn, variant = "secondary") => {
      const b = el("button", label, "ui-button");
      b.type = "button";
      b.dataset.variant = variant;
      b.onclick = fn;
      return b;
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
            (res.skipped.length ? " (" + res.skipped.length + " skipped)." : ".")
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
        await (ctx.exportFile || host?.exportFile)(name, csv(rep));
        setStatus("Exported " + name);
      } catch (e) { setStatus(e.message, "danger"); }
    });

    const doneBtn = btn("Close", () => d.close());
    footer.append(summary, csvBtn, clearBtn, doneBtn, autoBtn);

    d.append(title, toolbar, wrap, footer);

    function paint() {
      fabBtn.setAttribute("aria-checked", String(state.kind === "fab"));
      fabBtn.setAttribute("aria-pressed", String(state.kind === "fab"));
      assyBtn.setAttribute("aria-checked", String(state.kind === "assy"));
      assyBtn.setAttribute("aria-pressed", String(state.kind === "assy"));
      autoBtn.textContent = state.selected.size ? "Auto-Assign Selected" : "Auto-Assign";
      clearBtn.textContent = state.selected.size ? "Clear Selected" : "Clear All";

      const doc = board();
      const rep = analyze(doc, defs(), R().effective(doc, project()), {project: project()});
      const cov = state.kind === "assy" ? rep.summary.assyCovered : rep.summary.fabCovered;
      const pct = state.kind === "assy" ? rep.summary.assyPercent : rep.summary.fabPercent;
      setStatus(cov + " of " + rep.summary.totalNets + " nets covered (" + pct + "%)" +
        (rep.summary.violations ? " · " + rep.summary.violations + " issue" + (rep.summary.violations === 1 ? "" : "s") : ""));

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
        const isSel = state.selected.has(row.net);
        if (isSel) tr.setAttribute("aria-selected", "true");
        const list = state.kind === "assy" ? row.assy : row.fab;
        const tdStatus = el("td");
        const badge = el("span", row.issues.length ? "Issue" : list.length ? "Covered" : "Uncovered", "ui-badge");
        badge.dataset.tone = row.issues.length ? "danger" : list.length ? "success" : "warning";
        if (row.issues.length) badge.title = row.issues.join("; ");
        tdStatus.append(badge);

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

        tr.append(
          el("td", row.net),
          tdStatus,
          el("td", list.length ? list.map(t => t.label).join(", ") : "—"),
          el("td", list.length ? [...new Set(list.map(t => t.side))].join(", ") : "—"),
          el("td", String(row.candidateCount), "is-number"),
          tdAct
        );
        tr.onclick = ev => {
          if (ev.metaKey || ev.ctrlKey) {
            state.selected.has(row.net) ? state.selected.delete(row.net) : state.selected.add(row.net);
          } else if (state.selected.size === 1 && state.selected.has(row.net)) {
            state.selected.clear();
          } else {
            state.selected = new Set([row.net]);
          }
          if (host) {
            if (host.currentId?.() !== boardId) host.selectDocument?.(boardId);
            host.setHighlight?.(state.selected.has(row.net) ? row.net : "");
            const first = list[0] || row.candidates[0];
            if (first?.at) host.centerOn?.(first.at);
          }
          paint();
        };
        tbody.append(tr);
      }
      if (!rows.length) {
        const empty = el("tr"), td = el("td", "No matching nets.", "ui-empty");
        td.colSpan = 6;
        empty.append(td);
        tbody.append(empty);
      }
    }

    const offs = [
      host?.on?.("change", () => { if (d.isConnected) paint(); }),
      host?.on?.("replace", () => { if (d.isConnected) d.close(); })
    ];
    d.addEventListener("close", () => { offs.forEach(f => f?.()); if (openDialog === d) openDialog = null; d.remove(); });
    document.body.append(d);
    openDialog = d;
    if (G.WaffleShell?.openDialog) G.WaffleShell.openDialog(d, {actions: footer, initialFocus: searchInput, defaultAction: false});
    else { G.WaffleShell?.adoptDialog?.(d, {actions: footer, initialFocus: searchInput}); d.showModal(); }
    paint();
    return d;
  }

  if (G.WaffleNavCommon?.ready && typeof document !== "undefined") {
    G.WaffleNavCommon.ready(h => h.registerAction("testpoint-manager", () => open({
      project: h.project(), doc: h.doc(), defs: h.defs(), info: h.info, edit: h.edit, exportFile: h.exportFile
    })));
  }

  return Object.freeze({analyze, autoAssign, clear, csv, headless, open});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleTestpointManager;
