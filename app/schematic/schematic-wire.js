"use strict";
// The live worker exports navigation membership, leaving the full compiler
// graph in the worker. Coordinates and object positions are packed once.
globalThis.AtriumSchematicWire = (() => {
  const pinStride = 5;
  function hierarchy(compiled, store) {
    const positions = new WeakMap(), groups = new WeakMap(), locals = [];
    const text = [undefined], codeOf = new Map([[undefined, 0]]);
    function code(value) {
      if (!codeOf.has(value)) {codeOf.set(value, text.length); text.push(value);}
      return codeOf.get(value);
    }
    function itemPositions(doc) {
      let index = positions.get(doc);
      if (!index) {
        index = store?.itemPositions?.(doc) ?? new Map(doc.items.map((item, i) => [item.id, i]));
        positions.set(doc, index);
      }
      return index;
    }
    const objectSlots = [0, 0], objectCodes = new WeakMap();
    function reference(doc, item) {
      if (!item) return 0;
      if (!objectCodes.has(item)) {
        const position = itemPositions(doc).get(item.id);
        if (position === undefined || doc.items[position] !== item) throw Error("A schematic compiler object is no longer in its sheet.");
        objectCodes.set(item, objectSlots.length / 2);
        objectSlots.push(position, code(item.id));
      }
      return objectCodes.get(item);
    }
    function writeLocal({inst, net}) {
      let id = groups.get(net);
      if (id === undefined) {
        id = locals.length;
        groups.set(net, id);
        locals.push({doc:inst.doc.id, wires:Uint32Array.from(net.wires, item => reference(inst.doc, item)),
          sources:Uint32Array.from(net.sources, src => reference(inst.doc, src.item))});
      }
      return [inst.order, id];
    }
    const {scope, effective, roots, instances, nets} = compiled;
    const order = new Map(instances.map(inst => [inst.id, inst.order]));
    const count = nets.reduce((sum, net) => sum + net.pins.length, 0);
    const pins = new Uint32Array(count * pinStride), xy = new Float64Array(count * 2);
    let offset = 0;
    const netRows = nets.map(({key, name, names, global, conflict, wires, pins:members, local}) => {
      const start = offset;
      for (const {doc, part, instance, pin, ref} of members) {
        const i = offset * pinStride, point = offset * 2;
        pins[i] = order.get(instance);
        pins[i + 1] = reference(doc, part);
        pins[i + 2] = code(pin.number);
        pins[i + 3] = code(pin.name);
        pins[i + 4] = code(ref);
        xy[point] = pin.at[0]; xy[point + 1] = pin.at[1];
        offset++;
      }
      return {key, name, names, global, conflict, wires, start, count:members.length, local:local.map(writeLocal)};
    });
    const instanceRows = instances.map(({doc, parent, symbol, children, designator, ...inst}) =>
      ({...inst, doc:doc.id, parent:parent?.order, symbol:reference(parent?.doc, symbol)}));
    return {scope, effective, roots:roots.map(inst => inst.order), instances:instanceRows, nets:netRows,
      locals, objects:Uint32Array.from(objectSlots), text, pins, xy};
  }
  // Array length is immediate. Bind only targets the caller actually reads.
  function lazyRows(length, bind) {
    const bound = new Map(), values = new Array(length);
    function index(key) {
      const i = typeof key === "string" ? Number(key) : -1;
      return Number.isInteger(i) && i >= 0 && i < length && String(i) === key ? i : -1;
    }
    return new Proxy(values, {get(target, key, receiver) {
      const i = index(key);
      if (i < 0) return Reflect.get(target, key, receiver);
      if (!bound.has(i)) bound.set(i, bind(i));
      return bound.get(i);
    }, has(target, key) {return index(key) >= 0 || Reflect.has(target, key);}});
  }
  function* restoreHierarchy(project, wire) {
    if (!wire) return null;
    const docs = new Map(project.documents.map(doc => [doc.id, doc]));
    function documentOf(id) {
      const doc = docs.get(id);
      if (!doc) throw Error("A sheet from the schematic result is no longer loaded.");
      return doc;
    }
    function owner(doc, reference) {
      if (!reference) return undefined;
      const i = reference * 2, item = doc?.items[wire.objects[i]];
      if (!item || item.id !== wire.text[wire.objects[i + 1]]) throw Error("The schematic result no longer matches its document.");
      return item;
    }
    const instances = [];
    for (const [i, {doc:docId, parent:parentOrder, symbol, ...fields}] of wire.instances.entries()) {
      if (i && i % 128 === 0) yield;
      const doc = documentOf(docId), parent = instances[parentOrder] ?? null;
      const instance = {...fields, doc, parent, children:[], symbol:owner(parent?.doc, symbol) ?? null};
      instances.push(instance);
      parent?.children.push(instance);
    }
    const locals = lazyRows(wire.locals.length, i => {
      const row = wire.locals[i], doc = documentOf(row.doc);
      return {wires:lazyRows(row.wires.length, n => owner(doc, row.wires[n])),
        sources:lazyRows(row.sources.length, n => ({item:owner(doc, row.sources[n])}))};
    });
    const nets = lazyRows(wire.nets.length, n => {
      const {start, count, local, ...net} = wire.nets[n];
      return {...net, local:lazyRows(local.length, j => ({inst:instances[local[j][0]], net:locals[local[j][1]]})),
        pins:lazyRows(count, j => {
          const position = start + j, i = position * pinStride, point = position * 2;
          const {doc, id:instance} = instances[wire.pins[i]];
          return {doc, instance, part:owner(doc, wire.pins[i + 1]), ref:wire.text[wire.pins[i + 4]],
            pin:{number:wire.text[wire.pins[i + 2]], name:wire.text[wire.pins[i + 3]], at:[wire.xy[point], wire.xy[point + 1]]}};
        })};
    });
    return {worker:true, scope:wire.scope, effective:wire.effective, instances, roots:wire.roots.map(i => instances[i]), nets};
  }

  // Live cross-check badges read only local net names and where a net is shown.
  // Synchronous callers of AtriumERC.run still receive the full physical graphs.
  function erc(result) {
    const {hierarchy:compiled, graphs, ...findings} = result;
    return {...findings, graphs:graphs.map(g => ({doc:g.doc.id, nets:g.nets.map(({name, names, sources, pins}) => {
      const source = sources[0]?.item;
      return {name, names, at:source && Number.isFinite(source.x) ? [source.x, source.y] : pins[0]?.pin?.at};
    })}))};
  }
  function restoreERC(project, wire, compiled) {
    const docs = new Map(project.documents.map(doc => [doc.id, doc]));
    return {...wire, hierarchy:compiled, graphs:wire.graphs.map(graph => ({...graph, doc:docs.get(graph.doc)}))};
  }
  return {hierarchy, restoreHierarchy, erc, restoreERC};
})();
