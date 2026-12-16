# Options and environment variables

[← Docs index](README.md)

## Render options

The same options work from the CLI (`seek2mp4 render <entry> ...`) and from the API (`render({...})`). `seek2mp4 --help` prints the CLI list.

| API option | CLI flag | Default | Description |
| --- | --- | --- | --- |
| `entry` | `<entry>` | *(required)* | Local HTML file path or `http(s)://` URL |
| `output` | `-o, --output` | *(required)* | Output `.mp4` path, or `-` (CLI) to stream live fMP4 to stdout |
| `width` | `--width` | *(required)* | Frame width in pixels (even integer) |
| `height` | `--height` | *(required)* | Frame height in pixels (even integer) |
| `fps` | `--fps` | *(required)* | Frames per second (`> 0`) |
| `duration` | `--duration` | *(required)* | Duration in seconds (`> 0`) |
| `format` | `--format` | `'mp4'` | `'mp4'` (`+faststart`) or `'fmp4'` (fragmented MP4) |
| `chunkFrames` | `--chunk-frames` | `15` (streams) | CMAF chunk size in frames for live fMP4 (`0` = one chunk per segment) |
| — | `--daemon` | off | Render through the warm background daemon ([features](features.md#warm-renderer-and-daemon)) |
| `subframes` | `--subframes` | `1` | Motion-blur subframes per frame (`1..16`) |
| `shutter` | `--shutter` | `0.5` | Shutter angle fraction (`0..1`) |
| `blurMode` | `--blur-mode` / `--nvof` | `'subframe'` | `'subframe'` or `'optical-flow'` (NVIDIA hardware optical flow) |
| `atlas` | `--atlas` | off | Paint several subframes or frames per Chromium paint (local files only; use only on very light pages — 2–2.8x slower on heavy DOM/CSS pages) |
| `graphite` | `--graphite` | off | Experimental: rasterize with Chromium's Skia Graphite. Faster on heavy canvas 2D and CSS effects, 8–16% slower on heavy DOM/SVG; output is not byte-repeatable on heavy pages |
| `compositeTransforms` | `--composite-transforms` | off | Automatically add `will-change: transform` to JS-animated elements (inline `style.transform !== 'none'`). Much faster on heavy DOM/CSS pages, but pixels differ (~35–45 dB RGB24 / ~39–42 dB YUV vs default) because moving layers are sampled bilinearly from cached GPU tiles instead of re-rastered every frame. Skips >2x scale-up, `perspective`/`preserve-3d`, and bounds total layer area to protect VRAM |
| `workers` | `--workers` | auto | Parallel workers. The default scales with CPU cores (`cores / 2`, at most 4) and with the number of NVENC engines |
| `segmentSeconds` | `--segment-seconds` | `2` | Segment length in seconds, or `'auto'`: split MP4 file renders evenly across workers (frame counts differ by at most 1); live streams keep 2 s |
| `seek` | `--seek` | `'auto'` | `'auto'`, `'custom'`, `'media'`, `'remotion'`, `'hyperframes'` or `'virtual-time'` ([pages](pages.md#pages-without-windowseek)) |
| `allowStatic` | `--allow-static` | `false` | Render a static page even when no `window.seek`, rAF, timer, WAAPI, or `<video>` driver is detected |
| `remotion` | `--composition`, `--props` | — | Remotion bundles: `{ composition, props }`. `--props` takes JSON or a `.json` file ([pages](pages.md#remotion)) |
| `encoder` | `--encoder` | `'auto'` | `'auto'` (NVENC → QSV → AMF → x264), `'nvenc'`, `'qsv'`, `'amf'` or `'x264'` |
| `preset` | `--preset` | `'balanced'` | `'fast'` (NVENC P1, OFA fast / QSV `veryfast` / AMF `speed`), `'balanced'` (P2 + AQ / `medium` / `balanced`), `'quality'` (P6 + AQ / `veryslow` / `quality`) |
| `qp` | `--qp` | `11` (NVENC), `14` (QSV, AMF) | Constant QP. Lower values mean larger files and higher quality. On NVENC, QP ≤ 12 also encodes faster than QP 13–14 ([research, round 15](PERFORMANCE-RESEARCH.md#vòng-15--trần-nvenc-phụ-thuộc-qp-qp-mặc-định-14--11)) |
| `crf` | `--crf` | `16` | `libx264` CRF (fixed `-threads 2`) |
| `audio` | `--audio` | `'none'` | `'auto'` (AAC track of the page's local `<video>`/`<audio>` MP4), an explicit `.mp4`/`.m4a` path, or `'none'`. A bare `--audio` means `auto` |
| `ffmpegPath` | `--ffmpeg` | `SEEK2MP4_FFMPEG` / `PATH` | Path to `ffmpeg` |
| — | `--stats` | off | Print per-segment timings |
| `onProgress` | — | — | `(completedFrames, totalFrames) => void` |
| `signal` | — | — | `AbortSignal` to cancel a render |

### Choosing options

| Goal | Option | Trade-off (RTX 3060 Laptop) |
| --- | --- | --- |
| Fastest encode | `--preset fast` | About 5% faster than `balanced`; about −0.25 dB PSNR in flat areas (no AQ) |
| Smaller files | `--qp 18` … `--qp 22` | QP 22 is about 40% of the size of QP 11 (≈ 52 → 48.6 dB PSNR) |
| Motion blur, fast | `--nvof` | One capture per frame; blur from optical flow, about 47 dB against real 8-subframe blur |
| Motion blur, exact | `--subframes 8` (+ `--atlas`) | About 8x the paint work; `--atlas` wins back 1.5–2x on very light pages without `<video>`, but is 2–2.8x slower on heavy DOM/CSS pages |
| Heavy canvas 2D / CSS effects | `--graphite` | Canvas reel 5.8 → 2.3 s (2.5x), CSS effects 9–21% faster; **8–16% slower on heavy DOM/SVG** (`motion-dom`). Light DOM and WebGL stay byte-identical within Graphite, but heavy pages change run to run (worst frame 47 dB apart on canvas, not visible) and Graphite can mis-draw paths: in the reel's 9,000-particle scene a few stray lines appear |
| Heavy JS-animated DOM / CSS | `--composite-transforms` | Much faster on heavy JS-animated DOM/CSS (`motion-dom` w=4: 8.78 → 2.71 s, −69%; `effects` w=4: 4.34 → 3.14 s, −28%) and uses 550–1,100 MiB less peak VRAM. Trade-off: pixels differ (~35–45 dB RGB24 / ~39–42 dB YUV vs default) because moving layers are sampled bilinearly from a cached GPU raster instead of re-rastered on every subpixel/scale change; skips >2x scale-up and `perspective`/`preserve-3d`. Off by default |
| Heavy DOM/SVG page | `--workers 6` (about the number of physical CPU cores) | After the shared dynamic queue (round 28), w=4 already drops `motion-dom` from 14.67 → 8.8–10.3 s (−30%); `--workers 6` trims another ~8% (9.1 s / 8.0 s). Not a free win everywhere: CSS-effects pages can be ~10% slower at 6, light and `<video>` pages are flat, and more workers increase RAM/VRAM and cold start |
| Faster single render | `--segment-seconds auto` | Output then depends on `--workers`. Can be slower on `<video>` pages when the split lands mid-GOP |
| Many renders in a row | `--daemon` / `createRenderer()` | Skips about 0.7 s of Electron startup per render; holds RAM/VRAM until idle |

## CLI commands

| Command | Purpose |
| --- | --- |
| `seek2mp4 setup [--json] [--ffmpeg <path>] [--apply\|--revert gpu-preference]` | Download Electron, check the machine, self-test ([installation](installation.md#what-setup-does)) |
| `seek2mp4 render <entry> -o <out> ...` | Render; exits with code 3 (`SETUP_REQUIRED`) until setup has passed |
| `seek2mp4 skill [--path] [skills add options]` | Install the agent skill ([installation](installation.md#the-agent-skill)) |
| `seek2mp4 bench [options]` | Benchmark this machine ([benchmarks](benchmarks.md)) |
| `seek2mp4 daemon start\|status\|stop [--idle-ms <ms>]` | Manage the warm background daemon |

## Environment variables

| Variable | Effect |
| --- | --- |
| `SEEK2MP4_FFMPEG=<path>` | ffmpeg binary |
| `SEEK2MP4_CACHE_DIR=<dir>\|off` | Chromium cache location, or disable it ([pages](pages.md#fonts-and-caching-between-renders)) |
| `SEEK2MP4_SETUP_STATE=<path>` | Where `setup` stores its result (default `%LOCALAPPDATA%\seek2mp4\setup-<id>.json`, one per install folder) |
| `SEEK2MP4_SKIP_SETUP_CHECK=1` | Let `render` start without a passed setup |
| `SEEK2MP4_DAEMON_FILE=<path>` | Daemon state file |
| `SEEK2MP4_BACKEND=webgl` | Use the WebGL2 accumulator instead of the native D3D11 addon |
| `SEEK2MP4_NVENC=ffmpeg` | Pipe YUV420p to ffmpeg `h264_nvenc` instead of Direct NVENC |
| `SEEK2MP4_SEED_RANDOM=0` | Disable the default deterministic seeded PRNG (`Math.random`, `crypto.getRandomValues`, `crypto.randomUUID`) |
| `SEEK2MP4_NVENC_PRESET=p1..p7` | Override the NVENC preset level |
| `SEEK2MP4_NVENC_TUNING=hq\|ll\|ull` | NVENC tuning |
| `SEEK2MP4_NVENC_ENGINES=<n>` | Override the detected NVENC engine count |
| `SEEK2MP4_NVOF_PERF=slow\|medium\|fast` | Optical Flow Accelerator level (overrides `--preset`) |
| `SEEK2MP4_NVOF_LOCK=1` | Global lock around `nvOFExecute` (debugging) |
| `SEEK2MP4_NVOF_DIRECT_COMP=0` | Keep the intermediate `<video>` composite texture for `--nvof` |
| `SEEK2MP4_DEV_LOCK=1` | Hold the per-engine device lock across OFA/NVENC calls (debugging) |
| `SEEK2MP4_NATIVE_VIDEO=0\|1` | Native NVDEC decoding of `<video>` pages |
| `SEEK2MP4_MUX=direct\|memory\|ffmpeg` | Muxer (default `direct`) |
| `SEEK2MP4_MUX_RAM_MB=512` | Shared-memory budget before tail segments spill to disk |
| `SEEK2MP4_CMAF_SEGMENT_SHM=0` | One shared-memory block per CMAF chunk instead of per segment |
| `SEEK2MP4_ASYNC_PAINT=0\|1` | Asynchronous paint submission |
| `SEEK2MP4_PAINT_RATE=<hz>` | Offscreen paint cadence |
| `SEEK2MP4_MULTI_PROCESS=0\|1` | Force a shared Electron host (`0`) or one process per worker (`1`) |
| `HTTPS_PROXY`, `ELECTRON_GET_USE_PROXY=1`, `ELECTRON_MIRROR` | Electron download behind a proxy or mirror |
