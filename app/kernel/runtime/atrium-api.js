"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleSchSemantics && typeof require === "function") require("../model/sch-semantics.js");
if (!globalThis.WaffleHierarchy && typeof require === "function") require("../model/hierarchy.js");
if (!globalThis.WaffleNetTies && typeof require === "function") require("../model/net-ties.js");
if (!globalThis.WaffleAPICalls && typeof require === "function") require("./api-calls.js");
if (!globalThis.WaffleBoardShape && typeof require === "function") require("../geometry/board-shape-core.js");
if (!globalThis.WaffleCommit && typeof require === "function") require("../transactions/commit.js");
if (!globalThis.WaffleHeadlessKeeper && typeof require === "function") require("../transactions/headless-keeper.js");
// WaffleAPI v1: stable facade for scripts, extensions (stringified facade) and MCP headless runner.
globalThis.WaffleAPI = (() => {
  const VERSION = 1, Host = globalThis.WaffleKernelHost, Sem = globalThis.WaffleSchSemantics;
  const C = globalThis.WaffleAPICalls, {fork, documentById, pinRows, plain, toPlain} = C;
  const FORBIDDEN_KEYS = Host.FORBIDDEN_KEYS, then = (v, f) => (v && typeof v.then === "function" ? v.then(f) : f(v));
  const clone = v => (v === undefined ? undefined : typeof structuredClone === "function" ? structuredClone(v) : JSON.parse(JSON.stringify(v)));
  const own = (o, k) => plain(o) && Object.prototype.hasOwnProperty.call(o, k);
  const R = "read:project", E = "edit", F = "outputs:write", U = "ui", UP = "ui:panel", UC = "ui:command", UD = "ui:decorations", MR = "read:motion", X = "run:external", N = null;
  const DRAFT = Symbol(), MAX_ITEMS = 20000, MAX_DRAFT_BYTES = 8 * 1024 * 1024, MAX_MODELS = 64;

  // ------------------------------------------------------------------ facade (self-contained for worker stringification)
  function facade(invoke, env) {
    const then = (v, f) => (v && typeof v.then === "function" ? v.then(f) : f(v)), m = name => (...args) => invoke(name, args);
    const alias = {mm: "mm", mil: "mil", mils: "mil", th: "mil", thou: "mil", in: "in", inch: "in", inches: "in", '"': "in", um: "um", "µm": "um", "μm": "um", cm: "cm"};
    const perMm = {mm: 1, mil: 1 / 0.0254, in: 1 / 25.4, um: 1000, cm: 0.1};
    const unitOf = u => { const s = typeof u === "string" ? u.trim().toLowerCase() : "", k = s && Object.prototype.hasOwnProperty.call(alias, s) ? alias[s] : null;
      if (!k) throw Error("Unknown unit " + (typeof u === "string" ? JSON.stringify(u) : String(u)) + ".");
      return k; };
    const toMm = (v, u = "mm") => Math.round(v / perMm[unitOf(u)] * 1e6) / 1e6 + 0;
    const fromMm = (mm, u = "mm") => mm * perMm[unitOf(u)];
    const units = {get: m("units.get"), toMm, fromMm,
      format: (mm, u = "mm", d) => { const k = unitOf(u); return Number(fromMm(mm, k).toFixed(d ?? (k === "mil" ? 3 : 4))) + " " + k; },
      parse(text, u = "mm") { const r = String(text ?? "").trim().toLowerCase().match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(mm|mils?|thou|th|inch(?:es)?|in|"|µm|μm|um|cm)?$/);
        return r ? toMm(Number(r[1]), r[2] || u) : NaN; }};
    const geometry = {
      distance: (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]),
      rotate(p, deg) { const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r); return [p[0] * c - p[1] * s, p[0] * s + p[1] * c]; },
      segmentDistance(p, a, b) { const dx = b[0] - a[0], dy = b[1] - a[1], t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
        return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy); },
      pointInPolygon(p, poly) { let inside = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const a = poly[i], b = poly[j];
          if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside; } return inside; },
      bounds(pts) { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const [x, y] of pts) { if (x < x0) x0 = x;
          if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; } return x0 === Infinity ? null : [x0, y0, x1, y1]; },
      length(pts) { let n = 0; for (let i = 1; i < pts.length; i++) n += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); return n; }};
    function transaction(label, fn) {
      if (typeof label === "function") { fn = label; label = "Script edit"; }
      const ops = [], select = {ids: null}, one = id => { if (typeof id !== "string" || !id) throw Error("Expected an object id."); return id; };
      const tx = Object.freeze({
        add(item, o = {}) { if (!item || typeof item !== "object") throw Error("tx.add expects an object.");
          const id = typeof item.id === "string" && item.id ? item.id : env.newId(); ops.push({op: "add", doc: o.doc || null, item: {...item, id}});
          return id; },
        remove(ids) { for (const id of [].concat(ids)) ops.push({op: "remove", id: one(id)}); }, update(id, patch) { ops.push({op: "update", id: one(id), set: patch}); },
        move(id, dx, dy) { ops.push({op: "move", id: one(id), dx, dy}); }, transform(id, change) { ops.push({op: "transform", id: one(id), set: change}); },
        setDocument(doc, patch) { ops.push({op: "document", doc, set: patch}); }, addDefinition(def) { const id = def?.id || env.newId();
          ops.push({op: "definition", def: {...def, id}}); return id; },
        select(ids) { select.ids = [].concat(ids); }, get size() { return ops.length; }});
      return then(invoke("transaction.begin", []), token => {
        const discard = () => invoke("transaction.discard", [token]), fail = err => then(discard(), () => { throw err; });
        const finish = result => (!ops.length && !select.ids ? then(discard(), () => ({applied: 0, result})) : then(invoke("transaction.commit", [String(label || "Edit"), ops, select.ids, token]), r => ({...r, result})));
        let val; try { val = fn(tx); } catch (err) { return fail(err); }
        return val && typeof val.then === "function" ? val.then(finish, fail) : finish(val);
      });
    }
    const commands = {
      register(id, fn, meta = {}) {
        if (typeof id !== "string" || !/^[\w.-]+$/.test(id)) throw Error("Command ids use letters, digits, dots, dashes and underscores.");
        if (typeof fn !== "function") throw Error("A command needs a handler function.");
        env.commands.set(id, fn); const done = invoke("commands.register", [id, meta]);
        if (done && typeof done.then === "function") done.then(null, e => { env.commands.delete(id); env.log("error", ["commands.register " + id + ": " + e.message]); });
        return {dispose() { env.commands.delete(id); invoke("commands.unregister", [id]); }, ready: done};
      },
      execute(id, ...args) { return env.commands.has(id) ? env.commands.get(id)(...args) : invoke("commands.execute", [id, args]); }, list: m("commands.list")};
    const events = {on(name, fn) {
      if (typeof fn !== "function") throw Error("events.on expects a listener.");
      let set = env.listeners.get(name);
      if (!set) { const r = env.subscribe(name); env.listeners.set(name, set = new Set()); if (r && typeof r.catch === "function") r.catch(() => env.listeners.delete(name)); }
      set.add(fn); return {dispose() { set.delete(fn); }};
    }};
    const annotate = m("annotate.plan"); annotate.apply = m("annotate.apply");
    const api = {
      version: 1, motion: {inspect: m("motion.inspect")}, project: {info: m("project.info"), netlist: m("netlist")},
      documents: {list: m("documents.list"), active: m("documents.active"), get: m("documents.get"), activate: m("documents.activate")},
      items: {page: m("items.page"), list: m("items.list"), get: m("items.get"), count: m("items.count")},
      defs: {list: m("defs.list"), get: m("defs.get")}, parts: {list: m("parts.list"), pins: m("parts.pins")},
      nets: {list: m("nets.list"), items: m("nets.items")}, selection: {get: m("selection.get"), set: m("selection.set"), items: m("selection.items")},
      layers: {list: m("layers.list")}, units, geometry, query: {spatial: m("query.spatial"), connectivity: m("query.connectivity")},
      rules: {query: m("rules.query"), get: m("rules.get")}, transaction, commands, events,
      ui: {showMessage: m("ui.showMessage"), setStatus: m("ui.setStatus"), clearStatus: m("ui.clearStatus"), registerPanel: m("ui.registerPanel"),
        setPanel: m("ui.setPanel"), showPanel: m("ui.showPanel"), closePanel: m("ui.closePanel"), addMenuItem: m("ui.addMenuItem"),
        addActiveBarButton: m("ui.addActiveBarButton"), showInputBox: m("ui.showInputBox"), showQuickPick: m("ui.showQuickPick"),
        confirm: m("ui.confirm"), locate: m("ui.locate"), decorations: {set: m("ui.decorations.set"), clear: m("ui.decorations.clear")}},
      storage: {get: m("storage.get"), set: m("storage.set"), delete: m("storage.delete"), keys: m("storage.keys")},
      settings: {get: m("settings.get")}, files: {export: m("files.export"), pickText: m("files.pickText")}, slides: {list: m("slides.list"), render: m("slides.render")},
      simulation: {get: m("simulation.get"), model: m("simulation.model"), channel: m("simulation.channel"), fieldSolve: m("simulation.fieldSolve")},
      assets: {read: m("assets.read")}, jobs: {run: m("jobs.run")},
      external: {tools: m("external.tools"), run: m("external.run"), cancel: m("external.cancel"), configure: m("external.configure")},
      transfer: v => (env.transfer ? env.transfer(v) : v),
      proposals: {draft: m("proposals.draft"), review: m("proposals.review"), discard: m("proposals.discard"), submit: m("proposals.submit"), propose: m("proposals.propose"), fields: m("proposals.fields")},
      features: m("features.list"), bom: m("bom"), drc: m("drc"), erc: m("erc"), annotate, pour: m("pour"), route: m("route"),
      length: m("length"), fanout: m("fanout"), stackup: m("stackup"), autoplace: m("autoplace"), routePlan: m("routePlan"), planes: m("planes"),
      outputs: {gerber: m("outputs.gerber"), drill: m("outputs.drill"), build: m("outputs.build")}, log: (...a) => env.log("info", a)};
    Object.freeze(api.ui.decorations);
    for (const k of Object.keys(api)) if (api[k] && typeof api[k] === "object") Object.freeze(api[k]);
    return Object.freeze(api);
  }

  // ------------------------------------------------------------------ constants, permissions & validators
  const createRegistry = () => {
    const commands = new Map(), listeners = new Map();
    return {commands, has: n => !!listeners.get(n)?.size,
      on(n, fn) { let s = listeners.get(n); if (!s) listeners.set(n, s = new Set()); s.add(fn); return () => s.delete(fn); },
      emit(n, p) { for (const fn of [...(listeners.get(n) || [])]) { try { fn(p); } catch (e) { globalThis.console?.error?.(e); } /* silent: best-effort-cleanup */ } }};
  };
  const BUILTIN = "new open save undo redo copy cut paste duplicate select-all delete rotate fit fit-objects fit-document zoom-in zoom-out grid toggle-units library measure move-object select pan route via label junction split-wire layer-mode unrouted compare connectivity export symbols blocks eco rules mcp annotate bom drc erc fab-outputs stackup view-config add-schematic add-pcb rename-document split-right split-down split-close split-toggle toggle-left toggle-right shortcuts extensions scripting-console".split(" ");
  const BUILTIN_SET = new Set(BUILTIN), COMMAND_ID = /^[\w.-]+$/;
  const RESERVED_PREFIX = /^(?:power|menu|macro|command|bus):|^assist\./i;
  const RESERVED_HOST_ID = /^(?:doc-tab-\d+|theme-[\w-]+|escape-[\w-]+|route-suggest-[\w-]+)$/i;
  function reservedCommandReason(id, owner, lookup = Host.get("keymapCommand"), {hostOnly = false} = {}) {
    if (typeof id !== "string" || !id) return "Command id expected.";
    if (/^butter\./i.test(id)) return "Butter command IDs belong to Waffle (reserved command prefix).";
    const ns = C.commandNamespace(id);
    if (ns?.reservedMessage) return ns.reservedMessage;
    if (/^(waffle|atrium)\./i.test(id)) return "Built-in command IDs belong to Waffle (reserved command prefix).";
    if (RESERVED_PREFIX.test(id)) return "Reserved command prefix belongs to Waffle.";
    if (!COMMAND_ID.test(id)) return "Command ids use letters, digits, dots, dashes and underscores.";
    if (BUILTIN_SET.has(id) || RESERVED_HOST_ID.test(id)) return "Built-in command IDs belong to Waffle.";
    const existing = typeof lookup === "function" ? lookup(id) : null;
    if (existing && (existing.builtin || !existing.owner || (!hostOnly && (!owner || existing.owner !== owner))))
      return "Command " + id + " belongs to " + (existing.owner || "Waffle") + ".";
    return null;
  }
  const VIEW_COMMANDS = new Set("fit fit-objects fit-document zoom-in zoom-out grid toggle-units select pan measure layer-mode unrouted split-right split-down split-close split-toggle toggle-left toggle-right".split(" "));
  const SCRIPT_PERMISSIONS = Object.freeze({"read:project": true, "write:edits": true, "outputs:write": true, "ui:dialog": true});
  const PERMISSION_DESCRIPTIONS = Object.freeze({
    "read:motion": "Read the editor’s animation policy, timings and active track count",
    "read:project": "Read the design: documents, objects, nets, rules and selection",
    "ai:provider": "Respond to AI requests with only the approved project fields",
    "propose:edits": "Propose changes to the design; nothing changes until you review and apply them",
    "write:edits": "Apply approved edits to this project",
    "outputs:write": "Save files through the system save dialog",
    "ui:panel": "Show panels in the right dock or a floating window",
    "ui:widgets": "Render notebook widgets and update their own state on interaction",
    "ui:command": "Add commands, menu items, toolbar buttons, shortcuts and status items",
    "ui:decorations": "Draw read-only labels, probes and markers on the canvas (removed when it stops)",
    "run:external": "Run programs you installed and choose in Preferences › External tools (you approve each one)"
  });
  const PERMISSIONS = Object.freeze(Object.keys(PERMISSION_DESCRIPTIONS)), NETWORK_PERMISSION = /^network:(([a-z0-9-]+(\.[a-z0-9-]+)+)(:\d{1,5})?|localhost)$/;
  const isNetworkPermission = p => typeof p === "string" && NETWORK_PERMISSION.test(p), isManifestPermission = p => PERMISSIONS.includes(p) || isNetworkPermission(p);
  const describePermission = p => (PERMISSIONS.includes(p) ? PERMISSION_DESCRIPTIONS[p] : p === "network:localhost" ? "Contact servers on this computer (localhost, any port; off until you allow it)" : isNetworkPermission(p) ? "Contact https://" + p.slice(8) + " (off until you allow it)" : p);
  const PROPOSE_FIELDS = Object.freeze({item: Object.freeze({part: Object.freeze(["sim", "value", "parameters"])}), definition: Object.freeze(["sim", "spiceModel", "parameters", "description"]), project: Object.freeze(["simulation"])});
  const PROPOSE_LIMITS = Object.freeze({edits: 5000, depth: 6, valueChars: 4e6, totalChars: 12e6, label: 120});
  const EXTERNAL_LIMITS = Object.freeze({args: 256, argChars: 4096, files: 64, fileBytes: 64e6, outputs: 64, timeoutMs: 600000, defaultTimeoutMs: 60000, minTimeoutMs: 100, outputBytes: 64e6, defaultOutputBytes: 16e6});
  const DECORATION_LIMITS = Object.freeze({items: 2000, text: 120, docs: 32, callsPerSecond: 20, chars: 524288, coord: 1e5, offset: 50});
  const FEATURES = {bom: "bom", drc: "drc", erc: "erc", annotate: "annotate.plan", pour: "pour", outputs: "outputs.build", length: "length", route: "route", fanout: "fanout", stackup: "stackup", connectivity: "query.connectivity", rules: "rules.query"};
  const READS_FRONT = new Set(["project.info", "documents.active", "selection.get", "selection.items"]), READS_ON_DEMAND = new Set(["slides.list", "slides.render"]);
  const OWN = new Set("proposals.discard proposals.fields motion.inspect units.get features.list settings.get events.subscribe commands.register commands.unregister commands.list storage.get storage.set storage.delete storage.keys files.export files.pickText assets.read jobs.run external.tools external.run external.cancel external.configure ui.showMessage ui.setStatus ui.clearStatus ui.registerPanel ui.setPanel ui.showPanel ui.closePanel ui.addMenuItem ui.addActiveBarButton ui.showInputBox ui.showQuickPick ui.confirm ui.decorations.clear".split(" "));
  const ITEM_KINDS = new Set("part wire track graphic label netlabel junction via pad".split(" ")), FROZEN = new Set(["id", "kind"]);
  const SAFE_KEY = /^[A-Za-z0-9_][\w.-]{0,79}$/, EXTERNAL_UNAVAILABLE = "Running external tools needs the Waffle desktop app.";
  const TOOL_ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/, FILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/, OUTPUT_PATTERN = /^[A-Za-z0-9_*?][A-Za-z0-9_.*?-]{0,127}$/;
  const DEC_KINDS = new Set(["label", "probe", "marker"]), DEC_TONES = new Set(["info", "success", "warning", "danger", "accent", "muted"]), DEC_KEYS = new Set(["id", "kind", "text", "at", "anchor", "offset", "tone", "size"]);
  const scrubText = t => String(t ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "").trim();

  function jsonSafe(v, depth = 0) {
    if (depth > 32) throw Error("Values nest too deeply.");
    if (v === null || typeof v === "string" || typeof v === "boolean") return true;
    if (typeof v === "number") return Number.isFinite(v);
    return Array.isArray(v) ? v.every(x => jsonSafe(x, depth + 1)) : plain(v) && Object.keys(v).every(k => !FORBIDDEN_KEYS.has(k) && (v[k] === undefined || jsonSafe(v[k], depth + 1)));
  }
  function cleanBinaryPayload(value, label = "Binary payload") {
    const isShared = b => typeof SharedArrayBuffer === "function" && b instanceof SharedArrayBuffer;
    const chk = b => { if (!b || typeof b !== "object") throw Error(label + " must be backed by an ArrayBuffer.");
      if (isShared(b)) throw Error(label + " cannot use a SharedArrayBuffer."); if (b.detached) throw Error(label + " cannot use a detached ArrayBuffer.");
      if (b.resizable) throw Error(label + " cannot use a resizable ArrayBuffer."); };
    if (value instanceof ArrayBuffer || isShared(value)) { chk(value); return new Uint8Array(value); }
    if (ArrayBuffer.isView(value)) { chk(value.buffer);
      return value instanceof Uint8Array && value.byteOffset === 0 && value.byteLength === value.buffer.byteLength ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice(); }
    throw Error(label + " must be a Uint8Array or ArrayBuffer.");
  }
  function cleanExternalRun(tool, o) {
    const L = EXTERNAL_LIMITS, req = (ok, m) => { if (!ok) throw Error("external.run: " + m); };
    req(typeof tool === "string" && TOOL_ID.test(tool), "name a tool the extension declares under contributes.externalTools."); req(plain(o), "options must be an object.");
    for (const k of Object.keys(o)) req(["args", "files", "outputs", "timeoutMs", "maxOutputBytes", "runId", "encoding"].includes(k), "unknown option " + k + ".");
    const args = o.args ?? [], outputs = o.outputs ?? [], files = {}; let bytes = 0;
    req(Array.isArray(args) && args.length <= L.args && !args.some(a => typeof a !== "string" || a.length > L.argChars || a.includes("\0")), "args must be a list of at most " + L.args + " strings (no NUL characters).");
    if (o.files != null) {
      req(plain(o.files), "files must map file names to text or bytes."); const names = Object.keys(o.files); req(names.length <= L.files, "at most " + L.files + " input files.");
      for (const n of names) { req(FILE_NAME.test(n) && !n.includes(".."), "input file names are plain names such as deck.cir (" + n.slice(0, 40) + ").");
        const v = o.files[n]; if (typeof v === "string") bytes += v.length * 3; else if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) bytes += v.byteLength;
        else req(false, "file " + n + " must be text or bytes."); files[n] = v; }
      req(bytes <= L.fileBytes, "the input files are larger than " + L.fileBytes / 1e6 + " MB.");
    }
    req(Array.isArray(outputs) && outputs.length <= L.outputs && !outputs.some(p => typeof p !== "string" || !OUTPUT_PATTERN.test(p) || p.includes("..")), "outputs must list file names or patterns such as *.raw in the working folder.");
    const timeoutMs = o.timeoutMs ?? L.defaultTimeoutMs, maxOutputBytes = o.maxOutputBytes ?? L.defaultOutputBytes;
    req(typeof timeoutMs === "number" && timeoutMs >= L.minTimeoutMs && timeoutMs <= L.timeoutMs, "timeoutMs must be between " + L.minTimeoutMs + " and " + L.timeoutMs + ".");
    req(typeof maxOutputBytes === "number" && maxOutputBytes >= 1024 && maxOutputBytes <= L.outputBytes, "maxOutputBytes must be between 1024 and " + L.outputBytes + ".");
    req(o.runId == null || (typeof o.runId === "string" && /^[\w.-]{1,64}$/.test(o.runId)), "runId must be a short name.");
    req(o.encoding == null || o.encoding === "text" || o.encoding === "binary", "encoding must be text or binary.");
    return {tool, args: [...args], files, outputs: [...outputs], timeoutMs: Math.round(timeoutMs), maxOutputBytes: Math.round(maxOutputBytes), runId: o.runId || null, encoding: o.encoding || "text"};
  }
  function cleanDecorations(items) {
    const L = DECORATION_LIMITS, req = (ok, m) => { if (!ok) throw Error("ui.decorations.set: " + m); };
    req(Array.isArray(items), "expects a list of decorations."); req(items.length <= L.items, "at most " + L.items + " decorations per document (" + items.length + " given).");
    req(jsonSafe(items), "decorations must be plain JSON data."); req(JSON.stringify(items).length <= L.chars, "the decorations are larger than " + L.chars / 1024 + " KB.");
    const pt = (v, lim, w, n) => { req(Array.isArray(v) && v.length === 2 && v.every(x => typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= lim), "decoration " + (n + 1) + ": " + w + " must be [x, y] in mm within ±" + lim + ".");
      return [v[0], v[1]]; };
    return items.map((d, n) => {
      const p = "decoration " + (n + 1); req(plain(d), p + " is not an object.");
      for (const k of Object.keys(d)) req(DEC_KEYS.has(k), p + " has the unknown field " + k + ".");
      const kind = d.kind ?? "label"; req(DEC_KINDS.has(kind), p + ": kind must be label, probe or marker.");
      const out = {kind, text: scrubText(d.text).slice(0, L.text)}; req(kind !== "label" || !!out.text, p + ": a label needs text.");
      if (d.id != null) { req(typeof d.id === "string" && d.id.length <= 64, p + ": id must be a short string."); out.id = d.id; }
      if (d.anchor != null) { const a = d.anchor;
        req(plain(a) && typeof a.id === "string" && !!a.id && a.id.length <= 256 && !Object.keys(a).some(k => k !== "id" && k !== "pin") && (a.pin == null || (typeof a.pin === "string" || typeof a.pin === "number") && String(a.pin).length <= 64), p + ": anchor must be {id, pin?}.");
        out.anchor = a.pin == null ? {id: a.id} : {id: a.id, pin: String(a.pin)}; }
      else if (d.at != null) out.at = pt(d.at, L.coord, "at", n); else req(false, p + " needs at [x, y] or anchor {id, pin?}.");
      if (d.offset != null) out.offset = pt(d.offset, L.offset, "offset", n);
      if (d.tone != null) { req(DEC_TONES.has(d.tone), p + ": tone must be one of " + [...DEC_TONES].join(", ") + "."); out.tone = d.tone; }
      if (d.size != null) { req(d.size === "small" || d.size === "normal", p + ": size must be small or normal."); out.size = d.size; }
      return out;
    });
  }

  // ------------------------------------------------------------------ transaction operations
  function sameNets(A, defs, a, b) {
    const to = new Map(), from = new Map(), now = A.pinGroups(b, defs);
    for (const [k, x] of A.pinGroups(a, defs)) { const y = now.get(k); if (y === undefined) continue;
      if ((to.get(x) ?? y) !== y || (from.get(y) ?? x) !== x) return false; to.set(x, y); from.set(y, x); }
    return true;
  }
  function stranded(A, defs, start, base, old, placed) {
    const S = C.transactionHost("schematicObjects"), LINES = ["wire", "bus", "signalharness"];
    const contacts = i => (i.points ? [i.points[0], i.points.at(-1)] : [...A.terminalContacts(i, defs), ...(Sem.KINDS.has(i.kind) ? Sem.hotspots(i) : [])]);
    const went = old.filter(i => placed(i.id)).flatMap(i => { const to = contacts(i); return contacts(base.get(i.id)).map((at, n) => [at, to[n]]).filter(([at, to]) => to && !A.same(at, to)); });
    const at = new Map(went.map(([f, t]) => [A.pointKey(f), t])), lines = old.filter(i => LINES.includes(i.kind) && !placed(i.id));
    for (const i of lines) if (A.isImplicitWire(i)) { const to = at.get(A.pointKey(i.points[0])); if (to) i.points = [to.slice(), to.slice()]; }
    return lines.some(({points}) => { const [x0, y0, x1, y1] = A.bounds(points), near = ([x, y]) => x > x0 - 0.01 && x < x1 + 0.01 && y > y0 - 0.01 && y < y1 + 0.01; return went.some(([f, t]) => near(f) && A.wireArms(f, points) && !A.wireArms(t, points)); }) ||
      start.items.some(i => placed(i.id) && Sem.isFrame(i) && S?.frameContents?.(start, i, defs).some(c => !placed(c.id) && !A.locks.is(c)));
  }
  function placePoses(ctx) {
    const {A, project, defs, poses, removed, copyOnWrite, isolate, drop, sheetOf, isNew, WE, finishing, labelOf, checkItem} = ctx;
    for (const [d, list] of poses) {
      const E = C.transactionHost("pose"); if (!E) throw Error("Moving components is unavailable in this build.");
      isolate(d); drop(d);
      if (copyOnWrite && [...list.values()].some(p => p.to.side)) { if (d.pcbDrawing) d.pcbDrawing = A.clone(d.pcbDrawing);
        project.library.forEach((def, at, lib) => { if (def.mirrorOf) defs.set(def.id, lib[at] = {...def}); }); }
      const move = ids => { try { E.placeAll(d, project, new Map([...list].filter(([id]) => !ids?.has(id)).map(([id, p]) => [id, p.to])), defs); } catch (e) { throw Error((e.id ? labelOf(list.get(e.id).n) : "") + e.message + (e.refused && !ids ? " Write the wires and the move in one transaction." : "")); } };
      if (d.kind === "schematic") {
        const {base, drawn} = sheetOf(d), {items} = d, fresh = items.filter(isNew), old = items.filter(i => !isNew(i));
        if (!drawn.size && !fresh.length && !removed.get(d)?.size) move();
        else {
          const start = {...d, items: [...base.values()]}, before = WE?.wireSnapshot(start, defs, start.items.filter(i => list.has(i.id))) || [];
          const whole = E.putOnSheet(d, list.values()), left = stranded(A, defs, start, base, old, id => list.has(id) || drawn.has(id));
          const keeps = whole && (sameNets(A, defs, start.items, items) || sameNets(A, defs, old.map(i => base.get(i.id)), old));
          const written = new Map(items.map(i => [i, {...i}])), become = (i, as) => { for (const k of Object.keys(i)) if (!(k in as)) delete i[k]; Object.assign(i, as); };
          let restored = false;
          if (!keeps || left) try {
            for (const i of old) become(i, base.get(i.id));
            d.items = old.slice(); move(drawn); const now = new Set(d.items);
            for (const i of old) if (drawn.has(i.id)) { become(i, written.get(i)); if (!now.has(i)) d.items.push(i); }
            d.items.push(...fresh); restored = true;
          } catch (e) { if (!keeps) throw e; for (const [i, as] of written) become(i, as); d.items = items; }
          if (!restored && WE) { const w = finishing(d); w.before.push(...before); w.moved.push(...old.filter(i => list.has(i.id))); }
        }
      } else move();
      for (const {item, n} of list.values()) checkItem(d, item, n);
    }
  }
  function applySingleOp(ctx, op, n) {
    const {A, project, where, defs, removed, added, steps, sheets, poses, WE, docFor, found, sheetOf, placeNew, pose, finishing, labelOf, inKeys, checkItem} = ctx;
    if (!plain(op)) throw Error("Operation " + (n + 1) + " is not an object.");
    const label = labelOf(n), fail = m => { throw Error(label + m); };
    const checkPlaceable = id => { const raw = defs.get(id), b = C.unplaceableReason(raw?.mirrorOf ? defs.get(raw.mirrorOf) || raw : raw); if (b) fail(b); };
    switch (op.op) {
      case "add": {
        const d = docFor(op.doc), item = op.item;
        if (!plain(item) || !jsonSafe(item)) fail("the object must be plain JSON data.");
        if (!ITEM_KINDS.has(item.kind)) fail("unknown object kind " + item.kind + ".");
        if (typeof item.id !== "string" || !item.id || where.has(item.id)) fail("the id " + item.id + " is missing or already used.");
        const copy = inKeys(d, JSON.parse(JSON.stringify(item)), label);
        if (copy.kind === "part") { if (d.kind === "pcb" && !["Top", "Bottom"].includes(copy.layer ?? "Top")) fail("a component is on Top or Bottom."); checkPlaceable(copy.def); }
        checkItem(d, copy, n); where.set(copy.id, {d, item: copy, at: d.items.length, owned: true, fresh: true}); d.items.push(copy); added.push(copy.id);
        if (WE && d.kind === "schematic" && copy.kind !== "junction") finishing(d).moved.push(copy); return;
      }
      case "remove": { const [d] = found(op, n); (removed.get(d) || removed.set(d, new Set()).get(d)).add(op.id); return; }
      case "update": {
        const [d, item] = found(op, n); if (!plain(op.set) || !jsonSafe(op.set)) fail("the patch must be plain JSON data.");
        if (item.kind === "part" && op.set.def != null && op.set.def !== item.def) checkPlaceable(op.set.def);
        const hit = where.get(op.id), to = {}, part = item.kind === "part", sheet = d.kind === "schematic" && !hit.fresh && Number.isFinite(item.x);
        const placed = part && d.kind === "pcb" ? ["x", "y", "angle", "mirror", "layer"] : !sheet ? [] : part ? ["x", "y", "angle", "mirror"] : ["x", "y", "angle"];
        const set = Object.entries(inKeys(d, op.set, label)), rest = set.filter(([k]) => !placed.includes(k));
        const draws = d.kind === "schematic" && "points" in op.set && !hit.fresh, was = draws ? null : sheets.get(d)?.base.get(op.id);
        if (draws) { sheetOf(d).drawn.add(op.id); poses.get(d)?.delete(op.id); if (WE) { const w = finishing(d); w.before.push(...WE.wireSnapshot(d, defs, [item])); w.moved.push(item); } }
        for (const [k, v] of rest) { if (FROZEN.has(k)) fail("the " + k + " of an object cannot change.");
          for (const i of was ? [item, was] : [item]) if (v === null || v === undefined) delete i[k];
          else i[k] = JSON.parse(JSON.stringify(v)); }
        for (const [k, v] of set) if (placed.includes(k)) { if (k === "mirror") to.mirror = !!v;
          else if (k === "layer") to.side = v ?? "Top"; else { to[k] = v ?? (k === "angle" ? 0 : null);
            if (!Number.isFinite(to[k])) fail(k + " must be a number."); } }
        if (Object.keys(to).length) pose(hit, to, n);
        checkItem(d, item, n); return;
      }
      case "move": {
        const [d, item] = found(op, n); if (!Number.isFinite(op.dx) || !Number.isFinite(op.dy)) fail("dx and dy must be numbers.");
        const hit = where.get(op.id), [x, y] = item.points?.[0] || [item.x, item.y], was = poses.get(d)?.get(op.id)?.to;
        if (d.kind === "schematic" ? !hit.fresh : item.kind === "part") pose(hit, {x: +((was?.x ?? x) + op.dx).toFixed(6), y: +((was?.y ?? y) + op.dy).toFixed(6)}, n);
        else if (item.kind === "part") placeNew(d, item, {x: x + op.dx, y: y + op.dy}); else A.moveItem(item, op.dx, op.dy);
        if (d.lengthTuning && item.kind === "track") { const of = steps.get(d) || steps.set(d, new Map()).get(d), [, sx, sy] = of.get(op.id) || [op.id, 0, 0];
          of.set(op.id, [op.id, sx + op.dx, sy + op.dy]); }
        checkItem(d, item, n); return;
      }
      case "transform": {
        const [d, item] = found(op, n), change = {}; if (item.kind !== "part") fail("only components can be transformed.");
        for (const k of ["x", "y", "angle"]) if (op.set?.[k] != null) { if (!Number.isFinite(op.set[k])) fail(k + " must be a number."); change[k] = op.set[k]; }
        const hit = where.get(op.id); if (d.kind === "schematic" && hit.fresh) placeNew(d, item, change); else pose(hit, change, n);
        checkItem(d, item, n); return;
      }
      case "document": {
        const d = docFor(op.doc), s = op.set; if (!plain(s)) fail("expected a patch.");
        for (const [k, v] of Object.entries(s)) {
          if (k === "name") { if (typeof v !== "string" || !v.trim()) fail("a document name cannot be empty."); d.name = v; }
          else if (k === "grid") { if (!(v >= A.units.MIN_GRID - 1e-9 && v < 1e4)) fail("invalid grid."); d.grid = v; }
          else if (k === "outline") { if (!(Array.isArray(v) && (v.length === 0 || A.validOutline(v)))) fail("the outline must enclose an area.");
            try { WaffleBoardShape.setOutline(d, v); } catch (e) { fail(e.message); } }
          else if (k === "sheet") { if (!plain(v) || Object.keys(v).some(f => f !== "size" && f !== "orientation")) fail("sheet takes size and orientation.");
            const w = C.documentField("sheet"); if (!w) fail("Sheet setup is unavailable in this build.");
            try { w(d, v); } catch (e) { fail(e.message); } }
          else fail("document field " + k + " cannot be set from a script.");
        } return;
      }
      case "definition": {
        const def = op.def; if (!plain(def) || !jsonSafe(def) || defs.has(def.id)) fail("the definition is not plain data or its id is used.");
        const copy = JSON.parse(JSON.stringify(def));
        if (copy.verified != null) fail("scripts cannot set a component's verified record. Only a person in the UI can verify a component.");
        delete copy.verified;
        if (copy.state != null) {
          const st = String(copy.state).trim().toLowerCase();
          if (!["draft", "review", "released", "deprecated", "obsolete"].includes(st)) fail("unknown lifecycle state " + JSON.stringify(copy.state) + ".");
          if (st === "released") fail("scripts cannot set a component's lifecycle state to released. Only a person in the UI can release a component.");
          copy.state = st;
        }
        try { A.validate({format: "atrium", version: 1, name: "check", library: [copy], documents: [A.sheet("schematic", "check")]}); } catch { fail("definition " + copy.id + " is not valid."); }
        project.library.push(copy); defs.set(copy.id, copy); return;
      }
      default: fail("unknown operation.");
    }
  }
  function applyOps(project, ops, activeDocId, copyOnWrite = false, moved) {
    const A = globalThis.Waffle;
    if (!Array.isArray(ops)) throw Error("Transaction operations must be a list.");
    if (ops.length > 200000) throw Error("A transaction is limited to 200000 operations.");
    const where = new Map(), docs = new Map(project.documents.map(d => [d.id, d])), defs = new Map(project.library.map(d => [d.id, d]));
    const needed = ops.some(o => o?.op === "add") ? null : new Set(ops.map(o => o?.id).filter(Boolean));
    for (const d of project.documents) { if (needed && !needed.size) break;
      for (const [at, item] of d.items.entries()) if (!needed || needed.delete(item.id)) { where.set(item.id, {d, item, at});
        if (needed && !needed.size) break; } }
    const removed = new Map(), added = [], steps = new Map(), isolated = new Set(), wired = new Map(), sheets = new Map(), poses = new Map();
    const WE = C.transactionHost("wireEdit"), isNew = i => !!where.get(i.id)?.fresh;
    const docFor = id => { const d = id ? docs.get(id) : docs.get(activeDocId) || project.documents[0]; if (!d) throw Error("Unknown document " + id + "."); return d; };
    const writable = hit => { if (copyOnWrite && !hit.owned) { const o = hit.item; if (hit.d.items[hit.at] !== o) hit.at = hit.d.items.indexOf(o);
        hit.item = hit.d.items[hit.at] = {...o}; hit.owned = true; if (moved) moved.set(o, hit); } return hit.item; };
    const found = (op, n) => { const hit = where.get(op.id);
      if (!hit || removed.get(hit.d)?.has(op.id)) throw Error("Operation " + (n + 1) + " (" + op.op + "): object " + op.id + " does not exist.");
      return [hit.d, op.op === "remove" ? hit.item : writable(hit)]; };
    const isolate = d => { if (copyOnWrite && !isolated.has(d)) { for (const [at, i] of d.items.entries()) if (d.kind === "schematic" || i.dimension?.refs) writable(where.get(i.id) || {d, item: i, at});
        isolated.add(d); } };
    const finishing = d => wired.get(d) || wired.set(d, {moved: [], before: []}).get(d);
    const sheetOf = d => sheets.get(d) || (isolate(d), sheets.set(d, {base: new Map(d.items.filter(i => !isNew(i)).map(i => [i.id, {...i}])), drawn: new Set()}).get(d));
    const drop = d => {
      const ids = new Set(removed.get(d)), gone = ids.size ? d.items.filter(i => ids.has(i.id)) : []; if (!gone.length) return;
      if (d.kind === "schematic") { for (const w of A.implicitPinWires(d, defs, gone, {selected: ids})) { ids.add(w.id);
          gone.push(w); } if (WE) finishing(d).before.push(...WE.wireSnapshot(d, defs, gone)); }
      d.items = d.items.filter(i => !ids.has(i.id));
    };
    const placeNew = (d, item, change) => {
      const {base, drawn} = sheetOf(d), w = WE && finishing(d); drop(d); if (w) w.before.push(...WE.wireSnapshot(d, defs, [item]));
      const mvd = A.transformPart(d, item, defs.get(item.def), change, undefined, {defs});
      for (const i of mvd) if (!isNew(i)) { if (base.has(i.id)) drawn.add(i.id); else where.set(i.id, {d, item: i, owned: true, fresh: true}); }
      if (w) w.moved.push(...mvd);
    };
    const pose = (hit, change, n) => { const {d, item} = hit, list = poses.get(d) || poses.set(d, new Map()).get(d);
      if (d.kind === "schematic") sheetOf(d); list.set(item.id, {item, n, to: {...list.get(item.id)?.to, ...change}}); };
    const labelOf = n => "Operation " + (n + 1) + " (" + ops[n].op + "): ", carriedLayers = new Map();
    const inKeys = (d, row, label) => (d.kind !== "pcb" ? row : WaffleLayers.withLayers(row, name => {
      let k = WaffleLayers.key(name);
      if (!k) { let set = carriedLayers.get(d); if (!set) carriedLayers.set(d, set = new Set(d.items.map(i => i.layer))); if (set.has(name)) k = name; }
      if (!k) throw Error(label + JSON.stringify(name) + " is not a layer.");
      return k;
    }));
    const checkItem = (d, item, n) => { const def = item.def != null ? defs.get(item.def) : null;
      try { A.validate({format: "atrium", version: 1, name: "check", library: def ? [def] : [], documents: [{id: d.id, kind: d.kind, name: "check", grid: d.grid, items: [item], outline: [], notes: []}]}); } catch { throw Error("Operation " + (n + 1) + " (" + ops[n].op + "): " + (item.kind || "object") + " " + item.id + " is not valid on a " + d.kind + " document."); } };
    const ctx = {A, project, where, defs, removed, added, steps, sheets, poses, copyOnWrite, WE, isNew, docFor, found, isolate, drop, sheetOf, placeNew, pose, finishing, labelOf, inKeys, checkItem};
    ops.forEach((op, n) => applySingleOp(ctx, op, n));
    placePoses(ctx);
    for (const d of removed.keys()) drop(d);
    for (const [d, of] of steps) if (A.moveMeanders(d, of.values())) moved?.clear();
    for (const [d, w] of wired) { const kept = new Set(d.items); WE.finish(d, defs, w.moved.filter(i => kept.has(i)), {beforePolys: w.before}); }
    try { if (!copyOnWrite) A.validate(project); } catch (e) { throw Error("The edit would leave the project invalid: " + e.message); }
    return {added, removed: [...removed.values()].reduce((n, s) => n + s.size, 0)};
  }

  // ------------------------------------------------------------------ main-side queries & proposals
  const pickFields = (o, fs) => { if (!Array.isArray(fs) || !fs.length) return o; const r = {};
    for (const f of fs) if (typeof f === "string" && Object.prototype.hasOwnProperty.call(o, f) && o[f] !== undefined) r[f] = o[f];
    return r; };
  const docSummary = d => ({id: d.id, name: d.name, kind: d.kind, grid: d.grid, itemCount: d.items.length});
  function filterItems(S, f = {}, paged = false) {
    const d = S.docOf(f.doc); let list = d.items;
    if (Array.isArray(f.bounds)) { const e = S.indexOf(d), q = f.bounds;
      list = e.spatial ? e.spatial.query(q) : list.filter(i => { const b = e.boxes.get(i); return b && b[0] <= q[2] && b[2] >= q[0] && b[1] <= q[3] && b[3] >= q[1]; }); }
    const layer = d.kind === "pcb" ? WaffleLayers.keyed(f.layer) : f.layer, kinds = f.kinds ? new Set([].concat(f.kinds)) : f.kind ? new Set([f.kind]) : null;
    const ids = f.ids ? new Set(f.ids) : null, where = plain(f.where) ? Object.entries(f.where) : [], filtered = kinds || ids || f.layer != null || f.net != null || where.length;
    const matches = i => (!kinds || kinds.has(i.kind)) && (!ids || ids.has(i.id)) && (layer == null || i.layer === layer) && (f.net == null || i.net === f.net || (i.pinNets && Object.values(i.pinNets).includes(f.net))) && where.every(([k, v]) => i[k] === v);
    const offset = Math.max(0, f.offset | 0), limit = f.limit > 0 ? f.limit : Infinity;
    if (paged) {
      const size = Math.min(MAX_ITEMS, f.limit > 0 ? Math.floor(f.limit) : 50), end = offset + size;
      if (!filtered) return {items: list.slice(offset, end).map(i => pickFields(i, f.fields)), total: list.length, next_offset: end < list.length ? end : null};
      const items = []; let total = 0; for (const i of list) if (matches(i)) { if (total >= offset && total < end) items.push(pickFields(i, f.fields)); total++; }
      return {items, total, next_offset: end < total ? end : null};
    }
    if (filtered) list = list.filter(matches);
    if (offset || limit < list.length) list = list.slice(offset, offset + limit);
    if (list.length > MAX_ITEMS && !f.count) throw Error(list.length + " objects match. Request at most " + MAX_ITEMS + " per call with limit and offset, or narrow the query.");
    return list;
  }
  // The netlist of the compiled design (WaffleHierarchy): one component for each placement of a sheet, on the nets that its
  // place gives it, whether a sheet repeats or two sheets use the same names.
  function buildNetlist(S, o = {}) {
    const A = S.A, p = S.project(), only = o.doc ? S.docOf(o.doc) : null;
    if (only ? only.kind !== "schematic" : !p.documents.some(d => d.kind === "schematic")) throw Error("A netlist needs a schematic sheet.");
    const comps = [], nets = new Map(), ties = globalThis.WaffleNetTies, {instances, byInstance, issues} = globalThis.WaffleHierarchy.compileCached(p, {defs: S.defs(), publish: false});
    const limit = issues.find(i => i.kind === "channelLimit"), channels = Host.get("multichannel");
    if (limit) throw Error(limit.text);
    if (!channels && (instances.some(i => i.suffix) || new Set(instances.map(i => i.doc)).size < instances.length)) throw Error("Load multichannel design before listing the nets of a repeated sheet.");
    for (const inst of instances) {
      const d = inst.doc, {byPin} = byInstance.get(inst.id);
      if (only && d.id !== only.id) continue;
      for (const part of d.items) {
        if (part.kind !== "part") continue;
        const item = channels?.virtual(part, inst, p) || part, ref = item.ref, def = S.defs().get(item.def), pins = (A.geometries(def, "schematic")?.pins || []).filter(pin => !pin.hidden || pin.net);
        const rows = pins.map(pin => {
          const net = byPin.get(item.id + "/" + pin.number) || pin.net || "NC_" + ref + "_" + pin.number;
          (nets.get(net) || nets.set(net, []).get(net)).push(ref + "." + pin.number);
          return {number: String(pin.number), name: pin.name || "", net, ...(typeof pin.fn === "string" && pin.fn ? {fn: pin.fn} : {}), ...(pin.part ? {unit: pin.part} : {})};
        }).sort((a, b) => a.number.localeCompare(b.number, undefined, {numeric: true}));
        comps.push({id: item.id, ref, value: item.value || "", definition: def?.name || "", footprint: A.placedFootprint(S.defs(), item, d)?.name || null, sheet: d.id, ...(inst.suffix ? {channel: inst.suffix.slice(1)} : {}), ...(ties.isTieDef(def, item) ? {tied: ties.groups(def, "schematic")} : {}), pins: rows});
      }
    }
    comps.sort((a, b) => a.ref.localeCompare(b.ref, undefined, {numeric: true}));
    const json = {project: p.name, components: comps, nets: [...nets].map(([name, pins]) => ({name, pins})).sort((a, b) => a.name.localeCompare(b.name))};
    if ((o.format || "json") === "json") return json;
    if (o.format !== "spice") throw Error("Netlist formats are json and spice.");
    const node = n => (/^(0|gnd|agnd|dgnd|pgnd|ground|vss)$/i.test(n) ? "0" : n.replace(/[^A-Za-z0-9_]/g, "_"));
    const val = v => String(v).replace(/\s+/g, "").replace(/[Ωω]|ohms?$/gi, "").replace(/^(\d+)([kKmMuUnNpPgGrR])(\d+)$/, (_, a, u, b) => a + "." + b + (/[rR]/.test(u) ? "" : u)).replace(/µ|μ/g, "u").replace(/([\d.]|[pnumkKMG])[FH]$/, "$1") || "0";
    // The pins in the order SPICE gives a device its nodes, by what they do or their name; null when that does not tell them
    // all, or there are others.
    const byRole = (pins, ord) => { const row = ord.map(n => pins.find(q => q.fn?.toUpperCase() === n) || pins.find(q => q.name.toUpperCase() === n)); return row.every(Boolean) && new Set(row).size === pins.length ? row : null; };
    const lines = ["* " + p.name + " (Waffle netlist)"];
    for (const c of json.components) {
      const k = (c.ref.match(/^[A-Za-z]+/)?.[0] || "X").toUpperCase(), nodes = l => l.map(q => node(q.net)).join(" ");
      if (c.tied) {
        const joined = c.tied.map(list => [...new Set(c.pins.filter(q => list.includes(q.number)).map(q => node(q.net)))]).flatMap(nets => nets.slice(1).map(n => nets[0] + " " + n));
        joined.forEach((l, i) => lines.push("R" + c.ref + (joined.length > 1 ? "_" + (i + 1) : "") + " " + l + " 1u"));
      }
      else if (/^(R|C|L)$/.test(k) && c.pins.length === 2) lines.push(c.ref + " " + nodes(c.pins) + " " + val(c.value));
      else if (k === "D" && byRole(c.pins, ["A", "K"])) lines.push(c.ref + " " + nodes(byRole(c.pins, ["A", "K"])) + " " + (c.value || "D"));
      else if (k === "Q" && byRole(c.pins, ["C", "B", "E"])) lines.push(c.ref + " " + nodes(byRole(c.pins, ["C", "B", "E"])) + " " + (c.value || "Q"));
      else if (k === "Q" && byRole(c.pins, ["D", "G", "S"])) lines.push("M" + c.ref + " " + nodes(byRole(c.pins, ["D", "G", "S", "S"])) + " " + (c.value || "M"));
      else if (k === "D" && c.pins.length === 2 || k === "Q" && c.pins.length === 3) lines.push("* " + c.ref + " " + (c.value || c.definition).replace(/\s+/g, " ") + " left out: its pins do not say which is which. " + c.pins.map(q => q.number + ":" + node(q.net)).join(" "));
      else lines.push((k === "X" ? "" : "X") + c.ref + " " + nodes(c.pins) + " " + (c.value || c.definition || "SUBCKT").replace(/\s+/g, "_") + "  ; pins " + c.pins.map(q => q.number + (q.name ? ":" + q.name : "")).join(" "));
    }
    return {...json, text: lines.join("\n") + "\n.end\n"};
  }
  function simulationGet(S) {
    const s = plain(S.project().simulation) ? S.project().simulation : {}, ms = plain(s.models) ? s.models : {}, pick2 = v => (plain(v) && jsonSafe(v) ? clone(v) : {});
    const list = Object.keys(ms).filter(k => /^[\w.-]{1,80}$/.test(k) && plain(ms[k]) && typeof ms[k].text === "string").slice(0, MAX_MODELS).map(key => { const m = ms[key]; return {key, name: String(m.name || key).slice(0, 200), kind: String(m.kind || "ibis").slice(0, 20), size: m.text.length, sha256: typeof m.sha256 === "string" ? m.sha256.slice(0, 64) : null, added: typeof m.added === "string" ? m.added.slice(0, 40) : null, summary: plain(m.summary) && jsonSafe(m.summary) ? clone(m.summary) : null}; });
    return {version: 1, models: list, assign: pick2(s.assign), settings: pick2(s.settings), benches: Array.isArray(s.benches) ? clone(s.benches) : []};
  }
  const simulationModel = (S, key) => { const ms = (plain(S.project().simulation) ? S.project().simulation : {}).models;
    return typeof key === "string" && own(ms, key) && plain(ms[key]) && typeof ms[key].text === "string" ? {key, name: String(ms[key].name || key).slice(0, 200), kind: String(ms[key].kind || "ibis").slice(0, 20), text: ms[key].text} : null; };
  function pickText(S, o = {}) {
    if (!S.host.pickFile) throw Error("Opening files is unavailable here.");
    const accept = (Array.isArray(o.accept) ? o.accept : []).filter(x => typeof x === "string" && /^\.[\w-]{1,16}$/.test(x)).slice(0, 8), max = Math.min(Number(o.maxBytes) > 0 ? Number(o.maxBytes) : 4194304, 8388608), exts = accept.length ? accept : [".txt"];
    return Promise.resolve(S.ui?.pickFile ? S.ui.pickFile(S.ext, exts) : S.host.pickFile(exts)).then(f => { if (!f) return null; if (!(f.size <= max)) throw Error(String(f.name) + " is larger than " + Math.round(max / 104857.6) / 10 + " MB."); return Promise.resolve(f.text()).then(text => ({name: String(f.name || "").slice(0, 255), size: f.size, text: String(text)})); });
  }
  function runEdit(S, label, fn, touched, scope, planned) {
    const {host, group} = S, previous = group && group.revision === host.revision?.() && host.revision ? group.checkpoint : null;
    let ran = false; const run = () => { fn(); ran = true; }, legacy = previous === true && typeof host.amend === "function";
    S.ownSince();
    const res = legacy ? host.amend(run, label, touched, scope) : host.edit(run, label, touched, {...scope, previous, planned, sending: S.ownSince});
    if (!ran || res === false) return false;
    S.said = res?.notes?.length ? res.notes : null;
    const moved = alone => { S.ownEdits = {gen: (S.ownEdits?.gen ?? 0) + 1, unchanged: S.capture({document: false})}; if (!alone) S.foreignAt = S.ownEdits.gen; };
    const made = alone => { moved(alone); if (!group) return; group.transactions = (group.transactions || 0) + 1;
      if (!legacy && !res?.amended) group.steps = (group.steps || 0) + 1; if (!res?.shown) { group.revision = host.revision?.();
        group.checkpoint = res?.checkpoint || true; } };
    if (!res?.shown) made(true); else S.arriving = res.shown.then(ans => { S.arriving = null; if (ans.unknown) moved(false); else if (ans && !ans.changed) made(ans.alone); return ans; });
    return true;
  }
  function settle(S, proposal, label, {untrusted = false, review = false, valid, rows: preview} = {}) {
    const P = globalThis.WaffleProposal, {ext, options, host, A} = S, perm = ext.permissions;
    if (!P) throw Error("Proposals are unavailable in this build.");
    const source = options.editEpoch?.(), current = valid || S.capture({revision: false}), write = perm?.["write:edits"], prop = perm?.["propose:edits"];
    const ready = () => {
      if (options.alive && !options.alive()) return {applied: 0, cancelled: true};
      S.checkDeadline(); if (!S.editIsCurrent(current)) return {applied: 0, stale: true};
      return source !== options.editEpoch?.() || !S.allowed(E) || write && !perm["write:edits"] || prop && !perm["propose:edits"] ? {applied: 0, revoked: true} : null;
    };
    return then(P.ready(proposal, S.project()), () => S.atRest(() => {
      const denied = ready(); if (denied) return denied;
      const direct = !review && write === true, rows = preview || (options.approve || untrusted || !direct ? P.inspect(proposal, S.project(), options.approve ? 2000 : 0) : undefined);
      if (untrusted) { const sc = P.footprint(proposal);
        P.applyChecked(S.project(), proposal, {validate: A.validate, trial: p => fork(p, sc.project || proposal.ops.some(o => o.target === "document") ? "all" : new Set(sc.documents), sc.library), validateOnly: true}); }
      const decide = options.approve ? options.approve({ext, label: String(label), rows, proposal, review}) : direct, settled = ch => S.atRest(() => apply(ch));
      const apply = ch => {
        if (S.arriving) return S.arriving.then(() => settled(ch));
        if (ch?.revoked || ch?.stale || ch?.cancelled) return {applied: 0, ...ch};
        if (options.alive && !options.alive()) return {applied: 0, cancelled: true};
        if (!ch || Array.isArray(ch) && !ch.length) return !options.approve && (review || S.can("propose:edits")) ? {applied: 0, proposal} : {applied: 0, declined: true};
        const d2 = ready(); if (d2) return d2;
        const select = Array.isArray(ch) ? ch : null; S.said = null;
        const count = P.applyChecked(S.project(), proposal, {select, validate: A.validate, trial: false, edit: (fn, _, t, sc) => runEdit(S, label, fn, t, sc, !!valid)});
        if (count) host.info?.(label + " · " + count + " change" + (count === 1 ? "" : "s"));
        const report = ans => {
          if (!ans || ans.changed) return {applied: 0, ...(ans.changed && valid ? {stale: true} : {blocked: true})};
          if (ans.unknown) return {applied: null, unknown: true, error: ans.error};
          const chosen = select && proposal.ops.some(o => o.target === "item" && o.op !== "set") && select.map(n => proposal.ops[n]).filter(o => o?.target === "item");
          return {applied: count, ...(S.said ? {notes: S.said} : {}), ...(ans.error ? {error: ans.error} : {}), ...(chosen ? {added: chosen.filter(o => o.op === "add").map(o => o.value.id), removed: chosen.filter(o => o.op === "remove").length} : {})};
        };
        return count && S.arriving ? S.arriving.then(report) : report(count);
      };
      return then(decide, settled);
    }));
  }
  function conclude(S, label, {proposal, out}, touched, {mode, current}) {
    if (!proposal) return {applied: 0, ...out};
    if (mode === DRAFT) {
      const text = JSON.stringify(proposal); if (text.length > MAX_DRAFT_BYTES) throw Error("The proposed edit is too large to hold for review. Choose fewer objects.");
      while (S.drafts.size >= 32 || S.draftBytes + text.length > MAX_DRAFT_BYTES) S.forget(S.drafts.keys().next().value);
      const id = S.A.id(), live = S.project(), rows = globalThis.WaffleProposal.inspect(proposal, live, 2000), docs = live.documents.filter(d => touched === "all" || touched.has(d.id));
      const stamp = d => { const v = globalThis.WaffleJournal?.documentVersions?.(d, live); return v && [v.floor, v.items, v.outer, v.pours, v.library, v.project, v.parameters]; };
      const stamps = docs.map(stamp), cur = S.capture({revision: false}), unch = S.host.revision && S.capture({document: false});
      const valid = () => cur() && !S.host.editInProgress?.() && (unch && unch() || S.project() === live && docs.length > 0 && docs.every((d, i) => stamps[i] && globalThis.WaffleProposal.equal(stamps[i], stamp(d))));
      S.drafts.set(id, {proposal, rows, label, valid, epoch: S.options.editEpoch?.(), bytes: text.length}); S.draftBytes += text.length;
      return {handle: id, total: proposal.ops.length, changes: rows.slice(0, 100).map(r => ({label: r.label.slice(0, 512), detail: r.detail.slice(0, 512)})), ...out};
    }
    return then(settle(S, proposal, label, {valid: current}), r => ("added" in out && r.applied === 0 ? {...out, added: [], removed: 0, ...r} : {...out, ...r}));
  }
  function commit(S, label, ops, select, mode, pending, prepared) {
    if (!Array.isArray(ops)) throw Error("Transaction operations must be a list.");
    const live = S.project(), docs = new Set(), ids = new Set(), named = new Set();
    for (const o of ops) { if (o?.op === "add" || o?.op === "document") named.add(o.doc || S.docOf().id); else if (o?.id) ids.add(o.id); }
    for (const prepare of C.prepares("transaction")) {
      if (prepared?.has(prepare)) continue;
      const wait = prepare({project: live, ids, named});
      if (typeof wait === "function") { const req = pending || S.editRequest({mode}), at = S.asked, done = new Set(prepared);
        done.add(prepare);
        return Promise.resolve().then(wait).then(() => S.atRest(() => req.denied() || S.under(at, () => commit(S, label, ops, select, mode, req, done)))); }
    }
    const work = {...live, library: [...live.library], documents: live.documents.map(d => (named.has(d.id) || ids.size && d.items.some(i => ids.has(i.id)) ? (docs.add(d.id), {...d, items: d.items.slice()}) : d))};
    const moved = ops.length <= 32 && ops.every(o => o?.op === "move") && work.documents.every(d => !docs.has(d.id) || d.kind === "pcb") ? new Map() : null;
    const active = S.frontId(), current = select && S.capture({revision: false});
    const made = () => { const out = applyOps(work, ops, active, true, moved), order = moved?.size && new Map(live.documents.map((d, n) => [d.id, n]));
      return {proposal: C.proposal(live, work, {tool: S.ext.id, label, itemPairs: order ? [...moved].sort(([, a], [, b]) => order.get(a.d.id) - order.get(b.d.id) || a.at - b.at) : undefined}), out}; };
    return then(ops.length ? conclude(S, label, made(), docs, {mode}) : {applied: 0, added: [], removed: 0}, res => { if (select && (res.applied || !ops.length) && current() && S.host.documentId?.() === active) S.host.select?.(select.filter(id => typeof id === "string")); return res; });
  }
  function propose(S, edits, o = {}) {
    const L = PROPOSE_LIMITS, req = (ok, m) => { if (!ok) throw Error("proposals.propose: " + m); };
    req(Array.isArray(edits) && edits.length, "expects a non-empty list of edits."); req(edits.length <= L.edits, "at most " + L.edits + " edits per proposal.");
    req(plain(o), "options must be an object.");
    const label = scrubText(o.label || "Proposed changes").slice(0, L.label) || "Proposed changes", live = S.project(), touched = new Set(), seen = new Map(), locs = new Map();
    const wanted = new Set(edits.filter(e => e?.target === "item").map(e => e.id));
    if (wanted.size) for (const d of live.documents) for (const item of d.items) if (wanted.has(item.id)) locs.set(item.id, [d, item]);
    let library = false, total = 0;
    const checked = edits.map((e, n) => {
      const at = "edit " + (n + 1);
      req(plain(e) && !Object.keys(e).some(k => !["target", "id", "path", "value"].includes(k)), at + " must be {target, id?, path, value}.");
      req(Array.isArray(e.path) && e.path.length && e.path.length <= L.depth && !e.path.some(k => typeof k !== "string" || !SAFE_KEY.test(k) || FORBIDDEN_KEYS.has(k)), at + ": path must list 1 to " + L.depth + " field names.");
      req(e.value === undefined || jsonSafe(e.value), at + ": the value must be plain JSON data.");
      const sz = e.value == null ? 0 : JSON.stringify(e.value).length; req(sz <= L.valueChars && (total += sz) <= L.totalChars, at + ": the value is too large.");
      let owner, fields;
      if (e.target === "item") { const [d, item] = locs.get(e.id) || []; req(!!item, at + ": object " + e.id + " does not exist.");
        fields = PROPOSE_FIELDS.item[item.kind]; req(!!fields, at + ": " + item.kind + " objects have no fields an extension can propose.");
        touched.add(d.id); owner = {target: "item", id: item.id}; }
      else if (e.target === "definition") { req(typeof e.id === "string" && !!S.defs().get(e.id), at + ": library definition " + e.id + " does not exist.");
        fields = PROPOSE_FIELDS.definition; library = true; owner = {target: "definition", id: e.id}; }
      else if (e.target === "project") { req(e.id == null, at + ": a project edit has no id."); fields = PROPOSE_FIELDS.project; owner = {target: "project"}; }
      else req(false, at + ": target must be item, definition or project.");
      req(fields.includes(e.path[0]), at + ": " + e.path[0] + " cannot be proposed here (allowed: " + fields.join(", ") + ").");
      const key = owner.target + "/" + (owner.id || "");
      let prev = seen.get(key);
      if (!prev) seen.set(key, prev = {exact: new Map(), ancestors: new Map()});
      let cur = "", hit = null;
      for (let i = 0; i < e.path.length; i++) {
        cur = i ? cur + "\0" + e.path[i] : e.path[i];
        if (prev.exact.has(cur)) { hit = prev.exact.get(cur); break; }
      }
      if (!hit && prev.ancestors.has(cur)) hit = prev.ancestors.get(cur);
      req(!hit, at + " overlaps an earlier edit of " + hit + ".");
      const pathText = e.path.join(".");
      prev.exact.set(cur, pathText);
      for (let i = 0, anc = ""; i < e.path.length - 1; i++) {
        anc = i ? anc + "\0" + e.path[i] : e.path[i];
        if (!prev.ancestors.has(anc)) prev.ancestors.set(anc, pathText);
      }
      return {...owner, path: e.path, value: e.value ?? null};
    });
    const after = fork(live, touched, library), items = new Map(), lib = library ? new Map(after.library.map(d => [d.id, d])) : null;
    for (const k of PROPOSE_FIELDS.project) if (checked.some(c => c.target === "project" && c.path[0] === k) && live[k] !== undefined) after[k] = clone(live[k]);
    for (const d of after.documents) if (touched.has(d.id)) for (const i of d.items) items.set(i.id, i);
    for (const c of checked) {
      let at = c.target === "project" ? after : c.target === "definition" ? lib.get(c.id) : items.get(c.id);
      for (const k of c.path.slice(0, -1)) { if (!Object.prototype.hasOwnProperty.call(at, k) || at[k] == null) { if (c.value === null) { at = null;
          break; } at[k] = {}; } req(plain(at[k]), c.path.join(".") + " goes through a value that is not an object.");
        at = at[k]; }
      if (!at) continue;
      const last = c.path[c.path.length - 1]; if (c.value === null) delete at[last]; else at[last] = clone(c.value);
    }
    try { S.A.validate(after); } catch (e) { req(false, "the change would leave the project invalid: " + e.message); }
    if (!globalThis.WaffleProposal) throw Error("Proposals are unavailable in this build.");
    const {proposal} = globalThis.WaffleProposal.build(live, after, {allowV1: false, tool: S.ext.id, summary: label});
    return proposal ? settle(S, proposal, label, {review: true}) : {applied: 0, unchanged: true};
  }

  // ------------------------------------------------------------------ session, handlers & caller
  function createSession(host, options) {
    const A = globalThis.Waffle, ext = options.extension || {id: "script", permissions: {...SCRIPT_PERMISSIONS}};
    const registry = options.registry || createRegistry(), ui = options.ui || null, group = options.group;
    const can = p => ext.permissions?.[p] === true, project = () => host.project(), revision = () => host.revision?.() ?? 0;
    const allowed = p => (!p ? true : p === E ? !!(ext.permissions?.["propose:edits"] || ext.permissions?.["write:edits"]) : p === U ? !!(can(UP) || can(UC) || can("ui:dialog")) : can(p));
    let defsCache = null, stale = false;
    const defs = () => { if (host.defs) return host.defs(); const lib = project().library;
      if (defsCache?.lib !== lib || defsCache.n !== lib.length) defsCache = {lib, n: lib.length, map: new Map(lib.map(d => [d.id, d]))};
      return defsCache.map; };
    const capture = ({revision: ver = true, document = ver} = {}) => { const live = project(), target = options.target?.(), sess = host.capture?.({revision: ver, object: false}), folder = host.folderProject?.(), doc = host.documentId?.(), rev = !sess && ver && revision();
      return () => (sess ? sess() : project() === live && (!ver || revision() === rev)) && options.target?.() === target && host.folderProject?.() === folder && (!document || host.documentId?.() === doc); };
    const bound = group ? capture({revision: false}) : options.commandCurrent, commandCurrent = bound && (() => { if (!stale && !bound()) stale = true; return !stale; });
    const editIsCurrent = cur => commandCurrent?.() !== false && cur(), checkDeadline = () => { if (options.deadline && Date.now() > options.deadline) throw Error("The script exceeded its time limit."); };
    const checkRead = (cur, perm = R) => { if (perm === R && !can(R)) throw Error(ext.id + " needs the read:project permission.");
      if (options.alive && !options.alive()) throw Error("The request was cancelled."); checkDeadline();
      if (!cur()) throw Error("The design changed while preparing the request."); };
    const waits = new Set(), waiters = [], leaving = () => Error(ext.id + " is stopping."), drain = () => { for (const r of waiters.splice(0)) r(); };
    const gestureEnd = () => { if (!host.afterWorkspaceGesture) return null; let held = true; const end = host.afterWorkspaceGesture(() => { held = false; }); return held ? end : null; };
    const waitGesture = (end, action, onAbort) => {
      if (options.leaving?.()) { end.catch(() => { /* silent: cancelled */ }); return Promise.reject(leaving()); }
      return new Promise((res, rej) => { const entry = {abort() { onAbort?.(); rej(leaving()); }}; waits.add(entry);
        end.then(() => { if (!waits.delete(entry)) return; try { return action(); } finally { if (!waits.size) drain(); } }, err => { if (!waits.delete(entry)) return; onAbort?.(); if (!waits.size) drain(); throw err; }).then(res, rej); });
    };
    const atRest = action => { const end = gestureEnd(); return end ? waitGesture(end, action) : action(); }, indexes = new WeakMap(), drafts = new Map();
    const S = {
      A, host, options, ext, registry, ui, group, can, allowed, project, defs, revision, capture, commandCurrent, editIsCurrent,
      checkDeadline, checkRead, gestureEnd, waitGesture, atRest, leaving, drafts, draftBytes: 0, store: options.storage || new Map(), decorationRate: {at: 0, n: 0},
      ownEdits: null, foreignAt: 0, arriving: null, said: null, asked: null, get stale() { return stale; },
      release: () => { for (const e of [...waits]) { waits.delete(e); e.abort(); } drain(); }, waited: () => (waits.size ? new Promise(r => waiters.push(r)) : undefined),
      frontId: () => (S.asked ? S.asked.front : host.documentId?.()), under(at, fn) { const o = S.asked; S.asked = at; try { return fn(); } finally { S.asked = o; } },
      ownSince() { if (!S.ownEdits?.unchanged()) S.foreignAt = (S.ownEdits = {gen: (S.ownEdits?.gen ?? 0) + 1, unchanged: capture({document: false})}).gen; return S.ownEdits.gen; },
      ownCurrent: since => since >= S.foreignAt && (!!S.arriving || S.ownEdits.unchanged()),
      editRequest({mode, current = capture()} = {}) { const epoch = options.editEpoch?.();
        return {mode, current, epoch, denied() { if (!editIsCurrent(current)) return {applied: 0, stale: true};
          if (epoch !== options.editEpoch?.() || !allowed(E)) return {applied: 0, revoked: true};
          if (options.alive && !options.alive()) return {applied: 0, cancelled: true}; checkDeadline(); }}; },
      docOf(id) { const p = project(); if (id) return documentById(p, id); const d = p.documents.find(x => x.id === S.frontId()) || p.documents[0];
        if (!d) throw Error("Unknown document " + id + "."); return d; },
      board(id) { const d = S.docOf(id); if (d.kind !== "pcb") throw Error("Choose a PCB layout."); return d; },
      find(id) { for (const d of project().documents) { const i = d.items.find(x => x.id === id); if (i) return [d, i]; } return []; },
      indexOf(d) {
        let e = indexes.get(d);
        if (!e || e.rev !== revision() || e.items !== d.items || e.n !== d.items.length) {
          const boxes = new Map(); for (const i of d.items) { const b = A.bounds(A.itemPoints(i, defs().get(i.def), d.kind)), r = (i.width || 0) / 2;
            boxes.set(i, b && r ? [b[0] - r, b[1] - r, b[2] + r, b[3] + r] : b); }
          indexes.set(d, e = {rev: revision(), items: d.items, n: d.items.length, boxes, spatial: globalThis.WaffleSpatial?.create(d.items, i => boxes.get(i))});
        }
        return e;
      },
      forget(id) { const e = drafts.get(id); if (e) { S.draftBytes -= e.bytes; drafts.delete(id); } return !!e; },
      usable: m => { const c = C.find(m); return !!c && (!!globalThis[c.engine] || !!globalThis.WaffleLazy?.modules?.().includes(c.engine)); },
      ask(method, args, id, {request, draft} = {}) {
        const call = C.find(method), feat = Object.keys(FEATURES).find(k => FEATURES[k] === method) || method;
        if (!call || !globalThis[call.engine] && !globalThis.WaffleLazy?.need) throw Error("The " + feat + " feature is unavailable in this build.");
        const cur = !request && capture({document: false}), sig = S.asked?.signal, go = f => request?.denied() || (request || checkRead(cur), f());
        const design = () => { const p = project(); return {project: p, defs: defs(), doc: id ? documentById(p, id) : null}; };
        return then(globalThis[call.engine] || globalThis.WaffleLazy.need(call.engine), () => atRest(() => go(() =>
          then(call.ready?.(globalThis[call.engine], design(), args), () => atRest(() => go(() => {
            const input = {document: id, options: args, tool: ext.id, draft};
            if (call.lookup) return C.compute(method, input, design());
            if (options.engines) return options.engines(method, input, sig).catch(error => atRest(() => go(() => { throw error; })));
            return globalThis.WaffleJobs.runNow("api." + method, {...input, project: project(), defs: defs()});
          }))))));
      },
      planned(method, o, mode) {
        const call = C.find(method), req = S.editRequest({mode, current: capture({document: false})}), id = call?.whole ? null : S.board(o.doc).id;
        return then(S.ask(method, id ? {...o, doc: id} : o, id, {request: req, draft: mode === DRAFT}), made => atRest(() => {
          const denied = req.denied(); if (denied || !("proposal" in made)) return denied || made;
          const finish = () => conclude(S, call.label, made, id ? new Set([id]) : "all", req);
          return made.shown ? Promise.resolve().then(finish).finally(call.show(globalThis[call.engine], {defs: defs(), doc: S.docOf(id)}, made.shown)) : finish();
        }));
      },
      aiPlan(method, opts) { const o = {...opts, doc: S.board(opts.doc).id}; return o.dryRun ? S.planned(method, o) : Promise.resolve().then(() => S.planned(method, o)); }
    };
    return S;
  }

  function execCommand(S, id, args = []) {
    const ns = C.commandNamespace(id); if (ns?.execute) return ns.execute(id, args, {ext: S.ext, can: S.can, allowed: S.allowed, atRest: S.atRest});
    if (id.startsWith("butter.")) throw Error(!S.can(R) ? S.ext.id + " needs read:project permission for Butter commands." : "This Butter command is unavailable.");
    if (id.startsWith("waffle.") || id.startsWith("atrium.")) {
      const name = id.slice(7); if (!BUILTIN.includes(name)) throw Error("Unknown command " + id + ".");
      if (!S.options.trusted && !VIEW_COMMANDS.has(name)) throw Error(id + " is not available to extensions.");
      if (!S.host.runAction) throw Error("Editor commands are unavailable in headless mode.");
      S.host.runAction(name, ...args); return true;
    }
    const c = S.registry.commands.get(id);
    if (c?.handler) {
      if (!S.options.trusted && c.owner !== S.ext.id) throw Error("Extensions can only run their own commands (" + id + " belongs to " + (c.owner || "no extension") + ").");
      return c.handler(...args);
    }
    if (S.options.dispatch) return S.options.dispatch(id, args);
    throw Error("Unknown command " + id + ".");
  }
  function decorateDoc(S, doc, items) {
    const now = Date.now(), r = S.decorationRate; if (now - r.at > 1000) { r.at = now; r.n = 0; }
    if (++r.n > DECORATION_LIMITS.callsPerSecond) throw Error("ui.decorations.set: at most " + DECORATION_LIMITS.callsPerSecond + " calls per second.");
    const d = S.docOf(doc ?? undefined), list = cleanDecorations(items); if (S.ui?.decorate) S.ui.decorate(S.ext, d.id, list);
    return {document: d.id, count: list.length};
  }
  function listNets(S, o = {}) {
    const d = S.docOf(o.doc); if (d.kind !== "pcb") return S.A.connectivity(d, S.defs()).nets.map(n => ({name: n.name, pins: n.pins, wires: n.wires, conflict: n.conflict}));
    const counts = new Map(), add = n => { if (n) counts.set(n, (counts.get(n) || 0) + 1); };
    for (const i of d.items) { add(i.net); if (i.pinNets) for (const n of Object.values(i.pinNets)) add(n); }
    return [...counts].sort((a, b) => a[0].localeCompare(b[0])).map(([name, objects]) => ({name, objects}));
  }
  function netItems(S, name, o = {}) {
    const d = S.docOf(o.doc); if (d.kind === "pcb") return filterItems(S, {doc: d.id, net: name, fields: o.fields}).map(i => pickFields(i, o.fields));
    const c = S.A.connectivity(d, S.defs()), ids = new Set();
    for (const [k, n] of c.byPin) if (n === name) ids.add(k.split("/")[0]);
    for (const [k, n] of c.byWire) if (n === name) ids.add(k);
    for (const [k, n] of c.byTag) if (n === name) ids.add(k);
    return d.items.filter(i => ids.has(i.id)).map(i => pickFields(i, o.fields));
  }
  function buildHandlers(S) {
    const {A, host, options, ext, registry, ui, can, allowed, project, defs, revision, docOf, board, find, store, ask, planned, aiPlan} = S;
    const handlers = {
      "project.info": [R, () => { const p = project(); return {name: p.name, units: A.units.normal(p.units), apiVersion: VERSION, revision: revision(), activeDocument: docOf().id, documents: p.documents.map(docSummary), libraryCount: p.library.length, extensions: (p.extensions || []).length}; }],
      "documents.list": [R, () => project().documents.map(docSummary)], "documents.active": [R, () => { const d = docOf(); return {...docSummary(d), outline: d.outline}; }],
      "documents.get": [R, (id, o = {}) => { const d = docOf(id); return {...docSummary(d), outline: d.outline, notes: d.notes, ...(o.items ? {items: filterItems(S, {...o, doc: d.id}).map(i => pickFields(i, o.fields))} : {})}; }],
      "documents.activate": [U, id => { const d = docOf(id); if (!host.activate) throw Error("Switching documents is unavailable here."); host.activate(d.id); return true; }],
      "items.page": [R, f => filterItems(S, f, true)], "items.list": [R, f => filterItems(S, f).map(i => pickFields(i, f?.fields))], "items.count": [R, f => filterItems(S, {...f, offset: 0, limit: 0, count: true}).length],
      "items.get": [R, (id, o = {}) => { const [d, i] = find(id); return i ? {...pickFields(i, o.fields), document: d.id} : null; }],
      "defs.list": [R, (o = {}) => project().library.map(d => (o.fields ? pickFields(d, o.fields) : {id: d.id, name: d.name, prefix: d.prefix, value: d.value, category: d.category, symbol: !!d.symbol, footprint: d.footprint?.name || (d.footprint ? d.name : null)}))],
      "defs.get": [R, id => defs().get(id) || null], "parts.list": [R, f => filterItems(S, {...f, kind: "part", kinds: null}).map(i => pickFields(i, f?.fields))],
      "parts.pins": [R, id => { const [d, i] = find(id); if (!i || i.kind !== "part") throw Error("Expected a component id."); return pinRows(d, i, defs().get(i.def)); }],
      "nets.list": [R, (o = {}) => listNets(S, o)], "nets.items": [R, (name, o = {}) => netItems(S, name, o)],
      "selection.get": [R, () => [...(host.selection?.() || [])]], "selection.items": [R, (o = {}) => { const ids = new Set(host.selection?.() || []); return docOf().items.filter(i => ids.has(i.id)).map(i => pickFields(i, o.fields)); }],
      "selection.set": [U, ids => { if (!Array.isArray(ids)) throw Error("selection.set expects a list of ids."); host.select?.(ids.filter(id => typeof id === "string")); return true; }],
      "layers.list": [R, (o = {}) => { const d = docOf(o.doc); if (d.kind !== "pcb") return {copper: [], other: []}; const copper = (options.routingLayers || host.routingLayers || Host.get("routingLayers"))?.(d, defs()) || [...new Set(["Top", ...d.items.map(i => i.layer).filter(l => /^(Top|Bottom|Inner \d+)$/.test(l || "")), "Bottom"])]; return {copper, other: [...new Set(d.items.map(i => i.layer).filter(l => l && !copper.includes(l)))].sort()}; }],
      "units.get": [N, () => A.units.normal(host.units?.() ?? project().units)],
      "query.spatial": [R, (bounds, o = {}) => { if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)) throw Error("query.spatial expects [x0, y0, x1, y1] in mm."); return filterItems(S, {...o, bounds}).map(i => pickFields(i, o.fields)); }],
      "query.connectivity": [R, (o = {}) => { const d = docOf(o.doc); if (d.kind === "pcb") return ask("query.connectivity", o, d.id); const c = A.connectivity(d, defs()); return {nets: c.nets, byPin: Object.fromEntries(c.byPin), byWire: Object.fromEntries(c.byWire), byTag: Object.fromEntries(c.byTag)}; }],
      "rules.query": [R, (type, o = {}) => ask("rules.query", {type, where: o}, board(o.doc).id)], "rules.get": [R, (o = {}) => { const d = docOf(o.doc), re = Host.get("rulesEngine"); return re?.stored(d, project()) || re?.defaults() || null; }],
      "transaction.commit": [E, (label, ops, select, mode, pending, prepared) => commit(S, label, ops, select, mode, pending, prepared)],
      "proposals.draft": [E, (action, o = {}) => { if (!can(R)) throw Error("Drafting a preview needs read:project."); if (action === "transaction") { if (!Array.isArray(o.ops)) throw Error("A transaction draft needs operations."); return commit(S, String(o.label || "Proposed edit"), o.ops.map(op => (op?.op === "add" && op.item && !op.item.id ? {...op, item: {...op.item, id: A.id()}} : op)), null, DRAFT); } if (!C.find(action)?.plan) throw Error("Unknown proposal planner."); return planned(action, {...o, dryRun: false}, DRAFT); }],
      "proposals.review": [E, id => { const d = S.drafts.get(id); if (!d) return {applied: 0, stale: true}; S.forget(id); return !can(R) || d.epoch !== options.editEpoch?.() ? {applied: 0, revoked: true} : settle(S, d.proposal, d.label, {review: true, valid: d.valid, rows: d.rows}); }],
      "proposals.discard": [N, id => S.forget(id)], "proposals.propose": [E, (edits, o = {}) => propose(S, edits, o)], "proposals.fields": [N, () => clone(PROPOSE_FIELDS)],
      "proposals.submit": [E, (proposal, label = "Proposal") => { if (!allowed(E)) throw Error(ext.id + " needs the propose:edits or write:edits permission to submit proposals."); if (!plain(proposal) || !jsonSafe(proposal)) throw Error("A proposal must be plain JSON data."); if (proposal.version !== 2) throw Error("Submit version 2 proposals."); return settle(S, JSON.parse(JSON.stringify(proposal)), String(label), {untrusted: true}); }],
      "motion.inspect": [MR, (action, args = {}) => (async () => { if (!options.inspectMotion) throw Error("Motion diagnostics need an interactive editor."); const r = await options.inspectMotion(action, args); if (!can(MR) || options.alive?.() === false) throw Error("The motion grant is no longer active."); return r; })()],
      "commands.register": [UC, (id, meta = {}) => { const problem = reservedCommandReason(id, ext.id, options.keymapCommand ?? Host.get("keymapCommand")); if (problem) throw Error(problem); const prior = registry.commands.get(id); if (prior && prior.owner !== ext.id) throw Error("Command " + id + " belongs to " + prior.owner + "."); registry.commands.set(id, {...prior, id, owner: ext.id, title: String(meta?.title || prior?.title || id), when: meta?.when ?? prior?.when ?? "", handler: options.localCommands?.get(id) || null}); registry.emit("commandsChanged", id); return true; }],
      "commands.unregister": [N, id => { if (registry.commands.get(id)?.owner === ext.id) registry.commands.delete(id); return true; }], "commands.execute": [UC, (id, args = []) => execCommand(S, id, args)],
      "events.subscribe": [N, name => { if (!["panelShown", "panelHidden", "settingsChanged"].includes(String(name)) && !can(R)) throw Error(ext.id + " needs the read:project permission for design events."); options.subscribe?.(String(name)); return true; }],
      "commands.list": [N, () => [...BUILTIN.map(b => ({id: "waffle." + b, title: b, owner: "waffle"})), ...C.commandNamespaces().flatMap(ns => ns.list?.({ext, can, allowed}) || []), ...[...registry.commands.values()].map(c => ({id: c.id, title: c.title, owner: c.owner}))]],
      "ui.showMessage": [U, (text, o = {}) => { const t = String(text); if (ui) ui.message(ext, t, o); else host.info?.(t); return true; }],
      "ui.setStatus": [UC, (id, item) => (ui ? ui.status(ext, String(id), item) : true)], "ui.clearStatus": [UC, id => (ui ? ui.status(ext, String(id), null) : true)],
      "ui.registerPanel": [UP, (id, o = {}) => (ui ? ui.panel(ext, String(id), o) : true)], "ui.setPanel": [UP, (id, view) => (ui ? ui.render(ext, String(id), view) : true)],
      "ui.showPanel": [UP, id => (ui ? ui.show(ext, String(id), true) : true)], "ui.closePanel": [UP, id => (ui ? ui.show(ext, String(id), false) : true)],
      "ui.addMenuItem": [UC, item => (ui ? ui.menu(ext, item) : true)], "ui.addActiveBarButton": [UC, item => (ui ? ui.menu(ext, {...item, menu: "activeBar"}) : true)],
      "ui.showInputBox": [U, (o = {}) => (ui ? ui.input(ext, o) : o.value ?? null)], "ui.showQuickPick": [U, (items, o = {}) => (ui ? ui.pick(ext, items, o) : null)],
      "ui.confirm": [U, (text, o = {}) => (ui ? ui.confirm(ext, String(text), o) : false)], "ui.locate": [U, id => { host.locate?.(id); return true; }],
      "ui.decorations.set": [UD, (doc, items) => decorateDoc(S, doc, items)], "ui.decorations.clear": [UD, doc => { const id = doc == null ? null : docOf(doc).id; if (ui?.decorate) ui.decorate(ext, id, null); return true; }],
      "storage.get": [N, key => store.get(String(key)) ?? null], "storage.delete": [N, key => { store.delete(String(key)); return true; }], "storage.keys": [N, () => [...store.keys()]],
      "storage.set": [N, (key, value) => { if (!jsonSafe(value) || JSON.stringify(value).length > 262144) throw Error("Storage values must be JSON data under 256 KB."); store.set(String(key), clone(value)); return true; }],
      "settings.get": [N, key => { const s = options.settings?.() || {}; return key == null ? s : s[key] ?? null; }],
      "files.export": [F, (name, text) => { if (!host.exportFile) throw Error("Exporting files is unavailable here."); if (typeof name !== "string") throw Error("files.export expects a file name and text or bytes."); return host.exportFile(name, typeof text === "string" ? text : cleanBinaryPayload(text, "files.export payload")); }],
      "slides.list": [R, (o = {}) => { if (o != null && !plain(o)) throw Error("slides.list expects an options object."); if (o?.ids != null && (!Array.isArray(o.ids) || o.ids.some(id => typeof id !== "string"))) throw Error("slides.list: ids must be an array of slide ids."); const p = project(); if (!p.slides?.length) return {projectId: p.id ?? null, projectName: p.name ?? "Waffle", slides: []}; throw Error("Slides support is unavailable in this build."); }],
      "slides.render": [R, (id, o = {}) => { throw Error("Slide rendering is unavailable in this build."); }],
      "netlist": [R, (o = {}) => buildNetlist(S, o)], "files.pickText": [U, (o = {}) => pickText(S, o)],
      "simulation.get": [R, () => simulationGet(S)], "simulation.model": [R, key => simulationModel(S, key)],
      "simulation.channel": [R, (net, o = {}) => { if (typeof net !== "string" || !net) throw Error("simulation.channel expects a net name."); return ask("simulation.channel", {...o, net}, board(o.doc).id); }],
      "simulation.fieldSolve": [R, (geom, o = {}) => { throw Error("The field solver is unavailable in this build."); }],
      "jobs.run": [N, (id, args = null) => { if (!options.job) throw Error("Only an extension can run the jobs it declares."); return options.job(String(id), args); }],
      "assets.read": [N, path => { if (!options.assets) throw Error("This context has no bundled assets."); return options.assets(String(path)); }],
      "external.tools": [X, () => (options.external ? options.external.tools(ext) : {available: false, reason: EXTERNAL_UNAVAILABLE, tools: []})],
      "external.run": [X, (tool, o = {}) => { const run = cleanExternalRun(tool, o); if (!options.external) throw Error(EXTERNAL_UNAVAILABLE); return options.external.run(ext, run); }],
      "external.cancel": [X, runId => (options.external ? options.external.cancel(ext, String(runId ?? "")) : false)],
      "external.configure": [X, tool => { if (!options.external) throw Error(EXTERNAL_UNAVAILABLE); return options.external.configure(ext, String(tool ?? "")); }],
      "features.list": [N, () => Object.keys(FEATURES).filter(k => S.usable(FEATURES[k]))],
      "bom": [R, (settings = {}) => ask("bom", settings)], "drc": [R, (o = {}) => ask("drc", o, board(o.doc).id)], "erc": [R, (o = {}) => ask("erc", o)],
      "annotate.plan": [R, (o = {}) => ask("annotate.plan", o)], "annotate.apply": [E, (o = {}) => planned("annotate.apply", o)],
      "pour": [E, (o = {}) => planned("pour", o)], "route": [E, (o = {}) => planned("route", o)], "fanout": [E, (o = {}) => planned("fanout", o)],
      "autoplace": [E, (o = {}) => aiPlan("autoplace", o)], "routePlan": [E, (o = {}) => aiPlan("routePlan", o)], "planes": [E, (o = {}) => aiPlan("planes", o)],
      "length": [R, (o = {}) => ask("length", o, board(o.doc).id)], "stackup": [R, (o = {}) => ask("stackup", o, board(o.doc).id)],
      "outputs.build": [R, (o = {}) => ask("outputs.build", o, board(o.doc).id)], "outputs.gerber": [R, (o = {}) => ask("outputs.gerber", o, board(o.doc).id)], "outputs.drill": [R, (o = {}) => ask("outputs.drill", o, board(o.doc).id)]
    };
    return handlers;
  }

  function buildCaller(S, handlers) {
    const {A, host, options, ext, allowed, project, defs, docOf, board, revision, capture, atRest, checkRead, checkDeadline, gestureEnd, waitGesture, leaving} = S;
    const folderOf = p => (project() === p ? host.folderProject?.() : null);
    const needModules = async names => { if (typeof options.needModules === "function") return options.needModules(names);
      const miss = names.filter(n => !globalThis[n]); if (miss.length && typeof globalThis.WaffleLazy?.need === "function") await globalThis.WaffleLazy.need(miss); };
    const methodCtx = Object.freeze({apiToken: Object.freeze({}), project, defs, docOf, board, revision, capture, atRest, checkRead, folderOf, documentRefs: () => host.documentRefs?.() ?? project().documents, canNeedModules: () => typeof options.needModules === "function" || typeof globalThis.WaffleLazy?.need === "function", needModules, cleanBinaryPayload, plain, jsonSafe, clone});
    const resolveHandler = m => { if (typeof m !== "string") return null; const sp = C.method(m);
      if (sp) return [sp.permission ?? null, (...a) => sp.run(methodCtx, ...a), !!sp.onDemand];
      return Object.prototype.hasOwnProperty.call(handlers, m) ? [handlers[m][0], handlers[m][1], READS_ON_DEMAND.has(m)] : null; };
    const assertAllowed = m => { const h = resolveHandler(m); if (!h) throw Error("Unknown API method " + m + ".");
      if (!allowed(h[0])) throw Error(ext.id + " needs the " + (h[0] === E ? "propose:edits or write:edits" : h[0] === U ? "ui:panel or ui:command" : h[0]) + " permission for " + m + "."); };
    let open = null, place = null, queued = 0;
    const txReq = () => { if (!open) open = {current: capture({revision: false, document: true}), tokens: new Map()};
      const {current} = open, since = S.ownSince(); return S.editRequest({current: () => current() && S.ownCurrent(since)}); };
    const takeTx = t => { const r = open?.tokens.get(t); open?.tokens.delete(t); return r; };
    const commitDenied = (req, m) => { const d = req.denied(); if (d?.revoked && req.epoch === options.editEpoch?.()) assertAllowed(m); return d; };
    const observe = () => { S.commandCurrent?.(); if (open && !open.current()) open = null; };
    function answer(method, args, inProcess, signal = null) {
      if (method === "transaction.begin") { checkDeadline(); const t = A.id(), r = txReq(); open.tokens.set(t, r); return t; }
      if (method === "transaction.discard") return !!takeTx(args[0]);
      let tx;
      if (method === "transaction.commit") { const l = Array.isArray(args) ? args : [args];
        tx = l.length > 3 ? takeTx(l[3]) : txReq(); if (!tx) return {applied: 0, stale: true};
        args = [...l.slice(0, 3), undefined, tx]; }
      const h = resolveHandler(method); if (!h) throw Error("Unknown API method " + method + ".");
      checkDeadline(); const [perm, fn, onDemand] = h;
      if (method === "proposals.review" && !allowed(perm)) { S.forget(args[0]); return {applied: 0, revoked: true}; }
      const denied = tx && commitDenied(tx, method); if (denied) return denied;
      assertAllowed(method);
      if (S.stale && perm !== R && !OWN.has(method)) return perm === E ? {applied: 0, stale: true} : false;
      const at = {front: host.documentId?.(), signal}, run = () => S.under(at, () => fn(...(Array.isArray(args) ? args : [args])));
      const reads = perm === R, activate = method === "documents.activate", current = (reads || activate) && capture({document: activate || READS_FRONT.has(method)});
      const folder = (reads || perm === E || activate) && !onDemand && folderOf(project());
      const waiting = folder && !folder.completeFor("extension") ? folder.requireClosure({purpose: "extension"}) : perm === E && S.arriving;
      const edit = waiting && perm === E && !tx && txReq();
      const value = waiting ? waiting.then(() => atRest(() => (tx ? commitDenied(tx, method) || run() : (assertAllowed(method), edit ? edit.denied() || run() : (checkRead(current, perm), run()))))) : run();
      if (!inProcess && !reads) return value;
      return value && typeof value.then === "function" ? value.then(res => { if (reads) checkRead(current); return inProcess ? clone(res) : res; }) : (inProcess ? clone(value) : value);
    }
    function call(method, args = [], inProcess = true, signal = null) {
      observe();
      if (OWN.has(method) || method === "transaction.discard" || options.press) return answer(method, args, inProcess, signal);
      const end = gestureEnd(); if (!end) return answer(method, args, inProcess, signal);
      if (options.leaving?.()) { end.catch(() => { /* silent: cancelled */ }); return Promise.reject(leaving()); }
      const perm = resolveHandler(method)?.[0] ?? null, here = () => capture({revision: false, document: true});
      if (!queued++) place = here();
      const asked = () => place(), edit = perm === E && S.editRequest({current: asked});
      return waitGesture(end, () => {
        queued--; let advanced = false;
        try {
          observe(); if (method === "proposals.review" && !allowed(E)) { S.forget(args[0]); return {applied: 0, revoked: true}; }
          const denied = edit && commitDenied(edit, method); if (denied) return denied;
          if (!edit) checkRead(asked, perm);
          advanced = true; return answer(method, args, true, signal);
        } finally { place = queued ? (advanced ? here() : place) : null; }
      }, () => { if (!--queued) place = null; });
    }
    return {call, assertAllowed, permissionOf: method => resolveHandler(method)?.[0] ?? null};
  }

  function create(host, options = {}) {
    const S = createSession(host, options), handlers = buildHandlers(S), {call, assertAllowed, permissionOf} = buildCaller(S, handlers);
    const env = {newId: S.A.id, commands: options.localCommands || new Map(), listeners: new Map(), log: (l, a) => (options.log ? options.log(l, a) : globalThis.console?.log?.(...a)),
      subscribe: n => { call("events.subscribe", [n]); return S.registry.on(n, p => { for (const fn of env.listeners.get(n) || []) fn(clone(p)); }); }};
    if (!options.localCommands) options.localCommands = env.commands;
    return {api: facade((m, a) => call(m, a, true), env), call, commandCurrent: S.commandCurrent, assertAllowed, permissionOf, registry: S.registry, handlers, env, release: S.release, waited: S.waited};
  }
  function headless(project, options = {}) {
    const A = globalThis.Waffle;
    let p = A.validate(typeof project === "string" ? JSON.parse(project) : project), rev = 0, selection = [...(options.selection || [])], readOnly = false;
    let current = (options.documentId ? documentById(p, options.documentId) : p.documents.find(d => d.kind === "pcb") || p.documents[0]).id;
    const steps = [], notes = [], keeper = globalThis.WaffleHeadlessKeeper.inPlace(p, (was, now) => (globalThis.WaffleProposal ? globalThis.WaffleProposal.changedDocuments(was, now) : []));
    function step(fn, touched, scope, done) {
      A.locks.begin(); let was;
      const made = globalThis.WaffleCommit.run(keeper, fn, {touched, record(_, work) { ({was} = work.state); }, doc: documentById(p, current), documents: scope?.documents?.length ? scope.documents : [current], scoped: !!scope, items: scope?.items});
      if (made.refused) { if (made.refused.code === "revision") readOnly = true; host.info(made.refused.reason); return false; }
      rev++; done(); const told = globalThis.WaffleHeadlessKeeper.notes(was, made); notes.push(...told); return {notes: told};
    }
    const host = {project: () => p, documentId: () => current, revision: () => rev, selection: () => selection, select: ids => { selection = [...ids]; }, activate: id => { current = id; },
      edit: (fn, label = "Edit", touched, scope) => step(fn, touched, scope, () => steps.push(label)), amend: (fn, label = "Edit", touched, scope) => step(fn, touched, scope, () => { steps[steps.length - 1] += " + " + label; }),
      info: options.info || (() => {}), units: () => p.units};
    return {...create(host, options), host, steps, notes, get project() { return p; }, get readOnly() { return readOnly; }};
  }
  function describe() {
    const probe = create({project: () => Waffle.project("x"), documentId: () => null, edit: f => f()}), table = new Map(Object.entries(probe.handlers).map(([m, [p]]) => [m, p || "none"]));
    for (const [m, spec] of C.methods()) table.set(m, spec.permission || "none");
    return [...table.entries()].map(([method, permission]) => ({method, permission}));
  }
  return Object.freeze({VERSION, BUILTIN, PERMISSIONS, isManifestPermission, isNetworkPermission, describePermission, reservedCommandReason, SCRIPT_PERMISSIONS, VIEW_COMMANDS, MAX_ITEMS, PROPOSE_FIELDS, PROPOSE_LIMITS, DECORATION_LIMITS, EXTERNAL_LIMITS, cleanExternalRun, cleanBinaryPayload, facade, create, createRegistry, headless, applyOps, describe, toPlain});
})();
