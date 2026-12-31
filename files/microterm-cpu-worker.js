// host CSPRNG for both WASI adapters. No generated data is logged.
function installHostRandom(wasi, memory, counters, cpu) {
  const index = cpu * 4;
  Atomics.store(counters, index, 1);
  wasi.random_get = (ptr, n) => {
    n >>>= 0;
    Atomics.add(counters, index + 1, 1);
    let tmp;
    try {
      const dst = new Uint8Array(memory().buffer, ptr >>> 0, n);
      tmp = new Uint8Array(Math.min(n, 65536));
      for (let off = 0; off < n; off += tmp.length) {
        const part = tmp.subarray(0, n - off);
        crypto.getRandomValues(part);
        dst.set(part, off);
      }
      Atomics.add(counters, index + 2, n);
      return 0;
    } catch (_) {
      Atomics.add(counters, index + 3, 1);
      return 29; // WASI ERRNO_IO: no insecure fallback
    } finally {
      if (tmp) tmp.fill(0);
    }
  };
}

// Each CPU gets its own closure. Only count reads inside the VMGenID ISR on
// this CPU. The final word is fresh host memory, never part of the snapshot.
// Linux 7.4 arm64 extract_entropy() takes 32 bytes (24 + 8) via SMCCC.
function generationIRQ(stats, cpu) {
  const gate = stats.length - 1, at = cpu * 4;
  let start = null;
  return active => {
    if (active) {
      start = Atomics.load(stats, at + 2);
      return;
    }
    if (start === null) return;
    const delta = (Atomics.load(stats, at + 2) - start) >>> 0;
    start = null;
    const ok = delta === 32 && Atomics.load(stats, at + 3) === 0;
    Atomics.compareExchange(stats, gate, 0, ok ? 1 : -1);
  };
}
// Modified for the Minis iPhone provider (2026-12-26). Derived from xlab/MicroTerm. See licenses/NOTICE.md.
if (typeof SharedArrayBuffer === 'undefined') { try { self.SharedArrayBuffer = new WebAssembly.Memory({initial: 0, maximum: 0, shared: true}).buffer.constructor; } catch (e) {} }
/* global TinyArmJitHost */
/* Secondary CPU Web Worker for TinyARM multi-core WASM SMP.
 *
 * Pre-spawned by tinyarm-worker.js before core 0 enters _start(), so Chrome
 * never stalls worker startup while core 0 blocks in synchronous Wasm.
 * Shares the compiled WebAssembly.Module and SharedArrayBuffer linear memory
 * with core 0, instantiates its own module instance (and own per-CPU JIT
 * host when enabled), signals readiness, then waits on its mailbox slot via
 * Atomics.wait until core 0 spawns it via tinyarm_wasm_spawn_cpu().
 */

importScripts('./tinyarm-jit.js');
importScripts('./microterm-poll.js');
importScripts('./microterm-clock.js');

