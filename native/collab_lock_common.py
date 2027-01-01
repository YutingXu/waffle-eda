"""Shared Python primitives for Waffle collaboration lock sidecars (.waffle-lock)."""
import ctypes
import errno
import json
import math
import os
from pathlib import Path
import re
import stat
import struct
import sys
import tempfile
import time

LOCK_SUFFIX = ".waffle-lock"
LOCK_TEXT_CAP = 16 * 1024
LOCK_DATA_CAP = 8 * 1024
LOCK_LIST_CAP = 256
LOCK_STALE_MS = 45_000
LOCK_STALE_PRESENCE_MS = 24 * 60 * 60 * 1000
IO_REPARSE_TAG_NAME_SURROGATE = 0x20000000

_UNSAFE_TEXT = re.compile(r"[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]")
_WIN_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
_WIN_STILL_ACTIVE = 259
_WIN_ERROR_INVALID_PARAMETER = 87
_WIN_FILETIME_EPOCH_TICKS = 504_911_232_000_000_000
_DARWIN_LIB = None
_WIN_KERNEL32 = None

LINK_UNSUPPORTED = frozenset((
    errno.EPERM, errno.EACCES, errno.EOPNOTSUPP,
    getattr(errno, "ENOTSUP", errno.EOPNOTSUPP), errno.ENOSYS, errno.EXDEV, errno.EINVAL,
))
FCHMOD_UNSUPPORTED = frozenset((
    errno.EPERM, errno.EOPNOTSUPP,
    getattr(errno, "ENOTSUP", errno.EOPNOTSUPP), errno.ENOSYS, errno.EINVAL,
))

_AT_FDCWD = -100
_RENAME_NOREPLACE = 1
_RENAME_EXCL = 4


def _init_rename_noreplace():
    if not (sys.platform.startswith("linux") or sys.platform == "darwin"):
        return None
    try:
        libc = ctypes.CDLL(None, use_errno=True)
    except (OSError, TypeError):
        return None
    if sys.platform.startswith("linux") and hasattr(libc, "renameat2"):
        fn = libc.renameat2
        fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        return ("linux", fn)
    if sys.platform == "darwin" and hasattr(libc, "renamex_np"):
        fn = libc.renamex_np
        fn.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        return ("darwin", fn)
    return None


_RENAME_IMPL = _init_rename_noreplace()


def clean_lock_text(value, limit=64):
    return _UNSAFE_TEXT.sub("", value).strip()[:limit] if isinstance(value, str) else ""


def finite_timestamp_ms(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        return 0
    return int(value * 1000) if value < 1e11 else int(value)


def is_lock_key(value):
    """Return True if value is a valid 1..64 ASCII lock key starting with alnum."""
    if not isinstance(value, str) or not 1 <= len(value) <= 64 or not value.isascii():
        return False
    return value[0].isalnum() and all(ch.isalnum() or ch in "-_" for ch in value)


def extract_lock_key(name, manifest, *, fold=False):
    """Return the validated lock key from '<manifest>.<key>.waffle-lock', or None."""
    if not isinstance(name, str) or not isinstance(manifest, str):
        return None
    prefix = manifest + "."
    if len(name) <= len(prefix) + len(LOCK_SUFFIX):
        return None
    head, tail = name[:len(prefix)], name[-len(LOCK_SUFFIX):]
    if fold:
        if head.lower() != prefix.lower() or tail.lower() != LOCK_SUFFIX.lower():
            return None
    elif head != prefix or tail != LOCK_SUFFIX:
        return None
    key = name[len(prefix):-len(LOCK_SUFFIX)]
    return key if is_lock_key(key) else None


def is_collab_lock_filename(name, manifest, *, fold=False):
    """Return True when name is a well-formed collaboration lock sidecar for manifest."""
    return extract_lock_key(name, manifest, fold=fold) is not None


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
    """FNV-1a 32-bit hash over UTF-16 code units to match JS charCodeAt(i) (collab-lock.js)."""
    h = 2166136261
    encoded = text.encode("utf-16-le", "surrogatepass")
    for code_unit in struct.unpack(f"<{len(encoded) // 2}H", encoded):
        h = ((h ^ code_unit) * 16777619) & 0xFFFFFFFF
    return _base36(h)


def doc_lock_key(doc_id):
    """Canonical edit-lock key for a document ID (matches WaffleCollabLock.docKey)."""
    s = str(doc_id)
    if re.fullmatch(r"[A-Za-z0-9_-]{1,60}", s):
        return "d-" + s
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "", s)[:40]
    return f"d-h{_fnv1a_32(s)}-{cleaned}"


