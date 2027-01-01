"use strict";
// Collaboration Network & Access Policy (app/packages/collab-ui/collab-access-policy.js):
//   * Tailscale defaults (includeTailscale: true, 100.64.0.0/10, fd7a:115c:a1e0::/48, *.ts.net);
//   * IPv4/IPv6 CIDR allowlist/blocklist precedence (blocklist always wins; IPv4-mapped IPv6 normalized);
//   * exact and wildcard hostnames (*.ts.net, *.local, dgx);
//   * SSH targets (ssh://[user@]host[:sshPort][/remotePort]) and rule matching;
//   * peer-ID allow/block (bare and peer:p... syntax) evaluated independently from target rules;
//   * validation, normalization, listenerFilters, and describe.
const assert = require("node:assert/strict");
require("../../app/packages/collab-ui/collab-access-policy.js");
const P = globalThis.WaffleCollabAccessPolicy;

const PEER_A = "p" + "A".repeat(22);
const PEER_B = "p" + "B".repeat(22);
const PEER_C = "p" + "C".repeat(22);

// ---- defaults & constants ----------------------------------------------------------------------
assert.equal(P.PREF_KEY, "collab.accessPolicy");
assert.equal(P.constants.SCHEMA_VERSION, 1);
assert.deepEqual(P.defaults(), {version: 1, includeTailscale: true, allowlist: [], blocklist: []});
assert.deepEqual(P.DEFAULT_POLICY, {version: 1, includeTailscale: true, allowlist: [], blocklist: []});
assert.equal(P.constants.DEFAULT_SSH_PORT, 22);
assert.equal(P.constants.DEFAULT_REMOTE_PORT, 48765);
assert.equal(P.constants.TAILSCALE_V4, "100.64.0.0/10");
assert.equal(P.constants.TAILSCALE_V6, "fd7a:115c:a1e0::/48");

// ---- normalization, deduplication & fail-closed corruption handling ----------------------------
const CORRUPT_MSG = "Collaboration access policy is invalid; check Preferences › Collaboration.";
assert.deepEqual(P.normalizePolicy(null), P.defaults());
assert.deepEqual(P.normalizePolicy(undefined), P.defaults());
assert.deepEqual(P.normalizePolicy({}), P.defaults());
assert.deepEqual(
  P.normalizePolicy({
    version: 1,
    includeTailscale: false,
    allowlist: [" 192.168.1.99/24 ", "192.168.1.0/24", "*.TS.NET", PEER_A, "peer:" + PEER_A],
    blocklist: ["fd7a:115c:a1e0:0:0:0:0:1/48", "fd7a:115c:a1e0::/48"]
  }),
  {
    version: 1,
    includeTailscale: false,
    allowlist: ["192.168.1.99/24", "*.TS.NET", PEER_A],
    blocklist: ["fd7a:115c:a1e0:0:0:0:0:1/48"]
  }
);

// Malformed or corrupt stored policies (including unsupported version) MUST fail CLOSED.
const corruptPolicies = [
  "bad",
  42,
  [],
  {version: 2, includeTailscale: true, allowlist: [], blocklist: []},
  {version: "1", includeTailscale: true, allowlist: [], blocklist: []},
  {includeTailscale: "yes", allowlist: [], blocklist: []},
  {blocklist: "10.0.0.0/8"},
  {allowlist: "192.168.1.0/24"},
  {blocklist: ["10.0.0.999/8"]},
  {allowlist: ["192.168.1.999/24"]},
  {blocklist: [42]},
  {allowlist: [""]},
  {blocklist: ["ssh://host;evil"]},
  {allowlist: Array.from({length: 257}, (_, i) => "10.0." + ((i >> 8) & 255) + "." + (i & 255))},
  {blocklist: [Array(258).join("a")]}
];
for (const bad of corruptPolicies) {
  const norm = P.normalizePolicy(bad);
  assert.equal(norm.corrupt, true, "normalizePolicy flags corrupt: " + JSON.stringify(bad).slice(0, 60));
  for (const pol of [bad, norm]) {
    const tv = P.evaluateTarget(pol, "ws://192.168.1.20:48765");
    assert.equal(tv.allowed, false, "evaluateTarget fails closed on corrupt policy");
    assert.equal(tv.corrupt, true, "evaluateTarget marks corrupt: true");
    assert.equal(tv.reason, CORRUPT_MSG);
    const pv = P.evaluatePeer(pol, PEER_A);
    assert.equal(pv.allowed, false, "evaluatePeer fails closed on corrupt policy");
    assert.equal(pv.corrupt, true, "evaluatePeer marks corrupt: true");
    assert.equal(pv.reason, CORRUPT_MSG);
    const lf = P.listenerFilters(pol);
    assert.equal(lf.corrupt, true, "listenerFilters marks corrupt: true");
    assert.deepEqual(lf.blockCidrs, ["0.0.0.0/0", "::/0"], "listenerFilters fails closed on corrupt policy");
  }
  assert.ok(P.describe(bad).includes(CORRUPT_MSG), "describe surfaces corrupt warning");
}
// Spec §3.1 limits: exactly 256 entries & <= 256 chars allowed; 257 entries / 257 chars rejected.
const ok256 = Array.from({length: 256}, (_, i) => "10.1." + ((i >> 8) & 255) + "." + (i & 255));
assert.equal(P.normalizePolicy({allowlist: ok256, blocklist: []}).corrupt, undefined, "256 entries allowed");
assert.equal(P.validateList(ok256).ok, true);
assert.equal(P.validateList([...ok256, "10.2.0.1"]).ok, false, "257th entry rejected by validateList");
assert.equal(P.validateList("not-an-array").ok, false, "non-array rejected by validateList");
assert.equal(P.validateEntry("a".repeat(257)).ok, false, "257-char entry rejected");

