"use strict";
// Project the same Update PCB changes into Problems for the editor and Check Design.
globalThis.WaffleECOFindings = (() => {
  const NAMES = 8, list = a => a.slice(0, NAMES).join(", ") + (a.length > NAMES ? " and " + (a.length - NAMES) + " more" : "");
  const boards = p => p.documents.some(d => d.kind === "schematic" && d.items.some(i => i.kind === "part")) ?
    p.documents.filter(d => d.kind === "pcb") : [];
  function forBoard(p, b, plan, positions) {
    const out = [];
    if (!plan.changes.length) return out;
    const sheets = p.documents.filter(d => d.kind === "schematic"), bySheet = new Map(sheets.map(s => [s.id, s]));
    // Item by id: the caller's position index, else one built per document for this call.
    const indexes = new Map(), item = (doc, id) => {
      if (!doc) return;
      let index = indexes.get(doc);
      if (!index) indexes.set(doc, index = positions?.(doc) || new Map(doc.items.map((row, k) => [row.id, k])));
      return doc.items[index.get(id)];
    };
    // Components not on the board yet: one finding per sheet (their pads and nets come with them), not
    // one per component, pad and net. Nets the board lacks: one finding per board.
    const adding = new Map(), added = new Set(), nets = [];
    for (const c of plan.changes) {
      if (!c.selected || c.ignored || c.conflict) continue;
      if (c.action === "addComponent") {
        added.add(c.partId);
        let g = adding.get(c.sheet);
        if (!g) adding.set(c.sheet, g = {refs: [], ids: [], name: c.sheetName});
        g.refs.push(c.component || c.object); for (const id of c.sourceIds || []) g.ids.push(id);
      } else if (c.action === "addNet") nets.push(c.object);
    }
    for (const [sheet, g] of adding) {
      const s = bySheet.get(sheet), first = g.ids.length ? item(s, g.ids[0]) : null;
      out.push({check: "cross.sync", severity: "warning", doc: sheet, domain: "schematic", objects: g.ids.map(id => ({doc: sheet, id})), keyObjects: [],
        at: first ? [{doc: sheet, point: [first.x, first.y]}] : [], sig: "addComponent|" + sheet + "|" + b.id,
        text: b.name + " out of sync: " + g.refs.length + " component" + (g.refs.length === 1 ? "" : "s") + " on " + (g.name || s?.name || "a sheet") + " not on the board (" + list(g.refs) + ")",
        subject: {board: b.id, sheet}, fix: {eco: b.id}});
    }
    if (nets.length) out.push({check: "cross.sync", severity: "warning", doc: b.id, domain: "layout", objects: [], at: [], sig: "addNet|" + b.id,
      text: b.name + " out of sync: " + nets.length + " net" + (nets.length === 1 ? "" : "s") + " not on the board (" + list(nets) + ")", subject: {board: b.id}, fix: {eco: b.id}});
    // A net that the board calls by another name than the sheets is one cause, whatever pads and rename it is told by. Each keeps its finding, which
    // waivers are of. same: that cause, for a comparison of two designs (mcp/agent-draft-tools.js): a pad that joins such a net brings no new problem.
    const named = new Set(plan.changes.filter(c => c.action === "addNet" || c.action === "renameNet").map(c => c.after));
    const same = c => (c.action === "padNet" || c.action === "renameNet") && !c.conflict && c.before && named.has(c.after) ? ["net", b.id, c.before, c.after].join("|") : undefined;
    for (const c of plan.changes) {
      if (!(c.selected || c.conflict) || c.ignored) continue;
      if (!c.conflict && (c.action === "addComponent" || c.action === "addNet" || added.has(c.targetId))) continue;
      const objects = [], at = [];
      for (const id of c.sourceIds || []) {
        const s = bySheet.get(c.sheet) || sheets.find(d => item(d, id)), it = item(s, id);
        if (it) { objects.push({doc: s.id, id}); at.push({doc: s.id, point: [it.x, it.y]}); }
      }
      // The board parts the row changes, by id as the ECO applies it (a designator may have moved to another part).
      const onBoard = [c.targetId, ...(c.members || [])].map(id => id && item(b, id)).filter(Boolean);
      for (const bp of onBoard) { objects.push({doc: b.id, id: bp.id}); at.push({doc: b.id, point: [bp.x, bp.y]}); }
      const what = String(c.action || "change").replace(/([A-Z])/g, " $1").toLowerCase();
      out.push({check: "cross.sync", severity: "warning", doc: onBoard.length ? b.id : objects[0]?.doc, domain: onBoard.length ? "layout" : "schematic", objects, at, sig: c.action + "|" + c.object + "|" + (c.after ?? ""),
        text: (c.conflict ? "Conflict: " : "") + b.name + " out of sync: " + (c.object || "") + " " + what + (c.before || c.after ? " (" + (c.before || "none") + " → " + (c.after || "none") + ")" : ""),
        subject: {component: c.component || null, board: b.id}, same: same(c), fix: {eco: b.id}});
    }
    return out;
  }
  return {boards, forBoard};
})();
