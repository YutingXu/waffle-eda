"use strict";
// Loads what each package registers for WaffleAPI (app/kernel/runtime/api-calls.js), as WaffleLazy's WaffleAPICalls does.
// A suite that calls api.drc(), api.route() and the like loads the engine itself.
for (const name of ["drc/drc", "erc/erc", "bom/bom", "annotate/annotate", "connectivity/connectivity", "fab-outputs/output", "pcb-routing/length", "pcb-stackup/stackup",
  "pcb-pours/pour", "pcb-autorouter/autorouter", "pcb-placement/plan", "si/channel"]) require("../../app/packages/" + name + "-calls.js");
