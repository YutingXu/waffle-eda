"use strict";
// WaffleMerge3: the semantic three-way merge of projected Waffle designs for the visual merge view.
// Native Git review also supplies the atomic conflicts detected by format-2-git.js.
//
//   WaffleMerge3.merge(base, ours, theirs, opts) -> {project, conflicts[], changes[], renames, stats}
//   WaffleMerge3.resolve(result, choices)        -> project with each conflict resolved ("ours" | "theirs" | "both")
//   WaffleMerge3.serialize(project)              -> the project file text (keys sorted, one object per line)
//   WaffleMergeDriver(header, "base\x1eours\x1etheirs") -> JSON {text, conflicts[{id,label}], changes}
//
// Objects are matched by id: documents, the items on each document, library entries, review threads
// and any other array whose entries all carry a string id. For each object:
//   changed on one side only            -> that side's version (added, edited or deleted)
//   changed the same way on both sides  -> that version
//   changed differently on both sides   -> merged field by field; a field changed differently on both
//                                          sides (or an edit against a delete) is a conflict
// Other values (names, grids, rules, arrays without ids) merge as whole values, and so do a row of a product, apart from
// its name, and what one variant chose for it. Import bookkeeping
// (where an object sits in its source file, the file's hash) never conflicts: both sides re-importing
// one Altium design move record indexes, so a field both changed keeps ours. So does a pour's copperBasis, always whole:
// it says which copper was made from which inputs, and one side's inputs with the other's copper would vouch for a stale fill.
// A conflict keeps our side in `project` until resolve() applies a choice.
//
// Documents: an item's id is unique in the project, so an item a side moved to another sheet or
// board is one object, merged once with its document as one more field. Moved to different
// documents on each side, moved on one side and deleted on the other, or moved onto a document the
// other side deleted, is one conflict (fields include "document"); its `documents` {base, ours, theirs}
// says where each side put it, and `restore` holds a deleted document resolve() brings back for it.
//
// Net renames: a net renamed on one side (every object on net A moved to net B, and B is new) is
// carried into objects the other side added or edited, so a part added on a branch that still
// names the old net lands on the renamed net.
//
// Designators: both sides adding a part as R7 (different ids, so no conflict by id) would leave two
// R7s. Their part is renumbered to the next free designator of the same prefix, on every document
// it was added to (schematic and board stay in step), and listed in `renumbered` and `changes`.
// Gates of one part (U5 A and U5 B) and annotations still to do (R?) are left alone. A substack, region, bend or
// stiffener theirs added under a name ours uses takes the next free number the same way.
//
// Rigid-flex boards: a stack both sides changed merges field by field as any object does, and is then checked as a whole
// (WaffleRigidFlex.misfit, which the caller loads when flexStack() is true of a board). One that does not fit together is a
// single conflict on `stackup`, with the misfit in `reason`; each choice is a stack that fits, with as much of the other
// side's work as it can take.
globalThis.WaffleMerge3 = (() => {
  const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  function sorted(v) {
    if (Array.isArray(v)) return v.map(sorted);
    if (!isObj(v)) return v;
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = sorted(v[k]);
    return o;
  }
  const canon = v => v === undefined ? "\u0000undefined" : JSON.stringify(sorted(v));
  const same = (a, b) => a === b || canon(a) === canon(b);
  const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  const BOOKKEEPING = new Set(["sourceRecord", "schSource", "sourceSha256", "sourcePourSignature", "layerSpellings", "copperBasis"]);
  const bookkeeping = path => BOOKKEEPING.has(path[path.length - 1]);
  const productRow = path => /^assembly\./.test(path[0]);
  // Arrays whose entries are all objects with distinct string ids merge per entry.
  function keyed(arr) {
    if (arr === undefined) return true;
    if (!Array.isArray(arr)) return false;
    const seen = new Set();
    for (const x of arr) {
      if (!isObj(x) || typeof x.id !== "string" || !x.id || seen.has(x.id)) return false;
      seen.add(x.id);
    }
    return true;
  }
  // The boards a rule leaves out or is for (project-rules.js) are a set: what each side took out or put in counts.
  // Undefined when the value is no such set, or when nothing would be left of it.
  function boardSet(key, b, o, t) {
    if (key !== "exceptBoards" && key !== "boards" || ![b, o, t].every(v => Array.isArray(v) ? v.every(id => typeof id === "string") : v === undefined && key === "exceptBoards")) return undefined;
    const has = (v, id) => !!v?.includes(id), all = [...new Set([...o || [], ...t || []])];
    const out = all.filter(id => has(b, id) ? has(o, id) && has(t, id) : true);
    return out.length ? out : undefined;
  }
  // Documents and other objects that hold id-keyed lists merge entry by entry, never as one object.
  const container = o => Object.values(o).some(v => Array.isArray(v) && v.length && keyed(v));
  const called = obj => String(obj.ref || obj.name || obj.text || obj.net || obj.id).slice(0, 80);
  // An item's document while it merges as one object (never a real field name: JSON keys from files are not NUL).
  const DOC = "\u0000document";
  // id -> {doc, item, index} for every document item of one side.
  function locations(P) {
    const m = new Map();
    for (const d of Array.isArray(P.documents) ? P.documents : []) if (isObj(d) && Array.isArray(d.items))
      d.items.forEach((item, index) => { if (isObj(item) && typeof item.id === "string" && !m.has(item.id)) m.set(item.id, {doc: d.id, item, index}); });
    return m;
  }
  // Where an entry at source[index] goes in list: after its nearest predecessor in source, else
  // before its nearest successor, else at the end.
  function slot(list, source, index) {
    const find = k => { const id = source[k]?.id; return typeof id === "string" ? list.findIndex(x => x?.id === id) : -1; };
    for (let k = index - 1; k >= 0; k--) { const i = find(k); if (i >= 0) return i + 1; }
    for (let k = index + 1; k < source.length; k++) { const i = find(k); if (i >= 0) return i; }
    return list.length;
  }
  // Items placed into one merged document ({value, source, index}: where the side that put it there
  // has it), as slot() places each, in one pass: an item may follow another placed with it.
  function insertAll(items, list) {
    const present = new Set(items.map(x => x?.id)), incoming = new Set(list.map(e => e.value.id));
    const after = new Map(), before = new Map(), end = [];
    const add = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
    const known = id => typeof id === "string" && (present.has(id) || incoming.has(id));
    for (const {value, source, index} of list) {
      let k = index - 1;
      while (k >= 0 && !(known(source[k]?.id) && source[k].id !== value.id)) k--;
      if (k >= 0) { add(after, source[k].id, value); continue; }
      k = index + 1;
      while (k < source.length && !(known(source[k]?.id) && source[k].id !== value.id)) k++;
      if (k < source.length) add(before, source[k].id, value); else end.push(value);
    }
    const out = [], done = new Set();
    // Depth-first without recursion: a long chain of placed items would overflow the stack.
    const emit = root => {
      const stack = [{x: root, phase: 0}];
      while (stack.length) {
        const f = stack[stack.length - 1], id = f.x?.id;
        if (f.phase === 0) {
          if (typeof id === "string" && incoming.has(id)) { if (done.has(id)) { stack.pop(); continue; } done.add(id); }
          f.phase = 1;
          const b = before.get(id); if (b) for (let i = b.length - 1; i >= 0; i--) stack.push({x: b[i], phase: 0});
        } else if (f.phase === 1) {
          out.push(f.x); f.phase = 2;
          const a = after.get(id); if (a) for (let i = a.length - 1; i >= 0; i--) stack.push({x: a[i], phase: 0});
        } else stack.pop();
      }
    };
    for (const x of items) emit(x);
    for (const x of end) emit(x);
    for (const {value} of list) if (!done.has(value.id)) emit(value);
    return out;
  }

  // ------------------------------------------------------------------ net renames
  function netsOf(item) {
    const out = [];
    if (!isObj(item)) return out;
    if (typeof item.net === "string" && item.net) out.push(item.net);
    if (isObj(item.pinNets)) for (const v of Object.values(item.pinNets)) if (typeof v === "string" && v) out.push(v);
    if (globalThis.Waffle.isNetTag(item) && typeof item.text === "string" && item.text) out.push(item.text);
    return out;
  }
  // {old: new} for nets every base object renamed consistently on this side, to a name the base did not use.
  function renames(base, side) {
    const out = {};
    if (!isObj(base) || !isObj(side)) return out;
    const sideDocs = new Map((side.documents || []).filter(isObj).map(d => [d.id, d]));
    const baseNets = new Set(), sideNets = new Set(), missing = new Set(), pairs = new Map();
    for (const d of base.documents || []) {
      if (!isObj(d)) continue;
      const other = sideDocs.get(d.id), byId = new Map((other?.items || []).filter(isObj).map(i => [i.id, i]));
      for (const i of d.items || []) {
        for (const n of netsOf(i)) baseNets.add(n);
        const a = fieldsOfNets(i), b = fieldsOfNets(byId.get(i?.id));
        for (const [field, from] of a) {
          const to = b.get(field);
          if (to === undefined) { missing.add(from); continue; }
          if (to === from) continue;
          if (!pairs.has(from)) pairs.set(from, new Map());
          pairs.get(from).set(to, (pairs.get(from).get(to) || 0) + 1);
        }
      }
    }
    for (const d of side.documents || []) for (const i of (isObj(d) && d.items) || []) for (const n of netsOf(i)) sideNets.add(n);
    for (const [from, targets] of pairs) {
      if (targets.size !== 1 || sideNets.has(from) || missing.has(from)) continue;
      const [to] = targets.keys();
      if (!baseNets.has(to)) out[from] = to;
    }
    return out;
  }
  function fieldsOfNets(item) {
    const m = new Map();
    if (!isObj(item)) return m;
    if (typeof item.net === "string") m.set("net", item.net);
    if (isObj(item.pinNets)) for (const [k, v] of Object.entries(item.pinNets)) if (typeof v === "string") m.set("pin:" + k, v);
    if (globalThis.Waffle.isNetTag(item) && typeof item.text === "string") m.set("text", item.text);
    return m;
  }
  function applyRenames(item, map) {
    if (!isObj(item) || !Object.keys(map).length) return item;
    let changed = false;
    const out = {...item};
    if (typeof out.net === "string" && map[out.net]) { out.net = map[out.net]; changed = true; }
    if (isObj(out.pinNets)) {
      const pins = {...out.pinNets};
      for (const [k, v] of Object.entries(pins)) if (typeof v === "string" && map[v]) { pins[k] = map[v]; changed = true; }
      out.pinNets = pins;
    }
    if (globalThis.Waffle.isNetTag(out) && typeof out.text === "string" && map[out.text]) { out.text = map[out.text]; changed = true; }
    return changed ? out : item;
  }

  // ------------------------------------------------------------------ the merge
  function visualFields(conflict) {
    const fields = [];
    for (const key of conflict?.fields || []) {
      if (key === "at") fields.push("x", "y");
      else if (conflict.kind === "frame" && key === "name" || conflict.kind === "math" && key === "tex") fields.push("text");
      else if (conflict.kind === "math" && key === "em") fields.push("size");
      else fields.push(key);
    }
    return fields;
  }

  // ------------------------------------------------------------------ a rigid-flex board's stack
  const flexStack = stack => isObj(stack) && !!(stack.regions?.length || stack.substacks?.length);
  // What regions and substacks rest on: a conflict in one of these is decided with the others.
  const STRUCTURE = ["layers", "main", "substacks", "regions"];
  const NAMED = {substacks: "substack", regions: "region", bends: "bend", stiffeners: "stiffener"};
  // Renames, in place, what theirs added under a name ours uses. Returns [{key, noun, id, from, to}].
  function distinctNames(stack, base, ours) {
    const out = [];
    for (const [key, noun] of Object.entries(NAMED)) {
      const rows = Array.isArray(stack[key]) ? stack[key].filter(isObj) : [];
      const known = new Set([base, ours].flatMap(s => Array.isArray(s?.[key]) ? s[key].map(x => x?.id) : []));
      const taken = new Set(rows.filter(x => known.has(x.id)).map(x => x.name)), used = new Set(rows.map(x => x.name));
      for (const row of rows) {
        if (known.has(row.id) || typeof row.name !== "string" || !taken.has(row.name)) continue;
        const [, stem, gap, digits] = /^(.*?)(\s*)(\d*)$/s.exec(row.name), from = row.name;
        let k = Number(digits || 1) + 1;
        while (used.has(stem + (digits ? gap : " ") + k)) k++;
        used.add(row.name = stem + (digits ? gap : " ") + k);
        out.push({key, noun, id: row.id, from, to: row.name});
      }
    }
    return out;
  }

  function merge(base, ours, theirs, opts = {}) {
    const conflicts = [], changes = [], renamed = [];
    const atomic = new Map();
    for (const entry of opts.nativeConflicts || []) {
      if (!atomic.has(entry.owner)) atomic.set(entry.owner, new Map());
      atomic.get(entry.owner).set(entry.id, entry);
    }
    const R = {ours: renames(base, ours), theirs: renames(base, theirs)};
    const B = isObj(base) ? base : {}, O = isObj(ours) ? ours : {}, T = isObj(theirs) ? theirs : {};
    // A key of a map: the designator when it is a part's link or id (a variant lists its parts so).
    let parts = null;
    function keyName(key) {
      if (!parts) {
        parts = new Map();
        for (const P of [B, T, O]) for (const d of Array.isArray(P.documents) ? P.documents : []) for (const i of Array.isArray(d?.items) ? d.items : [])
          if (i?.kind === "part" && i.ref) parts.set(i.link || i.id, i.ref);
      }
      return parts.get(key) || key;
    }
    // What an object is called: its kind (or its collection, "library") and its name.
    function naming(obj, path) {
      if (path.length === 1 && productRow(path) && isObj(obj) && obj.name) return {noun: "", name: called(obj)};
      // A field that holds an object without an id (a board's stackup) is called by its place, as other values are.
      if (!isObj(obj) || typeof path.at(-1) === "string" && !obj.id) {
        let at = [O, T, B];
        return {noun: "", name: path.map(step => {
          at = at.map(v => isObj(step) ? Array.isArray(v) ? v.find(x => x?.id === step.id) : null : v?.[step]);
          return isObj(step) ? called(at.find(isObj) || step) : keyName(step);
        }).join(" › ")};
      }
      const noun = obj.kind ? String(obj.kind) : path.length && typeof path[path.length - 2] === "string" ? String(path[path.length - 2]).replace(/s$/, "") : "object";
      return {noun, name: called(obj)};
    }
    function label(obj, path) { const {noun, name} = naming(obj, path); return noun ? noun + " " + name : name; }
    // path: keys and {id} steps from the project root. owner: the nearest id'd object (for labels).
    function value(b, o, t, path, prefer, record) {
      if (same(o, t)) return clone(o);
      if (same(b, o)) { if (record) note(path, "theirs", b, t); return clone(t); }
      if (same(b, t)) { if (record) note(path, "ours", b, o); return clone(o); }
      if (bookkeeping(path)) return clone(prefer === "theirs" ? t : o);
      // What a variant of a product chose for one row (assembly-rows.js) is one answer: half of each would be nobody's.
      const row = productRow(path), choice = row && path.length === 3 && path[1] === "choices";
      if (!choice && isObj(o) && isObj(t)) return (row && path.length === 1 ? assemblyRow : record && path.length === 3 && path[2] === "stackup" ? boardStack : object)(isObj(b) ? b : {}, o, t, path, prefer, record);
      if ((Array.isArray(o) || o === undefined) && (Array.isArray(t) || t === undefined) && keyed(b) && keyed(o) && keyed(t) && (o || t))
        return collection(b || [], o || [], t || [], path, prefer, record);
      const set = boardSet(path[path.length - 1], b, o, t);
      if (set) return set;
      if (record) conflict(path, b, o, t, null);
      return clone(prefer === "theirs" ? t : o);
    }
    function object(b, o, t, path, prefer, record) {
      const out = {};
      const keys = new Set([...Object.keys(o), ...Object.keys(t), ...Object.keys(b)]);
      for (const k of [...keys].sort()) {
        const v = value(b[k], o[k], t[k], path.concat(k), prefer, record);
        if (v !== undefined) out[k] = v;
      }
      return out;
    }
    // So is the row itself: an offset is measured from what the board stands on, a plug is turned for its cable, and pins join the
    // contacts of their two ends. Its name, its note and the variants merge apart.
    function assemblyRow(b, o, t, path, prefer, record) {
      const APART = ["name", "info", "choices"], part = (row, apart) => Object.fromEntries(Object.entries(row).filter(([k]) => APART.includes(k) === apart));
      const [was, mine, other] = [b, o, t].map(row => part(row, false));
      if (same(mine, other) || same(was, mine) || same(was, other)) return object(b, o, t, path, prefer, record);
      const keep = side => ({...object(part(b, true), part(o, true), part(t, true), path, side, false), ...clone(side === "ours" ? mine : other)});
      const left = keep("ours"), right = keep("theirs");
      if (record) conflict(path, b, o, t, Object.keys({...mine, ...other}).filter(k => !same(mine[k], other[k])), left, right);
      return prefer === "theirs" ? right : left;
    }
    function boardStack(b, o, t, path, prefer) {
      const firstConflict = conflicts.length, firstChange = changes.length, {docId, docName} = owner(path);
      const named = stack => {
        renamed.push(...distinctNames(stack, b, o).map(({key, noun, id, from, to}) =>
          ({from, to, noun, ids: [id], docs: [{id: docId, name: docName}], path: path.concat(key, {id})})));
        return stack;
      };
      const merged = object(b, o, t, path, prefer, true);
      if (![b, o, t].some(flexStack)) return named(merged);
      const RF = globalThis.WaffleRigidFlex;
      if (!RF) throw Error("Merging a rigid-flex board needs the rigid-flex module.");
      const boards = [base, ours, theirs].map(P => P?.documents?.find(d => d?.id === docId)?.outline);
      const outline = {ours: value(...boards, path, "ours", false), theirs: value(...boards, path, "theirs", false)};
      const misfit = (stack, side) => RF.misfit({outline: outline[side], stackup: stack});
      const reason = misfit(merged, prefer), split = conflicts.slice(firstConflict).some(c => STRUCTURE.includes(c.path[path.length]));
      // Nothing to choose between when neither side's own stack fits.
      if (!reason && !split || misfit(o, "ours") && misfit(t, "theirs")) return named(merged);
      conflicts.length = firstConflict; changes.length = firstChange;
      // The chosen side's stack with all of the other side's edits, else with all but its regions, else alone.
      function keep(side) {
        const own = side === "ours" ? o : t, all = object(b, o, t, path, side, false);
        return clone([all, {...all, regions: own.regions}].find(stack => !misfit(stack, side)) || own);
      }
      const left = named(keep("ours")), right = keep("theirs"), fields = fieldConflicts(b, o, t);
      distinctNames(right, b, o);
      conflict(path, b, o, t, fields.length ? fields : STRUCTURE.filter(k => !same(o[k], t[k])), left, right);
      Object.assign(conflicts[firstConflict], {label: "Layer stack", name: "Layer stack"}, reason ? {reason} : {});
      return clone(prefer === "theirs" ? right : left);
    }
    function collection(b, o, t, path, prefer, record) {
      const B = new Map(b.map(x => [x.id, x])), O = new Map(o.map(x => [x.id, x])), T = new Map(t.map(x => [x.id, x]));
      const merged = new Map();
      const isItems = path[path.length - 1] === "items";
      // A document merges field by field even when it holds no items (every one moved away, say).
      const isDocs = path.length === 1 && path[0] === "documents";
      const decisions = atomic.size && isItems ? atomic.get(owner(path).docId) : null;
      for (const id of new Set([...O.keys(), ...T.keys(), ...B.keys()])) {
        const bv = B.get(id), ov = O.get(id), tv = T.get(id), here = path.concat({id});
        let v;
        const bb = isObj(bv) ? bv : {};
        const native = decisions?.get(id);
        if (same(ov, tv)) v = clone(ov);
        else if (isObj(ov) && isObj(tv) && (native || opts.nativeConflicts && bv === undefined)) {
          const fields = visualFields(native);
          function keep(side) {
            const selected = side === "ours" ? ov : tv;
            if (!fields.length) return clone(selected);
            const updated = object(bb, ov, tv, here, side, false);
            for (const field of fields) {
              if (Object.hasOwn(selected, field)) updated[field] = clone(selected[field]);
              else delete updated[field];
            }
            return updated;
          }
          const left = keep("ours"), right = keep("theirs");
          if (record) conflict(here, bv, ov, tv, fields, left, right);
          v = prefer === "ours" ? left : right;
        } else if (isObj(ov) && isObj(tv) && (container(ov) || container(tv) || isDocs)) v = object(bb, ov, tv, here, prefer, record);
        else if (same(bv, ov)) { v = clone(tv); if (isItems && tv) v = applyRenames(v, R.ours); if (record) note(here, "theirs", bv, tv); }
        else if (same(bv, tv)) { v = clone(ov); if (isItems && ov) v = applyRenames(v, R.theirs); if (record) note(here, "ours", bv, ov); }
        else if (isObj(ov) && isObj(tv)) {
          // Both edited one object: merge its fields; any field changed differently makes it one conflict.
          const fields = fieldConflicts(bb, ov, tv);
          v = object(bb, ov, tv, here, prefer, false);
          if (fields.length) { if (record) conflict(here, bv, ov, tv, fields, object(bb, ov, tv, here, "ours", false), object(bb, ov, tv, here, "theirs", false)); }
          else if (record) note(here, "both", bv, v);
        } else {
          // Edited on one side, deleted on the other (or added differently on both).
          if (record) conflict(here, bv, ov, tv, null);
          v = clone(prefer === "theirs" ? tv : ov);
        }
        if (v !== undefined) merged.set(id, v);
      }
      // Our order; entries only theirs has go after their predecessor in theirs (or before their
      // first kept successor, else at the end), built in one linear pass via successor chains.
      const order = [];
      const placed = new Set();
      for (const x of o) if (merged.has(x.id) && !placed.has(x.id)) { order.push(x.id); placed.add(x.id); }
      const after = new Map();
      let beforeTarget = null, beforeHead = null, tailHead = null, lastPlaced = null;
      for (let n = 0; n < t.length; n++) {
        const id = t[n].id;
        if (!merged.has(id)) continue;
        if (placed.has(id)) { lastPlaced = id; continue; }
        if (lastPlaced !== null) {
          if (after.has(lastPlaced)) after.set(id, after.get(lastPlaced));
          after.set(lastPlaced, id);
        } else {
          for (let k = n + 1; k < t.length; k++) {
            if (placed.has(t[k].id)) { beforeTarget = t[k].id; break; }
          }
          if (beforeTarget !== null) beforeHead = id;
          else tailHead = id;
        }
        placed.add(id);
        lastPlaced = id;
      }
      const out = [];
      const emitChain = head => {
        for (let cur = head; cur !== undefined; cur = after.get(cur)) out.push(merged.get(cur));
      };
      for (const id of order) {
        if (id === beforeTarget) emitChain(beforeHead);
        emitChain(id);
      }
      if (tailHead !== null) emitChain(tailHead);
      for (const [id, val] of merged) if (!placed.has(id)) out.push(val);
      return out;
    }
    function fieldConflicts(b, o, t) {
      const out = [];
      for (const k of new Set([...Object.keys(o), ...Object.keys(t), ...Object.keys(b)])) {
        if (same(o[k], t[k]) || same(b[k], o[k]) || same(b[k], t[k]) || BOOKKEEPING.has(k)) continue;
        if (isObj(o[k]) && isObj(t[k])) { for (const f of fieldConflicts(isObj(b[k]) ? b[k] : {}, o[k], t[k])) out.push(keyName(k) + "." + f); continue; }
        if (Array.isArray(o[k]) && Array.isArray(t[k]) && keyed(b[k]) && keyed(o[k]) && keyed(t[k])) {
          const sub = merge3Keys(b[k] || [], o[k], t[k]);
          for (const f of sub) out.push(k + "[" + f + "]");
          continue;
        }
        if (boardSet(k, b[k], o[k], t[k])) continue;
        out.push(keyName(k));
      }
      return out;
    }
    function merge3Keys(b, o, t) {
      const B = new Map(b.map(x => [x.id, x])), O = new Map(o.map(x => [x.id, x])), T = new Map(t.map(x => [x.id, x])), out = [];
      for (const id of new Set([...O.keys(), ...T.keys()])) {
        const bv = B.get(id), ov = O.get(id), tv = T.get(id);
        if (same(ov, tv) || same(bv, ov) || same(bv, tv)) continue;
        if (isObj(ov) && isObj(tv) && !fieldConflicts(isObj(bv) ? bv : {}, ov, tv).length) continue;
        out.push(called(ov || tv));
      }
      return out;
    }
    function owner(path) {
      let docId = null, doc = null;
      for (let i = 0; i < path.length; i++) if (path[i] === "documents" && isObj(path[i + 1])) docId = path[i + 1].id;
      if (docId) doc = (ours?.documents || []).find(d => d?.id === docId) || (theirs?.documents || []).find(d => d?.id === docId) || null;
      return {docId, docName: doc?.name || null};
    }
    function note(path, side, before, after) {
      if (changes.length >= (opts.maxChanges || 20000)) return;
      const obj = isObj(after) ? after : isObj(before) ? before : null;
      changes.push({path, side, status: before === undefined ? "added" : after === undefined ? "removed" : "modified",
        label: label(obj, path), ...owner(path), objectId: isObj(path[path.length - 1]) ? path[path.length - 1].id : null});
    }
    function conflict(path, b, o, t, fields, oursValue, theirsValue) {
      const obj = isObj(o) ? o : isObj(t) ? t : isObj(b) ? b : null;
      conflicts.push({id: "c" + (conflicts.length + 1), path, fields, label: label(obj, path), ...naming(obj, path), ...owner(path),
        objectId: isObj(path[path.length - 1]) ? path[path.length - 1].id : null, kind: obj?.kind || null,
        base: clone(b), ours: clone(oursValue !== undefined ? oursValue : o), theirs: clone(theirsValue !== undefined ? theirsValue : t),
        // As each side wrote it (ours/theirs above also carry the other side's non-conflicting fields).
        sides: {ours: clone(o), theirs: clone(t)},
        status: o === undefined ? "deleted-ours" : t === undefined ? "deleted-theirs" : b === undefined ? "added-both" : "modified-both",
        both: isObj(o) && isObj(t) && isObj(path[path.length - 1])});
    }
    // Items in different documents on different sides (see the header) leave every document and
    // merge once, with their document as a field; then they go where the merge put them.
    const LB = locations(B), LO = locations(O), LT = locations(T), moved = new Map();
    for (const id of new Set([...LO.keys(), ...LT.keys(), ...LB.keys()])) {
      const at = {b: LB.get(id), o: LO.get(id), t: LT.get(id)};
      if (new Set([at.b, at.o, at.t].filter(Boolean).map(e => e.doc)).size > 1) moved.set(id, at);
    }
    const strip = P => !moved.size || !Array.isArray(P.documents) ? P : {...P, documents: P.documents.map(d =>
      isObj(d) && Array.isArray(d.items) && d.items.some(i => moved.has(i?.id)) ? {...d, items: d.items.filter(i => !moved.has(i?.id))} : d)};
    const project = object(strip(B), strip(O), strip(T), [], "ours", true);
    if (moved.size) placeMoved();
    // Moved items: merged once each, then placed. A move onto a document the other side deleted is a
    // conflict (deleted-ours/-theirs, field "document"): the deletion never silently sends the item
    // back. The project holds what each conflict keeps (ours), bringing back a deleted document with
    // only the items placed on it; `restore` carries each side's document for resolve().
    function placeMoved() {
      const docsOf = P => new Map((Array.isArray(P.documents) ? P.documents : []).filter(isObj).map(d => [d.id, d]));
      const DB = docsOf(B), DO = docsOf(O), DT = docsOf(T), merged = docsOf(project);
      // The side that deleted a document the other side still has (null: none did).
      const deletedBy = d => !DB.has(d) ? null : DO.has(d) && !DT.has(d) ? "theirs" : DT.has(d) && !DO.has(d) ? "ours" : null;
      const shell = (D, d) => D.has(d) ? clone({...D.get(d), items: []}) : undefined;
      const tag = e => e && [{...e.item, [DOC]: e.doc}];
      const placed = new Map(); // document id -> [{value, source, index}] for insertAll()
      for (const [id, at] of moved) {
        const home = (at.o || at.t || at.b).doc, firstConflict = conflicts.length, firstChange = changes.length;
        const [v] = collection(tag(at.b) || [], tag(at.o) || [], tag(at.t) || [], ["documents", {id: home}, "items"], "ours", true);
        let c = conflicts[firstConflict];
        if (!c && v && deletedBy(v[DOC])) {
          // Changed on one side only, onto a document the other side deleted.
          changes.length = firstChange;
          conflict(["documents", {id: home}, "items", {id}], tag(at.b)?.[0], at.o && tag(at.o)[0], at.t && tag(at.t)[0], [DOC],
            {...v, [DOC]: at.o?.doc}, {...v, [DOC]: at.t?.doc});
          c = conflicts[firstConflict];
          c.status = "deleted-" + deletedBy(v[DOC]);
        }
        // A conflict keeps ours; otherwise the merged value goes where its side put it.
        const keep = c ? c.ours : v, target = isObj(keep) ? keep[DOC] : null;
        if (target != null) {
          const value = c ? clone(keep) : keep, side = [[at.o, DO], [at.t, DT], [at.b, DB]].find(s => s[0]?.doc === target);
          delete value[DOC];
          if (!placed.has(target)) placed.set(target, []);
          placed.get(target).push(side ? {value, source: side[1].get(target)?.items || [], index: side[0].index} : {value, source: [], index: 0});
        }
        const path = ["documents", {id: target ?? home}, "items", {id}];
        for (const x of changes.slice(firstChange)) Object.assign(x, {path, ...owner(path)});
        if (!c) continue;
        const documents = {base: at.b?.doc, ours: c.ours?.[DOC], theirs: c.theirs?.[DOC]};
        for (const k of ["base", "ours", "theirs"]) if (isObj(c[k])) delete c[k][DOC];
        for (const k of ["ours", "theirs"]) if (isObj(c.sides[k])) delete c.sides[k][DOC];
        if (c.fields) c.fields = c.fields.map(f => f === DOC ? "document" : f);
        const restore = {};
        for (const [k, D] of [["ours", DO], ["theirs", DT]]) if (documents[k] != null && deletedBy(documents[k])) restore[k] = shell(D, documents[k]);
        Object.assign(c, {path, ...owner(path), documents}, Object.keys(restore).length ? {restore} : {});
      }
      for (const [d, list] of placed) {
        let doc = merged.get(d);
        if (!doc) {
          // A document the other side deleted, back for the items a conflict keeps on it.
          const D = DO.has(d) ? DO : DT;
          doc = shell(D, d);
          project.documents ||= [];
          const source = [...D.values()];
          project.documents.splice(slot(project.documents, source, source.indexOf(D.get(d))), 0, doc);
          merged.set(d, doc);
        }
        doc.items = insertAll(Array.isArray(doc.items) ? doc.items : [], list);
      }
    }
    const renumbered = [...opts.renumber === false ? [] : renumber(project, B, O, T), ...renamed];
    for (const r of renumbered) changes.push({path: r.path || ["documents", {id: r.docs[0]?.id}, "items", {id: r.ids[0]}], side: "theirs", status: "renumbered",
      label: (r.noun || "part") + " " + r.from + " → " + r.to, docId: r.docs[0]?.id || null, docName: r.docs[0]?.name || null, objectId: r.ids[0], from: r.from, to: r.to});
    return {project, conflicts, changes, renames: R, renumbered, stats: {conflicts: conflicts.length, changes: changes.length, renumbered: renumbered.length,
      ours: changes.filter(c => c.side === "ours").length, theirs: changes.filter(c => c.side === "theirs").length}};
  }

  // Parts both sides added under one designator (see the header). Domains: every schematic sheet
  // together (a design's designators are project-wide), each board on its own.
  function renumber(project, base, ours, theirs) {
    const parts = P => { const m = new Map(); for (const d of (isObj(P) && Array.isArray(P.documents) ? P.documents : [])) for (const i of (isObj(d) && Array.isArray(d.items) ? d.items : [])) if (isObj(i) && i.kind === "part" && typeof i.id === "string") m.set(i.id, i); return m; };
    const PB = parts(base), PO = parts(ours), PT = parts(theirs);
    const added = (id, P, Q) => P.has(id) && !PB.has(id) && !Q.has(id);
    const pending = ref => typeof ref !== "string" || !ref || /\?$/.test(ref);
    const docs = (project.documents || []).filter(isObj);
    const domain = d => d.kind === "pcb" ? "pcb:" + d.id : "schematic";
    // Every designator in the merged project (the new ones must be free everywhere).
    const used = new Set(), groups = new Map(), theirsByRef = new Map();
    for (const d of docs) for (const i of d.items || []) {
      if (!isObj(i) || i.kind !== "part") continue;
      if (typeof i.ref === "string") used.add(i.ref);
      if (pending(i.ref)) continue;
      const k = domain(d) + "\u0000" + i.ref;
      let g = groups.get(k);
      if (!g) groups.set(k, g = []);
      g.push(i);
      if (added(i.id, PT, PO)) {
        let list = theirsByRef.get(i.ref);
        if (!list) theirsByRef.set(i.ref, list = []);
        list.push({d, i});
      }
    }
    const clash = new Map();
    for (const [key, list] of groups) {
      const mine = list.filter(i => added(i.id, PO, PT)), theirsNew = list.filter(i => added(i.id, PT, PO));
      if (!mine.length || !theirsNew.length) continue;
      // Gates of one part: only a gate both sides added (or a part without gates) clashes.
      if (!theirsNew.some(t => mine.some(m => !m.gate || !t.gate || m.gate === t.gate))) continue;
      const separator = key.indexOf("\u0000"), from = key.slice(separator + 1);
      if (!clash.has(from)) clash.set(from, {domains: new Set(), links: new Set()});
      const {domains, links} = clash.get(from);
      domains.add(key.slice(0, separator));
      for (const i of theirsNew) if (typeof i.link === "string" && i.link) links.add(i.link);
    }
    const out = [], skipByStem = new Map();
    for (const from of [...clash.keys()].sort()) {
      const {domains, links} = clash.get(from);
      const stem = from.replace(/\d+$/, ""), start = +(from.match(/\d+$/)?.[0] || 0);
      let skip = skipByStem.get(stem);
      if (!skip) skipByStem.set(stem, skip = new Map());
      let k = Math.max(1, start + 1);
      const trail = [];
      while (used.has(stem + k)) {
        trail.push(k);
        k = skip.get(k) ?? (k + 1);
      }
      const next = k + 1;
      for (let t = 0; t < trail.length; t++) skip.set(trail[t], next);
      skip.set(k, next);
      const to = stem + k; used.add(to);
      const ids = [], where = [], seenDocs = new Set();
      for (const {d, i} of theirsByRef.get(from) || []) {
        if (!domains.has(domain(d)) && !links.has(i.link)) continue;
        i.ref = to;
        ids.push(i.id);
        if (!seenDocs.has(d.id)) { seenDocs.add(d.id); where.push({id: d.id, name: d.name || null}); }
      }
      if (ids.length) out.push({from, to, ids, docs: where});
    }
    return out;
  }

  // ------------------------------------------------------------------ resolving
  // Deterministic-priority treap + Set for O(log D) lowerBound over freed numeric ref suffixes.
  function createIntSet() {
    const set = new Set();
    let root = null, rng = 0x9e3779b9;
    const nextPrio = () => { rng = (rng ^ (rng << 13)) >>> 0; rng = (rng ^ (rng >>> 17)) >>> 0; rng = (rng ^ (rng << 5)) >>> 0; return rng; };
    const split = (n, x) => {
      if (!n) return [null, null];
      if (n.k < x) { const [l, r] = split(n.r, x); n.r = l; return [n, r]; }
      const [l, r] = split(n.l, x); n.l = r; return [l, n];
    };
    const join = (a, b) => {
      if (!a || !b) return a || b;
      if (a.p > b.p) { a.r = join(a.r, b); return a; }
      b.l = join(a, b.l); return b;
    };
    return {
      has: x => set.has(x),
      add(x) {
        if (set.has(x)) return;
        set.add(x);
        const [a, b] = split(root, x);
        root = join(join(a, {k: x, p: nextPrio(), l: null, r: null}), b);
      },
      delete(x) {
        if (!set.delete(x)) return;
        const [a, bc] = split(root, x);
        const [, c] = split(bc, x + 1);
        root = join(a, c);
      },
      lowerBound(lo) {
        let cur = root, best = Infinity;
        while (cur) {
          if (cur.k >= lo) { best = cur.k; cur = cur.l; }
          else cur = cur.r;
        }
        return best;
      }
    };
  }
  function parseRef(ref) {
    const i = ref.search(/\d+$/);
    if (i < 0) return null;
    const digits = ref.slice(i);
    if (digits.charCodeAt(0) === 48) return null;
    const k = Number(digits);
    return Number.isSafeInteger(k) && k >= 1 ? [ref.slice(0, i), k] : null;
  }
  // Indexed resolution state scoped to one resolve() call: avoids O(C * N) array scans, splices,
  // and designator probing when resolving many conflicts on large documents.
  function createResolveIndex() {
    const states = new WeakMap(), dirty = new Set();
    const stateOf = arr => {
      let st = states.get(arr);
      if (!st) {
        const byId = new Map();
        for (let i = 0; i < arr.length; i++) {
          const id = arr[i]?.id;
          if (id != null && !byId.has(id)) byId.set(id, i);
        }
        st = {byId, deleted: new Set(), after: new Map(), refCounts: null, skipByStem: new Map(), freedByStem: new Map()};
        states.set(arr, st);
      }
      return st;
    };
    const refsOf = arr => {
      const st = stateOf(arr);
      if (!st.refCounts) {
        const rc = new Map();
        for (let i = 0; i < arr.length; i++) {
          if (!st.deleted.has(i)) {
            const r = arr[i]?.ref;
            if (typeof r === "string") rc.set(r, (rc.get(r) || 0) + 1);
          }
          const extra = st.after.get(i);
          if (extra) for (const x of extra) if (typeof x?.ref === "string") rc.set(x.ref, (rc.get(x.ref) || 0) + 1);
        }
        st.refCounts = rc;
      }
      return st.refCounts;
    };
    // Monotonic skip table covers Ever = CurrentRefs ⊔ Freed; deletions move suffixes to freedByStem
    // without invalidating skipByStem, keeping interleaved delete+"both" O(log D + alpha(N)).
    const nextRef = (arr, stem, start) => {
      const st = stateOf(arr), refs = refsOf(arr);
      let skip = st.skipByStem.get(stem);
      if (!skip) st.skipByStem.set(stem, skip = new Map());
      const freed = st.freedByStem.get(stem);
      const lo = start + 1, fMin = freed ? freed.lowerBound(lo) : Infinity;
      let k = lo;
      const trail = [];
      while (k < fMin && (refs.has(stem + k) || !!freed?.has(k))) {
        trail.push(k);
        k = skip.get(k) ?? (k + 1);
      }
      for (let t = 0; t < trail.length; t++) skip.set(trail[t], k);
      return stem + (k < fMin ? k : fMin);
    };
    const bumpRef = (st, obj, delta) => {
      if (!st.refCounts || typeof obj?.ref !== "string") return;
      const ref = obj.ref, prev = st.refCounts.get(ref) || 0, n = prev + delta;
      if (n > 0) {
        st.refCounts.set(ref, n);
        if (prev === 0) {
          const parsed = parseRef(ref);
          if (parsed) st.freedByStem.get(parsed[0])?.delete(parsed[1]);
        }
      } else if (prev > 0) {
        st.refCounts.delete(ref);
        const parsed = parseRef(ref);
        if (parsed) {
          let freed = st.freedByStem.get(parsed[0]);
          if (!freed) st.freedByStem.set(parsed[0], freed = createIntSet());
          freed.add(parsed[1]);
        }
      }
    };
    const flush = arr => {
      const st = states.get(arr);
      if (!st || (!st.deleted.size && !st.after.size)) return;
      const next = [];
      for (let i = 0; i < arr.length; i++) {
        if (!st.deleted.has(i)) next.push(arr[i]);
        const extra = st.after.get(i);
        if (extra) for (let j = extra.length - 1; j >= 0; j--) next.push(extra[j]);
      }
      arr.length = 0;
      for (let i = 0; i < next.length; i++) arr.push(next[i]);
      st.deleted.clear();
      st.after.clear();
      st.byId.clear();
      for (let i = 0; i < arr.length; i++) {
        const id = arr[i]?.id;
        if (id != null && !st.byId.has(id)) st.byId.set(id, i);
      }
      dirty.delete(arr);
    };
    const flushAll = () => { for (const arr of [...dirty]) flush(arr); };
    const invalidate = arr => { states.delete(arr); dirty.delete(arr); };
    return {stateOf, refsOf, nextRef, bumpRef, markDirty: arr => dirty.add(arr), flush, flushAll, invalidate};
  }
  function locate(root, path, rx) {
    let parent = root, ownerArr = null, ownerIdx = -1;
    for (let i = 0; i < path.length - 1; i++) {
      const step = path[i];
      if (isObj(step)) {
        if (!Array.isArray(parent)) return null;
        const arr = parent;
        let idx = -1;
        if (rx) {
          const st = rx.stateOf(arr), found = st.byId.get(step.id);
          idx = found !== undefined ? found : -1;
          parent = idx >= 0 ? arr[idx] : undefined;
        } else {
          idx = arr.findIndex(x => x?.id === step.id);
          parent = idx >= 0 ? arr[idx] : undefined;
        }
        ownerArr = i === path.length - 2 ? arr : null;
        ownerIdx = i === path.length - 2 ? idx : -1;
      } else {
        parent = parent?.[step];
        ownerArr = null; ownerIdx = -1;
      }
      if (parent === undefined || parent === null) return null;
    }
    return {parent, last: path[path.length - 1], ownerArr, ownerIdx};
  }
  function put(root, path, value, after, rx) {
    const at = locate(root, path, rx);
    if (!at) return false;
    const {parent, last} = at;
    if (isObj(last)) {
      if (!Array.isArray(parent)) return false;
      if (rx) {
        const st = rx.stateOf(parent);
        let i = st.byId.get(last.id);
        if (i === undefined) i = -1;
        if (value === undefined) {
          if (i >= 0) {
            rx.bumpRef(st, parent[i], -1);
            st.byId.delete(last.id);
            st.deleted.add(i);
            rx.markDirty(parent);
          }
        } else if (i >= 0) {
          const prev = parent[i];
          parent[i] = value;
          if (prev?.ref !== value?.ref) { rx.bumpRef(st, prev, -1); rx.bumpRef(st, value, 1); }
          if (value?.id !== last.id) { st.byId.delete(last.id); if (value?.id != null && !st.byId.has(value.id)) st.byId.set(value.id, i); }
        } else {
          i = parent.length;
          parent.push(value);
          rx.bumpRef(st, value, 1);
          if (value?.id != null && !st.byId.has(value.id)) st.byId.set(value.id, i);
        }
        if (after !== undefined) {
          const slotIdx = i >= 0 ? i : parent.length - 1;
          let list = st.after.get(slotIdx);
          if (!list) st.after.set(slotIdx, list = []);
          // Original splice(idx + 1, 0, after) inserts directly after idx (before any earlier after);
          // push here and emit in reverse on flush to stay O(1).
          list.push(after);
          rx.bumpRef(st, after, 1);
          rx.markDirty(parent);
        }
        return true;
      }
      const i = parent.findIndex(x => x?.id === last.id);
      if (value === undefined) { if (i >= 0) parent.splice(i, 1); }
      else if (i >= 0) parent[i] = value;
      else parent.push(value);
      if (after !== undefined) parent.splice((i >= 0 ? i : parent.length - 1) + 1, 0, after);
    } else {
      if (rx && at.ownerArr) {
        const st = rx.stateOf(at.ownerArr);
        if (last === "ref") {
          const prevRef = parent.ref, nextRef = value === undefined ? undefined : value;
          if (prevRef !== nextRef) {
            rx.bumpRef(st, parent, -1);
            if (value === undefined) delete parent[last]; else parent[last] = value;
            rx.bumpRef(st, parent, 1);
            return true;
          }
        } else if (last === "id" && at.ownerIdx >= 0) {
          const prevId = parent.id;
          if (value === undefined) delete parent[last]; else parent[last] = value;
          if (prevId != null && st.byId.get(prevId) === at.ownerIdx) st.byId.delete(prevId);
          if (value != null && !st.byId.has(value)) st.byId.set(value, at.ownerIdx);
          return true;
        }
      }
      if (value === undefined) delete parent[last];
      else parent[last] = value;
    }
    return true;
  }
  // A copy of theirs for "both" keeps a unique part designator.
  function copyOf(obj, siblings, id, rx) {
    const out = {...clone(obj), id};
    if (typeof out.ref === "string") {
      const stem = out.ref.replace(/\d+$/, ""), start = +(out.ref.match(/\d+$/)?.[0] || 1);
      if (rx && Array.isArray(siblings)) {
        out.ref = rx.nextRef(siblings, stem, start);
      } else {
        const refs = new Set((siblings || []).map(x => x?.ref));
        let k = start + 1;
        while (refs.has(stem + k)) k++;
        out.ref = stem + k;
      }
    }
    return out;
  }
  // choices: {conflictId: "ours" | "theirs" | "both"}; unlisted conflicts stay "ours".
  function resolve(result, choices = {}, copyIds = new Map()) {
    const project = clone(result.project), rx = createResolveIndex();
    for (const c of result.conflicts) {
      const choice = choices[c.id] || "ours";
      if (c.documents) { resolveMoved(project, c, choice, copyIds, rx); continue; }
      const path = c.path;
      if (choice === "ours") { put(project, path, clone(c.ours), undefined, rx); continue; }
      if (choice === "theirs") { put(project, path, clone(c.theirs), undefined, rx); continue; }
      if (choice === "both" && c.both) {
        const at = locate(project, path, rx);
        if (!at) continue;
        let id = copyIds.get(c.id);
        if (!id) {
          id = globalThis.Waffle.id();
          copyIds.set(c.id, id);
        }
        put(project, path, clone(c.ours), copyOf(c.theirs, Array.isArray(at.parent) ? at.parent : [], id, rx), rx);
      }
    }
    rx.flushAll();
    // A document brought back only for moved items (see merge) goes again once none is left on it,
    // unless the document is a conflict of its own.
    const own = new Set(result.conflicts.filter(c => c.path.length === 2 && c.path[0] === "documents").map(c => c.path[1]?.id));
    const brought = new Set(result.conflicts.flatMap(c => Object.values(c.restore || {}).map(d => d?.id)).filter(id => id != null && !own.has(id)));
    if (brought.size && Array.isArray(project.documents)) project.documents = project.documents.filter(d => !(isObj(d) && brought.has(d.id) && !d.items?.length));
    return project;
  }
  // An item moved between documents leaves every other one, then sits where the chosen side put it
  // (on that side's document, brought back from `restore` if the merge left it out).
  function resolveMoved(project, c, choice, copyIds, rx) {
    rx?.flushAll();
    const docs = Array.isArray(project.documents) ? project.documents : (project.documents = []);
    const home = side => {
      const id = c.documents[side];
      if (id == null) return null;
      let d = docs.find(x => isObj(x) && x.id === id);
      if (!d && isObj(c.restore?.[side])) { docs.push(d = clone(c.restore[side])); rx?.invalidate(docs); }
      if (d && !Array.isArray(d.items)) d.items = [];
      return d || null;
    };
    const side = choice === "theirs" ? "theirs" : "ours", doc = home(side), value = c[side];
    for (const d of docs) if (isObj(d) && Array.isArray(d.items) && (d !== doc || value === undefined) && d.items.some(i => i?.id === c.objectId)) {
      d.items = d.items.filter(i => i?.id !== c.objectId);
      rx?.invalidate(d.items);
    }
    if (!doc || value === undefined) return;
    put(project, ["documents", {id: doc.id}, "items", {id: c.objectId}], clone(value), undefined, rx);
    if (choice !== "both" || !c.both) return;
    let id = copyIds.get(c.id);
    if (!id) { id = globalThis.Waffle.id(); copyIds.set(c.id, id); }
    const other = home("theirs");
    if (!other) return;
    const copy = copyOf(c.theirs, other.items, id, rx);
    if (other === doc) put(project, ["documents", {id: doc.id}, "items", {id: c.objectId}], clone(value), copy, rx);
    else {
      other.items.push(copy);
      rx?.invalidate(other.items);
    }
  }

  // ------------------------------------------------------------------ file text
  // The project file layout (app/eco.js serialize): keys sorted, one entry per line down to the
  // document fields, deeper values minified unless longer than LINE.
  const LINE = 1024, DEPTH = 4;
  const num = n => Number.isInteger(n) || !(Math.abs(n) < 1e9) ? n : Number(n.toPrecision(12));
  function canonical(v) {
    if (typeof v === "number") return num(v);
    if (Array.isArray(v)) return v.map(canonical);
    if (!isObj(v)) return v;
    const o = Object.create(null);
    for (const k of Object.keys(v).sort()) o[k] = canonical(v[k]);
    return o;
  }
  const skip = x => x === undefined || typeof x === "function" || typeof x === "symbol";
  function layout(v, d) {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (d >= DEPTH) { const m = JSON.stringify(v); if (m.length <= LINE) return m; }
    const inner = " ".repeat(2 * d + 2), outer = " ".repeat(2 * d);
    if (Array.isArray(v)) return v.length ? "[\n" + inner + v.map(x => skip(x) ? "null" : layout(x, d + 1)).join(",\n" + inner) + "\n" + outer + "]" : "[]";
    const keys = Object.keys(v).filter(k => !skip(v[k]));
    return keys.length ? "{\n" + inner + keys.map(k => JSON.stringify(k) + ": " + layout(v[k], d + 1)).join(",\n" + inner) + "\n" + outer + "}" : "{}";
  }
  const serialize = p => globalThis.WaffleECO?.serialize ? globalThis.WaffleECO.serialize(p) : layout(canonical(p), 0) + "\n";

  function parse(text, side) {
    let p;
    try { p = JSON.parse(String(text).replace(/^﻿/, "")); } catch { throw Error("The " + side + " version is not valid project JSON."); }
    if (!isObj(p) || p.format !== "atrium" || !Array.isArray(p.documents)) throw Error("The " + side + " version is not a Waffle project.");
    return p;
  }
  return Object.freeze({merge, resolve, serialize, parse, renames, same, canon, keyed, flexStack});
})();

// Entry point of the Git merge driver (native/git_head.py --merge-driver through mcp/board_runner.py).
// One part: the three files joined by U+001E, which valid JSON text never contains unescaped.
globalThis.WaffleMergeDriver = function(header, joined) {
  const M = globalThis.WaffleMerge3, parts = String(joined).split("\u001e");
  if (parts.length !== 3) throw Error("The merge driver needs the base, ours and theirs files.");
  const [base, ours, theirs] = parts.map((t, i) => M.parse(t, ["base", "ours", "theirs"][i]));
  const r = M.merge(base, ours, theirs);
  return JSON.stringify({text: M.serialize(r.project), conflicts: r.conflicts.map(c => ({id: c.id, label: c.label, document: c.docName, status: c.status, fields: c.fields})),
    changes: r.stats.changes, renames: r.renames, renumbered: r.renumbered.map(x => ({from: x.from, to: x.to}))});
};
