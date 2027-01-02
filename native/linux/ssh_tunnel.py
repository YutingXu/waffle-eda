"""Managed OpenSSH local-forward WebSocket tunnels for the Linux host bridge.

Spawns system `ssh` directly via `asyncio.create_subprocess_exec` on the persistent `SshTunnels._loop`
thread (never via a shell, and without fork callbacks) with `BatchMode=yes`, `ExitOnForwardFailure=yes`,
`start_new_session=True`, and an ephemeral 127.0.0.1 loopback forward, then bridges text and binary
WebSocket frames using `waffle_relay`'s RFC 6455 codec. Child process groups are reaped asynchronously
on close/reload and synchronously on process exit (`cleanup_all`).
"""
import asyncio
import atexit
import base64
import collections
from concurrent.futures import TimeoutError as FutureTimeoutError
import hashlib
import ipaddress
import os
import re
import shutil
import signal
import socket
import threading
import time
import weakref

from lan_relay import PORT, R, _pick_local_port, _signal_process

MAX_SSH_SOCKETS = 4
MAX_SSH_MESSAGE = 4 << 20
MAX_SSH_QUEUED = 32 << 20
MAX_WS_FRAGMENTS = 1024

_SSH_TARGET_RE = re.compile(
    r"^(?:(?P<scheme>[A-Za-z][A-Za-z0-9+.-]*)://)?"
    r"(?:(?P<user>[A-Za-z0-9][A-Za-z0-9._-]{0,63})@)?"
    r"(?:"
    r"(?:\[(?P<v6>[0-9A-Fa-f:]{2,45})\]|(?P<host>[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?))"
    r"(?::(?P<ssh_port>[0-9]{1,5}))?"
    r"|(?P<bare_v6>[0-9A-Fa-f:]{2,45})"
    r")"
    r"(?P<slash>/(?P<remote_port>[0-9]{1,5})?)?\Z"
)

_ACTIVE_SSH = weakref.WeakSet()
_ACTIVE_LOCK = threading.Lock()


def cleanup_all():
    """Synchronously close and reap every active SSH tunnel manager on process exit/signal."""
    with _ACTIVE_LOCK:
        tunnels = list(_ACTIVE_SSH)
    for mgr in tunnels:
        try:
            mgr.close_all(permanent=True, sync=True)
        except Exception:
            pass


atexit.register(cleanup_all)


def _validate_port(value, label):
    if type(value) is not int or not (1 <= value <= 65535):
        raise ValueError("Invalid %s." % label)
    return value


def parse_ssh_target(target, remote_port=None, ssh_port=None):
    """Strictly parse `ssh://[user@]host[:sshPort][/remotePort]` or `[user@]host[:sshPort]`.

    Returns `(ssh_dest, ssh_port_or_None, remote_port)`.
    """
    if not isinstance(target, str) or not target or len(target) > 255:
        raise ValueError("Enter an SSH host (for example, ssh://host or user@host).")
    m = _SSH_TARGET_RE.match(target)
    if not m:
        raise ValueError("Invalid SSH target.")
    scheme = m.group("scheme")
    if scheme is not None and scheme.lower() != "ssh":
        raise ValueError("Only ssh:// targets are supported for SSH tunnels.")
    if m.group("slash") and scheme is None:
        raise ValueError("Invalid SSH target.")
    v6 = m.group("v6") or m.group("bare_v6")
    if v6 is not None:
        try:
            host = str(ipaddress.IPv6Address(v6))
        except ValueError:
            raise ValueError("Invalid IPv6 SSH host.") from None
    else:
        host = m.group("host")
        if ".." in host:
            raise ValueError("Invalid SSH hostname.")
    parsed_ssh = _validate_port(int(m.group("ssh_port")), "SSH port") if m.group("ssh_port") else None
    parsed_remote = _validate_port(int(m.group("remote_port")), "remote port") if m.group("remote_port") else None
    final_ssh = _validate_port(ssh_port, "SSH port") if ssh_port is not None else parsed_ssh
    final_remote = _validate_port(remote_port, "remote port") if remote_port is not None else (
        parsed_remote if parsed_remote is not None else PORT
    )
    user = m.group("user")
    ssh_dest = ("%s@%s" % (user, host)) if user else host
    if len(ssh_dest) > 253 or ssh_dest.startswith("-"):
        raise ValueError("Invalid SSH target.")
    return ssh_dest, final_ssh, final_remote