// ---- Tailscale IP / host / target detection ----------------------------------------------------
for (const ip of ["100.64.0.0", "100.64.0.1", "100.100.100.100", "100.127.255.255",
  "fd7a:115c:a1e0::1", "fd7a:115c:a1e0:ffff:ffff:ffff:ffff:ffff", "::ffff:100.64.1.2"])
  assert.equal(P.isTailscaleIp(ip), true, "Tailscale IP: " + ip);
for (const ip of ["100.63.255.255", "100.128.0.0", "192.168.1.1", "10.0.0.1", "127.0.0.1",
  "fd7a:115c:a1e1::1", "fd12:3456::7", "fe80::1", "::ffff:192.168.1.1", "not-an-ip"])
  assert.equal(P.isTailscaleIp(ip), false, "non-Tailscale IP: " + ip);

for (const host of ["dgx.ts.net", "lab.tail1234.ts.net", "DGX.TS.NET."])
  assert.equal(P.isTailscaleHost(host), true, "Tailscale host: " + host);
for (const host of ["ts.net", ".ts.net", "notts.net", "dgx.local", "example.com", ""])
  assert.equal(P.isTailscaleHost(host), false, "non-Tailscale host: " + host);

assert.equal(P.isTailscaleTarget("ws://100.88.1.2:48765"), true);
assert.equal(P.isTailscaleTarget("ws://[fd7a:115c:a1e0::5]:48765"), true);
assert.equal(P.isTailscaleTarget("wss://dgx.tail1234.ts.net"), true);
assert.equal(P.isTailscaleTarget("ssh://alice@dgx.ts.net:22/48765"), true);
assert.equal(P.isTailscaleTarget("ssh://alice@100.64.10.20"), true);
assert.equal(P.isTailscaleTarget("ws://192.168.1.20:48765"), false);
assert.equal(P.isTailscaleTarget("local"), false);
assert.equal(P.isTailscaleTarget("pair"), false);

// ---- Tailscale default ON vs OFF ---------------------------------------------------------------
const defPolicy = P.defaults();
for (const target of ["ws://100.88.1.2:48765", "ws://[fd7a:115c:a1e0::42]:48765", "wss://box.ts.net",
  "ssh://alice@box.ts.net", "ws://192.168.1.20:48765", "local", "pair"])
  assert.equal(P.evaluateTarget(defPolicy, target).allowed, true, "default allows: " + target);

const noTs = {includeTailscale: false, allowlist: ["100.64.0.0/10", "fd7a:115c:a1e0::/48", "*.ts.net", "192.168.1.0/24"], blocklist: []};
for (const target of ["ws://100.88.1.2:48765", "ws://[::ffff:100.88.1.2]:48765", "ws://[fd7a:115c:a1e0::42]:48765",
  "wss://box.ts.net", "ssh://alice@box.ts.net"]) {
  const verdict = P.checkDial(noTs, target);
  assert.equal(verdict.allowed, false, "includeTailscale:false blocks: " + target);
  assert.equal(verdict.matched, "includeTailscale");
}
assert.equal(P.checkDial(noTs, "ws://192.168.1.20:48765").allowed, true);
assert.equal(P.checkDial(noTs, "local").allowed, true);
assert.equal(P.checkDial(noTs, "pair").allowed, true);

