import AppKit
import CryptoKit
import Darwin
import Foundation
import Security

// Install update on macOS (docs/upgrading.md, "Checking for updates").
//
// app/shell/workbench/update-check.js owns the flow and asks only after the user clicks Install update for the
// version shown. The page hands over the signed manifest, its .sig text and the downloaded ZIP; the host trusts
// none of it. It checks the Ed25519 signature with the key on the PUBLIC_KEY line of the installed update-check.js,
// applies the page's manifest rules, requires a strictly newer version and exactly one Waffle-<v>-macOS.zip, and
// checks the bytes against the signed size and SHA-256. The extracted app must pass a strict, deep code signature
// check against `identifier "org.waffle.editor" and certificate leaf = H"<leaf>"`, where the leaf is the installed
// build's own pin (Resources/signing-leaf.txt), and carry the manifest's version. Main.swift then asks to restart
// (Cancel is the default), saves every window, and hands the swap to a worker: the installed executable started
// with --waffle-update-worker. The worker swaps the two bundles in one rename, keeps the previous one until the new
// editor reports ready, and swaps it back if the new one fails to start. The Windows and Linux hosts make the same
// checks (native/windows/src/Core/SelfUpdate.cs, native/linux/self_update.py); tests/fixtures/compat/release/ holds
// the cases all four readers share.

enum UpdateError: LocalizedError {
    /// The install can't go ahead here: the page offers Download with this reason.
    case refused(String)
    case failed(String)

    var errorDescription: String? {
        switch self { case .refused(let text), .failed(let text): return text }
    }
}

// ---- Ed25519 (RFC 8032), cofactorless, as WaffleUpdate.verify -------------------------------------------------
enum UpdateSignature {
    // CryptoKit computes the equation. It also refuses non-canonical encodings today, but the checks below are
    // Waffle's rules and do not depend on it. CryptoKit accepts a small-order key, which with R = identity and
    // S = 0 verifies any message (tests/fixtures/compat/release/ed25519-vectors.json), so those are refused here.
    private static let fieldPrime: [UInt8] = [0xed] + Array(repeating: 0xff, count: 30) + [0x7f]   // 2^255 - 19
    private static let groupOrder: [UInt8] = [0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2,
                                              0xde, 0xf9, 0xde, 0x14] + Array(repeating: 0, count: 15) + [0x10]
    // The eight points of small order, canonically encoded ([k]T8 for k = 0...7).
    private static let smallOrder: Set<String> = [
        "0100000000000000000000000000000000000000000000000000000000000000",
        "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
        "0000000000000000000000000000000000000000000000000000000000000080",
        "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
        "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
        "0000000000000000000000000000000000000000000000000000000000000000",
        "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa"]

    /// Little-endian a < b.
    private static func below(_ a: [UInt8], _ b: [UInt8]) -> Bool {
        for i in stride(from: 31, through: 0, by: -1) where a[i] != b[i] { return a[i] < b[i] }
        return false
    }

    /// y < p, and not x = 0 with the sign bit set (y = 1 or y = p - 1 is the only x = 0).
    static func canonical(_ point: [UInt8]) -> Bool {
        var y = point
        y[31] &= 0x7f
        guard below(y, fieldPrime) else { return false }
        let one = [UInt8(1)] + Array(repeating: 0, count: 31), minusOne = [UInt8(0xec)] + Array(fieldPrime.dropFirst())
        return point[31] & 0x80 == 0 || (y != one && y != minusOne)
    }

    /// True only for a valid signature of message by key (32 bytes).
    static func verify(_ message: Data, signature: Data, key: Data) -> Bool {
        guard signature.count == 64, key.count == 32 else { return false }
        let r = [UInt8](signature.prefix(32)), s = [UInt8](signature.suffix(32)), a = [UInt8](key)
        guard canonical(a), canonical(r), below(s, groupOrder), !smallOrder.contains(UpdateText.hex(a)),
              let publicKey = try? Curve25519.Signing.PublicKey(rawRepresentation: key) else { return false }
        return publicKey.isValidSignature(signature, for: message)
    }

    /// The .sig file's text: exactly one padded, canonical base64 signature, then optional trailing whitespace.
    static func decode(_ text: String?) -> Data? {
        guard var text else { return nil }
        while let last = text.unicodeScalars.last, [" ", "\t", "\r", "\n"].contains(last) { text.unicodeScalars.removeLast() }
        guard UpdateText.matches(text, "[A-Za-z0-9+/]{85}[AQgw]==") else { return nil }
        return Data(base64Encoded: text)
    }
}

enum UpdateText {
    static func hex(_ bytes: some Sequence<UInt8>) -> String { bytes.map { String(format: "%02x", $0) }.joined() }

    /// The whole of text matches pattern (ICU), with no newline before the end.
    static func matches(_ text: String, _ pattern: String) -> Bool {
        text.range(of: "\\A(?:" + pattern + ")\\z", options: .regularExpression) != nil
    }

    /// A strict x.y.z version, as VERSION_OK in update-check.js.
    static func version(_ text: String?) -> [Int]? {
        guard let text, matches(text, "(0|[1-9][0-9]{0,8})\\.(0|[1-9][0-9]{0,8})\\.(0|[1-9][0-9]{0,8})") else { return nil }
        return text.split(separator: ".").compactMap { Int($0) }
    }

    static func newer(_ a: [Int], than b: [Int]) -> Bool { b.lexicographicallyPrecedes(a) }
}

