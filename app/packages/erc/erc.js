"use strict";
// Compile Project / Electrical Rules Check. Checks every schematic sheet in the
// project and reports through WaffleMessages. Its settings are the ERC rules of the project rule book
// (project-rules.js, project.rules): the unscoped erc<Check> rules set each check's report mode,
// ercPinMatrix the connection matrix, ercNetScope the net identifier scope; scoped ones apply per finding.
globalThis.WaffleERC = (() => {
  const A = Waffle;
  const LEVELS = ["No Report", "Warning", "Error", "Fatal"];
  const CLASS = {Warning:"Warning", Error:"Error", Fatal:"Fatal"};
  const CHECKS = [
    {id:"duplicateDesignators", group:"Components", name:"Duplicate part designators", level:"Error",
      help:"Two or more schematic components use the same designator."},
    {id:"unannotated", group:"Components", name:"Un-designated parts", level:"Error",
      help:"A component designator is empty or still contains '?'."},
    {id:"missingFootprint", group:"Components", name:"Components without a footprint", level:"Warning",
      help:"The component has no footprint model and no linked board component."},
    {id:"obsoletePart", group:"Components", name:"Obsolete components", level:"Warning",
      help:"A placed component's library definition is marked obsolete."},
    {id:"floatingInputs", group:"Nets", name:"Floating input pins", level:"Error",
      help:"An input pin is not connected to anything."},
    {id:"unconnectedPins", group:"Nets", name:"Unconnected pins", level:"Warning",
      help:"A visible pin is not connected to a wire, pin or net label. Pins marked No ERC are skipped."},
    {id:"singlePinNets", group:"Nets", name:"Nets with only one pin", level:"Warning",
      help:"A named or wired net reaches only one pin in the project."},
    {id:"multipleNames", group:"Nets", name:"Nets with multiple names", level:"Warning",
      help:"One connected net carries different net labels or power port names."},
    {id:"netTies", group:"Nets", name:"Net tie problems", level:"Error",
      help:"A net tie joins a net to itself, or the nets it ties are also shorted elsewhere on the schematic."},
    {id:"duplicateNets", group:"Nets", name:"Duplicate nets", level:"Error",
      help:"With flat net scope, separate nets on different sheets use the same net label."},
    {id:"floatingLabels", group:"Nets", name:"Floating net labels", level:"Warning",
      help:"A net label is not on a wire or pin."},
    {id:"floatingPower", group:"Nets", name:"Floating power objects", level:"Warning",
      help:"A power port is not on a wire or pin."},
    {id:"danglingWires", group:"Nets", name:"Unconnected wires", level:"Warning",
      help:"A wire end does not reach a pin, wire, junction, net label or No ERC marker."},
    {id:"noDriver", group:"Nets", name:"Nets with no driving source", level:"Warning",
      help:"A net with input pins has no output, bidirectional, power or open-collector/emitter pin, power port or port."},
    {id:"duplicateGate", group:"Components", name:"Gate placed more than once", level:"Error",
      help:"Two placed parts use the same gate (unit) of one multi-gate component."},
    {id:"missingPowerGate", group:"Components", name:"Power gate not placed", level:"Error",
      help:"A multi-gate component has a gate with only power pins that is not placed, so its supply pins are unconnected."},
    {id:"unplacedGate", group:"Components", name:"Unplaced gates", level:"Warning",
      help:"A multi-gate component has one or more gates (units) that are not placed on any schematic sheet."},
    {id:"mismatchedPartParams", group:"Components", name:"Mismatched multi-part parameters", level:"Warning",
      help:"Gates of one multi-part component disagree on their comment, footprint or part parameters."},
    {id:"duplicatePinNumbers", group:"Components", name:"Duplicate pin numbers", level:"Error",
      help:"A placed component symbol defines two or more pins with the same pin number in the same display mode."},
    {id:"offGrid", group:"Documents", name:"Off-grid objects", level:"Warning",
      help:"An electrical object or pin endpoint does not lie on the sheet's electrical grid."},
    {id:"boardMismatch", group:"Documents", name:"Components missing from schematic or board", level:"Warning",
      help:"A component is placed on only one side of a linked schematic and board."},
    {id:"missingSheet", group:"Documents", name:"Sheet symbols without a child sheet", level:"Error",
      help:"A sheet symbol refers to a schematic sheet that is not in the project."},
    {id:"hierarchyLoop", group:"Documents", name:"Hierarchy loops", level:"Error",
      help:"A sheet symbol instantiates a sheet that contains it, directly or further down."},
    {id:"unmatchedEntries", group:"Documents", name:"Unmatched sheet entries and ports", level:"Warning",
      help:"With hierarchical scope, a sheet entry has no port of the same name on the child sheet, or a child port has no entry."},
    {id:"unconnectedSheetEntry", group:"Documents", name:"Unconnected parent sheet entries", level:"Warning",
      help:"A sheet entry on a sheet symbol is not connected to any wire, bus, pin or net identifier on the parent sheet."},
    {id:"busWidth", group:"Buses", name:"Mismatched bus widths", level:"Warning",
      help:"Bus names drawn on one bus, or a bus sheet entry and the child port of the same name, have different widths (D[0..7] on D[0..15])."},
    {id:"busSlice", group:"Buses", name:"Bus slice and tap errors", level:"Warning",
      help:"A bus name is malformed, a bus slice falls outside its parent bus range, or a wire tapped from a bus is not a member of that bus."},
    {id:"calculationAssertion", group:"Calculations", name:"Calculation assertion", level:"Error", authored:true,
      help:"Compare the authored assertion against the calculated value or range."}
  ];
  const BY_ID = new Map(CHECKS.map(c => [c.id, c]));
  // Altium's pin electrical types (0..7), followed by sheet entries (8..11) and ports (12..15).
  const PIN_TYPES = ["Input", "I/O", "Output", "Open Collector", "Passive", "HiZ", "Open Emitter", "Power"];
  const IN=0, IO=1, OUT=2, OC=3, PASSIVE=4, HIZ=5, OE=6, PWR=7;
  const ENTRY_IN=8, ENTRY_IO=9, ENTRY_OUT=10, ENTRY_UNSPEC=11;
  const PORT_IN=12, PORT_IO=13, PORT_OUT=14, PORT_UNSPEC=15;
  const MATRIX_TYPES = [
    ...PIN_TYPES.map(t => t + " Pin"),
    "Input Sheet Entry", "I/O Sheet Entry", "Output Sheet Entry", "Unspecified Sheet Entry",
    "Input Port", "I/O Port", "Output Port", "Unspecified Port"
  ];
  const MATRIX_COUNT = MATRIX_TYPES.length;
  const pairKey = (a, b) => Math.min(a, b) + "," + Math.max(a, b);
  const entryMatrixType = io => ({input:ENTRY_IN, bidirectional:ENTRY_IO, output:ENTRY_OUT})[A.offsheetIO(io)] ?? ENTRY_UNSPEC;
  const portMatrixType = io => ({input:PORT_IN, bidirectional:PORT_IO, output:PORT_OUT})[A.offsheetIO(io)] ?? PORT_UNSPEC;
  // Altium-style connection matrix across pins, sheet entries and ports. Unlisted pairs are not reported.
  const MATRIX = {
    [pairKey(OUT, OUT)]:"Error", [pairKey(OUT, OC)]:"Error", [pairKey(OUT, OE)]:"Error", [pairKey(OUT, PWR)]:"Error",
    [pairKey(OC, OE)]:"Error", [pairKey(OC, PWR)]:"Warning", [pairKey(OE, PWR)]:"Warning",
    [pairKey(IO, OC)]:"Warning", [pairKey(IO, OE)]:"Warning", [pairKey(HIZ, OUT)]:"Warning",
    // Output Sheet Entry drives its parent sheet net; conflicts with other drivers on the parent sheet.
    [pairKey(OUT, ENTRY_OUT)]:"Error", [pairKey(OC, ENTRY_OUT)]:"Error", [pairKey(OE, ENTRY_OUT)]:"Error",
    [pairKey(PWR, ENTRY_OUT)]:"Error", [pairKey(HIZ, ENTRY_OUT)]:"Warning", [pairKey(ENTRY_OUT, ENTRY_OUT)]:"Error",
    // Input Port drives signals into its child sheet; conflicts with drivers inside the sheet.
    [pairKey(OUT, PORT_IN)]:"Error", [pairKey(OC, PORT_IN)]:"Error", [pairKey(OE, PORT_IN)]:"Error",
    [pairKey(PWR, PORT_IN)]:"Error", [pairKey(HIZ, PORT_IN)]:"Warning", [pairKey(ENTRY_OUT, PORT_IN)]:"Error",
    [pairKey(PORT_IN, PORT_IN)]:"Error",
    // Multiple Output Ports on one net (same sheet or flat cross-sheet).
    [pairKey(PORT_OUT, PORT_OUT)]:"Error"
  };
  const typeNames = {input:IN, in:IN, io:IO, "i/o":IO, bidirectional:IO, bidi:IO, output:OUT, out:OUT,
    "open collector":OC, opencollector:OC, "open-collector":OC, passive:PASSIVE, hiz:HIZ, tristate:HIZ, "tri-state":HIZ,
    "open emitter":OE, openemitter:OE, "open-emitter":OE, power:PWR};
  function pinType(pin) {
    const e = pin?.electrical;
    if (Number.isInteger(e) && e >= 0 && e <= 7) return e;
    if (typeof e === "string") return typeNames[e.trim().toLowerCase()];
    return undefined;
  }

  // Net identifier scope, as in Altium's project options (hierarchy.js applies it).
  // Global matches how Waffle joins same-named nets across sheets and on the board
  // and stays the default for existing projects. Flat: net labels stay on their sheet,
  // ports, off-sheet connectors and power ports connect sheets. Hierarchical: ports meet
  // the sheet entries of their parent's sheet symbol. Automatic picks one of those as
  // Altium does. Imported harness connectivity is not modelled.
  const SCOPES = {global:"Global (net labels and ports connect across sheets)", automatic:"Automatic (from sheet entries and ports)",
    flat:"Flat (only ports and power ports connect across sheets)", hierarchical:"Hierarchical (ports connect to their parent's sheet entries)",
    "strict-hierarchical":"Strict Hierarchical (ports and power ports are local to their sheet)"};
  const SO = () => globalThis.WaffleSchObjects, H = () => globalThis.WaffleHierarchy;
  const scopeOf = (project, cfg = settings(project)) => cfg.scope;

  // ---- Settings -----------------------------------------------------------
  function defaults() {
    return {scope:"global", checks:Object.fromEntries(CHECKS.filter(c => !c.authored).map(c => [c.id, c.level])), matrix:{...MATRIX}};
  }
  const level = v => LEVELS.includes(v) ? v : undefined;
  // Read project.erc, ignoring unknown checks and invalid values.
  // The settings the rule book gives (WaffleProjectRules.erc: its unscoped ERC rules in this shape).
  // project.erc is read only when the book cannot be (no rules module, a bare settings object); it goes
  // with the rules mirror (project-rules.js).
  function settings(project) {
    const P = globalThis.WaffleProjectRules;
    let raw = null;
    if (P?.erc && Array.isArray(project?.documents)) try {raw = P.erc(project);} catch {raw = null;}
    if (raw == null) raw = project?.erc ?? null;
    return fromStored(raw);
  }
  // Settings from the stored shape ({version, scope?, checks, matrix}), ignoring unknown checks and invalid values.
  function fromStored(raw) {
    const out = defaults();
    if (!raw || typeof raw !== "object") return out;
    if (Object.hasOwn(SCOPES, raw.scope)) out.scope = raw.scope;
    for (const [id, v] of Object.entries(raw.checks || {})) if (BY_ID.has(id) && !BY_ID.get(id).authored && level(v)) out.checks[id] = v;
    for (const [k, v] of Object.entries(raw.matrix || {})) {
      const m = /^(\d+),(\d+)$/.exec(k);
      if (m && +m[1] < MATRIX_COUNT && +m[2] < MATRIX_COUNT && level(v)) out.matrix[pairKey(+m[1], +m[2])] = v;
    }
    return out;
  }
  // The stored form keeps only overrides, so new checks pick up their defaults.
  function stored(value) {
    const base = defaults(), checks = {}, matrix = {};
    for (const c of CHECKS) { const v = level(value?.checks?.[c.id]); if (!c.authored && v && v !== base.checks[c.id]) checks[c.id] = v; }
    for (let a = 0; a < MATRIX_COUNT; a++) for (let b = a; b < MATRIX_COUNT; b++) {
      const k = pairKey(a, b), v = level(value?.matrix?.[k]) || "No Report";
      if (v !== (base.matrix[k] || "No Report")) matrix[k] = v;
    }
    const scope = Object.hasOwn(SCOPES, value?.scope) && value.scope !== "global" ? value.scope : undefined;
    if (!scope && !Object.keys(checks).length && !Object.keys(matrix).length) return null;
    return {version:1, ...(scope ? {scope} : {}), checks, matrix};
  }
  // Options › OK: the unscoped ERC rules of the book become these settings (scoped ones stay).
  function save(project, value) {
    const s = stored(value), P = globalThis.WaffleProjectRules;
    if (!P?.edit) throw Error("The project rules module is not loaded.");
    const records = globalThis.WaffleDesignQueryRecord, all = records.selector("all");
    const sev = v => P.LEVEL_SEVERITY[v] || "warning", unscoped = [];
    const book = P.book(project), ids = new Map();
    for (const rule of book.list) if (P.isErc(rule.type) && !rule.sheets?.length && records.isAll(rule.scope) && !ids.has(rule.type)) ids.set(rule.type, rule.id);
    const idFor = type => ids.get(type) ?? A.id();
    for (const [id, v] of Object.entries(s?.checks || {})) {
      const type = P.ercType(id);
      unscoped.push({id: idFor(type), type, name: type.slice(3), enabled: true, priority: 1, scope: all, severity: sev(v), where: "schematic"});
    }
    if (Object.keys(s?.matrix || {}).length) unscoped.push({id: idFor("ercPinMatrix"), type: "ercPinMatrix", name: "ConnectionMatrix", enabled: true, priority: 1, scope: all, where: "schematic",
      matrix: Object.fromEntries(Object.entries(s.matrix).map(([k, v]) => [k, P.LEVEL_SEVERITY[v] || "off"]))});
    const previous = H()?.scopeRule(book);
    if (previous && previous.netScope === (s?.scope || "global")) unscoped.push(previous);
    else if (s?.scope) unscoped.push({id: idFor("ercNetScope"), type: "ercNetScope", name: "NetIdentifierScope", enabled: true, priority: 1, scope: all, where: "schematic", netScope: s.scope});
    P.edit(project, b => P.setErc(b, [...unscoped, ...b.list.filter(r => P.isErc(r.type) && (r.sheets?.length || !records.isAll(r.scope)))]));
    return s;
  }

  // ---- Sheet connectivity -------------------------------------------------
  // The same rules as Waffle.connectivity (model.js), which only returns net
  // names. ERC also needs the physical attachments at each point, so this graph
  // keeps them. tests/erc.cjs checks that both produce identical nets.
  const labelType = i => A.isOffsheet(i) ? "port" : i.kind === "power" || i.schPaint?.type === "power" ? "power" : i.kind === "port" || i.schPaint?.type === "port" ? "port" : "label";
  const isNoErc = i => /^no-?erc$/i.test(i.kind || "");
  const isPortItem = i => i && (i.kind === "port" || i.kind === "netlabel" && i.schPaint?.type === "port");
  function suppressedBy(rules, checkId, detail) {
    if (!rules?.length) return false;
    for (const set of rules) {
      if (set === null) return true;
      if (checkId && (set.has(checkId) || (detail && set.has(checkId + ":" + detail)))) return true;
    }
    return false;
  }
  function suppressSig(rules) {
    if (!rules?.length) return "0";
    return rules.map(s => s === null ? "*" : [...s].sort().join("+")).join("|");
  }
  function graph(doc, defs) {
    const parent = new Map(), coords = new Map(), contacts = [], names = [], wires = [], labels = [], junctions = new Map(), noErc = new Set();
    const noErcRules = new Map();
    const entryNodes = new Set(), busEnds = new Set(), directions = new Map(), objects = SO();
    const portContacts = [], entryContacts = [], buses = [], busEntries = [], sheetSymbols = [];
    const masked = objects?.maskedIds?.(doc, defs) || null;
    const touches = new Map(), implicitPins = []; // node -> Set of wire ids whose segments pass through it
    function node(p) {const k = A.pointKey(p); if (!parent.has(k)) {parent.set(k, k); coords.set(k, p);} return k;}
    function root(k) {let r = k; while (parent.get(r) !== r) r = parent.get(r); while (k !== r) {const n = parent.get(k); parent.set(k, r); k = n;} return r;}
    function join(a, b) {const x = root(a), y = root(b); if (x !== y) parent.set(y, x);}
    const count = (m, k) => m.set(k, (m.get(k) || 0) + 1);
    for (const i of doc.items) {
      if (masked?.has(i.id)) continue;
      if (A.isOffsheet(i) && i.io != null) {
        const electrical = A.offsheetIO(i.io);
        if (electrical !== "unspecified") {
          const at = [i.x, i.y];
          directions.set(i.id, {i, doc, key:A.pointKey(at), connector:true, pin:{electrical, at}});
        }
      }
      if (i.kind === "part") {
        const def = defs.get(i.def);
        for (const pin of A.pins(i, def, "schematic")) {
          const k = node(pin.at);
          contacts.push({i, pin, key:k});
          if (pin.hidden && A.implicitPowerNet) {
            const netName = A.implicitPowerNet(pin, i, def);
            if (netName) implicitPins.push([k, netName, i]);
          }
        }
      }
      if (i.kind === "wire" && i.points.length > 1) {
        const keys = i.points.map(node); for (const k of keys.slice(1)) join(keys[0], k);
        wires.push([i, keys[0], keys]); if (i.net) names.push([keys[0], i.net, i]);
      }
      if (i.kind === "junction") count(junctions, node([i.x, i.y]));
      if (i.kind === "netlabel" && !objects?.isBus(i.text)) {const k = node([i.x, i.y]); names.push([k, i.text, i]); labels.push({item:i, key:k, type:labelType(i)});}
      if (isPortItem(i) && Number.isFinite(i.x) && Number.isFinite(i.y)) {
        const at = [i.x, i.y], k = node(at);
        portContacts.push({i, doc, key:k, kind:"port", matrixType:portMatrixType(i.io), at, name:String(i.text || "").trim()});
      }
      if (objects?.KINDS.has(i.kind)) {
        // Power ports, ports and off-sheet connectors name nets; sheet entries are anonymous nodes.
        for (const [p, name] of objects.netSources(i)) {
          const k = node(p);
          if (name) {names.push([k, name, i]); labels.push({item:i, key:k, type:labelType(i)});} else entryNodes.add(k);
        }
        if (i.kind === "bus" && i.points?.length > 1) buses.push(i);
        if (i.kind === "busentry") {
          const pts = objects.hotspots(i);
          for (const p of pts) busEnds.add(A.pointKey(p));
          if (pts.length >= 2) busEntries.push({item:i, a:pts[0], b:pts[1]});
        }
        if (i.kind === "sheetsymbol") {
          sheetSymbols.push(i);
          for (const e of i.entries || []) {
            const at = objects.entryPoint(i, e), k = node(at);
            entryContacts.push({i, entry:e, doc, key:k, kind:"entry", matrixType:entryMatrixType(e.io), at, name:String(e.name || "").trim()});
          }
        }
      }
      if (isNoErc(i) && Number.isFinite(i.x) && Number.isFinite(i.y)) {
        const k = node([i.x, i.y]);
        const list = Array.isArray(i.checks) && i.checks.length ? new Set(i.checks.map(String)) : null;
        if (!noErcRules.has(k)) noErcRules.set(k, []);
        noErcRules.get(k).push(list);
        if (list === null) noErc.add(k);
      }
    }
    const rows = new Map(), cols = new Map();
    const add = (m, k, v) => {if (!m.has(k)) m.set(k, []); m.get(k).push(v);};
    for (const [k, p] of coords) {add(rows, Math.round(p[1] * 10000), [k, p]); add(cols, Math.round(p[0] * 10000), [k, p]);}
    for (const [w, k] of wires) for (let n = 1; n < w.points.length; n++) {
      const a = w.points[n - 1], b = w.points[n];
      const candidates = a[1] === b[1] ? rows.get(Math.round(a[1] * 10000)) : a[0] === b[0] ? cols.get(Math.round(a[0] * 10000)) : coords;
      for (const [j, p] of candidates || []) if (A.nearSegment(p, a, b) < 0.00011) {
        join(k, j);
        if (!touches.has(j)) touches.set(j, new Set());
        touches.get(j).add(w.id);
      }
    }
    // Signal harness local connections and implicit hidden power pins match Waffle.connectivity.
    const harnessNets = globalThis.WaffleSchHarness?.harnessNetworks?.(doc, {masked});
    const busHarnessBindings = [];
    if (harnessNets?.length) {
      const hRoots = new Map();
      const hKey = (netId, m) => netId + "\0" + m;
      const synthRoot = k => {
        if (!hRoots.has(k)) hRoots.set(k, "H:" + k);
        const r = hRoots.get(k);
        if (!parent.has(r)) parent.set(r, r);
        return r;
      };
      for (const hn of harnessNets) {
        for (const b of hn.bindings) {
          if (b.subNetId) {
            join(synthRoot(hKey(hn.id, b.member)), synthRoot(hKey(b.subNetId, b.subMember)));
            continue;
          }
          if (b.bus) {
            busHarnessBindings.push([synthRoot(hKey(hn.id, b.member)), b.member]);
            continue;
          }
          const ptKey = node(b.at), mk = hKey(hn.id, b.member);
          if (hRoots.has(mk)) join(ptKey, hRoots.get(mk));
          else hRoots.set(mk, ptKey);
        }
      }
    }
    // Physical groups, before net labels with the same name are joined.
    const physical = new Map();
    for (const k of parent.keys()) physical.set(k, root(k));
    // Hidden power pins (Waffle.implicitPowerNet) only take their implicit net when no
    // explicit wire, net label, port, power port or sheet entry connects to their physical group.
    if (implicitPins.length) {
      const wiredPhysical = new Set();
      for (const [, k] of wires) wiredPhysical.add(physical.get(k));
      for (const [k] of names) wiredPhysical.add(physical.get(k));
      for (const k of entryNodes) wiredPhysical.add(physical.get(k));
      for (const [k, netName, item] of implicitPins) if (!wiredPhysical.has(physical.get(k))) names.push([k, netName, item]);
    }
    const labelRoots = new Map();
    for (const [k, name] of names) {if (labelRoots.has(name)) join(k, labelRoots.get(name)); else labelRoots.set(name, k);}
    for (const [hk, member] of busHarnessBindings) if (labelRoots.has(member)) join(hk, labelRoots.get(member));
    const groups = new Map();
    function group(k) {const r = root(k); if (!groups.has(r)) groups.set(r, {root:r, names:new Set(), sources:[], pins:[], wires:[]}); return groups.get(r);}
    for (const [k, name, item] of names) {const g = group(k); g.names.add(name); g.sources.push({name, item, key:k});}
    for (const c of contacts) group(c.key).pins.push(c);
    for (const [w, k] of wires) group(k).wires.push(w);
    const byPin = new Map(), byWire = new Map(), nets = [];
    for (const g of groups.values()) {
      if (g.pins.length < 2 && !g.wires.length && !g.names.size) continue;
      const first = g.pins[0];
      g.name = [...g.names][0] || (first ? A.autoNetName(doc, g.pins.map(c => [c.i.ref, c.pin.number])) || "Net-" + first.i.ref + "-" + first.pin.number : "Net-" + (nets.length + 1));
      for (const c of g.pins) byPin.set(c.i.id + "/" + c.pin.number, g.name);
      for (const w of g.wires) byWire.set(w.id, g.name);
      nets.push(g);
    }
    // What is physically attached at each point (before label joins).
    const physicalContent = new Map();
    function content(r) {if (!physicalContent.has(r)) physicalContent.set(r, {pins:0, wires:0, labels:0}); return physicalContent.get(r);}
    for (const c of contacts) content(physical.get(c.key)).pins++;
    for (const [, k] of wires) content(physical.get(k)).wires++;
    for (const l of labels) content(physical.get(l.key)).labels++;
    const pinsAt = new Map(), labelsAt = new Map(), vertexAt = new Map();
    for (const c of contacts) count(pinsAt, c.key);
    for (const l of labels) count(labelsAt, l.key);
    for (const [, , keys] of wires) for (const k of keys) count(vertexAt, k);
    const entryGroups = new Set([...entryNodes].map(k => physical.get(k)));
    const suppresses = (key, checkId, detail) => suppressedBy(noErcRules.get(key), checkId, detail);
    return {doc, byPin, byWire, nets, contacts, wires, labels, groups, noErc, noErcRules, suppresses, touches, junctions, pinsAt, labelsAt, vertexAt,
      entryNodes, entryGroups, busEnds, buses, busEntries, sheetSymbols, portContacts, entryContacts, directions, masked,
      rootOf:k => parent.has(k) ? root(k) : k,
      physicalOf:k => physical.get(k), physicalContent:r => physicalContent.get(r) || {pins:0, wires:0, labels:0}, netOf:k => groups.get(root(k)),
      point:k => coords.get(k)};
  }

  // ---- Checks -------------------------------------------------------------
  const upper = s => String(s || "").trim().toUpperCase();
  const unannotated = ref => !String(ref || "").trim() || String(ref).includes("?");
  const natural = new Intl.Collator("en", {numeric:true});
  const pinText = c => c.i.ref + "-" + c.pin.number + (c.pin.name && c.pin.name !== c.pin.number ? " (" + c.pin.name + ")" : "");
  const list = (values, max = 4) => values.slice(0, max).join(", ") + (values.length > max ? " and " + (values.length - max) + " more" : "");
  // run() drains steps(), a generator that yields between stages and after each sheet, so live
  // checking (checks.js) can slice it. A results cache opts into the journal-certified sheet graphs.
  const hasCalculations = project => (project?.documents || []).some(d => d.kind === "schematic" &&
    d.items?.some(i => i?.kind === "calculation" || i?.kind === "textframe" && i.calculation != null));
  const hasCalculationAssertions = project => project.rules?.list?.some(r =>
    r.type === "ercCalculationAssertion" && r.enabled !== false && r.severity !== "off");
  function loadCalculations(project) {
    if (!hasCalculations(project)) return null;
    return globalThis.WaffleCalculations || globalThis.WaffleLazy?.need("WaffleCalculations");
  }
  async function prepareCalculations(project, options = {}) {
    const C = await loadCalculations(project);
    if (!C) return null;
    return C.evaluate(project, options);
  }
  function run(project, options = {}) {
    const span = globalThis.WaffleDiagnostics?.performance?.begin("erc", "check");
    return span ? span.run(compileChecks, project, options) : compileChecks(project, options);
  }
  function compileChecks(project, options = {}) {
    if (options.calculationSnapshot === undefined && hasCalculationAssertions(project)) {
      const calculations = globalThis.WaffleCalculations;
      if (!calculations) throw Error("Prepare the calculation snapshot before checking assertions.");
      options = {...options, calculationSnapshot: calculations.evaluateSnapshot(project, {revision: options.revision})};
    }
    const it = steps(project, options);
    let r = it.next();
    while (!r.done) r = it.next();
    return r.value;
  }
  async function runAsync(project, options = {}) {
    if (options.calculationSnapshot !== undefined || !hasCalculationAssertions(project) || !globalThis.document) return run(project, options);
    const calculationSnapshot = await prepareCalculations(project, options);
    return run(project, {...options, calculationSnapshot});
  }
  // Keep ERC findings with this ERC run's cache; its geometry lives in the shared sheet entry.
  // A consumer that supplies no cache gets the full reference computation.
  function graphOf(project, doc, defs, options, rebuilt) {
    const sheet = options.cache && A.sheetEntry(project, doc, defs);
    if (!sheet) { rebuilt.add(doc.id); return graph(doc, defs); }
    let e = options.cache.get(doc);
    if (e?.sheet !== sheet) { e = {sheet}; rebuilt.add(doc.id); }
    options.entries.set(doc, e);
    return sheet.erc ??= graph(doc, defs);
  }
  const netSigs = new WeakMap();
  // Scoped ERC rules (project.rules, project-rules.js): rules of the erc* types that apply to some sheets,
  // nets or components only. null when there are none (ERC then reads the unscoped rules alone).
  // Subjects: {component (designator), net, sheet}; scopes: All, Net, Component, Net Class, Component
  // Class (by designator, as on boards) and queries (InComponentClass('TestPoints'), InNet('VBUS') ...).
  const classFamilies = new Set(["netclass","componentclass"]);
  function usesBoardScopes(project) {
    return globalThis.WaffleDesignQueryRecord?.ercUsesBoardScopes(project) ??
      !!project?.rules?.list?.some(r => r.scope && r.enabled !== false && globalThis.WaffleProjectRules?.isErc(r.type));
  }
  function scopedRules(project, book = project?.rules, {includeUnscoped = false} = {}) {
    const P = globalThis.WaffleProjectRules, K = globalThis.WaffleRules?.kit;
    if (!P?.book || !book) return null;
    const list = (book.list || []).filter(r => P.isErc(r.type) && r.type !== "ercNetScope" &&
      (r.type !== "ercCalculationAssertion" || r.severity !== "off" && globalThis.WaffleDesignQueryRecord?.isFuture(r.scope)) &&
      r.enabled !== false && (includeUnscoped || r.sheets?.length || !K.allScope(r.scope))).sort((a,b) => (a.priority || 1) - (b.priority || 1));
    if (!list.length) return null;
    const boards = project.documents.filter(d => d.kind === "pcb"), membership = new Map();
    function classes(family) {
      if (membership.has(family)) return membership.get(family);
      const result = new Map();
      for (const b of boards) {
        const source = family === "netclass" ? Object.entries(globalThis.WaffleRules.netClasses(b,{project}) || {}) : globalThis.WaffleComponentClasses?.map(b,project) || [];
        for (const [key,values] of source) {
          if (!result.has(key)) result.set(key,new Set());
          for (const value of values) result.get(key).add(value);
        }
      }
      membership.set(family,result);
      return result;
    }
    const perDoc = new Map(), errors = new Map(), dependencies = new Set();
    const byType = new Map();
    for (const r of list) {
      const check = {id:r.id,type:r.type,name:r.name,priority:r.priority,sheets:new Map(), level:P.SEVERITY_LEVEL[r.severity] ?? "No Report",
        matrix:r.matrix ? Object.fromEntries(Object.entries(r.matrix).map(([k,v]) => [k,P.SEVERITY_LEVEL[v] ?? "No Report"])) : null};
      for (const doc of project.documents) {
        if (doc.kind !== "schematic" && !(doc.kind === "pcb" && r.type === "ercBoardMismatch")) continue;
        if (r.sheets?.length && !r.sheets.includes(doc.id)) continue;
        if (!perDoc.has(doc)) perDoc.set(doc,K.scopePlans(Q => Q.context(project,doc,{domain:"schematic",
          ruleValue() { return doc.kind==="pcb" ? undefined : null; },
          resolveRef({family,name,binding}) {
            if (binding?.target || !classFamilies.has(family)) return undefined;
            if (classes(family).has(name) || name === (family === "netclass" ? "All Nets" : "All Components")) return {target:{name}};
            return undefined;
          },
          relation(subject,family,target) {
            if (!classFamilies.has(family)) return undefined;
            const key = family === "netclass" ? subject.net : subject.component;
            return !!key && (classes(family).get(target.name)?.has(key) ?? target.name === (family === "netclass" ? "All Nets" : "All Components"));
          }
        })));
        const {plan,diagnostics} = perDoc.get(doc)(r.scope);
        for (const d of diagnostics) {
          const issue = K.scopeDiagnostic(r,"scope",d), key = JSON.stringify(issue);
          if (!errors.has(key)) errors.set(key,{...issue,documentId:doc.id});
        }
        if (plan) {
          check.sheets.set(doc,plan);
          for (const dependency of plan.dependencies) dependencies.add(dependency);
        }
      }
      if (!byType.has(r.type)) byType.set(r.type,[]);
      byType.get(r.type).push(check);
    }
    // A class can change on a different board while the sheet's connectivity
    // and authored rule stay identical.
    const sets = [...membership].map(([family,map]) => [family,[...map].map(([k,v]) => [k,[...v].sort()])]);
    const sig = JSON.stringify([list,sets,[...errors.values()]]);
    return {sig, byType, get diagnostics(){return [...errors.values()];}, dependencies, rule(check,doc,subject) {
      for (const r of byType.get(P.ercType(check)) || []) {
        const plan = r.sheets.get(doc);
        if (!plan) continue;
        const match = plan.test(subject);
        if (match === true) return r;
        const missing = match === null && plan.requiredMissing?.(subject);
        if (missing) {
          const key=JSON.stringify([r.id,doc.id,missing.code,missing.span]);
          if (!errors.has(key)) errors.set(key,{...K.scopeDiagnostic(r,"scope",missing),documentId:doc.id,objectId:subject.id});
        }
      }
      return null;
    }};
  }
  function ruleSubject(doc,item,net,component,instanceId,point) {
    return {docId:doc?.id,sheet:doc?.id,item,id:item?.id,kind:item?.kind,net,
      component:item?.kind === "part" ? item.ref : component,instanceId,at:point ?? (Number.isFinite(item?.x) ? [item.x,item.y] : undefined)};
  }
  function* steps(project, options = {}) {
    options = {...options, entries:new Map()};
    const cfg = options.settings || settings(project), now = options.time || new Date();
    const defs = options.defs || new Map((project.library || []).map(d => [d.id, d]));
    const sheets = (project.documents || []).filter(d => d.kind === "schematic");
    const boards = (project.documents || []).filter(d => d.kind === "pcb");
    const messages = [];
    const reuse = list => { for (const m of list) messages.push(m.time === now ? m : {...m, time:now}); };
    // Scoped ERC rules of the project rule book (project-rules.js): the first matching rule of a check sets
    // its level for that finding (off drops it); unscoped rules are cfg (the project.erc mirror) as before.
    const scoped = options.scoped !== undefined ? options.scoped : scopedRules(project);
    const projectRules = globalThis.WaffleProjectRules;
    const fallbacks = options.onCheck && !options.settings ? projectRules?.ercFallbacks(project) : null;
    function report(check, doc, text, object, point, extra) {
      const subject = (scoped || options.onCheck) ? ruleSubject(doc,object,extra?.net,extra?.component,
        extra?.instanceId ?? object?.mcInstance?.id,point) : null;
      const rule = scoped?.rule(check,doc,subject);
      const mode = rule ? rule.level : cfg.checks[check] ?? BY_ID.get(check)?.level;
      const finding = CLASS[mode] ? {class:CLASS[mode], source:"Compiler", check, text, document:doc?.name || "", documentId:doc?.id,
        objectId:object?.id, point:point ? [point[0], point[1]] : object && Number.isFinite(object.x) ? [object.x, object.y] : undefined, time:now, ...extra} : null;
      if (finding) messages.push(finding);
      options.onCheck?.(check,doc,subject,rule ?? fallbacks?.get(projectRules.ercType(check)),finding);
    }
    const graphs = [], rebuilt = new Set(); // sheets whose graph was built in this run (live checking)
    for (const s of sheets) { graphs.push(graphOf(project, s, defs, options, rebuilt)); yield "graph"; }
    const maskedByDoc = new Map(graphs.map(g => [g.doc.id, g.masked]));
    const graphByDoc = new Map(graphs.map(g => [g.doc.id, g]));
    // Graphical and mechanical parts (Altium component kinds) are not electrical: no pin checks.
    const quiet = i => !!SO()?.notElectrical?.(i, defs.get(i.def));
    const parts = (globalThis.WaffleMultichannel?.ercParts(project, sheets, !!options.cache) || sheets.flatMap(s => s.items.filter(i => i.kind === "part").map(i => ({i, doc:s}))))
      .filter(p => !maskedByDoc.get(p.doc.id)?.has(p.i.id) && SO()?.componentKind?.(p.i, defs.get(p.i.def)) !== "graphical");

    // Designators.
    const gateLabel = u => u <= 26 ? String.fromCharCode(64 + u) : String(u);
    const paramBag = (part, def) => {
      const m = new Map();
      const read = bag => {
        if (!bag || typeof bag !== "object") return;
        const rows = Array.isArray(bag) ? bag.map(r => [r?.name, r?.value]) : Object.entries(bag);
        for (const [k, v] of rows) {
          if (typeof k !== "string" || /^(DESIGNATOR|COMMENT)$/i.test(k.trim())) continue;
          const raw = v && typeof v === "object" ? v.value : v;
          const val = String(raw ?? "").trim();
          if (val) m.set(k.trim(), val); else m.delete(k.trim());
        }
      };
      read(def?.parameters); read(part.parameters);
      m.set("Comment", String(part.value ?? def?.value ?? "").trim());
      m.set("Footprint", String(part.footprintName || def?.activeFootprint || def?.footprintName || def?.footprint?.name || "").trim());
      return m;
    };
    const byRef = new Map();
    for (const p of parts) {
      if (unannotated(p.i.ref)) {report("unannotated", p.doc, "Component " + (p.i.ref || "(no designator)") + " " + (defs.get(p.i.def)?.name || p.i.value || "") + " has not been annotated", p.i); continue;}
      const k = upper(p.i.ref); if (!byRef.has(k)) byRef.set(k, []); byRef.get(k).push(p);
    }
    const multiGroups = [];
    for (const group of byRef.values()) {
      if (group.length < 2) continue;
      // Altium multi-part components share one designator: the parts come from
      // one library reference and their visible pins do not overlap.
      const ds = group.map(p => defs.get(p.i.def));
      if ((A.unitCount(ds[0]) || 1) > 1 && group.every(p => p.i.def === group[0].i.def)) {
        const seen = new Map();
        for (const p of group) {
          const u = A.unitOf(p.i) || 1;
          if (seen.has(u)) report("duplicateGate", p.doc, "Gate " + gateLabel(u) + " of " + p.i.ref + " is placed more than once", p.i, undefined, {sig:"gate:" + u});
          else seen.set(u, p);
        }
        multiGroups.push(group);
        continue;
      }
      const visible = ds.map(d => (d?.symbol?.pins || []).filter(pin => !pin.hidden).map(pin => pin.number));
      const numbers = visible.flat();
      const multipart = ds.every(d => d && d.name === ds[0].name) && visible.every(v => v.length) && new Set(numbers).size === numbers.length;
      if (multipart) { multiGroups.push(group); continue; }
      for (const p of group) {
        const others = group.filter(o => o !== p).map(o => o.doc === p.doc ? "this sheet" : o.doc.name);
        report("duplicateDesignators", p.doc, "Duplicate component designator " + p.i.ref + " (also on " + list([...new Set(others)]) + ")", p.i);
      }
    }

    for (const group of byRef.values()) {
      const d = defs.get(group[0].i.def), count = A.unitCount(d) || 1;
      if (!(count > 1) || !group.every(p => p.i.def === d.id)) continue;
      const used = new Set(group.map(p => A.unitOf(p.i) || 1));
      for (let g = 1; g <= count; g++) {
        if (used.has(g)) continue;
        const own = (d.symbol.pins || []).filter(x => x.part === g);
        if (own.length && own.every(x => pinType(x) === PWR))
          report("missingPowerGate", group[0].doc, "Power gate " + gateLabel(g) + " of " + group[0].i.ref + " is not placed; pins " + own.map(x => x.number).join(", ") + " are unconnected", group[0].i, undefined, {sig:"gate:" + g});
        else
          report("unplacedGate", group[0].doc, "Gate " + gateLabel(g) + " of " + group[0].i.ref + " is not placed" + (own.length ? " (pins " + own.map(x => x.number).join(", ") + ")" : ""), group[0].i, undefined, {sig:"unplacedGate:" + g});
      }
    }
    // Mismatched parameters across gates of a multi-part component.
    for (const group of multiGroups) {
      const bags = group.map(p => ({p, u:A.unitOf(p.i) || 1, map:paramBag(p.i, defs.get(p.i.def))}));
      const keys = [...new Set(bags.flatMap(b => [...b.map.keys()]))].sort(natural.compare);
      for (const key of keys) {
        const vals = bags.map(b => b.map.get(key) || "");
        if (new Set(vals).size < 2) continue;
        const firstDiff = bags.find((b, idx) => idx > 0 && vals[idx] !== vals[0])?.p || group[0];
        const detail = list(bags.map((b, idx) => b.p.i.ref + (A.unitCount(defs.get(b.p.i.def)) > 1 ? gateLabel(b.u) : "") + ": " + (vals[idx] || "(empty)")), 4);
        report("mismatchedPartParams", firstDiff.doc, "Multi-part component " + group[0].i.ref + " has mismatched " + key + " across gates (" + detail + ")", firstDiff.i, undefined, {sig:"param:" + key});
      }
    }
    // Duplicate pin numbers on a component symbol (within the same display mode).
    const dupPinChecked = new Set();
    const pinMode = pin => A.itemDisplayMode ? A.itemDisplayMode(pin) : (Number.isInteger(pin.displayMode) && pin.displayMode >= 0 ? pin.displayMode : (pin.alt === true ? 1 : pin.alt === false ? 0 : null));
    for (const p of parts) {
      if (quiet(p.i)) continue;
      const d = defs.get(p.i.def), pins = d?.symbol?.pins;
      if (!pins?.length) continue;
      const ck = (unannotated(p.i.ref) ? p.i.id : upper(p.i.ref)) + "|" + d.id;
      if (dupPinChecked.has(ck)) continue;
      dupPinChecked.add(ck);
      const modes = new Set(pins.map(pinMode).filter(m => m != null));
      const modeList = modes.size ? [...modes] : [0];
      const dups = new Set();
      for (const m of modeList) {
        const seen = new Set();
        for (const pin of pins) {
          const pm = pinMode(pin);
          if (pm != null && pm !== m) continue;
          const num = String(pin.number ?? "").trim();
          if (!num) continue;
          if (seen.has(num)) dups.add(num); else seen.add(num);
        }
      }
      if (dups.size) {
        const sorted = [...dups].sort(natural.compare);
        report("duplicatePinNumbers", p.doc, "Component " + p.i.ref + " (" + (d.name || d.id) + ") has duplicate pin number" + (sorted.length === 1 ? "" : "s") + ": " + list(sorted, 6), p.i, undefined, {sig:"dupPins:" + sorted.join(",")});
      }
    }
    yield "designators";
    // Board links.
    const boardParts = boards.flatMap(b => b.items.filter(i => i.kind === "part").map(i => ({i, doc:b})));
    const boardLinks = new Set(boardParts.map(p => p.i.link).filter(Boolean)), boardRefs = new Set(boardParts.map(p => upper(p.i.ref)));
    const onBoard = p => (p.i.link && boardLinks.has(p.i.link)) || boardRefs.has(upper(p.i.ref));
    for (const p of parts) {
      const d = defs.get(p.i.def);
      if (!d?.footprint && !String(d?.footprintName || "").trim() && !onBoard(p))
        report("missingFootprint", p.doc, "Component " + p.i.ref + " " + (d?.name || "") + " has no footprint", p.i);
      const life = globalThis.WaffleLibraryStore?.lifecycleOf ? WaffleLibraryStore.lifecycleOf(d) : String(d?.state || "").trim().toLowerCase();
      if (life === "obsolete")
        report("obsoletePart", p.doc, "Component " + p.i.ref + " (" + (d?.name || p.i.def) + ") uses an obsolete library definition", p.i);
    }
    for (const board of boards) {
      const placed = boardParts.filter(p => p.doc === board);
      if (!placed.length) continue; // An empty board has not been populated yet.
      const links = new Set(placed.map(p => p.i.link).filter(Boolean)), refs = new Set(placed.map(p => upper(p.i.ref)));
      for (const p of parts) if (!unannotated(p.i.ref) && !((p.i.link && links.has(p.i.link)) || refs.has(upper(p.i.ref))))
        report("boardMismatch", p.doc, "Component " + p.i.ref + " is not on " + board.name, p.i, undefined, {sig:"board:" + board.id});
    }
    if (boardParts.length) {
      const links = new Set(parts.map(p => p.i.link).filter(Boolean)), refs = new Set(parts.map(p => upper(p.i.ref)));
      for (const p of boardParts) if (!((p.i.link && links.has(p.i.link)) || refs.has(upper(p.i.ref))))
        report("boardMismatch", p.doc, "Board component " + p.i.ref + " has no schematic component", p.i, undefined, {sig:"orphan"});
    }

    yield "boards";
    // Sheet hierarchy and project-wide net names.
    let hier = null;
    try {
      const h = H(), hierarchyOptions = {defs, scope:cfg.scope, publish:options.publishHierarchy};
      if (options.compileHierarchy) hier = options.compileHierarchy(hierarchyOptions);
      else if (h) hier = options.cache ? h.compileCached(project, hierarchyOptions) : h.compile(project, hierarchyOptions);
    }
    catch (error) {messages.push({class:"Warning", source:"Compiler", check:"hierarchy", text:"Hierarchy could not be compiled: " + error.message, document:"", time:now});}
    for (const issue of hier?.issues || []) {
      if (issue.kind === "channelLimit") {
        messages.push({class:"Error",source:"Compiler",check:"hierarchy",text:issue.text,document:issue.doc.name,documentId:issue.doc.id,
          objectId:issue.item.id,point:[issue.item.x,issue.item.y],time:now});
        continue;
      }
      const check = {missingSheet:"missingSheet", cycle:"hierarchyLoop", unmatchedEntry:"unmatchedEntries", unmatchedPort:"unmatchedEntries", harnessTypeMismatch:"unmatchedEntries"}[issue.kind];
      const port = issue.kind === "unmatchedPort" ? issue.doc.items.find(i => (i.kind === "port" || i.kind === "netlabel" && i.schPaint?.type === "port") && i.text === issue.port) : null;
      if (check) report(check, issue.doc, issue.text, issue.item || port, undefined, {sig:issue.kind + ":" + (issue.entry?.name ?? issue.port ?? issue.item?.sheet ?? "")});
    }

    yield "hierarchy";
    // Buses: widths, malformed syntax, out-of-range slices, and invalid bus-entry taps.
    const S = SO(), busBase = n => String(n || "").trim().replace(/[[{].*$/, "");
    const onBusSeg = (pt, busList) => busList.some(b => b.points.some((q, n) => n && A.nearSegment(pt, b.points[n - 1], q) < 1e-4));
    if (S?.busNetworks) for (const doc of sheets) {
      const g = graphByDoc.get(doc.id), masked = g?.masked;
      // Malformed bus syntax on net labels, ports, off-sheet connectors and sheet entries.
      if (S.busMalformed) for (const i of doc.items) {
        if (masked?.has(i.id)) continue;
        if (i.kind === "sheetsymbol") {
          for (const e of i.entries || []) if (S.busMalformed(e.name)) {
            const at = S.entryPoint(i, e);
            if (!g?.suppresses(A.pointKey(at), "busSlice"))
              report("busSlice", doc, "Malformed bus name " + e.name + " on sheet entry of " + (i.name || "sheet symbol"), i, at, {sig:"malformed:" + e.name});
          }
        } else if ((i.kind === "netlabel" || i.kind === "port" || i.kind === "offsheet") && S.busMalformed(i.text)) {
          if (!g?.suppresses(A.pointKey([i.x, i.y]), "busSlice"))
            report("busSlice", doc, "Malformed bus name " + i.text, i, [i.x, i.y], {sig:"malformed:" + i.text});
        }
      }
      for (const net of S.busNetworks(doc)) {
        const names = [...new Map(net.names.filter(n => !masked?.has(n.item?.id) && !S.repeatEntry(n.name)).map(n => [n.name, n])).values()];
        const ranges = names.map(n => ({n, r:S.busRange?.(n.name) || null}));
        // Same-base vector sub-slices: check bounds against widest trunk on the same base.
        const byBase = new Map();
        for (const x of ranges) if (x.r) { if (!byBase.has(x.r.base)) byBase.set(x.r.base, []); byBase.get(x.r.base).push(x); }
        let allValidSubSlices = names.length >= 2 && ranges.every(x => x.r) && byBase.size === 1;
        for (const [base, group] of byBase) {
          if (group.length < 2) continue;
          const trunk = group.slice().sort((a, b) => b.r.width - a.r.width || a.r.lo - b.r.lo)[0];
          for (const sub of group) {
            if (sub === trunk) continue;
            if (sub.r.lo < trunk.r.lo || sub.r.hi > trunk.r.hi) {
              allValidSubSlices = false;
              const at = sub.n.entry ? S.entryPoint(sub.n.item, sub.n.entry) : Number.isFinite(sub.n.item?.x) ? [sub.n.item.x, sub.n.item.y] : undefined;
              if (!at || !g?.suppresses(A.pointKey(at), "busSlice"))
                report("busSlice", doc, "Bus slice " + sub.n.name + " falls outside bus " + trunk.n.name + " (base " + base + ")", sub.n.item, at, {sig:"slice:" + sub.n.name + ":" + trunk.n.name});
            }
          }
        }
        if (!allValidSubSlices && new Set(names.map(n => S.busWidth(n.name))).size >= 2) {
          const at = names[1].entry ? S.entryPoint(names[1].item, names[1].entry) : undefined;
          report("busWidth", doc, "Bus widths differ on one bus: " + list(names.map(n => n.name + " (" + S.busWidth(n.name) + ")"), 6), names[1].item, at, {sig:"bus:" + names.map(n => n.name).sort().join(",")});
        }
        // Bus-entry wire tap validation: a wire tapped off a named bus must carry a member of that bus.
        if (names.length && g?.busEntries?.length) {
          const allowed = new Set(names.flatMap(n => S.busMembers(n.name)));
          const busListText = list(names.map(n => n.name), 4);
          const reportedTaps = new Set();
          for (const be of g.busEntries) {
            const aOn = onBusSeg(be.a, net.buses), bOn = onBusSeg(be.b, net.buses);
            if (aOn === bOn) continue;
            const tapKey = A.pointKey(aOn ? be.b : be.a), tapPhys = g.physicalOf(tapKey);
            if (!tapPhys) continue;
            for (const l of g.labels) {
              if (l.type !== "label" || g.physicalOf(l.key) !== tapPhys) continue;
              const lname = String(l.item.text || "").trim();
              if (!lname || allowed.has(lname) || S.isBus(lname) || g.suppresses(l.key, "busSlice")) continue;
              const rk = l.item.id + "|" + lname;
              if (reportedTaps.has(rk)) continue;
              reportedTaps.add(rk);
              report("busSlice", doc, "Bus tap " + lname + " is not a member of bus " + busListText, l.item, [l.item.x, l.item.y], {sig:"tap:" + lname});
            }
          }
        }
      }
      for (const sym of doc.items.filter(i => i.kind === "sheetsymbol" && !masked?.has(i.id))) {
        const child = A.childSheet(project, doc, sym);
        if (!child) continue;
        const childMasked = maskedByDoc.get(child.id);
        const ports = child.items.filter(i => !childMasked?.has(i.id) && isPortItem(i) && S.isBus(i.text));
        for (const e of sym.entries || []) {
          if (!S.isBus(e.name) || ports.some(p => p.text.trim() === e.name.trim())) continue;
          const port = ports.find(p => busBase(p.text) === busBase(e.name));
          if (!port) continue;
          if (S.busWidth(port.text) !== S.busWidth(e.name))
            report("busWidth", doc, "Sheet entry " + e.name + " on " + (sym.name || "sheet symbol") + " is " + S.busWidth(e.name) + " wide; port " + port.text.trim() + " on " + child.name + " is " + S.busWidth(port.text), sym, S.entryPoint(sym, e), {sig:"entry:" + e.name});
          else {
            const er = S.busRange?.(e.name), pr = S.busRange?.(port.text);
            if (er && pr && (er.lo !== pr.lo || er.hi !== pr.hi))
              report("busSlice", doc, "Sheet entry bus slice " + e.name + " on " + (sym.name || "sheet symbol") + " does not match port " + port.text.trim() + " on " + child.name, sym, S.entryPoint(sym, e), {sig:"entrySlice:" + e.name + ":" + port.text.trim()});
          }
        }
      }
    }

    yield "buses";
    // Per-sheet physical checks. Live checking (options.cache) keeps a sheet's findings while the sheet,
    // the library and the settings are unchanged; the project nets are built from the hierarchy.
    const projectNets = new Map(), namedOn = new Map();
    const floatingInputsOn = CLASS[cfg.checks.floatingInputs];
    const reusableScopes=!scoped || ![...scoped.dependencies || []].some(k=>k.startsWith("geometry:") || k.startsWith("rule:") || k==="field:length");
    const cfgSig = options.cache ? JSON.stringify(cfg) + (scoped ? "|" + scoped.sig : "") : "";
    const scope = scopeOf(project, cfg), effective = hier?.effective || (scope === "automatic" ? "global" : scope);
    const localNames = effective === "flat" || effective === "hierarchical" || effective === "strict-hierarchical";
    for (const g of graphs) {
      const doc = g.doc, e = options.entries.get(doc);
      const grid = doc.electricalGrid ?? doc.grid ?? 2.54;
      const physSig = cfgSig + "|" + (grid ?? "");
      if (reusableScopes && e?.phys && e.physSig === physSig) reuse(e.phys);
      else {
      const start = messages.length;
      for (const c of g.contacts) {
        if (c.pin.hidden || c.pin.noConnect || quiet(c.i)) continue;
        const net = g.netOf(c.key);
        if (net?.name || g.entryGroups.has(g.physicalOf(c.key))) continue;
        if (pinType(c.pin) === IN && floatingInputsOn) {
          if (!g.suppresses(c.key, "floatingInputs")) report("floatingInputs", doc, "Floating input pin " + pinText(c), c.i, c.pin.at, {sig:"pin:" + c.pin.number});
        } else if (!g.suppresses(c.key, "unconnectedPins")) {
          report("unconnectedPins", doc, "Unconnected pin " + pinText(c), c.i, c.pin.at, {sig:"pin:" + c.pin.number});
        }
      }
      for (const l of g.labels) {
        const attached = g.physicalContent(g.physicalOf(l.key));
        if (attached.pins || attached.wires || g.entryGroups.has(g.physicalOf(l.key))) continue;
        // Ports usually meet sheet entries or harnesses, which are not modelled.
        if (l.type === "power" && !g.suppresses(l.key, "floatingPower")) report("floatingPower", doc, "Floating power object " + l.item.text, l.item);
        else if (l.type === "label" && !g.suppresses(l.key, "floatingLabels")) report("floatingLabels", doc, "Floating net label " + l.item.text, l.item);
      }
      for (const [w, , keys] of g.wires) {
        // A free end on a wire that carries a net label is a labelled stub, a
        // common Altium drawing style, and is not reported.
        if (g.physicalContent(g.physicalOf(keys[0])).labels) continue;
        for (const end of [0, keys.length - 1]) {
          const k = keys[end];
          const attached = g.pinsAt.get(k) || g.labelsAt.get(k) || g.junctions.get(k) || g.suppresses(k, "danglingWires") || g.entryNodes.has(k) || g.busEnds.has(k) ||
            (g.vertexAt.get(k) || 0) > 1 || [...(g.touches.get(k) || [])].some(id => id !== w.id);
          if (!attached) {const net = g.netOf(k); report("danglingWires", doc, "Unconnected wire end" + (net?.names.size || net?.pins.length ? " on net " + net.name : ""), w, g.point(k), {sig:"end:" + (end ? 1 : 0), ...(net?.names.size ? {net:net.name} : {})});}
        }
      }
      for (const net of g.nets) if (net.names.size > 1) {
        if (net.sources.some(s => g.suppresses(s.key, "multipleNames"))) continue;
        const second = net.sources.find(s => s.name !== net.name);
        if (!second || !g.suppresses(second.key, "multipleNames"))
          report("multipleNames", doc, "Net has multiple names: " + list([...net.names], 6), second?.item || net.sources[0]?.item, undefined, {sig:"names:" + [...net.names].sort().join(","), net:net.name});
      }
      // Unconnected parent sheet entries.
      for (const ec of g.entryContacts) {
        const k = ec.key;
        if (g.suppresses(k, "unconnectedSheetEntry")) continue;
        const attached = g.pinsAt.get(k) || g.labelsAt.get(k) || g.vertexAt.get(k) || (g.touches.get(k)?.size > 0) || g.busEnds.has(k) || onBusSeg(ec.at, g.buses);
        if (!attached) report("unconnectedSheetEntry", doc, "Sheet entry " + ec.name + " on " + (ec.i.name || "sheet symbol") + " is not connected on " + doc.name, ec.i, ec.at, {sig:"unconnEntry:" + (ec.entry.id || ec.name)});
      }
      // Off-grid electrical objects.
      if (grid > 0) {
        const isOff = pt => Math.abs(pt[0] - Math.round(pt[0] / grid) * grid) > 1e-4 || Math.abs(pt[1] - Math.round(pt[1] / grid) * grid) > 1e-4;
        const gridLabel = Math.round(grid * 1e4) / 1e4 + " mm";
        for (const i of doc.items) {
          if (g.masked?.has(i.id)) continue;
          if (i.kind === "part") {
            if (quiet(i)) continue;
            const visiblePins = A.pins(i, defs.get(i.def), "schematic").filter(pin => !pin.hidden);
            if (visiblePins.length) {
              const bad = visiblePins.filter(pin => isOff(pin.at) && !g.suppresses(A.pointKey(pin.at), "offGrid"));
              if (bad.length) report("offGrid", doc, "Off-grid pin" + (bad.length > 1 ? "s" : "") + " on " + (i.ref || "part") + " (" + list(bad.map(p => p.number), 4) + "; grid " + gridLabel + ")", i, bad[0].at, {sig:"offGrid:" + i.id});
            } else if (Number.isFinite(i.x) && Number.isFinite(i.y) && isOff([i.x, i.y]) && !g.suppresses(A.pointKey([i.x, i.y]), "offGrid")) {
              report("offGrid", doc, "Off-grid component " + (i.ref || i.id) + " (grid " + gridLabel + ")", i, [i.x, i.y], {sig:"offGrid:" + i.id});
            }
          } else if ((i.kind === "wire" || i.kind === "bus") && Array.isArray(i.points)) {
            const badPt = i.points.find(pt => isOff(pt) && !g.suppresses(A.pointKey(pt), "offGrid"));
            if (badPt) report("offGrid", doc, "Off-grid " + i.kind + " vertex (grid " + gridLabel + ")", i, badPt, {sig:"offGrid:" + i.id});
          } else if (["junction", "netlabel", "power", "port", "offsheet", "busentry", "directive"].includes(i.kind) && Number.isFinite(i.x) && Number.isFinite(i.y)) {
            const pt = [i.x, i.y];
            if (isOff(pt) && !g.suppresses(A.pointKey(pt), "offGrid"))
              report("offGrid", doc, "Off-grid " + (i.text ? i.kind + " " + i.text : i.kind) + " (grid " + gridLabel + ")", i, pt, {sig:"offGrid:" + i.id});
          } else if (i.kind === "sheetsymbol" && S?.entryPoint) {
            for (const ent of i.entries || []) {
              const pt = S.entryPoint(i, ent);
              if (isOff(pt) && !g.suppresses(A.pointKey(pt), "offGrid"))
                report("offGrid", doc, "Off-grid sheet entry " + ent.name + " on " + (i.name || "sheet symbol") + " (grid " + gridLabel + ")", i, pt, {sig:"offGrid:" + i.id + ":" + (ent.id || ent.name)});
            }
          }
        }
      }
      // Sheet-local Connection Matrix for Ports and Sheet Entries (Pins ↔ Ports, Pins ↔ Sheet Entries, Ports ↔ Sheet Entries).
      if (g.portContacts.length || g.entryContacts.length) {
        const localNets = new Map();
        const pushLocal = (k, item) => { const r = g.rootOf(k); if (!localNets.has(r)) localNets.set(r, []); localNets.get(r).push(item); };
        for (const c of g.contacts) {
          if (quiet(c.i)) continue;
          const t = pinType(c.pin);
          if (t !== undefined) pushLocal(c.key, {...c, kind:"pin", matrixType:t, at:c.pin.at});
        }
        for (const pc of g.portContacts) pushLocal(pc.key, pc);
        for (const ec of g.entryContacts) pushLocal(ec.key, ec);
        const describeContact = c => c.kind === "port" ? MATRIX_TYPES[c.matrixType] + " " + (c.name || "(unnamed)")
          : c.kind === "entry" ? MATRIX_TYPES[c.matrixType] + " " + (c.name || "(unnamed)") + " on " + (c.i.name || "sheet symbol")
          : PIN_TYPES[c.matrixType] + " pin " + pinText(c);
        const idOfContact = c => c.kind === "entry" ? c.i.id + "/" + (c.entry.id || c.name) : c.kind === "port" ? c.i.id : c.i.id + "/" + c.pin.number;
        for (const [r, items] of localNets) {
          if (!items.some(c => c.kind === "port" || c.kind === "entry")) continue;
          const typed = new Map();
          for (const c of items) {
            if (!typed.has(c.matrixType)) typed.set(c.matrixType, []);
            typed.get(c.matrixType).push(c);
          }
          const types = [...typed.keys()].sort((a, b) => a - b);
          const netName = g.groups.get(r)?.name || items.find(c => c.name)?.name || "(unnamed)";
          for (let x = 0; x < types.length; x++) for (let y = x; y < types.length; y++) {
            const a = types[x], b = types[y];
            if (b < ENTRY_IN) continue; // pin-to-pin is checked on project nets
            const key = pairKey(a, b);
            const listA = typed.get(a).filter(c => !g.suppresses(c.key, "matrix", key));
            const listB = a === b ? listA : typed.get(b).filter(c => !g.suppresses(c.key, "matrix", key));
            if (a === b ? listA.length < 2 : (!listA.length || !listB.length)) continue;
            const involved = a === b ? listA : [...listA, ...listB];
            const first = involved[0];
            const subject = (scoped || options.onCheck) ? ruleSubject(doc, first.i, netName, first.i.ref, undefined, first.at) : null;
            const mr = scoped?.rule("pinMatrix", doc, subject);
            const selected = mr?.matrix?.[key], mode = selected ?? cfg.matrix[key];
            const fallback = fallbacks?.get("ercPinMatrix");
            const rule = selected !== undefined ? mr : Object.hasOwn(fallback?.matrix || {}, key) ? fallback : null;
            if (!CLASS[mode]) { options.onCheck?.("pinMatrix", doc, subject, rule, null); continue; }
            const text = "Net " + netName + " on " + doc.name + " contains " + (a === b ? "multiple " + MATRIX_TYPES[a] + "s" : MATRIX_TYPES[a] + " and " + MATRIX_TYPES[b]) +
              " (" + list(involved.map(describeContact)) + ")";
            const finding = {class:CLASS[mode], source:"Compiler", check:"matrix", text, document:doc.name, documentId:doc.id,
              sig:"local:" + a + "," + b + ":" + involved.map(idOfContact).sort().join(","), net:netName,
              objectId:first.i.id, point:first.at, time:now};
            messages.push(finding);
            options.onCheck?.("pinMatrix", doc, subject, rule, finding);
          }
        }
      }
      if (e) options.entries.set(doc, {...e, phys:messages.slice(start), physSig});
      }
      // With the project compiler the project nets come from it (below); without it, from the sheets.
      if (!hier || localNames) for (const net of g.nets) {
        if (!hier) {
          const key = net.names.size ? "name:" + net.name : "sheet:" + doc.id + ":" + net.name;
          if (!projectNets.has(key)) projectNets.set(key, {name:net.name, pins:[], connectors:[], ports:[], global:false});
          const pn = projectNets.get(key);
          for (const c of net.pins) pn.pins.push({...c, doc, suppress:g.noErcRules.get(c.key) || null});
          if (g.directions.size) for (const {item} of net.sources) addDirection(pn, g, item, doc.id);
          if (effective === "flat" || effective === "global") for (const {item} of net.sources) addFlatPort(pn, g, item, doc.id);
          if (net.sources.some(s => labelType(s.item) !== "label") || net.pins.some(c => g.entryGroups.has(g.physicalOf(c.key)))) pn.global = true;
        }
        if (localNames && net.names.size) {
          if (!namedOn.has(net.name)) namedOn.set(net.name, []);
          namedOn.get(net.name).push({doc, net, global:net.sources.some(s => s.name === net.name && labelType(s.item) !== "label")});
        }
      }
      yield "sheet";
    }
    // With the project compiler, project nets come from it: every sheet instance (each
    // channel of a repeated sheet) contributes its pins under the hierarchy's net names.
    function addDirection(net, graph, item, instance) {
      const c = graph.directions.get(item.id);
      if (c) net.connectors.push({...c, instance, suppress:graph.noErcRules.get(c.key) || null});
    }
    function addFlatPort(net, graph, item, instance) {
      if (!isPortItem(item)) return;
      const pc = graph.portContacts.find(p => p.i === item);
      if (pc) net.ports.push({...pc, instance, suppress:graph.noErcRules.get(pc.key) || null});
    }
    if (hier) {
      // Each sheet's pins by part and pin number (kept with its graph).
      const contactsOf = new Map(), directedSheets = new Map(), portSheets = new Map();
      for (const g of graphs) {
        if (g.directions.size) directedSheets.set(g.doc.id, g);
        if ((effective === "flat" || effective === "global") && g.portContacts.length) portSheets.set(g.doc.id, g);
        if (!g.contactOf) {g.contactOf = new Map(); for (const c of g.contacts) g.contactOf.set(c.i.id + "/" + c.pin.number, {c, suppress:g.noErcRules.get(c.key) || null});}
        contactsOf.set(g.doc.id, g.contactOf);
      }
      let batch = 0;
      for (const n of hier.nets) {
        if (++batch === 256) {batch = 0; yield "project nets";}
        const pins = [];
        for (const x of n.pins) {
          const found = contactsOf.get(x.doc.id)?.get(x.part.id + "/" + x.pin.number);
          if (found) pins.push({...found.c, i:x.ref === found.c.i.ref ? found.c.i : {...found.c.i, ref:x.ref}, doc:x.doc, suppress:found.suppress});
        }
        const net = {name:n.name, pins, connectors:[], ports:[], global:n.global, hier:n};
        if (directedSheets.size || portSheets.size) for (const {inst, net:local} of n.local) {
          const g = directedSheets.get(inst.doc.id);
          if (g) for (const {item} of local.sources) addDirection(net, g, item, inst.id);
          const pg = portSheets.get(inst.doc.id);
          if (pg) for (const {item} of local.sources) addFlatPort(net, pg, item, inst.id);
        }
        projectNets.set(n.key, net);
      }
      if (directedSheets.size) for (const link of hier.busLinks || []) {
        const g = directedSheets.get(link.inst.doc.id);
        if (!g?.directions.has(link.item.id)) continue;
        const members = SO().busMembers(link.item.text);
        for (const [i, key] of link.keys.entries()) {
          if (!projectNets.has(key)) projectNets.set(key, {name:members[i] || link.item.text, pins:[], connectors:[], ports:[], global:true});
          addDirection(projectNets.get(key), g, link.item, link.inst.id);
        }
      }
    }
    for (const [name, entries] of namedOn) {
      const docs = new Set(entries.map(e => e.doc));
      if (docs.size < 2) continue;
      for (const e of entries) {
        if (e.global) continue;
        const others = [...docs].filter(d => d !== e.doc).map(d => d.name);
        const label = e.net.sources.find(s => s.name === name)?.item;
        report("duplicateNets", e.doc, "Duplicate net " + name + ": also on " + list(others) + ". With " + effective + " net scope, net labels are local to a sheet; use a port or power port to connect sheets", label, undefined, {sig:"net:" + name, net:name});
      }
    }
    // Live checking keeps each project net's findings while its pins, name and the settings are unchanged.
    const netCache = reusableScopes && options.cache ? (options.cache.get(project) || {}) : null, nextNets = netCache ? new Map() : null, byHier = netCache ? new Map() : null;
    const netStamp = netCache ? cfgSig + "|" + (options.stamp ?? "") : "";
    const sameStamp = !!netCache && netCache.stamp === netStamp;
    let batch = 0;
    for (const net of projectNets.values()) {
      if (++batch === 256) {batch = 0; yield "net findings";}
      let sig = null;
      const changed = c => rebuilt.has(c.doc.id);
      const changedSheet = netCache && (net.pins.some(changed) || net.connectors.some(changed) || (net.ports || []).some(changed));
      // A net of a kept compile whose pins are all on sheets unchanged since the last run: its findings stand.
      if (sameStamp && net.hier && netCache.byHier?.has(net.hier) && !changedSheet) {
        const kept = netCache.byHier.get(net.hier);
        reuse(kept.msgs);
        byHier.set(net.hier, kept); nextNets.set(kept.sig, kept.msgs);
        continue;
      }
      if (netCache) {
        // A kept project compile keeps its nets: their pin list is signed once (No ERC markers apart).
        let base = net.hier ? netSigs.get(net.hier) : null;
        if (base == null) { base = net.name + "|" + (net.global ? 1 : 0) + "|" + net.pins.map(c => c.doc.id + ":" + c.i.id + ":" + c.i.ref + ":" + c.pin.number).join(","); if (net.hier) netSigs.set(net.hier, base); }
        // No ERC markers and the pins' places (a finding is reported at its pin) change without a new compile.
        let flags = ""; for (const c of net.pins) flags += suppressSig(c.suppress) + ":" + c.pin.at[0] + "," + c.pin.at[1] + ";";
        for (const c of net.connectors) flags += JSON.stringify([c.instance, c.i.id, c.i.text, c.pin.electrical, c.pin.at, suppressSig(c.suppress)]);
        for (const c of net.ports || []) flags += JSON.stringify([c.instance, c.i.id, c.name, c.matrixType, c.at, suppressSig(c.suppress)]);
        sig = base + "|" + flags;
        const hit = sameStamp && !changedSheet ? netCache.nets?.get(sig) : null;
        if (hit) { reuse(hit); nextNets.set(sig, hit); if (net.hier) byHier.set(net.hier, {sig, msgs:hit}); continue; }
      }
      const start = messages.length;
      checkNet(net);
      if (nextNets) { const msgs = messages.slice(start); nextNets.set(sig, msgs); if (net.hier) byHier.set(net.hier, {sig, msgs}); }
    }
    function checkNet(net) {
      const activePins = net.pins.filter(c => !quiet(c.i));
      const unSuppressedSingle = activePins.filter(c => !suppressedBy(c.suppress, "singlePinNets"));
      if (activePins.length === 1 && unSuppressedSingle.length === 1) {
        const c = unSuppressedSingle[0];
        report("singlePinNets", c.doc, "Net " + net.name + " contains only one pin " + pinText(c), c.i, c.pin.at, {sig:"pin:" + c.pin.number, net:net.name});
      }
      // The matrix checks typed interfaces as well as physical pins. A connector
      // remains a net identifier for pin-count, floating-pin and driver checks.
      const typed = new Map();
      const contacts = net.connectors.length ? activePins.concat(net.connectors) : activePins;
      for (const c of contacts) {const t = pinType(c.pin); if (t === undefined) continue; if (!typed.has(t)) typed.set(t, []); typed.get(t).push(c);}
      const types = [...typed.keys()].sort((a, b) => a - b);
      for (let x = 0; x < types.length; x++) for (let y = x; y < types.length; y++) {
        const a = types[x], b = types[y], key = pairKey(a, b);
        const listA = typed.get(a).filter(c => !suppressedBy(c.suppress, "matrix", key));
        const listB = a === b ? listA : typed.get(b).filter(c => !suppressedBy(c.suppress, "matrix", key));
        if (a === b ? listA.length < 2 : (!listA.length || !listB.length)) continue;
        const involved = a === b ? listA : [...listA, ...listB];
        const first = involved[0];
        const subject = (scoped || options.onCheck) ? ruleSubject(first.doc,first.i,net.name,first.i.ref,first.instance,first.pin?.at) : null;
        const mr = scoped?.rule("pinMatrix",first.doc,subject);
        const selected = mr?.matrix?.[key], mode = selected ?? cfg.matrix[key];
        const fallback = fallbacks?.get("ercPinMatrix");
        const rule = selected !== undefined ? mr : Object.hasOwn(fallback?.matrix || {},key) ? fallback : null;
        if (!CLASS[mode]) {options.onCheck?.("pinMatrix",first.doc,subject,rule,null); continue;}
        const what = involved.some(c => c.connector) ? " connections" : " pins";
        const text = "Net " + net.name + " contains " + (a === b ? "multiple " + PIN_TYPES[a] : PIN_TYPES[a] + " and " + PIN_TYPES[b]) + what +
          " (" + list(involved.map(c => PIN_TYPES[pinType(c.pin)] + (c.connector ? " off-sheet connector " + c.i.text + " on " + c.doc.name : " pin " + pinText(c)))) + ")";
        const finding = {class:CLASS[mode], source:"Compiler", check:"matrix", text, document:involved[0].doc.name, documentId:involved[0].doc.id,
          sig:"pins:" + a + "," + b + ":" + involved.map(c => c.connector ? c.instance + "/" + c.i.id : c.i.id + "/" + c.pin.number).sort().join(","), net:net.name,
          objectId:involved[0].i.id, point:involved[0].pin.at, time:now};
        messages.push(finding);
        options.onCheck?.("pinMatrix",first.doc,subject,rule,finding);
      }
      // Flat/global scope cross-sheet Port ↔ Port matrix check (same-sheet pairs are checked in e.phys).
      if ((effective === "flat" || effective === "global") && net.ports?.length >= 2) {
        const byType = new Map();
        for (const p of net.ports) { if (!byType.has(p.matrixType)) byType.set(p.matrixType, []); byType.get(p.matrixType).push(p); }
        const pTypes = [...byType.keys()].sort((a, b) => a - b);
        for (let x = 0; x < pTypes.length; x++) for (let y = x; y < pTypes.length; y++) {
          const a = pTypes[x], b = pTypes[y], key = pairKey(a, b);
          const listA = byType.get(a).filter(p => !suppressedBy(p.suppress, "matrix", key));
          const listB = a === b ? listA : byType.get(b).filter(p => !suppressedBy(p.suppress, "matrix", key));
          if (a === b ? listA.length < 2 : (!listA.length || !listB.length)) continue;
          const involved = a === b ? listA : [...listA, ...listB];
          // Only report if ports span at least two distinct sheets (same-sheet already reported in local matrix).
          if (new Set(involved.map(p => p.doc.id)).size < 2) continue;
          const first = involved[0];
          const subject = (scoped || options.onCheck) ? ruleSubject(first.doc, first.i, net.name, undefined, first.instance, first.at) : null;
          const mr = scoped?.rule("pinMatrix", first.doc, subject);
          const selected = mr?.matrix?.[key], mode = selected ?? cfg.matrix[key];
          const fallback = fallbacks?.get("ercPinMatrix");
          const rule = selected !== undefined ? mr : Object.hasOwn(fallback?.matrix || {}, key) ? fallback : null;
          if (!CLASS[mode]) { options.onCheck?.("pinMatrix", first.doc, subject, rule, null); continue; }
          const text = "Net " + net.name + " contains " + (a === b ? "multiple " + MATRIX_TYPES[a] + "s" : MATRIX_TYPES[a] + " and " + MATRIX_TYPES[b]) +
            " across sheets (" + list(involved.map(p => MATRIX_TYPES[p.matrixType] + " " + p.name + " on " + p.doc.name)) + ")";
          const finding = {class:CLASS[mode], source:"Compiler", check:"matrix", text, document:first.doc.name, documentId:first.doc.id,
            sig:"ports:" + a + "," + b + ":" + involved.map(p => p.instance + "/" + p.i.id).sort().join(","), net:net.name,
            objectId:first.i.id, point:first.at, time:now};
          messages.push(finding);
          options.onCheck?.("pinMatrix", first.doc, subject, rule, finding);
        }
      }
      if (typed.has(IN) && !net.global) {
        const inputs = typed.get(IN).filter(c => !suppressedBy(c.suppress, "noDriver"));
        const drives = activePins.some(c => {const t = pinType(c.pin); return t === undefined || [IO, OUT, OC, HIZ, OE, PWR].includes(t);});
        if (inputs.length && !drives) {const c = inputs[0]; report("noDriver", c.doc, "Net " + net.name + " has no driving source (" + list(inputs.map(c => "Input pin " + pinText(c))) + ")", c.i, c.pin.at, {sig:"pins:" + inputs.map(x => x.i.id + "/" + x.pin.number).sort().join(","), net:net.name});}
      }
    }
    yield "nets";
    globalThis.WaffleNetTies?.erc({project, defs, graphs, report});
    const reportedCalculationScopes = new Set();
    if (options.calculationSnapshot) {
      const findings = globalThis.WaffleCalculationChecks?.findings(project, options.calculationSnapshot, now) || [];
      for (const finding of findings) if (finding.detail.scopeDiagnostic) reportedCalculationScopes.add(finding.ruleId);
      reuse(findings);
      yield "calculations";
    }
    // Say when imported sheets lack objects that ERC relies on.
    const omitted = /(\d+) × (No ERC markers|bus connectivity|bus entries|buses|harness [a-z]+|signal harnesses|sheet entries|hierarchical sheet symbols)/g;
    for (const sheet of sheets) {
      const found = [...(sheet.notes || []).join(" ").matchAll(omitted)].map(m => m[1] + " " + m[2]);
      if (found.length) messages.push({class:"Info", source:"Compiler", check:"importNotice", document:sheet.name, documentId:sheet.id, time:now,
        text:"Imported without " + list(found, 6) + ". Related pins and nets may be reported."});
    }
    for (const issue of scoped?.diagnostics || []) if (!reportedCalculationScopes.has(issue.ruleId))
      messages.push({class:"Error",source:"Compiler",check:"ruleScope",ruleId:issue.ruleId,
        ruleName:issue.ruleName,text:issue.message,documentId:issue.documentId,objectId:issue.objectId,detail:issue,time:now});
    const order = new Map(sheets.map((s, n) => [s.id, n]));
    const rank = {Fatal:0, Error:1, Warning:2, Info:3};
    messages.sort((a, b) => (order.get(a.documentId) ?? 1e9) - (order.get(b.documentId) ?? 1e9) || rank[a.class] - rank[b.class] || natural.compare(a.text, b.text));
    const counts = {Fatal:0, Error:0, Warning:0, Info:0};
    for (const m of messages) counts[m.class]++;
    const problems = counts.Fatal + counts.Error + counts.Warning;
    const summary = sheets.length ? "Compiled " + sheets.length + " schematic sheet" + (sheets.length === 1 ? "" : "s") + ": " +
      (problems ? [[counts.Fatal, "fatal error"], [counts.Error, "error"], [counts.Warning, "warning"]].filter(([n]) => n).map(([n, w]) => n + " " + w + (n === 1 ? "" : "s")).join(", ") : "no errors found (0 errors, 0 warnings)") :
      "The project has no schematic sheets to compile";
    messages.push({class:"Info", source:"Compiler", check:"summary", text:summary, document:project.name || "", time:now});
    counts.Info++;
    // Publish one completed generation. A live pass can be stopped at any preceding yield.
    if (netCache && options.entries.size === sheets.length) {
      for (const [doc, entry] of options.entries) options.cache.set(doc, entry);
      options.cache.set(project, {stamp:netStamp, nets:nextNets, byHier});
    }
    return {messages, counts, summary, complete:!scoped?.diagnostics?.length, diagnostics:scoped?.diagnostics || [], scope, effectiveScope:effective, hierarchy:hier, sheets:sheets.length, graphs, settings:cfg, passed:!counts.Fatal && !counts.Error};
  }

  // ---- UI -------------------------------------------------------------------
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function button(text, fn, cls) {const b = el("button", text, cls); b.type = "button"; b.onclick = fn; return b;}
  // Compile the project and show the result in the Messages panel.
  function compile(ctx, calculationSnapshot) {
    const project = ctx.currentProject?.() || ctx.project;
    // The settings live in the rule book (project-rules.js, with the rules engine): load it first.
    const L = globalThis.WaffleLazy;
    if (!globalThis.WaffleProjectRules && L?.modules?.().includes("WaffleRules")) return L.need("WaffleRules").then(() => compile(ctx,calculationSnapshot), e => ctx.info?.(e.message));
    if (!globalThis.WaffleDesignQuery && L?.needsRuleQuery?.(project.rules,"schematic"))
      return L.need("WaffleDesignQuery").then(()=>compile(ctx,calculationSnapshot),e=>ctx.info?.(e.message));
    if (calculationSnapshot === undefined && hasCalculations(project)) {
      const host = globalThis.WaffleNavHost, live = host?.project?.() === project ? host : null;
      const revision = live?.revision?.();
      return prepareCalculations(project, {host:live, revision}).then(snapshot => {
        if (!snapshot) throw Error("The calculation engine is unavailable.");
        if ((ctx.currentProject?.() || ctx.project) !== project || live && live.revision() !== revision) return null;
        return compile(ctx, snapshot);
      }).catch(e => { if (e.name !== "AbortError") ctx.info?.(e.message); });
    }
    let result;
    try {result = run(project, {cache:new WeakMap(), calculationSnapshot});}
    catch (error) {ctx.info?.("Compile failed: " + error.message); throw error;}
    ctx.info?.(result.summary);
    // Live checking (checks.js): what Compile reports keeps its configured severity in Problems.
    globalThis.WaffleChecks?.compiled?.(project, result);
    // A clean compile is confirmed with a toast, not only the status bar (PARITY §3.2 #17).
    const bad = result.counts.Fatal + result.counts.Error, warn = result.counts.Warning;
    globalThis.WaffleToast?.show(bad ? "Compile: " + bad + " error" + (bad === 1 ? "" : "s") + ", " + warn + " warning" + (warn === 1 ? "" : "s") : "Compile succeeded · 0 errors, " + warn + " warning" + (warn === 1 ? "" : "s"), {kind:bad ? "warn" : warn ? "info" : "ok"});
    if (globalThis.WaffleMessages) WaffleMessages.show(ctx, {title:"Compile " + (project.name || "project"), group:"Compiler", messages:result.messages,
      rerun:() => compile(ctx), options:() => options(ctx)});
    return result;
  }
  const levelTone = v => v === "No Report" ? "none" : v.toLowerCase();
  const SEVERITY_SEGMENTS = [
    ["No Report", "Off", "off", false],
    ["Warning", "Warn", "warning", false],
    ["Error", "Error", "danger", false],
    ["Fatal", "Fatal", "danger", true]
  ];
  function severitySegmented(value, label, onchange) {
    const group = el("div", null, "ui-segmented");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", label);
    const buttons = SEVERITY_SEGMENTS.map(([levelVal, text, toneName, strong]) => {
      const b = el("button", text, "ui-segment");
      b.type = "button";
      b.value = levelVal;
      b.dataset.size = "sm";
      b.dataset.tone = toneName;
      if (strong) b.dataset.strong = "";
      b.setAttribute("aria-pressed", String(levelVal === value));
      b.title = levelVal;
      b.addEventListener("click", () => {
        if (b.getAttribute("aria-pressed") === "true") return;
        for (const other of buttons) other.setAttribute("aria-pressed", String(other === b));
        onchange(levelVal);
      });
      return b;
    });
    group.append(...buttons);
    group._setValue = next => {
      for (const b of buttons) b.setAttribute("aria-pressed", String(b.value === next));
    };
    return group;
  }
  /** @param {string} text @param {(ev?: Event) => void} fn @param {string} [cls]
   *  @param {{variant?: string, size?: string, title?: string, ariaLabel?: string, disabled?: boolean}} [options] */
  function uiButton(text, fn, cls, {variant, size, title, ariaLabel, disabled} = {}) {
    if (globalThis.WaffleUI?.nativeButton)
      return WaffleUI.nativeButton(text, fn, cls, title, {variant, size, ariaLabel, disabled});
    const b = button(text, fn, ("ui-button " + (cls || "")).trim());
    if (variant) b.dataset.variant = variant;
    if (size) b.dataset.size = size;
    if (title) b.title = title;
    if (ariaLabel) b.setAttribute("aria-label", ariaLabel);
    if (disabled) b.disabled = true;
    return b;
  }
  const navIcon = name => globalThis.WaffleNavCommon?.icon ? WaffleNavCommon.icon(name) : el("span");
  // Project Options → Error Reporting, Connection Matrix, Net Scope Options and Calculations.
  function options(ctx) {
    const project = ctx.currentProject?.() || ctx.project, L = globalThis.WaffleLazy;
    if (!globalThis.WaffleProjectRules && L?.modules?.().includes("WaffleRules")) return L.need("WaffleRules").then(() => options(ctx), e => ctx.info?.(e.message));
    const base = defaults(), work = settings(project), P = globalThis.WaffleProjectRules;
    const authored = project.rules?.list?.filter(r => r.type === P?.CALCULATION) || [];
    const calcRules = A.clone(authored), baseDefaults = {...project.rules?.calculationTolerances}, calcDefaults = {...baseDefaults};
    const d = el("dialog", null, "work-dialog ui-dialog erc-options"); d.setAttribute("aria-label", "Project options");
    d.onclose = () => d.remove(); document.body.append(d);

    const NAV_GROUPS = [
      {label: "Electrical checks", items: [
        {id: "Error Reporting", title: "Error Reporting", icon: "schematic"},
        {id: "Connection Matrix", title: "Connection Matrix", icon: "grid"}
      ]},
      {label: "Project", items: [
        {id: "Options", title: "Options", icon: "branch"},
        {id: "Calculations", title: "Calculations", icon: "measure"}
      ]}
    ];
    const ALL_PAGES = NAV_GROUPS.flatMap(g => g.items);
    const SCOPE_LABELS = {global: "Global", automatic: "Automatic", flat: "Flat", hierarchical: "Hierarchical", "strict-hierarchical": "Strict Hierarchical"};
    const SCOPE_NOTES = [
      ["Global", "Net labels, ports and power ports connect across all schematic sheets."],
      ["Automatic", "Uses hierarchical scope when sheet symbols have entries, flat scope when the project has ports, and global scope otherwise."],
      ["Flat", "Net labels stay local to their sheet; ports, off-sheet connectors and power ports connect across sheets. Duplicate nets are reported."],
      ["Hierarchical", "Ports connect to the matching sheet entries on their parent sheet symbol; power ports connect globally. Duplicate nets are reported."],
      ["Strict Hierarchical", "Ports connect only to their parent sheet entries, and power ports stay local to their sheet unless passed through ports and sheet entries."]
    ];

    const bodyWrap = el("div", null, "erc-body");
    const sidebar = el("aside", null, "erc-nav");
    const head = el("div", null, "erc-window-head");
    const titleEl = el("h2", "Project options", "erc-title");
    const projName = el("span", project.name || "Project", "erc-project-name");
    projName.title = project.name || "Project";
    head.append(titleEl, projName);

    const searchInput = el("input", null, "ui-field");
    searchInput.type = "search";
    searchInput.placeholder = "Search project options";
    searchInput.setAttribute("aria-label", "Search project options");
    const searchBox = globalThis.WaffleUI?.searchField
      ? WaffleUI.searchField(searchInput, {cls: "erc-search-box"})
      : (() => { const w = el("div", null, "ui-search erc-search-box"); w.append(navIcon("search"), searchInput); return w; })();
    let searchCount = searchBox.querySelector(".ui-search-count");
    if (!searchCount) { searchCount = el("span", null, "ui-search-count"); searchBox.append(searchCount); }
    const setSearchCount = text => {
      if (searchBox.setCount) { searchBox.setCount(text); return; }
      searchCount.textContent = text == null ? "" : String(text);
      searchBox.style.setProperty("--ui-search-count-w", searchCount.textContent.length + "ch");
    };
    L?.need?.("WaffleUIKit")?.then(K => {
      if (!d.isConnected || !K?.adoptSearch) return;
      K.adoptSearch(searchInput, {label: "Search project options"});
      if (query) setSearchCount(lastMatchCount);
    })?.catch(() => {});

    const pickerWrap = el("div", null, "erc-page-picker");
    const picker = el("select", null, "ui-field erc-page-select");
    picker.setAttribute("aria-label", "Project options section");
    for (const item of ALL_PAGES) picker.add(new Option(item.title, item.id));
    picker.onchange = () => show(picker.value);
    pickerWrap.append(picker);

    const navScroll = el("div", null, "erc-page-groups");
    navScroll.setAttribute("role", "tablist");
    navScroll.setAttribute("aria-orientation", "vertical");
    navScroll.setAttribute("aria-label", "Project options sections");
    const navButtons = new Map();
    const tabIds = new Map();
    let tabIndex = 0;
    for (const grp of NAV_GROUPS) {
      const grpLabel = el("div", grp.label, "erc-nav-label");
      grpLabel.setAttribute("role", "presentation");
      navScroll.append(grpLabel);
      const ul = el("ul");
      ul.setAttribute("role", "presentation");
      for (const item of grp.items) {
        const li = el("li");
        li.setAttribute("role", "presentation");
        const tabId = "erc-tab-" + ++tabIndex;
        tabIds.set(item.id, tabId);
        const btn = uiButton("", () => show(item.id), "erc-nav-item", {variant: "quiet", title: item.title});
        btn.id = tabId;
        btn.setAttribute("role", "tab");
        btn.setAttribute("aria-controls", "erc-panel");
        btn.append(navIcon(item.icon), el("span", item.title));
        li.append(btn);
        ul.append(li);
        navButtons.set(item.id, btn);
      }
      navScroll.append(ul);
    }
    navScroll.addEventListener("keydown", event => {
      const ids = ALL_PAGES.map(p => p.id), cur = ids.indexOf(page);
      if (cur < 0) return;
      let next = cur;
      if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (cur + 1) % ids.length;
      else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (cur - 1 + ids.length) % ids.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = ids.length - 1;
      else return;
      event.preventDefault();
      show(ids[next]);
      navButtons.get(ids[next])?.focus();
    });
    sidebar.append(head, searchBox, pickerWrap, navScroll);

    const pane = el("div", null, "erc-page");
    pane.id = "erc-panel";
    pane.setAttribute("role", "tabpanel");
    const pageBody = el("div", null, "erc-page-body");
    pane.append(pageBody);
    bodyWrap.append(sidebar, pane);

    const foot = el("div", null, "work-actions erc-footer");
    d.append(bodyWrap, foot);

    const countCheckOverrides = () => CHECKS.filter(c => !c.authored && work.checks[c.id] !== base.checks[c.id]).length;
    const countMatrixOverrides = () => {
      let n = 0;
      for (let a = 0; a < MATRIX_COUNT; a++) for (let b = a; b < MATRIX_COUNT; b++) {
        const k = pairKey(a, b);
        if ((work.matrix[k] || "No Report") !== (base.matrix[k] || "No Report")) n++;
      }
      return n;
    };
    const countTotalOverrides = () => countCheckOverrides() + countMatrixOverrides() + (work.scope !== base.scope ? 1 : 0);

    let page = "Error Reporting", query = "", lastMatchCount = null, resetChecksBtn = null;
    const resetBtn = uiButton("Set to defaults", () => {
      Object.assign(work, defaults());
      render();
    }, "erc-reset", {variant: "quiet"});

    function updateSummary() {
      resetBtn.disabled = countTotalOverrides() === 0;
      if (resetChecksBtn) resetChecksBtn.hidden = countCheckOverrides() === 0;
    }

    /** @param {{id?: string, label: string, help?: string, control: Node, modified?: boolean, onReset?: () => void}} row */
    function settingRow({id, label, help, control, modified, onReset}) {
      const row = el("div", null, "ui-settings-row");
      if (modified) row.dataset.modified = "";
      const caption = el(id ? "label" : "span", label, "ui-settings-label");
      if (id) caption.setAttribute("for", id);
      row.append(caption);
      if (help) row.append(el("span", help, "ui-settings-help"));
      const slot = el("div", null, "ui-settings-control");
      slot.append(control);
      row.append(slot);
      if (onReset) {
        const rst = uiButton("Reset", onReset, "ui-settings-reset", {variant: "quiet", size: "sm", ariaLabel: "Reset " + label});
        if (!modified) rst.hidden = true;
        row.append(rst);
        row._setModified = isMod => {
          if (isMod) row.dataset.modified = ""; else delete row.dataset.modified;
          rst.hidden = !isMod;
        };
      }
      return row;
    }

    function pageHead(title, action) {
      const h = el("div", null, "erc-content-head");
      h.append(el("h3", title, "erc-page-title"));
      if (action) h.append(action);
      return h;
    }

    function buildCheckGroups(filterText) {
      const q = (filterText || "").trim().toLowerCase();
      const grouped = new Map();
      let matched = 0;
      for (const c of CHECKS.filter(item => !item.authored)) {
        if (q) {
          const hay = (c.name + " " + c.help + " " + c.group + " " + work.checks[c.id]).toLowerCase();
          if (!hay.includes(q)) continue;
        }
        matched++;
        if (!grouped.has(c.group)) grouped.set(c.group, []);
        grouped.get(c.group).push(c);
      }
      const nodes = [];
      for (const [groupName, checks] of grouped) {
        const sec = el("section", null, "ui-settings-group");
        sec.append(el("h4", groupName, "ui-settings-group-title"));
        for (const c of checks) {
          let row;
          const control = severitySegmented(work.checks[c.id], c.name, v => {
            work.checks[c.id] = v;
            row._setModified(v !== base.checks[c.id]);
            updateSummary();
          });
          row = settingRow({
            label: c.name, help: c.help, control,
            modified: work.checks[c.id] !== base.checks[c.id],
            onReset: () => {
              work.checks[c.id] = base.checks[c.id];
              control._setValue(base.checks[c.id]);
              row._setModified(false);
              updateSummary();
            }
          });
          sec.append(row);
        }
        nodes.push(sec);
      }
      return {nodes, matched};
    }

    function reporting() {
      resetChecksBtn = uiButton("Reset checks", () => {
        Object.assign(work.checks, defaults().checks);
        render();
      }, "erc-page-reset", {variant: "quiet", size: "sm"});
      resetChecksBtn.hidden = countCheckOverrides() === 0;
      pageBody.append(pageHead("Error Reporting", resetChecksBtn));
      pageBody.append(...buildCheckGroups("").nodes);
    }

    function matrix() {
      const resetMatrix = uiButton("Reset matrix", () => {
        work.matrix = {...MATRIX};
        render();
      }, "erc-page-reset", {variant: "quiet", size: "sm"});
      const syncResetMatrix = () => { resetMatrix.hidden = countMatrixOverrides() === 0; };
      syncResetMatrix();
      pageBody.append(pageHead("Connection Matrix", resetMatrix));
      const sec = el("section", null, "ui-settings-group");
      sec.append(el("p", "Select a cell to cycle the report mode when pins, sheet entries or ports of these electrical types share a net. Pins without an electrical type are not checked.", "ui-settings-note"));
      const wrap = el("div", null, "erc-matrix-wrap");
      const grid = el("table", null, "erc-matrix"), trHead = el("tr");
      trHead.append(el("th"));
      MATRIX_TYPES.forEach((t, idx) => {
        const th = el("th"); th.append(el("span", t)); th.scope = "col";
        if (idx === ENTRY_IN || idx === PORT_IN) th.dataset.groupStart = "";
        trHead.append(th);
      });
      grid.append(el("thead")); grid.tHead.append(trHead);
      const tbody = el("tbody"); grid.append(tbody);
      for (let a = 0; a < MATRIX_COUNT; a++) {
        const r = el("tr"), th = el("th", MATRIX_TYPES[a]); th.scope = "row"; r.append(th);
        if (a === ENTRY_IN || a === PORT_IN) r.dataset.groupStart = "";
        for (let b = 0; b < MATRIX_COUNT; b++) {
          const td = el("td");
          if (b === ENTRY_IN || b === PORT_IN) td.dataset.groupStart = "";
          if (b > a) { td.className = "erc-cell-mirror"; r.append(td); continue; }
          const k = pairKey(a, b), value = () => work.matrix[k] || "No Report";
          const cell = button("", () => {
            work.matrix[k] = LEVELS[(LEVELS.indexOf(value()) + 1) % LEVELS.length];
            paint();
            syncResetMatrix();
            updateSummary();
          }, "ui-severity-cell");
          function paint() {
            const lvl = value(); cell.dataset.severity = levelTone(lvl); cell.textContent = lvl === "No Report" ? "" : lvl[0];
            cell.title = MATRIX_TYPES[a] + " / " + MATRIX_TYPES[b] + ": " + lvl;
            cell.setAttribute("aria-label", cell.title);
          }
          paint(); td.append(cell); r.append(td);
        }
        tbody.append(r);
      }
      wrap.append(grid);
      const legend = el("div", null, "erc-legend");
      for (const v of LEVELS) { const s = el("span", v), swatch = el("i", null, "ui-severity-swatch"); swatch.dataset.severity = levelTone(v); s.prepend(swatch); legend.append(s); }
      sec.append(wrap, legend);
      pageBody.append(sec);
    }

    function scopeRow() {
      let row;
      const select = el("select", null, "ui-field");
      select.id = "erc-net-scope";
      select.setAttribute("aria-label", "Net identifier scope");
      for (const [v, text] of Object.entries(SCOPES)) select.add(new Option(SCOPE_LABELS[v] || text, v));
      select.value = work.scope;
      select.onchange = () => {
        work.scope = select.value;
        row._setModified(work.scope !== base.scope);
        updateSummary();
      };
      row = settingRow({
        id: "erc-net-scope",
        label: "Net identifier scope",
        help: "Controls how net labels, ports and sheet entries connect across schematic sheets.",
        control: select,
        modified: work.scope !== base.scope,
        onReset: () => {
          work.scope = base.scope;
          select.value = base.scope;
          row._setModified(false);
          updateSummary();
        }
      });
      return row;
    }

    function general() {
      pageBody.append(pageHead("Options"));
      const conn = el("section", null, "ui-settings-group");
      conn.append(el("h4", "Schematic connectivity", "ui-settings-group-title"), scopeRow());
      const guide = el("section", null, "ui-settings-group");
      guide.append(el("h4", "Scope reference", "ui-settings-group-title"));
      for (const [name, desc] of SCOPE_NOTES) {
        const r = el("div", null, "ui-settings-row");
        r.dataset.note = "";
        r.append(el("span", name, "ui-settings-label"), el("span", desc, "ui-settings-help"));
        guide.append(r);
      }
      pageBody.append(conn, guide);
    }

    function calculations() {
      pageBody.append(pageHead("Calculations"));
      const wrap = el("div", null, "erc-calc-host");
      pageBody.append(wrap);
      const module = globalThis.WaffleCalculationChecks || L?.need("WaffleCalculationChecks");
      Promise.resolve(module).then(C => {
        if (!C || !d.isConnected || page !== "Calculations" || query) return;
        wrap.replaceChildren();
        C.render(wrap, {project, rules: calcRules, defaults: calcDefaults, layout: "settings",
          onChange: updateSummary,
          onEdit: target => C.focus(globalThis.WaffleNavHost, target).catch(e => ctx.info?.(e.message))});
      }).catch(e => ctx.info?.(e.message));
    }

    function renderSearch(q) {
      pageBody.append(pageHead("Search results"));
      const low = q.toLowerCase();
      let total = 0;
      const {nodes, matched} = buildCheckGroups(q);
      total += matched;
      pageBody.append(...nodes);
      if (("net identifier scope " + Object.values(SCOPES).join(" ") + " flat hierarchical global automatic power ports").toLowerCase().includes(low)) {
        const sec = el("section", null, "ui-settings-group");
        sec.append(el("h4", "Options", "ui-settings-group-title"), scopeRow());
        pageBody.append(sec);
        total++;
      }
      if (("connection matrix pin port sheet entry electrical type " + MATRIX_TYPES.join(" ")).toLowerCase().includes(low)) {
        const sec = el("section", null, "ui-settings-group");
        sec.append(el("h4", "Connection Matrix", "ui-settings-group-title"));
        const openBtn = uiButton("Open Connection Matrix", () => { searchInput.value = ""; query = ""; setSearchCount(null); show("Connection Matrix"); }, null, {variant: "secondary", size: "sm"});
        sec.append(settingRow({label: "Pin, port and sheet entry connection matrix", help: "Set report modes for pairs of pin, port and sheet entry electrical types sharing a net.", control: openBtn}));
        pageBody.append(sec);
        total++;
      }
      if ("calculations default part tolerances resistors capacitors inductors assertions".includes(low)) {
        const sec = el("section", null, "ui-settings-group");
        sec.append(el("h4", "Calculations", "ui-settings-group-title"));
        const openBtn = uiButton("Open Calculations", () => { searchInput.value = ""; query = ""; setSearchCount(null); show("Calculations"); }, null, {variant: "secondary", size: "sm"});
        sec.append(settingRow({label: "Calculation tolerances and assertions", help: "Configure default resistor, capacitor and inductor tolerances and schematic assertions.", control: openBtn}));
        pageBody.append(sec);
        total++;
      }
      lastMatchCount = String(total);
      setSearchCount(lastMatchCount);
      if (!total) {
        const empty = el("div", null, "ui-empty");
        empty.append(el("p", "No project options match \u201C" + q + "\u201D."));
        pageBody.append(empty);
      }
    }

    const pages = {"Error Reporting": reporting, "Connection Matrix": matrix, "Options": general, "Calculations": calculations};

    function render() {
      resetChecksBtn = null;
      pageBody.replaceChildren();
      for (const [id, btn] of navButtons) {
        const current = id === page;
        const active = !query && current;
        btn.setAttribute("aria-selected", String(active));
        btn.tabIndex = current ? 0 : -1;
        btn.dataset.variant = active ? "primary" : "quiet";
      }
      if (query) {
        pane.removeAttribute("aria-labelledby");
        pane.setAttribute("aria-label", "Search results");
      } else {
        pane.removeAttribute("aria-label");
        const activeTabId = tabIds.get(page);
        if (activeTabId) pane.setAttribute("aria-labelledby", activeTabId);
      }
      picker.value = page;
      if (!query && page === "Connection Matrix") pageBody.dataset.wide = ""; else delete pageBody.dataset.wide;
      if (query) renderSearch(query);
      else pages[page]();
      updateSummary();
    }

    function show(name) {
      page = name;
      if (query) { query = ""; searchInput.value = ""; setSearchCount(null); }
      pane.scrollTop = 0;
      render();
    }

    searchInput.addEventListener("keydown", event => {
      if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); }
    });
    searchInput.addEventListener("input", () => {
      query = searchInput.value.trim();
      if (!query) { lastMatchCount = null; setSearchCount(null); }
      pane.scrollTop = 0;
      render();
    });

    const compileNow = uiButton("OK and compile", () => apply(true));
    function apply(then) {
      const before = JSON.stringify(stored(settings(project))), after = JSON.stringify(stored(work));
      const calcChanged = JSON.stringify([calcRules, calcDefaults]) !== JSON.stringify([authored, baseDefaults]);
      const run = () => {
        if (before !== after) save(project, work);
        if (calcChanged) P.edit(project, b => P.setCalculationOptions(b, calcRules, authored, calcDefaults, baseDefaults));
      };
      if (before !== after || calcChanged) ctx.edit ? ctx.edit(run) : run();
      d.close();
      if (then) compile(ctx);
    }
    const footLead = el("div", null, "erc-footer-lead");
    footLead.append(resetBtn);
    foot.append(footLead, uiButton("Cancel", () => d.close()), compileNow, uiButton("OK", () => apply(false), "is-primary", {variant: "primary"}));
    globalThis.WaffleShell?.adoptDialog?.(d, {title: titleEl, body: bodyWrap, actions: foot});
    render(); d.showModal();
  }
  return {CHECKS, LEVELS, PIN_TYPES, MATRIX_TYPES, MATRIX, SCOPES, entryMatrixType, portMatrixType, scopeOf, usesBoardScopes, scopedRules, defaults, settings, fromStored, stored, save, graph, run, runAsync, steps, compile,
    options, pinType, loadCalculations, prepareCalculations,
    open:compile};
})();
