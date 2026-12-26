"""Layer and resize-handle guard (docs/design-system.md › Layers). Called from css-tokens.py.

Fails when
  1. a z-index is a number above 9. Numbers only order neighbours inside one layer; the page's layers
     are the --z-* tokens (sticky, float, toast, popover, alert, top).
  2. --z-top or --z-alert is used outside the named app-wide surfaces below. Anything that belongs to
     one element (a thumb, ghost, hint, readout) joins its owner's layer (shell/ui/owner-layer.js) instead.
  3. a selector gives an element a resize cursor without being one of the shared resize handles in
     shell/ui/components.css (they all light the same way), or a handle sets its own hover background,
     or the shared handles lack touch-action:none, so the browser pans and cancels a finger's drag.
  4. a known element-owned decoration (thumb, ghost, hint, readout, flash, note editor) is placed
     without shell/ui/owner-layer.js.
  5. a pointer drag captures its pointer itself instead of through shell/ui/pointer-drag.js
     (WafflePointerDrag.follow, which ends the drag on release, cancel or lost capture, even when the
     handle is removed mid-drag), unless it is a canvas tool below that shows how it ends.
"""
import re
from pathlib import Path

import css_style_lint

# App-wide surfaces that may sit above everything else (tooltips, drag feedback, the switcher, the
# Windows caption controls) or at the alert level (Preferences, the recovery warning, full-window views).
TOP_SURFACES = {".dock-ghost", ".vsk-switch", ".window-controls", ".window-resize-edge", ".ui-tooltip"}
ALERT_SURFACES = {".recover-warning", ":is(.ui-fullwindow)", ".prf-dialog", ".prefs-sheet"}
# Resize cursors that are not panel or column handles: the window edge, the compare swipe handle (it draws
# its own grip) and the constraint grip (a drawn bar).
RESIZE_EXEMPT = {".window-resize-edge", ".dv-handle"}
# Element-owned decorations: the module, the class it creates and the variable that holds the node.
DECORATIONS = [("packages/insights/naming.js", "nm-ghost", "ghost"), ("packages/pcb-editing/pin-swap.js", "ui-popover pin-swap-hint", "chip"),
               ("packages/pcb-routing/timing-vision.js", "timing-hud", "hud"), ("packages/schematic-authoring/connection-preview.js", "sheet-connection-flash", "node"),
               ("packages/notebook-authoring/rich-text-editor.js", "rn-editor", r"s\.(?:root|tools|list)"), ("shell/ui/overlay-scroll.js", "ui-scroll-thumb", "t")]
# Canvas tools that capture the pointer themselves. Each capture site is named by the element it captures
# on (the expression before .setPointerCapture), with the code that ends that drag however its capture
# ends. Any other site, in these files or elsewhere, is a handle and drags through WafflePointerDrag.follow
# (splitters, sashes, grips, title bars, dividers): a sash added beside a listed canvas fails.
CANCEL_OR_LOST = r'for \(const type of \["pointercancel", "lostpointercapture"\]\) {0}\.addEventListener\(type'
CAPTURE_TOOLS = {
    "shell/canvas-host/canvas-input.js": {"s.pane.canvas": ("a lost capture ends the contact", r'lost=e\.type==="pointercancel"\|\|e\.type==="lostpointercapture"')},
    "packages/view3d/view3d.js": {"canvas": ("release, cancel and lost capture end it", r'\["pointerup", "pointercancel", "lostpointercapture"\]\) canvas\.addEventListener\(type, end\)')},
    "shell/workbench/editor.js": {name: ("a lost capture cancels the canvas contact", r'c\.addEventListener\("lostpointercapture",cancelContact\)') for name in ("canvas", "p.canvas")},
    "packages/library/footprint-editor.js": {"canvas": ("a lost capture cancels the move or marquee", CANCEL_OR_LOST.format("canvas"))},
    "packages/library/symbol-editor.js": {"canvas": ("a lost capture cancels the move or marquee", CANCEL_OR_LOST.format("canvas"))},
    "packages/library/library-panel-ui.js": {"canvas": ("a lost capture ends the pan", CANCEL_OR_LOST.format("canvas"))},
    "shell/extension-host/extensions.js": {"svg": ("a lost capture drops the zoom band", CANCEL_OR_LOST.format("svg"))},
    "packages/notebook-authoring/notebook-image-ui.js": {"overlay": ("a lost capture cancels the crop", r'overlay\.onlostpointercapture=')},
    "packages/history-diff-merge/diff-view.js": {"c": ("a lost capture ends the pan", r'c\.addEventListener\("lostpointercapture", end\)')},
    "packages/review/review-annotate.js": {"pane.canvas": ("the window hears the release wherever it lands", r'addEventListener\("pointerup", onUp, true\)')},
    "packages/editor-tools/lasso.js": {"pane.canvas": ("the window hears the release and the cancel", r'window\.addEventListener\("pointercancel"')},
}
# The captured element: a name with property steps and calls, not preceded by another name or a dot.
CAPTURE = re.compile(r"(?<![\w$.])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\(\))*)\??\.setPointerCapture\b")
RESIZE_CURSOR = re.compile(r"\b(?:col|row|ew|ns)-resize\b")
HANDLES_RULE = re.compile(r":is\(([^)]*\.ui-splitter[^)]*)\):is\(:hover")


