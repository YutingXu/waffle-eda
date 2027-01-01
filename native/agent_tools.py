#!/usr/bin/env python3
"""Local CLI agent broker and thin --mcp-stdio relay for Waffle desktop (Linux/Python).

Security invariants (mirroring native/macos/AgentTools.swift and native/windows/src/Core/AgentTools.cs):
  - Isolated store: supportDirectory/agent-tools.json (0o600), separate from external-tools.json.
  - Binary pinning: records symlink-resolved path + SHA-256; re-verifies before every spawn.
  - Zero external config mutation: ephemeral 0o600 mcp.json written in a 0o700 turn scratch dir
    and constructed solely by the host for the single `waffle` server; deleted on exit.
  - Process-group isolation: spawns with shell=False, os.setsid(), and Linux PR_SET_PDEATHSIG
    (using preloaded libc) so cancellation/timeout kills the entire CLI + relay process tree.
  - Private IPC: ephemeral 0o600 Unix domain socket + 256-bit WAFFLE_LIVE_TOKEN auth.
"""
import codecs
import ctypes
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from external_tools import executable, resolved, write_private_json

AGENT_ID = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
TURN_ID = re.compile(r"^[\w.:-]{1,128}$")
REQUEST_ID = TURN_ID

LIMITS = {
    "probe": 16,
    "args": 64,
    "arg_chars": 4096,
    "stdin_bytes": 4 * 1024 * 1024,
    "mcp_line_bytes": 8 * 1024 * 1024,
    "stdout_bytes": 16 * 1024 * 1024,
    "stderr_bytes": 4 * 1024 * 1024,
    "idle_timeout_ms": 120_000,
    "wall_timeout_ms": 600_000,
    "min_timeout_ms": 1_000,
    "max_idle_timeout_ms": 600_000,
    "max_wall_timeout_ms": 1_800_000,
    "concurrent": 4,
}

KILL_GRACE = 2.0
FLUSH_INTERVAL = 0.016

ENV_ALLOW_EXACT = frozenset({
    "HOME", "USER", "LOGNAME", "LANG", "TERM", "TMPDIR", "PATH",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
    "COLORTERM",
})
ENV_ALLOW_PREFIX = ("LC_", "XDG_")
ENV_STRIP_PREFIX = ("LD_", "DYLD_", "PYTHON", "NODE_OPTIONS", "RUBYOPT", "PERL5")

_LIBC = None
if sys.platform.startswith("linux"):
    try:
        _LIBC = ctypes.CDLL("libc.so.6", use_errno=True)
    except OSError:
        _LIBC = None


class AgentError(ValueError):
    """Refusal with a plain message the editor can show."""


def file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(65536):
            h.update(chunk)
    return h.hexdigest()


def probe(paths):
    if not isinstance(paths, list):
        return []
    out = []
    for raw in paths[:LIMITS["probe"]]:
        if not isinstance(raw, str):
            continue
        p = os.path.join(os.path.expanduser("~"), raw[2:]) if raw.startswith("~/") else raw
        if executable(p):
            out.append(p)
    return out


def safe_env(path, endpoint=None, token=None):
    env = {
        k: v for k, v in os.environ.items()
        if not any(k.startswith(pref) for pref in ENV_STRIP_PREFIX)
        and (k in ENV_ALLOW_EXACT or any(k.startswith(pref) for pref in ENV_ALLOW_PREFIX))
    }
    env["NO_COLOR"] = "1"
    env["PATH"] = path
    if endpoint and token:
        env["WAFFLE_LIVE_ENDPOINT"] = endpoint
        env["WAFFLE_LIVE_TOKEN"] = token
    return env


def _set_pdeathsig():
    """Ensure Linux child process receives SIGTERM if the host dies unexpectedly (async-signal-safe)."""
    os.setsid()
    if _LIBC is not None:
        try:
            _LIBC.prctl(1, signal.SIGTERM, 0, 0, 0)  # PR_SET_PDEATHSIG = 1
        except OSError:
            pass


