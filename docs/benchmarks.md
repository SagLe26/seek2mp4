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

It renders `examples/motion-reel/index.html`, a real-world page: 15 s of 1920x1080 at 60 fps (900 frames). The page combines an embedded H.264 `<video>`, scene-timeline DOM animations and web fonts, and it renders unchanged. Pass render options to try other settings:

```powershell
seek2mp4 bench --workers 4 --subframes 4 -o motion-reel-out.mp4
seek2mp4 bench --preset fast --warm 3 --segment-seconds auto
```

`--warm N` keeps one renderer alive and renders N times, which shows the speed without Electron startup. From a clone, `npm run bench -- <options>` does the same.

## Current numbers (RTX 3060 Laptop)

Measured in rounds 16–18 (December 2026), at the current defaults: `balanced` = P2 + AQ, QP 11, 2 workers.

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

This comparison is from an earlier version; the baseline is reproducible with [`scripts/baseline-playwright.mjs`](../scripts/baseline-playwright.mjs). The usual alternative drives headless Chromium with Playwright: for each frame it calls `window.seek(t)`, waits two animation frames, takes `page.screenshot()` and pipes it into ffmpeg.

Both sides were tuned to use the whole machine:
- Playwright ran 6 browsers in parallel, each rendering its share of the frames into its own segment, and averaged 8 screenshots per frame with ffmpeg `tmix` for motion blur.
- seek2mp4 ran with `--workers 6 --segment-seconds 1`.

The workload was 1080x1920 @ 60 fps, 6 s.

| Pipeline | No motion blur | 8 subframes |
| --- | --- | --- |
| seek2mp4 | 3.18 s | 6.18 s |
| Playwright, 6 browsers, JPEG (quality 90) | 4.42 s (1.4x slower) | 27.87 s (4.5x slower) |
| Playwright, 6 browsers, PNG | 13.89 s (4.4x slower) | not run |

- Without blur, Playwright still encodes every frame as an image in Chromium and decodes it again in ffmpeg. seek2mp4 keeps frames on the GPU.
- With blur the gap widens to 4.5x, because Playwright needs 8 screenshots per output frame.
- PSNR between the two outputs: 47 dB without blur, and 30.9 dB on average with blur. The blur difference is mostly JPEG artifacts, plus `tmix` averaging in YUV.
- A simple sequential Playwright script (one page) was 4.3x (JPEG) to 15x (PNG) slower than seek2mp4.

## Measuring fairly

- Compare warm runs, or leave the same pause before every run. After more than about 1.5 s idle, the GPU clocks down and the next render pays 0.2–0.5 s ([round 17](PERFORMANCE-RESEARCH.md#vòng-17--tầng-sâu-nút-nvenc-và-dvfs-của-gpu)).
- Check that nothing else uses the GPU: `nvidia-smi pmon -c 1`.
- Laptops should be on AC power with Windows power mode set to Best performance.
- The canonical command list with reference numbers is in [section 9 of the performance research](PERFORMANCE-RESEARCH.md).
