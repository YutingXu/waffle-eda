#!/usr/bin/env python3
"""UI library guard (docs/ui-library.md). Run: python3 -B tests/maintenance/ui-library-lint.py [--update]

Fails when feature code adds an ad hoc control instead of using the library in app/ui/:
  face      a feature stylesheet paints a control's face (background, border, radius or shadow on
            button, select, input, summary, [role=button] or a class named like a control: *-btn,
            *-button, *-close, *-chip, *-badge, *-pill, *-tag, *-toggle, *-switch, *-segment, *-tab);
  elevation a drop shadow that is not --elev-1/2/3 (inset rings and focus shadows are fine);
  cursor    cursor:pointer or grab/grabbing on anything except a link (a[href], role=link, *-link);
  capitals  a feature stylesheet writes a text in capitals (text-transform uppercase or capitalize): a label is sentence
            case as it is written, and a name a person typed stays as typed (docs/ui-library.md › Words);
  select    a select opts out of WaffleSelectPopup ([data-native-select]) or a stylesheet restyles
            a select's appearance;
  listbox   a script builds its own option list or dropdown (role "listbox") outside shell/ui/select-popup.js.
            The library contract passes: the listbox element is a .ui-list (with .ui-row options) or a
            .ui-select-list (with .ui-select-option rows), created within the three lines before the role;
  raw-css   a script assigns a face (background, border, borderRadius, boxShadow) through .style, or sets one
            with .style.setProperty. A data colour (a net, layer, theme or authored colour) sets the --swatch
            custom property instead, and the stylesheet paints var(--swatch) (docs/ui-library.md › Data colours).
  menu      a script or index.html marks a button as opening a menu (aria-haspopup "menu" or "true") but does not
            open it through the shared menu helpers, WaffleContextMenu.dropdown or WaffleNavCommon.actionMenu
            (or, in index.html, a menu bar summary, a submenu trigger, the Projects menu buttons or an
            Active Bar tool group, and a script line that gives an Active Bar tool group, .has-flyout, its
            flyout state back). The helpers make every menu button toggle: a second press closes the menu
            and it stays closed, in WebKit too (tests/editor/browser-menu-toggle.js). MENU_OK lists the few
            surfaces with their own reviewed menu, with the reason;
  titlebar  a stylesheet pins a fixed surface to the top of the window (top, inset, inset-block or
            inset-block-start at 0, at a small length under the 28-32 px macOS caption, or at a
            var() that falls back to one) without the window safe area: --window-safe-top,
            --dialog-safe-top, --window-caption-height or the .ui-fullwindow library part. The
            macOS window controls sit there (docs/ui-library.md, Window safe area). The few surfaces
            that are fine are listed in TITLEBAR_OK below with the reason; the list cannot go stale.
            tests/editor/browser-titlebar-safe-area.cjs checks the same at runtime.
  hover     an app stylesheet changes a border on hover or gives hover feedback a duration other
            than --motion-instant, including transitions on the corresponding resting rule.
  dialog    a script builds its own <dialog> (el("dialog"), createElement("dialog")), index.html declares one,
            or the Library package opens one with its own ui.dialog, instead of opening it through
            WaffleShell.dialog (shell/ui/dialog.js, docs/ui-library.md › Dialogs).
  danger    a script paints a button red (variant "danger", or WaffleShell.confirm's danger:true) for something that can
            be undone. DANGER_OK lists each file's red buttons with what they lose for good.
            It cannot see the reverse, a final removal that does not ask: that takes a reader (docs/ui-library.md › Buttons);
  focus     a dialog puts the focus on its dismiss button beside a primary. WaffleShell.dialog refuses that when it opens, so
            the button that asks does nothing. The focus is the dialog's own; a yes/no question is WaffleShell.confirm;
  system    a script opens the system's own box: confirm, alert or prompt of the window. Ask with WaffleShell.confirm,
            and for a name with K.nameRow or WaffleEditorFiles.promptValue;
  time      a script formats a date or time of its own. WaffleNavCommon.when writes both forms, short and full. TIME_OK
            lists the few that are not a moment told to the user;
  palette   a script draws from a list of colours of its own. A layer's colour is WafflePCBAppearance.color, a net class's
            WaffleNetsPanel.classColours. PALETTE_OK lists what else has colours of its own;
Each existing site is listed once in tests/maintenance/ui-library-legacy.json. A listed entry that no longer
matches fails too, so the list only shrinks: delete the entry when the site moves to the library.
Its "settled" map labels the entries the user kept as settled exceptions (docs/ui-library.md › Settled
faces); each label must name a listed entry.
--update rewrites the list from the current tree (only for a reviewed, deliberate exception).
"""
import json
import re
import runpy
import subprocess
import sys
from html.parser import HTMLParser
from pathlib import Path
from css_style_lint import CSS_STRING, NUMBER, VAR_REF, declarations

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "app"
LEGACY = ROOT / "tests/maintenance/ui-library-legacy.json"
DATASHEET_BUNDLE = "app/datasheet-worker-source.js"
# The library itself, theme token blocks and generated or vendored sources.
LIBRARY = ("shell", "ui")
SKIP_FILES = {"theme.css", "worker-source.js", "engine-core.js", "engine-mvp.js", "engine-simd128.js"}
CONTROL_CLASS = re.compile(r"\.[\w-]+-(?:btn|button|close|chip|badge|pill|tag|toggle|switch|segment|tab)s?(?![\w-])")
CONTROL_ELEMENT = re.compile(r"(?:^|[\s>+~(,])(?:button|select|summary|input(?:\[type=(?:button|submit|reset)\])?)(?![\w-])|\[role=button\]")
FACE = re.compile(r"^(?:background(?:-color|-image)?|border(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?(?:-(?:color|style|width))?|border-radius|box-shadow)$")
# A face painted from a data colour: var(--swatch) or var(--swatch-<edge>), with an optional border width and style.
SWATCH = re.compile(r"^(?:[\d.]+px\s+solid\s+)?var\(--swatch(?:-[\w-]+)?(?:\s*,(?:[^()]|\([^()]*\))*)?\)(?:\s*!important)?$")
SCRIPT_FACE = re.compile(r"""\.style\.(background(?:Color)?|border(?:Color|Radius)?|boxShadow)\s*=(?!=)|\.style\.setProperty\(\s*["'](background|border|box-shadow)""")
INVISIBLE = re.compile(r"^(?:none|0|0px|transparent|inherit|initial|unset|revert|currentcolor|0 0 0 0 transparent)(?:\s*!important)?$", re.I)


