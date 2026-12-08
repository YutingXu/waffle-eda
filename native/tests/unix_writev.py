#!/usr/bin/env python3
"""Unit tests for Unix writev(2) helpers, zero-copy framing, and Linux host lazy startup."""
import asyncio
import hashlib
import io
import json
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
import git_head
import pipe_io
import waffle_relay

folder_project = None
if os.name != "nt":
    import folder_project  # uses Unix-only fcntl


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
    def test_partial_writev_and_iov_max_chunking(self):
        real_writev = os.writev
        calls = []

        def short_writev(fd, buffers):
            self.assertLessEqual(len(buffers), 64)
            flat = b"".join(bytes(b) for b in buffers)[:3]
            calls.append(len(buffers))
            return real_writev(fd, [flat])

        parts = (b"WAFFLE", b"-", b"TXN", b" 1\n", b"payload-body")
        expected = b"".join(parts)
        many = tuple(bytes([65 + (i % 26)]) for i in range(100))
        expected_many = b"".join(many)

        for label, writer in [
            ("pipe_io.write_parts", lambda f, p: pipe_io.write_parts(f, p)),
            ("board_runner._write_parts", lambda f, p: board_runner._write_parts(f, p)),
            ("git_head._write_parts", lambda f, p: git_head._write_parts(f, p)),
            ("folder_project.writev_all", lambda f, p: folder_project.writev_all(f.fileno(), p)),
        ]:
            with self.subTest(helper=label):
                calls.clear()
                with tempfile.TemporaryFile() as tmp:
                    with mock.patch("os.writev", side_effect=short_writev):
                        writer(tmp, parts)
                    tmp.seek(0)
                    self.assertEqual(tmp.read(), expected)
                    self.assertGreater(len(calls), 1)

                calls.clear()
                with tempfile.TemporaryFile() as tmp:
                    with mock.patch("os.writev", side_effect=short_writev):
                        writer(tmp, many)
                    tmp.seek(0)
                    self.assertEqual(tmp.read(), expected_many)
                    self.assertGreater(len(calls), 1)

        calls.clear()
        with tempfile.TemporaryFile() as tmp:
            with mock.patch("os.writev", side_effect=short_writev):
                folder_files._write_line(tmp, b"hello-json")
            tmp.seek(0)
            self.assertEqual(tmp.read(), b"hello-json\n")
            self.assertGreater(len(calls), 1)

    def test_in_memory_stream_fallback(self):
        buf = io.BytesIO()
        git_head._write_parts(buf, (b"+", b"data", b"\n"))
        self.assertEqual(buf.getvalue(), b"+data\n")

        buf2 = io.BytesIO()
        pipe_io.write_parts(buf2, (b"head", b"", b"body"))
        self.assertEqual(buf2.getvalue(), b"headbody")

    @unittest.skipUnless(hasattr(os, "writev"), "Unix writev(2) only")
    def test_communicate_parts_bidirectional_large_pipe(self):
        # Write 512 KiB stdin while the child streams 512 KiB stdout back concurrently,
        # exceeding OS pipe buffers (~64 KiB) in both directions to verify no deadlock.
        big_a = b"A" * (256 * 1024)
        big_b = b"B" * (256 * 1024)
        script = (
            "import struct, sys\n"
            "s, o = sys.stdin.buffer, sys.stdout.buffer\n"
            "a, b, c = struct.unpack('<3I', s.read(12))\n"
            "left = a + b + c\n"
            "while left > 0:\n"
            "  chunk = s.read(min(16384, left))\n"
            "  assert chunk\n"
            "  o.write(chunk); o.flush()\n"
            "  left -= len(chunk)\n"
        )
        proc = subprocess.Popen([sys.executable, "-c", script], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        out = board_runner._communicate_parts(proc, [sys.executable], (big_a, big_b), timeout=10)
        self.assertEqual(len(out), len(big_a) + len(big_b))
        self.assertEqual(hashlib.sha256(out).hexdigest(), hashlib.sha256(big_a + big_b).hexdigest())
        self.assertEqual(proc.returncode, 0)

    @unittest.skipUnless(hasattr(os, "writev"), "Unix writev(2) only")
    def test_communicate_parts_output_file_early_exit_timeout_and_zero_write(self):
        # 1. Spooled output file path (output is not None).
        script = (
            "import struct, sys; "
            "s = sys.stdin.buffer; "
            "a, b, c = struct.unpack('<3I', s.read(12)); "
            "sys.stdout.buffer.write(s.read(a) + s.read(b) + s.read(c))"
        )
        with tempfile.TemporaryFile() as out_file:
            proc = subprocess.Popen([sys.executable, "-c", script], stdin=subprocess.PIPE, stdout=out_file)
            res = board_runner._communicate_parts(proc, [sys.executable], (b"hello-", b"spooled"), timeout=10, output=out_file)
            self.assertIsNone(res)
            self.assertEqual(proc.returncode, 0)
            out_file.seek(0)
            self.assertEqual(out_file.read(), b"hello-spooled")

        # 2. Early child exit (BrokenPipeError mid-write) does not crash parent.
        proc = subprocess.Popen([sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'early'); sys.exit(0)"],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        out = board_runner._communicate_parts(proc, [sys.executable], (b"Z" * (512 * 1024),), timeout=10)
        self.assertEqual(out, b"early")

        # 3. Timeout raises TimeoutExpired cleanly without double-closing stdin.
        proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            with self.assertRaises(subprocess.TimeoutExpired):
                board_runner._communicate_parts(proc, [sys.executable], (b"{}",), timeout=0.15)
        finally:
            proc.kill()
            proc.communicate()

        # 4. Zero-progress os.writev raises OSError instead of spinning.
        proc = subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.read()"],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            with mock.patch("os.writev", return_value=0):
                with self.assertRaises(OSError):
                    board_runner._communicate_parts(proc, [sys.executable], (b"abc",), timeout=2)
        finally:
            proc.kill()
            proc.communicate()

    @unittest.skipUnless(hasattr(os, "writev"), "Unix writev(2) only")
    def test_relay_writev_nonblocking_live_socket(self):
        async def exercise():
            received = bytearray()

            async def handle(reader, writer):
                while True:
                    chunk = await reader.read(65536)
                    if not chunk:
                        break
                    received.extend(chunk)
                writer.close()

            server = await asyncio.start_server(handle, "127.0.0.1", 0)
            port = server.sockets[0].getsockname()[1]
            try:
                _, writer = await asyncio.open_connection("127.0.0.1", port)
                try:
                    # Partial os.writev + > MAX_IOV parts returns remainder cleanly.
                    many = [bytes([97 + (i % 26)]) for i in range(waffle_relay.MAX_IOV + 10)]
                    real_writev = os.writev

                    def partial_writev(fd, bufs):
                        self.assertLessEqual(len(bufs), waffle_relay.MAX_IOV)
                        return real_writev(fd, [b"".join(bytes(b) for b in bufs)[:7]])

                    with mock.patch("os.writev", side_effect=partial_writev):
                        rem = waffle_relay._writev_nonblocking(writer, many)
                    self.assertEqual(b"".join(bytes(r) for r in rem), b"".join(many)[7:])
                    writer.writelines(rem)
                    await writer.drain()

                    # OSError in _writev_nonblocking delegates back to buffers without raising.
                    with mock.patch("os.writev", side_effect=OSError("transient")):
                        rem2 = waffle_relay._writev_nonblocking(writer, [b"tail"])
                    self.assertEqual(rem2, [b"tail"])
                    writer.writelines(rem2)
                    await writer.drain()

                    # Oversized tuple in Peer.writer_loop (> MAX_IOV parts) drains without spinning.
                    peer = waffle_relay.Peer(None, writer, "127.0.0.1")
                    peer.task = asyncio.ensure_future(peer.writer_loop())
                    big_tuple = tuple(b"q" for _ in range(waffle_relay.MAX_IOV + 5))
                    peer.push(big_tuple)
                    await peer.close(1000)
                finally:
                    writer.close()
                await asyncio.sleep(0.05)
            finally:
                server.close()
                await server.wait_closed()

            self.assertTrue(bytes(received).startswith(b"".join(many) + b"tail" + b"q" * (waffle_relay.MAX_IOV + 5)))

        asyncio.run(exercise())

    @unittest.skipUnless(folder_project is not None, "Unix folder_project only")
    def test_folder_project_raw_read_and_descriptor_parts(self):
        descriptor = {
            "projectId": "proj-1",
            "transaction": "01234567-89ab-7cde-8f01-23456789abcd",
            "plan": [{"path": "Demo.waffle", "expected": None, "desired": {"sha256": "a" * 64, "length": 10}}],
        }
        self.assertEqual(b"".join(folder_project.pack_descriptor_parts(descriptor)),
                         folder_project.pack_descriptor(descriptor))

        with tempfile.TemporaryDirectory() as tmp:
            root_dir = Path(tmp).resolve() / "Demo"
            root_dir.mkdir()
            manifest_path = root_dir / "Demo.waffle"
            manifest_bytes = json.dumps({"kind": "project", "formatVersion": "2.0", "id": "proj-1"}).encode("utf-8") + b"\n"
            manifest_path.write_bytes(manifest_bytes)
            root = folder_project.RootFolder(root_dir, "Demo.waffle")
            try:
                lease = root.acquire(recover=False)
                try:
                    raw_row = root.read(lease, ["Demo.waffle"], raw=True)["files"][0]
                    b64_row = root.read(lease, ["Demo.waffle"], raw=False)["files"][0]
                    self.assertIsInstance(raw_row["data"], bytes)
                    self.assertEqual(raw_row["data"], manifest_bytes)
                    self.assertIsInstance(b64_row["data"], str)
                    self.assertEqual(raw_row["sha256"], b64_row["sha256"])
                finally:
                    root.release(lease)
            finally:
                root.close()

            # Exercise FolderFiles.snapshot() in-process raw=True path directly.
            ff = folder_files.FolderFiles.__new__(folder_files.FolderFiles)
            ff.pipe = None
            ff.native = folder_project.RootFolder(root_dir, "Demo.waffle")
            ff.path = manifest_path
            try:
                with ff.snapshot() as (read, read_set):
                    got = read("Demo.waffle")
                    self.assertEqual(got, manifest_bytes)
                    self.assertIn("Demo.waffle", read_set)
            finally:
                ff.close()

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

    @unittest.skipIf(os.name == "nt", "Linux launcher uses Unix fcntl")
    def test_linux_launcher_lazy_imports(self):
        code = (
            "import sys; sys.path.insert(0, 'native/linux'); import waffle; "
            "eager = [m for m in ('git_head', 'folder_project', 'external_tools', 'import_export', 'notebook_media', 'webbrowser') if m in sys.modules]; "
            "assert not eager, eager; "
            # Setting an attribute before first read must survive module load.
            "waffle.folder_project._test_patch_marker = 42; "
            "assert waffle.folder_project._test_patch_marker == 42; "
            "assert waffle.DOCUMENT_KINDS == {s: k for k, s in waffle.folder_project.MEMBER_SUFFIX.items() if k != 'block'}; "
            "assert 'folder_project' in sys.modules; "
            "assert '.schdoc' in waffle.HISTORY_TYPES; "
            "import git_head; "
            "assert waffle.ProjectHistory is git_head.ProjectHistory; "
            "assert waffle.git_query is git_head.query; "
            "assert 'git_head' in sys.modules"
        )
        subprocess.run([sys.executable, "-c", code], cwd=ROOT, check=True)


if __name__ == "__main__":
    unittest.main()
