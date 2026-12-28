"use strict";
// api.outputs.build(), gerber() and drill() (app/kernel/runtime/api-calls.js).
(() => {
  const C = globalThis.WaffleAPICalls;
  const files = pick => (F, {project, doc, tell}, o) => {
    const {name, warnings, files} = F.build(project, doc.id, o, tell);
    return {name, warnings: C.toPlain(warnings), files: files.map(f => ({name: f.name, kind: f.kind, title: f.title, content: f.content})).filter(pick)};
  };
  const call = pick => ({name: "manufacturing files", engine: "WaffleFabOutputs", run: files(pick)});
  const drill = /drill|\.drl|\.xln/i;
  C.register("fab-outputs", "manufacturing", {
    "outputs.build": call(() => true),
    "outputs.gerber": call(f => /gerber|copper|mask|paste|silk|outline|mech/i.test(f.kind + " " + f.name) && !drill.test(f.name)),
    "outputs.drill": call(f => drill.test(f.kind + " " + f.name))
  });
})();
