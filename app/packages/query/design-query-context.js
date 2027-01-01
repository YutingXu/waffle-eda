"use strict";
// Pure projections used by rule subjects, the Filter and the native query index.
globalThis.WaffleDesignQueryContext = (() => {
  const G = globalThis;
  const own = (o,k) => o != null && G.WafflePackedBoard.has(o,k);
  const folded = value => String(value ?? "").trim().toLowerCase();
  function member(collection,key) {
    if (!collection) return true;
    if (collection.has ? collection.has(key) : collection.includes(key)) return true;
    const fk = folded(key);
    for (const entry of collection) if (folded(entry) === fk) return true;
    return false;
  }
  const fieldDenyGroups = {
    __proto__:null,
    net:["net","net.name","hasNet","hasnet"],
    "net.name":["net","net.name","hasNet","hasnet"],
    hasnet:["net","net.name","hasNet","hasnet"],
    component:["component","designator","component.designator","ref"],
    designator:["component","designator","component.designator","ref"],
    "component.designator":["component","designator","component.designator","ref"],
    ref:["component","designator","component.designator","ref"],
    layer:["layer","layer.name"],
    "layer.name":["layer","layer.name"],
    sheet:["sheet","sheet.name"],
    "sheet.name":["sheet","sheet.name"],
    signal:["signal","signal.name","paired","polarity","net","net.name","hasNet","hasnet"],
    "signal.name":["signal","signal.name","paired","polarity","net","net.name","hasNet","hasnet"],
    paired:["signal","signal.name","paired","polarity","net","net.name","hasNet","hasnet"],
    polarity:["signal","signal.name","paired","polarity","net","net.name","hasNet","hasnet"],
    side:["side","layer","layer.name"],
    signallayer:["signalLayer","signallayer","layer","layer.name"],
    innerlayer:["innerLayer","innerlayer","layer","layer.name"],
    outerlayer:["outerLayer","outerlayer","layer","layer.name"],
    multilayer:["multilayer","layer","layer.name"],
    pin:["pin","pin.number"],
    "pin.number":["pin","pin.number"],
    hole:["holeDiameter","hole","drill","holeSize"],
    drill:["holeDiameter","hole","drill","holeSize"],
    holesize:["holeDiameter","hole","drill","holeSize"],
    holediameter:["holeDiameter","hole","drill","holeSize"],
    rotation:["rotation","angle"],
    angle:["rotation","angle"],
    qty:["qty","quantity"],
    quantity:["qty","quantity"]
  };
  const fieldAllowGroups = {
    __proto__:null,
    net:["net","net.name"],
    "net.name":["net","net.name"],
    hasnet:["hasNet","hasnet","net","net.name"],
    signal:["signal","signal.name"],
    "signal.name":["signal","signal.name"],
    paired:["paired","signal","signal.name"],
    polarity:["polarity","signal","signal.name"]
  };
  function fieldAllowed(authority, key) {
    if (!authority) return true;
    const fk = folded(key), list = authority.fields || authority.allowedFields;
    if (list) {
      const allowKeys = fieldAllowGroups[fk] || fieldDenyGroups[fk];
      const ok = member(list, key) || (allowKeys ? allowKeys.some(k => member(list, k)) : false);
      if (!ok) return false;
      // Signal fields derive from net membership, as fieldDenyGroups says: an allowlist must also grant the net.
      if (signalFields.has(fk) || fk === "signal") {
        if (!["net","net.name"].some(k => member(list, k))) return false;
      }
    }
    if (authority.canReadField) {
      const denyKeys = fieldDenyGroups[fk];
      if (!authority.canReadField(key)) return false;
      if (fk !== key && !authority.canReadField(fk)) return false;
      if (denyKeys && !denyKeys.every(k => authority.canReadField(k))) return false;
    }
    return true;
  }
  const texts = new Set(("kind name text designator component.designator net.name footprint layer side pin.number signal polarity " +
    "package comment description component net layer.name sheet.name").split(" "));
  const booleans = new Set(["locked","plated","fitted","dnp","throughhole","smd","teardrop","keepout","hasnet","inpolygon"]);
  const signalFields = new Set(["signal.name","polarity","paired"]);
  const kindAliases = {__proto__:null,component:"part",powerport:"power",poly:"polygon"};
  const prefixFamilies = {__proto__:null,r:"resistor",c:"capacitor",l:"inductor"};
  const populationField = key => /^(dnp|fitted)$/i.test(key);
  const signalField = key => signalFields.has(folded(key));
  function instance(project, doc, instanceId) {
    const hierarchy = G.WaffleHierarchy;
    const tree = hierarchy?.instancesCached?.(project) ?? hierarchy?.instances(project);
    return tree?.instances.find(i => i.id === instanceId && i.doc.id === doc?.id);
  }
  const call = (fn, args, fallback) => {
    const result = fn?.(...args);
    return result === undefined ? fallback() : result;
  };
  function kind(row) {
    const src = row.item || row;
    if (src?.kind === "textframe" && G.Waffle?.isRichTextFrame?.(src)) {
      const nk = G.Waffle.notebookItemKind?.(src);
      return nk === "widget" ? "widget" : nk === "calculation" ? "calculation" : "note";
    }
    const v = folded(row.kind || row.item?.kind);
    if (row.sub && !v) return row.docKind === "schematic" ? "pin" : "pad";
    return kindAliases[v] || v;
  }
  function placedKind(doc, item) {
    if (doc.kind === "pcb") {
      if (item.keepout || /keep-?out/i.test(item.layer || "")) return "keepout";
      if (item.kind === "graphic") {
        if (item.fill && item.fillRect) return "fill";
        if (item.fill) return "region";
        return item.arc ? "arc" : "line";
      }
      if (item.kind === "track" && item.arc) return "arc";
    }
    return kind(item);
  }
  const terminalId = (owner,pin,number,occurrence) => G.Waffle.terminalId(owner,pin,number,occurrence);
  function subject(doc, item, context, kind = placedKind(doc, item)) {
    const row = {docId:doc.id, docKind:doc.kind, instanceId:context.instanceId,
      item, definition:context.defs.get(item.def), id:item.id, kind};
    const component = kind === "part" ? context.occurrence?.designator?.(item) : undefined;
    if (component) row.component = component;
    return row;
  }
  function terminalSubjects(part) {
    const {item, definition, docKind} = part;
    if (!definition || !G.Waffle?.pins) return [];
    const board = docKind === "pcb", rows = [], counts = new Map();
    const pins = G.Waffle.pins(item, definition, docKind);
    for (let slot = 0; slot < pins.length; slot++) {
      const pin = pins[slot];
      if (pin.hidden && !board) continue;
      const number = String(pin.number ?? ""), occurrence = counts.get(number) || 0;
      counts.set(number, occurrence + 1);
      // A flipped part already references a mirrored definition. Its explicit pad
      // layers are physical board layers, including lands opposite the mounted side.
      const layer = board ? pin.layer || (pin.drill > 0 ? "Multi" : item.layer || "Top") : undefined;
      rows.push({...pin, ...part, item:pin, part:item, sub:true, kind:board ? "pad" : "pin",
        ...(board ? {padIndex:slot, padId:pin.id} : {}),
        id:terminalId(item.id,pin,number,occurrence), ownerId:item.id, pin:number,
        component:part.component ?? item.ref, net:own(item.pinNets,number) ? item.pinNets[number] : pin.net, layer});
    }
    return rows;
  }
  function netNames(doc,item,ctx) {
    if (doc.kind === "pcb" && !item.net && !item.pinNets) return [];
    const names = new Set([ctx.netName({item,kind:item.kind}),...Object.values(item.pinNets || {})]);
    if (item.kind === "part") for (const terminal of terminalSubjects(subject(doc,item,ctx,"part")))
      names.add(ctx.netName(terminal));
    return [...names].filter(name=>typeof name === "string" && name);
  }
  function netSubject(doc,name,instanceId) {
    return {kind:"net",id:"net/"+name,name,net:name,docId:doc.id,instanceId};
  }
  // One placed owner, shared by the Filter scan and the query index.
  // Net names stay exactly as netNames returns them, so case remains distinct.
  function* projectOwner(doc, item, ctx, accept) {
    if (accept.nets) {
      yield* netNames(doc, item, ctx);
      return;
    }
    const row = subject(doc, item, ctx);
    if (accept.parent && !G.Waffle?.isImplicitWire?.(item)) yield row;
    if (accept.terminals && row.kind === "part") yield* terminalSubjects(row);
  }
  function family(row,defs) {
    if (["resistor","capacitor","inductor","led"].includes(kind(row))) return kind(row);
    const part = row.item || row, definition = row.definition || defs?.get(part.def);
    const type = folded(part.generic?.family || definition?.generic?.family || definition?.genericPart?.family);
    return type || prefixFamilies[folded(definition?.prefix || String(part.ref || row.component || "").replace(/[\d?].*$/,""))] || null;
  }
  const copper = l => { const i = WaffleLayers.index(l); return i < 0 ? null : i; };
  function layerRange(row) {
    if (row.span) return row.span;
    const item=row.item || row;
    if(kind(row)==="via") {
      const a=copper(item.fromLayer),b=copper(item.toLayer);
      return a==null || b==null ? [0,127] : [Math.min(a,b),Math.max(a,b)];
    }
    return (row.layer || item.layer)==="Multi" || kind(row)==="pad" && (row.drill || item.drill)>0 ? [0,127] : null;
  }
  function raw(row,key,doc,defs) {
    const item = row.item || row, part = row.part || item, def = row.definition || defs?.get(part.def);
    switch (folded(key)) {
      case "kind": return kind(row);
      case "layer": case "layer.name": return row.layer ?? item.layer ?? (["track","part"].includes(kind(row)) ? "Top" : kind(row)==="via" ? "Multi" : undefined);
      case "net": case "net.name": return kind(row) === "net" ? row.name : row.net && typeof row.net === "object" ? row.net.name : row.net ?? item.net;
      case "component": case "component.designator": case "designator": case "ref": return row.component && typeof row.component === "object" ? row.component.ref : row.component ?? part.ref ?? row.designator ?? item.designator;
      case "sheet": return row.docId ?? row.sheet ?? doc?.id;
      case "sheet.name": return row.sheetName ?? doc?.name;
      case "side": {
        if (own(row,"side")) return row.side;
        if (own(item,"side")) return item.side;
        if ((doc?.kind ?? row.docKind) !== "pcb") return undefined;
        const k = kind(row);
        if (k === "part") return (row.layer ?? item.layer) === "Bottom" ? "Bottom" : "Top";
        const l = raw(row,"layer",doc,defs);
        return ["Top","Silk","Top mask","Top paste"].includes(l) ? "Top" :
          ["Bottom","Bottom silk","Bottom mask","Bottom paste"].includes(l) ? "Bottom" :
          l === "Multi" ? "Multi" : undefined;
      }
      case "pin.number": return row.pin ?? row.number ?? item.number;
      case "hole": case "holesize": case "holediameter": case "drill": return row.drill ?? item.drill ?? (["pad","via"].includes(kind(row)) ? 0 : undefined);
      case "throughhole": return ["pad","via"].includes(kind(row)) ? (row.drill > 0 || item.drill > 0) : row.drill != null ? row.drill > 0 : item.drill != null ? item.drill > 0 : null;
      case "smd": return kind(row) === "pad" ? !(row.drill > 0 || item.drill > 0) : null;
      case "hasnet": return !!raw(row,"net.name",doc,defs);
      case "inpolygon": return kind(row)==="polygon" || !!(row.polygonId || row.polygon || item.polygonId || item.polygon);
      case "teardrop": return row.teardrop ?? (item.teardrop===true || String(item.groupId || "").startsWith("teardrop:"));
      case "locked": return !!(row.locked ?? item.locked ?? row.part?.locked);
      case "fitted":
        if (row.fitted != null) return !!row.fitted;
        if (item.fitted != null) return !!item.fitted;
        if (row.dnp != null || item.dnp != null) return !(row.dnp ?? item.dnp);
        return kind(row) === "part" ? true : undefined;
      case "dnp":
        if (row.dnp != null) return !!row.dnp;
        if (item.dnp != null) return !!item.dnp;
        if (row.fitted != null || item.fitted != null) return !(row.fitted ?? item.fitted);
        return kind(row) === "part" ? false : undefined;
      case "diameter": {
        const d = row.diameter ?? item.diameter;
        if (d != null) return d;
        const k = kind(row);
        if (k === "pad" || k === "via") {
          const w = row.w ?? item.w ?? row.width ?? item.width, h = row.h ?? item.h ?? row.height ?? item.height;
          const m = Math.max(Number(w) || 0, Number(h) || 0);
          return m > 0 ? m : undefined;
        }
        return Number.isFinite(item.r) ? item.r * 2 : undefined;
      }
      case "width": return row.width ?? item.width ?? row.w ?? item.w;
      case "height": return row.height ?? item.height ?? row.h ?? item.h;
      case "length": {
        if (row.length != null || item.length != null) return row.length ?? item.length;
        const k = !row.sub && !row.item && doc ? placedKind(doc, row) : kind(row);
        if (!["track","arc","wire","bus","line"].includes(k) && !(k === "graphic" && !item.fill)) return undefined;
        const arc = item.arc && typeof item.arc === "object" ? item.arc : null;
        if (arc && Number.isFinite(arc.r) && Number.isFinite(arc.start) && Number.isFinite(arc.end)) {
          if (G.Waffle?.pathLength && Array.isArray(item.points) && item.points.length >= 2) return G.Waffle.pathLength(item);
          const d = (arc.ccw ? arc.end - arc.start : arc.start - arc.end) % 360;
          const sweep = (arc.ccw ? 1 : -1) * (d === 0 ? 360 : d < 0 ? d + 360 : d);
          return arc.r * Math.abs(sweep) * Math.PI / 180;
        }
        if (Number.isFinite(item.r) && Number.isFinite(item.start) && (Number.isFinite(item.end) || Number.isFinite(item.sweep))) {
          const sweep = Number.isFinite(item.sweep) ? item.sweep : (() => { const d = (item.ccw ? item.end - item.start : item.start - item.end) % 360; return d === 0 ? 360 : d < 0 ? d + 360 : d; })();
          return item.r * Math.abs(sweep) * Math.PI / 180;
        }
        if (G.WafflePackedBoard.pointCount(item) >= 2) {
          if (G.Waffle?.pathLength) return G.Waffle.pathLength(item);
          let total = 0;
          for (let i = 1; i < item.points.length; i++) total += Math.hypot(item.points[i][0] - item.points[i - 1][0], item.points[i][1] - item.points[i - 1][1]);
          if (item.closed) total += Math.hypot(item.points[0][0] - item.points.at(-1)[0], item.points[0][1] - item.points.at(-1)[1]);
          return total;
        }
        if (Number.isFinite(item.x1) && Number.isFinite(item.y1) && Number.isFinite(item.x2) && Number.isFinite(item.y2))
          return Math.hypot(item.x2 - item.x1, item.y2 - item.y1);
        return undefined;
      }
      case "signallayer": case "innerlayer": case "outerlayer": case "multilayer": {
        const layer=raw(row,"layer",doc,defs),index=copper(layer),interval=layerRange(row) || (index==null ? null : [index,index]);
        if(!interval)return false;
        if(folded(key)==="signallayer")return true;
        const [a,b]=interval;
        return folded(key)==="multilayer" ? a!==b : a===b && (folded(key)==="innerlayer" ? a>0 && a<127 : a===0 || a===127);
      }
      case "footprint": return row.footprint ?? def?.footprint?.name;
      case "x": return row.at?.[0] ?? row.x ?? item.x;
      case "y": return row.at?.[1] ?? row.y ?? item.y;
      case "x1": case "y1": case "x2": case "y2": return row[key] ?? item[key] ?? item.points?.at(folded(key)[1] === "1" ? 0 : -1)?.[folded(key)[0] === "x" ? 0 : 1];
      // A part's pad: its world angle as the board draws it (WaffleResolvedLand), with width and height its own size, as Altium reports a pad.
      case "rotation": return row.sub && row.docKind === "pcb" ? (G.WaffleResolvedLand.place(item, row.part).angle % 360 + 360) % 360 : row.rotation ?? row.angle ?? item.angle;
      case "description": return row.description ?? item.description ?? def?.description;
      case "comment": return row.comment ?? item.comment ?? item.value;
      case "name": return row.name ?? item.name ?? item.text ?? row.pin;
      case "pincount": return kind(row) === "part" ?
        (doc?.kind === "pcb" ? def?.footprint?.pads : def?.symbol?.pins || def?.pins)?.length : undefined;
      case "plated": return kind(row) === "pad" ? item.plated !== false : item.plated;
    }
    if (own(row,key)) return row[key];
    if (own(item,key)) return item[key];
    return own(item.parameters,key) ? item.parameters[key] : own(def?.parameters,key) ? def.parameters[key] : undefined;
  }
  function context(project, doc, opts = {}) {
    const authority=opts.authority;
    const projectAllowed=()=>!authority || !(authority.revoked || authority.readProject===false || authority.projectId && authority.projectId!==project?.id);
    const canReadDoc=id=>projectAllowed() && (!id || member(authority?.documentIds,id) && (authority?.canReadDocument?.(id) ?? true));
    const canReadItem=(id,owner)=>!id || (authority?.canReadItem?.(id,owner) ?? true);
    const canReadField=key=>projectAllowed() && fieldAllowed(authority,key);
    const defs = opts.defs || new Map((projectAllowed() ? project?.library || [] : []).map(d => [d.id,d]));
    const docs = project?.documents || (doc ? [doc] : []);
    const board = doc?.kind === "pcb" && canReadDoc(doc.id) ? doc : docs.find(d => canReadDoc(d.id) && d.kind === "pcb");
    const occurrence = opts.occurrence ?? (project && opts.instanceId ? instance(project,doc,opts.instanceId) : undefined);
    let signals, netClasses, netClassSets, rawNetClassSets, diffPairByNet, diffPairClassSets, signalNets, roomIndex, componentClasses, paths, schematicNets, geometry=opts.geometry;
    const unrestricted = !(authority?.documentIds || authority?.canReadDocument || authority?.canReadItem);
    const derivedNets = doc?.kind === "schematic" && unrestricted;
    const population = opts.population || {};
    function netName(row) {
      const fallback = raw(row,"net.name",doc,defs);
      if (!derivedNets || row.kind === "net") return fallback;
      const item = row.item || row;
      if (row.kind !== "pin" && item.kind !== "wire" && item.kind !== "junction" && !G.Waffle.isNetTag(item)) return fallback;
      // The compiled names (WaffleHierarchy.sheetNets), as the List, the tooltip and the board read them: the occurrence's.
      if (schematicNets === undefined) schematicNets = (G.WaffleHierarchy ? G.WaffleHierarchy.sheetNets(project,doc,defs,undefined,occurrence?.id) : G.Waffle?.sheetNets?.(project,doc,defs)) ?? null;
      return (row.kind === "pin" ? schematicNets?.byPin.get(row.ownerId+"/"+row.pin) : G.Waffle.itemNet(doc,item,() => schematicNets)) || fallback;
    }
    function classMembers(name) {
      const members = signalEnv()?.classes?.get(name);
      if (members != null || !board) return members;
      netClasses ??= G.WaffleRules?.netClasses?.(board,{project}) ?? board.rules?.netClasses ?? {};
      if (!own(netClasses,name)) return undefined;
      const v = netClasses[name];
      if (!Array.isArray(v)) return v;
      netClassSets ??= new Map();
      let set = netClassSets.get(name);
      if (!set) netClassSets.set(name, set = new Set(v));
      return set;
    }
    function ruleSet(cache, table, name) {
      if (!own(table, name)) return null;
      let set = cache.get(name);
      if (set !== undefined) return set;
      const v = table[name];
      set = v instanceof Set ? v : Array.isArray(v) ? new Set(v) : null;
      cache.set(name, set);
      return set;
    }
    function roomByNameOrId(name, id) {
      const rooms = doc?.rooms;
      if (!Array.isArray(rooms) || !rooms.length) return null;
      if (rooms.length <= 8) return rooms.find(r => r && (r.name === name || (id !== undefined && r.id === id))) || null;
      if (!roomIndex || roomIndex.src !== rooms || roomIndex.len !== rooms.length) {
        const byName = new Map(), byId = new Map();
        for (let i = 0; i < rooms.length; i++) {
          const r = rooms[i];
          if (!r) continue;
          if (r.name !== undefined && !byName.has(r.name)) byName.set(r.name, [i, r]);
          if (r.id !== undefined && !byId.has(r.id)) byId.set(r.id, [i, r]);
        }
        roomIndex = {src: rooms, len: rooms.length, byName, byId};
      }
      const a = roomIndex.byName.get(name), b = id !== undefined ? roomIndex.byId.get(id) : undefined;
      return a && b ? (a[0] <= b[0] ? a[1] : b[1]) : (a || b)?.[1] || null;
    }
    function legacyDiffPair(net) {
      if (!net || !board?.rules?.diffPairs) return undefined;
      if (!diffPairByNet) {
        diffPairByNet = new Map();
        for (const p of board.rules.diffPairs) {
          if (!p) continue;
          if (p.positive && !diffPairByNet.has(p.positive)) diffPairByNet.set(p.positive, p.name);
          if (p.negative && !diffPairByNet.has(p.negative)) diffPairByNet.set(p.negative, p.name);
        }
      }
      return diffPairByNet.get(net);
    }
    function geometryFor() {
      if (geometry===undefined && canReadDoc(doc?.id) && doc?.kind==="pcb") {
        const api=G.WaffleDesignQueryGeometry;
        const scoped = authority?.canReadItem ? {...opts,allows:ref => canReadItem(ref.ownerId ?? ref.objectId ?? ref.itemId ?? ref.part?.id ?? ref.parent?.id ?? ref.id,ref.docId ?? doc.id) &&
          (opts.allows?.(ref) ?? true)} : opts;
        geometry=project && api?.context ? api.context(project,doc,scoped) : api?.create?.({doc,defs,
          revision:typeof opts.revision==="function" ? opts.revision : ()=>opts.revision,
          occurrence:opts.instanceId,allows:opts.allows,journal:opts.store || G.WaffleJournal});
      }
      return geometry;
    }
    const signalEnv = () => signals === undefined ? (signals = G.WaffleSignals?.scopeEnv?.(board, project, opts.store ? {store: opts.store} : undefined) || null) : signals;
    function pathGroups() {
      if (paths) return paths;
      const store = G.WaffleSignals?.xsView?.(board,project,opts.store?{store:opts.store}:undefined) || board?.lengthTuning || {};
      let components = null;
      const nets = new Map(), classes = new Map(Object.entries(store.xSignalClasses || {}).map(([k,v])=>[k,new Set(v)]));
      for (const x of store.xSignals || []) {
        const members = x.nets?.length ? x.nets : [x.from,x.to].map(p=>{
          if (!components) { components = new Map(); for (const i of board?.items || []) if (i.kind === "part") components.set(i.ref, i); }
          const comp = components.get(p?.ref);
          return own(comp?.pinNets,p?.pin) ? comp.pinNets[p.pin] : undefined;
        });
        nets.set(x.name,new Set(members.filter(Boolean)));
        if (x.class) { if (!classes.has(x.class)) classes.set(x.class,new Set()); classes.get(x.class).add(x.name); }
      }
      const classNets = new Map();
      for (const [c, members] of classes) {
        const set = new Set();
        for (const m of members) for (const net of nets.get(m) || []) set.add(net);
        classNets.set(c, set);
      }
      return paths = {nets,classes,classNets};
    }
    function resolveRef(input) {
      const denied={diagnostic:{code:"denied",message:"The requested reference is unavailable.",span:input.span}};
      if (!canReadDoc(doc?.id) || !canReadDoc(input.binding?.target?.docId) ||
          !canReadItem(input.binding?.target?.itemId,input.binding?.target?.docId ?? doc?.id)) return denied;
      return call(opts.resolveRef,[input],() => {
        const {name,binding,family:role} = input;
        const t = binding?.target;
        const result = (record, label, extra = {}) => ({target:{...t,...extra,name:label || name,...(record ? {object:record,id:record.id} : {})}});
        const issue = (code,message) => ({diagnostic:{code,message,span:input.span}});
        if (opts.authority?.revoked || opts.authority?.readProject === false ||
            doc && opts.authority?.canReadDocument && !opts.authority.canReadDocument(doc.id))
          return issue("denied","The requested reference is unavailable.");
        if (binding && (!t || t.detached || t.needsRebind)) return issue("broken-reference","Rebind “" + name + "” to its intended object.");
        if (t?.projectId && project?.id && t.projectId !== project.id) return issue("broken-reference","The reference belongs to another project.");
        if (role === "anchor" && geometryFor()?.resolveRef) {
          const located = geometryFor().resolveRef(input);
          if (located !== undefined) return located;
        }
        if (t) {
          const owner = t.docId ? docs.find(d => d.id === t.docId) : doc;
          if (t.docId && !owner) return issue("broken-reference","The bound document is unavailable.");
          if (t.scope === "sheet") return result(owner,owner?.name,{docId:owner?.id});
          if (t.scope === "item" || t.scope === "terminal") {
            const object = owner?.items?.find(i => i.id === t.itemId);
            return object ? result(object, object.ref || object.name || object.text,{docId:owner.id}) : issue("broken-reference","The bound object was deleted.");
          }
          const records = [...(project?.signals?.signals || []), ...(project?.signals?.tags || []), ...(project?.rules?.list || [])];
          const object = records.find(r => r.id === (t.signalId || t.entityId));
          if (t.scope === "project") return result(project,project?.name);
          return object ? result(object,object.name) : issue("broken-reference","The bound design identity is unavailable.");
        }
        if (role === "anchor" || role === "sheet") {
          const matches = [];
          if (role === "sheet") {
            for (const d of docs) if (canReadDoc(d.id) && (d.id === name || d.name === name)) matches.push([d,d]);
          } else {
            // The journal's index of the document's items finds an id, a designator or a name without
            // reading the list. An occurrence renames its parts, and a journal that cannot be read has
            // no index: the list is read then.
            const index = doc && project && !occurrence?.designator && canReadDoc(doc.id) ? (opts.store || G.WaffleJournal)?.documentItems?.(doc,project) : null;
            if (index?.named) {
              const found = new Set(index.named.get(name));
              if (index.byId.has(name)) found.add(name);
              for (const id of found) { const item = index.byId.get(id); if (item && canReadItem(item.id,doc.id)) matches.push([item,doc]); }
            } else for (const d of doc ? [doc] : docs) if(canReadDoc(d.id)) for (const item of d.items || []) {
              if (!canReadItem(item.id,d.id)) continue;
              const ref = item.kind === "part" ? occurrence?.designator?.(item) ?? item.ref : item.ref;
              if (item.id === name || ref === name || item.name === name) matches.push([item,d]);
            }
          }
          if (matches.length !== 1) return issue(matches.length ? "ambiguous-reference" : "broken-reference",
            matches.length ? "Choose the document and instance for “" + name + "”." : "Could not find “" + name + "”.");
          const [object, owner] = matches[0];
          const ref = role === "anchor" && object.kind === "part" ? occurrence?.designator?.(object) : null;
          return result(object,ref || object.ref || object.name || name,{docId:owner.id,...(ref ? {instanceId:occurrence.id} : {})});
        }
        if(role==="signal" || role==="tag") {
          const candidates=(role==="signal" ? project?.signals?.signals : project?.signals?.tags) || [];
          const found=candidates.filter(r=>r.name===name || r.id===name);
          if(found.length>1)return issue("ambiguous-reference","Choose one matching design identity.");
          if(found.length) return result(found[0],found[0].name,role==="signal" ? {signalId:found[0].id} : {entityId:found[0].id});
        }
        return {target:{name:role === "layer" ? WaffleLayers.keyed(name) : name}};
      });
    }
    function relation(row,role,target) {
      return call(opts.relation,[row,role,target],() => {
        const name = target.name, net = netName(row), ref = raw(row,"component.designator",doc,defs);
        if (role === "sheet") return raw(row,"sheet",doc,defs) === (target.docId || target.id || name);
        if (role === "net") return net === name;
        if (role === "component") return ref === name;
        if (role === "layer") {
          const idx = copper(name), span = layerRange(row), l = row.layer ?? row.item?.layer ?? (["track","part"].includes(kind(row)) ? "Top" : null);
          return idx != null && span ? span[0] <= idx && idx <= span[1] : idx != null && l === "Multi" || l === name;
        }
        if (role === "pad" || role === "pin") {
          const pin = row.pin ?? row.number ?? row.item?.number;
          return pin != null && String(pin) === String(name);
        }
        if (role === "polygon") return kind(row) === "polygon" && (row.name ?? row.polygon) === name;
        if (role === "room") {
          if (row.room === name || row.rooms?.includes(name)) return true;
          const room = roomByNameOrId(name, target.id);
          if (!room || !G.WaffleRooms?.inside) return false;
          const b = row.box, points = b ? [[b[0],b[1]],[b[2],b[1]],[b[2],b[3]],[b[0],b[3]]] : [row.at || [row.x,row.y]];
          return points.every(p => p.every(Number.isFinite) && G.WaffleRooms.inside(room,p));
        }
        const s = board && signalEnv();
        if (role === "componentclass") {
          componentClasses ||= G.WaffleComponentClasses?.map?.(board,project,opts.store ? {store:opts.store} : undefined) || new Map();
          return componentClasses.get(name)?.has(ref) ?? (name === "All Components" && !!ref);
        }
        if (role === "netclass") {
          const c = classMembers(name);
          return c ? (c.has?.(net) ?? c.includes(net)) : name === "All Nets" && !!net;
        }
        const pair = row.pair || s?.pairOfNet?.get(net)?.name || legacyDiffPair(net);
        if (role === "diffpair") return pair === name || s?.signalOf?.(net)?.kind === "diff" && s.signalOf(net).name === name;
        if (role === "diffpairclass") {
          const pc = s?.pairClasses?.get(name);
          if (pc) return pc.has(pair);
          return !!ruleSet(diffPairClassSets ??= new Map(), board?.rules?.diffPairClasses, name)?.has(pair);
        }
        if (role === "signal") {
          if (!s) return pair === name || !!pathGroups().nets.get(name)?.has(net);
          signalNets ??= new Map();
          let sn = signalNets.get(name);
          if (sn === undefined) signalNets.set(name, sn = s.netsOfSignal?.(name) || null);
          return !!sn?.has(net);
        }
        if (role === "tag" && s) return !!s.hasTag?.(net,name);
        if (role === "xsignal") return row.xSignal != null ? row.xSignal === name : !!pathGroups().nets.get(name)?.has(net);
        if (role === "xsignalclass" || role === "tag") {
          if (role === "tag" && (ruleSet(rawNetClassSets ??= new Map(), board?.rules?.netClasses, name)?.has(net) ||
              ruleSet(diffPairClassSets ??= new Map(), board?.rules?.diffPairClasses, name)?.has(pair))) return true;
          const xs = pathGroups(), members = xs.classes.get(name);
          if (!members) return false;
          if (row.xSignal != null) return members.has(row.xSignal);
          return !!xs.classNets.get(name)?.has(net);
        }
        return null;
      });
    }
    function describeField(k, key) {
      if (!canReadDoc(doc?.id) || !canReadField(key)) return {type:"unavailable",diagnostic:{code:"denied",message:"The requested field is unavailable."}};
      return call(opts.describeField,[k,key],() => {
        const name = folded(key), shared = G.WaffleQueryFields?.describe?.(project,{kind:k,field:key,partType:k,doc,
          definitionId:opts.definitionId,definitions:opts.definitions || (opts.authority ? undefined : project?.library)});
        if (shared && !["undeclared","unknown"].includes(shared.type)) return shared;
        if (name === "sheet") return {type:"reference",key, family:"sheet"};
        if (texts.has(name)) return {type:"text",key};
        if (booleans.has(name)) return {type:"boolean",key};
        return shared || null;
      });
    }
    function fieldValue(row, key, declaration, options) {
      if (!canReadDoc(row.docId || doc?.id) || !canReadField(key)) return null;
      const read=opts.fieldValue, projected=read?.(row,key,declaration,options);
      if(projected!==undefined)return projected;
      if (unrestricted && populationField(key) && kind(row)==="part" && project?.documents && G.Waffle?.partParameters) {
        const item = row.item || row, P = G.Waffle.partParameters;
        const dnp = opts.bomDnp ? opts.bomDnp.has(item.id) :
          (population.excluded ??= P.notFittedParts(project,defs))(item);
        const value = folded(key)==="dnp" ? dnp : !dnp;
        return options?.rawText ? String(value) : value;
      }
      if (derivedNets) {
        const name = folded(key);
        if (name === "net" || name === "net.name") return netName(row);
        if (name === "hasnet") return !!netName(row);
      }
      if(signalField(key)) {
        if(own(row,key))return row[key];
        const net=netName(row),s=board && signalEnv(),signal=net && s?.signalOf?.(net);
        const pair=net && (s?.pairOfNet?.get(net) || board?.rules?.diffPairs?.find(p=>p.positive===net || p.negative===net));
        if(folded(key)==="paired")return !!(row.pair || pair || signal?.kind==="diff");
        if(folded(key)==="signal.name")return signal?.name ?? pair?.name ?? row.pair ?? null;
        const sign=signal?.polarity ?? (pair && pair.positive===net ? 1 : pair && pair.negative===net ? -1 : null);
        return sign===1 ? "+" : sign===-1 ? "-" : signal ? "" : null;
      }
      if(!options?.rawText && declaration?.source==="builtin" && declaration.type==="quantity") {
        const n=raw(row,key,doc,defs);
        if(typeof n==="number" && Number.isFinite(n))return n;
      }
      if (!options?.rawText && declaration?.id==="length" && kind(row)==="net" && row.length==null) {
        if (!board || !G.WaffleLength?.netLength) return null;
        const measurement=G.WaffleLength.netLength(board,defs,row.net || row.name,{project,revision:opts.revision});
        return measurement && !measurement.unrouted && Number.isFinite(measurement.length) ? {value:measurement.length,unit:"mm"} : null;
      }
      const numeric = options?.rawText || ["quantity","polymorphic","undeclared","number"].includes(declaration?.type);
      if (numeric && G.WaffleQueryFields?.fieldValue) {
        const part = row.part || row.item || row, definition = row.definition || defs.get(part.def);
        const out = G.WaffleQueryFields.fieldValue({...row,item:part,definition,partType:family(row,defs),project,doc},key,declaration,options);
        if (out !== undefined) return out;
      }
      const direct = raw(row,key,doc,defs);
      if (options?.rawText && direct != null && typeof direct !== "string") return typeof direct === "object" ? null : String(direct);
      return direct;
    }
    function scalarField(name,span,binding) {
      const target=binding?.target, key=target?.field || name.slice(name.lastIndexOf(".")+1);
      if (!canReadDoc(doc?.id) || !canReadDoc(target?.docId) || !canReadField(key) ||
          authority?.canReadItem && (!target?.itemId || !canReadItem(target.itemId,target.docId ?? doc?.id)))
        return {diagnostic:{code:"denied",message:"The requested input is unavailable.",span}};
      if (binding && (!target || target.detached || target.needsRebind || target.projectId && target.projectId!==project?.id))
        return {diagnostic:{code:"broken-reference",message:"Rebind the deleted scalar input.",span}};
      const scoped=authority && project ? {...project,documents:docs.filter(d=>canReadDoc(d.id))} : project;
      const r=scoped && G.WaffleNoteFields?.resolve(scoped,doc,name,target,{instanceId:opts.instanceId,describeField:G.WaffleQueryFields?.describe});
      if(!r || r.broken || r.raw==null) return {diagnostic:{code:r?.code==="ambiguous" ? "ambiguous-reference" : "broken-reference",message:"The referenced design field is unavailable.",span}};
      const unit=r.declaration?.unit || r.authoredUnit || r.defaultUnit;
      const quantity=G.WaffleCalculationCore.parseBoundValue(r.raw,{unit:unit || "",fieldUnit:unit || undefined,sourceId:r.sourceId});
      return quantity.ok ? {quantity,target:r.binding,id:r.sourceId} : {diagnostic:{...quantity.diagnostic,span}};
    }
    function posting(term) {
      if (opts.relation || opts.fieldValue) return null;
      const name=term.target.name;
      if(term.family==="net")return derivedNets ? null : {key:"net.name",values:[name]};
      if(term.family==="component")return {key:"component.designator",values:[name]};
      if(term.family==="netclass") {
        const members=classMembers(name);
        if(members && !derivedNets)return {key:"net.name",values:members};
      }
      return null;
    }
    return {...opts,project,doc,defs,occurrence,get geometry(){return geometryFor();},domain:opts.domain || doc?.kind || "project",
      resolveRef,relation,describeField,fieldValue,posting,scalarField,canReadDoc,canReadItem,canReadField,projectAllowed,netName,derivedNets,__nativeContext:true,
      customProviders:!!(opts.resolveRef || opts.relation || opts.fieldValue || opts.describeField || opts.ruleValue || opts.geometry),
      customFieldProjection:!!(opts.fieldValue || opts.describeField),customRelationProjection:!!opts.relation,hasGeometryProvider:!!opts.geometry,
      // The box of what is drawn through points, which has no place of its own.
      extent:row => { const item=row.item || row; return item.points?.length ? G.Waffle.bounds(G.Waffle.itemPoints(item,defs?.get?.(item.def),doc?.kind)) : null; },
      kindOf:row => doc && !row.sub && !row.item ? placedKind(doc,row) : kind(row),partType:row => family(row,defs)};
  }
  return Object.freeze({context,kind,placedKind,subject,terminalSubjects,terminalId,netNames,netSubject,projectOwner,raw,copper,layerRange,partType:family,instance,signalField,populationField,fieldAllowed});
})();
