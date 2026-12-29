"use strict";
// Release, Build Numbers, Releases list, and Compare Builds dialogs for the Assembly tab.
// Loaded alongside assembly-dialogs.js in WaffleAssemblyDialogs.
globalThis.WaffleAssemblyReleaseDialog = (() => {
  const G = globalThis, K = G.WaffleUIKit, Rows = G.WaffleAssemblyRows, PS = G.WaffleProjectSession, I = G.WaffleI18n;
  const t = I.define({
    "assembly.rel.cancel": "Cancel",
    "assembly.rel.close": "Close",
    "assembly.rel.apply": "Apply",
    "assembly.rel.release": "Release",
    "assembly.rel.releases": "Releases",
    "assembly.rel.compare": "Compare releases",
    "assembly.rel.build_numbers": "Build numbers",
    "assembly.rel.build_note": "Choose how many products of each variant to count.",
    "assembly.rel.release_first": "Release first",
    "assembly.rel.checks": "Checks",
    "assembly.rel.passed_checks": "Passed checks",
    "assembly.rel.build": "Build",
    "assembly.rel.whole": "Whole product",
    "assembly.rel.revision": "Revision",
    "assembly.rel.ready": "Ready to release.",
    "assembly.rel.release_done": "Released {name}.",
    "assembly.rel.check_again": "Check again",
    "assembly.rel.compare_btn": "Compare…",
    "assembly.rel.open_name": "Open {name}",
    "assembly.rel.locate_btn": "Locate…",
    "assembly.rel.show": "Show",
    "assembly.rel.pass_reason": "Pass with a reason…",
    "assembly.rel.reason": "Reason",
    "assembly.rel.reason_ph": "Reason to pass / waive…",
    "assembly.rel.reason_for": "Reason for {label}",
    "assembly.rel.also_base": "Also build the base design",
    "assembly.rel.products": "Products",
    "assembly.rel.variant_products": "{name} products",
    "assembly.rel.build_total": "{products}, {orders}",
    "assembly.rel.freeze_rev": "Release revision {letter} with this build",
    "assembly.rel.takes_rev": "Takes Rev {letter}",
    "assembly.rel.rev_label": "Rev {letter}",
    "assembly.rel.children_ref": "Children are referenced, not included.",
    "assembly.rel.no_children": "No child projects.",
    "assembly.rel.checking": "Checking…",
    "assembly.rel.choose_one": "Choose at least one product to build.",
    "assembly.rel.release_rev": "Release Rev {letter}",
    "assembly.rel.two_releases": "At least two assembly releases are needed to compare.",
    "assembly.rel.from": "From",
    "assembly.rel.to": "To",
    "assembly.rel.from_release": "From release",
    "assembly.rel.to_release": "To release",
    "assembly.rel.variant": "Variant",
    "assembly.rel.all_variants": "All variants",
    "assembly.rel.changed": "Changed",
    "assembly.rel.col_item": "Item",
    "assembly.rel.col_before": "Before",
    "assembly.rel.col_after": "After",
    "assembly.rel.col_where": "Where",
    "assembly.rel.col_variants": "Variants",
    "assembly.rel.no_diffs": "No differences.",
    "assembly.rel.quantities": "Quantities",
    "assembly.rel.col_release": "Release",
    "assembly.rel.col_date": "Date",
    "assembly.rel.no_releases": "No assembly releases recorded yet.",
    "assembly.rel.matches_children": "{name} matches the current children.",
    "assembly.rel.differs_children": "{name} differs ({count})."
  });

  const plural = (n, one, many) => I.plural(n, one, many);
  const small = (label, opts = {}) => K.button(label, {size: "sm", variant: "quiet", ...opts});
  const metaOf = (...kids) => {
    const list = kids.filter(Boolean);
    if (!list.length) return null;
    const span = K.el("span", "ui-row-meta");
    list.forEach((k, i) => { if (i) span.append(typeof k === "string" && typeof list[i - 1] === "string" ? " · " : " "); span.append(k); });
    return span;
  };
  async function runChecked(d, fn) {
    const report = msg => d?.update?.({status: K.statusLine(msg, {tone: "danger"})});
    try { return await fn(); }
    catch (err) {
      if (err?.name === "AbortError" || err?.cancelled) return false;
      report(err?.message || String(err));
      return false;
    }
  }

  const STEP_TEXT = {
    never: () => "Has no released revision. Release it in its own window.",
    changed: s => `Changed since Rev ${s.letter}. Release it in its own window.`,
    merged: s => `Rev ${s.letter} changed by a merge. Start a new revision.`,
    waits: s => `After ${(s.after || []).join(", ")}.`,
    unreleased: s => `Rev ${s.letter} is a draft, not released.`,
    unpinned: s => `Rev ${s.letter} does not pin ${(s.after || []).join(", ")}. It needs a new revision.`,
    unread: s => s.text || "Could not be read."
  };

  function seedCounts(tab, product0) {
    const vs = G.Waffle.variants.list(product0), hasVs = vs.length > 0, counts = new Map();
    if (hasVs) {
      const cur = Array.isArray(tab.state.build) ? tab.state.build : vs.map(v => ({variant: v.id, quantity: 1}));
      for (const v of vs) counts.set(v.id, cur.find(b => b.variant === v.id)?.quantity ?? 1);
      counts.set(null, cur.find(b => b.variant === null)?.quantity ?? 0);
    } else counts.set(null, typeof tab.state.build === "number" ? tab.state.build : 1);
    return {vs, hasVs, counts};
  }

  function buildFromCounts(vs, hasVs, counts, includeBase) {
    if (!hasVs) return Math.max(1, counts.get(null) || 1);
    return [
      ...vs.filter(v => (counts.get(v.id) || 0) > 0).map(v => ({variant: v.id, quantity: counts.get(v.id)})),
      ...(includeBase ? [{variant: null, quantity: Math.max(1, counts.get(null) || 1)}] : [])
    ];
  }

  /** Lightweight build-numbers dialog for Quantities -> Change numbers… (never opens Release or runs release-gate clearance). */
  async function changeBuildNumbers(tab) {
    const product0 = tab.host.project(), {vs, hasVs, counts} = seedCounts(tab, product0);
    let includeBase = hasVs && (counts.get(null) || 0) > 0, saved = false;
    const grid = K.el("div", "asm-build-grid");
    if (hasVs) {
      for (const v of vs) {
        const st = K.stepper({value: counts.get(v.id) || 0, min: 0, max: Rows.LIMIT.quantity, label: t("assembly.rel.variant_products", {name: v.name}), onChange: raw => {
          const n = Number(raw); if (Number.isFinite(n)) counts.set(v.id, Math.max(0, Math.floor(n)));
        }});
        if (st.input) st.input.dataset.key = "qty-build:" + v.id;
        grid.append(K.el("span", null, v.name), st);
      }
    } else {
      const st = K.stepper({value: counts.get(null) || 1, min: 1, max: Rows.LIMIT.quantity, label: t("assembly.rel.products"), onChange: raw => {
        const n = Number(raw); if (Number.isFinite(n)) counts.set(null, Math.max(1, Math.floor(n)));
      }});
      if (st.input) st.input.dataset.key = "qty-build:base";
      grid.append(K.el("span", null, t("assembly.rel.products")), st);
    }
    const baseCb = hasVs ? K.checkbox(t("assembly.rel.also_base"), {checked: includeBase, onChange: c => { includeBase = c; if (c && !(counts.get(null) > 0)) counts.set(null, 1); }}) : null;
    const body = K.section(t("assembly.rel.build"), {note: t("assembly.rel.build_note")}, grid, ...(baseCb ? [baseCb] : []));
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.rel.build_numbers"), size: "small", labelWidth: 96, body: [body],
      actions: [
        {label: t("assembly.rel.cancel"), role: "dismiss"},
        {label: t("assembly.rel.apply"), role: "primary", run: d => runChecked(d, () => {
          const next = buildFromCounts(vs, hasVs, counts, includeBase);
          if (Array.isArray(next) && !next.length) throw Error(t("assembly.rel.choose_one"));
          tab.set({build: next});
          saved = true;
          return true;
        })}
      ]
    });
    await dlg.done;
    return saved;
  }

  async function collectFitBuilds(tab, buildArg) {
    const builds = Array.isArray(buildArg) ? buildArg : [{variant: null, quantity: buildArg}];
    if (!G.WaffleAssemblyFindings.hasAnyPose(tab.host.project(), tab.state.report ?? tab.state.model)) return {fit: undefined, baseFit: undefined};
    const product = tab.given(), fit = [];
    for (const b of builds) fit.push(await tab.reader.ask("assembly.clearance", {product, variant: b.variant ?? null}, {signal: tab.signal}));
    const baseFit = builds.some(b => (b.variant ?? null) === null) ? undefined : await tab.reader.ask("assembly.clearance", {product, variant: null}, {signal: tab.signal});
    return {fit, baseFit};
  }

  function targetOfGate(g, tab) {
    const model = tab.state.model, item = (g.items || [])[0], end = (item?.ends || [])[0];
    if (end?.instance) return {target: {kind: "instance", id: end.instance}, view: g.kind?.startsWith("boards-") || g.kind === "contact-apart" ? "3d" : "overview"};
    const pl = (g.waivable?.[0]?.places || [])[0];
    if (pl?.path) return {target: {kind: "instance", id: pl.path}, view: g.kind?.startsWith("boards-") ? "3d" : "overview"};
    if (pl?.id && model.mates.has(pl.id)) return {target: {kind: "mate", id: pl.id}, view: "overview"};
    if (pl?.id && model.runs.has(pl.id)) return {target: {kind: "run", id: pl.id}, view: "overview"};
    return null;
  }

  function buildWholeProductTree(tab, ladder) {
    const allSteps = [...(ladder.used || []), ...(ladder.steps || [])];
    const stepBySource = new Map(allSteps.map(s => [s.source, s]));
    const stepByProj = new Map(allSteps.map(s => [s.project, s]));
    const tree = tab.state.report?.tree || [], model = tab.state.model;
    const rows = [];
    if (tree.length) {
      const grouped = new Map();
      for (const n of tree) {
        const revKey = !n.revision || n.revision === "working" ? "working" : (n.revision.id || n.revision.root || n.revision.letter || "");
        const key = `${n.depth}|${n.up || ""}|${n.project || ""}|${n.source || ""}|${revKey}|${n.product ? "P" : "B"}`;
        if (!grouped.has(key)) grouped.set(key, {node: n, count: 0});
        grouped.get(key).count++;
      }
      const seen = new Set();
      const pushNode = (parentPath, depth) => {
        for (const [key, entry] of grouped) {
          if (seen.has(key)) continue;
          const n = entry.node;
          if ((n.up || null) !== parentPath) continue;
          seen.add(key);
          const isProd = !!n.product || model.sources.get(n.source)?.pcb === null;
          const st = stepBySource.get(n.source) || stepByProj.get(n.project);
          const taken = st && (ladder.takes || []).find(tk => tk.source === st.source);
          const dotTone = !st || ["used", "same", "bought", "none"].includes(st.state) ? "success" : st.state === "waits" || st.state === "obsolete" ? "warning" : "danger";
          const title = entry.count > 1 ? `${n.title || n.name} × ${entry.count}` : (n.title || n.name);
          const revLetter = n.revision?.letter || st?.letter;
          rows.push(K.row({
            role: "listitem", depth, title, icon: isProd ? "project" : "board",
            meta: metaOf(taken && K.badge(t("assembly.rel.takes_rev", {letter: taken.revision.letter}), "info"), revLetter ? t("assembly.rel.rev_label", {letter: revLetter}) : (st?.state || ""), K.dot(dotTone, {label: st?.state || "used"}))
          }));
          if (isProd) pushNode(n.path, depth + 1);
        }
      };
      pushNode(null, 0);
    }
    if (!rows.length) {
      for (const s of allSteps) {
        const src = model.sources.get(s.source), isProd = src?.pcb === null || String(s.source || "").includes("/") === false && allSteps.some(o => String(o.source || "").startsWith(s.source + "/"));
        const depth = String(s.source || "").split("/").length - 1;
        const taken = (ladder.takes || []).find(tk => tk.source === s.source);
        const dotTone = ["used", "same", "bought", "none"].includes(s.state) ? "success" : s.state === "waits" || s.state === "obsolete" ? "warning" : "danger";
        rows.push(K.row({
          role: "listitem", depth, title: s.name, icon: isProd ? "project" : "board",
          meta: metaOf(taken && K.badge(t("assembly.rel.takes_rev", {letter: taken.revision.letter}), "info"), s.letter ? t("assembly.rel.rev_label", {letter: s.letter}) : s.state, K.dot(dotTone, {label: s.state}))
        }));
      }
    }
    return rows;
  }

  function paintReleaseColumns(leftCol, rightCol, tab, ctx) {
    const {ladder, gateRows, reasons, openReasons, vs, hasVs, counts, emptyBuild, boardOrderCount, getIncludeBase, setIncludeBase, isDraft, freezeOpt, loadGate, updateFooter, closeDlg, onBuildChanged} = ctx;
    K.keepFocus(leftCol, () => {
      leftCol.replaceChildren();
      const blockedSteps = ladder.steps || [];
      if (blockedSteps.length) {
        const sRows = blockedSteps.map(s => K.row({
          role: "listitem",
          title: s.name, detail: (STEP_TEXT[s.state] || (() => s.state))(s),
          lead: K.dot(s.state === "waits" ? "warning" : "danger", {label: s.state}),
          actions: s.state === "unread" ? [small(t("assembly.rel.locate_btn"), {run: () => tab.command("assembly-locate")})]
            : s.state !== "waits" ? [small(t("assembly.rel.open_name", {name: s.name}), {run: () => tab.openChild({name: s.name, project: {id: s.project, path: s.path}})})] : [],
          reveal: false
        }));
        const list = K.list(sRows, {role: "list", label: t("assembly.rel.release_first")});
        list.dataset.wrap = ""; list.classList.add("asm-checks-list");
        leftCol.append(K.section(t("assembly.rel.release_first"), {count: sRows.length}, list));
      } else if (emptyBuild) {
        leftCol.append(K.section(t("assembly.rel.checks"), {}, K.statusLine(t("assembly.rel.choose_one"))));
      } else {
        const rank = g => g.status === "fail" ? 0 : g.status === "warn" ? 1 : 2;
        const sorted = [...gateRows].sort((a, b) => rank(a) - rank(b));
        const activeRows = sorted.filter(g => g.status === "fail" || g.status === "warn");
        const passedRows = sorted.filter(g => g.status !== "fail" && g.status !== "warn");

        const renderCheckBox = g => {
          const box = K.el("div"), tone = g.status === "fail" ? "danger" : g.status === "warn" ? "warning" : "success";
          box.setAttribute("role", "listitem");
          box.dataset.key = "gate:" + g.id;
          const detail = [g.summary, g.carried ? `Carried from ${g.carried.from}: ${g.carried.reason}` : "", g.variants?.length ? "Variants: " + g.variants.join(", ") : "", g.blocking_keys?.length > 1 ? plural(g.blocking_keys.length, "blocking finding") : ""].filter(Boolean).join(" · ");
          const acts = [], showTarget = targetOfGate(g, tab);
          if (showTarget) acts.push(small(t("assembly.rel.show"), {run: () => { tab.choose(showTarget.target); tab.set({view: showTarget.view}); closeDlg?.(); }}));
          const canReason = g.status === "fail" && g.overridable !== false;
          const reasonOpen = canReason && (openReasons.has(g.id) || !!(reasons.get(g.id) || "").trim());
          if (canReason && !reasonOpen) {
            acts.push(small(t("assembly.rel.pass_reason"), {run: () => { openReasons.add(g.id); paintReleaseColumns(leftCol, rightCol, tab, ctx); leftCol.querySelector(`[data-key="reason:${CSS.escape(g.id)}"]`)?.focus?.(); }}));
          }
          box.append(K.row({role: null, title: g.label, detail, lead: K.dot(tone, {label: g.status}), actions: acts, reveal: false}));
          if (reasonOpen) {
            const rf = K.field({value: reasons.get(g.id) || "", placeholder: t("assembly.rel.reason_ph"), label: t("assembly.rel.reason_for", {label: g.label}), onInput: v => { reasons.set(g.id, v); updateFooter(); }});
            rf.dataset.key = "reason:" + g.id;
            const rWrap = K.el("div", "asm-reason"); rWrap.append(K.propRow(t("assembly.rel.reason"), rf)); box.append(rWrap);
          }
          return box;
        };

        const cList = K.el("div", "ui-list asm-checks-list");
        cList.dataset.wrap = "";
        cList.setAttribute("role", "list");
        cList.setAttribute("aria-label", t("assembly.rel.checks"));
        for (const g of activeRows) cList.append(renderCheckBox(g));
        leftCol.append(K.section(t("assembly.rel.checks"), {count: activeRows.length || gateRows.length}, activeRows.length ? cList : K.statusLine(t("assembly.rel.ready"))));
        if (passedRows.length) {
          const pList = K.el("div", "ui-list asm-checks-list");
          pList.dataset.wrap = "";
          pList.setAttribute("role", "list");
          pList.setAttribute("aria-label", t("assembly.rel.passed_checks"));
          for (const g of passedRows) pList.append(renderCheckBox(g));
          leftCol.append(K.section(t("assembly.rel.passed_checks"), {count: passedRows.length, collapsible: true, open: activeRows.length === 0}, pList));
        }
      }
    });

    K.keepFocus(rightCol, () => {
      rightCol.replaceChildren();
      const buildGrid = K.el("div", "asm-build-grid");
      let totalProducts = 0;
      if (hasVs) {
        for (const v of vs) {
          const qty = counts.get(v.id) || 0;
          totalProducts += qty;
          const st = K.stepper({value: qty, min: 0, max: Rows.LIMIT.quantity, label: t("assembly.rel.variant_products", {name: v.name}), onChange: raw => {
            const n = Number(raw);
            if (Number.isFinite(n)) { counts.set(v.id, Math.max(0, Math.floor(n))); onBuildChanged(); void loadGate(); }
          }});
          if (st.input) st.input.dataset.key = "build:" + v.id;
          buildGrid.append(K.el("span", null, v.name), st);
        }
        if (getIncludeBase()) totalProducts += Math.max(1, counts.get(null) || 1);
      } else {
        totalProducts = Math.max(1, counts.get(null) || 1);
        const st = K.stepper({value: totalProducts, min: 1, max: Rows.LIMIT.quantity, label: t("assembly.rel.products"), onChange: raw => {
          const n = Number(raw);
          if (Number.isFinite(n)) { counts.set(null, Math.max(1, Math.floor(n))); onBuildChanged(); void loadGate(); }
        }});
        if (st.input) st.input.dataset.key = "build:base";
        buildGrid.append(K.el("span", null, t("assembly.rel.products")), st);
      }
      const summaryText = boardOrderCount != null
        ? t("assembly.rel.build_total", {products: plural(totalProducts, "product"), orders: plural(boardOrderCount, "board order")})
        : plural(totalProducts, "product");
      const summaryLine = K.statusLine(summaryText);
      const buildKids = [buildGrid];
      if (hasVs) buildKids.push(K.checkbox(t("assembly.rel.also_base"), {checked: getIncludeBase(), onChange: c => { setIncludeBase(c); if (c && !(counts.get(null) > 0)) counts.set(null, 1); onBuildChanged(); void loadGate(); }}));
      buildKids.push(summaryLine);
      rightCol.append(K.section(t("assembly.rel.build"), {}, ...buildKids));
      if (isDraft) rightCol.append(K.section(t("assembly.rel.revision"), {}, K.checkbox(t("assembly.rel.freeze_rev", {letter: freezeOpt.letter}), {checked: freezeOpt.on, onChange: c => { freezeOpt.on = c; updateFooter(); }})));

      const tRows = buildWholeProductTree(tab, ladder);
      rightCol.append(K.section(t("assembly.rel.whole"), {note: t("assembly.rel.children_ref")}, tRows.length ? K.list(tRows, {role: "list", label: t("assembly.rel.whole")}) : K.statusLine(t("assembly.rel.no_children"))));
    });
  }

  async function executeReleaseBuild(tab, Rel, {bArg, gateRows, reasons, isDraft, freezeOpt, ladder, fitData}) {
    const host = tab.host, session = PS.capture(host, {revision: true});
    if (typeof host.requireProjectClosure === "function") await host.requireProjectClosure({purpose: "release"});
    if (!session()) throw Error("This product changed while preparing the release.");
    if (typeof tab.reader.models === "function") await tab.reader.models(tab.given(), {use: "release", options: {build: bArg}, signal: tab.signal});
    if (!session()) throw Error("This product changed while loading 3D models.");
    const date = new Date().toISOString(), overrides = [];
    const draftCopy = G.Waffle.clone(host.project());
    let draftWaiversApplied = false;
    for (const g of gateRows) {
      const reason = (reasons.get(g.id) || "").trim();
      if (g.status !== "fail" || !reason) continue;
      overrides.push({check: g.id, reason});
      if (isDraft && g.waivable?.length) {
        for (const finding of g.waivable) {
          if (finding && !finding.final && finding.places?.length && finding.places.every(p => G.WaffleWaivers.placed(draftCopy, p))) {
            G.WaffleWaivers.waive(draftCopy, finding, {note: reason, date});
            draftWaiversApplied = true;
          }
        }
      }
    }
    let frozen = null;
    if (freezeOpt.on && isDraft) {
      const takes = ladder.takes || [];
      const pinnedCopy = takes.length && typeof Rel.pinned === "function" ? Rel.pinned(draftCopy, takes) : draftCopy;
      const override = {};
      if (draftWaiversApplied) override.waivers = draftCopy.waivers;
      for (const {source} of takes) {
        const rowKey = "assembly." + source;
        if (pinnedCopy[rowKey] !== undefined) override[rowKey] = pinnedCopy[rowKey];
      }
      const files = typeof host.designFiles === "function" ? await host.designFiles(override) : null;
      if (!session()) throw Error("This product changed before freezing.");
      frozen = Rel.freeze(draftCopy, takes, {letter: freezeOpt.letter, notes: freezeOpt.notes, ...(files && {files}), date});
    }
    const made = await tab.reader.ask("assembly.release", {
      product: G.WaffleRevisionRecord.withoutSnapshotData(draftCopy),
      options: {build: bArg, date, overrides, ...(fitData.fit && {fit: fitData.fit}), ...(fitData.baseFit && {baseFit: fitData.baseFit}), ...(frozen && {frozen}), ...(draftWaiversApplied && {waivers: draftCopy.waivers})}
    }, {signal: tab.signal});

    const outcome = await Rel.finish(made, {
      unchanged: async () => session() && (await tab.reader.current()),
      async write(files) {
        if (typeof host.exportFile !== "function" || !files?.length) return true;
        const Zip = await G.WaffleLazy.need("WaffleZip");
        const saved = await host.exportFile((made.name || "assembly-release") + ".zip", Zip.create(files.map(f => ({name: f.name, data: f.data}))), {manufacturing: true});
        if (saved === false) return false;
        return true;
      },
      apply(edit) {
        // Re-check session AFTER the async Save ZIP dialog before mutating/recording the release!
        if (!session()) throw Error("This product changed before recording.");
        let keys = [];
        const runEdit = () => {
          const mergedEdit = draftWaiversApplied && edit.waivers === undefined ? {...edit, waivers: draftCopy.waivers} : edit;
          keys = Rel.apply(host.project(), mergedEdit).keys;
        };
        G.WaffleRevisionRecord.allow(() => G.Waffle.editOrThrow(host, runEdit, "Release " + made.name, () => [{fields: keys}]), host.project());
        return true;
      }
    });
    if (outcome === false) return false;
    host.info(t("assembly.rel.release_done", {name: made.name}));
    return true;
  }

  async function release(tab) {
    const Rel = await G.WaffleLazy.need("WaffleAssemblyRelease");
    const product0 = tab.host.project(), {vs, hasVs, counts} = seedCounts(tab, product0);
    await tab.refresh({compare: true});
    const ladder = await tab.ensure("before", {force: true}) || {steps: [], used: [], takes: [], ready: false};

    let includeBase = hasVs && (counts.get(null) || 0) > 0, gateRows = [], fitData = {fit: undefined, baseFit: undefined};
    let dlg = null, released = false, checking = true, gateSeq = 0, gateErr = null, boardOrderCount = tab.state.quantities?.boards?.length ?? null;
    const reasons = new Map(), openReasons = new Set(), isDraft = !G.WaffleRevisionRecord.locked(product0);
    const freezeOpt = {on: !!isDraft, letter: product0.revision?.letter || "A", notes: ""};
    const currentBuildArg = () => buildFromCounts(vs, hasVs, counts, includeBase);
    const isEmptyBuild = () => { const b = currentBuildArg(); return Array.isArray(b) && !b.length; };
    const onBuildChanged = () => { const b = currentBuildArg(); if (!Array.isArray(b) || b.length) tab.set({build: b}); };
    const leftCol = K.el("div", "asm-dlg-col"), rightCol = K.el("div", "asm-dlg-col"), wrap = K.el("div", "asm-dlg-two");
    wrap.append(leftCol, rightCol);

    function updateFooter() {
      if (!dlg) return;
      const steps = ladder.steps || [], emptyBuild = isEmptyBuild();
      const unwaived = gateRows.filter(g => g.status === "fail" && !(g.overridable !== false && (reasons.get(g.id) || "").trim()));
      const firstActionable = steps.find(s => s.state !== "waits");
      const statusText = checking ? t("assembly.rel.checking") : gateErr ? gateErr : steps.length ? `${plural(steps.length, "project")} to release first.` : emptyBuild ? t("assembly.rel.choose_one") : unwaived.length ? `${plural(unwaived.length, "check")} blocking release.` : t("assembly.rel.ready");
      dlg.update({
        status: K.statusLine(statusText, gateErr ? {tone: "danger"} : undefined),
        actions: [
          {label: t("assembly.rel.cancel"), role: "dismiss"},
          steps.length && firstActionable
            ? {label: t("assembly.rel.open_name", {name: firstActionable.name}), role: "primary", run: () => { void tab.openChild({name: firstActionable.name, project: {id: firstActionable.project, path: firstActionable.path}}); return true; }}
            : {label: freezeOpt.on ? t("assembly.rel.release_rev", {letter: freezeOpt.letter}) : t("assembly.rel.release"), role: "primary", disabled: checking || !!gateErr || emptyBuild || unwaived.length > 0 || steps.length > 0, run: d => runChecked(d, async () => { released = await executeReleaseBuild(tab, Rel, {bArg: currentBuildArg(), gateRows, reasons, isDraft, freezeOpt, ladder, fitData}); return released; })}
        ]
      });
    }
    async function loadGate() {
      const seq = ++gateSeq, bArg = currentBuildArg();
      if (Array.isArray(bArg) && !bArg.length) { checking = false; gateErr = null; gateRows = []; boardOrderCount = 0; paint(); return; }
      checking = true; gateErr = null; updateFooter();
      try {
        if (typeof tab.reader.models === "function") await tab.reader.models(tab.given(), {use: "release", options: {build: bArg}, signal: tab.signal});
        if (seq !== gateSeq || tab.signal.aborted) return;
        const nextFit = await collectFitBuilds(tab, bArg);
        if (seq !== gateSeq || tab.signal.aborted) return;
        const [nextRows, nextQty] = await Promise.all([
          tab.reader.ask("assembly.gate", {product: tab.given(), options: {build: bArg, ...(nextFit.fit && {fit: nextFit.fit}), ...(nextFit.baseFit && {baseFit: nextFit.baseFit})}}, {signal: tab.signal}),
          tab.reader.ask("assembly.quantities", {product: tab.given(), build: bArg}, {signal: tab.signal})
        ]);
        if (seq !== gateSeq || tab.signal.aborted) return;
        fitData = nextFit; gateRows = nextRows; boardOrderCount = nextQty?.boards?.length ?? 0; checking = false;
      } catch (e) {
        if (seq !== gateSeq || tab.signal.aborted) return;
        checking = false;
        if (e?.name !== "AbortError") { gateErr = e?.message || String(e); tab.host.info(gateErr); }
      }
      paint();
    }
    const paint = () => {
      paintReleaseColumns(leftCol, rightCol, tab, {ladder, gateRows, reasons, openReasons, vs, hasVs, counts, emptyBuild: isEmptyBuild(), boardOrderCount, getIncludeBase: () => includeBase, setIncludeBase: v => { includeBase = v; }, isDraft, freezeOpt, loadGate, updateFooter, closeDlg: () => dlg?.close?.(), onBuildChanged});
      updateFooter();
    };
    dlg = G.WaffleShell.dialog({title: `${t("assembly.rel.release")} · ${product0.name || "Product"}`, size: "large", labelWidth: 96, body: [wrap], status: K.statusLine(t("assembly.rel.checking")), actions: [{label: t("assembly.rel.cancel"), role: "dismiss"}]});
    paint(); void loadGate();
    await dlg.done;
    return released;
  }

  async function compareBuilds(tab, recA, recB) {
    const recs = (tab.host.project().releases || []).filter(r => r?.build?.format === "waffle-build-1");
    if (recs.length < 2) throw Error(t("assembly.rel.two_releases"));
    let a = recA || recs[recs.length - 2], b = recB || recs[recs.length - 1], filterVar = "all", cmpSeq = 0;
    const outBox = K.el("div", "asm-dlg-col"), bar = K.el("div", "ui-toolbar");
    async function runCompare() {
      const seq = ++cmpSeq;
      try {
        const res = await tab.reader.ask("assembly.compare", {before: a, after: b}, {signal: tab.signal});
        if (seq !== cmpSeq || tab.signal.aborted) return;
        const opts = recs.map(r => [r.id, `${r.name} (${String(r.date || "").slice(0, 10)})`]), vNames = [...new Set((res.variants || []).map(v => v.name))];
        K.keepFocus(bar, () => {
          bar.replaceChildren(...K.toolbar([
            K.toolbarField(t("assembly.rel.from"), K.select(opts, {value: a.id, label: t("assembly.rel.from_release"), onChange: id => { a = recs.find(r => r.id === id) || a; void runCompare(); }})),
            K.toolbarField(t("assembly.rel.to"), K.select(opts, {value: b.id, label: t("assembly.rel.to_release"), onChange: id => { b = recs.find(r => r.id === id) || b; void runCompare(); }})),
            ...(vNames.length > 1 ? [K.segmented([["all", t("assembly.rel.all_variants")], ...vNames.map(n => [n, n])], {value: filterVar, size: "sm", label: t("assembly.rel.variant"), onChange: v => { filterVar = v; void runCompare(); }})] : [])
          ], {label: t("assembly.rel.compare")}).childNodes);
        });
        const lines = (res.lines || []).filter(l => filterVar === "all" || !l.only || l.only.includes(filterVar));
        outBox.replaceChildren(
          K.section(t("assembly.rel.changed"), {count: lines.length}, K.analysisTable([t("assembly.rel.col_item"), t("assembly.rel.col_before"), t("assembly.rel.col_after"), t("assembly.rel.col_where"), t("assembly.rel.col_variants")], lines, l => {
            const tr = K.el("tr");
            tr.append(K.el("td", null, l.title), K.el("td", null, l.before || "–"), K.el("td", null, l.after || "–"), K.el("td", null, l.places?.length > 1 ? plural(l.places.length, "place") : (l.places?.[0] || "")), K.el("td", null, l.only?.length ? "Only in " + l.only.join(", ") : "All"));
            return tr;
          }, {tableClass: "ui-table asm-table", empty: t("assembly.rel.no_diffs")})),
          K.section(t("assembly.rel.quantities"), {}, K.analysisTable([t("assembly.rel.variant"), a.name, b.name], res.variants || [], v => {
            const tr = K.el("tr"); tr.append(K.el("td", null, v.name), K.el("td", "is-number", String(v.before ?? 0)), K.el("td", "is-number", String(v.after ?? 0))); return tr;
          }, {tableClass: "ui-table asm-table"}))
        );
      } catch (e) {
        if (seq !== cmpSeq || tab.signal.aborted || e?.name === "AbortError") return;
        const msg = e?.message || String(e);
        outBox.replaceChildren(K.notice({tone: "danger", text: msg}));
        tab.host.info(msg);
      }
    }
    const dlg = G.WaffleShell.dialog({title: `${t("assembly.rel.compare")} · ${tab.host.project().name || "Product"}`, size: "large", labelWidth: 96, body: [bar, outBox], actions: [{label: t("assembly.rel.close"), role: "dismiss"}]});
    void runCompare(); await dlg.done; return false;
  }

  async function releases(tab) {
    const recs = (tab.host.project().releases || []).filter(r => r?.build?.format === "waffle-build-1").slice().reverse(), msgBox = K.el("div");
    let checkSeq = 0;
    const tbl = K.analysisTable([t("assembly.rel.col_release"), t("assembly.rel.col_date"), t("assembly.rel.col_variants"), ""], recs, r => {
      const tr = K.el("tr"), acts = K.el("td"), btns = K.el("span", "ui-row-actions");
      if (recs.length >= 2) btns.append(small(t("assembly.rel.compare_btn"), {run: () => void compareBuilds(tab, recs.find(x => x.id !== r.id), r)}));
      btns.append(small(t("assembly.rel.check_again"), {run: async () => {
        const seq = ++checkSeq;
        try {
          const res = await tab.reader.ask("assembly.again", {product: tab.given(), record: r}, {signal: tab.signal});
          if (seq !== checkSeq || tab.signal.aborted) return;
          msgBox.replaceChildren(K.notice({tone: res.same ? "success" : "warning", text: res.same ? t("assembly.rel.matches_children", {name: r.name}) : t("assembly.rel.differs_children", {name: r.name, count: plural(res.lines.length, "change")})}));
        } catch (e) {
          if (seq !== checkSeq || tab.signal.aborted || e?.name === "AbortError") return;
          const msg = e?.message || String(e);
          msgBox.replaceChildren(K.notice({tone: "danger", text: msg}));
          tab.host.info(msg);
        }
      }}));
      acts.append(btns);
      tr.append(K.el("td", null, r.name), K.el("td", null, String(r.date || "").slice(0, 10)), K.el("td", null, (r.build.variants || []).map(v => `${v.name} × ${v.quantity}`).join(", ")), acts);
      return tr;
    }, {tableClass: "ui-table asm-table", empty: t("assembly.rel.no_releases")});
    await G.WaffleShell.dialog({title: `${t("assembly.rel.releases")} · ${tab.host.project().name || "Product"}`, size: "large", labelWidth: 96, body: [msgBox, K.section(t("assembly.rel.releases"), {count: recs.length}, tbl)], actions: [{label: t("assembly.rel.close"), role: "dismiss"}]}).done;
    return false;
  }

  return Object.freeze({changeBuildNumbers, release, releases, compareBuilds});
})();
