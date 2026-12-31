// From the patched checkout: node tests/clock-smp.cjs
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const cores = 4,
  reads = 250000,
  passes = 32768;
if (isMainThread) {
  const data = {
    shared: new BigInt64Array(new SharedArrayBuffer(24)),
    state: new Int32Array(new SharedArrayBuffer(16)),
    handoff: new BigInt64Array(new SharedArrayBuffer(8)),
    timeline: new BigInt64Array(new SharedArrayBuffer(8)),
  };
  data.shared[1] = 1700000000000000000n;
  data.shared[2] = 1000n;
  let done = 0;
  setTimeout(() => {
    throw Error('Clock handoff timed out');
  }, 120000).unref();
  process.once('beforeExit', () => assert.equal(done, cores));
  for (let id = 0; id < cores; id++) {
    const w = new Worker(__filename, { workerData: { ...data, id } });
    w.on('message', (msg) => {
      assert.equal(msg.back, 0);
      if (++done === cores) {
        assert.equal(data.state[1], passes);
        assert(data.shared[1] > 0n);
        console.log(
          'OK: four concurrent Workers x',
          reads,
          'reads +',
          passes,
          'ordered handoffs including forced fallback',
        );
      }
    });
  }
} else {
  const { shared, state, handoff, timeline, id } = workerData;
  // Deterministic test-only input shared by all workers. Advance by 100 us
  // per sampled instant to exercise periodic checks on any host clock.
  const ctx = vm.createContext({
    performance: { now: () => Number(Atomics.load(timeline, 0) / 1000000n), timeOrigin: 0 },
    Temporal: {
      Now: {
        instant() {
          const ns = Atomics.add(timeline, 0, 100000n);
          const jump = Atomics.load(state, 2) ? 10000000000n : 0n;
          return { epochNanoseconds: 1700000000000000000n + ns + jump };
        },
      },
    },
  });
  vm.runInContext(readFileSync('files/microterm-clock.js', 'utf8'), ctx);
  const now = ctx.installGuestClock({}, null, { shared }, 0, id);
  Atomics.add(state, 0, 1);
  Atomics.notify(state, 0);
  let n;
  while ((n = Atomics.load(state, 0)) < cores) Atomics.wait(state, 0, n, 1000);
  let last = 0n,
    back = 0;
  for (let i = 0; i < reads; i++) {
    const v = now();
    if (v < last) back++;
    last = v;
  }
  for (let turn = id; turn < passes; turn += cores) {
    while ((n = Atomics.load(state, 1)) !== turn) Atomics.wait(state, 1, n, 1000);
    if (turn === passes / 2) {
      assert(Atomics.load(shared, 1) > 0n);
      Atomics.store(state, 2, 1);
    }
    let v = now();
    if (turn === passes / 2) {
      assert(shared[1] < 0n);
      now(); // CPU 0 observes the pending fault
      for (let tries = 0; tries < 8 && shared[1] <= 0n; tries++) {
        Atomics.add(timeline, 0, tries ? 100000000n : 320000000n);
        const next = now();
        assert(next >= v);
        v = next;
      }
      Atomics.add(timeline, 0, 31000000000n);
      assert(now() >= v);
      assert(shared[1] > 0n);
    }
    if (v < Atomics.load(handoff, 0)) back++;
    Atomics.store(handoff, 0, v);
    Atomics.add(state, 1, 1);
    Atomics.notify(state, 1);
  }
  parentPort.postMessage({ back });
}
