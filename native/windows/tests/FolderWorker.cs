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
        static readonly HashSet<string> HostActions = new HashSet<string> { "folderStatus", "folderConflict", "folderResolve", "folderRead", "folderOpenChild" };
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
                    if (error != null)
                    {
                        var fail = new Map { ["error"] = error };
                        if (result is Map rm && rm.TryGetValue("code", out var code) && code is string) fail["code"] = code;
                        Output(fail);
                        return 1;
                    }
                    if (result != null) Output(result);
                    return result != null ? 0 : 1;
                }
                bool creating = args[3] == "create", openReadOnly = args[3] == "open-readonly";
                if (creating) Directory.CreateDirectory(args[1]);
                // A child is opened from the manifest that the case names: its folder may hold a second one.
                ui.Saves.Enqueue(args[3] == "folderOpenChild" ? Path.Combine(args[1], args[2]) : args[1]);
                var choose = new Map { ["action"] = "chooseProjectFolder", ["mode"] = creating ? "create" : "open" };
                if (creating) choose["name"] = args[2];
                if (openReadOnly) choose["readOnly"] = true;
                var chosen = Send(choose);
                if (creating || args[3] == "open" || chosen.TryGetValue("error", out var refused) && refused != null || !(chosen.TryGetValue("result", out var opened) && opened is Map)) return Answer(chosen);
                var grant = ((Map)opened)["grant"];
                var request = Json.Parse(Console.In.ReadToEnd()) as Map ?? new Map();
                if (openReadOnly)
                {
                    var roInfo = new Map((Map)opened);
                    if (Equals(FolderFormat.Get(request, "probeRefused"), true))
                    {
                        foreach (var probe in new[] {
                            new Map { ["action"] = "folderAdopt", ["grant"] = grant },
                            new Map { ["action"] = "folderCommit", ["grant"] = grant, ["manifest"] = roInfo["manifest"], ["projectId"] = "p1", ["plan"] = new List<object>() },
                            new Map { ["action"] = "folderLocalState", ["grant"] = grant }
                        })
                        {
                            var pr = Send(probe);
                            var pcode = pr.TryGetValue("result", out var rr) && rr is Map rm && rm.TryGetValue("code", out var c) ? c as string : null;
                            if (!pr.TryGetValue("error", out var pe) || pe == null || pcode != "no-access")
                            {
                                Output(new Map { ["error"] = "Read-only open unexpectedly allowed " + probe["action"] });
                                return 1;
                            }
                        }
                        roInfo["refusedAll"] = true;
                    }
                    Send(new Map { ["action"] = "folderClose", ["grant"] = grant });
                    Output(roInfo);
                    return 0;
                }
                if (args[3] == "folderOpenChild")
                {
                    Send(new Map { ["action"] = "folderAdopt", ["grant"] = grant });
                    if (request.TryGetValue("openMany", out var rawMany) && rawMany is double manyVal)
                    {
                        int many = (int)manyVal;
                        var childGrants = new List<object>();
                        string capCode = null;
                        for (int i = 0; i < many; i++)
                        {
                            var r = Send(new Map { ["action"] = "folderOpenChild", ["grant"] = grant,
                                ["path"] = FolderFormat.Get(request, "path"), ["projectId"] = FolderFormat.Get(request, "projectId") });
                            if (r.TryGetValue("error", out var e) && e != null)
                            {
                                capCode = r.TryGetValue("result", out var rr) && rr is Map rrm && rrm.TryGetValue("code", out var c) ? c as string : null;
                                break;
                            }
                            childGrants.Add(((Map)r["result"])["grant"]);
                        }
                        int openedCount = childGrants.Count;
                        bool reopened = false;
                        if (Equals(FolderFormat.Get(request, "closeOneThenOpen"), true) && childGrants.Count > 0)
                        {
                            var drop = childGrants[childGrants.Count - 1];
                            childGrants.RemoveAt(childGrants.Count - 1);
                            Send(new Map { ["action"] = "folderClose", ["grant"] = drop });
                            var r = Send(new Map { ["action"] = "folderOpenChild", ["grant"] = grant,
                                ["path"] = FolderFormat.Get(request, "path"), ["projectId"] = FolderFormat.Get(request, "projectId") });
                            if (!r.TryGetValue("error", out var e) || e == null) { childGrants.Add(((Map)r["result"])["grant"]); reopened = true; }
                        }
                        foreach (var cg in childGrants) Send(new Map { ["action"] = "folderClose", ["grant"] = cg });
                        Output(new Map { ["opened"] = openedCount, ["capCode"] = capCode, ["reopenedAfterClose"] = reopened });
                        return 0;
                    }
                    var openReply = Send(new Map { ["action"] = "folderOpenChild", ["grant"] = grant,
                        ["path"] = FolderFormat.Get(request, "path"), ["projectId"] = FolderFormat.Get(request, "projectId") });
                    if (openReply.TryGetValue("error", out var openErr) && openErr != null) return Answer(openReply);
                    var childInfo = new Map((Map)openReply["result"]);
                    var childGrant = childInfo["grant"];
                    try
                    {
                        if (request.TryGetValue("readPaths", out var rp) && rp is List<object> readPaths)
                        {
                            var leaseReply = Send(new Map { ["action"] = "folderReadLease", ["grant"] = childGrant });
                            if (leaseReply.TryGetValue("error", out var le) && le != null) return Answer(leaseReply);
                            var leaseId = ((Map)leaseReply["result"])["lease"];
                            var readReply = Send(new Map { ["action"] = "folderRead", ["grant"] = childGrant, ["lease"] = leaseId, ["paths"] = readPaths });
                            Send(new Map { ["action"] = "folderRelease", ["grant"] = childGrant, ["lease"] = leaseId });
                            if (readReply.TryGetValue("error", out var re) && re != null) return Answer(readReply);
                            childInfo["files"] = ((Map)readReply["result"])["files"];
                        }
                        if (request.TryGetValue("readImportSource", out var rawSpec) && rawSpec is Map spec)
                        {
                            var leaseReply = Send(new Map { ["action"] = "folderReadLease", ["grant"] = childGrant });
                            if (leaseReply.TryGetValue("error", out var le) && le != null) return Answer(leaseReply);
                            var leaseId = ((Map)leaseReply["result"])["lease"];
                            var srcReply = Send(new Map { ["action"] = "folderReadImportSource", ["grant"] = childGrant, ["lease"] = leaseId,
                                ["bindingPath"] = FolderFormat.Get(spec, "bindingPath"), ["inputId"] = FolderFormat.Get(spec, "inputId") });
                            Send(new Map { ["action"] = "folderRelease", ["grant"] = childGrant, ["lease"] = leaseId });
                            if (srcReply.TryGetValue("error", out var se) && se != null) return Answer(srcReply);
                            childInfo["importSource"] = srcReply["result"];
                        }
                        if (Equals(FolderFormat.Get(request, "probeRefused"), true))
                        {
                            var forbidden = new[] {
                                new Map { ["action"] = "folderAdopt", ["grant"] = childGrant },
                                new Map { ["action"] = "folderCommit", ["grant"] = childGrant, ["manifest"] = childInfo["manifest"], ["projectId"] = FolderFormat.Get(request, "projectId"), ["plan"] = new List<object>() },
                                new Map { ["action"] = "folderResolve", ["grant"] = childGrant },
                                new Map { ["action"] = "folderLocalState", ["grant"] = childGrant },
                                new Map { ["action"] = "folderLocalState", ["grant"] = childGrant, ["localState"] = new Map { ["activeDocument"] = "x" } },
                                new Map { ["action"] = "folderStatus", ["grant"] = childGrant },
                                new Map { ["action"] = "folderConflict", ["grant"] = childGrant },
                                new Map { ["action"] = "folderConflictRead", ["grant"] = childGrant },
                                new Map { ["action"] = "folderStageAsset", ["grant"] = childGrant },
                                new Map { ["action"] = "folderDropAsset", ["grant"] = childGrant },
                                new Map { ["action"] = "folderReadAsset", ["grant"] = childGrant },
                                new Map { ["action"] = "folderDraftAssetProof", ["grant"] = childGrant },
                                new Map { ["action"] = "folderRestoreDraftAsset", ["grant"] = childGrant },
                                new Map { ["action"] = "folderOpenChild", ["grant"] = childGrant, ["path"] = "Grandchild/Grandchild.waffle", ["projectId"] = "gc1" },
                                new Map { ["action"] = "gitQuery", ["token"] = childGrant, ["op"] = "refs", ["args"] = new Map() },
                                new Map { ["action"] = "collabLocks", ["grant"] = childGrant }
                            };
                            foreach (var probe in forbidden)
                            {
                                var pr = Send(probe);
                                if (!pr.TryGetValue("error", out var pe) || pe == null)
                                {
                                    Output(new Map { ["error"] = "Read-only child grant unexpectedly allowed " + probe["action"] });
                                    return 1;
                                }
                            }
                            childInfo["refusedAll"] = true;
                        }
                        if (Equals(FolderFormat.Get(request, "checkParent"), true))
                        {
                            var pl1 = Send(new Map { ["action"] = "folderReadLease", ["grant"] = grant });
                            var pr1 = Send(new Map { ["action"] = "folderRead", ["grant"] = grant, ["lease"] = ((Map)pl1["result"])["lease"], ["paths"] = new List<object> { args[2] } });
                            Send(new Map { ["action"] = "folderRelease", ["grant"] = grant, ["lease"] = ((Map)pl1["result"])["lease"] });
                            Send(new Map { ["action"] = "folderClose", ["grant"] = childGrant });
                            childGrant = null;
                            var pl2 = Send(new Map { ["action"] = "folderReadLease", ["grant"] = grant });
                            var pr2 = Send(new Map { ["action"] = "folderRead", ["grant"] = grant, ["lease"] = ((Map)pl2["result"])["lease"], ["paths"] = new List<object> { args[2] } });
                            Send(new Map { ["action"] = "folderRelease", ["grant"] = grant, ["lease"] = ((Map)pl2["result"])["lease"] });
                            childInfo["parentReadable"] = (pr1["error"] == null) && (pr2["error"] == null);
                        }
                        Output(childInfo);
                        return 0;
                    }
                    finally
                    {
                        if (childGrant != null) Send(new Map { ["action"] = "folderClose", ["grant"] = childGrant });
                    }
                }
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
            if (args[3] == "create" || args[3] == "open" || args[3] == "open-readonly" || HostActions.Contains(args[3])) return Session(args);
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
