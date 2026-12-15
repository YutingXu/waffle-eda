#!/usr/bin/env python3
"""The page-to-host message interface, checked against all three native hosts.

native/bridge.js is the only page code that sends a host message. This check reads every action
it sends and every action each host's dispatcher accepts, and fails when a host lacks an action
the bridge offers it, or accepts one the bridge never sends it. Actions the bridge offers to some
hosts only are listed in OFFERED with the bridge's reason; host-private messages sent by a host's
own injected script are listed in PRIVATE. Known gaps are in baseline.json ("interface"), a list
that may only shrink.

    python3 native/tests/host-conformance/interface.py           # check
    python3 native/tests/host-conformance/interface.py --table   # print the action table
"""
import json
import re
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
                ("native/windows/src/Win/MainWindow.cs", r"core\.WebMessageReceived \+=", r"host\.Receive\(a\.Source, text\);")],
    "linux": [("native/linux/waffle.py", r"\n    def on_message\(_manager, result\):", r"\n    def policy\(_editor, decision, kind\):")],
}

# Actions bridge.js offers to some hosts only, and why.
OFFERED = {
    # `...(!webview ? {...})`: WebView2 has no opaque library-folder grants or system-browser bridge.
    "chooseLibraryFolder": {"macos", "linux"}, "libraryFolderList": {"macos", "linux"},
    "libraryFolderRead": {"macos", "linux"}, "libraryFolderWrite": {"macos", "linux"},
    "forgetLibraryFolder": {"macos", "linux"}, "openKiCadLicence": {"macos", "linux"}, "openURL": {"macos", "linux"},
    # The macOS title bar (data-waffle-native-titlebar="macos") and WKWebView's verified reads.
    "macShortcutGlyphs": {"macos"}, "inputDiagnostics": {"macos"}, "folderReadVerified": {"macos"},
    "revealProject": {"macos"},
    # WebView2 only: same-network sockets and the drop target that WebView2 does not deliver to the page.
    "lanConnect": {"windows"}, "lanSend": {"windows"}, "lanClose": {"windows"},
    "notebookDropTarget": {"windows"}, "notebookDropAccept": {"windows"}, "notebookDropCancel": {"windows"},
    # Replies to a host that cannot await the page's promise (WebKitGTK, WebView2); WKWebView awaits it.
    "saveForClose": {"windows", "linux"}, "foreignCloseReviewed": {"windows", "linux"}, "butterDropFinish": {"windows", "linux"},
    # printPDF: WebView2 prints the mounted pages itself (window.print), so Windows never receives it.
    "printPDF": {"macos", "linux"},
    # Reached only with a drop token the host issued: Windows' notebookDropOffer, or the script WebKitGTK
    # injects for a dropped file. WKWebView hands the page the files themselves, so macOS issues none.
    "notebookDrop": {"windows", "linux"},
}

# Messages a host's own injected script sends (not bridge.js).
PRIVATE = {
    "macos": {"captionDragArea"},   # main.swift's caption script
    "windows": {"windowCaption"},   # native/windows/window-caption.js
    "linux": set(),
}


def text(path):
    return (ROOT / path).read_text(encoding="utf-8")


def bridge_actions():
    src = text("native/bridge.js")
    found = set()
    for pattern in (r'\brequest\("(\w+)"', r'\bimportRequest\("(\w+)"', r'\breadGit\("(\w+)"', r'\bforFolder\("(\w+)"',
                    r'\baction\s*:\s*"(\w+)"', r'"action"\s*:\s*"(\w+)"'):
        found |= set(re.findall(pattern, src))
    return found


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
    sent = bridge_actions()
    handled = {h: host_actions(h) for h in HOSTS}
    rows = []
    for action in sorted(sent.union(*handled.values())):
        offered = OFFERED.get(action, set(HOSTS)) if action in sent else set()
        for host in HOSTS:
            if action in PRIVATE[host]:
                continue
            if host in offered and action not in handled[host]:
                rows.append(f"{host} lacks {action}")
            elif host not in offered and action in handled[host]:
                rows.append(f"{host} handles {action}, which bridge.js never sends it")
    return sent, handled, rows


def main():
    sent, handled, rows = gaps()
    if "--table" in sys.argv:
        print("| action | sent by bridge.js | " + " | ".join(HOSTS) + " |\n|---|---|---|---|---|")
        for action in sorted(sent.union(*handled.values())):
            offered = OFFERED.get(action, set(HOSTS)) if action in sent else set()
            cells = [handled[h].get(action) or ("**missing**" if h in offered else "-") for h in HOSTS]
            print(f"| {action} | {'yes' if action in sent else 'no'} | " + " | ".join(cells) + " |")
        return 0
    known = set(json.loads(text("native/tests/host-conformance/baseline.json"))["interface"])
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
