// Run with node from the root of the proposed checkout. No npm dependencies.
const vm = require('node:vm'),
  fs = require('node:fs'),
  assert = require('node:assert/strict');
const events = [];
const source = (f) => fs.readFileSync('files/' + f, 'utf8');
const worker = (name, time, origin) => {
  const ctx = vm.createContext({
    postMessage: (m) => events.push(m.details),
    atob, TextEncoder,
    TextDecoder,
    URL,
    console,
    Blob,
    setTimeout,
    clearTimeout,
    AbortController,
    performance: { now: () => time.ms - origin, timeOrigin: origin },
    Temporal: {
      Now: {
        instant() {
          if (time.fail) throw Error('Unavailable');
          time.wall += time.step;
          return { epochNanoseconds: time.wall };
        },
      },
    },
    importScripts(...names) {
      for (const f of names) vm.runInContext(source(f), ctx, { filename: f });
    },
  });
  ctx.self = ctx;
  ctx.importScripts(name);
  return ctx;
};
const t = { ms: 187, wall: 1790000000000000000n, step: 1000n };
const main = worker('microterm-worker.js', t, 30),
  cpu = worker('microterm-cpu-worker.js', t, 125);
const orig = main.Temporal;
main.Temporal = undefined;
assert.equal(main.createGuestClock(), null);
main.Temporal = orig;
t.ms += 0.25;
assert.equal(main.createGuestClock(), null);
t.ms -= 0.25;
t.step = 1000000n;
assert.equal(main.createGuestClock().shared[1], 0n);
t.step = 0n;
assert.equal(main.createGuestClock().shared[1], 0n);
t.step = 1000n;
t.fail = true;
assert.equal(main.createGuestClock().shared[1], 0n);
t.fail = false;
console.log('OK: unavailable, fractional monotonic, coarse, frozen, throwing Temporal');
const mem = new WebAssembly.Memory({initial:1,maximum:2,shared:true}),
  v = new DataView(mem.buffer);
function read(imp, id = 1) {
  assert.equal(imp.clock_time_get(id, 1n, 0), 0);
  return v.getBigUint64(0, true);
}
function res(imp) {
  assert.equal(imp.clock_res_get(1, 8), 0);
  return v.getBigUint64(8, true);
}
for (const reason of ['backwards', 'forward', 'exception', 'drift']) {
  t.step = 1000n;
  const clock = main.createGuestClock();
  assert(clock);
  assert.equal(clock.shared[2], 1000n);
  const obj = new main.WASI([], [], [], { debug: false });
  obj.inst = { exports: { memory: mem } };
  const a = obj.wasiImport,
    b = cpu.makeMinimalWasi(mem, 1, () => {}, 30, structuredClone(clock));
  const now = main.installGuestClock(a, () => mem, clock, 30);
  main.installPollOneoff(obj, 0, now);
  t.step = 0n;
  // Exercise the final imports after JIT/GC wrapping, not only the installer.
  for (const [ctx, api, offset] of [[main,a,0],[cpu,b,95]]) {
    const host = new ctx.TinyArmJitHost({memory:mem});
    host.collectWhenAsked(api, offset);
    const first = read(api);
    t.wall += 1000n;
    assert.equal(read(api)-first, 1000n, 'JIT must not overwrite the guarded guest clock');
  }
  assert.equal(read(a), BigInt(t.ms - 30) * 1000000n + 2000n);
  assert.equal(read(b), read(a));
  for (const imp of [a, b]) {
    assert.equal(res(imp), 1000n);
    assert(read(imp, 0) > 1500000000000000000n);
  }
  t.wall += 700000n;
  const prev = read(a);
  assert.equal(read(b), prev);
  // An absolute deadline reached on the fine clock must not wait for a coarse tick.
  for (const [ctx, imp] of [
    [main, a],
    [cpu, b],
  ]) {
    const p = 48;
    v.setUint32(p + 16, 1, true);
    v.setBigUint64(p + 24, prev, true);
    v.setUint16(p + 40, 1, true);
    vm.runInContext('Atomics.wait=()=>{throw Error("unexpected clock wait")}', ctx);
    assert.equal(imp.poll_oneoff(p, 128, 1, 180), 0);
    assert.equal(v.getUint32(180, true), 1);
  }
  if (reason === 'backwards') t.wall -= 1000n;
  if (reason === 'forward') t.wall += 10000000000n;
  if (reason === 'exception') t.fail = true;
  if (reason === 'drift') t.ms += 10;
  const fallback = read(b);
  assert(fallback >= prev);
  assert.equal(read(a), fallback);
  assert.equal(res(b), 1000000n);
  assert.equal(res(a), res(b));
  t.ms += 12;
  t.fail = false;
  assert.equal(read(a), BigInt(t.ms - 30) * 1000000n);
  assert.equal(read(a), read(b));
  t.step = 1000n;
  for (const dt of [300, 55]) {
    t.ms += dt;
    t.wall += BigInt(dt) * 1000000n;
    read(a);
  }
  assert.equal(res(a), 1000n);
  assert.equal(res(b), 1000n);
  assert(read(b) > read(a) - 10000n);
  assert.equal(events.at(-1).reason, 'recovered');
  console.log('OK: both Workers, real WASI + poll, repeated values, cross-core fallback:', reason);
}
const obj = new main.WASI([], [], [], { debug: false });
obj.inst = { exports: { memory: mem } };
const a = obj.wasiImport,
  old = a.clock_time_get;
