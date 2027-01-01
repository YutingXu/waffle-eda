"""Same-network, Tailscale, and SSH-tunnel live sessions for the Linux app (docs/collaboration.md).

While a host shares a session as "Visible on this network", this runs the Waffle relay
(collab/relay/waffle_relay.py, lan mode: one room, an info message with the session's public facts)
on the private addresses of the computer's physical Ethernet and Wi-Fi interfaces, optionally on
a strictly detected Tailscale interface (tailscale0 with 100.64.0.0/10 and/or fd7a:115c:a1e0::/48),
and on loopback — never on containers, VMs, generic VPNs, non-Tailscale CGNAT or other virtual
interfaces — and advertises it with mDNS (avahi-publish-service) as _waffle._tcp under the
session's display name only. Nothing listens before start() or after stop(). Joining still needs
the session's key (the short code the host reads out, or the link): the relay sees only ciphertext.

Browsing uses avahi-browse. Without avahi-utils, advertising and browsing say so; joining by
address still works.

Managed SSH tunnels (sshConnect / sshSend / sshClose) spawn system `ssh` directly (never via a
shell) with BatchMode=yes, ExitOnForwardFailure=yes and an ephemeral loopback port forward, then
bridge text and binary WebSocket frames to the page, terminating child processes on close/exit.
"""
import asyncio
import atexit
import base64
import collections
import hashlib
import inspect
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import weakref

HERE = Path(__file__).resolve().parent
for candidate in (HERE.parent.parent / "collab" / "relay", HERE.parent / "collab" / "relay"):
    if (candidate / "waffle_relay.py").is_file():
        sys.path.insert(0, str(candidate))
        break
import waffle_relay as R  # noqa: E402

SERVICE = "_waffle._tcp"
PORT = 48765          # the address people type: host:48765 (another free port if it is taken)
MAX_BROWSE_SESSIONS = 64
MAX_CIDR_ENTRIES = 256
MAX_SSH_SOCKETS = 8
MAX_SSH_MESSAGE = 4 << 20
MAX_SSH_QUEUED = 32 << 20
MAX_WS_FRAGMENTS = 1024

# Interfaces that are never "this computer's local network", whatever their address: containers and
# their bridges, VMs, VPNs and overlay networks. Loopback is always bound on its own (127.0.0.1).
VIRTUAL = ("lo", "docker", "br-", "veth", "virbr", "vnet", "tun", "tap", "wg", "tailscale", "zt", "vmnet", "vboxnet",
           "lxc", "lxd", "podman", "cni", "flannel", "cali", "kube", "vxlan", "gre", "ip6", "sit", "ppp", "dummy", "nordlynx", "ipsec")
SYS_NET = "/sys/class/net"

_LAN_V4 = (ipaddress.ip_network("10.0.0.0/8"), ipaddress.ip_network("172.16.0.0/12"), ipaddress.ip_network("192.168.0.0/16"))
_LAN_V6 = ipaddress.ip_network("fc00::/7")
TAILSCALE_V4 = ipaddress.ip_network("100.64.0.0/10")
TAILSCALE_V6 = ipaddress.ip_network("fd7a:115c:a1e0::/48")
_TAILSCALE_IF = re.compile(r"tailscale[0-9]+\Z")

# Linux PR_SET_PDEATHSIG: ask the kernel to SIGTERM child processes (avahi-publish-service, ssh)
# if our process dies unexpectedly (SIGKILL, OOM, crash). Resolve libc once in the parent before fork.
_PR_SET_PDEATHSIG = 1
_LIBC = None
if sys.platform.startswith("linux"):
    try:
        import ctypes
        _LIBC = ctypes.CDLL("libc.so.6", use_errno=True)
        _LIBC.prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]
        _LIBC.prctl.restype = ctypes.c_int
    except OSError:
        _LIBC = None

_ACTIVE_RELAYS = weakref.WeakSet()
_ACTIVE_SSH = weakref.WeakSet()
_ACTIVE_LOCK = threading.Lock()


def _make_pdeathsig(parent_pid):
    """Return a preexec_fn setting PR_SET_PDEATHSIG(SIGTERM) on Linux, or None elsewhere."""
    if _LIBC is None:
        return None

    def _preexec():
        _LIBC.prctl(_PR_SET_PDEATHSIG, signal.SIGTERM, 0, 0, 0)
        if os.getppid() != parent_pid:
            os.kill(os.getpid(), signal.SIGTERM)

    return _preexec


def _stop_process(proc, timeout=1.5):
    """Terminate a child process and reap it so no orphan or zombie remains."""
    if proc is None:
        return
    try:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=1.0)
                except subprocess.TimeoutExpired:
                    pass
        else:
            try:
                proc.wait(timeout=0.1)
            except subprocess.TimeoutExpired:
                pass
    except OSError:
        pass


def cleanup_all():
    """Stop every active LAN relay and SSH tunnel in this process (atexit / signal cleanup)."""
    with _ACTIVE_LOCK:
        relays = list(_ACTIVE_RELAYS)
        tunnels = list(_ACTIVE_SSH)
    for relay in relays:
        try:
            relay.stop()
        except Exception:
            pass
    for mgr in tunnels:
        try:
            mgr.close_all(permanent=True)
        except Exception:
            pass


atexit.register(cleanup_all)


def truncate_dnssd_label(name, max_bytes=63):
    """Normalize whitespace and truncate to <= max_bytes UTF-8 bytes without splitting a code point."""
    cleaned = " ".join(str(name or "").split())
    if not cleaned:
        return "Waffle session"
    encoded = cleaned.encode("utf-8")
    if len(encoded) <= max_bytes:
        return cleaned
    cut = max_bytes
    while cut > 0 and (encoded[cut] & 0xC0) == 0x80:
        cut -= 1
    result = encoded[:cut].decode("utf-8").strip()
    return result or "Waffle session"


