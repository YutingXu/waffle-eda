#!/usr/bin/env python3
"""Test-only ROOT MANIFEST COMMAND driver for the actual Linux folder backend."""

import errno
import json
import os
from pathlib import Path
import signal
import sys
import time


module = os.environ.get("WAFFLE_NATIVE_MODULE") or str(Path(__file__).resolve().parents[2] / "linux")
sys.path.insert(0, module)
from folder_project import RootFolder, chosen  # noqa: E402


def checkpoint(name):
    if os.environ.get("WAFFLE_FOLDER_TRACE"):
        print(name, file=sys.stderr, flush=True)
    if os.environ.get("WAFFLE_FOLDER_KILL") == name:
        os.kill(os.getpid(), signal.SIGKILL)
    if os.environ.get("WAFFLE_FOLDER_FAIL") == name:
        code = int(os.environ.get("WAFFLE_FOLDER_ERRNO", str(errno.ENOSPC)))
        raise OSError(code, os.strerror(code))
    if os.environ.get("WAFFLE_FOLDER_PAUSE") == name:
        gate = Path(os.environ["WAFFLE_FOLDER_GATE"])
        gate.with_suffix(".ready").touch()
        deadline = time.monotonic() + 14
        while not gate.with_suffix(".resume").exists():
            if deadline < time.monotonic():
                raise OSError("The test gate was not released.")
            time.sleep(0.01)


def reply(value):
    print(json.dumps(value), flush=True)


def acknowledge(value):
    reply(value)
    checkpoint("acknowledged")


def main():
    directory, manifest, command = sys.argv[1:]
    request = json.load(sys.stdin)
    root = None
    try:
        # chooseProjectFolder's selection, from the same calls waffle.py makes; DIRECTORY is the path the user chose.
        if command in ("create", "open", "open-readonly"):
            root = chosen(directory, command == "create", read_only=command == "open-readonly")
            result = root.selection("test-grant")
            if command == "open-readonly":
                if not root.read_only:
                    raise ValueError("open_selected(..., read_only=True) returned a writable RootFolder.")
                if request.get("probeRefused"):
                    for label, fn in (
                        ("recover", lambda: root.recover()),
                        ("commit", lambda: root.commit("p1", root.manifest, [], lambda _: None)),
                        ("localState", lambda: root.local_state(None)),
                    ):
                        try:
                            fn()
                        except ValueError as err:
                            if getattr(err, "code", None) != "no-access":
                                raise ValueError(f"Read-only open {label} returned wrong code {getattr(err, 'code', None)}") from None
                            continue
                        raise ValueError(f"Read-only open unexpectedly allowed {label}.")
                    result["refusedAll"] = True
            reply(result)
            return 0
        root = RootFolder(Path(directory).resolve(), manifest, create=not (Path(directory) / manifest).exists(),
                          checkpoint=checkpoint)
        if command == "commit":
            root.commit(request.get("projectId"), request.get("manifest"), request.get("plan"), acknowledge)
            state = root.status()
            reply(state)
            return 0 if state["state"] == "settled" else 1
        if command == "recover":
            root.recover()
            reply(root.status())
            return 0
        if command == "status":
            reply(root.status())
            return 0
        if command == "conflict":
            reply(root.conflict())
            return 0
        if command == "conflictRead":
            reply(root.conflict_read(request))
            return 0
        if command == "resolve":
            root.resolve(request, acknowledge)
            state = root.status()
            reply(state)
            return 0 if state["state"] == "settled" else 1
        if command == "read":
            token = root.acquire(recover=False)
            reply(root.read(token, request["paths"]))
            root.release(token)
            return 0
        if command == "openChild":
            child_path = request.get("path")
            child_id = request.get("projectId")
            if request.get("openMany") is not None:
                many = int(request["openMany"])
                opened = [root]
                opened_children = 0
                cap_code = None
                try:
                    for _ in range(many):
                        if len(opened) >= 8:
                            cap_code = "no-access"
                            break
                        opened.append(root.open_child(child_path, child_id))
                        opened_children += 1
                    reopened = False
                    if request.get("closeOneThenOpen") and len(opened) > 1:
                        opened.pop().close()
                        opened.append(root.open_child(child_path, child_id))
                        reopened = True
                    reply({"opened": opened_children, "capCode": cap_code, "reopenedAfterClose": reopened})
                    return 0
                finally:
                    for item in opened[1:]:
                        item.close()
            child = root.open_child(child_path, child_id)
            try:
                result = child.selection("child-grant")
                if "readPaths" in request:
                    token = child.acquire()
                    try:
                        result["files"] = child.read(token, request["readPaths"])["files"]
                    finally:
                        child.release(token)
                if "readImportSource" in request:
                    spec = request["readImportSource"]
                    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
                    import project_archive
                    token = child.acquire()
                    try:
                        child.verify_lease(token)
                        result["importSource"] = project_archive.retained_original(
                            child.directory, child.manifest, spec["bindingPath"], spec["inputId"])
                        child.verify_lease(token)
                    finally:
                        child.release(token)
                if request.get("probeRefused"):
                    def expect_refused(label, fn):
                        try:
                            fn()
                        except ValueError as err:
                            if getattr(err, "code", None) != "no-access":
                                raise ValueError(f"Read-only child grant {label} returned wrong code {getattr(err, 'code', None)}") from None
                            return
                        raise ValueError(f"Read-only child grant unexpectedly allowed {label}.")

                    expect_refused("commit", lambda: child.commit(child_id, child.manifest, [], lambda _: None))
                    expect_refused("resolve", lambda: child.resolve({}, lambda _: None))
                    expect_refused("recover", lambda: child.recover())
                    expect_refused("localState", lambda: child.local_state(None))
                    expect_refused("localStateWrite", lambda: child.local_state({"activeDocument": "x"}))
                    expect_refused("conflict", lambda: child.conflict())
                    expect_refused("conflictRead", lambda: child.conflict_read({}))
                    expect_refused("stageAsset", lambda: child.stage_asset("s1", "image/png", data="iVBORw0KGgo="))
                    expect_refused("dropAsset", lambda: child.drop_asset("tok"))
                    expect_refused("readAsset", lambda: child.read_asset({}))
                    expect_refused("draftAsset", lambda: child.draft_asset({}, "/tmp", False))
                    expect_refused("openChild", lambda: child.open_child("Grandchild/Grandchild.waffle", "gc1"))
                    result["refusedAll"] = True
                if request.get("checkParent"):
                    pt1 = root.acquire(recover=False)
                    pf1 = root.read(pt1, [root.manifest])["files"]
                    root.release(pt1)
                    child.close()
                    child = None
                    pt2 = root.acquire(recover=False)
                    pf2 = root.read(pt2, [root.manifest])["files"]
                    root.release(pt2)
                    result["parentReadable"] = len(pf1) == 1 and len(pf2) == 1
                reply(result)
                return 0
            finally:
                if child is not None:
                    child.close()
        raise ValueError("Unknown test operation.")
    except (OSError, ValueError) as error:
        out = {"state": getattr(error, "state", "recoveryPending"), "paths": getattr(error, "paths", ()), "error": str(error)}
        if getattr(error, "code", None) is not None:
            out["code"] = error.code
        reply(out)
        return 1
    finally:
        if root is not None:
            root.close()


if __name__ == "__main__":
    sys.exit(main())
