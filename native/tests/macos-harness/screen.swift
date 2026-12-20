import Cocoa
import WebKit

/// The one owner of how the harness shows itself on the user's screen.
///
/// Background (the default): the app never activates, never takes key focus from the user's app, has no
/// Dock icon, never puts a window above the user's windows and makes no sound. Its windows sit behind
/// every other window, and WebKit's occlusion switch keeps their pages rendering as in a visible window.
/// The window last made key reports itself key to WebKit (HarnessWindow), so its page paints and focuses
/// as in the user's key window; the app's real key window stays empty. Input goes to the window, not
/// through the active app. Checks that can only be true for an active app report SKIP with a NOTE.
///
/// HARNESS_FOREGROUND=1: the earlier behaviour. Windows come forward and the app activates.
/// HARNESS_BACKGROUND=1 still selects the background and wins over HARNESS_FOREGROUND.
enum HarnessScreen {
    static let foreground: Bool = {
        let env = ProcessInfo.processInfo.environment
        return env["HARNESS_FOREGROUND"] == "1" && env["HARNESS_BACKGROUND"] != "1"
    }()
    static var activationPolicy: NSApplication.ActivationPolicy { foreground ? .regular : .accessory }

    /// The editor window that is key as far as its page can tell, in the background.
    private static weak var key: NSWindow?
    static func isStandInKey(_ window: NSWindow) -> Bool { !foreground && key === window }
    /// A window became key for the harness: WebKit hears it as AppKit's key-window notifications.
    static func makeKey(_ window: NSWindow) {
        guard !foreground, key !== window else { return }
        let previous = key
        key = window
        if let previous { NotificationCenter.default.post(name: NSWindow.didResignKeyNotification, object: previous) }
        NotificationCenter.default.post(name: NSWindow.didBecomeKeyNotification, object: window)
    }
    static func resignKey(_ window: NSWindow) {
        guard key === window else { return }
        key = nil
        NotificationCenter.default.post(name: NSWindow.didResignKeyNotification, object: window)
    }

    /// Web views whose WebKit occlusion detection is off: WebKit and the page both treat them as on screen.
    private static let unoccluded = NSHashTable<WKWebView>.weakObjects()

    /// WebKit's testing switch: with detection off, a window behind others or on a sleeping display
    /// keeps painting, running animation frames and taking snapshots.
    static func setOcclusionDetection(_ web: WKWebView, _ on: Bool) {
        let selector = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
        guard web.responds(to: selector) else { return }
        typealias SetBool = @convention(c) (AnyObject, Selector, Bool) -> Void
        unsafeBitCast(web.method(for: selector), to: SetBool.self)(web, selector, on)
        if on { unoccluded.remove(web) } else { unoccluded.add(web) }
    }

    /// The occlusion the app reports to its page (Desktop.pushPower): the same view WebKit has.
    static func occluded(_ window: NSWindow, _ web: WKWebView?) -> Bool {
        if let web, unoccluded.contains(web) { return false }
        return !window.occlusionState.contains(.visible)
    }

    /// Every "bring the window forward" in the harness. With `web`, its page renders as on screen.
    /// Foreground: in front, key, and the app active. Background: ordered in behind every other window,
    /// and WebKit and the page are told the window's visibility changed.
    static func present(_ window: NSWindow, web: WKWebView? = nil) {
        if let web { setOcclusionDetection(web, false) }
        window.orderOut(nil)
        if foreground {
            window.orderFrontRegardless()
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        } else {
            window.orderBack(nil)
            NotificationCenter.default.post(name: NSWindow.didChangeOcclusionStateNotification, object: window)
            makeKey(window)
        }
        if let web { window.makeFirstResponder(web) }
    }

    /// A key event for `window`. Foreground: through the active app, as typed. Background: a key
    /// equivalent goes to the main menu, then the event goes to the window's first responder.
    @discardableResult
    static func send(key event: NSEvent, to window: NSWindow) -> String {
        if foreground { NSApp.sendEvent(event); return "NSApp.sendEvent" }
        if event.type == .keyDown, event.modifierFlags.contains(.command), NSApp.mainMenu?.performKeyEquivalent(with: event) == true {
            return "main menu key equivalent"
        }
        window.sendEvent(event)
        return "the window's sendEvent"
    }

    /// The app's NSSound.beep(). Silent in the background.
    private(set) static var beeps = 0
    static func beep() {
        beeps += 1
        if foreground { NSSound.beep() } else { print("NOTE  the app beeped (silent in the background)"); fflush(stdout) }
    }

    /// For a check that needs an active app or a key window: SKIP and a NOTE in the background.
    /// Returns true when the check can run.
    static func needsActiveApp(_ name: String) -> Bool {
        if foreground { return true }
        print("SKIP  \(name): needs an active app, and the harness runs in the background")
        print("NOTE  run with HARNESS_FOREGROUND=1 to check \"\(name)\"")
        fflush(stdout)
        return false
    }
}

/// The harness's editor window (build.sh puts it in place of the app's NSWindow). In the background it
/// follows every makeKey of the app and the harness, and reports the last one key, without the app
/// taking key focus from the user.
final class HarnessWindow: NSWindow {
    override var isKeyWindow: Bool { super.isKeyWindow || HarnessScreen.isStandInKey(self) }
    override func makeKey() { super.makeKey(); HarnessScreen.makeKey(self) }
    override func makeKeyAndOrderFront(_ sender: Any?) { super.makeKeyAndOrderFront(sender); HarnessScreen.makeKey(self) }
    override func close() { HarnessScreen.resignKey(self); super.close() }
}