def physical(link, sys_net=SYS_NET):
    """A physical Ethernet or Wi-Fi interface: an "ether" link whose name is not a known virtual kind and
    that has a device under /sys/class/net/<if>/device (virtual interfaces have none). Where there is no
    /sys/class/net at all (not Linux), the name and link type decide."""
    name = str(link.get("ifname") or "")
    if not name or "/" in name or name.startswith(VIRTUAL):
        return False
    flags = link.get("flags", [])
    if "LOOPBACK" in flags or "POINTOPOINT" in flags or "NO-CARRIER" in flags:
        return False
    if str(link.get("operstate") or "").upper() == "DOWN":
        return False
    if link.get("link_type", "ether") != "ether":
        return False
    if os.path.isdir(sys_net):
        return os.path.exists(os.path.join(sys_net, name, "device"))
    return True


def tailscale_address(ip):
    """True for Tailscale's CGNAT IPv4 (100.64.0.0/10) or Tailscale ULA IPv6 (fd7a:115c:a1e0::/48)."""
    if ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_unspecified:
        return False
    if ip.version == 4:
        return ip in TAILSCALE_V4
    return ip in TAILSCALE_V6


def is_tailscale_interface(link):
    """Strictly identify a Linux Tailscale tunnel interface (tailscale0 / tailscaleN) carrying
    100.64.0.0/10 and/or fd7a:115c:a1e0::/48. Never matches physical interfaces or other VPNs."""
    name = str(link.get("ifname") or "")
    if not _TAILSCALE_IF.match(name):
        return False
    flags = link.get("flags", [])
    if "LOOPBACK" in flags:
        return False
    if str(link.get("operstate") or "").upper() == "DOWN":
        return False
    for a in link.get("addr_info", []):
        try:
            ip = ipaddress.ip_address(a.get("local", ""))
        except ValueError:
            continue
        if tailscale_address(ip):
            return True
    return False


def tailscale_addresses(ip_json=None):
    """Strictly detected Tailscale addresses from tailscale0 (100.64.0.0/10 and/or fd7a:115c:a1e0::/48),
    IPv4 before IPv6."""
    if ip_json is None:
        try:
            ip_json = subprocess.run(["ip", "-j", "addr", "show", "up"], capture_output=True, text=True, timeout=3).stdout
        except (OSError, subprocess.SubprocessError):
            ip_json = ""
    found = []
    seen = set()
    try:
        for link in json.loads(ip_json or "[]"):
            if not isinstance(link, dict) or not is_tailscale_interface(link):
                continue
            for a in link.get("addr_info", []):
                try:
                    ip = ipaddress.ip_address(a.get("local", ""))
                except ValueError:
                    continue
                if tailscale_address(ip):
                    text = str(ip)
                    if text not in seen:
                        seen.add(text)
                        found.append(text)
    except (ValueError, AttributeError, TypeError):
        return []
    found.sort(key=lambda s: ":" in s)
    return found


def default_route_interfaces(route_json=None):
    """Interface names carrying a default route, best (lowest metric) first. route_json: `ip -j route
    show default` output, for tests."""
    if route_json is None:
        try:
            route_json = subprocess.run(["ip", "-j", "route", "show", "default"], capture_output=True, text=True, timeout=3).stdout
        except (OSError, subprocess.SubprocessError):
            route_json = ""
    try:
        routes = [r for r in json.loads(route_json or "[]") if isinstance(r, dict) and r.get("dev")]
    except ValueError:
        return []
    routes.sort(key=lambda r: r.get("metric", 0) if isinstance(r.get("metric", 0), int) else 0)
    return list(dict.fromkeys(r["dev"] for r in routes))


def lan_address(ip):
    if ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_unspecified:
        return False
    if ip.version == 4:
        return any(ip in net for net in _LAN_V4)
    return ip in _LAN_V6


def discover_networks(ip_json=None, route_json=None, sys_net=SYS_NET, include_tailscale=True):
    """Discover physical LAN addresses and (when include_tailscale=True) strictly detected Tailscale
    addresses. Returns:
      {
        "addresses": [...],                          # LAN (default-route first, v4 then v6), then Tailscale (v4 then v6)
        "primary": str | None,                       # default-route LAN address, or first Tailscale address if LAN empty
        "networks": [{"address": str, "kind": "lan"|"tailscale"}, ...]
      }
    """
    explicit_json = ip_json is not None
    if ip_json is None:
        try:
            ip_json = subprocess.run(["ip", "-j", "addr", "show", "up"], capture_output=True, text=True, timeout=3).stdout
        except (OSError, subprocess.SubprocessError):
            ip_json = ""
    found = {}
    ts_found = []
    ts_seen = set()
    try:
        links = json.loads(ip_json or "[]")
        if not isinstance(links, list):
            links = []
    except (ValueError, TypeError):
        links = []
    for link in links:
        if not isinstance(link, dict):
            continue
        if physical(link, sys_net):
            for a in link.get("addr_info", []):
                try:
                    ip = ipaddress.ip_address(a.get("local", ""))
                except ValueError:
                    continue
                if lan_address(ip):
                    found.setdefault(str(ip), link["ifname"])
        elif include_tailscale and is_tailscale_interface(link):
            for a in link.get("addr_info", []):
                try:
                    ip = ipaddress.ip_address(a.get("local", ""))
                except ValueError:
                    continue
                if tailscale_address(ip):
                    text = str(ip)
                    if text not in ts_seen:
                        ts_seen.add(text)
                        ts_found.append(text)
    if not found and not ip_json and not explicit_json and shutil.which("ip") is None:
        # No iproute2 installed: fall back to the default-route IPv4 address if RFC1918 private.
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.connect(("192.0.2.1", 9))
                ip = ipaddress.ip_address(s.getsockname()[0])
                if lan_address(ip):
                    found[str(ip)] = ""
        except OSError:
            pass
    routed = default_route_interfaces(route_json) if found and ip_json else []
    rank = {name: i for i, name in enumerate(routed)}
    lan_ordered = sorted(found, key=lambda ip: (rank.get(found[ip], len(rank)), ":" in ip))
    ts_ordered = sorted((ip for ip in ts_found if ip not in found), key=lambda ip: ":" in ip)
    ordered = lan_ordered + ts_ordered
    tagged = [{"address": ip, "kind": "lan"} for ip in lan_ordered] + [{"address": ip, "kind": "tailscale"} for ip in ts_ordered]
    if lan_ordered and (found[lan_ordered[0]] in rank or not ip_json):
        primary = lan_ordered[0]
    elif not lan_ordered and ts_ordered:
        primary = ts_ordered[0]
    else:
        primary = None
    return {"addresses": ordered, "primary": primary, "tailscale": ts_ordered, "networks": tagged}


