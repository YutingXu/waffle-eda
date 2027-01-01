// Document lock and presence sidecars beside the open project (docs/collaboration.md,
// app/packages/collab-ui/collab-lock.js), ported from CollabLocks in native/macos/HostState.swift and native/linux/waffle.py.
// Names: "<name>.waffle.<key>.waffle-lock", key 1-64 letters, digits, "-" or "_" starting with a
// letter or digit; the only names written, always in the project's own folder, never through a
// link at the final component. The host fills in a random machine id (made once, in the support
// folder), its session id, process id and write time; the page supplies a small JSON object.
// Created exclusively, replaced only by the owning session (or an explicit take-over) and
// removed only by the owning session, or here once the Waffle that wrote it on this computer has ended.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Text;
using System.Threading;

namespace Waffle.Windows
{
    internal interface IStagedLockFs
    {
        string StageLock(string path, byte[] bytes);
        void CommitStaged(string temporary, string path);
    }

    public sealed class CollabLocks
    {
        static string SuffixFor(string project) => ".waffle-lock";
        internal static string PendingName(string nonce) => ".waffle.pending-" + nonce + ".waffle-lock";
        public const int TextCap = 16 * 1024, DataCap = 8 * 1024, ListCap = 256;
        const double StalePresenceMs = 24.0 * 60 * 60 * 1000;
        readonly IHostFs fs;
        readonly string supportFolder;
        string machine;
        long lastOwnWriteStamp;
        public readonly string Session = Guid.NewGuid().ToString();

        void NoteOwnWrite() => Interlocked.Exchange(ref lastOwnWriteStamp, Stopwatch.GetTimestamp());
        internal bool RecentOwnWrite(double windowSeconds = 1.0)
        {
            var last = Interlocked.Read(ref lastOwnWriteStamp);
            return last != 0 && (double)(Stopwatch.GetTimestamp() - last) / Stopwatch.Frequency < windowSeconds;
        }

        public CollabLocks(IHostFs fs, string supportFolder) { this.fs = fs; this.supportFolder = supportFolder; }

