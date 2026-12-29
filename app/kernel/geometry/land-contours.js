"use strict";

if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleResolvedLand && typeof require === "function") require("./resolved-land.js");
if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("./resolved-geometry-curves.js");
if (!globalThis.WaffleNetTies && typeof require === "function") require("../model/net-ties.js");

// Exact physical aperture and process offsets, loaded for measurement and output.
globalThis.WaffleLandContours=(()=>{
  const Host = globalThis.WaffleKernelHost, L=WaffleResolvedLand;
  const line=(a,b)=>({kind:"line",a,b});
  const arc=(center,radius,start,sweep)=>({kind:"arc",center,radius,start,sweep});
  function aperture(g){
    if(!g || !(g.w>0&&g.h>0))return [];
    const x=g.w/2,y=g.h/2,r=g.r;
    let outer;
    if(g.shape==="circle")outer=[arc([0,0],x,90,-360)];
    else if(g.shape==="ellipse")outer=[WaffleResolvedLand.ellipse(g)];
    else if(r>0){
      const a=x-r,b=y-r,corners=[[a,-b], [a,b], [-a,b], [-a,-b]];
      outer=[];
      for(let i=0;i<4;i++){
        const center=corners[i],start=90-90*i,next=corners[(i+1)%4];
        outer.push(arc(center,r,start,-90));
        if(center[0]!==next[0]||center[1]!==next[1]){
          const d=i<2?r:-r, delta=i%2?[0,d]:[d,0];
          outer.push(line([center[0]+delta[0],center[1]+delta[1]],[next[0]+delta[0],next[1]+delta[1]]));
        }
      }
    }else{
      const poly=L.padPolygon(g);
      outer=poly.map((pt,i)=>line(pt,poly[(i+1)%poly.length]));
    }
    return [{outer,holes:[]}];
  }
  function outline(g,tolerance=.002){
    const area=aperture(g);
    if(!area.length)return [];
    const edges=area[0].outer;
    if(edges.every(edge=>edge.kind==="line"))return edges.map(edge=>edge.a);
    const curves=globalThis.WaffleGeometryCurves;
    return curves.flatten(edges,tolerance).slice(0,-1);
  }
  function expandPad(g, e) {
    if (!e) return g.w > 0 && g.h > 0 ? g : null;
    const w = g.w + 2 * e, h = g.h + 2 * e, min = Math.min(w, h);
    if (!(min > 1e-6)) return null;
    if (g.shape === "custom") {
      const poly = Waffle.offsetPoly(g.poly, e);
      return poly ? {...g, poly, w, h, min} : null;
    }
    const clamp = v => Math.max(0, Math.min(min / 2, v));
    const shape = g.shape === "circle" || g.shape === "obround" ? WaffleResolvedLand.shape("round",w,h) : g.shape;
    const r = shape === "circle" || shape === "obround" ? min/2 : shape === "roundrect" ? clamp(g.r + e) : 0;
    return {...g, shape, w, h, min, r, t: shape === "octagon" ? clamp(g.t + e * (2 - Math.SQRT2)) : 0};
  }
  // Contact records keep the copper layer, placed contour, and a conservative search radius.
  function placedCopper(p, part, copper) {
    const L = WaffleResolvedLand, layer = WaffleLayers.padLayer(part, p);
    const via = p.kind === "via", all = layer === "Multi";
    if (!all && WaffleLayers.index(layer) < 0) return [];
    if (via && !WaffleLayers.copperSpan(p)) return [];
    // An unplated hole's land is copper of its pad's net too (connectivity.js, the DRC), so tracks reach
    // it and silk meets it like any land; none where the drill takes the whole land.
    const keys = via && !copper.here(p, part) ? (all && (p.fromLayer != null || p.toLayer != null || p.backdrill || p.stackMode && p.stackMode !== "simple")
      ? copper() : [layer]) : L.padPlanes(p, layer, copper, part), out = [];
    for (const key of keys) {
      const land = L.geometry(p, key === "Multi" ? undefined : key, all ? keys : undefined);
      if (land && !land.holeOnly) out.push({...L.place(land, part), land, layer: key ?? layer, radius: L.radius(land)});
    }
    return out;
  }
  // The circle a teardrop is drawn from, where the path of a track that starts on a land leaves it (teardrops.js draws
  // it, the flex rules ask whether one fits): the largest inside the land with its centre c on the straight piece the
  // track leaves by, no farther than 2 r from the land's edge. {c, u: the direction, r, room: the length of that piece
  // from c, edge: how far from c it leaves the land}, or null when the path does not start on the land or never leaves it.
  function taper({axis: [a, b], r}, points) {
    const G = WaffleGeometry, off = p => G.pointSegmentDistance(p, a, b);
    if (!(off(points[0]) < r)) return null;
    const n = points.findIndex(p => off(p) >= r);
    if (n < 1) return null;
    const p = points[n - 1], q = points[n], len = Math.hypot(q[0] - p[0], q[1] - p[1]), u = [(q[0] - p[0]) / len, (q[1] - p[1]) / len];
    const at = s => [p[0] + u[0] * s, p[1] + u[1] * s], along = e => (e[0] - p[0]) * u[0] + (e[1] - p[1]) * u[1], beside = e => (e[0] - p[0]) * u[1] - (e[1] - p[1]) * u[0];
    if (a[0] === b[0] && a[1] === b[1]) return {c: at(along(a)), u, r: r - Math.abs(beside(a)), room: len - along(a), edge: r - Math.abs(beside(a))};
    // Nearest to the spine is where the line crosses it, or beside one of its ends; of equals, the one nearer the edge.
    const da = beside(a), db = beside(b), spots = [along(a), along(b)];
    if (da * db < 0) spots.push(along(a) + (along(b) - along(a)) * da / (da - db));
    let near = 0, far = len, s = -Infinity, best = Infinity;
    for (const k of spots) { const d = off(at(k)); if (d < best - 1e-9 || d < best + 1e-9 && k > s) { s = k; best = Math.min(best, d); } }
    while (far - near > 1e-6) { const m = (near + far) / 2; if (off(at(m)) < r) near = m; else far = m; }
    s = Math.max(s, far - 2 * r);
    return {c: at(s), u, r: r - off(at(s)), room: len - s, edge: far - s};
  }
  function ellipseSegment({land,at,angle,mirror}, a, b) {
    const A = Waffle, L = WaffleResolvedLand, G = WaffleGeometry;
    const rx = land.w / 2, ry = land.h / 2;
    const local = ([x,y]) => {
      const [u,v] = A.rotate([x-at[0], y-at[1]], -angle);
      return [mirror ? -u : u, v];
    };
    const first = local(a), last = local(b);
    /** @type {(point: Point) => [number, number]} */
    const scaled = ([x,y]) => [x/rx,y/ry];
    // In unit-circle coordinates this point decides intersection with the finite segment.
    const closest = G.projectPointOnSegment([0,0], scaled(first), scaled(last));
    const frame = {x:at[0], y:at[1], angle, mirror};
    if (Math.hypot(...closest) <= 1) return {d:0, at:A.world([closest[0]*rx,closest[1]*ry],frame)};
    const dx = last[0]-first[0], dy = last[1]-first[1], length = Math.hypot(dx,dy);
    if (length) {
      const nx = -dy/length, ny = dx/length, side = nx*first[0]+ny*first[1];
      const support = Math.hypot(nx*rx,ny*ry);
      // An exterior stationary pair is the ellipse's support point and its projection on the line.
      if (Math.abs(side) > support) {
        const k = Math.sign(side)/support, x = k*nx*rx*rx, y = k*ny*ry*ry;
        const t = ((x-first[0])*dx+(y-first[1])*dy)/(length*length);
        if (t >= 0 && t <= 1) return {d:Math.abs(side)-support, at:[a[0]+t*(b[0]-a[0]),a[1]+t*(b[1]-a[1])]};
      }
    }
    const da = L.distance(land,a,at,angle,mirror), db = L.distance(land,b,at,angle,mirror);
    return da <= db ? {d:da,at:a} : {d:db,at:b};
  }
  const landCore = ({land,at,angle,mirror}) => WaffleResolvedLand.core(land,at,angle,mirror);
  // Distance to filled copper and a witness on the queried segment.
  function segmentDistance(placed, a, b) {
    const G = WaffleGeometry;
    if (placed.land.shape === "ellipse") return ellipseSegment(placed,a,b);
    const {core,r} = landCore(placed);
    if (core.length <= 2) {
      const c = G.closestSegments(a,b,core[0],core.at(-1));
      return {d:Math.max(0,c.d-r),at:c.pa};
    }
    if (G.inRing(a,core)) return {d:0,at:a};
    if (G.inRing(b,core)) return {d:0,at:b};
    let best = {d:Infinity,at:null};
    for (let i=0, j=core.length-1; i<core.length; j=i++) {
      const {d,pa} = G.closestSegments(a,b,core[j],core[i]);
      if (d <= r) return {d:0,at:pa};
      if (d-r < best.d) best = {d:d-r,at:pa};
    }
    return best;
  }
  function strokeContact(placed, a, b, radius) {
    const {d,at} = segmentDistance(placed,a,b);
    if (d <= radius) return at;
    // Bound the roundoff from board-space subtraction and rotation at the input scale.
    let scale = Math.max(placed.land.w,placed.land.h,radius);
    for (const [x,y] of [placed.at,a,b]) scale = Math.max(scale,Math.abs(x),Math.abs(y));
    return d-radius <= 8*Number.EPSILON*scale ? at : null;
  }
  // The copper layers of a board, read once for all of a reader's pads and vias: call it for the list. `here` is
  // WaffleLayers.holeLayers of a pad or via on that board: padPlanes and placedCopper need it to leave out the lands on
  // layers the hole's region has not.
  function copperLookup(doc, defs) {
    let keys, regions;
    const copper = () => keys ??= Host.get("stackup")?.copperLayers?.(doc, defs) ||
      doc.stackup?.layers?.map(l => l.key).filter(k => WaffleLayers.index(k) >= 0) || ["Top", "Bottom"];
    copper.here = (p, part) => WaffleLayers.holeLayers(p, part, doc, regions === undefined ? regions = WaffleLayers.regionsOf(doc) : regions);
    return copper;
  }
  // ---- The net of a placed part's copper shapes
  // Footprint copper that names no net is the copper of the part's pad it reaches, directly or through the part's other
  // shapes (an antenna drawn as segments leaving its feed pad, a tab over a pad); reaching none, it has no net. Where it
  // reaches several, the first pad with a net, in pad order, gives it. A net tie's copper takes the tie's first net
  // (net-ties.js). The rule check and the pour both read a part's shapes here.
  const CONTACT = 1e-5; // As the Clearance check: 10 nm.
  const shapeLayer = (s, frame) => WaffleLayers.shapeLayer(frame || {layer: "Top"}, s);
  const isCopper = (s, frame) => {
    if (s.keepout || s.cutout || s.kind === "text" || s.kind === "label") return false;
    const layer = shapeLayer(s, frame);
    return layer === "Multi" || WaffleLayers.index(layer) >= 0;
  };
  const takesNet = (s, frame) => !s.net && isCopper(s, frame);
  // Copper as edges grown by a radius, and its rings where it is filled. bore: the drill in a land, which is no copper.
  function inked(layer, rings, filled, radius, bore = null) {
    const at = WaffleLayers.index(layer), box = [Infinity,Infinity,-Infinity,-Infinity], edges = [];
    for (const ring of rings) {
      for (const [x,y] of ring) {box[0] = Math.min(box[0],x-radius);box[1] = Math.min(box[1],y-radius);box[2] = Math.max(box[2],x+radius);box[3] = Math.max(box[3],y+radius);}
      if (ring.length === 1) edges.push([ring[0],ring[0]]);
      for (let i = filled ? 0 : 1; ring.length > 1 && i < ring.length; i++) edges.push([ring[(i || ring.length)-1],ring[i]]);
    }
    return {span:at < 0 ? [0,127] : [at,at], rings:filled ? rings : null, edges, radius, box, bore};
  }
  const within = (p, ink) => !!ink.rings && WaffleGeometry.inRing(p,ink.rings[0]) && !ink.rings.some((h,k) => k && WaffleGeometry.inRing(p,h));
  const inBore = ({bore}, ink) => !!bore && ink.edges.every(e => e.every(p => Waffle.nearSegment(p,bore.core[0],bore.core.at(-1))+ink.radius < bore.radius));
  function touches(a, b) {
    const clear = (p, q) => p[0] > q[2]+CONTACT || q[0] > p[2]+CONTACT || p[1] > q[3]+CONTACT || q[1] > p[3]+CONTACT;
    if (a.span[0] > b.span[1] || b.span[0] > a.span[1] || clear(a.box,b.box) || inBore(a,b) || inBore(b,a)) return false;
    if (within(a.edges[0][0],b) || within(b.edges[0][0],a)) return true;
    const reach = a.radius+b.radius+CONTACT;
    return a.edges.some(([p,q]) => !clear([Math.min(p[0],q[0])-a.radius,Math.min(p[1],q[1])-a.radius,Math.max(p[0],q[0])+a.radius,Math.max(p[1],q[1])+a.radius],b.box) &&
      b.edges.some(([u,v]) => WaffleGeometry.closestSegments(p,q,u,v).d <= reach));
  }
  function shapeInk(s, frame) {
    const C = WaffleGeometryCurves, out = [], layer = shapeLayer(s, frame);
    C.artworkInk(s, s.width || 0, (ink, kind) => {
      if (ink.kind === "stroke") {
        if (!s.fill && ink.width > 0) out.push(inked(layer,[C.project(ink.centerline,.001,{closed:!!s.closed || kind === "ring"})],false,ink.width/2));
        return;
      }
      const radius = kind !== "disk" && s.strokeOutline && s.width > 0 ? s.width / 2 : 0;
      for (const {outer,holes} of ink.islands)
        out.push(inked(layer,[outer,...holes].map(loop => C.project(loop,.001,{closed:true}).slice(0,-1)),true,radius));
    });
    return out;
  }
  // The joined shapes of a footprint that reach a pad: [{shapes, pads}], places in its lists, pads in order. Of its shapes
  // of no net on every layer, or (on: a copper layer) of all its copper on that layer alone.
  function joinedShapes(fp, frame, copper, on) {
    const at = on && WaffleLayers.index(on), there = ink => !on || ink.span[0] <= at && at <= ink.span[1], takes = on ? s => isCopper(s, frame) : s => takesNet(s, frame);
    const inks = [], {find:root,union} = WaffleGeometry.unionFind(fp.shapes.length), pads = new Map();
    fp.shapes.forEach((s,j) => {if (takes(s)) for (const ink of shapeInk(s, frame)) if (there(ink)) inks.push({ink,shape:j});});
    (fp.pads || []).forEach((p,pad) => {
      const q = {...p,kind:p.kind === "via" ? "via" : "pad",w:p.w || p.diameter,h:p.h || p.diameter};
      const bore = q.drill > 0 ? {core:L.padDrillCore(q,frame),radius:q.drill/2} : null;
      for (const placed of placedCopper(q,frame,copper)) {
        const {core,r} = landCore(placed), ink = inked(placed.layer,[core],core.length > 2,r,bore);
        if (there(ink)) inks.push({ink,shape:-1,pad});
      }
    });
    inks.sort((a,b) => a.ink.box[0]-b.ink.box[0]);
    const met = inks.map(() => new Set());
    for (let i = 0; i < inks.length; i++) for (let k = i+1; k < inks.length && inks[k].ink.box[0] <= inks[i].ink.box[2]+CONTACT; k++) {
      const a = inks[i], b = inks[k];
      if (a.shape < 0 && b.shape < 0 || a.shape >= 0 && b.shape >= 0 && root(a.shape) === root(b.shape) || !touches(a.ink,b.ink)) continue;
      if (a.shape >= 0 && b.shape >= 0) union(a.shape,b.shape);
      else (a.shape < 0 ? met[k] : met[i]).add(a.shape < 0 ? a.pad : b.pad);
    }
    inks.forEach(({shape},i) => {
      if (shape < 0) return;
      const g = pads.get(root(shape)) || pads.set(root(shape),{shapes:new Set(),pads:new Set()}).get(root(shape));
      g.shapes.add(shape);for (const p of met[i]) g.pads.add(p);
    });
    return [...pads.values()].filter(g => g.pads.size).map(g => ({shapes:[...g.shapes],pads:[...g.pads].sort((a,b) => a-b)}));
  }
  // Which shapes join which pads follows from the footprint alone: worked out once for each, on each side.
  let footprintJoins = new WeakMap(), joinsVersion;
  function joinsOf(fp, part, doc, defs, on = "") {
    const store = globalThis.WaffleJournal, version = store?.libraryVersion?.(), layer = part.layer || "Top", copper = copperLookup(doc,defs);
    if (version !== joinsVersion) {joinsVersion = version;footprintJoins = new WeakMap();}
    const unrecorded = store?.unrecorded?.();let sides = unrecorded ? null : footprintJoins.get(fp);
    if (sides && (sides.pads !== fp.pads || sides.shapes !== fp.shapes)) sides = null;
    if (!sides) {
      sides = {pads:fp.pads,shapes:fp.shapes,takes:fp.shapes.some(s => takesNet(s)),on:new Map()};
      if (!unrecorded) footprintJoins.set(fp,sides); // (an edit not yet recorded can be put back, and no version tells)
    }
    if (!on && !sides.takes) return null;
    const side = layer+"/"+on;let hit = sides.on.get(side);
    if (!hit || hit.layers && hit.layers !== copper().join()) {
      let asked = false;
      // (Of the footprint alone, wherever its parts lie: no region narrows a hole.)
      const joins = joinedShapes(fp,{x:0,y:0,angle:0,layer},Object.assign(() => {asked = true;return copper();},{here:() => null}),on);
      sides.on.set(side,hit = {joins,layers:asked ? copper().join() : null}); // (layers: those of the board, where a pad has its own land on each)
    }
    return hit.joins;
  }
  const padNet = (part, pad) => Object.hasOwn(part.pinNets || {},pad.number) ? part.pinNets[pad.number] : pad.net;
  // A placed part's footprint shapes, each with the net its copper has.
  function partShapes(part, defs, doc) {
    const fp = Waffle.placedFootprint(defs,part,doc), shapes = fp?.shapes || [], joins = shapes.length ? joinsOf(fp,part,doc,defs) : null;
    if (!joins) return shapes;
    const tie = WaffleNetTies.bridgeNet(part,defs), tieDef = WaffleNetTies.isTiePart(part,defs) ? Waffle.placedDefinition(defs,part,doc) : null;
    const tieGroupsByPin = tieDef ? (() => {
      const m = new Map();
      WaffleNetTies.groups(tieDef,"pcb").forEach((pins,gi) => { for (const p of pins) m.set(String(p), gi); });
      return m;
    })() : null;
    const nets = new Map(), groups = new Map();
    for (const g of joins) {
      let net = null;
      const gSet = tieGroupsByPin ? new Set() : null;
      for (const k of g.pads) {
        const pad = fp.pads[k];
        if (!net) net = padNet(part,pad) || null;
        if (gSet && tieGroupsByPin.has(String(pad.number))) gSet.add(tieGroupsByPin.get(String(pad.number)));
      }
      if (net) for (const j of g.shapes) nets.set(j,net);
      if (gSet?.size) { const list = [...gSet]; for (const j of g.shapes) groups.set(j,list); }
    }
    return tie || nets.size || groups.size ? shapes.map((s,j) => {
      const hasNet = nets.has(j), hasGroup = groups.has(j);
      if (hasNet || hasGroup) return {...s,...(hasNet ? {net:nets.get(j)} : {}),...(hasGroup ? {tieGroups:groups.get(j)} : {})};
      return tie && takesNet(s,part) ? {...s,net:tie} : s;
    }) : shapes;
  }
  // Whether the copper of a part's shape is joined to its net on a layer: asks(s, j, layer), s the shape j of partShapes.
  // Copper on one layer that names its net is, as a track is. Nothing joins the layers of a shape on Multi, and a net can
  // be read from a pad through such a shape or a net tie: that copper has to reach a pad of its net on the layer itself.
  function joinedToNet(part, defs, doc) {
    let fp = null;const layers = new Map(); // (read at the first question: few parts have such copper)
    return (s, j, layer) => {
      fp ||= Waffle.placedFootprint(defs,part,doc);
      if (s.layer !== "Multi" && fp.shapes[j].net) return true;
      if (!layers.has(layer)) layers.set(layer,joinsOf(fp,part,doc,defs,layer));
      return layers.get(layer).some(g => g.shapes.includes(j) && g.pads.some(k => padNet(part,fp.pads[k]) === s.net));
    };
  }
  const contactBox = ({at:[x,y],radius:r}) => [x-r,y-r,x+r,y+r];
  const FILLED_VIA_TYPES = Object.freeze(new Set(["V", "VI", "VII"]));
  const isFilledVia = v => FILLED_VIA_TYPES.has(v?.ipc4761);
  const padContains = (p, q, grow = 0) => WaffleResolvedLand.distance(p.land, q, p.at, p.angle, p.mirror) <= grow;
  const angleAt = (p, a, b) => {
    const ux = a[0] - p[0], uy = a[1] - p[1], vx = b[0] - p[0], vy = b[1] - p[1];
    const lu2 = ux * ux + uy * uy, lv2 = vx * vx + vy * vy;
    if (!(lu2 > 1e-12 && lv2 > 1e-12)) return 180;
    const c = (ux * vx + uy * vy) / Math.sqrt(lu2 * lv2);
    return Math.acos(c < -1 ? -1 : c > 1 ? 1 : c) * (180 / Math.PI);
  };
  const pointOnArc = (p, arc, sweep, eps, interiorOnly) => {
    const dx = p[0] - arc.c[0], dy = p[1] - arc.c[1];
    if (Math.abs(Math.sqrt(dx * dx + dy * dy) - arc.r) > eps) return false;
    if (Math.abs(Math.abs(sweep) - 360) < 1e-4) return true;
    const a = Math.atan2(-dy, dx) * (180 / Math.PI);
    const prog = ((a - arc.start) * Math.sign(sweep) % 360 + 360) % 360;
    const tolAng = (eps / Math.max(arc.r, 1e-6)) * (180 / Math.PI), span = Math.abs(sweep);
    return interiorOnly ? (prog > tolAng && prog < span - tolAng) : (prog <= span + tolAng || prog >= 360 - tolAng);
  };
  const segCross = (a0, a1, b0, b1, eps) => {
    const dx1 = a1[0] - a0[0], dy1 = a1[1] - a0[1], dx2 = b1[0] - b0[0], dy2 = b1[1] - b0[1];
    const den = dx1 * dy2 - dy1 * dx2;
    if (Math.abs(den) <= 1e-12) return null;
    const rx = b0[0] - a0[0], ry = b0[1] - a0[1];
    const t = (rx * dy2 - ry * dx2) / den, u = (rx * dy1 - ry * dx1) / den;
    if (t <= 0 || t >= 1 || u <= 0 || u >= 1) return null;
    const px = a0[0] + t * dx1, py = a0[1] + t * dy1, eps2 = eps * eps;
    if ((px - a0[0]) ** 2 + (py - a0[1]) ** 2 <= eps2 || (px - a1[0]) ** 2 + (py - a1[1]) ** 2 <= eps2 ||
        (px - b0[0]) ** 2 + (py - b0[1]) ** 2 <= eps2 || (px - b1[0]) ** 2 + (py - b1[1]) ** 2 <= eps2) return null;
    return [px, py];
  };
  const lineCircleCross = (a, b, arc, sweep, eps) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], A2 = dx * dx + dy * dy;
    if (!(A2 > 1e-12)) return null;
    const x0 = a[0] - arc.c[0], y0 = a[1] - arc.c[1];
    const B = x0 * dx + y0 * dy, C2 = x0 * x0 + y0 * y0 - arc.r * arc.r, disc = B * B - A2 * C2;
    if (!(disc > 0)) return null;
    const sd = Math.sqrt(disc), eps2 = eps * eps, hits = [];
    for (let i = 0; i < 2; i++) {
      const t = (i === 0 ? -B - sd : -B + sd) / A2;
      if (t <= 0 || t >= 1) continue;
      const px = a[0] + t * dx, py = a[1] + t * dy;
      if ((px - a[0]) ** 2 + (py - a[1]) ** 2 <= eps2 || (px - b[0]) ** 2 + (py - b[1]) ** 2 <= eps2) continue;
      const p = [px, py];
      if (pointOnArc(p, arc, sweep, eps, true)) hits.push(p);
    }
    return hits.length ? hits : null;
  };
  const circleCircleCross = (arcA, sweepA, arcB, sweepB, eps) => {
    const dx = arcB.c[0] - arcA.c[0], dy = arcB.c[1] - arcA.c[1], d = Math.sqrt(dx * dx + dy * dy);
    if (!(d > 1e-9 && d < arcA.r + arcB.r && d > Math.abs(arcA.r - arcB.r))) return null;
    const a = (arcA.r * arcA.r - arcB.r * arcB.r + d * d) / (2 * d), h2 = arcA.r * arcA.r - a * a;
    if (!(h2 > 0)) return null;
    const h = Math.sqrt(h2), xm = arcA.c[0] + a * dx / d, ym = arcA.c[1] + a * dy / d;
    const rx = -dy * (h / d), ry = dx * (h / d), hits = [];
    for (let i = 0; i < 2; i++) {
      const s = i === 0 ? 1 : -1, p = [xm + s * rx, ym + s * ry];
      if (pointOnArc(p, arcA, sweepA, eps, true) && pointOnArc(p, arcB, sweepB, eps, true)) hits.push(p);
    }
    return hits.length ? hits : null;
  };
  // Track self-corners, closed loops, same-net/layer junctions (T/X/multi-way/self), and curved pathArc tangents.
  function* acuteAnglesGen(tracks, opts = {}) {
    const A = globalThis.Waffle, G = globalThis.WaffleGeometry;
    const {boxes, dirty, due} = opts;
    const limit = opts.limit ?? 90, limitOf = opts.limitOf || null;
    const inBox = opts.inBox || ((p, b) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3]);
    const hasNear = !!opts.near;
    const targetSet = hasNear ? new Set() : null;
    const groups = new Map();
    const notKeepout = (tr, layer) => {
      const item = tr.item || tr;
      return !((item.keepout || (item.layer && item.layer !== layer)) && WaffleLayers.isKeepout(item));
    };
    const groupOf = (layer, net) => {
      const gk = layer + "\u0001" + net;
      let g = groups.get(gk);
      if (!g) groups.set(gk, g = {layer, net, targets: [], near: null});
      return g;
    };
    for (const tr of tracks || []) {
      const layer = Array.isArray(tr?.points) && tr.points.length > 1 ? (tr.layer || "Top") : "";
      if (!layer || WaffleLayers.index(layer) < 0 || !notKeepout(tr, layer)) continue;
      if (targetSet) {
        if (targetSet.has(tr)) continue;
        targetSet.add(tr);
      }
      groupOf(layer, tr.net || "").targets.push(tr);
    }
    if (!groups.size) return [];
    if (hasNear) {
      for (const tr of opts.near) {
        const layer = Array.isArray(tr?.points) && tr.points.length > 1 ? (tr.layer || "Top") : "";
        const g = layer && WaffleLayers.index(layer) >= 0 ? groups.get(layer + "\u0001" + (tr.net || "")) : null;
        if (g && !targetSet.has(tr) && notKeepout(tr, layer)) (g.near ||= []).push(tr);
      }
    }

    let nextIdx = 0, nextStamp = 0;
    const out = [], eps = G.tolerance.chord, eps2 = eps * eps, segDist2 = G.pointSegmentDistanceSquared;
    const juncCand = [], crossCand = [], touching = [], arms = [], qBox = [0, 0, 0, 0];
    const buildMeta = (tr, inList, allSegs) => {
      const item = tr.item || tr;
      const arc = !item.fill && item.arc && A?.pathArc?.(item) || null;
      const layer = tr.layer || "Top", net = tr.net || "", raw = tr.points, idx = nextIdx++;
      if (arc) {
        const sweep = A.arcSweep(arc), proj = raw.length > 4 ? raw : A.arcProjection(arc, 4);
        const pad = arc.r * (1 - Math.cos(2 * Math.PI / 180)) + 1e-3;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let i = 0; i < proj.length; i++) {
          const p = proj[i];
          if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
          if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
        }
        const binSegs = new Array(proj.length - 1);
        for (let k = 1; k < proj.length; k++) {
          const a = proj[k - 1], b = proj[k];
          binSegs[k - 1] = [(a[0] < b[0] ? a[0] : b[0]) - pad, (a[1] < b[1] ? a[1] : b[1]) - pad,
            (a[0] > b[0] ? a[0] : b[0]) + pad, (a[1] > b[1] ? a[1] : b[1]) + pad];
        }
        const box = [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
        const m = {idx, inList, tr, item, arc, sweep, layer, net, closed: false, pts: [raw[0], raw[raw.length - 1]], binSegs, segCount: 1, box};
        allSegs.push({m, k: 0, box, stamp: 0, arcMask: 0});
        return m;
      }
      const closed = !!item.closed;
      const sameEnd = closed && raw.length > 2 &&
        (raw[0][0] - raw[raw.length - 1][0]) ** 2 + (raw[0][1] - raw[raw.length - 1][1]) ** 2 <= 1e-18;
      const pts = sameEnd ? raw.slice(0, -1) : raw, n = pts.length, isClosed = closed && n >= 3;
      const segCount = isClosed ? n : n - 1, segs = new Array(segCount);
      const m = {idx, inList, tr, item, arc: null, sweep: 0, layer, net, closed: isClosed, pts, segs, segCount};
      for (let k = 1; k <= segCount; k++) {
        const a = pts[k - 1], b = pts[k === n ? 0 : k];
        const seg = {m, k, a, b, box: [a[0] < b[0] ? a[0] : b[0], a[1] < b[1] ? a[1] : b[1], a[0] > b[0] ? a[0] : b[0], a[1] > b[1] ? a[1] : b[1]], stamp: 0};
        segs[k - 1] = seg;
        allSegs.push(seg);
      }
      return m;
    };

    for (const g of groups.values()) {
      if (due?.()) yield;
      if (g.targets.length === 1 && !g.near) {
        const tr = g.targets[0], item = tr.item || tr;
        if (tr.points.length === 2 && !item.closed && !(!item.fill && item.arc && A?.pathArc?.(item))) continue;
      }
      const allSegs = [], targets = new Array(g.targets.length);
      for (let i = 0; i < g.targets.length; i++) targets[i] = buildMeta(g.targets[i], true, allSegs);
      if (g.near) for (let i = 0; i < g.near.length; i++) buildMeta(g.near[i], false, allSegs);

      for (let ti = 0; ti < targets.length; ti++) {
        if (due?.()) yield;
        const m = targets[ti];
        if (m.arc) continue;
        const lim = limitOf ? limitOf(m.tr, null) : limit;
        if (!(lim > 1)) continue;
        const P = m.pts, n = P.length, from = m.closed ? 0 : 1, to = m.closed ? n : n - 1, checkDot = lim <= 90.0001;
        for (let k = from; k < to; k++) {
          const p = P[k], a = P[k === 0 ? n - 1 : k - 1], b = P[k + 1 === n ? 0 : k + 1];
          const ux = a[0] - p[0], uy = a[1] - p[1], vx = b[0] - p[0], vy = b[1] - p[1];
          const dot = ux * vx + uy * vy;
          if (checkDot && dot <= 0) continue;
          const lu2 = ux * ux + uy * uy, lv2 = vx * vx + vy * vy;
          if (!(lu2 > 1e-12 && lv2 > 1e-12)) continue;
          const cos = dot / Math.sqrt(lu2 * lv2);
          const ang = Math.acos(cos < -1 ? -1 : cos > 1 ? 1 : cos) * (180 / Math.PI);
          if (!(ang + 1e-6 < lim) || ang < 1) continue;
          out.push({kind: "corner", track: m.tr, objects: [m.tr.id], index: k, at: [p[0], p[1]], net: g.net, layer: g.layer, angle: ang, limit: lim});
        }
      }
      if (allSegs.length < 2) continue;

      let bins = null, bigSegs = null;
      if (allSegs.length > 16) {
        bins = new Map();
        bigSegs = [];
        const insertBox = (q, seg) => {
          const x0 = Math.floor(q[0] * 0.5), x1 = Math.floor(q[2] * 0.5);
          const y0 = Math.floor(q[1] * 0.5), y1 = Math.floor(q[3] * 0.5);
          if (x0 < -1048576 || x1 >= 1048576 || y0 < -1048576 || y1 >= 1048576 || (x1 - x0 + 1) * (y1 - y0 + 1) > 64) return false;
          for (let x = x0; x <= x1; x++) {
            const row = (x + 1048576) * 2097152 + 1048576;
            for (let y = y0; y <= y1; y++) {
              const k = row + y;
              let bucket = bins.get(k);
              if (!bucket) bins.set(k, [seg]);
              else if (bucket[bucket.length - 1] !== seg) bucket.push(seg);
            }
          }
          return true;
        };
        for (let i = 0; i < allSegs.length; i++) {
          const seg = allSegs[i];
          if (seg.k !== 0) {
            if (!insertBox(seg.box, seg)) bigSegs.push(seg);
          } else {
            const bSegs = seg.m.binSegs;
            let cells = 0, ok = true;
            for (let j = 0; j < bSegs.length; j++) {
              const q = bSegs[j], x0 = Math.floor(q[0] * 0.5), x1 = Math.floor(q[2] * 0.5), y0 = Math.floor(q[1] * 0.5), y1 = Math.floor(q[3] * 0.5);
              if (x0 < -1048576 || x1 >= 1048576 || y0 < -1048576 || y1 >= 1048576 || (cells += (x1 - x0 + 1) * (y1 - y0 + 1)) > 64) { ok = false; break; }
            }
            if (!ok) bigSegs.push(seg);
            else for (let j = 0; j < bSegs.length; j++) insertBox(bSegs[j], seg);
          }
        }
      }

      const segsAt = (q, outArr) => {
        outArr.length = 0;
        const q0 = q[0], q1 = q[1], q2 = q[2], q3 = q[3];
        const x0 = Math.floor(q0 * 0.5), x1 = Math.floor(q2 * 0.5), y0 = Math.floor(q1 * 0.5), y1 = Math.floor(q3 * 0.5);
        if (!bins || (x1 - x0 + 1) * (y1 - y0 + 1) > allSegs.length) {
          for (let i = 0; i < allSegs.length; i++) {
            const s = allSegs[i], b = s.box;
            if (b[0] <= q2 && b[2] >= q0 && b[1] <= q3 && b[3] >= q1) outArr.push(s);
          }
          return;
        }
        const stamp = ++nextStamp;
        for (let i = 0; i < bigSegs.length; i++) {
          const s = bigSegs[i], b = s.box;
          if (b[0] <= q2 && b[2] >= q0 && b[1] <= q3 && b[3] >= q1) { s.stamp = stamp; outArr.push(s); }
        }
        if (x1 < -1048576 || x0 >= 1048576 || y1 < -1048576 || y0 >= 1048576) return;
        const cx0 = x0 < -1048576 ? -1048576 : x0, cx1 = x1 > 1048575 ? 1048575 : x1;
        const cy0 = y0 < -1048576 ? -1048576 : y0, cy1 = y1 > 1048575 ? 1048575 : y1;
        const multi = cx0 !== cx1 || cy0 !== cy1;
        for (let x = cx0; x <= cx1; x++) {
          const row = (x + 1048576) * 2097152 + 1048576;
          for (let y = cy0; y <= cy1; y++) {
            const bucket = bins.get(row + y);
            if (!bucket) continue;
            for (let i = 0; i < bucket.length; i++) {
              const s = bucket[i];
              if (multi) { if (s.stamp === stamp) continue; s.stamp = stamp; }
              const b = s.box;
              if (b[0] <= q2 && b[2] >= q0 && b[1] <= q3 && b[3] >= q1) outArr.push(s);
            }
          }
        }
      };

      const isAdjacentCorner = (m, k0, k1, px, py) => {
        const diff = Math.abs(k0 - k1);
        if (diff !== 1 && !(m.closed && diff === m.segCount - 1)) return false;
        const shared = m.pts[diff === 1 ? (k0 < k1 ? k0 : k1) : 0];
        return (px - shared[0]) ** 2 + (py - shared[1]) ** 2 <= eps2;
      };
      const done = new Set();
      const checkJunction = (p, refM, otherM) => {
        const px = p[0], py = p[1];
        if (boxes && !(dirty && (dirty.has(refM.tr.id) || (otherM && dirty.has(otherM.tr.id))))) {
          let hit = false;
          for (let i = 0; i < boxes.length; i++) if (inBox(p, boxes[i])) { hit = true; break; }
          if (!hit) return;
        }
        const key = Math.round(px * 1000) + "," + Math.round(py * 1000);
        if (done.has(key)) return;
        done.add(key);

        qBox[0] = px - eps; qBox[1] = py - eps; qBox[2] = px + eps; qBox[3] = py + eps;
        segsAt(qBox, juncCand);
        touching.length = 0;
        for (let i = 0; i < juncCand.length; i++) {
          const seg = juncCand[i], m = seg.m;
          if (seg.k === 0) {
            if (Math.abs(Math.abs(m.sweep) - 360) < 1e-4) {
              if (pointOnArc(p, m.arc, m.sweep, eps, false)) { seg.arcMask = 4; touching.push(seg); }
            } else {
              const sPt = m.pts[0], ePt = m.pts[1];
              const atStart = (px - sPt[0]) ** 2 + (py - sPt[1]) ** 2 <= eps2;
              const atEnd = (px - ePt[0]) ** 2 + (py - ePt[1]) ** 2 <= eps2;
              if (atStart || atEnd) { seg.arcMask = (atStart ? 1 : 0) | (atEnd ? 2 : 0); touching.push(seg); }
              else if (pointOnArc(p, m.arc, m.sweep, eps, true)) { seg.arcMask = 4; touching.push(seg); }
            }
          } else if (segDist2(px, py, seg.a[0], seg.a[1], seg.b[0], seg.b[1]) <= eps2) {
            touching.push(seg);
          }
        }
        if (touching.length < 2) return;
        if (touching.length === 2 && touching[0].m === touching[1].m &&
            (touching[0].m.arc || isAdjacentCorner(touching[0].m, touching[0].k, touching[1].k, px, py))) return;
        arms.length = 0;
        for (let i = 0; i < touching.length; i++) {
          const seg = touching[i], m = seg.m;
          if (seg.k === 0) {
            const mask = seg.arcMask, dir = m.arc.ccw ? -1 : 1;
            const tang = (q, d) => Math.atan2(q[1] - m.arc.c[1], q[0] - m.arc.c[0]) + d * Math.PI / 2;
            if (mask === 4) {
              arms.push({d: tang(p, 1), m, seg: 0}, {d: tang(p, -1), m, seg: 0});
            } else {
              if (mask & 1) arms.push({d: tang(m.pts[0], dir), m, seg: 0});
              if (mask & 2) arms.push({d: tang(m.pts[1], -dir), m, seg: 0});
            }
          } else {
            const {a, b, k} = seg, d0x = a[0] - px, d0y = a[1] - py, d1x = b[0] - px, d1y = b[1] - py;
            if (d0x * d0x + d0y * d0y > eps2) arms.push({d: Math.atan2(d0y, d0x), m, seg: k});
            if (d1x * d1x + d1y * d1y > eps2) arms.push({d: Math.atan2(d1y, d1x), m, seg: k});
          }
        }
        if (arms.length < 2) return;
        arms.sort((a, b) => a.d - b.d);
        const byPair = new Map();
        for (let i = 0; i < arms.length; i++) {
          const a = arms[i], b = arms[i + 1 === arms.length ? 0 : i + 1];
          let gap = (b.d - a.d) * (180 / Math.PI);
          if (i === arms.length - 1) gap += 360;
          if (a.m === b.m && (a.m.arc || a.seg === b.seg || isAdjacentCorner(a.m, a.seg, b.seg, px, py))) continue;
          const lim = limitOf ? limitOf(a.m.tr, b.m.tr) : limit;
          if (!(lim > 1) || gap < 1 || !(gap + 1e-6 < lim)) continue;
          const pk = a.m === b.m
            ? a.m.idx + ":" + (a.seg < b.seg ? a.seg + "," + b.seg : b.seg + "," + a.seg)
            : (a.m.idx < b.m.idx ? a.m.idx + "," + b.m.idx : b.m.idx + "," + a.m.idx);
          const prev = byPair.get(pk);
          if (!prev || gap < prev.angle) byPair.set(pk, {tracks: [a.m.tr, b.m.tr], angle: gap, limit: lim});
        }
        for (const h of byPair.values()) {
          const id0 = h.tracks[0].id, id1 = h.tracks[1].id;
          out.push({kind: "junction", tracks: h.tracks, objects: id0 === id1 ? [id0] : id0 < id1 ? [id0, id1] : [id1, id0], at: [px, py], net: g.net, layer: g.layer, angle: h.angle, limit: h.limit});
        }
      };

      for (let ti = 0; ti < targets.length; ti++) {
        if (due?.()) yield;
        const m = targets[ti], P = m.pts;
        for (let i = 0; i < P.length; i++) checkJunction(P[i], m, null);
      }
      const testCross = (m, s1, o, s2) => {
        if (o.inList && (o.idx < m.idx || (o === m && (!s1 || !s2 || s2.k <= s1.k)))) return;
        if (s1 && s2) {
          if (m === o && (s2.k - s1.k <= 1 || (m.closed && s2.k - s1.k === m.segCount - 1))) return;
          const p = segCross(s1.a, s1.b, s2.a, s2.b, eps);
          if (p) checkJunction(p, m, o);
        } else if ((m.arc && s2) || (s1 && o.arc)) {
          const arcM = m.arc ? m : o, seg = s1 || s2;
          const hits = lineCircleCross(seg.a, seg.b, arcM.arc, arcM.sweep, eps);
          if (hits) for (let i = 0; i < hits.length; i++) checkJunction(hits[i], m, o);
        } else if (m.arc && o.arc && m !== o) {
          const hits = circleCircleCross(m.arc, m.sweep, o.arc, o.sweep, eps);
          if (hits) for (let i = 0; i < hits.length; i++) checkJunction(hits[i], m, o);
        }
      };
      for (let ti = 0; ti < targets.length; ti++) {
        if (due?.()) yield;
        const m = targets[ti], count = m.arc ? 1 : m.segs.length;
        for (let si = 0; si < count; si++) {
          const s1 = m.arc ? null : m.segs[si];
          segsAt(s1 ? s1.box : m.box, crossCand);
          for (let i = 0; i < crossCand.length; i++) {
            const s2 = crossCand[i];
            testCross(m, s1, s2.m, s2.k ? s2 : null);
          }
        }
      }
    }
    return out;
  }
  const acuteAngles = (tracks, opts = {}) => acuteAnglesGen(tracks, opts).next().value;
  function viasUnderSmd(vias, queryPads, opts = {}, onHit) {
    const hits = onHit ? null : [];
    const inBounds = opts.inBounds || null, skipVia = opts.skipVia || null;
    const requirePart = !!opts.requirePart, contains = opts.contains || padContains;
    for (const v of vias || []) {
      const item = v.item || v;
      if (item.kind !== "via" || !Number.isFinite(item.x) || !Number.isFinite(item.y)) continue;
      const at = v.at || [item.x, item.y];
      if (inBounds && !inBounds(at)) continue;
      const filled = isFilledVia(item);
      if (skipVia?.(item, filled)) continue;
      const span = v.span || WaffleLayers.copperSpan(item) || [0, 127];
      let stop = false;
      queryPads(v, p => {
        const drill = p.drill ?? p.land?.drill ?? p.pad?.drill ?? 0;
        if (stop || drill > 0 || (requirePart && !p.part)) return;
        const pIdx = p.span ? (p.span[0] === p.span[1] ? p.span[0] : -1) : WaffleLayers.index(p.layer);
        if (pIdx < 0 || pIdx < span[0] || pIdx > span[1]) return;
        if (!contains(p, at)) return;
        const entry = {via: v, pad: p, filled};
        if (onHit) { if (onHit(entry) === false) stop = true; }
        else hits.push(entry);
      });
    }
    return hits;
  }
  return Object.freeze({aperture,outline,film:WaffleResolvedLand.film,expand:expandPad,offsetPoly:(points,by)=>Waffle.offsetPoly(points,by),placedCopper,taper,partShapes,joinedToNet,contactBox,copperLookup,segmentDistance,strokeContact,isFilledVia,padContains,angleAt,acuteAnglesGen,acuteAngles,viasUnderSmd});
})();
