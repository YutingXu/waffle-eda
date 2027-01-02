#!/usr/bin/env node
"use strict";
// Live-session smoke test against a relay: two headless browser editors join one room with the
// real transport (app/packages/collab-ui/collab-transport.js), exchange edits, and verify that both
// peers reach the expected path for each requested mode.
//
//   node scripts/collab-smoke.cjs wss://collab.example.org [--host-token TOKEN] [--modes auto,turn,relay] [--rounds 20] [--timeout-ms 15000] [--json]
//   python3 scripts/collab-smoke.py ...   (finds Node and Playwright for you)
const {
  DEFAULT_SUITE, opt, parseSuite, parseMdns, expectedPaths, serve, launchBrowser, closePeerPage,
  CONNECT_PEER, RUN_PEER, gradePeerResult
} = require("./lib/collab-smoke-lib.cjs");

const USAGE = "usage: collab-smoke.cjs ws(s)://relay [--host-token TOKEN] [--modes auto,turn,relay] [--rounds 20] [--payload-bytes 0] [--ice-filter udp|tcp|tls] [--suite NAME] [--browser chromium|webkit] [--timeout-ms 15000] [--mdns on|off] [--json]";
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) { console.log(USAGE); process.exit(0); }

const relay = args.find(a => /^wss?:\/\//i.test(a));
if (!relay) { console.error(USAGE); process.exit(2); }
const hostToken = opt(args, "host-token", process.env.WAFFLE_HOST_TOKEN || process.env.ATRIUM_HOST_TOKEN || "") || undefined;
const modes = String(opt(args, "modes", "auto,turn,relay")).split(",").filter(Boolean);
const rounds = Math.max(1, Number(opt(args, "rounds", "20")) || 20);
const payloadBytesRaw = opt(args, "payload-bytes", "0");
const payloadBytes = /^\d+$/.test(String(payloadBytesRaw).trim()) ? Number(payloadBytesRaw) : NaN;
const iceFilter = opt(args, "ice-filter", "") || null;
const {suite, error: suiteError} = parseSuite(args);
const browserKind = opt(args, "browser", "chromium");
const timeoutMs = Math.max(2000, Number(opt(args, "timeout-ms", "15000")) || 15000);
const {mdns, error: mdnsError} = parseMdns(args, "off");
const asJSON = args.includes("--json");

if (!modes.length || modes.some(m => !["auto", "turn", "relay"].includes(m))) { console.error("collab-smoke: --modes must be a comma list of auto, turn, relay"); process.exit(2); }
if (iceFilter && !["udp", "tcp", "tls"].includes(iceFilter)) { console.error("collab-smoke: --ice-filter must be udp, tcp, or tls"); process.exit(2); }
if (suiteError) { console.error("collab-smoke: " + suiteError); process.exit(2); }
if (!["chromium", "webkit"].includes(browserKind)) { console.error("collab-smoke: --browser must be chromium or webkit"); process.exit(2); }
if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 0 || payloadBytes > 7 * 1024 * 1024) { console.error("collab-smoke: --payload-bytes must be between 0 and 7340032"); process.exit(2); }
if (mdnsError) { console.error("collab-smoke: " + mdnsError); process.exit(2); }

