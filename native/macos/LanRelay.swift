// Same-network live sessions and managed SSH tunnels for the macOS app (docs/collaboration.md).
//
// While a host shares a session as "Visible on this network", LanRelay runs the Waffle relay protocol
// (version 2, lan mode, as collab/relay/waffle_relay.py with `lan`: one room, an info message with the
// session's public facts, binary routed frames op=0x2, the relay's limits) over WebSocket bound
// explicitly to loopback plus filtered Wi-Fi/Ethernet (en*) private addresses and, when enabled,
// strictly detected Tailscale (utun* carrying both fd7a:115c:a1e0::/48 and 100.64.0.0/10) — never
// public IPv4/IPv6, cellular, generic VPN utun*, or ISP CGNAT on en*. Advertises with Bonjour as
// _waffle._tcp under the session's display name only. Nothing listens before start or after stop.
// Joining still needs the session's key: the relay sees only ciphertext.
//
// SshTunnels runs a host-managed OpenSSH local port forward (-N -T -L 127.0.0.1:<local>:127.0.0.1:<remote>)
// and proxies a local WebSocket (text + binary frames) over the native bridge so guests can reach a
// remote host via ssh:// without invoking a shell or leaving orphan ssh processes.
import CryptoKit
import Foundation
import Network

// MARK: - IP & CIDR helpers (RFC1918, ULA raw bytes, Tailscale, CIDR allow/block)

struct LanIP: Equatable, Hashable {
    enum Kind: Equatable, Hashable {
        case v4(UInt32)
        case v6(UInt64, UInt64)
    }
    let kind: Kind

    var isV4: Bool { if case .v4 = kind { return true }; return false }

    var isLoopback: Bool {
        switch kind {
        case .v4(let a): return (a >> 24) == 127
        case .v6(let hi, let lo): return hi == 0 && lo == 1
        }
    }

    /// Private RFC1918 IPv4 (10/8, 172.16/12, 192.168/16) or unique-local IPv6 (fc00::/7) checked on raw bytes.
    var isPrivateLan: Bool {
        switch kind {
        case .v4(let a):
            let b0 = (a >> 24) & 0xff, b1 = (a >> 16) & 0xff
            return b0 == 10 || (b0 == 172 && (16...31).contains(b1)) || (b0 == 192 && b1 == 168)
        case .v6(let hi, _):
            let b0 = UInt8((hi >> 56) & 0xff)
            return (b0 & 0xfe) == 0xfc && !isTailscaleV6
        }
    }

    /// Tailscale CGNAT IPv4 (100.64.0.0/10).
    var isTailscaleV4: Bool {
        guard case .v4(let a) = kind else { return false }
        let b0 = (a >> 24) & 0xff, b1 = (a >> 16) & 0xff
        return b0 == 100 && (64...127).contains(b1)
    }

    /// Tailscale ULA IPv6 (fd7a:115c:a1e0::/48).
    var isTailscaleV6: Bool {
        guard case .v6(let hi, _) = kind else { return false }
        return (hi >> 16) == 0xfd7a_115c_a1e0
    }

    var isTailscale: Bool { isTailscaleV4 || isTailscaleV6 }

    var isLinkLocal: Bool {
        switch kind {
        case .v4(let a): return (a >> 16) == (169 << 8 | 254)
        case .v6(let hi, _):
            let b0 = UInt8((hi >> 56) & 0xff), b1 = UInt8((hi >> 48) & 0xff)
            return b0 == 0xfe && (b1 & 0xc0) == 0x80
        }
    }

    /// Canonical textual representation (normalized IPv4-mapped IPv6 already folded to IPv4).
    var text: String {
        switch kind {
        case .v4(let a):
            return "\((a >> 24) & 0xff).\((a >> 16) & 0xff).\((a >> 8) & 0xff).\(a & 0xff)"
        case .v6(let hi, let lo):
            var addr = in6_addr()
            withUnsafeMutableBytes(of: &addr) { dst in
                var hiBE = hi.bigEndian, loBE = lo.bigEndian
                withUnsafeBytes(of: &hiBE) { dst[0..<8].copyBytes(from: $0) }
                withUnsafeBytes(of: &loBE) { dst[8..<16].copyBytes(from: $0) }
            }
            var buf = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
            inet_ntop(AF_INET6, &addr, &buf, socklen_t(buf.count))
            return String(cString: buf).lowercased()
        }
    }

    /// Rate-limiting bucket key: IPv4 address or IPv6 /64 prefix (matching waffle_relay.py).
    var rateKey: String {
        switch kind {
        case .v4: return text
        case .v6(let hi, _): return String(format: "%016llx/64", hi)
        }
    }

    /// Normalize raw 16 IPv6 bytes; IPv4-mapped IPv6 (::ffff:a.b.c.d) is folded to IPv4.
    static func fromV6Bytes(_ raw: [UInt8]) -> LanIP? {
        guard raw.count == 16 else { return nil }
        if raw[0..<10].allSatisfy({ $0 == 0 }), raw[10] == 0xff, raw[11] == 0xff {
            let v4 = (UInt32(raw[12]) << 24) | (UInt32(raw[13]) << 16) | (UInt32(raw[14]) << 8) | UInt32(raw[15])
            return LanIP(kind: .v4(v4))
        }
        var hi: UInt64 = 0, lo: UInt64 = 0
        for i in 0..<8 { hi = (hi << 8) | UInt64(raw[i]) }
        for i in 8..<16 { lo = (lo << 8) | UInt64(raw[i]) }
        return LanIP(kind: .v6(hi, lo))
    }

    static func fromV4Bytes(_ raw: [UInt8]) -> LanIP? {
        guard raw.count == 4 else { return nil }
        let v4 = (UInt32(raw[0]) << 24) | (UInt32(raw[1]) << 16) | (UInt32(raw[2]) << 8) | UInt32(raw[3])
        return LanIP(kind: .v4(v4))
    }

    static func parse(_ s: String) -> LanIP? {
        let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("%") else { return nil }
        var v4 = in_addr()
        if inet_pton(AF_INET, trimmed, &v4) == 1 {
            return LanIP(kind: .v4(UInt32(bigEndian: v4.s_addr)))
        }
        var v6 = in6_addr()
        if inet_pton(AF_INET6, trimmed, &v6) == 1 {
            let raw = withUnsafeBytes(of: &v6) { Array($0) }
            return fromV6Bytes(raw)
        }
        return nil
    }

    static func from(sockaddr sa: UnsafePointer<sockaddr>, length: Int) -> LanIP? {
        guard length >= MemoryLayout<sockaddr>.size else { return nil }
        let family = Int32(sa.pointee.sa_family)
        if family == AF_INET {
            guard length >= MemoryLayout<sockaddr_in>.size else { return nil }
            let sin = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
            return LanIP(kind: .v4(UInt32(bigEndian: sin.sin_addr.s_addr)))
        }
        if family == AF_INET6 {
            guard length >= MemoryLayout<sockaddr_in6>.size else { return nil }
            var sin6 = sa.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee }
            guard sin6.sin6_scope_id == 0 else { return nil }   // skip scoped link-local
            let raw = withUnsafeBytes(of: &sin6.sin6_addr) { Array($0) }
            return fromV6Bytes(raw)
        }
        return nil
    }

    static func from(endpoint: NWEndpoint) -> LanIP? {
        guard case .hostPort(let host, _) = endpoint else { return nil }
        switch host {
        case .ipv4(let a): return fromV4Bytes([UInt8](a.rawValue))
        case .ipv6(let a): return fromV6Bytes([UInt8](a.rawValue))
        case .name(let name, _): return parse(name)
        @unknown default: return nil
        }
    }
}

struct LanCIDR: Equatable {
    enum Kind: Equatable {
        case v4(UInt32, Int)          // masked network, prefix 0...32
        case v6(UInt64, UInt64, Int)  // masked hi, lo, prefix 0...128
    }
    let kind: Kind

    static func parse(_ text: String) -> LanCIDR? {
        let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty, !s.contains("%") else { return nil }
        let parts = s.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 1 || parts.count == 2 else { return nil }
        let hostStr = String(parts[0])
        var v4 = in_addr()
        if inet_pton(AF_INET, hostStr, &v4) == 1 {
            let prefix: Int
            if parts.count == 2 {
                guard let p = Int(parts[1]), (0...32).contains(p), parts[1].allSatisfy(\.isASCII) else { return nil }
                prefix = p
            } else { prefix = 32 }
            let raw = UInt32(bigEndian: v4.s_addr)
            let mask: UInt32 = prefix == 0 ? 0 : (~UInt32(0) << (32 - prefix))
            return LanCIDR(kind: .v4(raw & mask, prefix))
        }
        var v6 = in6_addr()
        if inet_pton(AF_INET6, hostStr, &v6) == 1 {
            let prefix: Int
            if parts.count == 2 {
                guard let p = Int(parts[1]), (0...128).contains(p), parts[1].allSatisfy(\.isASCII) else { return nil }
                prefix = p
            } else { prefix = 128 }
            let raw = withUnsafeBytes(of: &v6) { Array($0) }
            // Fold IPv4-mapped IPv6 CIDR (::ffff:a.b.c.d/96..128) to IPv4 CIDR so normalized IPv4 peers match.
            if prefix >= 96, raw[0..<10].allSatisfy({ $0 == 0 }), raw[10] == 0xff, raw[11] == 0xff {
                let p4 = prefix - 96
                let a = (UInt32(raw[12]) << 24) | (UInt32(raw[13]) << 16) | (UInt32(raw[14]) << 8) | UInt32(raw[15])
                let mask: UInt32 = p4 == 0 ? 0 : (~UInt32(0) << (32 - p4))
                return LanCIDR(kind: .v4(a & mask, p4))
            }
            var hi: UInt64 = 0, lo: UInt64 = 0
            for i in 0..<8 { hi = (hi << 8) | UInt64(raw[i]) }
            for i in 8..<16 { lo = (lo << 8) | UInt64(raw[i]) }
            if prefix == 0 { return LanCIDR(kind: .v6(0, 0, 0)) }
            if prefix <= 64 {
                let mask: UInt64 = ~UInt64(0) << (64 - prefix)
                return LanCIDR(kind: .v6(hi & mask, 0, prefix))
            }
            let loMask: UInt64 = ~UInt64(0) << (128 - prefix)
            return LanCIDR(kind: .v6(hi, lo & loMask, prefix))
        }
        return nil
    }

