import { parentPort, workerData } from "node:worker_threads";
import fs from "node:fs";

const { wasmPath, sab } = workerData;
const ctrl = new Int32Array(sab, 0, 4); // [0]=state (0=empty,1=ready,2=eof), [1]=byteLen
const buf = new Uint8Array(sab, 16);

const wasmBytes = fs.readFileSync(wasmPath);
const mod = new WebAssembly.Module(wasmBytes);

let memory;
let stdoutBuf = "";
let stderrBuf = "";
let exitCode = 0;

class ProcExit extends Error {
  constructor(code) {
    super(`proc_exit(${code})`);
    this.code = code;
  }
}

function readNextChunk() {
  for (;;) {
    const st = Atomics.load(ctrl, 0);
    if (st === 1) {
      const len = Atomics.load(ctrl, 1);
      const copy = buf.slice(0, len);
      Atomics.store(ctrl, 0, 0);
      Atomics.notify(ctrl, 0, 1);
      return copy;
    }
    if (st === 2) {
      return null; // EOF
    }
    Atomics.wait(ctrl, 0, 0);
  }
}

let pendingIn = new Uint8Array(0);
let pendingOff = 0;

const imports = {
  wasi_snapshot_preview1: {
    environ_sizes_get(countPtr, bufSizePtr) {
      const dv = new DataView(memory.buffer);
      dv.setUint32(countPtr, 0, true);
      dv.setUint32(bufSizePtr, 0, true);
      return 0;
    },
    environ_get() {
      return 0;
    },
    clock_time_get(_id, _precision, timePtr) {
      const dv = new DataView(memory.buffer);
      dv.setBigUint64(timePtr, 0n, true);
      return 0;
    },
    fd_read(fd, iovsPtr, iovsLen, nreadPtr) {
      if (fd !== 0) return 8; // EBADF
      if (pendingOff >= pendingIn.length) {
        const chunk = readNextChunk();
        if (chunk === null) {
          new DataView(memory.buffer).setUint32(nreadPtr, 0, true);
          return 0;
        }
        pendingIn = chunk;
        pendingOff = 0;
      }
      const dv = new DataView(memory.buffer);
      const mem = new Uint8Array(memory.buffer);
      let total = 0;
      for (let i = 0; i < iovsLen && pendingOff < pendingIn.length; i++) {
        const ptr = dv.getUint32(iovsPtr + i * 8, true);
        const len = dv.getUint32(iovsPtr + i * 8 + 4, true);
        const avail = pendingIn.length - pendingOff;
        const n = Math.min(len, avail);
        mem.set(pendingIn.subarray(pendingOff, pendingOff + n), ptr);
        pendingOff += n;
        total += n;
      }
      dv.setUint32(nreadPtr, total, true);
      return 0;
    },
    fd_write(fd, iovsPtr, iovsLen, nwrittenPtr) {
      const dv = new DataView(memory.buffer);
      const mem = new Uint8Array(memory.buffer);
      let total = 0;
      const chunks = [];
      for (let i = 0; i < iovsLen; i++) {
        const ptr = dv.getUint32(iovsPtr + i * 8, true);
        const len = dv.getUint32(iovsPtr + i * 8 + 4, true);
        chunks.push(mem.slice(ptr, ptr + len));
        total += len;
      }
      const combined = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        combined.set(c, off);
        off += c.length;
      }
      const text = new TextDecoder().decode(combined);
      if (fd === 1) {
        stdoutBuf += text;
        let nl;
        while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
          const line = stdoutBuf.slice(0, nl).replace(/\r$/, "");
          stdoutBuf = stdoutBuf.slice(nl + 1);
          parentPort.postMessage({ type: "line", line });
        }
      } else if (fd === 2) {
        stderrBuf += text;
      }
      dv.setUint32(nwrittenPtr, total, true);
      return 0;
    },
    proc_exit(code) {
      throw new ProcExit(code);
    },
  },
};

try {
  const inst = new WebAssembly.Instance(mod, imports);
  memory = inst.exports.memory;
  inst.exports._start();
} catch (err) {
  if (err instanceof ProcExit) {
    exitCode = err.code;
  } else {
    parentPort.postMessage({
      type: "error",
      message: String(err?.stack || err),
      stderr: stderrBuf,
    });
    process.exit(1);
  }
}

parentPort.postMessage({ type: "exit", code: exitCode, stderr: stderrBuf });
