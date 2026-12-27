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
  // Each reference to a saved STEP file in a project, a board, a clip or a block, by the object that holds it.
  const slots = o => o ? [o.model3d, ...(o.bodyModels || [])].filter(m => m?.model?.sha256) : [];
  const saved = from => [from, ...(from.items || []), ...(from.library || []).flatMap(d => [d, d.footprint, ...(Array.isArray(d.footprints) ? d.footprints : [])])].flatMap(slots);
  /**
   * A clip or block as `project` can take it, and what to tell of its 3D models (left, or ""). A saved project refers to its STEP files, which are in its folder. Another
   * project does not have them: such a reference goes, since it names a file that the project cannot be read without, and the model keeps its name.
   */
  function arriving(source, project) {
    const named = saved(source).filter(m => !m.stepText && !m.zlib);
    if (!named.length) return {source, left: ""};
    const here = new Set([project, ...project.documents, ...(project.layoutBlocks || [])].flatMap(saved).map(m => m.model.sha256)), away = m => !m.stepText && !m.zlib && !here.has(m.model.sha256);
    const names = [...new Set(named.filter(away).map(m => m.file || m.name || "without a name"))];
    if (!names.length) return {source, left: ""};
    const own = Waffle.clone(source);
    for (const m of saved(own).filter(away)) delete m.model;
    return {source: own, left: "3D models left behind in the folder of the project the parts come from: " + names.slice(0, 3).join(", ") + (names.length > 3 ? " and " + (names.length - 3) + " more" : "") + "."};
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
  return Object.freeze({of, add, arriving, placed});
})();
