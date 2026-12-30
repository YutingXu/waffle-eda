"use strict";
// Live-Editor MCP / Agent Bridge Foundation (DOM-free, headless-safe).
// Single owner of live MCP tool metadata, permission gating, @mention/finding tokens,
// WaffleProjectSession guards, canvas_highlight events, and revision-guarded WaffleProposal v2.
if (!globalThis.Waffle && typeof require === "function") require("../../kernel/model/model.js");
if (!globalThis.WaffleRevisionRecord && typeof require === "function") require("../../kernel/records/revision-record.js");
if (!globalThis.WaffleProjectSession && typeof require === "function") require("../../kernel/runtime/project-session.js");
if (!globalThis.WaffleProposal && typeof require === "function") require("../../kernel/transactions/proposal.js");
if (!globalThis.WafflePCBEdit && typeof require === "function") require("../pcb-editing/pcb-edit.js");
globalThis.WaffleAgentBridge = (() => {
  const G = globalThis;
  const PROTOCOL_VERSION = "2025-03-26";
  const MAX_ROWS = 64, MAX_COORD = 1e6;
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
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const deepClone = v => G.Waffle?.clone ? G.Waffle.clone(v) : JSON.parse(JSON.stringify(v));
  const rpcErr = (message, rpcCode, code) => Object.assign(Error(message), {rpcCode, code});
  const rpcOk = (id, result) => ({jsonrpc: "2.0", id: id ?? null, result});
  const reportError = (id, code, message, data) => ({jsonrpc: "2.0", id: id ?? null, error: {code, message, ...(data ? {data} : {})}});
  const itemNet = item => item.net || (G.Waffle?.netTagName ? G.Waffle.netTagName(item) : "");
  const docOrder = (project, doc) => doc ? [doc, ...(project?.documents || []).filter(d => d !== doc)] : (project?.documents || []);
  const clampLimit = v => Math.max(1, Math.min(MAX_ROWS, Number.isFinite(v) ? Math.floor(v) : MAX_ROWS));

  const TOOLS = Object.freeze([
    {name: "get_context", readOnly: true, description: "Return active project, document, revision, trust mode and selection summary.",
      inputSchema: {type: "object", properties: {}, additionalProperties: false}},
    {name: "get_selection", readOnly: true, description: "Return the currently selected items in the active document.",
      inputSchema: {type: "object", properties: {}, additionalProperties: false}},
    {name: "inspect_component", readOnly: true, description: "Inspect a component by id or designator and highlight it on the canvas.",
      inputSchema: {type: "object", properties: {component_id: {type: "string"}, document_id: {type: "string"}}, required: ["component_id"], additionalProperties: false}},
    {name: "inspect_net", readOnly: true, description: "Inspect objects connected to a net and highlight the net on the canvas.",
      inputSchema: {type: "object", properties: {net: {type: "string"}, document_id: {type: "string"}}, required: ["net"], additionalProperties: false}},
    {name: "query", readOnly: true, description: "Search items in the active document by kind, ref, value, net or layer.",
      inputSchema: {type: "object", properties: {kind: {type: "string"}, net: {type: "string"}, ref: {type: "string"}, layer: {type: "string"}, text: {type: "string"}, limit: {type: "number"}}, additionalProperties: false}},
    {name: "list_findings", readOnly: true, description: "List active ERC/DRC/DFM findings for the active document.",
      inputSchema: {type: "object", properties: {severity: {type: "string"}, limit: {type: "number"}}, additionalProperties: false}},
    {name: "propose_edit", readOnly: false, description: "Stage a guarded edit operation into the current turn's WaffleProposal.",
      inputSchema: {type: "object", properties: {component_id: {type: "string"}, item_id: {type: "string"}, document_id: {type: "string"}, field: {type: "string"}, value: {}}, required: ["field", "value"], additionalProperties: false}}
  ]);
  const TOOL_MAP = new Map(TOOLS.map(t => [t.name, t]));

  function isToolAllowed(name, mode = "read") {
    const spec = TOOL_MAP.get(name);
    return !!spec && (spec.readOnly || mode !== "read");
  }

  // ------------------------------------------------------------------ @mention context extraction
  const MENTION_RE = /(^|[^\w@])@([a-zA-Z0-9_.:/-]{1,80})/g;

  function findingToken(finding, fallback = "finding") {
    const code = finding?.key || finding?.id || finding?.title || fallback;
    return "@finding:" + String(code).replace(/\s+/g, "_").slice(0, 48);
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
    for (let i = 0; i < findings.length; i++) {
      const f = findings[i];
      if (!f) continue;
      const token = findingToken(f, "finding-" + (i + 1));
      if (!match(token.slice(1), f.title, f.text, f.severity, "finding")) continue;
      out.push({
        kind: "finding", token, label: f.title || token.slice("@finding:".length),
        detail: [f.severity, f.text].filter(Boolean).join(" · "),
        icon: "bolt", docId: f.documentId ?? doc?.id ?? null, finding: f
      });
    }
    return Number.isFinite(limit) ? out.slice(0, limit) : out;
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

  // ------------------------------------------------------------------ live-editor tool execution
  function checkWriteLock(project) {
    if (G.WaffleRevisionRecord.locked(project)) {
      return {code: "read_only_revision", message: G.WaffleRevisionRecord.message(project)};
    }
    if (project?.atriumCompat?.readOnly) {
      return {code: "read_only_revision", message: "This imported design is read-only. Convert to a native project to edit."};
    }
    return null;
  }

  function resolveDoc(project, activeDoc, docId) {
    if (docId) return project?.documents?.find(d => d.id === docId) || null;
    return activeDoc || project?.documents?.[0] || null;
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

  const opDocId = op => op.target === "document" ? op.id : op.document;
  const MOVE_FIELDS = Object.freeze(new Set(["x", "y", "angle", "points", "mirror", "layer", "refAt", "valueAt", "boardLabels"]));
  function isWholeOnlyProposal(proposal) {
    if (proposal?.editor_source) return true;
    const ops = proposal?.ops || [];
    if (ops.some(op => op.op !== "set" || op.path?.[0] === "points")) return true;
    return ops.length > 1 && ops.some(op => MOVE_FIELDS.has(op.path?.[0]));
  }
  function stagedDocument(project, doc, docOps) {
    const copy = deepClone(doc);
    if (!docOps.length) return copy;
    const trial = {name: project.name ?? "", documents: [copy], library: project.library || []};
    G.WaffleProposal.apply(trial, {
      format: "atrium-ai", version: 2, project: trial.name,
      document_ids: [doc.id], ops: docOps.map(deepClone)
    }, {designators: false});
    return copy;
  }
  function stageCumulativeOps(project, doc, docStagedOps, itemId, field, value, defs) {
    const after = stagedDocument(project, doc, docStagedOps);
    const stagedItem = after.items.find(i => i.id === itemId);
    if (!stagedItem) throw rpcErr("Item not found in staged state: " + itemId, -32002, "not_found");
    validateFieldEdit(stagedItem, field, value);
    if (stagedItem[field] === value) return {unchanged: true, ops: docStagedOps};
    if (stagedItem.kind === "part" && (field === "x" || field === "y" || field === "angle")) {
      if (!G.WafflePCBEdit?.placeAll) throw rpcErr("Part placement engine is unavailable.", -32000, "unavailable");
      const lib = defs instanceof Map ? defs : new Map((project.library || []).map(d => [d.id, d]));
      try { G.WafflePCBEdit.placeAll(after, project, new Map([[stagedItem.id, {[field]: value}]]), lib); }
      catch (error) { throw rpcErr(error.message || "Move refused.", -32602, "invalid_arguments"); }
    } else {
      stagedItem[field] = value;
    }
    return {unchanged: false, ops: G.WaffleProposal.diff({documents: [doc]}, {documents: [after]})};
  }

  function ensureCurrent(guard) {
    if (!guard()) throw rpcErr("The active project, draft, or revision changed. Stale result discarded.", -32001, "stale_source");
  }

  const TOOL_HANDLERS = {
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
    query({rt, doc, input}) {
      const limit = clampLimit(input.limit);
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
    propose_edit({rt, project, doc, input, guard}) {
      const lockErr = checkWriteLock(project);
      if (lockErr) throw rpcErr(lockErr.message, -32003, lockErr.code);
      const item = resolveEditTarget(doc, input);
      if (item.locked === true || G.Waffle?.locks?.is?.(item)) {
        throw rpcErr((item.ref || item.id) + " is locked and cannot be edited.", -32003, "locked_object");
      }
      if (["x", "y", "angle"].includes(input.field)) {
        const refusal = G.Waffle?.locks?.group?.(doc.items || [], {moves: new Set([item.id])})?.refusal;
        if (refusal) throw rpcErr(refusal, -32003, "locked_object");
      }
      rt.pruneStaleStaged();
      const docStagedOps = rt.stagedOps.filter(op => opDocId(op) === doc.id);
      const otherOps = rt.stagedOps.filter(op => opDocId(op) !== doc.id);
      const {unchanged, ops: nextDocOps} = stageCumulativeOps(project, doc, docStagedOps, item.id, input.field, input.value, rt.host.defs?.());
      ensureCurrent(guard);
      if (unchanged) return {staged: 0, totalStaged: rt.stagedOps.length, note: "Value is already " + input.value + "."};
      const wasEmpty = !rt.stagedOps.length;
      rt.stagedOps.splice(0, rt.stagedOps.length, ...otherOps, ...nextDocOps);
      if (!rt.stagedOps.length) rt.stagedGuard = null;
      else if (wasEmpty) {
        rt.stagedRevision = rt.host.revision?.() ?? 0;
        rt.stagedGuard = rt.captureStageGuard();
      }
      const proposal = rt.buildProposal({tool: "agent.propose_edit", summary: "Staged agent edits"});
      rt.emit({type: "proposal_staged", proposal, opsCount: rt.stagedOps.length});
      return {staged: nextDocOps.length, totalStaged: rt.stagedOps.length, documentId: doc.id, itemId: item.id};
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
      clearStaged() { rt.stagedOps.length = 0; rt.stagedGuard = null; },
      pruneStaleStaged() { if (rt.stagedGuard && !rt.stagedGuard()) rt.clearStaged(); },
      buildProposal({tool = "agent.turn", summary = "Proposed agent edits"} = {}) {
        rt.pruneStaleStaged();
        if (!rt.stagedOps.length) return null;
        return {
          format: "atrium-ai",
          version: 2,
          project: host.project()?.name ?? "",
          document_ids: [...new Set(rt.stagedOps.map(opDocId).filter(Boolean))],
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

  return Object.freeze({PROTOCOL_VERSION, TOOLS, isToolAllowed, isWholeOnlyProposal, findingToken, createSession, mentionCandidates, extractMentions});
})();