def lan_addresses(ip_json=None, route_json=None, sys_net=SYS_NET, include_tailscale=False):
    """Private IPv4 and unique-local IPv6 addresses of this computer's physical Ethernet and Wi-Fi
    interfaces (never loopback, containers, VMs or VPNs; no link-local, public or CGNAT addresses),
    plus strictly detected tailscale0 addresses when include_tailscale=True."""
    return discover_networks(ip_json, route_json, sys_net, include_tailscale=include_tailscale)["addresses"]


def lan_networks(ip_json=None, route_json=None, sys_net=SYS_NET, include_tailscale=False):
    """{"addresses": ..., "primary": ...} (plus "networks": [{"address", "kind"}] when include_tailscale=True)."""
    info = discover_networks(ip_json, route_json, sys_net, include_tailscale=include_tailscale)
    if include_tailscale:
        return info
    return {"addresses": info["addresses"], "primary": info["primary"]}


def parse_cidrs(entries, label="CIDR list"):
    """Parse an optional list of IP/CIDR strings into ip_network objects."""
    if entries is None:
        return []
    if not isinstance(entries, (list, tuple)) or len(entries) > MAX_CIDR_ENTRIES:
        raise ValueError("Invalid %s." % label)
    nets = []
    for raw in entries:
        if not isinstance(raw, str):
            raise ValueError("Invalid entry in %s." % label)
        text = raw.strip()
        if not text or len(text) > 64:
            raise ValueError("Invalid entry in %s." % label)
        try:
            nets.append(ipaddress.ip_network(text, strict=False))
        except ValueError:
            raise ValueError("Invalid CIDR in %s: %s" % (label, text)) from None
    return nets


def cidr_allowed(addr, allow_nets, block_nets):
    """True when addr is permitted by block_nets (always wins) and allow_nets (loopback allowed unless blocked)."""
    if not allow_nets and not block_nets:
        return True
    try:
        ip = ipaddress.ip_address(addr)
    except ValueError:
        return False
    if ip.version == 6 and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    if any(ip in net for net in block_nets):
        return False
    if ip.is_loopback:
        return True
    if allow_nets:
        return any(ip in net for net in allow_nets)
    return True


def _unescape_avahi(raw):
    r"""Decode Avahi -p label escaping (decimal \DDD UTF-8 bytes and literal backslash escapes)."""
    out = bytearray()
    i, n = 0, len(raw)
    while i < n:
        ch = raw[i]
        if ch == "\\" and i + 1 < n:
            if i + 3 < n and raw[i + 1:i + 4].isascii() and raw[i + 1:i + 4].isdigit():
                val = int(raw[i + 1:i + 4])
                if 0 <= val <= 255:
                    out.append(val)
                    i += 4
                    continue
            out.extend(raw[i + 1].encode("utf-8"))
            i += 2
        else:
            out.extend(ch.encode("utf-8"))
            i += 1
    decoded = out.decode("utf-8", "replace")
    decoded = "".join(" " if ord(c) < 32 or ord(c) == 127 else c for c in decoded)
    return decoded[:64]


def parse_browse(text):
    """avahi-browse -rpt lines ("=;iface;IPv4;name;type;domain;host;address;port;txt") -> sessions."""
    sessions, seen = [], set()
    for count, line in enumerate(text.splitlines()):
        if count >= 2048 or len(sessions) >= MAX_BROWSE_SESSIONS * 4:
            break
        f = line.split(";")
        if len(f) < 9 or f[0] != "=" or f[4] != SERVICE:
            continue
        addr_raw = f[7]
        if not addr_raw or "%" in addr_raw:
            continue
        try:
            ip = ipaddress.ip_address(addr_raw)
            port = int(f[8])
        except ValueError:
            continue
        if not (1 <= port <= 65535):
            continue
        if not (lan_address(ip) or tailscale_address(ip)):
            continue
        name = _unescape_avahi(f[3])
        key = (name, str(ip), port)
        if key in seen:
            continue
        seen.add(key)
        sessions.append({"name": name, "address": str(ip), "port": port})
    sessions.sort(key=lambda s: (s["name"].lower(), ":" in s["address"]))
    return sessions[:MAX_BROWSE_SESSIONS]


