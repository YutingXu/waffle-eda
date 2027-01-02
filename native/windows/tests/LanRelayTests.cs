// The Windows LAN listener (src/Core/LanRelay.cs): which adapters count as this network, the bridge
// actions through Host, and --lan-relay, the driver that native/tests/lan_relay.py runs its
// conformance suite against (the same suite as the macOS and Linux listeners).
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;

namespace Waffle.Windows.Tests
{
    sealed class FakeDiscovery : ILanDiscovery
    {
        public string Advertised;
        public bool Withdrawn, Fail;
        public IList<LanFound> Found = new List<LanFound>();
        public bool Advertise(string name, int port) { Advertised = name + ":" + port; Withdrawn = false; return true; }
        public void Withdraw() => Withdrawn = true;
        public IList<LanFound> Browse(TimeSpan timeout) { if (Fail) throw new InvalidOperationException("DnsServiceBrowse failed: 1"); return Found; }
    }

    static partial class Program
    {
        /// The driver contract of native/tests/lan_relay.py: argv ROOM SALT; WAFFLE_LAN_LIMITS, WAFFLE_LAN_PROTO;
        /// prints PORT and REPLY lines; "host ID" lines call lanHost, any other line stops (REPLY, STOPPED).
        static int LanRelayDriver(string room, string salt)
        {
            var limits = Environment.GetEnvironmentVariable("WAFFLE_LAN_LIMITS");
            if (!string.IsNullOrEmpty(limits))
                foreach (var pair in (Dictionary<string, object>)Json.Parse(limits))
                    if (!(pair.Value is double value) || !LanLimits.Set(pair.Key, value)) { Console.WriteLine("ERROR limit " + pair.Key); return 1; }
            int? proto = null;
            var rawProto = Environment.GetEnvironmentVariable("WAFFLE_LAN_PROTO");
            if (!string.IsNullOrEmpty(rawProto))
            {
                if (!int.TryParse(rawProto, out var parsedProto)) { Console.WriteLine("ERROR proto " + rawProto); return 1; }
                proto = parsedProto;
            }
            var lan = new LanRelay(loopbackOnly: true);
            Dictionary<string, object> started;
            try { started = lan.Start(room, salt, "Board  review", proto: proto); }
            catch (HostError e) { Console.WriteLine("ERROR " + e.Message); return 1; }
            Console.WriteLine("PORT " + started["port"] + " " + started["name"]);
            Console.WriteLine("REPLY " + Json.Write(started));
            Console.Out.Flush();
            string line;
            while ((line = Console.ReadLine()) != null && line.StartsWith("host ", StringComparison.Ordinal))
            {
                Console.WriteLine("REPLY " + Json.Write(lan.SetHost(line.Substring(5))));
                Console.Out.Flush();
            }
            Console.WriteLine("REPLY " + Json.Write(lan.Stop()));
            Console.WriteLine("STOPPED");
            Console.Out.Flush();
            return 0;
        }

        static LanInterface Adapter(string name, string description, NetworkInterfaceType type, bool hardware, bool gateway, params string[] addresses) =>
            new LanInterface { Name = name, Description = description, Type = type, Up = true, Hardware = hardware, Gateway = gateway,
                               Addresses = addresses.Select(a => IPAddress.Parse(a)).ToList() };

        static bool LanListening(int port)
        {
            try { using (var c = new TcpClient()) { c.Connect(IPAddress.Loopback, port); return true; } }
            catch (SocketException) { return false; }
        }