// ---- JSON, read as every Waffle reader reads it -----------------------------------------------------------------
// JSON.parse's grammar with its last-duplicate-wins objects, and the hosts' limits: every number finite as a double
// (1e400 and a 5000-digit integer are refused) and no value more than 64 levels below the top.
indirect enum UpdateJSON {
    case null, bool(Bool), number(Double), string(String), array([UpdateJSON]), object([String: UpdateJSON])

    subscript(key: String) -> UpdateJSON? { if case .object(let members) = self { return members[key] }; return nil }
    var string: String? { if case .string(let text) = self { return text }; return nil }
    var number: Double? { if case .number(let value) = self { return value }; return nil }
    var array: [UpdateJSON]? { if case .array(let items) = self { return items }; return nil }
    var isNull: Bool { if case .null = self { return true }; return false }

    private struct Invalid: Error {}

    static func parse(_ data: Data) -> UpdateJSON? {
        // Strict UTF-8; a byte-order mark is no JSON whitespace, so the grammar refuses it.
        guard String(data: data, encoding: .utf8) != nil else { return nil }
        var reader = Reader(bytes: [UInt8](data))
        guard let value = try? reader.value(depth: 0) else { return nil }
        reader.space()
        return reader.at == reader.bytes.count ? value : nil
    }

    private struct Reader {
        static let hexDigits = Set("0123456789abcdefABCDEF".utf8)
        let bytes: [UInt8]
        var at = 0

        mutating func space() { while at < bytes.count, [0x20, 0x09, 0x0a, 0x0d].contains(bytes[at]) { at += 1 } }
        mutating func take(_ byte: UInt8) -> Bool { if at < bytes.count, bytes[at] == byte { at += 1; return true }; return false }
        mutating func literal(_ word: String, _ value: UpdateJSON) throws -> UpdateJSON {
            let w = Array(word.utf8)
            guard bytes.count - at >= w.count, Array(bytes[at..<at + w.count]) == w else { throw Invalid() }
            at += w.count
            return value
        }

        mutating func value(depth: Int) throws -> UpdateJSON {
            guard depth <= 64 else { throw Invalid() }
            space()
            guard at < bytes.count else { throw Invalid() }
            switch bytes[at] {
            case UInt8(ascii: "{"):
                at += 1
                var members: [String: UpdateJSON] = [:]
                space()
                if take(UInt8(ascii: "}")) { return .object(members) }
                repeat {
                    space()
                    guard at < bytes.count, bytes[at] == UInt8(ascii: "\"") else { throw Invalid() }
                    let key = try string()
                    space()
                    guard take(UInt8(ascii: ":")) else { throw Invalid() }
                    members[key] = try value(depth: depth + 1)
                    space()
                } while take(UInt8(ascii: ","))
                guard take(UInt8(ascii: "}")) else { throw Invalid() }
                return .object(members)
            case UInt8(ascii: "["):
                at += 1
                var items: [UpdateJSON] = []
                space()
                if take(UInt8(ascii: "]")) { return .array(items) }
                repeat { items.append(try value(depth: depth + 1)); space() } while take(UInt8(ascii: ","))
                guard take(UInt8(ascii: "]")) else { throw Invalid() }
                return .array(items)
            case UInt8(ascii: "\""): return .string(try string())
            case UInt8(ascii: "t"): return try literal("true", .bool(true))
            case UInt8(ascii: "f"): return try literal("false", .bool(false))
            case UInt8(ascii: "n"): return try literal("null", .null)
            default: return .number(try number())
            }
        }

        mutating func digits() -> Int {
            let start = at
            while at < bytes.count, (0x30...0x39).contains(bytes[at]) { at += 1 }
            return at - start
        }

        mutating func number() throws -> Double {
            let start = at
            _ = take(UInt8(ascii: "-"))
            if take(UInt8(ascii: "0")) {} else if digits() == 0 { throw Invalid() }
            if take(UInt8(ascii: ".")), digits() == 0 { throw Invalid() }
            if take(UInt8(ascii: "e")) || take(UInt8(ascii: "E")) {
                if !take(UInt8(ascii: "+")) { _ = take(UInt8(ascii: "-")) }
                guard digits() > 0 else { throw Invalid() }
            }
            guard let value = Double(String(decoding: bytes[start..<at], as: UTF8.self)), value.isFinite else { throw Invalid() }
            return value
        }

        mutating func string() throws -> String {
            at += 1
            var units: [UInt16] = [], run = at
            func flush(_ end: Int) { units += String(decoding: bytes[run..<end], as: UTF8.self).utf16 }
            while at < bytes.count {
                let byte = bytes[at]
                if byte == UInt8(ascii: "\"") { flush(at); at += 1; return String(decoding: units, as: UTF16.self) }
                guard byte >= 0x20 else { throw Invalid() }
                guard byte == UInt8(ascii: "\\") else { at += 1; continue }
                flush(at)
                at += 1
                guard at < bytes.count else { throw Invalid() }
                let escape = bytes[at]
                at += 1
                switch escape {
                case UInt8(ascii: "\""), UInt8(ascii: "\\"), UInt8(ascii: "/"): units.append(UInt16(escape))
                case UInt8(ascii: "b"): units.append(8)
                case UInt8(ascii: "f"): units.append(12)
                case UInt8(ascii: "n"): units.append(10)
                case UInt8(ascii: "r"): units.append(13)
                case UInt8(ascii: "t"): units.append(9)
                case UInt8(ascii: "u"):
                    // UInt16(_:radix:) also takes a sign, so each of the four must be a hex digit.
                    guard bytes.count - at >= 4, bytes[at..<at + 4].allSatisfy({ Self.hexDigits.contains($0) }),
                          let unit = UInt16(String(decoding: bytes[at..<at + 4], as: UTF8.self), radix: 16) else { throw Invalid() }
                    units.append(unit)
                    at += 4
                default: throw Invalid()
                }
                run = at
            }
            throw Invalid()
        }
    }
}

