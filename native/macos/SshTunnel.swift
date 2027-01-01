// Managed OpenSSH tunnels for the macOS app (docs/collaboration.md).
//
// Runs a host-managed OpenSSH local port forward (-N -T -L 127.0.0.1:<local>:127.0.0.1:<remote>)
// directly via /usr/bin/ssh (never a shell) and proxies a local WebSocket (text + binary frames)
// over the native bridge so guests can reach a remote host via ssh:// without leaving orphan ssh
// processes or leaking stderr pipe FDs.
import Foundation
import Network

final class SshTunnels {
    static let maxTunnels = 4, maxFrame = 4 << 20, maxQueued = 32 << 20, connectTimeout = 12.0
    private static let sshPath = "/usr/bin/ssh"
    private let queueKey = DispatchSpecificKey<UInt8>()

    struct Opened { let socket: Int; let localPort: Int }

    private final class Tunnel {
        let id: Int, localPort: UInt16, proc: Process, errPipe: Pipe, conn: NWConnection
        var queued = 0, closed = false, readingStarted = false
        init(id: Int, localPort: UInt16, proc: Process, errPipe: Pipe, conn: NWConnection) {
            self.id = id; self.localPort = localPort; self.proc = proc; self.errPipe = errPipe; self.conn = conn
        }
    }

    private final class PendingEntry {
        let proc: Process, errPipe: Pipe
        var cancel: (() -> Void)?
        init(proc: Process, errPipe: Pipe) { self.proc = proc; self.errPipe = errPipe }
    }

    private final class StderrBuffer {
        private let lock = NSLock(), eof = DispatchSemaphore(value: 0), cap = 4096
        private var data = Data(), done = false
        func append(_ chunk: Data) {
            lock.lock(); if data.count < cap { data.append(chunk.prefix(cap - data.count)) }; lock.unlock()
        }
        func markEOF() {
            lock.lock(); let fire = !done; done = true; lock.unlock()
            if fire { eof.signal() }
        }
        func waitEOF(timeout: Double = 0.2) {
            lock.lock(); let already = done; lock.unlock()
            if !already && eof.wait(timeout: .now() + timeout) == .success { eof.signal() }
        }
        func text() -> String {
            lock.lock(); let raw = String(decoding: data, as: UTF8.self); lock.unlock()
            let clean = String(raw.unicodeScalars.map { ($0.value >= 32 && $0.value != 127) ? Character($0) : " " })
            return String(clean.split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(240))
        }
    }

    private let queue = DispatchQueue(label: "atrium.ssh-tunnels")
    private let onEvent: ([String: Any]) -> Void
    private var nextId = 0, pendingCount = 0
    private var stopGeneration: UInt64 = 0
    private var tunnels: [Int: Tunnel] = [:]
    private var pendingProcs: [ObjectIdentifier: PendingEntry] = [:]
    private var terminatingProcs: [Process] = []

    init(onEvent: @escaping ([String: Any]) -> Void) {
        self.onEvent = onEvent
        queue.setSpecific(key: queueKey, value: 1)
    }

    private func onQueueSync<T>(_ body: () -> T) -> T {
        DispatchQueue.getSpecific(key: queueKey) != nil ? body() : queue.sync(execute: body)
    }

    deinit { stopAll(wait: false) }