    func contains(_ ip: LanIP) -> Bool {
        switch (kind, ip.kind) {
        case (.v4(let net, let prefix), .v4(let addr)):
            let mask: UInt32 = prefix == 0 ? 0 : (~UInt32(0) << (32 - prefix))
            return (addr & mask) == net
        case (.v6(let nHi, let nLo, let prefix), .v6(let aHi, let aLo)):
            if prefix == 0 { return true }
            if prefix <= 64 {
                let mask: UInt64 = ~UInt64(0) << (64 - prefix)
                return (aHi & mask) == nHi
            }
            let loMask: UInt64 = ~UInt64(0) << (128 - prefix)
            return aHi == nHi && (aLo & loMask) == nLo
        default:
            return false
        }
    }
}

// MARK: - LanRelay

final class LanRelay {
    static let service = "_waffle._tcp", defaultPort: UInt16 = 48765
    private static let localNetworkDeniedMessage =
        "Local network access is blocked by macOS. Enable Waffle in System Settings › Privacy & Security › Local Network, then try again."
    private static let binaryMagicVer: UInt8 = 0x51

    /// Interface address sample (used by `classifyInterfaces` and unit tests).
    struct InterfaceAddress {
        let name: String
        let flags: Int32
        let ip: LanIP
    }

    /// Tagged network address returned by interface discovery.
    struct TaggedAddress: Equatable {
        let address: String
        let kind: String   // "lan" or "tailscale"
    }

    /// Classified local-network & Tailscale inventory.
    struct NetworkInventory: Equatable {
        let tagged: [TaggedAddress]
        let lan: [String]
        let tailscale: [String]
        var all: [String] { lan + tailscale }
    }

    /// The relay's limits (waffle_relay.py, class Limits), under its names. Tests may change them before start.
    enum Limits {
        static var frame = 1 << 20, preJoinFrame = 8 * 1024, signal = 64 * 1024
        static var peers = 16, perAddress = 32, joins = 60, roomJoins = 20
        static var joinTimeout = 10.0, idle = 600.0, rateWindow = 10.0, stall = 5.0, sweep = 60.0
        static var startTimeout = 8.0
        /// A quiet room is never closed: the listener ends with the host's session (waffle_relay.py lan_room_idle; 0: off).
        static var lanRoomIdle = 0.0
        static var rateMessages = 400, rateBytes = 24 << 20
        static var queue = 6 << 20, queueSoft = 3 << 20, queueTotal = 128 << 20
        /// One limit by its waffle_relay.py name (the conformance driver's WAFFLE_LAN_LIMITS); false if unknown.
        static func set(_ name: String, _ value: Double) -> Bool {
            switch name {
            case "frame": frame = Int(value)
            case "pre_join_frame": preJoinFrame = Int(value)
            case "signal": signal = Int(value)
            case "peers": peers = Int(value)
            case "per_address": perAddress = Int(value)
            case "joins": joins = Int(value)
            case "room_joins": roomJoins = Int(value)
            case "join_timeout": joinTimeout = value
            case "idle": idle = value
            case "rate_window": rateWindow = value
            case "rate_messages": rateMessages = Int(value)
            case "rate_bytes": rateBytes = Int(value)
            case "queue": queue = Int(value)
            case "queue_soft": queueSoft = Int(value)
            case "queue_total": queueTotal = Int(value)
            case "stall": stall = value
            case "lan_room_idle": lanRoomIdle = value
            case "room_idle": break   // the public relay's rule for abandoned rooms; never on the local network
            case "sweep": sweep = value
            default: return false
            }
            return true
        }
    }

    private final class Peer {
        let conn: NWConnection, address: String
        var id: String?
        var owner = false, asked = false, closing = false, dropped = false
        var queued = 0
        var heard: Double                                    // monotonic uptime of last message (join & idle timeouts)
        var watcher: DispatchWorkItem?
        var windowStart: Double, windowCount = 0, windowBytes = 0
        init(_ conn: NWConnection, _ address: String, now: Double) {
            self.conn = conn; self.address = address; self.heard = now; self.windowStart = now
        }
    }

    private let queue = DispatchQueue(label: "atrium.lan-relay")
    private var listeners: [NWListener] = []
    private var startGeneration: UInt64 = 0
    private var startTimeout: DispatchWorkItem?
    private var sweeper: DispatchSourceTimer?
    private var peers: [ObjectIdentifier: Peer] = [:]
    private var byAddress: [String: Int] = [:]
    private var queueTotal = 0
    private var joinLog: [String: [Double]] = [:], roomJoinLog: [String: [Double]] = [:]
    private var room = "", salt = "", name = "", host: String?
    private var ownerHash: String?
    private var active: Double = ProcessInfo.processInfo.systemUptime
    private var loopbackOnlyMode = false
    private var includeTailscaleMode = true
    private var allowedLocalIPs: Set<LanIP> = []
    private var allowRules: [LanCIDR] = []
    private var blockRules: [LanCIDR] = []

    var running: Bool { queue.sync { !listeners.isEmpty } }

    deinit { _ = stop() }

    private static func now() -> Double { ProcessInfo.processInfo.systemUptime }

    /// Strict 64 lowercase ASCII hex digits (no uppercase, no leading '+', no trailing newline).
    static func isHex64(_ s: String) -> Bool {
        let utf8 = s.utf8
        guard utf8.count == 64 else { return false }
        for b in utf8 {
            if !((48...57).contains(b) || (97...102).contains(b)) { return false }
        }
        return true
    }

    private static func hexNibble(_ b: UInt8) -> UInt8? {
        if (48...57).contains(b) { return b - 48 }
        if (97...102).contains(b) { return b - 87 }
        return nil
    }

    static func bytes(hex: String) -> Data? {
        let bytes = Array(hex.utf8)
        guard bytes.count % 2 == 0 else { return nil }
        var out = Data(capacity: bytes.count / 2)
        var i = 0
        while i < bytes.count {
            guard let hi = hexNibble(bytes[i]), let lo = hexNibble(bytes[i + 1]) else { return nil }
            out.append((hi << 4) | lo)
            i += 2
        }
        return out
    }

    /// Truncate DNS-SD display name to <= 63 UTF-8 bytes after collapsing whitespace.
    private static func cleanServiceName(_ raw: String) -> String {
        let collapsed = raw.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        var out = ""
        var byteCount = 0
        for ch in collapsed {
            let n = String(ch).utf8.count
            if byteCount + n > 63 { break }
            out.append(ch)
            byteCount += n
        }
        return out.isEmpty ? "Waffle session" : out
    }

    /// Starts listening (the default port, else any free one) and, with `advertise`, Bonjour.
    /// `loopbackOnly`: tests listen on 127.0.0.1 alone.
    /// `includeTailscale`: default ON; strictly includes Tailscale utun* interfaces carrying both
    /// `fd7a:115c:a1e0::/48` and `100.64.0.0/10`.
    /// `allowCidrs` / `blockCidrs`: optional CIDR accept filter (blocklist always wins; loopback always allowed).
    func start(room: String, salt: String, name: String, advertise: Bool = true, loopbackOnly: Bool = false,
               includeTailscale: Bool = true, allowCidrs: [String] = [], blockCidrs: [String] = [], host: String? = nil,
               completion: @escaping (Result<[String: Any], Error>) -> Void) {
        _ = stop()
        guard Self.isHex64(room) else { completion(.failure(LanError("Not a session id."))); return }
        guard (16...64).contains(salt.unicodeScalars.count) else { completion(.failure(LanError("Not a session salt."))); return }
        var parsedAllow: [LanCIDR] = []
        for raw in allowCidrs {
            guard let c = LanCIDR.parse(raw) else {
                completion(.failure(LanError("Invalid collaboration allowlist CIDR: \(raw)"))); return
            }
            parsedAllow.append(c)
        }
        var parsedBlock: [LanCIDR] = []
        for raw in blockCidrs {
            guard let c = LanCIDR.parse(raw) else {
                completion(.failure(LanError("Invalid collaboration blocklist CIDR: \(raw)"))); return
            }
            parsedBlock.append(c)
        }
        let serviceName = Self.cleanServiceName(name)
        let inventory: NetworkInventory
        if loopbackOnly {
            inventory = NetworkInventory(tagged: [], lan: [], tailscale: [])
        } else {
            inventory = Self.networkInventory(includeTailscale: includeTailscale)
        }
        guard loopbackOnly || !inventory.all.isEmpty else {
            let msg = includeTailscale
                ? "This computer is not on a local network (no Wi-Fi, Ethernet, or Tailscale address)."
                : "This computer is not on a local network (no Wi-Fi or Ethernet address)."
            completion(.failure(LanError(msg))); return
        }
        let primaryLan = Self.primary(among: inventory.lan)
        let orderedLan = primaryLan.map { p in [p] + inventory.lan.filter { $0 != p } } ?? inventory.lan
        let orderedTailscale = inventory.tailscale
        let primary = primaryLan ?? orderedTailscale.first
        let ordered = orderedLan + orderedTailscale
        let tailscaleSet = Set(orderedTailscale)
        queue.async {
            self.startGeneration &+= 1
            let gen = self.startGeneration
            self.room = room; self.salt = salt; self.name = serviceName
            self.host = host.flatMap { !$0.isEmpty && $0.unicodeScalars.count <= 80 ? $0 : nil }
            self.ownerHash = nil
            self.joinLog = [:]; self.roomJoinLog = [:]; self.queueTotal = 0
            self.active = Self.now()
            self.loopbackOnlyMode = loopbackOnly
            self.includeTailscaleMode = includeTailscale
            self.allowRules = parsedAllow
            self.blockRules = parsedBlock
            self.allowedLocalIPs = Set(ordered.compactMap { LanIP.parse($0) })
            self.listen(port: Self.defaultPort,
                        ordered: ordered,
                        tailscaleSet: tailscaleSet,
                        primary: primary,
                        advertise: advertise,
                        loopbackOnly: loopbackOnly,
                        serviceName: serviceName,
                        fallback: true,
                        generation: gen,
                        completion: completion)
        }
    }

    private static func nwHost(for ip: String) -> NWEndpoint.Host? {
        if let v4 = IPv4Address(ip) { return .ipv4(v4) }
        if let v6 = IPv6Address(ip) { return .ipv6(v6) }
        return nil
    }

    private static func isLocalNetworkDenied(_ error: NWError) -> Bool {
        switch error {
        case .dns(let code): return code == -65570 /* kDNSServiceErr_PolicyDenied */
        case .posix(let code): return code == .EPERM || code == .EACCES
        default: return false
        }
    }

    private static func isAddressInUse(_ error: NWError) -> Bool {
        if case .posix(let code) = error { return code == .EADDRINUSE }
        return false
    }