// ---- the release manifest, as WaffleUpdate.readManifest ---------------------------------------------------------
struct UpdateManifest {
    struct Asset { let platform: String?, name: String, size: Int64, sha256: String }
    let app: String
    let assets: [Asset]

    static let maxBytes = 512 * 1024
    fileprivate static let hosts = ["https://github.com/", "https://objects.githubusercontent.com/", "https://release-assets.githubusercontent.com/"]

    static func read(_ data: Data) -> UpdateManifest? {
        guard data.count <= maxBytes, let m = UpdateJSON.parse(data), m["format"]?.string == "atrium-release",
              m["version"]?.number == 1, let app = m["app"]?.string, UpdateText.version(app) != nil,
              let list = m["assets"]?.array, list.count <= 50 else { return nil }
        var assets: [Asset] = []
        for a in list {
            guard let name = a["name"]?.string, UpdateText.matches(name, "[A-Za-z0-9_.+-]{1,120}"),
                  let url = a["url"]?.string, hosts.contains(where: url.hasPrefix),
                  let sha256 = a["sha256"]?.string, UpdateText.matches(sha256, "[0-9a-f]{64}"),
                  let size = a["size"]?.number, size.rounded() == size, (1...2e9).contains(size) else { return nil }
            assets.append(Asset(platform: a["platform"]?.string, name: name, size: Int64(size), sha256: sha256))
        }
        if let notes = m["notes"], !notes.isNull {
            // The page counts UTF-16 units.
            guard let items = notes.array, items.allSatisfy({ ($0.string?.utf16.count ?? 501) <= 500 }) else { return nil }
        }
        return UpdateManifest(app: app, assets: assets)
    }
}

/// The signed offer of this platform's package.
struct UpdateOffer {
    let version: String, name: String, size: Int64, sha256: String

    static func assetName(_ version: String?) -> String? { UpdateText.version(version) != nil ? "Waffle-\(version!)-macOS.zip" : nil }

    static func verified(manifest: Data, signature: String?, key: Data, installed: String) throws -> UpdateOffer {
        guard let raw = UpdateSignature.decode(signature), UpdateSignature.verify(manifest, signature: raw, key: key) else {
            throw UpdateError.failed("The release manifest's signature is not valid, so nothing was installed.")
        }
        guard let m = UpdateManifest.read(manifest) else {
            throw UpdateError.failed("The release manifest is not usable, so nothing was installed.")
        }
        guard let offered = UpdateText.version(m.app), let current = UpdateText.version(installed) else {
            throw UpdateError.failed("This build's version could not be read.")
        }
        if offered == current { throw UpdateError.failed("Waffle \(m.app) is already installed.") }
        guard UpdateText.newer(offered, than: current) else {
            throw UpdateError.failed("Waffle \(m.app) is older than this Waffle (\(installed)), so it was not installed.")
        }
        let name = assetName(m.app)!, matching = m.assets.filter { $0.name == name }
        guard matching.count == 1, let asset = matching.first, asset.platform == "macos" else {
            throw UpdateError.failed("The signed release has no single macOS update for Waffle \(m.app).")
        }
        return UpdateOffer(version: m.app, name: name, size: asset.size, sha256: asset.sha256)
    }

    /// The downloaded ZIP must be exactly the signed one.
    func check(_ data: Data) throws {
        guard Int64(data.count) == size else { throw UpdateError.failed("The downloaded update has the wrong size, so nothing was installed.") }
        guard UpdateText.hex(SHA256.hash(data: data)) == sha256 else {
            throw UpdateError.failed("The downloaded update does not match the signed checksum, so nothing was installed.")
        }
    }
}

// ---- the installed build's own pins ----------------------------------------------------------------------------
struct UpdatePins {
    let publicKey: Data?
    let leaf: String?
    let repository: String?

    static let identifier = "org.waffle.editor"

