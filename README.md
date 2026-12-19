# seek2mp4

Turn any HTML page into a deterministic H.264 MP4. Your page defines `window.seek(t)`, a pure function of time `t` in seconds, and seek2mp4 renders it frame by frame: on the GPU on Windows, on the CPU everywhere else (Linux, macOS, containers, Colab).

- **Fast:** on Windows with NVIDIA, frames stay on the GPU, from Chromium's texture to NVIDIA's hardware encoder and straight into the MP4. On an RTX 3060 Laptop with a warm renderer, a 24 s 1080x1920 DOM motion page renders in 1.8 s, a heavy 15 s 1080p60 DOM/SVG page (`motion-dom`) in 3.5 s (with automatic transform compositing on by default), and a heavy 15 s 1080p60 canvas reel (9,000 particles, 3D mesh) in 5.4 s (2.2 s with `--graphite`). Against 6 parallel Playwright browsers taking screenshots into ffmpeg, it is 4x faster without blur and 12x faster with 8-subframe blur, both cold ([benchmarks](docs/benchmarks.md#compared-with-playwright-screenshots--ffmpeg)).
- **Deterministic:** light DOM, WebGL and `<video>` pages give byte-identical MP4s across runs and worker counts (the CPU backend too, on the same machine: its default segment length depends only on duration and subframes, see [CPU backend](docs/cpu-backend.md)); heavy DOM/SVG, CSS-filter and GPU-canvas pages can differ by ~1 grey level at anti-aliased edges between worker counts (PSNR ≥ 50 dB, invisible; see [pages](docs/pages.md)).
- **Motion blur:** real subframe blur, or hardware optical-flow blur from one capture per frame (`--nvof`).
- **More than a file:** live fragmented MP4 streaming, audio pass-through from the page's video, and a warm renderer for many renders in a row.

## Where it runs

| Machine | Backend (picked automatically) | Speed |
| --- | --- | --- |
| Windows 10/11, NVIDIA RTX 20 series or newer | GPU: D3D11 → Direct NVENC, frames never leave the GPU | Fastest: 4x Playwright without blur, 12x with 8-subframe blur |
| Windows 10/11, Intel or AMD GPU | GPU capture, encode through ffmpeg (QSV / AMF) | Several times slower than NVIDIA |
| Linux, macOS, containers, CI, Colab (CPU runtime) | [Portable CPU backend](docs/cpu-backend.md): software compositor → WASM SIMD → ffmpeg libx264 | 1.5–2.4x faster than Playwright on the same machine |
| Linux with an NVIDIA GPU that ffmpeg can reach (Colab T4/L4) | CPU capture, `h264_nvenc` through ffmpeg, WebGL on the GPU | Colab T4: 2.2x Playwright on a DOM page, 14x on a WebGL page ([measured](docs/cpu-backend.md#colab-what-to-expect)) |

Same commands and output format everywhere. The CPU backend needs ffmpeg and cannot do `--nvof`, `--atlas` or live streaming (`-o -`); use `--subframes N` for motion blur and render to a file.

## Install with your AI agent

Paste this into Claude Code, Codex, Cursor or any coding agent on the machine that will render (Windows, Linux, macOS or a cloud VM):

```text
Install seek2mp4 for me: run `npx -y seek2mp4 setup --json`, explain each check to me,
and before running any fix it lists, tell me what it changes and what I give up. Then read
the output of `npx -y seek2mp4 skill` (the usage guide; it writes nothing). To keep the guide for
next time, ask me first, then run `npx -y seek2mp4 skill --install`, which lists the files it
writes (--dir <folder> picks another agent's skills folder). If Node.js 22.12+ is missing, ask me
before installing it. In PowerShell, use npx.cmd if running scripts is disabled.
```

`setup` downloads the Electron runtime, checks the machine and renders a self-test. Changes to the machine are only suggested, each with its trade-off. `render` will not start until setup has passed. On Linux and macOS, `setup` reports the CPU backend as a warning, which is expected, and if Chromium's system libraries are missing it prints the exact `apt-get` command. Details: [installation](docs/installation.md).

## Quick start by hand

Needs Node.js `>= 22.12`. ffmpeg is needed everywhere except Windows with an NVIDIA GPU.

Windows (PowerShell):

```powershell
winget install --id OpenJS.NodeJS.LTS -e   # if Node.js is missing or older than 22.12
npx -y seek2mp4 setup
```

Linux (Debian/Ubuntu; on Ubuntu 24.04 use `libgtk-3-0t64 libasound2t64`):

```bash
sudo apt-get install -y ffmpeg libnss3 libgtk-3-0 libgbm1 libasound2 libxkbcommon0 libdrm2
npx -y seek2mp4 setup
```

Google Colab (a notebook cell, about 30-60 s; the runtime has Node.js 22 and ffmpeg, but images from December 17, 2026 on lack Chromium's GTK libraries; ignore the `debconf` warnings):

```bash
!apt-get install -y -qq libnss3 libgtk-3-0t64 libgbm1 libasound2t64 libxkbcommon0 libdrm2 > /dev/null
!npx -y seek2mp4 setup
```

Linux, macOS and Colab need seek2mp4 0.2.0 or newer; 0.1.x installs on Windows only (`EBADPLATFORM`).

Save this as `page.html`:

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

Render 3 s of 1080x1920 at 60 fps with 8x motion blur:

```bash
npx -y seek2mp4 render page.html -o out.mp4 --width 1080 --height 1920 --fps 60 --duration 3 --subframes 8
```

> **Tip for fast repeated renders / AI agents:** `npx` adds ~0.6 s (+524–619 ms) of launcher overhead on every invocation. Install once (`npm install -g seek2mp4` or `npm install seek2mp4` in your project) and call `seek2mp4` or `./node_modules/.bin/seek2mp4` (`.\node_modules\.bin\seek2mp4` in PowerShell) directly, or pass `--daemon` when rendering multiple clips.

From Node.js, after `npm install seek2mp4` in your project:

```js
import { render } from 'seek2mp4';
await render({ entry: 'page.html', output: 'out.mp4', width: 1080, height: 1920, fps: 60, duration: 3, subframes: 8 });
```

Benchmark your machine with `npx -y seek2mp4 bench`. In PowerShell, type `npx.cmd` if running scripts is disabled.

## The page contract, in short

- `window.seek(t)` is preferred for exact control and fastest parallel rendering: it draws the frame at `t` and depends **only on `t`**. It may return a `Promise`.
- Optional `window.ready` (a promise) is awaited before rendering, and so is `document.fonts.ready`.
- Pages without `window.seek` also work automatically: Remotion, HyperFrames, `<video>` elements, pure CSS/WAAPI animations, or ordinary `requestAnimationFrame` / `setTimeout` / `setInterval` / GSAP / Framer Motion / Three.js / Lottie / PixiJS / Anime.js pages (via virtual time).
- Player pages (a canvas with ▶ and export buttons around it) render as they are: `--element "#canvas"` keeps only the canvas, and a lone ▶/Play button is clicked at time 0.

More in [writing pages](docs/pages.md), including determinism, fonts and the `100vh` caveat.

## Common options

| Option | Default | What it does |
| --- | --- | --- |
| `--preset fast\|balanced\|quality` | `balanced` | Encoder speed and quality (on the CPU backend: x264 `superfast` / `veryfast` / `medium`) |
| `--element <selector>` | whole page | Render one element alone, such as a player's canvas, at its own size ([player pages](docs/pages.md#player-pages-without-a-seek-api)) |
| `--subframes N` / `--nvof` | off | Motion blur: N real subframes, or hardware optical flow (`--nvof`: NVIDIA on Windows only) |
| `--audio` | off | Copy the audio of the page's local video into the MP4 |
| `--qp N` | `11` | Quality and size. Higher means smaller files |
| `-o -` | — | Stream fragmented MP4 to stdout while rendering (NVIDIA on Windows only) |
| `--daemon` | off | Keep a warm renderer between CLI renders |
| `--no-composite-transforms` | compositing on | Disable automatic `will-change: transform` compositing for JS-animated DOM transforms |
| `--stats` | off | Print per-segment table, pool Gantt, idle ratios, and frame latency percentiles |

Default worker count scales automatically from physical CPU cores, dedicated GPU VRAM, and detected NVENC engines; on the CPU backend it is one per core, minus one core left for libx264 when it encodes without blur. All options, commands and environment variables are in [options](docs/options.md).

## Documentation

| | |
| --- | --- |
| [Installation](docs/installation.md) | Manual install, what `setup` checks, fixes, the agent skill, tests |
| [Writing pages](docs/pages.md) | Page contract, adapters, determinism, fonts and caching |
| [Options](docs/options.md) | Every option, CLI command and environment variable, and which to pick |
| [API](docs/api.md) | `render()`, `createRenderer()`, `renderStream()` |
| [Features](docs/features.md) | Motion blur, atlas, `--nvof`, audio, streaming, daemon, limitations |
| [CPU backend](docs/cpu-backend.md) | Linux, macOS, cloud and Colab: install, speed, differences from the GPU path |
| [Releasing](docs/releasing.md) | How versions reach npm: the release workflow and its checks |
| [Benchmarks](docs/benchmarks.md) | Current numbers, history, comparison with Playwright |
| [Architecture](docs/architecture.md) and [internals](docs/internals.md) | How the pipeline works |
| [Performance research](docs/PERFORMANCE-RESEARCH.md) | How every bottleneck was found and fixed (Vietnamese) |

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
