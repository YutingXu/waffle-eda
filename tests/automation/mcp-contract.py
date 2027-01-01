#!/usr/bin/env python3
"""MCP contract suite: every tool's declaration checked against its behaviour, generated at run time.

Nothing here lists tools. The suite reads what an agent reads, tools/list and list_commands
(detail full, for each run_command command and alias), with the alternatives a tool needs from
its registry (they are published in words, not as a top-level anyOf or oneOf), and derives
every call from those declarations and from one fixture, a copy of mcp/examples/sensor-interface committed to a
fresh Git repository. A tool added tomorrow is covered by the same rules the day it is added.
One server, bound without write access, answers every call through server.tool_result, the
function behind tools/call; the project files must be byte-identical at the end.

The rules. A violation is reported as tool, rule and argument.

C3  The session matches a cold open. After each tool's calls, what the server reads of the
    project (its summary and each document's item total) is unchanged, since the
    server cannot write; at the end it equals a fresh server's reading of the same files.
C5  Twins agree. run_command <alias> equals the tool it forwards to; a one-step pipeline
    equals the direct call; add_items, given the fields its description requires for a kind
    (and the dedicated tool's own values for any it names), proposes the same item as a tool
    that adds one item of that kind; set_values, given the fields another tool set on
    one part, proposes the same change; inspect_part (server.py's copy of
    Waffle.findPart) reaches the same part as move_parts (the engine's) for every key
    form. An alias is held to its tool by this rule alone, since every other rule checks the
    tool. Read results are compared apart from ids, paths,
    hashes, times and edit receipts; edits by their proposal operations.
C6  The declaration agrees with the behaviour.
    minimal   The call with required arguments only, each at the simplest value its schema
              allows (a fixture ID where the argument names a kind of ID), does not fail for
              want of an argument the declaration calls optional, and does not crash.
              Probes that need a working call build on it, completed with the arguments its
              refusal names.
    example   Every item shape a description advertises ({kind:'power', x, y, text, style?})
              and every example an argument's description gives runs as written, optional
              fields omitted. Every item kind a tool accepts runs with exactly the fields the
              model schema (integrations/vscode/schema/waffle.schema.json) requires for it,
              and every accepted kind has a shape in the description.
    id        An ID argument refuses an unknown ID and an ID from another category (document,
              component, item, definition) or of a document kind its description does not
              name. Where the description says "ID or name", the document's name in any letter
              case does what its ID does: it reaches the same documents, or once the document is
              found it gets the same refusal, so a tool with no working call here is tried too.
              The fixture's sheet and board share one name, apart from its letter case, and only
              a tool that takes both may refuse it as ambiguous. An argument that says "ID or
              name" and was never seen to look a document up fails, unless NO_LOOKUP names it.
    refuse    A value the declaration forbids (outside a bound or enum, the wrong type, too
              long, too many entries, a missing required or an unknown field, NaN) is refused.
    crash     No call, permitted or forbidden, crashes or leaks an internal error (crash-full:
              one only a --full probe reaches).
    bound     (--full) Each declared bound and enum value is accepted (a refusal that names
              only another argument is inconclusive); each optional argument alone is accepted or
              refused naming it or the argument it needs. Unbounded numbers get 0, -1 and 1e12.
    describe  A bound or default written in an argument's description equals the schema's.
C7  Every refusal is actionable, judged by actionable() alone: the message names the argument
    (for a nested field, its index and field), quotes what was received (a long string whole
    or by its length, an array by its length, a wrong type by its type), and states what is accepted (the bounds,
    the enum values, the type, the length, the accepted fields, or for an ID its kind or
    where to list valid ones). A message of one or two words, a bare class name, or
    "Invalid ..." / "Not found: ..." with nothing else fails. A refusal that names no
    argument the tool declares fails.
C8  No false all-clear. A check is a tool named for checking (check, valid, lint, erc, drc,
    report, insight, audit, stress, verify, waive) whose result has a verdict (passed, ok,
    clean, valid), counts by check or severity, problem counts, or the rules it checked. When
    the unscoped check finds problems, no unknown ID, other kind of ID, empty selection or free
    filter matching nothing may turn its verdict to a pass (an enum filter is a declared
    narrowing); and every check result states what it examined.
C9  Totals against rows. A limit that shortens a list leaves every total unchanged and the
    result says it was truncated; a total beside its only list equals the list's length
    when nothing was truncated.

Tiers. The default run makes every call the declarations say must be refused (most stop in
the argument validator), the minimal calls, examples, IDs, C5, C8 and C9. --full adds every
in-range bound, enum value and optional argument. The suite prints how many calls it made.

The ratchet. tests/automation/mcp-contract-baseline.txt holds the violations known on main,
one line per tool and rule: tool, rule, the arguments concerned, and why. A violation not in
it fails, naming the tool, argument and rule, with the call and the response. A line that no
longer occurs fails until it is removed, so the file only shrinks. Compared with the file at
MCP_CONTRACT_BASE_REF (default origin/main), a line may not be added or widened, and a tool
that has no line there cannot get one: a new tool must pass every rule.

Run:  python3 -B tests/automation/mcp-contract.py [--full] [--update] [--report FILE] [--only TOOL,...]
      --update rewrites the baseline from this run (read every new line first);
      --report writes every violation with its call and response as JSON;
      --only probes the named tools (run_command:NAME for a command) and judges only their lines.
"""
from collections import defaultdict
import copy
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import traceback
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/support"))
sys.path.insert(0, str(ROOT / "mcp"))
sys.dont_write_bytecode = True
from native_sample import authored_files, make_sample  # noqa: E402
from agent_tool_list import OLD_COMMANDS, current  # noqa: E402
from automation import needed, object_schema  # noqa: E402
import commands  # noqa: E402
from server import TOOLS as SERVER_TOOLS, Server, tool_result  # noqa: E402

BASELINE = ROOT / "tests/automation/mcp-contract-baseline.txt"
MODEL_ITEM = json.loads((ROOT / "integrations/vscode/schema/waffle.schema.json").read_text(encoding="utf-8"))["definitions"]["item"]
FULL = "--full" in sys.argv


def option(name):
    return next((sys.argv[i + 1] for i, a in enumerate(sys.argv[:-1]) if a == name), None)


ONLY = set((option("--only") or "").split(",")) - {""}
FULL_RULES = ("C6.bound", "C6.crash-full")
UNKNOWN_ID = "no-such-id-7"
# Keys of a result that a twin need not reproduce: receipts, files, times.
VOLATILE = {"ms", "elapsed", "proposal_file", "proposal_version", "bytes", "sha256", "command", "tool", "review", "path",
            "output_dir", "changes", "edits", "source_sha256", "file_revision", "mode"}
TRUNCATED = ("next_offset", "next_cursor", "cursor", "has_more", "truncated", "more")
VERDICTS = ("passed", "ok", "clean", "valid")
PROBLEMS = re.compile(r"^(fatal|errors?|warnings?|fail(ed|ing)?|warn|violations|issues|problems|mismatch(es)?|failing_\w+)$")
SEVERITIES = re.compile(r"^(fatal|errors?|warnings?|infos?|hints?|fail|warn|ok|missing|unknown|tips?|advice)$", re.I)
EXAMINED = re.compile(r"^(examined|checked|scanned|sheets|documents_checked|rules_checked|objects|nets_checked|parts_checked)$")
CHECK_NAME = re.compile(r"check|valid|lint|erc|drc|report|insight|audit|stress|verify|^waive")
NOT_TOTALS = {"offset", "limit", "next_offset", "ms", "elapsed", "bytes", "returned", "shown", "page", "proposal_version", "version"}
INTERNAL = re.compile(r"is not an object \(evaluating|Cannot read propert|is not a function|is not defined|\bundefined\b|"
                      r"\[object Object\]|NaN\b|Traceback|Unable to read project or complete the request")
CATEGORIES = {"schematic": "document", "pcb": "document", "sheet part": "component", "board part": "component",
              "designator": "component", "track": "item", "wire": "item", "definition": "definition"}
KIND_WORDS = {"document": ("document", "sheet", "schematic", "board", "layout", "PCB"), "component": ("component", "designator", "part"),
              "item": ("object", "item", "ID"), "definition": ("definition", "library", "part")}
