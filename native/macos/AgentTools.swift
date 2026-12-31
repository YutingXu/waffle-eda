import CryptoKit
import Darwin
import Foundation

/// Local CLI agent broker and thin --mcp-stdio relay for macOS (mirrors native/agent_tools.py).
///
/// Security invariants:
/// - Isolated store: supportDirectory/agent-tools.json written atomically with 0o600 permissions.
/// - Binary pinning: records symlink-resolved path + SHA-256; re-verifies before every spawn.
/// - Host-owned MCP config: rejects arbitrary mcpConfig from JS; constructs the single `waffle`
///   stdio server entry natively with scoped WAFFLE_LIVE_ENDPOINT / WAFFLE_LIVE_TOKEN.
/// - Process-group isolation: spawns via posix_spawn with POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT.
/// - SIGPIPE safety: F_SETNOSIGPIPE on pipes and SO_NOSIGPIPE on all Unix sockets.
/// - Per-connection FD lock & thread-safe TurnState across reader/writer/watcher threads.
final class AgentTools {
    static let shared = AgentTools()
    static let agentIdPattern = try! NSRegularExpression(pattern: "^[a-z0-9][a-z0-9_-]{0,31}$")
    static let turnIdPattern = try! NSRegularExpression(pattern: "^[\\w.:-]{1,128}$")
    static let maxProbe = 16, maxArgs = 64, maxArgChars = 4096, maxConcurrent = 4
    static let maxStdinBytes = 4 * 1024 * 1024, maxMcpLineBytes = 8 * 1024 * 1024
    static let maxStdoutBytes = 16 * 1024 * 1024, maxStderrBytes = 4 * 1024 * 1024

    static let envAllowExact: Set<String> = [
        "HOME", "USER", "LOGNAME", "LANG", "TERM", "TMPDIR", "PATH",
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
        "http_proxy", "https_proxy", "all_proxy", "no_proxy",
        "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS", "COLORTERM"
    ]
    static let envAllowPrefix = ["LC_", "XDG_"]
    static let envStripPrefix = ["LD_", "DYLD_", "PYTHON", "NODE_OPTIONS", "RUBYOPT", "PERL5"]

    private let lock = NSLock()
    private var turns: [String: TurnState] = [:]
    private var reqToTurn: [String: String] = [:]
    private var eventSink: (([String: Any]) -> Void)?
    private let storeOverrideURL: URL?

    init(storeURL: URL? = nil) { self.storeOverrideURL = storeURL }

    private var storeURL: URL { storeOverrideURL ?? HostFiles.supportDirectory.appendingPathComponent("agent-tools.json") }
    private static var hostExecutable: String { Bundle.main.executablePath ?? CommandLine.arguments.first ?? "" }

    func setEventSink(_ sink: (([String: Any]) -> Void)?) { lock.withLock { eventSink = sink } }
    private func emit(_ ev: [String: Any]) { lock.withLock { eventSink }?(ev) }

    static func matches(_ re: NSRegularExpression, _ s: String) -> Bool { ExternalTools.matches(re, s) }
    static func resolved(_ path: String) -> String { ExternalTools.resolved(path) }

