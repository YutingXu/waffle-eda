#!/usr/bin/env python3
"""Unit tests for Unix writev(2) helpers, zero-copy framing, and Linux host lazy startup."""
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "collab" / "relay"))
sys.path.insert(0, str(ROOT / "mcp"))
sys.path.insert(0, str(ROOT / "native"))
sys.path.insert(0, str(ROOT / "native" / "linux"))

import board_runner
import folder_files
import folder_project
import git_head
import waffle_relay


class WritevHelpersTests(unittest.TestCase):
    def test_relay_frame_parts_and_advance_iov(self):
        for size in (0, 1, 125, 126, 65535, 65536, 70000):
            payload = b"x" * size
            parts = waffle_relay.frame_parts(0x1, payload)
            self.assertEqual(b"".join(parts), waffle_relay.frame(0x1, payload))
            if size:
                self.assertIs(parts[1], payload)

        # Partial advancement across multiple buffer boundaries.
        bufs = [b"ab", b"cdef", b"g"]
        self.assertEqual(b"".join(bytes(x) for x in waffle_relay._advance_iov(bufs, 0)), b"abcdefg")
        self.assertEqual(b"".join(bytes(x) for x in waffle_relay._advance_iov(bufs, 1)), b"bcdefg")
        self.assertEqual(b"".join(bytes(x) for x in waffle_relay._advance_iov(bufs, 2)), b"cdefg")
        self.assertEqual(b"".join(bytes(x) for x in waffle_relay._advance_iov(bufs, 4)), b"efg")
        self.assertEqual(b"".join(bytes(x) for x in waffle_relay._advance_iov(bufs, 6)), b"g")
        self.assertEqual(waffle_relay._advance_iov(bufs, 7), [])

    @unittest.skipUnless(hasattr(os, "writev"), "Unix writev(2) only")
    def test_partial_writev_across_boundaries(self):
        real_writev = os.writev
        calls = []

        def short_writev(fd, buffers):
            # Force 3-byte partial writes across discontiguous buffers.
            flat = b"".join(bytes(b) for b in buffers)[:3]
            calls.append(len(buffers))
            return real_writev(fd, [flat])

        parts = (b"WAFFLE", b"-", b"TXN", b" 1\n", b"payload-body")
        expected = b"".join(parts)

        with tempfile.TemporaryFile() as tmp:
            with mock.patch("os.writev", side_effect=short_writev):
                board_runner._write_parts(tmp, parts)
            tmp.seek(0)
            self.assertEqual(tmp.read(), expected)
            self.assertGreater(len(calls), 1)

        with tempfile.TemporaryFile() as tmp:
            with mock.patch("os.writev", side_effect=short_writev):
                folder_project.writev_all(tmp.fileno(), parts)
            tmp.seek(0)
            self.assertEqual(tmp.read(), expected)

        with tempfile.TemporaryFile() as tmp:
            with mock.patch("os.writev", side_effect=short_writev):
                folder_files._write_line(tmp, b"hello-json")
            tmp.seek(0)
            self.assertEqual(tmp.read(), b"hello-json\n")

        with tempfile.TemporaryFile() as tmp:
            with mock.patch("os.writev", side_effect=short_writev):
                git_head._write_parts(tmp, (b"+", b"{\"ok\":true}", b"\n"))
            tmp.seek(0)
            self.assertEqual(tmp.read(), b"+{\"ok\":true}\n")

    def test_in_memory_stream_fallback(self):
        buf = io.BytesIO()
        git_head._write_parts(buf, (b"+", b"data", b"\n"))
        self.assertEqual(buf.getvalue(), b"+data\n")

        buf2 = io.BytesIO()
        board_runner._write_parts(buf2, (b"head", b"body"))
        self.assertEqual(buf2.getvalue(), b"headbody")

    @unittest.skipUnless(hasattr(os, "writev"), "Unix writev(2) only")
    def test_communicate_parts_large_pipe_roundtrip(self):
        # Exceed OS pipe buffer (~64 KiB on Linux/macOS) to exercise non-blocking
        # interleaved writev(2) and stdout reads without deadlock.
        big_a = b"A" * (512 * 1024)
        big_b = b"B" * (512 * 1024)
        script = (
            "import struct, sys, hashlib; "
            "s = sys.stdin.buffer; "
            "a, b, c = struct.unpack('<3I', s.read(12)); "
            "pa, pb, pc = s.read(a), s.read(b), s.read(c); "
            "sys.stdout.buffer.write(f'{len(pa)}:{len(pb)}:{len(pc)}:{hashlib.sha256(pa+pb+pc).hexdigest()}'.encode())"
        )
        proc = subprocess.Popen([sys.executable, "-c", script], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        out = board_runner._communicate_parts(proc, [sys.executable], (big_a, big_b), timeout=10)
        import hashlib
        want = f"{len(big_a)}:{len(big_b)}:0:{hashlib.sha256(big_a + big_b).hexdigest()}".encode()
        self.assertEqual(out, want)
        self.assertEqual(proc.returncode, 0)

    def test_node_pipe_frames_writev(self):
        node = board_runner.safe_which("node")
        if not node:
            self.skipTest("node not installed")
        js = (
            "const {writeExactVec, NEWLINE} = require('./mcp/pipe-frames.js');"
            "const big = Buffer.alloc(256 * 1024, 0x41);"
            "const len = Buffer.alloc(4); len.writeUInt32LE(big.length);"
            "writeExactVec([len, big, NEWLINE]);"
        )
        proc = subprocess.run([node, "-e", js], cwd=ROOT, capture_output=True, check=True)
        self.assertEqual(len(proc.stdout), 4 + 256 * 1024 + 1)
        self.assertEqual(int.from_bytes(proc.stdout[:4], "little"), 256 * 1024)
        self.assertEqual(proc.stdout[4:-1], b"A" * (256 * 1024))
        self.assertEqual(proc.stdout[-1:], b"\n")

    def test_linux_launcher_lazy_imports(self):
        code = (
            "import sys; sys.path.insert(0, 'native/linux'); import waffle; "
            "eager = [m for m in ('git_head', 'folder_project', 'external_tools', 'import_export', 'notebook_media', 'webbrowser') if m in sys.modules]; "
            "assert not eager, eager; "
            "assert waffle.DOCUMENT_KINDS == {s: k for k, s in waffle.folder_project.MEMBER_SUFFIX.items() if k != 'block'}; "
            "assert 'folder_project' in sys.modules; "
            "assert '.schdoc' in waffle.HISTORY_TYPES; "
            "assert 'git_head' in sys.modules"
        )
        subprocess.run([sys.executable, "-c", code], cwd=ROOT, check=True)


if __name__ == "__main__":
    unittest.main()
