"use strict";
// Live-Editor MCP / Agent Bridge Foundation (DOM-free, headless-safe).
// Implements the JSON-RPC 2.0 live-editor dispatch surface over WaffleProjectSession
// guards and WaffleProposal v2, emitting canvas_highlight events for read tools and
// aggregating staged write ops into one revision-guarded WaffleProposal per turn.
// Also owns @mention extraction and completion candidates (@part, @net, @sheet, @finding).
if (!globalThis.WaffleRevisionRecord && typeof require === "function") require("../../kernel/records/revision-record.js");
if (!globalThis.WaffleProjectSession && typeof require === "function") require("../../kernel/runtime/project-session.js");
if (!globalThis.WaffleProposal && typeof require === "function") require("../../kernel/transactions/proposal.js");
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
  const rpcOk = (id, result) => ({jsonrpc: "2.0", id: id ?? null, result});
  const reportError = (id, code, message, data) => ({jsonrpc: "2.0", id: id ?? null, error: {code, message, ...(data ? {data} : {})}});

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

  // ------------------------------------------------------------------ @mention context extraction
  const MENTION_RE = /(^|[^\w@])@([a-zA-Z0-9_.:/-]{1,80})/g;

  function collectNetNames(project, doc) {
    const nets = new Map();
    const docs = doc ? [doc, ...(project?.documents || []).filter(d => d !== doc)] : (project?.documents || []);
    for (const d of docs) {
      for (const item of d.items || []) {
        const name = item.net || (G.Waffle?.netTagName ? G.Waffle.netTagName(item) : "");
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
    const docs = doc ? [doc, ...(project?.documents || []).filter(d => d !== doc)] : (project?.documents || []);
    const seenParts = new Set();
    for (const d of docs) {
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
      const code = f.key || f.id || ("finding-" + (i + 1));
      const slug = "finding:" + String(code).replace(/\s+/g, "_").slice(0, 48);
      if (!match(slug, f.title, f.text, f.severity, "finding")) continue;
      out.push({
        kind: "finding", token: "@" + slug, label: f.title || code,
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
    if (!targetId) {
      throw Object.assign(Error("item_id or component_id is required and must be non-empty."), {rpcCode: -32602, code: "invalid_arguments"});
    }
    const items = doc.items || [];
    const byId = items.find(i => i.id === targetId);
    if (byId) return byId;
    const byRef = items.filter(i => i.kind === "part" && i.ref === targetId);
    if (byRef.length > 1) {
      throw Object.assign(
        Error("Multiple parts share designator " + targetId + " (" + byRef.map(p => p.id).join(", ") + "). Pass item_id to disambiguate."),
        {rpcCode: -32602, code: "ambiguous_target"}
      );
    }
    if (byRef.length === 1) return byRef[0];
    throw Object.assign(Error("Item not found: " + targetId), {rpcCode: -32002, code: "not_found"});
  }

  function validateFieldEdit(item, field, value) {
    if (!own(FIELD_KINDS, field)) {
      throw Object.assign(Error("Unsupported edit field: " + field), {rpcCode: -32602, code: "invalid_arguments"});
    }
    if (!FIELD_KINDS[field].has(item.kind)) {
      throw Object.assign(Error("Field " + field + " is not valid on " + item.kind + " (" + (item.ref || item.id) + ")."), {rpcCode: -32602, code: "invalid_arguments"});
    }
    if (field === "width") {
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1000) {
        throw Object.assign(Error("Field width must be a finite positive number."), {rpcCode: -32602, code: "invalid_arguments"});
      }
      return;
    }
    if (field === "x" || field === "y" || field === "angle") {
      if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > MAX_COORD) {
        throw Object.assign(Error("Field " + field + " must be a finite coordinate."), {rpcCode: -32602, code: "invalid_arguments"});
      }
      return;
    }
    if (typeof value !== "string" || value.length > 160) {
      throw Object.assign(Error("Field " + field + " must be a string up to 160 characters."), {rpcCode: -32602, code: "invalid_arguments"});
    }
    if (field === "ref" && !value.trim()) {
      throw Object.assign(Error("Component designator ref cannot be empty."), {rpcCode: -32602, code: "invalid_arguments"});
    }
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
      const prev = stagedOps[idx];
      const merged = {...prev};
      if (own(op, "after")) merged.after = op.after;
      else delete merged.after;
      const sameBeforeAfter = own(merged, "before") === own(merged, "after") &&
        JSON.stringify(merged.before) === JSON.stringify(merged.after);
      if (sameBeforeAfter) stagedOps.splice(idx, 1);
      else stagedOps[idx] = merged;
    }
  }

  function ensureCurrent(guard) {
    if (!guard()) {
      throw Object.assign(Error("The active project, draft, or revision changed. Stale result discarded."), {
        rpcCode: -32001, code: "stale_source"
      });
    }
  }

  async function dispatchTool(rt, name, args, guard) {
    const spec = TOOL_MAP.get(name);
    if (!spec) throw Object.assign(Error("Unknown tool: " + name), {rpcCode: -32601, code: "unknown_tool"});
    if (args !== undefined && !plain(args)) {
      throw Object.assign(Error("Tool arguments must be an object."), {rpcCode: -32602, code: "invalid_arguments"});
    }
    const input = args || {};
    ensureCurrent(guard);
    const {host, options, trustMode, emit} = rt;
    const project = host.project(), activeDoc = host.doc?.() || project?.documents?.[0] || null;
    if (!project || !activeDoc) {
      throw Object.assign(Error("No active design document is open."), {rpcCode: -32002, code: "no_document"});
    }
    const doc = resolveDoc(project, activeDoc, input.document_id);
    if (!doc) throw Object.assign(Error("Document not found: " + input.document_id), {rpcCode: -32002, code: "not_found"});
    if (typeof options.beforeTool === "function") {
      await options.beforeTool(name, input);
      ensureCurrent(guard);
    }

    if (name === "get_context") {
      return {
        projectId: project.id, projectName: project.name || "Untitled",
        documentId: doc.id, documentName: doc.name, documentKind: doc.kind,
        revision: host.revision?.() ?? 0, trustMode: trustMode(),
        selection: (host.selection?.() || []).slice(0, MAX_ROWS)
      };
    }
    if (name === "get_selection") {
      const ids = new Set(host.selection?.() || []);
      const items = (doc.items || []).filter(i => ids.has(i.id)).slice(0, MAX_ROWS)
        .map(i => ({id: i.id, kind: i.kind, ref: i.ref, value: i.value, net: i.net, layer: i.layer, x: i.x, y: i.y}));
      if (items.length) emit({type: "canvas_highlight", docId: doc.id, itemIds: items.map(i => i.id), label: "Agent · selection (" + items.length + ")"});
      return {documentId: doc.id, count: items.length, items};
    }
    if (name === "inspect_component") {
      const cid = typeof input.component_id === "string" ? input.component_id.trim() : "";
      if (!cid) throw Object.assign(Error("component_id is required."), {rpcCode: -32602, code: "invalid_arguments"});
      const part = (doc.items || []).find(i => i.kind === "part" && (i.id === cid || i.ref === cid));
      if (!part) throw Object.assign(Error("Component not found: " + cid), {rpcCode: -32002, code: "not_found"});
      emit({type: "canvas_highlight", docId: doc.id, itemIds: [part.id], label: "Agent · inspecting " + (part.ref || part.id)});
      return {documentId: doc.id, id: part.id, kind: part.kind, ref: part.ref, value: part.value, x: part.x, y: part.y, angle: part.angle, side: part.side, locked: !!part.locked};
    }
    if (name === "inspect_net") {
      const netName = typeof input.net === "string" ? input.net.trim() : "";
      if (!netName) throw Object.assign(Error("net is required."), {rpcCode: -32602, code: "invalid_arguments"});
      const low = netName.toLowerCase();
      const hits = (doc.items || []).filter(i => {
        const n = i.net || (G.Waffle?.netTagName ? G.Waffle.netTagName(i) : "");
        return typeof n === "string" && n.toLowerCase() === low;
      });
      emit({type: "canvas_highlight", docId: doc.id, itemIds: hits.slice(0, MAX_ROWS).map(i => i.id), net: netName, label: "Agent · net " + netName});
      return {documentId: doc.id, net: netName, count: hits.length, items: hits.slice(0, MAX_ROWS).map(i => ({id: i.id, kind: i.kind, layer: i.layer, width: i.width}))};
    }
    if (name === "query") {
      const limit = Math.max(1, Math.min(MAX_ROWS, Number.isFinite(input.limit) ? Math.floor(input.limit) : MAX_ROWS));
      const rows = (doc.items || []).filter(i => {
        if (input.kind && i.kind !== input.kind) return false;
        if (input.net && String(i.net || "").toLowerCase() !== String(input.net).toLowerCase()) return false;
        if (input.ref && String(i.ref || "").toLowerCase() !== String(input.ref).toLowerCase()) return false;
        if (input.layer && i.layer !== input.layer) return false;
        if (input.text) {
          const hay = [i.ref, i.value, i.net, i.text, i.kind].filter(Boolean).join(" ").toLowerCase();
          if (!hay.includes(String(input.text).toLowerCase())) return false;
        }
        return true;
      });
      const picked = rows.slice(0, limit);
      if (picked.length) emit({type: "canvas_highlight", docId: doc.id, itemIds: picked.map(i => i.id), label: "Agent · query (" + rows.length + ")"});
      return {documentId: doc.id, total: rows.length, truncated: rows.length > picked.length, rows: picked.map(i => ({id: i.id, kind: i.kind, ref: i.ref, value: i.value, net: i.net, layer: i.layer}))};
    }
    if (name === "list_findings") {
      const all = typeof options.findings === "function" ? await options.findings(doc) : [];
      ensureCurrent(guard);
      const filtered = input.severity ? all.filter(f => f.severity === input.severity) : all;
      const limit = Math.max(1, Math.min(MAX_ROWS, Number.isFinite(input.limit) ? Math.floor(input.limit) : MAX_ROWS));
      return {documentId: doc.id, total: filtered.length, findings: filtered.slice(0, limit)};
    }
    if (name === "propose_edit") {
      if (trustMode() === "read") {
        throw Object.assign(Error("Write tools are blocked in Read trust mode. Switch to Review or Write to propose edits."), {rpcCode: -32003, code: "read_only"});
      }
      const lockErr = checkWriteLock(project);
      if (lockErr) throw Object.assign(Error(lockErr.message), {rpcCode: -32003, code: lockErr.code});
      const item = resolveEditTarget(doc, input);
      if (item.locked === true || G.Waffle?.locks?.is?.(item)) {
        throw Object.assign(Error((item.ref || item.id) + " is locked and cannot be edited."), {rpcCode: -32003, code: "locked_object"});
      }
      rt.pruneStaleStaged();
      const ops = stageFieldOp(project, doc, item, input.field, input.value, host.defs?.());
      ensureCurrent(guard);
      if (!ops.length) return {staged: 0, totalStaged: rt.stagedOps.length, note: "Value is already " + input.value + "."};
      if (!rt.stagedOps.length) {
        rt.stagedRevision = host.revision?.() ?? 0;
        rt.stagedGuard = rt.captureStageGuard();
      }
      mergeStagedOps(rt.stagedOps, ops);
      const proposal = rt.buildProposal({tool: "agent.propose_edit", summary: "Staged agent edits"});
      if (proposal) emit({type: "proposal_staged", proposal, opsCount: rt.stagedOps.length});
      return {staged: ops.length, totalStaged: rt.stagedOps.length, documentId: doc.id, itemId: item.id};
    }
    throw Object.assign(Error("Unsupported tool: " + name), {rpcCode: -32601, code: "unknown_tool"});
  }

  function createSession(host, options = {}) {
    if (!host || typeof host.project !== "function") {
      throw Error("WaffleAgentBridge.createSession requires a host with project().");
    }
    const trustMode = () => options.trustMode?.() || options.trust || "review";
    const listeners = new Set();
    if (typeof options.onEvent === "function") listeners.add(options.onEvent);
    const emit = event => { for (const fn of listeners) fn(event); };
    const captureGuard = () => typeof options.isCurrent === "function"
      ? options.isCurrent
      : G.WaffleProjectSession.capture(host, {document: true, revision: true});
    const captureStageGuard = () => typeof options.isCurrent === "function"
      ? options.isCurrent
      : G.WaffleProjectSession.capture(host, {document: false, revision: true});

    const rt = {
      host, options, trustMode, emit, captureStageGuard,
      stagedOps: [],
      stagedRevision: host.revision?.() ?? 0,
      stagedGuard: null,
      pruneStaleStaged() {
        if (rt.stagedGuard && !rt.stagedGuard()) {
          rt.stagedOps.length = 0;
          rt.stagedGuard = null;
        }
      },
      buildProposal({tool = "agent.turn", summary = "Proposed agent edits"} = {}) {
        rt.pruneStaleStaged();
        if (!rt.stagedOps.length) return null;
        const project = host.project();
        return {
          format: "atrium-ai",
          version: 2,
          project: project?.name ?? "",
          document_ids: [...new Set(rt.stagedOps.map(op => op.document).filter(Boolean))],
          tool,
          summary,
          revision: rt.stagedRevision,
          ops: rt.stagedOps.map(op => JSON.parse(JSON.stringify(op)))
        };
      }
    };

    function finalizeProposal(meta) {
      rt.pruneStaleStaged();
      if (!rt.stagedOps.length) return null;
      const proposal = rt.buildProposal(meta);
      rt.stagedOps.length = 0;
      rt.stagedGuard = null;
      return proposal;
    }

    async function handleRequest(request) {
      if (!plain(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
        return reportError(request?.id ?? null, -32600, "Invalid JSON-RPC 2.0 request.");
      }
      const isNotification = !own(request, "id");
      const {id, method, params} = request;
      if (method === "notifications/initialized") return isNotification ? null : rpcOk(id, {});
      if (method === "ping") return isNotification ? null : rpcOk(id, {});
      if (method === "initialize") {
        return isNotification ? null : rpcOk(id, {
          protocolVersion: PROTOCOL_VERSION,
          serverInfo: {name: "waffle-eda-live", version: G.WaffleAbout?.VERSION || "0.8.9"},
          capabilities: {tools: {listChanged: false}}
        });
      }
      if (method === "tools/list") {
        if (isNotification) return null;
        const mode = trustMode();
        const tools = TOOLS.filter(t => mode !== "read" || t.readOnly)
          .map(({name, description, inputSchema}) => ({name, description, inputSchema}));
        return rpcOk(id, {tools});
      }
      if (method === "tools/call") {
        if (!plain(params) || typeof params.name !== "string") {
          return isNotification ? null : reportError(id, -32602, "tools/call requires params.name.");
        }
        const guard = captureGuard();
        try {
          const data = await dispatchTool(rt, params.name, params.arguments, guard);
          return isNotification ? null : rpcOk(id, {
            content: [{type: "text", text: JSON.stringify(data)}],
            structuredContent: data,
            isError: false
          });
        } catch (error) {
          return isNotification ? null : reportError(id, error.rpcCode || -32000, error.message || "Tool call failed.", error.code ? {code: error.code} : undefined);
        }
      }
      return isNotification ? null : reportError(id, -32601, "Method not found: " + method);
    }

    return Object.freeze({
      handleRequest,
      stagedCount: () => { rt.pruneStaleStaged(); return rt.stagedOps.length; },
      peekProposal: rt.buildProposal,
      finalizeProposal,
      clearStaged() { rt.stagedOps.length = 0; rt.stagedGuard = null; },
      on(fn) { listeners.add(fn); return () => listeners.delete(fn); }
    });
  }

  return Object.freeze({PROTOCOL_VERSION, TOOLS, createSession, mentionCandidates, extractMentions});
})();
