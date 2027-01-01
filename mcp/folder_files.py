"""Use the native folder transaction API for one explicit CLI/MCP selection."""
from contextlib import contextmanager, suppress
import base64
import errno
import hashlib
import json
import math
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
sys.path.insert(0, str(NATIVE))
from pipe_io import write_parts
MAX_REPLY = (512 << 20) * 4 // 3 + (4 << 20)
LOCK_TEXT_CAP = 16 * 1024
LOCK_LIST_CAP = 256
LOCK_STALE_MS = 45_000
LOCK_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
DOC_EXTENSIONS = (".wpcb", ".wsch", ".wpanel", ".wdraw")
DOC_KINDS = frozenset(("pcb", "schematic", "panel", "drawing"))
_UNSAFE_TEXT = re.compile(r"[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]")


class FolderError(ValueError):
    def __init__(self, message, state="ioError", paths=()):
        super().__init__(message)
        self.paths = paths
        self.state = state
        self.code = ("document_locked" if state == "locked" else
                     "incomplete_project" if "missing" in message.lower() else
                     "stale_source" if state == "conflict" else
                     "recovery_pending" if state in ("applying", "recoveryPending") else "io_error")


def _clean_text(value, limit=64):
    if not isinstance(value, str):
        return ""
    return _UNSAFE_TEXT.sub("", value).strip()[:limit]


def _base36(value):
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    if value == 0:
        return "0"
    out = []
    while value:
        value, rem = divmod(value, 36)
        out.append(digits[rem])
    return "".join(reversed(out))


def _fnv1a_32(text):
    h = 2166136261
    for ch in text:
        h = ((h ^ ord(ch)) * 16777619) & 0xFFFFFFFF
    return _base36(h)


def doc_lock_key(doc_id):
    """Canonical edit-lock key for a document ID (matches WaffleCollabLock.docKey)."""
    s = str(doc_id)
    if re.fullmatch(r"[A-Za-z0-9_-]{1,60}", s):
        return "d-" + s
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "", s)[:40]
    return f"d-h{_fnv1a_32(s)}-{cleaned}"


