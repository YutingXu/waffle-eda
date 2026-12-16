#!/usr/bin/env python3
"""MCP edits targeted by a design query (where): pinned ids, refusals, parity with the read commands."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from unittest import TestCase

sys.path.insert(0, str((Path(__file__).resolve().parent / "../support").resolve()))
from mcp_stdio import Client, SERVER
from native_sample import authored_files, ensure_native_host

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures/design-query/query-proof"
THIN = "track where width < 0.3 mm"
SEL = dict(where=THIN, document_id="analog")


class Session(Client, TestCase):
    def __init__(self, path, *flags):
        super().__init__()
        self.path, self.flags, self.seq = path, flags, 0

    def __enter__(self):
        self.proc = subprocess.Popen([sys.executable, "-B", str(SERVER), "--project", str(self.path), *self.flags],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            self.initialize()
        except BaseException:
            self.stop_server()
            raise
        return self

    def __exit__(self, *_):
        self.stop_server()

    def run(self, command, args, mode="plan", **call):
        result = self.tool("run_command", dict(command=command, args=args, mode=mode, **call), timeout=30)
        return {**result, **result.get("untrusted_design_text", {})}

    def refused(self, command, args, expected, mode="plan", **call):
        text = self.tool("run_command", dict(command=command, args=args, mode=mode, **call), error=True, timeout=30)
        assert expected in text, (expected, text)
        return text


def main():
    ensure_native_host()
    with tempfile.TemporaryDirectory(prefix="waffle-query-where-") as temporary:
        folder = Path(temporary)
        shutil.copytree(FIXTURE, folder, dirs_exist_ok=True)
        path, original = folder / "Query proof.waffle", authored_files(folder)

        with Session(path, "--allow-write") as mcp:
            # One meaning on every surface: the selector, the Filter command and the Design Query search agree.
            read = mcp.run("query", dict(expression=THIN, document_id="analog"), mode="read")
            search = mcp.run("butter.query.search", dict(source=THIN, documentId="analog", limit=200), mode="read")
            plan = mcp.run("set_locked", dict(SEL, locked=True))
            thin = read["ids"]
            assert len(thin) > 1 and plan["resolved_ids"] == thin and plan["resolved_count"] == len(thin), (read, plan)
            assert sorted(row["id"] for row in search["rows"]) == sorted(thin) and search["complete"], search
            assert plan["where"] == [dict(document_id="analog", where=THIN, count=len(thin))], plan
            assert plan["mode"] == "plan" and plan["changes"] == len(thin) and sorted(plan["changed"]) == sorted(thin), plan
            revision = plan["file_revision"]

            # A plan pins what the query chose: the same edit by ids at that revision is the same change.
            by_ids = mcp.run("set_locked", dict(ids=plan["resolved_ids"], locked=True), source_sha256=revision)
            assert by_ids["changed"] == plan["changed"] and "resolved_ids" not in by_ids, by_ids
            assert mcp.run("set_locked", dict(SEL, expect_count=len(thin), locked=True))["changes"] == len(thin)
            assert authored_files(folder) == original

            # A selection that is about to be edited is exact or refused.
            refusals = [
                (dict(where="track where width < 0.0001 mm"), "selects no objects in Analog layout"),
                (dict(where="track where widht < 0.3 mm"), "no value for a field it tests"),
                (dict(where='part where designator = "u3"'), 'Did you mean "U3"?'),
                (dict(where="IsTrack And Width < 0.3mm"), "must be in the Design Query Language"),
                (dict(where="net in class HighSpeed"), "selects nets, not objects"),
                (dict(where="pad on layer Top"), "component pins or pads"),
                (dict(where="track where width <"), "has an error"),
                (dict(where="track or via"), 'has an error after "track"'),
                (dict(where="   "), "is empty"),
                (dict(where=THIN, expect_count=len(thin) + 1), "not the expected %d" % (len(thin) + 1)),
                (dict(where=THIN, ids=thin[:1]), "Give where, or ids and designators, not both."),
            ]
            for args, expected in refusals:
                mcp.refused("set_locked", dict(args, document_id="analog", locked=True), expected)
            # Without ids the document is not implied, and commands default differently: where names its document
            # (a command's schema says so: it needs ids, designators, or where and document_id).
            for command, args, expected in (("set_locked", dict(where=THIN, locked=True), "needs ids, designators, or where and document_id"),
                                            ("edit_components", dict(changes=[dict(where="part", dnp=True)]), "Name the document the where query selects in")):
                mcp.refused(command, args, expected)
            # A selector or count that the arguments would not use is refused, not ignored.
            unused = "the where query would be ignored"
            mcp.refused("via_fence", dict(action="place", kind="edge", where="track where width < 0.0001 mm", document_id="analog"), unused)
            mcp.refused("via_fence", dict(action="place", kind="path", where=THIN, source=dict(net="Rail"), document_id="analog"), unused)
            count = "expect_count applies to a where query."
            mcp.refused("set_locked", dict(ids=thin[:1], expect_count=1, locked=True), count)
            mcp.refused("place_designators", dict(document_id="analog", expect_count=1), count)
            mcp.refused("edit_components", dict(document_id="power", changes=[dict(designator="R1", expect_count=5, dnp=True)]), count)
            mcp.refused("swap_components", dict(where='part where designator = "U3"', document_id="analog"), "needs at least 2")
            # The count of candidates the query could not decide comes back with the selection.
            partial = mcp.run("set_locked", dict(where="part where value < 1 kΩ", document_id="power", locked=True))
            assert partial["where"][0].get("unknown") == mcp.run("query", dict(expression="part where value < 1 kΩ", document_id="power"), mode="read")["unknown"] > 0, partial
            stale = mcp.tool("run_command", dict(command="set_locked", args=dict(SEL, locked=True), mode="proposal",
                                                 source_sha256="0" * 64), error=True, timeout=30)
            assert "changed since revision" in stale, stale
            assert authored_files(folder) == original

            # A proposal carries the query, the ids it resolved to and the revision it read.
            proposed = mcp.run("set_locked", dict(SEL, locked=True), mode="proposal")
            proposal = json.loads(Path(proposed["proposal_file"]).read_text())
            assert proposed["source_sha256"] == proposal["source_sha256"] == revision, proposed
            assert proposal["summary"]["resolved_ids"] == thin, proposal["summary"]
            assert proposal["summary"]["untrusted_design_text"]["where"][0]["where"] == THIN, proposal["summary"]
            assert sorted(op["id"] for op in proposal["ops"]) == sorted(thin), proposal["ops"]
            Path(proposed["proposal_file"]).unlink()
            assert authored_files(folder) == original

            # Component edits: each change may select its parts; every where reads the design before any change applies.
            small = mcp.run("query", dict(expression="resistor where value < 1k", document_id="power"), mode="read")["ids"]
            edit = mcp.run("edit_components", dict(document_id="power", changes=[
                dict(where="resistor where value < 1k", expect_count=len(small), value="2k"),
                dict(where="resistor where value >= 1k", dnp=True)]))
            touched = [row["id"] for row in edit["updated"]]
            assert small and set(small) <= set(touched) and len(touched) == len(set(touched)) == edit["resolved_count"], edit
            assert [row["value"] for row in edit["updated"] if row["id"] in small] == ["2k"] * len(small), edit
            mcp.refused("edit_components", dict(document_id="power", changes=[dict(where="part", ref="X1")]), "ref cannot be set on the")
            mcp.refused("edit_components", dict(document_id="power", changes=[dict(where="part", designator="R1", dnp=True)]), "not both")
            mcp.refused("edit_components", dict(document_id="power", changes=[dict(where="wire", dnp=True)]), "where query")

            # delete_items: the same selector, in one named document.
            def delete(args, error=False):
                return mcp.tool("delete_items", args, error=error, timeout=30)
            assert "or where and document_id" in delete(dict(where=THIN), error=True)
            assert "not both" in delete(dict(where=THIN, document_id="analog", ids=thin[:1]), error=True)
            assert "not the expected" in delete(dict(where=THIN, document_id="analog", expect_count=1), error=True)
            # A plan lists the same objects and keeps nothing, directly and through the run_command alias.
            planned = delete(dict(where=THIN, document_id="analog", mode="plan"))
            assert sorted(row["id"] for row in planned["removed"]) == sorted(thin) and planned["changes"] == len(thin), planned
            assert planned["mode"] == "plan" and "proposal_file" not in planned, planned
            alias = mcp.run("delete", dict(where=THIN, document_id="analog"))
            assert alias["removed"] == planned["removed"] and alias["mode"] == "plan", alias
            assert not list(folder.glob("*.waffle-ai")) and authored_files(folder) == original
            removed = delete(dict(where=THIN, document_id="analog", expect_count=len(thin)))
            assert sorted(row["id"] for row in removed["removed"]) == sorted(thin) and removed["changes"] == len(thin), removed
            deletion = json.loads(Path(removed["proposal_file"]).read_text())["summary"]
            assert deletion["resolved_ids"] == removed["resolved_ids"] == thin and deletion["untrusted_design_text"]["where"][0]["where"] == THIN, deletion
            Path(removed["proposal_file"]).unlink()
            assert authored_files(folder) == original

            # A write changes exactly the selected objects.
            written = mcp.run("set_locked", dict(SEL, locked=True), mode="write", source_sha256=revision)
            assert written["changes"] == len(thin) and written["resolved_ids"] == thin, written
            after = authored_files(folder)
            assert {name for name in original if original[name] != after[name]} == {"Analog layout.wpcb"}
            locked = mcp.run("query", dict(expression="track where locked", document_id="analog"), mode="read")["ids"]
            assert sorted(locked) == sorted(thin), locked

        with Session(path, "--read-only") as mcp:
            assert mcp.run("query", dict(expression=THIN, document_id="analog"), mode="read")["ids"] == thin
            for mode in ("plan", "proposal"):
                text = mcp.tool("run_command", dict(command="set_locked", args=dict(SEL, locked=False), mode=mode), error=True, timeout=30)
                assert "read-only" in text, text
    print("MCP where selectors: read parity, pinned plans and proposals, refusals, component edits, delete and write passed")


if __name__ == "__main__":
    main()