        public static string ValidKey(object value)
        {
            var key = value as string;
            if (key == null || key.Length < 1 || key.Length > 64) return null;
            Func<char, bool> alnum = c => (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
            if (!alnum(key[0])) return null;
            foreach (var c in key) if (!alnum(c) && c != '-' && c != '_') return null;
            return key;
        }

        internal static string ExtractKey(string name, string manifest, StringComparison comparison = StringComparison.OrdinalIgnoreCase)
        {
            if (string.IsNullOrEmpty(name) || string.IsNullOrEmpty(manifest) || name.IndexOf('/') >= 0 || name.IndexOf('\\') >= 0) return null;
            var prefix = manifest + ".";
            const string suffix = ".waffle-lock";
            if (name.Length <= prefix.Length + suffix.Length ||
                !name.StartsWith(prefix, comparison) ||
                !name.EndsWith(suffix, StringComparison.OrdinalIgnoreCase)) return null;
            return ValidKey(name.Substring(prefix.Length, name.Length - prefix.Length - suffix.Length));
        }

        public static bool IsLockFileName(string name, string manifest, StringComparison comparison = StringComparison.OrdinalIgnoreCase)
            => ExtractKey(name, manifest, comparison) != null;

        public string PathFor(string project, string key)
        {
            var canonical = fs.Canonical(project);
            return fs.Join(fs.Parent(canonical), fs.Name(canonical) + "." + key + SuffixFor(canonical));
        }

        public string Machine
        {
            get
            {
                if (machine != null) return machine;
                var file = fs.Join(supportFolder, "machine-id");
                try
                {
                    var text = Encoding.ASCII.GetString(fs.ReadRegular(file, 128).Bytes).Trim();
                    if (text.Length >= 16 && text.Length <= 64 && ValidKey(text) != null) machine = text;
                }
                catch (Exception) { }
                if (machine == null)
                {
                    machine = Guid.NewGuid().ToString();
                    try { fs.EnsurePrivateFolder(supportFolder); fs.AtomicWrite(file, Encoding.ASCII.GetBytes(machine), true); } catch (Exception) { }
                }
                return machine;
            }
        }

        static double Millis(DateTime utc) => Math.Round((utc - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds);

        /// A process's start time: with its id it names one process, also after the id is used again.
        /// Null when no such process runs, "" when it can't be told.
        static string Started(int pid)
        {
            try { using (var p = Process.GetProcessById(pid)) return p.HasExited ? null : p.StartTime.ToUniversalTime().Ticks.ToString(); }
            catch (Exception e) when (e is ArgumentException || e is InvalidOperationException) { return null; }
            catch (Exception e) when (e is Win32Exception || e is NotSupportedException) { return ""; }
        }

        static readonly int OwnProcess = Process.GetCurrentProcess().Id;
        static readonly string OwnStart = Started(OwnProcess) ?? "";

        static bool ValidEnvelope(Dictionary<string, object> value)
        {
            object version, data;
            return value != null && value.TryGetValue("atrium-lock", out version) && version is double d && d == 1.0 &&
                value.TryGetValue("data", out data) && data is Dictionary<string, object>;
        }

        /// Written on this computer, since the user signed in, by a Waffle that has ended (a crash, or killed):
        /// nobody holds it. A copied disk or profile has the same machine id but another SignInMark.
        bool Abandoned(Dictionary<string, object> value)
        {
            object m, s, p, t;
            if (value == null || !value.TryGetValue("machine", out m) || m as string != Machine ||
                !value.TryGetValue("session", out s) || s as string == Session ||
                !value.TryGetValue("pid", out p) || !(p is double id) || id < 1 || id > int.MaxValue || id != Math.Floor(id) ||
                !value.TryGetValue("started", out t) || !(t is string was) || string.IsNullOrEmpty(fs.SignInMark) ||
                !was.StartsWith(fs.SignInMark + ":", StringComparison.Ordinal)) return false;
            was = was.Substring(fs.SignInMark.Length + 1);
            var started = Started((int)id);
            return started == null || started != "" && was != "" && was != started;
        }

        bool StalePresence(string key, Dictionary<string, object> value, double modifiedMs, double nowMs)
        {
            if (!key.StartsWith("s-", StringComparison.Ordinal) || nowMs - modifiedMs <= StalePresenceMs) return false;
            if (value != null)
            {
                object s, w;
                if (value.TryGetValue("session", out s) && s as string == Session) return false;
                if (value.TryGetValue("written", out w) && w is double written && nowMs - written <= StalePresenceMs) return false;
            }
            return true;
        }

        static void CheckProject(string project)
        {
            if (project == null || !Policy.IsProjectExtension(Policy.Extension(project))) throw new HostError("No project file is open.");
        }

        public Dictionary<string, object> Listing(string project)
        {
            CheckProject(project);
            var canonical = fs.Canonical(project);
            var folder = fs.Parent(canonical);
            var manifest = fs.Name(canonical);
            var comparison = fs.PathComparer == StringComparer.OrdinalIgnoreCase ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
            var nowMs = Millis(DateTime.UtcNow);
            var locks = new List<object>();
            int pruned = 0;
            var names = new List<string>(fs.ListNames(folder));
            names.Sort(StringComparer.Ordinal);
            foreach (var name in names)
            {
                if (locks.Count >= ListCap) break;
                var key = ExtractKey(name, manifest, comparison);
                if (key == null) continue;
                var path = fs.Join(folder, name);
                long entrySize;
                if (fs.Kind(path, out entrySize) != EntryKind.File) continue;
                RegularRead read = null;
                for (int attempt = 0; attempt < 3; attempt++)
                {
                    try { read = fs.ReadRegular(path, TextCap); break; }
                    catch (Exception)
                    {
                        if (fs.Kind(path, out entrySize) != EntryKind.File) break;
                        if (attempt < 2) Thread.Sleep(15);
                    }
                }
                if (read == null)
                {
                    if (fs.Kind(path, out entrySize) == EntryKind.File)
                    {
                        var fallbackMod = fs.ModifiedUtc(path);
                        locks.Add(new Dictionary<string, object> { { "key", key }, { "text", "" }, { "modified", Millis(fallbackMod ?? DateTime.UtcNow) }, { "corrupt", true } });
                    }
                    continue;
                }
                var modMs = Millis(read.ModifiedUtc);
                string text;
                try { text = new UTF8Encoding(false, true).GetString(read.Bytes); }
                catch (ArgumentException)
                {
                    locks.Add(new Dictionary<string, object> { { "key", key }, { "text", "" }, { "modified", modMs }, { "corrupt", true } });
                    continue;
                }
                Dictionary<string, object> parsed = null;
                try { parsed = Json.Parse(text) as Dictionary<string, object>; } catch (JsonException) { }
                if (ValidEnvelope(parsed))
                {
                    if (Abandoned(parsed) && fs.RemoveIfUnchanged(path, read.Bytes)) continue;
                    if (pruned < ListCap && StalePresence(key, parsed, modMs, nowMs) && fs.RemoveIfUnchanged(path, read.Bytes)) { pruned++; continue; }
                    locks.Add(new Dictionary<string, object> { { "key", key }, { "text", text }, { "modified", modMs } });
                }
                else
                {
                    if (pruned < ListCap && StalePresence(key, null, modMs, nowMs) && fs.RemoveIfUnchanged(path, read.Bytes)) { pruned++; continue; }
                    locks.Add(new Dictionary<string, object> { { "key", key }, { "text", text }, { "modified", modMs }, { "corrupt", true } });
                }
            }
            var result = new Dictionary<string, object> { { "session", Session }, { "machine", Machine }, { "now", nowMs }, { "locks", locks } };
            long size;
            if (fs.Kind(canonical, out size) == EntryKind.File)
            {
                var modified = fs.ModifiedUtc(canonical);
                if (modified != null) result["project"] = new Dictionary<string, object> { { "size", (double)size }, { "modified", Millis(modified.Value) } };
            }
            return result;
        }

        // Whether a lock exists and its session, raw bytes and entry kind (null when unreadable).
        bool Current(string path, out string session, out byte[] bytes, out EntryKind kind)
        {
            session = null;
            bytes = null;
            long size;
            kind = fs.Kind(path, out size);
            if (kind == EntryKind.None) return false;
            if (kind != EntryKind.File) return true;
            try
            {
                var read = fs.ReadRegular(path, TextCap);
                bytes = read.Bytes;
                var value = Json.Parse(new UTF8Encoding(false, true).GetString(read.Bytes)) as Dictionary<string, object>;
                object s;
                if (value != null && value.TryGetValue("session", out s)) session = s as string;
            }
            catch (Exception) { }
            return true;
        }

        public byte[] Record(object data)
        {
            var text = data as string;
            if (text == null || Policy.Utf8Length(text) > DataCap) throw new HostError("Lock data must be a small JSON object.");
            Dictionary<string, object> value;
            try { value = Json.Parse(text) as Dictionary<string, object>; }
            catch (JsonException) { value = null; }
            if (value == null) throw new HostError("Lock data must be a small JSON object.");
            var record = new SortedDictionary<string, object>(StringComparer.Ordinal) {
                { "atrium-lock", 1 }, { "data", value }, { "machine", Machine }, { "pid", (long)OwnProcess },
                { "session", Session }, { "started", fs.SignInMark + ":" + OwnStart }, { "written", Millis(DateTime.UtcNow) } };
            return Encoding.UTF8.GetBytes(Json.Write(new Dictionary<string, object>(record)));
        }

        /// mode "create" (exclusive), "replace" (own lock only) or "takeover" (the user confirmed).
        public Dictionary<string, object> Write(string project, object keyValue, object data, object mode)
        {
            CheckProject(project);
            var key = ValidKey(keyValue);
            if (key == null) throw new HostError("Invalid lock name.");
            var bytes = Record(data);
            var path = PathFor(project, key);
            var m = mode as string;
            if (m == "create")
            {
                NoteOwnWrite();
                try
                {
                    if (!fs.AtomicCreate(path, bytes)) return new Dictionary<string, object> { { "written", false }, { "exists", true } };
                    return new Dictionary<string, object> { { "written", true } };
                }
                finally { NoteOwnWrite(); }
            }
            if (m == "replace")
            {
                var initialStamp = fs.Stamp(path);
                string session;
                EntryKind kind;
                bool exists = Current(path, out session, out _, out kind);
                if (!exists) return new Dictionary<string, object> { { "written", false }, { "missing", true } };
                if (session != Session || kind != EntryKind.File) return new Dictionary<string, object> { { "written", false }, { "owner", false } };
                NoteOwnWrite();
                try
                {
                    if (fs is IStagedLockFs stagedFs)
                    {
                        var temporary = stagedFs.StageLock(path, bytes);
                        bool committed = false;
                        try
                        {
                            var afterStamp = fs.Stamp(path);
                            if (afterStamp == null)
                            {
                                long sz;
                                return fs.Kind(path, out sz) == EntryKind.None
                                    ? new Dictionary<string, object> { { "written", false }, { "missing", true } }
                                    : new Dictionary<string, object> { { "written", false }, { "owner", false } };
                            }
                            if (!afterStamp.Equals(initialStamp))
                            {
                                if (!Current(path, out session, out _, out kind)) return new Dictionary<string, object> { { "written", false }, { "missing", true } };
                                if (session != Session || kind != EntryKind.File) return new Dictionary<string, object> { { "written", false }, { "owner", false } };
                            }
                            stagedFs.CommitStaged(temporary, path);
                            committed = true;
                            return new Dictionary<string, object> { { "written", true } };
                        }
                        finally { if (!committed) fs.Unlink(temporary); }
                    }
                    var currentStamp = fs.Stamp(path);
                    if (currentStamp == null)
                    {
                        long sz;
                        return fs.Kind(path, out sz) == EntryKind.None
                            ? new Dictionary<string, object> { { "written", false }, { "missing", true } }
                            : new Dictionary<string, object> { { "written", false }, { "owner", false } };
                    }
                    if (!currentStamp.Equals(initialStamp))
                    {
                        if (!Current(path, out session, out _, out kind)) return new Dictionary<string, object> { { "written", false }, { "missing", true } };
                        if (session != Session || kind != EntryKind.File) return new Dictionary<string, object> { { "written", false }, { "owner", false } };
                    }
                    fs.AtomicWrite(path, bytes, false, collaborationLock: true);
                    return new Dictionary<string, object> { { "written", true } };
                }
                finally { NoteOwnWrite(); }
            }
            if (m == "takeover")
            {
                long size;
                var kind = fs.Kind(path, out size);
                if (kind != EntryKind.None && kind != EntryKind.File && kind != EntryKind.FileLink) throw new HostError("The lock path is not a file.");
                NoteOwnWrite();
                try
                {
                    fs.AtomicWrite(path, bytes, false, collaborationLock: true);
                    return new Dictionary<string, object> { { "written", true } };
                }
                finally { NoteOwnWrite(); }
            }
            throw new HostError("Unknown lock mode.");
        }

        public Dictionary<string, object> Remove(string project, object keyValue, bool force)
        {
            CheckProject(project);
            var key = ValidKey(keyValue);
            if (key == null) throw new HostError("Invalid lock name.");
            var path = PathFor(project, key);
            string session;
            byte[] existing;
            EntryKind kind;
            if (!Current(path, out session, out existing, out kind)) return new Dictionary<string, object> { { "removed", false } };
            if (!force)
            {
                if (session != Session || existing == null) return new Dictionary<string, object> { { "removed", false }, { "owner", false } };
                NoteOwnWrite();
                try
                {
                    if (fs.RemoveIfUnchanged(path, existing)) return new Dictionary<string, object> { { "removed", true } };
                }
                finally { NoteOwnWrite(); }
                if (!Current(path, out session, out _, out _)) return new Dictionary<string, object> { { "removed", true } };
                return session != Session
                    ? new Dictionary<string, object> { { "removed", false }, { "owner", false } }
                    : new Dictionary<string, object> { { "removed", false } };
            }
            if (kind != EntryKind.File && kind != EntryKind.FileLink) return new Dictionary<string, object> { { "removed", false } };
            NoteOwnWrite();
            try { fs.Unlink(path); }
            finally { NoteOwnWrite(); }
            return new Dictionary<string, object> { { "removed", true } };
        }

        /// Closing the project or the window removes this session's sidecars.
        public void RemoveOwn(string project)
        {
            if (project == null || !Policy.IsProjectExtension(Policy.Extension(project))) return;
            try
            {
                foreach (var item in (List<object>)Listing(project)["locks"])
                {
                    var lockInfo = (Dictionary<string, object>)item;
                    try
                    {
                        var value = Json.Parse((string)lockInfo["text"]) as Dictionary<string, object>;
                        object s;
                        if (value != null && value.TryGetValue("session", out s) && s as string == Session) Remove(project, lockInfo["key"], false);
                    }
                    catch (Exception) { }
                }
            }
            catch (Exception) { }
        }
    }
}
