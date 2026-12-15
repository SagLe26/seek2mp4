# seek2mp4

Expose `window.seek(t)` as a pure function of time `t` (in seconds) on any HTML page, and `seek2mp4` renders it to a deterministic H.264 MP4.

## How it works

Each worker slot runs an offscreen Electron window whose D3D11 shared textures are opened zero-copy in-process by a native Direct3D 11 + HLSL Compute addon (`native/seek2mp4_gpu.node`, precompiled DXBC shaders, per-engine isolated `ID3D11Device`) for subframe or NVIDIA Hardware Optical Flow (`--nvof`) motion blur, seeded PCG3D dithering, and BT.709 TV-range NV12 packing — encoding directly in VRAM via NVIDIA NVENC (`nvEncodeAPI64.dll`) and streaming AVCC frames straight from C++ into the final `+faststart` `.mp4` (or live fragmented MP4 `renderStream()` / `-o -`) with zero `ffmpeg`, zero temp video files, and zero V8/TCP video copies. Non-NVIDIA GPUs, `--encoder x264`, or `SEEK2MP4_BACKEND=webgl` fall back cleanly to planar YUV420p / WebGL2 `acc.html` + `ffmpeg`.

## Install with your AI agent

Paste this into Claude Code, Codex, Cursor or any coding agent running on the Windows machine:

```text
Install seek2mp4 for me: run `npx -y github:TongDucThanhNam/seek2mp4 setup --json`, explain each check to me,
and before running any fix it lists, tell me what it changes and what I give up. Then run
`npx -y github:TongDucThanhNam/seek2mp4 skill` so you know how to use seek2mp4 next time.
```

