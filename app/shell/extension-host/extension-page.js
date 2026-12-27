"use strict";
// What the extension host (extensions.js) has in an editor window and not in MCP: a worker for the engine calls of the
// API, and the bar of a declared job.
globalThis.WaffleExtensions.provide({
  engine: async (method, input) => (await WaffleLazy.need("WaffleEngineCalls")).run(method, input),
  // Nothing for a second; then a dialog beside the work, which closing or Cancel ends with the job.
  show(job, spec, name) {
    let dialog = null, over = false;
    const timer = setTimeout(async () => {
      const K = await WaffleLazy.need("WaffleUIKit");
      if (over) return;
      const status = K.statusLine(spec.title + "…");
      dialog = WaffleShell.dialog({scope: "app", title: name, size: "small", modeless: true, body: [], status, actions: [{label: "Cancel", role: "dismiss"}], onClose: () => job.cancel()});
      K.jobProgress(status, job, p => p.label || spec.title);
    }, 1000);
    const end = () => { over = true; clearTimeout(timer); dialog?.close(); };
    job.done.then(end, end); // silent: the caller has the error
  }
});