def valid_lock_envelope(value):
    """Return True when value is a version-1 collaboration lock JSON object with a dict data payload."""
    return (isinstance(value, dict) and type(value.get("atrium-lock")) is int
            and value.get("atrium-lock") == 1 and isinstance(value.get("data"), dict))


def read_lock_sidecar(path, cap=LOCK_TEXT_CAP):
    """Open a regular non-symlink lock sidecar directly with O_NOFOLLOW|O_CLOEXEC + fstat.
    Returns (bytes, mtime_ms) when readable, None when absent/symlink/non-regular,
    or (None, mtime_ms) when a regular lock file is oversized or unreadable (fail closed)."""
    if os.name == "nt":
        try:
            st = os.lstat(str(path))
        except FileNotFoundError:
            return None
        except OSError:
            return None, round(time.time() * 1000)
        if not stat.S_ISREG(st.st_mode) or (getattr(st, "st_reparse_tag", 0) & IO_REPARSE_TAG_NAME_SURROGATE):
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
            return None, round(time.time() * 1000)
        return (None, round(st.st_mtime * 1000)) if stat.S_ISREG(st.st_mode) else None
    try:
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode):
                return None
            mtime_ms = round(info.st_mtime * 1000)
            if info.st_size > cap:
                return None, mtime_ms
            payload = handle.read(cap + 1)
            if len(payload) > cap:
                return None, mtime_ms
            return payload, mtime_ms
    except OSError:
        return None, round(time.time() * 1000)


def parse_edit_lock_record(key, raw, mtime_ms, *, fold=False):
    """Parse and validate an edit-lock sidecar JSON payload, returning a normalized dict or None."""
    if not is_lock_key(key) or not (key.lower() if fold else key).startswith("d-") or len(raw) > LOCK_TEXT_CAP:
        return None
    try:
        obj = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None
    if not valid_lock_envelope(obj):
        return None
    data = obj["data"]
    doc = clean_lock_text(data.get("doc"), 128)
    if not doc:
        return None
    expected_key = doc_lock_key(doc)
    if (expected_key.lower() != key.lower()) if fold else (expected_key != key):
        return None
    pid = obj.get("pid")
    return {
        "key": expected_key if fold else key,
        "doc": doc,
        "doc_name": clean_lock_text(data.get("docName"), 120),
        "owner": clean_lock_text(data.get("name"), 64) or "Someone",
        "session": clean_lock_text(obj.get("session"), 80),
        "machine": clean_lock_text(obj.get("machine"), 80),
        "pid": pid if type(pid) is int and 0 < pid < (1 << 31) else None,
        "started": obj.get("started") if isinstance(obj.get("started"), str) else "",
        "written": finite_timestamp_ms(obj.get("written")) or mtime_ms,
    }


def read_regular_file(path, cap=LOCK_TEXT_CAP):
    """Read a regular, non-symlink file up to cap bytes.
    Returns (bytes, mtime_ms) or None if absent, a symlink, non-regular, or over cap."""
    found = read_lock_sidecar(path, cap)
    if found is None or found[0] is None:
        return None
    return found


def linux_boot_mark():
    """This boot of this computer and its process namespace: process ids mean the same only within both.
    A home folder on the network, or a container, shares the machine id. '' when it can't be told."""
    try:
        boot = Path("/proc/sys/kernel/random/boot_id").read_text("ascii").strip()
        return f"{boot}.{os.stat('/proc/self/ns/pid').st_ino}"
    except (OSError, UnicodeError):
        return ""


def linux_process_started(pid):
    """A process's start time: with its id it names one process, also after the id is used again.
    None when no such process runs, '' when it can't be told."""
    try:
        state = Path("/proc", str(pid), "stat").read_bytes().rpartition(b") ")[2].split()
        return None if state[0] in (b"Z", b"X") else state[19].decode("ascii")
    except (OSError, IndexError, UnicodeError):
        pass
    try:
        os.kill(pid, 0)   # /proc can hide another account's process
    except ProcessLookupError:
        return None
    except OSError:
        pass
    return ""


def _darwin_lib():
    global _DARWIN_LIB
    if _DARWIN_LIB is None:
        lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
        lib.sysctlbyname.argtypes = [
            ctypes.c_char_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t,
        ]
        lib.sysctlbyname.restype = ctypes.c_int
        lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
        lib.proc_pidinfo.restype = ctypes.c_int
        _DARWIN_LIB = lib
    return _DARWIN_LIB


def darwin_boot_mark():
    try:
        buf = ctypes.create_string_buffer(128)
        size = ctypes.c_size_t(len(buf))
        if _darwin_lib().sysctlbyname(b"kern.bootsessionuuid", buf, ctypes.byref(size), None, 0) != 0:
            return ""
        return buf.value.decode("ascii", "ignore").strip()
    except OSError:
        return ""


def darwin_process_started(pid):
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


