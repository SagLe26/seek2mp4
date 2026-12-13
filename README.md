# seek2mp4

Expose `window.seek(t)` as a pure function of time `t` (in seconds) on any HTML page, and `seek2mp4` renders it to a deterministic H.264 MP4.

## How it works

Each worker runs an offscreen Electron window that captures D3D11 shared textures directly into a WebGL2 accumulator for subframe motion blur, seeded dithering, and BT.709 TV-range YUV420p packing, then pipes raw frames to `ffmpeg` and concatenates canonical segments into the final MP4.

## Quick start (Windows)

You need Windows 10 or 11 with a hardware GPU, Node.js `>= 22.12` and ffmpeg. seek2mp4 is not published to npm yet, so you build it from this repository. Every command in this README is a single line, so it pastes into PowerShell, cmd.exe or Git Bash alike.

### 1. Install Node.js, ffmpeg and git

With winget:

```powershell
winget install --id OpenJS.NodeJS.LTS -e
winget install --id Gyan.FFmpeg -e
winget install --id Git.Git -e
```

Without winget (Windows Server, LTSC, or a fresh install where App Installer has not updated yet):

- **Node.js**: download the LTS Windows Installer (`.msi`) from <https://nodejs.org> and run it.
- **ffmpeg**: download `ffmpeg-release-essentials.zip` from <https://www.gyan.dev/ffmpeg/builds/> and extract it, for example to `C:\ffmpeg`. Then tell seek2mp4 where `ffmpeg.exe` is, either by adding `C:\ffmpeg\bin` to `PATH` or with:

  ```powershell
  setx SEEK2MP4_FFMPEG "C:\ffmpeg\bin\ffmpeg.exe"
  ```

- **git** (optional): install it from <https://git-scm.com>, or skip it and download the source as a ZIP in step 2.

Open a **new** terminal afterwards so it sees the updated `PATH` and variables, and check with `node -v` (must print `v22.12` or newer).

> **PowerShell says "running scripts is disabled on this system"?** The default execution policy blocks `npm.ps1` and `npx.ps1`. Either type `npm.cmd` / `npx.cmd` instead of `npm` / `npx`, or allow local scripts for your account once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`. cmd.exe is not affected.

### 2. Build seek2mp4 and download the runtime

```powershell
git clone https://github.com/TongDucThanhNam/seek2mp4.git
cd seek2mp4
npm install
npm run build
node dist/cli.js setup
```

Without git: download <https://github.com/TongDucThanhNam/seek2mp4/archive/refs/heads/main.zip>, extract it, `cd` into the extracted `seek2mp4-main` folder and run the last three commands.

`npm install` does not download Electron (Electron 45 has no install script). `setup` downloads the Electron runtime seek2mp4 renders with (about 160 MB, once), then checks Node.js, ffmpeg (and whether it has `h264_nvenc` and `libx264`) and that the GPU is usable. Run it while online: later renders reuse the runtime. If you skip it, the first render downloads the runtime instead. Behind a proxy, set `HTTPS_PROXY` and `ELECTRON_GET_USE_PROXY=1` first; if github.com is blocked, set `ELECTRON_MIRROR` to a reachable Electron mirror.

### 3. Write a page

Save this as `page.html` in the same folder:

```html
<!doctype html>
<html>
<body style="margin:0;background:#111">
  <div id="box" style="position:absolute;top:860px;width:200px;height:200px;background:#4af"></div>
  <script>
    window.seek = (t) => {
      document.getElementById('box').style.left = (t / 3) * 880 + 'px';
    };
  </script>
</body>
</html>
```

### 4. Render it

1080x1920, 60 fps, 3 s, 8x motion blur:

```powershell
node dist/cli.js render page.html -o out.mp4 --width 1080 --height 1920 --fps 60 --duration 3 --subframes 8
```

`examples/` has two larger pages to try (`dom-motion.html`, `canvas.html`). Elsewhere in this README, `seek2mp4 <command>` means `node dist/cli.js <command>` run from the seek2mp4 folder.

## Requirements

- **Node.js** `>= 22.12` (required by Electron 45)
- **OS & GPU**: **Windows with a D3D11 hardware GPU** only. Software WebGL renderers (SwiftShader, Microsoft Basic Render) are rejected.
- **ffmpeg**: Must be installed separately (never bundled), with `libx264` and/or `h264_nvenc`. Pass `--ffmpeg <path>`, set `SEEK2MP4_FFMPEG`, or put `ffmpeg` on `PATH`.
- **NVENC (optional)**: An NVIDIA GPU with `h264_nvenc` support enables hardware encoding; otherwise `encoder: 'auto'` falls back to `libx264`.
- **Electron runtime**: downloaded on first use (about 160 MB), by `setup` or the first render. `package.json` pins `electron` to `45.0.0` exactly because Electron's offscreen `sharedTexture` API is experimental.

Verified on a fresh Windows 11 machine with Node.js 22.24, ffmpeg 9.1 (gyan.dev essentials build) and an NVIDIA RTX 5060. `seek2mp4 setup` reports what it finds on yours.

## Programmatic API

Until seek2mp4 is on npm, install your local build into your project: run `npm pack` in the seek2mp4 folder (after `npm run build`), then in your project:

```powershell
npm install C:\path\to\seek2mp4\seek2mp4-0.1.0.tgz
```

```js
import { render } from 'seek2mp4';

