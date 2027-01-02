"""Foreign EDA source bridge: companion discovery, in-memory snapshot loading, and workspace project discovery."""
import base64
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys

from board_runner import translator_table
import confined_files
from folder_design import FolderProject
from folder_files import FolderFiles, is_folder_selection

_NATIVE_DIR = str(Path(__file__).resolve().parents[1] / "native")
if _NATIVE_DIR not in sys.path:
    sys.path.insert(0, _NATIVE_DIR)
from source_manifests import (
    parse_eprj3_documents,
    parse_kicad_pro_sheets,
    parse_kicad_sch_children,
    parse_prjpcb_refs,
)

PROJECT_MANIFEST_EXTENSIONS = frozenset({".prjpcb", ".kicad_pro", ".eprj3"})
COMPANION_ONLY_EXTENSIONS = frozenset({".lst"})
MAX_COMPANIONS = 200
MAX_MANIFEST_BYTES = 8 << 20
MAX_SHEET_SCAN_BYTES = 64 << 20
IMPORT_BYTES = 256 << 20
MS_CFB_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
SKIP_DIRS = frozenset({".git", ".waffle", "node_modules", "__pycache__", ".venv", "venv"})


def _is_orcad_dsn(path):
    """True when a .dsn file starts with the 8-byte MS-CFB magic (excluding Specctra or empty .dsn files)."""
    flags = (
        os.O_RDONLY
        | getattr(os, "O_BINARY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    try:
        fd = os.open(path, flags)
    except OSError:
        return False
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return False
        return os.read(fd, len(MS_CFB_MAGIC)) == MS_CFB_MAGIC
    except OSError:
        return False
    finally:
        os.close(fd)


@lru_cache(maxsize=1)
def design_extensions():
    exts = set()
    for entry in translator_table():
        if entry.get("group") == "design" and entry.get("import"):
            skip = set(entry.get("libraryExtensions") or ()) | set(entry.get("companionExtensions") or ())
            for ext in entry["extensions"]:
                if ext not in skip and ext.lower() not in COMPANION_ONLY_EXTENSIONS:
                    exts.add(ext)
    return frozenset(exts)


def all_import_extensions():
    return tuple(dict.fromkeys(
        ext for entry in translator_table()
        if entry.get("import")
        for ext in entry["extensions"]
    ))


def step_extensions():
    return tuple(
        ext for entry in translator_table()
        if entry.get("import") and entry["id"] == "step"
        for ext in entry["extensions"]
    )


def is_foreign_design(path):
    return path.suffix.lower() in design_extensions() and path.is_file()


def _safe_rel(raw):
    text = str(raw).strip().strip('"').replace("\\", "/")
    if not text or len(text) > 1024 or ":" in text or text.startswith("/") or any(ord(c) < 32 for c in text):
        return None
    parts = [p for p in text.split("/") if p and p != "."]
    if not parts or any(p == ".." for p in parts):
        return None
    return parts


def _resolve_case_insensitive(root, parts):
    """Walk `parts` inside `root` case-insensitively without following symlinks."""
    current = root
    matched = []
    for index, segment in enumerate(parts):
        try:
            entries = sorted(os.scandir(current), key=lambda e: e.name)
        except OSError:
            return None
        exact = None
        folded = None
        want = segment.casefold()
        for entry in entries:
            try:
                info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if confined_files.linked(info):
                continue
            want_dir = index < len(parts) - 1
            if want_dir and not stat.S_ISDIR(info.st_mode):
                continue
            if not want_dir and not stat.S_ISREG(info.st_mode):
                continue
            if entry.name == segment:
                exact = entry
                break
            if entry.name.casefold() == want and folded is None:
                folded = entry
        chosen = exact or folded
        if chosen is None:
            return None
        matched.append(chosen.name)
        current = current / chosen.name
    return "/".join(matched)


def _read_confined(root, rel_posix, cap):
    parts = rel_posix.split("/")
    with confined_files.directory(root, parts[:-1]) as parent:
        return parent.read(parts[-1], cap)


def discover_companions(project_path, explicit=(), *, lightweight=False):
    """Discover referenced companions for a .PrjPcb, .kicad_pro or .eprj3 manifest inside its directory.

    Returns `(inputs, discovered, missing)` where every entry is a POSIX path relative to
    `project_path.parent`. Standalone files (such as `.kicad_pcb` or `.PcbDoc`) return only
    themselves plus any explicit `--source-file` companions.
    """
    project_path = project_path.resolve()
    root = project_path.parent
    inputs = [project_path.name]
    seen = {project_path.name.casefold()}
    seen_refs = set()
    missing_set = set()
    discovered = []
    missing = []
    MAX_EVAL_REFS = 1024
    MAX_MISSING = 200

    def add_resolved(rel_posix, *, is_discovered=True):
        key = rel_posix.casefold()
        if key in seen or len(inputs) >= MAX_COMPANIONS:
            return False
        seen.add(key)
        inputs.append(rel_posix)
        if is_discovered:
            discovered.append(rel_posix)
        return True

    def try_ref(raw_ref, *, required=True, base_parts=()):
        if len(seen_refs) >= MAX_EVAL_REFS:
            return None
        parts = _safe_rel(raw_ref)
        if not parts:
            if required and len(missing) < MAX_MISSING:
                label = str(raw_ref).strip()[:256]
                if label and label not in missing_set:
                    missing_set.add(label)
                    missing.append(label)
            return None
        if base_parts:
            parts = [*base_parts, *parts]
        rel_key = "/".join(parts).casefold()
        if rel_key in seen_refs:
            return None
        seen_refs.add(rel_key)
        resolved = _resolve_case_insensitive(root, parts)
        if resolved is None:
            if required and len(missing) < MAX_MISSING:
                rel = "/".join(parts)
                if rel not in missing_set:
                    missing_set.add(rel)
                    missing.append(rel)
            return None
        add_resolved(resolved, is_discovered=True)
        return resolved

    suffix = project_path.suffix.lower()
    if suffix == ".prjpcb":
        try:
            raw = _read_confined(root, project_path.name, MAX_MANIFEST_BYTES)
        except (ValueError, OSError):
            raw = b""
        for ref, required in parse_prjpcb_refs(raw, include_images=True):
            if len(seen_refs) >= MAX_EVAL_REFS:
                break
            try_ref(ref, required=required)
    elif suffix == ".eprj3":
        try:
            raw = _read_confined(root, project_path.name, MAX_MANIFEST_BYTES)
        except (ValueError, OSError):
            raw = b""
        for ref in parse_eprj3_documents(raw):
            try_ref(ref)
    elif suffix == ".kicad_pro":
        stem = project_path.stem
        try_ref(stem + ".kicad_pcb", required=False)
        try_ref(stem + ".kicad_sch", required=False)
        try_ref(stem + ".kicad_dru", required=False)
        try:
            raw = _read_confined(root, project_path.name, MAX_MANIFEST_BYTES)
        except (ValueError, OSError):
            raw = b""
        sheet_candidates, sheet_uuids = parse_kicad_pro_sheets(raw)
        for candidate in sheet_candidates:
            if len(seen_refs) >= MAX_EVAL_REFS:
                break
            try_ref(candidate, required=False)
        # Match sheets declared in .kicad_pro by UUID in the same directory when filename differs from stem.
        if sheet_uuids and not lightweight:
            try:
                entries = sorted(os.scandir(root), key=lambda e: e.name)
            except OSError:
                entries = []
            uuid_probes = 0
            for entry in entries:
                if len(inputs) >= MAX_COMPANIONS or uuid_probes >= 256:
                    break
                if not entry.name.lower().endswith(".kicad_sch") or entry.name.casefold() in seen:
                    continue
                uuid_probes += 1
                try:
                    info = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if confined_files.linked(info) or not stat.S_ISREG(info.st_mode):
                    continue
                try:
                    head_bytes = _read_confined(root, entry.name, min(info.st_size, 8192))
                    head_text = head_bytes.decode("utf-8-sig", errors="ignore")
                except (ValueError, OSError):
                    continue
                if any(f'"{uid}"' in head_text or f"(uuid {uid})" in head_text for uid in sheet_uuids):
                    add_resolved(entry.name, is_discovered=True)
        # Recursively discover hierarchical child sheets referenced by (property "Sheetfile" "...").
        budget = (2 << 20) if lightweight else MAX_SHEET_SCAN_BYTES
        index = 0
        while index < len(inputs) and len(inputs) < MAX_COMPANIONS and budget > 0 and len(seen_refs) < MAX_EVAL_REFS:
            rel = inputs[index]
            index += 1
            if not rel.lower().endswith(".kicad_sch"):
                continue
            try:
                raw = _read_confined(root, rel, min(budget, MAX_MANIFEST_BYTES))
            except (ValueError, OSError):
                continue
            budget -= len(raw)
            parent_parts = rel.split("/")[:-1]
            for child in parse_kicad_sch_children(raw):
                if len(seen_refs) >= MAX_EVAL_REFS:
                    break
                try_ref(child, required=True, base_parts=parent_parts)

    # Merge explicit --source-file companions.
    for source in explicit:
        if not isinstance(source, str) or "\x00" in source or ":" in source or source.startswith(("\\\\", "//")):
            raise ValueError("Choose distinct --source-file companions relative to the selected source.")
        choice = Path(source)
        if not choice.parts or len(str(choice)) > 1024 or choice.is_absolute() or choice.drive or ".." in choice.parts:
            raise ValueError("Choose distinct --source-file companions relative to the selected source.")
        rel = choice.as_posix()
        if rel.casefold() not in seen:
            if len(inputs) >= MAX_COMPANIONS:
                raise ValueError("Select at most 199 companions with the source.")
            seen.add(rel.casefold())
            inputs.append(rel)

    return inputs, discovered, missing


def _is_lexical_descendant(path, root):
    """True when normalized `path` is syntactically equal to or inside `root` without touching disk."""
    norm_p = os.path.normpath(str(path))
    norm_r = os.path.normpath(str(root))
    if os.name == "nt":
        norm_p, norm_r = norm_p.casefold(), norm_r.casefold()
    return norm_p == norm_r or norm_p.startswith(norm_r.rstrip("/\\") + os.sep)


def resolve_workspace_path(raw_path, roots, base_dir=None):
    """Resolve `raw_path` and verify it is strictly confined inside one of `roots` with no symlinks."""
    if not isinstance(raw_path, str) or not raw_path.strip() or len(raw_path) > 2048 or "\x00" in raw_path:
        raise ValueError("Give a non-empty project path inside an allowed workspace root.")
    if raw_path.startswith(("\\\\", "//")):
        raise ValueError("UNC network paths are not permitted.")
    raw = Path(raw_path)
    candidates = []
    if raw.is_absolute():
        if any(part == ".." for part in raw.parts):
            raise ValueError("Paths may not contain '..' segments.")
        root_aliases = list(roots)
        for r in roots:
            s = str(r)
            if s.startswith("/private/var/") or s.startswith("/private/tmp/"):
                root_aliases.append(Path(s[len("/private"):]))
        if not any(_is_lexical_descendant(raw, r) for r in root_aliases):
            raise ValueError("Project path is outside the allowed workspace roots.")
        candidates.append(raw)
    else:
        if raw.drive or ":" in raw_path or any(part == ".." for part in raw.parts):
            raise ValueError("Relative paths may not contain '..', drive letters, or colons.")
        if base_dir is not None:
            base_resolved = Path(base_dir).resolve()
            if any(base_resolved == r or r in base_resolved.parents for r in roots):
                candidates.append(base_resolved / raw)
        for root in roots:
            c = root / raw
            if c not in candidates:
                candidates.append(c)

    chosen = None
    for cand in candidates:
        try:
            if cand.exists():
                chosen = cand
                break
        except OSError:
            continue
    if chosen is None:
        raise ValueError("Project path not found inside allowed workspace roots: " + raw_path)

    # Check symlink confinement from the matching root down to `chosen`.
    real = chosen.resolve(strict=True)
    matched_root = None
    for root in roots:
        if real == root or root in real.parents:
            matched_root = root
            break
    if matched_root is None:
        raise ValueError("Project path is outside the allowed workspace roots.")

    # Verify no symlink appears anywhere between `chosen` and `matched_root` (normalizing macOS /var and /tmp aliases).
    check = chosen
    cstr = str(check)
    if cstr == "/var" or cstr.startswith("/var/"):
        check = Path("/private" + cstr)
    elif cstr == "/tmp" or cstr.startswith("/tmp/"):
        check = Path("/private" + cstr)
    if check.is_symlink():
        raise ValueError("Choose the original project path without symbolic links.")
    while check != matched_root and check != check.parent:
        if check.is_symlink():
            raise ValueError("Refusing a symbolic link in the project path.")
        check = check.parent
    return real


def list_workspace_projects(roots, max_depth=4, max_items=200, max_entries=25000):
    """Discover native Format 2.0 projects and foreign EDA designs inside `roots`."""
    design_exts = design_extensions()
    projects = []
    seen = set()
    visited = [0]

    def scan(root, directory, depth):
        if len(projects) >= max_items or depth > max_depth or visited[0] >= max_entries:
            return
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name.casefold())
        except OSError:
            return
        subdirs = []
        files = []
        for entry in entries:
            visited[0] += 1
            if visited[0] > max_entries:
                return
            if entry.name.startswith(".") or entry.name in SKIP_DIRS or entry.name.endswith("-outputs"):
                continue
            try:
                info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if confined_files.linked(info):
                continue
            if stat.S_ISDIR(info.st_mode):
                subdirs.append(Path(entry.path))
            elif stat.S_ISREG(info.st_mode):
                files.append(Path(entry.path))

        # Check if this directory itself is a native Format 2.0 project folder.
        waffle_manifests = [f for f in files if f.suffix.lower() == ".waffle" and is_folder_selection(f)]
        if waffle_manifests:
            for manifest in waffle_manifests:
                try:
                    real = manifest.resolve(strict=True)
                    rel_path = real.relative_to(root).as_posix()
                except (ValueError, OSError):
                    continue
                if real in seen:
                    continue
                seen.add(real)
                projects.append({
                    "path": rel_path,
                    "absolute_path": str(real),
                    "root": str(root),
                    "kind": "native",
                    "format": "waffle-2.0",
                    "name": manifest.stem,
                })
                if len(projects) >= max_items:
                    return
            return

        # Foreign manifests (.PrjPcb, .kicad_pro, .eprj3) take priority over standalone files in the same folder.
        manifests = [f for f in files if f.suffix.lower() in PROJECT_MANIFEST_EXTENSIONS]
        covered = set()
        for m in manifests:
            try:
                real = m.resolve(strict=True)
                rel_path = real.relative_to(root).as_posix()
            except (ValueError, OSError):
                continue
            if real in seen:
                continue
            seen.add(real)
            try:
                inputs, discovered, missing = discover_companions(real, lightweight=True)
            except (ValueError, OSError, RecursionError):
                inputs, discovered, missing = [real.name], [], []
            for rel in inputs:
                try:
                    covered.add((real.parent / rel).resolve())
                except OSError:
                    continue
            ext = real.suffix.lower()
            projects.append({
                "path": rel_path,
                "absolute_path": str(real),
                "root": str(root),
                "kind": "foreign",
                "format": "altium" if ext == ".prjpcb" else "kicad",
                "name": real.stem,
                "companions": len(discovered),
                **({"missing_companions": missing} if missing else {}),
            })
            if len(projects) >= max_items:
                return

        for f in files:
            if len(projects) >= max_items:
                return
            ext = f.suffix.lower()
            if ext not in design_exts or ext in PROJECT_MANIFEST_EXTENSIONS:
                continue
            try:
                real = f.resolve(strict=True)
                rel_path = real.relative_to(root).as_posix()
            except (ValueError, OSError):
                continue
            if real in seen or real in covered:
                continue
            if ext == ".dsn" and not _is_orcad_dsn(real):
                continue
            seen.add(real)
            fmt = next((t["id"] for t in translator_table() if t.get("group") == "design" and ext in t["extensions"]), "foreign")
            projects.append({
                "path": rel_path,
                "absolute_path": str(real),
                "root": str(root),
                "kind": "foreign",
                "format": fmt,
                "name": real.stem,
            })

        for sub in subdirs:
            if visited[0] >= max_entries or len(projects) >= max_items:
                return
            scan(root, sub, depth + 1)

    for root in roots:
        if root.is_dir():
            scan(root, root, 0)
    return projects


def _summarize_import_report(report):
    kept = approximated = dropped = 0
    for row in (report or {}).get("kinds") or []:
        kept += int(row.get("kept") or 0)
        approximated += int(row.get("approximated") or 0)
        dropped += int(row.get("dropped") or 0)
    return {"kept": kept, "approximated": approximated, "dropped": dropped}


class ForeignProject:
    """Lazy, read-only in-memory Waffle projection of a bound foreign EDA source."""

    def __init__(self, path, source_inputs, runner_fn, *, discovered=(), missing=(), source_rules="keep"):
        self.path = path.resolve()
        self.root = self.path.parent
        self.source_inputs = list(source_inputs)
        self.discovered = list(discovered)
        self.missing = list(missing)
        self.runner_fn = runner_fn
        self.source_rules = source_rules
        self._cache = None  # {fingerprint, bytes, digest, head, provenance, source_files, doc_rules}

    def _read_inputs(self):
        extensions = all_import_extensions()
        step_exts = step_extensions()
        altium_sheet = any(p.lower().endswith(".schdoc") for p in self.source_inputs)
        files = []
        fingerprint = []
        total = 0
        for rel in self.source_inputs:
            parts = rel.split("/")
            source = self.root / rel
            name_low = source.name.lower()
            cap = IMPORT_BYTES - total
            if step_exts and name_low.endswith(step_exts):
                cap = min(cap, 32 << 20)
            image = altium_sheet and re.fullmatch(r"notebook-[0-9a-f]{64}\.png", source.name)
            accepted = (*extensions, ".png") if image else extensions
            if not name_low.endswith(accepted):
                raise ValueError("Unsupported design file " + rel + ". See list_translators.")
            with confined_files.directory(self.root, parts[:-1]) as parent:
                raw = parent.read(parts[-1], cap)
            total += len(raw)
            sha = hashlib.sha256(raw).hexdigest()
            fingerprint.append((rel, len(raw), sha))
            files.append({
                "name": source.name,
                "path": rel,
                "data": base64.b64encode(raw).decode("ascii"),
                "sha256": sha,
            })
        return files, tuple(fingerprint)

    def _quick_fingerprint(self):
        if self._cache is None:
            return None
        try:
            sig = []
            for rel, size, _sha in self._cache["fingerprint"]:
                p = self.root / rel
                st = p.lstat()
                if confined_files.linked(st) or not stat.S_ISREG(st.st_mode):
                    return None
                sig.append((rel, st.st_size, st.st_mtime_ns, st.st_ino))
            return tuple(sig)
        except OSError:
            return None

    def ensure_loaded(self, *, source_rules=None, cancel_event=None):
        want_rules = source_rules or self.source_rules
        if self._cache is not None and self._cache["source_rules"] == want_rules:
            quick = self._quick_fingerprint()
            if quick is not None and quick == self._cache["stat_sig"]:
                return self._cache
        files, fingerprint = self._read_inputs()
        if (self._cache is not None and self._cache["fingerprint"] == fingerprint
                and self._cache["source_rules"] == want_rules):
            self._cache["stat_sig"] = self._stat_sig()
            return self._cache

        payload_files = [{"name": f["name"], "path": f["path"], "data": f["data"]} for f in files]
        options = {"boundSource": True, "source_rules": want_rules}
        head, body = self.runner_fn().translate(
            "import", None, options,
            json.dumps(payload_files, ensure_ascii=True, separators=(",", ":")).encode("ascii"),
            120, 1 << 30, cancel_event=cancel_event,
        )
        provenance = head.pop("folder_provenance", {})
        if not body:
            raise ValueError("The selected file does not contain a supported EDA design.")
        data = body.encode("utf-8")
        if len(data) > IMPORT_BYTES:
            raise ValueError("The imported project is larger than 256 MB.")
        digest = hashlib.sha256(data).hexdigest()

        # Index per-board sourceRules from the imported JSON model and import provenance for list_source_rules.
        parsed = json.loads(data)
        doc_rules = {}
        for doc in parsed.get("documents", []):
            if doc.get("kind") == "pcb" and isinstance(doc.get("sourceRules"), list):
                doc_rules[doc["id"]] = doc["sourceRules"]
        for row in provenance.get("fields", []):
            if row.get("type") == "document" and isinstance((row.get("values") or {}).get("sourceRules"), list):
                doc_rules.setdefault(row["id"], row["values"]["sourceRules"])

        self._cache = {
            "fingerprint": fingerprint,
            "stat_sig": self._stat_sig(),
            "source_rules": want_rules,
            "bytes": data,
            "digest": digest,
            "head": head,
            "provenance": provenance,
            "files": files,
            "doc_rules": doc_rules,
        }
        return self._cache

    def _stat_sig(self):
        sig = []
        for rel in self.source_inputs:
            st = (self.root / rel).lstat()
            sig.append((rel, st.st_size, st.st_mtime_ns, st.st_ino))
        return tuple(sig)

    def full(self, *, source_rules=None, cancel_event=None):
        entry = self.ensure_loaded(source_rules=source_rules, cancel_event=cancel_event)
        return entry["bytes"], entry["digest"]

    def unchanged(self, digest):
        if not self._cache or self._cache["digest"] != digest:
            return False
        quick = self._quick_fingerprint()
        return quick is not None and quick == self._cache["stat_sig"]

    def list_documents(self):
        entry = self.ensure_loaded()
        head = entry["head"]
        return {
            "name": head["name"],
            "format": "foreign:" + head["report"]["translator"],
            "source_sha256": entry["digest"],
            "read_only_source": True,
            "documents": head["documents"],
        }

    def source_rules_for(self, document_id):
        entry = self.ensure_loaded()
        return entry["doc_rules"].get(document_id, [])

    def source_rule_counts(self):
        entry = self.ensure_loaded()
        return {doc_id: len(rules) for doc_id, rules in entry["doc_rules"].items()}

    def summary_info(self):
        entry = self.ensure_loaded()
        head = entry["head"]
        return {
            "read_only_source": True,
            "translator": head["report"]["translator"],
            "source_files": list(self.source_inputs),
            **({"discovered_companions": list(self.discovered)} if self.discovered else {}),
            **({"missing_companions": list(self.missing)} if self.missing else {}),
            "import_summary": _summarize_import_report(head["report"]),
            "guidance": (
                "Inspection, DRC/ERC, SI/PDN/thermal analysis, rendering, and manufacturing outputs "
                "are safe directly on this bound source. Before editing and exporting back, run "
                "round_trip_report to inspect features that would be approximated or dropped, and "
                "use import_design(mode='save-as') to create an editable native Waffle project."
            ),
        }

    def export_context(self):
        """Return (provenance, originals_companion_bytes, translator_id, edition) for dry-run or export."""
        entry = self.ensure_loaded()
        provenance = entry["provenance"]
        identities = {(f.get("path") or f["name"]): f["sha256"] for f in provenance.get("files", [])}
        originals = []
        seen_sha = set()
        for f in entry["files"]:
            sha = identities.get(f["path"]) or identities.get(f["name"]) or f["sha256"]
            if sha not in seen_sha:
                seen_sha.add(sha)
                originals.append({"sha256": sha, "data": f["data"]})
        companion = json.dumps(originals, separators=(",", ":")).encode("ascii") if originals else None
        translator_id = entry["head"]["report"]["translator"]
        edition = None
        if translator_id == "easyeda":
            modes = {
                row.get("values", {}).get("sourceEncoding")
                for row in provenance.get("fields", [])
                if row.get("type") == "document"
            }
            modes &= {"easyeda-standard", "easyeda-pro"}
            if len(modes) == 1:
                edition = next(iter(modes)).removeprefix("easyeda-")
        return provenance, companion, translator_id, edition


def load_any_project(raw_path, runner_fn, workspace_roots, *, base_dir=None, source_files=(), source_rules="keep"):
    """Load any workspace-confined native or foreign project into `(json_bytes, meta)`."""
    real = resolve_workspace_path(raw_path, workspace_roots, base_dir=base_dir)
    if is_folder_selection(real):
        files = FolderFiles(real)
        try:
            folder = FolderProject(files, runner_fn, beside=True)  # an edit of the session's own project follows, and is saved over its saved files
            try:
                data, digest = folder.full()
            finally:
                folder.run("let_go")
            return data, {
                "path": str(files.path),
                "kind": "native",
                "format": "waffle-2.0",
                "digest": digest,
            }
        finally:
            files.close()
    if is_foreign_design(real):
        inputs, discovered, missing = discover_companions(real, source_files)
        foreign = ForeignProject(real, inputs, runner_fn, discovered=discovered, missing=missing, source_rules=source_rules)
        data, digest = foreign.full()
        info = foreign.summary_info()
        return data, {
            "path": str(real),
            "kind": "foreign",
            "format": info["translator"],
            "digest": digest,
            "source_files": inputs,
            **({"discovered_companions": discovered} if discovered else {}),
            **({"missing_companions": missing} if missing else {}),
        }
    raise ValueError("Choose a native Waffle folder, its .waffle manifest, or a supported EDA source.")
