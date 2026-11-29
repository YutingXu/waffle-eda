import Cocoa
import UniformTypeIdentifiers

extension Harness {
    func legacyFolderOpen() async {
        let folder = work.appendingPathComponent("proj",isDirectory:true)
        _ = await js("AtriumStartPage.close(); return true")
        _ = await js("AtriumNavHost.act('open'); return true")
        guard let panel = await self.sheet() as? NSOpenPanel else { log(false,"normal File Open panel"); return }
        let suffixes = panel.allowedContentTypes.compactMap { $0.preferredFilenameExtension?.lowercased() }
        log(suffixes.contains("waffle"),"File Open offers the current project extension")
        d.window.endSheet(panel,returnCode:.cancel)
        _ = await js("for (const d of document.querySelectorAll('dialog[open]')) d.close(); return true")
        let good = folder.appendingPathComponent("Current.waffle")
        let sheet = folder.appendingPathComponent("Power.wsch")
        try! Data(("{\"kind\":\"project\",\"formatVersion\":\"2.0\",\"id\":\"p1\",\"name\":\"Current\"}\n" +
                   "{\"kind\":\"document\",\"id\":\"s1\",\"docKind\":\"schematic\",\"name\":\"Power\",\"path\":\"Power.wsch\"}\n").utf8).write(to:good)
        try! Data("{\"kind\":\"schematic\",\"formatVersion\":\"2.0\",\"id\":\"s1\"}\n".utf8).write(to:sheet)
        d.application(NSApp,openFiles:[good.path])
        let current = await until(12) {
            for editor in NSApp.windows.compactMap({ $0.delegate as? Desktop }) where editor.visibleFolder?.manifest.path == canon(good) {
                if await Harness(editor).truthy("return !!AtriumHost.folderGitGrant && AtriumNavHost.project().name==='Current' && AtriumNavHost.doc().id==='s1'") { return true }
            }
            return false
        }
        if !current {
            for editor in NSApp.windows.compactMap({ $0.delegate as? Desktop }) {
                self.note("Open state " + String(describing:await Harness(editor).js("return {grant:!!globalThis.AtriumHost?.folderGitGrant,name:globalThis.AtriumNavHost?.project().name,doc:globalThis.AtriumNavHost?.doc()?.id,status:document.getElementById('status')?.textContent,dialog:[...document.querySelectorAll('dialog[open]')].map(d=>d.textContent.slice(0,140))}")))
            }
        }
        log(current,"Finder opens the declared sheet of the current project")
    }
}
