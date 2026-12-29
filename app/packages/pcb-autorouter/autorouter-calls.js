"use strict";
// api.route() and api.fanout() (app/kernel/runtime/api-calls.js). A route is planned whole here, fanout, search and flex
// check, by the function that MCP and tests use; the dialog's job (autorouter-jobs.js) is the search alone.
(() => {
  const {register, toPlain} = globalThis.WaffleAPICalls, report = plan => ({out: {report: toPlain(plan.report ?? {added: plan.add?.length ?? 0})}});
  register("autorouter", "routing", {
    route: {
      name: "autorouter", engine: "WaffleAutorouter", label: "Autoroute",
      plan(AR, {project, defs, doc, tell}, o) { const plan = AR.routeBoard(doc, defs, {onProgress: tell, ...o, project}); AR.apply(doc, plan); return report(plan); }
    },
    fanout: {
      name: "fanout", engine: "WaffleFanout", label: "Fanout",
      plan(F, {project, defs, doc}, o) { const plan = F.plan(doc, defs, {...o, project}); doc.items.push(...plan.add); return report(plan); }
    }
  });
})();
