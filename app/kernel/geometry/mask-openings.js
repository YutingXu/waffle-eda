"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleResolvedLand && typeof require === "function") require("./resolved-land.js");
if (!globalThis.WaffleLandContours && typeof require === "function") require("./land-contours.js");
// Solder-mask and paste openings settled against Gerber output settings or DEFAULTS.
globalThis.WaffleMaskOpenings = (() => {
  const Host = globalThis.WaffleKernelHost, L = globalThis.WaffleResolvedLand, C = WaffleLandContours;
  const FACES = Object.freeze(["Top", "Bottom"]), expandPad = C.expand, sideOf = f => f === "Top" ? "top" : "bottom";
  const DEFAULTS = Object.freeze({maskExpansion: .1016, pasteExpansion: 0, tentVias: true, overrideExpansions: false});
  const own = (item, field) => Number.isFinite(item?.[field]) ? item[field] : undefined;
  const padFaces = (layer, drill, copper) => FACES.includes(layer) ? [layer] : layer === "Multi" || drill > 0 && !copper ? FACES : [];
  const padLand = (item, face) => L.geometry(item, face) ?? {...L.profile("circle", 0, 0, item.angle), x: item.x, y: item.y};
  const outerOf = (region, face) => face === "Top" ? region.copper[0] : region.copper.at(-1);
  const placedProfile = (g, parent) => { const {angle, mirror} = L.place(g, parent); return {...g, angle, ...(mirror && g.poly ? {poly: g.poly.map(([x, y]) => [-x, y])} : null)}; };
  const regionOf = (regions, item, parent) => regions && regions.regionAt(L.padCenter(item, parent));
  const inCoverlay = (mask, growth) => mask && !decide(mask, DEFAULTS).covered ? {...mask, coverlay: true, ownExpansion: growth} : null;
  const rulesForView = (doc, project) => ({mask: rulesFor(doc, project), paste: Host.get("rulesEngine")?.expansionResolver?.(doc, "paste", {project})});
  const pasteFaces = (region, roleLayer) => !region ? (FACES.includes(roleLayer) ? [roleLayer] : [])
    : FACES.filter(f => outerOf(region, f) === roleLayer && (FACES.includes(roleLayer) ? f === roleLayer : !!region.mask[f]));
  function paste(item, parent, face, land, rule) {
    if (!land || item.drill > 0 || item.noPaste || !FACES.includes(face)) return [];
    const {at, angle, mirror} = L.place(land, parent);
    const wins = Array.isArray(item.pasteApertures) ? item.pasteApertures.filter(q => q?.w > 0 && q.h > 0 && Number.isFinite(q.x) && Number.isFinite(q.y)) : [];
    if (wins.length) return wins.map(q => ({at: Waffle.world([q.x, q.y], {x: at[0], y: at[1], angle, mirror}), pad: L.profile("rect", q.w, q.h, angle), expand: "paste", expandBy: 0}));
    const re = rule?.(item, parent, face);
    return [{at, pad: placedProfile(land, parent), expand: "paste", expandBy: own(item, "pasteExpansion"), ruleExpand: Number.isFinite(re) ? re : undefined}];
  }
  function rulesFor(board, project, kind = "solder") {
    const R = Host.get("rulesEngine"); if (!R?.maskRuleResolver) return null;
    const stored = project?.rules || board?.rules ? R.stored(board, project) : null;
    return {find: stored && stored.version !== 1 ? R.maskRuleResolver(board, kind, {project}) : null,
      defaultExpansion: R.types[kind === "paste" ? "pasteMask" : "solderMask"].fields.find(f => f.key === "expansion").def};
  }
  function candidate(item, parent, face, rules, open) {
    const r = rules?.find?.(item, parent, face);
    return {open, face, rule: r?.name, ownExpansion: own(item, "maskExpansion"), ruleExpansion: r?.expansion, ruleTent: open == null ? r?.[face === "Top" ? "tentTop" : "tentBottom"] : undefined};
  }
  const pad = (item, parent, face, rules) => { const t = item.tent?.[sideOf(face)]; return t === true ? null : candidate(item, parent, face, rules, t === false ? true : null); };
  function via(item, parent, face, rules, span) {
    const side = sideOf(face), VS = Host.get("viaStack"), d = item.diameter || item.w; if (!(d > 0)) return null;
    const [from, to] = span || VS?.spanOf(item) || [item.fromLayer || "Top", item.toLayer || "Bottom"];
    if (from !== face && to !== face) return null;
    const sameSpan = !span || from === item.fromLayer && to === item.toLayer || to === item.fromLayer && from === item.toLayer;
    const v = d === item.diameter && sameSpan ? item : {...globalThis.WafflePackedBoard.plain(item), diameter: d, fromLayer: from, toLayer: to};
    const tent = v.tent?.[side], opening = VS?.maskOpening(v, side, 0) ?? {land: d, open: typeof tent === "boolean" ? !tent : null};
    return opening.open === false || !(opening.land > 0) ? null : {...candidate(item, parent, face, rules, opening.open), land: opening.land, via: true};
  }
  function* maskSeeds(item, parent, faces, rules, span) {
    for (const face of faces) {
      const mask = item.kind === "via" ? via(item, parent, face, rules, span) : pad(item, parent, face, rules);
      if (mask) yield {mask, land: mask.via ? {...L.profile("circle", mask.land, mask.land, 0), x: item.x, y: item.y} : padLand(item, face)};
    }
  }
  function facesIn(region, item, parent, cover = false) {
    const isVia = item.kind === "via", layer = WaffleLayers.padLayer(parent, item), cu = WaffleLayers.index(layer) >= 0;
    const faces = isVia ? FACES : padFaces(layer, item.drill, cu);
    if (!region) return faces.map(f => [f, f]);
    const isCov = f => cover && !region.mask[f] && region.coverlay[f];
    return FACES.filter(f => region.mask[f] || isCov(f)).map(f => [f, isCov(f) ? f : outerOf(region, f)])
      .filter(([f, outer]) => outer === f || !isVia && !cu && layer !== "Multi" ? faces.includes(f) : outer && WaffleLayers.onLayer(isVia ? "Multi" : layer, outer, item))
      .map(open => isCov(open[0]) ? [open[0], open[0], true] : open);
  }
  function* seedsIn(region, item, parent, rules, span, growth = null) {
    for (const [face, outer, coverlay] of facesIn(region, item, parent, growth != null)) {
      if (coverlay) { for (const {mask, land} of maskSeeds(item, parent, [face], rules, span)) { const o = inCoverlay(mask, growth); if (o) yield {mask: o, land}; } }
      else if (outer === face) yield* maskSeeds(item, parent, [face], rules, span);
      else if (item.kind !== "via") { const mask = pad(item, parent, face, rules); if (mask) yield {mask, land: padLand(item, outer)}; }
      else {
        const back = WaffleLayers.backdrillOn(item, outer), diameter = back ? back.drill : L.geometry(item, outer)?.w;
        const backdrill = back ? {from: sideOf(face), toLayer: face === "Top" ? "Bottom" : "Top", diameter} : undefined;
        if (diameter > 0) yield* maskSeeds({...globalThis.WafflePackedBoard.plain(item), diameter, fromLayer: "Top", toLayer: "Bottom", stackMode: undefined, padStack: undefined, backdrill}, parent, [face], rules);
      }
    }
  }
  function decide(opening, policy) {
    if (opening.coverlay) return {covered: false, by: "coverlay"};
    const respect = !policy.overrideExpansions;
    if (opening.open != null) return {covered: !opening.open, by: "own"};
    if (respect && typeof opening.ruleTent === "boolean") return {covered: opening.ruleTent, by: "rule", rule: opening.rule};
    if (opening.via) return {covered: !!((opening.face === "Top" ? policy.tentTop : policy.tentBottom) ?? policy.tentVias), by: "export"};
    return opening.ownExpansion != null ? {covered: false, by: "own"} : respect && opening.ruleExpansion != null
      ? {covered: false, by: "rule", rule: opening.rule} : {covered: false, by: "export"};
  }
  const aperture = (o, land, policy, ruleDef) => decide(o, policy).covered ? null
    : expandPad(land, o.ownExpansion ?? (!policy.overrideExpansions ? o.ruleExpansion ?? ruleDef : undefined) ?? policy.maskExpansion);
  const plotPad = (f, o) => f.mask ? aperture(f.mask, f.pad, o, f.ruleDefault)
    : expandPad(f.pad, f.expandBy ?? (!o.overrideExpansions ? f.ruleExpand : undefined) ?? (f.expand === "paste" ? o.pasteExpansion : f.expand === "mask" ? o.maskExpansion : 0));
  function collect({item, doc, project, defs, defaults, layers, landRules, emit, nominal}) {
    const part = item?.kind === "part" ? item : null; if (!item || !part && item.kind !== "pad" && item.kind !== "via") return;
    const pads = part ? L.readDefinition(defs, part.def, doc, part)?.footprint?.pads : [item]; if (!pads?.length) return;
    const policy = {...DEFAULTS, ...defaults}, regions = WaffleLayers.regionsOf(doc);
    const rules = landRules ?? rulesForView(doc, project), copper = layers.filter(l => l.kind === "copper").map(l => l.name);
    const flash = (land, parent) => { const {at, angle, mirror} = L.place(land, parent); return {kind: "flash", aperture: C.aperture(land), at, clockwiseDegrees: angle, mirrorLocalX: mirror}; };
    for (let i = 0; i < pads.length; i++) {
      const p = pads[i], member = part ? ["pad", String(i)] : [], roleLayer = WaffleLayers.padLayer(part, p), net = L.padNet(p, part) || null, source = L.geometry(p);
      if (source) nominal(member, flash(source, part));
      for (const layer of WaffleLayers.holeLayers(p, part, doc, regions) ?? copper) {
        const land = WaffleLayers.onLayer(roleLayer, layer, p) ? C.film(p, layer, copper) : null;
        if (land) emit(member, "land", layer, flash(land, part), {net});
      }
      if (source && !p.drill) { const role = /silk/i.test(roleLayer) ? "legend" : / mask$/.test(roleLayer) ? "mask" : / paste$/.test(roleLayer) ? "paste" : null; if (role) emit(member, role, roleLayer, flash(source, part), {net}); }
      const reg = regionOf(regions, p, part);
      for (const {mask, land} of seedsIn(reg, p, part, rules.mask)) {
        if (!land.min && !(p.drill > 0)) continue;
        const o = aperture(mask, land, policy, rules.mask?.defaultExpansion);
        if (o?.w > 0 && o.h > 0) emit(member, "mask", mask.face + " mask", flash(o, part));
      }
      for (const pf of pasteFaces(reg, roleLayer)) for (const [j, f] of paste(p, part, pf, L.geometry(p, roleLayer, copper), rules.paste).entries()) {
        const land = plotPad(f, policy);
        if (land) emit([...member, "paste", String(j)], "paste", pf + " paste", {kind: "flash", aperture: C.aperture(land), at: f.at, clockwiseDegrees: land.angle, mirrorLocalX: false});
      }
    }
  }
  return Object.freeze({FACES, DEFAULTS, openingShape: L.core, rulesFor, rulesForView, collect, pad, via, maskSeeds, decide, aperture,
    padShape: (raw, w, h) => L.shape(raw, w, h, true), padGeom: L.profile, padFaces, pasteFaces, regionOf, facesIn, inCoverlay, seedsIn, padLand, expandPad, placedProfile, paste, plotPad});
})();
