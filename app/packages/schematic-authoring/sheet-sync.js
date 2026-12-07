"use strict";
// Two-way Sheet Entry & Port Synchronization with a Difference Dialog (Altium: Design » Synchronize Sheet Entries and Ports…).
// Pure headless engine: pairs(), diff(), apply(); dialog UI: open(ctx, opts).
globalThis.WaffleSheetSync = (() => {
  const A = () => globalThis.Waffle;
  const SO = () => globalThis.WaffleSchObjects;
  const GRID = 2.54;
  const natural = new Intl.Collator("en", {numeric: true, sensitivity: "base"}).compare;

  const ACTION_LABELS = {
    "add-entry": "Add entry on parent",
    "remove-port": "Remove port on child",
    "add-port": "Add port on child",
    "remove-entry": "Remove entry on parent",
    "entry-from-port": "Update entry from port",
    "port-from-entry": "Update port from entry",
    "skip": "Ignore"
  };

  const IO_LABELS = {
    unspecified: "Unspecified",
    input: "Input",
    output: "Output",
    bidirectional: "Bidirectional"
  };

  function isPortItem(i) {
    return i?.kind === "port" || (i?.kind === "netlabel" && i.schPaint?.type === "port");
  }
  function childPorts(doc) {
    const out = [], byName = new Map();
    for (const i of doc?.items || []) {
      if (!isPortItem(i) || !i.text) continue;
      const name = String(i.text).trim();
      if (!name || byName.has(name)) continue;
      const entry = {
        id: i.id,
        item: i,
        name,
        io: i.io || "unspecified",
        harnessType: String(i.harnessType || "").trim()
      };
      byName.set(name, entry);
      out.push(entry);
    }
    return out.sort((a, b) => natural(a.name, b.name));
  }
  function pairs(project, opts = {}) {
    const out = [];
    const sheets = (project?.documents || []).filter(d => d.kind === "schematic");
    for (const parent of sheets) {
      if (opts.sheetId && parent.id !== opts.sheetId) continue;
      for (const symbol of parent.items) {
        if (symbol.kind !== "sheetsymbol") continue;
        if (opts.symbolId && symbol.id !== opts.symbolId) continue;
        const child = A().childSheet(project, parent, symbol);
        if (!child) continue;
        out.push({parent, symbol, child});
      }
    }
    return out;
  }

  function diff(project, opts = {}) {
    const so = SO(), list = pairs(project, opts), rows = [];
    const entryPort = name => so?.entryPort ? so.entryPort(name) : name;
    for (const {parent, symbol, child} of list) {
      const ports = childPorts(child);
      const portByName = new Map(ports.map(p => [p.name, p]));
      const entries = (symbol.entries || []).map(e => ({
        id: e.id,
        entry: e,
        rawName: e.name,
        name: entryPort(e.name),
        side: e.side || "left",
        offset: e.offset,
        io: e.io || "unspecified",
        harnessType: String(e.harnessType || "").trim()
      }));
      const entryByName = new Map();
      for (const e of entries) if (!entryByName.has(e.name)) entryByName.set(e.name, e);
      const allNames = [...new Set([...ports.map(p => p.name), ...entries.map(e => e.name)])].sort(natural);
      for (const name of allNames) {
        const p = portByName.get(name) || null;
        const e = entryByName.get(name) || null;
        let kind = "matched", actions = ["skip"], action = "skip", detail = "Matched";
        if (p && !e) {
          kind = "missing-entry";
          actions = ["add-entry", "remove-port", "skip"];
          action = "add-entry";
          detail = "Missing entry on " + (symbol.name || "sheet symbol");
        } else if (e && !p) {
          kind = "missing-port";
          actions = ["add-port", "remove-entry", "skip"];
          action = "add-port";
          detail = "Missing port on " + child.name;
        } else if (e && p) {
          const hDiff = e.harnessType !== p.harnessType;
          const ioDiff = e.io !== p.io;
          if (hDiff) {
            kind = "harness-mismatch";
            actions = ["entry-from-port", "port-from-entry", "skip"];
            action = p.harnessType ? "entry-from-port" : "port-from-entry";
            detail = "Harness type: " + (e.harnessType || "signal") + " vs " + (p.harnessType || "signal") + (ioDiff ? "; I/O: " + e.io + " vs " + p.io : "");
          } else if (ioDiff) {
            kind = "io-mismatch";
            actions = ["entry-from-port", "port-from-entry", "skip"];
            action = p.io !== "unspecified" ? "entry-from-port" : "port-from-entry";
            detail = "I/O: " + e.io + " vs " + p.io;
          }
        }
        if (kind === "matched" && !opts.includeMatched) continue;
        rows.push({
          id: parent.id + ":" + symbol.id + ":" + name,
          parentId: parent.id,
          parentName: parent.name,
          symbolId: symbol.id,
          symbolName: symbol.name || "Sheet",
          childId: child.id,
          childName: child.name,
          name,
          kind,
          detail,
          entry: e ? {id: e.id, name: e.rawName, side: e.side, offset: e.offset, io: e.io, harnessType: e.harnessType} : null,
          port: p ? {id: p.id, name: p.name, io: p.io, harnessType: p.harnessType} : null,
          actions,
          action
        });
      }
    }
    const counts = {total: rows.length, missingEntry: 0, missingPort: 0, ioMismatch: 0, harnessMismatch: 0, matched: 0};
    for (const r of rows) {
      if (r.kind === "missing-entry") counts.missingEntry++;
      else if (r.kind === "missing-port") counts.missingPort++;
      else if (r.kind === "io-mismatch") counts.ioMismatch++;
      else if (r.kind === "harness-mismatch") counts.harnessMismatch++;
      else counts.matched++;
    }
    return {pairs: list, rows, counts};
  }

  // Pick a clean grid-aligned placement position for a newly created port on `child` sheet.
  function nextPortPoint(child, io, index) {
    const a = A();
    const existingPorts = child.items.filter(isPortItem);
    const leftSide = io !== "output";
    let x = leftSide ? 12.7 : 180.34, y = 12.7;
    if (existingPorts.length) {
      const sameSide = existingPorts.filter(p => leftSide ? (p.angle || 0) !== 180 : (p.angle || 0) === 180);
      const ref = sameSide.length ? sameSide : existingPorts;
      x = leftSide ? Math.min(...ref.map(p => p.x)) : Math.max(...ref.map(p => p.x));
      y = Math.max(...ref.map(p => p.y)) + GRID * 2;
    } else if (child.items.length) {
      const xs = [], ys = [];
      for (const i of child.items) {
        if (Number.isFinite(i.x) && Number.isFinite(i.y)) { xs.push(i.x); ys.push(i.y); }
        else if (Array.isArray(i.points)) for (const q of i.points) { xs.push(q[0]); ys.push(q[1]); }
      }
      if (xs.length) {
        x = leftSide ? a.snap(Math.min(...xs) - GRID * 4, GRID) : a.snap(Math.max(...xs) + GRID * 4, GRID);
        y = a.snap(Math.min(...ys), GRID);
      }
    }
    const occupied = new Set(child.items.filter(i => Number.isFinite(i.x) && Number.isFinite(i.y)).map(i => a.pointKey([i.x, i.y])));
    let py = a.snap(y + index * GRID * 2, GRID);
    for (let guard = 0; guard < 500 && occupied.has(a.pointKey([x, py])); guard++) py = a.snap(py + GRID * 2, GRID);
    return [a.snap(x, GRID), py];
  }

  function apply(project, rows, opts = {}) {
    const a = A(), so = SO(), defs = opts.defs || new Map((project.library || []).map(d => [d.id, d]));
    const docs = new Map((project.documents || []).map(d => [d.id, d]));
    const touchedDocs = new Map();
    const touch = (doc, item) => {
      if (!doc) return;
      if (!touchedDocs.has(doc)) touchedDocs.set(doc, new Set());
      if (item) touchedDocs.get(doc).add(item);
    };
    const counts = {addedEntries: 0, addedPorts: 0, removedEntries: 0, removedPorts: 0, updatedEntries: 0, updatedPorts: 0, total: 0};
    // Group rows by parent+symbol so entryWires runs once per symbol.
    const bySymbol = new Map();
    for (const r of rows || []) {
      if (!r || r.action === "skip") continue;
      const k = r.parentId + "|" + r.symbolId;
      if (!bySymbol.has(k)) bySymbol.set(k, []);
      bySymbol.get(k).push(r);
    }
    const childAddCount = new Map();
    for (const group of bySymbol.values()) {
      const parent = docs.get(group[0].parentId), child = docs.get(group[0].childId);
      const symbol = parent?.items.find(i => i.id === group[0].symbolId && i.kind === "sheetsymbol");
      if (!parent || !child || !symbol) continue;
      const wires = so?.entryWires ? so.entryWires(parent, defs, symbol) : null;
      let symbolChanged = false;
      const newPortsForEntries = [];
      for (const r of group) {
        if (r.action === "add-entry" && r.port) {
          newPortsForEntries.push(r.port);
        } else if (r.action === "remove-entry" && r.entry) {
          const idx = symbol.entries.findIndex(e => e.id === r.entry.id);
          if (idx >= 0) {
            symbol.entries.splice(idx, 1);
            symbolChanged = true;
            counts.removedEntries++;
          }
        } else if (r.action === "add-port" && r.entry) {
          const n = childAddCount.get(child.id) || 0;
          childAddCount.set(child.id, n + 1);
          const at = nextPortPoint(child, r.entry.io, n);
          const port = so.make("port", at, {
            text: r.name,
            io: r.entry.io || "unspecified",
            angle: r.entry.io === "output" ? 180 : 0,
            ...(r.entry.harnessType ? {harnessType: r.entry.harnessType} : {})
          });
          child.items.push(port);
          touch(child, port);
          counts.addedPorts++;
        } else if (r.action === "remove-port" && r.port) {
          const idx = child.items.findIndex(i => i.id === r.port.id);
          if (idx >= 0) {
            const [gone] = child.items.splice(idx, 1);
            touch(child, gone);
            counts.removedPorts++;
          }
        } else if (r.action === "entry-from-port" && r.entry && r.port) {
          const e = symbol.entries.find(x => x.id === r.entry.id);
          if (e) {
            e.io = r.port.io || "unspecified";
            if (r.port.harnessType) e.harnessType = r.port.harnessType;
            else delete e.harnessType;
            symbolChanged = true;
            counts.updatedEntries++;
          }
        } else if (r.action === "port-from-entry" && r.entry && r.port) {
          const p = child.items.find(i => i.id === r.port.id);
          if (p) {
            const altiumPainted = p.kind === "netlabel" && p.schPaint?.type === "port";
            if (!altiumPainted && p.kind !== "port") p.kind = "port";
            p.io = r.entry.io || "unspecified";
            if (r.entry.harnessType) p.harnessType = r.entry.harnessType;
            else delete p.harnessType;
            touch(child, p);
            counts.updatedPorts++;
          }
        }
      }
      if (newPortsForEntries.length) {
        const added = so.layoutEntries(newPortsForEntries, symbol.entries);
        symbol.entries.push(...added);
        counts.addedEntries += added.length;
        symbolChanged = true;
      }
      if (symbolChanged) {
        so.fitSymbol(symbol);
        if (wires) {
          const moved = wires.apply();
          wires.finish();
          for (const w of moved || []) touch(parent, w);
        }
        touch(parent, symbol);
      }
    }
    counts.total = counts.addedEntries + counts.addedPorts + counts.removedEntries + counts.removedPorts + counts.updatedEntries + counts.updatedPorts;
    if (Array.isArray(opts.touched)) {
      for (const [doc, set] of touchedDocs) opts.touched.push({doc, items: [...set]});
    }
    return counts;
  }

  function summaryText(counts) {
    const parts = [];
    if (counts.addedEntries) parts.push(counts.addedEntries + " entr" + (counts.addedEntries === 1 ? "y" : "ies") + " added");
    if (counts.addedPorts) parts.push(counts.addedPorts + " port" + (counts.addedPorts === 1 ? "" : "s") + " added");
    if (counts.updatedEntries) parts.push(counts.updatedEntries + " entr" + (counts.updatedEntries === 1 ? "y" : "ies") + " updated");
    if (counts.updatedPorts) parts.push(counts.updatedPorts + " port" + (counts.updatedPorts === 1 ? "" : "s") + " updated");
    if (counts.removedEntries) parts.push(counts.removedEntries + " entr" + (counts.removedEntries === 1 ? "y" : "ies") + " removed");
    if (counts.removedPorts) parts.push(counts.removedPorts + " port" + (counts.removedPorts === 1 ? "" : "s") + " removed");
    return parts.length ? "Synchronized: " + parts.join(", ") + "." : "Sheet entries and ports already match.";
  }

  // ------------------------------------------------------------------ dialog UI
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function badgeFor(kind) {
    const b = el("span", {
      "missing-entry": "Missing entry",
      "missing-port": "Missing port",
      "io-mismatch": "I/O mismatch",
      "harness-mismatch": "Harness mismatch",
      "matched": "Matched"
    }[kind] || kind, "ui-badge");
    const tone = {
      "missing-entry": "warning",
      "missing-port": "warning",
      "io-mismatch": "info",
      "harness-mismatch": "danger",
      "matched": "success"
    }[kind];
    if (tone) b.dataset.tone = tone;
    return b;
  }
  function open(ctx, opts = {}) {
    const project = ctx.project();
    const allPairs = pairs(project);
    if (!allPairs.length) {
      ctx.info("This project has no sheet symbols linked to child sheets.");
      return null;
    }
    const selItem = opts.symbol || ctx.selected?.();
    const initialSymbol = selItem?.kind === "sheetsymbol" && allPairs.some(p => p.symbol.id === selItem.id) ? selItem.id : "";
    const state = {symbolId: initialSymbol, includeMatched: false, rows: []};

    const d = el("dialog", null, "work-dialog ui-dialog sheet-sync-dialog");
    d.setAttribute("aria-label", "Synchronize sheet entries and ports");
    const title = el("h2", "Synchronize Sheet Entries and Ports", "ui-dialog-title");
    const body = el("div", null, "sheet-sync-body");

    const controls = el("div", null, "sheet-sync-controls");
    const symSel = el("select", null, "ui-field");
    symSel.setAttribute("aria-label", "Sheet symbol scope");
    symSel.add(new Option("All sheet symbols (" + allPairs.length + ")", ""));
    for (const p of allPairs) symSel.add(new Option(p.parent.name + " / " + (p.symbol.name || "Sheet") + " → " + p.child.name, p.symbol.id));
    symSel.value = state.symbolId;

    const showLabel = el("label", null, "ui-checkbox-row");
    const showBox = el("input", null, "ui-checkbox");
    showBox.type = "checkbox";
    showBox.checked = false;
    showLabel.append(showBox, el("span", "Show matched"));

    const bulk = el("div", null, "sheet-sync-bulk");
    const K = globalThis.WaffleUIKit;
    const mkBtn = (label, fn, {variant = "quiet", size} = {}) => K?.button
      ? K.button(label, {variant, size, run: fn})
      : WaffleUI?.nativeButton
        ? WaffleUI.nativeButton(label, fn, "", "", {variant, size})
        : (() => { const b = el("button", label, "ui-button"); b.type = "button"; b.dataset.variant = variant; if (size) b.dataset.size = size; b.onclick = fn; return b; })();
    const setDirection = pref => {
      for (const r of state.rows) {
        if (r.kind === "matched") continue;
        if (pref === "skip") r.action = "skip";
        else if (pref === "from-ports") {
          r.action = r.kind === "missing-entry" ? "add-entry"
            : r.kind === "missing-port" ? "remove-entry"
            : "entry-from-port";
        } else if (pref === "from-entries") {
          r.action = r.kind === "missing-port" ? "add-port"
            : r.kind === "missing-entry" ? "remove-port"
            : "port-from-entry";
        }
      }
      render();
    };
    bulk.append(
      mkBtn("Sync from ports", () => setDirection("from-ports"), {size: "sm"}),
      mkBtn("Sync from entries", () => setDirection("from-entries"), {size: "sm"}),
      mkBtn("Ignore all", () => setDirection("skip"), {size: "sm"})
    );
    controls.append(symSel, showLabel, bulk);

    const wrap = el("div", null, "sheet-sync-table-wrap");
    const table = el("table", null, "ui-table sheet-sync-table");
    const thead = el("thead"), htr = el("tr");
    for (const h of ["Sheet symbol", "Name", "Parent entry", "Child port", "Difference", "Action"]) {
      const th = el("th", h);
      th.scope = "col";
      htr.append(th);
    }
    thead.append(htr);
    const tbody = el("tbody");
    table.append(thead, tbody);
    wrap.append(table);

    const status = el("div", null, "ui-dialog-status sheet-sync-status");
    status.setAttribute("role", "status");
    body.append(controls, wrap);

    const actions = el("div", null, "work-actions");
    const closeBtn = mkBtn("Close", () => d.close(), {variant: "secondary"});
    const applyBtn = mkBtn("Apply changes", () => {
      const todo = state.rows.filter(r => r.action && r.action !== "skip");
      if (!todo.length) return;
      const touched = [];
      let counts;
      ctx.edit(() => { counts = apply(ctx.project(), todo, {defs: ctx.defs?.(), touched}); }, "Synchronize sheet entries and ports", () => touched);
      const msg = counts ? summaryText(counts) : null;
      if (msg) ctx.info?.(msg);
      refresh(msg);
    }, {variant: "primary"});
    actions.append(status, closeBtn, applyBtn);

    function refresh(statusMsg = null) {
      const res = diff(ctx.project(), {symbolId: state.symbolId || undefined, includeMatched: state.includeMatched});
      state.rows = res.rows;
      render(statusMsg);
    }
    const fmtIo = v => IO_LABELS[v] || v;
    function render(statusMsg = null) {
      tbody.replaceChildren();
      const frag = document.createDocumentFragment();
      for (const r of state.rows) {
        const tr = el("tr");
        if (r.kind !== "matched" && r.action !== "skip") tr.dataset.state = "active";
        const entryText = r.entry ? fmtIo(r.entry.io) + (r.entry.harnessType ? " · " + r.entry.harnessType : "") : "—";
        const portText = r.port ? fmtIo(r.port.io) + (r.port.harnessType ? " · " + r.port.harnessType : "") : "—";
        const actionCell = el("td");
        if (r.kind === "matched") {
          actionCell.textContent = "—";
        } else {
          const sel = el("select", null, "ui-field");
          sel.setAttribute("aria-label", "Action for " + r.name);
          for (const a of r.actions) sel.add(new Option(ACTION_LABELS[a] || a, a));
          sel.value = r.action;
          sel.onchange = () => { r.action = sel.value; updateSummary(); };
          actionCell.append(sel);
        }
        const diffCell = el("td");
        diffCell.append(badgeFor(r.kind));
        tr.append(
          el("td", r.symbolName + " → " + r.childName),
          el("td", r.name, "sheet-sync-name"),
          el("td", entryText),
          el("td", portText),
          diffCell,
          actionCell
        );
        frag.append(tr);
      }
      tbody.append(frag);
      if (!state.rows.length) {
        const tr = el("tr"), td = el("td"), empty = el("div", "All sheet entries and child ports are in sync.", "ui-empty");
        empty.dataset.centred = "";
        td.colSpan = 6;
        td.append(empty);
        tr.append(td);
        tbody.append(tr);
      }
      updateSummary(statusMsg);
    }
    function updateSummary(statusMsg = null) {
      const diffs = state.rows.filter(r => r.kind !== "matched").length;
      const selected = state.rows.filter(r => r.kind !== "matched" && r.action !== "skip").length;
      status.textContent = statusMsg || (diffs ? diffs + " difference" + (diffs === 1 ? "" : "s") + " · " + selected + " selected" : "In sync");
      applyBtn.disabled = selected === 0;
    }

    symSel.onchange = () => { state.symbolId = symSel.value; refresh(); };
    showBox.onchange = () => { state.includeMatched = showBox.checked; refresh(); };

    refresh();
    if (globalThis.WaffleShell?.openDialog) {
      WaffleShell.openDialog(d, {title, body, actions, initialFocus: symSel});
    } else {
      d.append(title, body, actions);
      document.body.append(d);
      d.onclose = () => d.remove();
      globalThis.WaffleShell?.adoptDialog?.(d, {title, body, actions});
      d.showModal();
    }
    return d;
  }

  return {ACTION_LABELS, pairs, childPorts, diff, apply, summaryText, open};
})();