def browse(timeout=4):
    tool = shutil.which("avahi-browse")
    if not tool:
        raise ValueError("Finding sessions on this network needs avahi (sudo apt install avahi-utils). You can still type the host's address.")
    try:
        res = subprocess.run([tool, "-rpt", SERVICE], capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired as e:
        out = e.stdout.decode("utf-8", "replace") if isinstance(e.stdout, bytes) else (e.stdout or "")
        return {"sessions": parse_browse(out)}
    except OSError as e:
        raise ValueError("Could not search this network: %s" % e) from None
    if res.returncode != 0:
        lines = [ln.strip() for ln in (res.stderr or "").splitlines() if ln.strip()]
        detail = lines[-1] if lines else ("avahi-browse exited with status %d" % res.returncode)
        raise ValueError("Could not search this network (%s). You can still type the host's address." % detail)
    return {"sessions": parse_browse(res.stdout or "")}


def _relay_accepts_cidrs():
    try:
        params = inspect.signature(R.Relay.__init__).parameters
        return "allow_cidrs" in params and "block_cidrs" in params
    except (TypeError, ValueError):
        return False


class LanRelay:
    """One shared session at a time. start() -> {"port", "addresses", "primary", "advertised", "name", "networks"}."""

    def __init__(self, addresses=None, advertise=True):
        self.addresses, self.advertise = addresses, advertise
        self._lock = threading.Lock()
        self.loop = self.thread = self.server = self.relay = self.avahi = None
        self.servers = []
        self.task = None
        with _ACTIVE_LOCK:
            _ACTIVE_RELAYS.add(self)

    @property
    def running(self):
        with self._lock:
            return self.server is not None

    def start(self, room, salt, name, port=PORT, *, include_tailscale=True, allow_cidrs=None, block_cidrs=None, host=None):
        if not (isinstance(room, str) and R.HEX64.match(room)):
            raise ValueError("Not a session id.")
        if not (isinstance(salt, str) and 16 <= len(salt) <= 64):
            raise ValueError("Not a session salt.")
        if type(port) is not int or not (0 <= port <= 65535):
            raise ValueError("Not a valid port.")
        allow_nets = parse_cidrs(allow_cidrs, "allowCidrs")
        block_nets = parse_cidrs(block_cidrs, "blockCidrs")
        allow_strs = [str(n) for n in allow_nets]
        block_strs = [str(n) for n in block_nets]
        name = truncate_dnssd_label(name)
        initial_host = host if isinstance(host, str) and len(host) <= 80 else None

        with self._lock:
            self._stop_locked()
            if self.addresses is not None:
                addresses = list(self.addresses)
                kinds = {a: ("tailscale" if tailscale_address(ipaddress.ip_address(a)) else "lan") for a in addresses}
                primary = None
            else:
                info = discover_networks(include_tailscale=bool(include_tailscale))
                addresses = info["addresses"]
                kinds = {row["address"]: row["kind"] for row in info["networks"]}
                primary = info["primary"]
            if self.addresses is None and not addresses:
                raise ValueError("This computer is not on a local network (no Wi-Fi, Ethernet or Tailscale address).")

            lan_meta = {"room": room, "salt": salt, "name": name, "host": initial_host}
            relay_kwargs = {"quiet": True, "lan": lan_meta}
            use_relay_cidr = _relay_accepts_cidrs()
            if use_relay_cidr:
                relay_kwargs["allow_cidrs"] = allow_strs
                relay_kwargs["block_cidrs"] = block_strs
            self.relay = R.Relay(**relay_kwargs)

            async def client_cb(reader, writer):
                if not use_relay_cidr and (allow_nets or block_nets):
                    peer = writer.get_extra_info("peername")
                    peer_addr = peer[0] if isinstance(peer, tuple) and peer else ""
                    if not cidr_allowed(peer_addr, allow_nets, block_nets):
                        writer.close()
                        return
                await self.relay.serve(reader, writer)

            self.loop = asyncio.new_event_loop()
            ready, failure = threading.Event(), []
            bound_addresses = []

            async def bind_all(target_port):
                hosts = ["127.0.0.1", *addresses]
                try:
                    srv = await asyncio.start_server(client_cb, hosts, target_port, limit=64 * 1024)
                    return [srv], list(addresses)
                except OSError:
                    if not addresses:
                        raise
                # Secondary interface may be stale: bind loopback + each reachable address on target_port.
                created = []
                ok_addrs = []
                try:
                    lo_srv = await asyncio.start_server(client_cb, "127.0.0.1", target_port, limit=64 * 1024)
                    created.append(lo_srv)
                    actual_port = lo_srv.sockets[0].getsockname()[1]
                    last_err = None
                    for addr in addresses:
                        try:
                            s = await asyncio.start_server(client_cb, addr, actual_port, limit=64 * 1024)
                            created.append(s)
                            ok_addrs.append(addr)
                        except OSError as e:
                            last_err = e
                    if self.addresses is None and not ok_addrs:
                        raise last_err or OSError("no network interface could be bound")
                    return created, ok_addrs
                except BaseException:
                    for s in created:
                        s.close()
                    raise

            async def serve():
                attempts = ([port] if port else []) + [0, 0, 0, 0]
                for p in attempts:
                    try:
                        if p == 0:   # one free port for every address
                            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
                                probe.bind(("127.0.0.1", 0))
                                p = probe.getsockname()[1]
                        srvs, ok_addrs = await bind_all(p)
                        self.servers = srvs
                        self.server = srvs[0]
                        bound_addresses[:] = ok_addrs
                        break
                    except OSError as e:
                        failure[:] = [e]
                ready.set()
                if self.servers:
                    sweeper = asyncio.ensure_future(self.relay.sweep())
                    try:
                        await asyncio.gather(*(s.serve_forever() for s in self.servers))
                    except asyncio.CancelledError:
                        pass
                    finally:
                        sweeper.cancel()
                        for s in self.servers:
                            s.close()

            def run():
                asyncio.set_event_loop(self.loop)
                self.task = self.loop.create_task(serve())
                try:
                    self.loop.run_until_complete(self.task)
                except asyncio.CancelledError:
                    pass
                finally:
                    # Connections still open end with the listener.
                    rest = asyncio.all_tasks(self.loop)
                    for t in rest:
                        t.cancel()
                    self.loop.run_until_complete(asyncio.gather(*rest, return_exceptions=True))
                    self.loop.close()

            self.thread = threading.Thread(target=run, name="atrium-lan-relay", daemon=True)
            self.thread.start()
            ready.wait(5)
            if not self.server:
                self._stop_locked()
                raise ValueError("Could not listen on the local network: %s" % (failure[0] if failure else "timed out"))
            bound = self.server.sockets[0].getsockname()[1]
            if primary is not None and primary not in bound_addresses:
                primary = bound_addresses[0] if bound_addresses else None
            advertised = False
            if self.advertise:
                tool = shutil.which("avahi-publish-service")
                if tool:
                    # The session's display name and port only (avahi publishes it under this computer's
                    # existing local host name). "--" prevents leading "-" names being parsed as flags.
                    argv = [tool, "-s", "--", name, SERVICE, str(bound), "v=2"]
                    try:
                        proc = subprocess.Popen(
                            argv,
                            stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            preexec_fn=_make_pdeathsig(os.getpid()),
                            close_fds=True,
                        )
                        try:
                            proc.wait(timeout=0.15)
                            # Exited immediately (e.g. avahi-daemon not running): already reaped.
                            self.avahi = None
                            advertised = False
                        except subprocess.TimeoutExpired:
                            if proc.poll() is None:
                                self.avahi = proc
                                advertised = True
                            else:
                                self.avahi = None
                                advertised = False
                    except OSError:
                        self.avahi = None
                        advertised = False
            reply = {
                "port": bound,
                "addresses": bound_addresses,
                "primary": primary,
                "advertised": advertised,
                "name": name,
            }
            if bound_addresses:
                reply["networks"] = [{"address": a, "kind": kinds.get(a, "lan")} for a in bound_addresses]
                bound_ts = [a for a in bound_addresses if kinds.get(a) == "tailscale"]
                if bound_ts:
                    reply["tailscale"] = bound_ts
            return reply

    def set_host(self, host):
        with self._lock:
            if self.relay and isinstance(host, str) and len(host) <= 80:
                self.relay.lan["host"] = host
            return {"ok": self.server is not None}

    def _stop_locked(self):
        if self.avahi is not None:
            _stop_process(self.avahi, timeout=2.0)
            self.avahi = None
        if self.loop and (self.servers or self.server):
            servers = list(self.servers) or ([self.server] if self.server else [])
            task = self.task
            relay = self.relay

            def shut():
                for srv in servers:
                    srv.close()
                if relay:
                    for peer_room in list(relay.rooms.values()):
                        for peer in list(peer_room["peers"].values()):
                            peer.abort(1001)
                if task:
                    task.cancel()

            try:
                self.loop.call_soon_threadsafe(shut)
            except RuntimeError:
                pass
            if self.thread and self.thread is not threading.current_thread():
                self.thread.join(5)
        self.loop = self.thread = self.server = self.relay = self.task = None
        self.servers = []

    def stop(self):
        with self._lock:
            self._stop_locked()
            return {"stopped": True}


# ---- Managed SSH Tunnel (sshConnect / sshSend / sshClose) --------------------------------------

_SSH_USER_RE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._-]{0,63}\Z")
_SSH_HOST_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,252}\Z")
_SSH_FORBIDDEN = set(" \t\r\n'\"` ;|&$<>\\*?{}~%!#,=")


