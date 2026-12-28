// Tests for AppResources: Windows virtual-host cross-origin isolation headers, MIME types,
// HTTP method rules, percent-decoding, and path-traversal / symlink containment.
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace Waffle.Windows.Tests
{
    static partial class Program
    {
        static Dictionary<string, string> ParseHeaders(string raw)
        {
            var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var line in (raw ?? "").Split(new[] { "\r\n" }, StringSplitOptions.RemoveEmptyEntries))
            {
                int colon = line.IndexOf(':');
                if (colon > 0) map[line.Substring(0, colon).Trim()] = line.Substring(colon + 1).Trim();
            }
            return map;
        }

        static void AppResourcesTests(string scratch)
        {
            group = "app resources & COI headers";
            var fs = new PortableFs();
            var root = Path.Combine(scratch, "app-coi-root");
            var appDir = Path.Combine(root, "app");
            var subDir = Path.Combine(appDir, "shell", "workers");
            var siblingDir = Path.Combine(root, "app-extra");
            Directory.CreateDirectory(subDir);
            Directory.CreateDirectory(siblingDir);

            var utf8 = new UTF8Encoding(false);
            File.WriteAllText(Path.Combine(appDir, "index.html"), "<!doctype html><title>Waffle</title>", utf8);
            File.WriteAllText(Path.Combine(subDir, "pour.js"), "self.postMessage(1);", utf8);
            File.WriteAllText(Path.Combine(subDir, "reader.mjs"), "export const x = 1;", utf8);
            File.WriteAllText(Path.Combine(appDir, "style.css"), "body{}", utf8);
            File.WriteAllText(Path.Combine(appDir, "data.json"), "{}", utf8);
            File.WriteAllText(Path.Combine(appDir, "mark.svg"), "<svg/>", utf8);
            File.WriteAllBytes(Path.Combine(appDir, "icon.png"), new byte[] { 137, 80, 78, 71 });
            File.WriteAllBytes(Path.Combine(appDir, "engine.wasm"), new byte[] { 0x00, 0x61, 0x73, 0x6d });
            File.WriteAllText(Path.Combine(appDir, "space name.txt"), "ok", utf8);
            File.WriteAllText(Path.Combine(appDir, "unknown.xyz"), "raw", utf8);
            File.WriteAllText(Path.Combine(root, "secret.txt"), "outside", utf8);
            File.WriteAllText(Path.Combine(siblingDir, "leak.txt"), "sibling", utf8);

            // 1. Main document serves 200 with COOP, COEP, CORP, Content-Type, Content-Length, Cache-Control.
            var index = AppResources.Serve(appDir, "GET", Policy.PageUri, fs);
            Check(index != null && index.StatusCode == 200 && index.ReasonPhrase == "OK", "serves index.html with 200 OK");
            Check(Encoding.UTF8.GetString(index.Body).Contains("<title>Waffle</title>"), "serves exact index.html bytes");
            var indexHeaders = ParseHeaders(index.Headers);
            Check(indexHeaders["Cross-Origin-Opener-Policy"] == "same-origin", "sets COOP: same-origin");
            Check(indexHeaders["Cross-Origin-Embedder-Policy"] == "require-corp", "sets COEP: require-corp");
            Check(indexHeaders["Cross-Origin-Resource-Policy"] == "same-origin", "sets CORP: same-origin");
            Check(indexHeaders["Content-Type"] == "text/html; charset=utf-8", "sets HTML content type");
            Check(indexHeaders["Content-Length"] == index.Body.Length.ToString(), "sets exact Content-Length");
            Check(indexHeaders["Cache-Control"] == "no-cache", "sets Cache-Control: no-cache");

            // 2. Query string, fragment, case-insensitive host, explicit default port, and percent-encoded space.
            var withQuery = AppResources.Serve(appDir, "GET", "https://APP.waffle.example:443/index.html?v=1#ui-gallery", fs);
            Check(withQuery != null && withQuery.StatusCode == 200, "accepts default port, query, and fragment");
            var withSpace = AppResources.Serve(appDir, "GET", "https://app.waffle.example/space%20name.txt", fs);
            Check(withSpace != null && withSpace.StatusCode == 200 && Encoding.UTF8.GetString(withSpace.Body) == "ok", "percent-decodes normal filenames");

            // 3. Subresources & workers carry all three COI headers and accurate MIME types (including .wasm & .mjs).
            var expectedTypes = new Dictionary<string, string>
            {
                ["shell/workers/pour.js"] = "text/javascript; charset=utf-8",
                ["shell/workers/reader.mjs"] = "text/javascript; charset=utf-8",
                ["style.css"] = "text/css; charset=utf-8",
                ["data.json"] = "application/json; charset=utf-8",
                ["mark.svg"] = "image/svg+xml",
                ["icon.png"] = "image/png",
                ["engine.wasm"] = "application/wasm",
                ["space%20name.txt"] = "text/plain; charset=utf-8",
                ["unknown.xyz"] = "application/octet-stream",
            };
            foreach (var pair in expectedTypes)
            {
                var res = AppResources.Serve(appDir, "GET", "https://app.waffle.example/" + pair.Key, fs);
                Check(res != null && res.StatusCode == 200, "serves " + pair.Key);
                var h = ParseHeaders(res.Headers);
                Check(h["Content-Type"] == pair.Value, pair.Key + " content-type " + h["Content-Type"]);
                Check(h["Cross-Origin-Opener-Policy"] == "same-origin" &&
                      h["Cross-Origin-Embedder-Policy"] == "require-corp" &&
                      h["Cross-Origin-Resource-Policy"] == "same-origin", pair.Key + " carries COOP/COEP/CORP");
            }

            // 4. HEAD returns exact Content-Length & COI headers with an empty body; non-GET/HEAD returns 405.
            var head = AppResources.Serve(appDir, "HEAD", Policy.PageUri, fs);
            Check(head != null && head.StatusCode == 200 && head.Body.Length == 0, "HEAD omits body");
            Check(ParseHeaders(head.Headers)["Content-Length"] == index.Body.Length.ToString(), "HEAD preserves Content-Length");
            foreach (var method in new[] { "POST", "PUT", "DELETE", "OPTIONS", "", null })
            {
                var denied = AppResources.Serve(appDir, method, Policy.PageUri, fs);
                Check(denied != null && denied.StatusCode == 405 && denied.Body.Length == 0, "method " + (method ?? "(null)") + " returns 405");
                Check(ParseHeaders(denied.Headers)["Cross-Origin-Resource-Policy"] == "same-origin", "405 keeps CORP header");
            }

            // 5. Non-virtual-host URIs are not intercepted (return null so normal host/network rules apply).
            foreach (var external in new[] {
                null, "", "http://app.waffle.example/index.html", "https://app.waffle.example:8443/index.html",
                "https://user@app.waffle.example/index.html", "https://api.mouser.com/v1/search",
                "https://app.waffle.example.evil.com/index.html", "file:///C:/app/index.html", "about:srcdoc", "blob:https://app.waffle.example/1" })
                Check(AppResources.Serve(appDir, "GET", external, fs) == null, "does not intercept " + (external ?? "(null)"));

            // 6. Traversal, directory, missing, malformed percent, backslash, ADS, reserved device names all return 404 (never null / never leak to network).
            foreach (var badPath in new[] {
                "https://app.waffle.example",
                "https://app.waffle.example/",
                "https://app.waffle.example/shell",
                "https://app.waffle.example/shell/",
                "https://app.waffle.example/missing.js",
                "https://app.waffle.example/../secret.txt",
                "https://app.waffle.example/%2e%2e/secret.txt",
                "https://app.waffle.example/%2e%2e%2fsecret.txt",
                "https://app.waffle.example/shell/%2e%2e/%2e%2e/secret.txt",
                "https://app.waffle.example/..%5csecret.txt",
                "https://app.waffle.example/..\\secret.txt",
                "https://app.waffle.example/shell//workers/pour.js",
                "https://app.waffle.example/./index.html",
                "https://app.waffle.example/%2e/index.html",
                "https://app.waffle.example/index.html%00.js",
                "https://app.waffle.example/index.html:stream",
                "https://app.waffle.example/CON",
                "https://app.waffle.example/NUL.js",
                "https://app.waffle.example/index.html.",
                "https://app.waffle.example/index.html%20",
                "https://app.waffle.example/%ZZbad",
                "https://app.waffle.example/%ff%fe",
                "https://app.waffle.example/../app-extra/leak.txt",
            })
            {
                var denied = AppResources.Serve(appDir, "GET", badPath, fs);
                Check(denied != null && denied.StatusCode == 404 && denied.Body.Length == 0, "returns 404 for " + badPath);
                Check(ParseHeaders(denied.Headers)["Cross-Origin-Resource-Policy"] == "same-origin", "404 keeps CORP for " + badPath);
            }

            // 7. Symlink escape inside app/ is refused (when the OS allows creating symlinks).
            var linkPath = Path.Combine(appDir, "escape.txt");
            bool createdLink = false;
            try
            {
                File.CreateSymbolicLink(linkPath, Path.Combine(root, "secret.txt"));
                createdLink = true;
            }
            catch (Exception) { }
            if (createdLink)
            {
                var escaped = AppResources.Serve(appDir, "GET", "https://app.waffle.example/escape.txt", fs);
                Check(escaped != null && escaped.StatusCode == 404 && escaped.Body.Length == 0, "refuses symlink inside app/");
            }
        }
    }
}
