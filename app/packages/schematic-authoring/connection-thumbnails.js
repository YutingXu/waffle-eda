"use strict";
// Low-resolution crops of schematic sheet artwork rendered lazily in cancellable slices.
globalThis.WaffleConnectionThumbnails = (() => {
  const G = globalThis, W = 96, H = 54, LIMIT = 96;
  let sheets = new WeakMap(), idle = 0;
  const images = new Map(), jobs = new Set();

  function bounds(t) {
    if (t.entry) return G.WaffleSchObjects.entryBox(t.item, t.entry);
    if (t.item.kind === "netlabel") return G.WaffleSchAppearance.labelBox(G.WaffleSchAppearance.displayItem(t.doc, t.item));
    if (G.WaffleSchObjects.KINDS.has(t.item.kind)) return G.WaffleSchObjects.box(t.item);
    return G.WaffleNavCommon.itemBox(t.doc, G.WaffleNavHost.defs(), t.item);
  }
  function state(host, doc) {
    const v = G.WaffleJournal?.documentVersions(doc, host.project());
    const stamp = v ? [v.floor, v.items, v.outer, v.library, v.parameters].join("/") : "r" + host.revision();
    let s = sheets.get(doc);
    if (!s || s.stamp !== stamp || s.items !== doc.items) sheets.set(doc, s = {stamp, items: doc.items, scanned: 0});
    return s;
  }
  function* crop(host, t, s) {
    const b = bounds(t), cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
    const scale = Math.min(W / Math.max(19, (b[2] - b[0]) * 1.55), H / Math.max(10, (b[3] - b[1]) * 1.85));
    const box = [cx - W / (2 * scale), cy - H / (2 * scale), cx + W / (2 * scale), cy + H / (2 * scale)];
    const canvas = document.createElement("canvas"); canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext("2d"), defs = host.defs(), art = G.WaffleCanvas.schematicArtwork;
    const pane = host.panes().find(p => p.docId === t.doc.id && p.view.internals().frame()?.[0] === t.doc);
    let copied = false;
    if (pane) {
      const from = pane.view.worldToScreen(box.slice(0, 2)), to = pane.view.worldToScreen(box.slice(2));
      const w = pane.canvas.clientWidth, h = pane.canvas.clientHeight;
      if (from[0] >= 0 && from[1] >= 0 && to[0] <= w && to[1] <= h && to[0] - from[0] >= W * 0.8) {
        const dx = pane.canvas.width / w, dy = pane.canvas.height / h;
        ctx.drawImage(pane.canvas, from[0] * dx, from[1] * dy, (to[0] - from[0]) * dx, (to[1] - from[1]) * dy, 0, 0, W, H);
        copied = true;
      }
    }
    ctx.setTransform(scale, 0, 0, scale, W / 2 - cx * scale, H / 2 - cy * scale);
    if (!copied) {
      let items;
      const project = host.project?.();
      if (pane) items = pane.view.query(t.doc, defs, box);
      else {
        art.prepare();
        s.index ??= G.WaffleSpatial.create([], item => art.box(item, t.doc, defs, project), 10);
        while (s.scanned < s.items.length) { s.index.insert(s.items[s.scanned], s.scanned); if (++s.scanned % 24 === 0) yield; }
        items = s.index.query(box);
      }
      ctx.fillStyle = G.WaffleSchAppearance.paper; ctx.fillRect(box[0], box[1], W / scale, H / scale);
      ctx.lineCap = ctx.lineJoin = "round";
      const opts = {masked: art.masked(t.doc, defs), ...(project !== undefined ? {project} : null), wireHops: t.doc.hopOvers ? G.WaffleSchObjects.hops({...t.doc, items}) : null};
      const layers = [[], [], [], [], []];
      for (const i of items) layers[art.order(i)].push(i);
      let count = 0;
      for (const layer of layers) for (const i of layer) { art.draw(ctx, i, t.doc, defs, scale, opts, false); if (++count % 8 === 0) yield; }
    }
    const pad = 2 / scale;
    ctx.strokeStyle = G.WaffleSchAppearance.marquee; ctx.lineWidth = 1.6 / scale;
    ctx.strokeRect(b[0] - pad, b[1] - pad, b[2] - b[0] + 2 * pad, b[3] - b[1] + 2 * pad);
    return canvas;
  }
  function paint(node, image) { node.width = W; node.height = H; node.getContext("2d").drawImage(image, 0, 0); node.dataset.ready = "true"; }
  function run() {
    idle = 0;
    const until = performance.now() + 3;
    for (const job of jobs) {
      if (job.signal.aborted || !job.node.isConnected) { jobs.delete(job); continue; }
      let step;
      do { step = job.it.next(); } while (!step.done && performance.now() < until);
      if (step.done) {
        jobs.delete(job);
        if (sheets.get(job.t.doc) === job.state && !job.signal.aborted) {
          images.delete(job.key); images.set(job.key, {state: job.state, image: step.value});
          if (images.size > LIMIT) images.delete(images.keys().next().value);
          paint(job.node, step.value);
        }
      }
      if (performance.now() >= until) break;
    }
    if (jobs.size) idle = G.WaffleIdle.idle(run, {timeout: 100});
  }
  function request(host, node, t, signal) {
    if (signal.aborted || !node.isConnected) return;
    const s = state(host, t.doc), key = t.entry || t.item, saved = images.get(key);
    if (saved?.state === s) { images.delete(key); images.set(key, saved); paint(node, saved.image); return; }
    jobs.add({node, t, key, state: s, signal, it: crop(host, t, s)});
    if (!idle) idle = G.WaffleIdle.idle(run, {timeout: 100});
  }
  function reset() { if (idle) G.WaffleIdle.cancel(idle); idle = 0; jobs.clear(); images.clear(); sheets = new WeakMap(); }

  return {bounds, request, reset};
})();
