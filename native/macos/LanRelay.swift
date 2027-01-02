// Same-network live sessions for the macOS app (docs/collaboration.md).
//
// While a host shares a session as "Visible on this network", LanRelay runs the Waffle relay protocol
// (version 2, lan mode, as collab/relay/waffle_relay.py with `lan`: one room, an info message with the
// session's public facts, binary routed frames op=0x2, the relay's limits) over WebSocket bound
// explicitly to loopback plus filtered Wi-Fi/Ethernet (en*) private addresses and, when enabled,
// strictly detected Tailscale (utun* carrying both fd7a:115c:a1e0::/48 and 100.64.0.0/10) — never
// public IPv4/IPv6, cellular, generic VPN utun*, or ISP CGNAT on en*. Advertises with Bonjour as
// _waffle._tcp under the session's display name only. Nothing listens before start or after stop.
// Joining still needs the session's key: the relay sees only ciphertext.
import CryptoKit
import Foundation
import Network

// MARK: - IP, CIDR & shared WebSocket helpers

struct LanIP: Equatable, Hashable {
    enum Kind: Equatable, Hashable { case v4(IPv4Address), v6(IPv6Address) }
    let kind: Kind

    init(_ v4: IPv4Address) { kind = .v4(v4) }
    init(_ v6: IPv6Address) {
        let clean = v6.interface == nil ? v6 : (IPv6Address(v6.rawValue) ?? v6)
        kind = clean.asIPv4.map(Kind.v4) ?? .v6(clean)
    }

    private var ip: IPAddress { switch kind { case .v4(let a): return a; case .v6(let a): return a } }
    var isV4: Bool { if case .v4 = kind { return true }; return false }
    var bytes: [UInt8] { [UInt8](ip.rawValue) }
    var isLoopback: Bool { ip.isLoopback }
    var isLinkLocal: Bool { ip.isLinkLocal }
    var isTailscaleV4: Bool { isV4 && bytes[0] == 100 && (64...127).contains(bytes[1]) }
    var isTailscaleV6: Bool { !isV4 && bytes.prefix(6).elementsEqual([0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0]) }
    var isTailscale: Bool { isTailscaleV4 || isTailscaleV6 }
    /// RFC1918 IPv4 (10/8, 172.16/12, 192.168/16) or unique-local IPv6 (fc00::/7) excluding Tailscale.
    var isPrivateLan: Bool {
        let b = bytes
        return isV4
            ? (b[0] == 10 || (b[0] == 172 && (16...31).contains(b[1])) || (b[0] == 192 && b[1] == 168))
            : ((b[0] & 0xfe) == 0xfc && !isTailscaleV6)
    }
    var text: String { switch kind { case .v4(let a): return a.debugDescription; case .v6(let a): return a.debugDescription.lowercased() } }
    var rateKey: String { isV4 ? text : bytes.prefix(8).map { String(format: "%02x", $0) }.joined() + "/64" }

    /// Strict dotted-quad IPv4 parser (rejects inet_aton shorthand, hex, and leading-zero octal forms).
    static func strictIPv4(_ s: String) -> IPv4Address? {
        let parts = s.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4, parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy { $0.isASCII && $0.isNumber } && ($0.count == 1 || $0.first != "0") }) else { return nil }
        return IPv4Address(s)
    }

    static func parse(_ s: String) -> LanIP? {
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, !t.contains("%") else { return nil }
        if let v4 = strictIPv4(t) { return LanIP(v4) }
        return IPv6Address(t).map(LanIP.init)
    }

    static func from(sockaddr sa: UnsafePointer<sockaddr>, length: Int) -> LanIP? {
        guard length >= MemoryLayout<sockaddr>.size else { return nil }
        switch Int32(sa.pointee.sa_family) {
        case AF_INET where length >= MemoryLayout<sockaddr_in>.size:
            var sin = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
            return withUnsafeBytes(of: &sin.sin_addr) { IPv4Address(Data($0)).map(LanIP.init) }
        case AF_INET6 where length >= MemoryLayout<sockaddr_in6>.size:
            var sin6 = sa.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee }
            guard sin6.sin6_scope_id == 0 else { return nil }
            return withUnsafeBytes(of: &sin6.sin6_addr) { IPv6Address(Data($0)).map(LanIP.init) }
        default: return nil
        }
    }

    static func from(endpoint: NWEndpoint) -> LanIP? {
        guard case .hostPort(let host, _) = endpoint else { return nil }
        switch host {
        case .ipv4(let a): return LanIP(a)
        case .ipv6(let a): return LanIP(a)
        case .name(let name, _): return parse(name)
        @unknown default: return nil
        }
    }
}

struct LanCIDR: Equatable {
    let bytes: [UInt8]   // 4 bytes (IPv4) or 16 bytes (IPv6), host bits zeroed
    let prefix: Int      // 0...32 (IPv4) or 0...128 (IPv6)

    private init(rawBytes: [UInt8], prefix: Int) {
        var masked = [UInt8](repeating: 0, count: rawBytes.count)
        let full = prefix / 8, rem = prefix % 8
        for i in 0..<full { masked[i] = rawBytes[i] }
        if rem > 0 { masked[full] = rawBytes[full] & (UInt8(0xff) << (8 - rem)) }
        self.bytes = masked; self.prefix = prefix
    }

    static func parse(_ text: String) -> LanCIDR? {
        let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty, !s.contains("%") else { return nil }
        let parts = s.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 1 || parts.count == 2 else { return nil }
        let host = String(parts[0])
        let rawBytes: [UInt8], maxBits: Int
        if let v4 = LanIP.strictIPv4(host) { rawBytes = [UInt8](v4.rawValue); maxBits = 32 }
        else if let v6 = IPv6Address(host) { rawBytes = [UInt8](v6.rawValue); maxBits = 128 }
        else { return nil }
        let prefix: Int
        if parts.count == 2 {
            guard !parts[1].isEmpty, parts[1].allSatisfy({ $0.isASCII && $0.isNumber }),
                  let p = Int(parts[1]), (0...maxBits).contains(p) else { return nil }
            prefix = p
        } else { prefix = maxBits }
        if maxBits == 128, prefix >= 96, let mapped = IPv6Address(Data(rawBytes))?.asIPv4 {
            return LanCIDR(rawBytes: [UInt8](mapped.rawValue), prefix: prefix - 96)
        }
        return LanCIDR(rawBytes: rawBytes, prefix: prefix)
    }

