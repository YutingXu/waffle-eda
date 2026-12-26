#!/usr/bin/env python3
"""End the editor's web process in the real GTK app and use the restart it offers.

Run on an isolated X display with xdotool and a session bus:
    dbus-run-session -- xvfb-run -a -s '-screen 0 1380x860x24' python3 native/tests/linux-harness/restart.py [SHOTS]
The web process is killed as a crash would end it, or runs an endless loop. The dialogs are read and
clicked with real X input. SHOTS, when given, is an existing folder for screenshots.
"""
import gc
import importlib.util
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import threading
import time
import traceback

from package import Gdk, GLib, Gtk, Probe, wait_for, xdo

FIRST = ("The editor closed unexpectedly.", "Restart the editor to review your autosaved work.")
AGAIN = ("The editor closed unexpectedly again.", "Open Waffle again and choose File › Recover to see autosaved work. "
         "Help › Troubleshooting › Crash diagnostics… shows the failure history.")
HUNG = ("The editor is not responding.", "It may be busy with a long task. Wait for it, or restart the editor: Waffle then "
        "offers your autosaved work, and nothing is written to your files without asking.")


def project(folder):
    folder.mkdir()
    for name, rows in {
        folder.name + ".waffle": [
            {"kind": "project", "formatVersion": "2.0", "id": folder.name, "name": folder.name, "entryDocument": "sheet"},
            {"kind": "document", "id": "board", "docKind": "pcb", "name": "Board", "path": "Board.wpcb"},
            {"kind": "document", "id": "sheet", "docKind": "schematic", "name": "Power", "path": "Power.wsch"}],
        "Board.wpcb": [{"kind": "pcb", "formatVersion": "2.0", "id": "board"}],
        "Power.wsch": [{"kind": "schematic", "formatVersion": "2.0", "id": "sheet"},
                       {"kind": "netlabel", "id": "label", "at": [20320000, 20320000], "text": "SAVED"}],
    }.items():
        (folder / name).write_text("".join(json.dumps(row, separators=(",", ":")) + "\n" for row in rows))


def web_processes():
    found = {}
    for entry in Path("/proc").iterdir():
        try:
            stat = (entry / "stat").read_text() if entry.name.isdigit() else ""
        except OSError:
            continue
        name, _, rest = stat.partition(") ")
        fields = rest.split()
        if "(WebKitWebProces" in name and fields[0] != "Z":
            found[int(entry.name)] = int(fields[11]) + int(fields[12])
    return found


