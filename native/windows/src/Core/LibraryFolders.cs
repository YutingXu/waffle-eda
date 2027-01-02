// Library folders on disk for the Library panel, as LibraryFolders in native/macos/HostState.swift and
// native/linux/waffle.py: the same grants, limits, names and answers.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;

namespace Waffle.Windows
{
    using Map = Dictionary<string, object>;

    /// Folder grants come from the native picker. A grant records the chosen folder's identity and whether it
    /// holds libraries, is an explicit save destination, or holds STEP models. The personal library is the one
    /// folder granted without the picker: the host fixes its place, the page cannot name it.
    internal sealed class LibraryFolders
    {
        internal static readonly string[] Purposes = { "read", "write", "models" };
        /// One queue for every window: they share the list of grants.
        internal static readonly SerialQueue Queue = new SerialQueue();
        const string Grants = "library-folders.json";
        const long BatchCap = 64L << 20;
        const int MaxEntries = 200000, MaxDepth = 24;
        static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        readonly IHostFs fs;
        readonly string support, documents;
        readonly TranslatorFiles translators;

        internal LibraryFolders(IHostFs fs, string support, string documents, TranslatorFiles translators)
        {
            this.fs = fs;
            this.support = support;
            this.documents = documents;
            this.translators = translators ?? new TranslatorFiles();
        }

        static string Text(Map row, string key) => row.TryGetValue(key, out var value) ? value as string : null;

        internal Map Remember(string path, string purpose)
        {
            string root, key;
            try { root = fs.Canonical(path); } catch (HostError) { throw new HostError("The selected folder could not be opened."); }
            using (var held = fs.PinFolder(root, out key))
                if (held == null) throw new HostError("The selected folder could not be opened.");
            var rows = HostLists.Load(fs, support, Grants);
            var known = rows.Find(r => Text(r, "key") == key && Text(r, "purpose") == purpose);
            var grant = (known == null ? null : Text(known, "grant")) ?? Guid.NewGuid().ToString();
            rows.RemoveAll(r => Text(r, "grant") == grant);
            rows.Insert(0, new Map { ["grant"] = grant, ["path"] = root, ["key"] = key, ["purpose"] = purpose });
            HostLists.Store(fs, support, Grants, rows.Take(Policy.AllowLimit));
            var name = fs.Name(root);
            return new Map { ["grant"] = grant, ["name"] = string.IsNullOrEmpty(name) ? root : name };
        }

        /// Documents/Waffle/Libraries/My library, granted for saving. null when it does not exist, unless create makes it.
        internal Map Personal(bool create)
        {
            if (string.IsNullOrEmpty(documents)) throw new HostError("The Documents folder could not be found.");
            var path = documents;
            foreach (var name in new[] { "", "Waffle", "Libraries", "My library" })
            {
                path = Path.Combine(path, name);
                if (Directory.Exists(path)) continue;
                if (fs.Kind(path, out _) != EntryKind.None)
                    throw new HostError(path + " is not a folder, so the library folder cannot be there. Move or rename it.");
                if (!create) return null;
                try { Directory.CreateDirectory(path); }
                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException)
                { throw new HostError("The folder " + path + " could not be created: " + e.Message); }
            }
            object grant;
            try { grant = Remember(path, "write")["grant"]; }
            catch (HostError) { throw new HostError("The library folder " + path + " could not be opened."); }
            return new Map { ["grant"] = grant, ["name"] = "My library", ["root"] = fs.Canonical(path) };
        }

        internal void Forget(string grant) =>
            HostLists.Store(fs, support, Grants, HostLists.Load(fs, support, Grants).Where(r => Text(r, "grant") != grant));

        T Access<T>(string grant, Func<string, string, T> run)
        {
            var row = grant == null ? null : HostLists.Load(fs, support, Grants).Find(r => Text(r, "grant") == grant);
            string root = row == null ? null : Text(row, "path");
            if (root == null || !fs.IsAbsolute(root)) throw new HostError("Choose this library folder again to allow access.");
            using (var held = fs.PinFolder(root, out var key))
            {
                if (held == null) throw new HostError("The library folder could not be opened.");
                if (key != Text(row, "key")) throw new HostError("The library folder changed. Choose it again to allow access.");
                return run(root, Text(row, "purpose"));
            }
        }

        /// The names of a relative path, or null when it is not one that this host opens.
        static string[] Parts(string path)
        {
            if (string.IsNullOrEmpty(path) || Policy.Utf8Length(path) > 4096) return null;
            var parts = path.Split('/');
            return parts.Length <= MaxDepth && parts.All(p => WinPath.AcceptableName(p) && p[0] != '.' && !p.Any(char.IsControl)) ? parts : null;
        }

