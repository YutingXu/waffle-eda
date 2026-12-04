"use strict";

if (!globalThis.WaffleSHA256 && typeof require === "function") require("../../shared/encoding-crypto/sha256.js");
if (!globalThis.WaffleLibraryPairing && typeof require === "function") require("./library-pairing.js");
// Library store: content hashes, readable revisions, the project's 3D model blob table, library
// health checks and the per-component record layer used by the shared group library.
// DOM-free; loads with the Library panel (app/lazy.js "WaffleLibrary") and in MCP and tests.
//
//   sha256(text), canonical(value)          SHA-256 (UTF-8) and sorted-key JSON
//   contentHash(def, project?)               SHA-256 of a def's canonical content (id, provenance and
//                                            revision left out; a 3D model counts by its SHA-256, so an
//                                            inline model and the same model in project.blobs agree)
//   sideHash(def, "symbol"|"footprint", project?)  the same for one side (16 hex digits)
//
//   3D models stored once per project (format 1.4, docs/format-versioning.md):
//     project.blobs = {<sha256>: {name, stepText}}; a def's model3d is {file, sha256, offset, rotation}
//     instead of {file, stepText, ...}. Both forms are valid; readers call stepTextOf.
//   stepTextOf(project, model3d)             the STEP text, inline or from the blob table
//   hoist(project, def) / hoistAll(project)  move inline STEP text into project.blobs (returns counts)
//   inflate(project, def)                    a copy with STEP text inline again (library files, editors)
//   unusedBlobs(project) / pruneBlobs(project)
//
//   health(defs, {project})                  -> {issues: [{level, code, def, name, message}], counts}
//     missing 3D model, pin/pad count mismatch, pins without pads and pads without pins, duplicate
//     ids and names, a 3D blob that is missing, footprint errors (checkFootprint). Per-def results
//     are cached per object; defs are replaced, not mutated, when edited.
//
//   Records used for group revision fingerprints and three-way component merges:
//     record(def, {rev, project}) -> {id, rev, hash, body}   body = canonical JSON, hash = its SHA-256
//     tombstone(id, rev, date?)   -> {id, rev, deleted: true, date}
//     merge(base, ours, theirs)   -> {records, conflicts}   three-way, per component id
//     serialise(def)              -> deterministic text (sorted keys, two-space indent, final newline)
globalThis.WaffleLibraryStore = (() => {
  const obj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const clone = v => JSON.parse(JSON.stringify(v));
  const SHA = /^[0-9a-f]{64}$/;

  // ------------------------------------------------------------------ hashing
  function sha256(input) {
    const digest = globalThis.WaffleSHA256;
    if (typeof input === "string") return digest.text(input);
    if (input instanceof Uint8Array)
      return digest.bytes(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
    // Preserve the library API's indexed byte conversion for other views and arrays.
    const length = input.length;
    if (!Number.isSafeInteger(length) || length < 0) throw RangeError("Expected a byte array.");
    const bytes = new Uint8Array(length);
    bytes.set(input);
    return digest.bytes(bytes);
  }
  // Sorted keys, undefined dropped: equal values always give the same text.
  function canonical(v) {
    if (Array.isArray(v)) return "[" + v.map(x => x === undefined ? "null" : canonical(x)).join(",") + "]";
    if (obj(v)) return "{" + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
    return v === undefined ? "null" : JSON.stringify(v);
  }

  // ------------------------------------------------------------------ switchable footprints
  const fpKey = name => String(name ?? "").trim().toUpperCase();
  function footprintsOf(def) {
    if (globalThis.Waffle?.footprintsOf) return globalThis.Waffle.footprintsOf(def);
    if (!obj(def)) return [];
    const list = Array.isArray(def.footprints) ? def.footprints.filter(obj) : [];
    if (!list.length) return obj(def.footprint) ? [def.footprint] : [];
    if (!obj(def.footprint)) return list;
    const active = fpKey(def.footprint.name);
    return list.some(f => fpKey(f.name) === active) ? list : [def.footprint, ...list];
  }
  function activeFootprintName(def) {
    if (!obj(def)) return "";
    return String(def.activeFootprint || def.footprint?.name || def.footprintName || def.footprints?.[0]?.name || "").trim();
  }
  function resolveFootprint(def, item) {
    if (globalThis.Waffle?.resolveFootprint) return globalThis.Waffle.resolveFootprint(def, item);
    if (!obj(def)) return null;
    const want = typeof item === "string" ? item.trim() : typeof item?.footprintName === "string" ? item.footprintName.trim() : "";
    const list = footprintsOf(def);
    if (want) {
      const exact = list.find(f => f.name === want);
      if (exact) return exact;
      const u = fpKey(want);
      const ci = list.find(f => fpKey(f.name) === u);
      if (ci) return ci;
    }
    return def.footprint || list[0] || null;
  }
  function ensureFootprintsArray(def) {
    if (!obj(def)) throw Error("Expected a component definition.");
    const list = Array.isArray(def.footprints) ? def.footprints.filter(obj) : [];
    if (obj(def.footprint)) {
      const k = fpKey(def.footprint.name);
      if (!list.some(f => fpKey(f.name) === k)) {
        const first = clone(def.footprint);
        if (!obj(first.pinMap) && obj(def.pinMap)) first.pinMap = clone(def.pinMap);
        list.unshift(first);
      }
    }
    def.footprints = list;
    return list;
  }
  function syncPinMap(def, fp) {
    if (obj(fp?.pinMap)) def.pinMap = clone(fp.pinMap);
    else delete def.pinMap;
  }
  // Keep def.footprints synced with def.footprint when def.footprint is edited directly.
  function syncActiveFootprint(def) {
    if (!obj(def) || !Array.isArray(def.footprints) || !def.footprints.length) return def;
    if (!obj(def.footprint)) return def;
    const targetName = String(def.footprint.name || def.activeFootprint || def.footprintName || "").trim();
    const prevKey = fpKey(def.activeFootprint || def.footprintName || targetName);
    let idx = def.footprints.findIndex(f => obj(f) && fpKey(f.name) === fpKey(targetName));
    if (idx < 0 && prevKey) idx = def.footprints.findIndex(f => obj(f) && fpKey(f.name) === prevKey);
    if (idx >= 0) def.footprints[idx] = clone(def.footprint);
    else def.footprints.unshift(clone(def.footprint));
    if (targetName) {
      def.activeFootprint = targetName;
      def.footprintName = targetName;
    }
    return def;
  }
  function addFootprint(def, fp, opts = {}) {
    if (!obj(def)) throw Error("Expected a component definition.");
    if (!obj(fp) || !Array.isArray(fp.pads) || !Array.isArray(fp.shapes)) throw Error("Expected a valid footprint with pads and shapes.");
    const entry = clone(fp);
    let name = String(entry.name || opts.name || "").trim();
    if (!name) throw Error("Give the footprint a name.");
    entry.name = name;
    const hadAny = obj(def.footprint) || (Array.isArray(def.footprints) && def.footprints.length > 0);
    const list = ensureFootprintsArray(def);
    const existingIdx = list.findIndex(f => fpKey(f.name) === fpKey(name));
    if (existingIdx >= 0) {
      if (opts.replace) {
        list[existingIdx] = entry;
      } else if (opts.uniqueName) {
        let n = 2;
        while (list.some(f => fpKey(f.name) === fpKey(name + " " + n))) n++;
        name = name + " " + n;
        entry.name = name;
        list.push(entry);
      } else {
        throw Error("Footprint " + name + " already exists on this component.");
      }
    } else {
      list.push(entry);
    }
    const isActive = opts.activate || !hadAny || (existingIdx >= 0 && fpKey(activeFootprintName(def)) === fpKey(name));
    if (isActive) {
      def.footprint = clone(entry);
      def.activeFootprint = entry.name;
      def.footprintName = entry.name;
      syncPinMap(def, entry);
    } else if (!def.activeFootprint && def.footprint?.name) {
      def.activeFootprint = def.footprint.name;
      if (!def.footprintName) def.footprintName = def.footprint.name;
    }
    return entry;
  }
  function setActiveFootprint(def, name) {
    if (!obj(def)) throw Error("Expected a component definition.");
    const want = String(name ?? "").trim();
    if (!want) throw Error("Specify a footprint name.");
    const list = ensureFootprintsArray(def);
    const hit = list.find(f => f.name === want) || list.find(f => fpKey(f.name) === fpKey(want));
    if (!hit) throw Error("Footprint " + want + " is not on this component.");
    def.footprint = clone(hit);
    def.activeFootprint = hit.name;
    def.footprintName = hit.name;
    syncPinMap(def, hit);
    return def.footprint;
  }
  function removeFootprint(def, name) {
    if (!obj(def)) throw Error("Expected a component definition.");
    const want = String(name ?? "").trim();
    if (!want) throw Error("Specify a footprint name to remove.");
    const list = ensureFootprintsArray(def);
    const idx = list.findIndex(f => f.name === want) >= 0 ? list.findIndex(f => f.name === want) : list.findIndex(f => fpKey(f.name) === fpKey(want));
    if (idx < 0) throw Error("Footprint " + want + " is not on this component.");
    if (list.length === 1 && !def.symbol) throw Error("A footprint-only component must keep at least one footprint.");
    const [removed] = list.splice(idx, 1);
    if (!list.length) {
      delete def.footprint;
      delete def.footprints;
      delete def.activeFootprint;
      delete def.footprintName;
      delete def.pinMap;
    } else {
      const wasActive = fpKey(activeFootprintName(def)) === fpKey(removed.name);
      if (wasActive || !obj(def.footprint)) {
        const next = list[0];
        def.footprint = clone(next);
        def.activeFootprint = next.name;
        def.footprintName = next.name;
        syncPinMap(def, next);
      }
      if (list.length === 1) {
        def.footprints = list;
      }
    }
    return removed;
  }

  // ------------------------------------------------------------------ 3D model blobs
  const blobTable = project => obj(project?.blobs) ? project.blobs : null;
  const usable = b => obj(b) && typeof b.stepText === "string";
  // The model3d slots of a definition: [owner, key] pairs.
  function slots(def) {
    const out = [], seen = new Set();
    const add = (o, k) => { if (obj(o) && !seen.has(o) && obj(o[k])) { seen.add(o); out.push([o, k]); } };
    add(def, "model3d");
    add(def?.footprint, "model3d");
    if (Array.isArray(def?.footprints)) for (const fp of def.footprints) add(fp, "model3d");
    return out;
  }
  // Same key order, one key renamed and its value replaced (keeps saved files and diffs tidy).
  function rekey(o, from, to, value) {
    const out = {};
    for (const [k, v] of Object.entries(o)) if (k === from || k === to) { if (!(to in out)) out[to] = value; } else out[k] = v;
    return out;
  }
  const shaOf = new WeakMap(); // model3d object -> SHA-256 of its inline STEP text
  function modelSha(m3) {
    if (typeof m3.stepText !== "string") return SHA.test(m3.sha256 || "") ? m3.sha256 : null;
    let s = shaOf.get(m3);
    if (!s) { s = sha256(m3.stepText); shaOf.set(m3, s); }
    return s;
  }
  function stepTextOf(project, m3) {
    if (!obj(m3)) return null;
    if (typeof m3.stepText === "string") return m3.stepText;
    const b = SHA.test(m3.sha256 || "") ? blobTable(project)?.[m3.sha256] : null;
    return usable(b) ? b.stepText : null;
  }
  // Inline STEP text -> project.blobs. Returns the number of models moved.
  function hoist(project, def) {
    let n = 0;
    for (const [owner, key] of slots(def)) {
      const m3 = owner[key];
      if (typeof m3.stepText !== "string") continue;
      const sha = modelSha(m3);
      if (!obj(project.blobs)) project.blobs = {};
      if (!usable(project.blobs[sha])) project.blobs[sha] = {name: String(m3.file || m3.name || "model.step").slice(0, 200), stepText: m3.stepText};
      owner[key] = rekey(m3, "stepText", "sha256", sha);
      n++;
    }
    return n;
  }
  function hoistAll(project) {
    let models = 0, bytes = 0;
    const before = new Set(Object.keys(blobTable(project) || {}));
    for (const def of project.library || []) for (const [owner, key] of slots(def)) if (typeof owner[key].stepText === "string") bytes += owner[key].stepText.length;
    for (const def of project.library || []) models += hoist(project, def);
    const added = Object.keys(blobTable(project) || {}).filter(k => !before.has(k));
    for (const k of added) bytes -= project.blobs[k].stepText.length;
    return {models, blobs: added.length, saved: Math.max(0, bytes)};
  }
  function inlineModels(project, def, portable = false) {
    for (const [owner, key] of slots(def)) {
      const text = stepTextOf(project, owner[key]);
      if (typeof owner[key].stepText !== "string" && text != null) owner[key] = rekey(owner[key], "sha256", "stepText", text);
      const model = owner[key], file = model.file;
      // Once the asset is embedded, the name is for display. External-only paths still locate data.
      if (portable && typeof file === "string" && /^(?:[\\/]|[a-z]:[\\/]|file:\/\/)/i.test(file) && /\S/.test(text || "")) {
        model.file = file.split(/[\\/]/).pop() || "model.step";
      }
    }
    return def;
  }
  // Project-native copies keep their original model paths. Portable output passes a detached def.
  const inflate = (project, def) => inlineModels(project, clone(def));
  const portableModels = (project, detached) => inlineModels(project, detached, true);
  const hoisted = def => slots(def).some(([o, k]) => typeof o[k].stepText !== "string" && SHA.test(o[k].sha256 || ""));
  function usedBlobs(project) {
    const used = new Set();
    const see = m3 => { if (obj(m3) && SHA.test(m3.sha256 || "")) used.add(m3.sha256); };
    for (const def of project.library || []) for (const [o, k] of slots(def)) see(o[k]);
    for (const d of project.documents || []) for (const i of d.items || []) if (i.kind === "part") see(i.model3d);
    return used;
  }
  const unusedBlobs = project => { const used = usedBlobs(project); return Object.keys(blobTable(project) || {}).filter(k => !used.has(k)); };
  function pruneBlobs(project) {
    const gone = unusedBlobs(project);
    for (const k of gone) delete project.blobs[k];
    if (obj(project.blobs) && !Object.keys(project.blobs).length) delete project.blobs;
    return gone.length;
  }

  // ------------------------------------------------------------------ content hashes
  const SKIP = new Set(["id", "libraryRef", "mirrorOf", "mirrorSig", "rev", "sourceName"]);
  // The def as compared: provenance left out, each 3D model as its SHA-256.
  function normalised(def) {
    const out = {};
    for (const [k, v] of Object.entries(def || {})) if (!SKIP.has(k)) out[k] = v;
    const model = m3 => { const s = modelSha(m3); const r = rekey(m3, "stepText", "sha256", s); if (!s) delete r.sha256; return r; };
    if (obj(out.model3d)) out.model3d = model(out.model3d);
    if (obj(out.footprint) && obj(out.footprint.model3d)) out.footprint = {...out.footprint, model3d: model(out.footprint.model3d)};
    if (Array.isArray(out.footprints)) out.footprints = out.footprints.map(fp => obj(fp) && obj(fp.model3d) ? {...fp, model3d: model(fp.model3d)} : fp);
    return out;
  }
  const hashes = new WeakMap();
  function contentHash(def) {
    let h = hashes.get(def);
    if (!h) { h = sha256(canonical(normalised(def))); if (obj(def)) hashes.set(def, h); }
    return h;
  }
  function sideHash(def, side) {
    const g = normalised(def)[side];
    return g ? sha256(canonical(g)).slice(0, 16) : null;
  }

  // ------------------------------------------------------------------ health checks
  const pinNumbers = def => [...new Set((def?.symbol?.pins || []).map(p => String(p.number ?? "")).filter(Boolean))];
  const padNumbers = def => [...new Set((def?.footprint?.pads || []).filter(p => !p.thermalVia && String(p.number ?? "") !== "").map(p => String(p.number)))];
  const placeholder = def => def?.generic?.role === "placeholder";
  const perDef = new WeakMap();
  function defIssues(def, project) {
    const out = [], add = (level, code, message) => out.push({level, code, def: def.id, name: def.name || def.id, message});
    if (def.stub) {
      add("info", "unread-geometry", "Read the source component to check its geometry.");
      return out;
    }
    const sym = def.symbol, fp = def.footprint, generic = obj(def.generic);
    if (fp && !fp.provisional && !fp.bodies3d?.length) {
      const m3 = def.model3d || fp.model3d;
      if (!m3) add(generic || fp.height > 0 ? "info" : "warning", "no-3d", fp.height > 0 ? "No 3D model; the 3D view extrudes a " + fp.height + " mm body." : "No 3D model and no body height.");
      else if (typeof m3.stepText !== "string" && SHA.test(m3.sha256 || "") && project && !usable(blobTable(project)?.[m3.sha256]))
        add("warning", "missing-3d-data", "The 3D model " + (m3.file || m3.sha256.slice(0, 12)) + " is not stored in this project.");
      else if (typeof m3.stepText !== "string" && !m3.sha256 && !m3.file) add("warning", "no-3d", "The 3D model has no data.");
    }
    if (sym && fp) {
      const activePinMap = obj(fp.pinMap) ? fp.pinMap : def.pinMap;
      const pins = pinNumbers(def), pads = padNumbers(def), {noPad, noPin} = globalThis.WaffleLibraryPairing.difference(pins, pads, activePinMap);
      const A = globalThis.Waffle;
      const expected = activePinMap ? new Set(pins.flatMap(n => A?.padsForPin ? A.padsForPin(def, n) : Object.hasOwn(activePinMap, n) ? (activePinMap[n] || []) : [n])).size : pins.length;
      if (expected !== pads.length && (!activePinMap || noPad.length || noPin.length)) add("warning", "count", pins.length + " pins but " + pads.length + " pads.");
      if (noPad.length) add("error", "unmapped-pin", "Pins without a pad: " + noPad.slice(0, 12).join(", ") + (noPad.length > 12 ? "…" : "") + ".");
      if (noPin.length) add(noPin.every(n => /^(EP|PAD|TAB|MH|MP|M\d*|0)$/i.test(n)) ? "warning" : "error", "unmapped-pad", "Pads without a pin: " + noPin.slice(0, 12).join(", ") + (noPin.length > 12 ? "…" : "") + ".");
    }
    if (sym) {
      const seen = new Set();
      for (const p of sym.pins || []) {
        const k = String(p.number) + "|" + (p.part || 0), views = p.alt === true ? ["a"] : p.alt === false ? ["n"] : ["n", "a"];
        if (views.some(v => seen.has(k + "|" + v))) { add("error", "duplicate-pin", "Pin number " + p.number + " appears twice" + (p.part ? " in gate " + p.part : "") + "."); break; }
        for (const v of views) seen.add(k + "|" + v);
      }
    }
    const L = globalThis.WaffleLibrary;
    if (fp && L?.checkFootprint) for (const x of L.checkFootprint(fp)) if (x.level === "error") add("error", "footprint-" + x.code, x.message);
    if (Array.isArray(def.footprints) && def.footprints.length) {
      const seenFp = new Set();
      for (const alt of def.footprints) {
        if (!obj(alt)) continue;
        const k = fpKey(alt.name);
        if (k && seenFp.has(k)) add("warning", "duplicate-footprint", "Footprint " + alt.name + " appears more than once on this component.");
        else if (k) seenFp.add(k);
        if (alt.model3d && typeof alt.model3d.stepText !== "string" && SHA.test(alt.model3d.sha256 || "") && project && !usable(blobTable(project)?.[alt.model3d.sha256]))
          add("warning", "missing-3d-data", "The 3D model " + (alt.model3d.file || alt.model3d.sha256.slice(0, 12)) + " on footprint " + (alt.name || "") + " is not stored in this project.");
      }
    }
    if (fp?.provisional) add("info", "provisional", "The footprint is provisional (a placeholder package).");
    if (def.state === "released" && !placeholder(def) && !generic) {
      const params = obj(def.parameters) ? def.parameters : {};
      if (!Object.keys(params).some(k => /^(mpn|manufacturer part( number)?|part number)$/i.test(k) && String(params[k]).trim())) add("warning", "no-mpn", "Released without a manufacturer part number.");
      if (!obj(def.verified)) add("warning", "unverified", "Released without a verification record.");
    }
    return out;
  }
  function health(defs, o = {}) {
    const list = (Array.isArray(defs) ? defs : []).filter(d => obj(d) && !d.mirrorOf), issues = [];
    const ids = new Map(), names = new Map();
    for (const d of list) {
      ids.set(d.id, (ids.get(d.id) || 0) + 1);
      const key = String(d.name || "").trim().toLowerCase();
      if (key) { if (!names.has(key)) names.set(key, []); names.get(key).push(d); }
      let mine = o.checked?.get(d.id)?.issues || (o.project ? null : perDef.get(d));
      if (!mine) { mine = defIssues(d, o.project); if (!o.project) perDef.set(d, mine); }
      issues.push(...mine);
    }
    for (const [id, n] of ids) if (n > 1) issues.push({level: "error", code: "duplicate-id", def: id, name: id, message: "The id " + id + " is used by " + n + " components."});
    for (const group of names.values()) {
      if (group.length < 2) continue;
      // The same name for different packages is a family; the same name and the same package is a duplicate.
      const byPkg = new Map();
      for (const d of group) { const k = String(d.footprint?.name || d.package || ""); byPkg.set(k, [...(byPkg.get(k) || []), d]); }
      for (const same of byPkg.values()) if (same.length > 1) {
        const distinct = new Set(same.map(d => o.checked?.get(d.id)?.hash || d.stub?.hash || contentHash(d))).size;
        issues.push({level: distinct > 1 ? "warning" : "info", code: "duplicate-name", def: same[0].id, name: same[0].name,
          message: same.length + " components are called " + same[0].name + (distinct > 1 ? " and differ" : " and are identical") + "."});
      }
    }
    if (o.project) {
      const unused = unusedBlobs(o.project);
      if (unused.length) issues.push({level: "info", code: "unused-3d", def: null, name: "Project", message: unused.length + " stored 3D model" + (unused.length > 1 ? "s are" : " is") + " no longer used."});
      const inline = list.filter(d => slots(d).some(([x, k]) => typeof x[k].stepText === "string")).length;
      if (inline) issues.push({level: "info", code: "inline-3d", def: null, name: "Project", message: inline + " component" + (inline > 1 ? "s keep their" : " keeps its") + " 3D model inline. Store 3D models once to share them."});
    }
    const rank = {error: 0, warning: 1, info: 2};
    issues.sort((a, b) => rank[a.level] - rank[b.level] || String(a.name).localeCompare(String(b.name), "en", {numeric: true}));
    const counts = {error: 0, warning: 0, info: 0};
    for (const x of issues) counts[x.level]++;
    return {issues, counts};
  }

  // ------------------------------------------------------------------ records (sync seam)
  // A library is a set of small records, one per component, each with a stable id, a revision
  // people read ("rev 3") and a content hash Waffle compares. Deletions are tombstones, so a
  // peer that still has the component learns that it was removed instead of adding it back.
  function record(def, o = {}) {
    const body = canonical(normalised(def));
    return {id: def.id, rev: Number.isInteger(o.rev) ? o.rev : Number.isInteger(def.rev) ? def.rev : 1, hash: sha256(body), body};
  }
  const tombstone = (id, rev, date = null) => ({id: String(id), rev: Number.isInteger(rev) ? rev : 1, deleted: true, ...(date ? {date: String(date)} : {})});
  function pretty(v, pad = "") {
    if (Array.isArray(v)) return v.length ? "[\n" + v.map(x => pad + "  " + pretty(x, pad + "  ")).join(",\n") + "\n" + pad + "]" : "[]";
    if (obj(v)) { const keys = Object.keys(v).filter(k => v[k] !== undefined).sort(); return keys.length ? "{\n" + keys.map(k => pad + "  " + JSON.stringify(k) + ": " + pretty(v[k], pad + "  ")).join(",\n") + "\n" + pad + "}" : "{}"; }
    return JSON.stringify(v);
  }
  const serialise = v => pretty(v) + "\n";
  const asMap = v => v instanceof Map ? v : new Map((Array.isArray(v) ? v : Object.values(v || {})).filter(r => obj(r) && r.id != null).map(r => [String(r.id), r]));
  const key = r => (r.deleted ? "-" : "+") + (r.hash || "");
  // Three-way merge per component id. A side that did not change since base yields to the other;
  // two different changes of one component are a conflict (left as ours, listed).
  function merge(base, ours, theirs) {
    const B = asMap(base), O = asMap(ours), T = asMap(theirs), out = new Map(), conflicts = [];
    for (const id of new Set([...O.keys(), ...T.keys()])) {
      const o = O.get(id), t = T.get(id), b = B.get(id);
      if (!o || !t) { out.set(id, o || t); continue; }
      if (key(o) === key(t)) { out.set(id, o.rev >= t.rev ? o : t); continue; }
      if (b && key(o) === key(b)) { out.set(id, t); continue; }
      if (b && key(t) === key(b)) { out.set(id, o); continue; }
      out.set(id, o); conflicts.push({id, base: b || null, ours: o, theirs: t});
    }
    return {records: out, conflicts};
  }

  return Object.freeze({sha256, canonical, contentHash, sideHash, normalised, stepTextOf, hoist, hoistAll, inflate, portableModels, hoisted, usedBlobs, unusedBlobs, pruneBlobs,
    footprintsOf, activeFootprintName, resolveFootprint, addFootprint, removeFootprint, setActiveFootprint, syncActiveFootprint,
    health, pinNumbers, padNumbers, record, tombstone, merge, serialise});
})();
