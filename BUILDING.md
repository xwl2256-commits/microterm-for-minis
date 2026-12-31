# Building MicroTerm for Minis (unofficial)

This tree builds the published provider and its emulator artifacts from the source code here and from two pinned upstream projects. The upstream web UI, terminal renderer and networking service are not required. The project is not affiliated with or endorsed by xlab.

## Requirements

- Node.js and Python 3.9 or later; Git; `patch`.
- Zig **0.17.0** to rebuild `tinyarm.wasm` (the official `aarch64-linux` build is tested here, including under iSH). Hosts with issues detecting the CPU can use the direct Zig invocation below.
- Go **1.26.1** and Docker with `buildx` and `linux/arm64` support only to rebuild the agent image and boot ISO. These tools are not needed to rebuild the provider or emulator.
- Network access to fetch the revisions recorded in `upstream.lock`. No credentials are necessary.

## Quick rebuild of the provider and emulator

```sh
mkdir -p .build/bin
ln -s /path/to/zig-0.17.0/zig .build/bin/zig
export PATH="$PWD/.build/bin:$PATH"
# On iSH, the Zig build server probes the host CPU and stops with SIGILL.
# The direct invocation performs the same compilation without the server:
export DIRECT_ZIG=1

python3 scripts/build.py build
python3 scripts/build.py check
```

`build` fetches the exact commits, applies `patches/emulator.patch`, `patches/s16.patch`, `patches/balloon.patch` and the SMCCC, VMGenID, boot seed and discard patches, then compiles TinyARM with the same options as `zig build web -Dwasm-jit=true`. The TinyARM worker patches are applied in order: `tinyarm-web.patch`, `s16-web.patch`, `jit-clock.patch`. The MicroTerm worker patches add polling, clock, host randomness, restore and discard support after `microterm-web.patch`. It also incorporates `page.html` and provider template, verifies all files and emits `dist/provider.js`, `dist/files.json` and `dist/files/`. It reuses the existing boot artifacts, the kernel among them (they do not change for provider-level fixes).

The build verifies JS syntax with Node, verifies the Wasm module with V8, checks the Wasm ABI tag embedded in the worker, checks all sizes and SHA-256 values, and checks decompressed kernel/boot ISO hashes. This is not an iOS runtime test; test a published candidate on a device or simulator before changing the live provider.

Build the agent separately:

```sh
python3 scripts/build.py agent
```

To rebuild only the kernel, from the kernel.org release with `sources/patches/` and `sources/linux_arm64_config`, use `scripts/kernel.sh NEW_OUT_DIR` (Docker with buildx, Bash and Python 3). The kernel of 1.0.4 was made this way; the boot image pieces and the disk template are those of 1.0.3, byte for byte.

To rebuild kernel and boot image from source, use `scripts/build.sh all NEW_OUT_DIR`. This invokes the original image pipeline; requirements include Docker, buildx, Go, `patch`, Zig 0.17.0. No object files or boot artifacts are binary-reproducible across tools because timestamps are embedded; compare contents and behavior instead. The `build.py full` helper is experimental and requires a running Docker daemon.

`scripts/build.py` works on a copy only and never modifies `provider.js`, `files.json`, or files for the currently published provider. It does not update the manifest checksum after a change silently; a mismatch causes a failure.

## Tests

```sh
node tests/provider.mjs
node tests/port.mjs
node tests/update.mjs
node tests/s16.mjs
node tests/balloon.mjs
node tests/idle.mjs
node tests/poll-oneoff.cjs
node tests/poll-oneoff.cjs --real
node tests/clock.cjs
node tests/clock-smp.cjs
node tests/host-rng.mjs .
node tests/resume-gate.mjs
for unit in smccc_trng vmgenid boot_seeds; do zig test "src/$unit.zig" -O safe -j1; done
# After building, use Node 24+ to boot the Linux image in Workers with private temporary files.
node tests/vm-smoke.cjs dist 1 256
node tests/vm-smoke.cjs dist 4 384
node tests/opfs-discard.cjs dist
node tests/trim-vm.cjs dist 1
node tests/trim-vm.cjs dist 2
(cd src/agent && go test ./...)
```

