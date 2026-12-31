# Third-party notices

This repository combines original work with third-party components. Each component keeps its own license. The Apache-2.0 `LICENSE` at the repository root covers only the original work: `provider.js`, the Minis guest agent (`minis-agent`) and `init` launcher as built, and the Minis-specific changes listed below. It does not relicense anything else; the patch in `sources/patches/` is GPL-2.0-only like Linux.

This is not an official release of MicroTerm, TinyARM or Alpine Linux, and it is not endorsed by their authors.

## Upstream projects and pinned revisions

| Component | Used here | License | Upstream |
|---|---|---|---|
| MicroTerm (xlab) | Browser workers, disk worker and ext4 template, at revision `50dbd867c0a890b60872ab14c35211cfe0297367`. The terminal web UI, networking proxy and voice services are not used. | Apache-2.0 (`TinyARM-MicroTerm-Apache-2.0.txt`) | https://trylle.com/xlab/microterm |
| TinyARM (xlab) | AArch64 emulator and JIT bridge, at revision `3a686c7bf24facc2fe572c71d1acc54e770bb209`, with the changes below | Apache-2.0 (same text) | https://trylle.com/xlab/tinyarm |
| browser_wasi_shim 0.4.2 (bjorn3 and contributors) | `files/browser_wasi_shim/` | MIT OR Apache-2.0 (`bjorn3-LICENSE-MIT.txt`; the Apache text is the root `LICENSE`) | https://github.com/bjorn3/browser_wasi_shim |
| Linux 7.4 | `files/bzImage.gz`, built with the patch in `sources/patches/` (`drivers/virtio/virtio_balloon.c`, changed 2026-12-30) and the configuration in `sources/linux_arm64_config` | GPL-2.0 with the Linux syscall note (`Linux-GPL-2.0.txt`) | https://www.kernel.org/ |
| BusyBox 1.37.0 | `files/rootfs-*`, statically linked | GPL-2.0 (`BusyBox-LICENSE.txt`) | https://busybox.net/ |
| e2fsprogs 1.47.2 | `mke2fs` and `resize2fs` in `files/rootfs-*` | GPL-2.0, LGPL-2.0 libraries, BSD and MIT-style parts (`e2fsprogs-NOTICE.txt`) | https://e2fsprogs.sourceforge.net/ |
| musl libc | Statically linked into e2fsprogs | MIT (`musl.txt`) | https://musl.libc.org/ |
| GNU C Library 2.43 (Ubuntu 2.43-2ubuntu2.9) | Statically linked into BusyBox and tini | LGPL-2.1-or-later and others (`glibc-copyright.txt`) | https://www.gnu.org/software/libc/ |
| tini 0.19.0 | `/sbin/tini` in `files/rootfs-*` | MIT (`krallin-LICENSE.txt`) | https://github.com/krallin/tini |
| Go standard library and golang.org/x/net 0.47.0 | Linked into `minis-agent` and `init` | BSD-3-Clause (`golang-LICENSE.txt`, `x-net.txt`) | https://go.dev/ |
| opencontainers go-digest 1.0.0, image-spec 1.1.1, runtime-spec 1.2.1 | Linked into `init` | Apache-2.0 (`go-digest-LICENSE.txt`, `image-spec-LICENSE.txt`, `runtime-spec-LICENSE.txt`) | https://github.com/opencontainers |

Alpine Linux is not included. At first start the phone downloads the Alpine minirootfs and its packages from https://dl-cdn.alpinelinux.org/ (or the mirror you configure). Those packages carry their own licenses and are installed by Alpine's `apk`.

Not included in this distribution: runc, vmtouch, and the optional precompiled code cache (`jit-lib.*`) that earlier builds used.

## 1.0.4 modifications (2026-12-31)

