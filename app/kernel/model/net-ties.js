"use strict";
// Net ties (allowed shorts): library definitions, DRC clearance exemption, connectivity resolution, and ERC.
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
globalThis.WaffleNetTies = (() => {
  const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const COPPER = /^(Top|Bottom|Multi|Inner (?:[1-9]\d?|1[01]\d|12[0-6]))$/;
  const addSet = (m, k, v) => { let s = m.get(k); if (!s) m.set(k, s = new Set()); s.add(v); };
  // A net tie is one by the mark of its definition, or by its component type, as in Altium ("Net Tie" and "Net Tie (No
  // BOM)", saved as a name or as Altium's number): that of the part, else of its definition.
  const tieKind = (item, def) => /^(?:[34]$|net[ _]?tie)/i.test(String(item?.componentKind ?? def?.componentKind ?? ""));
  const flagged = g => !!g && g.netTie === true, marked = (g, d, item) => !!g && (flagged(g) || d.netTie === true || tieKind(item, d));
  const isTieDef = (d, item) => !!d && (d.netTie === true || flagged(d.footprint) || flagged(d.symbol) || tieKind(item, d));
  const tieFootprint = (d, item) => marked(d?.footprint, d, item), tieSymbol = (d, item) => marked(d?.symbol, d, item);
  function groups(def, kind = "pcb") {
    const g = kind === "pcb" ? def?.footprint : def?.symbol;
    const nums = [...new Set(((kind === "pcb" ? g?.pads : g?.pins) || []).map(p => String(p.number ?? "")).filter(Boolean))];
    const raw = Array.isArray(g?.netTieGroups) ? g.netTieGroups : Array.isArray(def?.netTieGroups) ? def.netTieGroups : null;
    if (!raw) return nums.length ? [nums] : [];
    return raw.map(l => (Array.isArray(l) ? l : []).map(String).filter(n => nums.includes(n))).filter(l => l.length);
  }
  const padsTouch = (fp, list) => { const pads = (fp.pads || []).filter(p => list.includes(String(p.number))); return pads.some((a, i) => pads.slice(i + 1).some(b => Math.abs(a.x - b.x) <= (a.w + b.w) / 2 && Math.abs(a.y - b.y) <= (a.h + b.h) / 2)); };
  function check(def) {
    const out = [];
    if (!isTieDef(def) || !def.footprint) return out;
    const fp = def.footprint, g = groups(def, "pcb"), seen = new Set();
    if (!g.some(l => l.length >= 2)) out.push("A net tie footprint needs a pad group of at least two pads.");
    for (const l of g) for (const n of l) { if (seen.has(n)) out.push("Pad " + n + " is in more than one net tie group."); seen.add(n); }
    const bridge = (fp.shapes || []).filter(s => COPPER.test(s.layer || ""));
    if (!bridge.length && !g.some(l => l.length >= 2 && padsTouch(fp, l))) out.push("A net tie footprint needs copper (a track or fill on a copper layer) that joins its pads.");
    if (bridge.some(s => s.net)) out.push("Net tie copper takes its nets from the pads; remove the net from the copper shapes.");
    return out;
  }
  const mark = (def, groupList) => { for (const g of [def.footprint, def.symbol]) if (g) { g.netTie = true; if (groupList) g.netTieGroups = groupList.map(l => l.map(String)); } return def; };
  function make({id = "std-nettie-2", width = .25, pad = .6, gap = .5, layer = "Top"} = {}) {
    const half = gap / 2 + pad / 2, m = .3, u = 1.27, label = String(+width.toFixed(3)), sx = half + pad / 2 + m, sy = pad / 2 + m;
    const pin = (n, x) => ({number: String(n), name: String(n), x, y: 0, electrical: 4});
    const path = (points, style, extra = {}) => ({kind: "path", points, style, closed: false, fill: false, ...extra});
    return {id, name: "Net Tie 2-pad " + label + " mm", category: "Net ties", prefix: "NT", value: "Net Tie",
      description: "Joins two nets through a " + label + " mm copper bridge (allowed short).",
      symbol: {netTie: true, netTieGroups: [["1", "2"]], pins: [pin(1, -2 * u), pin(2, 2 * u)],
        shapes: [path([[-2 * u, 0], [-.6 * u, 0]], "pin"), path([[2 * u, 0], [.6 * u, 0]], "pin"), path([[-.6 * u, 0], [.6 * u, 0]], "body", {width: .5})]},
      footprint: {name: "NetTie-2_SMD_" + label + "mm", netTie: true, netTieGroups: [["1", "2"]],
        pads: [{number: "1", x: -half, y: 0, w: pad, h: pad, drill: 0, shape: "rect", angle: 0}, {number: "2", x: half, y: 0, w: pad, h: pad, drill: 0, shape: "rect", angle: 0}],
        shapes: [path([[-half, 0], [half, 0]], "copper", {layer, width}), path([[-sx, -sy], [sx, -sy], [sx, sy], [-sx, sy]], "silk", {closed: true, width: .12})]}};
  }
  const starter = () => make(), defOf = (defs, item) => globalThis.Waffle.placedDefinition(defs, item);
  const isTiePart = (item, defs) => item?.kind === "part" && tieFootprint(defOf(defs, item), item);
  const partIds = (doc, defs) => { const out = new Set(); for (const i of doc?.items || []) if (isTiePart(i, defs)) out.add(i.id); return out.size ? out : null; };
  const padNet = (part, pad) => own(part.pinNets, pad.number) ? part.pinNets[pad.number] || "" : pad.net || "";
  function parts(doc, defs) {
    const out = [];
    for (const item of globalThis.WafflePackedBoard.ofKind(doc?.items || [], "part")) {
      if (!isTiePart(item, defs)) continue;
      const def = defOf(defs, item), g = groups(def, "pcb"), pads = def.footprint.pads || [], padByNum = new Map();
      for (const q of pads) { const k = String(q.number); if (!padByNum.has(k)) padByNum.set(k, q); }
      const nets = g.map(list => list.map(n => { const p = padByNum.get(n); return p ? padNet(item, p) : ""; }));
      out.push({item, def, groups: g, nets, tied: [...new Set(nets.flat().filter(Boolean))].sort()});
    }
    return out;
  }
  function drcTies(doc, defs) {
    const map = new Map();
    for (const t of parts(doc, defs)) {
      const byPin = new Map(), byNet = new Map(), groupNets = t.nets.map(l => new Set(l.filter(Boolean)));
      t.groups.forEach((pins, gi) => pins.forEach(p => byPin.set(String(p), gi)));
      groupNets.forEach((set, gi) => set.forEach(n => addSet(byNet, n, gi)));
      map.set(t.item.id, {byPin, groupNets, byNet, single: t.groups.length === 1});
    }
    if (!map.size) return null;
    const isPad = f => f.kind === "pad" || f.ck === "smd" || f.ck === "th" || f.ck === "hole" || f.pin != null;
    const groupsOf = (info, f) => {
      if (isPad(f)) { const pin = f.pin != null ? String(f.pin) : f.item?.number != null ? String(f.item.number) : null; return pin != null ? (info.byPin.has(pin) ? [info.byPin.get(pin)] : []) : info.single ? [0] : []; }
      const ex = f.tieGroups ?? f.item?.tieGroups;
      return Array.isArray(ex) ? ex : f.net && info.byNet.has(f.net) ? [...info.byNet.get(f.net)] : info.single ? [0] : [];
    };
    const allows = (info, f, net) => !isPad(f) && !!net && groupsOf(info, f).some(gi => info.groupNets[gi].has(net));
    return {has: id => map.has(id), skip(a, b) {
      const ia = map.get(a.id), ib = a.id === b.id ? ia : map.get(b.id);
      if (ia && a.id === b.id) { const ga = groupsOf(ia, a), gb = groupsOf(ia, b); return ga.some(g => gb.includes(g)); }
      return !!(ia && allows(ia, a, b.net) || ib && allows(ib, b, a.net));
    }};
  }
  function bridgeNet(item, defs) {
    if (!isTiePart(item, defs)) return null;
    const def = defOf(defs, item), pads = def.footprint.pads || [];
    for (const l of groups(def, "pcb")) for (const n of l) { const p = pads.find(q => String(q.number) === n), net = p ? padNet(item, p) : ""; if (net) return net; }
    return null;
  }
  function roleOf(t, e) {
    let slot = "";
    if (typeof e.key === "string" && e.key[0] === "[") try { slot = String(JSON.parse(e.key)[1] ?? ""); } catch { /* silent: probe */ }
    const m = /^(pad|shape)(\d+)$/.exec(slot); if (!m) return null;
    if (m[1] === "shape") return {tie: t.item.id, ref: t.item.ref || "", bridge: true, group: -1};
    const pad = t.def.footprint.pads?.[Number(m[2])], group = t.groups.findIndex(l => l.includes(pad ? String(pad.number) : ""));
    return group >= 0 ? {tie: t.item.id, ref: t.item.ref || "", bridge: false, group} : null;
  }
  function assign(item, defs, entities) {
    if (!isTiePart(item, defs)) return false;
    const def = defOf(defs, item), t = {item, def, groups: groups(def, "pcb")};
    for (const e of entities) { const r = e.id === item.id ? roleOf(t, e) : null; if (r) e.tie = r; }
    return true;
  }
  const skips = (a, b) => !!(a.tie?.bridge || b.tie?.bridge || a.tie && b.tie && a.tie.tie === b.tie.tie);
  function prepare(doc, defs, entities, order, at) {
    const ties = new Map(parts(doc, defs).map(t => [t.item.id, t]));
    if (!ties.size) return null;
    entities.forEach(e => { const t = ties.get(e.id), r = t && roleOf(t, e); if (r) e.tie = r; });
    const contacts = [], index = new Map();
    return {ties, skip: (a, b) => skips(entities[a], entities[b]),
      touch(a, b) { if (a === b) return; contacts.push([entities[a], entities[b]]); index.set(entities[a], a); index.set(entities[b], b); },
      resolve(union) {
        let netsOf = null;
        const named = root => { if (!netsOf) { netsOf = new Map(); entities.forEach((e, n) => { if (e.net) addSet(netsOf, union.root(n), e.net); }); } return netsOf.get(root); };
        const out = resolveContacts(contacts, {rootOf: e => union.root(index.get(e)), netsOf: named, order, at});
        for (const [a, b] of out.joins) union.join(index.get(a), index.get(b));
        return {shorts: out.shorts, allowed: out.allowed};
      }};
  }
  const coveredBy = (names, group) => group.size >= names.size && [...names].every(net => group.has(net));
  function resolveContacts(contacts, {rootOf, netsOf, order, at}) {
    if (!contacts.length) return {shorts: [], allowed: [], joins: []};
    const before = (a, b) => a === b ? 0 : a.key < b.key ? -1 : a.key > b.key ? 1 : order ? order(a, b) : 0;
    const list = contacts.map(([a, b]) => before(a, b) > 0 ? [b, a] : [a, b]).sort((p, q) => before(p[0], q[0]) || before(p[1], q[1]));
    const localLinks = WaffleGeometry.keyedUnionFind(), outsideLinks = WaffleGeometry.keyedUnionFind(), clusters = new Map(), unassigned = new Map(), connections = [];
    for (const [a, b] of list) if (a.tie && a.tie.tie === b.tie?.tie) localLinks.join(a, b);
    const cluster = (n, witness) => { const id = localLinks.root(n); let c = clusters.get(id); if (!c) clusters.set(id, c = {id, role: n.tie, local: new Set(), external: new Map(), witness}); c.local.add(n); return c; };
    const connect = (a, b, witness) => { if (outsideLinks.join(a, b)) connections.push({a, b, witness}); };
    const connectUnassigned = (id, root, witness) => unassigned.has(root) ? connect(id, unassigned.get(root), witness) : unassigned.set(root, id);
    for (const [a, b] of list) {
      const ra = a.tie, rb = b.tie;
      if (ra && ra.tie === rb?.tie) cluster(a, [a, b]).local.add(b);
      else if (ra?.bridge && rb?.bridge) connect(cluster(a, [a, b]).id, cluster(b, [a, b]).id, [a, b]);
      else { const [other, bridge] = ra?.bridge ? [b, a] : [a, b]; cluster(bridge, [other, bridge]).external.set(other, bridge); }
    }
    const shorts = [], allowed = [], joins = [], classified = new Map(), connected = new Map();
    const report = (names, [e, f]) => {
      const r = f.tie, point = at?.(e, f);
      shorts.push({nets: [...names].sort(), direct: true, from: e.anchors[0].at, to: f.anchors[0].at, fromId: e.id, toId: f.id, fromLabel: e.label,
        toLabel: r.bridge ? (r.ref || "Net tie") + " net tie copper" : f.label, netTie: r.ref || r.tie, ...(point ? {at: point} : {})});
    };
    for (const {id, role, local, external, witness} of clusters.values()) {
      const groups = new Map(), padNets = new Set(), names = new Set(), byNet = new Map(), visited = new Set();
      const record = (n, found) => { for (const net of found) names.add(net); if (found.size !== 1) return; const net = found.values().next().value; if (byNet.has(net)) joins.push([byNet.get(net), n]); else byNet.set(net, n); };
      for (const n of local) {
        const net = n.net, r = n.tie, root = rootOf(n), rootNets = netsOf(root);
        if (net && !r.bridge) { addSet(groups, r.group, net); padNets.add(net); }
        if (rootNets && (!net || rootNets.size === 1)) record(n, rootNets); else if (net) names.add(net); else if (!r.bridge) connectUnassigned(id, root, witness);
      }
      let unsupported = null;
      for (const [other, bridge] of external) {
        const root = rootOf(other); if (visited.has(root)) continue; visited.add(root);
        const found = netsOf(root); if (found) { record(other, found); if (!unsupported && !coveredBy(found, padNets)) unsupported = [other, bridge]; } else connectUnassigned(id, root, [other, bridge]);
      }
      for (const rep of groups.values()) if (rep.size >= 2) allowed.push({ref: role.ref, id: role.tie, nets: [...rep].sort()});
      const localShort = names.size >= 2 && ![...groups.values()].some(g => coveredBy(names, g));
      classified.set(id, {names, groups, byNet, localShort}); if (localShort) report(names, unsupported || witness);
    }
    for (const {a, b, witness} of connections) { const root = outsideLinks.root(a); let e = connected.get(root); if (!e) connected.set(root, e = {ids: new Set(), witness}); e.ids.add(a); e.ids.add(b); }
    for (const {ids, witness} of connected.values()) {
      const members = [...ids].map(id => classified.get(id)), names = new Set();
      for (const m of members) for (const net of m.names) names.add(net);
      if (names.size === 1) { const net = names.values().next().value, nodes = members.map(m => m.byNet.get(net)).filter(n => n !== undefined); for (let k = 1; k < nodes.length; k++) joins.push([nodes[0], nodes[k]]); }
      if (names.size < 2 || members.some(m => [...m.groups.values()].some(g => coveredBy(names, g)) || m.localShort && coveredBy(names, m.names))) continue;
      report(names, witness);
    }
    return {shorts, allowed: allowed.sort(allowedOrder), joins};
  }
  const allowedText = a => a.id + "\u0000" + a.nets.join("\u0000");
  const allowedOrder = (a, b) => a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : allowedText(a) < allowedText(b) ? -1 : allowedText(a) > allowedText(b) ? 1 : 0;
  function erc({defs, graphs, report}) {
    const A = globalThis.Waffle;
    const reportShort = (doc, item, net, names, pick) => report("netTies", doc, "Nets " + names.join(" and ") + " are shorted outside net tie " + item.ref, (net.sources.find(pick) || net.sources[0])?.item || item);
    for (const g of graphs || []) {
      let netByName = null, multiByAlias = null;
      const ensureNets = () => {
        if (netByName) return;
        netByName = new Map(); multiByAlias = new Map();
        for (let idx = 0; idx < g.nets.length; idx++) {
          const net = g.nets[idx];
          if (!netByName.has(net.name)) netByName.set(net.name, net);
          if (net.names.size >= 2) for (const a of net.names) { let l = multiByAlias.get(a); if (!l) multiByAlias.set(a, l = []); l.push([idx, net]); }
        }
      };
      for (const item of g.doc.items) {
        const def = item.kind === "part" ? defs.get(item.def) : null;
        if (!def?.symbol || !tieSymbol(def, item) && !isTieDef(def)) continue;
        ensureNets();
        const pins = A.pins(item, def, "schematic"), tied = new Set();
        for (const list of groups(def, "schematic")) {
          const names = list.map(n => g.byPin.get(item.id + "/" + n)).filter(Boolean), distinct = [...new Set(names)];
          if (names.length >= 2 && distinct.length === 1) {
            const net = netByName.get(distinct[0]);
            if (net && net.names.size > 1) reportShort(g.doc, item, net, [...net.names].sort(), x => x.name !== net.name);
            else report("netTies", g.doc, "Net tie " + item.ref + " connects net " + distinct[0] + " to itself", item, pins.find(p => list.includes(String(p.number)))?.at);
          }
          distinct.forEach(n => tied.add(n));
        }
        if (tied.size >= 2) {
          const hits = new Map();
          for (const n of tied) for (const [idx, net] of multiByAlias.get(n) || []) if (!hits.has(idx)) hits.set(idx, net);
          const ordered = hits.size > 1 ? [...hits].sort((a, b) => a[0] - b[0]).map(e => e[1]) : [...hits.values()];
          for (const net of ordered) { const both = [...net.names].filter(n => tied.has(n)); if (both.length >= 2) reportShort(g.doc, item, net, both, s => both.includes(s.name) && s.name !== net.name); }
        }
      }
    }
  }
  return Object.freeze({isTieDef, tieFootprint, tieSymbol, groups, check, mark, make, starter, isTiePart, partIds, parts, drcTies, bridgeNet, prepare, assign, skips, resolveContacts, allowedOrder, erc});
})();
