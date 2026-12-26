"use strict";
// Projection of the compiler's actual unions, preserving instance identities for repeated sheets.
globalThis.WaffleSheetConnections = (() => {
  const H = globalThis.WaffleHierarchy, S = globalThis.WaffleSchObjects;
  const indexes = new WeakMap(), positions = new WeakMap();
  const labels = {port: "Port", offsheet: "Off-sheet connector", entry: "Sheet entry", label: "Net label", power: "Power port"};
  const natural = new Intl.Collator("en", {numeric: true, sensitivity: "base"}).compare;
  const direction = obj => obj.io === "bidi" ? "bidirectional" : obj.io || "unspecified";
  const key = (item, entry) => JSON.stringify([item, entry ?? null]);
  const add = (map, k, value) => { let list = map.get(k); if (!list) map.set(k, list = []); list.push(value); };
  const members = t => S.busMembers(t.kind === "entry" ? S.repeatEntry(t.name) || t.name : t.name);
  const findTargets = (graph, docId, itemId, entryId, instanceId, limit) =>
    graph.targetsFor(docId, itemId, entryId, instanceId, limit) || (instanceId ? graph.targetsFor(docId, itemId, entryId, null, limit) : null);

  function pair(a, b, scope) {
    const hier = scope === "hierarchical" || scope === "strict-hierarchical";
    if (a.kind === "port" && b.kind === "entry") return pair(b, a, scope);
    if (a.kind === "entry" && b.kind === "port") {
      if (scope === "flat" || b.instance.parent !== a.instance || b.instance.symbol !== a.item) return false;
      const other = new Set(members(b));
      return members(a).some(m => other.has(m));
    }
    if (a.name !== b.name) return false;
    if (H.projectWide(a.doc, a.kind, scope) && H.projectWide(b.doc, b.kind, scope)) return true;
    if (a.kind !== b.kind) return false;
    if (a.kind === "port") return !hier;
    if (a.kind === "offsheet") return !hier || a.instance.parent === b.instance.parent;
    return a.kind === "label";
  }

  function ignoredText(source, t, scope) {
    const what = labels[t.kind].toLowerCase(), hier = scope === "hierarchical" || scope === "strict-hierarchical", sc = scope.replace("-", " ") + " scope ";
    let why = "";
    if (source.kind === "power" && t.kind === "power" && scope === "strict-hierarchical") why = sc + "keeps power ports local to their sheet";
    else if (source.kind === "port" && t.kind !== "entry" && hier) why = sc + "connects ports only to sheet entries";
    else if (source.kind === "label" && t.kind === "label" && scope !== "global") why = sc + "keeps net labels on their sheet";
    else if (source.kind === "offsheet" && t.kind === "offsheet" && hier) why = sc + "connects off-sheet connectors only on sibling sheets";
    else if ((source.kind === "entry" || t.kind === "entry") && scope === "flat") why = "flat scope ignores sheet entries";
    else if (hier && (source.kind === "entry" || t.kind === "entry")) why = sc + "pairs a sheet entry with a port on its own child sheet";
    else if (hier) why = sc + "does not join these objects by name";
    else return "";
    const where = t.kind === "entry" ? t.doc.name + " on " + t.item.name : t.doc.name;
    return (what === "off-sheet connector" ? "An " : "A ") + what + " named " + t.name + " exists on " + where + ", but " + why + ".";
  }

  function* stages(compiled) {
    if (indexes.has(compiled)) return indexes.get(compiled);
    const targets = [], nets = new Map(), byName = new Map(), byDoc = new Map(), byInstance = new Map();
    let work = 0;
    for (const instance of compiled.instances) {
      const doc = instance.doc, items = new Map();
      byInstance.set(instance, items);
      if (!byDoc.has(doc.id)) byDoc.set(doc.id, new Map());
      function register(item, entry, kind, itemIndex, entryIndex) {
        const name = entry?.name ?? item.text;
        const t = {doc, item, entry, kind, name, io: direction(entry || item), instance, keys: []};
        targets.push(t); items.set(entry || item, t); positions.set(t, {itemIndex, entryIndex});
        add(byDoc.get(doc.id), key(item.id, entry?.id), t);
        const matchName = kind === "entry" ? S.repeatEntry(name) || name : name;
        let examples = byName.get(matchName);
        if (!examples) byName.set(matchName, examples = new Map());
        const exampleKey = JSON.stringify([doc.id, kind, entry ? item.id : null]);
        if (!examples.has(exampleKey)) examples.set(exampleKey, t);
      }
      for (const [itemIndex, item] of doc.items.entries()) {
        if (++work % 128 === 0) yield;
        if (item.kind === "sheetsymbol") for (const [entryIndex, entry] of (item.entries || []).entries()) {
          register(item, entry, "entry", itemIndex, entryIndex);
          if (++work % 128 === 0) yield;
        } else { const kind = H.sourceType(item); if (kind) register(item, null, kind, itemIndex); }
      }
    }
    const link = (t, k) => { if (t) { t.keys.push(k); add(nets, k, t); } };
    const named = new Map();
    for (const n of compiled.nets) {
      named.set(n.name, n.key);
      for (const {inst, net} of n.local) {
        const items = byInstance.get(inst);
        for (const s of net.sources) { link(items.get(s.item), n.key); if (++work % 128 === 0) yield; }
        for (const e of net.entries) { link(items.get(e.entry), n.key); if (++work % 128 === 0) yield; }
      }
    }
    for (const b of compiled.busLinks) {
      const t = byInstance.get(b.inst).get(b.entry || b.item);
      for (const k of b.keys) { link(t, k); if (++work % 128 === 0) yield; }
    }
    const powerSheets = new Map();
    for (const t of targets) if (t.kind === "power") for (const k of t.keys) {
      if (powerSheets.has(k)) continue;
      const counts = new Map();
      for (const dest of nets.get(k)) {
        const sheet = counts.get(dest.doc.id);
        if (sheet) sheet.count++; else counts.set(dest.doc.id, {count: 1, first: dest});
        if (++work % 128 === 0) yield;
      }
      powerSheets.set(k, counts);
    }
    function targetsFor(docId, itemId, entryId, instanceId, limit) {
      let sources = byDoc.get(docId)?.get(key(itemId, entryId));
      if (instanceId) sources = sources?.filter(t => t.instance.id === instanceId);
      if (!sources?.length) return null;
      const source = sources[0], own = new Set(sources), connected = new Set(), direct = new Set(), sheets = new Set(), k0 = source.keys[0];
      if (source.kind === "power" && limit > 0 && k0 && sources.every(s => s.keys.length === 1 && s.keys[0] === k0)) {
        const list = nets.get(k0), counts = powerSheets.get(k0), sample = [];
        for (const [sheet, value] of counts) if (sheet !== docId) { sample.push(value.first); if (sample.length === limit) break; }
        if (sample.length < limit) for (const t of list) if (!own.has(t) && !sample.includes(t)) { sample.push(t); if (sample.length >= limit) break; }
        return {source, targets: sample, direct: sample.filter(t => pair(source, t, compiled.effective)), ignored: [],
          count: list.length - own.size, sheets: counts.size - (counts.get(docId).count === own.size ? 1 : 0), otherSheet: counts.size > 1};
      }
      for (const a of sources) for (const k of a.keys) for (const b of nets.get(k)) {
        if (own.has(b)) continue;
        connected.add(b); sheets.add(b.doc.id);
        if (pair(a, b, compiled.effective)) direct.add(b);
      }
      let choices = [...direct];
      if (source.kind === "port" && choices.some(t => t.kind === "entry")) choices = choices.filter(t => t.kind === "entry");
      const ignored = new Set(), otherSheet = sheets.size > 1 || sheets.size === 1 && !sheets.has(docId);
      if (!otherSheet) for (const t of byName.get(S.repeatEntry(source.name) || source.name)?.values() || []) {
        if (t.doc.id === docId || connected.has(t)) continue;
        const msg = ignoredText(source, t, compiled.effective);
        if (msg) ignored.add(msg);
      }
      const remoteFirst = rows => rows.filter(t => t.doc.id !== docId).concat(rows.filter(t => t.doc.id === docId));
      return {source, targets: remoteFirst([...connected]), direct: remoteFirst(choices), ignored: [...ignored], count: connected.size, sheets: sheets.size, otherSheet};
    }
    const result = {compiled, targets, nets, targetsFor, connectionsFor: name => nets.get(named.get(name)) || []};
    indexes.set(compiled, result);
    return result;
  }

  function index(compiled) {
    const it = stages(compiled);
    let step = it.next();
    while (!step.done) step = it.next();
    return step.value;
  }

  function workerLookup(compiled, {target, net, docId, crossRefs} = {}) {
    if (!target && net == null && !crossRefs) return true;
    const graph = index(compiled);
    const locator = t => t && {docId: t.doc.id, itemId: t.item.id, entryId: t.entry?.id, ...positions.get(t),
      kind: t.kind, name: t.name, io: t.io, instance: {id: t.instance.id, suffix: t.instance.suffix, label: t.instance.label,
        repeated: !!t.instance.parent && compiled.instances.some(o => o !== t.instance && o.doc === t.doc)}};
    // A sheet's live cross-references: the targets of each connector, labelled where the sheets are drawn.
    if (crossRefs) {
      const doc = compiled.instances.find(inst => inst.doc.id === crossRefs.docId)?.doc;
      return doc ? [...crossReferenceTargets(graph, doc, crossRefs.instanceId)].map(([id, list]) => [id, list.map(locator)]) : [];
    }
    if (target) {
      const {docId, itemId, entryId, instanceId, power, direct, brief, offset = 0} = target;
      const limit = Math.min(16, Math.max(1, target.limit || 8));
      const result = findTargets(graph, docId, itemId, entryId, instanceId, power ? limit : undefined);
      if (!result) return null;
      const list = direct && !power && result.direct.length ? result.direct : result.targets;
      return {source: locator(result.source), targets: list.slice(offset, offset + limit).map(locator),
        destination: result.direct.length === 1 ? locator(result.direct[0]) : null,
        ignored: brief ? result.ignored.slice(0, 1) : result.ignored, count: result.count,
        listCount: power ? result.count : list.length, sheets: result.sheets, otherSheet: result.otherSheet};
    }
    const matches = graph.connectionsFor(net), first = matches[0], onSheet = docId && matches.find(t => t.doc.id === docId);
    return !first ? [] : !onSheet || first === onSheet ? [locator(first)] : [locator(first), locator(onSheet)];
  }

  function bindTarget(host, locator) {
    if (!locator) return null;
    const {docId, itemId, entryId, itemIndex, entryIndex, kind, name, io, instance} = locator;
    const at = (list, i, id) => list?.[i]?.id === id ? list[i] : list?.find(x => x.id === id);
    const doc = host.docById(docId), item = at(doc?.items, itemIndex, itemId), entry = entryId == null ? null : at(item?.entries, entryIndex, entryId);
    return item && (entryId == null || entry) ? {doc, item, entry, kind, name, io, instance} : null;
  }

  // Each port and off-sheet connector on a sheet with the objects it reaches on other sheets.
  function crossReferenceTargets(graph, doc, instanceId = null) {
    const out = new Map();
    for (const item of doc.items) {
      const kind = H.sourceType(item);
      if (kind !== "port" && kind !== "offsheet") continue;
      const res = findTargets(graph, doc.id, item.id, null, instanceId || undefined);
      const list = res ? (res.direct.length ? res.direct : res.targets).filter(t => t.doc.id !== doc.id) : [];
      if (list.length) out.set(item.id, list);
    }
    return out;
  }
  // Labels such as "2-B4, 3-A1": each target's sheet number and the drawing zone it sits in.
  function crossReferenceLabels(project, targets) {
    const out = new Map(), sheets = project.documents.filter(d => d.kind === "schematic");
    const sheetNum = new Map(sheets.map((d, i) => [d.id, i + 1])), zoneOf = globalThis.WaffleSchAppearance?.zoneOf;
    for (const [id, list] of targets) {
      const seen = new Set(), refs = [];
      for (const t of list) {
        const pt = t.entry ? S.entryPoint(t.item, t.entry) : [t.item.x, t.item.y];
        const num = sheetNum.get(t.doc.id) || 0, zone = zoneOf ? zoneOf(t.doc, pt) : "", label = zone ? num + "-" + zone : "S" + num;
        if (!seen.has(label)) { seen.add(label); refs.push({sheetId: t.doc.id, sheetName: t.doc.name, sheetNumber: num, zone, label}); }
      }
      if (!refs.length) continue;
      refs.sort((a, b) => a.sheetNumber - b.sheetNumber || natural(a.zone, b.zone));
      const shown = refs.slice(0, 4).map(r => r.label);
      out.set(id, {text: shown.join(", ") + (refs.length > 4 ? " +" + (refs.length - 4) : ""), refs});
    }
    return out;
  }
  function zoneCrossReferences(project, compiled, doc, instanceId = null) {
    if (!project || !compiled || !doc || doc.kind !== "schematic") return new Map();
    if (project.documents.filter(d => d.kind === "schematic").length < 2) return new Map();
    return crossReferenceLabels(project, crossReferenceTargets(index(compiled), doc, instanceId));
  }

  return {labels, direction, stages, index, workerLookup, bindTarget, crossReferenceLabels, zoneCrossReferences};
})();
