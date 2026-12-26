"use strict";
// Dedicated worker for the PDN solver when Blob workers are not permitted. pdn.js normally
// starts the solver from a Blob built from WafflePDNCore itself, which also works from
// file://; this file is the fallback.
importScripts("../../kernel/trace/trace.js", "../../kernel/jobs/jobs.js", "../../shared/engineering-constants/electrical-material.js", "../../shared/geometry-graphics/copper-solver.js", "./pdn.js");
WaffleSolverServe(self, {"pdn.solve": WafflePDNCore(WaffleCopperRasterCore())});