DOCUMENT_BY_NAME = re.compile(r"\b(document|sheet|board|layout|panel|drawing)(?: document)?,?(?: by)? \(?(?:ID(?: or|,) (?:its )?name|name or ID)\b", re.I)
# The arguments with which a call gets as far as looking the document up, where its minimal call does not.
NAME_CALLS = {
    ("edit_drawing", "drawing_id"): {},
    ("delete_objects", "document_id"): {"where": "part where value = \"10k\""},
    ("extract_layout_block", "sheet"): {},
    ("transplant_layout_block", "source.sheet"): {"source": {}},
    ("transplant_layout_block", "schematic_sheet"): {"source": {"components": ["J1"], "include_schematic": True}, "instantiate_schematic": True},
    ("run_output_job", "panel"): {"job": "Everything"},
    ("run_command:related_components", "document_id"): {"op": "hardware"},
}
# Arguments that say "ID or name" and look no document up.
NO_LOOKUP = {
    ("export_drawing", "sheet"): "a page of the drawing, not a sheet of the project",
    ("run_command:panel_report", "document_id"): "declared for every command; this one reads panel_id",
}
LISTERS = ("list_", "find_objects", "project_summary")


# ---------------------------------------------------------------- the one assertion for C7
def shown(value, rule=None):
    """The ways a message may quote a received value."""
    if isinstance(value, bool):
        forms = ["true", "True"]
    elif value is None:
        forms = ["null", "None"]
    elif isinstance(value, float) and value != value:
        forms = ["NaN", "nan"]
    elif isinstance(value, float) and math.isinf(value):
        forms = ["Infinity", "inf"]
    elif isinstance(value, (int, float)):
        forms = {repr(value), json.dumps(value), "%g" % value}
        if float(value).is_integer():
            forms.add(str(int(value)))
        forms = sorted(forms)
    elif isinstance(value, str):
        forms = ([value] if len(value) <= 40 else [value, str(len(value))]) if value else ['""', "empty"]
    else:
        forms = [str(len(value))] if isinstance(value, list) else ["object"]
    if rule == "type":
        forms = forms + [json_type(value)]
    return forms


def json_type(value):
    return ("boolean" if isinstance(value, bool) else "null" if value is None else "integer" if isinstance(value, int)
            else "number" if isinstance(value, float) else "string" if isinstance(value, str) else "array" if isinstance(value, list) else "object")


def mentions(text, word):
    """word appears whole: a number not inside a longer number, a name not inside a longer name."""
    word = str(word)
    if word not in text:  # Python would compile, and keep, a pattern of each over-long value: gigabytes in all
        return False
    if re.fullmatch(r"-?[\d.]+(e[+-]?\d+)?", word):
        return re.search(r"(?<![\w.-])" + re.escape(word) + r"(?![\w]|\.\d)", text) is not None
    return re.search(r"(?<!\w)" + re.escape(word) + r"(?!\w)", text) is not None


def names_path(text, path):
    """The message names the argument: its name, and for a nested field each index on the way."""
    leaf = next((p for p in reversed(path) if isinstance(p, str)), None)
    if leaf is None or not mentions(text, leaf):
        return False
    return all(re.search(r"(\[%d\]|\b(item|index|entry|#)\s*%d\b)" % (p, p), text) for p in path[:-1] if isinstance(p, int))


def actionable(text, path, received=None, accepted=(), *, quote=True, rule=None):
    """C7: the reasons a refusal does not let the caller fix the call; empty when it does.
    path: the argument (a tuple of names and indexes); received: the value given; accepted:
    what must be stated, each entry a word or number, or a tuple of alternatives."""
    reasons = []
    bare = text.strip().strip("'\"")
    if (len(bare.split()) < 3 or re.fullmatch(r"(Invalid|Not found|Error|Bad)\b[^.]*\.?", bare)
            or re.fullmatch(r"\w+(Error|Exception)", bare)):
        reasons.append("bare message")
    if path and not names_path(text, path):
        reasons.append("does not name the argument " + render_path(path))
    if quote and path and not any(mentions(text, form) for form in shown(received, rule)):
        reasons.append("does not quote what was received (%s)" % json.dumps(received, default=str)[:40])
    for want in accepted:
        options = want if isinstance(want, tuple) else (want,)
        if not any(mentions(text, f) or (isinstance(o, str) and len(o) > 3 and o in text)
                   for o in options for f in (shown(o) if isinstance(o, (int, float)) else [str(o)])):
            reasons.append("does not state what is accepted (%s)" % " or ".join(map(str, options))[:80])
    return reasons


def render_path(path):
    out = ""
    for part in path:
        out += "[%d]" % part if isinstance(part, int) else ("." if out else "") + part
    return out or "-"


# ---------------------------------------------------------------- schema helpers
def types_of(schema):
    t = schema.get("type")
    if t is None:
        if "enum" in schema or "const" in schema:
            return sorted({json_type(v) for v in schema.get("enum", [schema.get("const")])})
        return []
    return t if isinstance(t, list) else [t]


def first_branch(schema):
    """The schema with the first alternative of its anyOf or oneOf (the arguments it needs one of) merged in."""
    branch = (schema.get("oneOf") or schema.get("anyOf") or [{}])[0]
    out = {k: v for k, v in schema.items() if k not in ("oneOf", "anyOf")}
    out.update({k: v for k, v in branch.items() if k not in ("required", "properties")})
    out["required"] = list(schema.get("required") or ()) + list(branch.get("required") or ())
    out["properties"] = dict(schema.get("properties") or {}, **{k: dict((schema.get("properties") or {}).get(k, {}), **v)
                                                                 for k, v in (branch.get("properties") or {}).items()})
    return out


def declared(server, name, published):
    """The schema a tool is validated against, with the alternatives it needs (needs()) that tools/list and
    list_commands state in words rather than as a top-level anyOf or oneOf."""
    command = name.partition("run_command:")[2]
    if command.startswith("butter."):
        return published  # a Butter contract declares no alternatives
    if command:
        return commands.schema(command, server.automation)
    if name in server.automation.tools:
        return server.automation.schema(name)
    spec = next(t for t in SERVER_TOOLS if t[0] == name)
    return object_schema(spec[2], spec[3])


def walk(schema, path=()):
    """(path, schema) for every named property reachable through objects and the first array element."""
    for key, sub in (schema.get("properties") or {}).items():
        if not isinstance(sub, dict):
            continue
        yield path + (key,), sub
        if isinstance(sub.get("items"), dict):
            yield from walk(sub["items"], path + (key, 0))
        elif sub.get("properties"):
            yield from walk(sub, path + (key,))


def set_path(base, path, value, fx, root):
    """A copy of base with value at path, building any missing container minimally."""
    out = copy.deepcopy(base)
    node, schema = out, root
    for i, part in enumerate(path[:-1]):
        schema = schema["items"] if isinstance(part, int) else schema["properties"][part]
        want = list if isinstance(path[i + 1], int) else dict
        if isinstance(part, int):
            while len(node) <= part:
                node.append(None)
        current = node[part] if isinstance(part, int) or part in node else None
        if not isinstance(current, want):
            current = fx.simplest(schema, part if isinstance(part, str) else "")
            current = current if isinstance(current, want) else want()
            node[part] = current
        node = current
    node[path[-1]] = value
    return out


def get_path(value, path):
    for part in path:
        value = value[part]
    return value


def has_path(value, path):
    try:
        get_path(value, path)
        return True
    except (KeyError, IndexError, TypeError):
        return False


def variant(value, n):
    """The n-th distinct value like value (for arrays of unique items)."""
    if n and isinstance(value, str):
        return value + str(n)
    if n and isinstance(value, (int, float)) and not isinstance(value, bool):
        return value + n
    return value


# ---------------------------------------------------------------- the fixture and its calls
class Outcome:
    def __init__(self, ok, result=None, text=""):
        self.ok, self.result, self.text = ok, result, text

    def refusal(self):
        """The message of a refusal: an error, or a result that carries only a diagnostic."""
        if not self.ok:
            return self.text
        r = self.result if isinstance(self.result, dict) else {}
        inner = r.get("untrusted_design_text") if isinstance(r.get("untrusted_design_text"), dict) else {}
        diagnostic = r.get("diagnostic") or inner.get("diagnostic")
        if r.get("complete") is False and isinstance(diagnostic, dict):
            return diagnostic.get("message") or json.dumps(diagnostic)
        return None

    def __repr__(self):
        return json.dumps(self.result, default=str)[:600] if self.ok else self.text[:600]


class Decl:
    """One declared tool, or one run_command command as list_commands declares it: what it publishes, and the
    schema it is validated against (declared)."""
    def __init__(self, server, name, description, published, command=None, alias_of=None):
        self.name, self.description, self.published, self.command, self.alias_of = name, description, published, command, alias_of
        self.schema = declared(server, name, published) if server is not None else published
        self.props = self.schema.get("properties") or {}

    def request(self, args):
        return (self.name, args) if self.command is None else ("run_command", {"command": self.command, "args": args})


