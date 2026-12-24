"use strict";
if (!globalThis.WaffleKiCadRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/kicad-records.js"); else if (typeof require === "function") require("../../shared/parsers/kicad-records.js"); }
if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");
if (!globalThis.WafflePCBText && typeof require === "function") require("../pcb-editing/pcb-text.js");
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");
if (!globalThis.WafflePCBDraw && typeof require === "function") require("../pcb-editing/pcb-draw.js");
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
  const inRange = v => Number.isFinite(v) && Math.abs(v) <= KR.KICAD_MAX;
  const okPt = p => Array.isArray(p) && inRange(p[0]) && inRange(p[1]);
  const samePoint = (a, b) => point(a) === point(b);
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
  // A path that still follows its arc (model.js pathArc) is one KiCad arc through its start,
  // middle and end. A full circle has no such record and keeps its chords. So does a sliver whose
  // three points, at the file's precision, no longer give its radius to 0.02 %: its sagitta is then
  // under 8 um and its chords lie within 2 um of it.
  function arcThrough(o) {
    const g = A.pathArc(o);
    if (!g) return null;
    const [a, b] = [o.points[0], o.points.at(-1)].map(written);
    const m = KR.settledMid(a, A.arcPoint(g, g.start + A.arcSweep(g) / 2), b, written);
    const twice = Math.abs((m[0] - a[0]) * (b[1] - a[1]) - (m[1] - a[1]) * (b[0] - a[0])), side = (p, r) => Math.hypot(r[0] - p[0], r[1] - p[1]);
    return twice > 0 && Math.abs(side(a, m) * side(m, b) * side(a, b) / (2 * twice) - g.r) <= g.r * 2e-4 ? "(start " + point(a) + ") (mid " + point(m) + ") (end " + point(b) + ")" : null;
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
  function footprintModels(def, fp, isPrimary = true) {
    const models = [], seen = new Set(), assets = new Map((fp.bodyModels || []).filter(a => a?.id != null).map(a => [a.id, a]));
    const three = (v, or) => [0, 1, 2].map(i => inRange(v?.[i]) ? v[i] : or);
    const add = (m, asset) => {
      const model = {file: String(m.file), offset: three(m.offset, 0), rotation: three(m.rotation, 0).map(v => v ? -v : 0), scale: three(m.scale, 1), hidden: !!m.hidden};
      const key = JSON.stringify([model.file, model.offset.map(KR.r4), model.rotation.map(KR.r4)]);
      if (!seen.has(key)) { seen.add(key); models.push({...model, asset: asset && (asset.stepText || asset.zlib || asset.sha256 || asset.model) ? asset : null}); }
    };
    // A body's model can be the copy of another one (assetId), which then holds the file.
    const assetOf = id => {
      let asset = assets.get(id);
      for (const visited = new Set(); assets.has(asset?.assetId) && !visited.has(asset); ) { visited.add(asset); asset = assets.get(asset.assetId); }
      return asset && {...asset, file: asset.file || assets.get(id).file};
    };
    const named = fp.model3d || (isPrimary ? def?.model3d : null), bodies = (fp.bodies3d || []).filter(Boolean), steps = bodies.filter(b => b.type === "step");
    let nameless = 0, below = 0;
    steps.forEach((b, i) => {
      // The first body of a footprint can stand for the model it names (footprint-editor.js).
      const asset = assetOf(b.modelId) || (i ? null : named), file = b.file || asset?.file;
      if (!file) nameless++;
      else if (b.side === "Bottom") below++;
      else add({...b, file, offset: [b.at?.[0], -(b.at?.[1] || 0), b.dz ?? b.standoff ?? b.minZ], rotation: [b.rotation?.[0], b.rotation?.[1], (b.rotation?.[2] || 0) + (b.angle || 0)]}, asset);
    });
    if (named?.file && !models.length) add(named, named);
    return {models, extruded: bodies.length - steps.length, nameless, below};
  }

  // The holes of a region that still follows its exact shape, as rings of points.
  const regionHoles = o => { const region = globalThis.WaffleBoardShape?.regionOf(o); return region ? WaffleBoardShape.flatten(region).cutouts : []; };

  const netId = (file, net) => file.netId?.(net) || 0;
  // How far the solder mask opens past a line on outer copper (pcb-appearance.js traceOpenings), or undefined.
  // KiCad holds it from version 9 on, as the line's second layer.
  function opening(o, layer) {
    const [, side] = /^([FB])\.Cu$/.exec(layer || "") || [];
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
    return "(" + o.head + " " + q(o.text) + " " + (o.upright === false ? place.slice(0, -1) + " unlocked)" : place) + " (layer " + q(o.layer) + ")" +
      (o.hide ? " hide" : "") + " " + KR.effects({...o, hide: false}) + " " + file.id(o.key) + ")";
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
    const layer = all ? null : KR.waffleLayerToKiCad(o.layer || parent?.layer, {technical: false, wildcards: false});
    if (!all && !isCu(layer)) { note((cut ? "Polygon cut-outs" : "Keep-outs") + " on layers KiCad cannot map omitted."); return []; }
    const disk = o.kind === "circle" && o.r > 0 && A.arcProjection({c: [o.x, o.y], r: o.r + (o.width || 0) / 2, start: 0, end: 360, ccw: true}).slice(0, -1);
    const outlines = (disk ? [disk] : cut ? [o.points || []] : WafflePCBDraw.keepoutOutlines(o)).filter(points => points.length > 2);
    if (!outlines.length) { note((cut ? "Polygon cut-outs" : "Keep-outs") + " without an area omitted."); return []; }
    note(cut ? "Polygon pour cut-outs became KiCad rule areas that forbid copper pours." : "Keepout objects became KiCad keep-out rule areas.");
    const place = points => parent && !library ? points.map(p => A.world(p, parent)) : points;
    file.counts.keepouts += outlines.length;
    return outlines.map((outline, i) => zone(file, {key: i ? key + "/keepout/" + i : key, layers: all ? file.copper : [layer], outline: place(outline), holes: regionHoles(o).map(place),
      name: cut ? o.name : "", clearance: 0, locked: !parent && o.locked, keepout: cut ? "(tracks allowed) (vias allowed) (pads allowed) (copperpour not_allowed) (footprints allowed)" : keepoutRules(file, o)}));
  }
  // A keep-out's restrictions (model.js keepoutBlocks) as KiCad's. KiCad has one pad restriction: it
  // blocks pads when the keep-out blocks either kind.
  function keepoutRules({note}, o) {
    const blocks = kind => A.keepoutBlocks(o, kind), on = b => b ? "not_allowed" : "allowed";
    if (blocks("smdPad") !== blocks("throughPad")) note("Keep-outs that block only SMD or only through-hole pads block all pads in KiCad.");
    return "(tracks " + on(blocks("track")) + ") (vias " + on(blocks("via")) + ") (pads " + on(blocks("smdPad") || blocks("throughPad")) + ") (copperpour " + on(blocks("copper")) + ") (footprints allowed)";
  }

  // Stroke text and TrueType text in a named face stay editable KiCad text; barcode, framed and
  // knockout text become filled polygons identical to the Gerber regions, as does every text asked for exactly.
  function lettering(file, o, parent, layer, key, exactText) {
    o = WafflePCBText.withLetters(o, file.doc);
    const textLayer = {layer: parent ? o.layer : o.layer || "Silk"};
    const k = exactText ? {mode: "poly", ...WafflePCBText.toPrimitives(o, textLayer)} : WafflePCBText.kicad(o, textLayer);
    const stem = parent ? "fp_" : "gr_", locked = parent ? "" : lock(o);
    if (k.mode === "poly") {
      const out = [];
      k.regions.forEach((r, i) => out.push("(" + stem + "poly" + locked + " " + pts(r) + " " + tail(file, layer, 0, "solid", key + "/poly/" + i) + ")"));
      k.strokes.forEach((st, i) => { for (let j = 1; j < st.points.length; j++) out.push("(" + stem + "line" + locked + " (start " + point(st.points[j - 1]) + ") (end " + point(st.points[j]) + ") " + tail(file, layer, st.width, null, key + "/stroke/" + i + "/" + j) + ")"); });
      return out;
    }
    if (k.note) file.note(k.note);
    return [text(file, {head: parent ? "fp_text user" : "gr_text" + locked, text: o.text, at: [o.x, o.y], angle: (parent?.angle || 0) + (Number.isFinite(o.angle) ? o.angle : 0),
      exact: parent ? undefined : file.precision?.angle(o), upright: parent ? o.upright : undefined, layer, key,
      face: k.face, size: k.size, fontWidth: k.fontWidth, thickness: o.width > 0 ? o.width : Math.min(.15, k.size / 6), bold: o.bold, italic: k.italic,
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
      return o.text ? lettering(file, o, parent, layer, key, exactText) : [];
    }
    // A filled outline is its area alone unless it is stroked too (resolved-geometry-curves.js artworkInk); a disk always is.
    const area = o.fill && o.kind !== "circle" && o.points?.length > 2;
    const width = area && !o.strokeOutline ? 0 : inRange(o.width) && o.width >= 0 ? o.width : /CrtYd$/.test(layer) ? .05 : .12, fill = o.fill ? "solid" : "none";
    if (o.kind === "circle") {
      if (!okPt([o.x, o.y]) || !(o.r > 0) || !inRange(o.x + o.r)) { note("Circles with invalid or out-of-range geometry omitted."); return []; }
      return ["(" + stem + "circle" + locked + " (center " + point([o.x, o.y]) + ") (end " + point([o.x + o.r, o.y]) + ") " + tail(file, layer, width, fill, key) + ")"];
    }
    let ps = o.points || [];
    if (ps.length < 2) { note("Drawings of a kind KiCad has no record for were omitted: " + (o.kind || "unnamed") + ".", parent?.ref); return []; }
    if (!ps.every(okPt)) { note("Drawings with invalid or out-of-range coordinates omitted."); return []; }
    const open = opening(o, layer);
    if (isCu(layer) && Number.isFinite(o.pasteExpansion)) note("Solder paste openings over tracks and drawings were left out.", parent?.ref);
    const through = !o.closed && !o.fill && arcThrough(o);
    if (through) return ["(" + stem + "arc" + locked + " " + through + " " + tail(file, layer, width, null, key, open) + ")"];
    // An open path whose ends meet is written as a polygon, without its last point; a polygon keeps the
    // points it has (one read from KiCad with its first point repeated reads back the same).
    const loop = ps.length > 2 && samePoint(ps[0], ps.at(-1));
    const corners = library && rectangle(ps, o.closed || o.fill);
    if (corners) return ["(" + stem + "rect (start " + point(corners) + ") (end " + point(corners.slice(2)) + ") " + tail(file, layer, width, fill, key, open) + ")"];
    if (loop && !o.fill && !o.closed) ps = ps.slice(0, -1);
    const holes = area ? regionHoles(o) : [];
    if (holes.length) {
      // KiCad's polygon has no holes of its own: they join its outline by a cut, and a stroke would follow the cut.
      return ["(" + stem + "poly" + locked + " " + pts(fracture([ps, ...holes])) + " " + tail(file, layer, 0, fill, key) + ")",
        ...(width > 0 ? ["(" + stem + "poly" + locked + " " + ring(ps) + " " + tail(file, layer, width, "none", key + "/outline") + ")"] : [])];
    }
    if ((o.fill || o.closed || loop) && ps.length >= 3) return ["(" + stem + "poly" + locked + " " + pts(ps) + " " + tail(file, layer, width, fill, key, open) + ")"];
    const lines = [];
    for (let i = 1; i < ps.length; i++) {
      // A line that starts where it ends is a dot KiCad plots; inside a path it adds nothing.
      if (ps.length > 2 && samePoint(ps[i - 1], ps[i])) continue;
      // The first line is the object's own record (its UUID, when read from KiCad); the rest derive theirs.
      lines.push("(" + stem + "line" + locked + " (start " + point(ps[i - 1]) + ") (end " + point(ps[i]) + ") " + tail(file, layer, width, null, lines.length ? key + "/line/" + i : key, open) + ")");
    }
    return lines;
  }

  // A pad whose margin differs from the board's writes it; KiCad reads a pad's zero margin as the
  // board's before KiCad 9. A library file has no board: it writes the margins its pads have.
  function margin({library, modern, note}, v, board, name) {
    if (!inRange(v) || !library && Math.abs(v - board) < 1e-9) return "";
    if (v === 0 && !library && !modern) { note("Pads with no mask or paste margin on a board with one take the board's in KiCad before KiCad 9."); return ""; }
    return " (" + name + " " + n(v) + ")";
  }

  // A drilled pad's or via's lands on the file's copper layers, the front one first, and the inner layers that keep
  // theirs where some have none: KiCad leaves out the others ("unused layers"). Its outer layers, and a library
  // file, always have a land: one of the drill's size, which the drill takes. An
  // unplated hole has such a land on every layer without copper: pad() names the layers with it.
  function padLands(file, o, npth = o.kind !== "via" && o.plated === false) {
    const rows = o.padStack && o.stackMode && o.stackMode !== "simple";
    if (!(o.drill > 0) || !rows && !file.planes?.size) return null;
    const L = WaffleResolvedLand, inner = rows ? Object.keys(o.padStack).reduce((m, l) => Math.max(m, +/^Inner (\d+)$/.exec(l)?.[1] || 0), 1) : 0;
    const names = file.library ? ["Top", ...Array.from({length: inner}, (_, i) => "Inner " + (i + 1)), "Bottom"] : file.copper.map(l => KR.kicadLayerToWaffle(l));
    const spanned = names.map(l => o.kind !== "via" || globalThis.WaffleViaStack.inSpan(o, l)), first = spanned.indexOf(true), last = spanned.lastIndexOf(true);
    const found = names.map(l => { const land = L.effective(o, l, names); return !file.planes?.has(l) && !land.holeOnly && land.w > 0 && land.h > 0 ? land : null; });
    const hole = {...L.effective(o, "Top", names), w: o.drill, h: o.drill, shape: "round", x: o.x, y: o.y, angle: o.angle}, any = found.find(Boolean) || hole;
    const lands = found.map((land, i) => land || (file.library || npth || i === first || i === last ? hole : any));
    const kept = file.copper.filter((_, i) => i > first && i < last && found[i]);
    return {lands, kept: !file.library && !npth && any !== hole && kept.length < last - first - 1 ? kept : null};
  }
  // Whether a land is copper around its hole.
  const hasLand = (land, d) => Math.min(land.w, land.h) > d + 1e-6;
  // The record that leaves out a pad's or via's lands on inner layers, but for those listed. KiCad 6's documented
  // format has the record without the list.
  const unused = kept => !kept ? "" : " (remove_unused_layers) (keep_end_layers)" + (kept.length ? " (zone_layer_connections " + kept.map(q).join(" ") + ")" : "");
  // Whether the pad's copper differs between layers in a way that needs KiCad 9's version of the file.
  function stacked(file, o) {
    const {lands, kept} = padLands(file, o) || {};
    const own = lands?.filter(land => o.plated !== false || hasLand(land, o.drill));
    return !!kept?.length || !!own && new Set(own.map(({w, h, shape, roundrectRadiusRatio, x, y, angle, poly}) => JSON.stringify([w, h, shape, roundrectRadiusRatio, x, y, angle || 0, poly]))).size > 1;
  }
  // A land as KiCad writes it, in the frame of a pad turned `turn` past its own angle: {shape, size, extra}, or null.
  function landRecord(file, land, d, turn) {
    const {note} = file, {w, h} = land, s = (land.shape || "round").toLowerCase();
    const spin = v => turn ? A.rotate(v, -turn) : v;
    const polygon = points => " (primitives (gr_poly " + pts(points.map(spin)) + " (width 0) (fill yes)))";
    // The land engine names the shape (pcb-appearance.js padShape): a round pad with unequal sides is
    // a capsule, which is KiCad's oval. A true ellipse and an octagon have no KiCad pad, and neither
    // has a capsule whose slot is at an angle to it: that pad turns with its slot.
    const kind = WaffleResolvedLand.shape(s, w, Math.abs(w - h) < 1e-6 ? w : h, true), outline = kind === "custom" && Array.isArray(land.poly) && land.poly.length > 2 && land.poly.every(okPt) ? land.poly : null;
    // A custom outline that is exactly one of KiCad's parametric pads is written as that pad (the
    // importer holds a trapezoid and a chamfered rectangle as their outlines): a centred rectangle,
    // a trapezoid (size and rect_delta), or a rectangle with equal 45 degree chamfers on some corners.
    const native = outline && !turn && !land.sourceAnchor ? KR.parametricPad(outline) : null;
    if (kind === "rect") return {shape: "rect", size: [w, h], extra: ""};
    if (kind === "roundrect") return {shape: "roundrect", size: [w, h], extra: " (roundrect_rratio " + n(A.padCornerRatio(land)) + ")"};
    if (kind === "circle") return {shape: "circle", size: [w, h], extra: ""};
    if (kind === "obround" && !turn) return {shape: "oval", size: [w, h], extra: ""};
    if (native) return native;
    if (outline) {
      // Custom polygon pads (footprint editor, KiCad and EasyEDA imports): one polygon primitive, so
      // the copper is exactly the stored outline, around the source's own anchor while that still
      // lies within it (import-kicad.js sourceAnchor, model.js landWithin), else around a minimal one.
      const a = land.sourceAnchor, round = a?.shape !== "rect", kept = a && inRange(a.w) && inRange(a.h) && a.w > 0 && a.h > 0 && Math.min(a.w, a.h) >= d && (round || !turn) && A.landWithin(round, a.w, a.h, outline);
      const anchor = Math.max(d, .01);
      return {shape: "custom", size: kept ? [a.w, a.h] : [anchor, anchor], extra: " (options (clearance outline) (anchor " + (kept && !round ? "rect" : "circle") + "))" + polygon(outline)};
    }
    // A polygon keeps the envelope of a shape KiCad has no pad for.
    let vertices;
    if (kind === "obround") {
      // Two half circles of the short side's radius, on the ends of the long axis.
      const r = Math.min(w, h) / 2, len = Math.max(w, h) / 2 - r, cap = i => (i % 33) * Math.PI / 32 + (i < 33 ? -1 : 1) * Math.PI / 2;
      vertices = Array.from({length: 66}, (_, i) => A.rotate([(i < 33 ? len : -len) + r * Math.cos(cap(i)), r * Math.sin(cap(i))], w > h ? 0 : 90));
      note("Capsule pads with a slot at an angle to their sides use 64-sided custom outlines.");
    } else if (kind === "octagon") {
      const t = Math.min(w, h) * .25, x = w / 2, y = h / 2;
      vertices = [[-x + t, -y], [x - t, -y], [x, -y + t], [x, y - t], [x - t, y], [-x + t, y], [-x, y - t], [-x, -y + t]];
    } else if (kind === "ellipse") {
      vertices = Array.from({length: 64}, (_, i) => [w / 2 * Math.cos(i * Math.PI / 32), h / 2 * Math.sin(i * Math.PI / 32)]);
      note("Elliptical pads with unequal axes use 64-sided custom outlines.");
    } else { note("Unsupported pad shape " + s + " omitted."); return null; }
    const anchor = Math.max(d, Math.min(w, h) * .25);
    return {shape: "custom", size: [anchor, anchor], extra: " (options (clearance outline) (anchor circle))" + polygon(vertices)};
  }
  // The land of one layer of a pad stack within pad o. One turned against its pad, or a rectangle in a pad turned to
  // fit its slot, is written as its outline.
  function stackLand(file, o, land, d, turn) {
    const kind = WaffleResolvedLand.shape(land.shape, land.w, land.h, true), turned = kind === "circle" ? 0 : ((land.angle || 0) - (o.angle || 0)) % 360;
    if (turned || turn && ["rect", "roundrect"].includes(kind)) {
      const poly = WaffleLandContours.outline(WaffleResolvedLand.geometry(land)).map(p => A.rotate(p, turned)), far = i => 2 * Math.max(...poly.map(p => Math.abs(p[i])));
      land = {...land, shape: "custom", poly, w: far(0), h: far(1), sourceAnchor: null};
    }
    const record = landRecord(file, land, d, turn), off = land === o ? [0, 0] : A.rotate([land.x - o.x, land.y - o.y], -(o.angle || 0) - turn);
    return record && {...record, offset: Math.hypot(...off) > 1e-6 ? " (offset " + point(off) + ")" : ""};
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
  function viaStack(file, o) {
    const {lands = [{...o, w: o.diameter}], kept} = padLands(file, o) || {};
    if (lands.some(l => WaffleResolvedLand.shape(l.shape || "round", l.w, l.w, true) !== "circle")) file.note("KiCad's vias are round: the lands of vias of another shape became circles of the same width.");
    return {size: lands[0].w, stack: unused(kept) + (lands.some(l => l.w !== lands[0].w)
      ? " (padstack (mode custom)" + lands.map((land, i) => i ? " (layer " + q(file.copper[i]) + " (size " + n(land.w) + "))" : "").join("") + ")" : "")};
  }

  // A pad's records: the pad at p in its footprint, then a paste pad for each of its stencil openings.
  // zoneConnect: KiCad's code for how it joins the zones of its net, where that is not by the zone's own setting.
  function pad(file, o, parent, p, key, source, zoneConnect) {
    const {note, id} = file, name = [parent.ref, o.number].filter(Boolean).join(" pad ") || "unnamed";
    const d = o.drill || 0, layer = o.layer || (d > 0 ? "Multi" : parent.layer || "Top"), l = KR.waffleLayerToKiCad(layer, {technical: false, wildcards: false});
    // A slot (slotLength along slotAngle from the pad's X axis) is KiCad's oval drill, sized along the
    // pad's axes. Off-axis slots in a round or polygon pad turn the pad and counter-turn its outline.
    const slot = d > 0 && inRange(o.slotLength) && o.slotLength > d + 1e-6, across = slot ? (((o.slotAngle || 0) % 180) + 180) % 180 : 0, along = across < 45 || across > 135;
    let turn = slot && Math.abs(across - 90) > 1e-6 && across > 1e-6 && 180 - across > 1e-6 ? o.slotAngle : 0;
    // A hole without a land is written with one of its own size, which the drill takes.
    if (o.holeOnly === true && d > 0) o = {...o, shape: "round", w: slot && along ? o.slotLength : d, h: slot && !along ? o.slotLength : d};
    // A surface pad has the land of its own layer.
    const own = d > 0 ? o : WaffleResolvedLand.effective(o, layer);
    if (own !== o) { p = [p[0] + own.x - o.x, p[1] + own.y - o.y]; o = own; }
    const {w, h} = o;
    if (!okPt(p) || !inRange(w) || !inRange(h) || !(w > 0 && h > 0) || o.drill != null && !inRange(o.drill) || d < 0) { note("Pads without a valid position, size or drill omitted.", name); return []; }
    // KiCad reads and plots a land smaller than its drill as it stands.
    const bare = d >= Math.min(w, h) - 1e-6, npth = d > 0 && !WafflePCBAppearance.padPlated(o, parent, layer), net = npth && bare ? "" : file.padNet?.(parent, o) || "";
    const film = !(d > 0) && ["F.Paste", "B.Paste", "F.Mask", "B.Mask"].includes(l);
    const type = npth ? "np_thru_hole" : d > 0 ? "thru_hole" : o.kicadPadType === "connect" ? "connect" : "smd";
    if (!(d > 0) && !film && (!isCu(l) || layer === "Multi")) { note("Surface pads on unresolved copper layers omitted.", name); return []; }
    const surf = l?.startsWith("F.") ? "F." : l?.startsWith("B.") ? "B." : "";
    // A margin that shrinks an opening to nothing closes it (mask-openings.js).
    const closed = v => Number.isFinite(v) && Math.min(w, h) + 2 * v <= 1e-6, maskClosed = closed(o.maskExpansion), noPaste = o.noPaste === true || closed(o.pasteExpansion);
    const maskOf = side => o.tent?.[side] !== true && !maskClosed && !file.covered?.(o, parent, side === "top" ? "Top" : "Bottom");
    const apertures = !film && !(d > 0) && surf && !noPaste && Array.isArray(o.pasteApertures)
      ? o.pasteApertures.filter(a => a && okPt([a.x, a.y]) && inRange(a.w) && inRange(a.h) && a.w > 0 && a.h > 0) : [];
    const layers = film ? [l] : d > 0 ? ["*.Cu", ...(maskOf("top") && maskOf("bottom") ? ["*.Mask"] : maskOf("top") ? ["F.Mask"] : maskOf("bottom") ? ["B.Mask"] : [])]
      : surf ? [l, ...(noPaste || apertures.length ? [] : [surf + "Paste"]), ...(maskOf(surf === "F." ? "top" : "bottom") ? [surf + "Mask"] : [])] : [l];
    if (d > 0 && !npth && layer !== "Multi") note("Drilled pads use through plating on all copper layers. Confirm their source pad stacks.");
    if (A.backdrillsOf(o).length) note("The back-drill of a pad is not transferred.", name);
    if (turn && ["rect", "roundrect"].includes(WaffleResolvedLand.shape(o.shape || "round", w, h, true))) { turn = 0; note("Slots at an angle to a rectangular pad's sides follow the nearest pad axis. Check their drill in KiCad."); }
    const stack = padLands(file, o, npth), copper = stack?.lands || [o], openings = [];
    let lands = copper.map(land => stackLand(file, o, land, d, turn));
    if (!lands.every(Boolean)) return [];
    // An unplated hole names the layers it has copper on: KiCad plots none of its lands when one in its pad stack is
    // no larger than the hole. A side without copper has its mask opening beside it.
    const landed = npth ? copper.map(land => hasLand(land, d)) : [];
    if (landed.includes(true) && landed.includes(false)) {
      const names = landed.map((_, i) => i ? i < landed.length - 1 ? "In" + i + ".Cu" : "B.Cu" : "F.Cu"), m = Number.isFinite(o.maskExpansion) ? o.maskExpansion : file.film?.mask || 0;
      for (const [side, i] of [["F", 0], ["B", landed.length - 1]]) if (!landed[i] && maskOf(side === "F" ? "top" : "bottom")) {
        const land = copper[i], open = land.w + 2 * m > 0 && land.h + 2 * m > 0 && stackLand(file, o, {...land, w: land.w + 2 * m, h: land.h + 2 * m}, 0, turn);
        if (open) openings.push([side + ".Mask", open]);
      }
      layers.splice(0, layers.length, ...names.filter((_, i) => landed[i]), ...(landed[0] && maskOf("top") ? ["F.Mask"] : []), ...(landed.at(-1) && maskOf("bottom") ? ["B.Mask"] : []));
      const plain = lands[landed.indexOf(true)];
      lands = lands.map((land, i) => landed[i] ? land : plain);
    }
    const [{shape, size, extra, offset}] = lands;
    const drill = d ? " (drill " + (slot ? "oval " + point(turn || along ? [o.slotLength, d] : [d, o.slotLength]) : n(d)) + offset + ")" : "";
    const turned = (parent.angle || 0) + (Number.isFinite(o.angle) ? o.angle : 0);
    const out = ["(pad " + q(npth ? "" : o.number ?? "") + " " + type + " " + shape + " " + at(p, turned + turn, source && !turn ? file.precision?.angle(source) : undefined) + " (size " + point(size) + ")" + drill + " (layers " + layers.map(q).join(" ") + ")" +
      (net ? " (net " + netId(file, net) + " " + q(net) + ")" : "") +
      (film ? "" : (maskClosed ? "" : margin(file, o.maskExpansion, file.film?.mask, "solder_mask_margin")) + (d > 0 || noPaste || apertures.length ? "" : margin(file, o.pasteExpansion, file.film?.paste, "solder_paste_margin"))) +
      (zoneConnect == null ? "" : " (zone_connect " + zoneConnect + ")") + unused(stack?.kept) + extra + (stack ? padstack(lands) : "") + " " + id(key) + ")"];
    for (const [film, open] of openings) out.push('(pad "" smd ' + open.shape + " " + at(p, turned + turn) + " (size " + point(open.size) + ") (layers " + q(film) + ")" + open.extra + " " + id(key + "/" + film) + ")");
    apertures.forEach((a, i) => {
      const off = A.rotate([a.x, a.y], Number.isFinite(o.angle) ? o.angle : 0), place = [p[0] + off[0], p[1] + off[1]];
      if (okPt(place)) out.push('(pad "" smd rect ' + at(place, turned) + " (size " + point([a.w, a.h]) + ") (layers " + q(surf + "Paste") + ") " + id(key + "/paste/" + i) + ")");
    });
    file.counts.pads += out.length;
    return out;
  }

  // What Altium's component kinds and the part's own setting leave out of the parts list (bom.js notInBOM).
  const noBom = (...parts) => parts.some(o => o?.excludeFromBOM === true || ["graphical", "mechanical", "netTieNoBom", "standardNoBom"].includes(o?.componentKind));
  // The attributes of a footprint: mounted as most of its copper pads are (KiCad's position files and
  // library go by it; a part of unplated holes alone has no kind), and what the part says of itself.
  function attributes(file, o, footprint, def = o) {
    const {note} = file, on = p => p.layer || (p.drill > 0 ? "Multi" : "Top");
    const copper = (footprint.pads || []).filter(p => p.kind !== "via" && (p.drill > 0 ? WafflePCBAppearance.padPlated(p, o, on(p)) : /^(Top|Bottom)$/.test(on(p))));
    const through = copper.filter(p => p.drill > 0).length, surface = copper.length - through;
    const names = [surface && surface >= through ? "smd" : through ? "through_hole" : "", o.parameters?.["Board only"] === "yes" ? "board_only" : "", noBom(o, def) ? "exclude_from_bom" : "", o.dnp === true ? "dnp" : ""].filter(Boolean);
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
  return Object.freeze({fracture, writer, stacked, opening, onLayer, notebook, model, footprintModels, regionHoles, rectangle, arcThrough, lock, noBom});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleKiCadFootprint;