// ---- IPv4 & IPv6 CIDR allowlist / blocklist precedence -----------------------------------------
const v4Policy = {
  includeTailscale: true,
  allowlist: ["10.0.0.0/8", "192.168.1.20"],
  blocklist: ["10.1.2.0/24", "192.168.1.20/32"]
};
assert.equal(P.evaluateTarget(v4Policy, "ws://10.1.3.9:48765").allowed, true);
assert.equal(P.evaluateTarget(v4Policy, "ws://10.1.2.9:48765").allowed, false, "blocklist CIDR overrides allowlist CIDR");
assert.equal(P.evaluateTarget(v4Policy, "ws://10.1.2.9:48765").matched, "10.1.2.0/24");
assert.equal(P.evaluateTarget(v4Policy, "ws://192.168.1.20:48765").allowed, false, "blocklist /32 overrides exact allowlist IP");
assert.equal(P.evaluateTarget(v4Policy, "ws://172.16.0.1:48765").allowed, false, "non-empty allowlist denies unlisted IPs");

// Bitwise non-octet-aligned prefix boundaries (/20, /48, /64)
const nonOctet = {includeTailscale: true, allowlist: ["172.16.0.0/20", "fd7a:115c:a1e0::/48"], blocklist: ["fd7a:115c:a1e0:0001::/64"]};
assert.equal(P.evaluateTarget(nonOctet, "172.16.15.255").allowed, true);
assert.equal(P.evaluateTarget(nonOctet, "172.16.16.0").allowed, false);
assert.equal(P.evaluateTarget(nonOctet, "ws://[fd7a:115c:a1e0:2::5]:48765").allowed, true);
assert.equal(P.evaluateTarget(nonOctet, "ws://[fd7a:115c:a1e0:1::5]:48765").allowed, false, "IPv6 blocklist overrides allowlist");
assert.equal(P.evaluateTarget(nonOctet, "ws://[fd7a:115c:a1e1::5]:48765").allowed, false);

// IPv4-mapped IPv6 bypass prevention in both directions
const mappedBlockV4 = {includeTailscale: true, allowlist: [], blocklist: ["192.168.1.0/24"]};
assert.equal(P.evaluateTarget(mappedBlockV4, "ws://[::ffff:192.168.1.10]:48765").allowed, false, "IPv4 blocklist catches ::ffff:a.b.c.d");
assert.equal(P.evaluateTarget(mappedBlockV4, "ws://[::ffff:192.168.2.10]:48765").allowed, true);

const mappedBlockV6 = {includeTailscale: true, allowlist: ["192.168.0.0/16"], blocklist: ["::ffff:192.168.1.0/120"]};
assert.equal(P.evaluateTarget(mappedBlockV6, "ws://192.168.1.55:48765").allowed, false, "::ffff:/120 blocklist catches IPv4");
assert.equal(P.evaluateTarget(mappedBlockV6, "ws://192.168.2.55:48765").allowed, true);

// /0 catch-all allowlist with specific blocklist
const allMinusOne = {includeTailscale: true, allowlist: ["0.0.0.0/0", "::/0"], blocklist: ["198.51.100.7"]};
assert.equal(P.evaluateTarget(allMinusOne, "203.0.113.1").allowed, true);
assert.equal(P.evaluateTarget(allMinusOne, "198.51.100.7").allowed, false);
assert.equal(P.evaluateTarget(allMinusOne, "2001:db8::1").allowed, true);

// ---- Hostname & wildcard suffix rules (*.ts.net, *.local, exact host) --------------------------
const hostPolicy = {
  includeTailscale: true,
  allowlist: ["*.ts.net", "*.local", "dgx", "cadence-server"],
  blocklist: ["untrusted.ts.net", "*.guest.local"]
};
assert.equal(P.evaluateTarget(hostPolicy, "wss://lab.ts.net").allowed, true);
assert.equal(P.evaluateTarget(hostPolicy, "wss://sub.lab.ts.net").allowed, true);
assert.equal(P.evaluateTarget(hostPolicy, "wss://LAB.TS.NET.").allowed, true, "case-insensitive & trailing dot");
assert.equal(P.evaluateTarget(hostPolicy, "wss://ts.net").allowed, false, "*.ts.net does not match bare ts.net");
assert.equal(P.evaluateTarget(hostPolicy, "wss://evilts.net").allowed, false, "*.ts.net requires dot boundary");
assert.equal(P.evaluateTarget(hostPolicy, "wss://untrusted.ts.net").allowed, false, "exact host blocklist beats wildcard allowlist");
assert.equal(P.evaluateTarget(hostPolicy, "ws://bench.local:48765").allowed, true);
assert.equal(P.evaluateTarget(hostPolicy, "ws://x.guest.local:48765").allowed, false, "nested wildcard blocklist beats *.local");
assert.equal(P.evaluateTarget(hostPolicy, "ssh://alice@dgx").allowed, true, "hostname allowlist matches ssh:// target");
assert.equal(P.evaluateTarget(hostPolicy, "ssh://alice@cadence-server/48765").allowed, true);
assert.equal(P.evaluateTarget(hostPolicy, "ws://192.168.1.20:48765").allowed, false, "hostname allowlist does not match bare IP");

