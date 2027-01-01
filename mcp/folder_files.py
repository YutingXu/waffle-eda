"""Use the native folder transaction API for one explicit CLI/MCP selection."""
from contextlib import contextmanager, suppress
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time


HERE = Path(__file__).resolve().parent
APP_ROOT = HERE.parent
NATIVE = APP_ROOT / "native"
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
if str(NATIVE) not in sys.path:
    sys.path.insert(0, str(NATIVE))
from collab_lock_common import (
    LOCK_STALE_MS,
    LOCK_SUFFIX,
    LOCK_TEXT_CAP,
    clean_lock_text,
    darwin_boot_mark,
    darwin_process_started,
    doc_lock_key,
    extract_lock_key,
    is_lock_key,
    linux_boot_mark,
    linux_process_started,
    local_machine_id,
    parse_edit_lock_record,
    process_alive_on_this_machine,
    read_lock_sidecar,
)
from pipe_io import write_parts

MAX_REPLY = (512 << 20) * 4 // 3 + (4 << 20)
DOCUMENT_EXTENSIONS = frozenset((".wsch", ".wpcb", ".wdraw", ".wpanel"))
_MANIFEST_READ_CAP = 64 * 1024 * 1024
_local_machine_id = local_machine_id
_read_lock_sidecar = read_lock_sidecar
_darwin_boot_mark = darwin_boot_mark
_darwin_process_started = darwin_process_started
_process_alive_on_this_machine = process_alive_on_this_machine
_clean_text = clean_lock_text


class FolderError(ValueError):
    def __init__(self, message, state="ioError", paths=()):
        super().__init__(message)
        self.paths = paths
        self.state = state
        self.code = ("document_locked" if state == "locked" else
                     "incomplete_project" if "missing" in message.lower() else
                     "stale_source" if state == "conflict" else
                     "recovery_pending" if state in ("applying", "recoveryPending") else "io_error")


def _parse_header_line(raw_line):
    try:
        head = json.loads(raw_line)
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None
    if isinstance(head, dict) and head.get("kind") != "project" and isinstance(head.get("id"), str) and head["id"]:
        return head
    return None


def _inline_document_header(entry):
    text = entry.get("text")
    if isinstance(text, str):
        return _parse_header_line(text.split("\n", 1)[0])
    data = entry.get("data")
    if isinstance(data, str):
        # Decode a 64 KiB+ prefix (multiple of 4 base64 chars) to inspect the first-line header.
        chunk = data if len(data) <= 87384 else data[:87384]
        try:
            decoded = base64.b64decode(chunk, validate=True)
        except ValueError:
            return None
        first_line = decoded.split(b"\n", 1)[0]
        try:
            return _parse_header_line(first_line.decode("utf-8"))
        except UnicodeDecodeError:
            return None
    return None


def _manifest_documents(manifest_path, *, fold):
    """Map document member paths from manifest_path on disk to (doc_id, doc_name, orig_path).
    Returns {} when the manifest does not exist yet; raises FolderError(state='locked') if unreadable."""
    flags = (os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
             | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_BINARY", 0))
    try:
        fd = os.open(str(manifest_path), flags)
    except FileNotFoundError:
        return {}
    except OSError as exc:
        raise FolderError(
            f"Could not read project manifest {manifest_path.name} to verify document edit locks: {exc}",
            state="locked",
            paths=[manifest_path.name],
        ) from exc
    mapping = {}
    try:
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > _MANIFEST_READ_CAP:
                raise FolderError(
                    f"Could not read project manifest {manifest_path.name} to verify document edit locks.",
                    state="locked",
                    paths=[manifest_path.name],
                )
            for raw_line in handle:
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line.decode("utf-8"))
                except (UnicodeDecodeError, ValueError, RecursionError):
                    continue
                if not isinstance(rec, dict) or rec.get("kind") != "document":
                    continue
                doc_id = rec.get("id")
                member_path = rec.get("path")
                if isinstance(doc_id, str) and doc_id and isinstance(member_path, str) and member_path:
                    norm = member_path.replace("\\", "/")
                    key = norm.lower() if fold else norm
                    name = _clean_text(rec.get("name"), 120) or Path(norm).stem
                    mapping[key] = (doc_id, name, member_path)
    except FolderError:
        raise
    except OSError as exc:
        raise FolderError(
            f"Could not read project manifest {manifest_path.name} to verify document edit locks: {exc}",
            state="locked",
            paths=[manifest_path.name],
        ) from exc
    return mapping