- `setup` does everything that stays inside the seek2mp4 install on its own: it downloads Electron (about 160 MB, once), checks Node.js, the GPU (and that Electron renders on the NVIDIA GPU), NVENC/NVOF and ffmpeg, and renders a 1 s self-test.
- Anything that changes the machine is only listed, never run. Each fix comes with its command, what it changes, the trade-off and how to undo it. Examples: setting the Windows graphics preference of seek2mp4's own `electron.exe` to the NVIDIA GPU (`setup --apply gpu-preference`), or installing ffmpeg.
- `render` refuses to start (exit code 3, `Error [SETUP_REQUIRED]`) until setup has passed, and again after seek2mp4, Electron or the GPU changes.
- `skill` installs the seek2mp4 agent skill ([`skills/seek2mp4/SKILL.md`](skills/seek2mp4/SKILL.md)) through the [skills CLI](https://skills.sh) (`npx skills add`, Node.js `>= 22.20`). It asks which agents to install for and whether to install for the project or globally; an agent can pass the user's choice directly, for example `skill -a claude-code -g -y`. `skill --path` prints the skill folder for a manual copy.

Once seek2mp4 is on npm, the commands become `npx -y seek2mp4 setup` and `npx -y seek2mp4 skill`.

## Quick start (Windows)

You need Windows 10 or 11 with a hardware GPU and Node.js `>= 22.12`. ffmpeg is only needed without an NVIDIA GPU (or for `--encoder qsv|amf|x264`). seek2mp4 is not published to npm yet, so you build it from this repository. Every command in this README is a single line, so it pastes into PowerShell, cmd.exe or Git Bash alike.

### 1. Install Node.js, git and (optionally) ffmpeg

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
node dist/cli.js setup
```

Without git: download <https://github.com/TongDucThanhNam/seek2mp4/archive/refs/heads/main.zip>, extract it, `cd` into the extracted `seek2mp4-main` folder and run the last two commands.

`npm install` also builds `dist/` (the `prepare` script) but does not download Electron (Electron 45 has no install script). `setup` downloads the Electron runtime seek2mp4 renders with (about 160 MB, once), checks Node.js, the GPU and which adapter Electron renders on, NVENC/NVOF and ffmpeg, and renders a 1 s self-test. Run it while online. `render` does not start until setup has passed; run setup again after updating seek2mp4 or changing the GPU. Fixes that would change the machine are printed with their trade-off and never run on their own. Behind a proxy, set `HTTPS_PROXY` and `ELECTRON_GET_USE_PROXY=1` first; if github.com is blocked, set `ELECTRON_MIRROR` to a reachable Electron mirror.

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

`examples/` includes the default real-world self-benchmark (`examples/motion-reel/index.html`, a 15 s 1080p60 showcase page with embedded H.264 `<video>`, live timeline UI, and Google Fonts) plus two synthetic pages (`dom-motion.html`, `canvas.html`). Run `node dist/cli.js bench` (or `seek2mp4 bench` from an npm install) to benchmark your machine immediately. Elsewhere in this README, `seek2mp4 <command>` means `node dist/cli.js <command>` run from the seek2mp4 folder.

## Requirements

- **Node.js** `>= 22.12` (required by Electron 45)
- **OS & GPU**: **Windows with a D3D11 hardware GPU** only. Software WebGL renderers (SwiftShader, Microsoft Basic Render) are rejected.
- **ffmpeg (optional on NVIDIA GPUs; `setup` only warns when it is missing there)**: Direct NVENC renders — including `--audio` AAC/MP4 pass-through muxing — stream straight to `.mp4` / `fMP4` with zero `ffmpeg`. Install `ffmpeg` separately (never bundled) if you use `--encoder qsv|amf|x264`, non-NVIDIA GPUs, or `SEEK2MP4_MUX=ffmpeg`; pass `--ffmpeg <path>`, set `SEEK2MP4_FFMPEG`, or put `ffmpeg` on `PATH`.
- **Hardware encoders (optional)**: `encoder: 'auto'` prioritizes NVIDIA Direct NVENC (`nvenc`) → Intel QuickSync (`h264_qsv`) → AMD AMF (`h264_amf`) → CPU `libx264`.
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

1. Define a global `window.seek(t)` function where `t` is the timestamp in seconds (`0 <= t < duration`). When `window.seek` is not defined (in default `--seek auto` mode), `seek2mp4` automatically adapts Remotion (`window.remotion_setFrame`), Hyperframes (`window.__hf.seek` / `window.seekTo`), or pages with HTML5 `<video>` elements (accelerated by an in-renderer ISO-BMFF demuxer + WebCodecs GPU sequential `VideoDecoder`) and CSS Web Animations (WAAPI). Pages with none of these fail fast after a 3 s grace period.
2. `window.seek(t)` must be a pure function of `t` (calling it with any timestamp must produce the same visual output regardless of call order, because segments render in parallel across workers).
3. `window.seek(t)` may be synchronous or return a `Promise` (awaited before the frame marker is committed).
4. Optional `window.ready`: if present and thenable, `seek2mp4` awaits it before rendering begins. Use it when the page loads assets or defines `window.seek` asynchronously. `document.fonts.ready` is always awaited.
5. No specific DOM element IDs are required. `seek2mp4` sizes the offscreen viewport to `width x (height + 1)` at DPR 1 and constrains `html` to `width x height` with `overflow: hidden`.

## Options

| API Option | CLI Flag | Default | Description |
| --- | --- | --- | --- |
| `entry` | `<entry>` | *(required)* | Local HTML file path or `http(s)://` URL |
| `output` | `-o, --output` | *(required)* | Output `.mp4` path, or `-` (CLI) to stream live `fMP4` bytes to `stdout` |
| `format` | `--format` | `'mp4'` | `'mp4'` (`+faststart` MP4) or `'fmp4'` (fragmented ISO-BMFF MP4) |
| `chunkFrames` | `--chunk-frames` | `15` (`renderStream`) | CMAF live `fMP4` sub-segment chunk size in frames (`0` = per-segment) |
| — | `--daemon` | off | Route CLI render through the persistent auto-idle warm background daemon |
| `width` | `--width` | *(required)* | Frame width in pixels (even integer) |
| `height` | `--height` | *(required)* | Frame height in pixels (even integer) |
| `fps` | `--fps` | *(required)* | Frames per second (`> 0`) |
| `duration` | `--duration` | *(required)* | Duration in seconds (`> 0`) |
| `subframes` | `--subframes` | `1` | Motion-blur subframes per frame (`1..16`) |
| `shutter` | `--shutter` | `0.5` | Shutter angle fraction (`0..1`) |
| `blurMode` | `--blur-mode` / `--nvof` | `'subframe'` | `'subframe'` or `'optical-flow'` (`--nvof`: NVIDIA Hardware Optical Flow motion blur) |
| `workers` | `--workers` | auto (scales to all NVENC engines) | Parallel Electron workers (uses all detected hardware NVENC engines by default) |
| `segmentSeconds` | `--segment-seconds` | `2` | Canonical segment length in seconds, or `'auto'`: splits frames evenly across workers (differing by at most 1 frame) for MP4 files; live streams keep 2 s |
| `seek` | `--seek` | `'auto'` | `'auto'`, `'custom'`, `'media'`, `'remotion'`, or `'hyperframes'` |
| `atlas` | `--atlas` | off | Subframe Atlas (`subframes >= 2`) or Temporal Frame Atlas (`subframes = 1` / `--nvof`): paint 4–8 frames/subframes per Chromium paint (local files only) |
| `encoder` | `--encoder` | `'auto'` | `'auto'` (NVENC → QSV → AMF → x264), `'nvenc'`, `'qsv'` (Intel QuickSync), `'amf'` (AMD AMF), or `'x264'` |
| `preset` | `--preset` | `'balanced'` | Hardware preset: `'fast'` (NVENC P1 + `NV_OF_PERF_LEVEL_FAST` / QSV `veryfast` / AMF `speed`), `'balanced'` (P2 HQ+AQ / `medium` / `balanced`), or `'quality'` (P6 HQ+AQ / `veryslow` / `quality`) |
| `audio` | `--audio` | `'none'` | `'none'`, `'auto'` (pass-through mux local `<video>`/`<audio>` MP4 track without FFmpeg), or explicit `.mp4`/`.m4a` path (bare `--audio` = `auto`) |
| `qp` | `--qp` | `11` (NVENC) / `14` (QSV, AMF) | Constant QP / quality for `nvenc`, `qsv` (`-global_quality`), and `amf` (`-qp_i/-qp_p`). On NVENC, QP ≤ 12 encodes faster than QP 13–14 (see [docs/PERFORMANCE-RESEARCH.md](docs/PERFORMANCE-RESEARCH.md), round 15) |
| `crf` | `--crf` | `16` | `libx264` CRF (encoded with fixed `-threads 2`) |
| `ffmpegPath` | `--ffmpeg` | `SEEK2MP4_FFMPEG` / `PATH` | Path to `ffmpeg` executable |
| — | `--stats` | off | Print per-segment timings after rendering |
| `onProgress` | — | — | Callback `(completedFrames, totalFrames) => void` |
| `signal` | — | — | `AbortSignal` to cancel a render |

## Determinism

Output MP4s are partitioned into canonical fixed-length segments starting from frame 0, independent of `workers`. Chromium rasterization flags (`--force-color-profile=srgb`, `--disable-lcd-text`, `--run-all-compositor-stages-before-draw`, `--disable-new-content-rendering-timeout`, `--disable-partial-raster`, `--disable-checker-imaging`), static seeded dithering (`DITHER_SEED = 1701`), and fixed encoder threading (`-threads 2` for `libx264`) give byte-identical MP4 output across runs and across different `workers` counts. This holds on one machine with the same GPU, driver, Electron and `ffmpeg` build; a different GPU driver or encoder build can produce different bytes. It also depends on the page: `Date.now()`, unseeded `Math.random()`, wall-clock CSS animations and assets that load after `window.ready` break it.

## Caching between renders

Chromium's HTTP, script code and GPU shader caches persist between renders in `%LOCALAPPDATA%\seek2mp4\chromium-cache`, so web fonts and other remote assets are not downloaded again and shaders are not recompiled. Each render still starts with a fresh browser profile: cookies, storage and service workers do not carry over. Remote assets follow normal HTTP caching rules, as in a browser. Set `SEEK2MP4_CACHE_DIR` to another folder to move the cache, or `SEEK2MP4_CACHE_DIR=off` to disable it. Deleting the folder is safe when no render is running.

Fonts loaded from Google Fonts can make renders differ. For the same CSS URL, Google sometimes returns a different font file: in about 1 in 20 renders of `examples/motion-reel` that downloaded the fonts, one worker got a different Archivo file, which moved a few glyphs by 1/64 px and changed the output hash. With the cache, the CSS is reused for 24 hours (and for up to 7 more days while it is revalidated), so repeated renders on one machine match, but the first render after it expires can differ. For byte-identical output on every machine, serve fonts as files next to the page.

## Atlas mode

With motion blur, most of the time goes into Chromium's fixed cost per paint: one paint per subframe. `--atlas` loads up to 8 copies of the page into one window, laid out as a grid, and shows a different subframe of the same frame in each copy, so one paint carries up to 8 subframes. With `--subframes 1` or `--nvof`, `--atlas` runs in **Temporal Frame Atlas** mode, packing 4–8 consecutive output frames into a single paint. Both atlas modes require a local file entry (the grid page must be able to script every copy).

On a laptop RTX 3060, 3 alternating runs each:

| Workload (8 subframes, 60 fps) | Normal | `--atlas` |
| --- | --- | --- |
| `examples/dom-motion.html` 1080x1920, 2 s, 1 worker | 2.41–2.85 s | 1.44–1.58 s |
| `examples/dom-motion.html` 1080x1920, 8 s | 4.08–4.94 s (4 workers) | 2.58–3.21 s (2 workers) |
| `examples/canvas.html` 1920x1080, 4 s, 2 workers | 3.08–3.57 s | 1.61–1.78 s |

Trade-offs:

- **Output differs slightly.** GPU raster tiles start at other offsets inside the grid, so gradients can come out one level apart: the dom-motion render matches the normal render at about 54 dB PSNR on every frame. Atlas output is repeatable and does not depend on `--workers`. Pages without gradients render byte-identical to normal mode.
- **Pages that decode video get slower.** Every copy decodes its own video: `examples/motion-reel` with 8 subframes took 6.4 s instead of 3.8 s.
- Each copy of the page loads separately, which adds ~0.15 s of startup, and every copy runs the page's scripts.
- With 2 or more workers the GPU is the limit (98–99% busy, against a saturated CPU in normal mode), so more workers stop helping sooner than in normal mode.

## Hardware NVOF motion blur (`--nvof`)

On NVIDIA Turing+ (RTX 20/30/40/50) GPUs with `nvofapi64.dll`, `--nvof` (or `--blur-mode optical-flow` / `blurMode: 'optical-flow'`) synthesizes directional motion blur from **1 Chromium capture per frame** (+1 lookahead frame per segment) using NVIDIA's dedicated Optical Flow Accelerator (OFA) and precompiled HLSL compute shaders:

```bash
seek2mp4 render page.html -o out.mp4 --width 1920 --height 1080 --fps 60 --duration 10 --nvof --shutter 0.5
```

- **Works everywhere:** unlike `--atlas`, `--nvof` supports `http(s)://` URLs and HTML5 `<video>` pages (such as `examples/motion-reel`) without multiplying page copies or video decoders.
- **Deterministic:** NVOF resets cleanly at canonical segment boundaries with `disableTemporalHints = 1`, producing byte-identical MP4s across `--workers 1` and `--workers N`.
- **OFA speed level follows `--preset` (Core v4.1):** `--preset fast` runs the Optical Flow Accelerator at `NV_OF_PERF_LEVEL_FAST`; `balanced` and `quality` keep `NV_OF_PERF_LEVEL_MEDIUM`. `SEEK2MP4_NVOF_PERF=slow|medium|fast` always overrides the preset. On `dom-motion` 6 s (1080x1920@60) FAST vs MEDIUM costs ~0.35 dB against real 8-subframe blur (46.72 vs 47.08 dB with the same encoder settings) while cutting OFA load from ~73% to ~55–64%.
- **Adaptive blur shader (Core v4.1):** each compute thread blurs one 2x2 pixel block (always inside one 4x4 flow cell), shares one flow fetch per tap across the block and runs `clamp(ceil(1.5 x blur px), 4, 16)` taps in a `[loop]` instead of a fixed unrolled 16. DXBC (`fxc /O3`): 20 → 14 temp registers, 957 → 239 instruction slots, 144 → 14 texture instructions. GPU time at 1080x1920 with 5 px motion: ~410–545 µs → ~104–108 µs (27 px blur, 16 taps: ~415 → ~286 µs). Against real `sub=8` blur the output moves by only −0.02 dB (47.06 vs 47.08 dB; 58.5 dB vs the previous shader).
- **Direct `<video>` composite into the OFA ring (Core v4.2):** on single-cell `--nvof` renders of native-NVDEC `<video>` pages, the NVOF input ring is created with `D3D11_BIND_UNORDERED_ACCESS` and the DOM + `NV12` composite shader writes straight into the ring slot, removing one 8.3 MB (1080p BGRA) intermediate texture and copy per frame. If the driver refuses to register a UAV-capable texture, seek2mp4 falls back to the old path automatically; `SEEK2MP4_NVOF_DIRECT_COMP=0` forces it. Output is bit-identical either way.
- **No process-global lock around `nvOFExecute` (Core v4.2) & lock-free OFA/NVENC hot path (Core v4.3):** engines in a shared host submit OFA work without the process-global `nvofMtx` (`SEEK2MP4_NVOF_LOCK=1` restores it) and rely on D3D11 `SetMultithreadProtected(TRUE)` instead of holding per-engine `devMtx` across `nvOFExecute` vs `nvEncMap/Encode/Unmap` (`SEEK2MP4_DEV_LOCK=1` restores it; init/reconfigure/destroy still hold `devMtx`). Eliminating `devMtx` stalls (up to 1.5 ms on 8-cell atlas bursts) improved median wall time on `dom-motion 8 s --nvof --atlas w=2` from 819 → 776 ms (−5.3%) and `motion-reel 15 s --nvof w=2` from 1,600 → 1,574 ms (−1.6%) across 6x stress runs with 100% SHA-256 parity vs `w=1`.
- **Demand-driven `requestAnimationFrame` & 720 Hz paint cadence (Core v4.3):** `electron/preload.cjs` only schedules `requestAnimationFrame` when `inFlight < effectiveInFlight` and moves the stall watchdog to a 250 ms timer, eliminating idle Blink `BeginMainFrame` calls (Perfetto: `dom-motion sub=8` 1,400 → 960 = exact 1.00x; `dom-motion --nvof --atlas` 300 → 29 = −90.3%; `motion-reel` 367 → 209 = −43%). Combined with a 720 Hz (1.39 ms) non-atlas OSR cadence (`480 Hz` for atlas; override `SEEK2MP4_PAINT_RATE`), `dom-motion 2 s sub=8 w=1` dropped from 1,500–1,540 ms → **1,371–1,408 ms (−8.6%)** with −22% lower GPU+Browser CPU.
- **Multi-NVENC auto-scaling:** `getGpuCapabilities()` detects physical NVIDIA GPUs via `nvml.dll` and reports total hardware NVENC engines (e.g. 2 on RTX 4080/4090/5070 Ti/5080, 3 on RTX 5090/L40/RTX 6000 Ada; override with `SEEK2MP4_NVENC_ENGINES=<n>`). Each native engine encodes on its own dedicated C++ background NVENC thread, and default worker counts automatically scale to saturate all detected NVENC engines.

## TRUE Direct HTML → MP4 pipeline (Core v4: zero-CPU-wait GPU-to-GPU sync, native NVDEC, sub-100ms CMAF & CLI daemon)

- **Zero-Copy Direct-to-File Streaming (`direct-stream`, default on Direct NVENC):** eliminates `ffmpeg.exe`, temp `.h264` files, V8 video buffer copies, and TCP video loopback — supporting **unlimited video duration** with **1.0x disk writes**:
  - Worker 0's `nvThread` writes converted 4-byte AVCC frames into double-buffered 512 KB slabs flushed asynchronously by a dedicated `nvIoThread` (`CreateFileW`/`WriteFile` at `[reserveBytes ..)` — zero SSD I/O bubbles on NVENC).
  - Tail workers stream AVCC directly into `SEC_RESERVE` Windows Named Shared Memory (`Local\seek2mp4-shm-...`, **zero `memcpy` at segment finish**, spilling seamlessly to `.avcc` files only past `SEEK2MP4_MUX_RAM_MB=512`), returning only ~750 bytes of JSON metadata.
  - At finalize, native `appendShmToFile()` + `patchFaststartHeader()` finishes `+faststart` MP4 in **1–2 ms (`w=1`)** or **10–15 ms (`w=2`, 45 MB)** — up to **143x faster than `ffmpeg` muxing** and byte-identical across `--workers 1` and `--workers N`.
- **Zero-FFmpeg Native Audio Pass-Through Muxing (`--audio` / `audio: 'auto' | '<path>'`):** extracts and trims the AAC/`mp4a` (`soun`) track directly from a local `<video>`/`<audio>` MP4 (or explicit `.mp4`/`.m4a` file) in **<3 ms** without spawning `ffmpeg`, preserves AAC priming delay via `edts/elst` for frame-exact audio duration, appends raw audio samples straight to `mdat`, and writes both `vide` and `soun` tracks into the `+faststart` `moov` header (**2–3 ms total mux**, 100% byte-identical across `--workers 1` and `--workers N`).
- **Symmetric Warm Compositor Reset:** every segment (including `segSeq === 0`) pre-seeks `window.seek(t0)` before toggling `display: none → prev`, keeping `cold w=1`, `cold w=N`, repeated warm `createRenderer().render()`, and warm `renderStream()` runs 100% byte-identical even on pages with CSS 2D→3D transform layer promotion.
- **Multi-Vendor Hardware Encoders & Multi-NVENC Verification:** `--encoder auto` probes NVIDIA NVENC → Intel QuickSync (`h264_qsv`) → AMD AMF (`h264_amf`) → `libx264` (`seek2mp4 setup` reports all four). On multi-NVENC GPUs (e.g. RTX 4080/4090/5070 Ti/5080/5090), benchmark multi-engine scaling directly with `node scripts/bench.mjs --preset fast --warm 3 --segment-seconds auto`.
- **Sub-100ms CMAF Live Fragmented MP4 Streaming (`renderStream()`, `renderer.renderStream()`, `--format fmp4`, `-o -`):** streams valid ISO-BMFF CMAF `fMP4` fragments (`ftyp+moov` then `moof+mdat` every `chunkFrames` frames, default `15`, directly from `nvThread` while the segment is still rendering) with zero `Buffer.concat` copies, zero temp disk writes, and **65–86 ms warm TTFB** at **600+ fps (`10x` realtime)**:

```ts
import { renderStream } from 'seek2mp4';

const { stream, done } = renderStream({
  entry: './examples/motion-reel/index.html',
  width: 1920,
  height: 1080,
  fps: 60,
  duration: 15,
  preset: 'fast',
  chunkFrames: 15 // ~86 ms warm TTFB (use 8 for ~65 ms TTFB)
});
stream.pipe(httpResponse);
const result = await done;
```

```powershell
# Stream live CMAF fMP4 straight to stdout (stats go to stderr)
seek2mp4 render page.html -o - --width 1920 --height 1080 --fps 60 --duration 10 --preset fast --chunk-frames 15 | ffmpeg -i pipe:0 -c copy out.mp4
```

- **Native D3D11 Hardware Video Decode (`IMFSourceReader` DXVA/NVDEC) + Fused Compute Composite:** on eligible local `<video>` pages (such as `examples/motion-reel/index.html`), decodes H.264/HEVC directly into VRAM `NV12` on the engine's `ID3D11Device` and composites rounded corners + DOM in one fused HLSL compute pass (`csCompositeVideoNv12`) straight into NVENC — skipping WebCodecs, Canvas2D, and Chromium video compositing (`51.76 dB` 1:1 1080p PSNR vs WebCodecs, cuts `motion-reel` `seek avg` from `0.66 ms` to **`0.20 ms`**, disable via `SEEK2MP4_NATIVE_VIDEO=0`).
- **Zero-CPU-Wait GPU-to-GPU Sync (Core v4), Batched Temporal Atlas NVOF & Adaptive Paint Rate:** removes per-frame `nvReadyQuery` / `ofDoneQuery` CPU spin-waits and synchronous `syncNvofFlowOutput` `Map(D3D11_MAP_READ)` PCIe stalls (`~632 µs` each) by relying on WDDM hardware GPU-to-GPU dependency tracking (`ctx->Flush()` + GPU-only `CopySubresourceRegion` barrier, D3D11.4 `ID3D11Fence` on blocking drains), batches Temporal Atlas NVOF copies into a dynamic `4..16`-slot frame ring (cutting `dom-motion 8s --nvof --atlas w=1` from `2.15 s` → **`1.52 s`**, `+41%`, and `4s` non-atlas `--nvof w=2` from `0.71 s` → **`0.48 s`**, `+48%`, 100% SHA-256 bit-identical), and uses an adaptive OSR paint rate (`480 Hz` for atlas / shared multi-worker hosts, `960 Hz` for single non-atlas workers, `30 Hz` after 2 s idle) to cut Chromium `gpu-process` `DidNotProduceFrame` CPU overhead by 15–24%.
- **Core v4.2 hot-path trims (all byte-identical to v4.1):** live CMAF fMP4 writes each segment's NALs into **one** `SEC_RESERVE` Named SHM and announces chunks as `(offset, bytes)` slices (`readShmBuffer(name, bytes, offset)` aligns the view to the 64 KB allocation granularity), instead of one `CreateFileMappingW` + `memcpy` per chunk and one release IPC per chunk — `fmp4-stream` mux on `motion-reel` 15 s `--chunk-frames 8` drops from 49 ms to 38 ms (`SEEK2MP4_CMAF_SEGMENT_SHM=0` restores per-chunk SHM). Native `<video>` seeks after a keyframe rewind copy only the final decoded `NV12` frame into the composite texture instead of every skipped GOP frame, and Annex-B start-code scanning on `nvThread` uses CRT `memchr`.
- **Warm Persistent Renderer (`createRenderer()`) & CLI Auto-Idle Daemon (`--daemon`):** keeps Electron, D3D11, NVENC/NVOF/NVDEC, and the loaded page warm across multiple renders — programmatically via `createRenderer()` or right from the CLI (`seek2mp4 render ... --daemon`, `seek2mp4 daemon start|status|stop`):

```powershell
# Render 15s 1080p60 motion-reel in ~1.46s (>10x realtime) straight from CLI via auto-idle daemon
seek2mp4 render examples/motion-reel/index.html -o out.mp4 --width 1920 --height 1080 --fps 60 --duration 15 --workers 2 --preset fast --daemon
seek2mp4 daemon status
seek2mp4 daemon stop
```

```ts
import { createRenderer } from 'seek2mp4';

const renderer = await createRenderer({
  entry: './examples/dom-motion.html',
  width: 1080,
  height: 1920,
  fps: 60,
  blurMode: 'optical-flow',
  workers: 1
});
try {
  await renderer.render({ output: 'clip1.mp4', duration: 2 });
  const { stream, done } = renderer.renderStream({ duration: 2, chunkFrames: 15 });
  stream.resume();
  await done;
} finally {
  await renderer.close();
}
```

- **Temporal Frame Atlas (`--atlas` with `subframes=1` or `--nvof`):** packs 4–8 consecutive output frames into a single Chromium paint for local DOM/CSS/Canvas pages, cutting Chromium paint, IPC, and marker-readback overhead by up to 8x.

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

How these numbers were reached (every bottleneck, the probe that exposed it, the fix, refuted hypotheses and the current silicon/software ceilings) is documented in [docs/PERFORMANCE-RESEARCH.md](docs/PERFORMANCE-RESEARCH.md) (Vietnamese).

### Self-benchmark (default workload)

Run the built-in real-world benchmark with `seek2mp4 bench` (or `npm run bench` from a source checkout). It renders `examples/motion-reel/index.html` (15 s of `1920x1080 @ 60 fps` = 900 frames combining an embedded H.264 `<video>`, synced scene-timeline DOM animations, and web fonts — rendered directly with zero changes to the page):

```powershell
npm run bench
```

Pass options after `--` to test different worker counts, motion blur, or save the output MP4:

```powershell
npm run bench -- --workers 4 --subframes 4 -o motion-reel-out.mp4
```

On a laptop RTX 3060 (with Native D3D11 + Direct NVENC), `npm run bench` (`--workers 2`) renders all 15 s (900 frames @ 1080p60) in **~2.5–2.6 s** (**~5.8x realtime**, cold, including Electron startup) at the default `balanced` preset (P2 HQ+AQ, QP 11; round 18, December 2026). With a warm renderer, `seek2mp4 bench --preset fast --warm 3 --segment-seconds auto` takes **~1.35 s / 11x realtime** per render. `seek avg` is ~0.5–0.7 ms/frame via WebCodecs hardware sequential decoding, with 0 rewinds and byte-identical SHA-256 across `--workers 1`, `2`, `3`, and `4`. Optional environment overrides: `SEEK2MP4_BACKEND=webgl` (WebGL2 fallback), `SEEK2MP4_NVENC=ffmpeg` (pipe YUV420p to ffmpeg), `SEEK2MP4_NVENC_PRESET=p1..p7`, `SEEK2MP4_NVENC_TUNING=hq|ll|ull`, `SEEK2MP4_NVOF_PERF=slow|medium|fast` (overrides the `--preset` OFA level), `SEEK2MP4_NVOF_LOCK=1` (global lock around `nvOFExecute`), `SEEK2MP4_NVOF_DIRECT_COMP=0` (keep the intermediate `<video>` composite texture), `SEEK2MP4_CMAF_SEGMENT_SHM=0` (one SHM per CMAF chunk), `SEEK2MP4_MUX=direct|memory|ffmpeg` (default `direct`), `SEEK2MP4_MUX_RAM_MB=512`, `SEEK2MP4_ASYNC_PAINT=0|1`, `SEEK2MP4_NATIVE_VIDEO=0|1`, `SEEK2MP4_NVENC_ENGINES=<n>`, `SEEK2MP4_MULTI_PROCESS=0|1`, `SEEK2MP4_CACHE_DIR=<dir>|off`, `SEEK2MP4_DAEMON_FILE=<path>`, `SEEK2MP4_SETUP_STATE=<path>` (where `setup` stores its result; default `.seek2mp4-setup.json` in the install folder), `SEEK2MP4_SKIP_SETUP_CHECK=1` (let `render` start without a passed setup).

Measured on a laptop NVIDIA GeForce RTX 3060 (1 NVENC engine, warm cache, Core v3 `direct-stream` + Zero-Stall Async Paint + Native D3D11 NVDEC unless noted):

| Workload | Mode | Wall time | Effective FPS | Realtime | Mux / TTFB |
| --- | --- | --- | --- | --- | --- |
| `motion-reel` 15 s (1920x1080@60, 900f) | Cold, `w=2`, `balanced` (`SEEK2MP4_MUX=ffmpeg`) | 3.17 s | 284 fps | 4.7x | 201–286 ms (`ffmpeg`) |
| `motion-reel` 15 s (1920x1080@60, 900f) | Cold, `w=2`, `--preset fast` (`direct-stream` + NVDEC) | **2.76 s** | **326 fps** | **5.4x** | **12 ms** (`direct-stream`) |
| `motion-reel` 15 s (1920x1080@60, 900f) | CLI `--daemon`, `w=2`, `--preset fast` | **1.46 s** | **616 fps** | **10.3x** | **11 ms** (`direct-stream`) |
| `motion-reel` 15 s (1920x1080@60, 900f) | Warm `createRenderer()`, `w=2`, `--preset fast` | **1.48–1.49 s** | **605–609 fps** | **10.1x** | **10–11 ms** (`direct-stream`) |
| `motion-reel` 15 s (1920x1080@60, 900f) | Warm `renderer.renderStream()`, `w=2`, `--chunk-frames 15` | **1.50 s** | **601 fps** | **10.0x** | **TTFB 86 ms** (`fmp4-stream`) |
| `motion-reel` 15 s (1920x1080@60, 900f) | Warm `renderer.renderStream()`, `w=2`, `--chunk-frames 8` | **1.49 s** | **604 fps** | **10.1x** | **TTFB 65 ms** (`fmp4-stream`) |
| `motion-reel` 15 s (1920x1080@60, 900f) | Warm `createRenderer()`, `w=2`, `--segment-seconds auto --preset fast` (v4.1) | **1.47 s** | **612 fps** | **10.2x** | **10–11 ms** (`direct-stream`) |
| `motion-reel` 15 s (1920x1080@60, 900f) | Warm `createRenderer()`, `w=2`, `--nvof --preset fast` (v4.1; v4: 1.83 s) | **1.57 s** | **573 fps** | **9.6x** | **12 ms** (`direct-stream`) |
| `motion-reel` 15 s (1920x1080@60, 900f) | Warm `createRenderer()`, `w=2`, `--nvof --segment-seconds auto --preset fast` (v4.1) | **1.49–1.50 s** | **600–604 fps** | **10.0x** | **12 ms** (`direct-stream`) |
| `motion-reel` 15 s (1920x1080@60, 900f) | Warm `renderer.renderStream()`, `w=2`, `--chunk-frames 8 --preset fast` (v4.2 segment-SHM slices; v4.1 same run: mux 49 ms) | **1.50 s** | **600 fps** | **10.0x** | **TTFB 68 ms, mux 38 ms** (`fmp4-stream`) |
| `motion-reel` 15 s (1920x1080@60, 900f) | Warm `createRenderer()`, `w=2`, `--nvof --preset fast` (v4.2 direct OFA-ring composite; v4.1 same run: 1.61 s) | **1.58 s** | **570 fps** | **9.5x** | **12 ms** (`direct-stream`) |
| `motion-reel` 15 s (1920x1080@60, 900f) | Warm `createRenderer()`, `w=2`, `--nvof --segment-seconds auto --preset fast` (v4.2; v4.1 same run: 1.53 s) | **1.51 s** | **596 fps** | **9.9x** | **12 ms** (`direct-stream`) |
| `dom-motion` 2 s (1080x1920@60, 120f) | Cold, `w=1`, `sub=8` (baseline blur) | 2.28 s | 53 fps | 0.9x | 5 ms |
| `dom-motion` 2 s (1080x1920@60, 120f) | Warm `createRenderer()`, `w=1`, `sub=8 --preset fast` | **1.42–1.45 s** | **83–85 fps** | **1.4x** | **1 ms** (`direct-stream`) |
| `dom-motion` 8 s (1080x1920@60, 480f) | Cold, `w=4`, `sub=8` (baseline blur) | 4.29 s | 112 fps | 1.9x | 4 ms |
| `dom-motion` 6 s (1080x1920@60, 360f) | Warm `createRenderer()`, `w=2`, `--nvof --segment-seconds 3 --preset fast` (v4.1; v4: 0.64 s) | **0.53–0.54 s** | **667–679 fps** | **11.2x** | **2 ms** (`direct-stream`) |
| `dom-motion` 8 s (1080x1920@60, 480f) | Warm `createRenderer()`, `w=2`, `--nvof --preset fast` (v4.1; v4: 0.87 s) | **0.72 s** | **667 fps** | **11.1x** | **2 ms** (`direct-stream`) |
| `dom-motion` 8 s (1080x1920@60, 480f) | Warm `createRenderer()`, `w=2`, `--nvof --atlas --preset fast` (v4.1; v4: 0.96 s) | **0.78 s** | **615 fps** | **10.3x** | **2 ms** (`direct-stream`) |
| `dom-motion` 8 s (1080x1920@60, 480f) | Warm `createRenderer()`, `w=2`, `sub=1 --atlas --preset fast` | **0.74 s** | **646 fps** | **10.8x** | **2 ms** (`direct-stream`) |

### Reference GPU numbers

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

With the defaults the same render took 25.1 s. `--workers 8 --segment-seconds 1` took 18.0 s: 1.33x realtime with 8x motion blur, about 640 subframes captured per second. Past the GPU's limit, renders slow down or stall (12 workers on a laptop RTX 3060 took 72-129 s for the same video), so raise `--workers` step by step. Output bytes do not depend on `--workers`, but they do depend on `--segment-seconds`. `--segment-seconds auto` gives every worker exactly one segment, which skips the per-segment compositor reset and NVENC reconfigure (`motion-reel` 15 s `--nvof w=2`: 1.57 → 1.50 s; without `--nvof` the NVENC-bound run only moves 1.49 → 1.47 s). Because the segment length then comes from the worker count, `auto` output is deterministic for a given `--workers` value and identical to the matching explicit `--segment-seconds`, but not identical across different worker counts.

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