        static void LanTests(string scratch)
        {
            group = "lan";
            var adapters = new List<LanInterface> {
                Adapter("Wi-Fi", "Intel(R) Wi-Fi 6 AX201 160MHz", NetworkInterfaceType.Wireless80211, true, false, "192.168.1.20", "fe80::1", "fd12:3456::7"),
                Adapter("Ethernet", "Realtek PCIe GbE Family Controller", NetworkInterfaceType.Ethernet, true, true, "203.0.113.9", "10.1.2.3"),
                Adapter("vEthernet (WSL)", "Hyper-V Virtual Ethernet Adapter", NetworkInterfaceType.Ethernet, false, false, "172.20.0.1"),
                // Named virtual even where Windows would call it hardware.
                Adapter("vEthernet (Default Switch)", "Hyper-V Virtual Ethernet Adapter #2", NetworkInterfaceType.Ethernet, true, false, "172.21.0.1"),
                Adapter("OpenVPN", "TAP-Windows Adapter V9", NetworkInterfaceType.Ethernet, true, true, "10.8.0.6"),
                Adapter("wg0", "WireGuard Tunnel", NetworkInterfaceType.Unknown, false, true, "10.66.0.2"),
                Adapter("Tailscale", "Tailscale Tunnel", NetworkInterfaceType.Unknown, false, false, "100.101.102.103"),
                Adapter("VirtualBox Host-Only Network", "VirtualBox Host-Only Ethernet Adapter", NetworkInterfaceType.Ethernet, true, false, "192.168.56.1"),
                Adapter("Bluetooth Network Connection", "Bluetooth Device (Personal Area Network)", NetworkInterfaceType.Ethernet, true, false, "192.168.44.1"),
                Adapter("Local Area Connection* 2", "Microsoft Wi-Fi Direct Virtual Adapter", NetworkInterfaceType.Wireless80211, true, false, "192.168.137.1"),
                Adapter("Loopback Pseudo-Interface 1", "Software Loopback Interface 1", NetworkInterfaceType.Loopback, false, false, "127.0.0.1", "::1"),
                Adapter("Cellular", "Mobile Broadband", NetworkInterfaceType.Wwanpp, true, true, "10.200.0.4"),
            };
            var down = Adapter("Ethernet 2", "ASIX USB Ethernet", NetworkInterfaceType.Ethernet, true, false, "192.168.9.9");
            down.Up = false;
            adapters.Add(down);
            // ISP CGNAT on physical NIC and CGNAT on generic VPN must never be detected as Tailscale.
            adapters.Add(Adapter("Ethernet 3", "Intel I225-V", NetworkInterfaceType.Ethernet, true, false, "100.64.12.34"));
            adapters.Add(Adapter("Tailscale IPv6", "Tailscale Tunnel", NetworkInterfaceType.Unknown, false, false, "fd7a:115c:a1e0::42"));
            var lanOnly = LanNetworks.Addresses(adapters, includeTailscale: false);
            Check(lanOnly.SequenceEqual(new[] { "10.1.2.3", "192.168.1.20", "fd12:3456::7" }),
                  "private addresses of physical Wi-Fi and Ethernet only (includeTailscale: false); default gateway first, IPv4 before IPv6: " + string.Join(",", lanOnly));
            var withTailscale = LanNetworks.Addresses(adapters);
            Check(withTailscale.SequenceEqual(new[] { "10.1.2.3", "192.168.1.20", "fd12:3456::7", "100.101.102.103", "fd7a:115c:a1e0::42" }),
                  "physical LAN first, then strictly detected Tailscale IPv4/IPv6 (never ISP CGNAT): " + string.Join(",", withTailscale));
            Check(LanNetworks.Addresses(adapters.Where(a => a.Name.StartsWith("vEthernet") || a.Name == "OpenVPN" || a.Name == "wg0").ToList()).Count == 0,
                  "Hyper-V, WSL and generic VPN adapters alone are no local network");
            Check(LanNetworks.Private(IPAddress.Parse("172.31.255.1")) && !LanNetworks.Private(IPAddress.Parse("172.32.0.1")) &&
                  !LanNetworks.Private(IPAddress.Parse("100.64.0.1")) && !LanNetworks.Private(IPAddress.Parse("169.254.1.1")) &&
                  !LanNetworks.Private(IPAddress.Parse("::ffff:192.168.1.1")) && !LanNetworks.Private(IPAddress.Parse("fe80::1")) &&
                  !LanNetworks.Private(IPAddress.Parse("fd7a:115c:a1e0::1")) &&
                  LanNetworks.Private(IPAddress.Parse("fd00::1")) && !LanNetworks.Private(IPAddress.Parse("2001:db8::1")), "private ranges (Tailscale IPv6 excluded)");
            Check(LanNetworks.TailscaleIp(IPAddress.Parse("100.64.0.0")) && LanNetworks.TailscaleIp(IPAddress.Parse("100.127.255.255")) &&
                  LanNetworks.TailscaleIp(IPAddress.Parse("fd7a:115c:a1e0::1")) && !LanNetworks.TailscaleIp(IPAddress.Parse("100.63.255.255")) &&
                  !LanNetworks.TailscaleIp(IPAddress.Parse("100.128.0.0")) && !LanNetworks.TailscaleIp(IPAddress.Parse("fd7a:115c:a1e1::1")),
                  "Tailscale IPv4/IPv6 ranges");

            // CIDR allowlist/blocklist precedence & IPv4-mapped IPv6 normalization.
            var allowCidrs = LanNetworks.ParseCidrs(new[] { "10.0.0.0/8", "fd7a:115c:a1e0::/48", "::ffff:192.168.1.0/120" });
            var blockCidrs = LanNetworks.ParseCidrs(new[] { "10.1.2.0/24", "fd7a:115c:a1e0:1::/64" });
            Check(LanNetworks.AllowedByCidrs(IPAddress.Parse("10.1.3.9"), allowCidrs, blockCidrs), "CIDR allowlist matches");
            Check(!LanNetworks.AllowedByCidrs(IPAddress.Parse("10.1.2.9"), allowCidrs, blockCidrs), "CIDR blocklist overrides allowlist");
            Check(!LanNetworks.AllowedByCidrs(IPAddress.Parse("::ffff:10.1.2.9"), allowCidrs, blockCidrs), "IPv4-mapped IPv6 cannot bypass IPv4 blocklist");
            Check(LanNetworks.AllowedByCidrs(IPAddress.Parse("192.168.1.55"), allowCidrs, blockCidrs), "::ffff:/120 normalizes to IPv4");
            Check(LanNetworks.AllowedByCidrs(IPAddress.Parse("fd7a:115c:a1e0:2::1"), allowCidrs, blockCidrs), "IPv6 allowlist matches");
            Check(!LanNetworks.AllowedByCidrs(IPAddress.Parse("fd7a:115c:a1e0:1::1"), allowCidrs, blockCidrs), "IPv6 blocklist overrides allowlist");
            Check(LanNetworks.AllowedByCidrs(IPAddress.Loopback, allowCidrs, LanNetworks.ParseCidrs(new[] { "127.0.0.0/8" }), allowLoopback: true), "loopback allowed in LAN mode");
            Check(!LanNetworks.AllowedByCidrs(null, null, blockCidrs), "null IP fails closed when blockCidrs is non-empty");
            Check(!LanNetworks.AllowedByCidrs(null, allowCidrs, null), "null IP fails closed when allowCidrs is non-empty");
            Check(LanNetworks.AllowedByCidrs(null, null, null), "null IP allowed only when both allow and block lists are empty");
            Throws(() => LanNetworks.ParseCidrs(new[] { "10.0.0.1/99" }), "Invalid CIDR", "invalid CIDR throws HostError");
            Throws(() => LanNetworks.ParseCidrs(new[] { "10.1/16" }), "Invalid CIDR", "non-canonical 2-part IPv4 CIDR rejected");
            Throws(() => LanNetworks.ParseCidrs(new[] { "12345" }), "Invalid CIDR", "integer IPv4 CIDR rejected");

            // What a search found becomes the sessions every host lists.
            var sessions = LanRelay.Sessions(new[] {
                new LanFound { Name = "board review", Address = "192.168.1.20", Port = 48765 },
                new LanFound { Name = "Board review", Address = "fe80::1", Port = 48765 },
                new LanFound { Name = "Board review", Address = "fd12::5", Port = 48765 },
                new LanFound { Name = "Board review", Address = "192.168.1.21", Port = 48765 },
                new LanFound { Name = "Board review", Address = "192.168.1.21", Port = 48765 },
                new LanFound { Name = "Analog", Address = "not an address", Port = 1 },
                new LanFound { Name = "Analog", Address = "10.0.0.2", Port = 0 },
            });
            Check(Json.Write(sessions) == "[{\"address\":\"192.168.1.20\",\"name\":\"board review\",\"port\":48765}," +
                  "{\"address\":\"192.168.1.21\",\"name\":\"Board review\",\"port\":48765},{\"address\":\"fd12::5\",\"name\":\"Board review\",\"port\":48765}]",
                  "sessions by name, IPv4 first, no link-local, no repeats: " + Json.Write(sessions));

            var room = new string('a', 64);
            var salt = new string('S', 22);
            var relay = new LanRelay(loopbackOnly: true);
            Throws(() => relay.Start("nope", salt, "x"), "Not a session id.", "a bad session id");
            Throws(() => relay.Start(room, "short", "x"), "Not a session salt.", "a bad salt");
            Throws(() => relay.Start(room, salt, "x", proto: -1), "Invalid protocol version.", "lanStart rejects negative proto");
            Throws(() => relay.Start(room, salt, "x", proto: 100), "Invalid protocol version.", "lanStart rejects proto > 99");
            Throws(() => new LanRelay(null, () => adapters.Where(a => !a.Hardware)).Start(room, salt, "x", includeTailscale: false), "not on a local network", "no physical adapter when Tailscale disabled");
            Throws(() => relay.Start(room, salt, "x", allowCidrs: new[] { "not-a-cidr" }), "Invalid CIDR", "lanStart rejects bad allowCidrs");
            Throws(() => new LanRelay().Start(room, salt, "x"), "not on a local network", "a relay given no adapters finds no network");

            var fake = new FakeDiscovery();
            relay = new LanRelay(fake, null, loopbackOnly: true);
            var started = relay.Start(room, salt, "  Board \n review  ");
            var port = (int)started["port"];
            Check(Json.Write(started) == "{\"addresses\":[],\"advertised\":true,\"name\":\"Board review\",\"port\":" + port + ",\"primary\":null}",
                  "lanStart's reply: " + Json.Write(started));
            Check(fake.Advertised == "Board review:" + port, "announced with the session name and port only");
            Check(LanListening(port), "listening on loopback");
            Check(Json.Write(relay.SetHost("peer-0123")) == "{\"ok\":true}", "lanHost");
            Check(Json.Write(relay.Stop()) == "{\"stopped\":true}" && fake.Withdrawn, "lanStop withdraws the announcement");
            Check(!LanListening(port), "nothing listens after lanStop");
            Check(Json.Write(relay.SetHost("peer-0123")) == "{\"ok\":false}", "lanHost with nothing shared");
            fake.Found = new List<LanFound> { new LanFound { Name = "Bench", Address = "192.168.1.30", Port = 48765 } };
            Check(Json.Write(relay.Browse()) == "{\"sessions\":[{\"address\":\"192.168.1.30\",\"name\":\"Bench\",\"port\":48765}]}", "lanBrowse's reply");
            fake.Fail = true;
            Throws(() => relay.Browse(), "type the host's address", "a failed search asks for the address");
            Throws(() => new LanRelay().Browse(), "type the host's address", "without DNS-SD, Find Sessions asks for the address");

            // Through the bridge: the replies, and a reloaded page stops the listener.
            var ui = new FakeUi();
            var host = new Host(new PortableFs(), ui, new FakeGit(), Directory.CreateDirectory(Path.Combine(scratch, "lan-support")).FullName, testTranslators);
            fake = new FakeDiscovery();
            host.Lan = new LanRelay(fake, null, loopbackOnly: true);
            host.Receive(Policy.PageUri, Msg("id", 1, "action", "lanStart", "room", room, "salt", salt, "name", "Bench"));
            host.WaitForCollab();
            var reply = ui.Last;
            var result = reply["result"] as Dictionary<string, object>;
            Check(reply["error"] == null && result != null && (string)result["name"] == "Bench" && result.ContainsKey("primary"), "lanStart through the bridge");
            port = result == null ? 0 : (int)(double)result["port"];
            host.Receive(Policy.PageUri, Msg("id", 2, "action", "lanHost", "host", "peer-0123"));
            host.WaitForCollab();
            Check(Json.Write(ui.Last["result"]) == "{\"ok\":true}", "lanHost through the bridge");
            host.PageGone();
            host.WaitForCollab();
            Check(!host.Lan.Running && !LanListening(port) && fake.Withdrawn, "a reloaded page stops the listener and its announcement");
            host.Receive(Policy.PageUri, Msg("id", 3, "action", "lanStop"));
            host.WaitForCollab();
            Check(Json.Write(ui.Last["result"]) == "{\"stopped\":true}", "lanStop through the bridge");
            host.Receive(Policy.PageUri, Msg("id", 4, "action", "lanBrowse"));
            Check(Json.Write(ui.Last["result"]) == "{\"sessions\":[]}", "lanBrowse through the bridge");
            host.Receive(Policy.PageUri, Msg("id", 5, "action", "lanStart", "room", "x", "salt", salt, "name", "Bench"));
            host.WaitForCollab();
            Check((string)ui.Last["error"] == "Not a session id.", "lanStart's errors reach the page");
            int badProtoId = 6;
            foreach (var badProto in new object[] { -1.0, 100.0, 1.5, "6", true })
            {
                host.Receive(Policy.PageUri, Msg("id", badProtoId++, "action", "lanStart", "room", room, "salt", salt, "name", "Bench", "proto", badProto));
                host.WaitForCollab();
                Check((string)ui.Last["error"] == "Invalid protocol version.", "lanStart rejects invalid proto through the bridge: " + badProto);
            }
            host.Receive(Policy.PageUri, Msg("id", badProtoId++, "action", "lanStart", "room", room, "salt", salt, "name", "Bench", "proto", 6.0));
            host.WaitForCollab();
            Check(ui.Last["error"] == null && ui.Last["result"] is Dictionary<string, object>, "lanStart accepts valid proto=6 through the bridge");
            host.Receive(Policy.PageUri, Msg("id", badProtoId++, "action", "lanStart", "room", room, "salt", salt, "name", "Bench", "proto", 0.0));
            host.WaitForCollab();
            Check(ui.Last["error"] == null && ui.Last["result"] is Dictionary<string, object>, "lanStart accepts proto=0 (omitted) through the bridge");
            host.Receive(Policy.PageUri, Msg("id", badProtoId++, "action", "lanStop"));
            host.WaitForCollab();
            host.Closing();
            LanSocketTests(scratch, room, salt);
        }