    /// Strict target validation & normalization (collab-arch-spec §4.3; strips IPv6 brackets for /usr/bin/ssh).
    static func normalizeTarget(_ target: String) -> String? {
        guard (1...253).contains(target.utf8.count), !target.hasPrefix("-"),
              target.utf8.allSatisfy({ $0 > 0x20 && $0 < 0x7f }) else { return nil }
        let user: String?, hostPart: String
        if let at = target.firstIndex(of: "@") {
            guard target.lastIndex(of: "@") == at else { return nil }
            let u = String(target[..<at])
            guard u.range(of: #"\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z"#, options: .regularExpression) != nil else { return nil }
            user = u; hostPart = String(target[target.index(after: at)...])
        } else { user = nil; hostPart = target }
        guard !hostPart.isEmpty, !hostPart.hasPrefix("-") else { return nil }
        let normalizedHost: String
        if hostPart.hasPrefix("[") || hostPart.hasSuffix("]") || hostPart.contains(":") {
            let bracketed = hostPart.hasPrefix("[") || hostPart.hasSuffix("]")
            guard !bracketed || (hostPart.hasPrefix("[") && hostPart.hasSuffix("]")) else { return nil }
            let inner = bracketed ? String(hostPart.dropFirst().dropLast()) : hostPart
            guard inner.range(of: #"\A[0-9A-Fa-f:.]{2,45}\z"#, options: .regularExpression) != nil,
                  LanIP.parse(inner)?.isV4 == false else { return nil }
            normalizedHost = inner
        } else {
            guard hostPart.range(of: #"\A[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?\z"#, options: .regularExpression) != nil,
                  !hostPart.contains("..") else { return nil }
            normalizedHost = hostPart
        }
        return user.map { "\($0)@\(normalizedHost)" } ?? normalizedHost
    }

    static func validateTarget(_ target: String) -> Bool { normalizeTarget(target) != nil }

    static func buildArguments(target: String, sshPort: Int?, localPort: UInt16, remotePort: Int) -> [String] {
        var args = ["-N", "-T", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes",
                    "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"]
        if let sshPort { args += ["-p", String(sshPort)] }
        args += ["-L", "127.0.0.1:\(localPort):127.0.0.1:\(remotePort)", "--", normalizeTarget(target) ?? target]
        return args
    }

    private static func loopbackSockaddr(port: UInt16) -> sockaddr_in {
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        return addr
    }

    private static func allocateLoopbackPort() -> UInt16? {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { Darwin.close(fd) }
        var addr = loopbackSockaddr(port: 0), bound = sockaddr_in(), len = socklen_t(MemoryLayout<sockaddr_in>.size)
        guard withUnsafePointer(to: &addr, { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, len) } }) == 0,
              withUnsafeMutablePointer(to: &bound, { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.getsockname(fd, $0, &len) } }) == 0
        else { return nil }
        let port = UInt16(bigEndian: bound.sin_port)
        return port > 0 ? port : nil
    }

