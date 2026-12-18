# Portable CPU backend (Linux, macOS, cloud, Colab)

[← Docs index](README.md)

seek2mp4 picks its backend when it starts:

| Machine | Backend | How frames travel |
| --- | --- | --- |
| Windows 10/11 with a hardware GPU | **GPU** (default) | Chromium texture → D3D11 shared texture → native motion blur → NVENC, never leaving the GPU |
| Linux, macOS, containers, Colab, CI, or `SEEK2MP4_BACKEND=cpu` | **CPU** | Chromium software compositor → BGRA bitmap → WASM SIMD motion blur and YUV conversion → ffmpeg |

Tested on Linux x86_64 (Ubuntu 24.04, 4-core VM without a GPU). macOS takes the same code path but has not been tested yet.

You do not choose anything: `setup` and `render` work the same everywhere. `setup` reports the CPU backend as a warning, not a failure, so you know which path you are on:

```text
  ok    Node.js 22.23.5
  ok    Electron runtime downloaded
  warn  Portable CPU backend: CPU (Chromium software compositor, SwiftShader WebGL)
  ok    ffmpeg 6.1.1-3ubuntu5
        encoders: h264_nvenc no, h264_qsv no, h264_amf no, libx264 yes
  ok    Rendered a 1 s self-test in 1.85 s (x264)
```

## Install on Linux or Colab

```bash
# Debian/Ubuntu: Node.js 22.12+, ffmpeg, and the libraries Chromium links against
sudo apt-get install -y ffmpeg libnss3 libgtk-3-0 libgbm1 libasound2 libxkbcommon0 libdrm2
npx -y seek2mp4 setup
npx -y seek2mp4 render page.html -o out.mp4 --width 1080 --height 1920 --fps 60 --duration 3
```

