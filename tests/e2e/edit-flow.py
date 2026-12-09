#!/usr/bin/env python3
"""Edit flow: import -> edit through the MCP server -> save back into the source format -> equivalence.

The end-to-end suite (run.py) proves an unedited import against the source and the original
tool's outputs. This suite continues from there, the way a user does: it opens a foreign board,
drags, rotates, flips and places components, routes a connection, saves, and then checks what the
other tool would read.

  import      mcp/server.py import_design into a native project beside a scratch copy of the source
  clean       save back with no edits: the saved file must read the same as the original
  slide       drag one via through a script transaction, save back
  drag        move one footprint, save back
  turn        a quarter turn of one footprint and one routed connection, saved as the Altium copy only
  rework      rotate, flip, duplicate (place) and route, save back
  sidecar     the project still opens with its .waffle folder deleted
  safety      the source files are byte-identical and nothing was created beside them

Every edit is a real tools/call over the server's stdio transport in write mode, each bound to the
revision the previous one returned. Each save-back target is one of the registered writers:

  kicad               the KiCad writer (from a KiCad source: the same format; from Altium: a conversion)
  altium-source-copy  the binary Altium writer, which patches the original records. It holds lock
                      changes, a footprint's translation, any rotation and board-side flips, added (placed
                      or duplicated) and deleted footprints (#322), union member edits (components, polygons, regions, tracks, arcs),
                      changes to tracks, arcs and vias, added and removed routing, and the pour engine's
                      fill of the edited board; anything else must be refused by name with nothing written.
  eagle               the Eagle XML writer, which rebuilds the board from the edited project.

tests/e2e/edit-flow.cjs reads every saved file with the independent oracles and never with the
importer it is checking. Results use the end-to-end suite's rows and report; edit-known-failures.json
lists the defects the flow shows today, each with the checks it turns red and how badly (its limits):
a listed check that fails worse than recorded is a new failure.

  python3 tests/e2e/edit-flow.py [--tier fast|full] [--fetch] [--only ID ...] [--mutations] [--update-limits] [--json OUT] [--keep DIR]

fast (default) runs the vendored boards; full adds every project in tests/e2e/corpus.json.
Exit status 1 when a gating check fails that edit-known-failures.json does not list, or a listed
failure now passes.
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "support"))
import run as full  # noqa: E402  (corpus, fixtures and the report of the end-to-end suite)
from native_sample import ensure_native_host  # noqa: E402

SERVER = ROOT / "mcp/server.py"
BOARD = (".pcbdoc", ".kicad_pcb", ".brd")
SCH = (".schdoc", ".kicad_sch", ".sch")
VENDORED = [
    {"id": "demo-kicad", "translator": "kicad", "files": ["tests/fixtures/import/demo.kicad_pcb"]},
    {"id": "census-kicad-edit", "translator": "kicad",
     "files": ["tests/fixtures/census/kicad/census.kicad_pcb", "tests/fixtures/census/kicad/census.kicad_pro"]},
    {"id": "kicad-sch-edit", "translator": "kicad",
     "files": ["tests/fixtures/import/root.kicad_sch", "tests/fixtures/import/child.kicad_sch"]},
    {"id": "pidp11-io-expander-edit", "translator": "altium",
     "files": ["tests/fixtures/altium/pidp11-io-expander/PiDP11IOExpander.PcbDoc",
               "tests/fixtures/altium/pidp11-io-expander/PiDP11IOExpander.SchDoc"]},
]
TARGETS = {"kicad": ("kicad",), "altium": ("altium-source-copy", "kicad")}
# ---- Eagle: a board saved back as Eagle XML, read by eagle-oracle.cjs (the census's Eagle reader).
# demo-eagle-edit is the import demo; census-eagle-edit the census board, with a locked element,
# restring and elongation rules, keep-outs, a cutout, a hatched pour and a smashed element.
VENDORED += [
    {"id": "demo-eagle-edit", "translator": "eagle", "files": ["tests/fixtures/import/demo-eagle.brd", "tests/fixtures/import/demo-eagle.sch"]},
    {"id": "census-eagle-edit", "translator": "eagle", "files": ["tests/fixtures/census/eagle/census.brd", "tests/fixtures/census/eagle/census.sch"]},
]
TARGETS["eagle"] = ("eagle",)
# Saved-file mutations per target, from mutations.json (edit-flow.cjs MUTATIONS and EAGLE_MUTATIONS).
MUTATION_SETS = {"kicad": "editFlow", "eagle": "editFlowEagle"}
SCH_MOVE = """const parts = await api.items.list({doc: args.doc, kind: "part", fields: ["id", "ref", "x", "y"]});
const p = parts.find(x => x.ref === args.ref) || parts[0];
if (!p) return null;
await api.transaction("Move schematic part", tx => tx.move(p.id, args.dx, args.dy));
return {id: p.id, ref: p.ref, from: [p.x, p.y], to: [p.x + args.dx, p.y + args.dy]};"""
# ---- end Eagle
# What the binary Altium writer cannot hold. It must say so in its own words and write nothing
# ("lossless or ask"); any other error is a failed save. app/packages/translator-worker/source-copy.js, pcb-patch.js.
LOCKED = "Grouped footprints"  # a union moves as one in Altium
COPPER_LOCKED = "polygon-generated copper"
WRITER_REFUSALS = "|".join((LOCKED, COPPER_LOCKED, "Only X/Y translation, rotation, board-side flips", "between Altium's 2.54 nm coordinates",
                            "new or unlinked", "added or removed", "cannot be written to this Altium source format"))
# Since #322 the copy holds the whole rework stage (any rotation, a flip, a duplicated footprint, a new
# route), so no stage expects a refusal; the saved copy is checked like any other save.
REFUSALS = {}
BINARY = "altium-source-copy"
SLIDE = """const vias = await api.items.list({doc: args.doc, kind: "via", fields: ["id", "net", "x", "y"]});
const near = v => Math.hypot(v.x - args.at[0], v.y - args.at[1]) < 0.01;
const via = args.id ? vias.find(v => v.id === args.id) : args.at ? vias.find(near)
  : vias.filter(v => v.net).sort((a, b) => a.x - b.x || a.y - b.y)[args.skip || 0];
