"use strict";
// Nets panel and net colours (Panels → Nets, View → Overlays → Net colour override F5).
// The dock lists nets on the active board or schematic occurrence. Schematic node
// counts use the compiled membership across sheets. Click a net to highlight
// it, double-click (or Shift+Enter) to zoom to it. The swatch assigns a net colour. On a
// board it overrides the copper colour of that net's tracks and ratsnest, and is stored on the
// board (`doc.netColors`). On a schematic it is a band under the net's wires on every sheet, as
// in Altium, and is stored on the project (`project.netColors`). Both are undoable. F5 toggles
// the override.
//
// Headless API (pure):
//   WaffleNetsPanel.summary(doc, defs, {connections, lengths, classes, hierarchy, instanceId}) → rows
//   WaffleNetsPanel.wireNets(hierarchy, docId, instanceId) → Map(wire id → net) of a sheet as one occurrence shows it
//   WaffleNetsPanel.wireColors(wireNets, colours) → Map(wire id → colour), what the canvas paints (opts.wireColors)
//   WaffleNetsPanel.recolour(owner(doc, project), {net: colour or null}) → sets and clears net colours
//   WaffleNetsPanel.classOf(classes) → net → class name
//   WaffleNetsPanel.classColours(rows, palette) → {net: colour} for "colour by class"
globalThis.WaffleNetsPanel = (() => {
  const C = globalThis.WaffleNavCommon;
  const A = () => globalThis.Waffle;
  let collator;
  const compare = (a, b) => (collator ??= new Intl.Collator("en", {numeric:true})).compare(a, b);
  // Distinct, saturated colours that read on the dark board and against copper.
  const PALETTE = ["#ff6b6b", "#ffd166", "#06d6a0", "#4cc9f0", "#b388ff", "#ff9f1c", "#f15bb5", "#9ef01a", "#00bbf9", "#e9c46a", "#ff70a6", "#70d6ff"];

  // ------------------------------------------------------------------ summary
  function classOf(classes) {
    const out = new Map();
    for (const [name, nets] of Object.entries(classes || {})) {
      if (/^all nets$/i.test(name)) continue;
      for (const n of nets || []) if (!out.has(n)) out.set(n, name);
    }
    return out;
  }
  function occurrence(hierarchy, docId, instanceId) {
    const own = hierarchy.byInstance.get(instanceId);
    return own?.instance.doc.id === docId ? own : hierarchy.byDoc.get(docId);
  }
  const wireNets = (hierarchy, docId, instanceId) => occurrence(hierarchy, docId, instanceId)?.byWire || new Map();
  function wireColors(nets, colours) {
    const out = new Map();
    for (const [id, net] of nets) if (Object.hasOwn(colours, net) && /^#[0-9a-f]{6}$/i.test(colours[net])) out.set(id, colours[net]);
    return out;
  }
  function summary(doc, defs, {
    connections = null, lengths = null, classes = null, hierarchy = null,
    instanceId = /** @type {string | undefined} */ (undefined)
  } = {}) {
    const cls = classOf(classes), rows = [];
    if (doc.kind === "pcb") {
      const conn = connections || globalThis.WaffleConnectivity?.inspect(doc, defs);
      const seen = new Set();
      for (const n of conn?.nets || []) {
        seen.add(n.name);
        const len = lengths?.get?.(n.name);
        rows.push({name:n.name, cls:cls.get(n.name) || "", nodes:n.pads, tracks:n.tracks, vias:n.vias, length:len == null ? null : typeof len === "number" ? len : len.length ?? null,
          unrouted:n.missing, shorted:!!n.shorted});
      }
      // Nets named only on pins (no copper yet) still appear, fully unrouted.
      const pinOnly = new Map();
      for (const i of doc.items) if (i.kind === "part" && i.pinNets) for (const v of Object.values(i.pinNets)) if (v && !seen.has(v)) pinOnly.set(v, (pinOnly.get(v) || 0) + 1);
      for (const [name, count] of pinOnly) rows.push({name, cls:cls.get(name) || "", nodes:count, tracks:0, vias:0, length:null, unrouted:Math.max(0, count - 1), shorted:false});
    } else if (hierarchy) {
      const selected = occurrence(hierarchy, doc.id, instanceId);
      if (selected) for (const net of hierarchy.nets) {
        if (!net.local.some(({inst}) => inst === selected.instance)) continue;
        rows.push({name:net.name, cls:cls.get(net.name) || "", nodes:net.pins.length, tracks:0, vias:0,
          wires:net.wires, length:null, unrouted:null, conflict:net.conflict, compiled:net, instanceId:selected.instance.id});
      }
    } else {
      const n = A().connectivity(doc, defs);
      for (const x of n.nets) rows.push({name:x.name, cls:cls.get(x.name) || "", nodes:x.pins, tracks:0, vias:0, wires:x.wires, length:null, unrouted:null, conflict:!!x.conflict});
    }
    rows.sort((a, b) => compare(a.name, b.name));
    return rows;
  }
  function filterRows(rows, {query = "", cls = "", sort = "name", dir = 1, project = null, doc = null, defs = null, revision = null} = {}) {
    const raw = String(query || "").trim();
    const QF = globalThis.WaffleQueryFilter;
    const qf = raw && project && QF?.looksLikeQuery?.(raw, "nets") ? QF.compile(raw, project, doc, {defs, revision, domain: "nets"}) : null;
    const text = raw.toLowerCase();
    const filtered = raw || cls ? rows.filter(row => {
      if (cls && row.cls !== cls) return false;
      if (!raw) return true;
      if (qf && (qf.mode === "query" || qf.mode === "error")) return qf.matchesNet(row.name);
      return row.name.toLowerCase().includes(text) || row.cls.toLowerCase().includes(text);
    }) : rows;
    if (sort === "name" && dir === 1) return filtered;
    return filtered.slice().sort((a, b) => {
      const x = a[sort], y = b[sort];
      const order = typeof x === "number" || typeof y === "number" ? (x ?? -1) - (y ?? -1) : compare(String(x || ""), String(y || ""));
      return (order || compare(a.name, b.name)) * dir;
    });
  }
  function classColours(rows, palette = PALETTE) {
    const byClass = new Map(), out = {};
    for (const r of rows) if (r.cls) {if (!byClass.has(r.cls)) byClass.set(r.cls, palette[byClass.size % palette.length]); out[r.name] = byClass.get(r.cls);}
    return out;
  }

  const pending = new WeakMap();
  function ensureSchematicProject(host) {
    const folder = host.folderProject?.(), purpose = "schematic-connections";
    if (!folder || folder.completeFor(purpose)) return null;
    let load = pending.get(folder);
    if (!load) {
      load = folder.requireClosure({purpose}).finally(() => pending.delete(folder));
      pending.set(folder, load);
    }
    return load;
  }

  let host = null, override = true;
  try {override = globalThis.localStorage?.getItem("atrium-net-colours") !== "0";} catch {}
  // What holds the net colours that a document shows: the board itself, or the project of a sheet.
  const owner = (d, project = host?.project()) => d?.kind === "schematic" ? project : d?.kind === "pcb" ? d : null;
  function colors(d) {
    const held = owner(d)?.netColors;
    return held && typeof held === "object" ? held : {};
  }
  // Gives nets a colour, or none, on what holds the colours: {net: "#rrggbb" or null}.
  function recolour(held, changes) {
    const map = {...held.netColors};
    for (const [net, value] of Object.entries(changes)) if (value) map[net] = value; else delete map[net];
    if (Object.keys(map).length) held.netColors = map; else delete held.netColors;
  }
  function setOverride(on) {
    override = !!on;
    try {globalThis.localStorage?.setItem("atrium-net-colours", override ? "1" : "0");} catch {}
    C.setChecked("net-colours", override);
    globalThis.WaffleNetsTable?.syncOverride(override);
    host?.invalidate();
    host?.info("Net colour override " + (override ? "on" : "off") + "[ ({net-colours})]");
  }
  function withTable(use) {
    if (globalThis.WaffleNetsTable) return use(WaffleNetsTable);
    const focusMoved = host.watchFocus();
    return globalThis.WaffleLazy?.need("WaffleNetsTable").then(t => host.afterWait(focusMoved, () => use(t)), e => host.info(e.message));
  }
  function toggle(show) {return withTable(t => t.toggle(host, show));}
  function reveal(net) {return withTable(t => t.reveal(host, net));}

  // The net colours that a document shows now, with the one that is being picked; null for none.
  function shown(d) {
    if (!override || !owner(d)) return null;
    const previewing = globalThis.WaffleNetsTable?.preview();
    const map = previewing?.owner === owner(d) ? {...colors(d), [previewing.net]:previewing.value} : colors(d);
    return Object.keys(map).length ? map : null;
  }

  function attach(h) {
    host = h;
    host.registerAction("nets-panel", () => toggle());
    host.registerAction("net-colours", () => setOverride(!override));
    host.addRenderer(d => {
      const map = d.kind === "pcb" && shown(d);
      return map ? {netColors:new Map(Object.entries(map))} : null;
    });
    for (const event of ["change", "document", "instance", "replace", "folder-owner"]) host.on(event, () => globalThis.WaffleNetsTable?.schedule());
    host.on("move-end", () => globalThis.WaffleNetsTable?.resume());
    host.on("highlight", () => globalThis.WaffleNetsTable?.highlight());
    if (typeof document === "undefined") return;
    C.setChecked("net-colours", override);
    const syncUnrouted = () => C.setChecked("unrouted", host.showUnrouted());
    host.on("unrouted", syncUnrouted); syncUnrouted();
  }
  C?.ready(attach);

  return {summary, wireNets, wireColors, filterRows, ensureSchematicProject, classOf, classColours, PALETTE, owner, colors, recolour, shown, toggle, reveal, setOverride, override:() => override, attach,
    isOpen:() => globalThis.WaffleNetsTable?.isOpen() || false, rows:() => globalThis.WaffleNetsTable?.rows() || []};
})();