    func contains(_ ip: LanIP) -> Bool {
        let target = ip.bytes
        guard target.count == bytes.count else { return false }
        let full = prefix / 8, rem = prefix % 8
        for i in 0..<full where target[i] != bytes[i] { return false }
        return rem == 0 || (target[full] & (UInt8(0xff) << (8 - rem))) == bytes[full]
    }
}

/// Shared WebSocket-over-TCP parameters for both LanRelay listeners and SshTunnels loopback sockets.
func makeWebSocketParameters(maxFrame: Int) -> NWParameters {
    let ws = NWProtocolWebSocket.Options()
    ws.autoReplyPing = true
    ws.maximumMessageSize = maxFrame
    let tcp = NWProtocolTCP.Options()
    tcp.noDelay = true
    let params = NWParameters(tls: nil, tcp: tcp)
    params.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)
    return params
}

// MARK: - LanRelay

final class LanRelay {
    static let service = "_waffle._tcp", defaultPort: UInt16 = 48765, maxCidrs = 256
    private static let localNetworkDeniedMessage =
        "Local network access is blocked by macOS. Enable Waffle in System Settings › Privacy & Security › Local Network, then try again."
    private static let binaryMagicVer: UInt8 = 0x51
    private let queueKey = DispatchSpecificKey<UInt8>()

    struct InterfaceAddress { let name: String; let flags: Int32; let ip: LanIP }

    struct NetworkInventory: Equatable {
        let lan: [String]
        let tailscale: [String]
        var all: [String] { lan + tailscale }
    }

    private struct StartConfig {
        let ordered, orderedLan: [String]
        let tailscaleSet: Set<String>
        let primary: String?
        let advertise, loopbackOnly: Bool
        let serviceName: String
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
            case "room_idle": break   // public relay's rule for abandoned rooms; never on the local network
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
        var heard: Double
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
    private var pendingStartCompletion: ((Result<[String: Any], Error>) -> Void)?
    private var sweeper: DispatchSourceTimer?
    private var peers: [ObjectIdentifier: Peer] = [:]
    private var byAddress: [String: Int] = [:]
    private var queueTotal = 0
    private var joinLog: [String: [Double]] = [:], roomJoinLog: [String: [Double]] = [:]
    private var room = "", salt = "", name = "", host: String?
    private var proto: Int?
    private var ownerHash: String?
    private var active: Double = ProcessInfo.processInfo.systemUptime
    private var loopbackOnlyMode = false
    private var includeTailscaleMode = true
    private var allowedLocalIPs: Set<LanIP> = []
    private var allowRules: [LanCIDR] = [], blockRules: [LanCIDR] = []

    init() { queue.setSpecific(key: queueKey, value: 1) }

    private func onQueueSync<T>(_ body: () -> T) -> T {
        DispatchQueue.getSpecific(key: queueKey) != nil ? body() : queue.sync(execute: body)
    }

    var running: Bool { onQueueSync { !listeners.isEmpty } }

    deinit { _ = stop() }

    private static func now() -> Double { ProcessInfo.processInfo.systemUptime }

