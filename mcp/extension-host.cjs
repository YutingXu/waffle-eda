"use strict";
// Dedicated Node child-process host for Waffle extensions and extension sheet widgets.
// Reuses WaffleExtensions, WaffleExtensionWidgets, WaffleAPI, WaffleProposal, and the
// non-DOM design modules. Each extension worker runs in its own unprivileged child
// process (mcp/extension-worker.cjs) over stdin/stdout NDJSON with env: {} and
// Node --permission --allow-fs-read=<extension-worker.cjs only>.
const path = require("node:path");
const {spawn} = require("node:child_process");
const {readFrame, writeExact} = require("./pipe-frames.js");

const WORKER_PATH = path.join(__dirname, "extension-worker.cjs");
const MAX_EXPORT_FILES = 64;
const MAX_EXPORT_FILE_BYTES = 8 * 1024 * 1024;
const MAX_EXPORT_TOTAL_BYTES = 32 * 1024 * 1024;

const CODEC = `const __enc = (k, v) => v instanceof ArrayBuffer ? {$ab: Array.from(new Uint8Array(v))} : ArrayBuffer.isView(v) ? {$view: v.constructor.name, $ab: Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))} : v;
const __dec = (k, v) => v && typeof v === "object" && Array.isArray(v.$ab) ? (b => v.$view ? new globalThis[v.$view](b) : b)(new Uint8Array(v.$ab).buffer) : v;`;
const {__enc, __dec} = new Function(CODEC + ";return {__enc,__dec};")();

const activeWorkers = new Set();

// The worker uses the permission flag this host was started with; board_runner._node_permission_flag
// chose the spelling this Node accepts.
function permissionFlag(execArgv) {
  const flag = execArgv.find(arg => arg === "--permission" || arg === "--experimental-permission");
  if (!flag) throw Error("The extension host was started without Node's permission model.");
  return flag;
}

function createWorkerProcess(source, config) {
  const child = spawn(process.execPath, [permissionFlag(process.execArgv), "--allow-fs-read=" + WORKER_PATH, WORKER_PATH], {
    stdio: ["pipe", "pipe", "pipe"],
    // On Windows libuv adds SYSTEMROOT and the other variables a process needs to start from this host's
    // environment, which board_runner.sandbox_env already reduced to exactly those.
    env: {},
  });
  activeWorkers.add(child);

  const outer = {
    onmessage: null,
    onerror: null,
    terminated: false,
    config,
    inline: false,
    // Its end is reported below, and mcp/extensions.py limits the whole call: a slow start (a cold disk, a virus scan) is no failure.
    reportsEnd: true,
    postMessage(m) {
      sendLine({t: "msg", text: JSON.stringify(m, __enc)});
    },
    terminate() {
      if (outer.terminated) return;
      outer.terminated = true;
      activeWorkers.delete(child);
      try { if (child.stdin.writable) child.stdin.write('{"t":"terminate"}\n'); } catch {}
      try { child.stdin.end(); } catch {}
      try { child.kill("SIGKILL"); } catch {}
    },
  };

  function sendLine(obj) {
    if (outer.terminated || !child.stdin.writable) return;
    try { child.stdin.write(JSON.stringify(obj) + "\n"); } catch {}
  }

  child.stdin.on("error", () => {});
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    if (outer.terminated) return;
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch (err) {
        outer.onerror?.({message: err?.message || String(err)});
        continue;
      }
      if (outer.terminated) return;
      if (m.t === "msg") outer.onmessage?.({data: JSON.parse(m.text, __dec)});
      else if (m.t === "error") outer.onerror?.({message: m.message || "Worker error"});
    }
  });
  child.on("error", err => {
    activeWorkers.delete(child);
    if (!outer.terminated) outer.onerror?.({message: err?.message || String(err)});
  });
  let said = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { said = (said + chunk).slice(0, 2000); });
  child.on("close", (code, signal) => {
    activeWorkers.delete(child);
    if (outer.terminated) return;
    const why = said.split("\n").map(line => line.trim()).filter(Boolean);
    outer.onerror?.({message: "The extension process ended " + (signal ? "on " + signal : "with exit code " + code) +
      (why.length ? ": " + (why.find(line => /^(\w*Error|FATAL ERROR)\b/.test(line)) || why[0]) : ".")});
  });

  sendLine({t: "init", source: String(source || "")});
  return outer;
}