        /// The largest file read or saved at a path; 0 when the purpose does not allow the file.
        long Cap(string[] parts, string purpose)
        {
            var name = parts[parts.Length - 1].ToLowerInvariant();
            bool Ends(params string[] suffixes) => suffixes.Any(s => name.EndsWith(s, StringComparison.Ordinal));
            if (purpose == "models") return Ends(".step", ".stp") ? 32L << 20 : 0;
            var folderCap = translators.FolderLibraryCap(Policy.Extension(name));
            if (folderCap > 0) return folderCap;
            if (new[] { "license", "licence", "license.md", "licence.md", "license.txt", "licence.txt" }.Contains(name)) return 64L << 10;
            if (name == "sym-lib-table" || name == "fp-lib-table" || (parts.Length == 1 && name == "library.json")) return 4L << 20;
            if (parts.Length > 1 && parts[parts.Length - 2] == "components" && Ends(".json")) return 16L << 20;
            return 0;
        }

        static bool Skip(string name) => name[0] == '.' || name == "node_modules" || name == "__pycache__" || name.EndsWith(".3dshapes", StringComparison.Ordinal);

        internal Map List(string grant) => Access(grant, (root, purpose) =>
        {
            if (purpose == "models") throw new HostError("This is a 3D model folder.");
            var entries = new List<object>();
            void Walk(string folder, string prefix, int depth)
            {
                foreach (var item in new DirectoryInfo(folder).EnumerateFileSystemInfos())
                {
                    if (Skip(item.Name) || Parts(item.Name) == null) continue;
                    var path = prefix + item.Name;
                    if (item is DirectoryInfo)
                    {
                        if (depth == MaxDepth) continue;
                        using (var held = fs.PinFolder(item.FullName, out _))
                            if (held != null)
                                try { Walk(item.FullName, path + "/", depth + 1); }
                                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { /* left out, as on the other hosts */ }
                    }
                    // Only a reparse point needs a second look: a link is left out, a cloud file is not.
                    else if (item is FileInfo file && Cap(path.Split('/'), purpose) != 0 &&
                             ((file.Attributes & FileAttributes.ReparsePoint) == 0 || fs.Kind(file.FullName, out _) == EntryKind.File))
                    {
                        if (entries.Count == MaxEntries) throw new HostError("The folder contains too many library files.");
                        entries.Add(new Map { ["path"] = path, ["size"] = file.Length, ["mtime"] = (file.LastWriteTimeUtc - Epoch).TotalMilliseconds });
                    }
                }
            }
            Walk(root, "", 1);
            return new Map { ["root"] = root, ["entries"] = entries };
        });

        internal List<object> Read(string grant, object value)
        {
            var paths = value as List<object>;
            if (paths == null || paths.Count > 64 || !paths.All(p => p is string)) throw new HostError("Invalid library file request.");
            return Access(grant, (root, purpose) =>
            {
                long remaining = Math.Max(BatchCap, translators.MaxFolderLibraryCap);
                return paths.ConvertAll<object>(path =>
                {
                    try
                    {
                        var bytes = ReadOne((string)path, root, purpose, remaining);
                        remaining -= bytes.Length;
                        return new Map { ["data"] = Convert.ToBase64String(bytes) };
                    }
                    catch (HostError e) { return new Map { ["error"] = e.Message }; }
                });
            });
        }

        byte[] ReadOne(string value, string root, string purpose, long remaining)
        {
            var parts = Parts(value);
            long cap = parts == null ? 0 : Cap(parts, purpose);
            if (cap == 0) throw new HostError("Invalid library file path.");
            cap = Math.Min(cap, remaining);
            using (var held = new FolderHandleSet())
            {
                var path = root;
                foreach (var name in parts.Take(parts.Length - 1))
                {
                    path = fs.Join(path, name);
                    held.Add(fs.PinFolder(path, out _) ?? throw new HostError("The library file's folder could not be opened."));
                }
                path = fs.Join(path, parts[parts.Length - 1]);
                var kind = fs.Kind(path, out var size);
                if (kind != EntryKind.None && kind != EntryKind.FileLink && (kind != EntryKind.File || size > cap))
                    throw new HostError("The library file could not be read or is too large.");
                try { return fs.ReadRegular(path, cap).Bytes; }
                catch (Exception e) when (e is HostError || e is IOException || e is UnauthorizedAccessException)
                { throw new HostError("The library file could not be opened."); }
            }
        }

        internal void Write(string grant, string value, string text)
        {
            var parts = Parts(value);
            byte[] bytes = null;
            if (parts != null && parts.Length == 2 && parts[0] == "components" && parts[1].EndsWith(".json", StringComparison.OrdinalIgnoreCase) && text != null)
                try { if (Json.Parse(text) is Map) bytes = new UTF8Encoding(false, true).GetBytes(text); }
                catch (Exception e) when (e is JsonException || e is EncoderFallbackException) { }
            if (bytes == null || bytes.Length > Cap(parts, "write")) throw new HostError("Save a component JSON file inside the components folder.");
            Access(grant, (root, purpose) =>
            {
                if (purpose != "write") throw new HostError("Choose a library folder to save to.");
                var folder = fs.Join(root, parts[0]);
                try { Directory.CreateDirectory(folder); }
                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException) { throw new HostError("Could not create the components folder."); }
                using (var held = fs.PinFolder(folder, out _))
                {
                    if (held == null) throw new HostError("The library file's folder could not be opened.");
                    fs.AtomicWrite(fs.Join(folder, parts[1]), bytes, false);
                }
                return true;
            });
        }
    }
}