def css_rules(text):
    """(selector, [(prop, value)], line) for every style rule, through @media and @supports blocks."""
    text = re.sub(r"/\*.*?\*/", lambda m: "\n" * m.group(0).count("\n"), text, flags=re.S)
    out, stack, start, i = [], [], 0, 0
    while i < len(text):
        c = text[i]
        if c == "{":
            stack.append((text[start:i].strip(), text.count("\n", 0, i) + 1))
            start = i + 1
        elif c == "}":
            body = text[start:i]
            if stack:
                sel, line = stack.pop()
                if not sel.startswith("@") and ":" in body:
                    decls = []
                    for d in body.split(";"):
                        if ":" in d:
                            p, v = d.split(":", 1)
                            decls.append((p.strip().lower(), v.strip()))
                    if not re.search(r"\{", body):
                        out.append((sel, decls, line))
            start = i + 1
        elif c == ";" and not stack:
            start = i + 1
        i += 1
    return out


# Fixed surfaces at the top of the window that are fine, and why. (file, selector) -> reason.
# Menu buttons that open a menu of their own, reviewed: file -> reason.
MENU_OK = {
    "app/shell/palette-search/palette-view.js": "the command palette's Actions button switches the palette's own list to its actions view (Mod+K) and back",
}
# Red means that it cannot be undone (docs/ui-library.md › Buttons): file -> what each red button loses for good.
DANGER_OK = {
    "app/packages/ai-assistant/agent-access-ui.js": ["the request log", "a provider key"],
    "app/packages/ai-assistant/ai-ui.js": ["a saved agent thread"],
    "app/packages/collab-ui/collab-presence.js": ["the objects set aside in a session"],
    "app/packages/drawings/drawing-titleblock-ui.js": ["a saved drawing template"],
    "app/packages/fab-outputs/fab-profiles-ui.js": ["a saved fab profile"],
    "app/packages/bom/bom-optimiser.js": ["a supplier key"],
    "app/packages/editor-tools/clip-history.js": ["a pinned clip", "the clipboard history"],
    "app/packages/library/library-panel-ui.js": ["unsaved changes to a library", "a library no file holds"],
    "app/packages/macros/macros-ui.js": ["a macro of the workspace"],
    "app/packages/pcb-routing/route-habits.js": ["learned routing habits"],
    "app/packages/pcb-stackup/stackup-ui.js": ["unapplied layer stack changes"],
    "app/packages/pcb-stackup/viastack-ui.js": ["unapplied template changes"],
    "app/packages/schematic-authoring/parameter-manager.js": ["staged parameter changes"],
    "app/packages/schematic-authoring/sch-templates.js": ["a saved sheet template"],
    "app/shell/commands-keymap/keymap-editor.js": ["custom shortcuts"],
    "app/shell/commands-keymap/keymap.js": ["custom shortcuts"],
    "app/shell/extension-host/extensions.js": ["an extension's stored data"],
    "app/shell/prefs-theme-i18n/adaptive-prefs.js": ["timing data", "all learned data"],
    "app/shell/prefs-theme-i18n/prefs-controls.js": ["a page's settings"],
    "app/shell/prefs-theme-i18n/prefs-storage.js": ["every setting"],
    "app/shell/prefs-theme-i18n/theme-picker.js": ["a theme of the user's own"],
    "app/shell/project-io-staging/external-tools.js": ["an external tool's path and approved commands"],
    "app/shell/project-io-staging/folder-project-ui.js": ["a document whose file is gone"],
    "app/shell/project-io-staging/foreign-draft-ui.js": ["the only copy of an import"],
    "app/shell/project-io-staging/leave-project.js": ["an editor's unapplied changes"],
    "app/shell/project-io-staging/project-archive-ui.js": ["retained import data"],
    "app/shell/project-io-staging/recover.js": ["every snapshot", "a draft", "a snapshot"],
    "app/shell/project-io-staging/release-ui.js": ["unsaved changes to a job set"],
    "app/shell/workbench/dock.js": ["a saved layout"],
}
DIALOG_ACTIONS = re.compile(r"\bactions\s*:\s*\[(?:[^\[\]]|\[[^\[\]]*\])*\]")
DISMISS_FOCUS = re.compile(r'''\brole:\s*["']dismiss["'][^{}]*\bfocus:\s*true|\bfocus:\s*true[^{}]*\brole:\s*["']dismiss["']''')


