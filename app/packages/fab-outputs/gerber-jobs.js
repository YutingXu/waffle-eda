"use strict";
// Gerber and drill files are read and compared in the background (WaffleJobHost), in workers made of the parser's own
// source. Each request is a job of its own, so a cancel, a loss or a hang is its own too. The page itself reads none.
//   read({name, data, again}, {signal}) -> Promise<entry>     what WaffleGerberParser.parseFile gives. data is text or bytes;
//                                                             bytes that again() can give once more are handed over, others copied
//   compare(a, b, {kind, pixel}, {signal}) -> Promise<result>  of two entries, as WaffleGerberParser.compareFiles
globalThis.WaffleGerberJobs = (() => {
  // In the worker.
  function serve(engine) {
    return ({data: {id, work, job}}) => {
      const fail = message => self.postMessage({type: "error", id, message});
      try {
        const value = work === "gerber.read" ? engine.parseFile(job.name, job.data) : engine.compareFiles(job.a, job.b, job.options);
        self.postMessage({type: "result", id, value}, [value.raw?.onlyABits, value.raw?.onlyBBits].filter(Boolean).map(bits => bits.buffer));
      } catch (error) { fail(error.message); }
    };
  }
  const J = globalThis.WaffleJobs, worker = Object.freeze({
    source: () => '"use strict";self.onmessage=(' + serve + ")(" + WaffleGerberParser.source() + ');self.postMessage({type:"ready"});',
    get most() { return WaffleWorkerPool.cores(); }, idleMs: 10000, silenceMs: 240000});
  for (const [id, name] of [["gerber.read", "Gerber reader"], ["gerber.compare", "Gerber comparison"]]) {
    J.work({id, owner: "gerber"});
    J.kind({id, owner: "gerber", name, record: "workers", worker, run: function* (input) { return yield {work: id, input}; }});
  }
  function read({name, data, again}, options) {
    if (!again) return WaffleJobHost.ask("gerber.read", {name, data}, options);
    let next = data;
    return WaffleJobHost.ask("gerber.read", async () => {
      const bytes = next || await again();
      next = null;
      // Exactly this file: a stored one of an archive is a view of the whole archive.
      const {buffer} = bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
      return {job: {name, data: buffer}, transfer: [buffer]};
    }, options);
  }
  const compare = (a, b, options, more) => WaffleJobHost.ask("gerber.compare", {a: a.text ?? a.parsed, b: b.text ?? b.parsed, options}, more);
  return Object.freeze({read, compare});
})();
