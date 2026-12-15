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

- Remotion (`window.remotion_setFrame`);
- Hyperframes (`window.__hf.seek` / `window.seekTo`);
- HTML5 `<video>` elements, decoded sequentially on the GPU (native NVDEC on NVIDIA, WebCodecs otherwise);
- CSS / Web Animations (WAAPI).

A page with none of these fails after a 3 s grace period. Force one adapter with `--seek custom|media|remotion|hyperframes`.

## Determinism

Output is split into fixed-length segments starting from frame 0, independent of `--workers`. Fixed Chromium raster flags, seeded dithering and fixed encoder threading give **byte-identical MP4s across runs and across worker counts**.

Limits:

- This holds on one machine with the same GPU, driver, Electron and ffmpeg build. A different driver or encoder build can produce different bytes.
- `--segment-seconds auto` derives the segment length from the worker count. Its output is repeatable for a given `--workers`, but not identical across worker counts.
- The page breaks determinism if it uses `Date.now()`, unseeded `Math.random()`, wall-clock CSS animations, or assets that load after `window.ready`.

## Fonts and caching between renders

Chromium's HTTP, script code and GPU shader caches persist between renders in `%LOCALAPPDATA%\seek2mp4\chromium-cache`, so remote assets are not downloaded again and shaders are not recompiled. Each render still starts with a fresh profile: cookies, storage and service workers do not carry over.

- `SEEK2MP4_CACHE_DIR=<dir>` moves the cache; `SEEK2MP4_CACHE_DIR=off` disables it.
- Deleting the folder is safe when no render is running.

Google Fonts can make renders differ. For the same CSS URL, Google sometimes returns a different font file. In about 1 in 20 renders of an earlier version of `examples/motion-reel` (which loaded Archivo from Google Fonts) that downloaded the fonts, one worker got a different Archivo file, which moved a few glyphs by 1/64 px. The cache keeps repeated renders on one machine identical for 24 hours (and up to 7 more days while the CSS is revalidated). **For byte-identical output on every machine, serve fonts as files next to the page.**

## Layout caveats

- **Viewport height (`vh`):** the offscreen window is `width x (height + 1)`, with a 1-pixel marker row at `y = height`, and `html` is constrained to `width x height`. CSS `100vh` therefore evaluates to `height + 1`. Size root layouts with `100%` or `document.documentElement.clientHeight` instead.
- **DPR** is always 1.

## Example pages

`examples/` ships with seek2mp4:

- `motion-reel/index.html`: a 15 s 1080p60 reel, `reel.mp4` played full-frame by a single `<video>` with no other page content. It has no `window.seek`; seek2mp4 drives the video itself through the native D3D11/NVDEC path. It is the default `seek2mp4 bench` workload.
- `dom-motion.html`: synthetic DOM/CSS motion, good for testing motion blur.
- `canvas.html`: synthetic Canvas 2D drawing.
