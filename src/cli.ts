#!/usr/bin/env node
import path from 'node:path';
import { render, renderStream, type AudioOption, type BlurMode, type EncoderChoice, type NvencPreset, type OutputFormat, type RenderResult, type SeekMode, type SegmentStats } from './index.js';
import { setup } from './setup.js';
import { getDaemonStatus, renderViaDaemon, runDaemonServer, startDaemon, stopDaemon } from './daemon.js';

// How the user invoked this CLI, for hints: "seek2mp4" when installed as a package,
// "node dist/cli.js" when run from a source checkout.
function selfCommand(): string {
  const script = process.argv[1] || '';
  if (!script || script.split(/[\\/]/).includes('node_modules')) return 'seek2mp4';
  const rel = path.relative(process.cwd(), script) || script;
  return `node ${/\s/.test(rel) ? `"${rel}"` : rel}`;
}

function printUsage(): void {
  console.log(`Usage:
  seek2mp4 setup [--ffmpeg <path>]
  seek2mp4 render <entry> -o <output.mp4> --width <W> --height <H> --fps <fps> --duration <sec> [options]
  seek2mp4 daemon <start|status|stop> [--idle-ms <ms>]

Commands:
  setup                       Download the Electron runtime (about 160 MB, once) and check
                              Node.js, ffmpeg and the GPU. Run it once after installing.
  render                      Render an HTML page that defines window.seek(t) to MP4.

Render options:
  -o, --output <path>         Output MP4 file path, or "-" to stream live fMP4 to stdout (required)
  --format <fmt>              mp4 (+faststart, default) | fmp4 (fragmented live streaming MP4)
  --chunk-frames <n>          CMAF live fMP4 chunk size in frames for -o - (default: 15; 0=per-segment)
  --daemon                    Render via the persistent auto-idle warm background daemon
  --width <px>                Frame width, even integer (required)
  --height <px>               Frame height, even integer (required)
  --fps <n>                   Frames per second (required)
  --duration <sec>            Duration in seconds (required)
  --subframes <n>             Motion-blur subframes per frame, 1-16 (default: 1)
  --shutter <n>               Shutter angle fraction, 0-1 (default: 0.5)
  --blur-mode <mode>          subframe | optical-flow (default: subframe)
  --nvof                      Shorthand for --blur-mode optical-flow (NVIDIA hardware NVOF blur)
  --workers <n>               Parallel workers (auto-scales to use all detected NVENC engines)
  --segment-seconds <sec|auto> Canonical segment length in seconds (default: 2); auto = one segment per worker
  --seek <mode>               auto | custom | media | remotion | hyperframes (default: auto)
  --atlas                     Paint up to 8 subframes (--subframes 2+) or 4-8 consecutive output
                              frames (Temporal Frame Atlas with --subframes 1 / --nvof) per paint
                              (local files only; slower on <video> pages)
  --encoder <mode>            auto | nvenc | qsv | amf | x264 (default: auto)
  --preset <mode>             Hardware preset: fast | balanced | quality (default: balanced)
  --audio [auto|none|<path>]  Pass-through mux AAC/MP4 audio without FFmpeg (default: none; bare --audio = auto)
  --qp <n>                    Constant QP (default: 11 for NVENC, 14 for QSV/AMF)
  --crf <n>                   x264 CRF value (default: 16)
  --ffmpeg <path>             Path to ffmpeg binary (or set SEEK2MP4_FFMPEG)
  --stats                     Print per-segment timings after rendering
  -h, --help                  Show this help
`);
}

