"use strict";
// Compact wire codec for exporting live schematic worker navigation membership.
globalThis.WaffleSchematicWire = (() => {
  // A local record: [instance order, first item, wires, sources, names, pins]; its items follow in that order, a pin as
  // [part, pin number]. A tag: [instance order, net tag or junction, net name].
  const PIN_STRIDE = 5, LOCAL_STRIDE = 6, LOCAL_MEMBER_STRIDE = 2, TAG_STRIDE = 3;

  function hierarchy(compiled, store) {
    const positions = new WeakMap(), groups = new WeakMap(), objectCodes = new WeakMap();
    const localRecords = [], localItems = [], localMembers = [], objectSlots = [0, 0], tags = [];
    const text = [undefined], codeOf = new Map([[undefined, 0]]);
    const code = v => { if (!codeOf.has(v)) { codeOf.set(v, text.length); text.push(v); } return codeOf.get(v); };
    const itemPositions = doc => {
      let idx = positions.get(doc);
      if (!idx) positions.set(doc, idx = store?.itemPositions?.(doc) ?? new Map(doc.items.map((item, i) => [item.id, i])));
      return idx;
    };
    function reference(doc, item) {
      if (!item) return 0;
      if (!objectCodes.has(item)) {
        const pos = itemPositions(doc).get(item.id);
        if (pos === undefined || doc.items[pos] !== item) throw Error("A schematic compiler object is no longer in its sheet.");
        objectCodes.set(item, objectSlots.length / 2);
        objectSlots.push(pos, code(item.id));
      }
      return objectCodes.get(item);
    }
    function writeLocal({inst, net}) {
      let id = groups.get(net);
      if (id === undefined) {
        const {doc, order} = inst, {wires, sources, names, pins} = net;
        groups.set(net, id = localRecords.length / LOCAL_STRIDE);
        localRecords.push(order, localItems.length, wires.length, sources.length, names.length, pins.length);
        for (const item of wires) localItems.push(reference(doc, item));
        for (const {item} of sources) localItems.push(reference(doc, item));
        for (const name of names) localItems.push(code(name));
        for (const {i, pin} of pins) localItems.push(reference(doc, i), code(pin.number));
      }
      localMembers.push(inst.order, id);
    }

    const {scope, effective, roots, instances, nets} = compiled;
    const order = new Map(instances.map(inst => [inst.id, inst.order]));
    const count = nets.reduce((sum, net) => sum + net.pins.length, 0);
    const pins = new Uint32Array(count * PIN_STRIDE), xy = new Float64Array(count * 2);
    let offset = 0;
    const netRows = nets.map(({key, name, names, global, conflict, wires, pins: members, local}) => {
      const start = offset;
      for (const {doc, part, instance, pin, ref} of members) {
        const i = offset * PIN_STRIDE, pt = offset * 2;
        pins[i] = order.get(instance); pins[i + 1] = reference(doc, part);
        pins[i + 2] = code(pin.number); pins[i + 3] = code(pin.name); pins[i + 4] = code(ref);
        xy[pt] = pin.at[0]; xy[pt + 1] = pin.at[1];
        offset++;
      }
      const localStart = localMembers.length;
      for (const member of local) writeLocal(member);
      return {key, name, names, global, conflict, wires, start, count: members.length, localStart, localCount: local.length};
    });
    const instanceRows = instances.map(({doc, parent, symbol, children, designator, ...inst}) =>
      ({...inst, doc: doc.id, parent: parent?.order, symbol: reference(parent?.doc, symbol)}));
    // The net of each occurrence's net tags and junctions (the compiler's byTag); its byPin and byWire follow from the nets.
    for (const inst of instances) {
      const at = itemPositions(inst.doc);
      for (const [id, name] of compiled.byInstance.get(inst.id).byTag) tags.push(inst.order, reference(inst.doc, inst.doc.items[at.get(id)]), code(name));
    }
    const localOffset = localRecords.length, locals = new Uint32Array(localOffset + localItems.length);
    locals.set(localRecords); locals.set(localItems, localOffset);
    return {scope, effective, roots: roots.map(inst => inst.order), instances: instanceRows, nets: netRows, locals, localOffset,
      localMembers: Uint32Array.from(localMembers), objects: Uint32Array.from(objectSlots), tags: Uint32Array.from(tags), text, pins, xy};
  }

  function lazyRows(length, bind) {
    const bound = new Map();
    const index = key => { const i = typeof key === "string" ? Number(key) : -1; return Number.isInteger(i) && i >= 0 && i < length && String(i) === key ? i : -1; };
    return new Proxy(new Array(length), {
      get(target, key, receiver) {
        const i = index(key);
        if (i < 0) return Reflect.get(target, key, receiver);
        if (!bound.has(i)) bound.set(i, bind(i));
        return bound.get(i);
      },
      has(target, key) { return index(key) >= 0 || Reflect.has(target, key); }
    });
  }

  function* restoreHierarchy(project, wire) {
    if (!wire) return null;
    const docs = new Map(project.documents.map(doc => [doc.id, doc]));
    const docOf = id => docs.get(id) || (() => { throw Error("A sheet from the schematic result is no longer loaded."); })();
    function owner(doc, ref) {
      if (!ref) return undefined;
      const i = ref * 2, item = doc?.items[wire.objects[i]];
      if (!item || item.id !== wire.text[wire.objects[i + 1]]) throw Error("The schematic result no longer matches its document.");
      return item;
    }
    const instances = [];
    for (const [i, {doc: docId, parent: parentOrder, symbol, ...fields}] of wire.instances.entries()) {
      if (i && i % 128 === 0) yield;
      const doc = docOf(docId), parent = instances[parentOrder] ?? null;
      const inst = {...fields, doc, parent, children: [], symbol: owner(parent?.doc, symbol) ?? null};
      instances.push(inst); parent?.children.push(inst);
    }
    const {locals: localData, localMembers, localOffset, pins, tags, text} = wire;
    const locals = lazyRows(localOffset / LOCAL_STRIDE, n => {
      const i = n * LOCAL_STRIDE, doc = instances[localData[i]].doc, [wireCount, sourceCount, nameCount, pinCount] = localData.subarray(i + 2, i + LOCAL_STRIDE);
      const wiresAt = localOffset + localData[i + 1], sourcesAt = wiresAt + wireCount, namesAt = sourcesAt + sourceCount, pinsAt = namesAt + nameCount;
      return {
        wires: lazyRows(wireCount, j => owner(doc, localData[wiresAt + j])),
        sources: lazyRows(sourceCount, j => ({item: owner(doc, localData[sourcesAt + j])})),
        names: Array.from(localData.subarray(namesAt, pinsAt), c => text[c]),
        pins: lazyRows(pinCount, j => ({i: owner(doc, localData[pinsAt + 2 * j]), pin: {number: text[localData[pinsAt + 2 * j + 1]]}}))
      };
    });
    // The compiler's byInstance and byDoc: an occurrence's pins, wires and net tags by net, keyed by id as it keys them.
    // An occurrence's maps are built when first read: cross-probe reads a few, the Nets table and Navigator none.
    const id = ref => text[wire.objects[ref * 2 + 1]];
    function lookups(order) {
      const byPin = new Map(), byWire = new Map(), byTag = new Map();
      for (const {name, start, count, localStart, localCount} of wire.nets) {
        for (let k = start * PIN_STRIDE, end = (start + count) * PIN_STRIDE; k < end; k += PIN_STRIDE)
          if (pins[k] === order) byPin.set(id(pins[k + 1]) + "/" + text[pins[k + 2]], name);
        for (let k = localStart, end = localStart + localCount * LOCAL_MEMBER_STRIDE; k < end; k += LOCAL_MEMBER_STRIDE) {
          if (localMembers[k] !== order) continue;
          const r = localMembers[k + 1] * LOCAL_STRIDE, at = localOffset + localData[r + 1];
          for (let w = 0; w < localData[r + 2]; w++) byWire.set(id(localData[at + w]), name);
        }
      }
      for (let k = 0; k < tags.length; k += TAG_STRIDE) if (tags[k] === order) byTag.set(id(tags[k + 1]), text[tags[k + 2]]);
      return {byPin, byWire, byTag};
    }
    const byInstance = new Map(), byDoc = new Map();
    for (const instance of instances) {
      let maps;
      const read = () => maps ??= lookups(instance.order);
      const graph = {instance, get byPin() { return read().byPin; }, get byWire() { return read().byWire; }, get byTag() { return read().byTag; }};
      byInstance.set(instance.id, graph);
      if (!byDoc.has(instance.doc.id)) byDoc.set(instance.doc.id, graph);
    }
    const nets = lazyRows(wire.nets.length, n => {
      const {start, count, localStart, localCount, ...net} = wire.nets[n];
      return {
        ...net,
        local: lazyRows(localCount, j => { const i = localStart + j * LOCAL_MEMBER_STRIDE; return {inst: instances[localMembers[i]], net: locals[localMembers[i + 1]]}; }),
        pins: lazyRows(count, j => {
          const pos = start + j, i = pos * PIN_STRIDE, pt = pos * 2, {doc, id: instance} = instances[wire.pins[i]];
          return {doc, instance, part: owner(doc, wire.pins[i + 1]), ref: wire.text[wire.pins[i + 4]],
            pin: {number: wire.text[wire.pins[i + 2]], name: wire.text[wire.pins[i + 3]], at: [wire.xy[pt], wire.xy[pt + 1]]}};
        })
      };
    });
    return {worker: true, scope: wire.scope, effective: wire.effective, instances, roots: wire.roots.map(i => instances[i]), nets, byInstance, byDoc};
  }

  // The findings as a change of the list the page holds: what it keeps, as [first, count] of that list, and what is new,
  // in the order of the new list. Findings are the same when all but the time they were found is.
  function ercChanges(held, messages) {
    const at = new Map(held.map((m, i) => [m, i])), rows = [], text = m => JSON.stringify({...m, time: undefined});
    const kept = messages.map(m => { const i = at.get(m); at.delete(m); return i; });
    const left = new Map();
    for (const [m, i] of at) { const k = text(m); if (left.has(k)) left.get(k).push(i); else left.set(k, [i]); }
    let run = null;
    for (const [n, m] of messages.entries()) {
      const i = kept[n] ?? left.get(text(m))?.shift();
      if (i === undefined) { rows.push(m); run = null; }
      else if (run && run[0] + run[1] === i) run[1]++;
      else rows.push(run = [i, 1]);
    }
    return rows;
  }
  // held: the list the page holds, when the worker still has it
  function erc(result, held) {
    const {hierarchy: _, graphs, messages, ...findings} = result;
    return {...findings, ...(held ? {changes: ercChanges(held, messages)} : {messages}), graphs: graphs.map(g => ({doc: g.doc.id, nets: g.nets.map(({name, names, sources, pins}) => {
      const source = sources[0]?.item;
      return {name, names, at: source && Number.isFinite(source.x) ? [source.x, source.y] : pins[0]?.pin?.at};
    })}))};
  }
  // from: the list the changes are to. The result then says what went and what came (change, as WaffleChecks.publish takes it).
  function restoreERC(project, wire, compiled, from) {
    const docs = new Map(project.documents.map(doc => [doc.id, doc])), {changes, ...rest} = wire;
    const result = {...rest, hierarchy: compiled, graphs: wire.graphs.map(g => ({...g, doc: docs.get(g.doc)}))};
    if (!changes) return result;
    const added = [], gone = new Set(from);
    result.messages = changes.flatMap(row => {
      if (!Array.isArray(row)) { added.push(row); return [row]; }
      const kept = from.slice(row[0], row[0] + row[1]);
      for (const m of kept) gone.delete(m);
      return kept;
    });
    return {...result, change: {from, gone: [...gone], added}};
  }

  return {hierarchy, restoreHierarchy, erc, restoreERC};
})();
