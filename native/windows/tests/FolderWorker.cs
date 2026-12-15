// Invoked only by the format 2 transaction conformance harness. Fault controls are never linked into Waffle.exe.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;

namespace Waffle.Windows.Tests
{
    using Map = Dictionary<string, object>;

    static class FolderWorker
    {
        static string Option(string key) => Environment.GetEnvironmentVariable("WAFFLE_FOLDER_" + key);
        static void Event(string name)
        {
            if (Option("TRACE") == "1") { Console.Error.WriteLine(name); Console.Error.Flush(); }
            if (Option("PAUSE") == name)
            {
                var gate = Option("GATE");
                File.WriteAllText(gate + ".ready", name);
                for (int i = 0; !File.Exists(gate + ".resume"); i++)
                {
                    if (i > 3000) throw new IOException("The test gate timed out."); Thread.Sleep(10);
                }
            }
            if (Option("FAIL") == name) throw new IOException("Injected filesystem failure " + (Option("ERRNO") ?? "5") + " at " + name);
            if (Option("KILL") == name) { Process.GetCurrentProcess().Kill(); Thread.Sleep(Timeout.Infinite); }
        }
        static void Output(object value) { Console.WriteLine(Json.Write(value)); Console.Out.Flush(); }
        static void StageForSave(FolderProject project, Map request)
        {
            var bytes = Convert.FromBase64String(FolderFormat.Text(request, "attachment"));
            using (var selected = new MemoryStream(bytes, false))
            {
                var result = (Map)project.StageAsset(FolderFormat.Text(request, "ownerId"),
                    FolderFormat.Text(request, "mediaType"), selected);
                foreach (Map row in (List<object>)request["plan"])
                    if (Equals(FolderFormat.Text(row, "assetToken"), "test-token")) row["assetToken"] = result["assetToken"];
            }
        }
        // The page's messages through Host.Receive, as host-conformance sends them: chooseProjectFolder with the
        // folder picker answering args[1] (its New Folder button makes a missing folder; args[2] is the page's
        // suggested name), then one folder action on the granted folder.
        static readonly HashSet<string> HostActions = new HashSet<string> { "folderStatus", "folderConflict", "folderResolve", "folderRead" };
        static int Session(string[] args)
        {
            var ui = new FakeUi();
            var support = Path.Combine(Path.GetTempPath(), "waffle-conformance-" + Guid.NewGuid().ToString("N"));
            try
            {
                var host = new Host(new PortableFs(), ui, new FakeGit(), support, TranslatorFiles.Parse("[]"));
                int sent = 0;
                Map Send(Map request)
                {
                    request["id"] = (double)++sent;
                    host.Receive(Policy.PageUri, Json.Write(request));
                    // The reply carries the request's id; folderChanged and other events may follow it.
                    return ui.Posts.FirstOrDefault(p => p.TryGetValue("id", out var id) && Equals(id, request["id"])) ?? new Map();
                }
                int Answer(Map reply)
                {
                    reply.TryGetValue("error", out var error);
                    reply.TryGetValue("result", out var result);
                    if (error != null) { Output(new Map { ["error"] = error }); return 1; }
                    if (result != null) Output(result);
                    return result != null ? 0 : 1;
                }
                bool creating = args[3] == "create";
                if (creating) Directory.CreateDirectory(args[1]);
                ui.Saves.Enqueue(args[1]);
                var choose = new Map { ["action"] = "chooseProjectFolder", ["mode"] = creating ? "create" : "open" };
                if (creating) choose["name"] = args[2];
                var chosen = Send(choose);
                if (creating || args[3] == "open" || !(chosen.TryGetValue("result", out var opened) && opened is Map)) return Answer(chosen);
                var grant = ((Map)opened)["grant"];
                var request = Json.Parse(Console.In.ReadToEnd()) as Map ?? new Map();
                request["action"] = args[3];
                request["grant"] = grant;
                if (args[3] != "folderRead") return Answer(Send(request));
                var lease = Send(new Map { ["action"] = "folderReadLease", ["grant"] = grant });
                if (!(lease.TryGetValue("result", out var leased) && leased is Map)) return Answer(lease);
                request["lease"] = ((Map)leased)["lease"];
                int code = Answer(Send(request));
                Send(new Map { ["action"] = "folderRelease", ["grant"] = grant, ["lease"] = request["lease"] });
                return code;
            }
            finally { if (Directory.Exists(support)) Directory.Delete(support, true); }
        }
        internal static int Run(string[] args)
        {
            if (args[3] == "create" || args[3] == "open" || HostActions.Contains(args[3])) return Session(args);
            var fs = new PortableFs();
            using (var project = new FolderProject(fs, args[1], args[2], Event))
            {
                try
                {
                    var request = Json.Parse(Console.In.ReadToEnd()) as Map ?? throw FolderFormat.Invalid("request");
                    project.Detect();
                    switch (args[3])
                    {
                        case "read":
                            var lease = (string)((Map)project.AcquireLease())["lease"];
                            try { Output(project.Read(lease, FolderFormat.Get(request, "paths") as List<object>)); }
                            finally { project.Release(lease); }
                            break;
                        case "recover": project.Recover(); Output(project.Status()); break;
                        case "stage-save":
                            StageForSave(project, request);
                            goto case "commit";
                        case "commit":
                            var result = project.Commit(request, out var apply); Output(result); Event("acknowledged"); apply();
                            var status = (Map)project.Status(); Output(status); if ((string)status["state"] != "settled") return 2;
                            break;
                        default: throw FolderFormat.Invalid("operation");
                    }
                    return 0;
                }
                catch (Exception e) { var s = (Map)project.Status(); s["error"] = e.Message; Output(s); return 1; }
            }
        }
    }
}
