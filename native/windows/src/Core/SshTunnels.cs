// Managed OpenSSH local port-forwarding tunnels (ssh://[user@]host[:sshPort][/remotePort]) for
// Waffle collaboration. Spawns Windows built-in OpenSSH (ssh.exe) directly with UseShellExecute=false,
// strict target validation, ephemeral 127.0.0.1 port forwarding, a Windows Job Object with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (src/Win/Native.cs) so children are reaped even on crash, and a
// local ClientWebSocket forwarding both text (op=0x1) and binary (op=0x2) frames through BridgeSocketPool.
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
    public sealed class SshConnectResult
    {
        public int Socket;
        public int LocalPort;
    }

    public sealed class SshTunnels
    {
        public const int MaxTunnels = 4;
        public const int DefaultRemotePort = LanRelay.DefaultPort;
        public static int MaxMessage = 4 << 20, MaxQueued = 32 << 20;

        static readonly Regex UserPattern = new Regex(@"\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z", RegexOptions.CultureInvariant);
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
            sharedJob?.Assign(p);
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
            else if (!LanSockets.IsValidHostName(host, allowUnderscore: true))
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
                foreach (var rawDir in pathEnv.Split(Path.PathSeparator))
                {
                    var dir = rawDir.Trim().Trim('"').Trim();
                    if (dir.Length == 0 || !Path.IsPathRooted(dir)) continue;
                    // Reject drive-relative "\foo" while permitting "C:\..." and "\\server\share".
                    if (dir[0] == '\\' && (dir.Length < 2 || dir[1] != '\\')) continue;
                    try
                    {
                        var candidate = Path.Combine(dir, "ssh.exe");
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

        static Task DrainStream(Stream stream, StderrCapture capture) =>
            Task.Run(() =>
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

        static async Task<bool> ProbeLoopbackAsync(int port, TimeSpan timeout, CancellationToken ct)
        {
            using (var probe = new TcpClient(AddressFamily.InterNetwork))
            using (var stepCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                stepCts.CancelAfter(timeout);
                using (stepCts.Token.Register(() => { try { probe.Close(); } catch (Exception) { } }))
                {
                    try
                    {
                        await probe.ConnectAsync(IPAddress.Loopback, port).ConfigureAwait(false);
                        return true;
                    }
                    catch (Exception)
                    {
                        if (ct.IsCancellationRequested) throw new OperationCanceledException(ct);
                        return false;
                    }
                }
            }
        }

        static async Task<string> ReadStderrAfterExit(Task stderrTask, StderrCapture stderr, int timeoutMs = 250)
        {
            try { await Task.WhenAny(stderrTask, Task.Delay(timeoutMs)).ConfigureAwait(false); }
            catch (Exception) { }
            return stderr.FirstLine();
        }

        /// Starts an OpenSSH tunnel to target, waits up to 12s for 127.0.0.1:<localPort> to listen (phase 1)
        /// and accept a single WebSocket upgrade (phase 2), and returns {Socket, LocalPort}. Call Run(id) after
        /// replying to the page.
        public async Task<SshConnectResult> Connect(string target, int? sshPort, int remotePort, Action<Dictionary<string, object>> events)
        {
            target = NormalizeTarget(target, sshPort, remotePort);
            var sshExe = FindSshExecutable();
            int boundLocalPort = 0;

            var id = await pool.ConnectAsync(async ct =>
            {
                Process child = null;
                ClientWebSocket socket = null;
                try
                {
                    string lastError = "SSH tunnel timed out connecting to " + target + ".";
                    for (int attempt = 0; attempt < 3; attempt++)
                    {
                        ct.ThrowIfCancellationRequested();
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
                        _ = DrainStream(child.StandardOutput.BaseStream, null);
                        var stderrTask = DrainStream(child.StandardError.BaseStream, stderr);

                        var deadline = DateTime.UtcNow.AddSeconds(12);
                        bool retryPort = false;
                        bool listening = false;

                        // Phase 1: poll local TCP listen readiness without opening forwarded SSH channels.
                        while (DateTime.UtcNow < deadline)
                        {
                            ct.ThrowIfCancellationRequested();
                            if (child.HasExited)
                            {
                                var detail = await ReadStderrAfterExit(stderrTask, stderr).ConfigureAwait(false);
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
                            var stepTimeout = TimeSpan.FromMilliseconds(Math.Min(500, remaining.TotalMilliseconds));
                            if (await ProbeLoopbackAsync(localPort, stepTimeout, ct).ConfigureAwait(false))
                            {
                                listening = true;
                                break;
                            }
                            await Task.Delay(50, ct).ConfigureAwait(false);
                        }

                        // Phase 2: single ClientWebSocket.ConnectAsync bounded by the remaining 12s deadline.
                        if (listening)
                        {
                            var remaining = deadline - DateTime.UtcNow;
                            if (remaining > TimeSpan.Zero)
                            {
                                var wsUri = new Uri("ws://127.0.0.1:" + localPort + "/");
                                var candidate = new ClientWebSocket();
                                try
                                {
                                    using (var wsCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                                    {
                                        wsCts.CancelAfter(remaining);
                                        await candidate.ConnectAsync(wsUri, wsCts.Token).ConfigureAwait(false);
                                    }
                                    socket = candidate;
                                    candidate = null;
                                }
                                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                                {
                                    throw;
                                }
                                catch (Exception)
                                {
                                    if (child.HasExited)
                                    {
                                        var detail = await ReadStderrAfterExit(stderrTask, stderr).ConfigureAwait(false);
                                        if (attempt < 2 && detail.IndexOf("Address already in use", StringComparison.OrdinalIgnoreCase) >= 0)
                                            retryPort = true;
                                        else
                                            lastError = detail.Length > 0 ? "SSH tunnel failed: " + detail : "SSH tunnel closed before connecting (exit " + child.ExitCode + ").";
                                    }
                                    else
                                    {
                                        lastError = "No Waffle session answered through SSH tunnel to " + target + ".";
                                    }
                                }
                                finally
                                {
                                    if (candidate != null)
                                    {
                                        try { candidate.Abort(); } catch (Exception) { }
                                        try { candidate.Dispose(); } catch (Exception) { }
                                    }
                                }
                            }
                        }

                        if (socket != null)
                        {
                            boundLocalPort = localPort;
                            var ownedChild = child;
                            var ownedSocket = socket;
                            int killed = 0;
                            Action killOwned = () =>
                            {
                                if (Interlocked.Exchange(ref killed, 1) == 0)
                                    _ = Task.Run(() => UnregisterAndKillChild(ownedChild));
                            };
                            Func<Task<string>> closeReasonAsync = async () =>
                            {
                                try
                                {
                                    if (!ownedChild.HasExited)
                                        await Task.Delay(50).ConfigureAwait(false);
                                    if (ownedChild.HasExited)
                                        return await ReadStderrAfterExit(stderrTask, stderr, 200).ConfigureAwait(false);
                                }
                                catch (ObjectDisposedException) { return await ReadStderrAfterExit(stderrTask, stderr, 200).ConfigureAwait(false); }
                                catch (InvalidOperationException) { return await ReadStderrAfterExit(stderrTask, stderr, 200).ConfigureAwait(false); }
                                return stderr.FirstLine();
                            };
                            child = null;    // ownership transferred to DialedSocket
                            socket = null;
                            return new BridgeSocketPool.DialedSocket
                            {
                                Socket = ownedSocket,
                                OnClose = killOwned,
                                CloseReason = stderr.FirstLine,
                                CloseReasonAsync = closeReasonAsync,
                                OnCommitted = sockId =>
                                {
                                    int exitHandled = 0;
                                    Action handleExit = () =>
                                    {
                                        if (Interlocked.Exchange(ref exitHandled, 1) != 0) return;
                                        _ = Task.Run(async () =>
                                        {
                                            var detail = await ReadStderrAfterExit(stderrTask, stderr, 200).ConfigureAwait(false);
                                            pool.Close(sockId, tell: true, code: 1006, reason: detail, emitError: !string.IsNullOrEmpty(detail));
                                        });
                                    };
                                    try
                                    {
                                        ownedChild.Exited += (_, __) => handleExit();
                                        if (ownedChild.HasExited) handleExit();
                                    }
                                    catch (ObjectDisposedException) { handleExit(); }
                                    catch (InvalidOperationException) { handleExit(); }
                                },
                            };
                        }

                        UnregisterAndKillChild(child);
                        child = null;
                        if (!retryPort)
                        {
                            var detail = await ReadStderrAfterExit(stderrTask, stderr).ConfigureAwait(false);
                            throw new HostError(detail.Length > 0 ? "SSH tunnel failed: " + detail : lastError);
                        }
                    }
                    throw new HostError(lastError);
                }
                finally
                {
                    if (socket != null)
                    {
                        try { socket.Abort(); } catch (Exception) { }
                        try { socket.Dispose(); } catch (Exception) { }
                    }
                    if (child != null) UnregisterAndKillChild(child);
                }
            }, events).ConfigureAwait(false);

            return new SshConnectResult { Socket = id, LocalPort = boundLocalPort };
        }

        public void Run(int id) => pool.Run(id, emitOpen: true);
        public bool Send(int id, string data, bool binary = false) => pool.Send(id, data, binary);
        public void Close(int id, bool tell = true) => pool.Close(id, tell);
        public void CloseAll() => pool.CloseAll();
        public int Count => pool.Count;
    }
}