// ---- SSH targets -------------------------------------------------------------------------------
const parsedSsh = P.parseSshTarget("ssh://alice@dgx.ts.net:2222/49000");
assert.equal(parsedSsh.user, "alice");
assert.equal(parsedSsh.host, "dgx.ts.net");
assert.equal(parsedSsh.sshPort, 2222);
assert.equal(parsedSsh.remotePort, 49000);
assert.equal(parsedSsh.hostKind, "host");

const parsedSshV6 = P.parseSshTarget("ssh://bob@[fd7a:115c:a1e0::1]:22/48765");
assert.equal(parsedSshV6.user, "bob");
assert.equal(parsedSshV6.host, "fd7a:115c:a1e0::1");
assert.equal(parsedSshV6.family, 6);
assert.equal(parsedSshV6.sshPort, 22);
assert.equal(parsedSshV6.remotePort, 48765);

assert.equal(P.parseSshTarget("ssh://alice@*.ts.net", false), null, "wildcards refused in dial targets");
assert.equal(P.parseSshTarget("ssh://alice@*.ts.net", true).wildcard, true, "wildcards accepted in policy rules");
for (const badSsh of ["", "https://dgx", "ssh://", "ssh://-flag", "ssh://alice@-host", "ssh://a@b@dgx",
  "ssh://dgx;id", "ssh://dgx name", "ssh://dgx:0", "ssh://dgx:65536", "ssh://dgx/0", "ssh://dgx/48765/extra",
  "ssh://[::1]/bad", "ssh://user`id`@dgx"])
  assert.equal(P.parseSshTarget(badSsh, true), null, "refuse unsafe SSH target: " + badSsh);

const sshPolicy = {
  includeTailscale: true,
  allowlist: ["ssh://alice@*.ts.net", "ssh://bob@dgx:2222/48765", "ssh://10.0.0.5"],
  blocklist: ["ssh://alice@blocked.ts.net"]
};
assert.equal(P.evaluateTarget(sshPolicy, "ssh://alice@lab.ts.net").allowed, true);
assert.equal(P.evaluateTarget(sshPolicy, "ssh://alice@lab.ts.net:22/48765").allowed, true);
assert.equal(P.evaluateTarget(sshPolicy, "ssh://alice@blocked.ts.net").allowed, false, "SSH blocklist overrides SSH wildcard allowlist");
assert.equal(P.evaluateTarget(sshPolicy, "ssh://mallory@lab.ts.net").allowed, false, "user mismatch rejected");
assert.equal(P.evaluateTarget(sshPolicy, "wss://lab.ts.net").allowed, false, "SSH rule only matches ssh:// scheme");
assert.equal(P.evaluateTarget(sshPolicy, "ssh://bob@dgx:2222").allowed, true, "default remotePort 48765 matches rule /48765");
assert.equal(P.evaluateTarget(sshPolicy, "ssh://bob@dgx:2222/48765").allowed, true);
assert.equal(P.evaluateTarget(sshPolicy, "ssh://bob@dgx:22/48765").allowed, false, "sshPort mismatch rejected");
assert.equal(P.evaluateTarget(sshPolicy, "ssh://bob@dgx:2222/49999").allowed, false, "remotePort mismatch rejected");
assert.equal(P.evaluateTarget(sshPolicy, "ssh://charlie@10.0.0.5").allowed, true, "rule without user matches any user");
assert.equal(P.evaluateTarget(sshPolicy, {scheme: "ssh", user: "alice", host: "lab.ts.net", sshPort: 22, remotePort: 48765}).allowed, true, "object target form");

// SSH blocklist rule.user fails closed when target omits user (unknown ~/.ssh/config User might match).
const sshUserBlock = {version: 1, includeTailscale: true, allowlist: [], blocklist: ["ssh://root@host"]};
assert.equal(P.evaluateTarget(sshUserBlock, "ssh://root@host").allowed, false, "explicit root@host blocked");
assert.equal(P.evaluateTarget(sshUserBlock, "ssh://host").allowed, false, "bare ssh://host fails closed against ssh://root@host blocklist");
assert.equal(P.evaluateTarget(sshUserBlock, "ssh://alice@host").allowed, true, "explicit different user alice@host allowed");
assert.equal(P.evaluateTarget(sshUserBlock, "ssh://other").allowed, true, "bare ssh://other on different host allowed");
// Allowlist rule.user also fails closed when target omits user.
const sshUserAllow = {version: 1, includeTailscale: true, allowlist: ["ssh://alice@host"], blocklist: []};
assert.equal(P.evaluateTarget(sshUserAllow, "ssh://alice@host").allowed, true, "explicit alice@host allowed");
assert.equal(P.evaluateTarget(sshUserAllow, "ssh://host").allowed, false, "bare ssh://host fails closed against ssh://alice@host allowlist");

