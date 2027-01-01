#!/usr/bin/env python3
"""The self-hosted collaboration relay (collab/relay/waffle_relay.py): join checks, forwarding
within a room only (to everyone or to named peers), signalling, no echo, framing limits, a rate
limit that slows a sender down without cutting it off, per-peer queues (a stalled peer cannot hold
back the others), room and address limits, the room owner, TURN credentials, /healthz, /join and
the --dev file server. Standard library only.

    python3 tests/project/collab-relay.py
"""
import asyncio
import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import struct
import sys
import time

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, os.environ.get("ATRIUM_RELAY_DIR") or str(ROOT / "collab" / "relay"))   # the server kit tests its packed copy
import waffle_relay as R  # noqa: E402


class Client:
    def __init__(self, reader, writer):
        self.reader, self.writer = reader, writer

    @classmethod
    async def open(cls, port, handshake=True, headers=""):
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        c = cls(reader, writer)
        if handshake:
            key = base64.b64encode(os.urandom(16)).decode()
            writer.write(("GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                          "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n%s\r\n" % (key, headers)).encode())
            head = await reader.readuntil(b"\r\n\r\n")
            assert head.startswith(b"HTTP/1.1 101"), head
            want = base64.b64encode(hashlib.sha1(key.encode() + R.GUID).digest())
            assert want in head, "Sec-WebSocket-Accept"
        return c

    def frame(self, payload, op=0x1, masked=True, fin=True):
        n = len(payload)
        head = bytes([(0x80 if fin else 0) | op])
        m = 0x80 if masked else 0
        head += bytes([m | n]) if n < 126 else bytes([m | 126]) + struct.pack("!H", n) if n < 65536 else bytes([m | 127]) + struct.pack("!Q", n)
        if masked:
            mask = os.urandom(4)
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload)) if n < 4096 else R.unmask(payload, mask)
            head += mask
        self.writer.write(head + payload)

    async def send(self, obj):
        self.frame(json.dumps(obj).encode())
        await self.writer.drain()

    async def recv_frame(self, timeout=2.0):
        head = await asyncio.wait_for(self.reader.readexactly(2), timeout)
        op, n = head[0] & 0x0F, head[1] & 0x7F
        if n == 126:
            n = struct.unpack("!H", await self.reader.readexactly(2))[0]
        elif n == 127:
            n = struct.unpack("!Q", await self.reader.readexactly(8))[0]
        data = await self.reader.readexactly(n)
        return op, data

    async def recv(self, timeout=2.0):
        op, data = await self.recv_frame(timeout)
        if op == 0x8:
            return {"closed": struct.unpack("!H", data[:2])[0] if len(data) >= 2 else None}
        if op == 0x2:
            return {"bin": data}
        return json.loads(data)

    async def next(self, kind, timeout=2.0):
        """The next message of one kind, skipping peer-count notices."""
        while True:
            m = await self.recv(timeout)
            if m.get("t") == kind or "closed" in m:
                return m

    async def closed(self, timeout=2.0):
        """The next close frame code, skipping other messages (or EOF)."""
        try:
            while True:
                m = await self.recv(timeout)
                if "closed" in m:
                    return m["closed"]
        except (asyncio.IncompleteReadError, ConnectionError):
            return "eof"

    async def nothing(self, timeout=.3, ignore=("peers", "peer")):
        try:
            while True:
                m = await self.recv(timeout)
                if m.get("t") not in ignore:
                    return m
        except asyncio.TimeoutError:
            return None

    async def join(self, room, auth, **extra):
        await self.send({"t": "join", "room": room, "auth": auth, "v": 2, **extra})
        return await self.next("joined")


def room_for(secret):
    auth = hashlib.sha256(secret).digest()
    return hashlib.sha256(auth).hexdigest(), auth.hex()


async def forgotten(relay, room, within):
    """True once the relay has let every connection in `room` go and forgotten the room. A connection ends on
    the relay after its client closes, when its serve() gets past what it is doing (reading a buffered frame,
    waiting for a budget or a recipient); serve() then returns the connection's read reservation and leaves, and
    the last to leave drops the room. This waits for that, not for a fixed time; `within` bounds the wait so a
    connection the relay never lets go fails here."""
    if room not in relay.rooms:
        return True
    gone, leave = asyncio.Event(), relay.leave
    def leaving(peer):
        leave(peer)
        if room not in relay.rooms:
            gone.set()
    relay.leave = leaving
    try:
        await asyncio.wait_for(gone.wait(), within)
        return True
    except asyncio.TimeoutError:
        return False
    finally:
        del relay.leave


async def http(port, path, headers=""):
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    writer.write(("GET %s HTTP/1.1\r\nHost: x\r\n%s\r\n" % (path, headers)).encode())
    head = await reader.readuntil(b"\r\n\r\n")
    length = int(next((l.split(b":")[1] for l in head.split(b"\r\n") if l.lower().startswith(b"content-length:")), b"0"))
    body = await reader.readexactly(length) if length else b""
    writer.close()
    return head.decode("latin-1"), body



def encode_bin(lane, flags, payload, to=()):
    if to:
        body = bytearray((R.BIN_MAGIC_VER, lane, (flags & ~0x03) | R.BIN_FLAG_UNICAST, len(to)))
        for cid in to:
            raw = cid.encode("ascii")
            body.append(len(raw))
            body.extend(raw)
        body.extend(payload)
        return bytes(body)
    return bytes((R.BIN_MAGIC_VER, lane, (flags & ~0x03) | R.BIN_FLAG_BROADCAST, 0)) + payload


def decode_bin(raw):
    assert len(raw) >= 5 and raw[0] == R.BIN_MAGIC_VER and (raw[2] & R.BIN_FLAG_HAS_SENDER), raw
    n = raw[3]
    assert len(raw) >= 4 + n, raw
    return {"lane": raw[1], "flags": raw[2], "from": raw[4:4 + n].decode("ascii"), "payload": raw[4 + n:]}


