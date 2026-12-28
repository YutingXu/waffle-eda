"use strict";

/*
Waffle, STEP models of placed bodies. A 3D body (bodies3d of a part, or of the board itself) names its STEP model by id;
the board lists the models (bodyModels). Whoever puts parts of one board on another, or into a clipboard or a block,
takes the models along with these functions.
*/
globalThis.WaffleBodyModels = (() => {
  const tokens = new WeakMap();
  let nextToken = 0;
  /** Stable per-session identity for an open project object, carried on clips so same-project Cut & Paste keeps Format-2 model refs. */
  function projectToken(project) {
    if (!project || typeof project !== "object") return null;
    if (!tokens.has(project)) tokens.set(project, "pm-" + (++nextToken) + "-" + Math.random().toString(36).slice(2, 10));
    return tokens.get(project);
  }
  /** The models of `doc` (anything that lists bodyModels) that the bodies of these items name, each with the one it takes its file from (assetId). */
  function of(items, doc) {
    const all = new Map((doc?.bodyModels || []).map(m => [m.id, m])), out = new Set();
    for (const b of items.flatMap(i => i.bodies3d || [])) if (!b.footprintModel) for (const m of [all.get(b.modelId), all.get(all.get(b.modelId)?.assetId)]) if (m) out.add(m);
    return [...out];
  }
  /**
   * Lists on `doc` the models that items coming to it name in `from`, the board, clip or block they come from. Two boards may use one id for two models: the newcomer then
   * goes by another id, in the bodies of the items too, which are the caller's to change.
   * inlineOnly: copy only inline STEP payloads (stepText/zlib, plus aliases pointing to them), leaving Format-2 native asset.model refs on their original owner
   * and marking those body records with footprintModel: true so doc.bodyModels cannot shadow them.
   */
  function add(doc, items, from, {inlineOnly = false} = {}) {
    const text = JSON.stringify, same = (a, b) => Object.keys({...a, ...b}).every(k => a[k] === b[k] || text(a[k]) === text(b[k]));
    const have = new Map((doc.bodyModels || []).map(m => [m.id, m])), names = new Map(), added = [];
    let list = of(items, from).sort((a, b) => +!!a.assetId - +!!b.assetId);
    let leftOnFootprint = null;
    if (inlineOnly) {
      const inlineIds = new Set(list.filter(m => m.stepText || m.zlib).map(m => m.id));
      const keep = m => inlineIds.has(m.id) || (m.assetId && inlineIds.has(m.assetId));
      leftOnFootprint = new Set(list.filter(m => !keep(m)).map(m => m.id));
      list = list.filter(keep);
    }
    // Those with a file of their own first: the others follow the name it gets.
    for (const m of list) {
      const own = names.has(m.assetId) ? {...m, assetId: names.get(m.assetId)} : m;
      let id = m.id;
      for (let n = 2; have.has(id) && !same(have.get(id), {...own, id}); n++) id = m.id + ":" + n;
      if (id !== m.id) names.set(m.id, id);
      if (have.has(id)) continue;
      have.set(id, {...own, id}); added.push(have.get(id));
    }
    if (names.size || leftOnFootprint?.size) {
      for (const i of items) if (i.bodies3d) i.bodies3d = i.bodies3d.map(b =>
        !b.footprintModel && names.has(b.modelId) ? {...b, modelId: names.get(b.modelId)}
        : leftOnFootprint?.has(b.modelId) ? {...b, footprintModel: true} : b);
    }
    if (added.length) doc.bodyModels = [...(doc.bodyModels || []), ...added];
    return added.length > 0;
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
    if (source?.modelProject && project && source.modelProject === projectToken(project)) return {source, left: ""};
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
      return {...b, ownerSide: "Top", at: at(b.at || [0, 0]), angle: (b.angle || 0) - turn,
        ...(b.rings && {rings: b.rings.map(r => r.map(at))}),
        ...(b.contour && {contour: b.contour.map(g => g.kind === "arc" ? Waffle.transformArc(g, at, turn) : {...g, a: at(g.a), b: at(g.b)})})};
    });
  }
  return Object.freeze({of, add, arriving, placed, projectToken});
})();
