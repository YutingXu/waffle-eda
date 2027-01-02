"use strict";
// Layer keys, display names, spelling round-tripping, copper/hole spans, backdrills, and rigid-flex regions.
globalThis.WaffleLayers = (() => {
  const names = {Top: "Top Layer", Bottom: "Bottom Layer", Silk: "Top Overlay", "Bottom silk": "Bottom Overlay", Multi: "Multi-Layer",
    "Top mask": "Top Solder", "Bottom mask": "Bottom Solder", "Top paste": "Top Paste", "Bottom paste": "Bottom Paste",
    Keepout: "Keep-Out Layer", Mechanical: "Mechanical 1", "Drill guide": "Drill Guide", "Drill drawing": "Drill Drawing"};
  const copperIndices = new Map([["Top", 0], ["Bottom", 127]]);
  for (let i = 1; i <= 126; i++) copperIndices.set("Inner " + i, i);
  const index = layer => copperIndices.get(layer) ?? -1, copperExtension = l => l === "Top" ? "GTL" : l === "Bottom" ? "GBL" : "G" + index(l);
  const name = layer => names[layer] || (index(layer) > 0 ? "Mid-Layer " + index(layer) : layer);
  const drawn = [...Object.keys(names).filter(k => index(k) < 0), ...Array.from({length: 31}, (_, i) => "Mechanical " + (i + 2))], keys = copper => [...copper, ...drawn];
  const known = new Set([...copperIndices.keys(), ...drawn, ...Array.from({length: 16}, (_, i) => "MECHANICAL" + (i + 17))]);
  const imported = v => /^MECHANICAL[1-9]\d{1,4}$/.test(v) && +v.slice(10) > 32 && +v.slice(10) <= 32767, flat = s => s.replace(/[\s_.-]/g, "").toLowerCase(), spelled = new Map();
  for (const k of [...copperIndices.keys(), ...drawn]) for (const s of [k, name(k)]) spelled.set(flat(s), k);
  for (const [k, list] of Object.entries({Top: ["F.Cu"], Bottom: ["B.Cu"], Silk: ["Top silk", "Silkscreen", "Top silkscreen"], "Bottom silk": ["Bottom silkscreen"], "Top mask": ["Top solder mask"], "Bottom mask": ["Bottom solder mask"]})) for (const s of list) spelled.set(flat(s), k);
  for (let i = 1; i <= 126; i++) for (const s of ["Mid" + i, "In" + i, "In" + i + ".Cu"]) spelled.set(flat(s), "Inner " + i);
  const key = v => known.has(v) ? v : typeof v === "string" ? spelled.get(flat(v)) ?? null : null;
  const boardKey = (v, copper) => { const k = key(v); return k && (index(k) < 0 || copper.includes(k)) ? k : null; };
  const keyed = v => key(v) ?? v, keyedList = list => [...new Set(list.map(keyed))];
  const readFields = (map, to) => { const list = Object.entries(map).map(([k, v]) => [to(k), v, k]); return list.some(([k, , was]) => k !== was) ? Object.fromEntries(list.filter(([k, , was]) => k === was || !Object.hasOwn(map, k))) : map; };
  const each = (list, f) => { if (!Array.isArray(list)) return list; const next = list.map(f); return next.some((r, i) => r !== list[i]) ? next : list; };
  const withField = (owner, k, v) => v === owner[k] ? owner : {...owner, [k]: v}, fieldsBy = (map, f) => Object.keys(map).reduce((out, k) => withField(out, k, f(map[k])), map);
  function withLayers(row, to) {
    let out = row;
    const set = (k, v) => { if (v === row[k]) return; if (out === row) out = {...(globalThis.WafflePackedBoard?.plain(row) || row)}; out[k] = v; };
    for (const k of ["layer", "fromLayer", "toLayer"]) if (row[k] != null) set(k, to(row[k]));
    const inner = r => r && typeof r === "object" ? withLayers(r, to) : r;
    if (row.padStack) set("padStack", readFields(row.padStack, k => k === "Mid" ? k : to(k)));
    if (row.backdrill) {
      const b = row.backdrill, sides = Object.entries(b).map(([k, v]) => [k, inner(v)]);
      if (Array.isArray(b)) set("backdrill", each(b, inner));
      else if (b.toLayer != null) set("backdrill", inner(b));
      else if (sides.some(([k, v]) => v !== b[k])) set("backdrill", Object.fromEntries(sides));
    }
    for (const k of ["boardLabels", "hiddenBoardLabels", "bodies3d"]) if (row[k]) set(k, each(row[k], inner));
    return out;
  }
  const isKey = v => v == null || known.has(v);
  const inKeys = r => isKey(r.layer) && isKey(r.fromLayer) && isKey(r.toLayer) && !r.padStack && !r.backdrill && !r.boardLabels && !r.hiddenBoardLabels && !r.bodies3d;
  const reader = (id, sp) => n => { const k = keyed(n); if (k !== n) { const l = sp[n] ||= []; if (l.at(-1) !== id) l.push(id); } return k; };
  const read = (row, id, sp) => inKeys(row) ? row : withLayers(row, reader(id, sp));
  const readList = (owner, field, sp, idOf) => { const list = owner?.[field]; if (Array.isArray(list)) for (let i = 0; i < list.length; i++) { const row = list[i]; if (row && typeof row === "object") { const next = read(row, idOf(row, i), sp); if (next !== row) list[i] = next; } } };
  const keep = (owner, sp) => { if (!Object.keys(sp).length) return; const all = {...owner.layerSpellings}; for (const [n, l] of Object.entries(sp)) all[n] = [...new Set([...all[n] || [], ...l])]; owner.layerSpellings = all; };
  const ROWS = ["pads", "shapes", "bodies3d"], placed = to => row => row && typeof row === "object" ? withLayers(row, to) : row;
  const footprintWith = (fp, toOf) => fp && ROWS.reduce((out, f) => withField(out, f, each(fp[f], (row, i) => { const to = row && toOf(f, i); return to ? withLayers(row, to) : row; })), fp);
  const footprints = def => [["footprint", def.footprint], ...(Array.isArray(def.footprints) ? def.footprints : []).map((fp, i) => ["footprints/" + i, fp])];
  const readDefinition = def => { if (!def || typeof def !== "object") return def; const sp = {}; for (const [at, fp] of footprints(def)) for (const f of ROWS) readList(fp, f, sp, (_, i) => at + "/" + f + "/" + i); keep(def, sp); return def; };
  function readDefinitionCopy(def) {
    if (!def || typeof def !== "object") return {def, layerSpellings: undefined};
    const sp = {}, readFp = (fp, at) => !fp || typeof fp !== "object" ? fp : ROWS.reduce((out, f) => withField(out, f, each(out[f], (row, i) => row && typeof row === "object" ? read(row, at + "/" + f + "/" + i, sp) : row)), fp);
    let out = def;
    if (out.footprint) out = withField(out, "footprint", readFp(out.footprint, "footprint"));
    if (Array.isArray(out.footprints)) out = withField(out, "footprints", each(out.footprints, (fp, i) => readFp(fp, "footprints/" + i)));
    const host = {}; keep(host, sp);
    return {def: out, layerSpellings: host.layerSpellings};
  }
  const templates = (lib, to) => lib?.list ? withField(lib, "list", each(lib.list, placed(to))) : lib;
  const settings = {
    stackup(stack, to) {
      const at = (...ends) => row => row ? ends.reduce((r, k) => r[k] == null ? r : withField(r, k, to(r[k])), row) : row;
      const layers = s => s?.layers ? withField(s, "layers", each(s.layers, at("key"))) : s;
      const ref = row => row?.reference ? withField(row, "reference", each(row.reference, n => n == null ? n : to(n))) : row;
      const profile = p => p?.layers ? withField(p, "layers", fieldsBy(readFields(p.layers, to), ref)) : p;
      let out = layers(stack.substacks ? withField(stack, "substacks", each(stack.substacks, layers)) : stack);
      if (out.drillPairs) out = withField(out, "drillPairs", each(out.drillPairs, at("from", "to")));
      if (out.backdrillPairs) out = withField(out, "backdrillPairs", each(out.backdrillPairs, row => at("toLayer", "stopLayer", "to", ...(/^(top|bottom)$/.test(row?.from) ? [] : ["from"]))(row)));
      return out.impedanceProfiles ? withField(out, "impedanceProfiles", each(out.impedanceProfiles, profile)) : out;
    },
    pcbDrawing(drawing, to) {
      const out = drawing.pours ? withField(drawing, "pours", each(drawing.pours, placed(to))) : drawing;
      let labels = out.annotations;
      if (labels && typeof labels === "object") for (const k of Object.keys(labels)) labels = withField(labels, k, each(labels[k], placed(to)));
      return labels === out.annotations ? out : {...out, annotations: labels};
    },
    lengthTuning: (t, to) => t.meanders ? withField(t, "meanders", each(t.meanders, placed(to))) : t,
    viaTemplates: templates, bodies3d: (bodies, to) => each(bodies, placed(to)), layerNames: readFields,
    timing: (t, to) => t.viaDelays?.pairs ? withField(t, "viaDelays", withField(t.viaDelays, "pairs", readFields(t.viaDelays.pairs, p => p.split("|").map(to).join("|")))) : t
  };
  const SETTINGS = Object.freeze(Object.keys(settings)), BOOKS = Object.freeze(["rules", "ruleSets", "viaTemplates"]);
  const withSettings = (doc, toOf) => SETTINGS.reduce((out, f) => { const v = doc[f], to = v && typeof v === "object" && toOf(f); return to ? withField(out, f, settings[f](v, to)) : out; }, doc);
  const applyInPlace = (owner, next, fields, sp) => { if (next !== owner) for (const f of fields) if (next[f] !== owner[f]) owner[f] = next[f]; keep(owner, sp); return owner; };
  const readSettings = doc => { const sp = {}; return applyInPlace(doc, withSettings(doc, f => reader(f, sp)), SETTINGS, sp); };
  const ruleWith = (rule, to) => {
    const out = rule.layers && typeof rule.layers === "object" ? withField(rule, "layers", readFields(rule.layers, to)) : rule, left = each(rule.excluded, to);
    return left === rule.excluded ? out : {...out, excluded: [...new Set(left)]};
  };
  const booksWith = (project, toOf) => {
    const list = (book, at) => book?.list ? withField(book, "list", each(book.list, r => { const to = r && toOf(at + r.id); return to ? ruleWith(r, to) : r; })) : book;
    let out = project.rules ? withField(project, "rules", list(project.rules, "rules/")) : project;
    const sets = out.ruleSets, to = out.viaTemplates && toOf("viaTemplates");
    if (to) out = withField(out, "viaTemplates", templates(out.viaTemplates, to));
    return sets?.sets ? withField(out, "ruleSets", withField(sets, "sets", each(sets.sets, s => s?.rules ? withField(s, "rules", list(s.rules, "ruleSets/" + s.name + "/")) : s))) : out;
  };
  const readRules = project => { const sp = {}; return applyInPlace(project, booksWith(project, row => reader(row, sp)), BOOKS, sp); };
  const named = (doc, defs, project) => [doc, project, ...defs?.values() || []].some(o => o?.layerSpellings);
  function readProject(project) {
    const had = project.documents.some(doc => named(doc, project.library, project));
    readRules(project);
    for (const def of project.library) readDefinition(def);
    for (const doc of project.documents) if (doc?.kind === "pcb" && Array.isArray(doc.items)) { const sp = {}; readList(doc, "items", sp, r => r.id); keep(doc, sp); readSettings(doc); }
    for (const block of project.layoutBlocks || []) { readList(block, "items", {}, r => r.id); (block.library || []).forEach(readDefinition); }
    if (!had) for (const doc of project.documents) if (doc?.kind === "pcb") signed.reads(doc, project);
    return project;
  }
  function unknownNotes(project) {
    const notes = [], tell = (owner, lists) => {
      const seen = new Map();
      for (const list of lists) for (const row of list || []) if (row && !isKey(row.layer) && !imported(row.layer)) { const n = JSON.stringify(row.layer); seen.set(n, (seen.get(n) || 0) + 1); }
      if (seen.size) notes.push(owner + " use layer names that Waffle does not have: " + [...seen].map(([n, c]) => n + " (" + c + ")").join(", ") + ". The objects stay on them, and are in no copper, check or fabrication file.");
    };
    for (const doc of project.documents) if (doc.kind === "pcb") tell("Objects of " + doc.name, [doc.items]);
    tell("Footprints", project.library.flatMap(def => footprints(def).flatMap(([, fp]) => [fp?.pads, fp?.shapes])));
    return notes;
  }
  const byRow = new WeakMap();
  function writtenRows(spellings) {
    let rows = byRow.get(spellings);
    if (!rows) {
      byRow.set(spellings, rows = new Map());
      for (const [n, list] of Object.entries(spellings)) for (const id of Array.isArray(list) ? list : []) { let m = rows.get(id); if (!m) rows.set(id, m = new Map()); m.set(key(n), n); }
    }
    return rows;
  }
  const writer = (owner, id, only) => { const m = owner?.layerSpellings && writtenRows(owner.layerSpellings).get(id); return m ? k => m.has(k) && (!only || only(k)) ? m.get(k) : k : null; };
  const itemAsWritten = (owner, item, only, id = item.id) => { const to = writer(owner, id, only); return to ? withLayers(item, to) : item; };
  const settingsAsWritten = (doc, only) => doc.layerSpellings ? withSettings(doc, f => writer(doc, f, only)) : doc;
  const stripSp = (owner, fn) => { if (!owner?.layerSpellings) return owner; const {layerSpellings, ...out} = owner; return fn(out); };
  const projectAsWritten = p => stripSp(p, out => booksWith(out, row => writer(p, row)));
  const spellingsOf = (doc, ids) => { if (!doc?.layerSpellings) return null; const rows = writtenRows(doc.layerSpellings), out = {}; for (const id of ids) for (const n of rows.get(id)?.values() || []) (out[n] ||= []).push(id); return Object.keys(out).length ? out : null; };
  const definitionAsWritten = (def, only) => stripSp(def, out => {
    const pat = (fp, at) => footprintWith(fp, (f, i) => writer(def, at + "/" + f + "/" + i, only));
    if (def.footprint) out.footprint = pat(def.footprint, "footprint");
    if (Array.isArray(def.footprints)) out.footprints = def.footprints.map((fp, i) => pat(fp, "footprints/" + i));
    return out;
  });
  const documentAsWritten = (doc, only) => stripSp(doc, () => { const {layerSpellings, ...out} = settingsAsWritten(doc, only); return {...out, items: doc.items.map(i => itemAsWritten(doc, i, only))}; });
  const asWritten = (doc, defs, project) => !named(doc, defs, project) ? null : ((only) => ({doc: documentAsWritten(doc, only), defs: new Map([...defs || []].map(([id, d]) => [id, definitionAsWritten(d, only)])), project: projectAsWritten(project), rules: set => booksWith({rules: set}, row => writer(project, row)).rules}))(k => index(k) < 0 && k !== "Multi");
  const standsFor = new Map(), asked = new Map(), OVER_KEYS = Symbol("keys"), rowsRead = new WeakMap();
  let round = 0;
  const remember = (sig, ans) => { if (asked.size > 8192) asked.clear(); asked.set(sig, ans); };
  const stamps = doc => [doc.sourcePourSignature, doc.pcbDrawing.importedPourSignature].filter(s => s != null);
  function asRead(doc) {
    const rows = rowsRead.get(doc.pcbDrawing); if (!rows) return false;
    let at = 0;
    for (const row of rows) {
      const item = doc.items[at];
      if (item === row || item?.id === row.id && JSON.stringify(item) === JSON.stringify(row)) at++;
      else if (row.kind !== "polygon" || item?.id === row.id) return false;
    }
    return at === doc.items.length;
  }
  const signed = Object.freeze({
    standsFor: sig => standsFor.get(sig),
    holds: (sig, now) => { const last = standsFor.has(sig) ? undefined : asked.get(sig); return sig != null && (sig === now || (last?.held ? last.now : standsFor.get(sig)) === now); },
    made: (sigs, ...board) => { if (named(...board)) for (const s of sigs) if (s != null) remember(s, OVER_KEYS); },
    open(sig, now, doc, earlier, passing) {
      if (sig === now) { remember(sig, OVER_KEYS); return false; }
      if (standsFor.has(sig)) return false;
      const last = asked.get(sig);
      return last?.held ? !passing || last.now !== now : last === undefined || last !== OVER_KEYS && last.now !== now && (earlier || last.round !== round || asRead(doc));
    },
    settle: (sig, now, held, passing) => { if (held && !passing) standsFor.set(sig, now); else remember(sig, {now, round, held}); },
    pairs: () => standsFor.size ? [...standsFor] : undefined,
    take: (pairs, keep = false) => { for (const [sig, now] of pairs || []) if (!keep || !standsFor.has(sig)) standsFor.set(sig, now); },
    again: () => { round++; },
    reads: (doc, project) => { const d = doc.pcbDrawing; if (d && (d.pourSignatures || stamps(doc).length) && named(doc, project.library, project)) rowsRead.set(d, doc.items.slice()); },
    release: (doc, sigs) => { if (rowsRead.has(doc.pcbDrawing) && [...sigs, ...stamps(doc)].every(s => standsFor.has(s) || asked.get(s) === OVER_KEYS)) rowsRead.delete(doc.pcbDrawing); }
  });

  const padLayer = (item, p) => p.layer || (p.kind === "via" || p.drill > 0 ? "Multi" : item?.layer || "Top"), overlay = item => item.layer === "Bottom" ? "Bottom silk" : "Silk";
  const boardLayer = i => i.layer || (i.kind === "via" || i.kind === "pad" ? padLayer(null, i) : i.kind === "label" ? "Silk" : "Top");
  const shapeLayer = (item, s) => s.layer || (s.style === "package" ? "Mechanical" : s.style === "silk" ? overlay(item) : item.layer || "Top");
  const copperInterval = (from, to, lookup = index) => { const a = lookup(from), b = lookup(to); return [Math.min(a, b), Math.max(a, b)]; };
  function copperSpan(item, lookup = index, last = 127) {
    if (item?.fromLayer == null && item?.toLayer == null) return [0, last];
    const span = copperInterval(item.fromLayer, item.toLayer, lookup);
    return span[0] >= 0 && span[0] !== span[1] ? span : null;
  }
  const holeSpan = (item, parent) => !(item.drill > 0) ? null : item.kind === "via" ? copperSpan(item) : ((l => l === "Multi" || index(l) >= 0 ? copperSpan(null) : null)(padLayer(parent, item)));
  const BACKDRILL_OVERSIZE = .2, plain = o => o !== null && typeof o === "object" && !Array.isArray(o), sixDigits = v => Math.round(v * 1e6) / 1e6 + 0;
  const crossesSpan = (via, i) => { const span = copperSpan(via); return span !== null && span[0] <= i && i <= span[1]; };
  function backdrillReach(via, raw, side, i) {
    const stop = plain(raw) ? index(raw.toLayer) : -1;
    if (stop < 0 || !crossesSpan(via, stop) || (side === "bottom" ? i <= stop : i >= stop)) return null;
    return {side, stopLayer: raw.toLayer, drill: sixDigits(Number.isFinite(raw.diameter) && raw.diameter > 0 ? raw.diameter : (via.drill || 0) + BACKDRILL_OVERSIZE),
      stubMax: Number.isFinite(raw.stubMax) && raw.stubMax >= 0 ? sixDigits(raw.stubMax) : .2};
  }
  function backdrillOn(via, layer) {
    const bd = via?.backdrill, i = index(layer);
    if (!bd || i < 0 || !crossesSpan(via, i)) return null;
    if (!Array.isArray(bd)) {
      if (!plain(bd)) return null;
      if (!plain(bd.top) && !plain(bd.bottom)) return backdrillReach(via, bd, bd.from === "bottom" ? "bottom" : "top", i);
      const top = backdrillReach(via, bd.top, "top", i), bottom = backdrillReach(via, bd.bottom, "bottom", i);
      return top && bottom ? (bottom.drill > top.drill ? bottom : top) : top || bottom;
    }
    let best = null, seenTop = false, seenBottom = false;
    for (const raw of bd) {
      if (!plain(raw)) continue;
      const side = (raw.side ?? raw.from) === "bottom" ? "bottom" : "top";
      if (side === "bottom" ? seenBottom : seenTop) continue;
      if (index(raw.toLayer) >= 0) { if (side === "bottom") seenBottom = true; else seenTop = true; }
      const hit = backdrillReach(via, raw, side, i);
      if (hit && (!best || hit.drill > best.drill)) best = hit;
    }
    return best;
  }
  const holeOn = (item, parent, layer, board) => {
    const span = holeSpan(item, parent), i = index(layer);
    if (span === null || i < span[0] || i > span[1] || item.backdrill && backdrillOn(item, layer)) return false;
    const here = holeLayers(item, parent, board);
    return here === null || here.includes(key(layer));
  };
  let readRegions = null;
  const regionsFrom = read => { readRegions = read; };
  const splitStack = board => board?.stackup?.substacks?.length > 0 && board.stackup.regions?.length > 0;
  const regionsOf = board => { if (!splitStack(board)) return null; if (!readRegions) throw Error("The board's regions have layer stacks of their own, and the module that reads them is not loaded."); return readRegions(board); };
  const regionAt = (item, parent, regions) => regions?.regionAt(parent ? globalThis.Waffle.world([item.x, item.y], parent) : [item.x, item.y]);
  function holeLayers(item, parent, board, regions = regionsOf(board)) {
    const via = item.kind === "via";
    if (!regions || !via && !(item.drill > 0)) return null;
    const region = regionAt(item, parent, regions);
    if (!region?.lacks.length) return null;
    const span = via ? copperSpan(item) : holeSpan(item, parent);
    if (!span) return via ? [] : null;
    const within = i => i >= span[0] && i <= span[1];
    return region.lacks.some(within) ? region.copper.filter(k => within(index(k))) : null;
  }
  const holeBeyond = (item, parent, copper, here) => { const span = here && holeSpan(item, parent); return span ? copper.filter(k => { const i = index(k); return i >= span[0] && i <= span[1] && !here.includes(k) && !backdrillOn(item, k); }) : []; };
  const landsApart = (p, here) => here !== null || !!(p.stackMode && p.stackMode !== "simple" || p.backdrill || p.kind === "via" && p.shape && p.shape !== "round");
  const spanHere = (span, item, parent, board, regions) => { const here = holeLayers(item, parent, board, regions); return here === null ? span : here.length ? [index(here[0]), index(here.at(-1))] : null; };
  const stackHere = (item, parent, board, regions = regionsOf(board)) => { const r = regionAt(item, parent, regions); return r && r.stack !== "main" ? r.layers : null; };
  function onLayer(layer, active, item) {
    if (layer === active) return true;
    const c = index(active);
    if (layer !== "Multi" || c < 0) return false;
    if (item?.landLayers?.length) return item.landLayers.some(k => index(k) === c);
    const span = copperSpan(item); return span !== null && span[0] <= c && c <= span[1];
  }
  const throughSpan = p => { const s = copperSpan(p); return s?.[0] === 0 && s[1] === 127; }, partialSpan = p => index(p.fromLayer) >= 0 && index(p.toLayer) >= 0 && !throughSpan(p);
  const isKeepout = i => !!i && (i.keepout === true || i.layer === "Keepout" || /^keep-?out/i.test(i.layer || "")) && i.kind !== "part" && i.kind !== "label";

  return Object.freeze({index, copperExtension, name, keys, key, boardKey, keyed, keyedList, readFields, withLayers, footprintWith, read, keep, readDefinition, readDefinitionCopy, SETTINGS, readSettings, BOOKS, readRules, readProject,
    itemAsWritten, settingsAsWritten, definitionAsWritten, documentAsWritten, projectAsWritten, spellingsOf, named, asWritten, signed, unknownNotes,
    padLayer, boardLayer, overlay, shapeLayer, copperInterval, copperSpan, holeSpan, BACKDRILL_OVERSIZE, backdrillOn, holeOn, regionsFrom, splitStack, regionsOf, holeLayers, holeBeyond, landsApart, spanHere, stackHere, onLayer, throughSpan, partialSpan, isKeepout});
})();