class Fixture:
    """The sample project in a fresh Git repository, one server bound to it, and its vocabulary of IDs."""
    def __init__(self, namesakes=False):
        self.temp = tempfile.TemporaryDirectory(prefix="waffle-mcp-contract-")
        self.dir = Path(self.temp.name)
        self.path = make_sample(self.dir, "Sensor.waffle")
        if namesakes:  # the sheet takes the board's name in other capitals, and there are a panel and a drawing
            text = self.path.read_text(encoding="utf-8")
            self.path.write_text(text.replace("Analog front end", "Sensor Board"), encoding="utf-8")
            (self.dir / "Analog front end.wsch").rename(self.dir / "Sensor Board.wsch")
            author = Server(self.path, allow_write=True)
            author.call("panelize", {"mode": "write"})
            author.call("edit_drawing", {"mode": "write", "create": {"template": "fabrication"}})
            author.close()
        git = ["git", "-C", str(self.dir), "-c", "user.name=Contract", "-c", "user.email=contract@example.invalid", "-c", "commit.gpgsign=false"]
        for step in (["init", "-q"], ["add", "-A"], ["commit", "-q", "-m", "fixture"]):
            subprocess.run(git + step, check=True, capture_output=True)
        self.before = authored_files(self.dir)
        self.server = Server(self.path)
        self.calls = 0
        docs = self.ok("list_documents", {})["documents"]
        self.docs = {d["kind"]: d for d in reversed(docs)}  # the first document of each kind
        sch, pcb = self.docs["schematic"]["id"], self.docs["pcb"]["id"]
        parts = {k: self.ok("list_components", {"document_id": self.docs[k]["id"]})["items"] for k in ("schematic", "pcb")}
        first = lambda doc, kind: self.ok("list_items", {"document_id": doc, "kinds": [kind]})["items"][0]["id"]  # noqa: E731
        self.digest = self.ok("project_summary", {})["file_revision"]
        self.library = self.ok("list_library", {})["items"]
        board_part = next(p for p in parts["pcb"] if p.get("ref"))
        # One ID of every kind the fixture holds, for the ID probes.
        self.ids = {"schematic": sch, "pcb": pcb, "sheet part": parts["schematic"][0]["id"], "board part": board_part["id"],
                    "designator": board_part["ref"], "track": first(pcb, "track"), "wire": first(sch, "wire"),
                    "definition": self.library[0]["id"]}

    def close(self):
        self.server.close()
        self.temp.cleanup()

    def call(self, name, args):
        self.calls += 1
        try:
            block = tool_result(self.server, {"name": name, "arguments": args})
        except Exception:  # serve() answers this with the generic -32603 internal error
            frames = [f for f in traceback.extract_tb(sys.exc_info()[2]) if "/mcp/" in f.filename]
            where = "%s:%d" % (Path(frames[-1].filename).name, frames[-1].lineno) if frames else "?"
            return Outcome(False, text="Unable to read project or complete the request (crash at %s: %s)" % (
                where, traceback.format_exception_only(*sys.exc_info()[:2])[-1].strip()))
        finally:
            if self.server.path != self.path:  # open_project moved the session: put it back
                self.server.call("open_project", {"path": str(self.path)})
        if block["isError"]:
            return Outcome(False, text=block["content"][0]["text"])
        return Outcome(True, json.loads(block["content"][0]["text"]))

    def ok(self, name, args):
        out = self.call(name, args)
        if not out.ok:
            raise AssertionError("fixture call %s failed: %s" % (name, out))
        return out.result

    def reached(self, out):
        """The fixture documents a result names."""
        return {d["id"] for d in self.docs.values() if json.dumps(d["id"]) in json.dumps(out.result)}

    def id_kinds(self, decl, key, schema):
        """The kinds of fixture ID an argument's name and description say it takes, or None if it takes none."""
        k, d = key.lower(), (schema.get("description") or "").lower()
        if "enum" in schema or "const" in schema or not {"string", "array"} & set(types_of(schema)):
            return None
        if "document" in k or k in ("sheet", "sheet_id", "board"):
            if "sheet" in k:
                return {"schematic"}
            said = {kind for kind, words in (("schematic", ("sheet", "schematic")), ("pcb", ("pcb", "board", "layout")))
                    if any(re.search(r"\b" + w, d) for w in words)}
            return said or {"schematic", "pcb"}
        if "component" in k or k in ("part", "part_id"):
            return {"sheet part", "board part", "designator"}
        if k in ("designator", "designators") and not re.match(r"(place|add|create)_", decl.name.split(":")[-1]):
            return {"designator"}
        if k in ("def_id", "def", "definition", "definition_id"):
            return {"definition"}
        if k in ("item_id", "ids", "object_id", "item_ids", "within_ids") or (k == "id" and not d):
            return {"sheet part", "board part", "track", "wire"}
        return None

    def document_kinds(self, decl, key, schema):
        """The kinds of document to try an argument with, and whether its description says it takes a name."""
        said = DOCUMENT_BY_NAME.search(schema.get("description") or "")
        if said and said[1].lower() in ("panel", "drawing"):
            return (said[1].lower(),), True
        both = ("schematic", "pcb")
        return both if said or set(both) & (self.id_kinds(decl, key, schema) or set()) else (), bool(said)

    def candidates(self, decl, key, schema):
        """Fixture values for an argument that names a kind of ID or a net, best first."""
        if schema.get("pattern") == "^[0-9a-f]{64}$":
            return [self.digest]
        kinds = self.id_kinds(decl, key, schema)
        array = "array" in types_of(schema)
        if kinds is not None:
            values = [v for k, v in self.ids.items() if k in kinds]
            return [[v] for v in values] if array else values
        if key in ("net", "nets"):  # with as many board nets as the array takes at least (route_bus takes two)
            return [["GND", "VDD", "VIN"][:max(1, schema.get("minItems", 1))]] if array else ["GND"]
        return []

    def simplest(self, schema, key, decl=None):
        """The simplest value a schema allows; a fixture value where the argument names an ID."""
        if "const" in schema:
            return schema["const"]
        if "enum" in schema:
            return schema["enum"][0]
        if schema.get("oneOf") or schema.get("anyOf"):
            return self.simplest(first_branch(schema), key, decl)
        found = self.candidates(decl, key, schema) if decl is not None else []
        if found:
            return found[0]
        kind = ([t for t in types_of(schema) if t != "null"] or ["object"])[0]
        if kind == "string":
            return "a" * max(1, schema.get("minLength", 0))
        if kind in ("integer", "number"):
            low, high = schema.get("minimum"), schema.get("maximum")
            value = 0 if low is None or low <= 0 else (math.ceil(low) if kind == "integer" else low)
            return value if high is None or value <= high else high
        if kind == "boolean":
            return False
        if kind == "array":
            items = schema["items"] if isinstance(schema.get("items"), dict) else {}
            return [variant(self.simplest(items, key[:-1] if key.endswith("s") else key, decl), n) for n in range(schema.get("minItems", 0))]
        if kind == "object":
            props = schema.get("properties") or {}
            return {k: self.simplest(props[k], k, decl) for k in schema.get("required", ()) if k in props}
        return None

    def minimal(self, decl):
        """The minimal call (the required arguments and those of the first alternative the schema says it
        needs), then the same with the fixture's other values for its required IDs."""
        schema = first_branch(decl.schema)
        props, required = schema["properties"], list(dict.fromkeys(schema.get("required") or ()))
        base = {k: self.simplest(props[k], k, decl) for k in required if k in props}
        options = [base]
        for k in required:
            options += [dict(base, **{k: alt}) for alt in self.candidates(decl, k, props.get(k, {}))[1:3]]
        return options


# ---------------------------------------------------------------- description parsing
def shapes(description):
    """{kind: [(field, required, literal)]} for every {kind:'x', field, field?, ...} shape a description advertises."""
    out = {}
    for m in re.finditer(r"((?:\w+ and )?\w+) \{kind(?::'(\w+)')?", description):
        depth, i = 1, m.end()
        while i < len(description) and depth:
            depth += {"{": 1, "}": -1}.get(description[i], 0)
            i += 1
        fields = []
        for token in split_top(description[m.end():i - 1]):
            name = re.match(r"\s*(\w+)(\?)?", token)
            if not name or not name.group(1):
                continue
            literal = re.match(r"\s*:\s*'([^']*)'", token[name.end():])
            fields.append((name.group(1), not name.group(2), literal.group(1) if literal else None))
        for kind in [m.group(2)] if m.group(2) else m.group(1).split(" and "):
            out[kind] = fields
    return out


