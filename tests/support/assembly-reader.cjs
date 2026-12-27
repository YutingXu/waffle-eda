"use strict";
// A stand-in for the reader of the Assembly tab (WaffleAssemblySource.open) over children that are decoded already, in
// Node or in a page: the works run here instead of in the worker, on copies, as a worker gets them.
//   assemblyReader(children: Map(source -> {owner} | {missing, text})) -> {load, ask, current, close}
globalThis.assemblyReader = children => {
  const J = globalThis.WaffleAssemblyJobs, LOAD = "test";
  const run = (work, input, tell = () => {}) => {
    const {value, refused} = structuredClone(J.compute(work, structuredClone({...input, load: LOAD}), tell));
    if (refused) throw Object.assign(Error(refused.message), refused);
    return value;
  };
  return {
    async load(_product, {progress} = {}) {
      let done = 0;
      run("assembly.begin", {});
      for (const [key, child] of children) {
        if (child.owner) run("assembly.child", {keys: [key], ...child}); else run("assembly.missing", {keys: [key], reason: child.missing, text: child.text});
        progress?.({done: ++done, total: children.size, name: child.owner?.name ?? ""});
      }
      return {load: LOAD, read: [...children.values()].filter(c => c.owner).length, missing: [...children.values()].filter(c => c.missing).length};
    },
    ask: async (work, input, {progress} = {}) => run(work, input, progress),
    current: async () => true,
    close() {}
  };
};
if (typeof module !== "undefined") module.exports = globalThis.assemblyReader;
