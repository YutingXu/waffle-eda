#!/usr/bin/env python3
"""Unit tests for scripts/i18n-extract.py's parsing. Run: python3 tests/maintenance/i18n-extract.py

  * DEFINE reads a whole WaffleI18n.define({...}) table: a "}" or "})" inside a string value, a
    comment, or an apostrophe-quoted string does not end the table early (it used to stop at the
    first "})", so "Filters ({count})" silently dropped every later key).
  * the key/value pairs come out with their placeholders intact.
  * the commands.json files give command titles, menu captions and categories.
Prints "i18n-extract tests: ok" and exits 0, or lists the failures and exits 1.
"""
import importlib.util
import json
import os
import re
import sys
import tempfile

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
SCRIPTS = os.path.join(ROOT, "scripts")
sys.path.insert(0, SCRIPTS)
spec = importlib.util.spec_from_file_location("i18n_extract", os.path.join(SCRIPTS, "i18n-extract.py"))
X = importlib.util.module_from_spec(spec)
spec.loader.exec_module(X)

failures = []


def table(src):
    """[(key, English)] of every define() table in src, as the extractor reads them."""
    out = []
    for m in X.DEFINE.finditer(src):
        out += [(k, v) for k, v in re.findall(r'"([\w.-]+)"\s*:\s*' + X.STR, m.group(1))]
    return out


def check(name, got, want):
    if got != want:
        failures.append("%s:\n  got  %r\n  want %r" % (name, got, want))


check("placeholder before a closing parenthesis",
      table('const t = WaffleI18n.define({"a.filters": "Filters ({count})", "a.more": "{n} more"});'),
      [("a.filters", "Filters ({count})"), ("a.more", "{n} more")])
check("braces and parentheses inside values",
      table('WaffleI18n?.define?.({\n  "b.one": "Use {x}) or })",\n  // a comment with "quotes" and })\n  "b.two": "Two"\n})'),
      [("b.one", "Use {x}) or })"), ("b.two", "Two")])
check("escaped quotes and a block comment",
      table('globalThis.WaffleI18n.define({"c.q": "Say \\"hi\\" ({who})", /* } */ "c.r": \'ignored}\', "c.s": "S"})'),
      [("c.q", 'Say \\"hi\\" ({who})'), ("c.s", "S")])
check("two tables in one file stay separate",
      table('WaffleI18n.define({"d.a": "A ({x})"}); f(); WaffleI18n.define({"d.b": "B"});'),
      [("d.a", "A ({x})"), ("d.b", "B")])
check("an unterminated table matches nothing",
      table('WaffleI18n.define({"e.a": "A"'), [])

with tempfile.TemporaryDirectory() as folder:
    app = os.path.join(folder, "app")

    def state(owner, commands, **more):
        path = os.path.join(app, owner)
        os.makedirs(path, exist_ok=True)
        with open(os.path.join(path, "commands.json"), "w", encoding="utf-8") as f:
            json.dump({"commands": [{"category": "Routing", **row} for row in commands], **more}, f)

    state("shell/commands-keymap", [
        {"command": "right", "title": "Right", "param": "]", "titles": {"pcb": "Board ]"}, "short": "Go ]"},
        {"command": "nudge", "title": "Nudge", "action": "nudge-by", "param": [1, 0]},
        {"command": "after", "title": "After"},
    ], categories=["Routing"])
    state("packages/one", [{"command": "single", "title": "Single", "action": "other"}])
    old_root, old_app = X.ROOT, X.APP
    X.ROOT, X.APP = folder, app
    try:
        catalogue = X.Catalogue()
        check("a command names its action, not when it runs it with a parameter",
              X.harvest_commands(catalogue), {"after": ("After", {}), "other": ("Single", {})})
        check("where a command's title comes from", catalogue.where().get("cmd.single"), ["app/packages/one/commands.json:1"])
        state("packages/two", [{"command": "after", "title": "After"}])
        try:
            X.harvest_commands(X.Catalogue())
        except SystemExit as error:
            check("an identical duplicate command ID is rejected", "duplicate command after" in str(error), True)
        else:
            failures.append("the caption authority accepted a duplicate command ID")
    finally:
        X.ROOT, X.APP = old_root, old_app
    check("the commands of the shell and of a package are harvested",
          catalogue.messages(), {
              "category.routing": "Routing",
              "cmd.after": "After",
              "cmd.nudge": "Nudge",
              "cmd.right": "Right",
              "cmd.right.pcb": "Board ]",
              "cmd.right.short": "Go ]",
              "cmd.single": "Single",
          })

catalogue = X.Catalogue()
X.harvest_plurals(catalogue, '''const count = (n, one, many = one + "s") => globalThis.WaffleI18n?.plural?.(n, one, many) ?? n + one;
    say(count(n, "PDF file")); say(WaffleI18n.plural(pins.length, "pin") + ", " + globalThis.WaffleI18n.plural(n, "tip is", "tips are"));
    say(WaffleI18n.plural(n, noun)); say(other.plural(n, "net"));''', "app/x.js", {})
check("counted nouns are harvested from a local helper and from direct calls",
      catalogue.messages(), {
          "plural.pdf_file": "{count, plural, one {# PDF file} other {# PDF files}}",
          "plural.pin": "{count, plural, one {# pin} other {# pins}}",
          "plural.tip_is": "{count, plural, one {# tip is} other {# tips are}}",
      })

row = '<button role="menuitem" data-action="right"%s>%s</button>'
names = {"right": ("Board < right & up", {"schematic": "Sheet right"})}
check("a menu row says the command's name and is marked when the kinds of document name it differently",
      X.project_command_labels(row % ("", "Old caption"), names),
      row % (" data-kind-label", "Board &lt; right &amp; up"))
check("a row for one kind of document says the name for that kind",
      X.project_command_labels(row % (' data-scope="schematic" data-kind-label', "Old caption"), names),
      row % (' data-scope="schematic"', "Sheet right"))
check("a row that is no registry command keeps its caption",
      X.project_command_labels(row % ("", "Old caption"), {}), row % ("", "Old caption"))

statuses = '''
    host.info("Ready.");
    host.info(first ? "First choice." : second ? "Second choice." : "Last choice.");
    host.info(count ? "Changed " + count + (count === 1 ? " step" : " steps")
                    : "No changes (yet): continue?");
    host.info(message("Helper argument."));
    other.info("Other destination.");
'''
check("routing statuses use complete messages, including conditional branches",
      [m.group(1) for m in X.status_choices(statuses)],
      ["Ready.", "First choice.", "Second choice.", "Last choice.", "No changes (yet): continue?"])

check("WaffleKernelHost.define tables are harvested by i18n-extract",
      table('const t = WaffleKernelHost.define({"kh.title": "Kernel title", "kh.sub": "Sub {n}"});'),
      [("kh.title", "Kernel title"), ("kh.sub", "Sub {n}")])

if failures:
    print("i18n-extract tests: %d failure(s)" % len(failures))
    for f in failures:
        print(" ", f)
    sys.exit(1)
print("i18n-extract tests: ok")
