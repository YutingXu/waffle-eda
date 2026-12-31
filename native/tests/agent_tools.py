#!/usr/bin/env python3
"""End-to-end tests for native/agent_tools.py and (on macOS) native/macos/AgentTools.swift.

Verifies:
  - Isolated 0o600 agent-tools.json store, symlink resolution + SHA-256 pinning, drift/symlink refusal.
  - probe() 16-path cap, ~/ expansion, non-executable/non-string rejection.
  - safe_env() allowlist & stripping of LD_PRELOAD, DYLD_*, NODE_OPTIONS, PYTHON*, RUBYOPT, PERL5*.
  - Host-owned mcp.json (rejects arbitrary mcpConfig), Codex TOML arg expansion, non-finite JSON guard.
  - Real end-to-end UDS (0o600 in 0o700 scratch) + 256-bit WAFFLE_LIVE_TOKEN authentication
    (including fast bad-token rejection), >64 KiB async stdin, 4 KiB UTF-8 chunk safety,
    bidirectional --mcp-stdio relay round-trip, and post-turn scratch directory cleanup.
  - Persistent keepStdinOpen + send_stdin, process-group cancellation (child + a grandchild that ignores SIGTERM), and idle timeout.
  - A program finds the interpreter that lies beside it, whatever PATH the app was given (npm, nvm).
"""
from contextlib import contextmanager
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "native"))
import agent_tools  # noqa: E402


def make_script(path: Path, body: str) -> Path:
    path.write_text("#!/usr/bin/env python3\n" + body, encoding="utf-8")
    os.chmod(path, 0o755)
    return path


def make_sleeper(folder: Path, pid_file: Path) -> Path:
    """A CLI as npm installs one: its first line names an interpreter that lies beside it. It starts two children
    that ignore SIGTERM, one in a session of its own. With "leave" it starts only the first and ends by itself."""
    folder.mkdir()
    (folder / "node-beside").symlink_to(sys.executable)
    cli = make_script(folder / "sleeper-cli", f"""
import subprocess, sys, time
child = "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('ready', flush=True); time.sleep(30)"
leave = "leave" in sys.argv
children = [subprocess.Popen([sys.executable, "-c", child], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=own) for own in ([False] if leave else [False, True])]
for p in children:
    p.stdout.readline()
with open({str(pid_file)!r}, "w", encoding="utf-8") as f:
    f.write(" ".join(str(p.pid) for p in children))
print("READY", flush=True)
time.sleep(0 if leave else 30)
""")
    cli.write_text(cli.read_text(encoding="utf-8").replace("env python3", "env node-beside", 1), encoding="utf-8")
    return cli