(async () => {
  const server = await serve(), base = "http://127.0.0.1:" + server.address().port + "/";
  const browser = await launchBrowser({browserKind, mdns, caller: "collab-smoke"});
  const results = {};
  let failed = false;
  try {
    for (const mode of modes) {
      const expectPath = mode === "relay" ? "relay" : mode === "turn" ? "turn" : "webrtc";
      const [ctxHost, ctxGuest] = await Promise.all([browser.newContext(), browser.newContext()]);
      const [pHost, pGuest] = await Promise.all([ctxHost.newPage(), ctxGuest.newPage()]);
      await Promise.all([pHost.goto(base), pGuest.goto(base)]);
      let hostRun, guestRun;
      try {
        const hostJoin = await pHost.evaluate(CONNECT_PEER, {relay, role: "host", mode, roomKey: null, salt: null, noSalt: false, hostToken, iceFilter, suite, timeoutMs});
        if (!hostJoin.ok) {
          hostRun = {error: "host " + hostJoin.error, log: hostJoin.log};
          guestRun = {error: "skipped (host failed to join)", log: []};
        } else {
          const guestJoin = await pGuest.evaluate(CONNECT_PEER, {relay, role: "guest", mode, roomKey: hostJoin.roomKey, salt: hostJoin.salt, noSalt: false, hostToken: undefined, iceFilter, suite, timeoutMs});
          if (!guestJoin.ok) {
            hostRun = {error: "guest " + guestJoin.error, joinMs: hostJoin.joinMs, owner: hostJoin.owner, log: hostJoin.log};
            guestRun = {error: guestJoin.error, log: guestJoin.log};
          } else {
            [hostRun, guestRun] = await Promise.all([
              pHost.evaluate(RUN_PEER, {role: "host", mode, expectPath, hostPeer: null, rounds, payloadBytes, timeoutMs}),
              pGuest.evaluate(RUN_PEER, {role: "guest", mode, expectPath, hostPeer: hostJoin.hostPeer, rounds, payloadBytes, timeoutMs})
            ]);
            hostRun.joinMs = hostJoin.joinMs;
            hostRun.owner = hostJoin.owner;
          }
        }
      } finally {
        await Promise.all([closePeerPage(pHost), closePeerPage(pGuest)]);
        await Promise.all([ctxHost.close(), ctxGuest.close()]);
      }
      const hostGrade = gradePeerResult(hostRun, {role: "host", mode, expectPath, rounds, payloadBytes, iceFilter});
      const guestGrade = gradePeerResult(guestRun, {role: "guest", mode, expectPath, rounds, payloadBytes, iceFilter});
      const ok = hostGrade.ok && guestGrade.ok;
      if (!ok) failed = true;
      results[mode] = {
        ok, suite: guestRun.suite || hostRun.suite || suite || DEFAULT_SUITE,
        path: guestRun.path || null, median: guestRun.rtt?.median ?? null, p90: guestRun.rtt?.p90 ?? null, p99: guestRun.rtt?.p99 ?? null,
        rtt: guestRun.rtt || null, bulk: guestRun.bulk || null, joinMs: hostRun.joinMs ?? null, owner: hostRun.owner === true,
        error: ok ? null : (hostGrade.error || guestGrade.error),
        host: {...hostRun, ok: hostGrade.ok, error: hostGrade.error},
        guest: {...guestRun, ok: guestGrade.ok, error: guestGrade.error}
      };
      if (!asJSON) {
        const label = {auto: "WebRTC (auto)", turn: "WebRTC via TURN only", relay: "relay only"}[mode] || mode;
        if (!ok) {
          const reason = hostGrade.error ? "host: " + hostGrade.error : "guest: " + guestGrade.error;
          console.log("FAIL  %s: %s (paths host=%s, guest=%s; expected %s)", label, reason, hostRun.path || "none", guestRun.path || "none", expectedPaths(expectPath).join(" or "));
          if (mode === "turn") console.log("      TURN: is coturn running and are 3478/udp+tcp, 5349/tcp and 49152-49999/udp open? (sudo waffle-collab turn-test)");
        } else {
          console.log("ok    %s: paths host=%s guest=%s, round trip median %s ms, p90 %s ms over %d edits", label, hostRun.path, guestRun.path, guestRun.rtt.median.toFixed(1), guestRun.rtt.p90.toFixed(1), rounds);
        }
        if (process.env.SMOKE_VERBOSE) console.log("      " + [...(hostRun.log || []), "guest: " + (guestRun.path || guestGrade.error) + " " + JSON.stringify(guestRun.log || [])].join("\n      "));
      }
    }
  } finally {
    await browser.close();
    server.close();
  }
  if (asJSON) console.log(JSON.stringify(results, null, 2));
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error("collab-smoke:", e.message); process.exit(1); });
