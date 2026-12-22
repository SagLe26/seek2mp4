#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRenderer, getGpuCapabilities, render, renderStream } from '../dist/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultEntry = path.join(root, 'examples', 'motion-reel', 'index.html');
const NAMED_PAGES = {
  'canvas-reel': path.join(root, 'examples', 'motion-reel', 'index.html'),
  'motion-reel': path.join(root, 'examples', 'motion-reel', 'index.html'),
  'dom-motion': path.join(root, 'examples', 'dom-motion.html'),
  'motion-dom': path.join(root, 'bench', 'pages', 'motion-dom.html'),
  'effects': path.join(root, 'bench', 'pages', 'effects.html'),
  'webgl': path.join(root, 'bench', 'pages', 'webgl.html')
};

function printHelp() {
  console.log(`seek2mp4 default self-benchmark (examples/motion-reel/index.html)

The default page draws the 15 s 1080p60 reel itself on canvas 2D (particles, 3D mesh, type), so it
measures HTML rendering.

Usage:
  seek2mp4 bench [options]        (from a source checkout: npm run bench [-- [options]])
  node scripts/bench.mjs [options]

Options:
  --page <name>              Named benchmark page: canvas-reel (default), motion-dom, effects, webgl, dom-motion
  --entry <path>             HTML entry (default: examples/motion-reel/index.html)
  --width <px>               Frame width (default: 1920)
  --height <px>              Frame height (default: 1080)
  --fps <n>                  Frames per second (default: 60)
  --duration <sec>           Duration in seconds (default: 15)
  --subframes <n>            Motion-blur subframes, 1-16 (default: 1)
  --shutter <n>              Shutter angle fraction, 0-1 (default: 0.5)
  --blur-mode <mode>         subframe | optical-flow (default: subframe)
  --nvof                     Shorthand for --blur-mode optical-flow (NVIDIA hardware NVOF blur)
  --workers <n>              Parallel Electron workers (default: hardware-aware cap from cores, VRAM, NVENC)
  --segment-seconds <sec|auto> Segment length in seconds (default: as render; 2 on the GPU path); auto = one segment per worker
  --graphite                 Experimental Skia Graphite raster (faster heavy canvas, not byte-repeatable)
  --no-composite-transforms  Disable automatic will-change: transform promotion (on by default)
  --composite-transforms     Explicitly enable automatic transform compositing (default)
  --atlas                    Subframe Atlas (--subframes 2+) or Temporal Frame Atlas (sub=1 / --nvof)
  --encoder <mode>           auto | nvenc | qsv | amf | x264 (default: auto)
  --preset <mode>            NVENC preset: fast | balanced | quality (default: balanced)
  --warm <n>                 Benchmark n warm runs via createRenderer() persistent pool
  --stream                   Benchmark live Fragmented MP4 renderStream() with TTFB measurement
  --chunk-frames <n>         CMAF chunk size in frames for --stream (default: 15; 0=per-segment)
  --format <mp4|fmp4>        Output container format (default: mp4)
  --ffmpeg <path>            Path to ffmpeg binary (or set SEEK2MP4_FFMPEG)
  -o, --output <path>        Keep rendered MP4 at this path (default: temp file deleted after)
  -h, --help                 Show this help
`);
}

