#!/usr/bin/env python3
"""The MCP query tool, field lists in argument errors and the compact command list."""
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

    def call(self, name, args=None):
        result = self.tool(name, args or {}, timeout=30)
        return {**result, **result.get("untrusted_design_text", {})}


def main():
    ensure_native_host()
    with tempfile.TemporaryDirectory(prefix="waffle-query-tool-") as temporary:
        folder = Path(temporary)
        shutil.copytree(FIXTURE, folder, dirs_exist_ok=True)
        path, original = folder / "Query proof.waffle", authored_files(folder)
        for flags in ((), ("--read-only",)):
            with Session(path, *flags) as mcp:
                listed = {tool["name"]: tool for tool in mcp.request("tools/list", {})["result"]["tools"]}
                assert "find_objects" in listed and listed["find_objects"]["annotations"]["readOnlyHint"] is bool(flags), sorted(listed)

                # The tool is the Design Query search under the argument names the other tools use.
                direct = mcp.call("run_command", dict(command="butter.query.search", mode="read",
                                                      args=dict(source=THIN, documentId="analog", fields=["width", "net.name"])))
                found = mcp.call("query", dict(query=THIN, document_id="Analog layout", fields=["width", "net.name"]))
                assert found["complete"] and found["count"] == direct["count"] > 1, found
                assert [row["id"] for row in found["rows"]] == [row["id"] for row in direct["rows"]], (found, direct)
                for row, raw in zip(found["rows"], direct["rows"]):
                    width = row["fields"]["width"]
                    assert set(width) == {"magnitude", "unit"} and width["unit"] == "mm", row
                    assert abs(width["magnitude"] - raw["fields"]["width"]["magnitude"]) < 1e-9 and width["magnitude"] < .3, (row, raw)
                    assert row["fields"]["net.name"] == raw["fields"]["net.name"], (row, raw)
                everywhere = mcp.call("query", dict(query=THIN))
                assert everywhere["count"] > found["count"] and {row["documentId"] for row in everywhere["rows"]} == {"analog", "control"}, everywhere
                counted = mcp.call("query", dict(query=THIN, document_id="analog", count_only=True))
                assert counted["count"] == found["count"] and counted["command"] == "butter.query.count" and not counted["rows"], counted
                # A name resolves to one document, and the result says which; a count has no rows to show it.
                assert found["document_id"] == counted["document_id"] == "analog" and "document_id" not in everywhere, counted
                page = mcp.call("query", dict(query="object"))
                assert len(page["rows"]) == 25 < page["count"] and page["cursor"], (page["count"], len(page["rows"]))
                first = mcp.call("query", dict(query=THIN, document_id="analog", limit=1))
                rest = mcp.call("query", dict(query=THIN, document_id="analog", limit=200, cursor=first["cursor"]))
                assert [row["id"] for row in first["rows"] + rest["rows"]] == [row["id"] for row in found["rows"]], (first, rest)

                # A query that cannot run says where and why; it is never an empty success.
                prose = mcp.call("query", dict(query="tracks narrower than 0.3"))
                assert prose["status"] == "error" and not prose["complete"] and prose["diagnostic"]["span"] == [0, 6], prose
                assert "no document nope" in mcp.tool("query", dict(query="track", document_id="nope"), error=True, timeout=30)
                assert "unknown field expression" in mcp.tool("query", dict(expression="track"), error=True, timeout=30)
                # Errors use the tool's own argument names, and read-only / non-write connections enforce mode access.
                assert "count does not accept fields, limit, cursor or suggestions" in mcp.tool("query", dict(query="track", count_only=True, fields=["width"]), error=True, timeout=30)
                assert "arguments.cursor requires key" in mcp.tool("query", dict(query="track", cursor=dict(bogus=1)), error=True, timeout=30)
                mode_err = mcp.tool("query", dict(query="track", mode="write"), error=True, timeout=30)
                assert ("read-only" if flags else "--allow-write") in mode_err, mode_err

                # An unknown argument names the ones the command takes.
                wrong = mcp.tool("run_command", dict(command="butter.query.search", mode="read", args=dict(query=THIN)), error=True, timeout=30)
                assert "unknown field query. It takes " in wrong and "source" in wrong and "documentId" in wrong, wrong
                wrong = mcp.tool("query", dict(query="track", document="analog"), error=True, timeout=30)
                assert "unknown field document. It takes " in wrong and "action" in wrong and "document_id" in wrong and "query" in wrong, wrong

                # The command list is small enough to load; one command's schema is a second call.
                listing = mcp.tool("list_commands", {}, timeout=30)
                size = len(json.dumps(listing))
                rows = {row["command"]: row for row in listing["commands"]}
                assert size < 40000 and listing["total"] == len(rows) > 50 and all("schema" not in row for row in rows.values()), size
                assert rows["query"]["args"].startswith("expression*") and rows["butter.query.search"]["args"].startswith("source"), rows["query"]
                assert rows["align_to_grid"]["description"].endswith("grid)."), rows["align_to_grid"]  # a whole sentence, not cut at a colon
                assert rows["drc"]["tool"] == "run_drc" and rows["drc"]["tool_kind"] == "read" and rows["delete"]["tool_kind"] == "edit", rows["drc"]
                one = mcp.tool("list_commands", dict(command="butter.query.search"), timeout=30)["commands"]
                assert len(one) == 1 and "source" in one[0]["schema"]["properties"], one
                if not flags:
                    assert "where" in rows["set_locked"]["args"] and rows["set_locked"]["args"].endswith("locked*"), rows["set_locked"]
                    full = mcp.tool("list_commands", dict(detail="full"), timeout=30)
                    assert len(json.dumps(full)) > 3 * size and all("schema" in row for row in full["commands"]), full["total"]
        assert authored_files(folder) == original and not list(folder.glob("*.waffle-ai"))
    print("MCP query tool: search parity, units, paging, count, refusals, field lists in errors and the compact command list passed")


if __name__ == "__main__":
    main()