def _read_regular_file(path, cap=LOCK_TEXT_CAP):
    """Read a regular, non-symlink file up to cap bytes. Returns (bytes, mtime_ms) or None if absent/symlink/oversized."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(path, flags)
    except FileNotFoundError:
        return None
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            return None
        raise
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or not os.path.samestat(st, opened):
            return None
        chunks = []
        total = 0
        while total <= cap:
            chunk = os.read(fd, min(8192, cap - total + 1))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        if total > cap:
            return None
        return b"".join(chunks), int(opened.st_mtime * 1000)
    finally:
        os.close(fd)


def _read_first_line(path, cap=65536):
    try:
        st = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or not os.path.samestat(st, opened):
            os.close(fd)
            return None
    except BaseException:
        with suppress(OSError):
            os.close(fd)
        raise
    with os.fdopen(fd, "rb") as stream:
        return stream.readline(cap + 1)


def _local_machine_id():
    if sys.platform == "darwin":
        candidate = Path.home() / "Library" / "Application Support" / "Waffle" / "machine-id"
    elif os.name == "nt":
        base = os.environ.get("LOCALAPPDATA")
        if not base:
            return None
        candidate = Path(base) / "Waffle" / "machine-id"
    else:
        base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
        candidate = Path(base) / "waffle" / "machine-id"
    try:
        found = _read_regular_file(candidate, 128)
    except OSError:
        return None
    if not found:
        return None
    text = found[0].decode("ascii", "ignore").strip()
    return text if 16 <= len(text) <= 64 and LOCK_KEY_RE.fullmatch(text) else None


def _linux_boot_mark():
    try:
        boot = Path("/proc/sys/kernel/random/boot_id").read_text("ascii").strip()
        return f"{boot}.{os.stat('/proc/self/ns/pid').st_ino}"
    except (OSError, UnicodeError):
        return ""


def _linux_process_started(pid):
    try:
        state = Path("/proc", str(pid), "stat").read_bytes().rpartition(b") ")[2].split()
        return None if state[0] in (b"Z", b"X") else state[19].decode("ascii")
    except (OSError, IndexError, UnicodeError):
        pass
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return None
    except OSError:
        pass
    return ""


def _process_alive_on_this_machine(record, local_machine):
    """Return False only when the lock definitely belongs to an ended Waffle process on this computer."""
    if not local_machine or record.get("machine") != local_machine:
        return True
    pid = record.get("pid")
    if type(pid) is not int or not (0 < pid < (1 << 31)):
        return True
    if sys.platform.startswith("linux"):
        boot = _linux_boot_mark()
        mark, _, was = str(record.get("started") or "").partition(":")
        if not boot or not mark or mark != boot or not was:
            return True
        started = _linux_process_started(pid)
        return not (started is None or (started != "" and started != was))
    if sys.platform == "darwin":
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except OSError:
            return True
    return True


def _finite_timestamp_ms(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        return 0
    return int(value * 1000) if value < 1e11 else int(value)


def _parse_lock_record(key, raw, mtime_ms, *, allow_flat=False):
    if not isinstance(key, str) or not LOCK_KEY_RE.fullmatch(key) or not key.startswith("d-"):
        return None
    if len(raw) > LOCK_TEXT_CAP:
        return None
    try:
        obj = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None
    if not isinstance(obj, dict):
        return None
    if obj.get("atrium-lock") == 1 and isinstance(obj.get("data"), dict):
        data = obj["data"]
        doc = _clean_text(data.get("doc"), 128)
        if not doc or doc_lock_key(doc) != key:
            return None
        pid = obj.get("pid")
        return {
            "key": key,
            "doc": doc,
            "doc_name": _clean_text(data.get("docName"), 120),
            "owner": _clean_text(data.get("name"), 64) or "Someone",
            "session": _clean_text(obj.get("session"), 80),
            "machine": _clean_text(obj.get("machine"), 80),
            "pid": pid if type(pid) is int and 0 < pid < (1 << 31) else None,
            "started": obj.get("started") if isinstance(obj.get("started"), str) else "",
            "written": _finite_timestamp_ms(obj.get("written")) or mtime_ms,
        }
    if not allow_flat:
        return None
    doc = _clean_text(obj.get("doc") or obj.get("docId") or key[2:], 128)
    if not doc or doc_lock_key(doc) != key:
        return None
    pid = obj.get("pid")
    written = 0
    for field in ("written", "updatedAt", "heartbeat", "timestamp"):
        written = _finite_timestamp_ms(obj.get(field))
        if written:
            break
    owner = _clean_text(obj.get("name") or obj.get("owner") or obj.get("user"), 64) or "Someone"
    return {
        "key": key,
        "doc": doc,
        "doc_name": _clean_text(obj.get("docName") or obj.get("documentName"), 120),
        "owner": owner,
        "session": _clean_text(obj.get("session"), 80),
        "machine": _clean_text(obj.get("machine"), 80),
        "pid": pid if type(pid) is int and 0 < pid < (1 << 31) else None,
        "started": obj.get("started") if isinstance(obj.get("started"), str) else "",
        "written": written or mtime_ms,
    }


def _scan_edit_locks(manifest_path):
    """Discover edit-lock sidecars beside the manifest (<manifest>.d-*.waffle-lock) and under .waffle-lock/d-*.json."""
    root = manifest_path.parent
    prefix = manifest_path.name + "."
    suffixes = (".waffle-lock", ".atrium-lock") if manifest_path.suffix.lower() == ".atrium" else (".waffle-lock",)
    entries = []
    try:
        names = sorted(os.listdir(root))
    except OSError:
        return entries
    for name in names:
        if len(entries) >= LOCK_LIST_CAP:
            break
        if not name.startswith(prefix):
            continue
        matched_suffix = next((s for s in suffixes if name.endswith(s)), None)
        if not matched_suffix:
            continue
        key = name[len(prefix):-len(matched_suffix)]
        if not key.startswith("d-") or not LOCK_KEY_RE.fullmatch(key):
            continue
        sidecar = root / name
        try:
            found = _read_regular_file(sidecar, LOCK_TEXT_CAP)
        except OSError:
            entries.append((key, name, None, int(time.time() * 1000)))
            continue
        if found is None:
            continue
        raw, mtime_ms = found
        entries.append((key, name, _parse_lock_record(key, raw, mtime_ms, allow_flat=False), mtime_ms))

    lock_dir = root / ".waffle-lock"
    try:
        dir_st = os.lstat(lock_dir)
    except OSError:
        dir_st = None
    if dir_st is not None and stat.S_ISDIR(dir_st.st_mode):
        try:
            dir_names = sorted(os.listdir(lock_dir))
        except OSError:
            dir_names = ()
        for name in dir_names:
            if len(entries) >= LOCK_LIST_CAP:
                break
            if not name.startswith("d-") or not name.endswith(".json"):
                continue
            key = name[:-5]
            if not LOCK_KEY_RE.fullmatch(key):
                continue
            sidecar = lock_dir / name
            try:
                found = _read_regular_file(sidecar, LOCK_TEXT_CAP)
            except OSError:
                entries.append((key, f".waffle-lock/{name}", None, int(time.time() * 1000)))
                continue
            if found is None:
                continue
            raw, mtime_ms = found
            entries.append((key, f".waffle-lock/{name}", _parse_lock_record(key, raw, mtime_ms, allow_flat=True), mtime_ms))
    return entries


def _manifest_documents(manifest_path):
    """Map saved document relative paths (case-folded) -> (doc_id, doc_name, path) from the NDJSON manifest."""
    docs = {}
    try:
        st = os.lstat(manifest_path)
    except OSError:
        return docs
    if not stat.S_ISREG(st.st_mode):
        return docs
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(manifest_path, flags)
    except OSError:
        return docs
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or not os.path.samestat(st, opened):
            os.close(fd)
            return docs
    except OSError:
        with suppress(OSError):
            os.close(fd)
        return docs
    try:
        with os.fdopen(fd, "rb") as stream:
            first = True
            for line in stream:
                if first:
                    first = False
                    continue
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                except (ValueError, RecursionError):
                    continue
                if isinstance(row, dict) and row.get("kind") == "document":
                    doc_id, rel_path = row.get("id"), row.get("path")
                    if isinstance(doc_id, str) and doc_id and isinstance(rel_path, str) and rel_path:
                        docs[rel_path.lower()] = (doc_id, _clean_text(row.get("name"), 120) or Path(rel_path).stem, rel_path)
    except OSError:
        return docs
    return docs


def _plan_document_targets(manifest_path, plan):
    """Return {doc_id: (doc_name, rel_path)} for every document modified, renamed, or removed by plan."""
    saved_docs = _manifest_documents(manifest_path)
    targets = {}
    root = manifest_path.parent
    for entry in plan or ():
        if not isinstance(entry, dict):
            continue
        rel_path = entry.get("path")
        if not isinstance(rel_path, str) or not rel_path or rel_path == manifest_path.name:
            continue
        matched = saved_docs.get(rel_path.lower())
        if matched:
            doc_id, doc_name, _ = matched
            targets.setdefault(doc_id, (doc_name, rel_path))
        text = entry.get("text")
        if isinstance(text, str):
            first_line = text.split("\n", 1)[0]
            try:
                head = json.loads(first_line)
            except (ValueError, RecursionError):
                head = None
            if isinstance(head, dict) and head.get("kind") in DOC_KINDS and isinstance(head.get("id"), str) and head["id"]:
                targets.setdefault(head["id"], (_clean_text(head.get("name"), 120) or Path(rel_path).stem, rel_path))
        elif not matched and rel_path.lower().endswith(DOC_EXTENSIONS):
            candidate = root / rel_path
            line = _read_first_line(candidate)
            if line:
                try:
                    head = json.loads(line)
                except (ValueError, RecursionError):
                    head = None
                if isinstance(head, dict) and head.get("kind") in DOC_KINDS and isinstance(head.get("id"), str) and head["id"]:
                    targets.setdefault(head["id"], (_clean_text(head.get("name"), 120) or Path(rel_path).stem, rel_path))
    return targets


def check_document_locks(manifest_path, plan, *, force_locked=None, session_id=None, now_ms=None, stale_ms=LOCK_STALE_MS):
    """Refuse writes to any document with a non-dead edit lock sidecar (active, stale, or unreadable).
    Only skips locks whose local PID is definitely dead on this machine, or when WAFFLE_MCP_FORCE_LOCKED=1.
    Raises FolderError(state='locked')."""
    override = (os.environ.get("WAFFLE_MCP_FORCE_LOCKED") == "1") if force_locked is None else bool(force_locked)
    if override:
        return []
    targets = _plan_document_targets(manifest_path, plan)
    if not targets:
        return []
    locks = _scan_edit_locks(manifest_path)
    if not locks:
        return []
    now = int(time.time() * 1000) if now_ms is None else int(now_ms)
    local_machine = _local_machine_id()
    blocked = []
    for doc_id, (doc_name, rel_path) in targets.items():
        wanted_key = doc_lock_key(doc_id)
        for key, sidecar_name, record, mtime_ms in locks:
            if key != wanted_key and (record is None or record["doc"] != doc_id):
                continue
            if record is None:
                blocked.append({
                    "doc_id": doc_id,
                    "doc_name": doc_name,
                    "path": rel_path,
                    "owner": f"an unreadable lock sidecar ({sidecar_name})",
                    "session": "",
                    "stale": False,
                })
                break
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

    def check_locks(self, plan, *, force_locked=None, session_id=None, now_ms=None, stale_ms=LOCK_STALE_MS):
        return check_document_locks(self.path, plan, force_locked=force_locked, session_id=session_id, now_ms=now_ms, stale_ms=stale_ms)

    def commit(self, project_id, plan, read_set, *, force_locked=None):
        check_document_locks(self.path, plan, force_locked=force_locked)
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
