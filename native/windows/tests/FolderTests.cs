// Normal desktop dispatch and byte-level invariants specific to the folder capability.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;

namespace Waffle.Windows.Tests
{
    using Map = Dictionary<string, object>;

    static partial class Program
    {
        sealed class FakePickerGit : FakeGit, IGitPickerReads
        {
            public readonly List<string> Retired = new List<string>();
            public int Bound, Executed;
            public string BoundGrant, BoundProject, BoundOperation, BoundArgs;

            public Func<string, IList<string>, GitResult> Bind(string grant, string project, string op)
            {
                Bound++; BoundGrant = grant; BoundProject = project; BoundOperation = op;
                return (args, _) =>
                {
                    Executed++; BoundArgs = args;
                    return new GitResult { Listing = new Map { ["transport"] = "picker" } };
                };
            }

            public void Retire(string grant) => Retired.Add(grant);
        }
        static string Line(Map m) => Json.Write(m) + "\n";
        static string Head(string kind, string id) => Line(new Map { ["kind"] = kind, ["formatVersion"] = "2.0", ["id"] = id });
        static string SheetId = "sheet1", ManifestName = "Sensor.waffle", SheetName = "Power.wsch";
        static string SheetManifest() => Head("project", "p1") + Line(new Map { ["kind"] = "document", ["docKind"] = "schematic", ["id"] = SheetId, ["name"] = "Power", ["path"] = SheetName });
        static void PortableCopies(string scratch)
        {
            group = "portable project without Python";
            var root = Path.Combine(scratch, "offline-zip");
            Directory.CreateDirectory(root);
            var fs = new PortableFs();
            // Frame a manifest and its document independently to check the portable installer's digest.
            Map Request(string manifest, string member, byte[] project, byte[] document)
            {
                using var stream = new MemoryStream();
                void Write(byte[] bytes) => stream.Write(bytes, 0, bytes.Length);
                void Number(long value, int length)
                {
                    for (int i = length - 1; i >= 0; i--) stream.WriteByte((byte)(value >> (i * 8)));
                }

                Write(Encoding.ASCII.GetBytes("WAFFLE-PROJECT-V1\0"));
                Number(project.Length, 8);
                Write(project);
                Number(1, 8);
                var pathBytes = Encoding.UTF8.GetBytes(member);
                Number(pathBytes.Length, 4);
                Write(pathBytes);
                Write(Digest.Of(document));

                Map Row(string path, byte[] bytes) => new Map { ["path"] = path, ["data"] = Convert.ToBase64String(bytes) };
                return new Map
                {
                    ["parent"] = root, ["manifest"] = manifest, ["version"] = FolderFormat.Sha(stream.ToArray()),
                    ["files"] = new List<object> { Row(manifest, project), Row(member, document),
                        Row(".waffle/.gitignore", Encoding.UTF8.GetBytes("/cache/\n")) }
                };
            }

            var data = Encoding.UTF8.GetBytes(SheetManifest());
            var sheet = Encoding.UTF8.GetBytes(Head("schematic", SheetId));
            var request = Request(ManifestName, SheetName, data, sheet);
            Directory.CreateDirectory(Path.Combine(root, "SENSOR"));
            var result = (Map)PortableArchive.Run(fs, "install", request);
            string installed = (string)result["manifest"];
            Check(Path.GetFileName(Path.GetDirectoryName(installed)) == "Sensor (2)" &&
                File.ReadAllBytes(installed).SequenceEqual(data), "stock Windows extracts a verified ZIP as a new sibling");
            request["version"] = new string('0', 64);
            Throws(() => PortableArchive.Run(fs, "install", request), "version", "failed ZIP verification publishes no folder");
            Check(!Directory.Exists(Path.Combine(root, "Sensor (3)")), "failed ZIP installation preserves existing directories");

            // Version of the revisions fixture after JS ZIP extraction. Only live members enter the frame.
            var revisions = Path.Combine(AppContext.BaseDirectory, "fixtures", "revisions");
            var rows = new List<object>();
            foreach (var file in Directory.GetFiles(revisions, "*", SearchOption.AllDirectories))
                rows.Add(new Map { ["path"] = Path.GetRelativePath(revisions, file).Replace('\\', '/'),
                    ["data"] = Convert.ToBase64String(File.ReadAllBytes(file)) });
            rows.Add(new Map { ["path"] = ".waffle/.gitignore", ["data"] = Convert.ToBase64String(Encoding.UTF8.GetBytes("/cache/\n")) });
            var history = new Map { ["parent"] = root, ["manifest"] = "Revisions.waffle", ["files"] = rows,
                ["version"] = "7f627efa6384719381e557101640a318b6ce8d5c12c9fffd7eaea9512f58e850" };
            PortableArchive.Run(fs, "install", history);
            var pack = rows.Cast<Map>().First(r => ((string)r["path"]).StartsWith("assets/", StringComparison.Ordinal));
            pack["data"] = "AQID";
            Throws(() => PortableArchive.Run(fs, "install", history), "digest", "optional revision bytes are verified");
            rows.Remove(pack);
            PortableArchive.Run(fs, "install", history);

            const string futureManifest = "Future.waffle", trace = "Trace.wwave";
            var header = Head("project", "future");
            var row = Line(new Map { ["kind"] = "document", ["docKind"] = "waveform", ["id"] = "trace", ["name"] = "Trace", ["path"] = trace });
            var wave = Encoding.UTF8.GetBytes(Head("waveform", "trace").Replace("2.0", "2.1"));
            var future = Request(futureManifest, trace, Encoding.UTF8.GetBytes(header.Replace("2.0", "2.1") + row), wave);
            var futureResult = (Map)PortableArchive.Run(fs, "install", future);
            var tracePath = Path.Combine(Path.GetDirectoryName((string)futureResult["manifest"]), trace);
            Check(File.ReadAllBytes(tracePath).SequenceEqual(wave), "a declared newer minor waveform is preserved byte for byte");

            var undeclared = Request(futureManifest, trace, Encoding.UTF8.GetBytes(header + row), wave);
            Throws(() => PortableArchive.Run(fs, "install", undeclared), "member", "an unfamiliar extension needs the newer minor declaration");
        }