def _scan_edit_locks(manifest_path, target_keys):
    """Inspect edit-lock sidecars beside the manifest for target_keys in O(|targets|) without cap bypass."""
    root = manifest_path.parent
    prefix = manifest_path.name + "."
    fold = sys.platform == "darwin" or os.name == "nt"
    entries = []
    tried_exact = set()
    missing_folded = set()
    for wanted_key in target_keys:
        if not is_lock_key(wanted_key):
            continue
        exact_name = f"{prefix}{wanted_key}{LOCK_SUFFIX}"
        if exact_name in tried_exact:
            continue
        tried_exact.add(exact_name)
        found = _read_lock_sidecar(root / exact_name, LOCK_TEXT_CAP)
        if found is None:
            if fold:
                missing_folded.add(wanted_key.lower())
            continue
        raw, mtime_ms = found
        record = None if raw is None else parse_edit_lock_record(wanted_key, raw, mtime_ms, fold=fold)
        entries.append((wanted_key, exact_name, record, mtime_ms))
    if fold and missing_folded:
        try:
            names = sorted(os.listdir(root))
        except OSError as exc:
            raise FolderError(f"Could not inspect project lock files in {root}: {exc}") from exc
        for name in names:
            if name in tried_exact:
                continue
            key = extract_lock_key(name, manifest_path.name, fold=True)
            if not key or key.lower() not in missing_folded:
                continue
            found = _read_lock_sidecar(root / name, LOCK_TEXT_CAP)
            if found is None:
                continue
            raw, mtime_ms = found
            record = None if raw is None else parse_edit_lock_record(key, raw, mtime_ms, fold=True)
            entries.append((key, name, record, mtime_ms))
    return entries


def _target_documents(manifest_path, targets):
    """Extract {doc_id: (doc_name, rel_path)} from touched-document metadata, inline headers, or manifest lookup.
    Fails closed if a plan entry modifies or deletes a document member path whose document ID cannot be resolved."""
    docs = {}
    fold = sys.platform == "darwin" or os.name == "nt"
    manifest_docs = None
    for entry in targets or ():
        if not isinstance(entry, dict):
            continue
        meta = entry.get("doc") if isinstance(entry.get("doc"), dict) else entry
        doc_id = meta.get("id")
        rel_path = meta.get("path") or entry.get("path") or ""
        if isinstance(doc_id, str) and doc_id:
            name = _clean_text(meta.get("name"), 120) or (Path(rel_path).stem if rel_path else doc_id)
            docs.setdefault(doc_id, (name, rel_path))
            continue
        if not isinstance(rel_path, str) or not rel_path:
            continue
        norm = rel_path.replace("\\", "/")
        is_doc_member = Path(norm).suffix.lower() in DOCUMENT_EXTENSIONS
        resolved = False
        if is_doc_member:
            if manifest_docs is None:
                manifest_docs = _manifest_documents(manifest_path, fold=fold)
            found_manifest = manifest_docs.get(norm.lower() if fold else norm)
            if found_manifest is not None:
                m_id, m_name, _ = found_manifest
                docs.setdefault(m_id, (m_name, rel_path))
                resolved = True
        head = _inline_document_header(entry)
        if head is not None:
            docs.setdefault(head["id"], (_clean_text(head.get("name"), 120) or Path(norm).stem, rel_path))
            resolved = True
        if is_doc_member and not resolved:
            raise FolderError(
                f"Refused to write document member {rel_path!r}: could not resolve its document ID "
                f"against {manifest_path.name} to verify edit locks. Nothing was written.",
                state="locked",
                paths=[rel_path],
            )
    return docs


