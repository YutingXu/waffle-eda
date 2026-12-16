#!/usr/bin/env python3
"""The click-through cold pass finishes when an action starts a worker as its frame reports.

Chromium's virtual time never moves again once a frame goes away with a worker it started since
virtual time last moved, so the cold driver never reaches its next frame or its fallback timer.
Runs scripts/click-through.sh --cold on a one-action app whose action starts a large Blob worker
right after the cold frame posts its result, and fails when the pass does not finish in 60 s.

Usage: tests/support/click-through-cold-test.py   Env: CHROME=/path/to/chrome
Exit status 0 when the pass finishes and the action passes, 1 otherwise, 2 without Chrome.
"""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
APP = """<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="document-tabs"><button type="button" data-tab="board" data-kind="pcb">Board</button></div>
<div class="menu-items"><button type="button" data-action="start-worker">Start worker</button></div>
<canvas id="canvas"></canvas><p id="status">Ready</p>
<script>
document.querySelector('[data-action="start-worker"]').onclick = () => {
  document.getElementById("status").textContent = "Started";
  // As Export does with its translator worker: the worker starts just after the frame has reported.
  const report = parent;
  window.parent = {postMessage(message, origin) {
    report.postMessage(message, origin);
    try { new Worker(URL.createObjectURL(new Blob(["//" + "x".repeat(16e6)], {type: "text/javascript"}))); } catch { /* refused */ }
  }};
};
</script></body></html>
"""


def main():
    with tempfile.TemporaryDirectory(prefix="click-through-cold-") as app:
        Path(app, "index.html").write_text(APP)
        env = {**os.environ, "APP": app, "CLICK_WALL_TIMEOUT": "60"}
        env.pop("RENDERER", None)
        run = subprocess.run(["zsh", str(ROOT / "scripts" / "click-through.sh"), "pcb", "--cold"],
                             env=env, capture_output=True, text=True, timeout=300)
    if run.returncode == 2 and "Chrome or Chromium not found" in run.stderr:
        print(run.stderr.strip())
        sys.exit(2)
    expected = "pcb via click (cold): 1 actions, 1 passed, 0 failed, 0 skipped"
    if run.returncode or expected not in run.stdout:
        print(run.stdout + run.stderr)
        sys.exit("click-through cold pass did not finish the worker-starting action")
    print("Cold pass finishes an action whose worker starts as its frame reports")


if __name__ == "__main__":
    main()
