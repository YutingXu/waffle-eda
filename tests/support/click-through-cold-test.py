#!/usr/bin/env python3
"""The click-through cold pass finishes when an action starts a worker as its frame reports, and waits for a worker's answer.

Chromium's virtual time never moves again once a frame goes away with a worker it started since
virtual time last moved, so the cold driver never reaches its next frame or its fallback timer.
Runs scripts/click-through.sh --cold on a small app with an action that starts a large Blob worker
right after the cold frame posts its result, and fails when the pass does not finish in 60 s.
Workers run on the real clock while virtual time jumps ahead of them: two more actions show their first
sign, or clear "Loading…", when a worker has done about a second of work.

Usage: tests/support/click-through-cold-test.py   Env: CHROME=/path/to/chrome
Exit status 0 when the pass finishes and the actions pass, 1 otherwise, 2 without Chrome.
"""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
APP = """<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="document-tabs"><button type="button" data-tab="board" data-kind="pcb">Board</button></div>
<div class="menu-items"><button type="button" data-action="start-worker">Start worker</button>
<button type="button" data-action="late-answer">Late answer</button><button type="button" data-action="late-load">Late load</button></div>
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
for (const [action, first] of [["late-answer", ""], ["late-load", "Loading…"]]) document.querySelector(`[data-action="${action}"]`).onclick = () => {
  const status = document.getElementById("status"), code = "onmessage = () => { let x = 0; for (let i = 0; i < 1e9; i++) x += i; postMessage(x); };";
  if (first) status.textContent = first;
  const worker = window[action] = new Worker(URL.createObjectURL(new Blob([code], {type: "text/javascript"})));
  worker.onmessage = () => { status.textContent = "Answered"; };
  worker.postMessage(1);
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
    expected = "pcb via click (cold): 3 actions, 3 passed, 0 failed, 0 skipped"
    if run.returncode or expected not in run.stdout:
        print(run.stdout + run.stderr)
        sys.exit("click-through cold pass did not finish the worker-starting action, or did not wait for a worker's answer")
    print("Cold pass finishes an action whose worker starts as its frame reports, and waits for a worker's answer")


if __name__ == "__main__":
    main()
