import CryptoKit
import Foundation

// native/tests/updater/run.sh builds the fixtures and runs this: <work> <leaf> <other leaf> <repository root>.

private struct Failure: Error, CustomStringConvertible { let description: String }

private func require(_ predicate: Bool, _ label: String) throws {
    guard predicate else { throw Failure(description: label) }
}

private func refuses(_ message: String, _ action: () throws -> Void) throws {
    do { try action() } catch {
        try require(error.localizedDescription.localizedCaseInsensitiveContains(message), "\(message): got \(error.localizedDescription)")
        return
    }
    throw Failure(description: "expected a refusal naming \(message)")
}

private func json(_ url: URL) throws -> [String: Any] {
    try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
}

private let fm = FileManager.default

@main struct UpdaterTests {
    @MainActor static func main() async throws {
        setvbuf(stdout, nil, _IOLBF, 0)
        let args = CommandLine.arguments, bundle = Bundle.main
        // Modes of the copy of this binary that plays the installed Waffle in the worker tests.
        let fixture = bundle.bundleURL.deletingLastPathComponent(), scenario = fixture.lastPathComponent
        if args.count > 1, args[1] == "--waffle-update-worker" {
            let quit = scenario.hasSuffix("Quit") ? 0.5 : UpdateRestart.readyTimeout
            // Pin the race to the installed inode, not timing. Once opened, the second editor stays
            // open through cleanup, when the worker must report the failure itself instead of relaunching.
            var opened = false
            func running(_ path: URL, _ editor: Int32) -> Bool {
                let swapped = UpdateStamp.read(path)?.inode != UInt64(args[5])
                if scenario == (swapped ? "OpenedAfter" : "OpenedBefore") { opened = true }
                return opened || UpdateRestart.otherInstance(path, besides: editor)
            }
            exit(UpdateRestart.complete(args, bundle: bundle, quitTimeout: quit,
                slowQuitTimeout: scenario == "NeverQuit" ? 0.2 : UpdateRestart.slowQuitTimeout, running: running) {
                try? Data($0.utf8).write(to: fixture.appendingPathComponent("worker-error"), options: .atomic)
            })
        }
        if args.count > 1, args[1] == "--fixture-handoff" {
            let staged = StagedUpdate(directory: StagedUpdate.directory(named: args[2], beside: bundle.bundleURL)!,
                                      original: UpdateStamp.read(bundle.bundleURL)!, version: "1.2.0")
            _ = try staged.handOff(using: bundle.executableURL!)
            if scenario.hasSuffix("Quit") { try await Task.sleep(nanoseconds: 2_000_000_000) } // outlasts the shortened wait
            exit(0)
        }
        if args.count > 1, args[1] == "--waffle-update-failed" {
            try Data(args[2].utf8).write(to: bundle.bundleURL.deletingLastPathComponent().appendingPathComponent("rollback"))
            exit(0)
        }
        let work = URL(fileURLWithPath: args[1], isDirectory: true), leaf = args[2], otherLeaf = args[3]
        let root = URL(fileURLWithPath: args[4], isDirectory: true)
        try sharedCases(root)
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: Data(contentsOf: work.appendingPathComponent("update-seed")))
        try offers(work, key: key)
        try codeSignatures(work, leaf: leaf, otherLeaf: otherLeaf)
        try locations(work, key: key)
        try swaps(work)
        try await workers(work)
        try keeping(work)
        try tidying(work)
        print("RESULT ok")
    }

    /// Every case in tests/fixtures/compat/release/, which the page, Windows and Linux readers also pass.
    static func sharedCases(_ root: URL) throws {
        let release = root.appendingPathComponent("tests/fixtures/compat/release")
        let hexData = { (text: Any?) in Data(hexDigits: text as! String)! }
        let vectors = try json(release.appendingPathComponent("ed25519-vectors.json"))["vectors"] as! [[String: Any]]
        try require(vectors.count > 60, "the shared Ed25519 vectors are present")
        for v in vectors {
            let got = UpdateSignature.verify(hexData(v["msg"]), signature: hexData(v["sig"]), key: hexData(v["pub"]))
            try require(got == v["expect"] as! Bool, "Ed25519 vector \(v["name"]!): got \(got)")
        }
        let rules = try json(release.appendingPathComponent("manifest-rules.json"))
        for d in rules["downloads"] as! [[String: Any]] {
            let ok = UpdateDownload.allows(d["url"] as! String, repository: "o/r", redirect: d["redirect"] as! Bool)
            try require(ok == d["ok"] as! Bool, "release URL \(d["url"]!)")
        }
        let texts = rules["signatures"] as! [[String: Any]], manifests = rules["manifests"] as! [[String: Any]]
        for s in texts {
            try require((UpdateSignature.decode(s["text"] as? String) != nil) == s["ok"] as! Bool, ".sig rule \(s["name"]!)")
        }
        for m in manifests {
            let read = UpdateManifest.read(Data(base64Encoded: m["base64"] as! String)!)
            try require((read != nil) == m["ok"] as! Bool, "manifest rule \(m["name"]!)")
        }
        // The real page's key line is what the host reads.
        let page = try String(contentsOf: root.appendingPathComponent("app/shell/workbench/update-check.js"), encoding: .utf8)
        let app = fm.temporaryDirectory.appendingPathComponent("waffle-pins-\(getpid()).app")
        defer { try? fm.removeItem(at: app) }
        let workbench = app.appendingPathComponent("Contents/Resources/app/shell/workbench")
        try fm.createDirectory(at: workbench, withIntermediateDirectories: true)
        try page.write(to: workbench.appendingPathComponent("update-check.js"), atomically: true, encoding: .utf8)
        let line = page.split(separator: "\n").first { $0.hasPrefix("  const PUBLIC_KEY = ") }!
        try require(UpdatePins.read(app).publicKey.map { UpdateText.hex($0) } ?? "" == line.split(separator: "\"", omittingEmptySubsequences: false)[1].description,
                    "the host reads PUBLIC_KEY from the installed update-check.js")
        print("PASS \(vectors.count) Ed25519 vectors, \(texts.count) .sig texts, \(manifests.count) manifests, the installed key line")
    }

    static func manifest(_ app: String, assets: [[String: Any]]) -> Data {
        try! JSONSerialization.data(withJSONObject: ["format": "atrium-release", "version": 1, "app": app,
                                                     "notes": ["Fixture."], "assets": assets], options: [.sortedKeys])
    }

    static func asset(_ name: String, _ data: Data, platform: String = "macos") -> [String: Any] {
        ["platform": platform, "name": name, "url": "https://github.com/o/r/releases/download/v1.2.0/" + name,
         "sha256": UpdateText.hex(SHA256.hash(data: data)), "size": data.count]
    }

    static func signature(_ body: Data, _ key: Curve25519.Signing.PrivateKey) -> String {
        (try! key.signature(for: body)).base64EncodedString() + "\n"
    }

    static func offers(_ work: URL, key: Curve25519.Signing.PrivateKey) throws {
        let zip = try Data(contentsOf: work.appendingPathComponent("New.zip")), pub = key.publicKey.rawRepresentation
        let body = manifest("1.2.0", assets: [asset("Waffle-1.2.0-macOS.zip", zip), asset("Waffle-1.2.0-windows.zip", Data("w".utf8), platform: "windows")])
        let sig = signature(body, key)
        let offer = try UpdateOffer.verified(manifest: body, signature: sig, key: pub, installed: "1.1.0")
        try require(offer.name == "Waffle-1.2.0-macOS.zip" && offer.size == Int64(zip.count), "a signed newer release offers its macOS ZIP")
        try offer.check(zip)
        try refuses("already installed") { _ = try UpdateOffer.verified(manifest: body, signature: sig, key: pub, installed: "1.2.0") }
        try refuses("older than this Waffle") { _ = try UpdateOffer.verified(manifest: body, signature: sig, key: pub, installed: "1.10.0") }
        try refuses("signature is not valid") { _ = try UpdateOffer.verified(manifest: body + Data(" ".utf8), signature: sig, key: pub, installed: "1.1.0") }
        try refuses("signature is not valid") {
            _ = try UpdateOffer.verified(manifest: body, signature: sig, key: Curve25519.Signing.PrivateKey().publicKey.rawRepresentation, installed: "1.1.0")
        }
        let twice = manifest("1.2.0", assets: [asset("Waffle-1.2.0-macOS.zip", zip), asset("Waffle-1.2.0-macOS.zip", zip)])
        try refuses("no single macOS update") { _ = try UpdateOffer.verified(manifest: twice, signature: signature(twice, key), key: pub, installed: "1.1.0") }
        let labelled = manifest("1.2.0", assets: [asset("Waffle-1.2.0-macOS.zip", zip, platform: "linux")])
        try refuses("no single macOS update") { _ = try UpdateOffer.verified(manifest: labelled, signature: signature(labelled, key), key: pub, installed: "1.1.0") }
        try refuses("wrong size") { try offer.check(zip.prefix(zip.count - 1)) }
        var flipped = zip
        flipped[flipped.count / 2] ^= 1
        try refuses("signed checksum") { try offer.check(flipped) }
        print("PASS signed newer offer; same version, downgrade, tampered manifest, other key, two or mislabelled ZIPs, truncated and changed download")
    }

    static func codeSignatures(_ work: URL, leaf: String, otherLeaf: String) throws {
        let app = { (name: String) in work.appendingPathComponent(name, isDirectory: true) }
        try UpdateCode.verify(app("New.app"), leaf: leaf)
        try refuses("release identity") { try UpdateCode.verify(app("New.app"), leaf: otherLeaf) }
        try refuses("release identity") { try UpdateCode.verify(app("Other.app"), leaf: leaf) }
        try refuses("release identity") { try UpdateCode.verify(app("AdHoc.app"), leaf: leaf) }
        try refuses("code signing requirement") { try UpdateCode.verify(app("OtherRequirement.app"), leaf: leaf) }
        try require(UpdateCode.signed(app("Installed.app"), leaf: leaf) && !UpdateCode.signed(app("Unsigned.app"), leaf: leaf),
                    "the installed copy's identity check")
        // A quarantined file in the staged app loses the attribute.
        let marked = work.appendingPathComponent("Marked.app")
        try fm.copyItem(at: app("New.app"), to: marked)
        let quarantine = "com.apple.quarantine", value = Array("0081;00000000;UpdaterFixture;".utf8)
        for path in [marked.path, marked.path + "/Contents/MacOS/Waffle"] {
            try require(setxattr(path, quarantine, value, value.count, 0, XATTR_NOFOLLOW) == 0, "mark \(path)")
        }
        try StagedUpdate.unquarantine(marked)
        for path in [marked.path, marked.path + "/Contents/MacOS/Waffle"] {
            try require(getxattr(path, quarantine, nil, 0, 0, XATTR_NOFOLLOW) < 0 && errno == ENOATTR, "quarantine removed from \(path)")
        }
        print("PASS pinned signer, other signer, ad hoc, other designated requirement, the installed copy, quarantine removal")
    }

    /// A copy of the signed Installed.app (version 1.1.0, with the test key and leaf) at `path`.
    static func install(_ work: URL, _ name: String = "Installed.app", at path: URL) throws {
        try fm.createDirectory(at: path.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fm.copyItem(at: work.appendingPathComponent(name), to: path)
    }

    static func locations(_ work: URL, key: Curve25519.Signing.PrivateKey) throws {
        let parent = work.appendingPathComponent("Applications", isDirectory: true), installed = parent.appendingPathComponent("Waffle.app")
        try install(work, at: installed)
        let refusal = { (app: URL) in UpdateLocation(app: app).refusal(pins: UpdatePins.read(app)) }
        try require(refusal(installed) == nil, "a signed copy in a writable folder can install: \(refusal(installed) ?? "")")
        let capability = MacUpdate.capability(app: installed, version: "1.2.0")
        try require(capability["canInstall"] as? Bool == true && capability["asset"] as? String == "Waffle-1.2.0-macOS.zip" &&
                    capability["platform"] as? String == "macos", "the capability names the one ZIP it installs")
        try require(MacUpdate.capability(app: installed, version: "1.2.0-beta")["asset"] is NSNull, "no ZIP for a version no reader accepts")
        try fm.setAttributes([.posixPermissions: 0o555], ofItemAtPath: parent.path)
        try require(refusal(installed)?.contains("can't replace itself") == true, "a folder Waffle can't write offers Download")
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: parent.path)
        let link = parent.appendingPathComponent("Link.app")
        try fm.createSymbolicLink(at: link, withDestinationURL: installed)
        try require(refusal(link)?.contains("can't replace itself") == true, "a link to the app offers Download")
        let volume = work.appendingPathComponent("read-only/Waffle.app")
        try require(refusal(volume)?.contains("read-only volume") == true, "a read-only volume offers Download: \(refusal(volume) ?? "")")
        let fat = work.appendingPathComponent("fat/Waffle.app")
        try require(refusal(fat)?.contains("in one step") == true, "a volume without a one-rename swap offers Download: \(refusal(fat) ?? "")")
        let translocated = work.appendingPathComponent("AppTranslocation/X/d/Waffle.app")
        try install(work, at: translocated)
        try require(refusal(translocated)?.contains("temporary location") == true, "a translocated copy offers Download")
        let adHoc = work.appendingPathComponent("AdHocInstall/Waffle.app")
        try install(work, "Unsigned.app", at: adHoc)
        try require(refusal(adHoc)?.contains("release identity") == true, "an ad hoc build offers Download")
        let keyless = work.appendingPathComponent("Keyless/Waffle.app")
        try install(work, at: keyless)
        try fm.removeItem(at: keyless.appendingPathComponent("Contents/Resources/app/shell/workbench/update-check.js"))
        try require(refusal(keyless)?.contains("no release signing key") == true, "a build with no key offers Download")

        // installUpdate's whole check, then the staged app.
        let zip = try Data(contentsOf: work.appendingPathComponent("New.zip"))
        let body = manifest("1.2.0", assets: [asset("Waffle-1.2.0-macOS.zip", zip)])
        let request: [String: Any] = ["manifest": body.base64EncodedString(), "signature": signature(body, key), "data": zip.base64EncodedString()]
        let (staged, lock) = try MacUpdate.stage(request, app: installed)
        try require(UpdateStamp.read(staged.candidate) != nil && (try? fm.contentsOfDirectory(atPath: staged.directory.path))?.sorted() == ["archive"],
                    "the staged folder holds only the extracted app")
        try require(getxattr(staged.candidate.path, "com.apple.quarantine", nil, 0, 0, XATTR_NOFOLLOW) < 0, "the staged app carries no quarantine")
        try require(StagedUpdate.directory(named: staged.directory.lastPathComponent, beside: installed)?.resolvingSymlinksInPath() ==
                    staged.directory.resolvingSymlinksInPath(), "a private update folder")
        withExtendedLifetime(lock) { staged.discard() }
        var refusedRequest = request
        refusedRequest["data"] = zip.prefix(zip.count - 10).base64EncodedString()
        try refuses("wrong size") { _ = try MacUpdate.stage(refusedRequest, app: installed) }
        refusedRequest["data"] = (zip + Data(count: 3 << 20)).base64EncodedString()
        try refuses("wrong size") { _ = try MacUpdate.stage(refusedRequest, app: installed) }   // refused before decoding
        refusedRequest = request
        refusedRequest["signature"] = signature(body, Curve25519.Signing.PrivateKey())
        try refuses("signature is not valid") { _ = try MacUpdate.stage(refusedRequest, app: installed) }
        for (name, label) in [("Other.zip", "release identity"), ("AdHoc.zip", "release identity")] {
            let other = try Data(contentsOf: work.appendingPathComponent(name)), otherBody = manifest("1.2.0", assets: [asset("Waffle-1.2.0-macOS.zip", other)])
            try refuses(label) {
                _ = try MacUpdate.stage(["manifest": otherBody.base64EncodedString(), "signature": signature(otherBody, key), "data": other.base64EncodedString()], app: installed)
            }
        }
        let downgrade = manifest("1.0.0", assets: [asset("Waffle-1.0.0-macOS.zip", zip)])
        try refuses("older than this Waffle") {
            _ = try MacUpdate.stage(["manifest": downgrade.base64EncodedString(), "signature": signature(downgrade, key), "data": zip.base64EncodedString()], app: installed)
        }
        let wrongVersion = manifest("1.3.0", assets: [asset("Waffle-1.3.0-macOS.zip", zip)])
        try refuses("not Waffle 1.3.0") {
            _ = try MacUpdate.stage(["manifest": wrongVersion.base64EncodedString(), "signature": signature(wrongVersion, key), "data": zip.base64EncodedString()], app: installed)
        }
        do {
            _ = try MacUpdate.stage(request, app: volume)
            throw Failure(description: "staged on a read-only volume")
        } catch UpdateError.refused(let reason) { try require(reason.contains("read-only volume"), "read-only volume: \(reason)") }
        try require((try fm.contentsOfDirectory(atPath: parent.path)).allSatisfy { !$0.hasPrefix(StagedUpdate.prefix) }, "a refused install leaves no update folder")
        print("PASS writable, read-only folder, link, read-only volume, translocated, ad hoc and keyless locations; staging and its refusals")
    }

    static func swaps(_ work: URL) throws {
        let parent = work.appendingPathComponent("Swap", isDirectory: true), installed = parent.appendingPathComponent("Waffle.app")
        try install(work, at: installed)
        let original = UpdateStamp.read(installed)!
        var template = parent.appendingPathComponent(StagedUpdate.prefix + "XXXXXX").path.utf8CString
        _ = template.withUnsafeMutableBufferPointer { mkdtemp($0.baseAddress!) }
        let directory = URL(fileURLWithPath: template.withUnsafeBufferPointer { String(cString: $0.baseAddress!) })
        let staged = StagedUpdate(directory: directory, original: original, version: "1.2.0")
        try fm.createDirectory(at: staged.candidate.deletingLastPathComponent(), withIntermediateDirectories: false)
        try fm.copyItem(at: work.appendingPathComponent("New.app"), to: staged.candidate)
        let new = UpdateStamp.read(staged.candidate)!
        try staged.swap(installed)
        try require(UpdateStamp.read(installed) == new && UpdateStamp.read(staged.candidate) == original, "one rename swaps both apps")
        try staged.swap(installed)
        try require(UpdateStamp.read(installed) == original && UpdateStamp.read(staged.candidate) == new, "and swaps them back")
        staged.discard()
        print("PASS atomic swap and swap back")
    }

    /// The worker, out of process: a commit once the new version reports ready, a restore when it exits first, and
    /// a prompt restore (stopped with SIGTERM) when it reports a failed start.
    static func workers(_ work: URL) async throws {
        for (name, fixture) in [("Commit", "Ready.app"), ("Rollback", "New.app"), ("Failed", "Failing.app"), ("SlowQuit", "Ready.app"),
                                ("OpenedBefore", "Ready.app"), ("OpenedAfter", "Ready.app"), ("NeverQuit", "Ready.app")] {
            let succeeds = name == "Commit", slow = name.hasSuffix("Quit"), started = ProcessInfo.processInfo.systemUptime
            let workerReports = name.hasPrefix("Opened") || name == "NeverQuit"
            let parent = work.appendingPathComponent(name, isDirectory: true)
            let installed = parent.appendingPathComponent("Waffle.app", isDirectory: true)
            try install(work, at: installed)
            let executable = installed.appendingPathComponent("Contents/MacOS/Waffle")
            try fm.removeItem(at: executable)
            try fm.copyItem(at: URL(fileURLWithPath: CommandLine.arguments[0]), to: executable)
            var template = parent.appendingPathComponent(StagedUpdate.prefix + "XXXXXX").path.utf8CString
            _ = template.withUnsafeMutableBufferPointer { mkdtemp($0.baseAddress!) }
            let directory = URL(fileURLWithPath: template.withUnsafeBufferPointer { String(cString: $0.baseAddress!) })
            let original = UpdateStamp.read(installed)!
            let staged = StagedUpdate(directory: directory, original: original, version: "1.2.0")
            try fm.createDirectory(at: staged.candidate.deletingLastPathComponent(), withIntermediateDirectories: false)
            try fm.copyItem(at: work.appendingPathComponent(fixture), to: staged.candidate)
            let new = UpdateStamp.read(staged.candidate)
            let editor = try UpdateRestart.launch(installed, arguments: ["--fixture-handoff", directory.lastPathComponent])
            let rollback = parent.appendingPathComponent("rollback"), workerError = parent.appendingPathComponent("worker-error")
            let report = workerReports ? workerError : rollback
            let deadline = ProcessInfo.processInfo.systemUptime + 20
            while ProcessInfo.processInfo.systemUptime < deadline {
                if !workerReports, let error = try? String(contentsOf: workerError, encoding: .utf8) { throw Failure(description: "worker: " + error) }
                if !editor.isRunning && !fm.fileExists(atPath: directory.path) && (succeeds || fm.fileExists(atPath: report.path)) { break }
                try await Task.sleep(nanoseconds: 50_000_000)
            }
            try require(!editor.isRunning && editor.terminationStatus == 0, "the editor handed off once the worker took the folder, and quit")
            try require(!fm.fileExists(atPath: directory.path), "the worker removed its update folder")
            try require(UpdateStamp.read(installed) == (succeeds ? new : original), succeeds ? "the new version stays once ready" : "the previous version is back")
            if !succeeds {
                let told = (try? String(contentsOf: report, encoding: .utf8)) ?? ""
                let reason = name == "NeverQuit" ? "Force Quit Waffle" : slow ? "took too long to quit" : workerReports ? "Another copy of Waffle opened" : "previous version was restored"
                try require(told.contains(reason), "\(name): expected \(reason) in \(report.lastPathComponent), got \(told)")
                try require(!workerReports || !fm.fileExists(atPath: rollback.path), "the worker must not open a second editor")
            }
            if name == "Failed" {
                try require(ProcessInfo.processInfo.systemUptime - started < 20, "a failed start is restored at once, not after the ready deadline")
            }
        }
        print("PASS a second copy opening before or after swap, worker reports when the editor outlasts both waits")
        print("PASS out-of-process hand-off, commit after ready, restore and reopen when the new version exits or reports a failed start, reopen with the reason when the editor is slow to quit")
    }

    /// A swap that can't be undone: the previous app leaves the update folder, which the next launch removes.
    static func keeping(_ work: URL) throws {
        let parent = work.appendingPathComponent("Keep", isDirectory: true), app = parent.appendingPathComponent("Waffle.app")
        try install(work, at: app)
        var template = parent.appendingPathComponent(StagedUpdate.prefix + "XXXXXX").path.utf8CString
        _ = template.withUnsafeMutableBufferPointer { mkdtemp($0.baseAddress!) }
        let directory = URL(fileURLWithPath: template.withUnsafeBufferPointer { String(cString: $0.baseAddress!) })
        let staged = StagedUpdate(directory: directory, original: UpdateStamp.read(app)!, version: "1.2.0")
        try fm.createDirectory(at: staged.candidate.deletingLastPathComponent(), withIntermediateDirectories: false)
        try fm.copyItem(at: work.appendingPathComponent("New.app"), to: staged.candidate)
        try fm.createDirectory(at: parent.appendingPathComponent("Waffle (previous).app"), withIntermediateDirectories: false)
        let kept = UpdateRestart.keepPrevious(staged, beside: app)
        try require(kept.lastPathComponent == "Waffle (previous 2).app" && UpdateStamp.read(kept) != nil && !fm.fileExists(atPath: directory.path),
                    "the previous app is kept beside the installed one, outside the folder a launch removes: \(kept.path)")
        print("PASS the previous app kept when a swap can't be undone")
    }

    static func tidying(_ work: URL) throws {
        let parent = work.appendingPathComponent("Tidy", isDirectory: true), app = parent.appendingPathComponent("Waffle.app")
        try fm.createDirectory(at: app, withIntermediateDirectories: true)
        func folder(_ name: String, mode: Int) throws -> URL {
            let url = parent.appendingPathComponent(name)
            try fm.createDirectory(at: url, withIntermediateDirectories: false)
            try fm.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
            return url
        }
        let stale = try folder(".waffle-update.AAAAAA", mode: 0o700), held = try folder(".waffle-update.BBBBBB", mode: 0o700)
        let shared = try folder(".waffle-update.CCCCCC", mode: 0o755), other = try folder("waffle-update.DDDDDD", mode: 0o700)
        let lock = UpdateLock(held)
        try require(lock != nil, "lock an update folder")
        withExtendedLifetime(lock) { StagedUpdate.tidy(beside: app) }
        try require(!fm.fileExists(atPath: stale.path) && [held, shared, other].allSatisfy { fm.fileExists(atPath: $0.path) },
                    "a launch removes only this user's private update folders that nothing holds")
        try require(UpdateRestart.readyFile(arguments: ["Waffle", "--waffle-update-ready", held.lastPathComponent], app: app)?.pathComponents.suffix(2) == [held.lastPathComponent, "ready"] &&
                    UpdateRestart.readyFile(arguments: ["Waffle", "--waffle-update-ready", shared.lastPathComponent], app: app) == nil &&
                    UpdateRestart.readyFile(arguments: ["Waffle", "--waffle-update-ready", "../x"], app: app) == nil, "the ready file is in a private update folder")
        print("PASS stale update folders and the ready file's folder")
    }
}
