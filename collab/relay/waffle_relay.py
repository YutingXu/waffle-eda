#!/usr/bin/env python3
"""Waffle collaboration relay: signalling, fallback relaying and TURN credentials for live sessions.

Editors in one room meet here. The relay introduces them (WebRTC offers, answers and candidates,
sealed with the room key so the relay cannot read them), forwards their end-to-end encrypted
messages when no direct or TURN data channel works, and hands each joining editor short-lived
TURN credentials (coturn's use-auth-secret REST scheme). It never sees a room key, a project or a
cursor: clients encrypt with AES-256-GCM under a key derived from the room key they share out of
band (app/collab-transport.js), and the relay only checks that a joining connection knows the
room's join token (SHA-256(token) == room id). It stores nothing and logs no content.

Python 3.8+ standard library only.

    python3 collab/relay/waffle_relay.py --dev                # 127.0.0.1:8765, also serves app/ to try it
    python3 collab/relay/waffle_relay.py --host 0.0.0.0       # the local network (ws://)
    python3 collab/relay/waffle_relay.py --cert c.pem --key k.pem   # wss:// without a proxy
    # behind Caddy (deploy/collab-server): --trust-proxy --turn-host DOMAIN --turn-secret-file FILE

HTTP: GET /healthz (JSON status), GET /join (the invitation landing page; the invitation itself
stays in the URL fragment, which browsers never send). Anything else that asks for a WebSocket
upgrade is the relay.

Protocol (JSON text frames, op=0x1):
  client: {t:"join", room, auth, v:2, own?, host?}   own: an owner token; the room's first joiner sets it.
          host: a personal host token, needed to open a room only on a private relay (--hosts-file);
          joining an existing room never needs one: guests only need the session link.
  relay:  {t:"joined", v:2, bin:1, id, peers:[ids], ice:[RTCIceServer], ttl, owner:bool} | {t:"error", e}
  owner:  {t:"attest", id}   the room's owner (its host) vouches that this connection proved it holds
          the room key (collab-transport.js); TURN credentials go only to vouched members.
  relay:  {t:"peer", id, joined:true|false}, {t:"peers", n} (v1 editors)
  client: {t:"m", d, to?:[ids]}          ->  others: {t:"m", d, from}
  client: {t:"sig", to:id, d}            ->  that peer: {t:"sig", from, d}
  client: {t:"ice"} -> {t:"ice", ice, ttl};  {t:"p"} -> {t:"p"}: keepalive, answered (liveness check)

Binary routed frames (op=0x2, post-join, advertised via joined.bin=1):
  4-byte header [0x51, lane (0..3), flags, addrField] + optional length-prefixed ASCII CIDs +
  non-empty opaque E2EE payload. Lanes drain strictly in priority order (0 control/PQ handshake >
  1 interactive edits > 2 sheddable presence > 3 bulk assets), FIFO within each lane. Flag bits
  0..2 (0x07) are relay-owned routing bits (0x01 broadcast, 0x02 unicast list, 0x04 has-sender);
  bits 3..7 (0xF8, e.g. 0x08 compressed) are preserved verbatim for E2EE AAD binding. Outbound
  sender rewriting adds len(sender_cid) bytes (17 B) on broadcast frames.

HTTP endpoints: GET /healthz (JSON status), GET /join and /host (invitation landing page; the
invitation stays in the URL fragment). Optional --allow-cidr / --block-cidr filter client IPs.

Limits (class Limits): message size, peers per room, rooms, connections overall and per address
(an IPv6 /64 counts as one address), joins per address per minute, per-connection rate (a fast
sender is slowed down, not cut off, so a host sending its project to several guests is never shut
out of its own room) and memory: each peer's outgoing queue is bounded, a sender stops being read
while a recipient is behind, a recipient that stays behind is disconnected, and all queues share
one budget. Rooms idle for two hours are closed.

TURN is the costly part, so it is rationed instead of locked: credentials (1 hour) go only to
members the room's host has vouched for once they proved they hold the room key, and only while
two such members are present; each room and each address get a bounded number per hour; and the
server can switch TURN off (--turn-off-file, e.g. at a monthly bandwidth cap) so sessions fall
back to direct and relay paths. STUN is always offered.

See collab/relay/README.md, deploy/collab-server/ and docs/collaboration.md (threat model).
"""
import argparse
import asyncio
import base64
import collections
import hashlib
import hmac
import ipaddress
import json
import mimetypes
import os
from pathlib import Path
import re
import secrets
import socket
import ssl
import struct
import sys
import time

GUID = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
HEX64 = re.compile(r"[0-9a-f]{64}\Z")
CID = re.compile(r"c[0-9a-f]{16}\Z")
VERSION = 2

BIN_MAGIC_VER = 0x51
BIN_FLAG_BROADCAST = 0x01
BIN_FLAG_UNICAST = 0x02
BIN_FLAG_HAS_SENDER = 0x04
BIN_MAX_LANE = 3
BIN_MAX_RECIPIENTS = 64
BIN_MAX_CID_LEN = 32


def parse_cidrs(items, max_entries=256):
    if items is None:
        return ()
    if isinstance(items, (str, bytes)):
        raise ValueError("CIDR list must be a sequence of strings.")
    entries = tuple(items)
    if max_entries is not None and len(entries) > max_entries:
        raise ValueError("Too many CIDR entries (limit %d)." % max_entries)
    nets = []
    for raw in entries:
        if not isinstance(raw, str):
            raise ValueError("CIDR entry must be a string.")
        s = raw.strip()
        if not s or len(s) > 64:
            raise ValueError("CIDR entry must be a non-empty string up to 64 characters.")
        net = ipaddress.ip_network(s, strict=False)
        if net.version == 6 and net.network_address.ipv4_mapped is not None and net.prefixlen >= 96:
            net = ipaddress.ip_network((net.network_address.ipv4_mapped, net.prefixlen - 96), strict=False)
        nets.append(net)
    return tuple(nets)


def _merge_cidrs(first, second, max_entries=256):
    out = list(parse_cidrs(first, max_entries=max_entries))
    if second is not None:
        out.extend(parse_cidrs(second, max_entries=max_entries))
    if max_entries is not None and len(out) > max_entries:
        raise ValueError("Too many CIDR entries (limit %d)." % max_entries)
    return tuple(out)


def _same_digest(a, b):
    return a is not None and b is not None and hmac.compare_digest(a, b)


def parse_lan_proto(value):
    """Validate optional LAN protocol version (int 1..99; None or 0 means omitted)."""
    if value is None or (type(value) is int and value == 0):
        return None
    if type(value) is not int or not (1 <= value <= 99):
        raise ValueError("Invalid protocol version.")
    return value


def lan_info(lan):
    """Build the pre-join LAN info message, omitting optional proto when unset."""
    info = {"t": "info", "v": VERSION, "salt": lan.get("salt"), "name": lan.get("name"), "host": lan.get("host")}
    proto = parse_lan_proto(lan.get("proto"))
    if proto is not None:
        info["proto"] = proto
    return info


