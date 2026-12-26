#!/usr/bin/env python3
"""The page-to-host message interface, checked against all three native hosts.

native/bridge.js is the only page code that sends a host message. offered.cjs runs it once per platform
shape and lists the actions each host can be sent; this check reads every action each host's dispatcher
accepts and fails when a host lacks an action it can be sent, or accepts one it is never sent. Every send
must name its action as a double-quoted literal, so no action escapes the reading. Known gaps are in
baseline.json ("interface"), each with the reason it is safe; the list may only shrink. Host-private
messages sent by a host's own injected script are listed in PRIVATE.

The questions about an editor that ended or hangs are compared here too (crash_words).

    python3 native/tests/host-conformance/interface.py           # check
    python3 native/tests/host-conformance/interface.py --table   # print the action table
"""
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
HOSTS = ("macos", "windows", "linux")

# Where each host's dispatcher starts and ends.
DISPATCH = {
    "macos": [("native/macos/main.swift", r"func userContentController\(_ userContentController: WKUserContentController, didReceive",
               r"\n    private func chooseExternal\(")],
    "windows": [("native/windows/src/Core/Host.cs", r"public void Receive\(string source, string body\)",
                 r"\n        void Open\(int id, string action"),
                ("native/windows/src/Win/MainWindow.cs", r"core\.WebMessageReceived \+=", r"host\.Receive\(a\.Source, text\);"),
                # MainWindow.cs hands every message to the updater's readiness check first.
                ("native/windows/src/Core/SelfUpdate.cs", r"public static bool IsReport\(string source, string text\)", r"\n")],
    "linux": [("native/linux/waffle.py", r"\n    def on_message\(_manager, result\):", r"\n    def policy\(_editor, decision, kind\):")],
}

# Messages a host's own injected script sends (not bridge.js).
PRIVATE = {
    "macos": {"captionDragArea"},   # main.swift's caption script
    "windows": {"windowCaption"},   # native/windows/window-caption.js
    "linux": set(),
}


def text(path):
    return (ROOT / path).read_text(encoding="utf-8")


SENDERS = r"\b(?:request|importRequest|readGit|forFolder)\("


def bridge_actions():
    src = text("native/bridge.js")
    found = set()
    for pattern in (SENDERS + r'\s*"(\w+)"', r'\baction\s*:\s*"(\w+)"', r'"action"\s*:\s*"(\w+)"'):
        found |= set(re.findall(pattern, src))
    return found


def unparsed_sends():
    """Send calls whose action is not a double-quoted literal. The wrappers forward their `action` parameter."""
    src, rows = text("native/bridge.js"), []
    for m in re.finditer(SENDERS + r'\s*([^\s,)]+)', src):
        if src[max(0, m.start() - 9):m.start()] != "function " and not re.fullmatch(r'"\w+"|action', m.group(1)):
            rows.append(f"bridge.js:{src.count(chr(10), 0, m.start()) + 1} sends {m.group(1)}, not a literal action")
    for m in re.finditer(r'\baction\s*:\s*([^\s,}]+)', src):
        if not re.fullmatch(r'"\w+"', m.group(1)):
            rows.append(f"bridge.js:{src.count(chr(10), 0, m.start()) + 1} sends action {m.group(1)}, not a literal")
    return rows


def node():
    version = re.search(r"^NODE_VERSION=(\S+)", text("scripts/ci/install-node.sh"), re.M).group(1)
    pinned = Path(os.environ.get("ATRIUM_CI_CACHE", Path.home() / ".cache/atrium-ci")) / f"node-{version}/bin/node"
    found = os.environ.get("NODE") or shutil.which("node") or (str(pinned) if pinned.exists() else None)
    if not found:
        raise SystemExit(f"interface.py needs Node: set NODE, or install it with PREFIX={pinned.parent.parent} "
                         "sh scripts/ci/install-node.sh")
    return found


def offered():
    """{host: actions bridge.js can send it}, from offered.cjs."""
    out = subprocess.run([node(), str(Path(__file__).with_name("offered.cjs")), str(ROOT / "native/bridge.js")],
                         capture_output=True, text=True, check=True)
    return {host: set(actions) for host, actions in json.loads(out.stdout).items()}