def split_top(text):
    depth, cur, parts = 0, "", []
    for ch in text:
        depth += {"{": 1, "[": 1, "(": 1, "}": -1, "]": -1, ")": -1}.get(ch, 0)
        if ch == "," and depth == 0:
            parts.append(cur)
            cur = ""
        else:
            cur += ch
    return [p for p in parts + [cur] if p.strip()]


def examples(description):
    """The examples an argument's description gives after e.g., for example or Examples:."""
    m = re.search(r"(?:e\.g\.|for example|Examples?:)\s*(.+?)(?:\.\s|\.$|$)", description or "")
    if not m:
        return []
    text = re.sub(r"\s*\([^)]*\)\s*$", "", m.group(1))
    if text.startswith("["):
        try:
            return [json.loads(part) for part in re.split(r"\s+or\s+", text)]
        except ValueError:
            return []
    parts = text.split(";") if ";" in text else re.split(r",\s+|\s+or\s+", text)
    return [unquote(p.strip()) for p in parts if p.strip()]


def unquote(text):
    text = text[:-1] if text.endswith(")") and text.count(")") > text.count("(") else text
    return text[1:-1] if len(text) > 1 and text[0] == text[-1] and text[0] in "'\"" else text


def stated_bounds(description):
    """Bounds and a default an argument's description writes in words: {minimum, maximum, default}."""
    found, d = {}, description or ""
    for key, pattern in (("maximum", r"\b(?:max(?:imum)?|at most|up to)\s*(-?\d+(?:\.\d+)?)\b"),
                         ("minimum", r"\b(?:min(?:imum)?|at least)\s*(-?\d+(?:\.\d+)?)\b"),
                         ("default", r"\bdefault:?\s*(-?\d+(?:\.\d+)?)\b")):
        m = re.search(pattern, d, re.I)
        if m:
            found[key] = float(m.group(1))
    return found


# ---------------------------------------------------------------- result shapes
def leaves(value, path=()):
    """(path, number) for every number in a result outside lists."""
    if isinstance(value, dict):
        for k, v in value.items():
            if isinstance(v, bool) or k in NOT_TOTALS or k.endswith("_ms"):  # timings
                continue
            if isinstance(v, (int, float)):
                yield path + (k,), v
            elif isinstance(v, dict):
                yield from leaves(v, path + (k,))


def lists(value, path=()):
    if isinstance(value, dict):
        for k, v in value.items():
            if isinstance(v, list):
                yield path + (k,), v
            elif isinstance(v, dict):
                yield from lists(v, path + (k,))


def dicts(value, path=()):
    if isinstance(value, dict):
        yield path, value
        for k, v in value.items():
            if k != "untrusted_design_text":
                yield from dicts(v, path + (k,))


def truncation_stated(value):
    # next_offset 0 (limit 0) still says there is more.
    return isinstance(value, dict) and (any(value.get(k) not in (None, False, 0, "") or k == "next_offset" and type(value.get(k)) is int for k in TRUNCATED)
                                        or any(truncation_stated(v) for v in value.values()))


def verdict(result):
    """True (passed), False (problems found) or None (not a check result)."""
    if not isinstance(result, dict):
        return None
    for key in VERDICTS:
        if isinstance(result.get(key), bool):
            return result[key]
    counts = result.get("counts")
    severity = isinstance(counts, dict) and counts and all(SEVERITIES.match(k) for k in counts)
    problems = [v for k, v in result.items() if PROBLEMS.match(k) and type(v) is int]
    if not (severity or problems or "by_check" in result or "rules_checked" in result):
        return None
    total = sum(problems) + (sum(v for k, v in counts.items() if PROBLEMS.match(k)) if severity else 0)
    return total == 0 and not result.get("total")


def states_examined(result, something=False):
    """The result says what it examined (with something: a count above zero)."""
    def count(v):
        return v > 0 if type(v) is int else isinstance(v, dict) and any(type(x) is int and x > 0 for x in v.values())
    return any(EXAMINED.match(k) and type(v) in (int, dict) and (not something or count(v)) for _, d in dicts(result) for k, v in d.items())


STAMPS = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{64}|\d{4}-\d\d-\d\dT[\d:.]+Z?")


def normal(value):
    """A result without receipts, ids, hashes, times and paths, for comparing twins."""
    if isinstance(value, dict):
        return {STAMPS.sub("<id>", k): normal(v) for k, v in value.items() if k not in VOLATILE and not k.endswith("_ms")}
    if isinstance(value, list):
        return [normal(v) for v in value]
    if isinstance(value, str):
        value = STAMPS.sub("<id>", value)
        return "<path>" if value.startswith("/") else value
    return value


def operations(result):
    """The operations of the proposal an edit wrote, without ids, in a stable order; None without a proposal."""
    path = (result or {}).get("proposal_file") if isinstance(result, dict) else None
    if not path or not Path(path).is_file():
        return None
    proposal = json.loads(Path(path).read_text(encoding="utf-8"))
    out = []
    for op in proposal.get("ops") or proposal.get("changes") or []:
        op = {k: v for k, v in op.items() if k != "after_id" and not (k == "id" and op.get("op") == "add")}
        if isinstance(op.get("value"), dict):
            op["value"] = {k: v for k, v in op["value"].items() if k != "id"}
        out.append(normal(op))
    return sorted(out, key=lambda o: json.dumps(o, sort_keys=True))


def diff(a, b, path=""):
    if isinstance(a, dict) and isinstance(b, dict):
        for k in sorted(set(a) | set(b)):
            if a.get(k) != b.get(k):
                return diff(a.get(k), b.get(k), path + "." + k)
    return "%s: %s against %s" % (path or "value", json.dumps(a, default=str)[:60], json.dumps(b, default=str)[:60])


# ---------------------------------------------------------------- forbidden and allowed values
def forbidden(schema):
    """(value, rule, accepted) for each value the declaration says must be refused."""
    kinds, out = types_of(schema), []
    if "enum" in schema:
        values = schema["enum"]
        return [("zz-not-an-option", "enum", [tuple(values)] if len(values) > 12 else values)]
    numeric = {"integer", "number"} & set(kinds)
    if kinds and "string" not in kinds and "null" not in kinds:
        out.append(("zz", "type", [tuple(kinds)]))
    elif kinds and not numeric:
        out.append((7, "type", [tuple(kinds)]))
    if numeric:
        bounds = [schema[b] for b in ("minimum", "maximum") if b in schema]
        out += [(schema[b] + step, "range", bounds) for b, step in (("minimum", -1), ("maximum", 1)) if b in schema]
        if "number" not in kinds:
            out.append((1.5, "type", ["integer"]))
        out.append((float("nan"), "type", [("number", "integer", "finite")]))
    if "string" in kinds:
        if "maxLength" in schema:
            out.append(("a" * (schema["maxLength"] + 1), "length", [schema["maxLength"]]))
        if schema.get("minLength", 0) > 1:
            out.append(("a" * (schema["minLength"] - 1), "length", [schema["minLength"]]))
        if schema.get("pattern"):
            invalid = "   " if schema["pattern"] == r"\S" else "zz zz"
            out.append((invalid, "format", [(schema["pattern"], "hex", "UUID", "SHA-256", "colour", "color")]))
    if "array" in kinds and schema.get("maxItems", 1 << 30) <= 5000:
        out.append((["a%d" % i for i in range(schema["maxItems"] + 1)], "count", [schema["maxItems"]]))
    return out


def allowed(schema, fx, decl, path):
    """(value, label) for each value the declaration allows, for the --full tier."""
    kinds = types_of(schema)
    out = [(v, "the enum value %s" % v) for v in schema.get("enum", ())]
    if {"integer", "number"} & set(kinds) and "enum" not in schema:
        bounded = [b for b in ("minimum", "maximum") if b in schema]
        out += [(schema[b], "the %s %s" % (b, schema[b])) for b in bounded]
        out += [] if bounded else [(v, "the unbounded value %s" % v) for v in (0, -1, 10 ** 12)]
    if len(path) == 1 and not out:
        out.append((fx.simplest(schema, path[0], decl), "the optional argument alone"))
    return out


