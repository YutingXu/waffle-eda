"use strict";

// Runs an async suite body and reports its verdict to both runners. A failure prints the SHIM-FAIL line
// scripts/test-jsc.sh reads and, under Node, ends the process with a failing exit code, so handles the body
// left open cannot keep a failed suite running. The body's promise is globalThis.__testDone, which
// tests/jsc-shim.js waits for before it prints SHIM-OK; it is also returned. A body that never settles fails
// too: under Node the process would otherwise exit 0 once nothing is left to run, so the exit handler fails it.
// {exit: true} also ends the process under Node when the body passes, for a suite whose sockets or timers
// outlive it. tests/maintenance/async-suites.py keeps every async suite ending here.
module.exports = (run, {exit = false} = {}) => {
  const node = typeof process?.versions?.node === "string";
  let settled = false;
  process.on("exit", code => {
    if (settled || code) return;
    console.log("SHIM-FAIL the suite did not finish");
    process.exitCode = 1;
  });
  return globalThis.__testDone = run().then(() => {
    settled = true;
    if (exit && node) process.exit();
  }, e => {
    settled = true;
    console.log("SHIM-FAIL " + e.message + "\n" + e.stack);
    process.exitCode = 1;
    if (node) process.exit();
  });
};
