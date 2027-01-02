"""Guard authored shortcut presentation at DOM, HTML, and CSS render sites.

Menu commands name a keymap `action` and never their own key: a `{label, shortcut}` entry would show a
key that the keymap does not run, cannot rebind and docs/shortcuts.md does not list.

A sentence names the command too: "Click to start.[ {route-bend} changes the corner.]" (WaffleKeymap.parts). Escape,
Enter, the arrows and a modifier with the mouse are the same in every key set, so a sentence may name them."""

from html.parser import HTMLParser
from pathlib import Path
import re

from css_style_lint import JS_PART, SCRIPT_ELEMENT, blank, declarations, js_text, sources

RENDERER = "app/shell/ui/shortcut.js"
MOD = r"(?:Ctrl|Control|Cmd|Command|Meta|Super|Option|Opt|Alt|Shift|Win|Windows)"
KEY = r"(?:[A-Za-z0-9]+|[+./,;=\[\]\\'\x60_-]|[⇥↩⎋⌫⌦↑↓←→␣])"
PHYSICAL_KEY = r"(?:[A-Za-z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Esc(?:ape)?|Enter|Return|Tab|Space|Backspace|Delete|Home|End|PageUp|PageDown|Arrow(?:Left|Right|Up|Down)|[+./,;=\[\]\\'\x60_⇥↩⎋⌫⌦↑↓←→␣-])"
CHORD = rf"(?:(?:{MOD}\s*\+\s*)+{KEY}|[⌘⌃⌥⇧]+\s*{KEY})"
BINDING = re.compile(rf"{CHORD}(?:[\s,]+(?:{CHORD}|{PHYSICAL_KEY}))*", re.I)
SINGLE = re.compile(rf"(?:{PHYSICAL_KEY}|[⌘⌃⌥⇧])", re.I)
BADGE = re.compile(r"(?:^|\s)(?:[\w-]+-)?(?:shortcut|hotkey|keycap|keys?)(?:-[\w-]+)?(?:\s|$)", re.I)
BADGE_SITE = re.compile(r"""["'](?:[\w-]+-)?(?:shortcut|hotkey|keycap|keys?)(?:-[\w-]+)?(?=["'\s])""", re.I)
TAG = re.compile(r"<[a-z][\w:-]*(?:\s|/?>)", re.I)
CREATE_KBD = re.compile(r"""\b(?:createElement|createElementNS|el|element|mk|node|h)\s*\(\s*(?:["']http://www\.w3\.org/1999/xhtml["']\s*,\s*)?$""")
BRACKET_KBD = re.compile(r"""\[\s*["']createElement["']\s*\]\s*\(\s*$""")
DIRECT_OUTPUT = re.compile(r"""\b(?:textContent|innerText|outerText|innerHTML|outerHTML|title)\s*=(?!=)\s*(?:t\(\s*)?$""")
APPEND = re.compile(r"""\.\s*(?:append|prepend|insertAdjacentText)\(\s*(?:["']\w+["']\s*,\s*)?$""")
NODE_OUTPUT = re.compile(r"""\b(?:el|element|mk|node|h)\(\s*["'](?:span|label|small|b|em|div|button|p|a)["']\s*,\s*(?:t\(\s*)?$""")
ATTR_OUTPUT = re.compile(r"""\bsetAttribute\(\s*["']title["']\s*,\s*$""")
CSS_BADGE = re.compile(r"\.(?:[\w-]+-)?(?:shortcut|hotkey|keycap|key)(?![\w-])", re.I)
SPLIT_KBD = re.compile(r"(?<![\w.#-])kbd(?=$|[\s.#:\[>+~),])", re.I)
VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}
SKIP_TEXT = {"script", "style", "code", "pre", "textarea", "select"}
MENU_SHORTCUT = re.compile(r"(?<![\w$.])shortcut\s*:")
MENU_LABEL = re.compile(r"(?<![\w$.])label\s*:")
MENU_ADVICE = ("a menu command names its own key. Give it the keymap `action` instead "
               "(register a list's keys with WaffleKeymap.registerCommand `focus`, as app/lazy.js LIST_COMMANDS does)")