- `patches/balloon.patch` modifies the pinned xlab TinyARM sources under Apache-2.0: a virtio memory balloon, its `balloon` option in the machine's configuration, and snapshots (format 5) that leave lent pages out.
- `sources/patches/0001-virtio_balloon-give-back-64-MB-on-OOM.patch` modifies Linux 7.4 under GPL-2.0-only. `sources/linux_arm64_config` also enables the balloon driver and the multi-generation LRU. The kernel calls itself `7.4.0-minis.2`.
- `files/config` switches the balloon on. `files/microterm-worker.js` embeds the matching Wasm tag.
- `src/page.html` tells the machine how much to lend.

The upstream projects do not sponsor this adaptation.

## 1.0.3 modifications (2026-12-30)

The s16 patches modify the pinned xlab TinyARM sources under Apache-2.0. `patches/s16.patch` changes the CPU decode cache and Wasm JIT compiler/runtime for heat retention, code revalidation across mappings, a larger slot budget only for the small-region path and optional eight-block regions. `patches/s16-web.patch` selects the small-region compilation policy in the JIT host for WebKit without URLPattern. The modified MicroTerm worker embeds the matching Wasm tag. The upstream projects do not sponsor this adaptation.

## Runtime changes in this revision

The MicroTerm workers share a WASI deadline loop and a guarded monotonic clock; the TinyARM JIT host preserves that clock. TinyARM adds a virtual SMCCC TRNG backed by Web Crypto, a VM Generation ID interrupt and fresh device-tree seeds. TinyARM's WASI block backend also forwards DISCARD to the MicroTerm disk worker, which can remove fully discarded OPFS extent files and truncate discarded tails. See the corresponding patches and `src/*.zig`. The guest kernel, init, boot image and data-disk format are unchanged.

## Changes made to upstream files

The following changes are marked in each file. Each modified JavaScript file starts with a `Modified for the Minis iPhone provider` comment that names the upstream project. `tinyarm.wasm` is binary and cannot carry a comment; this section is its modification notice.

| File | Upstream | Change |
|---|---|---|
| `files/microterm-worker.js` | MicroTerm | Accepts gzip pieces; fixed cache tag for saved machines; disk request batching; memory and buffer limits, with the emulator's memory given at its start; phone folder access over 9P; a clock in WebAssembly; coordinated garbage collection. |
| `files/microterm-cpu-worker.js` | MicroTerm | Disk access changes, the SharedArrayBuffer fallback, a clock in WebAssembly, coordinated garbage collection and use of the Minis code library hook (inactive in this distribution). |
| `files/opfs-disk-worker.js` | MicroTerm | Larger multi-page disk requests and the matching disk-side garbage collection hook. |
| `files/tinyarm-jit.js` | TinyARM | Garbage collection coordination across cores, also every 30 seconds; a clock in WebAssembly that leaves no garbage. |
| `files/tinyarm.wasm` | TinyARM | Built from the pinned revision with changes to disk requests, idle core wake-up, 9P handling, use of memory given at the start, a memory balloon, Wasm code generation and going on between compiled blocks without tail calls. |
| `files/browser_wasi_shim/index.js` | browser_wasi_shim | `fd_pwrite` now passes a `subarray` view of the buffer instead of a `slice` copy. |
| `files/microterm-ext4-template.mtsparse.gz` | MicroTerm | Rebuilt with more inodes for the 64 GB disk. |
| `sources/linux_arm64_config` | TinyARM layers-converter | `CONFIG_FUSE_FS=y`, `CONFIG_VIRTIO_BALLOON=y`, `CONFIG_LRU_GEN=y`, `CONFIG_LRU_GEN_ENABLED=y`. |
| `sources/Dockerfile` | TinyARM layers-converter | Included for the build recipe. Stages for runc and vmtouch are not used in the shipped image. |

Original to this project: `provider.js`, the embedded page it loads, the guest agent that runs commands, forwards phone files, phone commands and network, and the boot image layout. Their Apache-2.0 source is included: `src/provider.template.js`, `src/page.html`, `src/agent/` and `src/image/`. The changes to TinyARM and browser_wasi_shim are in `patches/`, the change to Linux in `sources/patches/`; the other changes to MicroTerm worker files are made by `scripts/assemble.py` from their pinned sources.
