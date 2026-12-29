"use strict";
// Resolve the project at each position for one read. A parent supplies only
// its direct placements, using already opened sources. Paths contain local
// placement IDs, never project names, board IDs or array positions. Working
// designs are borrowed for this read. Use snapshots to compare across edits.
// A placement may name the one board of its project it installs, by document ID.
// designs: a WeakMap (or Map) the caller keeps to decode each frozen revision once across several reads of the same projects.
if (!globalThis.WaffleRevisionStore && typeof require === "function") require("./revision-store.js");
globalThis.WaffleProjectSelection = (() => {
  const R = globalThis.WaffleRevisionStore;

  function resolve(root, {children, release = false, designs = new WeakMap()} = {}) {
    const sources = new Map(), ancestors = new Set(), result = [];
    const pending = [{link: root, path: []}];
    // A frozen design is decoded once even when several placements use it
    // with different variants. Views share the design and its documents.
    function select({project: owner, revision, variant, board}, path) {
      if (!Array.isArray(owner?.documents)) throw Error("Missing project at " + path.join("/") + ".");
      if (ancestors.has(owner.id || owner)) throw Error("Project cycle at " + path.join("/") + ".");
      if (owner.variantApplied !== undefined) throw Error("Select a variant from the original project.");
      let entry = null;
      if (!R.isWorkingRef(owner, revision)) {
        entry = R.find(owner, revision);
        if (!entry) throw Error("There is no revision " + (revision.id ?? revision) + " in " + owner.name + ".");
      }
      const pinned = release && path.length > 0;
      // An obsolete revision is frozen as well. Whether it may still be built is for the caller to ask.
      if (pinned && (!["released", "obsolete"].includes(entry?.status) || entry.id !== (revision?.id ?? revision)))
        throw Error("Release requires a released revision ID at " + path.join("/") + ".");
      let versions = sources.get(owner);
      if (!versions) sources.set(owner, versions = new Map());
      let state = versions.get(entry);
      if (!state) {
        if (entry && !designs.has(entry)) designs.set(entry, R.designOf(owner, entry));
        const source = entry ? designs.get(entry) : owner;
        versions.set(entry, state = {source, views: new Map()});
      }
      const {source, views} = state;
      const chosen = globalThis.Waffle.variants.current(source, variant);
      const id = chosen?.id ?? null;
      if (pinned && variant !== id) throw Error("Release requires a variant ID or explicit base at " + path.join("/") + ".");
      let project = views.get(id);
      if (!project) {
        project = source;
        if (id !== (source.activeVariant ?? null)) {
          project = {...source};
          if (id === null) delete project.activeVariant;
          else project.activeVariant = id;
        }
        views.set(id, project);
      }
      if (board != null && !source.documents.some(d => d.kind === "pcb" && d.id === board))
        throw Error("There is no board " + board + " in " + owner.name + " at " + path.join("/") + ".");
      return {path, owner, source, project, revision: entry, variant: chosen, board: board ?? null};
    }

    while (pending.length) {
      const {link, path, leave} = pending.pop();
      if (leave) { ancestors.delete(leave); continue; }
      const selection = select(link, path);
      result.push(selection);
      if (!children) continue;
      const links = children(selection), ids = new Set();
      if (!Array.isArray(links)) throw Error("The project's placements are unavailable.");
      if (!links.length) continue;
      const identity = selection.owner.id || selection.owner;
      ancestors.add(identity);
      pending.push({leave: identity});
      for (let i = links.length - 1; i >= 0; i--) {
        const child = links[i], id = child?.id;
        if (typeof id !== "string" || !id || ids.has(id)) throw Error("Each placement needs a unique ID within its parent.");
        ids.add(id);
        pending.push({link: child, path: [...path, id]});
      }
    }
    return result;
  }

  // History compares a source change once across all variants. A change to
  // just one position's chosen variant is still visible at that position.
  function pairs(before, after) {
    const groups = [], seen = new Map(), remaining = new Map(after.map(s => [JSON.stringify(s.path), s]));
    function add(a, b) {
      let right = seen.get(a?.source);
      if (!right) seen.set(a?.source, right = new Map());
      let group = right.get(b?.source);
      if (!group) {
        group = {before: a?.source, after: b?.source, positions: []};
        right.set(b?.source, group);
        groups.push(group);
      }
      group.positions.push({path: (a || b).path, beforeVariant: a?.variant?.id ?? null, afterVariant: b?.variant?.id ?? null});
    }
    for (const a of before) {
      const key = JSON.stringify(a.path);
      add(a, remaining.get(key));
      remaining.delete(key);
    }
    for (const b of remaining.values()) add(null, b);
    return groups;
  }
  return Object.freeze({resolve, pairs});
})();