    private static func makeListenerParams(bindIP: String, port: NWEndpoint.Port, isTailscale: Bool) -> NWParameters? {
        guard let host = nwHost(for: bindIP) else { return nil }
        let ws = NWProtocolWebSocket.Options()
        ws.autoReplyPing = true
        ws.maximumMessageSize = Limits.frame
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        let params = NWParameters(tls: nil, tcp: tcp)
        params.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)
        // Tailscale runs on utun* (NWInterface.InterfaceType.other); do not prohibit .other for Tailscale listeners.
        params.prohibitedInterfaceTypes = isTailscale ? [.cellular] : [.cellular, .other]
        params.includePeerToPeer = false
        params.allowLocalEndpointReuse = true
        params.requiredLocalEndpoint = .hostPort(host: host, port: port)
        return params
    }

    /// On `queue` only: binds explicit per-address NWListeners (127.0.0.1 + each filtered LAN/Tailscale IP).
    /// Never uses a wildcard bind, so public IPv6/IPv4 is never exposed.
    private func listen(port: UInt16, ordered: [String], tailscaleSet: Set<String>, primary: String?,
                        advertise: Bool, loopbackOnly: Bool, serviceName: String, fallback: Bool,
                        generation gen: UInt64, completion: @escaping (Result<[String: Any], Error>) -> Void) {
        dispatchPrecondition(condition: .onQueue(queue))
        guard startGeneration == gen else { return }

        let cancelAll: () -> Void = {
            self.startTimeout?.cancel(); self.startTimeout = nil
            for l in self.listeners {
                l.stateUpdateHandler = nil
                l.newConnectionHandler = nil
                l.cancel()
            }
            self.listeners.removeAll()
        }

        let nwPort = port == 0 ? NWEndpoint.Port.any : NWEndpoint.Port(rawValue: port)!
        let primaryBind = loopbackOnly ? "127.0.0.1" : (ordered.first ?? "127.0.0.1")
        let primaryIsTailscale = !loopbackOnly && tailscaleSet.contains(primaryBind)
        guard let firstParams = Self.makeListenerParams(bindIP: primaryBind, port: nwPort, isTailscale: primaryIsTailscale) else {
            completion(.failure(LanError("Could not listen on the local network: invalid bind address.")))
            return
        }

        let firstListener: NWListener
        do {
            firstListener = try NWListener(using: firstParams)
        } catch {
            if fallback {
                self.listen(port: 0, ordered: ordered, tailscaleSet: tailscaleSet, primary: primary,
                            advertise: advertise, loopbackOnly: loopbackOnly, serviceName: serviceName,
                            fallback: false, generation: gen, completion: completion)
            } else {
                completion(.failure(LanError("Could not listen on the local network: \(error.localizedDescription)")))
            }
            return
        }

        let willAdvertise = advertise && !loopbackOnly && !primaryIsTailscale
        if willAdvertise {
            let txt = NetService.data(fromTXTRecord: ["v": Data("2".utf8)])
            firstListener.service = NWListener.Service(name: serviceName, type: Self.service, domain: nil, txtRecord: txt)
        }

        var finished = false
        var lastWaiting: NWError?

        let failStart: (Error, Bool) -> Void = { error, allowFallback in
            guard !finished, self.startGeneration == gen else { return }
            finished = true
            cancelAll()
            if allowFallback && fallback {
                self.listen(port: 0, ordered: ordered, tailscaleSet: tailscaleSet, primary: primary,
                            advertise: advertise, loopbackOnly: loopbackOnly, serviceName: serviceName,
                            fallback: false, generation: gen, completion: completion)
            } else {
                completion(.failure(error))
            }
        }

        let timeoutItem = DispatchWorkItem { [weak self] in
            guard let self, !finished, self.startGeneration == gen else { return }
            if let w = lastWaiting, Self.isLocalNetworkDenied(w) {
                failStart(LanError(Self.localNetworkDeniedMessage), false)
            } else if let w = lastWaiting {
                failStart(LanError("Could not listen on the local network (waiting: \(w.localizedDescription)). Check macOS Local Network privacy settings."), false)
            } else {
                failStart(LanError("Timed out starting the local network listener. Check macOS Local Network privacy settings."), false)
            }
        }
        startTimeout?.cancel()
        startTimeout = timeoutItem
        queue.asyncAfter(deadline: .now() + Limits.startTimeout, execute: timeoutItem)

        firstListener.stateUpdateHandler = { [weak self] state in
            guard let self else { firstListener.cancel(); return }
            guard self.startGeneration == gen else {
                firstListener.stateUpdateHandler = nil
                firstListener.newConnectionHandler = nil
                firstListener.cancel()
                if !finished {
                    finished = true
                    completion(.failure(LanError("Sharing on the local network was cancelled.")))
                }
                return
            }
            guard !finished else { return }
            switch state {
            case .ready:
                guard let boundPort = firstListener.port?.rawValue, boundPort > 0 else {
                    failStart(LanError("Could not determine the bound local network port."), true)
                    return
                }
                if loopbackOnly {
                    finished = true
                    self.startTimeout?.cancel(); self.startTimeout = nil
                    let out: [String: Any] = [
                        "port": Int(boundPort),
                        "addresses": ordered,
                        "primary": primary ?? NSNull(),
                        "advertised": advertise,
                        "name": serviceName,
                    ]
                    self.sweep()
                    completion(.success(out))
                    return
                }
                // Bind loopback (127.0.0.1) + remaining filtered LAN & Tailscale addresses on `boundPort`.
                let extras = ["127.0.0.1"] + ordered.dropFirst()
                self.bindSecondary(addresses: extras,
                                   boundPort: boundPort,
                                   primaryBind: primaryBind,
                                   tailscaleSet: tailscaleSet,
                                   generation: gen) { [weak self] boundAddresses in
                    guard let self, !finished, self.startGeneration == gen else { return }
                    if !boundAddresses.contains("127.0.0.1") {
                        failStart(LanError("Could not listen on loopback port \(boundPort)."), true)
                        return
                    }
                    finished = true
                    self.startTimeout?.cancel(); self.startTimeout = nil
                    let activeOrdered = ordered.filter { boundAddresses.contains($0) }
                    let activeTailscale = activeOrdered.filter { tailscaleSet.contains($0) }
                    let activePrimary = primary.flatMap { activeOrdered.contains($0) ? $0 : nil } ?? activeOrdered.first
                    self.allowedLocalIPs = Set(activeOrdered.compactMap { LanIP.parse($0) })
                    var out: [String: Any] = [
                        "port": Int(boundPort),
                        "addresses": activeOrdered,
                        "primary": activePrimary ?? NSNull(),
                        "advertised": willAdvertise,
                        "name": serviceName,
                    ]
                    if !activeTailscale.isEmpty { out["tailscale"] = activeTailscale }
                    self.sweep()
                    completion(.success(out))
                }
            case .waiting(let error):
                lastWaiting = error
                if Self.isLocalNetworkDenied(error) {
                    failStart(LanError(Self.localNetworkDeniedMessage), false)
                } else if Self.isAddressInUse(error) && fallback {
                    failStart(LanError("Port in use"), true)
                }
            case .failed(let error):
                let denied = Self.isLocalNetworkDenied(error)
                let msg = denied ? Self.localNetworkDeniedMessage : "Could not listen on the local network: \(error.localizedDescription)"
                failStart(LanError(msg), !denied)
            case .cancelled:
                failStart(LanError("Sharing on the local network was cancelled."), false)
            default:
                break
            }
        }
        firstListener.newConnectionHandler = { [weak self] conn in self?.accept(conn) }
        listeners = [firstListener]
        firstListener.start(queue: queue)
    }

    /// Binds 127.0.0.1 and any secondary LAN/Tailscale addresses on `boundPort`. On `queue` only.
    private func bindSecondary(addresses: [String], boundPort: UInt16, primaryBind: String,
                               tailscaleSet: Set<String>, generation gen: UInt64,
                               done: @escaping (Set<String>) -> Void) {
        dispatchPrecondition(condition: .onQueue(queue))
        var bound: Set<String> = [primaryBind]
        guard !addresses.isEmpty, let nwPort = NWEndpoint.Port(rawValue: boundPort) else {
            done(bound); return
        }
        var remaining = addresses.count
        var completed = false
        let finishIfDone = {
            guard !completed, self.startGeneration == gen else { return }
            remaining -= 1
            if remaining <= 0 { completed = true; done(bound) }
        }
        queue.asyncAfter(deadline: .now() + 2.0) { [weak self] in
            guard let self, !completed, self.startGeneration == gen else { return }
            completed = true
            done(bound)
        }
        for addr in addresses {
            let isTs = tailscaleSet.contains(addr)
            guard let params = Self.makeListenerParams(bindIP: addr, port: nwPort, isTailscale: isTs),
                  let extra = try? NWListener(using: params) else {
                finishIfDone(); continue
            }
            var settled = false
            extra.stateUpdateHandler = { [weak self] state in
                guard let self else { extra.cancel(); return }
                guard self.startGeneration == gen else {
                    extra.stateUpdateHandler = nil; extra.newConnectionHandler = nil; extra.cancel(); return
                }
                guard !settled else { return }
                switch state {
                case .ready:
                    settled = true
                    bound.insert(addr)
                    finishIfDone()
                case .failed, .cancelled:
                    settled = true
                    extra.stateUpdateHandler = nil; extra.newConnectionHandler = nil; extra.cancel()
                    self.listeners.removeAll { $0 === extra }
                    finishIfDone()
                case .waiting(let err):
                    if Self.isLocalNetworkDenied(err) || Self.isAddressInUse(err) {
                        settled = true
                        extra.stateUpdateHandler = nil; extra.newConnectionHandler = nil; extra.cancel()
                        self.listeners.removeAll { $0 === extra }
                        finishIfDone()
                    }
                default: break
                }
            }
            extra.newConnectionHandler = { [weak self] conn in self?.accept(conn) }
            listeners.append(extra)
            extra.start(queue: queue)
        }
    }

    /// lanHost: the host's peer id, given to guests in info. Its reply.
    func setHost(_ id: String?) -> [String: Any] {
        queue.sync {
            if let id, id.unicodeScalars.count <= 80, !listeners.isEmpty { host = id }
            return ["ok": !listeners.isEmpty]
        }
    }

    /// lanStop: the listener(s) and every connection end cleanly without relying on `[weak self]`.
    @discardableResult
    func stop() -> [String: Any] {
        queue.sync {
            startGeneration &+= 1
            startTimeout?.cancel(); startTimeout = nil
            for l in listeners {
                l.stateUpdateHandler = nil
                l.newConnectionHandler = nil
                l.cancel()
            }
            listeners.removeAll()
            sweeper?.cancel(); sweeper = nil
            let current = Array(peers.values)
            peers.removeAll(); byAddress.removeAll(); queueTotal = 0
            allowedLocalIPs.removeAll()
            for p in current {
                p.closing = true
                p.dropped = true
                p.id = nil
                p.queued = 0
                p.watcher?.cancel(); p.watcher = nil
                p.conn.stateUpdateHandler = nil
                let conn = p.conn
                let meta = NWProtocolWebSocket.Metadata(opcode: .close)
                meta.closeCode = .protocolCode(.goingAway)
                let context = NWConnection.ContentContext(identifier: "close", metadata: [meta])
                conn.send(content: nil, contentContext: context, isComplete: true, completion: .contentProcessed { _ in
                    conn.cancel()
                })
                queue.asyncAfter(deadline: .now() + 0.5) { conn.cancel() }
            }
        }
        return ["stopped": true]
    }

    // ---- connections ----

    /// Validates whether a remote IP is permitted under network class + optional allowCidrs/blockCidrs.
    /// Loopback is always permitted so the host's own window can connect to its listener.
    static func isRemoteAllowed(_ remote: LanIP, loopbackOnly: Bool, includeTailscale: Bool,
                                allowCidrs: [LanCIDR], blockCidrs: [LanCIDR]) -> Bool {
        if remote.isLoopback { return true }
        if loopbackOnly { return false }
        let classOk = remote.isPrivateLan || (includeTailscale && remote.isTailscale)
        guard classOk else { return false }
        if blockCidrs.contains(where: { $0.contains(remote) }) { return false }
        if !allowCidrs.isEmpty && !allowCidrs.contains(where: { $0.contains(remote) }) { return false }
        return true
    }

    private func accept(_ conn: NWConnection) {
        guard !listeners.isEmpty else { conn.cancel(); return }
        guard let remote = LanIP.from(endpoint: conn.endpoint),
              Self.isRemoteAllowed(remote, loopbackOnly: loopbackOnlyMode, includeTailscale: includeTailscaleMode,
                                   allowCidrs: allowRules, blockCidrs: blockRules) else {
            conn.cancel(); return
        }
        if let localEP = conn.currentPath?.localEndpoint, let localIP = LanIP.from(endpoint: localEP) {
            let localOk = localIP.isLoopback || (!loopbackOnlyMode && allowedLocalIPs.contains(localIP))
            guard localOk else { conn.cancel(); return }
        }
        let address = remote.rateKey
        // At most four connections per place in the room, and the relay's limit per address.
        guard peers.count < 4 * Limits.peers, byAddress[address, default: 0] < Limits.perAddress else {
            conn.cancel(); return
        }
        let p = Peer(conn, address, now: Self.now())
        peers[ObjectIdentifier(p)] = p
        byAddress[address, default: 0] += 1
        conn.stateUpdateHandler = { [weak self] state in
            guard let self else { conn.cancel(); return }
            switch state {
            case .ready:
                // Re-verify resolved local endpoint once the path is established.
                if let localEP = conn.currentPath?.localEndpoint, let localIP = LanIP.from(endpoint: localEP) {
                    let localOk = localIP.isLoopback || (!self.loopbackOnlyMode && self.allowedLocalIPs.contains(localIP))
                    if !localOk { self.drop(p) }
                }
            case .failed, .cancelled:
                self.drop(p)
            default: break
            }
        }
        conn.start(queue: queue)
        receive(p)
        watch(p)
    }

    /// The join timeout before the join (renewed by info), the idle timeout after it.
    private func watch(_ p: Peer) {
        p.watcher?.cancel()
        guard !p.closing, peers[ObjectIdentifier(p)] != nil else { return }
        let left = (p.heard + (p.id == nil ? Limits.joinTimeout : Limits.idle)) - Self.now()
        if left <= 0 { close(p, p.id == nil ? 1008 : 1001); return }
        let item = DispatchWorkItem { [weak self] in self?.watch(p) }
        p.watcher = item
        queue.asyncAfter(deadline: .now() + left, execute: item)
    }

    /// Periodic sweep: prunes stale join-log entries and (if Limits.lanRoomIdle > 0) closes quiet rooms.
    private func sweep() {
        sweeper?.cancel(); sweeper = nil
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + Limits.sweep, repeating: Limits.sweep)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            let t = Self.now()
            Self.prune(&self.joinLog, now: t, window: 60)
            Self.prune(&self.roomJoinLog, now: t, window: 600)
            if Limits.lanRoomIdle > 0 {
                let members = self.joined()
                if !members.isEmpty, t - self.active > Limits.lanRoomIdle {
                    for p in members { self.close(p, 1001) }
                }
            }
        }
        sweeper = timer
        timer.resume()
    }

    private func receive(_ p: Peer) {
        p.conn.receiveMessage { [weak self] data, context, _, error in
            guard let self, !p.closing, self.peers[ObjectIdentifier(p)] != nil else { return }
            guard error == nil, let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata else {
                if error != nil || data == nil { self.drop(p) } else { self.receive(p) }
                return
            }
            switch meta.opcode {
            case .close:
                self.drop(p)
            case .binary:
                guard p.id != nil else { self.close(p, 1002); return }
                let body = data ?? Data()
                guard body.count <= Limits.frame else { self.close(p, 1009); return }
                p.heard = Self.now()
                let wait = self.throttle(p, body.count)
                let go = { [weak self] in
                    guard let self, !p.closing, self.peers[ObjectIdentifier(p)] != nil else { return }
                    self.handleBinary(p, body) { [weak self] in
                        guard let self, !p.closing, self.peers[ObjectIdentifier(p)] != nil else { return }
                        self.receive(p)
                    }
                }
                if wait > 0 { self.queue.asyncAfter(deadline: .now() + wait, execute: go) } else { go() }
            case .text:
                let body = data ?? Data()
                if p.id == nil && body.count > Limits.preJoinFrame { self.close(p, 1009); return }
                guard body.count <= Limits.frame else { self.close(p, 1009); return }
                guard String(data: body, encoding: .utf8) != nil else { self.close(p, 1007); return }
                p.heard = Self.now()
                let wait = p.id == nil ? 0 : self.throttle(p, body.count)
                let go = { [weak self] in
                    guard let self, !p.closing, self.peers[ObjectIdentifier(p)] != nil else { return }
                    self.handle(p, body) { [weak self] in
                        guard let self, !p.closing, self.peers[ObjectIdentifier(p)] != nil else { return }
                        self.receive(p)
                    }
                }
                if wait > 0 { self.queue.asyncAfter(deadline: .now() + wait, execute: go) } else { go() }
            default:
                self.receive(p)   // ping (answered by the framework), pong
            }
        }
    }

    /// Per-connection rate: past the budget the sender waits (is not read) until the next window.
    private func throttle(_ p: Peer, _ size: Int) -> Double {
        let now = Self.now()
        if now - p.windowStart > Limits.rateWindow { p.windowStart = now; p.windowCount = 0; p.windowBytes = 0 }
        p.windowCount += 1
        p.windowBytes += size
        guard p.windowCount > Limits.rateMessages || p.windowBytes > Limits.rateBytes else { return 0 }
        let wait = max(0, (p.windowStart + Limits.rateWindow) - now)
        p.windowStart = now + wait; p.windowCount = 1; p.windowBytes = size
        return wait
    }

    /// Leaves the room (announced to the others) and forgets the connection.
    private func drop(_ p: Peer) {
        leave(p)
        p.closing = true
        p.watcher?.cancel(); p.watcher = nil
        p.conn.stateUpdateHandler = nil
        p.conn.cancel()
        if !p.dropped {
            p.dropped = true
            queueTotal = max(0, queueTotal - p.queued)
            p.queued = 0
        }
        guard peers.removeValue(forKey: ObjectIdentifier(p)) != nil else { return }
        if let n = byAddress[p.address] { if n <= 1 { byAddress.removeValue(forKey: p.address) } else { byAddress[p.address] = n - 1 } }
    }

    /// Immediate abort for stalled / backpressure-exceeded peers (no 2s linger behind a full queue).
    private func abort(_ p: Peer) {
        guard !p.dropped else { return }
        drop(p)
    }

    private func leave(_ p: Peer) {
        guard let id = p.id else { return }
        p.id = nil
        let others = joined().filter { $0 !== p }
        for o in others {
            o.conn.batch {
                send(o, ["t": "peer", "id": id, "joined": false])
                send(o, ["t": "peers", "n": others.count - 1])
            }
        }
    }

    /// Sends a close frame with this code (where the framework can say it) after what is queued, and ends.
    private func close(_ p: Peer, _ code: UInt16) {
        guard !p.closing else { return }
        p.closing = true
        leave(p)
        let defined: [UInt16: NWProtocolWebSocket.CloseCode.Defined] = [
            1000: .normalClosure, 1001: .goingAway, 1002: .protocolError,
            1003: .unsupportedData, 1007: .invalidFramePayloadData,
            1008: .policyViolation, 1009: .messageTooBig,
        ]
        let meta = NWProtocolWebSocket.Metadata(opcode: .close)
        if let known = defined[code] { meta.closeCode = .protocolCode(known) }
        let context = NWConnection.ContentContext(identifier: "close", metadata: [meta])
        let conn = p.conn
        conn.send(content: nil, contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] _ in
            if let self { self.drop(p) } else { conn.cancel() }
        })
        queue.asyncAfter(deadline: .now() + 2) { [weak self] in
            if let self { self.drop(p) } else { conn.cancel() }
        }
    }

    private func joined() -> [Peer] { peers.values.filter { $0.id != nil && !$0.closing } }

    private func send(_ p: Peer, _ obj: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
        sendFrame(p, data, opcode: .text)
    }

    /// Each peer has its own queue plus a global `Limits.queueTotal` cap; past either it is cut off immediately.
    private func sendFrame(_ p: Peer, _ data: Data, opcode: NWProtocolWebSocket.Opcode) {
        guard !p.closing, !p.dropped else { return }
        let count = data.count
        if p.queued + count > Limits.queue || queueTotal + count > Limits.queueTotal {
            abort(p)
            return
        }
        p.queued += count
        queueTotal += count
        let meta = NWProtocolWebSocket.Metadata(opcode: opcode)
        let context = NWConnection.ContentContext(identifier: opcode == .binary ? "b" : "m", metadata: [meta])
        p.conn.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] error in
            guard let self, !p.dropped else { return }
            p.queued = max(0, p.queued - count)
            self.queueTotal = max(0, self.queueTotal - count)
            if error != nil { self.drop(p) }
        })
    }

    private func refuse(_ p: Peer, _ why: String) {
        send(p, ["t": "error", "e": why])
        close(p, 1008)
    }

    private static func sha256(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

    private static func prune(_ log: inout [String: [Double]], now: Double, window: Double) {
        for (addr, times) in log {
            let fresh = times.filter { now - $0 <= window }
            if fresh.isEmpty { log.removeValue(forKey: addr) } else { log[addr] = fresh }
        }
    }

    /// A rate window per address (joins per minute, joins into the room per 10 minutes): false when full.
    private static func admit(_ log: inout [String: [Double]], _ address: String, _ limit: Int, _ seconds: Double) -> Bool {
        let now = Self.now()
        if log.count > 64 { prune(&log, now: now, window: seconds) }
        var times = (log[address] ?? []).filter { now - $0 <= seconds }
        defer { log[address] = times.isEmpty ? nil : times }
        guard times.count < limit else { return false }
        times.append(now)
        return true
    }

    /// Binary routed frame (op=0x2) per collab-arch-spec §2.1:
    /// Client -> Relay: [0x51, lane(0..3), flags(0x01=BCAST|0x02=UNICAST, HAS_SENDER=0), addrField][addrs...][payload]
    /// Relay -> Client: [0x51, lane, (flags & ~0x03) | 0x04, senderCidLen][senderCid ASCII][payload]
    private func handleBinary(_ p: Peer, _ body: Data, next: @escaping () -> Void) {
        guard let id = p.id else { close(p, 1002); return }
        let base = body.startIndex, end = body.endIndex
        guard body.count >= 1, body[base] == Self.binaryMagicVer else { close(p, 1003); return }
        guard body.count >= 4 else { close(p, 1002); return }
        let lane = body[base + 1]
        guard lane <= 3 else { close(p, 1002); return }
        let flags = body[base + 2]
        guard (flags & 0x04) == 0 else { close(p, 1002); return }   // HAS_SENDER must be 0 from client
        let routeMode = flags & 0x03
        guard routeMode == 0x01 || routeMode == 0x02 else { close(p, 1002); return }
        let addrField = body[base + 3]
        let others = joined().filter { $0 !== p }
        let targets: [Peer]
        let payloadStart: Data.Index
        if routeMode == 0x01 {
            guard addrField == 0 else { close(p, 1002); return }
            payloadStart = base + 4
            targets = others
        } else {
            let count = Int(addrField)
            guard (1...64).contains(count) else { close(p, 1002); return }
            var offset = base + 4
            var wanted = Set<String>()
            for _ in 0..<count {
                guard offset < end else { close(p, 1002); return }
                let cidLen = Int(body[offset]); offset += 1
                guard (1...32).contains(cidLen), offset + cidLen <= end else { close(p, 1002); return }
                guard let cid = String(bytes: body[offset..<(offset + cidLen)], encoding: .ascii) else { close(p, 1002); return }
                wanted.insert(cid)
                offset += cidLen
            }
            payloadStart = offset
            targets = others.filter { wanted.contains($0.id ?? "") }
        }
        let senderBytes = Array(id.utf8)
        guard (1...32).contains(senderBytes.count) else { next(); return }
        let outFlags = (flags & ~0x03) | 0x04
        var out = Data(capacity: 4 + senderBytes.count + (end - payloadStart))
        out.append(contentsOf: [Self.binaryMagicVer, lane, outFlags, UInt8(senderBytes.count)])
        out.append(contentsOf: senderBytes)
        if payloadStart < end { out.append(body[payloadStart..<end]) }
        if !targets.isEmpty { active = Self.now() }
        if lane == 2 {
            // Transient presence/cursor lane: shed whenever recipient or global queue is full without aborting or stalling.
            for o in targets {
                if o.queued > Limits.queueSoft || o.queued + out.count > Limits.queue || queueTotal + out.count > Limits.queueTotal {
                    continue
                }
                sendFrame(o, out, opcode: .binary)
            }
            next()
        } else {
            for o in targets { sendFrame(o, out, opcode: .binary) }
            settle(p, targets, until: Self.now() + Limits.stall, then: next)
        }
    }

    /// One text message; next() reads the following one (later, while a recipient is behind).
    private func handle(_ p: Peer, _ data: Data, next: @escaping () -> Void) {
        guard let id = p.id else { join(p, data, next: next); return }
        guard let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let t = m["t"] as? String else { next(); return }
        switch t {
        case "m":
            guard let d = m["d"] as? String, let out = try? JSONSerialization.data(withJSONObject: ["t": "m", "d": d, "from": id]) else { next(); return }
            let others = joined().filter { $0 !== p }
            let targets: [Peer]
            if let to = m["to"] as? [Any] {
                let wanted = Set(to.prefix(64).compactMap { $0 as? String })
                targets = others.filter { wanted.contains($0.id ?? "") }
            } else { targets = others }
            if !targets.isEmpty { active = Self.now() }
            for o in targets { sendFrame(o, out, opcode: .text) }
            settle(p, targets, until: Self.now() + Limits.stall, then: next)
        case "sig":
            if let d = m["d"] as? String, d.unicodeScalars.count <= Limits.signal, let to = m["to"] as? String,
               let o = joined().first(where: { $0.id == to && $0 !== p }) {
                active = Self.now()
                send(o, ["t": "sig", "from": id, "d": d])
            }
            next()
        case "p":
            send(p, ["t": "p"])   // the keepalive's answer, to the sender only: the client finds a stalled connection by it
            next()
        default: next()   // attestations and TURN requests: nothing to do here
        }
    }

    /// Stop reading a sender while a recipient is more than Limits.queueSoft behind; a recipient that
    /// stays behind until the deadline is aborted immediately, so it cannot hold the room back for long.
    private func settle(_ sender: Peer, _ targets: [Peer], until deadline: Double, then next: @escaping () -> Void) {
        let behind = targets.filter { !$0.closing && !$0.dropped && $0.queued > Limits.queueSoft }
        if behind.isEmpty || sender.closing || sender.dropped { next(); return }
        if Self.now() >= deadline { for o in behind { abort(o) }; next(); return }
        queue.asyncAfter(deadline: .now() + 0.02) { [weak self] in self?.settle(sender, behind, until: deadline, then: next) }
    }

    /// The first message: info (once), then a join with the room's token.
    private func join(_ p: Peer, _ data: Data, next: @escaping () -> Void) {
        guard let parsed = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) else { close(p, 1008); return }
        let m = parsed as? [String: Any] ?? [:]
        if m["t"] as? String == "info", !p.asked {
            p.asked = true
            send(p, ["t": "info", "v": 2, "salt": salt, "name": name, "host": host ?? NSNull()])
            next()
            return
        }
        guard m["t"] as? String == "join" else { refuse(p, "The room key does not match this room."); return }
        // Rate limit joins per address BEFORE checking room/auth so wrong-code guesses cannot bypass Limits.joins.
        guard Self.admit(&joinLog, p.address, Limits.joins, 60) else {
            refuse(p, "Too many joins from this address; try again in a minute."); return
        }
        guard let r = m["room"] as? String, let auth = m["auth"] as? String,
              Self.isHex64(r), Self.isHex64(auth),
              let raw = Self.bytes(hex: auth), Self.sha256(raw) == r else {
            refuse(p, "The room key does not match this room."); return
        }
        guard r == room else { refuse(p, "This Waffle session is not shared here any more."); return }
        var own: String?
        if let token = m["own"] as? String, (16...128).contains(token.unicodeScalars.count) { own = Self.sha256(Data(token.utf8)) }
        let others = joined()
        // The owner is the first joiner with an owner token for as long as the session is shared.
        if others.isEmpty && ownerHash == nil { ownerHash = own }
        let owner = own != nil && own == ownerHash
        if !others.isEmpty && !owner && !Self.admit(&roomJoinLog, p.address, Limits.roomJoins, 600) {
            refuse(p, "Too many joins into this session from this address; try again in a few minutes."); return
        }
        guard others.count < Limits.peers + (owner ? 2 : 0) else {
            send(p, ["t": "error", "e": "This room is full."]); close(p, 1013); return
        }
        if others.isEmpty { active = Self.now() }
        let newId = "c" + (0..<8).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
        p.id = newId; p.owner = owner
        send(p, ["t": "joined", "v": 2, "bin": 1, "id": newId, "peers": others.compactMap { $0.id }, "ice": [Any](), "ttl": 3600, "owner": owner])
        for o in others {
            o.conn.batch {
                send(o, ["t": "peer", "id": newId, "joined": true])
                send(o, ["t": "peers", "n": others.count])
            }
        }
        watch(p)   // the idle timeout from now on
        next()
    }

    // ---- addresses and browsing ----

    private static func isEnInterface(_ name: String) -> Bool {
        guard name.hasPrefix("en"), name.count > 2 else { return false }
        return name.dropFirst(2).allSatisfy { $0.isASCII && $0.isNumber }
    }

    private static func isUtunInterface(_ name: String) -> Bool {
        guard name.hasPrefix("utun"), name.count > 4 else { return false }
        return name.dropFirst(4).allSatisfy { $0.isASCII && $0.isNumber }
    }

    /// Pure interface classifier (testable without live network interfaces):
    /// - `en<N>` (UP, non-loopback, non-point-to-point): private RFC1918 IPv4 + raw-byte ULA IPv6 (`fc00::/7`), tagged `"lan"`.
    ///   Never ISP CGNAT `100.64.0.0/10` or public IPv4/IPv6.
    /// - `utun<N>` (UP, non-loopback, when `includeTailscale == true`): ONLY interfaces carrying BOTH a
    ///   Tailscale IPv6 in `fd7a:115c:a1e0::/48` AND a Tailscale IPv4 in `100.64.0.0/10`, returning those
    ///   addresses tagged `"tailscale"`. Never generic VPN `utun*`.
    static func classifyInterfaces(_ entries: [InterfaceAddress], includeTailscale: Bool = true) -> NetworkInventory {
        var lanV4: [String] = [], lanV6: [String] = []
        var utunBuckets: [String: (v4: [String], v6: [String])] = [:]
        var utunOrder: [String] = []
        for entry in entries {
            guard entry.flags & IFF_UP != 0, entry.flags & IFF_LOOPBACK == 0 else { continue }
            if isEnInterface(entry.name) {
                guard entry.flags & IFF_POINTOPOINT == 0 else { continue }
                guard entry.ip.isPrivateLan else { continue }
                let text = entry.ip.text
                if entry.ip.isV4 {
                    if !lanV4.contains(text) { lanV4.append(text) }
                } else {
                    if !lanV6.contains(text) { lanV6.append(text) }
                }
            } else if includeTailscale && isUtunInterface(entry.name) {
                guard entry.ip.isTailscale else { continue }
                if utunBuckets[entry.name] == nil {
                    utunOrder.append(entry.name)
                    utunBuckets[entry.name] = ([], [])
                }
                let text = entry.ip.text
                if entry.ip.isTailscaleV4 {
                    if !(utunBuckets[entry.name]!.v4.contains(text)) { utunBuckets[entry.name]!.v4.append(text) }
                } else if entry.ip.isTailscaleV6 {
                    if !(utunBuckets[entry.name]!.v6.contains(text)) { utunBuckets[entry.name]!.v6.append(text) }
                }
            }
        }
        var tsV4: [String] = [], tsV6: [String] = []
        for name in utunOrder {
            guard let bucket = utunBuckets[name], !bucket.v6.isEmpty && !bucket.v4.isEmpty else { continue }
            for ip in bucket.v4 where !tsV4.contains(ip) { tsV4.append(ip) }
            for ip in bucket.v6 where !tsV6.contains(ip) { tsV6.append(ip) }
        }
        let lan = lanV4 + lanV6
        let tailscale = tsV4 + tsV6
        let tagged = lan.map { TaggedAddress(address: $0, kind: "lan") }
                   + tailscale.map { TaggedAddress(address: $0, kind: "tailscale") }
        return NetworkInventory(tagged: tagged, lan: lan, tailscale: tailscale)
    }

    static func networkInventory(includeTailscale: Bool = true) -> NetworkInventory {
        var entries: [InterfaceAddress] = []
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0, let first = list else {
            return NetworkInventory(tagged: [], lan: [], tailscale: [])
        }
        defer { freeifaddrs(list) }
        for item in sequence(first: first, next: { $0.pointee.ifa_next }) {
            let flags = Int32(item.pointee.ifa_flags)
            guard let sa = item.pointee.ifa_addr else { continue }
            let name = String(cString: item.pointee.ifa_name)
            guard let ip = LanIP.from(sockaddr: sa, length: Int(sa.pointee.sa_len)) else { continue }
            entries.append(InterfaceAddress(name: name, flags: flags, ip: ip))
        }
        return classifyInterfaces(entries, includeTailscale: includeTailscale)
    }

    /// This computer's local-network addresses (plus strictly detected Tailscale when `includeTailscale` is true); IPv4 first.
    static func addresses(includeTailscale: Bool = true) -> [String] {
        networkInventory(includeTailscale: includeTailscale).all
    }

    /// The address the default route leaves from, when it is one of `addresses` (the invitation names
    /// it); nil behind a VPN or with no route. A UDP connect sends nothing.
    static func primary(among addresses: [String]) -> String? {
        let fd = socket(AF_INET, SOCK_DGRAM, 0)
        guard fd >= 0, !addresses.isEmpty else { if fd >= 0 { Darwin.close(fd) }; return nil }
        defer { Darwin.close(fd) }
        var to = sockaddr_in()
        to.sin_len = UInt8(MemoryLayout<sockaddr_in>.size); to.sin_family = sa_family_t(AF_INET); to.sin_port = UInt16(9).bigEndian
        inet_pton(AF_INET, "192.0.2.1", &to.sin_addr)
        let size = socklen_t(MemoryLayout<sockaddr_in>.size)
        guard withUnsafePointer(to: &to, { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, size) } }) == 0 else { return nil }
        var me = sockaddr_in(), length = size
        guard withUnsafeMutablePointer(to: &me, { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &length) } }) == 0 else { return nil }
        var text = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        inet_ntop(AF_INET, &me.sin_addr, &text, socklen_t(text.count))
        let ip = String(cString: text)
        return addresses.contains(ip) ? ip : nil
    }

    /// Sessions advertised on the local network, as lanBrowse's "sessions" on every host: [["name",
    /// "address", "port"]] by name, IPv4 before IPv6, no link-local or public addresses, after `seconds`.
    static func browse(seconds: Double = 2.5, includeTailscale: Bool = true,
                       completion: @escaping (Result<[[String: Any]], Error>) -> Void) {
        let finder = Finder(seconds: seconds, includeTailscale: includeTailscale, completion: completion)
        finder.begin()
    }

    private final class Finder: NSObject, NetServiceBrowserDelegate, NetServiceDelegate {
        private let browser = NetServiceBrowser(), seconds: Double, includeTailscale: Bool
        private let completion: (Result<[[String: Any]], Error>) -> Void
        private var services: [NetService] = [], found: [[String: Any]] = []
        private var keep: Finder?
        private var finished = false
        private var timer: DispatchWorkItem?
        init(seconds: Double, includeTailscale: Bool, completion: @escaping (Result<[[String: Any]], Error>) -> Void) {
            self.seconds = seconds; self.includeTailscale = includeTailscale; self.completion = completion
        }
        func begin() {
            keep = self
            browser.delegate = self
            browser.schedule(in: .main, forMode: .common)
            browser.searchForServices(ofType: LanRelay.service + ".", inDomain: "local.")
            let item = DispatchWorkItem { [weak self] in self?.finish() }
            timer = item
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: item)
        }
        func netServiceBrowser(_ browser: NetServiceBrowser, didNotSearch errorDict: [String: NSNumber]) {
            guard !finished else { return }
            let code = errorDict[NetService.errorCode]?.intValue ?? 0
            let msg: String
            if code == -65570 || code == -72008 || code == -72000 {
                msg = LanRelay.localNetworkDeniedMessage
            } else {
                msg = "Could not browse for sessions on the local network (error \(code)). Check macOS Local Network privacy settings."
            }
            fail(LanError(msg))
        }
        func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
            guard !finished, services.count < 64 else { return }
            services.append(service)
            service.delegate = self
            service.resolve(withTimeout: max(0.5, seconds - 0.5))
        }
        func netServiceDidResolveAddress(_ sender: NetService) {
            guard !finished, sender.port > 0, sender.port <= 65535 else { return }
            let cleanName = String(sender.name.prefix(64))
            for data in sender.addresses ?? [] {
                guard found.count < 64 else { break }
                let resolved: LanIP? = data.withUnsafeBytes { raw in
                    guard let base = raw.baseAddress, raw.count >= MemoryLayout<sockaddr>.size else { return nil }
                    return LanIP.from(sockaddr: base.assumingMemoryBound(to: sockaddr.self), length: raw.count)
                }
                guard let ip = resolved, !ip.isLoopback, !ip.isLinkLocal,
                      ip.isPrivateLan || (includeTailscale && ip.isTailscale) else { continue }
                let text = ip.text
                if !found.contains(where: { ($0["name"] as? String) == cleanName && ($0["address"] as? String) == text && ($0["port"] as? Int) == sender.port }) {
                    found.append(["name": cleanName, "address": text, "port": sender.port])
                }
            }
        }
        private func cleanup() {
            timer?.cancel(); timer = nil
            browser.delegate = nil
            browser.stop()
            for s in services { s.delegate = nil; s.stop() }
            services.removeAll()
        }
        private func fail(_ error: Error) {
            guard !finished else { return }
            finished = true
            cleanup()
            completion(.failure(error))
            keep = nil
        }
        private func finish() {
            guard !finished else { return }
            finished = true
            cleanup()
            let key = { (s: [String: Any]) in ((s["name"] as? String ?? "").lowercased(), (s["address"] as? String ?? "").contains(":") ? 1 : 0) }
            completion(.success(found.sorted { key($0) < key($1) }))
            keep = nil
        }
    }
}

