"use strict";
// The editor's release and preview (release.js releaseAsync, previewAsync) with the worker's part made in this process,
// so a suite needs no worker. The options reach that part as a copy, as they do in the worker. The editor releases the
// open project: without a host, the project is opened for the run.
// making(): called when the worker would begin.
async function open(project, run) {
  const before = globalThis.WaffleNavHost;
  if (before?.project?.()) return run();
  globalThis.WaffleNavHost = {project: () => project, revision: () => 0};
  try { return await run(); } finally { globalThis.WaffleNavHost = before; }
}
const release = (project, ref, {making, ...opts} = {}) => open(project, () => WaffleRelease.releaseAsync(project, ref, {...opts,
  async pack({set, options}) { await making?.(); return WaffleRelease.releaseSync(project, set, structuredClone(options)); }}));
const preview = (project, ref, {making, ...opts} = {}) => open(project, () => WaffleRelease.previewAsync(project, ref, {...opts,
  async make({set, options}) { await making?.(); return WaffleOutputJobs.run(project, set, structuredClone(options)); }}));
module.exports = {release, preview};
