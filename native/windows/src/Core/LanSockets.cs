// WebSockets to this computer, the local network, and Tailscale, opened by the host for the page
// (native/bridge.js lanSocket). WebView2 serves the editor from https://app.waffle.example, and a
// secure page cannot open ws:// to loopback or a private/Tailscale address itself (mixed content;
// local network access checks). BridgeSocketPool is shared with SshTunnels.cs.
// Supports both UTF-8 text frames (op=0x1) and binary frames (op=0x2, base64-encoded across the bridge).
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Waffle.Windows
{
    /// Shared WebSocket pump for LanSockets and SshTunnels: slot reservation before dialing,
    /// cancellable generation CTS, deferred close tombstones before Run(id), text + binary framing,
    /// backpressure caps, and Interlocked refcounted disposal of ClientWebSocket/CTS/SemaphoreSlim.
    sealed class BridgeSocketPool
    {
        public sealed class DialedSocket
        {
            public ClientWebSocket Socket;
            public Action OnClose;
            public Func<string> CloseReason;
            public Func<Task<string>> CloseReasonAsync;
            public Action<int> OnCommitted;
        }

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
            public Func<Task<string>> CloseReasonAsync;
            public readonly Queue<OutFrame> Out = new Queue<OutFrame>();
            public long Queued;
            public readonly SemaphoreSlim Wake = new SemaphoreSlim(0);
            public readonly CancellationTokenSource Stop = new CancellationTokenSource();
            public bool Closed, Started, PendingCloseEvent, PendingEmitError;
            public int? PendingCloseCode;
            public string PendingCloseReason;
            public int ActiveTasks;
            int disposed;

            public void DisposeHandles()
            {
                if (Interlocked.Exchange(ref disposed, 1) != 0) return;
                try { Socket?.Dispose(); } catch (Exception) { }
                try { Stop.Dispose(); } catch (Exception) { }
                try { Wake.Dispose(); } catch (Exception) { }
            }
        }

        readonly string eventType, tooManyError;
        readonly int maxSockets;
        readonly Func<int> maxMessage, maxQueued;
        readonly object gate = new object();
        readonly Dictionary<int, Conn> open = new Dictionary<int, Conn>();
        readonly List<CancellationTokenSource> retiredCts = new List<CancellationTokenSource>();
        CancellationTokenSource generationCts = new CancellationTokenSource();
        int next, connecting, generation;

        public BridgeSocketPool(string eventType, int maxSockets, string tooManyError, Func<int> maxMessage, Func<int> maxQueued)
        {
            this.eventType = eventType;
            this.maxSockets = maxSockets;
            this.tooManyError = tooManyError;
            this.maxMessage = maxMessage;
            this.maxQueued = maxQueued;
        }

        public int Count { get { lock (gate) return open.Values.Count(c => !c.Closed); } }

        static void DrainRetiredCts(List<CancellationTokenSource> toDispose)
        {
            if (toDispose == null) return;
            foreach (var cts in toDispose) try { cts.Dispose(); } catch (Exception) { }
        }

        /// Reserves a socket slot, invokes dial with a generation-linked CancellationToken, commits
        /// ownership on success, and cleans up reservation + socket + OnClose on failure or CloseAll().
        public async Task<int> ConnectAsync(Func<CancellationToken, Task<DialedSocket>> dial, Action<Dictionary<string, object>> events)
        {
            int gen;
            CancellationToken genToken;
            lock (gate)
            {
                if (open.Count + connecting >= maxSockets) throw new HostError(tooManyError);
                connecting++;
                gen = generation;
                genToken = generationCts.Token;
            }
            bool reserved = true;
            DialedSocket dialed = null;
            Action<int> onCommitted = null;
            List<CancellationTokenSource> toDispose = null;
            try
            {
                dialed = await dial(genToken).ConfigureAwait(false);
                int id;
                lock (gate)
                {
                    connecting--;
                    reserved = false;
                    if (connecting == 0 && retiredCts.Count > 0) { toDispose = new List<CancellationTokenSource>(retiredCts); retiredCts.Clear(); }
                    if (gen != generation) throw new OperationCanceledException();
                    id = ++next;
                    open[id] = new Conn
                    {
                        Socket = dialed.Socket,
                        Events = events,
                        OnClose = dialed.OnClose,
                        CloseReason = dialed.CloseReason,
                        CloseReasonAsync = dialed.CloseReasonAsync,
                    };
                    onCommitted = dialed.OnCommitted;
                    dialed = null;   // ownership transferred to pool
                }
                onCommitted?.Invoke(id);
                return id;
            }
            finally
            {
                if (reserved)
                {
                    lock (gate)
                    {
                        if (connecting > 0) connecting--;
                        if (connecting == 0 && retiredCts.Count > 0) { toDispose = new List<CancellationTokenSource>(retiredCts); retiredCts.Clear(); }
                    }
                }
                DrainRetiredCts(toDispose);
                if (dialed != null)
                {
                    try { dialed.Socket?.Abort(); } catch (Exception) { }
                    try { dialed.Socket?.Dispose(); } catch (Exception) { }
                    try { dialed.OnClose?.Invoke(); } catch (Exception) { }
                }
            }
        }

        public void Run(int id, bool emitOpen = false)
        {
            Conn c;
            bool deferredClose = false, pendingEmitError = false;
            int? pendingCode = null;
            string pendingReason = null;
            lock (gate)
            {
                if (!open.TryGetValue(id, out c) || c.Started) return;
                if (c.Closed)
                {
                    open.Remove(id);
                    deferredClose = c.PendingCloseEvent;
                    pendingCode = c.PendingCloseCode;
                    pendingReason = c.PendingCloseReason;
                    pendingEmitError = c.PendingEmitError;
                    c.PendingCloseEvent = false;
                }
                else
                {
                    c.Started = true;
                    Interlocked.Exchange(ref c.ActiveTasks, 2);
                }
            }
            if (deferredClose)
            {
                EmitClose(id, c, pendingCode, pendingReason, pendingEmitError);
                return;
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
                catch (FormatException)
                {
                    Close(id, tell: true, code: 1002, reason: "Invalid binary frame encoding.", emitError: true);
                    return false;
                }
                if (bytes.Length > msgLimit)
                {
                    Close(id, tell: true, code: 1009, reason: "WebSocket message exceeded limit.", emitError: true);
                    return false;
                }
                drainBytes = bytes.Length;
            }
            else
            {
                if (Encoding.UTF8.GetByteCount(data) > msgLimit)
                {
                    Close(id, tell: true, code: 1009, reason: "WebSocket message exceeded limit.", emitError: true);
                    return false;
                }
                bytes = Encoding.UTF8.GetBytes(data);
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
            if (over)
            {
                Close(id, tell: true, code: 1013, reason: "WebSocket write queue overflow.", emitError: true);
                return false;
            }
            try { c.Wake.Release(); } catch (Exception) { }
            return true;
        }

        public void Close(int id, bool tell = true, int? code = null, string reason = null, bool emitError = false)
        {
            Conn c;
            bool emitNow = false;
            lock (gate)
            {
                if (!open.TryGetValue(id, out c)) return;
                if (c.Closed)
                {
                    // Drop any deferred tombstone when closing silently (e.g. CloseAll on reload).
                    if (!tell) { open.Remove(id); c.PendingCloseEvent = false; }
                    return;
                }
                c.Closed = true;
                if (!c.Started)
                {
                    // Defer 'close' until Run(id) so the page receives the connect reply first (no zombie socket).
                    if (tell)
                    {
                        c.PendingCloseEvent = true;
                        c.PendingCloseCode = code;
                        c.PendingCloseReason = reason;
                        c.PendingEmitError = emitError;
                    }
                    else open.Remove(id);
                }
                else
                {
                    open.Remove(id);
                    emitNow = tell;
                }
                Interlocked.Increment(ref c.ActiveTasks);
            }
            try { c.Stop.Cancel(); } catch (Exception) { }
            try { c.Socket?.Abort(); } catch (Exception) { }
            try { c.Wake.Release(); } catch (Exception) { }
            try { c.OnClose?.Invoke(); } catch (Exception) { }
            TaskFinished(c);
            if (emitNow) EmitClose(id, c, code, reason, emitError);
        }

        public void CloseAll()
        {
            CancellationTokenSource oldCts;
            List<int> ids;
            bool disposeOld;
            lock (gate)
            {
                generation++;
                oldCts = generationCts;
                generationCts = new CancellationTokenSource();
                disposeOld = connecting == 0;
                if (!disposeOld) retiredCts.Add(oldCts);
                ids = open.Keys.ToList();
            }
            try { oldCts.Cancel(); } catch (Exception) { }
            if (disposeOld) try { oldCts.Dispose(); } catch (Exception) { }
            foreach (var id in ids) Close(id, false);
        }

        Dictionary<string, object> Event(int id, string kind) =>
            new Dictionary<string, object> { { "type", eventType }, { "socket", id }, { "event", kind } };

        void EmitClose(int id, Conn c, int? code = null, string reason = null, bool emitError = false)
        {
            string finalReason = reason;
            if (string.IsNullOrEmpty(finalReason) && (!code.HasValue || code.Value == 1006))
            {
                try { finalReason = c.CloseReason?.Invoke(); } catch (Exception) { }
            }
            if (emitError)
            {
                var msg = !string.IsNullOrEmpty(finalReason) ? finalReason : "The connection failed.";
                var err = Event(id, "error");
                err["message"] = msg;
                err["error"] = msg;
                c.Events?.Invoke(err);
            }
            var ev = Event(id, "close");
            if (code.HasValue) ev["code"] = code.Value;
            if (!string.IsNullOrEmpty(finalReason)) ev["reason"] = finalReason;
            c.Events?.Invoke(ev);
        }

        static async Task<string> ResolveAbnormalReasonAsync(Conn c, string fallback)
        {
            if (c.CloseReasonAsync != null && !c.Closed)
            {
                try
                {
                    var detail = await c.CloseReasonAsync().ConfigureAwait(false);
                    if (!string.IsNullOrEmpty(detail)) return detail;
                }
                catch (Exception) { }
            }
            return fallback;
        }

        void TaskFinished(Conn c)
        {
            if (Interlocked.Decrement(ref c.ActiveTasks) == 0) c.DisposeHandles();
        }

        async Task Read(int id, Conn c)
        {
            var buffer = new byte[64 * 1024];
            var message = new MemoryStream();
            WebSocketMessageType? currentType = null;
            int? closeCode = null;
            string closeReason = null;
            bool emitError = false;
            try
            {
                while (true)
                {
                    var r = await c.Socket.ReceiveAsync(new ArraySegment<byte>(buffer), c.Stop.Token).ConfigureAwait(false);
                    if (r.MessageType == WebSocketMessageType.Close)
                    {
                        closeCode = r.CloseStatus.HasValue ? (int)r.CloseStatus.Value : 1000;
                        closeReason = r.CloseStatusDescription;
                        break;
                    }
                    if (r.MessageType != WebSocketMessageType.Text && r.MessageType != WebSocketMessageType.Binary)
                    {
                        closeCode = 1002;
                        closeReason = "Invalid WebSocket frame.";
                        emitError = true;
                        break;
                    }
                    if (currentType == null) currentType = r.MessageType;
                    else if (currentType != r.MessageType)
                    {
                        closeCode = 1002;
                        closeReason = "Invalid WebSocket frame.";
                        emitError = true;
                        break;
                    }
                    message.Write(buffer, 0, r.Count);
                    if (message.Length > maxMessage())
                    {
                        closeCode = 1009;
                        closeReason = "WebSocket message exceeded limit.";
                        emitError = true;
                        break;
                    }
                    if (!r.EndOfMessage) continue;
                    var kind = currentType.Value;
                    var length = (int)message.Length;
                    var raw = message.GetBuffer();
                    currentType = null;
                    lock (gate) if (c.Closed) return;
                    var e = Event(id, "message");
                    if (kind == WebSocketMessageType.Binary)
                    {
                        e["data"] = Convert.ToBase64String(raw, 0, length);
                        e["binary"] = true;
                    }
                    else
                    {
                        e["data"] = Encoding.UTF8.GetString(raw, 0, length);
                    }
                    message.SetLength(0);
                    c.Events?.Invoke(e);
                }
            }
            catch (OperationCanceledException) when (c.Stop.IsCancellationRequested)
            {
            }
            catch (Exception ex)
            {
                closeCode = 1006;
                emitError = true;
                closeReason = await ResolveAbnormalReasonAsync(c, ex.Message).ConfigureAwait(false);
            }
            finally
            {
                Close(id, tell: true, code: closeCode, reason: closeReason, emitError: emitError);
                TaskFinished(c);
            }
        }

        async Task Write(int id, Conn c)
        {
            int? closeCode = null;
            string closeReason = null;
            bool emitError = false;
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
            catch (OperationCanceledException) when (c.Stop.IsCancellationRequested)
            {
            }
            catch (Exception ex)
            {
                closeCode = 1006;
                emitError = true;
                closeReason = await ResolveAbnormalReasonAsync(c, ex.Message).ConfigureAwait(false);
            }
            finally
            {
                Close(id, tell: true, code: closeCode, reason: closeReason, emitError: emitError);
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

        static bool IsAsciiAlnum(char c) =>
            (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');

        /// Shared hostname validator for LanSockets (.local / .ts.net) and SshTunnels (allows '_' for ~/.ssh/config aliases).
        internal static bool IsValidHostName(string host, bool allowUnderscore)
        {
            if (string.IsNullOrEmpty(host) || host.Length > 253 || host.IndexOf("..", StringComparison.Ordinal) >= 0) return false;
            if (!IsAsciiAlnum(host[0]) || !IsAsciiAlnum(host[host.Length - 1])) return false;
            for (int i = 1; i < host.Length - 1; i++)
            {
                char c = host[i];
                bool ok = IsAsciiAlnum(c) || c == '.' || c == '-' || (allowUnderscore && c == '_');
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
            if ((!isLocal && !isTs) || !IsValidHostName(host, allowUnderscore: false)) throw new HostError(refused);
            return isTs ? (Func<IPAddress, bool>)LanNetworks.TailscaleIp : a => Allowed(a, includeTailscale);
        }

        /// The address to connect to: ws://<loopback, private, or Tailscale address>:<port>/, nothing else.
        /// Synchronous wrapper around TargetAsync (returns synchronously for literal IPs).
        public static Uri Target(string url, bool includeTailscale = true, IList<LanCidr> allowCidrs = null, IList<LanCidr> blockCidrs = null) =>
            TargetAsync(url, includeTailscale, allowCidrs, blockCidrs).GetAwaiter().GetResult();

        /// Async target validation & DNS resolution (off the UI thread for .local and *.ts.net).
        public static async Task<Uri> TargetAsync(string url, bool includeTailscale = true, IList<LanCidr> allowCidrs = null,
            IList<LanCidr> blockCidrs = null, CancellationToken ct = default)
        {
            var uri = ParseWsUri(url, out var host);
            if (!IPAddress.TryParse(host, out var ip))
            {
                var accept = HostPredicate(host, includeTailscale);
                using (var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                {
                    var resolve = Dns.GetHostAddressesAsync(host);
                    var delay = Task.Delay(5000, timeoutCts.Token);
                    var done = await Task.WhenAny(resolve, delay).ConfigureAwait(false);
                    if (done == resolve)
                    {
                        timeoutCts.Cancel();
                        try { ip = (await resolve.ConfigureAwait(false)).FirstOrDefault(accept); }
                        catch (Exception) { ip = null; }
                    }
                    else
                    {
                        _ = resolve.ContinueWith(t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
                        ct.ThrowIfCancellationRequested();
                        ip = null;
                    }
                }
                if (ip == null) throw new HostError("No Waffle session answered at " + host + ".");
            }
            return FormatTarget(ip, uri.Port, includeTailscale, allowCidrs, blockCidrs);
        }

        /// Connects (at most six seconds); the socket's id. Reserves a MaxSockets slot before awaiting DNS/TCP.
        public Task<int> Connect(string url, Action<Dictionary<string, object>> events,
            bool includeTailscale = true, IEnumerable<string> allowCidrs = null, IEnumerable<string> blockCidrs = null)
        {
            var allow = LanNetworks.ParseCidrs(allowCidrs);
            var block = LanNetworks.ParseCidrs(blockCidrs);
            return pool.ConnectAsync(async ct =>
            {
                var target = await TargetAsync(url, includeTailscale, allow, block, ct).ConfigureAwait(false);
                ct.ThrowIfCancellationRequested();
                var socket = new ClientWebSocket();
                try
                {
                    using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct))
                    {
                        timeout.CancelAfter(TimeSpan.FromSeconds(6));
                        await socket.ConnectAsync(target, timeout.Token).ConfigureAwait(false);
                    }
                    var connected = socket;
                    socket = null;
                    return new BridgeSocketPool.DialedSocket { Socket = connected };
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    throw;
                }
                catch (Exception)
                {
                    throw new HostError("No Waffle session answered at " + target.Authority + ".");
                }
                finally
                {
                    if (socket != null)
                    {
                        try { socket.Abort(); } catch (Exception) { }
                        try { socket.Dispose(); } catch (Exception) { }
                    }
                }
            }, events);
        }

        public void Run(int id) => pool.Run(id);
        public bool Send(int id, string data, bool binary = false) => pool.Send(id, data, binary);
        public void Close(int id, bool tell = true) => pool.Close(id, tell);
        public void CloseAll() => pool.CloseAll();
        public int Count => pool.Count;
    }
}