struct LanError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

// MARK: - Managed OpenSSH Tunnel (collab-arch-spec §4)

final class SshTunnels {
    static let maxTunnels = 4
    static let maxFrame = 4 << 20
    static let maxQueued = 32 << 20
    static let connectTimeout = 12.0
    private static let sshPath = "/usr/bin/ssh"

    struct Opened {
        let socket: Int
        let localPort: Int
    }

    private final class Tunnel {
        let id: Int
        let localPort: UInt16
        let proc: Process
        let conn: NWConnection
        var queued = 0
        var closed = false
        var readingStarted = false
        init(id: Int, localPort: UInt16, proc: Process, conn: NWConnection) {
            self.id = id; self.localPort = localPort; self.proc = proc; self.conn = conn
        }
    }

    private final class StderrBuffer {
        private let lock = NSLock()
        private var data = Data()
        private let cap = 4096
        func append(_ chunk: Data) {
            lock.lock()
            if data.count < cap {
                let take = min(cap - data.count, chunk.count)
                data.append(chunk.prefix(take))
            }
            lock.unlock()
        }
        func text() -> String {
            lock.lock()
            let raw = String(decoding: data, as: UTF8.self)
            lock.unlock()
            let scalars = raw.unicodeScalars.map { ($0.value >= 32 && $0.value != 127) ? Character($0) : " " }
            let collapsed = String(scalars).split(whereSeparator: \.isWhitespace).joined(separator: " ")
            return String(collapsed.prefix(240))
        }
    }

