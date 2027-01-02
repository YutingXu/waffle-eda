"""Same-network and Tailscale live sessions for the Linux app (docs/collaboration.md).

While a host shares a session as "Visible on this network", this runs the Waffle relay
(collab/relay/waffle_relay.py, lan mode: one room, an info message with the session's public facts)
on the private addresses of the computer's physical Ethernet and Wi-Fi interfaces, optionally on
a strictly detected Tailscale interface (tailscale0 with 100.64.0.0/10 and/or fd7a:115c:a1e0::/48),
and on loopback — never on containers, VMs, generic VPNs, non-Tailscale CGNAT or other virtual
interfaces — and advertises it with mDNS (avahi-publish-service) as _waffle._tcp under the
session's display name only. Nothing listens before start() or after stop(). Joining still needs
the session's key (the short code the host reads out, or the link): the relay sees only ciphertext.

Browsing uses avahi-browse. Without avahi-utils, advertising and browsing say so; joining by
address still works. Managed SSH tunnels live in native/linux/ssh_tunnel.py.
"""
import asyncio
import atexit
import errno
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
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
_STALE_BIND_ERRNOS = frozenset((errno.EADDRNOTAVAIL, errno.ENETDOWN, errno.ENODEV))

_ACTIVE_RELAYS = weakref.WeakSet()
_ACTIVE_LOCK = threading.Lock()


def _pick_local_port():
    """Allocate a free ephemeral loopback TCP port on 127.0.0.1."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _signal_process(proc, sig):
    """Signal a process's session/group (started with start_new_session), falling back to proc."""
    pid = getattr(proc, "pid", None)
    if pid:
        try:
            os.killpg(pid, sig)
            return
        except (ProcessLookupError, PermissionError, OSError):
            pass
    try:
        proc.kill() if sig == signal.SIGKILL else proc.terminate()
    except (ProcessLookupError, OSError):
        pass


def _stop_process(proc, timeout=1.5):
    """Terminate a child process group and reap it so no orphan or zombie remains."""
    if proc is None:
        return
    try:
        if proc.poll() is None:
            _signal_process(proc, signal.SIGTERM)
            try:
                proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                _signal_process(proc, signal.SIGKILL)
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
    """Stop every active LAN relay (and any loaded SSH tunnels) on process exit/signal."""
    with _ACTIVE_LOCK:
        relays = list(_ACTIVE_RELAYS)
    for relay in relays:
        try:
            relay.stop()
        except Exception:
            pass
    ssh_mod = sys.modules.get("ssh_tunnel")
    if ssh_mod is not None:
        try:
            ssh_mod.cleanup_all()
        except Exception:
            pass


atexit.register(cleanup_all)


def truncate_dnssd_label(name, max_bytes=63):
    """Strip control characters, normalize whitespace, and truncate to <= max_bytes UTF-8 bytes."""
    cleaned = " ".join("".join(" " if ord(c) < 32 or ord(c) == 127 else c for c in str(name or "")).split())
    if not cleaned:
        return "Waffle session"
    encoded = cleaned.encode("utf-8")
    if len(encoded) <= max_bytes:
        return cleaned
    cut = max_bytes
    while cut > 0 and (encoded[cut] & 0xC0) == 0x80:
        cut -= 1
    return encoded[:cut].decode("utf-8").strip() or "Waffle session"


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
    if str(link.get("operstate") or "").upper() == "DOWN" or link.get("link_type", "ether") != "ether":
        return False
    return os.path.exists(os.path.join(sys_net, name, "device")) if os.path.isdir(sys_net) else True


def tailscale_address(ip):
    """True for Tailscale's CGNAT IPv4 (100.64.0.0/10) or Tailscale ULA IPv6 (fd7a:115c:a1e0::/48)."""
    if ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_unspecified:
        return False
    return (ip in TAILSCALE_V4) if ip.version == 4 else (ip in TAILSCALE_V6)


def _link_tailscale_addrs(link):
    """Extract Tailscale IP strings from a strictly matched Linux tailscaleN interface in one pass."""
    name = str(link.get("ifname") or "")
    if not _TAILSCALE_IF.match(name) or "LOOPBACK" in link.get("flags", []) or str(link.get("operstate") or "").upper() == "DOWN":
        return []
    out = []
    for a in link.get("addr_info", []):
        try:
            ip = ipaddress.ip_address(a.get("local", ""))
        except ValueError:
            continue
        if tailscale_address(ip):
            out.append(str(ip))
    return out


def is_tailscale_interface(link):
    """Strictly identify a Linux Tailscale tunnel interface (tailscale0 / tailscaleN) carrying
    100.64.0.0/10 and/or fd7a:115c:a1e0::/48. Never matches physical interfaces or other VPNs."""
    return bool(_link_tailscale_addrs(link))