def build_ssh_argv(ssh_bin, ssh_dest, local_port, remote_port, ssh_port=None):
    """Build the direct argv list for OpenSSH local port forwarding (never shell=True)."""
    if not isinstance(ssh_bin, str) or not ssh_bin:
        raise ValueError("SSH client (ssh) is not installed on this computer.")
    if not isinstance(ssh_dest, str) or not ssh_dest or ssh_dest.startswith("-"):
        raise ValueError("Invalid SSH target.")
    _validate_port(local_port, "local port")
    _validate_port(remote_port, "remote port")
    argv = [
        ssh_bin, "-N", "-T", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes",
        "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
    ]
    if ssh_port is not None:
        _validate_port(ssh_port, "SSH port")
        argv.extend(["-p", str(ssh_port)])
    argv.extend(["-L", "127.0.0.1:%d:127.0.0.1:%d" % (local_port, remote_port), "--", ssh_dest])
    return argv


def _format_ssh_error(stderr_bytes, returncode):
    text = stderr_bytes.decode("utf-8", "replace") if isinstance(stderr_bytes, (bytes, bytearray)) else str(stderr_bytes or "")
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    return lines[-1][:240] if lines else ("ssh exited with status %d" % returncode)


async def _drain_stderr(stream, buf):
    if stream is None:
        return
    try:
        while True:
            chunk = await stream.read(4096)
            if not chunk:
                break
            if len(buf) < 4096:
                buf.extend(chunk[:4096 - len(buf)])
    except (OSError, asyncio.CancelledError):
        pass


async def _flush_stderr(task, timeout=0.2):
    if task is not None and not task.done():
        try:
            await asyncio.wait_for(asyncio.shield(task), timeout=timeout)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            pass