class Limits:
    frame = 1024 * 1024              # one WebSocket message (clients chunk larger bodies)
    pre_join_frame = 8 * 1024        # one WebSocket message before join (join / LAN info)
    max_fragments = 256              # continuation fragments allowed per WebSocket message
    signal = 64 * 1024               # one signalling message
    rooms = 256                      # rooms at once
    peers = 16                       # connections per room (the room's owner may still join a full room)
    connections = 512                # connections at once
    per_address = 32                 # connections from one address
    joins = 60                       # joins per address per minute
    join_timeout = 10.0              # seconds to send a join
    idle = 600.0                     # seconds without a message before a connection is closed
    rate_messages = 400              # messages per window per connection, then the sender waits
    rate_bytes = 24 * 1024 * 1024    # bytes per window per connection, then the sender waits
    rate_window = 10.0               # seconds
    queue = 6 * 1024 * 1024          # bytes waiting for one peer; beyond that the peer is too slow
    queue_soft = 3 * 1024 * 1024     # past this, senders to that peer wait (stop being read)
    queue_total = 128 * 1024 * 1024  # all peers' queues together; past this every sender waits
    stall = 5.0                      # seconds a recipient may stay behind before it is disconnected
    ice_every = 30.0                 # seconds between TURN credential refreshes per connection
    rooms_per_address = 8            # rooms one address (IPv6 /64) may have open
    turn_per_room = 40               # TURN credentials per room per hour
    turn_per_address = 60            # TURN credentials per address per hour
    room_idle = 2 * 3600.0           # seconds without a forwarded message before a room is closed
    lan_room_idle = 0.0              # the same for a session shared on the local network: 0, never (it ends with the host's session)
    sweep = 60.0                     # seconds between checks for idle rooms
    room_joins = 20                  # joins into one room per address per 10 minutes (new identities)
    reading = 160 * 1024 * 1024      # bytes reserved by messages being read and forwarded, all connections
    read_cost = 8                    # reserved per received byte: the frame, its unmasked copy, text, JSON, the frame out
    read_wait = 20.0                 # seconds a sender may wait for that budget before it is disconnected