assert.equal(
  main.installGuestClock(a, () => mem, null, 30),
  null,
);
assert.equal(old, a.clock_time_get);
assert.equal(read(a), read(cpu.makeMinimalWasi(mem, 1, () => {}, 30, null)));
console.log('OK: original WASI paths on unsupported hosts');

function pair() {
  const c = main.createGuestClock();
  const a = {},
    b = {};
  return [
    main.installGuestClock(a, () => mem, c, 30),
    cpu.installGuestClock(b, () => mem, structuredClone(c), 30, 1),
    c,
  ];
}
function advance(ms, extra = 0n) {
  t.ms += ms;
  t.wall += BigInt(ms) * 1000000n + extra;
}
for (const ppm of [-10, 10]) {
  t.step = 1000n;
  const [x, y, c] = pair();
  let last = x(),
    max = 0;
  for (let i = 0; i < 86400; i++) {
    advance(1000, BigInt(ppm * 1000));
    const u = x(),
      v = y();
    assert(u >= last && v >= u);
    last = v;
    max = Math.max(max, Math.abs(Number(v) - (t.ms - 30) * 1e6));
    assert(c.shared[1] > 0n, 'unexpected fallback at second ' + i);
  }
  assert(max < 3000000);
  console.log('OK: simulated 24h, ppm', ppm, 'max offset ns', max);
}
t.fail = true;
const [x, y, c] = pair();
x();
t.fail = false;
advance(110);
x();
advance(55);
x();
assert(c.shared[1] > 0n);
advance(60000, 3600000000000n);
y();
assert(c.shared[1] < 0n);
x();
assert.equal(events.at(-1).cpu, 1);
assert.equal(events.at(-1).reason, 'drift');
advance(300);
x();
advance(60);
x();
assert(c.shared[1] > 0n);
advance(31000);
t.step = 0n;
x();
assert(c.shared[1] < 0n);
for (let i = 0; i < 80; i++) {
  advance(1000);
  x();
  assert.equal(c.shared[1], 0n);
}
t.step = 1000n;
advance(5100);
x();
advance(60);
x();
assert(c.shared[1] > 0n);
t.step = 0n;
const hold = x();
for (let i = 0; i < 8192; i++) assert.equal(i % 2 ? x() : y(), hold);
console.log('OK: startup failure, suspend jump, coarse-only period, recovery and frozen reads');

async function startup() {
  const saved = main.Temporal;
  let calls = 0;
  main.Temporal = {
    Now: {
      instant: () => {
        if (++calls === 1) throw Error('transient');
        return saved.Now.instant();
      },
    },
  };
  t.step = 1000n;
  const initial = await main.prepareGuestClock();
  assert(initial.shared[1] > 0n);
  assert.equal(events.at(-1).reason, 'boot-retry');
  main.Temporal = saved;
  t.fail = true;
  const failed = await main.prepareGuestClock();
  assert.equal(failed.shared[1], 0n);
  t.fail = false;
  main.BigInt64Array = undefined;
  assert.equal(main.createGuestClock(), null);
  assert.equal(events.at(-1).reason, 'no-shared-atomics');
  console.log('OK: boot retry, bounded failure and incompatible shared memory');
}
startup().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
