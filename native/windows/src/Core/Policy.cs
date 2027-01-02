// Platform-independent rules shared by the Windows host and its tests: the navigation
// policy, the file types each bridge action accepts, and Windows path checks for page input.
// These mirror native/macos/main.swift and native/linux/waffle.py; keep them in step.
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace Waffle.Windows
{
    public static class Policy
    {
        /// The editor is served from the app folder under this virtual host (never resolved on
        /// the network: WebView2 maps it to the folder, and .example is reserved by RFC 2606).
        public const string VirtualHost = "app.waffle.example";
        public const string PageUri = "https://" + VirtualHost + "/index.html";

        /// The main frame only ever shows the editor page.
        public static bool AllowMainFrame(string uri) => string.Equals(uri, PageUri, StringComparison.Ordinal);

        /// Subframes may load only inline documents: the extension sandbox (about:srcdoc) and
        /// print previews (about:blank). Everything else, including new windows, is cancelled.
        public static bool AllowSubframe(string uri) =>
            string.Equals(uri, "about:srcdoc", StringComparison.Ordinal) || string.Equals(uri, "about:blank", StringComparison.Ordinal);

        /// Bridge messages are accepted only from the top-level editor page.
        public static bool TrustedSource(string source) => AllowMainFrame(source);

        public const int SelectionCap = 16 * 1024 * 1024;
        public const int SummaryCap = 512;
        public const long ProjectReadCap = 256L * 1024 * 1024;
        public const long LibraryReadCap = 16L * 1024 * 1024;
        public const int RecentLimit = 12;
        public const int AllowLimit = 200;
        public const string SelectionFormat = "org.waffle.selection.v1";
        public const string SelectionMarker = "\nWaffle-Selection/1\n";

        public static readonly HashSet<string> HistoryTypes = Set("prjpcb", "schdoc", "pcbdoc", "kicad_pro", "kicad_sch", "kicad_pcb");
        public static readonly HashSet<string> HistoryQueries = Set("projectLog", "projectBlobs", "sourceRevision", "sourceLog");
        public static readonly HashSet<string> SourceTypes = Set("schdoc", "pcbdoc");
        public static readonly HashSet<string> LibraryTypes = Set("atrlib", "json");
        public static bool IsProjectExtension(string extension) => extension == "waffle";
        public static bool ProjectName(string path) => IsProjectExtension(Extension(path));
        public static bool IsProject(string path) => IsProjectExtension(Extension(path)) || Extension(path) == "prjpcb";

        /// The types page code may save through a save dialog, and ask the user to pick (read-only) through an open dialog:
        /// one list each for the three desktop hosts, built into this program.
        public static readonly HashSet<string> ExportTypes = SharedTypes("export-types.json"), ImportTypes = SharedTypes("import-types.json");

        static HashSet<string> SharedTypes(string resource)
        {
            using (var reader = new StreamReader(typeof(Policy).Assembly.GetManifestResourceStream(resource)))
                return Set(((List<object>)Json.Parse(reader.ReadToEnd())).ConvertAll(type => ((string)type).Substring(1)).ToArray());
        }

        static HashSet<string> Set(params string[] items) => new HashSet<string>(items, StringComparer.Ordinal);

        /// The last path component of a name the page suggests, with either separator.
        public static string BaseName(string name)
        {
            if (string.IsNullOrEmpty(name)) return "";
            int cut = Math.Max(name.LastIndexOf('/'), name.LastIndexOf('\\'));
            return cut >= 0 ? name.Substring(cut + 1) : name;
        }

        /// Lower-case extension without the dot ("" when there is none).
        public static string Extension(string name)
        {
            var b = BaseName(name);
            int dot = b.LastIndexOf('.');
            return dot > 0 && dot < b.Length - 1 ? b.Substring(dot + 1).ToLowerInvariant() : "";
        }

        internal static readonly Dictionary<string, string> NativeDocumentKinds = new Dictionary<string, string>
        {
            ["wpcb"] = "pcb", ["wsch"] = "schematic", ["wlib"] = "library", ["wdraw"] = "drawing", ["wpanel"] = "panel"
        };

        internal static bool NativeDocument(string path) => NativeDocumentKinds.ContainsKey(Extension(path));
        internal static bool NativeDocumentName(string path) =>
            NativeDocument(path) || (BaseName(path).StartsWith(".", StringComparison.Ordinal) &&
                                     NativeDocumentKinds.ContainsKey(BaseName(path).Substring(1).ToLowerInvariant()));

        /// Normalises a page-supplied extension list (".SchDoc" -> "schdoc"); null when malformed.
        public static List<string> Extensions(object value)
        {
            var list = value as IList<object>;
            var result = new List<string>();
            if (value == null) return result;
            if (list == null || list.Count > 64) return null;
            foreach (var item in list)
            {
                var text = item as string;
                if (text == null || text.Length > 32) return null;
                result.Add(text.Trim('.').ToLowerInvariant());
            }
            return result;
        }

        public static int Utf8Length(string s) => Encoding.UTF8.GetByteCount(s);

        public static bool IsFullCommit(string revision)
        {
            if (revision == null || (revision.Length != 40 && revision.Length != 64)) return false;
            foreach (char c in revision) if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
            return true;
        }
    }

    /// Design selection policy from the bundled app/translators.json.
    public sealed class TranslatorFiles
    {
        readonly HashSet<string> types = new HashSet<string>(Policy.NativeDocumentKinds.Keys), libraries = new HashSet<string>(), companions = new HashSet<string>();
        readonly Dictionary<string, long> folderLibraryCaps = new Dictionary<string, long>(StringComparer.Ordinal);
        long maxFolderLibraryCap;
        static readonly Regex Dotted = new Regex(@"\A\.[a-zA-Z0-9_-]{1,30}\z", RegexOptions.CultureInvariant);

        static List<string> Extensions(object value)
        {
            var items = value as List<object>;
            if (items == null || items.Count > 64) return null;
            var extensions = new List<string>();
            foreach (var item in items)
            {
                var ext = item as string;
                if (ext == null || !Dotted.IsMatch(ext)) return null;
                extensions.Add(ext.Substring(1).ToLowerInvariant());
            }
            return extensions;
        }

        static void AddSubset(Dictionary<string, object> row, string key, List<string> extensions, HashSet<string> target)
        {
            if (!row.TryGetValue(key, out var list)) return;
            var supported = Extensions(list);
            if (supported != null) foreach (var ext in supported) if (extensions.Contains(ext)) target.Add(ext);
        }

        public static TranslatorFiles Parse(string json)
        {
            var registry = new TranslatorFiles();
            object rows;
            try { rows = Json.Parse(json); }
            catch (JsonException) { return registry; }
            if (!(rows is List<object> entries)) return registry;
            registry.types.UnionWith(new[] { "waffle", "zip", "stackup", "rul" }); // Native folder archive and Altium stackup/rules files.
            foreach (var entry in entries)
            {
                var row = entry as Dictionary<string, object>;
                if (row == null || !row.TryGetValue("import", out var flag) || !Equals(flag, true) ||
                    !row.TryGetValue("extensions", out var values)) continue;
                var extensions = Extensions(values);
                if (extensions == null) continue;
                if (row.TryGetValue("id", out var translator) && Equals(translator, "legacy")) continue;
                extensions.Remove("atrium");
                registry.types.UnionWith(extensions);
                var rowLibraries = new HashSet<string>(StringComparer.Ordinal);
                AddSubset(row, "libraryExtensions", extensions, rowLibraries);
                registry.libraries.UnionWith(rowLibraries);
                AddSubset(row, "companionExtensions", extensions, registry.companions);
                if (row.TryGetValue("folderLibraries", out var rawFolderLibraries) &&
                    rawFolderLibraries is Dictionary<string, object> folderLibraries)
                {
                    foreach (var pair in folderLibraries)
                    {
                        if (!Dotted.IsMatch(pair.Key)) continue;
                        var ext = pair.Key.Substring(1).ToLowerInvariant();
                        if (!rowLibraries.Contains(ext)) continue;
                        if (!(pair.Value is Dictionary<string, object> spec) ||
                            !spec.TryGetValue("maxBytes", out var rawMax) ||
                            !(rawMax is double maxDouble) ||
                            double.IsNaN(maxDouble) || double.IsInfinity(maxDouble) ||
                            maxDouble <= 0 || maxDouble != Math.Floor(maxDouble) ||
                            maxDouble > Policy.ProjectReadCap) continue;
                        long maxBytes = (long)maxDouble;
                        registry.folderLibraryCaps[ext] = maxBytes;
                        if (maxBytes > registry.maxFolderLibraryCap) registry.maxFolderLibraryCap = maxBytes;
                    }
                }
            }
            return registry;
        }

        static string NormalizeExtension(string ext) =>
            string.IsNullOrEmpty(ext) ? "" : (ext[0] == '.' ? ext.Substring(1) : ext).ToLowerInvariant();

        public bool Accepts(string path) => types.Contains(Policy.Extension(path));
        internal bool AcceptsExisting(IHostFs fs, string path)
        {
            if (!fs.IsAbsolute(path)) return false;
            if (Policy.NativeDocumentName(path)) return Policy.NativeDocument(path) && fs.Kind(path, out _) == EntryKind.File;
            return System.IO.Directory.Exists(path) || ((Policy.ProjectName(path) || Accepts(path)) && System.IO.File.Exists(path));
        }
        internal bool Library(string ext) => libraries.Contains(ext);
        internal bool Companion(string ext) => companions.Contains(ext);
        internal bool IsFolderLibrary(string ext) => folderLibraryCaps.ContainsKey(NormalizeExtension(ext));
        internal long FolderLibraryCap(string ext) => folderLibraryCaps.TryGetValue(NormalizeExtension(ext), out var cap) ? cap : 0L;
        internal long MaxFolderLibraryCap => maxFolderLibraryCap;
        internal bool OpensDesign(string ext) => !libraries.Contains(ext) && !companions.Contains(ext);

        internal List<string> OpenTypes(object requested)
        {
            var chosen = requested == null ? new List<string>(types) : Extensions(requested);
            if (chosen == null || (requested != null && (chosen.Count == 0 || !chosen.TrueForAll(types.Contains))))
                throw new HostError("Unrecognised import file type.");
            chosen.Sort(StringComparer.Ordinal);
            return chosen;
        }
    }

    /// Git queries from the page (bridge.js gitQuery): an operation from Ops and arguments with the
    /// keys that operation takes. Strings are short and printable, numbers are whole and small,
    /// "revisions" holds full commit identifiers only. native/git_head.py checks the meaning again;
    /// the macOS and Linux hosts apply the same rules (main.swift gitQueryArguments, waffle.py).
    public static class GitQuery
    {
        public static readonly Dictionary<string, string[]> Ops = new Dictionary<string, string[]>(StringComparer.Ordinal) {
            { "createBranch", new[] { "name", "revision", "confirm" } }, { "refs", new string[0] }, { "status", new string[0] },
            { "log", new[] { "refs", "limit", "skip", "search" } }, { "fileLog", new[] { "limit", "skip" } },
            { "projectLog", new[] { "limit", "skip", "snapshot", "firstParent", "recordLinks" } }, { "projectBlobs", new[] { "revisions" } }, { "folderRevisions", new[] { "revisions", "stage", "stages", "known" } }, { "sourceRevision", new[] { "revision" } }, { "sourceLog", new[] { "limit", "skip" } }, { "read", new[] { "revision" } }, { "mergeBase", new[] { "a", "b" } }, { "blameLog", new[] { "limit" } },
            { "patches", new[] { "head", "revisions" } }, { "installMergeDriver", new[] { "confirm", "plan" } }, { "mergeDriverPlan", new string[0] },
            // Git LFS locks (docs/collaboration.md): status is local; the others contact the LFS server and need confirm.
            { "lfsStatus", new string[0] }, { "lfsLocks", new[] { "confirm" } }, { "lfsLock", new[] { "confirm" } }, { "lfsUnlock", new[] { "confirm" } },
            { "commitPlan", new string[0] }, { "commitStaged", new[] { "confirm", "message", "paths", "plan" } } };

        internal static readonly HashSet<string> FolderOps = new HashSet<string>(StringComparer.Ordinal) {
            "createBranch", "refs", "status", "log", "fileLog", "projectLog", "projectBlobs", "folderRevisions", "mergeBase",
            "lfsStatus", "lfsLocks", "lfsLock", "lfsUnlock", "commitPlan", "commitStaged" };

        /// At most 256 code points (Python's len, which git_head.py applies), none of them C0 or DEL.
        /// A surrogate pair counts once, as on macOS and Linux.
        static bool Text(object v)
        {
            var s = v as string;
            if (s == null) return false;
            int points = 0;
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c < 0x20 || c == 0x7f) return false;
                if (char.IsHighSurrogate(c) && i + 1 < s.Length && char.IsLowSurrogate(s[i + 1])) i++;
                if (++points > 256) return false;
            }
            return true;
        }

        /// The arguments as canonical JSON for `--args=`, or null when the query is not allowed.
        public static string Arguments(string op, object raw)
        {
            string[] keys;
            if (op == null || !Ops.TryGetValue(op, out keys)) return null;
            var args = raw == null ? new Dictionary<string, object>() : raw as Dictionary<string, object>;
            if (args == null) return null;
            var clean = new Dictionary<string, object>();
            foreach (var pair in args)
            {
                if (Array.IndexOf(keys, pair.Key) < 0) return null;
                var v = pair.Value;
                if (pair.Key == "confirm" || pair.Key == "firstParent" || pair.Key == "recordLinks")
                {
                    if (!(v is bool)) return null;
                    clean[pair.Key] = v; continue;
                }
                if (pair.Key == "stages")
                {
                    var stages = v as List<object>;
                    if (stages == null || stages.Count < 1 || stages.Count > 3) return null;
                    foreach (var stage in stages)
                        if (!Equals(stage, "base") && !Equals(stage, "ours") && !Equals(stage, "theirs")) return null;
                    clean[pair.Key] = stages; continue;
                }
                if (pair.Key == "paths")
                {
                    var paths = v as List<object>;
                    if (paths == null || paths.Count < 1 || paths.Count > 256) return null;
                    foreach (var path in paths)
                        if (!Text(path)) return null;
                    clean[pair.Key] = paths; continue;
                }
                if (v is double)
                {
                    double d = (double)v;
                    if (d < 0 || d > 10000000 || d != Math.Floor(d)) return null;
                    clean[pair.Key] = (long)d; continue;
                }
                var list = v as List<object>;
                if (list != null)
                {
                    if ((pair.Key != "refs" && pair.Key != "revisions" && pair.Key != "known") || list.Count > 256) return null;
                    foreach (var item in list)
                        if (!Text(item) || (pair.Key != "refs" && !Policy.IsFullCommit((string)item))) return null;
                    clean[pair.Key] = list; continue;
                }
                if (!Text(v)) return null;
                clean[pair.Key] = v;
            }
            return Json.Write(clean);
        }

        /// git_head.py arguments (after the script path) for one query, or null when refused.
        public static List<string> CommandLine(string op, object raw, string project) => CommandLine(op, raw, project, out _);

        internal static List<string> CommandLine(string op, object raw, string project, out string json)
        {
            json = Arguments(op, raw);
            if (json == null) return null;
            var args = new List<string> { "--project", project, "--query", op, "--args=" + json };
            if (op == "read") args.Add("--desktop-stream");
            return args;
        }
    }

    /// Windows path rules for paths that arrive from page code (recent files, library reloads).
    /// The host only ever hands the page canonical paths, so anything else is refused before
    /// the file system sees it: relative, drive-relative ("C:x"), device ("\\?\", "\\.\"),
    /// alternate data streams ("a.waffle:x"), "."/".." or empty components, wildcards,
    /// reserved device names (CON, NUL, COM1…) and components ending in a dot or space.
    public static class WinPath
    {
        static readonly HashSet<string> Reserved = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
            "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
            "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "COM\u00b9", "COM\u00b2", "COM\u00b3",
            "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "LPT\u00b9", "LPT\u00b2", "LPT\u00b3" };

        public static bool Acceptable(object value)
        {
            var p = value as string;
            if (string.IsNullOrEmpty(p) || p.Length > 4096 || Policy.Utf8Length(p) > 4096) return false;
            string rest;
            int minimum = 1;
            if (p.Length >= 3 && IsLetter(p[0]) && p[1] == ':' && p[2] == '\\') rest = p.Substring(3);
            else if (p.StartsWith("\\\\", StringComparison.Ordinal))
            {
                rest = p.Substring(2);
                minimum = 3; // \\server\share\file
            }
            else return false;
            var parts = rest.Split('\\');
            if (parts.Length < minimum) return false;
            return Array.TrueForAll(parts, AcceptableName);
        }

        /// One component of a path: a name that means exactly itself on Windows.
        public static bool AcceptableName(string part)
        {
            if (string.IsNullOrEmpty(part) || part == "." || part == "..") return false;
            foreach (char c in part) if (c < 0x20 || "/\\:*?\"<>|".IndexOf(c) >= 0) return false;
            if (part[part.Length - 1] == '.' || part[part.Length - 1] == ' ') return false;
            int dot = part.IndexOf('.');
            var stem = (dot >= 0 ? part.Substring(0, dot) : part).TrimEnd(' ');
            return !Reserved.Contains(stem);
        }

        static bool IsLetter(char c) => (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');

        /// Strips the \\?\ and \\?\UNC\ prefixes GetFinalPathNameByHandle returns.
        public static string FromFinalPath(string final)
        {
            if (final == null) return null;
            if (final.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) return "\\\\" + final.Substring(8);
            if (final.StartsWith("\\\\?\\", StringComparison.Ordinal)) return final.Substring(4);
            return final;
        }
    }
}