def unmask(data, mask):
    n = len(data)
    if not n:
        return b""
    key = (mask * (n // 4 + 1))[:n]
    return (int.from_bytes(data, "big") ^ int.from_bytes(key, "big")).to_bytes(n, "big")


MAX_IOV = 64
MAX_BATCH_BYTES = 512 * 1024


def frame_head(op, n, mask=None):
    m = 0x80 if mask is not None else 0
    if n < 126:
        head = bytes((0x80 | op, m | n))
    elif n < 65536:
        head = struct.pack("!BBH", 0x80 | op, m | 126, n)
    else:
        head = struct.pack("!BBQ", 0x80 | op, m | 127, n)
    if mask is not None:
        if len(mask) != 4:
            raise ValueError("WebSocket mask must be 4 bytes.")
        return head + bytes(mask)
    return head


def frame_parts(op, payload):
    head = frame_head(op, len(payload))
    return (head, payload) if payload else (head,)


def frame(op, payload, mask=None):
    if mask is not None:
        return frame_head(op, len(payload), mask=mask) + unmask(payload, mask)
    return frame_head(op, len(payload)) + payload


def parse_close_payload(data):
    """Decode an RFC 6455 close-frame payload into (code, reason)."""
    if not data or len(data) < 2:
        return 1000, ""
    code = struct.unpack("!H", data[:2])[0]
    reason = data[2:].decode("utf-8", "replace") if len(data) > 2 else ""
    return code, reason


def _advance_iov(buffers, written):
    for i, buf in enumerate(buffers):
        n = len(buf)
        if written < n:
            return [memoryview(buf)[written:], *buffers[i + 1:]] if written else list(buffers[i:])
        written -= n
    return []


def _writev_nonblocking(writer, buffers, total=None):
    """Send discontiguous buffers via Unix writev(2) when plain TCP and idle; return unsent slices."""
    if not buffers or not hasattr(os, "writev") or writer.is_closing() or writer.get_extra_info("ssl_object") is not None:
        return buffers
    transport, sock = writer.transport, writer.get_extra_info("socket")
    if transport is None or transport.get_write_buffer_size() != 0 or sock is None or sock.fileno() < 0:
        return buffers
    if total is None:
        total = sum(len(b) for b in buffers)
    while True:
        try:
            written = os.writev(sock.fileno(), buffers[:MAX_IOV])
            break
        except InterruptedError:
            continue
        except OSError:
            return buffers
    return () if written >= total else _advance_iov(buffers, written)


class Closed(Exception):
    pass


class WsError(Closed):
    """RFC 6455 framing or timeout error carrying the WebSocket close code."""

    def __init__(self, code, detail=""):
        super().__init__(detail or str(code))
        self.code = code
        self.detail = detail


async def read_ws_message(reader, *, expect_masked=True, max_size=Limits.frame, max_fragments=Limits.max_fragments,
                          allow_binary=True, fragment_timeout=None, reject_empty_nonfinal=True,
                          on_ping=None, on_control=None, on_size=None):
    """Read one RFC 6455 message (text, binary, or close) from an asyncio StreamReader.

    Returns (0x1, str) for UTF-8 text, (0x2, bytes) for binary, or (0x8, bytes) for a remote close
    frame. Interleaved ping/pong control frames are validated per RFC 6455 section 5.5 and dispatched
    to on_control/on_ping without terminating message reassembly. Raises WsError(code) on framing,
    size, UTF-8, or fragment-completion timeout violations, and Closed on EOF / connection errors.
    """
    parts, size, opcode, fragments, deadline = [], 0, None, 0, None

    async def read_exact(n, use_deadline=None):
        dl = deadline if use_deadline is None else use_deadline
        try:
            if dl is None:
                return await reader.readexactly(n)
            left = dl - time.monotonic()
            if left <= 0:
                raise WsError(1001, "WebSocket message timed out.")
            return await asyncio.wait_for(reader.readexactly(n), left)
        except asyncio.TimeoutError:
            raise WsError(1001, "WebSocket message timed out.") from None
        except (asyncio.IncompleteReadError, ConnectionError, OSError):
            raise Closed() from None

    while True:
        head = await read_exact(2)
        fin, op, masked, length = bool(head[0] & 0x80), head[0] & 0x0F, bool(head[1] & 0x80), head[1] & 0x7F
        if (head[0] & 0x70) or masked != expect_masked or op not in (0x0, 0x1, 0x2, 0x8, 0x9, 0xA):
            raise WsError(1002, "Invalid WebSocket frame header.")
        frame_dl = deadline if deadline is not None else (
            time.monotonic() + fragment_timeout if fragment_timeout is not None else None
        )
        if op >= 0x8:
            # RFC 6455 section 5.5: control frames must not be fragmented and payload <= 125 bytes.
            if not fin or length > 125:
                raise WsError(1002, "Invalid WebSocket control frame.")
            mask = await read_exact(4, frame_dl) if expect_masked else None
            raw_ctrl = await read_exact(length, frame_dl) if length else b""
            data = unmask(raw_ctrl, mask) if (mask is not None and raw_ctrl) else raw_ctrl
            if op == 0x8:
                return 0x8, data
            if on_control is not None:
                if deadline is not None:
                    left = deadline - time.monotonic()
                    if left <= 0:
                        raise WsError(1001, "WebSocket message timed out.")
                    try:
                        await asyncio.wait_for(on_control(op, data, length), left)
                    except asyncio.TimeoutError:
                        raise WsError(1001, "WebSocket message timed out.") from None
                else:
                    await on_control(op, data, length)
            elif op == 0x9 and on_ping is not None:
                res = on_ping(data)
                if asyncio.iscoroutine(res):
                    await res
            continue
        if op in (0x1, 0x2):
            if opcode is not None or (op == 0x2 and not allow_binary):
                raise WsError(1002, "Unexpected WebSocket data opcode.")
            opcode = op
        elif opcode is None:
            raise WsError(1002, "Unexpected WebSocket continuation frame.")
        if length == 126:
            length = struct.unpack("!H", await read_exact(2, frame_dl))[0]
        elif length == 127:
            length = struct.unpack("!Q", await read_exact(8, frame_dl))[0]
        if length > max_size or size + length > max_size:
            raise WsError(1009, "WebSocket message exceeds size limit.")
        fragments += 1
        if (reject_empty_nonfinal and not fin and length == 0) or fragments > max_fragments:
            raise WsError(1002, "Invalid WebSocket fragmentation.")
        mask = await read_exact(4, frame_dl) if expect_masked else None
        new_size = size + length
        if on_size is not None:
            await on_size(new_size, deadline)
        if not fin and deadline is None and fragment_timeout is not None:
            deadline = time.monotonic() + fragment_timeout
        payload_dl = deadline if deadline is not None else (
            time.monotonic() + fragment_timeout if fragment_timeout is not None and length > 0 else None
        )
        raw_part = await read_exact(length, payload_dl) if length else b""
        data = unmask(raw_part, mask) if (mask is not None and raw_part) else raw_part
        if data:
            parts.append(data)
        size = new_size
        if fin:
            raw = parts[0] if len(parts) == 1 else (b"".join(parts) if parts else b"")
            if opcode == 0x2:
                return 0x2, raw
            try:
                return 0x1, raw.decode("utf-8")
            except UnicodeDecodeError:
                raise WsError(1007, "Invalid UTF-8 text frame.") from None


class Peer:
    """One WebSocket connection. Outgoing frames go through its 4-lane priority queues and writer task."""
    total = 0     # bytes queued for all peers (Limits.queue_total)
    reading = 0   # bytes reserved by messages being read and forwarded (Limits.reading)

    def __init__(self, reader, writer, address, ip=None):
        self.reader, self.writer, self.address, self.ip = reader, writer, address, ip
        self.id = "c" + secrets.token_hex(8)
        self.room = None
        self.owner = False
        self.window, self.count, self.bytes = time.monotonic(), 0, 0
        self.out = tuple(collections.deque() for _ in range(BIN_MAX_LANE + 1))
        self.queued = 0
        self.wake = asyncio.Event()
        self.drained = asyncio.Event()
        self.has_turn = False
        self.attested = False
        self.closing = False
        self.ice_at = 0.0
        self.task = None
        self.session_task = None
        self.held = 0

    async def read_exact(self, n):
        try:
            return await self.reader.readexactly(n)
        except (asyncio.IncompleteReadError, ConnectionError, OSError):
            raise Closed() from None

    async def reserve(self, n):
        """Reserve memory for n more received bytes before reading them (relay memory: every
        connection's message in flight counts, not only the queues). Waits while the relay is full;
        a message can always go through when nothing else is reserved."""
        if n <= 0:
            return
        cost = n * Limits.read_cost
        deadline = time.monotonic() + Limits.read_wait
        while Peer.reading - self.held > 0 and Peer.reading + cost > Limits.reading:
            if self.closing:
                raise Closed()
            if time.monotonic() > deadline:
                self.abort(1013)
                raise Closed()
            await asyncio.sleep(0.02)
        if self.closing:
            raise Closed()
        self.held += cost
        Peer.reading += cost

    def release(self):
        """The message read so far has been handled (forwarded or dropped)."""
        if self.held:
            Peer.reading -= self.held
            self.held = 0

    def reclaim(self):
        """Return any queued bytes on this peer back to Peer.total."""
        if self.queued:
            Peer.total -= self.queued
            self.queued = 0
        for q in self.out:
            q.clear()

    def _next_lane(self):
        for q in self.out:
            if q:
                return q
        return None

    async def recv(self, max_size=None, allow_binary=False):
        """One text (str) or binary (bytes) message (fragments joined; pings answered). Raises Closed.
        The caller calls release() once it has handled the message."""
        self.release()
        limit = Limits.frame if max_size is None else min(max_size, Limits.frame)
        reserved = 0

        async def on_control(op, data, length):
            await self.throttle(length + 6)
            if self.closing:
                raise Closed()
            if op == 0x9:
                self._push(frame_parts(0xA, data), 0)

        async def on_size(new_size, deadline):
            nonlocal reserved
            if new_size > 125:
                need = new_size - reserved
                if need > 0:
                    if deadline is not None:
                        left = deadline - time.monotonic()
                        if left <= 0:
                            raise WsError(1001, "Fragmented message timed out.")
                        try:
                            await asyncio.wait_for(self.reserve(need), left)
                        except asyncio.TimeoutError:
                            raise WsError(1001, "Fragmented message timed out.") from None
                    else:
                        await self.reserve(need)
                    reserved += need

        try:
            op, payload = await read_ws_message(
                self.reader,
                expect_masked=True,
                max_size=limit,
                max_fragments=Limits.max_fragments,
                allow_binary=allow_binary,
                fragment_timeout=Limits.read_wait,
                on_control=on_control,
                on_size=on_size,
            )
        except WsError as e:
            self.release()
            await self.close(e.code)
            raise Closed() from None
        except BaseException:
            self.release()
            raise
        if op == 0x8:
            self.release()
            await self.close(1000)
            raise Closed()
        return payload

    def _push(self, data, lane=1):
        """Queue a frame (bytes or a tuple of buffer parts) on a priority lane (0..3). False when too far behind."""
        if self.closing:
            return False
        if not (0 <= lane <= BIN_MAX_LANE):
            raise ValueError("Invalid priority lane: %r" % (lane,))
        parts = data if isinstance(data, tuple) else (data,)
        size = sum(len(p) for p in parts)
        if self.queued + size > Limits.queue:
            self.abort(1013)
            return False
        self.out[lane].append((parts, size, True))
        self.queued += size
        Peer.total += size
        self.wake.set()
        return True

    def push(self, data, lane=1):
        """Queue a frame (bytes or a tuple of buffer parts) without waiting. False when too far behind."""
        return self._push(data, lane)

    def _enqueue_close(self, code):
        close_frame = frame(0x8, struct.pack("!H", code))
        # Lowest-priority lane so graceful close() flushes all previously queued higher-priority frames first.
        self.out[BIN_MAX_LANE].append(((close_frame,), len(close_frame), False))
        self.wake.set()

    def abort(self, code):
        """Drop what is queued and close immediately: this peer is too far behind or being evicted."""
        if self.closing:
            return
        self.closing = True
        self.reclaim()
        self.drained.set()
        if self.task and not self.task.done():
            self.task.cancel()
        try:
            current = asyncio.current_task()
        except RuntimeError:
            current = None
        if self.session_task and not self.session_task.done() and self.session_task is not current:
            self.session_task.cancel()
        try:
            transport = self.writer.transport
            if transport is not None and not transport.is_closing():
                if transport.get_write_buffer_size() == 0:
                    close_frame = frame(0x8, struct.pack("!H", code))
                    _writev_nonblocking(self.writer, (close_frame,), len(close_frame))
                transport.abort()
            else:
                self.writer.close()
        except Exception:
            pass

    def send(self, obj):
        return self._push(frame_parts(0x1, json.dumps(obj, separators=(",", ":")).encode("utf-8")), 0)

    async def writer_loop(self):
        try:
            while True:
                await self.wake.wait()
                self.wake.clear()
                while True:
                    q = self._next_lane()
                    if q is None:
                        break
                    iov = []
                    batch_bytes = 0
                    closing = False
                    while q is not None:
                        parts, size, counted = q[0]
                        if iov and (len(iov) + len(parts) > MAX_IOV or batch_bytes + size > MAX_BATCH_BYTES):
                            break
                        q.popleft()
                        if counted:
                            self.queued -= size
                            Peer.total -= size
                        for part in parts:
                            if part:
                                iov.append(part)
                        batch_bytes += size
                        if not counted:
                            closing = True
                            break
                        q = self._next_lane()
                    if self.queued <= Limits.queue_soft:
                        self.drained.set()
                    if iov:
                        rem = _writev_nonblocking(self.writer, iov, batch_bytes)
                        if rem:
                            self.writer.writelines(rem)
                        await self.writer.drain()
                    if closing:
                        raise Closed()
        except (Closed, ConnectionError, OSError, RuntimeError, asyncio.CancelledError):
            pass
        finally:
            unexpected = not self.closing
            self.closing = True
            self.reclaim()
            self.drained.set()
            if unexpected:
                try:
                    current = asyncio.current_task()
                except RuntimeError:
                    current = None
                if self.session_task and not self.session_task.done() and self.session_task is not current:
                    self.session_task.cancel()
                try:
                    transport = self.writer.transport
                    if transport is not None:
                        transport.abort()
                    else:
                        self.writer.close()
                except Exception:
                    pass
            else:
                try:
                    self.writer.close()
                except Exception:
                    pass

    async def close(self, code=1000):
        """Send a close frame (after what is queued) and stop."""
        if not self.closing:
            self.closing = True
            self._enqueue_close(code)
        if self.task and not self.task.done():
            try:
                await asyncio.wait_for(asyncio.shield(self.task), 2.0)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                self.task.cancel()
                try:
                    transport = self.writer.transport
                    if transport is not None:
                        transport.abort()
                except Exception:
                    pass
        self.reclaim()

    async def throttle(self, size):
        """Per-connection rate: past the budget the sender waits for the next window."""
        now = time.monotonic()
        if now - self.window > Limits.rate_window:
            self.window, self.count, self.bytes = now, 0, 0
        self.count += 1
        self.bytes += size
        if self.count > Limits.rate_messages or self.bytes > Limits.rate_bytes:
            await asyncio.sleep(max(0.0, self.window + Limits.rate_window - now))
            self.window, self.count, self.bytes = time.monotonic(), 1, size


class Turn:
    """Short-lived TURN credentials: username "<expiry>:<random>", password base64(HMAC-SHA1(secret, username))."""

    def __init__(self, secret=None, host=None, uris=(), ttl=3600):
        self.secret, self.ttl = secret, ttl
        self.uris = list(uris)
        if host and not self.uris:
            self.uris = ["turn:%s:3478?transport=udp" % host, "turn:%s:3478?transport=tcp" % host, "turns:%s:5349?transport=tcp" % host]
        self.stun = ["stun:%s:3478" % host] if host else []

    def servers(self, turn=True):
        out = [{"urls": self.stun}] if self.stun else []
        if turn and self.secret and self.uris:
            user = "%d:%s" % (int(time.time()) + self.ttl, secrets.token_hex(6))
            password = base64.b64encode(hmac.new(self.secret, user.encode("ascii"), hashlib.sha1).digest()).decode("ascii")
            out.append({"urls": self.uris, "username": user, "credential": password})
        return out


JOIN_STYLE = (
    b":root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}"
    b"body{max-width:36rem;margin:3rem auto;padding:0 1rem}\n"
    b"code,textarea{font:14px ui-monospace,monospace}textarea{width:100%;height:7rem}"
)
JOIN_SCRIPT = b'const i=document.getElementById("i");i.value=location.href;document.getElementById("c").onclick=()=>{i.select();navigator.clipboard?.writeText(i.value)};'
JOIN_PAGE = (
    b'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">\n'
    b'<meta name="referrer" content="no-referrer"><title>Waffle live session</title>\n'
    b'<style>' + JOIN_STYLE + b'</style></head><body>\n'
    b'<h1>Waffle live session</h1>\n'
    b'<p>This is a Waffle link: an invitation to edit a design together, or an invitation to host sessions on this server.\n'
    b'In Waffle, choose <b>Share</b> and paste this page\'s address (or the text below) into the invitation field.</p>'
    b'<textarea id="i" readonly aria-label="Invitation"></textarea>\n'
    b'<p><button type="button" id="c">Copy invitation</button></p>\n'
    b'<p><small>The room key is in the part of the address after <code>#</code>. Your browser keeps it; this server never receives it.</small></p>\n'
    b'<script>' + JOIN_SCRIPT + b'</script>\n'
    b'</body></html>\n'
)


def _csp_hash(data):
    return "'sha256-" + base64.b64encode(hashlib.sha256(data).digest()).decode("ascii") + "'"


JOIN_HEADERS = (
    "Content-Security-Policy: default-src 'none'; script-src %s; style-src %s; "
    "frame-ancestors 'none'; base-uri 'none'; form-action 'none'\r\n"
    "X-Frame-Options: DENY\r\n"
    "Cross-Origin-Opener-Policy: same-origin\r\n"
) % (_csp_hash(JOIN_SCRIPT), _csp_hash(JOIN_STYLE))


class Relay:
    def __init__(self, quiet=False, turn=None, trust_proxy=False, app=None, hosts_file=None, turn_off_file=None,
                 lan=None, allow_cidrs=None, block_cidrs=None):
        self.hosts_file, self.turn_off_file = hosts_file, turn_off_file
        # lan: one session shared on the local network by the Waffle app (native/linux/lan_relay.py):
        # {"room", "salt", "name", "host"} (plus optional "proto": int 1..99). Only that room may be
        # joined, and before joining anyone may ask {"t": "info"} for its public facts (the session
        # salt, its display name, the host's peer id, and optional proto): a guest who found it on the
        # network or typed its address then needs only the short code.
        # On the local network there are no HTTP pages, at most four connections per place in the room,
        # and the room's owner is the first joiner with an owner token for as long as it is shared (the
        # host's own window), not whoever joins first after everyone left. The macOS and Windows
        # listeners (LanRelay.swift, LanRelay.cs) do the same; native/tests/lan_relay.py checks all three.
        if isinstance(lan, dict):
            lan = dict(lan)
            proto = parse_lan_proto(lan.get("proto"))
            if proto is None:
                lan.pop("proto", None)
            else:
                lan["proto"] = proto
        self.lan = lan
        lan_allow = (lan.get("allow_cidrs") if "allow_cidrs" in lan else lan.get("allowCidrs")) if isinstance(lan, dict) else None
        lan_block = (lan.get("block_cidrs") if "block_cidrs" in lan else lan.get("blockCidrs")) if isinstance(lan, dict) else None
        self.allow_cidrs = _merge_cidrs(allow_cidrs, lan_allow)
        self.block_cidrs = _merge_cidrs(block_cidrs, lan_block)
        self.hosts = {}
        self.turn_log = collections.defaultdict(collections.deque)   # address -> times of TURN credentials
        self.reload()
        self.rooms = {}
        self.connections = 0
        self.by_address = collections.Counter()
        self.joins = collections.defaultdict(collections.deque)
        self.room_joins = collections.defaultdict(collections.deque)
        self.quiet = quiet
        self.turn = turn or Turn()
        self.trust_proxy = trust_proxy
        self.app = Path(app).resolve() if app else None

    def reload(self):
        """Private mode: the hosts file holds "sha256(token) name" per line (waffle-collab add-host). SIGHUP reloads it."""
        if not self.hosts_file:
            self.hosts = {}
            return
        try:
            text = Path(self.hosts_file).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as e:
            print("hosts file: %s" % e, file=sys.stderr, flush=True)
            return
        hosts = {}
        for line in text.splitlines():
            parts = line.split(None, 1)
            if parts:
                digest = parts[0].lower()
                if HEX64.match(digest):
                    hosts[digest] = parts[1].strip() if len(parts) > 1 else ""
        self.hosts = hosts

    @property
    def private(self):
        return self.hosts_file is not None

    def turn_on(self):
        return bool(self.turn.secret and self.turn.uris) and not (self.turn_off_file and os.path.exists(self.turn_off_file))

    def grant_turn(self, room, members, peer, refresh=False):
        """TURN credentials for a vouched member while two vouched members are here, within budgets."""
        if not self.turn_on() or not peer.attested or (peer.has_turn and not refresh):
            return False
        if sum(1 for p in members["peers"].values() if p.attested) < 2:
            return False
        now = time.monotonic()
        for log, cap in ((members["turn"], Limits.turn_per_room), (self.turn_log[peer.address], Limits.turn_per_address)):
            self._expire(log, 3600, now)
            if len(log) >= cap:
                return False
        members["turn"].append(now)
        self.turn_log[peer.address].append(now)
        if len(self.turn_log) > 4 * Limits.connections:
            self._prune_table(self.turn_log, 3600, now)
        peer.has_turn = True
        peer.ice_at = now
        peer.send({"t": "ice", "ice": self.turn.servers(), "ttl": self.turn.ttl})
        return True

    def log(self, text):
        if not self.quiet:
            print(time.strftime("%H:%M:%S"), text, flush=True)

    # ---- HTTP ----------------------------------------------------------------------------------------
    async def _drain(self, writer):
        await asyncio.wait_for(writer.drain(), Limits.join_timeout)

    def respond(self, writer, status, body=b"", kind="text/plain; charset=utf-8", extra=""):
        head_bytes = (("HTTP/1.1 %s\r\nContent-Type: %s\r\nContent-Length: %d\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n"
                       "Referrer-Policy: no-referrer\r\nConnection: close\r\n%s\r\n") % (status, kind, len(body), extra)).encode("latin-1")
        parts = (head_bytes, body) if body else (head_bytes,)
        rem = _writev_nonblocking(writer, parts, len(head_bytes) + len(body))
        if rem:
            writer.writelines(rem)

    def http(self, writer, path):
        path = path.split("?", 1)[0]
        if self.lan:
            return self.respond(writer, "404 Not Found", b"")
        if path == "/healthz":
            body = json.dumps({"ok": True, "version": VERSION, "turn": self.turn_on(), "mode": "private" if self.private else "open"}).encode()
            # Public facts only; Preferences › Test Connection reads them from the editor's own origin.
            return self.respond(writer, "200 OK", body, "application/json",
                                "Access-Control-Allow-Origin: *\r\nContent-Security-Policy: default-src 'none'\r\nX-Frame-Options: DENY\r\n")
        if path in ("/join", "/join/", "/host", "/host/"):
            if self.app:   # --dev: the editor itself is served here; the fragment survives the redirect
                return self.respond(writer, "302 Found", extra="Location: /app/index.html\r\n")
            return self.respond(writer, "200 OK", JOIN_PAGE, "text/html; charset=utf-8", JOIN_HEADERS)
        if self.app and (path == "/" or path.startswith("/app/")):
            if path == "/":
                return self.respond(writer, "302 Found", extra="Location: /app/index.html\r\n")
            target = (self.app / path[len("/app/"):]).resolve()
            if target == self.app or self.app not in target.parents or not target.is_file():
                return self.respond(writer, "404 Not Found", b"not found")
            kind = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
            if kind.startswith("text/") or kind in ("application/javascript", "application/json"):
                kind += "; charset=utf-8"
            return self.respond(writer, "200 OK", target.read_bytes(), kind)
        return self.respond(writer, "426 Upgrade Required" if path in ("/", "/ws") else "404 Not Found", b"")

    async def request(self, reader, writer):
        """Reads one request head. Returns (path, headers) or None."""
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), Limits.join_timeout)
        except (asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError):
            return None
        lines = head.decode("latin-1").split("\r\n")
        m = re.match(r"GET (/[^\s]*) HTTP/1\.1\Z", lines[0])
        if not m:
            self.respond(writer, "400 Bad Request")
            try:
                await self._drain(writer)
            except (asyncio.TimeoutError, ConnectionError, OSError):
                pass
            return None
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                k, v = k.strip().lower(), v.strip()
                headers[k] = (headers[k] + ", " + v) if k in headers else v
        return m.group(1), headers

    def _parse_ip(self, raw):
        try:
            ip = ipaddress.ip_address(raw)
        except ValueError:
            return None
        return (ip.ipv4_mapped or ip) if ip.version == 6 else ip

    def _bucket(self, ip, fallback="local"):
        if ip is None:
            return fallback
        if ip.version == 6:
            return str(ipaddress.ip_network(str(ip) + "/64", strict=False))
        return str(ip)

    def _peer_raw_ip(self, writer):
        peer = writer.get_extra_info("peername")
        return peer[0] if isinstance(peer, tuple) and peer else "local"

    def client_ip(self, writer, headers=None, _raw_peer=None):
        raw_peer = self._peer_raw_ip(writer) if _raw_peer is None else _raw_peer
        peer_ip = self._parse_ip(raw_peer)
        if self.trust_proxy and headers and headers.get("x-forwarded-for") and peer_ip is not None and peer_ip.is_loopback:
            xff = headers["x-forwarded-for"].split(",")[-1].strip()
            xff_ip = self._parse_ip(xff)
            if xff_ip is not None:
                return xff_ip
        return peer_ip

    def address(self, writer, headers):
        raw_peer = self._peer_raw_ip(writer)
        return self._bucket(self.client_ip(writer, headers, raw_peer), raw_peer)

    def _admit(self, writer, headers=None, ip=None, raw_peer=None):
        """Enforce CIDR allow/block policy and per-address connection limit. Returns (ip, addr, err_status)."""
        if raw_peer is None:
            raw_peer = self._peer_raw_ip(writer)
        resolved = self.client_ip(writer, headers, raw_peer) if ip is None else ip
        if not self.ip_allowed(resolved):
            return resolved, None, "403 Forbidden"
        addr = self._bucket(resolved, raw_peer)
        if self.by_address[addr] >= Limits.per_address:
            return resolved, None, "429 Too Many Requests"
        self.by_address[addr] += 1
        return resolved, addr, None

    def ip_allowed(self, ip):
        """Enforce allow_cidrs/block_cidrs policy (blocklist always wins; loopback always allowed in LAN mode)."""
        if not self.allow_cidrs and not self.block_cidrs:
            return True
        if isinstance(ip, str):
            ip = self._parse_ip(ip)
        elif ip is not None and ip.version == 6 and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        if ip is None:
            return False
        if self.lan is not None and ip.is_loopback:
            return True
        for net in self.block_cidrs:
            if ip.version == net.version and ip in net:
                return False
        if not self.allow_cidrs:
            return True
        return any(ip.version == net.version and ip in net for net in self.allow_cidrs)

    @staticmethod
    def _expire(window, ttl, now):
        while window and now - window[0] > ttl:
            window.popleft()

    def _prune_table(self, table, ttl, now):
        for k in [k for k, w in table.items() if not w or now - w[-1] > ttl]:
            del table[k]

    def _take_window(self, table, key, ttl, cap, now=None):
        now = time.monotonic() if now is None else now
        window = table[key]
        self._expire(window, ttl, now)
        if len(window) >= cap:
            return False
        window.append(now)
        if len(table) > 4 * Limits.connections:
            self._prune_table(table, ttl, now)
        return True

    def prune_logs(self, now=None):
        now = time.monotonic() if now is None else now
        self._prune_table(self.joins, 60, now)
        self._prune_table(self.room_joins, 600, now)
        self._prune_table(self.turn_log, 3600, now)

    def may_join_room(self, room, addr):
        """Each join is a new identity to the room's editors (they allow a bounded number of
        authors): limit how fast one address adds them."""
        return self._take_window(self.room_joins, (room, addr), 600, Limits.room_joins)

    def may_join(self, addr):
        return self._take_window(self.joins, addr, 60, Limits.joins)

    # ---- the relay -----------------------------------------------------------------------------------
    async def serve(self, reader, writer):
        if self.connections >= (4 * Limits.peers if self.lan else Limits.connections):
            writer.close()
            return
        raw_peer = self._peer_raw_ip(writer)
        peer_ip = self._parse_ip(raw_peer)
        via_proxy = self.trust_proxy and peer_ip is not None and peer_ip.is_loopback
        tracked_addr = None
        resolved_ip = peer_ip
        if not via_proxy:
            resolved_ip, tracked_addr, err = self._admit(writer, ip=peer_ip, raw_peer=raw_peer)
            if err:
                writer.close()
                return
        self.connections += 1
        peer = None
        graceful = False
        try:
            sock = writer.get_extra_info("socket")
            if sock is not None:
                try:
                    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                except OSError:
                    pass
            got = await self.request(reader, writer)
            if not got:
                return
            path, headers = got
            if via_proxy:
                resolved_ip, tracked_addr, err = self._admit(writer, headers=headers, raw_peer=raw_peer)
                if err:
                    self.respond(writer, err)
                    await self._drain(writer)
                    graceful = True
                    return
            addr = tracked_addr
            key = headers.get("sec-websocket-key", "")
            if (headers.get("upgrade", "").lower() != "websocket"
                    or "upgrade" not in headers.get("connection", "").lower()
                    or not key
                    or headers.get("sec-websocket-version", "13") != "13"):
                self.http(writer, path)
                await self._drain(writer)
                graceful = True
                return
            accept = base64.b64encode(hashlib.sha1(key.encode("ascii", "replace") + GUID).digest()).decode("ascii")
            writer.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                          "Sec-WebSocket-Accept: " + accept + "\r\n\r\n").encode("ascii"))
            await self._drain(writer)
            peer = Peer(reader, writer, addr, ip=resolved_ip)
            peer.session_task = asyncio.current_task()
            peer.task = asyncio.ensure_future(peer.writer_loop())
            await self.session(peer)
        except Closed:
            pass
        except (asyncio.TimeoutError, ConnectionError, OSError, asyncio.CancelledError):
            pass
        finally:
            self.connections -= 1
            if tracked_addr is not None:
                self.by_address[tracked_addr] -= 1
                if self.by_address[tracked_addr] <= 0:
                    del self.by_address[tracked_addr]
            if peer is not None:
                peer.release()
                self.leave(peer)
                await peer.close(1000)
            else:
                try:
                    transport = writer.transport
                    if not graceful and transport is not None and transport.get_write_buffer_size() > 0:
                        transport.abort()
                    else:
                        writer.close()
                except Exception:
                    pass

    @staticmethod
    def _targets(members, sender, to=None):
        peers = members["peers"]
        if to is None:
            return [p for p in peers.values() if p is not sender]
        return [peers[c] for c in dict.fromkeys(to) if c in peers and c != sender.id]

    async def _forward(self, sender, members, targets, parts, lane=1):
        if not targets:
            return not sender.closing
        members["active"] = time.monotonic()
        frame_size = sum(len(p) for p in parts)
        if lane == 2:
            for other in targets:
                if (not other.closing
                        and other.queued <= Limits.queue_soft
                        and other.queued + frame_size <= Limits.queue
                        and Peer.total + frame_size <= Limits.queue_total):
                    other.push(parts, 2)
            return not sender.closing
        await self.room_for(sender, frame_size * len(targets))
        if sender.closing:
            return False
        for other in targets:
            if lane == 1:
                other.push(parts)
            else:
                other.push(parts, lane)
        await self.backpressure(sender, targets)
        return not sender.closing

    async def _handle_binary(self, peer, members, raw):
        async def reject(code):
            await peer.close(code)
            return False

        if len(raw) < 1 or raw[0] != BIN_MAGIC_VER:
            return await reject(1003)
        if len(raw) < 4:
            return await reject(1002)
        lane, flags, addr_field = raw[1], raw[2], raw[3]
        mode = flags & 0x03
        if lane > BIN_MAX_LANE or (flags & BIN_FLAG_HAS_SENDER) or mode not in (BIN_FLAG_BROADCAST, BIN_FLAG_UNICAST):
            return await reject(1002)
        if mode == BIN_FLAG_BROADCAST:
            if addr_field != 0:
                return await reject(1002)
            payload_offset = 4
            named = None
        else:
            if addr_field < 1 or addr_field > BIN_MAX_RECIPIENTS:
                return await reject(1002)
            pos = 4
            named = []
            for _ in range(addr_field):
                if pos >= len(raw):
                    return await reject(1002)
                cid_len = raw[pos]
                pos += 1
                if cid_len < 1 or cid_len > BIN_MAX_CID_LEN or pos + cid_len > len(raw):
                    return await reject(1002)
                try:
                    cid = raw[pos:pos + cid_len].decode("ascii")
                except UnicodeDecodeError:
                    return await reject(1002)
                pos += cid_len
                named.append(cid)
            payload_offset = pos
        if payload_offset >= len(raw):
            return await reject(1002)
        targets = self._targets(members, peer, named)
        if not targets:
            return True
        sender_bytes = peer.id.encode("ascii")
        out_flags = (flags & ~0x03) | BIN_FLAG_HAS_SENDER
        out_head = bytes((BIN_MAGIC_VER, lane, out_flags, len(sender_bytes))) + sender_bytes
        payload = memoryview(raw)[payload_offset:]
        ws_head = frame_head(0x2, len(out_head) + len(payload))
        parts = (ws_head, out_head, payload)
        return await self._forward(peer, members, targets, parts, lane=lane)

    async def session(self, peer):
        # The first message must be a join with the room id and its token (small pre-join cap).
        try:
            join = json.loads(await asyncio.wait_for(peer.recv(max_size=Limits.pre_join_frame), Limits.join_timeout))
            peer.release()
            if self.lan and isinstance(join, dict) and join.get("t") == "info":
                peer.send(lan_info(self.lan))
                join = json.loads(await asyncio.wait_for(peer.recv(max_size=Limits.pre_join_frame), Limits.join_timeout))
                peer.release()
        except (asyncio.TimeoutError, ValueError, RecursionError):
            peer.release()
            await peer.close(1008)
            return
        if not isinstance(join, dict):
            join = {}
        if join.get("t") != "join":
            peer.send({"t": "error", "e": "The room key does not match this room."})
            await peer.close(1008)
            return
        if not self.may_join(peer.address):
            peer.send({"t": "error", "e": "Too many joins from this address; try again in a minute."})
            await peer.close(1008)
            return
        room, auth, own = join.get("room"), join.get("auth"), join.get("own")
        if not isinstance(room, str) or not isinstance(auth, str) or not HEX64.match(room) or not HEX64.match(auth) \
                or hashlib.sha256(bytes.fromhex(auth)).hexdigest() != room:
            peer.send({"t": "error", "e": "The room key does not match this room."})
            await peer.close(1008)
            return
        if self.lan and room != self.lan.get("room"):
            peer.send({"t": "error", "e": "This Waffle session is not shared here any more."})
            await peer.close(1008)
            return
        owner = hashlib.sha256(own.encode("utf-8")).hexdigest() if isinstance(own, str) and 16 <= len(own) <= 128 else None
        members = self.rooms.get(room)
        if members is not None and not _same_digest(members["owner"], owner) and not self.may_join_room(room, peer.address):
            peer.send({"t": "error", "e": "Too many joins into this session from this address; try again in a few minutes."})
            await peer.close(1008)
            return
        if members is None and len(self.rooms) >= Limits.rooms:
            peer.send({"t": "error", "e": "The relay is full."})
            await peer.close(1013)
            return
        if members is None and self.private:
            token = join.get("host")
            digest = hashlib.sha256(token.encode("utf-8")).hexdigest() if isinstance(token, str) and len(token) <= 200 else ""
            if not any(hmac.compare_digest(digest, h) for h in self.hosts):
                peer.send({"t": "error", "e": "This relay is private: only invited hosts can start sessions on it. Ask its owner for a host invitation (joining someone's session needs only their link)."})
                await peer.close(1008)
                return
        if members is None and sum(1 for m in self.rooms.values() if m["by"] == peer.address) >= Limits.rooms_per_address:
            peer.send({"t": "error", "e": "Too many sessions from this address."})
            await peer.close(1013)
            return
        is_owner = members is not None and _same_digest(members["owner"], owner)
        if members is not None and len(members["peers"]) >= Limits.peers + (2 if is_owner else 0):
            peer.send({"t": "error", "e": "This room is full."})
            await peer.close(1013)
            return
        if members is None:
            if self.lan is not None and self.lan.get("owner") is None:
                self.lan["owner"] = owner
            first = self.lan["owner"] if self.lan is not None else owner
            members = self.rooms[room] = {"peers": {}, "owner": first, "by": peer.address, "turn": collections.deque(), "active": time.monotonic()}
            is_owner = _same_digest(owner, first)
        peer.owner = peer.attested = is_owner
        others = list(members["peers"].values())
        members["peers"][peer.id] = peer
        peer.room = room
        self.log("join room %s… (%d in room)" % (room[:8], len(members["peers"])))
        peer.ice_at = time.monotonic()
        # STUN now; TURN later, once the host vouches for this member (grant_turn).
        peer.send({"t": "joined", "v": VERSION, "bin": 1, "id": peer.id, "peers": [p.id for p in others], "ice": self.turn.servers(turn=False),
                   "ttl": self.turn.ttl, "owner": is_owner})
        for other in others:
            other.send({"t": "peer", "id": peer.id, "joined": True})
            other.send({"t": "peers", "n": len(members["peers"]) - 1})
        if is_owner:
            self.grant_turn(room, members, peer)
        while True:
            try:
                raw_msg = await asyncio.wait_for(peer.recv(allow_binary=True), Limits.idle)
            except asyncio.TimeoutError:
                peer.release()
                await peer.close(1001)
                return
            try:
                if peer.closing:
                    return
                await peer.throttle(len(raw_msg))
                if peer.closing:
                    return
                if isinstance(raw_msg, bytes):
                    if not await self._handle_binary(peer, members, raw_msg):
                        return
                    continue
                try:
                    msg = json.loads(raw_msg)
                except (ValueError, RecursionError):
                    continue
                if not isinstance(msg, dict):
                    continue
                kind = msg.get("t")
                if kind == "m" and isinstance(msg.get("d"), str):
                    to = msg.get("to")
                    targets = self._targets(members, peer, (c for c in to[:64] if isinstance(c, str)) if isinstance(to, list) else None)
                    if targets:
                        parts = frame_parts(0x1, json.dumps({"t": "m", "d": msg["d"], "from": peer.id}, separators=(",", ":")).encode("utf-8"))
                        if not await self._forward(peer, members, targets, parts, lane=1):
                            return
                elif kind == "sig" and isinstance(msg.get("d"), str) and len(msg["d"]) <= Limits.signal and isinstance(msg.get("to"), str):
                    targets = self._targets(members, peer, (msg["to"],))
                    if targets:
                        parts = frame_parts(0x1, json.dumps({"t": "sig", "from": peer.id, "d": msg["d"]}, separators=(",", ":")).encode("utf-8"))
                        if not await self._forward(peer, members, targets, parts, lane=0):
                            return
                elif kind == "attest" and peer.owner and isinstance(msg.get("id"), str):
                    other = members["peers"].get(msg["id"])
                    if other is not None:
                        other.attested = True
                        for member in list(members["peers"].values()):
                            self.grant_turn(room, members, member)
                elif kind == "ice" and peer.attested and time.monotonic() - peer.ice_at >= Limits.ice_every:
                    self.grant_turn(room, members, peer, refresh=True)
                elif kind == "p":
                    peer.send({"t": "p"})   # the keepalive's answer: the client finds a stalled connection by it
            finally:
                peer.release()

    async def room_for(self, sender, size):
        """Wait (bounded) until the queues have room for size more bytes: checked before queueing."""
        deadline = time.monotonic() + 2 * Limits.stall
        while Peer.total and Peer.total + size > Limits.queue_total and not sender.closing:
            if time.monotonic() > deadline:
                sender.abort(1013)
                raise Closed()
            await asyncio.sleep(0.05)

    async def backpressure(self, sender, targets):
        """Stop reading from a sender while a recipient is behind (bounded memory). A recipient that
        stays behind for Limits.stall is disconnected, so it cannot hold the room back for long."""
        deadline = time.monotonic() + Limits.stall
        for other in targets:
            while other.queued > Limits.queue_soft and not other.closing:
                left = deadline - time.monotonic()
                if left <= 0:
                    other.abort(1013)
                    break
                other.drained.clear()
                try:
                    await asyncio.wait_for(other.drained.wait(), left)
                except asyncio.TimeoutError:
                    pass
        while Peer.total > Limits.queue_total and not sender.closing:
            if time.monotonic() > deadline + Limits.stall:
                sender.abort(1013)
                raise Closed()
            await asyncio.sleep(0.05)

    async def sweep(self):
        """Close rooms with no forwarded message for Limits.room_idle (keepalives alone don't count). This
        protects a public relay from abandoned rooms; a session shared on the local network lives and ends
        with the host's session, so lan mode uses Limits.lan_room_idle, off by default."""
        while True:
            await asyncio.sleep(Limits.sweep)
            now = time.monotonic()
            self.prune_logs(now)
            limit = Limits.lan_room_idle if self.lan else Limits.room_idle
            if not limit:
                continue
            for room, members in list(self.rooms.items()):
                if now - members["active"] > limit:
                    for member in list(members["peers"].values()):
                        member.abort(1001)

    def leave(self, peer):
        if peer.room is None:
            return
        members = self.rooms.get(peer.room)
        room, peer.room = peer.room, None
        if not members:
            return
        members["peers"].pop(peer.id, None)
        if members["peers"]:
            for other in members["peers"].values():
                other.send({"t": "peer", "id": peer.id, "joined": False})
                other.send({"t": "peers", "n": len(members["peers"]) - 1})
        else:
            self.rooms.pop(room, None)
        self.log("leave room %s… (%d left)" % (room[:8], len(members["peers"])))