class Store:
    """User-pinned local CLI binaries in supportDirectory/agent-tools.json (0o600)."""

    def __init__(self, folder):
        self.path = Path(folder) / "agent-tools.json"
        self.lock = threading.Lock()

    def _read(self):
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            data = {}
        raw = data.get("tools") if isinstance(data.get("tools"), dict) else {}
        tools = {}
        for k, v in raw.items():
            if (isinstance(k, str) and AGENT_ID.match(k) and isinstance(v, dict)
                    and isinstance(v.get("path"), str) and isinstance(v.get("resolvedPath"), str)
                    and isinstance(v.get("sha256"), str)):
                tools[k] = {
                    "path": v["path"],
                    "resolvedPath": v["resolvedPath"],
                    "sha256": v["sha256"],
                    "name": str(v.get("name") or k)[:80],
                }
        return {"tools": tools}

    def _write(self, data):
        write_private_json(self.path, data, indent=1, atomic=True)

    def listing(self, platform_name="linux", host_executable=None):
        with self.lock:
            return {
                "platform": platform_name,
                "executable": host_executable or os.path.abspath(sys.argv[0]),
                "tools": self._read()["tools"],
            }

    def choose(self, agent_id, name, path):
        if not isinstance(agent_id, str) or not AGENT_ID.match(agent_id):
            raise AgentError("Invalid local CLI id.")
        if not executable(path):
            raise AgentError("Choose an executable local CLI binary.")
        real = resolved(path)
        if not executable(real):
            raise AgentError("The selected binary target is not executable.")
        entry = {
            "path": path,
            "resolvedPath": real,
            "sha256": file_sha256(real),
            "name": (str(name).strip() if isinstance(name, str) else "")[:80] or agent_id,
        }
        with self.lock:
            data = self._read()
            data["tools"][agent_id] = entry
            self._write(data)
        return entry

    def forget(self, agent_id):
        if not isinstance(agent_id, str) or not AGENT_ID.match(agent_id):
            raise AgentError("Invalid local CLI id.")
        with self.lock:
            data = self._read()
            data["tools"].pop(agent_id, None)
            self._write(data)
        return True

    def verify_pinned(self, agent_id):
        with self.lock:
            entry = self._read()["tools"].get(agent_id)
        if not entry:
            raise AgentError("This local CLI is not configured. Choose it in Agent Access first.")
        real = resolved(entry["path"])
        if real != entry["resolvedPath"] or not executable(real):
            raise AgentError("The pinned CLI binary moved or changed target. Re-confirm it in Agent Access.")
        if not hmac.compare_digest(file_sha256(real), entry["sha256"]):
            raise AgentError("The pinned CLI binary changed on disk. Re-confirm it in Agent Access.")
        return real

    def search_path(self, agent_id, binary):
        """The folders in which a pinned program finds its helpers: its own first (npm and nvm keep node beside it)."""
        with self.lock:
            chosen = self._read()["tools"].get(agent_id, {}).get("path", binary)
        return os.pathsep.join(dict.fromkeys([os.path.dirname(chosen), os.path.dirname(binary),
                                              *os.environ.get("PATH", os.defpath).split(os.pathsep)]))


def _check_timeout(spec, key, default, max_val, label):
    v = spec.get(key, default)
    if type(v) not in (int, float) or not math.isfinite(v) or not LIMITS["min_timeout_ms"] <= v <= max_val:
        raise AgentError(f"Invalid {label} timeout.")
    return v / 1000.0


def check_turn(spec):
    if not isinstance(spec, dict):
        raise AgentError("Invalid agent turn request.")
    turn_id, agent_id = spec.get("turnId"), spec.get("agentId")
    if not isinstance(turn_id, str) or not TURN_ID.match(turn_id):
        raise AgentError("Invalid turn id.")
    if not isinstance(agent_id, str) or not AGENT_ID.match(agent_id):
        raise AgentError("Invalid agent id.")
    args = spec.get("args") or []
    if (not isinstance(args, list) or len(args) > LIMITS["args"]
            or any(not isinstance(a, str) or len(a) > LIMITS["arg_chars"] or "\0" in a for a in args)):
        raise AgentError("Invalid CLI arguments.")
    stdin_text = spec.get("stdinText")
    if stdin_text is not None and (not isinstance(stdin_text, str) or len(stdin_text.encode("utf-8")) > LIMITS["stdin_bytes"]):
        raise AgentError("Agent prompt exceeds stdin limit.")
    if "mcpConfig" in spec:
        raise AgentError("Arbitrary mcpConfig is not permitted; use includeWaffleMcpConfig.")
    include_mcp = bool(spec.get("includeWaffleMcpConfig", False))
    return {
        "turn_id": turn_id,
        "agent_id": agent_id,
        "args": list(args),
        "stdin_text": stdin_text,
        "keep_stdin": bool(spec.get("keepStdinOpen", False)),
        "include_mcp": include_mcp,
        "include_env": bool(spec.get("includeWaffleEnvInChild", not include_mcp)),
        "idle_sec": _check_timeout(spec, "idleTimeoutMs", LIMITS["idle_timeout_ms"], LIMITS["max_idle_timeout_ms"], "idle"),
        "wall_sec": _check_timeout(spec, "wallTimeoutMs", LIMITS["wall_timeout_ms"], LIMITS["max_wall_timeout_ms"], "wall"),
    }


