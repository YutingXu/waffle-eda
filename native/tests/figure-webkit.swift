// A web view as the macOS app has it, without a window: figure-webkit <url> <key of a WebKit feature to turn off>…
// Prints "loaded" and stays until it is ended. Its page and the listeners are figure-webkit.cjs.
import AppKit
import WebKit

NSApplication.shared.setActivationPolicy(.prohibited)

final class Host: NSObject, WKNavigationDelegate, WKUIDelegate {
    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let main = action.targetFrame?.isMainFrame == true
        decisionHandler(main || ["about:srcdoc", "about:blank"].contains(action.request.url?.absoluteString ?? "") ? .allow : .cancel)
    }
    func webView(_ view: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }
    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) { print("loaded"); fflush(stdout) }
}

let config = WKWebViewConfiguration(), off = CommandLine.arguments.dropFirst(2)
config.websiteDataStore = .nonPersistent()
config.preferences.javaScriptCanOpenWindowsAutomatically = true
typealias SetFeature = @convention(c) (AnyObject, Selector, Bool, AnyObject) -> Void
let set = NSSelectorFromString("_setEnabled:forFeature:")
for feature in WKPreferences.value(forKey: "_features") as? [NSObject] ?? [] where off.contains(feature.value(forKey: "key") as? String ?? "") {
    unsafeBitCast(config.preferences.method(for: set), to: SetFeature.self)(config.preferences, set, false, feature)
}
let host = Host(), view = WKWebView(frame: NSRect(x: 0, y: 0, width: 900, height: 700), configuration: config)
view.navigationDelegate = host
view.uiDelegate = host
view.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
RunLoop.main.run()