def _validate_port(value, label):
    if type(value) is not int or not (1 <= value <= 65535):
        raise ValueError("Invalid %s." % label)
    return value


def parse_ssh_target(target, remote_port=None, ssh_port=None):
    """Strictly parse and validate an SSH tunnel target.

    Accepts:
      - "ssh://[user@]host[:sshPort][/remotePort]"
      - "[user@]host[:sshPort]" (including bracketed "[ipv6]" or bare IPv6)
    Returns (ssh_dest, ssh_port_or_None, remote_port).
    Rejects leading '-', whitespace, quotes, control chars, or shell/SSH metacharacters.
    """
    if not isinstance(target, str) or not target or len(target) > 255:
        raise ValueError("Enter an SSH host (for example, ssh://host or user@host).")
    if any(ord(c) < 32 or ord(c) == 127 or c in _SSH_FORBIDDEN for c in target):
        raise ValueError("The SSH target contains unsupported characters.")

    raw = target
    has_scheme = False
    if raw.lower().startswith("ssh://"):
        has_scheme = True
        raw = raw[6:]
    elif "://" in raw:
        raise ValueError("Only ssh:// targets are supported for SSH tunnels.")

    parsed_remote_port = None
    if "/" in raw:
        if not has_scheme:
            raise ValueError("Invalid SSH target.")
        head, tail = raw.split("/", 1)
        if "/" in tail:
            raise ValueError("Invalid SSH target path.")
        if tail:
            if not (tail.isascii() and tail.isdigit()):
                raise ValueError("Invalid remote port in SSH target.")
            parsed_remote_port = _validate_port(int(tail), "remote port")
        raw = head

    if not raw or raw.startswith("-"):
        raise ValueError("Invalid SSH host.")

    user = None
    if "@" in raw:
        parts = raw.split("@")
        if len(parts) != 2:
            raise ValueError("Invalid SSH user@host target.")
        user, host_part = parts
        if not _SSH_USER_RE.match(user):
            raise ValueError("Invalid SSH username.")
    else:
        host_part = raw

    if not host_part or host_part.startswith("-"):
        raise ValueError("Invalid SSH hostname.")

    parsed_ssh_port = None
    if host_part.startswith("["):
        end = host_part.find("]")
        if end < 2:
            raise ValueError("Invalid IPv6 SSH host.")
        ipv6_text = host_part[1:end]
        rest = host_part[end + 1:]
        try:
            ip = ipaddress.IPv6Address(ipv6_text)
        except ValueError:
            raise ValueError("Invalid IPv6 SSH host.") from None
        host = str(ip)
        if rest:
            if not rest.startswith(":") or not (rest[1:].isascii() and rest[1:].isdigit()):
                raise ValueError("Invalid SSH port.")
            parsed_ssh_port = _validate_port(int(rest[1:]), "SSH port")
    elif host_part.count(":") >= 2:
        # Bare IPv6 address (e.g. from bridge.js parseSshUrl {target: "user@fd7a:115c:a1e0::1", sshPort: 2222}).
        try:
            ip = ipaddress.IPv6Address(host_part)
        except ValueError:
            raise ValueError("Invalid IPv6 SSH host.") from None
        host = str(ip)
    else:
        if ":" in host_part:
            h, p = host_part.split(":", 1)
            if not (p.isascii() and p.isdigit()):
                raise ValueError("Invalid SSH port.")
            parsed_ssh_port = _validate_port(int(p), "SSH port")
            host = h
        else:
            host = host_part
        if not _SSH_HOST_RE.match(host) or ".." in host or host.endswith("."):
            raise ValueError("Invalid SSH hostname.")

    final_ssh_port = _validate_port(ssh_port, "SSH port") if ssh_port is not None else parsed_ssh_port
    if remote_port is not None:
        final_remote_port = _validate_port(remote_port, "remote port")
    elif parsed_remote_port is not None:
        final_remote_port = parsed_remote_port
    else:
        final_remote_port = PORT

    ssh_dest = ("%s@%s" % (user, host)) if user else host
    if ssh_dest.startswith("-"):
        raise ValueError("Invalid SSH target.")
    return ssh_dest, final_ssh_port, final_remote_port