    /// PUBLIC_KEY in the installed update-check.js (the one key the page also checks) and Resources/signing-leaf.txt.
    static func read(_ app: URL) -> UpdatePins {
        let resources = app.appendingPathComponent("Contents/Resources", isDirectory: true)
        let page = (try? String(contentsOf: resources.appendingPathComponent("app/shell/workbench/update-check.js"), encoding: .utf8)) ?? ""
        func setting(_ name: String, _ pattern: String) -> String? {
            let prefix = "  const \(name) = \""
            guard let line = page.split(separator: "\n").first(where: { $0.hasPrefix(prefix) && $0.hasSuffix("\";") }) else { return nil }
            let text = String(line.dropFirst(prefix.count).dropLast(2))
            return UpdateText.matches(text, pattern) ? text : nil
        }
        let key = setting("PUBLIC_KEY", "[0-9a-f]{64}").flatMap { Data(hexDigits: $0) }
        let repository = setting("RELEASE_REPOSITORY", "[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+")
        let leaf = (try? String(contentsOf: resources.appendingPathComponent("signing-leaf.txt"), encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return UpdatePins(publicKey: key, leaf: leaf.flatMap { UpdateText.matches($0, "[0-9a-f]{40}") ? $0 : nil }, repository: repository)
    }

    static func requirement(_ leaf: String) -> String { "identifier \"\(identifier)\" and certificate leaf = H\"\(leaf)\"" }
}

// GitHub's release redirects aren't readable by a webview. Keep the anonymous download on the
// configured feed, validate each redirect before following it and bound the body as it arrives.
final class UpdateDownload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let repository: String, limit: Int, done: ([String: Any], String?) -> Void
    // URLSession runs these callbacks in order on its serial delegate queue.
    private var redirects = 0, bytes = Data(), oversized = false

    static func allows(_ url: String, repository: String, redirect: Bool) -> Bool {
        guard !repository.isEmpty, UpdateManifest.hosts.contains(where: url.hasPrefix) else { return false }
        guard url.hasPrefix("https://github.com/") else { return redirect }
        let prefix = "https://github.com/\(repository)/releases/"
        return url.hasPrefix(prefix) && UpdateText.matches(String(url.dropFirst(prefix.count)),
            #"(?:latest/download|download/v[0-9]+\.[0-9]+\.[0-9]+)/[A-Za-z0-9_+-][A-Za-z0-9_.+-]{0,119}"#)
    }

    private init(repository: String, limit: Int, done: @escaping ([String: Any], String?) -> Void) {
        self.repository = repository
        self.limit = limit
        self.done = done
    }

    static func read(_ request: [String: Any], app: URL, done: @escaping ([String: Any], String?) -> Void) {
        guard let repo = UpdatePins.read(app).repository, let text = request["url"] as? String,
              allows(text, repository: repo, redirect: false), let url = URL(string: text),
              let limit = request["limit"] as? Int, (1...2_000_000_000).contains(limit) else {
            done([:], "Invalid release file request.")
            return
        }
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForResource = 180
        let delegate = UpdateDownload(repository: repo, limit: limit, done: done)
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        session.dataTask(with: url).resume()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        redirects += 1
        let allowed = Self.allows(request.url?.absoluteString ?? "", repository: repository, redirect: true)
        completionHandler(redirects <= 5 && allowed ? request : nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if dataTask.countOfBytesExpectedToReceive > limit || data.count > limit - bytes.count {
            oversized = true
            dataTask.cancel()
        } else { bytes.append(data) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        defer { session.finishTasksAndInvalidate() }
        guard let status = (task.response as? HTTPURLResponse)?.statusCode, error == nil || oversized else {
            done([:], "The release file could not be downloaded.")
            return
        }
        var result: [String: Any] = ["status": status]
        if status == 200 && !oversized { result["data"] = bytes.base64EncodedString() }
        done(result, nil)
    }
}

extension Data {
    init?(hexDigits text: String) {
        let digits = Array(text.utf8)
        guard digits.count.isMultiple(of: 2) else { return nil }
        var bytes: [UInt8] = []
        for i in stride(from: 0, to: digits.count, by: 2) {
            guard let byte = UInt8(String(decoding: digits[i...i + 1], as: UTF8.self), radix: 16) else { return nil }
            bytes.append(byte)
        }
        self.init(bytes)
    }
}

// ---- code signatures --------------------------------------------------------------------------------------------
enum UpdateCode {
    private static func code(_ app: URL, arch: String? = nil) -> SecStaticCode? {
        var code: SecStaticCode?
        let attributes = arch.map { [kSecCodeAttributeArchitecture as String: $0] as CFDictionary }
        let status = attributes.map { SecStaticCodeCreateWithPathAndAttributes(app as CFURL, [], $0, &code) }
            ?? SecStaticCodeCreateWithPath(app as CFURL, [], &code)
        return status == errSecSuccess ? code : nil
    }

    private static func requirement(_ leaf: String) -> SecRequirement? {
        var requirement: SecRequirement?
        return SecRequirementCreateWithString(UpdatePins.requirement(leaf) as CFString, [], &requirement) == errSecSuccess ? requirement : nil
    }

    /// The installed copy's executable is signed with this identity (its resources are not hashed again).
    static func signed(_ app: URL, leaf: String) -> Bool {
        guard let code = code(app), let requirement = requirement(leaf) else { return false }
        return SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSDoNotValidateResources), requirement) == errSecSuccess
    }

    /// A candidate app: strict and deep, every architecture, against the pinned requirement, and with exactly that
    /// requirement as its own designated requirement, so macOS carries approvals and permissions over.
    static func verify(_ app: URL, leaf: String) throws {
        let flags = SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSStrictValidate | kSecCSCheckNestedCode | kSecCSRestrictSymlinks)
        guard let code = code(app), let requirement = requirement(leaf),
              SecStaticCodeCheckValidity(code, flags, requirement) == errSecSuccess else {
            throw UpdateError.failed("The update isn't signed with Waffle's release identity, so nothing was installed.")
        }
        for arch in ["arm64", "x86_64"] {
            var designated: SecRequirement?, text: CFString?
            guard let slice = self.code(app, arch: arch), SecCodeCopyDesignatedRequirement(slice, [], &designated) == errSecSuccess,
                  let designated, SecRequirementCopyString(designated, [], &text) == errSecSuccess,
                  text as String? == UpdatePins.requirement(leaf) else {
                throw UpdateError.failed("The update's code signing requirement differs from Waffle's, so nothing was installed.")
            }
        }
    }
}

// ---- where the running app lives --------------------------------------------------------------------------------
struct UpdateStamp: Equatable {
    let device: Int32, inode: UInt64

    static func info(_ url: URL) -> stat? {
        var info = stat()
        return lstat(url.path, &info) == 0 ? info : nil
    }

    static func read(_ url: URL) -> UpdateStamp? {
        guard let info = info(url), info.st_mode & S_IFMT == S_IFDIR else { return nil }
        return UpdateStamp(device: info.st_dev, inode: info.st_ino)
    }
}

struct UpdateLocation {
    let app: URL
    var parent: URL { app.deletingLastPathComponent() }

    init(app: URL) { self.app = app.standardizedFileURL }

