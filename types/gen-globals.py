#!/usr/bin/env python3
"""Generate member lists for Waffle's internal JavaScript globals, and check that types/globals.d.ts declares them all.

    python3 types/gen-globals.py OUT.d.ts   # write `interface WaffleGenerated {...}` to OUT.d.ts
    python3 types/gen-globals.py --check    # every globalThis.WaffleX in app/ is declared in globals.d.ts
    python3 types/gen-globals.py --add      # add the missing ones to globals.d.ts (as WaffleGen)
    python3 types/gen-globals.py --draft    # print a `declare var` line for every global (first draft)

Each app/*.js module is a "use strict" IIFE that ends `return {a, b, c: ..., d() {...}};` (or
`return Object.freeze({...})`). The member names of that object are read here, so a typed
caller that misspells `WaffleBOM.normaliseView` fails the type check. Members are typed `any`;
modules that matter get a hand-written interface in types/*.d.ts instead. A module whose
export cannot be read this way (a spread, a variable, Object.assign...) is left out and its
global stays `any` (see WaffleGen in globals.d.ts).

scripts/typecheck.sh runs this into a temporary folder on every check, so the lists can never
go stale and nothing is written into the repository.
"""
import glob
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP = os.path.join(ROOT, "app")
# A global set at the top level (members read from its IIFE) or inside a function (declared only).
ASSIGN = re.compile(r'^([ \t]*)globalThis\.(Waffle\w*)\s*=(?!=)\s*(\(\s*\(\s*\)\s*=>\s*\{|\(function\s*\(\s*\)\s*\{|\w+;)?', re.M)
# A global that a script sets through another name for globalThis has a second shape (i18n-core.js replaces the shim).
RESET = re.compile(r'\b(?!globalThis\b)[A-Za-z_]\w*\.(Waffle\w*)\s*=(?!=)')
# A script that adds members to another module: Object.assign(globalThis.WaffleX, ...), or a const that holds it.
EXTEND = re.compile(r'Object\.assign\(\s*(?:globalThis\.)?(\w+)\s*(?:\?\?=\s*\{\s*\}\s*)?,\s*')


def scripts():
    """(file, src) of every script of the app, in the order of their paths."""
    skip_dirs = {"vendor", "pdfjs", "notebook-fonts", "presets", "locales", "fab-presets", "node_modules", "extensions"}
    paths = []
    for root, dirs, files in os.walk(APP):
        dirs[:] = sorted(d for d in dirs if d not in skip_dirs)
        for name in sorted(files):
            if name.endswith(".js") and not name.endswith("worker-source.js"):   # (generated bundles repeat other modules)
                paths.append(os.path.join(root, name))
    for path in sorted(paths):
        yield os.path.relpath(path, APP).replace(os.sep, "/"), open(path, encoding="utf-8").read()


def scan_globals():
    """[(name, file, src, start offset of the IIFE body or None)] for every top-level globalThis.WaffleX = ..."""
    out = []
    for base, src in scripts():
        for m in ASSIGN.finditer(src):
            made = m.group(3) and (m.group(3)[-1] == ";" or not m.group(1))
            out.append((m.group(2), base, src, m.end() if made else None))
    return out


def skip_string(src, i):
    q = src[i]
    i += 1
    while i < len(src):
        c = src[i]
        if c == "\\":
            i += 2
            continue
        if q == "`" and c == "$" and src[i + 1:i + 2] == "{":
            i = match_brace(src, i + 1) + 1
            continue
        if c == q:
            return i + 1
        if c == "\n" and q != "`":
            return i + 1
        i += 1
    return i


REGEX_PREV = set("(,=:[!&|?{};+-*%<>~^") | {""}


def skip_regex(src, i):
    i += 1
    cls = False
    while i < len(src):
        c = src[i]
        if c == "\\":
            i += 2
            continue
        if c == "[":
            cls = True
        elif c == "]":
            cls = False
        elif c == "/" and not cls:
            i += 1
            while i < len(src) and (src[i].isalpha()):
                i += 1
            return i
        elif c == "\n":
            return i + 1
        i += 1
    return i


def prev_sig(src, i):
    j = i - 1
    while j >= 0 and src[j] in " \t\r\n":
        j -= 1
    if j < 0:
        return ""
    # keywords after which a slash starts a regex
    m = re.search(r'(\w+)$', src[max(0, j - 10):j + 1])
    if m and m.group(1) in ("return", "typeof", "case", "of", "in", "void", "delete", "throw", "else", "do", "yield", "await"):
        return "("
    return src[j]


def tokens(src, i, end=None):
    """Yield (index, char) of structural characters, skipping strings, comments and regexes."""
    n = len(src) if end is None else end
    while i < n:
        c = src[i]
        if c in "\"'`":
            i = skip_string(src, i)
            continue
        if c == "/" and src[i + 1:i + 2] == "/":
            j = src.find("\n", i)
            i = n if j < 0 else j
            continue
        if c == "/" and src[i + 1:i + 2] == "*":
            j = src.find("*/", i + 2)
            i = n if j < 0 else j + 2
            continue
        if c == "/" and prev_sig(src, i) in REGEX_PREV:
            i = skip_regex(src, i)
            continue
        yield i, c
        i += 1


