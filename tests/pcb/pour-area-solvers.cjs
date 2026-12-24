"use strict";
// The random edits of tests/pcb/pour-area-random.cjs with every solve answered as the live refill's solve workers
// answer it, and their buffers freed as the refill frees them: the stored copper equals a full repour, and after every
// job nothing kept reaches a freed ring (tests/support/freed-rings.cjs). A suite of its own, so that each stays
// within a suite's time limit. SEEDS, ONLY_SEED, STEPS and --quick as there.
process.env.POUR_AREA_PART = "solvers";
require("./pour-area-random.cjs");