    private static func translocated(_ app: URL) -> Bool {
        typealias Check = @convention(c) (CFURL, UnsafeMutablePointer<Bool>, UnsafeMutablePointer<Unmanaged<CFError>?>?) -> Bool
        if app.path.contains("/AppTranslocation/") { return true }
        guard let security = dlopen("/System/Library/Frameworks/Security.framework/Security", RTLD_LAZY),
              let symbol = dlsym(security, "SecTranslocateIsTranslocatedURL") else { return false }
        var moved = false
        return unsafeBitCast(symbol, to: Check.self)(app as CFURL, &moved, nil) && moved
    }

    /// nil when this copy can be replaced in place; otherwise why not, for the page to show beside Download.
    func refusal(pins: UpdatePins) -> String? {
        guard pins.publicKey != nil else { return "This build has no release signing key, so it can't install updates." }
        if Self.translocated(app) {
            return "macOS is running this copy of Waffle from a temporary location. Move Waffle.app to Applications, open it from there and check again, or download the update."
        }
        var volume = statfs()
        if statfs(parent.path, &volume) == 0, volume.f_flags & UInt32(MNT_RDONLY) != 0 {
            return "This copy of Waffle is on a read-only volume. Download the update and install it yourself."
        }
        let locked = UInt32(UF_IMMUTABLE | UF_APPEND) | UInt32(SF_IMMUTABLE | SF_APPEND)
        guard app.pathExtension == "app", let info = UpdateStamp.info(app), info.st_mode & S_IFMT == S_IFDIR, info.st_flags & locked == 0,
              access(parent.path, W_OK | X_OK) == 0, access(app.path, W_OK) == 0 else {
            return "Waffle can't replace itself in “\(parent.lastPathComponent)”. Download the update and install it yourself."
        }
        guard Self.swapsInOneRename(volume) else {
            return "This copy of Waffle is on a volume that can't swap it for the new version in one step, such as a FAT disk or a network share. Download the update and install it yourself."
        }
        guard let leaf = pins.leaf, UpdateCode.signed(app, leaf: leaf) else {
            return "This build isn't signed with Waffle's release identity, so it can't install updates. Download the update and install it yourself."
        }
        return nil
    }

    /// The volume swaps two folders in one rename (RENAME_SWAP): APFS and HFS+ do; FAT, exFAT and most network shares
    /// don't, so an install there would save and quit only to fail at the swap.
    static func swapsInOneRename(_ volume: statfs) -> Bool {
        var root = volume, list = attrlist()
        list.bitmapcount = u_short(ATTR_BIT_MAP_COUNT)
        list.volattr = attrgroup_t(ATTR_VOL_INFO) | attrgroup_t(ATTR_VOL_CAPABILITIES)
        struct Reply { var length: UInt32; var capabilities: vol_capabilities_attr_t }
        var reply = Reply(length: 0, capabilities: vol_capabilities_attr_t())
        let mount = withUnsafePointer(to: &root.f_mntonname) { $0.withMemoryRebound(to: CChar.self, capacity: Int(MAXPATHLEN)) { String(cString: $0) } }
        guard getattrlist(mount, &list, &reply, MemoryLayout<Reply>.size, 0) == 0 else { return false }
        let bit = UInt32(VOL_CAP_INT_RENAME_SWAP)
        return reply.capabilities.valid.1 & bit != 0 && reply.capabilities.capabilities.1 & bit != 0
    }

    static func version(_ app: URL) -> String? {
        guard let data = try? Data(contentsOf: app.appendingPathComponent("Contents/Info.plist")),
              let info = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else { return nil }
        return info["CFBundleShortVersionString"] as? String
    }
}

// ---- the staged update ------------------------------------------------------------------------------------------
/// A shared lock on an update folder: whoever uses the folder holds one, and a launch tidies only folders nobody holds.
final class UpdateLock {
    let fd: Int32
    init?(_ directory: URL) {
        fd = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { return nil }
        guard flock(fd, LOCK_SH | LOCK_NB) == 0 else { close(fd); return nil }
    }
    deinit { close(fd) }
}

struct StagedUpdate {
    static let prefix = ".waffle-update."
    let directory: URL, original: UpdateStamp, version: String

    var candidate: URL { directory.appendingPathComponent("archive/Waffle.app", isDirectory: true) }
    var readyFile: URL { directory.appendingPathComponent("ready") }
    var workerFile: URL { directory.appendingPathComponent("worker") }

    /// One of this user's private update folders beside the app (mode 0700), by name.
    static func directory(named name: String, beside app: URL) -> URL? {
        guard UpdateText.matches(name, "\\.waffle-update\\.[A-Za-z0-9]{6}") else { return nil }
        let path = app.deletingLastPathComponent().appendingPathComponent(name, isDirectory: true)
        guard let info = UpdateStamp.info(path), info.st_mode & S_IFMT == S_IFDIR, info.st_uid == geteuid(), info.st_mode & 0o777 == 0o700 else { return nil }
        return path
    }

