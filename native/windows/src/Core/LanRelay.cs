// Same-network live sessions for the Windows app (docs/collaboration.md, Other ways to connect).
//
// While a host shares a session as "Visible on this network", LanRelay runs the Waffle relay protocol
// (version 2, lan mode, as collab/relay/waffle_relay.py with `lan` and native/macos/LanRelay.swift: one
// room, an info message with the session's public facts, the relay's limits, binary routed frames) over
// WebSocket on loopback, on the private addresses of this computer's physical Ethernet and Wi-Fi adapters
// (never generic VPN, Hyper-V, WSL, container or other virtual adapters), and optionally on strictly
// detected Tailscale adapters (LanNetworks), and announces it with DNS-SD as _waffle._tcp under the
// session's display name only (ILanDiscovery; DnsSdDiscovery in src/Win).
// Nothing listens before Start or after Stop. Joining still needs the session's key: the relay sees
// only ciphertext. The WebSocket framing is written here (RFC 6455, server side), as in
// waffle_relay.py: HttpListener would need a URL ACL for any address but loopback.
// native/tests/lan_relay.py runs one conformance suite against this listener (the test program's
// --lan-relay driver), the macOS one and the Linux one.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Waffle.Windows
{
    /// The relay's limits (waffle_relay.py, class Limits). Tests may change them before Start.
    public static class LanLimits
    {
        public static int Frame = 1 << 20, PreJoinFrame = 8 * 1024, MaxFragments = 256;
        public static int Signal = 64 * 1024, Peers = 16, PerAddress = 32, Joins = 60, RoomJoins = 20;
        public static int RateMessages = 400, RateBytes = 24 << 20, Queue = 6 << 20, QueueSoft = 3 << 20;
        public static long QueueTotal = 128L << 20;
        public static double JoinTimeout = 10, Idle = 600, RateWindow = 10, Stall = 5, Sweep = 60;
        /// A quiet room is never closed: the listener ends with the host's session (waffle_relay.py lan_room_idle; 0: off).
        public static double LanRoomIdle = 0;

        /// One limit by its waffle_relay.py name (the conformance driver's WAFFLE_LAN_LIMITS); false if unknown.
        public static bool Set(string name, double value)
        {
            switch (name)
            {
                case "frame": Frame = (int)value; break;
                case "pre_join_frame": PreJoinFrame = (int)value; break;
                case "max_fragments": MaxFragments = (int)value; break;
                case "signal": Signal = (int)value; break;
                case "peers": Peers = (int)value; break;
                case "per_address": PerAddress = (int)value; break;
                case "joins": Joins = (int)value; break;
                case "room_joins": RoomJoins = (int)value; break;
                case "rate_messages": RateMessages = (int)value; break;
                case "rate_bytes": RateBytes = (int)Math.Min(value, int.MaxValue); break;
                case "queue": Queue = (int)value; break;
                case "queue_soft": QueueSoft = (int)value; break;
                case "queue_total": QueueTotal = (long)value; break;
                case "join_timeout": JoinTimeout = value; break;
                case "idle": Idle = value; break;
                case "rate_window": RateWindow = value; break;
                case "stall": Stall = value; break;
                case "lan_room_idle": LanRoomIdle = value; break;
                case "room_idle": break;   // the public relay's rule for abandoned rooms; never on the local network
                case "sweep": Sweep = value; break;
                default: return false;
            }
            return true;
        }
    }

    /// A session announced on the network, as found (LanRelay.Sessions cleans and sorts them).
    public sealed class LanFound
    {
        public string Name, Address;
        public int Port;
    }

    /// Announcing and finding _waffle._tcp (DnsSdDiscovery on Windows). Failures degrade: no
    /// announcement, and Find Sessions asks for the host's address instead.
    public interface ILanDiscovery
    {
        /// Announces the session name and port only; false when it could not.
        bool Advertise(string name, int port);
        void Withdraw();
        /// Sessions answering within the timeout; throws when this computer cannot look.
        IList<LanFound> Browse(TimeSpan timeout);
    }

    /// One network adapter as LanNetworks sees it.
    public sealed class LanInterface
    {
        public string Name = "", Description = "";
        public NetworkInterfaceType Type;
        public bool Up, Hardware, Gateway;
        public IList<IPAddress> Addresses = new List<IPAddress>();
    }

    /// Parsed IPv4 or IPv6 CIDR prefix for collaboration access-policy filtering.
    public sealed class LanCidr
    {
        readonly AddressFamily family;
        readonly byte[] network;
        readonly int prefixLength;

        LanCidr(AddressFamily family, byte[] network, int prefixLength)
        {
            this.family = family;
            this.network = network;
            this.prefixLength = prefixLength;
        }

        static bool IsStrictIpv4Text(string s)
        {
            var parts = s.Split('.');
            if (parts.Length != 4) return false;
            for (int i = 0; i < 4; i++)
            {
                var p = parts[i];
                if (p.Length == 0 || p.Length > 3 || (p.Length > 1 && p[0] == '0')) return false;
                for (int j = 0; j < p.Length; j++) if (p[j] < '0' || p[j] > '9') return false;
            }
            return true;
        }

        public static bool TryParse(string text, out LanCidr cidr)
        {
            cidr = null;
            if (string.IsNullOrWhiteSpace(text)) return false;
            var trimmed = text.Trim();
            if (trimmed.Length > 128) return false;
            int slash = trimmed.IndexOf('/');
            string ipText = slash >= 0 ? trimmed.Substring(0, slash) : trimmed;
            if (ipText.IndexOf('%') >= 0) return false;
            if (!IPAddress.TryParse(ipText, out var ip)) return false;
            if (ip.AddressFamily == AddressFamily.InterNetwork)
            {
                if (!IsStrictIpv4Text(ipText)) return false;
            }
            else if (ip.AddressFamily == AddressFamily.InterNetworkV6)
            {
                if (ip.ScopeId != 0) return false;
            }
            else return false;
            int maxBits = ip.AddressFamily == AddressFamily.InterNetwork ? 32 : 128;
            int prefix = maxBits;
            if (slash >= 0)
            {
                var pText = trimmed.Substring(slash + 1);
                if (pText.Length == 0 || pText.Length > 3 || !pText.All(c => c >= '0' && c <= '9') || !int.TryParse(pText, out prefix))
                    return false;
                if (prefix < 0 || prefix > maxBits) return false;
            }
            // Normalize IPv4-mapped IPv6 addresses/prefixes (::ffff:a.b.c.d) to IPv4 so policy checks cannot be bypassed.
            if (ip.IsIPv4MappedToIPv6 && prefix >= 96)
            {
                ip = ip.MapToIPv4();
                prefix -= 96;
            }
            var bytes = ip.GetAddressBytes();
            int full = prefix / 8;
            int rem = prefix % 8;
            if (rem > 0) bytes[full] = (byte)(bytes[full] & (0xFF << (8 - rem)));
            for (int i = full + (rem > 0 ? 1 : 0); i < bytes.Length; i++) bytes[i] = 0;
            cidr = new LanCidr(ip.AddressFamily, bytes, prefix);
            return true;
        }

        public bool Contains(IPAddress ip)
        {
            if (ip == null) return false;
            if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
            if (ip.AddressFamily != family) return false;
            var bytes = ip.GetAddressBytes();
            int full = prefixLength / 8;
            for (int i = 0; i < full; i++) if (bytes[i] != network[i]) return false;
            int rem = prefixLength % 8;
            if (rem > 0)
            {
                byte mask = (byte)(0xFF << (8 - rem));
                if ((bytes[full] & mask) != network[full]) return false;
            }
            return true;
        }
    }

    /// Which addresses are "this computer on this network": private addresses of physical, connected
    /// Ethernet and Wi-Fi adapters only, plus strictly detected Tailscale adapters when enabled,
    /// matching Linux (lan_relay.lan_networks) and macOS (LanRelay.swift).
    public static class LanNetworks
    {
        // Virtual adapters that may still look like Ethernet: Hyper-V and WSL switches, VM host-only
        // networks, VPNs and tunnels, packet capture, Bluetooth and Wi-Fi Direct.
        static readonly string[] Virtual = { "virtual", "hyper-v", "vethernet", "wsl", "vmware", "virtualbox", "vbox", "parallels", "docker",
            "tap-", "tap ", "tun", "wintun", "wireguard", "tailscale", "zerotier", "openvpn", "vpn", "nordlynx", "npcap", "loopback",
            "bluetooth", "wi-fi direct", "teredo", "isatap", "6to4", "pseudo", "kernel debug" };

        static bool EligibleAddress(IPAddress ip) =>
            ip != null && !IPAddress.IsLoopback(ip) && !ip.IsIPv6LinkLocal && !ip.IsIPv6Multicast && !ip.IsIPv6SiteLocal;

        public static bool Private(IPAddress ip)
        {
            if (!EligibleAddress(ip)) return false;
            var b = ip.GetAddressBytes();
            if (ip.AddressFamily == AddressFamily.InterNetwork)
                return b[0] == 10 || (b[0] == 172 && b[1] >= 16 && b[1] <= 31) || (b[0] == 192 && b[1] == 168);
            return ip.AddressFamily == AddressFamily.InterNetworkV6 && !ip.IsIPv4MappedToIPv6 && (b[0] & 0xFE) == 0xFC && !TailscaleIp(ip);
        }

        /// Strictly Tailscale's CGNAT (100.64.0.0/10) or Tailscale ULA (fd7a:115c:a1e0::/48) ranges.
        public static bool TailscaleIp(IPAddress ip)
        {
            if (!EligibleAddress(ip)) return false;
            var b = ip.GetAddressBytes();
            if (ip.AddressFamily == AddressFamily.InterNetwork)
                return b[0] == 100 && (b[1] & 0xC0) == 64;
            return ip.AddressFamily == AddressFamily.InterNetworkV6 && !ip.IsIPv4MappedToIPv6 &&
                b[0] == 0xFD && b[1] == 0x7A && b[2] == 0x11 && b[3] == 0x5C && b[4] == 0xA1 && b[5] == 0xE0;
        }

        public static bool Physical(LanInterface i)
        {
            if (i == null || !i.Up || !i.Hardware) return false;
            if (i.Type != NetworkInterfaceType.Ethernet && i.Type != NetworkInterfaceType.Wireless80211 && i.Type != NetworkInterfaceType.GigabitEthernet &&
                i.Type != NetworkInterfaceType.FastEthernetT && i.Type != NetworkInterfaceType.FastEthernetFx) return false;
            var text = ((i.Name ?? "") + " " + (i.Description ?? "")).ToLowerInvariant();
            return !Virtual.Any(v => text.IndexOf(v, StringComparison.Ordinal) >= 0);
        }

        /// Strictly detects an active Windows Tailscale adapter: name or description mentions "Tailscale"
        /// AND the adapter carries a Tailscale IPv4 (100.64.0.0/10) or IPv6 (fd7a:115c:a1e0::/48) address.
        /// ISP CGNAT on Wi-Fi/Ethernet and generic VPN adapters are never matched.
        public static bool Tailscale(LanInterface i)
        {
            if (i == null || !i.Up) return false;
            var text = ((i.Name ?? "") + " " + (i.Description ?? "")).ToLowerInvariant();
            if (text.IndexOf("tailscale", StringComparison.Ordinal) < 0) return false;
            return (i.Addresses ?? Enumerable.Empty<IPAddress>()).Any(TailscaleIp);
        }

        /// Tailscale IPv4 (100.64.0.0/10) and IPv6 (fd7a:115c:a1e0::/48) addresses on strictly detected
        /// Tailscale adapters, IPv4 before IPv6.
        public static List<string> TailscaleAddresses(IEnumerable<LanInterface> interfaces)
        {
            var found = new List<Tuple<string, bool, int>>();
            foreach (var i in interfaces ?? Enumerable.Empty<LanInterface>())
            {
                if (!Tailscale(i)) continue;
                foreach (var ip in i.Addresses ?? Enumerable.Empty<IPAddress>())
                {
                    if (!TailscaleIp(ip)) continue;
                    var text = ip.ToString();
                    if (found.All(f => f.Item1 != text))
                        found.Add(Tuple.Create(text, ip.AddressFamily == AddressFamily.InterNetworkV6, found.Count));
                }
            }
            return found.OrderBy(f => f.Item2 ? 1 : 0).ThenBy(f => f.Item3).Select(f => f.Item1).ToList();
        }

        internal static (List<string> Physical, List<string> Tailscale) Discover(IEnumerable<LanInterface> interfaces, bool includeTailscale)
        {
            var list = interfaces as IList<LanInterface> ?? (interfaces != null ? interfaces.ToList() : new List<LanInterface>());
            var found = new List<Tuple<string, bool, bool, int>>();
            foreach (var i in list)
            {
                if (!Physical(i)) continue;
                foreach (var ip in i.Addresses ?? new List<IPAddress>())
                {
                    if (!Private(ip)) continue;
                    var text = ip.ToString();
                    if (found.All(f => f.Item1 != text)) found.Add(Tuple.Create(text, i.Gateway, ip.AddressFamily == AddressFamily.InterNetworkV6, found.Count));
                }
            }
            var physical = found.OrderBy(f => f.Item2 ? 0 : 1).ThenBy(f => f.Item3 ? 1 : 0).ThenBy(f => f.Item4).Select(f => f.Item1).ToList();
            var tailscale = includeTailscale ? TailscaleAddresses(list) : new List<string>();
            return (physical, tailscale);
        }

        /// Private IPv4 and unique-local IPv6 addresses of physical adapters (default gateway first,
        /// IPv4 before IPv6), followed by strictly detected Tailscale addresses when includeTailscale is true.
        public static List<string> Addresses(IEnumerable<LanInterface> interfaces, bool includeTailscale = true)
        {
            var (result, tailscale) = Discover(interfaces, includeTailscale);
            foreach (var ts in tailscale) if (!result.Contains(ts)) result.Add(ts);
            return result;
        }

        public static List<LanCidr> ParseCidrs(IEnumerable<string> raw)
        {
            if (raw == null) return null;
            var list = new List<LanCidr>();
            foreach (var entry in raw)
            {
                if (list.Count >= 256) throw new HostError("Too many CIDR rules in collaboration access policy.");
                if (!LanCidr.TryParse(entry, out var cidr))
                    throw new HostError("Invalid CIDR rule in collaboration access policy: " + (entry ?? ""));
                list.Add(cidr);
            }
            return list;
        }

        /// Blocklist always overrides allowlist; loopback is always permitted in LAN mode when allowLoopback is true.
        /// Fails closed when ip == null and either allowCidrs or blockCidrs is non-empty.
        public static bool AllowedByCidrs(IPAddress ip, IList<LanCidr> allowCidrs, IList<LanCidr> blockCidrs, bool allowLoopback = true)
        {
            if (ip == null) return (allowCidrs == null || allowCidrs.Count == 0) && (blockCidrs == null || blockCidrs.Count == 0);
            if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
            if (allowLoopback && IPAddress.IsLoopback(ip)) return true;
            if (blockCidrs != null)
                for (int i = 0; i < blockCidrs.Count; i++)
                    if (blockCidrs[i].Contains(ip)) return false;
            if (allowCidrs != null && allowCidrs.Count > 0)
            {
                for (int i = 0; i < allowCidrs.Count; i++)
                    if (allowCidrs[i].Contains(ip)) return true;
                return false;
            }
            return true;
        }

        /// This computer's adapters. hardware(index): MIB_IF_ROW2's HardwareInterface flag (Native.HardwareInterface).
        public static List<LanInterface> Inventory(Func<int, bool?> hardware)
        {
            var list = new List<LanInterface>();
            NetworkInterface[] all;
            try { all = NetworkInterface.GetAllNetworkInterfaces(); }
            catch (NetworkInformationException) { return list; }
            foreach (var n in all)
            {
                try
                {
                    var props = n.GetIPProperties();
                    int index = -1;
                    try { var v4 = props.GetIPv4Properties(); if (v4 != null) index = v4.Index; } catch (Exception) { }
                    if (index < 0) try { var v6 = props.GetIPv6Properties(); if (v6 != null) index = v6.Index; } catch (Exception) { }
                    list.Add(new LanInterface
                    {
                        Name = n.Name ?? "", Description = n.Description ?? "", Type = n.NetworkInterfaceType,
                        Up = n.OperationalStatus == OperationalStatus.Up,
                        Hardware = index >= 0 && hardware != null && hardware(index) == true,
                        Gateway = props.GatewayAddresses.Any(g => g.Address != null && !g.Address.Equals(IPAddress.Any) && !g.Address.Equals(IPAddress.IPv6Any)),
                        Addresses = props.UnicastAddresses.Select(u => u.Address).ToList(),
                    });
                }
                catch (NetworkInformationException) { }
            }
            return list;
        }

        /// The address the default route leaves from, when it is one of these (the invitation names it);
        /// null behind a VPN or without a route. Connecting a UDP socket sends nothing.
        public static string Primary(IList<string> addresses)
        {
            if (addresses == null || addresses.Count == 0) return null;
            try
            {
                using (var s = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp))
                {
                    s.Connect(new IPEndPoint(IPAddress.Parse("192.0.2.1"), 9));
                    var ip = ((IPEndPoint)s.LocalEndPoint).Address.ToString();
                    return addresses.Contains(ip) ? ip : null;
                }
            }
            catch (SocketException) { return null; }
        }
    }

    /// One session shared on the network at a time. The bridge actions (Host.cs): lanStart, lanHost,
    /// lanStop, lanBrowse, with the same replies as on macOS and Linux.
    public sealed class LanRelay
    {
        public const string Service = "_waffle._tcp";
        public const int DefaultPort = 48765;
        static readonly Regex Hex64 = new Regex(@"\A[0-9a-f]{64}\z");

        readonly ILanDiscovery discovery;
        readonly Func<IEnumerable<LanInterface>> interfaces;
        readonly bool loopbackOnly;
        readonly object gate = new object();
        Session current;
        bool advertised;

        /// interfaces: this computer's adapters (LanNetworks.Inventory); none means no local network.
        /// loopbackOnly: listen on 127.0.0.1 alone (the tests).
        public LanRelay(ILanDiscovery discovery = null, Func<IEnumerable<LanInterface>> interfaces = null, bool loopbackOnly = false)
        {
            this.discovery = discovery;
            this.interfaces = interfaces;
            this.loopbackOnly = loopbackOnly;
        }

        public bool Running { get { lock (gate) return current != null; } }

        static string TruncateUtf8(string s, int maxBytes)
        {
            if (Encoding.UTF8.GetByteCount(s) <= maxBytes) return s;
            var chars = s.ToCharArray();
            int bytes = 0, len = 0;
            for (int i = 0; i < chars.Length;)
            {
                int step = char.IsHighSurrogate(chars[i]) && i + 1 < chars.Length && char.IsLowSurrogate(chars[i + 1]) ? 2 : 1;
                int add = Encoding.UTF8.GetByteCount(chars, i, step);
                if (bytes + add > maxBytes) break;
                bytes += add;
                i += step;
                len = i;
            }
            return s.Substring(0, len);
        }

        /// lanStart: {port, addresses, primary, advertised, name, tailscale?}.
        public Dictionary<string, object> Start(string room, string salt, string name, int port = DefaultPort,
            bool includeTailscale = true, IEnumerable<string> allowCidrs = null, IEnumerable<string> blockCidrs = null, string host = null, int? proto = null)
        {
            if (room == null || !Hex64.IsMatch(room)) throw new HostError("Not a session id.");
            if (salt == null || salt.Length < 16 || salt.Length > 64) throw new HostError("Not a session salt.");
            int? normalizedProto = null;
            if (proto.HasValue && proto.Value != 0)
            {
                if (proto.Value < 1 || proto.Value > 99) throw new HostError("Invalid protocol version.");
                normalizedProto = proto.Value;
            }
            var allow = LanNetworks.ParseCidrs(allowCidrs);
            var block = LanNetworks.ParseCidrs(blockCidrs);
            var display = string.Join(" ", (name ?? "").Split((char[])null, StringSplitOptions.RemoveEmptyEntries));
            display = TruncateUtf8(display, 63);
            if (display.Length == 0) display = "Waffle session";
            Stop();
            var (physical, tailscale) = loopbackOnly
                ? (new List<string>(), new List<string>())
                : LanNetworks.Discover(interfaces?.Invoke(), includeTailscale);
            var addresses = new List<string>(physical);
            foreach (var ts in tailscale) if (!addresses.Contains(ts)) addresses.Add(ts);
            if (!loopbackOnly && addresses.Count == 0)
                throw new HostError(includeTailscale
                    ? "This computer is not on a local network (no Wi-Fi, Ethernet, or Tailscale address)."
                    : "This computer is not on a local network (no Wi-Fi or Ethernet address).");
            var session = new Session(room, salt, display, allow, block, normalizedProto);
            if (!string.IsNullOrEmpty(host) && host.Length <= 80) session.Host = host;
            var bound = session.Listen(addresses, port, out var boundAddresses);
            var boundSet = new HashSet<string>(boundAddresses, StringComparer.Ordinal);
            physical = physical.Where(boundSet.Contains).ToList();
            tailscale = tailscale.Where(boundSet.Contains).ToList();
            // Rank physical LAN primary first when both physical LAN and Tailscale exist; fall back to Tailscale when Tailscale-only.
            var primary = LanNetworks.Primary(physical);
            if (primary == null && physical.Count == 0)
                primary = LanNetworks.Primary(tailscale) ?? tailscale.FirstOrDefault();
            if (primary != null) { boundAddresses.Remove(primary); boundAddresses.Insert(0, primary); }
            bool announced = false;
            if (discovery != null) { try { announced = discovery.Advertise(display, bound); } catch (Exception) { announced = false; } }
            lock (gate) { current = session; advertised = announced; }
            var reply = new Dictionary<string, object> {
                { "port", bound }, { "addresses", boundAddresses.Cast<object>().ToList() }, { "primary", primary }, { "advertised", announced }, { "name", display },
            };
            if (tailscale.Count > 0) reply["tailscale"] = tailscale.Cast<object>().ToList();
            return reply;
        }

        /// lanHost: the host's peer id, given to guests in info. {ok: listening}.
        public Dictionary<string, object> SetHost(string host)
        {
            lock (gate)
            {
                if (current != null && host != null && host.Length <= 80) current.Host = host;
                return new Dictionary<string, object> { { "ok", current != null } };
            }
        }

        /// lanStop: the listener, its announcement and every connection end. {stopped: true}.
        public Dictionary<string, object> Stop()
        {
            Session session;
            bool announced;
            lock (gate) { session = current; announced = advertised; current = null; advertised = false; }
            if (session != null)
            {
                session.Shutdown();
                if (announced) { try { discovery?.Withdraw(); } catch (Exception) { } }
            }
            return new Dictionary<string, object> { { "stopped", true } };
        }

        /// lanBrowse: {sessions: [{name, address, port}]}.
        public Dictionary<string, object> Browse(bool includeTailscale = true)
        {
            const string type = " You can still type the host's address.";
            if (discovery == null) throw new HostError("Finding sessions on this network isn't available here." + type);
            IList<LanFound> found;
            try { found = discovery.Browse(TimeSpan.FromSeconds(2.5)); }
            catch (Exception) { throw new HostError("Waffle couldn't look for sessions on this network." + type); }
            return new Dictionary<string, object> { { "sessions", Sessions(found, includeTailscale) } };
        }

        /// Sessions as every host lists them: by name, IPv4 before IPv6, private/Tailscale only, no link-local, no repeats.
        public static List<object> Sessions(IEnumerable<LanFound> found, bool includeTailscale = true)
        {
            var seen = new HashSet<string>();
            var list = new List<Dictionary<string, object>>();
            foreach (var f in found ?? Enumerable.Empty<LanFound>())
            {
                if (list.Count >= 64) break;
                if (f == null || f.Name == null || f.Port <= 0 || f.Port > 65535 || !IPAddress.TryParse(f.Address ?? "", out var ip)) continue;
                if (ip.IsIPv6LinkLocal || (ip.AddressFamily == AddressFamily.InterNetworkV6 && ip.ScopeId != 0)) continue;
                if (!LanNetworks.Private(ip) && !(includeTailscale && LanNetworks.TailscaleIp(ip))) continue;
                var name = f.Name.Length > 64 ? f.Name.Substring(0, 64) : f.Name;
                var address = ip.ToString();
                if (!seen.Add(name + "\n" + address + "\n" + f.Port)) continue;
                list.Add(new Dictionary<string, object> { { "name", name }, { "address", address }, { "port", f.Port } });
            }
            return list.OrderBy(s => ((string)s["name"]).ToLowerInvariant(), StringComparer.Ordinal)
                       .ThenBy(s => ((string)s["address"]).Contains(":") ? 1 : 0).Cast<object>().ToList();
        }

        // ------------------------------------------------------------------ the relay

        static double Now => Stopwatch.GetTimestamp() / (double)Stopwatch.Frequency;

        static string Hex(byte[] bytes)
        {
            var b = new StringBuilder(bytes.Length * 2);
            foreach (var x in bytes) b.Append(x.ToString("x2"));
            return b.ToString();
        }

        static string Sha256(byte[] data) { using (var h = SHA256.Create()) return Hex(h.ComputeHash(data)); }

        static byte[] FromHex(string hex)
        {
            var bytes = new byte[hex.Length / 2];
            for (int i = 0; i < bytes.Length; i++) bytes[i] = Convert.ToByte(hex.Substring(2 * i, 2), 16);
            return bytes;
        }

        static string Str(Dictionary<string, object> d, string key) => d.TryGetValue(key, out var v) ? v as string : null;

        static byte[] Frame(int op, byte[] head, int headLen, byte[] body, int bodyOffset, int bodyLen)
        {
            int n = headLen + bodyLen, at;
            byte[] frame;
            if (n < 126) { frame = new byte[2 + n]; frame[1] = (byte)n; at = 2; }
            else if (n < 65536) { frame = new byte[4 + n]; frame[1] = 126; frame[2] = (byte)(n >> 8); frame[3] = (byte)n; at = 4; }
            else { frame = new byte[10 + n]; frame[1] = 127; for (int i = 0; i < 8; i++) frame[9 - i] = (byte)((long)n >> (8 * i)); at = 10; }
            frame[0] = (byte)(0x80 | op);
            if (headLen > 0) Buffer.BlockCopy(head, 0, frame, at, headLen);
            if (bodyLen > 0) Buffer.BlockCopy(body, bodyOffset, frame, at + headLen, bodyLen);
            return frame;
        }

        static byte[] Frame(int op, byte[] payload) => Frame(op, payload, payload.Length, null, 0, 0);

        static byte[] Text(object message) => Frame(0x1, Encoding.UTF8.GetBytes(Json.Write(message)));

        static readonly UTF8Encoding StrictUtf8 = new UTF8Encoding(false, true);

        sealed class Closed : Exception { }

        struct IncomingFrame
        {
            public bool Binary;
            public string Text;
            public byte[] Raw;
        }

        /// Buffered reads from a connection: the request head, then frames.
        sealed class Reader
        {
            readonly Stream stream;
            readonly byte[] buffer = new byte[16 * 1024];
            int at, end;
            public Reader(Stream stream) { this.stream = stream; }

            async Task Fill()
            {
                at = 0;
                end = await stream.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false);
                if (end <= 0) { end = 0; throw new Closed(); }
            }

            public async Task<byte[]> Exact(int n)
            {
                var data = new byte[n];
                for (int got = 0; got < n;)
                {
                    if (at == end) await Fill().ConfigureAwait(false);
                    int take = Math.Min(n - got, end - at);
                    Buffer.BlockCopy(buffer, at, data, got, take);
                    at += take;
                    got += take;
                }
                return data;
            }

            /// The HTTP request head up to the blank line; null past `limit` bytes.
            public async Task<string> Head(int limit)
            {
                var head = new List<byte>();
                while (head.Count < limit)
                {
                    if (at == end) await Fill().ConfigureAwait(false);
                    head.Add(buffer[at++]);
                    int n = head.Count;
                    if (n >= 4 && head[n - 4] == '\r' && head[n - 3] == '\n' && head[n - 2] == '\r' && head[n - 1] == '\n')
                        return Encoding.GetEncoding("ISO-8859-1").GetString(head.ToArray());
                }
                return null;
            }
        }

        /// One connection. Outgoing frames go through its own queue and writer.
        sealed class Peer
        {
            public readonly TcpClient Client;
            public readonly Stream Stream;
            public readonly Reader Reader;
            public readonly string Address;
            public readonly CancellationTokenSource Stop;
            public string Id;
            public volatile bool Upgraded, Closing, Ended;
            public bool Owner, Counted, Finished;
            public double Heard, WindowStart;
            public int WindowCount;
            public long WindowBytes;
            public readonly Queue<byte[]> Out = new Queue<byte[]>();
            public int Queued;
            public readonly SemaphoreSlim Wake = new SemaphoreSlim(0);
            public Task WriterTask;
            public Timer Watch, CloseTimer;
            public int HandleRefs = 1;
            int handlesDisposed;

            public Peer(TcpClient client, string address, CancellationToken sessionStopToken)
            {
                Client = client;
                Stream = client.GetStream();
                Reader = new Reader(Stream);
                Address = address;
                Stop = CancellationTokenSource.CreateLinkedTokenSource(sessionStopToken);
                Heard = WindowStart = Now;
            }

            public void ReleaseHandleRef()
            {
                if (Interlocked.Decrement(ref HandleRefs) == 0 && Interlocked.Exchange(ref handlesDisposed, 1) == 0)
                {
                    try { Wake.Dispose(); } catch (Exception) { }
                    try { Stop.Dispose(); } catch (Exception) { }
                }
            }
        }

        /// The shared session: its listeners, its one room and its limits.
        sealed class Session
        {
            static readonly byte[] WebSocketGuid = Encoding.ASCII.GetBytes("258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
            const byte BinaryMagicVer = 0x51;
            readonly string room, salt, name;
            readonly int? proto;
            readonly IList<LanCidr> allowCidrs, blockCidrs;
            public volatile string Host;
            readonly object gate = new object();
            readonly CancellationTokenSource sessionStop = new CancellationTokenSource();
            readonly List<TcpListener> listeners = new List<TcpListener>();
            readonly List<Peer> all = new List<Peer>();
            readonly Dictionary<string, Peer> members = new Dictionary<string, Peer>();
            readonly Dictionary<string, int> byAddress = new Dictionary<string, int>();
            readonly Dictionary<string, Queue<double>> joins = new Dictionary<string, Queue<double>>(), roomJoins = new Dictionary<string, Queue<double>>();
            long queueTotal;
            string owner;
            double active = Now;
            Timer sweeper;
            bool closed;
            int sessionStopDisposed;

            public Session(string room, string salt, string name, IList<LanCidr> allowCidrs = null, IList<LanCidr> blockCidrs = null, int? proto = null)
            {
                this.room = room;
                this.salt = salt;
                this.name = name;
                this.proto = proto;
                this.allowCidrs = allowCidrs;
                this.blockCidrs = blockCidrs;
            }

            void DisposeSessionStop()
            {
                if (Interlocked.Exchange(ref sessionStopDisposed, 1) == 0)
                    try { sessionStop.Dispose(); } catch (Exception) { }
            }

            static TcpListener StartListener(IPAddress host, int port)
            {
                var l = new TcpListener(host, port);
                try { l.ExclusiveAddressUse = true; } catch (Exception) { }   // Windows: no other program can take the port over
                l.Start();
                return l;
            }

            /// Binds loopback first to establish the port (the default, else a free one), then binds each
            /// non-loopback address individually so one stale NIC never aborts lanStart.
            public int Listen(IList<string> addresses, int port, out List<string> boundAddresses)
            {
                boundAddresses = new List<string>();
                Exception failure = null;
                foreach (var p in new[] { port, 0, 0, 0 })
                {
                    try
                    {
                        var loopback = StartListener(IPAddress.Loopback, p);
                        listeners.Add(loopback);
                        int boundPort = ((IPEndPoint)loopback.LocalEndpoint).Port;
                        var bound = new List<string>();
                        Exception addrFailure = null;
                        foreach (var a in addresses)
                        {
                            try
                            {
                                listeners.Add(StartListener(IPAddress.Parse(a), boundPort));
                                bound.Add(a);
                            }
                            catch (SocketException e) { addrFailure = e; }
                        }
                        if (addresses.Count > 0 && bound.Count == 0)
                            throw addrFailure ?? new SocketException((int)SocketError.AddressNotAvailable);
                        boundAddresses = bound;
                        failure = null;
                        break;
                    }
                    catch (SocketException e) { failure = e; Unbind(); }
                }
                if (failure != null) throw new HostError("Could not listen on the local network: " + failure.Message);
                foreach (var l in listeners) _ = AcceptLoop(l);
                var every = TimeSpan.FromSeconds(LanLimits.Sweep);
                if (LanLimits.LanRoomIdle > 0) sweeper = new Timer(_ => Sweep(), null, every, every);
                return ((IPEndPoint)listeners[0].LocalEndpoint).Port;
            }

            void Unbind()
            {
                foreach (var l in listeners) { try { l.Stop(); } catch (Exception) { } }
                listeners.Clear();
            }

            public void Shutdown()
            {
                List<Peer> peers;
                bool disposeStopNow;
                lock (gate) { closed = true; peers = all.ToList(); disposeStopNow = all.Count == 0; }
                try { sessionStop.Cancel(); } catch (Exception) { }
                sweeper?.Dispose();
                Unbind();
                foreach (var p in peers) { if (p.Upgraded) Close(p, 1001, true); else End(p); }
                if (disposeStopNow) DisposeSessionStop();
            }

            async Task AcceptLoop(TcpListener listener)
            {
                while (true)
                {
                    TcpClient client;
                    try { client = await listener.AcceptTcpClientAsync().ConfigureAwait(false); }
                    catch (SocketException e) when (e.SocketErrorCode == SocketError.ConnectionReset || e.SocketErrorCode == SocketError.ConnectionAborted) { continue; }
                    catch (Exception) { return; }   // stopped
                    _ = Serve(client);
                }
            }

            static IPAddress RemoteIpOf(TcpClient client)
            {
                if (!(client.Client.RemoteEndPoint is IPEndPoint ep)) return null;
                var ip = ep.Address;
                return ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip;
            }

            static string AddressOf(IPAddress ip)
            {
                if (ip == null) return "local";
                if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
                if (ip.AddressFamily != AddressFamily.InterNetworkV6) return ip.ToString();
                var prefix = new byte[16];
                Array.Copy(ip.GetAddressBytes(), prefix, 8);
                return new IPAddress(prefix) + "/64";   // an IPv6 /64 is one address, as on the relay
            }

            async Task Serve(TcpClient client)
            {
                IPAddress remoteIp = null;
                try { remoteIp = RemoteIpOf(client); }
                catch (Exception) { try { client.Close(); } catch (Exception) { } return; }
                // Enforce CIDR access policy on TCP accept before reading any bytes.
                if (!LanNetworks.AllowedByCidrs(remoteIp, allowCidrs, blockCidrs, allowLoopback: true))
                {
                    try { client.Close(); } catch (Exception) { }
                    return;
                }
                var address = AddressOf(remoteIp);
                Peer p;
                lock (gate)
                {
                    // Enforce both global (4 * Peers) and per-address limits on TCP accept before HTTP headers.
                    byAddress.TryGetValue(address, out var perAddr);
                    if (closed || all.Count >= 4 * LanLimits.Peers || perAddr >= LanLimits.PerAddress)
                    {
                        try { client.Close(); } catch (Exception) { }
                        return;
                    }
                    try { p = new Peer(client, address, sessionStop.Token); }
                    catch (Exception) { try { client.Close(); } catch (Exception) { } return; }
                    all.Add(p);
                    byAddress[address] = perAddr + 1;
                    p.Counted = true;
                }
                try
                {
                    client.NoDelay = true;
                    Watch(p);
                    if (await Upgrade(p).ConfigureAwait(false)) await Run(p).ConfigureAwait(false);
                }
                catch (Exception) { }
                finally { await Finish(p).ConfigureAwait(false); }
            }

            async Task Respond(Peer p, string status)
            {
                var head = Encoding.ASCII.GetBytes("HTTP/1.1 " + status + "\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 0\r\n" +
                                                   "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n");
                await p.Stream.WriteAsync(head, 0, head.Length).ConfigureAwait(false);
            }

            /// The WebSocket handshake. No HTTP pages on the network (no /healthz, no /join).
            async Task<bool> Upgrade(Peer p)
            {
                var head = await p.Reader.Head(64 * 1024).ConfigureAwait(false);
                if (head == null) return false;
                var lines = head.Split(new[] { "\r\n" }, StringSplitOptions.None);
                if (!Regex.IsMatch(lines[0], @"\AGET /\S* HTTP/1\.1\z")) { await Respond(p, "400 Bad Request").ConfigureAwait(false); return false; }
                var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (var line in lines.Skip(1))
                {
                    int colon = line.IndexOf(':');
                    if (colon <= 0) continue;
                    var k = line.Substring(0, colon).Trim();
                    var v = line.Substring(colon + 1).Trim();
                    headers[k] = headers.TryGetValue(k, out var prev) ? prev + ", " + v : v;
                }
                string H(string header) => headers.TryGetValue(header, out var v) ? v : "";
                var key = H("Sec-WebSocket-Key");
                if (!string.Equals(H("Upgrade"), "websocket", StringComparison.OrdinalIgnoreCase) ||
                    H("Connection").IndexOf("upgrade", StringComparison.OrdinalIgnoreCase) < 0 || key.Length == 0)
                { await Respond(p, "404 Not Found").ConfigureAwait(false); return false; }
                string accept;
                using (var sha1 = SHA1.Create()) accept = Convert.ToBase64String(sha1.ComputeHash(Encoding.ASCII.GetBytes(key).Concat(WebSocketGuid).ToArray()));
                var reply = Encoding.ASCII.GetBytes("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
                await p.Stream.WriteAsync(reply, 0, reply.Length).ConfigureAwait(false);
                lock (gate)
                {
                    if (p.Closing || p.Ended || closed) return false;
                    p.Upgraded = true;
                    Interlocked.Increment(ref p.HandleRefs);
                    p.WriterTask = WriterLoop(p);
                }
                return true;
            }

            /// The join timeout before the join (renewed by info), the idle timeout after it.
            void Watch(Peer p)
            {
                double left;
                bool upgraded, joined;
                lock (gate)
                {
                    if (p.Finished || p.Closing || p.Ended || closed) return;
                    joined = p.Id != null;
                    upgraded = p.Upgraded;
                    left = p.Heard + (joined ? LanLimits.Idle : LanLimits.JoinTimeout) - Now;
                    if (left > 0)
                    {
                        p.Watch?.Dispose();
                        p.Watch = new Timer(_ => Watch(p), null, TimeSpan.FromSeconds(left), Timeout.InfiniteTimeSpan);
                        return;
                    }
                }
                if (upgraded) Close(p, joined ? 1001 : 1008, false); else End(p);
            }

            void Sweep()
            {
                List<Peer> idle = null;
                lock (gate) { if (members.Count > 0 && Now - active > LanLimits.LanRoomIdle) idle = members.Values.ToList(); }
                if (idle != null) foreach (var p in idle) Close(p, 1001, true);
            }

            /// Queues a frame for this peer; past LanLimits.Queue the peer is too far behind and is cut off.
            /// Transient frames (lane 2) are shed silently when past QueueSoft, Queue, or QueueTotal — never disconnecting.
            void Push(Peer p, byte[] data, bool sheddable = false)
            {
                bool wake = false, cancel = false;
                lock (gate)
                {
                    if (p.Closing || p.Ended) return;
                    if (sheddable)
                    {
                        if (p.Queued > LanLimits.QueueSoft || p.Queued + data.Length > LanLimits.Queue || queueTotal + data.Length > LanLimits.QueueTotal)
                            return;
                        p.Out.Enqueue(data);
                        p.Queued += data.Length;
                        queueTotal += data.Length;
                        wake = true;
                    }
                    else if (p.Queued + data.Length > LanLimits.Queue)
                    {
                        cancel = CloseLocked(p, 1013, true);
                        wake = cancel;
                    }
                    else
                    {
                        p.Out.Enqueue(data);
                        p.Queued += data.Length;
                        queueTotal += data.Length;
                        wake = true;
                    }
                }
                if (cancel) CancelStop(p);
                if (wake) Release(p);
            }

            void Send(Peer p, Dictionary<string, object> message) => Push(p, Text(message));

            static void Release(Peer p) { try { p.Wake.Release(); } catch (Exception) { } }
            static void CancelStop(Peer p) { try { p.Stop.Cancel(); } catch (Exception) { } }

            /// A close frame after what is queued (drop: instead of it); the connection ends once it is
            /// written, or after two seconds for a peer that stopped reading.
            void Close(Peer p, int code, bool drop)
            {
                bool started;
                lock (gate) started = CloseLocked(p, code, drop);
                if (started)
                {
                    CancelStop(p);
                    Release(p);
                }
            }

            bool CloseLocked(Peer p, int code, bool drop)
            {
                if (p.Closing || p.Ended) return false;
                p.Closing = true;
                if (drop)
                {
                    queueTotal -= p.Queued;
                    p.Out.Clear();
                    p.Queued = 0;
                }
                p.Out.Enqueue(Frame(0x8, new[] { (byte)(code >> 8), (byte)code }));
                p.CloseTimer?.Dispose();
                p.CloseTimer = new Timer(_ => End(p), null, 2000, Timeout.Infinite);
                return true;
            }

            void End(Peer p)
            {
                bool firstEnd;
                lock (gate)
                {
                    p.Closing = true;
                    firstEnd = !p.Ended;
                    p.Ended = true;
                    p.CloseTimer?.Dispose();
                    p.CloseTimer = null;
                    if (p.Queued > 0)
                    {
                        queueTotal -= p.Queued;
                        p.Queued = 0;
                    }
                    p.Out.Clear();
                }
                if (!firstEnd) return;
                CancelStop(p);
                try { p.Client.Close(); } catch (Exception) { }
                Release(p);
            }

            async Task WriterLoop(Peer p)
            {
                try
                {
                    while (true)
                    {
                        await p.Wake.WaitAsync().ConfigureAwait(false);
                        while (true)
                        {
                            byte[] data;
                            lock (gate)
                            {
                                if (p.Ended) return;
                                if (p.Out.Count == 0) break;
                                data = p.Out.Dequeue();
                                if (data[0] != 0x88)
                                {
                                    p.Queued -= data.Length;
                                    queueTotal -= data.Length;
                                }
                            }
                            await p.Stream.WriteAsync(data, 0, data.Length).ConfigureAwait(false);
                            if (data[0] == 0x88) return;
                        }
                    }
                }
                catch (Exception) { }
                finally
                {
                    End(p);
                    p.ReleaseHandleRef();
                }
            }

            /// One WebSocket message (fragments joined; RFC 6455 control frames validated and handled). Throws Closed.
            async Task<IncomingFrame> Receive(Peer p, int maxFrame, bool allowBinary)
            {
                MemoryStream parts = null;
                int opcode = -1, fragments = 0, controlFrames = 0;
                long size = 0;
                while (true)
                {
                    var head = await p.Reader.Exact(2).ConfigureAwait(false);
                    bool fin = (head[0] & 0x80) != 0, masked = (head[1] & 0x80) != 0;
                    int op = head[0] & 0x0F;
                    long length = head[1] & 0x7F;
                    if ((head[0] & 0x70) != 0 || !masked) { Close(p, 1002, false); throw new Closed(); }
                    // RFC 6455 §5.5: control frames (0x8, 0x9, 0xA) MUST have FIN=1 and payload length <= 125.
                    // Cap interleaved control frames only while a fragmented data message is open (opcode != -1),
                    // and charge incoming Ping/Pong against Throttle so periodic pings never cause a false 1002.
                    if (op >= 0x8)
                    {
                        if ((op != 0x8 && op != 0x9 && op != 0xA) || !fin || length > 125 || (opcode != -1 && ++controlFrames > 64))
                        { Close(p, 1002, false); throw new Closed(); }
                        var cmask = await p.Reader.Exact(4).ConfigureAwait(false);
                        var cdata = await p.Reader.Exact((int)length).ConfigureAwait(false);
                        for (int i = 0; i < cdata.Length; i++) cdata[i] ^= cmask[i & 3];
                        if (op == 0x8) { Close(p, 1000, false); throw new Closed(); }
                        double wait = Throttle(p, (int)length + 6);
                        if (wait > 0) await Task.Delay(TimeSpan.FromSeconds(wait), p.Stop.Token).ConfigureAwait(false);
                        if (p.Closing) throw new Closed();
                        if (op == 0x9) { Push(p, Frame(0xA, cdata)); continue; }
                        continue;   // 0xA Pong
                    }
                    if (length == 126) { var b = await p.Reader.Exact(2).ConfigureAwait(false); length = (b[0] << 8) | b[1]; }
                    else if (length == 127)
                    {
                        var b = await p.Reader.Exact(8).ConfigureAwait(false);
                        if ((b[0] & 0x80) != 0) { Close(p, 1009, false); throw new Closed(); }
                        length = 0;
                        foreach (var x in b) length = (length << 8) | x;
                    }
                    if (op == 0x1 || op == 0x2)
                    {
                        if (opcode != -1 || (op == 0x2 && !allowBinary)) { Close(p, 1002, false); throw new Closed(); }
                        opcode = op;
                    }
                    else if (op != 0x0 || opcode == -1) { Close(p, 1002, false); throw new Closed(); }
                    if (++fragments > LanLimits.MaxFragments) { Close(p, 1002, false); throw new Closed(); }
                    if (length > maxFrame || size + length > maxFrame) { Close(p, 1009, false); throw new Closed(); }
                    var mask = await p.Reader.Exact(4).ConfigureAwait(false);
                    var data = await p.Reader.Exact((int)length).ConfigureAwait(false);
                    for (int i = 0; i < data.Length; i++) data[i] ^= mask[i & 3];
                    byte[] raw;
                    if (fin && fragments == 1)
                    {
                        raw = data;
                    }
                    else
                    {
                        if (parts == null) parts = new MemoryStream();
                        parts.Write(data, 0, data.Length);
                        size += length;
                        if (!fin) continue;
                        raw = parts.ToArray();
                    }
                    if (opcode == 0x2)
                    {
                        lock (gate) p.Heard = Now;
                        return new IncomingFrame { Binary = true, Raw = raw };
                    }
                    string text;
                    try { text = StrictUtf8.GetString(raw); }
                    catch (DecoderFallbackException) { Close(p, 1007, false); throw new Closed(); }
                    lock (gate) p.Heard = Now;
                    return new IncomingFrame { Binary = false, Text = text };
                }
            }

            /// Per-connection rate: past the budget the sender waits (is not read) until the next window.
            static double Throttle(Peer p, int size)
            {
                double now = Now;
                if (now - p.WindowStart > LanLimits.RateWindow) { p.WindowStart = now; p.WindowCount = 0; p.WindowBytes = 0; }
                p.WindowCount++;
                p.WindowBytes += size;
                if (p.WindowCount <= LanLimits.RateMessages && p.WindowBytes <= LanLimits.RateBytes) return 0;
                double wait = Math.Max(0, p.WindowStart + LanLimits.RateWindow - now);
                p.WindowStart = now + wait;
                p.WindowCount = 1;
                p.WindowBytes = size;
                return wait;
            }

            static bool Admit(Dictionary<string, Queue<double>> log, string address, int limit, double seconds)
            {
                double now = Now;
                if (log.Count > 1024) foreach (var k in log.Where(e => e.Value.Count == 0 || now - e.Value.Last() > seconds).Select(e => e.Key).ToList()) log.Remove(k);
                if (!log.TryGetValue(address, out var times)) log[address] = times = new Queue<double>();
                while (times.Count > 0 && now - times.Peek() > seconds) times.Dequeue();
                if (times.Count >= limit) return false;
                times.Enqueue(now);
                return true;
            }

            static string NewId()
            {
                var bytes = new byte[8];
                using (var random = RandomNumberGenerator.Create()) random.GetBytes(bytes);
                return "c" + Hex(bytes);
            }

            void Refuse(Peer p, string why, int code = 1008)
            {
                Send(p, new Dictionary<string, object> { { "t", "error" }, { "e", why } });
                Close(p, code, false);
            }

            static Dictionary<string, object> Parse(string text)
            {
                try { return Json.Parse(text) as Dictionary<string, object> ?? new Dictionary<string, object>(); }
                catch (Exception) { return null; }
            }

            /// The session: info (once), the join, then messages until the connection ends.
            async Task Run(Peer p)
            {
                int preJoinLimit = Math.Min(LanLimits.PreJoinFrame, LanLimits.Frame);
                var first = await Receive(p, preJoinLimit, allowBinary: false).ConfigureAwait(false);
                var join = Parse(first.Text);
                if (join != null && Str(join, "t") == "info")
                {
                    var info = new Dictionary<string, object> { { "t", "info" }, { "v", 2 }, { "salt", salt }, { "name", name }, { "host", Host } };
                    if (proto.HasValue) info["proto"] = proto.Value;
                    Send(p, info);
                    var second = await Receive(p, preJoinLimit, allowBinary: false).ConfigureAwait(false);
                    join = Parse(second.Text);
                }
                if (join == null) { Close(p, 1008, false); return; }
                // Rate-limit join attempts per address BEFORE checking auth or room != expected_room.
                bool admittedJoin;
                lock (gate) admittedJoin = Admit(joins, p.Address, LanLimits.Joins, 60);
                if (!admittedJoin) { Refuse(p, "Too many joins from this address; try again in a minute."); return; }
                string r = Str(join, "room"), auth = Str(join, "auth"), own = Str(join, "own");
                if (Str(join, "t") != "join" || r == null || auth == null || !Hex64.IsMatch(r) || !Hex64.IsMatch(auth) || Sha256(FromHex(auth)) != r)
                { Refuse(p, "The room key does not match this room."); return; }
                if (r != room) { Refuse(p, "This Waffle session is not shared here any more."); return; }
                var ownHash = own != null && own.Length >= 16 && own.Length <= 128 ? Sha256(Encoding.UTF8.GetBytes(own)) : null;
                string refusal = null, id = null;
                List<Peer> others = null;
                lock (gate)
                {
                    bool exists = members.Count > 0;
                    if (exists && !(ownHash != null && ownHash == owner) && !Admit(roomJoins, p.Address, LanLimits.RoomJoins, 600))
                        refusal = "Too many joins into this session from this address; try again in a few minutes.";
                    else
                    {
                        // The owner is the first joiner with an owner token for as long as the session is shared.
                        if (!exists) { if (owner == null) owner = ownHash; active = Now; }
                        bool isOwner = ownHash != null && ownHash == owner;
                        if (exists && members.Count >= LanLimits.Peers + (isOwner ? 2 : 0)) refusal = "full";
                        else
                        {
                            others = members.Values.ToList();
                            id = NewId();
                            members[id] = p;
                            p.Id = id;
                            p.Owner = isOwner;
                            // Queued under the lock (Push never blocks), so no message, join or leave
                            // can reach anyone ahead of these, as on the relay.
                            Send(p, new Dictionary<string, object> {
                                { "t", "joined" }, { "v", 2 }, { "bin", 1 }, { "id", id }, { "peers", others.Select(o => (object)o.Id).ToList() },
                                { "ice", new List<object>() }, { "ttl", 3600 }, { "owner", isOwner },
                            });
                            foreach (var o in others)
                            {
                                Send(o, new Dictionary<string, object> { { "t", "peer" }, { "id", id }, { "joined", true } });
                                Send(o, new Dictionary<string, object> { { "t", "peers" }, { "n", others.Count } });
                            }
                        }
                    }
                }
                if (refusal == "full") { Refuse(p, "This room is full.", 1013); return; }
                if (refusal != null) { Refuse(p, refusal); return; }
                Watch(p);   // the idle timeout from now on
                while (true)
                {
                    var incoming = await Receive(p, LanLimits.Frame, allowBinary: true).ConfigureAwait(false);
                    int size = incoming.Binary ? incoming.Raw.Length : incoming.Text.Length;
                    double wait = Throttle(p, size);
                    if (wait > 0) await Task.Delay(TimeSpan.FromSeconds(wait), p.Stop.Token).ConfigureAwait(false);
                    if (p.Closing) return;
                    if (incoming.Binary)
                    {
                        await ForwardBinary(p, incoming.Raw).ConfigureAwait(false);
                        if (p.Closing) return;
                        continue;
                    }
                    Dictionary<string, object> msg;
                    try { msg = Json.Parse(incoming.Text) as Dictionary<string, object>; } catch (Exception) { continue; }
                    if (msg == null) continue;
                    var kind = Str(msg, "t");
                    if (kind == "m" && Str(msg, "d") is string d) await Forward(p, msg, d).ConfigureAwait(false);
                    else if (kind == "sig" && Str(msg, "d") is string signal && CodePoints(signal) <= LanLimits.Signal && Str(msg, "to") is string to)
                    {
                        Peer other = null;
                        lock (gate) { if (members.TryGetValue(to, out other) && other != p) active = Now; else other = null; }
                        if (other != null)
                        {
                            var sigFrame = Text(new Dictionary<string, object> { { "t", "sig" }, { "from", id }, { "d", signal } });
                            await RoomFor(p, sigFrame.Length).ConfigureAwait(false);
                            if (p.Closing) return;
                            Push(other, sigFrame);
                            await WaitBackpressure(p, new List<Peer> { other }).ConfigureAwait(false);
                        }
                    }
                    else if (kind == "p") Send(p, new Dictionary<string, object> { { "t", "p" } });   // the keepalive's answer, to the sender only: the client finds a stalled connection by it
                    // Attestations and TURN requests: nothing to do here.
                }
            }

            static int CodePoints(string s)
            {
                int n = 0;
                foreach (var c in s) if (!char.IsLowSurrogate(c)) n++;
                return n;
            }

            async Task RoomFor(Peer sender, long bytes)
            {
                double deadline = Now + 2 * LanLimits.Stall;
                while (true)
                {
                    bool over;
                    lock (gate)
                    {
                        if (closed || sender.Closing || sender.Ended) return;
                        over = queueTotal > 0 && queueTotal + bytes > LanLimits.QueueTotal;
                    }
                    if (!over) return;
                    if (Now >= deadline)
                    {
                        Close(sender, 1013, true);
                        throw new Closed();
                    }
                    await Task.Delay(20, sender.Stop.Token).ConfigureAwait(false);
                }
            }

            async Task WaitBackpressure(Peer sender, List<Peer> targets)
            {
                // Stop reading the sender while a recipient is more than QueueSoft behind or all queues
                // together exceed QueueTotal; a recipient staying behind for Stall is cut off, and if
                // total queued bytes stay over QueueTotal past 2 * Stall the sender is cut off.
                double deadline = Now + LanLimits.Stall;
                foreach (var o in targets)
                {
                    while (true)
                    {
                        bool behind;
                        lock (gate)
                        {
                            if (closed || sender.Closing || sender.Ended) return;
                            behind = !o.Closing && !o.Ended && o.Queued > LanLimits.QueueSoft;
                        }
                        if (!behind) break;
                        if (Now >= deadline)
                        {
                            Close(o, 1013, true);
                            break;
                        }
                        await Task.Delay(20, sender.Stop.Token).ConfigureAwait(false);
                    }
                }
                double totalDeadline = deadline + LanLimits.Stall;
                while (true)
                {
                    bool overTotal;
                    lock (gate)
                    {
                        if (closed || sender.Closing || sender.Ended) return;
                        overTotal = queueTotal > LanLimits.QueueTotal;
                    }
                    if (!overTotal) return;
                    if (Now >= totalDeadline)
                    {
                        Close(sender, 1013, true);
                        throw new Closed();
                    }
                    await Task.Delay(20, sender.Stop.Token).ConfigureAwait(false);
                }
            }

            /// To everyone else, or to named peers (each once); then wait while a recipient is behind.
            async Task Forward(Peer p, Dictionary<string, object> msg, string d)
            {
                List<Peer> targets;
                lock (gate)
                {
                    if (msg.TryGetValue("to", out var to) && to is List<object> list)
                        targets = list.Take(64).OfType<string>().Distinct().Where(c => c != p.Id && members.ContainsKey(c)).Select(c => members[c]).ToList();
                    else targets = members.Values.Where(o => o != p).ToList();
                    if (targets.Count > 0) active = Now;
                }
                if (targets.Count == 0) return;
                var frame = Text(new Dictionary<string, object> { { "t", "m" }, { "d", d }, { "from", p.Id } });
                await RoomFor(p, (long)frame.Length * targets.Count).ConfigureAwait(false);
                if (p.Closing) return;
                foreach (var o in targets) Push(o, frame);
                await WaitBackpressure(p, targets).ConfigureAwait(false);
            }

            /// Binary routed frame (op=0x2): 4-byte header [0x51, lane(0..3), flags, addrField] + routing CIDs + opaque E2EE payload.
            async Task ForwardBinary(Peer p, byte[] raw)
            {
                if (raw == null || raw.Length < 1 || raw[0] != BinaryMagicVer) { Close(p, 1003, false); return; }
                if (raw.Length < 4) { Close(p, 1002, false); return; }
                byte lane = raw[1], flags = raw[2], addrField = raw[3];
                int mode = flags & 0x03;
                if (lane > 3 || (flags & 0x04) != 0 || (mode != 0x01 && mode != 0x02)) { Close(p, 1002, false); return; }
                int payloadOffset;
                List<string> ids = null;
                if (mode == 0x01)
                {
                    if (addrField != 0) { Close(p, 1002, false); return; }
                    payloadOffset = 4;
                }
                else
                {
                    if (addrField < 1 || addrField > 64) { Close(p, 1002, false); return; }
                    int offset = 4;
                    ids = new List<string>(addrField);
                    var seen = new HashSet<string>(StringComparer.Ordinal);
                    for (int i = 0; i < addrField; i++)
                    {
                        if (offset >= raw.Length) { Close(p, 1002, false); return; }
                        int cidLen = raw[offset++];
                        if (cidLen < 1 || cidLen > 32 || offset + cidLen > raw.Length) { Close(p, 1002, false); return; }
                        for (int j = 0; j < cidLen; j++)
                        {
                            byte b = raw[offset + j];
                            if (b < 0x20 || b > 0x7E) { Close(p, 1002, false); return; }
                        }
                        var cid = Encoding.ASCII.GetString(raw, offset, cidLen);
                        offset += cidLen;
                        if (cid != p.Id && seen.Add(cid)) ids.Add(cid);
                    }
                    payloadOffset = offset;
                }
                if (payloadOffset >= raw.Length) { Close(p, 1002, false); return; }
                List<Peer> targets;
                lock (gate)
                {
                    if (ids == null) targets = members.Values.Where(o => o != p).ToList();
                    else
                    {
                        targets = new List<Peer>(ids.Count);
                        foreach (var cid in ids) if (members.TryGetValue(cid, out var target) && target != p) targets.Add(target);
                    }
                    if (targets.Count > 0) active = Now;
                }
                if (targets.Count == 0) return;
                var senderBytes = Encoding.ASCII.GetBytes(p.Id);
                int payloadLen = raw.Length - payloadOffset;
                var header = new byte[4 + senderBytes.Length];
                header[0] = BinaryMagicVer;
                header[1] = lane;
                header[2] = (byte)((flags & ~0x03) | 0x04);
                header[3] = (byte)senderBytes.Length;
                Buffer.BlockCopy(senderBytes, 0, header, 4, senderBytes.Length);
                var frame = Frame(0x2, header, header.Length, raw, payloadOffset, payloadLen);
                bool sheddable = lane == 2;
                if (!sheddable)
                {
                    await RoomFor(p, (long)frame.Length * targets.Count).ConfigureAwait(false);
                    if (p.Closing) return;
                }
                foreach (var o in targets) Push(o, frame, sheddable);
                if (!sheddable) await WaitBackpressure(p, targets).ConfigureAwait(false);
            }

            /// The connection ended: it leaves the room (announced), waits up to 2s for WriterLoop to drain,
            /// and only then returns its connection/per-address slots.
            async Task Finish(Peer p)
            {
                List<Peer> others = null;
                string id;
                bool closing, upgraded;
                Task writer;
                lock (gate)
                {
                    p.Finished = true;
                    p.Watch?.Dispose();
                    p.Watch = null;
                    id = p.Id;
                    if (id != null && members.Remove(id)) others = members.Values.ToList();
                    closing = p.Closing || p.Ended;
                    upgraded = p.Upgraded;
                    writer = p.WriterTask;
                    if (others != null)
                        foreach (var o in others)
                        {
                            Send(o, new Dictionary<string, object> { { "t", "peer" }, { "id", id }, { "joined", false } });
                            Send(o, new Dictionary<string, object> { { "t", "peers" }, { "n", others.Count - 1 } });
                        }
                }
                if (!closing && upgraded) Close(p, 1000, false);
                else if (!closing) End(p);
                if (writer != null)
                {
                    try { await Task.WhenAny(writer, Task.Delay(2000)).ConfigureAwait(false); }
                    catch (Exception) { }
                }
                End(p);
                bool disposeSessionStop;
                lock (gate)
                {
                    all.Remove(p);
                    if (p.Counted)
                    {
                        p.Counted = false;
                        if (byAddress.TryGetValue(p.Address, out var n) && n > 1) byAddress[p.Address] = n - 1; else byAddress.Remove(p.Address);
                    }
                    p.Watch?.Dispose();
                    p.Watch = null;
                    disposeSessionStop = closed && all.Count == 0;
                }
                p.ReleaseHandleRef();
                if (disposeSessionStop) DisposeSessionStop();
            }
        }
    }
}
