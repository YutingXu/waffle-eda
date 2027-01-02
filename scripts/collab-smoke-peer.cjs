#!/usr/bin/env node
"use strict";
// Single-peer collaboration smoke worker for cross-network testing (Mac <-> dgx <-> cadence-server)
// over Tailscale, SSH -L tunnels, or a self-hosted relay + TURN server.
//
// Host (machine A):
//   node scripts/collab-smoke-peer.cjs --role host --relay wss://collab.example.org --mode turn
//   -> prints one deterministic JSON line on stdout when ready:
//      {"event":"ready","role":"host","relay":"...","mode":"turn","roomKey":"...","salt":"...","hostPeer":"p...","cid":"...","owner":true,"suite":"...","relayBin":true,"joinMs":...}
//
// Guest (machine B, using values from host's ready line):
//   node scripts/collab-smoke-peer.cjs --role guest --relay wss://collab.example.org --mode turn \
//     --room-key <KEY> --salt <SALT> --host-peer <PEER> [--ice-filter udp|tcp|tls] [--rounds 20] [--payload-bytes 1048576] [--json]
//
// Measures RTT (min/median/p90/p99/max), chunked payload integrity + throughput, and RTCPeerConnection
// getStats() (selected candidate pair, candidate types, protocols, relayProtocol). Exits 0 on pass,
// 1 on test failure, 2 on usage or environment error.
const {
  DEFAULT_SUITE, opt, parseSuite, parseMdns, serve, launchBrowser, closePeerPage,
  CONNECT_PEER, RUN_PEER, gradePeerResult
} = require("./lib/collab-smoke-lib.cjs");

