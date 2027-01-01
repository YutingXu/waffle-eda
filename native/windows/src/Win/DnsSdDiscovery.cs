// DNS-SD for same-network sessions (LanRelay.cs) with what Windows 10 1903+ ships: dnsapi.dll's
// DnsServiceRegister, DnsServiceBrowse and DnsServiceResolve. It announces _waffle._tcp with the
// session's display name, the port and "v=2", under this computer's existing name, as Bonjour (macOS)
// and avahi (Linux) do. Any failure degrades: lanStart reports advertised: false, and Find Sessions
// says to type the host's address. Not testable off Windows; see docs/windows.md for the hand checks.
using System;
using System.Collections.Generic;
using System.Net;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

namespace Waffle.Windows
{
    sealed class DnsSdDiscovery : ILanDiscovery
    {
        const int DnsRequestPending = 9506, QueryRequestVersion1 = 1, DnsTypePtr = 12, DnsFreeRecordList = 1;
        const int CancelGraceMs = 2000;
        const string Domain = LanRelay.Service + ".local";

        [StructLayout(LayoutKind.Sequential)]
        struct ServiceInstance
        {
            public IntPtr InstanceName, HostName, Ip4Address, Ip6Address;
            public ushort Port, Priority, Weight;
            public uint PropertyCount;
            public IntPtr Keys, Values;
            public uint InterfaceIndex;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct RegisterRequest
        {
            public uint Version, InterfaceIndex;
            public IntPtr ServiceInstance, Callback, Context, Credentials;
            public int UnicastEnabled;
        }

        // DNS_SERVICE_BROWSE_REQUEST and DNS_SERVICE_RESOLVE_REQUEST share this layout (version 1).
        [StructLayout(LayoutKind.Sequential)]
        struct QueryRequest
        {
            public uint Version, InterfaceIndex;
            public IntPtr QueryName, Callback, Context;
        }

        [UnmanagedFunctionPointer(CallingConvention.Winapi)] delegate void InstanceCallback(uint status, IntPtr context, IntPtr instance);
        [UnmanagedFunctionPointer(CallingConvention.Winapi)] delegate void BrowseCallback(uint status, IntPtr context, IntPtr records);

