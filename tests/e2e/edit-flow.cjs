"use strict";
// Edit flow, checking side: one checkpoint of one project, in its own Node process
// (tests/e2e/edit-flow.py starts it after driving the MCP server).
//
// The server has imported a foreign design into a native project, edited it and saved it back
// into foreign files. This file never trusts Waffle to read its own output. For every saved file:
//   untouched  the original and the saved file, both read by the independent oracle, differ
//              only in the objects the edits touched (with no edits: not at all);
//   model      the saved file read by the oracle against the edited native project;
//   outputs    fabrication outputs of the saved file (imported again) against those of the
//              edited native project.
// The comparisons are pipeline.cjs's: the same neutral rows, matcher and tolerances.
//
// stdin: {root, out, survey:true, original} for the survey, else
//        {root, out, fixture:{id}, stage, original:{name, path}, native:{dir, manifest},
//         saved:[{target, files:[{name, path}], error?, written:[names found in the output folder]}],
//         touched:{refs:[], nets:[], moved:[{from:[x, y], to:[x, y]}], unlocked:[refs]}, refuse:{target: pattern}, mutation?}
const fs = require("node:fs"), path = require("node:path"), zlib = require("node:zlib");
const request = JSON.parse(fs.readFileSync(0, "utf8"));
require(path.join(request.root, "tests/e2e/modules.cjs")).load(request.root);
const P = require("./pipeline.cjs");
const S = require("./sch-oracle.cjs");
const {altiumFrames, packAltiumFrames} = require("./sch-shared.cjs");
const C = require("../formats/gerber-compare.cjs");
const Raster = require("../altium-fidelity/raster.cjs");
const {TOL, check} = P;

const BOARD = /\.(pcbdoc|kicad_pcb|brd)$/i;
const SCH = /\.(schdoc|kicad_sch|sch)$/i;
const bytesOf = file => new Uint8Array(fs.readFileSync(file));
const stageOf = (name, fn, results) => {
  try { return fn(); }
  catch (error) { results.push(check(name, false, {error:String(error?.stack || error).split("\n").slice(0, 2).join(" | ").slice(0, 300)})); }
};

// The edited native project as the hosts plot it: opened by the verified folder reader.
function nativeModel({dir, manifest}) {
  const members = new Map();
  (function walk(folder, prefix) {
    for (const entry of fs.readdirSync(folder, {withFileTypes:true})) {
      const relative = prefix + entry.name;
      if (entry.isDirectory()) { if (!/-outputs$/.test(entry.name) && !/^\.waffle\/(local|journal)$/.test(relative)) walk(path.join(folder, entry.name), relative + "/"); }
      else members.set(relative, bytesOf(path.join(folder, entry.name)));
    }
  })(dir, "");
  const opened = P._native.open({manifest, members}, b => new Uint8Array(zlib.gunzipSync(b)));
  return Waffle.validate(WaffleTranslatorProvenance.toLegacy(opened, opened.manufacturing));
}