        static void FolderTests(string scratch)
        {
            PortableCopies(scratch);
            group = "format 2 folder";
            var fs = new PortableFs(); var root = Path.Combine(scratch, "folder-test"); Directory.CreateDirectory(root);
            var manifestPath = Path.Combine(root, ManifestName); string sheet = Head("schematic", SheetId);
            File.WriteAllText(manifestPath, SheetManifest()); File.WriteAllText(Path.Combine(root, SheetName), sheet);
            var notes = Path.Combine(root, "Notes.waffle");
            File.WriteAllText(notes, "ordinary notes\n");
            Check(FolderProject.SelectedManifest(fs, root) == ManifestName, "directory discovery counts valid project headers");
            var second = Path.Combine(root, "Second.waffle");
            File.WriteAllText(second, Head("project", "p2"));
            Throws(() => FolderProject.SelectedManifest(fs, root), "Choose the project manifest", "two actual manifests require an explicit selection");
            File.Delete(second); File.Delete(notes);
            var ui = new FakeUi(); var folderGit = new FakePickerGit(); var shell = new Host(fs, ui, folderGit, scratch, testTranslators);
            int id = 200;
            object Call(string action, Map fields = null)
            {
                var r = fields ?? new Map(); r["action"] = action; r["id"] = ++id;
                shell.Receive(Policy.PageUri, Json.Write(r));
                Map response; lock (ui.Posts) response = ui.Posts.Last(p => Equals(FolderFormat.Get(p, "id"), (double)id));
                if (response["error"] != null) throw new HostError((string)response["error"]);
                return response["result"];
            }
            shell.OpenAtStartup(manifestPath);
            var opened = (Map)((List<object>)Call("open"))[0];
            Check(opened.ContainsKey("folderProject") && !opened.ContainsKey("data"), "normal OS Open binds an opaque folder and exposes no legacy save target");
            var grant = (string)((Map)opened["folderProject"])["grant"];
            Map With(params object[] pairs) { var r = new Map { ["grant"] = grant }; for (int i = 0; i < pairs.Length; i += 2) r[(string)pairs[i]] = pairs[i + 1]; return r; }
            Check((bool)Call("folderAdopt", With()) && shell.DesignPath == manifestPath, "adopting a folder binds the visible folder manifest");
            Map Query(string op, Map args = null) => new Map { ["token"] = grant, ["op"] = op, ["args"] = args };
            Call("gitQuery", Query("folderRevisions", new Map { ["stage"] = "index" }));
            var boundGit = folderGit.Arguments;
            Check(boundGit.Take(4).SequenceEqual(new[] { "--project", manifestPath, "--query", "folderRevisions" }), "folder Git uses the adopted manifest without a legacy write target");
            Throws(() => Call("gitQuery", Query("installMergeDriver", new Map { ["confirm"] = true })), "unavailable", "the folder Git grant does not author Git configuration");
            Check(ReferenceEquals(boundGit, folderGit.Arguments), "a refused folder command never reaches the Git process");
            Check(Call("gitHistory", new Map { ["token"] = grant }) is Map &&
                  folderGit.Arguments.SequenceEqual(new[] { "--project", manifestPath, "--history" }),
                  "legacy history uses the same background folder transport");
            Check(folderGit.Bound == 0, "legacy, non-picker and refused operations bypass the picker session");
            var queuedGit = new Queue<Action>();
            ui.ScheduleBackground = queuedGit.Enqueue;
            var invalidGit = ++id;
            shell.Receive(Policy.PageUri, Msg("id", invalidGit, "action", "gitQuery", "token", grant, "op", "refs", "args", new Map { ["confirm"] = true }));
            Check(queuedGit.Count == 1 && folderGit.Bound == 1 && folderGit.Executed == 0 &&
                  !ui.Posts.Any(p => Equals(FolderFormat.Get(p, "id"), (double)invalidGit)), "picker grants bind before background argument validation");
            queuedGit.Dequeue()();
            ui.ScheduleBackground = null;
            var rejected = ui.Posts.Single(p => Equals(FolderFormat.Get(p, "id"), (double)invalidGit));
            Check(((string)rejected["error"]).Contains("does not run") && folderGit.Executed == 0, "invalid arguments never execute the bound picker read");
            Check(((Map)Call("gitQuery", Query("refs")))["transport"] as string == "picker" &&
                  folderGit.BoundGrant == grant && folderGit.BoundProject == manifestPath && folderGit.BoundOperation == "refs" && folderGit.BoundArgs == "{}",
                  "picker refs use the validated folder grant and adopted project path");
            Call("gitQuery", Query("log", new Map { ["search"] = "référence", ["limit"] = 3 }));
            Check(folderGit.Executed == 2 && folderGit.BoundOperation == "log" &&
                  folderGit.BoundArgs == "{\"limit\":3,\"search\":\"référence\"}", "picker log receives the canonical query and returns an already decoded listing");
            string lease = (string)((Map)Call("folderReadLease", With()))["lease"];
            Check(!Directory.Exists(Path.Combine(root, ".waffle")), "read-only checkout acquires a lease without creating any workspace files");
            var files = (List<object>)((Map)Call("folderRead", With("lease", lease, "paths", new[] { ManifestName, SheetName })))["files"];
            Check(files.Count == 2 && (string)((Map)files[1])["sha256"] == FolderFormat.Sha(Encoding.UTF8.GetBytes(sheet)), "leased host read returns verified bytes");
            var edit = new Map { ["path"] = SheetName, ["expected"] = FolderFormat.Sha(Encoding.UTF8.GetBytes(sheet)), ["text"] = sheet };
            var request = With("manifest", ManifestName, "projectId", "p1", "plan", new[] { edit });
            Throws(() => Call("folderCommit", request), "still in progress", "held export lease prevents a writer");
            Check((bool)Call("folderRelease", With("lease", lease)), "shared lease released");
            foreach (string invalid in new[] { "../x.wsch", "AUX.wsch", "COM¹.wsch", "folder//x.wsch", "C:/x.wsch", "x:stream", "x. ", "x\\y", "x\u0000y" })
                Throws(() => FolderFormat.PathName(invalid), "path", "nonportable member name rejected");
            Check(!FolderFormat.Authored(".waffle/journal/active", ManifestName) && !FolderFormat.Authored(".git/config", ManifestName), "private bookkeeping is outside the document capability");
            var png = Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZFcAAAAASUVORK5CYII=");
            var input = Path.Combine(scratch, "picked-image.png"); File.WriteAllBytes(input, png);
            ui.Opens.Enqueue(new[] { input }); string source = (string)((Map)Call("folderPickAsset", With("ownerId", SheetId, "mediaTypes", new[] { "image/png" })))["sourceToken"];
            var asset = (Map)Call("folderStageAsset", With("ownerId", SheetId, "mediaType", "image/png", "sourceToken", source));
            string token = (string)asset["assetToken"]; var reference = (Map)asset["assetRef"]; string assetPath = "assets/" + reference["sha256"];
            Check((string)reference["sha256"] == FolderFormat.Sha(png) && !Directory.Exists(Path.Combine(root, "assets")), "selected bytes stage privately before Ctrl+S");
            Throws(() => Call("folderStageAsset", With("ownerId", SheetId, "mediaType", "image/png", "sourceToken", source)), "again", "selection token is single use");
            var pre = (Map)Call("folderReadAsset", With("ownerId", SheetId, "assetRef", reference, "assetToken", token, "offset", 2, "length", 10, "purpose", "render"));
            Check(Convert.FromBase64String((string)pre["data"]).SequenceEqual(png.Skip(2).Take(10)), "pending preview can read only its selected asset");
            var newAsset = new Map { ["path"] = assetPath, ["expected"] = null, ["assetToken"] = token };
            request["plan"] = new[] { newAsset, edit };
            Throws(() => Call("folderCommit", request), "attachment owner", "first attachment must include the actual owning sheet");
            Check(!Directory.Exists(Path.Combine(root, "assets")) && !File.Exists(Path.Combine(root, ".waffle", "journal", "active")) &&
                File.ReadAllText(Path.Combine(root, SheetName)) == sheet, "rejecting the attachment leaves the existing sheet and journal unchanged");
            string updated = sheet + Line(new Map { ["kind"] = "image", ["id"] = "i1", ["asset"] = reference }); edit["text"] = updated;
            var saved = (Map)Call("folderCommit", request);
            Check((bool)saved["saved"] && (string)((Map)saved["hashes"])[assetPath] == reference["sha256"].ToString() &&
                File.ReadAllText(manifestPath) == SheetManifest() && File.ReadAllText(Path.Combine(root, SheetName)) == updated &&
                File.ReadAllBytes(Path.Combine(root, assetPath)).SequenceEqual(png), "Ctrl+S commits the attachment and active sheet without a manifest edit");
            lease = (string)((Map)Call("folderReadLease", With()))["lease"];
            var chunk = (Map)Call("folderReadAsset", With("ownerId", SheetId, "assetRef", reference, "lease", lease, "offset", 0, "length", 100, "purpose", "export"));
            Check((bool)chunk["eof"] && Convert.FromBase64String((string)chunk["data"]).SequenceEqual(png), "saved attachment read validates its owner and content");
            Throws(() => Call("folderReadAsset", With("ownerId", "other", "assetRef", reference, "lease", lease, "purpose", "render")), "owner", "a different owner cannot acquire those bytes");
            Call("folderRelease", With("lease", lease));
            Call("folderLocalState", With("localState", new Map { ["activeDocument"] = SheetId })); var local = (Map)Call("folderLocalState", With());
            Check((string)local["activeDocument"] == SheetId, "local workspace data survives independently of tracked bytes");
            int first; lock (ui.Posts) first = ui.Posts.Count;
            File.AppendAllText(Path.Combine(root, SheetName), Line(new Map { ["kind"] = "text", ["id"] = "extra" }));
            bool changed = SpinWait.SpinUntil(() =>
            {
                lock (ui.Posts) return ui.Posts.Skip(first).Any(p => FolderFormat.Text(p, "type") == "folderChanged" && FolderFormat.Text(p, "grant") == grant &&
                FolderFormat.Get(p, "paths") is List<object> paths && paths.Contains(SheetName));
            }, 3000);
            Check(changed, "native directory watcher reports an external document edit for the grant");
            var pdf = Encoding.ASCII.GetBytes("%PDF-1.4\nbytes owned by this selected sheet\n");
            var pickedPdf = (Map)Call("notebookTransfer", With("ownerId", SheetId, "origin", "drop", "mediaType", "application/pdf", "name", "parts.pdf", "data", Convert.ToBase64String(pdf)));
            fs.NotebookDecoder = (options, data) =>
            {
                if (!data.SequenceEqual(pdf) || FolderFormat.Text(options, "op") != "pdfPage") throw new Exception("Wrong PDF sent for rendering.");
                return new Map { ["width"] = 1, ["height"] = 1, ["physical"] = new[] { 300, 200 }, ["png"] = Convert.ToBase64String(png) };
            };
            var clip = With("ownerId", SheetId, "assetRef", pickedPdf["assetRef"], "assetToken", pickedPdf["assetToken"], "page", 1, "region", new[] { 0, 0, 1000000, 1000000 }, "side", 1200);
            var rendered = (Map)Call("notebookClip", clip);
            Check((string)((Map)rendered["assetRef"])["sha256"] == FolderFormat.Sha(png) && (int)(double)rendered["width"] == 1, "PDF clips derive a staged PNG from the selected owner's verified source");
            clip["ownerId"] = "different";
            Throws(() => Call("notebookClip", clip), "read lease", "other owners cannot use the private PDF token");
            Call("folderDropAsset", With("assetToken", pickedPdf["assetToken"])); Call("folderDropAsset", With("assetToken", rendered["assetToken"]));
            Throws(() => Call("notebookMedia", new Map { ["op"] = "pdfPage", ["data"] = Convert.ToBase64String(pdf), ["sha256"] = FolderFormat.Sha(png) }), "digest", "pure media decode verifies supplied physical digest");
            ui.ScheduleBackground = queuedGit.Enqueue;
            var pendingGit = ++id;
            shell.Receive(Policy.PageUri, Msg("id", pendingGit, "action", "gitQuery", "token", grant, "op", "log"));
            Check(queuedGit.Count == 1 && folderGit.Bound == 4 && folderGit.Executed == 2,
                  "preparing a picker read does not execute Git in the window's message handler");
            shell.Receive(Policy.PageUri, Msg("action","clearGitProject"));
            while (queuedGit.Count > 0) queuedGit.Dequeue()();
            ui.ScheduleBackground = null;
            var stale = ui.Posts.Single(p => Equals(FolderFormat.Get(p, "id"), (double)pendingGit));
            Check(folderGit.Executed == 2 && folderGit.Retired.SequenceEqual(new[] { grant }) && ((string)stale["error"]).Contains("active project changed"),
                  "a queued Git read cannot launch or publish after its folder grant closes");
            Check(shell.DesignPath == null, "detaching the editor removes the native saved-folder binding");
            Throws(() => Call("folderReadLease", With()), "Open a folder", "detached grants cannot read or save");
            Throws(() => Call("gitQuery", Query("projectLog")), "Save or open", "closed folder grants cannot query Git");
            shell.Closing();
            var directoryUi = new FakeUi();
            var directoryHost = new Host(fs, directoryUi, new FakeGit(), scratch, testTranslators);
            directoryHost.OpenAtStartup(root);
            directoryHost.Receive(Policy.PageUri, Msg("id", 701, "action", "open"));
            var directoryResult = (List<object>)directoryUi.Last["result"];
            Check(directoryResult.Count == 1 && ((Map)directoryResult[0]).ContainsKey("folderProject"), "opening a project directory through the OS returns the same folder envelope");
            directoryHost.Closing();
            FolderBootstrapBarriers(scratch);
            FolderConflictTests(fs, scratch);
            FolderFirstSaveRecovery(fs, scratch);
            FolderReadSetTests(fs, scratch);
            FolderAdditiveTests(fs, scratch);
            FolderStreamingAndSharedBufferTests(fs, scratch);
        }
        static void FolderBootstrapBarriers(string scratch)
        {
            string root = Path.Combine(scratch, "folder-bootstrap-barriers"); Directory.CreateDirectory(root);
            var platform = new PortableFs();
            using (var watch = new FolderWatch(root, ManifestName, (_, _, _) => { }))
            using (var first = new FolderStorage(platform, root, ManifestName))
            using (var second = new FolderStorage(new PortableFs(), root, ManifestName))
            {
                void Busy(bool writer, string message) => Throws(() => { using (second.Barrier(writer)) { } }, "still in progress", message);

                using (first.Barrier(false))
                using (second.Barrier(false))
                {
                    Busy(true, "independent first readers prevent a writer from bootstrapping the journal");
                    Check(!Directory.EnumerateFileSystemEntries(root).Any(), "bootstrap readers leave the watched checkout pristine");
                }
                using (var writer = platform.TryBarrier(root, true, true))
                {
                    Check(writer != null && !Directory.EnumerateFileSystemEntries(root).Any(), "the bootstrap writer can enumerate the watched root");
                    Busy(false, "the bootstrap writer excludes a competing reader");
                    Busy(true, "the bootstrap writer excludes a competing writer");
                }
                using (first.Barrier(true))
                {
                    Check(File.Exists(Path.Combine(root, ".waffle", "journal", "lock")), "the writer establishes the durable journal on a watched checkout");
                    Busy(false, "the published journal lock excludes a competing reader");
                    Busy(true, "the published journal lock excludes a competing writer");
                }
                using (second.Barrier(true)) Check(true, "the journal writer is available again after release");
            }
        }
        static void FolderConflictTests(PortableFs fs, string scratch)
        {
            var projectRoot = Path.Combine(scratch, "conflict-test"); Directory.CreateDirectory(projectRoot);
            File.WriteAllText(Path.Combine(projectRoot, ManifestName), SheetManifest());
            string old = Head("schematic", SheetId), changed = old + Line(new Map { ["kind"] = "text", ["id"] = "a" }), external = old + Line(new Map { ["kind"] = "text", ["id"] = "b" });
            string path = Path.Combine(projectRoot, SheetName); File.WriteAllText(path, old);
            string Hash(string value) => FolderFormat.Sha(Encoding.UTF8.GetBytes(value));
            using (var p = new FolderProject(fs, projectRoot, ManifestName))
            {
                p.Detect();
                var e = new Map { ["path"] = SheetName, ["expected"] = Hash(old), ["text"] = changed };
                p.Commit(new Map { ["manifest"] = ManifestName, ["projectId"] = "p1", ["plan"] = new List<object> { e } }, out var apply);
                File.WriteAllText(path, external); apply();
                var detail = (Map)p.Conflict(); string tx = (string)detail["transaction"];
                Check((string)detail["state"] == "conflict" && ((List<string>)detail["paths"]).Single() == SheetName, "review exposes the one competing path");
                foreach (var choice in new[] { "external", "staged" })
                {
                    var bytes = (Map)p.ConflictRead(new Map { ["transaction"] = tx, ["path"] = SheetName, ["side"] = choice, ["offset"] = 0, ["length"] = 4096 });
                    Check(Encoding.UTF8.GetString(Convert.FromBase64String((string)bytes["data"])) == (choice == "external" ? external : changed), "review bytes match " + choice + " version");
                }
                var decision = new Map { ["path"] = SheetName, ["current"] = Hash(old), ["use"] = "merged", ["text"] = changed + Line(new Map { ["kind"] = "text", ["id"] = "b" }) };
                var request = new Map { ["transaction"] = tx, ["choices"] = new List<object> { decision } };
                Throws(() => p.Resolve(request, out _), "changed on disk", "supersession requires the newly observed physical hash");
                decision["current"] = Hash(external); var saved = (Map)p.Resolve(request, out apply);
                Check((bool)saved["saved"] && (string)saved["transaction"] != tx && File.ReadAllText(path) == external, "conflict resolution publishes a separately durable complete transaction");
                apply(); var archive = Path.Combine(projectRoot, ".waffle", "local", "conflicts", tx);
                Check(File.ReadAllText(path) == (string)decision["text"] && File.Exists(Path.Combine(archive, Hash(changed))) && File.Exists(Path.Combine(archive, Hash(external))), "both original sides survive the resolved install");
            }
        }
        static void FolderReadSetTests(PortableFs fs, string scratch)
        {
            var root = Path.Combine(scratch, "read-set-project"); Directory.CreateDirectory(root);
            string diskManifest = Path.Combine(root, ManifestName), diskSheet = Path.Combine(root, SheetName);
            string manifest = SheetManifest(), sheet = Head("schematic", SheetId);
            File.WriteAllText(diskManifest, manifest); File.WriteAllText(diskSheet, sheet);
            using (var p = new FolderProject(fs, root, ManifestName, point =>
            {
                if (point == "after-stage-dir-sync") File.AppendAllText(diskManifest, Line(new Map { ["kind"] = "tag", ["id"] = "external" }));
            }))
            {
                p.Detect();
                string lease = (string)((Map)p.AcquireLease())["lease"];
                p.Read(lease, new List<object> { SheetName });
                if (fs.ReadHandlesPreventChanges)
                {
                    bool busy = false;
                    try { File.AppendAllText(diskSheet, " "); } catch (IOException) { busy = true; }
                    Check(busy && p.VerifyLease(lease), "the Windows saved snapshot holds its observed file against outside writers");
                }
                else
                {
                    File.AppendAllText(diskSheet, " ");
                    Throws(() => p.VerifyLease(lease), "changed on disk", "MCP verify detects an outside edit during its read lease");
                }
                p.Release(lease); File.WriteAllText(diskSheet, sheet);
                var e = new Map { ["path"] = SheetName, ["expected"] = FolderFormat.Sha(Encoding.UTF8.GetBytes(sheet)), ["text"] = sheet + Line(new Map { ["kind"] = "text", ["id"] = "a" }) };
                var request = new Map { ["projectId"] = "p1", ["manifest"] = ManifestName, ["plan"] = new List<object> { e } };
                var set = new Map { [ManifestName] = FolderFormat.Sha(Encoding.UTF8.GetBytes(manifest)) };
                Throws(() => p.Commit(request, out _, set), "changed on disk", "MCP commit rechecks an unchanged dependency immediately before publishing");
                Check(!File.Exists(Path.Combine(root, ".waffle", "journal", "active")) && File.ReadAllText(diskSheet) == sheet, "a failed read-set check leaves the authored edit uncommitted");
            }
        }
        static void FolderFirstSaveRecovery(PortableFs fs, string scratch)
        {
            var root = Path.Combine(scratch, "new-folder-test"); Directory.CreateDirectory(root);
            using (var p = new FolderProject(fs, root, ManifestName, point => { if (point == "after-commit-sync") throw new IOException("test stop"); }))
            {
                var doc = new Map { ["path"] = SheetName, ["expected"] = null, ["text"] = Head("schematic", SheetId) };
                var manifest = new Map { ["path"] = ManifestName, ["expected"] = null, ["text"] = SheetManifest() };
                Throws(() => p.Commit(new Map { ["manifest"] = ManifestName, ["projectId"] = "p1", ["plan"] = new List<object> { doc, manifest } }, out _), "test stop", "first save stopped after its durable descriptor");
            }
            var name = FolderProject.SelectedManifest(fs, root);
            using (var p = new FolderProject(fs, root, name))
            {
                p.Recover();
                Check(name == ManifestName && p.Detect() && File.Exists(Path.Combine(root, SheetName)), "choosing a first-save folder can recover before a manifest is installed");
            }
            FolderMcpTests(fs, scratch);
            FolderOpenChildTests(fs, scratch);
        }
        static void FolderOpenChildTests(PortableFs fs, string scratch)
        {
            group = "folderOpenChild";
            var root = Path.Combine(scratch, "open-child-parent");
            var cardDir = Path.Combine(root, "Card");
            var copyDir = Path.Combine(root, "Copy");
            var outsideDir = Path.Combine(scratch, "open-child-outside");
            Directory.CreateDirectory(cardDir); Directory.CreateDirectory(copyDir); Directory.CreateDirectory(outsideDir);
            var parentManifest = Path.Combine(root, "Product.waffle");
            var cardManifest = Path.Combine(cardDir, "Card.waffle");
            var cardSheet = Path.Combine(cardDir, "Main.wsch");
            var cardManifestText = Head("project", "c1") + Line(new Map { ["kind"] = "document", ["docKind"] = "schematic", ["id"] = "s1", ["name"] = "Main", ["path"] = "Main.wsch" });
            var cardSheetText = Head("schematic", "s1");
            File.WriteAllText(parentManifest, Head("project", "p1"));
            File.WriteAllText(cardManifest, cardManifestText);
            File.WriteAllText(cardSheet, cardSheetText);
            File.WriteAllText(Path.Combine(copyDir, "Copy.waffle"), Head("project", "p1"));
            File.WriteAllText(Path.Combine(outsideDir, "Outside.waffle"), Head("project", "out1"));

            var ui = new FakeUi(); var git = new FakePickerGit(); var host = new Host(fs, ui, git, scratch, testTranslators);
            int id = 800;
            Map SendRaw(string action, Map fields = null)
            {
                var r = fields ?? new Map(); r["action"] = action; r["id"] = ++id;
                host.Receive(Policy.PageUri, Json.Write(r));
                lock (ui.Posts) return ui.Posts.Last(p => Equals(FolderFormat.Get(p, "id"), (double)id));
            }
            string ErrorCode(Map reply) => reply["result"] is Map m && m.TryGetValue("code", out var c) ? c as string : null;
            host.OpenAtStartup(parentManifest);
            var opened = (Map)((List<object>)SendRaw("open")["result"])[0];
            var parentGrant = (string)((Map)opened["folderProject"])["grant"];
            Check(Equals(SendRaw("folderAdopt", new Map { ["grant"] = parentGrant })["result"], true), "parent folder adopted");

            // Happy path: open child, read manifest + sheet, verify child untouched and parent still adopted.
            var childReply = SendRaw("folderOpenChild", new Map { ["grant"] = parentGrant, ["path"] = "Card/Card.waffle", ["projectId"] = "c1" });
            Check(childReply["error"] == null && childReply["result"] is Map, "folderOpenChild opens a direct child");
            var childInfo = (Map)childReply["result"];
            var childGrant = (string)childInfo["grant"];
            Check(Equals(childInfo["manifest"], "Card.waffle") && Equals(childInfo["name"], "Card") && childInfo["draftScope"] is string,
                "folderOpenChild returns chooseProjectFolder selection shape");
            var lease = (string)((Map)SendRaw("folderReadLease", new Map { ["grant"] = childGrant })["result"])["lease"];
            var read = (Map)SendRaw("folderRead", new Map { ["grant"] = childGrant, ["lease"] = lease, ["paths"] = new[] { "Card.waffle", "Main.wsch" } })["result"];
            Check(((List<object>)read["files"]).Count == 2, "child grant reads manifest and sheet");
            Check(Equals(SendRaw("folderRelease", new Map { ["grant"] = childGrant, ["lease"] = lease })["result"], true), "child grant releases lease");
            Check(!Directory.Exists(Path.Combine(cardDir, ".waffle")), "reading a child leaves no .waffle directory");

            // Strict read-only enforcement on child grant.
            foreach (var forbidden in new[] {
                new Map { ["action"] = "folderAdopt", ["grant"] = childGrant },
                new Map { ["action"] = "folderCommit", ["grant"] = childGrant, ["manifest"] = "Card.waffle", ["projectId"] = "c1", ["plan"] = new List<object>() },
                new Map { ["action"] = "folderResolve", ["grant"] = childGrant },
                new Map { ["action"] = "folderLocalState", ["grant"] = childGrant },
                new Map { ["action"] = "folderLocalState", ["grant"] = childGrant, ["localState"] = new Map { ["a"] = 1 } },
                new Map { ["action"] = "folderStatus", ["grant"] = childGrant },
                new Map { ["action"] = "folderConflict", ["grant"] = childGrant },
                new Map { ["action"] = "folderConflictRead", ["grant"] = childGrant },
                new Map { ["action"] = "folderPickAsset", ["grant"] = childGrant, ["ownerId"] = "s1" },
                new Map { ["action"] = "folderStageAsset", ["grant"] = childGrant },
                new Map { ["action"] = "folderDropAsset", ["grant"] = childGrant },
                new Map { ["action"] = "folderReadAsset", ["grant"] = childGrant },
                new Map { ["action"] = "folderDraftAssetProof", ["grant"] = childGrant },
                new Map { ["action"] = "folderRestoreDraftAsset", ["grant"] = childGrant },
                new Map { ["action"] = "notebookTransfer", ["grant"] = childGrant },
                new Map { ["action"] = "folderOpenChild", ["grant"] = childGrant, ["path"] = "Sub/Sub.waffle", ["projectId"] = "sub1" },
                new Map { ["action"] = "gitQuery", ["token"] = childGrant, ["op"] = "refs", ["args"] = new Map() },
                new Map { ["action"] = "collabLocks", ["grant"] = childGrant }
            })
            {
                string act = (string)forbidden["action"];
                forbidden.Remove("action");
                var reply = SendRaw(act, forbidden);
                Check(reply["error"] != null, "child grant refuses " + act);
            }
            Check(host.DesignPath == parentManifest, "parent grant remains adopted after child refusals");
            Check(Equals(SendRaw("folderClose", new Map { ["grant"] = childGrant })["result"], true), "child grant closes cleanly");
            Check(host.DesignPath == parentManifest, "closing a child leaves parent adopted");

            // Structured error codes.
            var wrong = SendRaw("folderOpenChild", new Map { ["grant"] = parentGrant, ["path"] = "Card/Card.waffle", ["projectId"] = "other" });
            Check(wrong["error"] != null && ErrorCode(wrong) == "wrong-project", "mismatched projectId returns wrong-project");
            var own = SendRaw("folderOpenChild", new Map { ["grant"] = parentGrant, ["path"] = "Copy/Copy.waffle", ["projectId"] = "p1" });
            Check(own["error"] != null && ErrorCode(own) == "own-project", "Save-As copy of parent returns own-project");
            var missing = SendRaw("folderOpenChild", new Map { ["grant"] = parentGrant, ["path"] = "Missing/Card.waffle", ["projectId"] = "c1" });
            Check(missing["error"] != null && ErrorCode(missing) == "not-found", "missing child returns not-found");
            var escape = SendRaw("folderOpenChild", new Map { ["grant"] = parentGrant, ["path"] = "../open-child-outside/Outside.waffle", ["projectId"] = "out1" });
            Check(escape["error"] != null && ErrorCode(escape) == "no-access", "parent traversal returns no-access");

            // Open-grant cap (1 parent + 7 children = 8; 8th child refused; closing one frees slot).
            var held = new List<string>();
            for (int i = 0; i < 7; i++)
            {
                var r = SendRaw("folderOpenChild", new Map { ["grant"] = parentGrant, ["path"] = "Card/Card.waffle", ["projectId"] = "c1" });
                Check(r["error"] == null, "child grant " + (i + 1) + " opens within cap");
                held.Add((string)((Map)r["result"])["grant"]);
            }
            var capped = SendRaw("folderOpenChild", new Map { ["grant"] = parentGrant, ["path"] = "Card/Card.waffle", ["projectId"] = "c1" });
            Check(capped["error"] != null && ErrorCode(capped) == "no-access", "8th child grant hits open-grant cap");
            SendRaw("folderClose", new Map { ["grant"] = held[0] }); held.RemoveAt(0);
            var reopened = SendRaw("folderOpenChild", new Map { ["grant"] = parentGrant, ["path"] = "Card/Card.waffle", ["projectId"] = "c1" });
            Check(reopened["error"] == null, "closing a child frees a grant slot");
            held.Add((string)((Map)reopened["result"])["grant"]);
            // A child goes with its parent: the ones that are open, and one that is still opening, which is answered.
            foreach (var g in held.Skip(1)) SendRaw("folderClose", new Map { ["grant"] = g });
            var opening = new Queue<Action>();
            ui.ScheduleBackground = opening.Enqueue;
            host.Receive(Policy.PageUri, Msg("id", ++id, "action", "folderOpenChild", "grant", parentGrant, "path", "Card/Card.waffle", "projectId", "c1"));
            host.Receive(Policy.PageUri, Msg("action", "clearGitProject"));
            while (opening.Count > 0) opening.Dequeue()();
            ui.ScheduleBackground = null;
            var late = ui.Posts.SingleOrDefault(p => Equals(FolderFormat.Get(p, "id"), (double)id));
            Check(late?["error"] != null && ErrorCode(late) == "no-access", "a child whose parent closed while it was opening is refused");
            Check(SendRaw("folderReadLease", new Map { ["grant"] = held[0] })["error"] != null, "leaving the project closes its children");
            host.Closing();
        }
        sealed class BrokenWriter : TextWriter
        {
            public override Encoding Encoding => new UTF8Encoding(false);
            public override void WriteLine(string value) => throw new IOException("broken pipe");
        }
        static void FolderMcpTests(PortableFs fs, string scratch)
        {
            // Un-installed first-save manifest path recovers cleanly through FolderMcp.Run.
            var recoverRoot = Path.Combine(scratch, "mcp-first-save"); Directory.CreateDirectory(recoverRoot);
            using (var p = new FolderProject(fs, recoverRoot, ManifestName, point => { if (point == "after-commit-sync") throw new IOException("stop"); }))
            {
                var doc = new Map { ["path"] = SheetName, ["expected"] = null, ["text"] = Head("schematic", SheetId) };
                var manifest = new Map { ["path"] = ManifestName, ["expected"] = null, ["text"] = SheetManifest() };
                Throws(() => p.Commit(new Map { ["manifest"] = ManifestName, ["projectId"] = "p1", ["plan"] = new List<object> { doc, manifest } }, out _), "stop", "MCP first save stopped before manifest install");
            }
            var missingManifest = Path.Combine(recoverRoot, ManifestName);
            Check(!File.Exists(missingManifest), "manifest is not yet installed before MCP recovery");
            using (var input = new StringReader("{\"op\":\"recover\"}\n"))
            using (var output = new StringWriter { NewLine = "\n" })
            {
                // Pass lower-cased manifest name to verify FolderMcp adopts the journal's exact casing before recovery.
                Check(FolderMcp.Run(fs, Path.Combine(recoverRoot, ManifestName.ToLowerInvariant()), input, output) == 0, "FolderMcp accepts un-installed first-save manifest path regardless of case");
                var lines = output.ToString().Split(new[] { '\n' }, StringSplitOptions.RemoveEmptyEntries);
                Check(lines.Length == 2 && Equals(((Map)Json.Parse(lines[0]))["manifest"], ManifestName) && File.Exists(missingManifest), "FolderMcp recovers first-save manifest with exact journal basename");
            }

            // Non-ASCII manifest round-trips as UTF-8 without BOM and LF line endings, and a broken stdout pipe exits cleanly.
            var uniRoot = Path.Combine(scratch, "mcp-unicode"); Directory.CreateDirectory(uniRoot);
            const string uniName = "M\u00fcller-\u03a9.waffle";
            File.WriteAllText(Path.Combine(uniRoot, uniName), SheetManifest(), new UTF8Encoding(false));
            File.WriteAllText(Path.Combine(uniRoot, SheetName), Head("schematic", SheetId), new UTF8Encoding(false));
            using (var mem = new MemoryStream())
            {
                var utf8 = new UTF8Encoding(false);
                using (var input = new StringReader(""))
                using (var output = new StreamWriter(mem, utf8, 1024, leaveOpen: true) { NewLine = "\n" })
                    Check(FolderMcp.Run(fs, Path.Combine(uniRoot, uniName), input, output) == 0, "FolderMcp handles non-ASCII manifest");
                var bytes = mem.ToArray();
                Check(!(bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF), "FolderMcp writes no UTF-8 BOM");
                Check(!bytes.Contains((byte)'\r'), "FolderMcp writes LF line endings");
                Check(Equals(((Map)Json.Parse(utf8.GetString(bytes).Trim()))["manifest"], uniName), "FolderMcp preserves non-ASCII manifest in UTF-8 JSON");
            }
            using (var input = new StringReader(""))
            using (var broken = new BrokenWriter())
                Check(FolderMcp.Run(fs, Path.Combine(uniRoot, uniName), input, broken) == 0, "FolderMcp exits cleanly when stdout breaks");
        }