        [DllImport("dnsapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        static extern IntPtr DnsServiceConstructInstance(string serviceName, string hostName, IntPtr ip4, IntPtr ip6, ushort port, ushort priority, ushort weight,
            uint propertiesCount, [MarshalAs(UnmanagedType.LPArray, ArraySubType = UnmanagedType.LPWStr)] string[] keys,
            [MarshalAs(UnmanagedType.LPArray, ArraySubType = UnmanagedType.LPWStr)] string[] values);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern void DnsServiceFreeInstance(IntPtr instance);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern int DnsServiceRegister(IntPtr request, IntPtr cancel);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern int DnsServiceDeRegister(IntPtr request, IntPtr cancel);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern int DnsServiceBrowse(IntPtr request, IntPtr cancel);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern int DnsServiceBrowseCancel(IntPtr cancel);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern int DnsServiceResolve(IntPtr request, IntPtr cancel);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern int DnsServiceResolveCancel(IntPtr cancel);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern void DnsFree(IntPtr data, int freeType);

        // Active delegates pinned only while dnsapi still holds a function pointer to them.
        static readonly HashSet<object> activePins = new HashSet<object>();
        readonly object gate = new object();
        IntPtr registration, instance;
        InstanceCallback activeRegisterCallback;

        static void Pin(object callback) { if (callback != null) lock (activePins) activePins.Add(callback); }
        static void Unpin(object callback) { if (callback != null) lock (activePins) activePins.Remove(callback); }

        static IntPtr Struct<T>(T value)
        {
            var memory = Marshal.AllocHGlobal(Marshal.SizeOf<T>());
            Marshal.StructureToPtr(value, memory, false);
            return memory;
        }

        static IntPtr Zeroed(int size)
        {
            var memory = Marshal.AllocHGlobal(size);
            for (int i = 0; i < size; i++) Marshal.WriteByte(memory, i, 0);
            return memory;
        }

        static void FreePtr(ref IntPtr ptr)
        {
            if (ptr != IntPtr.Zero) { Marshal.FreeHGlobal(ptr); ptr = IntPtr.Zero; }
        }

        sealed class DeregisterState
        {
            public readonly object Gate = new object();
            public readonly ManualResetEventSlim Finished = new ManualResetEventSlim();
            public IntPtr Request, Made;
            public InstanceCallback Done, RegisterCallback;
            public bool CallbackCompleted, TimedOut, Cleaned;

            public void CleanupLocked()
            {
                if (Cleaned) return;
                Cleaned = true;
                if (Made != IntPtr.Zero) { try { DnsServiceFreeInstance(Made); } catch (Exception) { } Made = IntPtr.Zero; }
                FreePtr(ref Request);
                Unpin(Done);
                Unpin(RegisterCallback);
                try { Finished.Dispose(); } catch (Exception) { }
            }
        }

        sealed class BrowseState
        {
            public readonly object Gate = new object();
            public IntPtr Query, Cancel, Request;
            public BrowseCallback Callback;
            public bool Cancelled, GraceElapsed, Cleaned;
            public int InFlight;

            public void CleanupLocked()
            {
                if (Cleaned) return;
                Cleaned = true;
                FreePtr(ref Request);
                FreePtr(ref Cancel);
                FreePtr(ref Query);
                Unpin(Callback);
            }
        }

        sealed class ResolveState
        {
            public readonly object Gate = new object();
            public readonly ManualResetEventSlim Resolved = new ManualResetEventSlim();
            public IntPtr QueryName, Cancel, Request;
            public InstanceCallback Callback;
            public bool Completed, CancelRequested, GraceElapsed, Cleaned;
            public int InFlight;

            public void CleanupLocked()
            {
                if (Cleaned) return;
                Cleaned = true;
                FreePtr(ref Request);
                FreePtr(ref Cancel);
                FreePtr(ref QueryName);
                Unpin(Callback);
                try { Resolved.Dispose(); } catch (Exception) { }
            }
        }

        public bool Advertise(string name, int port)
        {
            Withdraw();
            IntPtr made = IntPtr.Zero, request = IntPtr.Zero;
            InstanceCallback done = null;
            try
            {
                // A dot would end the instance label: the announced name uses a one-dot leader instead.
                var label = name.Replace('.', '․');
                made = DnsServiceConstructInstance(label + "." + Domain, Dns.GetHostName() + ".local", IntPtr.Zero, IntPtr.Zero,
                                                   (ushort)port, 0, 0, 1, new[] { "v" }, new[] { "2" });
                if (made == IntPtr.Zero) return false;
                done = (status, context, registered) =>
                {
                    try { if (registered != IntPtr.Zero && registered != made) DnsServiceFreeInstance(registered); } catch (Exception) { }
                    finally
                    {
                        lock (gate) if (activeRegisterCallback == done) activeRegisterCallback = null;
                        Unpin(done);
                    }
                };
                Pin(done);
                request = Struct(new RegisterRequest { Version = QueryRequestVersion1, ServiceInstance = made, Callback = Marshal.GetFunctionPointerForDelegate(done) });
                if (DnsServiceRegister(request, IntPtr.Zero) != DnsRequestPending)
                {
                    Unpin(done);
                    DnsServiceFreeInstance(made);
                    Marshal.FreeHGlobal(request);
                    return false;
                }
                lock (gate) { registration = request; instance = made; activeRegisterCallback = done; }
                return true;
            }
            catch (Exception e) when (e is DllNotFoundException || e is EntryPointNotFoundException)
            {
                // Before Windows 10 1903: no DNS-SD. Guests type the address.
                Unpin(done);
                if (made != IntPtr.Zero) try { DnsServiceFreeInstance(made); } catch (Exception) { }
                if (request != IntPtr.Zero) Marshal.FreeHGlobal(request);
                return false;
            }
        }

        public void Withdraw()
        {
            IntPtr request, made;
            InstanceCallback regCb;
            lock (gate)
            {
                request = registration; made = instance; regCb = activeRegisterCallback;
                registration = instance = IntPtr.Zero; activeRegisterCallback = null;
            }
            if (request == IntPtr.Zero) { Unpin(regCb); return; }
            var state = new DeregisterState { Request = request, Made = made, RegisterCallback = regCb };
            try
            {
                InstanceCallback done = (status, context, removed) =>
                {
                    try { if (removed != IntPtr.Zero && removed != made) DnsServiceFreeInstance(removed); } catch (Exception) { }
                    lock (state.Gate)
                    {
                        state.CallbackCompleted = true;
                        if (state.TimedOut) state.CleanupLocked();
                        else if (!state.Cleaned) try { state.Finished.Set(); } catch (Exception) { }
                    }
                };
                state.Done = done;
                Pin(done);
                var value = Marshal.PtrToStructure<RegisterRequest>(request);
                value.Callback = Marshal.GetFunctionPointerForDelegate(done);
                Marshal.StructureToPtr(value, request, false);
                var rc = DnsServiceDeRegister(request, IntPtr.Zero);
                if (rc != DnsRequestPending)
                {
                    lock (state.Gate) state.CleanupLocked();
                    return;
                }
                state.Finished.Wait(3000);
                lock (state.Gate)
                {
                    if (state.CallbackCompleted) state.CleanupLocked();
                    else state.TimedOut = true;   // deferred cleanup runs when dnsapi finishes invoking Done
                }
            }
            catch (Exception e) when (e is DllNotFoundException || e is EntryPointNotFoundException)
            {
                lock (state.Gate) state.CleanupLocked();
            }
        }

        /// Browses for 60% of the timeout, then resolves what it found. Every unmanaged allocation and
        /// callback delegate is freed once its operation completes or after CancelGraceMs post-cancel.
        public IList<LanFound> Browse(TimeSpan timeout)
        {
            var names = new List<string>();
            var browse = new BrowseState();
            BrowseCallback found = (status, context, records) =>
            {
                lock (browse.Gate)
                {
                    if (browse.Cleaned)
                    {
                        try { if (records != IntPtr.Zero) DnsFree(records, DnsFreeRecordList); } catch (Exception) { }
                        return;
                    }
                    browse.InFlight++;
                }
                try
                {
                    if (browse.Cancelled) return;
                    // DNS_RECORD: pNext, pName, wType, wDataLength, Flags, dwTtl, dwReserved, then Data (PTR: pNameHost).
                    for (var r = records; r != IntPtr.Zero; r = Marshal.ReadIntPtr(r))
                    {
                        if (Marshal.ReadInt16(r, 2 * IntPtr.Size) != DnsTypePtr) continue;
                        var target = Marshal.PtrToStringUni(Marshal.ReadIntPtr(r, 2 * IntPtr.Size + 16));
                        if (target == null || !target.EndsWith("." + Domain, StringComparison.OrdinalIgnoreCase)) continue;
                        lock (names) if (names.Count < 64 && !names.Contains(target)) names.Add(target);
                    }
                }
                catch (Exception) { }
                finally
                {
                    try { if (records != IntPtr.Zero) DnsFree(records, DnsFreeRecordList); } catch (Exception) { }
                    lock (browse.Gate)
                    {
                        browse.InFlight--;
                        if (browse.Cancelled && browse.GraceElapsed && browse.InFlight == 0) browse.CleanupLocked();
                    }
                }
            };
            browse.Callback = found;
            Pin(found);
            browse.Query = Marshal.StringToHGlobalUni(Domain);
            browse.Cancel = Zeroed(IntPtr.Size);
            browse.Request = Struct(new QueryRequest { Version = QueryRequestVersion1, QueryName = browse.Query, Callback = Marshal.GetFunctionPointerForDelegate(found) });
            var status = DnsServiceBrowse(browse.Request, browse.Cancel);
            if (status != DnsRequestPending)
            {
                lock (browse.Gate) browse.CleanupLocked();
                throw new InvalidOperationException("DnsServiceBrowse failed: " + status);
            }
            Thread.Sleep(TimeSpan.FromMilliseconds(timeout.TotalMilliseconds * 0.6));
            lock (browse.Gate) browse.Cancelled = true;
            DnsServiceBrowseCancel(browse.Cancel);
            _ = Task.Delay(CancelGraceMs).ContinueWith(_ =>
            {
                lock (browse.Gate)
                {
                    browse.GraceElapsed = true;
                    if (browse.InFlight == 0) browse.CleanupLocked();
                }
            });

            List<string> instances;
            lock (names) instances = new List<string>(names);
            var sessions = new List<LanFound>();
            var waits = new List<ResolveState>();
            foreach (var full in instances)
            {
                var label = full.Substring(0, full.Length - Domain.Length - 1);
                var rs = new ResolveState();
                InstanceCallback done = (s, c, result) =>
                {
                    lock (rs.Gate)
                    {
                        if (rs.Cleaned)
                        {
                            try { if (result != IntPtr.Zero) DnsServiceFreeInstance(result); } catch (Exception) { }
                            return;
                        }
                        rs.InFlight++;
                    }
                    try
                    {
                        if (result == IntPtr.Zero) return;
                        var info = Marshal.PtrToStructure<ServiceInstance>(result);
                        var addresses = new List<string>();
                        if (info.Ip4Address != IntPtr.Zero)
                        {
                            var b = new byte[4];
                            Marshal.Copy(info.Ip4Address, b, 0, 4);
                            addresses.Add(new IPAddress(b).ToString());
                        }
                        if (info.Ip6Address != IntPtr.Zero)
                        {
                            var b = new byte[16];
                            Marshal.Copy(info.Ip6Address, b, 0, 16);
                            addresses.Add(new IPAddress(b).ToString());
                        }
                        lock (sessions) foreach (var a in addresses) sessions.Add(new LanFound { Name = label.Replace('․', '.'), Address = a, Port = info.Port });
                        DnsServiceFreeInstance(result);
                    }
                    catch (Exception) { }
                    finally
                    {
                        lock (rs.Gate)
                        {
                            rs.InFlight--;
                            rs.Completed = true;
                            if (rs.CancelRequested && rs.InFlight == 0) rs.CleanupLocked();
                            else if (!rs.Cleaned) try { rs.Resolved.Set(); } catch (Exception) { }
                        }
                    }
                };
                rs.Callback = done;
                Pin(done);
                rs.QueryName = Marshal.StringToHGlobalUni(full);
                rs.Cancel = Zeroed(IntPtr.Size);
                rs.Request = Struct(new QueryRequest { Version = QueryRequestVersion1, QueryName = rs.QueryName, Callback = Marshal.GetFunctionPointerForDelegate(done) });
                if (DnsServiceResolve(rs.Request, rs.Cancel) == DnsRequestPending) waits.Add(rs);
                else lock (rs.Gate) rs.CleanupLocked();
            }
            var deadline = DateTime.UtcNow + TimeSpan.FromMilliseconds(timeout.TotalMilliseconds * 0.4);
            foreach (var w in waits)
            {
                var left = deadline - DateTime.UtcNow;
                bool doneInTime = left > TimeSpan.Zero && w.Resolved.Wait(left);
                bool needCancel = false;
                lock (w.Gate)
                {
                    if (doneInTime && w.Completed && w.InFlight == 0) w.CleanupLocked();
                    else if (!w.Cleaned) { w.CancelRequested = true; needCancel = true; }
                }
                if (needCancel)
                {
                    try { DnsServiceResolveCancel(w.Cancel); } catch (Exception) { }
                    var captured = w;
                    _ = Task.Delay(CancelGraceMs).ContinueWith(_ =>
                    {
                        lock (captured.Gate)
                        {
                            captured.GraceElapsed = true;
                            if (captured.InFlight == 0) captured.CleanupLocked();
                        }
                    });
                }
            }
            lock (sessions) return new List<LanFound>(sessions);
        }
    }
}
