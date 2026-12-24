"use strict";
// Dedicated worker for the temperature-rise solver when Blob workers are not permitted. thermal.js
// normally starts the solver from a Blob built from WaffleCopperRasterCore and WaffleThermalCore,
// which also works from file://; this file is the fallback.
importScripts("../../shared/engineering-constants/electrical-material.js", "../../shared/geometry-graphics/copper-solver.js", "./thermal.js");
WaffleSolverServe(self, {"thermal.solve": WaffleThermalCore(WaffleCopperRasterCore())});
