"use strict";
// Loads what each package registers for WaffleAPI (app/kernel/runtime/api-calls.js), as WaffleLazy's WaffleAPICalls does.
// A suite that calls api.drc(), api.route() and the like loads the engine itself.
const app = "../../app/";
require(app + "translator-worker-modules.js");
for (const name of WaffleTranslatorWorkerModules.design) if (name.endsWith("-calls.js")) require(app + name);
