# Benchmarks

[← Docs index](README.md) · How these numbers were reached: [performance research](PERFORMANCE-RESEARCH.md) (Vietnamese)

- [Benchmark your machine](#benchmark-your-machine)
- [Current numbers (RTX 3060 Laptop)](#current-numbers-rtx-3060-laptop)
- [Current numbers (RTX 5060 desktop)](#current-numbers-rtx-5060-desktop)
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

`seek2mp4 bench --video` renders `examples/motion-reel/video.html` instead: the same reel, pre-rendered with motion blur into `reel.mp4` and played full-frame by one `<video>`. It measures the video path (hardware decode, composite, NVENC), which is much faster than drawing the reel. Pass render options to try other settings:

```powershell
seek2mp4 bench --video --warm 3
seek2mp4 bench --workers 4 --subframes 4 -o motion-reel-out.mp4
seek2mp4 bench --preset fast --warm 3 --segment-seconds auto
```

`--warm N` keeps one renderer alive and renders N times, which shows the speed without Electron startup. From a clone, `npm run bench -- <options>` does the same.

## Current numbers (RTX 3060 Laptop)

Measured in rounds 16–18 (December 2026), at the current defaults: `balanced` = P2 + AQ, QP 11, 2 workers.

> **Until 0.1.3, `motion-reel` was a video page.** Every `motion-reel` row below and in the history measured `reel.mp4` played by a `<video>` (the video path), first framed at 1200x675 inside a header, scene timeline and Google Fonts text, then full-frame. That page is now `motion-reel/video.html` (`seek2mp4 bench --video`). The default page now draws the reel on canvas; its numbers are in the next table.

| Canvas reel (`seek2mp4 bench`, 15 s 1080p60, defaults) | Mode | Wall time | Realtime |
| --- | --- | --- | --- |
| `seek2mp4 bench` (`w=2`) | Cold | **7.1 s** | 2.1x |
| `--warm 3` (`w=2`) | Warm renderer | **5.7–6.1 s** | 2.5–2.6x |
| `--workers 4 --warm 3` | Warm renderer | **5.7 s** | 2.6x |
| `--nvof --warm 3` | Warm renderer | **5.7 s** | 2.6x |
| `--graphite --warm 3` (experimental) | Warm renderer | **2.2 s** | 6.8x |
| `--subframes 8 --workers 4 --warm 2` | Warm renderer | 44.3 s | 0.34x |
| `--video --warm 3` (the video page, defaults) | Warm renderer | 1.63 s | 9.2x |

The canvas reel is limited by Chromium's Skia Ganesh raster on Scene S5 (9,000 additive particles at `t=7.0–9.2 s`, ~45 ms/frame on `CrGpuMain`), not by seek2mp4. Multi-process workers (`shouldUseSharedHost` off by default for `w >= 2`) give each worker its own GPU process so light scenes no longer stall behind S5, cutting warm `w=2` time by ~40% (10.1 s → 5.7–6.1 s) without slowing `--video` or `dom-motion`. `--nvof` motion blur adds almost nothing on top. `--graphite` switches Chromium to the Skia Graphite rasterizer, which draws S5 about 2.5x faster; it is opt-in because heavy canvas output is then not byte-repeatable and S5 shows a few stray lines. The original page accumulated 5 to 24 subframes per frame itself; seek2mp4 renders one instant per `seek(t)` and leaves blur to `--subframes` or `--nvof`.

The rows below were measured on the video page:

| Workload | Mode | Wall time | Realtime |
| --- | --- | --- | --- |
| `seek2mp4 bench` (`motion-reel` 15 s, `w=2`, defaults) | Cold, including Electron startup | **2.5–2.6 s** | 5.8x |
| `motion-reel` 15 s, `--preset fast --segment-seconds auto` | Warm renderer | **1.35 s** | 11x |
| `motion-reel` 15 s, `--preset fast`, with `--audio` | Warm renderer | 1.36 s | 11x |
| `dom-motion` 24 s 1080x1920, defaults | Warm renderer | 1.81 s | 13x |
| `dom-motion` 24 s, `--nvof`, defaults | Warm renderer | 2.63 s | 9x |

The `seek` average is about 0.5–0.7 ms per frame and there are no rewinds. Output is byte-identical across `--workers 1` to `4`.

## Current numbers (RTX 5060 desktop)

Measured on a fresh machine installed by an AI agent (December 2026, v0.1.0): NVIDIA GeForce RTX 5060 (driver 617.42, 1 NVENC engine), Intel Core i5-12400F, High performance power plan. `motion-reel` 15 s 1920x1080 @ 60 fps, 2 workers, warm runs are the median of 3.

| Run | Wall time | Realtime |
| --- | --- | --- |
| `seek2mp4 bench` (cold, defaults) | **2.31 s** | 6.5x |
| `--warm 3` (defaults: `balanced` = P2) | **1.06 s** | 14.2x |
| `--warm 3` with `SEEK2MP4_NVENC_PRESET=p4` (the old `balanced`) | 1.57 s | 9.6x |
| `--preset fast --warm 3 --segment-seconds auto` | 1.11 s | 13.5x |
| `--nvof --warm 3` | 1.10 s | 13.6x |

QP on this GPU (`dom-motion` 24 s 1080x1920 @ 60 fps, `--daemon --preset fast`, 4 workers, median of 3; bytes identical across the 3 runs):

| QP | 8 | **11** (default) | 12 | 13 | 14 | 18 | 22 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Wall time | 1.46 s | **1.42 s** | 1.47 s | 1.48 s | 1.67 s | 1.94 s | 1.81 s |
| File size | 23.4 MiB | 11.4 MiB | 9.4 MiB | 8.1 MiB | 6.5 MiB | 2.4 MiB | 1.6 MiB |

Both defaults chosen on the RTX 3060 Laptop hold on this Blackwell GPU: P2 is 1.48x faster than P4, and encoding is fastest at QP ≤ 13, with the same slowdown from QP 14.

## History by version

These rows were measured on the same RTX 3060 Laptop under Core v3 to v4.2, at the old defaults (balanced = P4, QP 14). Each round's before/after is in the [performance research](PERFORMANCE-RESEARCH.md).

| Workload | Mode | Wall time | FPS | Realtime | Mux / TTFB |
| --- | --- | --- | --- | --- | --- |
| `motion-reel` 15 s (1920x1080@60, 900f) | Cold, `w=2`, `balanced` (`SEEK2MP4_MUX=ffmpeg`) | 3.17 s | 284 | 4.7x | 201–286 ms (ffmpeg) |
| `motion-reel` 15 s | Cold, `w=2`, `--preset fast` (`direct-stream` + NVDEC) | 2.76 s | 326 | 5.4x | 12 ms |
| `motion-reel` 15 s | CLI `--daemon`, `w=2`, `--preset fast` | 1.46 s | 616 | 10.3x | 11 ms |
| `motion-reel` 15 s | Warm, `w=2`, `--preset fast` | 1.48–1.49 s | 605–609 | 10.1x | 10–11 ms |
| `motion-reel` 15 s | Warm `renderStream()`, `w=2`, `--chunk-frames 15` | 1.50 s | 601 | 10.0x | TTFB 86 ms |
| `motion-reel` 15 s | Warm `renderStream()`, `w=2`, `--chunk-frames 8` | 1.49 s | 604 | 10.1x | TTFB 65 ms |
| `motion-reel` 15 s | Warm, `w=2`, `--segment-seconds auto --preset fast` (v4.1) | 1.47 s | 612 | 10.2x | 10–11 ms |
| `motion-reel` 15 s | Warm, `w=2`, `--nvof --preset fast` (v4.2; v4.1: 1.61 s; v4: 1.83 s) | 1.58 s | 570 | 9.5x | 12 ms |
| `motion-reel` 15 s | Warm, `w=2`, `--nvof --segment-seconds auto --preset fast` (v4.2) | 1.51 s | 596 | 9.9x | 12 ms |
| `motion-reel` 15 s | Warm `renderStream()`, `--chunk-frames 8 --preset fast` (v4.2; v4.1 mux 49 ms) | 1.50 s | 600 | 10.0x | TTFB 68 ms, mux 38 ms |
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
- `--segment-seconds auto` gives every worker one segment, which skips per-segment resets: `motion-reel --nvof w=2` went from 1.57 to 1.50 s. Its output depends on the worker count.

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

## Compared with Remotion and HyperFrames' own renderers

The same project rendered by each framework's CLI and by seek2mp4, stock pages, no shims. RTX 5060 desktop, i5-12400F, seek2mp4 0.1.3 (December 2026). Wall times are measured around `npx` on both sides, so both include process startup; renderers' browsers were already downloaded.

| Project | Framework's renderer | seek2mp4, cold | Same frames? |
| --- | --- | --- | --- |
| Remotion 4.0.550 `HelloWorld`, 1920x1080 @ 30 fps, 5 s | `npx remotion render --crf 10`: 5.83 s | `--composition HelloWorld --qp 8`: **2.34 s** (2.5x faster; 1.08 s render) | 0 of 150 frames misaligned; 33.2 dB in RGB |
| HyperFrames 0.10.46 scaffold + tweens + a 4–8 s clip, 1920x1080 @ 30 fps, 10 s | `hyperframes render`: 12.35 s | `--qp 8`: **2.27 s** (5.4x faster; 1.18 s render) | clip boundaries on the same frames; 32.5 dB |

- The PSNR is limited by text rasterisation, not timing: each framework renders in its own headless Chrome, whose fonts and hinting differ from Electron's by about 1 px. Remotion also writes full-range YUV, so compare in RGB ([pages](pages.md#remotion)).
- About half of seek2mp4's wall time here is npx, Node and Electron startup; a warm renderer or `--daemon` removes it.

## Measuring fairly

- Compare warm runs, or leave the same pause before every run. After more than about 1.5 s idle, the GPU clocks down and the next render pays 0.2–0.5 s ([round 17](PERFORMANCE-RESEARCH.md#vòng-17--tầng-sâu-nút-nvenc-và-dvfs-của-gpu)).
- Check that nothing else uses the GPU: `nvidia-smi pmon -c 1`.
- Laptops should be on AC power with Windows power mode set to Best performance.
- The canonical command list with reference numbers is in [section 9 of the performance research](PERFORMANCE-RESEARCH.md).
