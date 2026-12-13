"use strict";

// Runs an async suite body and reports its verdict to both runners. A failure prints the SHIM-FAIL line
// scripts/test-jsc.sh reads and sets a failing exit code for Node. The body's promise is globalThis.__testDone,
// which tests/jsc-shim.js waits for before it prints SHIM-OK. A body that never settles fails too: under Node
// the process would otherwise exit 0 once nothing is left to run, so the exit handler fails it.
module.exports = run => {
  let settled = false;
  process.on("exit", code => {
    if (settled || code) return;
    console.log("SHIM-FAIL the suite did not finish");
    process.exitCode = 1;
  });
  globalThis.__testDone = run().then(() => {
    settled = true;
  }, e => {
    settled = true;
    console.log("SHIM-FAIL " + e.message + "\n" + e.stack);
    process.exitCode = 1;
  });
};
