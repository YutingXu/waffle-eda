"use strict";

// One little-endian three-slot stdio frame for Node. Callers pack arguments
// and encode responses; this module owns exact reads, the 12-byte header,
// and complete writes. Slot lengths are UTF-8 byte counts.
const fs = require("node:fs");
const WAIT_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;

function readExact(size, allowEnd = false, incomplete = "Incomplete request.") {
  const buffer = Buffer.allocUnsafe(size);
  let offset = 0, backoff = 1;
  while (offset < size) {
    let length;
    try {
      length = fs.readSync(0, buffer, offset, size - offset);
    } catch (error) {
      if (error && error.code === "EOF") length = 0;
      else if (error && error.code === "EAGAIN") {
        if (WAIT_BUF) Atomics.wait(WAIT_BUF, 0, 0, backoff);
        backoff = Math.min(backoff * 2, 10);
        continue;
      } else throw error;
    }
    if (!length) { if (allowEnd && !offset) return null; throw Error(incomplete); }
    backoff = 1;
    offset += length;
  }
  return buffer;
}

const NEWLINE = Buffer.from("\n");
const MAX_IOV = 64;

function writeExactVec(chunks) {
  const buffers = [];
  for (const chunk of chunks) {
    if (!chunk) continue;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length) buffers.push(buf);
  }
  if (!buffers.length) return;
  if (typeof fs.writevSync === "function" && buffers.length > 1) {
    let index = 0, offset = 0;
    while (index < buffers.length) {
      const end = Math.min(buffers.length, index + MAX_IOV);
      let view;
      if (offset) view = [buffers[index].subarray(offset), ...buffers.slice(index + 1, end)];
      else if (index === 0 && end === buffers.length) view = buffers;
      else view = buffers.slice(index, end);
      let written = fs.writevSync(1, view);
      if (written <= 0) throw Error("Short vectored write made no progress.");
      while (written > 0 && index < buffers.length) {
        const left = buffers[index].length - offset;
        if (written < left) { offset += written; written = 0; }
        else { written -= left; index++; offset = 0; }
      }
    }
    return;
  }
  for (const buf of buffers) {
    for (let sent = 0; sent < buf.length;) sent += fs.writeSync(1, buf, sent, buf.length - sent);
  }
}

function writeExact(contents) {
  if (Array.isArray(contents)) return writeExactVec(contents);
  const bytes = Buffer.isBuffer(contents) ? contents : Buffer.from(contents);
  for (let sent = 0; sent < bytes.length;) sent += fs.writeSync(1, bytes, sent, bytes.length - sent);
}

function readFrame(incomplete = "Incomplete request.") {
  const header = readExact(12, true, incomplete);
  if (!header) return null;
  const lengths = [header.readUInt32LE(0), header.readUInt32LE(4), header.readUInt32LE(8)];
  const slots = lengths.map(length => readExact(length, false, incomplete).toString("utf8"));
  return {lengths, slots, large: lengths[1] + lengths[2] >= 1048576};
}

module.exports = {readExact, writeExact, writeExactVec, readFrame, NEWLINE};
