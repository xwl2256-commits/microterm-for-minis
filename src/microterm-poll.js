// WASI preview1: a wakeup is a hint, not a clock event. Keep each deadline
// fixed for this call, including across input notifications and short waits.
function pollOneoff(memory, subs, events, count, nready, now, readable, input) {
  const CLOCK = 0, READ = 1, WRITE = 2, INVAL = 28;
  subs >>>= 0;
  events >>>= 0;
  count >>>= 0;
  nready >>>= 0;
  if (!memory || !count || !nready) return INVAL;
  const view = new DataView(memory.buffer);
  const pending = [];
  const start = new Map();
  for (let i = 0; i < count; i++) {
    const ptr = subs + i * 48;
    const type = view.getUint8(ptr + 8);
    const id = view.getUint32(ptr + 16, true);
    const sub = {user: view.getBigUint64(ptr, true), type, id};
    if (type === CLOCK) {
      const absolute = view.getUint16(ptr + 40, true) & 1;
      if (!start.has(id)) start.set(id, now(id));
      sub.deadline = view.getBigUint64(ptr + 24, true) + (absolute ? 0n : start.get(id));
    } else if (readable && type !== READ && type !== WRITE) {
      return INVAL;
    }
    pending.push(sub);
  }

  let sleeper;
  for (;;) {
    // Capture the index BEFORE checking readiness so input arriving between
    // the check and wait makes Atomics.wait return 'not-equal'.
    const writeIndex = input ? Atomics.load(input, 1) : 0;
    for (const id of start.keys()) start.set(id, now(id));
    let emitted = 0, shortest = null;
    for (const sub of pending) {
      if (sub.type === CLOCK) {
        const left = sub.deadline - start.get(sub.id);
        if (left > 0n) {
          if (shortest === null || left < shortest) shortest = left;
          continue;
        }
      } else if (!readable || (sub.type === READ && !readable(sub.id))) {
        continue;
      }
      const ptr = events + emitted++ * 32;
      view.setBigUint64(ptr, sub.user, true);
      view.setUint16(ptr + 8, 0, true);
      view.setUint8(ptr + 10, sub.type);
      for (let j = 11; j < 32; j++) view.setUint8(ptr + j, 0);
    }
    // Preserve the existing FD-only behavior and secondary clock-only scope.
    if (emitted || shortest === null) {
      view.setUint32(nready, emitted, true);
      return 0;
    }
    const ms = Number((shortest + 999999n) / 1000000n);
    // Retain short primary slices for input/socket checks, not as deadlines.
    const wait = Math.min(ms, readable ? 15 : 2147483647);
    if (input) Atomics.wait(input, 1, writeIndex, wait);
    else {
      if (!sleeper) sleeper = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(sleeper, 0, 0, wait);
    }
  }
}
