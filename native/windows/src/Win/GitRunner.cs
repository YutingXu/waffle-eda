// Runs native/git_head.py with an isolated Python (-I -B), as the macOS host does.
// Python is looked up by absolute path only (never the working directory), preferring the
// py.exe launcher, and skipping the Microsoft Store "python.exe" alias that opens the Store.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Waffle.Windows
{
    sealed class GitRunner : IGitRunner, IGitPickerReads, IArchiveRunner
    {
        static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
        readonly string script;
        readonly string workingFolder;
        PickerSession picker;

        public GitRunner(string root)
        {
            script = Path.Combine(root, "native", "git_head.py");
            workingFolder = root;
        }

        static string FindPython(out bool launcher)
        {
            launcher = false;
            var windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            var store = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "WindowsApps");
            var candidates = new List<string>();
            if (!string.IsNullOrEmpty(windows)) candidates.Add(Path.Combine(windows, "py.exe"));
            foreach (var folder in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
            {
                var dir = folder.Trim().Trim('"');
                if (dir.Length < 3 || dir.StartsWith(store, StringComparison.OrdinalIgnoreCase)) continue;
                try
                {
                    if (!Path.IsPathRooted(dir)) continue;
                    candidates.Add(Path.Combine(dir, "py.exe"));
                    candidates.Add(Path.Combine(dir, "python.exe"));
                    candidates.Add(Path.Combine(dir, "python3.exe"));
                }
                catch (ArgumentException) { continue; }
            }
            foreach (var c in candidates)
                if (File.Exists(c)) { launcher = Path.GetFileName(c).Equals("py.exe", StringComparison.OrdinalIgnoreCase); return c; }
            return null;
        }

        static string Quote(string argument)
        {
            // CommandLineToArgvW rules: quote, double the backslashes before a quote, escape quotes.
            if (argument.Length > 0 && argument.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return argument;
            var b = new StringBuilder("\"");
            int slashes = 0;
            foreach (char c in argument)
            {
                if (c == '\\') { slashes++; continue; }
                if (c == '"') { b.Append('\\', slashes * 2 + 1); b.Append('"'); slashes = 0; continue; }
                b.Append('\\', slashes); slashes = 0; b.Append(c);
            }
            b.Append('\\', slashes * 2).Append('"');
            return b.ToString();
        }

        public GitResult Run(IList<string> arguments) => Execute(script,arguments,null);
        public object Archive(string action, Dictionary<string,object> request)
        {
            if(ImportExportStore.Handles(action)||FindPython(out _)==null)return PortableArchive.Run(new WinFs(),action,request);
            var result=Execute(Path.Combine(workingFolder,"native","project_archive.py"),new[]{action},Json.Write(request));
            if(result.ExitCode!=0)throw new HostError(result.Errors.Trim());
            return Json.Parse(new UTF8Encoding(false,true).GetString(result.Output));
        }
        public Func<string, IList<string>, GitResult> Bind(string grant, string project, string op)
        {
            if (op != "refs" && op != "log") throw new ArgumentException("Unsupported picker operation.", nameof(op));
            if (picker == null || picker.Grant != grant || picker.Project != project)
            {
                picker?.Retire();
                picker = new PickerSession(grant, project, () => StartInfo(script, new[] { "--project", project, "--read-session" }));
            }
            var session = picker;
            return (args, oneShot) => session.Read(op, args, () => Run(oneShot));
        }

        public void Retire(string grant)
        {
            if (picker == null || picker.Grant != grant) return;
            picker.Retire();
            picker = null;
        }

        ProcessStartInfo StartInfo(string program, IList<string> arguments)
        {
            bool launcher;
            var python = FindPython(out launcher);
            if (python == null) throw new HostError("Revision review needs Python 3 and Git. Install Python from python.org, then try again.");
            var all = new List<string>();
            if (launcher) all.Add("-3");
            // -I ignores PYTHONUTF8/PYTHONIOENCODING, so pass -X utf8 for UTF-8 stdin/stderr on Windows.
            all.AddRange(new[] { "-X", "utf8", "-I", "-B", program });
            all.AddRange(arguments);
            var parts = new List<string>();
            foreach (var a in all) parts.Add(Quote(a));
            return new ProcessStartInfo(python, string.Join(" ", parts))
            {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = workingFolder,
                RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true,
                StandardErrorEncoding = Encoding.UTF8,
            };
        }

        GitResult Execute(string program,IList<string> arguments,string input)
        {
            using (var child = Process.Start(StartInfo(program, arguments)))
            {
                var errors = child.StandardError.ReadToEndAsync();
                var outputTask = Task.Run(() =>
                {
                    using (var memory = new MemoryStream())
                    {
                        child.StandardOutput.BaseStream.CopyTo(memory);
                        return memory.ToArray();
                    }
                });
                try
                {
                    if (input != null)
                    {
                        var bytes = Utf8.GetBytes(input);
                        child.StandardInput.BaseStream.Write(bytes, 0, bytes.Length);
                    }
                }
                catch (IOException) { /* child exited early; WaitForExit and errors carry the failure */ }
                finally
                {
                    try { child.StandardInput.Close(); } catch (IOException) { }
                }
                var output = outputTask.GetAwaiter().GetResult();
                child.WaitForExit();
                return new GitResult { ExitCode = child.ExitCode, Output = output, Errors = errors.GetAwaiter().GetResult() };
            }
        }

        sealed class PickerSession
        {
            const int RequestCap = 512 * 1024, ResponseCap = 64 * 1024 * 1024;
            const int IdleMilliseconds = 60_000;
            readonly object state = new object();
            readonly Func<ProcessStartInfo> startInfo;
            internal readonly string Grant, Project;
            Process child;
            Timer idle;
            long expires;
            bool busy, retired;

            internal PickerSession(string grant, string project, Func<ProcessStartInfo> startInfo)
            { Grant = grant; Project = project; this.startInfo = startInfo; }

            internal GitResult Read(string op, string args, Func<GitResult> oneShot)
            {
                var line = "[\"" + op + "\"," + args + "]\n";
                // The bridge preserves lone UTF-16 surrogates in ordinary JSON arguments.
                int length;
                try { length = Utf8.GetByteCount(line); }
                catch (EncoderFallbackException) { return Cold(oneShot); }
                if (length > RequestCap) return Cold(oneShot);

                Process process;
                bool inUse;
                lock (state)
                {
                    CheckCurrent();
                    inUse = busy;
                    if (!inUse) busy = true;
                    process = child;
                }
                if (inUse) return Cold(oneShot);

                GitResult result = null;
                try
                {
                    if (process == null) process = Start();
                    var bytes = Utf8.GetBytes(line);
                    var input = process.StandardInput.BaseStream;
                    input.Write(bytes, 0, bytes.Length);
                    input.Flush();
                    result = ReadFrame(process.StandardOutput.BaseStream);
                }
                catch (Exception error) when (error is IOException || error is InvalidOperationException ||
                    error is Win32Exception || error is JsonException || error is ArgumentException) { }
                finally { Finish(keep: result != null); }

                if (result == null) return Cold(oneShot);
                lock (state) CheckCurrent();
                return result;
            }

            GitResult Cold(Func<GitResult> oneShot)
            {
                lock (state) CheckCurrent();
                return oneShot();
            }

            void CheckCurrent()
            {
                if (retired) throw new HostError("The active project changed. Open revision review again.");
            }

            Process Start()
            {
                var info = startInfo();
                lock (state) CheckCurrent();
                var process = Process.Start(info) ?? throw new IOException("Could not start the Git picker helper.");
                bool current;
                lock (state)
                {
                    current = !retired;
                    if (current) child = process;
                }
                if (!current)
                {
                    Stop(process);
                    throw new HostError("The active project changed. Open revision review again.");
                }
                _ = DrainErrors(process.StandardError.BaseStream);
                return process;
            }

            static async Task DrainErrors(Stream errors)
            {
                try { await errors.CopyToAsync(Stream.Null).ConfigureAwait(false); }
                catch (Exception error) when (error is IOException || error is InvalidOperationException) { }
            }

            static GitResult ReadFrame(Stream output)
            {
                var buffer = new byte[8192];
                using (var frame = new MemoryStream())
                {
                    int count;
                    while ((count = output.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        if (frame.Length + count > ResponseCap) return null;
                        int end = Array.IndexOf(buffer, (byte)'\n', 0, count);
                        if (end < 0) { frame.Write(buffer, 0, count); continue; }
                        // The helper emits one line per request and waits before sending another.
                        if (end != count - 1 || frame.Length + end < 2) return null;
                        frame.Write(buffer, 0, end);
                        var data = frame.GetBuffer();
                        if (data[0] != '+' && data[0] != '-') return null;
                        var value = Json.Parse(Utf8.GetString(data, 1, (int)frame.Length - 1));
                        if (data[0] == '+' && value is Dictionary<string, object> listing) return new GitResult { Listing = listing };
                        if (data[0] == '-' && value is string error) return new GitResult { ExitCode = 1, Errors = error };
                        return null;
                    }
                    return null;
                }
            }

            void Finish(bool keep)
            {
                Process stop = null;
                lock (state)
                {
                    busy = false;
                    if (!keep) { stop = child; child = null; }
                    else if (!retired)
                    {
                        expires = Stopwatch.GetTimestamp() + Stopwatch.Frequency * IdleMilliseconds / 1000;
                        if (idle == null) idle = new Timer(Expire);
                        idle.Change(IdleMilliseconds, Timeout.Infinite);
                    }
                }
                if (stop != null) Stop(stop);
            }

            void Expire(object _)
            {
                Process stop;
                lock (state)
                {
                    if (retired || busy || child == null) return;
                    var remaining = expires - Stopwatch.GetTimestamp();
                    if (remaining > 0)
                    {
                        idle.Change((int)Math.Ceiling(remaining * 1000d / Stopwatch.Frequency), Timeout.Infinite);
                        return;
                    }
                    stop = child;
                    child = null;
                }
                Stop(stop);
            }

            internal void Retire()
            {
                Process stop;
                lock (state)
                {
                    retired = true;
                    idle?.Dispose();
                    stop = child;
                    child = null;
                }
                if (stop != null) _ = Task.Run(() => Stop(stop));
            }

            static void Stop(Process process)
            {
                try { if (!process.HasExited) process.Kill(); }
                catch (Exception error) when (error is InvalidOperationException || error is Win32Exception) { }
                try { process.StandardInput.Close(); }
                catch (Exception error) when (error is IOException || error is InvalidOperationException) { }
                process.StandardOutput.Dispose();
                process.StandardError.Dispose();
                process.Dispose();
            }
        }
    }
}
