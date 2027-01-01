"""Use the native folder transaction API for one explicit CLI/MCP selection."""
from contextlib import contextmanager, suppress
import base64
import ctypes
import errno
import hashlib
import json
import math
import os
from pathlib import Path
import re
import stat
import struct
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
    LOCK_LIST_CAP,
    LOCK_STALE_MS,
    LOCK_TEXT_CAP,
    doc_lock_key,
    is_lock_key,
    linux_boot_mark,
    linux_process_started,
    local_machine_id,
)
from pipe_io import write_parts

MAX_REPLY = (512 << 20) * 4 // 3 + (4 << 20)
_UNSAFE_TEXT = re.compile(r"[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]")
_DARWIN_LIB = None
_local_machine_id = local_machine_id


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
    return _UNSAFE_TEXT.sub("", value).strip()[:limit] if isinstance(value, str) else ""


def _finite_timestamp_ms(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        return 0
    return int(value * 1000) if value < 1e11 else int(value)


def _read_lock_sidecar(path, cap=LOCK_TEXT_CAP):
    """Open a regular non-symlink lock sidecar directly with O_NOFOLLOW|O_CLOEXEC + fstat.
    Returns (bytes, mtime_ms) when readable, None when absent/symlink/non-regular,
    or (None, mtime_ms) when a regular lock file is oversized or unreadable (fail closed)."""
    if os.name == "nt":
        try:
            st = os.lstat(str(path))
        except FileNotFoundError:
            return None
        except OSError:
            return None, int(time.time() * 1000)
        if not stat.S_ISREG(st.st_mode) or (getattr(st, "st_reparse_tag", 0) & 0x20000000):
            return None
    flags = (os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
             | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0))
    try:
        fd = os.open(str(path), flags)
    except FileNotFoundError:
        return None
    except OSError as exc:
        if exc.errno in (errno.ELOOP, getattr(errno, "EMLINK", errno.ELOOP)):
            return None
        try:
            st = os.lstat(str(path))
        except FileNotFoundError:
            return None
        except OSError:
            return None, int(time.time() * 1000)
        return (None, int(st.st_mtime * 1000)) if stat.S_ISREG(st.st_mode) else None
    try:
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode):
                return None
            mtime_ms = int(info.st_mtime * 1000)
            if info.st_size > cap:
                return None, mtime_ms
            payload = handle.read(cap + 1)
            if len(payload) > cap:
                return None, mtime_ms
            return payload, mtime_ms
    except OSError:
        return None, int(time.time() * 1000)


def _darwin_lib():
    global _DARWIN_LIB
    if _DARWIN_LIB is None:
        lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
        lib.sysctlbyname.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t]
        lib.sysctlbyname.restype = ctypes.c_int
        lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
        lib.proc_pidinfo.restype = ctypes.c_int
        _DARWIN_LIB = lib
    return _DARWIN_LIB


def _darwin_boot_mark():
    try:
        buf = ctypes.create_string_buffer(128)
        size = ctypes.c_size_t(len(buf))
        if _darwin_lib().sysctlbyname(b"kern.bootsessionuuid", buf, ctypes.byref(size), None, 0) != 0:
            return ""
        return buf.value.decode("ascii", "ignore").strip()
    except OSError:
        return ""


def _darwin_process_started(pid):
    try:
        buf = ctypes.create_string_buffer(136)
        if _darwin_lib().proc_pidinfo(pid, 3, 0, buf, 136) == 136:
            if struct.unpack_from("=I", buf.raw, 4)[0] == 5:  # SZOMB
                return None
            sec, usec = struct.unpack_from("=QQ", buf.raw, 120)
            return f"{sec}.{usec}"
    except OSError:
        return ""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return None
    except OSError:
        return ""
    return ""


def _process_alive_on_this_machine(record, local_machine):
    """Return False only when the lock definitely belongs to an ended Waffle process on this computer."""
    if not local_machine or record.get("machine") != local_machine:
        return True
    pid = record.get("pid")
    if type(pid) is not int or not (0 < pid < (1 << 31)):
        return True
    mark, _, was = str(record.get("started") or "").partition(":")
    if not mark or not was:
        return True
    if sys.platform.startswith("linux"):
        boot = linux_boot_mark()
        if not boot or mark != boot:
            return True
        started = linux_process_started(pid)
        return not (started is None or (started != "" and started != was))
    if sys.platform == "darwin":
        boot = _darwin_boot_mark()
        if not boot or mark != boot:
            return True
        started = _darwin_process_started(pid)
        return not (started is None or (started != "" and started != was))
    return True


def _parse_lock_record(key, raw, mtime_ms):
    if not is_lock_key(key) or not key.startswith("d-") or len(raw) > LOCK_TEXT_CAP:
        return None
    try:
        obj = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None
    if not isinstance(obj, dict) or type(obj.get("atrium-lock")) is not int or obj.get("atrium-lock") != 1:
        return None
    data = obj.get("data")
    if not isinstance(data, dict):
        return None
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


def _scan_edit_locks(manifest_path):
    """Discover edit-lock sidecars beside the manifest (<manifest>.d-*.waffle-lock)."""
    root = manifest_path.parent
    prefix = manifest_path.name + "."
    suffix = ".waffle-lock"
    fold = sys.platform == "darwin" or os.name == "nt"
    match_prefix = prefix.lower() if fold else prefix
    match_suffix = suffix.lower() if fold else suffix
    try:
        names = sorted(os.listdir(root))
    except OSError as exc:
        raise FolderError(f"Could not inspect project lock files in {root}: {exc}") from exc
    entries = []
    for name in names:
        if len(entries) >= LOCK_LIST_CAP:
            break
        if len(name) <= len(prefix) + len(suffix):
            continue
        head, tail = name[:len(prefix)], name[-len(suffix):]
        if (head.lower() if fold else head) != match_prefix or (tail.lower() if fold else tail) != match_suffix:
            continue
        key = name[len(prefix):-len(suffix)]
        if not (key.lower() if fold else key).startswith("d-") or not is_lock_key(key):
            continue
        found = _read_lock_sidecar(root / name, LOCK_TEXT_CAP)
        if found is None:
            continue
        raw, mtime_ms = found
        record = None if raw is None else _parse_lock_record(key, raw, mtime_ms)
        entries.append((key, name, record, mtime_ms))
    return entries


def _target_documents(targets):
    """Extract {doc_id: (doc_name, rel_path)} from touched-document metadata or inline plan headers."""
    docs = {}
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
        text = entry.get("text")
        if isinstance(text, str) and rel_path:
            try:
                head = json.loads(text.split("\n", 1)[0])
            except (ValueError, RecursionError):
                head = None
            if isinstance(head, dict) and head.get("kind") != "project" and isinstance(head.get("id"), str) and head["id"]:
                docs.setdefault(head["id"], (_clean_text(head.get("name"), 120) or Path(rel_path).stem, rel_path))
    return docs


def check_document_locks(manifest_path, targets, *, force_locked=None, session_id=None, now_ms=None, stale_ms=LOCK_STALE_MS):
    """Refuse writes to any document with a non-dead edit lock sidecar (active, stale, or unreadable).
    Only skips locks whose local PID is definitely dead on this machine, or when WAFFLE_MCP_FORCE_LOCKED=1.
    Raises FolderError(state='locked')."""
    override = (os.environ.get("WAFFLE_MCP_FORCE_LOCKED") == "1") if force_locked is None else bool(force_locked)
    if override:
        return []
    docs = _target_documents(targets)
    if not docs:
        return []
    locks = _scan_edit_locks(manifest_path)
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