// ---- Peer-ID allow / block & scope independence ------------------------------------------------
const peerPolicy = {
  includeTailscale: true,
  allowlist: [PEER_A, "peer:" + PEER_B, "192.168.1.0/24"],
  blocklist: [PEER_B]
};
assert.equal(P.evaluatePeer(peerPolicy, PEER_A).allowed, true);
assert.equal(P.evaluatePeer(peerPolicy, PEER_B).allowed, false, "peer blocklist overrides peer allowlist");
assert.equal(P.evaluatePeer(peerPolicy, PEER_C).allowed, false, "non-empty peer allowlist rejects unlisted peer");
assert.equal(P.checkPeer(peerPolicy, "not-a-peer").allowed, false, "invalid peer ID rejected");
assert.equal(P.checkPeer(peerPolicy, "").allowed, false);

// Scope independence: peer-only allowlist does not restrict targets; target-only allowlist does not restrict peers.
const peerOnly = {includeTailscale: true, allowlist: [PEER_A], blocklist: []};
assert.equal(P.evaluateTarget(peerOnly, "wss://collab.example.org").allowed, true, "peer allowlist leaves network targets open");
assert.equal(P.evaluatePeer(peerOnly, PEER_A).allowed, true);
assert.equal(P.evaluatePeer(peerOnly, PEER_B).allowed, false);

const targetOnly = {includeTailscale: true, allowlist: ["192.168.1.0/24"], blocklist: []};
assert.equal(P.evaluatePeer(targetOnly, PEER_C).allowed, true, "target allowlist leaves peers open");
assert.equal(P.evaluateTarget(targetOnly, "ws://10.0.0.1:48765").allowed, false);

// ---- Validation, listenerFilters & describe ----------------------------------------------------
assert.equal(P.validateEntry("192.168.1.0/24").kind, "cidr");
assert.equal(P.validateEntry("fd7a:115c:a1e0::/48").canonical, "fd7a:115c:a1e0::/48");
assert.equal(P.validateEntry("*.ts.net").kind, "wildcard");
assert.equal(P.validateEntry("dgx").kind, "host");
assert.equal(P.validateEntry("ssh://alice@dgx").kind, "ssh");
assert.equal(P.validateEntry(PEER_A).kind, "peer");
assert.equal(P.validateEntry("peer:pShort_1234").kind, "peer");
// RB04: 23-char lowercase hyphenated hostname starting with "p" is a host, never a peer ID.
assert.equal(P.validateEntry("prod-cadence-server-001").kind, "host");
assert.equal(P.validateEntry("peer:prod-cadence-server-001").kind, "peer");
const blockProdHost = {version: 1, includeTailscale: true, allowlist: [], blocklist: ["prod-cadence-server-001"]};
assert.equal(P.evaluateTarget(blockProdHost, "wss://prod-cadence-server-001").allowed, false, "23-char p* hostname blocklist blocks wss://");
assert.equal(P.evaluateTarget(blockProdHost, "ssh://alice@prod-cadence-server-001").allowed, false, "23-char p* hostname blocklist blocks ssh://");
// RB04/RB10: ~/.ssh/config underscore aliases allowed in ssh:// targets & rules, refused as bare DNS hostnames.
assert.equal(P.parseSshTarget("ssh://gpu_box", false).host, "gpu_box");
assert.equal(P.parseSshTarget("ssh://alice@gpu_box:2222/48765", false).host, "gpu_box");
assert.equal(P.validateEntry("ssh://gpu_box").canonical, "ssh://gpu_box");
assert.equal(P.evaluateTarget({version: 1, includeTailscale: true, allowlist: ["ssh://gpu_box"], blocklist: []}, "ssh://alice@gpu_box").allowed, true);
assert.equal(P.validateEntry("gpu_box").ok, false, "bare underscore hostname refused outside ssh://");
for (const bad of ["", "   ", "*", "*.a.*.ts.net", "999.1.2.3", "10.0.0.0/33", "fe80::1%en0", "peer:bad", "has space", "a;b", "1.2.3.4::1", "1.2.3.4::5.6.7.8"])
  assert.equal(P.validateEntry(bad).ok, false, "invalid entry rejected: " + bad);