function docFor(project, ref) {
  if (ref == null) {
    return project.documents.find(d => d.kind === "pcb") ||
      project.documents.find(d => d.kind === "schematic") ||
      project.documents[0] || null;
  }
  const hit = globalThis.Waffle.findDocument(project, ref);
  if (!hit) throw Object.assign(Error("The project has no document " + ref + "."), {code: "not_found"});
  return hit;
}

function hasCodeFieldOp(ops) {
  const CODE = globalThis.WaffleProposal?.CODE_FIELDS || new Set(["extensions", "scripts", "macros", "plugins", "hooks"]);
  for (const o of ops || []) {
    if ((o?.target === "project" || o?.target === "document") && Array.isArray(o.path) && CODE.has(String(o.path[0]))) {
      return String(o.path[0]);
    }
    if (o?.op === "add" && o?.target === "document" && o.value && Object.keys(o.value).some(k => CODE.has(k))) {
      return Object.keys(o.value).find(k => CODE.has(k));
    }
  }
  return null;
}

// The code-bearing field an extension's own edit wrote, or null. was, now: the design before and after it.
function changedCodeField(was, now) {
  const P = globalThis.WaffleProposal, before = new Map(was.documents.map(d => [d.id, d]));
  for (const [a, b] of [[was, now], ...now.documents.map(d => [before.get(d.id), d])])
    for (const field of P.CODE_FIELDS) if (!P.equal(a?.[field], b[field])) return field;
  return null;
}

function collectManifestSurfaces(manifests, idsOut, cmdsOut, widgetsOut) {
  for (const m of manifests) {
    if (!m || typeof m.id !== "string" || !m.id) continue;
    idsOut.add(m.id);
    const c = m.contributes || {};
    for (const cmd of c.commands || []) {
      if (typeof cmd?.command === "string" && cmd.command) cmdsOut.add(cmd.command);
    }
    for (const w of c.widgets || []) {
      if (typeof w?.id === "string" && w.id) widgetsOut.add("ext." + m.id + "." + w.id);
    }
  }
}

const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function cloneSafeJson(x, depth = 0, budget = {n: 0}) {
  if (depth > 12 || ++budget.n > 1000) return undefined;
  if (x === null || typeof x === "boolean" || (typeof x === "number" && Number.isFinite(x))) return x;
  if (typeof x === "string") return x.length <= 4096 ? x : undefined;
  if (Array.isArray(x)) {
    if (x.length > 64) return undefined;
    const out = [];
    for (const item of x) {
      const c = cloneSafeJson(item, depth + 1, budget);
      if (c === undefined) return undefined;
      out.push(c);
    }
    return out;
  }
  if (typeof x !== "object") return undefined;
  const proto = Object.getPrototypeOf(x);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const out = {};
  for (const k of Object.getOwnPropertyNames(x)) {
    if (FORBIDDEN_JSON_KEYS.has(k) || k.length > 256) return undefined;
    const c = cloneSafeJson(x[k], depth + 1, budget);
    if (c === undefined) return undefined;
    Object.defineProperty(out, k, {value: c, enumerable: true, writable: true, configurable: true});
  }
  return out;
}

function boundedSafeJson(x) {
  const c = cloneSafeJson(x);
  if (c === undefined) return undefined;
  const raw = JSON.stringify(c);
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > 16384) return undefined;
  return c;
}

