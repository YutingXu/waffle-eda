"use strict";

(() => {
  const G = globalThis, B = G.WaffleButter;
  const handlers = {
    policy: args => G.WaffleMotion.describePolicy(args),
    plan: args => G.WaffleMotion.plan(args),
    sample: args => G.WaffleMotion.sample(args),
    retarget: args => G.WaffleMotion.retarget(args),
  };
  B.register("motion", handlers);
  // Optional diagnostic packages use the same read handlers and schemas as Butter commands.
  function inspect(action, args) {
    if (action === "active") {
      B.validateArguments({type:"object", properties:{}, additionalProperties:false}, args);
      return {count:G.WaffleMotion.active()};
    }
    const spec = G.WaffleButterCatalog?.motion?.commands.find(c=>c.id===action && c.kind==="read");
    if (!spec || !Object.hasOwn(handlers,action)) throw Error("Unknown motion diagnostic.");
    B.check(spec, args, "extension", "read", false);
    return handlers[action](args);
  }
  G.WaffleMotionDiagnostics = Object.freeze({inspect});
})();