def unit_checks():
    """In-memory checks that require no sockets: CIDR policy, IPv4-mapped IPv6, empty --allow-cidr, reload() OSError safety."""
    import subprocess
    import tempfile
    # CIDR allowlist/blocklist precedence + IPv4-mapped IPv6 normalization + LAN loopback rule.
    pol = R.Relay(quiet=True, allow_cidrs=["10.0.0.0/8", "fd7a:115c:a1e0::/48", "::ffff:192.168.1.0/120"],
                  block_cidrs=["10.1.2.0/24", "fd7a:115c:a1e0:1::/64"])
    assert pol.ip_allowed("10.1.3.4") is True
    assert pol.ip_allowed("10.1.2.4") is False, "blocklist CIDR overrides allowlist CIDR"
    assert pol.ip_allowed("::ffff:10.1.2.4") is False, "IPv4-mapped IPv6 cannot bypass IPv4 blocklist"
    assert pol.ip_allowed("::ffff:10.1.3.4") is True
    assert pol.ip_allowed("192.168.1.55") is True, "::ffff:192.168.1.0/120 allowlist normalizes to IPv4"
    assert pol.ip_allowed("fd7a:115c:a1e0:2::1") is True
    assert pol.ip_allowed("fd7a:115c:a1e0:1::1") is False, "IPv6 blocklist overrides allowlist"
    assert pol.ip_allowed("203.0.113.9") is False
    assert pol.ip_allowed("127.0.0.1") is False, "non-LAN relay enforces allowlist on loopback too"
    lan_pol = R.Relay(quiet=True, lan={"room": "a" * 64, "salt": "S" * 22, "name": "Bench", "host": None},
                      allow_cidrs=["10.0.0.0/8"], block_cidrs=["127.0.0.0/8"])
    assert lan_pol.ip_allowed("127.0.0.1") is True, "LAN mode always permits loopback for the host window"
    assert lan_pol.ip_allowed("10.2.3.4") is True
    assert lan_pol.ip_allowed("192.168.1.5") is False

    # RB01: empty/blank --allow-cidr fails closed instead of silently opening to all IPs.
    for bad_cidrs in ([""], ["   "], ["10.0.0.0/8", ""], ["10.0.0.0/8"] * 257, [123]):
        try:
            R.parse_cidrs(bad_cidrs)
            raise AssertionError("expected ValueError for %r" % (bad_cidrs,))
        except ValueError:
            pass
    cli_empty = subprocess.run([sys.executable, str(Path(R.__file__)), "--allow-cidr", ""], capture_output=True, text=True)
    assert cli_empty.returncode != 0, ("empty --allow-cidr must fail closed at CLI startup", cli_empty.returncode, cli_empty.stderr)

    # reload() handles OSError and UnicodeDecodeError without raising or wiping previously loaded hosts.
    with tempfile.TemporaryDirectory() as tmp:
        hosts_path = os.path.join(tmp, "hosts")
        alice_digest = hashlib.sha256(b"alice-host-token").hexdigest()
        with open(hosts_path, "w") as fh:
            fh.write(alice_digest + " Alice\n")
        rel = R.Relay(quiet=True, hosts_file=hosts_path)
        assert rel.hosts == {alice_digest: "Alice"}, rel.hosts
        os.unlink(hosts_path)
        rel.reload()
        assert rel.hosts == {alice_digest: "Alice"}, "OSError during reload() keeps previous hosts intact"
        with open(hosts_path, "wb") as fh:
            fh.write(b"\xff\xfeinvalid-utf8")
        rel.reload()
        assert rel.hosts == {alice_digest: "Alice"}, "UnicodeDecodeError during reload() keeps previous hosts intact"