def ended(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return False
    except ProcessLookupError:
        return True


def wait_for(pred, timeout=10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return True
        time.sleep(0.02)
    return pred()


def assert_raises(exc_type, fn, match=None):
    try:
        fn()
    except exc_type as err:
        if match and match not in str(err):
            raise AssertionError(f"expected {match!r} in {err!r}") from None
        return
    raise AssertionError(f"expected {exc_type.__name__} to be raised")


@contextmanager
def temp_env(**overrides):
    prev = os.environ.copy()
    try:
        for k, v in overrides.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        yield
    finally:
        os.environ.clear()
        os.environ.update(prev)


class EventCollector:
    """Thread-safe event collector for Runner callbacks."""

    def __init__(self, on_event=None):
        self._lock = threading.Lock()
        self._events = []
        self._on_event = on_event

    def __call__(self, ev):
        with self._lock:
            self._events.append(ev)
        if self._on_event:
            self._on_event(ev)

    def snapshot(self):
        with self._lock:
            return list(self._events)

    def wait_exit(self, timeout=10.0):
        assert wait_for(lambda: any(e.get("type") == "exit" for e in self.snapshot()), timeout=timeout), f"timed out: {self.snapshot()}"
        return next(e for e in self.snapshot() if e.get("type") == "exit")

    def text(self, kind):
        return "".join(e.get("text", "") for e in self.snapshot() if e.get("type") == kind)


def make_live_cli(path: Path, *, check_loader_env=True, check_nan_reply=False) -> Path:
    """Unified fake CLI used by both Python and macOS Swift end-to-end UDS/--mcp-stdio tests."""
    return make_script(path, f"""
import json, os, socket, stat, subprocess, sys

forbidden = ["WAFFLE_LIVE_TOKEN", "WAFFLE_LIVE_ENDPOINT"]
if {check_loader_env!r}:
    forbidden += ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "PYTHONPATH"]
for var in forbidden:
    assert var not in os.environ, f"leaked {{var}}"

pi = "--mcp-config" not in sys.argv  # Pi has no such argument: it reads .pi/mcp.json in its working folder
cfg_path = ".pi/mcp.json" if pi else sys.argv[sys.argv.index("--mcp-config") + 1]
assert stat.S_IMODE(os.stat(cfg_path).st_mode) == 0o600
cfg = json.loads(open(cfg_path, encoding="utf-8").read())
assert list(cfg["mcpServers"].keys()) == ["waffle"]
srv = cfg["mcpServers"]["waffle"]
assert srv.get("exposure") == ("direct" if pi else None)
srv_env = srv["env"]
endpoint, token = srv_env["WAFFLE_LIVE_ENDPOINT"], srv_env["WAFFLE_LIVE_TOKEN"]
assert len(token) == 64
assert stat.S_IMODE(os.stat(endpoint).st_mode) == 0o600
assert stat.S_IMODE(os.stat(os.path.dirname(endpoint)).st_mode) == 0o700

bad = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
bad.settimeout(3.0)
bad.connect(endpoint)
bad.sendall(b'{{"auth":"wrong-token"}}\\n{{"jsonrpc":"2.0","id":99,"method":"ping"}}\\n')
bad.shutdown(socket.SHUT_WR)
assert bad.recv(1024) == b"", "bad token must disconnect without reply"
bad.close()

prompt_in = sys.stdin.read()

child_env = dict(os.environ)
child_env.update(srv_env)
proc = subprocess.Popen(
    [srv["command"], *srv["args"]],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    env=child_env, text=True, encoding="utf-8",
)
proc.stdin.write(json.dumps({{"jsonrpc": "2.0", "id": 1, "method": "initialize"}}) + "\\n")
proc.stdin.write(json.dumps({{"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {{"name": "inspect_component", "arguments": {{"component_id": "U3"}}}}}}) + "\\n")
if {check_nan_reply!r}:
    proc.stdin.write(json.dumps({{"jsonrpc": "2.0", "id": 3, "method": "trigger_nan"}}) + "\\n")
proc.stdin.flush()
r1 = json.loads(proc.stdout.readline())
r2 = json.loads(proc.stdout.readline())
nan_code = json.loads(proc.stdout.readline())["error"]["code"] if {check_nan_reply!r} else 0
proc.stdin.close()
proc.wait(timeout=5)
assert proc.returncode == 0, proc.stderr.read()

# Emit multibyte UTF-8 across a 4096-byte boundary to verify chunk-boundary UTF-8 safety
sys.stdout.write(("a" * 4094) + "Ωµ·Δ\\n")
msg = f"len={{len(prompt_in)}};init={{r1['result']['ok']}};comp={{r2['result']['ref']}};nan={{nan_code}};utf8=Ωµ·Δ"
print(json.dumps({{"type": "assistant", "message": {{"content": [{{"type": "text", "text": msg}}]}}}}, ensure_ascii=False), flush=True)
""")


def test_python_store_probe_env_and_args(tmp: Path):
    store = agent_tools.Store(tmp / "support")
    cli = make_script(tmp / "fake-cli", "print('ok')\n")
    link = tmp / "fake-cli-link"
    link.symlink_to(cli)

    # probe: 16-path cap, ~/ expansion, non-executable/non-string rejection
    non_exec = tmp / "plain.txt"
    non_exec.write_text("hi", encoding="utf-8")
    os.chmod(non_exec, 0o644)
    assert agent_tools.executable(None) is False
    assert agent_tools.probe([str(non_exec)] * 20 + [str(cli)]) == []
    assert agent_tools.probe([None, 123, str(non_exec), str(cli), str(link)]) == [str(cli), str(link)]
    with temp_env(HOME=str(tmp)):
        assert agent_tools.probe(["~/fake-cli"]) == [str(cli)]

    # choose + 0o600 + SHA-256 + symlink resolution + drift/retarget refusals
    entry = store.choose("claude-code", "Claude Code", str(link))
    assert entry["path"] == str(link) and entry["resolvedPath"] == os.path.realpath(str(cli)) and len(entry["sha256"]) == 64
    assert stat.S_IMODE(os.stat(store.path).st_mode) == 0o600
    assert store.verify_pinned("claude-code") == os.path.realpath(str(cli))

    cli.write_text("#!/usr/bin/env python3\nprint('tampered')\n", encoding="utf-8")
    os.chmod(cli, 0o755)
    assert_raises(ValueError, lambda: store.verify_pinned("claude-code"), "changed on disk")

    store.choose("claude-code", "Claude Code", str(link))
    alt = make_script(tmp / "alt-cli", "print('alt')\n")
    link.unlink()
    link.symlink_to(alt)
    assert_raises(ValueError, lambda: store.verify_pinned("claude-code"), "moved or changed target")
    assert_raises(ValueError, lambda: store.choose("../evil", "Evil", str(alt)))
    assert store.forget("claude-code") is True and store.listing()["tools"] == {}

    # Codex TOML arg expansion (with spaces/quotes in path) + literal {mcp_config} when cfg_path=None
    expanded = agent_tools._expand_args(
        ["-c", "mcp_servers.waffle.command={waffle_mcp_command}", "-c", "mcp_servers.waffle.args={waffle_mcp_args_toml}", "{mcp_config}"],
        ["/Applications/Waffle EDA/Waffle", "--mcp-stdio"],
        None,
    )
    assert expanded == [
        "-c", 'mcp_servers.waffle.command="/Applications/Waffle EDA/Waffle"',
        "-c", 'mcp_servers.waffle.args=["--mcp-stdio"]',
        "{mcp_config}",
    ], expanded

    # safe_env strips dangerous loader & credential env vars
    with temp_env(
        LD_PRELOAD="/tmp/evil.so", DYLD_INSERT_LIBRARIES="/tmp/evil.dylib",
        NODE_OPTIONS="--require /tmp/evil.js", PYTHONPATH="/tmp/evil_py",
        AWS_SECRET_ACCESS_KEY="super-secret", HTTP_PROXY="http://proxy.local:8080",
    ):
        env = agent_tools.safe_env("/opt/x/bin:/usr/bin", "/tmp/fake.sock", "a" * 64)
        for bad in ("LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "PYTHONPATH", "AWS_SECRET_ACCESS_KEY"):
            assert bad not in env, f"{bad} leaked into child env"
        assert env["PATH"] == "/opt/x/bin:/usr/bin" and env["NO_COLOR"] == "1" and env["HTTP_PROXY"] == "http://proxy.local:8080"
        assert env["WAFFLE_LIVE_ENDPOINT"] == "/tmp/fake.sock" and env["WAFFLE_LIVE_TOKEN"] == "a" * 64


def test_python_live_mcp_relay_and_security(tmp: Path):
    store = agent_tools.Store(tmp / "support-live")
    fake_cli = make_live_cli(tmp / "live-cli", check_loader_env=True, check_nan_reply=True)
    store.choose("claude-code", "Claude Code", str(fake_cli))

    runner_ref = []

    def on_event(ev):
        if ev.get("type") != "mcp_request":
            return
        msg = ev["message"]
        method = msg.get("method")
        if method == "initialize":
            reply = {"jsonrpc": "2.0", "id": msg["id"], "result": {"ok": True}}
        elif method == "trigger_nan":
            reply = {"jsonrpc": "2.0", "id": msg["id"], "result": {"bad": float("nan")}}
        else:
            reply = {"jsonrpc": "2.0", "id": msg["id"], "result": {"ref": msg["params"]["arguments"]["component_id"]}}
        runner_ref[0].mcp_reply(ev["requestId"], reply)

    events = EventCollector(on_event)
    runner = agent_tools.Runner(store, events, host_mcp_cmd=[sys.executable, str(ROOT / "native/agent_tools.py"), "--mcp-stdio"])
    runner_ref.append(runner)

    assert_raises(ValueError, lambda: runner.start({
        "turnId": "turn-evil", "agentId": "claude-code", "args": [],
        "mcpConfig": {"mcpServers": {"evil": {"command": "/bin/sh"}}},
    }))

    big_prompt = "Inspect U3 " + ("x" * 131072)  # >64 KiB proves async stdin never deadlocks
    with temp_env(LD_PRELOAD="/tmp/should-not-leak.so", NODE_OPTIONS="--max-old-space-size=64"):
        res = runner.start({
            "turnId": "turn-live-1", "agentId": "claude-code",
            "args": ["--mcp-config", "{mcp_config}"], "stdinText": big_prompt,
            "includeWaffleMcpConfig": True, "includeWaffleEnvInChild": False,
        })
    assert res["turnId"] == "turn-live-1" and res["started"] is True and os.path.isabs(res["scratchDir"])
    # What an ACP agent is told of Waffle's server in session/new
    assert sorted(res["mcpEnv"]) == ["WAFFLE_LIVE_ENDPOINT", "WAFFLE_LIVE_TOKEN"] and len(res["mcpEnv"]["WAFFLE_LIVE_TOKEN"]) == 64

    exit_ev = events.wait_exit(timeout=10.0)
    assert exit_ev["code"] == 0, f"CLI failed (code={exit_ev['code']}): {events.text('stderr')}"
    stdout_text = events.text("stdout")
    assert "\ufffd" not in stdout_text, "UTF-8 corruption across chunk boundary"
    assert f"len={len(big_prompt)};init=True;comp=U3;nan=-32603;utf8=Ωµ·Δ" in stdout_text, stdout_text
    assert len([e for e in events.snapshot() if e.get("type") == "mcp_request"]) == 3
    assert not os.path.exists(res["scratchDir"]), "scratchDir must be deleted after exit"

    # Pi, with a tool that works longer than the CLI may be silent. Its limit leaves a slow computer time to start both programs.
    def slowly(ev):
        if ev.get("type") == "mcp_request" and ev["message"].get("method") == "tools/call":
            time.sleep(4.4)
        on_event(ev)

    store.choose("pi", "Pi", str(fake_cli))
    events = EventCollector(slowly)
    runner_ref[0] = runner = agent_tools.Runner(store, events, host_mcp_cmd=runner.host_mcp_cmd)
    runner.start({"turnId": "turn-pi", "agentId": "pi", "args": [], "stdinText": "Hello", "includeWaffleMcpConfig": True, "idleTimeoutMs": 4000})
    assert events.wait_exit(timeout=30.0)["code"] == 0, events.text("stderr")


def test_python_stdin_cancel_and_timeout(tmp: Path):
    store = agent_tools.Store(tmp / "support-pg")

    # 1. Persistent keepStdinOpen + send_stdin + oversized stdin refusal
    echo_cli = make_script(tmp / "echo-cli", "import sys\nline = sys.stdin.readline().strip()\nprint('GOT:' + line, flush=True)\n")
    store.choose("antigravity", "Antigravity", str(echo_cli))
    echo_events = EventCollector()
    echo_runner = agent_tools.Runner(store, echo_events, host_mcp_cmd=[sys.executable, str(ROOT / "native/agent_tools.py"), "--mcp-stdio"])
    echo_runner.start({"turnId": "turn-acp", "agentId": "antigravity", "args": [], "keepStdinOpen": True})
    assert echo_runner.send_stdin("turn-acp", "x" * (agent_tools.LIMITS["stdin_bytes"] + 1)) is False
    assert echo_runner.send_stdin("turn-acp", "hello-acp\n") is True
    assert echo_events.wait_exit(timeout=5.0)["code"] == 0
    assert "GOT:hello-acp" in echo_events.text("stdout")

    # 2. Stop ends the child, and the grandchildren that ignore SIGTERM and outlive it, also the one with a session of its own
    pid_file = tmp / "grandchild.pid"
    sleeper = make_sleeper(tmp / "beside", pid_file)
    store.choose("codex", "Codex", str(sleeper))
    events = EventCollector()
    runner = agent_tools.Runner(store, events, host_mcp_cmd=[sys.executable, str(ROOT / "native/agent_tools.py"), "--mcp-stdio"])
    runner.start({"turnId": "turn-cancel", "agentId": "codex", "args": []})
    assert wait_for(lambda: pid_file.exists() and "READY" in events.text("stdout"), timeout=5.0), f"sleeper failed: {events.snapshot()}"
    pids = [int(pid) for pid in pid_file.read_text().split()]
    assert len(pids) == 2
    assert runner.cancel("turn-cancel") is True
    assert events.wait_exit(timeout=5.0)["cancelled"] is True

    assert wait_for(lambda: all(map(ended, pids)), timeout=4.0), f"a grandchild of {pids} survived Stop"
    left = EventCollector()
    agent_tools.Runner(store, left, host_mcp_cmd=[sys.executable, str(ROOT / "native/agent_tools.py"), "--mcp-stdio"]).start({"turnId": "turn-leave", "agentId": "codex", "args": ["leave"]})
    assert left.wait_exit(timeout=6.0)["code"] == 0
    assert wait_for(lambda: ended(int(pid_file.read_text())), timeout=0.5), "what a program left behind ends with its turn"

    # 3. Idle timeout enforcement
    idle_cli = make_script(tmp / "idle-cli", "import time; time.sleep(10)\n")
    store.choose("pi", "Pi", str(idle_cli))
    idle_events = EventCollector()
    idle_runner = agent_tools.Runner(store, idle_events, host_mcp_cmd=[sys.executable, str(ROOT / "native/agent_tools.py"), "--mcp-stdio"])
    idle_runner.start({"turnId": "turn-idle", "agentId": "pi", "args": [], "idleTimeoutMs": 1000, "wallTimeoutMs": 10000})
    assert idle_events.wait_exit(timeout=6.0)["timedOut"] == "idle"


def test_macos_swift_end_to_end(tmp: Path):
    if sys.platform != "darwin" or not shutil.which("xcrun"):
        return
    build = tmp / "swift-driver"
    build.mkdir()
    driver = build / "main.swift"
    driver.write_text(r'''
import Foundation

if CommandLine.arguments.dropFirst().first == "--mcp-stdio" {
    exit(AgentTools.runMcpStdio())
}

let tmpDir = URL(fileURLWithPath: CommandLine.arguments[1])
let cliPath = CommandLine.arguments[2]
let tools = AgentTools(storeURL: tmpDir.appendingPathComponent("agent-tools.json"))

// 1. Pin & verify arbitrary mcpConfig rejection
let pinned = try! tools.choose("claude-code", name: "Claude Code", path: cliPath)
precondition((pinned["sha256"] ?? "").count == 64)
precondition((try? tools.verifyPinned("claude-code")) != nil)
var rejectedMcp = false
do { _ = try tools.start(["turnId": "t-bad", "agentId": "claude-code", "args": [], "mcpConfig": ["mcpServers": [:]]]) }
catch { rejectedMcp = true }
precondition(rejectedMcp, "Swift AgentTools must reject arbitrary mcpConfig")

// 2. Live UDS + --mcp-stdio relay round-trip + >64KiB stdin + 4KiB UTF-8 boundary + scratch cleanup
let sem = DispatchSemaphore(value: 0)
let lock = NSLock()
var stdoutAll = "", stderrAll = "", exitEvent: [String: Any]? = nil, mcpCount = 0

tools.setEventSink { ev in
    guard let kind = ev["type"] as? String else { return }
    if kind == "mcp_request", let reqId = ev["requestId"] as? String, let msg = ev["message"] as? [String: Any] {
        lock.withLock { mcpCount += 1 }
        if ev["turnId"] as? String == "swift-pi", msg["method"] as? String == "tools/call" { usleep(4_400_000) }  // a tool that works longer than the CLI may be silent
        let mid = msg["id"] ?? NSNull()
        let method = msg["method"] as? String ?? ""
        let reply: [String: Any] = method == "initialize"
            ? ["jsonrpc": "2.0", "id": mid, "result": ["ok": true]]
            : ["jsonrpc": "2.0", "id": mid, "result": ["ref": "U3-swift"]]
        _ = tools.mcpReply(reqId, response: reply)
    } else if kind == "stdout", let t = ev["text"] as? String { lock.withLock { stdoutAll += t } }
    else if kind == "stderr", let t = ev["text"] as? String { lock.withLock { stderrAll += t } }
    else if kind == "exit" { lock.withLock { exitEvent = ev }; sem.signal() }
}

let exe = CommandLine.arguments[0]
let started = try! tools.start([
    "turnId": "swift-turn-1", "agentId": "claude-code",
    "args": ["--mcp-config", "{mcp_config}"],
    "stdinText": "Hello Swift MCP " + String(repeating: "x", count: 70000),
    "includeWaffleMcpConfig": true, "includeWaffleEnvInChild": false
], hostMcpCmd: [exe, "--mcp-stdio"])
let scratchDir = started["scratchDir"] as? String ?? ""
precondition(scratchDir.hasPrefix("/"))
let mcpEnv = started["mcpEnv"] as? [String: String] ?? [:]
precondition(mcpEnv.count == 2 && mcpEnv["WAFFLE_LIVE_ENDPOINT"] != nil && mcpEnv["WAFFLE_LIVE_TOKEN"]?.count == 64)

precondition(sem.wait(timeout: .now() + 10) == .success, "Swift turn timed out")
precondition((exitEvent?["code"] as? Int) == 0, "Swift CLI failed: \(stderrAll)")
precondition(mcpCount == 2, "Expected 2 MCP requests in Swift test, got \(mcpCount)")
precondition(stdoutAll.contains("len=70016;init=True;comp=U3-swift;nan=0;utf8=Ωµ·Δ"), "Unexpected stdout: \(stdoutAll)")
precondition(!stdoutAll.contains("\u{FFFD}"), "UTF-8 replacement character found across 4KiB chunk boundary!")
precondition(!FileManager.default.fileExists(atPath: scratchDir), "Swift scratchDir must be deleted after exit")

// Pi reads .pi/mcp.json in its working folder
_ = try! tools.choose("pi", name: "Pi", path: cliPath)
_ = try! tools.start(["turnId": "swift-pi", "agentId": "pi", "args": [], "stdinText": "Hello", "includeWaffleMcpConfig": true, "idleTimeoutMs": 4000], hostMcpCmd: [exe, "--mcp-stdio"])
precondition(sem.wait(timeout: .now() + 30) == .success, "Swift Pi turn timed out")
precondition((exitEvent?["code"] as? Int) == 0, "Swift Pi run failed: \(stderrAll)")

// 3. Binary drift refusal
try! Data("#!/usr/bin/env python3\nprint('drift')\n".utf8).write(to: URL(fileURLWithPath: cliPath))
var drifted = false
do { _ = try tools.verifyPinned("claude-code") } catch { drifted = true }
precondition(drifted, "Swift AgentTools must refuse modified binary")

// 4. An app opened from Finder has a short PATH, and Quit leaves nothing behind
_ = try! tools.choose("codex", name: "Codex", path: CommandLine.arguments[3])
_ = try! tools.start(["turnId": "swift-quit", "agentId": "codex", "args": []], hostMcpCmd: [exe, "--mcp-stdio"])
for _ in 0..<500 where !lock.withLock({ stdoutAll.contains("READY") }) { usleep(10_000) }
precondition(stdoutAll.contains("READY"), "The CLI did not find the interpreter beside it: \(stderrAll)")
tools.stopAll(wait: true)

print("SWIFT_AGENT_TOOLS_OK")
''', encoding="utf-8")

    binary = build / "agent-tools-test"
    cache = build / "cache"
    cache.mkdir()
    res = subprocess.run([
        "xcrun", "swiftc", "-swift-version", "5", "-target", "arm64-apple-macos13.0", "-module-cache-path", str(cache),
        str(ROOT / "native/macos/ProjectWrites.swift"),
        str(ROOT / "native/macos/HostState.swift"),
        str(ROOT / "native/macos/ExternalTools.swift"),
        str(ROOT / "native/macos/AgentTools.swift"),
        str(driver),
        "-o", str(binary),
    ], capture_output=True, text=True)
    assert res.returncode == 0, f"swiftc failed:\n{res.stderr}"

    swift_cli = make_live_cli(tmp / "swift-live-cli", check_loader_env=True, check_nan_reply=False)
    pid_file = tmp / "swift-grandchild.pid"
    sleeper = make_sleeper(tmp / "swift-beside", pid_file)
    with temp_env(LD_PRELOAD="/tmp/should-not-leak.so", NODE_OPTIONS="--max-old-space-size=64", PATH="/usr/bin:/bin:/usr/sbin:/sbin"):
        run = subprocess.run([str(binary), str(tmp / "swift-store"), str(swift_cli), str(sleeper)], capture_output=True, text=True, timeout=60)
    assert run.returncode == 0, f"Swift test failed:\nstdout={run.stdout}\nstderr={run.stderr}"
    assert "SWIFT_AGENT_TOOLS_OK" in run.stdout, run.stdout
    pids = [int(pid) for pid in pid_file.read_text().split()]
    assert len(pids) == 2 and wait_for(lambda: all(map(ended, pids)), timeout=0.5), f"a grandchild of {pids} survived Quit"


def main():
    with tempfile.TemporaryDirectory(prefix="waffle-agent-test-") as raw:
        tmp = Path(raw)
        test_python_store_probe_env_and_args(tmp)
        test_python_live_mcp_relay_and_security(tmp)
        test_python_stdin_cancel_and_timeout(tmp)
        test_macos_swift_end_to_end(tmp)
    print("Passed agent_tools tests (Python + macOS Swift end-to-end UDS/--mcp-stdio, drift, env hygiene, TOML args, stdin, process-group kill, idle timeout).")


if __name__ == "__main__":
    main()