async def _stop_proc_async(proc, timeout=0.5):
    """Terminate an asyncio subprocess's process group and reap it asynchronously."""
    if proc is None:
        return
    if proc.returncode is None:
        _signal_process(proc, signal.SIGTERM)
        try:
            await asyncio.wait_for(proc.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            _signal_process(proc, signal.SIGKILL)
            try:
                await asyncio.wait_for(proc.wait(), timeout=1.0)
            except asyncio.TimeoutError:
                pass
        except asyncio.CancelledError:
            if proc.returncode is None:
                _signal_process(proc, signal.SIGKILL)
            raise
    else:
        try:
            await proc.wait()
        except OSError:
            pass


class _SshConn:
    __slots__ = ("id", "local_port", "proc", "reader", "writer", "out", "queued", "wake",
                 "closed", "read_task", "write_task", "watch_task", "stderr_task", "stderr_buf")

    def __init__(self, sock_id, local_port, proc, reader, writer, stderr_task, stderr_buf):
        self.id, self.local_port = sock_id, local_port
        self.proc, self.reader, self.writer = proc, reader, writer
        self.out, self.queued, self.wake, self.closed = collections.deque(), 0, asyncio.Event(), False
        self.read_task = self.write_task = self.watch_task = None
        self.stderr_task, self.stderr_buf = stderr_task, stderr_buf


class SshTunnels:
    """Managed OpenSSH local-forward WebSocket connections for the Linux host bridge."""

    def __init__(self, on_event, ssh_bin=None):
        self.on_event, self._ssh_bin = on_event, ssh_bin
        self._lock = threading.Lock()
        self._open, self._connect_tasks, self._reap_tasks, self._live_procs = {}, set(), set(), {}
        self._pending = self._next_id = self._generation = 0
        self._loop = self._thread = None
        self._closed = False
        with _ACTIVE_LOCK:
            _ACTIVE_SSH.add(self)

    @property
    def count(self):
        with self._lock:
            return len(self._open)

    def _is_stale(self, gen):
        with self._lock:
            return self._closed or self._generation != gen

    def _ensure_loop(self):
        with self._lock:
            if self._closed:
                raise ValueError("SSH tunnel manager is closed.")
            if self._loop is not None and self._thread is not None and self._thread.is_alive():
                return self._loop
            loop, started = asyncio.new_event_loop(), threading.Event()

            def run():
                asyncio.set_event_loop(loop)
                started.set()
                try:
                    loop.run_forever()
                finally:
                    rest = asyncio.all_tasks(loop)
                    for t in rest:
                        t.cancel()
                    if rest:
                        loop.run_until_complete(asyncio.gather(*rest, return_exceptions=True))
                    loop.close()

            thread = threading.Thread(target=run, name="waffle-ssh-tunnels", daemon=True)
            thread.start()
            started.wait(5)
            self._loop, self._thread = loop, thread
            return loop

    def _emit(self, sock_id, event, **extra):
        if self.on_event is None:
            return
        try:
            self.on_event({"type": "sshSocket", "socket": sock_id, "event": event, **extra})
        except Exception:
            pass

    @staticmethod
    async def _ws_handshake(local_port, timeout):
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection("127.0.0.1", local_port, limit=64 * 1024), timeout=timeout
        )
        try:
            sock = writer.get_extra_info("socket")
            if sock is not None:
                try:
                    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                except OSError:
                    pass
            key = base64.b64encode(os.urandom(16)).decode("ascii")
            want_accept = base64.b64encode(hashlib.sha1(key.encode("ascii") + R.GUID).digest()).decode("ascii")
            req = (
                "GET / HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nUpgrade: websocket\r\n"
                "Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n"
                % (local_port, key)
            ).encode("ascii")
            writer.write(req)
            await asyncio.wait_for(writer.drain(), timeout=timeout)
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=timeout)
            lines = head.decode("latin-1", "replace").split("\r\n")
            if not lines or not lines[0].startswith("HTTP/1.1 101"):
                raise ConnectionError("Non-WebSocket response from remote endpoint.")
            headers = {k.strip().lower(): v.strip() for ln in lines[1:] if ":" in ln for k, v in (ln.split(":", 1),)}
            if headers.get("sec-websocket-accept") != want_accept:
                raise ConnectionError("Invalid WebSocket handshake from remote endpoint.")
            return reader, writer
        except BaseException:
            writer.close()
            raise

    def connect(self, target, remote_port=None, ssh_port=None, timeout=12.0):
        """Open a managed SSH tunnel + WebSocket connection. Returns {"socket", "localPort"}."""
        ssh_dest, parsed_ssh_port, final_remote_port = parse_ssh_target(target, remote_port=remote_port, ssh_port=ssh_port)
        ssh_bin = self._ssh_bin or shutil.which("ssh")
        if not ssh_bin:
            raise ValueError("SSH client (ssh) is not installed on this computer.")
        with self._lock:
            if self._closed:
                raise ValueError("Connection cancelled.")
            if len(self._open) + self._pending >= MAX_SSH_SOCKETS:
                raise ValueError("Too many SSH tunnel connections are open.")
            self._pending += 1
            gen = self._generation
        try:
            loop = self._ensure_loop()
            fut = asyncio.run_coroutine_threadsafe(
                self._connect_async(gen, ssh_bin, ssh_dest, parsed_ssh_port, final_remote_port, float(timeout)), loop
            )
            try:
                return fut.result(timeout=float(timeout) + 2.0)
            except BaseException as exc:
                fut.cancel()
                if fut.done() and not fut.cancelled() and fut.exception() is None:
                    res = fut.result()
                    if isinstance(res, dict) and isinstance(res.get("socket"), int):
                        self.close(res["socket"], tell=False)
                if isinstance(exc, FutureTimeoutError):
                    raise ValueError("Timed out connecting to %s over SSH." % ssh_dest) from None
                raise
        finally:
            with self._lock:
                self._pending = max(0, self._pending - 1)

    async def _teardown_proc_async(self, proc, writer, stderr_task):
        if writer is not None:
            try:
                writer.close()
            except Exception:
                pass
        if stderr_task is not None and not stderr_task.done():
            stderr_task.cancel()
        if stderr_task is not None:
            await asyncio.gather(stderr_task, return_exceptions=True)
        try:
            await _stop_proc_async(proc, timeout=0.5)
        except BaseException:
            if proc is not None and proc.returncode is None:
                _signal_process(proc, signal.SIGKILL)
            raise
        finally:
            if proc is not None and proc.returncode is not None:
                with self._lock:
                    self._live_procs.pop(proc, None)

    async def _connect_async(self, gen, ssh_bin, ssh_dest, ssh_port, remote_port, timeout):
        task = asyncio.current_task()
        try:
            for attempt in range(3):
                with self._lock:
                    if self._closed or self._generation != gen:
                        raise ValueError("Connection cancelled.")
                    self._connect_tasks.add(task)
                local_port = _pick_local_port()
                argv = build_ssh_argv(ssh_bin, ssh_dest, local_port, remote_port, ssh_port=ssh_port)
                try:
                    proc = await asyncio.create_subprocess_exec(
                        *argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL,
                        stderr=asyncio.subprocess.PIPE, start_new_session=True,
                    )
                except OSError as e:
                    raise ValueError("Could not start ssh: %s" % e) from None
                with self._lock:
                    self._live_procs[proc] = gen

                stderr_buf = bytearray()
                stderr_task = asyncio.create_task(_drain_stderr(proc.stderr, stderr_buf))
                deadline, reader, writer, retry_bind = time.monotonic() + timeout, None, None, False

                async def teardown():
                    with self._lock:
                        self._connect_tasks.discard(task)
                    reap = asyncio.create_task(self._teardown_proc_async(proc, writer, stderr_task))
                    self._reap_tasks.add(reap)
                    reap.add_done_callback(self._reap_tasks.discard)
                    try:
                        await asyncio.shield(reap)
                        return False
                    except asyncio.CancelledError:
                        return True

                async def check_exit(wait_s=0.0):
                    if wait_s > 0 and proc.returncode is None:
                        try:
                            await asyncio.wait_for(proc.wait(), timeout=wait_s)
                        except asyncio.TimeoutError:
                            pass
                    if proc.returncode is None:
                        return False
                    await _flush_stderr(stderr_task, 0.2)
                    detail = _format_ssh_error(stderr_buf, proc.returncode)
                    if attempt < 2 and "address already in use" in detail.lower():
                        return True
                    raise ValueError("SSH tunnel to %s failed: %s" % (ssh_dest, detail)) from None

                try:
                    while True:
                        if self._is_stale(gen):
                            raise ValueError("Connection cancelled.")
                        if await check_exit():
                            retry_bind = True
                            break
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise ValueError("Timed out connecting to %s over SSH." % ssh_dest)
                        try:
                            reader, writer = await self._ws_handshake(local_port, min(2.0, remaining))
                            break
                        except ConnectionRefusedError:
                            try:
                                await asyncio.wait_for(proc.wait(), timeout=0.06)
                            except asyncio.TimeoutError:
                                pass
                        except (asyncio.TimeoutError, TimeoutError):
                            continue
                        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError, OSError):
                            if await check_exit(0.05):
                                retry_bind = True
                                break
                            raise ValueError("SSH connected to %s, but no Waffle session answered on port %d." % (ssh_dest, remote_port)) from None
                except asyncio.CancelledError:
                    await teardown()
                    raise ValueError("Connection cancelled.") from None
                except BaseException:
                    await teardown()
                    raise

                if retry_bind:
                    if await teardown():
                        raise ValueError("Connection cancelled.") from None
                    continue

                with self._lock:
                    stale = self._closed or self._generation != gen
                    if not stale:
                        self._next_id += 1
                        sock_id = self._next_id
                        self._open[sock_id] = _SshConn(sock_id, local_port, proc, reader, writer, stderr_task, stderr_buf)
                if stale:
                    await teardown()
                    raise ValueError("Connection cancelled.")
                return {"socket": sock_id, "localPort": local_port}
            raise ValueError("Could not allocate local port for SSH tunnel.")
        finally:
            with self._lock:
                self._connect_tasks.discard(task)

    def start_io(self, sock_id):
        """Start pumping WebSocket read/write and process-watch tasks after the page has its id."""
        with self._lock:
            conn, loop = self._open.get(sock_id), self._loop
            if conn is None or conn.closed or loop is None or loop.is_closed():
                return False

        def begin():
            if conn.closed:
                return
            self._emit(sock_id, "open")
            conn.read_task = loop.create_task(self._read_loop(conn))
            conn.write_task = loop.create_task(self._write_loop(conn))
            conn.watch_task = loop.create_task(self._watch_proc(conn))

        try:
            loop.call_soon_threadsafe(begin)
            return True
        except RuntimeError:
            self.close(sock_id, tell=True)
            return False

    def _enqueue(self, sock_id, opcode, payload, credit, *, from_loop=False):
        over = False
        with self._lock:
            conn, loop = self._open.get(sock_id), self._loop
            if conn is None or conn.closed or loop is None or loop.is_closed():
                return False
            if conn.queued + len(payload) > MAX_SSH_QUEUED:
                over = True
            else:
                conn.out.append((opcode, payload, credit))
                conn.queued += len(payload)
        if over:
            self.close(sock_id, tell=True, code=1013, reason="SSH tunnel write queue overflow.", emit_error=True, from_loop=from_loop)
            return False
        if from_loop:
            conn.wake.set()
            return True
        try:
            loop.call_soon_threadsafe(conn.wake.set)
            return True
        except RuntimeError:
            return False

    def send(self, sock_id, data, binary=False):
        """Queue a text or binary (base64-encoded) WebSocket frame on sock_id."""
        if type(sock_id) is not int or not isinstance(data, str):
            return False
        if binary:
            try:
                payload = base64.b64decode(data, validate=True)
            except (ValueError, TypeError):
                return False
            opcode, credit = 0x2, len(payload)
        else:
            payload = data.encode("utf-8")
            opcode, credit = 0x1, len(data.encode("utf-16-le")) // 2
        if len(payload) > MAX_SSH_MESSAGE:
            self.close(sock_id, tell=True, code=1009, reason="WebSocket message exceeded SSH tunnel limit.", emit_error=True)
            return False
        return self._enqueue(sock_id, opcode, payload, credit)

    async def _watch_proc(self, conn):
        """Watch the ssh child process so unexpected exits report stderr diagnostics immediately."""
        try:
            rc = await conn.proc.wait()
        except asyncio.CancelledError:
            return
        if conn.closed:
            return
        await _flush_stderr(conn.stderr_task, 0.2)
        self.close(conn.id, tell=True, code=1006, reason=_format_ssh_error(conn.stderr_buf, rc), emit_error=True, from_loop=True)

    async def _read_loop(self, conn):
        try:
            while not conn.closed:
                op, item = await R.read_ws_message(
                    conn.reader, expect_masked=False, max_size=MAX_SSH_MESSAGE, max_fragments=MAX_WS_FRAGMENTS,
                    on_ping=lambda p: self._enqueue(conn.id, 0xA, p, 0, from_loop=True),
                )
                if op == 0x8:
                    code, reason = R.parse_close_payload(item)
                    self.close(conn.id, tell=True, code=code, reason=reason[:240], emit_error=False, from_loop=True)
                    return
                if op == 0x1:
                    self._emit(conn.id, "message", data=item)
                else:
                    self._emit(conn.id, "message", data=base64.b64encode(item).decode("ascii"), binary=True)
        except R.WsError as e:
            self.close(conn.id, tell=True, code=e.code, reason=e.detail or "Invalid WebSocket frame.", emit_error=True, from_loop=True)
        except (R.Closed, ConnectionError, OSError):
            if not conn.closed:
                if conn.proc.returncode is None:
                    try:
                        await asyncio.wait_for(conn.proc.wait(), timeout=0.05)
                    except asyncio.TimeoutError:
                        pass
                if conn.proc.returncode is not None:
                    await _flush_stderr(conn.stderr_task, 0.2)
                    detail = _format_ssh_error(conn.stderr_buf, conn.proc.returncode)
                else:
                    detail = "SSH tunnel connection closed."
                self.close(conn.id, tell=True, code=1006, reason=detail, emit_error=True, from_loop=True)
        except asyncio.CancelledError:
            pass

    async def _write_loop(self, conn):
        writer = conn.writer
        try:
            while not conn.closed:
                await conn.wake.wait()
                conn.wake.clear()
                while True:
                    with self._lock:
                        if conn.closed or not conn.out:
                            break
                        opcode, payload, credit = conn.out.popleft()
                        conn.queued = max(0, conn.queued - len(payload))
                    mask = os.urandom(4)
                    writer.writelines((R.frame_head(opcode, len(payload), mask=mask), R.unmask(payload, mask)))
                    await writer.drain()
                    if credit > 0:
                        self._emit(conn.id, "drain", bytes=credit)
        except (ConnectionError, OSError, RuntimeError):
            if not conn.closed:
                self.close(conn.id, tell=True, code=1006, reason="SSH tunnel write failed.", emit_error=True, from_loop=True)
        except asyncio.CancelledError:
            pass

    async def _close_conn_async(self, conn):
        current = asyncio.current_task()
        for t in (conn.read_task, conn.write_task, conn.watch_task, conn.stderr_task):
            if t is not None and t is not current and not t.done():
                t.cancel()
        try:
            conn.writer.close()
        except Exception:
            pass
        try:
            await _stop_proc_async(conn.proc, timeout=0.5)
        except BaseException:
            if conn.proc is not None and conn.proc.returncode is None:
                _signal_process(conn.proc, signal.SIGKILL)
            raise
        finally:
            if conn.proc is not None and conn.proc.returncode is not None:
                with self._lock:
                    self._live_procs.pop(conn.proc, None)

    def _schedule_reap(self, loop, conn):
        task = loop.create_task(self._close_conn_async(conn))
        self._reap_tasks.add(task)
        task.add_done_callback(self._reap_tasks.discard)
        return task

    def close(self, sock_id, tell=True, *, code=None, reason="", emit_error=False, from_loop=False):
        """Close one SSH tunnel socket and reap its ssh subprocess asynchronously on _loop."""
        if type(sock_id) is not int:
            return
        with self._lock:
            conn = self._open.pop(sock_id, None)
            loop = self._loop
            if conn is None or conn.closed:
                return
            conn.closed, conn.queued = True, 0
            conn.out.clear()
        if loop is not None and not loop.is_closed():
            if from_loop:
                self._schedule_reap(loop, conn)
            else:
                try:
                    loop.call_soon_threadsafe(self._schedule_reap, loop, conn)
                except RuntimeError:
                    _signal_process(conn.proc, signal.SIGKILL)
        else:
            _signal_process(conn.proc, signal.SIGKILL)
        if tell:
            if emit_error and reason:
                self._emit(sock_id, "error", message=reason, error=reason)
            extra = {k: v for k, v in (("code", code), ("reason", reason)) if v is not None and v != ""}
            self._emit(sock_id, "close", **extra)

    def close_all(self, permanent=False, sync=None):
        """Close every open SSH tunnel and abort in-flight connects."""
        if sync is None:
            sync = permanent
        with self._lock:
            self._generation += 1
            closing_gen = self._generation - 1
            if permanent:
                self._closed = True
            conns = list(self._open.values())
            self._open.clear()
            for conn in conns:
                conn.closed, conn.queued = True, 0
                conn.out.clear()
            connect_tasks = list(self._connect_tasks)
            loop, thread = self._loop, self._thread

        def kill_remaining():
            with self._lock:
                procs = [
                    p for p, proc_gen in self._live_procs.items()
                    if permanent or proc_gen <= closing_gen
                ]
            for p in procs:
                if p.returncode is None:
                    _signal_process(p, signal.SIGKILL)

        async def shutdown_async():
            try:
                with self._lock:
                    to_cancel = [t for t in connect_tasks if t in self._connect_tasks and not t.done()]
                for t in to_cancel:
                    t.cancel()
                reaps = [self._schedule_reap(loop, c) for c in conns]
                pending = list(set(connect_tasks) | set(reaps) | set(self._reap_tasks))
                if pending:
                    await asyncio.gather(*pending, return_exceptions=True)
                while self._reap_tasks:
                    remaining = list(self._reap_tasks)
                    await asyncio.gather(*remaining, return_exceptions=True)
            finally:
                kill_remaining()
                if permanent:
                    loop.stop()

        if loop is not None and not loop.is_closed():
            if sync:
                try:
                    asyncio.run_coroutine_threadsafe(shutdown_async(), loop).result(timeout=3.0)
                except Exception:
                    kill_remaining()
                    try:
                        loop.call_soon_threadsafe(loop.stop)
                    except RuntimeError:
                        pass
                if permanent and thread is not None and thread is not threading.current_thread():
                    thread.join(3)
                kill_remaining()
            else:
                try:
                    loop.call_soon_threadsafe(loop.create_task, shutdown_async())
                except RuntimeError:
                    kill_remaining()
        else:
            kill_remaining()


def handle(ssh, action, request):
    """Bridge actions for managed SSH tunnels: sshConnect, sshSend, sshClose."""
    if action == "sshConnect":
        target = request.get("target") if "target" in request else request.get("url")
        result = ssh.connect(target, remote_port=request.get("remotePort"), ssh_port=request.get("sshPort"))
        ssh.start_io(result["socket"])
        return result
    if action == "sshSend":
        return {"ok": ssh.send(request.get("socket"), request.get("data"), binary=request.get("binary") is True)}
    if action == "sshClose":
        ssh.close(request.get("socket"), tell=False)
        return {"closed": True}
    raise ValueError("unknown action")
