#!/usr/bin/env node
"use strict";
// Live-session smoke test against a relay: two headless Chromium editors join one room with the
// real transport (app/packages/collab-ui/collab-transport.js), exchange edits, and verify that both
// peers reach the expected path for each requested mode.
//
//   node scripts/collab-smoke.cjs wss://collab.example.org [--host-token TOKEN] [--modes auto,turn,relay] [--rounds 20] [--timeout-ms 15000] [--json]
//   python3 scripts/collab-smoke.py ...   (finds Node and Playwright for you)
//
// Modes: auto (WebRTC, direct when possible), turn (WebRTC through TURN only), relay (WebSocket relay
// only). Needs playwright-core (or playwright) and Chrome/Chromium (CHROME=/path, else the system
// Chrome, else Playwright's own). Exits 1 when ANY requested mode fails on either peer.
const http = require("node:http"), fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("usage: collab-smoke.cjs ws(s)://relay [--host-token TOKEN] [--modes auto,turn,relay] [--rounds 20] [--timeout-ms 15000] [--keep-mdns] [--json]");
  process.exit(0);
}
const relay = args.find(a => /^wss?:\/\//i.test(a));
const opt = (name, d) => { const i = args.indexOf("--" + name); return i >= 0 ? args[i + 1] : d; };
if (!relay) {
  console.error("usage: collab-smoke.cjs ws(s)://relay [--host-token TOKEN] [--modes auto,turn,relay] [--rounds 20] [--timeout-ms 15000] [--json]");
  process.exit(2);
}
const hostToken = opt("host-token", process.env.WAFFLE_HOST_TOKEN || process.env.ATRIUM_HOST_TOKEN || "") || undefined;
const modes = opt("modes", "auto,turn,relay").split(",").filter(Boolean);
const rounds = Math.max(1, +opt("rounds", 20) || 20);
const timeoutMs = Math.max(2000, +opt("timeout-ms", 15000) || 15000);
const keepMdns = args.includes("--keep-mdns");
const asJSON = args.includes("--json");
const APP = path.resolve(__dirname, "..", "app");

function playwright() {
  for (const name of ["playwright", "playwright-core"]) {
    try { return require(name); } catch { /* try next package */ }
  }
  console.error("collab-smoke: install playwright-core (or set NODE_PATH to a node_modules that has it)");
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
// A page on 127.0.0.1 (a secure context for Web Crypto and WebRTC) with base64 + transport.
function serve() {
  const page = "<!doctype html><meta charset=utf-8><title>Waffle collab smoke</title>" +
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

// Step 1 in each page: join the relay deterministically before starting the second peer.
const CONNECT = async ({relay, roomKey, salt, mode, role, hostToken, timeoutMs}) => {
  const T = globalThis.WaffleCollabTransport;
  if (!T) return {ok: false, error: "WaffleCollabTransport failed to load", log: []};
  const state = {
    role,
    other: null,
    peerPathReady: false,
    done: false,
    resolveEcho: null,
    resolveDoneAck: null,
    echoed: 0,
    log: []
  };
  const t0 = performance.now();
  const t = await T.connect({
    url: relay,
    roomKey,
    salt,
    path: mode,
    hostToken: role === "ping" ? hostToken : undefined,
    owner: role === "ping" ? "smoke-owner-" + roomKey : undefined,
    onMessage(kind, body, from) {
      if (kind === "hello") {
        if (!state.other) state.other = from;
      } else if (kind === "ops" && body?.ping !== undefined && role === "echo") {
        state.echoed++;
        t.send("ops", {pong: body.ping, to: from});
      } else if (kind === "ops" && body?.pong !== undefined && role === "ping") {
        state.resolveEcho?.(body.pong);
      } else if (kind === "ops" && body?.done === true && role === "echo") {
        state.done = true;
        t.send("ops", {doneAck: true, to: from});
      } else if (kind === "ops" && body?.pathReady === true) {
        state.peerPathReady = true;
      } else if (kind === "ops" && body?.doneAck === true && role === "ping") {
        state.resolveDoneAck?.();
      }
    },
    onState(s, d) {
      state.log.push(s + (d && typeof d === "object" ? " " + JSON.stringify(d) : d !== undefined ? " " + d : ""));
    }
  });
  state.t = t;
  globalThis.__smoke = state;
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
    return {ok: false, error: "could not join the relay: " + state.log.slice(-3).join("; "), log: state.log};
  }
  return {
    ok: true,
    peer: t.peer,
    cid: t.connectionId(),
    owner: t.owner === true,
    joinMs: performance.now() - t0,
    log: state.log
  };
};

// Step 2 in each page: exchange hello, wait for expected path, run echo rounds, verify both sides.
const RUN = async ({mode, role, rounds, hostPeer, timeoutMs}) => {
  const state = globalThis.__smoke, t = state.t;
  const wantPaths = mode === "relay" ? ["relay"] : mode === "turn" ? ["turn"] : ["direct", "turn"];
  const until = async (test, ms) => {
    const end = Date.now() + ms;
    while (!test()) {
      if (Date.now() > end) return false;
      await new Promise(r => setTimeout(r, 25));
    }
    return true;
  };
  t.send("hello", {role});
  const met = await until(() => state.other, timeoutMs);
  if (!met) return {error: "the other editor never arrived", log: state.log, stats: t.stats};
  if (hostPeer && state.other !== hostPeer) {
    return {error: "unexpected host peer " + state.other + " (expected " + hostPeer + ")", log: state.log, stats: t.stats};
  }
  t.send("hello", {role});
  if (mode !== "relay") {
    const localReady = await until(() => wantPaths.includes(t.paths().get(state.other)), timeoutMs);
    if (localReady) {
      t.send("ops", {pathReady: true, to: state.other});
      await until(() => state.peerPathReady, timeoutMs);
    }
  }
  if (role === "echo") {
    const waitMs = Math.max(60000, rounds * 5000 + timeoutMs);
    await until(() => state.done || globalThis.smokeDone, waitMs);
    return {
      path: t.paths().get(state.other) || null,
      echoed: state.echoed,
      rtc: t.rtc,
      stats: t.stats,
      log: state.log
    };
  }
  const times = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    const pong = new Promise(r => { state.resolveEcho = r; });
    t.send("ops", {ping: i, to: state.other});
    const got = await Promise.race([pong, new Promise(r => setTimeout(() => r(null), 5000))]);
    if (got !== i) {
      return {
        error: "edit " + i + " was not echoed",
        path: t.paths().get(state.other) || null,
        rtc: t.rtc,
        stats: t.stats,
        log: state.log
      };
    }
    times.push(performance.now() - t0);
  }
  const doneAck = new Promise(r => { state.resolveDoneAck = r; });
  t.send("ops", {done: true, to: state.other});
  await Promise.race([doneAck, new Promise(r => setTimeout(r, 1500))]);
  times.sort((a, b) => a - b);
  return {
    path: t.paths().get(state.other) || null,
    median: times[times.length >> 1],
    p90: times[Math.floor(times.length * 0.9)],
    p99: times[Math.min(times.length - 1, Math.floor(times.length * 0.99))],
    rtc: t.rtc,
    stats: t.stats,
    log: state.log
  };
};

(async () => {
  const {chromium} = playwright(), server = await serve(), base = "http://127.0.0.1:" + server.address().port + "/";
  const launchArgs = ["--no-first-run"];
  if (!keepMdns) launchArgs.unshift("--disable-features=WebRtcHideLocalIpsWithMdns");
  const browser = await chromium.launch({executablePath: chromePath(), headless: true, args: launchArgs});
  const results = {};
  let failed = false;
  try {
    for (const mode of modes) {
      const expected = mode === "relay" ? ["relay"] : mode === "turn" ? ["turn"] : ["direct", "turn"];
      const {roomKey, salt} = await (async () => {
        const p = await browser.newPage();
        await p.goto(base);
        const vals = await p.evaluate(() => ({
          roomKey: WaffleCollabTransport.newRoomKey(),
          salt: WaffleCollabTransport.newSalt()
        }));
        await p.close();
        return vals;
      })();
      const [a, b] = await Promise.all([browser.newContext(), browser.newContext()]);
      const [pa, pb] = await Promise.all([a.newPage(), b.newPage()]);
      await Promise.all([pa.goto(base), pb.goto(base)]);
      let ping, other;
      try {
        // Host joins first and becomes room owner (vouching for guest TURN) before guest connects.
        const hostJoin = await pa.evaluate(CONNECT, {relay, roomKey, salt, mode, role: "ping", hostToken, timeoutMs});
        if (!hostJoin.ok) {
          ping = {error: "host " + hostJoin.error, log: hostJoin.log};
          other = {error: "skipped (host failed to join)"};
        } else {
          const guestJoin = await pb.evaluate(CONNECT, {relay, roomKey, salt, mode, role: "echo", hostToken: undefined, timeoutMs});
          if (!guestJoin.ok) {
            ping = {error: "guest " + guestJoin.error, log: hostJoin.log};
            other = {error: guestJoin.error, log: guestJoin.log};
          } else {
            const pingRun = pa.evaluate(RUN, {mode, role: "ping", rounds, hostPeer: null, timeoutMs});
            const echoRun = pb.evaluate(RUN, {mode, role: "echo", rounds, hostPeer: hostJoin.peer, timeoutMs});
            ping = await pingRun;
            await pb.evaluate(() => { globalThis.smokeDone = true; }).catch(e => { /* page already closed */ void e; });
            other = await echoRun;
            ping.joinMs = hostJoin.joinMs;
            ping.owner = hostJoin.owner;
          }
        }
      } finally {
        await Promise.all([
          pa.evaluate(() => globalThis.__smoke?.t?.close()),
          pb.evaluate(() => globalThis.__smoke?.t?.close())
        ]).catch(e => { /* best-effort teardown */ void e; });
        await Promise.all([a.close(), b.close()]);
      }
      const pingDirectOk = mode === "relay" || (ping.stats?.direct || 0) >= rounds;
      const echoDirectOk = mode === "relay" || (other.stats?.direct || 0) >= rounds;
      const pingOk = !ping.error && expected.includes(ping.path) && pingDirectOk;
      const echoOk = !other.error && expected.includes(other.path) && echoDirectOk;
      const ok = pingOk && echoOk;
      results[mode] = {
        ...ping,
        ok,
        echo: {path: other.path || null, echoed: other.echoed || 0, stats: other.stats || null, error: other.error || null}
      };
      if (!ok) failed = true;
      if (!asJSON) {
        const label = {auto: "WebRTC (auto)", turn: "WebRTC via TURN only", relay: "relay only"}[mode] || mode;
        if (ping.error || other.error) {
          console.log("FAIL  %s: %s%s", label, ping.error || ("echo: " + other.error),
            ping.path || other.path ? " (paths host=" + (ping.path || "none") + ", guest=" + (other.path || "none") + ")" : "");
        } else {
          const detail = ok
            ? ""
            : " (expected " + expected.join(" or ") + "; host=" + ping.path + " direct=" + (ping.stats?.direct || 0) +
              ", guest=" + other.path + " direct=" + (other.stats?.direct || 0) + ")";
          console.log("%s  %s: paths host=%s guest=%s, round trip median %s ms, p90 %s ms over %d edits%s",
            ok ? "ok  " : "FAIL", label, ping.path, other.path,
            ping.median.toFixed(1), ping.p90.toFixed(1), rounds, detail);
        }
        if (!ok && mode === "turn") console.log("      TURN: is coturn running and are 3478/udp+tcp, 5349/tcp and 49152-49999/udp open? (sudo waffle-collab turn-test)");
        if (process.env.SMOKE_VERBOSE) console.log("      " + [...(ping.log || []), "echo side: " + (other.path || other.error) + " " + JSON.stringify(other.log || [])].join("\n      "));
      }
    }
  } finally {
    await browser.close();
    server.close();
  }
  if (asJSON) console.log(JSON.stringify(results, null, 2));
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error("collab-smoke:", e.message); process.exit(1); });
