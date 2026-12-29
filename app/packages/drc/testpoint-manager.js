"use strict";
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
if (!globalThis.WaffleMoreRules && typeof require === "function") require("./more-rules.js");
// Testpoint Manager (Tools › Testpoint manager…):
// Reuses WaffleMoreRules testpoint collection/eligibility for per-net fabrication
// and assembly coverage, scoped rule validation, single-edit auto-assignment/clearing,
// CSV reporting, and a UI dialog built on WaffleUIKit / WaffleShell.openDialog.
globalThis.WaffleTestpointManager = (() => {
  const G = globalThis;
  const fail = m => { throw Error(m); };
  const R = () => G.WaffleRules || fail("Design rules (rules.js) are not loaded.");
  const MR = () => G.WaffleMoreRules || fail("More rules (more-rules.js) are not loaded.");
  const EPS = () => R().kit?.EPS ?? 1e-5;
  const r4 = v => typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const VALID_SIDES = new Set(["Top", "Bottom", "Both"]);
  const sidesOf = tag => tag === "Both" ? ["Top", "Bottom"] : tag ? [tag] : [];
  const compiledFor = (doc, defs, rules, opts) => R().compiled(doc, {rules: rules ?? R().effective(doc, opts?.project), defs, project: opts?.project});
  const styleRuleFor = (compiled, type, cand, side) => compiled.first(type, MR().tpSubject(cand, side));
  const usageRuleFor = (compiled, type, net) => compiled.first(type, {kind: "net", name: net, net, span: [0, 127]});
  const sideAllowed = (side, usage, allowTop = true, allowBottom = true) =>
    side === "Top" ? allowTop && usage?.allowTop !== false : allowBottom && usage?.allowBottom !== false;

  function analyze(doc, defs, rules, opts = {}) {
    if (doc?.kind !== "pcb") fail("Open a PCB layout to manage testpoints.");
    const {byNet, probes} = MR().collectTestpoints(doc, defs);
    const compiled = compiledFor(doc, defs, rules, opts), eps = EPS();

    const assyBySide = {Top: [], Bottom: []}, spacingIssues = new Map();
    for (const c of probes) {
      for (const s of sidesOf(c.assy)) assyBySide[s].push({net: c.net, c, clearance: styleRuleFor(compiled, "assemblyTestpoint", c, s)?.clearance || 0});
    }
    const pairsFn = R().kit?.pairs;
    for (const side of ["Top", "Bottom"]) {
      const list = assyBySide[side];
      if (list.length < 2) continue;
      let reach = 0;
      for (let i = 0; i < list.length; i++) if (list[i].clearance > reach) reach = list[i].clearance;
      if (!(reach > eps)) continue;
      const hits = [];
      const checkPair = (a, b, i, j) => {
        const req = Math.max(a.clearance, b.clearance);
        if (req > eps && dist(a.c.at, b.c.at) + eps < compiled.least(req)) hits.push([i, j, a, b, req]);
      };
      if (pairsFn && list.length > 16) {
        const pts = list.map(x => ({...x, box: [x.c.at[0], x.c.at[1], x.c.at[0], x.c.at[1]]}));
        pairsFn(pts, reach, checkPair);
        hits.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
      } else {
        for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) checkPair(list[i], list[j], i, j);
      }
      for (let k = 0; k < hits.length; k++) {
        const [, , a, b, req] = hits[k];
        for (const x of [a, b]) if (x.net) {
          const arr = spacingIssues.get(x.net) || [];
          arr.push(["Assy TP " + x.c.label + " (" + side + ") closer than ", req, " to another probe"]);
          spacingIssues.set(x.net, arr);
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
          let anyOkSide = false;
          for (const s of sidesOf(c[prop])) {
            if (s === "Top") top++; else if (s === "Bottom") bottom++;
            const sr = styleRuleFor(compiled, styleType, c, s);
            if (!c.sides.includes(s) || (sr && !MR().sideEligible(c, s, sr, compiled))) issues.push(tagLabel + " TP " + c.label + " (" + s + ") violates style rule");
            if (c.sides.includes(s) && sideAllowed(s, usage)) anyOkSide = true;
          }
          if (anyOkSide) valid++;
        }
        if (usage?.singleSided && top > 0 && bottom > 0) issues.push(tagLabel + " testpoints must be on one side");
        return valid;
      };

      const fabOk = checkKind(e.fab, "fab", "fabricationTestpoint", fabUsage, "Fab") >= fabNeed;
      const assyOk = checkKind(e.assy, "assy", "assemblyTestpoint", assyUsage, "Assy") >= assyNeed;
      if (fabOk) fabCovered++;
      if (assyOk) assyCovered++;
      if (fabUsage?.required && !fabOk) issues.push("Missing fabrication testpoint");
      if (assyUsage?.required && !assyOk) issues.push("Missing assembly testpoint");
      Waffle.units.record(issues, ...issues.keys());
      violations += issues.length;

      const proj = (c, side) => ({itemId: c.itemId, pin: c.pin, kind: c.kind, label: c.label, side, at: c.at, diameter: c.diameter, drill: c.drill});
      nets.push({
        net: name, fab: e.fab.map(c => proj(c, c.fab)), assy: e.assy.map(c => proj(c, c.assy)),
        candidates: e.candidates.map(c => ({itemId: c.itemId, pin: c.pin, kind: c.kind, label: c.label, sides: c.sides, at: c.at, diameter: c.diameter, drill: c.drill, fab: c.fab, assy: c.assy, isDedicatedTP: c.isDedicatedTP})),
        fabCount: e.fab.length, assyCount: e.assy.length, candidateCount: e.candidates.length,
        status: issues.length ? "fail" : (fabOk || assyOk) ? "pass" : "missing", issues
      });
    }

    const totalNets = nets.length;
    return {
      nets,
      summary: {
        totalNets, fabCovered, assyCovered, violations,
        fabPercent: totalNets ? Math.round((fabCovered / totalNets) * 1000) / 10 : 100,
        assyPercent: totalNets ? Math.round((assyCovered / totalNets) * 1000) / 10 : 100
      }
    };
  }

  // Where a kind is kept: on a via or a free pad, and per pin on a part.
  const FIELDS = {fab: ["fabTestpoint", "padFabTestpoints"], assy: ["assyTestpoint", "padAssyTestpoints"]};
  // The assignments of a kind and which are locked: what Clear all asks about.
  const assignments = (doc, kind) => doc.items.filter(i => FIELDS[kind].some(f => i[f])).map(i => [i.id, Waffle.locks.is(i), ...FIELDS[kind].map(f => i[f])]);

  function applyAssignment(cand, kind, side) {
    if (side != null && !VALID_SIDES.has(side)) fail("Testpoint side must be Top, Bottom, Both, or null.");
    const [field, mapField] = FIELDS[kind === "assy" ? "assy" : "fab"];
    if (cand.kind === "via" || cand.kind === "pad") {
      if (side) cand.item[field] = side; else delete cand.item[field];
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
    const preferSide = opts.side || "Bottom", allowTop = opts.allowTop !== false, allowBottom = opts.allowBottom !== false;
    const minSpacing = Number.isFinite(opts.clearance) ? opts.clearance : 0, onlyNets = opts.nets ? new Set(opts.nets) : null;
    const {byNet, probes} = MR().collectTestpoints(doc, defs), compiled = compiledFor(doc, defs, rules, opts), eps = EPS();

    const makePlacedIndex = () => {
      const spatial = G.WaffleSpatial.create([], p => p.box, 4);
      let maxClr = 0, count = 0;
      return {
        add(at, clearance) {
          const c = Math.max(0, clearance || 0);
          spatial.insert({at, clearance: c, box: [at[0] - c, at[1] - c, at[0] + c, at[1] + c]}, count++);
          if (c > maxClr) maxClr = c;
        },
        conflicts(at, reqSpacing) {
          const r = Math.max(0, reqSpacing || 0);
          if (!(Math.max(r, maxClr) > eps) || !count) return false;
          const near = spatial.query([at[0] - r, at[1] - r, at[0] + r, at[1] + r]);
          for (let i = 0; i < near.length; i++) {
            const p = near[i], req = Math.max(r, p.clearance);
            if (req > eps && dist(at, p.at) + eps < req) return true;
          }
          return false;
        }
      };
    };
    const placed = {Top: makePlacedIndex(), Bottom: makePlacedIndex()};
    for (const c of probes) {
      for (const s of sidesOf(c[kind])) placed[s].add(c.at, Math.max(minSpacing, styleRuleFor(compiled, styleType, c, s)?.clearance || 0));
    }
    const sideOrder = preferSide === "Top" ? ["Top", "Bottom"] : ["Bottom", "Top"];
    const score = (c, side) =>
      (c.isDedicatedTP ? 1000 : c.kind === "pad" ? 500 : c.kind === "via" ? 400 : c.drill > 0 ? 300 : 100) +
      (side === preferSide ? 50 : 0) + Math.min(20, (MR().landSizeOnSide(c, side) ?? c.diameter ?? 0) * 10);

    const touchedSet = new Set(), skipped = [], locked = new Set();
    let assigned = 0;
    for (const name of [...byNet.keys()].sort((a, b) => a.localeCompare(b, undefined, {numeric: true}))) {
      if (onlyNets && !onlyNets.has(name)) continue;
      const e = byNet.get(name), usage = usageRuleFor(compiled, usageType, name), minNeed = opts.minCount ?? usage?.minCount ?? 1;
      let have = 0, lockedSide = null;
      for (const c of e[kind]) {
        const validSide = sidesOf(c[kind]).find(s => sideAllowed(s, usage, allowTop, allowBottom) && MR().sideEligible(c, s, styleRuleFor(compiled, styleType, c, s)));
        if (validSide) { have++; if (usage?.singleSided && !lockedSide) lockedSide = validSide; }
      }
      if (have >= minNeed) continue;

      const allowedSides = sideOrder.filter(s => (!lockedSide || s === lockedSide) && sideAllowed(s, usage, allowTop, allowBottom));
      const options = [];
      for (const c of e.candidates) {
        if (c[kind]) continue;
        if (Waffle.locks.is(c.item)) { locked.add(c.item); continue; }
        for (const side of allowedSides) {
          const sr = styleRuleFor(compiled, styleType, c, side);
          if (MR().sideEligible(c, side, sr)) options.push({c, side, reqSpacing: Math.max(minSpacing, sr?.clearance || 0), score: score(c, side)});
        }
      }
      options.sort((a, b) => b.score - a.score);

      const usedCand = new Set();
      for (const opt of options) {
        if (have >= minNeed) break;
        if (usedCand.has(opt.c) || (usage?.singleSided && lockedSide && opt.side !== lockedSide)) continue;
        if (placed[opt.side].conflicts(opt.c.at, opt.reqSpacing)) continue;
        touchedSet.add(applyAssignment(opt.c, kind, opt.side));
        placed[opt.side].add(opt.c.at, opt.reqSpacing);
        if (usage?.singleSided && !lockedSide) lockedSide = opt.side;
        usedCand.add(opt.c); have++; assigned++;
      }
      if (have < minNeed) skipped.push(name);
    }

    const touched = [...touchedSet];
    return {kind, assigned, skipped, locked: locked.size, touched, touchedIds: touched.map(i => i.id), report: analyze(doc, defs, rules, opts)};
  }

  function clear(doc, opts = {}) {
    if (doc?.kind !== "pcb") fail("Open a PCB layout to clear testpoints.");
    const kind = opts.kind || "both", onlyNets = opts.nets ? new Set(opts.nets) : null, touched = [];
    let cleared = 0, locked = 0;
    for (const item of doc.items || []) {
      const keep = Waffle.locks.is(item);
      let hit = false;
      if (item.kind === "via" || item.kind === "pad") {
        if (onlyNets && !onlyNets.has(item.net)) continue;
        for (const [k, [f]] of Object.entries(FIELDS)) {
          if ((kind !== "both" && kind !== k) || !item[f]) continue;
          if (keep) locked++; else { delete item[f]; hit = true; cleared++; }
        }
      } else if (item.kind === "part") {
        for (const [k, [, mapField]] of Object.entries(FIELDS)) {
          if ((kind !== "both" && kind !== k) || !item[mapField]) continue;
          for (const pin of Object.keys(item[mapField])) {
            if (onlyNets && !onlyNets.has(item.pinNets?.[pin])) continue;
            if (keep) locked++; else { delete item[mapField][pin]; hit = true; cleared++; }
          }
          if (!keep && !Object.keys(item[mapField]).length) delete item[mapField];
        }
      }
      if (hit) touched.push(item);
    }
    return {cleared, locked, touched, touchedIds: touched.map(i => i.id)};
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
        for (const tp of list || []) lines.push([row.net, label, tp.label, tp.side, tp.at[0], tp.at[1], tp.diameter, tp.drill].map(csvCell).join(","));
      }
    }
    return lines.join("\r\n") + "\r\n";
  }

  // ------------------------------------------------------------------ UI (WaffleUIKit + WaffleShell.openDialog)
  let openDialog = null;
  function open(ctx) {
    const host = G.WaffleNavHost;
    if (openDialog?.open) { openDialog.querySelector(".tpm-search input, .tpm-search")?.focus(); return openDialog; }
    const project = () => host?.project?.() || ctx.project;
    const board0 = Waffle.currentBoard(project(), ctx.doc);
    if (!board0) { ctx.info?.("Open a PCB layout to manage testpoints."); return null; }
    const boardId = board0.id, board = () => project().documents.find(d => d.id === boardId) || board0;
    const defs = () => host?.defs?.() || ctx.defs, el = (tag, text, cls) => G.WaffleNavCommon.el(tag, text, cls);
    const state = {kind: "fab", side: "Bottom", filter: "all", query: "", selected: new Set()};

    let d = null;
    const summary = G.WaffleUI.statusLine(""), summaryText = summary.querySelector(".ui-status-text");
    summary.classList.add("tpm-summary");

    const kindSeg = el("div", null, "ui-segmented");
    kindSeg.setAttribute("role", "radiogroup"); kindSeg.setAttribute("aria-label", "Testpoint type");
    const makeSeg = (val, lbl) => {
      const b = el("button", lbl, "ui-segment"); b.type = "button"; b.setAttribute("role", "radio");
      b.onclick = () => { state.kind = val; paint(); };
      return b;
    };
    const fabBtn = makeSeg("fab", "Fabrication"), assyBtn = makeSeg("assy", "Assembly");
    kindSeg.append(fabBtn, assyBtn);

    const makeSelect = (opts, label, val, onChange) => {
      const s = el("select", null, "ui-field"); s.setAttribute("aria-label", label);
      for (const [v, l] of opts) { const o = el("option", l); o.value = v; s.append(o); }
      s.value = val; s.onchange = () => onChange(s.value);
      return s;
    };
    const sideSel = makeSelect([["Bottom", "Prefer bottom"], ["Top", "Prefer top"]], "Preferred probe side", state.side, v => { state.side = v; });
    const filterSel = makeSelect([["all", "All nets"], ["missing", "Uncovered"], ["covered", "Covered"], ["fail", "Violations"]], "Filter coverage", state.filter, v => { state.filter = v; paint(); });

    const searchInput = el("input", null, "ui-field");
    searchInput.type = "search"; searchInput.placeholder = "Filter nets"; searchInput.setAttribute("aria-label", "Filter nets");
    let searchTimer = 0;
    searchInput.oninput = () => {
      state.query = searchInput.value;
      clearTimeout(searchTimer);
      if (G.WaffleQueryFilter?.looksLikeQuery?.(state.query)) searchTimer = setTimeout(paint, 90);
      else paint();
    };
    const searchWrap = G.WaffleUI?.searchField ? G.WaffleUI.searchField(searchInput, {cls: "tpm-search"}) : searchInput;
    const disposeQF = G.WaffleLazy?.queryFilter?.(searchInput, {domain: "nets", project, doc: board, onReady: () => paint(), onAccept: () => { state.query = searchInput.value; paint(); }});

    // The table is the banded body's whole content, flush; a row's Assign or Clear ends it, always shown.
    const table = el("table", null, "ui-table tpm-table");
    const thead = el("thead"), tbody = el("tbody"), hr = el("tr");
    for (const [h, num] of [["Net"], ["Status"], ["Assigned"], ["Side"], ["Candidates", true], [""]]) {
      const th = el("th", h, num ? "is-number" : null); th.scope = "col"; hr.append(th);
    }
    hr.lastChild.setAttribute("aria-label", "Action");
    thead.append(hr); table.append(thead, tbody);

    const setStatus = (msg, tone) => { summaryText.textContent = summary.title = msg; if (tone) summary.dataset.tone = tone; else delete summary.dataset.tone; };
    let paintedDuringEdit = false;
    const runEdit = (label, fn) => {
      try {
        const doc = board();
        let touched = [], msg = "";
        paintedDuringEdit = false;
        const ok = (ctx.edit || host?.edit)(() => { const out = fn(doc); touched = out.touched || []; msg = out.msg || label; }, label, () => [{doc, items: touched}], {documents: [doc.id]});
        if (ok === false) { setStatus("This board is read-only.", "warning"); return; }
        if (!paintedDuringEdit) paint(true);
        else cachedRep = null;
        if (msg) setStatus(msg);
      } catch (e) { setStatus(e.message, "danger"); }
    };

    const btn = (label, fn, variant = "secondary", size) => G.WaffleUI.nativeButton(label, null, null, null, {variant, size, run: fn});
    const autoRun = () => runEdit("Auto-assign testpoints", doc => {
      const res = autoAssign(doc, defs(), R().effective(doc, project()), {project: project(), kind: state.kind, side: state.side, nets: state.selected.size ? [...state.selected] : undefined});
      return {touched: res.touched, msg: "Assigned " + res.assigned + " " + (state.kind === "assy" ? "assembly" : "fabrication") + " testpoint" + (res.assigned === 1 ? "" : "s") + (res.skipped.length ? " (" + res.skipped.length + " skipped)" : "") + Waffle.locks.kept(res.locked) + "."};
    });
    // Export CSV… and Clear all are the footer's utilities, after the table in tab order (as main's footer had them), so
    // Tab from the filter reaches a row's own Assign or Clear first; Export CSV… comes before Clear all.
    const clearText = res => "Cleared " + res.cleared + " testpoint assignment" + (res.cleared === 1 ? "" : "s") + Waffle.locks.kept(res.locked) + ".";
    const clearAll = {label: "Clear all", role: "utility", run: async () => {
      const {kind, selected} = state, nets = selected.size ? [...selected] : undefined;
      if (!nets) {
        const unchanged = G.WaffleProjectSession.holdValue(() => assignments(board(), kind));
        if (!await G.WaffleShell.confirm("This clears assignments on every net, including filtered-out nets. Locked items keep their assignments.",
          {title: "Clear all " + (kind === "fab" ? "fabrication" : "assembly") + " testpoints?", confirmLabel: "Clear all", danger: true}) || !d.open) return false;
        if (!unchanged()) { setStatus("The board changed. Review the assignments and try again.", "warning"); return false; }
      }
      runEdit("Clear testpoints", doc => {
        const res = clear(doc, {kind, nets});
        return {touched: res.touched, msg: clearText(res)};
      });
      return false;
    }};
    const exportCsv = {label: "Export CSV…", role: "utility", run: async () => {
      paint();
      try {
        const doc = board(), name = (doc.name || "Board").replace(/[\\/:*?"<>|]/g, "-") + "-testpoints.csv";
        if (await (ctx.exportFile || host?.exportFile)(name, csv(analyze(doc, defs(), R().effective(doc, project()), {project: project()}))) !== false) setStatus("Exported " + name);
      } catch (e) { setStatus(e.message, "danger"); }
      return false;
    }};
    // Enter in the filter keeps to the filter, as on main: Auto-assign is no default action.
    const auto = {label: "Auto-assign", role: "primary", default: false, run: () => { autoRun(); return false; }};

    let cachedRep = null, cachedDoc = null, cachedRev = null, cachedLen = -1;
    function getReport(doc) {
      const rev = host?.revision?.() ?? null, len = doc?.items?.length ?? -1;
      if (cachedRep && cachedDoc === doc && ((rev != null && cachedRev === rev) || (rev == null && cachedLen === len))) return cachedRep;
      cachedDoc = doc; cachedRev = rev; cachedLen = len;
      return cachedRep = analyze(doc, defs(), R().effective(doc, project()), {project: project()});
    }
    const paint = forceAnalyze => { G.WaffleUIKit.keepFocus(tbody, () => draw(forceAnalyze)); };
    function draw(forceAnalyze) {
      if (forceAnalyze) cachedRep = null;
      paintedDuringEdit = true;
      fabBtn.setAttribute("aria-checked", String(state.kind === "fab")); fabBtn.tabIndex = state.kind === "fab" ? 0 : -1;
      assyBtn.setAttribute("aria-checked", String(state.kind === "assy")); assyBtn.tabIndex = state.kind === "assy" ? 0 : -1;
      auto.button.textContent = state.selected.size ? "Auto-assign selected" : "Auto-assign";
      clearAll.button.textContent = state.selected.size ? "Clear selected" : "Clear all";

      const doc = board(), rep = getReport(doc);
      const cov = state.kind === "assy" ? rep.summary.assyCovered : rep.summary.fabCovered;
      const pct = state.kind === "assy" ? rep.summary.assyPercent : rep.summary.fabPercent;
      setStatus(cov + " of " + WaffleI18n.plural(rep.summary.totalNets, "net") + " covered (" + pct + "\u00a0%)" + (rep.summary.violations ? " · " + rep.summary.violations + " issue" + (rep.summary.violations === 1 ? "" : "s") : ""));

      const rawQ = String(state.query || "").trim(), q = rawQ.toLowerCase();
      const qf = rawQ ? G.WaffleQueryFilter?.compile?.(rawQ, project(), doc, {defs: defs(), domain: "nets"}) : null;
      const useQuery = !!(qf && (qf.mode === "query" || qf.mode === "error"));
      const rows = rep.nets.filter(row => {
        if (rawQ && (useQuery ? !qf.matchesNet(row.net) : !row.net.toLowerCase().includes(q))) return false;
        const list = state.kind === "assy" ? row.assy : row.fab;
        return state.filter === "missing" ? !list.length : state.filter === "covered" ? !!list.length : state.filter === "fail" ? !!row.issues.length : true;
      });

      tbody.replaceChildren();
      for (const row of rows) {
        const tr = el("tr"), list = state.kind === "assy" ? row.assy : row.fab;
        tr.dataset.key = row.net;
        if (state.selected.has(row.net)) tr.setAttribute("aria-selected", "true");
        const tdStatus = el("td"), badge = el("span", row.issues.length ? "Issue" : list.length ? "Covered" : "Uncovered", "ui-badge");
        badge.dataset.tone = row.issues.length ? "danger" : list.length ? "success" : "warning";
        if (row.issues.length) badge.title = row.issues.map((_, i) => Waffle.units.told(row.issues, i, host?.units?.())).join("; ");
        tdStatus.append(badge);

        const tdAct = el("td"), acts = el("span", null, "ui-row-actions"), actBtn = btn(list.length ? "Clear" : "Assign", ev => {
          ev.stopPropagation();
          runEdit((list.length ? "Clear" : "Assign") + " testpoint on " + row.net, doc2 => {
            if (list.length) {
              const res = clear(doc2, {kind: state.kind, nets: [row.net]});
              return {touched: res.touched, msg: res.locked ? clearText(res) : "Cleared testpoint on " + row.net + "."};
            }
            const res = autoAssign(doc2, defs(), R().effective(doc2, project()), {project: project(), kind: state.kind, side: state.side, nets: [row.net]});
            return {touched: res.touched, msg: res.assigned ? "Assigned testpoint on " + row.net + "." : "No eligible candidate on " + row.net + Waffle.locks.kept(res.locked) + "."};
          });
        }, "secondary", "sm");
        actBtn.disabled = !list.length && !row.candidateCount;
        actBtn.setAttribute("aria-label", list.length ? "Clear testpoint on " + row.net : "Assign testpoint to " + row.net);
        acts.append(actBtn); tdAct.append(acts);

        tr.append(
          el("td", row.net), tdStatus,
          el("td", list.length ? list.map(t => t.label).join(", ") : "—"),
          el("td", list.length ? [...new Set(list.map(t => t.side))].join(", ") : "—"),
          el("td", String(row.candidateCount), "is-number"), tdAct
        );
        tr.onclick = ev => {
          if (ev.metaKey || ev.ctrlKey) state.selected.has(row.net) ? state.selected.delete(row.net) : state.selected.add(row.net);
          else if (state.selected.size === 1 && state.selected.has(row.net)) state.selected.clear();
          else state.selected = new Set([row.net]);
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
      if (!rows.length) { const empty = el("tr"), td = el("td", "No matching nets.", "ui-empty"); td.colSpan = 6; empty.append(td); tbody.append(empty); }
    }

    // An edit that removes the board closes the manager.
    const off = host?.on?.("change", () => { if (!d?.isConnected) return; if (project().documents.some(x => x.id === boardId)) paint(); else d.close(); });
    d = G.WaffleShell.dialog({title: "Testpoint manager", className: "tpm-dialog", size: "large", initialFocus: searchInput,
      toolbar: [kindSeg, sideSel, filterSel, searchWrap], body: [table], status: summary,
      actions: [exportCsv, clearAll, {label: "Close", role: "dismiss"}, auto]});
    d.addEventListener("close", () => { clearTimeout(searchTimer); disposeQF?.(); off?.(); if (openDialog === d) openDialog = null; });
    openDialog = d;
    paint();
    return d;
  }

  if (G.WaffleNavCommon?.ready && typeof document !== "undefined") {
    G.WaffleNavCommon.ready(h => h.registerAction("testpoint-manager", () => open({project: h.project(), doc: h.doc(), defs: h.defs(), info: h.info, edit: h.edit, exportFile: h.exportFile})));
  }
  return Object.freeze({analyze, autoAssign, clear, csv, open});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleTestpointManager;