// ------------------------------------------------------------------ untouched objects
// Free copper carries one of these in place of a component designator.
const FREE = new Set(["track", "segment", "arc"]);
const near = (row, at) => Math.hypot(row.v[0] - at[0], row.v[1] - at[1]) <= 0.01;
// May this row differ between the original and the saved file? `lost` is a row of the original.
//   a footprint's pads and graphics   when an edit moved, turned, flipped or added that footprint
//   free copper that moved            only at the place an edit took it from, or put it
//   new free copper                   on a net an edit routed
function attributable(row, touched, lost) {
  if (row.ref && !FREE.has(row.ref)) {
    const ref = row.ref.toUpperCase(), dot = ref.lastIndexOf(".");
    return touched.refs.has(ref) || dot > 0 && touched.refs.has(ref.slice(0, dot));
  }
  if (touched.moved.some(m => near(row, lost ? m.from : m.to))) return true;
  return !lost && touched.nets.has(row.net || "");
}
function untouchedChecks(prefix, before, after, touched) {
  const out = [];
  for (const kind of Object.keys(before.copper.rows)) {
    if (!after.copper.rows[kind]) continue;
    const m = P.match(before.copper.rows[kind], after.copper.rows[kind]), loose = [];
    // Copper may change only on a footprint or a net an edit touched.
    for (const r of m.missing) if (!attributable(r, touched, true)) loose.push("lost " + P.describe(r));
    for (const r of m.extra) if (!attributable(r, touched, false)) loose.push("new " + P.describe(r));
    out.push(check(prefix + "." + kind, !loose.length, {original:before.copper.rows[kind].length, saved:after.copper.rows[kind].length,
      changed:m.missing.length + m.extra.length, unattributed:loose.length}, loose));
  }
  const was = new Map(before.copper.parts.map(p => [p.ref.toUpperCase(), p])), now = new Map(after.copper.parts.map(p => [p.ref.toUpperCase(), p])), strays = [];
  let moved = 0;
  for (const [ref, p] of new Map([...was, ...now])) {
    const a = was.get(ref), b = now.get(ref);
    if (a && b && Math.hypot(a.x - b.x, a.y - b.y) <= TOL.mm && Math.abs(P.mod(a.angle - b.angle + 180, 360) - 180) <= TOL.deg && a.side === b.side) continue;
    moved++;
    if (!touched.refs.has(ref)) strays.push((a ? b ? "moved " : "lost " : "new ") + p.ref);
  }
  out.push(check(prefix + ".placement", !strays.length, {original:was.size, saved:now.size, changed:moved, unattributed:strays.length}, strays));
  const nets = P.compareNets(before.nets, after.nets);
  const stripTouched = map => new Map([...map].map(([n, s]) => [n, new Set([...s].filter(pin => !pin.includes(".") || !touched.refs.has(pin.slice(0, pin.lastIndexOf(".")).toUpperCase())))]));
  const untouchedNets = P.compareNets(stripTouched(before.nets), stripTouched(after.nets));
  const groups = [...untouchedNets.missing, ...untouchedNets.extra].map(g => "membership changed: " + g.slice(0, 120));
  out.push(check(prefix + ".netlist", !groups.length && !untouchedNets.renamed.length, {groups:nets.groups, changed:nets.missing.length + nets.extra.length,
    unattributed:groups.length, renamed:untouchedNets.renamed.length}, [...groups, ...untouchedNets.renamed.map(n => "renamed " + n)]));
  const ringArea = r => Math.abs(r.reduce((s, p, i) => { const q = r[(i + 1) % r.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0) / 2);
  const outline = Math.abs(ringArea(before.outline) - ringArea(after.outline));
  out.push(check(prefix + ".board", outline <= 0.05 && before.pours === after.pours, {outlineAreaChangeMm2:Math.round(outline * 1000) / 1000, pours:before.pours, savedPours:after.pours}));
  return out;
}

// ------------------------------------------------------------------ locks
// Every KiCad save holds the edited project's locks: each locked footprint and via, and nothing else
// locked (wrapper footprints of free pads aside). A KiCad board saved as KiCad also keeps every lock
// of a free object, zone and footprint that no edit touched or unlocked, and adds none. Read from the
// files with the oracle's parser: a bare word
// "locked" after the record's head (after a footprint's name; before a gr_text's text), "(locked)"
// or "(locked yes)". A footprint's own pads and drawings, and board-outline drawings, have no lock
// in Waffle (the import reports them), so they are not compared.
function kicadLocks(text) {
  const {parse} = require("./kicad-oracle.cjs"), root = parse(text), out = new Map();
  const isL = Array.isArray, kid = (n, h) => n.find(c => isL(c) && c[0] === h);
  const locked = (n, from) => n.slice(from).includes("locked") || (l => !!l && (l.length === 1 || l[1] === "yes"))(kid(n, "locked"));
  const r = v => Math.round(+v * 100) / 100, pt = n => n ? r(n[1]) + "," + r(n[2]) : "?";
  for (const n of root.filter(isL)) {
    const head = n[0], named = head === "footprint" || head === "module";
    // A text's word comes before its text: (gr_text locked "Six" ...). A text that reads "locked" has none.
    const leading = head === "gr_text" && n[1] === "locked" && typeof n[2] === "string", text = leading ? n[2] : n[1];
    if (!(leading || locked(n, named || head === "gr_text" ? 2 : 1))) continue;
    const layer = (kid(n, "layer") || [])[1];
    if (head === "footprint" || head === "module") {
      const ref = n.find(c => isL(c) && (c[0] === "property" && c[1] === "Reference" || c[0] === "fp_text" && c[1] === "reference"));
      out.set("footprint " + (ref ? ref[2] : pt(kid(n, "at"))), {head});
    } else if (head === "segment" || head === "arc") out.set("track " + [pt(kid(n, "start")), pt(kid(n, "end"))].sort().join(" "), {head, at:[+kid(n, "start")[1], +kid(n, "start")[2]]});
    else if (head === "via") out.set("via " + pt(kid(n, "at")), {head, at:[+kid(n, "at")[1], +kid(n, "at")[2]]});
    else if (head === "zone") {
      const first = (kid(kid(n, "polygon") || [], "pts") || []).find(c => isL(c) && c[0] === "xy");
      const layers = kid(n, "layers")?.slice(1) || [layer];
      for (const l of layers) out.set("zone " + l + " " + pt(first), {head});
    } else if (head === "gr_text") out.set("text " + text, {head});
    else if (/^gr_/.test(head) && layer !== "Edge.Cuts") {
      const first = kid(n, "start") || kid(n, "center") || (kid(n, "pts") || []).find(c => isL(c) && c[0] === "xy");
      out.set("drawing " + layer + " " + pt(first), {head});
    }
  }
  return out;
}
function modelLocks(prefix, model, saved) {
  const board = P.boardOf(model), r = v => Math.round(+v * 100) / 100, parts = new Set(board.items.filter(i => i.kind === "part").map(i => String(i.ref).toUpperCase()));
  const want = new Set(board.items.filter(i => i.locked === true && (i.kind === "part" || i.kind === "via"))
    .map(i => i.kind === "part" ? "FOOTPRINT " + String(i.ref).toUpperCase() : "VIA " + r(i.x) + "," + r(i.y)));
  const got = new Set([...kicadLocks(new TextDecoder().decode(saved.bytes)).keys()].map(k => k.toUpperCase())
    .filter(k => /^VIA /.test(k) || /^FOOTPRINT /.test(k) && parts.has(k.slice(10))));
  const missing = [...want].filter(k => !got.has(k)), extra = [...got].filter(k => !want.has(k));
  return [check(prefix + ".locks", !missing.length && !extra.length, {locked:want.size, saved:got.size, missing:missing.length, extra:extra.length},
    [...missing.map(k => "unlocked in the saved file: " + k.toLowerCase()), ...extra.map(k => "locked only in the saved file: " + k.toLowerCase())])];
}
function lockChecks(prefix, original, saved, touched) {
  const before = kicadLocks(new TextDecoder().decode(original.bytes)), after = kicadLocks(new TextDecoder().decode(saved.bytes));
  const free = (key, o) => {
    if (/^footprint /.test(key)) { const ref = key.slice(10).toUpperCase(); return touched.refs.has(ref) || touched.unlocked.has(ref); }
    return !!o.at && touched.moved.some(m => [m.from, m.to].some(p => Math.hypot(p[0] - o.at[0], p[1] - o.at[1]) <= 0.01));
  };
  const lost = [...before].filter(([k, o]) => !after.has(k) && !free(k, o)).map(([k]) => "lost the lock of " + k);
  // A footprint the flow locked in Waffle must be saved locked; no other object gains a lock.
  for (const ref of touched.locked) if (!after.has("footprint " + ref) && ![...after.keys()].some(k => k.toUpperCase() === "FOOTPRINT " + ref)) lost.push("the lock set in Waffle on " + ref + " was not saved");
  const added = [...after].filter(([k, o]) => !before.has(k) && !free(k, o) && !touched.locked.has(k.slice(10).toUpperCase())).map(([k]) => "new lock on " + k);
  return [check(prefix + ".untouched.locks", !lost.length && !added.length, {original:before.size, saved:after.size, missing:lost.length, extra:added.length}, [...lost, ...added])];
}

// ------------------------------------------------------------------ identities
// The row matcher compares geometry. These compare what a matched object is: the net of every
// free track, arc and via (an empty net included), and the pad each matched face belongs to.
function identityChecks(prefix, after, model) {
  const waffle = P.waffleCopper(model), nets = [], pads = [];
  let copper = 0;
  for (const kind of ["tracks", "arcs", "vias"]) {
    for (const [s, w] of P.match(after.copper.rows[kind] || [], waffle.rows[kind]).pairs) {
      if (w.ref && w.ref !== "track") continue;  // footprint copper takes its net from the pad it touches
      copper++;
      if ((s.net || "") !== (w.net || "")) nets.push(kind + " " + P.describe(w) + ": " + (w.net || "no net") + " -> " + (s.net || "no net"));
    }
  }
  const faces = P.match(after.copper.rows.pads, waffle.rows.pads).pairs.filter(([, w]) => !/^free pad /.test(w.ref));
  for (const [s, w] of faces) if (s.ref.toUpperCase() !== w.ref.toUpperCase()) pads.push(w.ref + " is saved as " + s.ref);
  return [check(prefix + ".copper-nets", !nets.length, {compared:copper, wrong:nets.length}, nets),
    check(prefix + ".pad-numbers", !pads.length, {compared:faces.length, wrong:pads.length}, pads)];
}

// ------------------------------------------------------------------ locks
// The Altium copy writes locks. The oracle reads a component's LOCKED field (or its union or group) and a
// via's header lock bit; they must be the edited board's.
function altiumLockChecks(prefix, after, model) {
  const board = P.boardOf(model), wrong = [];
  const refs = new Set(board.items.filter(i => i.kind === "part" && i.locked === true).map(i => String(i.ref).toUpperCase()));
  const saved = new Set((after.fixed?.refs || []).map(r => String(r).toUpperCase()));
  for (const ref of new Set([...refs, ...saved])) if (refs.has(ref) !== saved.has(ref)) wrong.push(ref + (saved.has(ref) ? " is locked in the saved file" : " is unlocked in the saved file"));
  const at = v => v.map(n => Math.round(n * 1000)).join(","), vias = new Set(board.items.filter(i => i.kind === "via" && i.locked === true).map(i => at([i.x, i.y])));
  const savedVias = new Set((after.fixed?.vias || []).map(at));
  for (const v of new Set([...vias, ...savedVias])) if (vias.has(v) !== savedVias.has(v)) wrong.push("via at " + v + (savedVias.has(v) ? " is locked in the saved file" : " is unlocked in the saved file"));
  return check(prefix + ".locks", !wrong.length, {parts:refs.size, vias:vias.size, wrong:wrong.length}, wrong);
}

// ------------------------------------------------------------------ outputs
function outputChecks(prefix, model, saved, sameFormat) {
  const fixture = {...request.fixture, origin:"auto"};
  const reread = WaffleTranslators.import([saved], {name:request.fixture.id, source_rules:"use"});
  const again = Waffle.validate(WaffleTranslatorProvenance.toLegacy(reread.model, reread.provenance));
  const a = P.generate(model, fixture, undefined).fab, b = P.generate(again, fixture, undefined).fab;
  const ext = name => (/\.([^.]+)$/.exec(name)?.[1] || "").toUpperCase(), out = [];
  const films = new Map(b.files.filter(f => f.kind === "gerber").map(f => [ext(f.name), f.content])), layers = {}, bad = [];
  for (const f of a.files.filter(f => f.kind === "gerber")) {
    const key = ext(f.name), copper = /^G(TL|BL|\d+|P\d+)$/.test(key), mask = /^G(TS|BS|TP|BP)$/.test(key);
    if (!films.has(key)) { if (copper) bad.push(key + " is missing from the saved file's outputs"); continue; }
    let xor;
    try { xor = Raster.compare(C.parseGerber(f.content), C.parseGerber(films.get(key))).xorMm2; } catch (error) { xor = null; }
    layers[key] = xor == null ? null : Math.round(xor * 1000) / 1000;
    // A different format has its own mask and paste rules; its copper must still agree.
    const gate = copper ? TOL.xorCopperMm2 : mask && sameFormat ? TOL.xorMaskMm2 : null;
    if (gate != null && !(xor <= gate)) bad.push(key + " differs by " + (xor == null ? "an unreadable film" : xor.toFixed(3) + " mm2"));
  }
  const plotted = new Set(a.files.filter(f => f.kind === "gerber").map(f => ext(f.name)));
  for (const key of films.keys()) if (/^G(TL|BL|\d+|P\d+)$/.test(key) && !plotted.has(key)) bad.push(key + " exists only in the saved file's outputs");
  out.push(check(prefix + ".films", !bad.length, {xorMm2:layers, differing:bad.length}, bad));
  const drills = fab => fab.files.filter(f => f.kind === "drill").reduce((all, f) => { const p = C.parseExcellon(f.content); for (const k of ["hits", "slots", "warnings"]) all[k].push(...p[k]); return all; }, {hits:[], slots:[], warnings:[]});
  const d = C.compareDrills(drills(a), drills(b), TOL.drillMm);
  out.push(check(prefix + ".drill", !d.missing.length && !d.extra.length && !d.wrong.length && d.slots.ref === d.slots.out,
    {hits:d.ref, missing:d.missing.length, extra:d.extra.length, wrongSize:d.wrong.length, slots:d.slots.ref, savedSlots:d.slots.out},
    [...d.missing.slice(0, 3).map(h => "missing " + JSON.stringify(h)), ...d.extra.slice(0, 3).map(h => "extra " + JSON.stringify(h))]));
  const table = fab => new Map(P.placementTable(fab.files.find(f => f.kind === "pnp")?.content || "").map(r => [r.ref, r]));
  const want = table(a), have = table(b), wrong = [];
  for (const [ref, r] of want) {
    const o = have.get(ref);
    if (!o) { wrong.push("missing " + ref); continue; }
    if (![r.x, r.y, r.rot, o.x, o.y, o.rot].every(Number.isFinite)) {
      wrong.push(ref + " non-finite PnP value (ref=" + r.x + "," + r.y + "," + r.rot + " out=" + o.x + "," + o.y + "," + o.rot + ")");
      continue;
    }
    const dist = Math.hypot(o.x - r.x, o.y - r.y), rot = Math.abs(P.mod(o.rot - r.rot + 180, 360) - 180);
    if (dist > TOL.placeMm || rot > TOL.rotDeg || o.side !== r.side) wrong.push(ref + " " + dist.toFixed(3) + " mm " + rot.toFixed(2) + " deg " + r.side + "/" + o.side);
  }
  const freePads = P.boardOf(model).items.filter(i => i.kind === "pad").length, extra = [...have.keys()].filter(ref => !want.has(ref));
  if (sameFormat || extra.length !== freePads) for (const ref of extra) wrong.push("extra " + ref);  // else: free pads in their KiCad wrappers
  out.push(check(prefix + ".pnp", !wrong.length, {parts:want.size, saved:have.size, wrong:wrong.length}, wrong));
  return out;
}

// ------------------------------------------------------------------ mutations
// Each damages the saved KiCad board the way a writer bug would; the checks must turn red.
function list(text, name, from = 0) {
  const start = text.indexOf("(" + name + " ", from);
  if (start < 0) return null;
  let depth = 0, quoted = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === "\\") i++; else if (c === '"') quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === "(") depth++;
    else if (c === ")" && !--depth) return [start, i + 1];
  }
  return null;
}
const lastList = (text, name) => { const at = text.lastIndexOf("(" + name + " "); return at < 0 ? null : list(text, name, at); };
const within = (text, span, name, change) => {
  const inner = span && list(text.slice(span[0], span[1]), name, 1);
  if (!inner) return null;
  const at = span[0] + inner[0], body = text.slice(at, span[0] + inner[1]);
  return text.slice(0, at) + change(body) + text.slice(span[0] + inner[1]);
};
const bump = (body, index, by) => { let n = -1; return body.replace(/-?\d+(?:\.\d+)?/g, x => ++n === index ? String(Math.round((+x + by) * 1e6) / 1e6) : x); };
const MUTATIONS = {
  "saved-footprint-shift":text => within(text, list(text, "footprint"), "at", body => bump(body, 0, 0.5)),
  "saved-segment-width":text => within(text, lastList(text, "segment"), "width", body => bump(body, 0, 0.05)),
  "saved-drop-segment":text => { const s = lastList(text, "segment"); return s && text.slice(0, s[0]) + text.slice(s[1]); },
  "saved-track-net":text => within(text, lastList(text, "segment"), "net", () => "(net 0)"),
  // Drop the first lock the writer wrote (a footprint's, or any record's).
  "saved-drop-lock":text => { const m = /\((?:footprint "(?:[^"\\]|\\.)*"|segment|arc|via(?: blind)?|zone|gr_\w+)( locked)\b/.exec(text);
    return m && text.slice(0, m.index + m[0].length - m[1].length) + text.slice(m.index + m[0].length); },
  // Exchange the numbers of the first two pads of one footprint.
  "saved-pad-swap":text => {
    const pads = [...text.matchAll(/\(pad "([^"]+)" /g)];
    const i = pads.findIndex((m, k) => pads[k + 1] && pads[k + 1][1] !== m[1] && !text.slice(m.index, pads[k + 1].index).includes("(footprint "));
    if (i < 0) return null;
    const a = pads[i], b = pads[i + 1], rename = (m, to) => '(pad "' + to + '" ';
    return text.slice(0, a.index) + rename(a, b[1]) + text.slice(a.index + a[0].length, b.index) + rename(b, a[1]) + text.slice(b.index + b[0].length);
  },
  // Take one pad off a net that joins several pads.
  "saved-pad-net":text => {
    const pads = [...text.matchAll(/\(pad [^\n]*?\(net \d+ "([^"]+)"\)/g)], count = {};
    for (const m of pads) count[m[1]] = (count[m[1]] || 0) + 1;
    const pad = pads.find(m => count[m[1]] > 1);
    if (!pad) return null;
    const at = pad.index + pad[0].lastIndexOf('"' + pad[1] + '"');
    return text.slice(0, at) + '"EDIT_FLOW_MUTATION"' + text.slice(at + pad[1].length + 2);
  },
};
// The same for a board saved as Eagle XML (eagle-oracle.cjs reads it).
const element = (text, from = 0) => { const m = /<element [^>]*>/.exec(text.slice(from)); return m && [from + m.index, from + m.index + m[0].length]; };
const signalsAt = text => text.indexOf("<signals>");
const EAGLE_MUTATIONS = {
  "saved-eagle-element-shift":text => { const e = element(text); return e && text.slice(0, e[0]) + text.slice(e[0], e[1]).replace(/ x="(-?[\d.]+)"/, (m, x) => ' x="' + Math.round((+x + 0.5) * 1e6) / 1e6 + '"') + text.slice(e[1]); },
  "saved-eagle-wire-width":text => { const at = text.lastIndexOf("<wire ", text.lastIndexOf("</signals>")); return at > signalsAt(text) ? text.slice(0, at) + text.slice(at).replace(/ width="([\d.]+)"/, (m, w) => ' width="' + Math.round((+w + 0.05) * 1e6) / 1e6 + '"') : null; },
  "saved-eagle-drop-wire":text => { const at = text.lastIndexOf("<wire ", text.lastIndexOf("</signals>")); return at > signalsAt(text) ? text.slice(0, at) + text.slice(text.indexOf("/>", at) + 2) : null; },
  // A wire's net is the signal it sits in: move the last signal wire into a signal of its own.
  "saved-eagle-wire-signal":text => {
    const end = text.lastIndexOf("</signals>"), at = text.lastIndexOf("<wire ", end);
    if (at < signalsAt(text)) return null;
    const close = text.indexOf("/>", at) + 2, wire = text.slice(at, close);
    return text.slice(0, at) + text.slice(close, end) + '<signal name="EDIT_FLOW_MUTATION">' + wire + "</signal>\n" + text.slice(end);
  },
  // Exchange the names of the first two pads of one package.
  "saved-eagle-pad-swap":text => {
    const pkg = /<package [^>]*>([\s\S]*?)<\/package>/.exec(text);
    const pads = pkg && [...pkg[1].matchAll(/<(?:smd|pad) name="([^"]*)"/g)];
    if (!pads || pads.length < 2 || pads[0][1] === pads[1][1]) return null;
    const body = pkg[1].replace(/(<(?:smd|pad) name=")([^"]*)(")/g, (m, a, name, b) => a + (name === pads[0][1] ? pads[1][1] : name === pads[1][1] ? pads[0][1] : name) + b);
    return text.slice(0, pkg.index) + pkg[0].replace(pkg[1], body) + text.slice(pkg.index + pkg[0].length);
  },
  // Take one pad off a net that joins several pads.
  "saved-eagle-pad-net":text => {
    const end = text.lastIndexOf("</signals>"), signal = [...text.matchAll(/<signal [^>]*>([\s\S]*?)<\/signal>/g)].find(m => (m[1].match(/<contactref /g) || []).length > 1);
    if (!signal) return null;
    const ref = /<contactref [^>]*\/>/.exec(signal[1]), at = signal.index + signal[0].indexOf(ref[0]);
    return text.slice(0, at) + text.slice(at + ref[0].length, end) + '<signal name="EDIT_FLOW_MUTATION">' + ref[0] + "</signal>\n" + text.slice(end);
  },
  "saved-eagle-unlock":text => /<element [^>]* locked="yes"/.test(text) ? text.replace(/(<element [^>]*) locked="yes"/, "$1") : null
};

// Locks: the parts the edited project locks are the elements the saved Eagle board locks.
function eagleLockChecks(prefix, after, model) {
  const want = new Set(P.boardOf(model).items.filter(i => i.kind === "part" && i.locked === true).map(i => String(i.ref).toUpperCase()));
  const have = new Set(after.fixed.refs.map(r => r.toUpperCase())), wrong = [...want].filter(r => !have.has(r)).map(r => "unlocked " + r).concat([...have].filter(r => !want.has(r)).map(r => "locked " + r));
  return [check(prefix + ".locks", !wrong.length, {locked:want.size, saved:have.size, wrong:wrong.length}, wrong)];
}

// Each damages the saved Altium source copy the way a writer bug would, in its binary records.
function altiumMutation(name, bytes, touched) {
  const file = WaffleSourceFile.open(bytes), get = k => file.read(k), replacements = new Map();
  const blocks = b => { const out = [], v = new DataView(b.buffer, b.byteOffset, b.byteLength); for (let p = 0; p < b.length;) { const n = v.getUint32(p, true) & 0xffffff; out.push({at:p, end:p + 4 + n, text:Buffer.from(b.subarray(p + 4, p + 4 + n)).toString("latin1")}); p += 4 + n; } return out; };
  const records = b => { const out = [], v = new DataView(b.buffer, b.byteOffset, b.byteLength); for (let p = 0; p < b.length;) { const n = v.getUint32(p + 1, true) & 0xffffff; out.push({at:p, geom:p + 5, end:p + 5 + n}); p += 5 + n; } return out; };
  const field = (text, key) => (new RegExp("\\|" + key + "=([^|\\0]*)").exec(text) || [])[1];
  const setField = (text, key, value) => text.replace(new RegExp("(\\|" + key + "=)[^|\\0]*"), (_, k) => k + value);
  // One Components6 record rewritten: the first a stage edited, else the first.
  function component(change) {
    const b = get("Components6/Data"), rows = blocks(b);
    const row = rows.find(r => touched.refs.has(String(field(r.text, "SOURCEDESIGNATOR") || "").toUpperCase())) || rows[0];
    const text = change(row.text), out = Buffer.alloc(4 + text.length);
    out.writeUInt32LE(text.length, 0); out[3] = b[row.at + 3]; out.write(text, 4, "latin1");
    replacements.set("components6/data", new Uint8Array(Buffer.concat([Buffer.from(b.subarray(0, row.at)), out, Buffer.from(b.subarray(row.end))])));
  }
  const mil = t => Number(String(t).replace(/mil$/i, ""));
  if (name === "saved-altium-footprint-shift") component(t => setField(t, "X", (mil(field(t, "X")) + 20) + "mil"));
  else if (name === "saved-altium-turn") component(t => setField(t, "ROTATION", " " + ((Number(field(t, "ROTATION")) + 90) % 360).toExponential(14).replace(/e([+-])(\d+)/, (_, s, d) => "E" + s + d.padStart(4, "0"))));
  else if (name === "saved-altium-unlock") component(t => setField(t, "LOCKED", /^true$/i.test(field(t, "LOCKED")) ? "FALSE" : "TRUE"));
  else if (name === "saved-altium-drop-track" || name === "saved-altium-track-net") {
    const b = new Uint8Array(get("Tracks6/Data")), rows = records(b), last = rows.at(-1);
    if (name === "saved-altium-drop-track") {
      replacements.set("tracks6/data", b.slice(0, last.at));
      const h = new Uint8Array(get("Tracks6/Header")); new DataView(h.buffer).setUint32(0, rows.length - 1, true); replacements.set("tracks6/header", h);
    } else {
      const v = new DataView(b.buffer), nets = blocks(get("Nets6/Data")).length, net = v.getUint16(last.geom + 3, true);
      v.setUint16(last.geom + 3, net === 0xffff ? 0 : (net + 1) % nets, true); replacements.set("tracks6/data", b);
    }
  } else if (name === "saved-altium-fill-shift") {
    const b = new Uint8Array(get("Regions6/Data")), v = new DataView(b.buffer);
    const row = records(b).find(r => v.getUint16(r.geom + 5, true) !== 0xffff && v.getUint16(r.geom + 7, true) === 0xffff);
    if (!row) return null;
    for (let c = row.geom + 22 + v.getUint32(row.geom + 18, true); c + 4 <= row.end;) {
      const n = v.getUint32(c, true); c += 4;
      for (let i = 0; i < n; i++, c += 16) v.setFloat64(c, v.getFloat64(c, true) + 196850, true);  // half a millimetre
    }
    replacements.set("regions6/data", b);
  } else return null;
  return file.write(replacements);
}

// ------------------------------------------------------------------ schematic oracle & mutations
function readSchFiles(files) {
  if (!files.length) return null;
  if (/\.schdoc$/i.test(files[0].name)) return S.readAltiumSch(files.map(f => ({name:f.name, bytes:f.bytes})));
  if (/\.sch$/i.test(files[0].name)) return S.readEagleSch(files[0].bytes);
  return S.readKicadSch(files.map(f => ({name:f.name, bytes:f.bytes})));
}

function altiumSchMutation(name, bytes) {
  const file = WaffleSourceFile.open(bytes), fh = file.read("FileHeader");
  if (!fh) return null;
  const frames = altiumFrames(fh).frames.map(f => ({flag:f.flag, bytes:f.payload}));
  const textOf = b => Buffer.from(b).toString("latin1").replace(/\0+$/, "");
  const packText = (t, oldLen) => Buffer.from(t + "\0".repeat(Math.max(1, oldLen - t.length)), "latin1");
  let changed = false;
  if (name === "saved-sch-swap-corrupt") {
    for (const f of frames) {
      if (f.flag !== 0) continue;
      const t = textOf(f.bytes);
      if (!/\|RECORD=2(\||$)/i.test(t)) continue;
      const next = /\|SWAPIDPIN=[^|\0]*/i.test(t)
        ? t.replace(/(\|SWAPIDPIN=)([^|\0]*)/i, (_, k, cur) => k + (cur === "0" || !cur ? "99" : "0"))
        : t + "|SWAPIDPIN=99";
      f.bytes = new Uint8Array(packText(next, f.bytes.length));
      changed = true;
      break;
    }
  } else if (name === "saved-sch-pin-electrical") {
    for (const f of frames) {
      if (f.flag !== 0) continue;
      const t = textOf(f.bytes);
      if (!/\|RECORD=2(\||$)/i.test(t) || !/\|ELECTRICAL=\d+/i.test(t)) continue;
      const next = t.replace(/(\|ELECTRICAL=)(\d+)/i, (_, k, n) => k + ((+n + 1) % 8));
      f.bytes = new Uint8Array(packText(next, f.bytes.length));
      changed = true;
      break;
    }
  } else if (name === "saved-sch-drop-wire") {
    const idx = frames.findLastIndex(f => f.flag === 0 && /\|RECORD=27(\||$)/i.test(textOf(f.bytes)));
    if (idx >= 0) { frames.splice(idx, 1); changed = true; }
  } else if (name === "saved-sch-ref-change") {
    for (const f of frames) {
      if (f.flag !== 0) continue;
      const t = textOf(f.bytes);
      if (!/\|RECORD=34(\||$)/i.test(t) || !/\|TEXT=[^|\0]*/i.test(t)) continue;
      const next = t.replace(/(\|TEXT=)[^|\0]*/i, (_, k) => k + "EDIT_FLOW_MUTATION");
      f.bytes = new Uint8Array(packText(next, f.bytes.length));
      changed = true;
      break;
    }
  }
  if (!changed) return null;
  return file.write(new Map([["fileheader", packAltiumFrames(frames.map(f => ({flag:f.flag, payload:f.bytes})))]]));
}

function kicadSchMutation(name, text) {
  if (name === "saved-sch-pin-electrical") {
    // A part's pin: a power symbol's has no say in the model.
    const part = Math.max(0, text.search(/\(symbol "[^"]*:[^"]*"(?!\s*\(power)/)), pin = /\(pin (input|bidirectional|output|open_collector|passive|tri_state|open_emitter|power_in|power_out|unspecified) /g;
    pin.lastIndex = part;
    const m = pin.exec(text);
    if (!m) return null;
    const alt = m[1] === "passive" ? "output" : "passive";
    return text.slice(0, m.index + 5) + alt + text.slice(m.index + 5 + m[1].length);
  }
  if (name === "saved-sch-drop-wire") {
    const w = list(text, "wire");
    return w && text.slice(0, w[0]) + text.slice(w[1]);
  }
  if (name === "saved-sch-ref-change") {
    for (let pos = 0; ;) {
      const s = list(text, "symbol", pos);
      if (!s) return null;
      const body = text.slice(s[0], s[1]);
      if (/^\(symbol \(lib_id /.test(body)) {
        const m = /\(property "Reference" "([^"#][^"]*)"/.exec(body);
        if (m) {
          const oldRef = m[1], esc = oldRef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const patched = body
            .replace(new RegExp('(\\(property "Reference" ")' + esc + '(")'), '$1EDIT_FLOW_MUTATION$2')
            .replace(new RegExp('(\\(reference ")' + esc + '(")', "g"), '$1EDIT_FLOW_MUTATION$2');
          return text.slice(0, s[0]) + patched + text.slice(s[1]);
        }
      }
      pos = s[0] + 8;
    }
  }
  return null;
}

function eagleSchMutation(name, text) {
  if (name === "saved-sch-pinref-corrupt") {
    // Swap the pins of two pinrefs of one part and gate on different nets: each still names a real
    // pin, and only the pin-to-net assignment is wrong.
    const refs = [];
    const netRe = /<net [^>]*>[\s\S]*?<\/net>/g;
    for (let m, k = 0; (m = netRe.exec(text)); k++) {
      for (const r of m[0].matchAll(/<pinref part="([^"]*)" gate="([^"]*)" pin="([^"]*)"\s*\/>/g)) {
        refs.push({net:k, part:r[1], gate:r[2], pin:r[3], at:m.index + r.index, len:r[0].length});
      }
    }
    for (const a of refs) {
      const b = refs.find(x => x.net !== a.net && x.part === a.part && x.gate === a.gate && x.pin !== a.pin);
      if (!b) continue;
      const put = (t, r, pin) => t.slice(0, r.at) + '<pinref part="' + r.part + '" gate="' + r.gate + '" pin="' + pin + '"/>' + t.slice(r.at + r.len);
      const [first, second] = a.at > b.at ? [a, b] : [b, a];  // patch the later one first: offsets stay valid
      return put(put(text, first, first === a ? b.pin : a.pin), second, second === a ? b.pin : a.pin);
    }
    const r = refs[0];
    return r ? text.slice(0, r.at) + '<pinref part="' + r.part + '" gate="' + r.gate + '" pin="EDIT_FLOW_MUTATION"/>' + text.slice(r.at + r.len) : null;
  }
  if (name === "saved-sch-pin-electrical") {
    // Damage a pin written with a direction of its own where there is one: a pin the writer wrote
    // passive on purpose (a power pin off the net named after it) may already differ from the source.
    const m = /<pin [^>]*direction="(?!sup"|pas")([^"]*)"/.exec(text) || /<pin [^>]*direction="(?!sup")([^"]*)"/.exec(text);
    if (!m) return null;
    const alt = m[1] === "pas" ? "out" : "pas";
    const at = m.index + m[0].indexOf('direction="' + m[1] + '"') + 11;
    return text.slice(0, at) + alt + text.slice(at + m[1].length);
  }
  if (name === "saved-sch-drop-wire") {
    const nets = text.indexOf("<nets>");
    if (nets < 0) return null;
    const w = text.indexOf("<wire ", nets);
    if (w < 0) return null;
    return text.slice(0, w) + text.slice(text.indexOf("/>", w) + 2);
  }
  if (name === "saved-sch-ref-change") {
    const m = /<part name="([^"]+)"[^>]*deviceset="(?!.*-supply")[^"]+"/.exec(text);
    if (!m) return null;
    const esc = m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return text
      .replace(new RegExp('(<part name=")' + esc + '(")'), '$1EDIT_FLOW_MUTATION$2')
      .replace(new RegExp('(<instance part=")' + esc + '(")', "g"), '$1EDIT_FLOW_MUTATION$2')
      .replace(new RegExp('(<pinref part=")' + esc + '(")', "g"), '$1EDIT_FLOW_MUTATION$2');
  }
  return null;
}

function applySchMutation(name, schFiles) {
  if (!name || !schFiles.length) return false;
  for (const f of schFiles) {
    if (/\.schdoc$/i.test(f.name)) {
      const bin = altiumSchMutation(name, f.bytes);
      if (bin) { f.bytes = new Uint8Array(bin); return true; }
    } else if (/\.kicad_sch$/i.test(f.name)) {
      const txt = kicadSchMutation(name, new TextDecoder().decode(f.bytes));
      if (txt) { f.bytes = new TextEncoder().encode(txt); return true; }
    } else if (/\.sch$/i.test(f.name)) {
      const txt = eagleSchMutation(name, new TextDecoder().decode(f.bytes));
      if (txt) { f.bytes = new TextEncoder().encode(txt); return true; }
    }
  }
  return false;
}

function schCompareChecks(prefix, want, got, touchedRefs, opts = {}) {
  const cmp = S.compareSchematics(want, got, {...opts, touchedRefs});
  const strip = list => list.filter(item => {
    const ref = String(item).split(/[:.#]/)[0].toUpperCase();
    return !touchedRefs.has(ref);
  });
  const missingC = strip(cmp.components.missing), extraC = strip(cmp.components.extra), wrongV = strip(cmp.components.wrongValue);
  const wrongPos = strip(cmp.pins.wrongPos);
  const pinErrs = [
    ...cmp.pins.missing.map(p => "missing pin " + p),
    ...cmp.pins.extra.map(p => "extra pin " + p),
    ...cmp.pins.wrongName.map(p => "pin name " + p),
    ...cmp.pins.wrongElectrical.map(p => "pin electrical " + p),
    ...cmp.pins.wrongSwapGroup.map(p => "pin swapGroup " + p),
    ...cmp.pins.wrongHidden.map(p => "pin hidden " + p),
    ...wrongPos.map(p => "pin pos " + p),
  ];
  const compErrs = [
    ...cmp.components.duplicate.map(c => "duplicate " + c),
    ...missingC.map(c => "missing " + c),
    ...extraC.map(c => "extra " + c),
    ...wrongV.map(c => "value " + c),
  ];
  const netErrs = [
    ...cmp.nets.missing.map(n => "missing net " + n),
    ...cmp.nets.extra.map(n => "extra net " + n),
  ];
  return [
    check(prefix + ".components", !compErrs.length, {
      matched:cmp.components.matched, missing:missingC.length, extra:extraC.length, wrongValue:wrongV.length, duplicate:cmp.components.duplicate.length,
    }, compErrs),
    check(prefix + ".pins", !pinErrs.length, {
      compared:cmp.pins.compared, missing:cmp.pins.missing.length, extra:cmp.pins.extra.length,
      wrongName:cmp.pins.wrongName.length, wrongElectrical:cmp.pins.wrongElectrical.length,
      wrongSwapGroup:cmp.pins.wrongSwapGroup.length, wrongHidden:cmp.pins.wrongHidden.length, wrongPos:wrongPos.length,
    }, pinErrs),
    check(prefix + ".power", !cmp.power.wrongDirection.length, {compared:cmp.power.compared, wrongDirection:cmp.power.wrongDirection.length},
      cmp.power.wrongDirection.map(p => "power direction " + p)),
    check(prefix + ".nets", !netErrs.length, {
      groups:cmp.nets.groups, savedGroups:cmp.nets.savedGroups, missing:cmp.nets.missing.length, extra:cmp.nets.extra.length,
    }, netErrs),
  ];
}

// ------------------------------------------------------------------ checkpoint
function run() {
  const results = [], stage = request.stage;
  const touched = {refs:new Set((request.touched?.refs || []).map(r => r.toUpperCase())), nets:new Set(request.touched?.nets || []), moved:request.touched?.moved || [],
    unlocked:new Set((request.touched?.unlocked || []).map(r => r.toUpperCase())), locked:new Set((request.touched?.locked || []).map(r => r.toUpperCase())),
    schRefs:new Set((request.touched?.schRefs || []).map(r => r.toUpperCase()))};
  const original = request.original ? {name:request.original.name, bytes:bytesOf(request.original.path)} : null;
  const before = original ? stageOf(stage + ".original-read", () => P.oracleBoard(original), results) : null;
  const origSchFiles = (request.originalSch || []).map(f => ({name:f.name, bytes:bytesOf(f.path)}));
  const beforeSch = origSchFiles.length ? stageOf(stage + ".sch-original-read", () => readSchFiles(origSchFiles), results) : null;
  const model = stageOf(stage + ".native-open", () => nativeModel(request.native), results);
  const modelSch = model && origSchFiles.length ? stageOf(stage + ".sch-native-open", () => S.readWaffleSch(model), results) : null;
  let mutationApplied = null;
  for (const entry of request.saved) {
    const prefix = stage + "." + entry.target, refusal = request.refuse?.[entry.target];
    if (entry.error != null || refusal) {
      // "Lossless or ask": an edit the format cannot hold is refused in the writer's own words, and nothing is written.
      // Any other error (a crash, a lost process, a refusal for a reason not expected here) is a failed save.
      const written = entry.written || [], named = refusal && entry.error != null && new RegExp(refusal, "i").test(entry.error);
      if (named) results.push(check(prefix + ".refused", !written.length && !entry.files?.length,
        {reason:String(entry.error).slice(0, 200), written:written.length}, written.map(name => "wrote " + name)));
      else if (refusal) results.push(check(prefix + ".refused", false, {expected:refusal, reason:String(entry.error ?? "the save succeeded").slice(0, 200)}));
      else results.push(check(prefix + ".saved", false, {error:String(entry.error).slice(0, 300)}));
      continue;
    }

    const savedSchFiles = entry.files.filter(f => SCH.test(f.name)).map(f => ({name:f.name, bytes:bytesOf(f.path)}));
    if (request.mutation && savedSchFiles.length && /^saved-sch-/.test(request.mutation)) {
      mutationApplied = applySchMutation(request.mutation, savedSchFiles) || mutationApplied === true;
    }
    if (savedSchFiles.length && origSchFiles.length) {
      const afterSch = stageOf(prefix + ".sch.oracle-read", () => readSchFiles(savedSchFiles), results);
      if (afterSch) {
        results.push(check(prefix + ".sch.structure", !afterSch.issues.length, {issues:afterSch.issues.length}, afterSch.issues));
        const sameFormatSch = beforeSch && beforeSch.format === afterSch.format;
        if (sameFormatSch) stageOf(prefix + ".sch.untouched", () => results.push(...schCompareChecks(prefix + ".sch.untouched", beforeSch, afterSch, touched.schRefs, {
          checkHidden:afterSch.format !== "eagle-sch",
          allowSheetOffset:afterSch.format === "kicad-sch",
        })), results);
        if (modelSch) stageOf(prefix + ".sch.model", () => results.push(...schCompareChecks(prefix + ".sch.model", modelSch, afterSch, new Set(), {
          checkHidden:afterSch.format !== "eagle-sch",
          allowSheetOffset:afterSch.format === "kicad-sch",
        })), results);
      }
    }

    if (!original || request.boardless) {
      if (!savedSchFiles.length) results.push(check(prefix + ".saved", false, {error:"the save wrote no schematic file", files:entry.files.map(f => f.name)}));
      else results.push(check(prefix + ".saved", true, {file:savedSchFiles[0].name, bytes:savedSchFiles[0].bytes.length}));
      continue;
    }

    const file = entry.files.find(f => BOARD.test(f.name));
    if (!file) { results.push(check(prefix + ".saved", false, {error:"the save wrote no board file", files:entry.files.map(f => f.name)})); continue; }
    const saved = {name:file.name, bytes:bytesOf(file.path)};
    if (request.mutation && !/^saved-sch-/.test(request.mutation)) {
      const text = (/\.kicad_pcb$/i.test(saved.name) ? MUTATIONS : /\.brd$/i.test(saved.name) ? EAGLE_MUTATIONS : {})[request.mutation]?.(new TextDecoder().decode(saved.bytes));
      const binary = !text && /\.pcbdoc$/i.test(saved.name) ? altiumMutation(request.mutation, saved.bytes, touched) : null;
      mutationApplied = !!text || !!binary || mutationApplied === true;
      if (text) saved.bytes = new TextEncoder().encode(text);
      if (binary) saved.bytes = new Uint8Array(binary);
    }
    results.push(check(prefix + ".saved", true, {file:saved.name, bytes:saved.bytes.length}));
    const after = stageOf(prefix + ".oracle-read", () => P.oracleBoard(saved), results);
    if (!after) continue;
    const sameFormat = before && before.kicad === after.kicad && !!before.eagle === !!after.eagle;
    if (sameFormat) stageOf(prefix + ".untouched", () => results.push(...untouchedChecks(prefix + ".untouched", before, after, touched)), results);
    if (sameFormat && before.kicad) stageOf(prefix + ".untouched.locks", () => results.push(...lockChecks(prefix, original, saved, touched)), results);
    if (model && /\.kicad_pcb$/i.test(saved.name)) stageOf(prefix + ".locks", () => results.push(...modelLocks(prefix, model, saved)), results);
    if (entry.target === "altium-source-copy" && !touched.refs.size && !touched.nets.size && !touched.moved.length) {
      const same = saved.bytes.length === original.bytes.length && saved.bytes.every((b, i) => b === original.bytes[i]);
      results.push(check(prefix + ".bytes", same, {original:original.bytes.length, saved:saved.bytes.length}));
    }
    if (model) stageOf(prefix + ".model", () => {
      // KiCad has no free pads: its writer wraps each one in a footprint of its own, which is not a component.
      const refs = new Set(P.boardOf(model).items.filter(i => i.kind === "part").map(i => String(i.ref).toUpperCase()));
      const wrappers = after.copper.parts.filter(p => !refs.has(p.ref.toUpperCase()));
      if (!sameFormat && wrappers.length && wrappers.length === P.boardOf(model).items.filter(i => i.kind === "pad").length) {
        after.copper.parts = after.copper.parts.filter(p => refs.has(p.ref.toUpperCase()));
        const wrapped = new Set(wrappers.map(p => p.ref.toUpperCase()));
        for (const pins of after.nets.values()) for (const pin of [...pins]) if (wrapped.has(pin.slice(0, pin.lastIndexOf(".")).toUpperCase())) pins.delete(pin);
        results.push(check(prefix + ".free-pads-wrapped", true, {footprints:wrappers.length}, [], false));
      }
      const rows = [];
      try { P.sourceChecks(after, model, request.fixture.id, rows); }
      // A format with no pour for a netted copper region writes it as a zone: the count is its own, not a loss.
      finally { for (const r of rows) results.push({...r, id:prefix + r.id.slice("model".length), gating:r.gating && (sameFormat || r.id !== "model.pours")}); }
    }, results);
    if (model) stageOf(prefix + ".identities", () => results.push(...identityChecks(prefix, after, model)), results);
    if (model && after.eagle) stageOf(prefix + ".locks", () => results.push(...eagleLockChecks(prefix, after, model)), results);
    if (model && entry.target === "altium-source-copy") stageOf(prefix + ".locks", () => results.push(altiumLockChecks(prefix, after, model)), results);
    if (model && request.outputs !== false) stageOf(prefix + ".outputs", () => results.push(...outputChecks(prefix, model, saved, sameFormat)), results);
  }
  return {id:request.fixture.id, stage, results, mutation:request.mutation || null, mutationApplied};
}
// A survey reads only the original: what its source fixes in place, which the importer does not carry.
fs.writeFileSync(request.out, JSON.stringify(request.survey
  ? {fixed:P.oracleBoard({name:request.original.name, bytes:bytesOf(request.original.path)}).fixed} : run()));
