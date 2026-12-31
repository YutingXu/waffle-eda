"use strict";
// An update of the board for a few parts (WaffleECOParts), made of the plan of the whole one (WaffleECO.plan). A board that
// came from another program can name its nets apart from the sheets. The whole update renames them; one of a few parts joins
// each of their pads to the net by the name it has on the board, which the pads of the other parts tell. Headless.
globalThis.WaffleECOParts = (() => {
  const up = s => String(s ?? "").trim().toUpperCase(), OF_PART = new Set(["addComponent", "removeComponent", "ref"]);
  const refsOf = (project, board) => new Set(project.documents.filter(d => d.id === board || d.kind === "schematic").flatMap(d => d.items.filter(i => i.kind === "part").map(i => up(i.ref))));
  /** net of the sheets -> the names that the pads of the other parts have for it on the board. */
  function boardNames(changes, want) {
    const names = new Map();
    for (const c of changes) if (c.action === "padNet" && c.before && c.after && !want.has(up(c.component))) (names.get(c.after) ?? names.set(c.after, new Set()).get(c.after)).add(c.before);
    return names;
  }
  /** The plan with the changes of these parts alone. refs: their designators, on a sheet or on the board. */
  function of(plan, refs, project) {
    const want = new Set(refs.map(up)), known = refsOf(project, plan.board), none = refs.filter(ref => !known.has(up(ref)));
    if (none.length) throw Error("No part " + none.join(", ") + " is on the sheets or the board.");
    const mine = c => want.has(up(c.component)) || OF_PART.has(c.action) && (want.has(up(c.object)) || want.has(up(c.after)));
    const names = plan.direction === "pcb" ? boardNames(plan.changes, want) : new Map(), made = new Map(plan.changes.filter(c => c.action === "addNet" || c.action === "renameNet").map(c => [c.after, c])), said = [];
    const changes = plan.changes.filter(mine).flatMap(c => {
      const net = c.action === "padNet" && made.get(c.after), there = net ? [...names.get(c.after) || []] : [];
      if (there.length > 1) { said.push(c.object + " stays on " + (c.before || "no net") + ": " + c.after + " of the sheet is " + there.join(" and ") + " on the board."); return []; }
      return !there.length ? [c] : there[0] === c.before ? [] : [{...c, after: there[0], via: undefined, requires: c.requires?.filter(id => id !== net.id)}];
    });
    const ids = new Set(changes.map(c => c.id)), needed = new Set(changes.flatMap(c => [...c.requires || [], c.via]));
    const about = text => text.split(/[\s,;/]+/).some(word => want.has(up(word.replace(/[.:]$/, ""))));
    return {...plan, changes: [...plan.changes.filter(c => needed.has(c.id) && !ids.has(c.id)), ...changes], issues: [...said, ...plan.issues.filter(about)],
      clusters: plan.clusters.map(c => ({...c, ids: c.ids.filter(id => ids.has(id))})).filter(c => c.ids.length)};
  }
  return Object.freeze({of});
})();
