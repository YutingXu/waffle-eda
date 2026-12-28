"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const {prelude} = require("./packed-mirror.cjs");

const app = path.resolve(__dirname, "../../app");
// A worker that holds a board packed runs with its rows guarded (packed-mirror.cjs).
const packed = new Set(["shell/loader-workers/design-worker.js", "packages/pcb-pours/live-pour-worker.js"].map(f => path.join(app, f)));
const types = {".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".wasm": "application/wasm"};
const isolationHeaders = Object.freeze({
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
});

// One loopback fixture handler. Callers pass mount, MIME, cache, and read options.
// beforeRead(pathname) can hold a real response; a rejected hold destroys it. plain: no guard on packed rows, to time them.
// isolated (default true): emit COOP/COEP/CORP so Chromium enables crossOriginIsolated / SharedArrayBuffer.
function createStaticServer({root, roots, base, mime, cacheControl, beforeRead, decode, requireFile, body, missing, plain, isolated = true} = {}) {
  const custom = root != null || roots != null || base != null;
  const mount = custom ? path.resolve(base || root || app) : app;
  const allow = (roots || [root || app]).map(dir => path.resolve(dir));
  const readFile = body === "buffer";
  const absent = missing || "writeHead";
  return http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    const named = decode ? decodeURIComponent(pathname) : pathname;
    const file = path.resolve(mount, "." + named);
    if (custom) {
      if (!allow.some(dir => file.startsWith(dir + path.sep))) { res.writeHead(404).end(); return; }
    } else if (!file.startsWith(app + path.sep)) { res.writeHead(404).end(); return; }
    const send = () => {
      if (res.destroyed) return;
      if (requireFile && !fs.statSync(file, {throwIfNoEntry: false})?.isFile()) { res.writeHead(404).end(); return; }
      const type = typeof mime === "function" ? mime(file) : (mime || types)[path.extname(file)] || "application/octet-stream";
      const fail = () => {
        if (res.destroyed) return;
        if (absent === "end") res.end();
        else if (absent === "status") { res.statusCode = 404; res.end(); }
        else res.writeHead(404).end();
      };
      if (readFile) {
        fs.promises.readFile(file).then(data => {
          if (res.destroyed) return;
          const headers = {"Content-Type": type};
          if (isolated) Object.assign(headers, isolationHeaders);
          if (cacheControl) headers["Cache-Control"] = cacheControl;
          res.writeHead(200, headers);
          if (!plain && packed.has(file)) res.write(prelude);
          res.end(data);
        }, fail);
        return;
      }
      res.setHeader("Content-Type", type);
      if (isolated) for (const [k, v] of Object.entries(isolationHeaders)) res.setHeader(k, v);
      if (cacheControl) res.setHeader("Cache-Control", cacheControl);
      if (!plain && packed.has(file)) res.write(prelude);
      fs.createReadStream(file).on("error", () => {
        if (absent === "writeHead") res.writeHead(404).end();
        else fail();
      }).pipe(res);
    };
    const held = beforeRead?.(named);
    if (held) held.then(send, () => res.destroy());
    else send();
  });
}

async function serveApp(options = {}) {
  const server = createStaticServer(options);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const index = options.index === undefined ? "/index.html" : options.index;
  return {url: `http://127.0.0.1:${server.address().port}${index}`,
    close: () => new Promise(resolve => server.close(resolve))};
}

module.exports = serveApp;
module.exports.createStaticServer = createStaticServer;
module.exports.isolationHeaders = isolationHeaders;