def _toml_str(s):
    return json.dumps(s, ensure_ascii=False)


def _live_env(endpoint, token):
    return {"WAFFLE_LIVE_ENDPOINT": endpoint, "WAFFLE_LIVE_TOKEN": token}


def _build_waffle_mcp_config(host_cmd, endpoint, token, agent_id=""):
    """Construct the host-owned single-server mcp.json (never accepts arbitrary servers from JS)."""
    server = {"type": "stdio", "command": host_cmd[0], "args": list(host_cmd[1:]), "env": _live_env(endpoint, token)}
    if agent_id == "pi":
        server["exposure"] = "direct"  # Pi declares a server's tools to the model only then
    return {"mcpServers": {"waffle": server}}


def _expand_args(raw_args, host_cmd, cfg_path):
    toml_cmd = _toml_str(host_cmd[0])
    toml_args = "[" + ", ".join(_toml_str(a) for a in host_cmd[1:]) + "]"
    out = []
    for a in raw_args:
        if a == "{mcp_config}" and cfg_path:
            out.append(cfg_path)
        else:
            out.append(a.replace("{waffle_mcp_command}", toml_cmd).replace("{waffle_mcp_args_toml}", toml_args))
    return out


def _jsonrpc_error_frame(req_id, code, message):
    err = {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}
    return (json.dumps(err, separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8")


class _McpSocketServer:
    """Ephemeral 0o600 UDS server authenticating --mcp-stdio clients with a 256-bit token."""

    def __init__(self, turn_id, scratch_dir, token, emit, on_activity):
        self.turn_id, self.token, self.emit, self.on_activity = turn_id, token, emit, on_activity
        self.path = str(Path(scratch_dir) / "mcp.sock")
        self.closed = threading.Event()
        self.lock = threading.Lock()
        self.pending = {}  # requestId -> (conn, write_lock)
        self.conns = set()
        self.seq = 0
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.bind(self.path)
        os.chmod(self.path, 0o600)
        self.sock.listen(8)
        self.sock.settimeout(0.25)
        threading.Thread(target=self._accept_loop, daemon=True).start()

    def _accept_loop(self):
        while not self.closed.is_set():
            try:
                conn, _ = self.sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with self.lock:
                self.conns.add(conn)
            threading.Thread(target=self._serve_conn, args=(conn,), daemon=True).start()

    def _read_line(self, conn, buf, limit, deadline=None):
        while b"\n" not in buf:
            if len(buf) > limit:
                raise ValueError("MCP frame exceeds 8 MiB limit.")
            if self.closed.is_set():
                return None
            if deadline is not None:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    return None
                conn.settimeout(min(0.5, rem))
            else:
                conn.settimeout(0.5)
            try:
                chunk = conn.recv(65536)
            except socket.timeout:
                continue
            if not chunk:
                return None
            buf.extend(chunk)
        idx = buf.index(b"\n")
        line = bytes(buf[:idx])
        del buf[:idx + 1]
        if len(line) > limit:
            raise ValueError("MCP frame exceeds 8 MiB limit.")
        return line

    def _serve_conn(self, conn):
        write_lock = threading.Lock()
        buf = bytearray()
        try:
            first = self._read_line(conn, buf, 4096, deadline=time.monotonic() + 5.0)
            if not first:
                return
            hello = json.loads(first.decode("utf-8"))
            if not isinstance(hello, dict) or not isinstance(hello.get("auth"), str) or not hmac.compare_digest(hello["auth"].encode("utf-8", "surrogatepass"), self.token.encode()):
                return
            while not self.closed.is_set():
                line = self._read_line(conn, buf, LIMITS["mcp_line_bytes"])
                if line is None:
                    break
                text = line.decode("utf-8", errors="strict").strip()
                if not text:
                    continue
                self.on_activity()
                try:
                    msg = json.loads(text)
                except ValueError:
                    with write_lock:
                        conn.sendall(_jsonrpc_error_frame(None, -32700, "Invalid JSON."))
                    continue
                with self.lock:
                    self.seq += 1
                    req_id = f"{self.turn_id}:{self.seq}"
                    self.pending[req_id] = (conn, write_lock)
                self.emit({"type": "mcp_request", "turnId": self.turn_id, "requestId": req_id, "message": msg})
        except (OSError, ValueError):
            pass
        finally:
            with self.lock:
                self.conns.discard(conn)
                for k in [k for k, v in self.pending.items() if v[0] is conn]:
                    self.pending.pop(k, None)
            try:
                conn.close()
            except OSError:
                pass

    def waiting(self):
        """The CLI waits for an answer of Waffle: a long tool is no silence of the CLI."""
        with self.lock:
            return bool(self.pending)

    def reply(self, request_id, response):
        with self.lock:
            slot = self.pending.pop(request_id, None)
        if not slot:
            return False
        if response is None:
            return True
        conn, write_lock = slot
        req_id = response.get("id") if isinstance(response, dict) else None
        try:
            payload = (json.dumps(response, separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8")
        except (TypeError, ValueError):
            payload = _jsonrpc_error_frame(req_id, -32603, "Invalid non-finite JSON value in MCP reply.")
        if len(payload) > LIMITS["mcp_line_bytes"]:
            payload = _jsonrpc_error_frame(req_id, -32000, "MCP reply exceeds 8 MiB limit.")
        try:
            with write_lock:
                conn.sendall(payload)
            self.on_activity()
            return True
        except OSError:
            return False

    def close(self):
        self.closed.set()
        try:
            self.sock.close()
        except OSError:
            pass
        with self.lock:
            conns = list(self.conns)
            self.conns.clear()
            self.pending.clear()
        for c in conns:
            try:
                c.close()
            except OSError:
                pass
        try:
            os.unlink(self.path)
        except OSError:
            pass


class Runner:
    """Manages active local CLI turns, streaming output, process-group kill, and MCP routing."""

    def __init__(self, store, emit, host_mcp_cmd=None):
        self.store = store
        self.emit = emit
        self.host_mcp_cmd = list(host_mcp_cmd) if host_mcp_cmd else [sys.executable, os.path.abspath(__file__), "--mcp-stdio"]
        self.lock = threading.Lock()
        self.turns = {}
        self.req_to_turn = {}

    def start(self, raw_spec):
        req = check_turn(raw_spec)
        binary = self.store.verify_pinned(req["agent_id"])
        turn_id = req["turn_id"]
        with self.lock:
            if len(self.turns) >= LIMITS["concurrent"] or turn_id in self.turns:
                raise AgentError("Too many agent turns are running or duplicate turn id.")
            state = {
                "proc": None, "mcp": None, "scratch": None, "cancelled": False,
                "timed_out": None, "last_activity": time.monotonic(),
                "stdin_lock": threading.Lock(), "truncated": False,
            }
            self.turns[turn_id] = state

        try:
            base_tmp = tempfile.gettempdir()
            if len(base_tmp.encode("utf-8")) + 26 >= 100 and os.path.isdir("/tmp"):
                base_tmp = "/tmp"
            scratch = tempfile.mkdtemp(prefix="wfl-", dir=base_tmp)
            os.chmod(scratch, 0o700)
            state["scratch"] = scratch
            token = secrets.token_hex(32)

            def touch():
                state["last_activity"] = time.monotonic()

            def emit_wrapped(ev):
                if ev.get("type") == "mcp_request":
                    with self.lock:
                        self.req_to_turn[ev["requestId"]] = turn_id
                self.emit(ev)

            mcp_server = _McpSocketServer(turn_id, scratch, token, emit_wrapped, touch)
            state["mcp"] = mcp_server

            cfg_path = None
            if req["include_mcp"]:
                # Pi has no argument for it: it reads .pi/mcp.json in its working folder.
                folder = Path(scratch) / ".pi" if req["agent_id"] == "pi" else Path(scratch)
                folder.mkdir(mode=0o700, exist_ok=True)
                cfg_path = str(folder / "mcp.json")
                write_private_json(cfg_path, _build_waffle_mcp_config(self.host_mcp_cmd, mcp_server.path, token, req["agent_id"]), indent=2, atomic=False)
            args = _expand_args(req["args"], self.host_mcp_cmd, cfg_path)

            env = safe_env(self.store.search_path(req["agent_id"], binary), *([mcp_server.path, token] if req["include_env"] else []))
            proc = subprocess.Popen(
                [binary] + args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                cwd=scratch, env=env, shell=False, close_fds=True, preexec_fn=_set_pdeathsig,
            )
            state["proc"] = proc

            def feed_stdin():
                try:
                    with state["stdin_lock"]:
                        if req["stdin_text"] is not None and proc.stdin:
                            proc.stdin.write(req["stdin_text"].encode("utf-8"))
                            proc.stdin.flush()
                        if not req["keep_stdin"] and proc.stdin:
                            proc.stdin.close()
                except OSError:
                    pass

            threading.Thread(target=self._watch_turn, args=(turn_id, req, state), daemon=True).start()
            threading.Thread(target=feed_stdin, daemon=True).start()
            return {
                "turnId": turn_id, "started": True, "scratchDir": scratch,
                "mcpCommand": self.host_mcp_cmd[0], "mcpArgs": list(self.host_mcp_cmd[1:]),
                "mcpEnv": _live_env(mcp_server.path, token),
            }
        except Exception:
            self._cleanup(turn_id, state)
            raise

    def send_stdin(self, turn_id, text):
        if not isinstance(text, str) or len(text.encode("utf-8")) > LIMITS["stdin_bytes"]:
            return False
        with self.lock:
            state = self.turns.get(turn_id)
        if not state or not state["proc"] or not state["proc"].stdin:
            return False
        try:
            with state["stdin_lock"]:
                state["proc"].stdin.write(text.encode("utf-8"))
                state["proc"].stdin.flush()
            state["last_activity"] = time.monotonic()
            return True
        except OSError:
            return False

    def mcp_reply(self, request_id, response):
        if not isinstance(request_id, str) or not REQUEST_ID.match(request_id):
            return False
        with self.lock:
            turn_id = self.req_to_turn.pop(request_id, None)
            state = self.turns.get(turn_id) if turn_id else None
        return bool(state and state["mcp"] and state["mcp"].reply(request_id, response))

    def cancel(self, turn_id):
        with self.lock:
            state = self.turns.get(turn_id)
            if not state:
                return False
            state["cancelled"] = True
            proc = state["proc"]
        self._kill_group(proc)
        return True

    def stop_all(self):
        with self.lock:
            ids = list(self.turns.keys())
        for tid in ids:
            self.cancel(tid)

    @staticmethod
    def _below(pids):
        """These programs and all that stand under them now, also one with a session of its own, out of reach of the group's signal."""
        try:
            rows = subprocess.run(["/bin/ps", "-axo", "pid=,ppid="], capture_output=True, text=True, check=True).stdout.splitlines()
        except (OSError, subprocess.SubprocessError) as err:
            sys.stderr.write(f"Only the group of the agent's program is ended: {err}\n")
            return set(pids)
        parents, known = [tuple(map(int, row.split())) for row in rows], set(pids)
        while more := {pid for pid, parent in parents if parent in known} - known:
            known |= more
        return known

    @classmethod
    def _kill_group(cls, proc):
        """Ends a program and what it started: politely, and after two seconds for good. Its group (_set_pdeathsig made it)
        outlives the first process, so the group itself is asked whether anything is left. A program with a group of its own is
        found where it stands under the first one. One that has cut loose from it before is not."""
        if not proc:
            return
        known = cls._below({proc.pid})

        def tell(sig):
            proc.poll()
            left = False
            for send, pid in [(os.killpg, proc.pid), *((os.kill, pid) for pid in known if pid != proc.pid)]:
                try:
                    send(pid, sig)
                    left = True
                except OSError:
                    pass
            return left

        left, deadline = tell(signal.SIGTERM), time.monotonic() + KILL_GRACE
        while left and time.monotonic() < deadline:
            time.sleep(0.05)
            left = tell(0)
        if left:
            known |= cls._below(known)
            tell(signal.SIGKILL)

    def _pump(self, turn_id, kind, stream, cap, state):
        total = 0
        pending = bytearray()
        last_flush = time.monotonic()
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        try:
            fd = stream.fileno()
            while chunk := os.read(fd, 4096):
                state["last_activity"] = time.monotonic()
                remain = cap - total
                if remain <= 0:
                    state["truncated"] = True
                    continue
                if len(chunk) > remain:
                    chunk = chunk[:remain]
                    state["truncated"] = True
                total += len(chunk)
                pending.extend(chunk)
                now = time.monotonic()
                if len(pending) >= 16384 or b"\n" in pending or now - last_flush >= FLUSH_INTERVAL:
                    text = decoder.decode(bytes(pending), final=False)
                    pending.clear()
                    last_flush = now
                    if text:
                        self.emit({"type": kind, "turnId": turn_id, "text": text})
            tail = decoder.decode(bytes(pending), final=True)
            if tail:
                self.emit({"type": kind, "turnId": turn_id, "text": tail})
        except OSError:
            pass
        finally:
            try:
                stream.close()
            except OSError:
                pass

    def _watch_turn(self, turn_id, req, state):
        proc = state["proc"]
        t_out = threading.Thread(target=self._pump, args=(turn_id, "stdout", proc.stdout, LIMITS["stdout_bytes"], state), daemon=True)
        t_err = threading.Thread(target=self._pump, args=(turn_id, "stderr", proc.stderr, LIMITS["stderr_bytes"], state), daemon=True)
        t_out.start()
        t_err.start()
        start = time.monotonic()
        while proc.poll() is None:
            now = time.monotonic()
            reason = "wall" if now - start >= req["wall_sec"] else ("idle" if now - state["last_activity"] >= req["idle_sec"] and not state["mcp"].waiting() else None)
            if reason:
                state["timed_out"] = reason
                break
            time.sleep(0.1)
        self._kill_group(proc)  # also what a program left behind that ended by itself; until then the turn stands and Quit reaches it
        t_out.join(timeout=2.0)
        t_err.join(timeout=2.0)
        rc = proc.poll()
        self._cleanup(turn_id, state)
        self.emit({
            "type": "exit", "turnId": turn_id,
            "code": rc if (rc is not None and rc >= 0) else None,
            "signal": -rc if (rc is not None and rc < 0) else None,
            "cancelled": state["cancelled"], "timedOut": state["timed_out"], "truncated": state["truncated"],
        })

    def _cleanup(self, turn_id, state):
        with self.lock:
            self.turns.pop(turn_id, None)
            for k in [k for k, v in self.req_to_turn.items() if v == turn_id]:
                self.req_to_turn.pop(k, None)
        if state["mcp"]:
            state["mcp"].close()
            state["mcp"] = None
        if state["scratch"]:
            shutil.rmtree(state["scratch"], ignore_errors=True)
            state["scratch"] = None


def run_mcp_stdio():
    """Thin stdio relay invoked via `waffle --mcp-stdio`."""
    endpoint = os.environ.get("WAFFLE_LIVE_ENDPOINT", "")
    token = os.environ.get("WAFFLE_LIVE_TOKEN", "")
    if not endpoint or len(token) < 32:
        sys.stderr.write("Waffle --mcp-stdio requires WAFFLE_LIVE_ENDPOINT and WAFFLE_LIVE_TOKEN.\n")
        return 2
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.connect(endpoint)
        sock.sendall((json.dumps({"auth": token}, separators=(",", ":")) + "\n").encode("utf-8"))
    except OSError as err:
        sys.stderr.write(f"Waffle --mcp-stdio failed to connect: {err}\n")
        sock.close()
        return 1

    done = threading.Event()

    def sock_to_stdout():
        try:
            out = sys.stdout.buffer
            while data := sock.recv(65536):
                out.write(data)
                out.flush()
        except OSError:
            pass
        finally:
            done.set()

    reader = threading.Thread(target=sock_to_stdout, daemon=True)
    reader.start()
    try:
        stdin_buf = sys.stdin.buffer
        while not done.is_set():
            line = stdin_buf.readline(LIMITS["mcp_line_bytes"] + 1)
            if not line:
                break
            if len(line) > LIMITS["mcp_line_bytes"]:
                continue
            if not line.endswith(b"\n"):
                line += b"\n"
            sock.sendall(line)
    except OSError:
        pass
    finally:
        try:
            sock.shutdown(socket.SHUT_WR)
        except OSError:
            pass
        reader.join(timeout=2.0)
        sock.close()
    return 0


if __name__ == "__main__":
    if len(sys.argv) >= 2 and sys.argv[1] == "--mcp-stdio":
        raise SystemExit(run_mcp_stdio())
    raise SystemExit(2)
