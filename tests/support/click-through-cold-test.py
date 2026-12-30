#!/usr/bin/env python3
"""Click-through finishes when an action starts a worker as its frame reports, waits for a worker's answer and for a button that comes late, and names a dead action.

Chromium's virtual time never moves again once a frame goes away with a worker it started since
virtual time last moved, so the cold driver never reaches its next frame or its fallback timer.
Runs scripts/click-through.sh on a small app with an action that starts a large Blob worker
right after the cold frame posts its result, and fails when the pass does not finish in 60 s.
Workers run on the real clock while virtual time jumps ahead of them: two more actions show their first
sign, or clear "Loading…", when a worker has done about a second of work.
An action that does nothing must fail by name in both passes; in the warm one the dialog of the action before it
leaves the page piece by piece, which is no answer of the dead action's. There too an error or a "Couldn’t load" that
comes once its action was judged fails the action after it, or that action itself if it was the last.

Usage: tests/support/click-through-cold-test.py   Env: CHROME=/path/to/chrome
Exit status 0 when both passes finish and only the actions that have to fail do, 1 otherwise, 2 without Chrome.
"""
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
APP = """<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="document-tabs"><button type="button" data-tab="board" data-kind="pcb">Board</button></div>
<div class="menu-items"><button type="button" data-action="start-worker">Start worker</button>
<button type="button" data-action="late-answer">Late answer</button><button type="button" data-action="late-load">Late load</button>
<button type="button" data-action="late-close">Late close</button><button type="button" data-action="dead">Dead</button>
<button type="button" data-action="late-error">Late error</button><button type="button" data-action="after-error">After error</button>
<button type="button" data-action="late-missing">Late missing</button><button type="button" data-action="after-missing">After missing</button>
<button type="button" data-action="last">Last</button></div>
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
// A package that loads when the page is idle adds its button late, as History's does.
let packageLoads = true;
globalThis.WaffleLazy = {modules: () => ["Package"], pending: () => packageLoads};
setTimeout(() => {
  const button = document.createElement("button");
  button.dataset.action = "late-button";
  button.onclick = () => { document.getElementById("status").textContent = "Done"; };
  document.querySelector('[data-action="last"]').before(button);
  packageLoads = false;
}, 2000);
document.querySelector('[data-action="late-close"]').onclick = () => {
  const dialog = document.body.appendChild(document.createElement("dialog"));
  dialog.innerHTML = "<p></p>".repeat(40);
  // Not its close event: that comes with a drawn frame, at any time here.
  new MutationObserver(() => {
    if (!dialog.open) setInterval(() => { (dialog.lastChild || dialog).remove(); }, 5);
  }).observe(dialog, {attributes: true});
  dialog.show();
};
// What goes wrong once the action before was judged: its cleaning up closes the dialog.
for (const [action, fault] of [["late-error", () => { throw Error("Late"); }], ["last", () => { throw Error("Last"); }],
  ["late-missing", () => { document.getElementById("status").textContent = "Couldn’t load it"; }]]) document.querySelector(`[data-action="${action}"]`).onclick = () => {
  const dialog = document.body.appendChild(document.createElement("dialog"));
  dialog.textContent = action;
  new MutationObserver(() => { if (!dialog.open) setTimeout(fault, 12); }).observe(dialog, {attributes: true});
  dialog.show();
};
for (const action of ["after-error", "after-missing"]) document.querySelector(`[data-action="${action}"]`).onclick = () => {
  document.getElementById("status").textContent = "Done";
};
</script></body></html>
"""


def main():
    with tempfile.TemporaryDirectory(prefix="click-through-cold-") as app:
        Path(app, "index.html").write_text(APP)
        env = {**os.environ, "APP": app, "CLICK_WALL_TIMEOUT": "60"}
        env.pop("RENDERER", None)
        run = subprocess.run(["zsh", str(ROOT / "scripts" / "click-through.sh"), "pcb"],
                             env=env, capture_output=True, text=True, timeout=300)
    if run.returncode == 2 and "Chrome or Chromium not found" in run.stderr:
        print(run.stderr.strip())
        sys.exit(2)
    results = [line for line in run.stdout.splitlines() if "actions," in line or "FAIL" in line]
    results = [re.sub(r" @page\.html:\d+", "", " ".join(line.split())) for line in results]
    dead = "FAIL dead changed=False status='' missing=[] errors=[]"
    expected = ["pcb via click (warm): 11 actions, 7 passed, 4 failed, 0 skipped", dead,
                "FAIL after-error changed=True status='Done' missing=[] errors=['error: Uncaught Error: Late']",
                "FAIL after-missing changed=True status='Done' missing=['Couldn’t load it'] errors=[]",
                "FAIL last changed=True status='' missing=[] errors=['error: Uncaught Error: Last']",
                "pcb via click (cold): 11 actions, 10 passed, 1 failed, 0 skipped", dead]
    if run.returncode != 1 or results != expected:
        print(run.stdout + run.stderr)
        sys.exit("click-through did not finish the worker-starting action, did not wait for a worker's answer or a button that comes late, or did not name an action that failed")
    print("Click-through finishes an action whose worker starts as its frame reports, waits for a worker's answer and for a button that comes late, and names a dead action and one a late fault came before")


if __name__ == "__main__":
    main()
