"use strict";
// Positional PCB Re-Annotation with Back-Annotation to Schematics, plus Board-Level
// Per-Channel Designator Overrides (Altium: Tools » Annotation » Positional Re-Annotate / Board Level Annotate).
globalThis.WafflePCBAnnotate = (() => {
  const A = () => globalThis.Waffle;
  const AN = () => globalThis.WaffleAnnotate;
  const MC = () => globalThis.WaffleMultichannel;
  const H = () => globalThis.WaffleHierarchy;
  const natural = new Intl.Collator("en", {numeric: true, sensitivity: "base"}).compare;
  const upper = s => String(s ?? "").trim().toUpperCase();
  const pending = ref => !String(ref ?? "").trim() || String(ref).includes("?");

  const FALLBACK_ORDERS = [
    {key: "across-down", label: "Across Then Down", help: "Rows from top to bottom; each row from left to right."},
    {key: "across-up", label: "Across Then Up", help: "Rows from bottom to top; each row from left to right."},
    {key: "down-across", label: "Down Then Across", help: "Columns from left to right; each column from top to bottom."},
    {key: "up-across", label: "Up Then Across", help: "Columns from left to right; each column from bottom to top."}
  ];
  const ORDER_KEYS = ["across-down", "across-up", "down-across", "up-across"];
  const ORDERS = ORDER_KEYS.map(k => (AN()?.ORDERS || FALLBACK_ORDERS).find(o => o.key === k) || FALLBACK_ORDERS.find(o => o.key === k));
  const SIDE_MODES = [
    {key: "top-then-bottom", label: "Top Then Bottom"},
    {key: "bottom-then-top", label: "Bottom Then Top"},
    {key: "combined", label: "Top & Bottom Combined"},
    {key: "top-only", label: "Top Side Only"},
    {key: "bottom-only", label: "Bottom Side Only"}
  ];
  const SCOPES = [
    {key: "all", label: "All Components"},
    {key: "only-selected", label: "Only Selected Components"},
    {key: "ignore-selected", label: "Ignore Selected Components"}
  ];

  function boardOf(project, boardId) {
    if (boardId) return project.documents.find(d => d.id === boardId && d.kind === "pcb") || null;
    return project.documents.find(d => d.kind === "pcb") || null;
  }
  const sideOf = p => String(p.layer || p.side || "").toLowerCase() === "bottom" ? "Bottom" : "Top";
  const lookup = (map, id) => map instanceof Map ? map.get(id) : map && Object.prototype.hasOwnProperty.call(map, id) ? map[id] : undefined;

  function partCenter(part, def) {
    const a = A();
    const pts = a.itemPoints ? a.itemPoints(part, def, "pcb") : null;
    const b = pts?.length ? a.bounds(pts) : null;
    return b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : [part.x || 0, part.y || 0];
  }
  function comparator(order, band) {
    const snap = band > 0 ? v => Math.floor((v + band * 0.5) / band) : v => v;
    const by = {
      "across-down": (a, b) => snap(a.y) - snap(b.y) || a.x - b.x || a.y - b.y,
      "across-up": (a, b) => snap(b.y) - snap(a.y) || a.x - b.x || b.y - a.y,
      "down-across": (a, b) => snap(a.x) - snap(b.x) || a.y - b.y || a.x - b.x,
      "up-across": (a, b) => snap(a.x) - snap(b.x) || b.y - a.y || a.x - b.x
    }[order];
    if (!by) throw Error("Unknown PCB annotation order: " + order);
    const eps = v => Math.abs(v) < 1e-6 ? 0 : v;
    return (a, b) => eps(by(a, b)) || natural(a.current, b.current) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }

  /**
   * planPCB(project, boardId, options) -> {board, boardName, rows, changes, backAnnotation, issues, duplicates, options}
   */
  function planPCB(project, boardId, options = {}) {
    const a = A(), board = boardOf(project, boardId);
    if (!board) throw Error("Choose a board layout from this project.");
    const order = ORDERS.some(o => o.key === options.order) ? options.order : "across-down";
    const sides = SIDE_MODES.some(s => s.key === options.sides) ? options.sides : "top-then-bottom";
    const scope = SCOPES.some(s => s.key === options.scope) ? options.scope : "all";
    const action = ["annotate", "update", "none"].includes(options.action) ? options.action : "annotate";
    const band = typeof options.band === "number" && Number.isFinite(options.band) && options.band >= 0 ? options.band : 2.5;
    const startIndex = Number.isInteger(options.startIndex) && options.startIndex > 0 ? options.startIndex : 1;
    const bottomStart = Number.isInteger(options.bottomStartIndex) && options.bottomStartIndex > 0 ? options.bottomStartIndex : null;
    const suffix = typeof options.suffix === "string" ? options.suffix.trim() : "";
    const selected = new Set(options.selected || []);
    const defs = new Map((project.library || []).map(d => [d.id, d]));
    const issues = new Set();

    let roomMembers = null;
    if (options.room && globalThis.WaffleRooms) {
      const rooms = WaffleRooms.list(board);
      const r = rooms.find(x => x.id === options.room || x.name === options.room);
      if (r) roomMembers = new Set(WaffleRooms.members(board, r).map(p => p.id));
    }

    const all = [], listed = [];
    for (const item of board.items) {
      if (item.kind !== "part") continue;
      const def = defs.get(item.def), at = partCenter(item, def), side = sideOf(item);
      const sideOk = sides === "top-only" ? side === "Top" : sides === "bottom-only" ? side === "Bottom" : true;
      const selOk = scope === "all" || (scope === "only-selected") === selected.has(item.id);
      const roomOk = !roomMembers || roomMembers.has(item.id);
      const inScope = sideOk && selOk && roomOk;
      const lock = lookup(options.locks, item.id);
      const locked = lock === undefined ? item.designatorLocked === true : !!lock;
      const entry = {
        id: item.id, item, def: item.def, defn: def, side,
        x: at[0], y: at[1], current: item.ref, proposed: item.ref,
        locked, listed: inScope, active: inScope && !locked
      };
      all.push(entry);
      if (inScope) listed.push(entry);
    }

    const cmp = comparator(order, band);
    const sideRank = s => sides === "top-then-bottom" ? (s === "Top" ? 0 : 1) : sides === "bottom-then-top" ? (s === "Bottom" ? 0 : 1) : 0;
    listed.sort((a, b) => sideRank(a.side) - sideRank(b.side) || cmp(a, b));

    const active = listed.filter(e => e.active);
    if (action === "annotate" || action === "update") {
      const reserved = new Set();
      for (const e of all) {
        if (!e.active && !pending(e.current)) reserved.add(upper(e.current));
        else if (action === "update" && !pending(e.current)) reserved.add(upper(e.current));
      }
      const counters = new Map();
      for (const e of active) {
        if (action === "update" && !pending(e.current)) continue;
        const prefix = a.designatorPrefix(e.current, e.defn, suffix);
        const sideKey = bottomStart && e.side === "Bottom" ? "Bottom" : "Main";
        const start = sideKey === "Bottom" ? bottomStart : startIndex;
        const cKey = upper(prefix) + "\0" + upper(suffix) + "\0" + sideKey + "\0" + start;
        let n = counters.get(cKey) || start;
        while (reserved.has(upper(prefix + n + suffix))) n++;
        e.proposed = prefix + n + suffix;
        counters.set(cKey, n + 1);
        reserved.add(upper(e.proposed));
      }
    }

    // Check duplicates on the board.
    const byRef = new Map(), duplicates = [];
    for (const e of all) {
      const ref = e.active ? e.proposed : e.current;
      if (pending(ref)) continue;
      const k = upper(ref);
      if (!byRef.has(k)) byRef.set(k, []);
      byRef.get(k).push(e);
    }
    for (const [, group] of byRef) {
      if (group.length > 1) {
        duplicates.push(group[0].active ? group[0].proposed : group[0].current);
        for (const e of group) e.duplicate = true;
      }
    }
    duplicates.sort(natural);
    if (duplicates.length) issues.add("Duplicate board designators: " + duplicates.join(", ") + ".");

    // Compute back-annotation plan to schematics and per-channel overrides.
    const back = planBackAnnotation(project, board, listed.filter(e => e.active && e.proposed !== e.current), defs);
    for (const m of back.issues) issues.add(m);
    const backByBoardPart = new Map();
    for (const r of back.schematic) {
      const prev = backByBoardPart.get(r.boardPartId) || [];
      prev.push(r.sheetName + ": " + r.before + " → " + r.after);
      backByBoardPart.set(r.boardPartId, prev);
    }
    for (const o of back.channelOverrides) {
      const prev = backByBoardPart.get(o.boardPartId) || [];
      prev.push("Override " + o.channel + ": " + o.before + " → " + o.after);
      backByBoardPart.set(o.boardPartId, prev);
    }

    const rows = listed.map(e => ({
      id: e.id,
      side: e.side,
      current: e.current,
      proposed: e.proposed,
      locked: e.locked,
      changed: e.active && e.proposed !== e.current,
      duplicate: !!e.duplicate,
      location: [e.x, e.y],
      channel: e.item.channel || null,
      backNote: (backByBoardPart.get(e.id) || []).join("; ")
    }));

    return {
      board: board.id,
      boardName: board.name,
      rows,
      changes: rows.filter(r => r.changed),
      backAnnotation: {schematic: back.schematic, channelOverrides: back.channelOverrides},
      issues: [...issues],
      duplicates,
      options: {order, sides, scope, action, band, startIndex, bottomStartIndex: bottomStart, suffix}
    };
  }

  function planBackAnnotation(project, board, boardChanges, defs) {
    const schematic = [], channelOverrides = [], issues = new Set();
    if (!boardChanges.length) return {schematic, channelOverrides, issues: []};
    const sheets = (project.documents || []).filter(d => d.kind === "schematic");
    const schByLink = new Map();
    for (const sheet of sheets) {
      for (const item of sheet.items) {
        if (item.kind !== "part" || !item.link) continue;
        if (!schByLink.has(item.link)) schByLink.set(item.link, []);
        schByLink.get(item.link).push({sheet, item});
      }
    }
    const hierInsts = H()?.instances ? H().instances(project).instances : [];
    const instById = new Map(hierInsts.map(i => [i.id, i]));
    const mc = MC();

    const proposedSchRef = new Map(); // schItemId -> {sheet, item, before, after, boardPartId}
    for (const ch of boardChanges) {
      const bp = ch.item, link = bp.link;
      if (!link) continue;
      const at = typeof link === "string" ? link.indexOf("@") : -1;
      if (at >= 0 || bp.channel) {
        const base = bp.sourceLink || (at >= 0 ? link.slice(0, at) : link);
        const instId = at >= 0 ? link.slice(at + 1) : bp.channel;
        const inst = instById.get(instId);
        const matches = schByLink.get(base) || [];
        if (!inst || !matches.length) {
          issues.add(bp.ref + ": channel instance not found in schematic; board-only rename.");
          continue;
        }
        const src = matches[0].item;
        const formula = mc?.formulaDesignator ? mc.formulaDesignator(project, src, inst) : src.ref + (inst.suffix || "");
        const before = inst.designator ? inst.designator(src) : bp.ref;
        channelOverrides.push({
          boardPartId: bp.id,
          instanceId: inst.id,
          channel: (inst.suffix || "").replace(/^_/, "") || inst.label || inst.id,
          sheetId: matches[0].sheet.id,
          sheetName: matches[0].sheet.name,
          partId: src.id,
          partKey: mc?.overrideKey ? mc.overrideKey(src) : (src.link || src.id),
          logicalRef: src.ref,
          formula,
          before,
          after: ch.proposed,
          clearsOverride: ch.proposed === formula
        });
        continue;
      }
      const matches = schByLink.get(link) || [];
      if (!matches.length) continue;
      if (matches.some(m => m.item.designatorLocked === true)) {
        issues.add(bp.ref + ": linked schematic component " + matches[0].item.ref + " is locked.");
        continue;
      }
      for (const m of matches) {
        if (m.item.ref !== ch.proposed) {
          proposedSchRef.set(m.item.id, {
            boardPartId: bp.id,
            sheetId: m.sheet.id,
            sheetName: m.sheet.name,
            partId: m.item.id,
            before: m.item.ref,
            after: ch.proposed
          });
        }
      }
    }

    // Drop schematic renames that would collide with another unrelated schematic part.
    const allSch = sheets.flatMap(s => s.items.filter(i => i.kind === "part").map(i => ({sheet: s, item: i})));
    for (let changed = true; changed;) {
      changed = false;
      const groups = new Map();
      for (const s of allSch) {
        const ref = proposedSchRef.get(s.item.id)?.after ?? s.item.ref;
        if (pending(ref)) continue;
        const k = upper(ref);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(s);
      }
      for (const [k, group] of groups) {
        if (group.length < 2) continue;
        // Distinct units of one multi-part package sharing the same def/link are valid.
        const first = group[0].item, count = A().unitCount?.(defs.get(first.def)) || 1;
        const units = new Set(group.map(g => A().unitOf?.(g.item) || 0));
        const validPkg = count > 1 && group.every(g => g.item.def === first.def) && !units.has(0) && units.size === group.length && group.length <= count;
        if (validPkg) continue;
        for (const g of group) {
          if (proposedSchRef.has(g.item.id)) {
            const p = proposedSchRef.get(g.item.id);
            issues.add("Back-annotating " + p.before + " to " + p.after + " would duplicate schematic designator " + k + ".");
            proposedSchRef.delete(g.item.id);
            changed = true;
          }
        }
      }
    }
    for (const r of proposedSchRef.values()) schematic.push(r);
    schematic.sort((a, b) => natural(a.sheetName, b.sheetName) || natural(a.after, b.after));
    channelOverrides.sort((a, b) => natural(a.channel, b.channel) || natural(a.after, b.after));
    return {schematic, channelOverrides, issues: [...issues]};
  }

  function preparePCB(project, result, options = {}) {
    const board = boardOf(project, result.board);
    if (!board) throw Error("The board layout is no longer in this project.");
    const backOn = options.backAnnotate !== false;
    const boardParts = new Map(board.items.filter(i => i.kind === "part").map(i => [i.id, i]));
    for (const c of result.changes) {
      const bp = boardParts.get(c.id);
      if (!bp || bp.ref !== c.current) throw Error("The board changed since these designators were proposed. Update the change list and try again.");
      if (bp.designatorLocked === true && lookup(options.locks, c.id) !== false) throw Error(c.current + " is locked.");
    }
    const lockChanges = [];
    if (options.locks) {
      for (const [id, lock] of options.locks instanceof Map ? options.locks : Object.entries(options.locks)) {
        const bp = boardParts.get(id);
        if (bp && (bp.designatorLocked === true) !== !!lock) lockChanges.push([bp, !!lock]);
      }
    }
    const schDocs = new Map((project.documents || []).filter(d => d.kind === "schematic").map(d => [d.id, d]));
    const schParts = new Map();
    for (const d of schDocs.values()) for (const i of d.items) if (i.kind === "part") schParts.set(i.id, {doc: d, item: i});

    const schChanges = backOn ? (result.backAnnotation?.schematic || []) : [];
    const overrideChanges = backOn ? (result.backAnnotation?.channelOverrides || []) : [];

    const execute = (touched = null) => {
      const preRefDocs = AN()?.captureRefDocs?.(project);
      const docTouched = new Map(), mentionRenames = [];
      const mark = (doc, item) => {
        if (!doc || !item) return;
        let s = docTouched.get(doc);
        if (!s) { s = new Set(); docTouched.set(doc, s); }
        s.add(item);
      };
      for (const c of result.changes) {
        const bp = boardParts.get(c.id);
        bp.ref = c.proposed;
        mark(board, bp);
        mentionRenames.push({docId: board.id, oldRef: c.current, newRef: c.proposed});
      }
      for (const [bp, lock] of lockChanges) {
        if (lock) bp.designatorLocked = true;
        else delete bp.designatorLocked;
        mark(board, bp);
      }
      let schCount = 0, ovCount = 0;
      const syncedBoardIds = new Set();
      for (const s of schChanges) {
        const hit = schParts.get(s.partId);
        if (!hit || hit.item.ref !== s.before) continue;
        hit.item.ref = s.after;
        schCount++;
        if (s.boardPartId) syncedBoardIds.add(s.boardPartId);
        mark(hit.doc, hit.item);
        mentionRenames.push({docId: hit.doc.id, oldRef: s.before, newRef: s.after});
      }
      const mc = MC();
      for (const o of overrideChanges) {
        if (!mc?.setOverride) continue;
        mc.setOverride(project, o.instanceId, o.partKey, o.clearsOverride ? null : o.after);
        ovCount++;
        if (o.boardPartId) syncedBoardIds.add(o.boardPartId);
      }
      let syncTouched = false;
      if (backOn && board.sync?.base && syncedBoardIds.size) {
        for (const c of result.changes) {
          if (!syncedBoardIds.has(c.id)) continue;
          const bp = boardParts.get(c.id);
          if (bp && Array.isArray(board.sync.base[bp.id])) {
            board.sync.base[bp.id] = [c.proposed, ...board.sync.base[bp.id].slice(1)];
            syncTouched = true;
          }
        }
      }
      const mentionRes = mentionRenames.length && AN()?.rewriteMentions ? AN().rewriteMentions(project, mentionRenames, preRefDocs) : null;
      if (mentionRes?.byDoc) {
        for (const [doc, set] of mentionRes.byDoc) for (const it of set) mark(doc, it);
      }
      if (Array.isArray(touched)) {
        for (const [doc, set] of docTouched) if (set.size) touched.push({doc, items: [...set]});
        if (syncTouched) touched.push({doc: board, items: [], fields: ["sync"]});
        if (mentionRes?.review) touched.push({fields: ["review"]});
        if (ovCount) touched.push({fields: ["multichannel"]});
      }
      return {board: result.changes.length, schematic: schCount, overrides: ovCount, locks: lockChanges.length};
    };

    return {
      board: result.changes,
      schematic: schChanges,
      overrides: overrideChanges,
      locks: lockChanges.length,
      issues: result.issues,
      execute
    };
  }
  const applyPCB = (project, result, options) => preparePCB(project, result, options).execute();

  // ------------------------------------------------------------------ dialogs
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function uiBtn(label, fn, variant = "secondary", size) {
    if (globalThis.WaffleUIKit?.button) return WaffleUIKit.button(label, {variant, size, run: fn});
    if (globalThis.WaffleUI?.nativeButton) return WaffleUI.nativeButton(label, fn, "", "", {variant, size});
    const b = el("button", label, "ui-button");
    b.type = "button"; b.dataset.variant = variant;
    if (size) b.dataset.size = size;
    b.onclick = fn;
    return b;
  }
  function makeSection(heading, ...content) {
    if (globalThis.WaffleUIKit?.section) return WaffleUIKit.section(heading, {}, ...content);
    const s = el("section", null, "ui-section"), hd = el("div", null, "ui-section-head");
    hd.append(el("h3", heading, "ui-section-title"));
    s.append(hd, ...content);
    return s;
  }
  function showDialog(d, {title, body, actions, initialFocus}) {
    if (globalThis.WaffleShell?.openDialog) {
      WaffleShell.openDialog(d, {title, body, actions, initialFocus});
    } else {
      d.append(title, body, actions);
      document.body.append(d);
      d.onclose = () => d.remove();
      globalThis.WaffleShell?.adoptDialog?.(d, {title, body, actions});
      d.showModal();
    }
  }

  function open(ctx) {
    const project = ctx.project, board = ctx.doc?.kind === "pcb" ? ctx.doc : boardOf(project);
    if (!board || !board.items.some(i => i.kind === "part")) {
      ctx.info("There are no PCB components to re-annotate.");
      return null;
    }
    const selection = typeof ctx.selection === "function" ? ctx.selection() : ctx.selectedIds;
    const selected = [...(selection || [])];
    const rooms = globalThis.WaffleRooms ? WaffleRooms.list(board) : [];
    const state = {
      order: "across-down",
      sides: "top-then-bottom",
      scope: "all",
      band: 2.5,
      startIndex: 1,
      bottomStartIndex: null,
      suffix: "",
      room: "",
      locks: {},
      backAnnotate: true
    };

    const d = el("dialog", null, "work-dialog ui-dialog pcb-ann-dialog");
    d.setAttribute("aria-label", "Positional re-annotate PCB");
    const title = el("h2", "Positional re-annotate PCB", "ui-dialog-title");
    const split = el("div", null, "pcb-ann-split");
    const config = el("div", null, "pcb-ann-config");
    const preview = el("div", null, "pcb-ann-preview");

    // Order + diagram (reused from WaffleAnnotate)
    const orderRow = el("div", null, "ann-order");
    const orderSel = el("select", null, "ui-field");
    orderSel.setAttribute("aria-label", "Order of processing");
    for (const o of ORDERS) orderSel.add(new Option(o.label, o.key));
    orderSel.value = state.order;
    const orderPic = el("div", null, "ann-figure");
    const orderHelp = el("small");
    const orderPick = el("div", null, "ann-order-pick");
    orderPick.append(orderSel, orderHelp);
    orderRow.append(orderPick, orderPic);
    config.append(makeSection("Order of processing", orderRow));

    const drawOrder = () => {
      if (AN()?.diagram) orderPic.replaceChildren(AN().diagram(state.order));
      orderHelp.textContent = ORDERS.find(o => o.key === state.order).help;
    };

    // Side, scope, band, numbering
    const optRows = [];
    const addRow = (label, ctrl) => {
      const l = el("label", null, "ui-prop-row");
      l.append(el("span", label), ctrl);
      optRows.push(l);
      return ctrl;
    };
    const sideSel = el("select", null, "ui-field");
    sideSel.setAttribute("aria-label", "Board sides");
    for (const s of SIDE_MODES) sideSel.add(new Option(s.label, s.key));
    sideSel.value = state.sides;
    addRow("Sides", sideSel);

    const scopeSel = el("select", null, "ui-field");
    scopeSel.setAttribute("aria-label", "Component scope");
    for (const s of SCOPES) if (s.key === "all" || selected.length) scopeSel.add(new Option(s.label, s.key));
    scopeSel.disabled = !selected.length;
    addRow("Scope", scopeSel);

    let roomSel = null;
    if (rooms.length) {
      roomSel = el("select", null, "ui-field");
      roomSel.setAttribute("aria-label", "Room filter");
      roomSel.add(new Option("All rooms", ""));
      for (const r of rooms) roomSel.add(new Option(r.name, r.id));
      addRow("Room", roomSel);
    }

    const bandIn = el("input", null, "ui-field");
    bandIn.type = "number"; bandIn.min = "0"; bandIn.step = "0.5"; bandIn.value = String(state.band);
    bandIn.setAttribute("aria-label", "Row or column band tolerance (mm)");
    addRow("Row/col band", WaffleNavCommon.measure(bandIn, "mm"));

    const startIn = el("input", null, "ui-field");
    startIn.type = "number"; startIn.min = "1"; startIn.step = "1"; startIn.value = "1";
    startIn.setAttribute("aria-label", "Start index");
    addRow("Start index", startIn);

    const botStartIn = el("input", null, "ui-field");
    botStartIn.type = "number"; botStartIn.min = "1"; botStartIn.step = "1"; botStartIn.placeholder = "Continue";
    botStartIn.setAttribute("aria-label", "Bottom start index");
    addRow("Bottom start", botStartIn);

    const suffixIn = el("input", null, "ui-field");
    suffixIn.type = "text"; suffixIn.maxLength = 12; suffixIn.spellcheck = false;
    suffixIn.setAttribute("aria-label", "Designator suffix");
    addRow("Suffix", suffixIn);

    const backRow = el("label", null, "ui-checkbox-row pcb-ann-back");
    const backBox = el("input", null, "ui-checkbox");
    backBox.type = "checkbox"; backBox.checked = true;
    backRow.append(backBox, el("span", "Back-annotate linked schematics & channel overrides"));
    optRows.push(backRow);
    config.append(makeSection("Board options", ...optRows));

    // Preview table
    const wrap = el("div", null, "ann-table-wrap pcb-ann-list");
    const table = el("table", null, "ui-table ann-table");
    const thead = el("thead"), thr = el("tr");
    for (const [t, cls, sr] of [["Lock", "ann-lock", null], ["Side", "", null], ["Current", "", null], ["", "ann-arrow", "Direction"], ["Proposed", "", null], ["Back-annotation", "", null]]) {
      const th = el("th", sr ? null : t, cls);
      th.scope = "col";
      if (sr) th.append(el("span", sr, "visually-hidden"));
      thr.append(th);
    }
    thead.append(thr);
    const tbody = el("tbody");
    table.append(thead, tbody);
    wrap.append(table);
    const summary = el("div", null, "ann-summary");
    summary.setAttribute("role", "status");
    const issuesEl = el("details", null, "ann-issues");
    preview.append(makeSection("Proposed board & back-annotation changes", wrap, summary, issuesEl));

    split.append(config, preview);

    const status = el("div", null, "ui-dialog-status pcb-ann-status");
    status.setAttribute("role", "status");
    const actions = el("div", null, "work-actions");
    const closeBtn = uiBtn("Close", () => d.close(), "secondary");
    const acceptBtn = uiBtn("Accept changes", applyChanges, "primary");
    actions.append(status, closeBtn, acceptBtn);

    let result = null, job = null, known = ctx.revision?.();
    const stale = () => ctx.revision && ctx.revision() !== known;

    function refresh(msg = "") {
      try {
        result = planPCB(project, board.id, {
          order: state.order, sides: state.sides, scope: state.scope, band: state.band,
          startIndex: state.startIndex, bottomStartIndex: state.bottomStartIndex, suffix: state.suffix,
          room: state.room || undefined, selected, locks: state.locks, action: "annotate"
        });
        job = preparePCB(project, result, {backAnnotate: state.backAnnotate, locks: state.locks});
        status.textContent = msg;
      } catch (e) {
        status.textContent = e.message;
        job = null;
      }
      render();
    }
    function render() {
      if (!result) return;
      tbody.replaceChildren();
      const frag = document.createDocumentFragment();
      for (const r of result.rows) {
        const tr = el("tr");
        if (r.changed) tr.classList.add("is-changed");
        if (r.locked) tr.classList.add("is-locked");
        if (r.duplicate) tr.classList.add("is-duplicate");
        const lock = el("input", null, "ui-checkbox");
        lock.type = "checkbox"; lock.checked = r.locked; lock.setAttribute("aria-label", "Lock " + r.current);
        lock.onchange = () => { state.locks[r.id] = lock.checked; refresh(); };
        const lockTd = el("td", null, "ann-lock"); lockTd.append(lock);
        tr.append(
          lockTd,
          el("td", r.side),
          el("td", r.current, "ann-ref"),
          el("td", "→", "ann-arrow"),
          el("td", r.proposed, "ann-ref ann-proposed"),
          el("td", state.backAnnotate ? (r.backNote || (r.changed ? "Board only" : "—")) : "Off", "ann-where")
        );
        frag.append(tr);
      }
      tbody.append(frag);
      const schN = job?.schematic.length || 0, ovN = job?.overrides.length || 0;
      summary.textContent = result.rows.length + " footprints · " + result.changes.length + " to rename" +
        (state.backAnnotate ? " · " + schN + " schematic" + (ovN ? " · " + ovN + " channel override" + (ovN === 1 ? "" : "s") : "") : "");
      issuesEl.replaceChildren();
      issuesEl.hidden = !result.issues.length;
      if (result.issues.length) {
        issuesEl.append(el("summary", result.issues.length + " note" + (result.issues.length === 1 ? "" : "s")));
        const ul = el("ul");
        for (const m of result.issues) ul.append(el("li", m));
        issuesEl.append(ul);
      }
      const work = job ? job.board.length + job.locks : 0;
      acceptBtn.disabled = !job || !work || stale();
    }
    function applyChanges() {
      if (!job || stale()) return;
      try {
        const fresh = preparePCB(project, result, {backAnnotate: state.backAnnotate, locks: state.locks});
        const touched = [];
        let counts = null;
        ctx.edit(() => { counts = fresh.execute(touched); }, "Positional re-annotate PCB", () => touched);
        known = ctx.revision?.();
        const parts = [counts.board + " board designator" + (counts.board === 1 ? "" : "s")];
        if (counts.schematic) parts.push(counts.schematic + " schematic");
        if (counts.overrides) parts.push(counts.overrides + " channel override" + (counts.overrides === 1 ? "" : "s"));
        const msg = "Re-annotated " + parts.join(", ") + ". Undo reverts.";
        ctx.info(msg);
        state.locks = {};
        refresh(msg);
      } catch (e) { status.textContent = e.message; }
    }

    orderSel.onchange = () => { state.order = orderSel.value; drawOrder(); refresh(); };
    sideSel.onchange = () => { state.sides = sideSel.value; refresh(); };
    scopeSel.onchange = () => { state.scope = scopeSel.value; refresh(); };
    if (roomSel) roomSel.onchange = () => { state.room = roomSel.value; refresh(); };
    bandIn.onchange = () => { state.band = Math.max(0, Number(bandIn.value) || 0); refresh(); };
    startIn.onchange = () => { state.startIndex = Math.max(1, Math.floor(Number(startIn.value) || 1)); startIn.value = String(state.startIndex); refresh(); };
    botStartIn.onchange = () => { const n = Math.floor(Number(botStartIn.value)); state.bottomStartIndex = n >= 1 ? n : null; refresh(); };
    suffixIn.onchange = () => { suffixIn.value = suffixIn.value.replace(/[\s?]/g, ""); state.suffix = suffixIn.value; refresh(); };
    backBox.onchange = () => { state.backAnnotate = backBox.checked; refresh(); };

    drawOrder();
    refresh();
    showDialog(d, {title, body: split, actions, initialFocus: orderSel});
    return d;
  }

  // Board-level per-channel designator overrides editor dialog.
  function openOverrides(ctx) {
    const project = ctx.project, mc = MC();
    if (!mc) { ctx.info("Multichannel module is not loaded."); return null; }
    const rows = mc.overrideRows(project);
    if (!rows.length) {
      ctx.info("This project has no multichannel instances. Add a Repeat(CH,1,4) sheet symbol or reuse a sheet first.");
      return null;
    }
    const keyOf = r => r.instanceId + "|" + r.partKey;
    const rowByKey = new Map(rows.map(r => [keyOf(r), r]));
    const drafts = new Map(rows.map(r => [keyOf(r), r.override]));
    const countOverrides = () => {
      let n = 0;
      for (const [k, v] of drafts) {
        const r = rowByKey.get(k);
        if (v && r && v !== r.formula) n++;
      }
      return n;
    };
    const duplicateKeys = () => {
      const seen = new Map();
      for (const r of rows) {
        const k = keyOf(r), eff = upper((drafts.get(k) || "").trim() || r.formula);
        if (!eff || pending(eff)) continue;
        let list = seen.get(eff);
        if (!list) { list = []; seen.set(eff, list); }
        list.push(k);
      }
      const dups = new Set();
      for (const list of seen.values()) if (list.length > 1) for (const k of list) dups.add(k);
      return dups;
    };

    const d = el("dialog", null, "work-dialog ui-dialog pcb-ov-dialog");
    d.setAttribute("aria-label", "Board-level channel designators");
    const title = el("h2", "Board-level channel designators", "ui-dialog-title");
    const body = el("div", null, "pcb-ov-body");

    const topBar = el("div", null, "pcb-ov-bar");
    const K = globalThis.WaffleUIKit;
    const filterWrap = K?.search
      ? K.search({placeholder: "Filter channel or designator…", label: "Filter channel designators", onInput: () => render()})
      : (() => {
        const w = el("div", null, "ui-search"), inp = el("input", null, "ui-field");
        inp.type = "search"; inp.placeholder = "Filter channel or designator…";
        inp.setAttribute("aria-label", "Filter channel designators");
        inp.oninput = () => render();
        w.append(inp);
        return Object.assign(w, {input: inp, setCount() {}});
      })();
    filterWrap.classList.add("pcb-ov-search");
    const filter = filterWrap.input;
    const resetAllBtn = uiBtn("Reset all to formula", () => {
      for (const k of drafts.keys()) drafts.set(k, "");
      render();
    }, "quiet", "sm");
    topBar.append(filterWrap, resetAllBtn);

    const wrap = el("div", null, "ann-table-wrap pcb-ov-wrap");
    const table = el("table", null, "ui-table ann-table");
    const thead = el("thead"), thr = el("tr");
    for (const h of ["Channel", "Sheet", "Logical", "Formula", "Board designator", "Source"]) {
      const th = el("th", h);
      th.scope = "col";
      thr.append(th);
    }
    thead.append(thr);
    const tbody = el("tbody");
    table.append(thead, tbody);
    const emptyHost = el("div", null, "pcb-ov-empty");
    emptyHost.hidden = true;
    wrap.append(table, emptyHost);
    body.append(topBar, wrap);

    const status = el("div", null, "ui-dialog-status pcb-ann-status");
    status.setAttribute("role", "status");
    const actions = el("div", null, "work-actions");
    const closeBtn = uiBtn("Close", () => d.close(), "secondary");
    const applyBtn = uiBtn("Apply & sync board", () => {
      if (duplicateKeys().size) return;
      const touched = [{fields: ["multichannel"]}];
      ctx.edit(() => {
        const beforeRefs = new Map();
        for (const doc of project.documents || []) {
          if (doc.kind !== "pcb") continue;
          for (const it of doc.items) if (it.kind === "part") beforeRefs.set(it, it.ref);
        }
        for (const r of rows) {
          const val = (drafts.get(keyOf(r)) || "").trim();
          mc.setOverride(project, r.instanceId, r.partKey, val && val !== r.formula ? val : null);
        }
        mc.renameChannels(project, "*");
        for (const doc of project.documents || []) {
          if (doc.kind !== "pcb") continue;
          const changed = doc.items.filter(it => it.kind === "part" && beforeRefs.get(it) !== it.ref);
          if (changed.length) touched.push({doc, items: changed});
        }
      }, "Update board-level channel designators", () => touched);
      const count = countOverrides();
      const msg = count ? "Saved " + count + " channel designator override" + (count === 1 ? "" : "s") + "." : "All channel designators reset to formula.";
      ctx.info(msg);
      d.close();
    }, "primary");
    actions.append(status, closeBtn, applyBtn);

    const inputsByKey = new Map();
    function syncValidation() {
      const dups = duplicateKeys(), total = countOverrides();
      for (const [k, inp] of inputsByKey) {
        if (dups.has(k)) inp.setAttribute("aria-invalid", "true");
        else inp.removeAttribute("aria-invalid");
      }
      applyBtn.disabled = dups.size > 0;
      status.textContent = dups.size
        ? dups.size + " duplicate board designator" + (dups.size === 1 ? "" : "s") + " — resolve duplicates before applying"
        : rows.length + " channel components · " + total + " override" + (total === 1 ? "" : "s");
    }

    function render() {
      const q = filter.value.trim().toLowerCase();
      tbody.replaceChildren();
      inputsByKey.clear();
      let shown = 0;
      const frag = document.createDocumentFragment();
      for (const r of rows) {
        const k = keyOf(r), cur = drafts.get(k) || "";
        const isOv = !!cur && cur !== r.formula;
        if (q && !(r.channel + " " + r.sheetName + " " + r.logicalRef + " " + r.formula + " " + cur).toLowerCase().includes(q)) continue;
        shown++;
        const tr = el("tr");
        const inp = el("input", null, "ui-field");
        inp.type = "text"; inp.value = cur; inp.placeholder = r.formula;
        inp.autocomplete = "off"; inp.spellcheck = false;
        inp.setAttribute("aria-label", "Board designator for " + r.logicalRef + " in " + r.channel);
        const badge = el("span", isOv ? "Override" : "Formula", "ui-badge");
        if (isOv) badge.dataset.tone = "info";
        inp.oninput = () => {
          const v = inp.value.trim();
          drafts.set(k, v);
          const on = !!v && v !== r.formula;
          badge.textContent = on ? "Override" : "Formula";
          if (on) badge.dataset.tone = "info"; else delete badge.dataset.tone;
          syncValidation();
        };
        inputsByKey.set(k, inp);
        const tdIn = el("td"), tdBadge = el("td");
        tdIn.append(inp); tdBadge.append(badge);
        tr.append(
          el("td", r.channel),
          el("td", r.sheetName),
          el("td", r.logicalRef, "ann-ref"),
          el("td", r.formula, "ann-ref"),
          tdIn,
          tdBadge
        );
        frag.append(tr);
      }
      tbody.append(frag);
      filterWrap.setCount(q ? shown + " / " + rows.length : "");
      if (!shown) {
        table.hidden = true;
        emptyHost.hidden = false;
        const clearBtn = uiBtn("Clear filter", () => { filter.value = ""; render(); filter.focus(); }, "secondary", "sm");
        emptyHost.replaceChildren(K?.empty
          ? K.empty({title: "No matching channel components", text: "Try a different filter or clear the search box.", actions: [clearBtn], centred: true})
          : (() => {
            const box = el("div", null, "ui-empty"); box.dataset.centred = "";
            box.append(el("p", "No matching channel components", "ui-empty-title"), el("p", "Try a different filter or clear the search box."));
            const act = el("div", null, "ui-empty-actions"); act.append(clearBtn); box.append(act);
            return box;
          })());
      } else {
        table.hidden = false;
        emptyHost.hidden = true;
      }
      syncValidation();
    }
    render();
    showDialog(d, {title, body, actions, initialFocus: filter});
    return d;
  }

  const workflows = {
    "pcb-annotate": {open: ctx => open(ctx)},
    "board-channel-overrides": {open: ctx => openOverrides(ctx)}
  };

  return {ORDERS, SIDE_MODES, SCOPES, planPCB, planBackAnnotation, preparePCB, applyPCB, open, openOverrides, workflows};
})();
if (globalThis.document) {
  const register = () => {
    const N = globalThis.WaffleNavCommon;
    N?.menuItem?.("tools", "pcb-annotate", "Annotation » Positional Re-Annotate PCB…", {scope: "pcb"});
    N?.menuItem?.("tools", "board-channel-overrides", "Annotation » Board-Level Channel Designators…");
    try {
      globalThis.WaffleKeymap?.registerCommand?.({id: "pcb-annotate", title: "Positional re-annotate PCB…", category: "Tools", action: "pcb-annotate", when: "pcb", defaultKeys: []});
      globalThis.WaffleKeymap?.registerCommand?.({id: "board-channel-overrides", title: "Board-level channel designators…", category: "Tools", action: "board-channel-overrides", when: "", defaultKeys: []});
    } catch {}
  };
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", register, {once: true});
  else register();
}