def default_route_interfaces(route_json=None):
    """Interface names carrying a default route, best (lowest metric) first."""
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
    """Private IPv4 (RFC 1918) or non-Tailscale unique-local IPv6 (fc00::/7 minus fd7a:115c:a1e0::/48)."""
    if ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_unspecified:
        return False
    return any(ip in net for net in _LAN_V4) if ip.version == 4 else (ip in _LAN_V6 and not tailscale_address(ip))


def discover_networks(ip_json=None, route_json=None, sys_net=SYS_NET, include_tailscale=True):
    """Discover physical LAN addresses and (when include_tailscale=True) strictly detected Tailscale
    addresses. Returns {"addresses", "primary", "tailscale", "networks"}."""
    explicit_json = ip_json is not None
    if ip_json is None:
        try:
            ip_json = subprocess.run(["ip", "-j", "addr", "show", "up"], capture_output=True, text=True, timeout=3).stdout
        except (OSError, subprocess.SubprocessError):
            ip_json = ""
    found, ts_found, ts_seen = {}, [], set()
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
        elif include_tailscale:
            for text in _link_tailscale_addrs(link):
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


def tailscale_addresses(ip_json=None):
    """Strictly detected Tailscale addresses from tailscaleN, IPv4 before IPv6."""
    return discover_networks(ip_json=ip_json, include_tailscale=True)["tailscale"]


def lan_addresses(ip_json=None, route_json=None, sys_net=SYS_NET, include_tailscale=False):
    """Private IPv4 and non-Tailscale unique-local IPv6 addresses of this computer's physical
    Ethernet and Wi-Fi interfaces, plus strictly detected tailscaleN addresses when enabled."""
    return discover_networks(ip_json, route_json, sys_net, include_tailscale=include_tailscale)["addresses"]


def lan_networks(ip_json=None, route_json=None, sys_net=SYS_NET, include_tailscale=False):
    """{"addresses": ..., "primary": ...} (plus "tailscale"/"networks" when include_tailscale=True)."""
    info = discover_networks(ip_json, route_json, sys_net, include_tailscale=include_tailscale)
    return info if include_tailscale else {"addresses": info["addresses"], "primary": info["primary"]}


def _unescape_avahi(raw):
    r"""Decode Avahi -p label escaping (decimal \DDD UTF-8 bytes and literal backslash escapes)."""
    out, i, n = bytearray(), 0, len(raw)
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
    return "".join(" " if ord(c) < 32 or ord(c) == 127 else c for c in decoded)[:64]


def parse_browse(text, include_tailscale=True):
    """avahi-browse -rpt lines ("=;iface;IPv4;name;type;domain;host;address;port;txt") -> sessions."""
    sessions, seen = [], set()
    for count, line in enumerate(text.splitlines()):
        if count >= 2048 or len(sessions) >= MAX_BROWSE_SESSIONS * 4:
            break
        f = line.split(";")
        if len(f) < 9 or f[0] != "=" or f[4] != SERVICE or not f[7] or "%" in f[7]:
            continue
        try:
            ip, port = ipaddress.ip_address(f[7]), int(f[8])
        except ValueError:
            continue
        if not (1 <= port <= 65535) or not (lan_address(ip) or (include_tailscale and tailscale_address(ip))):
            continue
        name = _unescape_avahi(f[3])
        key = (name, str(ip), port)
        if key not in seen:
            seen.add(key)
            sessions.append({"name": name, "address": str(ip), "port": port})
    sessions.sort(key=lambda s: (s["name"].lower(), ":" in s["address"]))
    return sessions[:MAX_BROWSE_SESSIONS]