def check_document_locks(manifest_path, targets, *, force_locked=None, session_id=None, now_ms=None, stale_ms=LOCK_STALE_MS):
    """Refuse writes to any document with a non-dead edit lock sidecar (active, stale, or unreadable).
    Only skips locks whose local PID is definitely dead on this machine, or when WAFFLE_MCP_FORCE_LOCKED=1.
    Raises FolderError(state='locked')."""
    override = (os.environ.get("WAFFLE_MCP_FORCE_LOCKED") == "1") if force_locked is None else bool(force_locked)
    if override:
        return []
    docs = _target_documents(manifest_path, targets)
    if not docs:
        return []
    wanted_keys = sorted({doc_lock_key(doc_id) for doc_id in docs})
    locks = _scan_edit_locks(manifest_path, wanted_keys)
    if not locks:
        return []
    now = int(time.time() * 1000) if now_ms is None else int(now_ms)
    fold = sys.platform == "darwin" or os.name == "nt"
    local_machine = _local_machine_id()
    blocked = []
    for doc_id, (doc_name, rel_path) in docs.items():
        wanted_key = doc_lock_key(doc_id)
        wanted_match = wanted_key.lower() if fold else wanted_key
        for key, sidecar_name, record, mtime_ms in locks:
            if record is None:
                if (key.lower() if fold else key) != wanted_match:
                    continue
                blocked.append({
                    "doc_id": doc_id,
                    "doc_name": doc_name,
                    "path": rel_path,
                    "owner": f"an unreadable lock sidecar ({sidecar_name})",
                    "session": "",
                    "stale": False,
                })
                break
            if record["doc"] != doc_id:
                continue
            if session_id and record["session"] == session_id:
                continue
            if not _process_alive_on_this_machine(record, local_machine):
                continue
            written = record["written"] or mtime_ms
            stale = bool(written > 0 and now - written > stale_ms)
            blocked.append({
                "doc_id": doc_id,
                "doc_name": record["doc_name"] or doc_name,
                "path": rel_path,
                "owner": record["owner"],
                "session": record["session"],
                "stale": stale,
            })
            break
    if blocked:
        parts = []
        for item in blocked:
            who = item["owner"] + (f" (session {item['session']})" if item["session"] else "")
            state_note = " (stale lock)" if item["stale"] else ""
            parts.append(f'"{item["doc_name"]}" ({item["doc_id"]}, {item["path"]}) locked by {who}{state_note}')
        noun = "document" if len(blocked) == 1 else "documents"
        message = (
            f"Refused to write {noun} locked by another editing session: "
            + "; ".join(parts)
            + ". Nothing was written. Release or take over the lock in Waffle first, or set WAFFLE_MCP_FORCE_LOCKED=1 to override."
        )
        raise FolderError(message, state="locked", paths=[item["path"] for item in blocked])
    return []


def nothing_committed(error):
    """Whether a refused save says by its code that no file of the project was changed. Any other failure leaves that open."""
    return getattr(error, "code", None) in ("stale_source", "incomplete_project", "invalid_arguments", "document_locked")


def is_folder_selection(path):
    if path.is_dir():
        return True
    if path.suffix.lower() != ".waffle":
        return False
    if not path.exists():
        # A published creation may not have installed its manifest yet.
        return (path.parent / ".waffle" / "journal" / "active").is_file()
    if not path.is_file():
        return False
    try:
        with path.open("rb") as source:
            line = source.readline(65537)
        if not line.endswith(b"\n"):
            return False
        head = json.loads(line)
        return (isinstance(head, dict) and head.get("kind") == "project" and
                re.fullmatch(r"(?:[2-9]|[1-9][0-9]+)\.[0-9]+", str(head.get("formatVersion"))) is not None)
    except (ValueError, RecursionError):
        return False


def _write_line(stream, payload):
    write_parts(stream, (payload, b"\n"))