const result = await render({
  entry: 'page.html', // your own page that defines window.seek(t)
  output: 'out.mp4',
  width: 1080,
  height: 1920,
  fps: 60,
  duration: 3,
  subframes: 8,
  shutter: 0.5,
  encoder: 'auto'
});

console.log(result);
// { frames: 180, wallMs: ..., outputBytes: ..., encoder: 'nvenc', segments: 2, workers: 2,
//   gpuRenderer: 'ANGLE (NVIDIA, ...)', segmentStats: [ ... ] }
```

`segmentStats` has one entry per segment: which worker rendered it and where the time went (`runMs` capture loop, `seekAvgMs` per `window.seek` call, `readMs` summed readback latency, `overheadMs` per-segment setup and teardown, `drainMs` ffmpeg finishing the file, `rewinds`). The CLI prints the same table with `--stats`.

## Page contract

1. Define a global `window.seek(t)` function where `t` is the timestamp in seconds (`0 <= t < duration`). It must exist by the page's `load` event, or once `window.ready` resolves; otherwise the render fails after a 3 s grace period.
2. `window.seek(t)` must be a pure function of `t` (calling it with any timestamp must produce the same visual output regardless of call order, because segments render in parallel across workers).
3. `window.seek(t)` may be synchronous or return a `Promise` (awaited before the frame marker is committed).
4. Optional `window.ready`: if present and thenable, `seek2mp4` awaits it before rendering begins. Use it when the page loads assets or defines `window.seek` asynchronously. `document.fonts.ready` is always awaited.
5. No specific DOM element IDs are required. `seek2mp4` sizes the offscreen viewport to `width x (height + 1)` at DPR 1 and constrains `html` to `width x height` with `overflow: hidden`.

## Options

| API Option | CLI Flag | Default | Description |
| --- | --- | --- | --- |
| `entry` | `<entry>` | *(required)* | Local HTML file path or `http(s)://` URL |
| `output` | `-o, --output` | *(required)* | Output `.mp4` path |
| `width` | `--width` | *(required)* | Frame width in pixels (even integer) |
| `height` | `--height` | *(required)* | Frame height in pixels (even integer) |
| `fps` | `--fps` | *(required)* | Frames per second (`> 0`) |
| `duration` | `--duration` | *(required)* | Duration in seconds (`> 0`) |
| `subframes` | `--subframes` | `1` | Motion-blur subframes per frame (`1..16`) |
| `shutter` | `--shutter` | `0.5` | Shutter angle fraction (`0..1`) |
| `workers` | `--workers` | `min(4, cores/2)` | Parallel Electron worker processes |
| `segmentSeconds` | `--segment-seconds` | `2` | Canonical segment length in seconds |
| `encoder` | `--encoder` | `'auto'` | `'auto'`, `'nvenc'`, or `'x264'` |
| `qp` | `--qp` | `14` | `h264_nvenc` constant QP |
| `crf` | `--crf` | `16` | `libx264` CRF (encoded with fixed `-threads 2`) |
| `ffmpegPath` | `--ffmpeg` | `SEEK2MP4_FFMPEG` / `PATH` | Path to `ffmpeg` executable |
| — | `--stats` | off | Print per-segment timings after rendering |
| `onProgress` | — | — | Callback `(completedFrames, totalFrames) => void` |
| `signal` | — | — | `AbortSignal` to cancel a render |

## Determinism

Output MP4s are partitioned into canonical fixed-length segments starting from frame 0, independent of `workers`. Chromium rasterization flags (`--force-color-profile=srgb`, `--disable-lcd-text`, `--run-all-compositor-stages-before-draw`, `--disable-new-content-rendering-timeout`, `--disable-partial-raster`, `--disable-checker-imaging`), static seeded dithering (`DITHER_SEED = 1701`), and fixed encoder threading (`-threads 2` for `libx264`) give byte-identical MP4 output across runs and across different `workers` counts. This holds on one machine with the same GPU, driver, Electron and `ffmpeg` build; a different GPU driver or encoder build can produce different bytes. It also depends on the page: `Date.now()`, unseeded `Math.random()`, wall-clock CSS animations and assets that load after `window.ready` break it.

## Limitations

- **Viewport height (`vh`)**: Because the offscreen window is `width x (height + 1)` to reserve a 1-pixel marker row at `y = height`, CSS `100vh` evaluates to `height + 1` pixels. Size root layouts with `100%` or `document.documentElement.clientHeight` instead of `vh`.
- **No audio muxing yet**: `seek2mp4` outputs video-only MP4s. Mux an audio track with `ffmpeg`:
  ```bash
  ffmpeg -i video.mp4 -i audio.wav -c:v copy -c:a aac -shortest -movflags +faststart out.mp4
  ```
