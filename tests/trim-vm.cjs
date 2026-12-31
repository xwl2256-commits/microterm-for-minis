// Node 24+: node tests/trim-vm.cjs [dist] [1|2]
// The entire data disk lives in private worker RAM. This tests dispatch, not
// real OPFS/APFS space reclamation. Never mount or format the guest data disk.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {Worker, MessageChannel, isMainThread, parentPort, workerData} = require('node:worker_threads');

const MiB = 1024 * 1024;
const OFFSET = 2 ** 32 + 8 * MiB + 2 * MiB; // e513: preserve prefix, discard tail
const LENGTH = 2 * MiB;
const DISK_BYTES = 2 ** 32 + 16 * MiB;
const ORIGIN = 'https://trim-vm.invalid/';
const BOOT = [
  'if [ ! -b /dev/vdb ]; then /bin/busybox mount -t devtmpfs devtmpfs /dev; fi;',
  "echo TRIM_VM_'PID1';", // split markers so the echoed kernel cmdline cannot match
  'if [ ! -b /dev/vdb ]; then rc=125;',
  `else /bin/busybox blkdiscard -o ${OFFSET} -l ${LENGTH} /dev/vdb; rc=$?; fi;`,
  'echo TRIM_VM_"RESULT=$rc";',
  'exec /bin/busybox sleep 300', // keep PID 1 alive until the host terminates it
].join(' ');

// Small FileSystemDirectoryHandle / FileSystemSyncAccessHandle stand-ins.
// Sparse 64 KiB pages: an absent byte reads zero; logical length is independent
// of allocated pages. No real path, descriptors, shared disk or persistence.
function memoryDirectory() {
  const entries = new Map();
  function obtain(name, kind, create, factory) {
    if (!entries.has(name) && create) entries.set(name, {kind, handle: factory()});
    const entry = entries.get(name);
    if (!entry) throw new DOMException('No such entry', 'NotFoundError');
    if (entry.kind !== kind) throw new DOMException('Wrong entry kind', 'TypeMismatchError');
    return entry.handle;
  }
  return {
    kind: 'directory',
    async getDirectoryHandle(name, {create = false} = {}) {
      return obtain(name, 'directory', create, memoryDirectory);
    },
    async getFileHandle(name, {create = false} = {}) {
      return obtain(name, 'file', create, memoryFile);
    },
    async *entries() { for (const [name, {handle}] of entries) yield [name, handle]; },
    async removeEntry(name) {
      if (!entries.delete(name)) throw new DOMException('No such entry', 'NotFoundError');
    },
  };
}

function memoryFile() {
  const pages = new Map(), pageSize = 64 * 1024;
  let size = 0;
  function read(dst, {at = 0} = {}) {
    const n = Math.min(dst.byteLength, Math.max(0, size - at));
    dst.fill(0, 0, n);
    for (let p = 0; p < n;) {
      const off = (at + p) % pageSize, step = Math.min(n - p, pageSize - off);
      const page = pages.get(Math.floor((at + p) / pageSize));
      if (page) dst.set(page.subarray(off, off + step), p);
      p += step;
    }
    return n;
  }
  return {
    kind: 'file',
    async getFile() {
      const body = new Uint8Array(size);
      read(body);
      return new Blob([body]);
    },
    async createSyncAccessHandle() {
      return {
        getSize: () => size, read,
        write(src, {at = 0} = {}) {
          for (let p = 0; p < src.byteLength;) {
            const index = Math.floor((at + p) / pageSize), off = (at + p) % pageSize;
            const step = Math.min(src.byteLength - p, pageSize - off);
            if (!pages.has(index)) pages.set(index, new Uint8Array(pageSize));
            pages.get(index).set(src.subarray(p, p + step), off);
            p += step;
          }
          size = Math.max(size, at + src.byteLength);
          return src.byteLength;
        },
        truncate(n) {
          if (n < size) {
            for (const i of pages.keys()) if (i * pageSize >= n) pages.delete(i);
            if (n % pageSize) pages.get(Math.floor(n / pageSize))?.fill(0, n % pageSize);
          }
          size = n;
        },
        flush() {}, close() {},
      };
    },
  };
}

