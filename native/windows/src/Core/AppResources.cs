// Bundled app/ resource resolver and response builder for the Windows virtual host
// (https://app.waffle.example/*). Emits Cross-Origin-Opener-Policy, Cross-Origin-Embedder-Policy
// and Cross-Origin-Resource-Policy so WebView2 enables crossOriginIsolated / SharedArrayBuffer
// on the existing origin without opening a loopback port.
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace Waffle.Windows
{
    public sealed class AppResourceResponse
    {
        public readonly int StatusCode;
        public readonly string ReasonPhrase;
        public readonly string Headers;
        public readonly byte[] Body;

        public AppResourceResponse(int statusCode, string reasonPhrase, string headers, byte[] body)
        {
            StatusCode = statusCode;
            ReasonPhrase = reasonPhrase;
            Headers = headers;
            Body = body ?? Array.Empty<byte>();
        }
    }

    public static class AppResources
    {
        public const string FilterUri = "https://" + Policy.VirtualHost + "/*";
        public const long MaxResourceBytes = 64L * 1024 * 1024;

        public const string CoopHeader = "Cross-Origin-Opener-Policy: same-origin";
        public const string CoepHeader = "Cross-Origin-Embedder-Policy: require-corp";
        public const string CorpHeader = "Cross-Origin-Resource-Policy: same-origin";

        static readonly UTF8Encoding StrictUtf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

        static readonly string ErrorHeaders =
            CoopHeader + "\r\n" +
            CoepHeader + "\r\n" +
            CorpHeader + "\r\n" +
            "Cache-Control: no-store";

        static readonly Dictionary<string, string> MimeTypes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            [".html"] = "text/html; charset=utf-8",
            [".js"] = "text/javascript; charset=utf-8",
            [".mjs"] = "text/javascript; charset=utf-8",
            [".css"] = "text/css; charset=utf-8",
            [".json"] = "application/json; charset=utf-8",
            [".svg"] = "image/svg+xml",
            [".png"] = "image/png",
            [".jpg"] = "image/jpeg",
            [".jpeg"] = "image/jpeg",
            [".webp"] = "image/webp",
            [".ico"] = "image/x-icon",
            [".wasm"] = "application/wasm",
            [".woff2"] = "font/woff2",
            [".woff"] = "font/woff",
            [".ttf"] = "font/ttf",
            [".otf"] = "font/otf",
            [".txt"] = "text/plain; charset=utf-8",
            [".xml"] = "application/xml; charset=utf-8",
            [".pdf"] = "application/pdf",
        };

        /// True when requestUri targets the virtual app host over https (default port, no userinfo).
        /// Extracts the raw path (excluding query and fragment) before any URI normalization.
        public static bool TrySplitVirtualHostUri(string requestUri, out string rawPath)
        {
            rawPath = null;
            if (string.IsNullOrEmpty(requestUri)) return false;
            const string scheme = "https://";
            if (!requestUri.StartsWith(scheme, StringComparison.OrdinalIgnoreCase)) return false;

            int start = scheme.Length;
            int authorityEnd = requestUri.IndexOfAny(new[] { '/', '?', '#', '\\' }, start);
            string authority = authorityEnd < 0 ? requestUri.Substring(start) : requestUri.Substring(start, authorityEnd - start);
            if (!IsVirtualHostAuthority(authority)) return false;

            if (authorityEnd < 0 || requestUri[authorityEnd] != '/')
            {
                rawPath = "";
                return true;
            }
            int pathEnd = requestUri.IndexOfAny(new[] { '?', '#' }, authorityEnd);
            rawPath = pathEnd < 0 ? requestUri.Substring(authorityEnd) : requestUri.Substring(authorityEnd, pathEnd - authorityEnd);
            return true;
        }

        static bool IsVirtualHostAuthority(string authority)
        {
            if (string.IsNullOrEmpty(authority) || authority.IndexOf('@') >= 0) return false;
            if (string.Equals(authority, Policy.VirtualHost, StringComparison.OrdinalIgnoreCase)) return true;
            return string.Equals(authority, Policy.VirtualHost + ":443", StringComparison.OrdinalIgnoreCase);
        }

        /// MIME type for a bundled app file path.
        public static string ContentType(string path)
        {
            var ext = Path.GetExtension(path ?? "");
            return MimeTypes.TryGetValue(ext, out var mime) ? mime : "application/octet-stream";
        }

        static string ResolveRawPath(string appRoot, string rawPath, IHostFs fs)
        {
            if (string.IsNullOrEmpty(rawPath) || rawPath.Length < 2 || rawPath[0] != '/') return null;

            string canonicalRoot;
            try { canonicalRoot = fs.Canonical(appRoot); }
            catch (Exception) { return null; }
            if (string.IsNullOrEmpty(canonicalRoot)) return null;
            canonicalRoot = canonicalRoot.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);

            var rawSegments = rawPath.Substring(1).Split('/');
            string current = canonicalRoot;
            foreach (var rawSegment in rawSegments)
            {
                if (!TryDecodeSegment(rawSegment, out var segment)) return null;
                if (!WinPath.AcceptableSegment(segment)) return null;
                current = fs.Join(current, segment);
            }

            if (fs.Kind(current, out _) != EntryKind.File) return null;

            string canonicalFile;
            try { canonicalFile = fs.Canonical(current); }
            catch (Exception) { return null; }
            if (!IsStrictlyInside(canonicalRoot, canonicalFile, fs.PathComparer)) return null;
            return canonicalFile;
        }

        static bool IsStrictlyInside(string canonicalRoot, string canonicalPath, StringComparer comparer)
        {
            if (string.IsNullOrEmpty(canonicalRoot) || string.IsNullOrEmpty(canonicalPath)) return false;
            string prefix = canonicalRoot + Path.DirectorySeparatorChar;
            if (canonicalPath.Length <= prefix.Length) return false;
            return comparer.Equals(canonicalPath.Substring(0, prefix.Length), prefix);
        }

        static bool TryDecodeSegment(string raw, out string decoded)
        {
            decoded = null;
            if (string.IsNullOrEmpty(raw)) return false;
            if (raw.IndexOf('%') < 0)
            {
                decoded = raw;
                return true;
            }
            var bytes = new List<byte>(raw.Length);
            for (int i = 0; i < raw.Length; i++)
            {
                char c = raw[i];
                if (c == '%')
                {
                    if (i + 2 >= raw.Length) return false;
                    int hi = HexValue(raw[i + 1]), lo = HexValue(raw[i + 2]);
                    if (hi < 0 || lo < 0) return false;
                    bytes.Add((byte)((hi << 4) | lo));
                    i += 2;
                }
                else
                {
                    if (c > 0x7f)
                    {
                        try
                        {
                            if (char.IsHighSurrogate(c) && i + 1 < raw.Length && char.IsLowSurrogate(raw[i + 1]))
                                bytes.AddRange(StrictUtf8.GetBytes(new[] { c, raw[++i] }));
                            else
                                bytes.AddRange(StrictUtf8.GetBytes(new[] { c }));
                        }
                        catch (EncoderFallbackException) { return false; }
                    }
                    else bytes.Add((byte)c);
                }
            }
            try { decoded = StrictUtf8.GetString(bytes.ToArray()); return true; }
            catch (DecoderFallbackException) { return false; }
        }

        static int HexValue(char c)
        {
            if (c >= '0' && c <= '9') return c - '0';
            if (c >= 'a' && c <= 'f') return c - 'a' + 10;
            if (c >= 'A' && c <= 'F') return c - 'A' + 10;
            return -1;
        }

        /// Builds the response for a request URI, or null if the URI is not on the virtual app host.
        /// Every virtual-host request returns a response (200, 404, or 405) so it never touches the network.
        public static AppResourceResponse Serve(string appRoot, string method, string requestUri, IHostFs fs)
        {
            if (!TrySplitVirtualHostUri(requestUri, out var rawPath)) return null;

            bool isGet = string.Equals(method, "GET", StringComparison.OrdinalIgnoreCase);
            bool isHead = string.Equals(method, "HEAD", StringComparison.OrdinalIgnoreCase);
            if (!isGet && !isHead)
                return new AppResourceResponse(405, "Method Not Allowed", ErrorHeaders, Array.Empty<byte>());

            var file = ResolveRawPath(appRoot, rawPath, fs);
            if (file == null)
                return new AppResourceResponse(404, "Not Found", ErrorHeaders, Array.Empty<byte>());

            RegularRead read;
            try { read = fs.ReadRegular(file, MaxResourceBytes); }
            catch (Exception)
            {
                return new AppResourceResponse(404, "Not Found", ErrorHeaders, Array.Empty<byte>());
            }

            var bytes = read.Bytes ?? Array.Empty<byte>();
            string headers =
                "Content-Type: " + ContentType(file) + "\r\n" +
                "Content-Length: " + bytes.Length + "\r\n" +
                CoopHeader + "\r\n" +
                CoepHeader + "\r\n" +
                CorpHeader + "\r\n" +
                "Cache-Control: no-cache";
            return new AppResourceResponse(200, "OK", headers, isHead ? Array.Empty<byte>() : bytes);
        }
    }
}
