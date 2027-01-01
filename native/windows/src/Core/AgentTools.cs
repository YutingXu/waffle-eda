// Local CLI agent broker and thin --mcp-stdio relay for Windows (mirrors native/agent_tools.py and
// native/macos/AgentTools.swift). Compiles cleanly under both .NET Framework 4.8 (Waffle.Windows.csproj)
// and .NET 8.0 (Waffle.Windows.Tests.csproj).
//
// Security invariants:
// - Isolated store: supportDirectory\agent-tools.json (private ACL), separate from external-tools.json.
// - Binary pinning: records canonical symlink/junction-resolved path + SHA-256; re-verifies before spawn.
// - Host-owned MCP config: rejects arbitrary mcpConfig from JS; constructs the single `waffle`
//   stdio server entry natively with scoped WAFFLE_LIVE_ENDPOINT / WAFFLE_LIVE_TOKEN.
// - Zero shell injection: UseShellExecute = false; refuses .cmd/.bat shims via cmd.exe.
// - Process-tree teardown: kills process tree via ExternalTools.KillProcessTree (System32\taskkill.exe).
// - Private IPC: current-user-only NamedPipeServerStream + 256-bit WAFFLE_LIVE_TOKEN + 5s auth timeout
//   + bounded 8 MiB line reader (no unbounded ReadLine OOM).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Security.Cryptography;
#if NETFRAMEWORK
using System.Security.AccessControl;
using System.Security.Principal;
#endif
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Waffle.Windows
{
    public sealed class AgentTools
    {
        public static readonly Regex AgentIdPattern = new Regex("^[a-z0-9][a-z0-9_-]{0,31}$");
        static readonly Regex TurnIdPattern = new Regex(@"^[\w.:-]{1,128}$");
        const string McpStdioFlag = "--mcp-stdio";
        const int MaxProbe = 16, MaxArgs = 64, MaxArgChars = 4096, MaxConcurrent = 4;
        const int MaxStdinBytes = 4 * 1024 * 1024, MaxMcpLineBytes = 8 * 1024 * 1024;
        const int MaxStdoutBytes = 16 * 1024 * 1024, MaxStderrBytes = 4 * 1024 * 1024;

        static readonly HashSet<string> EnvAllowExact = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
            "TEMP", "TMP", "SYSTEMROOT", "WINDIR", "PATH", "PATHEXT", "LANG",
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
            "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"
        };
        static readonly string[] EnvStripPrefix = { "NODE_OPTIONS", "PYTHON", "LD_", "DYLD_", "RUBYOPT", "PERL5" };
        static readonly KeyValuePair<string, Environment.SpecialFolder>[] ProbePrefixes = {
            new KeyValuePair<string, Environment.SpecialFolder>("%USERPROFILE%\\", Environment.SpecialFolder.UserProfile),
            new KeyValuePair<string, Environment.SpecialFolder>("%LOCALAPPDATA%\\", Environment.SpecialFolder.LocalApplicationData),
            new KeyValuePair<string, Environment.SpecialFolder>("%APPDATA%\\", Environment.SpecialFolder.ApplicationData)
        };

        readonly IHostFs fs;
        readonly string storePath;
        readonly string hostExecutable;
        readonly Action<Dictionary<string, object>> emit;
        readonly object gate = new object();
        readonly Dictionary<string, TurnState> turns = new Dictionary<string, TurnState>();
        readonly Dictionary<string, string> reqToTurn = new Dictionary<string, string>();

        public AgentTools(string supportFolder, IHostFs fs, Action<Dictionary<string, object>> emit, string hostExecutable = null)
        {
            this.fs = fs;
            this.emit = emit;
            this.storePath = Path.Combine(supportFolder, "agent-tools.json");
            this.hostExecutable = hostExecutable ?? Process.GetCurrentProcess().MainModule?.FileName ?? "";
        }

        // ------------------------------------------------------------------ store
        public static bool Executable(string path) => ExternalTools.Executable(path);

        static string Sha256File(string path)
        {
            using (var sha = SHA256.Create())
            using (var s = File.OpenRead(path))
                return FolderFormat.Hex(sha.ComputeHash(s));
        }

        static bool ConstantTimeEqual(string a, string b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            int diff = 0;
            for (int i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
            return diff == 0;
        }

        Dictionary<string, object> ReadValidatedTools()
        {
            var clean = new Dictionary<string, object>();
            foreach (var kv in ExternalTools.ToolsMap(ExternalTools.ReadJsonStore(storePath)))
            {
                if (!AgentIdPattern.IsMatch(kv.Key) || !(kv.Value is Dictionary<string, object> row)) continue;
                if (!row.TryGetValue("path", out var p) || !(p is string ps) || ps.Length == 0) continue;
                if (!row.TryGetValue("resolvedPath", out var r) || !(r is string rs) || rs.Length == 0) continue;
                if (!row.TryGetValue("sha256", out var h) || !(h is string hs) || hs.Length == 0) continue;
                var name = row.TryGetValue("name", out var n) && n is string ns && ns.Length > 0 ? ns : kv.Key;
                clean[kv.Key] = new Dictionary<string, object>
                {
                    { "path", ps }, { "resolvedPath", rs }, { "sha256", hs },
                    { "name", name.Length > 80 ? name.Substring(0, 80) : name }
                };
            }
            return clean;
        }

        void WriteTools(Dictionary<string, object> tools) =>
            ExternalTools.WriteJsonStore(fs, storePath, new Dictionary<string, object> { { "tools", tools } });

        public Dictionary<string, object> Listing()
        {
            lock (gate) return new Dictionary<string, object> { { "platform", "windows" }, { "executable", hostExecutable }, { "tools", ReadValidatedTools() } };
        }

        static string ExpandProbePath(string path)
        {
            if (string.IsNullOrEmpty(path) || path.Length >= 4096 || path.Contains("\0")) return null;
            foreach (var kv in ProbePrefixes)
            {
                if (path.StartsWith(kv.Key, StringComparison.OrdinalIgnoreCase))
                {
                    var root = Environment.GetFolderPath(kv.Value);
                    return string.IsNullOrEmpty(root) ? null : Path.Combine(root, path.Substring(kv.Key.Length));
                }
            }
            return path;
        }

        public List<object> Probe(object paths)
        {
            var found = new List<object>();
            if (paths is List<object> list)
                for (int i = 0; i < list.Count && i < MaxProbe; i++)
                {
                    var expanded = ExpandProbePath(list[i] as string);
                    if (expanded != null && Executable(expanded)) found.Add(expanded);
                }
            return found;
        }

        public Dictionary<string, object> Choose(string agentId, string name, string path)
        {
            if (agentId == null || !AgentIdPattern.IsMatch(agentId) || !Executable(path))
                throw new HostError("Choose an executable (.exe) local CLI binary.");
            var canonical = fs.Canonical(path);
            if (!Executable(canonical)) throw new HostError("The selected binary target is not executable.");
            var entry = new Dictionary<string, object>
            {
                { "path", Path.GetFullPath(path) },
                { "resolvedPath", canonical },
                { "sha256", Sha256File(canonical) },
                { "name", string.IsNullOrEmpty(name) ? agentId : (name.Length > 80 ? name.Substring(0, 80) : name) }
            };
            lock (gate) { var tools = ReadValidatedTools(); tools[agentId] = entry; WriteTools(tools); }
            return entry;
        }

        public void Forget(string agentId)
        {
            lock (gate) { var tools = ReadValidatedTools(); tools.Remove(agentId ?? ""); WriteTools(tools); }
        }

        string VerifyPinned(string agentId)
        {
            Dictionary<string, object> entry = null;
            lock (gate)
            {
                if (ReadValidatedTools().TryGetValue(agentId, out var raw)) entry = raw as Dictionary<string, object>;
            }
            if (entry == null || !entry.TryGetValue("path", out var p) || !(p is string path)
                || !entry.TryGetValue("resolvedPath", out var r) || !(r is string expectedReal)
                || !entry.TryGetValue("sha256", out var h) || !(h is string expectedHash))
                throw new HostError("This local CLI is not configured. Choose it in Agent Access first.");
            var real = fs.Canonical(path);
            if (!string.Equals(real, expectedReal, StringComparison.OrdinalIgnoreCase) || !Executable(real))
                throw new HostError("The pinned CLI binary moved or changed target. Re-confirm it in Agent Access.");
            if (!ConstantTimeEqual(Sha256File(real), expectedHash))
                throw new HostError("The pinned CLI binary changed on disk. Re-confirm it in Agent Access.");
            return real;
        }

        // ------------------------------------------------------------------ turn & pipe broker
        sealed class PipeConn
        {
            public readonly NamedPipeServerStream Pipe;
            readonly object writeLock = new object();
            volatile bool closed;
            public PipeConn(NamedPipeServerStream pipe) { Pipe = pipe; }
            public bool WriteLine(string line)
            {
                var bytes = Encoding.UTF8.GetBytes(line + "\n");
                if (bytes.Length > MaxMcpLineBytes) return false;
                lock (writeLock)
                {
                    if (closed) return false;
                    try { Pipe.Write(bytes, 0, bytes.Length); Pipe.Flush(); return true; }
                    catch (Exception) { return false; }
                }
            }
            public void Close()
            {
                lock (writeLock)
                {
                    if (closed) return;
                    closed = true;
                    try { Pipe.Dispose(); } catch (Exception) { }
                }
            }
        }

        sealed class TurnState
        {
            public string TurnId, ScratchDir, PipeName, Token;
            public Process Proc;
            public volatile bool Cancelled, Truncated, Closed;
            public string TimedOut;
            long lastActivityTicks = DateTime.UtcNow.Ticks;
            public readonly object StdinLock = new object();
            public readonly object PipeLock = new object();
            public readonly Dictionary<string, PipeConn> Pending = new Dictionary<string, PipeConn>();
            public readonly List<PipeConn> Conns = new List<PipeConn>();
            public void Touch() => Interlocked.Exchange(ref lastActivityTicks, DateTime.UtcNow.Ticks);
            /// <summary>The CLI waits for an answer of Waffle: a long tool is no silence of the CLI.</summary>
            public bool Waiting() { lock (PipeLock) return Pending.Count > 0; }
            public double IdleMs() => (DateTime.UtcNow - new DateTime(Interlocked.Read(ref lastActivityTicks), DateTimeKind.Utc)).TotalMilliseconds;
        }

        static string RandomHex32()
        {
            var buf = new byte[32];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(buf);
            return FolderFormat.Hex(buf);
        }

        static double ParseTimeout(Dictionary<string, object> spec, string key, double fallback, double min, double max)
        {
            if (!spec.TryGetValue(key, out var raw) || raw == null) return fallback;
            double v;
            if (raw is double d) v = d;
            else if (raw is int i) v = i;
            else if (raw is long l) v = l;
            else throw new HostError("Invalid agent timeout.");
            if (double.IsNaN(v) || double.IsInfinity(v) || v < min || v > max) throw new HostError("Invalid agent timeout.");
            return v;
        }

        static Dictionary<string, object> LiveEnv(string endpoint, string token) =>
            new Dictionary<string, object> { { "WAFFLE_LIVE_ENDPOINT", endpoint }, { "WAFFLE_LIVE_TOKEN", token } };

        static Dictionary<string, object> BuildWaffleMcpConfig(string exe, string endpoint, string token, string agentId)
        {
            var server = new Dictionary<string, object>
            {
                { "type", "stdio" }, { "command", exe }, { "args", new List<object> { McpStdioFlag } }, { "env", LiveEnv(endpoint, token) }
            };
            if (agentId == "pi") server["exposure"] = "direct"; // Pi declares a server's tools to the model only then
            return new Dictionary<string, object> { { "mcpServers", new Dictionary<string, object> { { "waffle", server } } } };
        }

        static List<string> ExpandArgs(List<string> rawArgs, string exe, string cfgPath)
        {
            var tomlCmd = Json.Write(exe ?? "");
            var tomlArgs = "[" + Json.Write(McpStdioFlag) + "]";
            var outArgs = new List<string>(rawArgs.Count);
            foreach (var a in rawArgs)
            {
                if (a == "{mcp_config}" && cfgPath != null) outArgs.Add(cfgPath);
                else outArgs.Add(a.Replace("{waffle_mcp_command}", tomlCmd).Replace("{waffle_mcp_args_toml}", tomlArgs));
            }
            return outArgs;
        }

        static NamedPipeServerStream CreatePrivatePipe(string name)
        {
#if NETFRAMEWORK
            var ps = new PipeSecurity();
            var user = WindowsIdentity.GetCurrent().User;
            if (user != null) ps.AddAccessRule(new PipeAccessRule(user, PipeAccessRights.FullControl, AccessControlType.Allow));
            return new NamedPipeServerStream(name, PipeDirection.InOut, 8, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, ps);
#else
            return new NamedPipeServerStream(name, PipeDirection.InOut, 8, PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly, 65536, 65536);
#endif
        }

        static void WriteStdinLocked(Process proc, string text)
        {
            var bytes = Encoding.UTF8.GetBytes(text);
            proc.StandardInput.BaseStream.Write(bytes, 0, bytes.Length);
            proc.StandardInput.BaseStream.Flush();
        }

        public Dictionary<string, object> Start(Dictionary<string, object> spec)
        {
            if (spec == null) throw new HostError("Invalid agent turn request.");
            var turnId = spec.TryGetValue("turnId", out var t) ? t as string : null;
            var agentId = spec.TryGetValue("agentId", out var a) ? a as string : null;
            if (turnId == null || !TurnIdPattern.IsMatch(turnId) || agentId == null || !AgentIdPattern.IsMatch(agentId))
                throw new HostError("Invalid agent turn request.");
            if (spec.ContainsKey("mcpConfig")) throw new HostError("Arbitrary mcpConfig is not permitted; use includeWaffleMcpConfig.");
            var rawArgs = spec.TryGetValue("args", out var ra) && ra is List<object> al ? al : new List<object>();
            if (rawArgs.Count > MaxArgs) throw new HostError("Too many CLI arguments.");
            var checkedArgs = new List<string>(rawArgs.Count);
            foreach (var item in rawArgs)
            {
                if (!(item is string s) || s.Length > MaxArgChars || s.IndexOf('\0') >= 0) throw new HostError("Invalid CLI arguments.");
                checkedArgs.Add(s);
            }
            var stdinText = spec.TryGetValue("stdinText", out var st) ? st as string : null;
            if (stdinText != null && Encoding.UTF8.GetByteCount(stdinText) > MaxStdinBytes) throw new HostError("Agent prompt exceeds stdin limit.");
            bool keepStdin = spec.TryGetValue("keepStdinOpen", out var ks) && ks is bool kb && kb;
            bool includeMcp = spec.TryGetValue("includeWaffleMcpConfig", out var imcp) && imcp is bool imb && imb;
            bool includeEnv = spec.TryGetValue("includeWaffleEnvInChild", out var ienv) && ienv is bool ieb ? ieb : !includeMcp;
            double idleMs = ParseTimeout(spec, "idleTimeoutMs", 120000, 1000, 600000);
            double wallMs = ParseTimeout(spec, "wallTimeoutMs", 600000, 1000, 1800000);

            var binary = VerifyPinned(agentId);
            var scratch = Path.Combine(Path.GetTempPath(), "wfl-" + RandomHex32().Substring(0, 12));
            Directory.CreateDirectory(scratch);
            var state = new TurnState { TurnId = turnId, ScratchDir = scratch, PipeName = "waffle-mcp-" + RandomHex32().Substring(0, 24), Token = RandomHex32() };
            lock (gate)
            {
                if (turns.Count >= MaxConcurrent || turns.ContainsKey(turnId))
                {
                    try { Directory.Delete(scratch, true); } catch (Exception) { }
                    throw new HostError("Too many agent turns are running or duplicate turn id.");
                }
                turns[turnId] = state;
            }

            try
            {
                string cfgPath = null;
                if (includeMcp)
                {
                    // Pi has no argument for it: it reads .pi/mcp.json in its working folder.
                    var folder = agentId == "pi" ? Path.Combine(scratch, ".pi") : scratch;
                    Directory.CreateDirectory(folder);
                    cfgPath = Path.Combine(folder, "mcp.json");
                    fs.AtomicWrite(cfgPath, Encoding.UTF8.GetBytes(Json.Write(BuildWaffleMcpConfig(hostExecutable, state.PipeName, state.Token, agentId))), privateFile: true);
                }
                var args = ExpandArgs(checkedArgs, hostExecutable, cfgPath);
                var firstPipe = CreatePrivatePipe(state.PipeName);
                StartPipeServer(state, firstPipe);

                var psi = new ProcessStartInfo(binary)
                {
                    Arguments = string.Join(" ", args.ConvertAll(ExternalTools.Quote)),
                    WorkingDirectory = scratch,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8,
                };
                var keepEnv = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (System.Collections.DictionaryEntry kv in Environment.GetEnvironmentVariables())
                {
                    var k = kv.Key as string; var v = kv.Value as string;
                    if (k == null || v == null) continue;
                    bool stripped = false;
                    foreach (var p in EnvStripPrefix) if (k.StartsWith(p, StringComparison.OrdinalIgnoreCase)) { stripped = true; break; }
                    if (!stripped && EnvAllowExact.Contains(k)) keepEnv[k] = v;
                }
                psi.EnvironmentVariables.Clear();
                foreach (var kv in keepEnv) psi.EnvironmentVariables[kv.Key] = kv.Value;
                psi.EnvironmentVariables["NO_COLOR"] = "1";
                if (includeEnv)
                {
                    psi.EnvironmentVariables["WAFFLE_LIVE_ENDPOINT"] = state.PipeName;
                    psi.EnvironmentVariables["WAFFLE_LIVE_TOKEN"] = state.Token;
                }

                var proc = Process.Start(psi);
                state.Proc = proc;

                new Thread(() => WatchTurn(state, idleMs, wallMs)) { IsBackground = true }.Start();
                new Thread(() =>
                {
                    try
                    {
                        lock (state.StdinLock)
                        {
                            if (!string.IsNullOrEmpty(stdinText)) WriteStdinLocked(proc, stdinText);
                            if (!keepStdin) proc.StandardInput.Close();
                        }
                    }
                    catch (Exception) { }
                }) { IsBackground = true }.Start();

                return new Dictionary<string, object>
                {
                    { "turnId", turnId }, { "started", true }, { "scratchDir", scratch },
                    { "mcpCommand", hostExecutable }, { "mcpArgs", new List<object> { McpStdioFlag } },
                    { "mcpEnv", LiveEnv(state.PipeName, state.Token) }
                };
            }
            catch
            {
                CleanupTurn(state);
                throw;
            }
        }

        void StartPipeServer(TurnState state, NamedPipeServerStream initialPipe)
        {
            new Thread(() =>
            {
                int seq = 0;
                NamedPipeServerStream nextPipe = initialPipe;
                while (!state.Closed)
                {
                    NamedPipeServerStream pipe = nextPipe;
                    nextPipe = null;
                    PipeConn conn = null;
                    try
                    {
                        if (pipe == null) pipe = CreatePrivatePipe(state.PipeName);
                        conn = new PipeConn(pipe);
                        lock (state.PipeLock) state.Conns.Add(conn);
                        pipe.WaitForConnection();
                    }
                    catch (Exception)
                    {
                        conn?.Close();
                        try { pipe?.Dispose(); } catch (Exception) { }
                        break;
                    }
                    var accepted = conn;
                    new Thread(() => ServePipeConn(state, accepted, () => Interlocked.Increment(ref seq))) { IsBackground = true }.Start();
                }
            }) { IsBackground = true }.Start();
        }

        static string ReadLineBounded(Stream stream, byte[] readBuf, MemoryStream acc, int maxBytes, int timeoutMs)
        {
            var deadline = timeoutMs > 0 ? DateTime.UtcNow.AddMilliseconds(timeoutMs) : DateTime.MaxValue;
            while (true)
            {
                if (acc.Length > 0)
                {
                    var arr = acc.GetBuffer();
                    int len = (int)acc.Length;
                    for (int i = 0; i < len; i++)
                    {
                        if (arr[i] == (byte)'\n')
                        {
                            int lineLen = (i > 0 && arr[i - 1] == (byte)'\r') ? i - 1 : i;
                            string line = Encoding.UTF8.GetString(arr, 0, lineLen);
                            int rem = len - (i + 1);
                            if (rem > 0) Buffer.BlockCopy(arr, i + 1, arr, 0, rem);
                            acc.SetLength(rem);
                            return line;
                        }
                    }
                }
                if (acc.Length > maxBytes) return null;
                Task<int> readTask;
                try { readTask = stream.ReadAsync(readBuf, 0, readBuf.Length); }
                catch (Exception) { return null; }
                if (timeoutMs > 0)
                {
                    int wait = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
                    if (wait <= 0 || !readTask.Wait(wait)) return null;
                }
                else
                {
                    try { readTask.Wait(); } catch (Exception) { return null; }
                }
                int n = readTask.Result;
                if (n <= 0 || acc.Length + n > maxBytes + 1) return null;
                acc.Write(readBuf, 0, n);
            }
        }

        void ServePipeConn(TurnState state, PipeConn conn, Func<int> nextSeq)
        {
            var readBuf = new byte[65536];
            var acc = new MemoryStream();
            try
            {
                var first = ReadLineBounded(conn.Pipe, readBuf, acc, 4096, 5000);
                if (first == null) return;
                var hello = Json.Parse(first) as Dictionary<string, object>;
                if (hello == null || !(hello.TryGetValue("auth", out var tok) && tok is string s && ConstantTimeEqual(s, state.Token))) return;
                string line;
                while (!state.Closed && (line = ReadLineBounded(conn.Pipe, readBuf, acc, MaxMcpLineBytes, 0)) != null)
                {
                    if (line.Length == 0) continue;
                    state.Touch();
                    object msg;
                    try { msg = Json.Parse(line); }
                    catch (Exception) { continue; }
                    var reqId = state.TurnId + ":" + nextSeq();
                    lock (state.PipeLock) state.Pending[reqId] = conn;
                    lock (gate) reqToTurn[reqId] = state.TurnId;
                    emit(new Dictionary<string, object> { { "type", "mcp_request" }, { "turnId", state.TurnId }, { "requestId", reqId }, { "message", msg } });
                }
            }
            catch (Exception) { }
            finally
            {
                var staleIds = new List<string>();
                lock (state.PipeLock)
                {
                    state.Conns.Remove(conn);
                    foreach (var kv in state.Pending) if (ReferenceEquals(kv.Value, conn)) staleIds.Add(kv.Key);
                    foreach (var id in staleIds) state.Pending.Remove(id);
                }
                lock (gate) { foreach (var id in staleIds) reqToTurn.Remove(id); }
                conn.Close();
            }
        }

        public bool SendStdin(string turnId, string text)
        {
            if (text == null || Encoding.UTF8.GetByteCount(text) > MaxStdinBytes) return false;
            TurnState state;
            lock (gate) turns.TryGetValue(turnId ?? "", out state);
            if (state == null || state.Proc == null) return false;
            try
            {
                lock (state.StdinLock) WriteStdinLocked(state.Proc, text);
                state.Touch();
                return true;
            }
            catch (Exception) { return false; }
        }

        public bool McpReply(string requestId, object response)
        {
            TurnState state = null;
            lock (gate)
            {
                if (reqToTurn.TryGetValue(requestId ?? "", out var tid))
                {
                    reqToTurn.Remove(requestId);
                    turns.TryGetValue(tid, out state);
                }
            }
            if (state == null) return false;
            PipeConn conn = null;
            lock (state.PipeLock)
            {
                if (state.Pending.TryGetValue(requestId, out conn)) state.Pending.Remove(requestId);
            }
            if (conn == null) return false;
            if (response == null) return true;
            try
            {
                var ok = conn.WriteLine(Json.Write(response));
                if (ok) state.Touch();
                return ok;
            }
            catch (Exception) { return false; }
        }

        public bool Cancel(string turnId)
        {
            TurnState state;
            lock (gate) { if (!turns.TryGetValue(turnId ?? "", out state)) return false; state.Cancelled = true; }
            ExternalTools.KillProcessTree(state.Proc, 2000);
            return true;
        }

        public void StopAll()
        {
            List<string> ids;
            lock (gate) ids = new List<string>(turns.Keys);
            foreach (var id in ids) Cancel(id);
        }

        void Pump(TurnState state, string kind, StreamReader reader, int capBytes)
        {
            int totalBytes = 0;
            var buf = new char[4096];
            var pending = new StringBuilder();
            var lastFlush = DateTime.UtcNow;
            try
            {
                int n;
                while ((n = reader.Read(buf, 0, buf.Length)) > 0)
                {
                    state.Touch();
                    int remain = capBytes - totalBytes;
                    if (remain <= 0) { state.Truncated = true; continue; }
                    int chunkBytes = Encoding.UTF8.GetByteCount(buf, 0, n);
                    string chunk;
                    if (chunkBytes > remain)
                    {
                        chunk = Encoding.UTF8.GetString(Encoding.UTF8.GetBytes(buf, 0, n), 0, remain);
                        chunkBytes = remain;
                        state.Truncated = true;
                    }
                    else chunk = new string(buf, 0, n);
                    totalBytes += chunkBytes;
                    pending.Append(chunk);
                    var now = DateTime.UtcNow;
                    if (pending.Length >= 8192 || chunk.IndexOf('\n') >= 0 || (now - lastFlush).TotalMilliseconds >= 16)
                    {
                        emit(new Dictionary<string, object> { { "type", kind }, { "turnId", state.TurnId }, { "text", pending.ToString() } });
                        pending.Clear();
                        lastFlush = now;
                    }
                }
                if (pending.Length > 0) emit(new Dictionary<string, object> { { "type", kind }, { "turnId", state.TurnId }, { "text", pending.ToString() } });
            }
            catch (Exception) { }
        }

        void WatchTurn(TurnState state, double idleMs, double wallMs)
        {
            var tOut = new Thread(() => Pump(state, "stdout", state.Proc.StandardOutput, MaxStdoutBytes)) { IsBackground = true };
            var tErr = new Thread(() => Pump(state, "stderr", state.Proc.StandardError, MaxStderrBytes)) { IsBackground = true };
            tOut.Start(); tErr.Start();
            var start = DateTime.UtcNow;
            while (!state.Proc.WaitForExit(100))
            {
                var reason = (DateTime.UtcNow - start).TotalMilliseconds >= wallMs ? "wall" : (state.IdleMs() >= idleMs && !state.Waiting() ? "idle" : null);
                if (reason != null) { state.TimedOut = reason; ExternalTools.KillProcessTree(state.Proc, 2000); break; }
            }
            tOut.Join(2000); tErr.Join(2000);
            int? code = null;
            try { if (state.Proc.HasExited) code = state.Proc.ExitCode; } catch (Exception) { }
            CleanupTurn(state);
            emit(new Dictionary<string, object>
            {
                { "type", "exit" }, { "turnId", state.TurnId }, { "code", code },
                { "cancelled", state.Cancelled }, { "timedOut", state.TimedOut }, { "truncated", state.Truncated }
            });
        }

        void CleanupTurn(TurnState state)
        {
            state.Closed = true;
            lock (gate)
            {
                turns.Remove(state.TurnId);
                var stale = new List<string>();
                foreach (var kv in reqToTurn) if (kv.Value == state.TurnId) stale.Add(kv.Key);
                foreach (var k in stale) reqToTurn.Remove(k);
            }
            lock (state.PipeLock)
            {
                foreach (var c in state.Conns) c.Close();
                state.Conns.Clear();
                state.Pending.Clear();
            }
            try { state.Proc?.Dispose(); } catch (Exception) { }
            try { if (Directory.Exists(state.ScratchDir)) Directory.Delete(state.ScratchDir, true); } catch (Exception) { }
        }

        /// Thin --mcp-stdio relay executed when Waffle.exe is invoked with `--mcp-stdio`.
        public static int RunMcpStdio()
        {
            var endpoint = Environment.GetEnvironmentVariable("WAFFLE_LIVE_ENDPOINT");
            var token = Environment.GetEnvironmentVariable("WAFFLE_LIVE_TOKEN");
            if (string.IsNullOrEmpty(endpoint) || string.IsNullOrEmpty(token) || token.Length < 32)
            {
                Console.Error.WriteLine("Waffle --mcp-stdio requires WAFFLE_LIVE_ENDPOINT and WAFFLE_LIVE_TOKEN.");
                return 2;
            }
            var utf8 = new UTF8Encoding(false);
            using (var pipe = new NamedPipeClientStream(".", endpoint, PipeDirection.InOut, PipeOptions.Asynchronous))
            {
                try { pipe.Connect(5000); }
                catch (Exception) { return 1; }
                var helloBytes = utf8.GetBytes(Json.Write(new Dictionary<string, object> { { "auth", token } }) + "\n");
                pipe.Write(helloBytes, 0, helloBytes.Length);
                pipe.Flush();
                var done = new ManualResetEventSlim(false);
                var readerThread = new Thread(() =>
                {
                    try
                    {
                        var rBuf = new byte[65536];
                        var acc = new MemoryStream();
                        using (var so = new StreamWriter(Console.OpenStandardOutput(), utf8) { AutoFlush = true, NewLine = "\n" })
                        {
                            string line;
                            while ((line = ReadLineBounded(pipe, rBuf, acc, MaxMcpLineBytes, 0)) != null) so.WriteLine(line);
                        }
                    }
                    catch (Exception) { }
                    finally { done.Set(); }
                }) { IsBackground = true };
                readerThread.Start();
                try
                {
                    var sBuf = new byte[65536];
                    var sAcc = new MemoryStream();
                    using (var si = Console.OpenStandardInput())
                    {
                        string line;
                        while (!done.IsSet && (line = ReadLineBounded(si, sBuf, sAcc, MaxMcpLineBytes, 0)) != null)
                        {
                            var b = utf8.GetBytes(line + "\n");
                            pipe.Write(b, 0, b.Length);
                            pipe.Flush();
                        }
                    }
                }
                catch (Exception) { }
                try { pipe.Close(); } catch (Exception) { }
                done.Wait(2000);
            }
            return 0;
        }
    }
}