# ---------------------------------------------------------------- the probes
class Contract:
    def __init__(self, fx):
        self.fx = fx
        self.found = defaultdict(list)  # (tool, rule) -> [(argument, detail, call, response)]
        self.base = {}  # tool -> (args, outcome) of a working call
        self.checks = {}  # tool -> the unscoped check result
        self.paging = {}  # tool -> the pagination fields its result uses
        self.found_by_name = set()  # (tool, argument) that found a document by its name
        self.never_named = set()  # (tool, argument) that says it does, and never got as far
        self.decls = [Decl(fx.server, t["name"], t["description"], t["inputSchema"]) for t in fx.server.tool_list()]
        for c in fx.ok("list_commands", {"detail": "full"})["commands"]:
            self.decls.append(Decl(fx.server, "run_command:" + c["command"], c.get("description", ""), c["schema"], c["command"], c.get("tool")))
        self.by_name = {d.name: d for d in self.decls}
        self.full_probe = False  # a crash only the --full probes reach is a C6.crash-full line
        self.decls = [d for d in self.decls if not ONLY or d.name in ONLY]

    def flag(self, decl, rule, argument, detail, args=None, outcome=None):
        call = None if args is None else json.dumps(dict(zip(("name", "arguments"), decl.request(args))), default=str)[:500]
        self.found[decl.name, rule].append((argument or "-", detail, call, None if outcome is None else repr(outcome)))

    def run(self, decl, args):
        out = self.fx.call(*decl.request(args))
        text = out.refusal()
        if text and INTERNAL.search(text):
            self.flag(decl, "C6.crash-full" if self.full_probe else "C6.crash", "-", "an internal error reaches the caller", args, out)
        return out

    def named(self, decl, text, args):
        """Top-level declared arguments a message names: (given, not given)."""
        names = [k for k in decl.props if mentions(text, k)]
        return [k for k in names if k in args], [k for k in names if k not in args]

    def judge(self, decl, rule, path, out, args, received=None, accepted=(), quote=True):
        """A refusal the declaration requires: it must happen (C6.refuse) and be actionable (C7)."""
        text = out.refusal()
        if text is None:
            self.flag(decl, "C6.refuse", render_path(path), "accepts %s %s" % (rule, json.dumps(received, default=str)[:60]), args, out)
            return
        given, _ = self.named(decl, text, args)
        if given and path[0] not in given:
            return  # refused for another argument of the base call: inconclusive
        reasons = actionable(text, path, received, accepted, quote=quote, rule=rule)
        if reasons:
            self.flag(decl, "C7." + rule, render_path(path), "; ".join(reasons), args, out)

    # ---- C6 minimal, and the working call every other probe builds on
    def probe_minimal(self, decl):
        tries = self.fx.minimal(decl)
        for args in tries:
            out = self.run(decl, args)
            if out.ok and out.refusal() is None:
                self.base[decl.name] = (args, out)
                return
        args, out = tries[-1], out
        text = out.refusal()
        given, missing = self.named(decl, text, args)
        if missing and not given:
            self.flag(decl, "C6.minimal", "+".join(sorted(missing)), "refused for want of an argument the declaration calls optional", args, out)
            for extra in [[k] for k in missing] + [missing]:
                completed = dict(args, **{k: self.fx.simplest(decl.props[k], k, decl) for k in extra})
                retry = self.run(decl, completed)
                if retry.ok and retry.refusal() is None:
                    self.base[decl.name] = (completed, retry)
                    break
        elif not given:
            self.flag(decl, "C7.minimal", "-", "the refusal of the minimal call names no argument the tool declares", args, out)

    # ---- C6 refuse and C7: values the declaration forbids
    def probe_forbidden(self, decl):
        root = decl.schema
        base = self.base.get(decl.name, (self.fx.minimal(decl)[0],))[0]
        for req in root.get("required") or ():
            if req in base:
                schema = decl.props.get(req, {})
                args = {k: v for k, v in base.items() if k != req}
                self.judge(decl, "required", (req,), self.run(decl, args), args, quote=False,
                           accepted=[tuple(map(str, schema.get("enum", ()))) or tuple(types_of(schema)) or (req,)])
        if root.get("additionalProperties") is False:
            args = dict(base, zz_unknown=1)
            self.judge(decl, "unknown", ("zz_unknown",), self.run(decl, args), args, quote=False,
                       accepted=[tuple(sorted(decl.props)[:3])] if decl.props else ())
        for path, schema in walk(root):
            for value, rule, accepted in forbidden(schema):
                args = set_path(base, path, value, self.fx, root)
                self.judge(decl, rule, path, self.run(decl, args), args, value, accepted)

    # ---- C6 bound (--full): what the declaration allows
    def probe_allowed(self, decl):
        if decl.name not in self.base:
            return
        base = self.base[decl.name][0]
        for path, schema in walk(decl.schema):
            for value, label in allowed(schema, self.fx, decl, path):
                if has_path(base, path) and get_path(base, path) == value:
                    continue
                args = set_path(base, path, value, self.fx, decl.schema)
                out = self.run(decl, args)
                text = out.refusal()
                if text is None:
                    continue
                given, missing = self.named(decl, text, args)
                if label == "the optional argument alone":
                    if not names_path(text, path) and not missing:
                        self.flag(decl, "C6.bound", render_path(path), "refuses %s without naming the argument" % label, args, out)
                elif names_path(text, path) or not set(given) - {path[0]}:
                    self.flag(decl, "C6.bound", render_path(path), "refuses %s, which the declaration allows" % label, args, out)

    # ---- C6 example: description shapes and examples, and every item kind of the model schema
    def probe_examples(self, decl):
        base = self.base.get(decl.name, (None,))[0]
        for path, schema in walk(decl.schema):
            for example in examples(schema.get("description")) if base is not None else ():
                kinds = types_of(schema)
                if kinds and json_type(example) not in kinds and not ("array" in kinds and isinstance(example, list)):
                    continue
                args, out = self.example_call(decl, base, path, example)
                if out is not None:
                    self.flag(decl, "C6.example", render_path(path), "the description's example %s is refused" % json.dumps(example)[:60], args, out)
        for path, kinds in item_arrays(decl.schema):
            advertised = shapes(decl.description)
            for kind in kinds:
                if kind not in advertised:
                    self.flag(decl, "C6.example", "%s.%s" % (render_path(path), kind), "the kind is accepted but the description gives no shape for it")
                for source, item in (("description", self.item_from_shape(kind, advertised.get(kind))), ("model schema", self.item_from_model(kind))):
                    if item is None:
                        continue
                    args, out = self.add_item(decl, path, item)
                    text = out.refusal()
                    if text is None:
                        continue
                    self.flag(decl, "C6.example", "%s.%s" % (render_path(path), kind), "the %s's minimal %s item is refused" % (source, kind), args, out)
                    if not re.search(r"\b(%s|item)\[0\]|\bitem 0\b|\bindex 0\b" % path[-1], text) or not any(mentions(text, f) for f in MODEL_ITEM["properties"]):
                        self.flag(decl, "C7.item", render_path(path + (0,)), "the refusal does not name the item's index and field", args, out)

    def example_call(self, decl, base, path, example):
        """(args, refusal) of an example that no reasonable context accepts; (args, None) once one does.
        The contexts: the working call; without the other arguments the refusal names (ids and where
        exclude each other); with each value of a required enum argument (an example may belong to
        another family) or each document. An example that runs but selects nothing in the fixture, or
        names a design object the fixture lacks, is skipped."""
        args = set_path(base, path, example, self.fx, decl.schema)
        first = out = self.run(decl, args)
        text = out.refusal()
        if text is None:
            return args, None
        given, _ = self.named(decl, text, args)
        trimmed = {k: v for k, v in args.items() if k == path[0] or k not in given}
        contexts = [trimmed]
        for key in [k for k in decl.schema.get("required") or () if "enum" in decl.props.get(k, {}) and k != path[0]]:
            contexts += [dict(trimmed, **{key: v}) for v in decl.props[key]["enum"][:12]]
        if "document_id" in decl.props:
            contexts += [dict(trimmed, document_id=self.fx.ids[k]) for k in ("schematic", "pcb")]
        head, _, rest = example.partition(" ") if isinstance(example, str) and len(path) == 1 else ("", "", "")
        contexts += [dict(trimmed, **{key: head, path[0]: rest}) for key, sub in decl.props.items() if rest and (head in sub.get("enum", ()) or args.get(key) == head)]
        texts = [text]
        for context in contexts:
            if context != args:
                out = self.run(decl, context)
                if out.refusal() is None:
                    return context, None
                texts.append(out.refusal())
        objects = re.findall(r"\b[A-Z]\w*\d\w*\b|\b[A-Z][a-z]+\b", json.dumps(example))
        for text in texts:
            if re.search(r"selects no objects|matches no(thing| objects)", text) or re.search(
                    r"(could not|cannot|can't) find|\bno (component|part|sheet|object)|unknown", text, re.I) and any(o in text for o in objects):
                return args, None  # the example ran; the fixture lacks what it names
        return args, first

    def completed(self, decl, args):
        """args, plus the declared arguments a refusal of them asks for (one retry)."""
        out = self.run(decl, args)
        text = out.refusal()
        if text is None:
            return args
        missing = self.named(decl, text, args)[1]
        return dict(args, **{k: self.fx.simplest(decl.props[k], k, decl) for k in missing})

    def add_item(self, decl, path, item):
        """Add one item on the sheet, else on the board: the kind decides where it belongs."""
        for doc in ("schematic", "pcb"):
            args = {path[0]: [item], "document_id": self.fx.ids[doc]}
            out = self.run(decl, args)
            if out.refusal() is None:
                break
        return args, out

    def item_from_shape(self, kind, fields):
        if fields is None:
            return None
        return dict({"kind": kind}, **{n: (lit if lit is not None else self.field_value(n)) for n, req, lit in fields if req and n != "kind"})

    def item_from_model(self, kind):
        required = set(MODEL_ITEM.get("required", ())) - {"id", "kind"}
        for rule in MODEL_ITEM.get("allOf", ()):
            cond = rule.get("if", {}).get("properties", {})
            if set(cond) == {"kind"} and (kind == cond["kind"].get("const") or kind in cond["kind"].get("enum", ())):
                required |= set(rule.get("then", {}).get("required", ()))
        return dict({"kind": kind}, **{f: self.field_value(f) for f in sorted(required)})

    def field_value(self, name):
        """A plain value for an item field, by its name."""
        return {"x": 10.16, "y": 10.16, "points": [[10.16, 10.16], [20.32, 10.16], [20.32, 20.32]], "w": 5.08, "h": 5.08, "width": 0.25,
                "diameter": 0.6, "drill": 0.3, "layer": "Top", "def": self.fx.ids["definition"], "ref": "R99", "value": "1k",
                "text": "GND", "net": "GND", "name": "Sheet", "sheet": self.fx.ids["schematic"], "angle": 0,
                "src": "data:image/png;base64,iVBORw0KGgo="}.get(name, "a")

    # ---- C6 id: unknown IDs, IDs of other kinds, names
    def probe_ids(self, decl):
        working = decl.name in self.base
        base = self.base[decl.name][0] if working else self.fx.minimal(decl)[0]
        for key, schema in decl.props.items():
            said = self.fx.id_kinds(decl, key, schema)
            if said is None or not working and key not in base:
                continue
            wrap = (lambda v: [v]) if "array" in types_of(schema) else (lambda v: v)
            accepted = [LISTERS + tuple(w for k in said for w in KIND_WORDS[CATEGORIES[k]])]
            args = dict(base, **{key: wrap(UNKNOWN_ID)})
            out = self.run(decl, args)
            ignored = out.refusal() is None  # an argument that ignores unknown IDs: one line says so
            if ignored:
                self.flag(decl, "C6.id", key, "accepts an unknown ID", args, out)
                if decl.name in self.checks:
                    self.scope(decl, key, args, out, "an unknown ID")
            else:
                self.judge(decl, "id", (key,), out, args, UNKNOWN_ID, accepted)
            if not working:
                continue
            categories = {CATEGORIES[k] for k in said}
            took = set()
            longest = ((schema.get("items") if "array" in types_of(schema) else schema) or {}).get("maxLength", 1 << 30)
            for kind, value in self.fx.ids.items():
                if (kind in said or ignored) and decl.name not in self.checks and CATEGORIES[kind] != "document":
                    continue
                if len(value) > longest:
                    continue  # longer than the declaration allows: C7.length judges that refusal
                args = dict(base, **{key: wrap(value)})
                out = args == base and self.base[decl.name][1] or self.run(decl, args)
                if out.refusal() is None:
                    took.add(kind)
                    if kind not in said and not ignored and (CATEGORIES[kind] not in categories or CATEGORIES[kind] == "document"):
                        self.flag(decl, "C6.id", key, "accepts a %s ID; the description names %s" % (kind, " or ".join(sorted(said))), args, out)
                    if decl.name in self.checks:
                        self.scope(decl, key, args, out, "a %s ID" % kind, real=True)
                elif kind not in said:
                    self.judge(decl, "id", (key,), out, args, value, accepted)

    # ---- C6 id: every document argument by name
    def probe_names(self, decl):
        base = self.base[decl.name][0] if decl.name in self.base else self.fx.minimal(decl)[0]
        for path, schema in walk(decl.schema):
            kinds, named = self.fx.document_kinds(decl, path[-1], schema)
            where = (decl.name, render_path(path))
            start, array = NAME_CALLS.get(where, base), "array" in types_of(schema)

            def call(ref):
                args = set_path(start, path, [ref] if array else ref, self.fx, decl.schema)
                return args, self.run(decl, args)
            # The kinds the call looks up. A refusal like that of an unknown ID comes before the lookup, and one
            # that quotes the ID, or that another kind does not get, refuses the kind.
            unknown = call(UNKNOWN_ID)[1].refusal() if kinds else None
            by_id = {k: call(self.fx.docs[k]["id"])[1] for k in kinds} if unknown is not None else {}
            by_id = {k: out for k, out in by_id.items() if out.refusal() != unknown and not mentions(out.refusal() or "", self.fx.docs[k]["id"])}
            # It may take both kinds, and does when both get the same outcome: then only their shared name is ambiguous.
            several = len(by_id) > 1
            both = several and len({out.refusal() for out in by_id.values()}) == 1
            for kind, wanted in by_id.items():
                if wanted.refusal() is not None and any(out.refusal() is None for out in by_id.values()):
                    continue
                name = self.fx.docs[kind]["name"]
                for ref, what in ((name, "the name"), (name.upper(), "the name in another letter case")):
                    args, out = call(ref)
                    text = out.refusal()
                    shared = ref != name and several and "Ambiguous document name" in (text or "")
                    same = text == wanted.refusal() and self.fx.reached(out) == self.fx.reached(wanted)
                    if shared or same and not (both and ref != name):
                        self.found_by_name.add(where)
                    elif ref == name and not named and text is not None:
                        break  # the argument takes an ID only
                    else:
                        self.flag(decl, "C6.id", render_path(path), "%s of the %s does not do what its ID does" % (what, kind), args, out)
            if named and where not in self.found_by_name:
                self.never_named.add(where)

    # ---- C8: checks never pass falsely
    def find_check(self, decl):
        if decl.name in self.base:
            args, out = self.base[decl.name]
            if verdict(out.result) is not None and CHECK_NAME.search(decl.name.split(":")[-1]):
                self.checks[decl.name] = out.result
                if not states_examined(out.result):
                    self.flag(decl, "C8.examined", "-", "the check result does not state what it examined", args, out)

    def scope(self, decl, key, args, out, what, real=False):
        """A scoped or filtered run of a failing check must not pass, unless it is scoped to a real object
        (real) and says it examined something there: that object can be clean."""
        if real and states_examined(out.result, something=True):
            return
        if verdict(self.checks[decl.name]) is False and out.refusal() is None and verdict(out.result) is True:
            self.flag(decl, "C8.scope", key, "%s turns a failing check into a pass" % what, args, out)

    def probe_filters(self, decl):
        if decl.name not in self.checks or verdict(self.checks[decl.name]) is not False:
            return
        base = self.base[decl.name][0]
        for key, schema in decl.props.items():
            if key in base or self.fx.id_kinds(decl, key, schema) is not None or key in ("mode", "action", "format", "units", "detail", "section", "tab"):
                continue
            items = schema["items"] if isinstance(schema.get("items"), dict) else {}
            trials = []
            if "array" in types_of(schema):
                trials += [([], "an empty selection")] if schema.get("minItems", 0) == 0 else []
                trials += [] if "enum" in items else [(["no-such-filter"], "a filter matching nothing")]
            elif types_of(schema) == ["string"]:
                trials.append(("no-such-filter", "a filter matching nothing"))
            for value, what in trials:
                args = dict(base, **{key: value})
                self.scope(decl, key, args, self.run(decl, args), what)

    # ---- C9: totals against rows
    def probe_totals(self, decl):
        if decl.name not in self.base:
            return
        base, out = self.base[decl.name]
        full = out.result
        self.paging[decl.name] = sorted({k for _, d in dicts(full) for k in d if k in TRUNCATED + ("total", "offset", "limit")})
        for path, d in dicts(full):
            rows = [k for k, v in d.items() if isinstance(v, list)]
            if type(d.get("total")) is int and len(rows) == 1 and not truncation_stated(d) and d["total"] != len(d[rows[0]]):
                self.flag(decl, "C9.rows", render_path(path + ("total",)), "total %d beside %d rows and no truncation" % (d["total"], len(d[rows[0]])), base, out)
        limit = decl.props.get("limit")
        if not limit or "limit" in base:
            return
        args = dict(base, limit=limit.get("minimum", 1))
        cut = self.run(decl, args)
        if cut.refusal() is not None:
            return
        before = dict(leaves(full))
        changed = sorted(render_path(p) for p, v in leaves(cut.result) if p in before and before[p] != v)
        if changed:
            self.flag(decl, "C9.totals", "limit", "limit %s changes the totals %s" % (args["limit"], ", ".join(changed[:6])), args, cut)
        rows = dict(lists(full))
        if any(len(v) < len(rows.get(p, v)) for p, v in lists(cut.result)) and not truncation_stated(cut.result):
            self.flag(decl, "C9.truncation", "limit", "limit %s shortens the rows and the result does not say so" % args["limit"], args, cut)

    # ---- C5: twins
    def probe_twins(self):
        for decl in self.decls:
            tool = self.by_name.get(decl.alias_of)
            if tool and tool.name in self.base:
                args = {k: v for k, v in self.base[tool.name][0].items() if k not in ("mode", "source_sha256")}
                self.compare(decl, "C5.alias", args, self.base[tool.name][1], self.run(decl, args), tool.name, tool)
        pipeline = self.by_name.get("pipeline")
        for name in pipeline.props["steps"]["items"]["properties"]["tool"]["enum"] if pipeline else ():
            if name in self.base:
                args = self.base[name][0]
                out = self.fx.call("pipeline", {"steps": [{"tool": name, "args": args}]})
                step = Outcome(out.ok, out.result["steps"][0]["result"] if out.ok else None, out.text)
                if out.ok and out.result.get("proposal_file"):
                    step.result = dict(step.result or {}, proposal_file=out.result["proposal_file"])
                self.compare(self.by_name[name], "C5.pipeline", args, self.base[name][1], step, "pipeline")
        self.twin_resolver()
        add_items, edit = self.by_name.get("run_command:add_items"), self.by_name.get("run_command:set_values")
        for decl in self.decls:
            if decl.name not in self.base or decl.command or decl.name == "pipeline":
                continue
            args = dict(self.base[decl.name][0], **{f: 10 for f in ("x", "y") if f in decl.props and f not in self.base[decl.name][0]})
            out = self.run(decl, args) if args != self.base[decl.name][0] else self.base[decl.name][1]
            ops = operations(out.result) if out.refusal() is None else None
            if not ops or not all(o.get("target") == "item" for o in ops):
                continue
            if add_items and len(ops) == 1 and ops[0].get("op") == "add":
                self.twin_add(decl, args, ops[0], add_items)
            elif edit and all(o.get("op") == "set" for o in ops) and len({o.get("id") for o in ops}) == 1:
                self.twin_edit(decl, ops, edit)

    def twin_resolver(self):
        """inspect_part resolves a part with server.py's copy of Waffle.findPart; move_parts with the
        engine's own. Every key form must reach the same part, or be refused by both."""
        inspect, move = self.by_name.get("inspect_part"), self.by_name.get("move_parts")
        if not inspect or not move or (ONLY and not {"inspect_part", "move_parts"} & ONLY):
            return
        pcb = self.fx.ids["pcb"]
        parts = [p for p in self.fx.ok("list_components", {"document_id": pcb})["items"] if p.get("ref")][:3]
        keys = [UNKNOWN_ID] + [k for p in parts for k in (p["id"], p["ref"], p["ref"].lower(), " %s " % p["ref"])]
        for key in keys:
            ours = self.run(inspect, {"component_id": key, "document_id": pcb})
            theirs = self.run(move, {"component": key, "document_id": pcb, "dx": 1})
            a = (ours.result or {}).get("component", {}).get("id") if ours.refusal() is None else None
            b = next((o.get("id") for o in operations(theirs.result) or ()), "?") if theirs.refusal() is None else None
            if normal(a) != b:
                self.flag(inspect, "C5.resolver", "component_id", "key %r reaches %s here and %s through move_parts" % (key, a or "nothing", b or "nothing"),
                          {"component_id": key, "document_id": pcb}, theirs)

    def twin_add(self, decl, args, op, add_items):
        made = op["value"]
        fields = shapes(add_items.description).get(made["kind"])
        if fields is None or not any(name in args for name, _, _ in fields):
            return  # not a tool that adds a caller-described item
        item = {"kind": made["kind"]}
        for name, required, _ in fields:
            if name in args or required and name != "kind":
                item[name] = args[name] if name in args else made.get(name, self.field_value(name))
        request = {"document_id": op.get("document"), "items": [item]}
        twin = self.run(add_items, request)
        theirs = operations(twin.result) if twin.refusal() is None else None
        if theirs is None:
            self.flag(decl, "C5.add_items", made["kind"], "add_items refuses the %s item that %s adds" % (made["kind"], decl.name), request, twin)
        elif [o.get("value") for o in theirs] != [made]:
            self.flag(decl, "C5.add_items", made["kind"], "add_items %s differs from %s at %s" % (
                json.dumps(item), decl.name, diff(made, (theirs or [{}])[0].get("value"))), request, twin)

    def twin_edit(self, decl, ops, edit):
        fields = set(edit.props["changes"]["items"]["properties"])
        if any(len(o.get("path", ())) != 1 or o["path"][0] not in fields for o in ops):
            return
        change = dict({"component_id": ops[0]["id"]}, **{o["path"][0]: o["after"] for o in ops})
        request = {"document_id": ops[0]["document"], "changes": [change]}
        twin = self.run(edit, request)
        theirs = operations(twin.result) if twin.refusal() is None else None
        if theirs != ops:
            self.flag(decl, "C5.edit", "+".join(sorted(change)), "set_values proposes %s where %s proposes %s" % (
                json.dumps(theirs)[:160], decl.name, json.dumps(ops)[:160]), request, twin)

    def compare(self, decl, rule, args, mine, theirs, other, source=None):
        """Flag decl when theirs differs from mine, the result of source (default decl) with args."""
        a, b = mine.refusal() is None, theirs.refusal() is None
        if a != b:
            self.flag(decl, rule, "-", "%s %s where %s %s" % (other, "succeeds" if b else "fails", decl.name, "succeeds" if a else "fails"), args, theirs)
        elif a:
            key = lambda out: operations(out.result) if operations(mine.result) is not None and operations(theirs.result) is not None else normal(out.result)  # noqa: E731
            if key(mine) != key(theirs) and key(self.run(source or decl, args)) == key(mine):  # a tool that differs from itself is no twin's fault
                ours, their = key(mine), key(theirs)
                first = next(((x, y) for x, y in zip(ours, their) if x != y), (ours, their)) if isinstance(ours, list) else (ours, their)
                self.flag(decl, rule, "-", "the %s differ from %s at %s" % ("proposals" if isinstance(ours, list) else "results", other, diff(*first)), args, theirs)

    # ---- C6 describe: words against the schema
    def probe_descriptions(self, decl):
        for path, schema in walk(decl.schema):
            if {"integer", "number"} & set(types_of(schema)):
                for key, value in stated_bounds(schema.get("description")).items():
                    if key in schema and float(schema[key]) != value:
                        self.flag(decl, "C6.describe", render_path(path), "the description says %s %g; the schema says %g" % (key, value, schema[key]))

    def everything(self):
        for decl in self.decls:
            if decl.alias_of:
                continue
            self.probe_minimal(decl)
            self.find_check(decl)
        before = self.state(self.fx.server)
        for decl in self.decls:
            if decl.alias_of:
                continue  # an alias forwards to its tool: C5.alias holds it to the tool, which every rule checks
            self.probe_descriptions(decl)
            self.probe_forbidden(decl)
            self.probe_examples(decl)
            self.probe_ids(decl)
            self.probe_filters(decl)
            self.probe_totals(decl)
            if FULL:
                self.full_probe = True
                self.probe_allowed(decl)
                self.full_probe = False
            after = self.state(self.fx.server)
            if after != before:
                self.flag(decl, "C3.session", "-", "after its calls the session reads %s; a fresh session reads the files" % diff(before, after))
                before = after
        self.probe_twins()
        plain, self.fx = self.fx, Fixture(namesakes=True)
        try:
            for decl in self.decls:
                if not decl.alias_of:
                    self.probe_names(decl)
        finally:
            self.fx.close()
            self.fx = plain
        fresh = Server(self.fx.path)
        try:
            cold = self.state(fresh)
        finally:
            fresh.close()
        if self.state(self.fx.server) != cold:
            self.flag(Decl(None, "session", "", {}), "C3.session", "-", "after every call the session differs from a fresh one: %s" % diff(cold, self.state(self.fx.server)))

    def state(self, server):
        """What a session reads of the project: the summary and each document's item total."""
        def read(name, args):
            self.fx.calls += 1
            block = tool_result(server, {"name": name, "arguments": args})
            return None if block["isError"] else normal(json.loads(block["content"][0]["text"]))
        out = {"summary": read("project_summary", {})}
        for doc in (self.fx.ids["schematic"], self.fx.ids["pcb"]):
            out[doc] = (read("list_items", {"document_id": doc, "limit": 1}) or {}).get("total")
        return out


