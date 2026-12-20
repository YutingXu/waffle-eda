// Installing an update in place (src/Core/SelfUpdate.cs): the host's own signature, version, platform,
// size and checksum checks, safe extraction, the bridge actions with Save All, and the worker's swap,
// readiness, restore and recovery. Processes are simulated; the folders and renames are real.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;

namespace Waffle.Windows.Tests
{
    sealed class FakeUpdateSystem : IUpdateSystem
    {
        public int CurrentProcess { get; set; } = 100;
        public readonly Dictionary<int, string> Running = new Dictionary<int, string> { [100] = "editor" };
        public readonly List<(string program, IList<string> args)> Launched = new List<(string, IList<string>)>();
        public readonly List<string> Reports = new List<string>();
        public int OtherInstances;
        /// Processes that never exit; folders another user created.
        public readonly HashSet<int> Stuck = new HashSet<int>();
        public readonly HashSet<string> NotOwned = new HashSet<string>();
        public readonly List<string> PrivateFolders = new List<string>();
        /// Folders something holds a file in, as Windows refuses to rename them (a scanner, a sync client).
        public readonly HashSet<string> Held = new HashSet<string>();
        /// Called by Instances and Stamp: the test's way to fail at a chosen moment.
        public Action<string> Fault = where => { };
        /// What a launched editor does: the test's stand-in for the new version starting.
        public Func<string, IList<string>, int, bool> OnLaunch = (program, args, pid) => true;
        /// A launched worker takes its folder, as the real one does first (its id in the journal).
        public bool WorkerStarts = true;
        /// Renames, access copies and stops, in order.
        public readonly List<string> Calls = new List<string>();
        public Action<string, string> BeforeMove = (from, to) => { };
        int next = 1000;
        public string Stamp(int pid) { Fault("stamp"); return Running.TryGetValue(pid, out var s) ? s : null; }
        public bool WaitForExit(int pid, string stamp, TimeSpan timeout) { if (Stuck.Contains(pid)) return false; Running.Remove(pid); return true; }
        public int Launch(string program, IList<string> arguments)
        {
            int pid = ++next;
            Launched.Add((program, arguments));
            Running[pid] = "started-" + pid;
            if (arguments[0] == PortableUpdate.WorkerFlag && WorkerStarts)
            {
                var journal = Path.Combine(Path.GetDirectoryName(arguments[2]), arguments[1], "journal.json");
                var j = (Dictionary<string, object>)Json.Parse(File.ReadAllText(journal));
                j["worker"] = (double)pid; j["workerStamp"] = Running[pid];
                File.WriteAllText(journal, Json.Write(j));
            }
            if (!OnLaunch(program, arguments, pid)) Running.Remove(pid);
            return pid;
        }
        public void Kill(int pid) { Calls.Add("kill " + pid); Running.Remove(pid); }
        public int Instances(string folder, int except) { Fault("instances"); return OtherInstances; }
        public void Sleep(TimeSpan time) => System.Threading.Thread.Sleep(2);
        public void Report(string message) => Reports.Add(message);
        public void CreatePrivateFolder(string path)
        {
            if (Directory.Exists(path)) throw new IOException("exists");
            Directory.CreateDirectory(path);
            PrivateFolders.Add(path);
        }
        public bool OwnedByCurrentUser(string path) => !NotOwned.Contains(Path.GetFileName(path));
        public void Move(string from, string to)
        {
            BeforeMove(from, to);
            Calls.Add("move " + Path.GetFileName(from) + " " + Path.GetFileName(to));
            if (Held.Contains(Path.GetFileName(from))) throw new IOException("The process cannot access the file because it is being used by another process.");
            Directory.Move(from, to);
        }
        public void CopyAccess(string from, string to, bool inherit) => Calls.Add("access " + Path.GetFileName(from) + " " + Path.GetFileName(to) + (inherit ? " inherit" : " own"));
    }

    sealed class FakeUpdateUi : IUpdateUi
    {
        public string InstallFolder { get; set; }
        public bool Packaged { get; set; }
        public IUpdateSystem System { get; set; } = new FakeUpdateSystem();
        public bool Approve = true, Saved = true;
        public string Asked;
        public int Quits;
        public bool QuitAllowed = true;
        public Action<Action<bool>> Save;
        public void ConfirmRestart(string version, Action<bool> done) { Asked = version; done(Approve); }
        public void SaveAll(Action<bool> done) { if (Save != null) Save(done); else done(Saved); }
        public bool Quit() { Quits++; return QuitAllowed; }
    }

    static partial class Program
    {
        static byte[] Unhex(string s) => UpdateTrust.Hex(s);

        // A test-only RFC 8032 signer over the host's own point arithmetic. The host only verifies.
        static byte[] PublicOf(byte[] seed) => Ed25519.Encode(Ed25519.Times(Ed25519.Base, Scalar(seed)));
        static BigInteger Scalar(byte[] seed)
        {
            using (var sha = SHA512.Create())
            {
                var h = sha.ComputeHash(seed);
                var a = h.Take(32).ToArray(); a[0] &= 248; a[31] &= 127; a[31] |= 64;
                return Ed25519.Le(a, 0, 32);
            }
        }
        static byte[] Sign(byte[] seed, byte[] message)
        {
            using (var sha = SHA512.Create())
            {
                var prefix = sha.ComputeHash(seed).Skip(32).ToArray();
                var s = Scalar(seed);
                var A = PublicOf(seed);
                var r = Ed25519.Hash(prefix, message);
                var R = Ed25519.Encode(Ed25519.Times(Ed25519.Base, r));
                var S = (r + Ed25519.Hash(R, A, message) * s) % Ed25519.L;
                var tail = new byte[32];
                var raw = S.ToByteArray();
                Array.Copy(raw, tail, Math.Min(32, raw.Length));
                return R.Concat(tail).ToArray();
            }
        }

        // RFC 8032 section 7.1 tests 1 and 2: the secret keys are published test values.
        static readonly byte[] ReleaseSeed = Unhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
        static readonly byte[] OtherSeed = Unhex("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb");

        static byte[] Zip(params (string name, byte[] data, int attributes)[] entries)
        {
            var output = new MemoryStream();
            using (var zip = new ZipArchive(output, ZipArchiveMode.Create, true))
                foreach (var (name, data, attributes) in entries)
                {
                    var entry = zip.CreateEntry(name);
                    entry.ExternalAttributes = attributes;
                    using (var s = entry.Open()) s.Write(data, 0, data.Length);
                }
            return output.ToArray();
        }

        static (string, byte[], int) Entry(string name, string text) => (name, Encoding.UTF8.GetBytes(text), 0);

        static (string, byte[], int) FileList(IEnumerable<string> names) =>
            Entry(PortableUpdate.FileList, string.Concat(names.OrderBy(x => x, StringComparer.Ordinal).Select(x => x + "\n")));

        /// The portable zip, with its file list naming every file (scripts/package_payload.py inventory).
        static byte[] WindowsPackage(string version, params (string, byte[], int)[] extra)
        {
            var entries = new[] {
                Entry("Waffle.exe", "new exe " + version), Entry("bridge.js", "bridge"), Entry("app/index.html", "<!doctype html>"),
                Entry("app/VERSION", version + "\n"), Entry("app/shell/workbench/update-check.js", "new"), Entry("runtimes/win-x64/native/WebView2Loader.dll", "loader")
            }.Concat(extra).ToArray();
            return Zip(entries.Concat(new[] { FileList(entries.Where(e => !e.Item1.EndsWith("/")).Select(e => e.Item1)) }).ToArray());
        }

        static string KeyFile(byte[] key) => "\"use strict\";\n  const PUBLIC_KEY = \"" + UpdateTrust.HexOf(key) + "\";\n";