def dismiss_focus(text):
    return [text[:m.start()].count("\n") + 1 for m in DIALOG_ACTIONS.finditer(text)
            if DISMISS_FOCUS.search(m[0]) and re.search(r'''\brole:\s*["']primary["']|\bprimary:\s*true''', m[0])]


DANGER = re.compile(r"""\bvariant\s*[:=]\s*(?:[^,;{}]*\?\s*)?["']danger["']|\bconfirm\([^;]*?\bdanger:\s*true|\bbutton\(.*["'][\w -]*["'],\s*["']danger["']\)""")
OWN_TIME = re.compile(r"\.toLocale(?:Date|Time)String\(|\bDateTimeFormat\b|\bnew Date\([^;]*?\)\.toLocaleString\(")
TIME_OK = {
    "app/packages/import-export-orcad/import-orcad.js": "the title block's dates, as Capture prints them",
    "app/packages/pcb-autorouter/autorouter.js": "the log's clock, with seconds",
    "app/packages/schematic-authoring/sch-appearance.js": "the sheet's date and time special strings",
    "app/packages/widgets/sheet-widget-editor.js": "a due date without a time",
    "app/shell/extension-host/extension-dev.js": "the log's clock, with seconds",
    "app/shell/extension-host/extensions.js": "the log's clock, with seconds",
    "app/shell/prefs-theme-i18n/i18n-core.js": "the formatter of translated messages",
    "app/shell/workbench/start-page.js": "the recent list's calendar words: Today, Yesterday, a weekday",
}
PALETTE = re.compile(r"""\[\s*(?:["']#[0-9a-fA-F]{3,8}["']\s*,\s*){3,}""")
PALETTE_OK = {
    "app/packages/library/symbol-editor.js": "swap groups",
    "app/packages/pcb-editing/pcb-appearance.js": "the owner of the board's layer colours",
    "app/packages/pcb-editing/rooms.js": "rooms without a colour of their own",
    "app/packages/review/review-notes-model.js": "note paper and ink",
    "app/shell/navigation/nets-panel.js": "the owner of net class colours",
}
SYSTEM_BOX = re.compile(r"(?:\b(?:window|globalThis|self|G)\.(confirm|alert|prompt)\b|(?<![\w.$])(confirm|alert|prompt)\s*(?:\?\.)?\()")
MENU_HELPERS = {"context-menu.js", "nav-common.js"}
MENU_ATTR = re.compile(r"""aria-haspopup["']?\s*(?:,|=)\s*["'](?:menu|true)["']""")
HTML_MENU_OK = re.compile(r"""^<summary\b|submenu-trigger|action-menu-button|data-project-menu|has-flyout""")


def menu_findings(rel, text, html=False):
    """Menu buttons that do not open through the shared helpers (see the menu rule above)."""
    if html:
        for m in re.finditer(r"<[a-z]+\b[^>]*>", text):
            tag = m.group(0)
            if MENU_ATTR.search(tag) and not HTML_MENU_OK.search(tag):
                yield tag[:80]
        return
    name = rel.rsplit("/", 1)[-1]
    if name in MENU_HELPERS or rel in MENU_OK:
        return
    # A package never wires the attribute itself: K.menuButton or WaffleNavCommon.actionMenu does.
    helper = not rel.startswith("app/packages/") and re.search(r"\.dropdown\(|\bactionMenu\(", text)
    for m in MENU_ATTR.finditer(text):
        line = text[text.rfind("\n", 0, m.start()) + 1:text.find("\n", m.end())]
        if helper or re.search(r"""["']menuitem["']|submenu-trigger|has-flyout""", line):
            continue
        yield "line " + str(text.count("\n", 0, m.start()) + 1)


TITLEBAR_OK = {
    ("app/shell/ui/components.css", ":is(.ui-fullwindow)"): "the full-window library part; its .ui-fullwindow-bar takes the caption insets",
    ("app/packages/bom/bom.css", ".bom-clip"): "an off-screen, transparent clipboard helper (left:-9999px)",
    ("app/packages/history-diff-merge/history-artwork.css", ".history-art-stage"): "an off-screen, hidden render stage (left:-10000px)",
    ("app/shell/navigation/view-config.css", ".vc-picker"): "a 1 px transparent anchor for the native colour picker",
    ("app/shell/workbench/dock.css", ".dock-ghost"): "drag feedback that a transform moves with the pointer",
    ("app/shell/navigation/split-view.css", ".split-drop"): "a drop preview that script sizes and places over the target pane",
    ("app/style.css", ".window-controls"): "the window controls Waffle draws on Windows (native/windows/window-caption.js); the band is theirs",
    ("app/style.css", ".window-resize-edge"): "the top resizing edge Waffle draws on Windows; transparent, and hidden when maximised",
}
CAPTION_PX = 32
SAFE_TOP = re.compile(r"--(?:window-safe-top|dialog-safe-top|window-caption-height|macos-caption-height)\b")