const vl = P.validateList(["10.0.0.0/8", "bad entry", "*.ts.net", "10.0.0.1/99"]);
assert.equal(vl.ok, false);
assert.equal(vl.valid.length, 2);
assert.deepEqual(vl.invalid.map(x => x.index), [1, 3]);

// RB10: ::ffff:a.b.c.d/96..128 folds to a single IPv4 CIDR (staying within 256-entry cap).
const filters = P.listenerFilters({
  version: 1,
  includeTailscale: false,
  allowlist: ["192.168.1.77/24", "::ffff:10.2.3.4/120", "*.ts.net", PEER_A, "ssh://dgx"],
  blocklist: ["192.168.1.50", "fd7a:115c:a1e0::/48", PEER_B]
});
assert.deepEqual(filters, {
  includeTailscale: false,
  allowCidrs: ["192.168.1.0/24", "10.2.3.0/24"],
  blockCidrs: ["192.168.1.50/32", "fd7a:115c:a1e0::/48"]
});

// RB04: non-CIDR target allowlist MUST fail closed on IP-based native LAN listeners.
for (const nonCidrPolicy of [
  {version: 1, includeTailscale: true, allowlist: ["*.ts.net"], blocklist: []},
  {version: 1, includeTailscale: true, allowlist: ["ssh://dgx"], blocklist: []}
]) {
  const lf = P.listenerFilters(nonCidrPolicy);
  assert.equal(lf.nonCidrAllow, true, "non-CIDR target allowlist sets nonCidrAllow: true");
  assert.deepEqual(lf.allowCidrs, []);
  assert.deepEqual(lf.blockCidrs, ["0.0.0.0/0", "::/0"], "non-CIDR target allowlist fails closed on LAN listeners");
  assert.ok(typeof lf.reason === "string" && lf.reason.length > 0);
}
assert.deepEqual(P.listenerFilters({version: 1, includeTailscale: true, allowlist: [PEER_A], blocklist: []}), {
  includeTailscale: true,
  allowCidrs: [],
  blockCidrs: []
});

const summary = P.describe({includeTailscale: true, allowlist: ["10.0.0.0/8", PEER_A], blocklist: ["10.1.0.0/16"]});
assert.ok(summary.some(l => l.includes("Tailscale: enabled")));
assert.ok(summary.some(l => l.includes("Network allowlist: only 1 rule")));
assert.ok(summary.some(l => l.includes("Peer allowlist: only 1 peer ID")));
assert.ok(summary.some(l => l.includes("Blocklist (always wins): 1 entry")));

// ---- Non-canonical IPv4 forms cannot bypass CIDR rules or includeTailscale: false --------------
const blockTailscale = {includeTailscale: false, allowlist: [], blocklist: ["100.64.0.0/10"]};
for (const tricky of [
  "ws://0x64400001:48765",
  "ws://0X64400001:48765",
  "ws://0x64.0x40.0.1:48765",
  "ws://0144.0100.0.1:48765",
  "ws://1681915905:48765",
  "ws://100.64.1:48765",
  "ws://100.4194305:48765",
  "ws://127.1:48765",
  "ssh://0x64400001",
  "ssh://0x64.0x40.0.1",
  "ssh://0144.0100.0.1",
  "ssh://1681915905"
]) {
  assert.equal(P.parseTarget(tricky), null, "reject non-canonical IPv4 target: " + tricky);
  assert.equal(P.evaluateTarget(blockTailscale, tricky).allowed, false, "non-canonical IPv4 cannot bypass policy: " + tricky);
  assert.equal(P.evaluateTarget(defPolicy, tricky).allowed, false, "non-canonical IPv4 rejected under default policy: " + tricky);
}
for (const badHost of ["0x64400001", "0x64.0x40.0.1", "0144.0100.0.1", "1681915905"]) {
  assert.equal(P.validateEntry(badHost).ok, false, "reject non-canonical IPv4 policy entry: " + badHost);
}

// ---- SSH CIDR policy rules (ssh://100.64.0.0/10, ssh://[fd7a:115c:a1e0::/48]) ------------------
const sshCidrV4 = P.parseSshTarget("ssh://100.64.0.0/10", true);
assert.equal(sshCidrV4.hostKind, "cidr");
assert.equal(sshCidrV4.family, 4);
assert.equal(sshCidrV4.prefix, 10);
assert.equal(sshCidrV4.remotePort, null);
assert.equal(P.validateEntry("ssh://100.64.0.0/10").canonical, "ssh://100.64.0.0/10");
// RB04: non-zero host bits on IPv4 SSH CIDR are refused so single-host /port rules cannot widen.
assert.equal(P.validateEntry("ssh://100.64.1.5/10").ok, false, "IPv4 SSH CIDR with non-zero host bits refused");

