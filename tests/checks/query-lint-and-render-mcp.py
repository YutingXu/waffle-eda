#!/usr/bin/env python3
"""End-to-end MCP tests for query(action='lint') and render(format='png', inline=True)."""
import base64
import json
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
from unittest import TestCase
import zlib

sys.path.insert(0, str((Path(__file__).resolve().parent / "../support").resolve()))
from mcp_stdio import Client, SERVER
from native_sample import authored_files, ensure_native_host

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures/design-query/query-proof"


def parse_png(data: bytes):
    assert data[:8] == b"\x89PNG\r\n\x1a\n", f"bad PNG signature: {data[:8]!r}"
    pos = 8
    chunks = {}
    idat = bytearray()
    while pos < len(data):
        length = struct.unpack(">I", data[pos:pos + 4])[0]
        tag = data[pos + 4:pos + 8]
        payload = data[pos + 8:pos + 8 + length]
        crc = struct.unpack(">I", data[pos + 8 + length:pos + 12 + length])[0]
        assert crc == (zlib.crc32(tag + payload) & 0xFFFFFFFF), f"bad CRC on {tag!r}"
        if tag == b"IDAT":
            idat.extend(payload)
        else:
            chunks[tag] = payload
        pos += 12 + length
    assert b"IHDR" in chunks and b"IEND" in chunks
    w, h, bit_depth, color_type, comp, flt, interlace = struct.unpack(">IIBBBBB", chunks[b"IHDR"])
    assert (bit_depth, color_type, comp, flt, interlace) == (8, 6, 0, 0, 0)
    raw = zlib.decompress(bytes(idat))
    assert len(raw) == h * (1 + w * 4), (len(raw), w, h)
    return w, h, raw