def first_value(value):
    """The first space-separated value of a declaration, keeping parentheses together."""
    depth, out = 0, ""
    for c in value.replace("!important", "").strip():
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
        elif c.isspace() and depth == 0:
            break
        out += c
    return out


def pins_top(value):
    """True when a top edge sits at 0, at a length under the caption, or at a var() falling back to one."""
    v = first_value(value)
    if SAFE_TOP.search(value):
        return False
    m = re.fullmatch(r"var\(--[\w-]+,\s*(.+)\)", v)
    if m:
        return pins_top(m.group(1))
    m = re.fullmatch(r"(-?\d*\.?\d+)(px)?", v)
    return bool(m) and float(m.group(1)) < CAPTION_PX


def titlebar_findings():
    """(file, selector, declaration) for every fixed rule that pins a surface to the window top."""
    found = []
    for path in sorted(APP.rglob("*.css")):
        rel = str(path.relative_to(ROOT))
        if any(p in ("vendor", "pdfjs", "notebook-fonts", "presets") for p in path.relative_to(APP).parts):
            continue
        for sel, decls, _ in css_rules(path.read_text(encoding="utf-8")):
            props = dict(decls)
            if not re.fullmatch(r"fixed(\s*!important)?", props.get("position", "")):
                continue
            for prop in ("top", "inset", "inset-block", "inset-block-start"):
                if prop in props and pins_top(props[prop]):
                    found.append((rel, " ".join(sel.split()), prop + ":" + props[prop]))
    return found


# The swatch shows an authored layer colour. Its edge provides hover feedback while the fill
# continues to show the exact colour the user is about to edit.
HOVER_OK = {("app/shell/navigation/view-config.css", ".vc-swatch:hover", "border-color")}
HOVER = re.compile(r":hover(?![\w-])", re.I)
HOVER_BORDER = re.compile(r"border(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?(?:-color)?$")
HOVER_MOTION = re.compile(r"(?:-webkit-)?(?:transition|animation)(?:-(?:duration|delay))?$")
TIME = re.compile(rf"(?<![\w.-])({NUMBER})(?:ms|s)(?![\w-])", re.I)
SELECTOR_BOUNDARY = re.compile(rf"{CSS_STRING}|\\.|[(),\[\]>+~]|\s+")
HOVER_STATE = re.compile(r":hover(?![\w-])|:not\(:disabled\)")


def selector_targets(selector):
    """Yield each selector and its last compound, keeping selector functions and attributes together."""
    depth, start, target = 0, 0, 0
    for m in SELECTOR_BOUNDARY.finditer(selector):
        token = m[0]
        if token in ("(", "["):
            depth += 1
        elif token in (")", "]"):
            depth -= 1
        elif depth == 0 and token == ",":
            yield selector[start:m.start()], HOVER_STATE.sub("", selector[target:m.start()].strip())
            start = target = m.end()
        elif depth == 0 and (token in (">", "+", "~") or token.isspace()):
            if selector[m.end():].lstrip()[:1] not in ("", ","):
                target = m.end()
    yield selector[start:], HOVER_STATE.sub("", selector[target:].strip())


def instant_timing(value):
    return all(float(time) == 0 for time in TIME.findall(value)) and all(
        token in {"--motion-instant", "--motion-move", "--ease"} or token.startswith("--ease-")
        for token in VAR_REF.findall(value)
    )


def hover_findings(stylesheets):
    rules = [(path, d) for path, source in stylesheets for d in declarations(source)
             if d.context and not d.context[-1].startswith("@")]
    border_tokens = {token for _, d in rules if HOVER_BORDER.fullmatch(d.prop) for token in VAR_REF.findall(d.value)}
    targets = {target for _, d in rules for branch, target in selector_targets(d.context[-1]) if HOVER.search(branch)}
    for path, d in rules:
        selector = d.context[-1]
        hovered = HOVER.search(selector)
        if hovered and (HOVER_BORDER.fullmatch(d.prop) or d.prop in border_tokens):
            yield path, selector, d.prop, d.line, "keep the resting border colour"
        if HOVER_MOTION.fullmatch(d.prop) and not instant_timing(d.value):
            transition = d.prop.startswith(("transition", "-webkit-transition"))
            if hovered or (transition and any(target in targets for _, target in selector_targets(selector))):
                yield path, selector, d.prop, d.line, "use --motion-instant for hover"


def feature_css():
    for path in sorted(APP.rglob("*.css")):
        rel = path.relative_to(APP)
        if rel.parts[:2] == LIBRARY or any(p in ("vendor", "pdfjs", "notebook-fonts", "presets") for p in rel.parts) or path.name in SKIP_FILES:
            continue
        yield path


def feature_js():
    skip_dirs = {"vendor", "pdfjs", "notebook-fonts", "presets", "locales", "fab-presets", "node_modules", "extensions"}
    paths = [
        p for ext in ("js", "mjs") for p in APP.rglob("*." + ext)
        if not (set(p.relative_to(APP).parts[:-1]) & skip_dirs)
        and p.relative_to(APP).parts[:2] != LIBRARY
    ]
    for path in sorted(paths + [APP / "index.html"]):
        # A generated worker bundle repeats authored modules that are in this scan (the datasheet worker's, vendor code too).
        if path.name.endswith("-worker-source.js"):
            continue
        if path.name not in SKIP_FILES:
            yield path