def build_ssh_argv(ssh_bin, ssh_dest, local_port, remote_port, ssh_port=None):
    """Build the direct argv list for OpenSSH local port forwarding (never shell=True)."""
    if not isinstance(ssh_bin, str) or not ssh_bin:
        raise ValueError("SSH client (ssh) is not installed on this computer.")
    if not isinstance(ssh_dest, str) or not ssh_dest or ssh_dest.startswith("-"):
        raise ValueError("Invalid SSH target.")
    _validate_port(local_port, "local port")
    _validate_port(remote_port, "remote port")
    argv = [
        ssh_bin,
        "-N",
        "-T",
        "-o", "BatchMode=yes",
        "-o", "ExitOnForwardFailure=yes",
        "-o", "ConnectTimeout=8",
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3",
    ]
    if ssh_port is not None:
        _validate_port(ssh_port, "SSH port")
        argv.extend(["-p", str(ssh_port)])
    argv.extend([
        "-L", "127.0.0.1:%d:127.0.0.1:%d" % (local_port, remote_port),
        "--",
        ssh_dest,
    ])
    return argv


def _client_ws_frame(opcode, payload):
    """Encode a masked RFC 6455 client-to-server WebSocket frame."""
    n = len(payload)
    mask = os.urandom(4)
    if n < 126:
        head = bytes((0x80 | opcode, 0x80 | n))
    elif n < 65536:
        head = struct.pack("!BBH", 0x80 | opcode, 0x80 | 126, n)
    else:
        head = struct.pack("!BBQ", 0x80 | opcode, 0x80 | 127, n)
    return head + mask + R.unmask(payload, mask)


def _format_ssh_error(stderr_bytes, returncode):
    text = stderr_bytes.decode("utf-8", "replace") if isinstance(stderr_bytes, (bytes, bytearray)) else str(stderr_bytes or "")
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if lines:
        return lines[-1][:240]
    return "ssh exited with status %d" % returncode


class _SshConn:
    __slots__ = ("id", "proc", "reader", "writer", "out", "queued", "wake", "closed",
                 "read_task", "write_task", "stderr_fd", "stderr_buf")

    def __init__(self, sock_id, proc, reader, writer, stderr_fd, stderr_buf):
        self.id = sock_id
        self.proc = proc
        self.reader = reader
        self.writer = writer
        self.out = collections.deque()
        self.queued = 0
        self.wake = asyncio.Event()
        self.closed = False
        self.read_task = None
        self.write_task = None
        self.stderr_fd = stderr_fd
        self.stderr_buf = stderr_buf


