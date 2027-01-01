"use strict";
// WaffleView3DDraft: what a suggestion makes of a board, as its 3D view (view3d.js) draws it. The bodies, copper and silk of what is
// added, the parts it moves with their own bodies at their new place, and what goes from its place left as a faint trace.
// The meshes of the board itself are not made again.
globalThis.WaffleView3DDraft = (() => {
  const G = globalThis, made = new WeakMap();
  const LIFT = .02; // mm that drafted copper lies over the copper that is there
  // draft: {items (all that stands at a new place), added (the parts among them that are new), moved: [{from, to}], gone: [ids], defs}
  // of agent-overlay.js. It stays the same object until the suggestion or the board changes.
  async function make(project, doc, draft) {
    const S = G.WaffleSTEP, view = {components: true, copper: true, silk: true, maskOpenings: true, holes: false, vias: true, deferBodyModels: true, deferNativeModels: true};
    const board = {...doc, items: draft.items}, own = {...project, library: [...draft.defs.values()], documents: project.documents.map(d => d === doc ? board : d)};
    await S.loadArtwork(own, board, view);
    const fresh = new Set(draft.added.map(i => i.id)), model = S.model(own, board, {...view, copper: false, silk: false, include: i => fresh.has(i.id)});
    // A body that is still to be read has its outline until the change is applied.
    const parts = S.standIn(model.parts, p => p.source === "model");
    const layers = S.layersFor(own, board, model, view).layers;
    return S.mesh({board: {bodies: []}, parts, layers}, {tolerance: .02, skipInvalidLayerPrisms: true, flatLayerCaps: true}).parts
      .map(p => p.kind === "component" ? p : {...p, matrix: Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, p.side === "Bottom" ? -LIFT : LIFT, 1])});
  }
  /** The meshes to draw: those of the board with the draft in them. ready(error) is called once when what is added has its meshes. */
  function parts(all, project, doc, draft, thickness, ready) {
    let kept = made.get(draft);
    if (!kept) {
      made.set(draft, kept = {parts: []});
      make(project, doc, draft).then(list => { kept.parts = list; ready(); }, ready);
    }
    const A = G.WaffleView3DEdit.carrier(doc, draft.defs), gone = new Set(draft.gone), moves = new Map(draft.moved.map(({from, to}) => [from.id, {matrix: A.carry(A.pose(from), A.pose(to), thickness, 0), side: A.pose(to).side, anchor: [to.x, to.y]}]));
    const out = [];
    for (const p of all) {
      const move = p.kind === "component" && moves.get(p.id);
      out.push(p.id && (move || gone.has(p.id)) ? {...p, draft: "gone"} : p);
      if (move) out.push({...p, draft: "made", side: move.side, anchor: move.anchor, matrix: Float32Array.from(G.Waffle3D.math.mul(move.matrix, p.matrix))});
    }
    return out.concat(kept.parts.map(p => ({...p, draft: "made"})));
  }
  return Object.freeze({parts});
})();