class Session(Client, TestCase):
    def __init__(self, path, *flags):
        super().__init__()
        self.path, self.flags, self.seq = path, flags, 0

    def __enter__(self):
        self.proc = subprocess.Popen(
            [sys.executable, "-B", str(SERVER), "--project", str(self.path), *self.flags],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            self.initialize()
        except BaseException:
            self.stop_server()
            raise
        return self

    def __exit__(self, *_):
        self.stop_server()

    def call_raw(self, name, args=None):
        return self.request("tools/call", {"name": name, "arguments": args or {}}, timeout=30)["result"]

    def call(self, name, args=None):
        result = self.tool(name, args or {}, timeout=30)
        return {**result, **result.get("untrusted_design_text", {})}


def main():
    ensure_native_host()
    with tempfile.TemporaryDirectory(prefix="waffle-lint-render-") as temporary:
        folder = Path(temporary)
        shutil.copytree(FIXTURE, folder, dirs_exist_ok=True)
        path, original = folder / "Query proof.waffle", authored_files(folder)

        # 1. Test both default (proposal) and --read-only modes
        for flags in ((), ("--read-only",)):
            with Session(path, *flags) as mcp:
                listed = {t["name"]: t for t in mcp.request("tools/list", {})["result"]["tools"]}
                assert "lint" in listed["find_objects"]["inputSchema"]["properties"]["action"]["enum"]
                assert "show_picture" in listed, f"show_picture missing under flags={flags}"

                # query(action="lint"): clean query
                clean = mcp.call("query", {"action": "lint", "query": "track where width < 0.3 mm", "document_id": "analog"})
                assert clean["ok"] and clean["clean"] and clean["errors"] == 0 and clean["warnings"] == 0, clean

                # query(action="lint"): contradictory numeric bounds across units
                contra = mcp.call("query", {"action": "lint", "query": "track where width > 1 mm and width < 500 um", "document_id": "analog"})
                assert contra["ok"] and not contra["clean"], contra
                assert any(i["code"] == "contradictory-bounds" for i in contra["issues"]), contra

                # query(action="lint"): broad edit scope
                broad = mcp.call("query", {"action": "lint", "query": "object", "context": "edit", "document_id": "analog"})
                assert any(i["code"] == "broad-edit-scope" for i in broad["issues"]), broad

                # query(action="lint"): syntax error
                bad = mcp.call("query", {"action": "lint", "query": "track where width <", "document_id": "analog"})
                assert not bad["ok"] and bad["errors"] >= 1, bad

                # render(format="png", inline=True): native MCP image/png content block
                raw_res = mcp.call_raw("render", {"document_id": "analog", "format": "png", "inline": True, "width": 400})
                assert not raw_res.get("isError"), raw_res
                content = raw_res["content"]
                assert len(content) == 2, f"expected [text, image] content blocks, got {len(content)}"
                assert content[0]["type"] == "text"
                meta = json.loads(content[0]["text"])
                assert meta["format"] == "png" and meta["inline"] is True and meta["mime_type"] == "image/png", meta
                assert content[1]["type"] == "image" and content[1]["mimeType"] == "image/png"
                png_bytes = base64.b64decode(content[1]["data"])
                w, h, raw_pixels = parse_png(png_bytes)
                assert w == meta["width"] == 400 and h == meta["height"] > 16, (w, h, meta)
                # Ensure rendered pixels are not a single solid colour (actual geometry painted)
                first_px = raw_pixels[1:5]
                diff_pixels = sum(1 for y in range(0, h, 4) for x in range(0, w, 4)
                                  if raw_pixels[y * (1 + w * 4) + 1 + x * 4:y * (1 + w * 4) + 5 + x * 4] != first_px)
                assert diff_pixels > 50, f"expected rendered board geometry, got only {diff_pixels} distinct sample pixels"

                # render(style="assembly", format="png") fails cleanly
                asm_err = mcp.call_raw("render", {"document_id": "analog", "style": "assembly", "format": "png", "inline": True})
                assert asm_err.get("isError") is True, asm_err

                # render with inverted or extreme overflow region fails cleanly (DoS guard)
                inv_err = mcp.call_raw("render", {"document_id": "analog", "region": [10, 10, 0, 0], "format": "png", "inline": True})
                assert inv_err.get("isError") is True, inv_err
                ovf_err = mcp.call_raw("render", {"document_id": "analog", "region": [-1e308, -1e308, 1e308, 1e308], "format": "png", "inline": True})
                assert ovf_err.get("isError") is True, ovf_err

                # render schematic document as inline PNG (exercises sch-objects arcTo/roundRect & text)
                sch_docs = [d for d in mcp.tool("list_documents")["documents"] if d["kind"] == "schematic"]
                if sch_docs:
                    sch_res = mcp.call_raw("render", {"document_id": sch_docs[0]["id"], "format": "png", "inline": True, "width": 320})
                    assert not sch_res.get("isError") and len(sch_res["content"]) == 2, sch_res
                    sw, sh, _ = parse_png(base64.b64decode(sch_res["content"][1]["data"]))
                    assert sw == 320 and sh > 16, (sw, sh)

                # render(side="Bottom", format="png", inline=True) draws flipped view
                bot_res = mcp.call_raw("render", {"document_id": "analog", "side": "Bottom", "format": "png", "inline": True, "width": 400})
                assert not bot_res.get("isError") and len(bot_res["content"]) == 2, bot_res
                assert bot_res["content"][1]["data"] != content[1]["data"], "Bottom render should differ from Top render"

                if flags == ("--read-only",):
                    # --read-only forbids non-inline render, output_dir, and butter write commands
                    ro_err = mcp.call_raw("render", {"document_id": "analog", "format": "png", "inline": False})
                    assert ro_err.get("isError") is True, ro_err
                    ro_dir_err = mcp.call_raw("render", {"document_id": "analog", "format": "png", "inline": True, "output_dir": "out"})
                    assert ro_dir_err.get("isError") is True, ro_dir_err
                    ro_save_err = mcp.call_raw("query", {"action": "save_query", "name": "RoTest", "query": "track"})
                    assert ro_save_err.get("isError") is True, ro_save_err
                else:
                    # Non-inline PNG writes file to disk
                    file_res = mcp.tool("render", {"document_id": "analog", "format": "png", "width": 320})
                    out_path = Path(file_res["path"])
                    assert out_path.exists() and out_path.suffix == ".png", file_res
                    w2, h2, _ = parse_png(out_path.read_bytes())
                    assert w2 == 320 and h2 > 16

                    # pipeline hoists _mcp_content image block cleanly
                    pipe_res = mcp.call_raw("pipeline", {"steps": [{"tool": "render", "args": {"document_id": "analog", "format": "png", "inline": True, "width": 240}}]})
                    assert not pipe_res.get("isError") and len(pipe_res["content"]) == 2, pipe_res
                    assert pipe_res["content"][1]["type"] == "image" and pipe_res["content"][1]["mimeType"] == "image/png"
                    assert "_mcp_content" not in pipe_res["content"][0]["text"]

        # Project files untouched
        assert authored_files(folder) == original
        print("query-lint and render(format='png', inline=True) MCP tests passed.")


if __name__ == "__main__":
    main()
