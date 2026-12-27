import Cocoa

// The worker and the reopened editor have no stdout. Their verdict outlives the harness profile.
private let fixture = work.deletingLastPathComponent()
func updateResult(_ text: String) -> Never {
    print(text)
    try! Data((text + "\n").utf8).write(to: fixture.appendingPathComponent("result"), options: .atomic)
    exit(text.hasPrefix("PASS") ? 0 : 1)
}

extension Harness {
    func installUpdate() async {
        let scenario = ProcessInfo.processInfo.environment["HARNESS_UPDATE"]!
        let installed = Bundle.main.bundleURL
        if let mode = CommandLine.arguments.dropFirst().first {
            // The real worker launches either the replacement or the restored editor.
            let restored = scenario == "rollback"
            let settled = await until(30) {
                !((try? fm.contentsOfDirectory(atPath: installed.deletingLastPathComponent().path)) ?? []).contains {
                    $0.hasPrefix(StagedUpdate.prefix)
                }
            }
            guard failures == 0, settled, UpdateLocation.version(installed) == (restored ? "1.1.0" : "1.2.0"),
                  mode == (restored ? "--waffle-update-failed" : "--waffle-update-ready"),
                  await truthy("return !document.documentElement.inert && !!WaffleNavHost.prepareWorkbench") else {
                updateResult("FAIL  \(scenario) relaunch: \(mode)")
            }
            if restored {
                let texts = views(NSTextField.self, in: d.window.attachedSheet?.contentView)
                guard texts.contains(where: { $0.stringValue.contains("previous version was restored") }) else {
                    updateResult("FAIL  missing rollback explanation")
                }
            }
            updateResult("PASS  " + scenario)
        }

        // Serve exactly the signed release files to the actual update dialog, without a network fetch.
        let names = ["waffle-release.json", "waffle-release.json.sig", "Waffle-1.2.0-macOS.zip"]
        let files = Dictionary(uniqueKeysWithValues: names.map { ($0, try! Data(contentsOf: fixture.appendingPathComponent($0)).base64EncodedString()) })
        let check = await js("""
            const u = await WaffleLazy.need("WaffleUpdate");
            await u.open(WaffleNavHost, {url:"waffle-release.json", fetch: async url =>
              new Response(Uint8Array.from(atob(files[url.split("/").pop()]), c => c.charCodeAt(0)))});
            const toggle = document.getElementById("update-check-auto");
            if (!toggle.checked) toggle.click();
            window.updateButton = text => [...document.querySelectorAll(".update-dialog button")].find(b => b.textContent.startsWith(text));
            await updateButton("Check now").onclick();
            return !!updateButton("Install update") || document.querySelector(".update-status").textContent;
            """, ["files": files])
        guard check as? Bool == true else { log(false, "signed offer from Home", check); exit(1) }
        func respond(_ title: String) async {
            _ = await js("updateButton('Install update').click()")
            let prompt = await sheet(25)
            let cancel = findButton("Cancel", in: prompt?.contentView)
            let restart = findButton("Restart", in: prompt?.contentView) ?? findButton("Save All and Restart", in: prompt?.contentView)
            guard let button = title == "Cancel" ? cancel : restart, cancel?.keyEquivalent == "\r", restart?.keyEquivalent == "" else {
                log(false, "restart confirmation", await js("return document.querySelector('.update-status').textContent")); exit(1)
            }
            if title == "Quit" { RunLoop.main.perform { NSApp.terminate(nil) }; return }
            button.performClick(nil)
        }
        func status(_ text: String, timeout: Double = 8) async {
            let shown = await until(timeout) { await truthy("""
                return document.querySelector(".update-status").textContent.includes(text) &&
                  !updateButton("Install update").disabled && !document.documentElement.inert;
                """, ["text": text]) }
            log(shown, text, await js("return document.querySelector('.update-status').textContent"))
            if !shown { exit(1) }
        }
        if scenario == "quit" {
            // Quit while the question is up ends the install, then Waffle.
            NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: nil) { _ in
                let beside = (try? fm.contentsOfDirectory(atPath: installed.deletingLastPathComponent().path)) ?? []
                updateResult(beside.contains { $0.hasPrefix(StagedUpdate.prefix) } ? "FAIL  quit left the staged update" : "PASS  quit")
            }
            await respond("Quit")
            await pause(10)
            updateResult("FAIL  quit was refused while the restart question was up")
        }
        if scenario == "install" {
            await respond("Cancel")
            await status("Install cancelled")
            // Only the asking page does preflight. A different window's tab must stop the host at lock.
            let peer = Desktop()
            peer.applicationDidFinishLaunching(Notification(name: NSApplication.didFinishLaunchingNotification))
            let other = Harness(peer)
            guard await until(20, { await other.truthy("return !!document.querySelector('dialog.sp-dialog[open]')") }),
                  await other.truthy("""
                    await WaffleLazy.need(["WaffleLibrary","WaffleDocViews"]);
                    WaffleStartPage.close();
                    const ed = WaffleSymbolEditor.open({asTab:true, library:[]});
                    ed.change(() => { ed.meta.name = "Changed symbol"; });
                    return ed.dialog.unsaved();
                    """) else { log(false, "edited the other window’s symbol"); exit(1) }
            await respond("Restart")
            await status("Save or close “Changed symbol” in the Waffle window")
            // An unanswered lock must release *both* pages and allow a retry.
            guard await other.truthy("""
                document.querySelector(".se-dialog").close();
                const update = await WaffleLazy.need("WaffleUpdate");
                window.WaffleUpdate = {...update, lockForRestart() {
                  const answer = update.lockForRestart();
                  if (!answer.locked) return answer;
                  return window.silent = new Promise(done => window.resumeLock = () => done(answer));
                }};
                return true;
                """) else { log(false, "set up the silent window"); exit(1) }
            await respond("Restart")
            let start = ProcessInfo.processInfo.systemUptime
            guard await until(6, { await other.truthy("return !!window.silent && document.documentElement.inert") }),
                  await truthy("return document.documentElement.inert") else { log(false, "locked both pages"); exit(1) }
            checkUpdateMenus(locked: true)
            await status("Wait for the Waffle window to respond", timeout: 20)
            log(ProcessInfo.processInfo.systemUptime - start >= 14, "lock waited for the 15 s deadline")
            log(await other.truthy("resumeLock(); return !document.documentElement.inert"), "unlocked the silent window")
            checkUpdateMenus(locked: false)
            peer.window.close()
        }
        guard failures == 0 else { exit(1) }
        await respond("Restart")
        // A successful hand-off terminates this process. A bridge refusal should fail promptly.
        await pause(20)
        log(false, "did not hand off", await js("return document.querySelector('.update-status').textContent"))
        exit(1)
    }

    private func checkUpdateMenus(locked: Bool) {
        let bar = NSApp.mainMenu!, menus = bar.items.compactMap(\.submenu)
        let items = menus.flatMap(\.items).filter { ["save","cut","copy","paste","select-all","undo","redo"].contains($0.representedObject as? String ?? "") }
        menus.forEach { $0.update() }
        log(items.count == 7 && items.allSatisfy { $0.isEnabled != locked }, "Save and Edit menu validation (locked \(locked))")
        // AppKit can consume a disabled key equivalent. Observe the action itself and prove
        // the same key reaches the menu again after the deadline.
        let key = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command,
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: d.window.windowNumber,
            context: nil, characters: "a", charactersIgnoringModifiers: "a", isARepeat: false, keyCode: 0)!
        var sent = false
        let center = NotificationCenter.default
        let observer = center.addObserver(forName: NSMenu.didSendActionNotification, object: nil, queue: nil) { _ in sent = true }
        _ = bar.performKeyEquivalent(with: key)
        center.removeObserver(observer)
        log(sent != locked, "⌘A dispatches Select All only when unlocked (locked \(locked))")
        guard locked else { return }
        let beeps = HarnessScreen.beeps
        for item in items { _ = NSApp.sendAction(item.action!, to: item.target, from: item) }
        log(HarnessScreen.beeps == beeps + items.count, "direct Save and Edit actions refused")
    }
}
