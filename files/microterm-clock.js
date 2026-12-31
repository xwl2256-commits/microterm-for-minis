// WebKit can expose whole milliseconds even to isolated workers. Temporal
// provides wall time, not a monotonic clock. Only use it as a guarded delta.
const CLOCK_MS = 1000000n;

function clockEvent(mode, reason, detail = {}) {
  try {
    postMessage({type: 'worker-debug', event: 'guest-clock', level: 'info',
      details: {mode, reason, ms: Math.round(performance.now()), ...detail}});
  } catch (_) { /* Diagnostics must never fail a clock read. */ }
}

// Require repeated advances bracketed by the SAME monotonic tick. Do not
// mistake sub-nanosecond floating-point residue for a high-resolution clock.
function sampleGuestClock() {
  let step = CLOCK_MS, count = 0, last;
  for (let i = 0; i < 256; i++) {
    const before = performance.now();
    if (Math.abs(before - Math.round(before)) > 0.0000005) return {reason: 'native-fine'};
    const wall = Temporal.Now.instant().epochNanoseconds;
    const after = performance.now();
    if (last && wall < last.wall) return {reason: 'probe-backward'};
    if (last && last.before === after && wall > last.wall) {
      const delta = wall - last.wall;
      if (delta < step) step = delta;
      if (++count >= 4 && step < CLOCK_MS) {
        return {epoch: wall - BigInt(Math.round(after)) * CLOCK_MS, step};
      }
    }
    last = {before, wall};
  }
  return {reason: 'no-subtick'};
}

function probeGuestClock() {
  try { return sampleGuestClock(); }
  catch (_) { return {reason: 'probe-error'}; }
}

// Only delay startup after an inconclusive first sample. A fast snapshot
// restore can otherwise dispatch a guest command before the first retry.
async function prepareGuestClock() {
  const clock = createGuestClock();
  if (!clock || clock.shared[1] > 0n) return clock;
  let previous;
  for (let attempt = 0; attempt < 3; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    const sample = probeGuestClock();
    if (sample.epoch > 0n && previous && compatibleEpochs(sample.epoch, previous)) {
      clock.shared[2] = sample.step;
      clock.shared[1] = sample.epoch;
      clockEvent('fine', 'boot-retry', {stepNs: Number(sample.step)});
      break;
    }
    previous = sample.epoch;
  }
  return clock;
}

function compatibleEpochs(a, b) {
  return a - b <= CLOCK_MS && b - a <= CLOCK_MS;
}

function createGuestClock() {
  if (typeof Temporal === 'undefined') {
    clockEvent('native', 'no-temporal');
    return null;
  }
  const sample = probeGuestClock();
  if (sample.reason === 'native-fine') {
    clockEvent('native', sample.reason);
    return null;
  }
  try {
    // [global time floor, positive epoch / zero retry / negative fault, resolution].
    // Only CPU 0 can enable fine time. Any CPU can invalidate its epoch.
    const shared = new BigInt64Array(new SharedArrayBuffer(24));
    Atomics.compareExchange(shared, 0, 0n, 0n);
    if (sample.epoch > 0n) {
      shared[1] = sample.epoch;
      shared[2] = sample.step;
      clockEvent('fine', 'boot', {stepNs: Number(sample.step)});
    } else {
      clockEvent('coarse', sample.reason || 'invalid-epoch');
    }
    return {shared};
  } catch (_) {
    clockEvent('native', 'no-shared-atomics');
    return null;
  }
}

const clockReasons = ['wall-backward', 'drift', 'read-error', 'no-subtick', 'probe-backward', 'probe-error', 'native-fine'];

