"use strict";
// Shared harness primitives for scripts/collab-smoke.cjs and scripts/collab-smoke-peer.cjs:
// Playwright bootstrap, local secure-context page server, event-driven CONNECT_PEER / RUN_PEER
// routines, WebRTC getStats() collection, and peer result grading.
const http = require("node:http"), fs = require("node:fs"), path = require("node:path");

const APP = path.resolve(__dirname, "..", "..", "app");
const DEFAULT_SUITE = "v6-mlkem768-mldsa65";
const VALID_SUITES = [DEFAULT_SUITE, "v5-aes256-ecdsa"];

function opt(args, name, fallback) {
  const flag = "--" + name, prefix = flag + "=";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === flag) return i + 1 < args.length ? args[i + 1] : fallback;
    if (a.startsWith(prefix)) return a.slice(prefix.length);
  }
  return fallback;
}

function parseSuite(args) {
  const hasFlag = args.some(a => a === "--suite" || a.startsWith("--suite="));
  if (!hasFlag) return {suite: DEFAULT_SUITE};
  const raw = opt(args, "suite", "");
  if (!VALID_SUITES.includes(raw)) return {error: "--suite must be " + VALID_SUITES.join(" or ")};
  return {suite: raw};
}

function parseMdns(args, defaultMode = "off") {
  const raw = opt(args, "mdns", null);
  if (raw !== null) {
    const v = String(raw).toLowerCase();
    if (v !== "on" && v !== "off") return {error: "--mdns must be on or off"};
    return {mdns: v};
  }
  if (args.includes("--keep-mdns")) return {mdns: "on"};
  if (args.includes("--disable-mdns")) return {mdns: "off"};
  return {mdns: defaultMode};
}

function defaultExpectPath(mode) {
  return mode === "relay" ? "relay" : mode === "turn" ? "turn" : "webrtc";
}

function parseCommonOptions(args, defaults = {}) {
  const hostToken = opt(args, "host-token", process.env.WAFFLE_HOST_TOKEN || process.env.ATRIUM_HOST_TOKEN || "") || undefined;
  const defaultRounds = defaults.rounds ?? 20;
  const rounds = Math.max(1, Number(opt(args, "rounds", String(defaultRounds))) || defaultRounds);
  const payloadBytesArg = opt(args, "payload-bytes", null);
  const payloadBytes = payloadBytesArg === null
    ? (defaults.payloadBytes ?? 0)
    : (/^\d+$/.test(String(payloadBytesArg).trim()) ? Number(payloadBytesArg) : NaN);
  const iceFilter = opt(args, "ice-filter", "") || null;
  const {suite, error: suiteError} = parseSuite(args);
  const browserKind = opt(args, "browser", "chromium");
  const defaultTimeout = defaults.timeoutMs ?? 15000;
  const timeoutMs = Math.max(2000, Number(opt(args, "timeout-ms", String(defaultTimeout))) || defaultTimeout);
  const {mdns, error: mdnsError} = parseMdns(args, defaults.mdns ?? "off");
  const asJSON = args.includes("--json");

  let error = null;
  if (iceFilter && !["udp", "tcp", "tls"].includes(iceFilter)) error = "--ice-filter must be udp, tcp, or tls";
  else if (suiteError) error = suiteError;
  else if (!["chromium", "webkit"].includes(browserKind)) error = "--browser must be chromium or webkit";
  else if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 0 || payloadBytes > 7 * 1024 * 1024) error = "--payload-bytes must be between 0 and 7340032";
  else if (mdnsError) error = mdnsError;
  return {hostToken, rounds, payloadBytes, iceFilter, suite, browserKind, mdns, timeoutMs, asJSON, error};
}

function expectedPaths(expectPath) {
  return expectPath === "relay" ? ["relay"]
    : expectPath === "turn" ? ["turn"]
    : expectPath === "direct" ? ["direct"]
    : ["direct", "turn"];
}