    /// Writes the checked ZIP beside the app (the same volume), extracts it and checks the app inside. Nothing
    /// Waffle writes here carries a quarantine attribute; any the archive brought along is removed and checked gone.
    static func prepare(_ offer: UpdateOffer, data: Data, at location: UpdateLocation, leaf: String) throws -> (StagedUpdate, UpdateLock) {
        guard let original = UpdateStamp.read(location.app) else { throw UpdateError.refused("Waffle can't find its own app bundle.") }
        var template = location.parent.appendingPathComponent(prefix + "XXXXXX").path.utf8CString
        guard template.withUnsafeMutableBufferPointer({ mkdtemp($0.baseAddress!) }) != nil else {
            throw UpdateError.refused("Waffle can't write beside its app (\(String(cString: strerror(errno)))). Download the update and install it yourself.")
        }
        let directory = URL(fileURLWithPath: template.withUnsafeBufferPointer { String(cString: $0.baseAddress!) }, isDirectory: true)
        let staged = StagedUpdate(directory: directory, original: original, version: offer.version)
        do {
            guard let lock = UpdateLock(directory) else { throw UpdateError.failed("Waffle couldn't lock its update folder.") }
            let archive = directory.appendingPathComponent(offer.name)
            let fd = open(archive.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
            guard fd >= 0 else { throw writeError(errno) }
            let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            do { try file.write(contentsOf: data); try file.close() } catch { throw writeError((error as NSError).domain == NSPOSIXErrorDomain ? Int32((error as NSError).code) : EIO) }
            let unpacked = staged.candidate.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: unpacked, withIntermediateDirectories: false)
            // bsdtar refuses absolute paths, .. and writes through links. A release ZIP needs no metadata beyond modes.
            let (status, detail) = try run("/usr/bin/tar", ["-xkf", archive.path, "--no-xattrs", "--no-mac-metadata", "--no-acls",
                                                             "--no-fflags", "--no-same-owner", "-C", unpacked.path])
            try? FileManager.default.removeItem(at: archive)
            if detail.contains("No space left on device") { throw writeError(ENOSPC) }
            guard status == 0, (try? FileManager.default.contentsOfDirectory(atPath: unpacked.path)) == ["Waffle.app"],
                  UpdateStamp.read(staged.candidate) != nil else {
                throw UpdateError.failed("The update could not be unpacked as a Waffle app, so nothing was installed.")
            }
            try unquarantine(staged.candidate)
            try UpdateCode.verify(staged.candidate, leaf: leaf)
            try staged.checkBundle()
            return (staged, lock)
        } catch {
            staged.discard()
            throw error
        }
    }

    private static func writeError(_ code: Int32) -> UpdateError {
        code == ENOSPC ? .failed("There isn't enough disk space for the update. Free some space and try again.")
            : .failed("Waffle couldn't write the update (\(String(cString: strerror(code)))).")
    }

    static func unquarantine(_ app: URL) throws {
        let name = "com.apple.quarantine"
        let paths = [app.path] + (FileManager.default.enumerator(atPath: app.path)?.compactMap { ($0 as? String).map { app.path + "/" + $0 } } ?? [])
        for path in paths {
            if removexattr(path, name, XATTR_NOFOLLOW) != 0, errno != ENOATTR { throw UpdateError.failed("Waffle couldn't prepare the update for opening.") }
            guard getxattr(path, name, nil, 0, 0, XATTR_NOFOLLOW) < 0 else { throw UpdateError.failed("Waffle couldn't prepare the update for opening.") }
        }
    }

    /// The candidate is Waffle at the offered version.
    func checkBundle() throws {
        let data = try? Data(contentsOf: candidate.appendingPathComponent("Contents/Info.plist"))
        let info = data.flatMap { try? PropertyListSerialization.propertyList(from: $0, format: nil) as? [String: Any] }
        guard info?["CFBundleIdentifier"] as? String == UpdatePins.identifier, info?["CFBundleExecutable"] as? String == "Waffle",
              info?["CFBundleShortVersionString"] as? String == version else {
            throw UpdateError.failed("The update's app is not Waffle \(version), so nothing was installed.")
        }
    }

    func discard() { try? FileManager.default.removeItem(at: directory) }

    /// Swaps the installed app and the candidate in one rename: the installed path always holds a whole app.
    func swap(_ app: URL) throws {
        guard renameatx_np(AT_FDCWD, app.path, AT_FDCWD, candidate.path, UInt32(RENAME_SWAP)) == 0 else {
            throw UpdateError.failed("Waffle couldn't swap in the update (\(String(cString: strerror(errno)))).")
        }
    }

    /// Starts the worker (this app's own executable) and waits for it to take its lock on the folder.
    func handOff(using executable: URL, timeout: TimeInterval = 10) throws -> Process {
        let process = Process()
        process.executableURL = executable
        process.arguments = ["--waffle-update-worker", directory.lastPathComponent, version,
                             String(original.device), String(original.inode), String(getpid())]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        let deadline = ProcessInfo.processInfo.systemUptime + timeout, expected = Data(String(process.processIdentifier).utf8)
        while process.isRunning && ProcessInfo.processInfo.systemUptime < deadline {
            if (try? Data(contentsOf: workerFile)) == expected { return process }
            Thread.sleep(forTimeInterval: 0.02)
        }
        if process.isRunning { process.terminate(); process.waitUntilExit() }
        throw UpdateError.failed("Waffle couldn't start its updater, so nothing was installed.")
    }

    /// Update folders beside the app that nothing holds: left by a quit, a crash or a stopped worker. Called once a
    /// launch has settled, so a version that can't start leaves the previous copy where docs/upgrading.md says.
    static func tidy(beside app: URL) {
        let parent = app.deletingLastPathComponent()
        for name in (try? FileManager.default.contentsOfDirectory(atPath: parent.path)) ?? [] {
            guard let directory = directory(named: name, beside: app) else { continue }
            let fd = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            guard fd >= 0 else { continue }
            if flock(fd, LOCK_EX | LOCK_NB) == 0 { try? FileManager.default.removeItem(at: directory) }
            close(fd)
        }
    }
}

func run(_ executable: String, _ arguments: [String]) throws -> (Int32, String) {
    let process = Process(), output = Pipe()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = arguments
    process.environment = ["LC_ALL": "C"]
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = output
    process.standardError = output
    try process.run()
    let detail = output.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    return (process.terminationStatus, String(decoding: detail, as: UTF8.self))
}

// ---- the host's answers to the page -----------------------------------------------------------------------------
enum MacUpdate {
    /// updateCapability: {canInstall, platform, reason, asset}, asset naming the one download it installs for `version`.
    static func capability(app: URL, version: String?) -> [String: Any] {
        let reason = UpdateLocation(app: app).refusal(pins: UpdatePins.read(app))
        return ["canInstall": reason == nil, "platform": "macos", "reason": reason ?? NSNull(),
                "asset": UpdateOffer.assetName(version) ?? NSNull()]
    }

