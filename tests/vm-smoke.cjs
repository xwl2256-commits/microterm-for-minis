// Node 24/26: node tests/vm-smoke.cjs dist [cores=2] [guestMiB=256]
// Run the distributed classic Workers, including their WASI, JIT and OPFS paths.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

// Anonymous files: no snapshot path remains even on timeout or process death.
// The parent owns the descriptors; worker handles only borrow them.
function scratch(fds) {
  const dir = fs.mkdtempSync(path.join(__dirname, '.vm-smoke-'));
  const file = path.join(dir, 'private');
  try {
    for (const name of ['snapshot.bin', 'snapshot.json', 'rootfs', 'marker']) {
      fds[name] = fs.openSync(file, 'wx+', 0o600);
      fs.unlinkSync(file);
    }
  } finally {
    fs.rmdirSync(dir);
  }
}

function directory(fds) {
  return {
    async getDirectoryHandle() { return this; },
    async *entries() {}, // always a fresh, single-version cache
    async getFileHandle(name) {
      const fd = name.endsWith('.rootfs.bin') ? fds.rootfs : name.endsWith('.ready') ? fds.marker :
        name === 'snapshot.bin' ? fds['snapshot.bin'] : name === 'snapshot.json' ? fds['snapshot.json'] : null;
      if (fd == null) throw Error('unexpected OPFS file');
      const handle = {
        getSize: () => fs.fstatSync(fd).size,
        truncate: n => fs.ftruncateSync(fd, n),
        read: (b, {at}) => fs.readSync(fd, b, 0, b.byteLength, at),
        write(b, {at}) {
          for (let n = 0; n < b.byteLength;) {
            const count = fs.writeSync(fd, b, n, b.byteLength - n, at + n);
            if (!count) throw Error('short OPFS write');
            n += count;
          }
          return b.byteLength;
        },
        flush: () => fs.fsyncSync(fd),
        close() {},
      };
      return {
        async createSyncAccessHandle() { return handle; },
        async getFile() {
          if (fd !== fds.marker || handle.getSize() > 4096) throw Error('invalid marker');
          const data = Buffer.alloc(handle.getSize());
          handle.read(data, {at: 0});
          return new Blob([data]);
        },
      };
    },
  };
}

function browser() {
  const {files, entry, fds} = workerData;
  const base = new URL('https://localhost/');
  function local(url) {
    const u = new URL(url, base);
    if (u.origin !== base.origin) throw Error('non-local asset');
    return path.join(files, u.pathname);
  }
  globalThis.self = globalThis;
  globalThis.location = new URL(entry, base);
  globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, transfer);
  globalThis.importScripts = (...urls) => {
    for (const url of urls) vm.runInThisContext(fs.readFileSync(local(url), 'utf8'), {filename: url});
  };
  globalThis.fetch = async url => {
    const file = local(url);
    if (!fs.existsSync(file)) return new Response(null, {status: 404}); // optional JIT library
    let body = fs.readFileSync(file);
    // The HVC console can miss early printk lines. In the test guest only,
    // replay the kernel's KASLR decision from dmesg, then exec normal init.
    // The pattern deliberately cannot match its own command-line echo.
    if (file === path.join(files, 'config')) {
      const command = `/bin/dmesg | /bin/grep -E 'KASL[R] (enabled|disabled)'; exec /sbin/init`;
      const args = 'init=/bin/sh -- -c ' + JSON.stringify(command);
      body = Buffer.from(body.toString().replace('init=/sbin/init', JSON.stringify(args).slice(1,-1)));
    }
    return new Response(body, {headers: {
      'content-length': String(body.length),
      'content-type': file.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream',
    }});
  };
  Object.defineProperty(navigator, 'storage', {value: {getDirectory: async () => directory(fds)}});
  globalThis.Worker = class extends Worker {
    constructor(script) {
      super(__filename, {workerData: {files, entry: script}, stdout: true, stderr: true});
      this.on('message', data => {
        if (data.type === 'cpu-error' || data.type === 'cpu-exit') parentPort.postMessage({type: 'cpu-failed'});
        else this.onmessage({data});
      });
      this.on('error', () => parentPort.postMessage({type: 'cpu-failed'}));
    }
  };
  importScripts(entry);
  // Observe only property metadata and post-consumption clearing. No copies,
  // fingerprints, addresses or contents of seed bytes leave the Worker.
  if (fds) {
    const install = globalThis.installHostRandom, send = globalThis.postMessage;
    let rng, kaslr;
    globalThis.installHostRandom = (wasi, memory, ...args) => {
      install(wasi, memory, ...args);
      const get = wasi.random_get;
      wasi.random_get = (ptr, n) => {
        const rc = get(ptr, n);
        const pos = ptr >>> 0;
        if (!rc && pos >= 12 && (n === 32 || n === 8)) {
          const v = new DataView(memory().buffer);
          if (v.getUint32(pos-12) === 3 && v.getUint32(pos-8) === n) {
            if (n === 32 && !rng) rng = () => {
              for (let i=pos-12; i<pos+n; i+=4) if (v.getUint32(i)!==4) return false;
              return true; // FDT_NOP
            };
            if (n === 8 && !kaslr) kaslr = () => v.getUint32(pos)===0 && v.getUint32(pos+4)===0;
          }
        }
        return rc;
      };
    };
    globalThis.postMessage = (m, transfer) => {
      if (m.type === 'snapshot-saved') m.seedsCleared = Boolean(rng?.() && kaslr?.());
      send(m, transfer);
    };
  }
  parentPort.on('message', data => self.onmessage({data}));
}

