"use strict";
if (!globalThis.WaffleKiCadRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/kicad-records.js"); else if (typeof require === "function") require("../../shared/parsers/kicad-records.js"); }
if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");
if (!globalThis.WafflePCBText && typeof require === "function") require("../pcb-editing/pcb-text.js");
if (!globalThis.WaffleMaskOpenings && typeof require === "function") require("../../kernel/geometry/mask-openings.js");
if (!globalThis.WafflePCBDraw && typeof require === "function") require("../pcb-editing/pcb-draw.js");
if (!globalThis.WafflePartBody && typeof require === "function") require("../mcad-dxf/part-body.js");
if (!globalThis.WaffleNetTies && typeof require === "function") require("../../kernel/model/net-ties.js");
// The one writer of what a KiCad footprint holds: pads, graphics, text, rule areas, 3D models and
// attributes. kicad-export.js writes them inside a placed footprint of a board, kicad-library-export.js
// inside a .kicad_mod file. The board's own graphics and zones are the same records.
//
//   WaffleKiCadFootprint.writer(file) -> {pad, viaStack, graphic, text, zone, ruleArea, attributes, netTies}
//
// `file` is the file being written:
//   library      a .kicad_mod (KiCad 8 stroke and uuid records) or a board (KiCad 6 width and tstamp records)
//   note(s, name) a loss or change, for the export notes, and the object it is about
//   modern       written in KiCad 9's version, which pad stacks (stacked), via tenting and mask openings (opening) need
//   id(key)      the id record of the object written under a key
//   counts       pads, graphics and keepouts written
//   copper       the file's copper layers for a rule area on all of them
//   layer(raw)   a drawing layer's KiCad name, or null
//   netId(net), padNet(part, pad), film {mask, paste}: the board's nets and mask and paste margins
//   netCopper(o, part, layer, key)   a board's records for a drawing on copper with a net
//   planes, covered(pad, part, face) a board's plane layers, and whether solder mask covers a pad there
//   doc, precision                   the board, and the importer's exact angles
globalThis.WaffleKiCadFootprint = (() => {
  const A = Waffle, KR = globalThis.WaffleKiCadRecords;
  const q = KR.q, n = KR.n, point = KR.point, pts = KR.pts, at = KR.at, isCu = KR.isKiCadCopperLayer, signedArea = KR.signedArea;
  const P = globalThis.WafflePartBody;
  const inRange = v => Number.isFinite(v) && Math.abs(v) <= KR.KICAD_MAX;
  const okPt = p => Array.isArray(p) && inRange(p[0]) && inRange(p[1]);
  const samePoint = (a, b) => point(a) === point(b);
  // The lowest and highest y among the heights and the points and circles of the drawings, or null.
  function heights(ys, drawings) {
    let low = Infinity, high = -Infinity;
    const add = y => { if (inRange(y)) { low = Math.min(low, y); high = Math.max(high, y); } };
    ys.forEach(add);
    for (const o of drawings) {
      if (Array.isArray(o.points)) { for (const p of o.points) if (okPt(p)) add(p[1]); }
      else if (o.kind === "circle" && okPt([o.x, o.y]) && inRange(o.r) && o.r > 0) { add(o.y - o.r); add(o.y + o.r); }
    }
    return low <= high ? [low, high] : null;
  }
  // The ring is a linked list (next[], one node per output vertex) and the edges that can cross a
  // horizontal ray sit in y bands, so each hole looks at the edges of one band instead of the whole
  // ring, and nothing is copied per hole. The bridge edge is the one the plain scan picks: the
  // crossing with the largest x at or left of the hole, the first in ring order on a tie (ord[]
  // keeps ring order: keys between neighbours, renumbered when a gap runs out).
  function fracture(rings){
    const list=rings.filter(r=>r.length>=3);if(!list.length)return null;
    const areas=list.map(signedArea);
    let o=0;for(let i=1;i<list.length;i++)if(Math.abs(areas[i])>Math.abs(areas[o]))o=i;
    const outer=list[o].slice();
    if(areas[o]<0)outer.reverse();
    const minX=r=>r.reduce((m,p)=>Math.min(m,p[0]),Infinity);
    const holes=list.filter((_,i)=>i!==o).map((r,i)=>{const h=r.slice();if(areas[i<o?i:i+1]>0)h.reverse();return h;}).sort((a,b)=>minX(a)-minX(b));
    if(!holes.length)return outer;
    let total=outer.length;for(const h of holes)total+=h.length+3;
    const pt=new Array(total),next=new Int32Array(total),ord=new Float64Array(total);let n=0;
    let y0=Infinity,y1=-Infinity;
    for(const r of [outer,...holes])for(const p of r){if(p[1]<y0)y0=p[1];if(p[1]>y1)y1=p[1];}
    const NB=Math.max(1,Math.min(65536,total>>3)),bh=(y1-y0)/NB||1,band=y=>{const b=Math.floor((y-y0)/bh);return b<0?0:b>=NB?NB-1:b;};
    const bands=new Array(NB);
    // The edge that starts at node k (k -> next[k]); horizontal edges never cross a ray.
    const index=k=>{const a=pt[k][1],b=pt[next[k]][1];if(a===b)return;for(let i=band(a<b?a:b),e=band(a<b?b:a);i<=e;i++)(bands[i]||(bands[i]=[])).push(k);};
    for(const p of outer){pt[n]=p;next[n]=n+1;ord[n]=n;n++;}
    next[n-1]=0;
    for(let k=0;k<n;k++)index(k);
    const renumber=()=>{let k=0,i=0;do{ord[k]=i++;k=next[k];}while(k!==0);};
    for(const h of holes){
      let mi=0;for(let i=1;i<h.length;i++)if(h[i][0]<h[mi][0]||h[i][0]===h[mi][0]&&h[i][1]<h[mi][1])mi=i;
      const M=h[mi],my=M[1],mx=M[0];let bx=0,bk=-1;
      for(const k of bands[band(my)]||[]){
        const p=pt[k],q=pt[next[k]];
        if((p[1]>my)===(q[1]>my))continue;
        const x=p[0]+(my-p[1])*(q[0]-p[0])/(q[1]-p[1]);
        if(x<=mx&&(bk<0||x>bx||x===bx&&ord[k]<ord[bk])){bx=x;bk=k;}
      }
      if(bk<0)continue;
      // bk -> I -> hole from M round to M -> I -> old next.
      const I=[bx,my],after=next[bk],m=h.length+3,start=n;
      pt[n++]=I;for(let i=mi;i<h.length;i++)pt[n++]=h[i];for(let i=0;i<mi;i++)pt[n++]=h[i];pt[n++]=M;pt[n++]=I;
      for(let k=start;k<n-1;k++)next[k]=k+1;
      next[n-1]=after;next[bk]=start;
      let lo=ord[bk],hi=after===0?lo+m+1:ord[after],step=(hi-lo)/(m+1);
      if(!(step>Math.abs(hi)*1e-14&&lo+m*step<hi)){renumber();lo=ord[bk];hi=after===0?lo+m+1:ord[after];step=(hi-lo)/(m+1);}
      for(let k=start,j=1;k<n;k++,j++)ord[k]=lo+j*step;
      // bk's edge now ends at I, on the old edge: its bands still cover it. The new edges join the index.
      for(let k=start;k<n;k++)index(k);
    }
    const ring=new Array(n);let k=0,i=0;do{ring[i++]=pt[k];k=next[k];}while(k!==0);
    ring.length=i;
    return ring;
  }
  // The box of an axis-aligned rectangle's closed four-corner path as [x0, y0, x1, y1], or null.
  function rectangle(points, closed) {
    const near = (a, b) => Math.abs(a - b) <= 1e-4, again = points.length === 5 && near(points[0][0], points[4][0]) && near(points[0][1], points[4][1]);
    const ps = again ? points.slice(0, 4) : points;
    if (ps.length !== 4 || !again && !closed) return null;
    const xs = ps.map(p => p[0]), ys = ps.map(p => p[1]), box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    if (near(box[0], box[2]) || near(box[1], box[3])) return null;
    // Every corner on the box, and each side along one axis (no bow tie).
    return ps.every((p, i) => { const b = ps[(i + 1) % 4]; return (near(p[0], box[0]) || near(p[0], box[2])) && (near(p[1], box[1]) || near(p[1], box[3])) && near(p[0], b[0]) !== near(p[1], b[1]); }) ? box : null;
  }
  // A point as written: an arc's middle settles where a reader fits the written ends back to it.
  const written = p => [+n(p[0]), +n(p[1])];
  // A cubic Bezier path whose sampled points still match its 4 control points (under optional reflection/180-deg turn).
  function bezierControls(o) {
    const rel = o?.bezier?.controlPoints, ps = o?.points;
    if (!Array.isArray(rel) || rel.length !== 4 || !Array.isArray(ps) || ps.length < 2 || !okPt(ps[0]) || !rel.every(okPt)) return null;
    const p0 = ps[0], steps = ps.length - 1, tol = 5e-6;
    const fits = (sx, sy) => {
      const c = rel.map(q => [p0[0] + sx * (q[0] - rel[0][0]), p0[1] + sy * (q[1] - rel[0][1])]);
      if (!c.every(okPt)) return null;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps, u = 1 - t, w0 = u * u * u, w1 = 3 * u * u * t, w2 = 3 * u * t * t, w3 = t * t * t;
        const x = w0 * c[0][0] + w1 * c[1][0] + w2 * c[2][0] + w3 * c[3][0];
        const y = w0 * c[0][1] + w1 * c[1][1] + w2 * c[2][1] + w3 * c[3][1];
        if (Math.abs(x - ps[i][0]) > tol || Math.abs(y - ps[i][1]) > tol) return null;
      }
      return c;
    };
    return fits(1, 1) || fits(-1, 1) || fits(-1, -1) || fits(1, -1);
  }
  // A path that still follows its arc (model.js pathArc) is one KiCad arc through its start,
  // middle and end. A full circle becomes a circle record; a degenerate or unrecoverable sliver keeps its chords.
  function arcThrough(o) {
    const g = A.pathArc(o);
    if (!g) return null;
    const sweep = A.arcSweep(g);
    if (Math.abs(sweep) >= 359.999) return null;
    const [a, b] = [o.points[0], o.points.at(-1)].map(written);
    if (samePoint(a, b)) return null;
    const idealMid = A.arcPoint(g, g.start + sweep / 2);
    const m = KR.settledMid(a, idealMid, b, written, g);
    const raw = globalThis.WaffleGeometry?.arcFrom3?.(a, m, b);
    const fg = raw ? (A.fileArc ? A.fileArc(raw) : raw) : null;
    if (!fg) return null;
    const fgSweep = A.arcSweep(fg);
    if (Math.sign(fgSweep) !== Math.sign(sweep) || Math.abs(fgSweep - sweep) >= 1 || Math.abs(fg.r - g.r) > g.r * 0.015) return null;
    for (const t of [0.25, 0.5, 0.75]) {
      const p0 = A.arcPoint(g, g.start + sweep * t), p1 = A.arcPoint(fg, fg.start + fgSweep * t);
      if (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) > 0.001) return null;
    }
    return "(start " + point(a) + ") (mid " + point(m) + ") (end " + point(b) + ")";
  }
  // A KiCad outline closes itself: a last point on the first is written once (read back, it doubled).
  const ring = points => pts(points.length > 3 && samePoint(points[0], points.at(-1)) ? points.slice(0, -1) : points);
  // A lock is KiCad 6's bare word straight after the record's head, before a gr_text's text, which the
  // importer reads in each form KiCad writes (import-kicad.js lockedOf).
  const lock = o => o?.locked === true ? " " + KR.locked(true) : "";

  // The notes of an export: each once, with the objects it names or how often it came up.
  function notebook() {
    const notes = new Map();
    return {
      add(text, name) {
        if (!text) return;
        const row = notes.get(text) || {count: 0, names: new Set()};
        row.count++; if (name) row.names.add(name);
        notes.set(text, row);
      },
      list: () => [...notes].map(([text, {count, names}]) => text + (names.size ? " (" + [...names].slice(0, 12).join(", ") + (names.size > 12 ? " and " + (names.size - 12) + " more" : "") + ")" : count > 1 ? " (" + count + " instances)" : ""))
    };
  }

  // The 3D models of a definition's footprint as KiCad places them (y up, angles the other way round from
  // step-export.js eulerPlacement): its STEP bodies, or the model it names. Each file and placement once,
  // with its asset where the project holds the file itself, and the bodies KiCad has no record for counted.
  // docBodyModels: board bodyModels for placed parts; placed: the models it names as they stand, for a placed part.
  function footprintModels(def, fp, isPrimary = true, docBodyModels = null, placed = null) {
    const models = [], seen = new Set();
    const fpAssets = new Map((fp.bodyModels || []).filter(a => a?.id != null).map(a => [a.id, a]));
    const docAssets = docBodyModels?.length ? new Map(docBodyModels.filter(a => a?.id != null).map(a => [a.id, a])) : null;
    const three = (v, or) => [0, 1, 2].map(i => inRange(v?.[i]) ? v[i] : or);
    // A file that KiCad finds in a folder of its own models keeps that path. One of the KiCad project goes with the board. A name
    // without a folder is KiCad's from the project folder: it is written, and reported, as the reader takes it.
    const add = (m, asset) => {
      const link = asset && (asset.link || P.linkOf(asset)), named = link && !P.isProjectLink(link);
      const name = String(named || !m.file ? link : m.file), model = {file: KR.modelPath(name).link || name, offset: three(m.offset, 0), rotation: three(m.rotation, 0).map(v => v ? -v : 0), scale: three(m.scale, 1), hidden: !!m.hidden};
      const key = JSON.stringify([model.file, model.offset.map(KR.r4), model.rotation.map(KR.r4), model.scale, model.hidden]);
      if (!seen.has(key)) { seen.add(key); models.push({...model, asset: asset && !named && (asset.stepText || asset.zlib || asset.sha256 || asset.model) ? asset : null}); }
    };
    // A body's model can be the copy of another one (assetId), which then holds the file.
    const resolveFrom = (assets, id) => {
      let asset = assets?.get(id);
      if (!asset) return null;
      const first = asset;
      for (const visited = new Set(); assets.has(asset?.assetId) && !visited.has(asset); ) { visited.add(asset); asset = assets.get(asset.assetId); }
      return {...asset, file: asset.file || first.file};
    };
    const assetOf = b => b.footprintModel ? resolveFrom(fpAssets, b.modelId) : (resolveFrom(docAssets, b.modelId) || resolveFrom(fpAssets, b.modelId));
    const named = fp.model3d || (isPrimary ? def?.model3d : null), bodies = (fp.bodies3d || []).filter(Boolean), steps = bodies.filter(b => b.type === "step");
    let nameless = 0, below = 0;
    steps.forEach((b, i) => {
      // The first body of a footprint can stand for the model it names (footprint-editor.js).
      const asset = assetOf(b) || (i ? null : named), file = P.linkOf(asset) || b.file || asset?.file;
      if (!file) nameless++;
      else if (b.side === "Bottom") below++;
      else add({...b, file, offset: [b.at?.[0], -(b.at?.[1] || 0), b.dz ?? b.standoff ?? b.minZ], rotation: [b.rotation?.[0], b.rotation?.[1], (b.rotation?.[2] || 0) + (b.angle || 0)]}, asset);
    });
    if (!models.length) for (const m of placed || P.modelsOf(null, named, named, fp)) if (m.file || m.link) add({...m, file: P.linkOf(m) || m.file}, m);
    return {models, extruded: bodies.length - steps.length, nameless, below};
  }

  // The 3D models of a placed part (step-export.js model): its own bodies or its footprint's, else the model it names.
  // KiCad turns the models of a footprint on the bottom about X, and has no side of its own for one of them.
  function placedModels(item, def, fp, doc, defs) {
    const M = A.pcbMirror, bottom = item.layer === "Bottom", up = bottom ? -1 : 1, own = !!item.bodies3d?.length, bodies = own ? item.bodies3d : fp.bodies3d || [];
    const from = def?.model3d || fp.model3d, named = bodies.length ? null : M.modelOn(item, def, from, defs);
    return footprintModels(null, {
      bodyModels: fp.bodyModels || [],
      bodies3d: bodies.map(raw => {
        const b = M.bodyOn(item, raw), [x, y] = b.at || [0, 0];
        return {...b, side: (b.side === "Bottom") === bottom ? "Top" : "Bottom", at: [item.mirror ? -x : x, y * up], angle: (b.angle || 0) * up};
      })
    }, true, own ? doc?.bodyModels : null, P.modelsOf(item, named, from, fp).map(m => bottom && m.flip === "y" ? M.halfTurn({...m, flip: undefined}) : m));
  }

  const sanitizeFileStem = (s, fallback) => KR.safeName(String(s ?? "").replace(/[:/\\*?"<>|\x00-\x1f]/g, "_"), fallback);
  // The name, or with a number after it where that name is used.
  function unused(base, used) {
    let name = base, k = 1;
    while (used.has(name.toLowerCase())) name = base + "_" + (++k);
    used.add(name.toLowerCase());
    return name;
  }

  // The folder of the 3D models that the design holds itself, beside its board or its .pretty folder: place(model)
  // is the path the footprint names. KiCad's own libraries are laid out so.
  function modelFolder(libName, project, report) {
    const folder = libName + ".3dshapes", files = [], paths = new Map(), used = new Set();
    let total = 0;
    function place({file, asset}) {
      const data = asset.stepText || asset.zlib ? asset : project?.blobs?.[asset.sha256], key = data?.zlib || data?.stepText;
      if (paths.has(key)) return paths.get(key);
      let bytes;
      try {
        bytes = key && globalThis.WaffleZip?.stepBytes(data);
        if (!bytes) throw Error("its file is not loaded");
        if (total + bytes.length > 128 * 1048576) throw Error("the models exceed 128 MB");
      } catch (e) { report("A 3D model was left out (" + e.message + "): " + file + "."); return null; }
      total += bytes.length;
      const name = unused(sanitizeFileStem(file.split(/[\\/]/).pop().replace(/\.(step|stp)$/i, ""), "model"), used);
      if (!files.length) report("The 3D models are in the folder " + folder + ". Keep it next to the KiCad project file: the footprints look for them there.");
      files.push({name: folder + "/" + name + ".step", bytes});
      paths.set(key, "${KIPRJMOD}/" + folder + "/" + name + ".step");
      return paths.get(key);
    }
    return {files, place};
  }

  // A region's outline and then its holes, as rings of points. The points of one that has holes already join them by a cut.
  const regionRings = o => { const region = globalThis.WaffleBoardShape?.regionOf(o), rings = region?.cutouts?.length && WaffleBoardShape.flatten(region); return rings ? [rings.outline, ...rings.cutouts] : [o.points || []]; };

  const netId = (file, net) => file.netId?.(net) || 0;
  // How far the solder mask opens past a line on outer copper (pcb-appearance.js traceOpenings), or undefined.
  // KiCad holds it from version 9 on, as the line's second layer.
  function opening(o, layer) {
    const side = o.maskExpansion !== undefined && /^([FB])\.Cu$/.exec(layer || "")?.[1];
    return side && WafflePCBAppearance.traceOpenings(o, side === "F" ? "Top" : "Bottom").some(film => / mask$/.test(film.layer)) ? o.maskExpansion : undefined;
  }
  const onLayer = (layer, open) => open === undefined ? "(layer " + q(layer) + ")" : "(layers " + q(layer) + " " + q(layer[0] + ".Mask") + ") (solder_mask_margin " + n(open) + ")";
  const tail = (file, layer, width, fill, key, open) => file.library
    ? KR.stroke(width, "solid") + (fill ? " (fill " + fill + ")" : "") + " " + onLayer(layer, open) + " " + file.id(key)
    : onLayer(layer, open) + " (width " + n(width) + ")" + (fill ? " (fill " + fill + ")" : "") + " " + file.id(key);

  // A text that turns with its footprint writes "unlocked" inside its position, the one place every
  // KiCad from 6 on reads it; a bare word after (at) stops KiCad 8 and later loading the board.
  function text(file, o) {
    const place = at(o.at, o.angle, o.exact);
    const body = "(" + o.head + " " + q(o.text) + " " + (o.upright === false ? place.slice(0, -1) + " unlocked)" : place) + " (layer " + q(o.layer) + (o.knockout ? " knockout" : "") + ")" +
      (o.hide ? " hide" : "") + " " + KR.effects({...o, hide: false});
    const k = o.shapeKey ? o.shapeKey(body) : o.key;
    return body + " " + file.id(k) + ")";
  }

  // A zone: a pour, copper with a net, or (keepout) a rule area. KiCad reads an outline after the first as a hole.
  function zone(file, o) {
    const net = o.net || "", one = o.layers.length === 1 && o.layers[0] !== "*.Cu", layers = "(" + (one ? "layer " : "layers ") + o.layers.map(q).join(" ") + ")";
    const parts = ["(zone" + lock(o) + " (net " + netId(file, net) + ") (net_name " + q(net) + ") " + layers + " " + file.id(o.key)];
    if (o.name) parts.push("(name " + q(o.name) + ")");
    parts.push("(hatch edge 0.5)");
    if (o.priority) parts.push("(priority " + o.priority + ")");
    parts.push("(connect_pads" + (o.connect ? " " + o.connect : "") + " (clearance " + n(o.clearance ?? 0) + "))", "(min_thickness " + n(o.minThickness ?? .25) + ")");
    // Without "no" KiCad reads a copper zone as KiCad 5's, its fill outlines stroked min_thickness wide.
    parts.push(o.keepout ? "(keepout " + o.keepout + ")" : "(filled_areas_thickness no)");
    const f = o.fill || {}, filled = !o.keepout && o.fills?.length;
    parts.push("(fill" + (filled ? " yes" : "") + (f.hatch ? " (mode hatch)" : "") + " (thermal_gap " + n(f.gap ?? .5) + ") (thermal_bridge_width " + n(f.bridge ?? .5) + ")" +
      (f.island != null ? " (island_removal_mode " + f.island + ")" + (f.island === 2 ? " (island_area_min " + n(f.islandArea) + ")" : "") : "") +
      (f.hatch ? " (hatch_thickness " + n(f.hatch.width) + ") (hatch_gap " + n(f.hatch.gap) + ") (hatch_orientation " + n(f.hatch.angle) + ")" : "") + ")");
    for (const outline of [o.outline, ...(o.holes || [])]) parts.push("(polygon " + ring(outline) + ")");
    if (filled) for (const [layer, points] of o.fills) parts.push("(filled_polygon (layer " + q(layer) + ") " + ring(points) + ")");
    return parts.join(" ") + ")";
  }
  // Keep-outs (pcb-draw.js) and polygon cut-outs: rule areas on their copper layer, or on every copper layer.
  // A placed footprint's rule area has board coordinates, a library file's its own.
  function ruleArea(file, o, parent, key) {
    const {note, library} = file, cut = o.cutout === true, all = cut ? o.layer === "Multi" : o.keepout !== true;
    const layer = all ? null : KR.waffleLayerToKiCad(o.layer || parent?.layer, {technical: false});
    if (!all && !isCu(layer)) { note((cut ? "Polygon cut-outs" : "Keep-outs") + " on layers KiCad cannot map omitted."); return []; }
    const disk = o.kind === "circle" && o.r > 0 && A.arcProjection({c: [o.x, o.y], r: o.r + (o.width || 0) / 2, start: 0, end: 360, ccw: true}).slice(0, -1);
    const [area, ...holes] = regionRings(o), outlines = (disk ? [disk] : cut || holes.length ? [area] : WafflePCBDraw.keepoutOutlines(o)).filter(points => points.length > 2);
    if (!outlines.length) { note((cut ? "Polygon cut-outs" : "Keep-outs") + " without an area omitted."); return []; }
    note(cut ? "Polygon pour cut-outs became KiCad rule areas that forbid copper pours." : "Keepout objects became KiCad keep-out rule areas.");
    const place = points => parent && !library ? points.map(p => A.world(p, parent)) : points;
    file.counts.keepouts += outlines.length;
    return outlines.map((outline, i) => zone(file, {key: i ? key + "/keepout/" + i : key, layers: all ? file.copper : [layer], outline: place(outline), holes: holes.map(place),
      name: cut ? o.name : "", clearance: 0, locked: !parent && o.locked, keepout: cut ? "(tracks allowed) (vias allowed) (pads allowed) (copperpour not_allowed) (footprints allowed)" : keepoutRules(file, o)}));
  }
  // A keep-out's restrictions (model.js keepoutBlocks) as KiCad's. KiCad has one pad restriction: it
  // blocks pads when the keep-out blocks either kind.
  function keepoutRules({note}, o) {
    const blocks = kind => A.keepoutBlocks(o, kind), on = b => b ? "not_allowed" : "allowed";
    if (blocks("smdPad") !== blocks("throughPad")) note("Keep-outs that block only SMD or only through-hole pads block all pads in KiCad.");
    return "(tracks " + on(blocks("track")) + ") (vias " + on(blocks("via")) + ") (pads " + on(blocks("smdPad") || blocks("throughPad")) + ") (copperpour " + on(blocks("copper")) + ") (footprints allowed)";
  }

  // Stroke text and TrueType text in a named face stay editable KiCad text (including KiCad 7+ knockout text);
  // barcode and framed text become filled polygons identical to the Gerber regions, as does every text asked for exactly.
  function lettering(file, o, parent, layer, key, exactText) {
    o = WafflePCBText.withLetters(o, file.doc);
    const textLayer = {layer: parent ? o.layer : o.layer || "Silk"};
    const tryKnockout = !exactText && o.inverted === true && !o.frame && o.font !== "barcode";
    const k = exactText ? {mode: "poly", ...WafflePCBText.toPrimitives(o, textLayer)}
      : WafflePCBText.kicad(tryKnockout ? {...o, inverted: false} : o, textLayer);
    const stem = parent ? "fp_" : "gr_", locked = parent ? "" : lock(o);
    const emit = (k2, body) => body + " " + file.id(parent && file.shapeKey ? file.shapeKey(body) : k2) + ")";
    const tailNoId = (l, w, f, open) => file.library
      ? KR.stroke(w, "solid") + (f ? " (fill " + f + ")" : "") + " " + onLayer(l, open)
      : onLayer(l, open) + " (width " + n(w) + ")" + (f ? " (fill " + f + ")" : "");
    if (k.mode === "poly") {
      const out = [];
      k.regions.forEach((r, i) => out.push(emit(key + "/poly/" + i, "(" + stem + "poly" + locked + " " + pts(r) + " " + tailNoId(layer, 0, "solid"))));
      k.strokes.forEach((st, i) => { for (let j = 1; j < st.points.length; j++) out.push(emit(key + "/stroke/" + i + "/" + j, "(" + stem + "line" + locked + " (start " + point(st.points[j - 1]) + ") (end " + point(st.points[j]) + ") " + tailNoId(layer, st.width, null))); });
      return out;
    }
    if (k.note) file.note(k.note);
    return [text(file, {head: parent ? "fp_text user" : "gr_text" + locked, text: o.text, at: [o.x, o.y], angle: (parent?.angle || 0) + (Number.isFinite(o.angle) ? o.angle : 0),
      exact: parent ? undefined : file.precision?.angle(o), upright: parent ? o.upright : undefined, layer, key, shapeKey: parent ? file.shapeKey : undefined,
      knockout: tryKnockout, face: k.face, size: k.size, fontWidth: k.fontWidth, thickness: o.width > 0 ? o.width : Math.min(.15, k.size / 6), bold: o.bold, italic: k.italic,
      lineSpacing: o.lineSpacing > 0 ? o.lineSpacing * 3 / 5 : undefined, justify: k.justify})];
  }

  // The records of one drawing: a footprint's own (parent: the placed footprint) or the board's.
  function graphic(file, o, parent, key, exactText = false) {
    const out = records(file, o, parent, key, exactText);
    file.counts.graphics += out.length;
    return out;
  }
  function records(file, o, parent, key, exactText) {
    const {library, note} = file;
    if (o.keepout === true || o.cutout === true || /^keep-?out/i.test(o.layer || "")) return ruleArea(file, o, parent, key);
    const lettered = o.kind === "text" || o.kind === "label";
    // Footprint special strings become KiCad text variables, resolved per footprint. On a board, one laid
    // out by its source's text box is drawn with its part's own text.
    if (parent && lettered && /^\.(?:designator|comment)$/i.test(o.text)) {
      const ref = /^\.designator$/i.test(o.text);
      if (o.sourceTextBox && !library) o = {...o, text: String(parent[ref ? "ref" : "value"] || "")};
      else o = {...o, sourceTextBox: null, text: ref ? "${REFERENCE}" : "${VALUE}"};
    }
    // A footprint's drawings have no lock of their own (the importer reports a source one).
    const stem = parent ? "fp_" : "gr_", side = parent?.layer === "Bottom" ? "B." : "F.", locked = parent ? "" : lock(o);
    const layer = o.layer ? file.layer(o.layer) : side + (o.style === "package" ? "Fab" : o.style === "courtyard" ? "CrtYd" : "SilkS");
    if (!layer) { note("Graphic on unsupported layer " + String(o.layer) + " omitted."); return []; }
    if (isCu(layer) && o.net && file.netCopper) { file.netCopper(o, parent, layer, key); return []; }
    if (lettered) {
      if (!okPt([o.x, o.y])) { note("Text with invalid or out-of-range coordinates omitted."); return []; }
      if (o.text) return lettering(file, o, parent, layer, key, exactText);
      if (!parent && !exactText && o.text === "") {
        return [text(file, {head: "gr_text" + locked, text: "", at: [o.x, o.y], angle: Number.isFinite(o.angle) ? o.angle : 0,
          exact: file.precision?.angle(o), layer, key, size: inRange(o.size) && o.size > 0 ? o.size : 1.27, thickness: o.width > 0 ? o.width : .15, knockout: !!o.inverted})];
      }
      return [];
    }
    const tailNoId = (l, w, f, open) => file.library
      ? KR.stroke(w, "solid") + (f ? " (fill " + f + ")" : "") + " " + onLayer(l, open)
      : onLayer(l, open) + " (width " + n(w) + ")" + (f ? " (fill " + f + ")" : "");
    const emit = (head, w, f, k, open) => {
      const body = head + " " + tailNoId(layer, w, f, open);
      return body + " " + file.id(parent && file.shapeKey ? file.shapeKey(body) : k) + ")";
    };
    // A filled outline is its area alone unless it is stroked too (resolved-geometry-curves.js artworkInk); a disk always is.
    const area = o.fill && o.kind !== "circle" && o.points?.length > 2;
    const width = area && !o.strokeOutline ? 0 : inRange(o.width) && o.width >= 0 ? o.width : /CrtYd$/.test(layer) ? .05 : .12, fill = o.fill ? "solid" : "none";
    if (o.kind === "circle") {
      if (!okPt([o.x, o.y]) || !(o.r > 0) || !inRange(o.x + o.r)) { note("Circles with invalid or out-of-range geometry omitted."); return []; }
      return [emit("(" + stem + "circle" + locked + " (center " + point([o.x, o.y]) + ") (end " + point([o.x + o.r, o.y]) + ")", width, fill, key)];
    }
    let ps = o.points || [];
    if (ps.length < 2) { note("Drawings of a kind KiCad has no record for were omitted: " + (o.kind || "unnamed") + ".", parent?.ref); return []; }
    if (!ps.every(okPt)) { note("Drawings with invalid or out-of-range coordinates omitted."); return []; }
    const open = opening(o, layer);
    if (isCu(layer) && Number.isFinite(o.pasteExpansion)) note("Solder paste openings over tracks and drawings were left out.", parent?.ref);
    const fullArc = parent && !o.closed && !o.fill ? A.pathArc(o) : null;
    if (fullArc && Math.abs(A.arcSweep(fullArc)) >= 359.999 && fullArc.r > 0 && okPt(fullArc.c) && inRange(fullArc.c[0] + fullArc.r)) {
      return [emit("(fp_circle (center " + point(fullArc.c) + ") (end " + point([fullArc.c[0] + fullArc.r, fullArc.c[1]]) + ")", width, "none", key, open)];
    }
    const through = !o.closed && !o.fill && arcThrough(o);
    if (through) return [emit("(" + stem + "arc" + locked + " " + through, width, null, key, open)];
    const curve = !o.closed && !o.fill && bezierControls(o);
    if (curve) return [emit("(" + stem + "curve" + locked + " " + pts(curve), width, null, key, open)];
    // An open path whose ends meet is written as a polygon, without its last point; a polygon keeps the
    // points it has (one read from KiCad with its first point repeated reads back the same).
    const loop = ps.length > 2 && samePoint(ps[0], ps.at(-1));
    const corners = library && rectangle(ps, o.closed || o.fill);
    if (corners) return [emit("(" + stem + "rect (start " + point(corners) + ") (end " + point(corners.slice(2)) + ")", width, fill, key, open)];
    if (loop && !o.fill && !o.closed) ps = ps.slice(0, -1);
    const [outer, ...holes] = area ? regionRings(o) : [];
    if (holes.length) {
      // KiCad's polygon has no holes of its own: they join its outline by a cut, and a stroke would follow the cut.
      return [emit("(" + stem + "poly" + locked + " " + pts(fracture([outer, ...holes])), 0, fill, key),
        ...(width > 0 ? [emit("(" + stem + "poly" + locked + " " + ring(outer), width, "none", key + "/outline")] : [])];
    }
    if ((o.fill || o.closed || loop) && ps.length >= 3) return [emit("(" + stem + "poly" + locked + " " + pts(ps), width, fill, key, open)];
    const lines = [];
    for (let i = 1; i < ps.length; i++) {
      // A line that starts where it ends is a dot KiCad plots; inside a path it adds nothing.
      if (ps.length > 2 && samePoint(ps[i - 1], ps[i])) continue;
      // The first line is the object's own record (its UUID, when read from KiCad); the rest derive theirs.
      lines.push(emit("(" + stem + "line" + locked + " (start " + point(ps[i - 1]) + ") (end " + point(ps[i]) + ")", width, null, lines.length ? key + "/line/" + i : key, open));
    }
    return lines;
  }

  // A pad whose margin differs from the board's writes it; KiCad before 9 reads a pad's zero margin as the board's,
  // so its smallest length stands for it there. A library file has no board: it writes the margins its pads have.
  const margin = ({library, modern}, v, board, name) => !inRange(v) || !library && Math.abs(v - board) < 1e-9 ? ""
    : " (" + name + " " + n(v === 0 && !library && !modern ? 1e-6 : v) + ")";

  // A slot (slotLength along slotAngle from the pad's X axis) is KiCad's oval drill, sized along the written pad's axes.
  // One at an angle to them turns the pad with it, by `turn`, and its lands stay where they were.
  function drillOf(o) {
    const d = o.drill || 0, slot = d > 0 && inRange(o.slotLength) && o.slotLength > d + 1e-6;
    if (!slot) return {size: [d, d], turn: 0};
    const quarters = (o.slotAngle || 0) / 90, oblique = Math.abs(quarters - Math.round(quarters)) > 1e-8;
    return {slot, size: oblique || Math.round(quarters) % 2 === 0 ? [o.slotLength, d] : [d, o.slotLength], turn: oblique ? o.slotAngle : 0};
  }
  // The lands of a pad or via on the file's copper layers, the front one first. A drilled one gets a land where it has
  // none (an empty row of its stack, a plane layer): for a plated barrel, KiCad's remove_unused_layers drops unused
  // lands (including end layers when keepEnd is false, unless copper still joins the barrel there). kept: the layers to
  // list in zone_layer_connections (where a zone joins, or a kept land has no copper connection to hold it).
  // named: an unplated hole's layers with copper, where some have none (KiCad plots no land of a stack that has one no
  // larger than the hole). faces: the front and back lands as they are.
  function padLands(file, o, parent = null, padIndex = null) {
    const via = o.kind === "via", d = o.drill || 0, L = WaffleResolvedLand;
    if (!(d > 0) || !WafflePCBAppearance.hasPadRows(o) && !file.planes?.size) { const land = via ? {...o, w: o.diameter, h: o.diameter} : o; return {lands: [land], faces: [land, land]}; }
    const inner = Object.keys(o.padStack || {}).reduce((m, l) => Math.max(m, +/^Inner (\d+)$/.exec(l)?.[1] || 0), 1);
    const keys = file.library ? ["Top", ...Array.from({length: inner}, (_, i) => "Inner " + (i + 1)), "Bottom"] : file.copper.map(l => KR.kicadLayerToWaffle(l));
    const unplated = !via && !WafflePCBAppearance.padPlated(o), solid = land => !land.holeOnly && land.w > 0 && land.h > 0, own = keys.map(l => L.effective(o, l, keys));
    // A land no wider than its slot has copper where it is longer.
    const {size: [w, h], turn} = drillOf(o), beyond = land => (Math.round(((land.angle || 0) - (o.angle || 0) - turn) / 90) % 2 ? land.h > w + 1e-6 || land.w > h + 1e-6 : land.w > w + 1e-6 || land.h > h + 1e-6);
    const found = own.map((land, i) => solid(land) && !file.planes?.has(keys[i]) && (!unplated || Math.min(land.w, land.h) > d + 1e-6 || o.plotLand && beyond(land)) ? land : null);
    const hole = {...o, w, h, shape: "round", angle: (o.angle || 0) + turn}, any = found.find(Boolean) || unplated && own.find(solid) || hole;
    const spanned = keys.map(l => !via || globalThis.WaffleViaStack.inSpan(o, l)), ends = unplated ? [] : [spanned.indexOf(true), spanned.lastIndexOf(true)];
    if (unplated) {
      const named = any !== hole && found.some((land, i) => !land && spanned[i]) ? keys.filter((_, i) => found[i] && spanned[i]).map(l => KR.waffleLayerToKiCad(l)) : null;
      return {lands: found.map(land => land || any), faces: [own[0], own.at(-1)], ...(named?.length ? {named} : {})};
    }
    const removed = any !== hole && found.some((land, i) => !land && spanned[i]);
    if (!removed) return {lands: found.map((land, i) => land || (ends.includes(i) ? hole : any)), faces: [own[0], own.at(-1)]};
    const keepEnd = ends.every(i => i >= 0 && !!found[i]);
    const joins = file.barrelJoins ? file.barrelJoins(o, parent, padIndex) : null;
    const kept = keys.filter((key, i) => {
      if (!spanned[i] || !found[i] || keepEnd && ends.includes(i)) return false;
      const j = joins?.(key, found[i]);
      return !j || j.zone || !j.copper;
    }).map(l => KR.waffleLayerToKiCad(l));
    const lands = found.map((land, i) => land || (spanned[i] && joins?.(keys[i], any)?.copper ? hole : any));
    return {lands, faces: [own[0], own.at(-1)], kept, keepEnd};
  }
  // The record that leaves out a barrel's unused lands, keeping end layers when both have a land and listing zone
  // connections where zones (or kept lands without tracks) hold them. KiCad 6's documented format has the flags without the list.
  const unusedLands = (kept, keepEnd = true) => !kept ? "" : " (remove_unused_layers)" + (keepEnd ? " (keep_end_layers)" : "") + (kept.length ? " (zone_layer_connections " + kept.map(q).join(" ") + ")" : "");
  const landKey = ({w, h, shape, roundrectRadiusRatio, x, y, angle, poly}) => JSON.stringify([w, h, shape, roundrectRadiusRatio, x, y, angle || 0, poly]);
  // Whether the pad's copper differs between layers in a way that needs KiCad 9's version of the file.
  function stacked(file, o, parent = null, padIndex = null) {
    const {lands, kept} = padLands(file, o, parent, padIndex);
    return !!kept?.length || new Set(lands.map(landKey)).size > 1;
  }
  // A land as KiCad writes it within pad o, turned `turn` past its own angle: {shape, size, extra, offset}, or null.
  // The land engine names the shape (pcb-appearance.js padShape): a round pad with unequal sides is a capsule, which is
  // KiCad's oval. What has no KiCad pad (an ellipse, an octagon, a land at an angle to its pad) is written as its outline.
  // An interior point of a (possibly concave) polygon with maximal inscribed circle radius, so a custom pad
  // anchor never sits outside its copper polygon in an empty cavity.
  function interiorAnchor(poly, least) {
    const tris = A.triangulateRing?.(poly);
    if (!tris?.length) return null;
    let bestAt = null, bestR = 0;
    for (const [p0, p1, p2] of tris) {
      if (!p0 || !p1 || !p2) continue;
      const l0 = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]), l1 = Math.hypot(p0[0] - p2[0], p0[1] - p2[1]), l2 = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      const perim = l0 + l1 + l2;
      if (!(perim > 1e-9)) continue;
      const area2 = Math.abs((p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0]));
      const inR = area2 / perim;
      if (inR > bestR) {
        bestR = inR;
        bestAt = [(l0 * p0[0] + l1 * p1[0] + l2 * p2[0]) / perim, (l0 * p0[1] + l1 * p1[1] + l2 * p2[1]) / perim];
      }
    }
    if (!bestAt || !(bestR > 1e-5)) return null;
    const atPt = written(bestAt), shifted = poly.map(q => [q[0] - atPt[0], q[1] - atPt[1]]);
    const size = Math.max(0.002, Math.min(least, Math.floor(bestR * 1.8 * 1e6) / 1e6));
    return A.landWithin(true, size, size, shifted) ? {at: atPt, shifted, size} : null;
  }
  function landRecord(file, land, o, turn, d) {
    const L = WaffleResolvedLand, even = Math.abs(land.w - land.h) < 1e-6, kind = L.shape(land.shape, land.w, even ? land.w : land.h, true);
    if (!kind) { file.note("Unsupported pad shape " + String(land.shape).toLowerCase() + " omitted."); return null; }
    const own = o.angle || 0, spin = kind === "circle" ? 0 : (land.angle || 0) - own - turn, quarters = spin / 90;
    const size = Math.round(quarters) % 2 ? [land.h, land.w] : [land.w, land.h], off = A.rotate([land.x - o.x, land.y - o.y], -own - turn);
    const offset = Math.hypot(...off) > 1e-6 ? " (offset " + point(off) + ")" : "", plain = {circle: "circle", obround: "oval", rect: "rect", roundrect: "roundrect"}[kind];
    // KiCad plots none of an unplated hole's lands where one is a circle no wider than the hole: across a slot it is an oval.
    const across = plain === "circle" && land.w > d + 1e-6 && land.w <= drillOf(o).size[0] + 1e-6 && !WafflePCBAppearance.padPlated(o);
    if (plain && Math.abs(quarters - Math.round(quarters)) < 1e-8) return {shape: across ? "oval" : plain, size, extra: kind === "roundrect" ? " (roundrect_rratio " + n(A.padCornerRatio(land)) + ")" : "", offset};
    const custom = kind === "custom", outline = WaffleLandContours.outline(L.geometry(land)).map(p => spin ? A.rotate(p, spin) : p);
    if (!outline.every(okPt)) { file.note("Pads with an outline out of range omitted."); return null; }
    if (kind === "ellipse" || kind === "obround") file.note("Elliptical pads, and capsule pads at an angle to their slot or stack, use outlines of straight sides.");
    // The importer holds a trapezoid and a chamfered rectangle as their outlines: they are KiCad's own pads again.
    const native = custom && !land.sourceAnchor ? KR.parametricPad(outline) : null;
    if (native) return {...native, offset};
    // The copper is exactly the outline, around the source's own anchor while that still lies within it
    // (import-kicad.js sourceAnchor, model.js landWithin), else around a small interior anchor.
    const a = custom ? land.sourceAnchor : null, round = a?.shape !== "rect", kept = a && inRange(a.w) && inRange(a.h) && Math.min(a.w, a.h) >= Math.max(d, 1e-6) && (round || !spin) && A.landWithin(round, a.w, a.h, outline);
    const least = Math.max(d, custom ? .01 : Math.min(land.w, land.h) * .25);
    let finalOutline = outline, anchorSize = kept ? [a.w, a.h] : [least, least], shift = null;
    if (!kept && !(d > 0) && !A.landWithin(true, least, least, outline)) {
      const inside = interiorAnchor(outline, least);
      if (inside) { finalOutline = inside.shifted; anchorSize = [inside.size, inside.size]; shift = inside.at; }
    }
    return {shape: "custom", size: anchorSize, offset, ...(shift ? {shift} : {}),
      extra: " (options (clearance outline) (anchor " + (kept && !round ? "rect" : "circle") + ")) (primitives (gr_poly " + pts(finalOutline) + " (width 0) (fill yes)))"};
  }
  // The records of the layers behind the front one: KiCad's front, inner and back lands, or one for each layer.
  function padstack(lands) {
    const [front, ...rest] = lands, back = rest.pop(), same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if ([...rest, back].every(l => same(l, front))) return "";
    const one = (name, l) => " (layer " + q(name) + " (shape " + l.shape + ") (size " + point(l.size) + ")" + l.extra + l.offset + ")", inner = rest[0] || front;
    return rest.every(l => same(l, inner)) ? " (padstack (mode front_inner_back)" + one("Inner", inner) + one("B.Cu", back) + ")"
      : " (padstack (mode custom)" + rest.map((l, i) => one("In" + (i + 1) + ".Cu", l)).join("") + one("B.Cu", back) + ")";
  }

  // A via's front land, and the record of its other lands where they differ.
  function viaStack(file, o, parent = null, padIndex = null) {
    const {lands, kept, keepEnd} = padLands(file, o, parent, padIndex), size = lands[0].w;
    if (lands.some(l => WaffleResolvedLand.shape(l.shape, l.w, l.w, true) !== "circle")) file.note("KiCad's vias are round: the lands of vias of another shape became circles of the same width.");
    return {size, stack: unusedLands(kept, keepEnd) + (lands.some(l => l.w !== size)
      ? " (padstack (mode custom)" + lands.map((land, i) => i ? " (layer " + q(file.copper[i]) + " (size " + n(land.w) + "))" : "").join("") + ")" : "")};
  }

  // A pad's records: the pad at p in its footprint, then a pad for each mask or paste opening it cannot hold itself.
  // zoneConnect: KiCad's code for how it joins the zones of its net, where that is not by the zone's own setting.
  function pad(file, o, parent, p, key, source, zoneConnect, padIndex = null) {
    const {note, id} = file, name = [parent.ref, o.number].filter(Boolean).join(" pad ") || "unnamed";
    const d = o.drill || 0, layer = o.layer || (d > 0 ? "Multi" : parent.layer || "Top"), l = KR.waffleLayerToKiCad(layer, {technical: false});
    const given = o, boardMask = file.film?.mask || 0;
    // A hole without a land is written with one of its own size, along its slot. Its mask opening is measured from no land
    // at all, as Altium plots it, and KiCad's from the written one.
    if (o.holeOnly === true && d > 0) o = {...o, padStack: null, shape: "round", w: drillOf(o).slot ? o.slotLength : d, h: d, angle: (o.angle || 0) + (o.slotAngle || 0), slotAngle: 0,
      maskExpansion: (Number.isFinite(o.maskExpansion) ? o.maskExpansion : boardMask) - d / 2};
    // A surface pad has the land of its own layer.
    else if (!(d > 0)) { const own = WaffleResolvedLand.effective(o, layer); p = [p[0] + own.x - o.x, p[1] + own.y - o.y]; o = own; }
    const {w, h} = o, {size: hole, slot, turn} = drillOf(o);
    if (!okPt(p) || !inRange(w) || !inRange(h) || !(w > 0 && h > 0) || o.drill != null && !inRange(o.drill) || d < 0) { note("Pads without a valid position, size or drill omitted.", name); return []; }
    // KiCad reads and plots a land smaller than its drill as it stands.
    const bare = d >= Math.min(w, h) - 1e-6, npth = d > 0 && !WafflePCBAppearance.padPlated(o, parent, layer), net = npth && bare ? "" : file.padNet?.(parent, o) || "";
    const film = !(d > 0) && ["F.Paste", "B.Paste", "F.Mask", "B.Mask"].includes(l);
    const type = npth ? "np_thru_hole" : d > 0 ? "thru_hole" : o.kicadPadType === "connect" ? "connect" : "smd";
    if (!(d > 0) && !film && (!isCu(l) || layer === "Multi")) { note("Surface pads on unresolved copper layers omitted.", name); return []; }
    if (d > 0 && !npth && layer !== "Multi") note("Drilled pads use through plating on all copper layers. Confirm their source pad stacks.");
    if (A.backdrillsOf(o).length) note("The back-drill of a pad is not transferred.", name);
    const surf = l?.startsWith("F.") ? "F." : l?.startsWith("B.") ? "B." : "";
    // A margin that shrinks an opening to nothing closes it (mask-openings.js).
    const closed = v => Number.isFinite(v) && Math.min(w, h) + 2 * v <= 1e-6, maskClosed = closed(o.maskExpansion), noPaste = o.noPaste === true || closed(o.pasteExpansion);
    const opens = side => o.tent?.[side === "F." ? "top" : "bottom"] !== true && !maskClosed && !file.covered?.(given, parent, side === "F." ? "Top" : "Bottom");
    const apertures = !film && !(d > 0) && surf && !noPaste && Array.isArray(o.pasteApertures)
      ? o.pasteApertures.filter(a => a && okPt([a.x, a.y]) && inRange(a.w) && inRange(a.h) && a.w > 0 && a.h > 0) : [];
    const {lands, faces, named, kept, keepEnd} = padLands(file, o, parent, padIndex), openings = [];
    const holeMax = Math.max(hole[0], hole[1]), holeMin = Math.min(hole[0], hole[1]);
    const fitsHole = ld => ld.holeOnly || Math.max(ld.w, ld.h) <= holeMax + 1e-6 && Math.min(ld.w, ld.h) <= holeMin + 1e-6;
    const bareHole = npth && !o.plotLand && !named && fitsHole(o) && (!WafflePCBAppearance.hasPadRows(o) || lands.every(fitsHole));
    const records = bareHole ? [{shape: slot ? "oval" : "circle", size: slot ? hole : [w, h], extra: "", offset: ""}] : lands.map(land => landRecord(file, land, o, turn, d));
    if (!records.every(Boolean)) return [];
    const maskOnlyNpth = bareHole && !given.holeOnly;
    const layers = film ? [l] : maskOnlyNpth ? [] : d > 0 ? named || ["*.Cu"] : surf && !noPaste && !apertures.length ? [l, surf + "Paste"] : [l];
    if (!film) for (const side of d > 0 ? ["F.", "B."] : surf ? [surf] : []) if (opens(side)) {
      const front = side === "F.", land = faces[front ? 0 : 1];
      if (!(d > 0) || bareHole || landKey(land) === landKey(front ? lands[0] : lands.at(-1))) { layers.push(side + "Mask"); continue; }
      // KiCad opens the mask around the land it is given: a side with another one has its opening beside the pad.
      const M = WaffleMaskOpenings, open = M.expandPad(M.padLand(o, front ? "Top" : "Bottom"), Number.isFinite(o.maskExpansion) ? o.maskExpansion : boardMask);
      if (open) {
        const rec = landRecord(file, {...open, roundrectRadiusRatio: open.min > 0 ? open.r / open.min : 0}, o, turn, 0);
        if (rec) openings.push([side + "Mask", [p[0] + open.x - o.x, p[1] + open.y - o.y], rec]);
      }
    }
    if (layers.at(-2) === "F.Mask" && layers.at(-1) === "B.Mask") layers.splice(-2, 2, "*.Mask");
    if (maskOnlyNpth && !layers.length) layers.push("*.Cu");
    const [{shape, size, extra, offset, shift}] = records, turned = (parent.angle || 0) + (Number.isFinite(o.angle) ? o.angle : 0);
    const padAt = shift ? (() => { const rot = A.rotate(shift, Number.isFinite(o.angle) ? o.angle + turn : turn); return [p[0] + rot[0], p[1] + rot[1]]; })() : p;
    const drill = d > 0 ? " (drill " + (slot ? "oval " + point(hole) : n(d)) + offset + ")" : "";
    const maskOnlyMargin = bareHole && !layers.includes("*.Cu");
    const maskMargin = film || maskClosed || (maskOnlyMargin && o.maskExpansion === 0 && (file.library || Math.abs(file.film?.mask || 0) < 1e-9))
      ? "" : maskOnlyMargin && inRange(o.maskExpansion) && Math.abs(o.maskExpansion) > 1e-9
        ? " (solder_mask_margin " + n(o.maskExpansion) + ")"
        : margin(file, o.maskExpansion, file.film?.mask, "solder_mask_margin");
    const pasteMargin = film || d > 0 || noPaste || apertures.length ? "" : margin(file, o.pasteExpansion, file.film?.paste, "solder_paste_margin");
    const libUnused = !kept && file.library && o.removeUnusedLayers ? " (remove_unused_layers)" + (o.keepEndLayers ? " (keep_end_layers)" : "") +
      (o.zoneLayerConnections?.length ? " (zone_layer_connections " + o.zoneLayerConnections.map(q).join(" ") + ")" : "") : "";
    const padExtras = (file.library && inRange(o.clearance) ? " (clearance " + n(o.clearance) + ")" : "") +
      (o.thermalBridgeWidth > 0 && inRange(o.thermalBridgeWidth) ? " (thermal_bridge_width " + n(o.thermalBridgeWidth) + ")" : "") +
      (o.thermalGap > 0 && inRange(o.thermalGap) ? " (thermal_gap " + n(o.thermalGap) + ")" : "") +
      (Number.isFinite(o.thermalBridgeAngle) && inRange(o.thermalBridgeAngle) ? " (thermal_bridge_angle " + n(o.thermalBridgeAngle) + ")" : "") +
      (o.dieLength > 0 && inRange(o.dieLength) ? " (die_length " + n(o.dieLength) + ")" : "");
    const out = ["(pad " + q(npth ? "" : o.number ?? "") + " " + type + " " + shape + " " + at(padAt, turned + turn, source && !turn && !shift && o.angle === source.angle ? file.precision?.angle(source) : undefined) + " (size " + point(size) + ")" + drill + " (layers " + layers.map(q).join(" ") + ")" +
      (net ? " (net " + netId(file, net) + " " + q(net) + ")" : "") + maskMargin + pasteMargin +
      (zoneConnect == null ? "" : " (zone_connect " + zoneConnect + ")") + padExtras + (unusedLands(kept, keepEnd) || libUnused) + extra + (records.length > 1 ? padstack(records) : "") + " " + id(key) + ")"];
    for (const [film, place, open] of openings) out.push('(pad "" smd ' + open.shape + " " + at(place, turned + turn) + " (size " + point(open.size) + ") (layers " + q(film) + ")" + open.extra + " " + id(key + "/" + film) + ")");
    apertures.forEach((a, i) => {
      const off = A.rotate([a.x, a.y], Number.isFinite(o.angle) ? o.angle : 0), place = [p[0] + off[0], p[1] + off[1]];
      if (okPt(place)) out.push('(pad "" smd rect ' + at(place, turned) + " (size " + point([a.w, a.h]) + ") (layers " + q(surf + "Paste") + ") " + id(key + "/paste/" + i) + ")");
    });
    file.counts.pads += out.length;
    return out;
  }

  // What Altium's component kinds and the part's own setting leave out of the parts list (bom.js notInBOM).
  const noBom = (...parts) => parts.some(o => o?.excludeFromBOM === true || ["graphical", "mechanical", "netTieNoBom", "standardNoBom"].includes(o?.componentKind));
  // The attributes of a footprint: how it is mounted (KiCad's position files and library go by it), and
  // what the part says of itself.
  function attributes(file, o, footprint, def = o) {
    const {note} = file, names = [{smd: "smd", through: "through_hole"}[WafflePCBAppearance.mountOf(footprint, o)], o.parameters?.["Board only"] === "yes" ? "board_only" : "", noBom(o, def) ? "exclude_from_bom" : "", o.dnp === true ? "dnp" : ""].filter(Boolean);
    if (o.dnp === true && !file.library) note("Do-not-populate parts carry KiCad 8's footprint attribute: KiCad 6 and 7 cannot open the board.");
    return names.length ? ["(attr " + names.join(" ") + ")"] : [];
  }
  // The pads a net tie joins on purpose, which KiCad else reports as a short.
  function netTies(file, def, footprint) {
    const tie = def && {...def, footprint};
    if (!WaffleNetTies.isTieDef(tie)) return [];
    const groups = WaffleNetTies.groups(tie, "pcb").filter(list => list.length > 1);
    if (groups.length && !file.library) file.note("Net ties carry KiCad 7's pad groups: KiCad 6 cannot open the board.");
    return groups.length ? ["(net_tie_pad_groups " + groups.map(list => q(list.join(","))).join(" ") + ")"] : [];
  }

  // A 3D model's record (footprintModels).
  const xyz = v => "(xyz " + v.map(n).join(" ") + ")";
  const model = m => "(model " + q(m.file) + (m.hidden ? " (hide yes)" : "") + "\n    (offset " + xyz(m.offset) + ")\n    (scale " + xyz(m.scale) + ")\n    (rotate " + xyz(m.rotation) + ")\n  )";
  const writer = file => Object.fromEntries(Object.entries({pad, viaStack, graphic, text, zone, ruleArea, attributes, netTies}).map(([name, write]) => [name, (...args) => write(file, ...args)]));
  return Object.freeze({fracture, writer, stacked, opening, onLayer, notebook, model, footprintModels, placedModels, modelFolder, unused, sanitizeFileStem, regionRings, rectangle, arcThrough, lock, noBom, inRange, okPt, heights});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleKiCadFootprint;
