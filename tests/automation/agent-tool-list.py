"""One tool list: the agent in the app (app/packages/ai-assistant/agent-tool-list.js, agent-tools.js) and the MCP server
(mcp/agent_tool_list.py and its tool tables) agree.

1. The generated file is current, has the agreed names and modes, and names no tool or argument the agent lacks.
2. Both check arguments alike, and the app's refusal says what is accepted.
3. Every tool with an engine call runs through it on a real project, as the server's own tool does.
4. A refusal of the engine names only what the agent has.
5. A renamed tool answers to its old name in every way in.

Run: python3 -B tests/automation/agent-tool-list.py
"""
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "mcp"), str(ROOT / "tests/support")]
sys.dont_write_bytecode = True
from agent_tool_list import DRAFT_ARGUMENTS, OLD_COMMANDS, OLD_NAMES, SERVER_ONLY, agent_tools, engine_modules  # noqa: E402
from automation import ToolError, validate  # noqa: E402
from board_runner import MODULES, resolve, safe_which  # noqa: E402
from commands import COMMANDS  # noqa: E402
from native_sample import make_sample  # noqa: E402
from server import Server  # noqa: E402

READS = {"get_context", "find_objects", "inspect_part", "inspect_net", "find_parts", "run_drc", "run_erc", "compare_draft", "show_picture",
         "si_analysis", "pdn_analyze", "thermal_analyze", "stress_check", "spice_sim", "datasheet_list", "datasheet_outline", "datasheet_search",
         "datasheet_read_text", "datasheet_read_table", "datasheet_snip_image", "render_artifact"}
CHANGES = {"move_parts", "set_values", "delete_objects", "route_connection", "autoroute_nets", "place_part", "connect_pins", "update_board",
           "pour_copper", "stitch_vias", "undo_step"}
OLD = {"query": "find_objects", "inspect_component": "inspect_part", "render": "show_picture", "move_component": "move_parts", "delete_items": "delete_objects",
       "autoroute": "autoroute_nets", "connect": "connect_pins", "update_pcb": "update_board", "pour_polygons": "pour_copper", "thermal_map": "thermal_analyze"}
OLD_IN_RUN_COMMAND = {"edit_components": "set_values", "via_fence": "stitch_vias"}


def node(script):
    return json.loads(subprocess.run([safe_which("node"), "-"], input=script, encoding="utf-8", check=True, capture_output=True, timeout=60).stdout)


def app(calls):
    """What the app's module answers: {tools, answers: [[check, request], ...]} for calls [name, args, mode]."""
    script = """
        const T = require(%s), A = globalThis.WaffleAgentTools, calls = %s;
        process.stdout.write(JSON.stringify({lists: Object.fromEntries(["read", "review", "write"].map(m => [m, A.list(m)])),
          answers: calls.map(([name, args, mode]) => { const refusal = A.check(name, args, mode); return [refusal, refusal ? null : A.request(name, args, "revision")]; }),
          step: A.changed({id: "s1", title: "Move R2", documents: ["b"], ops: [{}, {}]}, {problems: {introduced: [], resolved: [], open: 0}}),
          empty: A.changed({id: "s1", title: "", documents: [], ops: []}), large: A.changed({id: "s1", title: "", documents: [], ops: [{}]}, {before: A.MAX_OPS}),
          looks: [["update_board", {dry_run: true}], ["update_board", {dry_run: false}], ["stitch_vias", {action: "status"}], ["stitch_vias", {action: "remove"}], ["move_parts", {}]].map(c => A.looks(...c)),
          reasons: [A.refused("locked_object", "R2"), A.refused(Object.assign(Error("R2 is locked."), {code: "tool_failed"})), A.refused({read_only_revision: "Rev A is released. Use run_command new_revision.", reason: "Rev A is released"})]}));
    """ % (json.dumps(str(ROOT / "app/packages/ai-assistant/agent-tools.js")), json.dumps(calls))
    return node(script)


def engine_refusals(calls, project):
    """What the app tells the agent when the engine refuses calls [name, args] on a project: [reason or None]."""
    files = [str(path) for _, path in resolve(("headless", "core", *engine_modules())) if path.suffix == ".js"]
    return node("""
        for (const file of %s) require(file);
        require(%s);
        const A = globalThis.WaffleAgentTools, H = (op, args, body) => globalThis.WaffleHeadless(JSON.stringify({op, args}), body);
        H("load", {digest: "saved"}, %s);
        process.stdout.write(JSON.stringify(%s.map(([name, args]) => {
          const {op, args: given} = A.request(name, args, "revision");
          try {
            const head = JSON.parse(H(op, given).split("\\n")[0]);
            return head.read_only_revision ? A.refused(head).reason : null;
          } catch (error) { return A.refused(error).reason; }
        })));
    """ % (json.dumps(files), json.dumps(str(ROOT / "app/packages/ai-assistant/agent-tools.js")), json.dumps(project), json.dumps(calls)))