async def run(host, port, context=None, quiet=False, ready=None, turn=None, trust_proxy=False, app=None, relay=None,
              hosts_file=None, turn_off_file=None, allow_cidrs=None, block_cidrs=None):
    relay = relay or Relay(quiet=quiet, turn=turn, trust_proxy=trust_proxy, app=app, hosts_file=hosts_file,
                           turn_off_file=turn_off_file, allow_cidrs=allow_cidrs, block_cidrs=block_cidrs)
    try:
        import signal
        asyncio.get_running_loop().add_signal_handler(signal.SIGHUP, relay.reload)
    except (ImportError, NotImplementedError, RuntimeError, AttributeError):
        pass
    sweeper = asyncio.ensure_future(relay.sweep())
    server = await asyncio.start_server(relay.serve, host, port, ssl=context, limit=64 * 1024)
    bound = server.sockets[0].getsockname()
    scheme = "wss" if context else "ws"
    print("Waffle relay %d on %s://%s:%d (rooms are end-to-end encrypted; TURN %s; %s; Ctrl+C to stop)"
          % (VERSION, scheme, bound[0], bound[1], "on" if relay.turn.secret else "off", "private: invited hosts only" if relay.private else "open"), flush=True)
    if relay.app:
        print("Development mode: open http://%s:%d/app/index.html in two browser windows, then Share › Start in one,\n"
              "copy the invitation link and open it in the other. Relay address: %s://%s:%d" % (bound[0], bound[1], scheme, bound[0], bound[1]), flush=True)
    if ready:
        ready(bound[1])
    try:
        async with server:
            await server.serve_forever()
    finally:
        sweeper.cancel()