def findings():
    found = []
    for path in feature_css():
        rel = str(path.relative_to(ROOT))
        for sel, decls, line in css_rules(path.read_text(encoding="utf-8")):
            if sel.startswith(":root") and all(p.startswith("--") for p, _ in decls):
                continue
            control = CONTROL_CLASS.search(sel) or CONTROL_ELEMENT.search(sel)
            for prop, value in decls:
                v = value.strip()
                if control and FACE.match(prop) and not INVISIBLE.match(v) and not SWATCH.match(v) and not prop.startswith("--"):
                    # Placement-only values: removing a face, or keeping a library variable.
                    found.append(("face", rel, sel, prop + ":" + v))
                if prop == "box-shadow" and not INVISIBLE.match(v) and "inset" not in v and "--elev-" not in v and "--focus" not in v \
                        and "--chrome-rule" not in v and "--sel-bar" not in v and not re.match(r"^0 0 0 ", v):
                    found.append(("elevation", rel, sel, prop + ":" + v))
                if prop == "cursor" and re.search(r"\b(pointer|grab|grabbing)\b", v) and not all(re.search(r"(?<![\w-])a\[href\]|link", part) for part in sel.split(",")):
                    found.append(("cursor", rel, sel, prop + ":" + v))
                if prop == "text-transform" and re.search(r"\b(?:uppercase|capitalize)\b", v):
                    found.append(("capitals", rel, sel, prop + ":" + v))
                if prop in ("appearance", "-webkit-appearance") and re.search(r"(?<![\w-])select(?![\w-])", sel):
                    found.append(("select", rel, sel, prop + ":" + v))
    for path in feature_js():
        rel = str(path.relative_to(ROOT))
        text = path.read_text(encoding="utf-8")
        for m in re.finditer(r"data-native-select|nativeSelect\b", text):
            found.append(("select", rel, "line " + str(text.count("\n", 0, m.start()) + 1), m.group(0)))
        for _ in home_made_listboxes(text, static_html=path.suffix == ".html"):
            found.append(("listbox", rel, "", "role listbox"))
        for what in script_faces(text):
            found.append(("raw-css", rel, "", what))
        for what in menu_findings(rel, text, html=path.suffix == ".html"):
            found.append(("menu", rel, "", what))
        for _ in hand_built_dialogs(text, html=path.suffix == ".html"):
            found.append(("dialog", rel, "", "hand-built <dialog>"))
        if rel not in TIME_OK and OWN_TIME.search(text):
            found.append(("time", rel, "", "formats its own date or time"))
        if rel not in PALETTE_OK and PALETTE.search(text):
            found.append(("palette", rel, "", "a list of colours of its own"))
        for line in system_boxes(text):
            found.append(("system", rel, "line " + str(line), "the window's confirm, alert or prompt"))
        for _ in LIBRARY_DIALOG.findall(text):
            found.append(("dialog", rel, "", "Library ui.dialog"))
    return found


# One definition of a dialog constructor and of a static <dialog>, shared with the dialog inventory.
_INVENTORY = runpy.run_path(str(ROOT / "tests/editor/dialog-inventory.py"))
HAND_BUILT_DIALOG, STATIC_DIALOG, LIBRARY_DIALOG = _INVENTORY["CONSTRUCTOR"], _INVENTORY["STATIC"], _INVENTORY["LIBRARY"]


def hand_built_dialogs(text, *, html=False):
    """Hand-built <dialog> elements (see the dialog rule above): one per construction call, or per tag in HTML."""
    return (STATIC_DIALOG if html else HAND_BUILT_DIALOG).findall(text)


def system_boxes(text):
    """Lines that call the window's confirm, alert or prompt; a file's own function of that name is not one."""
    text = re.sub(r"(?m)(?<![:\"'\w])//.*$", "", text)
    out = []
    for m in SYSTEM_BOX.finditer(text):
        name = m.group(2)
        if name and re.search(rf"\bfunction\s+{name}\b|(?<![\w.$?]){name}\s*=[^=]|[{{,]\s*{name}\s*[,}}]|(?<![\w.$]){name}\([^()]*\)\s*\{{", text):
            continue
        out.append(text.count("\n", 0, m.start()) + 1)
    return out


def script_faces(text):
    """The faces a script sets through .style: assigned (.style.background = …) or set (.style.setProperty("border-top", …)).
    Custom properties such as --swatch pass."""
    for m in SCRIPT_FACE.finditer(text):
        yield m.group(1) or "setProperty " + m.group(2)


LIBRARY_LIST = (("ui-list", "ui-row"), ("ui-select-list", "ui-select-option"))