# A sentence that names a key the user can move: in a chord, after "press", "use" or "release", before a colon or what it
# does, beside a {command}, or in parentheses. A letter alone in parentheses is a key after what a control does, as in "Fit
# view (F)", and a unit or a name elsewhere, as in "Voltage (V)" and "Target (B)". "Tab width", "R and C" and "Layer A shows
# copper" name no key.
NAMED = r"F(?:[1-9]|1\d|2[0-4])|Space(?:bar)?|Tab|Backspace|Delete|Home|End|Page ?(?:Up|Down)|[A-Z](?:,? [A-Z\d])+"
MOVABLE = rf"(?:{NAMED}|[A-Z\d*+\[\],./])"
DOES = (r"(?:accept|add|change|clear|close|cycle|delete|draw|drop|edit|end|finish|fit|flip|go|hide|keep|mirror|move|name|open|pan|"
        r"pick|place|remove|restore|reverse|rotate|route|select|show|splits?|start|step|stop|switch(?:e)?|take|toggle|turn|undo|undoe|zoom|rename)s")
DO = (r"(?:Accept|Add|Change|Choose|Clear|Close|Copy|Cycle|Delete|Draw|Edit|End|Find|Finish|Fit|Flip|Go|Hide|Hold|Keep|Lock|Measure|Mirror|"
      r"Move|Open|Pan|Paste|Pick|Pin|Place|Remove|Rename|Reset|Reverse|Rotate|Route|Select|Show|Start|Step|Stop|Swap|Switch|Toggle|Turn|"
      r"Undo|Unlock|Unpin|Use|Zoom)")
SENTENCE_KEY = re.compile(
    rf"(?<![\w{{+-])(?:{MOD}|[⌘⌃⌥⇧])(?:\s*[+/]\s*(?:{MOD}|[⌘⌃⌥⇧]))*\s*\+\s*(?:{MOVABLE}|[a-z])(?![\w}}])|[⌘⌃⌥⇧]+{MOVABLE}(?!\w)"
    rf"|\b(?:[Pp]ress(?:es|ing)?|[Hh]it|[Tt]ap|[Hh]old|key)\s+(?:the )?(?:{MOVABLE}(?![\w'’}}-])|[a-z](?= to\b))"
    rf"|\b(?:[Uu]se|[Tt]ype|[Rr]elease)\s+(?:the )?(?:(?:{NAMED})(?![\w'’}}-])|[A-Z\d](?= to\b))|\b[Rr]elease {MOD} to\b"
    rf"|(?<![\w{{.+(-])(?:{NAMED})(?: key)? (?:again )?{DOES}\b|(?:^|[.!?;,:·\[]|\b(?:and|or|then|while)) ?[A-Z*+](?: key)? (?:again )?{DOES}\b"
    rf"|(?:^|[.!?;,·\[] ?)(?:F\d+|Space(?:bar)?|Tab|Backspace): [a-z]|\}} or {MOVABLE}(?!\w)"
    rf"|\((?:{NAMED})(?:(?:,| or| /) (?:{NAMED}))*\)"
    rf"|(?:^|[.!?\[] ?){DO}\b[^.()\"“]*\([A-Z*/]\)")
SLOT = re.compile(r"\{([\w:.-]+)\}")
SECTION = re.compile(r"\[([^\[\]]*\{[\w:.-]+\}[^\[\]]*)\]")
SENTENCE_ADVICE = "a sentence names a key that the user can move. Name the command: {command-id} (WaffleKeymap.parts)"
PRESETS = "app/shell/commands-keymap/keymap-presets.js"  # Its notes on each set's own keys are for docs/shortcuts.md.
# Texts about keys that no command has, or about another program or key set than the one in use: so many in each file.
OWN_TEXT = {
    "app/packages/eco-netlist/netlist-view.js": (1, "Tab moves the focus"),
    "app/packages/editor-tools/clip-history.js": (4, "the clipboard history's own keys"),
    "app/packages/editor-tools/variants-ui.js": (1, "the variants table's own key"),
    "app/packages/fab-outputs/gerber-diff.js": (1, "the Gerber comparison's own keys"),
    "app/packages/fab-outputs/gerber-view.js": (2, "the Gerber viewer's own keys"),
    "app/packages/history-diff-merge/diff-view.js": (11, "the comparison's own keys"),
    "app/packages/history-diff-merge/merge-ui.js": (3, "the merge's own keys"),
    "app/packages/notebook-authoring/sheet-overview.js": (1, "Tab moves the focus"),
    "app/packages/onboarding-compat/tutorial.js": (1, "a key of KiCad"),
    "app/packages/pcb-editing/component-classes-ui.js": (1, "the + button"),
    "app/packages/review/review-annotate.js": (2, "Annotate mode's own keys"),
    "app/packages/view3d/view3d-edit.js": (2, "Snap face's own keys"),
    "app/packages/connectivity/nets-table.js": (2, "the nets list's own keys"),
    "app/shell/palette-search/palette-view.js": (2, "the palette's own keys"),
    "app/shell/prefs-theme-i18n/prefs-routing.js": (1, "the name of a preference about Space"),
}