function formatManifestMeta(manifest, {origin, hash, trusted, conflicted, enabled, status}) {
  const c = manifest.contributes || {};
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    origin,
    hash: hash || null,
    trusted: !!trusted,
    conflicted: !!conflicted,
    enabled: !!enabled,
    status: status || (trusted ? "inactive" : "blocked"),
    description: manifest.description || "",
    permissions: [...(manifest.permissions || [])],
    commands: (Array.isArray(c.commands) ? c.commands.slice(0, 128) : []).map(x => {
      const argsSchema = x.argsSchema && typeof x.argsSchema === "object" && !Array.isArray(x.argsSchema) ? boundedSafeJson(x.argsSchema) : undefined;
      const examples = Array.isArray(x.examples) && x.examples.length <= 16 ? boundedSafeJson(x.examples) : undefined;
      return {
        command: x.command,
        title: x.title,
        ...(x.when ? {when: x.when} : {}),
        ...(typeof x.description === "string" && x.description.length <= 2000 ? {description: x.description} : {}),
        ...(argsSchema ? {args_schema: argsSchema} : {}),
        ...(examples ? {examples} : {}),
      };
    }),
    widgets: (c.widgets || []).map(w => ({
      type: "ext." + manifest.id + "." + w.id,
      id: w.id,
      name: w.name,
      size: w.size,
      state_schema: w.state || {},
      default_state: Object.fromEntries(Object.entries(w.state || {}).map(([k, v]) => [k, v.type === "list" ? [] : v.default])),
      inputs: w.inputs || [],
      fallback: w.fallback,
    })),
    panels: (c.panels || []).map(p => ({id: p.id, title: p.title, ...(p.location ? {location: p.location} : {})})),
  };
}

function untrustedExtensionError(blocked) {
  if (blocked.conflicted) {
    return "Project extension " + blocked.id + " conflicts with an active extension or has a duplicate manifest.id and is quarantined.";
  }
  return "Project extension " + blocked.id + " is untrusted; pass --trust-extension " + blocked.id + "@" + blocked.hash + " to allow running it.";
}

