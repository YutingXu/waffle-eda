"use strict";
// Live-Editor MCP / Agent Bridge Foundation (DOM-free, headless-safe).
// Single owner of live MCP tool metadata, permission gating, @mention/#query tokens,
// live analysis & offline datasheet tool dispatch, render_artifact events,
// WaffleProjectSession guards, canvas_highlight events, and revision-guarded WaffleProposal v2.
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
if (!globalThis.WaffleRevisionRecord && typeof require === "function") require("../../kernel/records/revision-record.js");
if (!globalThis.WaffleProjectSession && typeof require === "function") require("../../kernel/runtime/project-session.js");
if (!globalThis.WaffleProposal && typeof require === "function") require("../../kernel/transactions/proposal.js");
if (!globalThis.WaffleAgentArtifact && typeof require === "function") require("./agent-artifact.js");
globalThis.WaffleAgentBridge = (() => {
  const G = globalThis;
  const PROTOCOL_VERSION = "2025-03-26";
  const MAX_ROWS = 64, MAX_COORD = 1e6, MAX_DATASHEET_BYTES = 32 * 1024;
  const MAX_SNIP_BYTES = 1_500_000, MAX_ARTIFACTS_PER_TURN = 6;
  const MAX_PDN_CELLS = 200_000, MAX_THERMAL_NODES = 100_000, MAX_THERMAL_PARTS = 100;
  const FULL_REGION = [0, 0, 1e6, 1e6];
  const ALLOWED_SPICE_ANALYSES = new Set(["op", "dc", "ac", "tran"]);
  const ALLOWED_SPICE_ENGINES = new Set(["builtin", "ngspice-wasm"]);
  const ALLOWED_SPICE_NUMERIC = new Set(["stop", "step", "fstart", "fstop", "points", "vstart", "vstop", "vstep", "temp"]);
  const FIELD_KINDS = Object.freeze({
    ref: new Set(["part"]),
    value: new Set(["part"]),
    angle: new Set(["part", "pad", "text", "label", "netlabel", "power", "port"]),
    x: new Set(["part", "via", "pad", "junction", "text", "label", "netlabel", "power", "port"]),
    y: new Set(["part", "via", "pad", "junction", "text", "label", "netlabel", "power", "port"]),
    width: new Set(["track", "wire", "arc", "graphic"]),
    net: new Set(["track", "via", "pad", "wire", "polygon", "region", "fill", "netlabel", "power"]),
    layer: new Set(["track", "pad", "polygon", "region", "fill", "graphic", "text", "arc"])
  });
  const QUERY_PRESETS = Object.freeze([
    {token: "#IsPart", detail: "All components on active document"},
    {token: "#IsTrack", detail: "All routed copper tracks"},
    {token: "#IsVia", detail: "All vias"},
    {token: "#IsPad", detail: "All pads"},
    {token: "#IsPolygon", detail: "All copper polygon pours"},
    {token: "#InNet('GND')", detail: "Objects belonging to a named net"},
    {token: "#OnLayer('F.Cu')", detail: "Objects on Top copper layer"},
    {token: "#Locked", detail: "Locked objects"}
  ]);
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const deepClone = v => G.Waffle?.clone ? G.Waffle.clone(v) : JSON.parse(JSON.stringify(v));
  const rpcErr = (message, rpcCode, code) => Object.assign(Error(message), {rpcCode, code});
  const rpcOk = (id, result) => ({jsonrpc: "2.0", id: id ?? null, result});
  const reportError = (id, code, message, data) => ({jsonrpc: "2.0", id: id ?? null, error: {code, message, ...(data ? {data} : {})}});
  const itemNet = item => item.net || (G.Waffle?.netTagName ? G.Waffle.netTagName(item) : "");
  const docOrder = (project, doc) => doc ? [doc, ...(project?.documents || []).filter(d => d !== doc)] : (project?.documents || []);
  const clampLimit = v => Math.max(1, Math.min(MAX_ROWS, Number.isFinite(v) ? Math.floor(v) : MAX_ROWS));
  const clampBudget = (v, cap) => Number.isFinite(v) && v > 0 ? Math.min(cap, Math.floor(v)) : undefined;

  function truncateBytes(str, max = MAX_DATASHEET_BYTES) {
    const s = String(str || "");
    if (s.length * 3 <= max) return {text: s, truncated: false};
    let bytes = 0, i = 0;
    while (i < s.length) {
      const c = s.charCodeAt(i);
      const step = c < 0x80 ? 1 : c < 0x800 ? 2 : (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length ? 4 : 3);
      if (bytes + step > max) break;
      bytes += step;
      i += step === 4 ? 2 : 1;
    }
    return {text: s.slice(0, i), truncated: i < s.length};
  }

  const TOOLS = Object.freeze([
    {name: "get_context", readOnly: true, description: "Return active project, document, revision, trust mode and selection summary.",
      inputSchema: {type: "object", properties: {}, additionalProperties: false}},
    {name: "get_selection", readOnly: true, description: "Return the currently selected items in the active document.",
      inputSchema: {type: "object", properties: {}, additionalProperties: false}},
    {name: "inspect_component", readOnly: true, description: "Inspect a component by id or designator and highlight it on the canvas.",
      inputSchema: {type: "object", properties: {component_id: {type: "string"}, document_id: {type: "string"}}, required: ["component_id"], additionalProperties: false}},
    {name: "inspect_net", readOnly: true, description: "Inspect objects connected to a net and highlight the net on the canvas.",
      inputSchema: {type: "object", properties: {net: {type: "string"}, document_id: {type: "string"}}, required: ["net"], additionalProperties: false}},
    {name: "query", readOnly: true, description: "Search items in the active document by kind, ref, value, net, layer, text, or DQL expression.",
      inputSchema: {type: "object", properties: {expression: {type: "string"}, kind: {type: "string"}, net: {type: "string"}, ref: {type: "string"}, layer: {type: "string"}, text: {type: "string"}, limit: {type: "number"}, document_id: {type: "string"}}, additionalProperties: false}},
    {name: "list_findings", readOnly: true, description: "List active ERC/DRC/DFM findings for the active document.",
      inputSchema: {type: "object", properties: {severity: {type: "string"}, limit: {type: "number"}}, additionalProperties: false}},
    {name: "run_drc", readOnly: true, description: "Run live PCB Design Rule Check on the active board.",
      inputSchema: {type: "object", properties: {document_id: {type: "string"}, types: {type: "array", items: {type: "string"}}, limit: {type: "number"}}, additionalProperties: false}},
    {name: "run_erc", readOnly: true, description: "Run live Electrical Rules Check across project schematics.",
      inputSchema: {type: "object", properties: {limit: {type: "number"}}, additionalProperties: false}},
    {name: "si_analysis", readOnly: true, description: "Run Signal Integrity impedance, return-path, crosstalk and diff-pair analysis on the board.",
      inputSchema: {type: "object", properties: {document_id: {type: "string"}, nets: {type: "array", items: {type: "string"}}, failing_only: {type: "boolean"}, detail: {type: "boolean"}, rise_time_ns: {type: "number"}, target: {type: "number"}, diff_target: {type: "number"}}, additionalProperties: false}},
    {name: "pdn_analyze", readOnly: true, description: "Run PDN DC IR drop and AC impedance analysis on the board.",
      inputSchema: {type: "object", properties: {document_id: {type: "string"}, temperature: {type: "number"}, max_cells: {type: "number"}, setups: {type: "array"}}, additionalProperties: false}},
    {name: "thermal_analyze", readOnly: true, description: "Run steady-state PCB thermal rise and junction temperature analysis on the board.",
      inputSchema: {type: "object", properties: {document_id: {type: "string"}, ambient: {type: "number"}, air: {type: "string"}, coupled: {type: "boolean"}, include_pdn: {type: "boolean"}, max_nodes: {type: "number"}, max_parts: {type: "number"}, max_hotspots: {type: "number"}}, additionalProperties: false}},
    {name: "stress_check", readOnly: true, description: "Run component electrical/thermal stress and derating check on the project.",
      inputSchema: {type: "object", properties: {variant: {type: "string"}, ambient: {type: "number"}, failing_only: {type: "boolean"}, refs: {type: "array", items: {type: "string"}}}, additionalProperties: false}},
    {name: "spice_sim", readOnly: true, description: "Run a built-in SPICE simulation (op, dc, ac, tran) when the SPICE simulator is available.",
      inputSchema: {type: "object", properties: {analysis: {type: "string", enum: ["op", "dc", "ac", "tran"]}, params: {type: "object"}}, additionalProperties: false}},
    {name: "datasheet_list", readOnly: true, description: "List offline PDF datasheets attached to the active project.",
      inputSchema: {type: "object", properties: {}, additionalProperties: false}},
    {name: "datasheet_outline", readOnly: true, description: "Read the bookmark outline / table of contents of a project datasheet.",
      inputSchema: {type: "object", properties: {id: {type: "string"}}, required: ["id"], additionalProperties: false}},
    {name: "datasheet_search", readOnly: true, description: "Search text inside a project PDF datasheet (offline).",
      inputSchema: {type: "object", properties: {id: {type: "string"}, query: {type: "string"}, start: {type: "number"}, max_pages: {type: "number"}}, required: ["id", "query"], additionalProperties: false}},
    {name: "datasheet_read_text", readOnly: true, description: "Read extracted text from a page (and optional normalized region) of a project datasheet.",
      inputSchema: {type: "object", properties: {id: {type: "string"}, page: {type: "number"}, region: {type: "array", items: {type: "number"}}}, required: ["id", "page"], additionalProperties: false}},
    {name: "datasheet_read_table", readOnly: true, description: "Extract tabular rows from a datasheet page (e.g. pin tables or electrical specs).",
      inputSchema: {type: "object", properties: {id: {type: "string"}, page: {type: "number"}, region: {type: "array", items: {type: "number"}}}, required: ["id", "page"], additionalProperties: false}},
    {name: "datasheet_snip_image", readOnly: true, description: "Render a bounded PNG image crop from a datasheet page.",
      inputSchema: {type: "object", properties: {id: {type: "string"}, page: {type: "number"}, region: {type: "array", items: {type: "number"}}, side: {type: "number"}}, required: ["id", "page"], additionalProperties: false}},
    {name: "render_artifact", readOnly: true, description: "Render an interactive offline HTML visual inline in the Agent transcript or in a side pane. Clicking elements with data-probe-ref / data-probe-net or calling window.waffleArtifact.probe({ref, net}) highlights objects live on the canvas.",
      inputSchema: {type: "object", properties: {title: {type: "string"}, html: {type: "string"}, placement: {type: "string", enum: ["inline", "pane"]}, summary: {type: "string"}, height: {type: "number"}}, required: ["html"], additionalProperties: false}},
    {name: "move_parts", readOnly: false, description: "Move or turn parts in the draft, all in one step: x and y, or dx and dy, in mm; rotation in degrees.",
      inputSchema: {type: "object", properties: {moves: {type: "array", minItems: 1, items: {type: "object", properties: {component: {type: "string"}, x: {type: "number"}, y: {type: "number"}, dx: {type: "number"}, dy: {type: "number"}, rotation: {type: "number"}}, required: ["component"], additionalProperties: false}}, document_id: {type: "string"}}, required: ["moves"], additionalProperties: false}},
    {name: "route_connection", readOnly: false, description: "Route one connection in the draft with Waffle's router. from and to are {component, pad} or {x, y, layer}.",
      inputSchema: {type: "object", properties: {from: {type: "object"}, to: {type: "object"}, net: {type: "string"}, layer: {type: "string"}, width: {type: "number"}, document_id: {type: "string"}}, required: ["from", "to"], additionalProperties: false}},
    {name: "delete_objects", readOnly: false, description: "Delete objects of the draft by ID. Locked objects are refused.",
      inputSchema: {type: "object", properties: {ids: {type: "array", items: {type: "string"}}, document_id: {type: "string"}}, required: ["ids"], additionalProperties: false}},
    {name: "compare_draft", readOnly: true, description: "What the draft changes of the open design: its steps and the objects they add, change and remove.",
      inputSchema: {type: "object", properties: {}, additionalProperties: false}},
    {name: "propose_edit", readOnly: false, description: "Stage a guarded edit operation into the current turn's WaffleProposal.",
      inputSchema: {type: "object", properties: {component_id: {type: "string"}, item_id: {type: "string"}, document_id: {type: "string"}, field: {type: "string"}, value: {}}, required: ["field", "value"], additionalProperties: false}}
  ]);
  const TOOL_MAP = new Map(TOOLS.map(t => [t.name, t]));

  function isToolAllowed(name, mode = "read") {
    const spec = TOOL_MAP.get(name);
    return !!spec && (spec.readOnly || mode !== "read");
  }

  // Single owner for edit-lock checks across both MCP bridge and UI trust toggles.
  function writeLockReason(project, host = null) {
    if (host?.isMirror?.() === true || G.WaffleProjectWindowClient?.isMirror?.() === true) {
      return {code: "read_only_revision", message: "Mirror windows are read-only for agent edits. Switch to the main project window."};
    }
    if (host?.folderProject?.()?.readOnly) {
      return {code: "read_only_revision", message: "This project folder is read-only."};
    }
    if (project && G.WaffleRevisionRecord.locked(project)) {
      return {code: "read_only_revision", message: G.WaffleRevisionRecord.message(project)};
    }
    if (project?.atriumCompat?.readOnly) {
      return {code: "read_only_revision", message: "This imported design is read-only. Convert to a native project to edit."};
    }
    return null;
  }

  // ------------------------------------------------------------------ @mention & #query context extraction
  const MENTION_RE = /(^|[^\w@])@([a-zA-Z0-9_.:/-]{1,80})/g;

  // The key of a finding names its check and, at its end, the objects: a long one keeps both.
  function findingToken(finding, fallback = "finding") {
    const code = String(finding?.key || finding?.id || finding?.title || fallback).replace(/[^\w.:/-]+/g, "_");
    return "@finding:" + (code.length > 71 ? code.slice(0, 50) + "-" + code.slice(-20) : code);
  }

  function datasheetList(project) {
    if (!project) return [];
    const map = project.datasheets;
    if (!map || typeof map !== "object") return [];
    return Array.isArray(map) ? map : Object.values(map);
  }

  function collectNetNames(project, doc) {
    const nets = new Map();
    for (const d of docOrder(project, doc)) {
      for (const item of d.items || []) {
        const name = itemNet(item);
        if (!name) continue;
        const key = String(name).toLowerCase();
        if (!nets.has(key)) nets.set(key, {name: String(name), docId: d.id, docName: d.name, itemIds: [item.id]});
        else nets.get(key).itemIds.push(item.id);
      }
    }
    return [...nets.values()];
  }

  function collectMentionCandidates(query, {project, doc, findings = []} = {}, limit = 32) {
    const q = String(query || "").replace(/^@/, "").trim().toLowerCase();
    const out = [];
    const match = (...fields) => !q || fields.some(f => String(f || "").toLowerCase().includes(q));
    const seenParts = new Set();
    for (const d of docOrder(project, doc)) {
      for (const item of d.items || []) {
        if (item.kind !== "part" || !item.ref) continue;
        const key = d.id + ":" + item.ref.toLowerCase();
        if (seenParts.has(key)) continue;
        seenParts.add(key);
        if (!match(item.ref, item.value, "part")) continue;
        out.push({
          kind: "part", token: "@" + item.ref, label: item.ref,
          detail: [item.value, d.name].filter(Boolean).join(" · "),
          icon: "chip", docId: d.id, itemId: item.id, ref: item.ref
        });
      }
    }
    for (const n of collectNetNames(project, doc)) {
      if (!match(n.name, "net")) continue;
      out.push({
        kind: "net", token: "@" + n.name, label: n.name,
        detail: "Net · " + n.docName,
        icon: "netlabel", docId: n.docId, net: n.name, itemIds: n.itemIds.slice(0, 16)
      });
    }
    for (const d of project?.documents || []) {
      const slug = String(d.name || d.id).replace(/\s+/g, "_");
      if (!match(d.name, slug, d.kind, "sheet")) continue;
      out.push({
        kind: "sheet", token: "@" + slug, label: d.name || d.id,
        detail: d.kind === "pcb" ? "Board" : "Schematic",
        icon: d.kind === "pcb" ? "board" : "schematic", docId: d.id
      });
    }
    for (const ds of datasheetList(project)) {
      if (!ds?.id) continue;
      const slug = String(ds.title || ds.id).replace(/\s+/g, "_").slice(0, 48);
      if (!match(ds.title, slug, ds.id, "datasheet", "pdf")) continue;
      out.push({
        kind: "datasheet", token: "@datasheet:" + slug, label: ds.title || ds.id,
        detail: "Datasheet" + (ds.pages ? " · " + ds.pages + " pp." : ""),
        icon: "paperclip", datasheetId: ds.id
      });
    }
    for (let i = 0; i < findings.length; i++) {
      const f = findings[i];
      if (!f) continue;
      const token = findingToken(f, "finding-" + (i + 1));
      if (!match(token.slice(1), f.title, f.text, f.severity, "finding")) continue;
      out.push({
        kind: "finding", token, label: f.title || token.slice("@finding:".length),
        detail: [f.severity, f.text].filter(Boolean).join(" · "), summary: f.text,
        icon: "bolt", docId: f.documentId ?? doc?.id ?? null, finding: f
      });
    }
    return Number.isFinite(limit) ? out.slice(0, limit) : out;
  }

  function queryCandidates(query, {project, doc} = {}, limit = 12) {
    const raw = String(query || "").replace(/^#/, "").trim();
    const low = raw.toLowerCase();
    const out = [], seen = new Set();
    const push = (token, detail) => {
      if (seen.has(token.toLowerCase())) return;
      seen.add(token.toLowerCase());
      out.push({kind: "query", token, label: token, detail, icon: "locate", expression: token.slice(1)});
    };
    if (raw) {
      let detail = "Design query";
      if (G.WaffleQuery?.run && project && doc && doc.kind !== "panel") {
        try {
          const r = G.WaffleQuery.run(project, doc, raw, {maxSteps: 5000});
          detail = r.count + (r.count === 1 ? " match" : " matches") + " on " + (doc.name || doc.id);
        } catch (err) {
          // silent: probe
          detail = err?.message ? "Query: " + String(err.message).slice(0, 64) : "Design query expression";
        }
      }
      push("#" + raw, detail);
    }
    for (const saved of (project?.queries || [])) {
      const expr = saved?.expression || saved?.query;
      if (!expr) continue;
      if (low && !expr.toLowerCase().includes(low) && !String(saved.name || "").toLowerCase().includes(low)) continue;
      push("#" + expr, saved.name ? "Saved query · " + saved.name : "Saved query");
    }
    for (const p of QUERY_PRESETS) {
      if (low && !p.token.toLowerCase().includes(low) && !p.detail.toLowerCase().includes(low)) continue;
      push(p.token, p.detail);
    }
    return out.slice(0, limit);
  }

  function mentionCandidates(query, ctx) {
    return collectMentionCandidates(query, ctx, 32);
  }

  function extractMentions(text, {project, doc, findings = []} = {}) {
    if (typeof text !== "string" || !text.includes("@")) return [];
    const candidates = collectMentionCandidates("", {project, doc, findings}, Infinity);
    const byToken = new Map();
    for (const c of candidates) {
      const k = c.token.toLowerCase();
      if (!byToken.has(k)) byToken.set(k, c);
      const shortKey = "@" + String(c.label || "").toLowerCase();
      if (!byToken.has(shortKey)) byToken.set(shortKey, c);
    }
    const found = [], seen = new Set();
    for (const m of text.matchAll(MENTION_RE)) {
      const raw = "@" + m[2].replace(/[.,;:!?)]+$/, "");
      const hit = byToken.get(raw.toLowerCase());
      const key = hit ? hit.kind + ":" + hit.token.toLowerCase() : "unresolved:" + raw.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(hit ? {...hit, resolved: true} : {kind: "unresolved", token: raw, label: raw.slice(1), resolved: false});
    }
    return found;
  }

  // ------------------------------------------------------------------ live-editor tool helpers
  function resolveDoc(project, activeDoc, docId) {
    if (docId) return project?.documents?.find(d => d.id === docId) || null;
    return activeDoc || project?.documents?.[0] || null;
  }

  function resolveBoard(project, activeDoc, docId) {
    if (docId) {
      const picked = project?.documents?.find(d => d.id === docId && d.kind === "pcb");
      if (!picked) throw rpcErr("PCB board not found: " + docId, -32002, "not_found");
      return picked;
    }
    if (activeDoc?.kind === "pcb") return activeDoc;
    const current = G.Waffle?.currentBoard?.(project);
    if (current) return current;
    const boards = (project?.documents || []).filter(d => d.kind === "pcb");
    if (boards.length === 1) return boards[0];
    if (boards.length > 1) {
      throw rpcErr("Multiple PCB boards exist (" + boards.map(b => b.id).join(", ") + "). Pass document_id to select one.", -32602, "ambiguous_board");
    }
    throw rpcErr("No PCB board document found for this analysis.", -32002, "no_board");
  }

  function makeAnalysisHost(rt, project, activeDoc) {
    return {
      project: () => project,
      board: (p, id) => resolveBoard(p || project, activeDoc, id),
      documentFor: (p, id) => resolveDoc(p || project, activeDoc, id),
      defsOf: p => rt.host.defs ? rt.host.defs() : new Map(((p || project).library || []).map(d => [d.id, d])),
      page: (items, a) => {
        const limit = clampLimit(a?.limit);
        return {total: items.length, truncated: items.length > limit, items: items.slice(0, limit)};
      }
    };
  }

  async function needModule(name) {
    if (G[name]) return G[name];
    if (typeof G.document !== "undefined") return G.WaffleLazy.need(name);
    return null;
  }

  function headlessAnalysisTool(moduleName, label, transform) {
    return async ({rt, project, doc, input, guard}) => {
      const mod = await needModule(moduleName);
      ensureCurrent(guard);
      if (!mod?.headless) throw rpcErr(label + " engine is unavailable.", -32004, "unavailable");
      const safeInput = transform ? transform(input) : input;
      const res = mod.headless(safeInput, makeAnalysisHost(rt, project, doc));
      ensureCurrent(guard);
      return res;
    };
  }

  function normalizeRegion(region) {
    if (region == null) return FULL_REGION;
    if (!Array.isArray(region) || region.length !== 4 || !region.every(n => typeof n === "number" && Number.isFinite(n))) {
      throw rpcErr("region must be [left, top, right, bottom] in 0..1000000.", -32602, "invalid_arguments");
    }
    const [l, t, r, b] = region.map(n => Math.max(0, Math.min(1e6, Math.round(n))));
    if (r <= l || b <= t) throw rpcErr("region right/bottom must exceed left/top.", -32602, "invalid_arguments");
    return [l, t, r, b];
  }

  function parseDatasheetInput(input, {needPage = false, allowRegion = false} = {}) {
    const id = typeof input.id === "string" ? input.id.trim() : "";
    if (!id) throw rpcErr("id is required.", -32602, "invalid_arguments");
    const page = needPage ? (Number.isFinite(input.page) ? Math.max(1, Math.floor(input.page)) : 0) : null;
    if (needPage && !page) throw rpcErr("positive page is required.", -32602, "invalid_arguments");
    const region = allowRegion ? normalizeRegion(input.region) : FULL_REGION;
    return {id, page, region};
  }

  async function withDatasheetReader(rt, project, id, guard, fn) {
    const D = await needModule("WaffleDatasheets");
    if (!D) throw rpcErr("Datasheet module is unavailable.", -32004, "unavailable");
    ensureCurrent(guard);
    // Match strictly by stored ID (never by display title).
    const ref = datasheetList(project).find(r => r.id === id);
    if (!ref) throw rpcErr("Datasheet not found: " + id, -32002, "not_found");
    const reader = await D.createReader(ref, {load: D.loadFor?.(project.id, rt.host), current: guard});
    try {
      ensureCurrent(guard);
      const result = await fn(reader, ref);
      ensureCurrent(guard);
      return result;
    } finally {
      try { reader?.close?.(); } catch { /* silent: best-effort-cleanup */ }
    }
  }

  function sanitizeSpicePayload(input) {
    const raw = typeof input.analysis === "string" && input.analysis.trim() ? input.analysis.trim().toLowerCase() : "op";
    if (!ALLOWED_SPICE_ANALYSES.has(raw)) {
      throw rpcErr("Unsupported SPICE analysis: " + raw + ". Allowed: op, dc, ac, tran.", -32602, "invalid_arguments");
    }
    const payload = {analysis: raw, engine: "builtin"};
    if (plain(input.params)) {
      if (own(input.params, "netlist")) {
        throw rpcErr("Raw SPICE netlist injection is not permitted via live MCP.", -32003, "forbidden_argument");
      }
      if (own(input.params, "engine")) {
        const eng = String(input.params.engine || "").trim();
        if (!ALLOWED_SPICE_ENGINES.has(eng)) {
          throw rpcErr("External SPICE engines cannot be invoked via read-only MCP.", -32003, "forbidden_argument");
        }
        payload.engine = eng;
      }
      if (typeof input.params.source === "string" && input.params.source.trim().length <= 40) {
        payload.source = input.params.source.trim();
      }
      if (Array.isArray(input.params.nodes)) {
        payload.nodes = input.params.nodes.filter(n => typeof n === "string").slice(0, 32).map(n => n.slice(0, 64));
      }
      for (const k of ALLOWED_SPICE_NUMERIC) {
        if (typeof input.params[k] === "number" && Number.isFinite(input.params[k])) payload[k] = input.params[k];
      }
    }
    return payload;
  }

  function resolveEditTarget(doc, input) {
    const rawId = input.item_id !== undefined ? input.item_id : input.component_id;
    const targetId = typeof rawId === "string" ? rawId.trim() : "";
    if (!targetId) throw rpcErr("item_id or component_id is required and must be non-empty.", -32602, "invalid_arguments");
    const items = doc.items || [];
    const byId = items.find(i => i.id === targetId);
    if (byId) return byId;
    const byRef = items.filter(i => i.kind === "part" && i.ref === targetId);
    if (byRef.length > 1) {
      throw rpcErr("Multiple parts share designator " + targetId + " (" + byRef.map(p => p.id).join(", ") + "). Pass item_id to disambiguate.", -32602, "ambiguous_target");
    }
    if (byRef.length === 1) return byRef[0];
    throw rpcErr("Item not found: " + targetId, -32002, "not_found");
  }

  function validateFieldEdit(item, field, value) {
    if (!own(FIELD_KINDS, field)) throw rpcErr("Unsupported edit field: " + field, -32602, "invalid_arguments");
    if (!FIELD_KINDS[field].has(item.kind)) {
      throw rpcErr("Field " + field + " is not valid on " + item.kind + " (" + (item.ref || item.id) + ").", -32602, "invalid_arguments");
    }
    if (field === "width") {
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1000) {
        throw rpcErr("Field width must be a finite positive number.", -32602, "invalid_arguments");
      }
      return;
    }
    if (field === "x" || field === "y" || field === "angle") {
      if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > MAX_COORD) {
        throw rpcErr("Field " + field + " must be a finite coordinate.", -32602, "invalid_arguments");
      }
      return;
    }
    if (typeof value !== "string" || value.length > 160) {
      throw rpcErr("Field " + field + " must be a string up to 160 characters.", -32602, "invalid_arguments");
    }
    if (field === "ref" && !value.trim()) throw rpcErr("Component designator ref cannot be empty.", -32602, "invalid_arguments");
  }

  function stageFieldOp(project, doc, item, field, value, defs) {
    validateFieldEdit(item, field, value);
    if (item[field] === value) return [];
    if (item.kind === "part" && (field === "x" || field === "y" || field === "angle") && G.WafflePCBEdit?.placeAll) {
      const after = deepClone(doc);
      const lib = defs instanceof Map ? defs : new Map((project.library || []).map(d => [d.id, d]));
      G.WafflePCBEdit.placeAll(after, project, new Map([[item.id, {[field]: value}]]), lib);
      return G.WaffleProposal.diff({documents: [doc]}, {documents: [after]});
    }
    const op = {op: "set", target: "item", document: doc.id, id: item.id, path: [field], after: value};
    if (own(item, field)) op.before = item[field];
    return [op];
  }

  function mergeStagedOps(stagedOps, nextOps) {
    const opKey = op => op.op === "set" ? [op.target, op.document ?? "", op.id ?? "", ...(op.path || [])].join("\0") : null;
    for (const op of nextOps) {
      const key = opKey(op);
      if (!key) { stagedOps.push(op); continue; }
      const idx = stagedOps.findIndex(prev => opKey(prev) === key);
      if (idx < 0) { stagedOps.push(op); continue; }
      const merged = {...stagedOps[idx]};
      if (own(op, "after")) merged.after = op.after;
      else delete merged.after;
      const sameBeforeAfter = own(merged, "before") === own(merged, "after") &&
        JSON.stringify(merged.before) === JSON.stringify(merged.after);
      if (sameBeforeAfter) stagedOps.splice(idx, 1);
      else stagedOps[idx] = merged;
    }
  }

  function ensureCurrent(guard) {
    if (!guard()) throw rpcErr("The active project, draft, or revision changed. Stale result discarded.", -32001, "stale_source");
  }

  // A turn has one suggestion: the steps of its draft, or the fields of propose_edit.
  const ONE_WAY = "This turn already works another way: use either propose_edit or the tools of the draft, not both.";
  // A tool on the draft (agent-draft.js). The steps of the draft are the turn's suggestion.
  async function onDraft(rt, guard, tool, input) {
    if (!TOOLS.find(t => t.name === tool).readOnly) { const lock = writeLockReason(rt.host.project(), rt.host); if (lock) throw rpcErr(lock.message, -32003, lock.code); }
    if (rt.stagedOps.length && !rt.draft?.steps().length) throw rpcErr(ONE_WAY, -32003, "mixed_edits");
    const D = await needModule("WaffleAgentDraft"); ensureCurrent(guard);
    // The draft follows an edit of the user (agent-draft.js applies its steps again), so only another project ends it.
    rt.draftGuard ||= G.WaffleProjectSession.capture(rt.host, {object: false});
    rt.draft ||= D.open();
    const own = rt.draftGuard, before = rt.draft.steps(), answer = await rt.draft.run(tool, input), steps = rt.draft?.steps() || [];
    ensureCurrent(own);
    if (steps !== before) {
      if (!rt.stagedOps.length) rt.stagedRevision = rt.host.revision?.() ?? 0;
      rt.stagedOps.length = 0;
      mergeStagedOps(rt.stagedOps, deepClone(steps.flatMap(s => s.ops)));
      const proposal = rt.buildProposal();
      if (proposal) rt.emit({type: "proposal_staged", proposal, opsCount: rt.stagedOps.length});
    }
    return answer;
  }
  const drafted = Object.fromEntries(["move_parts", "route_connection", "delete_objects", "compare_draft"].map(tool => [tool, ({rt, input, guard}) => onDraft(rt, guard, tool, input)]));

  const TOOL_HANDLERS = {
    ...drafted,
    get_context({rt, project, doc}) {
      const {host, trustMode} = rt;
      return {
        projectId: project.id, projectName: project.name || "Untitled",
        documentId: doc.id, documentName: doc.name, documentKind: doc.kind,
        revision: host.revision?.() ?? 0, trustMode: trustMode(),
        selection: (host.selection?.() || []).slice(0, MAX_ROWS)
      };
    },
    get_selection({rt, doc}) {
      const ids = new Set(rt.host.selection?.() || []);
      const items = (doc.items || []).filter(i => ids.has(i.id)).slice(0, MAX_ROWS)
        .map(i => ({id: i.id, kind: i.kind, ref: i.ref, value: i.value, net: i.net, layer: i.layer, x: i.x, y: i.y}));
      if (items.length) rt.emit({type: "canvas_highlight", docId: doc.id, itemIds: items.map(i => i.id), label: "Agent · selection (" + items.length + ")"});
      return {documentId: doc.id, count: items.length, items};
    },
    inspect_component({rt, doc, input}) {
      const cid = typeof input.component_id === "string" ? input.component_id.trim() : "";
      if (!cid) throw rpcErr("component_id is required.", -32602, "invalid_arguments");
      const part = (doc.items || []).find(i => i.kind === "part" && (i.id === cid || i.ref === cid));
      if (!part) throw rpcErr("Component not found: " + cid, -32002, "not_found");
      rt.emit({type: "canvas_highlight", docId: doc.id, itemIds: [part.id], label: "Agent · inspecting " + (part.ref || part.id)});
      return {documentId: doc.id, id: part.id, kind: part.kind, ref: part.ref, value: part.value, x: part.x, y: part.y, angle: part.angle, side: part.side, locked: !!part.locked};
    },
    inspect_net({rt, doc, input}) {
      const netName = typeof input.net === "string" ? input.net.trim() : "";
      if (!netName) throw rpcErr("net is required.", -32602, "invalid_arguments");
      const low = netName.toLowerCase();
      const hits = (doc.items || []).filter(i => String(itemNet(i)).toLowerCase() === low);
      rt.emit({type: "canvas_highlight", docId: doc.id, itemIds: hits.slice(0, MAX_ROWS).map(i => i.id), net: netName, label: "Agent · net " + netName});
      return {documentId: doc.id, net: netName, count: hits.length, items: hits.slice(0, MAX_ROWS).map(i => ({id: i.id, kind: i.kind, layer: i.layer, width: i.width}))};
    },
    async query({rt, project, doc, input, guard}) {
      const limit = clampLimit(input.limit);
      if (typeof input.expression === "string" && input.expression.trim()) {
        const Q = await needModule("WaffleQuery");
        ensureCurrent(guard);
        if (!Q?.headless) throw rpcErr("Design query engine is unavailable.", -32004, "unavailable");
        const res = Q.headless(project, {document_id: doc.id, expression: input.expression.trim()});
        const ids = (res.ids || []).slice(0, limit);
        if (ids.length) rt.emit({type: "canvas_highlight", docId: res.document_id, itemIds: ids, label: "Agent · #" + input.expression.trim().slice(0, 32)});
        return {...res, ids, truncated: res.truncated || (res.ids || []).length > ids.length};
      }
      const rows = (doc.items || []).filter(i => {
        if (input.kind && i.kind !== input.kind) return false;
        if (input.net && String(itemNet(i)).toLowerCase() !== String(input.net).toLowerCase()) return false;
        if (input.ref && String(i.ref || "").toLowerCase() !== String(input.ref).toLowerCase()) return false;
        if (input.layer && i.layer !== input.layer) return false;
        if (input.text) {
          const hay = [i.ref, i.value, itemNet(i), i.text, i.kind].filter(Boolean).join(" ").toLowerCase();
          if (!hay.includes(String(input.text).toLowerCase())) return false;
        }
        return true;
      });
      const picked = rows.slice(0, limit);
      if (picked.length) rt.emit({type: "canvas_highlight", docId: doc.id, itemIds: picked.map(i => i.id), label: "Agent · query (" + rows.length + ")"});
      return {documentId: doc.id, total: rows.length, truncated: rows.length > picked.length, rows: picked.map(i => ({id: i.id, kind: i.kind, ref: i.ref, value: i.value, net: i.net, layer: i.layer}))};
    },
    async list_findings({rt, doc, input, guard}) {
      const all = typeof rt.options.findings === "function" ? await rt.options.findings(doc) : [];
      ensureCurrent(guard);
      const filtered = input.severity ? all.filter(f => f.severity === input.severity) : all;
      return {documentId: doc.id, total: filtered.length, findings: filtered.slice(0, clampLimit(input.limit))};
    },
    async run_drc({rt, project, doc, input, guard}) {
      const board = resolveBoard(project, doc, input.document_id);
      const R = await needModule("WaffleRules");
      ensureCurrent(guard);
      if (!R?.checkBoard) throw rpcErr("DRC engine is unavailable.", -32004, "unavailable");
      const D = await needModule("WaffleDRC").catch(() => null); // silent: probe
      ensureCurrent(guard);
      const rules = R.stored?.(board, project) || undefined;
      if (D?.prepare) { await D.prepare(rules); ensureCurrent(guard); }
      const defs = rt.host.defs ? rt.host.defs() : new Map((project.library || []).map(d => [d.id, d]));
      const limit = clampLimit(input.limit);
      const res = R.checkBoard(board, defs, rules, {project, types: input.types, limit});
      const violations = (res.violations || []).slice(0, limit).map(v => ({
        type: v.type, severity: v.severity || "error", ruleName: v.ruleName, detail: v.detail || v.message || "",
        id: v.id, otherId: v.otherId, net: v.net, at: v.at || null
      }));
      const firstAt = violations.find(v => Array.isArray(v.at) && v.at.length >= 2)?.at;
      if (firstAt) rt.emit({type: "canvas_highlight", docId: board.id, bounds: [firstAt[0] - 1, firstAt[1] - 1, firstAt[0] + 1, firstAt[1] + 1], label: "Agent · DRC (" + violations.length + ")"});
      return {documentId: board.id, total: res.violations?.length ?? violations.length, stats: res.stats, violations};
    },
    async run_erc({rt, project, input, guard}) {
      const E = await needModule("WaffleERC");
      ensureCurrent(guard);
      if (!E?.run && !E?.runAsync) throw rpcErr("ERC engine is unavailable.", -32004, "unavailable");
      const res = E.runAsync ? await E.runAsync(project) : E.run(project);
      ensureCurrent(guard);
      const limit = clampLimit(input.limit);
      const list = Array.isArray(res?.violations) ? res.violations : Array.isArray(res) ? res : [];
      return {total: list.length, truncated: list.length > limit, violations: list.slice(0, limit)};
    },
    si_analysis: headlessAnalysisTool("WaffleSI", "Signal Integrity"),
    pdn_analyze: headlessAnalysisTool("WafflePDN", "PDN analysis", a => ({...a, max_cells: clampBudget(a.max_cells, MAX_PDN_CELLS) ?? MAX_PDN_CELLS})),
    thermal_analyze: headlessAnalysisTool("WaffleThermal", "Thermal analysis", a => ({
      ...a,
      max_nodes: clampBudget(a.max_nodes, MAX_THERMAL_NODES) ?? MAX_THERMAL_NODES,
      max_parts: clampBudget(a.max_parts, MAX_THERMAL_PARTS) ?? MAX_THERMAL_PARTS
    })),
    stress_check: headlessAnalysisTool("WaffleStress", "Component stress"),
    async spice_sim({rt, input, guard}) {
      const payload = sanitizeSpicePayload(input);
      if (typeof rt.options.spiceSim === "function") {
        const res = await rt.options.spiceSim(payload);
        ensureCurrent(guard);
        return res;
      }
      if (G.WaffleExtensions?.attached) {
        const res = await G.WaffleExtensions.execute("spice.simulate", payload);
        ensureCurrent(guard);
        return res;
      }
      throw rpcErr("SPICE simulator extension is not active. Enable it in Tools › Extensions…", -32004, "unavailable");
    },
    datasheet_list({project}) {
      const list = datasheetList(project).map(r => ({
        id: r.id, title: r.title || r.id, pages: r.pages ?? null, embedded: !!r.asset, byteLength: r.byteLength ?? null
      }));
      return {count: list.length, datasheets: list};
    },
    async datasheet_outline({rt, project, input, guard}) {
      const {id} = parseDatasheetInput(input);
      return withDatasheetReader(rt, project, id, guard, async (reader, ref) => {
        const items = (await reader.outline()) || [];
        return {id: ref.id, title: ref.title || ref.id, outline: items.slice(0, 128)};
      });
    },
    async datasheet_search({rt, project, input, guard}) {
      const {id} = parseDatasheetInput(input);
      const query = typeof input.query === "string" ? input.query.trim() : "";
      if (!query) throw rpcErr("query is required.", -32602, "invalid_arguments");
      const start = Number.isFinite(input.start) ? Math.max(1, Math.floor(input.start)) : 1;
      const maxPages = Number.isFinite(input.max_pages) ? Math.max(1, Math.min(20, Math.floor(input.max_pages))) : 8;
      return withDatasheetReader(rt, project, id, guard, async (reader, ref) => {
        const r = await reader.search({query, start, offset: 0, maxPages});
        const matches = (r?.matches || []).slice(0, 40).map(m => ({page: m.page, excerpt: String(m.excerpt || "").slice(0, 240)}));
        return {id: ref.id, query, nextPage: r?.nextPage || 0, matches};
      });
    },
    async datasheet_read_text({rt, project, input, guard}) {
      const {id, page, region} = parseDatasheetInput(input, {needPage: true, allowRegion: true});
      return withDatasheetReader(rt, project, id, guard, async (reader, ref) => {
        const r = await reader.text({page, region});
        const fields = r?.fields || [];
        let joined = "";
        for (let i = 0; i < fields.length; i++) {
          joined += fields[i].text || "";
          if (i < fields.length - 1) joined += fields[i].endLine ? "\n" : " ";
        }
        const bounded = truncateBytes(joined.trim(), MAX_DATASHEET_BYTES);
        return {id: ref.id, page, text: bounded.text, truncated: bounded.truncated};
      });
    },
    async datasheet_read_table({rt, project, input, guard}) {
      const {id, page, region} = parseDatasheetInput(input, {needPage: true, allowRegion: true});
      return withDatasheetReader(rt, project, id, guard, async (reader, ref) => {
        const r = await reader.table({page, region});
        const rows = Array.isArray(r?.rows) ? r.rows.slice(0, 120) : [];
        return {id: ref.id, page, rows, partial: !!r?.partial || (r?.rows?.length || 0) > rows.length};
      });
    },
    async datasheet_snip_image({rt, project, input, guard}) {
      const {id, page, region} = parseDatasheetInput(input, {needPage: true, allowRegion: true});
      const side = Number.isFinite(input.side) ? Math.max(128, Math.min(1024, Math.floor(input.side))) : 640;
      return withDatasheetReader(rt, project, id, guard, async (reader, ref) => {
        const r = await reader.snip({page, region, side});
        const bytes = r?.png instanceof Uint8Array ? r.png : (r?.png ? new Uint8Array(r.png) : new Uint8Array());
        if (bytes.length > MAX_SNIP_BYTES) {
          throw rpcErr("Datasheet snip image (" + bytes.length + " bytes) exceeds the 1.5 MiB cap; request a smaller side or tighter region.", -32005, "payload_too_large");
        }
        const b64 = G.WaffleBase64.encode(bytes);
        return {
          _mcpImage: {mimeType: "image/png", data: b64},
          id: ref.id, page, mimeType: "image/png", byteLength: bytes.length
        };
      });
    },
    render_artifact({rt, input}) {
      if (rt.artifactsInTurn >= MAX_ARTIFACTS_PER_TURN) {
        throw rpcErr("Maximum of " + MAX_ARTIFACTS_PER_TURN + " artifacts per turn reached.", -32005, "rate_limited");
      }
      let artifact;
      try { artifact = G.WaffleAgentArtifact.normalizeSpec(input); }
      catch (err) { throw rpcErr(err.message || "Invalid artifact payload.", -32602, "invalid_arguments"); }
      rt.artifactsInTurn++;
      rt.emit({type: "artifact_created", artifact});
      return {rendered: true, id: artifact.id, title: artifact.title, placement: artifact.placement};
    },
    propose_edit({rt, project, doc, input, guard}) {
      const lockErr = writeLockReason(project, rt.host);
      if (lockErr) throw rpcErr(lockErr.message, -32003, lockErr.code);
      const item = resolveEditTarget(doc, input);
      if (item.locked === true || G.Waffle?.locks?.is?.(item)) {
        throw rpcErr((item.ref || item.id) + " is locked and cannot be edited.", -32003, "locked_object");
      }
      rt.pruneStaleStaged();
      if (rt.draft?.steps().length) throw rpcErr(ONE_WAY, -32003, "mixed_edits");
      const ops = stageFieldOp(project, doc, item, input.field, input.value, rt.host.defs?.());
      ensureCurrent(guard);
      if (!ops.length) return {staged: 0, totalStaged: rt.stagedOps.length, note: "Value is already " + input.value + "."};
      if (!rt.stagedOps.length) {
        rt.stagedRevision = rt.host.revision?.() ?? 0;
        rt.stagedGuard = rt.captureStageGuard();
      }
      mergeStagedOps(rt.stagedOps, ops);
      const proposal = rt.buildProposal({tool: "agent.propose_edit", summary: "Staged agent edits"});
      if (proposal) rt.emit({type: "proposal_staged", proposal, opsCount: rt.stagedOps.length});
      return {staged: ops.length, totalStaged: rt.stagedOps.length, documentId: doc.id, itemId: item.id};
    }
  };

  async function dispatchTool(rt, name, args, guard) {
    const spec = TOOL_MAP.get(name);
    if (!spec) throw rpcErr("Unknown tool: " + name, -32601, "unknown_tool");
    if (!isToolAllowed(name, rt.trustMode())) {
      throw rpcErr("Write tools are blocked in Read trust mode. Switch to Review or Write to propose edits.", -32003, "read_only");
    }
    if (args !== undefined && !plain(args)) throw rpcErr("Tool arguments must be an object.", -32602, "invalid_arguments");
    const input = args || {};
    ensureCurrent(guard);
    const project = rt.host.project(), activeDoc = rt.host.doc?.() || project?.documents?.[0] || null;
    if (!project || !activeDoc) throw rpcErr("No active design document is open.", -32002, "no_document");
    const doc = resolveDoc(project, activeDoc, input.document_id);
    if (!doc) throw rpcErr("Document not found: " + input.document_id, -32002, "not_found");
    if (typeof rt.options.beforeTool === "function") {
      await rt.options.beforeTool(name, input);
      ensureCurrent(guard);
    }
    return TOOL_HANDLERS[name]({rt, project, doc, input, guard});
  }

  async function handleSessionRequest(rt, request) {
    if (!plain(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return reportError(request?.id ?? null, -32600, "Invalid JSON-RPC 2.0 request.");
    }
    const isNotification = !own(request, "id");
    const reply = msg => isNotification ? null : msg;
    const {id, method, params} = request;
    if (method === "notifications/initialized" || method === "ping") return reply(rpcOk(id, {}));
    if (method === "initialize") {
      return reply(rpcOk(id, {
        protocolVersion: PROTOCOL_VERSION,
        serverInfo: {name: "waffle-eda-live", version: G.WaffleAbout?.VERSION || "0.8.10"},
        capabilities: {tools: {listChanged: false}}
      }));
    }
    if (method === "tools/list") {
      if (isNotification) return null;
      const mode = rt.trustMode();
      const tools = TOOLS.filter(t => isToolAllowed(t.name, mode))
        .map(({name, description, inputSchema}) => ({name, description, inputSchema}));
      return rpcOk(id, {tools});
    }
    if (method === "tools/call") {
      if (!plain(params) || typeof params.name !== "string") {
        return reply(reportError(id, -32602, "tools/call requires params.name."));
      }
      try {
        const data = await dispatchTool(rt, params.name, params.arguments, rt.captureGuard());
        // Emit binary images once as standard MCP image content rather than duplicating base64 in text + structuredContent.
        if (data && data._mcpImage) {
          const {_mcpImage, ...meta} = data;
          return reply(rpcOk(id, {
            content: [{type: "image", data: _mcpImage.data, mimeType: _mcpImage.mimeType}, {type: "text", text: JSON.stringify(meta)}],
            structuredContent: meta,
            isError: false
          }));
        }
        return reply(rpcOk(id, {
          content: [{type: "text", text: JSON.stringify(data)}],
          structuredContent: data,
          isError: false
        }));
      } catch (error) {
        return reply(reportError(id, error.rpcCode || -32000, error.message || "Tool call failed.", error.code ? {code: error.code} : undefined));
      }
    }
    return reply(reportError(id, -32601, "Method not found: " + method));
  }

  function createSession(host, options = {}) {
    if (!host || typeof host.project !== "function") {
      throw Error("WaffleAgentBridge.createSession requires a host with project().");
    }
    const listeners = new Set();
    if (typeof options.onEvent === "function") listeners.add(options.onEvent);
    const makeGuard = document => () => typeof options.isCurrent === "function"
      ? options.isCurrent
      : G.WaffleProjectSession.capture(host, {document, revision: true});

    const rt = {
      host, options,
      trustMode: () => options.trustMode?.() || options.trust || "review",
      emit: event => { for (const fn of listeners) fn(event); },
      captureGuard: makeGuard(true),
      captureStageGuard: makeGuard(false),
      stagedOps: [],
      stagedRevision: host.revision?.() ?? 0,
      stagedGuard: null,
      artifactsInTurn: 0,
      clearStaged() { rt.draft?.close(); rt.draft = rt.draftGuard = null; rt.stagedOps.length = 0; rt.stagedGuard = null; rt.artifactsInTurn = 0; },
      pruneStaleStaged() { const held = rt.draftGuard || rt.stagedGuard; if (held && !held()) rt.clearStaged(); },
      buildProposal({tool = "agent.turn", summary = "Proposed agent edits"} = {}) {
        rt.pruneStaleStaged();
        if (!rt.stagedOps.length) return null;
        return {
          format: "atrium-ai",
          version: 2,
          project: host.project()?.name ?? "",
          document_ids: [...new Set(rt.stagedOps.map(op => op.document).filter(Boolean))],
          tool,
          summary,
          revision: rt.stagedRevision,
          ops: rt.stagedOps.map(deepClone)
        };
      }
    };

    return Object.freeze({
      handleRequest: request => handleSessionRequest(rt, request),
      stagedCount: () => { rt.pruneStaleStaged(); return rt.stagedOps.length; },
      peekProposal: rt.buildProposal,
      finalizeProposal(meta) {
        const proposal = rt.buildProposal(meta);
        if (proposal) rt.clearStaged();
        return proposal;
      },
      clearStaged: rt.clearStaged,
      on(fn) { listeners.add(fn); return () => listeners.delete(fn); }
    });
  }

  return Object.freeze({
    PROTOCOL_VERSION, TOOLS, MAX_ARTIFACTS_PER_TURN, MAX_SNIP_BYTES,
    isToolAllowed, writeLockReason, findingToken,
    createSession, mentionCandidates, queryCandidates, extractMentions
  });
})();
