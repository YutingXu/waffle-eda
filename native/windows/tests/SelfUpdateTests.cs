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
        /// What a launched editor does: the test's stand-in for the new version starting.
        public Func<string, IList<string>, int, bool> OnLaunch = (program, args, pid) => true;
        int next = 1000;
        public string Stamp(int pid) => Running.TryGetValue(pid, out var s) ? s : null;
        public bool WaitForExit(int pid, string stamp, TimeSpan timeout) { Running.Remove(pid); return true; }
        public int Launch(string program, IList<string> arguments)
        {
            int pid = ++next;
            Launched.Add((program, arguments));
            Running[pid] = "started-" + pid;
            if (!OnLaunch(program, arguments, pid)) Running.Remove(pid);
            return pid;
        }
        public void Kill(int pid) => Running.Remove(pid);
        public int Instances(string folder, int except) => OtherInstances;
        public void Sleep(TimeSpan time) => System.Threading.Thread.Sleep(2);
        public void Report(string message) => Reports.Add(message);
    }

    sealed class FakeUpdateUi : IUpdateUi
    {
        public string InstallFolder { get; set; }
        public bool Packaged { get; set; }
        public IUpdateSystem System { get; set; } = new FakeUpdateSystem();
        public bool Approve = true, Saved = true;
        public string Asked;
        public int Quits;
        public Action<Action<bool>> Save;
        public void ConfirmRestart(string version, Action<bool> done) { Asked = version; done(Approve); }
        public void SaveAll(Action<bool> done) { if (Save != null) Save(done); else done(Saved); }
        public void Quit() => Quits++;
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

        static byte[] WindowsPackage(string version, params (string, byte[], int)[] extra) => Zip(new[] {
            Entry("Waffle.exe", "new exe " + version), Entry("bridge.js", "bridge"), Entry("app/index.html", "<!doctype html>"),
            Entry("app/VERSION", version + "\n"), Entry("app/shell/workbench/update-check.js", "new"), Entry("runtimes/win-x64/native/WebView2Loader.dll", "loader")
        }.Concat(extra).ToArray());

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
            return install;
        }

        static byte[] Manifest(string app, params Dictionary<string, object>[] assets) => Encoding.UTF8.GetBytes(Json.Write(new Dictionary<string, object> {
            ["format"] = "atrium-release", ["version"] = 1.0, ["app"] = app, ["notes"] = new List<object>(), ["assets"] = assets.Cast<object>().ToList() }));

        static Dictionary<string, object> Asset(string platform, string name, byte[] data) => new Dictionary<string, object> {
            ["platform"] = platform, ["name"] = name, ["url"] = "https://github.com/example/waffle/releases/download/v/" + name,
            ["size"] = (double)data.Length, ["sha256"] = UpdateTrust.HexOf(SHA256.Create().ComputeHash(data)) };

        static void SelfUpdateTests(string scratch)
        {
            group = "self-update Ed25519";
            Check(Ed25519.Verify(new byte[0], Unhex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"),
                Unhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")), "RFC 8032 test 1");
            Check(Ed25519.Verify(Unhex("72"), Unhex("92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
                Unhex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c")), "RFC 8032 test 2");
            Check(Ed25519.Verify(Unhex("af82"), Unhex("6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a"),
                Unhex("fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025")), "RFC 8032 test 3");
            byte[] abc; using (var sha = SHA512.Create()) abc = sha.ComputeHash(Encoding.ASCII.GetBytes("abc"));
            Check(Ed25519.Verify(abc, Unhex("dc2a4459e7369633a52b1bf277839a00201009a3efbf3ecb69bea2186c26b58909351fc9ac90b3ecfdfbc7c66431e0303dca179c138ac17ad9bef1177331a704"),
                Unhex("ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf")), "RFC 8032 test SHA(abc)");
            Check(!Ed25519.Verify(Unhex("73"), Unhex("92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
                Unhex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c")), "another message fails");
            var key = PublicOf(ReleaseSeed);
            Check(UpdateTrust.HexOf(key) == "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "test signer derives the RFC public key");
            Check(UpdateTrust.HexOf(Sign(ReleaseSeed, new byte[0])).StartsWith("e5564300c360ac72"), "test signer reproduces RFC test 1");
            var shortSig = Sign(ReleaseSeed, abc).Take(63).ToArray();
            Check(!Ed25519.Verify(abc, shortSig, key) && !Ed25519.Verify(abc, new byte[64], key), "short and zero signatures fail");
            var highS = Sign(ReleaseSeed, abc); highS[63] |= 0xf0;
            Check(!Ed25519.Verify(abc, highS, key), "a non-canonical S is refused");

            group = "self-update manifest";
            var zip = WindowsPackage("0.9.0");
            var manifest = Manifest("0.9.0", Asset("windows", "Waffle-0.9.0-windows.zip", zip), Asset("linux", "waffle-eda_0.9.0_all.deb", new byte[] { 1 }));
            var sig = Convert.ToBase64String(Sign(ReleaseSeed, manifest));
            var offer = UpdateTrust.Verify(manifest, sig, key, "0.8.5", "windows");
            Check(offer.Version == "0.9.0" && offer.Name == "Waffle-0.9.0-windows.zip" && offer.Size == zip.Length, "a signed newer manifest offers this platform's zip");
            Check(UpdateTrust.Verify(manifest, sig, key, "0.8.5", "linux").Name == "waffle-eda_0.9.0_all.deb", "Linux gets the .deb from the same manifest");
            var tampered = (byte[])manifest.Clone(); tampered[20] ^= 1;
            Throws(() => UpdateTrust.Verify(tampered, sig, key, "0.8.5", "windows"), "signature is not valid", "tampered manifest");
            Throws(() => UpdateTrust.Verify(manifest, null, key, "0.8.5", "windows"), "signature is not valid", "missing signature");
            Throws(() => UpdateTrust.Verify(manifest, "not base64 !!", key, "0.8.5", "windows"), "signature is not valid", "garbled signature");
            Throws(() => UpdateTrust.Verify(manifest, Convert.ToBase64String(Sign(OtherSeed, manifest)), key, "0.8.5", "windows"), "signature is not valid", "signed with another key");
            Throws(() => UpdateTrust.Verify(manifest, sig, key, "0.9.0", "windows"), "already installed", "the same version");
            Throws(() => UpdateTrust.Verify(manifest, sig, key, "0.10.0", "windows"), "older than this Waffle", "a downgrade (numeric order)");
            var linuxOnly = Manifest("0.9.0", Asset("linux", "waffle-eda_0.9.0_all.deb", zip));
            Throws(() => UpdateTrust.Verify(linuxOnly, Convert.ToBase64String(Sign(ReleaseSeed, linuxOnly)), key, "0.8.5", "windows"), "no windows package", "no asset for this platform");
            var mislabelled = Manifest("0.9.0", Asset("linux", "Waffle-0.9.0-windows.zip", zip));
            Throws(() => UpdateTrust.Verify(mislabelled, Convert.ToBase64String(Sign(ReleaseSeed, mislabelled)), key, "0.8.5", "windows"), "no windows package", "an asset labelled for another platform");
            var prerelease = Manifest("0.9.0-beta", Asset("windows", "Waffle-0.9.0-beta-windows.zip", zip));
            Throws(() => UpdateTrust.Verify(prerelease, Convert.ToBase64String(Sign(ReleaseSeed, prerelease)), key, "0.8.5", "windows"), "not usable", "only numeric release versions install");
            UpdateTrust.CheckPackage(offer, zip);
            Throws(() => UpdateTrust.CheckPackage(offer, zip.Take(zip.Length - 1).ToArray()), "wrong size", "truncated download");
            var changed = (byte[])zip.Clone(); changed[changed.Length / 2] ^= 1;
            Throws(() => UpdateTrust.CheckPackage(offer, changed), "signed checksum", "wrong hash");

            group = "self-update extraction";
            int n = 0;
            void Refused(byte[] package, string why)
            {
                var stage = Path.Combine(scratch, "extract-" + (++n));
                Throws(() => PortableUpdate.Extract(package, stage, "0.9.0"), "not safe to install", why);
                Check(!Directory.EnumerateFileSystemEntries(scratch).Any(p => Path.GetFileName(p) == "escaped"), why + ": nothing written outside the stage");
            }
            Refused(WindowsPackage("0.9.0", Entry("../escaped", "x")), "zip-slip ..");
            Refused(WindowsPackage("0.9.0", Entry("app/../../escaped", "x")), "zip-slip inside a path");
            Refused(WindowsPackage("0.9.0", Entry("..\\escaped", "x")), "zip-slip with backslashes");
            Refused(WindowsPackage("0.9.0", Entry("/escaped", "x")), "absolute path");
            Refused(WindowsPackage("0.9.0", Entry("C:/escaped", "x")), "drive path");
            Refused(WindowsPackage("0.9.0", Entry("app/index.html:stream", "x")), "alternate data stream");
            Refused(WindowsPackage("0.9.0", Entry("app/NUL.txt", "x")), "device name");
            Refused(WindowsPackage("0.9.0", ("app/link", Encoding.UTF8.GetBytes("../../escaped"), unchecked((int)0xA1FF0000))), "symbolic link entry");
            Refused(WindowsPackage("0.9.0", ("app/junction", new byte[0], 0x400)), "reparse point entry");
            Refused(WindowsPackage("0.9.0", Entry("APP/index.html", "again")), "duplicate names differing in case");
            Refused(WindowsPackage("0.8.9"), "a package of another version");
            Refused(Zip(Entry("readme.txt", "not Waffle")), "a zip without Waffle in it");
            Refused(Encoding.UTF8.GetBytes("not a zip"), "not a zip");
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
            string[] Leftovers() => Directory.GetDirectories(parent, ".waffle-update-*");
            var capability = (Dictionary<string, object>)Ask("updateCapability", null, null, null)["result"];
            Check((bool)capability["canInstall"] && (string)capability["platform"] == "windows", "a writable portable install advertises Install");
            void Refuses(byte[] m, string s, byte[] data, string fragment, string what, bool asked = false)
            {
                var reply = Ask("installUpdate", m, s, data);
                Check(reply["error"] is string e && e.Contains(fragment) && (updates.Asked != null) == asked && Leftovers().Length == 0, what + ": " + reply["error"]);
                updates.Asked = null;
            }
            Refuses(tampered, sig, zip, "signature is not valid", "tampered manifest");
            Refuses(manifest, null, zip, "signature is not valid", "missing signature");
            Refuses(manifest, Convert.ToBase64String(Sign(OtherSeed, manifest)), zip, "signature is not valid", "wrong key");
            Refuses(manifest, sig, zip.Take(10).ToArray(), "wrong size", "truncated download");
            Refuses(manifest, sig, changed, "signed checksum", "wrong hash");
            Refuses(linuxOnly, Convert.ToBase64String(Sign(ReleaseSeed, linuxOnly)), zip, "no windows package", "wrong platform asset");
            var same = Manifest("0.8.5", Asset("windows", "Waffle-0.8.5-windows.zip", zip));
            Refuses(same, Convert.ToBase64String(Sign(ReleaseSeed, same)), zip, "already installed", "same version");
            var older = Manifest("0.8.4", Asset("windows", "Waffle-0.8.4-windows.zip", zip));
            Refuses(older, Convert.ToBase64String(Sign(ReleaseSeed, older)), zip, "older than this Waffle", "downgrade");
            var slip = WindowsPackage("0.9.0", Entry("../escaped", "x"));
            var slipManifest = Manifest("0.9.0", Asset("windows", "Waffle-0.9.0-windows.zip", slip));
            Refuses(slipManifest, Convert.ToBase64String(Sign(ReleaseSeed, slipManifest)), slip, "not safe to install", "zip-slip package");
            Check(!File.Exists(Path.Combine(parent, "escaped")), "zip-slip wrote nothing beside the install");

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

            File.WriteAllText(Path.Combine(install, "notes.txt"), "the user's file");
            Check((string)((Dictionary<string, object>)Ask("installUpdate", manifest, sig, zip)["result"])["outcome"] == "download", "a folder holding other files is never replaced");
            File.Delete(Path.Combine(install, "notes.txt"));
            if (!OperatingSystem.IsWindows())
            {
                File.SetUnixFileMode(parent, UnixFileMode.UserRead | UnixFileMode.UserExecute);
                var readOnly = Ask("installUpdate", manifest, sig, zip);
                capability = (Dictionary<string, object>)Ask("updateCapability", null, null, null)["result"];
                File.SetUnixFileMode(parent, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
                Check(readOnly["result"] is Dictionary<string, object> ro && (string)ro["outcome"] == "download" && ((string)ro["reason"]).Contains("can't write"),
                    "a non-writable location falls back to Download");
                Check(!(bool)capability["canInstall"], "a non-writable location does not advertise Install");
            }
            updates.Packaged = true;
            Check(!(bool)((Dictionary<string, object>)Ask("updateCapability", null, null, null)["result"])["canInstall"], "an MSIX install does not advertise Install");
            updates.Packaged = false;
            File.WriteAllText(Path.Combine(install, "app", "shell", "workbench", "update-check.js"), "  const PUBLIC_KEY = \"\";\n");
            Check(!(bool)((Dictionary<string, object>)Ask("updateCapability", null, null, null)["result"])["canInstall"], "a build without a release key does not advertise Install");
            Refuses(manifest, sig, zip, "no release signing key", "a build without a release key installs nothing");
            File.WriteAllText(Path.Combine(install, "app", "shell", "workbench", "update-check.js"), KeyFile(key));

            var restarting = Ask("installUpdate", manifest, sig, zip);
            var editorSystem = (FakeUpdateSystem)updates.System;
            Check(restarting["result"] is Dictionary<string, object> ok && (string)ok["outcome"] == "restarting" && updates.Quits == 1 && editorSystem.Launched.Count == 1,
                "an approved install starts the worker, then quits: " + restarting["error"]);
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
                return true;
            };
            Check(PortableUpdate.Worker(system, worker.args) == 0, "the worker installs the update");
            Check(File.ReadAllText(Path.Combine(install, "Waffle.exe")) == "new exe 0.9.0" && File.ReadAllText(Path.Combine(install, "app", "VERSION")).Trim() == "0.9.0", "the install folder holds the new version");
            Check(!Directory.Exists(Path.Combine(Leftovers().Single(), "previous")), "the previous version is deleted once the new one is ready");
            Check(File.ReadAllText(Path.Combine(support, "WebView2", "Local State")) == "browser profile" && File.ReadAllText(Path.Combine(support, "window.json")) == "{\"settings\":true}",
                "the WebView2 user-data folder and settings are untouched");
            system.Running.Remove(50);
            Check(PortableUpdate.Recover(install, system) == null && Leftovers().Length == 0, "the next launch removes the finished update folder");

            // The new version never reports ready: it is stopped and the previous version restored.
            install = FakeInstall(Directory.CreateDirectory(Path.Combine(scratch, "restore-parent")).FullName, "0.8.5", key);
            parent = Path.GetDirectoryName(install);
            var staged = PortableUpdate.Prepare(install, offer, zip, "0.8.5");
            var editor = new FakeUpdateSystem();
            staged.HandOff(editor);
            system = new FakeUpdateSystem { CurrentProcess = 50 };
            system.Running[50] = "worker";
            system.OnLaunch = (program, args, pid) => args[0] != PortableUpdate.ReadyFlag;
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 1, "a new version that never starts is not committed");
            Check(File.ReadAllText(Path.Combine(install, "Waffle.exe")) == "old exe 0.8.5", "the previous version is restored");
            Check(system.Launched.Last().args.SequenceEqual(new[] { PortableUpdate.FailedFlag, "restored" }) && system.Launched.Last().program == Path.Combine(install, "Waffle.exe"),
                "the restored version reopens and explains what happened");
            Check(PortableUpdate.FailureMessage("restored").Contains("previous version was restored"), "the explanation names the restore");
            system.Running.Clear();
            PortableUpdate.Recover(install, system);
            Check(Directory.GetDirectories(parent, ".waffle-update-*").Length == 0, "the failed update is tidied at the next launch");

            // The folder cannot be renamed when the worker runs: nothing changes.
            if (!OperatingSystem.IsWindows())
            {
                staged = PortableUpdate.Prepare(install, offer, zip, "0.8.5");
                editor = new FakeUpdateSystem();
                staged.HandOff(editor);
                system = new FakeUpdateSystem { CurrentProcess = 50 };
                system.Running[50] = "worker";
                File.SetUnixFileMode(parent, UnixFileMode.UserRead | UnixFileMode.UserExecute);
                int code = PortableUpdate.Worker(system, editor.Launched.Single().args);
                File.SetUnixFileMode(parent, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
                Check(code == 1 && File.ReadAllText(Path.Combine(install, "Waffle.exe")) == "old exe 0.8.5" &&
                      system.Launched.Last().args.SequenceEqual(new[] { PortableUpdate.FailedFlag, "not-installed" }), "a folder that can't be renamed keeps the installed version");
                system.Running.Clear();
                PortableUpdate.Recover(install, system);
            }

            // Another copy opened while the editor was quitting: nothing is swapped.
            staged = PortableUpdate.Prepare(install, offer, zip, "0.8.5");
            editor = new FakeUpdateSystem();
            staged.HandOff(editor);
            system = new FakeUpdateSystem { CurrentProcess = 50, OtherInstances = 1 };
            Check(PortableUpdate.Worker(system, editor.Launched.Single().args) == 1 && File.ReadAllText(Path.Combine(install, "Waffle.exe")) == "old exe 0.8.5" &&
                  system.Launched.Last().args[1] == "busy", "another Waffle running from the folder stops the swap");
            PortableUpdate.Recover(install, new FakeUpdateSystem());

            group = "self-update interrupted swap";
            // The worker stopped right after moving the new version in.
            staged = PortableUpdate.Prepare(install, offer, zip, "0.8.5");
            editor = new FakeUpdateSystem();
            staged.HandOff(editor);
            Directory.Move(install, Path.Combine(staged.Folder, "previous"));
            Directory.Move(Path.Combine(staged.Folder, "stage"), install);
            var journalPath = Path.Combine(staged.Folder, "journal.json");
            File.WriteAllText(journalPath, File.ReadAllText(journalPath).Replace("\"prepared\"", "\"swapping\""));
            var nobody = new FakeUpdateSystem { CurrentProcess = 77 };
            nobody.Running.Clear();
            var found = PortableUpdate.Recover(install, nobody);
            Check(found != null && Directory.Exists(Path.Combine(staged.Folder, "previous")), "the next launch finds the interrupted swap and keeps the previous version");
            found.Report();
            Check(!Directory.Exists(Path.Combine(staged.Folder, "previous")) && File.ReadAllText(Path.Combine(install, "Waffle.exe")) == "new exe 0.9.0",
                "the new version commits once its page reports ready");
            PortableUpdate.Recover(install, nobody);
            Check(Directory.GetDirectories(parent, ".waffle-update-*").Length == 0, "and the folder is then tidied");
            // Stopped after the old version moved out and before the new one moved in: Recover never deletes the old copy.
            install = FakeInstall(Directory.CreateDirectory(Path.Combine(scratch, "half-parent")).FullName, "0.8.5", key);
            staged = PortableUpdate.Prepare(install, offer, zip, "0.8.5");
            journalPath = Path.Combine(staged.Folder, "journal.json");
            File.WriteAllText(journalPath, File.ReadAllText(journalPath).Replace("\"prepared\"", "\"swapping\""));
            Directory.Move(install, Path.Combine(staged.Folder, "previous"));
            Directory.CreateDirectory(install);
            Check(PortableUpdate.Recover(install, nobody) == null && File.ReadAllText(Path.Combine(staged.Folder, "previous", "Waffle.exe")) == "old exe 0.8.5",
                "a half-finished swap keeps both copies for the user");
            // A stage prepared but never handed off (the editor quit or crashed first) is removed.
            install = FakeInstall(Directory.CreateDirectory(Path.Combine(scratch, "stale-parent")).FullName, "0.8.5", key);
            PortableUpdate.Prepare(install, offer, zip, "0.8.5");
            PortableUpdate.Recover(install, nobody);
            Check(Directory.GetDirectories(Path.GetDirectoryName(install), ".waffle-update-*").Length == 0, "a stale prepared stage is removed at launch");
            Check(PortableUpdate.ForLaunch(install, "../escape", nobody) == null && PortableUpdate.ForLaunch(install, ".waffle-update-0000000000000000", nobody) == null,
                "a readiness flag naming another folder is ignored");
        }
    }
}