if (!via) return null;
await api.transaction("Slide via", tx => tx.move(via.id, args.dx, 0));
return {id: via.id, net: via.net, from: [via.x, via.y], to: [via.x + args.dx, via.y]};"""
DRAG = (1.27, -0.635)


def row(check, ok, metric=None, detail=(), gating=True):
    return {"id": check, "pass": bool(ok), "gating": gating, "metric": metric or {}, "detail": list(detail)[:6]}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def snapshot(folder):
    return {p.relative_to(folder).as_posix(): digest(p.read_bytes()) for p in sorted(folder.rglob("*")) if p.is_file()}


class Flow:
    def __init__(self, project, files, work, node):
        self.project, self.node, self.work = project, node, work
        self.source_dir = work / "src"
        self.source_dir.mkdir(parents=True)
        for f in files:
            shutil.copyfile(f, self.source_dir / Path(f).name)
        names = [Path(f).name for f in files]
        self.board = next((n for n in names if n.lower().endswith(BOARD)), None)
        self.sch_files = [n for n in names if n.lower().endswith(SCH)]
        if not self.board and not self.sch_files:
            raise ValueError("the project has no board or schematic file")
        self.entry = self.board or self.sch_files[0]
        self.companions = [n for n in names if n != self.entry]
        self.before = snapshot(self.source_dir)
        self.results, self.timings = [], {}
        self.touched = {"refs": set(), "nets": set(), "moved": [], "unlocked": set(), "locked": set(), "schRefs": set()}
        self.calls = 0
        self.mutate, self.altium_mutations, self.rework_mutations, self.sch_mutations = False, [], [], []
        self.pcb, self.schs, self.parts, self.sch_parts, self.fixed, self.unlock = None, [], [], [], None, []
        self.last_saved = None

    # ---------------------------------------------------------------- the server
    def call(self, project, tool, args=None, flags=(), transport="cli"):
        """One tool call in its own server process. Returns (result, None) or (None, message); it never raises."""
        self.calls += 1
        try:
            return self.exchange([sys.executable, "-B", str(SERVER), "--project", str(project), *flags], tool, args or {}, transport)
        except subprocess.TimeoutExpired:
            return None, "no reply from the server within 15 minutes"
        except (ValueError, KeyError, IndexError, TypeError) as error:
            return None, "unreadable reply from the server (%s: %s)" % (type(error).__name__, str(error)[:200])

    def exchange(self, command, tool, args, transport):
        def last(text):
            lines = text.strip().splitlines()
            for i in range(len(lines) - 1, -1, -1):
                if lines[i].startswith("waffle: "):
                    return " ".join(lines[i:])[:400]
            return (lines or ["the server stopped"])[-1][:400]
        if transport == "cli":
            p = subprocess.run([*command, "--cli", tool, "--args", json.dumps(args)], capture_output=True, text=True,
                               timeout=900, stdin=subprocess.DEVNULL, cwd=self.source_dir)
            return (None, last(p.stderr)) if p.returncode else (json.loads(p.stdout), None)
        message = lambda seq, method, params: json.dumps({"jsonrpc": "2.0", "id": seq, "method": method, "params": params}) + "\n"
        wire = message(1, "initialize", {"protocolVersion": "2025-11-25"}) + message(2, "tools/call", {"name": tool, "arguments": args})
        p = subprocess.run(command, input=wire, capture_output=True, text=True, timeout=900, cwd=self.source_dir)
        if p.returncode or not p.stdout.strip():
            return None, last(p.stderr)
        answer = json.loads(p.stdout.splitlines()[-1])
        if "result" not in answer:  # a protocol error: the server could not run the call at all
            return None, "protocol error %s: %s" % (answer["error"].get("code"), str(answer["error"].get("message"))[:300])
        reply = answer["result"]
        if reply["isError"]:
            error = reply["structuredContent"]["error"]
            return None, error["code"] + ": " + error["message"][:360]
        return json.loads(reply["content"][0]["text"]), None

    def edit(self, check, tool, args):
        """A write over the MCP transport, bound to the revision the last write returned."""
        result, error = self.call(self.manifest, tool, {**args, "mode": "write", "source_sha256": self.revision},
                                  flags=("--allow-write",), transport="mcp")
        if error is None and not result.get("written"):
            error = "the tool reported no write"
        if error is None:
            self.revision = result["file_revision"]
        if check:
            self.results.append(row(check, error is None, {"tool": tool, **({"error": error} if error else {"changes": result.get("changes")})}))
        return result, error

    def timed(self, name, fn):
        started = time.monotonic()
        try:
            return fn()
        finally:
            self.timings[name] = round((time.monotonic() - started) * 1000)

    # ---------------------------------------------------------------- stages
    def open(self):
        flags = [x for name in self.companions for x in ("--source-file", name)]
        imported, error = self.call(self.source_dir / self.entry, "import_design",
                                    {"target_format": "2.0", "destination": "native", "source_rules": "use"}, flags=flags)
        self.results.append(row("import", error is None, {"error": error} if error else {"library": imported["library"], "retained": imported["retained_inputs"]}))
        if error:
            return False
        self.manifest = Path(imported["path"])
        self.native, self.revision = self.manifest.parent, imported["sha256"]
        documents, error = self.call(self.manifest, "list_documents", flags=("--read-only",))
        docs = (documents or {}).get("documents", [])
        self.pcb = next((d["id"] for d in docs if d["kind"] == "pcb"), None) if self.board else None
        self.schs = [d for d in docs if d["kind"] == "schematic"]
        if self.board and not self.pcb:
            self.results.append(row("import.board", False, {"error": error or "the native project has no board"}))
            return False
        if not self.board and not self.schs:
            self.results.append(row("import.schematic", False, {"error": error or "the native project has no schematic"}))
            return False
        # The source-copy writer verifies an original the user selects inside the project folder.
        if self.board:
            shutil.copyfile(self.source_dir / self.board, self.native / self.board)
        for sch in self.sch_files:
            if sch.lower().endswith(".schdoc"):
                shutil.copyfile(self.source_dir / sch, self.native / sch)
        if self.schs:
            page, _ = self.call(self.manifest, "list_components", {"document_id": self.schs[0]["id"], "limit": 200}, flags=("--read-only",))
            self.sch_parts = [c for c in (page or {}).get("items", []) if c.get("ref")]
        if not self.pcb:
            self.results.append(row("import.components", bool(self.sch_parts), {"schematicParts": len(self.sch_parts)}))
            return bool(self.sch_parts)
        self.parts, offset = [], 0
        while offset is not None:
            page, error = self.call(self.manifest, "list_components", {"document_id": self.pcb, "offset": offset, "limit": 200}, flags=("--read-only",))
            if error:
                self.results.append(row("import.components", False, {"error": error}))
                return False
            self.parts += [c for c in page["items"] if c.get("ref")]
            offset = page.get("next_offset")
        # The independent reader says what the source fixes in place, so the edits go to objects the binary
        # writer can hold when the board has any. Footprints the import holds as locked are edited last, and
        # only after the flow unlocks them as a user would (drag): on a board that locks every footprint,
        # three are unlocked, and the Altium copy writes the unlock.
        self.fixed = self.node_json({"survey": True, "original": {"name": self.board, "path": str(self.source_dir / self.board)}}, "survey").get("fixed")
        fixed = {ref.upper() for ref in (self.fixed or {}).get("refs", [])}
        locked = [c for c in self.parts if c.get("locked")]
        if len(locked) < len(self.parts):
            self.parts = [c for c in self.parts if not c.get("locked")]
        self.parts.sort(key=lambda c: (c["ref"].upper() in fixed, c["ref"]))
        self.unlock = self.parts[:3] if self.parts and self.parts[0].get("locked") else []  # the three the flow moves, turns and flips
        self.results.append(row("import.components", bool(self.parts), {"footprints": len(self.parts), "locked": len(locked), "sourceFixes": len(fixed),
                                                                         "freeVias": len((self.fixed or {}).get("free", []))}))
        return bool(self.parts)

    def node_json(self, request, name):
        out = self.work / (name + ".json")
        p = subprocess.run([self.node, "--max-old-space-size=3072", str(HERE / "edit-flow.cjs")], input=json.dumps({**request, "root": str(ROOT), "out": str(out)}),
                           text=True, capture_output=True, timeout=1800, env={**os.environ, "TZ": "UTC", "LC_ALL": "C"})
        if p.returncode or not out.exists():
            return {"error": " | ".join((p.stderr or p.stdout).strip().splitlines()[-3:])[:500]}
        return json.loads(out.read_text())

    def save_back(self, stage, only=None, sch_only=False):
        saved = []
        for target in TARGETS[self.project["translator"]]:
            if only and target != only:
                continue
            folder = stage + "-" + target
            for stale in self.native.glob("*-outputs/" + folder):  # a probe of this stage may have written here
                shutil.rmtree(stale)
            files, error = [], None
            if target == "kicad":
                args = {"output_dir": folder} if self.schs else {"document_id": self.pcb, "output_dir": folder}
                result, error = self.call(self.manifest, "export_kicad", args)
                files = [{"name": Path(f["path"]).name, "path": f["path"]} for f in (result or {}).get("files", [])]
            elif target == "eagle":
                args = {"translator": "eagle", "output_dir": folder} if self.schs else {"translator": "eagle", "document_id": self.pcb, "output_dir": folder}
                result, error = self.call(self.manifest, "export_design", args)
                files = [{"name": Path(f["path"]).name, "path": f["path"]} for f in (result or {}).get("files", [])]
            else:
                if self.pcb and not sch_only:
                    result, error = self.call(self.manifest, "export_design", {"translator": target, "document_id": self.pcb,
                                                                               "source_path": self.board, "output_dir": folder})
                    files += [{"name": Path(f["path"]).name, "path": f["path"]} for f in (result or {}).get("files", [])]
                if not error:
                    for sch_name in self.sch_files:
                        if not sch_name.lower().endswith(".schdoc"):
                            continue
                        stem = Path(sch_name).stem
                        sch_doc = next((d for d in self.schs if d["name"] == stem), self.schs[0] if self.schs else None)
                        if not sch_doc:
                            continue
                        sr, serror = self.call(self.manifest, "export_design", {"translator": target, "document_id": sch_doc["id"],
                                                                                "source_path": sch_name, "output_dir": folder})
                        if serror:
                            error = serror
                            break
                        files += [{"name": Path(f["path"]).name, "path": f["path"]} for f in (sr or {}).get("files", [])]
            # What is on disk, whatever the reply says: a refused save must leave nothing behind.
            written = sorted(p.name for p in self.native.glob("*-outputs/" + folder + "/**/*") if p.is_file())
            saved.append({"target": target, "files": files, "error": error, "written": written})
        return saved

    def refuses(self, stage, reason):
        """Does the binary Altium writer refuse the pending edit because its source locks the object?"""
        if BINARY not in TARGETS[self.project["translator"]]:
            return False
        error = self.save_back(stage, only=BINARY)[0]["error"]
        return bool(error and reason in error)

    def check(self, stage, saved, mutation=None, outputs=True, refuse=None, boardless=False):
        request = {"fixture": {"id": self.project["id"]}, "stage": stage,
                   "original": {"name": self.board, "path": str(self.source_dir / self.board)} if self.board else None,
                   "originalSch": [{"name": n, "path": str(self.source_dir / n)} for n in self.sch_files],
                   "boardless": boardless or self.board is None,
                   "native": {"dir": str(self.native), "manifest": self.manifest.name}, "saved": saved, "outputs": outputs,
                   "touched": {k: sorted(v) if isinstance(v, set) else v for k, v in self.touched.items()},
                   "refuse": {**REFUSALS.get(stage, {}), **(refuse or {})}, "mutation": mutation}
        report = self.node_json(request, stage + (("-" + mutation) if mutation else ""))
        if "error" in report:
            return {"results": [row(stage + ".checks", False, {"error": report["error"]})], "mutationApplied": None}
        return report

    def clean(self):
        self.clean_saved = self.save_back("clean")
        self.last_saved = self.clean_saved
        self.results += self.check("clean", self.clean_saved)["results"]

    def protocol(self):
        """The server's own guarantees the flow depends on: a proposal writes nothing, a stale write is refused."""
        if not self.pcb:
            ref = self.sch_parts[0]["ref"]
            tool, args = ("run_script", {"code": SCH_MOVE, "args": {"doc": self.schs[0]["id"], "ref": ref, "dx": 2.54, "dy": 0}})
        else:
            ref = self.parts[0]["ref"]
            # Any edit will do. A locked footprint does not move even as a proposal, so on a board that locks them all the edit is the unlock.
            tool, args = ("run_command", {"command": "set_locked", "args": {"document_id": self.pcb, "designators": [ref], "locked": False}}) if self.unlock else \
                ("move_component", {"document_id": self.pcb, "component": ref, "dx": 1})
        result, error = self.call(self.manifest, tool, args, transport="mcp")
        summary, _ = self.call(self.manifest, "project_summary", flags=("--read-only",))
        unchanged = error is None and not result.get("written") and (summary or {}).get("file_revision") == self.revision
        self.results.append(row("mcp.proposal-writes-nothing", unchanged, {"error": error} if error else {"proposal": bool(result.get("proposal") or result.get("path"))}))
        for proposal in self.native.glob("*.waffle-ai"):  # one left beside the sources would fail the safety check
            proposal.unlink()
        _, error = self.call(self.manifest, tool, {**args, "mode": "write", "source_sha256": "0" * 64}, flags=("--allow-write",), transport="mcp")
        self.results.append(row("mcp.stale-write-refused", bool(error) and error.startswith("stale_source"), {"reply": error or "the write was accepted"}))

    def slide(self):
        """Drag one via with a script transaction: the scripting surface, and an edit the binary Altium writer holds.
        The via is one the independent reader says the source leaves free; failing that, one the writer refuses is put back and the next tried."""
        free = sorted((self.fixed or {}).get("free", []))
        for skip in range(3):
            pick = {"at": free[skip]} if skip < len(free) else {"skip": skip}
            result, error = self.edit(None, "run_script", {"code": SLIDE, "args": {"doc": self.pcb, "dx": 0.254, **pick}})
            via = (result or {}).get("result")
            if error or not via:
                if error or not skip:
                    self.results.append(row("slide.edit.via", error is None, {"error": error} if error else {"reason": "the board has no via on a net"}, gating=error is not None))
                return
            back = {"code": SLIDE, "args": {"doc": self.pcb, "dx": -0.254, "id": via["id"]}}
            if skip < 2 and self.refuses("slide", COPPER_LOCKED):
                self.edit("slide.undo.%d" % skip, "run_script", back)
                continue
            self.touched["moved"].append({"from": via["from"], "to": via["to"]})
            self.results.append(row("slide.edit.via", True, {"net": via["net"], "dxMm": 0.254, "viasTried": skip + 1}))
            saved = self.save_back("slide")
            locked = {s["target"]: COPPER_LOCKED for s in saved if s["error"] and COPPER_LOCKED in s["error"]}
            for target in locked:
                self.results.append(row("slide.%s.source-locks-copper" % target, False, {"viasTried": skip + 1}, gating=False))
            self.results += self.check("slide", saved, refuse=locked)["results"]
            if locked:  # put it back, so the next stage asks the binary writer about its own edit only
                _, undone = self.edit("slide.undo.%d" % skip, "run_script", back)
                if not undone:
                    self.touched["moved"].pop()
            return

    def drag(self):
        """Translate one footprint. A footprint the Altium source locks or groups is put back and the next one tried."""
        if self.unlock:
            # A locked footprint does not move until it is unlocked.
            first = self.unlock[0]
            _, error = self.edit(None, "move_component", {"document_id": self.pcb, "component": first["ref"], "dx": DRAG[0], "dy": DRAG[1]})
            self.results.append(row("drag.locked-move-refused", bool(error) and "lock" in error.lower(), {"component": first["ref"], "error": error}))
            if not error:
                self.edit("drag.undo.%s" % first["ref"], "move_component", {"document_id": self.pcb, "component": first["ref"], "x": first["x"], "y": first["y"]})
            _, error = self.edit("drag.edit.unlock", "run_command", {"command": "set_locked", "args": {
                "document_id": self.pcb, "designators": [p["ref"] for p in self.unlock], "locked": False}})
            if error:
                return
            self.touched["unlocked"] |= {p["ref"] for p in self.unlock}
        tries = self.parts[:3]
        for index, part in enumerate(tries):
            _, error = self.edit(None, "move_component", {"document_id": self.pcb, "component": part["ref"], "dx": DRAG[0], "dy": DRAG[1]})
            if error:
                self.results.append(row("drag.edit.move", False, {"component": part["ref"], "error": error}))
                return
            if index < len(tries) - 1 and self.refuses("drag", LOCKED):
                self.edit("drag.undo.%s" % part["ref"], "move_component", {"document_id": self.pcb, "component": part["ref"], "x": part["x"], "y": part["y"]})
                continue
            saved = self.save_back("drag")
            # The footprint is locked or grouped in the Altium source (and here unlocked first, where the import
            # holds the lock); the binary writer will not move it. Reported, not gated.
            locked = {s["target"]: LOCKED for s in saved if s["error"] and LOCKED in s["error"]}
            for target in locked:
                self.results.append(row("drag.%s.source-locks-footprints" % target, False, {"tried": [p["ref"] for p in tries[:index + 1]]}, gating=False))
            self.dragged = part["ref"]
            self.touched["refs"].add(part["ref"])
            self.results.append(row("drag.edit.move", True, {"component": part["ref"], "dxMm": DRAG[0], "dyMm": DRAG[1]}))
            self.results += self.check("drag", saved, refuse=locked)["results"]
            self.lock(part)
            return

    def lock(self, part):
        """On a KiCad board, lock the footprint just dragged, as a user would: it then refuses to move, and every later
        KiCad save must carry the lock (edit-flow.cjs locks)."""
        if self.project["translator"] != "kicad":
            return
        _, error = self.edit("drag.edit.lock", "run_command", {"command": "set_locked", "args": {
            "document_id": self.pcb, "designators": [part["ref"]], "locked": True}})
        if error:
            return
        self.touched["locked"].add(part["ref"])
        _, error = self.edit(None, "move_component", {"document_id": self.pcb, "component": part["ref"], "dx": DRAG[0], "dy": DRAG[1]})
        self.results.append(row("drag.locked-move-refused", bool(error) and "lock" in error.lower(), {"component": part["ref"], "error": error}))
        if not error:
            self.edit("drag.undo.locked-move", "move_component", {"document_id": self.pcb, "component": part["ref"], "dx": -DRAG[0], "dy": -DRAG[1]})

    def turn(self):
        """A quarter turn of a footprint the flow unlocked, and one routed connection: edits the binary Altium
        writer holds, saved as that copy only (the KiCad target is saved by every other stage)."""
        if BINARY not in TARGETS[self.project["translator"]]:
            return
        part = next((p for p in self.parts if p["ref"] != getattr(self, "dragged", None)), None)
        if not part:
            return
        _, error = self.edit("turn.edit.rotate", "move_component", {"document_id": self.pcb, "component": part["ref"],
                                                                   "rotation": (part.get("angle", 0) + 90) % 360})
        if not error:
            self.touched["refs"].add(part["ref"])
        self.route("turn")
        self.turn_saved = self.save_back("turn", only=BINARY)
        report = self.check("turn", self.turn_saved)
        self.results += report["results"]
        # The checks read the project as it stands, so the saved copy is damaged now, before rework edits it further.
        saved = [s for s in self.turn_saved if not s["error"]]
        listed_muts = json.loads((HERE / "mutations.json").read_text())
        altium_mut_names = list(listed_muts["editFlowAltium"]) + (listed_muts.get("editFlowAltiumSch", []) if self.sch_files else [])
        for name in altium_mut_names if self.mutate and saved else []:
            mutated = self.check("turn", saved, mutation=name)
            # A check that already fails here (a known failure) is red when it fails worse than it did.
            before = {r["id"]: r for r in report["results"] if r["gating"] and not r["pass"]}
            red = {r["id"] for r in mutated["results"] if r["gating"] and not r["pass"] and
                   (r["id"] not in before or worse(r, measures(before[r["id"]]["metric"])))}
            self.altium_mutations.append((name, mutated.get("mutationApplied"), sorted(red)))

    def rework(self):
        others = [p for p in self.parts if p["ref"] != getattr(self, "dragged", None)] or self.parts
        turn, flip = others[0], others[1 % len(others)]
        _, error = self.edit("rework.edit.rotate", "move_component", {"document_id": self.pcb, "component": turn["ref"],
                                                                     "rotation": (turn.get("angle", 0) + 30) % 360})
        if not error:
            self.touched["refs"].add(turn["ref"])
        _, error = self.edit("rework.edit.flip", "run_command", {"command": "flip_side", "args": {"document_id": self.pcb, "designators": [flip["ref"]]}})
        if not error:
            self.touched["refs"].add(flip["ref"])
        placed, error = self.edit("rework.edit.place", "run_command", {"command": "duplicate", "args": {
            "document_id": self.pcb, "designators": [others[-1]["ref"]], "dx": 2.54, "dy": 2.54}})
        for item in ((placed or {}).get("untrusted_design_text") or {}).get("items", []):
            self.touched["refs"].add(item["ref"])
        self.route("rework")
        self.rework_saved = self.save_back("rework")
        self.last_saved = self.rework_saved
        rework_report = self.check("rework", self.rework_saved)
        self.results += rework_report["results"]
        for s in self.rework_saved:  # "show exactly what": a refusal should name the object it cannot hold
            if s["error"] and not any(mark in s["error"] for mark in ("#", "new or unlinked", "Footprint ")):
                self.results.append(row("rework.%s.refusal-names-no-object" % s["target"], False, {"reason": s["error"][:160]}, gating=False))
        # Run PCB rework mutations now, before sch_edit modifies the schematic in the native project.
        listed_muts = json.loads((HERE / "mutations.json").read_text()) if self.mutate else {}
        before_rework = {r["id"]: r for r in rework_report["results"] if r["gating"] and not r["pass"]}
        for target, key in MUTATION_SETS.items() if self.mutate else ():
            saved = [s for s in self.rework_saved if s["target"] == target and not s["error"]]
            for name in listed_muts.get(key, []) if saved else []:
                mutated = self.check("rework", saved, mutation=name)
                red = {r["id"] for r in mutated["results"] if r["gating"] and not r["pass"] and
                       (r["id"] not in before_rework or worse(r, measures(before_rework[r["id"]]["metric"])))}
                self.rework_mutations.append((name, mutated.get("mutationApplied"), sorted(red)))

    def sch_edit(self):
        """Translate one schematic component and verify exported schematic via sch-oracle.cjs."""
        if not self.schs or not self.sch_parts:
            return
        part = self.sch_parts[0]
        res, error = self.edit("sch_edit.edit.move", "run_script", {"code": SCH_MOVE, "args": {"doc": self.schs[0]["id"], "ref": part["ref"], "dx": 2.54, "dy": 0}})
        if error:
            return
        self.touched["schRefs"].add(part["ref"])
        self.sch_saved = self.save_back("sch_edit", sch_only=True)
        self.last_saved = self.sch_saved
        sch_report = self.check("sch_edit", self.sch_saved, boardless=True)
        self.results += sch_report["results"]
        if self.mutate:
            listed_muts = json.loads((HERE / "mutations.json").read_text())
            before_sch = {r["id"]: r for r in sch_report["results"] if r["gating"] and not r["pass"]}
            for target in ("kicad", "eagle"):
                saved = [s for s in self.sch_saved if s["target"] == target and not s["error"]]
                for name in listed_muts.get("editFlowSch", []) if saved else []:
                    mutated = self.check("sch_edit", saved, mutation=name, boardless=True)
                    red = {r["id"] for r in mutated["results"] if r["gating"] and not r["pass"] and
                           (r["id"] not in before_sch or worse(r, measures(before_sch[r["id"]]["metric"])))}
                    self.sch_mutations.append((name, mutated.get("mutationApplied"), sorted(red)))

    def route(self, stage):
        """Route the shortest open pad-to-pad connections until one is committed."""
        page, error = self.call(self.manifest, "board_connectivity", {"document_id": self.pcb, "section": "airwires", "limit": 200}, flags=("--read-only",))
        pad = lambda label: dict(zip(("component", "pad"), label.rsplit(".", 1))) if "." in (label or "") else None
        wires = sorted((w for w in (page or {}).get("items", []) if pad(w.get("fromLabel")) and pad(w.get("toLabel"))
                        and w["fromLabel"].rsplit(".", 1)[0] != w["toLabel"].rsplit(".", 1)[0]), key=lambda w: w["distance"])
        tried = []
        for wire in wires[:6]:
            routed, error = self.edit(None, "route_connection", {"document_id": self.pcb, "from": pad(wire["fromLabel"]), "to": pad(wire["toLabel"]),
                                                                 "time_limit_ms": 5000})
            if not error:
                self.touched["nets"].add(routed.get("net", wire["net"]))
                self.results.append(row(stage + ".edit.route", True, {"net": wire["net"], "from": wire["fromLabel"], "to": wire["toLabel"], "changes": routed.get("changes")}))
                return
            tried.append(wire["fromLabel"] + "-" + wire["toLabel"] + ": " + error[:120])
        self.results.append(row(stage + ".edit.route", False, {"candidates": len(wires), "error": error or "the edited board has no open pad-to-pad connection"}, tried))

    def sidecar(self):
        """The project opens, and says the same design, without the parts of .waffle its .gitignore sets aside."""
        ignored = [line.strip("/") for line in (self.native / ".waffle/.gitignore").read_text().split() if line.strip("/")]
        bare = self.work / "bare"
        shutil.copytree(self.native, bare, ignore=shutil.ignore_patterns("*-outputs"))
        for name in ignored:
            shutil.rmtree(bare / ".waffle" / name, ignore_errors=True)
        manifest = bare / self.manifest.name
        summary, error = self.call(manifest, "project_summary", flags=("--read-only",))
        metric = {"removed": ignored, **({"error": error} if error else {"sameRevision": summary.get("file_revision") == self.revision})}
        if not error and getattr(self, "last_saved", None):
            # The same save again, by the writer a text format is compared with: KiCad, or Eagle for an Eagle project.
            eagle = self.project["translator"] == "eagle"
            if eagle:
                args = {"translator": "eagle", "output_dir": "bare-eagle"} if self.schs else {"translator": "eagle", "document_id": self.pcb, "output_dir": "bare-eagle"}
                again, export_error = self.call(manifest, "export_design", args)
                suffix, target = ".brd", "eagle"
            else:
                args = {"output_dir": "bare-kicad"} if self.schs else {"document_id": self.pcb, "output_dir": "bare-kicad"}
                again, export_error = self.call(manifest, "export_kicad", args)
                suffix, target = (".kicad_pcb" if self.pcb else ".kicad_sch"), "kicad"
            first = next((f for s in self.last_saved if s["target"] == target for f in s["files"] if f["name"].lower().endswith(suffix)), None)
            second = next((f for f in (again or {}).get("files", []) if f["path"].lower().endswith(suffix)), None)
            metric["sameSave"] = bool(first and second and Path(first["path"]).read_bytes() == Path(second["path"]).read_bytes())
            if export_error:
                metric["exportError"] = export_error[:200]
        self.results.append(row("sidecar.local-data-removable", error is None and metric.get("sameRevision") and metric.get("sameSave", True), metric))
        # Edit in place asks for more (Waffle task 66, rule 3): delete the whole folder and the project still opens.
        # A native project keeps its retained sources there as members, so today this is reported, not gated.
        shutil.rmtree(bare / ".waffle")
        _, error = self.call(manifest, "project_summary", flags=("--read-only",))
        self.results.append(row("sidecar.whole-folder-removable", error is None, {"reason": error[:200]} if error else {}, gating=False))

    def safety(self):
        after = snapshot(self.source_dir)
        outside = {k: v for k, v in after.items() if not k.startswith("native/")}
        changed = sorted(k for k in self.before if outside.get(k) != self.before[k])
        created = sorted(k for k in outside if k not in self.before)
        self.results.append(row("safety.source-untouched", not changed and not created, {"files": len(self.before), "changed": len(changed), "created": len(created)},
                                ["changed " + k for k in changed] + ["created " + k for k in created]))

    def run(self):
        if self.timed("import", self.open):
            stages = ("clean", "protocol", "slide", "drag", "turn", "rework", "sch_edit", "sidecar") if self.pcb else ("clean", "protocol", "sch_edit", "sidecar")
            for name in stages:
                try:
                    self.timed(name, getattr(self, name))
                except Exception as error:  # one broken stage must not hide the others, or the safety check
                    self.results.append(row("stage." + name, False, {"error": f"{type(error).__name__}: {error}"[:300]}))
        self.safety()
        return {"id": self.project["id"], "results": self.results, "timings": self.timings, "calls": self.calls}

    def mutations(self, clean, known):
        """Damage each saved board and schematic (KiCad, Eagle, and the Altium copy) as a writer bug would: the gate itself must turn red."""
        return self.rework_mutations + self.sch_mutations + self.altium_mutations