function parseArgs(argv: string[]) {
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    printUsage();
    process.exit(0);
  }
  const cmd = argv[0];
  if (cmd !== 'render' && cmd !== 'setup' && cmd !== 'daemon') {
    console.error(`Unknown command "${cmd}". Expected "render", "setup", or "daemon".`);
    printUsage();
    process.exit(1);
  }
  if (cmd === 'daemon') {
    const action = argv[1] || 'status';
    let idleTimeoutMs: number | undefined;
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] === '--idle-ms' && i + 1 < argv.length) idleTimeoutMs = Number(argv[++i]);
      else throw new Error(`Unknown daemon option "${argv[i]}"`);
    }
    return { cmd: 'daemon', action, idleTimeoutMs } as const;
  }

  if (cmd === 'setup') {
    let ffmpegPath: string | undefined;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === '--ffmpeg' && i + 1 < argv.length) ffmpegPath = argv[++i];
      else throw new Error(`"setup" only accepts --ffmpeg <path> (got "${argv[i]}").`);
    }
    return { cmd, ffmpegPath } as const;
  }

  let entry = '';
  let output = '';
  let width = NaN;
  let height = NaN;
  let fps = NaN;
  let duration = NaN;
  let subframes: number | undefined;
  let shutter: number | undefined;
  let blurMode: BlurMode | undefined;
  let workers: number | undefined;
  let segmentSeconds: number | 'auto' | undefined;
  let seek: SeekMode | undefined;
  let encoder: EncoderChoice | undefined;
  let format: OutputFormat | undefined;
  let preset: NvencPreset | undefined;
  let audio: AudioOption | undefined;
  let qp: number | undefined;
  let crf: number | undefined;
  let ffmpegPath: string | undefined;
  let stats = false;
  let atlas = false;
  let daemon = false;
  let chunkFrames: number | undefined;

  const take = (i: number, flag: string): string => {
    if (i + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return argv[i + 1];
  };

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--output') { output = take(i++, a); }
    else if (a === '--width') { width = Number(take(i++, a)); }
    else if (a === '--height') { height = Number(take(i++, a)); }
    else if (a === '--fps') { fps = Number(take(i++, a)); }
    else if (a === '--duration') { duration = Number(take(i++, a)); }
    else if (a === '--subframes') { subframes = Number(take(i++, a)); }
    else if (a === '--shutter') { shutter = Number(take(i++, a)); }
    else if (a === '--blur-mode') { blurMode = take(i++, a) as BlurMode; }
    else if (a === '--nvof') { blurMode = 'optical-flow'; }
    else if (a === '--workers') { workers = Number(take(i++, a)); }
    else if (a === '--segment-seconds') { const v = take(i++, a); segmentSeconds = v.toLowerCase() === 'auto' ? 'auto' : Number(v); }
    else if (a === '--seek') { seek = take(i++, a) as SeekMode; }
    else if (a === '--encoder') { encoder = take(i++, a) as EncoderChoice; }
    else if (a === '--format') { format = take(i++, a) as OutputFormat; }
    else if (a === '--preset') { preset = take(i++, a) as NvencPreset; }
    else if (a === '--audio') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-') && (next === 'auto' || next === 'none' || Boolean(entry) || /\.(?:mp4|m4a|mov|aac)$/i.test(next))) {
        audio = argv[++i];
      } else {
        audio = 'auto';
      }
    }
    else if (a.startsWith('--audio=')) { audio = a.slice('--audio='.length); }
    else if (a === '--qp') { qp = Number(take(i++, a)); }
    else if (a === '--crf') { crf = Number(take(i++, a)); }
    else if (a === '--ffmpeg') { ffmpegPath = take(i++, a); }
    else if (a === '--stats') { stats = true; }
    else if (a === '--atlas') { atlas = true; }
    else if (a === '--daemon') { daemon = true; }
    else if (a === '--chunk-frames') { chunkFrames = Number(take(i++, a)); }
    else if (a.startsWith('-')) {
      throw new Error(`Unknown option: ${a}`);
    } else if (!entry) {
      entry = a;
    } else {
      throw new Error(`Unexpected positional argument: ${a}`);
    }
  }

  return { cmd: 'render' as const, entry, output, format, width, height, fps, duration, subframes, shutter, blurMode, workers, segmentSeconds, seek, encoder, preset, audio, qp, crf, ffmpegPath, stats, atlas, daemon, chunkFrames };
}

