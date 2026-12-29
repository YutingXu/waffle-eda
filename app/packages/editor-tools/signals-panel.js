"use strict";
// Signals panel (Window › Panels › Signals): one place for nets, differential pairs, xSignals, net classes
// and their tags (docs/design/signal-model.md §10). It lists the board's signals (declared in the Signals
// store, from schematic directives, or the legacy classes and pairs read as signals), their legs, nets and
// the series parts they cross; tags with their members; name-based suggestions (net-intent.js) to accept or
// decline; and the issues the model reports (span conflicts, unpaired stages, assumed polarity).
// Every change is one undo step through WaffleSignals.edit. Signals from schematic directives are read-only
// here: Go to directive, or Detach (makes it a stored signal; the directive is removed in the same step).
//
//   WaffleSignalsPanel.rows(project, board, {query, filter}) -> view model rows (headless; tests)
//   WaffleSignalsPanel.actions: newSignal, makeDiff, flip, tag, untag, rename, split, merge, remove, accept,
//     decline, detach, createFromNets: (project, board, ...) -> message (DOM-free; called inside host.edit)
//   WaffleSignalsPanel.headless(a, H): the MCP op "signals"
// Lazy (app/lazy.js "WaffleSignalsPanel"). DOM-free: the panel is signals-panel-ui.js (WaffleSignalsPanelUI).
globalThis.WaffleSignalsPanel = (() => {
  const G = globalThis, S = () => G.WaffleSignals || fail("Signals are not loaded.");
  const fail = m => { throw Error(m); };
  const lower = s => String(s).toLowerCase();
  const natural = (a, b) => String(a).localeCompare(String(b), undefined, {numeric: true, sensitivity: "base"});
  const KIND = {single: "Single-ended", diff: "Differential", bus: "Bus"};
  const boardOf = (project, doc) => G.Waffle.currentBoard(project, doc);
  const uid = () => G.Waffle.id();

  // ------------------------------------------------------------------ view model (DOM-free)
  const declared = project => project?.signals?.declined || {};
  // Common-mode chokes: a 4-pin L / FL / T / CMC part with one pin on each leg of a declared differential signal
  // carries the pair through when its two other pins' nets pair up by name (net-intent.js). The pin map
  // (pin on + ↔ pin to the next + net, same for −) is offered as a series override (store.series), never applied
  // by itself.
  const CHOKE = /^(L|FL|T|CMC|TR)\d/i;
  function chokeSuggestions(project, M, declinedKeys) {
    const N = G.WaffleNetIntent, out = [], store = project?.signals;
    if (!N?.pairs) return out;
    const chokesByNet = new Map();
    let order = 0;
    for (const part of M.index.parts.values()) {
      if (!CHOKE.test(String(part.ref || "")) || store?.series?.[part.id] !== undefined || part.parameters?.SeriesPins != null) continue;
      const pins = Object.entries(part.pinNets || {}).filter(([, n]) => n);
      if (pins.length !== 4) continue;
      const cand = {part, pins, order: order++};
      const seenNets = new Set();
      for (const [, n] of pins) {
        if (seenNets.has(n)) continue;
        seenNets.add(n);
        let list = chokesByNet.get(n);
        if (!list) chokesByNet.set(n, list = []);
        list.push(cand);
      }
    }
    if (!chokesByNet.size) return out;
    for (const sig of M.signals) {
      if (sig.kind !== "diff") continue;
      const P = new Set(sig.legs.find(l => l.polarity === 1)?.nets || []), Q = new Set(sig.legs.find(l => l.polarity === -1)?.nets || []);
      const seenParts = new Set(), cands = [];
      for (const n of P) for (const c of chokesByNet.get(n) || []) {
        if (!seenParts.has(c.part.id)) { seenParts.add(c.part.id); cands.push(c); }
      }
      if (cands.length > 1) cands.sort((a, b) => a.order - b.order);
      for (const {part, pins} of cands) {
        const onP = pins.filter(([, n]) => P.has(n)), onN = pins.filter(([, n]) => Q.has(n)), rest = pins.filter(([, n]) => !P.has(n) && !Q.has(n));
        if (onP.length !== 1 || onN.length !== 1 || rest.length !== 2 || rest[0][1] === rest[1][1]) continue;
        const pr = N.pairs(rest.map(([, n]) => n))[0];
        if (!pr) continue;
        const toP = rest.find(([, n]) => n === pr.positive), toN = rest.find(([, n]) => n === pr.negative);
        if (!toP || !toN) continue;
        const pinMap = [[onP[0][0], toP[0]], [onN[0][0], toN[0]]];
        const key = "series:" + S().hash([part.id, ...pinMap.flat()]).slice(3);
        if (declinedKeys[key]) continue;
        out.push({key, kind: "series", name: part.ref, part: part.id, ref: part.ref, signal: sig.name, pins: pinMap, level: "likely",
          why: part.ref + " joins both legs of " + sig.name + ": pins " + pinMap.map(x => x.join("–")).join(" and ") + " carry it to " + pr.positive + " / " + pr.negative + "."});
      }
    }
    return out;
  }
  function suggestions(project, board, M) {
    // Pairs, buses, rails and grounds from the project's names and pins (net-intent-index.js, docs/design/net-intent.md P1).
    const X = G.WaffleNetIntentIndex;
    if (X?.suggest) return [...X.suggest(project, {used: new Set(M.byNet.keys())}), ...chokeSuggestions(project, M, declared(project))];
    const N = G.WaffleNetIntent, out = [];
    if (!N?.pairs) return out;
    const used = new Set(); for (const s of M.signals) for (const l of s.legs || []) for (const n of l.nets) used.add(n);
    const nets = new Set(); for (const i of board.items || []) { if (i.net) nets.add(i.net); for (const n of Object.values(i.pinNets || {})) if (n) nets.add(n); }
    const declined = declared(project);
    for (const p of N.pairs([...nets].filter(n => !used.has(n)))) {
      const key = "diff:" + S().hash([p.positive, p.negative].sort()).slice(3);
      if (declined[key]) continue;
      out.push({key, kind: "diff", name: p.name, positive: p.positive, negative: p.negative, level: p.level || "likely", why: (p.explain || []).join("; ")});
    }
    out.push(...chokeSuggestions(project, M, declared(project)));
    return out.sort((a, b) => natural(a.name, b.name));
  }
  function rows(project, board, o = {}) {
    const M = S().model(project, board), rawQ = String(o.query || "").trim(), q = lower(rawQ), f = o.filter || "all";
    const QF = G.WaffleQueryFilter;
    const qf = rawQ && QF?.looksLikeQuery?.(rawQ, "nets") ? QF.compile(rawQ, project, board, {domain: "nets"}) : null;
    const useQuery = !!(qf && (qf.mode === "query" || qf.mode === "error"));
    const match = (...texts) => !q || texts.some(t => lower(t).includes(q));
    const matchNets = (nets, ...texts) => useQuery ? nets.some(n => qf.matchesNet(n)) : match(...texts, ...nets);
    const out = [];
    if (f === "all" || KIND[f]) for (const s of [...M.signals].sort((a, b) => natural(a.name, b.name))) {
      if (KIND[f] && s.kind !== f) continue;
      const nets = s.kind === "bus" ? [...M.netsOfSignal(s.name)] : s.legs.flatMap(l => l.nets);
      if (!matchNets(nets, s.name, ...s.tags)) continue;
      out.push({type: "signal", id: s.id, name: s.name, kind: s.kind, tags: [...s.tags], derived: !!s.derived, origin: s.decl.origin || null, nets,
        legs: (s.legs || []).map(l => ({polarity: l.polarity ?? null, nets: [...l.nets], parts: (l.parts || []).map(x => x.ref || x.id)})),
        members: s.members ? s.members.map(id => M.byId.get(id)?.name || id) : null, paths: (s.decl.paths || []).map(p => p.name),
        span: s.legs?.length ? s.legs.map(l => l.nets.join(" ─ ")).join(" | ") : ""});
    }
    if (f === "all" || f === "tags") {
      const tags = new Map();
      for (const t of M.store.tags || []) tags.set(lower(t.name), {name: t.name, color: t.color || "", nets: new Set()});
      for (const n of new Set([...M.byNet.keys(), ...Object.keys(M.store.nets || {})])) for (const t of M.tagNames(n)) { if (!tags.has(lower(t))) tags.set(lower(t), {name: t, color: "", nets: new Set()}); tags.get(lower(t)).nets.add(n); }
      for (const t of [...tags.values()].sort((a, b) => natural(a.name, b.name))) if (matchNets([...t.nets], t.name)) out.push({type: "tag", name: t.name, color: t.color, nets: [...t.nets].sort(natural)});
    }
    if (f === "all" || f === "suggestions") for (const s of suggestions(project, board, M)) {
      const snets = s.members ? s.members.map(m => m.net) : [s.positive || "", s.negative || ""].filter(Boolean);
      if (matchNets(snets, s.name, s.signal || "")) out.push({type: "suggestion", ...s});
    }
    if (f === "all" || f === "issues") for (const i of M.issues) if (!useQuery && match(i.text)) out.push({type: "issue", ...i});
    return out;
  }

  // ------------------------------------------------------------------ actions (DOM-free; call inside host.edit)
  const signalIn = (st, id) => st.signals.find(s => s.id === id) || fail("The signal is not in the Signals store.");
  const nameFree = (st, name, except) => { if (!name || !name.trim()) fail("Name the signal."); if (st.signals.some(s => s.id !== except && lower(s.name) === lower(name))) fail("A signal is already named " + name + "."); return name.trim(); };
  const actions = {
    // nets: [net]; two nets with polarity known give a diff signal when kind is "diff".
    /** @param {any} project @param {any} board @param {{name?:string, nets?:string[], kind?:string, tags?:string[]}} o */
    newSignal(project, board, o) {
      const {name, nets, kind = "single", tags} = o;
      if (!nets?.length) fail("Choose a net, track or pad first.");
      return S().edit(project, st => {
        if (kind === "diff") {
          if (nets.length !== 2) fail("A differential signal needs two nets.");
          const o = G.WaffleNetIntent?.orient?.(nets) || {positive: nets[0], negative: nets[1]};
          st.signals.push({id: uid(), name: nameFree(st, name || o.positive.replace(/[_+-]?(?:P|DP|N|DM)$/i, "") || nets[0]), kind: "diff", legs: [{polarity: 1, nets: [o.positive]}, {polarity: -1, nets: [o.negative]}], ...(tags?.length ? {tags} : {}), origin: "user"});
        } else st.signals.push({id: uid(), name: nameFree(st, name || nets[0]), kind: "single", legs: [{nets: [...new Set(nets)]}], ...(tags?.length ? {tags} : {}), origin: "user"});
        return "Signal " + st.signals.at(-1).name + " declared";
      });
    },
    // Two single-ended signals (or two nets) become one differential signal.
    /** @param {any} project @param {any} board @param {{ids?:string[], nets?:string[], name?:string}} o */
    makeDiff(project, board, o) {
      const {ids, nets, name} = o;
      return S().edit(project, st => {
        let pair = nets ? [...nets] : null, keep = null;
        if (ids?.length === 2) { const [a, b] = ids.map(id => signalIn(st, id)); if (a.kind !== "single" || b.kind !== "single") fail("Choose two single-ended signals."); pair = [a.legs[0].nets[0], b.legs[0].nets[0]]; keep = a; st.signals.splice(st.signals.indexOf(b), 1); }
        if (pair?.length !== 2) fail("Choose two nets or two signals.");
        const o = G.WaffleNetIntent?.orient?.(pair) || {positive: pair[0], negative: pair[1]};
        const rec = keep || {id: uid(), origin: "user"};
        Object.assign(rec, {name: nameFree(st, name || keep?.name || o.positive, rec.id), kind: "diff", legs: [{polarity: 1, nets: [o.positive]}, {polarity: -1, nets: [o.negative]}]});
        if (!keep) st.signals.push(rec);
        return "Differential signal " + rec.name + " (+ " + o.positive + ", − " + o.negative + ")";
      });
    },
    flip(project, board, {id}) {
      return S().edit(project, st => { const s = signalIn(st, id); if (s.kind !== "diff") fail("Only a differential signal has polarity."); for (const l of s.legs) l.polarity = -l.polarity; return "Polarity of " + s.name + " flipped"; });
    },
    /** @param {any} project @param {any} board @param {{id?:string, net?:string, tag:string}} o */
    tag(project, board, o) {
      const {id, net, tag} = o;
      if (!tag?.trim()) fail("Name the tag.");
      return S().edit(project, st => {
        const t = tag.trim();
        if (!st.tags.some(x => lower(x.name) === lower(t))) st.tags.push({name: t});
        if (id) { const s = signalIn(st, id); s.tags = [...new Set([...(s.tags || []), t])]; return "Tagged " + s.name + " " + t; }
        const r = st.nets[net] || {tags: []}; if (Array.isArray(r)) fail("This net has board-specific tags; tag its signal instead.");
        st.nets[net] = {...r, tags: [...new Set([...r.tags, t])]}; return "Tagged net " + net + " " + t;
      });
    },
    untag(project, board, {id, tag}) {
      return S().edit(project, st => { const s = signalIn(st, id); s.tags = (s.tags || []).filter(x => lower(x) !== lower(tag)); if (!s.tags.length) delete s.tags; return "Removed tag " + tag + " from " + s.name; });
    },
    rename(project, board, {id, name}) {
      return S().edit(project, st => { const s = signalIn(st, id), was = s.name; s.name = nameFree(st, name, id); return "Renamed " + was + " to " + s.name; });
    },
    // Stop crossing a series part (exclude) or cross it again.
    split(project, board, {id, part, cross = false}) {
      return S().edit(project, st => {
        const s = signalIn(st, id), pid = G.Waffle.findPart(board, part).id;
        const ex = new Set(s.exclude || []);
        if (cross) ex.delete(pid); else ex.add(pid);
        if (ex.size) s.exclude = [...ex]; else delete s.exclude;
        delete s.span;
        return (cross ? s.name + " crosses " : s.name + " no longer crosses ") + part;
      });
    },
    // Two diff signals across a series stage become one; their names are kept as stage names.
    merge(project, board, {ids}) {
      return S().edit(project, st => {
        const [a, b] = (ids || []).map(id => signalIn(st, id));
        if (!a || !b || a.kind !== b.kind || a.kind === "bus") fail("Choose two signals of the same kind.");
        a.stages = [...(a.stages || [a.name]), ...(b.stages || [b.name])];
        a.legs.forEach((l, i) => { const m = b.kind === "diff" ? b.legs.find(x => x.polarity === l.polarity) : b.legs[i]; if (m) l.nets = [...new Set([...l.nets, ...m.nets])]; });
        a.tags = [...new Set([...(a.tags || []), ...(b.tags || [])])]; if (!a.tags.length) delete a.tags;
        if (b.paths?.length) a.paths = [...(a.paths || []), ...b.paths];
        delete a.span;
        for (const s of st.signals) if (s.kind === "bus") s.members = [...new Set(s.members.map(m => m === b.id ? a.id : m))];
        st.signals.splice(st.signals.indexOf(b), 1);
        return "Merged " + b.name + " into " + a.name;
      });
    },
    remove(project, board, {id}) {
      return S().edit(project, st => { const s = signalIn(st, id); st.signals.splice(st.signals.indexOf(s), 1); for (const b of st.signals) if (b.kind === "bus") b.members = b.members.filter(m => m !== id); st.signals = st.signals.filter(x => x.kind !== "bus" || x.members.length); return "Removed signal " + s.name; });
    },
    accept(project, board, {suggestion: g}) {
      if (g.kind === "series") return S().edit(project, st => {
        st.series = {...(st.series || {}), [g.part]: g.pins.map(x => [String(x[0]), String(x[1])])};
        return g.ref + " carries " + g.signal + " (pins " + g.pins.map(x => x.join("–")).join(", ") + ")";
      });
      if (g.members && G.WaffleNetIntentIndex) return G.WaffleNetIntentIndex.accept(project, g);
      return S().edit(project, st => {
        st.signals.push({id: uid(), name: nameFree(st, g.name), kind: "diff", legs: [{polarity: 1, nets: [g.positive]}, {polarity: -1, nets: [g.negative]}], intent: {role: "pairMember", source: "name"}, origin: "suggestion"});
        return "Differential signal " + g.name + " declared";
      });
    },
    // Create from nets (Altium's Create From Nets): the chosen nets become a pair (or every name pair among
    // them), a bus or a tagged group, as accepting the matching suggestion does (net-intent-index.js).
    /** @param {any} project @param {any} board @param {{kind?: string, nets?: string[], name?: string, tag?: string}} o */
    createFromNets(project, board, o) { return (G.WaffleNetIntentIndex || fail("Net intent is not loaded.")).createFrom(project, o); },
    // Every suggestion of one kind (the group's Accept all), as one step.
    acceptAll(project, board, {suggestions: list}) { return G.WaffleNetIntentIndex.acceptAll(project, list); },
    decline(project, board, {suggestion: g}) {
      if (g.members && G.WaffleNetIntentIndex) return G.WaffleNetIntentIndex.decline(project, g);
      return S().edit(project, st => { st.declined = {...(st.declined || {}), [g.key]: {date: new Date().toISOString().slice(0, 10), kind: g.kind}}; return "Suggestion " + g.name + " declined"; });
    },
    // A directive-derived signal becomes a stored one; its directive fields are removed from the sheet.
    // touched (optional): a list that receives the sheet objects whose directive fields went, as the undo journal's hints.
    detach(project, board, {id, touched}) {
      const M = S().model(project, board), s = M.byId.get(id);
      if (!s?.derived) fail("Only a signal from a schematic directive can be detached.");
      const recs = S().directives(project).records.filter(r => lower(r.signal || r.diffPair || "") === lower(s.name));
      const msg = S().edit(project, st => {
        st.signals.push({id: uid(), name: s.name, kind: s.kind, legs: s.decl.legs.map(l => ({...l, nets: [...l.nets]})), ...(s.tags.length ? {tags: [...s.tags]} : {}), origin: "user"});
        return "Detached " + s.name + " from its schematic directive";
      });
      for (const r of recs) { const sheet = project.documents.find(d => d.id === r.sheet), item = sheet?.items.find(i => i.id === r.item); if (item) { for (const k of ["signal", "polarity", "diffPair", "tags"]) delete item[k]; touched?.push({doc: sheet, items: [item]}); } }
      return msg;
    }
  };

  // ------------------------------------------------------------------ MCP (headless.js op "signals")
  // Signals are named; parts by designator. Read actions: list, get, suggest, legacy. Edits: declare,
  // create from PCB nets (or preview), update, flip, merge, split, remove, tag, accept, decline.
  function headless(a, H) {
    const action = a.action || "list", preview = action === "create_from_nets" && a.mode === "plan";
    const read = preview || ["list", "get", "suggest", "legacy", "conventions", "complete"].includes(action);
    const p = read ? H.project() : H.mutable(), board = H.board(p, a.document_id);
    if (a.part != null) G.Waffle.findPart(board, a.part, "part"); // refused when not on the board, whatever the action
    S().attach(p);
    const M = () => S().model(p, board);
    const idOf = name => { const s = M().signals.find(x => lower(x.name) === lower(name || "")); if (!s) fail("No signal is named " + name + "."); if (s.derived && !read) fail("Signal " + s.name + " comes from a schematic directive; edit the directive (or detach it in the Signals panel)."); return s.id; };
    const done = message => { H.touched(); return {document_id: board.id, message, signals: rows(p, board, {filter: "all"}).filter(r => r.type === "signal").length}; };
    if (action === "list") return {document_id: board.id, ...H.page(rows(p, board, {query: a.filter, filter: a.kind || "all"}), a)};
    if (action === "get") { const r = rows(p, board, {filter: "all"}).find(x => x.type === "signal" && lower(x.name) === lower(a.name || "")) || fail("No signal is named " + a.name + "."); const m = M(); return {document_id: board.id, signal: r, stages: m.stages().filter(x => x.id === r.id), paths: m.paths().filter(x => x.id === r.id).map(x => ({name: x.name, auto: x.auto, nets: x.nets || null}))}; }
    if (action === "suggest") return {document_id: board.id, suggestions: suggestions(p, board, M())};
    if ((action === "conventions" || action === "complete") && G.WaffleNetIntentIndex) return {document_id: board.id, ...G.WaffleNetIntentIndex.headless(a, H)};
    if (action === "legacy") return {document_id: board.id, ...M().legacy()};
    if (action === "create_from_nets") {
      const kind = a.kind || "diff", nets = a.nets || [];
      if (!KINDS.some(([id]) => id === kind)) fail("Create from nets needs kind diff, bus or tag.");
      const known = new Set(boardNets(board)), missing = nets.filter(n => !known.has(n));
      if (missing.length) fail("Nets not found on the selected PCB: " + missing.join(", ") + ".");
      const opts = {kind, nets, name: a.name, tag: a.tag};
      return preview ? {document_id: board.id, plan: G.WaffleNetIntentIndex.checkedCreate(opts)} :
        done(actions.createFromNets(p, board, opts));
    }
    if (action === "declare") {
      if (a.legs?.length) return done(S().edit(p, st => {
        const kind = a.kind || (a.legs.length === 2 ? "diff" : "single");
        if (kind === "diff" && (a.legs.length !== 2 || a.legs[0].polarity === a.legs[1].polarity)) fail("A differential signal needs two legs, polarity 1 and -1.");
        st.signals.push({id: uid(), name: nameFree(st, a.name), kind, legs: a.legs.map(l => ({...(kind === "diff" ? {polarity: l.polarity} : {}), nets: [...l.nets]})), ...(a.tags?.length ? {tags: [...a.tags]} : {}), origin: "user"});
        return "Signal " + a.name + " declared";
      }));
      return done(actions.newSignal(p, board, {name: a.name, nets: a.nets, kind: a.kind || (a.nets?.length === 2 ? "diff" : "single"), tags: a.tags}));
    }
    if (action === "update") {
      const id = idOf(a.name);
      return done(S().edit(p, st => {
        const s = signalIn(st, id), ref = r => board.items.find(i => i.kind === "part" && i.ref === r)?.id || fail("No part " + r + " on the board.");
        if (a.new_name) s.name = nameFree(st, a.new_name, id);
        if (a.add_tags?.length || a.remove_tags?.length) { const t = new Set(s.tags || []); for (const x of a.add_tags || []) { t.add(x); if (!st.tags.some(y => lower(y.name) === lower(x))) st.tags.push({name: x}); } for (const x of a.remove_tags || []) t.delete(x); if (t.size) s.tags = [...t]; else delete s.tags; }
        if (a.exclude) { if (a.exclude.length) s.exclude = a.exclude.map(ref); else delete s.exclude; }
        if (a.through) { if (a.through.length) s.through = a.through.map(ref); else delete s.through; }
        if (a.span != null) { if (a.span) delete s.span; else s.span = false; }
        return "Signal " + s.name + " updated";
      }));
    }
    if (action === "flip") return done(actions.flip(p, board, {id: idOf(a.name)}));
    if (action === "merge") return done(actions.merge(p, board, {ids: (a.names || []).map(idOf)}));
    if (action === "split") return done(actions.split(p, board, {id: idOf(a.name), part: a.part, cross: !!a.cross}));
    if (action === "remove") return done(actions.remove(p, board, {id: idOf(a.name)}));
    if (action === "tag") return done(a.name ? actions.tag(p, board, {id: idOf(a.name), tag: a.tag}) : actions.tag(p, board, {net: a.net || fail("Name a signal or a net."), tag: a.tag}));
    if (action === "accept" || action === "decline") {
      const all = suggestions(p, board, M()), g = all.find(x => a.key && x.key === a.key) || all.find(x => lower(x.name) === lower(a.name || "")) || fail("No suggestion is named " + a.name + ".");
      return done(actions[action](p, board, {suggestion: g}));
    }
    fail("Unknown signals action " + action + ". Use list, get, suggest, legacy, conventions, complete, declare, create_from_nets, update, flip, merge, split, remove, tag, accept or decline.");
  }

  const KINDS = [["diff", "Differential pair"], ["bus", "Bus"], ["tag", "Tagged group"]];
  function boardNets(board) {
    const s = new Set();
    for (const i of board?.items || []) { if (i.net) s.add(i.net); for (const n of Object.values(i.pinNets || {})) if (n) s.add(n); }
    return [...s].sort(natural);
  }
  // The name-based pair suggestion (net-intent.js) that holds `net`, if any: offered, never applied by itself.
  function suggestionFor(project, board, net) {
    if (!net || !board) return null;
    let M; try { M = S().model(project, board); } catch { return null; }
    return suggestions(project, board, M).find(g => g.positive === net || g.negative === net) || null;
  }

  // The panel (signals-panel-ui.js) also uses lower, boardOf, KIND, KINDS and boardNets.
  return Object.freeze({rows, suggestions, suggestionFor, actions, headless, lower, boardOf, KIND, KINDS, boardNets});
})();