def handwritten(text, badge=False):
    text = text.strip()
    if not text:
        return False
    if BINDING.fullmatch(text):
        return True
    return badge and len(text) <= 20 and bool(SINGLE.fullmatch(text))


class Markup(HTMLParser):
    def __init__(self, first_line):
        super().__init__()
        self.first_line = first_line
        self.stack = []
        self.problems = []

    def handle_starttag(self, tag, attrs):
        if tag == "kbd":
            self.problems.append((self.first_line + self.getpos()[0] - 1, "handwritten <kbd>"))
        if tag not in VOID:
            self.stack.append((tag, bool(BADGE.search(dict(attrs).get("class") or ""))))

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index][0] == tag:
                del self.stack[index:]
                break

    def handle_data(self, data):
        if self.stack and not any(tag in SKIP_TEXT or tag == "kbd" for tag, _ in self.stack):
            if handwritten(data, self.stack[-1][1]):
                self.problems.append((self.first_line + self.getpos()[0] - 1, "handwritten shortcut label " + repr(data.strip())))


def markup(source, line):
    parser = Markup(line)
    # HTMLParser's SGML-only marked sections can throw on source XML fragments.
    parser.feed(re.sub(r"<!\[[\s\S]*?\]>", blank, source))
    parser.close()
    return parser.problems


def js_literals(source):
    """The strings of a script, those joined by + as one: (offset, end, text)."""
    literals = [part for part in JS_PART.finditer(source) if part["string"] is not None]
    index = 0
    while index < len(literals):
        match = literals[index]
        index += 1
        value, end = js_text(match["string"]), match.end()
        while index < len(literals) and re.fullmatch(r"\s*\+\s*", source[end:literals[index].start()]):
            value += js_text(literals[index]["string"])
            end = literals[index].end()
            index += 1
        yield match.start(), end, value


def javascript(source, first_line):
    for start, end, value in js_literals(source):
        if "<" not in value and "+" not in value and not (
            value.lower() == "kbd" or any(glyph in value for glyph in "⌘⌃⌥⇧") or SINGLE.fullmatch(value)
        ):
            continue
        prefix = source[max(0, start - 160):start]
        line = first_line + source.count("\n", 0, start)
        if value.lower() == "kbd" and (CREATE_KBD.search(prefix) or BRACKET_KBD.search(prefix)):
            yield line, "handwritten kbd constructor"
        if TAG.search(value):
            yield from markup(value, line)
        if not any(sink.search(prefix) for sink in (DIRECT_OUTPUT, APPEND, NODE_OUTPUT, ATTR_OUTPUT)):
            continue
        adjacent = source[end:end + 130]
        if handwritten(value, bool(BADGE_SITE.search(prefix + adjacent))):
            yield line, "handwritten shortcut label " + repr(value)


def code_only(source):
    """Blank comments and string contents, keeping offsets and quotes."""
    def keep(match):
        if match["string"] is None:
            return blank(match)
        text = match[0]
        return text[0] + re.sub(r"[^\n]", " ", text[1:-1]) + text[-1]
    return JS_PART.sub(keep, source)


def enclosing_object(code, at):
    """The object literal around offset `at`, or None when the nearest open bracket is not a brace."""
    depth, start = 0, None
    for i in range(at - 1, -1, -1):
        if code[i] in ")]}":
            depth += 1
        elif code[i] in "([{":
            if depth:
                depth -= 1
                continue
            start = i if code[i] == "{" else None
            break
    if start is None:
        return None
    depth = 0
    for j in range(start, len(code)):
        if code[j] in "([{":
            depth += 1
        elif code[j] in ")]}":
            depth -= 1
            if not depth:
                return code[start:j + 1]
    return code[start:]


def menu_shortcuts(source):
    """Lines of menu command objects (they have a `label`) that also name a `shortcut`."""
    code = code_only(source)
    for match in MENU_SHORTCUT.finditer(code):
        obj = enclosing_object(code, match.start())
        if obj is not None and MENU_LABEL.search(obj):
            yield 1 + code.count("\n", 0, match.start())