    private static func decoded(_ text: Any?, cap: Int) throws -> Data {
        guard let text = text as? String, text.utf8.count <= (cap + 2) / 3 * 4, let data = Data(base64Encoded: text) else {
            throw UpdateError.failed("The update request is not valid.")
        }
        return data
    }

    /// installUpdate's checks, off the main thread: the signed offer, the bytes, this location, then the staged app.
    static func stage(_ request: [String: Any], app: URL) throws -> (StagedUpdate, UpdateLock) {
        let pins = UpdatePins.read(app), location = UpdateLocation(app: app)
        guard let key = pins.publicKey else { throw UpdateError.failed("This build has no release signing key, so it can't install updates.") }
        let offer = try UpdateOffer.verified(manifest: decoded(request["manifest"], cap: UpdateManifest.maxBytes),
                                             signature: request["signature"] as? String, key: key,
                                             installed: UpdateLocation.version(app) ?? "")
        // A payload whose base64 can't decode to the signed size is refused before it is decoded.
        guard (request["data"] as? String)?.utf8.count == (Int(offer.size) + 2) / 3 * 4 else {
            throw UpdateError.failed("The downloaded update has the wrong size, so nothing was installed.")
        }
        let data = try decoded(request["data"], cap: Int(offer.size))
        try offer.check(data)
        if let reason = location.refusal(pins: pins) { throw UpdateError.refused(reason) }
        return try StagedUpdate.prepare(offer, data: data, at: location, leaf: pins.leaf!)
    }
}

// ---- the worker: swap, wait for ready, keep or restore ----------------------------------------------------------
enum UpdateRestart {
    static let readyTimeout: TimeInterval = 120   // as the Windows host and bridge.js's ready polling
    /// How long the worker stays after an editor that outlasted its wait, to reopen Waffle with the reason once it has gone.
    static let slowQuitTimeout: TimeInterval = 600

    /// The ready file of a launch the worker started (--waffle-update-ready <folder>), or nil.
    static func readyFile(arguments: [String], app: URL) -> URL? {
        guard arguments.count == 3, arguments[1] == "--waffle-update-ready",
              let directory = StagedUpdate.directory(named: arguments[2], beside: app.standardizedFileURL) else { return nil }
        return directory.appendingPathComponent("ready")
    }

    static func launch(_ app: URL, arguments: [String]) throws -> Process {
        let process = Process()
        process.executableURL = app.appendingPathComponent("Contents/MacOS/Waffle")
        process.arguments = arguments
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        return process
    }

    /// The new editor writes its pid to the ready file once its workbench has started, or "failed" at once when its
    /// start failed (main.swift, updateReady). It takes no input until then, so stopping one that never reports loses
    /// nothing typed in it.
    static func awaitReady(_ process: Process, at readyFile: URL, timeout: TimeInterval = readyTimeout) throws {
        let deadline = ProcessInfo.processInfo.systemUptime + timeout, expected = Data(String(process.processIdentifier).utf8)
        while process.isRunning && ProcessInfo.processInfo.systemUptime < deadline {
            let report = try? Data(contentsOf: readyFile)
            if report == expected, process.isRunning { return }
            if report == Data("failed".utf8) { break }
            Thread.sleep(forTimeInterval: 0.05)
        }
        stop(process)
        throw UpdateError.failed("The new version of Waffle didn't start, so the previous version was restored.")
    }

    /// SIGTERM, then SIGKILL after 5 s.
    static func stop(_ process: Process, grace: TimeInterval = 5) {
        guard process.isRunning else { return }
        kill(process.processIdentifier, SIGTERM)
        let until = ProcessInfo.processInfo.systemUptime + grace
        while process.isRunning && ProcessInfo.processInfo.systemUptime < until { Thread.sleep(forTimeInterval: 0.05) }
        if process.isRunning { kill(process.processIdentifier, SIGKILL) }
        process.waitUntilExit()
    }

    /// Another Waffle running from this app, other than this process and `editor` (the one that just quit, which
    /// LaunchServices may list a moment longer).
    static func otherInstance(_ app: URL, besides editor: Int32 = 0) -> Bool {
        NSRunningApplication.runningApplications(withBundleIdentifier: UpdatePins.identifier).contains {
            $0.processIdentifier != getpid() && $0.processIdentifier != editor && !$0.isTerminated &&
                $0.bundleURL?.standardizedFileURL.path == app.standardizedFileURL.path
        }
    }

    /// After a swap that can't be undone, the previous app moves out of the update folder, which the next launch
    /// removes, to "Waffle (previous).app" beside the installed one. -> where it is now.
    static func keepPrevious(_ staged: StagedUpdate, beside app: URL) -> URL {
        let parent = app.deletingLastPathComponent()
        for n in 1...99 {
            let target = parent.appendingPathComponent(n == 1 ? "Waffle (previous).app" : "Waffle (previous \(n)).app", isDirectory: true)
            if UpdateStamp.info(target) == nil, rename(staged.candidate.path, target.path) == 0 {
                staged.discard()
                return target
            }
        }
        return staged.candidate
    }