// Decode complete MTMUX records and retain bounded, separate console tails.
// Never print guest output, worker exceptions, random data or snapshot contents.
function consoleReader(onText) {
  let partial = '';
  const tail = ['', ''];
  return buffer => {
    const lines = (partial + Buffer.from(buffer).toString('latin1')).split('\n');
    partial = lines.pop();
    for (const line of lines) {
      const frame = /^\x1eMTMUX1\|D\|([01])\|([0-9a-fA-F]+)\r?$/.exec(line);
      if (!frame) continue;
      const ch = Number(frame[1]);
      const text = tail[ch] + Buffer.from(frame[2], 'hex').toString('latin1');
      tail[ch] = text.slice(-512);
      onText(ch, text);
    }
  };
}

async function run({files, fds, manifest, cores, guestRamMiB}, resume) {
  const phase = resume ? 'resume' : 'cold';
  const stdinBuffer = new SharedArrayBuffer(8 + 4096);
  const rngStats = new Int32Array(new SharedArrayBuffer(cores * 16 + 4));
  const worker = new Worker(__filename, {
    workerData: {files, fds, entry: 'microterm-worker.js'}, stdout: true, stderr: true,
  });
  let timer, poll;
  try {
    await new Promise((resolve, reject) => {
      let kaslr = false, mode = false, requested = false, stage = 'loading worker';
      const fail = reason => reject(new Error(`${phase}: ${reason} (${stage})`));
      timer = setTimeout(() => fail('timeout; gate='+Atomics.load(rngStats,cores*4)), resume ? 30000 : 55000);
      worker.once('error', () => fail('uncaught worker error'));
      worker.once('exit', () => fail('worker exited'));
      const read = consoleReader((ch, text) => {
        if (!mode) return fail('output before boot mode');
        if (ch === 0) {
          if (!resume && text.includes('KASLR disabled')) return fail('KASLR disabled');
          if (text.includes('KASLR enabled')) kaslr = true;
          if (text.includes('Kernel panic')) return fail('kernel panic');
          if (text.includes('crng reseeded due to virtual machine fork')) {
            if (!resume) return fail('unexpected fork on cold boot');
            if (!poll) {
              stage = 'waiting for VMGenID deactivation';
              poll = setInterval(() => {
                const state = Atomics.load(rngStats, cores * 4);
                if (state < 0) return fail('failed same-core reseed check');
                if (state === 1) {
                  const sum = col => Array.from({length:cores},(_,i)=>Atomics.load(rngStats,i*4+col)).reduce((a,b)=>a+b,0);
                  if (sum(2)<48 || sum(3)!==0) return fail('invalid host counters');
                  console.log('IRQ complete; successful host bytes:',sum(2),'errors:',sum(3));
                  resolve();
                }
              },10);
            }
            return;
          }
          if (resume && /Booting Linux on physical CPU|Linux version /.test(text)) {
            return fail('unexpected kernel reboot');
          }
        }
        if (resume || requested) return;
        // Queue one request. TinyARM polls stdin only after its init handshake,
        // before a data disk or interactive shell would be needed.
        if (ch === 0 ? !kaslr : !text.includes('minis-agent up')) return;
        requested = true;
        stage = 'waiting for snapshot acknowledgement';
        const ctrl = new Int32Array(stdinBuffer, 0, 2);
        const request = Buffer.from('\x1eMTMUX1|S|0|/snap/snapshot.bin\n');
        new Uint8Array(stdinBuffer, 8).set(request);
        Atomics.store(ctrl, 1, request.length);
        Atomics.notify(ctrl, 1);
      });
      worker.on('message', m => {
        if (m.type==='status' && ['loading-wasm','booting','spawning'].includes(m.status)) stage=m.status;
        if (m.type==='status' && m.status==='error') {
          const kind = String(m.detail).match(/(?:TypeError|ReferenceError|CompileError|LinkError|RuntimeError|RangeError|Error): [a-zA-Z0-9 '.:/_-]{1,85}/)?.[0];
          return fail('Worker: '+(kind || 'unknown'));
        }
        if (m.type === 'cpu-failed') return fail('secondary CPU failed');
        if (m.type === 'status' && ['error', 'exit'].includes(m.status)) return fail('VM stopped');
        if (m.type === 'worker-debug' && ['snapshot-skip', 'snapshot-resume-fallback',
          'opfs-snapshot-disabled', 'opfs-pack-cache-fallback'].includes(m.event)) return fail(m.event);
        if (m.type === 'vm-boot-mode') {
          if (mode || !m.vmgenid || !m.snapshotsAvailable || m.resumedFromSnapshot !== resume) return fail('wrong boot mode');
          mode = true;
          stage = resume ? 'waiting for HVC0 fork notice' : 'waiting for Linux init';
        }
        if (m.type === 'stdout') read(m.buffer);
        if (m.type === 'snapshot-saved') {
          if (!kaslr) return fail('KASLR enablement not confirmed; seed consumption='+m.seedsCleared);
          if (!m.seedsCleared) return fail('FDT seed consumption not confirmed');
          if (!requested || !m.ok || !(m.snapshotBytes > 4096) ||
              fs.fstatSync(fds['snapshot.bin']).size !== m.snapshotBytes) return fail('snapshot failed');
          resolve();
        }
      });
      worker.postMessage({
        type: 'boot', manifest, packBaseUrl: 'https://localhost/', wasmUrl: 'tinyarm.wasm',
        env: [], enableNet: false, jitEnabled: true, isIOS: false, snapshotsEnabled: true,
        guestRamMiB, maxMemoryPages: (guestRamMiB + (cores === 1 ? 192 : 512)) * 16,
        args: ['-config', '/pack/config', '-console-channel', '1', ...(cores > 1 ? ['-smp', String(cores)] : [])],
        rngStats, stdinBuffer,
      });
    });
  } finally {
    clearTimeout(timer); clearInterval(poll);
    await worker.terminate();
  }
}

async function main() {
  const [dist = 'dist', c = '2', ram = '256'] = process.argv.slice(2);
  const cores = Number(c), guestRamMiB = Number(ram);
  if (![1, 2, 4].includes(cores) || ![128, 256, 384, 512].includes(guestRamMiB)) {
    throw Error('usage: node tests/vm-smoke.cjs dist [1|2|4] [128|256|384|512]');
  }
  const {manifest} = JSON.parse(fs.readFileSync(path.resolve(dist, 'files.json'), 'utf8'));
  const fds = {};
  try {
    scratch(fds);
    const options = {files: path.resolve(dist, 'files'), manifest, cores, guestRamMiB, fds};
    await run(options, false);
    console.log('OK: Linux cold boot, KASLR enabled, both FDT seed fields consumed and live snapshot');
    for (let i=0;i<2;i++) await run(options, true);
    console.log('OK: Linux snapshot restored; HVC0 confirmed VM fork reseed');
  } finally {
    for (const fd of Object.values(fds)) fs.closeSync(fd);
  }
}

if (!isMainThread) browser();
else main().catch(error => {
  console.error(/^(cold:|resume:|usage:)/.test(error.message) ? error.message : 'VM smoke setup failed');
  process.exitCode = 1;
});