        /// A portable install of `version` at parent/Waffle trusting `key`.
        static string FakeInstall(string parent, string version, byte[] key)
        {
            var install = Path.Combine(parent, "Waffle");
            Directory.CreateDirectory(Path.Combine(install, "app", "shell", "workbench"));
            File.WriteAllText(Path.Combine(install, "Waffle.exe"), "old exe " + version);
            File.WriteAllText(Path.Combine(install, "Waffle.exe.config"), "<configuration/>");
            File.WriteAllText(Path.Combine(install, "bridge.js"), "bridge");
            File.WriteAllText(Path.Combine(install, "app", "index.html"), "<!doctype html>");
            File.WriteAllText(Path.Combine(install, "app", "VERSION"), version + "\n");
            File.WriteAllText(Path.Combine(install, "app", "shell", "workbench", "update-check.js"), key == null ? "  const PUBLIC_KEY = \"\";\n" : KeyFile(key));
            WriteList(install);
            return install;
        }

        static void WriteList(string install)
        {
            var names = Directory.GetFiles(install, "*", SearchOption.AllDirectories).Select(f => Path.GetRelativePath(install, f).Replace('\\', '/'))
                .Where(f => f != PortableUpdate.FileList);
            File.WriteAllBytes(Path.Combine(install, PortableUpdate.FileList), FileList(names.ToList()).Item2);
        }

        static byte[] Manifest(string app, params Dictionary<string, object>[] assets) => Encoding.UTF8.GetBytes(Json.Write(new Dictionary<string, object> {
            ["format"] = "atrium-release", ["version"] = 1.0, ["app"] = app, ["notes"] = new List<object>(), ["assets"] = assets.Cast<object>().ToList() }));

        static Dictionary<string, object> Asset(string platform, string name, byte[] data) => new Dictionary<string, object> {
            ["platform"] = platform, ["name"] = name, ["url"] = "https://github.com/example/waffle/releases/download/v/" + name,
            ["size"] = (double)data.Length, ["sha256"] = UpdateTrust.HexOf(SHA256.Create().ComputeHash(data)) };

        static string Signed(byte[] manifest, byte[] seed = null) => Convert.ToBase64String(Sign(seed ?? ReleaseSeed, manifest));

        /// The zip with one entry's recorded uncompressed size changed, in its local header and the central directory.
        static byte[] WithListedSize(byte[] zip, string name, int size)
        {
            var bytes = (byte[])zip.Clone();
            var wanted = Encoding.UTF8.GetBytes(name);
            bool At(int offset, int length) => length == wanted.Length && offset + length <= bytes.Length && bytes.Skip(offset).Take(length).SequenceEqual(wanted);
            for (int i = 0; i + 46 < bytes.Length; i++)
            {
                var signature = BitConverter.ToUInt32(bytes, i);
                if (signature == 0x04034b50 && At(i + 30, BitConverter.ToUInt16(bytes, i + 26))) BitConverter.GetBytes(size).CopyTo(bytes, i + 22);
                if (signature == 0x02014b50 && At(i + 46, BitConverter.ToUInt16(bytes, i + 28))) BitConverter.GetBytes(size).CopyTo(bytes, i + 24);
            }
            return bytes;
        }

