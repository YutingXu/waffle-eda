"use strict";
// Dedicated Node child-process host for Waffle extensions and extension sheet widgets.
// Reuses AtriumExtensions, AtriumExtensionWidgets, AtriumAPI, AtriumProposal, and the
// non-DOM design modules. Extension code runs in an isolated node:vm realm with a
// JSON-only postMessage boundary (no fs, no require, no process, no network, no run:external).
const vm = require("node:vm");
const {readFrame, writeExact} = require("./pipe-frames.js");

const CODEC = `const __enc = (k, v) => v instanceof ArrayBuffer ? {$ab: Array.from(new Uint8Array(v))} : ArrayBuffer.isView(v) ? {$view: v.constructor.name, $ab: Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))} : v;
const __dec = (k, v) => v && typeof v === "object" && Array.isArray(v.$ab) ? (b => v.$view ? new globalThis[v.$view](b) : b)(new Uint8Array(v.$ab).buffer) : v;`;
const {__enc, __dec} = new Function(CODEC + ";return {__enc,__dec};")();

const BOOT = CODEC + `(function(){
  const post = globalThis.__hostPost; delete globalThis.__hostPost;
  const inbox = [];
  globalThis.self = globalThis;
  self.postMessage = m => post(JSON.stringify(m, __enc));
  self.addEventListener = (type, f) => { if (type === "message") inbox.push(f); };
  globalThis.__deliver = text => { const data = JSON.parse(text, __dec); for (const f of inbox) f({data}); };
  const nativeTimeout = setTimeout, live = new Map(); let id = 0, ticking = false, dead = false;
  const tick = () => { const now = Date.now(); for (const [k, t] of [...live]) if (t.at <= now && live.delete(k)) { if (t.every) live.set(k, {...t, at: now + t.every}); t.f(); } if (live.size && !dead) nativeTimeout(tick, 4); else ticking = false; };
  const add = (f, ms, every) => { if (dead) return 0; live.set(++id, {f, at: Date.now() + (ms || 0), every}); if (!ticking) { ticking = true; nativeTimeout(tick, 0); } return id; };
  globalThis.setTimeout = (f, ms) => add(f, ms, 0);
  globalThis.setInterval = (f, ms) => add(f, ms, Math.max(1, ms || 0));
  globalThis.clearTimeout = globalThis.clearInterval = k => { live.delete(k); };
  globalThis.__stopTimers = () => { dead = true; live.clear(); };
})();`;

function createRealmWorker(source, config) {
  const outer = {
    onmessage: null, onerror: null, terminated: false, config, inline: false,
    terminate() { this.terminated = true; stopTimers?.(); },
  };
  let stopTimers = null;
  const hostPost = text => {
    if (!outer.terminated) Promise.resolve().then(() => {
      if (!outer.terminated) outer.onmessage?.({data: JSON.parse(text, __dec)});
    });
  };
  let deliver;
  const ctx = vm.createContext({__hostPost: hostPost, setTimeout, clearTimeout, TextEncoder, TextDecoder});
  vm.runInContext(BOOT, ctx);
  deliver = vm.runInContext("__deliver", ctx);
  stopTimers = vm.runInContext("__stopTimers", ctx);
  vm.runInContext("delete globalThis.__deliver; delete globalThis.__stopTimers", ctx);
  vm.runInContext(source, ctx);
  outer.postMessage = m => {
    const text = JSON.stringify(m, __enc);
    Promise.resolve().then(() => { if (!outer.terminated) deliver(text); });
  };
  return outer;
}

function docFor(project, ref) {
  if (ref == null) {
    return project.documents.find(d => d.kind === "pcb") ||
      project.documents.find(d => d.kind === "schematic") ||
      project.documents[0] || null;
  }
  const low = String(ref).toLowerCase();
  const hit = project.documents.find(d => d.id === ref) ||
    project.documents.find(d => d.name === ref) ||
    project.documents.find(d => String(d.name || "").toLowerCase() === low);
  if (!hit) throw Object.assign(Error("The project has no document " + ref + "."), {code: "not_found"});
  return hit;
}