- **Platform support**: Only Windows + D3D11 shared textures on an NVIDIA GPU have been verified. There is no screenshot or CPU-only capture fallback, so a machine without a hardware GPU (most CI runners) cannot render.
- **Experimental Electron API**: `sharedTexture` is marked experimental in the Electron documentation and may change. Only Electron `45.0.0` has been tested.
- **NVENC sessions**: each worker opens one NVENC session, and NVIDIA limits concurrent sessions on consumer GPUs. If encoding fails to start with many workers or while another app is recording, lower `--workers` or use `--encoder x264`.

## Benchmarks

Measured on one machine: Windows 11, NVIDIA GeForce RTX 5060 (driver 617.42), Intel Core i5-12400F (12 threads), 32 GB RAM, Node.js 22.24, ffmpeg 9.1 (gyan.dev essentials build). Page `examples/dom-motion.html`, `h264_nvenc` at QP 14, Electron runtime already downloaded. Wall times include browser or Electron startup. Results on other GPUs and pages will differ.

### Default settings

6 s of video per row, best of 2 (3 segments, so 3 workers unless noted):

| Output | Subframes | Workers | Wall time | Frames/s | Speed (1x = realtime) |
| --- | --- | --- | --- | --- | --- |
| 1080x1920 @ 60 fps | 1 | 3 | 2.57 s | 140 | 2.33x |
| 1080x1920 @ 60 fps | 8 | 3 | 9.04 s | 40 | 0.66x |
| 1080x1920 @ 60 fps | 8 | 1 | 22.97 s | 16 | 0.26x |
| 1920x1080 @ 30 fps | 1 | 3 | 1.92 s | 94 | 3.12x |
| 1920x1080 @ 30 fps | 8 | 3 | 5.20 s | 35 | 1.15x |

`libx264` instead of `h264_nvenc` took 9.60 s instead of 9.04 s for the 1080x1920 @ 60 fps, 8-subframe row (about 6% slower), so machines without NVENC lose little.

### Tuning workers for long renders

The default (`min(4, cores/2)` workers, 2 s segments) is conservative. On a strong GPU, more workers and shorter segments go faster until the GPU saturates. 24 s of 1080x1920 @ 60 fps with 8 subframes and `--segment-seconds 1`:

| `--workers` | 4 | 6 | 8 | 10 | 12 |
| --- | --- | --- | --- | --- | --- |
| Wall time | 27.0 s | 20.3 s | **18.0 s** | 19.8 s | failed (stalled) |

With the defaults the same render took 25.1 s. `--workers 8 --segment-seconds 1` took 18.0 s: 1.33x realtime with 8x motion blur, about 640 subframes captured per second. Past the GPU's limit, renders slow down or stall (12 workers on a laptop RTX 3060 took 72-129 s for the same video), so raise `--workers` step by step. Output bytes do not depend on `--workers`, but they do depend on `--segment-seconds`.

### Compared with Playwright screenshots + ffmpeg

The usual alternative drives headless Chromium with Playwright: for each frame, call `window.seek(t)`, wait two animation frames, take `page.screenshot()` and pipe it into ffmpeg. For a fair comparison both pipelines were tuned to use the whole machine: Playwright ran 6 separate browser processes in parallel, each rendering a share of the frames into its own ffmpeg segment, and motion blur took 8 screenshots per frame averaged with ffmpeg `tmix`. seek2mp4 ran with `--workers 6 --segment-seconds 1`. Workload: 1080x1920 @ 60 fps, 6 s (360 frames).

| Pipeline | No motion blur | 8 subframes |
| --- | --- | --- |
| seek2mp4 | 3.18 s | 6.18 s |
| Playwright, 6 browsers, JPEG (quality 90) | 4.42 s (1.4x slower) | 27.87 s (4.5x slower) |
| Playwright, 6 browsers, PNG | 13.89 s (4.4x slower) | not run |

- Without motion blur, parallel Playwright with lossy JPEG screenshots comes close. Every Playwright frame is still encoded as an image by Chromium and decoded again by ffmpeg; seek2mp4 keeps frames on the GPU and sends only packed YUV to ffmpeg.
- With motion blur the gap widens to 4.5x, because each output frame needs 8 screenshots.
- All runs produced 360 frames. Without motion blur the outputs match at a PSNR of 47 dB (the remaining difference is color conversion). With 8 subframes the PSNR is 30.9 dB on average (minimum 25.7 dB), mostly on fast-moving edges: JPEG artifacts, and `tmix` averages in YUV while seek2mp4 accumulates subframes in RGBA before converting.
- A simple sequential Playwright script (one page) was 4.3x (JPEG) to 15x (PNG) slower than seek2mp4 on 3 s of 1080x1920 @ 60 fps.

## Running the tests

```powershell
npm test
```

Needs a hardware GPU and ffmpeg with `libx264`; the NVENC test is skipped when ffmpeg has no `h264_nvenc`. Takes one to two minutes.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
