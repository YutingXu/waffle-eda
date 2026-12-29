"""Check native source/revision boundaries, and the copper of an earlier build."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import sys as _test_sys
from pathlib import Path as _TestPath
_test_sys.path.insert(0, str((_TestPath(__file__).resolve().parent / "../support").resolve()))
from native_sample import ROOT, SAMPLE, authored_files, ensure_native_host, make_sample

SERVER = ROOT / "mcp/server.py"
# Writes a project whose copper an earlier build poured under a rule for nets of some length. Prints its project file.
EARLIER = """
const fs = require("node:fs"), path = require("node:path"), [root, folder] = process.argv.slice(1);
require(root + "/tests/e2e/modules.cjs").load(root);
const E = require(root + "/tests/support/earlier-copper.cjs"), {manifestPath, files} = E.written("pcb", E.longNets());
for (const [name, bytes] of files) {
  fs.mkdirSync(path.dirname(path.join(folder, name)), {recursive: true});
  fs.writeFileSync(path.join(folder, name), bytes);
}
process.stdout.write(manifestPath, () => process.exit(0));
"""


def calls(path, tools):
    request = lambda id, method, params: {"jsonrpc": "2.0", "id": id, "method": method, "params": params}
    lines = [request(0, "initialize", {"protocolVersion": "2025-06-18"})]
    lines.extend(request(i, "tools/call", {"name": name, "arguments": args}) for i, (name, args) in enumerate(tools, 1))
    proc = subprocess.run([sys.executable, "-B", str(SERVER), "--allow-write", "--project", str(path)],
                          input="".join(json.dumps(row) + "\n" for row in lines), text=True, capture_output=True, timeout=90)
    assert proc.returncode == 0, proc.stderr
    replies = [json.loads(line) for line in proc.stdout.splitlines()]
    assert [row["id"] for row in replies] == list(range(len(lines))), replies
    return [row["result"] for row in replies[1:]]


def git(root, *args):
    return subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", *args],
                          cwd=root, capture_output=True, text=True, check=True).stdout.strip()


class Compatibility(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        ensure_native_host()

    def test_git_history_and_positional_comparison(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            native = root / "Board.waffle"
            git(root, "init", "-q")
            make_sample(root)
            git(root, "add", ".")
            git(root, "commit", "-qm", "Native project")
            before = authored_files(root)
            saved = calls(native, [("compare_git_head", {}), ("diff_designs", {"before": "HEAD", "after": "saved"})])
            for reply in saved:
                self.assertFalse(reply["isError"], reply)
            cmd = [sys.executable, str(ROOT / "bin/waffle-diff"), str(native)]
            other = str(SAMPLE)
            result = subprocess.run(cmd + [other], capture_output=True, text=True, timeout=60)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(authored_files(root), before)
            self.assertEqual(git(root, "status", "--porcelain"), "")

    def test_a_rule_for_nets_of_some_length_and_copper_of_an_earlier_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            made = subprocess.run(["node", "-e", EARLIER, str(ROOT), tmp], capture_output=True, text=True, check=True, timeout=60)
            reply, = calls(Path(tmp) / made.stdout, [("pour_polygons", {"action": "list"})])
            pours = json.loads(reply["content"][0]["text"])["pours"]
            self.assertEqual({row["id"]: row["state"] for row in pours}, {"top": "current", "bottom": "current"})


if __name__ == "__main__":
    unittest.main()
