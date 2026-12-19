# Benchmarks

[← Docs index](README.md) · How these numbers were reached: [performance research](PERFORMANCE-RESEARCH.md) (Vietnamese)

- [Benchmark your machine](#benchmark-your-machine)
- [Current numbers (RTX 3060 Laptop)](#current-numbers-rtx-3060-laptop)
- [Current numbers (RTX 5060 desktop)](#current-numbers-rtx-5060-desktop)
- [Current numbers: Linux and Colab (CPU backend)](#current-numbers-linux-and-colab-cpu-backend)
- [History by version](#history-by-version)
- [Reference GPU (RTX 5060, older version)](#reference-gpu-rtx-5060-older-version)
- [Tuning workers for long renders](#tuning-workers-for-long-renders)
- [Compared with Playwright screenshots + ffmpeg](#compared-with-playwright-screenshots--ffmpeg)
- [Measuring fairly](#measuring-fairly)

## Benchmark your machine

```powershell
seek2mp4 bench
```

It renders `examples/motion-reel/index.html`: 15 s of 1920x1080 at 60 fps (900 frames), drawn by the page itself. A hand-written canvas 2D renderer computes every frame from `t`: kinetic type with embedded fonts, 9,000 particles, a 320-face 3D mesh, isometric grids, charts and a HUD. So the default benchmark measures HTML rendering, which is what most pages cost.

Pass render options to try other settings:

```powershell
seek2mp4 bench --warm 3
seek2mp4 bench --workers 4 --subframes 4 -o motion-reel-out.mp4
seek2mp4 bench --preset fast --warm 3 --segment-seconds auto
```

`--warm N` keeps one renderer alive and renders N times, which shows the speed without Electron startup. From a clone, `npm run bench -- <options>` does the same.

## Current numbers (RTX 3060 Laptop)

Measured in rounds 16–18 (December 2026), at the current defaults: `balanced` = P2 + AQ, QP 11, 2 workers.

> **Until 0.1.3, `motion-reel` was a page that only played a pre-rendered `reel.mp4`.** Numbers measured on it are left out here; they measured video decode and encode, not page rendering. The research log keeps them.

| Canvas reel (`seek2mp4 bench`, 15 s 1080p60, defaults) | Mode | Wall time | Realtime |
| --- | --- | --- | --- |
| `seek2mp4 bench` (`w=2`) | Cold | **7.1 s** | 2.1x |

### Five-page benchmark corpus (RTX 3060 Laptop, Ryzen 5600H, commit `5c9b24f`)

1920×1080 @ 60 fps, 15 s (900 frames), warm median of 3 runs, `balanced` (P2 + AQ, QP 11), `segmentSeconds=2`. Run locally with `seek2mp4 bench --page <name> --warm 3`.

| Page | Ganesh w=1 / w=2 / w=4 | Graphite w=1 / w=2 / w=4 | Primary bottleneck | Byte-identical (`w=1 == w=2`)? |
| --- | --- | --- | --- | --- |
| `motion-dom` (748 DOM/SVG nodes) | 29.16 / 22.33 / 15.57 s | 33.96 / 24.09 / 17.07 s (−8 to −16%) | Chromium `CrGpuMain` OOP-Raster | No (min 50.95 dB, invisible) |
| `effects` (1080p blur/backdrop/mask/blend) | 13.63 / 8.57 / 5.23 s | 10.81 / 7.33 / 4.74 s (+9 to +21%) | OOP-Raster + Viz 29 RenderPass | No (min 50.83 dB, invisible) |
| `webgl` (WebGL2 FBM + 6,400 tris) | 2.16 / 1.68 / 1.64 s | 1.78 / 1.60 / 1.61 s (+18% at w=1) | NVENC + OSR sync | **Yes (100% SHA-256)** |
| `canvas-reel` (`examples/motion-reel`) | 10.67 / 6.29 / 5.96 s | 3.92 / 2.34 / 2.12 s (2.7–2.8x, stray lines at S5) | `CrGpuMain` `internalDrawPath` + S5 straggler | No (min 53.55 dB, invisible) |
| `dom-motion` (light DOM reference) | 1.47 / 1.12 / 1.08 s | 1.44 / 1.15 / 1.09 s (flat) | NVENC | **Yes (100% SHA-256)** |
| `--warm 3` (`w=2`) | Warm renderer | **5.7–6.1 s** | 2.5–2.6x |
| `--workers 4 --warm 3` | Warm renderer | **5.7 s** | 2.6x |
| `--nvof --warm 3` | Warm renderer | **5.7 s** | 2.6x |
| `--graphite --warm 3` (experimental) | Warm renderer | **2.2 s** | 6.8x |
| `--subframes 8 --workers 4 --warm 2` | Warm renderer | 44.3 s | 0.34x |

The canvas reel is limited by Chromium's Skia Ganesh raster on Scene S5 (9,000 additive particles at `t=7.0–9.2 s`, ~45 ms/frame on `CrGpuMain`), not by seek2mp4. Multi-process workers (`shouldUseSharedHost` off by default for `w >= 2`) give each worker its own GPU process so light scenes no longer stall behind S5, cutting warm `w=2` time by ~40% (10.1 s → 5.7–6.1 s) without slowing `<video>` or DOM pages. `--nvof` motion blur adds almost nothing on top. `--graphite` switches Chromium to the Skia Graphite rasterizer, which draws S5 about 2.5x faster; it is opt-in because heavy canvas output is then not byte-repeatable and S5 shows a few stray lines. The original page accumulated 5 to 24 subframes per frame itself; seek2mp4 renders one instant per `seek(t)` and leaves blur to `--subframes` or `--nvof`.

DOM motion page (`examples/dom-motion.html`):

| Workload | Mode | Wall time | Realtime |
| --- | --- | --- | --- |
| `dom-motion` 24 s 1080x1920, defaults | Warm renderer | 1.81 s | 13x |
| `dom-motion` 24 s, `--nvof`, defaults | Warm renderer | 2.63 s | 9x |

Output is byte-identical across `--workers 1` to `4`.

## Current numbers (RTX 5060 desktop)

Measured on a fresh machine installed by an AI agent (December 2026, v0.1.0): NVIDIA GeForce RTX 5060 (driver 617.42, 1 NVENC engine), Intel Core i5-12400F, High performance power plan.

QP on this GPU (`dom-motion` 24 s 1080x1920 @ 60 fps, `--daemon --preset fast`, 4 workers, median of 3; bytes identical across the 3 runs):

| QP | 8 | **11** (default) | 12 | 13 | 14 | 18 | 22 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Wall time | 1.46 s | **1.42 s** | 1.47 s | 1.48 s | 1.67 s | 1.94 s | 1.81 s |
| File size | 23.4 MiB | 11.4 MiB | 9.4 MiB | 8.1 MiB | 6.5 MiB | 2.4 MiB | 1.6 MiB |

The QP default chosen on the RTX 3060 Laptop holds on this Blackwell GPU: encoding is fastest at QP ≤ 13, with the same slowdown from QP 14.

## Current numbers: Linux and Colab (CPU backend)

Without Windows and Direct3D 11, seek2mp4 uses the [CPU backend](cpu-backend.md): Chromium composites on the CPU, each frame is copied out of it and encoded by libx264, or by `h264_nvenc` through ffmpeg when an NVIDIA GPU is reachable. Measured in December 2026 on `main` after 0.2.1 (commit `11814c6`), cold runs of `seek2mp4 bench` with default options, installed the way a user would (`npm i` from GitHub, `seek2mp4 setup`):

| Canvas reel (`seek2mp4 bench`, 15 s 1080p60) | Workers | Encoder | Wall time | Realtime | Output | Playwright + ffmpeg, same machine |
| --- | --- | --- | --- | --- | --- | --- |
| Cloud VM, 4 vCPU (Xeon 2.3 GHz), no GPU | 3 | libx264 | **21.9 s** (20.9–22.9 s, 6 runs) | 0.68x | 35.3 MB | 32.7 s with 6 browsers (32.0–33.0 s, 3 runs; 4 browsers: 35.0 s): seek2mp4 **1.49x** faster |
| Antigravity VM, 4 vCPU (Xeon 2.0 GHz), no GPU (0.2.2, `b2db578`) | 3 | libx264 | **35.6 s** (35.4–40.7 s, 3 runs) | 0.42x | 35.2 MB | 62.7 s with 6 browsers (61.6–63.3 s, 3 runs): seek2mp4 **1.76x** faster |
| Google Colab, CPU runtime (2 vCPU = 1 core) | 1 | libx264 | **127 s** (124–132 s, 3 runs) | 0.12x | 35.2 MB | not run on the reel (on `dom-motion`: 1.7x, below) |
| Google Colab, T4 runtime (2 vCPU = 1 core) | 2 | `h264_nvenc` (ffmpeg) | **84 s** (82.7–86.2 s, 3 runs) | 0.18x | 117.8 MB | not run on the reel (on `dom-motion`: 2.2x, below) |
| For scale: RTX 3060 Laptop, Windows GPU path | 2 | Direct NVENC | 7.1 s | 2.1x | | |

The Playwright baseline is [`scripts/baseline-playwright.mjs`](../scripts/baseline-playwright.mjs) (`window.seek(t)`, two animation frames, JPEG q90 screenshot, libx264 `veryfast` QP 14 per browser, then concat). It spends 55 ms per frame in `seek` and 88 ms in `page.screenshot()` on the VM, and writes a 104 MB file. The gain on the reel (1.5x) is smaller than on `dom-motion` (1.6x) because the reel's own drawing, which both pipelines pay, is a larger share of each frame.

- **The reel is the hard case for a CPU.** It draws 9,000 particles, a 3D mesh and type on canvas 2D every frame, and Chromium rasterizes all of it in software: `seek2mp4 bench` reports 24 ms of page drawing per frame on the VM and 90 ms on Colab's single core, before any copy or encode. Pages with less to draw per frame are much closer to realtime: `dom-motion` (1080x1920@60) renders 6 s in 4.85 s on the VM.
- **Colab is one physical core** with two hyperthreads, whatever the runtime. The T4 removes libx264 from that core (127 s to 84 s) but cannot take the page drawing or the frame copies: capture stays on the CPU on Linux. A second worker on the T4 is within run-to-run noise of one (1 worker: 82.9–87.3 s, 8 runs).
- **NVENC files are larger** at the default constant QP 11 (118 MB against 35 MB for libx264 CRF 16 on this reel). Pass `--qp` for smaller files.
- Until this round `seek2mp4 bench` picked its worker count with the Windows GPU formula, so on Linux it ran fewer workers than `render` would (2 instead of 3 on the VM, ~5% slower; 1 instead of 2 on the T4). It now leaves the choice to `render()`.

Against Playwright screenshots into ffmpeg on the same machines, see [On a machine without a GPU](#on-a-machine-without-a-gpu-portable-cpu-backend) below and [Colab: what to expect](cpu-backend.md#colab-what-to-expect).

## History by version

These rows were measured on the same RTX 3060 Laptop under Core v3 to v4.2, at the old defaults (balanced = P4, QP 14). Each round's before/after is in the [performance research](PERFORMANCE-RESEARCH.md).

| Workload | Mode | Wall time | FPS | Realtime | Mux / TTFB |
| --- | --- | --- | --- | --- | --- |
| `dom-motion` 2 s (1080x1920@60, 120f) | Cold, `w=1`, `sub=8` | 2.28 s | 53 | 0.9x | 5 ms |
| `dom-motion` 2 s | Warm, `w=1`, `sub=8 --preset fast` | 1.42–1.45 s | 83–85 | 1.4x | 1 ms |
| `dom-motion` 8 s (480f) | Cold, `w=4`, `sub=8` | 4.29 s | 112 | 1.9x | 4 ms |
| `dom-motion` 6 s (360f) | Warm, `w=2`, `--nvof --segment-seconds 3 --preset fast` (v4.1; v4: 0.64 s) | 0.53–0.54 s | 667–679 | 11.2x | 2 ms |
| `dom-motion` 8 s | Warm, `w=2`, `--nvof --preset fast` (v4.1; v4: 0.87 s) | 0.72 s | 667 | 11.1x | 2 ms |
| `dom-motion` 8 s | Warm, `w=2`, `--nvof --atlas --preset fast` (v4.1; v4: 0.96 s) | 0.78 s | 615 | 10.3x | 2 ms |
| `dom-motion` 8 s | Warm, `w=2`, `sub=1 --atlas --preset fast` | 0.74 s | 646 | 10.8x | 2 ms |

## Reference GPU (RTX 5060, older version)

These numbers were measured on an early version, before Direct NVENC, NVDEC and the warm renderer existed. They show the ffmpeg-based path.

Machine: Windows 11, NVIDIA GeForce RTX 5060 (driver 617.42), Intel Core i5-12400F (12 threads), 32 GB RAM, Node.js 22.24, ffmpeg 9.1. The page is `examples/dom-motion.html`, encoded with `h264_nvenc` at QP 14. Wall times include Electron startup. Each row is 6 s of video, best of 2 runs, with 3 segments (so 3 workers unless noted).

| Output | Subframes | Workers | Wall time | Frames/s | Realtime |
| --- | --- | --- | --- | --- | --- |
| 1080x1920 @ 60 fps | 1 | 3 | 2.57 s | 140 | 2.33x |
| 1080x1920 @ 60 fps | 8 | 3 | 9.04 s | 40 | 0.66x |
| 1080x1920 @ 60 fps | 8 | 1 | 22.97 s | 16 | 0.26x |
| 1920x1080 @ 30 fps | 1 | 3 | 1.92 s | 94 | 3.12x |
| 1920x1080 @ 30 fps | 8 | 3 | 5.20 s | 35 | 1.15x |

`libx264` instead of `h264_nvenc` took 9.60 s instead of 9.04 s for the 1080x1920, 8-subframe row (about 6% slower).

## Tuning workers for long renders

On a strong GPU, more workers and shorter segments go faster until the GPU saturates. This table is from an earlier version: 24 s of 1080x1920 @ 60 fps with 8 subframes and `--segment-seconds 1`.

| `--workers` | 4 | 6 | 8 | 10 | 12 |
| --- | --- | --- | --- | --- | --- |
| Wall time | 27.0 s | 20.3 s | **18.0 s** | 19.8 s | failed (stalled) |

With the defaults the same render took 25.1 s.

- Past the GPU's limit, renders slow down or stall: 12 workers on the RTX 3060 Laptop took 72–129 s. Raise `--workers` step by step.
- Output bytes do not depend on `--workers`, but they do depend on `--segment-seconds`.
- `--segment-seconds auto` gives every worker one segment, which skips per-segment resets. Its output depends on the worker count.

## Compared with Playwright screenshots + ffmpeg

The usual alternative drives headless Chromium with Playwright: for each frame it calls `window.seek(t)`, waits two animation frames, takes `page.screenshot()` and pipes it into ffmpeg. [`scripts/baseline-playwright.mjs`](../scripts/baseline-playwright.mjs) does exactly that, tuned to use the whole machine:
- 6 headless browsers run in parallel, each rendering a contiguous share of the frames into its own ffmpeg (`h264_nvenc`, constant QP);
- motion blur takes 8 screenshots per frame, at the same subframe times seek2mp4 uses, averaged with ffmpeg `tmix`;
- the wall time includes browser launches and the final concat, as seek2mp4's cold time includes Electron startup.

RTX 5060 desktop, seek2mp4 0.1.1, Playwright 1.66 (Chromium 160), `examples/dom-motion.html` at 1080x1920 @ 60 fps, 6 s (360 frames), QP 14 on both sides, median of 3 runs (December 2026):

| Pipeline | No motion blur | 8-subframe motion blur |
| --- | --- | --- |
| Playwright x6, JPEG q90 | 4.50 s | 27.56 s |
| Playwright x6, PNG | 13.75 s | not run |
| **seek2mp4, cold** (default workers) | **1.07 s** (4.2x faster than JPEG, 12.9x than PNG) | **2.25 s** with `--subframes 8` (12.2x faster) |
| **seek2mp4, cold, `--nvof`** | — | **1.18 s** (23x faster) |
| seek2mp4, warm renderer (2 workers, QP 11) | 0.43 s | 0.44 s with `--nvof` |

- **Where Playwright's time goes:** `page.screenshot()` costs 43 ms per capture as JPEG and 202 ms as PNG, against 7.5–11 ms for the seek and two animation frames. seek2mp4 never copies a frame off the GPU.
- **Same picture:** without blur, the Playwright JPEG output matches seek2mp4 at 46.0 dB PSNR, and with blur at 46.2 dB. `--nvof` matches real 8-subframe blur at 48.3 dB.
- **The baseline is stable:** the same Playwright runs on this machine on December 14 took 4.42 s (JPEG), 13.89 s (PNG) and 27.87 s (blur), within 2% of these. In that older measurement seek2mp4 itself took 3.18 s and 6.18 s.
- The warm row with 8-subframe blur is missing on purpose: `seek2mp4 bench` uses 2 workers by default while `render` uses 4 on this 12-thread CPU, and real blur scales with workers, so warm `bench --subframes 8` (2.88 s) was slower than the cold render. Pass `--workers 4` to compare.
- A simple sequential Playwright script (one browser) is several times slower again: on an RTX 3060 Laptop, 79 s with PNG for the same 6 s clip.

### On a machine without a GPU (portable CPU backend)

On Linux/macOS/cloud machines seek2mp4 uses the [CPU backend](cpu-backend.md#speed). 1080x1920@60 `dom-motion`, the same Playwright script, libx264 for both (on the T4, `h264_nvenc` for both), wall time including start-up:

| Machine | Clip | Playwright + ffmpeg | seek2mp4 | Speed-up |
| --- | --- | --- | --- | --- |
| Cloud VM, 4 vCPU, no GPU | 6 s | 7.61 s (6 browsers) | 4.85 s | 1.57x |
| | 12 s | 14.08 s | 8.67 s | 1.62x |
| | 2 s, 8-subframe blur | 17.00 s | 7.23 s | 2.35x |
| Antigravity VM, 4 vCPU (Xeon 2.0 GHz), no GPU | 6 s | 13.9–16.6 s (6 browsers; 4 browsers: 14.7–15.1 s) | 9.1–10.3 s | 1.46x |
| | 12 s | 26.8–27.6 s | 15.3–16.5 s (`bench`) | 1.72x |
| | 2 s, 8-subframe blur | 31.7–32.8 s | 13.1–14.2 s | 2.40x |
| Colab CPU runtime | 6 s | 45–49 s (4 browsers) | 24–31 s | 1.7x |
| | 2 s, 8-subframe blur | 100 s | 35–38 s | 2.7x |
| Colab T4 runtime | 6 s | 34–36 s | 15–17 s | 2.2x |
| | `webgl.html` 4 s | 269 s | 18–19 s | 14x |

On the T4 the WebGL page runs on the GPU in seek2mp4, while Playwright's headless Chromium falls back to SwiftShader. Details and the per-frame cost breakdown are in [CPU backend: speed](cpu-backend.md#speed).

## Compared with Remotion and HyperFrames' own renderers

The same project rendered by each framework's CLI and by seek2mp4, stock pages, no shims. RTX 5060 desktop, i5-12400F, seek2mp4 0.1.3 (December 2026). Wall times are measured around `npx` on both sides, so both include process startup; renderers' browsers were already downloaded.

| Project | Framework's renderer | seek2mp4, cold | Same frames? |
| --- | --- | --- | --- |
| Remotion 4.0.550 `HelloWorld`, 1920x1080 @ 30 fps, 5 s | `npx remotion render --crf 10`: 5.83 s | `--composition HelloWorld --qp 8`: **2.34 s** (2.5x faster; 1.08 s render) | 0 of 150 frames misaligned; 33.2 dB in RGB |
| HyperFrames 0.10.46 scaffold + tweens + a 4–8 s clip, 1920x1080 @ 30 fps, 10 s | `hyperframes render`: 12.35 s | `--qp 8`: **2.27 s** (5.4x faster; 1.18 s render) | clip boundaries on the same frames; 32.5 dB |

- The PSNR is limited by text rasterisation, not timing: each framework renders in its own headless Chrome, whose fonts and hinting differ from Electron's by about 1 px. Remotion also writes full-range YUV, so compare in RGB ([pages](pages.md#remotion)).
- About half of seek2mp4's wall time here is npx, Node and Electron startup; a warm renderer or `--daemon` removes it.

## AI-written pages without `window.seek()` (virtual time)

Ordinary animation pages that never define `window.seek(t)` — using `requestAnimationFrame`, `setTimeout`/`setInterval`, CSS class toggles, or common animation libraries — render automatically via virtual time (`--seek auto` or `--seek virtual-time`). Run the full corpus yourself with `node bench/ai-pages/setup.mjs && node scripts/ai-corpus.mjs`.

RTX 3060 Laptop, Ryzen 5 5600H, 1920x1080 @ 60 fps, 6 s (360 frames), `--subframes 1`, cold renders (December 2026). Every animated page flips a 120x120 indicator from red to green at `t = 1000 ms` (frame 60; frame 61 on `c-threejs` and `g-canvas-particles` due to IEEE-754 float accumulation `60 * (1/60) < 1.0`, matching real browsers):

| Page | Library / Driver | 1000 ms Event Frame | w=1 Repeat | w=1 vs w=2 | Cold Wall w=1 | Cold Wall w=2 |
| --- | --- | --- | --- | --- | --- | --- |
| `a-gsap` | GSAP 3.15.1 | 60 | SHA-256 exact | SHA-256 exact | 2.52 s | 2.18 s |
| `b-react-framer` | React 19.3.1 + Framer Motion 15.0.3 | 60 | SHA-256 exact | SHA-256 exact | 2.55 s | 2.21 s |
| `c-threejs` | Three.js 0.187.0 (`Clock`) | 61 | SHA-256 exact | SHA-256 exact | 2.52 s | 2.28 s |
| `d-lottie` | Lottie-web 5.13.0 (SVG) | 60 | 70.7 dB\* | 76.6 dB\* | 2.46 s | 2.15 s |
| `e-pixi` | PixiJS 8.23.0 (`Ticker`) | 60 | 89.4 dB | 89.2 dB | 2.65 s | 2.43 s |
| `f-anime` | Anime.js 5.0.1 | 60 | SHA-256 exact | SHA-256 exact | 2.49 s | 2.34 s |
| `g-canvas-particles` | Plain Canvas 2D rAF (300 particles) | 61 | SHA-256 exact | SHA-256 exact | 2.40 s | 2.28 s |
| `h-css-toggle` | JS `setTimeout` + CSS `@keyframes` | 60 | SHA-256 exact | SHA-256 exact | 2.56 s | 2.19 s |
| `i-slides-timers` | `setTimeout` / `setInterval` slides | 60 | SHA-256 exact | SHA-256 exact | 2.48 s | 2.20 s |

\* `d-lottie` is SHA-256 exact across `w=1` and `w=2` when Chromium GPU OOP-Raster is disabled (`--disable-gpu-rasterization`); the ~71–77 dB difference is GPU SVG path anti-aliasing only.

- **Fail-loud and edge cases:** `j-js-error` (uncaught startup exception) fails in ~0.7 s with the exact JS error message and source line; `k-static` fails loudly with detected signals and passes with `--allow-static`; `l-slow-start` (animation begins at `t = 2 s`) renders cleanly with no false positive.
- **Fast-forward overhead at `t0 = 8 s` (480 skipped frames, 1080p60):** 69.9 ms on `g-canvas-particles` (145k Canvas 2D calls, 99.3 ms without draw-skip), 103.5 ms on `c-threejs` (49k WebGL calls, 110.3 ms without draw-skip), and 109.4 ms on `e-pixi` (960 WebGL calls, 97.3 ms without draw-skip) — about 9–14 ms per second of skipped video.

## Measuring fairly

- Compare warm runs, or leave the same pause before every run. After more than about 1.5 s idle, the GPU clocks down and the next render pays 0.2–0.5 s ([round 17](PERFORMANCE-RESEARCH.md#vòng-17--tầng-sâu-nút-nvenc-và-dvfs-của-gpu)).
- Check that nothing else uses the GPU: `nvidia-smi pmon -c 1`.
- Laptops should be on AC power with Windows power mode set to Best performance.
- The canonical command list with reference numbers is in [section 9 of the performance research](PERFORMANCE-RESEARCH.md).