function playwright(caller = "collab-smoke") {
  for (const name of ["playwright", "playwright-core"]) {
    try { return require(name); } catch { /* silent: probe */ }
  }
  console.error(caller + ": install playwright-core (or set NODE_PATH to a node_modules that has it)");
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

async function collectRtcStats(trackedPCs, configuredIce) {
  const pcs = Array.isArray(trackedPCs) ? trackedPCs : [];
  const pc = [...pcs].reverse().find(p =>
    p.connectionState === "connected" || p.iceConnectionState === "connected" || p.iceConnectionState === "completed"
  ) || pcs[pcs.length - 1];
  if (!pc || typeof pc.getStats !== "function") {
    return {pcCount: pcs.length, iceServers: configuredIce || [], selectedPair: null};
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
        selectedPair = r;
        break;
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
    iceServers: configuredIce || [],
    selectedPair: selectedPair ? {
      state: selectedPair.state || null,
      nominated: !!selectedPair.nominated,
      currentRoundTripTimeMs: typeof selectedPair.currentRoundTripTime === "number"
        ? Number((selectedPair.currentRoundTripTime * 1000).toFixed(2)) : null,
      bytesSent: selectedPair.bytesSent ?? null,
      bytesReceived: selectedPair.bytesReceived ?? null,
      localCandidate: pickCand(candidates.get(selectedPair.localCandidateId)),
      remoteCandidate: pickCand(candidates.get(selectedPair.remoteCandidateId))
    } : null
  };
}

// Local 127.0.0.1 page (a secure context for Web Crypto and WebRTC) serving base64, deflate-raw,
// noble post-quantum primitives, access policy, transport, v6 PQ crypto suite, and helpers.
function serve() {
  const scripts = [
    ["/base64.js", path.join(APP, "shared/encoding-crypto/base64.js")],
    ["/zip.js", path.join(APP, "shared/encoding-crypto/zip.js")],
    ["/zipjs-deflate.js", path.join(APP, "shared/encoding-crypto/vendor/zipjs-deflate.js")],
    ["/deflate-raw.js", path.join(APP, "shared/encoding-crypto/deflate-raw.js")],
    ["/noble.js", path.join(APP, "shared/encoding-crypto/vendor/noble.js")],
    ["/collab-access-policy.js", path.join(APP, "packages/collab-ui/collab-access-policy.js")],
    ["/collab-transport.js", path.join(APP, "packages/collab-ui/collab-transport.js")],
    ["/collab-crypto-pq.js", path.join(APP, "packages/collab-ui/collab-crypto-pq.js")]
  ];
  const fileMap = new Map(scripts.map(([u, f]) => [u, fs.readFileSync(f)]));
  const page = "<!doctype html><meta charset=utf-8><title>Waffle collab smoke</title>" +
    scripts.map(([u]) => `<script src=${u}></script>`).join("") +
    "<script src=/smoke-helpers.js></script>";
  const helpersSrc = '"use strict";\nglobalThis.__smokeCollectRtcStats = ' + collectRtcStats.toString() + ";\n";
  const server = http.createServer((req, res) => {
    if (req.url === "/") { res.writeHead(200, {"content-type": "text/html"}); res.end(page); return; }
    const body = fileMap.get(req.url);
    if (body) { res.writeHead(200, {"content-type": "text/javascript"}); res.end(body); return; }
    if (req.url === "/smoke-helpers.js") { res.writeHead(200, {"content-type": "text/javascript"}); res.end(helpersSrc); return; }
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, "127.0.0.1", () => r(server)));
}

async function launchBrowser({browserKind = "chromium", mdns = "off", caller = "collab-smoke"} = {}) {
  const pw = playwright(caller);
  const engine = pw[browserKind];
  if (!engine) {
    console.error(caller + ": Playwright engine not available: " + browserKind);
    process.exit(2);
  }
  const launchOpts = {headless: true};
  if (browserKind === "chromium") {
    launchOpts.executablePath = chromePath();
    launchOpts.args = ["--no-first-run"];
    if (mdns === "off") launchOpts.args.unshift("--disable-features=WebRtcHideLocalIpsWithMdns");
  }
  return engine.launch(launchOpts);
}

async function closePeerPage(page) {
  await page.evaluate(() => globalThis.__smokePeer?.t?.close()).catch(() => {}); // silent: best-effort-cleanup
}

// Step 1 (page.evaluate): wrap RTCPeerConnection + WebSocket telemetry and join the relay.
const CONNECT_PEER = async ({relay, role, mode, roomKey, salt, noSalt, hostToken, iceFilter, suite, timeoutMs}) => {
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

  const framing = {relayBin: false, binarySent: 0, binaryReceived: 0};
  const NativeWS = globalThis.WebSocket;
  if (typeof NativeWS === "function") {
    const WrappedWS = function SmokeWebSocket(...wsArgs) {
      const ws = new NativeWS(...wsArgs);
      const origSend = ws.send.bind(ws);
      ws.send = data => {
        if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) framing.binarySent++;
        return origSend(data);
      };
      ws.addEventListener("message", ev => {
        if (ev.data instanceof ArrayBuffer || ArrayBuffer.isView(ev.data)) {
          framing.binaryReceived++;
        } else if (typeof ev.data === "string" && ev.data.includes('"joined"')) {
          try {
            const msg = JSON.parse(ev.data);
            if (msg && msg.t === "joined" && Number(msg.bin) >= 1) framing.relayBin = true;
          } catch { /* silent: probe */ }
        }
      });
      return ws;
    };
    WrappedWS.prototype = NativeWS.prototype;
    for (const k of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) WrappedWS[k] = NativeWS[k];
    globalThis.WebSocket = WrappedWS;
  }

  const enc = new TextEncoder();
  const sha256Hex = async str => {
    const buf = await crypto.subtle.digest("SHA-256", enc.encode(str));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
  };

  // Event-driven waiter resolved directly from onState/onMessage (no 25 ms polling jitter).
  const waiters = new Set();
  const notify = () => {
    for (const w of [...waiters]) {
      if (w.check()) {
        waiters.delete(w);
        clearTimeout(w.timer);
        w.resolve(true);
      }
    }
  };
  const waitFor = (check, ms) => {
    if (check()) return Promise.resolve(true);
    return new Promise(resolve => {
      const w = {check, resolve, timer: null};
      w.timer = setTimeout(() => { waiters.delete(w); resolve(false); }, ms);
      waiters.add(w);
    });
  };

  const resolvedSuite = suite || "v6-mlkem768-mldsa65";
  const st = {
    role,
    mode,
    suite: resolvedSuite,
    roomKey: key,
    salt: usedSalt || null,
    other: null,
    peerPathReady: false,
    peerAborted: null,
    peerAt: null,
    pathAt: null,
    echoed: 0,
    bulkReceived: null,
    guestWorkload: null,
    doneEvent: null,
    resolveEcho: null,
    resolveBulkAck: null,
    resolveDoneAck: null,
    trackedPCs,
    configuredIce,
    framing,
    sha256Hex,
    waitFor,
    notify,
    log: [],
    startedAt: performance.now()
  };

  const recordWorkload = body => {
    if (!body || typeof body !== "object") return;
    const r = Number.isInteger(body.rounds) && body.rounds >= 1 ? body.rounds : null;
    const p = Number.isInteger(body.payloadBytes) && body.payloadBytes >= 0 ? body.payloadBytes : null;
    if (r !== null || p !== null) {
      st.guestWorkload = {
        rounds: r !== null ? r : (st.guestWorkload?.rounds ?? null),
        payloadBytes: p !== null ? p : (st.guestWorkload?.payloadBytes ?? null)
      };
    }
  };

  let t;
  try {
    t = await T.connect({
      url: relay,
      roomKey: key,
      salt: usedSalt || undefined,
      suite: resolvedSuite,
      path: mode,
      hostToken: role === "host" ? hostToken : undefined,
      owner: role === "host" ? "smoke-owner-" + key : undefined,
      onMessage(kind, body, from) {
        if (kind === "hello") {
          if (!st.other) { st.other = from; st.peerAt = performance.now() - st.startedAt; }
          if (role === "host") recordWorkload(body);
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
            notify();
          }).catch(err => {
            st.log.push("bulk-hash-error " + err.message);
            notify();
          });
        } else if (kind === "ops" && body?.bulkAck && role === "guest") {
          st.resolveBulkAck?.(body);
        } else if (kind === "ops" && body?.done === true && role === "host") {
          recordWorkload(body);
          st.doneEvent = {from, rounds: body.rounds, payloadBytes: body.payloadBytes};
        } else if (kind === "ops" && body?.abort) {
          st.peerAborted = String(body.abort);
        } else if (kind === "ops" && body?.pathReady === true) {
          st.peerPathReady = true;
        } else if (kind === "ops" && body?.doneAck === true && role === "guest") {
          st.resolveDoneAck?.();
        }
        notify();
      },
      onState(s, d) {
        st.log.push(s + (d && typeof d === "object" ? " " + JSON.stringify(d) : d !== undefined ? " " + d : ""));
        if (s === "path" && !st.pathAt) st.pathAt = performance.now() - st.startedAt;
        notify();
      }
    });
  } catch (err) {
    return {ok: false, error: err?.message || String(err), log: st.log};
  }
  st.t = t;
  globalThis.__smokePeer = st;

  const joined = await waitFor(() => t.state === "open" || t.state === "error" || t.state === "closed", timeoutMs);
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
    suite: t.suite || st.suite,
    relayBin: framing.relayBin,
    joinMs: Number(st.joinMs.toFixed(1)),
    log: st.log
  };
};