def wrong(schema, args):
    """Calls that must be refused: one fault each, on the arguments of a call that works."""
    yield dict(args, no_such_argument=1)
    for key in schema.get("required", ()):
        yield {k: v for k, v in args.items() if k != key}
    for key, prop in schema["properties"].items():
        kinds = prop.get("type")
        yield dict(args, **{key: {"no": 1} if kinds != "object" else 7})
        if "enum" in prop:
            yield dict(args, **{key: "no-such-value"})
        if "maximum" in prop:
            yield dict(args, **{key: prop["maximum"] + 1})
        if "maxLength" in prop:
            yield dict(args, **{key: "x" * (prop["maxLength"] + 1)})
        if prop.get("minItems"):
            yield dict(args, **{key: []})


class AgentToolList(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.server = Server(make_sample(temp.name))
        cls.addClassCleanup(cls.server.close)
        documents = cls.server.call("list_documents", {})["documents"]
        cls.board, cls.sheet = (next(d["id"] for d in documents if d["kind"] == kind) for kind in ("pcb", "schematic"))
        cls.tools = {t["name"]: t for t in agent_tools()}
        parts = cls.server.call("list_components", {"document_id": cls.board})["items"]
        cls.part, cls.other = [p for p in parts if not p.get("locked")][:2]
        b = cls.board
        cls.calls = {
            "find_objects": {"query": "part", "document_id": b}, "find_parts": {"query": "resistor"}, "run_drc": {"document_id": b}, "run_erc": {},
            "show_picture": {"document_id": b, "width": 300}, "si_analysis": {"document_id": b, "limit": 5}, "pdn_analyze": {"document_id": b, "net": "GND"},
            "thermal_analyze": {"document_id": b}, "stress_check": {"limit": 5},
            "move_parts": {"document_id": b, "moves": [{"component": cls.part["ref"], "dx": 1, "dy": 0}, {"component": cls.other["ref"], "dx": 0, "dy": 1, "rotation": 90}]},
            "set_values": {"document_id": b, "changes": [{"designator": cls.part["ref"], "value": "4k7"}]},
            "delete_objects": {"document_id": b, "designators": [cls.other["ref"]]}, "autoroute_nets": {"document_id": b, "time_limit_ms": 200},
            "route_connection": {"document_id": b, "from": {"x": 1, "y": 1, "layer": "Top"}, "to": {"x": 1.5, "y": 1, "layer": "Top"}, "net": "GND"},
            "place_part": {"def": "std-r", "x": 10, "y": 10}, "connect_pins": {"net": "GND", "pins": [{"designator": cls.part["ref"], "pin": "1"}]},
            "update_board": {"document_id": b, "dry_run": True}, "pour_copper": {"document_id": b},
            "stitch_vias": {"document_id": b, "action": "status"}, "inspect_part": {"component_id": cls.part["ref"], "document_id": b}, "inspect_net": {"net": "GND"},
        }

    def not_the_agents(self, text):
        """The words of a text that name a tool the agent lacks, an old name or something of the server's files."""
        names = {*(t["name"] for t in self.server.tool_list()), *COMMANDS, *OLD, *OLD_IN_RUN_COMMAND} - set(self.tools)
        return set(re.findall(r"[\w-]+", text)) & ({n for n in names if "_" in n} | {"run_command", "include_locked", "allow-write", "proposal"})

    def test_the_generated_list_is_the_servers(self):
        run = subprocess.run([sys.executable, "-B", str(ROOT / "scripts/agent-tool-list.py"), "--check"], capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        lists = app([])["lists"]
        self.assertEqual({t["name"] for t in lists["read"]}, READS)
        for mode in ("review", "write"):
            self.assertEqual({t["name"] for t in lists[mode]}, READS | CHANGES)
        self.assertEqual(set(engine_modules()) - set(MODULES) - {"butter", "butter-query"}, set())  # those two are the server's name for a feature's files
        served = {t["name"] for t in self.server.tool_list()}
        for tool in lists["write"]:
            self.assertEqual(self.not_the_agents(json.dumps(tool, ensure_ascii=False)), set(), tool["name"])
            self.assertEqual(set(tool["inputSchema"]["properties"]) & SERVER_ONLY, set(), tool["name"])
            if tool["name"] in served:
                shown = next(t for t in self.server.tool_list() if t["name"] == tool["name"])
                self.assertTrue(set(tool["inputSchema"]["properties"]) <= {*shown["inputSchema"]["properties"], *DRAFT_ARGUMENTS.get(tool["name"], ())}, tool["name"])

    def test_both_check_arguments_alike(self):
        cases = [(name, args, bad) for name, args in self.calls.items() for bad in (args, *wrong(self.tools[name]["schema"], args))]
        cases += [("delete_objects", {}, {"designators": ["R1"]}), ("move_parts", {}, {"component": "R1", "moves": [{"component": "R2"}]}), ("place_part", {}, {"x": 1, "y": 2}),
                  ("stitch_vias", {}, {"action": "place"}), ("stitch_vias", {}, {"action": "place", "kind": "path"})]
        answers = app([[name, bad, "write"] for name, _, bad in cases])["answers"]
        for (name, args, bad), (refusal, _) in zip(cases, answers):
            with self.subTest(tool=name, args=json.dumps(bad)[:120]):
                try:
                    validate({**self.tools[name]["schema"], **self.tools[name].get("needs", {})}, bad)
                    message = None
                except ToolError as error:
                    message = str(error)
                self.assertEqual(refusal is None, message is None, refusal or message)
                self.assertEqual(refusal is None, bad is args)
                if refusal:
                    self.assertRegex(refusal["reason"], r"It takes |requires \w+ \(|needs |only one of ")
        locked = app([["move_parts", {}, "read"], ["no_such_tool", {}, "write"]])["answers"]
        self.assertIn("Read mode", locked[0][0]["reason"])
        self.assertIn("no_such_tool", locked[1][0]["reason"])

    def test_every_engine_call_runs(self):
        names = [name for name in self.calls if "engine" in self.tools[name]]
        self.assertEqual({t["name"] for t in self.tools.values() if "engine" in t}, set(names), "give the new tool a call here")
        engine = self.server.automation
        for name, (refusal, request) in zip(names, app([[name, self.calls[name], "write"] for name in names])["answers"]):
            with self.subTest(tool=name):
                self.assertIsNone(refusal)
                if request["op"] == "butter_command":  # the revision is the draft's; the rest of this call is butter_commands.py's
                    self.assertEqual((request["args"]["args"]["source"], request["args"]["sourceRevision"]), ("part", "revision"))
                    continue
                head, _ = engine.js(request["op"], request["args"], modules=tuple(request["modules"]))
                self.assertTrue(head)

    def test_answers_have_one_shape(self):
        said = app([])
        self.assertEqual(said["step"], {"step": {"id": "s1", "title": "Move R2", "documents": ["b"], "ops": 2}, "problems": {"introduced": [], "resolved": [], "open": 0}})
        self.assertTrue(said["empty"]["refused"] and said["large"]["refused"])
        self.assertIn("5000", said["large"]["reason"])
        self.assertEqual(said["looks"], [True, False, True, False, False])
        self.assertEqual([set(r) for r in said["reasons"]], [{"refused", "reason"}] * 3)
        self.assertEqual([r["reason"] for r in said["reasons"]], ["R2 is locked. Only the user can unlock it.", "R2 is locked.", "Rev A is released"])

    def test_a_refusal_of_the_engine_names_only_what_the_agent_has(self):
        design = json.loads(self.server.saved_bytes(require=True))
        items = {i["id"]: i for d in design["documents"] for i in d["items"]}
        items[self.part["id"]]["locked"] = True
        ref, b = self.part["ref"], self.board
        wrong_id = {"document_id": "nowhere"}
        calls = [  # (call, what the reason says)
            (("move_parts", {"document_id": b, "component": ref, "dx": 1}), "Only the user can unlock"), (("delete_objects", {"document_id": b, "designators": [ref]}), "Only the user can unlock"),
            (("set_values", {"document_id": b, "changes": [{"designator": ref, "layer": "Bottom"}]}), "Only the user can unlock"),
            (("run_drc", wrong_id), "get_context"), (("autoroute_nets", wrong_id), "get_context"), (("stitch_vias", {**wrong_id, "action": "status"}), "get_context"),
            (("run_drc", {"document_id": self.sheet}), "get_context"), (("run_drc", {"document_id": b, "rules": ["nothing"]}), "Without rules"),
            (("set_values", {"document_id": b, "changes": [{"component_id": "nothing", "value": "1"}]}), "find_objects"),
            (("stitch_vias", {"document_id": b, "action": "place", "kind": "path", "ids": ["nothing"]}), "find_objects"),
            (("stress_check", {"refs": ["R999"]}), "find_objects"), (("autoroute_nets", {"document_id": b, "nets": ["NOWHERE"]}), "NOWHERE"),
            (("place_part", {"match": {"mpn": "NOTHING-1"}, "x": 10, "y": 10}), "NOTHING-1"),
            (("move_parts", {"document_id": b, "moves": [{"component": self.other["ref"], "dx": 1}], "dx": 5, "rotation": 90}), "dx, rotation"),
        ]
        answers = app([[*call, "write"] for call, _ in calls])["answers"]
        for (call, says), (refusal, _), reason in zip(calls, answers, engine_refusals([call for call, _ in calls], json.dumps(design))):
            with self.subTest(call=call):
                self.assertIsNone(refusal)
                self.assertIn(says, reason or "")
                self.assertEqual(self.not_the_agents(reason), set(), reason)

    def operations(self, result):
        return json.loads(Path(result["proposal_file"]).read_text(encoding="utf-8"))["ops"]

    def test_an_old_name_reaches_the_same_tool(self):
        call = self.server.call
        self.assertEqual((OLD_NAMES, OLD_COMMANDS), (OLD, OLD_IN_RUN_COMMAND))
        served = {t["name"] for t in self.server.tool_list()}
        self.assertEqual((set(OLD) & served, set(OLD.values()) - served, set(OLD_IN_RUN_COMMAND.values()) - set(COMMANDS)), (set(), set(), set()))
        for old in OLD:
            with self.assertRaises(ToolError) as refusal:
                call(old, {"no_such_argument": 1})
            self.assertEqual(refusal.exception.code, "invalid_arguments", old)
        for old, new in OLD_IN_RUN_COMMAND.items():
            with self.assertRaisesRegex(ToolError, "^args requires "):
                call("run_command", {"command": old, "args": {"no_such_argument": 1}})
            with self.assertRaisesRegex(ValueError, 'is a command, not a tool: .*"command": "%s"' % new):
                call("pipeline", {"steps": [{"tool": old, "args": {}}]})
        with self.assertRaisesRegex(ValueError, "move_parts is a tool, not a command"):
            call("run_command", {"command": "move_component"})
        for old, new, args in (("inspect_component", "inspect_part", self.calls["inspect_part"]), ("query", "find_objects", self.calls["find_objects"]),
                               ("update_pcb", "update_board", self.calls["update_board"])):
            said = [{k: v for k, v in call(name, args).items() if k != "visited"} for name in (old, new)]  # a second search reads less
            self.assertEqual(*said, old)
        moved = {"document_id": self.board, "component": self.part["ref"], "dx": 1, "dy": 0}
        self.assertEqual(self.operations(call("move_component", moved)), self.operations(call("move_parts", moved)))
        steps = lambda tool, command: {"steps": [{"tool": tool, "args": moved}, {"tool": "run_command", "args": {"command": command, "args": self.calls["set_values"]}}]}  # noqa: E731
        old, new = call("pipeline", steps("move_component", "edit_components")), call("pipeline", steps("move_parts", "set_values"))
        self.assertEqual([s["tool"] for s in old["steps"]], ["move_component", "run_command"], "an answer names a tool as the caller did")
        self.assertEqual(old["steps"][1]["result"]["command"], "edit_components")
        self.assertEqual(self.operations(old), self.operations(new))

    def test_several_parts_move_together_or_not_at_all(self):
        parts = self.server.call("list_components", {"document_id": self.sheet})["items"][:2]
        result = self.server.call("move_parts", {"document_id": self.sheet, "moves": [{"component": p["ref"], "dx": 100, "dy": 100} for p in parts]})
        self.assertEqual({m["id"] for m in result["moved"]}, {p["id"] for p in parts})
        self.assertLessEqual({p["id"] for p in parts}, {op.get("id") for op in self.operations(result)})
        for moves, why in (([{"component": parts[0]["ref"], "dx": 1, "dy": 1}] * 2, "listed twice"), ([{"component": parts[0]["ref"], "dx": 0, "dy": 0, "rotation": 45}], "multiple of 90")):
            with self.assertRaisesRegex(ValueError, why):
                self.server.call("move_parts", {"document_id": self.sheet, "moves": moves})


if __name__ == "__main__":
    unittest.main()