def sentences(path, source):
    """The texts of a script or a page that may be shown: (offset, text)."""
    if path.endswith(".js"):
        yield from ((start, value) for start, _, value in js_literals(source) if " " in value)
    elif path.endswith(".html"):
        for match in re.finditer(r"""(?:title|aria-label|placeholder)="([^"]*)"|>([^<>]+)<""", SCRIPT_ELEMENT.sub(blank, source)):
            yield match.start(), match[1] or match[2]


def run_on(path, source):
    """Lines of the sentences where words run together, or stand two spaces apart, with or without the keys in [brackets]."""
    for at, text in sentences(path, source):
        for pick in (0, 1) if "\n" not in text and SECTION.search(text) else ():
            filled = SECTION.sub(lambda m: "\0" + (m[1].split("|") + [""])[pick] + "\0", text)
            if re.search(r"[\w.,;:!?)}]\0+[\w{]| \0+ ", filled):
                yield 1 + source.count("\n", 0, at)
                break


def sentence_keys(path, source):
    """Lines of the sentences that name a movable key themselves."""
    return [1 + source.count("\n", 0, at) for at, text in sentences(path, source) if SENTENCE_KEY.search(text)]


def command_ids(texts):
    """The ids in the scripts that register commands or state their rows, and the parameterised ones of bus-route.js (bus:next for bus-next)."""
    ids = {value for text in texts if "registerCommand" in text or "WaffleCommandRows" in text for _, _, value in js_literals(text) if re.fullmatch(r"[\w:.-]+", value)}
    return ids | {"bus:" + name[4:] for name in ids if name.startswith("bus-")}


def unknown_commands(path, source, ids):
    """Lines and names of the {names} in a sentence that are neither a command nor a key or value the script gives."""
    if not path.endswith(".js"):
        return
    code, command = None, re.compile(r"[a-z][a-z\d]*(?:-[\w.]+)+|(?:bus|camera|menu|power|rooms):[\w-]+")
    for at, text in sentences(path, source):
        names = {name for name in SLOT.findall(text) if command.fullmatch(name)}
        names |= {name for section in SECTION.findall(text) for name in re.findall(r"\{(\w+)\}", section)}
        for name in sorted(names - ids):
            code = code or code_only(source)
            if not name.isidentifier() or not re.search(rf"\b{name}\b(?=\s*[:,}}])", code):
                yield 1 + source.count("\n", 0, at), name


def problems(path, source):
    if not path.startswith("app/") or path == RENDERER:
        return
    suffix = Path(path).suffix
    if suffix == ".js":
        yield from javascript(source, 1)
    elif suffix == ".html":
        for script in SCRIPT_ELEMENT.finditer(source):
            yield from javascript(script["js"], 1 + source.count("\n", 0, script.start("js")))
        yield from markup(SCRIPT_ELEMENT.sub(blank, source), 1)
    elif suffix == ".css":
        selectors = set()
        for row in declarations(source):
            if row.context and SPLIT_KBD.search(row.context[-1]) and row.context not in selectors:
                selectors.add(row.context)
                yield row.line, "style the shared .ui-shortcut class instead of a kbd tag"
            if row.prop == "content" and row.value[:1] in {'"', "'"}:
                badge = bool(row.context and CSS_BADGE.search(row.context[-1]))
                if handwritten(row.value[1:-1], badge):
                    yield row.line, "handwritten shortcut label in CSS content"


def check(root, app):
    out, files = [], list(sources(root, app))
    ids = command_ids(text for path, text in files if path.endswith(".js"))
    for path, text in files:
        if path.startswith("app/") and path not in (RENDERER, PRESETS):
            found, allowed = sentence_keys(path, text), OWN_TEXT.get(path, (0, ""))[0]
            if len(found) > allowed:
                out += [f"{path}:{line}: {SENTENCE_ADVICE}." for line in found]
            elif len(found) < allowed:
                out.append(f"{path}: names {len(found)} keys in its texts; OWN_TEXT still allows {allowed}.")
            out += [f"{path}:{line}: the words around a [part with a key] run together, or are two spaces apart." for line in run_on(path, text)]
            out += [f"{path}:{line}: {{{name}}} in a sentence is not a command." for line, name in unknown_commands(path, text, ids)]
        out += [f"{path}:{line}: {message}. Use WaffleShortcut.render." for line, message in problems(path, text)]
        if path.startswith("app/") and path.endswith(".js"):
            out += [f"{path}:{line}: {MENU_ADVICE}." for line in menu_shortcuts(text)]
    return out