def classes(selector):
    return set(re.findall(r"\.[\w-]+", selector))


def handles(app):
    text = (app / "shell/ui/components.css").read_text(encoding="utf8")
    match = HANDLES_RULE.search(text)
    return {part.strip() for part in match[1].split(",")} if match else set()


def css_files(app):
    for file in sorted(app.rglob("*.css")):
        rel = file.relative_to(app).as_posix()
        if rel.startswith(("vendor/", "extensions/packages/")):
            continue
        yield rel, file.read_text(encoding="utf8")


def check(root, app):
    problems = []
    shared = handles(app)
    if not shared:
        problems.append("shell/ui/components.css: the shared resize-handle rule (:is(.ui-splitter,…):is(:hover,…)) is missing")
    shared_classes, dragged = set().union(*(classes(h) for h in shared)) if shared else set(), set()
    for rel, text in css_files(app):
        for decl in css_style_lint.declarations(text):
            selector = next((b for b in reversed(decl.context) if not b.startswith("@")), "")
            where = f"app/{rel}:{decl.line} {selector[:70]}"
            value = decl.value.replace("!important", "").strip()
            if decl.prop == "z-index":
                if re.fullmatch(r"-?\d+", value) and int(value) > 9:
                    problems.append(f"{where}: z-index {value}: use a --z-* layer token (numbers above 9 are not layers)")
                for token, allowed in (("--z-top", TOP_SURFACES), ("--z-alert", ALERT_SURFACES)):
                    if f"var({token})" in value:
                        parts = [p.strip() for p in selector.split(",")]
                        if not all(any(p == s or p.startswith(s) or s in classes(p) for s in allowed) for p in parts):
                            problems.append(f"{where}: {token} is for app-wide surfaces only; join the owner's layer (shell/ui/owner-layer.js) or use --z-float/--z-popover")
            if decl.prop == "touch-action" and value == "none" and rel == "shell/ui/components.css" and selector.startswith(":is(") and selector.endswith(")"):
                dragged |= classes(selector)
            if decl.prop == "cursor" and RESIZE_CURSOR.search(value):
                own = classes(selector)
                # A modifier of a shared handle (.dock-sash-left on a .dock-sash) is that handle.
                if not any(o == c or o.startswith(c + "-") for o in own for c in shared_classes | RESIZE_EXEMPT):
                    problems.append(f"{where}: a resize handle must be one of the shared handles in shell/ui/components.css")
            if decl.prop in ("background", "background-color", "box-shadow", "opacity", "outline", "outline-color", "border-color") and rel != "shell/ui/components.css" and ":hover" in selector:
                if classes(selector) & (shared_classes - {".ui-splitter"}):
                    problems.append(f"{where}: resize handles light through the shared rule in shell/ui/components.css, not a local hover")
    if shared_classes - dragged:
        problems.append("shell/ui/components.css: no touch-action:none for the shared resize handles " + " ".join(sorted(shared_classes - dragged)))
    # Element-owned decorations (a class drawn over one element) are placed through the owner layer and
    # never appended to the body (or a document's body) themselves.
    for rel, name, var in DECORATIONS:
        file = app / rel
        if not file.is_file() or f'"{name}"' not in (source := file.read_text(encoding="utf8")):
            continue
        if "WaffleLayer" not in source:
            problems.append(f"app/{rel}: {name} must join its owner's layer through WaffleLayer")
        if re.search(r"\b(?:document|doc|D)\.body\.(?:append|appendChild|prepend)\([^)]*\b" + var + r"\b", source):
            problems.append(f"app/{rel}: {name} is appended to the body; attach it to its owner's layer (shell/ui/owner-layer.js)")
    # A drag ends when its capture ends: handles go through WafflePointerDrag.follow.
    for file in sorted(app.rglob("*.js")):
        rel = file.relative_to(app).as_posix()
        if rel.startswith(("vendor/", "extensions/packages/")) or rel == "shell/ui/pointer-drag.js":
            continue
        source = file.read_text(encoding="utf8")
        if source.startswith("// Generated by"):  # bundles repeat their sources
            continue
        tools = CAPTURE_TOOLS.get(rel, {})
        for match in CAPTURE.finditer(source):
            line = source[:match.start()].count("\n") + 1
            tool = tools.get(match[1])
            if not tool:
                problems.append(f"app/{rel}:{line}: {match[1]} captures its pointer itself; use WafflePointerDrag.follow (shell/ui/pointer-drag.js) so the drag ends however its capture ends")
            elif not re.search(tool[1], source):
                problems.append(f"app/{rel}:{line}: the canvas tool capturing on {match[1]} must end however the capture ends ({tool[0]})")
    return problems


