// In-app updates for the portable Windows install (docs/upgrading.md, "Checking for updates").
// app/shell/workbench/update-check.js owns the flow and asks only after the user clicks Install Update.
// The host trusts nothing the page says about the package: it verifies the release manifest's Ed25519
// signature with the key in the installed update-check.js, checks the version and this platform's asset,
// and checks the downloaded bytes it holds in memory against the signed size and SHA-256.
//
// Layout beside the install folder, all in one private folder <parent>\.waffle-update-<id>:
//   journal.json   phase: prepared -> swapped -> committed | restored
//   stage\         the new version, extracted from the verified zip
//   previous\      the old version once swapped; deleted only after the new editor reports ready
//   worker\        a copy of this Waffle.exe that swaps after every window has quit
//   ready          the new editor's process id, written once its page has started
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Numerics;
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

        /// True only for a valid signature of message by publicKey (32 bytes).
        public static bool Verify(byte[] message, byte[] signature, byte[] publicKey)
        {
            if (message == null || signature == null || signature.Length != 64 || publicKey == null || publicKey.Length != 32) return false;
            var A = Decode(publicKey, 0); var R = Decode(signature, 0); var S = Le(signature, 32, 32);
            if (A == null || R == null || S >= L) return false;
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

    /// The host's own checks before anything is installed (native/linux/self_update.py makes the same ones).
    public static class UpdateTrust
    {
        const string KeyFile = "shell/workbench/update-check.js";
        static readonly Regex KeyLine = new Regex("^  const PUBLIC_KEY = \"([0-9a-f]{64})\";\r?$", RegexOptions.Multiline);
        static readonly Regex VersionText = new Regex(@"\A(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\z");
        static readonly Regex Hex64 = new Regex(@"\A[0-9a-f]{64}\z");
        internal const int MaxManifest = 512 * 1024;
        internal const long MaxAsset = 2000000000;

        /// The pinned release key: PUBLIC_KEY in the installed update-check.js, the one value the page also checks.
        public static byte[] PublicKey(string appFolder)
        {
            string text;
            try { text = File.ReadAllText(Path.Combine(appFolder, KeyFile.Replace('/', Path.DirectorySeparatorChar)), Encoding.UTF8); }
            catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { text = ""; }
            var match = KeyLine.Match(text);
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

        /// The package name each platform's host installs (scripts/release-manifest.py lists both).
        public static string AssetName(string platform, string version) =>
            platform == "windows" ? "Waffle-" + version + "-windows.zip" : platform == "linux" ? "waffle-eda_" + version + "_all.deb" : null;

        static HostError Unusable() => new HostError("The release manifest is not usable, so nothing was installed.");

        /// The signed offer for this platform, or HostError: a bad or missing signature, another key,
        /// an unusable manifest, the same or an older version, or no package for this platform.
        public static UpdateOffer Verify(byte[] manifest, string signature, byte[] publicKey, string installed, string platform)
        {
            byte[] sig = null;
            try { if (signature != null && signature.Trim().Length <= 128) sig = Convert.FromBase64String(signature.Trim()); }
            catch (FormatException) { }
            if (manifest == null || manifest.Length > MaxManifest || sig == null || !Ed25519.Verify(manifest, sig, publicKey))
                throw new HostError("The release manifest's signature is not valid, so nothing was installed.");
            Dictionary<string, object> m;
            try { m = Json.Parse(new UTF8Encoding(false, true).GetString(manifest)) as Dictionary<string, object>; }
            catch (Exception e) when (e is JsonException || e is ArgumentException) { throw Unusable(); }
            if (m == null || !(m.TryGetValue("format", out var f) && f as string == "atrium-release") ||
                !(m.TryGetValue("version", out var v) && v is double n && n == 1)) throw Unusable();
            var app = m.TryGetValue("app", out var a) ? a as string : null;
            var offered = Parts(app); var current = Parts(installed);
            if (offered == null || current == null || !(m.TryGetValue("assets", out var list) && list is List<object> assets) || assets.Count > 50) throw Unusable();
            var order = Compare(offered, current);
            if (order == 0) throw new HostError("Waffle " + app + " is already installed.");
            if (order < 0) throw new HostError("Waffle " + app + " is older than this Waffle (" + installed + "), so it was not installed.");
            var name = AssetName(platform, app);
            var matches = assets.OfType<Dictionary<string, object>>().Where(x => x.TryGetValue("name", out var nm) && nm as string == name).ToList();
            var asset = matches.Count == 1 ? matches[0] : null;
            if (asset == null || !(asset.TryGetValue("platform", out var p) && p as string == platform))
                throw new HostError("The signed release has no " + platform + " package for Waffle " + app + ".");
            var sha = asset.TryGetValue("sha256", out var h) ? h as string : null;
            if (sha == null || !Hex64.IsMatch(sha) || !(asset.TryGetValue("size", out var s) && s is double size) ||
                size < 1 || size > MaxAsset || size != Math.Floor(size)) throw Unusable();
            return new UpdateOffer { Version = app, Name = name, Sha256 = sha, Size = (long)size };
        }

        /// The downloaded package must be exactly the signed one.
        public static void CheckPackage(UpdateOffer offer, byte[] data)
        {
            if (data == null || data.LongLength != offer.Size) throw new HostError("The downloaded update has the wrong size, so nothing was installed.");
            using (var sha = SHA256.Create())
                if (HexOf(sha.ComputeHash(data)) != offer.Sha256) throw new HostError("The downloaded update does not match the signed checksum, so nothing was installed.");
        }
    }

    /// Processes, as the update worker needs them. WinUpdateSystem on Windows; the tests supply their own.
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
    }

    public sealed class PortableUpdate
    {
        public const string WorkerFlag = "--waffle-update-worker", ReadyFlag = "--waffle-update-ready", FailedFlag = "--waffle-update-failed";
        const string Prefix = ".waffle-update-";
        static readonly Regex FolderName = new Regex(@"\A\.waffle-update-[0-9a-f]{16}\z");
        // Top-level names in the portable zip (native/windows/Waffle.Windows.csproj WafflePackage). The
        // swap moves the whole folder, so a folder holding anything else is never replaced.
        static readonly string[] Shipped = { "Waffle.exe", "Waffle.exe.config", "Microsoft.Web.WebView2.Core.dll", "runtimes", "app",
            "native", "mcp", "bridge.js", "window-caption.js", "LICENSE", "THIRD_PARTY_NOTICES.md", "Register-WaffleDocumentTypes.ps1" };
        static readonly string[] WorkerFiles = { "Waffle.exe", "Waffle.exe.config", "Microsoft.Web.WebView2.Core.dll" };
        static readonly Regex Reserved = new Regex(@"\A(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(\..*)?\z", RegexOptions.IgnoreCase);
        internal const long MaxExtracted = 1L << 30;
        internal const int MaxEntries = 20000;
        // Worker timing; the tests shorten these.
        internal static TimeSpan QuitTimeout = TimeSpan.FromSeconds(120), ReadyTimeout = TimeSpan.FromSeconds(120),
            RenameTimeout = TimeSpan.FromSeconds(15), Poll = TimeSpan.FromMilliseconds(100);

        public readonly string Install, Folder;
        PortableUpdate(string install, string folder) { Install = install; Folder = folder; }
        string Stage => Path.Combine(Folder, "stage");
        string Previous => Path.Combine(Folder, "previous");
        string ReadyPath => Path.Combine(Folder, "ready");
        string JournalPath => Path.Combine(Folder, "journal.json");
        public string Name => Path.GetFileName(Folder);

        static StringComparison PathCase => Path.DirectorySeparatorChar == '\\' ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        static string Full(string path) => Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
        static bool SamePath(string a, string b) => string.Equals(Full(a), Full(b), PathCase);

        // ---------------------------------------------------------------- can this install be replaced?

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
                var extra = info.EnumerateFileSystemInfos().Select(x => x.Name).FirstOrDefault(n => !Shipped.Contains(n, StringComparer.OrdinalIgnoreCase));
                if (extra != null) return "The Waffle folder also holds “" + extra + "”, so Waffle can't replace it. Download the update and install it yourself.";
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

        /// Extracts the verified zip beside the install. Throws HostError for an unsafe or incomplete package.
        public static PortableUpdate Prepare(string install, UpdateOffer offer, byte[] zip, string fromVersion)
        {
            install = Full(install);
            var folder = Path.Combine(Path.GetDirectoryName(install), Prefix + Id());
            Directory.CreateDirectory(folder);
            var update = new PortableUpdate(install, folder);
            try
            {
                Extract(zip, update.Stage, offer.Version);
                var shipped = new HashSet<string>(Shipped.Concat(Directory.EnumerateFileSystemEntries(update.Stage).Select(Path.GetFileName)), StringComparer.OrdinalIgnoreCase);
                var extra = Directory.EnumerateFileSystemEntries(install).Select(Path.GetFileName).FirstOrDefault(n => !shipped.Contains(n));
                if (extra != null) throw new HostError("The Waffle folder also holds “" + extra + "”, so Waffle can't replace it. Download the update and install it yourself.");
                update.Write(new Dictionary<string, object> { ["install"] = install, ["app"] = offer.Version, ["from"] = fromVersion, ["phase"] = "prepared" });
                return update;
            }
            catch (Exception) { update.Discard(); throw; }
        }

        static HostError Unsafe(string why) => new HostError("The update package is not safe to install (" + why + "), so nothing was installed.");

        /// Every entry stays inside stage: no absolute or drive paths, no "..", no links or reparse points,
        /// no alternate data streams or device names, no duplicates, and at most MaxExtracted bytes.
        internal static void Extract(byte[] zip, string stage, string version)
        {
            var root = Full(stage) + Path.DirectorySeparatorChar;
            Directory.CreateDirectory(stage);
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            long total = 0;
            ZipArchive archive;
            try { archive = new ZipArchive(new MemoryStream(zip, false), ZipArchiveMode.Read); }
            catch (InvalidDataException) { throw Unsafe("not a zip archive"); }
            using (archive)
            {
                if (archive.Entries.Count > MaxEntries) throw Unsafe("too many files");
                foreach (var entry in archive.Entries)
                {
                    var name = entry.FullName.Replace('\\', '/');
                    bool directory = name.EndsWith("/", StringComparison.Ordinal);
                    var relative = directory ? name.Substring(0, name.Length - 1) : name;
                    var segments = relative.Split('/');
                    if (relative.Length == 0 || relative.Length > 400 || segments.Any(s => s.Length == 0 || s == "." || s == ".." ||
                        s.EndsWith(".", StringComparison.Ordinal) || s.EndsWith(" ", StringComparison.Ordinal) || Reserved.IsMatch(s) ||
                        s.Any(c => c < 0x20 || "<>:\"|?*".IndexOf(c) >= 0)))
                        throw Unsafe("the path " + entry.FullName);
                    int unixType = (entry.ExternalAttributes >> 16) & 0xF000;
                    if (unixType == 0xA000 || (entry.ExternalAttributes & (int)FileAttributes.ReparsePoint) != 0) throw Unsafe("a link at " + relative);
                    if (!seen.Add(relative)) throw Unsafe("a duplicate " + relative);
                    var path = Path.GetFullPath(Path.Combine(stage, relative.Replace('/', Path.DirectorySeparatorChar)));
                    if (!path.StartsWith(root, PathCase)) throw Unsafe("the path " + entry.FullName);
                    if (directory) { Directory.CreateDirectory(path); continue; }
                    if ((total += entry.Length) > MaxExtracted) throw Unsafe("too large");
                    Directory.CreateDirectory(Path.GetDirectoryName(path));
                    using (var input = entry.Open())
                    using (var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write))
                    {
                        var buffer = new byte[81920];
                        long written = 0;
                        for (int read; (read = input.Read(buffer, 0, buffer.Length)) > 0;)
                        {
                            if ((written += read) > entry.Length) throw Unsafe("a file larger than listed");
                            output.Write(buffer, 0, read);
                        }
                        if (written != entry.Length) throw Unsafe("a truncated file");
                    }
                }
            }
            string versionFile = Path.Combine(stage, "app", "VERSION");
            if (!File.Exists(Path.Combine(stage, "Waffle.exe")) || !File.Exists(Path.Combine(stage, "bridge.js")) ||
                !File.Exists(Path.Combine(stage, "app", "index.html")) || !File.Exists(versionFile) ||
                File.ReadAllText(versionFile, Encoding.ASCII).Trim() != version)
                throw Unsafe("not Waffle " + version + " for Windows");
        }

        /// Deletes the whole folder: only before the hand-off, or once nothing in it is needed.
        public void Discard()
        {
            try { if (Directory.Exists(Folder)) Directory.Delete(Folder, true); } catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { }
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

        static string Text(Dictionary<string, object> journal, string key) => journal != null && journal.TryGetValue(key, out var v) ? v as string : null;

        static bool Alive(IUpdateSystem system, Dictionary<string, object> journal, string role) =>
            journal != null && journal.TryGetValue(role, out var p) && p is double pid && Text(journal, role + "Stamp") is string stamp &&
            stamp.Length > 0 && system.Stamp((int)pid) == stamp;

        /// The editor handing off or the worker still owns this folder.
        static bool InUse(IUpdateSystem system, Dictionary<string, object> journal) => Alive(system, journal, "editor") || Alive(system, journal, "worker");

        // ---------------------------------------------------------------- hand-off: the editor starts the worker, then quits

        /// Copies the running Waffle.exe beside the stage and starts it as the worker. The caller then quits.
        public void HandOff(IUpdateSystem system)
        {
            var worker = Path.Combine(Folder, "worker");
            Directory.CreateDirectory(worker);
            foreach (var file in WorkerFiles)
                if (File.Exists(Path.Combine(Install, file))) File.Copy(Path.Combine(Install, file), Path.Combine(worker, file));
            var journal = Read() ?? throw new HostError("The update journal is missing.");
            journal["editor"] = (double)system.CurrentProcess;
            journal["editorStamp"] = system.Stamp(system.CurrentProcess) ?? "";
            Write(journal);
            system.Launch(Path.Combine(worker, "Waffle.exe"), new[] { WorkerFlag, Name, Install });
        }

        static bool Retry(IUpdateSystem system, Action move)
        {
            var deadline = DateTime.UtcNow + RenameTimeout;
            for (;;)
            {
                // WebView2 and antivirus scanners can hold a file in the old folder briefly after Waffle quits.
                try { move(); return true; }
                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException)
                {
                    if (DateTime.UtcNow >= deadline) return false;
                    system.Sleep(TimeSpan.FromMilliseconds(250));
                }
            }
        }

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
            foreach (var name in new[] { "stage", "failed" })
                try { if (Directory.Exists(Path.Combine(Folder, name))) Directory.Delete(Path.Combine(Folder, name), true); }
                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { }
            try { Phase(phase); } catch (Exception e) when (e is IOException || e is UnauthorizedAccessException || e is HostError) { }
        }

        /// The worker: args = WorkerFlag, update folder name, install folder. Returns the exit code.
        public static int Worker(IUpdateSystem system, IList<string> args)
        {
            if (args.Count != 3 || args[0] != WorkerFlag || !FolderName.IsMatch(args[1])) return 2;
            var install = Full(args[2]);
            var update = new PortableUpdate(install, Path.Combine(Path.GetDirectoryName(install), args[1]));
            Dictionary<string, object> journal = null;
            for (int i = 0; i < 20 && journal == null; i++) { journal = update.Read(); if (journal == null) system.Sleep(Poll); }
            if (journal == null || Text(journal, "phase") != "prepared" || !Directory.Exists(update.Stage) ||
                !(journal.TryGetValue("editor", out var e) && e is double editor)) return 2;
            journal["worker"] = (double)system.CurrentProcess;
            journal["workerStamp"] = system.Stamp(system.CurrentProcess) ?? "";
            update.Write(journal);
            var exe = Path.Combine(install, "Waffle.exe");
            if (!system.WaitForExit((int)editor, Text(journal, "editorStamp"), QuitTimeout))
            {
                update.Abandon("discarded");
                system.Report("Waffle didn't quit, so the update was not installed. Quit Waffle and try again.");
                return 1;
            }
            void Reopen(string code, string phase)
            {
                update.Abandon(phase);
                try { system.Launch(exe, new[] { FailedFlag, code }); } catch (Exception) { system.Report(FailureMessage(code)); }
            }
            if (system.Instances(install, system.CurrentProcess) > 0) { Reopen("busy", "discarded"); return 1; }
            update.Phase("swapping");
            if (!Retry(system, () => Directory.Move(install, update.Previous))) { Reopen("not-installed", "discarded"); return 1; }
            if (!Retry(system, () => Directory.Move(update.Stage, install)))
            {
                if (!Retry(system, () => Directory.Move(update.Previous, install)))
                {
                    system.Report("Waffle couldn't finish the update. The previous version is in " + update.Previous + ".");
                    return 1;
                }
                Reopen("not-installed", "discarded");
                return 1;
            }
            update.Phase("swapped");
            int launched = -1;
            try { launched = system.Launch(exe, new[] { ReadyFlag, update.Name }); } catch (Exception) { }
            if (launched > 0 && update.AwaitReady(system, launched))
            {
                update.Commit();
                return 0;
            }
            if (launched > 0) system.Kill(launched);
            update.Phase("restoring");
            var failed = Path.Combine(update.Folder, "failed");
            if (!Retry(system, () => Directory.Move(install, failed)) || !Retry(system, () => Directory.Move(update.Previous, install)))
            {
                system.Report("The new version of Waffle didn't start, and Waffle couldn't restore the previous version. It is in " + update.Previous + ".");
                return 1;
            }
            Reopen("restored", "restored");
            return 1;
        }

        bool AwaitReady(IUpdateSystem system, int pid)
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

        /// The new version is running: the previous one is no longer needed.
        void Commit()
        {
            Phase("committed");
            try { Directory.Delete(Previous, true); } catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { }
        }

        // ---------------------------------------------------------------- the new editor's side

        /// The new editor reports that its page started. Started with ReadyFlag (the worker waits for the
        /// ready file) or found by Recover after an interrupted swap (it commits itself).
        public sealed class Readiness
        {
            readonly PortableUpdate update;
            readonly IUpdateSystem system;
            bool reported;
            internal Readiness(PortableUpdate update, IUpdateSystem system) { this.update = update; this.system = system; }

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

        /// The readiness to report for a launch with ReadyFlag, or null when the name is not this install's swap.
        public static Readiness ForLaunch(string install, string name, IUpdateSystem system)
        {
            if (name == null || !FolderName.IsMatch(name)) return null;
            install = Full(install);
            var update = new PortableUpdate(install, Path.Combine(Path.GetDirectoryName(install), name));
            return Text(update.Read(), "phase") == "swapped" ? new Readiness(update, system) : null;
        }

        /// At launch: tidies update folders no worker is using. A swap interrupted after the new version
        /// moved in returns a Readiness: this launch is the new version, and it commits once its page starts.
        public static Readiness Recover(string install, IUpdateSystem system)
        {
            install = Full(install);
            Readiness pending = null;
            string parent = Path.GetDirectoryName(install);
            IEnumerable<string> folders;
            try { folders = Directory.EnumerateDirectories(parent, Prefix + "*").ToList(); }
            catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { return null; }
            foreach (var folder in folders)
            {
                if (!FolderName.IsMatch(Path.GetFileName(folder))) continue;
                var update = new PortableUpdate(install, folder);
                var journal = update.Read();
                if (journal == null || InUse(system, journal)) continue;
                bool previous = Directory.Exists(update.Previous), stage = Directory.Exists(update.Stage);
                switch (Text(journal, "phase"))
                {
                    // Before the swap the folder never holds the previous version.
                    case "prepared": case "discarded": case "restored":
                        if (!previous) update.Discard();
                        break;
                    case "committed":
                        update.Discard();
                        break;
                    // The worker stopped after the new version moved in: this launch is the new version.
                    case "swapping": case "swapped":
                        if (previous && !stage && Directory.Exists(install)) pending = new Readiness(update, system);
                        break;
                    case "restoring":
                        if (!previous && Directory.Exists(install)) update.Discard();
                        break;
                }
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
        /// The native question, with the version the page showed: Save All and Restart, or Cancel.
        void ConfirmRestart(string version, Action<bool> done);
        /// Saves every window's changes; done(true) when all of them are saved.
        void SaveAll(Action<bool> done);
        /// Quits every window once the worker has started.
        void Quit();
    }

    public sealed partial class Host
    {
        public IUpdateUi UpdateUi;
        static int installingUpdate;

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
            if (!ready || foreignImportId != null || closeAfterSave != null || savedForUpdate != null) { done(false); return; }
            savedForUpdate = done;
            Command("save-for-close");
        }

        void UpdateAction(int id, string action, Dictionary<string, object> request)
        {
            if (action == "updateCapability")
            {
                var why = UpdateUnavailable();
                Reply(id, new Dictionary<string, object> { ["canInstall"] = why == null, ["platform"] = "windows", ["reason"] = why });
                return;
            }
            var u = UpdateUi ?? throw new HostError("This copy of Waffle can't install updates.");
            var app = System.IO.Path.Combine(u.InstallFolder, "app");
            var installed = UpdateTrust.InstalledVersion(app);
            var offer = UpdateTrust.Verify(Base64(request, "manifest", UpdateTrust.MaxManifest), Str(request, "signature"),
                                           UpdateTrust.PublicKey(app), installed, "windows");
            var data = Base64(request, "data", UpdateTrust.MaxAsset);
            UpdateTrust.CheckPackage(offer, data);
            var unavailable = PortableUpdate.Unavailable(u.InstallFolder, u.Packaged);
            if (unavailable != null) { Reply(id, Outcome("download", unavailable)); return; }
            if (Interlocked.CompareExchange(ref installingUpdate, 1, 0) != 0) throw new HostError("Waffle is already installing an update.");
            var page = pageGeneration;
            void Finish(object value, string error = null) { installingUpdate = 0; if (page == pageGeneration) Reply(id, value, error); }
            ui.Background(() =>
            {
                PortableUpdate staged;
                try { staged = PortableUpdate.Prepare(u.InstallFolder, offer, data, installed); }
                catch (Exception e) { ui.Main(() => Finish(null, Message(e))); return; }
                ui.Main(() => u.ConfirmRestart(offer.Version, approved =>
                {
                    if (!approved) { staged.Discard(); Finish(Outcome("cancelled")); return; }
                    u.SaveAll(saved =>
                    {
                        if (!saved) { staged.Discard(); Finish(Outcome("cancelled")); return; }
                        if (u.System.Instances(u.InstallFolder, u.System.CurrentProcess) > 0)
                        { staged.Discard(); Finish(null, "Another copy of Waffle is running from this folder. Quit it, then install the update."); return; }
                        try { staged.HandOff(u.System); }
                        catch (Exception e) { staged.Discard(); Finish(null, Message(e)); return; }
                        Finish(Outcome("restarting"));
                        u.Quit();
                    });
                }));
            });
        }
    }
}