function printStats(res: RenderResult): void {
  const cols: Array<[string, (s: SegmentStats) => string]> = [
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
  const rows = res.segmentStats.map((s) => cols.map(([, f]) => f(s)));
  const widths = cols.map(([h], c) => Math.max(h.length, ...rows.map((r) => r[c].length)));
  const line = (cells: string[]) => cells.map((v, c) => v.padStart(widths[c])).join('  ');
  console.log(`GPU: ${res.gpuRenderer}`);
  console.log(line(cols.map(([h]) => h)));
  for (const r of rows) console.log(line(r));
  // Segments are rendered back to back, so a worker's busy time is the sum of its segments.
  // Whatever the busiest worker leaves of the wall time is startup, concat and waiting.
  const busy = new Map<number, number>();
  for (const s of res.segmentStats) busy.set(s.worker, (busy.get(s.worker) ?? 0) + s.totalMs);
  const busiest = Math.max(0, ...busy.values());
  const secs = (ms: number) => `${(ms / 1000).toFixed(2)}s`;
  console.log(`Mux: ${res.muxMs} ms (${res.muxer})`);
  console.log(`Busiest worker: ${secs(busiest)} of ${secs(res.wallMs)} wall `
    + `(startup, mux and idle: ${secs(Math.max(0, res.wallMs - busiest))})`);
}

async function main(): Promise<void> {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.cmd === 'setup') {
      console.log('seek2mp4 setup');
      const ok = await setup({ ffmpegPath: opts.ffmpegPath });
      const self = selfCommand();
      console.log(ok
        ? `\nReady. Next: ${self} render page.html -o out.mp4 --width 1080 --height 1920 --fps 60 --duration 3`
        : `\nNot ready: fix the FAIL items above, then run "${self} setup" again.`);
      process.exit(ok ? 0 : 1);
    }
    if (opts.cmd === 'daemon') {
      if (opts.action === '_serve') {
        await runDaemonServer({ idleTimeoutMs: opts.idleTimeoutMs });
        return;
      }
      if (opts.action === 'start') {
        const st = await startDaemon({ idleTimeoutMs: opts.idleTimeoutMs });
        console.log(`seek2mp4 daemon running (pid=${st.pid}, port=${st.port}, idleTimeoutMs=${st.idleTimeoutMs})`);
        return;
      }
      if (opts.action === 'stop') {
        const stopped = await stopDaemon();
        console.log(stopped ? 'seek2mp4 daemon stopped.' : 'seek2mp4 daemon was not running.');
        return;
      }
      const st = await getDaemonStatus();
      console.log(st.running ? JSON.stringify(st) : 'seek2mp4 daemon is not running.');
      return;
    }
    if (opts.output === '-') {
      if (opts.format === 'mp4') {
        throw new Error('Streaming to stdout ("-o -") requires --format fmp4 (omit --format or pass --format fmp4).');
      }
      const { stream, done } = renderStream(opts);
      const pipeDone = new Promise<void>((resolve, reject) => {
        stream.once('end', resolve);
        stream.once('error', reject);
        process.stdout.once('error', reject);
      });
      stream.pipe(process.stdout, { end: false });
      const [res] = await Promise.all([done, pipeDone]);
      const kb = (res.outputBytes / 1024).toFixed(1);
      process.stderr.write(
        `Streamed ${res.frames} frames (${res.segments} fragments, ${res.workers} workers, ${res.encoder}, ${res.muxer}) -> stdout `
        + `(${kb} KB in ${(res.wallMs / 1000).toFixed(2)}s)\n`
      );
      return;
    }
    const res = opts.daemon ? await renderViaDaemon(opts) : await render(opts);
    const kb = (res.outputBytes / 1024).toFixed(1);
    const nvInfo = res.encoder === 'nvenc' && res.nvencEngines > 1 ? ` [${res.nvencEngines} NVENC engines]` : '';
    const blurInfo = res.blurMode === 'optical-flow' ? ', NVOF blur' : '';
    const audioInfo = res.audio ? `, audio=${res.audioTrack?.codec ?? 'mp4a'}` : '';
    console.log(
      `Rendered ${res.frames} frames (${res.segments} segment${res.segments === 1 ? '' : 's'}, `
      + `${res.workers} worker${res.workers === 1 ? '' : 's'}, ${res.encoder}${nvInfo}${blurInfo}${audioInfo}) -> ${opts.output} `
      + `(${kb} KB in ${(res.wallMs / 1000).toFixed(2)}s)`
    );
    if (opts.stats) printStats(res);
  } catch (err) {
    console.error('Error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

void main();