function hasCodeFieldOp(ops) {
  const CODE = globalThis.AtriumProposal?.CODE_FIELDS || new Set(["extensions", "scripts", "macros", "plugins", "hooks"]);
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

function formatManifestMeta(manifest, {origin, hash, trusted, enabled, status}) {
  const c = manifest.contributes || {};
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    origin,
    hash: hash || null,
    trusted: !!trusted,
    enabled: !!enabled,
    status: status || (trusted ? "inactive" : "blocked"),
    description: manifest.description || "",
    permissions: [...(manifest.permissions || [])],
    commands: (c.commands || []).map(x => ({command: x.command, title: x.title, ...(x.when ? {when: x.when} : {})})),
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

async function run() {
  const frame = readFrame();
  if (!frame) throw Error("Missing extension host request.");
  const request = JSON.parse(frame.slots[0]);
  const projectText = frame.slots[1];
  for (const file of request.modules || []) require(file);

  const X = globalThis.AtriumExtensions;
  const W = globalThis.AtriumExtensionWidgets;
  const SW = globalThis.AtriumSheetWidgets;
  const A = globalThis.Atrium;
  const P = globalThis.AtriumProposal;

  let project = JSON.parse(projectText);
  let currentDocId = docFor(project, request.document_id ?? null)?.id || null;
  let revision = 0;
  let projectChanged = false;
  const mode = request.mode || (request.read_only ? "read" : "proposal");
  const readOnly = !!request.read_only || mode === "read" || mode === "plan";
  const exportedFiles = [];
  const logs = [];
  const proposedEdits = [];
  let blockedReason = null;

  const trustedPinSet = new Set((request.trusted_pins || []).map(s => {
    const idx = String(s).lastIndexOf("@");
    return idx > 0 ? s.slice(0, idx) + "@" + s.slice(idx + 1).toLowerCase() : s;
  }));

  function runEdit(fn) {
    if (readOnly) {
      const trial = JSON.parse(JSON.stringify(project));
      const real = project;
      project = trial;
      try {
        fn();
        const ops = P.diff(real, trial);
        const codeField = hasCodeFieldOp(ops);
        if (codeField) throw Object.assign(Error("Extensions cannot modify code-bearing field " + codeField + "."), {code: "invalid_arguments"});
        if (ops.length) proposedEdits.push({label: "edit", total: ops.length, ops: ops.slice(0, 100)});
      } finally {
        project = real;
      }
      return;
    }
    const before = JSON.parse(JSON.stringify(project));
    try {
      fn();
      A.validate(project, {normalize: false});
      const ops = P.diff(before, project);
      const codeField = hasCodeFieldOp(ops);
      if (codeField) throw Object.assign(Error("Extensions cannot modify code-bearing field " + codeField + "."), {code: "invalid_arguments"});
      if (ops.length) {
        projectChanged = true;
        revision++;
        X.notify("documentChanged");
      }
    } catch (err) {
      project = before;
      throw err;
    }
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
      const body = String(text ?? "");
      exportedFiles.push({name: String(name), text: body, byteLength: Buffer.byteLength(body, "utf8")});
      return true;
    },
    locate: () => {},
  };

  const consent = req => {
    if (req.kind === "install" || req.kind === "activate") {
      return Object.fromEntries((req.permissions || []).map(p => [p, !p.startsWith("network:") && p !== "run:external"]));
    }
    if (req.kind === "write" || req.kind === "review") {
      const codeField = hasCodeFieldOp(req.proposal?.ops);
      if (codeField) {
        blockedReason = "Proposals cannot change " + codeField + ": it holds code the editor runs.";
        return req.kind === "write" ? "never" : false;
      }
      if (readOnly) {
        proposedEdits.push({label: req.label || "Proposed edit", total: req.total ?? req.rows?.length ?? 0, rows: (req.rows || []).slice(0, 100)});
        return req.kind === "write" ? "never" : false;
      }
      return req.kind === "write" ? "once" : true;
    }
    return null;
  };

  X.attach(host, {createWorker: createRealmWorker, consent, developerMode: true, heartbeatMs: 0});

  try {
    // Load local --extension directories via X.installDev (validates manifest & widget schema).
    const localManifests = new Map();
    for (const pkg of request.extension_packages || []) {
      const record = await X.installDev(pkg.files);
      localManifests.set(record.id, {manifest: record.manifest, hash: record.hash, path: pkg.path});
    }

    // Inspect project-bundled extensions without ever executing untrusted ones.
    const projectMeta = new Map();
    for (const b of project.extensions || []) {
      try {
        const files = {...(b.files || {}), "waffle-extension.json": JSON.stringify(b.manifest)};
        X.validateManifest(b.manifest, files, {parked: true});
        const hash = X._digest(b.manifest, b.files);
        const pin = b.manifest.id + "@" + hash.toLowerCase();
        const isTrusted = trustedPinSet.has(pin);
        projectMeta.set(b.manifest.id, {manifest: b.manifest, hash, trusted: isTrusted});
        if (isTrusted) await X.trust(b.manifest.id);
      } catch {}
    }

    await X.readyNotebook();

    const builtinManifests = new Map((globalThis.AtriumBuiltinExtensionManifests || []).map(b => [b.manifest.id, b.manifest]));

    if (request.op === "list") {
      const listed = X.list();
      const extensions = [];
      for (const row of listed) {
        if (row.origin === "builtin") {
          const m = builtinManifests.get(row.id);
          if (m) extensions.push(formatManifestMeta(m, {origin: "builtin", hash: null, trusted: true, enabled: row.enabled, status: row.status}));
        } else if (row.origin === "dev") {
          const info = localManifests.get(row.id);
          if (info) extensions.push({...formatManifestMeta(info.manifest, {origin: "local", hash: info.hash, trusted: true, enabled: row.enabled, status: row.status}), path: info.path});
        } else if (row.origin === "project") {
          const info = projectMeta.get(row.id);
          if (info) extensions.push(formatManifestMeta(info.manifest, {origin: "project", hash: info.hash, trusted: info.trusted, enabled: row.enabled, status: row.status}));
        }
      }
      const widgetTypes = [];
      for (const ext of extensions) {
        for (const w of ext.widgets) {
          widgetTypes.push({...w, owner: ext.id, origin: ext.origin, trusted: ext.trusted});
        }
      }
      return {ok: true, result: {extensions, widget_types: widgetTypes}};
    }

    const untrustedOwnerForCommand = cmd => {
      for (const [id, info] of projectMeta) {
        if (info.trusted) continue;
        const m = info.manifest;
        const owns = (m.contributes?.commands || []).some(c => c.command === cmd) ||
          (m.activationEvents || []).includes("onCommand:" + cmd);
        if (owns) return {id, ...info};
      }
      return null;
    };

    const untrustedOwnerForWidget = type => {
      if (!String(type).startsWith("ext.")) return null;
      for (const [id, info] of projectMeta) {
        if (info.trusted) continue;
        if ((info.manifest.contributes?.widgets || []).some(w => "ext." + id + "." + w.id === type)) {
          return {id, ...info};
        }
      }
      return null;
    };

    if (request.op === "execute") {
      const cmd = request.command;
      const blocked = untrustedOwnerForCommand(cmd);
      if (blocked) {
        return {
          ok: false, code: "untrusted_extension",
          error: "Project extension " + blocked.id + " is untrusted; pass --trust-extension " + blocked.id + "@" + blocked.hash + " to allow running it.",
        };
      }
      const args = Array.isArray(request.args) ? request.args : [];
      const value = await X.execute(cmd, ...args);
      if (blockedReason) return {ok: false, code: "invalid_arguments", error: blockedReason};
      const out = {
        command: cmd,
        value: value === undefined ? null : value,
        changed: projectChanged,
        mode,
        exported_files: exportedFiles,
        logs,
        ...(proposedEdits.length ? {proposed_edits: proposedEdits} : {}),
      };
      return {ok: true, result: out, projectJson: projectChanged ? JSON.stringify(project) : null};
    }

    if (request.op === "widget") {
      const defs = new Map(project.library.map(d => [d.id, d]));
      const calcMod = globalThis.AtriumCalculationRecords;
      const ctxFor = doc => {
        const calcRecords = calcMod?.forOutput ? calcMod.forOutput(project) : null;
        return {
          defs,
          calculationRecords: calcRecords?.sheet(doc) || new Map(),
          calculation: calcRecords?.lookup,
          calculators: globalThis.AtriumCalc,
          fields: globalThis.AtriumNoteFields,
          reviews: globalThis.AtriumReviewComments,
        };
      };
      if (request.subop === "render_batch") {
        const views = {};
        for (const entry of request.items || []) {
          const doc = project.documents.find(d => d.id === entry.doc_id);
          const item = doc?.items.find(i => i.id === entry.widget_id);
          if (!doc || !item) continue;
          const type = item.widget?.type;
          if (!W?.allowed?.(type)) {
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
          return {
            ok: false, code: "untrusted_extension",
            error: "Project extension " + blocked.id + " is untrusted; pass --trust-extension " + blocked.id + "@" + blocked.hash + " to allow running it.",
          };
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
        const targetItem = mode === "plan" ? JSON.parse(JSON.stringify(item)) : item;
        targetItem.widget.state = res.state;
        if (mode !== "plan") {
          projectChanged = true;
          A.validate(project, {normalize: false});
        }
        let viewRes = await W.request(project, doc, targetItem, ctx, {type: "render"});
        if (!viewRes) {
          await new Promise(r => setTimeout(r, (globalThis.AtriumExtensionWidgetDeclarations?.limits?.interval || 250) + 15));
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
            ...(mode === "plan" ? {mode: "plan", changes: 1} : {}),
          },
          projectJson: projectChanged ? JSON.stringify(project) : null,
        };
      }
      throw Error("Unknown widget subop: " + request.subop);
    }

    throw Error("Unknown extension host operation: " + request.op);
  } finally {
    try { X.shutdown(); } catch {}
  }
}

run().then(
  reply => {
    const head = JSON.stringify({ok: reply.ok, ...(reply.ok ? {result: reply.result} : {code: reply.code || "tool_failed", error: reply.error})});
    writeExact(head + "\n" + (reply.projectJson || ""));
  },
  err => {
    writeExact(JSON.stringify({ok: false, code: err?.code || "tool_failed", error: err?.message || String(err)}) + "\n");
  }
);
