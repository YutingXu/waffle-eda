"use strict";
// Dedicated worker for the temperature-rise solver when Blob workers are not permitted. thermal.js
// normally starts the solver from a Blob built from WaffleCopperRasterCore, WafflePDNCore and WaffleThermalCore,
// which also works from file://; this file is the fallback.
importScripts("../../kernel/trace/trace.js", "../../kernel/jobs/jobs.js", "../../shared/engineering-constants/electrical-material.js", "../../shared/geometry-graphics/copper-solver.js", "../pdn/pdn.js", "./thermal.js");
const raster = WaffleCopperRasterCore();
WaffleSolverServe(self, {"pdn.solve": WafflePDNCore(raster), "thermal.solve": WaffleThermalCore(raster)});
