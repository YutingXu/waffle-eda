// A process opened for one explicitly named project. EOF releases every read lease.
// No app window, alternate project path, Git handle or general filesystem operation is exposed.
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace Waffle.Windows
{
    using Map = Dictionary<string, object>;

    internal static class FolderMcp
    {
        static bool Reply(TextWriter output, object packet)
        {
            try { output.WriteLine(Json.Write(packet)); output.Flush(); return true; }
            catch (Exception ex) when (ex is IOException || ex is ObjectDisposedException) { return false; }
        }
        static string Line(TextReader input)
        {
            var line = new StringBuilder();
            for (int c; (c = input.Read()) >= 0;)
            {
                if (c == '\n') return line.ToString();
                if (line.Length >= 400 * 1024 * 1024) throw FolderFormat.Invalid("request size");
                line.Append((char)c);
            }
            return line.Length == 0 ? null : line.ToString();
        }
        internal static int Run(IFolderPlatform fs, string selection, TextReader input, TextWriter output)
        {
            FolderProject p = null;
            try
            {
                string path = Path.GetFullPath(selection);
                bool directory = Directory.Exists(path);
                string root = directory ? path : Path.GetDirectoryName(path);
                string name = directory ? FolderProject.SelectedManifest(fs, path) : Path.GetFileName(path);
                p = new FolderProject(fs, root, name);
                if (!p.Detect() && !directory)
                {
                    // A committed first save may not have installed its manifest on disk yet; accept it when
                    // the active journal descriptor selects this exact manifest (matching case-insensitively on
                    // Windows, then adopting the journal's exact basename so ordinal recovery checks match).
                    if (File.Exists(path)) throw FolderFormat.Invalid("selected manifest");
                    string selected = FolderProject.SelectedManifest(fs, root);
                    if (!string.Equals(selected, name, StringComparison.OrdinalIgnoreCase))
                        throw FolderFormat.Invalid("selected manifest");
                    if (!string.Equals(selected, name, StringComparison.Ordinal))
                    {
                        p.Dispose();
                        name = selected;
                        p = new FolderProject(fs, root, name);
                    }
                }
                if (!Reply(output, new Map { ["manifest"] = name })) return 0;
                for (string line; (line = Line(input)) != null;)
                {
                    try
                    {
                        if (!(Json.Parse(line) is Map r)) throw FolderFormat.Invalid("request");
                        string lease = FolderFormat.Text(r, "lease");
                        object result;
                        switch (FolderFormat.Text(r, "op"))
                        {
                            case "acquire": result = p.AcquireLease(); break;
                            case "read": result = p.Read(lease, FolderFormat.Get(r, "paths") as List<object>); break;
                            case "verify": result = p.VerifyLease(lease, FolderFormat.Get(r, "readSet") as Map); break;
                            case "release": result = p.Release(lease); break;
                            case "recover": p.Recover(); result = p.Status(); break;
                            case "commit":
                                if (!(FolderFormat.Get(r, "request") is Map request)) throw FolderFormat.Invalid("commit request");
                                if (r.ContainsKey("readSet") && !(r["readSet"] is Map)) throw FolderFormat.Invalid("read set");
                                result = p.Commit(request, out var apply, FolderFormat.Get(r, "readSet") as Map);
                                // The receipt precedes apply. The next command waits for installation.
                                bool sent = Reply(output, new Map { ["result"] = result }); apply();
                                if (!sent) return 0;
                                continue;
                            default: throw FolderFormat.Invalid("MCP operation");
                        }
                        if (!Reply(output, new Map { ["result"] = result })) return 0;
                    }
                    catch (Exception ex) { if (!Error(p, ex, output)) return 0; }
                }
                return 0;
            }
            catch (Exception e) { Error(p, e, output); return 1; }
            finally { p?.Dispose(); }
        }
        static bool Error(FolderProject project, Exception e, TextWriter output)
        {
            var status = project?.Status() as Map ?? new Map { ["state"] = "recoveryPending", ["paths"] = Array.Empty<string>() };
            if (e is FolderConflict c) { status["state"] = "conflict"; status["paths"] = new[] { c.Target }; }
            status["message"] = e is HostError || e is IOException || e is JsonException ? e.Message : "The project operation failed.";
            return Reply(output, new Map { ["error"] = status });
        }
    }
}
