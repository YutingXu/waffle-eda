#!/usr/bin/env python3
"""The mouse's thumb buttons step the view history in the real Linux host, and never press the page.

WebKitGTK reports X buttons 8 and 9 to a page as button 0, so the host takes them. Run as an unprivileged
user on an X display with xdotool:
    xvfb-run -a -s '-screen 0 1380x860x24' python3 native/tests/linux-harness/thumb-buttons.py
"""

import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import traceback

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "native/linux"))
import waffle  # noqa: E402
from package import GLib, Probe, wait_for, xdo  # noqa: E402

BACK, FORWARD = 8, 9
OBSERVE = """
  window.__presses = [];
  for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "auxclick"])
    window.addEventListener(type, e => { if (e.isTrusted) __presses.push(type + " " + e.button); }, true);
"""


class ThumbButtons(Probe):
    def state(self, window):
        return self.js(window, "return [WaffleNavHost.view().camera().cx, WaffleNavHost.doc().items.length, __presses];")

    def steps(self, window, button, expected, label):
        xdo("click", button)
        wait_for(label, lambda: abs(self.state(window)[0] - expected) < 1e-6, timeout=5)
        assert self.state(window)[2] == [], f"{label}: the page was pressed: {self.state(window)[2]}"
        print("PASS " + label, flush=True)

    def nothing(self, window, button, label):
        before = self.state(window)
        xdo("click", button)
        time.sleep(.4)
        assert self.state(window) == before, f"{label}: {before} became {self.state(window)}"
        print("PASS " + label, flush=True)

    def tool_window(self, window):
        """A torn-off tool has a page of its own, where a press would reach the control under the pointer."""
        spec = '{operation: "authorize", panelId: "thumb-test", targetName: "thumb-test", bounds: {x: 300, y: 200, w: 400, h: 300}}'
        self.begin(window, "WaffleHost.toolWindow(" + spec + ").then(() => {"
                   'const w = window.__child = window.open("about:blank", "thumb-test");' +
                   OBSERVE.replace("window.", "w.").replace("__presses.push", "w.__presses.push") + "return true; })")
        assert self.result(window, "tool window").get("value"), "the tool window did not open"
        child = wait_for("tool window", lambda: self.on_gtk(lambda: next(
            (w for w in self.editors() if w != window and w.get_mapped()), None)))
        xdo("mousemove", "--window", self.focus(child), 200, 150)
        xdo("click", BACK, "click", FORWARD, "click", 1)
        wait_for("a left press in the tool window", lambda: "click 0" in self.js(window, "return __child.__presses;"))
        pressed = self.js(window, "return __child.__presses;")
        assert pressed == ["pointerdown 0", "mousedown 0", "pointerup 0", "mouseup 0", "click 0"], pressed
        print("PASS a thumb button does not press a tool window", flush=True)

    def check(self):
        window = wait_for("editor window", lambda: next(iter(self.on_gtk(self.editors)), None))
        wait_for("Start Page", lambda: self.js(window, 'return !!document.querySelector("dialog.sp-dialog[open]");'))
        self.js(window, 'document.querySelector("[data-start-action=demo]").click(); return true;')
        wait_for("starter PCB", lambda: self.js(
            window, 'return WaffleNavHost.doc()?.kind === "pcb" && !document.querySelector("dialog:modal");'))
        self.begin(window, 'WaffleLazy.need("WaffleCamera").then(() => true)')
        self.result(window, "camera module")
        self.js(window, OBSERVE + 'WaffleCamera.setPref("camera.animate", false); return true;')

        def resting():
            before = self.state(window)
            time.sleep(.6)  # the camera notes a view once it has rested for 450 ms
            return self.state(window) == before
        wait_for("the opened board to rest", resting)
        near, far, x, y = self.js(window, """
          const h = WaffleNavHost, v = h.view(), r = h.canvas().getBoundingClientRect();
          const near = v.camera(); WaffleCamera.settle(); v.restoreCamera({...near, cx: near.cx + 900 / near.scale}); h.redraw(); WaffleCamera.settle();
          return [near.cx, v.camera().cx, r.left + r.width * .45, r.top + r.height * .5];
        """)
        self.focus(window)
        xdo("mousemove", round(x), round(y))
        self.steps(window, BACK, near, "the back button shows the previous view")
        self.steps(window, FORWARD, far, "the forward button shows the next view")

        self.js(window, 'window.dispatchEvent(new CustomEvent("atrium-command", {detail: "about"})); return true;')
        wait_for("modal dialog", lambda: self.js(window, 'return !!document.querySelector("dialog:modal");'))
        self.nothing(window, BACK, "a thumb button does nothing under a modal dialog")
        xdo("key", "Escape")
        wait_for("dialog to close", lambda: self.js(window, 'return !document.querySelector("dialog:modal");'))

        xdo("mousedown", 1)
        wait_for("held left button", lambda: self.state(window)[2])
        self.nothing(window, BACK, "a thumb button does nothing while the left one is down")
        xdo("mouseup", 1)

        self.js(window, 'WaffleNavHost.setTool("via"); return true;')
        items = self.state(window)[1]
        self.nothing(window, 10, "another extra button places nothing with the via tool")
        self.js(window, "__presses.length = 0; return true;")
        self.steps(window, BACK, near, "the back button works with the via tool")
        self.steps(window, FORWARD, far, "the forward button works with the via tool")
        assert self.state(window)[1] == items, "a thumb button placed a via"
        xdo("click", 1)
        wait_for("a via under a left click", lambda: self.state(window)[1] == items + 1)
        print("PASS only the left button places a via", flush=True)

        # Not a mouse matter, but this is the suite that drives the real host: without a compositor WebKitGTK ends
        # the app at a view transition.
        self.js(window, 'WaffleTheme.set({preset: "light", motion: "full"}); return true;')
        wait_for("the light theme", lambda: self.js(window, """
          const root = document.documentElement;
          return root.dataset.theme === "light" && !root.hasAttribute("data-theme-fading");"""))
        print("PASS the host outlives a theme change", flush=True)
        self.tool_window(window)

    def run(self):
        try:
            self.check()
            self.ok = True
        except Exception:
            traceback.print_exc()
        finally:
            GLib.idle_add(self.dismiss_dialogs)


def main():
    with tempfile.TemporaryDirectory(prefix="waffle-thumb-") as folder:
        for key in ("HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"):
            os.environ[key] = str(Path(folder) / key.lower())
            os.mkdir(os.environ[key])
        probe = ThumbButtons(Path(folder), waffle)
        sys.excepthook = probe.callback_failed
        driver = threading.Thread(target=probe.run, daemon=True)
        GLib.idle_add(lambda: driver.start() or False)
        sys.argv = ["waffle"]
        code = waffle.main()
        driver.join(10)
    return 0 if code == 0 and probe.ok and not probe.callback_errors else 1


if __name__ == "__main__":
    sys.exit(main())
