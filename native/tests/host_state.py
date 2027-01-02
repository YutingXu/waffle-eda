#!/usr/bin/env python3
"""Recent projects, format recognition and library reloads in both hosts, without GTK or a window.

The Linux classes are loaded from native/linux/waffle.py (gi is only imported inside main()).
On macOS the same checks run against native/macos/HostState.swift in a small compiled worker.
"""
import base64
import importlib.util
import inspect
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import threading

NATIVE = Path(__file__).resolve().parents[1]
EXPORT_TYPES, IMPORT_TYPES = (NATIVE.parent / "app/shell/project-io-staging" / name for name in ("export-types.json", "import-types.json"))


def load_linux():
    spec = importlib.util.spec_from_file_location("atrium_linux_host", NATIVE / "linux" / "waffle.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def expect_error(fn, pattern):
    try:
        fn()
    except ValueError as error:
        assert pattern in str(error), (pattern, str(error))
        return
    raise AssertionError("expected an error containing " + repr(pattern))


def altium_fixture(work, outside):
    (work / "Sheets").mkdir()
    (work / "Sheets" / "A.SchDoc").write_bytes(b"nested sheet")
    (work / "B.PcbDoc").write_bytes(b"board")
    (work / "Parts.SchLib").write_bytes(b"library")
    (work / "Old.SchDoc").write_bytes(b"unreferenced sheet")
    (outside / "Elsewhere.SchDoc").write_bytes(b"separate project")
    (work / "linked").symlink_to(outside, target_is_directory=True)
    refs = ["Sheets\\A.SchDoc", "B.PcbDoc", "Parts.SchLib", "B.PcbDoc", "Missing.SchDoc", "linked\\Elsewhere.SchDoc"]
    manifest = work / "Control.PrjPcb"
    body = "".join(f"[Document{i}]\r\nDocumentPath={ref}\r\n" for i, ref in enumerate(refs, 1))
    manifest.write_text(body + "[GeneratedDocument1]\r\nDocumentPath=Old.SchDoc\r\n", encoding="utf-16")
    return manifest


def translator_fixture(path):
    path.write_text(json.dumps([
        {"id": "legacy", "import": True, "extensions": [".waffle", ".atrium"]},
        {"id": "altium", "import": True, "extensions": [".prjpcb", ".schdoc", ".pcbdoc", ".schlib", ".pcblib", ".intlib"],
         "libraryExtensions": [".schlib", ".pcblib", ".intlib"],
         "folderLibraries": {
             ".schlib": {"kind": "schlib", "maxBytes": 67108864},
             ".pcblib": {"kind": "pcblib", "maxBytes": 67108864},
             ".intlib": {"kind": "intlib", "maxBytes": 134217728},
         }},
        {"id": "kicad", "import": True, "extensions": [".kicad_sch", ".kicad_sym", ".kicad_mod"],
         "libraryExtensions": [".kicad_sym", ".kicad_mod"],
         "folderLibraries": {
             ".kicad_sym": {"kind": "kicad-sym", "maxBytes": 67108864},
             ".kicad_mod": {"kind": "kicad-mod", "maxBytes": 8388608},
         }},
        {"id": "eagle", "import": True, "extensions": [".sch", ".brd", ".lbr"],
         "libraryExtensions": [".lbr"],
         "folderLibraries": {".lbr": {"kind": "lbr", "maxBytes": 67108864}}},
        {"id": "orcad", "import": True, "extensions": [".dsn", ".olb", ".lst"],
         "libraryExtensions": [".olb"], "companionExtensions": [".lst"],
         "folderLibraries": {".olb": {"kind": "olb", "maxBytes": 67108864}}},
        {"id": "waffle-library", "import": True, "extensions": [".atrlib"],
         "libraryExtensions": [".atrlib"],
         "folderLibraries": {".atrlib": {"kind": "atrlib", "maxBytes": 67108864}}},
        {"id": "gerber", "import": False, "export": True, "extensions": [".gbr"]},
    ]))


def linux_tests(tmp):
    app = load_linux()
    app.TRANSLATORS = app.TranslatorFiles(tmp / "translators.json")
    assert app.EXPORT_TYPES == set(json.loads(EXPORT_TYPES.read_text())), "every type of the shared list is saved"
    assert app.IMPORT_TYPES == set(json.loads(IMPORT_TYPES.read_text())), "every type of the shared list is picked"

    capability = "window-test:"
    command = json.dumps({"action": "dirty", "dirty": False})
    assert app.bridge_message(capability + command, capability) == json.loads(command)
    for message in (command, "different-window:" + command, capability + "[]", capability):
        assert app.bridge_message(message, capability) is None
    support, work, outside = tmp / "support", tmp / "work", tmp / "outside"
    for _ in range(33):
        app.record_renderer_termination(support, "exited")
    app.record_renderer_termination(support, str(tmp / "private-project"))
    crash_log = app.crash_history(support)
    assert len(crash_log) == 32 and all(set(row) == {"at", "kind", "type", "reason"} for row in crash_log)
    assert all(row["reason"] == "exited" and row["type"] == "Linux" for row in crash_log)
    app.record_renderer_termination(support, "unresponsive")  # Close Window on the not-responding dialog
    assert app.crash_history(support)[-1]["reason"] == "unresponsive" and len(app.crash_history(support)) == 32
    assert app.renderer_termination_counts(support) == {"exited": 31, "memoryLimit": 0, "terminated": 0, "unresponsive": 1}
    for folder in (work, outside):
        folder.mkdir()
    manifest = altium_fixture(work, outside)
    opened = app.encode_files([manifest, work / "B.PcbDoc"])
    assert [(f["name"], f["altiumPath"]) for f in opened] == [
        ("Control.PrjPcb", "Control.PrjPcb"), ("B.PcbDoc", "B.PcbDoc"),
        ("A.SchDoc", "Sheets/A.SchDoc"), ("Parts.SchLib", "Parts.SchLib")]
    assert app.project_path(str(manifest)) == manifest.resolve()
    assert ".kicad_sym" in app.TRANSLATORS.libraries
    assert ".lst" in app.TRANSLATORS.companions and ".lst" not in app.TRANSLATORS.libraries
    assert app.TRANSLATORS.open_types([".KICAD_SCH"]) == {".kicad_sch"}
    for requested in ([".gbr"], [".waffle", "*.txt"], []):
        expect_error(lambda: app.TRANSLATORS.open_types(requested), "Unrecognised import")
    saved_cap = app.PROJECT_READ_CAP
    app.PROJECT_READ_CAP = manifest.stat().st_size + (work / "B.PcbDoc").stat().st_size
    try:
        expect_error(lambda: app.encode_files([manifest, work / "B.PcbDoc"]), "size limit")
    finally:
        app.PROJECT_READ_CAP = saved_cap
    project = work / "Board.waffle"
    project.write_text('{"kind":"project","formatVersion":"2.0","id":"board","name":"Board"}\n')
    app.check_open_selection([project])
    assert ".atrium" not in app.TRANSLATORS.open_types(None)
    secret = outside / "secret.waffle"
    secret.write_text('{"secret":true}')

    # Path checks: relative paths, traversal, NUL bytes, non-strings.
    for bad in ("Board.waffle", str(work) + "/../work/Board.waffle", str(project) + "\0", 5, None, "/" + "a" * 5000):
        assert app.checked_path(bad) is None, bad
    assert app.checked_path(str(project)) == project.resolve()

    # Recent list: only remembered .waffle projects open; it persists and is capped, exposing projectId metadata.
    recent = app.RecentProjects(support)
    expect_error(lambda: recent.allowed(str(project)), "not in the recent")
    recent.note(project, when=1000)
    assert recent.listing() == [{"name": "Board.waffle", "path": str(project.resolve()), "openedAt": 1000000.0, "projectId": "board"}]
    assert recent.listing(check_availability=False) == [{"name": "Board.waffle", "path": str(project.resolve()), "openedAt": 1000000.0, "projectId": "board"}]
    assert recent.allowed(str(project)) == project.resolve()
    expect_error(lambda: recent.allowed(str(secret)), "not in the recent")
    # Legacy recent-projects.json without projectId backfills projectId on check_availability=True.
    (support / app.RecentProjects.FILE).write_text(json.dumps([{"name": "Board.waffle", "path": str(project.resolve()), "openedAt": 1000000.0}]))
    legacy_recent = app.RecentProjects(support)
    assert legacy_recent.listing(check_availability=True)[0].get("projectId") == "board"
    recent.note(project, when=1000)

    # LocatedProjects: opaque read-only child locators remember/reuse/resolve and reject unknown or symlinked targets.
    located = app.LocatedProjects(support)
    loc_token = located.remember(project)
    assert isinstance(loc_token, str) and len(loc_token) >= 16
    assert located.remember(project) == loc_token, "remembering same canonical path reuses its opaque locator"
    assert app.LocatedProjects(support).resolve(loc_token) == project.resolve()
    try:
        located.resolve("no-such-locator")
        raise AssertionError("unknown locator should fail")
    except app.folder_project.FolderError as err:
        assert err.code == "not-found"
    link_waffle = work / "LinkBoard.waffle"
    link_waffle.write_text('{"kind":"project","formatVersion":"2.0","id":"link-board"}\n')
    link_loc = located.remember(link_waffle)
    link_waffle.unlink()
    os.symlink(str(secret), str(link_waffle))
    try:
        located.resolve(link_loc)
        raise AssertionError("symlink-swapped located project should fail")
    except app.folder_project.FolderError as err:
        assert err.code == "not-found"
    link_waffle.unlink()

    # Multi-window sharing & concurrent access on a shared LocatedProjects instance.
    assert "located" in inspect.signature(app.create_editor_window).parameters, "create_editor_window accepts shared LocatedProjects"
    shared_located = app.LocatedProjects(support)
    concurrent_files = []
    for i in range(12):
        f = work / f"LocBoard{i}.waffle"
        f.write_text(f'{{"kind":"project","formatVersion":"2.0","id":"loc-{i}"}}\n')
        concurrent_files.append(f)
    tokens, errors = {}, []
    def worker_remember(indices):
        try:
            for idx in indices:
                tok = shared_located.remember(concurrent_files[idx])
                tokens[idx] = tok
                assert shared_located.resolve(tok) == concurrent_files[idx].resolve()
        except Exception as exc:
            errors.append(exc)
    threads = [threading.Thread(target=worker_remember, args=(range(t, len(concurrent_files), 3),)) for t in range(3)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors, f"concurrent LocatedProjects access failed: {errors!r}"
    # Window B sharing the same LocatedProjects resolves tokens remembered by Window A without clobbering disk.
    reloaded_located = app.LocatedProjects(support)
    for idx, f in enumerate(concurrent_files):
        assert shared_located.resolve(tokens[idx]) == f.resolve()
        assert reloaded_located.resolve(tokens[idx]) == f.resolve()
    for f in concurrent_files:
        f.unlink()

    # Linux folder_project defense-in-depth: open_selected(..., read_only=True), open_located, and FD leak checks.
    ro_root = app.folder_project.open_selected(project, read_only=True)
    try:
        assert ro_root.read_only is True
        try:
            ro_root.recover()
            raise AssertionError("read-only root allowed recover()")
        except app.folder_project.FolderError as err:
            assert err.code == "no-access"
        try:
            ro_root._lock(True)
            raise AssertionError("read-only root allowed exclusive lock")
        except app.folder_project.FolderError as err:
            assert err.code == "no-access"
    finally:
        ro_root.close()
    loc_root = app.folder_project.open_located(project, "board")
    try:
        assert loc_root.read_only is True and loc_root.project_identity == "board"
    finally:
        loc_root.close()
    try:
        app.folder_project.open_located(project, "other-id")
        raise AssertionError("wrong projectId should fail")
    except app.folder_project.FolderError as err:
        assert err.code == "wrong-project"
    # RootFolder.__init__ closes transferred root_fd even when manifest name fails relative().
    probe_fd = os.open(str(work), app.folder_project.DIR_FLAGS)
    try:
        app.folder_project.RootFolder(work, "../escape.waffle", read_only=True, root_fd=probe_fd)
        raise AssertionError("bad manifest name should raise")
    except app.folder_project.FolderError:
        pass
    try:
        os.fstat(probe_fd)
        raise AssertionError("RootFolder.__init__ leaked root_fd when relative(manifest) raised")
    except OSError as err:
        assert err.errno == 9  # EBADF: properly closed!
    recent.note(work / "notes.txt")
    assert len(recent.entries) == 1
    for n in range(20):
        extra = work / ("p%d.waffle" % n)
        extra.write_text("{}")
        recent.note(extra)
    assert len(recent.entries) == app.RECENT_LIMIT
    again = app.RecentProjects(support)
    assert [e["path"] for e in again.entries] == [e["path"] for e in recent.entries]
    assert again.entries[0]["path"].endswith("p19.waffle")
    # A remembered project replaced by a symlink to another file is refused.
    target = recent.entries[0]["path"]
    os.unlink(target)
    os.symlink(str(secret), target)
    expect_error(lambda: again.allowed(target), "not in the recent")  # realpath now names the other file
    assert all(e["path"] != target for e in again.listing()) or os.path.isfile(target)
    # A tampered store with relative or foreign entries loads only valid ones.
    (support / app.RecentProjects.FILE).write_text(json.dumps([{"path": "rel.waffle"}, {"path": "/etc/passwd"}, {"path": str(project), "openedAt": 3}]))
    tampered = app.RecentProjects(support)
    assert [e["path"] for e in tampered.entries] == [str(project)]
    tampered.clear()
    assert tampered.listing() == [] and app.RecentProjects(support).entries == []

    # The picker, CLI and recent menu share routing. Reading a recent file for reload still returns its data.
    windows = []
    opening = app.ProjectOpen(lambda paths, **options: app.encode_files(paths, **options), windows.append, recent.note)
    assert len(opening.open([manifest])) == 4
    assert opening.open([manifest]) == [] and windows == [], "a second open of the same imported project in flight creates no new window"
    assert app.same_project_target(project.resolve(), project.parent.resolve()), "folder and manifest resolve as the same target"
    assert opening.open([project]) == [] and windows == [[project]]
    opening.finished(False)
    expect_error(lambda: recent.allowed(str(manifest)), "not in the recent")
    assert len(opening.open([manifest])) == 4
    opening.has_project = True
    opening.finished(True)
    assert app.RecentProjects(support).allowed(str(manifest)) == manifest
    assert len(opening.recent(recent, str(manifest), False)) == 4
    assert windows == [[project]]
    assert opening.recent(recent, str(manifest), True) == [] and windows[-1] == [manifest]
    expect_error(lambda: opening.recent(recent, str(secret), True), "not in the recent")
    assert windows == [[project], [manifest]]
    sheet, library = work / "Sheets" / "A.SchDoc", work / "Parts.SchLib"
    assert opening.open([sheet, library]) == [] and windows[-1] == [sheet, library]
    assert opening.open([library])[0]["name"] == library.name and len(windows) == 3
    orcad_design, orcad_variants = work / "board.dsn", work / "Variants.lst"
    orcad_design.write_bytes(b"orcad design")
    orcad_variants.write_bytes(b"orcad variants")
    assert opening.open([orcad_variants])[0]["name"] == orcad_variants.name and len(windows) == 3, "standalone companion stays in the active window"
    assert opening.open([orcad_design, orcad_variants]) == [] and windows[-1] == [orcad_design, orcad_variants] and len(windows) == 4, "design with companion opens a new window"

    # The close prompt's Save: the window closes only on a saved, clean report, once per Save.
    closing = app.SaveToClose()
    assert app.SaveToClose.title("Board") == "Save changes to \u201cBoard\u201d before closing?"
    assert app.SaveToClose.title(None) == app.SaveToClose.title("  ") == "Save changes to \u201cUntitled\u201d before closing?"
    assert not closing.finished(True, False), "a report without a Save for closing never closes"
    assert closing.start() and not closing.start(), "one Save for closing at a time"
    assert not closing.finished(False, True) and not closing.pending, "a cancelled save dialog keeps the window"
    assert not closing.finished(True, False), "a later ordinary save does not close the window"
    assert closing.start() and not closing.finished(True, True), "edits left unsaved keep the window"
    assert closing.start() and closing.finished(True, False) and not closing.pending, "a saved, clean project closes"
    assert closing.start()
    closing.abandon()
    assert not closing.pending and not closing.finished(True, False), "a crashed page abandons the save"

    # The page's process ended: one restart for the window, then only a close.
    restart = app.EditorRestart()
    for refused in (None, 7, "", "A" * 8, "a" * 33, "a\n", "a');alert(1)//"):
        restart.remember(refused)
        assert restart.session is None, "only a plain recovery session is kept"
    restart.remember("m1abc9")
    assert restart.offered and restart.message() == (
        "The editor closed unexpectedly.", "Restart the editor to review your autosaved work.")
    first = restart.begin()
    assert '__waffleRendererRestart = {"session": "m1abc9"};' in first
    assert "__waffleBridgeRequestBase = 4294967296;" in first, "a late answer cannot reach the new page's requests"
    assert not restart.offered and restart.message() == (
        "The editor closed unexpectedly again.", "Open Waffle again and choose File \u203a Recover to see autosaved work. "
        "Help \u203a Troubleshooting \u203a Crash diagnostics\u2026 shows the failure history.")
    page = restart.REQUEST_PAGE
    assert restart.asked(page + 1) and restart.asked(2 * page), "the restarted page's requests are answered"
    assert not any(restart.asked(late) for late in (1, page, 2 * page + 1, None, "1")), "the lost page's are not"
    second = restart.begin()  # the user may still restart a page that stopped answering
    assert "__waffleRendererRestart = {};" in second, "the lost page's session is offered once"
    assert "__waffleBridgeRequestBase = 8589934592;" in second and not restart.offered

    # A restarted writer keeps its other windows and takes requests again under its new grant.
    sent = []
    def peer(key):
        return {"id": key, "scope": lambda: scope, "reply": lambda *a, **k: sent.append((key, a, k)),
                "send": lambda event: sent.append((key, event)), "visible": lambda: True, "tab": key, "capture": lambda: None}
    scope = ("Board.waffle", "p1", "old")
    writer, other = peer("writer"), peer("other")
    group = app.WorkspaceWindows("p1", scope, writer, None)
    group.members["other"] = other
    group.request(other, {"id": 1, "operation": "snapshot"})
    group.renderer_failed(writer)
    assert ("other", {"type": "writer-unavailable"}) in sent
    assert sent[-1] == ("other", (1,), {"error": "The project window writer is unavailable."})
    expect_error(lambda: group.request(other, {"id": 2, "operation": "snapshot"}), "writer is unavailable")
    scope = ("Board.waffle", "p1", "new")
    group.adopt_scope(scope)
    group.request(other, {"id": 3, "operation": "snapshot"})
    assert sent[-1][0] == "writer" and sent[-1][1]["type"] == "rpc" and group.members["other"] is other

    # Library reads: only chosen .atrlib/.json files, regular, capped, JSON objects.
    library = work / "parts.atrlib"
    library.write_text('{"format":"atrium-library","version":1,"defs":[]}')
    reads = app.LibraryReads(support)
    expect_error(lambda: reads.read(str(library)), "Open this library file again")
    reads.remember(library)
    reads.remember(secret)  # wrong extension: never remembered
    assert reads.read(str(library))["text"].startswith('{"format"')
    assert app.LibraryReads(support).read(str(library))["name"] == "parts.atrlib"
    expect_error(lambda: reads.read(str(secret)), "Open this library file again")
    expect_error(lambda: reads.read(str(work) + "/../work/parts.atrlib"), "Open this library file again")
    library.write_text("not json")
    expect_error(lambda: reads.read(str(library)), "not a JSON library")
    library.write_bytes(b"{" + b" " * (app.LIBRARY_READ_CAP + 1) + b"}")
    expect_error(lambda: reads.read(str(library)), "too large")
    library.unlink()
    os.symlink(str(outside / "secret.waffle"), str(library))
    expect_error(lambda: reads.read(str(library)), "Open this library file again")  # canonical path differs now
    library.unlink()
    (outside / "lib.atrlib").write_text("{}")
    os.symlink(str(outside / "lib.atrlib"), str(library))
    expect_error(lambda: reads.read(str(library)), "Open this library file again")
    # The final component swapped for a symlink after the canonical path was remembered.
    real = work / "real.json"
    real.write_text("{}")
    reads.remember(real)
    real.unlink()
    os.symlink(str(outside / "lib.atrlib"), str(real))
    assert app.checked_path(str(real)) != real  # realpath follows it, so the list no longer matches
    expect_error(lambda: reads.read(str(real)), "Open this library file again")
    try:
        app.read_regular(real, 100)
        raise AssertionError("read_regular followed a symlink")
    except app.HostError as error:
        assert "symbolic link" in str(error)

    # private_atomic_write leaves the old file intact when the write fails.
    keep = work / "keep.json"
    keep.write_text("old")
    try:
        app.private_atomic_write(keep, object())
    except TypeError:
        pass
    assert keep.read_text() == "old" and [p for p in work.iterdir() if p.name.startswith(".keep")] == []
    allowed = work / "Part.kicad_sym"
    allowed.write_text("symbol")
    (work / "Parts.OLB").write_bytes(b"orcad")
    (work / "Parts.IntLib").write_bytes(b"intlib")
    (work / "Legacy.lbr").write_bytes(b"eagle")
    pretty = work / "Footprints.pretty"
    pretty.mkdir()
    (pretty / "Small.kicad_mod").write_bytes(b"land")
    (pretty / "Big.kicad_mod").write_bytes(b"x" * ((8 << 20) + 1))
    assert app.TRANSLATORS.folder_library_caps[".intlib"] == 128 << 20
    assert app.TRANSLATORS.folder_library_caps[".lbr"] == 64 << 20
    assert app.TRANSLATORS.folder_library_caps[".olb"] == 64 << 20
    assert app.TRANSLATORS.folder_library_caps[".kicad_mod"] == 8 << 20
    assert app.TRANSLATORS.max_folder_library_cap == 128 << 20
    (outside / "Secret.kicad_sym").write_text("outside")
    target = work / "models"
    target.mkdir()
    (target / "Test.step").write_text("ISO-10303-21;")
    f = app.LibraryFolders(support)
    read_grant = f.remember(work, "read")["grant"]
    f = app.LibraryFolders(support)
    expect_error(lambda: f.list("unchecked"), "Choose this library folder again")
    listed = {row["path"] for row in f.list(read_grant)["entries"]}
    assert {"Part.kicad_sym", "Parts.OLB", "Parts.IntLib", "Legacy.lbr", "Footprints.pretty/Small.kicad_mod"} <= listed
    assert f.read(read_grant, ["Part.kicad_sym", "Parts.OLB", "Parts.IntLib", "Legacy.lbr"]) == [
        {"data": "c3ltYm9s"}, {"data": "b3JjYWQ="}, {"data": "aW50bGli"}, {"data": "ZWFnbGU="}]
    assert "too large" in f.read(read_grant, ["Footprints.pretty/Big.kicad_mod"])[0]["error"]
    big_intlib = work / "Big.IntLib"
    big_intlib.write_bytes(b"\0" * ((64 << 20) + 1))
    try:
        assert len(base64.b64decode(f.read(read_grant, ["Big.IntLib"])[0]["data"])) == (64 << 20) + 1
    finally:
        big_intlib.unlink()
    for path in ("../outside/Secret.kicad_sym", "linked/Secret.kicad_sym", "models/Test.step"):
        assert "error" in f.read(read_grant, [path])[0], path
    expect_error(lambda: f.write(read_grant, "components/part.json", "{}"), "Choose a library folder to save to")
    grant = f.remember(work, "write")["grant"]
    assert f.write(grant, "components/part.json", '{"id":"test"}')
    assert json.loads((work / "components" / "part.json").read_text())["id"] == "test"
    expect_error(lambda: f.write(grant, "library.json", "{}"), "inside the components folder")
    (work / "components" / "link.json").symlink_to(outside / "Secret.kicad_sym")
    f.write(grant, "components/link.json", "{}")
    assert (outside / "Secret.kicad_sym").read_text() == "outside"
    models = f.remember(target, "models")["grant"]
    assert "data" in f.read(models, ["Test.step"])[0]
    f.forget(read_grant)
    expect_error(lambda: f.list(read_grant), "Choose this library folder again")
    # A component may be 16 MB; library.json stays at 4 MB.
    large = '{"d":"' + "x" * ((16 << 20) - 8) + '"}'
    f.write(grant, "components/large.json", large)
    assert len(base64.b64decode(f.read(grant, ["components/large.json"])[0]["data"])) == 16 << 20
    expect_error(lambda: f.write(grant, "components/large.json", large + " "), "inside the components folder")
    (work / "library.json").write_bytes(b" " * ((4 << 20) + 1))
    assert "too large" in f.read(grant, ["library.json"])[0]["error"]
    # The personal library in the user's Documents folder.
    documents = tmp / "l-documents"
    personal = documents / "Waffle" / "Libraries" / "My library"
    assert f.personal(documents, False) is None and not documents.exists()
    umask = os.umask(0o022)
    try:
        mine = f.personal(documents, True)
    finally:
        os.umask(umask)
    assert mine == {"grant": mine["grant"], "name": "My library", "root": str(personal)}
    assert {stat.S_IMODE(p.stat().st_mode) for p in (documents, personal.parent, personal)} == {0o755}
    assert f.personal(str(documents), False) == mine
    f.write(mine["grant"], "components/part.json", "{}")
    assert [row["path"] for row in f.list(mine["grant"])["entries"]] == ["components/part.json"]
    f.forget(mine["grant"])
    expect_error(lambda: f.list(mine["grant"]), "Choose this library folder again")
    shutil.rmtree(personal.parent)
    personal.parent.write_text("in the way")
    for create in (False, True):
        expect_error(lambda: f.personal(documents, create), str(personal.parent) + " is not a folder")
    personal.parent.unlink()
    (documents / "Waffle").chmod(0o500)
    expect_error(lambda: f.personal(documents, True), "The folder " + str(personal.parent) + " could not be created")
    (documents / "Waffle").chmod(0o700)
    print("linux: selection filters, read-only imports, paths, recent list and libraries passed")


SWIFT_WORKER = r"""
import Foundation
func expect(_ ok: Bool, _ what: String) { if !ok { print("FAIL " + what); exit(1) } }
func fails(_ what: String, _ needle: String, _ body: () throws -> Void) {
    do { try body(); print("FAIL no error: " + what); exit(1) }
    catch { expect(error.localizedDescription.contains(needle), what + ": " + error.localizedDescription) }
}
let args = CommandLine.arguments
let work = URL(fileURLWithPath: args[1]), outside = URL(fileURLWithPath: args[2])
HostFiles.supportDirectory = URL(fileURLWithPath: args[3])
HostFiles.documentsDirectory = URL(fileURLWithPath: args[7])
let fm = FileManager.default
let translators = TranslatorFiles(URL(fileURLWithPath: args[4]))
for list in args[5...6].map({ URL(fileURLWithPath: $0) }) {
    let shared = try! JSONSerialization.jsonObject(with: Data(contentsOf: list)) as! [String]
    expect(!shared.isEmpty && Set(TranslatorFiles.sharedTypes(list).map { "." + $0 }) == Set(shared), "every type of " + list.lastPathComponent + " is taken")
}
expect(translators.accepts(work.appendingPathComponent("Test.KICAD_SCH")) && translators.libraries.contains("kicad_sym"), "registered design and library")
expect(translators.accepts(work.appendingPathComponent("Variants.lst")) && translators.companions.contains("lst") && !translators.libraries.contains("lst"), "registered companion extension")
let orcadDesign = work.appendingPathComponent("board.dsn"), orcadVariants = work.appendingPathComponent("Variants.lst")
expect(!translators.opensDesign([orcadVariants]), "standalone companion does not open a new design window")
expect(translators.opensDesign([orcadDesign, orcadVariants]), "design with companion opens as an independent design")
expect(try! translators.openTypes([".KICAD_SCH"]) == ["kicad_sch"], "narrowed design filter")
fails("read-only Open filters", "Unrecognised import") { _ = try translators.openTypes([".gbr"]) }
fails("malformed Open filters", "Unrecognised import") { _ = try translators.openTypes([".waffle", "*.txt"]) }
let original = work.appendingPathComponent("Original.ATRIUM")
let oldWaffle = work.appendingPathComponent("Retired.waffle")
expect(!translators.accepts(original) && translators.accepts(oldWaffle),"only the current project extension appears in File Open")
HostFiles.storeJSON("renderer-crashes.json", (0..<32).map { ["at": $0, "kind": "renderer", "type": "macOS", "reason": "terminated"] })
CrashHistory.noteTermination()
let failures = CrashHistory.listing()
expect(failures.count == 32 && failures.first?["at"] as? Int == 1, "bounded renderer history")
expect(Set(failures.last!.keys) == Set(["at", "kind", "type", "reason"]), "only renderer codes and time are stored")
expect(CrashHistory.counts() == ["terminated":32, "unresponsive":0], "support summary contains only known Mac counters")
HostFiles.storeJSON("renderer-crashes.json", [["kind":"renderer", "type":"macOS", "reason":"unresponsive", "at":7, "path":"Private.waffle"],
                                            ["kind":"renderer", "type":"macOS", "reason":"memory-limit"],
                                            ["kind":"renderer", "type":"Linux", "reason":"terminated"]])
expect(CrashHistory.counts() == ["terminated":0, "unresponsive":1], "support summary discards other host reasons and row details")
expect([0,1,2,3,8].map(SupportDiagnostics.displayCount) == ["unknown","one","two","three-or-more","three-or-more"], "available display count buckets")
#if arch(arm64)
expect(SupportDiagnostics.architecture == "arm64", "Apple silicon host architecture")
#else
expect(["x64", "arm64", "unknown"].contains(SupportDiagnostics.architecture), "coarse architecture on Intel or Rosetta")
#endif
let manifest = work.appendingPathComponent("Control.PrjPcb"), board = work.appendingPathComponent("B.PcbDoc")
let manifestData = try! Data(contentsOf: manifest)
var files = [["name":manifest.lastPathComponent], ["name":board.lastPathComponent]], remaining = 1024
try! AltiumProjectFiles.include(manifest, bytes: manifestData, selected: [manifest,board], files: &files, remaining: &remaining)
expect(files.map { $0["name"]! } == ["Control.PrjPcb","B.PcbDoc","A.SchDoc","Parts.SchLib"], "referenced documents only")
expect(files[1]["altiumPath"] == "B.PcbDoc" && files[2]["altiumPath"] == "Sheets/A.SchDoc", "relative names and explicit file deduplication")
expect(Data(base64Encoded: files[2]["data"]!) == Data("nested sheet".utf8), "nested document bytes")
var low = 0, limited = [["name":manifest.lastPathComponent]]
fails("Altium project budget", "size limit") {
    try AltiumProjectFiles.include(manifest, bytes: manifestData, selected: [manifest], files: &limited, remaining: &low)
}
let project = work.appendingPathComponent("Board.waffle")
try! Data("{\"kind\":\"project\",\"formatVersion\":\"2.0\",\"id\":\"board\"}\n".utf8).write(to:project)
try! ProjectFileType.checkSelection(project)
let secret = outside.appendingPathComponent("secret.waffle")
try! Data("{}".utf8).write(to: secret)

for bad in ["Board.waffle", work.path + "/../x/Board.waffle", project.path + "\0", "/" + String(repeating: "a", count: 5000)] {
    expect(HostFiles.checkedPath(bad) == nil, "checkedPath " + bad.prefix(40))
}
expect(HostFiles.checkedPath(5) == nil, "checkedPath non-string")

let recent = RecentProjects()
fails("unknown recent", "not in the recent") { _ = try recent.allowed(project.path) }
recent.note(project)
expect(recent.listing().first?["projectId"] as? String == "board", "recent listing exposes projectId metadata")
expect(recent.listing(checkAvailability: false).first?["projectId"] as? String == "board", "cached recent listing exposes projectId metadata")
expect(try! recent.allowed(project.path) == ProjectWrites.canonical(project), "allowed recent")
let located = LocatedProjects()
let locToken = located.remember(project)
expect(!locToken.isEmpty && located.remember(project) == locToken, "located project reuses opaque locator")
expect(LocatedProjects().resolve(locToken)?.path == ProjectWrites.canonical(project).path, "located project resolves persisted locator")
expect(located.resolve("unknown-locator") == nil, "unknown locator returns nil")
let linkWaffle = work.appendingPathComponent("LinkBoard.waffle")
try! Data("{\"kind\":\"project\",\"formatVersion\":\"2.0\",\"id\":\"link-board\"}\n".utf8).write(to: linkWaffle)
let linkLoc = located.remember(linkWaffle)
try! fm.removeItem(at: linkWaffle)
try! fm.createSymbolicLink(atPath: linkWaffle.path, withDestinationPath: secret.path)
expect(located.resolve(linkLoc) == nil, "symlink-swapped located project returns nil")
try! fm.removeItem(at: linkWaffle)
// Concurrent remember() + resolve() across two DispatchQueues (mirrors two macOS window folderQueues).
var concFiles: [URL] = []
for i in 0..<12 {
    let u = work.appendingPathComponent("LocSwift\(i).waffle")
    try! Data("{\"kind\":\"project\",\"formatVersion\":\"2.0\",\"id\":\"loc-s-\(i)\"}\n".utf8).write(to: u)
    concFiles.append(u)
}
let qA = DispatchQueue(label: "test.located.a", attributes: .concurrent)
let qB = DispatchQueue(label: "test.located.b", attributes: .concurrent)
let grp = DispatchGroup()
let tokLock = NSLock()
var swiftTokens: [Int: String] = [:]
for i in 0..<concFiles.count {
    let targetQueue = (i % 2 == 0) ? qA : qB
    let u = concFiles[i]
    grp.enter()
    targetQueue.async {
        let tok = located.remember(u)
        expect(located.resolve(tok)?.path == ProjectWrites.canonical(u).path, "concurrent located resolve \(i)")
        tokLock.lock()
        swiftTokens[i] = tok
        tokLock.unlock()
        grp.leave()
    }
}
grp.wait()
let persistedLocated = LocatedProjects()
for (i, u) in concFiles.enumerated() {
    let tok = swiftTokens[i]!
    expect(located.resolve(tok)?.path == ProjectWrites.canonical(u).path, "shared located resolves \(i)")
    expect(persistedLocated.resolve(tok)?.path == ProjectWrites.canonical(u).path, "persisted located retains \(i)")
    try! fm.removeItem(at: u)
}
fails("other path", "not in the recent") { _ = try recent.allowed(secret.path) }
for n in 0..<20 { let u = work.appendingPathComponent("p\(n).waffle"); try! Data("{}".utf8).write(to: u); recent.note(u) }
expect(recent.entries.count == HostFiles.recentLimit, "recent cap")
expect(RecentProjects().entries.map { $0.path } == recent.entries.map { $0.path }, "recent persisted")
let top = recent.entries[0].path
try! fm.removeItem(atPath: top)
try! fm.createSymbolicLink(atPath: top, withDestinationPath: secret.path)
fails("symlinked recent", "not in the recent") { _ = try recent.allowed(top) }
recent.clear()
expect(RecentProjects().entries.isEmpty, "recent cleared")

let library = work.appendingPathComponent("parts.atrlib")
try! Data("{\"format\":\"atrium-library\"}".utf8).write(to: library)
let reads = LibraryReads()
fails("unchosen library", "Open this library file again") { _ = try reads.read(library.path) }
reads.remember(library)
reads.remember(secret)
expect((try! LibraryReads().read(library.path))["name"] == "parts.atrlib", "library persisted")
fails("not allowlisted", "Open this library file again") { _ = try reads.read(secret.path) }
fails("traversal", "Open this library file again") { _ = try reads.read(work.path + "/../" + work.lastPathComponent + "/parts.atrlib") }
try! Data("nope".utf8).write(to: library)
fails("not json", "not a JSON") { _ = try reads.read(library.path) }
try! Data(count: HostFiles.libraryReadCap + 1).write(to: library)
fails("too large", "too large") { _ = try reads.read(library.path) }
try! fm.removeItem(at: library)
try! fm.createSymbolicLink(atPath: library.path, withDestinationPath: secret.path)
fails("symlink swap", "Open this library file again") { _ = try reads.read(library.path) }
do { _ = try HostFiles.readRegular(library, cap: 100); expect(false, "readRegular followed a link") }
catch { expect(error.localizedDescription.contains("symbolic link"), "readRegular nofollow") }

let allowed = work.appendingPathComponent("Part.kicad_sym")
try! Data("symbol".utf8).write(to: allowed)
try! Data("orcad".utf8).write(to: work.appendingPathComponent("Parts.OLB"))
try! Data("intlib".utf8).write(to: work.appendingPathComponent("Parts.IntLib"))
try! Data("eagle".utf8).write(to: work.appendingPathComponent("Legacy.lbr"))
let prettyFolder = work.appendingPathComponent("Footprints.pretty")
try! fm.createDirectory(at: prettyFolder, withIntermediateDirectories: false)
try! Data("land".utf8).write(to: prettyFolder.appendingPathComponent("Small.kicad_mod"))
try! Data(count: 8 << 20 + 1).write(to: prettyFolder.appendingPathComponent("Big.kicad_mod"))
expect(translators.folderLibraryCaps["intlib"] == 128 << 20 && translators.folderLibraryCaps["lbr"] == 64 << 20 &&
       translators.folderLibraryCaps["olb"] == 64 << 20 && translators.folderLibraryCaps["kicad_mod"] == 8 << 20 &&
       translators.maxFolderLibraryCap == 128 << 20, "translator folderLibraryCaps parsed")
try! Data("outside".utf8).write(to: outside.appendingPathComponent("Secret.kicad_sym"))
let modelFolder = work.appendingPathComponent("models")
try! fm.createDirectory(at: modelFolder, withIntermediateDirectories: false)
try! Data("ISO-10303-21;".utf8).write(to: modelFolder.appendingPathComponent("Test.step"))
let readGrant = try! LibraryFolders.remember(work, purpose: "read")["grant"]!
fails("ungranted folder", "Choose this library folder again") { _ = try LibraryFolders.list("unchecked", translators: translators) }
let entries = try! LibraryFolders.list(readGrant, translators: translators)["entries"] as! [[String: Any]]
let listedPaths = Set(entries.compactMap { $0["path"] as? String })
expect(Set(["Part.kicad_sym", "Parts.OLB", "Parts.IntLib", "Legacy.lbr", "Footprints.pretty/Small.kicad_mod"]).isSubset(of: listedPaths), "granted folder lists relative names")
expect((try! LibraryFolders.read(readGrant, ["Part.kicad_sym", "Parts.OLB", "Parts.IntLib", "Legacy.lbr"], translators: translators)).map { $0["data"] } == ["c3ltYm9s", "b3JjYWQ=", "aW50bGli", "ZWFnbGU="], "granted library bytes")
expect((try! LibraryFolders.read(readGrant, ["Footprints.pretty/Big.kicad_mod"], translators: translators))[0]["error"]?.contains("too large") == true, "kicad_mod over 8 MB")
let bigIntLib = work.appendingPathComponent("Big.IntLib")
try! Data(count: 64 << 20 + 1).write(to: bigIntLib)
expect(Data(base64Encoded: (try! LibraryFolders.read(readGrant, ["Big.IntLib"], translators: translators))[0]["data"] ?? "")?.count == 64 << 20 + 1, "IntLib over 64 MB within 128 MB cap")
try! fm.removeItem(at: bigIntLib)
for bad in ["../outside/Secret.kicad_sym", "linked/Secret.kicad_sym", "models/Test.step"] {
    expect((try! LibraryFolders.read(readGrant, [bad], translators: translators)).first?["error"] != nil, "blocked library path " + bad)
}
fails("read-only grant", "Choose a library folder to save to") { try LibraryFolders.write(readGrant, "components/part.json", "{}") }
let grant = try! LibraryFolders.remember(work, purpose: "write")["grant"]!
try! LibraryFolders.write(grant, "components/part.json", "{}")
expect(fm.fileExists(atPath: work.appendingPathComponent("components/part.json").path), "explicit file save")
fails("only component files", "inside the components folder") { try LibraryFolders.write(grant, "library.json", "{}") }
let componentLink = work.appendingPathComponent("components/link.json"), victimSymbol = outside.appendingPathComponent("Secret.kicad_sym")
try! fm.createSymbolicLink(atPath: componentLink.path, withDestinationPath: victimSymbol.path)
try! LibraryFolders.write(grant, "components/link.json", "{}")
expect((try! String(contentsOf: victimSymbol, encoding: .utf8)) == "outside", "symlink target unchanged")
let modelsGrant = try! LibraryFolders.remember(modelFolder, purpose: "models")["grant"]!
expect((try! LibraryFolders.read(modelsGrant, ["Test.step"], translators: translators)).first?["data"] != nil, "STEP from chosen model folder")
LibraryFolders.forget(readGrant)
fails("removed grant", "Choose this library folder again") { _ = try LibraryFolders.list(readGrant, translators: translators) }
// A component may be 16 MB; library.json stays at 4 MB.
let large = "{\"d\":\"" + String(repeating: "x", count: 16 << 20 - 8) + "\"}"
try! LibraryFolders.write(grant, "components/large.json", large)
expect(Data(base64Encoded: (try! LibraryFolders.read(grant, ["components/large.json"], translators: translators))[0]["data"] ?? "")?.count == 16 << 20, "component of 16 MB")
fails("component over 16 MB", "inside the components folder") { try LibraryFolders.write(grant, "components/large.json", large + " ") }
try! Data(count: 4 << 20 + 1).write(to: work.appendingPathComponent("library.json"))
expect((try! LibraryFolders.read(grant, ["library.json"], translators: translators))[0]["error"]?.contains("too large") == true, "library.json over 4 MB")
// The personal library in the user's Documents folder.
let documents = HostFiles.documentsDirectory, personal = documents.appendingPathComponent("Waffle/Libraries/My library")
expect(try! LibraryFolders.personal(create: false) == nil && !fm.fileExists(atPath: documents.path), "asking for the personal library creates nothing")
let mask = umask(0o022)
let mine = try! LibraryFolders.personal(create: true)!
umask(mask)
expect(mine == ["grant": mine["grant"]!, "name": "My library", "root": ProjectWrites.canonical(personal).path], "personal library reply")
for url in [documents, personal.deletingLastPathComponent(), personal] {
    expect((try! fm.attributesOfItem(atPath: url.path))[.posixPermissions] as? Int == 0o755, "ordinary permissions of " + url.path)
}
expect(try! LibraryFolders.personal(create: false) == mine, "the personal library keeps its grant")
try! LibraryFolders.write(mine["grant"], "components/part.json", "{}")
expect(((try! LibraryFolders.list(mine["grant"], translators: translators))["entries"] as! [[String: Any]]).map { $0["path"] as? String } == ["components/part.json"], "the personal grant saves and lists")
LibraryFolders.forget(mine["grant"])
fails("removed personal grant", "Choose this library folder again") { _ = try LibraryFolders.list(mine["grant"], translators: translators) }
let libraries = personal.deletingLastPathComponent()
try! fm.removeItem(at: libraries)
try! Data("in the way".utf8).write(to: libraries)
for create in [false, true] { fails("file in the way", libraries.path + " is not a folder") { _ = try LibraryFolders.personal(create: create) } }
try! fm.removeItem(at: libraries)
try! fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: libraries.deletingLastPathComponent().path)
fails("no permission", "The folder " + libraries.path + " could not be created") { _ = try LibraryFolders.personal(create: true) }
try! fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: libraries.deletingLastPathComponent().path)

print("PASS")
"""


def swift_tests(tmp):
    if sys.platform != "darwin" or not shutil.which("xcrun"):
        print("macos: skipped (no xcrun)")
        return
    build = tmp / "swift"
    build.mkdir()
    (build / "main.swift").write_text(SWIFT_WORKER)
    binary = build / "host-state"
    subprocess.run(["xcrun", "swiftc", "-module-cache-path", str(build / "cache"),
                    str(NATIVE / "macos" / "ProjectWrites.swift"), str(NATIVE / "macos" / "HostState.swift"),
                    str(build / "main.swift"), "-o", str(binary)], check=True)
    for name in ("work", "outside"):
        (tmp / ("s-" + name)).mkdir()
    altium_fixture(tmp / "s-work", tmp / "s-outside")
    result = subprocess.run([str(binary), str(tmp / "s-work"), str(tmp / "s-outside"), str(tmp / "s-support"), str(tmp / "translators.json"), str(EXPORT_TYPES), str(IMPORT_TYPES), str(tmp / "s-documents")],
                            capture_output=True, text=True)
    assert result.returncode == 0 and "PASS" in result.stdout, result.stdout + result.stderr
    print("macos: selection filters, read-only imports, paths, recent list and libraries passed")


def main():
    with tempfile.TemporaryDirectory() as folder:
        tmp = Path(os.path.realpath(folder))
        translator_fixture(tmp / "translators.json")
        linux_tests(tmp)
        swift_tests(tmp)


if __name__ == "__main__":
    main()
