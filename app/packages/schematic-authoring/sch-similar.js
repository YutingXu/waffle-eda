"use strict";
// Find similar objects on schematics (matching engine + FindSimilarDialog adapter).
globalThis.WaffleSchSimilar = (() => {
  const A = () => globalThis.Waffle;
  const LABELS = {part: "Components", pin: "Pins", wire: "Wires", bus: "Buses", netlabel: "Net labels", power: "Power ports", port: "Ports", offsheet: "Off-sheet connectors",
    junction: "Junctions", text: "Texts", label: "Texts", sheetsymbol: "Sheet symbols", busentry: "Bus entries", noerc: "No ERC markers", directive: "Directives", graphic: "Drawing objects"};
  const ELECTRICAL = ["Input", "I/O", "Output", "Open Collector", "Passive", "HiZ", "Open Emitter", "Power"];

  // Each sheet's nets by their compiled names (WaffleHierarchy.sheetNets), as the board and ECO name them: on the
  // reference's sheet those of the instance on view (o.instanceId).
  function netCache(project, view) {
    const m = new Map();
    return (doc, defs) => {
      if (!m.has(doc)) {
        let cn = null;
        try { cn = globalThis.WaffleHierarchy.sheetNets(project, doc, defs, undefined, doc === view?.doc ? view.instanceId : undefined); } catch {}
        m.set(doc, cn || {byPin: new Map(), byWire: new Map(), byTag: new Map()});
      }
      return m.get(doc);
    };
  }
  const netOf = (item, doc, defs, nets) => item.kind === "bus" ? (item.net || item.text || "")
    : item.kind === "wire" || A().isNetTag(item) ? A().itemNet(doc, item, () => nets(doc, defs)) : undefined;
  const pinsOf = (part, defs) => { const def = defs.get(part.def); try { return def ? A().pins(part, def, "schematic") : []; } catch { return []; } };
  const resolvePin = (item, defs, pinNum) => {
    if (pinNum == null) return null;
    const pin = item.kind === "part" ? pinsOf(item, defs).find(p => String(p.number) === String(pinNum)) : null;
    if (!pin) throw Error("Part " + (item.ref || item.id) + " has no pin " + pinNum + ".");
    return pin;
  };
  const parameter = (part, def, name) => {
    for (const src of [part.parameters, def?.parameters]) if (src) for (const [k, v] of Object.entries(src)) if (k.toLowerCase() === name) return String(v ?? "");
    return undefined;
  };

  function values(item, doc, defs, nets, pin) {
    const def = item.kind === "part" ? defs.get(item.def) : null, out = [["kind", "Object", pin ? "pin" : item.kind]];
    const add = (key, label, value) => { if (value !== undefined) out.push([key, label, value]); };
    if (pin) {
      add("pinName", "Pin name", String(pin.name ?? "")); add("pinNumber", "Pin number", String(pin.number ?? ""));
      add("pinType", "Electrical type", ELECTRICAL[pin.electrical ?? 4] || String(pin.electrical));
      add("net", "Net", nets(doc, defs).byPin.get(item.id + "/" + pin.number) || ""); add("libRef", "Library reference", def?.name || "");
    } else switch (item.kind) {
      case "part":
        add("libRef", "Library reference", def?.name || ""); add("value", "Comment", String(item.value ?? ""));
        add("paramValue", "Value", parameter(item, def, "value"));
        add("footprint", "Footprint", Waffle.resolveFootprint(def, item)?.name || ""); add("prefix", "Designator prefix", String(item.ref || "").replace(/\d.*$/, ""));
        break;
      case "wire": case "bus": case "netlabel": case "offsheet": add("net", "Net", netOf(item, doc, defs, nets)); break;
      case "power": add("net", "Net", netOf(item, doc, defs, nets)); add("style", "Style", item.style || "bar"); break;
      case "port": add("net", "Net", netOf(item, doc, defs, nets)); add("io", "I/O type", item.io || "unspecified"); break;
      case "directive":
        add("directiveKind", "Directive type", item.directiveKind || "parameterSet");
        if (item.netClass) add("netClass", "Net class", item.netClass);
        if (item.diffPair) add("diffPair", "Differential pair", item.diffPair);
        if (item.text) add("text", "Text", item.text);
        break;
      default: if (item.text !== undefined || item.name !== undefined) add("text", "Text", String(item.text ?? item.name ?? ""));
    }
    add("sheet", "Sheet", doc.name || "");
    return out;
  }

  function props(project, doc, defs, item, o = {}) {
    return values(item, doc, defs, netCache(project, {doc, instanceId: o.instanceId}), resolvePin(item, defs, o.pin)).map(([key, label, value]) => ({key, label, value}));
  }

  function find(project, doc, defs, item, criteria = {}, o = {}) {
    const nets = netCache(project, {doc, instanceId: o.instanceId}), pin = resolvePin(item, defs, o.pin);
    const reference = values(item, doc, defs, nets, pin).filter(([k]) => k !== "kind" && k !== "sheet").map(([key, , value]) => ({key, value}));
    const sheet = criteria.sheet || "same";
    const sheets = (project?.documents || [doc]).filter(d => d.kind === "schematic" && (sheet === "any" || (sheet === "same") === (d === doc || d.id === doc.id)));
    const scope = o.within ? new Set(o.within) : null, ok = o.selectable || (() => true), out = [];
    const match = A().similarProperties(reference, criteria), pass = vals => match(k => vals.get(k));
    const valMap = (i, d, q) => new Map(values(i, d, defs, nets, q).map(([k, , v]) => [k, v]));
    for (const d of sheets) for (const i of d.items) {
      if (A().isImplicitWire?.(i) || (scope && !(d === doc && scope.has(i.id)))) continue;
      if (pin) {
        if (i.kind !== "part" || !ok(i)) continue;
        for (const q of pinsOf(i, defs)) if (pass(valMap(i, d, q))) out.push({doc: d.id, id: i.id, pin: String(q.number)});
      } else if (i.kind === item.kind && ok(i) && pass(valMap(i, d, null))) out.push({doc: d.id, id: i.id});
    }
    return out;
  }

  function open(ctx) {
    const project = ctx.project(), d = ctx.doc(), defs = ctx.defs();
    const item = d.items.find(i => i.id === ctx.primary()) || d.items.find(i => ctx.selection().has(i.id));
    const instanceId = globalThis.WaffleNavCommon?.paletteInstance?.(globalThis.WaffleNavHost, d.id);
    let pin = null;
    const singular = () => (LABELS[item.kind] || item.kind).toLowerCase().replace(/s$/, "");
    const sheetName = id => project?.documents.find(x => x.id === id)?.name || id;
    const split = hits => {
      const here = hits.filter(h => h.doc === d.id), other = new Map();
      for (const h of hits) if (h.doc !== d.id) other.set(h.doc, (other.get(h.doc) || 0) + 1);
      return {here, other};
    };
    globalThis.WaffleFindSimilarDialog.open(ctx, {
      shape: "sheet", kind: () => d.kind, item: () => item,
      preface: () => "Reference: " + (pin ? "pin " + pin + " of " + (item.ref || "part") : item.kind === "part" ? "part " + (item.ref || "") : singular()) + " on " + (d.name || "this sheet") + ".",
      lead(api, K) {
        const pins = item.kind === "part" ? pinsOf(item, defs) : [];
        if (!pins.length) return [];
        return [K.propRow("Match", K.select(
          [["", "This part"], ...pins.slice(0, 500).map(q => [String(q.number), "Pin " + q.number + (q.name && q.name !== String(q.number) ? " · " + q.name : "")])],
          {value: pin || "", label: "Match the part or one of its pins", onChange(v) { pin = v || null; api.rebuild(); }}))];
      },
      fields: () => props(project, d, defs, item, {pin, instanceId}).filter(p => p.key !== "kind").map(p => ({key: p.key, label: p.label, text: p.value === "" ? "—" : String(p.value)})),
      initial: p => p.key === "sheet" || (pin ? p.key === "pinName" : p.key === "libRef" || p.key === "footprint") ? "same" : "any",
      match: (choice, within) => find(ctx.project(), ctx.doc(), ctx.defs(), item, choice, {pin, instanceId, within, selectable: i => ctx.selectable ? ctx.selectable(i) : true}),
      summary(hits) {
        const {here, other} = split(hits), what = pin ? "pin" : singular();
        let text = here.length + " matching " + what + (here.length === 1 ? "" : "s") + " on this sheet";
        if (pin) { const parts = new Set(here.map(h => h.id)).size; text += " (" + parts + (parts === 1 ? " part)" : " parts)"); }
        if (other.size) text += " · " + (hits.length - here.length) + " on other sheets (" + [...other].map(([id, n]) => sheetName(id) + " " + n).join(", ") + ")";
        return text + ".";
      },
      commit(hits, zoom) {
        const {here, other} = split(hits);
        let ids = [...new Set(here.map(h => h.id))], where = d.id;
        if (!ids.length && other.size) { where = [...other.keys()][0]; ids = [...new Set(hits.filter(h => h.doc === where).map(h => h.id))]; }
        if (where !== d.id) ctx.selectDocument?.(where);
        ctx.select(ids, ids.includes(item.id) ? item.id : ids[0] || null);
        if (zoom && ids.length) ctx.zoomTo?.(ids);
        const rest = hits.filter(h => h.doc !== where).length;
        ctx.info(ids.length + (pin ? ids.length === 1 ? " part with matching pins" : " parts with matching pins" : ids.length === 1 ? " similar object" : " similar objects") + " selected" + (where !== d.id ? " on " + sheetName(where) : "") +
          (rest ? "; " + rest + " more on other sheets" : "") + (ids.length === 1 ? ". Edit it in Properties." : ". Edit them together in Properties."));
      }
    });
  }
  return Object.freeze({props, find, open, LABELS});
})();
