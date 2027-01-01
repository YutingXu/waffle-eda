"use strict";
// @ts-check
// WaffleCollabAccessPolicy: network & peer access policy for live collaboration sessions.
// Headless and DOM-free: used by the Share/Preferences UI, outbound dial checks, peer admission,
// and native LAN/Tailscale listener CIDR filters.
//
// Policy shape (stored under pref "collab.accessPolicy"):
//   { includeTailscale: true, allowlist: [], blocklist: [] }
//
// Entry syntax (allowlist and blocklist):
//   - IPv4 address or CIDR:       192.168.1.10, 10.0.0.0/8, 100.64.0.0/10
//   - IPv6 address or CIDR:       fd7a:115c:a1e0::1, fd7a:115c:a1e0::/48, ::1
//   - Hostname / wildcard suffix: dgx, cadence-server, *.local, *.ts.net
//   - SSH target:                 ssh://dgx, ssh://user@host, ssh://user@*.ts.net:22/48765
//   - Peer ID:                    p<22 base64url chars> (or peer:p...)
//
// Precedence:
//   1. Blocklist ALWAYS overrides allowlist.
//   2. When includeTailscale is false, Tailscale targets (100.64.0.0/10, fd7a:115c:a1e0::/48, *.ts.net)
//      are refused.
//   3. Empty allowlist (for the relevant scope: target or peer) allows permitted targets/peers minus
//      blocklist; non-empty allowlist denies anything not matching an allowlist entry.
globalThis.WaffleCollabAccessPolicy = (() => {
  const DEFAULT_SSH_PORT = 22, DEFAULT_REMOTE_PORT = 48765;
  const MAX_LIST_ENTRIES = 256, MAX_ENTRY_CHARS = 256;
  const CORRUPT_REASON = "Collaboration access policy is invalid; check Preferences › Collaboration.";
  const PEER_EXACT = /^p[A-Za-z0-9_-]{22}$/;
  const PEER_EXPLICIT = /^p[A-Za-z0-9_-]{8,64}$/;
  const SSH_USER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
  const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const NUMERIC_IPV4_LABEL = /^(?:0x[0-9a-f]+|\d+)$/i;
  const UNSAFE_CHARS = /[\s"'`;&|$\\<>?#\x00-\x1f\x7f]/;
  const PREFIX_NUM = /^(?:0|[1-9]\d{0,2})$/;
  const PORT_NUM = /^[1-9]\d{0,4}$/;

  // ---- IPv4 / IPv6 parsing & bitwise CIDR matching -----------------------------------------------
  function parseIpv4(text) {
    const parts = String(text || "").split(".");
    if (parts.length !== 4) return null;
    const out = new Uint8Array(4);
    for (let i = 0; i < 4; i++) {
      const p = parts[i];
      if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return null;
      const n = Number(p);
      if (n < 0 || n > 255) return null;
      out[i] = n;
    }
    return out;
  }

  function formatIpv4(bytes) {
    return bytes[0] + "." + bytes[1] + "." + bytes[2] + "." + bytes[3];
  }

  function parseIpv6(raw) {
    let s = String(raw || "").trim();
    if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
    if (!s || s.includes("%") || UNSAFE_CHARS.test(s)) return null;
    const halves = s.split("::");
    if (halves.length > 2) return null;

    /** @param {string} side */
    const parseGroups = side => {
      if (!side) return [];
      const tokens = side.split(":");
      const words = [];
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (!tok) return null;
        if (tok.includes(".")) {
          if (i !== tokens.length - 1) return null;
          const v4 = parseIpv4(tok);
          if (!v4) return null;
          words.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
        } else {
          if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
          words.push(parseInt(tok, 16));
        }
      }
      return words;
    };

    const left = parseGroups(halves[0]);
    if (!left) return null;
    let words;
    if (halves.length === 1) {
      if (left.length !== 8) return null;
      words = left;
    } else {
      const right = parseGroups(halves[1]);
      if (!right) return null;
      const missing = 8 - left.length - right.length;
      if (missing < 1) return null;
      words = [...left, ...new Array(missing).fill(0), ...right];
    }
    const out = new Uint8Array(16);
    for (let i = 0; i < 8; i++) {
      out[i * 2] = (words[i] >>> 8) & 0xff;
      out[i * 2 + 1] = words[i] & 0xff;
    }
    return out;
  }

  // RFC 5952 canonical lowercase IPv6 text.
  function formatIpv6(bytes) {
    const words = [];
    for (let i = 0; i < 8; i++) words.push((bytes[i * 2] << 8) | bytes[i * 2 + 1]);
    let bestStart = -1, bestLen = 1, curStart = -1, curLen = 0;
    for (let i = 0; i < 8; i++) {
      if (words[i] === 0) {
        if (curStart < 0) curStart = i;
        curLen++;
        if (curLen > bestLen) { bestStart = curStart; bestLen = curLen; }
      } else {
        curStart = -1; curLen = 0;
      }
    }
    const hex = words.map(w => w.toString(16));
    if (bestStart < 0) return hex.join(":");
    const left = hex.slice(0, bestStart).join(":");
    const right = hex.slice(bestStart + bestLen).join(":");
    return left + "::" + right;
  }

  function maskBytes(bytes, prefix) {
    const out = new Uint8Array(bytes.length), full = prefix >>> 3, rem = prefix & 7;
    for (let i = 0; i < full; i++) out[i] = bytes[i];
    if (rem) out[full] = bytes[full] & ((0xff << (8 - rem)) & 0xff);
    return out;
  }

  function matchBytesPrefix(addr, net, prefix) {
    const full = prefix >>> 3, rem = prefix & 7;
    for (let i = 0; i < full; i++) if (addr[i] !== net[i]) return false;
    if (rem) {
      const mask = (0xff << (8 - rem)) & 0xff;
      if ((addr[full] & mask) !== (net[full] & mask)) return false;
    }
    return true;
  }

  // Extract underlying IPv4 from ::ffff:a.b.c.d (IPv4-mapped IPv6), or null.
  function unmapV4(v6) {
    for (let i = 0; i < 10; i++) if (v6[i] !== 0) return null;
    if (v6[10] !== 0xff || v6[11] !== 0xff) return null;
    return v6.subarray(12, 16);
  }

  const TS_V4_NET = new Uint8Array([100, 64, 0, 0]);
  const TS_V6_NET = new Uint8Array([0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

  function isTailscaleIpBytes(family, bytes) {
    if (family === 4) return matchBytesPrefix(bytes, TS_V4_NET, 10);
    const mapped = unmapV4(bytes);
    if (mapped) return matchBytesPrefix(mapped, TS_V4_NET, 10);
    return matchBytesPrefix(bytes, TS_V6_NET, 48);
  }

  function isTailscaleIp(ipText) {
    const v4 = parseIpv4(ipText);
    if (v4) return isTailscaleIpBytes(4, v4);
    const v6 = parseIpv6(ipText);
    if (v6) return isTailscaleIpBytes(6, v6);
    return false;
  }

  function isTailscaleHost(host) {
    const h = String(host || "").trim().toLowerCase().replace(/\.$/, "");
    return h.endsWith(".ts.net") && h.length > 7;
  }

  // ---- Hostname & SSH parsing --------------------------------------------------------------------
  function parseHostname(raw, allowWildcard) {
    let s = String(raw || "").trim().toLowerCase();
    if (s.endsWith(".")) s = s.slice(0, -1);
    if (!s || s.length > 253 || UNSAFE_CHARS.test(s)) return null;
    let wildcard = false;
    if (s.startsWith("*.")) {
      if (!allowWildcard) return null;
      wildcard = true;
      s = s.slice(2);
      if (!s) return null;
    }
    if (s.includes("*")) return null;
    const labels = s.split(".");
    for (const label of labels) if (!HOST_LABEL.test(label)) return null;
    // Reject all-numeric (decimal, octal, or 0x-hex) single/multi-label IPv4 forms so
    // non-canonical literals like 0x64400001, 0x64.0x40.0.1, or 0144.0100.0.1 cannot evade IP/CIDR rules.
    if (labels.every(l => NUMERIC_IPV4_LABEL.test(l))) return null;
    return {host: s, wildcard};
  }

  function parsePort(text) {
    if (!PORT_NUM.test(text)) return null;
    const n = Number(text);
    return n >= 1 && n <= 65535 ? n : null;
  }

  function parseSshPortTail(after) {
    if (!after) return {sshPort: null, remotePort: null};
    if (after.startsWith(":")) {
      const slash = after.indexOf("/");
      const sshPort = parsePort(slash >= 0 ? after.slice(1, slash) : after.slice(1));
      if (!sshPort) return null;
      if (slash < 0) return {sshPort, remotePort: null};
      const rp = after.slice(slash + 1);
      if (!rp || rp.includes("/")) return null;
      const remotePort = parsePort(rp);
      return remotePort ? {sshPort, remotePort} : null;
    }
    if (after.startsWith("/")) {
      const rp = after.slice(1);
      if (!rp || rp.includes("/")) return null;
      const remotePort = parsePort(rp);
      return remotePort ? {sshPort: null, remotePort} : null;
    }
    return null;
  }

  function parseSshIpv6(rest, user, allowWildcard) {
    const close = rest.indexOf("]");
    if (close < 2) return null;
    const inner = rest.slice(1, close), after = rest.slice(close + 1);
    if (inner.includes("/")) {
      if (!allowWildcard) return null;
      const cidr = parseCidr(inner);
      if (!cidr || cidr.family !== 6) return null;
      const tail = parseSshPortTail(after);
      if (!tail) return null;
      const host = formatIpv6(cidr.bytes);
      return {
        scheme: "ssh", user, sshPort: tail.sshPort, remotePort: tail.remotePort,
        host, hostKind: "cidr", family: 6, bytes: cidr.bytes, prefix: cidr.prefix, wildcard: false,
        target: (user ? user + "@" : "") + host + "/" + cidr.prefix
      };
    }
    const v6 = parseIpv6(inner);
    if (!v6) return null;
    let sshPort = null, remotePort = null, prefix = 128, bytes = v6, hostKind = "ip";
    if (after.startsWith("/")) {
      const segs = after.slice(1).split("/");
      if (segs.length === 1 && allowWildcard && PREFIX_NUM.test(segs[0]) && Number(segs[0]) <= 128) {
        prefix = Number(segs[0]); bytes = maskBytes(v6, prefix); hostKind = "cidr";
      } else if (segs.length === 1) {
        remotePort = parsePort(segs[0]); if (!remotePort) return null;
      } else if (segs.length === 2 && allowWildcard && PREFIX_NUM.test(segs[0]) && Number(segs[0]) <= 128) {
        remotePort = parsePort(segs[1]); if (!remotePort) return null;
        prefix = Number(segs[0]); bytes = maskBytes(v6, prefix); hostKind = "cidr";
      } else {
        return null;
      }
    } else if (after) {
      const tail = parseSshPortTail(after);
      if (!tail) return null;
      sshPort = tail.sshPort; remotePort = tail.remotePort;
    }
    const host = formatIpv6(bytes);
    return {
      scheme: "ssh", user, sshPort, remotePort,
      host, hostKind, family: 6, bytes, prefix, wildcard: false,
      target: (user ? user + "@" : "") + (hostKind === "cidr" ? host + "/" + prefix : host)
    };
  }

  // Parse ssh://[user@]host[:sshPort][/remotePort]. When allowWildcard is true (policy rules),
  // host may also be a wildcard suffix (*.ts.net) or an IPv4/IPv6 CIDR (ssh://100.64.0.0/10,
  // ssh://[fd7a:115c:a1e0::/48], with optional trailing /remotePort).
  function parseSshTarget(raw, allowWildcard = false) {
    const s = String(raw || "").trim();
    if (!/^ssh:\/\//i.test(s) || UNSAFE_CHARS.test(s) || s.length > 320) return null;
    let rest = s.slice(6);
    if (!rest) return null;
    let user = null;
    const at = rest.indexOf("@");
    if (at >= 0) {
      if (rest.indexOf("@", at + 1) >= 0) return null;
      user = rest.slice(0, at);
      if (!SSH_USER.test(user)) return null;
      rest = rest.slice(at + 1);
    }
    if (!rest) return null;
    if (rest.startsWith("[")) return parseSshIpv6(rest, user, allowWildcard);
    let sshPort = null, remotePort = null;

    const segs = rest.split("/");
    if (segs.length > 3 || (segs.length === 3 && !allowWildcard)) return null;
    const hostPort = segs[0];
    if (!hostPort) return null;
    let hostPart = hostPort;
    const colon = hostPort.lastIndexOf(":");
    if (colon >= 0) {
      if (hostPort.indexOf(":") !== colon) return null;
      hostPart = hostPort.slice(0, colon);
      sshPort = parsePort(hostPort.slice(colon + 1));
      if (!sshPort) return null;
    }
    const v4 = parseIpv4(hostPart);
    if (v4) {
      let prefix = 32, bytes = v4, hostKind = "ip";
      if (segs.length === 2) {
        if (allowWildcard && !sshPort && PREFIX_NUM.test(segs[1]) && Number(segs[1]) <= 32) {
          prefix = Number(segs[1]);
          bytes = maskBytes(v4, prefix);
          hostKind = "cidr";
        } else {
          remotePort = parsePort(segs[1]);
          if (!remotePort) return null;
        }
      } else if (segs.length === 3) {
        if (sshPort || !PREFIX_NUM.test(segs[1]) || Number(segs[1]) > 32) return null;
        remotePort = parsePort(segs[2]);
        if (!remotePort) return null;
        prefix = Number(segs[1]);
        bytes = maskBytes(v4, prefix);
        hostKind = "cidr";
      }
      const host = formatIpv4(bytes);
      return {
        scheme: "ssh", user, sshPort, remotePort,
        host, hostKind, family: 4, bytes, prefix, wildcard: false,
        target: (user ? user + "@" : "") + (hostKind === "cidr" ? host + "/" + prefix : host)
      };
    }
    if (segs.length > 2) return null;
    if (segs.length === 2) {
      remotePort = parsePort(segs[1]);
      if (!remotePort) return null;
    }
    const h = parseHostname(hostPart, allowWildcard);
    if (!h) return null;
    return {
      scheme: "ssh", user, sshPort, remotePort,
      host: h.host, hostKind: h.wildcard ? "wildcard" : "host",
      family: 0, bytes: null, prefix: 0, wildcard: h.wildcard,
      target: (user ? user + "@" : "") + (h.wildcard ? "*." : "") + h.host
    };
  }

  function parseCidr(raw) {
    const s = String(raw || "").trim();
    if (!s || UNSAFE_CHARS.test(s)) return null;
    const slash = s.indexOf("/");
    const addrPart = slash >= 0 ? s.slice(0, slash) : s;
    const prefixPart = slash >= 0 ? s.slice(slash + 1) : null;
    if (prefixPart !== null && !PREFIX_NUM.test(prefixPart)) return null;
    const v4 = parseIpv4(addrPart);
    if (v4) {
      const prefix = prefixPart === null ? 32 : Number(prefixPart);
      if (prefix < 0 || prefix > 32) return null;
      const net = maskBytes(v4, prefix);
      return {kind: "cidr", family: 4, bytes: net, prefix, canonical: formatIpv4(net) + "/" + prefix};
    }
    const v6 = parseIpv6(addrPart);
    if (v6) {
      const prefix = prefixPart === null ? 128 : Number(prefixPart);
      if (prefix < 0 || prefix > 128) return null;
      const net = maskBytes(v6, prefix);
      return {kind: "cidr", family: 6, bytes: net, prefix, canonical: formatIpv6(net) + "/" + prefix};
    }
    return null;
  }

  // ---- Policy entry parsing & validation ---------------------------------------------------------
  function parseEntry(raw) {
    if (typeof raw !== "string") return {ok: false, error: "Entry must be text."};
    const text = raw.trim();
    if (!text) return {ok: false, error: "Entry cannot be empty."};
    if (text.length > MAX_ENTRY_CHARS) return {ok: false, error: "Entry is too long (maximum 256 characters)."};
    if (UNSAFE_CHARS.test(text)) return {ok: false, error: "Entry contains spaces or unsupported characters."};

    // 1. Explicit peer ID prefix: peer:p...
    if (/^peer:/i.test(text)) {
      const id = text.slice(5);
      if (!PEER_EXPLICIT.test(id)) return {ok: false, error: "Invalid peer ID (expected p followed by 8–64 letters, digits, - or _)."};
      return {ok: true, entry: {kind: "peer", scope: "peer", peerId: id, canonical: id, raw: text}};
    }

    // 2. SSH target rule: ssh://[user@]host[:sshPort][/remotePort] or ssh://[user@]<cidr>[/remotePort]
    if (/^ssh:\/\//i.test(text)) {
      const ssh = parseSshTarget(text, true);
      if (!ssh) return {ok: false, error: "Invalid SSH target (use ssh://host, ssh://user@host, ssh://100.64.0.0/10, or ssh://user@*.ts.net)."};
      const hostCanon = ssh.family === 6
        ? "[" + ssh.host + (ssh.hostKind === "cidr" ? "/" + ssh.prefix : "") + "]"
        : ssh.hostKind === "cidr"
          ? ssh.host + "/" + ssh.prefix
          : (ssh.wildcard ? "*." + ssh.host : ssh.host);
      const canonical = "ssh://" + (ssh.user ? ssh.user + "@" : "") + hostCanon +
        (ssh.sshPort ? ":" + ssh.sshPort : "") + (ssh.remotePort ? "/" + ssh.remotePort : "");
      return {ok: true, entry: {kind: "ssh", scope: "target", ssh, canonical, raw: text}};
    }

    // 3. IPv4 / IPv6 address or CIDR
    if (text.includes("/") || text.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(text)) {
      const cidr = parseCidr(text);
      if (!cidr) return {ok: false, error: "Invalid IP address or CIDR range (examples: 192.168.1.0/24, 100.64.0.0/10, fd7a:115c:a1e0::/48)."};
      return {ok: true, entry: {...cidr, scope: "target", raw: text}};
    }

    // 4. Bare Waffle peer ID (exact 23-char p<22>, or p<8..64> containing uppercase or underscore)
    if (!text.includes(".") && (PEER_EXACT.test(text) || (PEER_EXPLICIT.test(text) && /[A-Z_]/.test(text)))) {
      return {ok: true, entry: {kind: "peer", scope: "peer", peerId: text, canonical: text, raw: text}};
    }

    // 5. Hostname or wildcard suffix (*.ts.net, *.local, dgx, cadence-server)
    const host = parseHostname(text, true);
    if (host) {
      const canonical = host.wildcard ? "*." + host.host : host.host;
      return {ok: true, entry: {kind: host.wildcard ? "wildcard" : "host", scope: "target", host: host.host, wildcard: host.wildcard, canonical, raw: text}};
    }

    return {ok: false, error: "Enter an IP, CIDR (10.0.0.0/8), hostname (*.ts.net, dgx), ssh://target, or peer ID (p…)."};
  }

  function validateEntry(raw) {
    const r = parseEntry(raw);
    return r.ok ? {ok: true, kind: r.entry.kind, canonical: r.entry.canonical, error: null} : {ok: false, kind: null, canonical: null, error: r.error};
  }

  function validateList(list) {
    if (!Array.isArray(list)) {
      return {ok: false, valid: [], invalid: [{index: -1, raw: String(list ?? ""), error: "List must be an array."}]};
    }
    const valid = [], invalid = [];
    for (let i = 0; i < list.length; i++) {
      const raw = list[i];
      if (i >= MAX_LIST_ENTRIES) {
        invalid.push({index: i, raw: String(raw ?? ""), error: "Exceeds the 256-entry limit."});
        continue;
      }
      const r = parseEntry(raw);
      if (r.ok) valid.push(r.entry);
      else invalid.push({index: i, raw: String(raw ?? ""), error: r.error});
    }
    return {ok: invalid.length === 0, valid, invalid};
  }

  // ---- Policy normalisation & corruption detection -----------------------------------------------
  function defaults() {
    return {includeTailscale: true, allowlist: [], blocklist: []};
  }

  function inspectList(list) {
    if (list === undefined) return {out: [], entries: [], corrupt: false};
    if (!Array.isArray(list)) return {out: [], entries: [], corrupt: true};
    let corrupt = list.length > MAX_LIST_ENTRIES;
    const seen = new Set(), out = [], entries = [];
    const limit = Math.min(list.length, MAX_LIST_ENTRIES);
    for (let i = 0; i < limit; i++) {
      const item = list[i];
      if (typeof item !== "string") { corrupt = true; continue; }
      const t = item.trim();
      if (!t || t.length > MAX_ENTRY_CHARS) { corrupt = true; continue; }
      const parsed = parseEntry(t);
      if (!parsed.ok) { corrupt = true; continue; }
      const key = parsed.entry.kind + "|" + parsed.entry.canonical;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(t);
      entries.push(parsed.entry);
    }
    return {out, entries, corrupt};
  }

  function inspectPolicy(policy) {
    if (policy === null || policy === undefined) {
      return {includeTailscale: true, allowlist: [], blocklist: [], allowEntries: [], blockEntries: [], corrupt: false};
    }
    if (typeof policy !== "object" || Array.isArray(policy)) {
      return {includeTailscale: false, allowlist: [], blocklist: [], allowEntries: [], blockEntries: [], corrupt: true};
    }
    let corrupt = policy.corrupt === true;
    if ("includeTailscale" in policy && policy.includeTailscale !== undefined && typeof policy.includeTailscale !== "boolean") {
      corrupt = true;
    }
    const allow = inspectList(policy.allowlist);
    const block = inspectList(policy.blocklist);
    if (allow.corrupt || block.corrupt) corrupt = true;
    return {
      includeTailscale: policy.includeTailscale !== false,
      allowlist: allow.out,
      blocklist: block.out,
      allowEntries: allow.entries,
      blockEntries: block.entries,
      corrupt
    };
  }

  function normalizePolicy(policy) {
    const p = inspectPolicy(policy);
    return p.corrupt
      ? {includeTailscale: p.includeTailscale, allowlist: p.allowlist, blocklist: p.blocklist, corrupt: true}
      : {includeTailscale: p.includeTailscale, allowlist: p.allowlist, blocklist: p.blocklist};
  }

  // ---- Target parsing & rule matching ------------------------------------------------------------
  function parseTarget(target) {
    if (target && typeof target === "object") {
      if (typeof target.url === "string") return parseTarget(target.url);
      if (typeof target.address === "string") return parseTarget(target.address);
      if (typeof target.host === "string") {
        const scheme = typeof target.scheme === "string" ? target.scheme.toLowerCase() : "ws";
        if (scheme === "ssh") {
          const u = typeof target.user === "string" && target.user ? target.user + "@" : "";
          const h = target.host.includes(":") && !target.host.startsWith("[") ? "[" + target.host + "]" : target.host;
          const sp = target.sshPort ? ":" + target.sshPort : "";
          const rp = target.remotePort ? "/" + target.remotePort : "";
          return parseTarget("ssh://" + u + h + sp + rp);
        }
        return parseTarget(target.host + (target.port ? ":" + target.port : ""));
      }
      return null;
    }
    const s = String(target || "").trim();
    if (!s || s.length > 512) return null;
    if (s === "local" || s === "pair") return {scheme: s, special: true, raw: s};
    if (UNSAFE_CHARS.test(s)) return null;

    if (/^ssh:\/\//i.test(s)) {
      const ssh = parseSshTarget(s, false);
      if (!ssh) return null;
      return {
        scheme: "ssh", special: false, raw: s,
        user: ssh.user, sshPort: ssh.sshPort || DEFAULT_SSH_PORT, remotePort: ssh.remotePort || DEFAULT_REMOTE_PORT,
        host: ssh.host, family: ssh.family, bytes: ssh.bytes
      };
    }

    let scheme = "", rest = s;
    const sm = /^(wss?|https?):\/\//i.exec(s);
    if (sm) {
      scheme = sm[1].toLowerCase();
      rest = s.slice(sm[0].length);
      const pathAt = rest.indexOf("/");
      if (pathAt >= 0) rest = rest.slice(0, pathAt);
      if (rest.includes("@")) return null;
    } else {
      rest = rest.replace(/\/+$/, "");
      if (rest.includes("/") || rest.includes("@")) return null;
    }
    if (!rest) return null;

    let hostPart = rest, port = null;
    if (rest.startsWith("[")) {
      const close = rest.indexOf("]");
      if (close < 2) return null;
      hostPart = rest.slice(1, close);
      const after = rest.slice(close + 1);
      if (after) {
        if (!after.startsWith(":")) return null;
        port = parsePort(after.slice(1));
        if (!port) return null;
      }
      const v6 = parseIpv6(hostPart);
      if (!v6) return null;
      return {scheme, special: false, raw: s, user: null, port, host: formatIpv6(v6), family: 6, bytes: v6};
    }

    const firstColon = rest.indexOf(":");
    const lastColon = rest.lastIndexOf(":");
    if (firstColon >= 0 && firstColon !== lastColon) {
      const v6 = parseIpv6(rest);
      if (!v6) return null;
      return {scheme, special: false, raw: s, user: null, port: null, host: formatIpv6(v6), family: 6, bytes: v6};
    }

    if (lastColon >= 0) {
      hostPart = rest.slice(0, lastColon);
      port = parsePort(rest.slice(lastColon + 1));
      if (!port) return null;
    }
    const v4 = parseIpv4(hostPart);
    if (v4) return {scheme, special: false, raw: s, user: null, port, host: formatIpv4(v4), family: 4, bytes: v4};
    const h = parseHostname(hostPart, false);
    if (!h) return null;
    return {scheme, special: false, raw: s, user: null, port, host: h.host, family: 0, bytes: null};
  }

  function matchIpAgainstCidr(targetFamily, targetBytes, ruleFamily, ruleBytes, rulePrefix) {
    if (targetFamily === ruleFamily) return matchBytesPrefix(targetBytes, ruleBytes, rulePrefix);
    // Prevent IPv4-mapped IPv6 bypasses (::ffff:a.b.c.d <-> a.b.c.d).
    if (targetFamily === 6 && ruleFamily === 4) {
      const mapped = unmapV4(targetBytes);
      return mapped ? matchBytesPrefix(mapped, ruleBytes, rulePrefix) : false;
    }
    if (targetFamily === 4 && ruleFamily === 6 && rulePrefix >= 96) {
      const mappedNet = unmapV4(ruleBytes);
      return mappedNet ? matchBytesPrefix(targetBytes, mappedNet, rulePrefix - 96) : false;
    }
    return false;
  }

  function matchHostRule(targetHost, ruleHost, wildcard) {
    if (!targetHost) return false;
    if (wildcard) return targetHost.endsWith("." + ruleHost) && targetHost.length > ruleHost.length + 1;
    return targetHost === ruleHost;
  }

  function matchTargetEntry(entry, parsed) {
    if (entry.scope !== "target") return false;
    if (entry.kind === "cidr") {
      return parsed.family > 0 && matchIpAgainstCidr(parsed.family, parsed.bytes, entry.family, entry.bytes, entry.prefix);
    }
    if (entry.kind === "host" || entry.kind === "wildcard") {
      return parsed.family === 0 && matchHostRule(parsed.host, entry.host, entry.wildcard);
    }
    if (entry.kind === "ssh") {
      if (parsed.scheme !== "ssh") return false;
      const rule = entry.ssh;
      if (rule.user && parsed.user !== rule.user) return false;
      if (rule.sshPort && parsed.sshPort !== rule.sshPort) return false;
      if (rule.remotePort && parsed.remotePort !== rule.remotePort) return false;
      if (rule.family > 0) {
        return parsed.family > 0 && matchIpAgainstCidr(parsed.family, parsed.bytes, rule.family, rule.bytes, rule.prefix);
      }
      return parsed.family === 0 && matchHostRule(parsed.host, rule.host, rule.wildcard);
    }
    return false;
  }

  function isTailscaleTarget(target) {
    const parsed = parseTarget(target);
    if (!parsed || parsed.special) return false;
    if (parsed.family > 0) return isTailscaleIpBytes(parsed.family, parsed.bytes);
    return isTailscaleHost(parsed.host);
  }

  function evaluateTarget(policy, target) {
    const parsed = parseTarget(target);
    if (!parsed) return {allowed: false, reason: "Invalid network target address.", matched: null};
    if (parsed.special) return {allowed: true, reason: "Local session target.", matched: null};

    const p = inspectPolicy(policy);
    if (p.corrupt) return {allowed: false, corrupt: true, reason: CORRUPT_REASON, matched: null};
    const block = p.blockEntries.filter(e => e.scope === "target");
    for (const rule of block) {
      if (matchTargetEntry(rule, parsed)) {
        return {allowed: false, reason: "Blocked by Network & Access Policy (" + rule.raw + ").", matched: rule.raw};
      }
    }

    const isTs = parsed.family > 0 ? isTailscaleIpBytes(parsed.family, parsed.bytes) : isTailscaleHost(parsed.host);
    if (isTs && !p.includeTailscale) {
      return {allowed: false, reason: "Tailscale is disabled in Network & Access Policy.", matched: "includeTailscale"};
    }

    const allow = p.allowEntries.filter(e => e.scope === "target");
    if (allow.length) {
      for (const rule of allow) {
        if (matchTargetEntry(rule, parsed)) {
          return {allowed: true, reason: "Allowed by Network & Access Policy (" + rule.raw + ").", matched: rule.raw};
        }
      }
      return {allowed: false, reason: "Not matched by the Network & Access Policy allowlist.", matched: null};
    }

    return {allowed: true, reason: "Allowed.", matched: null};
  }

  function evaluatePeer(policy, peerId) {
    if (typeof peerId !== "string" || !PEER_EXPLICIT.test(peerId)) {
      return {allowed: false, reason: "Invalid peer ID.", matched: null};
    }
    const p = inspectPolicy(policy);
    if (p.corrupt) return {allowed: false, corrupt: true, reason: CORRUPT_REASON, matched: null};
    const block = p.blockEntries.filter(e => e.scope === "peer");
    for (const rule of block) {
      if (rule.peerId === peerId) {
        return {allowed: false, reason: "Peer " + peerId + " is blocked by Network & Access Policy.", matched: rule.raw};
      }
    }
    const allow = p.allowEntries.filter(e => e.scope === "peer");
    if (allow.length) {
      for (const rule of allow) {
        if (rule.peerId === peerId) {
          return {allowed: true, reason: "Peer allowed by Network & Access Policy.", matched: rule.raw};
        }
      }
      return {allowed: false, reason: "Peer " + peerId + " is not in the Network & Access Policy allowlist.", matched: null};
    }
    return {allowed: true, reason: "Allowed.", matched: null};
  }

  function extractCidrsFromEntries(entries) {
    const out = [], seen = new Set();
    const push = c => { if (!seen.has(c)) { seen.add(c); out.push(c); } };
    for (const rule of entries) {
      if (rule.kind !== "cidr") continue;
      push(rule.canonical);
      // Mirror IPv4-mapped IPv6 CIDRs (>= /96) as IPv4 CIDRs so dual-stack listeners cannot be bypassed.
      if (rule.family === 6 && rule.prefix >= 96) {
        const mapped = unmapV4(rule.bytes);
        if (mapped) push(formatIpv4(maskBytes(mapped, rule.prefix - 96)) + "/" + (rule.prefix - 96));
      }
    }
    return out;
  }

  function listenerFilters(policy) {
    const p = inspectPolicy(policy);
    if (p.corrupt) {
      return {includeTailscale: false, allowCidrs: [], blockCidrs: ["0.0.0.0/0", "::/0"], corrupt: true};
    }
    return {
      includeTailscale: p.includeTailscale,
      allowCidrs: extractCidrsFromEntries(p.allowEntries),
      blockCidrs: extractCidrsFromEntries(p.blockEntries)
    };
  }

  function describe(policy) {
    const p = inspectPolicy(policy);
    const lines = [];
    if (p.corrupt) lines.push(CORRUPT_REASON);
    const allowTargets = p.allowEntries.filter(e => e.scope === "target"), allowPeers = p.allowEntries.filter(e => e.scope === "peer");
    const blockTargets = p.blockEntries.filter(e => e.scope === "target"), blockPeers = p.blockEntries.filter(e => e.scope === "peer");
    lines.push(p.includeTailscale ? "Tailscale: enabled (100.64.0.0/10, fd7a:115c:a1e0::/48, *.ts.net)" : "Tailscale: disabled");
    lines.push(allowTargets.length
      ? "Network allowlist: only " + allowTargets.length + (allowTargets.length === 1 ? " rule" : " rules") + " allowed"
      : "Network allowlist: empty (all permitted networks allowed)");
    if (allowPeers.length) lines.push("Peer allowlist: only " + allowPeers.length + (allowPeers.length === 1 ? " peer ID" : " peer IDs") + " allowed");
    if (blockTargets.length || blockPeers.length) {
      lines.push("Blocklist (always wins): " + p.blockEntries.length + (p.blockEntries.length === 1 ? " entry" : " entries"));
    } else {
      lines.push("Blocklist: none");
    }
    return lines;
  }

  return Object.freeze({
    PREF_KEY: "collab.accessPolicy",
    defaults,
    normalizePolicy,
    parseEntry,
    validateEntry,
    validateList,
    parseTarget,
    parseSshTarget,
    evaluateTarget,
    evaluatePeer,
    checkDial: evaluateTarget,
    checkPeer: evaluatePeer,
    listenerFilters,
    isTailscaleIp,
    isTailscaleHost,
    isTailscaleTarget,
    describe,
    constants: Object.freeze({
      DEFAULT_SSH_PORT, DEFAULT_REMOTE_PORT,
      MAX_LIST_ENTRIES, MAX_ENTRY_CHARS,
      TAILSCALE_V4: "100.64.0.0/10", TAILSCALE_V6: "fd7a:115c:a1e0::/48"
    })
  });
})();
