#!/usr/bin/env python3
"""Every script that starts Chrome itself passes --use-mock-keychain.

Without it Chrome reads its storage key from the login keychain, and under a scratch HOME (how agents and
release qualification run suites) macOS shows a "Keychain Not Found" dialog for every launch. Playwright
adds the switch itself, so files that launch through chromium.launch are not checked."""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SELF = Path(__file__).resolve().relative_to(ROOT).as_posix()


def findings(root=ROOT):
    listed = subprocess.run(["git", "grep", "-l", "-e", "--headless", "--", "scripts", "tests", "native"],
                            cwd=root, text=True, stdout=subprocess.PIPE).stdout.split()
    for path in listed:
        source = (root / path).read_text(encoding="utf-8", errors="replace")
        launches = source.count("--headless=new") + source.count('"--headless"') + source.count("--headless ")
        if path != SELF and "chromium.launch" not in source and launches > source.count("--use-mock-keychain"):
            yield f"{path}: {launches} Chrome launch(es), {source.count('--use-mock-keychain')} with --use-mock-keychain"


if __name__ == "__main__":
    found = list(findings())
    print("\n".join(found) if found else "chrome-launch-flags: ok")
    sys.exit(1 if found else 0)