const sshCidrV6Bracket = P.parseSshTarget("ssh://[fd7a:115c:a1e0::/48]", true);
assert.equal(sshCidrV6Bracket.hostKind, "cidr");
assert.equal(sshCidrV6Bracket.family, 6);
assert.equal(sshCidrV6Bracket.prefix, 48);
assert.equal(sshCidrV6Bracket.remotePort, null);
assert.equal(P.validateEntry("ssh://[fd7a:115c:a1e0::/48]").canonical, "ssh://[fd7a:115c:a1e0::/48]");
// RB04: ssh://[::1]/80 MUST parse /80 as remotePort on single host ::1, NEVER widen to ::/80 CIDR.
const sshV6RemotePort = P.parseSshTarget("ssh://[::1]/80", true);
assert.equal(sshV6RemotePort.hostKind, "ip");
assert.equal(sshV6RemotePort.family, 6);
assert.equal(sshV6RemotePort.host, "::1");
assert.equal(sshV6RemotePort.prefix, 128);
assert.equal(sshV6RemotePort.remotePort, 80);
assert.equal(P.validateEntry("ssh://[::1]/80").canonical, "ssh://[::1]/80");
assert.equal(P.validateEntry("ssh://[fd7a:115c:a1e0::]/48").canonical, "ssh://[fd7a:115c:a1e0::]/48");
const sshLoopbackPortAllow = {version: 1, includeTailscale: true, allowlist: ["ssh://[::1]/80"], blocklist: []};
assert.equal(P.evaluateTarget(sshLoopbackPortAllow, "ssh://[::1]/80").allowed, true);
assert.equal(P.evaluateTarget(sshLoopbackPortAllow, "ssh://[::2]/80").allowed, false, "ssh://[::1]/80 must not widen into ::/80 CIDR");
assert.equal(P.evaluateTarget(sshLoopbackPortAllow, "ssh://[::1]/48765").allowed, false);

const sshCidrWithPort = P.parseSshTarget("ssh://alice@100.64.0.0/10/48765", true);
assert.equal(sshCidrWithPort.user, "alice");
assert.equal(sshCidrWithPort.prefix, 10);
assert.equal(sshCidrWithPort.remotePort, 48765);

const sshExactIpPort = P.parseSshTarget("ssh://10.0.0.5/48765", true);
assert.equal(sshExactIpPort.hostKind, "ip");
assert.equal(sshExactIpPort.prefix, 32);
assert.equal(sshExactIpPort.remotePort, 48765);

// Dial targets (allowWildcard = false) must never accept CIDR notation.
assert.equal(P.parseSshTarget("ssh://[fd7a:115c:a1e0::/48]", false), null);
assert.equal(P.parseSshTarget("ssh://100.64.0.0/10/48765", false), null);

const sshCidrBlock = {includeTailscale: true, allowlist: [], blocklist: ["ssh://100.64.0.0/10", "ssh://[fd7a:115c:a1e0::/48]"]};
assert.equal(P.evaluateTarget(sshCidrBlock, "ssh://100.88.1.5").allowed, false, "ssh://100.64.0.0/10 blocks ssh://100.88.1.5");
assert.equal(P.evaluateTarget(sshCidrBlock, "ssh://alice@100.88.1.5:2222/49000").allowed, false);
assert.equal(P.evaluateTarget(sshCidrBlock, "ssh://[::ffff:100.88.1.5]").allowed, false, "IPv4-mapped IPv6 SSH matched by IPv4 SSH CIDR");
assert.equal(P.evaluateTarget(sshCidrBlock, "ssh://192.168.1.20").allowed, true);
assert.equal(P.evaluateTarget(sshCidrBlock, "ssh://alice@[fd7a:115c:a1e0::1]").allowed, false, "IPv6 SSH CIDR blocks matching address");
assert.equal(P.evaluateTarget(sshCidrBlock, "ssh://alice@[fd7a:115c:a1e1::1]").allowed, true);

const sshCidrAllow = {includeTailscale: true, allowlist: ["ssh://alice@100.64.0.0/10/48765", "ssh://[fd7a:115c:a1e0::/48]"], blocklist: []};
assert.equal(P.evaluateTarget(sshCidrAllow, "ssh://alice@100.88.1.5").allowed, true);
assert.equal(P.evaluateTarget(sshCidrAllow, "ssh://bob@100.88.1.5").allowed, false, "user mismatch on SSH CIDR rule");
assert.equal(P.evaluateTarget(sshCidrAllow, "ssh://alice@100.88.1.5/49999").allowed, false, "remotePort mismatch on SSH CIDR rule");
assert.equal(P.evaluateTarget(sshCidrAllow, "ssh://bob@[fd7a:115c:a1e0::42]").allowed, true);