- No display server is needed: Electron runs with Ozone's headless platform.
- Running as root (Colab, most containers) works: on Linux the CPU backend starts Chromium with `--no-sandbox`. The pages you render are your own content; do not point it at untrusted URLs as root.
- Ubuntu 24.04 renamed some packages: use `libgtk-3-0t64 libasound2t64` there. If Electron cannot start because a `.so` is missing, `setup` prints the exact `apt-get` command.
- On Colab, drop `sudo` and prefix shell commands with `!`. See [Colab: what to expect](#colab-what-to-expect) for the CPU and GPU runtimes.

## Speed

The CPU backend is not as fast as the Windows GPU path: Chromium composites on the CPU and every frame is copied out of it. It is still faster than the usual way of rendering HTML on a server, Playwright screenshots piped into ffmpeg, because it skips PNG/JPEG encoding, decodes nothing, keeps each worker's page warm, and averages motion-blur subframes in WASM SIMD instead of in ffmpeg.

1080x1920 at 60 fps, `examples/dom-motion.html`, 4-core cloud VM with no GPU, libx264 for both:

| Clip | Playwright + ffmpeg (6 browsers) | seek2mp4 CPU backend (default options) | Speed-up |
| --- | --- | --- | --- |
| 6 s, no blur | 7.61 s | 4.85 s | 1.57x |
| 12 s, no blur | 14.08 s | 8.67 s | 1.62x |
| 2 s, 8-subframe blur | 17.00 s | 7.23 s | 2.35x |
| 6 s, no blur, 2 cores (`taskset -c 0,1`) | 12.81 s (4 browsers) | 8.48 s | 1.5x |

Wall clock including process start-up, mean of 3 runs each.

Why no-blur clips gain less: about half of the CPU time per frame is libx264, which both pipelines pay. With blur, a frame costs `N` captures but only one encode, so the capture path (where seek2mp4 is faster) dominates.

### Where the time goes

Measured on the same 4-core VM, 1080x1920@60, `dom-motion`, 3 workers: the machine is CPU-bound (3.5 of 4 cores busy during capture), at about 48 ms of CPU per frame:

| Stage | CPU per frame | Can seek2mp4 remove it? |
| --- | --- | --- |
| libx264 `veryfast` | ~14 ms | Only by trading quality or size (`--preset fast` uses `superfast`: 10 ms, files ~3x larger) |
| Electron copying each frame twice into fresh 8 MB buffers (OSR backing store, then `toBitmap()`) | ~9-10 ms, most of it kernel page faults (~4,400 per frame) | No: both copies are inside Electron, and its API cannot fill an existing buffer. See the huge-pages tip below |
| Chromium software compositor and page raster | ~10 ms | No |
| seek2mp4's YUV conversion (WASM SIMD) and copy into WASM memory | ~3.5 ms | Compute-bound already; a rewrite would save under 1 ms |
| Pipe to ffmpeg, V8 garbage collection | ~1.5 ms | Not worth it |

Tried and rejected, with the measurement: cropping the frame into strips under the allocator's 1 MB threshold (slower: `crop()` copies too), glibc malloc tunables (Chromium uses PartitionAlloc), copying only Chromium's dirty rectangle (`toBitmap()` still copies the full frame; at most 0.7 ms saved), and a compact dither table (the kernel is not memory-bound).

**Optional, machine-wide: transparent huge pages.** The page faults above shrink by half when the kernel backs large allocations with 2 MB pages. On a machine dedicated to rendering, `echo always | sudo tee /sys/kernel/mm/transparent_hugepage/enabled` made renders ~5% faster here (sys time 5.1 s -> 3.9 s, output unchanged). It affects every process on the machine (more memory use, occasional latency spikes), so seek2mp4 never changes it; `echo madvise | sudo tee ...` restores the usual default.

## Colab: what to expect

`[Unverified]` Nothing in this section has run on Colab yet. The numbers are estimates from the 4-core VM above and from a 2-core simulation (`taskset -c 0,1`) with an ffmpeg wrapper that stands in for a hardware encoder.

| | CPU runtime | GPU runtime, T4 or L4 | GPU runtime, A100 |
| --- | --- | --- | --- |
| Capture (Chromium compositing) | CPU | CPU (no Direct3D on Linux) | CPU |
| WebGL | SwiftShader | SwiftShader: the GPU is not used for the page | SwiftShader |
| Encoder `setup` should pick | libx264 | `h264_nvenc` through ffmpeg, if ffmpeg was built with NVENC and the runtime exposes `libnvidia-encode` | libx264: the A100 has no NVENC |
| Default workers, 2 vCPU | 1 | 2 | 1 |
| 6 s 1080x1920@60, no blur (estimate) | ~11-17 s | ~1.5x faster than the CPU runtime | same as the CPU runtime |
| Speed-up over Playwright on the same runtime | ~1.5x | ~2x or more (Playwright would still pay libx264) | ~1.5x |

Why these guesses:

- **Cores, not the GPU, decide speed.** A free Colab runtime has 2 vCPU, usually two hyperthreads of one physical core. On the 4-core VM the CPU path spends ~48 ms of CPU per frame, of which ~14 ms is libx264. A 6 s clip on 2 dedicated cores took 8.5 s; two hyperthreads of a slower server core should take longer.
- **What NVENC changes.** NVENC removes the ~14 ms of x264 per frame and frees the core that seek2mp4 otherwise leaves for it, so capture gets every core. In the 2-core simulation, 2 workers with a near-free encoder took 5.7-6.5 s against 9.2-9.7 s for x264 with 1 worker. Moving YUV to the GPU costs ~3 MB per frame over PCIe, which is negligible.
- **What NVENC does not change.** Capture stays on the CPU because the zero-copy path is built on D3D11 shared textures. A page that is heavy on WebGL or Three.js stays slow on a GPU runtime.
- **When the encoder probe fails.** `setup` test-encodes with each hardware encoder and uses libx264 when that fails, so a missing driver library costs speed but does not break rendering. The result is cached per ffmpeg binary and per `/dev/nvidiactl`, so switching between a CPU and a GPU runtime probes again.

To measure instead of guess, [`scripts/colab-bench.py`](../scripts/colab-bench.py) installs everything on a fresh runtime, runs `setup --json`, and times seek2mp4 against Playwright screenshots into ffmpeg on the same runtime. With [colab-cli](https://github.com/googlecolab/google-colab-cli) (Linux or macOS; on Windows use WSL):

```bash
uv tool install google-colab-cli          # or: pip install google-colab-cli
curl -fsSLO https://raw.githubusercontent.com/TongDucThanhNam/seek2mp4/main/scripts/colab-bench.py
colab run --timeout 0 colab-bench.py > colab-cpu.txt
colab run --timeout 0 --gpu T4 colab-bench.py > colab-t4.txt
```

Each run takes about 5-10 minutes and ends with a JSON result between `BEGIN-RESULT` and `END-RESULT`. On a GPU runtime it also times `--encoder x264`, which shows what NVENC adds. `colab run` releases the runtime when the script ends.

Checks once you are on Colab: `node -v` must print 22.12 or newer (Colab's preinstalled Node is usually older), and `ffmpeg -hide_banner -encoders | grep nvenc` shows whether ffmpeg can reach NVENC at all.

## What is different on the CPU backend

| | GPU backend | CPU backend | Why |
| --- | --- | --- | --- |
| `--subframes N` motion blur | D3D11 compute | WASM SIMD (JS fallback) | Same rounding and dither: equal inputs give equal bytes |
| `--nvof`, `--atlas` | yes | rejected with a clear error | Both need D3D11 / NVIDIA Optical Flow |
| Live fMP4 streaming (`-o -`, `renderStream()`) | NVIDIA only | no: render to a file | Streaming is built on Direct NVENC (same limit as Windows with an Intel or AMD GPU) |
| x264 preset for `--preset fast / balanced / quality` | medium for all | superfast / veryfast / medium | x264 is the bottleneck on CPU; `veryfast` is 2.85x faster at ~3 dB lower PSNR (52.4 vs 55.5 dB on `dom-motion` at default quality). Pass `--preset quality` for the GPU-path quality |
| Default segment length | per worker count | `duration / 6` (no blur) or `duration / 12` (blur), 0.25–2 s | Each segment starts with a keyframe, so a fixed length keeps output byte-identical for any worker count. `--segment-seconds auto` splits by worker count instead: 6–9% faster, but the bytes then depend on the core count |
| Default workers | cores, VRAM and NVENC engines | `cores - 1` with libx264 and no blur; `cores` with blur or with a hardware encoder through ffmpeg (`h264_nvenc`, QSV, AMF); at most 8 | Only libx264 needs a core of its own. On 2 cores with a near-free encoder, 2 workers beat 1 by ~1.3x |
| WebGL | hardware | SwiftShader (software) | Heavy WebGL/Three.js pages are much slower |
| `<video>` colour | exact BT.709 | blue-difference chroma ~4.6% weaker | Chromium's software YUV→RGB conversion; Playwright on the same machine shows the same shift. Frame timing is unaffected |

## Determinism

Output is byte-identical across runs and across worker counts on the same machine, as on the GPU path. Across different CPUs, Chromium's software rasterizer can pick different SIMD code paths, so anti-aliased edges may differ by a grey level between machines.

## Environment variables

| Variable | Effect |
| --- | --- |
| `SEEK2MP4_BACKEND=cpu` | Use the CPU backend on Windows too (for comparisons, or a GPU driver that will not start). Other values (`native`, `webgl`) choose the accumulator of the GPU backend and are ignored elsewhere |
| `SEEK2MP4_CPU_WASM=0` | Use the JavaScript kernels instead of WASM SIMD (about 3x slower YUV conversion; same bytes) |

## How it works

```text
window.seek(t) / virtual time
  → Chromium software compositor paints W x (H+1) into a CPU bitmap (offscreen: true)
      the extra row carries the 8-pixel frame-id marker, as on the GPU path
  → Electron 'paint' event → image.toBitmap() (BGRA, ~4 ms at 1080x1920)
  → marker check: stale frames dropped, out-of-order frames rewound
  → subframes: Uint16 RGB sums (WASM i16x8 adds)
  → pack: rounding divide, PCG3D dither, BT.709 TV-range YUV420p in Q16 fixed point (WASM SIMD)
  → the same YUV ring, ffmpeg pipe and MP4 muxer as the GPU path's ffmpeg route
```

The CPU accumulator (`electron/cpu-acc.cjs`) implements the native addon's interface, so the rest of the pipeline (segments, workers, streaming, audio, the daemon) is shared. The WASM module is built from `native/cpu-pack/pack.c` with `npm run build:cpu-wasm` (needs clang with the wasm32 target); at load time it is checked byte-for-byte against the JavaScript kernels and is not used if they differ.

## Future work: zero-copy software paint in Electron

On the GPU path no frame is ever copied: Electron hands JavaScript a handle to a texture from a pool, and the texture goes back to the pool when the code calls `release()`. On the CPU path, Chromium's software compositor already shares its pixels with the browser process through shared memory. Electron then makes two fresh copies of every frame:

```text
viz shared memory (pixels already there, no copy needed)
  → OffScreenRenderWidgetHostView copies into a newly allocated SkBitmap (backing store)   copy 1, ~2,000 page faults
  → 'paint' event → NativeImage → toBitmap() copies into a newly allocated Buffer       copy 2, ~2,000 page faults
  → seek2mp4 copies into WASM memory (0.8 ms) and packs YUV
```

Both buffers are 8 MB, above PartitionAlloc's direct-map threshold, so every frame maps fresh pages and the kernel zero-fills them on first touch. That costs ~9-10 ms of CPU per frame, about 20% of the total. The limit is Electron's API, not the CPU: nothing on the CPU prevents two processes from sharing memory without copying.

| Patch to Electron | Size | Expected gain |
| --- | --- | --- |
| A: reuse the backing-store bitmap between frames | a few lines | removes the faults of copy 1 (~4 ms/frame) |
| B: a software-paint mode with the same contract as `useSharedTexture`: a Buffer view into a pooled shared-memory region plus `release()` | ~100-200 lines | removes both copies and their faults: ~20% less CPU per frame, ~1.9-2x over Playwright without blur instead of 1.57x |

Not done for now. Shipping a patched Electron means building Chromium for every platform, hosting the binaries, and rebasing the patch on each Electron release (about every 8 weeks). The way to get it is a pull request to Electron upstream, worth doing once real users render at volume on CPU machines. Patch B also has to handle a frame that JavaScript keeps without calling `release()`: the pool must then allocate a new buffer or drop frames, and must never write into a buffer that JavaScript still holds.

Rejected shortcut: a native addon that reads the SkBitmap pointer inside a NativeImage. It depends on Electron's internal object layout, which has no stable ABI, so it would break silently on updates.
