"use strict";
// Two-way Sheet Entry & Port Synchronization (Design » Synchronise sheet entries and ports…).
globalThis.WaffleSheetSync = (() => {
  const A = () => globalThis.Waffle;
  const SO = () => globalThis.WaffleSchObjects;
  const H = () => globalThis.WaffleHierarchy;
  const GRID = 2.54;
  const natural = new Intl.Collator("en", {numeric: true, sensitivity: "base"}).compare;
  const ACTION_LABELS = {
    "add-entry": "Add entry on parent", "remove-port": "Remove port on child",
    "add-port": "Add port on child", "remove-entry": "Remove entry on parent",
    "entry-from-port": "Update entry from port", "port-from-entry": "Update port from entry", skip: "Ignore"
  };
  const IO_LABELS = {unspecified: "Unspecified", input: "Input", output: "Output", bidirectional: "Bidirectional"};
  const isPortItem = i => H()?.sourceType ? H().sourceType(i) === "port" : (i?.kind === "port" || (i?.kind === "netlabel" && i.schPaint?.type === "port"));

  function childPorts(doc) {
    const out = [], seen = new Set();
    for (const i of doc?.items || []) {
      const name = isPortItem(i) ? String(i.text || "").trim() : "";
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({id: i.id, item: i, name, io: i.io || "unspecified", harnessType: String(i.harnessType || "").trim()});
    }
    return out.sort((a, b) => natural(a.name, b.name));
  }
  function pairs(project, opts = {}) {
    const out = [];
    for (const parent of (project?.documents || []).filter(d => d.kind === "schematic")) {
      if (opts.sheetId && parent.id !== opts.sheetId) continue;
      for (const symbol of parent.items) {
        if (symbol.kind !== "sheetsymbol" || (opts.symbolId && symbol.id !== opts.symbolId)) continue;
        const child = A().childSheet(project, parent, symbol);
        if (child) out.push({parent, symbol, child});
      }
    }
    return out;
  }

  function diff(project, opts = {}) {
    const so = SO(), list = pairs(project, opts), rows = [];
    const entryPort = name => so?.entryPort ? so.entryPort(name) : name;
    for (const {parent, symbol, child} of list) {
      const ports = childPorts(child), portByName = new Map(ports.map(p => [p.name, p])), entryByName = new Map();
      const entries = (symbol.entries || []).map(e => ({id: e.id, entry: e, rawName: e.name, name: entryPort(e.name), side: e.side || "left", offset: e.offset, io: e.io || "unspecified", harnessType: String(e.harnessType || "").trim()}));
      for (const e of entries) if (!entryByName.has(e.name)) entryByName.set(e.name, e);
      for (const name of [...new Set([...ports.map(p => p.name), ...entries.map(e => e.name)])].sort(natural)) {
        const p = portByName.get(name) || null, e = entryByName.get(name) || null;
        let kind = "matched", actions = ["skip"], action = "skip", detail = "Matched";
        if (p && !e) {
          kind = "missing-entry"; actions = ["add-entry", "remove-port", "skip"]; action = "add-entry";
          detail = "Missing entry on " + (symbol.name || "sheet symbol");
        } else if (e && !p) {
          kind = "missing-port"; actions = ["add-port", "remove-entry", "skip"]; action = "add-port";
          detail = "Missing port on " + child.name;
        } else if (e && p) {
          const hDiff = e.harnessType !== p.harnessType, ioDiff = e.io !== p.io;
          if (hDiff || ioDiff) {
            actions = ["entry-from-port", "port-from-entry", "skip"];
            if (hDiff) {
              kind = "harness-mismatch"; action = p.harnessType ? "entry-from-port" : "port-from-entry";
              detail = "Harness type: " + (e.harnessType || "signal") + " vs " + (p.harnessType || "signal") + (ioDiff ? "; I/O: " + e.io + " vs " + p.io : "");
            } else {
              kind = "io-mismatch"; action = p.io !== "unspecified" ? "entry-from-port" : "port-from-entry";
              detail = "I/O: " + e.io + " vs " + p.io;
            }
          }
        }
        if (kind === "matched" && !opts.includeMatched) continue;
        rows.push({
          id: parent.id + ":" + symbol.id + ":" + name, parentId: parent.id, parentName: parent.name,
          symbolId: symbol.id, symbolName: symbol.name || "Sheet", childId: child.id, childName: child.name,
          name, kind, detail,
          entry: e ? {id: e.id, name: e.rawName, side: e.side, offset: e.offset, io: e.io, harnessType: e.harnessType} : null,
          port: p ? {id: p.id, name: p.name, io: p.io, harnessType: p.harnessType} : null,
          actions, action
        });
      }
    }
    const COUNT_KEY = {"missing-entry": "missingEntry", "missing-port": "missingPort", "io-mismatch": "ioMismatch", "harness-mismatch": "harnessMismatch"};
    const counts = {total: rows.length, missingEntry: 0, missingPort: 0, ioMismatch: 0, harnessMismatch: 0, matched: 0};
    for (const r of rows) counts[COUNT_KEY[r.kind] || "matched"]++;
    return {pairs: list, rows, counts};
  }

  function portPlacer(child, dropped) {
    const a = A();
    const occupied = new Map();
    const noteOcc = (x, y, delta) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const k = a.pointKey([x, y]), n = (occupied.get(k) || 0) + delta;
      if (n > 0) occupied.set(k, n); else occupied.delete(k);
    };
    let stats = null;
    const scanStats = () => {
      let leftCount = 0, leftMinX = Infinity, leftMaxY = -Infinity;
      let rightCount = 0, rightMaxX = -Infinity, rightMaxY = -Infinity;
      let allMinX = Infinity, allMaxX = -Infinity, allMaxY = -Infinity;
      let anyPt = false, minX = Infinity, maxX = -Infinity, minY = Infinity;
      for (const i of child.items) {
        if (dropped.has(i)) continue;
        if (isPortItem(i)) {
          if (i.x < allMinX) allMinX = i.x;
          if (i.x > allMaxX) allMaxX = i.x;
          if (i.y > allMaxY) allMaxY = i.y;
          if ((i.angle || 0) !== 180) {
            leftCount++; if (i.x < leftMinX) leftMinX = i.x; if (i.y > leftMaxY) leftMaxY = i.y;
          } else {
            rightCount++; if (i.x > rightMaxX) rightMaxX = i.x; if (i.y > rightMaxY) rightMaxY = i.y;
          }
        }
        if (Number.isFinite(i.x) && Number.isFinite(i.y)) {
          anyPt = true; if (i.x < minX) minX = i.x; if (i.x > maxX) maxX = i.x; if (i.y < minY) minY = i.y;
        } else if (Array.isArray(i.points)) {
          for (const q of i.points) { anyPt = true; if (q[0] < minX) minX = q[0]; if (q[0] > maxX) maxX = q[0]; if (q[1] < minY) minY = q[1]; }
        }
      }
      return {leftCount, leftMinX, leftMaxY, rightCount, rightMaxX, rightMaxY, allMinX, allMaxX, allMaxY, anyPt, minX, maxX, minY};
    };
    for (const i of child.items) if (!dropped.has(i)) noteOcc(i.x, i.y, 1);
    return {
      next(io) {
        const s = stats ||= scanStats(), leftSide = io !== "output";
        let x = leftSide ? 12.7 : 180.34, y = 12.7;
        if (s.leftCount + s.rightCount > 0) {
          const sameCount = leftSide ? s.leftCount : s.rightCount;
          if (sameCount > 0) {
            x = leftSide ? s.leftMinX : s.rightMaxX;
            y = (leftSide ? s.leftMaxY : s.rightMaxY) + GRID * 2;
          } else {
            x = leftSide ? s.allMinX : s.allMaxX;
            y = s.allMaxY + GRID * 2;
          }
        } else if (s.anyPt) {
          x = a.snap(leftSide ? s.minX - GRID * 4 : s.maxX + GRID * 4, GRID);
          y = a.snap(s.minY, GRID);
        }
        let py = a.snap(y, GRID);
        for (let guard = 0; guard < 500 && occupied.has(a.pointKey([x, py])); guard++) py = a.snap(py + GRID * 2, GRID);
        const pt = [a.snap(x, GRID), py];
        noteOcc(pt[0], pt[1], 1);
        if (pt[0] < s.allMinX) s.allMinX = pt[0];
        if (pt[0] > s.allMaxX) s.allMaxX = pt[0];
        if (pt[1] > s.allMaxY) s.allMaxY = pt[1];
        if (leftSide) { s.leftCount++; if (pt[0] < s.leftMinX) s.leftMinX = pt[0]; if (pt[1] > s.leftMaxY) s.leftMaxY = pt[1]; }
        else { s.rightCount++; if (pt[0] > s.rightMaxX) s.rightMaxX = pt[0]; if (pt[1] > s.rightMaxY) s.rightMaxY = pt[1]; }
        return pt;
      },
      removed(item) { noteOcc(item.x, item.y, -1); stats = null; }
    };
  }

  // Carries out the chosen rows. Throws why when a symbol cannot take its new entries without changing a net.
  function apply(project, rows, opts = {}) {
    A().locks.automatic("synced");
    const so = SO(), defs = opts.defs || new Map((project.library || []).map(d => [d.id, d]));
    const docs = new Map((project.documents || []).map(d => [d.id, d])), touchedDocs = new Map(), bySymbol = new Map();
    const touch = (doc, item) => { if (!doc) return; let s = touchedDocs.get(doc); if (!s) touchedDocs.set(doc, s = new Set()); if (item) s.add(item); };
    const counts = {addedEntries: 0, addedPorts: 0, removedEntries: 0, removedPorts: 0, updatedEntries: 0, updatedPorts: 0, total: 0};
    for (const r of rows || []) {
      if (!r || r.action === "skip") continue;
      const k = r.parentId + "|" + r.symbolId;
      let g = bySymbol.get(k); if (!g) bySymbol.set(k, g = []); g.push(r);
    }
    const syncAttrs = (dst, src) => { dst.io = src.io || "unspecified"; if (src.harnessType) dst.harnessType = src.harnessType; else delete dst.harnessType; };
    for (const group of bySymbol.values()) {
      const parent = docs.get(group[0].parentId), child = docs.get(group[0].childId);
      const symbol = parent?.items.find(i => i.id === group[0].symbolId && i.kind === "sheetsymbol");
      if (!parent || !child || !symbol) continue;
      const WE = globalThis.WaffleWireEdit, removedPortPolys = [];
      const added = group.filter(r => r.action === "add-entry" && r.port).map(r => r.port);
      const removed = new Set(group.filter(r => r.action === "remove-entry" && r.entry).map(r => r.entry.id));
      const updated = new Map(group.filter(r => r.action === "entry-from-port" && r.entry && r.port).map(r => [r.entry.id, r.port]));
      if (added.length) symbol.entries ||= [];
      if (added.length || symbol.entries?.some(e => removed.has(e.id) || updated.has(e.id))) try {
        for (const item of so.withEntryWires(parent, defs, symbol, () => {
          const kept = symbol.entries.filter(e => !removed.has(e.id)), fresh = so.layoutEntries(added, kept), synced = kept.filter(e => updated.has(e.id));
          for (const e of synced) syncAttrs(e, updated.get(e.id));
          counts.removedEntries += symbol.entries.length - kept.length; counts.updatedEntries += synced.length; counts.addedEntries += fresh.length;
          symbol.entries = [...kept, ...fresh];
          so.fitSymbol(symbol);
        })) touch(parent, item);
      } catch (e) { if (e.quiet) e.message = (symbol.name || "Sheet") + ": " + e.message; throw e; }
      const childById = new Map(child.items.map(i => [i.id, i]));
      const dropped = new Set(), toRemove = new Set();
      for (const r of group) if (r.action === "remove-port" && r.port) {
        const p = childById.get(r.port.id);
        if (p) toRemove.add(p);
      }
      if (toRemove.size && WE?.wireSnapshot) removedPortPolys.push(...WE.wireSnapshot(child, defs, [...toRemove]));
      let placer = null;
      for (const r of group) {
        if (r.action === "add-port" && r.entry) {
          placer ||= portPlacer(child, dropped);
          const port = so.make("port", placer.next(r.entry.io), {
            text: r.name, io: r.entry.io || "unspecified", angle: r.entry.io === "output" ? 180 : 0,
            ...(r.entry.harnessType ? {harnessType: r.entry.harnessType} : {})
          });
          child.items.push(port); childById.set(port.id, port); touch(child, port); counts.addedPorts++;
        } else if (r.action === "remove-port" && r.port) {
          const p = childById.get(r.port.id);
          if (p && !dropped.has(p)) {
            dropped.add(p); childById.delete(r.port.id); placer?.removed(p);
            touch(child, p); counts.removedPorts++;
          }
        } else if (r.action === "port-from-entry" && r.entry && r.port) {
          const p = childById.get(r.port.id);
          if (p) { syncAttrs(p, r.entry); touch(child, p); counts.updatedPorts++; }
        }
      }
      if (dropped.size) {
        let next = 0;
        for (const item of child.items) if (!dropped.has(item)) child.items[next++] = item;
        child.items.length = next;
      }
      if (removedPortPolys.length && WE?.finish) {
        for (const j of WE.finish(child, defs, [], {beforePolys: removedPortPolys})) touch(child, j);
      }
    }
    counts.total = counts.addedEntries + counts.addedPorts + counts.removedEntries + counts.removedPorts + counts.updatedEntries + counts.updatedPorts;
    if (Array.isArray(opts.touched)) for (const [doc, s] of touchedDocs) opts.touched.push({doc, items: [...s]});
    return counts;
  }

  function summaryText(counts) {
    const parts = [
      ["addedEntries", "entry", "entries", "added"], ["addedPorts", "port", "ports", "added"],
      ["updatedEntries", "entry", "entries", "updated"], ["updatedPorts", "port", "ports", "updated"],
      ["removedEntries", "entry", "entries", "removed"], ["removedPorts", "port", "ports", "removed"]
    ].flatMap(([k, sg, pl, verb]) => counts[k] ? [counts[k] + " " + (counts[k] === 1 ? sg : pl) + " " + verb] : []);
    return parts.length ? "Synchronised: " + parts.join(", ") + "." : "Sheet entries and ports already match.";
  }

  // ------------------------------------------------------------------ dialog UI
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  const KIND_META = {"missing-entry": ["Missing entry", "warning"], "missing-port": ["Missing port", "warning"], "io-mismatch": ["I/O mismatch", "info"], "harness-mismatch": ["Harness mismatch", "danger"], matched: ["Matched", "success"]};
  const DIR_MAP = {"from-ports": {"missing-entry": "add-entry", "missing-port": "remove-entry", _: "entry-from-port"}, "from-entries": {"missing-port": "add-port", "missing-entry": "remove-port", _: "port-from-entry"}};

  // Banded large, the twin of Parameter manager: the scope and the bulk directions in the toolbar band, the differences
  // as the body's table, the count in the footer status, and Cancel · Apply changes.
  function open(ctx, opts = {}) {
    const allPairs = pairs(ctx.project()), current = WaffleProjectSession.capture(ctx, {document:true, object:false});
    if (!allPairs.length) { ctx.info("This project has no sheet symbols linked to child sheets."); return null; }
    const K = WaffleUIKit, selItem = opts.symbol || ctx.selected?.();
    const state = {symbolId: selItem?.kind === "sheetsymbol" && allPairs.some(p => p.symbol.id === selItem.id) ? selItem.id : "", includeMatched: false, rows: []};
    const symSel = K.select([["", "All sheet symbols (" + allPairs.length + ")"], ...allPairs.map(p => [p.symbol.id, p.parent.name + " / " + (p.symbol.name || "Sheet") + " → " + p.child.name])],
      {value: state.symbolId, label: "Sheet symbol scope", onChange: v => { state.symbolId = v; refresh(); }});
    const showLabel = K.checkbox("Show matched", {checked: false, onChange: v => { state.includeMatched = v; refresh(); }});
    const setDir = pref => { const m = DIR_MAP[pref]; for (const r of state.rows) if (r.kind !== "matched") r.action = m ? (m[r.kind] || m._) : "skip"; render(); };
    const bulk = [["Sync from ports", "from-ports"], ["Sync from entries", "from-entries"], ["Ignore all", "skip"]].map(([lbl, dir]) => K.button(lbl, {size: "sm", run: () => setDir(dir)}));
    const table = K.analysisTable(["Sheet symbol", "Name", "Parent entry", "Child port", "Difference", "Action"], null, null, {tableClass: "ui-table"}).firstElementChild;
    const tbody = table.tBodies[0];
    const applyChanges = {label: "Apply changes", role: "primary", run: () => {
      if (!current()) return;
      if (!unchanged()) { refresh("The project changed. Review the changes again."); return false; }
      const todo = state.rows.filter(r => r.action && r.action !== "skip");
      if (!todo.length) return false;
      const touched = []; let counts;
      // (A refused change leaves the rows as the user set them, to adjust and try again.)
      try { A().editOrThrow(ctx, () => { counts = apply(ctx.project(), todo, {defs: ctx.defs?.(), touched}); }, "Synchronise sheet entries and ports", () => touched); }
      catch (e) { ctx.info?.(e.message); updateSummary(e.message); return false; }
      const msg = summaryText(counts);
      ctx.info?.(msg);
      refresh(msg);
      return false;
    }};
    const d = WaffleShell.dialog({title: "Synchronise sheet entries and ports", size: "large", className: "sheet-sync-dialog", toolbar: [symSel, showLabel, "|", ...bulk], body: [table],
      actions: [{label: "Cancel", role: "dismiss"}, applyChanges], initialFocus: symSel});

    const fmtSide = x => x ? (IO_LABELS[x.io] || x.io) + (x.harnessType ? " · " + x.harnessType : "") : "—";
    const differences = () => diff(ctx.project(), {symbolId: state.symbolId || undefined, includeMatched: state.includeMatched}).rows;
    let unchanged;
    function refresh(statusMsg = null) { state.rows = differences(); unchanged = WaffleProjectSession.holdValue(differences); render(statusMsg); }
    function updateSummary(statusMsg = null) {
      const diffs = state.rows.filter(r => r.kind !== "matched");
      const selected = diffs.filter(r => r.action !== "skip").length;
      d.update({status: statusMsg || (diffs.length ? diffs.length + " difference" + (diffs.length === 1 ? "" : "s") + " · " + selected + " selected" : "In sync")});
      applyChanges.button.disabled = selected === 0;
    }
    function render(statusMsg = null) {
      const frag = document.createDocumentFragment();
      for (const r of state.rows) {
        const tr = el("tr"), diffCell = el("td"), actionCell = el("td");
        if (r.kind !== "matched" && r.action !== "skip") tr.dataset.state = "active";
        diffCell.append(K.badge(...(KIND_META[r.kind] || [r.kind])));
        if (r.kind === "matched") actionCell.textContent = "—";
        else actionCell.append(K.select(r.actions.map(a => [a, ACTION_LABELS[a] || a]), {
          value: r.action, label: "Action for " + r.name,
          onChange: v => { r.action = v; if (v !== "skip") tr.dataset.state = "active"; else delete tr.dataset.state; updateSummary(); }
        }));
        tr.append(el("td", r.symbolName + " → " + r.childName), el("td", r.name), el("td", fmtSide(r.entry)), el("td", fmtSide(r.port)), diffCell, actionCell);
        frag.append(tr);
      }
      if (!state.rows.length) {
        const tr = el("tr"), td = el("td"); td.colSpan = 6;
        td.append(K.empty({text: "All sheet entries and child ports are in sync.", centred: true}));
        tr.append(td); frag.append(tr);
      }
      tbody.replaceChildren(frag); updateSummary(statusMsg);
    }
    refresh();
    return d;
  }

  return {ACTION_LABELS, pairs, childPorts, diff, apply, summaryText, open};
})();