# ---------------------------------------------------------------- the gate
# A known failure is excused only as far as it was recorded: the same check failing worse is a new failure.
MEASURES = ("missing", "extra", "wrong", "wrongSize", "netMismatch", "unattributed", "differing", "renamed",
            "outlineAreaChangeMm2", "pours", "savedPours", "changed",
            "wrongValue", "wrongName", "wrongElectrical", "wrongSwapGroup", "wrongHidden", "wrongPos", "issues", "duplicate", "wrongDirection")


def measures(metric):
    out = {k: v for k, v in metric.items() if k in MEASURES and isinstance(v, (int, float)) and not isinstance(v, bool)}
    out.update({"xorMm2." + k: v for k, v in (metric.get("xorMm2") or {}).items() if isinstance(v, (int, float))})
    if not out and isinstance(metric.get("source"), (int, float)) and isinstance(metric.get("waffle"), (int, float)):
        out["source"] = metric["source"]
        out["waffle"] = metric["waffle"]
    return out


def worse(result, limit):
    """The measures of a failing check that exceed its recorded limit (0.05 mm2 slack on zero film layers, 0.25 mm2 on non-zero)."""
    if limit is None:
        return ["no recorded limit; run with --update-limits"]
    out = []
    for k, v in measures(result["metric"]).items():
        base = limit.get(k, 0)
        slack = (0.05 if base == 0 else 0.25) if k.startswith("xorMm2") else 0
        if v > base + slack:
            out.append("%s %s > %s" % (k, v, base))
    return out


