// Run from the repository root with Node 20+ (no dependencies).
// --real uses the host clock and Atomics.wait for a timing smoke test.
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const real = process.argv.includes('--real');
const MS = 1000000n;
const failures = [];

function worker(main) {
  const memory = {buffer: new ArrayBuffer(1024)};
  const v = new DataView(memory.buffer);
  const ctx = vm.createContext({
    atob, TextEncoder, TextDecoder, URL, Blob, console, AbortController, setTimeout, clearTimeout,
    performance: real ? performance : {timeOrigin: 0, now: () => ctx.ms},
    importScripts(...names) {
      for (const f of names) vm.runInContext(fs.readFileSync('files/' + f, 'utf8'), ctx, {filename: f});
    },
  });
  ctx.self = ctx;
  ctx.importScripts(main ? 'microterm-worker.js' : 'microterm-cpu-worker.js');
  if (!real) vm.runInContext('Atomics.wait=(...args)=>wait(...args); Date.now=()=>100000+ms;', ctx);
  const stdin = main && vm.runInContext('stdinFd = new StdinFd(new SharedArrayBuffer(16))', ctx);
  const instance = {inst: {exports: {memory}}, fds: [stdin], wasiImport: {}};
  if (main) ctx.installPollOneoff(instance, 7);
  const api = main ? instance.wasiImport : ctx.makeMinimalWasi(memory, 1, () => {}, ctx.performance.timeOrigin);

  function run(label, subs, expected, opts = {}) {
    const start = opts.ptr ?? 48;
    new Uint8Array(memory.buffer).fill(0);
    if (stdin) stdin.ctrl.fill(0);
    ctx.ms = 1000;
    const waits = [];
    ctx.wait = (a, index, value, ms) => {
      assert(waits.length < 50 && ms > 0, 'poll did not converge');
      waits.push(ms);
      if (opts.wake && waits.length === 1) {
        ctx.ms += Math.min(2, ms);
        if (opts.wake === 'stdin') Atomics.store(stdin.ctrl, 1, 1);
        return 'ok';
      }
      ctx.ms += ms;
      return 'timed-out';
    };
    subs.forEach((s, i) => {
      const p = start + i * 48;
      v.setBigUint64(p, BigInt(i + 1), true);
      if (typeof s === 'string') {
        v.setUint8(p + 8, s === 'read' ? 1 : 2);
        return;
      }
      v.setUint32(p + 16, s.id ?? 1, true);
      v.setBigUint64(p + 24, s.ns ?? BigInt(s) * MS, true);
      v.setUint16(p + 40, s.absolute ? 1 : 0, true);
    });
    const before = ctx.performance.now();
    const errno = api.poll_oneoff(start, 512, subs.length, 960);
    const elapsed = ctx.performance.now() - before;
    const count = v.getUint32(960, true);
    const ids = Array.from({length: count}, (_, i) => Number(v.getBigUint64(512 + i * 32, true)));
    const name = `${main ? 'primary' : 'secondary'} ${label}`;
    console.log(`${name}: ${elapsed.toFixed(2)} ms, events=[${ids}]`);
    if (!real) {
      try {
        assert.equal(errno, 0);
        assert.deepEqual([elapsed, ...ids], expected);
        for (let i = 0; i < count; i++) {
          assert.equal(v.getUint8(512 + i * 32 + 10), v.getUint8(start + (ids[i] - 1) * 48 + 8));
        }
      } catch (e) { failures.push(`${name}: ${e.message}`); }
    }
  }
  run('100', [100], [100, 1]);
  run('100+25', [100, 25], [25, 2]);
  run('25+100', [25, 100], [25, 1]);
  if (real) return;
  run('expired+future', [0, 80], [0, 1]);
  run('tied', [25, 25, 90], [25, 1, 2]);
  run('absolute+relative', [{ns: 1017n * MS, absolute: true}, 50], [17, 1]);
  run('mixed clocks', [{ns: 101008n * MS, absolute: true, id: 0}, 50], [8, 1]);
  run('already due', [{ns: 999n * MS, absolute: true}], [0, 1]);
  run('fractional', [{ns: MS + 1n}], [2, 1]);
  run('offset zero', [20], [20, 1], {ptr: 0});
  run('spurious wake', [75], [75, 1], {wake: 'spurious'});
  if (main) {
    run('stdin before clock', ['read', 80], [2, 1], {wake: 'stdin'});
    run('immediate write', [60, 'write'], [0, 2]);
    run('timer-only stdin wake', [40], [40, 1], {wake: 'stdin'});
  }
}
worker(true);
worker(false);
if (failures.length) {
  console.error(`${failures.length} mismatches\n${failures.join('\n')}`);
  process.exitCode = 1;
}