def home_made_listboxes(text, *, static_html=False):
    """Offsets of "listbox" roles not built on the library list contract (docs/ui-library.md › Lists in lazy
    modules without eager bytes): a script names the library mount and builds its matching rows.
    Empty mounts in HTML may be wired to lazy renderers, but must have a role, name and stable ID."""
    static_mounts = set()
    lines = text.split("\n")
    if static_html:
        offsets = [0]
        for line in lines[:-1]:
            offsets.append(offsets[-1] + len(line) + 1)

        class MountParser(HTMLParser):
            def handle_starttag(self, tag, attrs):
                a = dict(attrs)
                classes = (a.get("class") or "").split()
                if a.get("role") != "listbox" or not a.get("id") or not (a.get("aria-label") or a.get("aria-labelledby")):
                    return
                if not any(box in classes for box, _ in LIBRARY_LIST):
                    return
                role = re.search(r"""(?<![\w-])role\s*=\s*(?P<value>["']listbox["'])""", self.get_starttag_text())
                if role:
                    line, column = self.getpos()
                    static_mounts.add(offsets[line - 1] + column + role.start("value"))

        MountParser().feed(text)
    for m in re.finditer(r"""["']listbox["']""", text):
        if m.start() in static_mounts:
            continue
        at = text.count("\n", 0, m.start())
        near = "\n".join(lines[max(0, at - 3):at + 1])
        if not any(re.search(r"(?<![\w-])" + box + r"(?![\w-])", near) and re.search(r"(?<![\w-])" + row + r"(?![\w-])|\bK(?:\(\))?\.row\(", text)
                   for box, row in LIBRARY_LIST):
            yield m.start()


