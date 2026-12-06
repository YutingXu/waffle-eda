"use strict";
// Dedicated worker for the 2D transmission-line field solver when Blob workers are not
// permitted. WaffleFieldSolver.async() normally starts the solver from a Blob built from
// WaffleFieldSolverFactory itself (which also works from file://); this file is the fallback.
// Messages: {type:"solve"|"synthesize", id, geom, opts} -> {type:"result", id, result}.
importScripts("./field-solver.js");
WaffleFieldSolverServe(self, WaffleFieldSolver);
