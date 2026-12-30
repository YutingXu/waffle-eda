"use strict";
// The random edits of tests/pcb/pour-area-random.cjs through the live worker's own jobs, on a board sent whole, with its
// sessions bounded, and of the island settings: the stored copper equals a full repour. A suite of its own, so that each
// stays within a suite's time limit. SEEDS, ONLY_SEED, ONLY_TEST and --quick as there.
process.env.POUR_AREA_PART = "worker";
require("./pour-area-random.cjs");
