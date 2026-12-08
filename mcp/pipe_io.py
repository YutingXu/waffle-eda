"""Vectored Unix writev(2) stream helper shared across MCP Python modules."""
import os

MAX_IOV = 64


def advance_iov(views, written):
    for i, view in enumerate(views):
        n = len(view)
        if written < n:
            return [view[written:], *views[i + 1:]] if written else views[i:]
        written -= n
    return []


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
                try:
                    n = os.writev(fd, views[:MAX_IOV])
                except InterruptedError:
                    continue
                if n <= 0:
                    raise OSError("Short vectored write made no progress.")
                views = advance_iov(views, n)
            return
    for view in views:
        stream.write(view)
    stream.flush()
