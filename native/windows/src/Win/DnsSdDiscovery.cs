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
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern int DnsServiceRegisterCancel(IntPtr cancel);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern int DnsServiceDeRegister(IntPtr request, IntPtr cancel);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern int DnsServiceBrowse(IntPtr request, IntPtr cancel);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern int DnsServiceBrowseCancel(IntPtr cancel);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern int DnsServiceResolve(IntPtr request, IntPtr cancel);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern int DnsServiceResolveCancel(IntPtr cancel);
        [DllImport("dnsapi.dll", ExactSpelling = true)] static extern void DnsFree(IntPtr data, int freeType);

        // Active delegates pinned only while dnsapi still holds a function pointer to them.
        static readonly HashSet<object> activePins = new HashSet<object>();
        readonly object gate = new object();
        RegistrationState activeRegistration;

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

        /// Owns a single Advertise/Withdraw lifecycle with separate RegisterRequest structs for register
        /// and deregister, a register cancel handle, and pinned callbacks that stay alive until dnsapi
        /// finishes invoking them (or cancel + grace confirms no callback remains).
        sealed class RegistrationState
        {
            public readonly object Gate = new object();
            public IntPtr Instance, RegRequest, RegCancel, DeregRequest;
            public InstanceCallback RegCallback, DeregCallback;
            public ManualResetEventSlim DeregFinished;
            public bool RegCompleted, RegCancelInFlight, RegGraceElapsed;
            public bool Withdrawn, DeregStarted, DeregCompleted, DeregTimedOut, Cleaned;

            public void TryCleanupLocked()
            {
                bool regDone = (RegCompleted || RegGraceElapsed) && !RegCancelInFlight;
                if (regDone)
                {
                    FreePtr(ref RegRequest);
                    FreePtr(ref RegCancel);
                    Unpin(RegCallback);
                    RegCallback = null;
                }
                bool deregDone = Withdrawn && (!DeregStarted || DeregCompleted);
                if (deregDone)
                {
                    FreePtr(ref DeregRequest);
                    Unpin(DeregCallback);
                    DeregCallback = null;
                }
                if (Withdrawn && regDone && deregDone && !Cleaned)
                {
                    Cleaned = true;
                    if (Instance != IntPtr.Zero)
                    {
                        try { DnsServiceFreeInstance(Instance); } catch (Exception) { }
                        Instance = IntPtr.Zero;
                    }
                    try { DeregFinished?.Dispose(); } catch (Exception) { }
                    DeregFinished = null;
                }
            }
        }

        /// Shared unmanaged-resource and cancel-grace state machine for both DnsServiceBrowse (multi-callback)
        /// and DnsServiceResolve (single-shot). Holds InFlight across the cancel P/Invoke with a local IntPtr
        /// copy so an overlapping callback completion can never free Cancel while cancel is executing.
        sealed class PendingDnsQuery<TCallback> where TCallback : Delegate
        {
            readonly bool singleShot;
            public readonly object Gate = new object();
            public readonly ManualResetEventSlim Done;
            public IntPtr Query, Cancel, Request;
            public TCallback Callback;
            public bool Cancelled, Completed, GraceElapsed, Cleaned;
            public int InFlight;

            public PendingDnsQuery(string queryName, TCallback callback, bool singleShot)
            {
                this.singleShot = singleShot;
                if (singleShot) Done = new ManualResetEventSlim();
                Callback = callback;
                Pin(callback);
                Query = Marshal.StringToHGlobalUni(queryName);
                Cancel = Zeroed(IntPtr.Size);
                Request = Struct(new QueryRequest
                {
                    Version = QueryRequestVersion1,
                    QueryName = Query,
                    Callback = Marshal.GetFunctionPointerForDelegate(callback),
                });
            }

            public bool TryEnterCallback()
            {
                lock (Gate)
                {
                    if (Cleaned) return false;
                    InFlight++;
                    return true;
                }
            }

            public void ExitCallback(bool markCompleted = false)
            {
                lock (Gate)
                {
                    InFlight--;
                    if (markCompleted) Completed = true;
                    if (CanCleanupLocked()) CleanupLocked();
                    else if (markCompleted && !Cleaned) try { Done?.Set(); } catch (Exception) { }
                }
            }

            public void CleanupImmediately() { lock (Gate) CleanupLocked(); }

            public void CompleteOrCancel(bool doneInTime, Func<IntPtr, int> cancelFn)
            {
                IntPtr cancelPtr = IntPtr.Zero;
                lock (Gate)
                {
                    if (Cleaned) return;
                    if (singleShot && doneInTime && Completed && InFlight == 0) { CleanupLocked(); return; }
                    Cancelled = true;
                    if (Cancel != IntPtr.Zero)
                    {
                        cancelPtr = Cancel;
                        InFlight++;
                    }
                }
                if (cancelPtr != IntPtr.Zero)
                {
                    try { cancelFn(cancelPtr); } catch (Exception) { }
                    lock (Gate)
                    {
                        InFlight--;
                        if (CanCleanupLocked()) { CleanupLocked(); return; }
                    }
                }
                _ = Task.Delay(CancelGraceMs).ContinueWith(_ =>
                {
                    lock (Gate)
                    {
                        GraceElapsed = true;
                        if (CanCleanupLocked()) CleanupLocked();
                    }
                });
            }

            bool CanCleanupLocked() =>
                Cancelled && InFlight == 0 && (singleShot ? (Completed || GraceElapsed) : GraceElapsed);

            void CleanupLocked()
            {
                if (Cleaned) return;
                Cleaned = true;
                FreePtr(ref Request);
                FreePtr(ref Cancel);
                FreePtr(ref Query);
                Unpin(Callback);
                Callback = null;
                try { Done?.Dispose(); } catch (Exception) { }
            }
        }

        public bool Advertise(string name, int port)
        {
            Withdraw();
            RegistrationState state = null;
            try
            {
                // A dot would end the instance label: the announced name uses a one-dot leader instead.
                var label = name.Replace('.', '․');
                var made = DnsServiceConstructInstance(label + "." + Domain, Dns.GetHostName() + ".local", IntPtr.Zero, IntPtr.Zero,
                                                       (ushort)port, 0, 0, 1, new[] { "v" }, new[] { "2" });
                if (made == IntPtr.Zero) return false;
                state = new RegistrationState { Instance = made, RegCancel = Zeroed(IntPtr.Size) };
                state.RegCallback = (status, context, registered) =>
                {
                    try { if (registered != IntPtr.Zero && registered != made) DnsServiceFreeInstance(registered); } catch (Exception) { }
                    finally
                    {
                        lock (state.Gate)
                        {
                            state.RegCompleted = true;
                            state.TryCleanupLocked();
                        }
                    }
                };
                Pin(state.RegCallback);
                state.RegRequest = Struct(new RegisterRequest
                {
                    Version = QueryRequestVersion1,
                    ServiceInstance = made,
                    Callback = Marshal.GetFunctionPointerForDelegate(state.RegCallback),
                });
                if (DnsServiceRegister(state.RegRequest, state.RegCancel) != DnsRequestPending)
                {
                    lock (state.Gate)
                    {
                        state.Withdrawn = state.RegCompleted = state.DeregCompleted = true;
                        state.TryCleanupLocked();
                    }
                    return false;
                }
                lock (gate) activeRegistration = state;
                return true;
            }
            catch (Exception e) when (e is DllNotFoundException || e is EntryPointNotFoundException)
            {
                // Before Windows 10 1903: no DNS-SD. Guests type the address.
                if (state != null)
                {
                    lock (state.Gate)
                    {
                        state.Withdrawn = state.RegCompleted = state.DeregCompleted = true;
                        state.TryCleanupLocked();
                    }
                }
                return false;
            }
        }

        public void Withdraw()
        {
            RegistrationState state;
            lock (gate) { state = activeRegistration; activeRegistration = null; }
            if (state == null) return;

            IntPtr cancelPtr = IntPtr.Zero;
            IntPtr made;
            lock (state.Gate)
            {
                state.Withdrawn = true;
                made = state.Instance;
                // Keep Instance alive across RegCancel until DnsServiceDeRegister finishes.
                state.DeregStarted = made != IntPtr.Zero;
                if (!state.RegCompleted && state.RegCancel != IntPtr.Zero)
                {
                    cancelPtr = state.RegCancel;
                    state.RegCancelInFlight = true;
                }
            }
            if (cancelPtr != IntPtr.Zero)
            {
                try { DnsServiceRegisterCancel(cancelPtr); } catch (Exception) { }
                bool needRegGrace;
                lock (state.Gate)
                {
                    state.RegCancelInFlight = false;
                    needRegGrace = !state.RegCompleted;
                    state.TryCleanupLocked();
                }
                if (needRegGrace)
                {
                    _ = Task.Delay(CancelGraceMs).ContinueWith(_ =>
                    {
                        lock (state.Gate)
                        {
                            state.RegGraceElapsed = true;
                            state.TryCleanupLocked();
                        }
                    });
                }
            }
            if (made == IntPtr.Zero)
            {
                lock (state.Gate) state.TryCleanupLocked();
                return;
            }

            try
            {
                var finished = new ManualResetEventSlim();
                InstanceCallback deregDone = (status, context, removed) =>
                {
                    try { if (removed != IntPtr.Zero && removed != made) DnsServiceFreeInstance(removed); } catch (Exception) { }
                    lock (state.Gate)
                    {
                        state.DeregCompleted = true;
                        if (state.DeregTimedOut) state.TryCleanupLocked();
                        else try { state.DeregFinished?.Set(); } catch (Exception) { }
                    }
                };
                IntPtr deregRequest;
                lock (state.Gate)
                {
                    state.DeregStarted = true;
                    state.DeregFinished = finished;
                    state.DeregCallback = deregDone;
                    Pin(deregDone);
                    // Separate RegisterRequest so a still-pending DnsServiceRegister request is never mutated.
                    deregRequest = Struct(new RegisterRequest
                    {
                        Version = QueryRequestVersion1,
                        ServiceInstance = made,
                        Callback = Marshal.GetFunctionPointerForDelegate(deregDone),
                    });
                    state.DeregRequest = deregRequest;
                }
                var rc = DnsServiceDeRegister(deregRequest, IntPtr.Zero);
                if (rc != DnsRequestPending)
                {
                    lock (state.Gate)
                    {
                        state.DeregCompleted = true;
                        state.TryCleanupLocked();
                    }
                    return;
                }
                finished.Wait(3000);
                lock (state.Gate)
                {
                    if (state.DeregCompleted) state.TryCleanupLocked();
                    else state.DeregTimedOut = true;   // deferred cleanup runs when dnsapi finishes invoking deregDone
                }
            }
            catch (Exception e) when (e is DllNotFoundException || e is EntryPointNotFoundException)
            {
                lock (state.Gate)
                {
                    state.DeregCompleted = true;
                    state.RegGraceElapsed = true;
                    state.TryCleanupLocked();
                }
            }
        }

        /// Browses for 60% of the timeout, then resolves what it found. Every unmanaged allocation and
        /// callback delegate is freed once its operation completes or after CancelGraceMs post-cancel.
        public IList<LanFound> Browse(TimeSpan timeout)
        {
            var names = new List<string>();
            PendingDnsQuery<BrowseCallback> browse = null;
            BrowseCallback found = (status, context, records) =>
            {
                if (browse == null || !browse.TryEnterCallback())
                {
                    try { if (records != IntPtr.Zero) DnsFree(records, DnsFreeRecordList); } catch (Exception) { }
                    return;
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
                    browse.ExitCallback();
                }
            };
            browse = new PendingDnsQuery<BrowseCallback>(Domain, found, singleShot: false);
            var status = DnsServiceBrowse(browse.Request, browse.Cancel);
            if (status != DnsRequestPending)
            {
                browse.CleanupImmediately();
                throw new InvalidOperationException("DnsServiceBrowse failed: " + status);
            }
            Thread.Sleep(TimeSpan.FromMilliseconds(timeout.TotalMilliseconds * 0.6));
            browse.CompleteOrCancel(doneInTime: false, DnsServiceBrowseCancel);

            List<string> instances;
            lock (names) instances = new List<string>(names);
            var sessions = new List<LanFound>();
            var waits = new List<PendingDnsQuery<InstanceCallback>>();
            foreach (var full in instances)
            {
                var label = full.Substring(0, full.Length - Domain.Length - 1);
                PendingDnsQuery<InstanceCallback> rs = null;
                InstanceCallback done = (s, c, result) =>
                {
                    if (rs == null || !rs.TryEnterCallback())
                    {
                        try { if (result != IntPtr.Zero) DnsServiceFreeInstance(result); } catch (Exception) { }
                        return;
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
                    }
                    catch (Exception) { }
                    finally
                    {
                        try { if (result != IntPtr.Zero) DnsServiceFreeInstance(result); } catch (Exception) { }
                        rs.ExitCallback(markCompleted: true);
                    }
                };
                rs = new PendingDnsQuery<InstanceCallback>(full, done, singleShot: true);
                if (DnsServiceResolve(rs.Request, rs.Cancel) == DnsRequestPending) waits.Add(rs);
                else rs.CleanupImmediately();
            }
            var deadline = DateTime.UtcNow + TimeSpan.FromMilliseconds(timeout.TotalMilliseconds * 0.4);
            foreach (var w in waits)
            {
                var left = deadline - DateTime.UtcNow;
                bool doneInTime = left > TimeSpan.Zero && w.Done.Wait(left);
                w.CompleteOrCancel(doneInTime, DnsServiceResolveCancel);
            }
            lock (sessions) return new List<LanFound>(sessions);
        }
    }
}
