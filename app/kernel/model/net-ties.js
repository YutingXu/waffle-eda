"use strict";
// Net ties (allowed shorts). A net-tie component deliberately joins two or more
// nets through its own copper, for example a star point between AGND and DGND
// or a Kelvin connection to a sense resistor (EasyEDA "copper bridging",
// Altium "net tie" components).
//
// Library format. A definition is a net tie when its footprint (or its symbol,
// or the definition itself) has netTie:true:
//   footprint: {netTie:true, netTieGroups:[["1","2"]], pads:[...], shapes:[...]}
//   symbol:    {netTie:true, netTieGroups:[["1","2"]], pins:[...]}
// netTieGroups lists the pad (pin) numbers joined by the tie's copper; without
// it every pad is in one group. Copper shapes of the footprint (paths or fills
// on a copper layer) are the tie's bridge: allowed-short copper.
//
// Rules, as used by connectivity.js, rules.js (DRC) and erc.js:
//  - different nets may meet in a tie's copper when each is represented by a
//    pad in the same group on that copper island;
//  - other contacts between different nets are shorts, including through bridge
//    copper outside the intended connection;
//  - clearance is not checked between the tie's own pads and bridge.
// Each net keeps its own ratsnest: the tie never makes net A count as routed
// through net B.
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
globalThis.WaffleNetTies = (() => {
  const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const COPPER = /^(Top|Bottom|Multi|Inner (?:[1-9]\d?|1[01]\d|12[0-6]))$/;

  // ---------------------------------------------------------------- library
  const flagged = g => !!g && g.netTie === true;
  const isTieDef = d => !!d && (d.netTie === true || flagged(d.footprint) || flagged(d.symbol));
  // Footprint ties (PCB): the footprint or the definition is flagged.
  const tieFootprint = d => !!d?.footprint && (flagged(d.footprint) || d.netTie === true);
  const tieSymbol = d => !!d?.symbol && (flagged(d.symbol) || d.netTie === true);
  function groups(def, kind = "pcb") {
    const g = kind === "pcb" ? def?.footprint : def?.symbol;
    const numbers = [...new Set(((kind === "pcb" ? g?.pads : g?.pins) || []).map(p => String(p.number ?? "")).filter(Boolean))];
    const raw = Array.isArray(g?.netTieGroups) ? g.netTieGroups : Array.isArray(def?.netTieGroups) ? def.netTieGroups : null;
    if (!raw) return numbers.length ? [numbers] : [];
    return raw.map(list => (Array.isArray(list) ? list : []).map(String).filter(n => numbers.includes(n))).filter(list => list.length);
  }
  // Problems with a net-tie definition, for library editors and imports.
  function check(def) {
    const out = [];
    if (!isTieDef(def)) return out;
    if (def.footprint) {
      const fp = def.footprint, g = groups(def, "pcb");
      if (!g.some(list => list.length >= 2)) out.push("A net tie footprint needs a pad group of at least two pads.");
      const seen = new Set();
      for (const list of g) for (const n of list) { if (seen.has(n)) out.push("Pad " + n + " is in more than one net tie group."); seen.add(n); }
      const bridge = (fp.shapes || []).filter(s => COPPER.test(s.layer || ""));
      if (!bridge.length && !g.some(list => list.length >= 2 && padsTouch(fp, list))) out.push("A net tie footprint needs copper (a track or fill on a copper layer) that joins its pads.");
      if (bridge.some(s => s.net)) out.push("Net tie copper takes its nets from the pads; remove the net from the copper shapes.");
    }
    return out;
  }
  function padsTouch(fp, list) {
    const pads = (fp.pads || []).filter(p => list.includes(String(p.number)));
    for (let i = 0; i < pads.length; i++) for (let j = i + 1; j < pads.length; j++) {
      const a = pads[i], b = pads[j];
      if (Math.abs(a.x - b.x) <= (a.w + b.w) / 2 && Math.abs(a.y - b.y) <= (a.h + b.h) / 2) return true;
    }
    return false;
  }
  // Flag a definition as a net tie (all pads in one group unless given).
  function mark(def, groupList) {
    for (const g of [def.footprint, def.symbol]) if (g) { g.netTie = true; if (groupList) g.netTieGroups = groupList.map(l => l.map(String)); }
    return def;
  }
  // A two-pad SMD net tie: two square pads joined by a bridge track of `width`.
  function make({id = "std-nettie-2", width = .25, pad = .6, gap = .5, layer = "Top"} = {}) {
    const half = gap / 2 + pad / 2, m = .3, u = 1.27, label = String(+width.toFixed(3));
    const pin = (n, x) => ({number: String(n), name: String(n), x, y: 0, electrical: 4});
    const path = (points, style, extra = {}) => ({kind: "path", points, style, closed: false, fill: false, ...extra});
    return {
      id, name: "Net Tie 2-pad " + label + " mm", category: "Net ties", prefix: "NT", value: "Net Tie",
      description: "Joins two nets through a " + label + " mm copper bridge (allowed short).",
      symbol: {netTie: true, netTieGroups: [["1", "2"]], pins: [pin(1, -2 * u), pin(2, 2 * u)],
        shapes: [path([[-2 * u, 0], [-.6 * u, 0]], "pin"), path([[2 * u, 0], [.6 * u, 0]], "pin"),
          {...path([[-.6 * u, 0], [.6 * u, 0]], "body"), width: .5}]},
      footprint: {name: "NetTie-2_SMD_" + label + "mm", netTie: true, netTieGroups: [["1", "2"]],
        pads: [{number: "1", x: -half, y: 0, w: pad, h: pad, drill: 0, shape: "rect", angle: 0},
          {number: "2", x: half, y: 0, w: pad, h: pad, drill: 0, shape: "rect", angle: 0}],
        shapes: [path([[-half, 0], [half, 0]], "copper", {layer, width}),
          // Silk outline clear of the mask openings (pad + 0.1 mm expansion + 0.1 mm silk-to-mask).
          {kind: "path", points: [[-half - pad / 2 - m, -pad / 2 - m], [half + pad / 2 + m, -pad / 2 - m], [half + pad / 2 + m, pad / 2 + m], [-half - pad / 2 - m, pad / 2 + m]], style: "silk", closed: true, fill: false, width: .12}]}
    };
  }
  const starter = () => make();

  // ---------------------------------------------------------------- board parts
  // A board part's definition with the footprint it is placed with (Waffle.placedDefinition).
  const defOf = (defs, item) => globalThis.Waffle.placedDefinition(defs, item);
  const isTiePart = (item, defs) => item?.kind === "part" && tieFootprint(defOf(defs, item));
  function partIds(doc, defs) {
    const out = new Set();
    for (const i of doc?.items || []) if (isTiePart(i, defs)) out.add(i.id);
    return out.size ? out : null;
  }
  const padNet = (part, pad) => own(part.pinNets, pad.number) ? part.pinNets[pad.number] || "" : pad.net || "";
  // Net-tie parts of a board: [{item, def, groups:[[numbers]], nets:[[net per pad]], tied:[net...]}].
  function parts(doc, defs) {
    const out = [];
    for (const item of globalThis.WafflePackedBoard.ofKind(doc?.items || [], "part")) {
      if (!isTiePart(item, defs)) continue;
      const def = defOf(defs, item), g = groups(def, "pcb"), pads = def.footprint.pads || [];
      const nets = g.map(list => list.map(n => { const p = pads.find(q => String(q.number) === n); return p ? padNet(item, p) : ""; }));
      out.push({item, def, groups: g, nets, tied: [...new Set(nets.flat().filter(Boolean))].sort()});
    }
    return out;
  }
  // DRC clearance between a tie's own pads and bridge, and between the bridge and
  // copper of the nets it ties, is not checked: that copper may touch. Features
  // carry the owning object id (the part) and a label ("Pad NT1-1", "Track …").
  function drcTies(doc, defs) {
    const map = new Map();
    for (const t of parts(doc, defs)) {
      const byPin = new Map(), groupNets = t.nets.map(list => new Set(list.filter(Boolean)));
      t.groups.forEach((pins, gi) => { for (const p of pins) byPin.set(String(p), gi); });
      const byNet = new Map();
      groupNets.forEach((set, gi) => { for (const n of set) { if (!byNet.has(n)) byNet.set(n, new Set()); byNet.get(n).add(gi); } });
      map.set(t.item.id, {byPin, groupNets, byNet, single: t.groups.length === 1});
    }
    if (!map.size) return null;
    const isPad = f => f.kind === "pad" || f.ck === "smd" || f.ck === "th" || f.ck === "hole" || f.pin != null;
    const groupsOf = (info, f) => {
      if (isPad(f)) {
        const pin = f.pin != null ? String(f.pin) : f.item?.number != null ? String(f.item.number) : null;
        if (pin != null) return info.byPin.has(pin) ? [info.byPin.get(pin)] : [];
        return info.single ? [0] : [];
      }
      const explicit = f.tieGroups ?? f.item?.tieGroups;
      if (Array.isArray(explicit)) return explicit;
      if (f.net && info.byNet.has(f.net)) return [...info.byNet.get(f.net)];
      return info.single ? [0] : [];
    };
    const bridgeAllows = (info, f, otherNet) => !isPad(f) && !!otherNet && groupsOf(info, f).some(gi => info.groupNets[gi].has(otherNet));
    return {has: id => map.has(id), skip(a, b) {
      const ia = map.get(a.id), ib = a.id === b.id ? ia : map.get(b.id);
      if (ia && a.id === b.id) {
        const ga = groupsOf(ia, a), gb = groupsOf(ia, b);
        return ga.some(g => gb.includes(g));
      }
      return !!(ia && bridgeAllows(ia, a, b.net) || ib && bridgeAllows(ib, b, a.net));
    }};
  }
  // The net DRC gives unnamed bridge copper of a tie part (the first tied net),
  // so it is checked for clearance against other nets. null for other parts.
  function bridgeNet(item, defs) {
    if (!isTiePart(item, defs)) return null;
    const def = defOf(defs, item), pads = def.footprint.pads || [];
    for (const list of groups(def, "pcb")) for (const n of list) {
      const p = pads.find(q => String(q.number) === n), net = p ? padNet(item, p) : "";
      if (net) return net;
    }
    return null;
  }

  // ---------------------------------------------------------------- connectivity hook
  // An entity of a tie part (connectivity.js builder: key [part id, slot]) carries its role in e.tie:
  //   {tie: the part's id, ref: its designator, bridge: true for the tie's own copper shapes, group:
  //   the index of the pad's group in netTieGroups for its pads}; pads in no group carry none.
  // A contact runs through a tie (skips(a, b)) when an end is a tie's bridge or both ends are of one
  // tie: connectivity records it (touch) instead of joining the two islands.
  function tieOf(item, defs) {
    if (!isTiePart(item, defs)) return null;
    const def = defOf(defs, item);
    return {item, def, groups: groups(def, "pcb")};
  }
  function roleOf(t, e) {
    let slot = "";
    try { slot = String(JSON.parse(e.key)[1] ?? ""); } catch { slot = ""; }
    const m = /^(pad|shape)(\d+)$/.exec(slot);
    if (!m) return null;
    if (m[1] === "shape") return {tie: t.item.id, ref: t.item.ref || "", bridge: true, group: -1};
    const pad = t.def.footprint.pads?.[Number(m[2])], num = pad ? String(pad.number) : "";
    const group = t.groups.findIndex(list => list.includes(num));
    return group >= 0 ? {tie: t.item.id, ref: t.item.ref || "", bridge: false, group} : null;
  }
  // The roles of the entities of one object (an incremental pass reads its objects one at a time):
  // true when it is a tie part.
  function assign(item, defs, entities) {
    const t = tieOf(item, defs);
    if (!t) return false;
    for (const e of entities) { const r = e.id === item.id ? roleOf(t, e) : null; if (r) e.tie = r; }
    return true;
  }
  const skips = (a, b) => !!(a.tie?.bridge || b.tie?.bridge || a.tie && b.tie && a.tie.tie === b.tie.tie);
  // prepare(doc, defs, entities, order, at) -> null without net ties, else a helper (order and at as
  // resolveContacts takes them):
  //   skip(a, b)   true when the contact of entities a and b (indices) runs through a tie (its bridge,
  //                or two of its pads); connectivity records it with touch(a, b) instead of joining
  //                the nets.
  //   resolve(union) joins same-net copper across the bridge and returns
  //                {shorts, allowed}: unauthorized shorts through a tie and the
  //                allowed ties [{ref, id, nets}].
  function prepare(doc, defs, entities, order, at) {
    const ties = new Map();
    for (const t of parts(doc, defs)) ties.set(t.item.id, t);
    if (!ties.size) return null;
    entities.forEach(e => { const t = ties.get(e.id), r = t && roleOf(t, e); if (r) e.tie = r; });
    const contacts = [], index = new Map();
    const skip = (a, b) => skips(entities[a], entities[b]);
    const touch = (a, b) => { if (a === b) return; contacts.push([entities[a], entities[b]]); index.set(entities[a], a); index.set(entities[b], b); };
    function resolve(union) {
      // Named nets of each ordinary copper root, before any tie-specific joins.
      let netsOf = null;
      const named = root => {
        if (!netsOf) {
          netsOf = new Map();
          entities.forEach((e, n) => {
            if (!e.net) return;
            const r = union.root(n);
            if (!netsOf.has(r)) netsOf.set(r, new Set());
            netsOf.get(r).add(e.net);
          });
        }
        return netsOf.get(root);
      };
      const out = resolveContacts(contacts, {rootOf: e => union.root(index.get(e)), netsOf: named, order, at});
      // The tie can close gaps within one net; its other nets keep independent roots.
      for (const [a, b] of out.joins) union.join(index.get(a), index.get(b));
      return {shorts: out.shorts, allowed: out.allowed};
    }
    return {skip, touch, resolve, ties};
  }
  // Disjoint sets over the contacts' entities (union by size: the first entity's root wins a tie).
  const islands = () => WaffleGeometry.keyedUnionFind();
  // The ties' answer from the contacts through their copper ([a, b] pairs of entities carrying their
  // roles), given each entity's ordinary copper island (rootOf: any value naming the island) and the
  // named nets of an island (netsOf: a Set, or undefined for an island of no named net). Returns
  // {shorts, allowed, joins}: unauthorized shorts through a tie, the allowed ties [{ref, id, nets}]
  // (by ref, id and nets) and the pairs of entities whose islands the ties join (two islands of one
  // net each, the same net). The answer depends on the contacts, not on their order (order(a, b): the
  // order of two entities of one key). at(a, b), when given, is where two entities in contact meet: a
  // short through a tie is marked there (its at).
  // Ties that read no island in common answer each for itself: the answer for the contacts of several
  // such groups of ties is the answers of each group, together.
  function resolveContacts(contacts, {rootOf, netsOf, order, at}) {
    if (!contacts.length) return {shorts: [], allowed: [], joins: []};
    // The contacts in the order of their entities (by key, then order), the lesser of each pair first:
    // the clusters, their witnesses and the shorts do not depend on the order the contacts were found in.
    const before = (a, b) => a === b ? 0 : a.key < b.key ? -1 : a.key > b.key ? 1 : order ? order(a, b) : 0;
    const list = contacts.map(([a, b]) => before(a, b) > 0 ? [b, a] : [a, b]);
    list.sort((p, q) => before(p[0], q[0]) || before(p[1], q[1]));
    // Find each island formed by a single tie's copper before inspecting outside contacts.
    const localLinks = islands(), clusters = new Map();
    for (const [a, b] of list) {
      if (a.tie && a.tie.tie === b.tie?.tie) localLinks.join(a, b);
    }
    function cluster(n, witness) {
      const id = localLinks.root(n);
      if (!clusters.has(id)) clusters.set(id, {id, role: n.tie, local: new Set(), external: new Map(), witness});
      const island = clusters.get(id);
      island.local.add(n);
      return island;
    }
    const outsideLinks = islands(), unassigned = new Map(), connections = [];
    function connect(a, b, witness) {
      if (outsideLinks.join(a, b)) connections.push({a, b, witness});
    }
    function connectUnassigned(id, root, witness) {
      if (!unassigned.has(root)) unassigned.set(root, id);
      else connect(id, unassigned.get(root), witness);
    }
    for (const [a, b] of list) {
      const ra = a.tie, rb = b.tie;
      if (ra && ra.tie === rb?.tie) {
        cluster(a, [a, b]).local.add(b);
      } else if (ra?.bridge && rb?.bridge) {
        const witness = [a, b];
        connect(cluster(a, witness).id, cluster(b, witness).id, witness);
      } else {
        const [other, bridge] = ra?.bridge ? [b, a] : [a, b];
        cluster(bridge, [other, bridge]).external.set(other, bridge);
      }
    }
    const shorts = [], allowed = [], joins = [], classified = new Map();
    function coveredBy(names, group) {
      if (group.size < names.size) return false;
      for (const net of names) if (!group.has(net)) return false;
      return true;
    }
    function report(names, [e, f]) {
      const r = f.tie, point = at?.(e, f);
      shorts.push({nets: [...names].sort(), direct: true,
        from: e.anchors[0].at, to: f.anchors[0].at, fromId: e.id, toId: f.id, fromLabel: e.label,
        toLabel: r.bridge ? (r.ref || "Net tie") + " net tie copper" : f.label, netTie: r.ref || r.tie, ...(point ? {at: point} : {})});
    }
    for (const {id, role, local, external, witness} of clusters.values()) {
      const groups = new Map(), padNets = new Set(), names = new Set(), byNet = new Map();
      // Keep the ordinary copper roots intact while classifying every island.
      function record(n, found) {
        for (const net of found) names.add(net);
        if (found.size !== 1) return;
        const net = found.values().next().value;
        if (byNet.has(net)) joins.push([byNet.get(net), n]);
        else byNet.set(net, n);
      }
      for (const n of local) {
        const net = n.net, r = n.tie, root = rootOf(n), rootNets = netsOf(root);
        if (net && !r.bridge) {
          if (!groups.has(r.group)) groups.set(r.group, new Set());
          groups.get(r.group).add(net);
          padNets.add(net);
        }
        // A named pad represents its assignment; a nameless pad can still conduct
        // from ordinary copper without authorizing that ordinary copper's net.
        if (rootNets && (!net || rootNets.size === 1)) record(n, rootNets);
        else if (net) names.add(net);
        else if (!r.bridge) connectUnassigned(id, root, witness);
      }
      let unsupported = null;
      const visited = new Set();
      for (const [other, bridge] of external) {
        const root = rootOf(other);
        if (visited.has(root)) continue;
        visited.add(root);
        const found = netsOf(root);
        if (found) {
          record(other, found);
          if (!unsupported && !coveredBy(found, padNets)) unsupported = [other, bridge];
        } else connectUnassigned(id, root, [other, bridge]);
      }
      for (const represented of groups.values()) {
        if (represented.size >= 2) allowed.push({ref: role.ref, id: role.tie, nets: [...represented].sort()});
      }
      const localShort = names.size >= 2 && ![...groups.values()].some(group => coveredBy(names, group));
      classified.set(id, {names, groups, byNet, localShort});
      if (localShort) report(names, unsupported || witness);
    }
    // Ordinary copper with no named nets can carry contact between local islands.
    // Assigned ordinary roots stop these connections so a shared return does not
    // merge the allowed groups of otherwise independent net ties.
    const connected = new Map();
    for (const {a, b, witness} of connections) {
      const root = outsideLinks.root(a);
      if (!connected.has(root)) connected.set(root, {ids: new Set(), witness});
      const {ids} = connected.get(root);
      ids.add(a); ids.add(b);
    }
    for (const {ids, witness} of connected.values()) {
      const members = [...ids].map(id => classified.get(id)), names = new Set();
      for (const member of members) for (const net of member.names) names.add(net);
      if (names.size === 1) {
        const net = names.values().next().value;
        const nodes = members.map(m => m.byNet.get(net)).filter(n => n !== undefined);
        for (let k = 1; k < nodes.length; k++) joins.push([nodes[0], nodes[k]]);
      }
      if (names.size < 2) continue;
      // An authorization must be complete on one local island. Do not assemble
      // a declared pad group out of pad contacts connected by outside copper.
      if (members.some(m => [...m.groups.values()].some(group => coveredBy(names, group)))) continue;
      if (members.some(m => m.localShort && coveredBy(names, m.names))) continue;
      report(names, witness);
    }
    allowed.sort(allowedOrder);
    return {shorts, allowed, joins};
  }
  // Allowed ties by ref, then id and nets: entries that compare equal are the same.
  const allowedText = a => a.id + "\u0000" + a.nets.join("\u0000");
  const allowedOrder = (a, b) => a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : allowedText(a) < allowedText(b) ? -1 : allowedText(a) > allowedText(b) ? 1 : 0;

  // ---------------------------------------------------------------- ERC hook
  // erc({project, defs, graphs, report}): for each schematic net-tie part, a
  // group whose pins share one net ties the net to itself, and a schematic net
  // carrying two of the tied names is a short outside the tie.
  function erc({defs, graphs, report}) {
    const A = globalThis.Waffle;
    for (const g of graphs || []) {
      const doc = g.doc;
      for (const item of doc.items) {
        if (item.kind !== "part") continue;
        const def = defs.get(item.def);
        if (!tieSymbol(def) && !(isTieDef(def) && def.symbol)) continue;
        const pins = A.pins(item, def, "schematic");
        const tied = new Set();
        for (const list of groups(def, "schematic")) {
          const names = list.map(n => g.byPin.get(item.id + "/" + n)).filter(Boolean);
          const distinct = [...new Set(names)];
          if (names.length >= 2 && distinct.length === 1) {
            // One net on every pin: either the tie's nets are shorted on the sheet, or it ties a net to itself.
            const net = g.nets.find(x => x.name === distinct[0]);
            if (net && net.names.size > 1) {
              const src = net.sources.find(x => x.name !== net.name) || net.sources[0];
              report("netTies", doc, "Nets " + [...net.names].sort().join(" and ") + " are shorted outside net tie " + item.ref, src?.item || item);
            } else report("netTies", doc, "Net tie " + item.ref + " connects net " + distinct[0] + " to itself", item, pins.find(p => list.includes(String(p.number)))?.at);
          }
          distinct.forEach(n => tied.add(n));
        }
        if (tied.size < 2) continue;
        for (const net of g.nets) {
          const both = [...net.names].filter(n => tied.has(n));
          if (both.length < 2) continue;
          const src = net.sources.find(s => both.includes(s.name) && s.name !== net.name) || net.sources[0];
          report("netTies", doc, "Nets " + both.join(" and ") + " are shorted outside net tie " + item.ref, src?.item || item);
        }
      }
    }
  }

  return Object.freeze({isTieDef, tieFootprint, tieSymbol, groups, check, mark, make, starter, isTiePart, partIds, parts, drcTies, bridgeNet, prepare, assign, skips, resolveContacts, allowedOrder, erc});
})();