async def main():
    unit_checks()
    secret = b"0123456789abcdef0123456789abcdef"
    R.Limits.rooms_per_address = 1000   # every test client is 127.0.0.1; the limit is tested on its own below
    relay = R.Relay(quiet=True, turn=R.Turn(secret, "turn.example.org", ttl=600))
    port_box, started = [], asyncio.Event()
    task = asyncio.create_task(R.run("127.0.0.1", 0, quiet=True, relay=relay, ready=lambda p: (port_box.append(p), started.set())))
    await started.wait()
    port = port_box[0]
    room, auth = room_for(b"room one")
    other_room, other_auth = room_for(b"room two")

    # Joining needs the token for the room id.
    bad = await Client.open(port)
    await bad.send({"t": "join", "room": room, "auth": other_auth})
    m = await bad.recv()
    assert m["t"] == "error" and "room key" in m["e"], m
    assert await bad.closed() in (1008, "eof")
    for junk in ({"t": "join", "room": room}, {"t": "hello"}, {"t": "join", "room": "../x", "auth": auth}, [1, 2]):
        c = await Client.open(port)
        await c.send(junk)
        assert await c.closed() in (1008, "eof"), junk

    # Two peers in a room: connection ids, the newcomer learns who is there, the others hear of it.
    a, b, x = await Client.open(port), await Client.open(port), await Client.open(port)
    ja = await a.join(room, auth, own="host-owner-token-0123456789")
    assert R.CID.match(ja["id"]) and ja["peers"] == [] and ja["v"] == 2 and ja["bin"] == 1 and ja["owner"] is True, ja
    assert ja["ice"] == [{"urls": ["stun:turn.example.org:3478"]}], "STUN only: no TURN for a room with nobody else in it"
    await a.send({"t": "ice"})
    assert await a.nothing() is None, "nor on request"
    jb = await b.join(room, auth)
    assert jb["peers"] == [ja["id"]] and jb["id"] != ja["id"] and jb["owner"] is False, jb
    assert not any("username" in s for s in jb["ice"])
    assert await a.next("peer") == {"t": "peer", "id": jb["id"], "joined": True}
    # A stranger with a second connection gets no TURN either: only the host's word that this
    # connection proved it holds the room key counts, and only the owner can give it.
    await b.send({"t": "attest", "id": jb["id"]}); await b.send({"t": "ice"})
    assert await b.nothing() is None and await a.nothing() is None, "a member cannot vouch for itself"
    await a.send({"t": "attest", "id": jb["id"]})
    ia, ib = await a.next("ice"), await b.next("ice")
    await x.join(other_room, other_auth)

    # TURN credentials: coturn's REST scheme, minted per vouched member, short-lived.
    turn = [s for s in ia["ice"] if "username" in s][0]
    expiry, _ = turn["username"].split(":")
    assert 0 < int(expiry) - time.time() <= 600 and ia["ttl"] == 600
    assert turn["credential"] == base64.b64encode(hmac.new(secret, turn["username"].encode(), hashlib.sha1).digest()).decode()
    assert "turns:turn.example.org:5349?transport=tcp" in turn["urls"] and {"urls": ["stun:turn.example.org:3478"]} in ia["ice"]
    assert [s for s in ib["ice"] if "username" in s][0]["username"] != turn["username"], "fresh credentials per member"
    await a.send({"t": "ice"})
    assert await a.nothing() is None, "credential refreshes are rate limited"

    # Messages reach the others with the sender's connection id, never the sender, never another room.
    await a.send({"t": "m", "d": "ciphertext-1"})
    assert await b.next("m") == {"t": "m", "d": "ciphertext-1", "from": ja["id"]}
    assert await a.nothing() is None, "no echo to the sender"
    assert await x.nothing() is None, "nothing crosses rooms"
    c = await Client.open(port)
    jc = await c.join(room, auth)
    await b.send({"t": "m", "d": "only-c", "to": [jc["id"], "c0000000000000000", ja["id"] + "x"]})
    assert await c.next("m") == {"t": "m", "d": "only-c", "from": jb["id"]}
    assert await a.nothing() is None, "an addressed message reaches only its recipients"
    await b.send({"t": "m", "d": "once", "to": [jc["id"], jc["id"], [1], jc["id"]]})
    assert await c.next("m") == {"t": "m", "d": "once", "from": jb["id"]}
    assert await c.nothing() is None, "each named recipient gets one copy"
    # Signalling goes to one peer, marked with its sender.
    await c.send({"t": "sig", "to": ja["id"], "d": "sealed-offer"})
    assert await a.next("sig") == {"t": "sig", "from": jc["id"], "d": "sealed-offer"}
    assert await b.nothing() is None
    await c.send({"t": "sig", "to": ja["id"], "d": "x" * (R.Limits.signal + 1)})
    assert await a.nothing() is None, "oversized signalling is dropped"
    # Only well-formed messages are forwarded; anything else is dropped.
    await a.send({"t": "m", "d": 5}); await a.send({"t": "join", "room": other_room, "auth": other_auth}); await a.send({"t": "x"}); await a.send({"t": "p"})
    assert await b.nothing() is None
    # The keepalive is answered to its sender alone (the editor's liveness check), never forwarded.
    assert await a.next("p") == {"t": "p"}
    assert await a.nothing() is None and await c.nothing() is None

    # Close the third peer before reusing its client variable later in this scenario.
    c.writer.close()
    assert await a.next("peer") == {"t": "peer", "id": jc["id"], "joined": False}

    # Unmasked client frames and oversized frames close the connection.
    u = await Client.open(port)
    u.frame(json.dumps({"t": "join", "room": room, "auth": auth}).encode(), masked=False)
    assert await u.closed() in (1002, "eof")
    big = await Client.open(port)
    await big.join(other_room, other_auth)
    big.frame(b"x" * (R.Limits.frame + 10))
    assert await big.closed() in (1009, "eof")
    binary = await Client.open(port)
    await binary.join(other_room, other_auth)
    binary.frame(b"\x00\x01", op=0x2)
    assert await binary.closed() in (1003, "eof")

    # HTTP: health, the invitation page (no secrets reach the server), nothing else.
    head, body = await http(port, "/healthz")
    assert head.startswith("HTTP/1.1 200") and json.loads(body)["ok"] and json.loads(body)["turn"] is True, head
    assert "rooms" not in json.loads(body), "health reveals no usage"
    assert "Access-Control-Allow-Origin: *" in head, "Preferences › Test Connection may read it"
    head, body = await http(port, "/join")
    assert head.startswith("HTTP/1.1 200") and b"after <code>#</code>" in body and "no-store" in head
    assert (await http(port, "/"))[0].startswith("HTTP/1.1 426")
    assert (await http(port, "/app/index.html"))[0].startswith("HTTP/1.1 404"), "the editor is served only with --dev"

    # The rate limit slows a fast sender down; it never cuts it off (the host keeps its own room).
    old = R.Limits.rate_messages, R.Limits.rate_window
    R.Limits.rate_messages, R.Limits.rate_window = 20, .5
    f, g = await Client.open(port), await Client.open(port)
    fr, gr = room_for(b"flood")
    await f.join(fr, gr)
    await g.join(fr, gr)
    start = time.monotonic()
    for i in range(60):
        f.frame(json.dumps({"t": "m", "d": "n%d" % i}).encode())
    await f.writer.drain()
    got = [(await g.next("m", 5))["d"] for _ in range(60)]
    assert got == ["n%d" % i for i in range(60)], "every message arrives, in order"
    assert time.monotonic() - start >= 2 * R.Limits.rate_window * .9, "past its budget the sender waited"
    await f.send({"t": "m", "d": "still here"})
    assert (await g.next("m"))["d"] == "still here"
    R.Limits.rate_messages, R.Limits.rate_window = old

    # A stalled peer (it stops reading) holds its senders back at most Limits.stall, then it is cut off.
    old = R.Limits.queue, R.Limits.queue_soft, R.Limits.stall
    R.Limits.queue, R.Limits.queue_soft, R.Limits.stall = 256 * 1024, 128 * 1024, .5
    sr, sa = room_for(b"stall")
    s1, s2, s3 = await Client.open(port), await Client.open(port), await Client.open(port)
    await s1.join(sr, sa); j2 = await s2.join(sr, sa); await s3.join(sr, sa)
    stalled = relay.rooms[sr]["peers"][j2["id"]]
    never = asyncio.get_running_loop().create_future()
    stalled.writer.drain = lambda: never        # this peer's network stopped draining
    chunk = "y" * 60000
    start = time.monotonic()
    for i in range(12):
        await s1.send({"t": "m", "d": chunk + str(i)})
        assert (await s3.next("m", 5))["d"] == chunk + str(i), "the healthy peer gets everything, in order"
    assert time.monotonic() - start < 3 * R.Limits.stall + 1, "held back only while the stalled peer had its chance"
    assert stalled.closing, "the stalled peer is cut off"
    assert stalled.queued == 0
    R.Limits.queue, R.Limits.queue_soft, R.Limits.stall = old

    # Memory (security review): rooms with a peer that never reads and senders of large frames. The
    # senders stop being read, the stalled peers are cut off, and every queue stays within its budget.
    old = R.Limits.queue_soft, R.Limits.stall
    R.Limits.queue_soft, R.Limits.stall = 2 * 1024 * 1024, 1.0
    peak = [0]
    push = R.Peer.push
    def counting(self, data):
        ok = push(self, data)
        peak[0] = max(peak[0], R.Peer.total)
        assert self.queued <= R.Limits.queue
        return ok
    R.Peer.push = counting
    senders, sleepers = [], []
    for n in range(6):
        mr, ma = room_for(b"memory %d" % n)
        sender, sleeper = await Client.open(port), await Client.open(port)
        await sender.join(mr, ma); js = await sleeper.join(mr, ma)
        relay.rooms[mr]["peers"][js["id"]].writer.drain = lambda: asyncio.get_running_loop().create_future()
        senders.append(sender); sleepers.append(js["id"])
    big = json.dumps({"t": "m", "d": "z" * (R.Limits.frame - 200)}).encode()
    async def blast(c):
        try:
            for _ in range(20):
                c.frame(big)
                await asyncio.wait_for(c.writer.drain(), 10)
        except (asyncio.TimeoutError, ConnectionError):
            pass
    await asyncio.wait_for(asyncio.gather(*(blast(c) for c in senders)), 60)
    await asyncio.sleep(.5)
    R.Peer.push = push
    assert peak[0] <= 6 * R.Limits.queue, "queued bytes stay bounded (%d)" % peak[0]
    assert peak[0] <= R.Limits.queue_total + R.Limits.frame
    assert all(p.closing for room_ in relay.rooms.values() for p in room_["peers"].values() if p.id in sleepers), "peers that never read are cut off"
    assert R.Peer.total >= 0
    for c in senders:
        c.writer.close()
    R.Limits.queue_soft, R.Limits.stall = old

    # Every queue together has one budget: past it, senders wait.
    old = R.Limits.queue_total, R.Limits.stall
    R.Limits.queue_total, R.Limits.stall = 0, .5
    gr2, ga2 = room_for(b"global budget")
    g1, g2 = await Client.open(port), await Client.open(port)
    await g1.join(gr2, ga2); jg2 = await g2.join(gr2, ga2)
    relay.rooms[gr2]["peers"][jg2["id"]].writer.drain = lambda: asyncio.get_running_loop().create_future()
    for word in ("one", "two", "three"):   # the first leaves the queue for the socket; the rest wait
        await g1.send({"t": "m", "d": word})
    assert await g1.closed(5) in (1013, "eof") or relay.rooms.get(gr2) is None or all(p.closing for p in relay.rooms[gr2]["peers"].values()), \
        "a sender is not read past the global budget"
    R.Limits.queue_total, R.Limits.stall = old
    g1.writer.close(); g2.writer.close()   # g2 has messages waiting: they count until its close gives up sending them (2 s)
    until = time.monotonic() + 5
    while R.Peer.total and time.monotonic() < until:
        await asyncio.sleep(.05)
    assert R.Peer.total == 0, R.Peer.total

    # Messages being read count too (a 1 MB frame from each of hundreds of connections): a sender
    # past the read budget is not read until it frees up, and every reservation is returned.
    old = R.Limits.reading, R.Limits.stall
    R.Limits.reading, R.Limits.stall = 3 * R.Limits.read_cost * 300 * 1024, 2.0
    peak_read = [0]
    reserve = R.Peer.reserve
    async def watching(self, n):
        await reserve(self, n)
        peak_read[0] = max(peak_read[0], R.Peer.reading)
    R.Peer.reserve = watching
    rr_, ra_ = room_for(b"read budget")
    readers = [await Client.open(port) for _ in range(8)]
    for c in readers:
        await c.join(rr_, ra_)
    msg = json.dumps({"t": "m", "d": "r" * (300 * 1024 - 100)}).encode()
    async def burst(c):
        for _ in range(4):
            c.frame(msg)
            await c.writer.drain()
    await asyncio.wait_for(asyncio.gather(*(burst(c) for c in readers)), 60)
    await asyncio.sleep(1.0)
    R.Peer.reserve = reserve
    assert 0 < peak_read[0] <= R.Limits.reading + R.Limits.read_cost * 300 * 1024, "read reservations stay within the budget (%d)" % peak_read[0]
    for c in readers:
        c.writer.close()
    # The relay may still be reading frames these clients sent before they closed.
    assert await forgotten(relay, rr_, R.Limits.read_wait), "the relay lets every reader go"
    assert R.Peer.reading == 0, "every reservation is returned (%d)" % R.Peer.reading
    R.Limits.reading, R.Limits.stall = old

    # Each join is a new identity to the room's editors: one address adds a bounded number.
    old = R.Limits.room_joins
    R.Limits.room_joins = 2
    jr, ja = room_for(b"room joins")
    first = await Client.open(port)
    assert (await first.join(jr, ja, own="room-joins-owner-0123456789"))["owner"] is True
    for _ in range(2):
        assert (await (await Client.open(port)).join(jr, ja))["t"] == "joined"
    third = await Client.open(port)
    await third.send({"t": "join", "room": jr, "auth": ja, "v": 2})
    assert "Too many joins into this session" in (await third.next("error"))["e"]
    assert (await (await Client.open(port)).join(jr, ja, own="room-joins-owner-0123456789"))["owner"] is True, "the room's owner may rejoin"
    R.Limits.room_joins = old

    # An IPv6 subscriber's /64 is one address for the per-address limits.
    class W:
        def __init__(self, addr): self.addr = addr
        def get_extra_info(self, key): return (self.addr, 1)
    assert relay.address(W("2001:db8:1:2::5"), {}) == relay.address(W("2001:db8:1:2:ffff::9"), {}) == "2001:db8:1:2::/64"
    assert relay.address(W("::ffff:192.0.2.7"), {}) == "192.0.2.7" and relay.address(W("192.0.2.7"), {}) == "192.0.2.7"

    # Room capacity; the room's owner can still join its full room.
    old = R.Limits.peers
    R.Limits.peers = 2
    c3 = await Client.open(port)
    await c3.send({"t": "join", "room": room, "auth": auth})
    m = await c3.next("error")
    assert m["t"] == "error" and "full" in m["e"], m
    own = await Client.open(port)
    assert (await own.join(room, auth, own="host-owner-token-0123456789"))["t"] == "joined", "the owner is admitted"
    R.Limits.peers = old

    # Joins per address per minute.
    old = R.Limits.joins
    R.Limits.joins = len(relay.joins["127.0.0.1"]) + 1
    ok_join, refused = await Client.open(port), await Client.open(port)
    assert (await ok_join.join(other_room, other_auth))["t"] == "joined"
    await refused.send({"t": "join", "room": other_room, "auth": other_auth})
    assert "Too many joins" in (await refused.next("error"))["e"]
    R.Limits.joins = old

    # Leaving tells the others which connection left; an empty room is forgotten.
    b.writer.close()
    m = await a.next("peer")
    while m.get("joined"):
        m = await a.next("peer")
    assert m == {"t": "peer", "id": jb["id"], "joined": False}, m
    for client in (x, ok_join):
        client.writer.close()
    assert await forgotten(relay, other_room, R.Limits.join_timeout), "an empty room is forgotten"
    task.cancel()

    # --dev serves the editor and sends /join there (the fragment survives the redirect), inside app/ only.
    dev = R.Relay(quiet=True, app=ROOT / "app")
    port_box, started = [], asyncio.Event()
    devtask = asyncio.create_task(R.run("127.0.0.1", 0, quiet=True, relay=dev, ready=lambda p: (port_box.append(p), started.set())))
    await started.wait()
    head, body = await http(port_box[0], "/join")
    assert head.startswith("HTTP/1.1 302") and "Location: /app/index.html" in head
    head, body = await http(port_box[0], "/app/index.html")
    assert head.startswith("HTTP/1.1 200") and b"<html" in body.lower()
    for evil in ("/app/../collab/relay/waffle_relay.py", "/app/%2e%2e/LICENSE", "/app/", "/app/../../etc/passwd"):
        assert (await http(port_box[0], evil))[0].startswith("HTTP/1.1 404"), evil
    head, body = await http(port_box[0], "/healthz")
    assert json.loads(body)["turn"] is False
    devtask.cancel()

    # TURN quotas: a room gets a bounded number of credentials per hour, and a turn-off file (the
    # server's monthly cap) stops them; sessions then use direct and relay paths.
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        off = os.path.join(tmp, "turn-off")
        quota = R.Relay(quiet=True, turn=R.Turn(secret, "turn.example.org"), turn_off_file=off)
        port_box, started = [], asyncio.Event()
        qtask = asyncio.create_task(R.run("127.0.0.1", 0, quiet=True, relay=quota, ready=lambda p: (port_box.append(p), started.set())))
        await started.wait()
        old = R.Limits.turn_per_room
        R.Limits.turn_per_room = 3
        qr, qa = room_for(b"quota")
        h = await Client.open(port_box[0]); jh = await h.join(qr, qa, own="quota-owner-token-0123456789")
        guests = []
        for n in range(3):
            g = await Client.open(port_box[0]); jg = await g.join(qr, qa); guests.append((g, jg))
            await h.send({"t": "attest", "id": jg["id"]})
        got = 0
        for c in [h] + [g for g, _ in guests]:
            got += (await c.nothing(.3, ignore=("peers", "peer", "m"))) is not None
        assert got == 3, "the room's hourly TURN budget is respected (%d)" % got
        R.Limits.turn_per_room = old
        assert json.loads((await http(port_box[0], "/healthz"))[1])["turn"] is True
        open(off, "w").close()
        assert json.loads((await http(port_box[0], "/healthz"))[1])["turn"] is False, "past the monthly cap TURN is off"
        q2r, q2a = room_for(b"quota 2")
        h2 = await Client.open(port_box[0]); await h2.join(q2r, q2a, own="quota-owner-token-abcdefghijk")
        g2 = await Client.open(port_box[0]); jg2 = await g2.join(q2r, q2a)
        await h2.send({"t": "attest", "id": jg2["id"]})
        assert await g2.nothing() is None and await h2.nothing() is None, "no TURN while it is switched off"
        await g2.send({"t": "m", "d": "still works"})
        assert (await h2.next("m"))["d"] == "still works", "the relay path still works"
        # Rooms per address.
        old = R.Limits.rooms_per_address
        R.Limits.rooms_per_address = len([m for m in quota.rooms.values() if m["by"] == "127.0.0.1"])
        extra = await Client.open(port_box[0]); er, ea = room_for(b"one too many")
        await extra.send({"t": "join", "room": er, "auth": ea, "v": 2})
        assert "Too many sessions" in (await extra.next("error"))["e"]
        R.Limits.rooms_per_address = old
        qtask.cancel()

        # Private mode: only invited hosts open sessions; guests join with the link alone.
        hosts = os.path.join(tmp, "hosts")
        open(hosts, "w").write(hashlib.sha256(b"alice-host-token").hexdigest() + " Alice\n")
        private = R.Relay(quiet=True, hosts_file=hosts)
        port_box, started = [], asyncio.Event()
        ptask = asyncio.create_task(R.run("127.0.0.1", 0, quiet=True, relay=private, ready=lambda p: (port_box.append(p), started.set())))
        await started.wait()
        pr, pa = room_for(b"private")
        stranger = await Client.open(port_box[0])
        await stranger.send({"t": "join", "room": pr, "auth": pa, "v": 2, "host": "guessing"})
        assert "private" in (await stranger.next("error"))["e"]
        alice = await Client.open(port_box[0])
        assert (await alice.join(pr, pa, own="alice-owner-token-0123456789", host="alice-host-token"))["owner"] is True
        guest = await Client.open(port_box[0])
        assert (await guest.join(pr, pa))["t"] == "joined", "a guest needs only the session link"
        open(hosts, "w").write("")
        private.reload()   # what SIGHUP does (waffle-collab remove-host)
        revoked = await Client.open(port_box[0]); rr, ra = room_for(b"revoked")
        await revoked.send({"t": "join", "room": rr, "auth": ra, "v": 2, "host": "alice-host-token"})
        assert "private" in (await revoked.next("error"))["e"], "a removed host can no longer open sessions"
        assert json.loads((await http(port_box[0], "/healthz"))[1])["mode"] == "private"
        # reload() OSError on a live private relay preserves active hosts.
        open(hosts, "w").write(hashlib.sha256(b"alice-host-token").hexdigest() + " Alice\n")
        private.reload()
        os.unlink(hosts)
        private.reload()
        still_ok = await Client.open(port_box[0]); sr2, sa2 = room_for(b"private-oserror")
        assert (await still_ok.join(sr2, sa2, own="alice-owner-token-0123456789", host="alice-host-token"))["owner"] is True
        still_ok.writer.close()
        ptask.cancel()

    # Track B regressions: binary frames (0x51), RFC 6455 control-frame DoS, Peer.total == 0,
    # pre-handshake per_address, and live CIDR allow/block (+ trust_proxy X-Forwarded-For).
    reg = R.Relay(quiet=True)
    port_box, started = [], asyncio.Event()
    rtask = asyncio.create_task(R.run("127.0.0.1", 0, quiet=True, relay=reg, ready=lambda p: (port_box.append(p), started.set())))
    await started.wait()
    rport = port_box[0]
    br, ba = room_for(b"binary-room")
    br2, ba2 = room_for(b"binary-other")

    # Pre-join binary frame closes with 1002.
    pre_bin = await Client.open(rport)
    pre_bin.frame(encode_bin(1, 0, b"early"), op=0x2)
    await pre_bin.writer.drain()
    assert await pre_bin.closed() in (1002, "eof"), "pre-join binary frame refused"

    # Broadcast (preserving COMPRESSED flag 0x08), unicast dedup, no echo, room isolation.
    ba1, ba2c, ba3, bx = await Client.open(rport), await Client.open(rport), await Client.open(rport), await Client.open(rport)
    jb1 = await ba1.join(br, ba); jb2 = await ba2c.join(br, ba); jb3 = await ba3.join(br, ba); await bx.join(br2, ba2)
    ba1.frame(encode_bin(1, 0x08, b"hello-bin"), op=0x2)
    await ba1.writer.drain()
    for peer_c in (ba2c, ba3):
        got = await peer_c.recv()
        while "bin" not in got:
            got = await peer_c.recv()
        dec = decode_bin(got["bin"])
        assert dec == {"lane": 1, "flags": R.BIN_FLAG_HAS_SENDER | 0x08, "from": jb1["id"], "payload": b"hello-bin"}, dec
    assert await ba1.nothing() is None and await bx.nothing() is None, "binary broadcast has no echo and stays in room"
    ba1.frame(encode_bin(3, 0, b"only-3", to=[jb3["id"], jb3["id"], jb1["id"], "c0000000000000000"]), op=0x2)
    await ba1.writer.drain()
    got3 = await ba3.recv()
    assert decode_bin(got3["bin"]) == {"lane": 3, "flags": R.BIN_FLAG_HAS_SENDER, "from": jb1["id"], "payload": b"only-3"}
    assert await ba3.nothing() is None and await ba2c.nothing() is None, "binary unicast deduplicates and skips other peers"

    # Transient lane (lane=2) is shed silently for a peer past queue_soft while reaching a healthy peer.
    p2_obj = reg.rooms[br]["peers"][jb2["id"]]
    saved_queued = p2_obj.queued
    p2_obj.queued = R.Limits.queue_soft + 1
    ba1.frame(encode_bin(2, 0, b"cursor-move"), op=0x2)
    await ba1.writer.drain()
    got_t = await ba3.recv()
    assert decode_bin(got_t["bin"]) == {"lane": 2, "flags": R.BIN_FLAG_HAS_SENDER, "from": jb1["id"], "payload": b"cursor-move"}
    assert await ba2c.nothing(.2) is None and not p2_obj.closing, "lane=2 shed for congested peer without cutting it off"
    p2_obj.queued = saved_queued

    # RB01: lane-2 shedding checks other.queued + frame_size <= Limits.queue (never aborts recipient).
    old_lane2 = R.Limits.queue, R.Limits.queue_soft
    R.Limits.queue, R.Limits.queue_soft = 2000, 1500
    saved_q2 = p2_obj.queued
    try:
        p2_obj.queued = 1400   # <= queue_soft (1500), but 1400 + ~825 > queue (2000)
        ba1.frame(encode_bin(2, 0, b"c" * 800), op=0x2)
        await ba1.writer.drain()
        got_t2 = await ba3.recv()
        assert decode_bin(got_t2["bin"]) == {"lane": 2, "flags": R.BIN_FLAG_HAS_SENDER, "from": jb1["id"], "payload": b"c" * 800}
        assert await ba2c.nothing(.2) is None and not p2_obj.closing, "lane=2 shed when queued+size > Limits.queue without aborting peer"
    finally:
        p2_obj.queued = saved_q2
        R.Limits.queue, R.Limits.queue_soft = old_lane2

    # RB01: 4-lane priority order (0 > 1 > 2 > 3) with strict FIFO within each lane.
    pr_r, pr_a = room_for(b"priority-lanes")
    pl1, pl2 = await Client.open(rport), await Client.open(rport)
    jpl1 = await pl1.join(pr_r, pr_a); jpl2 = await pl2.join(pr_r, pr_a)
    pl2_peer = reg.rooms[pr_r]["peers"][jpl2["id"]]
    while await pl2.nothing(.05, ignore=()) is not None:
        pass
    gate_entered = asyncio.Event()
    gate_drain = asyncio.Event()
    orig_drain = pl2_peer.writer.drain
    async def gated_drain():
        gate_entered.set()
        await gate_drain.wait()
        await orig_drain()
    pl2_peer.writer.drain = gated_drain
    await pl1.send({"t": "m", "d": "prime"})
    await asyncio.wait_for(gate_entered.wait(), 2.0)   # writer_loop is now blocked in gated_drain()
    for lane, payload in ((3, b"bulk-1"), (3, b"bulk-2"), (2, b"cursor-1"), (1, b"edit-1"), (1, b"edit-2"), (0, b"ctrl-1")):
        pl1.frame(encode_bin(lane, 0, payload), op=0x2)
    await pl1.writer.drain()
    dl_pri = time.monotonic() + 2.0
    while sum(len(q) for q in pl2_peer.out) < 6 and time.monotonic() < dl_pri:
        await asyncio.sleep(0.01)
    assert sum(len(q) for q in pl2_peer.out) == 6, [len(q) for q in pl2_peer.out]
    pl2_peer.writer.drain = orig_drain
    gate_drain.set()
    assert (await pl2.recv())["d"] == "prime"
    got_lanes = []
    for _ in range(6):
        dec_p = decode_bin((await pl2.recv())["bin"])
        got_lanes.append((dec_p["lane"], dec_p["payload"]))
    assert got_lanes == [(0, b"ctrl-1"), (1, b"edit-1"), (1, b"edit-2"), (2, b"cursor-1"), (3, b"bulk-1"), (3, b"bulk-2")], got_lanes
    pl1.writer.close(); pl2.writer.close()
    assert await forgotten(reg, pr_r, 3.0)

    # RB01: unexpected writer_loop() exit cancels session_task, leaves room, and never zombies the peer.
    zr, za = room_for(b"writer-loop-zombie")
    z1, z2 = await Client.open(rport), await Client.open(rport)
    await z1.join(zr, za); jz2 = await z2.join(zr, za)
    await z1.next("peer")
    z2_peer = reg.rooms[zr]["peers"][jz2["id"]]
    async def broken_drain():
        raise ConnectionResetError("simulated unexpected write failure")
    z2_peer.writer.drain = broken_drain
    await z1.send({"t": "m", "d": "trigger-write-failure"})
    assert await z1.next("peer", 2.0) == {"t": "peer", "id": jz2["id"], "joined": False}, "unexpected writer_loop exit must evict peer promptly"
    assert z2_peer.closing and z2_peer.queued == 0 and R.Peer.total == 0
    z1.writer.close(); z2.writer.close()
    assert await forgotten(reg, zr, 3.0)

    # RB01: 20-conn fragmented-message slowloris times out via fragment deadline (read_wait), freeing Limits.reading.
    old_frag = R.Limits.read_wait, R.Limits.reading, R.Limits.per_address, R.Limits.peers
    R.Limits.read_wait = 0.35
    R.Limits.reading = 20 * R.Limits.read_cost * 32 * 1024
    R.Limits.per_address = 64
    R.Limits.peers = 32
    fr_r, fr_a = room_for(b"frag-slowloris")
    leg_r, leg_a = room_for(b"frag-legit")
    slow_cs = []
    try:
        for _ in range(20):
            sc = await Client.open(rport)
            await sc.join(fr_r, fr_a)
            slow_cs.append(sc)
        frag_payload = b"{" + b"x" * (32 * 1024 - 1)
        for sc in slow_cs:
            sc.frame(frag_payload, op=0x1, fin=False)
            await sc.writer.drain()
        t_frag = time.monotonic()
        codes = await asyncio.gather(*(sc.closed(3.0) for sc in slow_cs))
        assert all(code in (1001, "eof") for code in codes), ("all 20 partial-fragment peers timed out", codes)
        assert time.monotonic() - t_frag < 3.0, "fragment deadline fired well before 600s idle"
        assert await forgotten(reg, fr_r, 3.0)
        assert R.Peer.reading == 0, ("Peer.reading fully reclaimed", R.Peer.reading)
        la, lb = await Client.open(rport), await Client.open(rport)
        await la.join(leg_r, leg_a); await lb.join(leg_r, leg_a)
        await la.send({"t": "m", "d": "ok" * 200})
        assert (await lb.next("m", 2.0))["d"] == "ok" * 200
        la.writer.close(); lb.writer.close()
        assert await forgotten(reg, leg_r, 3.0)
    finally:
        for sc in slow_cs:
            sc.writer.close()
        R.Limits.read_wait, R.Limits.reading, R.Limits.per_address, R.Limits.peers = old_frag

    # Malformed 0x51 binary headers (including 0-byte payload) close with 1002; unknown magic closes with 1003.
    for bad_bin, want_codes in (
        (bytes([R.BIN_MAGIC_VER, 1, 1]), (1002, "eof")),                       # < 4 bytes
        (bytes([R.BIN_MAGIC_VER, 1, R.BIN_FLAG_BROADCAST, 0]), (1002, "eof")), # 0-byte payload
        (bytes([R.BIN_MAGIC_VER, 4, 1, 0]) + b"x", (1002, "eof")),             # lane > 3
        (bytes([R.BIN_MAGIC_VER, 1, R.BIN_FLAG_HAS_SENDER | 1, 0]), (1002, "eof")),  # client sets HAS_SENDER
        (bytes([R.BIN_MAGIC_VER, 1, R.BIN_FLAG_BROADCAST, 1]) + b"x", (1002, "eof")), # broadcast addr_field != 0
        (bytes([R.BIN_MAGIC_VER, 1, R.BIN_FLAG_UNICAST, 1, 10]) + b"abc", (1002, "eof")), # truncated CID
        (b"\x99\x01\x01\x00", (1003, "eof")),                              # unknown magic
    ):
        bc = await Client.open(rport)
        await bc.join(br2, ba2)
        bc.frame(bad_bin, op=0x2)
        await bc.writer.drain()
        assert await bc.closed() in want_codes, bad_bin

    # RFC 6455 control-frame DoS: fragmented ping/close and >125-byte ping close with 1002; ping flood is throttled.
    for desc, payload, op, fin in (
        ("fragmented ping", b"hi", 0x9, False),
        ("oversized ping", b"p" * 126, 0x9, True),
        ("fragmented close", b"\x03\xe8", 0x8, False),
    ):
        cc = await Client.open(rport)
        await cc.join(br2, ba2)
        cc.frame(payload, op=op, fin=fin)
        await cc.writer.drain()
        assert await cc.closed() in (1002, "eof"), desc

    # Fragmentation limits: 0-byte non-final fragments and > Limits.max_fragments close with 1002.
    empty_first = await Client.open(rport)
    await empty_first.join(br2, ba2)
    empty_first.frame(b"", op=0x1, fin=False)
    await empty_first.writer.drain()
    assert await empty_first.closed() in (1002, "eof"), "0-byte non-final initial fragment refused"

    empty_cont = await Client.open(rport)
    await empty_cont.join(br2, ba2)
    empty_cont.frame(b"{", op=0x1, fin=False)
    empty_cont.frame(b"", op=0x0, fin=False)
    await empty_cont.writer.drain()
    assert await empty_cont.closed() in (1002, "eof"), "0-byte non-final continuation fragment refused"

    old_max_frags = R.Limits.max_fragments
    R.Limits.max_fragments = 4
    mf_ok = mf_bad = None
    try:
        mf_ok = await Client.open(rport)
        await mf_ok.join(br2, ba2)
        mf_ok.frame(b'{"t":', op=0x1, fin=False)
        mf_ok.frame(b'"p', op=0x0, fin=False)
        mf_ok.frame(b'"', op=0x0, fin=False)
        mf_ok.frame(b'}', op=0x0, fin=True)
        await mf_ok.writer.drain()
        assert await mf_ok.next("p") == {"t": "p"}, "message at exact max_fragments succeeds"

        mf_bad = await Client.open(rport)
        await mf_bad.join(br2, ba2)
        mf_bad.frame(b'{"t":', op=0x1, fin=False)
        mf_bad.frame(b'"', op=0x0, fin=False)
        mf_bad.frame(b'p', op=0x0, fin=False)
        mf_bad.frame(b'"', op=0x0, fin=False)
        mf_bad.frame(b'}', op=0x0, fin=True)
        try:
            await mf_bad.writer.drain()
        except ConnectionError:
            pass
        assert await mf_bad.closed() in (1002, "eof"), "message exceeding max_fragments closed with 1002"
    finally:
        for c_ in (mf_ok, mf_bad):
            if c_ is not None:
                c_.writer.close()
        R.Limits.max_fragments = old_max_frags

    old_rate = R.Limits.rate_messages, R.Limits.rate_window
    R.Limits.rate_messages, R.Limits.rate_window = 10, 0.35
    pf = None
    try:
        pf = await Client.open(rport)
        await pf.join(br2, ba2)
        t0 = time.monotonic()
        for i in range(25):
            pf.frame(b"p%d" % i, op=0x9)
        await pf.writer.drain()
        pongs = 0
        while pongs < 25:
            op, data = await pf.recv_frame(5.0)
            if op == 0xA:
                pongs += 1
        assert time.monotonic() - t0 >= 2 * 0.35 * 0.85, "RFC 6455 ping flood is throttled"
    finally:
        if pf is not None:
            pf.writer.close()
        R.Limits.rate_messages, R.Limits.rate_window = old_rate

    # Peer.total == 0 after aborting a stalled peer with queued bytes and closing all peers.
    for c_ in (ba1, ba2c, ba3, bx):
        c_.writer.close()
    assert await forgotten(reg, br, 3.0) and await forgotten(reg, br2, 3.0)
    st_r, st_a = room_for(b"peer-total-zero")
    st1, st2 = await Client.open(rport), await Client.open(rport)
    await st1.join(st_r, st_a); jst2 = await st2.join(st_r, st_a)
    st2_peer = reg.rooms[st_r]["peers"][jst2["id"]]
    st2_peer.writer.drain = lambda: asyncio.get_running_loop().create_future()
    for i in range(5):
        await st1.send({"t": "m", "d": "q" * 50000 + str(i)})
    await asyncio.sleep(0.05)
    st2_peer.abort(1013)
    st1.writer.close(); st2.writer.close()
    assert await forgotten(reg, st_r, 3.0)
    assert R.Peer.total == 0, "Peer.total returned to 0 after aborts (%d)" % R.Peer.total

    # Pre-handshake per_address: raw TCP sockets before HTTP upgrade count toward Limits.per_address.
    old_pa = R.Limits.per_address
    R.Limits.per_address = 3
    raws = [await Client.open(rport, handshake=False) for _ in range(3)]
    deadline = time.monotonic() + 2.0
    while reg.by_address["127.0.0.1"] < 3 and time.monotonic() < deadline:
        await asyncio.sleep(0.02)
    assert reg.by_address["127.0.0.1"] == 3, reg.by_address
    extra_raw = await Client.open(rport, handshake=False)
    extra_raw.writer.write(b"GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n")
    try:
        await extra_raw.writer.drain()
        data = await asyncio.wait_for(extra_raw.reader.read(64), 1.0)
        assert data == b"", ("pre-handshake per_address closes extra TCP socket", data)
    except ConnectionError:
        pass
    extra_raw.writer.close()
    raws[0].writer.close()
    deadline = time.monotonic() + 2.0
    while reg.by_address["127.0.0.1"] >= 3 and time.monotonic() < deadline:
        await asyncio.sleep(0.02)
    head, _ = await http(rport, "/healthz")
    assert head.startswith("HTTP/1.1 200"), "closing a pre-handshake socket frees its per_address slot"
    for c_ in raws[1:]:
        c_.writer.close()
    R.Limits.per_address = old_pa
    rtask.cancel()

    # Live CIDR allow/blocklists (direct socket reject and trust_proxy X-Forwarded-For 403/101).
    blocked_relay = R.Relay(quiet=True, allow_cidrs=["127.0.0.0/8"], block_cidrs=["127.0.0.1/32"])
    port_box, started = [], asyncio.Event()
    btask = asyncio.create_task(R.run("127.0.0.1", 0, quiet=True, relay=blocked_relay, ready=lambda p: (port_box.append(p), started.set())))
    await started.wait()
    bc_raw = await Client.open(port_box[0], handshake=False)
    bc_raw.writer.write(b"GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n")
    try:
        await bc_raw.writer.drain()
        assert await asyncio.wait_for(bc_raw.reader.read(64), 1.0) == b"", "block_cidr beats allow_cidr on accept"
    except ConnectionError:
        pass
    bc_raw.writer.close()
    btask.cancel()

    proxy_relay = R.Relay(quiet=True, trust_proxy=True, allow_cidrs=["10.0.0.0/8"], block_cidrs=["10.1.2.0/24"])
    port_box, started = [], asyncio.Event()
    xtask = asyncio.create_task(R.run("127.0.0.1", 0, quiet=True, relay=proxy_relay, ready=lambda p: (port_box.append(p), started.set())))
    await started.wait()
    head, _ = await http(port_box[0], "/healthz", "X-Forwarded-For: 10.1.2.9\r\n")
    assert head.startswith("HTTP/1.1 403"), ("proxy XFF blocklist -> 403", head)
    head, _ = await http(port_box[0], "/healthz", "X-Forwarded-For: 198.51.100.9\r\n")
    assert head.startswith("HTTP/1.1 403"), ("proxy XFF non-allowlisted -> 403", head)
    ok_proxy = await Client.open(port_box[0], headers="X-Forwarded-For: 10.9.9.9\r\n")
    ok_proxy.writer.close()
    xtask.cancel()

    # trust_proxy=False ignores spoofed X-Forwarded-For (cannot bypass allowlist or spoof a blocked IP).
    noproxy_allow = R.Relay(quiet=True, trust_proxy=False, allow_cidrs=["10.0.0.0/8"])
    assert noproxy_allow.address(W("127.0.0.1"), {"x-forwarded-for": "10.9.9.9"}) == "127.0.0.1"
    port_box, started = [], asyncio.Event()
    nptask1 = asyncio.create_task(R.run("127.0.0.1", 0, quiet=True, relay=noproxy_allow, ready=lambda p: (port_box.append(p), started.set())))
    await started.wait()
    spoof_raw = await Client.open(port_box[0], handshake=False)
    spoof_raw.writer.write(b"GET /healthz HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 10.9.9.9\r\n\r\n")
    try:
        await spoof_raw.writer.drain()
        assert await asyncio.wait_for(spoof_raw.reader.read(64), 1.0) == b"", "trust_proxy=False rejects non-allowlisted peer despite spoofed XFF"
    except ConnectionError:
        pass
    spoof_raw.writer.close()
    nptask1.cancel()

    noproxy_block = R.Relay(quiet=True, trust_proxy=False, allow_cidrs=["127.0.0.1/32"], block_cidrs=["10.1.2.0/24"])
    port_box, started = [], asyncio.Event()
    nptask2 = asyncio.create_task(R.run("127.0.0.1", 0, quiet=True, relay=noproxy_block, ready=lambda p: (port_box.append(p), started.set())))
    await started.wait()
    head, _ = await http(port_box[0], "/healthz", "X-Forwarded-For: 10.1.2.9\r\n")
    assert head.startswith("HTTP/1.1 200"), ("trust_proxy=False ignores spoofed blocklisted XFF", head)
    nptask2.cancel()

    print("collab-relay: ok (join token, room isolation, addressed messages, signalling, no echo, framing, binary 0x51 frames, RFC 6455 control-frame DoS, "
          "rate slowing, per-peer queues, Peer.total == 0, pre-handshake per_address, CIDR allow/block, memory and read budgets, joins per room, room, owner and address limits, IPv6 /64, vouched TURN, TURN quotas and off switch, private hosts, reload OSError, /healthz, /join, --dev)")


if __name__ == "__main__":
    asyncio.run(main())
