// WebSockets to this computer, the local network, Tailscale, and host-managed OpenSSH tunnels, opened
// by the host for the page (native/bridge.js lanSocket and sshSocket). WebView2 serves the editor from
// https://app.waffle.example, and a secure page cannot open ws:// to loopback or a private/Tailscale
// address itself (mixed content; local network access checks): the host's own window joining its
// listener, a guest joining a host by address, and SSH-tunnelled collaboration all come here.
// Supports both UTF-8 text frames (op=0x1) and binary frames (op=0x2, base64-encoded across the bridge).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Waffle.Windows
{
    /// Shared WebSocket pump for LanSockets and SshTunnels: slot reservation before ConnectAsync,
    /// text + binary framing, backpressure caps, and refcounted disposal of CancellationTokenSource/SemaphoreSlim.
    sealed class BridgeSocketPool
    {
        struct OutFrame
        {
            public byte[] Bytes;
            public bool Binary;
            public int DrainBytes;
        }

        sealed class Conn
        {
            public ClientWebSocket Socket;
            public Action<Dictionary<string, object>> Events;
            public Action OnClose;
            public Func<string> CloseReason;
            public readonly Queue<OutFrame> Out = new Queue<OutFrame>();
            public long Queued;
            public readonly SemaphoreSlim Wake = new SemaphoreSlim(0);
            public readonly CancellationTokenSource Stop = new CancellationTokenSource();
            public bool Closed, Started;
            public int ActiveTasks;

            public void DisposeHandles()
            {
                try { Stop.Dispose(); } catch (Exception) { }
                try { Wake.Dispose(); } catch (Exception) { }
            }
        }

        readonly string eventType, tooManyError;
        readonly int maxSockets;
        readonly Func<int> maxMessage, maxQueued;
        readonly object gate = new object();
        readonly Dictionary<int, Conn> open = new Dictionary<int, Conn>();
        int next, connecting, generation;

        public BridgeSocketPool(string eventType, int maxSockets, string tooManyError, Func<int> maxMessage, Func<int> maxQueued)
        {
            this.eventType = eventType;
            this.maxSockets = maxSockets;
            this.tooManyError = tooManyError;
            this.maxMessage = maxMessage;
            this.maxQueued = maxQueued;
        }

        public int Count { get { lock (gate) return open.Count; } }

        public int Reserve()
        {
            lock (gate)
            {
                if (open.Count + connecting >= maxSockets) throw new HostError(tooManyError);
                connecting++;
                return generation;
            }
        }

        public void EnsureCurrent(int gen)
        {
            lock (gate) if (gen != generation) throw new OperationCanceledException();
        }

        public void ReleaseReservation()
        {
            lock (gate) if (connecting > 0) connecting--;
        }

        public int Commit(int gen, ClientWebSocket socket, Action<Dictionary<string, object>> events,
            Action onClose = null, Func<string> closeReason = null)
        {
            lock (gate)
            {
                connecting--;
                if (gen != generation) throw new OperationCanceledException();
                var id = ++next;
                open[id] = new Conn { Socket = socket, Events = events, OnClose = onClose, CloseReason = closeReason };
                return id;
            }
        }

        public void Run(int id, bool emitOpen = false)
        {
            Conn c;
            lock (gate)
            {
                if (!open.TryGetValue(id, out c) || c.Closed || c.Started) return;
                c.Started = true;
                c.ActiveTasks = 2;
            }
            if (emitOpen) c.Events?.Invoke(Event(id, "open"));
            _ = Read(id, c);
            _ = Write(id, c);
        }

        public bool Send(int id, string data, bool binary = false)
        {
            if (data == null) return false;
            int msgLimit = maxMessage(), queueLimit = maxQueued();
            byte[] bytes;
            int drainBytes;
            if (binary)
            {
                try { bytes = Convert.FromBase64String(data); }
                catch (FormatException) { return false; }
                if (bytes.Length > msgLimit) return false;
                drainBytes = bytes.Length;
            }
            else
            {
                bytes = Encoding.UTF8.GetBytes(data);
                if (bytes.Length > msgLimit) return false;
                drainBytes = data.Length;
            }
            Conn c;
            bool over = false;
            lock (gate)
            {
                if (!open.TryGetValue(id, out c) || c.Closed) return false;
                if (c.Queued + bytes.Length > queueLimit) over = true;   // the other end stopped reading
                else { c.Out.Enqueue(new OutFrame { Bytes = bytes, Binary = binary, DrainBytes = drainBytes }); c.Queued += bytes.Length; }
            }
            if (over) { Close(id); return false; }
            try { c.Wake.Release(); } catch (Exception) { }
            return true;
        }

        public void Close(int id, bool tell = true)
        {
            Conn c;
            bool disposeNow;
            lock (gate)
            {
                if (!open.TryGetValue(id, out c)) return;
                open.Remove(id);
                c.Closed = true;
                disposeNow = !c.Started || c.ActiveTasks == 0;
            }
            try { c.Stop.Cancel(); } catch (Exception) { }
            try { c.Socket?.Abort(); } catch (Exception) { }
            try { c.Socket?.Dispose(); } catch (Exception) { }
            try { c.Wake.Release(); } catch (Exception) { }
            try { c.OnClose?.Invoke(); } catch (Exception) { }
            if (disposeNow) c.DisposeHandles();
            if (tell)
            {
                var ev = Event(id, "close");
                var reason = c.CloseReason?.Invoke();
                if (!string.IsNullOrEmpty(reason)) ev["reason"] = reason;
                c.Events?.Invoke(ev);
            }
        }

        public void CloseAll()
        {
            List<int> ids;
            lock (gate) { generation++; ids = open.Keys.ToList(); }
            foreach (var id in ids) Close(id, false);
        }

        Dictionary<string, object> Event(int id, string kind) =>
            new Dictionary<string, object> { { "type", eventType }, { "socket", id }, { "event", kind } };

        void TaskFinished(Conn c)
        {
            if (Interlocked.Decrement(ref c.ActiveTasks) == 0) c.DisposeHandles();
        }

        async Task Read(int id, Conn c)
        {
            var buffer = new byte[64 * 1024];
            var message = new MemoryStream();
            WebSocketMessageType? currentType = null;
            try
            {
                while (true)
                {
                    var r = await c.Socket.ReceiveAsync(new ArraySegment<byte>(buffer), c.Stop.Token).ConfigureAwait(false);
                    if (r.MessageType == WebSocketMessageType.Close) break;
                    if (r.MessageType != WebSocketMessageType.Text && r.MessageType != WebSocketMessageType.Binary) break;
                    if (currentType == null) currentType = r.MessageType;
                    else if (currentType != r.MessageType) break;
                    message.Write(buffer, 0, r.Count);
                    if (message.Length > maxMessage()) break;
                    if (!r.EndOfMessage) continue;
                    var raw = message.ToArray();
                    var kind = currentType.Value;
                    message.SetLength(0);
                    currentType = null;
                    lock (gate) if (c.Closed) return;
                    var e = Event(id, "message");
                    if (kind == WebSocketMessageType.Binary)
                    {
                        e["data"] = Convert.ToBase64String(raw);
                        e["binary"] = true;
                    }
                    else
                    {
                        e["data"] = Encoding.UTF8.GetString(raw);
                    }
                    c.Events?.Invoke(e);
                }
            }
            catch (Exception) { }
            finally
            {
                Close(id);
                TaskFinished(c);
            }
        }

        async Task Write(int id, Conn c)
        {
            try
            {
                while (true)
                {
                    await c.Wake.WaitAsync(c.Stop.Token).ConfigureAwait(false);
                    while (true)
                    {
                        OutFrame item;
                        lock (gate)
                        {
                            if (c.Closed) return;
                            if (c.Out.Count == 0) break;
                            item = c.Out.Dequeue();
                            c.Queued -= item.Bytes.Length;
                        }
                        await c.Socket.SendAsync(new ArraySegment<byte>(item.Bytes),
                            item.Binary ? WebSocketMessageType.Binary : WebSocketMessageType.Text,
                            true, c.Stop.Token).ConfigureAwait(false);
                        var e = Event(id, "drain");
                        e["bytes"] = item.DrainBytes;
                        c.Events?.Invoke(e);
                    }
                }
            }
            catch (Exception) { }
            finally
            {
                Close(id);
                TaskFinished(c);
            }
        }
    }

    public sealed class LanSockets
    {
        public const int MaxSockets = 8;
        public static int MaxMessage = 4 << 20, MaxQueued = 32 << 20;

        readonly BridgeSocketPool pool = new BridgeSocketPool(
            "lanSocket", MaxSockets, "Too many connections to this network are open.", () => MaxMessage, () => MaxQueued);

        static bool Allowed(IPAddress ip, bool includeTailscale) =>
            ip != null && (IPAddress.IsLoopback(ip) || LanNetworks.Private(ip) || (includeTailscale && LanNetworks.TailscaleIp(ip)));

        static bool ValidHostLabel(string host)
        {
            if (string.IsNullOrEmpty(host) || host.Length > 253 || host.StartsWith("-", StringComparison.Ordinal) ||
                host.StartsWith(".", StringComparison.Ordinal) || host.EndsWith(".", StringComparison.Ordinal) ||
                host.IndexOf("..", StringComparison.Ordinal) >= 0) return false;
            for (int i = 0; i < host.Length; i++)
            {
                char c = host[i];
                bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '-';
                if (!ok) return false;
            }
            return true;
        }

        static Uri ParseWsUri(string url, out string host)
        {
            const string refused = "Waffle connects only to ws:// addresses on this computer or the local network.";
            if (url == null || url.Length > 300 || !Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme != "ws" ||
                uri.UserInfo.Length > 0 || uri.Query.Length > 0 || uri.Fragment.Length > 0 || uri.AbsolutePath != "/" || uri.Port <= 0 || uri.Port > 65535)
                throw new HostError(refused);
            host = uri.DnsSafeHost;
            return uri;
        }

        static Uri FormatTarget(IPAddress ip, int port, bool includeTailscale, IList<LanCidr> allowCidrs, IList<LanCidr> blockCidrs)
        {
            const string refused = "Waffle connects only to ws:// addresses on this computer or the local network.";
            if (!Allowed(ip, includeTailscale)) throw new HostError(refused);
            if (!LanNetworks.AllowedByCidrs(ip, allowCidrs, blockCidrs, allowLoopback: true))
                throw new HostError("Blocked by collaboration access policy.");
            var literal = ip.AddressFamily == AddressFamily.InterNetworkV6 ? "[" + new IPAddress(ip.GetAddressBytes()) + "]" : ip.ToString();
            return new Uri("ws://" + literal + ":" + port + "/");
        }

        static Func<IPAddress, bool> HostPredicate(string host, bool includeTailscale)
        {
            const string refused = "Waffle connects only to ws:// addresses on this computer or the local network.";
            bool isLocal = host.EndsWith(".local", StringComparison.OrdinalIgnoreCase) && host.Length > 6;
            bool isTs = includeTailscale && host.EndsWith(".ts.net", StringComparison.OrdinalIgnoreCase) && host.Length > 7;
            if ((!isLocal && !isTs) || !ValidHostLabel(host)) throw new HostError(refused);
            return isTs ? (Func<IPAddress, bool>)LanNetworks.TailscaleIp : a => Allowed(a, includeTailscale);
        }

        /// The address to connect to: ws://<loopback, private, or Tailscale address>:<port>/, nothing else.
        /// Synchronous form for literal IPs and tests; Connect uses TargetAsync so DNS never blocks the UI thread.
        public static Uri Target(string url, bool includeTailscale = true, IList<LanCidr> allowCidrs = null, IList<LanCidr> blockCidrs = null)
        {
            var uri = ParseWsUri(url, out var host);
            if (!IPAddress.TryParse(host, out var ip))
            {
                var accept = HostPredicate(host, includeTailscale);
                try { ip = Dns.GetHostAddresses(host).FirstOrDefault(accept); }
                catch (SocketException) { ip = null; }
                if (ip == null) throw new HostError("No Waffle session answered at " + host + ".");
            }
            return FormatTarget(ip, uri.Port, includeTailscale, allowCidrs, blockCidrs);
        }

        /// Async target validation & DNS resolution (off the UI thread for .local and *.ts.net).
        public static async Task<Uri> TargetAsync(string url, bool includeTailscale = true, IList<LanCidr> allowCidrs = null, IList<LanCidr> blockCidrs = null)
        {
            var uri = ParseWsUri(url, out var host);
            if (!IPAddress.TryParse(host, out var ip))
            {
                var accept = HostPredicate(host, includeTailscale);
                try
                {
                    var resolve = Dns.GetHostAddressesAsync(host);
                    var done = await Task.WhenAny(resolve, Task.Delay(5000)).ConfigureAwait(false);
                    ip = done == resolve ? (await resolve.ConfigureAwait(false)).FirstOrDefault(accept) : null;
                }
                catch (Exception) { ip = null; }
                if (ip == null) throw new HostError("No Waffle session answered at " + host + ".");
            }
            return FormatTarget(ip, uri.Port, includeTailscale, allowCidrs, blockCidrs);
        }

        /// Connects (at most six seconds); the socket's id. Reserves a MaxSockets slot before awaiting DNS/TCP.
        public async Task<int> Connect(string url, Action<Dictionary<string, object>> events,
            bool includeTailscale = true, IEnumerable<string> allowCidrs = null, IEnumerable<string> blockCidrs = null)
        {
            var allow = LanNetworks.ParseCidrs(allowCidrs);
            var block = LanNetworks.ParseCidrs(blockCidrs);
            int gen = pool.Reserve();
            bool reserved = true;
            ClientWebSocket socket = null;
            try
            {
                var target = await TargetAsync(url, includeTailscale, allow, block).ConfigureAwait(false);
                pool.EnsureCurrent(gen);
                socket = new ClientWebSocket();
                try
                {
                    using (var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(6)))
                        await socket.ConnectAsync(target, timeout.Token).ConfigureAwait(false);
                }
                catch (Exception)
                {
                    throw new HostError("No Waffle session answered at " + target.Authority + ".");
                }
                reserved = false;
                var id = pool.Commit(gen, socket, events);
                socket = null;   // ownership transferred to pool
                return id;
            }
            finally
            {
                if (reserved) pool.ReleaseReservation();
                if (socket != null)
                {
                    try { socket.Abort(); } catch (Exception) { }
                    try { socket.Dispose(); } catch (Exception) { }
                }
            }
        }

        public void Run(int id) => pool.Run(id);
        public bool Send(int id, string data, bool binary = false) => pool.Send(id, data, binary);
        public void Close(int id, bool tell = true) => pool.Close(id, tell);
        public void CloseAll() => pool.CloseAll();
        public int Count => pool.Count;
    }

    public sealed class SshConnectResult
    {
        public int Socket;
        public int LocalPort;
    }

    /// Managed OpenSSH local port-forwarding tunnels (ssh://[user@]host[:sshPort][/remotePort]) for
    /// Waffle collaboration. Spawns Windows built-in OpenSSH (ssh.exe) directly with UseShellExecute=false,
    /// strict target validation, ephemeral 127.0.0.1 port forwarding, a Windows Job Object with
    /// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so children are reaped even on crash, and a local ClientWebSocket
    /// forwarding both text (op=0x1) and binary (op=0x2) frames across the bridge.
    public sealed class SshTunnels
    {
        public const int MaxTunnels = 4;
        public const int DefaultRemotePort = LanRelay.DefaultPort;
        public static int MaxMessage = 4 << 20, MaxQueued = 32 << 20;

        static readonly Regex UserPattern = new Regex(@"\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z", RegexOptions.CultureInvariant);
        static readonly Regex HostPattern = new Regex(@"\A[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?\z", RegexOptions.CultureInvariant);
        static readonly Regex Ipv6LiteralPattern = new Regex(@"\A[0-9A-Fa-f:]{2,45}\z", RegexOptions.CultureInvariant);

        static readonly object processRegistryGate = new object();
        static readonly HashSet<Process> liveChildren = new HashSet<Process>();
        static readonly WinJobObject sharedJob = CreateSharedJob();
        static bool exitHooked;

        readonly BridgeSocketPool pool = new BridgeSocketPool(
            "sshSocket", MaxTunnels, "Too many SSH tunnels are open.", () => MaxMessage, () => MaxQueued);

        sealed class StderrCapture
        {
            readonly object gate = new object();
            readonly StringBuilder text = new StringBuilder();

            public void Append(string chunk) { lock (gate) text.Append(chunk); }

            public string FirstLine()
            {
                string raw;
                lock (gate) raw = text.ToString();
                if (string.IsNullOrWhiteSpace(raw)) return "";
                foreach (var line in raw.Replace('\r', '\n').Split(new[] { '\n' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    var clean = new string(line.Where(c => c >= 0x20 && c != 0x7F).ToArray()).Trim();
                    if (clean.Length > 0) return clean.Length > 220 ? clean.Substring(0, 220) : clean;
                }
                return "";
            }
        }

        static WinJobObject CreateSharedJob()
        {
            if (!RuntimeInformation.IsOSPlatform(OSPlatform.Windows)) return null;
            try { return WinJobObject.CreateKillOnClose(); }
            catch (Exception) { return null; }
        }

        static void RegisterChild(Process p)
        {
            if (p == null) return;
            lock (processRegistryGate)
            {
                if (!exitHooked)
                {
                    exitHooked = true;
                    AppDomain.CurrentDomain.ProcessExit += (_, __) => KillAllTrackedChildren();
                }
                liveChildren.Add(p);
            }
            try { sharedJob?.Assign(p); } catch (Exception) { }
        }

        static void UnregisterAndKillChild(Process p)
        {
            if (p == null) return;
            lock (processRegistryGate) liveChildren.Remove(p);
            KillChild(p);
        }

        static void KillChild(Process p)
        {
            if (p == null) return;
            try { if (!p.HasExited) ExternalTools.KillProcessTree(p, 1000); } catch (Exception) { }
            try { p.Dispose(); } catch (Exception) { }
        }

        static void KillAllTrackedChildren()
        {
            List<Process> list;
            lock (processRegistryGate) { list = liveChildren.ToList(); liveChildren.Clear(); }
            foreach (var p in list) KillChild(p);
        }

        /// Strict SSH target and port validation (enforced independently of page-side checks).
        /// Accepts [user@]host, [user@]IPv4, [user@][IPv6], or [user@]IPv6 and returns the OpenSSH target.
        public static string NormalizeTarget(string target, int? sshPort, int remotePort)
        {
            if (string.IsNullOrEmpty(target) || target.Length > 253 || target.StartsWith("-", StringComparison.Ordinal) ||
                target.IndexOf("..", StringComparison.Ordinal) >= 0)
                throw new HostError("Invalid SSH target.");
            string user = null, host = target;
            int at = target.IndexOf('@');
            if (at >= 0)
            {
                if (target.IndexOf('@', at + 1) >= 0) throw new HostError("Invalid SSH target.");
                user = target.Substring(0, at);
                host = target.Substring(at + 1);
                if (!UserPattern.IsMatch(user)) throw new HostError("Invalid SSH username.");
            }
            if (host.Length == 0 || host.StartsWith("-", StringComparison.Ordinal) ||
                host.StartsWith(".", StringComparison.Ordinal) || host.EndsWith(".", StringComparison.Ordinal))
                throw new HostError("Invalid SSH target.");
            if (host.StartsWith("[", StringComparison.Ordinal) && host.EndsWith("]", StringComparison.Ordinal))
            {
                var literal = host.Substring(1, host.Length - 2);
                if (!Ipv6LiteralPattern.IsMatch(literal) || !IPAddress.TryParse(literal, out var v6) || v6.AddressFamily != AddressFamily.InterNetworkV6)
                    throw new HostError("Invalid SSH IPv6 host.");
                host = literal;
            }
            else if (host.IndexOf(':') >= 0)
            {
                if (!Ipv6LiteralPattern.IsMatch(host) || !IPAddress.TryParse(host, out var v6) || v6.AddressFamily != AddressFamily.InterNetworkV6)
                    throw new HostError("Invalid SSH IPv6 host.");
            }
            else if (!HostPattern.IsMatch(host))
            {
                throw new HostError("Invalid SSH target.");
            }
            if (sshPort.HasValue && (sshPort.Value < 1 || sshPort.Value > 65535))
                throw new HostError("Invalid SSH port.");
            if (remotePort < 1 || remotePort > 65535)
                throw new HostError("Invalid remote port.");
            return user != null ? user + "@" + host : host;
        }

        public static void ValidateTarget(string target, int? sshPort, int remotePort) => NormalizeTarget(target, sshPort, remotePort);

        /// Exact OpenSSH argv list (no shell, BatchMode=yes, ExitOnForwardFailure=yes, loopback-only -L, -- target).
        public static List<string> BuildArguments(string target, int? sshPort, int localPort, int remotePort)
        {
            target = NormalizeTarget(target, sshPort, remotePort);
            if (localPort < 1 || localPort > 65535) throw new HostError("Invalid local port.");
            var args = new List<string>
            {
                "-N", "-T",
                "-o", "BatchMode=yes",
                "-o", "ExitOnForwardFailure=yes",
                "-o", "ConnectTimeout=8",
                "-o", "ServerAliveInterval=15",
                "-o", "ServerAliveCountMax=3",
            };
            if (sshPort.HasValue)
            {
                args.Add("-p");
                args.Add(sshPort.Value.ToString());
            }
            args.Add("-L");
            args.Add("127.0.0.1:" + localPort + ":127.0.0.1:" + remotePort);
            args.Add("--");
            args.Add(target);
            return args;
        }

        public static string FindSshExecutable()
        {
            if (RuntimeInformation.IsOSPlatform(OSPlatform.Windows))
            {
                var system32 = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "OpenSSH", "ssh.exe");
                if (File.Exists(system32)) return system32;
                var sysRoot = Environment.GetEnvironmentVariable("SystemRoot");
                if (!string.IsNullOrEmpty(sysRoot))
                {
                    var sysnative = Path.Combine(sysRoot, "Sysnative", "OpenSSH", "ssh.exe");
                    if (File.Exists(sysnative)) return sysnative;
                }
                var pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
                foreach (var dir in pathEnv.Split(Path.PathSeparator))
                {
                    if (string.IsNullOrWhiteSpace(dir)) continue;
                    try
                    {
                        var candidate = Path.Combine(dir.Trim(), "ssh.exe");
                        if (File.Exists(candidate)) return candidate;
                    }
                    catch (Exception) { }
                }
                throw new HostError("OpenSSH (ssh.exe) was not found. Install the Windows OpenSSH Client feature.");
            }
            foreach (var candidate in new[] { "/usr/bin/ssh", "/usr/local/bin/ssh" })
                if (File.Exists(candidate)) return candidate;
            throw new HostError("OpenSSH (ssh) was not found on this computer.");
        }

        static int AllocateLoopbackPort()
        {
            var l = new TcpListener(IPAddress.Loopback, 0);
            l.Start();
            try { return ((IPEndPoint)l.LocalEndpoint).Port; }
            finally { l.Stop(); }
        }

        static void DrainStream(Stream stream, StderrCapture capture)
        {
            _ = Task.Run(() =>
            {
                var buf = new byte[1024];
                int captured = 0;
                try
                {
                    int n;
                    while ((n = stream.Read(buf, 0, buf.Length)) > 0)
                    {
                        if (capture != null && captured < 4096)
                        {
                            int take = Math.Min(n, 4096 - captured);
                            captured += take;
                            capture.Append(Encoding.UTF8.GetString(buf, 0, take));
                        }
                    }
                }
                catch (Exception) { }
            });
        }

        /// Starts an OpenSSH tunnel to target, waits up to 12s for 127.0.0.1:<localPort> to accept a WebSocket
        /// upgrade, and returns {Socket, LocalPort}. Call Run(id) after replying to the page.
        public async Task<SshConnectResult> Connect(string target, int? sshPort, int remotePort, Action<Dictionary<string, object>> events)
        {
            target = NormalizeTarget(target, sshPort, remotePort);
            var sshExe = FindSshExecutable();
            int gen = pool.Reserve();
            bool reserved = true;
            Process child = null;
            ClientWebSocket socket = null;
            try
            {
                string lastError = "SSH tunnel timed out connecting to " + target + ".";
                for (int attempt = 0; attempt < 3; attempt++)
                {
                    pool.EnsureCurrent(gen);
                    int localPort = AllocateLoopbackPort();
                    var args = BuildArguments(target, sshPort, localPort, remotePort);
                    var info = new ProcessStartInfo(sshExe)
                    {
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardInput = true,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true,
                        Arguments = string.Join(" ", args.Select(ExternalTools.Quote)),
                    };
                    var stderr = new StderrCapture();
                    child = new Process { StartInfo = info, EnableRaisingEvents = true };
                    try { child.Start(); }
                    catch (Exception e) { throw new HostError("Could not start ssh.exe: " + e.Message); }
                    RegisterChild(child);
                    try { child.StandardInput.Close(); } catch (Exception) { }
                    DrainStream(child.StandardOutput.BaseStream, null);
                    DrainStream(child.StandardError.BaseStream, stderr);

                    var wsUri = new Uri("ws://127.0.0.1:" + localPort + "/");
                    var deadline = DateTime.UtcNow.AddSeconds(12);
                    bool retryPort = false;
                    while (DateTime.UtcNow < deadline)
                    {
                        pool.EnsureCurrent(gen);
                        if (child.HasExited)
                        {
                            var detail = stderr.FirstLine();
                            if (attempt < 2 && detail.IndexOf("Address already in use", StringComparison.OrdinalIgnoreCase) >= 0)
                            {
                                retryPort = true;
                                break;
                            }
                            lastError = detail.Length > 0 ? "SSH tunnel failed: " + detail : "SSH tunnel closed before connecting (exit " + child.ExitCode + ").";
                            throw new HostError(lastError);
                        }
                        var remaining = deadline - DateTime.UtcNow;
                        if (remaining <= TimeSpan.Zero) break;
                        var candidate = new ClientWebSocket();
                        try
                        {
                            using (var stepCts = new CancellationTokenSource(TimeSpan.FromMilliseconds(Math.Min(2500, remaining.TotalMilliseconds))))
                                await candidate.ConnectAsync(wsUri, stepCts.Token).ConfigureAwait(false);
                            socket = candidate;
                            candidate = null;
                            break;
                        }
                        catch (Exception)
                        {
                            try { candidate.Abort(); } catch (Exception) { }
                            try { candidate.Dispose(); } catch (Exception) { }
                        }
                        await Task.Delay(50).ConfigureAwait(false);
                    }
                    if (socket != null)
                    {
                        var ownedChild = child;
                        Action killOwned = () => _ = Task.Run(() => UnregisterAndKillChild(ownedChild));
                        reserved = false;
                        var id = pool.Commit(gen, socket, events, onClose: killOwned, closeReason: stderr.FirstLine);
                        child = null;    // ownership transferred to pool
                        socket = null;
                        ownedChild.Exited += (_, __) => pool.Close(id, true);
                        if (ownedChild.HasExited) pool.Close(id, true);
                        return new SshConnectResult { Socket = id, LocalPort = localPort };
                    }
                    UnregisterAndKillChild(child);
                    child = null;
                    if (!retryPort)
                    {
                        var detail = stderr.FirstLine();
                        throw new HostError(detail.Length > 0 ? "SSH tunnel failed: " + detail : lastError);
                    }
                }
                throw new HostError(lastError);
            }
            finally
            {
                if (reserved) pool.ReleaseReservation();
                if (socket != null)
                {
                    try { socket.Abort(); } catch (Exception) { }
                    try { socket.Dispose(); } catch (Exception) { }
                }
                if (child != null) UnregisterAndKillChild(child);
            }
        }

        public void Run(int id) => pool.Run(id, emitOpen: true);
        public bool Send(int id, string data, bool binary = false) => pool.Send(id, data, binary);
        public void Close(int id, bool tell = true) => pool.Close(id, tell);
        public void CloseAll() => pool.CloseAll();
        public int Count => pool.Count;

        /// Windows Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: guarantees ssh.exe children die
        /// immediately if the Waffle process exits or crashes.
        sealed class WinJobObject
        {
            const int JobObjectExtendedLimitInformation = 9;
            const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

            [StructLayout(LayoutKind.Sequential)]
            struct JOBOBJECT_BASIC_LIMIT_INFORMATION
            {
                public long PerProcessUserTimeLimit;
                public long PerJobUserTimeLimit;
                public uint LimitFlags;
                public UIntPtr MinimumWorkingSetSize;
                public UIntPtr MaximumWorkingSetSize;
                public uint ActiveProcessLimit;
                public UIntPtr Affinity;
                public uint PriorityClass;
                public uint SchedulingClass;
            }

            [StructLayout(LayoutKind.Sequential)]
            struct IO_COUNTERS
            {
                public ulong ReadOperationCount;
                public ulong WriteOperationCount;
                public ulong OtherOperationCount;
                public ulong ReadTransferCount;
                public ulong WriteTransferCount;
                public ulong OtherTransferCount;
            }

            [StructLayout(LayoutKind.Sequential)]
            struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
            {
                public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
                public IO_COUNTERS IoInfo;
                public UIntPtr ProcessMemoryLimit;
                public UIntPtr JobMemoryLimit;
                public UIntPtr PeakProcessMemoryUsed;
                public UIntPtr PeakJobMemoryUsed;
            }

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

            [DllImport("kernel32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);

            [DllImport("kernel32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

            [DllImport("kernel32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            static extern bool CloseHandle(IntPtr hObject);

            readonly IntPtr handle;

            WinJobObject(IntPtr handle) { this.handle = handle; }

            public static WinJobObject CreateKillOnClose()
            {
                var h = CreateJobObjectW(IntPtr.Zero, null);
                if (h == IntPtr.Zero) return null;
                var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION
                {
                    BasicLimitInformation = new JOBOBJECT_BASIC_LIMIT_INFORMATION { LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE }
                };
                if (!SetInformationJobObject(h, JobObjectExtendedLimitInformation, ref info, (uint)Marshal.SizeOf<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>()))
                {
                    CloseHandle(h);
                    return null;
                }
                return new WinJobObject(h);
            }

            public void Assign(Process p)
            {
                if (handle != IntPtr.Zero && p != null && !p.HasExited)
                    AssignProcessToJobObject(handle, p.Handle);
            }
        }
    }
}
