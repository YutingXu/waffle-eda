"use strict";
// api.outputs.build(), gerber() and drill() (app/kernel/runtime/api-calls.js).
(() => {
  const C = globalThis.WaffleAPICalls;
  const files = pick => (F, {project, doc, tell}, o) => {
    const {name, warnings, files} = F.build(project, doc.id, o, tell);
    return {name, warnings: C.toPlain(warnings), files: files.map(f => ({name: f.name, kind: f.kind, title: f.title, content: f.content})).filter(pick)};
  };
  const call = pick => ({name: "manufacturing files", engine: "WaffleFabOutputs", run: files(pick)});
  C.register("fab-outputs", "manufacturing", {
    "outputs.build": call(() => true),
    "outputs.gerber": call(f => f.kind === "gerber"),
    "outputs.drill": call(f => f.kind === "drill" || f.kind === "drillmap" || f.kind === "drillreport")
  });
})();
