"use strict";
// A stand-in for the reader of the Assembly tab (WaffleAssemblySource.open) over children that are decoded already, in
// Node or in a page: the works run here instead of in the worker, on copies, as a worker gets them.
//   assemblyReader(owners: [project]) -> {load, ask, current, close}
globalThis.assemblyReader = owners => {
  const J = globalThis.WaffleAssemblyJobs, LOAD = "test";
  const run = (work, input, tell = () => {}) => {
    const {value, refused} = structuredClone(J.compute(work, structuredClone({...input, load: LOAD}), tell));
    if (refused) throw Object.assign(Error(refused.message), refused);
    return value;
  };
  return {
    // compare: also what must be released first
    async load(product, {compare = false, progress} = {}) {
      let read = 0, missing = 0;
      run("assembly.begin", {});
      for (let {needs} = run("assembly.needs", {product, compare}); needs.length; {needs} = run("assembly.needs", {product, compare})) for (const {key, project} of needs) {
        const owner = owners.find(p => p.id === project.id);
        if (owner) { read++; run("assembly.child", {keys: [key], owner, ...(compare && {compared: true, saved: owner})}); } else { missing++; run("assembly.missing", {keys: [key], reason: "not-found", text: "There is nothing at " + project.path + "."}); }
        progress?.({done: read + missing, total: read + missing, name: project.name});
      }
      return {load: LOAD, read, missing};
    },
    ask: async (work, input, {progress} = {}) => run(work, input, progress),
    current: async () => true,
    close() {}
  };
};
if (typeof module !== "undefined") module.exports = globalThis.assemblyReader;
