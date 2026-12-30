"use strict";
// Cross-domain live checks and projection (docs/design/unified-rules-and-checks.md §2.4). Loaded with checks.js;
// the headless checks and WaffleFindings registration live in cross-findings.js beside this file.
//
// Projection: a problem is shown in the document that owns its objects and, aggregated, in the other
// editor: board problems on a net as one badge at that net's labels on each sheet ("GND: 3
// problems on Board"), board problems on a component at its symbol, schematic problems of a component
// at its footprint. A badge is the severity glyph drawn hollow with an arrow out, and the count when
// there are several (problem-marks.js). PCB overviews group nearby projected components. A click goes
// to a problem of the component whose badge is drawn.
if (!globalThis.WaffleCrossFindings && typeof require === "function") require("./cross-findings.js");
globalThis.WaffleChecksCross = (() => {
  const G = globalThis, nav = G.WaffleNavCommon, K = () => G.WaffleChecks, {live} = WaffleChecks;
  const {run, fromCross, intentSource, boardRefs, plans, PLAN, stampOf, remembered, remember, planOf, pinConflicts} = G.WaffleCrossFindings;
  const up = s => String(s ?? "").trim().toUpperCase();
  const partsOf = d => d.items.filter(i => i.kind === "part");

  // ---------------------------------------------------------------- live
  let state = {project: null, versions: null, disk: null};
  function versionsOf(p) {
    const U = G.WaffleJournal, parts = [];
    for (const d of p?.documents || []) { const v = U?.documentVersions?.(d, p); if (!v) return null; parts.push(d.id + ":" + v.floor + "/" + v.items + "/" + v.outer); }
    const v0 = p?.documents?.[0] && U?.documentVersions?.(p.documents[0], p);
    return v0 ? parts.join(",") + "|" + v0.library + "|" + v0.project + "|" + v0.parameters : null;
  }
  function client(h) {
    const diskVersion = () => G.WaffleJournal?.reconciledVersion?.();
    const worker = () => typeof Worker === "function" && h === G.WaffleNavHost;
    WaffleFollow.client({id: "cross", owner: "erc", key: () => "cross:live", unrecorded: () => worker() ? "idle" : "sync", efficiency: true, ...live("cross", e => K().t("checks.cross") + (e.board ? " (" + e.board + ")" : "")),
      delay: () => (G.WafflePower.efficient() ? 3000 : 800),
      docs: () => { const p = h.project?.(); return p?.documents?.some(d => d.kind === "pcb") && p.documents.some(d => d.kind === "schematic") ? [p] : []; },
      reads: versionsOf,
      due(p) {
        return state.project !== p || state.versions == null || state.versions !== versionsOf(p) || state.disk !== diskVersion();
      },
      *start(p) {
        const versions = versionsOf(p), disk = diskVersion();
        // (No check here reads poured copper: a refill that lands leaves the pass standing, if the journal shows what it read.)
        const sameRevision = G.WaffleProjectSession.holdRevision(h, versions != null);
        const current = () => h.project?.() === p && sameRevision() && diskVersion() === disk;
        const F = G.WaffleECOFindings, findings = [], fresh = [], controller = new AbortController();
        let failed = null;
        try {
          for (const b of F?.boards ? F.boards(p) : []) {
            const stamp = stampOf(p, b), hit = remembered(p, b, stamp);
            let result = hit && {findings:hit.findings || F.forBoard(p, b, hit.plan)};
            if (!result && worker()) {
              try {
                const W = G.WaffleDesignWorker || (yield G.WaffleLazy.need("WaffleDesignWorker"));
                if (W && current()) result = yield W.run(h, "eco-compare", {boardId:b.id}, {signal:controller.signal, isCurrent:current, inDrag:true});
              } catch (e) {
                if (e?.name === "AbortError") return WaffleFollow.again();
                if (e?.code === "service-failed") throw e;
              }
            }
            if (!current()) return WaffleFollow.again();
            if (!result) try {
              const E = G.WaffleECO || (yield G.WaffleLazy.need("WaffleECO"));
              if (!current()) return WaffleFollow.again();
              const plan = E?.planAsync ? (yield E.planAsync(p, {...PLAN, board:b.id}, () => current() && !h.drag?.()?.before && !controller.signal.aborted)) : E?.plan && planOf(E, p, b);
              if (E?.planAsync && !plan) return WaffleFollow.again(); // (a drag or an edit stopped it)
              if (plan && current()) result = {findings:F.forBoard(p, b, plan), plan};
            } catch (e) { result = {error:e.message}; } // silent: probe: turned into failed and rethrown below
            // A board that cannot be compared keeps the findings of its last comparison, and the pass fails once the others are listed.
            if (result?.error) {
              const last = plans.get(b), kept = last?.project === p;
              failed ??= Object.assign(Error(b.name + ": " + result.error), {board:b.name, kept});
              result = kept ? {findings:last.findings || F.forBoard(p, b, last.plan)} : null;
            } else if (!hit && result?.findings) fresh.push([b, stamp, {plan:result.plan, findings:result.findings}]);
            for (const row of result?.findings || []) findings.push(row);
          }
          if (!current()) return WaffleFollow.again();
          // The live check's reply has no compiled project: the design worker sends it when asked.
          const conflicts = pinConflicts(p);
          let hierarchy;
          if (conflicts.length) try { hierarchy = yield K().state?.("erc")?.requestHierarchy?.(controller.signal); }
          catch (e) { if (e?.name !== "AbortError") throw e; return WaffleFollow.again(); }
          if (!current() || versions != null && versions !== versionsOf(p)) return WaffleFollow.again();
          for (const [b, stamp, entry] of fresh) remember(p, b, stamp, entry);
          const r = run(p, {}, {findings, conflicts, hierarchy});
          K().publish("project", "cross", r.list, x => x);
          if (!failed && r.diagnostics?.length) failed = Object.assign(Error(r.diagnostics[0].message), {kept: false});
          if (failed) throw failed; // (still due: the next edit tries again)
          state = {project:p, versions:versionsOf(p), disk};
          return r;
        } finally { controller.abort(); }
      }});
    h.on?.("folder-owner", () => { state.versions = null; WaffleFollow.plan("cross"); });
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
    try { b = nav?.itemBox?.(d, h.defs?.(), it); } catch { b = null; } // silent: probe: falls back to part origin when itemBox cannot measure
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
      const boardsById = new Map();
      for (const x of p.documents) if (x && !boardsById.has(x.id)) boardsById.set(x.id, x);
      let netByName = null;
      const graphNet = net => {
        if (!netByName) {
          netByName = new Map();
          for (const n of graph.nets) {
            if (n.name != null && !netByName.has(n.name)) netByName.set(n.name, n);
            if (n.names) for (const nm of n.names) if (!netByName.has(nm)) netByName.set(nm, n);
          }
        }
        return netByName.get(net);
      };
      // (Layout findings are published under a board or the project: the sheets' own layers are not read.)
      const scopes = new Set(["project", ...p.documents.filter(x => x.kind === "pcb").map(x => x.id)]);
      for (const v of C.violations({domain: "layout", scopes})) {
        if (v.severity === "hint") continue;
        const board = boardsById.get(v.doc);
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
          const g = graphNet(net);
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
  const marks = () => G.WaffleProblemMarks;
  function boardBadgePlan(d, frame, list) {
    const P = marks();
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
  const shown = (h, d) => marks().visible() ? projected(h, d) : [];
  function render(h, d) {
    if (d?.kind !== "pcb") return null;
    const list = shown(h, d);
    if (!list.length) return null;
    const overlay = (ctx, a) => {
      const plan = boardBadgePlan(d, a, list);
      const areas = a.damageRects?.length ? a.damageRects : a.area ? [a.area] : null;
      const badges = !plan ? list : !areas ? plan.badges : plan.marks.filter(m => areas.some(box => badgeReaches(m,box))).map(m => m.badge);
      const M = marks();
      M.paintBadges(ctx, a, badges, "pcb", M.BOARD);
    };
    if (list.length > 1) overlay.panDamage = (a, dx, dy) => {
      const plan = boardBadgePlan(d, a, list);
      return plan ? marks().groupPanDamage(plan.groups, a, plan.center, badgeScore, plan.radius, dx, dy) : [];
    };
    return {overlay};
  }
  function badgeAt(h, pane, cx, cy) {
    const d = h.docById?.(pane.docId);
    if (!d) return null;
    const list = shown(h, d);
    if (!list.length && d.kind === "schematic") return null;
    const b = pane.canvas.getBoundingClientRect();
    const x = cx - b.left, y = cy - b.top;
    const P = marks();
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
    WaffleFollow.plan("cross");
    h.addRenderer?.(d => render(h, d));
    if (typeof document === "undefined") return;
    const paneOf = c => h.panes?.().find(p => p.canvas === c) || null;
    document.addEventListener("pointerdown", e => {
      const pane = paneOf(e.target), b = pane && badgeAt(h, pane, e.clientX, e.clientY);
      // Opened, it cross-probes to the problem in its own document.
      nav.press(h, e, b && (() => { h.info?.(b.text); K().focus(h, b.problems[0]); }));
    }, true);
  }
  nav?.ready?.(attach);
  return Object.freeze({run, fromCross, intentSource, projected, badgeAt, attach, versionsOf});
})();