        static Dictionary<string, object> Fixture(string name) =>
            (Dictionary<string, object>)Json.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "fixtures", name)));

        static void SetJournal(string folder, string key, object value)
        {
            var path = Path.Combine(folder, "journal.json");
            var journal = (Dictionary<string, object>)Json.Parse(File.ReadAllText(path));
            journal[key] = value;
            File.WriteAllText(path, Json.Write(journal));
        }

        static void SelfUpdateTests(string scratch)
        {
            group = "self-update Ed25519";
            // The cases every verifier shares (update-check.js and native/linux/self_update.py read the same file): RFC 8032,
            // non-canonical S, R and A, the eight small-order points as key and as R, small-order keys refused, mixed order.
            var vectors = (List<object>)Fixture("ed25519-vectors.json")["vectors"];
            Check(vectors.Count > 60, "the shared vectors load");
            foreach (Dictionary<string, object> v in vectors)
                Check(Ed25519.Verify(Unhex((string)v["msg"]), Unhex((string)v["sig"]), Unhex((string)v["pub"])) == (bool)v["expect"], "vector " + v["name"]);
            var key = PublicOf(ReleaseSeed);
            Check(UpdateTrust.HexOf(key) == "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "test signer derives the RFC public key");
            Check(UpdateTrust.HexOf(Sign(ReleaseSeed, new byte[0])).StartsWith("e5564300c360ac72"), "test signer reproduces RFC test 1");

            group = "self-update manifest";
            var zip = WindowsPackage("0.9.0");
            const string zipName = "Waffle-0.9.0-windows.zip";
            var manifest = Manifest("0.9.0", Asset("windows", zipName, zip), Asset("linux", "waffle-eda_0.9.0_all.deb", new byte[] { 1 }));
            var sig = Signed(manifest);
            var offer = UpdateTrust.Verify(manifest, sig, key, "0.8.5");
            Check(offer.Version == "0.9.0" && offer.Name == zipName && offer.Size == zip.Length, "a signed newer manifest offers the portable zip");
            Check(UpdateTrust.Verify(manifest, sig + "\r\n", key, "0.8.5").Name == zipName, "the .sig file's trailing newline is allowed");
            var tampered = (byte[])manifest.Clone(); tampered[20] ^= 1;
            Throws(() => UpdateTrust.Verify(tampered, sig, key, "0.8.5"), "signature is not valid", "tampered manifest");
            Throws(() => UpdateTrust.Verify(manifest, null, key, "0.8.5"), "signature is not valid", "missing signature");
            Throws(() => UpdateTrust.Verify(manifest, "not base64 !!", key, "0.8.5"), "signature is not valid", "garbled signature");
            Throws(() => UpdateTrust.Verify(manifest, sig.Substring(0, 40) + "\n" + sig.Substring(40), key, "0.8.5"), "signature is not valid", "a wrapped signature");
            Throws(() => UpdateTrust.Verify(manifest, sig.TrimEnd('='), key, "0.8.5"), "signature is not valid", "an unpadded signature");
            Throws(() => UpdateTrust.Verify(manifest, Signed(manifest, OtherSeed), key, "0.8.5"), "signature is not valid", "signed with another key");
            var identity = Unhex("0100000000000000000000000000000000000000000000000000000000000000");
            Throws(() => UpdateTrust.Verify(manifest, Convert.ToBase64String(identity.Concat(new byte[32]).ToArray()), identity, "0.8.5"),
                "signature is not valid", "a small-order key verifies nothing");
            Throws(() => UpdateTrust.Verify(manifest, sig, key, "0.9.0"), "already installed", "the same version");
            Throws(() => UpdateTrust.Verify(manifest, sig, key, "0.10.0"), "older than this Waffle", "a downgrade (numeric order)");
            var linuxOnly = Manifest("0.9.0", Asset("linux", "waffle-eda_0.9.0_all.deb", zip));
            Throws(() => UpdateTrust.Verify(linuxOnly, Signed(linuxOnly), key, "0.8.5"), "no single Windows package", "no Windows asset");
            var mislabelled = Manifest("0.9.0", Asset("linux", zipName, zip));
            Throws(() => UpdateTrust.Verify(mislabelled, Signed(mislabelled), key, "0.8.5"), "no single Windows package", "the zip labelled for another platform");
            var twice = Manifest("0.9.0", Asset("windows", zipName, zip), Asset("windows", zipName, new byte[] { 1 }));
            Throws(() => UpdateTrust.Verify(twice, Signed(twice), key, "0.8.5"), "no single Windows package", "two assets with the package's name");
            var prerelease = Manifest("0.9.0-beta", Asset("windows", "Waffle-0.9.0-beta-windows.zip", zip));
            Throws(() => UpdateTrust.Verify(prerelease, Signed(prerelease), key, "0.8.5"), "not usable", "only numeric release versions install");
            // At most 512 KiB, in every reader (update-check.js readManifest, native/linux/self_update.py).
            var small = Manifest("0.9.0", Asset("windows", zipName, zip));
            byte[] Padded(int size) => small.Concat(Enumerable.Repeat((byte)' ', size - small.Length)).ToArray();
            Check(Try(() => UpdateTrust.Manifest(Padded(UpdateTrust.MaxManifest))) && !Try(() => UpdateTrust.Manifest(Padded(UpdateTrust.MaxManifest + 1))),
                "a manifest of 512 KiB is read, one byte more is not");
            Throws(() => UpdateTrust.Verify(Padded(UpdateTrust.MaxManifest + 1), Signed(Padded(UpdateTrust.MaxManifest + 1)), key, "0.8.5"), "not usable", "a signed manifest over 512 KiB");
            Check(UpdateTrust.PackageName("0.9.0") == zipName && UpdateTrust.PackageName("0.9.0-beta") == null, "the package name comes from a plain version only");
            Check(PortableUpdate.Readiness.IsReport(Policy.PageUri, "{\"action\":\"updateReady\"}") &&
                  !PortableUpdate.Readiness.IsReport("https://example.com/", "{\"action\":\"updateReady\"}") &&
                  !PortableUpdate.Readiness.IsReport(Policy.PageUri, "{\"action\":\"launchReady\"}"), "only Waffle's own page reports an update ready");
            UpdateTrust.CheckPackage(offer, zip);
            Throws(() => UpdateTrust.CheckPackage(offer, zip.Take(zip.Length - 1).ToArray()), "wrong size", "truncated download");
            var changed = (byte[])zip.Clone(); changed[changed.Length / 2] ^= 1;
            Throws(() => UpdateTrust.CheckPackage(offer, changed), "signed checksum", "wrong hash");
            // The .sig and manifest rules the page and the Linux host apply identically (manifest-rules.json).
            var rules = Fixture("manifest-rules.json");
            foreach (Dictionary<string, object> c in (List<object>)rules["downloads"])
                Check(UpdateTrust.ReleaseUrl("o/r", (string)c["url"], (bool)c["redirect"]) == (bool)c["ok"], "release URL: " + c["url"]);
            foreach (Dictionary<string, object> c in (List<object>)rules["signatures"])
                Check((UpdateTrust.Signature((string)c["text"]) != null) == (bool)c["ok"], "signature rule: " + c["name"]);
            foreach (Dictionary<string, object> c in (List<object>)rules["manifests"])
            {
                bool accepted;
                try { UpdateTrust.Manifest(Convert.FromBase64String((string)c["base64"])); accepted = true; }
                catch (HostError) { accepted = false; }
                Check(accepted == (bool)c["ok"], "manifest rule: " + c["name"]);
            }
            var keyed = Directory.CreateDirectory(Path.Combine(scratch, "key-line", "shell", "workbench")).Parent.Parent.FullName;
            foreach (var (line, readable, what) in new[] {
                ("  const PUBLIC_KEY = \"" + UpdateTrust.HexOf(key) + "\";", true, "the exact key line"),
                ("  const PUBLIC_KEY = \"" + UpdateTrust.HexOf(key).ToUpperInvariant() + "\";", false, "upper-case key hex"),
                ("  const PUBLIC_KEY = \"" + UpdateTrust.HexOf(key) + "\"; // release key", false, "a comment after the key"),
                ("const PUBLIC_KEY = \"" + UpdateTrust.HexOf(key) + "\";", false, "another indentation") })
            {
                File.WriteAllText(Path.Combine(keyed, "shell", "workbench", "update-check.js"), "\"use strict\";\n" + line + "\n");
                bool read;
                try { read = UpdateTrust.PublicKey(keyed).SequenceEqual(key); } catch (HostError) { read = false; }
                Check(read == readable, "key line: " + what);
            }

            group = "self-update extraction";
            int n = 0;
            void Refused(byte[] package, string reason, string why)
            {
                var stage = Path.Combine(scratch, "extract-" + (++n));
                Throws(() => PortableUpdate.Extract(package, stage, "0.9.0"), "not safe to install (" + reason, why);
                Check(!Directory.EnumerateFileSystemEntries(scratch).Any(p => Path.GetFileName(p) == "escaped"), why + ": nothing written outside the stage");
            }
            Refused(WindowsPackage("0.9.0", Entry("../escaped", "x")), "the path", "zip-slip ..");
            Refused(WindowsPackage("0.9.0", Entry("app/../../escaped", "x")), "the path", "zip-slip inside a path");
            Refused(WindowsPackage("0.9.0", Entry("..\\escaped", "x")), "a character", "zip-slip with backslashes");
            Refused(WindowsPackage("0.9.0", Entry("/escaped", "x")), "the path", "absolute path");
            Refused(WindowsPackage("0.9.0", Entry("C:/escaped", "x")), "a character", "drive path");
            Refused(WindowsPackage("0.9.0", Entry("app/index.html:stream", "x")), "a character", "alternate data stream");
            foreach (var device in new[] { "NUL.txt", "con", "CONIN$", "CONOUT$", "COM¹", "lpt²", "CLOCK$", "nul .txt", "COM9.log", "Aux.tar.gz" })
                Refused(WindowsPackage("0.9.0", Entry("app/" + device, "x")), "a device name", "device name " + device);
            Refused(WindowsPackage("0.9.0", Entry("app/notes.", "x")), "a name ending in a dot or space", "a trailing dot");
            Refused(WindowsPackage("0.9.0", Entry("app/notes ", "x")), "a name ending in a dot or space", "a trailing space");
            Refused(WindowsPackage("0.9.0", Entry("WAFFLE~1.EXE", "x")), "a short name", "an 8.3 short name");
            Refused(WindowsPackage("0.9.0", ("app/link", Encoding.UTF8.GetBytes("../../escaped"), unchecked((int)0xA1FF0000))), "a link", "symbolic link entry");
            Refused(WindowsPackage("0.9.0", ("app/junction", new byte[0], 0x400)), "a link", "reparse point entry");
            Refused(WindowsPackage("0.9.0", Entry("APP/index.html", "again")), "a duplicate", "duplicate names differing in case");
            Refused(WindowsPackage("0.8.9"), "not Waffle 0.9.0", "a package of another version");
            Refused(Zip(Entry("readme.txt", "not Waffle")), "no file list", "a zip without a file list");
            Refused(Zip(Entry("readme.txt", "not Waffle"), FileList(new[] { "readme.txt" })), "not Waffle", "a zip without Waffle in it");
            Refused(Encoding.UTF8.GetBytes("not a zip"), "not a zip", "not a zip");
            var shipped = new[] { "Waffle.exe", "bridge.js", "app/index.html", "app/VERSION" };
            var exact = shipped.Select(f => Entry(f, f == "app/VERSION" ? "0.9.0" : "x")).ToArray();
            Refused(Zip(exact.Concat(new[] { Entry("app/extra.js", "x"), FileList(shipped) }).ToArray()), "files that differ", "a file the list does not name");
            Refused(Zip(exact.Concat(new[] { FileList(shipped.Concat(new[] { "app/missing.js" })) }).ToArray()), "files that differ", "a listed file that is missing");
            Check(Try(() => PortableUpdate.Extract(Zip(exact.Concat(new[] { FileList(shipped) }).ToArray()), Path.Combine(scratch, "extract-exact"), "0.9.0")), "exactly the listed files extract");
            var limit = PortableUpdate.MaxEntries;
            PortableUpdate.MaxEntries = 3;
            Refused(WindowsPackage("0.9.0"), "too many files", "more entries than the limit");
            PortableUpdate.MaxEntries = limit;
            var cap = PortableUpdate.MaxExtracted;
            PortableUpdate.MaxExtracted = 40;
            Refused(WindowsPackage("0.9.0"), "too large", "more bytes than the limit");
            PortableUpdate.MaxExtracted = cap;
            // .NET Framework's zip reader does not stop at the listed size; the copy does.
            Throws(() => PortableUpdate.CopyExactly(new MemoryStream(new byte[10]), new MemoryStream(), 5), "a file larger than listed", "more bytes than the zip lists");
            Throws(() => PortableUpdate.CopyExactly(new MemoryStream(new byte[10]), new MemoryStream(), 15), "a truncated file", "fewer bytes than the zip lists");
            var bigger = Path.Combine(scratch, "extract-bigger");
            Check(!Try(() => PortableUpdate.Extract(WithListedSize(WindowsPackage("0.9.0"), "bridge.js", 2), bigger, "0.9.0")) ||
                  new FileInfo(Path.Combine(bigger, "bridge.js")).Length == 2, "a file larger than listed is refused or cut to its listed size");
            Refused(WithListedSize(WindowsPackage("0.9.0"), "bridge.js", 600), "a ", "a file smaller than its listed size");
            var root = Path.GetFullPath(Path.Combine(scratch, "inside", "stage")) + Path.DirectorySeparatorChar;
            Check(PortableUpdate.Inside(root, "app/index.html") == Path.Combine(root, "app", "index.html"), "a path inside the stage");
            Check(PortableUpdate.Inside(root, "../stage-sibling/x") == null && PortableUpdate.Inside(root, "../x") == null && PortableUpdate.Inside(root, "") == null,
                "a path outside the stage, or a sibling sharing its prefix, is refused");
            var good = Path.Combine(scratch, "extract-good");
            PortableUpdate.Extract(WindowsPackage("0.9.0"), good, "0.9.0");
            Check(File.ReadAllText(Path.Combine(good, "Waffle.exe")) == "new exe 0.9.0" && File.Exists(Path.Combine(good, "runtimes", "win-x64", "native", "WebView2Loader.dll")), "a safe package extracts");

            group = "self-update bridge";
            var parent = Directory.CreateDirectory(Path.Combine(scratch, "update-parent")).FullName;
            var install = FakeInstall(parent, "0.8.5", key);
            var support = Directory.CreateDirectory(Path.Combine(scratch, "update-support", "WebView2")).Parent.FullName;
            File.WriteAllText(Path.Combine(support, "WebView2", "Local State"), "browser profile");
            File.WriteAllText(Path.Combine(support, "window.json"), "{\"settings\":true}");
            var ui = new FakeUi();
            var updates = new FakeUpdateUi { InstallFolder = install };
            var host = new Host(new PortableFs(), ui, new FakeGit(), support, testTranslators) { UpdateUi = updates };
            host.PageReady();
            int id = 900;
            Dictionary<string, object> Ask(string action, byte[] m, string s, byte[] data)
            {
                host.Receive(Policy.PageUri, Msg("id", ++id, "action", action, "manifest", m == null ? null : Convert.ToBase64String(m), "signature", s,
                    "data", data == null ? null : Convert.ToBase64String(data)));
                return ui.Posts.LastOrDefault(p => p.TryGetValue("id", out var i) && i is double d && d == id);
            }
            Dictionary<string, object> Capability() => (Dictionary<string, object>)Ask("updateCapability", null, null, null)["result"];
            string[] Leftovers() => Directory.GetDirectories(parent, ".waffle-update-*");
            var capability = Capability();
            Check((bool)capability["canInstall"] && (string)capability["platform"] == "windows", "a writable portable install advertises Install");
            Dictionary<string, object> CapabilityFor(string version)
            {
                host.Receive(Policy.PageUri, Msg("id", ++id, "action", "updateCapability", "version", version));
                return (Dictionary<string, object>)ui.Posts.Last(p => p.TryGetValue("id", out var i) && i is double d && d == id)["result"];
            }
            Check((string)CapabilityFor("0.9.0")["asset"] == zipName && CapabilityFor("0.9.0-beta")["asset"] == null && CapabilityFor(null)["asset"] == null,
                "the host names the one download it installs for the offered version");
            void Refuses(byte[] m, string s, byte[] data, string fragment, string what, bool asked = false)
            {
                var reply = Ask("installUpdate", m, s, data);
                Check(reply["error"] is string e && e.Contains(fragment) && (updates.Asked != null) == asked && Leftovers().Length == 0, what + ": " + reply["error"]);
                updates.Asked = null;
            }
            Refuses(tampered, sig, zip, "signature is not valid", "tampered manifest");
            Refuses(new byte[UpdateTrust.MaxManifest + 3], sig, zip, "request is not valid", "a manifest longer than any the host reads is refused before decoding");
            Refuses(manifest, null, zip, "signature is not valid", "missing signature");
            Refuses(manifest, Signed(manifest, OtherSeed), zip, "signature is not valid", "wrong key");
            Refuses(manifest, sig, zip.Take(10).ToArray(), "wrong size", "truncated download");
            Refuses(manifest, sig, changed, "signed checksum", "wrong hash");
            Refuses(linuxOnly, Signed(linuxOnly), zip, "no single Windows package", "wrong platform asset");
            var same = Manifest("0.8.5", Asset("windows", "Waffle-0.8.5-windows.zip", zip));
            Refuses(same, Signed(same), zip, "already installed", "same version");
            var older = Manifest("0.8.4", Asset("windows", "Waffle-0.8.4-windows.zip", zip));
            Refuses(older, Signed(older), zip, "older than this Waffle", "downgrade");
            var slip = WindowsPackage("0.9.0", Entry("../escaped", "x"));
            var slipManifest = Manifest("0.9.0", Asset("windows", zipName, slip));
            Refuses(slipManifest, Signed(slipManifest), slip, "not safe to install", "zip-slip package");
            Check(!File.Exists(Path.Combine(parent, "escaped")), "zip-slip wrote nothing beside the install");
            Check(((FakeUpdateSystem)updates.System).PrivateFolders.Count > 0, "the update folder is created private to this user");

            updates.Approve = false;
            Check((string)((Dictionary<string, object>)Ask("installUpdate", manifest, sig, zip)["result"])["outcome"] == "cancelled" && updates.Asked == "0.9.0" && Leftovers().Length == 0,
                "Cancel at the restart question discards the staged update");
            updates.Approve = true; updates.Asked = null;
            host.Receive(Policy.PageUri, Msg("action", "dirty", "dirty", true, "projectName", "Board"));
            updates.Save = done => host.SaveForUpdate(done);
            var pending = Ask("installUpdate", manifest, sig, zip);
            Check(ui.Posts.Any(p => p.TryGetValue("command", out var c) && (string)c == "save-for-close"), "Save All runs the page's own save");
            host.Receive(Policy.PageUri, Msg("action", "saveForClose", "saved", false));
            var cancelled = ui.Posts.Last(p => p.TryGetValue("id", out var i) && i is double d && d == id);
            Check(cancelled["result"] is Dictionary<string, object> r && (string)r["outcome"] == "cancelled" && Leftovers().Length == 0 && updates.Quits == 0,
                "a cancelled or failed save stops the install and discards the stage");
            Check(File.ReadAllText(Path.Combine(install, "Waffle.exe")) == "old exe 0.8.5", "the install is untouched after a cancel");
            host.Receive(Policy.PageUri, Msg("action", "dirty", "dirty", false, "projectName", "Board"));
            updates.Save = null;
            ((FakeUpdateSystem)updates.System).OtherInstances = 1;
            updates.Asked = null;
            Refuses(manifest, sig, zip, "Another copy of Waffle", "another Waffle running from this folder", asked: true);
            ((FakeUpdateSystem)updates.System).OtherInstances = 0;

            // Only what the installed version shipped (its waffle-files.txt) may be replaced: anything else, at any depth, stays.
            void Foreign(string relative, string named, string what)
            {
                var path = Path.Combine(install, relative.Replace('/', Path.DirectorySeparatorChar));
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                File.WriteAllText(path, "the user's file");
                var reply = (Dictionary<string, object>)Ask("installUpdate", manifest, sig, zip)["result"];
                Check((string)reply["outcome"] == "download" && ((string)reply["reason"]).Contains("“" + named.Replace('/', Path.DirectorySeparatorChar) + "”") &&
                      !(bool)Capability()["canInstall"] && File.Exists(path) && Leftovers().Length == 0,
                      what + " is never replaced, and is named: " + reply["reason"]);
                var added = Path.Combine(install, named.Replace('/', Path.DirectorySeparatorChar));
                if (Directory.Exists(added)) Directory.Delete(added, true); else File.Delete(added);
            }
            Foreign("notes.txt", "notes.txt", "a file beside Waffle.exe");
            Foreign("app/libraries/MyParts.SchLib", "app/libraries", "a library folder inside app");
            Foreign("Projects/Board/board.waffle", "Projects", "a project folder inside the install");
            Foreign("app/shell/workbench/mine.js", "app/shell/workbench/mine.js", "a file in a shipped folder");
            // Python's cache of a shipped module (python3 mcp/server.py writes these) goes with the old version.
            File.WriteAllText(Path.Combine(install, "app", "tool.py"), "# shipped");
            WriteList(install);
            Directory.CreateDirectory(Path.Combine(install, "app", "__pycache__"));
            File.WriteAllText(Path.Combine(install, "app", "__pycache__", "tool.cpython-312.pyc"), "cache");
            File.WriteAllText(Path.Combine(install, "app", "__pycache__", "tool.cpython-312.opt-1.pyc"), "cache");
            Check((bool)Capability()["canInstall"], "Python's caches of shipped modules may go with the old version");
            Foreign("app/__pycache__/notes.txt", "app/__pycache__/notes.txt", "a non-cache file in __pycache__");
            Foreign("app/__pycache__/notes.cpython-312.pyc", "app/__pycache__/notes.cpython-312.pyc", "a cache of a module Waffle didn't ship");
            Foreign("app/__pycache__/tool.pyc", "app/__pycache__/tool.pyc", "a .pyc without Python's tag");
            Foreign("bin/__pycache__/tool.cpython-312.pyc", "bin", "a cache in a folder Waffle didn't ship");
            Directory.Delete(Path.Combine(install, "app", "__pycache__"), true);
            File.Delete(Path.Combine(install, "app", "tool.py"));
            WriteList(install);
            // An empty folder holds nothing to lose, so a package that ships one (app/plugins) can update again.
            Directory.CreateDirectory(Path.Combine(install, "app", "plugins", "none"));
            Check((bool)Capability()["canInstall"], "an empty folder does not stop the update");
            Directory.Delete(Path.Combine(install, "app", "plugins"), true);
            if (!OperatingSystem.IsWindows())
            {
                File.CreateSymbolicLink(Path.Combine(install, "app", "linked"), scratch);
                var linked = (Dictionary<string, object>)Ask("installUpdate", manifest, sig, zip)["result"];
                File.Delete(Path.Combine(install, "app", "linked"));
                Check((string)linked["outcome"] == "download" && Directory.Exists(scratch), "a link inside the install is never followed or replaced");
                // A shipped file replaced by a link to the user's own file.
                var mine = Path.Combine(scratch, "linked-target.txt");
                File.WriteAllText(mine, "the user's file");
                File.Move(Path.Combine(install, "bridge.js"), Path.Combine(scratch, "bridge.js.saved"));
                File.CreateSymbolicLink(Path.Combine(install, "bridge.js"), mine);
                linked = (Dictionary<string, object>)Ask("installUpdate", manifest, sig, zip)["result"];
                File.Delete(Path.Combine(install, "bridge.js"));
                File.Move(Path.Combine(scratch, "bridge.js.saved"), Path.Combine(install, "bridge.js"));
                Check((string)linked["outcome"] == "download" && ((string)linked["reason"]).Contains("“bridge.js”") && File.Exists(mine),
                    "a shipped name that is now a link is never replaced");
            }
            if (!OperatingSystem.IsWindows())
            {
                var alias = Path.Combine(parent, "Waffle link");
                Directory.CreateSymbolicLink(alias, install);
                Check(PortableUpdate.Unavailable(alias, false).Contains("can't replace this folder"), "an install folder that is a link is never replaced");
                Directory.Delete(alias);
            }
            var list = File.ReadAllText(Path.Combine(install, PortableUpdate.FileList));
            File.Delete(Path.Combine(install, PortableUpdate.FileList));
            Check(((string)Capability()["reason"]).Contains("no list of its files"), "an install without a file list does not advertise Install");
            File.WriteAllText(Path.Combine(install, PortableUpdate.FileList), list);
            if (!OperatingSystem.IsWindows())
            {
                File.SetUnixFileMode(parent, UnixFileMode.UserRead | UnixFileMode.UserExecute);
                var readOnly = Ask("installUpdate", manifest, sig, zip);
                capability = Capability();
                File.SetUnixFileMode(parent, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
                Check(readOnly["result"] is Dictionary<string, object> ro && (string)ro["outcome"] == "download" && ((string)ro["reason"]).Contains("can't write"),
                    "a non-writable location falls back to Download");
                Check(!(bool)capability["canInstall"], "a non-writable location does not advertise Install");
            }
            updates.Packaged = true;
            Check(!(bool)Capability()["canInstall"], "an MSIX install does not advertise Install");
            updates.Packaged = false;
            File.WriteAllText(Path.Combine(install, "app", "shell", "workbench", "update-check.js"), "  const PUBLIC_KEY = \"\";\n");
            Check(!(bool)Capability()["canInstall"], "a build without a release key does not advertise Install");
            Refuses(manifest, sig, zip, "no release signing key", "a build without a release key installs nothing");
            File.WriteAllText(Path.Combine(install, "app", "shell", "workbench", "update-check.js"), KeyFile(key));

            var editorSystem = (FakeUpdateSystem)updates.System;
            // A close prompt cancelled the quit: the waiting worker is stopped and the update discarded.
            updates.QuitAllowed = false;
            var stopped = Ask("installUpdate", manifest, sig, zip);
            Check(stopped["result"] is Dictionary<string, object> st && (string)st["outcome"] == "restarting" && Host.installingUpdate == 0 && Leftovers().Length == 0 &&
                  editorSystem.Calls.Contains("kill " + (1000 + editorSystem.Launched.Count)) && editorSystem.Reports.Last().Contains("didn't quit"),
                "a cancelled quit stops the worker, discards the update and allows another install");
            updates.QuitAllowed = true;
            // The worker never takes the folder: the editor stays, and says so.
            var startLimit = PortableUpdate.StartTimeout;
            PortableUpdate.StartTimeout = TimeSpan.FromMilliseconds(100);
            editorSystem.WorkerStarts = false;
            var unstarted = Ask("installUpdate", manifest, sig, zip);
            Check(unstarted["error"] is string ns && ns.Contains("didn't start") && Host.installingUpdate == 0 && Leftovers().Length == 0 &&
                  editorSystem.Calls.Last() == "kill " + (1000 + editorSystem.Launched.Count), "a worker that never starts is stopped and nothing is installed");
            editorSystem.WorkerStarts = true;
            PortableUpdate.StartTimeout = startLimit;
            editorSystem.Launched.Clear(); editorSystem.Calls.Clear(); updates.Quits = 0;
            var restarting = Ask("installUpdate", manifest, sig, zip);
            Check(restarting["result"] is Dictionary<string, object> ok && (string)ok["outcome"] == "restarting" && updates.Quits == 1 && editorSystem.Launched.Count == 1,
                "an approved install starts the worker, then quits: " + restarting["error"]);
            updates.Asked = null;
            var again = Ask("installUpdate", manifest, sig, zip);
            Check(again["error"] is string busy && busy.Contains("already installing") && updates.Asked == null && updates.Quits == 1 &&
                  editorSystem.Launched.Count == 1 && Leftovers().Length == 1, "a second click while Waffle quits installs nothing");
            Host.installingUpdate = 0;
            host.Closing();

            group = "self-update worker";
            var worker = editorSystem.Launched.Single();
            Check(worker.program.StartsWith(Leftovers().Single()) && File.ReadAllText(worker.program) == "old exe 0.8.5", "the worker is a copy of this Waffle.exe outside the install folder");
            Check(PortableUpdate.Recover(install, editorSystem) == null && Leftovers().Length == 1, "a folder whose editor is still handing off is left alone");
            PortableUpdate.ReadyTimeout = TimeSpan.FromSeconds(2); PortableUpdate.RenameTimeout = TimeSpan.FromMilliseconds(300);

            // The new version starts and reports ready: committed, the previous version deleted.
            var system = new FakeUpdateSystem { CurrentProcess = 50 };
            system.Running[100] = editorSystem.Stamp(100); system.Running[50] = "worker";
            system.OnLaunch = (program, args, pid) =>
            {
                Check(args[0] == PortableUpdate.ReadyFlag && File.ReadAllText(program) == "new exe 0.9.0", "the new Waffle.exe starts from the install path");
                Check(PortableUpdate.Recover(install, system) == null, "the worker's folder is never tidied while it runs");
                var readiness = PortableUpdate.ForLaunch(install, args[1], new FakeUpdateSystem { CurrentProcess = pid, Running = { [50] = "worker" } });
                readiness.Report();
                Check(Directory.Exists(Path.Combine(Leftovers().Single(), "previous")), "while the worker runs, it alone commits");
                return true;
            };
            Check(PortableUpdate.Worker(system, worker.args) == 0, "the worker installs the update");
            Check(File.ReadAllText(Path.Combine(install, "Waffle.exe")) == "new exe 0.9.0" && File.ReadAllText(Path.Combine(install, "app", "VERSION")).Trim() == "0.9.0", "the install folder holds the new version");
            Check(!Directory.Exists(Path.Combine(Leftovers().Single(), "previous")), "the previous version is deleted once the new one is ready");
            Check(File.ReadAllText(Path.Combine(support, "WebView2", "Local State")) == "browser profile" && File.ReadAllText(Path.Combine(support, "window.json")) == "{\"settings\":true}",
                "the WebView2 user-data folder and settings are untouched");
            Check(PortableUpdate.Unavailable(install, false) == null, "the new version's own file list describes the new install");
            system.Running.Remove(50);
            Check(PortableUpdate.Recover(install, system) == null && Leftovers().Length == 0, "the next launch removes the finished update folder");

            // One staged update per case below, in its own folder.
            int cases = 0;
            PortableUpdate Staged(out FakeUpdateSystem quitting)
            {
                install = FakeInstall(Directory.CreateDirectory(Path.Combine(scratch, "worker-" + (++cases))).FullName, "0.8.5", key);
                parent = Path.GetDirectoryName(install);
                quitting = new FakeUpdateSystem();
                var update = PortableUpdate.Prepare(install, offer, zip, "0.8.5", quitting);
                update.HandOff();
                return update;
            }
            FakeUpdateSystem Worker() { var w = new FakeUpdateSystem { CurrentProcess = 50 }; w.Running[50] = "worker"; return w; }
            bool Old() => File.ReadAllText(Path.Combine(install, "Waffle.exe")) == "old exe 0.8.5";
            bool Reopened(FakeUpdateSystem w, string code) => w.Launched.Last().args.SequenceEqual(new[] { PortableUpdate.FailedFlag, code }) &&
                w.Launched.Last().program == Path.Combine(install, "Waffle.exe");

            // The new version never reports ready: it is stopped and the previous version restored.
            var staged = Staged(out var editor);
            system = Worker();
            system.OnLaunch = (program, args, pid) => args[0] != PortableUpdate.ReadyFlag;
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 1, "a new version that never starts is not committed");
            Check(Old() && Reopened(system, "restored"), "the previous version is restored, reopens and explains what happened");
            Check(PortableUpdate.FailureMessage("restored").Contains("previous version was restored"), "the explanation names the restore");
            system.Running.Clear();
            PortableUpdate.Recover(install, system);
            Check(Directory.GetDirectories(parent, ".waffle-update-*").Length == 0, "the failed update is tidied at the next launch");

            // A failure before the install moves: the installed version reopens.
            staged = Staged(out editor);
            system = Worker();
            system.Fault = where => { if (where == "instances") throw new UnauthorizedAccessException("Access denied."); };
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 1 && Old() && Reopened(system, "not-installed") &&
                  !Directory.Exists(Path.Combine(staged.Folder, "stage")), "an exception before the swap reopens the installed version");
            // A failure after the install moved out: the restore runs.
            staged = Staged(out editor);
            system = Worker();
            system.OnLaunch = (program, args, pid) => { if (args[0] == PortableUpdate.ReadyFlag) system.Fault = where => throw new IOException("lost"); return true; };
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 1 && Old() && Reopened(system, "restored"), "an exception after the swap restores the previous version");
            // The editor never quits: nothing moves.
            staged = Staged(out editor);
            system = Worker();
            system.Stuck.Add(100);
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 1 && Old() && system.Reports.Last().Contains("didn't quit") && system.Launched.Count == 0,
                "an editor that never quits keeps the installed version");
            // Something holds a file in the new version: it is proven movable first, so the install never leaves its path.
            staged = Staged(out editor);
            system = Worker();
            system.Held.Add("stage");
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 1 && Old() && Reopened(system, "not-installed") &&
                  system.Launched.All(l => l.args[0] != PortableUpdate.ReadyFlag), "a new version that can't be moved keeps the installed version in place");
            // Something holds a file in the previous version: the restore proves it movable first, so the new one stays at the install path.
            staged = Staged(out editor);
            system = Worker();
            var stagedFolder = staged.Folder;
            system.OnLaunch = (program, args, pid) => { system.Held.Add("previous"); return false; };
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 1 && File.ReadAllText(Path.Combine(install, "Waffle.exe")) == "new exe 0.9.0" &&
                  File.ReadAllText(Path.Combine(stagedFolder, "previous", "Waffle.exe")) == "old exe 0.8.5" && system.Reports.Last().Contains(Path.Combine(stagedFolder, "previous")),
                "a restore that can't start leaves a working install and names the previous copy");
            // Another user's folder: the worker does nothing.
            staged = Staged(out editor);
            system = Worker();
            system.NotOwned.Add(staged.Name);
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 2 && Old() && Directory.Exists(Path.Combine(staged.Folder, "stage")), "a folder this user doesn't own is never used");

            // The folder cannot be renamed when the worker runs: nothing changes.
            if (!OperatingSystem.IsWindows())
            {
                staged = Staged(out editor);
                system = Worker();
                File.SetUnixFileMode(parent, UnixFileMode.UserRead | UnixFileMode.UserExecute);
                int code = PortableUpdate.Worker(system, editor.Launched.Single().args);
                File.SetUnixFileMode(parent, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
                Check(code == 1 && Old() && Reopened(system, "not-installed"), "a folder that can't be renamed keeps the installed version");
            }

            // Another copy opened while the editor was quitting: nothing is swapped.
            staged = Staged(out editor);
            system = new FakeUpdateSystem { CurrentProcess = 50, OtherInstances = 1 };
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 1 && Old() && system.Launched.Last().args[1] == "busy", "another Waffle running from the folder stops the swap");

            bool ReportsReady(string program, IList<string> args, int pid)
            {
                if (args[0] == PortableUpdate.ReadyFlag) PortableUpdate.ForLaunch(install, args[1], new FakeUpdateSystem { CurrentProcess = pid, Running = { [50] = "worker" } }).Report();
                return true;
            }
            // Access control: the stage takes the install's before the swap, and its inheritance after.
            staged = Staged(out editor);
            system = Worker();
            system.OnLaunch = ReportsReady;
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 0 && system.Calls.SequenceEqual(new[] {
                "access Waffle stage own", "move stage stage.ready", "move Waffle previous", "move stage.ready Waffle", "access previous Waffle inherit" }),
                "the new version takes the install's access control before it moves in: " + string.Join(", ", system.Calls));
            // Something takes hold of the new version right after its proof rename: one attempt, then the old version goes straight back.
            staged = Staged(out editor);
            system = Worker();
            int emptyMoves = 0;
            system.BeforeMove = (from, to) => { if (Path.GetFileName(to) == "stage.ready") system.Held.Add("stage.ready"); if (!Directory.Exists(install)) emptyMoves++; };
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 1 && Old() && Reopened(system, "not-installed") && emptyMoves == 2 &&
                  !Directory.Exists(Path.Combine(staged.Folder, "stage.ready")) && !Directory.Exists(Path.Combine(staged.Folder, "previous")),
                "a new version held after its proof leaves the install path empty for two renames: " + emptyMoves);
            // ... and the old version is held too: the user is told where it is.
            staged = Staged(out editor);
            system = Worker();
            system.BeforeMove = (from, to) => { if (Path.GetFileName(to) == "previous") { system.Held.Add("stage.ready"); system.Held.Add("previous"); } };
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 1 && !Directory.Exists(install) &&
                  system.Reports.Last().Contains(Path.Combine(staged.Folder, "previous")), "when neither copy can move, the message names the previous copy");
            // A ready file naming another process is not this launch's: the new version is stopped, then the previous one restored.
            staged = Staged(out editor);
            system = Worker();
            int started = 0;
            system.OnLaunch = (program, args, pid) =>
            {
                if (args[0] == PortableUpdate.ReadyFlag) { started = pid; File.WriteAllText(Path.Combine(Path.GetDirectoryName(install), args[1], "ready"), (pid + 1).ToString()); }
                return true;
            };
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 1 && Old() && Reopened(system, "restored") &&
                  system.Calls.IndexOf("kill " + started) >= 0 && system.Calls.IndexOf("kill " + started) < system.Calls.IndexOf("move previous previous.ready"),
                "a ready file for another process commits nothing, and the new version is stopped before the restore");
            // The worker only works on a folder named as Waffle names them.
            staged = Staged(out editor);
            var renamed = Path.Combine(parent, staged.Name.Substring(0, staged.Name.Length - 1) + "g");
            Directory.Move(staged.Folder, renamed);
            var renamedArgs = editor.Launched.Single().args.ToList();
            renamedArgs[1] = Path.GetFileName(renamed);
            system = Worker();
            Check(PortableUpdate.Worker(system, renamedArgs) == 2 && Old() && Directory.Exists(Path.Combine(renamed, "stage")), "a folder name Waffle never makes is refused");
            Directory.Delete(renamed, true);
            // A worker started again over a folder whose swap already began does nothing.
            staged = Staged(out editor);
            var journalPath = Path.Combine(staged.Folder, "journal.json");
            var begun = (Dictionary<string, object>)Json.Parse(File.ReadAllText(journalPath));
            begun["phase"] = "swapping";
            File.WriteAllText(journalPath, Json.Write(begun));
            system = Worker();
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 2 && Old() && system.Calls.Count == 0 &&
                  Directory.Exists(Path.Combine(staged.Folder, "stage")), "a worker only starts on a folder still in phase prepared");
            staged.Discard();

            group = "self-update interrupted swap";
            var nobody = new FakeUpdateSystem { CurrentProcess = 77 };
            nobody.Running.Clear();
            // The worker stopped right after moving the new version in.
            staged = Staged(out editor);
            Directory.Move(Path.Combine(staged.Folder, "stage"), Path.Combine(staged.Folder, "stage.ready"));
            Directory.Move(install, Path.Combine(staged.Folder, "previous"));
            Directory.Move(Path.Combine(staged.Folder, "stage.ready"), install);
            SetJournal(staged.Folder, "phase", "swapping");
            var found = PortableUpdate.Recover(install, nobody);
            Check(found != null && Directory.Exists(Path.Combine(staged.Folder, "previous")), "the next launch finds the interrupted swap and keeps the previous version");
            SetJournal(staged.Folder, "worker", 50.0); SetJournal(staged.Folder, "workerStamp", "worker");
            var alive = new FakeUpdateSystem { CurrentProcess = 77 };
            alive.Running.Clear(); alive.Running[50] = "worker";
            PortableUpdate.ForLaunch(install, staged.Name, alive);
            Check(PortableUpdate.Recover(install, alive) == null, "a running worker's folder is left to the worker");
            found.Report();
            Check(!Directory.Exists(Path.Combine(staged.Folder, "previous")) && File.ReadAllText(Path.Combine(install, "Waffle.exe")) == "new exe 0.9.0",
                "the new version commits once its page reports ready");
            PortableUpdate.Recover(install, nobody);
            Check(Directory.GetDirectories(parent, ".waffle-update-*").Length == 0, "and the folder is then tidied");
            // Readiness with the worker still running: only the worker commits.
            staged = Staged(out editor);
            Directory.Move(install, Path.Combine(staged.Folder, "previous"));
            Directory.Move(Path.Combine(staged.Folder, "stage"), install);
            SetJournal(staged.Folder, "phase", "swapped"); SetJournal(staged.Folder, "worker", 50.0); SetJournal(staged.Folder, "workerStamp", "worker");
            var early = PortableUpdate.ForLaunch(install, staged.Name, alive);
            early.Report();
            Check(Directory.Exists(Path.Combine(staged.Folder, "previous")), "a new editor never commits while the worker that started it runs");
            // Stopped after the old version moved out and before the new one moved in: Recover never deletes the old copy.
            staged = Staged(out editor);
            SetJournal(staged.Folder, "phase", "swapping");
            Directory.Move(Path.Combine(staged.Folder, "stage"), Path.Combine(staged.Folder, "stage.ready"));
            Directory.Move(install, Path.Combine(staged.Folder, "previous"));
            Check(PortableUpdate.Recover(install, nobody) == null && File.ReadAllText(Path.Combine(staged.Folder, "previous", "Waffle.exe")) == "old exe 0.8.5" &&
                  Directory.Exists(Path.Combine(staged.Folder, "stage.ready")), "a half-finished swap keeps both copies for the user");
            // Stopped between the restore's two renames: both copies stay.
            staged = Staged(out editor);
            SetJournal(staged.Folder, "phase", "restoring");
            Directory.Move(install, Path.Combine(staged.Folder, "previous.ready"));
            Check(PortableUpdate.Recover(install, nobody) == null && File.Exists(Path.Combine(staged.Folder, "previous.ready", "Waffle.exe")), "a half-finished restore keeps the previous copy");
            // Stopped after marking the swap and before anything moved: the stage is tidied.
            staged = Staged(out editor);
            SetJournal(staged.Folder, "phase", "swapping");
            PortableUpdate.Recover(install, nobody);
            Check(Old() && !Directory.Exists(staged.Folder), "a swap that never moved anything is tidied");
            // A stage prepared but never handed off.
            install = FakeInstall(Directory.CreateDirectory(Path.Combine(scratch, "stale-parent")).FullName, "0.8.5", key);
            var asking = new FakeUpdateSystem();
            var question = PortableUpdate.Prepare(install, offer, zip, "0.8.5", asking);
            PortableUpdate.Recover(install, asking);
            Check(Directory.Exists(Path.Combine(question.Folder, "stage")), "a second Waffle leaves the stage of an editor still asking to restart");
            PortableUpdate.Recover(install, nobody);
            Check(Directory.GetDirectories(Path.GetDirectoryName(install), ".waffle-update-*").Length == 0, "a stage whose editor quit or crashed is removed at launch");
            // Another user's folders are never read or removed.
            var foreign = PortableUpdate.Prepare(install, offer, zip, "0.8.5", asking);
            SetJournal(foreign.Folder, "phase", "swapped");
            nobody.NotOwned.Add(foreign.Name);
            Check(PortableUpdate.Recover(install, nobody) == null && PortableUpdate.ForLaunch(install, foreign.Name, nobody) == null && Directory.Exists(foreign.Folder),
                "a folder this user doesn't own is skipped");
            nobody.NotOwned.Clear();
            Check(PortableUpdate.ForLaunch(install, "../escape", nobody) == null && PortableUpdate.ForLaunch(install, ".waffle-update-0000000000000000", nobody) == null,
                "a readiness flag naming another folder is ignored");

            group = "self-update recovery table";
            // Every state a stopped worker or a failed journal write can leave, with nothing running: what the next launch does.
            // A copy of Waffle is cleared only when the installed one is all that is needed, and only down to its own file list.
            int rows = 0;
            string Copy(string version)
            {
                var made = FakeInstall(Directory.CreateDirectory(Path.Combine(scratch, "copies", (++rows).ToString())).FullName, version, key);
                return made;
            }
            foreach (var (phase, installed, copies, expect, what) in new[] {
                ("prepared", "old", new[] { "stage" }, "cleared", "a stage the editor never handed off"),
                ("prepared", "old", new[] { "stage", "worker" }, "cleared", "a worker that stopped before it began"),
                ("swapping", "old", new[] { "stage" }, "cleared", "a swap that moved nothing"),
                ("swapping", "old", new[] { "stage.ready" }, "cleared", "a swap stopped after its proof rename"),
                ("swapping", "missing", new[] { "stage.ready", "previous" }, "kept", "a swap stopped with the install path empty"),
                ("swapping", "new", new[] { "previous" }, "ready", "a swap stopped before its journal said so"),
                ("swapped", "new", new[] { "previous" }, "ready", "a worker stopped while the new version started"),
                ("swapped", "missing", new[] { "previous" }, "kept", "an install the user removed"),
                ("restoring", "new", new[] { "previous" }, "told", "a restore stopped before its first rename"),
                ("restoring", "new", new[] { "previous.ready" }, "told", "a restore stopped after its proof rename"),
                ("restoring", "missing", new[] { "previous.ready", "failed" }, "kept", "a restore stopped with the install path empty"),
                ("restoring", "old", new[] { "failed" }, "cleared", "a restore stopped before it reopened Waffle"),
                ("restored", "old", new[] { "failed" }, "cleared", "a finished restore"),
                ("discarded", "old", new[] { "stage.ready" }, "cleared", "a discarded swap"),
                ("committed", "new", new[] { "previous" }, "cleared", "a commit that couldn't clear the previous copy"),
                ("committed", "new", new string[0], "cleared", "a finished update"),
                ("committed", "missing", new[] { "previous" }, "kept", "a committed update whose install the user removed"),
                ("swapped", "old", new[] { "previous.ready" }, "told", "a restore whose journal write failed") })
            {
                var home = Directory.CreateDirectory(Path.Combine(scratch, "table", (++rows).ToString())).FullName;
                install = Path.Combine(home, "Waffle");
                if (installed != "missing") Directory.Move(Copy(installed == "new" ? "0.9.0" : "0.8.5"), install);
                var folder = Path.Combine(home, ".waffle-update-00112233445566" + (rows % 256).ToString("x2"));
                Directory.CreateDirectory(folder);
                File.WriteAllText(Path.Combine(folder, "journal.json"), Json.Write(new Dictionary<string, object> { ["format"] = "waffle-update", ["version"] = 1.0,
                    ["install"] = install, ["phase"] = phase, ["app"] = "0.9.0", ["from"] = "0.8.5", ["editor"] = 100.0, ["editorStamp"] = "gone", ["worker"] = 50.0, ["workerStamp"] = "gone" }));
                foreach (var copy in copies)
                {
                    if (copy == "worker")
                    {
                        Directory.CreateDirectory(Path.Combine(folder, "worker"));
                        File.WriteAllText(Path.Combine(folder, "worker", "Waffle.exe"), "worker");
                    }
                    else Directory.Move(Copy(copy.StartsWith("previous") ? "0.8.5" : "0.9.0"), Path.Combine(folder, copy));
                }
                var launch = new FakeUpdateSystem { CurrentProcess = 7 };
                launch.Running.Clear();
                var readiness = PortableUpdate.Recover(install, launch);
                bool intact = copies.All(c => File.Exists(Path.Combine(folder, c, "Waffle.exe")));
                bool right = expect == "cleared" ? !Directory.Exists(folder) && readiness == null && launch.Reports.Count == 0
                        : expect == "kept" ? intact && readiness == null && launch.Reports.Count == 0
                        : expect == "ready" ? intact && readiness != null && launch.Reports.Count == 0
                        : intact && readiness == null && launch.Reports.Count == 1 && launch.Reports[0].Contains("“" + Path.Combine(folder, copies[0]) + "”");
                // A second launch: a notice is never repeated, and a swap still unconfirmed says where the previous version is.
                var second = PortableUpdate.Recover(install, launch);
                right &= expect == "ready" ? second != null && launch.Reports.Count == 1 && launch.Reports[0].Contains(Path.Combine(folder, "previous")) && intact
                    : expect == "told" ? launch.Reports.Count == 1 : launch.Reports.Count == 0;
                Check(right, phase + ", install " + installed + ", [" + string.Join(", ", copies) + "]: " + expect + ": " + what + " " + string.Join(" | ", launch.Reports));
            }

            group = "self-update user files";
            // A file saved into the install after the check (Save As during Save All, a copy while the question is open) is never deleted.
            staged = Staged(out editor);
            File.WriteAllText(Path.Combine(install, "Untitled.waffle"), "saved during Save All");
            system = Worker();
            system.OnLaunch = ReportsReady;
            var previousCopy = Path.Combine(staged.Folder, "previous");
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 0 && File.ReadAllText(Path.Combine(previousCopy, "Untitled.waffle")) == "saved during Save All" &&
                  Directory.GetFileSystemEntries(previousCopy).Length == 1, "a file added after the check stays, alone, in the previous folder");
            var later = new FakeUpdateSystem { CurrentProcess = 77 };
            later.Running.Clear();
            PortableUpdate.Recover(install, later);
            PortableUpdate.Recover(install, later);
            Check(File.Exists(Path.Combine(previousCopy, "Untitled.waffle")) && later.Reports.Count == 1 && later.Reports[0].Contains("“" + previousCopy + "”") &&
                  !Directory.Exists(Path.Combine(staged.Folder, "worker")), "the user is told once where it is, and the rest of the folder goes");
            File.Delete(Path.Combine(previousCopy, "Untitled.waffle"));
            PortableUpdate.Recover(install, later);
            Check(!Directory.Exists(staged.Folder) && later.Reports.Count == 1, "once the user moves it, the folder goes too");
            // The same while the editor quits: a library saved into a shipped folder.
            staged = Staged(out editor);
            system = Worker();
            system.OnLaunch = ReportsReady;
            system.Fault = where =>
            {
                if (where != "instances") return;
                Directory.CreateDirectory(Path.Combine(install, "app", "libraries"));
                File.WriteAllText(Path.Combine(install, "app", "libraries", "Mine.SchLib"), "the user's library");
            };
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 0 &&
                  File.ReadAllText(Path.Combine(staged.Folder, "previous", "app", "libraries", "Mine.SchLib")) == "the user's library" &&
                  !File.Exists(Path.Combine(staged.Folder, "previous", "Waffle.exe")), "a file written while the editor quits stays; only shipped files go");
            // Read-only shipped files (copied from a read-only medium, or marked by a sync client) still go at commit.
            staged = Staged(out editor);
            File.SetAttributes(Path.Combine(install, "bridge.js"), FileAttributes.ReadOnly);
            system = Worker();
            system.OnLaunch = ReportsReady;
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 0 && !Directory.Exists(Path.Combine(staged.Folder, "previous")),
                "a commit removes read-only files of the previous version");
            // A package with an empty folder can be updated again.
            install = FakeInstall(Directory.CreateDirectory(Path.Combine(scratch, "empty-folder")).FullName, "0.8.5", key);
            var plugins = WindowsPackage("0.9.0", Entry("app/plugins/", ""));
            var withPlugins = new UpdateOffer { Version = "0.9.0", Name = zipName, Size = plugins.Length, Sha256 = UpdateTrust.HexOf(SHA256.Create().ComputeHash(plugins)) };
            var quitter = new FakeUpdateSystem();
            var update = PortableUpdate.Prepare(install, withPlugins, plugins, "0.8.5", quitter);
            update.HandOff();
            system = Worker();
            system.OnLaunch = ReportsReady;
            Check(PortableUpdate.Worker(system, quitter.Launched.Single().args) == 0 && Directory.Exists(Path.Combine(install, "app", "plugins")) &&
                  PortableUpdate.Unavailable(install, false) == null, "a package that ships an empty folder offers the next update");
            // An update folder that is a link is never read or cleared.
            if (!OperatingSystem.IsWindows())
            {
                install = FakeInstall(Directory.CreateDirectory(Path.Combine(scratch, "linked-update")).FullName, "0.8.5", key);
                var elsewhere = Directory.CreateDirectory(Path.Combine(scratch, "linked-target")).FullName;
                Directory.Move(Copy("0.9.0"), Path.Combine(elsewhere, "stage"));
                File.WriteAllText(Path.Combine(elsewhere, "journal.json"), Json.Write(new Dictionary<string, object> { ["format"] = "waffle-update", ["version"] = 1.0,
                    ["install"] = install, ["phase"] = "prepared" }));
                Directory.CreateSymbolicLink(Path.Combine(Path.GetDirectoryName(install), ".waffle-update-0123456789abcdef"), elsewhere);
                Check(PortableUpdate.Recover(install, later) == null && File.Exists(Path.Combine(elsewhere, "stage", "Waffle.exe")) &&
                      File.Exists(Path.Combine(elsewhere, "journal.json")), "an update folder that is a link is left alone");
            }
        }

        static bool Try(Action action)
        {
            try { action(); return true; }
            catch (Exception e) { Console.WriteLine("  " + e.Message); return false; }
        }
    }
}
