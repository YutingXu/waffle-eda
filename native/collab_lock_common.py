"""Shared Python primitives for Waffle collaboration lock sidecars (.waffle-lock)."""
import ctypes
import errno
import os
from pathlib import Path
import re
import stat
import sys
import tempfile

LOCK_SUFFIX = ".waffle-lock"
LOCK_TEXT_CAP = 16 * 1024
LOCK_DATA_CAP = 8 * 1024
LOCK_LIST_CAP = 256
LOCK_STALE_MS = 45_000
LOCK_STALE_PRESENCE_MS = 24 * 60 * 60 * 1000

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


def is_lock_key(value):
    """Return True if value is a valid 1..64 ASCII lock key starting with alnum."""
    if not isinstance(value, str) or not 1 <= len(value) <= 64 or not value.isascii():
        return False
    return value[0].isalnum() and all(ch.isalnum() or ch in "-_" for ch in value)


def extract_lock_key(name, manifest):
    """Return the validated lock key from '<manifest>.<key>.waffle-lock', or None."""
    if not isinstance(name, str) or not isinstance(manifest, str):
        return None
    prefix = manifest + "."
    if not (name.startswith(prefix) and name.endswith(LOCK_SUFFIX)):
        return None
    key = name[len(prefix):-len(LOCK_SUFFIX)]
    return key if is_lock_key(key) else None


def is_collab_lock_filename(name, manifest):
    """Return True when name is a well-formed collaboration lock sidecar for manifest."""
    return extract_lock_key(name, manifest) is not None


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


def read_regular_file(path, cap=LOCK_TEXT_CAP):
    """Read a regular, non-symlink file up to cap bytes.
    Returns (bytes, mtime_ms) or None if absent, a symlink, non-regular, or over cap."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    flags = (os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
             | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_BINARY", 0))
    try:
        fd = os.open(path, flags)
    except FileNotFoundError:
        return None
    except OSError as exc:
        if exc.errno in (errno.ELOOP, getattr(errno, "EMLINK", errno.ELOOP)):
            return None
        raise
    with os.fdopen(fd, "rb") as handle:
        opened = os.fstat(handle.fileno())
        if not stat.S_ISREG(opened.st_mode) or not os.path.samestat(st, opened):
            return None
        chunks = []
        total = 0
        while total <= cap:
            chunk = handle.read(min(8192, cap - total + 1))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        if total > cap:
            return None
        return b"".join(chunks), int(opened.st_mtime * 1000)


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
