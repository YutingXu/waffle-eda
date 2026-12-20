import Cocoa
import UniformTypeIdentifiers

private let refused = work.appendingPathComponent("refused",isDirectory:true)

// O_SEARCH works even during the refusal. Neither the scratch directory nor its fixture may be a link.
func setRefusedFolderMode(_ mode: mode_t) -> Bool {
    let flags = O_SEARCH | O_NOFOLLOW | O_CLOEXEC
    let root = Darwin.open(work.path,flags)
    guard root >= 0 else { return false }
    defer { close(root) }
    let folder = openat(root,refused.lastPathComponent,flags)
    guard folder >= 0 else { return false }
    defer { close(folder) }
    return fchmod(folder,mode) == 0
}

extension Harness {
    func legacyFolderOpen() async {
        let folder = work.appendingPathComponent("proj",isDirectory:true)
        _ = await js("WaffleStartPage.close(); return true")
        _ = await js("WaffleNavHost.act('open'); return true")
        guard let panel = await self.sheet() as? NSOpenPanel else { log(false,"normal File Open panel"); return }
        let suffixes = panel.allowedContentTypes.compactMap { $0.preferredFilenameExtension?.lowercased() }
        log(suffixes.contains("waffle"),"File Open offers the current project extension")
        d.window.endSheet(panel,returnCode:.cancel)
        _ = await js("for (const d of document.querySelectorAll('dialog[open]')) d.close(); return true")
        // A project folder the host may not open (permissions, or macOS privacy) ends the Finder open it started:
        // the page leaves its opening state and says why in a dialog, and the next Finder open uses this window.
        // The folder can be searched (its manifest reads) but not listed, so the folder itself fails to open.
        let manifest = refused.appendingPathComponent("Refused.waffle")
        do { try await prepareProject(manifest) }
        catch { log(false,"prepared a project for a Finder retry",error); return }
        guard setRefusedFolderMode(0o100) else { log(false,"deny access to the fixture folder"); return }
        defer { _ = setRefusedFolderMode(0o700) }
        let reason = """
            const reason = [...document.querySelectorAll('dialog[open]')].find(d =>
                d.textContent.includes('Couldn’t open this file') && d.textContent.includes('project folder'));
            """
        let explained = reason + "return !!reason && !globalThis.__waffleOpeningProject && WaffleNavHost.isStarter();"
        let state = """
            return {opening:globalThis.__waffleOpeningProject,starter:WaffleNavHost.isStarter(),
                    status:document.getElementById('status')?.textContent,
                    dialogs:[...document.querySelectorAll('dialog[open]')].map(d=>d.textContent.slice(0,140))};
            """
        d.application(NSApp,openFiles:[manifest.path])
        let ended = await until(12) { await self.truthy(explained) }
        log(ended,"a refused Finder open ends the page's opening state and shows why",ended ? nil : await js(state))
        _ = await js("for (const d of document.querySelectorAll('dialog[open]')) d.close(); return true")
        let good = folder.appendingPathComponent("Current.waffle")
        let sheet = folder.appendingPathComponent("Power.wsch")
        try! Data(("{\"kind\":\"project\",\"formatVersion\":\"2.0\",\"id\":\"p1\",\"name\":\"Current\"}\n" +
                   "{\"kind\":\"document\",\"id\":\"s1\",\"docKind\":\"schematic\",\"name\":\"Power\",\"path\":\"Power.wsch\"}\n").utf8).write(to:good)
        try! Data("{\"kind\":\"schematic\",\"formatVersion\":\"2.0\",\"id\":\"s1\"}\n".utf8).write(to:sheet)
        // A document opened from Finder while that refused open is still being read waits behind it, then opens on its
        // own: the refusal replies first (its dialog), and only then does the host issue the queued Open.
        // The folder queue is held so the refusal cannot land before the document is queued.
        d.folderQueue.suspend()
        d.application(NSApp,openFiles:[manifest.path])
        let reading = await until(8) { self.d.incoming.isEmpty }
        d.application(NSApp,openFiles:[sheet.path])
        let queued = reading && d.incoming.map(canon) == [canon(sheet)]
        d.folderQueue.resume()
        log(queued,"a Finder document waits behind an open the host is still reading")
        let followed = await until(15) {
            guard self.d.visibleFolder?.manifest.path == canon(good) else { return false }
            return await self.truthy(reason + "return !!reason && !globalThis.__waffleOpeningProject && WaffleNavHost.doc().id === 's1';")
        }
        log(followed,"after the refusal's reason is shown, the queued document opens in this window without another Open",
            followed ? nil : await js(state))
        _ = await js("for (const d of document.querySelectorAll('dialog[open]')) d.close(); return true")

        // The next Finder project starts a new window. Retry that exact URL after access
        // returns: a stale openingProjectPath would just focus the window (#599).
        d.application(NSApp,open:[manifest])
        guard let other = NSApp.windows.compactMap({ $0.delegate as? Desktop }).first(where: { $0 !== d }) else {
            log(false,"Finder starts a second project window"); return
        }
        let page = Harness(other)
        guard await until(15, { await page.truthy(explained) }) else {
            log(false,"the launch refusal releases the second window and explains why",await page.js(state)); return
        }
        _ = await page.js(reason + "reason.querySelector('button[data-variant=primary]').click(); return true")
        let home = await until(10) { await page.truthy("return !!document.querySelector('dialog.sp-dialog[open]')") }
        log(home,"Home resumes after dismissing the launch refusal")
        guard setRefusedFolderMode(0o700) else { log(false,"restore access to the fixture folder"); return }
        d.application(NSApp,open:[manifest])
        let retried = await until(15) {
            guard await page.bound(to: manifest) else { return false }
            return await page.truthy("""
                return !globalThis.__waffleOpeningProject && !document.querySelector('dialog[open]') &&
                    !WaffleNavHost.isStarter() && WaffleNavHost.project().name === 'Refused';
                """)
        }
        log(retried,"Finder retries the refused manifest in that window with a working folder grant",retried ? nil : await page.js(state))
        d.application(NSApp,openFiles:[good.path])
        let current = await until(12) {
            guard await self.bound(to: good) else { return false }
            return await self.truthy("return WaffleNavHost.project().name==='Current' && WaffleNavHost.doc().id==='s1'")
        }
        log(current,"Finder keeps the first project in its original window")
    }
}