def host_actions(host):
    """{action: "file:line"} for every action the host's dispatcher accepts."""
    found = {}
    for path, start, end in DISPATCH[host]:
        src = text(path)
        a = re.search(start, src)
        b = re.search(end, src[a.end():]) if a else None
        if not a or not b:
            raise SystemExit(f"{path}: the {host} dispatcher was not found; update DISPATCH in {Path(__file__).name}")
        offset, body = a.start(), src[a.start():a.end() + b.start()]

        def add(action, at):
            found.setdefault(action, f"{Path(path).name}:{src.count(chr(10), 0, offset + at) + 1}")
        for pattern in (r'\baction == "(\w+)"', r'text == "\{\\"action\\":\\"(\w+)\\"\}"'):
            for m in re.finditer(pattern, body):
                add(m.group(1), m.start())
        # Python `action in (...)`, C# `case "a": case "b":` and Swift `case "a", "b":` (a list may span lines).
        for m in re.finditer(r'\baction in \(([^)]*)\)|\bcase\s+((?:"\w+"\s*,\s*)*"\w+")\s*:', body, re.S):
            for label in re.finditer(r'"(\w+)"', m.group(0)):
                add(label.group(1), m.start() + label.start())
    return found


def gaps():
    sent, offer = bridge_actions(), offered()
    handled = {h: host_actions(h) for h in HOSTS}
    rows = unparsed_sends()
    for action in sorted(sent.union(*handled.values())):
        for host in HOSTS:
            if action in PRIVATE[host]:
                continue
            if action in offer[host] and action not in handled[host]:
                rows.append(f"{host} lacks {action}")
            elif action not in offer[host] and action in handled[host]:
                rows.append(f"{host} handles {action}, which bridge.js never sends it")
    return sent, offer, handled, rows


def crash_words():
    """What a window says when its editor ends or hangs: the same on every host. Python joins the literals of the
    Linux host; the other hosts must hold each sentence as a literal, or as literals joined with "+"."""
    spec = importlib.util.spec_from_file_location("waffle_linux", ROOT / "native/linux/waffle.py")
    linux = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(linux)
    restart, words = linux.EditorRestart(), []
    words += [*restart.HUNG, *restart.message()]
    restart.begin()
    words += restart.message()
    rows = []
    for host, path in (("macos", "native/macos/main.swift"), ("windows", "native/windows/src/Core/EditorRestart.cs")):
        source = re.sub(r'"\s*\+\s*"', "", text(path))
        rows += [f"{host} does not say, as linux does: {line}" for line in words if '"' + line + '"' not in source]
    return rows


def main():
    sent, offer, handled, rows = gaps()
    rows += crash_words()
    if "--table" in sys.argv:
        print("| action | sent by bridge.js | " + " | ".join(HOSTS) + " |\n|---|---|---|---|---|")
        for action in sorted(sent.union(*handled.values())):
            cells = [handled[h].get(action) or ("**missing**" if action in offer[h] else "-") for h in HOSTS]
            print(f"| {action} | {'yes' if action in sent else 'no'} | " + " | ".join(cells) + " |")
        return 0
    reasons = json.loads(text("native/tests/host-conformance/baseline.json"))["interface"]
    rows += [f"baseline.json gives no reason for: {gap}" for gap, why in reasons.items() if not str(why).strip()]
    known = set(reasons)
    new, fixed = sorted(set(rows) - known), sorted(known - set(rows))
    for row in new:
        print("FAIL  " + row)
    for row in fixed:
        print("FAIL  baseline lists a gap that is gone (remove it from baseline.json): " + row)
    print(f"{len(sent)} actions sent by native/bridge.js; " + ", ".join(f"{h} accepts {len(handled[h])}" for h in HOSTS)
          + f"; {len(rows)} known gaps")
    return 1 if new or fixed else 0


if __name__ == "__main__":
    sys.exit(main())