// Step 2 (page.evaluate): negotiate workload, verify path, run echo + chunked transfer, capture stats.
const RUN_PEER = async ({role, mode, expectPath, hostPeer, rounds, payloadBytes, timeoutMs}) => {
  const st = globalThis.__smokePeer, t = st.t;
  const expected = expectPath === "relay" ? ["relay"]
    : expectPath === "turn" ? ["turn"]
    : expectPath === "direct" ? ["direct"]
    : ["direct", "turn"];
  const collect = () => globalThis.__smokeCollectRtcStats(st.trackedPCs, st.configuredIce);
  const timings = () => ({
    joinMs: Number(st.joinMs.toFixed(1)),
    peerMs: st.peerAt ? Number(st.peerAt.toFixed(1)) : null,
    pathMs: st.pathAt ? Number(st.pathAt.toFixed(1)) : null
  });
  const notifyAbort = async reason => {
    if (!st.other) return;
    await Promise.race([
      t.send("ops", {abort: reason, to: st.other}),
      new Promise(r => setTimeout(r, 500))
    ]).catch(() => {}); // silent: best-effort-cleanup
  };
  const fail = async (error, extra = {}) => ({
    error,
    peer: t.peer,
    other: st.other,
    owner: role === "host" ? t.owner === true : undefined,
    suite: t.suite || st.suite,
    path: st.other ? (t.paths().get(st.other) || null) : null,
    rtc: t.rtc,
    stats: {...t.stats},
    framing: {...st.framing},
    timings: timings(),
    webrtc: await collect(),
    log: st.log,
    ...extra
  });

  const helloBody = role === "guest" ? {role, rounds, payloadBytes} : {role};
  t.send("hello", helloBody);
  const met = await st.waitFor(() => st.other !== null || st.peerAborted !== null, timeoutMs);
  if (st.peerAborted) return fail("peer aborted: " + st.peerAborted);
  if (!met) return fail("the other peer never arrived");
  if (role === "guest" && hostPeer && st.other !== hostPeer) {
    await notifyAbort("host_peer_mismatch");
    return fail("unexpected host peer " + st.other + " (expected " + hostPeer + ")");
  }
  t.send("hello", helloBody);

  if (mode !== "relay") {
    const localReady = await st.waitFor(
      () => expected.includes(t.paths().get(st.other)) || st.peerAborted !== null,
      timeoutMs
    );
    if (st.peerAborted) return fail("peer aborted: " + st.peerAborted);
    if (!localReady) {
      await notifyAbort("path_timeout");
      return fail("timed out waiting for expected path (" + expected.join(" or ") + "); got " + (t.paths().get(st.other) || "none"));
    }
    t.send("ops", {pathReady: true, to: st.other});
    const peerReady = await st.waitFor(() => st.peerPathReady || st.peerAborted !== null, timeoutMs);
    if (st.peerAborted) return fail("peer aborted: " + st.peerAborted);
    if (!peerReady) {
      await notifyAbort("peer_path_timeout");
      return fail("timed out waiting for peer pathReady");
    }
  }

  if (role === "host") {
    const effRounds0 = st.guestWorkload?.rounds ?? rounds;
    const effPayload0 = st.guestWorkload?.payloadBytes ?? payloadBytes;
    const waitDoneMs = Math.max(60000, effRounds0 * 5000 + timeoutMs + (effPayload0 > 0 ? 30000 : 0));
    const finished = await st.waitFor(() => st.doneEvent !== null || st.peerAborted !== null, waitDoneMs);
    // Capture path, WebRTC stats, and counters BEFORE sending doneAck so fast guest teardown cannot race.
    const pathNow = t.paths().get(st.other) || null;
    const webrtc = await collect();
    const statsNow = {...t.stats};
    const effRounds = st.guestWorkload?.rounds ?? rounds;
    const effPayload = st.guestWorkload?.payloadBytes ?? payloadBytes;
    if (finished && st.doneEvent) {
      await t.send("ops", {doneAck: true, to: st.doneEvent.from || st.other});
      await new Promise(r => setTimeout(r, 50));
    }
    return {
      error: st.peerAborted ? "peer aborted: " + st.peerAborted : (finished ? null : "timed out waiting for guest to finish"),
      peer: t.peer,
      other: st.other,
      owner: t.owner === true,
      suite: t.suite || st.suite,
      path: pathNow,
      echoed: st.echoed,
      bulk: st.bulkReceived,
      workload: {rounds: effRounds, payloadBytes: effPayload},
      rtc: t.rtc,
      stats: statsNow,
      framing: {...st.framing},
      timings: timings(),
      webrtc,
      log: st.log
    };
  }

  const times = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    const pong = new Promise(r => { st.resolveEcho = r; });
    t.send("ops", {ping: i, to: st.other});
    let echoTimer;
    const got = await Promise.race([pong, new Promise(r => { echoTimer = setTimeout(() => r(null), 5000); })]);
    clearTimeout(echoTimer);
    st.resolveEcho = null;
    if (got !== i) {
      await notifyAbort("echo_timeout");
      return fail("edit " + i + " was not echoed", {workload: {rounds, payloadBytes}});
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
    let bulkTimer;
    const ack = await Promise.race([ackPromise, new Promise(r => { bulkTimer = setTimeout(() => r(null), Math.max(timeoutMs, 30000)); })]);
    clearTimeout(bulkTimer);
    st.resolveBulkAck = null;
    const transferMs = performance.now() - b0;
    if (!ack || ack.bulkAck !== bulkId) {
      await notifyAbort("bulk_timeout");
      return fail("chunked transfer timed out (" + payloadBytes + " bytes)", {rtt, workload: {rounds, payloadBytes}});
    }
    if (ack.bytes !== payloadBytes || ack.sha256 !== expectedSha) {
      await notifyAbort("bulk_checksum_mismatch");
      return fail("chunked transfer checksum mismatch", {rtt, workload: {rounds, payloadBytes}});
    }
    bulk = {
      bytes: payloadBytes,
      sha256: expectedSha,
      transferMs: Number(transferMs.toFixed(1)),
      mbps: Number(((payloadBytes * 8) / (Math.max(transferMs, 0.1) * 1000)).toFixed(2))
    };
  }

  const pathNow = t.paths().get(st.other) || null;
  const webrtc = await collect();
  const doneAck = new Promise(r => { st.resolveDoneAck = r; });
  await t.send("ops", {done: true, rounds, payloadBytes, to: st.other});
  let doneTimer;
  await Promise.race([doneAck, new Promise(r => { doneTimer = setTimeout(r, 5000); })]);
  clearTimeout(doneTimer);
  st.resolveDoneAck = null;

  return {
    error: null,
    peer: t.peer,
    other: st.other,
    suite: t.suite || st.suite,
    path: pathNow,
    rtt,
    bulk,
    workload: {rounds, payloadBytes},
    rtc: t.rtc,
    stats: {...t.stats},
    framing: {...st.framing},
    timings: timings(),
    webrtc,
    log: st.log
  };
};