def self_test():
    """The listbox rule: the library contract passes, a home-made list fails."""
    cases = [
        ('const l = el("div", null, "ui-list sets", {role: "listbox"});\nrow = el("div", null, "ui-row", {role: "option"});', 0),
        ('const o = el("div", "ui-select-list hints");\no.dataset.completion = "";\no.id = "x";\no.setAttribute("role", "listbox");\nb.className = "ui-select-option";', 0),
        ('list.classList.add("ui-list"); list.setAttribute("role", "listbox");\nconst r = K().row({title});', 0),
        ('const l = el("div", null, "my-list"); l.setAttribute("role", "listbox");\nconst r = K.row({title});', 1),
        ('const l = el("div", null, "my-list"); l.setAttribute("role", "listbox");\nrow.className = "my-item";', 1),
        ('const l = el("div", null, "ui-list");\n\n\n\n\nl.setAttribute("role", "listbox");\nrow.className = "ui-row";', 1),
        ('const l = el("div", null, "ui-list"); l.setAttribute("role", "listbox");\nrow.className = "my-item";', 1),
    ]
    dialog_cases = [('const d = el("dialog", null, "x");', 1), ("d = K.el('dialog');", 1), ('document.createElement("dialog")', 1),
                    ('elWithAttributes("dialog", null, "x", {})', 1), ('d.closest("dialog")', 0), ('WaffleShell.dialog({title})', 0),
                    ('// The tab holds a non-modal <dialog open>.', 0), ('const dlg=mk("dialog",null,"x")', 1), ('node("dialog")', 1),
                    ('element("dialog",null,"x")', 1), ('el(`dialog`)', 1), ('mynode("dialog")', 0), ('$el("dialog")', 0)]
    for text, want in dialog_cases:
        got = len(hand_built_dialogs(text))
        assert got == want, f"ui-library-lint self-test: {got} hand-built dialog(s), expected {want}, in: {text!r}"
    assert len(hand_built_dialogs('<dialog id="a"></dialog><dialogue>', html=True)) == 1
    for text, want in [("ui.dialog({title})", 1), ("U.dialog(spec)", 1), ("WaffleShell.dialog({title})", 0), ("menu.dialog(x)", 0)]:
        assert len(LIBRARY_DIALOG.findall(text)) == want, f"ui-library-lint self-test: Library ui.dialog count in {text!r}"
    for text, want in cases:
        got = len(list(home_made_listboxes(text)))
        assert got == want, f"ui-library-lint self-test: {got} home-made listbox(es), expected {want}, in: {text!r}"
    valid = '<div class="ui-list" id="menu" role="listbox" aria-label="Menu"></div>'
    private = '<div class="other" id="private" role="listbox" aria-label="Custom"></div>'
    assert len(list(home_made_listboxes(valid, static_html=True))) == 0
    assert len(list(home_made_listboxes(valid + private, static_html=True))) == 1
    assert len(list(home_made_listboxes(valid.replace(' id="menu"', ''), static_html=True))) == 1
    assert len(list(home_made_listboxes('<script>const role = "listbox";</script>' + valid, static_html=True))) == 1
    # The swatch rule: a data colour through --swatch passes, any other face set from script fails.
    scripts = [('sw.style.setProperty("--swatch", net.colour);', 0), ('sw.style.background = net.colour;', 1),
               ('sw.style.backgroundColor = fill;', 1), ('sw.style.setProperty("background", fill);', 1),
               ('cell.style.setProperty("border-" + edge, "2px solid red");', 1), ('cell.style.setProperty("--swatch-" + edge, c);', 0),
               ('if (a.style.background === b) x();', 0)]
    for text, want in scripts:
        got = len(list(script_faces(text)))
        assert got == want, f"ui-library-lint self-test: {got} script face(s), expected {want}, in: {text!r}"
    for value, ok in [("var(--swatch)", True), ("var(--swatch,var(--panel))", True), ("2px solid var(--swatch-top)!important", True),
                      ("var(--accent)", False), ("linear-gradient(var(--swatch),red)", False)]:
        assert bool(SWATCH.match(value)) == ok, f"ui-library-lint self-test: swatch value {value!r}"
    # The menu rule: a menu button opens through the shared helpers.
    for text, want in [('b.setAttribute("aria-haspopup", "menu"); b.onclick = () => M.dropdown(b, entries);', 0),
                       ('b.setAttribute("aria-haspopup", "menu"); b.onclick = () => myMenu.open(b);', 1),
                       ('t.setAttribute("role", "menuitem"); t.setAttribute("aria-haspopup", "menu");', 0),
                       ('b.setAttribute("aria-haspopup", "dialog");', 0), ('C.actionMenu(b, commands);', 0)]:
        got = len(list(menu_findings("app/x.js", text)))
        assert got == want, f"ui-library-lint self-test: {got} menu finding(s), expected {want}, in: {text!r}"
    for text, want in [('<summary aria-haspopup="menu">File</summary>', 0), ('<button class="x" aria-haspopup="menu">', 1),
                       ('<button class="layer-menu-button action-menu-button" aria-haspopup="menu">', 0)]:
        got = len(list(menu_findings("app/index.html", text, html=True)))
        assert got == want, f"ui-library-lint self-test: {got} menu finding(s), expected {want}, in: {text!r}"
    for text, want in [('new Date(e.ts).toLocaleString()', True), ('new Date(new Date(t)).toLocaleTimeString()', True), ('n.toLocaleString() + " nodes"', False),
                       ('WaffleNavCommon.when(new Date(t)) + n.toLocaleString()', False)]:
        assert bool(OWN_TIME.search(text)) == want, f"ui-library-lint self-test: own time format in {text!r}"
    for text, want in [('if (!G.confirm?.("Apply?")) return;', [1]), ('const ok = typeof confirm !== "function" || confirm("Discard?");', [1]),
                       ('const run = () => {\n  const name = prompt?.("Name", "Via");\n};', [2]), ('window.alert(e.message)', [1]),
                       ('await WaffleShell.confirm("Gone.", {title:"Delete?"})', []), ('// the last alert (J E)\nconst a = 1;', []),
                       ('function prompt(s) {}\nH.info(prompt(s));', []), ('async ({confirm, name}) => await confirm()', []),
                       ('const api = {async prompt({name}) { return name; }};', [])]:
        assert system_boxes(text) == want, f"ui-library-lint self-test: system boxes in {text!r}: {system_boxes(text)}"
    for text, want in [('actions: [\n{label:"Cancel", role:"dismiss", focus: true},\n{label:"Delete", role:"primary"}]', [1]), ('actions:[{label:"Close", role:"dismiss", focus:true}]', []),
                       ('actions:[{label:"Cancel", role:"dismiss"}, {label:"Rename", role:"primary", run: () => f([1])}]', [])]:
        assert dismiss_focus(text) == want, f"ui-library-lint self-test: focus in {text!r}: {dismiss_focus(text)}"
    for text, want in [('{label:"Delete", variant:"danger"}', 1), ('variant:id==="discard"?"danger":undefined', 1), ('b.dataset.variant = "danger"', 1),
                       ('ui.button("Remove", run, "lib-mini", "danger")', 1), ('S.confirm("Gone.", {title:"Delete?", danger:true})', 1), ('K.badge("Failed", "danger")', 0), ('K.button("Go", {run:() => say(text, "danger")})', 0), ('K.notice({tone:"danger"})', 0)]:
        assert len(DANGER.findall(text)) == want, f"ui-library-lint self-test: red buttons in {text!r}"
    # The titlebar rule: pinned to the top fails; below the caption, auto, centred or the token passes.
    for value, want in [("0", True), ("0px", True), ("4px 8px auto", True), ("var(--math-top, 0px) 0 auto", True), ("-9999px", True),
                        ("44px", False), ("auto", False), ("50%", False), ("var(--import-save-y,50dvh)", False),
                        ("var(--dialog-safe-top) var(--dialog-margin)", False), ("max(var(--math-top,0px),var(--window-caption-height)) 0", False)]:
        assert pins_top(value) == want, f"ui-library-lint self-test: pins_top({value!r}) is {not want}"
    hover_cases = [
        (".a:hover {border-inline-end-color:var(--accent)}", {"border-inline-end-color"}),
        (".a {border:1px solid var(--edge)} .a:hover {--edge:var(--line)}", {"--edge"}),
        (".a {transition:opacity var(--motion-fast)} .row:is(:hover,:focus-within) .a {opacity:1}", {"transition"}),
        (".a {transition-duration:140ms} .a:hover:not(:disabled) {background:var(--hover)}", {"transition-duration"}),
        (".a:hover {transition:color var(--motion-instant),opacity 1s}", {"transition"}),
        (".a:hover {animation:fade var(--motion-fast)}", {"animation"}),
        (".a:hover {transition:color var(--motion-instant);transition-delay:0s}", set()),
        (".a:focus-visible {border-color:var(--focus);transition:color var(--motion-fast)}", set()),
    ]
    for source, want in hover_cases:
        got = {prop for _, _, prop, _, _ in hover_findings([("app/example.css", source)])}
        assert got == want, f"ui-library-lint self-test: hover findings {got!r}, expected {want!r}, in: {source}"


