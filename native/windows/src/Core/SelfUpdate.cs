// In-app updates for the portable Windows install (docs/upgrading.md, "Checking for updates").
// app/shell/workbench/update-check.js owns the flow and asks only after the user clicks Install Update.
// The host trusts nothing the page says about the package: it verifies the release manifest's Ed25519
// signature with the key in the installed update-check.js, applies the page's manifest rules, checks the
// version and this platform's asset, and checks the downloaded bytes against the signed size and SHA-256.
// native/linux/self_update.py applies the same rules; tests/fixtures/compat/release/ed25519-vectors.json
// holds the signature cases all three verifiers share.
//
// Layout beside the install folder, all in one folder <parent>\.waffle-update-<id> that only this user,
// SYSTEM and Administrators can open (IUpdateSystem.CreatePrivateFolder):
//   journal.json   phase: prepared -> swapping -> swapped -> committed,
//                  or discarded, or restoring -> restored
//   stage\         the new version, extracted from the verified zip; stage.ready once proven movable
//   previous\      the old version once swapped; cleared only after the new editor reports ready;
//                  previous.ready once proven movable for a restore
//   failed\        the new version, moved aside by a restore
//   worker\        a copy of this Waffle.exe that swaps after every window has quit
//   ready          the new editor's process id, written once its workbench has started
// The install path is empty only between two back-to-back renames. Nothing is ever deleted unless a
// version's own file list (waffle-files.txt) names it, so a file the user added anywhere stays.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Numerics;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace Waffle.Windows
{
    /// Ed25519 signature verification (RFC 8032), verification only. As WaffleUpdate.verify.
    public static class Ed25519
    {
        internal static readonly BigInteger P = BigInteger.Pow(2, 255) - 19;
        internal static readonly BigInteger L = BigInteger.Pow(2, 252) + BigInteger.Parse("27742317777372353535851937790883648493");
        static BigInteger Mod(BigInteger a, BigInteger m) { var r = a % m; return r.Sign < 0 ? r + m : r; }
        static BigInteger Mod(BigInteger a) => Mod(a, P);
        static BigInteger Inv(BigInteger a) => BigInteger.ModPow(Mod(a), P - 2, P);
        static readonly BigInteger D = Mod(-121665 * Inv(121666));
        static readonly BigInteger SqrtM1 = BigInteger.ModPow(2, (P - 1) / 4, P);
        internal static readonly BigInteger[] Base = Decode(Enumerable.Range(0, 32).Select(i => (byte)(i == 0 ? 0x58 : 0x66)).ToArray(), 0);
        static readonly byte[] Identity = Enumerable.Range(0, 32).Select(i => (byte)(i == 0 ? 1 : 0)).ToArray();

        internal static BigInteger Le(byte[] b, int offset, int count)
        {
            var tmp = new byte[count + 1];
            Array.Copy(b, offset, tmp, 0, count);
            return new BigInteger(tmp);
        }

        static BigInteger[] Decode(byte[] b, int offset)
        {
            var bytes = new byte[32];
            Array.Copy(b, offset, bytes, 0, 32);
            int sign = bytes[31] >> 7;
            bytes[31] &= 127;
            var y = Le(bytes, 0, 32);
            if (y >= P) return null;
            var y2 = y * y % P;
            var x2 = Mod((y2 - 1) * Inv(D * y2 + 1));
            var x = BigInteger.ModPow(x2, (P + 3) / 8, P);
            if (Mod(x * x - x2) != 0) x = x * SqrtM1 % P;
            if (Mod(x * x - x2) != 0 || (x.IsZero && sign == 1)) return null;
            if ((int)(x % 2) != sign) x = P - x;
            return new[] { x, y, BigInteger.One, x * y % P };
        }

        internal static BigInteger[] Add(BigInteger[] p, BigInteger[] q)
        {
            var a = Mod((p[1] - p[0]) * (q[1] - q[0])); var b = Mod((p[1] + p[0]) * (q[1] + q[0]));
            var c = Mod(p[3] * 2 * D * q[3]); var d = Mod(p[2] * 2 * q[2]);
            BigInteger e = b - a, f = d - c, g = d + c, h = b + a;
            return new[] { Mod(e * f), Mod(g * h), Mod(f * g), Mod(e * h) };
        }

        internal static BigInteger[] Times(BigInteger[] point, BigInteger n)
        {
            var r = new[] { BigInteger.Zero, BigInteger.One, BigInteger.One, BigInteger.Zero };
            var q = point;
            while (n > 0) { if (!n.IsEven) r = Add(r, q); q = Add(q, q); n >>= 1; }
            return r;
        }

        internal static byte[] Encode(BigInteger[] p)
        {
            var z = Inv(p[2]); var x = p[0] * z % P; var y = p[1] * z % P;
            var raw = y.ToByteArray();
            var output = new byte[32];
            Array.Copy(raw, output, Math.Min(32, raw.Length));
            if (!x.IsEven) output[31] |= 0x80;
            return output;
        }

        internal static BigInteger Hash(params byte[][] parts)
        {
            using (var sha = SHA512.Create())
            {
                var all = parts.SelectMany(x => x).ToArray();
                return Mod(Le(sha.ComputeHash(all), 0, 64), L);
            }
        }

        /// True only for a valid signature of message by publicKey (32 bytes). A small-order key, which
        /// with R = identity and S = 0 would verify any message, is refused.
        public static bool Verify(byte[] message, byte[] signature, byte[] publicKey)
        {
            if (message == null || signature == null || signature.Length != 64 || publicKey == null || publicKey.Length != 32) return false;
            var A = Decode(publicKey, 0); var R = Decode(signature, 0); var S = Le(signature, 32, 32);
            if (A == null || R == null || S >= L || Encode(Times(A, 8)).SequenceEqual(Identity)) return false;
            var k = Hash(signature.Take(32).ToArray(), publicKey, message);
            return Encode(Times(Base, S)).SequenceEqual(Encode(Add(R, Times(A, k))));
        }
    }

    /// The release a signed manifest offers this platform.
    public sealed class UpdateOffer
    {
        public string Version, Name, Sha256;
        public long Size;
    }

    /// The host's own checks before anything is installed. The rules are WaffleUpdate.parseManifest's,
    /// and native/linux/self_update.py applies the same ones.
    public static class UpdateTrust
    {
        const string KeyFile = "shell/workbench/update-check.js";
        // Exactly the line scripts/compat-guard.py checks: 64 lower-case hex digits, nothing after.
        static readonly Regex KeyLine = new Regex("^  const PUBLIC_KEY = \"([0-9a-f]{64})\";\r?$", RegexOptions.Multiline);
        static readonly Regex VersionText = new Regex(@"\A(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\z");
        static readonly Regex Hex64 = new Regex(@"\A[0-9a-f]{64}\z");
        // 64 bytes in padded standard base64, the last character canonical; trailing whitespace only.
        static readonly Regex SignatureText = new Regex(@"\A[A-Za-z0-9+/]{85}[AQgw]==\z");
        static readonly Regex AssetName = new Regex(@"\A[A-Za-z0-9_.+-]{1,120}\z");
        static readonly Regex AssetUrl = new Regex(@"\Ahttps://(github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com)/");
        internal const int MaxManifest = 512 * 1024;
        internal const long MaxAsset = 2000000000;

        static string Settings(string appFolder)
        {
            try { return File.ReadAllText(Path.Combine(appFolder, KeyFile.Replace('/', Path.DirectorySeparatorChar)), Encoding.UTF8); }
            catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { return ""; }
        }

        // The webview cannot read GitHub's release redirects. Only the configured repository's release
        // paths are requestable. Only GitHub's asset hosts may receive the redirected anonymous GET.
        static readonly Regex Repository = new Regex("^  const RELEASE_REPOSITORY = \"([A-Za-z0-9_-]+/[A-Za-z0-9_.-]+)\";\r?$", RegexOptions.Multiline);
        static readonly Regex ReleasePath = new Regex(@"\A(?:latest/download|download/v[0-9]+\.[0-9]+\.[0-9]+)/[A-Za-z0-9_+-][A-Za-z0-9_.+-]{0,119}\z");
        internal static bool ReleaseUrl(string repo, string url, bool redirect)
        {
            if (string.IsNullOrEmpty(repo) || url == null || !AssetUrl.IsMatch(url)) return false;
            if (!url.StartsWith("https://github.com/", StringComparison.Ordinal)) return redirect;
            var prefix = "https://github.com/" + repo + "/releases/";
            return url.StartsWith(prefix, StringComparison.Ordinal) && ReleasePath.IsMatch(url.Substring(prefix.Length));
        }

        internal static object ReadFile(string appFolder, string url, object limit)
        {
            var repo = Repository.Match(Settings(appFolder)).Groups[1].Value;
            if (!Integer(limit, 1, MaxAsset) || !ReleaseUrl(repo, url, false)) throw new HostError("Invalid release file request.");
            var cap = (int)(double)limit;
            using (var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false }))
            using (var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(3)))
            {
                for (int hop = 0; hop <= 5; ++hop)
                using (var response = client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, timeout.Token).GetAwaiter().GetResult())
                {
                    var status = (int)response.StatusCode;
                    if (status >= 300 && status < 400)
                    {
                        url = response.Headers.Location?.OriginalString;
                        if (!ReleaseUrl(repo, url, true)) break;
                        continue;
                    }
                    var result = new Dictionary<string, object> { ["status"] = status };
                    if (status != 200 || response.Content.Headers.ContentLength > cap) return result;
                    using (var input = response.Content.ReadAsStreamAsync().GetAwaiter().GetResult())
                    using (var output = new MemoryStream())
                    using (timeout.Token.Register(input.Dispose))
                    {
                        var buffer = new byte[65536];
                        int n;
                        while ((n = input.Read(buffer, 0, buffer.Length)) > 0)
                        {
                            if (output.Length + n > cap) return result;
                            output.Write(buffer, 0, n);
                        }
                        result["data"] = Convert.ToBase64String(output.GetBuffer(), 0, (int)output.Length);
                        return result;
                    }
                }
            }
            throw new HostError("Unexpected release download redirect.");
        }

        public static byte[] PublicKey(string appFolder)
        {
            var match = KeyLine.Match(Settings(appFolder));
            if (!match.Success) throw new HostError("This build has no release signing key, so it can't install updates.");
            return Hex(match.Groups[1].Value);
        }

        public static string InstalledVersion(string appFolder)
        {
            var text = File.ReadAllText(Path.Combine(appFolder, "VERSION"), Encoding.ASCII).Trim();
            if (Parts(text) == null) throw new HostError("This build's version could not be read.");
            return text;
        }

        internal static byte[] Hex(string s) => Enumerable.Range(0, s.Length / 2).Select(i => Convert.ToByte(s.Substring(i * 2, 2), 16)).ToArray();
        internal static string HexOf(byte[] b) => string.Concat(b.Select(x => x.ToString("x2")));

        internal static int[] Parts(string version)
        {
            var m = version == null ? null : VersionText.Match(version);
            return m == null || !m.Success ? null : new[] { int.Parse(m.Groups[1].Value), int.Parse(m.Groups[2].Value), int.Parse(m.Groups[3].Value) };
        }

        internal static int Compare(int[] a, int[] b)
        {
            for (int i = 0; i < 3; i++) if (a[i] != b[i]) return a[i].CompareTo(b[i]);
            return 0;
        }

        /// The .sig file's text: null unless it is exactly one canonical signature.
        internal static byte[] Signature(string text)
        {
            var trimmed = text?.TrimEnd(' ', '\t', '\r', '\n');
            return trimmed != null && SignatureText.IsMatch(trimmed) ? Convert.FromBase64String(trimmed) : null;
        }

        static HostError Unusable() => new HostError("The release manifest is not usable, so nothing was installed.");
        static bool Integer(object value, double low, double high) => value is double n && n == Math.Floor(n) && n >= low && n <= high;

        /// WaffleUpdate.readManifest's rules, or HostError.
        internal static Dictionary<string, object> Manifest(byte[] bytes)
        {
            Dictionary<string, object> m;
            if (bytes == null || bytes.Length > MaxManifest) throw Unusable();
            try { m = Json.Parse(new UTF8Encoding(false, true).GetString(bytes)) as Dictionary<string, object>; }
            catch (Exception e) when (e is JsonException || e is ArgumentException) { throw Unusable(); }
            if (m == null || !(m.TryGetValue("format", out var f) && f as string == "atrium-release") ||
                !(m.TryGetValue("version", out var v) && Integer(v, 1, 1)) ||
                Parts(m.TryGetValue("app", out var a) ? a as string : null) == null ||
                !(m.TryGetValue("assets", out var list) && list is List<object> assets) || assets.Count > 50) throw Unusable();
            foreach (var item in assets)
            {
                if (!(item is Dictionary<string, object> asset) ||
                    !(asset.TryGetValue("name", out var name) && name is string n && AssetName.IsMatch(n)) ||
                    !(asset.TryGetValue("url", out var url) && url is string u && AssetUrl.IsMatch(u)) ||
                    !(asset.TryGetValue("sha256", out var sha) && sha is string s && Hex64.IsMatch(s)) ||
                    !(asset.TryGetValue("size", out var size) && Integer(size, 1, MaxAsset))) throw Unusable();
            }
            if (m.TryGetValue("notes", out var notes) && notes != null &&
                !(notes is List<object> lines && lines.All(x => x is string line && line.Length <= 500))) throw Unusable();
            return m;
        }

        /// The signed offer of the portable zip, or HostError: a bad or missing signature, another key,
        /// an unusable manifest, the same or an older version, or no single Windows package.
        public static UpdateOffer Verify(byte[] manifest, string signature, byte[] publicKey, string installed)
        {
            var sig = Signature(signature);
            if (sig == null || !Ed25519.Verify(manifest, sig, publicKey))
                throw new HostError("The release manifest's signature is not valid, so nothing was installed.");
            var m = Manifest(manifest);
            var app = (string)m["app"];
            var current = Parts(installed) ?? throw Unusable();
            var order = Compare(Parts(app), current);
            if (order == 0) throw new HostError("Waffle " + app + " is already installed.");
            if (order < 0) throw new HostError("Waffle " + app + " is older than this Waffle (" + installed + "), so it was not installed.");
            var name = PackageName(app);
            var matches = ((List<object>)m["assets"]).Cast<Dictionary<string, object>>().Where(x => (string)x["name"] == name).ToList();
            if (matches.Count != 1 || !(matches[0].TryGetValue("platform", out var p) && p as string == "windows"))
                throw new HostError("The signed release has no single Windows package for Waffle " + app + ".");
            return new UpdateOffer { Version = app, Name = name, Sha256 = (string)matches[0]["sha256"], Size = (long)(double)matches[0]["size"] };
        }

        /// The portable zip's name for a version (scripts/build-windows.sh); null for anything but x.y.z.
        public static string PackageName(string version) => Parts(version) == null ? null : "Waffle-" + version + "-windows.zip";

        /// The downloaded package must be exactly the signed one.
        public static void CheckPackage(UpdateOffer offer, byte[] data)
        {
            if (data == null || data.LongLength != offer.Size) throw new HostError("The downloaded update has the wrong size, so nothing was installed.");
            using (var sha = SHA256.Create())
                if (HexOf(sha.ComputeHash(data)) != offer.Sha256) throw new HostError("The downloaded update does not match the signed checksum, so nothing was installed.");
        }
    }

    /// Processes and folder ownership, as the update worker needs them. WinUpdateSystem on Windows; the tests supply their own.
    public interface IUpdateSystem
    {
        int CurrentProcess { get; }
        /// A value that changes when a process id is reused (its start time); null when not running.
        string Stamp(int pid);
        /// Waits until the process with this stamp has exited; false on timeout.
        bool WaitForExit(int pid, string stamp, TimeSpan timeout);
        int Launch(string program, IList<string> arguments);
        void Kill(int pid);
        /// Other processes running a program from inside this folder.
        int Instances(string folder, int except);
        void Sleep(TimeSpan time);
        /// Shown when no Waffle window is left to explain what happened.
        void Report(string message);
        /// Creates a new folder only this user, SYSTEM and Administrators can open.
        void CreatePrivateFolder(string path);
        /// The folder belongs to this user, so nobody else planted it.
        bool OwnedByCurrentUser(string path);
        /// Renames a folder (Directory.Move); IOException while something holds a file in it.
        void Move(string from, string to);
        /// Gives the folder `to` the access control of `from`, its files included. Before the swap
        /// (inherit false) `to` sits in the private update folder, so it takes every rule `from` has,
        /// inherited ones too, as its own. After the swap (inherit true) it takes `from`'s own rules and
        /// inheritance setting, so it inherits from its new parent as `from` did.
        void CopyAccess(string from, string to, bool inherit);
    }

    public sealed class PortableUpdate
    {
        public const string WorkerFlag = "--waffle-update-worker", ReadyFlag = "--waffle-update-ready", FailedFlag = "--waffle-update-failed";
        /// Every file the portable zip ships, one relative path per line (scripts/package_payload.py inventory).
        public const string FileList = "waffle-files.txt";
        const string Prefix = ".waffle-update-";
        static readonly Regex FolderName = new Regex(@"\A\.waffle-update-[0-9a-f]{16}\z");
        static readonly string[] WorkerFiles = { "Waffle.exe", "Waffle.exe.config", "Microsoft.Web.WebView2.Core.dll" };
        // Win32 device names, with any extension and with spaces before it ("nul .txt").
        static readonly Regex Reserved = new Regex(@"\A(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[0-9¹²³]|LPT[0-9¹²³]) *(\..*)?\z", RegexOptions.IgnoreCase);
        // 8.3 short names such as WAFFLE~1.EXE can alias another entry.
        static readonly Regex ShortName = new Regex(@"~[0-9]");
        // Limits and worker timing; the tests shorten these.
        internal static long MaxExtracted = 1L << 30;
        internal static int MaxEntries = 20000;
        internal static TimeSpan QuitTimeout = TimeSpan.FromSeconds(120), ReadyTimeout = TimeSpan.FromSeconds(120),
            RenameTimeout = TimeSpan.FromSeconds(15), StartTimeout = TimeSpan.FromSeconds(30), Poll = TimeSpan.FromMilliseconds(100);

        public readonly string Install, Folder;
        readonly IUpdateSystem system;
        PortableUpdate(string install, string folder, IUpdateSystem system) { Install = install; Folder = folder; this.system = system; }
        string In(string name) => Path.Combine(Folder, name);
        string ReadyPath => In("ready");
        string JournalPath => In("journal.json");
        public string Name => Path.GetFileName(Folder);

        static StringComparison PathCase => Path.DirectorySeparatorChar == '\\' ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        static StringComparer NameCase => StringComparer.OrdinalIgnoreCase;
        static string Full(string path) => Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
        static bool SamePath(string a, string b) => string.Equals(Full(a), Full(b), PathCase);
        static bool Exists(string path) => Directory.Exists(path);

        // ---------------------------------------------------------------- can this install be replaced?

        /// The installed version's file list, or null when it has none (builds before this list existed).
        static HashSet<string> ReadList(string folder)
        {
            var path = Path.Combine(folder, FileList);
            if (!File.Exists(path) || new FileInfo(path).Length > 4 << 20) return null;
            var names = File.ReadAllLines(path, Encoding.UTF8).Where(x => x.Length > 0).ToList();
            if (names.Count > MaxEntries || names.Any(x => Unsafe(x) != null)) return null;
            return new HashSet<string>(names, NameCase);
        }

        /// A file a version shipped: on its list, the list itself, or Python's cache of a listed module
        /// (dir/__pycache__/name.tag.pyc beside dir/name.py), which `python3 mcp/server.py` writes.
        static bool Shipped(HashSet<string> shipped, string relative)
        {
            if (shipped.Contains(relative) || relative == FileList) return true;
            var parts = relative.Split('/');
            if (parts.Length < 2 || parts[parts.Length - 2] != "__pycache__") return false;
            var name = parts[parts.Length - 1];
            int dot = name.IndexOf('.');
            if (dot <= 0 || !name.EndsWith(".pyc", StringComparison.Ordinal) || dot >= name.Length - 4) return false;
            return shipped.Contains(string.Join("/", parts.Take(parts.Length - 2).Concat(new[] { name.Substring(0, dot) + ".py" })));
        }

        /// The first path under install that the installed version did not ship, or null. A folder it
        /// didn't ship is named as a whole; an empty one holds nothing to lose.
        static string Foreign(string install, HashSet<string> shipped)
        {
            var folders = new HashSet<string>(shipped.SelectMany(Ancestors), NameCase);
            string Walk(DirectoryInfo directory, string prefix)
            {
                foreach (var entry in directory.EnumerateFileSystemInfos())
                {
                    var relative = prefix + entry.Name;
                    if ((entry.Attributes & FileAttributes.ReparsePoint) != 0) return relative;
                    if (entry is DirectoryInfo sub)
                    {
                        if (Walk(sub, relative + "/") is string found) return folders.Contains(relative) || entry.Name == "__pycache__" ? found : relative;
                    }
                    else if (!Shipped(shipped, relative)) return relative;
                }
                return null;
            }
            return Walk(new DirectoryInfo(install), "");
        }

        /// What a clear leaves: nothing, files Waffle didn't put there, or files of its own something holds open.
        internal enum Left { Nothing, Foreign, Held }

        /// Deletes the files ours(relative) names under folder, then the folders left empty, never
        /// following a link. The list file goes last, and stays while a listed file is held open.
        static Left Clear(string folder, Func<string, bool> ours)
        {
            Left Remove(FileSystemInfo entry)
            {
                try
                {
                    if ((entry.Attributes & FileAttributes.ReadOnly) != 0) entry.Attributes &= ~FileAttributes.ReadOnly;
                    entry.Delete();
                    return Left.Nothing;
                }
                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { return Left.Held; }
            }
            Left Walk(DirectoryInfo directory, string prefix)
            {
                var left = Left.Nothing;
                foreach (var entry in directory.EnumerateFileSystemInfos().OrderBy(x => prefix.Length == 0 && x.Name == FileList).ToList())
                {
                    var relative = prefix + entry.Name;
                    if (relative == FileList && left == Left.Held) continue;
                    var here = (entry.Attributes & FileAttributes.ReparsePoint) != 0 ? Left.Foreign
                             : entry is DirectoryInfo sub ? Walk(sub, relative + "/")
                             : ours(relative) ? Remove(entry) : Left.Foreign;
                    if (here > left) left = here;
                }
                return left == Left.Nothing ? Remove(directory) : left;
            }
            try
            {
                var info = new DirectoryInfo(folder);
                if (!info.Exists) return Left.Nothing;
                return (info.Attributes & FileAttributes.ReparsePoint) != 0 ? Left.Foreign : Walk(info, "");
            }
            catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { return Left.Held; }
        }

        /// Clears a copy of Waffle (stage, previous, failed) down to what its own file list names.
        static Left ClearVersion(string folder)
        {
            if (!Exists(folder)) return Left.Nothing;
            HashSet<string> shipped;
            try { shipped = ReadList(folder); }
            catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { return Left.Held; }
            return Clear(folder, relative => shipped != null && Shipped(shipped, relative));
        }

        static IEnumerable<string> Ancestors(string path)
        {
            for (int i = path.IndexOf('/'); i > 0; i = path.IndexOf('/', i + 1)) yield return path.Substring(0, i);
        }

        /// Null when this folder can be updated in place, or why not (the page then offers Download).
        public static string Unavailable(string install, bool packaged)
        {
            if (packaged) return "This copy of Waffle was installed from a package. Update it the way you installed it.";
            try
            {
                var info = new DirectoryInfo(Full(install));
                var parent = info.Parent;
                if (parent == null || (info.Attributes & FileAttributes.ReparsePoint) != 0)
                    return "Waffle can't replace this folder. Download the update and install it yourself.";
                var shipped = ReadList(info.FullName);
                if (shipped == null) return "This copy of Waffle has no list of its files, so it can't replace them. Download the update and install it yourself.";
                var extra = Foreign(info.FullName, shipped);
                if (extra != null)
                    return "The Waffle folder also holds “" + extra.Replace('/', Path.DirectorySeparatorChar) + "”, which Waffle didn't install, so Waffle won't replace the folder. " +
                           "Move it out of the Waffle folder, or download the update and install it yourself.";
                var probe = Path.Combine(parent.FullName, Prefix + Id());
                Directory.CreateDirectory(probe);
                Directory.Delete(probe);
                return null;
            }
            catch (Exception e) when (e is IOException || e is UnauthorizedAccessException || e is System.Security.SecurityException)
            {
                return "Waffle can't write next to its folder. Download the update and install it yourself.";
            }
        }

        static string Id()
        {
            var bytes = new byte[8];
            using (var random = RandomNumberGenerator.Create()) random.GetBytes(bytes);
            return UpdateTrust.HexOf(bytes);
        }

        // ---------------------------------------------------------------- staging

        /// Extracts the verified zip into a new private folder beside the install. Throws HostError for an
        /// unsafe or incomplete package, or when the install folder holds anything the old version didn't ship.
        public static PortableUpdate Prepare(string install, UpdateOffer offer, byte[] zip, string fromVersion, IUpdateSystem system)
        {
            install = Full(install);
            var folder = Path.Combine(Path.GetDirectoryName(install), Prefix + Id());
            system.CreatePrivateFolder(folder);
            var update = new PortableUpdate(install, folder, system);
            try
            {
                // The editor's stamp keeps a second Waffle's Recover away while the question is open.
                update.Write(new Dictionary<string, object> { ["install"] = install, ["app"] = offer.Version, ["from"] = fromVersion, ["phase"] = "prepared",
                    ["editor"] = (double)system.CurrentProcess, ["editorStamp"] = system.Stamp(system.CurrentProcess) ?? "" });
                Extract(zip, update.In("stage"), offer.Version);
                var unavailable = Unavailable(install, false);
                if (unavailable != null) throw new HostError(unavailable);
                return update;
            }
            catch (Exception) { update.Discard(); throw; }
        }

        static HostError UnsafePackage(string why) => new HostError("The update package is not safe to install (" + why + "), so nothing was installed.");

        /// Why an entry name is not safe on Windows, or null.
        internal static string Unsafe(string relative)
        {
            if (relative.Length == 0 || relative.Length > 400) return "the path " + relative;
            foreach (var s in relative.Split('/'))
            {
                if (s.Length == 0 || s == "." || s == "..") return "the path " + relative;
                if (s.EndsWith(".", StringComparison.Ordinal) || s.EndsWith(" ", StringComparison.Ordinal)) return "a name ending in a dot or space: " + relative;
                if (Reserved.IsMatch(s)) return "a device name: " + relative;
                if (ShortName.IsMatch(s)) return "a short name: " + relative;
                if (s.Any(c => c < 0x20 || "<>:\"|?*\\".IndexOf(c) >= 0)) return "a character Windows can't use: " + relative;
            }
            return null;
        }

        /// The full path of relative inside root (which ends with a separator), or null outside it.
        internal static string Inside(string root, string relative)
        {
            var path = Path.GetFullPath(Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar)));
            return path.StartsWith(root, PathCase) && path.Length > root.Length ? path : null;
        }

        /// Every entry stays inside stage: no absolute or drive paths, no "..", no links or reparse points,
        /// no alternate data streams, device or short names, no duplicates, at most MaxEntries entries and
        /// MaxExtracted bytes, and exactly the files the package's own file list names.
        internal static void Extract(byte[] zip, string stage, string version)
        {
            var files = new HashSet<string>(NameCase);
            try { Unpack(zip, stage, version, files); }
            // Only what this extraction wrote goes: its files, then the folders left empty.
            catch (Exception) { Clear(stage, relative => files.Contains(relative) || relative == FileList); throw; }
        }

        static void Unpack(byte[] zip, string stage, string version, HashSet<string> files)
        {
            var root = Full(stage) + Path.DirectorySeparatorChar;
            Directory.CreateDirectory(stage);
            var seen = new HashSet<string>(NameCase);
            long total = 0;
            ZipArchive archive;
            try { archive = new ZipArchive(new MemoryStream(zip, false), ZipArchiveMode.Read); }
            catch (InvalidDataException) { throw UnsafePackage("not a zip archive"); }
            using (archive)
            {
                if (archive.Entries.Count > MaxEntries) throw UnsafePackage("too many files");
                foreach (var entry in archive.Entries)
                {
                    var name = entry.FullName;
                    bool directory = name.EndsWith("/", StringComparison.Ordinal);
                    var relative = directory ? name.Substring(0, name.Length - 1) : name;
                    if (Unsafe(relative) is string why) throw UnsafePackage(why);
                    int unixType = (entry.ExternalAttributes >> 16) & 0xF000;
                    if (unixType == 0xA000 || (entry.ExternalAttributes & (int)FileAttributes.ReparsePoint) != 0) throw UnsafePackage("a link at " + relative);
                    if (!seen.Add(relative)) throw UnsafePackage("a duplicate " + relative);
                    var path = Inside(root, relative) ?? throw UnsafePackage("the path " + relative);
                    if (directory) { Directory.CreateDirectory(path); continue; }
                    if ((total += entry.Length) > MaxExtracted) throw UnsafePackage("too large");
                    files.Add(relative);
                    Directory.CreateDirectory(Path.GetDirectoryName(path));
                    try
                    {
                        using (var input = entry.Open())
                        using (var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write))
                            CopyExactly(input, output, entry.Length);
                    }
                    catch (InvalidDataException) { throw UnsafePackage("a damaged file " + relative); }
                }
            }
            var listed = ReadList(stage) ?? throw UnsafePackage("no file list");
            files.Remove(FileList);
            if (!listed.SetEquals(files)) throw UnsafePackage("files that differ from its file list");
            string versionFile = Path.Combine(stage, "app", "VERSION");
            if (!File.Exists(Path.Combine(stage, "Waffle.exe")) || !File.Exists(Path.Combine(stage, "bridge.js")) ||
                !File.Exists(Path.Combine(stage, "app", "index.html")) || !File.Exists(versionFile) ||
                File.ReadAllText(versionFile, Encoding.ASCII).Trim() != version)
                throw UnsafePackage("not Waffle " + version + " for Windows");
        }

        /// Exactly length bytes, as the zip's directory lists them; never more.
        internal static void CopyExactly(Stream input, Stream output, long length)
        {
            var buffer = new byte[81920];
            long written = 0;
            for (int read; (read = input.Read(buffer, 0, buffer.Length)) > 0;)
            {
                if ((written += read) > length) throw UnsafePackage("a file larger than listed");
                output.Write(buffer, 0, read);
            }
            if (written != length) throw UnsafePackage("a truncated file");
        }

        static readonly string[] Versions = { "stage", "stage.ready", "failed", "previous", "previous.ready" };
        static readonly string[] Records = { "journal.json", "journal.json.tmp", "ready", "ready.tmp" };

        /// Deletes what Waffle put in the update folder: each copy of Waffle down to its own file list,
        /// the worker's copy, then the journal. Only before the hand-off, or once no copy in it is needed.
        internal Left Discard()
        {
            var left = Versions.Select(name => ClearVersion(In(name))).Concat(new[] { Clear(In("worker"), r => WorkerFiles.Contains(r, NameCase)) }).Max();
            return left != Left.Nothing ? left : Clear(Folder, r => Records.Contains(r));
        }

        // ---------------------------------------------------------------- journal

        Dictionary<string, object> Read()
        {
            try
            {
                var info = new FileInfo(JournalPath);
                if (!info.Exists || info.Length > 4096) return null;
                var journal = Json.Parse(File.ReadAllText(JournalPath, Encoding.UTF8)) as Dictionary<string, object>;
                return journal != null && journal.TryGetValue("install", out var i) && i is string install && SamePath(install, Install) ? journal : null;
            }
            catch (Exception e) when (e is IOException || e is UnauthorizedAccessException || e is JsonException) { return null; }
        }

        void Write(Dictionary<string, object> journal)
        {
            journal["format"] = "waffle-update"; journal["version"] = 1.0;
            var temporary = JournalPath + ".tmp";
            File.WriteAllText(temporary, Json.Write(journal), new UTF8Encoding(false));
            if (File.Exists(JournalPath)) File.Replace(temporary, JournalPath, null);
            else File.Move(temporary, JournalPath);
        }

        void Phase(string phase)
        {
            var journal = Read() ?? throw new HostError("The update journal is missing.");
            journal["phase"] = phase;
            Write(journal);
        }

        /// On the failure paths the folders, not the journal, are what matters.
        void TryPhase(string phase)
        {
            try { Phase(phase); } catch (Exception e) when (e is IOException || e is UnauthorizedAccessException || e is HostError) { }
        }

        static string Text(Dictionary<string, object> journal, string key) => journal != null && journal.TryGetValue(key, out var v) ? v as string : null;

        static bool Alive(IUpdateSystem system, Dictionary<string, object> journal, string role) =>
            journal != null && journal.TryGetValue(role, out var p) && p is double pid && Text(journal, role + "Stamp") is string stamp &&
            stamp.Length > 0 && system.Stamp((int)pid) == stamp;

        /// The editor preparing or handing off, or the worker, still owns this folder.
        static bool InUse(IUpdateSystem system, Dictionary<string, object> journal) => Alive(system, journal, "editor") || Alive(system, journal, "worker");

        // ---------------------------------------------------------------- hand-off: the editor starts the worker, then quits

        /// Copies the running Waffle.exe beside the stage and starts it as the worker. Returns its process id
        /// once it has taken the folder (its id in the journal), so the caller can quit. HostError, after
        /// stopping it, when it never does.
        public int HandOff()
        {
            var worker = In("worker");
            Directory.CreateDirectory(worker);
            foreach (var file in WorkerFiles)
                if (File.Exists(Path.Combine(Install, file))) File.Copy(Path.Combine(Install, file), Path.Combine(worker, file));
            var journal = Read() ?? throw new HostError("The update journal is missing.");
            journal["editor"] = (double)system.CurrentProcess;
            journal["editorStamp"] = system.Stamp(system.CurrentProcess) ?? "";
            Write(journal);
            int pid = system.Launch(Path.Combine(worker, "Waffle.exe"), new[] { WorkerFlag, Name, Install });
            var deadline = DateTime.UtcNow + StartTimeout;
            while (!(Read() is Dictionary<string, object> taken && taken.TryGetValue("worker", out var w) && w is double id && (int)id == pid))
            {
                if (DateTime.UtcNow >= deadline)
                {
                    system.Kill(pid);
                    throw new HostError("The update installer didn't start, so nothing was installed.");
                }
                system.Sleep(Poll);
            }
            return pid;
        }

        static bool Retry(IUpdateSystem system, string from, string to, TimeSpan timeout)
        {
            var deadline = DateTime.UtcNow + timeout;
            for (;;)
            {
                // WebView2 and antivirus scanners can hold a file in the old folder briefly after Waffle quits.
                try { system.Move(from, to); return true; }
                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException)
                {
                    if (DateTime.UtcNow >= deadline) return false;
                    system.Sleep(TimeSpan.FromMilliseconds(250));
                }
            }
        }

        bool Retry(string from, string to) => Retry(system, from, to, RenameTimeout);
        bool Once(string from, string to) => Retry(system, from, to, TimeSpan.Zero);

        /// Messages the previous version shows when it is reopened after a failed update (FailedFlag).
        public static string FailureMessage(string code) =>
            code == "restored" ? "The new version of Waffle didn't start, so the previous version was restored. You can download the update from Help › Check for Updates… and install it yourself." :
            code == "busy" ? "Another copy of Waffle was running, so the update was not installed. Quit every copy of Waffle and try again." :
            code == "not-installed" ? "Waffle couldn't replace its folder, so the update was not installed. You can download the update from Help › Check for Updates… and install it yourself." :
            null;

        /// While the install folder is intact: drop the new files and leave the folder for Recover. The
        /// worker's own copy of Waffle.exe is still running, so the folder itself goes at the next launch.
        void Abandon(string phase)
        {
            foreach (var name in new[] { "stage", "stage.ready", "failed" }) ClearVersion(In(name));
            TryPhase(phase);
        }

        // The worker's progress, for its failure paths.
        bool movedOut;
        int launched = -1, editorPid = -1;
        string editorStamp;
        string Exe => Path.Combine(Install, "Waffle.exe");

        void Reopen(string code, string phase)
        {
            Abandon(phase);
            try { system.Launch(Exe, new[] { FailedFlag, code }); } catch (Exception) { system.Report(FailureMessage(code)); }
        }

        int Unrestored(string where)
        {
            system.Report("The update failed, and Waffle couldn't restore the previous version. It is in " + where + ".");
            return 1;
        }

        /// The worker: args = WorkerFlag, update folder name, install folder. Returns the exit code.
        /// Any failure before the install moves reopens the installed version; after it, restores it.
        public static int Worker(IUpdateSystem system, IList<string> args)
        {
            if (args.Count != 3 || args[0] != WorkerFlag || !FolderName.IsMatch(args[1])) return 2;
            var install = Full(args[2]);
            var update = new PortableUpdate(install, Path.Combine(Path.GetDirectoryName(install), args[1]), system);
            if (!Exists(update.Folder) || !system.OwnedByCurrentUser(update.Folder)) return 2;
            try { return update.Run(); }
            catch (Exception e)
            {
                if (update.movedOut) return update.Restore();
                try
                {
                    // Reopen only once the editor has gone, so one copy of Waffle is left.
                    if (update.editorPid <= 0 || system.WaitForExit(update.editorPid, update.editorStamp, QuitTimeout))
                    {
                        update.Reopen("not-installed", "discarded");
                        return 1;
                    }
                }
                catch (Exception) { }
                system.Report("Waffle couldn't install the update (" + e.Message + ").");
                return 1;
            }
        }

        int Run()
        {
            Dictionary<string, object> journal = null;
            for (int i = 0; i < 20 && journal == null; i++) { journal = Read(); if (journal == null) system.Sleep(Poll); }
            if (journal == null || Text(journal, "phase") != "prepared" || !Exists(In("stage")) ||
                !(journal.TryGetValue("editor", out var e) && e is double editor))
            {
                system.Report("Waffle couldn't start installing the update. Open Waffle and try again.");
                return 2;
            }
            editorPid = (int)editor;
            editorStamp = Text(journal, "editorStamp");
            journal["worker"] = (double)system.CurrentProcess;
            journal["workerStamp"] = system.Stamp(system.CurrentProcess) ?? "";
            Write(journal);
            if (!system.WaitForExit(editorPid, editorStamp, QuitTimeout))
            {
                Abandon("discarded");
                system.Report("Waffle didn't quit, so the update was not installed. Quit Waffle and try again.");
                return 1;
            }
            if (system.Instances(Install, system.CurrentProcess) > 0) { Reopen("busy", "discarded"); return 1; }
            Phase("swapping");
            // The stage was private to this user: it takes the install's access control first, so every
            // account that could start Waffle still can.
            system.CopyAccess(Install, In("stage"), false);
            // Prove beforehand that nothing holds the new version, so the install path is empty only
            // between two back-to-back renames.
            if (!Retry(In("stage"), In("stage.ready"))) { Reopen("not-installed", "discarded"); return 1; }
            if (!Retry(Install, In("previous"))) { Reopen("not-installed", "discarded"); return 1; }
            movedOut = true;
            // One attempt: when something took hold of the new version after all, the old one goes straight back.
            if (!Once(In("stage.ready"), Install))
            {
                if (!Retry(In("previous"), Install)) return Unrestored(In("previous"));
                movedOut = false;
                Reopen("not-installed", "discarded");
                return 1;
            }
            // Now it inherits from the install's parent as the old version did; the copy above already gave it the same access.
            try { system.CopyAccess(In("previous"), Install, true); }
            catch (Exception x) when (x is IOException || x is UnauthorizedAccessException || x is InvalidOperationException) { }
            Phase("swapped");
            try { launched = system.Launch(Exe, new[] { ReadyFlag, Name }); } catch (Exception) { }
            if (launched > 0 && AwaitReady(launched)) { Commit(); return 0; }
            return Restore();
        }

        /// Puts the previous version back at the install path and reopens it. The new version waits in failed.
        int Restore()
        {
            try
            {
                if (launched > 0) system.Kill(launched);
                TryPhase("restoring");
                if (!Retry(In("previous"), In("previous.ready"))) return Unrestored(In("previous"));
                if (Exists(Install) && !Retry(Install, In("failed")))
                {
                    Once(In("previous.ready"), In("previous"));
                    return Unrestored(In("previous"));
                }
                if (!Retry(In("previous.ready"), Install)) return Unrestored(In("previous.ready"));
                Reopen("restored", "restored");
            }
            catch (Exception e) { system.Report("The update failed, and Waffle couldn't restore the previous version (" + e.Message + "). Look in " + Folder + "."); }
            return 1;
        }

        bool AwaitReady(int pid)
        {
            var stamp = system.Stamp(pid);
            var deadline = DateTime.UtcNow + ReadyTimeout;
            while (DateTime.UtcNow < deadline && stamp != null && system.Stamp(pid) == stamp)
            {
                try { if (File.Exists(ReadyPath) && File.ReadAllText(ReadyPath).Trim() == pid.ToString()) return system.Stamp(pid) == stamp; }
                catch (IOException) { }
                system.Sleep(Poll);
            }
            return false;
        }

        /// The new version is running: the previous one is no longer needed. Recover tidies the rest.
        void Commit()
        {
            TryPhase("committed");
            ClearVersion(In("previous"));
        }

        // ---------------------------------------------------------------- the new editor's side

        /// The new editor reports that its workbench started. Started with ReadyFlag (the worker waits for
        /// the ready file) or found by Recover after an interrupted swap (it commits itself).
        public sealed class Readiness
        {
            readonly PortableUpdate update;
            readonly IUpdateSystem system;
            bool reported;
            internal Readiness(PortableUpdate update, IUpdateSystem system) { this.update = update; this.system = system; }

            /// The page's updateReady message, from the main frame only.
            public static bool IsReport(string source, string text) => text == "{\"action\":\"updateReady\"}" && Policy.TrustedSource(source);

            public void Report()
            {
                if (reported) return;
                reported = true;
                var temporary = update.ReadyPath + ".tmp";
                try
                {
                    File.WriteAllText(temporary, system.CurrentProcess.ToString(), Encoding.ASCII);
                    File.Move(temporary, update.ReadyPath);
                }
                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { }
                var journal = update.Read();
                var phase = Text(journal, "phase");
                // A running worker decides; only an interrupted swap commits here.
                if (!Alive(system, journal, "worker") && (phase == "swapped" || phase == "swapping")) update.Commit();
            }

            /// After the worker exits, its folder (and its copy of Waffle.exe) can go.
            public void Tidy()
            {
                var journal = update.Read();
                if (journal != null && journal.TryGetValue("worker", out var w) && w is double pid)
                    system.WaitForExit((int)pid, Text(journal, "workerStamp"), TimeSpan.FromSeconds(30));
                Recover(update.Install, system);
            }
        }

        /// This user's update folder beside the install, or null.
        static PortableUpdate Own(string install, string folder, IUpdateSystem system)
        {
            if (!FolderName.IsMatch(Path.GetFileName(folder)) || !Exists(folder) ||
                (new DirectoryInfo(folder).Attributes & FileAttributes.ReparsePoint) != 0 || !system.OwnedByCurrentUser(folder)) return null;
            return new PortableUpdate(install, folder, system);
        }

        /// The readiness to report for a launch with ReadyFlag, or null when the name is not this install's swap.
        public static Readiness ForLaunch(string install, string name, IUpdateSystem system)
        {
            if (name == null || !FolderName.IsMatch(name)) return null;
            install = Full(install);
            var update = Own(install, Path.Combine(Path.GetDirectoryName(install), name), system);
            return update != null && Text(update.Read(), "phase") == "swapped" ? new Readiness(update, system) : null;
        }

        bool Mark(Dictionary<string, object> journal, string key)
        {
            journal[key] = true;
            try { Write(journal); return true; }
            catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { return false; }
        }

        /// Shown once for this folder, ever.
        void Tell(Dictionary<string, object> journal, string message)
        {
            if (!journal.ContainsKey("told") && Mark(journal, "told")) system.Report(message);
        }

        string Kept() =>
            "Waffle didn't delete “" + (Versions.Concat(new[] { "worker" }).Select(In).FirstOrDefault(Exists) ?? Folder) + "” because it holds files Waffle didn't install. " +
            "Move anything you want to keep, then delete “" + Folder + "”.";

        string Unfinished(Dictionary<string, object> journal)
        {
            var copy = Exists(In("previous")) ? In("previous") : In("previous.ready");
            return "An update of Waffle didn't finish. The previous version, Waffle " + (Text(journal, "from") ?? "") + ", is in “" + copy + "”. " +
                   "To go back to it, quit Waffle, move “" + Install + "” somewhere else, then move “" + copy + "” to “" + Install + "”.";
        }

        /// At launch: tidies this user's update folders that no editor or worker is using. A swap interrupted
        /// after the new version moved in returns a Readiness: this launch is the new version, and it commits
        /// once its workbench starts. A folder that may hold the only copy of a version is never cleared:
        /// the user is told once where that copy is.
        public static Readiness Recover(string install, IUpdateSystem system)
        {
            install = Full(install);
            Readiness pending = null;
            IEnumerable<string> folders;
            try { folders = Directory.EnumerateDirectories(Path.GetDirectoryName(install), Prefix + "*").ToList(); }
            catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { return null; }
            foreach (var folder in folders)
            {
                var update = Own(install, folder, system);
                var journal = update?.Read();
                // Nothing runs from a missing install: docs/upgrading.md "Rolling back" gives the manual step.
                if (journal == null || InUse(system, journal) || !Exists(install)) continue;
                var phase = Text(journal, "phase");
                bool previous = Exists(update.In("previous")), back = Exists(update.In("previous.ready")),
                     loose = new[] { "stage", "stage.ready", "failed" }.Any(x => Exists(update.In(x)));
                if (phase == "committed" || !previous && !back)
                {
                    // The installed copy is the only version needed: each other copy goes, down to its own file list.
                    if (update.Discard() == Left.Foreign) update.Tell(journal, update.Kept());
                }
                else if ((phase == "swapping" || phase == "swapped") && previous && !back && !loose)
                {
                    // The new version moved in and the worker stopped. A launch before this one never got as far as ready.
                    if (journal.ContainsKey("relaunched")) update.Tell(journal, update.Unfinished(journal));
                    else update.Mark(journal, "relaunched");
                    pending = new Readiness(update, system);
                }
                // A restore that stopped part-way: the new version is installed and the previous one is only here.
                else update.Tell(journal, update.Unfinished(journal));
            }
            return pending;
        }
    }

    // ------------------------------------------------------------------ the bridge actions

    /// What the window provides for installing an update. Null on Host.UpdateUi: no install capability.
    public interface IUpdateUi
    {
        string InstallFolder { get; }
        bool Packaged { get; }
        IUpdateSystem System { get; }
        /// The native question, with the version the page showed: Save All and Restart, or Cancel (the default).
        void ConfirmRestart(string version, Action<bool> done);
        /// Saves every window's changes; done(true) when all of them are saved.
        void SaveAll(Action<bool> done);
        /// Quits every window once the worker has started; false when a window's close prompt cancelled it.
        bool Quit();
    }

    public sealed partial class Host
    {
        public IUpdateUi UpdateUi;
        // Set from the click until the install is cancelled or fails, or a close prompt stops the quit.
        internal static int installingUpdate;

        static Dictionary<string, object> Outcome(string outcome, string reason = null)
        {
            var result = new Dictionary<string, object> { ["outcome"] = outcome };
            if (reason != null) result["reason"] = reason;
            return result;
        }

        string UpdateUnavailable()
        {
            if (UpdateUi == null) return "This copy of Waffle can't install updates.";
            try { UpdateTrust.PublicKey(System.IO.Path.Combine(UpdateUi.InstallFolder, "app")); }
            catch (HostError e) { return e.Message; }
            return PortableUpdate.Unavailable(UpdateUi.InstallFolder, UpdateUi.Packaged);
        }

        static byte[] Base64(Dictionary<string, object> request, string key, long cap)
        {
            var text = Str(request, key);
            if (text == null || text.Length > (cap + 2) / 3 * 4) throw new HostError("The update request is not valid.");
            try { return Convert.FromBase64String(text); }
            catch (FormatException) { throw new HostError("The update request is not valid."); }
        }

        /// SaveAll: the page's own Save for closing, without the close prompt. done(true) once saved and clean.
        Action<bool> savedForUpdate;
        public void SaveForUpdate(Action<bool> done)
        {
            if (!Dirty || editorFailed) { done(true); return; }
            if (!ready || editorDirty || foreignImportId != null || closeAfterSave != null || savedForUpdate != null) { done(false); return; }
            savedForUpdate = done;
            Command("save-for-close");
        }

        void UpdateAction(int id, string action, Dictionary<string, object> request)
        {
            var u = UpdateUi;
            if (action == "readUpdateFile")
            {
                if (u == null) throw new HostError("This copy of Waffle can't check for updates.");
                var generation = pageGeneration;
                request.TryGetValue("limit", out var limit);
                ui.Background(() =>
                {
                    object file = null;
                    string failure = null;
                    try { file = UpdateTrust.ReadFile(System.IO.Path.Combine(u.InstallFolder, "app"), Str(request, "url"), limit); }
                    catch (Exception e) { failure = e is HostError ? e.Message : "The release file could not be downloaded."; }
                    ui.Main(() => { if (generation == pageGeneration) Reply(id, file, failure); });
                });
                return;
            }
            if (action == "updateCapability")
            {
                ui.Background(() =>
                {
                    var why = UpdateUnavailable();
                    // asset: the one download for the offered version that this host installs.
                    ui.Main(() => Reply(id, new Dictionary<string, object> { ["canInstall"] = why == null, ["platform"] = "windows", ["reason"] = why,
                        ["asset"] = UpdateTrust.PackageName(Str(request, "version")) }));
                });
                return;
            }
            if (u == null) throw new HostError("This copy of Waffle can't install updates.");
            if (Interlocked.CompareExchange(ref installingUpdate, 1, 0) != 0) throw new HostError("Waffle is already installing an update.");
            var page = pageGeneration;
            void Finish(object value, string error = null) { installingUpdate = 0; if (page == pageGeneration) Reply(id, value, error); }
            ui.Background(() =>
            {
                PortableUpdate staged;
                UpdateOffer offer;
                try
                {
                    var app = System.IO.Path.Combine(u.InstallFolder, "app");
                    var installed = UpdateTrust.InstalledVersion(app);
                    offer = UpdateTrust.Verify(Base64(request, "manifest", UpdateTrust.MaxManifest), Str(request, "signature"), UpdateTrust.PublicKey(app), installed);
                    var data = Base64(request, "data", UpdateTrust.MaxAsset);
                    UpdateTrust.CheckPackage(offer, data);
                    var unavailable = PortableUpdate.Unavailable(u.InstallFolder, u.Packaged);
                    if (unavailable != null) { ui.Main(() => Finish(Outcome("download", unavailable))); return; }
                    staged = PortableUpdate.Prepare(u.InstallFolder, offer, data, installed, u.System);
                }
                catch (Exception e) { ui.Main(() => Finish(null, Message(e))); return; }
                ui.Main(() => u.ConfirmRestart(offer.Version, approved =>
                {
                    if (!approved) { staged.Discard(); Finish(Outcome("cancelled")); return; }
                    u.SaveAll(saved =>
                    {
                        if (!saved) { staged.Discard(); Finish(Outcome("cancelled")); return; }
                        if (u.System.Instances(u.InstallFolder, u.System.CurrentProcess) > 0)
                        { staged.Discard(); Finish(null, "Another copy of Waffle is running from this folder. Quit it, then install the update."); return; }
                        ui.Background(() =>
                        {
                            int worker;
                            try { worker = staged.HandOff(); }
                            catch (Exception e) { staged.Discard(); ui.Main(() => Finish(null, Message(e))); return; }
                            ui.Main(() =>
                            {
                                if (page == pageGeneration) Reply(id, Outcome("restarting"));
                                if (u.Quit()) return;
                                // A close prompt was cancelled: the worker is still waiting for this editor to quit.
                                u.System.Kill(worker);
                                staged.Discard();
                                installingUpdate = 0;
                                u.System.Report("Waffle didn't quit, so the update was not installed.");
                            });
                        });
                    });
                }));
            });
        }
    }
}
