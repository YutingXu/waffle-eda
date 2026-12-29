"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (typeof require === "function") {
  if (!globalThis.Waffle) require("../../kernel/model/model.js");
  if (!globalThis.WaffleSpatial) require("../../kernel/model/spatial.js");
  if (!globalThis.WafflePCBAppearance) require("../pcb-editing/pcb-appearance.js");
  if (!globalThis.WaffleStackup) require("./stackup.js");
}
// Via stacks (padstacks) and via templates.
//
// A via keeps its legacy fields {kind:"via", x, y, diameter, drill, fromLayer?,
// toLayer?, net, layer:"Multi"}. Every field below is optional, so a via with
// none of them behaves exactly as before:
//   stackMode  "simple" | "tmb" | "full"   (Altium: Simple / Top-Middle-Bottom / Full Stack)
//   padStack   tmb:  {Top:{diameter,shape?}, Mid:{...}, Bottom:{...}}  Top/Bottom are the
//                    first and last copper layers of the via's span, Mid every layer between.
//              full: {"<copper key>":{diameter,shape?}, ...}           keyed by Top, Inner n, Bottom.
//              A row of diameter 0 is a layer without a land; a missing row falls back to
//              via.diameter. Editors keep via.diameter equal to the largest pad, so readers
//              that ignore the stack stay conservative.
//   shape      "round" (default) | "rect" | "octagon" for the simple stack.
//   tent       {top:boolean|null, bottom:boolean|null}  true covers the via with solder mask,
//              false opens it, null follows the fabrication output's "Tent vias" setting.
//   maskExpansion  number (mm), overrides the Solder Mask Expansion rule (as for pads).
//   ipc4761    "none" | "I" | "II" | "III" | "IV" | "V" | "VI" | "VII"
//   ipcSides   "top" | "bottom" | "both" for the one/two-sided types (I-a / I-b ...).
//   viaInPad   boolean
//   microvia   boolean (laser-drilled single-dielectric via); undefined = auto-detect.
//   backdrill  {from:"top"|"bottom", toLayer:"<copper key>", stubMax:mm, diameter:mm}
//              toLayer is the deepest layer that must stay connected; the copper
//              layers beyond it on the drilled side are cut off the barrel.
//   template   id of the via template the via was made from.
//
// HDI build-up (optional): doc.hdi = {version:1, top, bottom, anyLayer?, skip?, stacking?, microvia?}
// drives WaffleViaStack.hdi: lamination stages, span validity, the build-up's drill pairs, the
// router's via choice (stacked microvia chains), the Layer Pairs / HDI Vias DRC and fab notes.
//
// Templates live on the board (doc.viaTemplates) or the project (project.viaTemplates):
//   {version:1, list:[template...], defaults:{via:id|null, diffPair:id|null, netClasses:{Class:id}}}
// A template holds the stack fields above plus {id, name, comment?}.
globalThis.WaffleViaStack = (() => {
  const EPS = 1e-9, MICRO_DRILL = 0.15, {BACKDRILL_OVERSIZE, backdrillOn} = WaffleLayers;
  const plain = o => o !== null && typeof o === "object" && !Array.isArray(o);
  const finite = v => typeof v === "number" && Number.isFinite(v);
  const round = v => Math.round(v * 1e6) / 1e6 + 0;
  const MODES = [["simple", "Simple"], ["tmb", "Top-Middle-Bottom"], ["full", "Full stack"]];
  const SHAPES = [["round", "Round"], ["rect", "Square"], ["octagon", "Octagonal"]];
  // IPC-4761 via protection types. covered: solder mask (or dry film) over the
  // hole on the applied side(s); sided: has -a (one side) and -b (both) forms.
  const IPC = {
    none: {id:"none", label:"None", sided:false},
    I:   {id:"I",   label:"Type I · Tented",               sided:true, covered:true},
    II:  {id:"II",  label:"Type II · Tented and covered",  sided:true, covered:true, coating:true},
    III: {id:"III", label:"Type III · Plugged",            sided:true, plugged:true},
    IV:  {id:"IV",  label:"Type IV · Plugged and covered", sided:true, plugged:true, covered:true},
    V:   {id:"V",   label:"Type V · Filled",               sided:false, filled:true},
    VI:  {id:"VI",  label:"Type VI · Filled and covered",  sided:true, filled:true, covered:true},
    VII: {id:"VII", label:"Type VII · Filled and capped",  sided:false, filled:true, capped:true, viaInPad:true}
  };
  const IPC_IDS = Object.keys(IPC);
  const ipcOf = v => IPC[v?.ipc4761] || IPC.none;

  // ---------------------------------------------------------------- layers
  const copperIndex = key => WaffleLayers.index(key);
  const isCopper = k => copperIndex(k) >= 0;
  const byIndex = (a, b) => copperIndex(a) - copperIndex(b);
  // Keep the legacy default for incomplete via edits. Physical consumers use
  // the strict span against the actual layer stack.
  function spanOf(via) {
    const indices = WaffleLayers.copperSpan(via);
    if (!indices || via?.fromLayer == null && via?.toLayer == null) return ["Top", "Bottom"];
    return indices[0] === copperIndex(via.fromLayer) ? [via.fromLayer, via.toLayer] : [via.toLayer, via.fromLayer];
  }
  const inSpan = (via, layer) => {
    const i = copperIndex(layer), [a,b] = WaffleLayers.copperSpan(via) || [0,127];
    return a <= i && i <= b;
  };
  // Copper keys of a board: WaffleStackup when available, else what the via names.
  function keysOf(source, via, defs) {
    if (Array.isArray(source)) return source.filter(isCopper).sort(byIndex);
    if (source?.kind === "pcb" && globalThis.WaffleStackup) {
      try {return WaffleStackup.copperLayers(source, defs);} catch {/* fall through */}
    }
    if (source?.layers && Array.isArray(source.layers)) {
      const keys = source.layers.filter(l => l.key && isCopper(l.key)).map(l => l.key);
      if (keys.length >= 2) return keys;
    }
    const set = new Set(["Top", "Bottom"]);
    for (const k of [via?.fromLayer, via?.toLayer, ...backdrillsOf(via).map(b => b.toLayer), ...Object.keys(via?.padStack || {})]) if (isCopper(k)) set.add(k);
    return [...set].sort(byIndex);
  }
  const layersIn = (via, keys) => keys.filter(k => inSpan(via, k));

  // Normalize single-side ({from:"top"|"bottom", toLayer, stubMax?, diameter?})
  // or dual-side ({top:{toLayer, stubMax?, diameter?}, bottom:{...}} / array)
  // backdrill specs into 0, 1 or 2 canonical entries [{side, toLayer, stubMax?, diameter?}].
  const backdrillsOf = via => globalThis.Waffle.backdrillsOf(via);
  const defaultBackdrillStop = (keys, side) => {
    const k = Array.isArray(keys) && keys.length ? keys : ["Top", "Bottom"];
    return side === "bottom" ? (k[Math.max(0, k.length - 2)] || k[0]) : (k[Math.min(1, k.length - 1)] || k[0]);
  };
  // Set or clear one backdrill side ("top" | "bottom") on a via while keeping
  // single-side records in the compact legacy {from, toLayer, ...} form and
  // dual-side records in {top:{...}, bottom:{...}}.
  const setBackdrillSide = (via, side, spec) => globalThis.Waffle.setBackdrillSide(via, side, spec);
  function patchBackdrillSide(via, side, patch, fallbackStop) {
    side = side === "bottom" ? "bottom" : "top";
    const cur = backdrillsOf(via).find(b => b.side === side) || {toLayer:fallbackStop, stubMax:0.2};
    const next = {toLayer:cur.toLayer || fallbackStop, stubMax:cur.stubMax ?? 0.2, ...(cur.diameter != null ? {diameter:cur.diameter} : {}), ...patch};
    if (next.diameter == null) delete next.diameter;
    return setBackdrillSide(via, side, next);
  }

  // ---------------------------------------------------------------- pads per layer
  const modeOf = via => via?.stackMode === "tmb" || via?.stackMode === "full" ? via.stackMode : "simple";
  function rowKey(via, layer) {
    const mode = modeOf(via);
    if (mode === "simple") return null;
    if (mode === "full") return layer;
    const [a, b] = spanOf(via);
    return layer === a ? "Top" : layer === b ? "Bottom" : "Mid";
  }
  // Layers cut off the barrel by any back-drill: the copper beyond toLayer on the drilled side.
  function backdrilled(via, layer) {
    return !!backdrillOn(via, layer);
  }
  // {diameter, shape} a pad stack row states; a missing row is the via's own land.
  function rowLand(via, key) {
    const row = key ? via.padStack?.[key] : null;
    return {diameter:finite(row?.diameter) && row.diameter >= 0 ? row.diameter : via.diameter || 0, shape:row?.shape || via.shape || "round"};
  }
  // {diameter, shape} of the via land on a copper layer; diameter 0 when the land is
  // removed, or the layer is outside the span or cut off by a back-drill.
  function padOn(via, layer) {
    return !inSpan(via, layer) || backdrilled(via, layer) ? {diameter:0, shape:"round"} : rowLand(via, rowKey(via, layer));
  }
  const diameterOn = (via, layer) => padOn(via, layer).diameter;
  // Smallest and largest land across the span (for ring checks and extents).
  function extremes(via, keys) {
    const list = layersIn(via, keys || keysOf(null, via)).map(k => diameterOn(via, k)).filter(d => d > 0);
    if (!list.length) return {min:via.diameter || 0, max:via.diameter || 0};
    return {min:Math.min(...list), max:Math.max(...list)};
  }
  const minDiameter = (via, keys) => extremes(via, keys).min;
  // A display copy of a via for one active layer (canvas). Simple vias are returned as is.
  function display(via, layer) {
    if (modeOf(via) === "simple" || !isCopper(layer)) return via;
    const p = padOn(via, layer);
    return {...globalThis.WafflePackedBoard.plain(via), ...(p.diameter > 0 ? {diameter:p.diameter, shape:p.shape} : {diameter:Math.max(via.drill || 0, 1e-6) + 1e-6})};
  }
  // Rewrites via.diameter as the largest land and drops rows outside the mode.
  function sync(via, keys) {
    const mode = modeOf(via);
    if (mode === "simple") {delete via.padStack; if (via.stackMode) delete via.stackMode; return via;}
    const allowed = mode === "tmb" ? ["Top", "Mid", "Bottom"] : layersIn(via, keys || keysOf(null, via));
    const out = {};
    for (const k of allowed) {
      const row = via.padStack?.[k];
      out[k] = {diameter:round(rowLand(via, k).diameter)};
      if (row?.shape && row.shape !== "round") out[k].shape = row.shape;
    }
    via.padStack = out;
    const ds = Object.values(out).map(r => r.diameter).filter(d => d > 0);
    if (ds.length) via.diameter = round(Math.max(...ds));
    return via;
  }
  // Switch stack mode, seeding new rows from the current lands. Mid takes the first middle layer with a land.
  function setMode(via, mode, keys) {
    keys = keys || keysOf(null, via);
    const before = {...via, padStack:via.padStack ? JSON.parse(JSON.stringify(via.padStack)) : undefined};
    via.stackMode = mode;
    if (mode === "simple") {via.diameter = extremes(before, keys).max || via.diameter; return sync(via, keys);}
    const span = layersIn(via, keys), rows = {};
    const land = k => rowLand(before, rowKey(before, k));
    const seed = k => {const {diameter, shape} = land(k); return {diameter, ...(shape !== "round" ? {shape} : {})};};
    if (mode === "tmb") {
      rows.Top = seed(span[0]); rows.Bottom = seed(span.at(-1));
      const mid = span.slice(1, -1);
      rows.Mid = mid.length ? seed(mid.find(k => land(k).diameter > 0) ?? mid[0]) : {diameter:via.diameter};
    } else for (const k of span) rows[k] = seed(k);
    via.padStack = rows;
    return sync(via, keys);
  }

  // ---------------------------------------------------------------- solder mask
  function ipcCode(via) {
    const t = ipcOf(via);
    if (t.id === "none") return "None";
    if (!t.sided) return t.id;
    return t.id + ((via.ipcSides || "both") === "both" ? "b" : "a");
  }
  function ipcApplies(via, side) {
    const t = ipcOf(via);
    if (!t.sided) return t.id !== "none";
    const s = via.ipcSides || "both";
    return s === "both" || s === side;
  }
  // Whether the via is covered on one side: true, false or null (follow the
  // output's default tenting).
  function covered(via, side) {
    const t = ipcOf(via), explicit = via?.tent?.[side];
    if (t.covered && ipcApplies(via, side)) return true;
    if (t.id !== "none") return explicit === true ? true : false;
    return typeof explicit === "boolean" ? explicit : null;
  }
  // maskOpening(via, "top"|"bottom", rulesOrOptions) ->
  //   {side, open:true|false|null, diameter, expansion, source}
  // The third argument is a number (expansion in mm), a rule set, or
  // {expansion?, rules?, board?, project?, tentDefault?}. open:null means the
  // via follows the output default; tentDefault resolves it.
  function maskOpening(via, side, opt) {
    side = side === "bottom" ? "bottom" : "top";
    const o = finite(opt) ? {expansion:opt} : plain(opt) && opt.format === "atrium-rules" ? {rules:opt} : opt || {};
    const [a, b] = spanOf(via), outer = side === "top" ? a : b, reaches = outer === (side === "top" ? "Top" : "Bottom");
    // A back-drilled side has no land; the mask clears the back-drill hole on that side instead.
    const back = reaches && backdrilled(via, outer) ? drillSpans(via).find(s => s.role === "backdrill" && s.side === side) : null;
    const land = !reaches ? 0 : back ? back.drill : diameterOn(via, outer);
    if (!land) return {side, open:false, diameter:0, land:0, expansion:0, source:"inner"};
    let c = covered(via, side), source = back ? "backdrill" : ipcOf(via).id !== "none" ? "ipc" : typeof via?.tent?.[side] === "boolean" ? "tent" : "default";
    if (back && c !== true) c = false;
    if (c === null && typeof o.tentDefault === "boolean") c = o.tentDefault;
    let expansion = finite(via.maskExpansion) ? via.maskExpansion : finite(o.expansion) ? o.expansion : null;
    if (expansion == null && (o.rules || o.board) && globalThis.WaffleRules) {
      try {expansion = WaffleRules.expansion(o.board || {kind:"pcb", items:[]}, "solder", via, {rules:o.rules, project:o.project, layer:side === "top" ? "Top" : "Bottom"});}
      catch {expansion = null;}
    }
    if (expansion == null) expansion = 0.1016;
    const open = c === null ? null : !c;
    return {side, open, diameter:open === false ? 0 : round(Math.max(0, land + 2 * expansion)), land, expansion, source};
  }
  // What a via's construction means downstream.
  function implications(via) {
    const t = ipcOf(via), top = maskOpening(via, "top", 0), bottom = maskOpening(via, "bottom", 0);
    const mask = o => o.open === null ? "output default" : o.open ? "open" : "covered";
    return {ipc:t.id, code:ipcCode(via), label:t.label, maskTop:mask(top), maskBottom:mask(bottom),
      paste:"none (via-in-pad lands take paste from the pad)", fill:t.filled ? "filled" : t.plugged ? "plugged" : "open",
      capped:!!t.capped, viaInPadOk:!!t.viaInPad, fillFile:!!(t.filled || t.plugged),
      x2:"ViaDrill" + (t.id === "none" ? "" : "," + ipcCode(via))};
  }

  // ---------------------------------------------------------------- drilling
  function spanKind(a, b, keys) {
    const top = keys[0] || "Top", bottom = keys.at(-1) || "Bottom";
    return a === top && b === bottom ? "through" : a === top || b === bottom ? "blind" : "buried";
  }
  function isMicrovia(via, keys) {
    if (via?.microvia === false) return false;
    const [a, b] = spanOf(via), i = keys.indexOf(a), j = keys.indexOf(b);
    const kind = spanKind(a, b, keys);
    if (via?.microvia === true) return kind !== "through";
    return kind !== "through" && i >= 0 && j === i + 1 && via.drill > 0 && via.drill <= MICRO_DRILL + EPS;
  }
  // Drill operations for one via, top to bottom:
  //   {role:"plated", from, to, kind:"through"|"blind"|"buried"|"microvia", drill, laser}
  //   {role:"backdrill", side, from, to, stopLayer, drill, stubMax}  (from/to: copper layers removed)
  function drillSpans(via, source, defs) {
    const keys = keysOf(source, via, defs), [a, b] = spanOf(via), micro = isMicrovia(via, keys);
    const out = [{role:"plated", from:a, to:b, kind:micro ? "microvia" : spanKind(a, b, keys), drill:via.drill || 0, laser:micro, plated:true}];
    const inLayers = layersIn(via, keys);
    for (const bd of backdrillsOf(via)) {
      if (!inSpan(via, bd.toLayer)) continue;
      const stopIdx = copperIndex(bd.toLayer);
      const removed = inLayers.filter(k => bd.side === "bottom" ? copperIndex(k) > stopIdx : copperIndex(k) < stopIdx);
      if (removed.length) out.push({role:"backdrill", side:bd.side, from:removed[0], to:removed.at(-1),
        stopLayer:bd.toLayer, drill:finite(bd.diameter) && bd.diameter > 0 ? bd.diameter : round((via.drill || 0) + BACKDRILL_OVERSIZE),
        stubMax:finite(bd.stubMax) ? bd.stubMax : 0.2, plated:false});
    }
    return out;
  }

  // ---------------------------------------------------------------- physical geometry
  // Z positions from WaffleStackup, top surface = 0. With a via of the board: in the stack of the region it stands in.
  function physical(source, defs, via) {
    const S = globalThis.WaffleStackup, rows = via && source?.kind === "pcb" ? WaffleLayers.stackHere(via, null, source) : null;
    let stack = null;
    try {stack = rows ? {layers:rows} : source?.kind === "pcb" && S ? S.get(source, defs) : source?.layers ? source : null;} catch {stack = null;}
    if (!stack) stack = S.build(["Signal", "Signal"]);
    const depths = S.layerDepths(stack);
    const layers = depths.map(({row, z}) => ({...row, z, t:row.thickness, copper:S.isCopper(row)}));
    const copper = new Map(layers.filter(l => l.copper && l.key).map(l => [l.key, l]));
    return {layers, copper, total:round(depths.at(-1)?.end || 0), keys:[...copper.keys()]};
  }
  // Stop position in bottom-up Z, offset from the near side of the retained copper.
  const backdrillStop = (bd, stop) => bd.side === "top" ? stop[1] + bd.stubMax : stop[0] - bd.stubMax;
  // Shared per-board physical & region lookup so check() / hdiDrc() measure all vias in O(N + V) instead of O(V * N).
  function measureContext(source, defs) {
    const P = physical(source, defs);
    if (source?.kind !== "pcb") return {P, regions:null, byRows:null};
    return {P, regions:WaffleLayers.regionsOf(source), byRows:new Map()};
  }
  // Barrel length, aspect ratio and back-drill depth of a via on a board.
  function measure(via, source, defs, ctx) {
    const isBoard = source?.kind === "pcb", regions = ctx ? ctx.regions : isBoard ? WaffleLayers.regionsOf(source) : null;
    let P;
    if (ctx) {
      const rows = via && isBoard ? WaffleLayers.stackHere(via, null, source, regions) : null;
      if (!rows) P = ctx.P;
      else { P = ctx.byRows.get(rows); if (!P) ctx.byRows.set(rows, P = physical({layers:rows}, defs)); }
    } else P = physical(source, defs, via);
    const here = isBoard ? WaffleLayers.holeLayers(via, null, source, regions) : null;
    const [a, b] = here ? [here[0], here.at(-1)] : spanOf(via), A = P.copper.get(a), B = P.copper.get(b);
    const top = A ? A.z : 0, bottom = B ? B.z + B.t : here ? top : P.total, depth = round(bottom - top);
    // Microvia aspect ratio is dielectric thickness over hole diameter; others use the plated barrel.
    const keys = here ? (ctx ? ctx.P.keys : physical(source, defs).keys) : P.keys, micro = isMicrovia(via, keys), dielectric = A && B ? round(B.z - (A.z + A.t)) : depth;
    // keys: the board's copper layers. here: those the via meets where its board region has not all of its span, or null.
    const out = {keys, here, depth, top, bottom, dielectric, aspect:via.drill > 0 ? round((micro ? dielectric : depth) / via.drill) : Infinity, physical:P, backdrill:null, backdrills:[], effectiveBarrel:depth};
    const bds = drillSpans(via, keys).filter(s => s.role === "backdrill" && (!here || here.some(k => copperIndex(k) >= copperIndex(s.from) && copperIndex(k) <= copperIndex(s.to))));
    let zTopRem = top, zBotRem = bottom;
    for (const bd of bds) {
      const stop = P.copper.get(bd.stopLayer);
      if (!stop) continue;
      // The tool stops stubMax short of the stop layer's far face, measured from the drilled side.
      const end = -backdrillStop(bd, [-stop.z - stop.t, -stop.z]);
      const start = bd.side === "top" ? top : bottom;
      const last = P.copper.get(bd.side === "top" ? bd.to : bd.from);
      // The layer next to the stop layer must be cut through.
      const cut = last ? (bd.side === "top" ? last.z + last.t <= end + EPS : last.z >= end - EPS) : true;
      const entry = {...bd, start, end:round(end), depth:round(Math.abs(end - start)), stub:bd.stubMax, severs:cut};
      out.backdrills.push(entry);
      if (bd.side === "top") zTopRem = Math.max(zTopRem, entry.end);
      else zBotRem = Math.min(zBotRem, entry.end);
    }
    out.backdrill = out.backdrills[0] || null;
    out.effectiveBarrel = round(Math.max(0, zBotRem - zTopRem));
    return out;
  }

  // ---------------------------------------------------------------- validation
  // The smallest annular ring a rule asks of the via (it may follow the via's net), or null: the only part of
  // validate that reads the via's net.
  function ringRule(via, source, opt = {}) {
    const board = opt.board || (source?.kind === "pcb" ? source : null);
    if (!globalThis.WaffleRules || !(opt.rules || board)) return null;
    try {return WaffleRules.query(board || {kind:"pcb", items:[]}, "annularRing", {net:via.net || "", layer:"Multi"}, {rules:opt.rules, project:opt.project})?.min ?? null;} catch {return null;}
  }
  // validate(via, boardOrStack, {rules?, board?, project?, defs?, profile?, annularRing?, maxAspect?})
  //  -> {ok, messages:[{level:"error"|"warning"|"info", code, text, layer?}], rings, aspect, depth}
  function validate(via, source, opt = {}) {
    const board = opt.board || (source?.kind === "pcb" ? source : null), msgs = [];
    const say = (level, code, text, layer) => msgs.push(Waffle.units.record({level, code, text, ...(layer ? {layer} : {})}, "text"));
    const M = measure(via, source, opt.defs, opt._ctx), {keys} = M, span = layersIn(via, keys), [a, b] = spanOf(via);
    const profile = opt.profile || (globalThis.WaffleFabProfiles ? WaffleFabProfiles.ofBoard(board) : board?.fabProfile) || null, drill = via.drill || 0;
    if (!(drill > 0)) say("error", "drill", "The via has no drill size.");
    const missing = [via.fromLayer, via.toLayer].filter(k => k != null && !keys.includes(k));
    for (const k of missing) say("error", "span", "Layer " + k + " is not in the layer stack.");
    let ringMin = finite(opt.annularRing) ? opt.annularRing : null;
    if (ringMin == null) ringMin = ringRule(via, source, opt);
    if (ringMin == null && finite(profile?.annularRing)) ringMin = profile.annularRing;
    const rings = [], least = globalThis.WaffleRules?.kit?.judgement(board).least ?? (v => v);
    for (const k of M.here ?? span) {
      const d = diameterOn(via, k);
      if (!d) {if (backdrilled(via, k)) rings.push({layer:k, ring:null, removed:true}); continue;}
      const ring = round((d - drill) / 2);
      rings.push({layer:k, ring, diameter:d});
      if (d <= drill + EPS) say("error", "land", ["The land on " + k + " (", d, ") is not larger than the drill (", drill, ")."], k);
      else if (ringMin != null && ring + EPS < least(ringMin, EPS)) say("error", "ring", ["Annular ring on " + k + " is ", ring, ", below the ", ringMin, " minimum."], k);
    }
    const micro = isMicrovia(via, keys), kind = spanKind(a, b, keys);
    const maxAspect = micro ? (finite(opt.microviaAspect) ? opt.microviaAspect : finite(profile?.microviaAspect) ? profile.microviaAspect : 1)
      : finite(opt.maxAspect) ? opt.maxAspect : finite(profile?.maxAspect) ? profile.maxAspect : 10;
    if (drill > 0 && !missing.length && M.aspect > maxAspect + EPS) say("error", "aspect", ["Aspect ratio " + M.aspect.toFixed(2) + ":1 (", M.depth, " / ", drill, ") exceeds " + maxAspect + ":1" + (micro ? " for a microvia." : ".")]);
    if (micro) {
      const i = keys.indexOf(a), j = keys.indexOf(b);
      if (!missing.length && j !== i + 1) say("error", "microvia-span", "A microvia must span one dielectric (adjacent copper layers); this one spans " + (j - i) + ".");
      if (drill > MICRO_DRILL + EPS) say("warning", "microvia-drill", ["Laser microvias are usually ", MICRO_DRILL, " or smaller; this drill is ", drill, "."]);
      if (profile && !profile.microvia) say("error", "capability", (profile.name || "The fab profile") + " does not offer microvias.");
    } else if (kind !== "through" && profile && !profile[kind]) say("error", "capability", (profile.name || "The fab profile") + " does not offer " + kind + " vias.");
    if (profile) {
      if (finite(profile.viaDrill) && drill + EPS < profile.viaDrill && !micro) say("error", "capability", ["Drill ", drill, " is below the profile minimum ", profile.viaDrill, "."]);
      if (finite(profile.microviaDrill) && micro && drill + EPS < profile.microviaDrill) say("error", "capability", ["Microvia drill ", drill, " is below the profile minimum ", profile.microviaDrill, "."]);
    }
    const t = ipcOf(via);
    if (t.covered && ipcApplies(via, "top") && via.tent?.top === false || t.covered && ipcApplies(via, "bottom") && via.tent?.bottom === false)
      say("warning", "tent", t.label + " covers the via; the open-mask setting is ignored on the covered side.");
    if (via.viaInPad) {
      if (!t.viaInPad) say("warning", "via-in-pad", "Via-in-pad should be filled and capped (IPC-4761 Type VII) so solder does not wick into the hole.");
      if (profile && !profile.viaInPad) say("error", "capability", (profile.name || "The fab profile") + " does not offer via-in-pad.");
    }
    if (t.sided && t.covered && drill > 0.5 + EPS) say("warning", "tent-size", ["Tenting holes above ", .5, " is unreliable; consider plugging or filling."]);
    const rawBds = [];
    if (via?.backdrill != null) {
      const bd = via.backdrill;
      if (Array.isArray(bd)) {
        for (const e of bd) {
          if (plain(e)) rawBds.push({side:(e.side ?? e.from) === "bottom" ? "bottom" : "top", toLayer:e.toLayer, stubMax:e.stubMax, diameter:e.diameter});
          else say("error", "backdrill", "Malformed back-drill entry.");
        }
      } else if (plain(bd)) {
        if (bd.top !== undefined || bd.bottom !== undefined) {
          for (const s of ["top", "bottom"]) {
            if (bd[s] === undefined) continue;
            if (plain(bd[s])) rawBds.push({side:s, toLayer:bd[s].toLayer, stubMax:bd[s].stubMax, diameter:bd[s].diameter});
            else say("error", "backdrill", "Malformed " + s + " back-drill entry.");
          }
        } else {
          rawBds.push({side:bd.from === "bottom" ? "bottom" : "top", toLayer:bd.toLayer, stubMax:bd.stubMax, diameter:bd.diameter});
        }
      } else {
        say("error", "backdrill", "Malformed back-drill specification.");
      }
    }
    if (rawBds.length) {
      if (profile && profile.backdrill === false) say("error", "capability", (profile.name || "The fab profile") + " does not offer back-drilling.");
      for (const bd of rawBds) {
        const outerOk = bd.side === "bottom" ? b === keys.at(-1) : a === keys[0];
        const mb = M.backdrills.find(x => x.side === bd.side);
        if (!outerOk) say("error", "backdrill", "Back-drilling starts from an outer layer the via reaches; this via does not reach the " + bd.side + ".");
        else if (!isCopper(bd.toLayer) || !span.includes(bd.toLayer)) say("error", "backdrill", "Choose a " + bd.side + " stop layer inside the via span.");
        else if (!mb) say("warning", "backdrill", "The " + bd.side + " stop layer leaves no copper layer to remove.");
        else {
          if (mb.drill + EPS < drill + 0.15) say("warning", "backdrill", ["Back-drill ", mb.drill, " (" + mb.side + ") should be at least ", 0.15, " to ", 0.25, " larger than the via drill (", drill, ")."]);
          if (!mb.severs) say("error", "backdrill", ["A stub limit of ", mb.stubMax, " leaves layer " + (mb.side === "bottom" ? mb.from : mb.to) + " connected; reduce the stub or move the stop layer."]);
          say("info", "backdrill", ["Back-drill from the " + mb.side + " ", mb.depth, " deep, removing " + mb.from + (mb.to !== mb.from ? "–" + mb.to : "") + "; stub ≤ ", mb.stubMax, "."]);
        }
      }
      const bds = backdrillsOf(via);
      if (bds.length === 2) {
        const topBd = bds.find(x => x.side === "top"), botBd = bds.find(x => x.side === "bottom");
        if (topBd && botBd && copperIndex(topBd.toLayer) > copperIndex(botBd.toLayer)) {
          say("error", "backdrill", "Top back-drill stop layer (" + topBd.toLayer + ") cannot be deeper than bottom stop layer (" + botBd.toLayer + ").");
        } else {
          const mt = M.backdrills.find(x => x.side === "top"), mb = M.backdrills.find(x => x.side === "bottom");
          if (mt && mb && mt.end >= mb.end - EPS) {
            say("error", "backdrill", "Top and bottom back-drill bores overlap in depth; adjust stop layers or stub limits.");
          }
        }
      }
    }
    return {ok:!msgs.some(m => m.level === "error"), messages:msgs, rings, aspect:M.aspect, depth:M.depth, maxAspect, microvia:micro, kind:micro ? "microvia" : kind};
  }
  // Board-wide check: validation messages for every via with a stack, a template
  // or a span the profile constrains. Returns DRC-like rows.
  function check(board, defs, opt = {}) {
    const out = [];
    let _ctx = opt._ctx || null;
    for (const v of board?.items || []) {
      if (v.kind !== "via") continue;
      const r = validate(v, board, {...opt, board, defs, _ctx: (_ctx ??= measureContext(board, defs))});
      for (const m of r.messages) if (m.level === "error") out.push({id:v.id, at:[v.x, v.y], code:m.code, text:m.text, layer:m.layer, mode:modeOf(v)});
    }
    return out;
  }

  // ---------------------------------------------------------------- HDI build-up
  // A board may describe its sequential build-up (optional; older readers ignore it):
  //   doc.hdi = {version:1, top, bottom, anyLayer?, skip?, stacking?, microvia?:{diameter, drill, ipc4761}}
  //   top / bottom  build-up layers laminated onto each side of the core, so "2+4+2" on an
  //                 8-layer stack is top 2, bottom 2 (core L3–L6). anyLayer makes every layer
  //                 pair a build-up step (any-layer / ELIC). skip:false refuses skip vias
  //                 (laser vias over two dielectrics). microvia: the laser via the router places.
  // Lamination stage s (0 = core) spans copper L(top−s)…L(core end+s). A plated hole can be
  // drilled at a stage when one of its ends is an outer layer of that stage and the other
  // end lies inside it: both ends outer is a mechanical (through, buried or stage) hole,
  // one dielectric deeper is a laser microvia, two is a skip via, anything deeper needs a
  // controlled-depth drill. A span no stage exposes cannot be built.
  const HDI_IPC = new Set(["V", "VI", "VII"]);
  const int0 = v => Number.isInteger(v) && v >= 0 ? v : 0;
  function cleanHdi(raw) {
    if (!plain(raw)) return null;
    const out = {version:1, top:Math.min(int0(raw.top), 63), bottom:Math.min(int0(raw.bottom), 63)};
    if (raw.anyLayer) out.anyLayer = true;
    if (raw.skip === false) out.skip = false;
    if (raw.stacking === "staggered") out.stacking = "staggered";
    const mv = plain(raw.microvia) ? raw.microvia : null;
    if (mv) {
      const m = {};
      if (finite(mv.diameter) && mv.diameter > 0 && mv.diameter < 10) m.diameter = round(mv.diameter);
      if (finite(mv.drill) && mv.drill > 0 && mv.drill < 10) m.drill = round(mv.drill);
      if (IPC[mv.ipc4761]) m.ipc4761 = mv.ipc4761;
      if (Object.keys(m).length) out.microvia = m;
    }
    return out.top || out.bottom || out.anyLayer ? out : null;
  }
  // The build-up of a board, resolved against its copper layers (null: no build-up).
  function hdiConfig(doc, defs, keys) {
    const raw = cleanHdi(doc?.hdi);
    if (!raw) return null;
    keys = keys || keysOf(doc, null, defs);
    const n = keys.length, room = Math.max(0, n - 2);
    let top = raw.top, bottom = raw.bottom;
    if (raw.anyLayer) {top = Math.floor(room / 2); bottom = room - top;}
    top = Math.min(top, room); bottom = Math.min(bottom, room - top);
    if (!top && !bottom) return null;
    const mv = raw.microvia || {};
    const drill = mv.drill || .1, diameter = mv.diameter > drill ? mv.diameter : round(Math.max(.25, drill + .15));
    return {top, bottom, anyLayer:!!raw.anyLayer, skip:raw.skip !== false, stacking:raw.stacking || "stacked", keys, n,
      core:[top, n - 1 - bottom], microvia:{diameter, drill, ipc4761:mv.ipc4761 || "VII"}};
  }
  function setHdi(doc, raw) {
    const c = cleanHdi(raw);
    if (c) doc.hdi = c; else delete doc.hdi;
    return c;
  }
  // "2+4+2", "Any-layer (8)" or "" without a build-up.
  function hdiName(c) {return !c ? "" : c.anyLayer ? "Any-layer (" + c.n + " layers)" : c.top + "+" + (c.core[1] - c.core[0] + 1) + "+" + c.bottom;}
  // Lamination stages, core first: [{index, lo, hi, from, to, kind:"core"|"build-up", layers, added:[keys]}].
  function stages(doc, defs, c = hdiConfig(doc, defs)) {
    const keys = c?.keys || keysOf(doc, null, defs), n = keys.length;
    if (!c) return [{index:0, lo:0, hi:n - 1, from:keys[0], to:keys[n - 1], kind:"core", layers:n, added:[]}];
    const out = [];
    for (let s = 0; s <= Math.max(c.top, c.bottom); s++) {
      const lo = Math.max(0, c.core[0] - s), hi = Math.min(n - 1, c.core[1] + s);
      const added = s ? [...(s <= c.top ? [keys[lo]] : []), ...(s <= c.bottom ? [keys[hi]] : [])] : keys.slice(lo, hi + 1);
      out.push({index:s, lo, hi, from:keys[lo], to:keys[hi], kind:s ? "build-up" : "core", layers:hi - lo + 1, added});
    }
    return out;
  }
  // Presses: one for a multilayer core (more than two copper layers), one per build-up step.
  const laminations = (c, list) => !c ? 1 : (list[0].layers > 2 ? 1 : 0) + Math.max(c.top, c.bottom);
  function definedPairs(doc, defs) {
    const S = globalThis.WaffleStackup, set = new Set();
    let stack = null;
    try {stack = S?.stored ? S.stored(doc) : null;} catch {stack = null;}
    for (const p of stack?.drillPairs || []) set.add(p.from + "|" + p.to);
    return {stored:!!stack, set};
  }
  // spanStatus(board, fromKey, toKey, defs?) ->
  //   {ok, from, to, lo, hi, kind:"through"|"blind"|"buried"|"microvia", method:"mechanical"|"laser"|"controlled-depth",
  //    laser, skip?, stage, defined, stored, code?, reason?}
  // defined: the span is the through span or a drill pair of the stored layer stack.
  function spanStatus(doc, from, to, defs, c = hdiConfig(doc, defs), pairs = definedPairs(doc, defs), stageList = null) {
    const keys = c?.keys || keysOf(doc, null, defs), n = keys.length;
    let i = keys.indexOf(from), j = keys.indexOf(to);
    if (i < 0 || j < 0 || i === j) return {ok:false, from, to, code:"layer", reason:(i < 0 ? from : j < 0 ? to : from) + (i === j && i >= 0 ? " is both ends of the span." : " is not a copper layer of the layer stack."), defined:false, stored:pairs.stored};
    if (i > j) [i, j] = [j, i];
    const kind = spanKind(keys[i], keys[j], keys);
    const base = {from:keys[i], to:keys[j], lo:i, hi:j, kind, laser:false, stage:null, stored:pairs.stored,
      defined:kind === "through" || pairs.set.has(keys[i] + "|" + keys[j])};
    if (!c) return {...base, ok:true, method:"mechanical"};
    for (const st of stageList || stages(doc, defs, c)) {
      if (i < st.lo || j > st.hi) continue;
      const top = i === st.lo, bottom = j === st.hi;
      if (!top && !bottom) continue;
      const r = {...base, ok:true, stage:st.index};
      if (top && bottom) return {...r, method:"mechanical"};
      const depth = j - i;
      if (st.index > 0 && depth === 1) return {...r, kind:"microvia", method:"laser", laser:true};
      if (st.index > 0 && depth === 2 && c.skip) return {...r, kind:"microvia", method:"laser", laser:true, skip:true};
      return {...r, method:"controlled-depth"};
    }
    const name = k => "L" + (keys.indexOf(k) + 1);
    return {...base, ok:false, code:"lamination", reason:"No lamination step of the " + hdiName(c) + " build-up exposes " + name(keys[i]) + " or " + name(keys[j]) +
      " as an outer layer with the other inside; connect " + name(keys[i]) + "–" + name(keys[j]) + " with stacked or staggered vias."};
  }
  // Drill pairs a build-up offers: through, the core, each stage's mechanical span and
  // one laser microvia pair per build-up layer. [{from, to, kind, method, stage}]
  function recommendedPairs(doc, defs, c = hdiConfig(doc, defs)) {
    const keys = c?.keys || keysOf(doc, null, defs), n = keys.length, out = [], seen = new Set();
    const add = (i, j, method, stage) => {
      const id = keys[i] + "|" + keys[j];
      if (i < 0 || j >= n || i >= j || seen.has(id)) return;
      seen.add(id); out.push({from:keys[i], to:keys[j], kind:method === "laser" ? "microvia" : spanKind(keys[i], keys[j], keys), method, stage});
    };
    add(0, n - 1, "mechanical", c ? Math.max(c.top, c.bottom) : 0);
    if (!c) return out;
    for (const st of stages(doc, defs, c)) {
      if (st.lo > 0 || st.hi < n - 1) add(st.lo, st.hi, "mechanical", st.index);
      if (!st.index) continue;
      if (st.index <= c.top) add(st.lo, st.lo + 1, "laser", st.index);
      if (st.index <= c.bottom) add(st.hi - 1, st.hi, "laser", st.index);
    }
    return out;
  }
  // Stores the recommended pairs as the layer stack's drill pairs (keeps other defined pairs
  // the build-up allows). Call inside an undo step. Returns the stored list.
  function applyPairs(doc, defs, o = {}) {
    const S = globalThis.WaffleStackup;
    if (!S) throw Error("The layer stack module is not loaded.");
    S.guard(doc);
    const c = hdiConfig(doc, defs), stack = JSON.parse(JSON.stringify(S.get(doc, defs))), pairs = definedPairs(doc, defs);
    const keep = o.replace ? [] : (stack.drillPairs || []).filter(p => spanStatus(doc, p.from, p.to, defs, c, pairs).ok);
    const list = [...keep];
    for (const p of recommendedPairs(doc, defs, c)) if (p.kind !== "through" && !list.some(q => q.from === p.from && q.to === p.to)) list.push({from:p.from, to:p.to});
    stack.drillPairs = list;
    doc.stackup = S.keepSaved(S.normalize(stack), doc.stackup);
    return doc.stackup.drillPairs;
  }
  // Spans the router may use: the stack's defined pairs when it stores any beyond through,
  // else the build-up's recommended pairs; never controlled-depth unless allowed.
  function usableSpans(doc, defs, c, o = {}) {
    const keys = c.keys, pairs = definedPairs(doc, defs);
    const list = pairs.set.size ? [[keys[0], keys.at(-1)], ...[...pairs.set].map(k => k.split("|"))] : recommendedPairs(doc, defs, c).map(p => [p.from, p.to]);
    const out = [];
    for (const [a, b] of list) {
      const st = spanStatus(doc, a, b, defs, c, pairs);
      if (st.ok && (o.allowDepth || st.method !== "controlled-depth") && !out.some(s => s.lo === st.lo && s.hi === st.hi)) out.push(st);
    }
    return out;
  }
  // Vias that join copper layers `from` and `to`: the cheapest chain of usable spans, each
  // via overlapping the next. Cost = layers each via blocks + 1 per via.
  // Returns {list, joins, config} where joins[i - 1] is the shared copper index between list[i - 1] and list[i].
  function chainSteps(doc, from, to, defs, o = {}) {
    const c = o.config || hdiConfig(doc, defs);
    if (!c) return null;
    const keys = c.keys, a = keys.indexOf(from), b = keys.indexOf(to);
    if (a < 0 || b < 0 || a === b) return null;
    const spans = o.spans || usableSpans(doc, defs, c, o), n = keys.length;
    // Dijkstra over layers: a via containing layer x reaches every layer of its span.
    const cost = new Array(n).fill(Infinity), prev = new Array(n).fill(null), done = new Array(n).fill(false);
    cost[a] = 0;
    for (;;) {
      let x = -1;
      for (let k = 0; k < n; k++) if (!done[k] && cost[k] < Infinity && (x < 0 || cost[k] < cost[x])) x = k;
      if (x < 0 || x === b) break;
      done[x] = true;
      for (const s of spans) {
        if (x < s.lo || x > s.hi) continue;
        const w = cost[x] + (s.hi - s.lo + 1) + 1;
        for (let y = s.lo; y <= s.hi; y++) if (w < cost[y] - EPS) {cost[y] = w; prev[y] = {x, s};}
      }
    }
    if (cost[b] === Infinity) return null;
    const list = [], joins = [];
    for (let y = b; y !== a; y = prev[y].x) {
      list.unshift(prev[y].s);
      if (prev[y].x !== a) joins.unshift(prev[y].x);
    }
    return {list, joins, config:c};
  }
  // -> [{from, to, lo, hi, laser, kind, method}] or null.
  function chain(doc, from, to, defs, o = {}) {
    return chainSteps(doc, from, to, defs, o)?.list || null;
  }
  // Effective HDI stacking and stagger spacing limits from board/project rules or caller hints.
  function hdiRules(doc, o = {}) {
    let minStagger = .25, maxStacked = 2, allowStacked = true, holeGap = 0;
    const R = globalThis.WaffleRules;
    if (!o.rulesResolved && R?.query) {
      const rOpt = {project:o.project, ...(o.rules?.format === "atrium-rules" ? {rules:o.rules} : {})};
      try {
        const hv = R.query(doc, "hdiVias", {net:o.net || ""}, rOpt);
        if (hv) {
          if (finite(hv.minStagger) && hv.minStagger > 0) minStagger = hv.minStagger;
          if (Number.isInteger(hv.maxStacked) && hv.maxStacked >= 1) maxStacked = hv.maxStacked;
        }
      } catch { /* defaults */ }
      try {
        const hh = R.query(doc, "holeToHole", {net:o.net || ""}, rOpt);
        if (hh) {
          if (hh.allowStackedMicrovias === false) allowStacked = false;
          if (finite(hh.gap) && hh.gap >= 0) holeGap = hh.gap;
        }
      } catch { /* defaults */ }
    } else if (!o.rulesResolved && Array.isArray(doc?.rules?.list)) {
      const enabled = doc.rules.list.filter(r => r && r.enabled !== false).sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity));
      const hv = enabled.find(r => r.type === "hdiVias");
      if (hv) {
        if (finite(hv.minStagger) && hv.minStagger > 0) minStagger = hv.minStagger;
        if (Number.isInteger(hv.maxStacked) && hv.maxStacked >= 1) maxStacked = hv.maxStacked;
      }
      const hh = enabled.find(r => r.type === "holeToHole");
      if (hh) {
        if (hh.allowStackedMicrovias === false) allowStacked = false;
        if (finite(hh.gap) && hh.gap >= 0) holeGap = hh.gap;
      }
    }
    if (finite(o.minStagger) && o.minStagger > 0) minStagger = o.minStagger;
    if (Number.isInteger(o.maxStacked) && o.maxStacked >= 1) maxStacked = o.maxStacked;
    if (typeof o.allowStacked === "boolean") allowStacked = o.allowStacked;
    if (finite(o.holeGap) && o.holeGap >= 0) holeGap = o.holeGap;
    return {minStagger, maxStacked, allowStacked, holeGap};
  }
  // The router's via for a layer change: null without a build-up (the router keeps its own
  // drill-pair choice), else {lo, hi, fromLayer?, toLayer?, extra?, parts?, staggered?, staggerPitch?}
  // with router layer indices (Top 0 … Bottom 127). parts: the vias of a chain along the direction
  // of travel (staggered when stacking is disallowed or exceeds maxStacked).
  function routeSpan(doc, from, to, defs, o = {}) {
    const res = chainSteps(doc, from, to, defs, o);
    if (!res?.list?.length) return null;
    const {list, joins, config:c} = res;
    const keys = c.keys, last = keys.length - 1;
    const fields = s => {
      const out = {};
      if (s.lo > 0 || s.hi < last) {out.fromLayer = keys[s.lo]; out.toLayer = keys[s.hi];}
      if (s.laser) out.extra = {diameter:c.microvia.diameter, drill:c.microvia.drill, microvia:true, ...(c.microvia.ipc4761 !== "none" ? {ipc4761:c.microvia.ipc4761} : {})};
      return out;
    };
    const lo = Math.min(...list.map(s => s.lo)), hi = Math.max(...list.map(s => s.hi));
    const span = {lo:copperIndex(keys[lo]), hi:copperIndex(keys[hi]), ...fields({lo, hi, laser:list.length === 1 && list[0].laser})};
    if (list.length > 1) {
      const hr = hdiRules(doc, o);
      const maxStack = c.stacking === "staggered" || !hr.allowStacked ? 1 : hr.maxStacked;
      let run = list[0].laser ? 1 : 0, step = 0, needStagger = false;
      const parts = list.map((s, i) => {
        const f = fields(s);
        if (i > 0) {
          if (s.laser && list[i - 1].laser) {
            if (run >= maxStack) {
              step++;
              run = 1;
              needStagger = true;
              f.linkLayer = keys[joins[i - 1]];
            } else run++;
          } else run = s.laser ? 1 : 0;
        }
        if (step > 0) f.stagger = step;
        return f;
      });
      if (needStagger) {
        for (const p of parts) if (p.stagger == null) p.stagger = 0;
        const holePitch = hr.holeGap > 0 ? hr.holeGap + c.microvia.drill : 0;
        span.staggered = true;
        span.staggerPitch = round(Math.max(hr.minStagger, holePitch));
      }
      span.parts = parts;
    }
    return span;
  }
  // SMD pads on the outer layers: [{id, ref, number, at, w, h, angle, shape, layer, net}].
  function smdPads(doc, defs) {
    const A = globalThis.Waffle, out = [];
    const layerOf = (parent, p) => p.layer || (p.drill > 0 ? "Multi" : parent?.layer || "Top");
    const push = (p, parent) => {
      if (p.drill > 0 || !(p.w > 0 && p.h > 0)) return;
      const layer = layerOf(parent, p);
      if (layer !== "Top" && layer !== "Bottom") return;
      const at = parent && A ? A.world([p.x, p.y], parent) : [p.x, p.y];
      out.push({id:parent?.id || p.id, ref:parent?.ref, number:p.number, at, w:p.w, h:p.h, angle:(p.angle || 0) + (parent?.angle || 0), shape:p.shape || "rect", layer,
        net:parent ? parent.pinNets?.[p.number] ?? p.net ?? "" : p.net || ""});
    };
    for (const it of doc?.items || []) {
      if (it.kind === "pad") push(it, null);
      else if (it.kind === "part") for (const p of Waffle.placedFootprint(defs, it, doc)?.pads || []) push(p, it);
    }
    return out;
  }
  // Spatial lookup for the first SMD pad (in board order) whose land holds a via's drill.
  function padMatcher(pads) {
    const recs = pads.map(p => {
      const t = -(p.angle || 0) * Math.PI / 180, c = Math.cos(t), s = Math.sin(t), hw = p.w / 2, hh = p.h / 2;
      const ex = Math.abs(c) * hw + Math.abs(s) * hh, ey = Math.abs(s) * hw + Math.abs(c) * hh;
      return {p, top:p.layer === "Top", c, s, hw, hh, round:/^(round|circle|oval|ellipse)$/i.test(p.shape) && Math.abs(p.w - p.h) < EPS,
        box:[p.at[0] - ex, p.at[1] - ey, p.at[0] + ex, p.at[1] + ey]};
    });
    const idx = recs.length > 16 && globalThis.WaffleSpatial?.create ? globalThis.WaffleSpatial.create(recs, r => r.box) : null;
    return (via, topKey, botKey) => {
      const [a, b] = spanOf(via), onTop = a === topKey, onBot = b === botKey;
      if (!onTop && !onBot) return null;
      const r = (via.drill || 0) / 2, rPos = r > 0 ? r : 0;
      const reach = rPos * Math.SQRT2 + EPS + Math.max(1e-9, (Math.abs(via.x) + Math.abs(via.y) + rPos) * 1e-12);
      const cand = idx ? idx.query([via.x - reach, via.y - reach, via.x + reach, via.y + reach]) : recs;
      for (let k = 0; k < cand.length; k++) {
        const rec = cand[k];
        if (rec.top ? !onTop : !onBot) continue;
        const dx = via.x - rec.p.at[0], dy = via.y - rec.p.at[1];
        const x = dx * rec.c - dy * rec.s, y = dx * rec.s + dy * rec.c;
        if (rec.round ? Math.hypot(x, y) < rec.hw + r - EPS : Math.abs(x) < rec.hw + r - EPS && Math.abs(y) < rec.hh + r - EPS) return rec.p;
      }
      return null;
    };
  }
  // Vias in SMD pads: [{via, pad, filled}] (filled: IPC-4761 Type V, VI or VII).
  function viasInPads(doc, defs, keys = keysOf(doc, null, defs)) {
    const pads = smdPads(doc, defs), out = [];
    if (!pads.length) return out;
    const under = padMatcher(pads), topKey = keys[0], botKey = keys.at(-1);
    for (const v of doc?.items || []) {
      if (v.kind !== "via") continue;
      const pad = under(v, topKey, botKey);
      if (pad) out.push({via:v, pad, filled:HDI_IPC.has(ipcOf(v).id)});
    }
    return out;
  }
  // Vias stacked at one point whose spans join end to end (or overlap):
  // [{at, ids, vias, count, microvias, from, to}] for groups of two or more.
  function viaStacks(doc, defs, keys = keysOf(doc, null, defs), c = hdiConfig(doc, defs, keys), tol = 1e-3) {
    const groups = new Map();
    for (const v of doc?.items || []) {
      if (v.kind !== "via") continue;
      const k = Math.round(v.x / tol) + "," + Math.round(v.y / tol);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(v);
    }
    const out = [];
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const rows = list.map(v => {const [a, b] = spanOf(v); return {v, lo:keys.indexOf(a), hi:keys.indexOf(b)};}).filter(r => r.lo >= 0 && r.hi >= 0).sort((p, q) => p.lo - q.lo || p.hi - q.hi);
      let cur = null;
      const flush = () => {if (cur && cur.length > 1) out.push(stackRow(cur, keys, c));};
      for (const r of rows) {
        if (cur && r.lo <= cur.at(-1).hi && r.v.net === cur[0].v.net) cur.push(r); else {flush(); cur = [r];}
      }
      flush();
    }
    return out;
  }
  function stackRow(rows, keys, c) {
    // microvias: the longest run of laser vias one on another (a mechanical via between breaks the run).
    let run = 0, most = 0;
    for (const r of rows) {run = laserLike(r.v, keys, c) ? run + 1 : 0; most = Math.max(most, run);}
    return {at:[rows[0].v.x, rows[0].v.y], ids:rows.map(r => r.v.id), vias:rows.map(r => r.v), count:rows.length, microvias:most,
      from:keys[Math.min(...rows.map(r => r.lo))], to:keys[Math.max(...rows.map(r => r.hi))]};
  }
  // A microvia: flagged, auto-detected (viastack isMicrovia), or a small blind/buried hole in a build-up.
  function laserLike(v, keys, c) {
    if (v.microvia === false) return false;
    if (v.microvia === true || isMicrovia(v, keys)) return true;
    const [a, b] = spanOf(v);
    return !!c && (v.drill || 0) > 0 && v.drill <= MICRO_DRILL + EPS && !(a === keys[0] && b === keys.at(-1));
  }
  const isLaser = (v, keys, st) => v.microvia === true || isMicrovia(v, keys) || !!st?.laser && v.microvia !== false && (v.drill || 0) <= MICRO_DRILL + EPS;
  // DRC for the Layer Pairs and HDI Vias rules (rules.js): called with the rule engine's
  // first(type, object), flag(rule, violation), notes and active(type).
  function hdiDrc(doc, defs, {first, least = v => v, flag, notes = [], active = () => true} = {}) {
    const keys = keysOf(doc, null, defs), c = hdiConfig(doc, defs, keys), pairs = definedPairs(doc, defs), last = keys.length - 1;
    const lp = active("layerPairs"), hv = active("hdiVias");
    const L = k => "L" + (keys.indexOf(k) + 1);
    const label = (v, a, b) => "Via " + (v.net || "(no net)") + " (" + (a === keys[0] && b === keys[last] ? "through" : L(a) + "–" + L(b) + " " + a + "–" + b) + ")";
    const target = v => {const [a, b] = spanOf(v); return {net:v.net || "", layer:"Multi", kind:"via", span:[copperIndex(a), copperIndex(b)]};};
    const vip = hv ? new Map(viasInPads(doc, defs, keys).map(e => [e.via, e])) : new Map();
    const stageList = c ? stages(doc, defs, c) : null, spanCache = new Map();
    let mctx = null;
    for (const v of doc?.items || []) {
      if (v.kind !== "via") continue;
      const [a, b] = spanOf(v), o = target(v), at = [v.x, v.y], title = label(v, a, b), sk = a + "|" + b;
      let st = spanCache.get(sk);
      if (!st) spanCache.set(sk, st = spanStatus(doc, a, b, defs, c, pairs, stageList));
      if (lp) {
        const r = first("layerPairs", o);
        if (r && r.enforce !== false) {
          if (!st.ok) flag(r, {id:v.id, title, what:"Layer pair", detail:st.reason, at});
          else if (st.kind !== "through" && st.stored && !st.defined) flag(r, {id:v.id, title, what:"Layer pair", detail:L(a) + "–" + L(b) + " is not a drill pair of the layer stack (Layer stack manager › Via types)", at});
        }
      }
      if (!hv) continue;
      const r = first("hdiVias", o);
      if (!r) continue;
      const micro = isLaser(v, keys, st);
      if (v.drill > 0 && st.code !== "layer") {
        let M = null;
        try { mctx ??= measureContext(doc, defs); M = measure(v, doc, defs, mctx); } catch { M = null; }
        const limit = micro ? Number(r.microviaAspect) || 1 : Number(r.maxAspect) || 10;
        if (M && M.aspect > limit + EPS) flag(r, {id:v.id, title, what:"Aspect ratio", detail:["Aspect ratio " + M.aspect.toFixed(2) + ":1 (", micro ? M.dielectric : M.depth, " / ", v.drill, ") exceeds " + limit + ":1" + (micro ? " for a microvia" : "")], at});
      }
      if (c && st.ok && st.method === "controlled-depth" && !r.allowDepth) flag(r, {id:v.id, title, what:"Drill depth", detail:L(a) + "–" + L(b) + " needs a controlled-depth drill in the " + hdiName(c) + " build-up; use stacked microvias or a drill pair the build-up offers", at});
      if (st.skip && micro && r.allowSkip === false) flag(r, {id:v.id, title, what:"Skip via", detail:"A laser via over two dielectrics (skip via) is not allowed by the rule", at});
      if (micro && st.code !== "layer" && st.hi - st.lo > (r.allowSkip === false ? 1 : 2)) flag(r, {id:v.id, title, what:"Microvia span", detail:"A microvia spans " + (st.hi - st.lo) + " dielectrics; laser vias reach one" + (r.allowSkip === false ? "" : " or two (skip via)"), at});
      const e = vip.get(v) || (v.viaInPad ? {via:v, pad:null, filled:HDI_IPC.has(ipcOf(v).id)} : null);
      if (e && r.requireFill !== false && !e.filled) flag(r, {id:v.id, title, what:"Via in pad", detail:"Via in pad" + (e.pad ? " " + (e.pad.ref ? e.pad.ref + "-" : "") + (e.pad.number ?? "") : "") + " is not filled (IPC-4761 Type " + ipcCode(v) + "); fill it, ideally Type VII filled and capped, so solder does not wick into the hole", at});
    }
    if (hv) {
      for (const s of viaStacks(doc, defs, keys, c)) {
        const r = first("hdiVias", target(s.vias[0]));
        if (!r) continue;
        const max = Number.isInteger(r.maxStacked) ? r.maxStacked : 2;
        if (s.microvias > max) flag(r, {id:s.ids[0], otherId:s.ids.at(-1), title:"Stacked vias " + (s.vias[0].net || "(no net)") + " (" + L(s.from) + "–" + L(s.to) + ")", what:"Stacked microvias",
          detail:s.microvias + " microvias stacked at one point exceed the limit of " + max + "; stagger them", at:s.at});
        if (c?.stacking === "staggered" && s.microvias > 1) flag(r, {id:s.ids[0], title:"Stacked vias " + (s.vias[0].net || "(no net)"), what:"Stacked microvias", detail:"The " + hdiName(c) + " build-up is set to staggered microvias", at:s.at});
      }
      staggerCheck(doc, keys, c, first, least, flag, target, L);
    }
    if (hv && !c) notes.push("The board has no HDI build-up (Design › HDI via setup…): drill-pair lamination and controlled-depth checks were skipped.");
  }
  // Staggered microvias of one net on adjacent pairs that share a layer must sit at least
  // minStagger apart (centre to centre) so neither lands on the other's dimple.
  function staggerCheck(doc, keys, c, first, least, flag, target, L) {
    const micro = (doc?.items || []).filter(v => v.kind === "via" && laserLike(v, keys, c));
    if (micro.length < 2) return;
    const cell = 1, grid = new Map(), keyOf = (x, y) => Math.floor(x / cell) + "," + Math.floor(y / cell);
    for (const v of micro) {const k = keyOf(v.x, v.y); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(v);}
    const seen = new Set();
    for (const v of micro) {
      const r = first("hdiVias", target(v)), min = r?.minStagger;
      if (!(min > 0)) continue;
      const [a, b] = spanOf(v), cx = Math.floor(v.x / cell), cy = Math.floor(v.y / cell), reach = Math.ceil(min / cell);
      for (let i = cx - reach; i <= cx + reach; i++) for (let j = cy - reach; j <= cy + reach; j++) for (const w of grid.get(i + "," + j) || []) {
        if (w === v || w.net !== v.net) continue;
        const pair = v.id < w.id ? v.id + "|" + w.id : w.id + "|" + v.id;
        if (seen.has(pair)) continue;
        const [c2, d2] = spanOf(w), shared = b === c2 || d2 === a;
        const d = Math.hypot(v.x - w.x, v.y - w.y);
        if (!shared || d < 1e-3 || d + EPS >= least(min, EPS)) continue;
        seen.add(pair);
        flag(r, {id:v.id, otherId:w.id, title:"Staggered microvias " + (v.net || "(no net)") + " (" + L(a) + "–" + L(b) + ", " + L(c2) + "–" + L(d2) + ")", what:"Microvia stagger", actual:round(d), required:min, limit:"min", at:[v.x, v.y], otherAt:[w.x, w.y]});
      }
    }
  }
  // Fabrication notes for HDI construction (fab-outputs.js Readme and drill report).
  // [] for a board without a build-up, blind, buried, micro or back-drilled vias.
  function hdiNotes(doc, defs, o = {}) {
    const keys = keysOf(doc, null, defs), c = hdiConfig(doc, defs, keys), last = keys.length - 1, out = [];
    const vias = (doc?.items || []).filter(v => v.kind === "via");
    const special = vias.filter(v => {const [a, b] = spanOf(v); return a !== keys[0] || b !== keys[last] || v.backdrill || v.microvia === true || isMicrovia(v, keys);});
    if (!c && !special.length) return out;
    const L = k => "L" + (keys.indexOf(k) + 1);
    if (c) {
      const list = stages(doc, defs, c), n = laminations(c, list);
      out.push("Construction: " + hdiName(c) + " sequential build-up, " + keys.length + " copper layers, " + n + " lamination" + (n === 1 ? "" : "s") + ": " +
        list.map(s => (s.kind === "core" ? "core " : "") + L(s.from) + "-" + L(s.to)).join(", then ") + ".");
      out.push("Microvias: laser drilled, " + (c.stacking === "staggered" ? "staggered" : "stacked microvias copper filled") + "; skip vias " + (c.skip ? "allowed" : "not used") + ".");
    }
    const pairs = definedPairs(doc, defs), spans = new Map();
    for (const v of special) {
      const [a, b] = spanOf(v), st = spanStatus(doc, a, b, defs, c, pairs), k = a + "|" + b;
      if (a === keys[0] && b === keys[last]) continue;
      if (!spans.has(k)) spans.set(k, {a, b, st, vias:[], laser:0, drills:new Set(), ipc:new Map()});
      const e = spans.get(k);
      e.vias.push(v); if (isLaser(v, keys, st)) e.laser++;
      e.drills.add(round(v.drill || 0));
      const t = ipcCode(v); if (t !== "None") e.ipc.set(t, (e.ipc.get(t) || 0) + 1);
    }
    for (const e of [...spans.values()].sort((p, q) => keys.indexOf(p.a) - keys.indexOf(q.a) || keys.indexOf(p.b) - keys.indexOf(q.b))) {
      const s = e.vias.length === 1 ? "" : "s";
      const kind = e.laser === e.vias.length ? (e.st.skip ? "laser skip via" : "laser microvia") + s : e.laser ? "via" + s + " (" + e.laser + " laser)" : e.st.kind + " via" + s + (e.st.method === "controlled-depth" ? ", controlled-depth drilled" : "");
      out.push("Drill span " + L(e.a) + "-" + L(e.b) + " (" + e.a + " - " + e.b + "): " + e.vias.length + " " + kind + ", drill " + [...e.drills].sort((x, y) => x - y).join(", ") + " mm" +
        (e.ipc.size ? ", IPC-4761 " + [...e.ipc].map(([t, n]) => "Type " + t + " x" + n).join(", ") : "") + (e.st.stage != null && c ? e.st.stage ? ", drilled after build-up step " + e.st.stage : ", drilled in the core" : "") +
        (!e.st.ok ? " - not buildable in this build-up" : e.st.stored && !e.st.defined ? " - not a drill pair of the layer stack" : "") + ".");
    }
    const stacks = viaStacks(doc, defs, keys, c).filter(s => s.microvias > 1);
    if (stacks.length) out.push("Stacked microvias: " + stacks.length + " site" + (stacks.length === 1 ? "" : "s") + ", up to " + Math.max(...stacks.map(s => s.microvias)) + " high; fill every microvia below another with copper.");
    const vip = viasInPads(doc, defs, keys);
    if (vip.length) {
      const open = vip.filter(e => !e.filled).length;
      out.push("Via-in-pad: " + vip.length + " via" + (vip.length === 1 ? "" : "s") + " in SMD pads; fill (IPC-4761 Type VII: filled, planarised and plated over) before final plating." + (open ? " " + open + (open === 1 ? " is" : " are") + " not filled." : ""));
    }
    const ipc = new Map();
    for (const v of vias) {const t = ipcCode(v); if (t !== "None") ipc.set(t, (ipc.get(t) || 0) + 1);}
    if (ipc.size) out.push("Via protection (IPC-4761): " + [...ipc].sort().map(([t, n]) => "Type " + t + " (" + (IPC[t.replace(/[ab]$/, "")]?.label.split(" · ")[1] || t) + ") x" + n).join(", ") + ".");
    const bd = vias.filter(v => backdrillsOf(v).length > 0);
    if (bd.length) {
      const rows = new Map();
      for (const v of bd) for (const b of backdrillsOf(v)) {
        const k = b.side + "|" + b.toLayer;
        if (!rows.has(k)) rows.set(k, []);
        rows.get(k).push(b);
      }
      for (const [k, list] of rows) {
        const [side, stop] = k.split("|"), stub = Math.max(...list.map(b => finite(b.stubMax) ? b.stubMax : .2));
        out.push("Back-drill: " + list.length + " via" + (list.length === 1 ? "" : "s") + " from the " + side + ", keep " + L(stop) + " " + stop + " connected, max stub " + round(stub) + " mm.");
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- templates
  const FIELDS = ["diameter", "drill", "stackMode", "padStack", "shape", "fromLayer", "toLayer", "microvia", "tent", "maskExpansion", "ipc4761", "ipcSides", "viaInPad", "backdrill", "delay"];
  const copy = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  const newId = () => globalThis.Waffle.id();
  const BUILTIN = Object.freeze([
    {id:"stock-030-015-tented", name:"0.3/0.15 tented", diameter:.3, drill:.15, ipc4761:"I", ipcSides:"both", tent:{top:true, bottom:true}, comment:"Small signal via, mask over both sides."},
    {id:"stock-045-020-through", name:"0.45/0.2 through", diameter:.45, drill:.2, comment:"General through via; mask follows the output setting."},
    {id:"stock-blind-12-uvia", name:"Blind 1-2 µvia 0.25/0.1", diameter:.25, drill:.1, fromLayer:"Top", toLayer:"Inner 1", microvia:true, ipc4761:"VII", comment:"Laser microvia, Top to the first inner layer, copper filled."},
    {id:"stock-vip-035-020", name:"VIP 0.35/0.2 filled+capped", diameter:.35, drill:.2, ipc4761:"VII", viaInPad:true, comment:"Via-in-pad, IPC-4761 Type VII (filled and capped)."}
  ].map(t => Object.freeze({...t, builtin:true})));
  function cleanTemplate(raw) {
    if (!plain(raw)) throw Error("A via template must be an object.");
    const name = String(raw.name ?? "").trim();
    if (!name || name.length > 128) throw Error("Each via template needs a name of up to 128 characters.");
    const t = {id:typeof raw.id === "string" && raw.id && raw.id.length <= 128 ? raw.id : newId(), name};
    const len = (k, min = 0, max = 50) => {const v = raw[k]; if (v == null) return; if (!finite(v) || v < min || v > max) throw Waffle.units.refusal([name + ": " + k + " must be between ", min, " and ", max, "."]); t[k] = round(v);};
    len("diameter", 0.01); len("drill", 0.01);
    if (!(t.diameter > 0 && t.drill > 0)) throw Error(name + ": a template needs a diameter and a drill.");
    if (t.drill >= t.diameter) throw Error(name + ": the drill must be smaller than the diameter.");
    if (raw.stackMode != null) {if (!MODES.some(([m]) => m === raw.stackMode)) throw Error(name + ": unknown stack mode."); if (raw.stackMode !== "simple") t.stackMode = raw.stackMode;}
    if (raw.padStack != null && t.stackMode) {
      if (!plain(raw.padStack) || Object.keys(raw.padStack).length > 40) throw Error(name + ": invalid pad stack.");
      t.padStack = {};
      for (const [k, row] of Object.entries(raw.padStack)) {
        if (!(isCopper(k) || k === "Mid") || !plain(row) || !finite(row.diameter) || row.diameter < 0 || row.diameter > 50) throw Error(name + ": invalid pad stack row " + k + ".");
        t.padStack[k] = {diameter:round(row.diameter), ...(SHAPES.some(([s]) => s === row.shape) && row.shape !== "round" ? {shape:row.shape} : {})};
      }
    }
    if (SHAPES.some(([s]) => s === raw.shape) && raw.shape !== "round") t.shape = raw.shape;
    for (const k of ["fromLayer", "toLayer"]) if (raw[k] != null) {if (!isCopper(raw[k])) throw Error(name + ": " + k + " must be a copper layer."); t[k] = raw[k];}
    if ((t.fromLayer == null) !== (t.toLayer == null) || t.fromLayer && t.fromLayer === t.toLayer) throw Error(name + ": give both span layers or neither.");
    if (typeof raw.microvia === "boolean") t.microvia = raw.microvia;
    if (raw.tent != null) {
      if (!plain(raw.tent)) throw Error(name + ": invalid tenting.");
      const tent = {};
      for (const s of ["top", "bottom"]) if (typeof raw.tent[s] === "boolean") tent[s] = raw.tent[s];
      if (Object.keys(tent).length) t.tent = tent;
    }
    len("maskExpansion", -1, 1);
    if (raw.ipc4761 != null) {if (!IPC[raw.ipc4761]) throw Error(name + ": unknown IPC-4761 type."); if (raw.ipc4761 !== "none") t.ipc4761 = raw.ipc4761;}
    if (raw.ipcSides != null && t.ipc4761) {if (!["top", "bottom", "both"].includes(raw.ipcSides)) throw Error(name + ": IPC sides must be top, bottom or both."); t.ipcSides = raw.ipcSides;}
    if (raw.viaInPad === true) t.viaInPad = true;
    if (raw.backdrill != null) {
      const cleanBdSide = (b, label) => {
        if (!plain(b) || !isCopper(b.toLayer)) throw Error(name + ": " + label + " back-drill needs a stop layer.");
        const out = {toLayer:b.toLayer};
        if (b.stubMax != null) {if (!finite(b.stubMax) || b.stubMax < 0 || b.stubMax > 10) throw Error(name + ": invalid back-drill stubMax."); out.stubMax = round(b.stubMax);}
        if (b.diameter != null) {if (!finite(b.diameter) || !(b.diameter > 0) || b.diameter > 10) throw Error(name + ": invalid back-drill diameter."); out.diameter = round(b.diameter);}
        return out;
      };
      const b = raw.backdrill;
      if (plain(b) && (plain(b.top) || plain(b.bottom))) {
        if (plain(b.top) && plain(b.bottom)) t.backdrill = {top:cleanBdSide(b.top, "top"), bottom:cleanBdSide(b.bottom, "bottom")};
        else if (plain(b.top)) t.backdrill = {from:"top", ...cleanBdSide(b.top, "top")};
        else t.backdrill = {from:"bottom", ...cleanBdSide(b.bottom, "bottom")};
      } else {
        if (!plain(b) || !["top", "bottom"].includes(b.from) || !isCopper(b.toLayer)) throw Error(name + ": back-drill needs a side and a stop layer.");
        t.backdrill = {from:b.from, ...cleanBdSide(b, b.from)};
      }
    }
    if (raw.delay != null) {if (!finite(raw.delay) || raw.delay < 0 || raw.delay > 1e5) throw Error(name + ": delay must be between 0 and 100000 ps."); t.delay = round(raw.delay);}
    if (raw.comment != null) t.comment = String(raw.comment).slice(0, 2000);
    if (raw.profile != null) t.profile = String(raw.profile).slice(0, 128);
    return t;
  }
  // Copies a template's construction onto a via (keeps id, position, net).
  function applyTemplate(via, template) {
    const t = template.builtin ? template : cleanTemplate(template);
    for (const k of FIELDS) {
      if (k === "diameter" || k === "drill") {via[k] = t[k]; continue;}
      if (t[k] === undefined) delete via[k]; else via[k] = copy(t[k]);
    }
    via.template = t.id;
    return via;
  }
  function fromVia(via, meta = {}) {
    const raw = {id:meta.id, name:meta.name || "Via " + round(via.diameter) + "/" + round(via.drill), comment:meta.comment};
    for (const k of FIELDS) if (via[k] !== undefined) raw[k] = copy(via[k]);
    return cleanTemplate(raw);
  }
  function emptyLibrary() {return {version:1, list:[], defaults:{via:null, diffPair:null, netClasses:{}}};}
  function cleanLibrary(raw) {
    if (raw == null) return emptyLibrary();
    if (!plain(raw) || !Array.isArray(raw.list) || raw.list.length > 1000) throw Error("Choose a Waffle via template library.");
    const lib = emptyLibrary(), ids = new Set();
    for (const t of raw.list) {const c = cleanTemplate(t); if (ids.has(c.id)) c.id = newId(); ids.add(c.id); lib.list.push(c);}
    const d = plain(raw.defaults) ? raw.defaults : {};
    for (const k of ["via", "diffPair"]) if (typeof d[k] === "string") lib.defaults[k] = d[k];
    if (plain(d.netClasses)) for (const [c, id] of Object.entries(d.netClasses)) if (typeof id === "string" && c) lib.defaults.netClasses[c] = id;
    return lib;
  }
  // The board's library; created on demand when `create` is set.
  function library(doc, create) {
    if (!doc) return emptyLibrary();
    if (!plain(doc.viaTemplates)) {if (!create) return emptyLibrary(); doc.viaTemplates = emptyLibrary();}
    const lib = doc.viaTemplates;
    if (!Array.isArray(lib.list)) lib.list = [];
    if (!plain(lib.defaults)) lib.defaults = {via:null, diffPair:null, netClasses:{}};
    if (!plain(lib.defaults.netClasses)) lib.defaults.netClasses = {};
    return lib;
  }
  // Board templates, then project templates, then the stock list. Each entry
  // carries a non-enumerable `source` ("board" | "project" | "builtin").
  function templates(doc, project) {
    const out = [], seen = new Set();
    const push = (t, source) => {if (seen.has(t.id)) return; seen.add(t.id); const c = {...t}; Object.defineProperty(c, "source", {value:source, enumerable:false}); out.push(c);};
    for (const t of library(doc).list) push(t, "board");
    for (const t of plain(project?.viaTemplates) && Array.isArray(project.viaTemplates.list) ? project.viaTemplates.list : []) push(t, "project");
    for (const t of BUILTIN) push(t, "builtin");
    return out;
  }
  const find = (doc, id, project) => id ? templates(doc, project).find(t => t.id === id) || null : null;
  // What an edit of the board's via templates changes, for the undo journal.
  const TEMPLATES = doc => [{doc, items:[], fields:["viaTemplates"]}];
  function addTemplate(doc, raw) {const t = cleanTemplate({...raw, id:raw.id && !find(doc, raw.id) ? raw.id : undefined}); library(doc, true).list.push(t); return t;}
  function updateTemplate(doc, id, patch) {
    const lib = library(doc, true), i = lib.list.findIndex(t => t.id === id);
    if (i < 0) throw Error("That template is not stored on this board.");
    const next = cleanTemplate({...lib.list[i], ...patch, id});
    lib.list[i] = next;
    return next;
  }
  function duplicateTemplate(doc, id, project) {
    const t = find(doc, id, project);
    if (!t) throw Error("Template not found.");
    const names = new Set(templates(doc, project).map(x => x.name.toLowerCase()));
    let name = t.name + " copy", n = 2;
    while (names.has(name.toLowerCase())) name = t.name + " copy " + n++;
    const {builtin, ...rest} = t;
    return addTemplate(doc, {...rest, id:undefined, name});
  }
  function removeTemplate(doc, id) {
    const lib = library(doc, true), before = lib.list.length;
    lib.list = lib.list.filter(t => t.id !== id);
    if (lib.defaults.via === id) lib.defaults.via = null;
    if (lib.defaults.diffPair === id) lib.defaults.diffPair = null;
    for (const [c, v] of Object.entries(lib.defaults.netClasses)) if (v === id) delete lib.defaults.netClasses[c];
    return before !== lib.list.length;
  }
  // role: "via" | "diffPair" | "netClass" (with key = class name).
  function setDefault(doc, role, id, key) {
    const lib = library(doc, true);
    if (id != null && !find(doc, id)) throw Error("Template not found.");
    if (role === "netClass") {if (id) lib.defaults.netClasses[key] = id; else delete lib.defaults.netClasses[key];}
    else if (role === "via" || role === "diffPair") lib.defaults[role] = id || null;
    else throw Error("Unknown default " + role + ".");
  }
  // The template a new via on `net` should use: diff pair, then net class, then board default.
  function defaultFor(doc, o = {}) {
    const lib = library(doc), project = o.project, pick = id => id ? find(doc, id, project) : null;
    const net = o.net || "";
    if (net && globalThis.WaffleRules) {
      try {
        if (lib.defaults.diffPair && (o.role === "diffPair" || WaffleRules.diffPairs(doc, {project}).some(p => p.positive === net || p.negative === net))) return pick(lib.defaults.diffPair);
        const classes = WaffleRules.netClasses(doc, {project});
        for (const [cls, members] of Object.entries(classes)) if (lib.defaults.netClasses[cls] && members.includes(net)) return pick(lib.defaults.netClasses[cls]);
      } catch {/* rules unavailable: fall back to the board default */}
    } else if (o.role === "diffPair" && lib.defaults.diffPair) return pick(lib.defaults.diffPair);
    return pick(lib.defaults.via);
  }
  // A new via at x,y for the via tool: the default template, else the
  // preferred Routing Via Style values, else Waffle's 0.84/0.4.
  function place(doc, o, opt = {}) {
    const via = {id:o.id, kind:"via", x:o.x, y:o.y, diameter:.84, drill:.4, layer:"Multi", net:o.net || ""};
    const t = defaultFor(doc, {net:via.net, project:opt.project, role:opt.role});
    if (t) applyTemplate(via,t);
    const resolver=globalThis.WaffleRules?.resolver?.(doc,{project:opt.project,defs:opt.defs});
    if (!resolver) return via;
    const at = [via.x,via.y], span = spanOf(via).map(copperIndex).sort((a,b) => a-b);
    const limits = resolver.viaLimits(via.net,via,at,span);
    if (!opt.obeyRules) {
      if (!t) {
        if(limits.diameter>0)via.diameter=limits.diameter;
        if(limits.drill>0&&limits.drill<via.diameter)via.drill=limits.drill;
      }
      return via;
    }
    const size=WaffleRules.sizeVia([limits],via,t?via:null);
    if (!size.legal) throw Error("The selected via diameter and drill do not meet the board's design rules.");
    via.diameter = size.diameter; via.drill = size.drill;
    const final = resolver.viaLimits(via.net,via,at,span);
    const land = via.stackMode ? minDiameter(via,keysOf(doc,via,opt.defs)) : via.diameter;
    if (!globalThis.Waffle.viaSize([final],via,true).legal || (land-via.drill)/2 < final.ring-EPS)
      throw Error("The selected via does not meet the design rules on every layer of its span.");
    return via;
  }
  function exportLibrary(doc) {return JSON.stringify({format:"atrium-via-templates", version:1, ...cleanLibrary(library(doc))}, null, 2);}
  // The templates of a via template file. It can have any name of a layer.
  function readLibrary(text) {
    const raw = typeof text === "string" ? globalThis.Waffle.readJSON(text, "via template file") : text;
    if (raw?.format !== "atrium-via-templates") throw Error("Choose a Waffle via template file.");
    return cleanLibrary(WaffleLayers.readSettings({viaTemplates:raw}).viaTemplates);
  }
  function importLibrary(doc, text, mode = "merge") {
    const lib = readLibrary(text), target = library(doc, true);
    if (mode === "replace") {target.list = lib.list; target.defaults = lib.defaults; return lib.list.length;}
    for (const t of lib.list) {target.list = target.list.filter(x => x.id !== t.id); target.list.push(t);}
    return lib.list.length;
  }
  function describe(t, fmt = v => round(v) + " mm") {
    const parts = [fmt(t.diameter) + " / " + fmt(t.drill)];
    if (t.fromLayer) parts.push(t.fromLayer + "–" + t.toLayer);
    if (t.microvia) parts.push("µvia");
    if (modeOf(t) !== "simple") parts.push(modeOf(t) === "tmb" ? "T-M-B" : "Full stack");
    if (t.ipc4761 && t.ipc4761 !== "none") parts.push("IPC " + ipcCode(t));
    else if (t.tent) parts.push(t.tent.top && t.tent.bottom ? "tented" : t.tent.top === false && t.tent.bottom === false ? "open" : "tent " + (t.tent.top ? "top" : "bottom"));
    if (t.viaInPad) parts.push("via-in-pad");
    const bds = backdrillsOf(t);
    if (bds.length === 2) parts.push("back-drill both sides");
    else if (bds.length === 1) parts.push("back-drill " + bds[0].side);
    return parts.join(" · ");
  }

  // ---------------------------------------------------------------- canvas marks
  // A via on the board is its copper ring and one dark drill (canvas.js drawPad). Once the drill is
  // 6 px across, a filled or plugged via shows its drill closed (a lighter, filled disc; copper-toned
  // when capped) and a back-drilled via a thin ring at the drill's edge. Tenting draws nothing: it is
  // the common case, and the inspector, the hover line and the cross-section show it.
  function hasMark(via) {
    const t = ipcOf(via);
    return !!(t.filled || t.plugged || via.backdrill);
  }
  const MARK_DRILL_PX = 6;
  function markGeometry(via) {
    const t = ipcOf(via), diameter = via.drill || 0;
    const fill = t.filled || t.plugged ? (t.capped ? "#b58a4c" : "#6e737a") : null;
    const ring = via.backdrill ? "#e06c75" : null;
    if (!diameter || (!fill && !ring)) return null;
    return {diameter, fill, ring, ringWidth: diameter * .08, minRingPx: 1, minDrillPx: MARK_DRILL_PX};
  }
  function paintMarks(ctx, via, scale, record) {
    const shown = (via.drill || 0) * scale >= MARK_DRILL_PX;
    if (!shown && !record) return;
    const mark = markGeometry(via);
    if (!mark) return;
    record?.(via, mark);
    if (!shown) return;
    const r = mark.diameter / 2;
    ctx.save();
    if (mark.fill) {
      ctx.beginPath(); ctx.arc(via.x, via.y, r, 0, Math.PI * 2);
      ctx.fillStyle = mark.fill; ctx.fill();
    }
    if (mark.ring) {
      ctx.lineWidth = Math.max(mark.minRingPx / scale, mark.ringWidth);
      ctx.strokeStyle = mark.ring; ctx.beginPath(); ctx.arc(via.x, via.y, Math.max(0, r - ctx.lineWidth / 2), 0, Math.PI * 2); ctx.stroke();
    }
    ctx.restore();
  }

  // ---------------------------------------------------------------- cross-section SVG
  const COLORS = {copper:"#c8893a", copperCut:"#6b4a26", core:"#55613f", prepreg:"#6b7a4c", mask:"#2f7a45", hole:"#1b1c1e", fill:"#9aa0a6", cap:"#e0a458", stub:"#e06c75", back:"#2a1c1f"};
  // XML text and double-quoted attributes; control characters are not allowed in XML 1.0.
  const esc = s => String(s).replace(/[&<>"]/g, c => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", "\"":"&quot;"}[c])).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  // section(via, board, defs, {format, expansion}) -> SVG markup (string). Layer
  // heights scale proportionally from the stack so thin copper stays visible and
  // the via cross-section fills its vertical stage naturally.
  function section(via, source, defs, o = {}) {
    const fmt = o.format || (v => round(v) + ""), M = measure(via, source, defs), P = M.physical;
    const rows = P.layers.filter(l => l.t > 0 && l.type !== "Overlay" && l.type !== "Surface Finish");
    const W = 340, X0 = 42, X1 = 200, cx = (X0 + X1) / 2, RX = 208;
    const dielTotal = rows.filter(l => !l.copper && l.type !== "Solder Mask").reduce((s, l) => s + l.t, 0) || 1;
    const targetDiel = Math.max(120, Math.min(185, dielTotal * 120));
    const hOf = l => l.copper ? 14 : l.type === "Solder Mask" ? 11 : Math.max(18, Math.min(176, (l.t / dielTotal) * targetDiel));
    let y = 28;
    const Y = new Map();
    for (const l of rows) {Y.set(l, {y, h:hOf(l)}); y += hOf(l);}
    const bodyTop = 28, bodyEnd = y;
    const spanD = Math.max(via.diameter || .5, ...Object.values(via.padStack || {}).map(r => r.diameter || 0), ...backdrillsOf(via).map(b => b.diameter || 0), (via.drill || 0) + BACKDRILL_OVERSIZE);
    const k = 114 / spanD, half = d => d * k / 2, n = v => Math.round(v * 10) / 10;
    const [a, b] = spanOf(via), A = P.copper.get(a), B = P.copper.get(b);
    const zy = z => {for (const l of rows) {const r = Y.get(l); if (z <= l.z + l.t + 1e-9) return r.y + r.h * Math.max(0, Math.min(1, (z - l.z) / (l.t || 1)));} return bodyEnd;};
    const yTop = A && Y.get(A) ? Y.get(A).y : zy(M.top), yBot = B && Y.get(B) ? Y.get(B).y + Y.get(B).h : zy(M.bottom);
    const parts = [], drill = half(via.drill || 0), wall = Math.max(2, Math.min(5, drill * .2)), t = ipcOf(via);
    const rect = (x, y0, w, h, attrs) => parts.push("<rect x=\"" + n(x) + "\" y=\"" + n(y0) + "\" width=\"" + n(Math.max(0, w)) + "\" height=\"" + n(Math.max(0, h)) + "\" " + attrs + "/>");
    const lineEl = (x1, y1, x2, y2, attrs) => parts.push("<line x1=\"" + n(x1) + "\" y1=\"" + n(y1) + "\" x2=\"" + n(x2) + "\" y2=\"" + n(y2) + "\" " + attrs + "/>");
    const text = (x, y0, str, cls, anchor, extra = "") => parts.push("<text x=\"" + n(x) + "\" y=\"" + n(y0) + "\" class=\"" + cls + "\"" + (anchor ? " text-anchor=\"" + anchor + "\"" : "") + (extra ? " " + extra : "") + ">" + esc(str) + "</text>");
    // Top pad diameter callout
    const topD = diameterOn(via, a);
    if (topD > 0) {
      const rTop = half(topD);
      lineEl(cx - rTop, 16, cx + rTop, 16, "class=\"vs-guide\"");
      lineEl(cx - rTop, 12, cx - rTop, 25, "class=\"vs-guide\"");
      lineEl(cx + rTop, 12, cx + rTop, 25, "class=\"vs-guide\"");
      text(cx, 11, "Pad ⌀ " + fmt(topD), "vs-dim", "middle");
    }
    // Board layers with their names and per-layer pad diameters on the right.
    for (const l of rows) {
      const r = Y.get(l), mid = r.y + r.h / 2 + 3.5;
      if (l.copper) {
        rect(X0, r.y, X1 - X0, r.h, "fill=\"" + COLORS.copper + "\" opacity=\".22\"");
        const d = diameterOn(via, l.key), cut = !d && backdrilled(via, l.key);
        const showDia = d > 0 && (l.key !== a && l.key !== b || modeOf(via) !== "simple");
        const named = !cut && !showDia && l.name && !new RegExp("^" + l.key + "( layer)?$", "i").test(l.name) ? " · " + l.name : "";
        if (cut) parts.push("<text x=\"" + n(RX) + "\" y=\"" + n(mid) + "\" class=\"vs-lbl vs-cu\">" + esc(l.key) + " · <tspan class=\"vs-warn\">cut</tspan></text>");
        else if (showDia) parts.push("<text x=\"" + n(RX) + "\" y=\"" + n(mid) + "\" class=\"vs-lbl vs-cu\">" + esc(l.key) + "<tspan class=\"vs-dim\"> · ⌀" + esc(fmt(d)) + "</tspan></text>");
        else text(RX, mid, (l.key + named).slice(0, 14), "vs-lbl vs-cu");
      } else if (l.type === "Solder Mask") {
        rect(X0, r.y, X1 - X0, r.h, "fill=\"" + COLORS.mask + "\"");
        text(RX, mid, "Mask", "vs-lbl");
      } else {
        rect(X0, r.y, X1 - X0, r.h, "fill=\"" + (l.dielectric === "Prepreg" ? COLORS.prepreg : "url(#vs-core)") + "\" opacity=\".65\"");
        if (r.h >= 24) {
          text(RX, mid - 5, l.dielectric || "Core", "vs-lbl");
          text(RX, mid + 7, fmt(l.t), "vs-lbl");
        } else if (r.h >= 14) text(RX, mid, fmt(l.t), "vs-lbl");
      }
    }
    // Drill hole, fill or plug, plating walls and caps.
    const drillStr = "⌀ " + fmt(via.drill || 0), innerW = 2 * (drill - wall), lblW = drillStr.length * 6 + 8;
    const fitsInside = drill > 0 && innerW >= lblW && yBot - yTop >= 36;
    if (drill > 0) {
      rect(cx - drill, yTop, 2 * drill, yBot - yTop, "fill=\"" + COLORS.hole + "\"");
      if (t.filled) rect(cx - drill + wall, yTop, 2 * drill - 2 * wall, yBot - yTop, "fill=\"url(#vs-hatch)\"");
      else if (t.plugged) {
        const sides = via.ipcSides || "both", depth = (yBot - yTop) * .3;
        if (sides !== "bottom") rect(cx - drill + wall, yTop, 2 * drill - 2 * wall, depth, "fill=\"url(#vs-hatch)\"");
        if (sides !== "top") rect(cx - drill + wall, yBot - depth, 2 * drill - 2 * wall, depth, "fill=\"url(#vs-hatch)\"");
      }
      rect(cx - drill, yTop, wall, yBot - yTop, "fill=\"" + COLORS.copper + "\"");
      rect(cx + drill - wall, yTop, wall, yBot - yTop, "fill=\"" + COLORS.copper + "\"");
      if (fitsInside) {
        const my = (yTop + yBot) / 2;
        if (t.filled || t.plugged) {
          const pw = Math.min(innerW - 2, lblW), ph = 14;
          rect(cx - pw / 2, my - ph / 2, pw, ph, "rx=\"3\" fill=\"" + COLORS.hole + "\"");
          text(cx, my + 3.5, drillStr, "vs-hole-lbl", "middle", "fill=\"#ffffff\"");
        } else {
          lineEl(cx - drill + wall + 2, my + 2, cx + drill - wall - 2, my + 2, "stroke=\"#fff\" stroke-opacity=\".75\" stroke-width=\"1\"");
          text(cx, my - 2, drillStr, "vs-hole-lbl", "middle", "fill=\"#ffffff\"");
        }
      }
    }
    // Lands per copper layer.
    for (const l of rows) {
      if (!l.copper) continue;
      const r = Y.get(l), d = diameterOn(via, l.key);
      if (d > 0) {
        rect(cx - half(d), r.y, half(d) - drill, r.h, "fill=\"" + COLORS.copper + "\"");
        rect(cx + drill, r.y, half(d) - drill, r.h, "fill=\"" + COLORS.copper + "\"");
      }
    }
    // Total board thickness bracket on the left.
    const bx = 20, bMid = (bodyTop + bodyEnd) / 2;
    lineEl(bx, bodyTop, bx, bodyEnd, "class=\"vs-guide\"");
    lineEl(bx - 4, bodyTop, bx + 4, bodyTop, "class=\"vs-guide\"");
    lineEl(bx - 4, bodyEnd, bx + 4, bodyEnd, "class=\"vs-guide\"");
    text(bx - 8, bMid, "Board " + fmt(P.total), "vs-lbl", "middle", "transform=\"rotate(-90 " + n(bx - 8) + " " + n(bMid) + ")\"");
    // Back-drill(s): the oversize tool path(s) and remaining stub(s).
    for (const bd of M.backdrills || []) {
      const r = half(bd.drill), y0 = zy(Math.min(bd.start, bd.end)), y1 = zy(Math.max(bd.start, bd.end));
      rect(cx - r, y0, 2 * r, Math.max(1, y1 - y0), "fill=\"" + COLORS.back + "\" stroke=\"" + COLORS.stub + "\" stroke-dasharray=\"3 2\"");
      const stop = P.copper.get(bd.stopLayer), sr = stop && Y.get(stop);
      if (sr) {
        const sy = bd.side === "top" ? sr.y : sr.y + sr.h, ey = bd.side === "top" ? y1 : y0;
        rect(cx - drill, Math.min(sy, ey), 2 * drill, Math.max(1.5, Math.abs(ey - sy)), "fill=\"" + COLORS.stub + "\" opacity=\".85\"");
      }
    }
    // Solder mask over or around the via on each outer side.
    for (const side of ["top", "bottom"]) {
      if (!(side === "top" ? a === P.keys[0] : b === P.keys.at(-1))) continue;
      const m = maskOpening(via, side, finite(o.expansion) ? o.expansion : 0.1016);
      const maskRow = side === "top" ? rows.find(l => l.type === "Solder Mask" && l.z < (A?.z ?? 0) + 1e-9) : [...rows].reverse().find(l => l.type === "Solder Mask" && l.z >= (B ? B.z + B.t : M.bottom) - 1e-9);
      if (!maskRow || m.open === false) continue;
      const r = Y.get(maskRow), w = half(m.diameter || m.land || via.diameter);
      rect(cx - w, r.y, 2 * w, r.h, "class=\"vs-open\"" + (m.open === null ? " stroke=\"" + COLORS.mask + "\" stroke-dasharray=\"2 2\"" : ""));
    }
    // Copper caps over filled holes (Type VII) sit on top of the mask opening.
    if (drill > 0 && t.capped) {
      if (a === P.keys[0]) rect(cx - drill, yTop - 3, 2 * drill, 3.5, "fill=\"" + COLORS.cap + "\" stroke=\"#fff3\"");
      if (b === P.keys.at(-1)) rect(cx - drill, yBot - .5, 2 * drill, 3.5, "fill=\"" + COLORS.cap + "\" stroke=\"#fff3\"");
    }
    let ly = bodyEnd + 18;
    if (drill > 0 && !fitsInside) {
      const dy = bodyEnd + 10;
      lineEl(cx - drill, dy, cx + drill, dy, "class=\"vs-guide\"");
      lineEl(cx - drill, dy - 4, cx - drill, dy + 4, "class=\"vs-guide\"");
      lineEl(cx + drill, dy - 4, cx + drill, dy + 4, "class=\"vs-guide\"");
      text(cx, dy + 13, "Drill " + drillStr, "vs-dim", "middle");
      ly = dy + 31;
    }
    // Compact legend beneath the board, centred at W / 2 and wrapped before clipping.
    const wrapLegend = (s, max = 50) => {
      if (s.length <= max) return [s];
      const out = [];
      let cur = s;
      while (cur.length > max) {
        let split = cur.lastIndexOf(", ", max);
        if (split < 12) split = cur.lastIndexOf(" · ", max);
        if (split < 12) split = cur.lastIndexOf(" ", max);
        if (split < 12) break;
        const sep = cur.startsWith(", ", split) ? 2 : cur.startsWith(" · ", split) ? 3 : 1;
        out.push(cur.slice(0, split));
        cur = cur.slice(split + sep);
      }
      if (cur) out.push(cur);
      return out;
    };
    const rawLines = [
      (t.id === "none" ? "No IPC-4761 type" : "IPC-4761 " + ipcCode(via) + " · " + t.label.replace(/^Type \S+ · /, "")) + (via.viaInPad ? " · via-in-pad" : ""),
      "Mask: " + maskWord(maskOpening(via, "top", 0)) + " top, " + maskWord(maskOpening(via, "bottom", 0)) + " bottom"
    ];
    for (const bd of M.backdrills || []) rawLines.push("Back-drill ⌀" + fmt(bd.drill) + " from " + bd.side + ", " + fmt(bd.depth) + " deep, stub ≤ " + fmt(bd.stubMax));
    for (const raw of rawLines) for (const line of wrapLegend(raw)) {text(W / 2, ly, line, "vs-legend", "middle"); ly += 14;}
    const H = ly - 4;
    parts.unshift("<svg xmlns=\"http://www.w3.org/2000/svg\" class=\"vs-svg\" viewBox=\"0 0 " + W + " " + H + "\" role=\"img\" aria-label=\"Via cross-section\">",
      "<defs><pattern id=\"vs-hatch\" width=\"5\" height=\"5\" patternUnits=\"userSpaceOnUse\" patternTransform=\"rotate(45)\"><rect width=\"5\" height=\"5\" fill=\"" + COLORS.fill + "\"/><line x1=\"0\" y1=\"0\" x2=\"0\" y2=\"5\" stroke=\"#6c7177\" stroke-width=\"2\"/></pattern>" +
      "<pattern id=\"vs-core\" width=\"8\" height=\"8\" patternUnits=\"userSpaceOnUse\" patternTransform=\"rotate(45)\"><rect width=\"8\" height=\"8\" fill=\"" + COLORS.core + "\"/><line x1=\"0\" y1=\"0\" x2=\"0\" y2=\"8\" stroke=\"#3e4a2d\" stroke-opacity=\".45\" stroke-width=\"1.4\"/></pattern></defs>");
    parts.push("</svg>");
    return parts.join("");
  }
  const maskWord = m => m.diameter === 0 && m.source === "inner" ? "none" : m.open === null ? "per output" : m.open ? "open" : "tented";

  globalThis.WaffleResolvedLand?.setViaLandProvider?.(padOn);
  const exported = Object.freeze({MODES, SHAPES, IPC, BUILTIN, MICRO_DRILL, copperIndex, spanOf, spanKind, inSpan, keysOf, modeOf, padOn, diameterOn, minDiameter, extremes,
    display, sync, setMode, backdrillsOf, setBackdrillSide, patchBackdrillSide, defaultBackdrillStop, backdrilled, covered, ipcCode, maskOpening, implications, isMicrovia, drillSpans, backdrillStop, physical, measure, ringRule, validate, check,
    cleanTemplate, applyTemplate, fromVia, cleanLibrary, readLibrary, library, templates, find, addTemplate, updateTemplate, duplicateTemplate, removeTemplate,
    setDefault, defaultFor, place, exportLibrary, importLibrary, describe, hasMark, markGeometry, paintMarks, section,
    hdi:Object.freeze({cleanConfig:cleanHdi, config:hdiConfig, set:setHdi, name:hdiName, stages, laminations, spanStatus, recommendedPairs, applyPairs,
      usableSpans, chain, routeSpan, smdPads, viasInPads, stacks:viaStacks, drc:hdiDrc, notes:hdiNotes, laserLike}),
    // Shared with viastack-ui.js.
    EPS, IPC_IDS, FIELDS, TEMPLATES, plain, round, copy, layersIn, ipcOf, ipcApplies});
  WaffleKernelHost.provide("viaStack", exported);
  return exported;
})();