class _WinFileTime(ctypes.Structure):
    _fields_ = [("dwLowDateTime", ctypes.c_uint32), ("dwHighDateTime", ctypes.c_uint32)]


def windows_boot_mark():
    """Read the volatile HKCU\\Software\\WaffleSignIn\\mark value set by the Windows host."""
    if os.name != "nt":
        return ""
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\WaffleSignIn") as key:
            value, _ = winreg.QueryValueEx(key, "mark")
        return value.strip() if isinstance(value, str) else ""
    except (ImportError, OSError, AttributeError):
        return ""


def _windows_kernel32():
    global _WIN_KERNEL32
    windll = getattr(ctypes, "windll", None)
    if windll is None:
        return None, False
    if hasattr(ctypes, "WinDLL") and isinstance(windll, ctypes.LibraryLoader):
        if _WIN_KERNEL32 is None:
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            handle_t = ctypes.c_void_p
            k32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
            k32.OpenProcess.restype = handle_t
            k32.GetExitCodeProcess.argtypes = [handle_t, ctypes.POINTER(ctypes.c_uint32)]
            k32.GetExitCodeProcess.restype = ctypes.c_int
            k32.GetProcessTimes.argtypes = [
                handle_t,
                ctypes.POINTER(_WinFileTime),
                ctypes.POINTER(_WinFileTime),
                ctypes.POINTER(_WinFileTime),
                ctypes.POINTER(_WinFileTime),
            ]
            k32.GetProcessTimes.restype = ctypes.c_int
            k32.CloseHandle.argtypes = [handle_t]
            k32.CloseHandle.restype = ctypes.c_int
            _WIN_KERNEL32 = k32
        return _WIN_KERNEL32, True
    return getattr(windll, "kernel32", None), False


def windows_process_started(pid):
    """Return .NET UTC ticks string for a running Windows PID, None if ended, or '' if unknown."""
    if os.name != "nt":
        return ""
    try:
        kernel32, use_last_error = _windows_kernel32()
        if kernel32 is None:
            return ""
        handle = kernel32.OpenProcess(_WIN_PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
        if not handle:
            err = ctypes.get_last_error() if use_last_error else kernel32.GetLastError()
            return None if err == _WIN_ERROR_INVALID_PARAMETER else ""
        try:
            exit_code = ctypes.c_uint32(0)
            if kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)) and exit_code.value != _WIN_STILL_ACTIVE:
                return None
            creation, exit_t, kernel_t, user_t = _WinFileTime(), _WinFileTime(), _WinFileTime(), _WinFileTime()
            if not kernel32.GetProcessTimes(
                handle,
                ctypes.byref(creation),
                ctypes.byref(exit_t),
                ctypes.byref(kernel_t),
                ctypes.byref(user_t),
            ):
                return ""
            filetime = (int(creation.dwHighDateTime) << 32) | int(creation.dwLowDateTime)
            return str(filetime + _WIN_FILETIME_EPOCH_TICKS) if filetime > 0 else ""
        finally:
            kernel32.CloseHandle(handle)
    except (OSError, AttributeError, ValueError, TypeError):
        return ""


def process_alive_on_this_machine(record, local_machine, *, boot=None, process_started_fn=None):
    """Return False only when the lock definitely belongs to an ended Waffle process on this computer."""
    if not local_machine or not isinstance(record, dict) or record.get("machine") != local_machine:
        return True
    pid = record.get("pid")
    if type(pid) is not int or not (0 < pid < (1 << 31)):
        return True
    mark, _, was = str(record.get("started") or "").partition(":")
    if not mark or not was:
        return True
    if boot is None or process_started_fn is None:
        if os.name == "nt":
            boot = windows_boot_mark() if boot is None else boot
            process_started_fn = windows_process_started if process_started_fn is None else process_started_fn
        elif sys.platform.startswith("linux"):
            boot = linux_boot_mark() if boot is None else boot
            process_started_fn = linux_process_started if process_started_fn is None else process_started_fn
        elif sys.platform == "darwin":
            boot = darwin_boot_mark() if boot is None else boot
            process_started_fn = darwin_process_started if process_started_fn is None else process_started_fn
        else:
            return True
    if not boot or mark != boot:
        return True
    started = process_started_fn(pid)
    return not (started is None or (started != "" and started != was))


