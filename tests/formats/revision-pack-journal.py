#!/usr/bin/env python3
"""A save of frozen revisions is one folder transaction: it writes the new chunk pack and installs the manifest last;
a pack it drops leaves the list only (no host deletes an asset). Kill the native folder worker at every boundary of that
save and recover: the project is always the saved state before or the one after, never a manifest without its packs
(tests/support/revision-pack-case.cjs builds the save with the folder engine and checks that each manifest's packs are
present beside it). Run: python3 tests/formats/revision-pack-journal.py"""
import base64
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("crash_oracle", ROOT / "scripts/format-2-qa/crash.py")
oracle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(oracle)
journal_spec = importlib.util.spec_from_file_location("project_journal", ROOT / "native/tests/project_journal.py")
journal = importlib.util.module_from_spec(journal_spec)
journal_spec.loader.exec_module(journal)


class Tolerant(journal.oracle.Driver):
    """A worker that exits before reading its empty request (recover, read) closes the pipe first; on a loaded machine
    writing the request then fails although the operation ran. The exit code and output still decide each step."""
    def start(self, root, operation, request, fault=None):
        proc = subprocess.Popen([*self.command, str(root), oracle.PROJECT, operation], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={**self.environment, **(fault or {})})
        try:
            proc.stdin.write(json.dumps(request).encode())
            proc.stdin.close()
        except BrokenPipeError:
            pass
        proc.stdin = None
        return proc


def main():
    raw = json.loads(subprocess.run(["node", str(ROOT / "tests/support/revision-pack-case.cjs")], check=True,
                                    capture_output=True, cwd=ROOT).stdout)
    decode = lambda files: {path: base64.b64decode(data) for path, data in files.items()}
    case = oracle.Case(decode(raw["before"]), decode(raw["after"]), raw["request"])
    with tempfile.TemporaryDirectory(prefix="revision-pack-") as tmp:
        # The Windows worker pins each ancestor. macOS's temporary directory starts with the /var symlink.
        root = Path(tmp).resolve()
        build = root / "build"
        build.mkdir()
        for name, driver in journal.workers(build).items():
            driver.__class__ = Tolerant
            events = oracle.kill_matrix(driver, case, root)
            print(name, len(events), "native process deaths: each recovered to the saved state before or after the release")
    print("revision-pack-journal: ok")


if __name__ == "__main__":
    sys.exit(main())
