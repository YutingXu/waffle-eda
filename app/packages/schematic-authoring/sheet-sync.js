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
    const COUNT_KEY = {"missing-entry": "missingEntry", "missing-port": "missingPort", "io-mismatch": "ioMismatch", "harness-mismatch": "harnessMismatch"};
    const counts = {total: rows.length, missingEntry: 0, missingPort: 0, ioMismatch: 0, harnessMismatch: 0, matched: 0};
    for (const r of rows) counts[COUNT_KEY[r.kind] || "matched"]++;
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
        symbol.entries ||= [];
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
    const parts = [
      ["addedEntries", "entry", "entries", "added"],
      ["addedPorts", "port", "ports", "added"],
      ["updatedEntries", "entry", "entries", "updated"],
      ["updatedPorts", "port", "ports", "updated"],
      ["removedEntries", "entry", "entries", "removed"],
      ["removedPorts", "port", "ports", "removed"]
    ].flatMap(([k, sg, pl, verb]) => counts[k] ? [counts[k] + " " + (counts[k] === 1 ? sg : pl) + " " + verb] : []);
    return parts.length ? "Synchronized: " + parts.join(", ") + "." : "Sheet entries and ports already match.";
  }

  // ------------------------------------------------------------------ dialog UI
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  const KIND_META = {
    "missing-entry": ["Missing entry", "warning"],
    "missing-port": ["Missing port", "warning"],
    "io-mismatch": ["I/O mismatch", "info"],
    "harness-mismatch": ["Harness mismatch", "danger"],
    matched: ["Matched", "success"]
  };
  const DIR_MAP = {
    "from-ports": {"missing-entry": "add-entry", "missing-port": "remove-entry", _: "entry-from-port"},
    "from-entries": {"missing-port": "add-port", "missing-entry": "remove-port", _: "port-from-entry"}
  };

  function open(ctx, opts = {}) {
    const project = ctx.project();
    const allPairs = pairs(project);
    if (!allPairs.length) {
      ctx.info("This project has no sheet symbols linked to child sheets.");
      return null;
    }
    const K = WaffleUIKit;
    const selItem = opts.symbol || ctx.selected?.();
    const initialSymbol = selItem?.kind === "sheetsymbol" && allPairs.some(p => p.symbol.id === selItem.id) ? selItem.id : "";
    const state = {symbolId: initialSymbol, includeMatched: false, rows: []};

    const d = el("dialog", null, "work-dialog ui-dialog sheet-sync-dialog");
    d.setAttribute("aria-label", "Synchronize sheet entries and ports");
    const title = el("h2", "Synchronize Sheet Entries and Ports", "ui-dialog-title");
    const body = el("div", null, "sheet-sync-body");

    const controls = el("div", null, "sheet-sync-controls");
    const symSel = K.select([
      ["", "All sheet symbols (" + allPairs.length + ")"],
      ...allPairs.map(p => [p.symbol.id, p.parent.name + " / " + (p.symbol.name || "Sheet") + " → " + p.child.name])
    ], {value: state.symbolId, label: "Sheet symbol scope", onChange: v => { state.symbolId = v; refresh(); }});

    const showLabel = K.checkbox("Show matched", {checked: false, onChange: v => { state.includeMatched = v; refresh(); }});

    const bulk = el("div", null, "sheet-sync-bulk");
    const setDirection = pref => {
      const m = DIR_MAP[pref];
      for (const r of state.rows) if (r.kind !== "matched") r.action = m ? (m[r.kind] || m._) : "skip";
      render();
    };
    bulk.append(
      K.button("Sync from ports", {variant: "quiet", size: "sm", run: () => setDirection("from-ports")}),
      K.button("Sync from entries", {variant: "quiet", size: "sm", run: () => setDirection("from-entries")}),
      K.button("Ignore all", {variant: "quiet", size: "sm", run: () => setDirection("skip")})
    );
    controls.append(symSel, showLabel, bulk);

    const wrap = K.analysisTable(["Sheet symbol", "Name", "Parent entry", "Child port", "Difference", "Action"], null, null, {
      wrapClass: "sheet-sync-table-wrap", tableClass: "ui-table sheet-sync-table"
    });
    const tbody = wrap.querySelector("tbody");

    const status = el("div", null, "ui-dialog-status");
    status.setAttribute("role", "status");
    body.append(controls, wrap);

    const actions = el("div", null, "work-actions");
    const closeBtn = K.button("Close", {variant: "secondary", run: () => d.close()});
    const applyBtn = K.button("Apply changes", {variant: "primary", run: () => {
      const todo = state.rows.filter(r => r.action && r.action !== "skip");
      if (!todo.length) return;
      const touched = [];
      let counts;
      ctx.edit(() => { counts = apply(ctx.project(), todo, {defs: ctx.defs?.(), touched}); }, "Synchronize sheet entries and ports", () => touched);
      const msg = counts ? summaryText(counts) : null;
      if (msg) ctx.info?.(msg);
      refresh(msg);
    }});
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
          actionCell.append(K.select(r.actions.map(a => [a, ACTION_LABELS[a] || a]), {
            value: r.action, label: "Action for " + r.name,
            onChange: v => {
              r.action = v;
              if (v !== "skip") tr.dataset.state = "active"; else delete tr.dataset.state;
              updateSummary();
            }
          }));
        }
        const diffCell = el("td");
        diffCell.append(K.badge(...(KIND_META[r.kind] || [r.kind])));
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
        const tr = el("tr"), td = el("td");
        td.colSpan = 6;
        td.append(K.empty({text: "All sheet entries and child ports are in sync.", centred: true}));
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

    refresh();
    d.append(title, body, actions);
    WaffleShell.openDialog(d, {title, body, actions, initialFocus: symSel});
    return d;
  }

  return {ACTION_LABELS, pairs, childPorts, diff, apply, summaryText, open};
})();
