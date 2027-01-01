#!/bin/zsh
# Builds WaffleHarness.app: the real Desktop class from native/macos/main.swift (top-level launch
# code removed, `web`/`window` made visible) plus harness.swift, which drives the app in-process.
set -eu
H=${0:A:h}; ROOT=${H:h:h:h}; OUT=${HARNESS_OUT:-${TMPDIR:-/tmp}/atrium-harness-build}
python3 -B "$ROOT/scripts/prepare-assets.py"
rm -rf $OUT; mkdir -p $OUT/cache
sed -e 's/^    private var window: NSWindow!/    var window: NSWindow!/' -e 's/^    private var web: WKWebView!/    var web: WKWebView!/' \
    -e 's/^    private var visibleFolder:/    var visibleFolder:/' -e 's/^    private var incoming:/    var incoming:/' \
    -e 's/^    private var folderSources:/    var folderSources:/' \
    $ROOT/native/macos/main.swift | sed -e '/^if CommandLine.arguments.count == 3, CommandLine.arguments\[1\] == "--folder-mcp" {/,$d' -e '/^let application = NSApplication.shared$/,$d' > $OUT/desktop.swift
# Share one non-persistent WebKit store across the run's windows, as the real app shares its default store.
perl -0pi -e 's/(        let config = WKWebViewConfiguration\(\)\n)/$1        if ProcessInfo.processInfo.environment["HARNESS_EPHEMERAL"] != nil { config.websiteDataStore = Harness.ephemeralStore }\n        Harness.installEarlyProbe(config)\n/' $OUT/desktop.swift
grep -q HARNESS_EPHEMERAL $OUT/desktop.swift
# AppKit snapshots the initial directory before it presents the remote save sheet.
# Keep the folder-picker proof in the private fixture even if another harness previously ran.
python3 - "$OUT/desktop.swift" <<'PYTHON'
from pathlib import Path
import sys
file = Path(sys.argv[1])
text = file.read_text()
clipboard = "let clipboard=NSPasteboard.general"
if clipboard in text:
    text = text.replace(clipboard, "let clipboard=NotebookFixtureClipboard.board")
# The window, beeps and the page's occlusion go through HarnessScreen (screen.swift): in the background
# (the default) the app never activates, raises no window above the user's and makes no sound, and the
# editor window (HarnessWindow) tells its page when it is key.
for anchor, harness, count in (
        ('        window.makeKeyAndOrderFront(nil)\n        NSApp.activate(ignoringOtherApps: true)', '        HarnessScreen.present(window, web: web)', 1),
        ('NSSound.beep()', 'HarnessScreen.beep()', 7),
        ('"occluded": !window.occlusionState.contains(.visible)', '"occluded": HarnessScreen.occluded(window, web)', 1),
        ('        window = NSWindow(contentRect:', '        window = HarnessWindow(contentRect:', 1)):
    assert text.count(anchor) == count, anchor
    text = text.replace(anchor, harness)
new_folder = '        panel.title = "Save Waffle Project Folder"'
for anchor in (new_folder, '            let panel = NSSavePanel()\n            panel.allowedContentTypes = [contentType]'):
    assert text.count(anchor) == 1
    indent = anchor[:len(anchor) - len(anchor.lstrip())]
    text = text.replace(anchor, anchor + '\n' + indent + 'if suite == "folder" || suite == "legacy-folder" { panel.directoryURL = work.appendingPathComponent("proj",isDirectory:true) }')
text = text.replace(new_folder, new_folder + '\n        if suite == "projects" { panel.directoryURL = work.appendingPathComponent("altium",isDirectory:true) }')
report_save = '            panel.nameFieldStringValue = filename\n            panel.beginSheetModal(for: window)'
export_start = text.index('\n        case "export":\n')
assert text[export_start:].count(report_save) == 1
text = text[:export_start] + text[export_start:].replace(report_save, '            if suite == "crash" && filename == "waffle-diagnostics.json" { panel.directoryURL = work.appendingPathComponent("out",isDirectory:true) }\n' + report_save)
export_parent = '            folder.message="Choose the parent folder for the exported design.";panel=folder'
assert text.count(export_parent) == 1
text = text.replace(export_parent, export_parent + '\n' +
    '            if suite == "projects" { folder.directoryURL = work.appendingPathComponent("out",isDirectory:true) }')
