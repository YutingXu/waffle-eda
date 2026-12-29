"use strict";
// api.bom() (app/kernel/runtime/api-calls.js).
globalThis.WaffleAPICalls.register("bom", "manufacturing", {
  bom: {
    name: "bill of materials", engine: "WaffleBOM",
    ready: (BOM, {project}, settings) => BOM.prepare(project, settings),
    // For a script, board names the board the project's BOM is compared with.
    run: (BOM, {project}, settings) => WaffleAPICalls.toPlain(BOM.report(project, {...settings, board: undefined, pair: settings.board}))
  }
});