        sealed class FakeSharedBuffer : ISharedBuffer
        {
            public readonly byte[] Bytes;
            public int Position;
            public bool Disposed;
            public long Size => Bytes.Length;
            public FakeSharedBuffer(long size) { Bytes = new byte[(int)size]; }
            public void Write(byte[] buffer, int offset, int count)
            {
                Buffer.BlockCopy(buffer, offset, Bytes, Position, count);
                Position += count;
            }
            public void Dispose() { Disposed = true; }
        }

        sealed class FakeSharedUi : FakeUi, ISharedBufferUi
        {
            public bool AllowShared = true;
            public readonly List<FakeSharedBuffer> Created = new List<FakeSharedBuffer>();
            public readonly List<(byte[] Bytes, Map Meta)> Posted = new List<(byte[] Bytes, Map Meta)>();
            public ISharedBuffer CreateSharedBuffer(long size, CancellationToken cancel)
            {
                if (!AllowShared || cancel.IsCancellationRequested) return null;
                var buf = new FakeSharedBuffer(size);
                Created.Add(buf);
                return buf;
            }
            public bool PostSharedBuffer(ISharedBuffer buffer, string additionalDataAsJson)
            {
                var fake = (FakeSharedBuffer)buffer;
                Posted.Add((fake.Bytes.ToArray(), (Map)Json.Parse(additionalDataAsJson)));
                fake.Dispose();
                return true;
            }
        }