function makeMinimalWasi(memory, cpuIndex, postLog, bootTimeOriginMs, guestClock) {
  const ERRNO_SUCCESS = 0;
  const ERRNO_BADF = 8;
  const ERRNO_INVAL = 28;
  const ERRNO_NOSYS = 52;
  const CLOCKID_REALTIME = 0;

  // Align CLOCKID_MONOTONIC across CPU workers: each Web Worker's performance.now()
  // starts at 0 relative to its own performance.timeOrigin, so secondary workers
  // spawned after pack download would otherwise lag core 0 by tens of seconds and
  // freeze secondary CPU CNTVCT_EL0 / Linux RCU timers!
  const monoOffsetMs =
    typeof bootTimeOriginMs === 'number' && Number.isFinite(bootTimeOriginMs)
      ? performance.timeOrigin - bootTimeOriginMs
      : 0;

  function nowNs(clockId) {
    if (monotonicNow && clockId === 1) return monotonicNow();
    if (clockId === CLOCKID_REALTIME) {
      return BigInt(Date.now()) * 1000000n;
    }
    const alignedMs = Math.max(0, monoOffsetMs + performance.now());
    return BigInt(Math.round(alignedMs * 1000000));
  }

  const base = {
    args_get: () => ERRNO_SUCCESS,
    args_sizes_get: (argcPtr, argvBufSizePtr) => {
      const v = new DataView(memory.buffer);
      v.setUint32(argcPtr, 0, true);
      v.setUint32(argvBufSizePtr, 0, true);
      return ERRNO_SUCCESS;
    },
    environ_get: () => ERRNO_SUCCESS,
    environ_sizes_get: (countPtr, bufSizePtr) => {
      const v = new DataView(memory.buffer);
      v.setUint32(countPtr, 0, true);
      v.setUint32(bufSizePtr, 0, true);
      return ERRNO_SUCCESS;
    },
    clock_res_get: (clockId, resPtr) => {
      const v = new DataView(memory.buffer);
      v.setBigUint64(resPtr >>> 0, 1000n, true);
      return ERRNO_SUCCESS;
    },
    clock_time_get: (clockId, _precision, timePtr) => {
      const v = new DataView(memory.buffer);
      v.setBigUint64(timePtr >>> 0, nowNs(clockId), true);
      return ERRNO_SUCCESS;
    },
    fd_write: (fd, iovsPtr, iovsLen, nwrittenPtr) => {
      if (fd !== 1 && fd !== 2) return ERRNO_BADF;
      iovsPtr >>>= 0;
      iovsLen >>>= 0;
      nwrittenPtr >>>= 0;
      const v = new DataView(memory.buffer);
      const mem = new Uint8Array(memory.buffer);
      let total = 0;
      const chunks = [];
      for (let i = 0; i < iovsLen; i += 1) {
        const ptr = v.getUint32(iovsPtr + i * 8, true);
        const len = v.getUint32(iovsPtr + i * 8 + 4, true);
        if (len > 0) {
          chunks.push(mem.slice(ptr, ptr + len));
          total += len;
        }
      }
      v.setUint32(nwrittenPtr, total, true);
      if (total > 0 && postLog) {
        const merged = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          merged.set(c, off);
          off += c.length;
        }
        postLog(fd === 1 ? 'stdout' : 'stderr', merged);
      }
      return ERRNO_SUCCESS;
    },
    fd_close: () => ERRNO_BADF,
    fd_fdstat_get: () => ERRNO_BADF,
    fd_fdstat_set_flags: () => ERRNO_BADF,
    fd_filestat_get: () => ERRNO_BADF,
    fd_filestat_set_size: () => ERRNO_BADF,
    fd_prestat_get: () => ERRNO_BADF,
    fd_prestat_dir_name: () => ERRNO_BADF,
    fd_pread: () => ERRNO_BADF,
    fd_pwrite: () => ERRNO_BADF,
    fd_read: () => ERRNO_BADF,
    fd_readdir: () => ERRNO_BADF,
    fd_seek: () => ERRNO_BADF,
    fd_sync: () => ERRNO_BADF,
    fd_tell: () => ERRNO_BADF,
    fd_datasync: () => ERRNO_BADF,
    fd_advise: () => ERRNO_BADF,
    fd_allocate: () => ERRNO_BADF,
    fd_filestat_set_times: () => ERRNO_BADF,
    fd_renumber: () => ERRNO_BADF,
    path_create_directory: () => ERRNO_NOSYS,
    path_filestat_get: () => ERRNO_NOSYS,
    path_filestat_set_times: () => ERRNO_NOSYS,
    path_link: () => ERRNO_NOSYS,
    path_open: () => ERRNO_NOSYS,
    path_readlink: () => ERRNO_NOSYS,
    path_remove_directory: () => ERRNO_NOSYS,
    path_rename: () => ERRNO_NOSYS,
    path_symlink: () => ERRNO_NOSYS,
    path_unlink_file: () => ERRNO_NOSYS,
    poll_oneoff: (subs, events, count, nready) =>
      pollOneoff(memory, subs, events, count, nready, nowNs),
    proc_exit: (code) => {
      throw new Error(`cpu${cpuIndex} proc_exit(${code})`);
    },
    random_get: (bufPtr, bufLen) => {
      const dst = new Uint8Array(memory.buffer, bufPtr >>> 0, bufLen >>> 0);
      let off = 0;
      while (off < bufLen) {
        const n = Math.min(65536, bufLen - off);
        const tmp = new Uint8Array(n);
        crypto.getRandomValues(tmp);
        dst.set(tmp, off);
        off += n;
      }
      return ERRNO_SUCCESS;
    },
    sched_yield: () => ERRNO_SUCCESS,
    sock_accept: () => ERRNO_NOSYS,
    sock_recv: () => ERRNO_NOSYS,
    sock_send: () => ERRNO_NOSYS,
    sock_shutdown: () => ERRNO_NOSYS,
  };

  const monotonicNow = installGuestClock(base, () => memory, guestClock, bootTimeOriginMs, cpuIndex);
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return () => ERRNO_NOSYS;
    },
  });
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  if (msg.type !== 'init') return;

  const { jitLib, module: wasmModule, memory, cpuIndex, mailboxSab, jitEnabled, jitStats, bootTimeOriginMs } = msg;
  const mailbox = new Int32Array(mailboxSab);
  const slot = cpuIndex * 4;

  try {
    let jitHost = null;
    if (typeof TinyArmJitHost === 'function') {
      jitHost = new TinyArmJitHost({ memory, cpuIndex, lib: jitLib, mailbox, enabled: jitEnabled !== false });
    }

    const tinyarmHost = {
      vmgenid_irq: generationIRQ(msg.rngStats, cpuIndex),
      // Device I/O runs on the primary worker. Never touch its shared disk RPC here.
      tinyarm_wasm_disk_discard: () => -1,
      tinyarm_wasm_spawn_cpu: () => -1,
      ...(jitHost ? jitHost.imports() : {}),
    };

    const wasiImport = makeMinimalWasi(
      memory,
      cpuIndex,
      (stream, bytes) => {
        postMessage({ type: stream, buffer: bytes.buffer }, [bytes.buffer]);
      },
      bootTimeOriginMs,
      msg.guestClock,
    );

    installHostRandom(wasiImport, () => memory, msg.rngStats, cpuIndex);
    if (jitHost) jitHost.collectWhenAsked(wasiImport);
    const instance = await WebAssembly.instantiate(wasmModule, {
      env: { memory },
      wasi_snapshot_preview1: wasiImport,
      tinyarm_host: tinyarmHost,
    });

    if (jitHost) {
      jitHost.bind(instance);
    }

    postMessage({ type: 'ready', cpuIndex });

    // Wait synchronously until core 0 publishes { arg, stackTop } and sets flag = 1.
    while (true) {
      const flag = Atomics.load(mailbox, slot);
      if (flag === 1) break;
      if (flag === 2) return; // shutdown before spawn
      Atomics.wait(mailbox, slot, 0, 5000);
    }

    const arg = Atomics.load(mailbox, slot + 1) >>> 0;
    const stackTop = Atomics.load(mailbox, slot + 2) >>> 0;

    if (instance.exports.__stack_pointer) {
      instance.exports.__stack_pointer.value = stackTop;
    }
    instance.exports.tinyarm_wasm_cpu_entry(arg);
    if (jitStats && jitHost) {
      const bytes = new TextEncoder().encode(jitHost.summary() + '\n');
      postMessage({ type: 'stderr', buffer: bytes.buffer }, [bytes.buffer]);
    }
    postMessage({ type: 'cpu-exit', cpuIndex });
  } catch (err) {
    postMessage({
      type: 'cpu-error',
      cpuIndex,
      detail: err && err.stack ? err.stack : String(err),
    });
  }
};
