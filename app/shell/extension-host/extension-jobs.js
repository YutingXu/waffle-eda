"use strict";
if (!globalThis.WaffleJobHost && typeof require === "function") { require("../loader-workers/job-host.js"); require("../project-io-staging/design-copy.js"); }
// Long work that an extension declares as data (contributes.jobs in its manifest, which extensions.js checks), run by the job host in a worker that
// has the extension's own files, no API and no network. The entry file exports run(input, {progress}).
//   run({key, spec, args, read, files, worker, show}) -> {done, cancel(), subscribe(fn)} (WaffleJobHost.task)
//     key      the job's own name among all extensions: spec.merge says what a second run under it does
//     read()   {input, current}: what spec.input names, by name, and whether the design is still the one it was read from;
//              asked for when the run's turn has come
//     worker(place) starts such a worker (extension-host-worker.js with config.job); place is the source of its last argument
//     show(job) hears of each job that starts (extension-page.js: its bar with Cancel)
globalThis.WaffleExtensionJobs = (() => {
  const J = globalThis.WaffleJobs, H = globalThis.WaffleJobHost, KIND = "extension.job";
  // What a job gets that says nothing, and the most that any gets: a manifest may ask for less, not for more.
  const USUAL = {ms: 60000, silenceMs: 30000, resultBytes: 1e6}, MOST = {ms: 600000, silenceMs: 60000, resultBytes: 8e6};
  J.work({id: KIND, owner: "extensions"});   // never done here: it is somebody else's code
  J.kind({id: KIND, owner: "extensions", name: "extension's job", record: "extensions", run: function* (input) { return yield {work: KIND, input}; }});

  const limitsOf = spec => Object.fromEntries(Object.keys(MOST).map(k => [k, Math.min(MOST[k], spec.limits?.[k] ?? USUAL[k])]));
  const bytes = text => typeof TextEncoder === "function" ? new TextEncoder().encode(text).length : text.length;
  // What the worker said last, as the bar reads it. A job that declares no progress has an unknown length.
  function told(spec, detail) {
    const number = v => Number.isFinite(v) && v >= 0 ? v : 0, d = spec.progress && WaffleAPICalls.plain(detail) ? detail : {};
    return {label: typeof d.label === "string" && d.label ? d.label.slice(0, 120) : spec.title, done: Math.min(number(d.done), number(d.total)), total: number(d.total)};
  }
  const last = new Map();   // key -> {job, text, over, current}: the newest run
  function run({key, spec, args = null, read, files, worker, show: shown}) {
    const before = last.get(key), text = JSON.stringify(args), limits = limitsOf(spec);
    if (before && spec.merge === "join" && before.text === text && before.current()) return before.job;
    if (before && (spec.merge ?? "replace") === "replace") before.job.cancel();
    const mine = {job: null, text, over: null, current: () => true}, job = H.task(async ({signal, show, use}) => {
      if (before) await before.over;
      signal.throwIfAborted();
      const {input, current} = await read();
      mine.current = current;
      signal.throwIfAborted();
      const session = H.open({init: () => WaffleDesignCopy.cut(input, ["input"]), worker: {make: () => worker(WaffleDesignCopy.place.toString()), silenceMs: limits.silenceMs}});
      const asked = session.run(KIND, {entry: spec.entry, files, args, resultBytes: limits.resultBytes});
      let late = false;
      const timer = setTimeout(() => { late = true; asked.cancel(); }, limits.ms);
      asked.subscribe(p => show(told(spec, p?.detail)));
      try {
        const answer = await use(asked);
        if (typeof answer !== "string" || bytes(answer) > limits.resultBytes) throw Error("“" + spec.title + "” gave a result larger than its limit of " + limits.resultBytes + " bytes.");
        if (!current()) throw Error("The design changed while preparing the request.");
        return JSON.parse(answer);
      } catch (error) {
        throw late ? Error("“" + spec.title + "” exceeded its " + limits.ms / 1000 + " s time limit and was stopped.") : error;
      } finally { clearTimeout(timer); session.close(); }
    });
    const end = () => { if (last.get(key) === mine) last.delete(key); };
    mine.job = job;
    mine.over = job.done.then(end, end); // silent: the caller has the error
    last.set(key, mine);
    shown?.(job);
    return job;
  }
  return Object.freeze({run});
})();
