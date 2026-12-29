"use strict";
// Shared findings adapter for product assemblies (WaffleFindings engine "assembly", domain "assembly").
// Pure and headless: depends ONLY on WaffleFindings (never pulls WaffleAssemblySource or UI modules).
// Holds the one check table (id, title, waivable, stopsRelease), explicit per-kind places/meaning/measure
// builders, and shared child-module waiver evaluation (v.carried).
if (!globalThis.WaffleFindings && typeof require === "function") require("../../kernel/findings/findings.js");
globalThis.WaffleAssemblyFindings = (() => {
  const G = globalThis, F = G.WaffleFindings;
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const canon = v => v === null || typeof v !== "object" ? JSON.stringify(v) : Array.isArray(v) ? "[" + v.map(canon).join(",") + "]" :
    "{" + Object.keys(v).sort(order).filter(k => v[k] !== undefined).map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
  const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d + 0;

  // One check table: replaces FINAL and LABEL across Problems, MCP check, assembly_report and the release gate.
  const CHECKS = Object.freeze([
    {kind: "row-unreadable", title: "Rows of the assembly", waivable: false, stopsRelease: true},
    {kind: "child-unavailable", title: "Boards that cannot be read", waivable: false, stopsRelease: true},
    {kind: "variant-choice", title: "Choices of the variants", waivable: false, stopsRelease: true},
    {kind: "cable-unknown", title: "Cable wiring not known", waivable: false, stopsRelease: true},
    {kind: "child-unreleased", title: "Unreleased boards", waivable: false, stopsRelease: true},
    {kind: "child-obsolete", title: "Obsolete revisions", waivable: true, stopsRelease: true},
    {kind: "contact-missing", title: "Missing contacts", waivable: true, stopsRelease: false},
    {kind: "contact-open", title: "Open contacts", waivable: true, stopsRelease: false},
    {kind: "contact-twice", title: "Contacts used twice", waivable: true, stopsRelease: false},
    {kind: "role-mismatch", title: "Contact roles", waivable: true, stopsRelease: false},
    {kind: "contact-apart", title: "Contacts that do not meet", waivable: true, stopsRelease: false},
    {kind: "end-free", title: "Contacts that are free on purpose", waivable: true, stopsRelease: false},
    {kind: "nets-joined", title: "Nets joined outside a board", waivable: true, stopsRelease: false},
    {kind: "board-apart", title: "Boards that nothing connects", waivable: true, stopsRelease: false},
    {kind: "cable-loose", title: "Cables with a free end", waivable: true, stopsRelease: false},
    {kind: "two-designs", title: "Two designs under one letter", waivable: true, stopsRelease: false},
    {kind: "source-unused", title: "Boards that are not installed", waivable: true, stopsRelease: false},
    {kind: "child-newer", title: "Newer revisions", waivable: true, stopsRelease: false},
    {kind: "two-revisions", title: "One board at two revisions", waivable: true, stopsRelease: false},
    {kind: "variant-left", title: "Choices of deleted variants", waivable: true, stopsRelease: false},
    {kind: "variant-same", title: "Variants without a choice", waivable: true, stopsRelease: false},
    {kind: "cable-unused", title: "Cables that are not installed", waivable: true, stopsRelease: false},
    {kind: "cable-plug", title: "Cable connectors", waivable: true, stopsRelease: false},
    {kind: "cable-wiring", title: "Cable wiring", waivable: true, stopsRelease: false},
    {kind: "cable-changed", title: "Accepted cable wiring", waivable: true, stopsRelease: false},
    {kind: "cable-unjudged", title: "Cable wiring not judged", waivable: true, stopsRelease: false},
    {kind: "cable-route", title: "Way of the cables", waivable: true, stopsRelease: false},
    {kind: "cable-length", title: "Cable lengths", waivable: true, stopsRelease: false},
    {kind: "supply", title: "Supply connection", waivable: true, stopsRelease: false},
    {kind: "pin-conflict", title: "Connection matrix", waivable: true, stopsRelease: false},
    {kind: "boards-collide", title: "Component Clearance", waivable: true, stopsRelease: false},
    {kind: "boards-close", title: "Component Clearance", waivable: true, stopsRelease: false},
    {kind: "pose-unresolved", title: "Board positions", waivable: true, stopsRelease: false},
    {kind: "mounting-hole", title: "Mounting holes", waivable: true, stopsRelease: false},
    {kind: "fit-unchecked", title: "Clearance not fully checked", waivable: true, stopsRelease: false}
  ].map(c => Object.freeze({...c, id: "assembly." + c.kind})));

  const BY_KIND = new Map(CHECKS.map(c => [c.kind, c]));
  const FIT_FINDING_REASONS = new Set(["size", "estimate", "flexible", "height"]);
  const SPACE_CHECKS = Object.freeze(["assembly.boards-close", "assembly.boards-collide", "assembly.contact-apart",
    "assembly.contact-twice", "assembly.pose-unresolved", "assembly.mounting-hole", "assembly.cable-length", "assembly.cable-route", "assembly.fit-unchecked"]);
  const SEV = {Fatal: "fatal", Error: "error", Warning: "warning", Hint: "hint", fatal: "fatal", error: "error", warning: "warning", hint: "hint"};

  // Strictly assembly.* rows — never interface.* alone (child boards publish interfaces without being products).
  const hasAssemblyRows = project => !!project && typeof project === "object" && Object.keys(project).some(k => k.startsWith("assembly."));
  const kindOf = v => typeof v === "string" ? (v.startsWith("assembly.") ? v.slice(9) : v) : (v?.kind || (v?.check?.startsWith("assembly.") ? v.check.slice(9) : ""));
  const specOf = v => BY_KIND.get(kindOf(v)) || null;
  const titleOf = v => specOf(v)?.title || kindOf(v);
  const isWaivable = v => specOf(v)?.waivable !== false;
  const stopsRelease = v => {
    const sev = SEV[v?.severity] || v?.severity;
    return sev === "fatal" || sev === "error" || !!specOf(v)?.stopsRelease;
  };

  // ------------------------------------------------------------------ explicit per-kind places, measure, meaning
  const nonEmpty = s => typeof s === "string" && s.length > 0;
  const rowAnchor = id => !nonEmpty(id) ? null : id.includes("/") ? {path: id.slice(0, id.lastIndexOf("/")), id: id.slice(id.lastIndexOf("/") + 1)} : {path: "", id};
  const instAnchor = (inst, id) => !nonEmpty(inst) ? null : {path: inst, id: nonEmpty(id) ? id : inst.split("/").at(-1)};
  const endAnchor = e => e?.instance ? instAnchor(e.instance, e.contact || e.object || e.part || e.interface) : null;
  function dedupPlaces(list) {
    const seen = new Map();
    for (const p of list) {
      if (!p || typeof p.path !== "string" || !nonEmpty(p.id)) continue;
      const k = p.path + "\u0000" + p.id;
      if (!seen.has(k)) seen.set(k, {path: p.path, id: p.id});
    }
    return [...seen.values()].sort((a, b) => order(a.path, b.path) || order(a.id, b.id));
  }
  const endAnchors = ends => (ends || []).map(endAnchor).filter(Boolean);
  const cablePlaces = (raw, m, ends) => [rowAnchor(m.run || raw.run), ...(m.instances || []).map(p => instAnchor(p)), ...endAnchors(ends)];

  const META = {
    "boards-collide"(raw, m, ends) {
      const depth = Number.isFinite(raw.depth) ? round(raw.depth, 4) : Number.isFinite(raw.values?.[0]) ? round(raw.values[0], 4) : 0;
      return {
        places: ends.map(e => instAnchor(e.instance, e.object || e.part || "board")),
        measure: {actual: depth, required: 0, limit: "max", unit: "mm"},
        meaning: m.bodies ? canon({bodies: m.bodies}) : canon({ends: ends.map(e => [e.instance, e.object || e.part || "board"]).sort()})
      };
    },
    "boards-close"(raw, m, ends) {
      const dist = Number.isFinite(raw.distance) ? round(raw.distance, 4) : raw.values?.[0];
      const req = Number.isFinite(raw.gap) ? round(raw.gap, 4) : raw.values?.[1];
      return {
        places: ends.map(e => instAnchor(e.instance, e.object || e.part || "board")),
        measure: Number.isFinite(dist) && Number.isFinite(req) ? {actual: dist, required: req, limit: "min", unit: "mm"} : null,
        meaning: null
      };
    },
    "contact-apart"(raw, m, ends) {
      const off = Number.isFinite(raw.values?.[0]) ? round(raw.values[0], 4) : null;
      const height = raw.reason !== "far" && raw.reason !== "near" && Number.isFinite(raw.values?.[1]) ? round(raw.values[1], 2) : null;
      const measure = raw.measure ?? (raw.reason === "beside" && off !== null ? {actual: off, required: 0, limit: "max", unit: "mm"} : null);
      return {
        places: [rowAnchor(m.mate), ...endAnchors(ends)],
        measure,
        meaning: canon({reason: raw.reason ?? null, height, count: m.count ?? null, ends: ends.map(e => [e.net ?? "", e.role ?? "", e.side ?? ""]), childRoots: m.childRoots ?? null})
      };
    },
    "contact-open": (raw, m, ends) => ({
      places: [rowAnchor(m.mate || m.run), ...(m.instance ? [instAnchor(m.instance, m.face || raw.kind)] : []), ...endAnchors(ends)],
      meaning: canon({reason: raw.reason ?? null, ...(m.partnered !== undefined ? {partnered: m.partnered, total: m.total, open: m.open ?? []} : {}),
        ends: m.states ?? ends.map(e => ({net: e.net ?? "", role: e.role ?? "", fitted: e.fitted !== false, covered: !!e.covered}))})
    }),
    "contact-twice": (raw, m, ends) => ({
      places: [...(m.rows || []).map(rowAnchor), ...endAnchors(ends)],
      meaning: canon({participants: m.participants ?? ends.map(e => [e.instance, e.contact || e.object || ""]).sort()})
    }),
    "contact-missing": (raw, m, ends) => ({
      places: [rowAnchor(m.mate || m.run), ...(m.surviving || []).map(e => instAnchor(e.instance, e.contact || e.object || e.interface))],
      meaning: canon({reason: raw.reason ?? null, ends: ends.map(e => [e.instance ?? "", e.interface ?? "", e.contact ?? ""])})
    }),
    "role-mismatch": (raw, m, ends) => ({
      places: [rowAnchor(m.mate), ...endAnchors(ends)],
      meaning: canon({ends: ends.map(e => ({net: e.net ?? "", role: e.role ?? ""}))})
    }),
    supply: (raw, m, ends) => ({
      places: [rowAnchor(m.mate || m.run), ...(m.instances ? m.instances.map(i => typeof i === "string" ? instAnchor(i) : instAnchor(i.instance, i.id)) : []), ...endAnchors(ends)],
      meaning: canon({kind: raw.reason ?? "clash", pairs: m.pairs ?? ends.map(e => [e.instance ?? "", e.contact || e.terminal || "", e.net ?? ""])})
    }),
    "pin-conflict": (raw, m, ends) => ({
      places: ends.map(e => instAnchor(e.instance, e.object || e.terminal || e.instance)),
      meaning: canon(ends.map(e => [e.instance ?? "", e.ref ?? "", e.terminal ?? "", e.type ?? "", e.net ?? ""]).sort((a, b) => order(canon(a), canon(b))))
    }),
    "nets-joined": (raw, m, ends) => ({
      places: [instAnchor(m.instance), ...endAnchors(ends)],
      meaning: canon([...(raw.values || [])].sort(order))
    }),
    "end-free": (raw, m, ends) => ({
      places: [instAnchor(m.instance), rowAnchor(m.missingPath)],
      meaning: canon({missing: m.missingPath ?? null, contacts: ends.map(e => e.contact || e.object || "").sort(order)})
    }),
    "board-apart": (raw, m, ends) => ({
      places: (m.group || ends.map(e => e.instance)).map(p => instAnchor(p)),
      meaning: canon([...(m.group || ends.map(e => e.instance))].sort(order))
    }),
    "cable-plug": (raw, m, ends) => ({
      places: raw.reason === "close" ? [rowAnchor(m.cable)] :
        raw.reason === "twice" ? [...(m.rows || []).map(rowAnchor), ...endAnchors(ends)] :
          [rowAnchor(m.run), ...(raw.reason === "board" ? [] : endAnchors(ends))],
      meaning: canon({reason: raw.reason ?? null, end: m.end ?? null, values: raw.values ?? null})
    }),
    "cable-wiring": (raw, m, ends) => ({
      places: cablePlaces(raw, m, ends),
      meaning: canon({reason: raw.reason ?? null, map: raw.map ?? null, wrong: [...(raw.values || [])].sort((a, b) => a - b), pairs: m.wrongPairs ?? []})
    }),
    "cable-changed": (raw, m, ends) => ({places: cablePlaces(raw, m, ends), meaning: canon({reason: raw.reason ?? null, values: raw.values ?? null, end: raw.end ?? null})}),
    "cable-unjudged": (raw, m, ends) => ({places: cablePlaces(raw, m, ends), meaning: canon({reason: raw.reason ?? null, values: raw.values ?? null})}),
    "cable-route": (raw, m, ends) => ({places: cablePlaces(raw, m, ends), meaning: canon({reason: raw.reason ?? null, values: raw.values ?? null, end: raw.end ?? null})}),
    "cable-length"(raw, m, ends) {
      const measured = (raw.reason === "short" || raw.reason === "tight") && Number.isFinite(raw.values?.[0]) && Number.isFinite(raw.values?.[1]);
      return {
        places: cablePlaces(raw, m, ends),
        measure: measured ? {actual: round(raw.values[0], 4), required: round(raw.values[1], 4), limit: "min", unit: "mm"} : null,
        meaning: measured ? null : canon({reason: raw.reason ?? null, needs: raw.values?.[0] ?? null})
      };
    },
    "cable-loose": (raw, m) => ({places: [rowAnchor(m.path)], meaning: canon({because: m.because ?? ""})}),
    "child-obsolete": (raw, m) => ({places: [rowAnchor(m.source)], meaning: canon({root: m.root ?? null, values: raw.values ?? null})}),
    "child-newer": (raw, m) => ({places: [rowAnchor(m.source)], meaning: canon({root: m.root ?? null, values: raw.values ?? null})}),
    "two-revisions": (raw, m) => ({
      places: (m.splitPlaces || []).map(p => instAnchor(p.path, p.source)),
      meaning: canon((m.splitPlaces || []).map(p => [p.path, p.root ?? "working", p.letter ?? "working"]).sort((a, b) => order(a[0], b[0])))
    }),
    "two-designs": (raw, m) => ({
      places: (m.splitPlaces || []).map(p => instAnchor(p.path, p.source)),
      meaning: canon((m.splitPlaces || []).map(p => [p.path, p.root ?? "working", p.letter ?? "working"]).sort((a, b) => order(a[0], b[0])))
    }),
    "source-unused": (raw, m) => ({places: [rowAnchor(m.rowId)], meaning: canon({root: m.root ?? null})}),
    "cable-unused": (raw, m) => ({places: [rowAnchor(m.rowId)], meaning: null}),
    "variant-left": (raw, m) => ({
      places: (m.strays || []).map(s => rowAnchor(s.id)),
      meaning: canon((m.strays || []).map(s => [s.id, s.missing]).sort((a, b) => order(a[0], b[0])))
    }),
    "variant-same": (raw, m) => ({places: [{path: "", id: m.variantId}], meaning: canon({variantId: m.variantId ?? null})}),
    "pose-unresolved": (raw, m, ends) => ({
      places: (m.instances || ends.map(e => e.instance)).map(p => instAnchor(p)),
      meaning: canon({reason: raw.reason ?? null, instances: [...(m.instances || ends.map(e => e.instance))].sort(order)})
    }),
    "mounting-hole": (raw, m, ends) => ({
      places: (m.instances || ends.map(e => e.instance)).map(p => instAnchor(p, "mounting-hole")),
      meaning: canon({unmatched: m.unmatched ?? null, total: m.total ?? null, holes: m.holes ?? []})
    }),
    "fit-unchecked": (raw, m, ends) => ({
      places: raw.reason === "height" ? [rowAnchor(m.mate), ...(m.instances || []).map(p => instAnchor(p, "height")), ...endAnchors(ends)] : [rowAnchor(m.source)],
      meaning: canon(raw.reason === "height" ? {reason: "height", mate: m.mate ?? null, parts: m.parts ?? []} : {reason: raw.reason ?? null, root: m.root ?? null, refs: [...(m.refs || [])].sort(order)})
    })
  };

  function buildMeta(raw) {
    const m = raw.meta || {}, ends = raw.ends || [];
    const folded = raw.owner && Array.isArray(raw.places) && raw.places.length > 0;
    const foldAnchor = nonEmpty(m.relAnchor) ? m.relAnchor : raw.kind;
    const built = META[raw.kind]?.(raw, m, ends) || {places: [], measure: null, meaning: null};
    const places = folded ? dedupPlaces(raw.places.map(p => ({path: p, id: foldAnchor}))) : dedupPlaces(built.places || []);
    return {places, measure: built.measure ?? null, meaning: built.meaning ?? null};
  }

  function objectsOf(raw, places) {
    const seen = new Set(), out = [];
    const push = (path, id) => {
      if (!nonEmpty(id)) return;
      const p = typeof path === "string" ? path : "";
      const k = p + "\u0000" + id;
      if (seen.has(k)) return;
      seen.add(k);
      out.push({doc: null, ...(p ? {path: p} : {}), id});
    };
    for (const e of (raw.ends || []).slice(0, 20)) push(e?.instance || "", e?.contact || e?.object || e?.part || e?.instance || "");
    if (!out.length) for (const p of places.slice(0, 20)) push(p.path, p.id);
    return out;
  }

  function finding(raw) {
    if (!raw?.kind) return null;
    if (raw.kind === "fit-unchecked" && !FIT_FINDING_REASONS.has(raw.reason)) return null;
    const spec = BY_KIND.get(raw.kind);
    if (!spec) return null;
    const check = spec.id;
    const ownKey = nonEmpty(raw.stableKey) ? raw.stableKey : raw.key;
    const key = F.keyRaw(check, "", ownKey);
    const built = buildMeta(raw);
    const meaning = nonEmpty(raw.meaning) ? raw.meaning : built.meaning;
    const measure = raw.measure ?? built.measure;
    const places = built.places;
    const at = Array.isArray(raw.at) && F.point(raw.at) ? [{doc: null, point: F.point(raw.at)}] : [];
    return F.make({
      key,
      check,
      source: "assembly",
      severity: SEV[raw.severity] || "warning",
      domain: "assembly",
      doc: null,
      objects: objectsOf(raw, places),
      at,
      text: raw.text || spec.title,
      ...(measure ? {measure} : {}),
      ...(places.length ? {places} : {}),
      ...(meaning ? {meaning} : {}),
      ...(!spec.waivable ? {final: true} : {}),
      ...(raw.carried ? {carried: raw.carried} : {}),
      ...(raw.owner ? {owner: raw.owner} : {})
    }, raw);
  }

  // Evaluate a module's own active waivers against its own raw findings so only holding module waivers carry up.
  function carriedMap(moduleDesign, moduleLabel, rawFindings) {
    const out = new Map(), W = G.WaffleWaivers;
    if (!W || !moduleDesign || (!moduleDesign.waivers?.list?.length && !rawFindings.some(f => f.carried))) return out;
    const adapted = [], rawByFinding = new Map();
    for (const r of rawFindings) {
      const v = finding(r);
      if (v) { adapted.push(v); rawByFinding.set(v, r); }
    }
    if (!adapted.length) return out;
    const m = W.match(moduleDesign, adapted);
    for (const {violation, record} of m.waived) {
      const r = rawByFinding.get(violation);
      if (!r) continue;
      const c = record.store === "child" && violation.carried ? violation.carried :
        {id: record.id, note: record.note || "", holds: record.holds || "until-changed", from: moduleLabel};
      out.set(r.key, c);
    }
    return out;
  }

  // Single authoritative pose presence check covering top-level instances/parts (including variant choices),
  // a report tree, a flattened model/view, or loaded children.
  function hasAnyPose(project, context = null) {
    if (project) {
      for (const k of Object.keys(project)) {
        if (!k.startsWith("assembly.")) continue;
        const r = project[k];
        if (!r || (r.type !== "instance" && r.type !== "part")) continue;
        if (r.pose) return true;
        if (r.choices && Object.values(r.choices).some(c => c?.pose)) return true;
      }
    }
    if (!context) return false;
    if (Array.isArray(context.tree) && context.tree.some(n => n.pose || n.depth > 0)) return true;
    if (context.instances && [...context.instances.values()].some(i => i.pose)) return true;
    if (context.modules && [...context.modules.values()].some(m => m.pose)) return true;
    if (context.parts && [...context.parts.values()].some(p => p.pose)) return true;
    if (context.children && G.WaffleAssemblyTree && project) {
      const variants = [null, ...(G.Waffle?.variants?.list?.(project) || []).map(v => v.id)];
      for (const v of variants) {
        const {model} = G.WaffleAssemblyTree.flat(project, context.children, {variant: v, all: true});
        if ([...model.instances.values()].some(i => i.pose) || [...model.modules.values()].some(m => m.pose) || [...model.parts.values()].some(p => p.pose)) return true;
      }
    }
    return false;
  }

  function wantsSpace(checks) {
    return !checks?.length || SPACE_CHECKS.some(id => F.takes(checks, id));
  }

  // Shared headless evaluation used by MCP check, MCP assembly_report(findings), and tests.
  function evaluate(project, children, {variant = null, checks, fit, wantSpace = true, modelMesh, propose = false} = {}) {
    const S = G.WaffleAssembly, Fit = G.WaffleAssemblyFit;
    if (!S) return null;
    const view = S.open(project, children, {variant}), r = S.report(project, children, {variant}, view);
    const raw = [...r.findings], diagnostics = [], notes = [...(r.notChecked || [])], notChecked = [...(r.notChecked || [])];
    let clearance = null;
    if (wantSpace && wantsSpace(checks)) {
      const hasPose = hasAnyPose(null, view);
      if (!hasPose && !fit) {
        if (view.instances.size > 0) {
          notChecked.push("placement and clearance");
          notes.push("Placement and clearance not checked (boards have no positions).");
        }
      } else if (fit || Fit) {
        clearance = fit || Fit.clearance(project, children, {variant, modelMesh, propose});
        const seenKeys = new Set(raw.map(f => f.key));
        for (const f of clearance.findings) if (!seenKeys.has(f.key)) { seenKeys.add(f.key); raw.push(f); }
        if (clearance.diagnostics?.length) diagnostics.push(...clearance.diagnostics);
        if (clearance.notes?.length) notes.push(...clearance.notes);
        if (clearance.notChecked?.length) notChecked.push(...clearance.notChecked);
      }
    }
    return {raw, diagnostics, notes, notChecked, report: r, fit: clearance, view};
  }

  F.provide({
    id: "assembly",
    order: 60,
    per: "project",
    domains: ["assembly"],
    applies: hasAssemblyRows,
    checks: () => CHECKS.map(({id, title}) => ({id, title})),
    title: rest => BY_KIND.get(rest)?.title || rest,
    finding,
    run({project, request, env}) {
      if (!F.mayTake(request.checks, "assembly")) return null;
      if (typeof env.assembly === "function") return env.assembly(project, request);
      if (!G.WaffleAssembly || !env.children) return null;
      return evaluate(project, env.children, {
        variant: request.variant ?? null,
        checks: request.checks,
        fit: env.fit,
        wantSpace: request.wantSpace !== false,
        modelMesh: env.modelMesh
      });
    }
  });

  return Object.freeze({CHECKS, BY_KIND, SPACE_CHECKS, FIT_FINDING_REASONS, hasAssemblyRows, hasAnyPose, kindOf, specOf, titleOf, isWaivable, stopsRelease, finding, carriedMap, evaluate, wantsSpace, canon});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyFindings;
