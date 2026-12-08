"""Vectored Unix writev(2) stream helpers shared across MCP Python modules."""
import os


def _max_iov():
    if hasattr(os, "writev") and hasattr(os, "sysconf"):
        try:
            limit = os.sysconf("SC_IOV_MAX")
            if limit >= 16:
                return min(64, limit)
        except (ValueError, OSError):
            pass
    return 64


MAX_IOV = _max_iov()


def advance_iov(buffers, written):
    """Return zero-copy memoryview slices remaining after `written` bytes."""
    remaining = []
    skip = written
    for buf in buffers:
        n = len(buf)
        if skip >= n:
            skip -= n
            continue
        if skip:
            remaining.append(buf[skip:])
            skip = 0
        else:
            remaining.append(buf)
    return remaining


def write_parts(stream, parts):
    """Write discontiguous buffers with Unix writev(2) when available, else stream writes."""
    views = [memoryview(p) for p in parts if p]
    if not views:
        return
    if hasattr(os, "writev"):
        try:
            stream.flush()
            fd = stream.fileno()
        except (AttributeError, OSError):
            fd = -1
        if fd >= 0:
            while views:
                batch = views if len(views) <= MAX_IOV else views[:MAX_IOV]
                try:
                    written = os.writev(fd, batch)
                except InterruptedError:
                    continue
                if written <= 0:
                    raise OSError("Short vectored write made no progress.")
                views = advance_iov(views, written)
            return
    for view in views:
        stream.write(view)
    stream.flush()
