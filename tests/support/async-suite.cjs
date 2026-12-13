"use strict";

// Runs an async suite body. A failure prints the SHIM-FAIL line scripts/test-jsc.sh reads and
// sets a failing exit code, so Node reports it too.
module.exports = run => run().catch(e => {
  console.log("SHIM-FAIL " + e.message + "\n" + e.stack);
  process.exitCode = 1;
});