def item_arrays(schema):
    """(path, kinds) of each array of items keyed by an item kind the model schema knows."""
    model = set(MODEL_ITEM["properties"]["kind"]["enum"])
    out = []
    for path, sub in walk(schema):
        kinds = ((sub.get("items") or {}).get("properties") or {}).get("kind", {}).get("enum") if isinstance(sub.get("items"), dict) else None
        if kinds and len(set(kinds) & model) >= 3:
            out.append((path, kinds))
    return out


# ---------------------------------------------------------------- the ratchet
HEADER = """# MCP contract ratchet (tests/automation/mcp-contract.py): the violations known on main. One line per tool
# and rule: tool, rule, the arguments concerned (space-separated; a+b for arguments that go together; - for
# the whole call), and why. It may only shrink: a line that no longer occurs fails until it is removed, and
# compared with origin/main no line may be added or widened. A tool without a line there never gets one, so
# a new tool must pass every rule. Fix the violation; do not edit this file to make the suite pass.
"""


def tool_now(name):
    """The present name of a tool or command: a renamed one keeps its lines, and gets no more of them."""
    command = name.partition("run_command:")[2]
    return "run_command:" + current(command, OLD_COMMANDS) if command else current(name)


def read_baseline(text):
    """{(tool, rule): (arguments, reason)}."""
    out = {}
    for line in text.splitlines():
        if line.strip() and not line.startswith("#"):
            tool, rule, arguments, reason = (line.split("\t") + ["", "", ""])[:4]
            out[tool_now(tool), rule] = (set(arguments.split()), reason.lstrip("# "))
    return out


