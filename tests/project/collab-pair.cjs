"use strict";
// Pairing codes and in-window hub relay (collab-pair.js + collab-transport.js) in plain Node.
const assert = require("node:assert/strict"), {webcrypto} = require("node:crypto"); const {loadApp, tick, until} = require("../support/project-test.cjs");
Object.defineProperty(globalThis, "crypto", {value: webcrypto, configurable: true}); loadApp("collab-transport", "collab-pair"); const T = WaffleCollabTransport, P = WaffleCollabPair;
function channels() {
  const make = () => ({readyState: "open", bufferedAmount: 0, onmessage: null, closers: [], addEventListener(type, fn) { if (type === "close") this.closers.push(fn); }, send(d) {
      if (this.readyState !== "open") throw Error("closed"); setImmediate(() => this.other.readyState === "open" && this.other.onmessage?.({data: d})); this.sent = (this.sent || 0) + 1;
    }, close() {
      if (this.readyState !== "open") return; this.readyState = this.other.readyState = "closed"; for (const end of [this, this.other]) for (const f of end.closers) setImmediate(f);
    }});
  const a = make(), b = make(); a.other = b; b.other = a; return [a, b];
}
require("../support/async-suite.cjs")(async () => {
  // Pairing codes
  const offer = {v: 1, i: "0123abcd", sdp: "v=0\r\n" + "a=candidate:1 1 udp 2122260223 192.168.1.20 50000 typ host\r\n".repeat(8), k: "ABCD-EFGH-JKMN-PQRS-TUVW-XYZ2-3456"};
  const code = await P.pack("atrium-offer.", offer), mangled = "  " + code.replace(/(.{60})/g, "$1\r\n ") + "\n";
  assert.ok(code.startsWith("atrium-offer.z.") && code.length < JSON.stringify(offer).length);
  assert.deepEqual([await P.unpack("atrium-offer.", code), await P.unpack("atrium-offer.", mangled)], [offer, offer]);
  assert.deepEqual([P.kind(mangled), P.kind("atrium-reply.z.abc"), P.kind("https://example.org")], ["offer", "reply", null]);
  for (const [prefix, bad, re] of [["atrium-offer.", code.slice(0, -12), /damaged|incomplete/], ["atrium-reply.", code, /not a pairing reply/],
    ["atrium-offer.", "atrium-offer.z." + "A".repeat(60000), /not a pairing code/]]) await assert.rejects(P.unpack(prefix, bad), re);

  // In-window hub carrying the real transport
  const roomKey = T.newRoomKey(), salt = T.newSalt(), k = await T.keys(roomKey, salt), hub = P.hub(k.room, k.auth);
  const got = {host: [], g1: [], g2: [], g3: []}, states = {host: [], g1: [], g2: [], g3: []};
  const listen = name => ({onMessage: (kind, body, from) => got[name].push({kind, body, from}), onState: s => states[name].push(s)});
  const host = await T.connect({url: "ws://pair.invalid", roomKey, salt, path: "relay", WebSocket: hub.hostSocket, ...listen("host")});
  await until(() => host.state === "open", "host open");
  const guest = (name, key = roomKey) => {
    const [mine, theirs] = channels(); hub.attach(P.channelSocket(theirs)); let used = false;
    return T.connect({url: "ws://pair.invalid", roomKey: key, salt, path: "relay",
      WebSocket: P.socketClass(() => used ? null : (used = true, P.channelSocket(mine))), ...listen(name)}).then(t => Object.assign(t, {channel: mine}));
  };
  const g1 = await guest("g1"), g2 = await guest("g2"); await until(() => g1.state === "open" && g2.state === "open", "guests open"); assert.equal(hub.size(), 3);
  await host.send("hello", {name: "Host"}); await until(() => got.g1.some(m => m.kind === "hello") && got.g2.some(m => m.kind === "hello"), "hello reaches guests");
  assert.equal(got.g1.find(m => m.kind === "hello").from, host.peer); const big = "x".repeat(300 * 1024); await g1.send("ops", {big});
  await until(() => got.host.some(m => m.body?.big) && got.g2.some(m => m.body?.big), "large body in pieces");
  assert.deepEqual([got.g2.find(m => m.body?.big).body.big.length, got.g2.find(m => m.body?.big).from], [big.length, g1.peer]); assert.ok(g1.channel.sent > 18);
  const bad = await guest("g3", T.newRoomKey()).catch(e => e); await until(() => states.g3.includes("error"), "wrong key refused", 3000);
  assert.ok(bad.state !== "open" && hub.size() === 3);

  // Keepalive answered to sender only
  const raw = () => {
    const [mine, theirs] = channels(), s = P.channelSocket(mine), heard = []; hub.attach(P.channelSocket(theirs)); s.onmessage = text => heard.push(JSON.parse(text));
    s.send(JSON.stringify({t: "join", room: k.room, auth: k.auth, v: 2})); return {s, heard};
  };
  const pinger = raw(), bystander = raw(); await until(() => pinger.heard.some(m => m.t === "joined") && bystander.heard.some(m => m.t === "joined"), "raw joined");
  pinger.s.send('{"t":"p"}'); await until(() => pinger.heard.some(m => m.t === "p"), "keepalive answered"); await tick(20);
  assert.deepEqual(pinger.heard.filter(m => m.t === "p"), [{t: "p"}]); assert.ok(!bystander.heard.some(m => m.t === "p"));
  pinger.s.close(); bystander.s.close(); await until(() => hub.size() === 3, "raw left"); g2.channel.close(); await until(() => host.paths().size === 1, "guest left");
  hub.close(); for (const t of [host, g1, g2, bad]) t.close?.(); console.log("collab-pair: ok");
}, {exit: true});
