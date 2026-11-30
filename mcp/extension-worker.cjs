"use strict";
// Unprivileged child-process worker for one Waffle extension realm.
// Spawned by mcp/extension-host.cjs with env: {}, stdio: ["pipe", "pipe", "ignore"],
// and Node --permission --allow-fs-read=<this file only>.
// Captures minimal stdio/vm/timer primitives, locks down Node module/process/network
// globals BEFORE creating any vm context, and runs extension code in an isolated vm.

const vm = require("node:vm");
const Module = require("node:module");

const stdin = process.stdin;
const stdoutWrite = process.stdout.write.bind(process.stdout);
const createContext = vm.createContext.bind(vm);
const runInContext = vm.runInContext.bind(vm);
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);

Module._load = function disabledModuleLoad(id) {
  throw Error("Module access disabled in extension worker: " + String(id));
};

function lockUndefined(obj, prop) {
  if (!obj) return;
  try {
    Object.defineProperty(obj, prop, {
      value: undefined,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  } catch {}
}

for (const prop of ["getBuiltinModule", "binding", "_linkedBinding", "dlopen", "mainModule"]) {
  lockUndefined(process, prop);
}
for (const prop of [
  "fetch", "Request", "Response", "Headers", "WebSocket", "EventSource",
  "require", "module", "Buffer", "global", "process",
]) {
  lockUndefined(globalThis, prop);
}

const CODEC = `const __enc = (k, v) => v instanceof ArrayBuffer ? {$ab: Array.from(new Uint8Array(v))} : ArrayBuffer.isView(v) ? {$view: v.constructor.name, $ab: Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))} : v;
const __dec = (k, v) => v && typeof v === "object" && Array.isArray(v.$ab) ? (b => v.$view ? new globalThis[v.$view](b) : b)(new Uint8Array(v.$ab).buffer) : v;`;

const BOOT = CODEC + `(function(){
  "use strict";
  const post = globalThis.__hostPost; delete globalThis.__hostPost;
  const nativeTimeout = globalThis.__nativeSetTimeout; delete globalThis.__nativeSetTimeout;
  const nativeClear = globalThis.__nativeClearTimeout; delete globalThis.__nativeClearTimeout;
  const inbox = [];
  globalThis.self = globalThis;
  self.postMessage = m => post(JSON.stringify(m, __enc));
  self.addEventListener = (type, f) => { if (type === "message") inbox.push(f); };
  globalThis.__deliver = text => { const data = JSON.parse(text, __dec); for (const f of inbox) f({data}); };
  const live = new Map(); let id = 0, ticking = false, dead = false;
  const tick = () => {
    const now = Date.now();
    for (const [k, t] of [...live]) {
      if (t.at <= now && live.delete(k)) {
        if (t.every) live.set(k, {...t, at: now + t.every});
        t.f();
      }
    }
    if (live.size && !dead) nativeTimeout(tick, 4); else ticking = false;
  };
  const add = (f, ms, every) => {
    if (dead) return 0;
    live.set(++id, {f, at: Date.now() + (ms || 0), every});
    if (!ticking) { ticking = true; nativeTimeout(tick, 0); }
    return id;
  };
  globalThis.setTimeout = (f, ms) => add(f, ms, 0);
  globalThis.setInterval = (f, ms) => add(f, ms, Math.max(1, ms || 0));
  globalThis.clearTimeout = globalThis.clearInterval = k => { live.delete(k); };
  globalThis.__stopTimers = () => { dead = true; live.clear(); };
  if (typeof globalThis.TextEncoder !== "function") {
    globalThis.TextEncoder = class TextEncoder {
      get encoding() { return "utf-8"; }
      encode(input = "") {
        const s = String(input), out = new Uint8Array(s.length * 3);
        let n = 0;
        for (let i = 0; i < s.length; i++) {
          let c = s.charCodeAt(i);
          if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
            const d = s.charCodeAt(i + 1);
            if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
          }
          if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
          if (c < 0x80) out[n++] = c;
          else if (c < 0x800) { out[n++] = 0xc0 | c >> 6; out[n++] = 0x80 | c & 63; }
          else if (c < 0x10000) { out[n++] = 0xe0 | c >> 12; out[n++] = 0x80 | c >> 6 & 63; out[n++] = 0x80 | c & 63; }
          else { out[n++] = 0xf0 | c >> 18; out[n++] = 0x80 | c >> 12 & 63; out[n++] = 0x80 | c >> 6 & 63; out[n++] = 0x80 | c & 63; }
        }
        return out.slice(0, n);
      }
    };
  }
  if (typeof globalThis.TextDecoder !== "function") {
    globalThis.TextDecoder = class TextDecoder {
      constructor(label = "utf-8") {
        const l = String(label).trim().toLowerCase();
        if (l !== "utf-8" && l !== "utf8") throw RangeError("Unsupported encoding: " + label);
        this.encoding = "utf-8";
      }
      decode(input) {
        const b = input instanceof ArrayBuffer ? new Uint8Array(input)
          : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
          : new Uint8Array(0);
        const parts = [], units = [];
        const flush = () => { if (units.length) { parts.push(String.fromCharCode.apply(null, units)); units.length = 0; } };
        for (let i = 0; i < b.length; i++) {
          const x = b[i];
          let c = 0xfffd;
          if (x < 0x80) c = x;
          else if ((x & 0xe0) === 0xc0 && i + 1 < b.length && (b[i + 1] & 0xc0) === 0x80) {
            c = ((x & 0x1f) << 6) | (b[++i] & 0x3f);
            if (c < 0x80) c = 0xfffd;
          } else if ((x & 0xf0) === 0xe0 && i + 2 < b.length && (b[i + 1] & 0xc0) === 0x80 && (b[i + 2] & 0xc0) === 0x80) {
            c = ((x & 0x0f) << 12) | ((b[++i] & 0x3f) << 6) | (b[++i] & 0x3f);
            if (c < 0x800 || (c >= 0xd800 && c <= 0xdfff)) c = 0xfffd;
          } else if ((x & 0xf8) === 0xf0 && i + 3 < b.length && (b[i + 1] & 0xc0) === 0x80 && (b[i + 2] & 0xc0) === 0x80 && (b[i + 3] & 0xc0) === 0x80) {
            c = ((x & 0x07) << 18) | ((b[++i] & 0x3f) << 12) | ((b[++i] & 0x3f) << 6) | (b[++i] & 0x3f);
            if (c < 0x10000 || c > 0x10ffff) c = 0xfffd;
          }
          if (c > 0xffff) {
            c -= 0x10000;
            units.push(0xd800 + (c >> 10), 0xdc00 + (c & 1023));
          } else {
            units.push(c);
          }
          if (units.length >= 8192) flush();
        }
        flush();
        return parts.join("");
      }
    };
  }
  void nativeClear;
})();`;

let deliver = null;
let stopTimers = null;
let dead = false;

function sendLine(obj) {
  if (!dead) stdoutWrite(JSON.stringify(obj) + "\n");
}

function initRealm(source) {
  const hostPost = text => {
    if (!dead) sendLine({t: "msg", text});
  };
  const ctx = createContext({
    __hostPost: hostPost,
    __nativeSetTimeout: nativeSetTimeout,
    __nativeClearTimeout: nativeClearTimeout,
  });
  runInContext(BOOT, ctx);
  deliver = runInContext("__deliver", ctx);
  stopTimers = runInContext("__stopTimers", ctx);
  runInContext("delete globalThis.__deliver; delete globalThis.__stopTimers;", ctx);
  runInContext(source, ctx);
}

let buf = "";
stdin.setEncoding("utf8");
stdin.on("data", chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let m;
    try {
      m = JSON.parse(line);
    } catch (err) {
      sendLine({t: "error", message: err?.message || String(err)});
      continue;
    }
    try {
      if (m.t === "init") {
        initRealm(m.source);
      } else if (m.t === "msg" && deliver) {
        deliver(m.text);
      } else if (m.t === "terminate") {
        dead = true;
        stopTimers?.();
        stdin.destroy();
      }
    } catch (err) {
      sendLine({t: "error", message: err?.message || String(err)});
    }
  }
});
stdin.on("end", () => {
  dead = true;
  stopTimers?.();
});