class SshTunnels:
    """Managed OpenSSH local-forward WebSocket connections for the Linux host bridge."""

    def __init__(self, on_event, ssh_bin=None):
        self.on_event = on_event
        self._ssh_bin = ssh_bin
        self._lock = threading.Lock()
        self._open = {}
        self._pending = 0
        self._next_id = 0
        self._loop = None
        self._thread = None
        self._closed = False
        with _ACTIVE_LOCK:
            _ACTIVE_SSH.add(self)

    @property
    def count(self):
        with self._lock:
            return len(self._open)

    def _ensure_loop(self):
        with self._lock:
            if self._closed:
                raise ValueError("SSH tunnel manager is closed.")
            if self._loop is not None and self._thread is not None and self._thread.is_alive():
                return self._loop
            loop = asyncio.new_event_loop()
            started = threading.Event()

            def run():
                asyncio.set_event_loop(loop)
                started.set()
                try:
                    loop.run_forever()
                finally:
                    rest = asyncio.all_tasks(loop)
                    for t in rest:
                        t.cancel()
                    if rest:
                        loop.run_until_complete(asyncio.gather(*rest, return_exceptions=True))
                    loop.close()

            thread = threading.Thread(target=run, name="waffle-ssh-tunnels", daemon=True)
            thread.start()
            started.wait(5)
            self._loop = loop
            self._thread = thread
            return loop

    def _emit(self, sock_id, event, **extra):
        if self.on_event is None:
            return
        msg = {"type": "sshSocket", "socket": sock_id, "event": event}
        msg.update(extra)
        try:
            self.on_event(msg)
        except Exception:
            pass

    @staticmethod
    def _pick_local_port():
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(("127.0.0.1", 0))
            return probe.getsockname()[1]

    @staticmethod
    async def _ws_handshake(local_port, timeout):
        reader, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", local_port), timeout=timeout)
        sock = writer.get_extra_info("socket")
        if sock is not None:
            try:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        want_accept = base64.b64encode(hashlib.sha1(key.encode("ascii") + R.GUID).digest()).decode("ascii")
        req = (
            "GET / HTTP/1.1\r\n"
            "Host: 127.0.0.1:%d\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Key: %s\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n" % (local_port, key)
        ).encode("ascii")
        try:
            writer.write(req)
            await asyncio.wait_for(writer.drain(), timeout=timeout)
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=timeout)
        except BaseException:
            writer.close()
            raise
        lines = head.decode("latin-1", "replace").split("\r\n")
        if not lines or not lines[0].startswith("HTTP/1.1 101"):
            writer.close()
            raise ConnectionError("Non-WebSocket response from remote endpoint.")
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        if headers.get("sec-websocket-accept") != want_accept:
            writer.close()
            raise ConnectionError("Invalid WebSocket handshake from remote endpoint.")
        return reader, writer

    def _attach_stderr_drain(self, loop, proc, buf):
        if proc.stderr is None:
            return None
        fd = proc.stderr.fileno()
        try:
            os.set_blocking(fd, False)
        except OSError:
            return None

        def on_read():
            try:
                chunk = os.read(fd, 4096)
            except BlockingIOError:
                return
            except OSError:
                chunk = b""
            if not chunk:
                try:
                    loop.remove_reader(fd)
                except Exception:
                    pass
                try:
                    proc.stderr.close()
                except OSError:
                    pass
                return
            if len(buf) < 4096:
                buf.extend(chunk[:4096 - len(buf)])

        loop.call_soon_threadsafe(loop.add_reader, fd, on_read)
        return fd

    def connect(self, target, remote_port=None, ssh_port=None, timeout=12.0):
        """Open a managed SSH tunnel + WebSocket connection. Returns the socket id."""
        ssh_dest, parsed_ssh_port, final_remote_port = parse_ssh_target(target, remote_port=remote_port, ssh_port=ssh_port)
        ssh_bin = self._ssh_bin or shutil.which("ssh")
        if not ssh_bin:
            raise ValueError("SSH client (ssh) is not installed on this computer.")

        with self._lock:
            if self._closed:
                raise ValueError("Connection cancelled.")
            if len(self._open) + self._pending >= MAX_SSH_SOCKETS:
                raise ValueError("Too many SSH tunnel connections are open.")
            self._pending += 1

        try:
            loop = self._ensure_loop()
            return self._connect_reserved(loop, ssh_bin, ssh_dest, parsed_ssh_port, final_remote_port, timeout)
        finally:
            with self._lock:
                self._pending = max(0, self._pending - 1)

    def _connect_reserved(self, loop, ssh_bin, ssh_dest, ssh_port, remote_port, timeout):
        last_error = None
        for attempt in range(2):
            local_port = self._pick_local_port()
            argv = build_ssh_argv(ssh_bin, ssh_dest, local_port, remote_port, ssh_port=ssh_port)
            try:
                proc = subprocess.Popen(
                    argv,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                    preexec_fn=_make_pdeathsig(os.getpid()),
                    close_fds=True,
                )
            except OSError as e:
                raise ValueError("Could not start ssh: %s" % e) from None

            stderr_buf = bytearray()
            stderr_fd = self._attach_stderr_drain(loop, proc, stderr_buf)
            deadline = time.monotonic() + float(timeout)
            reader = writer = None
            retry_bind = False

            try:
                while True:
                    with self._lock:
                        if self._closed:
                            raise ValueError("Connection cancelled.")
                    rc = proc.poll()
                    if rc is not None:
                        time.sleep(0.05)  # allow stderr reader to flush final bytes
                        detail = _format_ssh_error(stderr_buf, rc)
                        if attempt == 0 and "address already in use" in detail.lower():
                            retry_bind = True
                            break
                        raise ValueError("SSH tunnel to %s failed: %s" % (ssh_dest, detail))
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise ValueError("Timed out connecting to %s over SSH." % ssh_dest)
                    fut = asyncio.run_coroutine_threadsafe(self._ws_handshake(local_port, min(2.0, remaining)), loop)
                    try:
                        reader, writer = fut.result(timeout=min(2.5, remaining + 0.5))
                        break
                    except ConnectionRefusedError:
                        # Local forward not bound yet while ssh is still authenticating.
                        time.sleep(0.06)
                        continue
                    except (asyncio.TimeoutError, TimeoutError):
                        continue
                    except (asyncio.IncompleteReadError, ConnectionError, OSError):
                        # Local forward accepted, then dropped: check whether ssh died or remote refused.
                        time.sleep(0.05)
                        rc = proc.poll()
                        if rc is not None:
                            detail = _format_ssh_error(stderr_buf, rc)
                            raise ValueError("SSH tunnel to %s failed: %s" % (ssh_dest, detail)) from None
                        raise ValueError("SSH connected to %s, but no Waffle session answered on port %d." % (ssh_dest, remote_port)) from None
            except BaseException as exc:
                self._detach_stderr(loop, stderr_fd, proc)
                _stop_process(proc, timeout=1.0)
                if not retry_bind:
                    raise
                last_error = exc
                continue

            if retry_bind:
                self._detach_stderr(loop, stderr_fd, proc)
                _stop_process(proc, timeout=1.0)
                continue

            with self._lock:
                if self._closed:
                    self._detach_stderr(loop, stderr_fd, proc)
                    if writer is not None:
                        loop.call_soon_threadsafe(writer.close)
                    _stop_process(proc, timeout=1.0)
                    raise ValueError("Connection cancelled.")
                self._next_id += 1
                sock_id = self._next_id
                self._open[sock_id] = _SshConn(sock_id, proc, reader, writer, stderr_fd, stderr_buf)
                return sock_id
        raise last_error or ValueError("Could not allocate local port for SSH tunnel.")

    @staticmethod
    def _detach_stderr(loop, stderr_fd, proc):
        if stderr_fd is not None and loop is not None and not loop.is_closed():
            try:
                loop.call_soon_threadsafe(loop.remove_reader, stderr_fd)
            except RuntimeError:
                pass
        if proc is not None and proc.stderr is not None:
            try:
                proc.stderr.close()
            except OSError:
                pass

    def start_io(self, sock_id):
        """Start pumping WebSocket read/write tasks for a connected socket after the page has its id."""
        with self._lock:
            conn = self._open.get(sock_id)
            loop = self._loop
            if conn is None or conn.closed or loop is None or loop.is_closed():
                return False

        def begin():
            if conn.closed:
                return
            self._emit(sock_id, "open")
            conn.read_task = loop.create_task(self._read_loop(conn))
            conn.write_task = loop.create_task(self._write_loop(conn))

        try:
            loop.call_soon_threadsafe(begin)
            return True
        except RuntimeError:
            self.close(sock_id, tell=True)
            return False

    def send(self, sock_id, data, binary=False):
        """Queue a text or binary (base64-encoded) WebSocket frame on sock_id."""
        if type(sock_id) is not int or not isinstance(data, str):
            return False
        if binary:
            try:
                payload = base64.b64decode(data, validate=True)
            except (ValueError, TypeError):
                return False
            opcode = 0x2
            credit = len(payload)
        else:
            payload = data.encode("utf-8")
            opcode = 0x1
            credit = len(data)
        if len(payload) > MAX_SSH_MESSAGE:
            self.close(sock_id, tell=True)
            return False
        over = False
        with self._lock:
            conn = self._open.get(sock_id)
            loop = self._loop
            if conn is None or conn.closed or loop is None or loop.is_closed():
                return False
            if conn.queued + len(payload) > MAX_SSH_QUEUED:
                over = True
            else:
                conn.out.append((opcode, payload, credit))
                conn.queued += len(payload)
        if over:
            self.close(sock_id, tell=True)
            return False
        try:
            loop.call_soon_threadsafe(conn.wake.set)
        except RuntimeError:
            return False
        return True

    def _queue_control(self, conn, opcode, payload):
        with self._lock:
            if conn.closed:
                return
            conn.out.append((opcode, payload, 0))
        conn.wake.set()

    async def _read_loop(self, conn):
        reader = conn.reader
        try:
            while not conn.closed:
                parts, size, opcode, frags = [], 0, None, 0
                while True:
                    head = await reader.readexactly(2)
                    fin, op, masked, length = head[0] & 0x80, head[0] & 0x0F, head[1] & 0x80, head[1] & 0x7F
                    if (head[0] & 0x70) or masked:
                        return
                    if op >= 0x8 and (not fin or length > 125):
                        return
                    if length == 126:
                        length = struct.unpack("!H", await reader.readexactly(2))[0]
                    elif length == 127:
                        length = struct.unpack("!Q", await reader.readexactly(8))[0]
                    if length > MAX_SSH_MESSAGE or size + length > MAX_SSH_MESSAGE:
                        return
                    payload = await reader.readexactly(length) if length else b""
                    if op == 0x8:
                        return
                    if op == 0x9:
                        self._queue_control(conn, 0xA, payload)
                        continue
                    if op == 0xA:
                        continue
                    if op in (0x1, 0x2):
                        if opcode is not None:
                            return
                        opcode = op
                    elif op != 0x0 or opcode is None:
                        return
                    frags += 1
                    if frags > MAX_WS_FRAGMENTS:
                        return
                    parts.append(payload)
                    size += length
                    if fin:
                        raw = parts[0] if len(parts) == 1 else b"".join(parts)
                        if opcode == 0x1:
                            try:
                                text = raw.decode("utf-8")
                            except UnicodeDecodeError:
                                return
                            self._emit(conn.id, "message", data=text)
                        else:
                            b64 = base64.b64encode(raw).decode("ascii")
                            self._emit(conn.id, "message", data=b64, binary=True)
                        break
        except (asyncio.IncompleteReadError, ConnectionError, OSError, asyncio.CancelledError):
            pass
        finally:
            self.close(conn.id, tell=True, from_loop=True)

    async def _write_loop(self, conn):
        writer = conn.writer
        try:
            while not conn.closed:
                await conn.wake.wait()
                conn.wake.clear()
                while True:
                    with self._lock:
                        if conn.closed or not conn.out:
                            break
                        opcode, payload, credit = conn.out.popleft()
                        conn.queued = max(0, conn.queued - len(payload))
                    writer.write(_client_ws_frame(opcode, payload))
                    await writer.drain()
                    if credit > 0:
                        self._emit(conn.id, "drain", bytes=credit)
        except (ConnectionError, OSError, RuntimeError, asyncio.CancelledError):
            pass
        finally:
            self.close(conn.id, tell=True, from_loop=True)

    def close(self, sock_id, tell=True, from_loop=False):
        """Close one SSH tunnel socket and terminate its ssh subprocess."""
        if type(sock_id) is not int:
            return
        with self._lock:
            conn = self._open.pop(sock_id, None)
            loop = self._loop
            if conn is None or conn.closed:
                return
            conn.closed = True
            conn.out.clear()
            conn.queued = 0

        def cancel_io():
            if conn.stderr_fd is not None:
                try:
                    loop.remove_reader(conn.stderr_fd)
                except Exception:
                    pass
            for t in (conn.read_task, conn.write_task):
                if t is not None and not t.done():
                    t.cancel()
            try:
                conn.writer.close()
            except Exception:
                pass

        if loop is not None and not loop.is_closed():
            if from_loop:
                cancel_io()
            else:
                try:
                    loop.call_soon_threadsafe(cancel_io)
                except RuntimeError:
                    pass
        if conn.proc.stderr is not None:
            try:
                conn.proc.stderr.close()
            except OSError:
                pass
        if from_loop:
            threading.Thread(target=_stop_process, args=(conn.proc, 1.0), daemon=True).start()
        else:
            _stop_process(conn.proc, timeout=1.0)
        if tell:
            self._emit(sock_id, "close")

    def close_all(self, permanent=False):
        """Close every open SSH tunnel (page reload, crash, window close, or exit)."""
        with self._lock:
            if permanent:
                self._closed = True
            ids = list(self._open.keys())
            loop = self._loop if permanent else None
            thread = self._thread if permanent else None
            if permanent:
                self._loop = None
                self._thread = None
        for sock_id in ids:
            self.close(sock_id, tell=False)
        if loop is not None and not loop.is_closed():
            try:
                loop.call_soon_threadsafe(loop.stop)
            except RuntimeError:
                pass
            if thread is not None and thread is not threading.current_thread():
                thread.join(3)


