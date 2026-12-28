"use strict";
// api.annotate() and api.annotate.apply() (app/kernel/runtime/api-calls.js).
globalThis.WaffleAPICalls.register("annotate", "schematic", {
  "annotate.plan": {name: "annotation", engine: "WaffleAnnotate", lookup: true, run: (AN, {project}, o) => WaffleAPICalls.toPlain(AN.plan(project, o))},
  "annotate.apply": {
    name: "annotation", engine: "WaffleAnnotate", label: "Annotate", whole: true,
    plan(AN, {project, draft}, o) {
      const plan = AN.plan(project, o), report = WaffleAPICalls.toPlain(AN.apply(project, plan, o));
      const annotation = () => plan.rows.filter(r => r.changed).slice(0, 200).map(r => ({id: r.id, sheet: r.sheetName, current: r.current, proposed: r.proposed}));
      return {out: {report, ...(draft && {annotation: annotation()})}};
    }
  }
});