function browserWorker() {
  const {files, entry, configFile} = workerData;
  function asset(url) {
    const parsed = new URL(url, ORIGIN);
    const name = decodeURIComponent(parsed.pathname);
    const file = path.resolve(files, '.' + name);
    if (parsed.origin !== new URL(ORIGIN).origin || !file.startsWith(files + path.sep)) {
      throw Error('unexpected asset URL');
    }
    return file;
  }
  globalThis.self = globalThis;
  globalThis.location = new URL(entry, ORIGIN);
  globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, transfer);
  globalThis.importScripts = (...urls) => {
    for (const url of urls) vm.runInThisContext(fs.readFileSync(asset(url), 'utf8'), {filename: url});
  };
  globalThis.fetch = async url => {
    const file = asset(url);
    if (!fs.existsSync(file)) return new Response(null, {status: 404}); // optional JIT library
    let body = fs.readFileSync(file);
    if (entry === 'microterm-worker.js' && file === asset(configFile)) {
      const config = body.toString();
      if (!config.includes('init=/sbin/init') || /\bdrive1\s*:/.test(config)) {
        throw Error('expected stock config with init and no data disk');
      }
      const init = 'init=/bin/sh -- -c ' + JSON.stringify(BOOT);
      body = Buffer.from(config.replace('init=/sbin/init', () => JSON.stringify(init).slice(1, -1)));
    }
    return new Response(body, {headers: {
      'content-length': String(body.length),
      'content-type': file.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream',
    }});
  };
  const root = memoryDirectory();
  // Seed one high-offset extent privately, without ever opening a host file.
  // Its prefix is a sentinel; the discarded 2 MiB tail contains one marker.
  const seed = (async () => {
    if (entry !== 'opfs-disk-worker.js') return;
    const disks = await root.getDirectoryHandle('microterm-disks', {create: true});
    const dir = await disks.getDirectoryHandle('trim-vm', {create: true});
    const file = await dir.getFileHandle('e513', {create: true});
    const handle = await file.createSyncAccessHandle();
    handle.write(Uint8Array.of(0x53, 0x45, 0x4e, 0x54), {at: 4096});
    handle.write(Uint8Array.of(0x54, 0x52, 0x49, 0x4d), {at: 2 * MiB + LENGTH - 4});
    handle.close();
  })();
  Object.defineProperty(navigator, 'storage', {value: {getDirectory: async () => root}});
  globalThis.Worker = class extends Worker {
    constructor(script) {
      super(__filename, {workerData: {files, entry: script}, stdout: true, stderr: true});
      this.stdout.resume(); this.stderr.resume();
      this.on('message', data => {
        if (data.type === 'cpu-error' || data.type === 'cpu-exit') postMessage({type: 'cpu-failed'});
        else this.onmessage?.({data});
      });
      this.on('error', error => {
        this.onerror?.(error);
        postMessage({type: 'cpu-failed'});
      });
    }
  };
  if (entry === 'microterm-worker.js') {
    const instantiate = WebAssembly.instantiate;
    WebAssembly.instantiate = function (module, imports, ...rest) {
      const name = 'tinyarm_wasm_disk_discard';
      if (module instanceof WebAssembly.Module &&
          WebAssembly.Module.imports(module).some(i => i.module === 'tinyarm_host' && i.name === name)) {
        postMessage({type: 'discard-abi'});
        const host = imports?.tinyarm_host;
        if (typeof host?.[name] === 'function') {
          const discard = host[name];
          host[name] = (fd, offset, length) => {
            const rc = discard(fd, offset, length);
            postMessage({type: 'discard-wasi', offset: Number(offset), len: Number(length), rc});
            return rc;
          };
        }
      }
      return instantiate(module, imports, ...rest);
    };
  }
  importScripts(entry);
  if (entry === 'opfs-disk-worker.js') {
    // Observe the actual handler after it returns; do not fake its result or
    // add a missing protocol branch to an older disk Worker.
    vm.runInThisContext(`
      if (typeof doDiscard === 'function') {
        const original = doDiscard;
        doDiscard = async (offset, len) => {
          const done = await original(offset, len);
          const {handle} = await openExtent(513, false);
          const bytes = new Uint8Array(4);
          const count = handle.read(bytes, {at: 4096});
          const size = handle.getSize();
          postMessage({type: 'discard-worker', op: OP_DISCARD, offset, len, done,
            size, sentinel: count === 4 && bytes[0] === 0x53 && bytes[1] === 0x45 && bytes[2] === 0x4e && bytes[3] === 0x54});
          return done;
        };
      }
    `, {filename: 'trim-observer.js'});
  }
  parentPort.on('message', data => {
    seed.then(() => self.onmessage({data})).catch(error => postMessage({type: 'error', error: error.message}));
  });
}

// MTMUX1 hex data records, HVC0 only. Account for split records/text chunks.
function consoleReader(onText) {
  let partial = '', tail = '';
  return buffer => {
    const lines = (partial + Buffer.from(buffer).toString('latin1')).split('\n');
    partial = lines.pop();
    for (const line of lines) {
      const frame = /^\x1eMTMUX1\|D\|0\|([0-9a-fA-F]+)\r?$/.exec(line);
      if (!frame) continue;
      const text = tail + Buffer.from(frame[1], 'hex').toString('latin1');
      tail = text.slice(-1024);
      onText(text);
    }
  };
}