        static Dictionary<string, object> Await(Func<Dictionary<string, object>> found, string what)
        {
            var until = DateTime.UtcNow.AddSeconds(5);
            while (DateTime.UtcNow < until)
            {
                var hit = found();
                if (hit != null) return hit;
                System.Threading.Thread.Sleep(10);
            }
            Check(false, what + " (timed out)");
            return null;
        }

        /// The host's WebSocket for the page (LanSockets.cs): only ws:// to loopback or a private address,
        /// against the C# listener itself on loopback, and through the bridge actions.
        static void LanSocketTests(string scratch, string room, string salt)
        {
            group = "lan sockets";
            Check(LanSockets.Target("ws://127.0.0.1:48765").ToString() == "ws://127.0.0.1:48765/" &&
                  LanSockets.Target("ws://192.168.1.20:48765/").ToString() == "ws://192.168.1.20:48765/" &&
                  LanSockets.Target("ws://[fd12::7]:48765").ToString() == "ws://[fd12::7]:48765/", "loopback and private addresses");
            foreach (var url in new[] { "wss://192.168.1.20:48765", "http://192.168.1.20:48765", "ws://8.8.8.8:48765", "ws://203.0.113.9:48765",
                                        "ws://example.com:48765", "ws://192.168.1.20:48765/x", "ws://192.168.1.20:48765/?q", "ws://a:b@192.168.1.20:48765",
                                        "ws://[fe80::1]:48765", "ws://169.254.1.1:48765", "javascript:1", "", null })
                Throws(() => LanSockets.Target(url), "only to ws:// addresses", "refused: " + url);

            var relay = new LanRelay(loopbackOnly: true);
            var port = (int)relay.Start(room, salt, "Bench")["port"];
            var events = new List<Dictionary<string, object>>();
            Action<Dictionary<string, object>> collect = e => { lock (events) events.Add(e); };
            Func<string, Dictionary<string, object>> message = t => { lock (events) return events.FirstOrDefault(e => (string)e["event"] == "message" && ((string)e["data"]).Contains("\"t\":\"" + t + "\"")); };
            var sockets = new LanSockets();
            var id = sockets.Connect("ws://127.0.0.1:" + port, collect).GetAwaiter().GetResult();
            sockets.Run(id);
            Check(sockets.Send(id, "{\"t\":\"info\"}"), "send");
            var info = Await(() => message("info"), "info through the host's socket");
            Check(info != null && ((string)info["data"]).Contains("\"name\":\"Bench\"") && !((string)info["data"]).Contains("\"proto\"") && (int)info["socket"] == id && (string)info["type"] == "lanSocket", "the listener answers info without proto when unset");
            Check(Await(() => { lock (events) return events.FirstOrDefault(e => (string)e["event"] == "drain"); }, "drain") != null, "a sent message is reported as drained");
            sockets.Send(id, "{\"t\":\"info\"}");   // a second info is no join: refused and closed
            var remoteClose = Await(() => { lock (events) return events.FirstOrDefault(e => (string)e["event"] == "close"); }, "close");
            Check(remoteClose != null && sockets.Count == 0 && remoteClose.TryGetValue("code", out var closeCode) && (int)closeCode == 1008,
                  "the listener's close code reaches the page");

            // Oversized frame and invalid base64 on Send() close the socket with error + close (no bufferedAmount leak).
            var savedMaxMsg = LanSockets.MaxMessage;
            try
            {
                LanSockets.MaxMessage = 32;
                var overEvents = new List<Dictionary<string, object>>();
                var overId = sockets.Connect("ws://127.0.0.1:" + port, e => { lock (overEvents) overEvents.Add(e); }).GetAwaiter().GetResult();
                sockets.Run(overId);
                Check(!sockets.Send(overId, new string('x', 64)), "oversized Send returns false");
                var overErr = Await(() => { lock (overEvents) return overEvents.FirstOrDefault(e => (string)e["event"] == "error"); }, "oversized error");
                var overClose = Await(() => { lock (overEvents) return overEvents.FirstOrDefault(e => (string)e["event"] == "close"); }, "oversized close");
                Check(overErr != null && overClose != null && overClose.TryGetValue("code", out var overCode) && (int)overCode == 1009 && sockets.Count == 0,
                      "oversized Send closes socket with 1009 + error event");
            }
            finally { LanSockets.MaxMessage = savedMaxMsg; }
            var badB64Events = new List<Dictionary<string, object>>();
            var badB64Id = sockets.Connect("ws://127.0.0.1:" + port, e => { lock (badB64Events) badB64Events.Add(e); }).GetAwaiter().GetResult();
            sockets.Run(badB64Id);
            Check(!sockets.Send(badB64Id, "not-valid-base64!!!", binary: true), "invalid base64 Send returns false");
            var badB64Err = Await(() => { lock (badB64Events) return badB64Events.FirstOrDefault(e => (string)e["event"] == "error"); }, "invalid base64 error");
            var badB64Close = Await(() => { lock (badB64Events) return badB64Events.FirstOrDefault(e => (string)e["event"] == "close"); }, "invalid base64 close");
            Check(badB64Err != null && badB64Close != null && badB64Close.TryGetValue("code", out var badB64Code) && (int)badB64Code == 1002 && sockets.Count == 0,
                  "invalid base64 Send closes socket with 1002 + error event");
            try { sockets.Connect("ws://127.0.0.1:9", collect).GetAwaiter().GetResult(); Check(false, "nothing listens on port 9"); }
            catch (HostError e) { Check(e.Message.StartsWith("No Waffle session answered at 127.0.0.1:9"), "nothing answered: " + e.Message); }

            // Through the bridge: lanConnect replies with the socket; lanSend, events; a reload closes them all.
            var ui = new FakeUi();
            var host = new Host(new PortableFs(), ui, new FakeGit(), Directory.CreateDirectory(Path.Combine(scratch, "lan-socket-support")).FullName, testTranslators);
            host.Receive(Policy.PageUri, Msg("id", 1, "action", "lanConnect", "url", "ws://127.0.0.1:" + port));
            Func<int, Dictionary<string, object>> reply = n => { lock (ui.Posts) return ui.Posts.FirstOrDefault(p => p.TryGetValue("id", out var v) && v is double d && d == n); };
            var connected = Await(() => reply(1), "lanConnect's reply");
            var socket = connected?["result"] as Dictionary<string, object>;
            Check(socket != null && socket["socket"] is double, "lanConnect: {socket}");
            if (socket != null)
            {
                host.Receive(Policy.PageUri, Msg("action", "lanSend", "socket", socket["socket"], "data", "{\"t\":\"info\"}"));
                Check(Await(() => { lock (ui.Posts) return ui.Posts.FirstOrDefault(p => Equals(p.GetValueOrDefault("type"), "lanSocket") && Equals(p.GetValueOrDefault("event"), "message")); },
                            "a message event") != null, "the page gets the listener's answer");
                host.Receive(Policy.PageUri, Msg("action", "lanSend", "socket", 99.0, "data", "x"));   // no such socket: ignored
            }
            host.Receive(Policy.PageUri, Msg("id", 2, "action", "lanConnect", "url", "ws://8.8.8.8:48765"));
            var refused = Await(() => reply(2), "refused lanConnect");
            Check(refused != null && ((string)refused["error"]).Contains("only to ws:// addresses"), "lanConnect refuses other addresses");
            host.Receive(Policy.PageUri, Msg("id", 3, "action", "lanConnect", "url", "ws://127.0.0.1:" + port));
            Await(() => reply(3), "a second socket");
            int before;
            lock (ui.Posts) before = ui.Posts.Count;
            host.PageGone();
            System.Threading.Thread.Sleep(300);
            lock (ui.Posts) Check(ui.Posts.Skip(before).All(p => !Equals(p.GetValueOrDefault("type"), "lanSocket")), "a reloaded page hears nothing from its old sockets");
            // Tailscale targets and CIDR filters on LanSockets.Target.
            Check(LanSockets.Target("ws://100.101.102.103:48765/", includeTailscale: true).ToString() == "ws://100.101.102.103:48765/" &&
                  LanSockets.Target("ws://[fd7a:115c:a1e0::1]:48765/", includeTailscale: true).ToString() == "ws://[fd7a:115c:a1e0::1]:48765/",
                  "Tailscale addresses allowed when includeTailscale is true");
            Throws(() => LanSockets.Target("ws://100.101.102.103:48765/", includeTailscale: false), "only to ws:// addresses", "Tailscale IPv4 refused when disabled");
            Throws(() => LanSockets.Target("ws://[fd7a:115c:a1e0::1]:48765/", includeTailscale: false), "only to ws:// addresses", "Tailscale IPv6 refused when disabled");
            Throws(() => LanSockets.Target("ws://192.168.1.20:48765/", true, null, LanNetworks.ParseCidrs(new[] { "192.168.1.0/24" })),
                   "Blocked by collaboration access policy.", "blockCidrs enforced on LanSockets.Target");

            // Binary routed frame (op=0x2, magic 0x51) round-trip through LanSockets + LanRelay.
            var binEventsA = new List<Dictionary<string, object>>();
            var binEventsB = new List<Dictionary<string, object>>();
            var auth = new string('1', 64);
            string binRoom;
            using (var sha = System.Security.Cryptography.SHA256.Create())
            {
                var authBytes = new byte[32];
                for (int i = 0; i < 32; i++) authBytes[i] = 0x11;
                binRoom = string.Concat(sha.ComputeHash(authBytes).Select(b => b.ToString("x2")));
            }
            var binRelay = new LanRelay(loopbackOnly: true);
            var binPort = (int)binRelay.Start(binRoom, salt, "BinTest")["port"];
            var binSockets = new LanSockets();
            var sA = binSockets.Connect("ws://127.0.0.1:" + binPort, e => { lock (binEventsA) binEventsA.Add(e); }).GetAwaiter().GetResult();
            var sB = binSockets.Connect("ws://127.0.0.1:" + binPort, e => { lock (binEventsB) binEventsB.Add(e); }).GetAwaiter().GetResult();
            binSockets.Run(sA); binSockets.Run(sB);
            var joinMsg = "{\"t\":\"join\",\"room\":\"" + binRoom + "\",\"auth\":\"" + auth + "\",\"v\":2}";
            binSockets.Send(sA, joinMsg); binSockets.Send(sB, joinMsg);
            Check(Await(() => { lock (binEventsA) return binEventsA.FirstOrDefault(e => Equals(e.GetValueOrDefault("event"), "message") && ((string)e["data"]).Contains("\"joined\"")); }, "sA joined") != null, "sA joined");
            Check(Await(() => { lock (binEventsB) return binEventsB.FirstOrDefault(e => Equals(e.GetValueOrDefault("event"), "message") && ((string)e["data"]).Contains("\"joined\"")); }, "sB joined") != null, "sB joined");
            var binOut = new byte[] { 0x51, 0x01, 0x01 | 0x08, 0x00, 0xCA, 0xFE, 0xBA, 0xBE };
            Check(binSockets.Send(sA, Convert.ToBase64String(binOut), binary: true), "send binary frame");
            var binIn = Await(() => { lock (binEventsB) return binEventsB.FirstOrDefault(e => Equals(e.GetValueOrDefault("event"), "message") && Equals(e.GetValueOrDefault("binary"), true)); }, "binary frame received");
            Check(binIn != null, "peer received binary op=0x2 frame");
            if (binIn != null)
            {
                var raw = Convert.FromBase64String((string)binIn["data"]);
                int senderLen = raw.Length > 3 ? raw[3] : 0;
                Check(raw.Length == 4 + senderLen + 4 && raw[0] == 0x51 && raw[1] == 0x01 && raw[2] == (0x04 | 0x08) &&
                      raw[4 + senderLen] == 0xCA && raw[4 + senderLen + 3] == 0xBE, "binary header HAS_SENDER + COMPRESSED + payload intact");
            }
            binSockets.CloseAll();
            binRelay.Stop();

            // SshTunnels strict target validation & argv builder.
            group = "ssh tunnels";
            Check(SshTunnels.NormalizeTarget("dgx", null, 48765) == "dgx", "bare alias");
            Check(SshTunnels.NormalizeTarget("gpu_box", null, 48765) == "gpu_box", "underscore SSH alias");
            Check(SshTunnels.NormalizeTarget("alice@dgx.ts.net", 2222, 48765) == "alice@dgx.ts.net", "user@host");
            Check(SshTunnels.NormalizeTarget("alice@[fd7a:115c:a1e0::1]", 22, 48765) == "alice@fd7a:115c:a1e0::1", "bracketed IPv6");
            Check(SshTunnels.NormalizeTarget("alice@fd7a:115c:a1e0::1", null, 48765) == "alice@fd7a:115c:a1e0::1", "bare IPv6");
            foreach (var bad in new[] { "", null, "-oProxyCommand=id", "alice@-bad", "dgx;id", "dgx name", "a..b", "a@b@c", "alice@[not-v6]" })
                Throws(() => SshTunnels.NormalizeTarget(bad, null, 48765), "Invalid SSH", "refused SSH target: " + (bad ?? "null"));
            Throws(() => SshTunnels.NormalizeTarget("dgx", 0, 48765), "Invalid SSH port.", "sshPort 0 refused");
            Throws(() => SshTunnels.NormalizeTarget("dgx", 70000, 48765), "Invalid SSH port.", "sshPort > 65535 refused");
            Throws(() => SshTunnels.NormalizeTarget("dgx", null, 0), "Invalid remote port.", "remotePort 0 refused");
            var sshArgs = SshTunnels.BuildArguments("alice@dgx", 2222, 51234, 48765);
            Check(sshArgs.Contains("-N") && sshArgs.Contains("-T") && sshArgs.Contains("BatchMode=yes") &&
                  sshArgs.Contains("ExitOnForwardFailure=yes") && sshArgs.Contains("-p") && sshArgs.Contains("2222") &&
                  sshArgs.Skip(sshArgs.Count - 4).SequenceEqual(new[] { "-L", "127.0.0.1:51234:127.0.0.1:48765", "--", "alice@dgx" }),
                  "BuildArguments emits safe non-shell OpenSSH argv: " + string.Join(" ", sshArgs));

            // Optional proto (1..99) is included in info; 0 omits it.
            var protoRelay = new LanRelay(loopbackOnly: true);
            var protoPort = (int)protoRelay.Start(room, salt, "Proto6", proto: 6)["port"];
            var protoEvents = new List<Dictionary<string, object>>();
            var protoSock = sockets.Connect("ws://127.0.0.1:" + protoPort, e => { lock (protoEvents) protoEvents.Add(e); }).GetAwaiter().GetResult();
            sockets.Run(protoSock);
            sockets.Send(protoSock, "{\"t\":\"info\"}");
            var protoInfo = Await(() => { lock (protoEvents) return protoEvents.FirstOrDefault(e => (string)e["event"] == "message" && ((string)e["data"]).Contains("\"t\":\"info\"")); }, "proto=6 info");
            Check(protoInfo != null && ((string)protoInfo["data"]).Contains("\"proto\":6"), "proto=6 included in pre-join info: " + (protoInfo?["data"] ?? "null"));
            sockets.Close(protoSock, false);
            var proto0Port = (int)protoRelay.Start(room, salt, "Proto0", proto: 0)["port"];
            var proto0Events = new List<Dictionary<string, object>>();
            var proto0Sock = sockets.Connect("ws://127.0.0.1:" + proto0Port, e => { lock (proto0Events) proto0Events.Add(e); }).GetAwaiter().GetResult();
            sockets.Run(proto0Sock);
            sockets.Send(proto0Sock, "{\"t\":\"info\"}");
            var proto0Info = Await(() => { lock (proto0Events) return proto0Events.FirstOrDefault(e => (string)e["event"] == "message" && ((string)e["data"]).Contains("\"t\":\"info\"")); }, "proto=0 info");
            Check(proto0Info != null && !((string)proto0Info["data"]).Contains("\"proto\""), "proto=0 omitted from pre-join info: " + (proto0Info?["data"] ?? "null"));
            sockets.Close(proto0Sock, false);
            protoRelay.Stop();

            host.Closing();
            relay.Stop();
        }
    }
}