    private let queue = DispatchQueue(label: "atrium.ssh-tunnels")
    private let onEvent: ([String: Any]) -> Void
    private var nextId = 0
    private var pendingCount = 0
    private var tunnels: [Int: Tunnel] = [:]
    private var pendingProcs: [ObjectIdentifier: Process] = [:]

    init(onEvent: @escaping ([String: Any]) -> Void) {
        self.onEvent = onEvent
    }

    deinit { stopAll(wait: false) }

    /// Strict validation & normalization per collab-arch-spec §4.3 (matching Linux & Windows):
    /// length 1..253, never starts with '-', no whitespace/quotes/control/metachars,
    /// accepts hostnames, IPv4, bare IPv6 (`fd7a:115c:a1e0::1`) and bracketed IPv6 (`[fd7a:115c:a1e0::1]`)
    /// with optional `user@`, validates IPv6 via `LanIP.parse()`, and strips brackets for `/usr/bin/ssh`.
    static func normalizeTarget(_ target: String) -> String? {
        let utf8 = target.utf8
        guard (1...253).contains(utf8.count), !target.hasPrefix("-") else { return nil }
        for b in utf8 {
            if b <= 0x20 || b >= 0x7f { return nil }
        }
        let user: String?
        let hostPart: String
        if let at = target.firstIndex(of: "@") {
            guard target.lastIndex(of: "@") == at else { return nil }
            let u = String(target[..<at])
            guard u.range(of: #"\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z"#, options: .regularExpression) != nil else { return nil }
            user = u
            hostPart = String(target[target.index(after: at)...])
        } else {
            user = nil
            hostPart = target
        }
        guard !hostPart.isEmpty, !hostPart.hasPrefix("-") else { return nil }
        let normalizedHost: String
        if hostPart.hasPrefix("[") || hostPart.hasSuffix("]") {
            guard hostPart.hasPrefix("[") && hostPart.hasSuffix("]") else { return nil }
            let inner = String(hostPart.dropFirst().dropLast())
            guard inner.range(of: #"\A[0-9A-Fa-f:.]{2,45}\z"#, options: .regularExpression) != nil,
                  LanIP.parse(inner)?.isV4 == false else { return nil }
            normalizedHost = inner
        } else if hostPart.contains(":") {
            guard hostPart.range(of: #"\A[0-9A-Fa-f:.]{2,45}\z"#, options: .regularExpression) != nil,
                  LanIP.parse(hostPart)?.isV4 == false else { return nil }
            normalizedHost = hostPart
        } else {
            guard hostPart.range(of: #"\A[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?\z"#, options: .regularExpression) != nil,
                  !hostPart.contains("..") else { return nil }
            normalizedHost = hostPart
        }
        return user.map { "\($0)@\(normalizedHost)" } ?? normalizedHost
    }

    static func validateTarget(_ target: String) -> Bool {
        normalizeTarget(target) != nil
    }

    static func buildArguments(target: String, sshPort: Int?, localPort: UInt16, remotePort: Int) -> [String] {
        let normalized = normalizeTarget(target) ?? target
        var args = [
            "-N", "-T",
            "-o", "BatchMode=yes",
            "-o", "ExitOnForwardFailure=yes",
            "-o", "ConnectTimeout=8",
            "-o", "ServerAliveInterval=15",
            "-o", "ServerAliveCountMax=3",
        ]
        if let sshPort {
            args += ["-p", String(sshPort)]
        }
        args += [
            "-L", "127.0.0.1:\(localPort):127.0.0.1:\(remotePort)",
            "--", normalized,
        ]
        return args
    }

    private static func allocateLoopbackPort() -> UInt16? {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { Darwin.close(fd) }
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let size = socklen_t(MemoryLayout<sockaddr_in>.size)
        guard withUnsafePointer(to: &addr, { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, size) } }) == 0 else { return nil }
        var bound = sockaddr_in(), len = size
        guard withUnsafeMutablePointer(to: &bound, { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.getsockname(fd, $0, &len) } }) == 0 else { return nil }
        let port = UInt16(bigEndian: bound.sin_port)
        return port > 0 ? port : nil
    }

    private static func probeLoopbackTCP(port: UInt16) -> Bool {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { Darwin.close(fd) }
        let flags = fcntl(fd, F_GETFL, 0)
        if flags >= 0 { _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK) }
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        if rc == 0 { return true }
        guard errno == EINPROGRESS else { return false }
        var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
        guard Darwin.poll(&pfd, 1, 50) > 0, (pfd.revents & Int16(POLLOUT)) != 0 else { return false }
        var err: Int32 = 0
        var errLen = socklen_t(MemoryLayout<Int32>.size)
        guard getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &errLen) == 0, err == 0 else { return false }
        return true
    }

    private static func terminateProcess(_ proc: Process, wait: Bool = false) {
        let pid = proc.processIdentifier
        if proc.isRunning { proc.terminate() }
        if wait {
            let deadline = ProcessInfo.processInfo.systemUptime + 0.5
            while proc.isRunning && ProcessInfo.processInfo.systemUptime < deadline {
                usleep(20_000)
            }
            if proc.isRunning && pid > 0 { kill(pid, SIGKILL) }
        } else {
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.5) {
                if proc.isRunning && pid > 0 { kill(pid, SIGKILL) }
            }
        }
    }

    private func releasePending(_ procKey: ObjectIdentifier) -> Bool {
        dispatchPrecondition(condition: .onQueue(queue))
        guard pendingProcs.removeValue(forKey: procKey) != nil else { return false }
        pendingCount = max(0, pendingCount - 1)
        return true
    }

    func connect(target: String, sshPort: Int?, remotePort: Int,
                 completion: @escaping (Result<Opened, Error>) -> Void) {
        guard let normalized = Self.normalizeTarget(target) else {
            completion(.failure(LanError("Invalid SSH target."))); return
        }
        if let p = sshPort, !(1...65535).contains(p) {
            completion(.failure(LanError("Invalid SSH port."))); return
        }
        guard (1...65535).contains(remotePort) else {
            completion(.failure(LanError("Invalid remote port."))); return
        }
        guard FileManager.default.isExecutableFile(atPath: Self.sshPath) else {
            completion(.failure(LanError("OpenSSH (/usr/bin/ssh) is not available on this Mac."))); return
        }
        queue.async {
            guard self.tunnels.count + self.pendingCount < Self.maxTunnels else {
                completion(.failure(LanError("Too many SSH tunnels are open (maximum \(Self.maxTunnels)).")))
                return
            }
            self.pendingCount += 1
            let deadline = ProcessInfo.processInfo.systemUptime + Self.connectTimeout
            self.attemptConnect(target: normalized, sshPort: sshPort, remotePort: remotePort,
                                attemptsLeft: 3, deadline: deadline, completion: completion)
        }
    }

    private func attemptConnect(target: String, sshPort: Int?, remotePort: Int,
                                attemptsLeft: Int, deadline: Double,
                                completion: @escaping (Result<Opened, Error>) -> Void) {
        dispatchPrecondition(condition: .onQueue(queue))
        guard let localPort = Self.allocateLoopbackPort() else {
            pendingCount = max(0, pendingCount - 1)
            completion(.failure(LanError("Could not allocate a local loopback port for the SSH tunnel.")))
            return
        }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: Self.sshPath)
        proc.arguments = Self.buildArguments(target: target, sshPort: sshPort, localPort: localPort, remotePort: remotePort)
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = FileHandle.nullDevice
        let errPipe = Pipe()
        proc.standardError = errPipe
        let errBuf = StderrBuffer()
        errPipe.fileHandleForReading.readabilityHandler = { handle in
            let chunk = handle.availableData
            if chunk.isEmpty { handle.readabilityHandler = nil } else { errBuf.append(chunk) }
        }
        do {
            try proc.run()
        } catch {
            errPipe.fileHandleForReading.readabilityHandler = nil
            pendingCount = max(0, pendingCount - 1)
            completion(.failure(LanError("Could not launch ssh: \(error.localizedDescription)")))
            return
        }
        let procKey = ObjectIdentifier(proc)
        pendingProcs[procKey] = proc
        pollForwardReady(proc: proc, procKey: procKey, errPipe: errPipe, errBuf: errBuf,
                         target: target, sshPort: sshPort, localPort: localPort, remotePort: remotePort,
                         attemptsLeft: attemptsLeft, deadline: deadline, completion: completion)
    }

    private func pollForwardReady(proc: Process, procKey: ObjectIdentifier, errPipe: Pipe, errBuf: StderrBuffer,
                                  target: String, sshPort: Int?, localPort: UInt16, remotePort: Int,
                                  attemptsLeft: Int, deadline: Double,
                                  completion: @escaping (Result<Opened, Error>) -> Void) {
        dispatchPrecondition(condition: .onQueue(queue))
        guard pendingProcs[procKey] != nil else {
            errPipe.fileHandleForReading.readabilityHandler = nil
            Self.terminateProcess(proc)
            completion(.failure(LanError("SSH tunnel was cancelled.")))
            return
        }
        if !proc.isRunning {
            let removed = pendingProcs.removeValue(forKey: procKey) != nil
            errPipe.fileHandleForReading.readabilityHandler = nil
            let detail = errBuf.text()
            let lower = detail.lowercased()
            if removed, attemptsLeft > 1,
               (lower.contains("address already in use") || lower.contains("could not request local forwarding")),
               ProcessInfo.processInfo.systemUptime < deadline - 1.0 {
                attemptConnect(target: target, sshPort: sshPort, remotePort: remotePort,
                               attemptsLeft: attemptsLeft - 1, deadline: deadline, completion: completion)
                return
            }
            if removed { pendingCount = max(0, pendingCount - 1) }
            let msg = detail.isEmpty ? "SSH tunnel to \(target) exited before connecting (code \(proc.terminationStatus))." : "SSH tunnel failed: \(detail)"
            completion(.failure(LanError(msg)))
            return
        }
        if ProcessInfo.processInfo.systemUptime >= deadline {
            _ = releasePending(procKey)
            errPipe.fileHandleForReading.readabilityHandler = nil
            Self.terminateProcess(proc)
            let detail = errBuf.text()
            let msg = detail.isEmpty ? "Timed out connecting SSH tunnel to \(target)." : "Timed out connecting SSH tunnel: \(detail)"
            completion(.failure(LanError(msg)))
            return
        }
        if Self.probeLoopbackTCP(port: localPort) {
            openLocalWebSocket(proc: proc, procKey: procKey, errPipe: errPipe, errBuf: errBuf,
                               target: target, localPort: localPort, remotePort: remotePort,
                               deadline: deadline, completion: completion)
            return
        }
        queue.asyncAfter(deadline: .now() + 0.05) { [weak self] in
            self?.pollForwardReady(proc: proc, procKey: procKey, errPipe: errPipe, errBuf: errBuf,
                                   target: target, sshPort: sshPort, localPort: localPort, remotePort: remotePort,
                                   attemptsLeft: attemptsLeft, deadline: deadline, completion: completion)
        }
    }

    private func openLocalWebSocket(proc: Process, procKey: ObjectIdentifier, errPipe: Pipe, errBuf: StderrBuffer,
                                    target: String, localPort: UInt16, remotePort: Int, deadline: Double,
                                    completion: @escaping (Result<Opened, Error>) -> Void) {
        dispatchPrecondition(condition: .onQueue(queue))
        let ws = NWProtocolWebSocket.Options()
        ws.autoReplyPing = true
        ws.maximumMessageSize = Self.maxFrame
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        let params = NWParameters(tls: nil, tcp: tcp)
        params.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)
        guard let url = URL(string: "ws://127.0.0.1:\(localPort)/") else {
            _ = releasePending(procKey)
            errPipe.fileHandleForReading.readabilityHandler = nil
            Self.terminateProcess(proc)
            completion(.failure(LanError("Invalid loopback WebSocket URL.")))
            return
        }
        let conn = NWConnection(to: .url(url), using: params)
        var settled = false
        let wsTimeout = DispatchWorkItem { [weak self] in
            guard let self, !settled else { return }
            settled = true
            conn.stateUpdateHandler = nil; conn.cancel()
            _ = self.releasePending(procKey)
            errPipe.fileHandleForReading.readabilityHandler = nil
            Self.terminateProcess(proc)
            completion(.failure(LanError("SSH connected to \(target), but no Waffle session answered on remote port \(remotePort).")))
        }
        let remaining = max(1.0, deadline - ProcessInfo.processInfo.systemUptime)
        queue.asyncAfter(deadline: .now() + remaining, execute: wsTimeout)

        conn.stateUpdateHandler = { [weak self] state in
            guard let self else { conn.cancel(); Self.terminateProcess(proc); return }
            guard !settled else { return }
            switch state {
            case .ready:
                settled = true
                wsTimeout.cancel()
                guard self.releasePending(procKey) else {
                    conn.stateUpdateHandler = nil; conn.cancel()
                    errPipe.fileHandleForReading.readabilityHandler = nil
                    Self.terminateProcess(proc)
                    completion(.failure(LanError("SSH tunnel was cancelled.")))
                    return
                }
                self.nextId += 1
                let id = self.nextId
                let tunnel = Tunnel(id: id, localPort: localPort, proc: proc, conn: conn)
                self.tunnels[id] = tunnel
                conn.stateUpdateHandler = { [weak self] later in
                    guard let self else { conn.cancel(); Self.terminateProcess(proc); return }
                    switch later {
                    case .failed(let e):
                        self.emit(["type": "sshSocket", "socket": id, "event": "error", "message": e.localizedDescription, "error": e.localizedDescription])
                        self.closeOnQueue(id, notify: true, code: 1006, reason: e.localizedDescription)
                    case .cancelled:
                        self.closeOnQueue(id, notify: true, code: 1006, reason: nil)
                    default: break
                    }
                }
                proc.terminationHandler = { [weak self] ended in
                    self?.queue.async {
                        errPipe.fileHandleForReading.readabilityHandler = nil
                        guard let self, self.tunnels[id] != nil else { return }
                        let detail = errBuf.text()
                        if ended.terminationStatus != 0 && !detail.isEmpty {
                            self.emit(["type": "sshSocket", "socket": id, "event": "error", "message": "SSH tunnel closed: \(detail)", "error": "SSH tunnel closed: \(detail)"])
                        }
                        self.closeOnQueue(id, notify: true, code: 1006, reason: detail.isEmpty ? nil : detail)
                    }
                }
                completion(.success(Opened(socket: id, localPort: Int(localPort))))
            case .failed(let error):
                settled = true
                wsTimeout.cancel()
                conn.stateUpdateHandler = nil; conn.cancel()
                _ = self.releasePending(procKey)
                errPipe.fileHandleForReading.readabilityHandler = nil
                Self.terminateProcess(proc)
                let detail = errBuf.text()
                let msg = detail.isEmpty
                    ? "SSH connected to \(target), but no Waffle session answered on remote port \(remotePort) (\(error.localizedDescription))."
                    : "SSH tunnel failed: \(detail)"
                completion(.failure(LanError(msg)))
            case .waiting(let error):
                if !proc.isRunning {
                    settled = true
                    wsTimeout.cancel()
                    conn.stateUpdateHandler = nil; conn.cancel()
                    _ = self.releasePending(procKey)
                    errPipe.fileHandleForReading.readabilityHandler = nil
                    let detail = errBuf.text()
                    let msg = detail.isEmpty ? "SSH tunnel failed: \(error.localizedDescription)" : "SSH tunnel failed: \(detail)"
                    completion(.failure(LanError(msg)))
                }
            case .cancelled:
                settled = true
                wsTimeout.cancel()
                _ = self.releasePending(procKey)
                errPipe.fileHandleForReading.readabilityHandler = nil
                Self.terminateProcess(proc)
                completion(.failure(LanError("SSH tunnel was cancelled.")))
            default: break
            }
        }
        proc.terminationHandler = { [weak self] _ in
            self?.queue.async {
                guard let self, !settled else { return }
                settled = true
                wsTimeout.cancel()
                conn.stateUpdateHandler = nil; conn.cancel()
                _ = self.releasePending(procKey)
                errPipe.fileHandleForReading.readabilityHandler = nil
                let detail = errBuf.text()
                let msg = detail.isEmpty
                    ? "SSH tunnel to \(target) closed before the WebSocket handshake completed."
                    : "SSH tunnel failed: \(detail)"
                completion(.failure(LanError(msg)))
            }
        }
        conn.start(queue: queue)
    }

    /// Starts emitting open + incoming WebSocket frames after the page has received the socket id.
    func startReading(_ socketId: Int) {
        queue.async { [weak self] in
            guard let self, let t = self.tunnels[socketId], !t.closed, !t.readingStarted else { return }
            t.readingStarted = true
            self.emit(["type": "sshSocket", "socket": socketId, "event": "open"])
            self.receiveNext(t)
        }
    }

    private func receiveNext(_ t: Tunnel) {
        t.conn.receiveMessage { [weak self] data, context, _, error in
            guard let self, !t.closed, self.tunnels[t.id] === t else { return }
            guard error == nil, let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata else {
                self.closeOnQueue(t.id, notify: true, code: 1006, reason: error?.localizedDescription)
                return
            }
            switch meta.opcode {
            case .text:
                let body = data ?? Data()
                guard body.count <= Self.maxFrame, let text = String(data: body, encoding: .utf8) else {
                    self.closeOnQueue(t.id, notify: true, code: 1007, reason: "Invalid UTF-8 frame")
                    return
                }
                self.emit(["type": "sshSocket", "socket": t.id, "event": "message", "data": text])
                self.receiveNext(t)
            case .binary:
                let body = data ?? Data()
                guard body.count <= Self.maxFrame else {
                    self.closeOnQueue(t.id, notify: true, code: 1009, reason: "Frame too large")
                    return
                }
                self.emit(["type": "sshSocket", "socket": t.id, "event": "message", "data": body.base64EncodedString(), "binary": true])
                self.receiveNext(t)
            case .close:
                var code = 1000
                switch meta.closeCode {
                case .protocolCode(let defined): code = Int(defined.rawValue)
                case .applicationCode(let c): code = Int(c)
                case .privateCode(let c): code = Int(c)
                @unknown default: code = 1000
                }
                let reason = data.flatMap { $0.isEmpty ? nil : String(data: $0, encoding: .utf8) }
                self.closeOnQueue(t.id, notify: true, code: code, reason: reason)
            default:
                self.receiveNext(t)
            }
        }
    }

    func send(_ socketId: Int, data: String, binary: Bool) {
        queue.async { [weak self] in
            guard let self, let t = self.tunnels[socketId], !t.closed else { return }
            let payload: Data
            let drainBytes: Int
            let opcode: NWProtocolWebSocket.Opcode
            if binary {
                guard let decoded = Data(base64Encoded: data) else {
                    self.emit(["type": "sshSocket", "socket": socketId, "event": "error", "message": "Invalid binary frame encoding.", "error": "Invalid binary frame encoding."])
                    self.closeOnQueue(socketId, notify: true, code: 1002, reason: nil)
                    return
                }
                payload = decoded
                drainBytes = decoded.count
                opcode = .binary
            } else {
                payload = Data(data.utf8)
                drainBytes = data.utf16.count
                opcode = .text
            }
            guard payload.count <= Self.maxFrame else {
                self.emit(["type": "sshSocket", "socket": socketId, "event": "error", "message": "WebSocket frame exceeds 4 MiB limit.", "error": "WebSocket frame exceeds 4 MiB limit."])
                self.closeOnQueue(socketId, notify: true, code: 1009, reason: nil)
                return
            }
            guard t.queued + payload.count <= Self.maxQueued else {
                self.emit(["type": "sshSocket", "socket": socketId, "event": "error", "message": "SSH tunnel send queue full.", "error": "SSH tunnel send queue full."])
                self.closeOnQueue(socketId, notify: true, code: 1013, reason: nil)
                return
            }
            t.queued += payload.count
            let meta = NWProtocolWebSocket.Metadata(opcode: opcode)
            let context = NWConnection.ContentContext(identifier: binary ? "ssh-bin" : "ssh-txt", metadata: [meta])
            let count = payload.count
            t.conn.send(content: payload, contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] error in
                guard let self, !t.closed, self.tunnels[socketId] === t else { return }
                t.queued = max(0, t.queued - count)
                if let error {
                    self.emit(["type": "sshSocket", "socket": socketId, "event": "error", "message": error.localizedDescription, "error": error.localizedDescription])
                    self.closeOnQueue(socketId, notify: true, code: 1006, reason: error.localizedDescription)
                } else {
                    self.emit(["type": "sshSocket", "socket": socketId, "event": "drain", "bytes": drainBytes])
                }
            })
        }
    }

    func close(_ socketId: Int, notify: Bool = false) {
        queue.async { [weak self] in
            self?.closeOnQueue(socketId, notify: notify, code: 1000, reason: nil)
        }
    }

    private func closeOnQueue(_ socketId: Int, notify: Bool, code: Int, reason: String?) {
        dispatchPrecondition(condition: .onQueue(queue))
        guard let t = tunnels.removeValue(forKey: socketId) else { return }
        t.closed = true
        t.conn.stateUpdateHandler = nil
        t.conn.cancel()
        t.proc.terminationHandler = nil
        Self.terminateProcess(t.proc)
        if notify {
            var ev: [String: Any] = ["type": "sshSocket", "socket": socketId, "event": "close", "code": code]
            if let reason, !reason.isEmpty { ev["reason"] = reason }
            emit(ev)
        }
    }

    func stopAll(wait: Bool = false) {
        var procs: [Process] = []
        queue.sync {
            let active = Array(tunnels.values)
            tunnels.removeAll()
            for t in active {
                t.closed = true
                t.conn.stateUpdateHandler = nil
                t.conn.cancel()
                t.proc.terminationHandler = nil
                procs.append(t.proc)
            }
            let pending = Array(pendingProcs.values)
            pendingProcs.removeAll()
            pendingCount = 0
            procs.append(contentsOf: pending)
        }
        for p in procs { if p.isRunning { p.terminate() } }
        if wait && !procs.isEmpty {
            let deadline = ProcessInfo.processInfo.systemUptime + 0.5
            while procs.contains(where: \.isRunning) && ProcessInfo.processInfo.systemUptime < deadline {
                usleep(20_000)
            }
            for p in procs where p.isRunning {
                let pid = p.processIdentifier
                if pid > 0 { kill(pid, SIGKILL) }
            }
        } else if !procs.isEmpty {
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.5) {
                for p in procs where p.isRunning {
                    let pid = p.processIdentifier
                    if pid > 0 { kill(pid, SIGKILL) }
                }
            }
        }
    }

    private func emit(_ event: [String: Any]) {
        onEvent(event)
    }
}
