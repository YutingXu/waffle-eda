"use strict";
// What the Assembly tab looks like, and nothing else: draws tab.state (assembly-ui.js) and calls the tab's methods.
// Views: Overview (first), Connections (windowed table), Variants (lazy WaffleAssemblyVariantsView), Quantities, 3D.
//   mount(el, tab) -> {close()}
//   harnessText(mate) -> words for how a mate connection is made (single owner)
globalThis.WaffleAssemblyView = (() => {
  const G = globalThis, K = G.WaffleUIKit, S = G.WaffleAssembly, Rows = G.WaffleAssemblyRows;
  const Face = G.WaffleAssemblyFace, {plural, small, byName, metaOf, inlineNumber} = G.WaffleAssemblyForm;
  const t = G.WaffleI18n.define({
    "assembly.empty.title": "This product has no boards yet.",
    "assembly.empty.text": "Add boards or sub-products from other Waffle projects, then connect them.",
    "assembly.add": "Add board…",
    "assembly.add_menu": "Add…",
    "assembly.add_part": "Add loose part…",
    "assembly.publish_conn": "Publish connector…",
    "assembly.connect": "Connect…",
    "assembly.refresh": "Refresh",
    "assembly.releases": "Releases…",
    "assembly.release": "Release…",
    "assembly.products": "Products",
    "assembly.variant": "Variant",
    "assembly.base_design": "Base design",
    "assembly.as_base": "As in the base design",
    "assembly.as_base_of": "As in the base design ({name})",
    "assembly.tab.overview": "Overview",
    "assembly.tab.connections": "Connections",
    "assembly.tab.variants": "Variants",
    "assembly.tab.quantities": "Quantities",
    "assembly.tab.3d": "3D",
    "assembly.views_label": "Assembly views",
    "assembly.actions_label": "Assembly actions",
    "assembly.boards": "Boards",
    "assembly.boards_products": "Boards and products",
    "assembly.connections": "Connections",
    "assembly.loose_parts": "Loose parts",
    "assembly.folded_out": "Folded out",
    "assembly.in_place": "In place",
    "assembly.board_layout": "Board layout",
    "assembly.open_all": "Open all",
    "assembly.close_all": "Close all",
    "assembly.zoom_out": "Zoom out",
    "assembly.zoom_in": "Zoom in",
    "assembly.fit": "Show the whole product",
    "assembly.show_overview": "Show in Overview",
    "assembly.search_conn": "Search connections",
    "assembly.filter_conn": "Filter connections",
    "assembly.all_n": "All {n}",
    "assembly.problems_n": "Problems {n}",
    "assembly.problems_hints": "Problems and hints",
    "assembly.all_joined": "Every required contact is joined.",
    "assembly.no_connections": "Nothing is connected yet.",
    "assembly.not_installed": "Not installed",
    "assembly.installed": "Installed",
    "assembly.in_variants": "In variants",
    "assembly.not_known": "Not known",
    "assembly.assumed": "Assumed",
    "assembly.assumed_text": "Contact 1 is assumed at pad 1. Set the connector statement to confirm.",
    "assembly.waived": "Waived",
    "assembly.stale": "To review",
    "assembly.waive": "Waive…",
    "assembly.remove_waiver": "Remove waiver",
    "assembly.review_update": "Review update…",
    "assembly.locate": "Locate…",
    "assembly.contacts": "Contacts…",
    "assembly.edit": "Edit…",
    "assembly.copy_pairing": "Copy pairing to…",
    "assembly.cable_page": "Cable page…",
    "assembly.remove": "Remove",
    "assembly.open_board": "Open board",
    "assembly.open_name": "Open {name}",
    "assembly.readonly.title": "Read-only assembly",
    "assembly.readonly.text": "This product contains rows made by a newer Waffle. You can inspect it, but edits are disabled.",
    "assembly.show_error": "Show error",
    "assembly.next_error": "Next error",
    "assembly.release_first_btn": "{n} to release first",
    "assembly.release_first_label": "Release first",
    "assembly.waits_label": "Waits",
    "assembly.new_rev": "New rev",
    "assembly.one_product": "One product",
    "assembly.this_build": "This build",
    "assembly.count_for": "Count for",
    "assembly.for_products": "For {count}",
    "assembly.change_numbers": "Change numbers…",
    "assembly.export": "Export",
    "assembly.export.step": "Product 3D (.step)…",
    "assembly.export.connections": "Connections CSV…",
    "assembly.export.qty_csv": "Quantities CSV…",
    "assembly.export.qty_xlsx": "Quantities Excel (.xlsx)…",
    "assembly.export.qty_html": "Quantities HTML…",
    "assembly.export.prepared": "Prepared {name}.",
    "assembly.export.step_done": "Exported {name} ({boards}).",
    "assembly.boards_order": "Boards to order",
    "assembly.cables_make": "Cables to make",
    "assembly.harnesses": "Leads and harnesses",
    "assembly.parts_buy": "Parts to buy",
    "assembly.counting": "Counting…",
    "assembly.3d.unavailable": "3D assembly preview is not available in this build.",
    "assembly.3d.empty": "No boards have positions yet. Place a board or seat a connection to inspect clearance in 3D.",
    "assembly.3d.place_first": "Place first board at origin",
    "assembly.supply.made": "Made",
    "assembly.supply.bought": "Bought",
    "assembly.supply.none": "Not supplied",
    "assembly.supply.parts": "As parts",
    "assembly.supply.drawing": "To drawing",
    "assembly.supply.ready": "Ready made",
    "assembly.stays_empty": "Stays empty",
    "assembly.clear_empty": "Clear empty",
    "assembly.joint_stmt": "Joint statement…",
    "assembly.accept_wiring": "Accept wiring",
    "assembly.leave_out": "Leave out in {name}",
    "assembly.leave_out_too": "Leave out too",
    "assembly.install_in": "Install in {name}",
    "assembly.remove_all": "Remove from all variants…",
    "assembly.decides": "{name} decides this.",
    "assembly.why_out": "Why {name} is not installed",
    "assembly.actions": "Actions",
    "assembly.working": "Working",
    "assembly.rev_letter": "Rev {letter}",
    "assembly.stand_opposite": "Stand opposite (no pins)",
    "assembly.touching": "Touching",
    "assembly.cable": "Cable",
    "assembly.ffc": "FFC",
    "assembly.table_cable": "Table cable",
    "assembly.ribbon": "Ribbon",
    "assembly.col.contact": "Contact",
    "assembly.col.role": "Role",
    "assembly.col.net": "Net",
    "assembly.col.meets": "Meets",
    "assembly.col.state": "State",
    "assembly.col.from": "From",
    "assembly.col.to": "To",
    "assembly.col.board": "Board",
    "assembly.col.rev": "Rev",
    "assembly.col.size_stack": "Size / Stack",
    "assembly.col.fitted_as": "Fitted as",
    "assembly.col.each": "Each",
    "assembly.col.total": "Total",
    "assembly.col.cable": "Cable",
    "assembly.col.description": "Description",
    "assembly.col.used_in": "Used in",
    "assembly.col.supplied": "Supplied",
    "assembly.col.harness": "Harness",
    "assembly.col.connection": "Connection",
    "assembly.col.wires": "Wires",
    "assembly.col.comment": "Comment",
    "assembly.col.footprint": "Footprint",
    "assembly.col.mpn": "Part number",
    "assembly.col.manufacturer": "Manufacturer",
    "assembly.state.open": "Open",
    "assembly.state.unused": "Not used",
    "assembly.state.through": "Through {via}",
    "assembly.state.joined": "Joined",
    "assembly.qty.incomplete": "Incomplete: one or more boards or schematics could not be read.",
    "assembly.qty.own": "{count} drawn in this project are not on an installed board and are not counted here.",
    "assembly.qty.no_boards": "No bare boards to order.",
    "assembly.qty.no_parts": "No parts to buy.",
    "assembly.detail.revision": "Revision",
    "assembly.detail.project": "Project",
    "assembly.detail.supply": "Supply",
    "assembly.detail.name": "Name",
    "assembly.detail.product": "Product",
    "assembly.detail.board": "Board",
    "assembly.detail.inside": "Inside",
    "assembly.detail.close": "Close",
    "assembly.detail.show_inside": "Show inside",
    "assembly.detail.no_inside": "No boards inside.",
    "assembly.detail.connectors": "Connectors",
    "assembly.detail.no_connectors": "No published connectors.",
    "assembly.detail.checking_why": "Checking why…",
    "assembly.detail.decided_here": "Decided here",
    "assembly.detail.why": "Why",
    "assembly.detail.not_in_var": "Not installed in {name}.",
    "assembly.detail.mounted_board": "Mounted board part",
    "assembly.detail.signal_path": "Signal path",
    "assembly.detail.all_contacts": "All contacts",
    "assembly.detail.single_contact": "Single contact.",
    "assembly.detail.no_pins": "No pins paired.",
    "assembly.detail.contacts_sec": "Contacts",
    "assembly.detail.cable_needs": "Needs {n} mm",
    "assembly.detail.ends": "Ends",
    "assembly.detail.quantity": "Quantity",
    "assembly.detail.thickness": "Thickness",
    "assembly.detail.waived_in": "Waived in {from}: {note}",
    "assembly.detail.waived_note": "Waived: {note}",
    "assembly.detail.in_owner": "In {name}, corrected there",
    "assembly.detail.at_places": "At {count}",
    "assembly.notice.unreadable": "A board could not be read.",
    "assembly.notice.more_unreadable": "And {count} could not be read.",
    "assembly.foot.reading": "Reading {name} ({done} of {total})…",
    "assembly.foot.incomplete": "Incomplete: ",
    "assembly.foot.boards_from": "{boards} from {projects}",
    "assembly.foot.no_errors": "no errors",
    "assembly.foot.read_at": "Read from disk at {time}",
    "assembly.foot.checks_incomplete": "{count} incomplete…",
    "assembly.diag.plug_side": "Plug entry side not set — route and length not checked.",
    "assembly.live.selected": "Selected {name}.",
    "assembly.live.opened": "Opened {name}.",
    "assembly.live.closed": "Closed {name}.",
    "assembly.live.updated": "Assembly refreshed.",
    "assembly.more_conns": "{count} in the Connections view.",
    "assembly.resize.sidebar": "Resize sidebar",
    "assembly.resize.details": "Resize details",
    "assembly.resize.3d": "Resize 3D details"
  });

  const revLabel = rev => !rev || rev === "working" ? t("assembly.working") : t("assembly.rev_letter", {letter: rev.letter || "?"});
  const timeText = ms => ms ? new Date(ms).toTimeString().slice(0, 5) : "";
  const severityTone = sev => sev === "fatal" || sev === "error" || sev === "Error" || sev === "Fatal" ? "danger" : sev === "warning" || sev === "Warning" ? "warning" : "info";
  const isErrorSev = sev => sev === "fatal" || sev === "error" || sev === "Error" || sev === "Fatal";
  const isWarnSev = sev => sev === "warning" || sev === "Warning";
  const revKeyOf = src => !src ? "" : src.revision === "working" ? "working" : (src.revision?.id || "");
  const sourceCacheKey = src => src ? src.id + "@" + revKeyOf(src) : "";
  const plainDiagText = text => /the side a plug comes from is not told/i.test(String(text || "")) ? t("assembly.diag.plug_side") : String(text || "");

  /** Single owner of harness description text across lists, tables and properties. */
  function harnessText(mate) {
    if (!mate) return "";
    if (!mate.harness) return mate.pins?.length === 0 ? t("assembly.stand_opposite") : t("assembly.touching");
    const parts = mate.harness.parts || [];
    const extra = [mate.harness.length != null ? mate.harness.length + " mm" : "", parts.length ? plural(parts.length, "part") : ""].filter(Boolean).join(", ");
    return mate.harness.name + (extra ? " (" + extra + ")" : "");
  }

  // A connection, and the cable of an installed cable, as the active variant has them.
  const mateOf = ({state: {model, variant}}, id) => model.mates.has(id) ? Rows.settled(model.mates.get(id), variant?.id ?? null) : null;
  const cableOf = ({state: {model, variant}}, run) => model.cables.get(Rows.settled(run, variant?.id ?? null).cable);

  // The variant that an installed board or product has, as the active variant has it, or that it is not installed there. Its name is in the
  // report: there is none until that is read, and "Not known" when the child could not be.
  function variantName({state: {model, variant, report}}, path) {
    const inst = model.instances.get(path), row = inst && Rows.settled(inst, variant?.id ?? null), node = report?.tree?.find(n => n.path === path), id = row ? row.variant : node?.variant && node.variant.id;
    if ((row ?? node)?.installed === false) return t("assembly.not_installed");
    if (id === null) return t("assembly.base_design");
    return node?.variant?.id === id ? node?.variant?.name ?? t("assembly.not_known") : "";
  }

  function cableText(cable) {
    if (!cable) return t("assembly.cable");
    const kind = cable.kind === "ffc" ? t("assembly.ffc") : cable.kind === "table" ? t("assembly.table_cable") : t("assembly.ribbon");
    const len = cable.ends?.every(e => e.along !== undefined) ? Math.max(...cable.ends.map(e => e.along)) - Math.min(...cable.ends.map(e => e.along)) : null;
    return [kind, cable.ways ? plural(cable.ways, "way") : "", len != null ? len + " mm" : ""].filter(Boolean).join(", ");
  }

  // ------------------------------------------------------------------ Keyboard helpers for tree & lists
  function wireTreeKeys(treeEl, foldMap) {
    const items = () => [...treeEl.children].filter(r => r.matches("[role=treeitem]"));
    const settle = active => {
      const all = items();
      const target = active && all.includes(active) ? active : all.find(r => r.getAttribute("aria-selected") === "true") || all[0];
      for (const r of all) r.tabIndex = r === target ? 0 : -1;
    };
    settle();
    treeEl.addEventListener("focusin", e => {
      const r = e.target?.closest?.("[role=treeitem]");
      if (r?.parentElement === treeEl) settle(r);
    });
    treeEl.addEventListener("keydown", e => {
      const r = e.target?.closest?.("[role=treeitem]");
      if (!r || r.parentElement !== treeEl) return;
      const all = items(), at = all.indexOf(r);
      if (at < 0) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
        e.preventDefault();
        const to = e.key === "ArrowDown" ? Math.min(all.length - 1, at + 1) : e.key === "ArrowUp" ? Math.max(0, at - 1) : e.key === "Home" ? 0 : all.length - 1;
        settle(all[to]); all[to]?.focus();
      } else if (e.key === "ArrowRight") {
        const exp = r.getAttribute("aria-expanded");
        if (exp === "false") { e.preventDefault(); foldMap.get(r)?.(); }
        else if (exp === "true" && all[at + 1]) { e.preventDefault(); settle(all[at + 1]); all[at + 1].focus(); }
      } else if (e.key === "ArrowLeft") {
        const exp = r.getAttribute("aria-expanded");
        if (exp === "true") { e.preventDefault(); foldMap.get(r)?.(); }
        else {
          const depth = Number(r.style.getPropertyValue("--ui-depth") || 0);
          for (let i = at - 1; i >= 0; i--) {
            if (Number(all[i].style.getPropertyValue("--ui-depth") || 0) < depth) { e.preventDefault(); settle(all[i]); all[i].focus(); break; }
          }
        }
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault(); r.click();
      }
    });
  }

  // ------------------------------------------------------------------ Sidebar (Boards, Connections, Loose parts)
  function paintSidebar(sideBox, tab, uiState, onToggleMod) {
    const {model, report, findings, before, variant} = tab.state, active = findings?.active || [];
    const errCount = fn => active.filter(f => isErrorSev(f.severity) && fn(f)).length;
    const errBadge = n => n ? K.count(n, {tone: "danger", label: plural(n, "error")}) : null;
    const ladderBySrc = new Map([...(before?.steps || []), ...(before?.used || [])].map(s => [s.source, s]));
    const newerBySrc = new Map((report?.findings || []).filter(f => f.kind === "child-newer").map(f => [f.meta?.source, f]));
    const tree = report?.tree || [...model.instances.values()].map(i => {
      const s = model.sources.get(i.source);
      return {path: i.id, up: null, name: i.name, depth: 0, product: s?.pcb === null, title: s?.name || i.name, source: i.source, revision: s?.revision, variant: null, installed: i.installed !== false};
    });
    const rows = [], foldMap = new WeakMap();
    const addRow = (depth, {key, onClick, out, fold, ...rowOpts}) => {
      const r = K.row({depth, ...rowOpts});
      if (key) r.dataset.key = key;
      if (out) r.classList.add("asm-out");
      if (fold) {
        foldMap.set(r, fold);
        const arrow = r.querySelector(".ui-disclosure");
        if (arrow) arrow.addEventListener("click", e => { e.stopPropagation(); fold(); });
      }
      if (onClick) r.addEventListener("click", onClick);
      rows.push(r);
    };
    const walkChildren = (parentPath, depth) => {
      for (const child of tree.filter(x => x.up === parentPath).sort(byName)) {
        const isMod = !!child.product, openMod = isMod && uiState.openModules.has(child.path);
        const nErr = errCount(f => (f.places || []).some(p => p.path === child.path || p.path.startsWith(child.path + "/")));
        addRow(depth, {
          key: "inst:" + child.path, title: child.name, icon: isMod ? "project" : "board",
          selected: tab.state.chosen?.kind === "instance" && tab.state.chosen.id === child.path,
          out: !child.installed, expanded: isMod && child.installed ? openMod : undefined,
          fold: isMod && child.installed ? () => onToggleMod(child.path) : undefined,
          meta: metaOf(!child.installed ? t("assembly.not_installed") : child.variant?.name, child.installed && revLabel(child.revision), errBadge(nErr)),
          onClick: () => tab.choose({kind: "instance", id: child.path})
        });
        if (openMod) walkChildren(child.path, depth + 1);
      }
    };
    const bySource = new Map();
    for (const n of tree.filter(x => !x.up)) { const k = n.source || Rows.settled(model.instances.get(n.path) ?? {}, variant?.id ?? null).source || n.path; if (!bySource.has(k)) bySource.set(k, []); bySource.get(k).push(n); }
    for (const [srcId, group] of bySource) {
      const src = model.sources.get(srcId), isGroup = group.length > 1, isMod = src?.pcb === null;
      const lad = ladderBySrc.get(srcId), newer = newerBySrc.get(srcId);
      const supplyBadge = src?.supply === "bought" ? K.badge(t("assembly.supply.bought"), "info") : src?.supply === "none" ? K.badge(t("assembly.supply.none")) : null;
      const ladDot = lad && ["never", "changed", "merged", "unread"].includes(lad.state) ? K.dot("danger", {label: t("assembly.release_first_label")}) : lad?.state === "waits" ? K.dot("warning", {label: t("assembly.waits_label")}) : null;
      const openGroup = !isGroup || (uiState.openGroups.get(srcId) ?? group.length <= 12);
      if (isGroup) {
        const grpErr = errCount(f => (f.places || []).some(p => group.some(g => p.path === g.path || p.path.startsWith(g.path + "/"))));
        addRow(0, {
          key: "src:" + srcId, title: src?.name || group[0].title, icon: isMod ? "project" : "board", expanded: openGroup,
          selected: tab.state.chosen?.kind === "source" && tab.state.chosen.id === srcId,
          fold: () => { uiState.openGroups.set(srcId, !openGroup); paintSidebar(sideBox, tab, uiState, onToggleMod); },
          meta: metaOf(!openGroup && "× " + group.length, supplyBadge, revLabel(src?.revision), newer && K.badge(t("assembly.new_rev"), "info"), ladDot, !openGroup && errBadge(grpErr)),
          onClick: () => tab.choose({kind: "source", id: srcId})
        });
      }
      if (openGroup) for (const n of group.sort(byName)) {
        const openMod = n.product && uiState.openModules.has(n.path);
        const nErr = errCount(f => (f.places || []).some(p => p.path === n.path || p.path.startsWith(n.path + "/")));
        addRow(isGroup ? 1 : 0, {
          key: "inst:" + n.path, title: n.name, icon: isGroup ? undefined : (n.product ? "project" : "board"),
          selected: tab.state.chosen?.kind === "instance" && tab.state.chosen.id === n.path, out: !n.installed,
          expanded: n.product && n.installed ? openMod : undefined, fold: n.product && n.installed ? () => onToggleMod(n.path) : undefined,
          meta: metaOf(!n.installed ? t("assembly.not_installed") : (n.variant?.name && K.badge(n.variant.name, "info")), !isGroup && supplyBadge, !isGroup && n.installed && revLabel(n.revision), !isGroup && newer && K.badge(t("assembly.new_rev"), "info"), !isGroup && ladDot, errBadge(nErr)),
          onClick: () => tab.choose({kind: "instance", id: n.path})
        });
        if (openMod) walkChildren(n.path, (isGroup ? 1 : 0) + 1);
      }
    }

    const hasNested = tree.some(n => n.product || n.depth > 0);
    const treeList = K.list(rows, {role: "tree", label: t("assembly.boards")});
    wireTreeKeys(treeList, foldMap);
    const sections = [K.section(hasNested ? t("assembly.boards_products") : t("assembly.boards"), {quiet: true}, treeList)];
    const allConns = [
      ...[...model.mates.values()].map(m => ({kind: "mate", id: m.id, name: m.name, row: m, sub: model.instances.get(m.to[0])?.name || ""})),
      ...[...model.runs.values()].map(r => ({kind: "run", id: r.id, name: r.name, row: r, sub: cableOf(tab, r)?.name || ""}))
    ].sort(byName);
    if (allConns.length) {
      const capped = allConns.length > 24;
      const shown = capped ? allConns.filter(c => errCount(f => (f.places || []).some(p => p.id === c.id)) > 0 || tab.state.chosen?.id === c.id).slice(0, 24) : allConns;
      const connRows = shown.map(c => {
        const out = Rows.settled(c.row, variant?.id ?? null).installed === false;
        const r = K.row({title: c.name, icon: "link", selected: tab.state.chosen?.kind === c.kind && tab.state.chosen.id === c.id, meta: metaOf(out ? t("assembly.not_installed") : c.sub, errBadge(errCount(f => (f.places || []).some(p => p.id === c.id))))});
        r.dataset.key = `${c.kind}:${c.id}`;
        if (out) r.classList.add("asm-out");
        r.addEventListener("click", () => tab.choose({kind: c.kind, id: c.id}));
        return r;
      });
      const hiddenCount = allConns.length - connRows.length;
      const connKids = [connRows.length ? K.list(connRows, {label: t("assembly.connections")}) : null, capped ? K.statusLine(t("assembly.more_conns", {count: plural(hiddenCount, "more connection")})) : null].filter(Boolean);
      sections.push(K.section(t("assembly.connections"), {quiet: true, count: capped ? allConns.length : undefined}, ...connKids));
    }
    const allParts = [...model.parts.values()].sort(byName);
    if (allParts.length) {
      const partRows = allParts.map(p => {
        const settled = Rows.settled(p, variant?.id ?? null), someVar = !variant && p.installed === false && Object.values(p.choices || {}).some(c => c.installed), out = settled.installed === false && !someVar;
        const r = K.row({title: p.name, icon: "component", selected: tab.state.chosen?.kind === "part" && tab.state.chosen.id === p.id, meta: metaOf(someVar ? t("assembly.in_variants") : out ? t("assembly.not_installed") : (settled.part?.comment || settled.part?.mpn || ""))});
        r.dataset.key = "part:" + p.id;
        if (out) r.classList.add("asm-out");
        r.addEventListener("click", () => tab.choose({kind: "part", id: p.id}));
        return r;
      });
      sections.push(K.section(t("assembly.loose_parts"), {quiet: true}, K.list(partRows, {label: t("assembly.loose_parts")})));
    }
    const top = sideBox.scrollTop;
    K.keepFocus(sideBox, () => sideBox.replaceChildren(...sections));
    sideBox.scrollTop = top;
  }

  // ------------------------------------------------------------------ Connections Windowed Table
  function endLabel(tab, end) {
    if (!Array.isArray(end)) return "";
    const instName = tab.state.model.instances.get(end[0])?.name || end[0];
    const faces = tab.state.boards.find(b => b.instance === end[0])?.interfaces
      || tab.state.report?.modules?.find(m => m.instance === end[0])?.interfaces || [];
    const faceName = faces.find(f => f.id === end[1])?.name || "";
    return faceName ? `${instName} ${faceName}` : instName;
  }

  function buildConnectionRows(tab, query) {
    const {model, report, filter} = tab.state, rows = [], q = query.trim().toLowerCase();
    const match = txt => !q || String(txt).toLowerCase().includes(q), bad = st => st === "open" || st === "unknown";
    let totalPins = 0, badPins = 0;
    for (const m of [...model.mates.values()].sort(byName)) {
      const mRows = (report?.rows || []).filter(r => r.mate === m.id);
      totalPins += Math.max(1, mRows.length); badPins += mRows.filter(r => bad(r.state)).length;
      const endsText = `${endLabel(tab, m.from)} → ${endLabel(tab, m.to)}`;
      const kept = mRows.filter(r => (filter === "all" || bad(r.state)) && match([m.name, endsText, r.from?.name, r.from?.role, r.from?.net, r.to?.name, r.to?.role, r.to?.net].join(" ")));
      if ((filter === "problems" && !kept.length) || (q && !match(m.name + " " + endsText) && !kept.length)) continue;
      rows.push({group: true, kind: "mate", id: m.id, title: m.name, sub: `${endsText} · ${harnessText(mateOf(tab, m.id))}`});
      for (const r of kept) rows.push({group: false, kind: "mate", id: m.id, row: r});
    }
    for (const run of [...model.runs.values()].sort(byName)) {
      const cable = cableOf(tab, run), wires = (report?.wires || []).filter(w => w.run === run.id);
      totalPins += Math.max(1, wires.length); badPins += wires.filter(w => bad(w.state)).length;
      const endsText = run.plugs.map(p => endLabel(tab, p.on)).join(" → ");
      const kept = wires.filter(w => (filter === "all" || bad(w.state)) && match([run.name, endsText, cable?.name, ...w.ends.map(e => (e?.name || "") + " " + (e?.net || ""))].join(" ")));
      if ((filter === "problems" && !kept.length) || (q && !match(run.name + " " + endsText + " " + (cable?.name || "")) && !kept.length)) continue;
      rows.push({group: true, kind: "run", id: run.id, title: run.name, sub: `${endsText} · ${cableText(cable)}`});
      for (const w of kept) rows.push({group: false, kind: "run", id: run.id, wire: w});
    }
    return {rows, totalPins, badPins};
  }

  const stateBadge = (state, via) => state === "open" ? K.badge(t("assembly.state.open"), "danger") : state === "unknown" ? K.badge(t("assembly.not_known"), "warning") : state === "unused" ? t("assembly.state.unused") : via ? t("assembly.state.through", {via}) : t("assembly.state.joined");

  function createConnectionsView(page, tab) {
    const bar = K.el("div", "ui-toolbar"), scroller = K.el("div", "asm-scroll"), tbl = K.el("table", "ui-table asm-table asm-conn-table");
    tbl.setAttribute("aria-label", t("assembly.connections"));
    const thead = K.el("thead"), hr = K.el("tr"), tbody = K.el("tbody");
    for (const label of [t("assembly.col.contact"), t("assembly.col.role"), t("assembly.col.net"), t("assembly.col.meets"), t("assembly.col.role"), t("assembly.col.net"), t("assembly.col.state")]) {
      const th = K.el("th", null, label); th.setAttribute("scope", "col"); hr.append(th);
    }
    thead.append(hr); tbl.append(thead, tbody); scroller.append(tbl); page.append(bar, scroller);
    let query = "";
    const seg = K.segmented([["all", t("assembly.all_n", {n: 0})], ["problems", t("assembly.problems_n", {n: 0})]], {value: tab.state.filter, size: "sm", label: t("assembly.filter_conn"), onChange: v => tab.set({filter: v})});
    const search = K.search({placeholder: t("assembly.search_conn"), label: t("assembly.search_conn"), onInput: v => { query = String(v?.target?.value ?? v ?? ""); update(); }});
    search.classList.add("asm-find");
    const showBtn = small(t("assembly.show_overview"), {run: () => tab.set({view: "overview"})});
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", t("assembly.connections"));
    bar.append(...K.toolbar([seg, search, "->", showBtn], {label: t("assembly.connections")}).childNodes);

    const isSelectedRow = item => {
      const c = tab.state.chosen;
      if (!c || c.kind !== item.kind || c.id !== item.id) return false;
      if (item.group) return !c.contact && c.wire == null;
      if (item.kind === "mate") return c.contact?.contact === item.row.from?.contact;
      return c.wire === item.wire.wire;
    };
    const chooseItem = item => {
      if (item.group) tab.choose({kind: item.kind, id: item.id});
      else if (item.kind === "mate") tab.choose({kind: "mate", id: item.id, contact: item.row.from ? {instance: item.row.from.instance, contact: item.row.from.contact} : undefined});
      else {
        const a = item.wire.ends[0];
        tab.choose({kind: "run", id: item.id, wire: item.wire.wire, contact: a ? {instance: a.instance, contact: a.contact} : undefined});
      }
    };
    const settleTableFocus = (restore = false, prevRow = null) => {
      const trs = [...tbody.querySelectorAll("tr[data-conn-row]")];
      if (!trs.length) return;
      const active = tbody.contains(document.activeElement) ? document.activeElement.closest("tr[data-conn-row]") : null;
      // An answer that comes later draws the table again: the focus stays on the row that had it, which need not be the chosen one.
      const chosen = (prevRow != null && trs.find(r => r.dataset.r === prevRow))
        || trs.find(r => r.getAttribute("aria-selected") === "true")
        || trs[0];
      const stop = active || chosen;
      for (const r of trs) r.tabIndex = r === stop ? 0 : -1;
      if (restore && stop && document.activeElement !== stop) stop.focus({preventScroll: true});
    };
    tbody.addEventListener("keydown", ev => {
      const tr = ev.target?.closest?.("tr[data-conn-row]");
      if (!tr) return;
      const trs = [...tbody.querySelectorAll("tr[data-conn-row]")], at = trs.indexOf(tr);
      if (at < 0) return;
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp" || ev.key === "Home" || ev.key === "End") {
        ev.preventDefault();
        const to = ev.key === "ArrowDown" ? Math.min(trs.length - 1, at + 1) : ev.key === "ArrowUp" ? Math.max(0, at - 1) : ev.key === "Home" ? 0 : trs.length - 1;
        for (const r of trs) r.tabIndex = r === trs[to] ? 0 : -1;
        trs[to]?.focus();
      } else if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault(); tr.click();
      }
    });

    const paintRow = (tr, item) => {
      tr.replaceChildren(); tr.removeAttribute("aria-selected"); tr.className = "";
      tr.dataset.connRow = "1";
      tr.tabIndex = -1;
      if (isSelectedRow(item)) tr.setAttribute("aria-selected", "true");
      tr.onclick = () => chooseItem(item);
      if (item.group) {
        const td = K.el("td", "asm-group"); td.colSpan = 7; td.append(K.el("strong", null, item.title), K.el("span", "ui-row-meta", item.sub)); tr.append(td);
        return;
      }
      if (item.kind === "mate") {
        const r = item.row, viaPart = r.via ? mateOf(tab, item.id)?.harness?.parts?.find(p => p.id === r.via)?.comment : null;
        for (const c of [r.from?.name || "–", r.from?.role || "–", r.from?.net || "–", r.to?.name || "–", r.to?.role || "–", r.to?.net || "–"]) tr.append(K.el("td", null, c));
        const stTd = K.el("td"); stTd.append(stateBadge(r.state, viaPart)); tr.append(stTd);
      } else {
        const w = item.wire, a = w.ends[0], b = w.ends[w.ends.length - 1];
        const pinA = a?.name && String(a.name) !== String(w.wire) ? `#${w.wire} · ${a.name}` : `#${w.wire}`;
        for (const c of [pinA, a?.role || "–", a?.net || "–", b?.name || "–", b?.role || "–", b?.net || "–"]) tr.append(K.el("td", null, c));
        const stTd = K.el("td"); stTd.append(stateBadge(w.state)); tr.append(stTd);
      }
    };
    const grid = tab.windowedTable(scroller, tbody, () => 7, paintRow, {rowHeight: 28, overscan: 10});

    function update() {
      const hadFocus = tbody.contains(document.activeElement);
      const prevRow = hadFocus ? document.activeElement.closest?.("tr[data-conn-row]")?.dataset?.r ?? null : null;
      const {rows, totalPins, badPins} = buildConnectionRows(tab, query);
      const btns = seg.querySelectorAll(".ui-segment");
      if (btns[0]) btns[0].textContent = t("assembly.all_n", {n: totalPins});
      if (btns[1]) btns[1].textContent = t("assembly.problems_n", {n: badPins});
      seg.select?.(tab.state.filter);
      search.setCount?.(query.trim() ? String(rows.filter(r => !r.group).length) : "");
      grid.refresh(rows);
      settleTableFocus(hadFocus, prevRow);
    }
    return {update, close() { grid.dispose(); }};
  }

  // ------------------------------------------------------------------ Quantities View
  const buildOf = ({state: {build}}) => Array.isArray(build) ? build.filter(b => b.quantity > 0) : build;
  async function exportTable(tab, kind) {
    try {
      const BOM = await G.WaffleLazy.need("WaffleBOM");
      const res = await tab.reader.ask("assembly.tables", {product: tab.given(), build: buildOf(tab), date: new Date().toISOString()}, {signal: tab.signal});
      const table = res.quantities, name = (tab.host.project().name || "Product") + "-quantities." + kind;
      const data = kind === "csv" ? BOM.csv(table) : kind === "html" ? BOM.html(table) : BOM.xlsx(table);
      if (tab.host.exportFile) { if (await tab.host.exportFile(name, data) === false) return; }
      else tab.host.info(t("assembly.export.prepared", {name}));
    } catch (e) { if (e?.name !== "AbortError") tab.host.info(e.message); }
  }

  async function exportConnections(tab) {
    try {
      const BOM = await G.WaffleLazy.need("WaffleBOM");
      const res = await tab.reader.ask("assembly.tables", {product: tab.given(), build: buildOf(tab), date: new Date().toISOString()}, {signal: tab.signal});
      const activeId = tab.state.variant?.id ?? null;
      const entry = (res.connections || []).find(c => (c.variant ?? null) === activeId) || res.connections?.[0];
      if (!entry) return;
      const name = (tab.host.project().name || "Product") + "-connections.csv";
      const data = BOM.csv(entry.table);
      if (tab.host.exportFile) { if (await tab.host.exportFile(name, data) === false) return; }
      else tab.host.info(t("assembly.export.prepared", {name}));
    } catch (e) { if (e?.name !== "AbortError") tab.host.info(e.message); }
  }

  async function exportStep(tab) {
    try {
      const product = tab.given(), variant = tab.state.variant?.id ?? null;
      if (typeof tab.reader.models === "function") await tab.reader.models(product, {use: "step", variant, signal: tab.signal});
      if (tab.signal.aborted) return;
      const res = await tab.reader.ask("assembly.step", {product, variant}, {signal: tab.signal});
      if (tab.signal.aborted || !res) return;
      const name = res.name || (tab.host.project().name || "Product") + ".step";
      if (tab.host.exportFile && await tab.host.exportFile(name, res.data, {manufacturing: true}) === false) return;
      tab.host.info([t("assembly.export.step_done", {name, boards: plural(res.stats?.placedBoards ?? 0, "board")}), ...res.notes].join(" "));
    } catch (e) { if (e?.name !== "AbortError") tab.host.info(e.message); }
  }

  const exportMenuItems = tab => [
    {label: t("assembly.export.step"), enabled: !tab.state.reading && tab.state.model.instances.size > 0, run: () => exportStep(tab)},
    {label: t("assembly.export.connections"), enabled: !tab.state.reading && tab.state.model.instances.size > 0, run: () => exportConnections(tab)},
    {label: t("assembly.export.qty_csv"), enabled: !tab.state.reading && tab.state.model.instances.size > 0, run: () => exportTable(tab, "csv")},
    {label: t("assembly.export.qty_xlsx"), enabled: !tab.state.reading && tab.state.model.instances.size > 0, run: () => exportTable(tab, "xlsx")},
    {label: t("assembly.export.qty_html"), enabled: !tab.state.reading && tab.state.model.instances.size > 0, run: () => exportTable(tab, "html")}
  ];

  // build: what the page counts for, as in Quantities.
  async function openCablePage(tab, cable, build) {
    try {
      const {name, html} = await tab.reader.ask("assembly.cableSheet", {product: tab.given(), cable, build, date: new Date().toISOString()}, {signal: tab.signal});
      if (tab.host.exportFile) await tab.host.exportFile(name, html);
      else tab.host.info(t("assembly.export.prepared", {name}));
    } catch (e) { if (e?.name !== "AbortError") tab.host.info(e.message); }
  }

  function styleQtyTable(tblWrap, numStartIdx, numCount, widths = []) {
    const ths = tblWrap.querySelectorAll("th");
    for (let i = 0; i < numCount; i++) ths[numStartIdx + i]?.classList.add("is-number");
    widths.forEach((w, i) => { if (w && ths[i]) ths[i].style.inlineSize = w; });
    const tbl = tblWrap.querySelector("table");
    if (tbl && numCount > 4) tbl.style.minInlineSize = (420 + numCount * 64) + "px";
  }
  const cell = (text, cls = null) => { const td = K.el("td", cls, text); if (text && text !== "–") td.title = String(text); return td; };

  function paintQuantities(page, tab, uiState) {
    const {quantities: q, jobs, productVariants, build} = tab.state, hasVs = productVariants.length > 0, oneMode = uiState.qtyMode === "one";
    const exportBtn = K.menuButton(t("assembly.export"), exportMenuItems(tab));
    const barItems = hasVs ? [
      K.segmented([["one", t("assembly.one_product")], ["build", t("assembly.this_build")]], {value: uiState.qtyMode, size: "sm", label: t("assembly.count_for"), onChange: v => { uiState.qtyMode = v; paintQuantities(page, tab, uiState); }}),
      "->", small(t("assembly.change_numbers"), {run: () => tab.command("assembly-build-numbers")}), exportBtn
    ] : [K.statusLine(t("assembly.for_products", {count: plural(typeof build === "number" ? build : 1, "product")})), "->", exportBtn];
    const bar = K.toolbar(barItems, {label: t("assembly.tab.quantities")}), body = K.el("div", "asm-quantities");
    if (!q) { body.append(K.statusLine(t("assembly.counting"))); page.replaceChildren(bar, body); return; }

    const builds = q.builds || [{id: null, name: t("assembly.base_design"), quantity: typeof build === "number" ? build : 1}], multi = builds.length > 1;
    const numCols = multi ? [...builds.map(b => oneMode ? b.name : `${b.name} × ${b.quantity}`), ...(oneMode ? [] : [t("assembly.col.total")])] : [t("assembly.col.each"), t("assembly.col.total")];
    const pctNum = (totalPct, n) => Array.from({length: n}, () => (totalPct / Math.max(1, n)).toFixed(1) + "%");
    const fillNums = (tr, item) => {
      if (multi) {
        builds.forEach((b, i) => { const val = oneMode ? (b.quantity ? Math.round((item.by?.[i] || 0) / b.quantity) : 0) : (item.by?.[i] || 0); tr.append(K.el("td", "is-number", val ? String(val) : "–")); });
        if (!oneMode) tr.append(K.el("td", "is-number", String(item.quantity ?? 0)));
      } else tr.append(K.el("td", "is-number", item.each != null ? String(item.each) : "–"), K.el("td", "is-number", String(item.quantity ?? 0)));
    };
    if (!q.complete) body.append(K.notice({tone: "warning", text: t("assembly.qty.incomplete")}));
    if (q.own > 0) body.append(K.notice({tone: "info", text: t("assembly.qty.own", {count: plural(q.own, "part")})}));
    const jobByKey = new Map((jobs?.jobs || []).map(j => [j.key, j]));
    const boardsTbl = K.analysisTable([t("assembly.col.board"), t("assembly.col.rev"), t("assembly.col.size_stack"), t("assembly.col.fitted_as"), ...numCols], q.boards, b => {
      const tr = K.el("tr"), facts = jobByKey.get(b.job)?.facts;
      const spec = facts ? [facts.layers ? facts.layers + "L" : "", facts.size ? `${facts.size[0]}×${facts.size[1]} mm` : ""].filter(Boolean).join(", ") : "–";
      tr.append(cell(b.name), cell(revLabel(b.revision)), cell(spec || "–"), cell(b.variant?.name || t("assembly.base_design")));
      fillNums(tr, b); return tr;
    }, {tableClass: "ui-table asm-table", empty: t("assembly.qty.no_boards")});
    styleQtyTable(boardsTbl, 4, numCols.length, ["18%", "9%", "17%", "14%", ...pctNum(42, numCols.length)]);
    body.append(K.section(t("assembly.boards_order"), {count: q.boards.length}, boardsTbl));
    if (q.cables?.length) {
      const supText = {parts: t("assembly.supply.parts"), drawing: t("assembly.supply.drawing"), ready: t("assembly.supply.ready")};
      const hasOwner = q.cables.some(c => c.owner || c.usedIn || c.product);
      const cols = hasOwner
        ? [t("assembly.col.cable"), t("assembly.col.description"), t("assembly.col.used_in"), t("assembly.col.supplied"), ...numCols, ""]
        : [t("assembly.col.cable"), t("assembly.col.description"), t("assembly.col.supplied"), ...numCols, ""];
      const cableTbl = K.analysisTable(cols, q.cables, c => {
        const tr = K.el("tr"), actTd = K.el("td"), hasOwnCable = tab.state.model.cables.has(c.cable);
        if (hasOwnCable) actTd.append(small(t("assembly.cable_page"), {run: () => openCablePage(tab, c.cable, buildOf(tab))}));
        tr.append(cell(c.name), cell(c.text));
        if (hasOwner) tr.append(cell(c.owner?.name || c.usedIn || c.product || tab.host.project().name || "–"));
        tr.append(cell(supText[c.supply] || c.supply));
        fillNums(tr, c); tr.append(actTd); return tr;
      }, {tableClass: "ui-table asm-table"});
      styleQtyTable(cableTbl, hasOwner ? 4 : 3, numCols.length, hasOwner
        ? ["11%", "17%", "11%", "10%", ...pctNum(33, numCols.length), "18%"]
        : ["13%", "21%", "11%", ...pctNum(36, numCols.length), "19%"]);
      body.append(K.section(t("assembly.cables_make"), {count: q.cables.length}, cableTbl));
    }
    if (q.harness?.length) {
      const harTbl = K.analysisTable([t("assembly.col.harness"), t("assembly.col.connection"), t("assembly.col.wires"), ...numCols], q.harness, h => {
        const tr = K.el("tr"); tr.append(cell(h.name), cell(h.installed || ""), K.el("td", "is-number", String(h.wires ?? 0))); fillNums(tr, h); return tr;
      }, {tableClass: "ui-table asm-table"});
      styleQtyTable(harTbl, 2, numCols.length + 1, ["24%", "26%", "10%", ...pctNum(40, numCols.length)]);
      body.append(K.section(t("assembly.harnesses"), {count: q.harness.length}, harTbl));
    }
    const partsTbl = K.analysisTable([t("assembly.col.comment"), t("assembly.col.footprint"), t("assembly.col.mpn"), t("assembly.col.manufacturer"), ...numCols], q.parts, p => {
      const tr = K.el("tr"); tr.append(cell(p.comment || "–"), cell(p.footprint || "–"), cell(p.mpn || "–"), cell(p.manufacturer || "–")); fillNums(tr, p); return tr;
    }, {tableClass: "ui-table asm-table", empty: t("assembly.qty.no_parts")});
    styleQtyTable(partsTbl, 4, numCols.length, ["18%", "14%", "14%", "12%", ...pctNum(42, numCols.length)]);
    body.append(K.section(t("assembly.parts_buy"), {count: q.parts.length}, partsTbl));
    K.keepFocus(page, () => page.replaceChildren(bar, body));
  }

  // ------------------------------------------------------------------ Bottom Details Panel
  function groupActiveFindings(active, report) {
    const groups = new Map();
    for (const f of active || []) {
      const raw = f.raw || (report?.findings || []).find(r => f.key.endsWith(r.key)), owner = raw?.owner;
      const normCause = f.check === "assembly.cable-unjudged" || /assumed/i.test(f.text || "") ? `${f.check}|${owner?.project || ""}|${f.severity}|assumed`
        : `${f.check}|${owner?.project || ""}|${f.severity}|${f.text}`;
      let g = groups.get(normCause);
      if (!g) { g = {lead: f, raw, owner, list: [], placeCount: 0}; groups.set(normCause, g); }
      g.list.push(f);
      g.placeCount += Math.max(1, raw?.places?.length || 1);
    }
    return [...groups.values()];
  }

  function paintProblemsDetail(tab) {
    const {findings, report, model, variant} = tab.state, rows = [];
    for (const grp of groupActiveFindings(findings?.active, report)) {
      const {lead: f, raw, owner, list, placeCount} = grp;
      const secondary = [];
      if (owner) secondary.push({label: t("assembly.open_name", {name: owner.name}), run: () => tab.openChild({name: owner.name, project: {id: owner.project}})});
      if (f.check === "assembly.child-newer") secondary.push({label: t("assembly.review_update"), run: () => tab.command("assembly-review-update", raw?.meta?.source)});
      if (f.check === "assembly.cable-loose" && raw?.meta?.path && variant && !model.readOnly) secondary.push({label: t("assembly.leave_out_too"), run: () => tab.edit([{op: "choose", id: raw.meta.path, variant: variant.id, values: {installed: false}}])});
      const acts = [];
      if (secondary.length === 1) acts.push(small(secondary[0].label, {run: secondary[0].run}));
      else if (secondary.length > 1) acts.push(K.menuButton(t("assembly.actions"), secondary, {size: "sm"}));
      if (!f.final && !model.readOnly) acts.push(small(t("assembly.waive"), {run: () => tab.waiveFinding(f)}));
      const placesTotal = list.length > 1 ? list.length : placeCount;
      const hasPlacesInText = /\bAt \d+ places?\b/i.test(String(f.text || ""));
      const r = K.row({
        title: f.text,
        detail: [owner && t("assembly.detail.in_owner", {name: owner.name}), placesTotal > 1 && !hasPlacesInText && t("assembly.detail.at_places", {count: plural(placesTotal, "place")})].filter(Boolean).join(" · ") || null,
        lead: K.dot(severityTone(f.severity), {label: f.severity}), actions: acts, reveal: false
      });
      r.dataset.key = "prob:" + f.key;
      r.addEventListener("click", ev => {
        if (ev.target.closest("button")) return;
        const pl = (f.places || [])[0];
        if (pl?.path) tab.choose({kind: "instance", id: pl.path});
        else if (pl?.id && model.mates.has(pl.id)) tab.choose({kind: "mate", id: pl.id});
        else if (pl?.id && model.runs.has(pl.id)) tab.choose({kind: "run", id: pl.id});
      });
      rows.push(r);
    }
    const diagGroups = new Map();
    for (const d of findings?.diagnostics || []) {
      const msg = plainDiagText(d.text);
      diagGroups.set(msg, (diagGroups.get(msg) || 0) + 1);
    }
    for (const [msg, n] of diagGroups) {
      const r = K.row({title: msg, detail: n > 1 && !/\bAt \d+ places?\b/i.test(msg) ? t("assembly.detail.at_places", {count: plural(n, "place")}) : null, lead: K.dot("warning", {label: "Note"}), reveal: false});
      r.dataset.key = "diag:" + msg.slice(0, 32);
      rows.push(r);
    }
    for (const {violation: v, record: rec} of findings?.waived || []) {
      const acts = rec?.store !== "child" && rec?.id && !model.readOnly ? [small(t("assembly.remove_waiver"), {run: () => tab.removeWaiver(rec.id)})] : [];
      const r = K.row({title: v.text, detail: rec?.from ? t("assembly.detail.waived_in", {from: rec.from, note: rec.note || ""}) : t("assembly.detail.waived_note", {note: rec?.note || ""}), meta: metaOf(K.badge(t("assembly.waived"), "info")), actions: acts, reveal: false});
      r.dataset.key = "waived:" + (rec?.id || v.key);
      rows.push(r);
    }
    for (const st of findings?.stale || []) {
      const rec = st.record || st;
      const r = K.row({title: rec.title || rec.check, detail: rec.note || "", meta: metaOf(K.badge(t("assembly.stale"), "warning")), actions: !model.readOnly ? [small(t("assembly.remove_waiver"), {run: () => tab.removeWaiver(rec.id)})] : [], reveal: false});
      r.dataset.key = "stale:" + rec.id;
      rows.push(r);
    }
    const emptyText = model.mates.size || model.runs.size ? t("assembly.all_joined") : t("assembly.no_connections");
    let content;
    if (rows.length) {
      const list = K.list(rows, {label: t("assembly.problems_hints")});
      delete list.dataset.columns;
      list.dataset.wrap = "";
      content = list;
    } else {
      content = K.statusLine(emptyText);
    }
    return [K.section(t("assembly.problems_hints"), {count: rows.length || undefined}, content)];
  }

  function paintSourceDetail(tab, srcId) {
    const {model, variant} = tab.state, src = model.sources.get(srcId);
    if (!src) return paintProblemsDetail(tab);
    const mine = [...model.instances.values()].filter(i => Rows.settled(i, variant?.id ?? null).source === srcId).sort(byName);
    const supplySel = K.select([["made", t("assembly.supply.made")], ["bought", t("assembly.supply.bought")], ["none", t("assembly.supply.none")]], {
      value: src.supply || "made", disabled: model.readOnly, label: t("assembly.detail.supply"),
      onChange: v => tab.edit([{op: "set", id: src.id, values: {supply: v === "made" ? undefined : v}}])
    });
    supplySel.dataset.key = "src-supply";
    const acts = [
      small(t("assembly.open_board"), {run: () => tab.openChild(src)}),
      !model.readOnly && small(t("assembly.review_update"), {run: () => tab.command("assembly-review-update", src.id)}),
      !model.readOnly && src.pcb !== null && small(t("assembly.contacts"), {run: () => tab.command("assembly-contacts", src.id)}),
      !model.readOnly && small(t("assembly.locate"), {run: () => tab.command("assembly-locate", src.id)})
    ].filter(Boolean);
    const left = K.section(src.name, {actions: acts}, K.propRow(t("assembly.detail.revision"), revLabel(src.revision)), K.propRow(t("assembly.detail.project"), src.project.path || src.project.id), K.propRow(t("assembly.detail.supply"), supplySel));
    const instRows = mine.map(i => {
      const r = K.row({title: i.name, icon: src.pcb === null ? "project" : "board", meta: metaOf(variantName(tab, i.id))});
      r.dataset.key = "src-inst:" + i.id;
      r.addEventListener("click", () => tab.choose({kind: "instance", id: i.id}));
      return r;
    });
    const cols = K.el("div", "asm-cols"); cols.append(left, K.section(t("assembly.installed"), {count: mine.length}, K.list(instRows, {label: t("assembly.installed")})));
    return [cols];
  }

  function paintInstanceDetail(tab, path, uiState, onToggleMod, loadSourceChoices, {compact3d = false} = {}) {
    const {model, report, boards, variant} = tab.state, deep = path.includes("/");
    const node = (report?.tree || []).find(n => n.path === path), inst = !deep ? model.instances.get(path) : null;
    const settled = inst ? Rows.settled(inst, variant?.id ?? null) : null;
    const src = settled ? model.sources.get(settled.source) : (inst ? model.sources.get(inst.source) : null);
    const board = boards.find(b => b.instance === path);
    if (deep ? !node : !inst) return paintProblemsDetail(tab);
    const name = node?.name || inst?.name || path, installed = node ? node.installed : inst?.installed !== false;
    if (deep) {
      const decider = node?.by?.name || t("assembly.detail.product");
      return [K.section(name, {}, K.notice({tone: "info", text: t("assembly.decides", {name: decider}), actions: [K.button(t("assembly.open_name", {name: decider}), {size: "sm", run: () => tab.openChild({name: decider, project: {id: node?.by?.project || node?.project}})})]}),
        K.propRow(t("assembly.detail.board"), (node?.title || name) + " " + revLabel(node?.revision)), K.propRow(t("assembly.variant"), variantName(tab, path)))];
    }
    if (!installed && variant) {
      const whyBox = K.el("div"); whyBox.append(K.statusLine(t("assembly.detail.checking_why")));
      void tab.reader.ask("assembly.why", {product: tab.given(), variant: variant.id, path}, {signal: tab.signal}).then(res => {
        if (tab.signal.aborted || !whyBox.isConnected) return;
        const steps = (res?.steps || []).map((st, idx) => K.row({role: "listitem", title: st.product + (st.variant ? ", " + st.variant : ""), detail: st.says, meta: idx === 0 && st.here ? metaOf(K.badge(t("assembly.detail.decided_here"), "info")) : null}));
        whyBox.replaceChildren(steps.length ? K.list(steps, {role: "list", label: t("assembly.detail.why")}) : K.statusLine(t("assembly.detail.not_in_var", {name: variant.name})));
      }, () => { /* silent: probe */ if (!tab.signal.aborted && whyBox.isConnected) whyBox.replaceChildren(K.statusLine(t("assembly.detail.not_in_var", {name: variant.name}))); });
      const left = K.section(name, {actions: !model.readOnly ? [small(t("assembly.install_in", {name: variant.name}), {run: () => tab.edit([{op: "choose", id: inst.id, variant: variant.id, values: {installed: true}}])})] : []},
        K.propRow(variant.name, t("assembly.not_installed")), K.propRow(t("assembly.base_design"), inst.installed === false ? t("assembly.not_installed") : t("assembly.installed")));
      const cols = K.el("div", "asm-cols"); cols.append(left, K.section(t("assembly.why_out", {name}), {}, whyBox)); return [cols];
    }
    const mutActs = [
      !model.readOnly && variant && {label: t("assembly.leave_out", {name: variant.name}), run: () => tab.edit([{op: "choose", id: inst.id, variant: variant.id, values: {installed: false}}])},
      !model.readOnly && {label: variant ? t("assembly.remove_all") : t("assembly.remove"), run: () => uiState.remove(inst.id)}
    ].filter(Boolean);
    const acts = [
      src && src.pcb !== null && small(t("assembly.open_board"), {run: () => tab.openChild(src)}),
      mutActs.length > 1 ? K.menuButton(t("assembly.actions"), mutActs, {size: "sm"}) : mutActs.length === 1 ? small(mutActs[0].label, {run: mutActs[0].run}) : null
    ].filter(Boolean);
    const nameField = K.field({value: inst.name, disabled: model.readOnly, label: t("assembly.detail.name")});
    nameField.dataset.key = "inst-name";
    nameField.addEventListener("change", () => {
      const name = nameField.value.trim();
      if (!name) nameField.value = inst.name;
      else if (name !== inst.name) void tab.edit([{op: "set", id: inst.id, values: {name}}]);
    });

    const cKey = sourceCacheKey(src);
    if (src && !uiState.choiceCache.has(cKey)) void loadSourceChoices(src, board?.child);
    const vList = uiState.choiceCache.get(cKey)?.variants || board?.variants || [];
    let variantCtrl = variantName(tab, path);
    if (vList.length) {
      if (variant) {
        const stored = inst.choices && Object.hasOwn(inst.choices, variant.id) ? inst.choices[variant.id] : null;
        const baseVarName = inst.variant ? (vList.find(v => v.id === inst.variant)?.name || inst.variant) : null;
        const baseOpt = baseVarName ? t("assembly.as_base_of", {name: baseVarName}) : t("assembly.as_base");
        const opts = [["@base", baseOpt], ["@none", t("assembly.base_design")], ...vList.map(v => [v.id, v.name])];
        const curVal = stored && Object.hasOwn(stored, "variant") ? (stored.variant === null ? "@none" : stored.variant) : "@base";
        const sel = K.select(opts, {
          value: curVal, disabled: model.readOnly, label: t("assembly.variant"),
          onChange: v => tab.edit([v === "@base" ? {op: "choose", id: inst.id, variant: variant.id, clear: ["variant"]} : {op: "choose", id: inst.id, variant: variant.id, values: {variant: v === "@none" ? null : v}}])
        });
        sel.dataset.key = "inst-variant";
        variantCtrl = sel;
      } else {
        const opts = [["", t("assembly.base_design")], ...vList.map(v => [v.id, v.name])];
        const sel = K.select(opts, {
          value: inst.variant || "", disabled: model.readOnly, label: t("assembly.variant"),
          onChange: v => tab.edit([{op: "set", id: inst.id, values: {variant: v || null}}])
        });
        sel.dataset.key = "inst-variant";
        variantCtrl = sel;
      }
    }

    const left = K.section(variant ? `${name} · ${variant.name}` : name, {actions: acts}, K.propRow(t("assembly.detail.name"), nameField), K.propRow(src?.pcb === null ? t("assembly.detail.product") : t("assembly.detail.board"), (src?.name || "") + " " + revLabel(src?.revision)), K.propRow(t("assembly.variant"), variantCtrl));
    if (compact3d) return [left];
    let right;
    if (src?.pcb === null) {
      const kids = (report?.tree || []).filter(x => x.up === path), isOpen = uiState.openModules.has(path);
      const kidRows = kids.map(k => {
        const r = K.row({title: k.name, icon: k.product ? "project" : "board", meta: metaOf(k.variant?.name, revLabel(k.revision))});
        r.dataset.key = "inside:" + k.path;
        r.addEventListener("click", () => tab.choose({kind: "instance", id: k.path}));
        return r;
      });
      right = K.section(t("assembly.detail.inside"), {actions: [small(isOpen ? t("assembly.detail.close") : t("assembly.detail.show_inside"), {run: () => onToggleMod(path)}), small(t("assembly.open_name", {name: src.name || t("assembly.detail.product")}), {run: () => tab.openChild(src)})], note: t("assembly.decides", {name: src.name + " " + revLabel(src.revision)})}, kidRows.length ? K.list(kidRows, {label: t("assembly.detail.inside")}) : K.statusLine(t("assembly.detail.no_inside")));
    } else {
      const emptySet = new Set(Rows.settled(inst, variant?.id ?? null).empty || []), faces = board?.interfaces || [];
      const faceRows = faces.map(f => {
        const isEmpty = emptySet.has(f.id) || emptySet.has(f.name);
        const toggleEmpty = () => {
          const next = new Set(emptySet); if (isEmpty) { next.delete(f.id); next.delete(f.name); } else next.add(f.id);
          const list = [...next];
          void tab.edit([variant ? {op: "choose", id: inst.id, variant: variant.id, values: {empty: list}} : {op: "set", id: inst.id, values: {empty: list.length ? list : undefined}}]);
        };
        const rActs = !model.readOnly ? [
          K.menuButton(t("assembly.actions"), [
            {label: t("assembly.connect"), run: () => tab.command("assembly-connect")},
            {label: t("assembly.joint_stmt"), run: async () => (await G.WaffleLazy.need("WaffleAssemblyDialogs")).jointStatement(tab, inst.id, f.id)},
            {label: isEmpty ? t("assembly.clear_empty") : t("assembly.stays_empty"), run: toggleEmpty}
          ], {size: "sm"})
        ] : [];
        const r = K.row({role: "listitem", title: f.name, icon: "link", meta: metaOf(isEmpty && K.badge(t("assembly.stays_empty"), "info"), plural(f.contacts?.length || 0, "contact")), actions: rActs, reveal: false});
        r.dataset.key = "face:" + f.id;
        return r;
      });
      right = K.section(t("assembly.detail.connectors"), {}, faceRows.length ? K.list(faceRows, {role: "list", label: t("assembly.detail.connectors")}) : K.statusLine(t("assembly.detail.no_connectors")));
    }
    const cols = K.el("div", "asm-cols"); cols.append(left, right); return [cols];
  }

  function paintMateDetail(tab, mateId, activeContact, uiState, cleanups) {
    const {model, report} = tab.state, mate = mateOf(tab, mateId);
    if (!mate) return paintProblemsDetail(tab);
    const mRows = (report?.rows || []).filter(r => r.mate === mateId);
    const acts = !model.readOnly ? [
      small(t("assembly.edit"), {run: async () => (await G.WaffleLazy.need("WaffleAssemblyDialogs")).connect(tab, mateId)}),
      small(t("assembly.copy_pairing"), {run: () => tab.command("assembly-copy-pairing", mateId)}),
      small(t("assembly.remove"), {run: () => uiState.remove(mateId)})
    ] : [];
    const head = K.section(mate.name, {actions: acts, note: harnessText(mate) + (mate.partIsBoard ? " · " + t("assembly.detail.mounted_board") : "")});
    const faceBox = K.el("div");
    const drawn = Face.draw(faceBox, {
      sides: [
        {title: model.instances.get(mate.from[0])?.name || t("assembly.col.from"), up: "up", contacts: mRows.map(r => ({id: r.from.contact, name: r.from.name, at: r.from.at, fitted: r.from.fitted, net: r.from.net}))},
        {title: model.instances.get(mate.to[0])?.name || t("assembly.col.to"), up: "down", contacts: mRows.map(r => ({id: r.to.contact, name: r.to.name, at: r.to.at, fitted: r.to.fitted, net: r.to.net}))}
      ],
      pairs: mRows.map(r => ({from: r.from.contact, to: r.to.contact, state: r.state, via: r.via ? mate.harness?.parts?.find(p => p.id === r.via)?.comment : undefined})),
      chosen: activeContact?.contact ?? null, label: mate.name
    }, {choose: cid => { const hit = mRows.find(r => r.from.contact === cid || r.to.contact === cid); if (hit) tab.choose({kind: "mate", id: mateId, contact: {instance: hit.from.instance, contact: hit.from.contact}}); }});
    cleanups.push(() => drawn.close());

    let right;
    if (activeContact && report) {
      const tr = S.trace(report, activeContact.instance, activeContact.contact);
      const stepRows = (tr.rows || []).map((r, idx) => K.row({role: "listitem", title: `${r.from?.name || "?"} (${r.from?.net || "–"}) → ${r.to?.name || "?"} (${r.to?.net || "–"})`, lead: K.count(idx + 1), meta: metaOf(stateBadge(r.state))}));
      right = K.section(t("assembly.detail.signal_path"), {actions: [small(t("assembly.detail.all_contacts"), {run: () => tab.choose({kind: "mate", id: mateId})})]}, stepRows.length ? K.list(stepRows, {role: "list", label: t("assembly.detail.signal_path")}) : K.statusLine(t("assembly.detail.single_contact")));
    } else {
      const pinTbl = K.analysisTable([t("assembly.col.from"), t("assembly.col.net"), t("assembly.col.to"), t("assembly.col.net"), t("assembly.col.state")], mRows, (r, idx = mRows.indexOf(r)) => {
        const tr = K.el("tr"); tr.tabIndex = idx === 0 ? 0 : -1;
        tr.append(K.el("td", null, r.from?.name || "–"), K.el("td", null, r.from?.net || "–"), K.el("td", null, r.to?.name || "–"), K.el("td", null, r.to?.net || "–"));
        const st = K.el("td"); st.append(stateBadge(r.state)); tr.append(st);
        const activate = () => tab.choose({kind: "mate", id: mateId, contact: {instance: r.from.instance, contact: r.from.contact}});
        tr.addEventListener("click", activate);
        tr.addEventListener("keydown", ev => {
          if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); activate(); return; }
          if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
          ev.preventDefault();
          const trs = [...pinTbl.querySelectorAll("tbody tr")], at = trs.indexOf(tr);
          const to = ev.key === "ArrowDown" ? Math.min(trs.length - 1, at + 1) : Math.max(0, at - 1);
          for (const x of trs) x.tabIndex = x === trs[to] ? 0 : -1;
          trs[to]?.focus();
        });
        return tr;
      }, {tableClass: "ui-table asm-table", empty: t("assembly.detail.no_pins")});
      ["18%", "22%", "18%", "22%", "20%"].forEach((w, i) => { const th = pinTbl.querySelectorAll("th")[i]; if (th) th.style.inlineSize = w; });
      pinTbl.classList.add("asm-contacts");
      right = K.section(t("assembly.detail.contacts_sec"), {count: mRows.length}, pinTbl);
    }
    const cols = K.el("div", "asm-cols"); cols.dataset.face = ""; cols.append(faceBox, right);
    return [head, cols];
  }

  function paintRunDetail(tab, runId, uiState, cleanups) {
    const {model, report, fit} = tab.state, run = model.runs.get(runId);
    if (!run) return paintProblemsDetail(tab);
    const cable = cableOf(tab, run), wires = (report?.wires || []).filter(w => w.run === runId);
    const cableInfo = (report?.cables || []).find(c => c.run === runId), routeInfo = (fit?.cables || []).find(c => c.run === runId);
    const acts = [
      !model.readOnly && small(t("assembly.edit"), {run: async () => (await G.WaffleLazy.need("WaffleAssemblyDialogs")).connect(tab, runId)}),
      cable && small(t("assembly.cable_page"), {run: () => openCablePage(tab, cable.id, [{variant: tab.state.variant?.id ?? null, quantity: 1}])}),
      !model.readOnly && cableInfo?.wiring && small(t("assembly.accept_wiring"), {run: () => tab.edit([{op: "accept_wiring", run: runId, wiring: cableInfo.wiring, variant: tab.state.variant?.id ?? null}])}),
      !model.readOnly && small(t("assembly.remove"), {run: () => uiState.remove(runId)})
    ].filter(Boolean);
    const spanText = routeInfo?.spans?.[0]?.needs != null ? " · " + t("assembly.detail.cable_needs", {n: routeInfo.spans[0].needs}) : "";
    const supText = {parts: t("assembly.supply.parts"), drawing: t("assembly.supply.drawing"), ready: t("assembly.supply.ready")};
    const head = K.section(run.name, {actions: acts, note: cableText(cable) + spanText});
    const metaCol = K.el("div");
    metaCol.append(
      K.propRow(t("assembly.col.cable"), cable?.name || run.name),
      K.propRow(t("assembly.col.supplied"), supText[cable?.supply] || cable?.supply || "–"),
      K.propRow(t("assembly.detail.ends"), run.plugs.map(p => model.instances.get(p.on[0])?.name || p.on[0]).join(" → "))
    );
    if (cableInfo?.assumed) metaCol.append(K.notice({tone: "info", title: t("assembly.assumed"), text: t("assembly.assumed_text")}));
    const stripBox = K.el("div");
    const plugs = run.plugs.map((p, i) => ({title: model.instances.get(p.on[0])?.name || ("End " + (i + 1)), face: cable?.ends?.find(e => e.id === p.id)?.face || "front"}));
    const drawn = Face.drawStrip(stripBox, {
      title: run.name, kind: cable?.kind || "ribbon", ways: cable?.ways || wires.length,
      plugs, wires: wires.map(w => ({wire: w.wire, ends: w.ends, state: w.state, fault: w.state === "open"})),
      chosen: tab.state.chosen?.wire ?? null, label: t("assembly.cable") + " " + run.name
    }, {choose: idx => tab.choose({kind: "run", id: runId, wire: wires[idx]?.wire ?? idx + 1})});
    cleanups.push(() => drawn.close());
    const cols = K.el("div", "asm-cols"); cols.append(metaCol, stripBox);
    return [head, cols];
  }

  function paintPartDetail(tab, partId, uiState) {
    const {model, variant} = tab.state, part = model.parts.get(partId);
    if (!part) return paintProblemsDetail(tab);
    const settled = Rows.settled(part, variant?.id ?? null);
    const qty = inlineNumber({stepper: true, key: "part-qty", value: settled.quantity || 1, min: 1, max: Rows.LIMIT.quantity, disabled: model.readOnly, label: t("assembly.detail.quantity"), host: tab.host,
      commit: n => tab.edit([variant ? {op: "choose", id: part.id, variant: variant.id, values: {quantity: n}} : {op: "set", id: part.id, values: {quantity: n}}])});
    return [K.section(part.name, {actions: !model.readOnly ? [small(t("assembly.remove"), {run: () => uiState.remove(partId)})] : []},
      K.propRow(t("assembly.detail.quantity"), qty), K.propRow(t("assembly.col.comment"), settled.part?.comment || "–"), K.propRow(t("assembly.col.mpn"), settled.part?.mpn || "–"),
      K.propRow(t("assembly.col.manufacturer"), settled.part?.manufacturer || "–"), ...(settled.thickness != null ? [K.propRow(t("assembly.detail.thickness"), settled.thickness + " mm")] : []))];
  }

  // ------------------------------------------------------------------ Top Bar, Foot & 3D helpers
  function paintTopBar(topBar, tab) {
    const {model, productVariants, variant, build} = tab.state, hasVs = productVariants.length > 0, ro = model.readOnly;
    const hasContent = model.sources.size > 0 || model.instances.size > 0 || model.parts.size > 0;
    const addCtrl = hasContent ? K.menuButton(t("assembly.add_menu"), [
      {label: t("assembly.add"), run: () => tab.command("assembly-add-board")},
      {label: t("assembly.add_part"), run: () => tab.command("assembly-add-part")},
      {label: t("assembly.publish_conn"), run: () => tab.command("assembly-publish-connector")}
    ], {variant: "secondary"}) : K.button(t("assembly.add"), {size: "sm", run: () => tab.command("assembly-add-board")});
    addCtrl.dataset.key = "bar-add";
    addCtrl.disabled = ro;
    const items = [
      addCtrl,
      K.button(t("assembly.connect"), {size: "sm", disabled: ro || model.instances.size < 2, run: () => tab.command("assembly-connect")}),
      K.button(t("assembly.refresh"), {size: "sm", variant: "quiet", run: () => tab.refresh({compare: true})}),
      K.menuButton(t("assembly.export"), exportMenuItems(tab))
    ];
    if ((tab.host.project().releases || []).some(r => r?.build?.format === "waffle-build-1")) items.push(K.button(t("assembly.releases"), {size: "sm", variant: "quiet", run: () => tab.command("assembly-releases")}));
    items.push("->");
    if (hasVs) {
      const varSel = K.select([["", t("assembly.base_design")], ...productVariants.map(v => [v.id, v.name])], {value: variant?.id || "", label: t("assembly.variant"), onChange: v => tab.switchVariant(v || null)});
      varSel.dataset.key = "bar-variant";
      items.push(K.toolbarField(t("assembly.variant"), varSel));
    } else {
      const prodStep = inlineNumber({stepper: true, key: "bar-products", value: typeof build === "number" ? build : 1, min: 1, max: Rows.LIMIT.quantity, label: t("assembly.products"), host: tab.host, commit: n => tab.set({build: n})});
      items.push(K.toolbarField(t("assembly.products"), prodStep));
    }
    items.push(K.button(t("assembly.release"), {size: "sm", variant: "primary", disabled: !model.instances.size, run: () => tab.command("assembly-release")}));
    K.keepFocus(topBar, () => topBar.replaceChildren(...K.toolbar(items, {label: t("assembly.actions_label")}).childNodes));
  }

  function paintNotices(noticeBox, tab) {
    const {model, missing} = tab.state, ro = model.readOnly;
    const notices = [];
    if (ro && !tab.state.locked) notices.push(K.notice({tone: "warning", title: t("assembly.readonly.title"), text: t("assembly.readonly.text")}));
    const missList = missing || [];
    if (missList.length) notices.push(K.notice({
      tone: "danger",
      title: missList[0].text || t("assembly.notice.unreadable"),
      text: missList.length > 1 ? t("assembly.notice.more_unreadable", {count: plural(missList.length - 1, "more board")}) : undefined,
      actions: !ro ? [K.button(t("assembly.locate"), {size: "sm", run: () => tab.command("assembly-locate", missList[0].source)})] : []
    }));
    if (tab.state.error) notices.push(K.notice({tone: "danger", text: tab.state.error}));
    noticeBox.replaceChildren(...notices);
  }

  function paintFoot(footBox, tab) {
    const {model, report, reading, readAt, findings, before, missing} = tab.state;
    const boardsN = report?.tree ? report.tree.filter(n => !n.product && n.installed).length : model.instances.size, connsN = model.mates.size + model.runs.size;
    const active = findings?.active || [];
    const errs = active.filter(f => isErrorSev(f.severity));
    const warns = active.filter(f => isWarnSev(f.severity));
    const hints = active.filter(f => !isErrorSev(f.severity) && !isWarnSev(f.severity));
    const diags = findings?.diagnostics || [];
    const text = reading ? t("assembly.foot.reading", {name: reading.name || t("assembly.boards").toLowerCase(), done: reading.done, total: reading.total}) :
      (missing?.length ? t("assembly.foot.incomplete") : "") + [
        t("assembly.foot.boards_from", {boards: plural(boardsN, "board"), projects: plural(model.sources.size, "project")}),
        plural(connsN, "connection"),
        errs.length ? plural(errs.length, "error") : t("assembly.foot.no_errors"),
        warns.length ? plural(warns.length, "warning") : "",
        hints.length ? plural(hints.length, "hint") : "",
        readAt ? t("assembly.foot.read_at", {time: timeText(readAt)}) : ""
      ].filter(Boolean).join(" · ");
    const actions = K.el("div", "asm-foot-actions");
    if (diags.length) actions.append(small(t("assembly.foot.checks_incomplete", {count: plural(diags.length, "check")}), {run: () => { tab.choose(null); if (tab.state.view === "quantities" || tab.state.view === "variants") tab.set({view: "overview"}); }}));
    if (before?.steps?.length) actions.append(small(t("assembly.release_first_btn", {n: before.steps.length}), {run: () => tab.command("assembly-release")}));
    if (errs.length) actions.append(small(errs.length > 1 ? t("assembly.next_error") : t("assembly.show_error"), {run: () => { const pl = (errs[0].places || [])[0]; tab.choose(pl?.path ? {kind: "instance", id: pl.path} : null); if (tab.state.view === "quantities") tab.set({view: "overview"}); }}));
    footBox.replaceChildren(K.statusLine(text, {tone: missing?.length ? "warning" : undefined}), actions);
  }

  async function ensure3DView(stage, barHost, det, tab, ref, paintDetailInto) {
    const extra = () => {
      const inst = tab.state.chosen?.kind === "instance" ? tab.state.chosen.id : null;
      return inst && ref.mod ? (ref.mod.sections(tab, inst) || []) : [];
    };
    if (ref.current) { ref.current.show?.(); paintDetailInto(det, extra); return; }
    if (ref.loading) { paintDetailInto(det, extra); return; }
    ref.loading = true;
    try {
      const M3D = await G.WaffleLazy.need("WaffleAssembly3D");
      ref.loading = false;
      if (tab.signal.aborted) return;
      ref.mod = M3D;
      stage.replaceChildren();
      ref.current = M3D.open(stage, tab, {toolbarHost: barHost});
      if (tab.state.view !== "3d") { ref.current.hide?.(); return; }
      paintDetailInto(det, extra);
    } catch {
      /* silent: probe. 3D viewer stub not built yet; show empty/fallback state cleanly. */
      ref.loading = false;
      const hasPoses = G.WaffleAssemblyFindings.hasAnyPose(tab.host.project(), tab.state.report ?? tab.state.model), firstInst = [...tab.state.model.instances.values()][0];
      const fallback = K.el("div", "asm-stage-empty");
      fallback.append(K.empty({title: hasPoses ? t("assembly.3d.unavailable") : t("assembly.3d.empty"), centred: true, actions: !hasPoses && firstInst && !tab.state.model.readOnly ? [K.button(t("assembly.3d.place_first"), {run: () => tab.edit([{op: "place", instance: firstInst.id, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}}])})] : []}));
      stage.replaceChildren(fallback); paintDetailInto(det);
    }
  }

  function chosenLabel(tab) {
    const c = tab.state.chosen, m = tab.state.model;
    if (!c) return "";
    if (c.kind === "instance") return tab.state.report?.tree?.find(n => n.path === c.id)?.name || m.instances.get(c.id)?.name || c.id;
    if (c.kind === "mate") return m.mates.get(c.id)?.name || "";
    if (c.kind === "run") return m.runs.get(c.id)?.name || "";
    if (c.kind === "part") return m.parts.get(c.id)?.name || "";
    return c.kind === "source" ? (m.sources.get(c.id)?.name || "") : "";
  }

  function createDetailPainter(tab, uiState, toggleMod, loadSourceChoices, detailKeep, deferredMenu) {
    let cleanups = [];
    const paint = (target, extraFn = null) => {
      const c = tab.state.chosen;
      const subjId = JSON.stringify([tab.state.view, c?.kind || "rest", c?.id || "", c?.contact?.contact || "", c?.wire ?? "", tab.state.variant?.id ?? null]);
      const openMenuBtn = target.querySelector('[aria-expanded="true"]');
      if (openMenuBtn && target.dataset.asmSubj === subjId) {
        if (!deferredMenu.has(target)) {
          const obs = new MutationObserver(() => {
            if (!openMenuBtn.isConnected || openMenuBtn.getAttribute("aria-expanded") !== "true") {
              obs.disconnect();
              const pending = deferredMenu.get(target);
              deferredMenu.delete(target);
              if (pending && !tab.signal.aborted && target.isConnected) paint(target, pending.extraFn);
            }
          });
          obs.observe(openMenuBtn, {attributes: true, attributeFilter: ["aria-expanded"]});
          deferredMenu.set(target, {obs, extraFn});
        } else deferredMenu.get(target).extraFn = extraFn;
        return;
      }
      const subject = () => [subjId, tab.host.project()];
      K.redraw(target, () => {
        for (const fn of cleanups) fn(); cleanups = [];
        target.dataset.asmSubj = subjId;
        target.closest(".asm-over")?.toggleAttribute("data-rest", !c);
        const extra = extraFn ? extraFn() : [];
        const is3dInst = tab.state.view === "3d" && c?.kind === "instance" && extra.length > 0;
        const nodes = !c ? paintProblemsDetail(tab) : c.kind === "source" ? paintSourceDetail(tab, c.id) : c.kind === "instance" ? paintInstanceDetail(tab, c.id, uiState, toggleMod, loadSourceChoices, {compact3d: is3dInst}) :
          c.kind === "mate" ? paintMateDetail(tab, c.id, c.contact, uiState, cleanups) : c.kind === "run" ? paintRunDetail(tab, c.id, uiState, cleanups) :
          c.kind === "part" ? paintPartDetail(tab, c.id, uiState) : paintProblemsDetail(tab);
        if (is3dInst && nodes.length === 1 && !nodes[0].classList.contains("asm-cols")) {
          const kids3d = extra[0]?.classList?.contains("asm-cols") ? [...extra[0].children] : extra;
          const posSec = kids3d.length >= 2 ? kids3d[0] : null, fitSec = kids3d.length >= 2 ? kids3d[1] : kids3d[0];
          const colA = K.el("div"), colB = K.el("div");
          colA.append(nodes[0], ...(fitSec ? [fitSec] : []));
          if (posSec) colB.append(posSec);
          const cols = K.el("div", "asm-cols");
          cols.dataset.board3d = "";
          cols.append(colA, ...(posSec ? [colB] : []));
          target.replaceChildren(cols);
        } else {
          target.replaceChildren(...nodes, ...extra);
        }
      }, subject, {keep: detailKeep.get(target)});
    };
    return {paint, dispose() { for (const fn of cleanups) fn(); cleanups = []; }};
  }

  // ------------------------------------------------------------------ Mount
  function mount(el, tab) {
    const root = K.el("div", "asm"), topBar = K.el("div", "ui-toolbar asm-bar"), noticeBox = K.el("div", "asm-notice"), emptyBox = K.el("div", "asm-void");
    root.setAttribute("data-editor-history", "");
    const split = K.el("div", "ui-split asm-split"), sideBox = K.el("div", "asm-side"), mainBox = K.el("div", "asm-main"), footBox = K.el("div", "asm-foot");
    const liveRegion = K.el("div", "asm-live"); liveRegion.setAttribute("role", "status");
    const announce = msg => { if (msg) liveRegion.textContent = msg; };
    let sideW = 264, detailH = 264, variantsMount = null, variantsLoading = false, tabsCtrl = null, tabsHasVs = null, lastReadAt = tab.state.readAt;
    const view3DRef = {current: null, mod: null, loading: false};
    const uiState = {foldedOut: true, openModules: new Set(), openGroups: new Map(), qtyMode: "build", choiceCache: new Map(), choiceInflight: new Set()};
    split.append(sideBox, K.splitter({orientation: "vertical", label: t("assembly.resize.sidebar"), onResize(d) { sideW = Math.max(180, Math.min(420, sideW + d)); split.style.setProperty("--ui-split-list", sideW + "px"); }}), mainBox);
    root.append(topBar, noticeBox, emptyBox, split, footBox, liveRegion); el.append(root);

    const tabsWrap = K.el("div"), pageWrap = K.el("div", "asm-page"); pageWrap.dataset.view = "overview"; mainBox.append(tabsWrap, pageWrap);
    const ovBar = K.el("div", "ui-toolbar"), ovStage = K.el("div", "asm-stage"), ovDetail = K.el("div", "asm-detail"), ovSplit = K.el("div", "ui-split asm-over");
    ovSplit.dataset.orientation = "vertical";
    ovSplit.append(ovStage, K.splitter({orientation: "horizontal", label: t("assembly.resize.details"), onResize(d) { detailH = Math.max(110, Math.min(460, detailH - d)); ovSplit.style.setProperty("--ui-split-detail", detailH + "px"); }}), ovDetail);
    // The buttons of a row go with it, so the focus goes to the row beside it, or to Add….
    uiState.remove = async id => {
      const rows = () => [...sideBox.querySelectorAll("[data-key]")], all = rows(), at = all.findIndex(r => r.dataset.key.endsWith(":" + id));
      const beside = [all[at + 1], all[at - 1]].map(r => r?.dataset.key);
      if (!await tab.edit([{op: "remove", id}])) return;
      await new Promise(resolve => setTimeout(resolve)); // the sidebar is drawn again after the edit
      const add = topBar.querySelector("[data-key=bar-add]"), next = beside.map(key => rows().find(r => r.dataset.key === key)).find(Boolean) ?? (add?.matches("button") ? add : add?.querySelector("button"));
      next?.focus();
    };
    // Delete takes away the chosen connection or loose part, as Remove beside its name does. A board asks more, so it keeps its buttons.
    root.addEventListener("keydown", e => {
      if (e.key !== "Delete" && e.key !== "Backspace" || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat) return;
      const {chosen, model} = tab.state, row = e.target.closest("[role=treeitem],[role=option],tr");
      if (model.readOnly || !["mate", "run", "part"].includes(chosen?.kind) || chosen.contact || chosen.wire !== undefined) return;
      if (e.target.closest("input,select,textarea,button,[contenteditable]") || row && row.getAttribute("aria-selected") !== "true") return;
      e.preventDefault(); e.stopPropagation();
      void uiState.remove(chosen.id);
    });
    const toggleMod = path => {
      const opening = !uiState.openModules.has(path);
      if (opening) uiState.openModules.add(path); else uiState.openModules.delete(path);
      const name = tab.state.report?.tree?.find(x => x.path === path)?.name || path;
      announce(opening ? t("assembly.live.opened", {name}) : t("assembly.live.closed", {name}));
      paintSidebar(sideBox, tab, uiState, toggleMod); overview.update(false); paintOverviewToolbar(); paintDetailInto(ovDetail);
    };
    const overview = G.WaffleAssemblyOverview.create(ovStage, tab, uiState, toggleMod);

    const connPage = K.el("div", "asm-page"), connView = createConnectionsView(connPage, tab), connDetail = K.el("div", "asm-detail"), connSplit = K.el("div", "ui-split asm-over");
    connSplit.dataset.orientation = "vertical";
    connSplit.append(connPage, K.splitter({orientation: "horizontal", label: t("assembly.resize.details"), onResize(d) { detailH = Math.max(110, Math.min(460, detailH - d)); connSplit.style.setProperty("--ui-split-detail", detailH + "px"); }}), connDetail);
    const varHost = K.el("div", "asm-page"), qtyPage = K.el("div", "asm-page"), view3DPage = K.el("div", "asm-page");
    view3DPage.dataset.view = "3d";
    const view3DBar = K.el("div", "ui-toolbar");
    view3DBar.setAttribute("role", "toolbar");
    view3DBar.setAttribute("aria-label", t("assembly.tab.3d"));
    const view3DStage = K.el("div", "asm-stage"), view3DDetail = K.el("div", "asm-detail"), view3DSplit = K.el("div", "ui-split asm-over");
    view3DSplit.dataset.orientation = "vertical";
    view3DSplit.append(view3DStage, K.splitter({orientation: "horizontal", label: t("assembly.resize.3d"), onResize(d) { detailH = Math.max(110, Math.min(460, detailH - d)); view3DSplit.style.setProperty("--ui-split-detail", detailH + "px"); }}), view3DDetail);
    view3DPage.append(view3DBar, view3DSplit);

    const detailKeep = new Map([ovDetail, connDetail, view3DDetail].map(d => [d, G.WaffleEditorKeys.handsBack(d)]));
    const deferredMenu = new WeakMap();

    async function loadSourceChoices(src, childKey) {
      const cKey = sourceCacheKey(src);
      if (!src || uiState.choiceCache.has(cKey) || uiState.choiceInflight.has(cKey)) return;
      const key = G.WaffleAssemblyTree.keyOf(src) || childKey;
      if (!key) return;
      uiState.choiceInflight.add(cKey);
      try {
        const res = await tab.reader.ask("assembly.choices", {key, revision: src.revision}, {signal: tab.signal});
        if (!tab.signal.aborted) { uiState.choiceCache.set(cKey, res); if (tab.state.chosen?.kind === "instance") void showView(); }
      } catch { /* silent: probe */ }
      finally { uiState.choiceInflight.delete(cKey); }
    }

    const detailPainter = createDetailPainter(tab, uiState, toggleMod, loadSourceChoices, detailKeep, deferredMenu);
    const paintDetailInto = detailPainter.paint;

    function paintOverviewToolbar() {
      const mods = (tab.state.report?.tree || []).filter(n => n.product && n.installed);
      const hasPoses = (tab.state.poses?.matrices?.size || 0) > 0 || G.WaffleAssemblyFindings.hasAnyPose(tab.host.project(), tab.state.report ?? tab.state.model);
      const items = [];
      if (hasPoses) items.push(K.segmented([["out", t("assembly.folded_out")], ["in", t("assembly.in_place")]], {value: uiState.foldedOut ? "out" : "in", size: "sm", label: t("assembly.board_layout"), onChange: v => { uiState.foldedOut = v === "out"; overview.update(true); }}));
      else uiState.foldedOut = true;
      if (mods.length > 1) items.push(
        small(t("assembly.open_all"), {disabled: mods.every(m => uiState.openModules.has(m.path)), run: () => { mods.forEach(m => uiState.openModules.add(m.path)); paintSidebar(sideBox, tab, uiState, toggleMod); overview.update(true); paintOverviewToolbar(); }}),
        small(t("assembly.close_all"), {disabled: !uiState.openModules.size, run: () => { uiState.openModules.clear(); paintSidebar(sideBox, tab, uiState, toggleMod); overview.update(true); paintOverviewToolbar(); }})
      );
      items.push("->", K.iconButton("minus", t("assembly.zoom_out"), {run: () => overview.zoom(1 / 1.3)}), K.iconButton("plus", t("assembly.zoom_in"), {run: () => overview.zoom(1.3)}), K.iconButton("fit", t("assembly.fit"), {run: () => overview.fit()}));
      K.keepFocus(ovBar, () => ovBar.replaceChildren(...K.toolbar(items, {label: t("assembly.tab.overview")}).childNodes));
    }

    async function showView() {
      const v = tab.state.view; pageWrap.dataset.view = v;
      if (v !== "3d") view3DRef.current?.hide?.();
      if (v === "overview") { if (pageWrap.firstChild !== ovBar) pageWrap.replaceChildren(ovBar, ovSplit); paintOverviewToolbar(); overview.update(false); paintDetailInto(ovDetail); }
      else if (v === "connections") { if (pageWrap.firstChild !== connSplit) pageWrap.replaceChildren(connSplit); connView.update(); paintDetailInto(connDetail); }
      else if (v === "variants") {
        if (pageWrap.firstChild !== varHost) pageWrap.replaceChildren(varHost);
        if (!variantsMount && !variantsLoading) {
          variantsLoading = true;
          try {
            const VMod = await G.WaffleLazy.need("WaffleAssemblyVariantsView");
            if (!tab.signal.aborted && !variantsMount && tab.state.view === "variants") variantsMount = VMod.mount(varHost, tab);
          } finally { variantsLoading = false; }
        }
      } else if (v === "quantities") { if (pageWrap.firstChild !== qtyPage) pageWrap.replaceChildren(qtyPage); paintQuantities(qtyPage, tab, uiState); }
      else if (v === "3d") {
        if (pageWrap.firstChild !== view3DPage) pageWrap.replaceChildren(view3DPage);
        void ensure3DView(view3DStage, view3DBar, view3DDetail, tab, view3DRef, paintDetailInto);
      }
    }

    function paintAll(changed = null) {
      if (tab.state.readAt !== lastReadAt) {
        lastReadAt = tab.state.readAt; uiState.choiceCache.clear();
        if (changed?.has("readAt")) announce(t("assembly.live.updated"));
      }
      if (changed?.has("chosen")) { const nm = chosenLabel(tab); if (nm) announce(t("assembly.live.selected", {name: nm})); }
      const {model} = tab.state, isEmpty = !model.sources.size && !model.instances.size && !model.parts.size;
      emptyBox.hidden = !isEmpty; split.hidden = isEmpty; footBox.hidden = isEmpty;
      if (!changed || ["model", "productVariants", "variant", "build", "reading"].some(k => changed.has(k))) paintTopBar(topBar, tab);
      paintNotices(noticeBox, tab);
      if (isEmpty) {
        view3DRef.current?.hide?.();
        emptyBox.replaceChildren(K.empty({title: t("assembly.empty.title"), text: t("assembly.empty.text"), centred: true, actions: [K.button(t("assembly.add"), {variant: "primary", disabled: model.readOnly, run: () => tab.command("assembly-add-board")})]}));
        return;
      }
      const hasVs = tab.state.productVariants.length > 0;
      if (!tabsCtrl || tabsHasVs !== hasVs) {
        tabsHasVs = hasVs;
        const defs = [["overview", t("assembly.tab.overview")], ["connections", t("assembly.tab.connections")], ...(hasVs ? [["variants", t("assembly.tab.variants")]] : []), ["quantities", t("assembly.tab.quantities")], ["3d", t("assembly.tab.3d")]];
        tabsCtrl = K.tabs(defs, {value: tab.state.view, strip: true, label: t("assembly.views_label"), panel: pageWrap, onChange: v => tab.set({view: v})});
        K.keepFocus(tabsWrap, () => tabsWrap.replaceChildren(tabsCtrl));
      } else if (!changed || changed.has("view")) {
        tabsCtrl.select?.(tab.state.view);
      }
      paintSidebar(sideBox, tab, uiState, toggleMod);
      if (!changed || ["view", "report", "model", "chosen", "findings", "quantities", "jobs", "fit", "poses", "filter"].some(k => changed.has(k))) void showView();
      paintFoot(footBox, tab);
    }

    const stop = tab.on(names => paintAll(names));
    paintAll();
    return {close() { stop(); detailPainter.dispose(); for (const d of [ovDetail, connDetail, view3DDetail]) { deferredMenu.get(d)?.obs?.disconnect(); deferredMenu.delete(d); } overview.close(); connView.close(); variantsMount?.close?.(); view3DRef.current?.close?.(); root.remove(); }};
  }

  return Object.freeze({mount, harnessText});
})();
