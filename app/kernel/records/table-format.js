"use strict";
// Physical Format-2 table records owned by a notebookTable item.
globalThis.WaffleTableFormat = (() => {
  const F = globalThis.WaffleFormat2, T = globalThis.WaffleTableData, lists = Object.freeze({tableRow: "rows", tableColumn: "columns", tableCell: "cells", tableMerge: "merges"});
  const cache = new WeakMap(), verified = new WeakMap(), has = item => item?.widget?.type === "table" && item.widget.state?.tableVersion === 1;
  const physicalId = (tableId, kind, id) => tableId + "/table/" + kind.slice(5).toLowerCase() + "/" + encodeURIComponent(id);
  const badOwner = () => { throw new F.FormatError("invalid-model", "A table record has an invalid owner or stable ID."); };
  const sameUnordered = (val, rec) => { if (!rec) return false; const ks = Object.keys(val); return (verified.get(rec) ?? Object.keys(rec).length) === ks.length + 3 && ks.every(k => k === "id" || T.equal(val[k], rec[k])); };
  function children(file) {
    let tables = cache.get(file); if (tables) return tables; tables = new Map();
    for (const r of file.records()) {
      if (!Object.hasOwn(lists, r.kind)) continue;
      if (!verified.has(r)) { if (typeof r.tableId !== "string" || typeof r.localId !== "string" || r.id !== physicalId(r.tableId, r.kind, r.localId)) badOwner(); verified.set(r, Object.keys(r).length); }
      let kids = tables.get(r.tableId); if (!kids) { if (file.get(r.tableId)?.kind !== "notebookTable") badOwner(); tables.set(r.tableId, kids = new Map()); }
      kids.set(r.id, r);
    }
    return cache.set(file, tables).get(file);
  }
  function pack(item, previous, rank, delta = false) {
    const parts = [], changedCells = [], state = item.widget.state, diffCells = delta && previous; let surviving = 0;
    if (diffCells) {
      const prefix = item.id + "/table/cell/";
      T.validateNativeCells(state, id => previous.get(prefix + id), (cell, prior) => {
        if (prior) surviving++;
        if (!sameUnordered(cell, prior)) { const {id: localId, ...body} = cell, row = {kind: "tableCell", id: prior?.id ?? prefix + localId, localId, tableId: item.id, ...body}; if (!T.equal(row, prior)) changedCells.push(row); }
      });
    } else T.validate(state);
    const {rows, columns, cells, merges, ...settings} = state;
    for (const [kind, list] of Object.entries(lists)) {
      if (kind === "tableCell" && diffCells) { for (const cell of changedCells) parts.push(cell); continue; }
      const ordered = kind === "tableRow" || kind === "tableColumn", prefix = item.id + "/table/" + kind.slice(5).toLowerCase() + "/", group = [];
      for (const val of state[list]) {
        const id = prefix + (kind === "tableCell" ? val.id : encodeURIComponent(val.id)), prior = delta && previous?.get(id);
        if (prior) surviving++; if (!ordered && sameUnordered(val, prior)) continue;
        const {id: localId, ...body} = val; group.push({kind, id, localId, tableId: item.id, ...body});
      }
      if (ordered) rank(group, previous ?? new Map());
      for (const row of group) if (!delta || !T.equal(row, previous?.get(row.id))) parts.push(row);
    }
    const remove = [];
    if (delta && previous && surviving !== previous.size) {
      const retained = new Set(); for (const [kind, list] of Object.entries(lists)) for (const val of state[list]) retained.add(physicalId(item.id, kind, val.id));
      for (const id of previous.keys()) if (!retained.has(id)) remove.push(id);
    }
    return {item: {...item, widget: {...item.widget, state: settings}}, parts, remove};
  }
  function project(item, entries, compare) {
    const state = {...item.widget.state, rows: [], columns: [], cells: [], merges: []};
    for (const r of entries?.values() ?? []) state[lists[r.kind]].push(r);
    const origCells = state.cells;
    for (const list of Object.values(lists)) { if (list === "rows" || list === "columns") state[list].sort(compare); state[list] = state[list].map(({kind, id, tableId, order, localId, ...val}) => ({id: localId, ...val})); }
    let cursor = 0; T.validateNativeCells(state, () => origCells[cursor++]);
    return {...item, widget: {...item.widget, state}};
  }
  function editCell(file, {id: tableId, before, after}) {
    const cell = after || before;
    if (!cell || typeof tableId !== "string" || file.get(tableId)?.kind !== "notebookTable" || before && after && (before.id !== after.id || before.rowId !== after.rowId || before.columnId !== after.columnId)) return null;
    const {id: localId, rowId, columnId, ...body} = cell, kind = "tableCell";
    if (typeof rowId !== "string" || typeof columnId !== "string" || localId !== T.cellId(rowId, columnId) || file.get(physicalId(tableId, "tableRow", rowId))?.kind !== "tableRow" || file.get(physicalId(tableId, "tableColumn", columnId))?.kind !== "tableColumn") return null;
    const id = physicalId(tableId, kind, localId), old = file.get(id);
    if (before ? (!old || old.kind !== kind || old.localId !== localId || old.tableId !== tableId || !sameUnordered(before, old)) : old) return null;
    if (!after) return {remove: id};
    if (!before) { const p = physicalId(tableId, kind, ""); if (file.countRange(p, p.slice(0, -1) + "0") >= T.limits.cells) return null; }
    if (["kind", "tableId", "localId", "order", "__proto__", "constructor", "prototype"].some(k => Object.hasOwn(body, k)) || body.content === undefined && body.style === undefined || body.content !== undefined && !T.contentOK(body.content) || body.style !== undefined && !T.styleOK(body.style)) return null;
    return {put: {kind, id, localId, tableId, rowId, columnId, ...body}};
  }
  return Object.freeze({has, lists, physicalId, children, pack, project, editCell});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleTableFormat;
