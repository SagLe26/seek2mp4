# Changelog

Each release on npm has a section here, newest first. The release workflow publishes a version only when this file has a `## <version>` section for it, and uses that section as the GitHub release notes.

## Unreleased

Not on npm yet. Fixes from testing 0.2.0 on a Linux container without a GPU.

- **A player page no longer renders as a still video with exit code 0.** Under virtual time, a page whose `requestAnimationFrame` loop only moves time while playing produced a full-length MP4 of frame 0. seek2mp4 now hashes every source frame before encoding and fails with `STATIC_OUTPUT` (no output file) when a virtual-time render never changes, unless `--allow-static` is passed. A page that starts moving late is not affected. The check runs on the ffmpeg encode path, not yet on Windows Direct NVENC.
- **`window.__fx` bridge.** `--seek auto` (and the new `--seek fx-bridge`) recognises `window.__fx = { bridge: 1, ready, duration, fps, seek }`, waits for `ready === true` and renders through `__fx.seek(t)`: no adapter script or HTTP server needed. The CLI takes `--duration` and `--fps` from `__fx` when they are left out (`probePage()` in the API).
- **`--query <k=v>`** adds a query string to the entry URL, local files included (`--query render=1`).
- **`seek2mp4 skill` prints the skill and writes nothing.** It used to run the unpinned third-party `npx -y skills add`, which wrote `.agents/`, `.claude/` and `skills-lock.json` (pointing at the npx cache) into the current folder. `seek2mp4 skill --install [--dir <folder>]` now copies the skill itself (default `~/.claude/skills/seek2mp4/`), lists each file first and writes no lock file. The install prompt in the README says so.
- **Docs:** the CPU backend's default segment length (`duration / 6` within 1-2 s, or `duration / 12` with subframe blur) was documented as 2 s.

## 0.2.0 - 2026-12-18

Changes since 0.1.3, the previous npm release. Versions 0.1.4 to 0.1.22 were development versions and were not published.

### Runs on Linux, macOS, containers and Colab

- **Portable CPU backend.** On any machine that is not Windows, or with `SEEK2MP4_BACKEND=cpu`, seek2mp4 captures from Chromium's software compositor, converts to YUV in WASM SIMD and encodes through ffmpeg. No GPU and no display server are needed. Windows with a D3D11 GPU keeps the GPU path. See [docs/cpu-backend.md](https://github.com/TongDucThanhNam/seek2mp4/blob/main/docs/cpu-backend.md).
- The npm package no longer declares `"os": ["win32"]`, so `npx -y seek2mp4` installs on Linux and macOS.
- On Linux with an NVIDIA driver (Colab T4/L4, cloud VMs), `setup` checks that WebGL can run on the GPU and then uses it for pages that use WebGL. Compositing stays in software, which keeps output deterministic. `SEEK2MP4_CPU_WEBGL=nvidia|swiftshader` overrides the choice.
- Measured on Colab: 1.7x faster than Playwright on the CPU runtime and 2.2x on a T4 for a DOM page. On a T4, WebGL pages are 14x faster.
- With a hardware encoder reached through ffmpeg (NVENC, QSV, AMF), the CPU backend uses every core for capture.
- `setup` saves its encoder probes, so `render` no longer runs ffmpeg probes on every call.
- On Linux, `setup` prints the `apt-get` command when Chromium's system libraries are missing.

### Pages without `window.seek`

- **Virtual time.** Pages that animate with CSS, WAAPI, `requestAnimationFrame` or timers render deterministically without `window.seek`.
- `--allow-static` renders a page with no detected animation driver.
- `--load-timeout <ms>` sets the timeout for page load and `window.ready`.

### Speed

- One Electron process per worker by default (canvas reel -41%).
- Workers share one segment queue, and finished workers help with the last segment, so no worker sits idle.
- Transform compositing is on by default. Turn it off with `--no-composite-transforms`.
- `--graphite` is an opt-in Skia Graphite raster (heavy canvas 2D about 2.5x faster).
- WebGL pages use a 360 Hz paint rate at 3 or more workers.
- Lower fixed cost for one-shot CLI renders.
- Virtual-time fast-forward is cheaper.
- `--stats` prints a per-segment Gantt chart.
- `SEEK2MP4_TRACE_DIR` writes Chromium traces.

### Fixes

- A one-microtask same-rAF guard doubled the frame time on timer, async and video pages.
- `requestIdleCallback` inside `window.seek` hung until the watchdog fired.
- `OffscreenCanvas.convertToBlob` stalled for 1 s per call.
- `<img loading=lazy>` drew late and differently from run to run.
- WAAPI `playbackRate`, `reverse` and `startTime` were ignored.
- ScrollTimeline and ViewTimeline animations were paused.
- View Transitions hid the frame marker.
- SVG SMIL crashed or drifted.
- `<video>` drawn into canvas, WebGL or WebGPU showed the wrong frame.
- Fixed network races, missing fast-forward events, load hangs and the audio clock.
- CSS events leaked real time during slow page loads.
- Idle-task starvation during page load caused `toBlob` stalls of 1 to 6.7 s.
- Virtual-time fast-forward lost drawings on a canvas's first frame.
- A warning is printed when a virtual-time page uses IntersectionObserver or ResizeObserver with more than one worker.
- A page's compositor could stop producing frames during a segment reset, so the render failed after 30 s with "segment reset stalled". This happened about 1 in 30 renders of a `<video>` page with 2 workers on a busy machine. A reset that waits for frames for 2 s now resizes the offscreen window by 1 px and back, which brings frames back within ~150 ms, and the output stays byte-identical.

### Other

- The motion-reel example draws the reel on canvas through `window.seek`, and the video-only reel page was removed.
- `scripts/colab-bench.py` benchmarks a Colab runtime.
- `scripts/release-check.mjs` runs the release checks, and GitHub Actions runs the tests and publishes releases.

## 0.1.3 - 2026-12-15

Windows only: Electron offscreen GPU capture, native D3D11 motion blur and direct NVENC encoding.
