# Connection options for Waffle live sessions

Transport design, updated January 2027

**Waffle uses a self-hosted relay for introductions and fallback, WebRTC data channels between editors, TURN on the same server for networks that block direct connections, same-network/Tailscale listeners, and host-managed OpenSSH tunnels (`ssh://`).** The relay server is a user setting, never built in. Invitations are links whose room key stays in the URL fragment (or plain text pasted directly into **Share › Join**). Every path carries the same end-to-end encrypted messages. [How to use it](../collaboration.md#live-sessions-prototype) · [Server kit](../../deploy/collab-server/README.md)

## Why not Tailcat

The first trial bundled Tailcat (v0.7.0) and a Go helper per platform. It worked, but it put a native binary, a Go toolchain, per-platform signing and third-party notices into every release; it depended on public DERP relays unless a team ran its own; and browsers could not use it. The review removed it.

## The design

| Piece | Role |
|---|---|
| Relay (`collab/relay/waffle_relay.py`) | WebSocket rendezvous: room admission by join token, sealed WebRTC signalling between named connections, fallback forwarding of sealed messages (JSON text `op=0x1` and routed binary `op=0x2`), per-join TURN credentials, rate limits that slow rather than cut off, per-peer send queues, optional `--allow-cidr`/`--block-cidr`. Python standard library only. |
| WebRTC data channel per pair of editors | One negotiated, ordered, reliable channel (`id: 0`). Frames are split to the channel's message size (64 KiB at most) using text (`F`/`P`/`E`) or binary (`0x46`/`0x50`/`0x45`) framing, and each link has its own queue with `bufferedAmount` backpressure. |
| TURN (coturn) beside the relay | `use-auth-secret`: the relay mints `<expiry>:<random>` usernames with HMAC-SHA1 passwords per join; the secret never leaves the server. UDP and TCP on 3478, TLS on 5349. |
| Carrier abstraction (`o.carrier` / `o.WebSocket`) | `WaffleCollabTransport.connect()` accepts any WebSocket-compatible carrier (`WaffleHost.lanSocket(options)`, `WaffleHost.sshSocket()`, `WaffleCollabPair.socketClass()`, or native `WebSocket`) with `binaryType = "arraybuffer"` so LAN, Tailscale, pairing, SSH, and internet relays share one transport core. |
| Relay forwarding | The last fallback, and the only path without WebRTC. |

**Binary routed framing (`op=0x2`).** Control messages (`join`, `info`, `joined`, `peer`, `peers`, `m`, `sig`, `attest`, `ice`, `p`, `error`) stay JSON text frames (`op=0x1`). Clients advertise `"bin": 1` in `join`, and the standalone relay plus all three native LAN listeners advertise `"bin": 1` in `joined`. Joined peers may send routed binary frames (`op=0x2`) carrying a 4-byte big-endian header `[0x51, lane, flags, addrField]` (`BIN_MAGIC = 0x51`):

- `lane` (`0..3`): `0` control, `1` interactive, `2` transient (cursors/presence — shed cleanly when a recipient's queue exceeds `Limits.queue_soft`), `3` bulk.
- `flags`: `0x01` (`BROADCAST`, `addrField = 0`), `0x02` (`UNICAST_LIST`, `addrField = count` followed by `count` length-prefixed ASCII connection IDs), `0x04` (`HAS_SENDER`, stamped by the relay with `addrField = senderCidLen` followed by sender ASCII CID and opaque payload), `0x08` (`COMPRESSED`, preserved verbatim by the relay).
- Pre-join binary frames close with `1002`; unknown binary headers (byte 0 `!= 0x51`) close with `1003`. `WaffleCollabTransport` exports `encodeBinaryFrame` and `decodeBinaryFrame` and forwards payloads zero-copy via `memoryview` in `waffle_relay.py`.

**Ordering across paths & chunking.** A sender moves a link from the relay to its data channel only after putting a `"path"` marker on the relay; the receiver holds channel messages until that marker arrives (`BARRIER_WAIT = 15 s`, exceeding the relay's 10.25 s pacing window). Waffle drops older sequence numbers, so this keeps every message. Large payloads are split by `CHUNK = 192 * 1024` UTF-16 code units (worst-case 3 bytes/unit JSON UTF-8 + base64 <= 768 KiB, `MAX_CHUNKS = 128`, without splitting UTF-16 surrogate pairs) so every sealed relay frame stays strictly below the relay's 1 MiB `Limits.frame` cap. A channel that fails or stalls falls back to the relay and asks the session to resync (the CRDT's version vectors fill any gap).

**Identity, crypto suites & planned Phase-2 PQ-E2EE.** `WaffleCollabTransport` separates key derivation, identity proofs, and envelope sealing behind a versioned suite interface (`registerSuite(id, factory)` and `createSuite({roomKey, salt, suite, persist})`):

- **Current default (`v5-aes256-ecdsa`):** Stretches the room key (+ random 16-byte base64url session salt, validated as 16–64 base64url chars; 16-char minimum when salted, `MIN_MANUAL_KEY = 24` when unsalted) via PBKDF2-SHA-256 (310,000 rounds) and HKDF into a relay join token, room id = SHA-256(token), and per-sender AES-256-GCM keys. Additional authenticated data binds context, `PROTOCOL`, room id, and sender so unauthenticated mismatched-protocol frames cannot latch `incompatible`. Each editor generates a per-session ECDSA P-256 key pair (canonical 65-byte uncompressed public key starting with `0x04`); its peer id is a hash of that key. It signs `atrium-peer-v2|room|cid|epoch` with a monotonic proof `epoch` (64-byte raw signature), rejecting old epochs and departed-connection replays. WebRTC signals (`sig`) go through pre-decryption rate/byte budgets, buffer in a bounded `pendingSig` queue until `peerOfCid` is verified, enforce monotonic `seq` + `gen`, and refuse non-restart offers while a channel is ready.
- **Planned Phase-2 (`v6-mlkem768-mldsa65`):** Plugs directly into `registerSuite` / `createSuite` and the `"pq"` control message hook (`beginPairwise`) without changing the relay or carrier layers: post-quantum pairwise key establishment (`ML-KEM-768`), `ML-DSA-65` identity signatures, raw deflate compression (`FLAG_COMPRESSED = 0x08`), and priority binary lanes (`0..3`) over the `op=0x2` framing already supported by `waffle_relay.py` and all three LAN listeners.

**WebRTC & TURN reliability.** When the host vouches for a guest (`{t: "attest"}`), the relay pushes `{t: "ice"}` to both peers; only the side with `cid < L.cid` initiates renegotiation (eliminating 50%-probability SDP glare). `beat()` proactively refreshes TURN credentials past 70% of `iceTtl` and updates live `RTCPeerConnection`s via `setConfiguration()`.

**Bad networks.** The relay answers the keepalive (`{"t": "p"}`), so an editor finds a stalled relay connection within two beats (about 8 s, extended dynamically during large transfers at `SLOW_LINK = 32 KB/s`) and replaces it; it retries about once a second, and at once when the network comes back (`online`) or the window does (`WafflePower`: page visible, or the macOS window no longer occluded, as after a wake). Messages for everyone wait in the relay queue while disconnected (8 MB). Working data channels outlive a relay drop at both ends: an editor that comes back on a new relay connection proves who it is again with an incremented proof epoch, and its channel moves to the new connection id without a new negotiation. Edits that were lost in flight anyway reach the others through the session's catch-up on reconnect, because a guest keeps its own edits until the host confirms them ([collaboration.md](../collaboration.md#in-the-session)).

**Energy.** No polling: one timer, the relay keepalive's 4 s beat, which also runs the 20 s presence heartbeat (over the data channels when open); a 4 s lock heartbeat only while dragging. Idle, an editor wakes about 0.27 times a second, the same as before (measured by `scripts/perf-collab.sh`). With an older relay that does not answer the keepalive, the beat falls back to the heartbeat's 20 s (and 45 s keepalive). WebRTC's own consent checks run inside the browser.

## Platforms

| Host | WebRTC data channels | Notes |
|---|---|---|
| macOS app (WKWebView) | Yes | Checked on this Mac with a file:// page like the app's: `RTCPeerConnection`, a negotiated channel, `maxMessageSize` 256 KiB. WebKit hides host candidates without camera permission, so on one LAN the pair may meet through STUN (server reflexive) or TURN rather than host addresses. `Info.plist` enables `NSAllowsLocalNetworking`. |
| Windows app (WebView2) | Yes | Chromium; nothing to enable. |
| Linux app (WebKitGTK) | Where built with WebRTC (2.38+ with the GStreamer backend) | `native/linux/waffle.py` turns on `enable-webrtc` when the setting exists. Without it the status reads "relay server only" and the relay carries everything. Not yet checked on the Ubuntu runner. |
| Browsers | Yes (Chrome, Edge, Firefox, Safari) | `http://127.0.0.1` is a secure context for local testing (`waffle_relay.py --dev`). |

## Same-network and Tailscale listeners

A host that shares a session as **Visible on this network** runs the relay's protocol itself (lan mode: one room, `"bin": 1`, an `info` message with the salt, name and host id before the join). There are three implementations, one per desktop host, and one conformance suite, `native/tests/lan_relay.py`, that runs the same checks against each through a small driver (argv `ROOM SALT`, `WAFFLE_LAN_LIMITS` for scaled limits, `PORT`/`REPLY` lines, `host ID` and stop on stdin). All three accept optional `lanStart` filters (`includeTailscale`, default `true`; `allowCidrs`; `blockCidrs`; optional `host`) and return `{port, addresses, primary, advertised, name}` plus optional `networks` / `tailscale` when non-loopback / Tailscale addresses are bound (omitted on loopback-only test starts):

| Host | Listener | Discovery | Where it listens |
|---|---|---|---|
| Linux | `native/linux/lan_relay.py`: `collab/relay/waffle_relay.py` in lan mode | avahi (`avahi-publish-service`, `avahi-browse`) | loopback, private addresses of physical interfaces under `/sys/class/net` (default route's first), and (when `includeTailscale` is true) `tailscaleN` (`^tailscale\d+$`, e.g. `tailscale0`) with `100.64.0.0/10` and/or `fd7a:115c:a1e0::/48` |
| macOS | `native/macos/LanRelay.swift`: `NWListener` with the WebSocket protocol (handling `.waiting` cleanly) | Bonjour (`NWListener.Service`, `NetServiceBrowser`) | private RFC 1918/ULA addresses on `en*`, loopback, and (when `includeTailscale` is true) `utun*` interfaces carrying *both* `fd7a:115c:a1e0::/48` and `100.64.0.0/10` — never generic VPNs or ISP CGNAT |
| Windows | `native/windows/src/Core/LanRelay.cs`: `TcpListener` with RFC 6455 framing written out (`HttpListener` needs a URL ACL beyond loopback) | dnsapi `DnsServiceRegister`/`Browse`/`Resolve` (Windows 10 1903+), behind `ILanDiscovery` | loopback, private addresses of hardware Ethernet/Wi-Fi adapters (`MIB_IF_ROW2`, not virtual), and (when `includeTailscale` is true) active adapters named/described as `Tailscale` carrying `100.64.0.0/10` or `fd7a:115c:a1e0::/48` |

The standalone relay and the [threat model](../collaboration.md#threat-model) are the reference: every listener enforces RFC 6455 control-frame rules (`FIN=1`, `len <= 125` → `1002`), pre-join frame cap (`8 KiB`), per-address connection cap on TCP accept, join rate-limiting before room matching, idle/per-address/join limits, slowing rather than cutting off fast senders, answering `info` once, keeping the first owner for the whole session, sending each named recipient once, supporting binary frames (`0x51`), and turning off `lan_room_idle` (0) while keeping the 10-minute per-connection idle timeout. Physical LAN addresses rank ahead of Tailscale for `primary`.

**Windows and `ws://`: the host opens the sockets.** WebView2 serves the editor from `https://app.waffle.example`. The host's own window joins its listener at `ws://127.0.0.1:<port>`, and a guest joins a host at `ws://address:48765`. Measured on 27 November 2026 with Playwright and headless Chrome 158.0.8127.37 on macOS, on a page served at `https://app.waffle.example/index.html` by request interception and a plain WebSocket server on the same Mac:

- `ws://192.168.50.8:<port>` failed ("Mixed Content …" and `net::ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS`).
- `ws://127.0.0.1:<port>` failed with the same `ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS`.
- The server saw no upgrade request.

Waffle does not depend on WebView2's local-network policy: on Windows every same-network and Tailscale WebSocket goes through the host:

- **Host** (`native/windows/src/Core/LanSockets.cs`): `lanConnect {url, includeTailscale?, allowCidrs?, blockCidrs?}` → `{socket}` connects with `System.Net.WebSockets.ClientWebSocket` (`.NET Framework 4.8`, no new dependency) to `ws://` on loopback, a private address, or (when Tailscale is enabled) `100.64.0.0/10`, `fd7a:115c:a1e0::/48`, or `*.ts.net` (plus `.local` resolved asynchronously off the UI thread) with a port and no path, within 6 s; `lanSend {socket, data, binary?}` and `lanClose {socket}` need no reply; the host posts `{type: "lanSocket", socket, event: "message" | "drain" | "close" | "error", data?, binary?, bytes?, code?, reason?, message?, error?}`. Supports both text and base64-encoded binary frames (`ArrayBuffer` delivery when `binaryType === "arraybuffer"`), at most 8 sockets and 32 MB waiting per socket; every socket closes when the page reloads, fails or closes.
- **Page** (`native/bridge.js`, Windows only): `lanOpen(url, options)` gives the socket shape of the pairing code's sockets (propagating refusal errors rather than swallowing them), and `WaffleHost.lanSocket(options)` (where `options` carries `{includeTailscale?, allowCidrs?, blockCidrs?}` from `outboundFilters(policy)`) returns `WaffleCollabPair.socketClass(url => lanOpen(url, options))`, the same WebSocket look-alike. `bufferedAmount` counts what the host has not sent yet.
- **Editor** (`app/packages/collab-ui/collab-presence.js`): `begin()`, `testRelayStatus()`, and `lanInfo()` pass `outboundFilters(policy)` into `WaffleHost.lanSocket(options)` for `ws://` addresses; a host that refuses or finds nothing reads as "No Waffle session answered at …".
- **Checks:** `tests/project/collab-pair-browser.cjs` runs the same-network round a second time with the bridge's own socket code and a stand-in host of real WebSockets: host start, find, join by address, a wrong code and nothing answering all go through it, and the page opens no `ws://` itself. The Windows test program's `lan sockets` group connects `LanSockets` to the C# listener on loopback, through the bridge actions too, and checks the address and Tailscale rules.

**Keepalive answer.** Every listener answers `{"t": "p"}` with exactly `{"t": "p"}`, to the sender only, as the relay does: a client that hears nothing finds a dead link in about 8 s. A ping counts toward its sender's rate limit and keeps its own connection from the 10-minute idle timeout; it is not room activity. The conformance check `ping` covers all of this.

## Network & Access Policy

`WaffleCollabAccessPolicy` (`app/packages/collab-ui/collab-access-policy.js`, headless/DOM-free, registered in `app/lazy.js`) owns the policy stored under preference `collab.accessPolicy`:

```json
{ "version": 1, "includeTailscale": true, "allowlist": [], "blocklist": [] }
```

- **Entry syntax:** IPv4/IPv6 addresses and CIDRs (full bitwise prefix match; IPv4-mapped IPv6 `::ffff:a.b.c.d` normalized against IPv4 rules), hostnames and wildcard suffixes (`dgx`, `*.local`, `*.ts.net`), SSH targets (`ssh://dgx`, `ssh://user@host[:sshPort][/remotePort]`), and peer IDs (`p<22 base64url chars>` or `peer:p…`).
- **Precedence:** Blocklist always overrides allowlist. Target-scoped rules and peer-scoped rules evaluate independently so a network allowlist does not deny peers and a peer allowlist does not deny targets. Empty allowlist for a scope allows permitted entries minus blocklist; non-empty allowlist denies anything not matching it. Setting `includeTailscale: false` blocks `100.64.0.0/10`, `fd7a:115c:a1e0::/48`, and `*.ts.net`.
- **Enforcement:** `listenerFilters(policy)` (aliased as `nativeOptions(policy)`) feeds `{includeTailscale, allowCidrs, blockCidrs}` into `WaffleHost.lanStart(...)` (and `waffle_relay.py --allow-cidr`/`--block-cidr`, with loopback always allowed in LAN mode), failing closed (`blockCidrs: ["0.0.0.0/0", "::/0"]`) with `nonCidrAllow: true` when a target allowlist has only non-CIDR entries (hostnames/wildcards/`ssh://`) that IP-based LAN listeners cannot enforce, or `corrupt: true` on a malformed/unsupported-version policy (`collab-presence.js` refuses to start the LAN listener in both cases). `outboundFilters(policy)` feeds `{includeTailscale, allowCidrs: [], blockCidrs}` into `WaffleHost.lanSocket(options)` on Windows so CIDR blocklists and `includeTailscale: false` are enforced natively without blocking hostname/wildcard allowlists (likewise failing closed with `corrupt: true` and `blockCidrs: ["0.0.0.0/0", "::/0"]` on a corrupt policy). `evaluateTarget`/`checkDial` gates outbound dials in `WaffleCollabTransport.connect()` and the Join flow; `evaluatePeer`/`checkPeer` gates peer binding after ECDSA identity verification (denied peers emit `onState("peerDenied", {peer, reason})`, are not bound or attested, and have queued messages/signals dropped).

## Managed SSH tunnels (`ssh://`)

Desktop hosts on macOS (`SshTunnels` in `native/macos/SshTunnel.swift`), Linux (`SshTunnels` in `native/linux/ssh_tunnel.py` + `native/linux/waffle.py`), and Windows (`SshTunnels` in `native/windows/src/Core/SshTunnels.cs` + `Host.cs` + `Win/Native.cs`) provide built-in OpenSSH port forwarding so guests can reach a colleague's LAN listener or a loopback-only `waffle_relay.py` without opening network ports:

- **URL format:** `ssh://[user@]host[:sshPort][/remotePort]` (omitting `:sshPort` leaves `-p` unset so OpenSSH honors `~/.ssh/config` `Port`, defaulting to `22`; default remote port `48765`; accepts IPv4, bracketed IPv6 such as `ssh://[fd7a:115c:a1e0::1]` — unbracketed IPv6 is rejected — hostnames, and `~/.ssh/config` aliases like `ssh://dgx`).
- **Page JS API (`native/bridge.js`):** `WaffleHost.sshAvailable` (`true` on desktop hosts) and `WaffleHost.sshSocket()` (returning `WaffleCollabPair.socketClass(sshOpen)` as a WebSocket-compatible carrier), backed internally by the host RPC actions `sshConnect`, `sshSend`, and `sshClose`.
- **Host bridge JSON RPC:** Page → host actions are `sshConnect {target, remotePort, sshPort?}` → `{socket, localPort}`, `sshSend {socket, data, binary?}` (base64 when `binary: true`), and `sshClose {socket}`. Host → page events are `{type: "sshSocket", socket, event: "open" | "message" | "drain" | "close" | "error", data?, binary?, bytes?, code?, reason?, message?, error?}` delivered via `window.__waffleSshSocketEvent` (macOS/Linux) or the WebView2 message channel (Windows).
- **Security invariants:** Targets are strictly validated against leading `-`, whitespace, quotes, control chars, and shell metacharacters. Every host spawns OpenSSH directly via an `argv` array (never a shell) with `-N -T -o BatchMode=yes -o ExitOnForwardFailure=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort> -- <target>` (plus `-p <sshPort>` only when `sshPort` is specified), connects locally to `ws://127.0.0.1:<localPort>` once the forward binds, supports text and binary (`op=0x2`) WebSocket frames, and reaps the child process automatically on close, reload, or app exit (process termination on macOS, session/process-group reaping via `start_new_session=True` + `cleanup_all` on Linux, and a Windows Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` in `native/windows/src/Win/Native.cs` on Windows).

**Open items (same-network listeners, not built).**

- **Rebinding when the host's address changes** (`native/linux/lan_relay.py`, `LanRelay.cs`). Linux binds each discovered address at start, so a new DHCP lease or Wi-Fi move leaves the listener on a dead address while loopback keeps working. Watch `ip -j monitor address` on Linux (`NetworkChange.NetworkAddressChanged` on Windows), recompute interfaces, update listeners, and notify the page. macOS needs nothing (`NWListener` accepts on active interfaces).
- **Guests re-resolving the host by name before redialling.** A guest holds the IP it found or typed; returning `<host>.local` from `lanStart` and retrying it on redial failure lets guests follow host IP changes.

## Checks

- `tests/project/collab-transport.cjs`: real Web Crypto, an in-process relay and WebRTC stand-in: verified identity, forged and replayed proofs, monotonic epochs, binary framing, crypto suite hooks, access policy gates, ordered relay-to-channel switch, fallback, a stalled peer, forced relay, TURN-only, no WebRTC, invitations.
- `tests/project/collab-access-policy.cjs`: Network & Access Policy parsing, CIDR/IPv4-mapped IPv6 matching, Tailscale toggle, SSH target validation, allowlist/blocklist domain isolation, fail-closed corrupt-policy handling, and native listener filter generation.
- `tests/project/collab-relay.py`: the relay's protocol, limits, binary framing (`0x51`), CIDR allow/blocklists, RFC 6455 control frames, per-peer queues, TURN credentials, `/healthz`, `/join`, `/host`, `--dev`.
- `tests/project/collab-server-kit.py`: deploy kit unpacking, `waffle-collab`, `bash -n`, legacy migration, relay integration.
- `native/tests/lan_relay.py`: the same-network listeners of Linux, macOS and Windows against one conformance suite.
- `tests/project/collab-pair.cjs` and `tests/project/collab-pair-browser.cjs`: pairing codes, offer TTL, hub limits, and bridge LAN sockets in Chrome.
- `tests/project/collab-session.cjs`: the session's trust rules (authors, host-only catch-up, merges and restore boundaries).
- `tests/project/collab-resilience.cjs`: two and three real session modules over a scripted network: offline and in-flight edits past the bounded log reach the host, the cap notice, a host-relayed session ending, hostile confirmations.
- `tests/project/collab-convergence.cjs --mode session`: randomised convergence under the session's catch-up rules, failing if a guest ever lacks an edit the host needs.
- `scripts/perf-collab.sh`: relay drop, stall and bounded-log scenarios in headless Chrome (detection, reconnect, lost edits, idle wake-ups).
- `scripts/collab-smoke.py RELAY` (`scripts/collab-smoke.cjs`, backed by `scripts/lib/collab-smoke-lib.cjs`): two headless editors through a real relay: verifies both peers' paths, `getStats()`, optional chunked payload, `--suite`, and RTT for `auto`, `turn`, and `relay` (non-zero exit if any requested mode fails).
- `scripts/collab-smoke.py --peer` (`scripts/collab-smoke-peer.cjs`, backed by `scripts/lib/collab-smoke-lib.cjs`): single-peer worker (`--role host|guest --relay ws(s)://... --mode auto|turn|relay [--ice-filter udp|tcp|tls] [--suite NAME] [--mdns on|off]`) emitting deterministic `ready` JSON on host join and reporting RTT, negotiated chunked transfer checksum/throughput, and WebRTC `getStats()` for direct cross-host testing (Mac ↔ `dgx` ↔ `cadence-server`) over Tailscale, SSH `-L`, or a relay.
- `scripts/collab-demo.py --only live`: two editors in Chrome through the whole session UI.

## Open questions

1. Run `scripts/collab-smoke-peer.cjs` across separate physical hosts (Mac ↔ `dgx` ↔ `cadence-server`) to measure direct-connection rates, UDP/TCP/TLS TURN throughput, and 1-hour credential refresh on real networks.
2. Check WebKitGTK on the Ubuntu 24.04 runner (`enable-webrtc`, GStreamer WebRTC plugins) and on Fedora.
3. Implement Phase-2 PQ-E2EE suite `v6-mlkem768-mldsa65` (`@noble/post-quantum` ML-KEM-768 + ML-DSA-65 + raw deflate + priority lanes) on top of the `registerSuite`/`createSuite` and `op=0x2` boundaries.
4. A guest that fell behind the bounded history while the host was away waits for the host; consider letting the host delegate.
5. Same-network sessions: rebinding when the host's address changes and re-resolving the host by name before redialling.
6. A host whose window is the relay ends the session when it leaves. Handing the relay role to a guest would need the listener and its announcement on the guest, a new room for the same key and salt, and the guests redialling there; it is not built.
