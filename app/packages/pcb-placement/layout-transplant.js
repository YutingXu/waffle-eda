"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Cross-project Layout Block Extraction and Transplant (eval-kit copy workflow).
//
// Extracts a self-contained layout block from a source project (native Waffle or
// in-memory imported Altium/KiCad/Eagle/EasyEDA eval kit) — footprints, relative
// placements/rotations/sides, tracks/arcs, thermal & stitching vias, local copper
// pours & cutouts, keepouts, regions, pads, local design rules, source stack-up,
// and optional schematic sub-circuit — and transplants it onto a target board with:
//   - component remapping (bind to existing ECO-placed footprints OR instantiate new)
//   - net remapping (explicit net_map + pad-inferred nets + isolated prefixing)
//   - exact 2D transform (at [x,y], rotation in degrees, side Top/Bottom mirror)
//   - locked room & locked copper/footprints (respected by autoplace & autorouter)
//   - explicit source -> target layer mapping (e.g. 4-layer Inner 1 -> 2-layer Bottom)
//   - automatic polygon repour
//   - automatic post-transplant verification (stack-up & impedance delta, copper
//     weight & IPC-2152 current capacity, and scoped DRC).
//
// Pure and DOM-free: runs identically in the editor, Node, and headless MCP.
globalThis.WaffleLayoutTransplant = (() => {
  const A = () => globalThis.Waffle || fail("Waffle model is not loaded.");
  const P = () => globalThis.WafflePlacement || fail("The placement module is not loaded.");
  const R = () => globalThis.WaffleRooms || fail("The rooms module is not loaded.");
  const ST = () => globalThis.WaffleStackup || null;
  const PCB_TYPES = new Set(["part", "track", "via", "pad", "polygon", "graphic", "label"]);
  const COPPER_KINDS = new Set(["track", "via", "polygon", "pad"]);
  const COPPER_LAYER = /^(Top|Bottom|Inner ([1-9]\d?|1[01]\d|12[0-6]))$/;
  const OZ_MM = 0.035;
  const EPS = 1e-6;

  function fail(message) { throw Error(message); }
  const round = (v, d = 4) => typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d + 0 : v;
  const normAngle = a => { const v = ((Math.round((a || 0) * 1e6) / 1e6) % 360 + 360) % 360; return v === 0 ? 0 : v; };
  const finite = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e8;
  const finitePt = p => Array.isArray(p) && p.length === 2 && finite(p[0]) && finite(p[1]);
  const natural = typeof Intl !== "undefined" ? new Intl.Collator("en", {numeric: true}).compare : (a, b) => a < b ? -1 : a > b ? 1 : 0;

  function boardFor(project, id) {
    const doc = id != null
      ? project.documents.find(d => d.id === id)
      : A().boardSelection(project, {}).board;
    if (!doc) fail(id != null ? "The project has no document " + id + " (document_id). list_documents lists the documents with their IDs." : "This project has no PCB layout.");
    if (doc.kind !== "pcb") fail("Choose a PCB document ID.");
    return doc;
  }

  function defsMap(project) {
    return new Map((project.library || []).map(d => [d.id, d]));
  }

  function boxOfPoints(pts) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts || []) {
      if (!finitePt(p)) continue;
      if (p[0] < x0) x0 = p[0];
      if (p[1] < y0) y0 = p[1];
      if (p[0] > x1) x1 = p[0];
      if (p[1] > y1) y1 = p[1];
    }
    return x0 === Infinity ? null : [x0, y0, x1, y1];
  }

  function boxOverlaps(a, b, tol = 0) {
    return a && b && a[2] >= b[0] - tol && a[0] <= b[2] + tol && a[3] >= b[1] - tol && a[1] <= b[3] + tol;
  }

  function boxWithin(inner, outer, tol = EPS) {
    return inner && outer && inner[0] >= outer[0] - tol && inner[1] >= outer[1] - tol &&
      inner[2] <= outer[2] + tol && inner[3] <= outer[3] + tol;
  }

  function itemBox(item, defs) {
    const pts = A().itemPoints(item, item.kind === "part" ? defs.get(item.def) : null, "pcb");
    if (pts?.length) return boxOfPoints(pts);
    if (finite(item.x) && finite(item.y)) {
      const r = (item.diameter || Math.max(item.w || 0, item.h || 0)) / 2;
      return [item.x - r, item.y - r, item.x + r, item.y + r];
    }
    return null;
  }

  function itemNets(item) {
    const nets = new Set();
    if (item.net) nets.add(item.net);
    if (item.pinNets) for (const n of Object.values(item.pinNets)) if (n) nets.add(n);
    return nets;
  }

  function isCopperLayer(layer) {
    return typeof layer === "string" && COPPER_LAYER.test(layer);
  }

  function stripSourceIds(item) {
    delete item.sourceRecord;
    delete item.altiumSourceId;
    delete item.altiumSourcePath;
    delete item.kicadSourceId;
    delete item.kicadPath;
    delete item.kicadPaths;
    delete item.kicadUuid;
    delete item.schSource;
    delete item.sourcePour;
    delete item.channel;
    delete item.channelGroup;
    delete item.sourceLink;
  }

  const cleanDef = (def, defs) => A().clone(A().pcbMirror.standalone(def, defs));

  // ------------------------------------------------------------------ stackup snapshot
  function captureStackup(doc, defs) {
    const S = ST();
    if (!S) {
      return {derived: true, thickness: 1.6, copperLayers: ["Top", "Bottom"], layers: [], drillPairs: [], impedanceProfiles: []};
    }
    const stack = S.get(doc, defs);
    let thickness = null;
    try { thickness = S.thickness(doc, defs); } catch {}
    const copper = stack.layers.filter(S.isCopper).map(l => ({
      key: l.key, name: l.name, type: l.type, thickness: round(l.thickness, 5), oz: round(l.thickness / OZ_MM, 3),
    }));
    return {
      derived: !!stack.derived,
      thickness: round(thickness, 4),
      copperLayers: copper.map(c => c.key),
      copper,
      layers: A().clone(stack.layers),
      drillPairs: A().clone(stack.drillPairs || []),
      impedanceProfiles: A().clone(stack.impedanceProfiles || []),
    };
  }

  // ------------------------------------------------------------------ rule extraction
  const QUERY_STR_RE = /("([^"\\]|\\.)*"|'([^'\\]|\\.)*')/g;

  function unquote(lit) {
    const q = lit[0], inner = lit.slice(1, -1);
    return inner.replace(/\\(.)/g, (_, ch) => ch);
  }
  function quoteAs(text, q) {
    return q + String(text).replace(/\\/g, "\\\\").replace(q === '"' ? /"/g : /'/g, "\\" + q) + q;
  }
  function remapLinks(items, idMap) {
    for (const item of items) {
      if (item.dimension) item.dimension = A().copiedDimension(item.dimension, idMap);
      if (!item.teardrop) continue;
      if (item.teardropTrack != null) {
        if (idMap.has(item.teardropTrack)) item.teardropTrack = idMap.get(item.teardropTrack);
        else delete item.teardropTrack;
      }
      if (item.teardropAnchor != null) {
        const a = String(item.teardropAnchor), k = a.search(/[:@]/), head = k < 0 ? a : a.slice(0, k);
        if (idMap.has(head)) item.teardropAnchor = idMap.get(head) + (k < 0 ? "" : a.slice(k));
        else delete item.teardropAnchor;
      }
    }
  }

  function literalContext(source, index) {
    const before = source.slice(Math.max(0, index - 80), index);
    if (/(?:component\.designator|component\.ref|part\.ref|\bin\s+component|InComponent\s*\()\s*(?:=|==|in\s*\([^)]*)?\s*$/i.test(before)) return "component";
    if (/(?:netclass\.name|\bin\s+class|InNetClass\s*\()\s*(?:=|==|in\s*\([^)]*)?\s*$/i.test(before)) return "class";
    if (/(?:layer\.name|\bon\s+layer|OnLayer\s*\()\s*(?:=|==|in\s*\([^)]*)?\s*$/i.test(before)) return "layer";
    if (/(?:net\.name|\bin\s+net|InNet\s*\()\s*(?:=|==|in\s*\([^)]*)?\s*$/i.test(before)) return "net";
    if (/(?:\bin\s+(?:differential\s+)?pair|InDifferentialPair\s*\()\s*(?:=|==|in\s*\([^)]*)?\s*$/i.test(before)) return "pair";
    return null;
  }
  const BARE_CLAUSE_RE = /\b(in\s+net|in\s+component|on\s+layer)\s+([A-Za-z_][A-Za-z0-9_.\-+/]*)(?=$|[\s),;])/gi;
  function remapQuerySource(source, netMap, compMap, layerMap) {
    if (typeof source !== "string") return source;
    let out = source.replace(QUERY_STR_RE, (lit, _a, _b, _c, offset) => {
      const ctx = literalContext(source, offset);
      const val = unquote(lit);
      if (ctx === "component" && compMap && Object.hasOwn(compMap, val)) return quoteAs(compMap[val], lit[0]);
      if (ctx === "net" && netMap && netMap.has(val)) return quoteAs(netMap.get(val), lit[0]);
      if (ctx === "layer" && layerMap && Object.hasOwn(layerMap, WaffleLayers.keyed(val))) return quoteAs(layerMap[WaffleLayers.keyed(val)], lit[0]);
      return lit;
    });
    // Also remap unquoted native Design Query clauses like `in net SW` or `in component U1`.
    out = out.replace(BARE_CLAUSE_RE, (whole, kw, ident) => {
      const k = kw.toLowerCase().replace(/\s+/g, " ");
      if (k === "in net" && netMap && netMap.has(ident)) {
        const next = netMap.get(ident);
        return kw + " " + (/^[A-Za-z_][A-Za-z0-9_]*$/.test(next) ? next : quoteAs(next, '"'));
      }
      if (k === "in component" && compMap && Object.hasOwn(compMap, ident)) {
        const next = compMap[ident];
        return kw + " " + (/^[A-Za-z_][A-Za-z0-9_]*$/.test(next) ? next : quoteAs(next, '"'));
      }
      if (k === "on layer" && layerMap && Object.hasOwn(layerMap, WaffleLayers.keyed(ident))) {
        const next = layerMap[WaffleLayers.keyed(ident)];
        return kw + " " + (/^[A-Za-z_][A-Za-z0-9_]*$/.test(next) ? next : quoteAs(next, '"'));
      }
      return whole;
    });
    return out;
  }

  function scopeReferencesBlock(scope, netSet, classSet, refSet, pairNames) {
    if (!scope || typeof scope !== "object") return false;
    if (scope.kind === "net") return netSet.has(scope.value);
    if (scope.kind === "netclass" || scope.kind === "netClass") return classSet.has(scope.value);
    if (scope.kind === "component") return refSet.has(scope.value);
    if (scope.kind === "diffpair" || scope.kind === "diffPair") return pairNames ? pairNames.has(scope.value) : false;
    if (typeof scope.source === "string") {
      let hit = false;
      scope.source.replace(QUERY_STR_RE, (lit, _a, _b, _c, offset) => {
        const ctx = literalContext(scope.source, offset);
        const val = unquote(lit);
        if (ctx === "component" && refSet.has(val)) hit = true;
        else if (ctx === "net" && netSet.has(val)) hit = true;
        else if (ctx === "class" && classSet.has(val)) hit = true;
        else if (ctx === "pair" && pairNames && pairNames.has(val)) hit = true;
        return lit;
      });
      if (!hit) {
        scope.source.replace(BARE_CLAUSE_RE, (whole, kw, ident) => {
          const k = kw.toLowerCase().replace(/\s+/g, " ");
          if (k === "in net" && netSet.has(ident)) hit = true;
          else if (k === "in component" && refSet.has(ident)) hit = true;
          return whole;
        });
      }
      return hit;
    }
    return false;
  }

  function extractLocalRules(project, doc, blockNets, blockRefs, stackup) {
    const out = {netClasses: {}, diffPairs: [], rules: [], signals: [], impedanceSpecs: []};
    const ruleBook = globalThis.WaffleRules?.effective?.(doc, project) || project.rules;
    const matchedClasses = new Set();
    const matchedPairs = new Set();
    if (ruleBook && typeof ruleBook === "object") {
      for (const [cls, members] of Object.entries(ruleBook.netClasses || {})) {
        const hit = (members || []).filter(n => blockNets.has(n));
        if (hit.length) {
          out.netClasses[cls] = hit;
          matchedClasses.add(cls);
        }
      }
      for (const dp of ruleBook.diffPairs || []) {
        if (blockNets.has(dp.positive) || blockNets.has(dp.negative)) {
          out.diffPairs.push(A().clone(dp));
          if (dp.name) matchedPairs.add(dp.name);
        }
      }
      const keepTypes = new Set([
        "clearance", "width", "viaStyle", "diffPairsRouting", "matchedLengths",
        "length", "matchedDelays", "relativeDelay", "currentCapacity", "routingLayers",
      ]);
      for (const r of ruleBook.list || []) {
        if (!r || r.enabled === false || !keepTypes.has(r.type)) continue;
        if (scopeReferencesBlock(r.scope, blockNets, matchedClasses, blockRefs, matchedPairs) ||
            scopeReferencesBlock(r.scope2, blockNets, matchedClasses, blockRefs, matchedPairs)) {
          out.rules.push(A().clone(r));
        }
      }
    }
    // Extract Waffle Signals & Tags impedance / diff-pair intent attached to block nets.
    const sigStore = project.signals && typeof project.signals === "object" ? project.signals : null;
    if (sigStore) {
      const tagMap = new Map((sigStore.tags || []).map(t => [t.name, t]));
      for (const sig of sigStore.signals || []) {
        const sigNets = [];
        if (Array.isArray(sig.nets)) sigNets.push(...sig.nets);
        if (Array.isArray(sig.legs)) for (const leg of sig.legs) if (Array.isArray(leg.nets)) sigNets.push(...leg.nets);
        const overlap = sigNets.filter(n => blockNets.has(n));
        if (!overlap.length) continue;
        out.signals.push(A().clone(sig));
        const tagImp = (sig.tags || []).map(name => tagMap.get(name)?.impedance).find(Boolean);
        const imp = sig.impedance || tagImp;
        if (imp) {
          for (const net of overlap) {
            out.impedanceSpecs.push({net, spec: imp, kind: sig.kind === "diff" ? "diff" : "se", source: "signal:" + sig.name});
          }
        }
      }
    }
    // Extract impedance specs from width / diffPairsRouting rules referencing stack-up impedance profiles.
    const profiles = new Map((stackup?.impedanceProfiles || []).map(p => [p.name, p]));
    for (const r of out.rules) {
      const prof = r.impedanceProfile ? profiles.get(r.impedanceProfile) : null;
      const target = prof?.target ?? r.target;
      if (target && (r.type === "width" || r.type === "diffPairsRouting")) {
        const sc = r.scope;
        const nets = sc?.kind === "net" ? [sc.value]
          : (sc?.kind === "netclass" || sc?.kind === "netClass") ? (out.netClasses[sc.value] || [])
          : (sc?.kind === "diffpair" || sc?.kind === "diffPair")
            ? out.diffPairs.filter(d => d.name === sc.value).flatMap(d => [d.positive, d.negative])
          : [...blockNets];
        for (const net of nets) {
          if (blockNets.has(net)) {
            out.impedanceSpecs.push({
              net,
              spec: {target, kind: (prof?.kind === "diff" || r.type === "diffPairsRouting") ? "diff" : "se", tolerance: prof?.tolerance ?? r.tolerance ?? 10},
              source: "rule:" + r.name,
            });
          }
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ schematic sub-circuit extraction
  // The symbols of the selected parts in every sheet instance (all units, one copy per channel of a repeated
  // sheet), with the circuitry on their pins: the wires of each group that touches a selected pin, trimmed to
  // those on a path between selected pins and net tags, and the junctions, net tags and No ERC markers on them.
  // Groups are joined by wires alone, so a group ends at its labels and ports. Every net tag takes the compiled
  // name of its net (WaffleHierarchy, as the board's nets are named), so two sheet-local labels that share a
  // name stay two nets when the instances sit side by side on one sheet.
  const SHEET_GAP = 25.4;
  const onWire = (p, w) => w.points.some((b, n) => n > 0 && A().nearSegment(p, w.points[n - 1], b) < 1e-4);
  const wirePadBox = w => {
    const b = boxOfPoints(w.points);
    return b ? [b[0] - 1e-3, b[1] - 1e-3, b[2] + 1e-3, b[3] + 1e-3] : null;
  };
  // The wires on a path between terminals: one that meets kept wires and terminals at a single point (a branch
  // off a T counts once) leads nowhere the block keeps. Spatial adjacency + queue-based peeling in O((W + T) log W).
  function pathWires(wires, terminals) {
    if (!wires.length) return [];
    const key = A().pointKey, links = new Map(wires.map(w => [w, []])), ends = new Map(wires.map(w => [w, []]));
    const boxes = new Map(), indexOf = new Map(), verts = new Map();
    for (let i = 0; i < wires.length; i++) {
      const w = wires[i];
      indexOf.set(w, i);
      boxes.set(w, wirePadBox(w));
      verts.set(w, A().wireVertices(w.points));
    }
    const wireIdx = globalThis.WaffleSpatial.create(wires, w => boxes.get(w), 10);
    for (let i = 0; i < wires.length; i++) {
      const a = wires[i], ba = boxes.get(a);
      if (!ba) continue;
      for (const b of wireIdx.query(ba)) {
        if (indexOf.get(b) <= i) continue;
        const at = [...verts.get(a).filter(p => onWire(p, b)), ...verts.get(b).filter(p => onWire(p, a))].map(key);
        if (!at.length) continue;
        links.get(a).push([b, at]);
        links.get(b).push([a, at]);
      }
    }
    for (const t of terminals) {
      const tk = key(t);
      for (const w of wireIdx.query([t[0] - 1e-3, t[1] - 1e-3, t[0] + 1e-3, t[1] + 1e-3])) {
        if (onWire(t, w)) ends.get(w).push(tk);
      }
    }
    const kept = new Set(wires), ptCount = new Map(), queue = [], queued = new Set();
    for (const w of wires) {
      const counts = new Map();
      for (const pk of ends.get(w)) counts.set(pk, (counts.get(pk) || 0) + 1);
      for (const [, at] of links.get(w)) for (const pk of at) counts.set(pk, (counts.get(pk) || 0) + 1);
      ptCount.set(w, counts);
      if (counts.size <= 1) { queued.add(w); queue.push(w); }
    }
    for (let head = 0; head < queue.length; head++) {
      const w = queue[head];
      if (!kept.has(w)) continue;
      kept.delete(w);
      for (const [o, at] of links.get(w)) {
        if (!kept.has(o)) continue;
        const m = ptCount.get(o);
        for (const pk of at) { const c = (m.get(pk) || 0) - 1; if (c <= 0) m.delete(pk); else m.set(pk, c); }
        if (m.size <= 1 && !queued.has(o)) { queued.add(o); queue.push(o); }
      }
    }
    return wires.filter(w => kept.has(w));
  }

  function extractSchematicSubcircuit(project, board, pcbParts, defs) {
    // A symbol stands for the selected part its link (with the channel's instance) names. Only a symbol whose
    // link names no part on the board falls back to its designator.
    const byLink = new Map(), byBase = new Map(), byRef = new Map(), boardLinks = new Set();
    for (const p of board.items) {
      if (p.kind === "part" && typeof p.link === "string") boardLinks.add(p.sourceLink || p.link.split("@")[0]);
    }
    for (const p of pcbParts) {
      if (typeof p.link === "string") {
        const base = p.sourceLink || p.link.split("@")[0];
        byLink.set(p.link, p.ref);
        byBase.set(base, byBase.has(base) ? null : p.ref);
      }
      byRef.set(String(p.ref).toUpperCase(), p.ref);
    }
    const symbolRef = (i, inst) => {
      const linked = i.link && (byLink.get(inst.suffix ? i.link + "@" + inst.id : i.link) || (!inst.suffix && byBase.get(i.link)));
      if (linked || (i.link && boardLinks.has(i.link))) return linked || null;
      return byRef.get(String(inst.designator ? inst.designator(i) : i.ref + inst.suffix).toUpperCase()) || null;
    };
    const compiled = WaffleHierarchy.compile(project, {defs});
    const carried = new Set(["junction", "noerc", ...A().NET_TAG_KINDS]);
    const items = [], usedDefs = new Map(), sourceSheets = [], taken = new Set(), wiring = new Map();
    let grid = null, left = 0;

    const addDef = defId => {
      if (!usedDefs.has(defId)) {
        const def = defs.get(defId);
        if (def) {
          const copy = cleanDef(def, defs);
          copy.id = "sch-def-" + (usedDefs.size + 1);
          usedDefs.set(defId, copy);
        }
      }
      return usedDefs.get(defId)?.id || defId;
    };

    for (const inst of compiled.instances) {
      const sheet = inst.doc, names = compiled.byInstance.get(inst.id);
      const masked = globalThis.WaffleSchObjects?.maskedIds?.(sheet, defs);
      const live = masked?.size ? sheet.items.filter(i => !masked.has(i.id)) : sheet.items;
      const symbols = new Map();
      for (const i of live) {
        const ref = i.kind === "part" && symbolRef(i, inst);
        if (ref && !taken.has(i.id + "|" + ref)) { taken.add(i.id + "|" + ref); symbols.set(i, ref); }
      }
      if (!symbols.size) continue;
      if (!wiring.has(sheet)) {
        const view = live.filter(i => i.kind === "part" || i.kind === "junction" || i.kind === "wire").map(i => i.net ? {...i, net: undefined} : i);
        wiring.set(sheet, A().connectivity({...sheet, items: view}, defs));
      }
      const conn = wiring.get(sheet), nets = new Set(), pins = [];
      for (const part of symbols.keys()) {
        for (const pin of A().pins(part, defs.get(part.def), "schematic")) {
          if (conn.byPin.has(part.id + "/" + pin.number)) nets.add(conn.byPin.get(part.id + "/" + pin.number));
          pins.push(pin.at);
        }
      }
      const attached = live.filter(i => i.kind === "wire" && nets.has(conn.byWire.get(i.id)));
      const wireIndex = wires => {
        const idx = globalThis.WaffleSpatial.create(wires, wirePadBox, 10);
        const keys = new Set(pins.map(A().pointKey));
        for (const w of wires) for (const p of w.points) keys.add(A().pointKey(p));
        const find = p => idx.query([p[0] - 1e-3, p[1] - 1e-3, p[0] + 1e-3, p[1] + 1e-3]).find(w => onWire(p, w));
        return {find, near: p => keys.has(A().pointKey(p)) || !!find(p)};
      };
      const attachedIdx = wireIndex(attached), onAttached = attachedIdx.near, wireAt = attachedIdx.find;
      const tags = live.filter(i => A().isNetTag(i) && onAttached([i.x, i.y]));
      // Objects on the captured nets that a block cannot carry (bus entries, sheet entries, harnesses). A group
      // with no net tag keeps its wires to the first of them, and a label there keeps the net's compiled name.
      const named = new Set(tags.map(t => conn.byWire.get(wireAt([t.x, t.y])?.id))), stops = [], skipped = {};
      for (const i of live) {
        if (i.kind === "part" || i.kind === "wire" || carried.has(i.kind)) continue;
        const at = (globalThis.WaffleSchObjects?.hotspots(i) || []).filter(onAttached);
        if (!at.length) continue;
        skipped[i.kind] = (skipped[i.kind] || 0) + 1;
        for (const p of at) {
          const w = wireAt(p), net = w && conn.byWire.get(w.id), text = w && names.byWire.get(w.id);
          if (!text || named.has(net)) continue;
          named.add(net);
          stops.push({kind: "netlabel", text, x: p[0], y: p[1], angle: 0});
        }
      }
      const wires = pathWires(attached, [...pins, ...[...tags, ...stops].map(t => [t.x, t.y])]), touches = wireIndex(wires).near;
      const picked = [...symbols.keys(), ...wires, ...stops];
      for (const i of live) if (carried.has(i.kind) && touches([i.x, i.y])) picked.push(i);
      grid ??= sheet.grid || 2.54;
      const box = boxOfPoints(picked.flatMap(i => A().itemPoints(i, defs.get(i.def), "schematic")));
      const ox = Math.floor(box[0] / grid) * grid, oy = Math.floor(box[1] / grid) * grid;
      for (const src of picked) {
        const copy = A().clone(src);
        stripSourceIds(copy);
        copy.id = "sch-item-" + (items.length + 1);
        if (copy.kind === "part") {
          copy.def = addDef(src.def);
          copy._blockRef = symbols.get(src);
        }
        const net = src.kind === "wire" ? names.byWire.get(src.id) : names.byTag.get(src.id);
        if (net && A().netTagName(src)) copy.text = net;
        if (net && copy.net) copy.net = net;
        A().moveItem(copy, left - ox, -oy);
        items.push(copy);
      }
      const size = [round(box[2] - ox, 3), round(box[3] - oy, 3)];
      sourceSheets.push({name: sheet.name + (inst.channel ? " " + inst.label : ""), documentId: sheet.id, at: [round(left, 3), 0], size,
        parts: [...new Set(symbols.values())].sort(natural), wires: attached.length, ...(Object.keys(skipped).length ? {skipped} : {})});
      left = Math.ceil((left + size[0] + SHEET_GAP) / grid) * grid;
    }
    return {
      grid: grid || 2.54,
      size: [round(Math.max(0, ...sourceSheets.map(s => s.at[0] + s.size[0])), 3), round(Math.max(0, ...sourceSheets.map(s => s.size[1])), 3)],
      items,
      library: [...usedDefs.values()],
      sourceSheets,
    };
  }

  // ------------------------------------------------------------------ extract()
  function extract(project, o = {}) {
    const doc = boardFor(project, o.document_id);
    const defs = defsMap(project);
    const margin = o.margin != null ? Number(o.margin) : 0.5;
    if (!Number.isFinite(margin) || margin < 0 || margin > 100) fail("margin must be between 0 and 100 mm.");
    const includeStitching = o.include_stitching_vias !== false;
    const includeMode = o.include_copper || "region"; // "region" | "connected" | "strict"
    if (!["region", "connected", "strict"].includes(includeMode)) fail("include_copper must be region, connected, or strict.");

    let pickedParts = [];
    let regionBox = null;
    let sourceRoom = null;
    let sourceSheetName = null;
    const queryMatchedItemIds = new Set();

    const selectorCount = [
      o.sheet != null,
      !!o.hasQuery || (Array.isArray(o.queryMatches) && o.queryMatches.length > 0),
      o.room != null,
      Array.isArray(o.components) && o.components.length > 0,
      Array.isArray(o.region) && o.region.length === 4,
    ].filter(Boolean).length;
    if (selectorCount > 1) {
      fail("Specify only one selector: components, sheet, query, room, or region.");
    }

    if (o.sheet != null) {
      const sheetDoc = A().findDocument(project, o.sheet, "schematic");
      if (!sheetDoc) fail("No schematic sheet named " + o.sheet + " in source project.");
      sourceSheetName = sheetDoc.name;
      const sheetLinks = new Set(), sheetRefs = new Set();
      for (const item of sheetDoc.items || []) {
        if (item.kind !== "part") continue;
        if (item.link) sheetLinks.add(item.link);
        if (item.ref) sheetRefs.add(item.ref.toUpperCase());
      }
      for (const item of doc.items) {
        if (item.kind !== "part") continue;
        if ((item.link && sheetLinks.has(item.link)) || (item.ref && sheetRefs.has(item.ref.toUpperCase()))) {
          pickedParts.push(item);
        }
      }
      if (!pickedParts.length) fail("Schematic sheet " + sheetDoc.name + " has no linked components on the source PCB.");
    }

    if (o.hasQuery || (Array.isArray(o.queryMatches) && o.queryMatches.length)) {
      const idSet = new Set((o.queryMatches || []).map(String));
      const partsById = new Map(doc.items.filter(i => i.kind === "part").map(i => [i.id, i]));
      const partsByRef = new Map(doc.items.filter(i => i.kind === "part" && i.ref).map(i => [i.ref.toUpperCase(), i]));
      const partsByLink = new Map(doc.items.filter(i => i.kind === "part" && i.link).map(i => [i.link, i]));
      // Also resolve schematic item IDs returned by a cross-project query onto their linked PCB footprints.
      const schById = new Map();
      for (const d of project.documents || []) {
        if (d.kind !== "schematic") continue;
        for (const i of d.items || []) if (i.kind === "part") schById.set(i.id, i);
      }
      const seenPart = new Set(pickedParts.map(p => p.id));
      for (const mid of idSet) {
        if (partsById.has(mid)) {
          const p = partsById.get(mid);
          if (!seenPart.has(p.id)) { seenPart.add(p.id); pickedParts.push(p); }
        } else if (schById.has(mid)) {
          const sp = schById.get(mid);
          const p = (sp.link && partsByLink.get(sp.link)) || (sp.ref && partsByRef.get(sp.ref.toUpperCase())) || null;
          if (p && !seenPart.has(p.id)) { seenPart.add(p.id); pickedParts.push(p); }
        } else {
          queryMatchedItemIds.add(mid);
        }
      }
      if (!pickedParts.length && !queryMatchedItemIds.size) fail("Query matched no PCB objects on the source board.");
    }

    if (o.room != null) {
      const rooms = R().list(doc);
      const k = String(o.room), low = k.toLowerCase();
      sourceRoom = rooms.find(r => r.id === k || r.name === k || r.name.toLowerCase() === low);
      if (!sourceRoom) fail("No room named " + o.room + " on this board.");
      regionBox = R().bbox(sourceRoom.points);
      pickedParts = R().members(doc, sourceRoom);
      if (!pickedParts.length) {
        pickedParts = doc.items.filter(i => i.kind === "part" && R().within(sourceRoom, R().partPoints(i, defs.get(i.def))));
      }
    }

    if (Array.isArray(o.components) && o.components.length) {
      const want = new Set(o.components.map(String));
      const found = [];
      const matchedKeys = new Set();
      for (const item of doc.items) {
        if (item.kind !== "part") continue;
        if (want.has(item.id) || want.has(item.ref)) {
          found.push(item);
          if (want.has(item.id)) matchedKeys.add(item.id);
          if (want.has(item.ref)) matchedKeys.add(item.ref);
        }
      }
      const missing = [...want].filter(w => !matchedKeys.has(w));
      if (missing.length) fail("Not found on the source board: " + missing.join(", ") + ".");
      pickedParts = found;
    }

    if (Array.isArray(o.region) && o.region.length === 4) {
      const [rx0, ry0, rx1, ry1] = o.region.map(Number);
      if (![rx0, ry0, rx1, ry1].every(finite) || rx0 === rx1 || ry0 === ry1) fail("region must be [x0, y0, x1, y1] with positive area.");
      regionBox = [Math.min(rx0, rx1), Math.min(ry0, ry1), Math.max(rx0, rx1), Math.max(ry0, ry1)];
      if (!pickedParts.length) {
        for (const item of doc.items) {
          if (item.kind !== "part") continue;
          const b = itemBox(item, defs);
          if (b && boxWithin(b, regionBox, 0.05)) pickedParts.push(item);
        }
      }
    }

    if (!pickedParts.length && !regionBox && !queryMatchedItemIds.size) {
      fail("Specify components, sheet, query, region [x0, y0, x1, y1], or room to extract a layout block.");
    }

    // Compute extraction region from pickedParts (or query-matched PCB items) if region was not explicitly given.
    if (!regionBox) {
      const pts = [];
      for (const part of pickedParts) {
        const b = itemBox(part, defs);
        if (b) pts.push([b[0], b[1]], [b[2], b[3]]);
      }
      if (!pts.length && queryMatchedItemIds.size) {
        for (const item of doc.items) {
          if (!queryMatchedItemIds.has(item.id)) continue;
          const b = itemBox(item, defs);
          if (b) pts.push([b[0], b[1]], [b[2], b[3]]);
        }
      }
      const tight = boxOfPoints(pts);
      if (!tight) fail("Selected objects have no geometry.");
      regionBox = [tight[0] - margin, tight[1] - margin, tight[2] + margin, tight[3] + margin];
    }

    const pickedPartIds = new Set(pickedParts.map(p => p.id));
    // Copper follows the nets of the selection itself, fixed before any item is taken.
    const selNets = new Set();
    for (const part of pickedParts) for (const n of itemNets(part)) selNets.add(n);
    for (const item of doc.items) if (queryMatchedItemIds.has(item.id)) for (const n of itemNets(item)) selNets.add(n);
    // Stitching vias ride ground and power copper: the nets of pours and negative planes.
    const stitchNets = new Set();
    if (includeStitching) {
      for (const item of doc.items) if (item.kind === "polygon" && !item.cutout && !item.teardrop && item.net) stitchNets.add(item.net);
      for (const r of WaffleCopper.regions(doc)) if (r.net) stitchNets.add(r.net);
      const S = ST();
      for (const l of S ? S.get(doc, defs).layers : []) {
        if (l.type !== "Plane") continue;
        const net = S.planeNet(doc, defs, l.key, l);
        if (S.isReferenceNet(net)) stitchNets.add(net);
      }
    }

    // Collect non-part PCB objects inside the region.
    const selectedItems = [...pickedParts];
    const expandedBox = [regionBox[0] - margin, regionBox[1] - margin, regionBox[2] + margin, regionBox[3] + margin];
    const pourPad = Math.max(margin * 2, 3.0);
    const pourBox = [regionBox[0] - pourPad, regionBox[1] - pourPad, regionBox[2] + pourPad, regionBox[3] + pourPad];
    const outlineBox = doc.outline?.length >= 3 ? boxOfPoints(doc.outline) : null;
    const outlineArea = outlineBox ? Math.max(1, (outlineBox[2] - outlineBox[0]) * (outlineBox[3] - outlineBox[1])) : Infinity;
    const strict = includeMode === "strict";

    for (const item of doc.items) {
      if (!PCB_TYPES.has(item.kind) || item.kind === "part") continue;
      if (pickedPartIds.has(item.id)) continue;
      if (queryMatchedItemIds.has(item.id)) {
        selectedItems.push(item);
        continue;
      }
      const b = itemBox(item, defs);
      if (!b) continue;
      const strictlyIn = boxWithin(b, regionBox, 0.05);
      const inPadded = boxWithin(b, expandedBox, 0.05);
      const touchesRegion = boxOverlaps(b, regionBox, 0.05);
      const netOk = !item.net || selNets.has(item.net) || !selNets.size;

      let take = false;
      if (item.kind === "via") {
        const inZone = strict ? strictlyIn : inPadded || (boxWithin(b, pourBox, 0.05) && selNets.has(item.net));
        take = inZone && (netOk || stitchNets.has(item.net));
      } else if (item.kind === "polygon") {
        // Keep local pours/cutouts associated with the block without grabbing a full-board GND plane.
        const area = Math.max(0, (b[2] - b[0]) * (b[3] - b[1]));
        const local = !strict && area < outlineArea * 0.5 && boxWithin(b, pourBox, 0.05);
        if (item.cutout) take = strict ? strictlyIn : inPadded || local;
        else take = netOk && (strictlyIn || (local && touchesRegion));
      } else if (item.kind === "track" || item.kind === "pad") {
        take = netOk && (strict ? strictlyIn : includeMode === "connected" ? touchesRegion : inPadded);
      } else if (item.kind === "graphic") {
        // Keepouts and mechanical/silk artwork inside the block.
        take = strictlyIn || (item.keepout && inPadded);
      } else {
        take = strictlyIn;
      }
      if (take) selectedItems.push(item);
    }

    if (!selectedItems.length) fail("No PCB objects found in the requested layout block selection.");
    const blockNets = new Set();
    for (const item of selectedItems) for (const n of itemNets(item)) blockNets.add(n);

    // Determine block origin: anchor_component if provided, else top-left of extracted items.
    const allPts = [];
    for (const item of selectedItems) {
      const b = itemBox(item, defs);
      if (b) allPts.push([b[0], b[1]], [b[2], b[3]]);
    }
    const contentBox = boxOfPoints(allPts) || regionBox;
    let origin = [contentBox[0], contentBox[1]];
    let anchorRef = null;
    if (o.anchor_component != null) {
      const anchor = pickedParts.find(p => p.ref === o.anchor_component || p.id === o.anchor_component);
      if (!anchor) fail("anchor_component " + o.anchor_component + " is not among the extracted components.");
      origin = [anchor.x, anchor.y];
      anchorRef = anchor.ref;
    }

    // Normalize library definitions and items relative to origin (carrying 3D STEP blobs and teardrop/union/fence links).
    const libOut = [];
    const defMap = new Map();
    const itemsOut = [];
    const origToLocalId = new Map();
    const layersUsed = new Set();
    const blobsOut = {};
    const projectBlobs = project.blobs && typeof project.blobs === "object" ? project.blobs : null;
    const collectBlobs = obj => {
      if (!projectBlobs || !obj || typeof obj !== "object") return;
      for (const slot of [obj.model3d, ...(obj.bodyModels || [])]) {
        if (!slot || typeof slot !== "object") continue;
        for (const k of [slot.sha256, slot.blob, slot.assetId, slot.model?.sha256]) {
          if (typeof k === "string" && Object.hasOwn(projectBlobs, k) && !Object.hasOwn(blobsOut, k)) {
            blobsOut[k] = projectBlobs[k];
          }
        }
      }
    };
    const counts = {parts: 0, tracks: 0, arcs: 0, vias: 0, polygons: 0, cutouts: 0, keepouts: 0, pads: 0, graphics: 0, labels: 0};

    for (const src of selectedItems) {
      const copy = A().clone(src);
      stripSourceIds(copy);
      delete copy.locked;
      copy.id = "blk-item-" + (itemsOut.length + 1);
      origToLocalId.set(src.id, copy.id);

      if (copy.kind === "part") {
        const origDef = defs.get(src.def);
        if (!Waffle.placedFootprint(defs, src, doc)) fail("Component " + src.ref + " has no footprint definition.");
        if (!defMap.has(origDef.id)) {
          const defCopy = cleanDef(origDef, defs);
          defCopy.id = "blk-def-" + (libOut.length + 1);
          if (origDef.mirrorOf) defCopy._wasMirrored = true;
          collectBlobs(origDef);
          collectBlobs(origDef.footprint);
          defMap.set(origDef.id, defCopy.id);
          libOut.push(defCopy);
        }
        copy.def = defMap.get(origDef.id);
        if (copy.model3d) {
          const {offset, rotation} = A().pcbMirror.modelOn(src, origDef, origDef.model3d || A().resolveFootprint(origDef, src)?.model3d, defs);
          Object.assign(copy.model3d, {offset, rotation});
        }
        delete copy.link;
        counts.parts++;
        layersUsed.add(copy.layer === "Bottom" ? "Bottom" : "Top");
      } else {
        if (copy.kind === "track") { counts.tracks++; if (copy.arc) counts.arcs++; }
        else if (copy.kind === "via") counts.vias++;
        else if (copy.kind === "polygon") { if (copy.cutout) counts.cutouts++; else counts.polygons++; }
        else if (copy.kind === "pad") counts.pads++;
        else if (copy.kind === "graphic") { if (copy.keepout || copy.layer === "Keepout" || copy.layer === "Keep-Out") counts.keepouts++; else counts.graphics++; }
        else if (copy.kind === "label") counts.labels++;
        if (isCopperLayer(copy.layer)) layersUsed.add(copy.layer);
        if (isCopperLayer(copy.fromLayer)) layersUsed.add(copy.fromLayer);
        if (isCopperLayer(copy.toLayer)) layersUsed.add(copy.toLayer);
      }

      A().moveItem(copy, -origin[0], -origin[1]);
      itemsOut.push(copy);
    }

    // Remap internal teardrop and dimension references to local block item IDs (mirrors WafflePastePlan).
    remapLinks(itemsOut, origToLocalId);

    const relBounds = [
      round(contentBox[0] - origin[0], 4),
      round(contentBox[1] - origin[1], 4),
      round(contentBox[2] - origin[0], 4),
      round(contentBox[3] - origin[1], 4),
    ];
    const roomOutline = sourceRoom
      ? sourceRoom.points.map(([x, y]) => [round(x - origin[0], 4), round(y - origin[1], 4)])
      : [
        [round(relBounds[0] - margin, 4), round(relBounds[1] - margin, 4)],
        [round(relBounds[2] + margin, 4), round(relBounds[1] - margin, 4)],
        [round(relBounds[2] + margin, 4), round(relBounds[3] + margin, 4)],
        [round(relBounds[0] - margin, 4), round(relBounds[3] + margin, 4)],
      ];

    const bodyModels = WaffleBodyModels.of(itemsOut, doc);
    const stackup = captureStackup(doc, defs);
    const blockRefs = new Set(pickedParts.map(p => p.ref));
    const localRules = extractLocalRules(project, doc, blockNets, blockRefs, stackup);
    const schematic = o.include_schematic ? extractSchematicSubcircuit(project, doc, pickedParts, defs) : null;

    const libById = new Map(libOut.map(d => [d.id, d]));
    const componentsSummary = itemsOut.filter(i => i.kind === "part").map(p => {
      const d = libById.get(p.def), fp = Waffle.placedFootprint(libById, p);
      return {
        ref: p.ref,
        value: p.value || "",
        footprint: fp?.name || d?.name || "",
        pads: (fp?.pads || []).filter(pad => !pad.thermalVia).length,
        at: [round(p.x, 3), round(p.y, 3)],
        angle: normAngle(p.angle || 0),
        side: p.layer === "Bottom" ? "Bottom" : "Top",
      };
    }).sort((a, b) => natural(a.ref, b.ref));

    const block = {
      format: "waffle-block",
      version: 2,
      name: String(o.name || sourceRoom?.name || sourceSheetName || (pickedParts.length ? pickedParts[0].ref + " block" : "Layout block")).trim(),
      source: {
        project: project.name || "",
        document: doc.name || "",
        documentId: doc.id,
        origin: [round(origin[0], 4), round(origin[1], 4)],
        anchorRef,
      },
      size: [round(contentBox[2] - contentBox[0], 4), round(contentBox[3] - contentBox[1], 4)],
      bounds: relBounds,
      roomOutline,
      layersUsed: [...layersUsed],
      nets: [...blockNets].sort(natural),
      counts,
      components: componentsSummary,
      stackup,
      rules: localRules,
      library: libOut,
      items: itemsOut,
      ...(Object.keys(blobsOut).length ? {blobs: blobsOut} : {}),
      ...(bodyModels.length ? {bodyModels} : {}),
      ...(schematic ? {schematic} : {}),
    };
    return block;
  }

  // The schematic sub-circuit against the PCB parts it should hold: what each sheet gave, what has no symbol,
  // and the objects on the captured nets that a block cannot carry.
  function schematicReport(block) {
    const sch = block.schematic, sheets = sch.sourceSheets || [];
    const found = new Set(sheets.flatMap(s => s.parts)), refs = (block.components || []).map(c => c.ref);
    const missing = refs.filter(r => !found.has(r));
    const skipped = {};
    for (const s of sheets) for (const [k, n] of Object.entries(s.skipped || {})) skipped[k] = (skipped[k] || 0) + n;
    const warnings = [];
    if (missing.length) warnings.push(missing.length + " of " + refs.length + (refs.length === 1 ? " selected part" : " selected parts") + (missing.length === 1 ? " has" : " have") + " no schematic symbol (untrusted_design_text.schematic.missing).");
    if (Object.keys(skipped).length) warnings.push("The captured nets also reach objects a block cannot carry: " + Object.entries(skipped).map(([k, n]) => n + " " + k).join(", ") + ".");
    return {
      counts: {parts_expected: refs.length, parts_found: refs.length - missing.length, parts_missing: missing.length,
        wires_attached: sheets.reduce((n, s) => n + s.wires, 0), wires_captured: sch.items.filter(i => i.kind === "wire").length, sheets: sheets.length, skipped},
      warnings,
      text: {sheets: sheets.map(s => ({name: s.name, parts: s.parts, wires: s.wires, ...(s.skipped ? {skipped: s.skipped} : {})})), missing},
    };
  }

  function summarizeBlock(block) {
    const sch = block.schematic ? schematicReport(block) : null;
    return {
      format: block.format,
      version: block.version,
      name: block.name,
      size: block.size,
      bounds: block.bounds,
      anchor_component: block.source?.anchorRef || null,
      layers_used: block.layersUsed,
      counts: block.counts,
      stackup: {
        derived: !!block.stackup?.derived,
        thickness_mm: block.stackup?.thickness ?? null,
        copper_layers: block.stackup?.copper || [],
        impedance_profiles: (block.stackup?.impedanceProfiles || []).map(p => ({name: p.name, type: p.type, target: p.target, tolerance: p.tolerance})),
      },
      rules_summary: {
        rules: (block.rules?.rules || []).length,
        net_classes: Object.keys(block.rules?.netClasses || {}),
        diff_pairs: (block.rules?.diffPairs || []).length,
        impedance_specs: (block.rules?.impedanceSpecs || []).length,
      },
      has_schematic: !!block.schematic?.items.length,
      schematic_counts: block.schematic ? {
        parts: block.schematic.items.filter(i => i.kind === "part").length,
        wires: block.schematic.items.filter(i => i.kind === "wire").length,
        net_labels: block.schematic.items.filter(i => i.kind === "netlabel").length,
        power_ports: block.schematic.items.filter(i => i.kind === "power").length,
      } : null,
      ...(sch ? {schematic: sch.counts} : {}),
      warnings: sch?.warnings || [],
      untrusted_design_text: {
        source_project: block.source?.project || "",
        source_document: block.source?.document || "",
        components: block.components,
        nets: block.nets,
        ...(sch ? {schematic: sch.text} : {}),
      },
    };
  }

  // ------------------------------------------------------------------ layers of the copied items
  function remapItemLayersPreMirror(item, rawMapping) {
    const mapLayer = l => (l && Object.hasOwn(rawMapping, l)) ? rawMapping[l] : l;
    if (item.layer) item.layer = mapLayer(item.layer);
    if (item.fromLayer) item.fromLayer = mapLayer(item.fromLayer);
    if (item.toLayer) item.toLayer = mapLayer(item.toLayer);
    if (item.kind === "pad" && item.padStack && typeof item.padStack === "object") {
      const next = {};
      for (const [k, v] of Object.entries(item.padStack)) next[mapLayer(k)] = v;
      item.padStack = next;
    }
    if (item.kind === "via" && item.backdrill) {
      // A drill whose layer lands on the side it starts from has nothing left to remove.
      const mapped = A().backdrillsOf(item).map(b => ({...b, toLayer: mapLayer(b.toLayer)})).filter(b => b.toLayer.toLowerCase() !== b.side);
      const packed = A().packBackdrill(mapped);
      if (packed) item.backdrill = packed;
      else delete item.backdrill;
    }
  }

  function remapFootprintInnerLayers(fp, rawMapping) {
    if (!fp || typeof fp !== "object") return;
    const mapLayer = l => (l && Object.hasOwn(rawMapping, l)) ? rawMapping[l] : l;
    for (const p of fp.pads || []) {
      if (p.layer) p.layer = mapLayer(p.layer);
      if (p.fromLayer) p.fromLayer = mapLayer(p.fromLayer);
      if (p.toLayer) p.toLayer = mapLayer(p.toLayer);
    }
    for (const s of fp.shapes || []) {
      if (s.layer) s.layer = mapLayer(s.layer);
    }
  }

  // ------------------------------------------------------------------ layer mapping
  function buildLayerMap(block, targetStack, explicitMap, autoMap, flipSide) {
    const srcCopper = block.stackup?.copperLayers?.length ? block.stackup.copperLayers : ["Top", "Bottom"];
    const dstCopper = targetStack.copperLayers?.length ? targetStack.copperLayers : ["Top", "Bottom"];
    const dstSet = new Set(dstCopper);
    const innerCount = Math.max(0, dstCopper.length - 2);
    const mapping = {};
    const warnings = [];
    const unmappedLayers = [];

    const allSrcLayers = new Set([...srcCopper, ...(block.layersUsed || [])]);
    for (const src of allSrcLayers) {
      if (!isCopperLayer(src)) continue;
      if (explicitMap && Object.hasOwn(explicitMap, src)) {
        const dst = explicitMap[src];
        if (!dstSet.has(dst)) fail("Target board does not have copper layer " + dst + " (available: " + dstCopper.join(", ") + ").");
        mapping[src] = dst;
      } else if (dstSet.has(src)) {
        mapping[src] = src;
      } else if (autoMap) {
        // Intelligent fallback: Inner 1 (typically GND plane) -> Bottom; higher inner layers alternate Top/Bottom.
        const m = /^Inner (\d+)$/.exec(src);
        const idx = m ? Number(m[1]) : 1;
        const fallback = idx % 2 === 1 ? "Bottom" : "Top";
        mapping[src] = fallback;
        warnings.push("Auto-mapped source layer " + src + " to target layer " + fallback + " (target board has " + dstCopper.length + " copper layers).");
      } else {
        unmappedLayers.push(src);
      }
    }

    // Only fail on unmapped layers that are actually used by objects in the block.
    const usedUnmapped = unmappedLayers.filter(l => (block.layersUsed || []).includes(l));
    if (usedUnmapped.length) {
      fail("The block uses copper layers that the target board does not have: " + usedUnmapped.join(", ") + " (it has " +
        dstCopper.join(", ") + "). Supply layer_map (e.g. " + JSON.stringify(Object.fromEntries(usedUnmapped.map(l => [l, "Bottom"]))) +
        ") or set auto_map_layers: true.");
    }

    // Apply bottom-side mirror to the resolved target layer if placing flipped.
    const resolveLayer = layer => {
      if (!layer) return layer;
      let out = Object.hasOwn(mapping, layer) ? mapping[layer] : layer;
      if (flipSide) out = A().pcbMirror.layer(out, innerCount);
      return out;
    };

    const effectiveMap = {};
    for (const [k, v] of Object.entries(mapping)) {
      effectiveMap[k] = flipSide ? A().pcbMirror.layer(v, innerCount) : v;
    }

    return {mapping: effectiveMap, rawMapping: mapping, resolveLayer, srcCopper, dstCopper, innerCount, warnings};
  }

  function normalizeViaSpan(via) {
    const order = layer => layer === "Top" ? 0 : layer === "Bottom" ? 999 : Number(/^Inner (\d+)$/.exec(layer || "")?.[1] || 0);
    if (via.fromLayer && via.toLayer) {
      if (via.fromLayer === via.toLayer) {
        // Collapsed blind via span on fewer-layer board: convert to through-hole via.
        delete via.fromLayer;
        delete via.toLayer;
        return true;
      }
      if (order(via.fromLayer) > order(via.toLayer)) {
        const tmp = via.fromLayer;
        via.fromLayer = via.toLayer;
        via.toLayer = tmp;
      }
    }
    return false;
  }

  // ------------------------------------------------------------------ stackup, impedance, SI, current & DRC verification
  function parseImpedanceSpec(raw, extras = null) {
    if (globalThis.WaffleImpedancePlan?.parseSpec) {
      try {
        const parsed = WaffleImpedancePlan.parseSpec(raw);
        const gap = parsed.gap ?? extras?.gap;
        const ground = parsed.ground ?? extras?.ground;
        return {
          target: Number(parsed.target),
          kind: /^d/i.test(String(parsed.kind || "se")) ? "diff" : "se",
          structure: parsed.structure === "cpw" ? "cpw" : "auto",
          tolerance: parsed.tolerance != null ? Number(parsed.tolerance) : 10,
          ...(gap != null && Number.isFinite(Number(gap)) ? {gap: Number(gap)} : {}),
          ...(ground != null && Number.isFinite(Number(ground)) ? {ground: Number(ground)} : {}),
        };
      } catch { return null; }
    }
    return null;
  }

  function solveTrackZ(stack, layerKey, width, spec = null) {
    const Im = globalThis.WaffleImpedance;
    if (!Im || !stack?.layers?.length || !width || !(width > 0)) return null;
    try {
      const g = Im.geometry(stack.layers, layerKey);
      if (!g || g.structure === "none") return null;
      const geom = {structure: g.structure, t: g.t, er: g.er, tanD: g.tanD, h: g.h, h1: g.h1, h2: g.h2, cover: g.cover, w: width};
      if (spec?.kind === "diff") {
        geom.s = spec.gap || Math.max(0.15, g.h || g.h1 || 0.2);
      }
      if (spec?.structure === "cpw") {
        geom.g = spec.ground || Math.max(0.15, g.h || 0.2);
      }
      const r = Im.solve(geom);
      return r?.ok ? {z: round(r.z, 2), structure: g.structure, h: round(g.structure === "stripline" ? Math.min(g.h1, g.h2) : g.h, 4), er: round(g.er, 3), t: round(g.t, 4)} : null;
    } catch {
      return null;
    }
  }

  function verifyTransplant(targetProject, targetDoc, block, plan, options = {}) {
    const defs = defsMap(targetProject);
    const S = ST();
    const targetStack = S ? S.get(targetDoc, defs) : null;
    const sourceStack = block.stackup;
    const stackupWarnings = [...(plan.layerInfo.warnings || [])];
    const impedanceItems = [];
    const currentItems = [];
    // One rule: a check that was requested or applies and could not run is a warning and fails ok; a check
    // whose result was not needed is not.
    const warnings = [];
    const report = (check, why) => warnings.push(check + " did not run: " + (why?.message || why) + ".");
    if (!S) report("Stack-up and impedance comparison", "The layer stack module is not loaded");

    // 1. Compare source vs target stackup on every mapped copper layer (dielectric height & copper weight).
    const srcCopperByKey = new Map((sourceStack?.copper || []).map(c => [c.key, c]));
    const dstCopperByKey = new Map((targetStack?.layers || []).filter(l => S?.isCopper(l)).map(l => [l.key, l]));
    const tracksByMappedLayer = new Map();
    for (const tr of plan.transplantedTracks) {
      if (!tracksByMappedLayer.has(tr.targetLayer)) tracksByMappedLayer.set(tr.targetLayer, []);
      tracksByMappedLayer.get(tr.targetLayer).push(tr);
    }

    for (const [srcLayer, dstLayer] of Object.entries(plan.layerInfo.mapping)) {
      const sc = srcCopperByKey.get(srcLayer);
      const dc = dstCopperByKey.get(dstLayer);
      if (sc && dc) {
        const srcOz = round(sc.thickness / OZ_MM, 2), dstOz = round(dc.thickness / OZ_MM, 2);
        if (dstOz < srcOz - 0.05) {
          stackupWarnings.push(
            "Copper weight reduced on " + srcLayer + " → " + dstLayer + ": source " + srcOz + " oz (" + round(sc.thickness, 4) +
            " mm) vs target " + dstOz + " oz (" + round(dc.thickness, 4) + " mm). Verify power pour and switching-loop current capacity."
          );
        }
      }
      if (sourceStack?.layers?.length && targetStack?.layers?.length) {
        const layerTracks = tracksByMappedLayer.get(dstLayer) || [];
        const probeW = layerTracks.length ? Math.min(...layerTracks.map(t => t.width).filter(w => w > 0)) : 0.25;
        const sZ = solveTrackZ(sourceStack, srcLayer, probeW);
        const dZ = solveTrackZ(targetStack, dstLayer, probeW);
        if (sZ && dZ) {
          const pct = Math.abs(dZ.z - sZ.z) / Math.max(1, sZ.z) * 100;
          if (pct > 15 && layerTracks.length) {
            stackupWarnings.push(
              "Dielectric/reference change on " + srcLayer + " → " + dstLayer + ": reference height " + sZ.h + " mm (Dk " + sZ.er +
              ") → " + dZ.h + " mm (Dk " + dZ.er + "). A " + round(probeW, 3) + " mm trace shifts from ~" + sZ.z + " Ω to ~" + dZ.z + " Ω (" + round(pct, 1) + "%)."
            );
          }
        }
      }
    }

    // 2. Check explicit + extracted impedance specs against actual transplanted tracks using WaffleImpedance + WaffleImpedancePlan.
    const specList = [];
    const seenSpecKey = new Set();
    const pushSpec = (targetNet, rawSpec, source, extras = null) => {
      const parsed = parseImpedanceSpec(rawSpec, extras);
      if (!parsed || !targetNet) return;
      const key = targetNet + "|" + parsed.target + "|" + parsed.kind;
      if (seenSpecKey.has(key)) return;
      seenSpecKey.add(key);
      specList.push({net: targetNet, spec: parsed, source});
    };

    for (const s of options.impedance_specs || []) {
      const mapped = plan.netMap.get(s.net) || s.net;
      pushSpec(mapped, s.spec || s, "user", s);
    }
    for (const s of block.rules?.impedanceSpecs || []) {
      const mapped = plan.netMap.get(s.net);
      if (mapped) pushSpec(mapped, s.spec, s.source || "block");
    }
    // Diff pairs extracted from block get a default 90 Ω or 100 Ω check if no explicit spec exists.
    for (const dp of block.rules?.diffPairs || []) {
      const pos = plan.netMap.get(dp.positive), neg = plan.netMap.get(dp.negative);
      const targetZ = /usb/i.test(dp.name || "") ? 90 : 100;
      if (pos) pushSpec(pos, {target: targetZ, kind: "diff", tolerance: 10}, "diff_pair:" + dp.name);
      if (neg) pushSpec(neg, {target: targetZ, kind: "diff", tolerance: 10}, "diff_pair:" + dp.name);
    }

    const IP = globalThis.WaffleImpedancePlan;
    if (targetStack && specList.length) {
      const tracksByNet = new Map();
      for (const t of plan.transplantedTracks) {
        let l = tracksByNet.get(t.net);
        if (!l) tracksByNet.set(t.net, l = []);
        l.push(t);
      }
      for (const entry of specList) {
        const netTracks = tracksByNet.get(entry.net) || [];
        const byLayer = new Map();
        for (const t of netTracks) {
          if (!byLayer.has(t.targetLayer)) byLayer.set(t.targetLayer, t);
        }
        const layersToCheck = byLayer.size ? [...byLayer.entries()] : [[plan.layerInfo.resolveLayer("Top"), null]];
        for (const [dstLayer, sampleTrack] of layersToCheck) {
          const width = sampleTrack?.width || null;
          const srcLayer = sampleTrack?.sourceLayer || dstLayer;
          const srcSolved = width ? solveTrackZ(sourceStack, srcLayer, width, entry.spec) : null;
          const dstSolved = width ? solveTrackZ(targetStack, dstLayer, width, entry.spec) : null;
          const actualZ = dstSolved?.z ?? null;
          // The plan decides a row only when no impedance was measured; otherwise it adds the recommended width.
          let planned = null;
          try {
            if (!IP?.plan) fail("The impedance planning module is not loaded");
            planned = IP.plan(targetStack, {target: entry.spec.target, kind: entry.spec.kind, structure: entry.spec.structure,
              tolerance: entry.spec.tolerance, layers: [dstLayer]}, {limits: S?.fabLimits?.(targetDoc)});
          } catch (err) { if (actualZ == null) report("Impedance planning", err); }
          const planRow = planned?.layers?.[0] || null;
          const errPct = actualZ != null ? round(Math.abs(actualZ - entry.spec.target) / entry.spec.target * 100, 1) : null;
          const within = actualZ != null ? errPct <= entry.spec.tolerance + 1e-6 : !!planRow?.reachable;
          impedanceItems.push({
            net: entry.net,
            source: entry.source,
            source_layer: srcLayer,
            target_layer: dstLayer,
            kind: entry.spec.kind,
            target_ohm: entry.spec.target,
            tolerance_pct: entry.spec.tolerance,
            actual_width_mm: width != null ? round(width, 4) : null,
            source_z_ohm: srcSolved?.z ?? null,
            actual_z_ohm: actualZ,
            error_pct: errPct,
            within_tolerance: within,
            recommended_width_mm: planRow?.width ?? null,
            recommended_gap_mm: planRow?.gap ?? null,
            reachable: planRow ? !!planRow.reachable : null,
            ...(planRow?.reason ? {reason: planRow.reason} : {}),
            ...(planRow?.suggestions?.length ? {suggestions: planRow.suggestions.slice(0, 3).map(s => s.text)} : {}),
          });
        }
      }
    }

    // 3. IPC-2152 Current Capacity Check on transplanted tracks/vias (if currents supplied or currentCapacity rules exist).
    const IPC = globalThis.WaffleIPC2152;
    const currents = {};
    if (options.currents && typeof options.currents === "object") {
      for (const [k, v] of Object.entries(options.currents)) {
        const mapped = plan.netMap.get(k) || k;
        if (typeof v === "number" && v > 0) currents[mapped] = v;
      }
    }
    const blockItemIds = new Set(plan.transplantedIds);
    let currentChecked = 0;
    const effRules = globalThis.WaffleRules?.effective?.(targetDoc, targetProject) || targetProject.rules;
    const hasCurrentRules = (effRules?.list || []).some(r => r.type === "currentCapacity" && r.enabled !== false);
    if ((Object.keys(currents).length || hasCurrentRules) && !IPC?.check) report("IPC-2152 current capacity", "The IPC-2152 module is not loaded");
    else if (Object.keys(currents).length || hasCurrentRules) {
      try {
        const seenRows = new Set();
        const collectIpc = rep => {
          for (const row of rep?.rows || []) {
            if (!blockItemIds.has(row.id) && !plan.transplantedNets.has(row.net)) continue;
            const rk = (row.id || "") + "|" + (row.net || "") + "|" + (row.layer || "");
            if (seenRows.has(rk)) continue;
            seenRows.add(rk);
            currentChecked++;
            if (row.ok === false) {
              currentItems.push({
                id: row.id,
                kind: row.kind,
                net: row.net,
                layer: row.layer || null,
                width_mm: row.width != null ? round(row.width, 4) : null,
                current_a: round(row.current, 3),
                allowable_a: round(row.allowed, 3),
                rise_c: round(row.rise, 2),
                max_rise_c: round(row.maxRise ?? (options.max_rise_c ?? 10), 2),
                method: row.method,
              });
            }
          }
        };
        collectIpc(IPC.check(targetDoc, defs, {currents, max_rise: options.max_rise_c ?? 10}, targetProject));
        // If explicit currents were given and an unrelated currentCapacity rule caused IPC.check to skip uncovered nets, run direct fallback.
        if (hasCurrentRules && Object.keys(currents).length) {
          collectIpc(IPC.check(targetDoc, defs, {currents, max_rise: options.max_rise_c ?? 10, ignore_rules: true}, targetProject));
        }
      } catch (err) { report("IPC-2152 current capacity", err); }
    }

    // 4. Real-copper Signal Integrity verification via WaffleSI (reference-plane voids, split crossings, return-path vias).
    let siSummary = {checked: false, nets: 0, reference_voids: 0, return_path_issues: 0, diff_pair_issues: 0, items: []};
    const SI = globalThis.WaffleSI;
    if (plan.transplantedNets.size && !SI?.analyze) report("Signal integrity", "The signal integrity module is not loaded");
    else if (plan.transplantedNets.size) {
      try {
        const rep = SI.analyze(targetDoc, defs, {project: targetProject, nets: [...plan.transplantedNets]});
        const voids = (rep.events || []).filter(e => e.kind === "void" || e.kind === "split-crossing" || e.kind === "split" || e.kind === "no-reference" || e.kind === "partial");
        const retIssues = (rep.returns || []).filter(r => r.status && r.status !== "ok");
        const pairIssues = (rep.pairs || []).filter(p => p.status && p.status !== "ok");
        const items = [
          ...voids.slice(0, 20).map(e => ({kind: "reference_" + e.kind, net: e.net, layer: e.layer || null, at: e.at ? [round(e.at[0], 3), round(e.at[1], 3)] : null})),
          ...retIssues.slice(0, 20).map(r => ({kind: "return_path", net: r.net, status: r.status, at: r.at ? [round(r.at[0], 3), round(r.at[1], 3)] : null})),
          ...pairIssues.slice(0, 10).map(d => ({kind: "diff_pair", name: d.name, skew: round(d.skew, 4), uncoupled: round(d.uncoupled, 4), status: d.status})),
        ];
        siSummary = {
          checked: true,
          nets: (rep.nets || []).length,
          reference_voids: voids.length,
          return_path_issues: retIssues.length,
          diff_pair_issues: pairIssues.length,
          items,
        };
      } catch (err) { report("Signal integrity", err); }
    }

    // 5. Scoped DRC check via shared drcOf callback (adopts sourceFill pours + respects WaffleDRCWaivers).
    let drcSummary = {checked: false, block_violations: 0, block_waived: 0, total_violations: 0, items: []};
    try {
      let drc = null;
      if (typeof options.drcOf === "function") {
        drc = options.drcOf(targetDoc);
      } else if (globalThis.WaffleDRC?.batch && globalThis.WaffleRules) {
        if (targetDoc.pcbDrawing?.sourceFill) globalThis.WafflePolygonPour?.adopt?.(targetDoc, defs, {project: targetProject});
        const rules = WaffleRules.stored(targetDoc, targetProject) || WaffleRules.defaults();
        const connections = () => globalThis.WaffleConnectivity ? WaffleConnectivity.inspect(targetDoc, defs, undefined, {project: targetProject}) : null;
        drc = WaffleDRC.batch(targetDoc, defs, rules, {limit: 500, connections, project: targetProject});
      }
      if (drc) {
        const waivedSet = new Set();
        if (targetDoc.drcWaivers?.length && globalThis.WaffleDRCWaivers) {
          for (const {violation} of WaffleDRCWaivers.split(targetDoc, drc.violations || []).waived) waivedSet.add(violation);
        }
        const roomId = plan.room?.id;
        const touching = (drc.violations || []).filter(v =>
          blockItemIds.has(v.id) || blockItemIds.has(v.otherId) || (roomId && v.room === roomId)
        );
        const active = touching.filter(v => !waivedSet.has(v));
        drcSummary = {
          checked: true,
          block_violations: active.length,
          block_waived: touching.length - active.length,
          total_violations: drc.total,
          items: active.slice(0, 50).map(v => ({
            type: v.type,
            rule: v.ruleName,
            title: v.title,
            id: v.id ?? null,
            other_id: v.otherId ?? null,
            ...(v.actual != null ? {actual: round(v.actual, 4), required: round(v.required, 4)} : {}),
            ...(v.at ? {at: [round(v.at[0], 3), round(v.at[1], 3)]} : {}),
          })),
        };
      } else report("DRC", "no DRC result");
    } catch (err) { report("DRC", err); }

    const failingImpedance = impedanceItems.filter(x => !x.within_tolerance);
    const ok = warnings.length === 0 && failingImpedance.length === 0 && currentItems.length === 0 && drcSummary.block_violations === 0 &&
      siSummary.reference_voids === 0 && siSummary.return_path_issues === 0 && siSummary.diff_pair_issues === 0 && stackupWarnings.length === 0;
    return {
      ok,
      warnings,
      stackup_warnings: stackupWarnings,
      impedance: {checked: impedanceItems.length, failing: failingImpedance.length, items: impedanceItems},
      si: siSummary,
      current_capacity: {checked: currentChecked, failing: currentItems.length, items: currentItems.slice(0, 50)},
      drc: drcSummary,
    };
  }

  // ------------------------------------------------------------------ WaffleBlocks (waffle-block v2 & legacy v1) interop & validation
  function normalizeBlock(ab) {
    const isV2 = ab?.format === "waffle-block" && ab.version === 2;
    const isV1 = ab?.format === "atrium-block" && ab.version === 1;
    if ((!isV2 && !isV1) || !Array.isArray(ab.items)) {
      fail("This is not a Waffle layout block, or it comes from a newer Waffle.");
    }
    if ((isV1 || isV2) && globalThis.WaffleBlocks?.validate && ab.size) WaffleBlocks.validate(ab);
    if (isV2 && Array.isArray(ab.layersUsed) && Array.isArray(ab.nets) && ab.stackup && ab.counts) {
      return ab;
    }
    const defs = new Map((ab.library || []).map(d => [d.id, d]));
    const nets = new Set(), layers = new Set();
    const counts = {parts: 0, tracks: 0, arcs: 0, vias: 0, polygons: 0, cutouts: 0, keepouts: 0, pads: 0, graphics: 0, labels: 0};
    const components = [];
    for (const i of ab.items) {
      for (const n of itemNets(i)) nets.add(n);
      if (isCopperLayer(i.layer)) layers.add(i.layer);
      if (isCopperLayer(i.fromLayer)) layers.add(i.fromLayer);
      if (isCopperLayer(i.toLayer)) layers.add(i.toLayer);
      if (i.kind === "part") {
        counts.parts++;
        layers.add(i.layer === "Bottom" ? "Bottom" : "Top");
        const d = defs.get(i.def), fp = Waffle.placedFootprint(defs, i);
        components.push({
          ref: i.ref, value: i.value || "", footprint: fp?.name || d?.name || "",
          pads: (fp?.pads || []).filter(p => !p.thermalVia).length,
          at: [round(i.x, 3), round(i.y, 3)], angle: normAngle(i.angle || 0), side: i.layer === "Bottom" ? "Bottom" : "Top",
        });
      } else if (i.kind === "track") { counts.tracks++; if (i.arc) counts.arcs++; }
      else if (i.kind === "via") counts.vias++;
      else if (i.kind === "polygon") { if (i.cutout) counts.cutouts++; else counts.polygons++; }
      else if (i.kind === "pad") counts.pads++;
      else if (i.kind === "graphic") { if (i.keepout || i.layer === "Keep-Out") counts.keepouts++; else counts.graphics++; }
      else if (i.kind === "label") counts.labels++;
    }
    const [w, h] = ab.size || [10, 10];
    return {
      format: "waffle-block",
      version: 2,
      name: ab.name || "Layout block",
      source: ab.source || {project: "", document: "", documentId: null, origin: [0, 0], anchorRef: null},
      size: [round(w, 4), round(h, 4)],
      bounds: ab.bounds || [0, 0, round(w, 4), round(h, 4)],
      roomOutline: ab.roomOutline || [[-0.5, -0.5], [round(w + 0.5, 4), -0.5], [round(w + 0.5, 4), round(h + 0.5, 4)], [-0.5, round(h + 0.5, 4)]],
      layersUsed: ab.layersUsed || [...layers],
      nets: ab.nets || [...nets].sort(natural),
      counts: ab.counts || counts,
      components: ab.components || components,
      stackup: ab.stackup || {derived: true, thickness: 1.6, copperLayers: ["Top", "Bottom"], copper: [], layers: [], drillPairs: [], impedanceProfiles: []},
      rules: ab.rules || {netClasses: {}, diffPairs: [], rules: [], signals: [], impedanceSpecs: []},
      library: A().clone(ab.library || []),
      items: A().clone(ab.items),
      ...(ab.blobs ? {blobs: A().clone(ab.blobs)} : {}),
      ...(ab.bodyModels ? {bodyModels: A().clone(ab.bodyModels)} : {}),
      ...(ab.schematic ? {schematic: A().clone(ab.schematic)} : {}),
    };
  }

  function toWaffleBlock(block) {
    const allowed = new Set(["part", "track", "via", "pad", "graphic", "label", "polygon"]);
    const [bx0, by0, bx1, by1] = block.bounds || [0, 0, block.size?.[0] || 1, block.size?.[1] || 1];
    // Preserve [0, 0] anchor origin when anchorRef is set; otherwise shift bottom-left to [0, 0].
    const shiftX = block.source?.anchorRef ? 0 : bx0;
    const shiftY = block.source?.anchorRef ? 0 : by0;
    const items = [];
    const usedDefs = new Set();
    const idMap = new Map();
    for (const src of block.items || []) {
      if (!allowed.has(src.kind)) continue;
      const copy = A().clone(src);
      delete copy._wasMirrored;
      delete copy.sourceRecord;
      const newId = "item-" + (items.length + 1);
      if (src.id != null) idMap.set(src.id, newId);
      copy.id = newId;
      if (copy.kind === "part") { delete copy.link; usedDefs.add(copy.def); }
      if (shiftX || shiftY) A().moveItem(copy, -shiftX, -shiftY);
      items.push(copy);
    }
    remapLinks(items, idMap);
    const library = (block.library || []).filter(d => usedDefs.has(d.id)).map(d => {
      const c = A().clone(d);
      delete c._wasMirrored;
      return c;
    });
    if (!items.length) return null;
    const shiftedRoom = (block.roomOutline || []).map(p => [round(p[0] - shiftX, 4), round(p[1] - shiftY, 4)]);
    const out = {
      format: "waffle-block",
      version: 2,
      name: block.name || "Layout block",
      size: [Math.max(0.1, round(bx1 - bx0, 4)), Math.max(0.1, round(by1 - by0, 4))],
      bounds: [round(bx0 - shiftX, 4), round(by0 - shiftY, 4), round(bx1 - shiftX, 4), round(by1 - shiftY, 4)],
      ...(shiftedRoom.length >= 3 ? {roomOutline: shiftedRoom} : {}),
      ...(block.source ? {source: {...A().clone(block.source), origin: [0, 0]}} : {}),
      ...(block.layersUsed ? {layersUsed: [...block.layersUsed]} : {}),
      ...(block.nets ? {nets: [...block.nets]} : {}),
      ...(block.counts ? {counts: A().clone(block.counts)} : {}),
      ...(block.stackup ? {stackup: A().clone(block.stackup)} : {}),
      ...(block.rules ? {rules: A().clone(block.rules)} : {}),
      ...(block.blobs ? {blobs: A().clone(block.blobs)} : {}),
      ...(block.bodyModels ? {bodyModels: A().clone(block.bodyModels)} : {}),
      ...(block.schematic ? {schematic: A().clone(block.schematic)} : {}),
      library,
      items,
    };
    return WaffleBlocks.validate(out);
  }

  function validateBlock(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("Layout block must be an object.");
    if (raw.format === "waffle-block" && Number.isInteger(raw.version) && raw.version > 2) {
      fail("This layout block was created by a newer version of Waffle (version " + raw.version + ").");
    }
    return normalizeBlock(raw);
  }

  // Exact O(P) rigid-alignment certificate for pairwise inter-pin distance parity (tolerance 0.35 mm):
  // by the triangle inequality, |d(a_i,a_j) - d(b_i,b_j)| <= err[i] + err[j], so 2*maxErr <= 0.35 certifies
  // zero swaps without an O(P^2) scan; otherwise only pairs with err[i] + err[j] > 0.35 need exact checking.
  function hasPinoutSwap(sByNum, tByNum, nums) {
    const n = nums.length, a = new Array(n), b = new Array(n);
    let cx1 = 0, cy1 = 0, cx2 = 0, cy2 = 0;
    for (let i = 0; i < n; i++) {
      a[i] = sByNum.get(nums[i]); b[i] = tByNum.get(nums[i]);
      cx1 += a[i].x; cy1 += a[i].y; cx2 += b[i].x; cy2 += b[i].y;
    }
    cx1 /= n; cy1 /= n; cx2 /= n; cy2 /= n;
    let bestMax = Infinity, bestErr = null, worstIdx = 0;
    for (const mirror of [1, -1]) {
      let cc = 0, ss = 0;
      for (let i = 0; i < n; i++) {
        const dx1 = a[i].x - cx1, dy1 = mirror * (a[i].y - cy1), dx2 = b[i].x - cx2, dy2 = b[i].y - cy2;
        cc += dx1 * dx2 + dy1 * dy2; ss += dx1 * dy2 - dy1 * dx2;
      }
      const norm = Math.hypot(cc, ss), c = norm > 1e-12 ? cc / norm : 1, s = norm > 1e-12 ? ss / norm : 0;
      const err = new Float64Array(n);
      let maxE = 0, wIdx = 0;
      for (let i = 0; i < n; i++) {
        const dx1 = a[i].x - cx1, dy1 = mirror * (a[i].y - cy1);
        const e = Math.hypot(c * dx1 - s * dy1 - (b[i].x - cx2), s * dx1 + c * dy1 - (b[i].y - cy2));
        err[i] = e;
        if (e > maxE) { maxE = e; wIdx = i; }
      }
      if (maxE < bestMax) { bestMax = maxE; bestErr = err; worstIdx = wIdx; }
    }
    const tol = 0.35, guard = tol - 1e-9;
    if (2 * bestMax <= guard) return false;
    const differs = (i, j) => Math.abs(Math.hypot(a[i].x - a[j].x, a[i].y - a[j].y) - Math.hypot(b[i].x - b[j].x, b[i].y - b[j].y)) > tol;
    for (let j = 0; j < n; j++) if (j !== worstIdx && bestErr[worstIdx] + bestErr[j] > guard && differs(worstIdx, j)) return true;
    const cand = [];
    for (let i = 0; i < n; i++) if (i !== worstIdx && bestErr[i] + bestMax > guard) cand.push(i);
    for (let p = 0; p < cand.length; p++) {
      const i = cand[p], ei = bestErr[i];
      for (let q = p + 1; q < cand.length; q++) {
        const j = cand[q];
        if (ei + bestErr[j] > guard && differs(i, j)) return true;
      }
    }
    return false;
  }

  function compareFootprints(srcDef, targetDef, srcPart = null, targetPart = null) {
    // Either definition may come from a block outside the library: ask the owner with that one definition.
    const cleanPads = (def, part) => (A().placedFootprint({[def?.id]: def}, {...part, def: def?.id})?.pads || []).filter(p => !p.thermalVia);
    const sp = cleanPads(srcDef, srcPart), tp = cleanPads(targetDef, targetPart);
    const sNums = new Set(sp.map(p => String(p.number ?? "")).filter(Boolean));
    const tNums = new Set(tp.map(p => String(p.number ?? "")).filter(Boolean));
    const missingPins = [...sNums].filter(n => !tNums.has(n)).sort(natural);
    const extraPins = [...tNums].filter(n => !sNums.has(n)).sort(natural);
    const isTht = p => ((p.drill || 0) > 0 && p.plated !== false) || p.layer === "Multi";
    const sTht = sp.some(isTht), tTht = tp.some(isTht);
    const padSpan = pads => {
      if (!pads.length) return [0, 0];
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of pads) {
        const rad = ((p.angle || 0) * Math.PI) / 180;
        const c = Math.abs(Math.cos(rad)), s = Math.abs(Math.sin(rad));
        const hw = ((p.w || 0) * c + (p.h || 0) * s) / 2;
        const hh = ((p.w || 0) * s + (p.h || 0) * c) / 2;
        if (p.x - hw < x0) x0 = p.x - hw;
        if (p.y - hh < y0) y0 = p.y - hh;
        if (p.x + hw > x1) x1 = p.x + hw;
        if (p.y + hh > y1) y1 = p.y + hh;
      }
      return [round(x1 - x0, 3), round(y1 - y0, 3)];
    };
    const sSpan = padSpan(sp), tSpan = padSpan(tp);
    const reasons = [];
    if (sp.length !== tp.length) reasons.push("pad_count");
    if (missingPins.length || extraPins.length) reasons.push("pin_numbers");
    if (sTht !== tTht) reasons.push("mount_type");
    // Compare sorted span dimensions so 90 deg footprint orientation does not false-positive.
    const sSorted = [...sSpan].sort((a, b) => a - b), tSorted = [...tSpan].sort((a, b) => a - b);
    if (sp.length && tp.length && (Math.abs(sSorted[0] - tSorted[0]) > 0.5 || Math.abs(sSorted[1] - tSorted[1]) > 0.5)) {
      reasons.push("pad_geometry");
    } else if (!reasons.length && sp.length >= 2 && sNums.size === sp.length && tNums.size === tp.length) {
      // Check pairwise inter-pin distances for matching pin numbers (invariant to rigid rotation/translation/flip) to catch swapped pinouts!
      const sByNum = new Map(sp.map(p => [String(p.number), p]));
      const tByNum = new Map(tp.map(p => [String(p.number), p]));
      if (hasPinoutSwap(sByNum, tByNum, [...sNums])) reasons.push("pinout_positions");
    }
    return {
      match: reasons.length === 0,
      reasons,
      source_pads: sp.length,
      target_pads: tp.length,
      ...(missingPins.length ? {missing_pins: missingPins} : {}),
      ...(extraPins.length ? {extra_pins: extraPins} : {}),
      ...(sTht !== tTht ? {source_mount: sTht ? "THT" : "SMD", target_mount: tTht ? "THT" : "SMD"} : {}),
      source_size_mm: sSpan,
      target_size_mm: tSpan,
    };
  }

  // ------------------------------------------------------------------ transplant()
  function transplant(targetProject, rawBlock, o = {}) {
    const block = validateBlock(rawBlock);
    const targetDoc = boardFor(targetProject, o.document_id);
    const targetDefs = defsMap(targetProject);
    const targetStack = captureStackup(targetDoc, targetDefs);

    const side = o.side || "Top";
    if (side !== "Top" && side !== "Bottom") fail("side must be Top or Bottom.");
    const flipSide = side === "Bottom";
    const rotation = o.rotation != null ? Number(o.rotation) : 0;
    if (!Number.isFinite(rotation)) fail("rotation must be a finite number in degrees.");
    const at = o.at || [0, 0];
    if (!finitePt(at)) fail("at must be [x, y] in mm.");

    const bindExisting = o.bind_existing !== false;
    const createMissing = o.create_missing !== false;
    const lock = o.lock !== false;
    const createRoom = o.create_room !== false;
    const replaceExistingCopper = !!o.replace_existing_copper;
    const importRules = o.import_rules !== false;
    const repour = o.repour !== false;
    const unmappedPolicy = o.unmapped_nets || "prefix"; // "prefix" | "keep" | "skip"
    if (!["prefix", "keep", "skip"].includes(unmappedPolicy)) fail("unmapped_nets must be prefix, keep, or skip.");

    const layerInfo = buildLayerMap(block, targetStack, o.layer_map || null, !!o.auto_map_layers, flipSide);
    const xform = A().boardTransform([0, 0], at, rotation, flipSide, layerInfo.innerCount);
    const placeFn = xform.at;

    const compMapInput = o.component_map && typeof o.component_map === "object" ? o.component_map : {};
    const netMapInput = o.net_map && typeof o.net_map === "object" ? o.net_map : {};

    // Index existing target parts by ref and id.
    const existingByRef = new Map();
    const existingById = new Map();
    for (const item of targetDoc.items) {
      if (item.kind !== "part") continue;
      existingByRef.set(item.ref, item);
      existingById.set(item.id, item);
    }

    const srcDefs = new Map((block.library || []).map(d => [d.id, d]));
    const nextRefRaw = P().refAllocator(targetProject);
    const usedRefs = new Set(A().everyDocument(targetProject).flatMap(d => d.items.filter(i => i.kind === "part").map(i => i.ref.toUpperCase())));
    const allocRef = refHint => {
      const prefix = A().designatorPrefix ? A().designatorPrefix(refHint) : (String(refHint || "").match(/^(.*?)(?:\d+[a-z]?)$/i)?.[1] || "U");
      let cand = nextRefRaw(prefix);
      while (usedRefs.has(cand.toUpperCase())) cand = nextRefRaw(prefix);
      return cand;
    };

    const blockParts = block.items.filter(i => i.kind === "part");
    const bound = []; // {src, targetPart, footprintMatch}
    const toCreate = []; // {src, targetRef}
    const skippedParts = [];
    const footprintMismatches = [];
    const componentMapping = {};
    const claimedTargetIds = new Set();

    // 1. Resolve each source block part -> existing target part (bind) OR new part (create).
    for (const sp of blockParts) {
      const mapped = Object.hasOwn(compMapInput, sp.ref) ? compMapInput[sp.ref] : null;
      let targetPart = null;
      if (bindExisting && mapped) {
        targetPart = existingByRef.get(mapped) || existingById.get(mapped) || null;
      } else if (bindExisting && !mapped && !createMissing) {
        targetPart = existingByRef.get(sp.ref) || null;
      }

      if (targetPart) {
        if (claimedTargetIds.has(targetPart.id)) fail("Multiple source components map to the same target component " + targetPart.ref + ".");
        if (targetPart.locked === true) {
          skippedParts.push({source: sp.ref, target: targetPart.ref, reason: "Target component is locked."});
          continue;
        }
        claimedTargetIds.add(targetPart.id);
        const cmp = compareFootprints(srcDefs.get(sp.def), targetDefs.get(targetPart.def), sp, targetPart);
        if (!cmp.match) footprintMismatches.push({source: sp.ref, target: targetPart.ref, ...cmp});
        bound.push({src: sp, targetPart, match: cmp.match});
        componentMapping[sp.ref] = targetPart.ref;
      } else if (createMissing) {
        let targetRef = mapped ? String(mapped) : null;
        if (targetRef && usedRefs.has(targetRef.toUpperCase())) {
          targetRef = allocRef(targetRef);
        } else if (!targetRef) {
          targetRef = allocRef(sp.ref);
        }
        usedRefs.add(targetRef.toUpperCase());
        toCreate.push({src: sp, targetRef});
        componentMapping[sp.ref] = targetRef;
      } else {
        skippedParts.push({source: sp.ref, target: mapped || null, reason: "No matching target component and create_missing is false."});
      }
    }

    // 2. Build net mapping: explicit net_map > pad-inferred from bound ECO parts > unmapped policy.
    const inferred = new Map();
    for (const {src, targetPart} of bound) {
      for (const [pad, sNet] of Object.entries(src.pinNets || {})) {
        if (!sNet) continue;
        const tNet = targetPart.pinNets?.[pad];
        if (!tNet) continue;
        if (!inferred.has(sNet)) inferred.set(sNet, new Set());
        inferred.get(sNet).add(tNet);
      }
    }

    const existingNets = new Set();
    for (const doc of targetProject.documents) {
      for (const i of doc.items) {
        if (i.net) existingNets.add(i.net);
        if (A().netTagName(i)) existingNets.add(A().netTagName(i));
        for (const n of Object.values(i.pinNets || {})) if (n) existingNets.add(n);
      }
    }

    let netPrefix = o.net_prefix;
    if (netPrefix == null) {
      let n = 1;
      while (block.nets.some(s => existingNets.has("BLK" + n + "_" + s))) n++;
      netPrefix = "BLK" + n + "_";
    }

    const netMap = new Map();
    const netConflicts = [];
    const unmappedNets = [];
    for (const sNet of block.nets) {
      if (Object.hasOwn(netMapInput, sNet)) {
        netMap.set(sNet, String(netMapInput[sNet]));
      } else if (inferred.get(sNet)?.size === 1) {
        netMap.set(sNet, [...inferred.get(sNet)][0]);
      } else if (inferred.get(sNet)?.size > 1) {
        netConflicts.push({source: sNet, candidates: [...inferred.get(sNet)].sort(natural)});
        if (unmappedPolicy === "prefix") netMap.set(sNet, netPrefix + sNet);
        else if (unmappedPolicy === "keep") netMap.set(sNet, sNet);
      } else {
        unmappedNets.push(sNet);
        if (unmappedPolicy === "prefix") netMap.set(sNet, netPrefix + sNet);
        else if (unmappedPolicy === "keep") netMap.set(sNet, sNet);
      }
    }
    for (const [k, v] of Object.entries(netMapInput)) {
      if (!netMap.has(k)) netMap.set(k, String(v));
    }
    const resolveNet = net => {
      if (!net) return net ?? "";
      if (netMap.has(net)) return netMap.get(net);
      if (unmappedPolicy === "skip") return undefined;
      return unmappedPolicy === "prefix" ? netPrefix + net : net;
    };

    // 3. Prepare library definitions for created parts (reusing matching defs when identical).
    const defIdMap = new Map();
    const defMatcher = P().definitionMatcher(targetProject.library);
    const ensureDef = srcDefId => {
      if (defIdMap.has(srcDefId)) return defIdMap.get(srcDefId);
      const raw = srcDefs.get(srcDefId);
      if (!raw) fail("Missing library definition " + srcDefId + " in block.");
      const clean = A().clone(raw);
      delete clean._wasMirrored;
      if (clean.footprint) remapFootprintInnerLayers(clean.footprint, layerInfo.rawMapping);
      if (Array.isArray(clean.footprints)) {
        for (const fp of clean.footprints) remapFootprintInnerLayers(fp, layerInfo.rawMapping);
      }
      const hit = defMatcher.match(clean);
      let id;
      if (hit) {
        id = hit.id;
      } else {
        clean.id = A().id();
        targetProject.library.push(clean);
        targetDefs.set(clean.id, clean);
        defMatcher.add(clean);
        id = clean.id;
      }
      defIdMap.set(srcDefId, id);
      return id;
    };

    // 4. Compute transformed room polygon (and optionally clear unlocked existing copper inside it).
    const roomPoints = (block.roomOutline || []).map(placeFn);
    let removedCopper = 0;
    if (replaceExistingCopper && roomPoints.length >= 3) {
      const tempRoom = {points: roomPoints};
      const gone = new Set();
      for (const item of targetDoc.items) {
        if (!COPPER_KINDS.has(item.kind) || item.locked === true) continue;
        if (R().within(tempRoom, R().itemPoints(item))) gone.add(item.id);
      }
      if (gone.size) {
        targetDoc.items = targetDoc.items.filter(i => !gone.has(i.id));
        removedCopper = gone.size;
      }
    }

    // 4b. Carry embedded 3D STEP model blobs from block into target project (WafflePastePlan parity).
    if (block.blobs && typeof block.blobs === "object") {
      targetProject.blobs ||= {};
      for (const [k, v] of Object.entries(block.blobs)) {
        if (!Object.hasOwn(targetProject.blobs, k)) targetProject.blobs[k] = v;
      }
    }

    // Re-key groupId / unionId while keeping Waffle's kind prefixes ("union:", "fence:", "teardrop:", "logo-").
    const groupIds = new Map(), unionIds = new Map(), itemIdMap = new Map();
    const regroup = (map, g) => {
      if (!map.has(g)) {
        const m = /^([A-Za-z]+[:-])/.exec(String(g));
        map.set(g, (m ? m[1] : "") + A().id());
      }
      return map.get(g);
    };

    const transplantedPartIds = [];
    const transplantedIds = [];
    const transplantedTracks = [];
    const transplantedPolygons = [];
    const transplantedNets = new Set();
    const partLinks = new Map(); // source ref -> part.link (for schematic linking)
    const counts = {parts_bound: 0, parts_created: 0, tracks: 0, vias: 0, collapsed_vias: 0, polygons: 0, keepouts: 0, pads: 0, graphics: 0, labels: 0, rules_added: 0, schematic_parts: 0, schematic_wires: 0};

    // 5. Bound ECO parts.
    const placing = [];   // steps 5 and 6: where each part goes
    const placeAs = (id, src) => placing.push({id, to: {side: (src.layer === "Bottom") !== flipSide ? "Bottom" : "Top", ...A().transformItem({x: src.x, y: src.y, angle: src.angle || 0}, xform),
      over: A().pcbMirror.turned(srcDefs.get(src.def), srcDefs, src) !== flipSide}});
    for (const {src, targetPart} of bound) {
      itemIdMap.set(src.id, targetPart.id);
      placeAs(targetPart.id, src);
      if (src.unionId != null) targetPart.unionId = regroup(unionIds, src.unionId);
      if (lock) targetPart.locked = true;
      transplantedPartIds.push(targetPart.id);
      transplantedIds.push(targetPart.id);
      if (targetPart.link) partLinks.set(src.ref, targetPart.link);
      for (const n of Object.values(targetPart.pinNets || {})) if (n) transplantedNets.add(n);
      counts.parts_bound++;
    }

    // 6. Create new parts.
    const created = [];
    for (const {src, targetRef} of toCreate) {
      const copy = A().clone(src);
      P().newInstance(copy);
      itemIdMap.set(src.id, copy.id);
      copy.ref = targetRef;
      copy.def = ensureDef(src.def);
      placeAs(copy.id, src);
      if (copy.groupId != null) copy.groupId = regroup(groupIds, copy.groupId);
      if (copy.unionId != null) copy.unionId = regroup(unionIds, copy.unionId);
      if (copy.pinNets) {
        const remapped = {};
        for (const [pad, net] of Object.entries(copy.pinNets)) {
          const tn = resolveNet(net);
          remapped[pad] = tn === undefined ? "" : tn;
          if (remapped[pad]) transplantedNets.add(remapped[pad]);
        }
        copy.pinNets = remapped;
      }
      if (lock) copy.locked = true;
      targetDoc.items.push(copy);
      created.push(copy);
      transplantedPartIds.push(copy.id);
      transplantedIds.push(copy.id);
      partLinks.set(src.ref, copy.link);
      counts.parts_created++;
    }
    WaffleBoardEdit.place(targetDoc, targetProject, placing, targetDefs);
    WaffleBodyModels.add(targetDoc, created, block);

    // 7. Create copper, vias, polygons, cutouts, keepouts, pads, graphics, labels.
    const createdNonParts = [];
    for (const src of block.items) {
      if (src.kind === "part") continue;
      const net = src.net != null ? resolveNet(src.net) : null;
      if (src.net && net === undefined) continue;
      let copy = A().clone(src);
      P().newInstance(copy);
      itemIdMap.set(src.id, copy.id);
      if (copy.groupId != null) copy.groupId = regroup(groupIds, copy.groupId);
      if (copy.unionId != null) copy.unionId = regroup(unionIds, copy.unionId);
      if (src.net != null) {
        copy.net = net;
        if (net) transplantedNets.add(net);
      }
      const origLayer = copy.layer;
      // First apply source->target copper layer mapping (pre-mirror), then delegate full geometry + mirror transform to Waffle.transformItem.
      remapItemLayersPreMirror(copy, layerInfo.rawMapping);
      copy = A().transformItem(copy, xform, WaffleLayers.boardLayer);
      if (copy.kind === "via") {
        if (normalizeViaSpan(copy)) counts.collapsed_vias++;
        counts.vias++;
      } else if (copy.kind === "polygon") {
        // powerPlane metadata is only valid on Inner layers in model.js validation.
        if (copy.powerPlane && !/^Inner /.test(copy.layer || "")) delete copy.powerPlane;
        counts.polygons++;
        transplantedPolygons.push(copy.id);
      } else if (copy.kind === "track") {
        counts.tracks++;
        transplantedTracks.push({id: copy.id, net: copy.net || "", sourceLayer: origLayer, targetLayer: copy.layer, width: copy.width || 0});
      } else if (copy.kind === "pad") {
        counts.pads++;
      } else if (copy.kind === "graphic") {
        if (copy.keepout || copy.layer === "Keepout" || copy.layer === "Keep-Out") counts.keepouts++; else counts.graphics++;
      } else if (copy.kind === "label") {
        counts.labels++;
      }
      if (lock && (COPPER_KINDS.has(copy.kind) || copy.keepout)) copy.locked = true;
      targetDoc.items.push(copy);
      createdNonParts.push(copy);
      transplantedIds.push(copy.id);
    }

    // Remap teardrop and dimension references onto their newly minted target IDs (WafflePastePlan parity).
    remapLinks(createdNonParts, itemIdMap);

    // 8. Wrap transplanted components and copper in a locked room.
    let room = null;
    if (createRoom && (transplantedPartIds.length || roomPoints.length >= 3)) {
      const partIdSet = new Set(transplantedPartIds);
      const parts = targetDoc.items.filter(i => i.kind === "part" && partIdSet.has(i.id));
      const pts = roomPoints.length >= 3 ? roomPoints : R().around(parts, targetDefs, 1);
      if (pts) {
        const roomName = R().uniqueName(targetDoc, o.room_name || block.name || "Transplanted block");
        room = R().make({name: roomName, points: pts, members: transplantedPartIds});
        if (lock) room.locked = true;
        (targetDoc.rooms ||= []).push(room);
      }
    }

    // 9. Import remapped local design rules, net classes, and diff pairs.
    if (importRules && block.rules && globalThis.WaffleRules) {
      const book = A().clone(WaffleRules.effective(targetDoc, targetProject));
      let added = 0;
      for (const [cls, members] of Object.entries(block.rules.netClasses || {})) {
        const mapped = members.map(resolveNet).filter(Boolean);
        if (!mapped.length) continue;
        book.netClasses ||= {};
        const existing = new Set(book.netClasses[cls] || []);
        for (const n of mapped) existing.add(n);
        book.netClasses[cls] = [...existing];
        added++;
      }
      const usedPairNames = new Set((book.diffPairs || []).map(x => String(x?.name || "").toLowerCase()));
      const usedPairNets = new Set((book.diffPairs || []).flatMap(x => [x?.positive, x?.negative]).filter(Boolean));
      const existingPairByKey = new Map((book.diffPairs || []).map(x => [x.positive + "\u0000" + x.negative, x]));
      const pairNameMap = new Map();
      for (const dp of block.rules.diffPairs || []) {
        const pos = resolveNet(dp.positive), neg = resolveNet(dp.negative);
        if (!pos || !neg || pos === neg) continue;
        book.diffPairs ||= [];
        const pairKey = pos + "\u0000" + neg;
        const existingPair = existingPairByKey.get(pairKey);
        if (existingPair) {
          if (dp.name) pairNameMap.set(dp.name, existingPair.name);
          continue;
        }
        if (usedPairNets.has(pos) || usedPairNets.has(neg)) continue;
        const basePair = (o.room_name || block.name || "BLK").replace(/[^A-Za-z0-9_]+/g, "_") + "_" + (dp.name || "DP");
        let name = basePair, dn = 2;
        while (usedPairNames.has(name.toLowerCase())) name = basePair + "_" + (dn++);
        usedPairNames.add(name.toLowerCase());
        usedPairNets.add(pos);
        usedPairNets.add(neg);
        const createdPair = {name, positive: pos, negative: neg};
        book.diffPairs.push(createdPair);
        existingPairByKey.set(pairKey, createdPair);
        if (dp.name) pairNameMap.set(dp.name, name);
        added++;
      }
      const usedRuleNames = new Set((book.list || []).map(r => String(r?.name || "").toLowerCase()));
      for (const rule of block.rules.rules || []) {
        const copy = A().clone(rule);
        const remapScope = sc => {
          if (!sc || typeof sc !== "object") return sc;
          if (sc.kind === "net") {
            const tn = resolveNet(sc.value);
            return tn ? {...sc, value: tn} : null;
          }
          if (sc.kind === "component") {
            const tr = componentMapping[sc.value];
            return tr ? {...sc, value: tr} : null;
          }
          if (sc.kind === "diffpair" || sc.kind === "diffPair") {
            const tp = pairNameMap.get(sc.value);
            return tp ? {...sc, value: tp} : null;
          }
          if (typeof sc.source === "string") {
            const remappedSource = remapQuerySource(sc.source, netMap, componentMapping, layerInfo.mapping);
            // Strip source-project bindings whose spans/docIds/itemIds are invalid after remapping.
            const next = {...sc, source: remappedSource};
            delete next.bindings;
            return next;
          }
          return sc;
        };
        const sc1 = remapScope(copy.scope);
        const sc2 = copy.scope2 ? remapScope(copy.scope2) : undefined;
        if (!sc1 || (copy.scope2 && !sc2)) continue;
        if (copy.layers && typeof copy.layers === "object" && !Array.isArray(copy.layers)) {
          const remappedLayers = {};
          for (const [lk, lv] of Object.entries(copy.layers)) {
            remappedLayers[layerInfo.resolveLayer(lk)] = lv;
          }
          copy.layers = remappedLayers;
        }
        copy.id = A().id();
        const baseName = (block.name || "Block") + " · " + (copy.name || copy.type);
        let rName = baseName, rn = 2;
        while (usedRuleNames.has(rName.toLowerCase())) rName = baseName + " (" + (rn++) + ")";
        usedRuleNames.add(rName.toLowerCase());
        copy.name = rName;
        copy.scope = sc1;
        if (sc2) copy.scope2 = sc2;
        book.list.push(copy);
        added++;
      }
      if (added) {
        WaffleRules.store(targetDoc, targetProject, book);
        counts.rules_added = added;
      }
    }

    // 10. Optional schematic sub-circuit instantiation (creates a new sheet or appends to chosen sheet).
    let schematicResult = null;
    if (o.instantiate_schematic && block.schematic?.items?.length) {
      let sheet;
      if (o.schematic_sheet) {
        sheet = A().findDocument(targetProject, o.schematic_sheet, "schematic");
        if (!sheet) fail("No schematic sheet " + o.schematic_sheet + ".");
      } else {
        const usedNames = new Set(targetProject.documents.map(d => d.name));
        let base = block.name || "Transplanted block", name = base, k = 2;
        while (usedNames.has(name)) name = base + " (" + (k++) + ")";
        sheet = A().projectSheet(targetProject, name);
        sheet.grid = block.schematic.grid || 2.54;
        targetProject.documents.push(sheet);
      }
      const schDefMap = new Map();
      for (const sd of block.schematic.library || []) {
        const clean = A().clone(sd);
        const hit = defMatcher.match(clean);
        if (hit) schDefMap.set(sd.id, hit.id);
        else { clean.id = A().id(); targetProject.library.push(clean); defMatcher.add(clean); schDefMap.set(sd.id, clean.id); }
      }
      const offset = o.schematic_at && finitePt(o.schematic_at) ? o.schematic_at : [25.4, 25.4];
      for (const src of block.schematic.items) {
        const copy = A().clone(src);
        const blockRef = copy._blockRef;
        delete copy._blockRef;
        P().newInstance(copy);
        if (copy.kind === "part") {
          copy.def = schDefMap.get(src.def) || copy.def;
          copy.ref = componentMapping[blockRef] || copy.ref;
          if (partLinks.has(blockRef)) copy.link = partLinks.get(blockRef);
          counts.schematic_parts++;
        } else if (A().isNetTag(copy) || copy.kind === "wire") {
          // Net tags and named wires carry their net's block name: each takes the name the net maps to.
          for (const key of ["text", "net"]) {
            const tn = copy[key] && (key === "net" || A().netTagName(copy)) && resolveNet(copy[key]);
            if (tn) copy[key] = tn;
          }
          if (copy.kind === "wire") counts.schematic_wires++;
        }
        A().moveItem(copy, offset[0], offset[1]);
        sheet.items.push(copy);
      }
      schematicResult = {document_id: sheet.id, name: sheet.name, parts: counts.schematic_parts, wires: counts.schematic_wires};
    }
    // A created PCB part with no symbol on the new sheet stays unlinked from the schematic.
    const symbolRefs = new Set(schematicResult ? block.schematic.items.map(i => i._blockRef) : []);
    const unlinkedParts = toCreate.filter(c => !symbolRefs.has(c.src.ref)).map(c => c.targetRef);
    const warnings = unlinkedParts.length
      ? [unlinkedParts.length + (unlinkedParts.length === 1 ? " created PCB part has no schematic symbol and stays" : " created PCB parts have no schematic symbol and stay") + " unlinked (untrusted_design_text.unlinked_parts)."] : [];

    // 10b. Opt-in impedance trace-width adaptation on target stack-up (before repour & DRC verification).
    const adaptedTraces = [];
    if (o.adapt_impedance_widths && globalThis.WaffleImpedancePlan?.plan) {
      const S = ST();
      const targetStackNow = S ? S.get(targetDoc, defsMap(targetProject)) : null;
      const fabLimits = S?.fabLimits?.(targetDoc);
      if (targetStackNow) {
        const specByNet = new Map();
        const addAdaptSpec = (net, raw, extras = null) => {
          const parsed = parseImpedanceSpec(raw, extras);
          if (net && parsed && !specByNet.has(net)) specByNet.set(net, parsed);
        };
        for (const s of o.impedance_specs || []) addAdaptSpec(netMap.get(s.net) || s.net, s.spec || s, s);
        for (const s of block.rules?.impedanceSpecs || []) {
          const mapped = netMap.get(s.net);
          if (mapped) addAdaptSpec(mapped, s.spec);
        }
        for (const dp of block.rules?.diffPairs || []) {
          const z = /usb/i.test(dp.name || "") ? 90 : 100;
          if (netMap.has(dp.positive)) addAdaptSpec(netMap.get(dp.positive), {target: z, kind: "diff", tolerance: 10});
          if (netMap.has(dp.negative)) addAdaptSpec(netMap.get(dp.negative), {target: z, kind: "diff", tolerance: 10});
        }
        const widthCache = new Map();
        const planWidth = (layer, spec) => {
          const key = layer + "|" + spec.target + "|" + spec.kind + "|" + spec.structure;
          if (widthCache.has(key)) return widthCache.get(key);
          let row = null;
          try {
            const p = WaffleImpedancePlan.plan(targetStackNow, {
              target: spec.target, kind: spec.kind, structure: spec.structure,
              tolerance: spec.tolerance, layers: [layer],
            }, {limits: fabLimits, suggestions: false});
            row = p?.layers?.[0] || null;
          } catch {}
          widthCache.set(key, row);
          return row;
        };
        const tracksById = new Map(targetDoc.items.filter(i => i.kind === "track").map(i => [i.id, i]));
        for (const tr of transplantedTracks) {
          const spec = specByNet.get(tr.net);
          if (!spec || !(tr.width > 0)) continue;
          const oldSolved = solveTrackZ(targetStackNow, tr.targetLayer, tr.width, spec);
          const oldErr = oldSolved ? Math.abs(oldSolved.z - spec.target) / spec.target * 100 : Infinity;
          if (oldErr <= spec.tolerance + 1e-6) continue;
          const row = planWidth(tr.targetLayer, spec);
          if (!row?.reachable || !(row.width > 0)) continue;
          const item = tracksById.get(tr.id);
          if (!item) continue;
          const oldW = item.width;
          item.width = round(row.width, 4);
          tr.width = item.width;
          const evalSpec = spec.kind === "diff" && row.gap ? {...spec, gap: row.gap} : spec;
          const newSolved = solveTrackZ(targetStackNow, tr.targetLayer, item.width, evalSpec);
          adaptedTraces.push({
            id: tr.id, net: tr.net, layer: tr.targetLayer,
            old_width_mm: round(oldW, 4), new_width_mm: item.width,
            target_ohm: spec.target, old_z_ohm: oldSolved?.z ?? null, new_z_ohm: newSolved?.z ?? row.z ?? null,
            ...(spec.kind === "diff" && row.gap ? {recommended_gap_mm: round(row.gap, 4), diff_gap_note: "Differential trace width adapted; verify or adjust pair spacing to " + round(row.gap, 4) + " mm."} : {}),
          });
        }
      }
    }

    // 10c. What hangs off the objects moved or narrowed follows them now, not only when the commit ends: the pours below
    // fill around it, and the checks and the report are of the board as it stays.
    const finalDefs = defsMap(targetProject);
    globalThis.WaffleBoardEdit.settle(targetDoc, targetProject, finalDefs);

    // 11. Repour transplanted polygons automatically.
    const targetById = new Map(targetDoc.items.map(i => [i.id, i]));
    let pourResult = {repoured: 0, regions: 0, failed: []};
    const pourTargets = transplantedPolygons.filter(id => !targetById.get(id)?.cutout);
    if (repour && pourTargets.length) {
      const PP = globalThis.WafflePolygonPour;
      if (PP?.repourOne) {
        pourResult = PP.pourReport(PP.pourOutcome(PP.repourOne(targetDoc, finalDefs, pourTargets, {project: targetProject})));
      } else {
        pourResult.failed = R().repour(targetDoc, finalDefs, pourTargets).failed;
      }
    }

    const savedBlock = o.save_to_project_blocks ? saveToProject(targetProject, block, !!o.replace) : null;

    // Validate full target project after transplant.
    A().validate(targetProject);

    // 12. Post-transplant verification (stackup/impedance + real-copper SI + IPC-2152 + scoped DRC).
    const planState = {
      layerInfo,
      netMap,
      transplantedIds,
      transplantedTracks,
      transplantedNets,
      room,
    };
    const verification = o.verify !== false ? verifyTransplant(targetProject, targetDoc, block, planState, o) : null;

    const placedPts = [];
    for (const id of transplantedIds) {
      const item = targetById.get(id);
      const b = item && itemBox(item, finalDefs);
      if (b) placedPts.push([b[0], b[1]], [b[2], b[3]]);
    }
    const placedBounds = boxOfPoints(placedPts)?.map(v => round(v, 3)) || null;

    return {
      document_id: targetDoc.id,
      block_name: block.name,
      placement: {at: [round(at[0], 3), round(at[1], 3)], rotation: normAngle(rotation), side, bounds: placedBounds},
      room: room ? {id: room.id, name: room.name, locked: !!room.locked, members: transplantedPartIds.length} : null,
      locked: lock,
      removed_existing_copper: removedCopper,
      counts,
      layers: {
        source_layers: layerInfo.srcCopper,
        target_layers: layerInfo.dstCopper,
        mapping: layerInfo.mapping,
        warnings: layerInfo.warnings,
      },
      pours: pourResult,
      ...(adaptedTraces.length ? {adapted_traces: adaptedTraces} : {}),
      ...(savedBlock ? {saved_block: savedBlock} : {}),
      ...(schematicResult ? {schematic: schematicResult} : {}),
      ...(verification ? {verification} : {}),
      warnings,
      untrusted_design_text: {
        component_mapping: componentMapping,
        net_mapping: Object.fromEntries([...netMap.entries()].sort((a, b) => natural(a[0], b[0]))),
        unmapped_nets: unmappedNets,
        net_conflicts: netConflicts,
        skipped_components: skippedParts,
        footprint_mismatches: footprintMismatches,
        unlinked_parts: unlinkedParts,
      },
    };
  }

  // Store a block in project.layoutBlocks as a lossless waffle-block v2 (WaffleBlocks.store): replace overwrites
  // the stored block of the same name, otherwise the name is numbered.
  function saveToProject(project, block, replace) {
    const wb = toWaffleBlock(block);
    if (!wb) fail("The layout block has no PCB objects to save.");
    const replaced = WaffleBlocks.store(project, wb, replace);
    return {id: wb.id, name: wb.name, format: wb.format, version: wb.version, replaced};
  }

  return Object.freeze({extract, summarizeBlock, transplant, saveToProject, verifyTransplant, validateBlock, normalizeBlock, toWaffleBlock, compareFootprints});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleLayoutTransplant;