        static void FolderStreamingAndSharedBufferTests(PortableFs fs, string scratch)
        {
            group = "streaming splice and shared buffer";
            var root = Path.Combine(scratch, "streaming-folder");
            Directory.CreateDirectory(root);
            const string boardName = "Large.wpcb", boardId = "b-large";
            string manifestText = Head("project", "p-stream") +
                Line(new Map { ["kind"] = "document", ["docKind"] = "pcb", ["id"] = boardId, ["name"] = "Large", ["path"] = boardName });
            var sb = new StringBuilder(3 * 1024 * 1024);
            string headerLine = Head("pcb", boardId);
            sb.Append(headerLine);
            for (int i = 0; i < 30000; i++)
                sb.Append("{\"kind\":\"via\",\"id\":\"v").Append(i.ToString("D5")).Append("\",\"x\":").Append(i).Append(",\"y\":123456,\"net\":\"GND\",\"pad\":\"0123456789abcdef\"}\n");
            string initialBoard = sb.ToString();
            byte[] initialBytes = FolderFormat.Utf8.GetBytes(initialBoard);
            string initialHash = FolderFormat.Sha(initialBytes);
            File.WriteAllText(Path.Combine(root, ManifestName), manifestText, new UTF8Encoding(false));
            File.WriteAllBytes(Path.Combine(root, boardName), initialBytes);

            // 1. Streaming splice across chunk boundaries with multi-byte UTF-8 and surrogate pairs.
            using (var p = new FolderProject(fs, root, ManifestName))
            {
                p.Detect();
                int offset1 = FolderFormat.Utf8.GetByteCount(headerLine);
                string firstRec = "{\"kind\":\"via\",\"id\":\"v00000\",\"x\":0,\"y\":123456,\"net\":\"GND\",\"pad\":\"0123456789abcdef\"}\n";
                int remove1 = FolderFormat.Utf8.GetByteCount(firstRec);
                // Insert > 40 KiB with a surrogate pair straddling the 16,384-char encoder chunk boundary (16383 / 16384).
                const string insertPrefix = "{\"kind\":\"label\",\"id\":\"l1\",\"text\":\"";
                string bigInsert = insertPrefix + new string('a', 16383 - insertPrefix.Length) + "\uD83D\uDE80\u00E9\u03A9" + new string('b', 20000) + "\"}\n";
                Check(bigInsert[16383] == '\uD83D' && bigInsert[16384] == '\uDE80', "surrogate pair straddles 16K encoder chunk boundary");
                int offset2 = initialBytes.Length - 200;
                string insert2 = "{\"kind\":\"via\",\"id\":\"v-end\",\"x\":999}\n";
                var edits = new List<object>
                {
                    new Map { ["offset"] = (double)offset1, ["remove"] = (double)remove1, ["insert"] = bigInsert },
                    new Map { ["offset"] = (double)offset2, ["remove"] = 0d, ["insert"] = insert2 }
                };
                // Independent reference bytes & SHA-256.
                byte[] ins1Bytes = FolderFormat.Utf8.GetBytes(bigInsert);
                byte[] ins2Bytes = FolderFormat.Utf8.GetBytes(insert2);
                byte[] expectedBytes;
                using (var refMem = new MemoryStream())
                {
                    refMem.Write(initialBytes, 0, offset1);
                    refMem.Write(ins1Bytes, 0, ins1Bytes.Length);
                    refMem.Write(initialBytes, offset1 + remove1, offset2 - (offset1 + remove1));
                    refMem.Write(ins2Bytes, 0, ins2Bytes.Length);
                    refMem.Write(initialBytes, offset2, initialBytes.Length - offset2);
                    expectedBytes = refMem.ToArray();
                }
                string expectedHash = FolderFormat.Sha(expectedBytes);

                var commitReq = new Map
                {
                    ["manifest"] = ManifestName,
                    ["projectId"] = "p-stream",
                    ["plan"] = new List<object>
                    {
                        new Map
                        {
                            ["path"] = boardName,
                            ["expected"] = initialHash,
                            ["splice"] = new Map { ["base"] = initialHash, ["edits"] = edits }
                        }
                    }
                };
                var committed = (Map)p.Commit(commitReq, out var apply);
                Check((bool)committed["saved"] && (string)((Map)committed["hashes"])[boardName] == expectedHash,
                    "streaming splice computes exact SHA-256 for multi-MiB file with surrogate-boundary UTF-8");
                apply();
                byte[] onDisk = File.ReadAllBytes(Path.Combine(root, boardName));
                Check(onDisk.SequenceEqual(expectedBytes), "streaming splice installs exact bytes on disk");

                // Stale base hash is rejected as conflict.
                Throws(() => p.Commit(commitReq, out _), "changed on disk", "streaming splice rejects stale base digest");

                // Out-of-range splice offset against a matching base hash is rejected as invalid (HostError),
                // whereas an externally truncated file on disk must surface as FolderConflict.
                var outOfRangeReq = new Map
                {
                    ["manifest"] = ManifestName,
                    ["projectId"] = "p-stream",
                    ["plan"] = new List<object>
                    {
                        new Map
                        {
                            ["path"] = boardName,
                            ["expected"] = expectedHash,
                            ["splice"] = new Map
                            {
                                ["base"] = expectedHash,
                                ["edits"] = new List<object> { new Map { ["offset"] = (double)(expectedBytes.Length + 10), ["remove"] = 0d, ["insert"] = "" } }
                            }
                        }
                    }
                };
                Throws(() => p.Commit(outOfRangeReq, out _), "length or offset", "out-of-range offset against matching base throws invalid");

                string shrunkBoard = headerLine + "{\"kind\":\"via\",\"id\":\"v0\"}\n";
                File.WriteAllText(Path.Combine(root, boardName), shrunkBoard, new UTF8Encoding(false));
                bool caughtConflict = false;
                try
                {
                    p.Commit(new Map
                    {
                        ["manifest"] = ManifestName,
                        ["projectId"] = "p-stream",
                        ["plan"] = new List<object>
                        {
                            new Map
                            {
                                ["path"] = boardName,
                                ["expected"] = expectedHash,
                                ["splice"] = new Map
                                {
                                    ["base"] = expectedHash,
                                    ["edits"] = new List<object> { new Map { ["offset"] = (double)(expectedBytes.Length - 10), ["remove"] = 5d, ["insert"] = "" } }
                                }
                            }
                        }
                    }, out _);
                }
                catch (FolderConflict fc) { caughtConflict = fc.Target == boardName; }
                Check(caughtConflict, "externally shrunk file reports FolderConflict instead of invalid offset");
                File.WriteAllBytes(Path.Combine(root, boardName), expectedBytes);

                // 2. Large streamed text + asset owner validation on a large (> 100 KiB) owner file.
                var png = Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZFcAAAAASUVORK5CYII=");
                Map stagedAsset;
                using (var ms = new MemoryStream(png, false)) stagedAsset = (Map)p.StageAsset(boardId, "image/png", ms);
                var assetRef = (Map)stagedAsset["assetRef"];
                string assetPath = "assets/" + assetRef["sha256"];
                string largeTextWithAsset = headerLine + new string(' ', 0) +
                    string.Concat(Enumerable.Range(0, 1500).Select(k => "{\"kind\":\"via\",\"id\":\"t" + k + "\",\"x\":" + k + ",\"pad\":\"0123456789abcdef0123456789abcdef\"}\n")) +
                    Line(new Map { ["kind"] = "image", ["id"] = "img1", ["asset"] = assetRef });
                Check(largeTextWithAsset.Length > 100000, "test text payload exceeds streaming threshold");
                var textCommit = (Map)p.Commit(new Map
                {
                    ["manifest"] = ManifestName,
                    ["projectId"] = "p-stream",
                    ["plan"] = new List<object>
                    {
                        new Map { ["path"] = assetPath, ["expected"] = null, ["assetToken"] = stagedAsset["assetToken"] },
                        new Map { ["path"] = boardName, ["expected"] = expectedHash, ["text"] = largeTextWithAsset }
                    }
                }, out apply);
                string textHash = FolderFormat.Sha(FolderFormat.Utf8.GetBytes(largeTextWithAsset));
                Check((string)((Map)textCommit["hashes"])[boardName] == textHash, "large streamed text + asset owner check commits cleanly");
                apply();
                Check(File.ReadAllText(Path.Combine(root, boardName), new UTF8Encoding(false)) == largeTextWithAsset, "large streamed text matches on disk");

                // 3. Large streamed base64 data payload commits cleanly without full-file byte[] allocation.
                string b64Raw = Convert.ToBase64String(expectedBytes);
                var dataCommit = (Map)p.Commit(new Map
                {
                    ["manifest"] = ManifestName,
                    ["projectId"] = "p-stream",
                    ["plan"] = new List<object>
                    {
                        new Map { ["path"] = boardName, ["expected"] = textHash, ["data"] = b64Raw }
                    }
                }, out apply);
                Check((string)((Map)dataCommit["hashes"])[boardName] == expectedHash, "large streamed base64 data computes exact digest");
                apply();
                Check(File.ReadAllBytes(Path.Combine(root, boardName)).SequenceEqual(expectedBytes), "large streamed base64 data installs exact bytes");
            }

            // 4. SharedBuffer transport through Host.Receive("folderRead") for mixed small + large files.
            var ui = new FakeSharedUi();
            var host = new Host(fs, ui, new FakeGit(), Path.Combine(scratch, "shared-support"), testTranslators);
            int id = 900;
            Map Call(string action, Map fields = null)
            {
                var r = fields ?? new Map(); r["action"] = action; r["id"] = ++id;
                host.Receive(Policy.PageUri, Json.Write(r));
                lock (ui.Posts) return ui.Posts.Last(p => Equals(FolderFormat.Get(p, "id"), (double)id));
            }
            host.OpenAtStartup(Path.Combine(root, ManifestName));
            var openReply = Call("open");
            var opened = (Map)((List<object>)openReply["result"])[0];
            string grant = (string)((Map)opened["folderProject"])["grant"];
            string lease = (string)((Map)Call("folderReadLease", new Map { ["grant"] = grant })["result"])["lease"];
            var readReply = Call("folderRead", new Map { ["grant"] = grant, ["lease"] = lease, ["paths"] = new[] { ManifestName, boardName } });
            var files = (List<object>)((Map)readReply["result"])["files"];
            var manifestRow = (Map)files[0];
            var boardRow = (Map)files[1];
            byte[] boardDisk = File.ReadAllBytes(Path.Combine(root, boardName));
            Check(manifestRow.ContainsKey("data") && !manifestRow.ContainsKey("__sharedBuffer"), "small manifest stays inline base64");
            Check(!boardRow.ContainsKey("data") && Equals(boardRow["__sharedBuffer"], 0d) && Equals(boardRow["sha256"], FolderFormat.Sha(boardDisk)),
                "large board uses shared buffer reference without base64 JSON payload");
            Check(ui.Posted.Count == 1 && ui.Posted[0].Bytes.SequenceEqual(boardDisk) &&
                Equals(ui.Posted[0].Meta["type"], "folderReadBuffer") && Equals(ui.Posted[0].Meta["id"], (double)id) && Equals(ui.Posted[0].Meta["index"], 0d),
                "shared buffer carries exact file bytes and matching request metadata");
            Check(ui.Created.All(b => b.Disposed), "host disposes shared buffer immediately after posting");

            // Fallback to Base64 JSON when CreateSharedBuffer returns null.
            ui.AllowShared = false;
            var fallbackReply = Call("folderRead", new Map { ["grant"] = grant, ["lease"] = lease, ["paths"] = new[] { boardName } });
            var fallbackRow = (Map)((List<object>)((Map)fallbackReply["result"])["files"])[0];
            Check(!fallbackRow.ContainsKey("__sharedBuffer") && Convert.FromBase64String((string)fallbackRow["data"]).SequenceEqual(boardDisk),
                "folderRead falls back to Base64 JSON when shared buffers are unavailable");

            // Error midway through batch disposes already-allocated shared buffers without posting them.
            ui.AllowShared = true;
            int postedBefore = ui.Posted.Count;
            var errorReply = Call("folderRead", new Map { ["grant"] = grant, ["lease"] = lease, ["paths"] = new[] { boardName, "Missing.wsch" } });
            Check(errorReply["error"] != null && ui.Posted.Count == postedBefore && ui.Created.All(b => b.Disposed),
                "failed batch read disposes allocated shared buffers without posting");

            Call("folderRelease", new Map { ["grant"] = grant, ["lease"] = lease });
            host.Closing();
        }
    }
}
