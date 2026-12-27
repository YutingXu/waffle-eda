"use strict";
if (!globalThis.WaffleJobHost && typeof require === "function") { require("../loader-workers/job-host.js"); require("../project-io-staging/design-copy.js"); require("./turns.js"); }
// Long work that an extension declares as data (contributes.jobs in its manifest, which extensions.js checks), run by the job host in a worker that
// has the extension's own files, no API and no network. The entry file exports run(input, {progress}).
//   run({owner, spec, args, read, files, worker, begins}) -> {done, cancel(), subscribe(fn)} (WaffleJobHost.task)
//     owner    the extension. Two jobs of one run at once, and those of one id one after another (turns.js); spec.merge
//              says what a second run of one id does
//     read(signal)  {input, current}: what spec.input names, by name, and whether the design is still the one it was read
//              from; asked for when the run's turn has come
//     worker(place) starts such a worker (extension-host-worker.js with config.job); place is the source of its last argument
//     begins(job)   the run's turn has come (its bar with Cancel, extension-page.js, and its processor time)
globalThis.WaffleExtensionJobs = (() => {
  const J = globalThis.WaffleJobs, H = globalThis.WaffleJobHost, KIND = "extension.job";
  // What a job gets that says nothing, and the most that any gets: a manifest may ask for less, not for more.
  const USUAL = {ms: 60000, silenceMs: 30000, resultBytes: 1e6}, MOST = {ms: 600000, silenceMs: 60000, resultBytes: 8e6};
  J.work({id: KIND, owner: "extensions"});   // never done here: it is somebody else's code
  J.kind({id: KIND, owner: "extensions", name: "extension's job", record: "extensions", run: function* (input) { return yield {work: KIND, input}; }});

  const limitsOf = spec => Object.fromEntries(Object.keys(MOST).map(k => [k, Math.min(MOST[k], spec.limits?.[k] ?? USUAL[k])]));
  const bytes = text => typeof TextEncoder === "function" ? new TextEncoder().encode(text).length : text.length;
  // What the worker said last, as the bar reads it. A job that declares no progress has an unknown length.
  function told(spec, detail) {   // detail: none yet
    const number = v => Number.isFinite(v) && v >= 0 ? v : 0, d = spec.progress && WaffleAPICalls.plain(detail) ? detail : {};
    return {label: typeof d.label === "string" && d.label ? d.label.slice(0, 120) : spec.title, done: Math.min(number(d.done), number(d.total)), total: number(d.total)};
  }
  const live = new Set(), take = WaffleExtensionTurns({each: 2});   // live: {key, text, job, current} of each run that is not over
  function run({owner, spec, args = null, read, files, worker, begins}) {
    const key = owner + ":" + spec.id, text = JSON.stringify(args), limits = limitsOf(spec), before = [...live].filter(r => r.key === key);
    const same = spec.merge === "join" && before.find(r => r.text === text && r.current());
    if (same) return same.job;
    if ((spec.merge ?? "replace") === "replace") for (const r of before) r.job.cancel();
    const mine = {key, text, job: null, current: () => true};
    const work = async ({signal, show, use}) => {
      signal.throwIfAborted();
      show(told(spec));
      begins?.(mine.job);
      const {input, current} = await read(signal);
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
    };
    mine.job = H.task(async task => {
      const end = await take(owner, {signal: task.signal, name: spec.id});
      try { return await work(task); } finally { end(); }
    });
    live.add(mine);
    const over = () => live.delete(mine);
    mine.job.done.then(over, over); // silent: the caller has the error
    return mine.job;
  }
  return Object.freeze({run});
})();
