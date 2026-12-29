"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleResolvedLand && typeof require === "function") require("./resolved-land.js");
if (!globalThis.WaffleLandContours && typeof require === "function") require("./land-contours.js");

// Solder-mask openings have a physical face and an authored policy. Every
// consumer settles that policy against the Gerber output settings, else DEFAULTS.
globalThis.WaffleMaskOpenings = (() => {
  const Host = globalThis.WaffleKernelHost;
  const FACES = Object.freeze(["Top", "Bottom"]);
  const DEFAULTS = Object.freeze({maskExpansion:.1016,pasteExpansion:0,tentVias:true,overrideExpansions:false});

  const L = globalThis.WaffleResolvedLand;
  const padFaces = (layer, drill, copper) => FACES.includes(layer) ? [layer] :
    layer === "Multi" || drill > 0 && !copper ? FACES : [];
  const padLand = (item, face) => L.geometry(item, face) ??
    {...L.profile("circle",0,0,item.angle), x:item.x, y:item.y};

  const C=WaffleLandContours, expandPad=C.expand;
  const own = (item, field) => Number.isFinite(item?.[field]) ? item[field] : undefined;
  const sideOf = face => face === "Top" ? "top" : "bottom";
  function paste(item, parent, face, land, rule) {
    if (!land || item.drill > 0 || item.noPaste || !FACES.includes(face)) return [];
    const {at,angle,mirror} = L.place(land,parent);
    const windows = Array.isArray(item.pasteApertures) ? item.pasteApertures.filter(q => q?.w > 0 && q.h > 0 && Number.isFinite(q.x) && Number.isFinite(q.y)) : [];
    if(windows.length)return windows.map(q=>({
      at:Waffle.world([q.x,q.y],{x:at[0],y:at[1],angle,mirror}), pad:L.profile("rect",q.w,q.h,angle),
      expand:"paste",expandBy:0
    }));
    const ruleExpand = rule?.(item, parent, face);
    return [{at, pad:placedProfile(land,parent), expand:"paste",expandBy:own(item,"pasteExpansion"),
      ruleExpand:Number.isFinite(ruleExpand)?ruleExpand:undefined}];
  }
  function placedProfile(g,parent) {
    const {angle,mirror} = L.place(g,parent);
    return {...g,angle,...(mirror&&g.poly?{poly:g.poly.map(([x,y])=>[-x,y])}:null)};
  }
  function rulesFor(board, project, kind = "solder") {
    const R = Host.get("rulesEngine");
    if (!R?.maskRuleResolver) return null;
    const stored = project?.rules || board?.rules ? R.stored(board, project) : null;
    // The rule engine synthesizes its generic mask default for a v1 or
    // missing rule book. Only fabrication uses that default in this case.
    return {
      find: stored && stored.version !== 1 ? R.maskRuleResolver(board, kind, {project}) : null,
      defaultExpansion: R.types[kind === "paste" ? "pasteMask" : "solderMask"].fields.find(field => field.key === "expansion").def
    };
  }

  function candidate(item, parent, face, rules, open) {
    const rule = rules?.find?.(item, parent, face);
    return {
      open, face, rule: rule?.name,
      ownExpansion: own(item, "maskExpansion"),
      ruleExpansion: rule?.expansion,
      ruleTent: open == null ? rule?.[face === "Top" ? "tentTop" : "tentBottom"] : undefined
    };
  }

  function pad(item, parent, face, rules) {
    const tent = item.tent?.[sideOf(face)];
    return tent === true ? null : candidate(item, parent, face, rules, tent === false ? true : null);
  }

  function via(item, parent, face, rules, span) {
    const side = sideOf(face);
    const VS = Host.get("viaStack"), diameter = item.diameter || item.w;
    if (!(diameter > 0)) return null;
    const [from, to] = span || VS?.spanOf(item) || [item.fromLayer || "Top", item.toLayer || "Bottom"];
    if (from !== face && to !== face) return null;
    // Preserve fabrication's span fallback for an unresolved pair, as well
    // as saved vias that used w in place of diameter.
    const via = diameter === item.diameter && (!span || (from === item.fromLayer && to === item.toLayer)
      || (to === item.fromLayer && from === item.toLayer)) ? item : {...globalThis.WafflePackedBoard.plain(item), diameter, fromLayer: from, toLayer: to};
    const tent = via.tent?.[side];
    const opening = VS?.maskOpening(via, side, 0) ?? {land: diameter, open: typeof tent === "boolean" ? !tent : null};
    if (opening.open === false || !(opening.land > 0)) return null;
    return {...candidate(item, parent, face, rules, opening.open), land: opening.land, via: true};
  }

  function* maskSeeds(item,parent,faces,rules,span){
    for(const face of faces){
      const mask=item.kind==="via"?via(item,parent,face,rules,span):pad(item,parent,face,rules);
      if(!mask)continue;
      const land=mask.via?{...L.profile("circle",mask.land,mask.land,0),x:item.x,y:item.y}:padLand(item,face);
      yield {mask,land};
    }
  }

  // The faces a pad or via can open the mask on where it lies, each with the copper layer whose land shows there:
  // [face, layer]. `region` is the one of a rigid-flex board that holds its centre (regionOf), or null. A face opens only
  // where the region has a mask on it, and over the outer layer the region has there. A drilled pad on a layer that is no
  // copper opens the faces it opens on a board of one stack: its hole goes through. `cover`, for a reader of all that is
  // open over copper: also where the region has a coverlay and no mask, as [face, face, true]. The coverlay opens for the
  // land of the face as drawn (rigid-flex.js coverlayOpenings), and its film is written there.
  const regionOf=(regions,item,parent)=>regions&&regions.regionAt(L.padCenter(item,parent));
  function facesIn(region,item,parent,cover=false){
    const via=item.kind==="via",layer=WaffleLayers.padLayer(parent,item),copper=WaffleLayers.index(layer)>=0,faces=via?FACES:padFaces(layer,item.drill,copper);
    if(!region)return faces.map(face=>[face,face]);
    const coverlay=face=>cover&&!region.mask[face]&&region.coverlay[face];
    return FACES.filter(face=>region.mask[face]||coverlay(face)).map(face=>[face,face==="Top"?region.copper[0]:region.copper.at(-1)])
      .filter(([face,outer])=>outer===face||!via&&!copper&&layer!=="Multi"?faces.includes(face):outer&&WaffleLayers.onLayer(via?"Multi":layer,outer,item))
      .map(open=>coverlay(open[0])?[open[0],open[1],true]:open);
  }
  // The opening of a coverlay in place of a mask's, grown by `growth` (the Flex Build rule's), or null where the pad or via
  // is covered.
  const inCoverlay=(mask,growth)=>mask&&!decide(mask,DEFAULTS).covered?{...mask,coverlay:true,ownExpansion:growth}:null;
  // growth: with a number, also the openings of a coverlay (facesIn).
  function* seedsIn(region,item,parent,rules,span,growth=null){
    for(const [face,outer,coverlay] of facesIn(region,item,parent,growth!=null)){
      if(coverlay){
        if(outer===face){for(const {mask,land} of maskSeeds(item,parent,[face],rules,span)){const open=inCoverlay(mask,growth);if(open)yield {mask:open,land};}}
        else if(item.kind!=="via"){const open=inCoverlay(pad(item,parent,face,rules),growth);if(open)yield {mask:open,land:padLand(item,outer)};}
        else{
          const back=WaffleLayers.backdrillOn(item,outer),diameter=back?back.drill:L.geometry(item,outer)?.w;
          const backdrill=back?{from:sideOf(face),toLayer:face==="Top"?"Bottom":"Top",diameter}:undefined;
          if(diameter>0)for(const {mask,land} of maskSeeds({...globalThis.WafflePackedBoard.plain(item),diameter,fromLayer:"Top",toLayer:"Bottom",stackMode:undefined,padStack:undefined,backdrill},parent,[face],rules)){
            const open=inCoverlay(mask,growth);if(open)yield {mask:open,land};
          }
        }
        continue;
      }
      if(outer===face){yield* maskSeeds(item,parent,[face],rules,span);continue;}
      if(item.kind!=="via"){const mask=pad(item,parent,face,rules);if(mask)yield {mask,land:padLand(item,outer)};continue;}
      // A back-drill that takes the outer land away leaves its own hole to open over, as on the main stack (maskOpening).
      const back=WaffleLayers.backdrillOn(item,outer),diameter=back?back.drill:L.geometry(item,outer)?.w;
      const backdrill=back?{from:sideOf(face),toLayer:face==="Top"?"Bottom":"Top",diameter}:undefined;
      if(diameter>0)yield* maskSeeds({...globalThis.WafflePackedBoard.plain(item),diameter,fromLayer:"Top",toLayer:"Bottom",stackMode:undefined,padStack:undefined,backdrill},parent,[face],rules);
    }
  }

  // Whether the opening is covered, and what decided it: by "own" (the object's
  // tenting or IPC-4761 type), "rule" (named), "coverlay" (inCoverlay) or "export" (the output settings).
  function decide(opening, policy) {
    if (opening.coverlay) return {covered: false, by: "coverlay"};
    const respectRules = !policy.overrideExpansions;
    if (opening.open != null) return {covered: !opening.open, by: "own"};
    if (respectRules && typeof opening.ruleTent === "boolean") return {covered: opening.ruleTent, by: "rule", rule: opening.rule};
    if (opening.via) return {covered: !!((opening.face === "Top" ? policy.tentTop : policy.tentBottom) ?? policy.tentVias), by: "export"};
    return opening.ownExpansion != null ? {covered: false, by: "own"} : respectRules && opening.ruleExpansion != null ?
      {covered: false, by: "rule", rule: opening.rule} : {covered: false, by: "export"};
  }

  // Null is a covered or collapsed aperture. Each expansion is in board millimetres.
  function aperture(opening, land, policy, ruleDefault) {
    if (decide(opening, policy).covered) return null;
    const respectRules = !policy.overrideExpansions;
    const expansion = opening.ownExpansion ?? (respectRules ? opening.ruleExpansion ?? ruleDefault : undefined) ?? policy.maskExpansion;
    return expandPad(land, expansion);
  }

  // The same resolved mask or stencil aperture feeds Gerber, IPC and ODB.
  function plotPad(f,o) {
    if(f.mask)return aperture(f.mask,f.pad,o,f.ruleDefault);
    const expansion=f.expandBy??(!o.overrideExpansions?f.ruleExpand:undefined)??(f.expand==="paste"?o.pasteExpansion:f.expand==="mask"?o.maskExpansion:0);
    return expandPad(f.pad,expansion);
  }

  function rulesForView(doc,project){
    return {mask:rulesFor(doc,project),paste:Host.get("rulesEngine")?.expansionResolver?.(doc,"paste",{project})};
  }

  function collect({item,doc,project,defs,defaults,layers,landRules,emit,nominal}){
    if(!item)return;
    const part=item.kind==="part"?item:null;
    if(!part&&item.kind!=="pad"&&item.kind!=="via")return;
    const pads=part?L.readDefinition(defs,part.def,doc,part)?.footprint?.pads:[item];
    if(!pads?.length)return;
    const policy={...DEFAULTS,...defaults};
    const regions=WaffleLayers.regionsOf(doc),rules=landRules??rulesForView(doc,project),copper=layers.filter(l=>l.kind==="copper").map(l=>l.name);
    function flash(land,parent){
      const {at,angle,mirror}=L.place(land,parent);
      return {kind:"flash",aperture:C.aperture(land),at,clockwiseDegrees:angle,mirrorLocalX:mirror};
    }
    for(let i=0;i<pads.length;i++){
      const p=pads[i],member=part?["pad",String(i)]:[],roleLayer=WaffleLayers.padLayer(part,p),net=L.padNet(p,part)||null;
      const source=L.geometry(p);
      if(source)nominal(member,flash(source,part));
      const here=WaffleLayers.holeLayers(p,part,doc,regions);
      for(const layer of here??copper){
        if(!WaffleLayers.onLayer(roleLayer,layer,p))continue;
        const land=C.film(p,layer,copper);
        if(land)emit(member,"land",layer,flash(land,part),{net});
      }
      if(source&&!p.drill){
        const role=/silk/i.test(roleLayer)?"legend":/ mask$/.test(roleLayer)?"mask":/ paste$/.test(roleLayer)?"paste":null;
        if(role)emit(member,role,roleLayer,flash(source,part),{net});
      }
      const reg=regionOf(regions,p,part);
      for(const {mask,land} of seedsIn(reg,p,part,rules.mask)){
        if(!land.min&&!(p.drill>0))continue;
        const opening=aperture(mask,land,policy,rules.mask?.defaultExpansion);
        if(opening?.w>0&&opening.h>0)emit(member,"mask",mask.face+" mask",flash(opening,part));
      }
      const pasteFaces=reg?FACES.filter(f=>(f==="Top"?reg.copper[0]:reg.copper.at(-1))===roleLayer):FACES.includes(roleLayer)?[roleLayer]:[];
      for(const pasteFace of pasteFaces)for(const [j,feature] of paste(p,part,pasteFace,L.geometry(p,roleLayer,copper),rules.paste).entries()){
        const land=plotPad(feature,policy);
        if(land)emit([...member,"paste",String(j)],"paste",pasteFace+" paste",{
          kind:"flash",aperture:C.aperture(land),at:feature.at,clockwiseDegrees:land.angle,mirrorLocalX:false
        });
      }
    }
  }

  return Object.freeze({FACES, DEFAULTS, openingShape:L.core, rulesFor, rulesForView, collect, pad, via, maskSeeds, decide, aperture, padShape:(raw,w,h)=>L.shape(raw,w,h,true),
    padGeom:L.profile, padFaces, regionOf, facesIn, inCoverlay, seedsIn, padLand, expandPad, placedProfile, paste, plotPad});
})();
