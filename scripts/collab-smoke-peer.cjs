#!/usr/bin/env node
"use strict";
// Single-peer collaboration smoke worker for cross-network testing (Mac <-> dgx <-> cadence-server)
// over Tailscale, SSH -L tunnels, or a self-hosted relay + TURN server.
//
// Host (machine A):
//   node scripts/collab-smoke-peer.cjs --role host --relay wss://collab.example.org --mode turn
//   -> prints one deterministic JSON line on stdout when ready:
//      {"event":"ready","role":"host","relay":"...","mode":"turn","roomKey":"...","salt":"...","hostPeer":"p...","cid":"...","owner":true,"joinMs":...}
//
// Guest (machine B, using values from host's ready line):
//   node scripts/collab-smoke-peer.cjs --role guest --relay wss://collab.example.org --mode turn \
//     --room-key <KEY> --salt <SALT> --host-peer <PEER> [--ice-filter udp|tcp|tls] [--rounds 20] [--payload-bytes 1048576] [--json]
//
// Measures RTT (min/median/p90/p99/max), chunked payload integrity + throughput, and RTCPeerConnection
// getStats() (selected candidate pair, candidate types, protocols, relayProtocol). Exits 0 on pass,
// 1 on test failure, 2 on usage or environment error.
const http = require("node:http"), fs = require("node:fs"), path = require("node:path");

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
  --rounds N                       Echo RTT rounds (default: 20)
  --payload-bytes N                Chunked snapshot payload size in bytes, 0 to skip (default: 1048576)
  --expect-path PATH               Expected path: direct|turn|relay|webrtc (default derived from --mode)
  --browser chromium|webkit        Playwright browser engine (default: chromium)
  --disable-mdns                   Disable mDNS host-candidate hiding in Chromium (enabled by default)
  --timeout-ms MS                  Wait timeout for join/peer/path/transfer (default: 30000)
  --json                           Emit machine-readable NDJSON only (ready + result)
  -h, --help                       Show this help`;

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
const opt = (name, d) => {
  const i = args.indexOf("--" + name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : d;
};
const role = opt("role", "");
const relay = opt("relay", args.find(a => /^wss?:\/\//i.test(a)) || "");
const mode = opt("mode", "auto");
const iceFilter = opt("ice-filter", "") || null;
const roomKeyArg = opt("room-key", "") || null;
const noSalt = args.includes("--no-salt");
const saltArg = noSalt ? "" : (opt("salt", null));
const hostPeerArg = opt("host-peer", "") || null;
const hostToken = opt("host-token", process.env.WAFFLE_HOST_TOKEN || process.env.ATRIUM_HOST_TOKEN || "") || undefined;
const rounds = Math.max(1, Number(opt("rounds", "20")) || 20);
const payloadBytes = opt("payload-bytes", null) === null ? 1048576 : Math.max(0, Number(opt("payload-bytes", "0")));
const expectPath = opt("expect-path", mode === "relay" ? "relay" : mode === "turn" ? "turn" : "webrtc");
const browserKind = opt("browser", "chromium");
const disableMdns = args.includes("--disable-mdns");
const timeoutMs = Math.max(2000, Number(opt("timeout-ms", "30000")) || 30000);
const asJSON = args.includes("--json");
const APP = path.resolve(__dirname, "..", "app");

function failUsage(msg) {
  console.error("collab-smoke-peer: " + msg);
  console.error(USAGE);
  process.exit(2);
}
if (role !== "host" && role !== "guest") failUsage("--role must be host or guest");
if (!/^wss?:\/\//i.test(relay)) failUsage("--relay must be a ws:// or wss:// URL");
if (!["auto", "turn", "relay"].includes(mode)) failUsage("--mode must be auto, turn, or relay");
if (iceFilter && !["udp", "tcp", "tls"].includes(iceFilter)) failUsage("--ice-filter must be udp, tcp, or tls");
if (!["direct", "turn", "relay", "webrtc"].includes(expectPath)) failUsage("--expect-path must be direct, turn, relay, or webrtc");
if (!["chromium", "webkit"].includes(browserKind)) failUsage("--browser must be chromium or webkit");
if (!Number.isFinite(payloadBytes) || payloadBytes > 7 * 1024 * 1024) failUsage("--payload-bytes must be between 0 and 7340032");
if (role === "guest" && !roomKeyArg) failUsage("--room-key is required for --role guest");

function playwright() {
  for (const name of ["playwright", "playwright-core"]) {
    try { return require(name); } catch { /* try next package */ }
  }
  console.error("collab-smoke-peer: install playwright-core (or set NODE_PATH to a node_modules that has it)");
  process.exit(2);
}
function chromePath() {
  for (const c of [
    process.env.CHROME,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ]) if (c && fs.existsSync(c)) return c;
  return undefined;
}
function serve() {
  const page = "<!doctype html><meta charset=utf-8><title>Waffle collab smoke peer</title>" +
    "<script src=/base64.js></script><script src=/collab-transport.js></script>";
  const base64File = path.join(APP, "shared/encoding-crypto/base64.js");
  const transportFile = path.join(APP, "packages/collab-ui/collab-transport.js");
  const server = http.createServer((req, res) => {
    if (req.url === "/") { res.writeHead(200, {"content-type": "text/html"}); res.end(page); return; }
    if (req.url === "/base64.js") { res.writeHead(200, {"content-type": "text/javascript"}); res.end(fs.readFileSync(base64File)); return; }
    if (req.url === "/collab-transport.js") { res.writeHead(200, {"content-type": "text/javascript"}); res.end(fs.readFileSync(transportFile)); return; }
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, "127.0.0.1", () => r(server)));
}

// Step 1: Install RTCPeerConnection stats/ICE-filter wrapper and join the relay.
const CONNECT_PEER = async ({relay, role, mode, roomKey, salt, noSalt, hostToken, iceFilter, timeoutMs}) => {
  const T = globalThis.WaffleCollabTransport;
  if (!T) return {ok: false, error: "WaffleCollabTransport failed to load", log: []};
  const key = roomKey || T.newRoomKey();
  const usedSalt = noSalt ? "" : (salt !== null && salt !== undefined ? salt : (role === "host" ? T.newSalt() : ""));

  const trackedPCs = [], configuredIce = [];
  const filterUrls = (urls, filter) => {
    const list = Array.isArray(urls) ? urls : [urls];
    return list.filter(u => {
      const s = String(u || "").toLowerCase();
      if (filter === "tls") return s.startsWith("turns:");
      if (filter === "tcp") return s.startsWith("turn:") && s.includes("transport=tcp");
      if (filter === "udp") return s.startsWith("stun:") || (s.startsWith("turn:") && !s.includes("transport=tcp"));
      return true;
    });
  };
  const filterServers = (servers, filter) => {
    if (!filter || !Array.isArray(servers)) return servers;
    const out = [];
    for (const s of servers) {
      if (!s || !s.urls) continue;
      const kept = filterUrls(s.urls, filter);
      if (kept.length) out.push({...s, urls: Array.isArray(s.urls) ? kept : kept[0]});
    }
    return out;
  };
  const NativeRTC = globalThis.RTCPeerConnection;
  if (typeof NativeRTC === "function") {
    const WrappedRTC = function SmokeRTCPeerConnection(cfg, ...rest) {
      const nextCfg = cfg && iceFilter ? {...cfg, iceServers: filterServers(cfg.iceServers, iceFilter)} : cfg;
      if (nextCfg?.iceServers) configuredIce.push(nextCfg.iceServers.map(s => s.urls));
      const pc = new NativeRTC(nextCfg, ...rest);
      if (typeof pc.setConfiguration === "function") {
        const origSet = pc.setConfiguration.bind(pc);
        pc.setConfiguration = c => {
          const filtered = c && iceFilter ? {...c, iceServers: filterServers(c.iceServers, iceFilter)} : c;
          if (filtered?.iceServers) configuredIce.push(filtered.iceServers.map(s => s.urls));
          return origSet(filtered);
        };
      }
      trackedPCs.push(pc);
      return pc;
    };
    WrappedRTC.prototype = NativeRTC.prototype;
    globalThis.RTCPeerConnection = WrappedRTC;
  }

  const enc = new TextEncoder();
  const sha256Hex = async str => {
    const buf = await crypto.subtle.digest("SHA-256", enc.encode(str));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
  };

  const st = {
    role,
    mode,
    roomKey: key,
    salt: usedSalt || null,
    other: null,
    peerPathReady: false,
    peerAt: null,
    pathAt: null,
    echoed: 0,
    bulkReceived: null,
    done: false,
    resolveEcho: null,
    resolveBulkAck: null,
    resolveDoneAck: null,
    trackedPCs,
    configuredIce,
    sha256Hex,
    log: [],
    startedAt: performance.now()
  };

  const t = await T.connect({
    url: relay,
    roomKey: key,
    salt: usedSalt || undefined,
    path: mode,
    hostToken: role === "host" ? hostToken : undefined,
    owner: role === "host" ? "smoke-owner-" + key : undefined,
    onMessage(kind, body, from) {
      if (kind === "hello") {
        if (!st.other) { st.other = from; st.peerAt = performance.now() - st.startedAt; }
      } else if (kind === "ops" && body?.ping !== undefined && role === "host") {
        st.echoed++;
        t.send("ops", {pong: body.ping, to: from});
      } else if (kind === "ops" && body?.pong !== undefined && role === "guest") {
        st.resolveEcho?.(body.pong);
      } else if (kind === "snapshot" && body?.bulkId && typeof body?.data === "string" && role === "host") {
        const bulkId = body.bulkId, data = body.data;
        sha256Hex(data).then(sha256 => {
          st.bulkReceived = {bulkId, bytes: data.length, sha256};
          t.send("ops", {bulkAck: bulkId, bytes: data.length, sha256, to: from});
        }).catch(err => {
          st.log.push("bulk-hash-error " + err.message);
        });
      } else if (kind === "ops" && body?.bulkAck && role === "guest") {
        st.resolveBulkAck?.(body);
      } else if (kind === "ops" && body?.done === true && role === "host") {
        st.done = true;
        t.send("ops", {doneAck: true, to: from});
      } else if (kind === "ops" && body?.pathReady === true) {
        st.peerPathReady = true;
      } else if (kind === "ops" && body?.doneAck === true && role === "guest") {
        st.resolveDoneAck?.();
      }
    },
    onState(s, d) {
      st.log.push(s + (d && typeof d === "object" ? " " + JSON.stringify(d) : d !== undefined ? " " + d : ""));
      if (s === "path" && !st.pathAt) st.pathAt = performance.now() - st.startedAt;
    }
  });
  st.t = t;
  globalThis.__smokePeer = st;

  const until = async (test, ms) => {
    const end = Date.now() + ms;
    while (!test()) {
      if (Date.now() > end) return false;
      await new Promise(r => setTimeout(r, 25));
    }
    return true;
  };
  const joined = await until(() => t.state === "open" || t.state === "error" || t.state === "closed", timeoutMs);
  if (!joined || t.state !== "open") {
    return {ok: false, error: "could not join the relay: " + st.log.slice(-3).join("; "), log: st.log};
  }
  st.joinMs = performance.now() - st.startedAt;
  return {
    ok: true,
    roomKey: key,
    salt: usedSalt || null,
    hostPeer: t.peer,
    cid: t.connectionId(),
    owner: t.owner === true,
    joinMs: Number(st.joinMs.toFixed(1)),
    log: st.log
  };
};

// Step 2: Run peer workload (echo + chunked transfer) and gather WebRTC getStats().
const RUN_PEER = async ({role, mode, expectPath, hostPeer, rounds, payloadBytes, timeoutMs}) => {
  const st = globalThis.__smokePeer, t = st.t;
  const expected = expectPath === "relay" ? ["relay"]
    : expectPath === "turn" ? ["turn"]
    : expectPath === "direct" ? ["direct"]
    : ["direct", "turn"];

  const until = async (test, ms) => {
    const end = Date.now() + ms;
    while (!test()) {
      if (Date.now() > end) return false;
      await new Promise(r => setTimeout(r, 25));
    }
    return true;
  };

  async function collectRtcStats() {
    const pcs = st.trackedPCs;
    const pc = [...pcs].reverse().find(p => p.connectionState === "connected" || p.iceConnectionState === "connected" || p.iceConnectionState === "completed") || pcs[pcs.length - 1];
    if (!pc || typeof pc.getStats !== "function") {
      return {pcCount: pcs.length, iceServers: st.configuredIce, selectedPair: null};
    }
    const report = await pc.getStats();
    const candidates = new Map();
    let selectedPair = null;
    for (const r of report.values()) {
      if (r.type === "local-candidate" || r.type === "remote-candidate") candidates.set(r.id, r);
    }
    for (const r of report.values()) {
      if (r.type === "transport" && r.selectedCandidatePairId) {
        selectedPair = report.get(r.selectedCandidatePairId) || null;
      }
    }
    if (!selectedPair) {
      for (const r of report.values()) {
        if (r.type === "candidate-pair" && (r.nominated || r.selected) && r.state === "succeeded") {
          selectedPair = r; break;
        }
      }
    }
    const pickCand = c => c ? {
      candidateType: c.candidateType || null,
      protocol: c.protocol || null,
      relayProtocol: c.relayProtocol || null,
      address: c.address || c.ip || null,
      port: c.port ?? null
    } : null;
    return {
      pcCount: pcs.length,
      connectionState: pc.connectionState || null,
      iceConnectionState: pc.iceConnectionState || null,
      iceGatheringState: pc.iceGatheringState || null,
      iceServers: st.configuredIce,
      selectedPair: selectedPair ? {
        state: selectedPair.state || null,
        nominated: !!selectedPair.nominated,
        currentRoundTripTimeMs: typeof selectedPair.currentRoundTripTime === "number" ? Number((selectedPair.currentRoundTripTime * 1000).toFixed(2)) : null,
        bytesSent: selectedPair.bytesSent ?? null,
        bytesReceived: selectedPair.bytesReceived ?? null,
        localCandidate: pickCand(candidates.get(selectedPair.localCandidateId)),
        remoteCandidate: pickCand(candidates.get(selectedPair.remoteCandidateId))
      } : null
    };
  }

  t.send("hello", {role});
  const met = await until(() => st.other, timeoutMs);
  if (!met) {
    return {error: "the other peer never arrived", path: null, rtc: t.rtc, stats: t.stats, webrtc: await collectRtcStats(), log: st.log};
  }
  if (role === "guest" && hostPeer && st.other !== hostPeer) {
    return {error: "unexpected host peer " + st.other + " (expected " + hostPeer + ")", path: t.paths().get(st.other) || null, rtc: t.rtc, stats: t.stats, webrtc: await collectRtcStats(), log: st.log};
  }
  t.send("hello", {role});

  if (mode !== "relay") {
    const localReady = await until(() => expected.includes(t.paths().get(st.other)), timeoutMs);
    if (localReady) {
      t.send("ops", {pathReady: true, to: st.other});
      await until(() => st.peerPathReady, timeoutMs);
    }
  }

  if (role === "host") {
    const waitDoneMs = Math.max(60000, rounds * 5000 + timeoutMs + (payloadBytes > 0 ? 30000 : 0));
    const finished = await until(() => st.done, waitDoneMs);
    const pathNow = t.paths().get(st.other) || null;
    const webrtc = await collectRtcStats();
    return {
      error: finished ? null : "timed out waiting for guest to finish",
      peer: t.peer,
      other: st.other,
      owner: t.owner === true,
      path: pathNow,
      echoed: st.echoed,
      bulk: st.bulkReceived,
      rtc: t.rtc,
      stats: t.stats,
      timings: {joinMs: Number(st.joinMs.toFixed(1)), peerMs: st.peerAt ? Number(st.peerAt.toFixed(1)) : null, pathMs: st.pathAt ? Number(st.pathAt.toFixed(1)) : null},
      webrtc,
      log: st.log
    };
  }

  // Guest drives RTT rounds and optional chunked payload transfer.
  const times = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    const pong = new Promise(r => { st.resolveEcho = r; });
    t.send("ops", {ping: i, to: st.other});
    const got = await Promise.race([pong, new Promise(r => setTimeout(() => r(null), 5000))]);
    if (got !== i) {
      return {
        error: "edit " + i + " was not echoed",
        peer: t.peer,
        other: st.other,
        path: t.paths().get(st.other) || null,
        rtc: t.rtc,
        stats: t.stats,
        webrtc: await collectRtcStats(),
        log: st.log
      };
    }
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const rtt = {
    count: times.length,
    min: Number(times[0].toFixed(2)),
    median: Number(times[times.length >> 1].toFixed(2)),
    p90: Number(times[Math.floor(times.length * 0.9)].toFixed(2)),
    p99: Number(times[Math.min(times.length - 1, Math.floor(times.length * 0.99))].toFixed(2)),
    max: Number(times[times.length - 1].toFixed(2))
  };

  let bulk = null;
  if (payloadBytes > 0) {
    const block = "0123456789abcdefWAFFLE-SMOKE-BULK-";
    const payload = block.repeat(Math.ceil(payloadBytes / block.length)).slice(0, payloadBytes);
    const expectedSha = await st.sha256Hex(payload);
    const bulkId = "bulk-" + Date.now();
    const b0 = performance.now();
    const ackPromise = new Promise(r => { st.resolveBulkAck = r; });
    t.send("snapshot", {bulkId, bytes: payload.length, data: payload, to: st.other});
    const ack = await Promise.race([ackPromise, new Promise(r => setTimeout(() => r(null), Math.max(timeoutMs, 30000)))]);
    const transferMs = performance.now() - b0;
    if (!ack || ack.bulkAck !== bulkId) {
      return {error: "chunked transfer timed out (" + payloadBytes + " bytes)", peer: t.peer, other: st.other, path: t.paths().get(st.other) || null, rtt, rtc: t.rtc, stats: t.stats, webrtc: await collectRtcStats(), log: st.log};
    }
    if (ack.bytes !== payloadBytes || ack.sha256 !== expectedSha) {
      return {error: "chunked transfer checksum mismatch", peer: t.peer, other: st.other, path: t.paths().get(st.other) || null, rtt, rtc: t.rtc, stats: t.stats, webrtc: await collectRtcStats(), log: st.log};
    }
    bulk = {
      bytes: payloadBytes,
      sha256: expectedSha,
      transferMs: Number(transferMs.toFixed(1)),
      mbps: Number(((payloadBytes * 8) / (Math.max(transferMs, 0.1) * 1000)).toFixed(2))
    };
  }

  const pathNow = t.paths().get(st.other) || null;
  const webrtc = await collectRtcStats();
  const doneAck = new Promise(r => { st.resolveDoneAck = r; });
  t.send("ops", {done: true, to: st.other});
  await Promise.race([doneAck, new Promise(r => setTimeout(r, 2000))]);

  return {
    error: null,
    peer: t.peer,
    other: st.other,
    path: pathNow,
    rtt,
    bulk,
    rtc: t.rtc,
    stats: t.stats,
    timings: {joinMs: Number(st.joinMs.toFixed(1)), peerMs: st.peerAt ? Number(st.peerAt.toFixed(1)) : null, pathMs: st.pathAt ? Number(st.pathAt.toFixed(1)) : null},
    webrtc,
    log: st.log
  };
};

(async () => {
  const pw = playwright(), server = await serve(), base = "http://127.0.0.1:" + server.address().port + "/";
  const engine = pw[browserKind];
  if (!engine) failUsage("Playwright engine not available: " + browserKind);
  const launchOpts = {headless: true};
  if (browserKind === "chromium") {
    launchOpts.executablePath = chromePath();
    launchOpts.args = ["--no-first-run"];
    if (disableMdns) launchOpts.args.unshift("--disable-features=WebRtcHideLocalIpsWithMdns");
  }
  const browser = await engine.launch(launchOpts);
  let exitCode = 1;
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(base);
    let result;
    try {
      const joined = await page.evaluate(CONNECT_PEER, {
        relay,
        role,
        mode,
        roomKey: roomKeyArg,
        salt: saltArg,
        noSalt,
        hostToken,
        iceFilter,
        timeoutMs
      });
      if (!joined.ok) {
        result = {event: "result", role, relay, mode, expectPath, ok: false, error: joined.error, log: joined.log};
      } else {
        if (role === "host") {
          const readyEvent = {
            event: "ready",
            role: "host",
            relay,
            mode,
            roomKey: joined.roomKey,
            salt: joined.salt,
            hostPeer: joined.hostPeer,
            cid: joined.cid,
            owner: joined.owner,
            joinMs: joined.joinMs
          };
          process.stdout.write(JSON.stringify(readyEvent) + "\n");
        }
        const run = await page.evaluate(RUN_PEER, {
          role,
          mode,
          expectPath,
          hostPeer: hostPeerArg,
          rounds,
          payloadBytes,
          timeoutMs
        });
        const expected = expectPath === "relay" ? ["relay"]
          : expectPath === "turn" ? ["turn"]
          : expectPath === "direct" ? ["direct"]
          : ["direct", "turn"];
        const pathOk = expected.includes(run.path);
        const directOk = expectPath === "relay" || (run.stats?.direct || 0) >= rounds;
        const roundsOk = role === "guest" ? run.rtt?.count === rounds : (run.echoed || 0) >= rounds;
        const bulkOk = payloadBytes === 0 || (run.bulk && run.bulk.bytes === payloadBytes);
        const ok = !run.error && pathOk && directOk && roundsOk && bulkOk;
        const failReason = run.error ||
          (!pathOk ? "path " + (run.path || "none") + " did not match expected " + expectPath :
           !directOk ? "expected WebRTC traffic (stats.direct=" + (run.stats?.direct || 0) + " < " + rounds + ")" :
           !roundsOk ? "incomplete echo rounds" :
           !bulkOk ? "missing chunked payload verification" : null);
        result = {
          event: "result",
          role,
          relay,
          mode,
          iceFilter,
          expectPath,
          ok,
          error: failReason,
          ...run
        };
      }
    } finally {
      await page.evaluate(() => globalThis.__smokePeer?.t?.close()).catch(e => { /* best-effort teardown */ void e; });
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