    /// Strict 64 lowercase ASCII hex digits.
    static func isHex64(_ s: String) -> Bool {
        s.utf8.count == 64 && s.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    static func bytes(hex: String) -> Data? {
        let u = Array(hex.utf8)
        guard u.count % 2 == 0 else { return nil }
        let nib: (UInt8) -> UInt8? = { (48...57).contains($0) ? $0 - 48 : ((97...102).contains($0) ? $0 - 87 : nil) }
        var out = Data(capacity: u.count / 2)
        for i in stride(from: 0, to: u.count, by: 2) {
            guard let hi = nib(u[i]), let lo = nib(u[i + 1]) else { return nil }
            out.append((hi << 4) | lo)
        }
        return out
    }

    static func cleanServiceName(_ raw: String) -> String {
        let sanitized = String(String.UnicodeScalarView(raw.unicodeScalars.map {
            ($0.value < 0x20 || $0.value == 0x7F) ? UnicodeScalar(UInt8(0x20)) : $0
        }))
        let collapsed = sanitized.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        var out = "", byteCount = 0
        for ch in collapsed {
            let n = String(ch).utf8.count
            if byteCount + n > 63 { break }
            out.append(ch); byteCount += n
        }
        return out.isEmpty ? "Waffle session" : out
    }

    private static func parseCidrs(_ raw: [String], label: String) throws -> [LanCIDR] {
        guard raw.count <= maxCidrs else { throw LanError("Too many collaboration \(label) CIDRs (maximum \(maxCidrs)).") }
        return try raw.map { s in
            guard let c = LanCIDR.parse(s) else { throw LanError("Invalid collaboration \(label) CIDR: \(s)") }
            return c
        }
    }

    /// Starts listening (the default port, else any free one) and, with `advertise`, Bonjour.
    func start(room: String, salt: String, name: String, advertise: Bool = true, loopbackOnly: Bool = false,
               includeTailscale: Bool = true, allowCidrs: [String] = [], blockCidrs: [String] = [], host: String? = nil,
               proto: Int? = nil, completion: @escaping (Result<[String: Any], Error>) -> Void) {
        guard Self.isHex64(room) else { completion(.failure(LanError("Not a session id."))); return }
        guard (16...64).contains(salt.unicodeScalars.count) else { completion(.failure(LanError("Not a session salt."))); return }
        let normalizedProto: Int?
        if let proto, proto != 0 {
            guard (1...99).contains(proto) else { completion(.failure(LanError("Invalid protocol version."))); return }
            normalizedProto = proto
        } else {
            normalizedProto = nil
        }
        let parsedAllow: [LanCIDR], parsedBlock: [LanCIDR]
        do {
            parsedAllow = try Self.parseCidrs(allowCidrs, label: "allowlist")
            parsedBlock = try Self.parseCidrs(blockCidrs, label: "blocklist")
        } catch {
            completion(.failure(error)); return
        }
        let serviceName = Self.cleanServiceName(name)
        let inventory = loopbackOnly ? NetworkInventory(lan: [], tailscale: []) : Self.networkInventory(includeTailscale: includeTailscale)
        guard loopbackOnly || !inventory.all.isEmpty else {
            let msg = includeTailscale
                ? "This computer is not on a local network (no Wi-Fi, Ethernet, or Tailscale address)."
                : "This computer is not on a local network (no Wi-Fi or Ethernet address)."
            completion(.failure(LanError(msg))); return
        }
        let primaryLan = Self.primary(among: inventory.lan)
        let orderedLan = primaryLan.map { p in [p] + inventory.lan.filter { $0 != p } } ?? inventory.lan
        let orderedTailscale = inventory.tailscale
        // Never promote Tailscale to primary ahead of physical LAN when physical LAN exists.
        let primary = primaryLan ?? (orderedLan.isEmpty ? orderedTailscale.first : nil)
        let ordered = orderedLan + orderedTailscale
        let cfg = StartConfig(ordered: ordered, orderedLan: orderedLan, tailscaleSet: Set(orderedTailscale),
                              primary: primary, advertise: advertise, loopbackOnly: loopbackOnly, serviceName: serviceName)
        _ = stop()
        queue.async { [weak self] in
            guard let self else { completion(.failure(LanError("Sharing on the local network was cancelled."))); return }
            self.finishStart(.failure(LanError("Sharing on the local network was cancelled.")))
            self.cancelListeners()
            self.startGeneration &+= 1
            let gen = self.startGeneration
            self.pendingStartCompletion = completion
            self.room = room; self.salt = salt; self.name = serviceName
            self.host = host.flatMap { !$0.isEmpty && $0.unicodeScalars.count <= 80 ? $0 : nil }
            self.proto = normalizedProto
            self.ownerHash = nil; self.joinLog = [:]; self.roomJoinLog = [:]; self.queueTotal = 0
            self.active = Self.now()
            self.loopbackOnlyMode = loopbackOnly; self.includeTailscaleMode = includeTailscale
            self.allowRules = parsedAllow; self.blockRules = parsedBlock
            self.allowedLocalIPs = Set(ordered.compactMap { LanIP.parse($0) })
            self.listen(port: Self.defaultPort, cfg: cfg, fallback: true, generation: gen)
        }
    }

    private static func nwHost(for ip: String) -> NWEndpoint.Host? {
        if let v4 = IPv4Address(ip) { return .ipv4(v4) }
        return IPv6Address(ip).map { .ipv6($0) }
    }

    private static func isLocalNetworkDenied(_ error: NWError) -> Bool {
        switch error {
        case .dns(let code): return code == -65570 /* kDNSServiceErr_PolicyDenied */
        case .posix(let code): return code == .EPERM || code == .EACCES
        default: return false
        }
    }

    private static func isAddressInUse(_ error: NWError) -> Bool {
        if case .posix(.EADDRINUSE) = error { return true }; return false
    }

    private static func makeListenerParams(bindIP: String, port: NWEndpoint.Port, isTailscale: Bool) -> NWParameters? {
        guard let host = nwHost(for: bindIP) else { return nil }
        let params = makeWebSocketParameters(maxFrame: Limits.frame)
        params.prohibitedInterfaceTypes = isTailscale ? [.cellular] : [.cellular, .other]
        params.includePeerToPeer = false
        params.allowLocalEndpointReuse = true
        params.requiredLocalEndpoint = .hostPort(host: host, port: port)
        return params
    }

    private static func stopListener(_ l: NWListener) {
        l.stateUpdateHandler = nil; l.newConnectionHandler = nil; l.cancel()
    }

    private func cancelListeners() {
        dispatchPrecondition(condition: .onQueue(queue))
        startTimeout?.cancel(); startTimeout = nil
        listeners.forEach(Self.stopListener)
        listeners.removeAll()
    }

    private func finishStart(_ result: Result<[String: Any], Error>) {
        dispatchPrecondition(condition: .onQueue(queue))
        startTimeout?.cancel(); startTimeout = nil
        guard let done = pendingStartCompletion else { return }
        pendingStartCompletion = nil
        done(result)
    }

    private func createListener(bindIP: String, port: NWEndpoint.Port, isTailscale: Bool,
                                service: NWListener.Service? = nil) throws -> NWListener {
        guard let params = Self.makeListenerParams(bindIP: bindIP, port: port, isTailscale: isTailscale) else {
            throw LanError("Could not listen on the local network: invalid bind address.")
        }
        let listener = try NWListener(using: params)
        if let service { listener.service = service }
        listener.newConnectionHandler = { [weak self] conn in self?.accept(conn) }
        return listener
    }

    /// On `queue` only: binds explicit per-address NWListeners (127.0.0.1 + each filtered LAN/Tailscale IP).
    private func listen(port: UInt16, cfg: StartConfig, fallback: Bool, generation gen: UInt64) {
        dispatchPrecondition(condition: .onQueue(queue))
        guard startGeneration == gen else { return }

        let nwPort = port == 0 ? NWEndpoint.Port.any : NWEndpoint.Port(rawValue: port)!
        let primaryBind = cfg.loopbackOnly ? "127.0.0.1" : (cfg.ordered.first ?? "127.0.0.1")
        let primaryIsTailscale = !cfg.loopbackOnly && cfg.tailscaleSet.contains(primaryBind)
        let willAdvertise = cfg.advertise && !cfg.loopbackOnly && !primaryIsTailscale
        let bonjour: NWListener.Service? = willAdvertise
            ? NWListener.Service(name: cfg.serviceName, type: Self.service, domain: nil,
                                 txtRecord: NetService.data(fromTXTRecord: ["v": Data("2".utf8)]))
            : nil

        let firstListener: NWListener
        do {
            firstListener = try createListener(bindIP: primaryBind, port: nwPort, isTailscale: primaryIsTailscale, service: bonjour)
        } catch {
            if fallback { listen(port: 0, cfg: cfg, fallback: false, generation: gen) }
            else {
                let msg = (error as? LanError)?.message ?? "Could not listen on the local network: \(error.localizedDescription)"
                finishStart(.failure(LanError(msg)))
            }
            return
        }

        var finished = false
        var lastWaiting: NWError?
        let cancelAll: () -> Void = { [weak self] in self?.cancelListeners() }
        let failStart: (Error, Bool) -> Void = { [weak self] error, allowFallback in
            guard let self, !finished, self.startGeneration == gen else { return }
            finished = true
            cancelAll()
            if allowFallback && fallback { self.listen(port: 0, cfg: cfg, fallback: false, generation: gen) }
            else { self.finishStart(.failure(error)) }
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
        startTimeout?.cancel(); startTimeout = timeoutItem
        queue.asyncAfter(deadline: .now() + Limits.startTimeout, execute: timeoutItem)

        firstListener.stateUpdateHandler = { [weak self, weak firstListener] state in
            guard let firstListener else { return }
            guard let self else { Self.stopListener(firstListener); return }
            guard self.startGeneration == gen else { Self.stopListener(firstListener); return }
            guard !finished else { return }
            switch state {
            case .ready:
                self.startTimeout?.cancel(); self.startTimeout = nil
                firstListener.stateUpdateHandler = nil
                guard let boundPort = firstListener.port?.rawValue, boundPort > 0 else {
                    failStart(LanError("Could not determine the bound local network port."), true); return
                }
                if cfg.loopbackOnly {
                    finished = true; self.sweep()
                    self.finishStart(.success([
                        "port": Int(boundPort), "addresses": cfg.ordered, "primary": cfg.primary ?? NSNull(),
                        "advertised": cfg.advertise, "name": cfg.serviceName,
                    ]))
                    return
                }
                let extras = ["127.0.0.1"] + cfg.ordered.dropFirst()
                self.bindSecondary(addresses: extras, boundPort: boundPort, primaryBind: primaryBind,
                                   tailscaleSet: cfg.tailscaleSet, generation: gen) { [weak self] boundAddresses in
                    guard let self, !finished, self.startGeneration == gen else { return }
                    guard boundAddresses.contains("127.0.0.1") else {
                        failStart(LanError("Could not listen on loopback port \(boundPort)."), true); return
                    }
                    finished = true
                    let activeOrdered = cfg.ordered.filter { boundAddresses.contains($0) }
                    let activeLan = cfg.orderedLan.filter { boundAddresses.contains($0) }
                    let activeTailscale = activeOrdered.filter { cfg.tailscaleSet.contains($0) }
                    let activePrimary = cfg.primary.flatMap { activeOrdered.contains($0) ? $0 : nil }
                        ?? (activeLan.isEmpty ? activeTailscale.first : nil)
                    self.allowedLocalIPs = Set(activeOrdered.compactMap { LanIP.parse($0) })
                    var out: [String: Any] = [
                        "port": Int(boundPort), "addresses": activeOrdered, "primary": activePrimary ?? NSNull(),
                        "advertised": willAdvertise, "name": cfg.serviceName,
                    ]
                    if !activeTailscale.isEmpty { out["tailscale"] = activeTailscale }
                    self.sweep()
                    self.finishStart(.success(out))
                }
            case .waiting(let error):
                lastWaiting = error
                if Self.isAddressInUse(error) && fallback {
                    failStart(LanError("Port in use"), true)
                } else if Self.isLocalNetworkDenied(error) {
                    // On macOS 15+, Bonjour registration enters .waiting(.dns(-65570)) while the
                    // Local Network prompt is shown (Apple TN3179); wait for startTimeout.
                    if case .dns(-65570) = error, willAdvertise { break }
                    failStart(LanError(Self.localNetworkDeniedMessage), false)
                }
            case .failed(let error):
                let denied = Self.isLocalNetworkDenied(error)
                let msg = denied ? Self.localNetworkDeniedMessage : "Could not listen on the local network: \(error.localizedDescription)"
                failStart(LanError(msg), !denied)
            case .cancelled:
                failStart(LanError("Sharing on the local network was cancelled."), false)
            default: break
            }
        }
        listeners = [firstListener]
        firstListener.start(queue: queue)
    }

    /// Binds 127.0.0.1 and any secondary LAN/Tailscale addresses on `boundPort`. On `queue` only.
    private func bindSecondary(addresses: [String], boundPort: UInt16, primaryBind: String,
                               tailscaleSet: Set<String>, generation gen: UInt64,
                               done: @escaping (Set<String>) -> Void) {
        dispatchPrecondition(condition: .onQueue(queue))
        var bound: Set<String> = [primaryBind]
        guard !addresses.isEmpty, let nwPort = NWEndpoint.Port(rawValue: boundPort) else { done(bound); return }
        var remaining = addresses.count, completed = false
        var unsettled: [ObjectIdentifier: NWListener] = [:]
        var secondaryTimeout: DispatchWorkItem?
        let finishIfDone = { [weak self] in
            guard let self, !completed, self.startGeneration == gen else { return }
            remaining -= 1
            if remaining <= 0 { completed = true; secondaryTimeout?.cancel(); secondaryTimeout = nil; done(bound) }
        }
        let timeout = DispatchWorkItem { [weak self] in
            guard let self, !completed, self.startGeneration == gen else { return }
            completed = true; secondaryTimeout = nil
            for (_, l) in unsettled { Self.stopListener(l); self.listeners.removeAll { $0 === l } }
            unsettled.removeAll()
            done(bound)
        }
        secondaryTimeout = timeout
        queue.asyncAfter(deadline: .now() + 2.0, execute: timeout)
        for addr in addresses {
            guard let extra = try? createListener(bindIP: addr, port: nwPort, isTailscale: tailscaleSet.contains(addr)) else {
                finishIfDone(); continue
            }
            let key = ObjectIdentifier(extra)
            unsettled[key] = extra
            extra.stateUpdateHandler = { [weak self, weak extra] state in
                guard let extra else { return }
                guard let self, self.startGeneration == gen else { Self.stopListener(extra); return }
                guard unsettled[key] != nil else { return }
                switch state {
                case .ready:
                    unsettled.removeValue(forKey: key); extra.stateUpdateHandler = nil
                    bound.insert(addr); finishIfDone()
                case .failed, .cancelled:
                    unsettled.removeValue(forKey: key); Self.stopListener(extra)
                    self.listeners.removeAll { $0 === extra }; finishIfDone()
                case .waiting(let err) where Self.isLocalNetworkDenied(err) || Self.isAddressInUse(err):
                    unsettled.removeValue(forKey: key); Self.stopListener(extra)
                    self.listeners.removeAll { $0 === extra }; finishIfDone()
                default: break
                }
            }
            listeners.append(extra)
            extra.start(queue: queue)
        }
    }

    func setHost(_ id: String?) -> [String: Any] {
        onQueueSync {
            if let id, id.unicodeScalars.count <= 80, !listeners.isEmpty { host = id }
            return ["ok": !listeners.isEmpty]
        }
    }

    @discardableResult
    func stop() -> [String: Any] {
        onQueueSync {
            startGeneration &+= 1
            cancelListeners()
            sweeper?.cancel(); sweeper = nil
            let current = Array(peers.values)
            peers.removeAll(); byAddress.removeAll(); queueTotal = 0; allowedLocalIPs.removeAll()
            for p in current {
                p.closing = true; p.dropped = true; p.id = nil; p.queued = 0
                p.watcher?.cancel(); p.watcher = nil; p.conn.stateUpdateHandler = nil
                let conn = p.conn
                let meta = NWProtocolWebSocket.Metadata(opcode: .close)
                meta.closeCode = .protocolCode(.goingAway)
                conn.send(content: nil, contentContext: NWConnection.ContentContext(identifier: "close", metadata: [meta]),
                          isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
                queue.asyncAfter(deadline: .now() + 0.5) { conn.cancel() }
            }
            finishStart(.failure(LanError("Sharing on the local network was cancelled.")))
        }
        return ["stopped": true]
    }

    // ---- connections ----

    /// Validates remote IP under CIDR policy and network class (loopback always allowed; blocklist
    /// always wins; explicit non-empty allowCidrs permits explicitly allowlisted subnets, matching Python & Windows).
    static func isRemoteAllowed(_ remote: LanIP, loopbackOnly: Bool, includeTailscale: Bool,
                                allowCidrs: [LanCIDR], blockCidrs: [LanCIDR]) -> Bool {
        if remote.isLoopback { return true }
        if loopbackOnly { return false }
        if blockCidrs.contains(where: { $0.contains(remote) }) { return false }
        if !allowCidrs.isEmpty { return allowCidrs.contains(where: { $0.contains(remote) }) }
        return remote.isPrivateLan || (includeTailscale && remote.isTailscale)
    }

    private func accept(_ conn: NWConnection) {
        guard !listeners.isEmpty,
              let remote = LanIP.from(endpoint: conn.endpoint),
              Self.isRemoteAllowed(remote, loopbackOnly: loopbackOnlyMode, includeTailscale: includeTailscaleMode,
                                   allowCidrs: allowRules, blockCidrs: blockRules) else {
            conn.cancel(); return
        }
        if let localEP = conn.currentPath?.localEndpoint, let localIP = LanIP.from(endpoint: localEP),
           !(localIP.isLoopback || (!loopbackOnlyMode && allowedLocalIPs.contains(localIP))) {
            conn.cancel(); return
        }
        let address = remote.rateKey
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
                if let localEP = conn.currentPath?.localEndpoint, let localIP = LanIP.from(endpoint: localEP),
                   !(localIP.isLoopback || (!self.loopbackOnlyMode && self.allowedLocalIPs.contains(localIP))) {
                    self.drop(p)
                }
            case .failed, .cancelled: self.drop(p)
            default: break
            }
        }
        conn.start(queue: queue)
        receive(p); watch(p)
    }

    private func watch(_ p: Peer) {
        p.watcher?.cancel()
        guard !p.closing, peers[ObjectIdentifier(p)] != nil else { return }
        let left = (p.heard + (p.id == nil ? Limits.joinTimeout : Limits.idle)) - Self.now()
        if left <= 0 { close(p, p.id == nil ? 1008 : 1001); return }
        let item = DispatchWorkItem { [weak self] in self?.watch(p) }
        p.watcher = item
        queue.asyncAfter(deadline: .now() + left, execute: item)
    }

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
                if !members.isEmpty, t - self.active > Limits.lanRoomIdle { members.forEach { self.close($0, 1001) } }
            }
        }
        sweeper = timer; timer.resume()
    }

    private func receive(_ p: Peer) {
        p.conn.receiveMessage { [weak self] data, context, _, error in
            guard let self, !p.closing, self.peers[ObjectIdentifier(p)] != nil else { return }
            guard error == nil, let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata else {
                if error != nil || data == nil { self.drop(p) } else { self.receive(p) }
                return
            }
            switch meta.opcode {
            case .close: self.drop(p)
            case .binary, .text:
                let isBinary = meta.opcode == .binary
                if isBinary && p.id == nil { self.close(p, 1002); return }
                let body = data ?? Data()
                if !isBinary && p.id == nil && body.count > Limits.preJoinFrame { self.close(p, 1009); return }
                guard body.count <= Limits.frame else { self.close(p, 1009); return }
                if !isBinary && String(data: body, encoding: .utf8) == nil { self.close(p, 1007); return }
                p.heard = Self.now()
                let wait = p.id == nil ? 0 : self.throttle(p, body.count)
                let go = { [weak self] in
                    guard let self, !p.closing, self.peers[ObjectIdentifier(p)] != nil else { return }
                    let next: () -> Void = { [weak self] in
                        guard let self, !p.closing, self.peers[ObjectIdentifier(p)] != nil else { return }
                        self.receive(p)
                    }
                    if isBinary { self.handleBinary(p, body, next: next) } else { self.handle(p, body, next: next) }
                }
                if wait > 0 { self.queue.asyncAfter(deadline: .now() + wait, execute: go) } else { go() }
            default: self.receive(p)
            }
        }
    }

    private func throttle(_ p: Peer, _ size: Int) -> Double {
        let now = Self.now()
        if now - p.windowStart > Limits.rateWindow { p.windowStart = now; p.windowCount = 0; p.windowBytes = 0 }
        p.windowCount += 1; p.windowBytes += size
        guard p.windowCount > Limits.rateMessages || p.windowBytes > Limits.rateBytes else { return 0 }
        let wait = max(0, (p.windowStart + Limits.rateWindow) - now)
        p.windowStart = now + wait; p.windowCount = 1; p.windowBytes = size
        return wait
    }

    private func drop(_ p: Peer) {
        leave(p); p.closing = true
        p.watcher?.cancel(); p.watcher = nil
        p.conn.stateUpdateHandler = nil; p.conn.cancel()
        if !p.dropped { p.dropped = true; queueTotal = max(0, queueTotal - p.queued); p.queued = 0 }
        guard peers.removeValue(forKey: ObjectIdentifier(p)) != nil else { return }
        if let n = byAddress[p.address] { if n <= 1 { byAddress.removeValue(forKey: p.address) } else { byAddress[p.address] = n - 1 } }
    }

    private func abort(_ p: Peer) { if !p.dropped { drop(p) } }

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

    private func close(_ p: Peer, _ code: UInt16) {
        guard !p.closing else { return }
        p.closing = true; leave(p)
        let defined: [UInt16: NWProtocolWebSocket.CloseCode.Defined] = [
            1000: .normalClosure, 1001: .goingAway, 1002: .protocolError,
            1003: .unsupportedData, 1007: .invalidFramePayloadData, 1008: .policyViolation, 1009: .messageTooBig,
        ]
        let meta = NWProtocolWebSocket.Metadata(opcode: .close)
        if let known = defined[code] { meta.closeCode = .protocolCode(known) }
        let conn = p.conn
        conn.send(content: nil, contentContext: NWConnection.ContentContext(identifier: "close", metadata: [meta]),
                  isComplete: true, completion: .contentProcessed { [weak self] _ in if let self { self.drop(p) } else { conn.cancel() } })
        queue.asyncAfter(deadline: .now() + 2) { [weak self] in if let self { self.drop(p) } else { conn.cancel() } }
    }

    private func joined() -> [Peer] { peers.values.filter { $0.id != nil && !$0.closing } }

    private func send(_ p: Peer, _ obj: [String: Any]) {
        if let data = try? JSONSerialization.data(withJSONObject: obj) { sendFrame(p, data, opcode: .text) }
    }

    /// Enqueues one frame. Only aborts `p` if `p` itself exceeds `Limits.queue`; global `queueTotal`
    /// is enforced on the sender via `roomFor` / `settle`, never by aborting healthy recipients.
    private func sendFrame(_ p: Peer, _ data: Data, opcode: NWProtocolWebSocket.Opcode) {
        guard !p.closing, !p.dropped else { return }
        let count = data.count
        if p.queued + count > Limits.queue { abort(p); return }
        p.queued += count; queueTotal += count
        let meta = NWProtocolWebSocket.Metadata(opcode: opcode)
        let context = NWConnection.ContentContext(identifier: opcode == .binary ? "b" : "m", metadata: [meta])
        p.conn.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] error in
            guard let self, !p.dropped else { return }
            p.queued = max(0, p.queued - count)
            self.queueTotal = max(0, self.queueTotal - count)
            if error != nil { self.drop(p) }
        })
    }

    private func refuse(_ p: Peer, _ why: String) { send(p, ["t": "error", "e": why]); close(p, 1008) }

    private static func sha256(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

    private static func prune(_ log: inout [String: [Double]], now: Double, window: Double) {
        for (addr, times) in log {
            let fresh = times.filter { now - $0 <= window }
            if fresh.isEmpty { log.removeValue(forKey: addr) } else { log[addr] = fresh }
        }
    }

    private static func admit(_ log: inout [String: [Double]], _ address: String, _ limit: Int, _ seconds: Double) -> Bool {
        let now = Self.now()
        if log.count > 64 { prune(&log, now: now, window: seconds) }
        var times = (log[address] ?? []).filter { now - $0 <= seconds }
        defer { log[address] = times.isEmpty ? nil : times }
        guard times.count < limit else { return false }
        times.append(now); return true
    }

    /// Unified forwarding: lane 2 sheds per target without ever aborting; other lanes wait via
    /// `roomFor` (up to `2 * stall`) for global `queueTotal` before sending and settling.
    private func forward(_ sender: Peer, _ targets: [Peer], _ data: Data, opcode: NWProtocolWebSocket.Opcode,
                         lane: UInt8 = 1, next: @escaping () -> Void) {
        guard !targets.isEmpty else { next(); return }
        active = Self.now()
        if lane == 2 {
            let count = data.count
            for o in targets where !o.closing && !o.dropped && o.queued <= Limits.queueSoft
                && o.queued + count <= Limits.queue && queueTotal + count <= Limits.queueTotal {
                sendFrame(o, data, opcode: opcode)
            }
            next(); return
        }
        roomFor(sender, data.count * targets.count, until: Self.now() + 2 * Limits.stall) { [weak self] in
            guard let self, !sender.closing, !sender.dropped else { return }
            let live = targets.filter { !$0.closing && !$0.dropped }
            for o in live { self.sendFrame(o, data, opcode: opcode) }
            self.settle(sender, live, until: Self.now() + Limits.stall, then: next)
        }
    }

    private func roomFor(_ sender: Peer, _ size: Int, until deadline: Double, then ready: @escaping () -> Void) {
        guard !sender.closing, !sender.dropped else { return }
        if queueTotal == 0 || queueTotal + size <= Limits.queueTotal { ready(); return }
        if Self.now() >= deadline { abort(sender); return }
        queue.asyncAfter(deadline: .now() + 0.05) { [weak self] in self?.roomFor(sender, size, until: deadline, then: ready) }
    }

    private func handleBinary(_ p: Peer, _ body: Data, next: @escaping () -> Void) {
        guard let id = p.id else { close(p, 1002); return }
        let base = body.startIndex, end = body.endIndex
        guard body.count >= 1, body[base] == Self.binaryMagicVer else { close(p, 1003); return }
        guard body.count >= 4 else { close(p, 1002); return }
        let lane = body[base + 1], flags = body[base + 2], addrField = body[base + 3], routeMode = flags & 0x03
        guard lane <= 3, (flags & 0x04) == 0, routeMode == 0x01 || routeMode == 0x02 else { close(p, 1002); return }
        let others = joined().filter { $0 !== p }
        let targets: [Peer], payloadStart: Data.Index
        if routeMode == 0x01 {
            guard addrField == 0 else { close(p, 1002); return }
            payloadStart = base + 4; targets = others
        } else {
            let count = Int(addrField)
            guard (1...64).contains(count) else { close(p, 1002); return }
            var offset = base + 4, wanted = Set<String>()
            for _ in 0..<count {
                guard offset < end else { close(p, 1002); return }
                let cidLen = Int(body[offset]); offset += 1
                guard (1...32).contains(cidLen), offset + cidLen <= end,
                      let cid = String(bytes: body[offset..<(offset + cidLen)], encoding: .ascii) else { close(p, 1002); return }
                wanted.insert(cid); offset += cidLen
            }
            payloadStart = offset; targets = others.filter { wanted.contains($0.id ?? "") }
        }
        guard payloadStart < end else { close(p, 1002); return }
        guard !targets.isEmpty else { next(); return }
        let senderBytes = Array(id.utf8)
        guard (1...32).contains(senderBytes.count) else { next(); return }
        var out = Data(capacity: 4 + senderBytes.count + (end - payloadStart))
        out.append(contentsOf: [Self.binaryMagicVer, lane, (flags & ~0x03) | 0x04, UInt8(senderBytes.count)])
        out.append(contentsOf: senderBytes)
        out.append(body[payloadStart..<end])
        forward(p, targets, out, opcode: .binary, lane: lane, next: next)
    }

    private func handle(_ p: Peer, _ data: Data, next: @escaping () -> Void) {
        guard let id = p.id else { join(p, data, next: next); return }
        guard let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let t = m["t"] as? String else { next(); return }
        switch t {
        case "m":
            guard let d = m["d"] as? String, let out = try? JSONSerialization.data(withJSONObject: ["t": "m", "d": d, "from": id]) else { next(); return }
            let others = joined().filter { $0 !== p }
            let targets = (m["to"] as? [Any]).map { to in
                let wanted = Set(to.prefix(64).compactMap { $0 as? String })
                return others.filter { wanted.contains($0.id ?? "") }
            } ?? others
            forward(p, targets, out, opcode: .text, next: next)
        case "sig":
            if let d = m["d"] as? String, d.unicodeScalars.count <= Limits.signal, let to = m["to"] as? String,
               let o = joined().first(where: { $0.id == to && $0 !== p }),
               let out = try? JSONSerialization.data(withJSONObject: ["t": "sig", "from": id, "d": d]) {
                forward(p, [o], out, opcode: .text, next: next)
            } else { next() }
        case "p":
            send(p, ["t": "p"]); next()
        default: next()
        }
    }

    private func settle(_ sender: Peer, _ targets: [Peer], until deadline: Double, then next: @escaping () -> Void) {
        guard !sender.closing, !sender.dropped else { return }
        let behind = targets.filter { !$0.closing && !$0.dropped && $0.queued > Limits.queueSoft }
        if !behind.isEmpty {
            if Self.now() >= deadline { behind.forEach { abort($0) } }
            else { queue.asyncAfter(deadline: .now() + 0.02) { [weak self] in self?.settle(sender, behind, until: deadline, then: next) }; return }
        }
        if queueTotal > Limits.queueTotal {
            if Self.now() >= deadline + Limits.stall { abort(sender); return }
            queue.asyncAfter(deadline: .now() + 0.05) { [weak self] in self?.settle(sender, [], until: deadline, then: next) }
            return
        }
        next()
    }

    private func join(_ p: Peer, _ data: Data, next: @escaping () -> Void) {
        guard let parsed = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) else { close(p, 1008); return }
        let m = parsed as? [String: Any] ?? [:]
        if m["t"] as? String == "info", !p.asked {
            p.asked = true
            var info: [String: Any] = ["t": "info", "v": 2, "salt": salt, "name": name, "host": host ?? NSNull()]
            if let proto { info["proto"] = proto }
            send(p, info)
            next(); return
        }
        guard m["t"] as? String == "join" else { refuse(p, "The room key does not match this room."); return }
        guard Self.admit(&joinLog, p.address, Limits.joins, 60) else {
            refuse(p, "Too many joins from this address; try again in a minute."); return
        }
        guard let r = m["room"] as? String, let auth = m["auth"] as? String,
              Self.isHex64(r), Self.isHex64(auth), let raw = Self.bytes(hex: auth), Self.sha256(raw) == r else {
            refuse(p, "The room key does not match this room."); return
        }
        guard r == room else { refuse(p, "This Waffle session is not shared here any more."); return }
        var own: String?
        if let token = m["own"] as? String, (16...128).contains(token.unicodeScalars.count) { own = Self.sha256(Data(token.utf8)) }
        let others = joined()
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
        watch(p); next()
    }

    // ---- addresses and browsing ----

    private static func hasNumericSuffix(_ name: String, prefix: String) -> Bool {
        name.hasPrefix(prefix) && name.count > prefix.count && name.dropFirst(prefix.count).allSatisfy { $0.isASCII && $0.isNumber }
    }

    /// Pure interface classifier: `en<N>` private RFC1918/ULA as LAN; `utun<N>` carrying BOTH
    /// `fd7a:115c:a1e0::/48` and `100.64.0.0/10` as Tailscale (when enabled).
    static func classifyInterfaces(_ entries: [InterfaceAddress], includeTailscale: Bool = true) -> NetworkInventory {
        var lanV4: [String] = [], lanV6: [String] = [], utunOrder: [String] = []
        var utunBuckets: [String: (v4: [String], v6: [String])] = [:]
        func appendUnique(_ list: inout [String], _ v: String) { if !list.contains(v) { list.append(v) } }
        for e in entries where e.flags & IFF_UP != 0 && e.flags & IFF_LOOPBACK == 0 {
            if hasNumericSuffix(e.name, prefix: "en") {
                guard e.flags & IFF_POINTOPOINT == 0, e.ip.isPrivateLan else { continue }
                if e.ip.isV4 { appendUnique(&lanV4, e.ip.text) } else { appendUnique(&lanV6, e.ip.text) }
            } else if includeTailscale && hasNumericSuffix(e.name, prefix: "utun") && e.ip.isTailscale {
                if utunBuckets[e.name] == nil { utunOrder.append(e.name); utunBuckets[e.name] = ([], []) }
                if e.ip.isTailscaleV4 { appendUnique(&utunBuckets[e.name]!.v4, e.ip.text) }
                else { appendUnique(&utunBuckets[e.name]!.v6, e.ip.text) }
            }
        }
        var tsV4: [String] = [], tsV6: [String] = []
        for name in utunOrder {
            guard let b = utunBuckets[name], !b.v4.isEmpty && !b.v6.isEmpty else { continue }
            b.v4.forEach { appendUnique(&tsV4, $0) }
            b.v6.forEach { appendUnique(&tsV6, $0) }
        }
        return NetworkInventory(lan: lanV4 + lanV6, tailscale: tsV4 + tsV6)
    }

    static func networkInventory(includeTailscale: Bool = true) -> NetworkInventory {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0, let first = list else { return NetworkInventory(lan: [], tailscale: []) }
        defer { freeifaddrs(list) }
        let entries: [InterfaceAddress] = sequence(first: first, next: { $0.pointee.ifa_next }).compactMap { item in
            guard let sa = item.pointee.ifa_addr,
                  let ip = LanIP.from(sockaddr: sa, length: Int(sa.pointee.sa_len)) else { return nil }
            return InterfaceAddress(name: String(cString: item.pointee.ifa_name), flags: Int32(item.pointee.ifa_flags), ip: ip)
        }
        return classifyInterfaces(entries, includeTailscale: includeTailscale)
    }

    static func addresses(includeTailscale: Bool = true) -> [String] { networkInventory(includeTailscale: includeTailscale).all }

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

    static func browse(seconds: Double = 2.5, includeTailscale: Bool = true,
                       completion: @escaping (Result<[[String: Any]], Error>) -> Void) {
        Finder(seconds: seconds, includeTailscale: includeTailscale, completion: completion).begin()
    }

    private final class Finder: NSObject, NetServiceBrowserDelegate, NetServiceDelegate {
        private let browser = NetServiceBrowser(), seconds: Double, includeTailscale: Bool
        private let completion: (Result<[[String: Any]], Error>) -> Void
        private var services: [NetService] = [], found: [[String: Any]] = []
        private var keep: Finder?, finished = false, timer: DispatchWorkItem?
        init(seconds: Double, includeTailscale: Bool, completion: @escaping (Result<[[String: Any]], Error>) -> Void) {
            self.seconds = seconds; self.includeTailscale = includeTailscale; self.completion = completion
        }
        func begin() {
            keep = self; browser.delegate = self
            browser.schedule(in: .main, forMode: .common)
            browser.searchForServices(ofType: LanRelay.service + ".", inDomain: "local.")
            let item = DispatchWorkItem { [weak self] in self?.finish() }
            timer = item; DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: item)
        }
        func netServiceBrowser(_ browser: NetServiceBrowser, didNotSearch errorDict: [String: NSNumber]) {
            guard !finished else { return }
            let code = errorDict[NetService.errorCode]?.intValue ?? 0
            let msg = (code == -65570 || code == -72008 || code == -72000)
                ? LanRelay.localNetworkDeniedMessage
                : "Could not browse for sessions on the local network (error \(code)). Check macOS Local Network privacy settings."
            finish(error: LanError(msg))
        }
        func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
            guard !finished, services.count < 64 else { return }
            services.append(service); service.delegate = self
            service.resolve(withTimeout: max(0.5, seconds - 0.5))
        }
        func netServiceDidResolveAddress(_ sender: NetService) {
            guard !finished, (1...65535).contains(sender.port) else { return }
            let cleanName = String(sender.name.prefix(64))
            for data in sender.addresses ?? [] where found.count < 64 {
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
        private func finish(error: Error? = nil) {
            guard !finished else { return }
            finished = true; timer?.cancel(); timer = nil
            browser.delegate = nil; browser.stop()
            for s in services { s.delegate = nil; s.stop() }
            services.removeAll()
            if let error { completion(.failure(error)) }
            else {
                let key = { (s: [String: Any]) in ((s["name"] as? String ?? "").lowercased(), (s["address"] as? String ?? "").contains(":") ? 1 : 0) }
                completion(.success(found.sorted { key($0) < key($1) }))
            }
            keep = nil
        }
    }
}

struct LanError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}