    private static func probeLoopbackTCP(port: UInt16) -> Bool {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { Darwin.close(fd) }
        let flags = fcntl(fd, F_GETFL, 0)
        if flags >= 0 { _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK) }
        var addr = loopbackSockaddr(port: port)
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        if rc == 0 { return true }
        guard errno == EINPROGRESS else { return false }
        var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
        guard Darwin.poll(&pfd, 1, 50) > 0, (pfd.revents & Int16(POLLOUT)) != 0 else { return false }
        var err: Int32 = 0, errLen = socklen_t(MemoryLayout<Int32>.size)
        return getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &errLen) == 0 && err == 0
    }

    private static func closeReadPipe(_ pipe: Pipe) {
        pipe.fileHandleForReading.readabilityHandler = nil
        try? pipe.fileHandleForReading.close()
    }

    private static func terminateProcesses(_ procs: [Process], wait: Bool = false) {
        guard !procs.isEmpty else { return }
        for p in procs where p.isRunning { p.terminate() }
        if wait {
            let deadline = ProcessInfo.processInfo.systemUptime + 0.5
            while procs.contains(where: \.isRunning) && ProcessInfo.processInfo.systemUptime < deadline { usleep(20_000) }
            for p in procs where p.isRunning && p.processIdentifier > 0 { kill(p.processIdentifier, SIGKILL) }
        } else {
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.5) {
                for p in procs where p.isRunning && p.processIdentifier > 0 { kill(p.processIdentifier, SIGKILL) }
            }
        }
    }

    private func trackTerminating(_ proc: Process) {
        dispatchPrecondition(condition: .onQueue(queue))
        terminatingProcs = terminatingProcs.filter(\.isRunning)
        if proc.isRunning { terminatingProcs.append(proc) }
    }

    private func releasePending(_ procKey: ObjectIdentifier) -> Bool {
        dispatchPrecondition(condition: .onQueue(queue))
        guard pendingProcs.removeValue(forKey: procKey) != nil else { return false }
        pendingCount = max(0, pendingCount - 1)
        return true
    }

    func connect(target: String, sshPort: Int?, remotePort: Int, completion: @escaping (Result<Opened, Error>) -> Void) {
        guard let normalized = Self.normalizeTarget(target) else { completion(.failure(LanError("Invalid SSH target."))); return }
        if let p = sshPort, !(1...65535).contains(p) { completion(.failure(LanError("Invalid SSH port."))); return }
        guard (1...65535).contains(remotePort) else { completion(.failure(LanError("Invalid remote port."))); return }
        guard FileManager.default.isExecutableFile(atPath: Self.sshPath) else {
            completion(.failure(LanError("OpenSSH (/usr/bin/ssh) is not available on this Mac."))); return
        }
        queue.async { [weak self] in
            guard let self else { completion(.failure(LanError("SSH tunnel was cancelled."))); return }
            guard self.tunnels.count + self.pendingCount < Self.maxTunnels else {
                completion(.failure(LanError("Too many SSH tunnels are open (maximum \(Self.maxTunnels))."))); return
            }
            self.pendingCount += 1
            self.attemptConnect(target: normalized, sshPort: sshPort, remotePort: remotePort, attemptsLeft: 3,
                                deadline: ProcessInfo.processInfo.systemUptime + Self.connectTimeout,
                                generation: self.stopGeneration, completion: completion)
        }
    }

    private func attemptConnect(target: String, sshPort: Int?, remotePort: Int, attemptsLeft: Int,
                                deadline: Double, generation gen: UInt64,
                                completion: @escaping (Result<Opened, Error>) -> Void) {
        dispatchPrecondition(condition: .onQueue(queue))
        guard stopGeneration == gen else {
            pendingCount = max(0, pendingCount - 1)
            completion(.failure(LanError("SSH tunnel was cancelled."))); return
        }
        guard let localPort = Self.allocateLoopbackPort() else {
            pendingCount = max(0, pendingCount - 1)
            completion(.failure(LanError("Could not allocate a local loopback port for the SSH tunnel."))); return
        }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: Self.sshPath)
        proc.arguments = Self.buildArguments(target: target, sshPort: sshPort, localPort: localPort, remotePort: remotePort)
        proc.standardInput = FileHandle.nullDevice; proc.standardOutput = FileHandle.nullDevice
        let errPipe = Pipe(), errBuf = StderrBuffer()
        proc.standardError = errPipe
        errPipe.fileHandleForReading.readabilityHandler = { handle in
            let chunk = handle.availableData
            if chunk.isEmpty { handle.readabilityHandler = nil; errBuf.markEOF() } else { errBuf.append(chunk) }
        }
        do { try proc.run() } catch {
            Self.closeReadPipe(errPipe); try? errPipe.fileHandleForWriting.close()
            pendingCount = max(0, pendingCount - 1)
            completion(.failure(LanError("Could not launch ssh: \(error.localizedDescription)"))); return
        }
        // Close parent's copy of the write end immediately so readabilityHandler observes EOF on child exit.
        try? errPipe.fileHandleForWriting.close()
        let procKey = ObjectIdentifier(proc)
        pendingProcs[procKey] = PendingEntry(proc: proc, errPipe: errPipe)
        pollForwardReady(proc: proc, procKey: procKey, errPipe: errPipe, errBuf: errBuf, target: target,
                         sshPort: sshPort, localPort: localPort, remotePort: remotePort,
                         attemptsLeft: attemptsLeft, deadline: deadline, generation: gen, completion: completion)
    }

    private func pollForwardReady(proc: Process, procKey: ObjectIdentifier, errPipe: Pipe, errBuf: StderrBuffer,
                                  target: String, sshPort: Int?, localPort: UInt16, remotePort: Int,
                                  attemptsLeft: Int, deadline: Double, generation gen: UInt64,
                                  completion: @escaping (Result<Opened, Error>) -> Void) {
        dispatchPrecondition(condition: .onQueue(queue))
        guard pendingProcs[procKey] != nil, stopGeneration == gen else {
            Self.closeReadPipe(errPipe); trackTerminating(proc); Self.terminateProcesses([proc], wait: false)
            completion(.failure(LanError("SSH tunnel was cancelled."))); return
        }
        if !proc.isRunning {
            let removed = releasePending(procKey)
            DispatchQueue.global(qos: .utility).async { [weak self] in
                errBuf.waitEOF(); Self.closeReadPipe(errPipe)
                let detail = errBuf.text()
                guard let self else { completion(.failure(LanError("SSH tunnel was cancelled."))); return }
                self.queue.async { [weak self] in
                    guard let self, self.stopGeneration == gen else {
                        completion(.failure(LanError("SSH tunnel was cancelled."))); return
                    }
                    let lower = detail.lowercased()
                    if removed, attemptsLeft > 1, ProcessInfo.processInfo.systemUptime < deadline - 1.0,
                       (lower.contains("address already in use") || lower.contains("could not request local forwarding")) {
                        self.pendingCount += 1
                        self.attemptConnect(target: target, sshPort: sshPort, remotePort: remotePort,
                                            attemptsLeft: attemptsLeft - 1, deadline: deadline,
                                            generation: gen, completion: completion)
                        return
                    }
                    let msg = detail.isEmpty
                        ? "SSH tunnel to \(target) exited before connecting (code \(proc.terminationStatus))."
                        : "SSH tunnel failed: \(detail)"
                    completion(.failure(LanError(msg)))
                }
            }
            return
        }
        if ProcessInfo.processInfo.systemUptime >= deadline {
            _ = releasePending(procKey); Self.closeReadPipe(errPipe)
            trackTerminating(proc); Self.terminateProcesses([proc], wait: false)
            let detail = errBuf.text()
            completion(.failure(LanError(detail.isEmpty ? "Timed out connecting SSH tunnel to \(target)." : "Timed out connecting SSH tunnel: \(detail)")))
            return
        }
        // Probe TCP off the serial queue so active tunnels never stall during Darwin.poll(50ms).
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let ready = Self.probeLoopbackTCP(port: localPort)
            guard let self else {
                Self.closeReadPipe(errPipe); Self.terminateProcesses([proc], wait: false)
                completion(.failure(LanError("SSH tunnel was cancelled."))); return
            }
            self.queue.async { [weak self] in
                guard let self, self.pendingProcs[procKey] != nil, self.stopGeneration == gen else {
                    Self.closeReadPipe(errPipe); Self.terminateProcesses([proc], wait: false)
                    completion(.failure(LanError("SSH tunnel was cancelled."))); return
                }
                if ready {
                    self.openLocalWebSocket(proc: proc, procKey: procKey, errPipe: errPipe, errBuf: errBuf,
                                            target: target, localPort: localPort, remotePort: remotePort,
                                            deadline: deadline, completion: completion)
                } else {
                    self.queue.asyncAfter(deadline: .now() + 0.05) { [weak self] in
                        guard let self else {
                            Self.closeReadPipe(errPipe); Self.terminateProcesses([proc], wait: false)
                            completion(.failure(LanError("SSH tunnel was cancelled."))); return
                        }
                        self.pollForwardReady(proc: proc, procKey: procKey, errPipe: errPipe, errBuf: errBuf,
                                              target: target, sshPort: sshPort, localPort: localPort, remotePort: remotePort,
                                              attemptsLeft: attemptsLeft, deadline: deadline, generation: gen,
                                              completion: completion)
                    }
                }
            }
        }
    }

    private func openLocalWebSocket(proc: Process, procKey: ObjectIdentifier, errPipe: Pipe, errBuf: StderrBuffer,
                                    target: String, localPort: UInt16, remotePort: Int, deadline: Double,
                                    completion: @escaping (Result<Opened, Error>) -> Void) {
        dispatchPrecondition(condition: .onQueue(queue))
        let q = self.queue
        var settled = false, wsTimeout: DispatchWorkItem?, activeConn: NWConnection?
        let failConnect: (_ msg: String, _ killProc: Bool) -> Void = { [weak self] msg, killProc in
            guard !settled else { return }
            settled = true
            wsTimeout?.cancel(); wsTimeout = nil
            activeConn?.stateUpdateHandler = nil; activeConn?.cancel()
            proc.terminationHandler = nil
            _ = self?.releasePending(procKey)
            Self.closeReadPipe(errPipe)
            if killProc { self?.trackTerminating(proc); Self.terminateProcesses([proc], wait: false) }
            completion(.failure(LanError(msg)))
        }
        guard let url = URL(string: "ws://127.0.0.1:\(localPort)/") else {
            failConnect("Invalid loopback WebSocket URL.", true); return
        }
        let conn = NWConnection(to: .url(url), using: makeWebSocketParameters(maxFrame: Self.maxFrame))
        activeConn = conn
        let timeout = DispatchWorkItem {
            failConnect("SSH connected to \(target), but no Waffle session answered on remote port \(remotePort).", true)
        }
        wsTimeout = timeout
        q.asyncAfter(deadline: .now() + max(1.0, deadline - ProcessInfo.processInfo.systemUptime), execute: timeout)
        pendingProcs[procKey]?.cancel = { failConnect("SSH tunnel was cancelled.", false) }

        conn.stateUpdateHandler = { [weak self] state in
            guard let self else { failConnect("SSH tunnel was cancelled.", true); return }
            guard !settled else { return }
            switch state {
            case .ready:
                guard self.releasePending(procKey) else { failConnect("SSH tunnel was cancelled.", true); return }
                settled = true; wsTimeout?.cancel(); wsTimeout = nil
                self.nextId += 1; let id = self.nextId
                self.tunnels[id] = Tunnel(id: id, localPort: localPort, proc: proc, errPipe: errPipe, conn: conn)
                conn.stateUpdateHandler = { [weak self] later in
                    guard let self else { conn.cancel(); Self.closeReadPipe(errPipe); Self.terminateProcesses([proc], wait: false); return }
                    switch later {
                    case .failed(let e): self.failSocket(id, code: 1006, message: e.localizedDescription, reason: e.localizedDescription)
                    case .cancelled: self.closeOnQueue(id, notify: true, code: 1006, reason: nil)
                    default: break
                    }
                }
                proc.terminationHandler = { [weak self] ended in
                    errBuf.waitEOF()
                    q.async { [weak self] in
                        guard let self, self.tunnels[id] != nil else { return }
                        let detail = errBuf.text()
                        if ended.terminationStatus != 0 && !detail.isEmpty {
                            self.failSocket(id, code: 1006, message: "SSH tunnel closed: \(detail)", reason: detail)
                        } else {
                            self.closeOnQueue(id, notify: true, code: 1006, reason: detail.isEmpty ? nil : detail)
                        }
                    }
                }
                completion(.success(Opened(socket: id, localPort: Int(localPort))))
            case .failed(let error):
                let detail = errBuf.text()
                failConnect(detail.isEmpty
                    ? "SSH connected to \(target), but no Waffle session answered on remote port \(remotePort) (\(error.localizedDescription))."
                    : "SSH tunnel failed: \(detail)", true)
            case .waiting(let error) where !proc.isRunning:
                DispatchQueue.global(qos: .utility).async {
                    errBuf.waitEOF()
                    q.async {
                        let detail = errBuf.text()
                        failConnect(detail.isEmpty ? "SSH tunnel failed: \(error.localizedDescription)" : "SSH tunnel failed: \(detail)", false)
                    }
                }
            case .cancelled: failConnect("SSH tunnel was cancelled.", true)
            default: break
            }
        }
        proc.terminationHandler = { _ in
            errBuf.waitEOF()
            q.async {
                let detail = errBuf.text()
                failConnect(detail.isEmpty ? "SSH tunnel to \(target) closed before the WebSocket handshake completed." : "SSH tunnel failed: \(detail)", false)
            }
        }
        conn.start(queue: q)
    }

    func startReading(_ socketId: Int) {
        queue.async { [weak self] in
            guard let self, let t = self.tunnels[socketId], !t.closed, !t.readingStarted else { return }
            t.readingStarted = true
            self.onEvent(["type": "sshSocket", "socket": socketId, "event": "open"])
            self.receiveNext(t)
        }
    }

    private func receiveNext(_ t: Tunnel) {
        t.conn.receiveMessage { [weak self] data, context, _, error in
            guard let self, !t.closed, self.tunnels[t.id] === t else { return }
            guard error == nil, let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata else {
                self.closeOnQueue(t.id, notify: true, code: 1006, reason: error?.localizedDescription); return
            }
            switch meta.opcode {
            case .text:
                let body = data ?? Data()
                guard body.count <= Self.maxFrame, let text = String(data: body, encoding: .utf8) else {
                    self.closeOnQueue(t.id, notify: true, code: 1007, reason: "Invalid UTF-8 frame"); return
                }
                self.onEvent(["type": "sshSocket", "socket": t.id, "event": "message", "data": text])
                self.receiveNext(t)
            case .binary:
                let body = data ?? Data()
                guard body.count <= Self.maxFrame else {
                    self.closeOnQueue(t.id, notify: true, code: 1009, reason: "Frame too large"); return
                }
                self.onEvent(["type": "sshSocket", "socket": t.id, "event": "message", "data": body.base64EncodedString(), "binary": true])
                self.receiveNext(t)
            case .close:
                let code: Int
                switch meta.closeCode {
                case .protocolCode(let d): code = Int(d.rawValue)
                case .applicationCode(let c), .privateCode(let c): code = Int(c)
                @unknown default: code = 1000
                }
                let reason = data.flatMap { $0.isEmpty ? nil : String(data: $0, encoding: .utf8) }
                self.closeOnQueue(t.id, notify: true, code: code, reason: reason)
            default: self.receiveNext(t)
            }
        }
    }

    func send(_ socketId: Int, data: String, binary: Bool) {
        queue.async { [weak self] in
            guard let self, let t = self.tunnels[socketId], !t.closed else { return }
            let payload: Data, drainBytes: Int, opcode: NWProtocolWebSocket.Opcode
            if binary {
                guard let decoded = Data(base64Encoded: data) else {
                    self.failSocket(socketId, code: 1002, message: "Invalid binary frame encoding."); return
                }
                payload = decoded; drainBytes = decoded.count; opcode = .binary
            } else {
                payload = Data(data.utf8); drainBytes = data.utf16.count; opcode = .text
            }
            guard payload.count <= Self.maxFrame else {
                self.failSocket(socketId, code: 1009, message: "WebSocket frame exceeds 4 MiB limit."); return
            }
            guard t.queued + payload.count <= Self.maxQueued else {
                self.failSocket(socketId, code: 1013, message: "SSH tunnel send queue full."); return
            }
            t.queued += payload.count
            let count = payload.count
            let context = NWConnection.ContentContext(identifier: binary ? "ssh-bin" : "ssh-txt",
                                                      metadata: [NWProtocolWebSocket.Metadata(opcode: opcode)])
            t.conn.send(content: payload, contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] error in
                guard let self, !t.closed, self.tunnels[socketId] === t else { return }
                t.queued = max(0, t.queued - count)
                if let error { self.failSocket(socketId, code: 1006, message: error.localizedDescription, reason: error.localizedDescription) }
                else { self.onEvent(["type": "sshSocket", "socket": socketId, "event": "drain", "bytes": drainBytes]) }
            })
        }
    }

    func close(_ socketId: Int, notify: Bool = false) {
        queue.async { [weak self] in self?.closeOnQueue(socketId, notify: notify, code: 1000, reason: nil) }
    }

    private func failSocket(_ socketId: Int, code: Int, message: String, reason: String? = nil) {
        dispatchPrecondition(condition: .onQueue(queue))
        onEvent(["type": "sshSocket", "socket": socketId, "event": "error", "message": message, "error": message])
        closeOnQueue(socketId, notify: true, code: code, reason: reason)
    }

    private func teardownTunnel(_ t: Tunnel) {
        t.closed = true
        t.conn.stateUpdateHandler = nil; t.conn.cancel()
        t.proc.terminationHandler = nil
        Self.closeReadPipe(t.errPipe)
    }

    private func closeOnQueue(_ socketId: Int, notify: Bool, code: Int, reason: String?) {
        dispatchPrecondition(condition: .onQueue(queue))
        guard let t = tunnels.removeValue(forKey: socketId) else { return }
        teardownTunnel(t)
        trackTerminating(t.proc)
        Self.terminateProcesses([t.proc], wait: false)
        if notify {
            var ev: [String: Any] = ["type": "sshSocket", "socket": socketId, "event": "close", "code": code]
            if let reason, !reason.isEmpty { ev["reason"] = reason }
            onEvent(ev)
        }
    }

    func stopAll(wait: Bool = false) {
        var procs: [Process] = []
        onQueueSync {
            stopGeneration &+= 1
            for t in tunnels.values { teardownTunnel(t); procs.append(t.proc) }
            tunnels.removeAll()
            let pending = Array(pendingProcs.values)
            pendingProcs.removeAll(); pendingCount = 0
            for entry in pending {
                entry.cancel?(); entry.proc.terminationHandler = nil; Self.closeReadPipe(entry.errPipe)
                procs.append(entry.proc)
            }
            procs.append(contentsOf: terminatingProcs.filter(\.isRunning))
            terminatingProcs = wait ? [] : procs.filter(\.isRunning)
        }
        Self.terminateProcesses(procs, wait: wait)
    }
}