def browse(timeout=4, include_tailscale=True):
    tool = shutil.which("avahi-browse")
    if not tool:
        raise ValueError("Finding sessions on this network needs avahi (sudo apt install avahi-utils). You can still type the host's address.")
    try:
        res = subprocess.run([tool, "-rpt", SERVICE], capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired as e:
        out = e.stdout.decode("utf-8", "replace") if isinstance(e.stdout, bytes) else (e.stdout or "")
        return {"sessions": parse_browse(out, include_tailscale=include_tailscale)}
    except OSError as e:
        raise ValueError("Could not search this network: %s" % e) from None
    if res.returncode != 0:
        lines = [ln.strip() for ln in (res.stderr or "").splitlines() if ln.strip()]
        detail = lines[-1] if lines else ("avahi-browse exited with status %d" % res.returncode)
        raise ValueError("Could not search this network (%s). You can still type the host's address." % detail)
    return {"sessions": parse_browse(res.stdout or "", include_tailscale=include_tailscale)}


class LanRelay:
    """One shared session at a time. start() -> {"port", "addresses", "primary", "advertised", "name", ...}."""

    def __init__(self, addresses=None, advertise=True):
        self.addresses, self.advertise = addresses, advertise
        self._lock = threading.Lock()
        self.loop = self.thread = self.server = self.relay = self.avahi = self.task = None
        self.servers = []
        with _ACTIVE_LOCK:
            _ACTIVE_RELAYS.add(self)

    @property
    def running(self):
        with self._lock:
            return self.server is not None

    def start(self, room, salt, name, port=PORT, *, include_tailscale=True, allow_cidrs=None, block_cidrs=None, host=None, proto=None):
        if not (isinstance(room, str) and R.HEX64.match(room)):
            raise ValueError("Not a session id.")
        if not (isinstance(salt, str) and 16 <= len(salt) <= 64):
            raise ValueError("Not a session salt.")
        if type(port) is not int or not (0 <= port <= 65535):
            raise ValueError("Not a valid port.")
        if allow_cidrs is not None and not isinstance(allow_cidrs, (list, tuple)):
            raise ValueError("Invalid allowCidrs.")
        if block_cidrs is not None and not isinstance(block_cidrs, (list, tuple)):
            raise ValueError("Invalid blockCidrs.")
        proto = R.parse_lan_proto(proto)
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
            if proto is not None:
                lan_meta["proto"] = proto
            self.relay = R.Relay(quiet=True, lan=lan_meta, allow_cidrs=allow_cidrs, block_cidrs=block_cidrs)
            self.loop = asyncio.new_event_loop()
            ready, failure, bound_addresses = threading.Event(), [], []

            async def bind_all(target_port):
                try:
                    srv = await asyncio.start_server(self.relay.serve, ["127.0.0.1", *addresses], target_port, limit=64 * 1024)
                    return [srv], list(addresses)
                except OSError as e:
                    if not addresses or e.errno == errno.EADDRINUSE:
                        raise
                # A secondary interface may be stale (EADDRNOTAVAIL): bind loopback + reachable addresses,
                # while propagating EADDRINUSE so serve() retries a free port for every interface.
                created, ok_addrs = [], []
                try:
                    lo_srv = await asyncio.start_server(self.relay.serve, "127.0.0.1", target_port, limit=64 * 1024)
                    created.append(lo_srv)
                    actual_port = lo_srv.sockets[0].getsockname()[1]
                    last_err = None
                    for addr in addresses:
                        try:
                            created.append(await asyncio.start_server(self.relay.serve, addr, actual_port, limit=64 * 1024))
                            ok_addrs.append(addr)
                        except OSError as e:
                            if e.errno not in _STALE_BIND_ERRNOS:
                                raise
                            last_err = e
                    if self.addresses is None and not ok_addrs:
                        raise last_err or OSError("no network interface could be bound")
                    return created, ok_addrs
                except BaseException:
                    for s in created:
                        s.close()
                    raise

            async def serve():
                for p in ([port] if port else []) + [0, 0, 0, 0]:
                    try:
                        srvs, ok_addrs = await bind_all(_pick_local_port() if p == 0 else p)
                        self.servers, self.server = srvs, srvs[0]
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
                    # Display name and port only; "--" prevents leading "-" names being parsed as flags.
                    try:
                        proc = subprocess.Popen(
                            [tool, "-s", "--", name, SERVICE, str(bound), "v=2"],
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            start_new_session=True, close_fds=True,
                        )
                        try:
                            proc.wait(timeout=0.15)
                        except subprocess.TimeoutExpired:
                            if proc.poll() is None:
                                self.avahi, advertised = proc, True
                    except (OSError, ValueError):
                        pass
            reply = {"port": bound, "addresses": bound_addresses, "primary": primary, "advertised": advertised, "name": name}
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
        if self.loop:
            servers = list(self.servers) or ([self.server] if self.server else [])
            task, relay = self.task, self.relay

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


def handle(lan, action, request, ssh=None):
    """Bridge actions (native/bridge.js): lanStart, lanHost, lanStop, lanBrowse (and ssh* if ssh given)."""
    if action == "lanStart":
        return lan.start(
            request.get("room"), request.get("salt"), request.get("name"),
            include_tailscale=bool(request.get("includeTailscale", True)),
            allow_cidrs=request.get("allowCidrs") if "allowCidrs" in request else request.get("allow_cidrs"),
            block_cidrs=request.get("blockCidrs") if "blockCidrs" in request else request.get("block_cidrs"),
            host=request.get("host"),
            proto=request.get("proto"),
        )
    if action == "lanHost":
        return lan.set_host(request.get("host"))
    if action == "lanStop":
        return lan.stop()
    if action == "lanBrowse":
        return browse(include_tailscale=bool(request.get("includeTailscale", True)))
    if ssh is not None and action in ("sshConnect", "sshSend", "sshClose"):
        import ssh_tunnel
        return ssh_tunnel.handle(ssh, action, request)
    raise ValueError("unknown action")