class RestartProbe(Probe):
    shots = None

    def shot(self, name):
        if not self.shots:
            return
        time.sleep(0.4)

        def save():
            root = Gdk.get_default_root_window()
            Gdk.pixbuf_get_from_window(root, 0, 0, root.get_width(), root.get_height()).savev(str(self.shots / (name + ".png")), "png", [], [])
        self.on_gtk(save)

    def process(self, window):
        """The web process that runs this window's page: the one a busy script keeps busy."""
        def busiest():
            before = web_processes()
            self.js(window, "const end = performance.now() + 500; while (performance.now() < end); return true;")
            spent = sorted(((ticks - before.get(pid, ticks), pid) for pid, ticks in web_processes().items()), reverse=True)
            return spent[0][1] if spent[0][0] >= 45 and all(ticks < 20 for ticks, _ in spent[1:]) else None
        return wait_for("the web process of this window", busiest)

    def kill(self, window):
        os.kill(self.process(window), signal.SIGKILL)

    def message(self, window, words, labels):
        dialog = self.dialog(window, Gtk.MessageDialog)
        assert self.on_gtk(lambda: (dialog.get_property("text"), dialog.get_property("secondary-text"))) == words
        shown = self.on_gtk(lambda: [b.get_label() for b in dialog.get_action_area().get_children()])
        assert sorted(shown) == sorted(labels), shown
        return dialog

    def ready(self, name, but=()):
        def found():
            return next((w for w in self.on_gtk(self.editors) if w not in but and self.loaded(w) and self.js(w,
                "return globalThis.WaffleNavHost?.folderProject?.()?.manifestPath === " + json.dumps(name + ".waffle") + ";")), None)
        return wait_for(name + " to open", found, 40)

    def loaded(self, window):
        return self.on_gtk(lambda: window.get_mapped() and window.get_child().get_uri() and not window.get_child().is_loading())

    def answers(self, window, script):
        """False while the page that would answer is ending or loading."""
        try:
            return self.loaded(window) and self.js(window, script)
        except GLib.GError:
            return False

    def value(self, window, expression, label):
        self.begin(window, expression)
        result = self.result(window, label, 20)
        assert "error" not in result, result
        return result["value"]

    def grant(self, window):
        return self.js(window, "return WaffleHost.folderGitGrant;")

    def draft(self, window, text):
        """An unsaved edit in the private draft."""
        self.js(window, "const h = WaffleNavHost, label = h.doc().items.find(i => i.id === 'label');"
                "h.edit(() => { label.text = " + json.dumps(text) + "; }, 'Restart probe', [label]); return true;")
        assert self.value(window, "(async () => { const s = WaffleNavHost.folderProject(); await s.flushDrafts();"
                          "return s.dirty && s.draftMetrics().writes > 0 && !s.draftMetrics().pending; })()", "private draft")

    def offered(self, window):
        wait_for("the private draft offer", lambda: self.js(window, "return [...document.querySelectorAll('dialog[open]')]"
                 ".some(d => d.querySelector('h2')?.textContent === 'Recover private draft');"), 30)

    def restore(self, window, text):
        self.offered(window)
        self.page_button(window, "Restore draft")
        wait_for("the restored edit", lambda: self.js(window, "return WaffleNavHost.isDirty() && "
                 "WaffleNavHost.doc().items.find(i => i.id === 'label')?.text === " + json.dumps(text) + ";"))

    def save(self, window, name, text):
        """Also retires the restored draft, which the page keeps until then."""
        assert self.value(window, "WaffleNavHost.saveAll()", "Save All") is not False
        wait_for("the edit in the file", lambda: text.encode() in (self.work / name / "Power.wsch").read_bytes())

    def open_next(self, window, path, name):
        known = self.on_gtk(self.editors)
        self.js(window, "return window.dispatchEvent(new CustomEvent('atrium-command',{detail:'open'}));")
        self.choose_file(window, path)
        return self.ready(name, known)

    def files(self, name):
        return {str(p): p.read_bytes() for p in sorted((self.work / name).rglob("*")) if p.is_file() and ".waffle/" not in str(p) and p.suffix != ".waffle-lock"}

    def edit_locks(self, name):
        return [json.loads(p.read_bytes())["data"]["started"] for p in (self.work / name).glob("*.d-*.waffle-lock")]

    def crash_and_restart(self, window):
        self.draft(window, "UNSAVED")
        saved, old = self.files("Alpha"), self.grant(window)
        locks = wait_for("the lock on the edited sheet", lambda: self.edit_locks("Alpha"))
        self.js(window, "WaffleHost.open(['.waffle']); return true;")
        chooser = self.dialog(window, Gtk.FileChooserDialog)
        self.kill(window)
        dialog = self.message(window, FIRST, ["Close Window", "Restart Editor"])
        wait_for("the lost page's file dialog to close", lambda: self.on_gtk(lambda: chooser not in Gtk.Window.list_toplevels()))
        root = self.host.folder_project.RootFolder
        wait_for("the folder and its edit lock to be let go", lambda: not self.edit_locks("Alpha") and not
                 [r for r in gc.get_objects() if isinstance(r, root) and r.fd is not None])
        self.shot("1-first-crash")
        self.focus(dialog)
        xdo("key", "Escape")
        time.sleep(0.5)
        assert self.on_gtk(dialog.get_visible), "Escape chooses neither"
        self.answer(dialog, Gtk.ResponseType.ACCEPT, "Restart Editor")
        assert self.ready("Alpha") is window
        session, base = self.js(window, "return [window.__waffleRendererRestart?.session, window.__waffleBridgeRequestBase];")
        assert session and base == 1 << 32, "the page must know that it is a restart, and number its requests apart"
        self.offered(window)
        self.shot("2-draft-offered")
        assert self.grant(window) not in (None, old), "the new page needs a grant of its own"
        assert self.files("Alpha") == saved
        assert not set(locks) & set(self.edit_locks("Alpha")), "the lost page's edit lock must be released"
        self.restore(window, "UNSAVED")
        assert self.files("Alpha") == saved and len(self.on_gtk(self.editors)) == 1
        print("PASS a crash offers a restart, which reopens the project and offers its draft; the files are untouched", flush=True)
        self.save(window, "Alpha", "UNSAVED")
        assert self.on_gtk(window.get_title) == "Waffle"
        print("PASS the restarted editor saves", flush=True)

    def crash_in_two_windows(self, window):
        """Two questions at once, one in place of a close question. The older one can be answered first."""
        second = self.open_next(window, self.work / "Beta/Beta.waffle", "Beta")
        self.draft(second, "BETA")
        self.draft(window, "LATER")
        saved = self.files("Alpha")
        pids = [self.process(window), self.process(second)]
        assert pids[0] != pids[1]
        self.on_gtk(second.close)
        closing = self.dialog(second, Gtk.MessageDialog)
        os.kill(pids[1], signal.SIGKILL)
        wait_for("the lost page's close question to go", lambda: self.on_gtk(lambda: closing not in Gtk.Window.list_toplevels()))
        first = self.message(second, FIRST, ["Close Window", "Restart Editor"])
        os.kill(pids[0], signal.SIGKILL)
        again = self.message(window, AGAIN, ["Close Window"])
        self.shot("3-second-crash")
        self.answer(first, Gtk.ResponseType.ACCEPT, "Restart Editor")
        self.answer(again, Gtk.ResponseType.CLOSE, "Close Window")
        wait_for("the window to close", lambda: window not in self.on_gtk(self.editors))
        self.restore(self.ready("Beta"), "BETA")
        assert self.files("Alpha") == saved
        print("PASS a second crash only closes its window; the other window restarts on its own", flush=True)
        reopened = self.open_next(second, self.work / "Alpha/Alpha.waffle", "Alpha")
        self.restore(reopened, "LATER")
        print("PASS the draft of the closed window is still offered", flush=True)
        return second, reopened

    def crash_while_opening(self, window, name, asked=False):
        """The page ends before, or just after, it has asked for the project named when its window opened."""
        known, before = self.on_gtk(self.editors), web_processes()
        self.js(window, "return window.dispatchEvent(new CustomEvent('atrium-command',{detail:'open'}));")
        self.choose_file(window, self.work / name / (name + ".waffle"))
        routes = self.host.ProjectOpen
        opened, end = routes.open, lambda: os.kill(next(p for p in web_processes() if p not in before), signal.SIGKILL)

        def last_words(route, paths):
            routes.open = opened
            files = opened(route, paths)
            end()
            return files
        if asked:
            routes.open = last_words
        fresh = wait_for("a new window", lambda: next((w for w in self.on_gtk(self.editors) if w not in known), None))
        if not asked:
            wait_for("its web process", lambda: web_processes().keys() - before.keys())
            end()
        self.answer(self.message(fresh, FIRST, ["Close Window", "Restart Editor"]), Gtk.ResponseType.ACCEPT, "Restart Editor")
        assert self.ready(name, known) is fresh
        print("PASS a crash " + ("after" if asked else "before") + " the page asks for its project restarts and opens the chosen project", flush=True)
        return fresh

    def crash_while_saving(self, window):
        """The save the lost page began ends whole before the restarted page reads the folder."""
        folder = self.host.folder_project.RootFolder
        publish, started = folder._publish, threading.Event()   # the project is locked here

        def slow(*args, **options):
            started.set()
            time.sleep(8)
            return publish(*args, **options)
        folder._publish = slow
        try:
            self.js(window, "const h = WaffleNavHost, label = h.doc().items.find(i => i.id === 'label');"
                    "h.edit(() => { label.text = 'SAVING'; }, 'Restart probe', [label]); return true;")
            pid = self.process(window)
            self.begin(window, "WaffleNavHost.saveAll()")
            assert started.wait(15)
            os.kill(pid, signal.SIGKILL)
            dialog = self.message(window, FIRST, ["Close Window", "Restart Editor"])
            assert self.on_gtk(lambda: dialog.response(Gtk.ResponseType.ACCEPT) or window.get_title()) == "Waffle", "nothing is unsaved yet"
            assert b"SAVING" not in (self.work / "Gamma/Power.wsch").read_bytes(), "the save must still be running"
            says = "return document.getElementById('status')?.textContent;"
            wait_for("the reason for the wait", lambda: self.answers(window, says) == "Waiting for the last save to finish.")
            assert b"SAVING" not in (self.work / "Gamma/Power.wsch").read_bytes(), "said while the save runs"
            while b"SAVING" not in (self.work / "Gamma/Power.wsch").read_bytes():
                asked = time.monotonic()
                self.on_gtk(window.get_title)
                assert time.monotonic() - asked < 1, "the wait for the save must not hold the windows"
                time.sleep(0.05)
            window = self.ready("Gamma")
        finally:
            folder._publish = publish
        wait_for("the saved edit in the restarted editor", lambda: self.js(window,
                 "return WaffleNavHost.doc()?.items.find(i => i.id === 'label')?.text === 'SAVING';"))
        assert "Waiting" not in self.js(window, says)
        assert b"SAVING" in (self.work / "Gamma/Power.wsch").read_bytes()
        assert self.value(window, "WaffleHost.folderStatus({grant:WaffleHost.folderGitGrant})", "folder status")["state"] == "settled"
        print("PASS a save under way ends whole before the restarted editor reads the folder", flush=True)

    def hang(self, window, text):
        self.draft(window, text)
        self.focus(window)
        self.js(window, "setTimeout(() => { for (;;); }, 200); return true;")
        time.sleep(0.6)
        xdo("key", "Shift_L")  # WebKit times its answer to an input event
        return self.not_responding(window)

    def not_responding(self, window):
        return wait_for("the not-responding dialog", lambda: self.on_gtk(lambda: next((w for w in Gtk.Window.list_toplevels()
                        if isinstance(w, Gtk.MessageDialog) and w.get_visible() and w.get_transient_for() is window), None)), 40)

    def hang_and_restart(self, window):
        self.save(window, "Beta", "BETA")
        for turn in (1, 2):  # the user may restart a hung page more than once
            self.hang(window, "HUNG " + str(turn))
            dialog = self.message(window, HUNG, ["Restart Editor", "Wait"])
            self.shot("4-not-responding-" + str(turn))
            if turn == 1:
                self.answer(dialog, Gtk.ResponseType.CANCEL, "Wait")
                dialog = self.not_responding(window)
            self.answer(dialog, Gtk.ResponseType.ACCEPT, "Restart Editor")
            self.restore(self.ready("Beta"), "HUNG " + str(turn))
            self.save(window, "Beta", "HUNG " + str(turn))
            assert self.on_gtk(lambda: not [w for w in Gtk.Window.list_toplevels() if isinstance(w, Gtk.MessageDialog) and w.get_visible()])
        print("PASS Restart Editor ends a page that hangs, with no second question, and works again; Wait asks again", flush=True)

    def detached_windows(self, window):
        """The hidden window that writes the project ends: it shows itself, restarts without a question and its other window follows it."""
        known = self.on_gtk(self.editors)
        self.value(window, """(async () => {
            WafflePrefs.set('butter.windows', true);
            const editor = await WaffleLazy.need('WaffleButterEditor');
            await WaffleLazy.need('WaffleProjectWindowClient');
            const tab = WaffleNavHost.documentRefs().find(row => row.kind === 'pcb').id;
            await editor.apply('butter.windows.move-tab-to-new-window', {tab});
            return true;
        })()""", "a detached window")
        mirror = "return globalThis.WaffleProjectWindowClient?.isMirror() && WaffleNavHost.currentId() === 'board';"
        other = wait_for("the detached window", lambda: next((w for w in self.on_gtk(self.editors) if w not in known
                         and self.loaded(w) and self.js(w, mirror)), None), 30)
        self.draft(window, "SHARED")
        old, pid = self.grant(window), self.process(window)
        self.on_gtk(window.close)
        assert not self.on_gtk(window.get_visible), "the writer is only hidden while its other window is open"
        os.kill(pid, signal.SIGKILL)
        wait_for("a restart without a question", lambda: self.answers(window, "return !!globalThis.WaffleHost?.folderGitGrant && WaffleHost.folderGitGrant !== " + json.dumps(old) + ";"), 40)
        self.restore(window, "SHARED")
        wait_for("the detached window to work again", lambda: self.js(other, "return WaffleProjectWindowClient.status?.().writer !== 'unavailable'"
                 " && WaffleProjectWindowClient.isMirror();"), 30)
        self.begin(other, "WaffleHost.workspaceWindow({operation:'snapshot', value:{document:'board'}}).then(p => p.document)")
        answer = self.result(other, "the writer's answer to its other window", 20)
        assert answer == {"value": "board"}, answer
        killed = time.time() * 1000
        self.kill(other)
        wait_for("the detached page to restart in place", lambda: self.answers(other, "return performance.timeOrigin > " +
                 str(killed) + ";") and self.answers(other, mirror), 40)
        assert other in self.on_gtk(self.editors) and window in self.on_gtk(self.editors)
        print("PASS the windows of one project restart without a question and find each other", flush=True)

    def run(self):
        try:
            window = self.ready("Alpha")
            self.crash_and_restart(window)
            beta, _ = self.crash_in_two_windows(window)
            delta = self.crash_while_opening(beta, "Delta")
            self.on_gtk(delta.destroy)
            self.on_gtk(self.crash_while_opening(beta, "Zeta", asked=True).destroy)
            self.hang_and_restart(beta)
            self.crash_while_saving(self.open_next(beta, self.work / "Gamma/Gamma.waffle", "Gamma"))
            self.detached_windows(self.open_next(beta, self.work / "Epsilon/Epsilon.waffle", "Epsilon"))
            assert not self.callback_errors, "a GTK callback failed"
            self.ok = True
        except Exception:
            traceback.print_exc()
            self.shot("failed")
        finally:
            self.on_gtk(lambda: [w.destroy() for w in self.editors()])


def main():
    root = Path(__file__).resolve().parents[3]
    spec = importlib.util.spec_from_file_location("restart_host", root / "native/linux/waffle.py")
    host = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(host)
    with tempfile.TemporaryDirectory(prefix="waffle-restart-") as scratch:
        work = Path(scratch).resolve()
        for name in ("HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"):
            private = work / name.lower()
            private.mkdir()
            os.environ[name] = str(private)
        for name in ("Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"):
            project(work / name)
        probe = RestartProbe(work, host)
        probe.shots = Path(sys.argv[1]).resolve(strict=True) if len(sys.argv) > 1 else None
        sys.excepthook = probe.callback_failed
        driver = threading.Thread(target=probe.run, daemon=True)
        GLib.idle_add(lambda: driver.start() or False)
        sys.argv = ["waffle", str(work / "Alpha/Alpha.waffle")]
        status = host.main()
        driver.join(10)
        print("RESULT", "ok" if probe.ok else "failed", flush=True)
        return 0 if status == 0 and probe.ok and not probe.callback_errors else 1


if __name__ == "__main__":
    raise SystemExit(main())