    static func executable(_ path: String) -> String? {
        guard path.hasPrefix("/"), path.utf8.count < 4096, !path.contains("\0") else { return nil }
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: path, isDirectory: &isDir), !isDir.boolValue else { return nil }
        return FileManager.default.isExecutableFile(atPath: path) ? path : nil
    }

    static func sha256File(_ path: String) throws -> String {
        guard let fh = FileHandle(forReadingAtPath: path) else { throw HostFiles.failure("Unable to read binary.") }
        defer { try? fh.close() }
        var hasher = SHA256()
        while true {
            let chunk = fh.readData(ofLength: 65536)
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        return ProjectWrites.hex(Data(hasher.finalize()))
    }

    static func constantTimeEqual(_ a: String, _ b: String) -> Bool {
        let ab = Array(a.utf8), bb = Array(b.utf8)
        guard ab.count == bb.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<ab.count { diff |= ab[i] ^ bb[i] }
        return diff == 0
    }

    private static func setNoSigPipePipe(_ fd: Int32) { _ = fcntl(fd, F_SETNOSIGPIPE, 1) }
    private static func setNoSigPipeSocket(_ fd: Int32) {
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    }

    private static func withUnixAddress<T>(_ path: String, _ body: (UnsafePointer<sockaddr>, socklen_t) -> T) -> T? {
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        guard bytes.count < MemoryLayout.size(ofValue: addr.sun_path) else { return nil }
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            for i in 0..<bytes.count { raw[i] = bytes[i] }
            raw[bytes.count] = 0
        }
        return withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { body($0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
    }

    // ------------------------------------------------------------------ store
    private func readStore() -> [String: [String: String]] {
        guard let data = try? Data(contentsOf: storeURL),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let raw = obj["tools"] as? [String: Any] else { return [:] }
        var out: [String: [String: String]] = [:]
        for (k, v) in raw {
            guard Self.matches(Self.agentIdPattern, k), let row = v as? [String: Any],
                  let p = row["path"] as? String, !p.isEmpty,
                  let r = row["resolvedPath"] as? String, !r.isEmpty,
                  let h = row["sha256"] as? String, !h.isEmpty else { continue }
            out[k] = ["path": p, "resolvedPath": r, "sha256": h, "name": String((row["name"] as? String ?? k).prefix(80))]
        }
        return out
    }

    private func writeStore(_ tools: [String: [String: String]]) throws {
        let data = try JSONSerialization.data(withJSONObject: ["tools": tools], options: [.prettyPrinted])
        try HostFiles.atomicWrite(data, to: storeURL)
    }

    func listing() -> [String: Any] {
        lock.withLock { ["platform": "macos", "executable": Self.hostExecutable, "tools": readStore()] }
    }

    static func expandProbePath(_ path: String) -> String? {
        guard !path.isEmpty, path.utf8.count < 4096, !path.contains("\0") else { return nil }
        if path.hasPrefix("~/") {
            let home = FileManager.default.homeDirectoryForCurrentUser.path
            guard home.hasPrefix("/") else { return nil }
            return home + "/" + String(path.dropFirst(2))
        }
        return path
    }

    func probe(_ paths: Any?) -> [String] {
        (paths as? [Any] ?? []).prefix(Self.maxProbe).compactMap { $0 as? String }
            .compactMap(Self.expandProbePath).filter { Self.executable($0) != nil }
    }

    func choose(_ agentId: String, name: String, path: String) throws -> [String: String] {
        guard Self.matches(Self.agentIdPattern, agentId), let exe = Self.executable(path) else {
            throw HostFiles.failure("Choose an executable local CLI binary.")
        }
        let real = Self.resolved(exe)
        guard Self.executable(real) != nil else { throw HostFiles.failure("The selected binary target is not executable.") }
        let entry = ["path": exe, "resolvedPath": real, "sha256": try Self.sha256File(real),
                     "name": String((name.isEmpty ? agentId : name).prefix(80))]
        try lock.withLock {
            var tools = readStore()
            tools[agentId] = entry
            try writeStore(tools)
        }
        return entry
    }

    func forget(_ agentId: String) throws {
        try lock.withLock {
            var tools = readStore()
            tools.removeValue(forKey: agentId)
            try writeStore(tools)
        }
    }

    func verifyPinned(_ agentId: String) throws -> String {
        guard let entry = lock.withLock({ readStore()[agentId] }),
              let path = entry["path"], let expectedReal = entry["resolvedPath"], let expectedHash = entry["sha256"] else {
            throw HostFiles.failure("This local CLI is not configured. Choose it in Agent Access first.")
        }
        let real = Self.resolved(path)
        guard real == expectedReal, Self.executable(real) != nil else {
            throw HostFiles.failure("The pinned CLI binary moved or changed target. Re-confirm it in Agent Access.")
        }
        guard Self.constantTimeEqual(try Self.sha256File(real), expectedHash) else {
            throw HostFiles.failure("The pinned CLI binary changed on disk. Re-confirm it in Agent Access.")
        }
        return real
    }

    /// The folders in which a pinned program finds its helpers: its own first (npm and nvm keep node beside it), then those of
    /// Homebrew. An app opened from Finder is given only the folders of the system.
    private func searchPath(_ agentId: String, binary: String) -> String {
        let chosen = lock.withLock { readStore()[agentId]?["path"] } ?? binary
        let own = [chosen, binary].map { ($0 as NSString).deletingLastPathComponent }
        let app = (ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(separator: ":").map(String.init)
        var seen = Set<String>()
        return (own + ["/opt/homebrew/bin", "/usr/local/bin"] + app).filter { seen.insert($0).inserted }.joined(separator: ":")
    }

    // ------------------------------------------------------------------ process & IPC
    private final class TurnState {
        let turnId: String, scratchDir: URL
        let stateLock = NSLock(), stdinLock = NSLock(), doneSem = DispatchSemaphore(value: 0)
        var pid: pid_t = 0, stdinFD: Int32 = -1, mcpServer: McpUnixServer? = nil
        private var _cancelled = false, _truncated = false
        private var _timedOut: String? = nil, _lastActivity = ProcessInfo.processInfo.systemUptime
        init(turnId: String, scratchDir: URL) { self.turnId = turnId; self.scratchDir = scratchDir }
        func touch() { stateLock.withLock { _lastActivity = ProcessInfo.processInfo.systemUptime } }
        var lastActivity: TimeInterval { stateLock.withLock { _lastActivity } }
        var cancelled: Bool { stateLock.withLock { _cancelled } }
        func markCancelled() { stateLock.withLock { _cancelled = true } }
        var timedOut: String? { stateLock.withLock { _timedOut } }
        func setTimedOut(_ v: String) { stateLock.withLock { _timedOut = v } }
        var truncated: Bool { stateLock.withLock { _truncated } }
        func markTruncated() { stateLock.withLock { _truncated = true } }
    }

    private static func randomTokenHex() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return ProjectWrites.hex(Data(bytes))
    }

    private static func safeEnv(path: String, endpoint: String?, token: String?) -> [String] {
        var env: [String: String] = [:]
        for (k, v) in ProcessInfo.processInfo.environment {
            if envStripPrefix.contains(where: { k.hasPrefix($0) }) { continue }
            if envAllowExact.contains(k) || envAllowPrefix.contains(where: { k.hasPrefix($0) }) { env[k] = v }
        }
        env["NO_COLOR"] = "1"
        env["PATH"] = path
        if let endpoint, let token { env["WAFFLE_LIVE_ENDPOINT"] = endpoint; env["WAFFLE_LIVE_TOKEN"] = token }
        return env.map { "\($0.key)=\($0.value)" }
    }

    private static func tomlQuoted(_ s: String) -> String {
        "\"" + s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
    }

    private static func liveEnv(_ endpoint: String, _ token: String) -> [String: String] {
        ["WAFFLE_LIVE_ENDPOINT": endpoint, "WAFFLE_LIVE_TOKEN": token]
    }

    private static func buildWaffleMcpConfig(hostCmd: [String], endpoint: String, token: String, agentId: String) -> [String: Any] {
        var server: [String: Any] = [
            "type": "stdio", "command": hostCmd.first ?? "", "args": Array(hostCmd.dropFirst()), "env": liveEnv(endpoint, token)
        ]
        if agentId == "pi" { server["exposure"] = "direct" } // Pi declares a server's tools to the model only then
        return ["mcpServers": ["waffle": server]]
    }

    private static func expandArgs(_ rawArgs: [String], hostCmd: [String], cfgPath: String?) -> [String] {
        let tomlCmd = tomlQuoted(hostCmd.first ?? "")
        let tomlArgs = "[" + hostCmd.dropFirst().map(tomlQuoted).joined(separator: ", ") + "]"
        return rawArgs.map { a in
            if a == "{mcp_config}", let cfgPath { return cfgPath }
            return a.replacingOccurrences(of: "{waffle_mcp_command}", with: tomlCmd)
                    .replacingOccurrences(of: "{waffle_mcp_args_toml}", with: tomlArgs)
        }
    }

    func start(_ spec: [String: Any], hostMcpCmd: [String]? = nil) throws -> [String: Any] {
        guard let turnId = spec["turnId"] as? String, Self.matches(Self.turnIdPattern, turnId),
              let agentId = spec["agentId"] as? String, Self.matches(Self.agentIdPattern, agentId) else {
            throw HostFiles.failure("Invalid agent turn request.")
        }
        if spec["mcpConfig"] != nil { throw HostFiles.failure("Arbitrary mcpConfig is not permitted; use includeWaffleMcpConfig.") }
        let rawArgs = spec["args"] as? [Any] ?? []
        guard rawArgs.count <= Self.maxArgs else { throw HostFiles.failure("Too many CLI arguments.") }
        let checkedArgs: [String] = try rawArgs.map {
            guard let s = $0 as? String, s.utf16.count <= Self.maxArgChars, !s.contains("\0") else {
                throw HostFiles.failure("Invalid CLI arguments.")
            }
            return s
        }
        let stdinText = spec["stdinText"] as? String
        if let st = stdinText, st.utf8.count > Self.maxStdinBytes { throw HostFiles.failure("Agent prompt exceeds stdin limit.") }
        let keepStdin = (spec["keepStdinOpen"] as? Bool) ?? false
        let includeMcp = (spec["includeWaffleMcpConfig"] as? Bool) ?? false
        let includeEnv = (spec["includeWaffleEnvInChild"] as? Bool) ?? (!includeMcp)
        let idleMs = (spec["idleTimeoutMs"] as? NSNumber)?.doubleValue ?? 120_000
        let wallMs = (spec["wallTimeoutMs"] as? NSNumber)?.doubleValue ?? 600_000
        guard idleMs.isFinite, wallMs.isFinite, idleMs >= 1_000, idleMs <= 600_000, wallMs >= 1_000, wallMs <= 1_800_000 else {
            throw HostFiles.failure("Invalid agent timeout.")
        }

        let binary = try verifyPinned(agentId)
        let baseTmp = FileManager.default.temporaryDirectory
        let scratchParent = (baseTmp.path.utf8.count + 26 < 100) ? baseTmp : URL(fileURLWithPath: "/tmp", isDirectory: true)
        let scratch = scratchParent.appendingPathComponent("wfl-" + String(Self.randomTokenHex().prefix(12)), isDirectory: true)
        try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: true)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: scratch.path)

        let state = TurnState(turnId: turnId, scratchDir: scratch)
        let reserved = lock.withLock { () -> Bool in
            guard turns.count < Self.maxConcurrent, turns[turnId] == nil else { return false }
            turns[turnId] = state
            return true
        }
        guard reserved else {
            try? FileManager.default.removeItem(at: scratch)
            throw HostFiles.failure("Too many agent turns are running or duplicate turn id.")
        }

        do {
            let token = Self.randomTokenHex()
            let sockPath = scratch.appendingPathComponent("m.sock").path
            state.mcpServer = try McpUnixServer(turnId: turnId, socketPath: sockPath, token: token,
                                                onActivity: { state.touch() },
                                                onRequest: { [weak self] reqId, message in
                guard let self else { return }
                self.lock.withLock { self.reqToTurn[reqId] = turnId }
                self.emit(["type": "mcp_request", "turnId": turnId, "requestId": reqId, "message": message])
            })

            let cmd = hostMcpCmd ?? [Self.hostExecutable, "--mcp-stdio"]
            var cfgPath: String? = nil
            if includeMcp {
                // Pi has no argument for it: it reads .pi/mcp.json in its working folder.
                let folder = agentId == "pi" ? scratch.appendingPathComponent(".pi", isDirectory: true) : scratch
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                let cfgURL = folder.appendingPathComponent("mcp.json")
                let data = try JSONSerialization.data(withJSONObject: Self.buildWaffleMcpConfig(hostCmd: cmd, endpoint: sockPath, token: token, agentId: agentId), options: [.prettyPrinted])
                try HostFiles.atomicWrite(data, to: cfgURL)
                cfgPath = cfgURL.path
            }
            let args = Self.expandArgs(checkedArgs, hostCmd: cmd, cfgPath: cfgPath)
            let envList = Self.safeEnv(path: searchPath(agentId, binary: binary), endpoint: includeEnv ? sockPath : nil, token: includeEnv ? token : nil)
            let (pid, inFD, outFD, errFD) = try Self.spawnProcessGroup(binary: binary, args: args, env: envList, cwd: scratch.path)
            Self.setNoSigPipePipe(inFD)
            state.pid = pid
            state.stdinLock.withLock { state.stdinFD = inFD }

            DispatchQueue.global(qos: .userInitiated).async {
                self.watchTurn(state: state, outFD: outFD, errFD: errFD, idleSec: idleMs / 1000.0, wallSec: wallMs / 1000.0)
            }
            DispatchQueue.global(qos: .userInitiated).async {
                state.stdinLock.withLock {
                    if let st = stdinText, !st.isEmpty, state.stdinFD >= 0 { _ = ProjectWrites.writeAll(Data(st.utf8), to: state.stdinFD) }
                    if !keepStdin, state.stdinFD >= 0 { Darwin.close(state.stdinFD); state.stdinFD = -1 }
                }
            }
            return ["turnId": turnId, "started": true, "scratchDir": scratch.path, "mcpCommand": cmd.first ?? "", "mcpArgs": Array(cmd.dropFirst()),
                    "mcpEnv": Self.liveEnv(sockPath, token)]
        } catch {
            cleanupTurn(state)
            throw error
        }
    }

    func sendStdin(_ turnId: String, text: String) -> Bool {
        guard text.utf8.count <= Self.maxStdinBytes, let state = lock.withLock({ turns[turnId] }) else { return false }
        let ok = state.stdinLock.withLock { state.stdinFD >= 0 && ProjectWrites.writeAll(Data(text.utf8), to: state.stdinFD) }
        if ok { state.touch() }
        return ok
    }

    func mcpReply(_ requestId: String, response: Any?) -> Bool {
        let state = lock.withLock { reqToTurn.removeValue(forKey: requestId).flatMap { turns[$0] } }
        return state?.mcpServer?.reply(requestId: requestId, response: response) ?? false
    }

    func cancel(_ turnId: String) -> Bool {
        guard let state = lock.withLock({ turns[turnId] }) else { return false }
        state.markCancelled()
        Self.killGroup(state.pid)
        return true
    }

    func stopAll(wait: Bool = true) {
        let active = lock.withLock { Array(turns.values) }
        let ends = active.map { state in state.markCancelled(); return Self.killGroup(state.pid) }, limit = DispatchTime.now() + 2.5
        if wait { for end in ends + active.map(\.doneSem) { _ = end.wait(timeout: limit) } }
    }

    private static func spawnProcessGroup(binary: String, args: [String], env: [String], cwd: String) throws -> (pid_t, Int32, Int32, Int32) {
        var inPipe: [Int32] = [-1, -1], outPipe: [Int32] = [-1, -1], errPipe: [Int32] = [-1, -1]
        guard pipe(&inPipe) == 0, pipe(&outPipe) == 0, pipe(&errPipe) == 0 else {
            for fd in inPipe + outPipe + errPipe where fd >= 0 { Darwin.close(fd) }
            throw HostFiles.failure("Unable to create pipes for local CLI.")
        }
        var actions: posix_spawn_file_actions_t? = nil
        posix_spawn_file_actions_init(&actions)
        defer { posix_spawn_file_actions_destroy(&actions) }
        posix_spawn_file_actions_adddup2(&actions, inPipe[0], STDIN_FILENO)
        posix_spawn_file_actions_adddup2(&actions, outPipe[1], STDOUT_FILENO)
        posix_spawn_file_actions_adddup2(&actions, errPipe[1], STDERR_FILENO)
        _ = cwd.withCString { posix_spawn_file_actions_addchdir_np(&actions, $0) }

        var attr: posix_spawnattr_t? = nil
        posix_spawnattr_init(&attr)
        defer { posix_spawnattr_destroy(&attr) }
        posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT))
        posix_spawnattr_setpgroup(&attr, 0)

        let cArgv = ([binary] + args).map { strdup($0) } + [nil]
        let cEnv = env.map { strdup($0) } + [nil]
        defer { for p in cArgv { free(p) }; for p in cEnv { free(p) } }
        var pid: pid_t = 0
        let rc = binary.withCString { posix_spawn(&pid, $0, &actions, &attr, cArgv, cEnv) }
        Darwin.close(inPipe[0]); Darwin.close(outPipe[1]); Darwin.close(errPipe[1])
        if rc != 0 {
            Darwin.close(inPipe[1]); Darwin.close(outPipe[0]); Darwin.close(errPipe[0])
            throw HostFiles.failure("Failed to launch local CLI (errno \(rc)).")
        }
        return (pid, inPipe[1], outPipe[0], errPipe[0])
    }

    /// These programs and all that stand under them now, also one with a session of its own, out of reach of the group's signal.
    private static func below(_ pids: Set<pid_t>) -> Set<pid_t> {
        var known = pids, next = Array(pids), list = [pid_t](repeating: 0, count: 1024)
        while let parent = next.popLast() {
            let bytes = proc_listpids(UInt32(PROC_PPID_ONLY), UInt32(parent), &list, Int32(list.count * MemoryLayout<pid_t>.size))
            for pid in list.prefix(max(0, Int(bytes)) / MemoryLayout<pid_t>.size) where pid > 0 && known.insert(pid).inserted { next.append(pid) }
        }
        return known
    }

    /// Ends a program and what it started: politely, and after two seconds for good. Its group outlives the first process, so the
    /// group itself is asked whether anything is left. A program with a group of its own is found where it stands under the first
    /// one; one that has cut loose from it before is not. Signals the semaphore once nothing is left.
    @discardableResult
    private static func killGroup(_ pid: pid_t) -> DispatchSemaphore {
        let gone = DispatchSemaphore(value: 0)
        guard pid > 0 else { gone.signal(); return gone }
        let found = below([pid])
        func tell(_ sig: Int32, _ pids: Set<pid_t>) -> Bool {
            pids.reduce(Darwin.kill(-pid, sig) == 0) { left, one in (one != pid && Darwin.kill(one, sig) == 0) || left }
        }
        guard tell(SIGTERM, found) else { gone.signal(); return gone }
        DispatchQueue.global(qos: .userInitiated).async {
            let limit = ProcessInfo.processInfo.systemUptime + 2.0
            while tell(0, found) {
                if ProcessInfo.processInfo.systemUptime >= limit { _ = tell(SIGKILL, below(found)); break }
                usleep(50_000)
            }
            gone.signal()
        }
        return gone
    }

    private static func incompleteUtf8SuffixCount(_ data: Data) -> Int {
        let count = data.count
        guard count > 0 else { return 0 }
        for i in 1...min(count, 4) {
            let b = data[count - i]
            if (b & 0x80) == 0 { return 0 }
            if (b & 0xC0) == 0xC0 {
                let expected = (b & 0xE0) == 0xC0 ? 2 : (b & 0xF0) == 0xE0 ? 3 : (b & 0xF8) == 0xF0 ? 4 : 0
                return expected > 0 && i < expected ? i : 0
            }
        }
        return 0
    }

    private func pumpStream(turnId: String, kind: String, fd: Int32, cap: Int, state: TurnState) {
        defer { Darwin.close(fd) }
        var total = 0, buf = [UInt8](repeating: 0, count: 4096), pending = Data(), lastFlush = ProcessInfo.processInfo.systemUptime
        while true {
            let n = Darwin.read(fd, &buf, buf.count)
            if n < 0 { if errno == EINTR { continue }; break }
            if n == 0 { break }
            state.touch()
            let remain = cap - total
            if remain <= 0 { state.markTruncated(); continue }
            let take = min(n, remain)
            if take < n { state.markTruncated() }
            total += take
            pending.append(contentsOf: buf[0..<take])
            let now = ProcessInfo.processInfo.systemUptime
            if pending.count >= 16384 || pending.contains(10) || now - lastFlush >= 0.016 {
                let tailLen = Self.incompleteUtf8SuffixCount(pending), emitLen = pending.count - tailLen
                if emitLen > 0 {
                    let text = String(decoding: Data(pending[0..<emitLen]), as: UTF8.self)
                    pending = tailLen > 0 ? Data(pending[emitLen...]) : Data()
                    lastFlush = now
                    if !text.isEmpty { emit(["type": kind, "turnId": turnId, "text": text]) }
                }
            }
        }
        if !pending.isEmpty {
            let text = String(decoding: pending, as: UTF8.self)
            if !text.isEmpty { emit(["type": kind, "turnId": turnId, "text": text]) }
        }
    }

    private func watchTurn(state: TurnState, outFD: Int32, errFD: Int32, idleSec: Double, wallSec: Double) {
        let group = DispatchGroup()
        for (kind, fd, cap) in [("stdout", outFD, Self.maxStdoutBytes), ("stderr", errFD, Self.maxStderrBytes)] {
            group.enter()
            DispatchQueue.global(qos: .userInitiated).async {
                self.pumpStream(turnId: state.turnId, kind: kind, fd: fd, cap: cap, state: state)
                group.leave()
            }
        }
        let start = ProcessInfo.processInfo.systemUptime
        var status: Int32 = 0, ending: DispatchSemaphore?
        while true {
            let w = waitpid(state.pid, &status, WNOHANG)
            if w == state.pid || w < 0 { break }
            let now = ProcessInfo.processInfo.systemUptime
            if let reason = (now - start >= wallSec ? "wall" : (now - state.lastActivity >= idleSec && state.mcpServer?.waiting != true ? "idle" : nil)) {
                state.setTimedOut(reason)
                ending = Self.killGroup(state.pid)
                _ = waitpid(state.pid, &status, 0)
                break
            }
            usleep(100_000)
        }
        // Also what a program left behind that ended by itself. Until then the turn stands and Quit reaches it.
        _ = (ending ?? Self.killGroup(state.pid)).wait(timeout: .now() + 2.5)
        _ = group.wait(timeout: .now() + 2.0)
        let exited = (status & 0x7f) == 0
        cleanupTurn(state)
        state.doneSem.signal()
        emit([
            "type": "exit", "turnId": state.turnId,
            "code": exited ? Int((status >> 8) & 0xff) : NSNull(),
            "signal": exited ? NSNull() : Int(status & 0x7f),
            "cancelled": state.cancelled, "timedOut": state.timedOut as Any? ?? NSNull(), "truncated": state.truncated
        ])
    }

    private func cleanupTurn(_ state: TurnState) {
        state.stdinLock.withLock { if state.stdinFD >= 0 { Darwin.close(state.stdinFD); state.stdinFD = -1 } }
        lock.withLock {
            turns.removeValue(forKey: state.turnId)
            reqToTurn = reqToTurn.filter { $0.value != state.turnId }
        }
        state.mcpServer?.close()
        state.mcpServer = nil
        try? FileManager.default.removeItem(at: state.scratchDir)
    }

    // ------------------------------------------------------------------ UDS server
    private final class McpUnixServer {
        private final class ConnState {
            let fd: Int32, writeLock = NSLock()
            var closed = false
            init(fd: Int32) { self.fd = fd }
            func writeFrame(_ data: Data) -> Bool { writeLock.withLock { !closed && ProjectWrites.writeAll(data, to: fd) } }
            func close() {
                let shouldClose = writeLock.withLock { () -> Bool in
                    guard !closed else { return false }; closed = true; return true
                }
                if shouldClose { Darwin.shutdown(fd, SHUT_RDWR); Darwin.close(fd) }
            }
        }

        private let turnId: String, socketPath: String, token: String
        private let onActivity: () -> Void, onRequest: (String, Any) -> Void
        private let listenFD: Int32, lock = NSLock()
        private var closed = false, seq = 0
        private var conns: [ObjectIdentifier: ConnState] = [:], pending: [String: ConnState] = [:]

        init(turnId: String, socketPath: String, token: String, onActivity: @escaping () -> Void, onRequest: @escaping (String, Any) -> Void) throws {
            self.turnId = turnId; self.socketPath = socketPath; self.token = token
            self.onActivity = onActivity; self.onRequest = onRequest
            let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
            guard fd >= 0 else { throw HostFiles.failure("Unable to create MCP socket.") }
            AgentTools.setNoSigPipeSocket(fd)
            guard let bindRC = AgentTools.withUnixAddress(socketPath, { Darwin.bind(fd, $0, $1) }) else {
                Darwin.close(fd); throw HostFiles.failure("MCP socket path too long.")
            }
            guard bindRC == 0, Darwin.chmod(socketPath, 0o600) == 0, Darwin.listen(fd, 8) == 0 else {
                Darwin.close(fd); throw HostFiles.failure("Unable to bind MCP socket.")
            }
            self.listenFD = fd
            DispatchQueue.global(qos: .userInitiated).async { self.acceptLoop() }
        }

        private func acceptLoop() {
            while true {
                let cfd = Darwin.accept(listenFD, nil, nil)
                if cfd < 0 {
                    if lock.withLock({ closed }) || errno != EINTR { break }
                    continue
                }
                AgentTools.setNoSigPipeSocket(cfd)
                let conn = ConnState(fd: cfd)
                lock.withLock { conns[ObjectIdentifier(conn)] = conn }
                DispatchQueue.global(qos: .userInitiated).async { self.serveConn(conn) }
            }
        }

        private func serveConn(_ conn: ConnState) {
            defer {
                lock.withLock {
                    conns.removeValue(forKey: ObjectIdentifier(conn))
                    pending = pending.filter { $0.value !== conn }
                }
                conn.close()
            }
            var tv = timeval(tv_sec: 5, tv_usec: 0)
            setsockopt(conn.fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
            var buf = Data()
            guard let first = readLine(fd: conn.fd, buf: &buf, limit: 4096),
                  let hello = (try? JSONSerialization.jsonObject(with: first)) as? [String: Any],
                  let auth = hello["auth"] as? String, AgentTools.constantTimeEqual(auth, token) else { return }
            var noTimeout = timeval(tv_sec: 0, tv_usec: 0)
            setsockopt(conn.fd, SOL_SOCKET, SO_RCVTIMEO, &noTimeout, socklen_t(MemoryLayout<timeval>.size))

            while let line = readLine(fd: conn.fd, buf: &buf, limit: AgentTools.maxMcpLineBytes) {
                if line.isEmpty { continue }
                onActivity()
                guard let msg = try? JSONSerialization.jsonObject(with: line) else {
                    if var d = try? JSONSerialization.data(withJSONObject: ["jsonrpc": "2.0", "id": NSNull(), "error": ["code": -32700, "message": "Invalid JSON."]]) {
                        d.append(10); _ = conn.writeFrame(d)
                    }
                    continue
                }
                let reqId = lock.withLock { () -> String in
                    seq += 1
                    let id = "\(turnId):\(seq)"
                    pending[id] = conn
                    return id
                }
                onRequest(reqId, msg)
            }
        }

        private func readLine(fd: Int32, buf: inout Data, limit: Int) -> Data? {
            var tmp = [UInt8](repeating: 0, count: 65536)
            while true {
                if let nl = buf.firstIndex(of: 10) {
                    let line = Data(buf[..<nl]); buf.removeSubrange(...nl)
                    return line.count <= limit ? line : nil
                }
                if buf.count > limit { return nil }
                let n = Darwin.read(fd, &tmp, tmp.count)
                if n < 0 { if errno == EINTR { continue }; return nil }
                if n == 0 { return nil }
                buf.append(contentsOf: tmp[0..<n])
            }
        }

        /// The CLI waits for an answer of Waffle: a long tool is no silence of the CLI.
        var waiting: Bool { lock.withLock { !pending.isEmpty } }

        func reply(requestId: String, response: Any?) -> Bool {
            guard let conn = lock.withLock({ pending.removeValue(forKey: requestId) }) else { return false }
            guard let response, !(response is NSNull) else { return true }
            guard JSONSerialization.isValidJSONObject(response), var payload = try? JSONSerialization.data(withJSONObject: response) else { return false }
            payload.append(10)
            guard payload.count <= AgentTools.maxMcpLineBytes else { return false }
            let ok = conn.writeFrame(payload)
            if ok { onActivity() }
            return ok
        }

        func close() {
            let active = lock.withLock { () -> [ConnState] in
                closed = true
                let list = Array(conns.values); conns.removeAll(); pending.removeAll(); return list
            }
            Darwin.shutdown(listenFD, SHUT_RDWR); Darwin.close(listenFD)
            for c in active { c.close() }
            _ = Darwin.unlink(socketPath)
        }
    }

    // ------------------------------------------------------------------ --mcp-stdio relay
    static func runMcpStdio() -> Int32 {
        _ = signal(SIGPIPE, SIG_IGN)
        let env = ProcessInfo.processInfo.environment
        guard let endpoint = env["WAFFLE_LIVE_ENDPOINT"], !endpoint.isEmpty,
              let token = env["WAFFLE_LIVE_TOKEN"], token.utf8.count >= 32 else {
            fputs("Waffle --mcp-stdio requires WAFFLE_LIVE_ENDPOINT and WAFFLE_LIVE_TOKEN.\n", stderr)
            return 2
        }
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return 1 }
        setNoSigPipeSocket(fd)
        guard withUnixAddress(endpoint, { Darwin.connect(fd, $0, $1) }) == 0,
              var hello = try? JSONSerialization.data(withJSONObject: ["auth": token]) else { Darwin.close(fd); return 1 }
        hello.append(10)
        guard ProjectWrites.writeAll(hello, to: fd) else { Darwin.close(fd); return 1 }

        let group = DispatchGroup()
        group.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            var buf = [UInt8](repeating: 0, count: 65536)
            while true {
                let n = Darwin.read(fd, &buf, buf.count)
                if n < 0 { if errno == EINTR { continue }; break }
                if n == 0 || !ProjectWrites.writeAll(Data(buf[0..<n]), to: STDOUT_FILENO) { break }
            }
            group.leave()
        }

        var inBuf = Data(), chunk = [UInt8](repeating: 0, count: 65536), writeFailed = false
        while !writeFailed {
            let n = Darwin.read(STDIN_FILENO, &chunk, chunk.count)
            if n < 0 { if errno == EINTR { continue }; break }
            if n == 0 { break }
            inBuf.append(contentsOf: chunk[0..<n])
            while let nl = inBuf.firstIndex(of: 10) {
                let line = Data(inBuf[...nl]); inBuf.removeSubrange(...nl)
                if line.count <= maxMcpLineBytes && !ProjectWrites.writeAll(line, to: fd) { writeFailed = true; break }
            }
            if inBuf.count > maxMcpLineBytes { inBuf.removeAll() }
        }
        if !writeFailed && !inBuf.isEmpty && inBuf.count <= maxMcpLineBytes {
            inBuf.append(10); _ = ProjectWrites.writeAll(inBuf, to: fd)
        }
        Darwin.shutdown(fd, SHUT_WR)
        _ = group.wait(timeout: .now() + 2.0)
        Darwin.close(fd)
        return 0
    }
}