def self_test():
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        app = Path(tmp) / "app"
        (app / "shell/ui").mkdir(parents=True)
        (app / "shell/ui/components.css").write_text(":is(.ui-splitter,.good-sash):is(:hover,.is-dragging) {background-color:var(--focus)}\n:is(.ui-splitter) {touch-action:none}\n")
        (app / "a.css").write_text(
            ".x {z-index:40}\n.y {z-index:5}\n.thumb {z-index:var(--z-top)}\n.dock-ghost {z-index:var(--z-top)}\n"
            ".grip {cursor:col-resize}\n.good-sash {cursor:ew-resize}\n.good-sash:hover {background:red}\n")
        found = "\n".join(check(Path(tmp), app))
        for expected in ("z-index 40", ".thumb", "--z-top is for", ".grip", "not a local hover", "resize handles .good-sash"):
            assert expected in found, (expected, found)
        for unexpected in ("z-index 5", ".dock-ghost {", "a.css:6"):
            assert unexpected not in found, (unexpected, found)
        (app / "grip.js").write_text("g.setPointerCapture(e.pointerId);\n")
        (app / "ok.js").write_text("WafflePointerDrag.follow(g, e, {move});\n")
        # A listed canvas tool passes; a handle beside it that captures itself does not (the swipe
        # divider reverted to a pointerup-only drag), nor does the tool once its ending code goes.
        (app / "packages/history-diff-merge").mkdir(parents=True)
        pan = ('try { c.setPointerCapture?.(e.pointerId); } catch {}\n'
               'c.addEventListener("pointerup", end); c.addEventListener("pointercancel", end); c.addEventListener("lostpointercapture", end);\n')
        swipe = ('h.addEventListener("pointerdown", e => { e.preventDefault(); h.setPointerCapture?.(e.pointerId);\n'
                 '  const done = () => { h.removeEventListener("pointerup", done); }; h.addEventListener("pointerup", done); });\n')
        (app / "packages/history-diff-merge/diff-view.js").write_text(pan + swipe)
        found = "\n".join(check(Path(tmp), app))
        assert "app/grip.js:1: g captures" in found, found
        assert "ok.js" not in found, found
        assert "app/packages/history-diff-merge/diff-view.js:3: h captures its pointer itself" in found, found
        assert "diff-view.js:1:" not in found, found
        (app / "packages/history-diff-merge/diff-view.js").write_text(pan.replace(' c.addEventListener("lostpointercapture", end);', ""))
        found = "\n".join(check(Path(tmp), app))
        assert "app/packages/history-diff-merge/diff-view.js:1: the canvas tool capturing on c must end" in found, found