function gradePeerResult(run, {role, mode, expectPath, rounds, payloadBytes, iceFilter}) {
  const expected = expectedPaths(expectPath);
  const expectedRounds = role === "host" && Number.isInteger(run.workload?.rounds) ? run.workload.rounds : rounds;
  const expectedPayloadBytes = role === "host" && Number.isInteger(run.workload?.payloadBytes) ? run.workload.payloadBytes : payloadBytes;
  const pathOk = expected.includes(run.path);
  const directOk = expectPath === "relay" || (run.stats?.direct || 0) >= expectedRounds;
  const roundsOk = role === "guest" ? run.rtt?.count === expectedRounds : (run.echoed || 0) >= expectedRounds;
  const bulkOk = expectedPayloadBytes === 0 || (run.bulk && run.bulk.bytes === expectedPayloadBytes);

  const flatIce = (run.webrtc?.iceServers || []).flat(2).filter(Boolean);
  const iceServersOk = !iceFilter || mode === "relay" || flatIce.length > 0;
  const localCand = run.webrtc?.selectedPair?.localCandidate || null;
  const needRelayProto = !!iceFilter && mode !== "relay" &&
    (mode === "turn" || expectPath === "turn" || localCand?.candidateType === "relay");
  const actualRelayProto = localCand?.relayProtocol ? String(localCand.relayProtocol).toLowerCase() : null;
  const relayProtoOk = !needRelayProto || actualRelayProto === iceFilter;

  const ok = !run.error && pathOk && directOk && roundsOk && bulkOk && iceServersOk && relayProtoOk;
  const error = run.error ||
    (!pathOk ? "path " + (run.path || "none") + " did not match expected " + expectPath :
     !directOk ? "expected WebRTC traffic (stats.direct=" + (run.stats?.direct || 0) + " < " + expectedRounds + ")" :
     !roundsOk ? "incomplete echo rounds" :
     !bulkOk ? "missing chunked payload verification" :
     !iceServersOk ? "--ice-filter " + iceFilter + " matched no ICE servers from relay" :
     !relayProtoOk ? "--ice-filter " + iceFilter + " did not match localCandidate.relayProtocol (" + (actualRelayProto || "none") + ")" : null);
  return {ok, error, expectedRounds, expectedPayloadBytes};
}

module.exports = {
  DEFAULT_SUITE, VALID_SUITES, opt, parseSuite, parseMdns, defaultExpectPath, parseCommonOptions,
  expectedPaths, playwright, chromePath,
  collectRtcStats, serve, launchBrowser, closePeerPage,
  CONNECT_PEER, RUN_PEER, gradePeerResult
};