const USAGE = `usage: collab-smoke-peer.cjs --role host|guest --relay ws(s)://url [options]

Options:
  --role host|guest                Peer role (required)
  --relay ws(s)://url              Relay or LAN/Tailscale/SSH-forwarded WebSocket URL (required)
  --mode auto|turn|relay           Transport path mode (default: auto)
  --room-key KEY                   Room key (required for guest; generated for host if omitted)
  --salt SALT                      Session salt (generated for host unless --no-salt)
  --no-salt                        Do not generate a session salt on host (tests 24+ char manual key)
  --host-peer PEER_ID              Expected host peer ID (guest verifies identity match)
  --host-token TOKEN               Private-relay host token (env: WAFFLE_HOST_TOKEN / ATRIUM_HOST_TOKEN)
  --ice-filter udp|tcp|tls         Restrict ICE servers to UDP 3478, TCP 3478, or TURNS/TLS 5349
  --suite NAME                     Crypto suite id (default: v6-mlkem768-mldsa65; also v5-aes256-ecdsa)
  --rounds N                       Echo RTT rounds (default: 20; guest negotiates workload with host)
  --payload-bytes N                Chunked snapshot payload size in bytes, 0 to skip (default: 1048576)
  --expect-path PATH               Expected path: direct|turn|relay|webrtc (default derived from --mode)
  --browser chromium|webkit        Playwright browser engine (default: chromium)
  --mdns on|off                    Chromium mDNS host-candidate hiding (default: off for Tailscale/LAN)
  --timeout-ms MS                  Wait timeout for join/peer/path/transfer (default: 30000)
  --json                           Emit machine-readable NDJSON only (ready + result)
  -h, --help                       Show this help`;

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
const role = opt(args, "role", "");
const relay = opt(args, "relay", args.find(a => /^wss?:\/\//i.test(a)) || "");
const mode = opt(args, "mode", "auto");
const iceFilter = opt(args, "ice-filter", "") || null;
const {suite, error: suiteError} = parseSuite(args);
const roomKeyArg = opt(args, "room-key", "") || null;
const noSalt = args.includes("--no-salt");
const saltArg = noSalt ? "" : opt(args, "salt", null);
const hostPeerArg = opt(args, "host-peer", "") || null;
const hostToken = opt(args, "host-token", process.env.WAFFLE_HOST_TOKEN || process.env.ATRIUM_HOST_TOKEN || "") || undefined;
const rounds = Math.max(1, Number(opt(args, "rounds", "20")) || 20);
const payloadBytesArg = opt(args, "payload-bytes", null);
const payloadBytes = payloadBytesArg === null ? 1048576 : (/^\d+$/.test(String(payloadBytesArg).trim()) ? Number(payloadBytesArg) : NaN);
const expectPath = opt(args, "expect-path", mode === "relay" ? "relay" : mode === "turn" ? "turn" : "webrtc");
const browserKind = opt(args, "browser", "chromium");
const {mdns, error: mdnsError} = parseMdns(args, "off");
const timeoutMs = Math.max(2000, Number(opt(args, "timeout-ms", "30000")) || 30000);
const asJSON = args.includes("--json");

function failUsage(msg) {
  console.error("collab-smoke-peer: " + msg);
  console.error(USAGE);
  process.exit(2);
}
if (role !== "host" && role !== "guest") failUsage("--role must be host or guest");
if (!/^wss?:\/\//i.test(relay)) failUsage("--relay must be a ws:// or wss:// URL");
if (!["auto", "turn", "relay"].includes(mode)) failUsage("--mode must be auto, turn, or relay");
if (iceFilter && !["udp", "tcp", "tls"].includes(iceFilter)) failUsage("--ice-filter must be udp, tcp, or tls");
if (suiteError) failUsage(suiteError);
if (!["direct", "turn", "relay", "webrtc"].includes(expectPath)) failUsage("--expect-path must be direct, turn, relay, or webrtc");
if (!["chromium", "webkit"].includes(browserKind)) failUsage("--browser must be chromium or webkit");
if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 0 || payloadBytes > 7 * 1024 * 1024) failUsage("--payload-bytes must be between 0 and 7340032");
if (mdnsError) failUsage(mdnsError);
if (role === "guest" && !roomKeyArg) failUsage("--room-key is required for --role guest");

(async () => {
  const server = await serve(), base = "http://127.0.0.1:" + server.address().port + "/";
  const browser = await launchBrowser({browserKind, mdns, caller: "collab-smoke-peer"});
  let exitCode = 1;
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(base);
    let result;
    try {
      const joined = await page.evaluate(CONNECT_PEER, {
        relay, role, mode, roomKey: roomKeyArg, salt: saltArg, noSalt,
        hostToken, iceFilter, suite, timeoutMs
      });
      if (!joined.ok) {
        result = {event: "result", role, relay, mode, iceFilter, suite: suite || DEFAULT_SUITE, expectPath, ok: false, error: joined.error, log: joined.log};
      } else {
        if (role === "host") {
          process.stdout.write(JSON.stringify({
            event: "ready",
            role: "host",
            relay,
            mode,
            roomKey: joined.roomKey,
            salt: joined.salt,
            hostPeer: joined.hostPeer,
            cid: joined.cid,
            owner: joined.owner,
            suite: joined.suite,
            relayBin: joined.relayBin,
            joinMs: joined.joinMs
          }) + "\n");
        }
        const run = await page.evaluate(RUN_PEER, {
          role, mode, expectPath, hostPeer: hostPeerArg, rounds, payloadBytes, timeoutMs
        });
        const grade = gradePeerResult(run, {role, mode, expectPath, rounds, payloadBytes, iceFilter});
        result = {
          event: "result",
          role,
          relay,
          mode,
          iceFilter,
          expectPath,
          ok: grade.ok,
          ...run,
          error: grade.error
        };
      }
    } finally {
      await closePeerPage(page);
      await context.close();
    }
    exitCode = result.ok ? 0 : 1;
    if (asJSON) {
      process.stdout.write(JSON.stringify(result) + "\n");
    } else if (result.ok) {
      const pair = result.webrtc?.selectedPair;
      const cand = pair ? ` [${pair.localCandidate?.candidateType || "?"}/${pair.localCandidate?.protocol || "?"}${pair.localCandidate?.relayProtocol ? " via " + pair.localCandidate.relayProtocol : ""} -> ${pair.remoteCandidate?.candidateType || "?"}]` : "";
      const rttStr = result.rtt ? `, rtt median ${result.rtt.median} ms p90 ${result.rtt.p90} ms p99 ${result.rtt.p99} ms` : `, echoed ${result.echoed}`;
      const bulkStr = result.bulk && result.bulk.transferMs !== undefined ? `, bulk ${result.bulk.bytes} B in ${result.bulk.transferMs} ms (${result.bulk.mbps} Mbps)` : "";
      console.log("ok    %s (%s): path=%s%s%s%s", role, mode, result.path, cand, rttStr, bulkStr);
    } else {
      console.log("FAIL  %s (%s): %s (path=%s)", role, mode, result.error, result.path || "none");
      if (process.env.SMOKE_VERBOSE && result.log) console.log("      " + result.log.join("\n      "));
    }
  } finally {
    await browser.close();
    server.close();
  }
  process.exit(exitCode);
})().catch(e => { console.error("collab-smoke-peer:", e.message); process.exit(1); });