function installGuestClock(imports, memory, clock, origin, cpu = 0) {
  if (!clock) return null;
  const {shared} = clock;
  const offset = performance.timeOrigin - origin;
  const coarse = () => BigInt(Math.round(Math.max(0, performance.now() + offset) * 1e6));
  let previousWall = 0n, previousEpoch = 0n, candidate = null;
  let retryAt = 0n, checkAt = 0n, verifyAt = coarse() + 30000n * CLOCK_MS, failures = 0, notices = 0;

  // Synchronous Wasm can block the event loop indefinitely. Retry on reads,
  // never on a JS timer. Require two consistent probes in separate windows.
  function recover(ns) {
    const sample = probeGuestClock();
    if (sample.epoch > 0n && candidate && compatibleEpochs(sample.epoch, candidate)) {
      Atomics.store(shared, 2, sample.step);
      Atomics.store(shared, 1, sample.epoch);
      failures = 0;
      candidate = null;
      if (notices++ < 16) clockEvent('fine', 'recovered', {stepNs: Number(sample.step)});
      return;
    }
    const good = sample.epoch > 0n;
    const wait = good ? 50 : Math.min(5000, 100 * 2 ** Math.min(6, failures++));
    candidate = good ? sample.epoch : null;
    retryAt = ns + BigInt(wait) * CLOCK_MS;
  }

  function fallback(epoch, reason) {
    // CPU 0 cannot process queued worker messages while executing Wasm.
    // Publish the fault and CPU (up to 8 cores) with the mode transition.
    const code = cpu * clockReasons.length + clockReasons.indexOf(reason) + 1;
    Atomics.compareExchange(shared, 1, epoch, -BigInt(code));
  }

  function now() {
    let ns = coarse();
    const epoch = Atomics.load(shared, 1);
    if (epoch <= 0n) {
      if (!cpu && epoch < 0n) {
        const code = Number(-epoch) - 1;
        const reason = clockReasons[code % clockReasons.length];
        if (notices++ < 16) clockEvent('coarse', reason, {cpu: Math.floor(code / clockReasons.length)});
        retryAt = ns + 250n * CLOCK_MS;
        Atomics.store(shared, 1, 0n);
      }
      if (!cpu && ns >= retryAt) recover(ns);
    } else {
      try {
        const wall = Temporal.Now.instant().epochNanoseconds;
        const fine = wall - epoch;
        const end = coarse();
        const tight = end === ns;
        if (epoch === previousEpoch && wall < previousWall) {
          fallback(epoch, 'wall-backward');
        } else if (fine < ns - 3000000n || fine > end + 3000000n) {
          fallback(epoch, 'drift');
        } else if (Atomics.load(shared, 1) === epoch) {
          previousEpoch = epoch;
          previousWall = wall;
          // Precision can change after a WebView lifecycle transition.
          if (!cpu && ns >= verifyAt) {
            verifyAt = ns + 30000n * CLOCK_MS;
            const sample = probeGuestClock();
            if (sample.reason) fallback(epoch, sample.reason);
            else Atomics.store(shared, 2, sample.step);
          }
          if (Atomics.load(shared, 1) === epoch) ns = fine;
          // Correct slow drift without continually chasing quantization noise.
          // Only use a tight bracket on CPU 0. Never move the time floor.
          if (!cpu && tight && end >= checkAt) {
            checkAt = end + 1000n * CLOCK_MS;
            const error = fine - end;
            if (error > 1500000n || error < -1500000n) {
              Atomics.compareExchange(shared, 1, epoch, epoch + (error > 0n ? 100000n : -100000n));
            }
          }
        }
      } catch (_) {
        fallback(epoch, 'read-error');
      }
    }
    // A per-worker clamp would allow time to regress on CPU migration, notably
    // when switching back to whole milliseconds. Never invent an extra tick.
    let last = Atomics.load(shared, 0);
    while (ns > last) {
      const seen = Atomics.compareExchange(shared, 0, last, ns);
      if (seen === last) return ns;
      last = seen;
    }
    return last;
  }

  const { clock_time_get, clock_res_get } = imports;
  const monotonic = 1; // WASI preview1 CLOCKID_MONOTONIC
  imports.clock_time_get = (id, precision, ptr) => {
    if (id !== monotonic) return clock_time_get(id, precision, ptr);
    new DataView(memory().buffer).setBigUint64(ptr >>> 0, now(), true);
    return 0;
  };
  imports.clock_res_get = (id, ptr) => {
    if (id !== monotonic) return clock_res_get(id, ptr);
    const resolution = Atomics.load(shared, 1) > 0n ? Atomics.load(shared, 2) : CLOCK_MS;
    new DataView(memory().buffer).setBigUint64(ptr >>> 0, resolution, true);
    return 0;
  };
  return now;
}
