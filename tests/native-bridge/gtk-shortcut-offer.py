#!/usr/bin/env python3
"""The Linux host offers Ctrl+Shift+O to the page before it opens Open Recent. Runs without a display server."""

import json
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "native/linux"))
from waffle import editor_shortcuts

FIELDS = {"key": "O", "code": "KeyO", "ctrlKey": True, "shiftKey": True}
PAGE = """const sent = [], uses = process.argv[2] === "uses";
globalThis.KeyboardEvent = class { constructor(type, init) { Object.assign(this, init, {type}); } };
globalThis.document = {activeElement: {dispatchEvent(e) { sent.push(e); return !uses; }}};
console.log(JSON.stringify([(0, eval)(process.argv[1]), sent]));"""


class ScriptError(Exception):
    pass


class Key:
    def __init__(self, keyval):
        self.keyval = keyval

    def copy(self):
        return Key(self.keyval)


class Editor:
    """Holds each script until the test answers it, as WebKit answers after the key handler has returned."""
    def __init__(self):
        self.asked = []

    def run_javascript(self, script, _cancellable, done, _data):
        self.asked.append((script, done))

    def answer(self, used):
        self.asked.pop(0)[1](self, used)

    def run_javascript_finish(self, used):
        if used is None:
            raise ScriptError
        self.used = used
        return self

    def get_js_value(self):
        return self

    def to_boolean(self):
        return self.used


def check():
    editor, opened, window = Editor(), [], {"open": True}
    offer, released = editor_shortcuts(editor, lambda: window["open"], ScriptError)
    press = lambda: offer(Key(79), FIELDS, lambda key: opened.append(key.keyval))

    press()
    script = editor.asked[0][0]
    for page, used in (("uses", True), ("ignores", False)):
        out = subprocess.run(["node", "-e", PAGE, script, page], capture_output=True, text=True, check=True)
        answer, sent = json.loads(out.stdout)
        assert answer is used, "the script tells whether the page used the key"
        assert sent == [{**FIELDS, "repeat": False, "bubbles": True, "cancelable": True, "type": "keydown"}], sent
    editor.answer(True)
    released(None, None)
    assert opened == [], "a key that the page used opens nothing"

    press()
    assert opened == [], "nothing opens before the page has answered"
    editor.answer(False)
    assert opened == [79], "an unused key opens the menu"

    released(None, None)
    press()
    press()
    assert '"repeat": false' in editor.asked[0][0] and '"repeat": true' in editor.asked[1][0], "a held key says so to the page"
    editor.answer(False)
    editor.answer(False)
    assert opened == [79, 79], "a held key opens the menu once"

    released(None, None)
    press()
    editor.answer(None)
    assert opened == [79, 79, 79], "a page that cannot answer does not take the menu away"

    released(None, None)
    press()
    window["open"] = False
    editor.answer(False)
    assert len(opened) == 3, "nothing opens for a window that was closed meanwhile"
    print("GTK shortcut offer passed: used, unused, held, failed page and closed window")


if __name__ == "__main__":
    check()
