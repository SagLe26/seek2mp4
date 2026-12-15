# Writing pages

[← Docs index](README.md)

- [Page contract](#page-contract)
- [Pages without `window.seek`](#pages-without-windowseek)
- [Determinism](#determinism)
- [Fonts and caching between renders](#fonts-and-caching-between-renders)
- [Layout caveats](#layout-caveats)
- [Example pages](#example-pages)

## Page contract

1. Define a global `window.seek(t)`, where `t` is the timestamp in seconds (`0 <= t < duration`).
2. `window.seek(t)` must be a **pure function of `t`**: any timestamp, called in any order, must produce the same picture, because segments render in parallel across workers.
3. `window.seek(t)` may be synchronous or return a `Promise`, which is awaited before the frame is captured.
4. Optional `window.ready`: if it is a thenable, seek2mp4 awaits it before rendering. Use it when the page loads assets or defines `window.seek` asynchronously. `document.fonts.ready` is always awaited.
5. No DOM element IDs are required.

## Pages without `window.seek`

With the default `--seek auto`, seek2mp4 adapts, in this order:

- a Remotion bundle, or a page exposing `window.remotion_setFrame(frame)` ([Remotion](#remotion));
- HyperFrames: `window.__hf.seek` / `window.seekTo`, or a composition's `window.__timelines` ([HyperFrames](#hyperframes));
- HTML5 `<video>` elements, decoded sequentially on the GPU (native NVDEC on NVIDIA, WebCodecs otherwise);
- CSS / Web Animations (WAAPI).

A page with none of these fails after a 3 s grace period. Force one adapter with `--seek custom|media|remotion|hyperframes`.

### Remotion

Render the `index.html` of a bundle (`npx remotion bundle` writes it to `build/`):

```
seek2mp4 render build/index.html -o out.mp4 --composition HelloWorld --width 1920 --height 1080 --fps 30 --duration 5
```

seek2mp4 drives the bundle the way `@remotion/renderer` does: it sets the render globals before the bundle runs (so the bundle does not boot the Studio), evaluates the compositions, runs `calculateMetadata()`, and before each frame waits until every `delayRender()` is released.

- `--composition <id>` picks the composition; it can be left out when the bundle has only one. `--props <json|file.json>` sets input props (merged over `defaultProps`, like `remotion render --props`). API: `remotion: { composition, props }`.
- `--width`/`--height` must match the composition; the error message gives its size, fps and frame count. `--fps` may differ: output frame `t` shows composition frame `floor(t * compositionFps)`.
- Checked against `npx remotion render` on the HelloWorld template (Remotion 4.0.550): every frame matches the same composition frame. Remotion's headless Chrome draws generic `monospace` text in Courier New, seek2mp4 (like desktop Chrome) in Consolas.
- Not supported: `<OffthreadVideo>` (it needs Remotion's frame server) and page audio. `staticFile()` assets load from `file://`, which covers images and fonts but not `fetch()`. For an `http(s)` entry, pass `--seek remotion`: auto-detection reads the local `index.html`.

### HyperFrames

Render a composition's `index.html` directly. seek2mp4 does not load HyperFrames' runtime; it drives the composition itself:

- every paused GSAP timeline in `window.__timelines` is moved to `t` (seek2mp4 creates `window.__timelines` before the page script runs, as the runtime does);
- each `.clip` with `data-start` / `data-duration` is visible only inside its window (times add up through ancestors with `data-start`).

Checked against `hyperframes render` (0.10.46) on its scaffold with tweens and a second clip: every frame and clip boundary matches. Not covered: media clips (`<video>`/`<audio>` with `data-start`), HyperFrames variables, Lottie/three.js adapters and color grading. A page that loads HyperFrames' runtime itself (`window.__hf`) is driven through `__hf.seek`.

## Determinism

Output is split into fixed-length segments starting from frame 0, independent of `--workers`. Fixed Chromium raster flags, seeded dithering and fixed encoder threading give **byte-identical MP4s across runs and across worker counts**.

Limits:

- This holds on one machine with the same GPU, driver, Electron and ffmpeg build. A different driver or encoder build can produce different bytes.
- **Heavy canvas 2D on the GPU** can break the guarantee slightly. Chromium's GPU rasterizer (Skia Ganesh) caches paths and glyphs, and what it drew earlier in the same process can change a few pixels by 1–3 levels. On the bundled canvas reel, `--workers 1` and `--workers 2` differ from 2.2 s on; repeated runs with the same worker count match. DOM pages, `<video>` pages and light canvas drawing are not affected. Canvas on the CPU (`SEEK2MP4_CHROMIUM_ARGS=--disable-accelerated-2d-canvas`) is byte-identical across worker counts but about 3x slower on that page. With `--graphite`, heavy canvas output also changes from run to run (by at most about 47 dB PSNR, not visible); DOM and `<video>` pages stay byte-identical across worker counts.
- `--segment-seconds auto` derives the segment length from the worker count. Its output is repeatable for a given `--workers`, but not identical across worker counts.
- The page breaks determinism if it uses `Date.now()`, unseeded `Math.random()`, wall-clock CSS animations, or assets that load after `window.ready`.

## Fonts and caching between renders

Chromium's HTTP, script code and GPU shader caches persist between renders in `%LOCALAPPDATA%\seek2mp4\chromium-cache`, so remote assets are not downloaded again and shaders are not recompiled. Each render still starts with a fresh profile: cookies, storage and service workers do not carry over.

- `SEEK2MP4_CACHE_DIR=<dir>` moves the cache; `SEEK2MP4_CACHE_DIR=off` disables it.
- Deleting the folder is safe when no render is running.

Google Fonts can make renders differ. For the same CSS URL, Google sometimes returns a different font file. In about 1 in 20 renders of an earlier version of `examples/motion-reel` (which loaded Archivo from Google Fonts) that downloaded the fonts, one worker got a different Archivo file, which moved a few glyphs by 1/64 px. The cache keeps repeated renders on one machine identical for 24 hours (and up to 7 more days while the CSS is revalidated). **For byte-identical output on every machine, serve fonts as files next to the page.**

## Layout caveats

- **Viewport height (`vh`):** the offscreen window is `width x (height + 1)`, with a 1-pixel marker row at `y = height`. seek2mp4 constrains `html` to `width x height` and makes it `position: relative`, so `position: absolute` boxes without a positioned ancestor (`inset: 0`, `bottom: ...`, `height: 100%`) are laid out against exactly `width x height`. The viewport itself stays one pixel taller: CSS `100vh` and `position: fixed` boxes anchored to the bottom see `height + 1`. Size root layouts with `100%` or `position: absolute` instead.
- **DPR** is always 1.

## Example pages

`examples/` ships with seek2mp4:

- `motion-reel/index.html`: a 15 s 1080p60 motion reel drawn on canvas 2D by `window.seek(t)` (kinetic type, 9,000 particles, a 3D mesh, charts), with embedded fonts. `--audio` takes its soundtrack from `soundtrack.m4a`. It is the default `seek2mp4 bench` workload. Add `--subframes 8` or `--nvof` for motion blur.
- `motion-reel/video.html`: the same reel pre-rendered into `reel.mp4`, played full-frame by a single `<video>`. It has no `window.seek`; seek2mp4 drives the video through the native D3D11/NVDEC path. `seek2mp4 bench --video` renders it.
- `dom-motion.html`: synthetic DOM/CSS motion, good for testing motion blur.
- `canvas.html`: synthetic Canvas 2D drawing.
