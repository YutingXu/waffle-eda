"use strict";
// The page's STEP work in the background (WaffleJobHost): the reader (step-import.js) and the writer (step-export.js)
// run in a worker made of their own source. A model that the worker was silent on is remembered as unreadable: it would hang
// again. One that it was lost on may well read the next time, and is asked for again. The page itself reads neither.
//   load(text) -> Promise<result>                        a model in the reader's cache
//   readAssets(assets, {signal, readModel, keep}, receive)   bodies, each given to receive(asset, result, own) as it is read.
//                                                        keep false: no copy stays here, and `own` says that the result is the caller's
//   loadAsset(asset, {signal}) -> Promise<result>
//   build(project, doc, options, signal) -> Promise of what WaffleSTEP.build gives. options.readModel: as for readAssets
globalThis.WaffleSTEPJobs = (() => {
  const I = globalThis.WaffleSTEPImport, S = globalThis.WaffleSTEP;
  // In the worker: reads these bodies in turn until 4 MB of geometry is on its way.
  function readBodies(core, decode) {
    return async ({data: {id, job: assets}}) => {
      let done = 0, sent = 0;
      const report = (value, transfer = []) => self.postMessage({type: "progress", id, value: {done, ...value}}, transfer);
      while (done < assets.length && sent < 4 * 1048576) {
        try {
          const result = core.tessellate(await decode(assets[done++], core.LIMITS.bytes));
          const transfer = result.parts.flatMap(p => [p.positions.buffer, p.normals.buffer, p.indices.buffer]);
          sent += transfer.reduce((n, b) => n + b.byteLength, 0);
          report({result}, transfer);
        } catch (error) { report({error: error.message}); }
      }
      self.postMessage({type: "result", id, value: done});
    };
  }
  // In the worker: only body data that comes from the input is read here. model() made all decisions about the board.
  function writeModel(core, writer, decode) {
    return async ({data: {id, job: {m, options}}}) => {
      const fail = message => self.postMessage({type: "error", id, message});
      const next = (...body) => { self.postMessage({type: "progress", id, value: {}}); return decode(...body); };
      try {
        const {text, ...r} = await writer.resolveBodyGeometry(m, options, next, options.format === "glb" ? core() : null);
        self.postMessage({type: "result", id, value: r}, r.data.buffer ? [r.data.buffer] : []);
      } catch (error) { fail(error.message); }
    };
  }
  const READY = ';self.postMessage({type:"ready"});', J = globalThis.WaffleJobs;
  // Only a worker does this work. One at a time: a large model takes about 26 bytes of memory per byte of STEP.
  J.work({id: "step.read", owner: "step"});
  J.kind({id: "step.read", owner: "step", name: "STEP reader", record: "3d", run: function* (assets) { return yield {work: "step.read", input: assets}; }, worker: Object.freeze({
    source: () => '"use strict";self.onmessage=(' + readBodies + ")(" + I.coreSource + "," + I.decodeAsset + ")" + READY, most: 1, idleMs: 10000, silenceMs: 20000})});
  J.work({id: "step.export", owner: "step"});
  J.kind({id: "step.export", owner: "step", name: "STEP export", record: "3d", run: function* (input) { return yield {work: "step.export", input}; }, worker: Object.freeze({
    source: () => '"use strict";globalThis.WaffleGeometryCurves=' + WaffleGeometryCurves.source() + ";const F=()=>" + I.coreSource + ";self.onmessage=(" + writeModel + ")(F," + S.source("F") + "," + I.decodeAsset + ")" + READY,
    most: 1, silenceMs: 90000})});

  const key = asset => asset.zlib || asset.stepText || "";
  // What the worker was lost on: an asset's data -> its text. The page's own reads (WaffleSTEPImport.ensure) go by the
  // text, and have the failure until a worker has read it.
  const unread = new Map();
  function fail(error, asset) {
    const lost = error.code === "worker-lost", silent = error.code === "worker-silent", result = I.failure(error.message, lost || silent ? error.code : "");
    const text = (lost || silent) && textOf(asset);
    if (text) { I.remember(text, result); if (lost) unread.set(key(asset), text); }
    return silent ? I.rememberAsset(asset, result) : result;
  }
  function found(asset, result, keep) {
    const text = unread.get(key(asset));
    if (text) { I.remember(text, result); unread.delete(key(asset)); }
    return keep || text ? I.rememberAsset(asset, result) : result;
  }
  // WebKit before 16.4 (macOS 13.0 to 13.2) has no DecompressionStream: the page inflates a body there, before it is sent.
  function unpacked(asset) {
    if (!asset.zlib || typeof DecompressionStream === "function") return asset;
    const {zlib, ...rest} = asset;
    try { return {...rest, stepText: WaffleImportFormats.stepText(asset)}; } catch (error) { return {...rest, fault: error.message}; } // silent: probe, the worker says why of this body
  }
  function textOf(asset) {
    try { return asset.stepText || asset.zlib && WaffleImportFormats.stepText(asset); } catch { return null; } // silent: probe, then the page cannot read it either
  }
  const inflight = new Map();
  function load(text) {
    const known = I.cached(text), invalid = I.inputError(text);
    if (known || invalid) return Promise.resolve(known || I.failure(invalid));
    if (!inflight.has(text)) inflight.set(text, read(text).finally(() => inflight.delete(text)));
    return inflight.get(text);
  }
  async function read(text) {
    let model = null;
    try { await WaffleJobHost.ask("step.read", [{stepText: text}], {progress({result, error}) { model ||= I.remember(text, result || I.failure(error)); }}); }
    catch (error) { model ||= fail(error, {stepText: text}); }
    return model;
  }
  // Completed geometry is shared across views. A few small bodies go to the worker together, so that it reads on while
  // the page prepares copper.
  /** @param {any[]} assets @param {{signal?: AbortSignal, readModel?: (asset:any) => Promise<Uint8Array>, keep?: boolean}} options @param {(asset:any, result:any, own?:boolean) => void} receive */
  async function readAssets(assets, {signal, readModel, keep = true}, receive) {
    const check = () => { if (signal?.aborted) throw Object.assign(Error("STEP loading cancelled."), {name: "AbortError"}); };
    let at = 0, refused = null;   // refused: why no worker starts. The rest need not try again
    const omit = result => { check(); receive(assets[at++], result); };
    while (at < assets.length) {
      check();
      const a = assets[at], hit = I.cachedAsset(a);
      if (hit) { at++; receive(a, hit); continue; }
      if (refused) { omit(I.failure(refused.message)); continue; }
      const batch = [a];
      /** @type {any} */
      let input = null;
      if (key(a) || !a.model && !a.link) {
        const keys = new Set([key(a)]);
        let size = key(a).length * 2;
        for (const b of assets.slice(at + 1, at + 8)) {
          const k = key(b); size += k.length * 2;
          if (!k || size > 4 * 1048576 || keys.has(k) || I.cachedAsset(b)) break;
          batch.push(b); keys.add(k);
        }
        input = batch.map(unpacked);
      } else input = async () => {
        if (!readModel) throw Error("The project STEP model reader is unavailable.");
        const bytes = await readModel(a);
        return {job: [{bytes}], transfer: [bytes.buffer]};
      };
      const from = at;
      let fault = null;
      try {
        await WaffleJobHost.ask("step.read", input, {signal, progress({done, result, error}) {
          if (from + done <= at) return;   // read again by the worker that took over
          const asset = assets[at++];
          try { const made = found(asset, result || I.failure(error), keep); receive(asset, made, !keep && I.cachedAsset(asset) !== made); } catch (e) { fault = e; throw e; }
        }});
      } catch (error) {
        if (fault) throw fault;
        if (error.code === "worker-not-started") refused = error;
        check();
        if (at < from + batch.length) omit(fail(error, assets[at]));
      }
    }
  }
  /** @param {{zlib?: string, stepText?: string}} asset @param {{signal?: AbortSignal}} [options] */
  async function loadAsset(asset, options = {}) {
    let result;
    await readAssets([asset], options, (_, r) => { result = r; });
    return result;
  }
  async function build(project, doc, options = {}, signal) {
    const check = () => { if (signal?.aborted) throw Object.assign(Error("STEP export cancelled."), {name: "AbortError"}); };
    check();
    await S.loadArtwork(project, doc, options);
    check();
    const m = S.model(project, doc, {...options, deferBodyModels: true, deferNativeModels: !!options.readModel});
    if (!m.parts.some(p => p.model?.asset)) return S.buildModel(m, options);
    const plain = values => Object.fromEntries(Object.entries(values).filter(([key, value]) => key !== "geometryView" && typeof value !== "function"));
    m.options = plain(m.options);
    // Parts that share a body share what is sent of it. The project folder keeps some of the files (part-models.js).
    const sent = new Map(m.parts.filter(p => p.model?.asset).map(p => [p.model.asset, null]));
    for (const asset of sent.keys()) {
      sent.set(asset, key(asset) || !options.readModel ? unpacked(asset) : await options.readModel(asset).then(bytes => ({...asset, bytes}), error => ({...asset, fault: error.message}))); // silent: probe, the worker says why of this body
      check();
    }
    for (const {model} of m.parts) if (model?.asset) model.asset = sent.get(model.asset);
    // The board's solids are joined here: that needs the page's geometry, which the worker does not have.
    const input = options.format === "glb" ? m : {...m, board: {...m.board, bodies: [], solids: S.boardSolids(m)}};
    const made = await WaffleJobHost.ask("step.export", {m: input, options: plain(options)}, {signal});
    return typeof made.data === "string" ? {...made, text: made.data} : made;
  }
  return Object.freeze({load, readAssets, loadAsset, build});
})();