def read_secret(path):
    data = Path(path).read_bytes().strip()
    if len(data) < 16:
        raise SystemExit("The TURN secret in %s is too short." % path)
    return data


def main(argv=None):
    parser = argparse.ArgumentParser(description="Waffle collaboration relay: signalling, fallback relaying and TURN credentials.")
    parser.add_argument("--host", default="127.0.0.1", help="address to listen on (0.0.0.0 for the local network)")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--cert", help="TLS certificate (PEM) for wss://")
    parser.add_argument("--key", help="TLS private key (PEM)")
    parser.add_argument("--quiet", action="store_true", help="no join/leave lines")
    parser.add_argument("--dev", action="store_true", help="local testing: also serve the editor (app/) at /app/ and send /join there")
    parser.add_argument("--app", help="serve this editor directory at /app/ (implied by --dev)")
    parser.add_argument("--trust-proxy", action="store_true", help="behind a local reverse proxy: rate-limit by X-Forwarded-For")
    parser.add_argument("--turn-host", help="TURN/STUN host name handed to editors (coturn on the same server)")
    parser.add_argument("--turn-uri", action="append", default=[], help="a TURN URI instead of the --turn-host defaults (repeatable)")
    parser.add_argument("--turn-secret-file", help="coturn's static-auth-secret (use-auth-secret); credentials are minted per join")
    parser.add_argument("--turn-ttl", type=int, default=3600, help="TURN credential lifetime in seconds")
    parser.add_argument("--hosts-file", help="private mode: only hosts listed here (sha256 of their token, then a name) may start sessions")
    parser.add_argument("--turn-off-file", help="while this file exists, no TURN credentials are issued (e.g. a monthly bandwidth cap)")
    parser.add_argument("--allow-cidr", action="append", default=[], help="only accept connections from these CIDRs (repeatable; blocklist wins)")
    parser.add_argument("--block-cidr", action="append", default=[], help="reject connections from these CIDRs (repeatable; overrides --allow-cidr)")
    args = parser.parse_args(argv)
    try:
        parse_cidrs(args.allow_cidr)
        parse_cidrs(args.block_cidr)
    except ValueError as e:
        parser.error("invalid CIDR: %s" % e)
    context = None
    if args.cert:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(args.cert, args.key)
    secret_file = args.turn_secret_file
    if secret_file and "$CREDENTIALS_DIRECTORY" in secret_file:
        secret_file = secret_file.replace("$CREDENTIALS_DIRECTORY", os.environ.get("CREDENTIALS_DIRECTORY", ""))
    turn = Turn(read_secret(secret_file) if secret_file else None, args.turn_host, args.turn_uri, args.turn_ttl)

    app = args.app or (str(Path(__file__).resolve().parents[2] / "app") if args.dev else None)
    try:
        asyncio.run(run(args.host, args.port, context, args.quiet, turn=turn, trust_proxy=args.trust_proxy, app=app,
                        hosts_file=args.hosts_file, turn_off_file=args.turn_off_file,
                        allow_cidrs=args.allow_cidr, block_cidrs=args.block_cidr))
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
