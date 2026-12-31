"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
// Sparse Butter tables (app/kernel/records/table-data.js): axis IDs, cell hashing, validation, editing.
globalThis.WaffleTableData = (() => {
  const G = globalThis, Host = G.WaffleKernelHost, feature = "notebook.table.v1", version = "2.1";
  const limits = Object.freeze({rows: 8192, columns: 256, cells: 32768, merges: 1024, text: 16384, range: 8192});
  const indexes = new WeakMap(), axisIndexes = new WeakMap(), cellIndexes = new WeakMap(), mergeIndexes = new WeakMap(), cellVersions = new WeakMap(), kinds = new WeakMap(), cellIdentities = new WeakMap(), validatedViews = new WeakSet(), numericRegistrations = new WeakMap();
  const hashed = new Map(), encoder = new TextEncoder(), reservedKeys = ["kind", "localId", "tableId", "order", "__proto__", "constructor", "prototype"];
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k), obj = Host.isPlain, copy = Host.clone, fail = m => { throw Error(m); };
  const short = (s, max) => typeof s === "string" && s.length <= max, idOK = s => typeof s === "string" && /^[\x21-\x7e]{1,128}$/.test(s);
  const positive = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max, is = s => s?.tableVersion === 1, isItem = i => i?.kind === "textframe" && i.widget?.type === "table" && is(i.widget.state);
  const savedQueryScope = sc => obj(sc) && own(sc, "savedQueryId") && idOK(sc.savedQueryId) && Object.keys(sc).length === 1;
  const themes = new Set(["paper", "text", "muted", "accent", "line", "header", "band", "transparent"]), color = c => themes.has(c) || typeof c === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(c);
  const position = (r, c) => JSON.stringify([r, c]), isQueryCell = (s, row, colId) => row.removed || row.queryEmpty || !!(row.object && s.query?.fields.some(f => f.columnId === colId));
  const keepValid = (s, state) => { if (validatedViews.has(s)) validatedViews.add(state); return state; };
  function cellId(r, c) { const k = position(r, c); if (hashed.has(k)) return hashed.get(k);
    const h = "v" + G.WaffleSourceFile.sha256(encoder.encode(k)); if (hashed.size >= 32768) hashed.delete(hashed.keys().next().value);
    hashed.set(k, h); return h; }
  const axisIndex = axis => axisIndexes.get(axis) || axisIndexes.set(axis, new Map(axis.map((v, i) => [v.id, i]))).get(axis);
  const cellIndex = cells => { let m = cellIndexes.get(cells); if (!m) { m = {cells: new Map(), byId: new Map()};
      cells.forEach((c, i) => { m.cells.set(position(c.rowId, c.columnId), i); m.byId.set(c.id, i); });
      cellIndexes.set(cells, m); } return m; };
  const index = s => indexes.get(s) || indexes.set(s, {rows: axisIndex(s.rows), columns: axisIndex(s.columns), get cells() { return cellIndex(s.cells).cells; }, get byId() { return cellIndex(s.cells).byId; }}).get(s);
  const cellVersion = cells => cellVersions.get(cells) || cellVersions.set(cells, {id: {}}).get(cells);
  function recordCells(prev, next, changes, offset) {
    cellVersions.set(next, {id: {}, parent: cellVersion(prev).id, changes, offset}); const known = kinds.get(prev); if (!known) return;
    const counts = new Map(known);
    for (const {before, after} of changes) for (const [c, d] of [[before, -1], [after, 1]]) if (c?.content) { const k = c.content.kind, n = (counts.get(k) || 0) + d;
      if (n) counts.set(k, n); else counts.delete(k); }
    kinds.set(next, counts);
  }
  const contentKinds = s => { let c = kinds.get(s.cells); if (!c) { c = new Map();
      for (const {content} of s.cells) if (content) c.set(content.kind, (c.get(content.kind) || 0) + 1);
      kinds.set(s.cells, c); } return c; };
  const changedFrom = (n, p) => n.rows === p.rows && n.columns === p.columns && n.merges === p.merges && n.headerRows === p.headerRows && n.headerColumns === p.headerColumns && n.banded === p.banded && n.query === p.query && cellVersions.get(n.cells)?.parent === cellVersion(p.cells).id;
  function recentCellEdit(state) {
    const ch = cellVersions.get(state.cells)?.changes; if (ch?.length !== 1) return null; const edit = ch[0], {before, after} = edit;
    if (!after) return before && !state.cells.includes(before) ? edit : null; if (!before) return state.cells.at(-1) === after ? edit : null;
    if (get(state, after.rowId, after.columnId) !== after) return null;
    const {content: oc, style: os, ...of} = before, {content, style, ...nf} = after;
    return (content === oc || content === undefined || contentOK(content)) && (style === os || style === undefined || styleOK(style)) && (content !== undefined || style !== undefined) && equal(of, nf) ? edit : null;
  }
  const cellTransition = (prior, next) => { const v = cellVersions.get(next?.cells);
    if (!Number.isInteger(v?.offset) || !prior || !changedFrom(next, prior)) return null; const bk = Object.keys(prior), ak = Object.keys(next);
    return bk.length === ak.length && bk.every((k, i) => k === ak[i] && (k === "cells" || prior[k] === next[k])) ? v.changes[0] && {offset: v.offset, ...v.changes[0]} : null; };
  const cellUndoScope = (doc, item, prior, next) => ({doc, items: [item], ...(cellTransition(prior, next) && {tableCell: {item, prior, next}})});
  const replayCell = (s, offset, before, after) => { const cells = s.cells.slice(); cells.splice(offset, before ? 1 : 0, ...(after ? [after] : []));
    if (before && after && cellIndexes.has(s.cells)) cellIndexes.set(cells, cellIndex(s.cells));
    recordCells(s.cells, cells, [{before: before ? s.cells[offset] : undefined, after}], offset);
    return keepValid(s, {...s, cells}); };
  function changedCells(prior, next) {
    if (prior.cells === next.cells) return []; const v = cellVersions.get(next.cells); if (v?.parent === cellVersion(prior.cells).id) return v.changes;
    const lookup = cellIndex(prior.cells).byId, retained = new Set(), changes = [];
    for (const after of next.cells) { const before = prior.cells[lookup.get(after.id)]; retained.add(after.id); if (before !== after && !equal(before, after)) changes.push({before, after}); }
    if (retained.size !== prior.cells.length || changes.some(c => !c.before)) for (const before of prior.cells) if (!retained.has(before.id)) changes.push({before});
    return changes;
  }
  const styleOK = v => obj(v) && Object.entries(v).every(([k, x]) => k === "fill" || k === "color" ? color(x) : k === "align" ? ["left", "center", "right"].includes(x) : k === "vertical" ? ["top", "middle", "bottom"].includes(x) : k === "bold" || k === "italic" || k === "wrap" ? typeof x === "boolean" : k === "borders" && obj(x) && Object.entries(x).every(([e, st]) => ["top", "right", "bottom", "left"].includes(e) && color(st)));
  const refOK = r => obj(r) && /^[0-9a-f]{64}$/.test(r.sha256) && ["image/jpeg", "image/png", "image/webp", "image/heic", "image/svg+xml"].includes(r.mediaType) && positive(r.byteLength, 128 * 1048576);
  function contentOK(v) {
    if (!obj(v)) return false;
    switch (v.kind) {
      case "literal": return short(v.text, limits.text);
      case "field": return short(v.expression, 512) && (!v.binding || obj(v.binding));
      case "calculation": return idOK(v.documentId) && idOK(v.blockId) && (!v.instanceId || idOK(v.instanceId));
      case "formula": {
        if (!short(v.source, limits.text) || !v.source.startsWith("=") || !Array.isArray(v.references) || v.references.length > limits.range) return false; let end = 1;
        return v.references.every(r => { if (!obj(r) || !Array.isArray(r.span) || r.span.length !== 2 || !r.span.every(Number.isSafeInteger) || r.span[0] < end || r.span[1] <= r.span[0] || r.span[1] > v.source.length) return false; end = r.span[1]; return r.type === "design" ? short(r.name, 512) && (!r.target || obj(r.target)) : r.type === "cell" && (r.rowId === null || idOK(r.rowId)) && (r.columnId === null || idOK(r.columnId)) && typeof r.absoluteColumn === "boolean" && typeof r.absoluteRow === "boolean"; });
      }
      case "math": return short(v.tex, 4096);
      case "link": return short(v.label, 2048) && (typeof v.url === "string" && /^(?:https?:\/\/|mailto:)/i.test(v.url) && short(v.url, 4096) || obj(v.target) && idOK(v.target.documentId) && idOK(v.target.itemId));
      case "rich": if (!G.WaffleNotebook && typeof importScripts === "function") importScripts("../../kernel/records/notebook.js");
      if (!G.WaffleNotebook && typeof require === "function") require("./notebook.js"); return !!G.WaffleNotebook?.validate(v.richText);
      case "image": return refOK(v.assetRef) && short(v.alt ?? "", 2048);
      default: return false;
    }
  }
  function validateNativeCells(s, previousCell, visitCell) {
    if (!is(s) || !Array.isArray(s.rows) || !positive(s.rows.length, limits.rows) || !Array.isArray(s.columns) || !positive(s.columns.length, limits.columns) || !Array.isArray(s.cells) || s.cells.length > limits.cells || !Array.isArray(s.merges) || s.merges.length > limits.merges) fail("Invalid table dimensions.");
    if (s.query != null) {
      const q = s.query, rec = q?.scope;
      if (!obj(q) || !idOK(q.documentId) || !savedQueryScope(rec) && (!obj(rec) || rec.languageVersion !== 1 || !short(rec.source, 16384) || Object.keys(rec).some(k => !["languageVersion", "source", "bindings"].includes(k)) || rec.bindings !== undefined && (!Array.isArray(rec.bindings) || rec.bindings.length > 1024)) ||
        !Array.isArray(q.fields) || !q.fields.length || q.fields.length > 32 || q.fields.some(f => !obj(f) || !idOK(f.columnId) || !short(f.field, 128) || !f.field) || new Set(q.fields.map(f => f.columnId)).size !== q.fields.length || q.fields.some(f => !s.columns.some(c => c?.id === f.columnId))) fail("Invalid live table query or field columns.");
    }
    const ids = new Set(), identity = (v, hc = false) => { if (!obj(v) || !hc && !idOK(v.id) || ids.has(v.id) || reservedKeys.some(k => own(v, k))) fail("Invalid or duplicate table record ID.");
      ids.add(v.id); };
    for (const r of s.rows) { identity(r);
      if (r.object !== undefined && (!obj(r.object) || !idOK(r.object.documentId) || !idOK(r.object.itemId) || !short(r.object.kind, 64)) || r.removed !== undefined && (typeof r.removed !== "boolean" || !r.object) || r.queryEmpty !== undefined && typeof r.queryEmpty !== "boolean") fail("Invalid query row identity.");
      if (r.heightNm !== undefined && !positive(r.heightNm, 1000000000)) fail("Invalid table row height."); }
    ids.clear();
    for (const c of s.columns) { identity(c);
      if (!short(c.title, 512) || c.filter !== undefined && !short(c.filter, 256) || c.sortDirection !== undefined && !["asc", "desc"].includes(c.sortDirection) || c.widthNm !== undefined && !positive(c.widthNm, 1000000000) || c.unit !== undefined && !short(c.unit, 128)) fail("Invalid table column."); }
    if (!Number.isInteger(s.headerRows) || s.headerRows < 0 || s.headerRows > s.rows.length || !Number.isInteger(s.headerColumns) || s.headerColumns < 0 || s.headerColumns > s.columns.length || typeof s.banded !== "boolean") fail("Invalid table headers.");
    ids.clear(); const ix = index(s);
    for (const c of s.cells) {
      identity(c, true); const {id, rowId, columnId} = c; if (typeof id !== "string" || !ix.rows.has(rowId) || !ix.columns.has(columnId)) fail("Invalid table cell.");
      const prior = previousCell?.(id), holder = prior?.localId === id && prior.rowId === rowId && prior.columnId === columnId ? prior : c, proof = cellIdentities.get(holder), proven = proof?.id === id && proof.rowId === rowId && proof.columnId === columnId;
      if (!proven && id !== cellId(rowId, columnId) || c.content !== undefined && !contentOK(c.content) || c.style !== undefined && !styleOK(c.style)) fail("Invalid table cell.");
      if (!proven) cellIdentities.set(holder, {id, rowId, columnId}); visitCell?.(c, prior);
    }
    ids.clear(); const covered = new Map(); let spans = 0;
    for (const m of s.merges) {
      identity(m);
      if (!Array.isArray(m.rows) || !Array.isArray(m.columns) || !m.rows.length || !m.columns.length || m.rows.length * m.columns.length < 2 || m.rows.length * m.columns.length > limits.range) fail("Invalid merged range.");
      for (const [axes, map] of [[m.rows, ix.rows], [m.columns, ix.columns]]) { const f = map.get(axes[0]);
        if (f === undefined || axes.some((k, n) => map.get(k) !== f + n)) fail("Merged cells must form one rectangle."); }
      if ((spans += m.rows.length) > limits.cells * 2) fail("This table has too many merged row intervals.");
      const first = ix.columns.get(m.columns[0]), last = ix.columns.get(m.columns.at(-1));
      for (const r of m.rows) (covered.get(r) || covered.set(r, []).get(r)).push([first, last]);
    }
    for (const row of covered.values()) { row.sort((a, b) => a[0] - b[0]); for (let i = 1; i < row.length; i++) if (row[i][0] <= row[i - 1][1]) fail("Merged ranges overlap."); }
    validatedViews.add(s); return s;
  }
  const validate = s => validateNativeCells(s), validateView = s => (validatedViews.has(s) ? s : validate(s));
  const create = (rows = 4, cols = 3, makeId = () => G.Waffle.id()) => { if (!positive(rows, limits.rows) || !positive(cols, limits.columns)) fail("Invalid table dimensions.");
    return {tableVersion: 1, rows: Array.from({length: rows}, () => ({id: makeId()})), columns: Array.from({length: cols}, (_, n) => ({id: makeId(), title: letters(n)})), cells: [], merges: [], headerRows: 0, headerColumns: 0, banded: false}; };
  function upgrade(item) {
    if (item?.widget?.type !== "table") fail("Choose a table widget."); if (isItem(item)) return item;
    const old = item.widget.state, next = {tableVersion: 1, rows: old.rows.map(r => ({id: r.id})), columns: old.columns.map(c => ({id: c.id, title: c.title})), cells: [], merges: [], headerRows: 0, headerColumns: 0, banded: false};
    if (!next.rows.length) next.rows.push({id: G.Waffle.id()}); if (!next.columns.length) next.columns.push({id: G.Waffle.id(), title: "A"});
    for (const r of old.rows) for (const c of old.columns) { const v = r["c_" + c.id.replace(/-/g, "")];
      if (v) next.cells.push({id: cellId(r.id, c.id), rowId: r.id, columnId: c.id, content: copy(v)}); }
    return {...item, widget: {...item.widget, state: validate(next), fallback: fallback(item.text)}};
  }
  const fallback = title => ({type: "text", text: (title && title !== "Table" ? title.split("\n")[0].slice(0, 512) + ": " : "") + "Open this sheet in a newer Waffle, or turn on the Tables beta preference (butter.tables), to see the table's cells."});
  const plainText = c => !c ? "" : c.kind === "literal" ? c.text : c.kind === "formula" ? c.source : c.kind === "field" ? "{" + c.expression + "}" : c.kind === "math" ? "$" + c.tex + "$" : c.kind === "link" ? c.label : c.kind === "image" ? c.alt ?? "" : c.kind === "rich" ? c.richText.blocks.map(b => b.runs.map(r => (r.type === "field" ? "{" + r.expression + "}" : r.type === "math" ? "$" + r.tex + "$" : r.text || "")).join("")).join(" ") : "";
  const preview = (s, rowLimit = 32, colLimit = 16) => { const out = [];
    for (const r of s.rows.slice(0, rowLimit)) { const cs = s.columns.slice(0, colLimit).map(c => plainText(get(s, r.id, c.id)?.content).replace(/\s+/g, " ").slice(0, 256));
      while (cs.length && !cs.at(-1)) cs.pop(); out.push(cs); } while (out.length && !out.at(-1).length) out.pop();
    return out; };
  const get = (s, r, c) => s.cells[index(s).cells.get(position(r, c))];
  function assertEditable(s, rowId, columnId, allowCovered = false) {
    const axes = index(s), row = s.rows[axes.rows.get(rowId)];
    if (!row || !axes.columns.has(columnId)) throw Object.assign(Error("The selected cell was removed."), {code: "not_found"});
    if (isQueryCell(s, row, columnId)) throw Object.assign(Error("This cell comes from the live query."), {code: "read_only"});
    const m = merged(s, rowId, columnId);
    if (!allowCovered && m && (m.rows[0] !== rowId || m.columns[0] !== columnId)) throw Object.assign(Error("Choose the first cell of the merged range."), {code: "invalid_arguments"});
  }
  function applyPatch(next, hasC, content, hasS, style, cErr, sErr) {
    if (hasC) {
      if (content == null) delete next.content;
      else if (!contentOK(content)) fail(cErr);
      else if (content.kind === "literal" && content.text === "") delete next.content;
      else next.content = content;
    }
    if (hasS) {
      if (style == null) delete next.style;
      else if (!styleOK(style)) fail(sErr);
      else if (!Object.keys(style).length) delete next.style;
      else next.style = style;
    }
  }
  function change(s, rowId, columnId, patch) {
    const ix = index(s); if (!ix.rows.has(rowId) || !ix.columns.has(columnId)) fail("This cell no longer exists.");
    const at = ix.cells.get(position(rowId, columnId)), prev = s.cells[at], next = {...prev, id: prev?.id || cellId(rowId, columnId), rowId, columnId};
    applyPatch(next, own(patch, "content"), patch.content, own(patch, "style"), patch.style, "Invalid cell content.", "Invalid cell formatting.");
    if (prev && equal(next, prev) || !prev && !next.content && !next.style) return s;
    const cells = s.cells.slice();
    if (!next.content && !next.style) cells.splice(at, 1); else if (prev) { cells[at] = next;
      cellIndexes.set(cells, cellIndex(s.cells)); } else { if (cells.length >= limits.cells) fail("The table has reached its stored cell limit.");
      cells.push(next); }
    recordCells(s.cells, cells, [{before: prev, after: next.content || next.style ? next : undefined}], at ?? s.cells.length); return keepValid(s, {...s, cells});
  }
  function batch(s, changes) {
    if (!changes.length) return s;
    if (changes.length === 1) { const {rowId, columnId, content, style} = changes[0];
      return change(s, rowId, columnId, {...(content !== undefined ? {content} : {}), ...(style !== undefined ? {style} : {})}); }
    const ix = index(s), cells = new Map(s.cells.map(c => [position(c.rowId, c.columnId), c])), originals = new Map();
    for (const {rowId, columnId, content, style} of changes) {
      if (!ix.rows.has(rowId) || !ix.columns.has(columnId)) fail("The selected cell was removed.");
      const k = position(rowId, columnId), prev = cells.get(k), next = {...prev, id: prev?.id || cellId(rowId, columnId), rowId, columnId};
      if (!originals.has(k)) originals.set(k, prev);
      applyPatch(next, content !== undefined, content, style !== undefined, style, "Invalid cell contents or formatting.", "Invalid cell contents or formatting.");
      if (!equal(prev, next)) { if (next.content || next.style) cells.set(k, next); else cells.delete(k); }
    }
    if (cells.size > limits.cells) fail("The table has reached its stored cell limit.");
    const edits = []; for (const [k, before] of originals) { const after = cells.get(k); if (!equal(before, after)) edits.push({before, after}); }
    if (!edits.length) return s; const next = [...cells.values()]; recordCells(s.cells, next, edits); return keepValid(s, {...s, cells: next});
  }
  function axis(s, kind, at, count, insert, makeId = () => G.Waffle.id()) {
    if (!["rows", "columns"].includes(kind) || !Number.isInteger(at) || at < 0 || at > s[kind].length || !positive(count, limits[kind])) fail("Invalid table axis.");
    const items = s[kind].slice(), key = kind === "rows" ? "rowId" : "columnId", other = kind === "rows" ? "columns" : "rows";
    if (insert && items.length + count > limits[kind] || !insert && (at + count > items.length || count === items.length)) fail("The table needs at least one axis within its size limit.");
    const added = insert ? Array.from({length: count}, (_, n) => (kind === "rows" ? {id: makeId()} : {id: makeId(), title: letters(at + n)})) : [], deleted = new Set(items.splice(at, insert ? 0 : count, ...added).map(x => x.id));
    const axIx = axisIndex(s[kind]);
    const merges = s.merges.map(m => { const old = m[kind], first = axIx.get(old[0]) ?? -1, axes = old.filter(id => !deleted.has(id)); if (insert && at > first && at < first + old.length) axes.splice(at - first, 0, ...added.map(x => x.id)); return {...m, [kind]: axes}; }).filter(m => m[kind].length * m[other].length > 1);
    const hdr = kind === "rows" ? "headerRows" : "headerColumns", next = {...s, [kind]: items, [hdr]: Math.min(s[hdr], items.length), cells: s.cells.filter(c => !deleted.has(c[key])), merges};
    if (kind === "columns" && s.query) { const fields = s.query.fields.filter(f => !deleted.has(f.columnId)); if (fields.length) next.query = {...s.query, fields}; else delete next.query; }
    return validate(next);
  }
  const equal = (a, b) => a === b || !!a && !!b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => own(b, k) && equal(a[k], b[k]));
  function compareTables(a, b) {
    const before = a.widget.state, after = b.widget.state, out = [], L = new Map(before.cells.map(c => [c.id, c])), R = new Map(after.cells.map(c => [c.id, c]));
    for (const id of new Set([...L.keys(), ...R.keys()])) { const old = L.get(id), next = R.get(id);
      if (equal(old, next)) continue; const cell = next || old;
      out.push({id: cell.id, kind: "content", before: old ?? null, after: next ?? null, text: "Table cell " + label(next ? after : before, cell.rowId, cell.columnId) + " changed", fields: ["cells", cell.rowId, cell.columnId]}); }
    for (const n of ["rows", "columns", "merges", "headerRows", "headerColumns", "banded", "query"]) if (!equal(before[n], after[n])) out.push({kind: "content", before: before[n] ?? null, after: after[n] ?? null, text: "Table " + n + " changed", fields: [n]});
    return out;
  }
  const letters = n => { let out = ""; for (n++; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + (n - 1) % 26) + out; return out; };
  const label = (s, r, c) => { const ix = index(s), ri = ix.rows.get(r), ci = ix.columns.get(c); return ri === undefined || ci === undefined ? "#REF!" : letters(ci) + (ri + 1); };
  const range = (s, start, end = start) => { const ix = index(s), r1 = ix.rows.get(start.rowId), r2 = ix.rows.get(end.rowId), c1 = ix.columns.get(start.columnId), c2 = ix.columns.get(end.columnId);
    if ([r1, r2, c1, c2].includes(undefined)) fail("The selected cell was removed.");
    return {rows: s.rows.slice(Math.min(r1, r2), Math.max(r1, r2) + 1).map(r => r.id), columns: s.columns.slice(Math.min(c1, c2), Math.max(c1, c2) + 1).map(c => c.id)}; };
  function merged(s, rowId, columnId) {
    if (!s.merges.length) return undefined; let map = mergeIndexes.get(s);
    if (!map) { map = new Map(); const ix = index(s);
      for (const m of s.merges) for (const rid of m.rows) (map.get(rid) || map.set(rid, []).get(rid)).push({first: ix.columns.get(m.columns[0]), last: ix.columns.get(m.columns.at(-1)), merge: m});
      for (const rs of map.values()) rs.sort((a, b) => a.first - b.first); mergeIndexes.set(s, map); }
    const rs = map.get(rowId) || [], c = index(s).columns.get(columnId); let lo = 0, hi = rs.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (rs[mid].last < c) lo = mid + 1; else hi = mid; }
    return rs[lo]?.first <= c ? rs[lo].merge : undefined;
  }
  function presentationRows(s, value) {
    const sorts = s.columns.filter(c => c.sortDirection), filters = s.columns.filter(c => c.filter); if (!sorts.length && !filters.length) return s.rows;
    const to = new Map(), ix = index(s).rows, front = [], body = [], collator = new Intl.Collator(undefined, {numeric: true, sensitivity: "base"});
    for (const m of s.merges) if (m.rows.length > 1) { const f = ix.get(m.rows[0]); to.set(f, Math.max(to.get(f) ?? f, ix.get(m.rows.at(-1)))); }
    for (let r = 0; r < s.rows.length;) {
      const start = r; let end = to.get(start) ?? start; for (; r <= end; r++) end = Math.max(end, to.get(r) ?? r); const group = s.rows.slice(start, end + 1);
      if (start < s.headerRows) front.push(...group);
      else if (filters.every(c => group.some(row => String(value(row.id, c.id)).toLocaleLowerCase().includes(c.filter.toLocaleLowerCase())))) body.push(group);
    }
    if (sorts.length) body.sort((a, b) => { for (const c of sorts) { const o = collator.compare(String(value(a[0].id, c.id)), String(value(b[0].id, c.id))); if (o) return c.sortDirection === "desc" ? -o : o; } return 0; });
    return [...front, ...body.flat()];
  }
  const join = (s, start, end, makeId = () => G.Waffle.id()) => validate({...s, merges: [...s.merges, {id: makeId(), ...range(s, start, end)}]});
  const split = (s, r, c) => { const h = merged(s, r, c); return h ? {...s, merges: s.merges.filter(m => m !== h)} : s; };
  const target = (documentId, itemId, rowId, columnId) => ({scope: "item", documentId, itemId, path: ["cells", rowId, columnId, "value"]});
  const matchesNumeric = t => t?.scope === "item" && Array.isArray(t.path) && t.path.length === 4 && t.path[0] === "cells" && t.path[3] === "value" && idOK(t.documentId) && idOK(t.itemId) && idOK(t.path[1]) && idOK(t.path[2]);
  function resolveTarget(project, t) {
    if (!Array.isArray(t?.path) || t.path.length !== 4 || t.path[0] !== "cells" || t.path[3] !== "value") return null;
    const doc = project.documents.find(d => d.id === t.documentId), item = doc?.items.find(i => i.id === t.itemId); if (!isItem(item)) return null;
    const s = item.widget.state, [, rowId, columnId] = t.path, ix = index(s);
    return ix.rows.has(rowId) && ix.columns.has(columnId) ? {doc, item, rowId, columnId, cell: get(s, rowId, columnId) ?? null, label: label(s, rowId, columnId)} : null;
  }
  const readTarget = (p, t, rf) => { const r = resolveTarget(p, t); if (!r) return null; const c = r.cell?.content;
    return {...r, content: c ?? null, value: c?.kind === "formula" ? rf?.(r) ?? null : c?.kind === "literal" ? c.text : null}; };
  const writeTarget = (p, t, content) => { const r = resolveTarget(p, t); if (!r) fail("The addressed table cell was removed.");
    return change(r.item.widget.state, r.rowId, r.columnId, {content}); };
  function numericCell(project, t) {
    if (!matchesNumeric(t)) return null; const r = readTarget(project, t); if (!r) return null;
    const {item, rowId, columnId, content} = r, s = item.widget.state, axes = index(s), row = s.rows[axes.rows.get(rowId)];
    if (isQueryCell(s, row, columnId) || content && content.kind !== "literal") return null;
    if (content) { const raw = content.text.trim(); if (raw && !(Host.get("quantityParser")?.parseBoundValue(raw)?.ok ?? Number.isFinite(Number(raw)))) return null; }
    return {...r, unit: s.columns[axes.columns.get(columnId)].unit || ""};
  }
  function registerNumericFields(api) {
    if (!api?.registerTargetResolver) return null; if (numericRegistrations.has(api)) return numericRegistrations.get(api);
    const release = api.registerTargetResolver("table-cell", {matches: matchesNumeric, resolve(project, t) {
      const init = numericCell(project, t); if (!init) return null;
      const {doc, item: owner, unit} = init, cur = () => { const c = numericCell(project, t); return c?.item === owner && c.unit === unit ? c : null; };
      const nextState = val => (cur() && (val === null || Number.isFinite(val)) ? writeTarget(project, t, val === null ? null : {kind: "literal", text: String(val)}) : null);
      return {doc, owner, unit, read: () => cur()?.value ?? null, write(val) { const st = nextState(val);
          if (!st) return false; if (st !== owner.widget.state) owner.widget = {...owner.widget, state: st};
          return true; },
        plan(val) { const next = nextState(val), prior = owner.widget.state; if (!next) fail("The addressed table cell changed or is unavailable.");
          return next === prior ? [] : [{op: "set", target: "item", document: doc.id, id: owner.id, path: ["widget", "state", "cells"], before: prior.cells, after: next.cells}]; }};
    }});
    const unregister = () => { release?.(); numericRegistrations.delete(api); }; numericRegistrations.set(api, unregister); return unregister;
  }
  function clearReplacedNumericTargets(project, documentId, item, prior, next) {
    const saved = project.numericExpressions; if (!Array.isArray(saved) || !saved.length) return;
    const before = index(prior), after = index(next);
    const retained = saved.filter(e => { const t = e?.target; if (!matchesNumeric(t) || t.documentId !== documentId || t.itemId !== item.id) return true; const [, rId, cId] = t.path, row = next.rows[after.rows.get(rId)], col = next.columns[after.columns.get(cId)], oldCol = prior.columns[before.columns.get(cId)]; return before.rows.has(rId) && !!row && !!oldCol && !!col && !isQueryCell(next, row, cId) && (oldCol.unit || "") === (col.unit || "") && equal(get(prior, rId, cId)?.content, get(next, rId, cId)?.content); });
    if (retained.length !== saved.length) { if (retained.length) project.numericExpressions = retained; else delete project.numericExpressions; }
  }
  const exported = Object.freeze({feature, version, limits, is, isItem, create, upgrade, fallback, preview, validate, validateNativeCells, index, axisIndex, get, change, cellId, savedQueryScope, letters, label, range, merged, join, split, target, resolveTarget, readTarget, writeTarget, contentOK, styleOK, refOK, batch, axis, compareTables, presentationRows, equal, changedFrom, changedCells, recentCellEdit, cellTransition, cellUndoScope, replayCell, contentKinds, assertEditable, validateView, registerNumericFields, clearReplacedNumericTargets});
  Host.provide("tableData", exported); return exported;
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleTableData;
