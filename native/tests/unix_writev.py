#!/usr/bin/env python3
"""Unit tests for Unix writev(2) helpers, zero-copy framing, and Linux host lazy startup."""
import asyncio, hashlib, io, json, os, subprocess, sys, tempfile, unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
for sub in ("collab/relay", "mcp", "native", "native/linux"):
    sys.path.insert(0, str(ROOT / sub))

import board_runner, folder_files, pipe_io, waffle_relay
folder_project = __import__("folder_project") if os.name != "nt" else None


class WritevHelpersTests(unittest.TestCase):
    def test_relay_frame_parts_and_advance_iov(self):
        for size in (0, 1, 125, 126, 65535, 65536):
            payload = b"x" * size
            parts = waffle_relay.frame_parts(0x1, payload)
            self.assertEqual(b"".join(parts), waffle_relay.frame(0x1, payload))
            if size:
                self.assertIs(parts[1], payload)
        bufs = [b"ab", b"cdef", b"g"]
        for skip in range(8):
            self.assertEqual(b"".join(bytes(x) for x in waffle_relay._advance_iov(bufs, skip)), b"abcdefg"[skip:])

    @unittest.skipUnless(hasattr(os, "writev"), "Unix writev(2) only")
    def test_pipe_io_partial_writev_iov_max_and_fallback(self):
        real_writev, calls = os.writev, []

        def short_writev(fd, buffers):
            self.assertLessEqual(len(buffers), pipe_io.MAX_IOV)
            calls.append(len(buffers))
            return real_writev(fd, [b"".join(bytes(b) for b in buffers)[:3]])

        many = tuple(bytes([65 + (i % 26)]) for i in range(100))
        with tempfile.TemporaryFile() as tmp:
            with mock.patch("os.writev", side_effect=short_writev):
                pipe_io.write_parts(tmp, many)
                folder_files._write_line(tmp, b"json-line")
            tmp.seek(0)
            self.assertEqual(tmp.read(), b"".join(many) + b"json-line\n")
            self.assertGreater(len(calls), 1)
            with mock.patch("os.writev", return_value=0), self.assertRaises(OSError):
                pipe_io.write_parts(tmp, (b"ab", b"cd"))

        buf = io.BytesIO()
        pipe_io.write_parts(buf, (b"head", b"", b"body"))
        self.assertEqual(buf.getvalue(), b"headbody")

    @unittest.skipUnless(hasattr(os, "writev"), "Unix writev(2) only")
    def test_communicate_parts_bidirectional_spooled_early_exit_and_timeout(self):
        big_a, big_b = b"A" * (256 * 1024), b"B" * (256 * 1024)
        echo = (
            "import struct, sys\ns, o = sys.stdin.buffer, sys.stdout.buffer\n"
            "left = sum(struct.unpack('<3I', s.read(12)))\n"
            "while left:\n  c = s.read(min(16384, left)); assert c; o.write(c); o.flush(); left -= len(c)\n"
        )
        proc = subprocess.Popen([sys.executable, "-c", echo], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        out = board_runner._communicate_parts(proc, (big_a, big_b), timeout=10)
        self.assertEqual(hashlib.sha256(out).hexdigest(), hashlib.sha256(big_a + big_b).hexdigest())
        self.assertEqual(proc.returncode, 0)

        with tempfile.TemporaryFile() as out_file:
            proc = subprocess.Popen([sys.executable, "-c", echo], stdin=subprocess.PIPE, stdout=out_file)
            self.assertIsNone(board_runner._communicate_parts(proc, (b"hello-", b"spooled"), timeout=10))
            out_file.seek(0)
            self.assertEqual(out_file.read(), b"hello-spooled")

        proc = subprocess.Popen([sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'early')"],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.assertEqual(board_runner._communicate_parts(proc, (b"Z" * (512 * 1024),), timeout=10), b"early")

        proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            with self.assertRaises(subprocess.TimeoutExpired):
                board_runner._communicate_parts(proc, (b"{}",), timeout=0.15)
        finally:
            proc.kill()
            proc.communicate()

    @unittest.skipUnless(hasattr(os, "writev"), "Unix writev(2) only")
    def test_relay_writev_nonblocking_live_socket(self):
        async def exercise():
            received = bytearray()

            async def handle(reader, writer):
                while chunk := await reader.read(65536):
                    received.extend(chunk)
                writer.close()

            server = await asyncio.start_server(handle, "127.0.0.1", 0)
            try:
                _, writer = await asyncio.open_connection("127.0.0.1", server.sockets[0].getsockname()[1])
                try:
                    many = [bytes([97 + (i % 26)]) for i in range(waffle_relay.MAX_IOV + 10)]
                    real_writev = os.writev

                    def partial(fd, bufs):
                        self.assertLessEqual(len(bufs), waffle_relay.MAX_IOV)
                        return real_writev(fd, [b"".join(bytes(b) for b in bufs)[:7]])

                    with mock.patch("os.writev", side_effect=partial):
                        rem = waffle_relay._writev_nonblocking(writer, many)
                    self.assertEqual(b"".join(bytes(r) for r in rem), b"".join(many)[7:])
                    writer.writelines(rem)
                    await writer.drain()

                    with mock.patch("os.writev", side_effect=OSError("transient")):
                        self.assertEqual(waffle_relay._writev_nonblocking(writer, [b"tail"]), [b"tail"])
                    writer.write(b"tail")
                    await writer.drain()

                    peer = waffle_relay.Peer(None, writer, "127.0.0.1")
                    peer.task = asyncio.ensure_future(peer.writer_loop())
                    peer.push(tuple(b"q" for _ in range(waffle_relay.MAX_IOV + 5)))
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
    def test_folder_project_in_process_raw_read(self):
        with tempfile.TemporaryDirectory() as tmp:
            root_dir = Path(tmp).resolve() / "Demo"
            root_dir.mkdir()
            manifest_bytes = json.dumps({"kind": "project", "formatVersion": "2.0", "id": "proj-1"}).encode() + b"\n"
            (root_dir / "Demo.waffle").write_bytes(manifest_bytes)
            ff = folder_files.FolderFiles.__new__(folder_files.FolderFiles)
            ff.pipe, ff.native, ff.path = None, folder_project.RootFolder(root_dir, "Demo.waffle"), root_dir / "Demo.waffle"
            try:
                with ff.snapshot() as (read, read_set):
                    self.assertEqual(read("Demo.waffle"), manifest_bytes)
                    self.assertIn("Demo.waffle", read_set)
            finally:
                ff.close()

    @unittest.skipIf(os.name == "nt", "Linux launcher uses Unix fcntl")
    def test_linux_launcher_lazy_imports(self):
        code = (
            "import sys; sys.path.insert(0, 'native/linux'); import waffle; "
            "assert not [m for m in ('git_head','folder_project','external_tools','agent_tools','import_export','notebook_media','webbrowser') if m in sys.modules]; "
            "waffle.folder_project._test_marker = 42; assert waffle.folder_project._test_marker == 42; "
            "assert waffle.DOCUMENT_KINDS == {s: k for k, s in waffle.folder_project.MEMBER_SUFFIX.items() if k != 'block'}; "
            "import git_head; assert waffle.ProjectHistory is git_head.ProjectHistory and '.schdoc' in waffle.HISTORY_TYPES"
        )
        subprocess.run([sys.executable, "-c", code], cwd=ROOT, check=True)


if __name__ == "__main__":
    unittest.main()