    /// --waffle-update-worker <folder> <version> <device> <inode> <editor pid>. Returns the exit status.
    @MainActor static func complete(_ args: [String], bundle: Bundle, quitTimeout: TimeInterval = readyTimeout,
                                    slowQuitTimeout: TimeInterval = slowQuitTimeout,
                                    running: (URL, Int32) -> Bool = otherInstance,
                                    reportFailure: ((String) -> Void)? = nil) -> Int32 {
        let location = UpdateLocation(app: bundle.bundleURL)
        guard args.count == 7, let directory = StagedUpdate.directory(named: args[2], beside: location.app),
              let device = Int32(args[4]), let inode = UInt64(args[5]), let editor = Int32(args[6]), editor > 1,
              let lock = UpdateLock(directory) else { return 1 }
        return withExtendedLifetime(lock) {
            work(StagedUpdate(directory: directory, original: UpdateStamp(device: device, inode: inode), version: args[3]),
                 location: location, editor: editor, quitTimeout: quitTimeout, slowQuitTimeout: slowQuitTimeout,
                 running: running, reportFailure: reportFailure)
        }
    }

    @MainActor private static func work(_ staged: StagedUpdate, location: UpdateLocation, editor: Int32, quitTimeout: TimeInterval,
                                         slowQuitTimeout: TimeInterval, running: (URL, Int32) -> Bool,
                                         reportFailure: ((String) -> Void)?) -> Int32 {
        let directory = staged.directory
        // The editor quits only once it sees this acknowledgement.
        guard (try? Data(String(getpid()).utf8).write(to: staged.workerFile, options: .atomic)) != nil else { return 1 }
        let deadline = ProcessInfo.processInfo.systemUptime + quitTimeout
        while kill(editor, 0) == 0 && ProcessInfo.processInfo.systemUptime < deadline { Thread.sleep(forTimeInterval: 0.05) }
        guard kill(editor, 0) != 0, errno == ESRCH else {
            // The editor is still quitting (a save or a collaboration write can outlast the wait). Nothing was swapped:
            // the update is dropped, and once the editor has gone Waffle reopens with the reason, as after any other
            // failure. An editor that never goes is told by the worker's own alert.
            staged.discard()
            let detail = "Waffle took too long to quit, so the update was not installed. Check for updates again to install it."
            let limit = ProcessInfo.processInfo.systemUptime + slowQuitTimeout
            while kill(editor, 0) == 0 && ProcessInfo.processInfo.systemUptime < limit { Thread.sleep(forTimeInterval: 0.2) }
            if kill(editor, 0) != 0, errno == ESRCH, !running(location.app, editor),
               (try? launch(location.app, arguments: ["--waffle-update-failed", detail])) != nil { return 1 }
            // Still running, its windows locked for the restart: only quitting it by force gets the person back to work.
            let told = kill(editor, 0) == 0 ? "Waffle still hasn’t quit, so the update was not installed. Force Quit Waffle, open it again and check for updates." : detail
            if let reportFailure { reportFailure(told) } else { presentFailure(told) }
            return 1
        }

        var swapped = false
        do {
            // One worker at a time for this app, and only while the app is still the one the editor staged against.
            let held = open(location.app.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            defer { if held >= 0 { close(held) } }
            guard held >= 0, flock(held, LOCK_EX | LOCK_NB) == 0 else { throw UpdateError.failed("Another copy of Waffle is installing an update.") }
            let opened = UpdateError.failed("Another copy of Waffle opened while the update was installing.")
            let pins = UpdatePins.read(location.app)
            guard let leaf = pins.leaf, let installed = UpdateLocation.version(location.app).flatMap(UpdateText.version),
                  let offered = UpdateText.version(staged.version), UpdateText.newer(offered, than: installed) else {
                throw UpdateError.failed("The staged update is not newer than this Waffle.")
            }
            try UpdateCode.verify(staged.candidate, leaf: leaf)
            try staged.checkBundle()
            guard UpdateStamp.read(location.app) == staged.original, let replacement = UpdateStamp.read(staged.candidate) else {
                throw UpdateError.failed("The installed Waffle changed before the update could be installed.")
            }
            // Checked last before the swap (the verification above takes seconds) and again after it: a copy opened
            // from the Dock meanwhile would run from a bundle that moves away and is deleted.
            guard !running(location.app, editor) else { throw opened }
            try staged.swap(location.app)
            swapped = true
            do {
                guard !running(location.app, editor) else { throw opened }
                let process = try launch(location.app, arguments: ["--waffle-update-ready", directory.lastPathComponent])
                try awaitReady(process, at: staged.readyFile)
            } catch {
                guard UpdateStamp.read(location.app) == replacement, UpdateStamp.read(staged.candidate) == staged.original else {
                    throw UpdateError.failed("The installed Waffle changed during the restart.")
                }
                try staged.swap(location.app)
                swapped = false
                throw error
            }
            staged.discard()
            return 0
        } catch {
            var detail = error.localizedDescription
            if swapped { detail += " The previous version is at \(keepPrevious(staged, beside: location.app).path)." } else { staged.discard() }
            if !swapped, !running(location.app, editor),
               (try? launch(location.app, arguments: ["--waffle-update-failed", detail])) != nil { return 1 }
            if let reportFailure { reportFailure(detail) } else { presentFailure(detail) }
            return 1
        }
    }

    /// The system shows this alert. With an NSApplication the worker would be a running Waffle to macOS: Finder and the
    /// Dock would open nothing, and otherInstance would refuse the next install, until the alert is answered.
    private static func presentFailure(_ detail: String) {
        var response: CFOptionFlags = 0
        CFUserNotificationDisplayAlert(0, kCFUserNotificationCautionAlertLevel, nil, nil, nil,
                                       "Waffle couldn't install the update." as CFString, detail as CFString, nil, nil, nil, &response)
    }
}
