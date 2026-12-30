"""Test the shared offline geometry runner in its source and packaged layouts."""
import json
from pathlib import Path
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT / "mcp"))
sys.dont_write_bytecode = True
from board_runner import BoardRunner, ToolLimit, jsc_cli_path, load_jsc, resolve
from server import Server, error_result
import sys as _test_sys
from pathlib import Path as _TestPath
_test_sys.path.insert(0, str((_TestPath(__file__).resolve().parent / "../support").resolve()))
from native_sample import authored_files, ensure_native_host, make_sample, read_design, write_design


class BoardRunnerTests(unittest.TestCase):
    def setUp(self):
        self.doc = {"id":"pcb", "kind":"pcb", "name":"Board", "grid":0.25,"outline":[],"notes":[],
                    "items":[{"id":"a","kind":"pad","number":"1","shape":"rect","w":1,"h":2,"x":0,"y":0,"angle":37,"net":"USB+"},
                             {"id":"b","kind":"pad","number":"2","shape":"round","w":1,"h":1,"x":4,"y":0,"net":"USB+"},
                             {"id":"t","kind":"track","layer":"Top","width":0.08,"points":[[0,0],[0,2]],"net":"USB-"}]}
        self.doc["sourceRules"]=["RULEKIND=Clearance|NAME=Separation|ENABLED=TRUE|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|NETSCOPE=DifferentNets|LAYERKIND=SameLayer|GAP=6mil|PRIORITY=1"]
        self.tools = ("board_connectivity","check_board_rules","list_source_rules")

    @unittest.skipUnless(load_jsc(), "JavaScriptCore is required")
    def test_output_job_worker_loads_only_selected_translators(self):
        with tempfile.TemporaryDirectory() as temp:
            path = make_sample(temp)
            before = authored_files(temp)
            # ODB++ is on in every workspace since it graduated (#321): a job's ODB++ output loads its translator
            # without --enable-butter odb, and a disabled output (kicad below) still loads none.
            cases = [
                ([{"kind": "gerber", "options": {"profileOnly": True}}, {"kind": "ipc2581"},
                  {"kind": "step", "options": {"format": "glb"}}, {"kind": "kicad", "enabled": False},
                  {"kind": "odb"}, {"kind": "bom"}, {"kind": "pdf"}, {"kind": "readme"}],
                 ["fabrication", "ipc2581", "glb", "odb"], {".GM1", ".xml", ".glb", ".tgz", ".csv", ".pdf"}),
                ([{"kind": "odb"}, {"kind": "pnp"}, {"kind": "assembly"}, {"kind": "kicad"},
                  {"kind": "step", "options": {"format": "step"}}],
                 ["odb", "fabrication", "kicad", "step"], {".tgz", ".csv", ".svg", ".kicad_pcb", ".step"}),
                ([{"kind": "bom"}, {"kind": "readme"}], [], {".csv", ".txt"}),
            ]
            for index, (outputs, ids, suffixes) in enumerate(cases):
                with self.subTest(translators=ids):
                    server = Server(path, allow_write=True)
                    runner = server.board_runner = BoardRunner("jsc")
                    try:
                        request = {"definition": {"name": "Loader", "folder": "", "outputs": outputs},
                                   "date": "2026-01-02T03:04:05Z"}
                        headless = runner.headless

                        def legacy_plan(op, *args, **kwargs):
                            result, payload = headless(op, *args, **kwargs)
                            if op == "notebook_output_modules":
                                result.pop("translators", None)
                            return result, payload

                        with patch.object(runner, "_translate", wraps=runner._translate) as translate, \
                             patch.object(runner, "translated_job", wraps=runner.translated_job) as worker:
                            scoped = server.call("run_output_job", dict(request, output_dir=f"scoped-{index}"))
                            self.assertEqual(worker.call_args.kwargs["translator_ids"], ids)
                            scoped_modules = {name for name, _ in resolve(translate.call_args.args[1])}
                            with patch.object(runner, "headless", side_effect=legacy_plan):
                                broad = server.call("run_output_job", dict(request, output_dir=f"broad-{index}"))
                            self.assertIsNone(worker.call_args.kwargs["translator_ids"])
                            broad_modules = {name for name, _ in resolve(translate.call_args.args[1])}
                        self.assertTrue(scoped["ok"], scoped["report"])
                        self.assertTrue(broad["ok"], broad["report"])
                        self.assertTrue(scoped_modules < broad_modules)
                        self.assertNotIn("export-eagle", scoped_modules)
                        self.assertEqual("odb" in scoped_modules, "odb" in ids)
                        self.assertTrue(suffixes <= {Path(row["name"]).suffix for row in scoped["files"]})
                        self.assertEqual({row["name"]: Path(row["path"]).read_bytes() for row in scoped["files"]},
                                         {row["name"]: Path(row["path"]).read_bytes() for row in broad["files"]})
                        self.assertEqual([(row["status"], row["warnings"]) for row in scoped["report"]["outputs"]],
                                         [(row["status"], row["warnings"]) for row in broad["report"]["outputs"]])
                        if "odb" in ids:  # written, not skipped (the sample's unpoured GND pour is a warning)
                            self.assertIn(next(row for row in scoped["report"]["outputs"] if row["kind"] == "odb")["status"], ("ok", "warning"))
                    finally:
                        server.close()
            self.assertEqual(authored_files(temp), before)

    @unittest.skipUnless(load_jsc(), "JavaScriptCore is required")
    def test_propose_planes_fails_without_its_track_width_modules(self):
        # plane-planner.js sizes plane necks with IPC-2152 through WaffleCalc. Without either module the tool fails
        # with the reason; it no longer returns wider IPC-2221 widths that hid the missing module (#239).
        import board_runner
        full = board_runner.resolve
        with tempfile.TemporaryDirectory() as temp:
            path = make_sample(temp)
            for missing, message in (("calculators", "Track widths need the calculators module"),
                                     ("ipc2152", "The IPC-2152 module is not loaded.")):
                with self.subTest(missing=missing):
                    server = Server(path)
                    server.board_runner = BoardRunner("jsc")
                    self.addCleanup(server.board_runner.close)
                    without = lambda names: [entry for entry in full(names) if entry[0] != missing]  # noqa: E731
                    with patch.object(board_runner, "resolve", side_effect=without):
                        with self.assertRaises(ValueError) as failed:
                            server.call("propose_planes", {"mode": "plan"})
                    result = error_result(failed.exception)
                    self.assertTrue(result["isError"])
                    self.assertEqual(result["structuredContent"]["error"]["code"], "tool_failed")
                    self.assertIn(message, result["content"][0]["text"])
            server = Server(path)
            server.board_runner = BoardRunner("jsc")
            self.addCleanup(server.board_runner.close)
            nets = server.call("propose_planes", {"mode": "plan"})["nets"]
            self.assertTrue(nets and all(n["method"].startswith("IPC-2152") for n in nets), nets)

    @unittest.skipUnless(load_jsc(), "JavaScriptCore is required")
    def test_in_process_performance_ignores_wall_clock_changes(self):
        for native_clock in (True, False):
            with self.subTest(native_clock=native_clock):
                runner = BoardRunner("jsc")
                try:
                    context = runner.jsc
                    context.ensure(("headless",))
                    context.evaluate("globalThis.wallTime = 10000; Date.now = () => wallTime;")
                    # Advance the real JSC host clock's input deterministically; leave the JS wall
                    # clock independent. If the C API cannot bind a clock, only counts are valid.
                    tick = 100_000_000
                    symbol = getattr(context.lib, "JSObjectMakeFunctionWithCallback", None) if native_clock else None
                    with patch.object(context.lib, "JSObjectMakeFunctionWithCallback", symbol, create=True), \
                         patch("board_runner.time.monotonic_ns", side_effect=lambda: tick):
                        runner.performance_control("start")
                        runner.performance_control("begin")
                        context.evaluate("wallTime += 5000;")
                        tick += 12_000_000
                        runner.performance_control("end", "completed")
                        source_time = context.value_text(context.evaluate("String(performance.now())"))
                        self.assertEqual(source_time, "15000")
                        row, = runner.performance_control("snapshot", projection="exact")["rows"]
                        self.assertEqual(row["counts"]["completed"], 1)
                        self.assertEqual(row["runP95"], 12 if symbol else None)
                        self.assertEqual(row["endToEndP95"], 12 if symbol else None)
                        runner.performance_control("begin")
                        context.evaluate("wallTime -= 9000;")
                        tick += 20_000_000
                        runner.performance_control("end", "completed")
                        row, = runner.performance_control("snapshot", projection="exact")["rows"]
                        self.assertEqual(row["counts"]["completed"], 2)
                        self.assertEqual(row["runP95"], 20 if symbol else None)
                        row, = runner.performance_control("stop")["rows"]
                        self.assertEqual(row["counts"]["completed"], "1-to-4")
                        self.assertEqual(row["runP95"], "16-to-33ms" if symbol else "not-measured")
                finally:
                    runner.close()

    def test_javascriptcore_and_node_report_identically(self):
        if not load_jsc() or not shutil.which("node"):
            self.skipTest("both JS runtimes are required for parity comparison")
        engines = [BoardRunner("jsc"), BoardRunner("node")]
        for runner in engines:self.addCleanup(runner.close)
        for tool in self.tools:
            a,b=[r.report(tool,self.doc,[]) for r in engines]
            self.assertEqual(a,b)
        project = {"name":"Test","format":"atrium","version":1,"library":[],"documents":[self.doc]}
        base = json.dumps(project)
        self.doc["items"][-1]["width"] = 0.125
        fields = {"section":"changes", "offset":0, "limit":1}
        for runner in engines:
            runner.load_comparison(base, json.dumps(project).encode())
        a,b = [r.revision_page(fields) for r in engines]
        self.assertEqual(a, b)
        self.assertEqual(a["items"][0]["locate_id"], "t")
        fields.update(section="fields", key=a["items"][0]["key"])
        a,b = [r.revision_page(fields) for r in engines]
        self.assertEqual(a, b)
        self.assertEqual(a["items"], [{"label":"Width", "before":"0.08 mm", "after":"0.125 mm"}])
        self.doc["outline"] = [[i,0] for i in range(999)]
        base = json.dumps(project)
        self.doc["outline"] = [[i,2] for i in range(999)]
        for runner in engines:
            runner.load_comparison(base, json.dumps(project).encode("utf-16"))
            key = runner.revision_page({"section":"changes","offset":0,"limit":1})["items"][0]["key"]
            for offset in [0,50,100,993,30,50,1500]:
                result = runner.revision_page({"section":"fields","key":key,"offset":offset,"limit":50})
                self.assertEqual(result["total"],999)
                self.assertEqual(result["items"], [{"label":"Outline · Vertex "+str(i+1), "before":f"({i}, 0) mm",
                    "after":f"({i}, 2) mm"} for i in range(offset, min(offset+50,999))])
            runner.clear_comparison()
            self.assertFalse(runner.has_comparison())
            self.assertRaisesRegex(ValueError,"Reload", runner.revision_page, fields)
        self.assertEqual(engines[0].report("board_connectivity",self.doc,[])["shorts"][0]["nets"],["USB+","USB-"])
        self.assertRaises(ValueError,engines[0].report,"unknown",self.doc,[])

    def test_board_connectivity_joins_current_pours_under_the_project_rules(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "Pour.waffle"
            pad = lambda ident, x: {"id":ident, "kind":"pad", "number":ident, "shape":"rect", "layer":"Top", "w":1, "h":1, "x":x, "y":10, "net":"GND"}
            board = {"id":"pcb", "kind":"pcb", "name":"Board", "grid":0.25, "outline":[[0,0],[30,0],[30,20],[0,20]], "notes":[],
                     "items":[pad("a", 5), pad("b", 25),
                              {"id":"pour", "kind":"polygon", "layer":"Top", "net":"GND", "closed":True, "connectStyle":"direct",
                               "points":[[2,2],[28,2],[28,18],[2,18]]}]}
            write_design(path, {"name":"Pour", "documents":[board], "library":[]})

            def airwires():
                server = Server(path, read_only=True)
                try:
                    return server.call("board_connectivity", {"section":"airwires"})["totals"]["airwires"]
                finally:
                    server.close()

            self.assertEqual(airwires(), 1)
            server = Server(path, allow_write=True)
            try:
                # A rule book that differs from the defaults: the pour is then current only under the project's rules.
                server.call("propose_rule_change", {"mode":"write", "changes":[{"action":"update", "rule_id":"width-1", "set":{"min":0.04}}]})
                self.assertEqual([p["state"] for p in server.call("pour_polygons", {"mode":"write"})["pours"]], ["current"])
            finally:
                server.close()
            self.assertEqual(airwires(), 0)
            design = read_design(path)
            next(i for i in design["documents"][0]["items"] if i["kind"] == "polygon")["points"][0] = [3,3]
            write_design(path, design)
            self.assertEqual(airwires(), 1, "a stale pour joins nothing")

    def test_first_nearby_query_uses_real_copper_on_both_runtimes(self):
        backends = []
        if load_jsc():
            backends.append("jsc")
        if jsc_cli_path():
            backends.append("jsc-cli")
        if shutil.which("node"):
            backends.append("node")
        if not backends:
            self.skipTest("The headless query needs JavaScriptCore or Node")

        def pad(x, y, through=False):
            return {"number":"1", "shape":"rect", "x":x, "y":y, "w":0.8, "h":0.8,
                    **({"drill":0.25, "layer":"Multi"} if through else {"layer":"Top"})}

        definitions = [
            {"id":"anchor", "name":"Offset courtyard", "footprint":{"shapes":[], "pads":[pad(-15, 0)], "courtyard":[2,-1,4,1]}},
            {"id":"edge", "name":"Two lands with one pin number", "footprint":{"shapes":[], "pads":[pad(0, 10, True), pad(0, 5, True)]}},
            {"id":"origin", "name":"Origin probe", "footprint":{"shapes":[], "pads":[pad(0.4, 0)]}},
        ]
        board = {**self.doc, "items":[
            {"id":"u3", "kind":"part", "def":"anchor", "ref":"U3", "value":"", "x":0, "y":0, "angle":90, "layer":"Top"},
            {"id":"probe-edge", "kind":"part", "def":"edge", "ref":"TP1", "value":"", "x":0, "y":0, "angle":0, "layer":"Top"},
            {"id":"probe-origin", "kind":"part", "def":"origin", "ref":"TP2", "value":"", "x":0, "y":0, "angle":0, "layer":"Top"},
            {"id":"via-stack", "kind":"via", "layer":"Multi", "x":0, "y":5.55, "diameter":0.4, "drill":0.25,
             "stackMode":"tmb", "padStack":{"Bottom":{"diameter":1.3}}},
        ]}
        project = {"name":"Nearby", "format":"atrium", "version":1, "library":definitions, "documents":[board]}
        with tempfile.TemporaryDirectory() as temp:
            path = write_design(Path(temp)/"Nearby.waffle", project)
            before = authored_files(temp)
            for backend in backends:
                with self.subTest(backend=backend):
                    server = Server(path)
                    runner = server.board_runner = BoardRunner(backend)
                    try:
                        with patch.object(runner, "call", wraps=runner.call) as call:
                            self.assertEqual(server.call("run_command", {"command":"select", "args":{"document_id":"pcb"}})["total"], 4)
                            loaded = {name for request in call.call_args_list for name, _ in resolve(request.args[1])}
                            self.assertNotIn("viastack", loaded)

                        def query(expression):
                            result = server.call("run_command", {"command":"query", "args":{"document_id":"pcb", "expression":expression}})
                            self.assertEqual(result["changes"], 0)
                            self.assertEqual(result["unknown"], 0)
                            return result

                        for source, expected in [
                            ("pad on layer Top near U3 within 1 mm", "probe-edge/1/1"),
                            ("pad on layer Bottom near U3 within 1 mm", "probe-edge/1/1"),
                            ("pad near origin of U3 within 1 mm", "probe-origin/1"),
                        ]:
                            result = query(source)
                            self.assertEqual(result["count"], 1, result)
                            self.assertEqual([row["id"] for row in result["untrusted_design_text"]["pins"]], [expected])
                        self.assertEqual(query("via near U3 within 1 mm")["ids"], ["via-stack"])
                        self.assertEqual(query("via on layer Top near U3 within 1 mm")["ids"], [])
                        self.assertEqual(query("via on layer Top near U3 within 2 mm")["ids"], ["via-stack"])
                        self.assertEqual(query("via on layer Bottom near U3 within 1 mm")["ids"], ["via-stack"])
                        with self.assertRaisesRegex(ValueError, "nearby anchor is unavailable"):
                            query("pad near Missing within 1 mm")
                    finally:
                        server.close()
                    self.assertEqual(authored_files(temp), before)

    def test_query_tool_builds_a_large_nearby_index_on_both_javascriptcore_engines(self):
        # The jsc helper's timers never fire between calls: a build that paused on one waited out the tool limit.
        backends = (["jsc"] if load_jsc() else []) + (["jsc-cli"] if jsc_cli_path() else [])
        if not backends:
            self.skipTest("JavaScriptCore is required")
        anchor = {"id":"anchor", "name":"Anchor", "footprint":{"shapes":[], "courtyard":[-1,-1,1,1],
                  "pads":[{"number":"1", "shape":"rect", "x":0, "y":0, "w":0.8, "h":0.8, "layer":"Top"}]}}
        vias = [{"id":"v%d" % i, "kind":"via", "layer":"Multi", "x":i % 64 * 2, "y":i // 64 * 2 + 2, "diameter":0.4, "drill":0.2}
                for i in range(4096)]
        board = {**self.doc, "items":[{"id":"u3", "kind":"part", "def":"anchor", "ref":"U3", "value":"", "x":0, "y":0,
                                       "angle":0, "layer":"Top"}, *vias]}
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {"ATRIUM_MCP_TIMEOUT_S":"10"}):
            path = write_design(Path(temp)/"Vias.waffle", {"name":"Vias", "format":"atrium", "version":1,
                                                           "library":[anchor], "documents":[board]})
            for backend in backends:
                with self.subTest(backend=backend):
                    server = Server(path, read_only=True)
                    server.board_runner = BoardRunner(backend)
                    try:
                        result = server.call("query", {"query":"via near U3 within 1.5 mm", "document_id":"pcb"})
                        self.assertEqual([row["id"] for row in result["untrusted_design_text"]["rows"]], ["v0", "v1"])
                    finally:
                        server.close()

    def test_packaged_mcp_resolves_sibling_app_scripts(self):
        ensure_native_host()
        with tempfile.TemporaryDirectory() as temp:
            resources=Path(temp)/"Waffle.app"/"Contents"/"Resources"
            (resources/"app").mkdir(parents=True)
            (resources/"mcp").mkdir()
            # Keep the actual module graph and native helper at their bundled locations.
            shutil.copytree(ROOT/"app",resources/"app",dirs_exist_ok=True,ignore=shutil.ignore_patterns("*.png","*.jpg","fonts"))
            for path in (ROOT/"native").rglob("*.py"):
                relative = path.relative_to(ROOT/"native")
                if relative.parts[0] == "tests":
                    continue
                target = resources/"native"/relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(path, target)
            for path in (ROOT/"mcp").iterdir():
                if path.suffix in (".py",".js"):
                    shutil.copy(path,resources/"mcp"/path.name)
            env = os.environ.copy()
            if sys.platform == "darwin":
                host = resources.parent/"MacOS"/"Waffle"
                host.parent.mkdir()
                shutil.copy2(env.pop("WAFFLE_FOLDER_MCP_HOST"), host)
            project=Path(temp)/"design"/"Folder with spaces.waffle"
            write_design(project, {"name":"Test","format":"atrium","version":1,"library":[],"documents":[self.doc]})
            for args in (["init","--quiet"], ["add","--","."], ["commit","--quiet","-m","Saved project"]):
                subprocess.run(["git","-C",str(project.parent),"-c","user.name=Test","-c","user.email=test@example.invalid",
                                "-c","commit.gpgSign=false",*args],check=True)
            lines=[{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}},
                   {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"board_connectivity","arguments":{"document_id":"pcb","section":"shorts"}}},
                   {"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"compare_git_head","arguments":{}}},
                   {"jsonrpc":"2.0","id":4,"method":"tools/call",
                    "params":{"name":"run_command","arguments":{"command":"select","args":{"document_id":"pcb"}}}},
                   {"jsonrpc":"2.0","id":5,"method":"tools/call",
                    "params":{"name":"run_command","arguments":{"command":"set_grid","mode":"plan",
                                                              "args":{"document_id":"pcb","grid":0.5}}}}]
            result=subprocess.run([sys.executable,str(resources/"mcp"/"server.py"),"--project",str(project)],
                                  input="\n".join(map(json.dumps,lines))+"\n",text=True,capture_output=True,cwd=temp,env=env,timeout=120)
            self.assertEqual(result.returncode,0,result.stderr[-2000:])
            report=json.loads(result.stdout.splitlines()[1])["result"]
            self.assertFalse(report["isError"],report)
            self.assertEqual(json.loads(report["content"][0]["text"])["items"][0]["nets"],["USB+","USB-"])
            revision=json.loads(result.stdout.splitlines()[2])["result"]
            self.assertFalse(revision["isError"],revision)
            self.assertEqual(json.loads(revision["content"][0]["text"])["total"],0)
            selected, plan = [json.loads(line)["result"] for line in result.stdout.splitlines()[3:5]]
            self.assertFalse(selected["isError"], selected)
            self.assertEqual(json.loads(selected["content"][0]["text"])["total"], 3)
            self.assertFalse(plan["isError"], plan)
            edits = json.loads(plan["content"][0]["text"])
            self.assertEqual((edits["mode"], edits["changes"]), ("plan", 1))
            self.assertFalse((resources/"mcp"/"__pycache__").exists())
            self.assertFalse((resources/"native"/"__pycache__").exists())

    def test_new_project_steps_share_one_time_limit(self):
        # Writing a new project takes several calls. Together they stop at the limit, the cancelled or late project is
        # not published, and the engine keeps nothing of it.
        with tempfile.TemporaryDirectory() as temp:
            server = Server(make_sample(temp))
            self.addCleanup(server.close)
            automation, modules = server.automation, ("folder-project-mcp", "templates")
            _, body = automation.js("folder_project", {"action": "template", "id": "blank", "name": "New"}, modules=modules)
            runner, folder = automation.runner(), Path(temp) / "out"
            folder.mkdir()
            headless, limits, actions = runner.headless, automation.limits("folder_project"), []

            def save(before, stop=lambda: None):
                def step(op, args=None, *rest, **options):
                    actions.append(args["action"])
                    if args["action"] == "initial_stop":
                        stop()
                    if args["action"].startswith("initial") and args["action"] != "initial_stop":
                        before()
                    return headless(op, args, *rest, **options)
                actions.clear()
                with patch.object(runner, "headless", side_effect=step):
                    return automation.save_import_folder(folder, {"report": None}, {}, body.encode("utf-8"), [], "New")

            with patch.object(automation, "limits", return_value=(1, limits[1])):
                started = time.monotonic()
                with self.assertRaisesRegex(ToolLimit, "time limit of 1 s"):
                    save(lambda: time.sleep(0.6))
                self.assertLess(time.monotonic() - started, 5)
            self.assertEqual(actions, ["initial", "initial_next", "initial_stop"])
            token = server.import_cancellation = threading.Event()
            with self.assertRaisesRegex(ValueError, "cancelled"):
                save(token.set)
            self.assertEqual(actions, ["initial", "initial_stop"])
            token.clear()
            with self.assertRaisesRegex(ValueError, "cancelled"):  # Not the clean-up's own failure.
                save(token.set, stop=unittest.mock.Mock(side_effect=ToolLimit("The clean-up failed.")))
            token.clear()
            with self.assertRaisesRegex(ValueError, "cancelled"):
                save(token.set)
            server.import_cancellation = None
            with self.assertRaisesRegex(ValueError, "Start the new project"):
                headless("folder_project", {"action": "initial_next"}, modules=modules)
            self.assertEqual(list(folder.iterdir()), [])
            self.assertTrue(Path(save(lambda: None)["path"]).is_file())

    @unittest.skipUnless(shutil.which("node"), "Node is required for worker stdio")
    def test_node_stdio_does_not_require_selectable_pipes(self):
        runner = BoardRunner("node")
        self.addCleanup(runner.close)
        with patch("select.select", side_effect=OSError("Pipes are not selectable")):
            report = runner.report("board_connectivity", self.doc, [])
            self.assertEqual(report["shorts"][0]["nets"], ["USB+", "USB-"])
            worker = runner.worker
            self.assertEqual(runner.report("board_connectivity", self.doc, []), report)
        self.assertIs(runner.worker, worker)

    @unittest.skipUnless(shutil.which("node"), "Node is required for worker recovery")
    def test_node_stdio_deadline_covers_partial_reply(self):
        runner = BoardRunner("node")
        self.addCleanup(runner.close)
        # The child sends the beginning of a response, then takes too long to finish the line.
        code = ('import sys, time; sys.stdin.buffer.read(13); '
                'sys.stdout.write(\'{"text":\'); sys.stdout.flush(); '
                'time.sleep(2); print(\'"late"}\')')
        worker = runner.worker = subprocess.Popen([sys.executable, "-c", code],
                                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        with self.assertRaisesRegex(ToolLimit, "time limit"):
            runner._exchange(worker, (b"x",), timeout=0.5)
        self.assertIsNone(runner.worker)
        self.assertIsNotNone(worker.poll())
        self.assertTrue(worker.stdin.closed and worker.stdout.closed)
        self.assertEqual(runner.report("board_connectivity", self.doc, [])["shorts"][0]["nets"], ["USB+", "USB-"])

    @unittest.skipUnless(shutil.which("node"), "Node is required for worker recovery")
    def test_node_stdio_keeps_empty_first_history_snapshot(self):
        runner = BoardRunner("node")
        self.addCleanup(runner.close)
        project = {"format": "atrium", "version": 1, "name": "First saved board",
                   "documents": [self.doc], "library": []}
        result = json.loads(runner.call(
            "WaffleProjectHistoryReport", ("project-history-summary",),
            {"before": None, "after": "first", "nativeFolder": True},
            b"", json.dumps(project).encode("utf-8"), timeout=5, retry=True))
        self.assertGreater(result["total"], 0)
        self.assertIn("Board", result["text"])

    @unittest.skipUnless(shutil.which("node"), "Node is required for worker recovery")
    def test_node_crash_reloads_comparison_on_same_request(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "Board.waffle"
            project = {"name":"Test", "format":"atrium", "version":1, "library":[], "documents":[self.doc]}
            write_design(path, project)
            project["id"] = read_design(path)["id"]
            for args in (["init","--quiet"], ["add","--","."], ["commit","--quiet","-m","Saved project"]):
                subprocess.run(["git","-C",temp,"-c","user.name=Test","-c","user.email=test@example.invalid",
                                "-c","commit.gpgSign=false",*args],check=True)
            self.doc["items"][-1]["width"] = 0.15
            write_design(path, project)
            server = Server(path)
            worker = server.board_runner = BoardRunner("node")
            self.addCleanup(server.close)
            first = server.call("compare_git_head", {})
            self.assertIn("t", [item.get("locate_id") for item in first["items"]])
            initial_pid = worker.worker.pid
            original = worker.revision_page
            def crash_once(options):
                if worker.worker.pid == initial_pid:
                    worker.worker.kill()
                    worker.worker.wait()
                return original(options)
            with patch.object(worker, "revision_page", crash_once):
                self.assertEqual(server.call("compare_git_head", {}), first)
            self.assertNotEqual(worker.worker.pid, initial_pid)

    @unittest.skipUnless(shutil.which("node"), "Node is required for engine selection")
    def test_translate_engine_selection_and_import_limits(self):
        import base64
        from board_runner import _run_child
        for engine in ("node", " node "):
            with patch.dict(os.environ, {"ATRIUM_MCP_ENGINE": engine}):
                self.assertIsNone(jsc_cli_path())
                runner = BoardRunner()
                self.addCleanup(runner.close)
                self.assertEqual(runner.backend, "node")
                self.assertIsNone(runner.jsc)
                self.assertIsNotNone(runner.node)
                with patch("board_runner._run_child", return_value='{"ok":true,"files":[]}\n') as run_child:
                    runner._translate({"op": "translate"}, ("model",), b"{}", 10, 2 << 30, None, None)
                self.assertEqual(run_child.call_args.args[0][0], runner.node)

        # Real non-mocked Node translate("import", "altium", ...) on Signals.PcbDoc
        with patch.dict(os.environ, {"ATRIUM_MCP_ENGINE": " node "}):
            runner = BoardRunner()
            self.addCleanup(runner.close)
            signals = ROOT / "tests/fixtures/altium/signals-ascii/Signals.PcbDoc"
            payload = json.dumps([{"name": "Signals.PcbDoc", "path": "Signals.PcbDoc",
                                   "data": base64.b64encode(signals.read_bytes()).decode("ascii")}],
                                 separators=(",", ":")).encode("ascii")
            head, body = runner.translate("import", "altium", {}, payload, 30, 512 << 20)
            self.assertEqual(head["report"]["translator"], "altium")
            project = json.loads(body)
            pcb = next(d for d in project["documents"] if d["kind"] == "pcb")
            self.assertEqual(len(pcb["outline"]), 4)
            self.assertEqual(sum(1 for item in pcb["items"] if item["kind"] == "track"), 3)

        # Real Node RSS limit enforcement via _run_child
        node_bin = shutil.which("node")
        with self.assertRaisesRegex(ValueError, "used more than 32 MB of memory and was stopped"):
            _run_child([node_bin, "-e", "const a=[]; for(;;) a.push(Buffer.alloc(4<<20, 1));"],
                       (), 10, task="translation", memory=32 << 20)

        if load_jsc():
            for engine in ("jsc", "inprocess"):
                with patch.dict(os.environ, {"ATRIUM_MCP_ENGINE": engine}):
                    self.assertIsNone(jsc_cli_path())
                    runner = BoardRunner()
                    self.addCleanup(runner.close)
                    self.assertEqual(runner.backend, "jsc")
                    self.assertIsNotNone(runner.jsc)
                    self.assertIsNone(runner.node)
                    with patch("board_runner._run_child", return_value='{"ok":true,"files":[]}\n') as run_child:
                        runner._translate({"op": "translate"}, ("model",), b"{}", 10, 2 << 30, None, None)
                    self.assertEqual(run_child.call_args.args[0][0], sys.executable)

            with patch("board_runner.safe_which", return_value=None), patch.dict(os.environ, {"ATRIUM_MCP_ENGINE": ""}):
                fallback = BoardRunner()
                self.addCleanup(fallback.close)
                self.assertIsNone(fallback.node)
                self.assertIsNotNone(fallback.jsc)
                with patch("board_runner._run_child", return_value='{"ok":true,"files":[]}\n') as run_child:
                    fallback._translate({"op": "translate"}, ("model",), b"{}", 10, 2 << 30, None, None)
                self.assertEqual(run_child.call_args.args[0][0], sys.executable)
                with patch.dict(os.environ, {"ATRIUM_MCP_ENGINE": "node"}):
                    self.assertRaises(ValueError, BoardRunner)

            explicit = BoardRunner("jsc")
            self.addCleanup(explicit.close)
            self.assertEqual(explicit.backend, "jsc")
            self.assertIsNone(explicit.node)
            # The engine without Node answers in the same pieces: whole project text, every item in place.
            in_process = json.loads(explicit.translate("import", "altium", {}, payload, 60, 512 << 20)[1])
            shape = lambda project: [(d["kind"], [item["kind"] for item in d["items"]]) for d in project["documents"]]
            self.assertEqual(shape(in_process), shape(project))
            with patch("board_runner._run_child", return_value='{"ok":true,"files":[]}\n') as run_child:
                explicit._translate({"op": "translate"}, ("model",), b"{}", 10, 2 << 30, None, None)
            self.assertEqual(run_child.call_args.args[0][0], sys.executable)

        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "Signals.PcbDoc"
            shutil.copy2(ROOT / "tests/fixtures/altium/signals-ascii/Signals.PcbDoc", path)
            server = Server(path)
            self.addCleanup(server.close)
            self.assertIn("export", server.automation.SLOW_OPS)
            self.assertIn("folder_project", server.automation.SLOW_OPS)
            with patch.dict(os.environ, {"ATRIUM_MCP_MEMORY_MB": "3072"}):
                self.assertEqual(server.automation.limits("import")[1], 3072 << 20)
            with patch.object(server.automation.runner(), "translate", return_value=({"folder_provenance": {}, "report": {"kinds": [], "modelObjects": []}}, None)) as tr:
                server.automation.tool_import_design({"paths": [path.name], "translator": "altium", "mode": "preview"})
                self.assertEqual(tr.call_args.args[5], 2048 << 20)

            class FakeFolder:
                def run(self, *args, **kwargs): return ({"source_sha256": server.digest}, "[]")
                def export_models(self, *args, **kwargs): return b"{}"
                def export_originals(self, *args, **kwargs): raise AssertionError("export_originals must not run")

            server.folder = FakeFolder()
            with patch.object(server.folder, "run", wraps=server.folder.run) as frun, \
                 patch.object(server.folder, "export_originals") as f_orig, \
                 patch.object(server.automation, "js", side_effect=[({"modules": []}, None), ({"working": False}, "{}")]), \
                 patch.object(server.automation.runner(), "translate", return_value=({"files": [], "report": {"kinds": [], "modelObjects": []}}, None)):
                server.automation.loaded = (server.digest, server.automation.runner().generation)
                with server.automation.translated_output("kicad", {}):
                    pass
                self.assertFalse(frun.call_args.kwargs["originals"])
                f_orig.assert_not_called()

class ScriptSandboxTests(unittest.TestCase):
    """MCP run_script: filesystem, process and network access must stay confined."""
    def setUp(self):
        sys.path.insert(0, str(ROOT / "mcp"))
        from automation import SCRIPT_MODULES
        self.modules = SCRIPT_MODULES
        self.project = json.dumps({"name":"Test","format":"atrium","version":1,"library":[],
                                   "documents":[{"id":"pcb","kind":"pcb","name":"Board","grid":0.25,"outline":[],"notes":[],"items":[]}]}).encode()

    def run_script(self, runner, code, timeout=1.0):
        started = time.monotonic()
        try:
            head, _ = runner.sandbox(self.modules, {"code": code, "timeoutMs": int(timeout * 1000), "args": None}, self.project, timeout)
            error = head["error"]
        except ValueError as e:
            error = str(e)
        return error, time.monotonic() - started

    @unittest.skipUnless(load_jsc(), "JavaScriptCore is required")
    def test_jsc_scripts_cannot_hang_or_exhaust_the_server(self):
        runner = BoardRunner("jsc")
        self.addCleanup(runner.close)
        for code in ("await null; for (;;) {}", "await api.items.count(); while (true) {}", "for (;;) {}"):
            error, elapsed = self.run_script(runner, code)
            self.assertIn("time limit", error, code)
            self.assertLess(elapsed, 1 + 2.5, code)
        error, elapsed = self.run_script(runner, "const spin = () => Promise.resolve().then(spin); spin(); return 1;")
        self.assertRegex(error, "time limit|memory")
        self.assertLess(elapsed, 1 + 2.5)
        error, _ = self.run_script(runner, "const a = []; for (;;) a.push(new Array(1e6).fill(1.5));", timeout=20)
        self.assertRegex(error, "memory|time limit")
        error, _ = self.run_script(runner, 'return Function("return this")().constructor.constructor("return process")()')
        self.assertIn("process", error)
        head, body = runner.sandbox(self.modules, {"code": "return 6 * 7", "timeoutMs": 1000, "args": None}, self.project, 1.0)
        self.assertEqual((head["error"], head["result"]), (None, 42))

    def test_unchanged_script_omits_only_the_transactional_return_snapshot(self):
        backends = [name for name, available in (("jsc", load_jsc()), ("node", shutil.which("node"))) if available]
        if not backends:
            self.skipTest("No script backend is available")
        for backend in backends:
            with self.subTest(backend=backend), patch.dict(os.environ, {"ATRIUM_ALLOW_NODE_SCRIPTS": "1"}):
                runner = BoardRunner(backend)
                try:
                    def run(code):
                        return runner.sandbox(self.modules, {"code": code, "timeoutMs": 2000}, self.project, 2)
                    read, body = run("return api.items.count();")
                    self.assertEqual(read, {"log": [], "error": None, "result": 0, "transactions": 0, "unchanged": True})
                    self.assertIsNone(body)

                    edit = "await api.transaction('Rename', tx => tx.setDocument('pcb', {name:'Renamed'}));"
                    changed, body = run(edit + "return {unchanged: true, transactions: 0};")
                    self.assertNotIn("unchanged", changed)
                    self.assertEqual(changed["transactions"], 1)
                    self.assertEqual(changed["result"], {"unchanged": True, "transactions": 0})
                    self.assertEqual(json.loads(body)["documents"][0]["name"], "Renamed")
                    failed, body = run(edit + "throw Error('discard');")
                    self.assertEqual((failed["error"], failed["transactions"], body), ("discard", 1, None))
                    self.assertNotIn("unchanged", failed)
                finally:
                    runner.close()

    @unittest.skipUnless(load_jsc(), "JavaScriptCore is required")
    def test_in_process_calls_have_time_and_memory_limits(self):
        """Every in-process call runs under the watchdog."""
        from board_runner import JavaScriptCore, ToolLimit
        context = JavaScriptCore(load_jsc(), ())
        self.addCleanup(context.close)
        context.evaluate("globalThis.Spin = function () { for (;;) {} };"
                         "globalThis.Grow = function () { const a = []; for (;;) a.push(new Array(1e5).fill(1)); };"
                         "globalThis.Ok = function (x) { return x + '!'; };")
        started = time.monotonic()
        self.assertRaisesRegex(ToolLimit, "time limit", context.run, (b"x",), "Spin", 1)
        self.assertLess(time.monotonic() - started, 3)
        self.assertRaisesRegex(ToolLimit, "memory limit", context.run, (b"x",), "Grow", 30, 200 << 20)
        self.assertEqual(context.run((b"x",), "Ok", 5, 1 << 30), "x!")

    @unittest.skipUnless(load_jsc(), "JavaScriptCore is required")
    def test_configured_memory_limit_says_how_to_raise_it(self):
        from board_runner import JavaScriptCore, MemoryLimit
        context = JavaScriptCore(load_jsc(), ())
        self.addCleanup(context.close)
        context.evaluate("globalThis.Grow = function () { const a = []; for (;;) a.push(new Array(1e5).fill(1)); };")
        with self.assertRaises(ToolLimit) as raised:
            context.run((b"x",), "Grow", 30, MemoryLimit(200 << 20))
        self.assertIn("set ATRIUM_MCP_MEMORY_MB (megabytes, now 200, at most 16384), for example to 400.", str(raised.exception))
        self.assertEqual(MemoryLimit(16384 << 20).hint(), "")
        # A call counts its growth from its own start; the steps of one operation all count from the first.
        limit = MemoryLimit(200 << 20)
        self.assertEqual([MemoryLimit.start(limit, now) for now in (5, 9)], [5, 9])
        limit.steps = True
        self.assertEqual([MemoryLimit.start(limit, now) for now in (5, 9)], [5, 5])
        self.assertEqual(MemoryLimit.start(200 << 20, 9), 9)
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "Signals.PcbDoc"
            shutil.copy2(ROOT / "tests/fixtures/altium/signals-ascii/Signals.PcbDoc", path)
            server = Server(path)
            self.addCleanup(server.close)
            with patch.dict(os.environ, {"ATRIUM_MCP_MEMORY_MB": "3072"}):
                self.assertIn("now 3072", server.automation.limits("import")[1].hint())

    @unittest.skipUnless(load_jsc(), "JavaScriptCore is required")
    def test_text_decoder_polyfill_decodes_every_label_across_chunks(self):
        from board_runner import JavaScriptCore
        context = JavaScriptCore(load_jsc(), ("headless",))
        self.addCleanup(context.close)
        context.evaluate("globalThis.DecodeCases = json => JSON.stringify(JSON.parse(json).map(([label, options, bytes]) => {"
                         "try { return new TextDecoder(label, options).decode(new Uint8Array(bytes)); } catch (e) { return '!' + e.name; } }));")
        text = "a" * 8191 + "\U0001f600" + "\u00e9" * 9000 + "\u4e2d" + "\U0001f600" * 5000
        undefined_1252 = (0x81, 0x8d, 0x8f, 0x90, 0x9d)
        cases = [
            ("utf-8", {}, b"", ""),
            ("utf-8", {"fatal": True}, bytes(range(32, 127)) * 300, bytes(range(32, 127)).decode() * 300),
            ("utf-8", {"fatal": True}, text.encode(), text),
            ("utf-8", {}, b"\xef\xbb\xbfhi", "hi"),
            ("utf-8", {"ignoreBOM": True}, b"\xef\xbb\xbfhi", "\ufeffhi"),
            ("utf-8", {}, b"a\xffb\xed\xa0\x80c", "a\ufffdb\ufffd\ufffd\ufffdc"),
            ("utf-8", {"fatal": True}, b"a\xffb", "!TypeError"),
            ("utf-16le", {}, b"\xff\xfe" + text.encode("utf-16-le") + b"\x00", text + "\ufffd"),
            ("utf-16be", {}, text.encode("utf-16-be"), text),
            ("windows-1252", {}, bytes(range(256)) * 40,
             "".join(chr(b) if b in undefined_1252 else bytes([b]).decode("cp1252") for b in range(256)) * 40),
        ]
        got = json.loads(context.run((json.dumps([[label, options, list(data)] for label, options, data, _ in cases]).encode(),), "DecodeCases"))
        for (label, options, _, expected), value in zip(cases, got):
            self.assertEqual(value, expected, (label, options))

    @unittest.skipUnless(load_jsc(), "JavaScriptCore is required")
    def test_text_decoder_polyfill_memory_stays_near_its_output(self):
        # A new array per 8192-unit chunk held about six bytes per decoded byte in JavaScriptCore,
        # which pushed a 95 MB import payload over the default MCP memory limit. The output string
        # takes two bytes per character and the input one, so 64 MB stays well under 300 MB.
        script = ("import resource, sys; sys.path.insert(0, %r)\n"
                  "from board_runner import JavaScriptCore, load_jsc\n"
                  "c = JavaScriptCore(load_jsc(), ('headless',))\n"
                  "c.evaluate(\"globalThis.Decode = n => String(new TextDecoder('utf-8', {fatal: true}).decode(new Uint8Array(+n).fill(97)).length);\")\n"
                  "base = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss\n"
                  "length = c.run((b'67108864',), 'Decode')\n"
                  "scale = 1 if sys.platform == 'darwin' else 1024\n"
                  "print(length, (resource.getrusage(resource.RUSAGE_SELF).ru_maxrss - base) * scale >> 20)\n") % str(ROOT / "mcp")
        out = subprocess.run([sys.executable, "-I", "-c", script], capture_output=True, text=True, timeout=300, check=True).stdout.split()
        self.assertEqual(out[0], str(64 << 20))
        self.assertLess(int(out[1]), 300)

    @unittest.skipIf(os.name == "nt", "Windows has no resource module to read the peak from")
    def test_a_child_of_a_large_process_starts_at_its_own_peak(self):
        # Linux hands ru_maxrss on through fork and exec: a server that once used 1 GB had every script stopped at once.
        child = "import sys; sys.path.insert(0, %r); from board_runner import _peak_rss; print(_peak_rss() >> 20)" % str(ROOT / "mcp")
        parent = "import subprocess, sys; held = b'x' * (400 << 20); subprocess.run([sys.executable, '-I', '-c', %r], check=True)" % child
        out = subprocess.run([sys.executable, "-I", "-c", parent], capture_output=True, text=True, timeout=60, check=True).stdout
        self.assertLess(int(out), 300)

    def test_a_translation_stopped_within_its_first_line_says_why(self):
        from board_runner import MemoryLimit, _run_child

        def stopped(script, **options):
            with self.assertRaises(ValueError) as caught:
                _run_child([sys.executable, "-I", "-c", "import json, os, sys\nsys.path.insert(0, %r)\n" % str(ROOT / "mcp") + script],
                           (b"{}",), 30, task="translation", **options)
            return str(caught.exception)
        piece = "os.write(1, b'{\"report\":{\"rows\":[1,')\n"
        self.assertEqual(stopped(piece + "os.write(1, json.dumps({'error': 'The \"second\" piece failed.'}).encode()); sys.exit(1)"),
                         'The "second" piece failed.')
        incomplete = "The translation process stopped before returning complete results."
        for rest in ("sys.exit(1)", "os.write(1, b'{\"error\": \"The sec'); sys.exit(1)"):
            self.assertEqual(stopped(piece + rest), incomplete)
        # The project's text too, after a whole first line.
        self.assertEqual(stopped("os.write(1, b'{}\\n{\"documents\":['); os.write(1, b'{\"error\":\"Late.\"}\\n'); sys.exit(1)"), "Late.")
        # The memory guard's exit status is enough: its own text can be cut or have the rest of a piece after it.
        for rest in ("from board_runner import _memory_guard\n_memory_guard(1, task='translation')\nimport time; time.sleep(20)",
                     "os.write(1, b'{\"error\": \"The tr'); os._exit(3)"):
            self.assertRegex(stopped(piece + rest, guarded=MemoryLimit(64 << 20)),
                             r"^The translation used more than 64 MB of memory and was stopped\. To allow more, set ATRIUM_MCP_MEMORY_MB")

    def test_import_preview_has_the_size_limit_of_a_save(self):
        from server import Server
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "Signals.PcbDoc"
            shutil.copy2(ROOT / "tests/fixtures/altium/signals-ascii/Signals.PcbDoc", path)
            server = Server(path)
            self.addCleanup(server.close)
            automation = server.automation
            head = {"report": {"translator": "altium", "kinds": [], "modelObjects": []}}
            limit = path.stat().st_size + 10
            save = {"paths": [path.name], "mode": "save-as", "destination": "Signals"}
            with patch.object(automation, "IMPORT_BYTES", limit), patch.object(automation.runner(), "translate") as translate, \
                    patch.object(automation, "save_import_folder", return_value={"path": "saved"}) as saved:
                for body in ("x" * (limit + 1), "\u00e9" * (limit // 2 + 1)):
                    translate.side_effect = lambda *_, **__: (dict(head, folder_provenance={}), body)
                    for args in ({"paths": [path.name], "mode": "preview"}, save):
                        with self.assertRaisesRegex(ValueError, "larger than 256 MB"):
                            automation.tool_import_design(dict(args))
                saved.assert_not_called()
                translate.side_effect = lambda *_, **__: (dict(head, folder_provenance={}), "x" * limit)
                self.assertEqual(automation.tool_import_design({"paths": [path.name], "mode": "preview"})["mode"], "preview")
            preview = automation.tool_import_design({"paths": [path.name], "mode": "preview"})
            self.assertIsNone(preview["path"])
            self.assertTrue(Path(automation.tool_import_design(save)["path"]).exists())

    def test_child_processes_are_killed_at_the_deadline(self):
        from board_runner import _run_child
        started = time.monotonic()
        with self.assertRaisesRegex(ValueError, "time limit"):
            _run_child([sys.executable, "-c", "import time; time.sleep(60)"], (b"{}",), 0.2)
        self.assertLess(time.monotonic() - started, 0.2 + 3)

    @unittest.skipUnless(shutil.which("node"), "Node is required")
    def test_node_scripts_need_opt_in_and_cannot_escape(self):
        runner = BoardRunner("node")
        self.addCleanup(runner.close)
        with patch.dict(os.environ, {"ATRIUM_ALLOW_NODE_SCRIPTS": ""}):
            self.assertRaisesRegex(ValueError, "disabled under Node", runner.sandbox, self.modules, {"code": "return 1"}, self.project, 1)
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {"ATRIUM_ALLOW_NODE_SCRIPTS": "1"}):
            target = Path(temp) / "pwned.txt"
            escape = ('const g = api.constructor.constructor("return this")(); const P = g.constructor.constructor("return process")();'
                      'return P.getBuiltinModule("child_process").execSync("echo PWNED > ' + str(target) + '").toString();')
            error, _ = self.run_script(runner, escape)
            self.assertFalse(target.exists(), "the vm escape must not run commands")
            self.assertTrue(error)
            error, elapsed = self.run_script(runner, "await null; for (;;) {}")
            self.assertIn("time limit", error)
            self.assertLess(elapsed, 1 + 2.5)

    def test_node_permission_flag_and_safe_path_dirs(self):
        from board_runner import _node_permission_flag, _safe_path_dirs, safe_which

        self.assertIsNone(_node_permission_flag("18.20.4"))
        self.assertIsNone(_node_permission_flag("not-a-version"))
        self.assertEqual(_node_permission_flag("20.11.0"), "--experimental-permission")
        self.assertEqual(_node_permission_flag("22.0.0"), "--experimental-permission")
        self.assertEqual(_node_permission_flag("22.12.0"), "--experimental-permission")
        self.assertEqual(_node_permission_flag("22.13.0"), "--permission")
        self.assertEqual(_node_permission_flag("v22.13-rc1"), "--permission")
        self.assertEqual(_node_permission_flag("23.4.0"), "--experimental-permission")
        self.assertEqual(_node_permission_flag("23.5.0"), "--permission")
        self.assertEqual(_node_permission_flag("24.0.0"), "--permission")
        with patch.object(os, "name", "nt"), patch.object(os, "pathsep", ";"), patch.object(
                os.path, "splitdrive", side_effect=lambda p: (p[:2], p[2:]) if len(p) >= 2 and p[1] == ":" else ("", p)), patch.object(
                os.path, "isabs", side_effect=lambda p: p.startswith(("\\", "/")) or (len(p) >= 3 and p[1:3] in (":\\", ":/"))):
            self.assertEqual(_safe_path_dirs('.;relative;\\DriveRel;"C:\\Program Files\\nodejs";C:\\Tools'),
                             ["C:\\Program Files\\nodejs", "C:\\Tools"])
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            (Path(first) / "node").write_text("posix shim", encoding="utf-8")
            (Path(second) / "node.EXE").write_text("exe", encoding="utf-8")
            (Path(second) / "python3.12.EXE").write_text("py", encoding="utf-8")
            fake_path = f'"{first}";{second}'
            with patch.object(os, "name", "nt"), patch.object(os, "pathsep", ";"), patch.dict(
                    os.environ, {"PATH": fake_path, "PATHEXT": ""}), patch.object(
                    os.path, "splitdrive", return_value=("C:", "")), patch.object(
                    os.path, "isabs", return_value=True):
                # Ignores extensionless POSIX shim in `first` and resolves dotted executable via fallback PATHEXT.
                self.assertEqual(safe_which("node"), os.path.abspath(os.path.join(second, "node.EXE")))
                self.assertEqual(safe_which("python3.12"), os.path.abspath(os.path.join(second, "python3.12.EXE")))


class SandboxEnvTests(unittest.TestCase):
    """A sandboxed child gets none of the server's variables, except what Windows needs to start a process."""
    PARENT = {"SystemRoot": "C:\\Windows", "windir": "C:\\Windows", "SystemDrive": "C:", "PATH": "C:\\Tools",
              "USERPROFILE": "C:\\Users\\someone", "TEMP": "C:\\Users\\someone\\Temp", "GITHUB_TOKEN": "secret",
              "ATRIUM_ALLOW_NODE_SCRIPTS": "1"}
    WINDOWS = {"SYSTEMROOT": "C:\\Windows", "SYSTEMDRIVE": "C:", "WINDIR": "C:\\Windows"}

    def test_sandbox_env_per_platform(self):
        from board_runner import sandbox_env
        with patch.dict(os.environ, self.PARENT, clear=True):
            with patch.object(os, "name", "nt"):
                self.assertEqual(sandbox_env(), self.WINDOWS)
                self.assertEqual(sandbox_env({"EXTRA": "1"}), dict(self.WINDOWS, EXTRA="1"))
            with patch.object(os, "name", "posix"):
                self.assertEqual(sandbox_env(), {})

    def test_extension_host_and_pdf_reader_start_with_the_sandbox_env(self):
        import butter_datasheets
        from board_runner import sandbox_env
        import extensions
        started = {}

        def on_windows(extra=()):
            with patch.object(os, "name", "nt"):
                return sandbox_env(extra)

        def run_child(command, parts, timeout, **options):
            started["extension"] = options["env"]
            return '{"ok":true,"result":{"extensions":[]}}\n'

        def run(command, **options):
            started["pdf"] = options["env"]
            return subprocess.CompletedProcess(command, 0, b"{}", b"")

        class Automation:
            server = type("Server", (), {"read_only": True})()
            def runner(self):
                return type("Runner", (), {"node": "node"})()
            def limits(self, op):
                return 10, 1 << 28

        with patch.dict(os.environ, self.PARENT, clear=True), \
                patch("extensions.sandbox_env", on_windows, create=True), patch("board_runner.sandbox_env", on_windows), \
                patch.object(extensions, "_node_major", return_value=24), \
                patch.object(extensions, "_node_sandbox_flags", return_value=[]), \
                patch.object(extensions, "_run_child", run_child), \
                patch("board_runner.safe_which", return_value="node"), \
                patch.object(butter_datasheets.subprocess, "run", run):
            extensions.run_host(Automation(), "list", {}, b"")
            butter_datasheets.extract("text", {}, b"")
        self.assertEqual(started, {"extension": self.WINDOWS, "pdf": self.WINDOWS})

    @unittest.skipUnless(shutil.which("node"), "Node is required")
    def test_extension_worker_uses_the_host_permission_flag(self):
        # Node 20 to 22.12 accept only --experimental-permission, so the worker reuses the host's spelling.
        script = """const {permissionFlag} = require(process.argv[1]);
          const flags = [["--max-old-space-size=256", "--experimental-permission", "--allow-fs-read=/app"],
                         ["--permission", "--allow-child-process"], ["--max-old-space-size=256"]];
          console.log(JSON.stringify(flags.map(argv => { try { return permissionFlag(argv); } catch (e) { return e.message; } })));"""
        out = subprocess.run([shutil.which("node"), "-e", script, str(ROOT / "mcp" / "extension-host.cjs")],
                             capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)
        self.assertEqual(json.loads((out.stdout.splitlines() or ["null"])[0]), ["--experimental-permission", "--permission",
                                                            "The extension host was started without Node's permission model."],
                         out.stderr)

    @unittest.skipUnless(shutil.which("node"), "Node is required")
    def test_extension_worker_that_starts_slowly_answers_and_one_that_ends_says_why(self):
        import board_runner
        import extensions
        from automation import ToolError
        project = json.dumps({"name": "Test", "format": "atrium", "version": 1, "library": [],
                              "documents": [{"id": "board", "name": "Board", "kind": "pcb", "items": []}]}).encode()
        automation = SimpleNamespace(server=SimpleNamespace(read_only=True), limits=lambda op: (60, 1 << 31),
                                     runner=lambda: SimpleNamespace(node=shutil.which("node")))

        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        here = Path(temp.name).resolve()
        for name in ("extension-host.cjs", "pipe-frames.js"):
            shutil.copy(ROOT / "mcp" / name, here)
        worker = (ROOT / "mcp/extension-worker.cjs").read_text(encoding="utf-8")

        def compute(before):
            """The calculator's answer from a worker process that runs `before` first."""
            (here / "extension-worker.cjs").write_text(before + "\n" + worker, encoding="utf-8")
            return extensions.run_host(automation, "execute", {
                "command": "calculators.compute", "args": ["track", {"current": 2, "rise": 10, "copper": 1}]}, project)[0]
        with patch.object(extensions, "HERE", here), patch.object(board_runner, "HERE", here):
            self.assertGreater(compute("Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5500);")["value"]["widthMm"], 0.2)
            for before, why in (("throw Error('no such drive');", "ended with exit code 1: Error: no such drive"),
                                ("throw 'no such drive';", "ended with exit code 1."),
                                ("process.exit(0);", "ended with exit code 0."), ("process.kill(process.pid, 'SIGKILL');", "ended ")):
                with self.assertRaises(ToolError) as caught:
                    compute(before)
                self.assertIn(why, str(caught.exception))


if __name__ == "__main__":
    unittest.main()