async function main() {
  const [dist = 'dist', c = '1', ...extra] = process.argv.slice(2);
  const cores = Number(c);
  assert(!extra.length && [1, 2].includes(cores), 'usage: node tests/trim-vm.cjs [dist] [1|2]');
  const files = path.resolve(dist, 'files');
  const {manifest} = JSON.parse(fs.readFileSync(path.resolve(dist, 'files.json'), 'utf8'));
  const ctrlSab = new SharedArrayBuffer(64), payloadSab = new SharedArrayBuffer(2 * MiB);
  const {port1, port2} = new MessageChannel();
  const workers = [];
  let timer;
  try {
    await new Promise((resolve, reject) => {
      let stage = 'opening anonymous data disk', abi = false, pid1 = false;
      let wasi = false, worker = false, guest = false;
      const fail = why => reject(new Error(`${stage}: ${why}`));
      const finish = () => { if (abi && wasi && worker && guest) resolve(); };
      timer = setTimeout(() => fail(`timeout (ABI=${abi}, PID1=${pid1}, WASI=${wasi}, worker=${worker}, guest=${guest})`), 75000);
      function spawn(entry, onMessage) {
        const thread = new Worker(__filename, {
          workerData: {files, entry, configFile: manifest.config.file}, stdout: true, stderr: true,
        });
        workers.push(thread);
        thread.stdout.resume(); thread.stderr.resume();
        thread.once('error', e => fail(`${entry}: ${e.message}`));
        thread.once('exit', code => fail(`${entry} exited (${code})`));
        thread.on('message', m => {
          try { onMessage(m); } catch (error) { fail(error.message); }
        });
        return thread;
      }
      const read = consoleReader(text => {
        if (text.includes('Kernel panic')) return fail('Linux kernel panic');
        if (text.includes('TRIM_VM_PID1')) {
          pid1 = true;
          stage = 'running Linux blkdiscard';
        }
        const result = /TRIM_VM_"RESULT=(\d+)"\r?\n/.exec(text);
        if (!result) return;
        if (result[1] !== '0') return fail(`guest status ${result[1]} (${result[1] === '125' ? 'no /dev/vdb' : 'blkdiscard failed'}${abi ? '' : '; Wasm has no discard import'})`);
        if (!pid1 || !abi || !wasi) return fail('guest reported success without the expected Wasm host call');
        guest = true;
        stage = 'waiting for disk Worker discard';
        finish();
      });
      const disk = spawn('opfs-disk-worker.js', m => {
        if (m.type === 'error' || m.type === 'io-error') return fail(`disk Worker: ${m.error}`);
        if (m.type === 'discard-worker') {
          if (worker || m.op !== 5 || m.offset !== OFFSET || m.len !== LENGTH ||
              m.done !== LENGTH || m.size !== 2 * MiB || !m.sentinel) {
            return fail('disk Worker discard did not reclaim the marker tail or preserve the sentinel');
          }
          worker = true;
          finish();
        }
        if (m.type !== 'ready') return;
        assert.equal(m.sizeBytes, DISK_BYTES);
        assert.equal(m.existingExtents, 1, 'data disk must contain only the private marker extent');
        assert.equal(m.seeded, false, 'data disk must not have a preexisting image');
        stage = 'booting Linux';
        const emulator = spawn('microterm-worker.js', m => {
          if (m.type === 'status' && m.status === 'error') return fail(m.detail);
          if (m.type === 'status' && m.status === 'exit' || m.type === 'cpu-failed') return fail('VM stopped');
          if (m.type === 'stdout') read(m.buffer);
          if (m.type === 'discard-abi') abi = true;
          if (m.type === 'discard-wasi') {
            if (wasi || m.offset !== OFFSET || m.len !== LENGTH || m.rc !== 0) return fail('unexpected Wasm host discard');
            wasi = true;
          }
        });
        const guestRamMiB = 256;
        emulator.postMessage({
          type: 'boot', manifest, packBaseUrl: ORIGIN, wasmUrl: 'tinyarm.wasm',
          snapshotsEnabled: false, enableNet: false, jitEnabled: true, env: [],
          guestRamMiB, maxMemoryPages: (guestRamMiB + (cores === 1 ? 192 : 512)) * 16,
          args: ['-config', '/pack/config', '-console-channel', '1', ...(cores === 2 ? ['-smp', '2'] : [])],
          stdinBuffer: new SharedArrayBuffer(8 + 4096),
          rngStats: new Int32Array(new SharedArrayBuffer(cores * 16 + 4)),
          dataDisk: {ctrlSab, payloadSab, sizeBytes: DISK_BYTES, opPort: port2},
        }, [port2]);
      });
      disk.postMessage({type: 'init', packId: 'trim-vm', targetBytes: DISK_BYTES, ctrlSab, payloadSab, opPort: port1}, [port1]);
    });
  } finally {
    clearTimeout(timer);
    port1.close(); port2.close();
    await Promise.all(workers.map(thread => thread.terminate()));
  }
  console.log(`OK: Linux (${cores}c) blkdiscard → TinyARM DISCARD (11) → OPFS Worker (5), offset=${OFFSET} length=${LENGTH}; RAM-only OPFS`);
}

if (!isMainThread) browserWorker();
else main().catch(error => {
  console.error(`TRIM VM: ${error.message}`);
  process.exitCode = 1;
});
