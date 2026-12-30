"use strict";
// WaffleCrossFindings: cross-domain checks as a findings engine (kernel/findings/findings.js).
// Headless (no page code); the live client and cross-document badges live in checks-cross.js beside this file.
//
// Checks (domains schematic and layout, one Problems row with a location in each document):
//   cross.sync           every difference Update PCB would apply (WaffleECO.plan, as the sync status bar):
//                        "Board out of sync: R12 footprint 0603 → 0805"; Fix opens the ECO.
//   cross.pinMatrix      the ERC connection matrix on the board's own nets (pad nets and the symbol pins'
//                        electrical types): a board-only net edit that shorts two outputs. Pins the
//                        schematic already joins are left to ERC.
//   cross.intent         intent the layout cannot meet: a differential or bus signal (WaffleSignals) whose
//                        nets are missing on a board that has its parts, and the findings of the intent
//                        sources below. Impedance profile findings are DRC's (impedance-checks.js under the
//                        Width and Differential Pairs Routing rules, layout.width and layout.diffPairsRouting).
//   cross.footprintPins  a footprint pad no symbol pin maps to, and the reverse, per placed component.
//
// Adapter seam for intent checks from other modules:
//   WaffleCrossFindings.intentSource({id, run(project, board, env) → findings})
//   A finding: {check?: "cross.intent.<what>", severity?: error|warning|hint, text, signal?, net?, objects?:
//   [{doc, id}], at?: [{doc, point}], measure?: {actual, required, limit, unit}, sig?}. env: {scopeEnv,
//   model, defs}. Keys follow findings.js: check + objects + sig (no positions).
if (!globalThis.WaffleFindings && typeof require === "function") require("../../kernel/findings/findings.js");
globalThis.WaffleCrossFindings = (() => {
  const G = globalThis, K = () => G.WaffleChecks;
  const CHECKS = [["cross.sync", "Out of sync"], ["cross.pinMatrix", "Connection Matrix"], ["cross.intent", "Signal intent"], ["cross.footprintPins", "Footprint pins"]].map(([id, title]) => ({id, title}));
  const up = s => String(s ?? "").trim().toUpperCase();

  // ---------------------------------------------------------------- findings → violations
  function fromCross(x) {
    if (!x?.check) return null;
    const objects = (x.objects || []).filter(o => o?.id), at = (x.at || []).map(a => ({doc: a.doc ?? null, point: WaffleFindings.point(a.point)})).filter(a => a.point);
    return WaffleFindings.make({key: WaffleFindings.keyOf(x.check, x.rule || "", (x.keyObjects || objects).map(o => (o.doc ?? "") + "/" + o.id), x.sig ?? x.text), check: x.check, source: "cross", severity: x.severity || "warning",
      domain: x.domain || "schematic", doc: x.doc ?? objects[0]?.doc ?? at[0]?.doc ?? null, objects, at, text: x.text, subject: x.subject, measure: x.measure, origin: x.origin}, x);
  }

  // ---------------------------------------------------------------- the checks
  const defsOf = p => new Map((p.library || []).map(d => [d.id, d]));
  const partsOf = d => d.items.filter(i => i.kind === "part");
  // The board designators of schematic part i on sheet s (WaffleHierarchy.boardRefs: on a repeated sheet R1
  // places R1_CH1 and R1_CH2, or a plain R1). Channels are read on first use.
  function boardRefs(p) {
    let channels;
    return (s, i) => G.WaffleHierarchy.boardRefs(channels ??= G.WaffleHierarchy.projectChannels(p), s, i);
  }
  // A board's comparison is reused while the sheets, library and board comparison inputs hold: the
  // synchronous checks keep the plan, the live client the worker's findings. Only the presence of
  // copper on a net affects whether a change is reported, so routing on existing nets compares nothing.
  // No scope: each board is compared with what it expects (Waffle.boardExpects).
  const plans = new WeakMap(), PLAN = {direction: "pcb", layout: false};
  function stampOf(p, b) {
    const U = G.WaffleJournal, parts = [], copper = new Set();
    let stamp = "";
    for (const d of p.documents) {
      if (d.kind !== "schematic") continue;
      const v = U?.documentVersions?.(d, p);
      if (!v) return null;
      stamp += d.id + ":" + v.floor + "/" + v.items + "/" + v.outer + ",";
    }
    const v0 = U?.documentVersions?.(b, p);
    if (!v0) return null;
    for (const i of b.items) {
      if (i.kind === "part") parts.push(i);
      else if (typeof i.net === "string" && i.net) copper.add(i.net);
    }
    // Other boards' scopes and shared parts change what this board expects (Waffle.boardExpects).
    return stamp + "|" + v0.library + "|" + v0.project + "|" + v0.parameters + "|" + v0.outer + "|" + U.reconciledVersion?.() + "|" + JSON.stringify([parts, [...copper].sort()]) +
      "|" + G.Waffle.boardExpects(p, b).print;
  }
  // The remembered comparison of board b, when its stamp still holds: {plan?, findings?}.
  function remembered(p, b, stamp) {
    const hit = stamp != null && plans.get(b);
    return hit && hit.project === p && hit.stamp === stamp ? hit : null;
  }
  function remember(p, b, stamp, entry) { if (stamp != null) plans.set(b, {project: p, stamp, ...entry}); }
  function planOf(E, p, b) {
    const stamp = stampOf(p, b), hit = remembered(p, b, stamp);
    if (hit?.plan) return hit.plan;
    const plan = E.plan(p, {...PLAN, board: b.id});
    remember(p, b, stamp, {plan});
    return plan;
  }
  const fail = (notes, diagnostics, b, message) => {
    notes.push(message);
    diagnostics.push({code: "engine-failed", engine: "cross", message, ...(b?.id ? {document_id: b.id} : {})});
  };
  function sync(p, out, notes, diagnostics) {
    const E = G.WaffleECO, F = G.WaffleECOFindings;
    if (!E?.plan || !F?.boards) return;
    for (const b of F.boards(p)) {
      try { for (const row of F.forBoard(p, b, planOf(E, p, b))) out.push(row); }
      catch (e) { fail(notes, diagnostics, b, b.name + ": " + (e?.message ?? String(e))); }
    }
  }
  // The schematic net of each component pin (ref/pin), from the compiled project.
  function schematicNets(hier) {
    const out = new Map();
    for (const n of hier?.nets || []) for (const x of n.pins) out.set(up(x.ref) + "/" + x.pin.number, n.name);
    return out;
  }
  // Board nets that connect pins the ERC matrix forbids. The compiled project is read only when there is one.
  function pinConflicts(p) {
    const E = G.WaffleERC, out = [];
    if (!E?.settings) return out;
    const cfg = E.settings(p), defs = defsOf(p), schDefs = new Map(), refs = boardRefs(p);
    for (const s of p.documents.filter(d => d.kind === "schematic")) for (const i of partsOf(s)) if (defs.get(i.def)?.symbol) for (const r of refs(s, i)) schDefs.set(r, defs.get(i.def));
    const PIN = E.PIN_TYPES;
    for (const b of p.documents.filter(d => d.kind === "pcb")) {
      const nets = new Map();
      for (const part of partsOf(b)) {
        const sd = defs.get(part.def)?.symbol ? defs.get(part.def) : schDefs.get(up(part.ref));
        const pins = new Map((sd?.symbol?.pins || []).map(q => [String(q.number), q]));
        for (const [num, net] of Object.entries(part.pinNets || {})) {
          const q = pins.get(String(num)), t = q ? E.pinType(q) : undefined;
          if (!net || t === undefined) continue;
          if (!nets.has(net)) nets.set(net, new Map());
          const m = nets.get(net); if (!m.has(t)) m.set(t, []); m.get(t).push({part, num: String(num), q});
        }
      }
      for (const [net, typed] of nets) {
        for (const {a, b: c, severity, involved} of E.pinClashes(typed, cfg.matrix)) {
          // Pins the schematic already joins: ERC reports them there.
          const joined = sch => { const names = new Set(involved.map(v => sch.get(up(v.part.ref) + "/" + v.num))); return names.size === 1 && !names.has(undefined); };
          const pinText = v => PIN[E.pinType(v.q)] + " pin " + v.part.ref + "-" + v.num;
          out.push({joined, row: {check: "cross.pinMatrix", severity, doc: b.id, domain: "layout", objects: involved.slice(0, 8).map(v => ({doc: b.id, id: v.part.id})),
            at: [{doc: b.id, point: [involved[0].part.x, involved[0].part.y]}], sig: net + "|" + a + "," + c, subject: {net},
            text: "Board net " + net + " connects " + (a === c ? "multiple " + PIN[a] + " pins" : PIN[a] + " and " + PIN[c] + " pins") + " (" + involved.slice(0, 4).map(pinText).join(", ") +
              (involved.length > 4 ? " and " + (involved.length - 4) + " more" : "") + "), which the schematic keeps apart"}});
        }
      }
    }
    return out;
  }
  function pinMatrix(conflicts, hier, out) {
    if (!conflicts.length) return;
    const sch = schematicNets(hier);
    for (const c of conflicts) if (!c.joined(sch)) out.push(c.row);
  }
  function footprintPins(p, out) {
    const defs = defsOf(p), seen = new Set(), sheets = p.documents.filter(d => d.kind === "schematic");
    const schByRef = new Map(), refs = boardRefs(p);
    for (const s of sheets) for (const i of partsOf(s)) for (const r of refs(s, i)) if (!schByRef.has(r)) schByRef.set(r, {i, s});
    for (const b of p.documents.filter(d => d.kind === "pcb")) for (const part of partsOf(b)) {
      const fd = defs.get(part.def), fp = G.Waffle.placedFootprint(defs, part, b);
      const sc = schByRef.get(up(part.ref)), sd = defs.get(sc?.i.def);
      if (!fp || !sd?.symbol || G.WaffleSchObjects?.notElectrical?.(sc.i, sd)) continue;
      const k = sd.id + "|" + fd.id + "|" + (part.footprintName || "");
      if (seen.has(k)) continue;
      seen.add(k);
      const pins = new Set((sd.symbol.pins || []).map(q => String(q.number ?? "")).filter(Boolean)), pads = new Set((fp.pads || []).filter(q => !q.thermalVia).map(q => String(q.number ?? "")).filter(Boolean));
      const noPad = [...pins].filter(n => !pads.has(n)), noPin = [...pads].filter(n => !pins.has(n));
      if (!noPad.length && !noPin.length) continue;
      const nat = (x, y) => x.localeCompare(y, undefined, {numeric: true}), list = a => a.sort(nat).slice(0, 8).join(", ") + (a.length > 8 ? " and " + (a.length - 8) + " more" : "");
      out.push({check: "cross.footprintPins", severity: "warning", doc: sc.s.id, domain: "schematic", objects: [{doc: sc.s.id, id: sc.i.id}, {doc: b.id, id: part.id}],
        at: [{doc: sc.s.id, point: [sc.i.x, sc.i.y]}, {doc: b.id, point: [part.x, part.y]}], sig: noPad.join(",") + "|" + noPin.join(","), subject: {component: part.ref},
        text: part.ref + " (" + (sd.name || sd.id) + " on " + (fp.name || fd.name || fd.id) + "): " + [noPad.length ? "symbol pin" + (noPad.length === 1 ? " " : "s ") + list(noPad) + " " + (noPad.length === 1 ? "has" : "have") + " no footprint pad" : "",
          noPin.length ? "pad" + (noPin.length === 1 ? " " : "s ") + list(noPin) + " " + (noPin.length === 1 ? "has" : "have") + " no symbol pin" : ""].filter(Boolean).join("; ")});
    }
  }
  const intentSources = new Map();
  function intentSource(spec) { if (!spec?.id || typeof spec.run !== "function") throw Error("An intent source needs id and run."); intentSources.set(spec.id, spec); }
  function intent(p, out, notes, diagnostics) {
    const S = G.WaffleSignals, defs = defsOf(p);
    for (const b of p.documents.filter(d => d.kind === "pcb")) {
      let M = null, env = null;
      try { M = S?.model?.(p, b, {defs}) || null; env = S?.scopeEnv?.(b, p) || null; } catch (e) { fail(notes, diagnostics, b, b.name + ": signals: " + (e?.message ?? String(e))); }
      const boardNets = new Set();
      for (const i of b.items) { if (i.net) boardNets.add(i.net); if (i.kind === "part") for (const n of Object.values(i.pinNets || {})) if (n) boardNets.add(n); }
      if (M && boardNets.size) for (const s of M.signals || []) {
        if (s.kind !== "diff" && s.kind !== "bus") continue;
        const nets = [...new Set((s.legs || []).flatMap(l => l.nets || []))], missing = nets.filter(n => !boardNets.has(n));
        if (!missing.length || missing.length === nets.length && s.kind === "bus") continue;
        out.push({check: "cross.intent", severity: "warning", doc: b.id, domain: "layout", objects: [], at: [], sig: s.id + "|" + missing.join(","), subject: {signal: s.name},
          text: (s.kind === "diff" ? "Differential" : "Bus") + " signal " + s.name + ": " + missing.slice(0, 4).join(", ") + (missing.length > 4 ? " and " + (missing.length - 4) + " more" : "") + " not on " + b.name});
      }
      // Other modules' intent checks.
      for (const src of intentSources.values()) {
        let got = [];
        try { got = src.run(p, b, {scopeEnv: env, model: M, defs}) || []; } catch (e) { fail(notes, diagnostics, b, b.name + ": " + src.id + ": " + (e?.message ?? String(e))); }
        for (const f of got) out.push({check: /^cross\.intent(\.|$)/.test(f.check || "") ? f.check : "cross.intent", severity: f.severity || "warning", doc: f.doc ?? b.id, domain: "layout",
          objects: f.objects || [], at: f.at || [], sig: f.sig ?? (src.id + "|" + (f.signal || f.net || "") + "|" + (f.text || "")), subject: {signal: f.signal, net: f.net}, measure: f.measure, text: f.text, origin: {kind: "intent", source: src.id}});
      }
    }
  }
  function resolveHierarchy(p, given, notes, diagnostics) {
    if (given) return {ok: true, hier: given};
    const H = G.WaffleHierarchy;
    if (!H) {
      fail(notes, diagnostics, null, "cross.pinMatrix: sheet hierarchy is not loaded.");
      return {ok: false, hier: null};
    }
    try {
      const defs = defsOf(p);
      return {ok: true, hier: H.compileCached ? H.compileCached(p, {defs, publish: false}) : H.compile(p, {defs})};
    } catch (e) {
      fail(notes, diagnostics, null, "cross.pinMatrix: " + (e?.message ?? String(e)));
      return {ok: false, hier: null};
    }
  }
  // Every cross-domain finding of a project (headless and live).
  function run(p, o = {}, online) {
    const {findings: out = [], notes = [], diagnostics = [], conflicts, hierarchy} = online || {};
    const want = id => !o.checks?.length || o.checks.some(c => id === c || id.startsWith(c + ".") || c.startsWith(id));
    if (!p.documents.some(d => d.kind === "pcb") || !p.documents.some(d => d.kind === "schematic")) return {list: [], notes, diagnostics};
    if (want("cross.sync") && !online) sync(p, out, notes, diagnostics);
    if (want("cross.pinMatrix")) {
      if (!conflicts && !G.WaffleHierarchy) {
        fail(notes, diagnostics, null, "cross.pinMatrix: sheet hierarchy is not loaded.");
      } else {
        let list = conflicts;
        if (!list) {
          try { list = pinConflicts(p); }
          catch (e) { fail(notes, diagnostics, null, "cross.pinMatrix: " + (e?.message ?? String(e))); list = null; }
        }
        if (list?.length) {
          const ercHier = online ? (hierarchy ?? K()?.state?.("erc")?.hierarchy) : null;
          const resolved = resolveHierarchy(p, ercHier, notes, diagnostics);
          if (resolved.ok) pinMatrix(list, resolved.hier, out);
        }
      }
    }
    if (want("cross.intent")) intent(p, out, notes, diagnostics);
    if (want("cross.footprintPins")) {
      if (!G.WaffleHierarchy) {
        fail(notes, diagnostics, null, "cross.footprintPins: sheet hierarchy is not loaded.");
      } else {
        try { footprintPins(p, out); }
        catch (e) { fail(notes, diagnostics, null, "cross.footprintPins: " + (e?.message ?? String(e))); }
      }
    }
    return {list: out.map(fromCross).filter(Boolean), notes, diagnostics};
  }

  // They compare the sheets with the boards: a request for some documents, or for one domain, has nothing for them.
  WaffleFindings.provide({id: "cross", label: "Cross-domain checks", order: 30, reads: ["schematic", "pcb"], per: "project", checks: CHECKS, finding: v => v,
    run({project, request}) {
      if (!request.whole || request.domains.length !== 2 || request.checks?.length && !request.checks.some(c => c.startsWith("cross"))) return null;
      const r = run(project, {checks: request.checks});
      return {raw: r.list, notes: r.notes, diagnostics: r.diagnostics};
    }});
  return Object.freeze({run, fromCross, intentSource, boardRefs, plans, PLAN, stampOf, remembered, remember, planOf, pinConflicts});
})();
