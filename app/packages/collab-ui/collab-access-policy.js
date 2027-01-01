"use strict";
// @ts-check
// WaffleCollabAccessPolicy: network & peer access policy for live collaboration sessions.
// Headless and DOM-free: used by Share/Preferences UI, outbound dial checks, peer admission,
// and native LAN/Tailscale listener CIDR filters.
//
// Policy shape (pref "collab.accessPolicy"):
//   { version: 1, includeTailscale: true, allowlist: [], blocklist: [] }
// Precedence: blocklist ALWAYS overrides allowlist; includeTailscale:false blocks Tailscale;
// empty allowlist for a scope (target or peer) allows permitted targets/peers minus blocklist.
globalThis.WaffleCollabAccessPolicy = (() => {
  const SCHEMA_VERSION = 1, DEFAULT_SSH_PORT = 22, DEFAULT_REMOTE_PORT = 48765;
  const MAX_LIST_ENTRIES = 256, MAX_ENTRY_CHARS = 256;
  const CORRUPT_REASON = "Collaboration access policy is invalid; check Preferences › Collaboration.";
  const NON_CIDR_ALLOW_REASON = "Network allowlist contains only host or SSH rules, which cannot be enforced by IP-based LAN listeners. Add IP/CIDR entries or clear the allowlist.";
  const PEER_EXACT = /^p[A-Za-z0-9_-]{22}$/;
  const PEER_EXPLICIT = /^p[A-Za-z0-9_-]{8,64}$/;
  const SSH_USER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
  const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const SSH_HOST_LABEL = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/;
  const NUMERIC_IPV4_LABEL = /^(?:0x[0-9a-f]+|\d+)$/i;
  const UNSAFE_CHARS = /[\s"'`;&|$\\<>?#\x00-\x1f\x7f]/;
  const PREFIX_NUM = /^(?:0|[1-9]\d{0,2})$/;
  const PORT_NUM = /^[1-9]\d{0,4}$/;
  const TS_V4_NET = new Uint8Array([100, 64, 0, 0]);
  const TS_V6_NET = new Uint8Array([0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const DEFAULT_POLICY = Object.freeze({
    version: SCHEMA_VERSION, includeTailscale: true,
    allowlist: Object.freeze([]), blocklist: Object.freeze([])
  });
  const FROZEN_CACHE = new WeakMap();

  // ---- IPv4 / IPv6 parsing & bitwise CIDR matching -----------------------------------------------
  function parseIpv4(text) {
    const parts = String(text || "").split(".");
    if (parts.length !== 4) return null;
    const out = new Uint8Array(4);
    for (let i = 0; i < 4; i++) {
      if (!PREFIX_NUM.test(parts[i])) return null;
      const n = Number(parts[i]);
      if (n < 0 || n > 255) return null;
      out[i] = n;
    }
    return out;
  }

  const formatIpv4 = b => b[0] + "." + b[1] + "." + b[2] + "." + b[3];

  function parseIpv6(raw) {
    let s = String(raw || "").trim();
    if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
    if (!s || s.includes("%") || UNSAFE_CHARS.test(s)) return null;
    const halves = s.split("::");
    if (halves.length > 2) return null;
    /** @param {string} side @param {boolean} allowV4 */
    const parseGroups = (side, allowV4) => {
      if (!side) return [];
      const tokens = side.split(":"), words = [];
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (!tok) return null;
        if (tok.includes(".")) {
          if (!allowV4 || i !== tokens.length - 1) return null;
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
    const left = parseGroups(halves[0], halves.length === 1);
    if (!left) return null;
    let words = left;
    if (halves.length === 1) {
      if (left.length !== 8) return null;
    } else {
      const right = parseGroups(halves[1], true);
      if (!right) return null;
      const missing = 8 - left.length - right.length;
      if (missing < 1) return null;
      words = [...left, ...new Array(missing).fill(0), ...right];
    }
    const out = new Uint8Array(16);
    for (let i = 0; i < 8; i++) { out[i * 2] = (words[i] >>> 8) & 0xff; out[i * 2 + 1] = words[i] & 0xff; }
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
        if (++curLen > bestLen) { bestStart = curStart; bestLen = curLen; }
      } else { curStart = -1; curLen = 0; }
    }
    const hex = words.map(w => w.toString(16));
    return bestStart < 0 ? hex.join(":") : hex.slice(0, bestStart).join(":") + "::" + hex.slice(bestStart + bestLen).join(":");
  }

  function maskBytes(bytes, prefix) {
    const out = new Uint8Array(bytes.length), full = prefix >>> 3, rem = prefix & 7;
    for (let i = 0; i < full; i++) out[i] = bytes[i];
    if (rem) out[full] = bytes[full] & ((0xff << (8 - rem)) & 0xff);
    return out;
  }

  const hasZeroHostBits = (bytes, prefix) => {
    const m = maskBytes(bytes, prefix);
    return bytes.every((b, i) => b === m[i]);
  };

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
  const unmapV4 = v6 => v6[10] === 0xff && v6[11] === 0xff && v6.subarray(0, 10).every(b => b === 0) ? v6.subarray(12, 16) : null;

  function isTailscaleIpBytes(family, bytes) {
    if (family === 4) return matchBytesPrefix(bytes, TS_V4_NET, 10);
    const mapped = unmapV4(bytes);
    return mapped ? matchBytesPrefix(mapped, TS_V4_NET, 10) : matchBytesPrefix(bytes, TS_V6_NET, 48);
  }

  function isTailscaleIp(ipText) {
    const v4 = parseIpv4(ipText), bytes = v4 || parseIpv6(ipText);
    return bytes ? isTailscaleIpBytes(v4 ? 4 : 6, bytes) : false;
  }

  function isTailscaleHost(host) {
    const h = String(host || "").trim().toLowerCase().replace(/\.$/, "");
    return h.endsWith(".ts.net") && h.length > 7;
  }

  // ---- Shared hostname, port, host:port, CIDR & SSH parsers --------------------------------------
  function parseHostname(raw, allowWildcard, allowUnderscore = false) {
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
    const labelRe = allowUnderscore ? SSH_HOST_LABEL : HOST_LABEL, labels = s.split(".");
    for (const label of labels) if (!labelRe.test(label)) return null;
    // Reject all-numeric (decimal, octal, or 0x-hex) IPv4 forms so non-canonical literals cannot evade IP/CIDR rules.
    return labels.every(l => NUMERIC_IPV4_LABEL.test(l)) ? null : {host: s, wildcard};
  }

  function parsePort(text) {
    if (!PORT_NUM.test(text)) return null;
    const n = Number(text);
    return n >= 1 && n <= 65535 ? n : null;
  }

  function parseSshPortTail(after) {
    if (!after) return {sshPort: null, remotePort: null};
    const m = /^(?::(\d+))?(?:\/(\d+))?$/.exec(after);
    if (!m || (!m[1] && !m[2])) return null;
    const sshPort = m[1] ? parsePort(m[1]) : null, remotePort = m[2] ? parsePort(m[2]) : null;
    return (m[1] && !sshPort) || (m[2] && !remotePort) ? null : {sshPort, remotePort};
  }

  // Parse [v6][:port], bare v6 (when allowBareV6), v4[:port], or host[:port].
  /** @param {string} raw @param {{allowWildcard?: boolean, allowUnderscore?: boolean, allowBareV6?: boolean}} [opts] */
  function parseHostPort(raw, opts = {}) {
    if (!raw) return null;
    if (raw.startsWith("[")) {
      const close = raw.indexOf("]");
      if (close < 2) return null;
      const after = raw.slice(close + 1);
      let port = null;
      if (after) {
        if (!after.startsWith(":")) return null;
        port = parsePort(after.slice(1));
        if (!port) return null;
      }
      const v6 = parseIpv6(raw.slice(1, close));
      return v6 ? {host: formatIpv6(v6), hostKind: "ip", family: 6, bytes: v6, wildcard: false, port} : null;
    }
    const firstColon = raw.indexOf(":"), lastColon = raw.lastIndexOf(":");
    if (firstColon >= 0 && firstColon !== lastColon) {
      if (!opts.allowBareV6) return null;
      const v6 = parseIpv6(raw);
      return v6 ? {host: formatIpv6(v6), hostKind: "ip", family: 6, bytes: v6, wildcard: false, port: null} : null;
    }
    let hostPart = raw, port = null;
    if (lastColon >= 0) {
      hostPart = raw.slice(0, lastColon);
      port = parsePort(raw.slice(lastColon + 1));
      if (!port) return null;
    }
    const v4 = parseIpv4(hostPart);
    if (v4) return {host: formatIpv4(v4), hostKind: "ip", family: 4, bytes: v4, wildcard: false, port};
    const h = parseHostname(hostPart, !!opts.allowWildcard, !!opts.allowUnderscore);
    return h ? {host: h.host, hostKind: h.wildcard ? "wildcard" : "host", family: 0, bytes: null, wildcard: h.wildcard, port} : null;
  }

  function parseCidr(raw) {
    const s = String(raw || "").trim();
    if (!s || UNSAFE_CHARS.test(s)) return null;
    const slash = s.indexOf("/"), addr = slash >= 0 ? s.slice(0, slash) : s, pStr = slash >= 0 ? s.slice(slash + 1) : null;
    if (pStr !== null && !PREFIX_NUM.test(pStr)) return null;
    const v4 = parseIpv4(addr), bytes = v4 || parseIpv6(addr);
    if (!bytes) return null;
    const family = v4 ? 4 : 6, max = family === 4 ? 32 : 128;
    const prefix = pStr === null ? max : Number(pStr);
    if (prefix < 0 || prefix > max) return null;
    const net = maskBytes(bytes, prefix);
    return {kind: "cidr", family, bytes: net, prefix, canonical: (family === 4 ? formatIpv4(net) : formatIpv6(net)) + "/" + prefix};
  }

  function makeSsh(user, sshPort, remotePort, host, hostKind, family, bytes, prefix, wildcard) {
    const hostText = hostKind === "cidr" ? host + "/" + prefix : (wildcard ? "*." + host : host);
    return {scheme: "ssh", user, sshPort, remotePort, host, hostKind, family, bytes, prefix, wildcard, target: (user ? user + "@" : "") + hostText};
  }

  // Parse ssh://[user@]host[:sshPort][/remotePort]. When allowWildcard is true (policy rules),
  // supports wildcards (*.ts.net), bracketed IPv6 CIDRs (ssh://[addr/prefix][:sshPort][/remotePort];
  // /<port> after ']' is ALWAYS remotePort), and IPv4 CIDRs with zeroed host bits (ssh://100.64.0.0/10[:sshPort][/remotePort]).
  function parseSshTarget(raw, allowWildcard = false) {
    const s = String(raw || "").trim();
    if (!/^ssh:\/\//i.test(s) || UNSAFE_CHARS.test(s) || s.length > 320) return null;
    let rest = s.slice(6), user = null;
    const at = rest.indexOf("@");
    if (at >= 0) {
      if (rest.indexOf("@", at + 1) >= 0) return null;
      user = rest.slice(0, at);
      if (!SSH_USER.test(user)) return null;
      rest = rest.slice(at + 1);
    }
    if (!rest) return null;

    if (rest.startsWith("[")) {
      const close = rest.indexOf("]");
      if (close < 2) return null;
      const inner = rest.slice(1, close), tail = parseSshPortTail(rest.slice(close + 1));
      if (!tail) return null;
      if (inner.includes("/")) {
        if (!allowWildcard) return null;
        const cidr = parseCidr(inner);
        return cidr && cidr.family === 6 ? makeSsh(user, tail.sshPort, tail.remotePort, formatIpv6(cidr.bytes), "cidr", 6, cidr.bytes, cidr.prefix, false) : null;
      }
      const v6 = parseIpv6(inner);
      return v6 ? makeSsh(user, tail.sshPort, tail.remotePort, formatIpv6(v6), "ip", 6, v6, 128, false) : null;
    }

    const slash = rest.indexOf("/"), head = slash >= 0 ? rest.slice(0, slash) : rest, after = slash >= 0 ? rest.slice(slash) : "";
    const hp = parseHostPort(head, {allowWildcard, allowUnderscore: true});
    if (!hp) return null;

    if (hp.family === 4 && allowWildcard && !hp.port && after) {
      const m = /^\/(0|[1-9]\d{0,2})(?=$|[:/])(.*)$/.exec(after);
      if (m && Number(m[1]) <= 32) {
        const prefix = Number(m[1]);
        if (!hasZeroHostBits(hp.bytes, prefix)) return null;
        const tail = parseSshPortTail(m[2]);
        return tail ? makeSsh(user, tail.sshPort, tail.remotePort, formatIpv4(hp.bytes), "cidr", 4, hp.bytes, prefix, false) : null;
      }
    }

    let remotePort = null;
    if (after) {
      const tail = parseSshPortTail(after);
      if (!tail || tail.sshPort !== null) return null;
      remotePort = tail.remotePort;
    }
    return makeSsh(user, hp.port, remotePort, hp.host, hp.hostKind, hp.family, hp.bytes, hp.family === 4 ? 32 : 0, hp.wildcard);
  }

  // ---- Policy entry parsing & unified list scanning ----------------------------------------------
  function parseEntry(raw) {
    if (typeof raw !== "string") return {ok: false, error: "Entry must be text."};
    const text = raw.trim();
    if (!text) return {ok: false, error: "Entry cannot be empty."};
    if (text.length > MAX_ENTRY_CHARS) return {ok: false, error: "Entry is too long (maximum 256 characters)."};
    if (UNSAFE_CHARS.test(text)) return {ok: false, error: "Entry contains spaces or unsupported characters."};

    if (/^peer:/i.test(text)) {
      const id = text.slice(5);
      if (!PEER_EXPLICIT.test(id)) return {ok: false, error: "Invalid peer ID (expected p followed by 8–64 letters, digits, - or _)."};
      return {ok: true, entry: {kind: "peer", scope: "peer", peerId: id, canonical: id, raw: text}};
    }
    if (/^ssh:\/\//i.test(text)) {
      const ssh = parseSshTarget(text, true);
      if (!ssh) return {ok: false, error: "Invalid SSH target (use ssh://host, ssh://user@host, ssh://100.64.0.0/10, ssh://[fd7a:115c:a1e0::/48], or ssh://user@*.ts.net)."};
      const hostCanon = ssh.family === 6
        ? "[" + ssh.host + (ssh.hostKind === "cidr" ? "/" + ssh.prefix : "") + "]"
        : ssh.hostKind === "cidr" ? ssh.host + "/" + ssh.prefix : (ssh.wildcard ? "*." + ssh.host : ssh.host);
      const canonical = "ssh://" + (ssh.user ? ssh.user + "@" : "") + hostCanon +
        (ssh.sshPort ? ":" + ssh.sshPort : "") + (ssh.remotePort ? "/" + ssh.remotePort : "");
      return {ok: true, entry: {kind: "ssh", scope: "target", ssh, canonical, raw: text}};
    }
    if (text.includes("/") || text.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(text)) {
      const cidr = parseCidr(text);
      if (!cidr) return {ok: false, error: "Invalid IP address or CIDR range (examples: 192.168.1.0/24, 100.64.0.0/10, fd7a:115c:a1e0::/48)."};
      return {ok: true, entry: {...cidr, scope: "target", raw: text}};
    }
    // Bare peer ID: exact 23-char p<22> outside all-lowercase hyphenated hostname syntax.
    if (!text.includes(".") && PEER_EXACT.test(text) && !HOST_LABEL.test(text)) {
      return {ok: true, entry: {kind: "peer", scope: "peer", peerId: text, canonical: text, raw: text}};
    }
    const host = parseHostname(text, true, false);
    if (host) {
      const canonical = host.wildcard ? "*." + host.host : host.host;
      return {ok: true, entry: {kind: host.wildcard ? "wildcard" : "host", scope: "target", host: host.host, wildcard: host.wildcard, canonical, raw: text}};
    }
    return {ok: false, error: "Enter an IP, CIDR (10.0.0.0/8), hostname (*.ts.net, dgx), ssh://target, or peer ID (peer:p…)."};
  }

  function validateEntry(raw) {
    const r = parseEntry(raw);
    return r.ok ? {ok: true, kind: r.entry.kind, canonical: r.entry.canonical, error: null} : {ok: false, kind: null, canonical: null, error: r.error};
  }

  function scanList(list, label) {
    if (!Array.isArray(list)) {
      const msg = "List must be an array.";
      return {ok: false, out: [], entries: [], valid: [], invalid: [{index: -1, raw: String(list ?? ""), error: msg}], errors: [(label ? label + ": " : "") + msg], corrupt: true};
    }
    /** @type {any[]} */ const valid = [];
    /** @type {any[]} */ const invalid = [];
    /** @type {string[]} */ const out = [];
    /** @type {any[]} */ const entries = [];
    /** @type {string[]} */ const errors = [];
    const seen = new Set(), seenRaw = new Set();
    let corrupt = list.length > MAX_LIST_ENTRIES;
    for (let i = 0; i < list.length; i++) {
      const raw = list[i];
      if (i >= MAX_LIST_ENTRIES) {
        const err = "Exceeds the 256-entry limit.";
        invalid.push({index: i, raw: String(raw ?? ""), error: err});
        if (i === MAX_LIST_ENTRIES) errors.push((label ? label + ": " : "") + err);
        continue;
      }
      const r = parseEntry(raw);
      if (r.ok) {
        valid.push(r.entry);
        const key = r.entry.kind + "|" + r.entry.canonical;
        if (!seen.has(key)) { seen.add(key); out.push(r.entry.raw); entries.push(r.entry); }
      } else {
        corrupt = true;
        invalid.push({index: i, raw: String(raw ?? ""), error: r.error});
        errors.push((label ? label + " entry " + (i + 1) + ": " : "") + r.error);
        // Preserve raw invalid string entries so Preferences UI can render and repair them.
        if (typeof raw === "string") {
          const trimmed = raw.trim();
          if (trimmed && !seenRaw.has(trimmed)) { seenRaw.add(trimmed); out.push(trimmed); }
        }
      }
    }
    return {ok: invalid.length === 0, out, entries, valid, invalid, errors, corrupt};
  }

  function validateList(list) {
    const r = scanList(list, "");
    return {ok: r.ok, valid: r.valid, invalid: r.invalid};
  }

  // ---- Policy normalisation, schema versioning & corruption detection ----------------------------
  const defaults = () => ({version: SCHEMA_VERSION, includeTailscale: true, allowlist: [], blocklist: []});

  function inspectPolicy(policy) {
    if (policy === null || policy === undefined) {
      return {version: SCHEMA_VERSION, includeTailscale: true, allowlist: [], blocklist: [], allowEntries: [], blockEntries: [], errors: [], corrupt: false};
    }
    if (typeof policy !== "object" || Array.isArray(policy)) {
      return {version: SCHEMA_VERSION, includeTailscale: false, allowlist: [], blocklist: [], allowEntries: [], blockEntries: [], errors: [CORRUPT_REASON], corrupt: true};
    }
    const cacheable = Object.isFrozen(policy) &&
      (!Array.isArray(policy.allowlist) || Object.isFrozen(policy.allowlist)) &&
      (!Array.isArray(policy.blocklist) || Object.isFrozen(policy.blocklist));
    if (cacheable) {
      const cached = FROZEN_CACHE.get(policy);
      if (cached) return cached;
    }
    /** @type {string[]} */ const errors = [];
    let corrupt = policy.corrupt === true, version = SCHEMA_VERSION;
    if ("version" in policy && policy.version !== undefined && policy.version !== SCHEMA_VERSION) {
      corrupt = true;
      version = policy.version;
      errors.push("Unsupported collaboration access policy version: " + String(policy.version) + " (expected " + SCHEMA_VERSION + ").");
    }
    if ("includeTailscale" in policy && policy.includeTailscale !== undefined && typeof policy.includeTailscale !== "boolean") {
      corrupt = true;
      errors.push("includeTailscale must be true or false.");
    }
    const allow = policy.allowlist === undefined ? {out: [], entries: [], errors: [], corrupt: false} : scanList(policy.allowlist, "Allowlist");
    const block = policy.blocklist === undefined ? {out: [], entries: [], errors: [], corrupt: false} : scanList(policy.blocklist, "Blocklist");
    if (allow.corrupt || block.corrupt) corrupt = true;
    errors.push(...allow.errors, ...block.errors);
    if (corrupt && !errors.length) errors.push(CORRUPT_REASON);
    const res = {
      version, includeTailscale: policy.includeTailscale !== false,
      allowlist: allow.out, blocklist: block.out,
      allowEntries: allow.entries, blockEntries: block.entries, errors, corrupt
    };
    if (cacheable) {
      Object.freeze(res.allowlist);
      Object.freeze(res.blocklist);
      Object.freeze(res.errors);
      Object.freeze(res);
      FROZEN_CACHE.set(policy, res);
    }
    return res;
  }

  function normalize(raw) {
    const p = inspectPolicy(raw);
    const policy = p.corrupt
      ? {version: p.version, includeTailscale: p.includeTailscale, allowlist: [...p.allowlist], blocklist: [...p.blocklist], corrupt: true, errors: [...p.errors]}
      : {version: SCHEMA_VERSION, includeTailscale: p.includeTailscale, allowlist: [...p.allowlist], blocklist: [...p.blocklist]};
    return {policy, errors: [...p.errors], corrupt: p.corrupt};
  }

  const normalizePolicy = raw => normalize(raw).policy;

  // ---- Target parsing & rule matching ------------------------------------------------------------
  function parseTarget(target) {
    if (target && typeof target === "object") {
      if (typeof target.url === "string") return parseTarget(target.url);
      if (typeof target.address === "string") return parseTarget(target.address);
      if (typeof target.host === "string") {
        const scheme = typeof target.scheme === "string" ? target.scheme.trim().toLowerCase() : "";
        const rawHost = target.host.trim();
        if (!rawHost) return null;
        const h = rawHost.includes(":") && !rawHost.startsWith("[") ? "[" + rawHost + "]" : rawHost;
        if (scheme === "ssh") {
          const u = typeof target.user === "string" && target.user ? target.user + "@" : "";
          const sp = target.sshPort != null && target.sshPort !== "" ? ":" + target.sshPort : "";
          const rp = target.remotePort != null && target.remotePort !== "" ? "/" + target.remotePort : "";
          return parseTarget("ssh://" + u + h + sp + rp);
        }
        if (scheme && !/^(?:wss?|https?)$/.test(scheme)) return null;
        const p = target.port != null && target.port !== "" ? ":" + target.port : "";
        return parseTarget((scheme ? scheme + "://" : "") + h + p);
      }
      return null;
    }
    const s = String(target || "").trim();
    if (!s || s.length > 512) return null;
    if (s === "local" || s === "pair") return {scheme: s, special: true, raw: s};
    if (UNSAFE_CHARS.test(s)) return null;
    if (/^ssh:\/\//i.test(s)) {
      const ssh = parseSshTarget(s, false);
      return ssh ? {scheme: "ssh", special: false, raw: s, user: ssh.user, sshPort: ssh.sshPort, remotePort: ssh.remotePort || DEFAULT_REMOTE_PORT, host: ssh.host, family: ssh.family, bytes: ssh.bytes} : null;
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
    const hp = parseHostPort(rest, {allowBareV6: true});
    return hp ? {scheme, special: false, raw: s, user: null, port: hp.port, host: hp.host, family: hp.family, bytes: hp.bytes} : null;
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

  const matchHostRule = (targetHost, ruleHost, wildcard) =>
    !!targetHost && (wildcard ? targetHost.endsWith("." + ruleHost) && targetHost.length > ruleHost.length + 1 : targetHost === ruleHost);

  function matchTargetEntry(entry, parsed, isBlock) {
    if (entry.kind === "cidr") return parsed.family > 0 && matchIpAgainstCidr(parsed.family, parsed.bytes, entry.family, entry.bytes, entry.prefix);
    if (entry.kind === "host" || entry.kind === "wildcard") return parsed.family === 0 && matchHostRule(parsed.host, entry.host, entry.wildcard);
    if (entry.kind === "ssh") {
      if (parsed.scheme !== "ssh") return false;
      const rule = entry.ssh;
      if (rule.user) {
        if (parsed.user !== null) { if (parsed.user !== rule.user) return false; }
        else if (!isBlock) return false; // Unknown ~/.ssh/config User fails closed on both allowlists and blocklists.
      }
      if (rule.sshPort) {
        if (parsed.sshPort !== null) { if (parsed.sshPort !== rule.sshPort) return false; }
        else if (!isBlock) return false; // Unknown ~/.ssh/config port fails closed on both allowlists and blocklists.
      }
      if (rule.remotePort && parsed.remotePort !== rule.remotePort) return false;
      return rule.family > 0
        ? parsed.family > 0 && matchIpAgainstCidr(parsed.family, parsed.bytes, rule.family, rule.bytes, rule.prefix)
        : parsed.family === 0 && matchHostRule(parsed.host, rule.host, rule.wildcard);
    }
    return false;
  }

  function matchScoped(entries, scope, predicate) {
    let count = 0;
    for (const e of entries) if (e.scope === scope) { count++; if (predicate(e)) return {hit: e, count}; }
    return {hit: null, count};
  }

  function isTailscaleTarget(target) {
    const parsed = parseTarget(target);
    if (!parsed || parsed.special) return false;
    return parsed.family > 0 ? isTailscaleIpBytes(parsed.family, parsed.bytes) : isTailscaleHost(parsed.host);
  }

  function evaluateParsedTarget(policy, parsed) {
    const p = inspectPolicy(policy);
    if (p.corrupt) return {allowed: false, corrupt: true, reason: CORRUPT_REASON, matched: null};
    if (parsed.special) return {allowed: true, reason: "Local session target.", matched: null};
    const blk = matchScoped(p.blockEntries, "target", r => matchTargetEntry(r, parsed, true));
    if (blk.hit) return {allowed: false, reason: "Blocked by the network and access policy (" + blk.hit.raw + ").", matched: blk.hit.raw};
    const isTs = parsed.family > 0 ? isTailscaleIpBytes(parsed.family, parsed.bytes) : isTailscaleHost(parsed.host);
    if (isTs && !p.includeTailscale) return {allowed: false, reason: "Tailscale is disabled in the network and access policy.", matched: "includeTailscale"};
    const alw = matchScoped(p.allowEntries, "target", r => matchTargetEntry(r, parsed, false));
    if (alw.hit) return {allowed: true, reason: "Allowed by the network and access policy (" + alw.hit.raw + ").", matched: alw.hit.raw};
    if (alw.count) return {allowed: false, reason: "Not matched by the network and access policy allowlist.", matched: null};
    return {allowed: true, reason: "Allowed.", matched: null};
  }

  function evaluateTarget(policy, target) {
    const parsed = parseTarget(target);
    if (!parsed) return {allowed: false, reason: "Invalid network target address.", matched: null};
    if (parsed.scheme === "local") return {allowed: true, reason: "Local session target.", matched: null};
    return evaluateParsedTarget(policy, parsed);
  }

  function checkAddress(policy, ipStr) {
    const s = String(ipStr || "").trim(), v4 = parseIpv4(s), bytes = v4 || parseIpv6(s);
    if (!bytes) return {allowed: false, reason: "Invalid IP address.", matched: null};
    return evaluateParsedTarget(policy, {scheme: "", special: false, raw: s, user: null, port: null, host: v4 ? formatIpv4(v4) : formatIpv6(bytes), family: v4 ? 4 : 6, bytes});
  }

  function evaluatePeer(policy, peerId) {
    if (typeof peerId !== "string" || !PEER_EXPLICIT.test(peerId)) return {allowed: false, reason: "Invalid peer ID.", matched: null};
    const p = inspectPolicy(policy);
    if (p.corrupt) return {allowed: false, corrupt: true, reason: CORRUPT_REASON, matched: null};
    const blk = matchScoped(p.blockEntries, "peer", r => r.peerId === peerId);
    if (blk.hit) return {allowed: false, reason: "Peer " + peerId + " is blocked by the network and access policy.", matched: blk.hit.raw};
    const alw = matchScoped(p.allowEntries, "peer", r => r.peerId === peerId);
    if (alw.hit) return {allowed: true, reason: "Peer allowed by the network and access policy.", matched: alw.hit.raw};
    if (alw.count) return {allowed: false, reason: "Peer " + peerId + " is not in the network and access policy allowlist.", matched: null};
    return {allowed: true, reason: "Allowed.", matched: null};
  }

  function extractCidrsFromEntries(entries) {
    const out = [], seen = new Set();
    for (const rule of entries) {
      if (rule.kind !== "cidr") continue;
      let cidr = rule.canonical;
      // Fold IPv4-mapped IPv6 CIDRs (::ffff:a.b.c.d/96..128) to a single IPv4 CIDR so native
      // dual-stack listeners stay within the 256-entry cap and match unmapped peer IPs.
      if (rule.family === 6 && rule.prefix >= 96) {
        const mapped = unmapV4(rule.bytes);
        if (mapped) cidr = formatIpv4(maskBytes(mapped, rule.prefix - 96)) + "/" + (rule.prefix - 96);
      }
      if (!seen.has(cidr)) { seen.add(cidr); out.push(cidr); }
    }
    return out;
  }

  function listenerFilters(policy) {
    const p = inspectPolicy(policy);
    if (p.corrupt) return {includeTailscale: false, allowCidrs: [], blockCidrs: ["0.0.0.0/0", "::/0"], corrupt: true, reason: p.errors[0] || CORRUPT_REASON};
    const allowCidrs = extractCidrsFromEntries(p.allowEntries);
    if (allowCidrs.length === 0 && p.allowEntries.some(e => e.scope === "target")) {
      return {includeTailscale: p.includeTailscale, allowCidrs: [], blockCidrs: ["0.0.0.0/0", "::/0"], nonCidrAllow: true, reason: NON_CIDR_ALLOW_REASON};
    }
    return {includeTailscale: p.includeTailscale, allowCidrs, blockCidrs: extractCidrsFromEntries(p.blockEntries)};
  }

  function outboundFilters(policy) {
    const p = inspectPolicy(policy);
    if (p.corrupt) return {includeTailscale: false, allowCidrs: [], blockCidrs: ["0.0.0.0/0", "::/0"], corrupt: true, reason: p.errors[0] || CORRUPT_REASON};
    return {includeTailscale: p.includeTailscale, allowCidrs: [], blockCidrs: extractCidrsFromEntries(p.blockEntries)};
  }

  function describe(policy) {
    const p = inspectPolicy(policy), lines = [];
    if (p.corrupt) lines.push(CORRUPT_REASON);
    const allowTargets = p.allowEntries.filter(e => e.scope === "target").length;
    const allowPeers = p.allowEntries.length - allowTargets;
    lines.push(p.includeTailscale ? "Tailscale: enabled (100.64.0.0/10, fd7a:115c:a1e0::/48, *.ts.net)" : "Tailscale: disabled");
    lines.push(allowTargets ? "Network allowlist: only " + allowTargets + (allowTargets === 1 ? " rule" : " rules") + " allowed" : "Network allowlist: empty (all permitted networks allowed)");
    if (allowPeers) lines.push("Peer allowlist: only " + allowPeers + (allowPeers === 1 ? " peer ID" : " peer IDs") + " allowed");
    lines.push(p.blockEntries.length ? "Blocklist (always wins): " + p.blockEntries.length + (p.blockEntries.length === 1 ? " entry" : " entries") : "Blocklist: none");
    return lines;
  }

  return Object.freeze({
    PREF_KEY: "collab.accessPolicy",
    DEFAULT_POLICY, defaults, normalize, normalizePolicy,
    parseEntry, parseRule: parseEntry, validateEntry, validateList,
    parseTarget, parseSshTarget,
    evaluateTarget, evaluatePeer, checkAddress,
    checkDial: evaluateTarget, checkPeer: evaluatePeer,
    listenerFilters, nativeOptions: listenerFilters, outboundFilters,
    isTailscaleIp, isTailscaleHost, isTailscaleTarget, describe,
    constants: Object.freeze({
      SCHEMA_VERSION, DEFAULT_SSH_PORT, DEFAULT_REMOTE_PORT,
      MAX_LIST_ENTRIES, MAX_ENTRY_CHARS,
      TAILSCALE_V4: "100.64.0.0/10", TAILSCALE_V6: "fd7a:115c:a1e0::/48"
    })
  });
})();
