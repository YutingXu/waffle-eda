"use strict";
// MCP authoring v2 and netlists, for mcp/headless.js (tools in mcp/authoring.py).
//
//   WaffleAuthorV2.headless(op, args, ctx, body) with ctx {project, mutable, touched, page, board, defsOf, author, endpoint, applyPlan, effort}
//   ops: find_parts, place_part, connect, export_netlist, import_netlist, multi_route
//
// Parts come from the project library, the starter library (app/packages/library/starter-library.js) and the built-in
// parts (app/packages/library/parts.js), by ID, name or a query over value, footprint, category and part-number
// parameters. Part numbers are only ever read from parameters a library already has: nothing here
// invents a manufacturer or supplier part number. Strings that come from the design or a netlist file
// are returned under untrusted_design_text.
globalThis.WaffleAuthorV2 = (() => {
  const A = globalThis.Waffle;
  const fail = m => { throw Error(m); };
  const up = s => String(s ?? "").trim().toUpperCase();
  const round = v => Math.round(v * 1e4) / 1e4 + 0;
  const fold = s => String(s ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[µμ]/g, "u").replace(/(ohms?|Ω|Ω)/gi, "").replace(/[\s_×x*-]+/g, "");
  const words = s => String(s ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[µμ]/g, "u").split(/[\s,;]+/).map(fold).filter(Boolean);
  const MPN_KEY = /^(mpn|manufacturer ?part(?: ?(number|no\.?|#))?|mfr\.? ?(part|pn|p\/n)(?: ?(number|no\.?|#))?|part ?(number|no\.?|#)|lcsc ?(part)? ?#?|supplier ?part(?: ?(number|#))?|digi-?key ?(part)? ?#?|mouser ?(part)? ?#?)$/i;

  // ---------------------------------------------------------------- part search
  function starter() {
    try { return globalThis.WaffleStarterLibrary?.templates() || []; } catch { return []; }
  }
  function pool(p) {
    const members = p.componentFamilies && globalThis.WaffleComponentFamilies?.memberships(p);
    const have = new Set(p.library.map(d => d.id)), out = p.library.filter(d => !d.mirrorOf).map(d => ({d, source: "project", family: members?.get(d.id)}));
    for (const d of starter()) if (!have.has(d.id)) { have.add(d.id); out.push({d, source: "starter"}); }
    for (const d of globalThis.WaffleParts?.catalogue || []) if (!have.has(d.id)) { have.add(d.id); out.push({d, source: "builtin"}); }
    return out;
  }
  // The project library first, then the starter library, then the built-in parts; the query only orders within a source.
  const RANK = {project: 30, starter: 20, builtin: 10};
  const fpName = d => String(d.footprint?.name || d.footprintName || "");
  const pinCount = d => d.symbol?.pins?.length || 0;
  const partNumbers = d => Object.entries(d.parameters || {}).filter(([k, v]) => MPN_KEY.test(String(k).trim()) && String(v ?? "").trim()).map(([k, v]) => ({key: k, value: String(v).trim()}));
  function score(entry, q, m) {
    const d = entry.d, name = fold(d.name), fields = [d.id, d.name, d.value, fpName(d), d.package, d.category, d.prefix, d.description, entry.family?.name, entry.family?.part,
      ...Object.values(d.parameters || {})].map(fold).join("\u0001");
    let s = RANK[entry.source];
    for (const t of q) {
      if (!fields.includes(t)) return -1;
      s += name.includes(t) ? 2 : 1;
    }
    if (q.length && q.join("") === name) s += 4;
    if (m.value != null) {
      const want = fold(m.value), have = [d.value, d.parameters?.Value].map(fold);
      if (!have.some(h => h && (h === want || h.includes(want)))) return -1;
      s += have.includes(want) ? 3 : 1;
    }
    if (m.footprint != null) {
      const want = fold(m.footprint), have = [fpName(d), d.package, d.name].map(fold);
      if (!have.some(h => h && h.includes(want))) return -1;
      s += fold(fpName(d)) === want ? 3 : 1;
    }
    if (m.mpn != null) {
      const want = fold(m.mpn);
      if (!partNumbers(d).some(x => fold(x.value) === want)) return -1;
      s += 5;
    }
    if (m.category != null && !fold(d.category).includes(fold(m.category))) return -1;
    if (m.prefix != null && up(d.prefix) !== up(m.prefix)) return -1;
    if (m.pins != null && pinCount(d) !== m.pins) return -1;
    return s;
  }
  const primaryDef = (p, d) => d?.mirrorOf && p?.library ? (p.library.find(x => x.id === d.mirrorOf) || d) : d;
  const lifecycleOf = (d, p) => {
    const primary = primaryDef(p, d);
    return globalThis.WaffleLibraryStore?.lifecycleOf ? WaffleLibraryStore.lifecycleOf(primary) : (typeof primary?.state === "string" && primary.state.trim() ? primary.state.trim().toLowerCase() : "draft");
  };
  const isPlaceable = (d, p) => lifecycleOf(d, p) !== "obsolete";
  function search(p, a) {
    const q = words(a.query), m = a.match || {}, sources = new Set(a.sources || ["project", "starter", "builtin"]);
    const hits = [];
    for (const e of pool(p)) {
      if (!sources.has(e.source)) continue;
      if (a.placeable !== false && (!e.d.symbol || !isPlaceable(e.d, p))) continue;
      const s = score(e, q, m);
      if (s >= 0) hits.push({...e, score: s});
    }
    hits.sort((x, y) => y.score - x.score || RANK[y.source] - RANK[x.source] || String(x.d.name).localeCompare(String(y.d.name)) || String(x.d.id).localeCompare(String(y.d.id)));
    return hits;
  }
  const row = (h, p) => ({def_id: h.d.id, source: h.source, score: h.score, state: lifecycleOf(h.d, p), placeable: !!h.d.symbol && isPlaceable(h.d, p), has_footprint: !!h.d.footprint, pins: pinCount(h.d),
    pads: (h.d.footprint?.pads || []).filter(x => !x.thermalVia).length, gates: h.d.symbol?.parts || 1,
    untrusted_design_text: {name: h.d.name || "", value: h.d.value || "", prefix: h.d.prefix || "", category: h.d.category || "", footprint: fpName(h.d),
      ...(h.family ? {family: h.family.name, part: h.family.part} : {}),
      part_numbers: partNumbers(h.d), description: String(h.d.description || "").slice(0, 300)}});
  function findParts(a, ctx) {
    const proj = ctx.project(), hits = search(proj, {...a, placeable: a.placeable_only !== false});
    return {...ctx.page(hits.map(h => row(h, proj)), a),
      note: (hits.length || a.match?.value == null ? "" : "No part has the value " + a.match.value + ". A generic resistor, capacitor or inductor takes any: find one without the value, and give the value where you place it. ") + "Starter and built-in parts are generic and carry no manufacturer or supplier part number. Waffle never invents part numbers; set them from your own sourcing."};
  }
  // A definition ID in the project library for `def` (ID or name) or the best match of query/match.
  function requireExactFamilyMatch(matches) {
    if (matches.length > 1 && matches.some(e => e.family)) {
      fail("Choose an exact definition ID for the chip and package: " + matches.slice(0, 8).map(e => e.d.id + " (" + fpName(e.d) + ")").join(", ") + ".");
    }
  }
  function resolve(p, a, forPlacement = false) {
    if (a.def != null) {
      const key = up(a.def), all = pool(p);
      let hit = all.find(e => e.d.id === a.def);
      if (!hit) {
        const mir = p.library.find(d => d.id === a.def);
        if (mir) hit = {d: primaryDef(p, mir), source: "project"};
      }
      if (!hit) {
        const named = all.filter(e => up(e.d.name) === key);
        requireExactFamilyMatch(named.filter(e => e.source === "project"));
        hit = named[0];
      }
      if (!hit) return {id: a.def, source: null, alternatives: []};   // sch-author.js reports the miss (and the shared library)
      const primary = primaryDef(p, hit.d);
      if (forPlacement && !isPlaceable(primary, p)) fail(globalThis.WaffleLibraryStore?.obsoleteMessage ? WaffleLibraryStore.obsoleteMessage(primary) : (primary.name || primary.id) + " is marked obsolete and cannot be placed. Replace it with another component or change its lifecycle state.");
      if (hit.source !== "project") p.library.push(A.clone(hit.d));
      return {id: hit.d.id, source: hit.source, alternatives: []};
    }
    if (!a.query && !a.match) fail("Name the part with def (library ID or name), or find it with query or match.");
    const hits = search(p, a);
    if (!hits.length) {
      if (a.match?.mpn != null) A.refuse("No library part has the part number " + JSON.stringify(String(a.match.mpn)) + ". Waffle never invents part numbers: add it to a part's parameters, or place a generic part and set its parameters.", "Or create the part with create_symbol and create_footprint.");
      const near = search(p, {query: words(a.query).slice(0, 1).join(" ")}).slice(0, 8).map(h => h.d.id);
      fail("No placeable library part matches" + (a.query ? " " + JSON.stringify(String(a.query)) : "") + (a.match ? " " + JSON.stringify(a.match) : "") + "." +
        (near.length ? " Close: " + near.join(", ") + "." : " Try find_parts with a shorter query."));
    }
    const best = hits[0];
    if (!a.match && a.query) requireExactFamilyMatch(hits.filter(e => e.family && up(e.family.name) === up(a.query)));
    requireExactFamilyMatch(hits.filter(e => e.score === best.score && e.source === best.source));
    if (best.source !== "project") p.library.push(A.clone(best.d));
    return {id: best.d.id, source: best.source, alternatives: hits.slice(1, 5).map(h => h.d.id), tied: hits.length > 1 && hits[1].score === best.score};
  }
  function addLibraryPart(a, ctx) {
    const p = ctx.mutable(), r = resolve(p, a);
    if (r.source === null) fail("No library part matches " + JSON.stringify(String(a.def)) + ".");
    if (r.source !== "project") ctx.touched();
    const def = p.library.find(d => d.id === r.id);
    return {def_id: r.id, source: r.source, added: r.source !== "project",
      ...(a.query || a.match ? {alternatives: r.alternatives, tied: !!r.tied} : {}),
      untrusted_design_text: {name: def?.name || "", value: def?.value || "", footprint: fpName(def)}};
  }
  function placePart(a, ctx) {
    const p = ctx.mutable(), {query, match, ...rest} = a, r = resolve(p, a, true);
    const out = ctx.author.place_part({...rest, def: r.id});
    return {...out, matched: {def_id: r.id, source: r.source, ...(query || match ? {alternatives: r.alternatives, tied: !!r.tied} : {})}};
  }

  // ---------------------------------------------------------------- connect
  const POWER = /^([+-]?\d+(\.\d+)?V\d*|[+-]\d+V\d*|V(CC|DD|EE|SS|BUS|BAT|IN|REF|IO)\w*|A?GND\w*|D?GND\w*|P?GND\w*|0V|EARTH|\+?\d+V\d+)$/i;
  function connect(a, ctx) {
    const W = globalThis.WaffleSchAuthor || fail("Authoring is not available in this build (sch-author.js).");
    const p = ctx.mutable(), doc = W.documentOf(p, a.sheet, "schematic"), net = String(a.net ?? "").trim();
    if (!net) fail("Name the net.");
    if (globalThis.WaffleSchObjects?.isBus?.(net)) fail("connect joins single nets; " + net + " is a bus name.");
    // A net that the sheets name with labels keeps to them, whatever its name looks like: VBUS_S can be a sensed voltage.
    const names = kind => p.documents.some(d => d.kind === "schematic" && d.items.some(i => i.kind === kind && (i.net ?? i.text) === net));
    const usual = names("power") || !names("netlabel") && POWER.test(net) ? "power" : "label", style = a.style === "auto" || !a.style ? usual : a.style;
    const pins = a.pins || [], seen = new Set();
    if (!pins.length) fail("List the pins to connect.");
    for (const x of pins) { const k = up(x.designator) + "/" + up(x.pin); if (seen.has(k)) fail(x.designator + " pin " + x.pin + " is listed twice."); seen.add(k); }
    const stub = a.stub ?? 0, defs = new Map(p.library.map(d => [d.id, d])), made = [];
    const pinInfo = x => {
      const {at, part, pin} = W.pinAt(p, doc, x.designator, x.pin), d = A.PIN_DIR[pin.orientation];
      // Outward: the pin's own orientation, turned with the part; without one, away from the part's origin along the dominant axis.
      if (d) { const far = A.world([pin.x + d[0], pin.y + d[1]], part); return {at, dir: [Math.round(far[0] - pin.at[0]), Math.round(far[1] - pin.at[1])]}; }
      const v = [at[0] - part.x, at[1] - part.y];
      return {at, dir: Math.abs(v[0]) >= Math.abs(v[1]) ? [Math.sign(v[0]) || 1, 0] : [0, Math.sign(v[1]) || 1]};
    };
    const marker = (x, at) => style === "power" || style === "wire" && usual === "power"
      ? ctx.author.add_power_port({sheet: doc.id, net, x: at[0], y: at[1], snap: false, ...(a.power_style ? {style: a.power_style} : {})})
      : ctx.author.add_net_label({sheet: doc.id, text: net, x: at[0], y: at[1], snap: false});
    if (style === "wire") {
      const {byPin} = A.connectivity(doc, defs), named = pins.some(x => { const {part, pin} = W.pinAt(p, doc, x.designator, x.pin); return byPin.get(part.id + "/" + pin.number) === net; });
      for (let i = 1; i < pins.length; i++) {
        const w = ctx.author.add_wire({sheet: doc.id, from: {designator: pins[i - 1].designator, pin: pins[i - 1].pin}, to: {designator: pins[i].designator, pin: pins[i].pin},
          ...(a.allow_join ? {allow_join: true} : {})});
        made.push({designator: pins[i].designator, pin: String(pins[i].pin), kind: "wire", id: w.id});
      }
      const m = !named && marker(pins[0], pinInfo(pins[0]).at);   // wires from a pin that is on the net bring its name with them
      if (m) made.unshift({designator: pins[0].designator, pin: String(pins[0].pin), kind: m.style ? "power" : "netlabel", id: m.id});
    } else {
      const placed = stub > 0 ? W.connectionPoints(p, doc).filter(c => c.part) : [];
      for (const x of pins) {
        const info = pinInfo(x);
        let at = info.at, wire = null;
        if (stub > 0) {
          at = [round(info.at[0] + info.dir[0] * stub), round(info.at[1] + info.dir[1] * stub)];
          const onPin = placed.find(c => A.same(c.at, at));
          if (onPin) A.refuse(x.designator + " pin " + x.pin + "'s stub would end on " + onPin.what + " at " + at.join(", ") + ", shorting them: change the stub length.", "Or wire this pin with add_wire and add_net_label.");
          wire = ctx.author.add_wire({sheet: doc.id, points: [info.at, at], snap: false, ...(a.allow_join ? {allow_join: true} : {})}).id;
        }
        const m = marker(x, at);
        made.push({designator: x.designator, pin: String(x.pin), kind: style === "power" ? "power" : "netlabel", id: m.id, ...(wire ? {wire_id: wire} : {}), at});
      }
    }
    // Check the result: every listed pin should now be on the net (a pin already on another named net shows as a conflict).
    // The check waits until the edit has settled: in a Master the labels take the channel's name of the net.
    const parts = pins.map(x => W.pinAt(p, doc, x.designator, x.pin)), told = {net, pins: pins.map(x => x.designator + "-" + x.pin)};
    ctx.afterwards(() => {
      const graph = A.connectivity(doc, ctx.defsOf(p)), on = parts.map(({part, pin}) => graph.byPin.get(part.id + "/" + pin.number) || "");
      told.net = doc.items.find(i => i.kind === "netlabel" && i.id === made[0]?.id)?.text ?? net;
      told.conflicts = pins.flatMap((x, n) => on[n] === told.net ? [] : [{designator: x.designator, pin: String(x.pin), net: on[n]}]);
      told.merged_names = graph.nets.filter(n => n.conflict && (n.name === told.net || told.conflicts.some(c => c.net === n.name))).map(n => n.name);
    });
    // Labels and stubs keep the pins' exact mm: ERC's offGrid check names any that are off the sheet grid.
    const ids = new Set(made.flatMap(m => [m.id, m.wire_id])), warning = globalThis.WaffleERC.offGridWarning(doc, doc.items.filter(i => ids.has(i.id)), defs);
    return {document_id: doc.id, style, pins: pins.length, objects: made.map(({designator, pin, ...r}) => r),
      untrusted_design_text: Object.assign(told, warning && {warnings: [warning]})};
  }

  // ---------------------------------------------------------------- netlists
  function importNetlist(a, ctx, body) {
    const N = globalThis.WaffleNetlist || fail("Netlists are not available in this build (netlist.js).");
    const parsed = N.parse(String(body ?? ""), {format: a.format || "auto"});
    if (!parsed.components.length) fail("The netlist lists no components.");
    const p = ctx.mutable();
    const r = N.importInto(p, parsed, {board: a.document_id, sheet_name: a.sheet_name, starter: a.starter_parts === false ? [] : starter()});
    ctx.touched();
    let eco = null;
    if (a.update_pcb !== false) {
      // Compares the imported sheet alone; the board keeps the sheets it implements (Waffle.boardScope).
      const e = ctx.author.update_pcb({document_id: r.board_id, scope: r.sheet_id, keep_scope: true, limit: 1});
      eco = {applied: e.applied, failed: e.failed, groups: e.groups, valid: e.valid, untrusted_design_text: {issues: (e.untrusted_design_text?.issues || []).slice(0, 50)}};
    }
    const {issues, sheet_name, ...rest} = r;
    return {...rest, format: parsed.format, eco, untrusted_design_text: {sheet_name, issues: issues.slice(0, 100)}};
  }

  // ---------------------------------------------------------------- multi-route
  function multiRoute(a, ctx) {
    const M = globalThis.WaffleMultiRoute || fail("Multi-routing is not available in this build (multi-route.js).");
    const p = ctx.mutable(), doc = ctx.board(p, a.document_id), defs = ctx.defsOf(p);
    const starts = (a.starts || []).map((s, i) => ctx.endpoint(doc, defs, s, "start " + (i + 1)));
    const nets = a.nets || [];
    starts.forEach((s, i) => { if (nets[i] != null) s.net = nets[i]; });
    const off = starts.findIndex(s => !s.net);
    if (off >= 0) fail("starts[" + off + "] is on no net: start on a pad or track of a net, or give its net in nets.");
    const routeLayer = a.layer || starts.find(s => s.layer && s.layer !== "Multi")?.layer || "Top";
    const ends = Array.isArray(a.ends) ? a.ends.map((e, i) => {
      if (Array.isArray(e)) return e;
      const ep = ctx.endpoint(doc, defs, e, "end " + (i + 1));
      const start = starts[i];
      if (start && e.component != null) {
        if (start.net && ep.net && start.net !== ep.net) fail("End " + (i + 1) + " pad is on net " + ep.net + ", but start " + (i + 1) + " is on net " + start.net + ".");
        if (start.net && !ep.net) fail("End " + (i + 1) + " pad is unconnected, but start " + (i + 1) + " is on net " + start.net + ".");
        if (ep.layer && ep.layer !== "Multi" && ep.layer !== routeLayer) fail("End " + (i + 1) + " pad is on layer " + ep.layer + ", not routed layer " + routeLayer + ".");
      }
      return ep.at;
    }) : a.ends;
    const r = ctx.effort(null, a, 400, () => M.plan(doc, defs, {starts, to: a.to, ends, layer: a.layer, width: a.width, gap: a.gap, budgetMs: a.time_limit_ms, project: p}), Math.max(1, starts.length));
    if (!r.routed) fail("No member of the bus could be routed (" + (r.members[0]?.status || "blocked") + ").");
    if (!r.ok && a.require_all) fail("Only " + r.routed + " of " + r.members.length + " members could be routed; nothing was changed (require_all).");
    const counts = ctx.applyPlan(doc, r.plan);
    ctx.touched();
    return {document_id: doc.id, strategy: r.strategy, routed: r.routed, total: r.members.length, layer: r.layer, width: r.width, gap: r.gap, pitch: r.pitch, length: r.length,
      ...counts, members: r.members.map(m => ({ok: m.ok, length: m.length ?? null, status: m.status ?? null, from: m.from, to: m.to})), ms: r.ms,
      untrusted_design_text: {nets: r.members.map(m => m.net), order: r.order}};
  }


  // ---------------------------------------------------------------- route bus
  function routeBus(a, ctx) {
    const B = globalThis.WaffleBusRoute || fail("Bus routing is not available in this build (bus-route.js).");
    const p = ctx.mutable(), doc = ctx.board(p, a.document_id), defs = ctx.defsOf(p);
    const r = ctx.effort(null, a, 4000, () => B.route(doc, defs, {nets: a.nets, netClass: a.net_class, query: a.query, from: a.from, waypoints: a.waypoints || [], layer: a.layer,
      layers: (a.layer_changes || []).map(c => ({after: c.after, layer: c.layer, pattern: c.pattern})), mode: a.conflict, corner: a.corner,
      arcRadius: a.arc_radius, width: a.width, gap: a.gap, viaPattern: a.via_pattern, order: a.order, neckAt: a.neck_at,
      visits: (a.visits || []).map(v => ({after: v.after, to: v.to})), finish: a.to ? {to: a.to} : null, swap: a.swap_pins !== false,
      tune: !!a.tune, target: a.target, tolerance: a.tolerance, hopTargets: a.hop_targets, project: p, budgetMs: a.time_limit_ms}));
    if (a.require_finish && !r.done) fail("The bus did not reach its destination pads; nothing was changed (require_finish).");
    if (r.swaps?.length) { const PS = globalThis.WafflePinSwap; if (PS?.applyPlans && p.documents.some(d => d.kind === "schematic")) PS.applyPlans(p, doc, defs, r.swaps); else B.applySwaps(doc, r.swaps); }
    const counts = ctx.applyPlan(doc, r.plan);
    ctx.touched();
    return {document_id: doc.id, done: r.done, ok: r.ok, ...counts, swaps: (r.swaps || []).map(s => ({component: s.ref, pins: s.pairs[0]})),
      members: r.members.map(m => ({length: m.length, delta: m.delta, band: m.band})), steps: r.steps, ms: r.ms, loads: r.loads, hops: r.hops?.length || 1,
      tune: r.tune && {ok: r.tune.ok, target: r.tune.target, tolerance: r.tune.tolerance, after: r.tune.after.map(x => x.length), hops: r.tune.hops, report: r.tune.report},
      untrusted_design_text: {nets: r.nets}};
  }

  const OPS = {find_parts: findParts, add_library_part: addLibraryPart, place_part: placePart, connect, import_netlist: importNetlist, multi_route: multiRoute, route_bus: routeBus};
  function headless(op, a, ctx, body) { return (OPS[op] || fail("Unknown authoring operation " + op + "."))(a || {}, ctx, body); }
  return Object.freeze({headless, search, resolve, partNumbers, POWER});
})();
