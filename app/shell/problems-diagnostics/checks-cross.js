"use strict";
// Cross-domain checks and projection (docs/design/unified-rules-and-checks.md §2.4). Loaded with checks.js.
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
//   WaffleChecksCross.intentSource({id, run(project, board, env) → findings})
//   A finding: {check?: "cross.intent.<what>", severity?: error|warning|hint, text, signal?, net?, objects?:
//   [{doc, id}], at?: [{doc, point}], measure?: {actual, required, limit, unit}, sig?}. env: {scopeEnv,
//   model, defs}. Keys follow findings.js: check + objects + sig (no positions).
//
// Projection: a problem is shown in the document that owns its objects and, aggregated, in the other
// editor: board problems on a net as one badge at that net's labels on each sheet ("GND: 3
// problems on Board"), board problems on a component at its symbol, schematic problems of a component
// at its footprint. A badge is the severity glyph drawn hollow with an arrow out, and the count when
// there are several (problem-marks.js). PCB overviews group nearby projected components. A click goes
// to a problem of the component whose badge is drawn.
globalThis.WaffleChecksCross = (() => {
  const G = globalThis, K = () => G.WaffleChecks;
  const CHECKS = [["cross.sync", "WaffleECO", ["warning"]], ["cross.pinMatrix", "WaffleERC", ["error", "warning"]],
    ["cross.intent", "WaffleSignals", ["error", "warning", "hint"]], ["cross.footprintPins", "WaffleChecks", ["warning"]]]
    .map(([id, module, tiers]) => ({id, domains: ["schematic", "layout"], tiers, module, incremental: "project", cost: id === "cross.sync" ? "heavy" : "cheap"}));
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
    const U = G.WaffleUndoStore, parts = [], copper = new Set();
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
  function sync(p, out, notes) {
    const E = G.WaffleECO, F = G.WaffleECOFindings;
    if (!E?.plan || !F?.boards) return;
    for (const b of F.boards(p)) {
      try { for (const row of F.forBoard(p, b, planOf(E, p, b))) out.push(row); }
      catch (e) { notes.push(b.name + ": " + e.message); }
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
    const CLASS = {Warning: "warning", Error: "error", Fatal: "error"}, PIN = E.PIN_TYPES;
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
        const types = [...typed.keys()].sort((a, b) => a - b);
        for (let x = 0; x < types.length; x++) for (let y = x; y < types.length; y++) {
          const a = types[x], c = types[y], mode = cfg.matrix[Math.min(a, c) + "," + Math.max(a, c)];
          if (!CLASS[mode] || (a === c && typed.get(a).length < 2)) continue;
          const involved = a === c ? typed.get(a) : [...typed.get(a), ...typed.get(c)];
          // Pins the schematic already joins: ERC reports them there.
          const joined = sch => { const names = new Set(involved.map(v => sch.get(up(v.part.ref) + "/" + v.num))); return names.size === 1 && !names.has(undefined); };
          const pinText = v => PIN[E.pinType(v.q)] + " pin " + v.part.ref + "-" + v.num;
          out.push({joined, row: {check: "cross.pinMatrix", severity: CLASS[mode], doc: b.id, domain: "layout", objects: involved.slice(0, 8).map(v => ({doc: b.id, id: v.part.id})),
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
  function intent(p, out, notes) {
    const S = G.WaffleSignals, defs = defsOf(p);
    for (const b of p.documents.filter(d => d.kind === "pcb")) {
      let M = null, env = null;
      try { M = S?.model?.(p, b, {defs}) || null; env = S?.scopeEnv?.(b, p) || null; } catch (e) { notes.push(b.name + ": signals: " + e.message); }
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
        try { got = src.run(p, b, {scopeEnv: env, model: M, defs}) || []; } catch (e) { notes.push(b.name + ": " + src.id + ": " + e.message); }
        for (const f of got) out.push({check: /^cross\.intent(\.|$)/.test(f.check || "") ? f.check : "cross.intent", severity: f.severity || "warning", doc: f.doc ?? b.id, domain: "layout",
          objects: f.objects || [], at: f.at || [], sig: f.sig ?? (src.id + "|" + (f.signal || f.net || "") + "|" + (f.text || "")), subject: {signal: f.signal, net: f.net}, measure: f.measure, text: f.text, origin: {kind: "intent", source: src.id}});
      }
    }
  }
  // Every cross-domain finding of a project (headless and live).
  function run(p, o = {}, online) {
    const {findings:out = [], notes = [], conflicts, hierarchy = K().state?.("erc")?.hierarchy} = online || {};
    const want = id => !o.checks?.length || o.checks.some(c => id === c || id.startsWith(c + ".") || c.startsWith(id));
    if (!p.documents.some(d => d.kind === "pcb") || !p.documents.some(d => d.kind === "schematic")) return {list: [], notes};
    if (want("cross.sync") && !online) sync(p, out, notes);
    if (want("cross.pinMatrix")) pinMatrix(conflicts || pinConflicts(p), hierarchy, out);
    if (want("cross.intent")) intent(p, out, notes);
    if (want("cross.footprintPins")) footprintPins(p, out);
    return {list: out.map(fromCross).filter(Boolean), notes};
  }

  // ---------------------------------------------------------------- live
  let state = {project: null, versions: null, disk: null};
  function versionsOf(p) {
    const U = G.WaffleUndoStore, parts = [];
    for (const d of p?.documents || []) { const v = U?.documentVersions?.(d, p); if (!v) return null; parts.push(d.id + ":" + v.floor + "/" + v.items + "/" + v.outer); }
    const v0 = p?.documents?.[0] && U?.documentVersions?.(p.documents[0], p);
    return v0 ? parts.join(",") + "|" + v0.library + "|" + v0.project + "|" + v0.parameters : null;
  }
  function client(h) {
    const S = K().scheduler;
    const diskVersion = () => G.WaffleUndoStore?.reconciledVersion?.();
    const worker = () => typeof Worker === "function" && G.WaffleNavHost === h;
    S.client({id: "cross", key: () => "cross:live", phase: () => "idle", unrecorded: () => worker() ? "idle" : "sync", efficiency: true,
      delay: () => (G.WafflePower?.efficient?.() ? 3000 : 800),
      docs: () => { const p = h.project?.(); return p?.documents?.some(d => d.kind === "pcb") && p.documents.some(d => d.kind === "schematic") ? [p] : []; },
      reads: versionsOf,
      due(p) {
        return state.project !== p || state.versions == null || state.versions !== versionsOf(p) || state.disk !== diskVersion();
      },
      *start(p) {
        while (h.drag?.()?.before) yield S.WAIT;
        const versions = versionsOf(p), disk = diskVersion();
        // (No check here reads poured copper: a refill that lands leaves the pass standing, if the journal shows what it read.)
        const sameRevision = G.WaffleProjectSession.holdRevision(h, versions != null);
        const current = () => h.project?.() === p && sameRevision() && diskVersion() === disk && !h.drag?.()?.before;
        const retry = () => queueMicrotask(() => { if (h.project?.() === p) S.plan("cross"); });
        const F = G.WaffleECOFindings, findings = [], notes = [], fresh = [], controller = new AbortController();
        try {
          for (const b of F?.boards ? F.boards(p) : []) {
            const stamp = stampOf(p, b), hit = remembered(p, b, stamp);
            let result = hit && {findings:hit.findings || F.forBoard(p, b, hit.plan)};
            if (!result && worker()) {
              try {
                const W = G.WaffleDesignWorker || (yield G.WaffleLazy?.need?.("WaffleDesignWorker"));
                if (W && current()) result = yield W.run(h, "eco-compare", {boardId:b.id}, {signal:controller.signal, isCurrent:current});
              } catch (e) { if (e?.name === "AbortError") return retry(); }
            }
            if (!current()) return retry();
            if (!result) try {
              const E = G.WaffleECO || (yield G.WaffleLazy?.need?.("WaffleECO"));
              if (!current()) return retry();
              const plan = E?.planAsync ? (yield E.planAsync(p, {...PLAN, board:b.id}, () => current() && !controller.signal.aborted)) : E?.plan && planOf(E, p, b);
              if (plan && current()) result = {findings:F.forBoard(p, b, plan), plan};
            } catch (e) { result = {error:e.message}; }
            if (result?.error) notes.push(b.name + ": " + result.error);
            else if (!hit && result?.findings) fresh.push([b, stamp, {plan:result.plan, findings:result.findings}]);
            for (const row of result?.findings || []) findings.push(row);
          }
          if (!current()) return retry();
          // The live check's reply has no compiled project: the design worker sends it when asked.
          const conflicts = pinConflicts(p);
          let hierarchy;
          if (conflicts.length && worker()) try {
            const L = G.WaffleLiveSchematic || (yield G.WaffleLazy?.need?.("WaffleLiveSchematic"));
            if (L && current()) hierarchy = (yield L.request(h, {signal:controller.signal})).hierarchy;
          } catch (e) { if (e?.name === "AbortError") return retry(); notes.push("cross.pinMatrix: " + e.message); conflicts.length = 0; }
          if (!current() || versions != null && versions !== versionsOf(p)) return retry();
          for (const [b, stamp, entry] of fresh) remember(p, b, stamp, entry);
          const r = run(p, {}, {findings, notes, conflicts, hierarchy});
          state = {project:p, versions:versionsOf(p), disk};
          K().publish("project", "cross", r.list, x => x);
          return r;
        } finally { controller.abort(); }
      }});
    h.on?.("folder-owner", () => { state.versions = null; S.plan("cross"); });
    h.on?.("replace", () => { if (state.project !== h.project?.()) state = {project:null, versions:null, disk:null}; });
  }

  // ---------------------------------------------------------------- projection
  let cache = {rev: -1, project: null, byDoc: new Map()};
  // The net(s) a board problem is on: its subject, else its objects' nets.
  function netsOfProblem(v, board, byId = itemsById(board)) {
    if (v.subject?.net) return [v.subject.net];
    const out = new Set();
    for (const o of v.objects) { const it = byId.get(o.id); if (it?.net) out.add(it.net); }
    return [...out];
  }
  // A document's items by id (the first of an id, as items.find), built once per projection pass.
  let byIdOf = new WeakMap();
  function itemsById(d) {
    let m = byIdOf.get(d);
    if (!m) { m = new Map(); for (const i of d?.items || []) if (i && !m.has(i.id)) m.set(i.id, i); byIdOf.set(d, m); }
    return m;
  }
  // A component's badge sits at its top-right corner, off the body a press selects and drags.
  function corner(h, d, it) {
    let b = null;
    try { b = G.WaffleNavCommon?.itemBox?.(d, h.defs?.(), it); } catch { b = null; }
    return b ? [b[2], b[1]] : [it.x, it.y];
  }
  // A document's parts by board designator (refs: boardRefs), read when a problem first asks for one: with
  // no problem to show, which is the usual case after an edit, the document's items are not read at all.
  const partsByRef = (d, refs) => { let map = null; return () => map ??= new Map(partsOf(d).flatMap(i => (refs ? refs(d, i) : [up(i.ref)]).map(r => [r, i]))); };
  function visibleSchematicBadges(d, list) {
    if (d?.kind !== "schematic" || !list.length) return list;
    const hidden = G.WaffleSchChannels?.hiddenIds?.(d);
    if (!hidden?.size) return list;
    const out = [];
    for (const b of list) {
      if (b._partId) {
        if (!hidden.has(b._partId)) out.push(b);
        continue;
      }
      if (b._netSpots?.length) {
        const spot = b._netSpots.find(x => !x.id || !hidden.has(x.id));
        if (!spot) continue;
        out.push(spot.at === b.at ? b : {...b, at: spot.at});
        continue;
      }
      out.push(b);
    }
    return out;
  }
  // Badges to draw on document d: {at, count, text, problems, severity}.
  function projected(h, d) {
    const C = K(), p = h.project?.();
    if (!C || !p || !d) return [];
    if (cache.rev !== C.revision() || cache.project !== p) cache = {rev: C.revision(), project: p, byDoc: new Map()};
    if (cache.byDoc.has(d.id)) return visibleSchematicBadges(d, cache.byDoc.get(d.id));
    byIdOf = new WeakMap();
    const refs = boardRefs(p);
    // at: a point, or a function giving it (evaluated once per badge).
    const badges = new Map(), add = (key, at, v, label, meta) => {
      let b = badges.get(key);
      if (!b) {
        if (typeof at === "function") at = at();
        if (!at) return;
        badges.set(key, b = {at, problems: [], label, severity: v.severity, ...meta});
      } else if (!at) return;
      b.problems.push(v);
      if ((WaffleFindings.RANK[v.severity] ?? 9) < (WaffleFindings.RANK[b.severity] ?? 9)) b.severity = v.severity;
    };
    if (d.kind === "schematic") {
      const graph = C.state?.("erc")?.graphs?.find(g => g.doc === d), byRef = partsByRef(d, refs);
      // (Layout findings are published under a board or the project: the sheets' own layers are not read.)
      const scopes = new Set(["project", ...p.documents.filter(x => x.kind === "pcb").map(x => x.id)]);
      for (const v of C.violations({domain: "layout", scopes})) {
        if (v.severity === "hint" || v.source === "drc-waived") continue;
        const board = p.documents.find(x => x.id === v.doc);
        if (!board || board.kind !== "pcb") continue;
        // Problems on a component: at its symbol.
        let placed = false;
        for (const o of v.objects) {
          const it = itemsById(board).get(o.id);
          if (it?.kind !== "part") continue;
          const s = byRef().get(up(it.ref));
          if (s) { add("part:" + s.id, () => corner(h, d, s), v, it.ref, {_partId: s.id}); placed = true; }
        }
        if (placed || !graph) continue;
        // Problems on a net: at the net's labels on this sheet (else its first pin).
        for (const net of netsOfProblem(v, board)) {
          const g = graph.nets.find(n => n.name === net || n.names?.has?.(net));
          if (!g) continue;
          const src = g.sources?.[0]?.item, at = g.at ?? (src && Number.isFinite(src.x) ? [src.x, src.y] : g.pins?.[0]?.pin?.at);
          const _netSpots = [
            ...(g.sources || []).map(x => ({id: x.item?.id || null, at: g.at ?? (Number.isFinite(x.item?.x) ? [x.item.x, x.item.y] : null)})).filter(x => x.at),
            ...(g.pins || []).map(x => ({id: x.part?.id || x.pin?.part?.id || null, at: x.pin?.at || null})).filter(x => x.at)
          ];
          add("net:" + net, at, v, net, _netSpots.length ? {_netSpots} : null);
        }
      }
    } else if (d.kind === "pcb") {
      const byRef = partsByRef(d);
      const sheets = new Map(p.documents.filter(x => x.kind === "schematic").map(x => [x.id, x]));
      // (Schematic findings are published under a sheet or the project: the boards' own layers are not read.)
      for (const v of C.violations({domain: "schematic", scopes: new Set(["project", ...sheets.keys()])})) {
        // Uncompiled hints stay on their source document. ERC can also report board-owned findings.
        if (v.source === "cross" || v.severity === "hint" || !sheets.has(v.doc)) continue;
        for (const o of v.objects) {
          const sheet = sheets.get(o.doc ?? v.doc);
          const it = sheet && itemsById(sheet).get(o.id);
          if (it?.kind !== "part") continue;
          for (const r of refs(sheet, it)) {
            const bp = byRef().get(r);
            if (bp) add("part:" + bp.id, () => corner(h, d, bp), v, bp.ref);
          }
        }
      }
    }
    const list = [...badges.values()].map(b => {
      const where = d.kind === "schematic" ? "on the board" : "on the schematic";
      return {...b, count: b.problems.length, text: b.label + ": " + b.problems.length + " problem" + (b.problems.length === 1 ? "" : "s") + " " + where + " (" + [...new Set(b.problems.map(v => WaffleFindings.title(v.check)))].slice(0, 3).join(", ") + ")"};
    });
    cache.byDoc.set(d.id, list);
    return visibleSchematicBadges(d, list);
  }
  // Board badges (schematic problems of a component); sheets draw theirs in sch-markers.js.
  let planFor;
  const badgeScore = b => -(WaffleFindings.RANK[b.severity] ?? 9);
  const badgeReaches = ({screen:[x,y], radius}, [left,top,right,bottom]) =>
    x + radius >= left && x - radius <= right && y + radius >= top && y - radius <= bottom;
  function boardBadgePlan(d, frame, list) {
    const P = G.WaffleProblemMarks;
    const cell = P.pcbCell(frame);
    if (!cell || list.length < 2) return null;
    return (planFor ||= P.register())(d, frame, [list], () => {
      const {at: offset, radius: reach} = P.badgeDetail([0,0], frame.scale, "pcb");
      const center = b => [b.at[0] + offset[0], b.at[1] + offset[1]];
      const groups = P.cells(list, b => b.at, 1, cell, badgeScore), marks = [];
      const view = frame.width && frame.height && [0,0,frame.width,frame.height];
      const radius = reach + 5;
      for (const group of groups) {
        const rep = P.visibleWinner(group, frame, center, badgeScore);
        const badge = group.members.length > 1 ? {at:rep.at, severity:rep.severity, count:1} : rep;
        const at = center(rep), screen = frame.worldToScreen(at);
        // The original count on an isolated badge may extend beyond its glyph.
        const mark = {at, screen, reach, radius:badge.count > 1 ? radius + 20 : radius, live:true, group, rep, badge};
        if (!view || badgeReaches(mark, view)) marks.push(mark);
      }
      return {marks, badges:marks.map(m => m.badge), groups, center, radius};
    });
  }
  function groupBadge(mark) {
    const {group, rep} = mark;
    if (group.members.length === 1) return rep;
    if (mark.detail) return mark.detail;
    // Keep the winning component's own most severe problem first for the existing cross-probe.
    const entries = new Map(), first = rep.problems.find(v => v.severity === rep.severity) || rep.problems[0];
    const add = (raw, label) => {
      if (!entries.has(raw)) entries.set(raw, {raw, labels:[]});
      const labels = entries.get(raw).labels;
      if (!labels.includes(label)) labels.push(label);
    };
    if (first) add(first, rep.label);
    for (const b of group.members) for (const v of b.problems) add(v, b.label);
    return mark.detail = {...rep, count:entries.size, problems:[...entries.keys()], entries:[...entries.values()]};
  }
  function render(h, d) {
    if (d?.kind !== "pcb") return null;
    const list = projected(h, d);
    if (!list.length) return null;
    const overlay = (ctx, a) => {
      const plan = boardBadgePlan(d, a, list);
      const areas = a.damageRects?.length ? a.damageRects : a.area ? [a.area] : null;
      const badges = !plan ? list : !areas ? plan.badges : plan.marks.filter(m => areas.some(box => badgeReaches(m,box))).map(m => m.badge);
      const M = G.WaffleProblemMarks;
      M.paintBadges(ctx, a, badges, "pcb", M.BOARD);
    };
    if (list.length > 1) overlay.panDamage = (a, dx, dy) => {
      const plan = boardBadgePlan(d, a, list);
      return plan ? G.WaffleProblemMarks.groupPanDamage(plan.groups, a, plan.center, badgeScore, plan.radius, dx, dy) : [];
    };
    return {overlay};
  }
  function badgeAt(h, pane, cx, cy) {
    const d = h.docById?.(pane.docId);
    if (!d) return null;
    const list = projected(h, d);
    if (!list.length && d.kind === "schematic") return null;
    const b = pane.canvas.getBoundingClientRect();
    const x = cx - b.left, y = cy - b.top;
    const P = G.WaffleProblemMarks;
    const plan = d.kind === "pcb" && boardBadgePlan(d, P.paneFrame(pane, b), list);
    if (!plan) return P.badgeUnder(pane, list, d.kind === "pcb" ? "pcb" : "schematic", x, y);
    const hit = P.pick(plan, x, y);
    return hit ? groupBadge(hit) : null;
  }
  let host = null;
  function attach(h) {
    if (host === h) return;
    host = h;
    client(h);
    K().scheduler.plan("cross");
    h.addRenderer?.(d => render(h, d));
    if (typeof document === "undefined") return;
    const paneOf = c => h.panes?.().find(p => p.canvas === c) || null;
    document.addEventListener("pointerdown", e => {
      if (e.target?.tagName !== "CANVAS" || e.button !== 0 || e.altKey || e.shiftKey || e.ctrlKey || e.metaKey || h.tool?.() !== "select" || h.drag?.() || h.panHeld?.()) return;
      const pane = paneOf(e.target), b = pane && badgeAt(h, pane, e.clientX, e.clientY);
      if (!b) return;
      e.preventDefault(); e.stopPropagation();
      h.info?.(b.text);
      K().focus(h, b.problems[0]); // cross-probe to the problem in its own document
    }, true);
  }
  // They compare the sheets with the boards: a request for some documents, or for one domain, has nothing for them.
  WaffleFindings.provide({id: "cross", label: "Cross-domain checks", order: 30, reads: ["schematic", "pcb"], per: "project", checks: CHECKS, finding: v => v,
    run({project, request}) {
      if (!request.whole || request.domains.length !== 2 || request.checks?.length && !request.checks.some(c => c.startsWith("cross"))) return null;
      const r = run(project, {checks: request.checks});
      return {raw: r.list, notes: r.notes};
    }});
  G.WaffleNavCommon?.ready?.(h => { if (K()) attach(h); });
  return Object.freeze({run, fromCross, intentSource, projected, badgeAt, attach, versionsOf});
})();