def local_machine_id(folder=None):
    """Read the persisted Waffle machine-id from folder or the OS default support directory."""
    if folder is not None:
        candidate = Path(folder) / "machine-id"
    elif sys.platform == "darwin":
        candidate = Path.home() / "Library" / "Application Support" / "Waffle" / "machine-id"
    elif os.name == "nt":
        base = os.environ.get("LOCALAPPDATA")
        if not base:
            return None
        candidate = Path(base) / "Waffle" / "machine-id"
    else:
        base = os.environ.get("XDG_DATA_HOME", "")
        if not base or not os.path.isabs(base):
            base = os.path.join(os.path.expanduser("~"), ".local", "share")
        candidate = Path(base) / "waffle" / "machine-id"
    try:
        found = read_regular_file(candidate, 128)
    except OSError:
        return None
    if not found:
        return None
    text = found[0].decode("ascii", "ignore").strip()
    return text if 16 <= len(text) <= 64 and is_lock_key(text) else None


def fsync_dir(folder):
    """Best-effort directory fsync so renames/links survive power loss."""
    try:
        fd = os.open(str(folder), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_CLOEXEC", 0))
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def safe_fchmod(fd, mode):
    """Apply POSIX mode bits, ignoring unsupported-chmod errors on SMB/FAT/exFAT/FUSE mounts."""
    if mode is None or not hasattr(os, "fchmod"):
        return
    try:
        os.fchmod(fd, mode)
    except OSError as error:
        if error.errno not in FCHMOD_UNSUPPORTED:
            raise


def write_fd_synced(fd, payload, mode=0o644):
    """Transfer fd to os.fdopen immediately so it cannot leak, apply mode, write and fsync."""
    with os.fdopen(fd, "wb") as out:
        safe_fchmod(out.fileno(), mode)
        out.write(payload)
        out.flush()
        os.fsync(out.fileno())


def stage_file(destination, payload, mode=0o644, *, collaboration_lock=True):
    """Create, write, and fsync a staged temporary file beside destination."""
    destination = Path(destination)
    prefix = ".waffle.pending-" if collaboration_lock else "." + destination.name + "."
    suffix = LOCK_SUFFIX if collaboration_lock else ""
    fd, temporary = tempfile.mkstemp(prefix=prefix, suffix=suffix, dir=str(destination.parent))
    try:
        write_fd_synced(fd, payload, mode)
        return temporary
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def rename_noreplace(source, destination):
    """Atomic rename that fails with FileExistsError if destination exists.
    Returns True on success, or None when the OS/filesystem does not support it."""
    if _RENAME_IMPL is None:
        return None
    kind, fn = _RENAME_IMPL
    src_b, dst_b = os.fsencode(source), os.fsencode(destination)
    rc = (fn(_AT_FDCWD, src_b, _AT_FDCWD, dst_b, _RENAME_NOREPLACE)
          if kind == "linux" else fn(src_b, dst_b, _RENAME_EXCL))
    if rc == 0:
        return True
    err = ctypes.get_errno()
    if err == errno.EEXIST:
        raise FileExistsError(err, os.strerror(err), destination)
    if err in LINK_UNSUPPORTED:
        return None
    raise OSError(err, os.strerror(err), destination)


def publish_exclusive(staged, destination, payload=None, *, sync_dir=True, mode=0o644):
    """Publish staged file to destination exclusively without overwriting an existing entry.

    Tries: (1) hard link, (2) renameat2(RENAME_NOREPLACE)/renamex_np(RENAME_EXCL),
    (3) O_CREAT|O_EXCL fallback writing payload (unlinking partial destination on write error).

    Returns:
        "linked"  - linked at destination (caller still owns staged and should unlink it)
        "renamed" - staged itself was renamed to destination (caller must NOT unlink staged)
        "created" - created via O_CREAT|O_EXCL fallback (caller still owns staged)
        "exists"  - destination already exists (or final symlink)
    Raises OSError on unexpected filesystem/write errors.
    """
    dst_path = Path(destination)
    dst = str(dst_path)
    src = str(staged)
    try:
        os.link(src, dst, follow_symlinks=False)
        if sync_dir:
            fsync_dir(dst_path.parent)
        return "linked"
    except FileExistsError:
        return "exists"
    except OSError as error:
        if error.errno not in LINK_UNSUPPORTED:
            raise
    try:
        if rename_noreplace(src, dst):
            if sync_dir:
                fsync_dir(dst_path.parent)
            return "renamed"
    except FileExistsError:
        return "exists"
    if payload is None:
        raise OSError(errno.EOPNOTSUPP, "No payload available for exclusive fallback", dst)
    flags = (os.O_WRONLY | os.O_CREAT | os.O_EXCL
             | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0))
    try:
        fd = os.open(dst, flags, mode)
    except FileExistsError:
        return "exists"
    except OSError as open_error:
        if open_error.errno in (errno.EEXIST, errno.ELOOP):
            return "exists"
        raise
    try:
        write_fd_synced(fd, payload, mode)
    except BaseException:
        try:
            os.unlink(dst)
        except OSError:
            pass
        raise
    if sync_dir:
        fsync_dir(dst_path.parent)
    return "created"
