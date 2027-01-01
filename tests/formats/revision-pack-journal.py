#!/usr/bin/env python3
"""Crash-recovery matrix for revision-pack folder transactions."""
import base64, importlib.util, json, subprocess, sys, tempfile
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
def load_mod(name, rel):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel); mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); return mod
oracle, journal = load_mod("crash_oracle", "scripts/format-2-qa/crash.py"), load_mod("project_journal", "native/tests/project_journal.py")
class Tolerant(journal.oracle.Driver):
    def start(self, root, op, req, fault=None):
        proc = subprocess.Popen([*self.command, str(root), oracle.PROJECT, op], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={**self.environment, **(fault or {})})
        try: proc.stdin.write(json.dumps(req).encode()); proc.stdin.close()
        except BrokenPipeError: pass
        proc.stdin = None; return proc
def main():
    raw = json.loads(subprocess.run(["node", str(ROOT / "tests/support/revision-pack-case.cjs")], check=True, capture_output=True, cwd=ROOT).stdout)
    dec = lambda files: {p: base64.b64decode(d) for p, d in files.items()}; case = oracle.Case(dec(raw["before"]), dec(raw["after"]), raw["request"])
    with tempfile.TemporaryDirectory(prefix="revision-pack-") as tmp:
        root = Path(tmp).resolve(); build = root / "build"; build.mkdir()
        for name, driver in journal.workers(build).items():
            driver.__class__ = Tolerant
            print(name, len(oracle.kill_matrix(driver, case, root)), "native process deaths: each recovered to the saved state before or after the release")
    print("revision-pack-journal: ok")
if __name__ == "__main__": sys.exit(main())
