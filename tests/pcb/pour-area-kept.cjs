"use strict";
// The random edits of tests/pcb/pour-area-random.cjs through a holder kept as the refill worker keeps
// one (the log of each job's changed rows, a mirror whose rows are replaced in place, the signing's
// table of rows): pours stand or are mended, and the stored copper equals a full repour. A suite of
// its own, so that each stays within a suite's time limit. SEEDS, ONLY_TEST and --quick as there.
process.env.POUR_AREA_PART = "kept";
require("./pour-area-random.cjs");