def self_test():
    bad = r"""
      const badge = el("kbd", "F10");
      other.textContent = "Ctrl+Shift+S";
      pane.append("⌘S");
      element["createElement"]("KBD");
      pane.innerHTML = "<span>Alt+F4</span>";
      pane.innerHTML = "<span class='hint-key'>Esc</span>";
      pane.innerHTML = "<span>" + "Ctrl+K" + "</span>";
    """
    good = r"""
      // createElement("kbd");
      const key = "Escape";
      const bindings = [["Ctrl+S", "save"], ["⌘S", "save"]];
      const query = document.querySelector("kbd");
      if (event.key === "Enter") cancel();
      node.textContent = "Ctrl+drag copies, Shift+click adds. Press Enter to finish or Escape to cancel. Tab width, current (A).";
      pane.append("Voltage (V)", "Load Baseline (A) and Target (B)", 'Add "Power" (W) to parts', "4 × 5.4 (B)");
      host.info("Click to start.[ {route-bend} changes the corner.][ ({undo})]");
      node.setAttribute("aria-keyshortcuts", "Control+S");
      button.append(WaffleShortcut.render("Escape"));
    """
    assert len(list(problems("app/example.js", bad))) == 7
    assert not list(problems("app/example.js", good))
    assert not list(problems(RENDERER, bad))
    said = """
      node.textContent = "Press Ctrl+S to save";
      host.info("Space flips the corner. Click to add a point.");
      host.info("Placed. " + "Q switches the units.");
      note(`Run the check (T, D) first`);
      note("F8 or Page Up");
      tool.title = "Place a line (L)";
      node.textContent = "Two parts. Show on {doc} (G).";
    """
    assert sentence_keys("app/example.js", said) == [2, 3, 4, 5, 7, 8]
    assert sentence_keys("app/index.html", '<b title="Place via (P, V)">x</b><p>Press Q to go on.</p>') == [1, 1]
    assert not sentence_keys("app/example.js", good)
    for text in ("while moving (M S or M D)", "release Ctrl to switch", "Space: rotate, Tab: edit", "Use F5 to refresh.", "Rotate (Space)", "Type 5 to follow",
                 "F2 renames it", "Press the L key", "Press r to rotate", "Press {route-bend} or Q to go on", "Click, and Q switches units"):
        assert sentence_keys("app/example.js", repr(text)), text
    for text in ("Layer A shows copper", "Pin A shows one", "Net Z starts here", "Use A and B", "Release the button to place", "Type: resistor"):
        assert not sentence_keys("app/example.js", repr(text)), text
    assert list(run_on("app/example.js", """a("Start a route[, then press {x-y}|first] to go.");\nb("Go.[ {x-y} turns.] Now[ ({x-y})].");\nc("Go [{x-y}] now.");""")) == [1, 3]
    ids = command_ids(['K.registerCommand({id: "route-bend"}); K.registerCommand({id: "undo", key: "bus-next"});'])
    assert not list(unknown_commands("app/example.js", good + 'info("[{bus:next}] {name}[ {n}]", {n: 2})', ids))
    assert [name for _, name in unknown_commands("app/example.js", 'info("A.[ {route-bnd} turns.][ ({redo})]")', ids)] == ["redo", "route-bnd"]
    assert len(list(problems("app/index.html", "<kbd>F1</kbd><span>⇧⌘S</span>"))) == 2
    assert len(list(problems("app/example.css", 'kbd.key{padding:0}.x::after{content:"Ctrl+S"}'))) == 2
    menus_bad = r"""
      M.popup(ctx, [{label: "Rename", run: () => { rename(); }, shortcut: "F2"},
        {shortcut: "Mod+D", enabled: ok, label: "Duplicate"}]);
    """
    menus_good = r"""
      M.popup(ctx, [{label: "Rename", action: "views-rename", run: () => { rename(); }}]);
      const [before, after] = t(id, {shortcut: marker}).split(marker);
      // {label: "Rename", shortcut: "F2"}
      const doc = "{label: 'Rename', shortcut: 'F2'}";
    """
    assert list(menu_shortcuts(menus_bad)) == [2, 3]
    assert not list(menu_shortcuts(menus_good))