The JavaScript tests use Node only and cover provider logic, data transport and update rollback. The Go tests run the network-independent unit tests. A few tests requiring Minis or an iPhone bridge are skipped on a normal host. These tests are offline logic checks, not a replacement for a real-device test.

For a visual/device test use a separate computer in Minis pointing at the generated provider on a trusted local HTTPS URL or a staging branch; do not change default URLs in the source for testing. Never enable Phone Network blindly: the guest has all capabilities listed in the provider: it can see chat files and use the phone's commands.

## Runtime checks

Use `scripts/build.py build` and `check` for the runtime, including the added patches and `src/*.zig` files. The kernel accepts separate `/chosen/rng-seed` and `/chosen/kaslr-seed` values on cold boot. The Node smoke test replays early KASLR messages with a test-only init command, checks that both FDT fields were consumed, and restores a live snapshot twice. It does not run the iOS bridge or attach a personal data disk.

On a device, check `dmesg` for `KASLR enabled`, `smccc_trng` in `/sys/class/misc/hw_random/rng_current`, and the `vmgenid` IRQ and a new kernel reseed notice after restoring. Snapshot gating is specific to the supplied Linux 7.4 image (32 bytes of SMCCC reads during the handler plus the HVC0 notice). Suppressed console output can reject a resume. The gate applies to new commands, not guest tasks already in a snapshot or userspace PRNG state. Web Crypto is not a certified physical TRNG. The original PID 1 entropy workaround is unchanged.

## Source layout

| Path | Role |
|---|---|
| `src/provider.template.js` | Provider implementation; `__EMBEDDED_PAGE__` is replaced by the JSON-escaped page |
| `src/page.html` | Browser page loaded by Minis to host emulator and worker IPC |
| `src/agent/` | Go program running inside the Linux guest; commands, 9P sharing, network, terminal, package/bootstrap actions |
| `src/agent/*_test.go` | Unit tests that run without a phone |
| `src/image/Dockerfile` | Minimal guest rootfs holding the agent and basic directories |
| `patches/emulator.patch` | TinyARM changes (emulation, JIT, disk, 9P, snapshot, scheduling) |
| `patches/s16.patch`, `patches/s16-web.patch` | Reuse of compiled regions (1.0.3) |
| `patches/balloon.patch` | Memory balloon in TinyARM (1.0.4), applied after `s16.patch` |
| `sources/patches/` | Patch to Linux (GPL-2.0) |
| `patches/tinyarm-web.patch`, `patches/microterm-web.patch` | Worker JS adaptations on their pinned sources |
| `scripts/assemble.py` | Copies/transforms the worker files and builds a manifest; used by `build.sh`; `build.py` applies equivalent worker patches |
| `scripts/kernel.sh` | The kernel alone, from source |
| `scripts/build.sh` | Full image + agent build; follows upstream tool flow |
| `scripts/build.py` | Reproducible provider+emulator builder and verifier |
| `tests/` | Node.js tests for provider logic, port compatibility and safe update |

## Versioning and releasing

- Keep `static id` and `static name` stable across builds for a given identity. Changing either starts a new provider identity rather than updating the existing one.
- Increment `static version` in `src/provider.template.js` on any behavior change. The running provider compares versions to decide whether it can fall back to cached files.
- Update `licenses/NOTICE.md` whenever files from the pinned upstreams change, and regenerate `sources/SHA256SUMS` if `sources/` changes. Preserve upstream license texts.
- Do not add `jit-lib.*` to `files/` without publishing its own source and reviewing licenses for the translated guest programs. The public distribution intentionally omits it; performance is lower but no generated JIT code is shipped.
- Package artifacts for release only after the Node/Go tests pass, performing a device smoke test, and checking each file matches `files.json`.

Current base versions and sources: see `upstream.lock` and `sources/README.md`. For changes relative to the pinned upstreams, see `licenses/NOTICE.md`.

## Current scope

The emulator binary and boot ISO are checked in prebuilt for normal users. A fresh contributor does not have to rebuild them for provider fixes. Rebuilding them is supported with the scripts and pinned sources; a full byte-identical ISO is not promised because embedded timestamps differ. The security audit of the original private development baseline is not included here; the sources in this repo are the published fork and future changes should be reviewed before release.