function parseArgs(argv) {
  let entry = defaultEntry;
  let width = 1920;
  let height = 1080;
  let fps = 60;
  let duration = 15;
  let subframes = 1;
  let shutter = 0.5;
  let blurMode = 'subframe';
  let workers;
  let segmentSeconds; // undefined: the same default as render() (the CPU backend sizes segments to its workers)
  let encoder = 'auto';
  let preset = 'balanced';
  let warm = 0;
  let stream = false;
  let chunkFrames;
  let format = 'mp4';
  let ffmpegPath;
  let output = '';
  let atlas = false;
  let graphite = false;
  let compositeTransforms = true;

  const take = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    return argv[i + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') { printHelp(); process.exit(0); }
    else if (a === '--page') {
      const name = take(i++, a).toLowerCase();
      const target = NAMED_PAGES[name];
      if (!target) throw new Error(`Unknown --page "${name}". Available: ${Object.keys(NAMED_PAGES).join(', ')}`);
      if (!fs.existsSync(target)) throw new Error(`Benchmark page "${name}" not found at ${target} (bench/pages/ is only in source checkouts).`);
      entry = target;
    }
    else if (a === '--entry') entry = path.resolve(take(i++, a));
    else if (a === '--width') width = Number(take(i++, a));
    else if (a === '--height') height = Number(take(i++, a));
    else if (a === '--fps') fps = Number(take(i++, a));
    else if (a === '--duration') duration = Number(take(i++, a));
    else if (a === '--subframes') subframes = Number(take(i++, a));
    else if (a === '--shutter') shutter = Number(take(i++, a));
    else if (a === '--blur-mode') blurMode = take(i++, a);
    else if (a === '--nvof') blurMode = 'optical-flow';
    else if (a === '--workers') workers = Number(take(i++, a));
    else if (a === '--segment-seconds') { const v = take(i++, a); segmentSeconds = v.toLowerCase() === 'auto' ? 'auto' : Number(v); }
    else if (a === '--encoder') encoder = take(i++, a);
    else if (a === '--preset') preset = take(i++, a);
    else if (a === '--warm') warm = Number(take(i++, a));
    else if (a === '--stream') stream = true;
    else if (a === '--chunk-frames') chunkFrames = Number(take(i++, a));
    else if (a === '--format') format = take(i++, a);
    else if (a === '--atlas') atlas = true;
    else if (a === '--graphite') graphite = true;
    else if (a === '--composite-transforms') compositeTransforms = true;
    else if (a === '--no-composite-transforms') compositeTransforms = false;
    else if (a === '--ffmpeg') ffmpegPath = take(i++, a);
    else if (a === '-o' || a === '--output') output = path.resolve(take(i++, a));
    else throw new Error(`Unknown option: ${a}`);
  }

  return { entry, width, height, fps, duration, subframes, shutter, blurMode, workers, segmentSeconds, encoder, preset, warm, stream, chunkFrames, format, ffmpegPath, output, atlas, graphite, compositeTransforms };
}