def key(f):
    return " | ".join(f)


def main():
    self_test()
    if (ROOT / DATASHEET_BUNDLE).is_file() and subprocess.run(
        [sys.executable, "-B", str(ROOT / "scripts/bundle-datasheet.py"), "--check"]
    ).returncode:
        return 1
    found = findings()
    counts = {}
    for f in found:
        counts[key(f)] = counts.get(key(f), 0) + 1
    if "--update" in sys.argv:
        settled = json.loads(LEGACY.read_text(encoding="utf-8")).get("settled", {}) if LEGACY.exists() else {}
        LEGACY.write_text(json.dumps({"comment": "Existing ad hoc UI sites (tests/maintenance/ui-library-lint.py). Remove an entry when its site moves to the UI library (docs/ui-library.md); never add one without the user's approval.",
                                      "settled": {k: v for k, v in sorted(settled.items()) if k in counts},
                                      "sites": dict(sorted(counts.items()))}, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"ui-library-lint: wrote {len(counts)} entries")
        return 0
    legacy = json.loads(LEGACY.read_text(encoding="utf-8"))["sites"] if LEGACY.exists() else {}
    problems = []
    for k in sorted(json.loads(LEGACY.read_text(encoding="utf-8")).get("settled", {}) if LEGACY.exists() else {}):
        if k not in legacy:
            problems.append(f"FAIL settled label names no allow-list entry (tests/maintenance/ui-library-legacy.json): {k}")
    for k, n in sorted(counts.items()):
        if n > legacy.get(k, 0):
            kind, rel, sel, what = k.split(" | ", 3)
            fix = "open a new dialog with WaffleShell.dialog (docs/ui-library.md › Dialogs)" if kind == "dialog" else "ask with WaffleShell.confirm (docs/ui-library.md › Dialogs)" if kind == "system" else "write it with WaffleNavCommon.when (docs/ui-library.md › Settled rules)" if kind == "time" else "use the UI library (docs/ui-library.md)"
            problems.append(f"FAIL {rel}: {kind}: {sel} {what} — {fix}")
    for k, n in sorted(legacy.items()):
        if counts.get(k, 0) < n:
            problems.append(f"FAIL stale allow-list entry (site moved or changed; lower or delete it in tests/maintenance/ui-library-legacy.json): {k}")
    pinned = titlebar_findings()
    for rel, sel, what in pinned:
        if (rel, sel) not in TITLEBAR_OK:
            problems.append(f"FAIL {rel}: titlebar: {sel} {what} — the macOS window controls sit there; start at var(--window-safe-top) "
                            "or use .ui-fullwindow (docs/ui-library.md, Window safe area)")
    for p in feature_js():
        for line in dismiss_focus(p.read_text(encoding="utf-8")):
            problems.append(f"FAIL {p.relative_to(ROOT)}:{line}: focus: on the dismiss beside a primary, which WaffleShell.dialog refuses — "
                            "leave the focus to the dialog, or ask with WaffleShell.confirm (docs/ui-library.md › Dialogs)")
    red = {str(p.relative_to(ROOT)): len(DANGER.findall(p.read_text(encoding="utf-8"))) for p in feature_js()}
    for rel in sorted({r for r, n in red.items() if n} | set(DANGER_OK)):
        if red.get(rel, 0) != len(DANGER_OK.get(rel, ())):
            problems.append(f"FAIL {rel}: danger: {red.get(rel, 0)} red button(s), {len(DANGER_OK.get(rel, ()))} listed in DANGER_OK "
                            "(tests/maintenance/ui-library-lint.py) — red is for what cannot be undone (docs/ui-library.md › Buttons)")
    for rel in MENU_OK:
        text = (ROOT / rel).read_text(encoding="utf-8") if (ROOT / rel).exists() else ""
        if not MENU_ATTR.search(text):
            problems.append(f"FAIL stale MENU_OK entry in tests/maintenance/ui-library-lint.py (the menu button moved or changed): {rel}")
    for rel, sel in sorted(set(TITLEBAR_OK) - {(r, s) for r, s, _ in pinned}):
        problems.append(f"FAIL stale TITLEBAR_OK entry in tests/maintenance/ui-library-lint.py (the rule moved or changed): {rel} {sel}")
    authored_css = ((path.relative_to(ROOT).as_posix(), path.read_text(encoding="utf-8"))
                    for path in sorted(APP.rglob("*.css")) if not any(p in ("vendor", "pdfjs", "notebook-fonts", "presets") for p in path.relative_to(APP).parts))
    hover = set()
    for rel, sel, prop, line, why in hover_findings(authored_css):
        entry = (rel, sel, prop)
        hover.add(entry)
        if entry not in HOVER_OK:
            problems.append(f"FAIL {rel}:{line}: hover: {sel} {prop} — {why} (docs/ui-library.md)")
    for rel, sel, prop in sorted(HOVER_OK - hover):
        problems.append(f"FAIL stale HOVER_OK entry in tests/maintenance/ui-library-lint.py: {rel} {sel} {prop}")
    if problems:
        print("\n".join(problems))
        return 1
    print(f"ui-library-lint: ok ({sum(counts.values())} legacy sites allow-listed in {len(counts)} entries)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