def excused(report, known):
    """The known entries that still excuse a failing check of this report, and the checks that outgrew theirs."""
    keep, grown = [], {}
    for entry in known:
        result = next((r for r in report.get("results", []) if r["id"] == entry["check"]), None)
        if entry["project"] != report["id"] or not result or result["pass"]:
            keep.append(entry)
            continue
        over = worse(result, entry["limit"])
        if over:
            grown[result["id"]] = over
        else:
            keep.append(entry)
    return keep, grown


def failing(report, known):
    keep, _ = excused(report, known)
    listed = {k["check"] for k in keep if k["project"] == report["id"]}
    return {r["id"] for r in report.get("results", []) if r["gating"] and not r["pass"] and r["id"] not in listed}


def _corpus_cached(project, cache):
    directory = cache.expanduser() / project["id"] / project["revision"]
    return directory.is_dir()


def projects(args):
    selected = [{**p, "files": [str(ROOT / f) for f in p["files"]]} for p in VENDORED]
    skipped = []
    if args.tier == "full":
        for project in full.corpus():
            if args.only and project["id"] not in args.only:
                continue
            if not args.fetch and not _corpus_cached(project, args.cache):
                skipped.append(project["id"])
                continue
            try:
                request = full.request_for(project, args.cache, offline=not args.fetch)
            except ValueError:
                if not args.fetch:
                    skipped.append(project["id"])
                    continue
                raise
            selected.append({"id": project["id"], "translator": project["translator"],
                             "files": [f["path"] for f in request["files"] if f["role"] == "source"]})
    return [p for p in selected if not args.only or p["id"] in args.only], skipped


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--tier", choices=("fast", "full"), default="fast")
    parser.add_argument("--cache", type=Path, default=full.fetch.DEFAULT_CACHE)
    parser.add_argument("--node", default=shutil.which("node"))
    parser.add_argument("--fetch", action="store_true", help="download missing pinned fixtures (full tier; default: offline)")
    parser.add_argument("--only", nargs="*", help="project IDs to run")
    parser.add_argument("--mutations", action="store_true", help="also prove each saved-file mutation turns the suite red")
    parser.add_argument("--update-limits", action="store_true", help="record how badly each listed known failure fails today, as its limit")
    parser.add_argument("--json", type=Path, help="write the full results here")
    parser.add_argument("--keep", type=Path, help="keep every project's working folder under this directory")
    args = parser.parse_args()
    full.prepare_modules()
    if not args.node:
        parser.error("Node.js 24 is required")
    ensure_native_host()
    # One entry per defect here, naming every check it turns red; the report wants one row per check.
    recorded = json.loads((HERE / "edit-known-failures.json").read_text())
    limits = recorded.get("limits", {})
    known = [{"project": k["project"], "check": check, "bug": k["bug"], "limit": limits.get(k["project"], {}).get(check)}
             for k in recorded["failures"] for check in k["checks"]]
    try:
        selected, skipped = projects(args)
    except Exception as error:  # a missing fixture fails when --fetch was requested
        print(f"FAIL  fixtures unavailable ({type(error).__name__}); run with --fetch")
        return 1
    for project_id in skipped:
        print(f"SKIP  {project_id} (fixture cache missing in {args.cache}; pass --fetch to download)")
    status, reports = 0, []
    with tempfile.TemporaryDirectory(prefix="waffle-edit-flow-") as scratch:
        base = (args.keep or Path(scratch)).resolve()
        for project in selected:
            work = base / project["id"]
            shutil.rmtree(work, ignore_errors=True)
            started = time.monotonic()
            flow = None
            try:
                flow = Flow(project, project["files"], work, args.node)
                flow.mutate = args.mutations
                report = flow.run()
            except Exception as error:
                report = {"id": project["id"], "crash": f"{type(error).__name__}: {error}"[:600]}
            report["seconds"] = round(time.monotonic() - started, 1)
            reports.append(report)
            if args.update_limits:
                listed = {k["check"] for k in known if k["project"] == project["id"]}
                limits[project["id"]] = {r["id"]: measures(r["metric"]) for r in report.get("results", []) if r["id"] in listed and not r["pass"]}
                for k in known:
                    if k["project"] == project["id"]:
                        k["limit"] = limits[project["id"]].get(k["check"])
            keep, grown = excused(report, known)
            for r in report.get("results", []):
                if r["id"] in grown:
                    r["detail"] = ["worse than the recorded known failure: " + "; ".join(grown[r["id"]][:4])] + r["detail"]
            status |= full.summarise(report, keep, project)
            if args.mutations and flow and not report.get("crash"):
                for name, applied, red in flow.mutations(report, known):
                    verdict = "FAIL: could not evaluate mutation" if applied is None else "STILL GREEN" if applied and not red else "red" if red else "not applicable"
                    status |= verdict in ("FAIL: could not evaluate mutation", "STILL GREEN")
                    print(f"      mutation {name:<22} {verdict}" + (f"  ({', '.join(red[:5])})" if red else ""))
                    reports.append({"id": project["id"], "mutation": name, "applied": applied, "newFailures": red})
    if args.update_limits:
        recorded["limits"] = limits
        (HERE / "edit-known-failures.json").write_text(json.dumps(recorded, indent=1) + "\n")
    if args.json:
        args.json.write_text(json.dumps(reports, indent=1))
    return status


if __name__ == "__main__":
    raise SystemExit(main())