def match_brace(src, i):
    """Index of the bracket closing the one at src[i]."""
    pairs = {"{": "}", "(": ")", "[": "]"}
    stack = []
    for j, c in tokens(src, i):
        if c in pairs:
            stack.append(pairs[c])
        elif c in ")]}":
            if not stack or stack.pop() != c:
                return -1
            if not stack:
                return j
    return -1


def named_object(src, name):
    """Member names of `const name = {...}`, with those set on it later; None when it is not one readable literal."""
    made = re.findall(rf'\b(?:const|let|var)\s+{name}\s*=', src)
    m = re.search(rf'\b(?:const|let)\s+{name}\s*=\s*(?:Object\.freeze\s*\(\s*)?\{{', src)
    end = match_brace(src, m.end() - 1) if m and len(made) == 1 else -1
    names = members(src[m.end():end]) if end > 0 else None
    if names is None or re.search(rf'\b{name}\s*\[[^\]]*\]\s*=(?!=)|Object\.(?:assign|definePropert\w+)\(\s*{name}\b', src):
        return None
    return list(dict.fromkeys(names + re.findall(rf'\b{name}\.(\w+)\s*=(?![=>])', src)))


def exported(src, body):
    """Member names of the object that a global is assigned: an IIFE returns it, or it has a name. None when unreadable."""
    if src[body - 1] == ";":
        return named_object(src, re.search(r'(\w+);$', src[:body]).group(1))
    close = match_brace(src, body - 1)
    if close < 0:
        return None
    depth, last = 0, None
    for j, c in tokens(src, body, close):
        if c in "{([":
            depth += 1
        elif c in "})]":
            depth -= 1
        elif depth == 0 and c == "r" and src.startswith("return", j) and not (src[j - 1].isalnum() or src[j - 1] in "_$."):
            last = j
    if last is None:
        return None
    m = re.compile(r'return\s+(?:Object\.freeze\s*\(\s*)?(?:(\w+)\s*\)?\s*;?\s*$|\{)').match(src, last, close)
    if not m:
        return None
    if m.group(1):
        return named_object(src[body:close], m.group(1))
    end = match_brace(src, m.end() - 1)
    return None if end < 0 else members(src[m.end():end])


def extensions(sources):
    """[(global, the names a script adds to it, or None when they are unreadable)]."""
    for src in sources:
        yield from ((name, None) for name in RESET.findall(src))
        for m in EXTEND.finditer(src):
            name = m.group(1)
            held = re.search(rf'\bconst\s+{name}\s*=\s*globalThis\.(Waffle\w*)\s*;', src)
            if not name.startswith("Waffle") and not held:
                continue
            end = match_brace(src, m.end()) if src[m.end()] == "{" else -1
            yield held.group(1) if held else name, members(src[m.end() + 1:end]) if end > 0 else None


def members(obj):
    """Top-level member names of an object literal body, or None when it has a spread."""
    names, depth, seg_start, parts = [], 0, 0, []
    for j, c in tokens(obj, 0):
        if c in "{([":
            depth += 1
        elif c in "})]":
            depth -= 1
        elif c == "," and depth == 0:
            parts.append(obj[seg_start:j])
            seg_start = j + 1
    parts.append(obj[seg_start:])
    for part in parts:
        p = re.sub(r'//[^\n]*|/\*.*?\*/', "", part, flags=re.S).strip()
        if not p:
            continue
        if p.startswith("..."):
            return None
        m = (re.match(r'(?:async\s+)?\*?\s*(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*(?:$|:|\()', p)
             or re.match(r'["\']([^"\']+)["\']\s*:', p))
        if not m:
            return None
        if m.group(1) not in names:
            names.append(m.group(1))
    return names