assert.equal(P.evaluateTarget(defPolicy, "not a target!").allowed, false);
assert.equal(P.parseTarget({address: "192.168.1.20:48765"}).host, "192.168.1.20");
assert.equal(P.parseTarget({url: "ws://[fd12::7]:48765"}).family, 6);
// RB04: parseTarget object branch properly brackets IPv6 hosts with port and preserves scheme.
const objV6 = P.parseTarget({host: "fd7a:115c:a1e0::1", port: 48765});
assert.equal(objV6.family, 6);
assert.equal(objV6.host, "fd7a:115c:a1e0::1");
assert.equal(objV6.port, 48765);
const objWsV6 = P.parseTarget({scheme: "ws", host: "fd7a:115c:a1e0::1", port: 48765});
assert.equal(objWsV6.scheme, "ws");
assert.equal(objWsV6.family, 6);
assert.equal(objWsV6.host, "fd7a:115c:a1e0::1");
assert.equal(P.evaluateTarget({version: 1, includeTailscale: true, allowlist: [], blocklist: ["fd7a:115c:a1e0::/48"]}, {scheme: "ws", host: "fd7a:115c:a1e0::1", port: 48765}).allowed, false, "IPv6 object target cannot bypass blocklist");

// RB04: normalize()/normalizePolicy() must clone allowlist/blocklist so mutating results never poisons FROZEN_CACHE.
{
  const defNorm = P.normalizePolicy(P.DEFAULT_POLICY);
  defNorm.allowlist.push("10.0.0.0/8");
  defNorm.blocklist.push("192.168.1.50");
  assert.deepEqual(P.normalizePolicy(P.DEFAULT_POLICY), P.defaults(), "mutating normalizePolicy(DEFAULT_POLICY) does not poison cache");

  const frozenCustom = Object.freeze({
    version: 1,
    includeTailscale: true,
    allowlist: Object.freeze(["192.168.1.0/24"]),
    blocklist: Object.freeze(["10.0.0.0/8"])
  });
  const norm1 = P.normalize(frozenCustom);
  norm1.policy.allowlist.push("172.16.0.0/12");
  norm1.policy.blocklist.push("10.1.0.0/16");
  const norm2 = P.normalizePolicy(frozenCustom);
  assert.deepEqual(norm2.allowlist, ["192.168.1.0/24"], "frozen policy allowlist is not aliased across normalize() calls");
  assert.deepEqual(norm2.blocklist, ["10.0.0.0/8"], "frozen policy blocklist is not aliased across normalize() calls");
}

// RB08: outboundFilters() preserves includeTailscale and CIDR blocklists without blocking hostname/wildcard allowlists.
assert.deepEqual(
  P.outboundFilters({version: 1, includeTailscale: true, allowlist: ["*.ts.net"], blocklist: []}),
  {includeTailscale: true, allowCidrs: [], blockCidrs: []},
  "outboundFilters does not block hostname-only allowlist"
);
assert.deepEqual(
  P.outboundFilters({version: 1, includeTailscale: true, allowlist: ["192.168.1.0/24", "*.ts.net"], blocklist: ["10.0.0.0/8", "*.evil.local"]}),
  {includeTailscale: true, allowCidrs: [], blockCidrs: ["10.0.0.0/8"]},
  "outboundFilters clears allowCidrs for mixed CIDR+hostname allowlist while keeping CIDR blocklist"
);
assert.deepEqual(
  P.outboundFilters({version: 1, includeTailscale: false, allowlist: ["*.local"], blocklist: ["192.168.1.50"]}),
  {includeTailscale: false, allowCidrs: [], blockCidrs: ["192.168.1.50/32"]},
  "outboundFilters preserves includeTailscale:false and CIDR blocklist"
);
const corruptOutbound = P.outboundFilters({version: 99, allowlist: [], blocklist: []});
assert.equal(corruptOutbound.corrupt, true);
assert.equal(corruptOutbound.includeTailscale, false);
assert.deepEqual(corruptOutbound.allowCidrs, []);
assert.deepEqual(corruptOutbound.blockCidrs, ["0.0.0.0/0", "::/0"]);
assert.ok(typeof corruptOutbound.reason === "string" && corruptOutbound.reason.length > 0);

console.log("collab-access-policy: ok (version:1, Tailscale defaults, fail-closed corrupt & non-CIDR listenerFilters, outboundFilters, FROZEN_CACHE immutability, 256 limits, non-canonical IPv4 rejection, IPv4/IPv6 CIDR precedence, ::ffff: single CIDR, wildcards, prod-cadence-server-001 host vs peer, gpu_box SSH alias, ssh://[::1]/80 remotePort, parseTarget IPv6 object, peer allow/block, validation)");
