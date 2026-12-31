"use strict";
// The bridge between a local agent and the open project (WaffleAgentBridge): MCP over JSON-RPC, DOM-free. The tools are
// WaffleAgentTools'. Those of the design, reads, changes and analyses alike, run on the question's draft (agent-draft.js); the
// page answers for the screen, datasheets, simulation and figures. Modes and locks are enforced here. Also the @mentions and
// #queries of the composer.
if (typeof require === "function") {
  if (!globalThis.WaffleBase64) require("../../shared/encoding-crypto/base64.js");
  if (!globalThis.WaffleRevisionRecord) require("../../kernel/records/revision-record.js");
  if (!globalThis.WaffleProjectSession) require("../../kernel/runtime/project-session.js");
  if (!globalThis.WaffleProposal) require("../../kernel/transactions/proposal.js");
  if (!globalThis.WaffleAgentTools) require("./agent-tools.js");
  if (!globalThis.WaffleGenericParts) require("../library/generic-parts.js");
  if (!globalThis.WaffleChangeTitles) require("./change-titles.js");
  if (!globalThis.WaffleAgentSteps) require("./agent-steps.js");
  if (!globalThis.WaffleAgentArtifact) require("./agent-artifact.js");
  if (!globalThis.WaffleAgentProblems) require("./agent-problems.js");
}
globalThis.WaffleAgentBridge = (() => {
  const G = globalThis, T = G.WaffleAgentTools;
  const PROTOCOL_VERSION = "2025-03-26";
  const MAX_ROWS = 64, MAX_HEADINGS = 200, MAX_DATASHEET_BYTES = 32 * 1024;
  const MAX_SNIP_BYTES = 1_500_000, MAX_ARTIFACTS_PER_TURN = 6;
  const FULL_REGION = [0, 0, 1e6, 1e6];
  const QUERY_PRESETS = Object.freeze([
    {token: "#IsPart", detail: "All components on active document"},
    {token: "#IsTrack", detail: "All routed copper tracks"},
    {token: "#IsVia", detail: "All vias"},
    {token: "#IsPad", detail: "All pads"},
    {token: "#IsPolygon", detail: "All copper polygon pours"},
    {token: "#InNet('GND')", detail: "Objects belonging to a named net"},
    {token: "#OnLayer('F.Cu')", detail: "Objects on the top copper layer"},
    {token: "#Locked", detail: "Locked objects"}
  ]);
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const rpcOk = (id, result) => ({jsonrpc: "2.0", id: id ?? null, result});
  const reportError = (id, code, message) => ({jsonrpc: "2.0", id: id ?? null, error: {code, message}});
  const itemNet = item => item.net || (G.Waffle?.netTagName ? G.Waffle.netTagName(item) : "");
  const docOrder = (project, doc) => doc ? [doc, ...(project?.documents || []).filter(d => d !== doc)] : (project?.documents || []);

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

  /** Why the agent may not change the design, {code, message}, or null. Also what the trust modes of the view ask. */
  function writeLockReason(project, host = null) {
    const said = code => ({code, message: T.refused(code).reason});
    if (host?.isMirror?.() === true || G.WaffleProjectWindowClient?.isMirror?.() === true) return said("mirror");
    if (host?.folderProject?.()?.readOnly) return said("folder");
    if (project && G.WaffleRevisionRecord.locked(project)) return {code: "released", message: G.WaffleRevisionRecord.message(project)};
    return project?.atriumCompat?.readOnly ? said("imported") : null;
  }

  // ------------------------------------------------------------------ @mention & #query context extraction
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

  const inOrder = new Intl.Collator("en", {numeric: true}); // R2 before R10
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
    return [...nets.values()].sort((a, b) => inOrder.compare(a.name, b.name));
  }

  /** What "@" and the typed letters may mean: the name itself first (3V3 is also +3V3), then names that start so, names that hold it, and what else is known of a thing. */
  function mentionCandidates(query, {project, doc, findings = []} = {}, limit = 32) {
    const q = String(query || "").replace(/^@/, "").trim().toLowerCase();
    const ranked = [[], [], [], []];
    const put = (names, words, row) => {
      const has = names.filter(Boolean).map(name => String(name).toLowerCase()).flatMap(name => /^[+~/]./.test(name) ? [name, name.slice(1)] : name);
      const rank = has.includes(q) ? 0 : has.some(name => name.startsWith(q)) ? 1 : has.some(name => name.includes(q)) ? 2 : words.some(word => String(word || "").toLowerCase().includes(q)) ? 3 : -1;
      if (rank >= 0) ranked[rank].push(row);
    };
    const seenParts = new Set();
    for (const d of docOrder(project, doc)) {
      for (const item of (d.items || []).filter(i => i.kind === "part" && i.ref).sort((a, b) => inOrder.compare(a.ref, b.ref))) {
        const key = d.id + ":" + item.ref.toLowerCase();
        if (seenParts.has(key)) continue;
        seenParts.add(key);
        put([item.ref], [item.value], {
          kind: "part", token: "@" + item.ref, label: item.ref,
          detail: [item.value, d.name].filter(Boolean).join(" · "),
          icon: "chip", docId: d.id, itemId: item.id, ref: item.ref
        });
      }
    }
    for (const n of collectNetNames(project, doc)) {
      put([n.name], [], {
        kind: "net", token: "@" + n.name, label: n.name,
        detail: "Net · " + n.docName,
        icon: "netlabel", docId: n.docId, net: n.name, itemIds: n.itemIds.slice(0, 16)
      });
    }
    for (const d of project?.documents || []) {
      const slug = String(d.name || d.id).replace(/\s+/g, "_");
      put([d.name, slug], [], {
        kind: "sheet", token: "@" + slug, label: d.name || d.id,
        detail: d.kind === "pcb" ? "Board" : "Schematic",
        icon: d.kind === "pcb" ? "board" : "schematic", docId: d.id
      });
    }
    for (const ds of datasheetList(project)) {
      if (!ds?.id) continue;
      const slug = String(ds.title || ds.id).replace(/\s+/g, "_").slice(0, 48);
      put([ds.title, slug, "datasheet:" + slug], [ds.id], {
        kind: "datasheet", token: "@datasheet:" + slug, label: ds.title || ds.id,
        detail: "Datasheet" + (ds.pageCount ? " · " + ds.pageCount + " pp." : ""),
        icon: "paperclip", datasheetId: ds.id
      });
    }
    for (let i = 0; i < findings.length; i++) {
      const f = findings[i];
      if (!f) continue;
      const token = findingToken(f, "finding-" + (i + 1));
      put([token.slice(1), f.title], [f.text, f.severity], {
        kind: "finding", token, label: f.title || token.slice("@finding:".length),
        detail: [f.severity, f.text].filter(Boolean).join(" · "), summary: f.text,
        icon: "bolt", docId: f.documentId ?? doc?.id ?? null, finding: f
      });
    }
    return [...Map.groupBy(ranked.flat().slice(0, limit), row => row.kind).values()].flat();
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

  // ------------------------------------------------------------------ the tools of the page
  const refuse = (code, name) => { throw Object.assign(Error(code), {refusal: T.refused(code, name)}); };
  const fail = sentence => { throw Object.assign(Error(sentence), {refusal: T.refused(sentence)}); };
  const need = async name => G[name] || await G.WaffleLazy.need(name) || refuse("unavailable", name.replace(/^Waffle/, ""));

  /** Runs work on a datasheet of the project, by its ID alone. region: what the call gave, or the whole page. */
  async function reading(rt, {id, region = FULL_REGION}, work) {
    const D = await need("WaffleDatasheets"), project = rt.current(), ref = datasheetList(project).find(r => r.id === id) || refuse("not_found", id);
    if (region[2] <= region[0] || region[3] <= region[1]) fail("region goes from its left and top edge to its right and bottom edge.");
    const reader = await D.createReader(ref, {load: D.loadFor?.(project.id, rt.host), current: rt.isCurrent});
    try { return {id: ref.id, ...await work(reader, region)}; }
    finally { try { reader?.close?.(); } catch { /* silent: best-effort-cleanup */ } }
  }

  /** What the agent hears of an error. A fault of the program is for a developer too. */
  function report(error) {
    if (!error.refusal) console.error(error);
    return error.refusal || T.refused(error);
  }

  const NEEDS = {dc: ["source", "start", "stop", "step"], ac: ["fstart", "fstop"], tran: ["tstop", "tstep"]}, POINTS = 60;
  /** What the simulator found, short enough to read: of each curve its range, its end, and some of its points. */
  function told({netlist, stats, x, signals, powerLoss, ...answer}) {
    const fine = v => typeof v === "number" ? Number(v.toPrecision(6)) : Array.isArray(v) ? v.map(fine) : plain(v) ? Object.fromEntries(Object.entries(v).map(([k, y]) => [k, fine(y)])) : v;
    if (!x) return fine(answer);
    const last = x.length - 1, at = [...new Set(Array.from({length: Math.min(POINTS, x.length)}, (_, i) => Math.round(i * last / Math.max(1, Math.min(POINTS, x.length) - 1))))], some = list => at.map(i => list[i]);
    const curve = list => { let min = Infinity, max = -Infinity; for (const v of list) { if (v < min) min = v; if (v > max) max = v; } return {min, max, last: list[last], points: some(list)}; };
    return fine({...answer, count: x.length, x: some(x), signals: Object.fromEntries(Object.entries(signals || {}).map(([net, s]) => [net, Array.isArray(s) || ArrayBuffer.isView(s) ? curve([...s]) : Object.fromEntries(Object.entries(s).map(([k, v]) => [k, curve([...v])]))]))});
  }

  // What only the page has: the screen, the selection and the mode, the datasheets, the simulator, and figures.
  const PAGE = {
    async get_context(rt, input) {
      const answer = await onDraft(rt, "get_context", input), {host} = rt, project = rt.current(), open = host.doc?.(), chosen = new Set(host.selection?.() || []);
      if (answer.refused) return answer;
      const picked = (open?.items || []).filter(i => chosen.has(i.id)).map(i => G.WaffleNavCommon.asShown(host, open, i)), lock = writeLockReason(project, host), mode = rt.mode();
      return {...answer, open: open && {id: open.id, kind: open.kind, name: open.name},
        selected: {total: picked.length, items: picked.slice(0, MAX_ROWS).map(i => ({id: i.id, kind: i.kind, name: i.ref || itemNet(i) || i.name || i.text, value: i.value, layer: i.layer}))},
        mode, may_change: mode !== "read" && !lock, ...(lock && {why_not: lock.message})};
    },
    /** The problems of the open design, as the status bar counts them and the Messages panel names them. */
    async list_problems(rt, {document_id, type, severity, limit, offset}) {
      const C = await need("WaffleChecks"), project = rt.current(), doc = document_id == null ? null : G.Waffle.findDocument(project, document_id) || refuse("not_found", document_id);
      const {findings, review, unopened, left} = C.listed(project), unread = [C.status(), C.unchecked()?.text, C.note(), unopened.length && C.unopenedText(unopened), C.leftText(left)].filter(Boolean);
      const all = [...findings, ...review.map(r => ({check: r.check, severity: "warning", doc: r.doc, objects: r.objects, at: r.record?.at ? [{point: r.record.at, doc: r.doc}] : [], text: C.reviewText(r)}))];
      const {typeOf} = G.WaffleAgentProblems, types = new Set([...all, ...G.WaffleFindings.checks().map(({id}) => ({check: id}))].map(v => typeOf(v.check)));
      if (type && !types.has(typeOf(type))) fail("list_problems has no type " + type + ". The list has " + ([...new Set(all.map(v => typeOf(v.check)))].join(", ") || "no problems") + ".");
      const about = v => !doc || v.doc === doc.id || v.objects.some(o => o.doc === doc.id), on = v => about(v) && (!severity || v.severity === severity) && (!type || typeOf(v.check) === typeOf(type));
      return {...G.WaffleAgentProblems.told(all.filter(on), {limit, offset, fit: G.WaffleAgentProblems.LONG}, [project]), ...(unread.length && {not_checked: unread})};
    },
    async spice_sim(rt, {analysis = "op", ...given}) {
      const lacks = (NEEDS[analysis] || []).filter(key => given[key] == null);
      if (lacks.length) fail(analysis + " needs " + lacks.join(", ") + ".");
      const X = await need("WaffleExtensions"), design = rt.draft?.project() ?? rt.current();
      if (!X.attached) refuse("unavailable", "SPICE");
      const {currents, devices, ...answer} = told(await X.executeOn(design, "spice.simulate", {...(analysis === "ac" && {points: 20}), ...given, analysis, engine: "builtin"}));
      if (analysis !== "op" || !given.probes?.length) return {...answer, ...(currents && {currents}), ...(devices && {devices})};
      const asked = new Set(given.probes.map(net => net.toLowerCase())); // the operating point holds every node
      return {...answer, nodes: Object.fromEntries(Object.entries(answer.nodes).filter(([net]) => asked.has(net.toLowerCase())))};
    },
    datasheet_list(rt) {
      const datasheets = datasheetList(rt.current()).map(r => ({id: r.id, title: r.title || r.id, ...(r.pageCount && {pages: r.pageCount})}));
      return {count: datasheets.length, datasheets};
    },
    datasheet_outline: (rt, input) => reading(rt, input, async reader => {
      const {items, truncated} = await reader.outline(), {pages} = await reader.info(), rows = (list, level) => list.flatMap(({title, page, items}) => [{title, page, level}, ...rows(items, level + 1)]), all = rows(items, 1);
      return {pages, outline: all.slice(0, MAX_HEADINGS), ...((truncated || all.length > MAX_HEADINGS) && {truncated: true}), ...(!all.length && {note: "This PDF has no table of contents. Find the page with datasheet_search."})};
    }),
    datasheet_search: (rt, input) => reading(rt, input, async reader => {
      const start = input.start ?? 1, r = await reader.search({query: input.query, start, maxPages: input.max_pages ?? 20, limit: 40}), last = r.nextPage ? r.nextOffset ? r.nextPage : r.nextPage - 1 : r.pages;
      return {query: input.query, pages: r.pages, searched: [start, last], total: r.matches.length, matches: r.matches.map(({page, excerpt}) => ({page, excerpt})), ...(r.nextPage && {next_page: r.nextPage}),
        ...(r.partial && {note: "Some pages hold more text than was searched."}),
        ...(!r.matches.length && {note: "Pages " + start + " to " + last + " of " + r.pages + " do not hold these words together. Try one word of them, or look at the page: text in a drawing is not found."})};
    }),
    datasheet_read_text: (rt, input) => reading(rt, input, async (reader, region) => {
      const fields = (await reader.text({page: input.page, region}))?.fields || [];
      return {page: input.page, ...truncateBytes(fields.map((f, i) => (f.text || "") + (i === fields.length - 1 ? "" : f.endLine ? "\n" : " ")).join("").trim(), MAX_DATASHEET_BYTES)};
    }),
    datasheet_read_table: (rt, input) => reading(rt, input, async (reader, region) => {
      const {rows = [], partial} = (await reader.table({page: input.page, region})) || {};
      return {page: input.page, rows: rows.slice(0, 120), partial: !!partial || rows.length > 120};
    }),
    datasheet_snip_image: (rt, input) => reading(rt, input, async (reader, region) => {
      const {png} = (await reader.snip({page: input.page, region, side: input.side ?? 640})) || {}, bytes = png instanceof Uint8Array ? png : new Uint8Array(png || 0);
      if (bytes.length > MAX_SNIP_BYTES) refuse("payload_too_large");
      return {page: input.page, _mcpImage: {mimeType: "image/png", data: G.WaffleBase64.encode(bytes)}};
    }),
    async render_artifact(rt, input) {
      if (rt.artifacts >= MAX_ARTIFACTS_PER_TURN) refuse("rate_limited");
      let artifact;
      try { artifact = G.WaffleAgentArtifact.normalizeSpec(input); } catch (error) { fail(error.message); }
      rt.artifacts++;
      const outcome = G.WaffleAgentArtifact.outcome(artifact.id);
      rt.emit({type: "artifact_created", artifact});
      const seen = await outcome;
      rt.current();
      if (seen?.error) { rt.emit({type: "artifact_failed", artifact}); fail("The figure could not be drawn and was taken out: " + seen.error); }
      const notes = [!seen && "No window shows the figure yet, so it is not known whether it can be drawn.", seen?.cut && "It is too tall for the conversation: only its top shows, and the rest in a pane. Leave a block out.",
        seen?.missing.length && "Not in this project: " + seen.missing.join(", ") + "."].filter(Boolean);
      return {rendered: !!seen, title: artifact.title, placement: artifact.placement, ...(notes.length && {notes})};
    }
  };

  // ------------------------------------------------------------------ the draft
  /** A tool of the draft (agent-draft.js). Its steps are the suggestion of this question. It follows the edits of the
   *  user, so only another project or draft of it ends it (rt.current). */
  async function onDraft(rt, tool, input, hear) {
    const D = await need("WaffleAgentDraft"), draft = rt.draft ??= D.open(rt.from), before = draft.steps(), answer = await draft.run(tool, input, hear);
    if (rt.draft === draft && draft.steps() !== before) rt.emit({type: "proposal_staged", proposal: {version: 2, ops: G.WaffleProposal.compose(draft.steps().map(s => s.ops))}});
    return answer;
  }

  /** What an answer is about, for the mark on the canvas: {docId, itemIds?, net?, bounds?}, on the open document where it can. */
  function subject(name, input, a, {documents}, open) {
    const idOf = key => G.Waffle.findDocument({documents}, key)?.id;   // an answer names a document
    const near = rows => rows?.find(r => idOf(r.document_id) === open) ?? rows?.[0], on = (row, more) => row && {docId: idOf(row.document_id), ...more(row)};
    if (name === "inspect_part") return on(near(a.places), place => ({itemIds: [place.id]}));
    if (name === "inspect_net" || name === "show_picture" && input.net) return on(near(a.places) ?? a, () => ({net: a.net ?? input.net}));
    if (name === "find_objects") return on(near(a.rows), row => ({itemIds: a.rows.filter(r => r.document_id === row.document_id).slice(0, MAX_ROWS).flatMap(r => r.id ?? [])}));
    const found = name === "run_drc" && [a.introduced, a.open].flatMap(l => l?.items ?? []).find(v => v.at);
    return found ? on(a, () => ({bounds: [found.at[0] - 1, found.at[1] - 1, found.at[0] + 1, found.at[1] + 1]})) : null;
  }

  async function runTool(rt, asked, args, hear) {
    const name = T.current(asked), input = T.given(name, args), wrong = T.check(name, input, rt.mode());
    if (wrong) return wrong;
    const project = rt.current();
    if (!project?.documents?.length) return T.refused("no_document");
    const lock = !T.allowed(name, "read") && !T.looks(name, input) && writeLockReason(project, rt.host);
    if (lock) return T.refused(lock.message);
    // What a page reads, a datasheet above all, was written by others, as the names in a design were.
    const answer = await (Object.hasOwn(PAGE, name) ? {...name !== "render_artifact" && {untrusted_design_text: true}, ...await PAGE[name](rt, input)} : onDraft(rt, name, input, hear));
    rt.current();
    const mark = !answer.refused && subject(name, input, answer, project, rt.host.doc?.()?.id);
    if (mark) rt.emit({type: "canvas_highlight", ...mark});
    return answer;
  }

  // ------------------------------------------------------------------ MCP
  // The answer as MCP has it: as text once, since each token costs the agent time, and a picture as a picture.
  function contentOf({_mcpImage: picture, ...answer}) {
    const text = {type: "text", text: JSON.stringify(answer)};
    return {content: picture ? [{type: "image", data: picture.data, mimeType: picture.mimeType}, text] : [text], isError: !!answer.refused};
  }

  /** hear({progress} | {did}): how far the call is, and the title of the step that it made. */
  async function handleSessionRequest(rt, request, hear) {
    if (!plain(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return reportError(request?.id ?? null, -32600, "Invalid JSON-RPC 2.0 request.");
    }
    const {id, method, params} = request, reply = msg => own(request, "id") ? msg : null; // (a notification has no answer)
    if (method === "notifications/initialized" || method === "ping") return reply(rpcOk(id, {}));
    if (method === "initialize") {
      return reply(rpcOk(id, {
        protocolVersion: PROTOCOL_VERSION,
        serverInfo: {name: "waffle-eda-live", version: G.WaffleAbout?.VERSION || "0.8.10"},
        capabilities: {tools: {listChanged: false}}
      }));
    }
    if (method === "tools/list") return reply(rpcOk(id, {tools: T.list(rt.mode())}));
    if (method !== "tools/call") return reply(reportError(id, -32601, "Method not found: " + method));
    if (!plain(params) || typeof params.name !== "string") return reply(reportError(id, -32602, "tools/call requires params.name."));
    let answer;
    try { answer = await runTool(rt, params.name, params.arguments ?? {}, progress => hear?.({progress})); }
    catch (error) { answer = report(error); }
    if (answer.step && !answer.undone) hear?.({did: answer.step.title});
    return reply(rpcOk(id, contentOf(answer)));
  }

  /** The tools for one view of the editor. host: WaffleNavHost. on(fn): what the canvas and the conversation show of the work
   *  ("canvas_highlight", "proposal_staged", "artifact_created"). A question begins with begin() and ends with finish() or clear(). */
  function createSession(host, options = {}) {
    const listeners = new Set(options.onEvent ? [options.onEvent] : []), capture = () => G.WaffleProjectSession.capture(host, {object: false});
    const rt = {
      host, options, draft: null, from: undefined, artifacts: 0, isCurrent: capture(),
      mode: () => options.trustMode?.() || "read",
      emit: event => { for (const fn of listeners) fn(event); },
      /** The open project, while it is the one of this question. */
      current: () => rt.isCurrent() ? host.project() : refuse("stale_source")
    };
    function clear() { rt.draft?.close(); Object.assign(rt, {draft: null, from: undefined, artifacts: 0, isCurrent: capture()}); }
    const steps = () => rt.isCurrent() && rt.draft?.changed() ? rt.draft.steps() : null; // none while they are what it started from
    return Object.freeze({
      handleRequest: (request, hear) => handleSessionRequest(rt, request, hear),
      /** A question starts, from the steps of the suggestion that waits (WaffleAgentSteps.goOn): its worker starts too, while the agent still reads. */
      begin(from) { clear(); rt.from = from; onDraft(rt, "get_context", {}).catch(() => { /* silent: probe (the first tool of the agent says what is wrong) */ }); },
      hasSteps: () => !!steps()?.length,
      /** Ends the question: {proposal, draft: its steps} (WaffleAgentSteps), {suggestionRefused} with the reason, {} where all
       *  was taken back, or null where it left the draft as it was. */
      finish(head) {
        const made = steps(), project = host.project();
        clear();
        if (!made) return null;
        try { const proposal = made.length && G.WaffleAgentSteps.suggestion({steps: made}, project, head, G.WaffleNavHost.units()); return proposal ? {proposal, draft: made} : {}; }
        catch (error) { return {suggestionRefused: report(error).reason}; }
      },
      clear,
      on(fn) { listeners.add(fn); return () => listeners.delete(fn); }
    });
  }

  return Object.freeze({
    PROTOCOL_VERSION, MAX_ARTIFACTS_PER_TURN, MAX_SNIP_BYTES, writeLockReason, findingToken,
    createSession, mentionCandidates, queryCandidates
  });
})();
