import Cocoa
import UniformTypeIdentifiers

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
        let refused = work.appendingPathComponent("refused",isDirectory:true)
        try? fm.createDirectory(at:refused,withIntermediateDirectories:true)
        try? fm.setAttributes([.posixPermissions:0o755],ofItemAtPath:refused.path)
        try! Data("{\"kind\":\"project\",\"formatVersion\":\"2.0\",\"id\":\"p0\",\"name\":\"Refused\"}\n".utf8)
            .write(to:refused.appendingPathComponent("Refused.waffle"))
        try! fm.setAttributes([.posixPermissions:0o100],ofItemAtPath:refused.path)
        d.application(NSApp,openFiles:[refused.appendingPathComponent("Refused.waffle").path])
        let explained = await until(12) { await self.truthy("""
            return !globalThis.__waffleOpeningProject && WaffleNavHost.isStarter() &&
                [...document.querySelectorAll('dialog[open]')].some(d => /Couldn’t open this file/.test(d.textContent) && /project folder/.test(d.textContent));
            """) }
        if !explained { note("Refused state " + String(describing:await js("return {opening:globalThis.__waffleOpeningProject,status:document.getElementById('status')?.textContent,dialog:[...document.querySelectorAll('dialog[open]')].map(d=>d.textContent.slice(0,140))}"))) }
        log(explained,"a refused Finder open ends the page's opening state and shows why")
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
        d.application(NSApp,openFiles:[refused.appendingPathComponent("Refused.waffle").path])
        let reading = await until(8) { self.d.incoming.isEmpty }
        d.application(NSApp,openFiles:[sheet.path])
        let queued = reading && d.incoming.map(canon) == [canon(sheet)]
        d.folderQueue.resume()
        log(queued,"a Finder document waits behind an open the host is still reading")
        let followed = await until(15) {
            guard self.d.visibleFolder?.manifest.path == canon(good) else { return false }
            return await self.truthy("""
                return !globalThis.__waffleOpeningProject && WaffleNavHost.doc().id === 's1' &&
                    [...document.querySelectorAll('dialog[open]')].some(d => /Couldn’t open this file/.test(d.textContent) && /project folder/.test(d.textContent));
                """) }
        if !followed { note("Queued state " + String(describing:await js("return {opening:globalThis.__waffleOpeningProject,starter:WaffleNavHost.isStarter(),status:document.getElementById('status')?.textContent,dialog:[...document.querySelectorAll('dialog[open]')].map(d=>d.textContent.slice(0,140))}"))) }
        log(followed,"after the refusal's reason is shown, the queued document opens in this window without another Open")
        try? fm.setAttributes([.posixPermissions:0o755],ofItemAtPath:refused.path)
        _ = await js("for (const d of document.querySelectorAll('dialog[open]')) d.close(); return true")
        d.application(NSApp,openFiles:[good.path])
        let current = await until(12) {
            for editor in NSApp.windows.compactMap({ $0.delegate as? Desktop }) where editor.visibleFolder?.manifest.path == canon(good) {
                if await Harness(editor).truthy("return !!WaffleHost.folderGitGrant && WaffleNavHost.project().name==='Current' && WaffleNavHost.doc().id==='s1'") { return true }
            }
            return false
        }
        if !current {
            for editor in NSApp.windows.compactMap({ $0.delegate as? Desktop }) {
                self.note("Open state " + String(describing:await Harness(editor).js("return {grant:!!globalThis.WaffleHost?.folderGitGrant,name:globalThis.WaffleNavHost?.project().name,doc:globalThis.WaffleNavHost?.doc()?.id,status:document.getElementById('status')?.textContent,dialog:[...document.querySelectorAll('dialog[open]')].map(d=>d.textContent.slice(0,140))}")))
            }
        }
        log(current,"Finder opens the declared sheet of the current project")
        log(d.visibleFolder?.manifest.path == canon(good),"after a refused open, the next Finder open still uses this window")
    }
}