file.write_text(text)
PYTHON
perl -0pi -e 's/(guard let frame = action.targetFrame, let url = action.request.url else \{ decisionHandler\(.cancel\); return \})/$1\n        if ProcessInfo.processInfo.environment["HARNESS_TRACE"] != nil { print("POLICY", frame.isMainFrame, url.absoluteString, page.absoluteString) }/' $OUT/desktop.swift
cp $H/harness.swift $OUT/main.swift
# Only the update fixture needs a universal replacement and a pin matching the harness bundle id.
bundle_id=org.waffle.editor.harness
[[ ${HARNESS_GPU_RESTART_BUILD:-0} == 1 ]] && bundle_id+=.gpu-restart
updater=$ROOT/native/macos/Updater.swift
if [[ ${HARNESS_UPDATE_BUILD:-} == 1 ]]; then
    sed 's/static let identifier = "org.waffle.editor"/static let identifier = "'$bundle_id'"/' $updater > $OUT/Updater.swift
    updater=$OUT/Updater.swift
fi
compile_harness() {
  xcrun swiftc -swift-version 5 -target "$1-apple-macos13.0" -module-cache-path $OUT/cache \
  $OUT/desktop.swift $ROOT/native/macos/FolderTransactions.swift $ROOT/native/macos/FolderWatch.swift $ROOT/native/macos/ProjectWrites.swift $ROOT/native/macos/HostState.swift $ROOT/native/macos/ExternalTools.swift $ROOT/native/macos/AgentTools.swift $ROOT/native/macos/LanRelay.swift $ROOT/native/macos/SshTunnel.swift $ROOT/native/macos/NotebookMedia.swift $ROOT/native/macos/NotebookFolderMedia.swift $updater $H/update.swift $H/screen.swift $H/ui-probes.swift $H/notebook-fixture-clipboard.swift $H/energy-probes.swift $H/folder-probes.swift $H/legacy-folder-probes.swift $H/startup-probes.swift $H/native-feel.swift \
  $H/memory-probes.swift $H/gpu-restart.swift $OUT/main.swift -o "$2"
}
if [[ ${HARNESS_UPDATE_BUILD:-} == 1 ]]; then
    for arch in arm64 x86_64; do compile_harness $arch $OUT/$arch; done
    xcrun lipo -create $OUT/arm64 $OUT/x86_64 -output $OUT/WaffleHarness
else
    compile_harness arm64 $OUT/WaffleHarness
fi
APP=$OUT/WaffleHarness.app/Contents
mkdir -p $APP/MacOS $APP/Resources/native $APP/Resources/mcp
# The test bundle is not Waffle to macOS: it opens no document type or link and has its own name, so
# Finder never offers it for a project and an access prompt names it (as the benchmark and workspace bundles do).
python3 -I -B - "$ROOT/native/macos/Info.plist" "$APP/Info.plist" "$bundle_id" <<'PYTHON'
import plistlib, sys
info = plistlib.loads(open(sys.argv[1], "rb").read())
for role in ("CFBundleDocumentTypes", "CFBundleURLTypes"):
    del info[role]
assert info["CFBundleIdentifier"] == "org.waffle.editor" and info["CFBundleDisplayName"] == "Waffle EDA"
info.update(CFBundleIdentifier=sys.argv[3], CFBundleDisplayName="Waffle Harness")
open(sys.argv[2], "wb").write(plistlib.dumps(info))
PYTHON
cp $ROOT/native/bridge.js $APP/Resources/bridge.js
cp -R $ROOT/app $APP/Resources/app
python3 -B "$ROOT/scripts/package_payload.py" stage "$APP/Resources"
cp $OUT/WaffleHarness $APP/MacOS/Waffle
codesign --force --sign - --identifier "$bundle_id" $OUT/WaffleHarness.app 2>/dev/null
echo $OUT/WaffleHarness.app
# WebKit will not load file pages from under the /tmp symlink, so run from a real path.
# HARNESS_INSTALL overrides the folder (it must be a real path, not under the /tmp symlink).
C=${HARNESS_INSTALL:-$HOME/Library/Caches/atrium-harness}; rm -rf $C; mkdir -p $C; cp -R $OUT/WaffleHarness.app $C/
echo $C/WaffleHarness.app