class PipeFolder:
    def __init__(self, host, path):
        self.process = subprocess.Popen([str(host), "--folder-mcp", str(path)], stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        try:
            self.manifest = self.response()["manifest"]
        except BaseException:
            self.close()
            raise

    def response(self):
        try:
            line = self.process.stdout.readline(MAX_REPLY + 1)
            if len(line) > MAX_REPLY or not line.endswith(b"\n"):
                raise ValueError("Incomplete native response.")
            reply = json.loads(line)
        except (OSError, ValueError) as exc:
            raise FolderError("The native folder host stopped or returned an invalid response.") from exc
        if "error" in reply:
            error = reply["error"]
            raise FolderError(error["message"], error.get("state"), error.get("paths", []))
        return reply

    def call(self, op, **fields):
        packet = json.dumps({"op": op, **fields}, ensure_ascii=True, separators=(",", ":"), allow_nan=False).encode("ascii")
        if len(packet) > MAX_REPLY:
            raise FolderError("The native folder request exceeds the size limit.")
        try:
            _write_line(self.process.stdin, packet)
        except OSError as exc:
            raise FolderError("The native folder host stopped.") from exc
        return self.response()["result"]

    def close(self):
        with suppress(OSError):
            self.process.stdin.close()
        try:
            self.process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.process.stdout.close()


def packaged_host():
    selected = os.environ.get("WAFFLE_FOLDER_MCP_HOST")
    if selected:
        return Path(selected).resolve(strict=True)
    if sys.platform == "darwin":
        path = APP_ROOT.parent / "MacOS" / "Waffle"
        if path.is_file():
            return path
    if os.name == "nt":
        for parent in (APP_ROOT, APP_ROOT.parent):
            path = parent / "Waffle.exe"
            if path.is_file():
                return path
    return None


class FolderFiles:
    def __init__(self, selected):
        self.pipe = self.native = None
        root = selected if selected.is_dir() else selected.parent
        host = packaged_host()
        if host:
            self.pipe = PipeFolder(host, selected)
            manifest = self.pipe.manifest
        elif sys.platform.startswith("linux") and (NATIVE / "linux" / "folder_project.py").is_file():
            sys.path.insert(0, str(NATIVE / "linux"))
            from folder_project import RootFolder
            self.native = RootFolder.selected(selected)
            manifest = self.native.manifest
        else:
            if sys.platform == "darwin" and (NATIVE / "macos" / "FolderTransactions.swift").is_file():
                raise FolderError(
                    "Format 2.0 projects need the native folder host. In a macOS source checkout, build the Swift "
                    "folder host (see tests/support/native_sample.py) and set WAFFLE_FOLDER_MCP_HOST=/path/to/folder-host."
                )
            raise FolderError("Format 2.0 projects need the native folder host from this Waffle installation.")
        if not isinstance(manifest, str) or Path(manifest).name != manifest or not manifest.lower().endswith(".waffle"):
            self.close()
            raise FolderError("The native host did not select a valid project manifest.")
        self.path = root / manifest

    def native_call(self, action, *args, **kwargs):
        try:
            return action(*args, **kwargs)
        except ValueError as exc:
            if not hasattr(exc, "state"):
                raise
            raise FolderError(str(exc), exc.state, getattr(exc, "paths", ())) from exc

    @contextmanager
    def snapshot(self):
        lease = (self.pipe.call("acquire")["lease"] if self.pipe else
                 self.native_call(self.native.acquire, recover=False))
        read_set = {}

        def read(path):
            result = (self.pipe.call("read", lease=lease, paths=[path]) if self.pipe else
                      self.native_call(self.native.read, lease, [path], raw=True))
            files = result["files"]
            if len(files) != 1 or files[0]["path"] != path:
                raise FolderError("The native host omitted project member " + path + ".")
            row = files[0]
            raw = base64.b64decode(row["data"], validate=True) if self.pipe else row["data"]
            digest = hashlib.sha256(raw).hexdigest()
            if len(raw) != row["length"] or digest != row["sha256"] or read_set.setdefault(path, digest) != digest:
                raise FolderError("The saved project member changed during the read: " + path, "conflict", [path])
            return raw

        def release():
            if self.pipe:
                self.pipe.call("release", lease=lease)
            else:
                self.native_call(self.native.release, lease)

        try:
            yield read, read_set
            if self.pipe:
                self.pipe.call("verify", lease=lease)
            else:
                self.native_call(self.native.verify_lease, lease)
        except BaseException:
            with suppress(FolderError, OSError):
                release()
            raise
        else:
            release()

    def check_locks(self, targets, *, force_locked=None, session_id=None, now_ms=None, stale_ms=LOCK_STALE_MS):
        return check_document_locks(self.path, targets, force_locked=force_locked, session_id=session_id, now_ms=now_ms, stale_ms=stale_ms)

    def commit(self, project_id, plan, read_set, *, documents=None, force_locked=None):
        check_document_locks(self.path, plan if documents is None else documents, force_locked=force_locked)
        request = {"projectId": project_id, "manifest": self.path.name, "plan": plan}
        if self.pipe:
            return self.pipe.call("commit", request=request, readSet=read_set)
        receipts = []
        self.native_call(self.native.commit, project_id, self.path.name, plan, receipts.append, read_set=read_set)
        return receipts[0]

    def recover(self):
        if self.pipe:
            self.pipe.call("recover")
        else:
            self.native_call(self.native.recover)

    def close(self):
        if self.pipe:
            self.pipe.close()
        if self.native:
            self.native.close()
