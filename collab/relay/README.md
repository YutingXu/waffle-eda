# Waffle collaboration relay

`waffle_relay.py` is the server side of Waffle live sessions (docs/collaboration.md). Editors in a room meet through it: it forwards their sealed WebRTC offers and answers so they can open direct data channels, carries their end-to-end encrypted edits when no direct or TURN channel works, and hands each joining editor short-lived TURN credentials for a coturn server beside it. It never sees a room key, the design or anyone's cursor, and it stores nothing.

It needs Python 3.8 or later and the standard library only.

```sh
python3 collab/relay/waffle_relay.py --dev                 # try it on one computer (see below)
python3 collab/relay/waffle_relay.py                       # ws://127.0.0.1:8765, this computer only
python3 collab/relay/waffle_relay.py --host 0.0.0.0        # the local network: ws://<this computer>:8765
python3 collab/relay/waffle_relay.py --host 0.0.0.0 --cert cert.pem --key key.pem   # wss:// without a proxy
```

For a server on the internet use [deploy/collab-server](../../deploy/collab-server/README.md): Caddy for TLS, coturn for TURN and this relay as a sandboxed service, set up by one launch script.

**Try it on one computer.** `--dev` also serves the editor at `http://127.0.0.1:8765/app/index.html` and sends invitation links (`/join#…`) there. Open it in two browser windows, set **Preferences › Collaboration › Relay server** to `ws://127.0.0.1:8765` in the first, then **Share › Start Session › Copy Link**, and open the link in the second window.

## Options

| Option | Meaning |
|---|---|
| `--turn-host HOST` | Hand out `stun:` / `turn:` / `turns:` URIs for coturn on HOST (ports 3478 and 5349). |
| `--turn-secret-file FILE` | coturn's `static-auth-secret` (`use-auth-secret`). Each join gets a username `<expiry>:<random>` and password HMAC-SHA1(secret, username). Without it, editors get STUN only. |
| `--turn-uri URI` | TURN URIs to hand out instead of the `--turn-host` defaults (repeatable). |
| `--turn-ttl SECONDS` | Credential lifetime (default 1 hour). Credentials go only to members the session's host has vouched for, while two are present, within per-session and per-address hourly budgets. |
| `--hosts-file FILE` | Private mode: only hosts whose token's SHA-256 is listed (one `hash name` per line; `SIGHUP` reloads) may start sessions. Guests join with the session link alone. |
| `--turn-off-file FILE` | While this file exists no TURN credentials are issued (the server kit's monthly cap). |
| `--trust-proxy` | Behind a reverse proxy on this computer: limit by `X-Forwarded-For` (the proxy must strip/overwrite untrusted client headers; only loopback peers are trusted, and invalid values fall back to the socket peer IP). |
| `--allow-cidr CIDR` | Only accept connections whose client IP matches one of these IPv4/IPv6 CIDRs (repeatable, up to 256 entries; empty entries fail closed; omitted allows all non-blocked peers; loopback is always allowed in LAN mode). |
| `--block-cidr CIDR` | Reject connections whose client IP matches any of these IPv4/IPv6 CIDRs (repeatable, up to 256 entries; empty entries fail closed; always overrides `--allow-cidr`). |
| `--dev` / `--app DIR` | Serve the editor for local testing. |
| `--quiet` | No join and leave lines. |

## Notes

- **Endpoints.** `GET /healthz` returns `{"ok": true, "version": 2, "turn": …, "mode": "open" | "private"}`. `GET /join` (and `/host`) is the landing page for invitation links with hash-based CSP, `frame-ancestors 'none'`, `X-Frame-Options: DENY`, and `Cross-Origin-Opener-Policy: same-origin`; the invitation stays in the link's fragment, which the browser never sends. Any WebSocket upgrade is the relay.
- **Framing & binary envelopes.** Control messages (`join`, `info`, `joined`, `peer`, `peers`, `m`, `sig`, `attest`, `ice`, `p`, `error`) use JSON text frames (`op=0x1`). Joined peers may also send binary routed frames (`op=0x2`, advertised via `"bin": 1` in `joined`) carrying a 4-byte big-endian header `[0x51, lane (0..3), flags, addrField]` plus optional length-prefixed ASCII connection IDs and a non-empty opaque E2EE payload. Outgoing queues use 4 strict priority lanes (`0` control / PQ handshake / signalling > `1` interactive edits > `2` transient presence/cursors > `3` bulk assets), FIFO within each lane, so bulk sync never head-of-line blocks control or interactive edits. `lane=2` sheds per-recipient without ever aborting the recipient whenever the recipient exceeds `Limits.queue_soft`, would exceed `Limits.queue`, or would exceed `Limits.queue_total`. Flag bits `0..2` (`0x07`) are relay-owned routing bits (`0x01` broadcast, `0x02` unicast list, `0x04` has-sender) while bits `3..7` (`0xF8`, including `0x08` compressed) are preserved verbatim (Phase-2 E2EE AAD binds `flags & ~0x07` + `lane` + verified sender); outbound broadcast rewriting adds `len(sender_cid)` (17 bytes). RFC 6455 control frames (`op >= 0x8`) must be unfragmented and `<= 125` bytes; pre-join frames are capped at `Limits.pre_join_frame` (8 KiB), fragmented messages are capped at `Limits.max_fragments` (256) with no 0-byte non-final fragments, and once a non-final fragment arrives the remaining fragments must finish within `Limits.read_wait` (20 s).
- **Limits** (class `Limits`): 16 people per room (the room's owner can still join a full room), 256 rooms, 512 connections, 32 per address enforced on TCP accept and HTTP as well as WebSocket upgrades (an IPv6 /64 is one address), 60 joins per address per minute (enforced before LAN room matching), 20 joins into one session per address per 10 minutes (each join is a new identity to the session). Messages are up to 1 MB (text or binary), signalling 64 KB (subject to queue budgets). A connection sending more than 400 messages or 24 MB per 10 s is slowed down, not cut off, so a host sending its project to several guests keeps its room. Memory is bounded: every peer has its own outgoing queue (6 MB), a sender is not read while a recipient is 3 MB behind, a recipient that stays behind for 5 s is immediately evicted (`transport.abort()`), all queues share a 128 MB budget (checked before queueing), and messages being read reserve memory cumulatively across fragments (160 MB for all connections, counting the copies a message takes on its way through), so 256 connections sending 1 MB frames to 16 rooms peak near 280 MB. Idle connections close after 10 minutes. Editors send a tiny keepalive (`{"t":"p"}`) when their connection has been quiet for a couple of seconds, about every 4 s while idle, and the relay answers it to that connection alone (`{"t":"p"}`), so an editor finds a stalled connection within about 8 s and reconnects. An editor that gets no answer (an older relay) falls back to one keepalive every 45 s and never treats the silence as a dead link.
- **Logs.** Join and leave lines with a shortened room id; `--quiet` turns them off. Never message content, which is ciphertext anyway.
- **macOS.** The desktop app may refuse plain `ws://` to other computers. Use `wss://`.
- **Tests.** `python3 tests/project/collab-relay.py`; end to end `python3 scripts/collab-smoke.py ws://127.0.0.1:8765`.
