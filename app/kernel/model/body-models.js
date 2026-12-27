"use strict";

/*
Waffle, STEP models of placed bodies. A 3D body (bodies3d of a part, or of the board itself) names its STEP model by id;
the board lists the models (bodyModels). Whoever puts parts of one board on another, or into a clipboard or a block,
takes the models along with these functions.
*/
globalThis.WaffleBodyModels = (() => {
  /** The models of `doc` (anything that lists bodyModels) that the bodies of these items name, each with the one it takes its file from (assetId). */
  function of(items, doc) {
    const all = new Map((doc?.bodyModels || []).map(m => [m.id, m])), out = new Set();
    for (const {modelId} of items.flatMap(i => i.bodies3d || [])) for (const m of [all.get(modelId), all.get(all.get(modelId)?.assetId)]) if (m) out.add(m);
    return [...out];
  }
  /**
   * Lists on `doc` the models that items coming to it name in `from`, the board, clip or block they come from. Two boards may use one id for two models: the newcomer then
   * goes by another id, in the bodies of the items too, which are the caller's to change.
   */
  function add(doc, items, from) {
    const text = JSON.stringify, same = (a, b) => Object.keys({...a, ...b}).every(k => a[k] === b[k] || text(a[k]) === text(b[k]));
    const have = new Map((doc.bodyModels || []).map(m => [m.id, m])), names = new Map(), added = [];
    // Those with a file of their own first: the others follow the name it gets.
    for (const m of of(items, from).sort((a, b) => +!!a.assetId - +!!b.assetId)) {
      const own = names.has(m.assetId) ? {...m, assetId: names.get(m.assetId)} : m;
      let id = m.id;
      for (let n = 2; have.has(id) && !same(have.get(id), {...own, id}); n++) id = m.id + ":" + n;
      if (id !== m.id) names.set(m.id, id);
      if (have.has(id)) continue;
      have.set(id, {...own, id}); added.push(have.get(id));
    }
    for (const i of names.size ? items : []) if (i.bodies3d) i.bodies3d = i.bodies3d.map(b => names.has(b.modelId) ? {...b, modelId: names.get(b.modelId)} : b);
    if (added.length) doc.bodyModels = [...(doc.bodyModels || []), ...added];
  }
  /**
   * What the reader is told of the models that stay behind when `rows` (definitions, items, a clip) come to `project`, or "". A saved project refers to its STEP files,
   * which are in its folder; another project does not have them.
   */
  function leftBehind(rows, project) {
    const files = row => [row, row.footprint, ...(Array.isArray(row.footprints) ? row.footprints : [])].flatMap(o => o ? [o.model3d, ...(o.bodyModels || [])] : []).filter(m => m?.model?.sha256);
    const named = rows.flatMap(files).filter(m => !m.stepText && !m.zlib);
    if (!named.length) return "";
    const here = new Set([...project.library, ...project.documents, ...project.documents.flatMap(d => d.items)].flatMap(files).map(m => m.model.sha256));
    const names = [...new Set(named.filter(m => !here.has(m.model.sha256)).map(m => m.file || m.name || "without a name"))];
    return names.length ? "3D models left behind in the folder of the project the parts come from: " + names.slice(0, 3).join(", ") + (names.length > 3 ? " and " + (names.length - 3) + " more" : "") + "." : "";
  }
  /** The board's own bodies with the board placed by `pose` ({x, y, angle, layer} as a part has them). */
  function placed(bodies, pose) {
    const at = p => Waffle.world(p, pose), turn = pose.angle || 0;
    return bodies.map(raw => {
      const b = Waffle.pcbMirror.bodyOn(pose, raw);
      return {...b, ownerSide: "Top", at: at(b.at), angle: b.angle - turn, rings: b.rings.map(r => r.map(at)),
        ...(b.contour && {contour: b.contour.map(g => g.kind === "arc" ? Waffle.transformArc(g, at, turn) : {...g, a: at(g.a), b: at(g.b)})})};
    });
  }
  return Object.freeze({of, add, leftBehind, placed});
})();
