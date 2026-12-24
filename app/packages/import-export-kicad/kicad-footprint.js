"use strict";
if (!globalThis.WaffleKiCadRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/kicad-records.js"); else if (typeof require === "function") require("../../shared/parsers/kicad-records.js"); }
if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");
if (!globalThis.WafflePCBText && typeof require === "function") require("../pcb-editing/pcb-text.js");
if (!globalThis.WafflePCBDraw && typeof require === "function") require("../pcb-editing/pcb-draw.js");
// The one writer of what a KiCad footprint holds: pads, graphics, text, rule areas, 3D models and
// attributes. kicad-export.js writes them inside a placed footprint of a board, kicad-library-export.js
// inside a .kicad_mod file. The board's own graphics and zones are the same records.
//
//   WaffleKiCadFootprint.writer(file) -> {pad, graphic, text, zone, ruleArea}
//
// `file` is the file being written:
//   library      a .kicad_mod (KiCad 8 stroke and uuid records) or a board (KiCad 6 width and tstamp records)
//   note(s)      a loss or change, for the export notes
//   id(key)      the id record of the object written under a key
//   counts       pads, graphics and keepouts written
//   copper       the file's copper layers for a rule area on all of them
//   layer(raw)   a drawing layer's KiCad name, or null
//   netId(net), padNet(part, pad), film {mask, paste}: the board's nets and mask and paste margins
//   netCopper(o, part, layer, key)   a board's records for a drawing on copper with a net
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

  // The 3D models of a definition's footprint as KiCad places them (y up): the model it names and its
  // STEP bodies, each file and placement once, with the bodies KiCad has no record for counted.
  function footprintModels(def, fp, isPrimary = true) {
    const models = [], seen = new Set(), assets = new Map((fp.bodyModels || []).filter(a => a?.id != null).map(a => [a.id, a]));
    let nonStepCount = 0, unreferencedStepCount = 0;
    const three = (v, or) => [0, 1, 2].map(i => inRange(v?.[i]) ? v[i] : or);
    const add = m => {
      const model = {file: String(m.file), offset: three(m.offset, 0), rotation: three(m.rotation, 0), scale: three(m.scale, 1), hidden: !!m.hidden};
      const key = JSON.stringify([model.file, model.offset.map(KR.r4), model.rotation.map(KR.r4)]);
      if (!seen.has(key)) { seen.add(key); models.push(model); }
    };
    // A body's model can be the copy of another one (assetId), which then names the file.
    const fileOf = id => {
      let asset = assets.get(id);
      for (const visited = new Set(); assets.has(asset?.assetId) && !visited.has(asset); ) { visited.add(asset); asset = assets.get(asset.assetId); }
      return asset?.file || assets.get(id)?.file;
    };
    const named = fp.model3d || (isPrimary ? def?.model3d : null);
    if (named?.file) add(named);
    for (const b of fp.bodies3d || []) {
      if (!b) continue;
      if (b.type !== "step") { nonStepCount++; continue; }
      const file = b.file || fileOf(b.modelId);
      if (!file) { unreferencedStepCount++; continue; }
      add({...b, file, offset: b.offset || [b.at?.[0], -(b.at?.[1] || 0), b.dz ?? b.standoff ?? b.minZ], rotation: b.rotation || [0, 0, b.angle]});
    }
    return {models, nonStepCount, unreferencedStepCount};
  }

  // The holes of a region that still follows its exact shape, as rings of points.
  const regionHoles = o => { const region = globalThis.WaffleBoardShape?.regionOf(o); return region ? WaffleBoardShape.flatten(region).cutouts : []; };

  const netId = (file, net) => file.netId?.(net) || 0;
  const tail = (file, layer, width, fill, key) => file.library
    ? KR.stroke(width, "solid") + (fill ? " (fill " + fill + ")" : "") + " (layer " + q(layer) + ") " + file.id(key)
    : "(layer " + q(layer) + ") (width " + n(width) + ")" + (fill ? " (fill " + fill + ")" : "") + " " + file.id(key);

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
    const justify = (o.justify == null ? (o.align === "center" ? "" : o.align === "right" ? "right bottom" : "left bottom") + (k.mirror ? " mirror" : "") : k.justify).trim();
    return [text(file, {head: parent ? "fp_text user" : "gr_text" + locked, text: o.text, at: [o.x, o.y], angle: (parent?.angle || 0) + (Number.isFinite(o.angle) ? o.angle : 0),
      exact: parent ? undefined : file.precision?.angle(o), upright: parent ? o.upright : undefined, layer, key,
      face: k.face, size: k.size, fontWidth: k.fontWidth, thickness: o.width > 0 ? o.width : Math.min(.15, k.size / 6), bold: o.bold, italic: k.italic,
      lineSpacing: o.lineSpacing > 0 ? o.lineSpacing * 3 / 5 : undefined, justify})];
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
    if (!ps.every(okPt)) { note("Drawings with invalid or out-of-range coordinates omitted."); return []; }
    const through = !o.closed && !o.fill && arcThrough(o);
    if (through) return ["(" + stem + "arc" + locked + " " + through + " " + tail(file, layer, width, null, key) + ")"];
    // An open path whose ends meet is written as a polygon, without its last point; a polygon keeps the
    // points it has (one read from KiCad with its first point repeated reads back the same).
    const loop = ps.length > 2 && samePoint(ps[0], ps.at(-1));
    const corners = library && rectangle(ps, o.closed || o.fill);
    if (corners) return ["(" + stem + "rect (start " + point(corners) + ") (end " + point(corners.slice(2)) + ") " + tail(file, layer, width, fill, key) + ")"];
    if (loop && !o.fill && !o.closed) ps = ps.slice(0, -1);
    const holes = area ? regionHoles(o) : [];
    if (holes.length) {
      // KiCad's polygon has no holes of its own: they join its outline by a cut, and a stroke would follow the cut.
      return ["(" + stem + "poly" + locked + " " + pts(fracture([ps, ...holes])) + " " + tail(file, layer, 0, fill, key) + ")",
        ...(width > 0 ? ["(" + stem + "poly" + locked + " " + ring(ps) + " " + tail(file, layer, width, "none", key + "/outline") + ")"] : [])];
    }
    if ((o.fill || o.closed || loop) && ps.length >= 3) return ["(" + stem + "poly" + locked + " " + pts(ps) + " " + tail(file, layer, width, fill, key) + ")"];
    const lines = [];
    for (let i = 1; i < ps.length; i++) {
      // A line that starts where it ends is a dot KiCad plots; inside a path it adds nothing.
      if (ps.length > 2 && samePoint(ps[i - 1], ps[i])) continue;
      // The first line is the object's own record (its UUID, when read from KiCad); the rest derive theirs.
      lines.push("(" + stem + "line" + locked + " (start " + point(ps[i - 1]) + ") (end " + point(ps[i]) + ") " + tail(file, layer, width, null, lines.length ? key + "/line/" + i : key) + ")");
    }
    return lines;
  }

  // A pad whose margin differs from the board's writes it; KiCad reads a pad's zero margin as the
  // board's before KiCad 9. A library file has no board: it writes the margins its pads have.
  function margin({library, note}, v, board, name) {
    if (!Number.isFinite(v) || Math.abs(v) > 100 || !library && Math.abs(v - board) < 1e-9) return "";
    if (v === 0 && !library) { note("Pads with no mask or paste margin on a board with one take the board's in KiCad before KiCad 9."); return ""; }
    return " (" + name + " " + n(v) + ")";
  }
  // A pad's records: the pad at p in its footprint, then a paste pad for each of its stencil openings.
  function pad(file, o, parent, p, key, source) {
    const {note, id} = file;
    const w = o.w, h = o.h, d = o.drill || 0, net = file.padNet?.(parent, o) || "";
    if (!okPt(p) || !inRange(w) || !inRange(h) || !(w > 0 && h > 0) || o.drill != null && !inRange(o.drill) || d < 0 || d > Math.min(w, h) + 1e-6) { note("Pads with inconsistent copper or drill dimensions omitted."); return []; }
    const npth = d > 0 && (o.plated === false || o.layer === "Mechanical" || (o.plated !== true && !net && !o.number && Math.abs(w - d) < 1e-6 && Math.abs(h - d) < 1e-6));
    if (npth && net) { note("Mechanical holes with a net omitted. Resolve their plating in the source design."); return []; }
    const layer = o.layer || (d > 0 ? "Multi" : parent.layer || "Top"), l = KR.waffleLayerToKiCad(layer, {technical: false, wildcards: false});
    const film = !(d > 0) && ["F.Paste", "B.Paste", "F.Mask", "B.Mask"].includes(l);
    const type = npth ? "np_thru_hole" : d > 0 ? "thru_hole" : o.kicadPadType === "connect" ? "connect" : "smd";
    if (!(d > 0) && !film && (!isCu(l) || layer === "Multi")) { note("Surface pads on unresolved copper layers omitted."); return []; }
    const surf = l?.startsWith("F.") ? "F." : l?.startsWith("B.") ? "B." : "";
    const maskOf = side => o.tent?.[side] !== true;
    const apertures = !film && !(d > 0) && surf && o.noPaste !== true && Array.isArray(o.pasteApertures)
      ? o.pasteApertures.filter(a => a && okPt([a.x, a.y]) && inRange(a.w) && inRange(a.h) && a.w > 0 && a.h > 0) : [];
    const layers = film ? [l] : d > 0 ? ["*.Cu", ...(maskOf("top") && maskOf("bottom") ? ["*.Mask"] : maskOf("top") ? ["F.Mask"] : maskOf("bottom") ? ["B.Mask"] : [])]
      : surf ? [l, ...(o.noPaste === true || apertures.length ? [] : [surf + "Paste"]), ...(maskOf(surf === "F." ? "top" : "bottom") ? [surf + "Mask"] : [])] : [l];
    if (d > 0 && !npth && layer !== "Multi") note("Drilled pads use through plating on all copper layers. Confirm their source pad stacks.");
    const s = (o.shape || "round").toLowerCase();
    // A slot (slotLength along slotAngle from the pad's X axis) is KiCad's oval drill, sized along the
    // pad's axes. Off-axis slots in a round or polygon pad turn the pad and counter-turn its outline.
    const slot = d > 0 && inRange(o.slotLength) && o.slotLength > d + 1e-6, across = slot ? (((o.slotAngle || 0) % 180) + 180) % 180 : 0;
    let turn = slot && Math.abs(across - 90) > 1e-6 && across > 1e-6 && 180 - across > 1e-6 ? o.slotAngle : 0;
    const spin = v => turn ? A.rotate(v, -turn) : v;
    const polygon = points => " (primitives (gr_poly " + pts(points.map(spin)) + " (width 0) (fill yes)))";
    // The land engine names the shape (pcb-appearance.js padShape): a round pad with unequal sides is
    // a capsule, which is KiCad's oval. A true ellipse and an octagon have no KiCad pad, and neither
    // has a capsule whose slot is at an angle to it: that pad turns with its slot.
    const land = WaffleResolvedLand.shape(s, w, Math.abs(w - h) < 1e-6 ? w : h, true), outline = land === "custom" && Array.isArray(o.poly) && o.poly.length > 2 && o.poly.every(okPt) ? o.poly : null;
    // A custom outline that is exactly one of KiCad's parametric pads is written as that pad (the
    // importer holds a trapezoid and a chamfered rectangle as their outlines): a centred rectangle,
    // a trapezoid (size and rect_delta), or a rectangle with equal 45 degree chamfers on some corners.
    const native = outline && !turn && !o.sourceAnchor ? KR.parametricPad(outline) : null;
    let shape, extra = "", size = [w, h];
    if (land === "rect") shape = "rect";
    else if (land === "roundrect") { shape = "roundrect"; extra = " (roundrect_rratio " + n(A.padCornerRatio(o)) + ")"; }
    else if (land === "circle") shape = "circle";
    else if (land === "obround" && !turn) shape = "oval";
    else if (native) ({shape, size, extra} = native);
    else if (outline) {
      // Custom polygon pads (footprint editor, KiCad and EasyEDA imports): one polygon primitive, so
      // the copper is exactly the stored outline, around the source's own anchor while that still
      // lies within it (import-kicad.js sourceAnchor, model.js landWithin), else around a minimal one.
      shape = "custom";
      const a = o.sourceAnchor, round = a?.shape !== "rect", kept = a && inRange(a.w) && inRange(a.h) && a.w > 0 && a.h > 0 && Math.min(a.w, a.h) >= d && (round || !turn) && A.landWithin(round, a.w, a.h, outline);
      const anchor = Math.max(d, .01);
      size = kept ? [a.w, a.h] : [anchor, anchor];
      extra = " (options (clearance outline) (anchor " + (kept && !round ? "rect" : "circle") + "))" + polygon(outline);
    } else if (land === "ellipse" || land === "octagon" || land === "obround") {
      // A polygon keeps the envelope of a shape KiCad has no pad for.
      shape = "custom";
      let vertices;
      if (land === "obround") {
        // Two half circles of the short side's radius, on the ends of the long axis.
        const r = Math.min(w, h) / 2, len = Math.max(w, h) / 2 - r, cap = i => (i % 33) * Math.PI / 32 + (i < 33 ? -1 : 1) * Math.PI / 2;
        vertices = Array.from({length: 66}, (_, i) => A.rotate([(i < 33 ? len : -len) + r * Math.cos(cap(i)), r * Math.sin(cap(i))], w > h ? 0 : 90));
        note("Capsule pads with a slot at an angle to their sides use 64-sided custom outlines.");
      } else if (land === "octagon") {
        const t = Math.min(w, h) * .25, x = w / 2, y = h / 2;
        vertices = [[-x + t, -y], [x - t, -y], [x, -y + t], [x, y - t], [x - t, y], [-x + t, y], [-x, y - t], [-x, -y + t]];
      } else {
        vertices = Array.from({length: 64}, (_, i) => [w / 2 * Math.cos(i * Math.PI / 32), h / 2 * Math.sin(i * Math.PI / 32)]);
        note("Elliptical pads with unequal axes use 64-sided custom outlines.");
      }
      const anchor = Math.max(d, Math.min(w, h) * .25);
      size = [anchor, anchor];
      extra = " (options (clearance outline) (anchor circle))" + polygon(vertices);
    } else { note("Unsupported pad shape " + s + " omitted."); return []; }
    if (turn && shape !== "circle" && shape !== "custom") { turn = 0; note("Slots at an angle to a rectangular pad's sides follow the nearest pad axis. Check their drill in KiCad."); }
    const along = turn ? true : across < 45 || across > 135;
    const drill = !d ? "" : slot ? " (drill oval " + (along ? n(o.slotLength) + " " + n(d) : n(d) + " " + n(o.slotLength)) + ")" : " (drill " + n(d) + ")";
    const turned = (parent.angle || 0) + (Number.isFinite(o.angle) ? o.angle : 0);
    const out = ["(pad " + q(npth ? "" : o.number ?? "") + " " + type + " " + shape + " " + at(p, turned + turn, source && !turn ? file.precision?.angle(source) : undefined) + " (size " + point(size) + ")" + drill + " (layers " + layers.map(q).join(" ") + ")" +
      (net ? " (net " + netId(file, net) + " " + q(net) + ")" : "") +
      (film ? "" : margin(file, o.maskExpansion, file.film?.mask, "solder_mask_margin") + (d > 0 || o.noPaste === true || apertures.length ? "" : margin(file, o.pasteExpansion, file.film?.paste, "solder_paste_margin"))) + extra + " " + id(key) + ")"];
    apertures.forEach((a, i) => {
      const off = A.rotate([a.x, a.y], Number.isFinite(o.angle) ? o.angle : 0), place = [p[0] + off[0], p[1] + off[1]];
      if (okPt(place)) out.push('(pad "" smd rect ' + at(place, turned) + " (size " + point([a.w, a.h]) + ") (layers " + q(surf + "Paste") + ") " + id(key + "/paste/" + i) + ")");
    });
    file.counts.pads += out.length;
    return out;
  }

  // A 3D model's record (footprintModels).
  const xyz = v => "(xyz " + v.map(n).join(" ") + ")";
  const model = m => "(model " + q(m.file) + (m.hidden ? " (hide yes)" : "") + "\n    (offset " + xyz(m.offset) + ")\n    (scale " + xyz(m.scale) + ")\n    (rotate " + xyz(m.rotation) + ")\n  )";
  const writer = file => Object.fromEntries(Object.entries({pad, graphic, text, zone, ruleArea}).map(([name, write]) => [name, (...args) => write(file, ...args)]));
  return Object.freeze({fracture, writer, model, footprintModels, regionHoles, rectangle, arcThrough, lock});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleKiCadFootprint;