def handle(lan, action, request, ssh=None):
    """The bridge actions (native/bridge.js): lanStart, lanHost, lanStop, lanBrowse,
    and (when ssh is provided) sshConnect, sshSend, sshClose."""
    if action == "lanStart":
        include_ts = request.get("includeTailscale", True)
        if not isinstance(include_ts, bool):
            include_ts = bool(include_ts)
        allow_cidrs = request.get("allowCidrs") if "allowCidrs" in request else request.get("allow_cidrs")
        block_cidrs = request.get("blockCidrs") if "blockCidrs" in request else request.get("block_cidrs")
        return lan.start(
            request.get("room"),
            request.get("salt"),
            request.get("name"),
            include_tailscale=include_ts,
            allow_cidrs=allow_cidrs,
            block_cidrs=block_cidrs,
            host=request.get("host"),
        )
    if action == "lanHost":
        return lan.set_host(request.get("host"))
    if action == "lanStop":
        return lan.stop()
    if action == "lanBrowse":
        return browse()
    if ssh is not None:
        if action == "sshConnect":
            target = request.get("target") if "target" in request else request.get("url")
            sock_id = ssh.connect(target, remote_port=request.get("remotePort"), ssh_port=request.get("sshPort"))
            return {"socket": sock_id}
        if action == "sshSend":
            ok = ssh.send(request.get("socket"), request.get("data"), binary=bool(request.get("binary")))
            return {"ok": ok}
        if action == "sshClose":
            ssh.close(request.get("socket"), tell=False)
            return {"closed": True}
    raise ValueError("unknown action")
