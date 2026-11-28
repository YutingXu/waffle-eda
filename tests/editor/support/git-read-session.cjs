"use strict";

const {execFile,spawn} = require("node:child_process");
const run = require("node:util").promisify(execFile);
const REQUEST_LIMIT = 512 * 1024, REPLY_LIMIT = 64 * 1024 * 1024;
const READ_TIMEOUT = 15000;

// The browser fixture gives refs and log the same process lifetime as a desktop folder grant.
function gitReader(helper, project) {
  const argv = ["-I","-B",helper,"--project",project];
  const sessions = new Set(), oneShots = new Set();
  const abort = new AbortController();
  let active, closing;

  function abandon(session) {
    if (active === session) active = null;
    session.pending?.finish(null);
    if (session.child.exitCode == null && session.child.signalCode == null) session.child.kill("SIGKILL");
  }

  function start() {
    const child = spawn("python3",[...argv,"--read-session"],{stdio:["pipe","pipe","ignore"]});
    const session = {child, pending:null};
    sessions.add(session);
    session.done = new Promise(resolve => child.once("close", () => {
      abandon(session);
      sessions.delete(session);
      resolve();
    }));
    child.on("error", () => abandon(session));
    child.stdin.on("error", () => abandon(session));
    child.stdout.on("error", () => abandon(session));
    child.stdout.on("data", chunk => {
      const request = session.pending, newline = chunk.indexOf(10);
      if (!request || (newline >= 0 && newline !== chunk.length - 1)) { abandon(session); return; }
      request.bytes += chunk.length;
      if (request.bytes > REPLY_LIMIT) { abandon(session); return; }
      request.chunks.push(chunk);
      if (newline < 0) return;
      const frame = Buffer.concat(request.chunks,request.bytes);
      const text = frame.toString("latin1",1,frame.length - 1);
      if (/[^\x00-\x7f]/.test(text) || (frame[0] !== 43 && frame[0] !== 45)) { abandon(session); return; }
      try {
        const value = JSON.parse(text);
        if (frame[0] === 43 && value && typeof value === "object" && !Array.isArray(value))
          request.finish({value});
        else if (frame[0] === 45 && typeof value === "string") request.finish({error:value});
        else abandon(session);
      } catch { abandon(session); }
    });
    return session;
  }

  async function read(op,args = {}) {
    if (op !== "refs" && op !== "log") throw Error("Unexpected fixture query " + op);
    if (closing) throw Error("The fixture Git grant closed.");
    const line = JSON.stringify([op,args]) + "\n";
    if (!active?.pending && Buffer.byteLength(line) <= REQUEST_LIMIT) {
      const startedSession = !active;
      const session = active ||= start();
      const reply = await new Promise(resolve => {
        const timer = setTimeout(() => abandon(session),READ_TIMEOUT);
        session.pending = {bytes:0, chunks:[], finish(value) {
          clearTimeout(timer);
          session.pending = null;
          resolve(value);
        }};
        session.child.stdin.write(line);
      });
      if (reply && Object.hasOwn(reply,"error")) throw Error(reply.error);
      if (reply) return {...reply, transport:"session", startedSession};
    }
    if (closing) throw Error("The fixture Git grant closed.");
    const command = run("python3",[...argv,"--query",op,"--args",JSON.stringify(args)],
      {maxBuffer:REPLY_LIMIT, timeout:READ_TIMEOUT, signal:abort.signal, killSignal:"SIGKILL"});
    oneShots.add(command);
    try {
      return {value:JSON.parse((await command).stdout), transport:"one-shot", startedSession:false};
    } finally { oneShots.delete(command); }
  }

  function close() {
    return closing ||= (async () => {
      abort.abort();
      active?.child.stdin.end();
      const open = [...sessions];
      const timer = setTimeout(() => open.forEach(abandon),2000);
      try { await Promise.allSettled([...open.map(session => session.done),...oneShots]); }
      finally { clearTimeout(timer); }
    })();
  }

  return {read, close};
}

module.exports = gitReader;