async function run() {
  const frame = readFrame();
  if (!frame) throw Error("Missing extension host request.");
  const request = JSON.parse(frame.slots[0]);
  const projectText = frame.slots[1];
  for (const file of request.modules || []) require(file);

  const X = globalThis.WaffleExtensions;
  const W = globalThis.WaffleExtensionWidgets;
  const SW = globalThis.WaffleSheetWidgets;
  const A = globalThis.Waffle;
  const P = globalThis.WaffleProposal;

  let project = JSON.parse(projectText);
  const hadExtensionsProp = Object.hasOwn(project, "extensions");
  const originalProjectExtensions = Array.isArray(project.extensions) ? project.extensions : [];

  let currentDocId = docFor(project, request.document_id ?? null)?.id || null;
  let revision = 0;
  let projectChanged = false;
  const mode = request.mode || (request.read_only ? "read" : "proposal");
  const readOnly = !!request.read_only || mode === "read" || mode === "plan";
  const exportedFiles = [];
  let totalExportBytes = 0;
  const logs = [];
  const proposedEdits = [], notes = []; // notes: what followed the edits (WaffleCommit)
  let denial = null; // why the whole call is refused

  const trustedPinMap = new Map();
  const conflictedPins = new Set();
  for (const s of request.trusted_pins || []) {
    const idx = String(s).lastIndexOf("@");
    if (idx <= 0) continue;
    const id = s.slice(0, idx);
    const m = /^(?:sha256:)?([a-f0-9]{64})$/.exec(s.slice(idx + 1).toLowerCase());
    if (!m) continue;
    const hash = "sha256:" + m[1];
    if (trustedPinMap.has(id) && trustedPinMap.get(id) !== hash) {
      conflictedPins.add(id);
    } else {
      trustedPinMap.set(id, hash);
    }
  }
  for (const id of conflictedPins) trustedPinMap.delete(id);

  // Collect built-in + --extension surfaces BEFORE inspecting project.extensions so
  // untrusted project bundles cannot shadow or spoof built-ins or --extension packages.
  const activeIds = new Set();
  const activeCommands = new Set();
  const activeWidgetTypes = new Set();
  const builtinManifestList = (globalThis.WaffleBuiltinExtensionManifests || []).map(b => b?.manifest || b);
  const localPkgManifestList = [];
  for (const pkg of request.extension_packages || []) {
    try {
      const m = JSON.parse(pkg?.files?.["waffle-extension.json"] || "null");
      if (m && typeof m === "object") localPkgManifestList.push(m);
    } catch {}
  }
  collectManifestSurfaces([...builtinManifestList, ...localPkgManifestList], activeIds, activeCommands, activeWidgetTypes);

  const idCounts = new Map();
  for (const b of originalProjectExtensions) {
    const id = b?.manifest?.id;
    if (typeof id === "string" && id) idCounts.set(id, (idCounts.get(id) || 0) + 1);
  }

  const projectEntries = [];
  const runtimeProjectExtensions = [];
  for (const b of originalProjectExtensions) {
    try {
      const files = {...(b.files || {}), "waffle-extension.json": JSON.stringify(b.manifest)};
      X.validateManifest(b.manifest, files, {parked: true});
      const id = b.manifest.id;
      const hash = String(X._digest(b.manifest, b.files) || "").toLowerCase();
      const c = b.manifest.contributes || {};
      const isDuplicate = (idCounts.get(id) || 0) > 1;
      const collidesId = activeIds.has(id);
      const collidesCommand = (c.commands || []).some(cmd => activeCommands.has(cmd.command)) ||
        (b.manifest.activationEvents || []).some(ev => typeof ev === "string" && ev.startsWith("onCommand:") && activeCommands.has(ev.slice(10)));
      const collidesWidget = (c.widgets || []).some(w => activeWidgetTypes.has("ext." + id + "." + w.id));
      const conflicted = isDuplicate || collidesId || collidesCommand || collidesWidget;
      const isTrusted = !conflicted && trustedPinMap.get(id) === hash;
      projectEntries.push({id, manifest: b.manifest, hash, trusted: isTrusted, conflicted});
      if (!conflicted) runtimeProjectExtensions.push(b);
    } catch {}
  }

  // Quarantine duplicate / conflicting project bundles from runtime project.extensions
  // before X.attach runs syncProject(). Original project.extensions are restored on serialize.
  if (hadExtensionsProp || originalProjectExtensions.length) {
    project.extensions = runtimeProjectExtensions;
  }

  function serializeProjectIfChanged() {
    if (!projectChanged) return null;
    const out = {...project};
    if (hadExtensionsProp || originalProjectExtensions.length) {
      out.extensions = originalProjectExtensions;
    } else {
      delete out.extensions;
    }
    return JSON.stringify(out);
  }

  const refuse = error => { throw Object.assign(Error(error), {code: "invalid_arguments"}); };
  // An edit of an extension or a widget, as every host makes one (WaffleCommit): what follows it settles with it, a locked
  // object or a released design refuses it, and nothing of a refused one stays. A call that only reads lists what it
  // changed and takes it back. No extension writes a field that holds code.
  function runEdit(fn, label = "edit", touched, scope) {
    const C = globalThis.WaffleCommit, K = globalThis.WaffleHeadlessKeeper;
    A.locks.begin();
    const keeper = K.inPlace(project, P.changedDocuments);
    const work = C.begin(keeper, {doc: project.documents.find(d => d.id === currentDocId), documents: scope?.documents, scoped: !!scope, items: scope?.items});
    const {was} = work.state || {}, made = work.refused ? work : C.finish(work, {touched, change() {
      fn();
      A.validate(project, {normalize: false});
      const codeField = changedCodeField(was, project);
      if (codeField) refuse("Extensions cannot modify code-bearing field " + codeField + ".");
    }});
    if (made.refused?.code === "revision") {
      denial = Object.assign(Error(made.refused.reason + " Use run_command new_revision."), {code: "read_only_revision"});
      throw denial;
    }
    if (made.refused) refuse(made.refused.code === "locked" ? A.locks.headlessMessage(made.refused.items) : made.refused.reason);
    const {proposal} = P.build(was, project, {allowV1: false, summary: label}), said = K.notes(was, made);
    notes.push(...said);
    if (!proposal) return {notes: said};
    if (readOnly) { proposedEdits.push({label, total: proposal.ops.length, rows: P.inspect(proposal, was, 100)}); keeper.putBack(work.state, "rollback"); }
    else { projectChanged = true; revision++; X.notify("documentChanged"); }
    return {notes: said};
  }

  const host = {
    project: () => project,
    documentId: () => currentDocId,
    revision: () => revision,
    selection: () => new Set(),
    edit: runEdit,
    amend: runEdit,
    info: text => logs.push(String(text)),
    activate: id => { currentDocId = id; X.notify("activeDocumentChanged"); },
    runAction: action => { throw Error("UI action '" + action + "' is not available headlessly."); },
    exportFile: (name, text) => {
      const fileName = typeof name === "string" ? name : "";
      if (!fileName || fileName.length > 255 || fileName === "." || fileName === ".." || /[\\/\0]/.test(fileName)) {
        throw Object.assign(Error("Invalid exportFile name."), {code: "invalid_arguments"});
      }
      if (exportedFiles.length >= MAX_EXPORT_FILES) {
        throw Object.assign(Error("exportFile limit exceeded (max " + MAX_EXPORT_FILES + " files)."), {code: "invalid_arguments"});
      }
      const body = String(text ?? "");
      const byteLength = Buffer.byteLength(body, "utf8");
      if (byteLength > MAX_EXPORT_FILE_BYTES) {
        throw Object.assign(Error("exportFile size limit exceeded (max " + MAX_EXPORT_FILE_BYTES + " bytes)."), {code: "invalid_arguments"});
      }
      if (totalExportBytes + byteLength > MAX_EXPORT_TOTAL_BYTES) {
        throw Object.assign(Error("exportFile total byte limit exceeded (max " + MAX_EXPORT_TOTAL_BYTES + " bytes)."), {code: "invalid_arguments"});
      }
      totalExportBytes += byteLength;
      exportedFiles.push({name: fileName, text: body, byteLength});
      return true;
    },
    locate: () => {},
  };

  const consent = req => {
    if (req.kind === "install" || req.kind === "activate") {
      return Object.fromEntries((req.permissions || []).map(p => [p, !p.startsWith("network:") && p !== "run:external"]));
    }
    if (req.kind === "write" || req.kind === "review") {
      const codeField = hasCodeFieldOp(req.proposal.ops);
      if (codeField) denial = Error("Proposals cannot change " + codeField + ": it holds code the editor runs.");
      else if (readOnly) {
        // The proposal is made and taken back: refused for what it would be refused for, and listed with what follows it.
        try { runEdit(() => P.apply(project, req.proposal), req.label || "Proposed edit"); }
        catch (error) { denial = error; }
      }
      if (denial || readOnly) return req.kind === "write" ? "never" : false;
      return req.kind === "write" ? "once" : true;
    }
    return null;
  };

  X.attach(host, {createWorker: createWorkerProcess, consent, developerMode: true, heartbeatMs: 0});

  try {
    // Load local --extension directories via X.installDev (validates manifest & widget schema).
    const localManifests = new Map();
    for (const pkg of request.extension_packages || []) {
      const record = await X.installDev(pkg.files);
      localManifests.set(record.id, {manifest: record.manifest, hash: record.hash, path: pkg.path});
    }

    // Trust only non-conflicted project extensions whose registered hash exactly matches the pin.
    const listedBeforeTrust = new Map(X.list().map(r => [r.id, r]));
    const activeProjectMeta = new Map();
    for (const info of projectEntries) {
      if (info.conflicted) continue;
      if (info.trusted) {
        const row = listedBeforeTrust.get(info.id);
        if (row && row.origin === "project" && String(row.hash || "").toLowerCase() === info.hash) {
          await X.trust(info.id);
        } else {
          info.trusted = false;
        }
      }
      activeProjectMeta.set(info.id, info);
    }

    await X.readyNotebook();

    const builtinManifests = new Map((globalThis.WaffleBuiltinExtensionManifests || []).map(b => [b.manifest.id, b.manifest]));

    if (request.op === "list") {
      const listed = X.list();
      const extensions = [];
      for (const row of listed) {
        if (row.origin === "builtin") {
          const m = builtinManifests.get(row.id);
          if (m) extensions.push(formatManifestMeta(m, {origin: "builtin", hash: null, trusted: true, conflicted: false, enabled: row.enabled, status: row.status}));
        } else if (row.origin === "dev") {
          const info = localManifests.get(row.id);
          if (info) extensions.push({...formatManifestMeta(info.manifest, {origin: "local", hash: info.hash, trusted: true, conflicted: false, enabled: row.enabled, status: row.status}), path: info.path});
        } else if (row.origin === "project") {
          const info = activeProjectMeta.get(row.id);
          if (info) extensions.push(formatManifestMeta(info.manifest, {origin: "project", hash: info.hash, trusted: info.trusted, conflicted: false, enabled: row.enabled, status: row.status}));
        }
      }
      for (const info of projectEntries) {
        if (!info.conflicted) continue;
        extensions.push(formatManifestMeta(info.manifest, {
          origin: "project", hash: info.hash, trusted: false, conflicted: true, enabled: false, status: "blocked",
        }));
      }
      const seenWidgets = new Set();
      const widgetTypes = [];
      for (const ext of extensions) {
        for (const w of ext.widgets) {
          if (ext.conflicted && (activeWidgetTypes.has(w.type) || seenWidgets.has(w.type))) continue;
          seenWidgets.add(w.type);
          widgetTypes.push({...w, owner: ext.id, origin: ext.origin, trusted: ext.trusted, conflicted: !!ext.conflicted});
        }
      }
      return {ok: true, result: {extensions, widget_types: widgetTypes}};
    }

    const untrustedOwnerForCommand = cmd => {
      if (activeCommands.has(cmd)) return null;
      for (const info of projectEntries) {
        if (info.trusted) continue;
        const m = info.manifest;
        const owns = (m.contributes?.commands || []).some(c => c.command === cmd) ||
          (m.activationEvents || []).includes("onCommand:" + cmd);
        if (owns) return info;
      }
      return null;
    };

    const untrustedOwnerForWidget = type => {
      if (!String(type).startsWith("ext.")) return null;
      if (activeWidgetTypes.has(type)) return null;
      for (const info of projectEntries) {
        if (info.trusted) continue;
        if ((info.manifest.contributes?.widgets || []).some(w => "ext." + info.id + "." + w.id === type)) {
          return info;
        }
      }
      return null;
    };

    if (request.op === "execute") {
      const cmd = request.command;
      const blocked = untrustedOwnerForCommand(cmd);
      if (blocked) {
        return {ok: false, code: "untrusted_extension", error: untrustedExtensionError(blocked)};
      }
      const args = Array.isArray(request.args) ? request.args : [];
      let value;
      try { value = await X.execute(cmd, ...args); }
      catch (error) { if (!denial) throw error; }
      if (denial) return {ok: false, code: denial.code || "invalid_arguments", error: denial.message};
      const out = {
        command: cmd,
        value: value === undefined ? null : value,
        changed: projectChanged,
        mode,
        exported_files: exportedFiles,
        logs,
        ...(proposedEdits.length ? {proposed_edits: proposedEdits} : {}),
        ...(notes.length ? {notes} : {}),
      };
      return {ok: true, result: out, projectJson: serializeProjectIfChanged()};
    }

    if (request.op === "widget") {
      const defs = new Map(project.library.map(d => [d.id, d]));
      const calcMod = globalThis.WaffleCalculationRecords;
      const ctxFor = doc => {
        const calcRecords = calcMod?.forOutput ? calcMod.forOutput(project) : null;
        return {
          defs,
          calculationRecords: calcRecords?.sheet(doc) || new Map(),
          calculation: calcRecords?.lookup,
          calculators: globalThis.WaffleCalc,
          fields: globalThis.WaffleNoteFields,
          reviews: globalThis.WaffleReviewComments,
        };
      };
      if (request.subop === "render_batch") {
        const views = {};
        for (const entry of request.items || []) {
          const doc = project.documents.find(d => d.id === entry.doc_id);
          const item = doc?.items.find(i => i.id === entry.widget_id);
          if (!doc || !item) continue;
          const type = item.widget?.type;
          if (untrustedOwnerForWidget(type) || !W?.allowed?.(type)) {
            views[item.id] = SW.storedFallback(item);
            continue;
          }
          try {
            const res = await W.request(project, doc, item, ctxFor(doc), {type: "render"});
            views[item.id] = res?.view || SW.storedFallback(item);
          } catch {
            views[item.id] = SW.storedFallback(item);
          }
        }
        return {ok: true, result: {views}};
      }
      if (request.subop === "trigger") {
        let doc = request.document_id != null ? docFor(project, request.document_id) : null;
        let item = null;
        for (const d of doc ? [doc] : project.documents) {
          const hit = d.items.find(i => i.id === request.widget_id && SW.isWidget(i));
          if (hit) { doc = d; item = hit; break; }
        }
        if (!item) return {ok: false, code: "not_found", error: "Widget " + request.widget_id + " not found."};
        if (item.locked === true) return {ok: false, code: "invalid_arguments", error: "Widget " + item.id + " is locked."};
        const type = item.widget.type;
        if (!String(type).startsWith("ext.")) {
          return {ok: false, code: "invalid_arguments", error: "trigger applies only to extension widgets (ext.*)."};
        }
        const blocked = untrustedOwnerForWidget(type);
        if (blocked) {
          return {ok: false, code: "untrusted_extension", error: untrustedExtensionError(blocked)};
        }
        if (!W?.allowed?.(type)) {
          return {ok: false, code: "tool_failed", error: "Extension widget " + type + " is unavailable."};
        }
        const event = {
          type: request.event_type || "touch",
          ...(request.action_key ? {action: request.action_key} : {}),
          ...(request.key ? {key: request.key} : {}),
        };
        const ctx = ctxFor(doc);
        const res = await W.request(project, doc, item, ctx, event);
        runEdit(() => {
          const d = project.documents.find(d => d.id === doc.id), i = d.items.find(i => i.id === item.id);
          i.widget = {...i.widget, state: res.state};
        }, "Widget " + item.widget.type);
        const targetItem = {...item, widget: {...item.widget, state: res.state}};
        let viewRes = await W.request(project, doc, targetItem, ctx, {type: "render"});
        if (!viewRes) {
          await new Promise(r => setTimeout(r, (globalThis.WaffleExtensionWidgetDeclarations?.limits?.interval || 250) + 15));
          viewRes = await W.request(project, doc, targetItem, ctx, {type: "render"});
        }
        const view = viewRes?.view || SW.storedFallback(targetItem);
        return {
          ok: true,
          result: {
            widget_id: item.id,
            document_id: doc.id,
            type,
            state: res.state,
            view,
            changed: projectChanged,
            ...(mode === "plan" ? {mode: "plan", changes: proposedEdits.length} : {}),
            ...(notes.length ? {notes} : {}),
          },
          projectJson: serializeProjectIfChanged(),
        };
      }
      throw Error("Unknown widget subop: " + request.subop);
    }

    throw Error("Unknown extension host operation: " + request.op);
  } finally {
    try { X.shutdown(); } catch {}
    for (const child of [...activeWorkers]) {
      try { child.kill("SIGKILL"); } catch {}
    }
    activeWorkers.clear();
  }
}

if (require.main === module) {
  run().then(
    reply => {
      const head = JSON.stringify({ok: reply.ok, ...(reply.ok ? {result: reply.result} : {code: reply.code || "tool_failed", error: reply.error})});
      writeExact([head, "\n", reply.projectJson || ""]);
    },
    err => {
      writeExact([JSON.stringify({ok: false, code: err?.code || "tool_failed", error: err?.message || String(err)}), "\n"]);
    }
  );
} else {
  module.exports = {permissionFlag};
}