def baseline_at(ref):
    try:
        run = subprocess.run(["git", "-C", str(ROOT), "show", "%s:%s" % (ref, BASELINE.relative_to(ROOT).as_posix())],
                             capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return read_baseline(run.stdout) if run.returncode == 0 else None


def write_baseline(found, old):
    lines = []
    for (tool, rule), rows in sorted(found.items()):
        reason = old.get((tool, rule), (None, ""))[1] or rows[0][1]
        lines.append("\t".join([tool, rule, " ".join(sorted({r[0] for r in rows})), "# " + re.sub(r"\s+", " ", reason)[:160]]))
    BASELINE.write_text(HEADER + "\n".join(lines) + "\n", encoding="utf-8")


class ContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ.setdefault("ATRIUM_MCP_TIMEOUT_S", "30")
        cls.fx = Fixture()
        contract = Contract(cls.fx)
        contract.everything()
        cls.found, cls.decls, cls.found_by_name, cls.never_named = dict(contract.found), contract.decls, contract.found_by_name, contract.never_named
        cls.baseline = read_baseline(BASELINE.read_text(encoding="utf-8")) if BASELINE.exists() else {}
        print("mcp-contract: %d declarations, %d checks, %d document arguments by name, %d calls (%s tier), %d tool-and-rule violations" % (
            len(contract.decls), len(contract.checks), len(contract.found_by_name), cls.fx.calls, "full" if FULL else "default", len(cls.found)), file=sys.stderr)
        report = option("--report")
        if report:
            Path(report).write_text(json.dumps({"calls": cls.fx.calls, "paging": contract.paging, "checks": sorted(contract.checks),
                                                "violations": [{"tool": t, "rule": r, "rows": rows} for (t, r), rows in sorted(cls.found.items())]},
                                               indent=1, default=str), encoding="utf-8")
        if "--update" in sys.argv and ONLY:
            raise SystemExit("--update rewrites the whole baseline: run it without --only")
        if "--update" in sys.argv:
            kept = {} if FULL else {k: [(a, v[1], None, None) for a in v[0]] for k, v in cls.baseline.items() if k[1] in FULL_RULES}
            write_baseline({**cls.found, **kept}, cls.baseline)
            cls.baseline = read_baseline(BASELINE.read_text(encoding="utf-8"))

    @classmethod
    def tearDownClass(cls):
        cls.fx.close()

    def judge_class(self, prefix):
        problems = []
        for (tool, rule), rows in sorted(self.found.items()):
            allowed = self.baseline.get((tool, rule), (set(), ""))[0]
            problems += ["%s — %s — %s: %s\n    call: %s\n    response: %s" % (
                tool, "the whole call" if argument == "-" else "argument " + argument, rule, detail, call, response)
                for argument, detail, call, response in rows if rule.startswith(prefix) and argument not in allowed]
        for (tool, rule), (arguments, _) in sorted(self.baseline.items()):
            if rule.startswith(prefix) and (FULL or rule not in FULL_RULES) and (not ONLY or tool in ONLY):
                gone = arguments - {r[0] for r in self.found.get((tool, rule), ())}
                problems += ["%s — %s — %s no longer occurs: remove it from %s" % (tool, " ".join(sorted(gone)), rule, BASELINE.name)] if gone else []
        self.assertEqual(problems, [], "\n" + "\n".join(problems[:60]) + ("\n… and %d more" % (len(problems) - 60) if len(problems) > 60 else ""))

    def test_published_schemas_state_alternatives_in_words(self):
        """The API refuses a tool whose input_schema has anyOf, oneOf or allOf at the top level (one such tool fails a
        whole session): no published schema has them, and a tool that needs one of several arguments says which in
        its published description, the sentence published() adds."""
        problems = []
        for d in self.decls:
            problems += ["%s publishes %s at the top level of its schema" % (d.name, k) for k in ("anyOf", "oneOf", "allOf") if k in d.published]
            need = needed(d.schema)
            if need and "Needs " + need + "." not in d.description:
                problems.append("%s needs %s, and its published description does not say so" % (d.name, need))
        self.assertEqual(problems, [], "\n".join(problems))

    def test_c5_twins_agree(self):
        self.judge_class("C5")

    def test_c6_declarations_match_behaviour(self):
        if not ONLY:
            self.assertEqual(self.never_named, set(NO_LOOKUP), "says it takes a document's name, and no call here got as far as looking it up")
            self.assertGreaterEqual(len(self.found_by_name), 100, "too few document arguments were tried by name")
        self.judge_class("C6")

    def test_c7_refusals_are_actionable(self):
        self.judge_class("C7")

    def test_c8_checks_never_pass_falsely(self):
        self.judge_class("C8")

    def test_c3_session_matches_cold_open(self):
        self.judge_class("C3")

    def test_c9_totals_match_rows(self):
        self.judge_class("C9")

    def test_project_files_unchanged(self):
        self.assertEqual(authored_files(self.fx.dir), self.fx.before, "a server without write access changed the project")

    def test_baseline_only_shrinks(self):
        ref = os.environ.get("MCP_CONTRACT_BASE_REF", "origin/main")
        old = baseline_at(ref)
        if old is None:
            self.skipTest("no %s at %s" % (BASELINE.name, ref))
        tools = {tool for tool, _ in old}
        problems = []
        for (tool, rule), (arguments, _) in sorted(self.baseline.items()):
            if tool not in tools:
                problems.append("%s has no line at %s, so it cannot get one: a new tool must pass every rule" % (tool, ref))
            elif arguments - old.get((tool, rule), (set(), ""))[0]:
                problems.append("%s %s grew by %s compared with %s: fix the violation instead" % (
                    tool, rule, " ".join(sorted(arguments - old.get((tool, rule), (set(), ""))[0])), ref))
        self.assertEqual(problems, [], "\n".join(problems))


if __name__ == "__main__":
    valued = {"--report", "--only"}
    unittest.main(argv=[a for i, a in enumerate(sys.argv) if i == 0 or a not in valued | {"--full", "--update"} and sys.argv[i - 1] not in valued])