def generate():
    seen, shapes, lines = set(), [], []
    found = scan_globals()
    added = {}
    for name, names in extensions(src for _, src in scripts()):
        added[name] = None if names is None or added.get(name, []) is None else added.get(name, []) + names
    for name, base, src, body in found:
        if name in seen:
            continue
        seen.add(name)
        names, more = exported(src, body) if body is not None else None, added.get(name, [])
        if names is None or more is None:
            continue
        names = list(dict.fromkeys(names + more))
        fields = " ".join(f'"{n}": any;' if not re.match(r'^[A-Za-z_$][\w$]*$', n) else f"{n}: any;" for n in names)
        # A named interface: a report on a member names the module, through whatever variable it is read.
        shapes.append(f"/** app/{base} */\ninterface WaffleModule_{name} {{{fields}}}")
        lines.append(f"  {name}: WaffleModule_{name};")
    # A hand-typed global must name exactly the members its module exports: a member the module
    # gained or lost fails here even while the module itself is not type checked.
    checks = []
    for name, iface in sorted(hand_typed().items()):
        if name in seen and any(l.startswith(f"  {name}: ") for l in "\n".join(lines).split("\n")):
            checks.append(f'type WaffleExportCheck_{name} = [\n'
                          f'  WaffleExpectNone<"{name} exports members {iface} lacks", Exclude<keyof WaffleGenerated["{name}"], keyof {iface}>>,\n'
                          f'  WaffleExpectNone<"{iface} declares members {name} does not export", Exclude<WaffleKnownKeys<{iface}>, keyof WaffleGenerated["{name}"]>>];')
    # The native bridge (native/bridge.js) must not gain a member WaffleHostAPI lacks. Members only
    # some hosts provide (openURL, launchDiff...) are optional there, so the other direction is free.
    bridge = os.path.join(ROOT, "native", "bridge.js")
    if os.path.exists(bridge):
        bsrc = open(bridge, encoding="utf-8").read()
        m = re.search(r'window\.WaffleHost\s*=\s*Object\.freeze\(\{', bsrc)
        end = match_brace(bsrc, m.end() - 1) if m else -1
        names = members(bsrc[m.end():end]) if end > 0 else None
        if names:
            union = " | ".join(f'"{n}"' for n in names)
            checks.append(f'type WaffleExportCheck_WaffleHost = WaffleExpectNone<"native/bridge.js provides members WaffleHostAPI lacks", '
                          f'Exclude<{union}, keyof WaffleHostAPI>>;')
    # Globals not yet in globals.d.ts are declared here so a new module never breaks the check;
    # --check (a note in scripts/typecheck.sh) and --add list and add them.
    have = declared()
    missing = [f'declare var {n}: WaffleGen<"{n}">; // app/{b}, not yet in types/globals.d.ts'
               for n, b in sorted({(n, b) for n, b, _, _ in scan_globals() if n not in have})]
    return ("// Generated by types/gen-globals.py from the app/*.js exports. Do not edit.\n"
            + "\n".join(missing) + "\n"
            + "\n".join(shapes) + "\ninterface WaffleGenerated {\n" + "\n".join(lines) + "\n}\n"
            "type WaffleKnownKeys<T> = keyof {[K in keyof T as string extends K ? never : number extends K ? never : K]: 0};\n"
            "type WaffleExpectNone<Message extends string, Keys extends never> = [Message, Keys];\n" + "\n".join(checks) + "\n")


def hand_typed():
    """{global: interface} for globals declared with their own interface rather than WaffleGen."""
    text = "\n".join(open(p, encoding="utf-8").read() for p in glob.glob(os.path.join(ROOT, "types", "*.d.ts")))
    return {n: t for n, t in re.findall(r'^\s*declare\s+var\s+(Waffle\w*)\s*:\s*(\w+)\s*;', text, re.M) if n != "WaffleHost"}


def declared():
    text = "\n".join(open(p, encoding="utf-8").read() for p in glob.glob(os.path.join(ROOT, "types", "*.d.ts")))
    return set(re.findall(r'^\s*(?:declare\s+)?var\s+(Waffle\w*)\s*:', text, re.M))


def main():
    args = sys.argv[1:]
    if args == ["--check"]:
        have = declared()
        globals_found = scan_globals()
        if not any(name == "Waffle" for name, _, _, _ in globals_found):
            sys.exit("gen-globals: could not find the core JavaScript namespace in app/kernel/model/model.js")
        missing = sorted({(n, b) for n, b, _, _ in globals_found if n not in have})
        for n, b in missing:
            print(f'types/globals.d.ts lacks app/{b}\'s global; add:  declare var {n}: WaffleGen<"{n}">;')
        if missing:
            sys.exit(1)
        print(f"gen-globals: every app global is declared ({len(have)})")
    elif args == ["--add"]:
        path = os.path.join(ROOT, "types", "globals.d.ts")
        text = open(path, encoding="utf-8").read().split("\n")
        have = declared()
        new = sorted({(n, b) for n, b, _, _ in scan_globals() if n not in have})
        if not new:
            print("gen-globals: nothing to add")
            return
        anchors = [(i, match[1].lower()) for i, line in enumerate(text)
                   if (match := re.match(r'declare var (Waffle\w*): .*// app/', line))]
        insertions = {}
        for name, source in sorted(new, key=lambda item: item[0].lower()):
            index = next((i for i, existing in anchors if existing > name.lower()), anchors[-1][0] + 1)
            insertions.setdefault(index, []).append(f'declare var {name}: WaffleGen<"{name}">; // app/{source}')
        for index, declarations in sorted(insertions.items(), reverse=True):
            text[index:index] = declarations
        open(path, "w", encoding="utf-8").write("\n".join(text))
        print("gen-globals: added " + ", ".join(n for n, _ in new))
    elif args == ["--draft"]:
        done = set()
        for n, b, _, _ in scan_globals():
            if n not in done:
                done.add(n)
                print(f'declare var {n}: WaffleGen<"{n}">; // app/{b}')
    elif len(args) == 1 and not args[0].startswith("-"):
        with open(args[0], "w", encoding="utf-8") as f:
            f.write(generate())
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