function printStatsTable(res) {
  const cols = [
    ['seg', (s) => String(s.segIndex)],
    ['worker', (s) => String(s.worker)],
    ['frames', (s) => String(s.frames)],
    ['run ms', (s) => s.runMs.toFixed(0)],
    ['seek avg ms', (s) => s.seekAvgMs.toFixed(2)],
    ['accum ms', (s) => s.accumMs.toFixed(0)],
    ['read ms', (s) => s.readMs.toFixed(0)],
    ['overhead ms', (s) => s.overheadMs.toFixed(0)],
    ['drain ms', (s) => s.drainMs.toFixed(0)],
    ['rewinds', (s) => String(s.rewinds)]
  ];
  const rows = res.segmentStats.map((s) => cols.map(([, fn]) => fn(s)));
  const widths = cols.map(([h], i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => c.padStart(widths[i])).join('  ');
  console.log(line(cols.map(([h]) => h)));
  for (const r of rows) console.log(line(r));
  const busy = new Map();
  for (const s of res.segmentStats) busy.set(s.worker, (busy.get(s.worker) ?? 0) + s.totalMs);
  const busiest = Math.max(0, ...busy.values());
  const secs = (ms) => `${(ms / 1000).toFixed(2)}s`;
  console.log(
    `Busiest worker: ${secs(busiest)} of ${secs(res.wallMs)} wall `
    + `(startup, concat and idle: ${secs(Math.max(0, res.wallMs - busiest))})`
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const caps = getGpuCapabilities();
  // Without --workers, render() and createRenderer() pick the worker count themselves, from the
  // encoder they actually resolve (an ffmpeg h264_nvenc on Linux, say), so the benchmark measures what
  // a render would do. The Result line reports the count used.
  const effectiveWorkers = opts.workers;
  const tmpDir = opts.output ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-bench-'));
  const outPath = opts.output || path.join(tmpDir, 'bench.mp4');

  const relEntry = path.relative(root, opts.entry) || opts.entry;
  const blurLabel = opts.blurMode === 'optical-flow' ? `, nvof(shutter=${opts.shutter})` : '';
  const nvLabel = caps.nvencEngines > 0 ? `, nvencEngines=${caps.nvencEngines}` : '';
  console.log(
    `Benchmarking ${relEntry} (${opts.width}x${opts.height} @ ${opts.fps} fps, `
    + `${opts.duration}s, subframes=${opts.subframes}, workers=${effectiveWorkers ?? 'auto'}${blurLabel}${opts.atlas ? ', atlas' : ''}${opts.graphite ? ', graphite' : ''}${!opts.compositeTransforms ? ', no-composite-transforms' : ''}${nvLabel})`
  );

  try {
    let res;
    let streamTtfbMs = 0;
    let streamChunks = 0;
    let streamHash = '';
    if (opts.stream && opts.warm > 0) {
      const tBoot = performance.now();
      const renderer = await createRenderer({
        entry: opts.entry, width: opts.width, height: opts.height, fps: opts.fps,
        subframes: opts.blurMode === 'optical-flow' ? undefined : opts.subframes,
        shutter: opts.shutter, blurMode: opts.blurMode, workers: effectiveWorkers,
        encoder: opts.encoder, preset: opts.preset, atlas: opts.atlas, graphite: opts.graphite, compositeTransforms: opts.compositeTransforms, ffmpegPath: opts.ffmpegPath,
        ...(opts.chunkFrames !== undefined ? { chunkFrames: opts.chunkFrames } : {})
      });
      console.log(`Warm stream renderer ready in ${((performance.now() - tBoot) / 1000).toFixed(2)}s`);
      try {
        for (let r = 0; r < opts.warm; r++) {
          const t0 = performance.now();
          let ttfb = 0, chunks = 0;
          const h = crypto.createHash('sha256');
          const { stream, done } = renderer.renderStream({ duration: opts.duration, segmentSeconds: opts.segmentSeconds, ...(opts.chunkFrames !== undefined ? { chunkFrames: opts.chunkFrames } : {}) });
          const consumeDone = new Promise((resolve, reject) => {
            stream.on('data', (chunk) => { if (!ttfb) ttfb = Math.round(performance.now() - t0); chunks++; h.update(chunk); });
            stream.once('end', resolve);
            stream.once('error', reject);
          });
          [res] = await Promise.all([done, consumeDone]);
          streamTtfbMs = ttfb; streamChunks = chunks; streamHash = h.digest('hex');
          console.log(`  Warm stream ${r + 1}/${opts.warm}: ${(res.wallMs / 1000).toFixed(2)}s (TTFB=${ttfb}ms, chunks=${chunks}, mux ${res.muxMs} ms [${res.muxer}])`);
        }
      } finally {
        await renderer.close();
      }
    } else if (opts.stream) {
      const t0 = performance.now();
      const h = crypto.createHash('sha256');
      const ws = opts.output ? fs.createWriteStream(outPath) : null;
      const { stream, done } = renderStream({
        entry: opts.entry, width: opts.width, height: opts.height, fps: opts.fps,
        duration: opts.duration, subframes: opts.blurMode === 'optical-flow' ? undefined : opts.subframes,
        shutter: opts.shutter, blurMode: opts.blurMode, workers: effectiveWorkers,
        segmentSeconds: opts.segmentSeconds, encoder: opts.encoder, preset: opts.preset,
        atlas: opts.atlas, graphite: opts.graphite, compositeTransforms: opts.compositeTransforms, ffmpegPath: opts.ffmpegPath
      });
      const consumeDone = new Promise((resolve, reject) => {
        stream.on('data', (chunk) => {
          if (streamTtfbMs === 0) streamTtfbMs = Math.round(performance.now() - t0);
          streamChunks++;
          h.update(chunk);
          if (ws) ws.write(chunk);
        });
        stream.once('end', () => { if (ws) ws.end(resolve); else resolve(); });
        stream.once('error', reject);
      });
      [res] = await Promise.all([done, consumeDone]);
      streamHash = h.digest('hex');
      console.log(`Live fMP4 stream: TTFB=${streamTtfbMs}ms | chunks=${streamChunks} | total=${(res.outputBytes / (1024 * 1024)).toFixed(2)} MB`);
    } else if (opts.warm > 0) {
      const tBoot = performance.now();
      const renderer = await createRenderer({
        entry: opts.entry,
        width: opts.width,
        height: opts.height,
        fps: opts.fps,
        subframes: opts.blurMode === 'optical-flow' ? undefined : opts.subframes,
        shutter: opts.shutter,
        blurMode: opts.blurMode,
        workers: effectiveWorkers,
        format: opts.format,
        encoder: opts.encoder,
        preset: opts.preset,
        atlas: opts.atlas, graphite: opts.graphite, compositeTransforms: opts.compositeTransforms,
        ffmpegPath: opts.ffmpegPath
      });
      console.log(`Warm renderer ready in ${((performance.now() - tBoot) / 1000).toFixed(2)}s`);
      try {
        for (let r = 0; r < opts.warm; r++) {
          res = await renderer.render({ output: outPath, duration: opts.duration, format: opts.format, segmentSeconds: opts.segmentSeconds });
          console.log(`  Warm run ${r + 1}/${opts.warm}: ${(res.wallMs / 1000).toFixed(2)}s (mux ${res.muxMs} ms [${res.muxer}])`);
        }
      } finally {
        await renderer.close();
      }
    } else {
      res = await render({
        entry: opts.entry,
        output: outPath,
        width: opts.width,
        height: opts.height,
        fps: opts.fps,
        duration: opts.duration,
        subframes: opts.blurMode === 'optical-flow' ? undefined : opts.subframes,
        shutter: opts.shutter,
        blurMode: opts.blurMode,
        workers: effectiveWorkers,
        segmentSeconds: opts.segmentSeconds,
        encoder: opts.encoder,
        preset: opts.preset,
        atlas: opts.atlas, graphite: opts.graphite, compositeTransforms: opts.compositeTransforms,
        ffmpegPath: opts.ffmpegPath
      });
    }

    const sha256 = opts.stream ? streamHash : crypto.createHash('sha256').update(fs.readFileSync(outPath)).digest('hex');
    const wallSec = res.wallMs / 1000;
    const effFps = res.frames / wallSec;
    const speedX = opts.duration / wallSec;
    const totalSub = res.frames * (opts.blurMode === 'optical-flow' ? 1 : opts.subframes);
    const weightedSeek = res.segmentStats.reduce((sum, s) => sum + s.seekAvgMs * s.subframes, 0) / Math.max(1, totalSub);
    const totalRewinds = res.segmentStats.reduce((sum, s) => sum + s.rewinds, 0);

    console.log('');
    console.log(`GPU:      ${res.gpuRenderer}`);
    console.log(`Result:   ${res.frames} frames (${totalSub} subframes, ${res.segments} segments, ${res.workers} workers, ${res.encoder}, mux=${res.muxer} ${res.muxMs}ms)`);
    console.log(`Wall:     ${wallSec.toFixed(2)}s  |  ${effFps.toFixed(1)} fps  |  ${speedX.toFixed(2)}x realtime`);
    console.log(`Seek avg: ${weightedSeek.toFixed(2)} ms/subframe  |  Rewinds: ${totalRewinds}`);
    console.log(`Output:   ${(res.outputBytes / (1024 * 1024)).toFixed(2)} MB  |  SHA-256: ${sha256}`);
    if (opts.output) console.log(`Saved:    ${opts.output}`);
    console.log('');
    printStatsTable(res);
  } finally {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }
}

main().catch((err) => {
  console.error('Benchmark failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
