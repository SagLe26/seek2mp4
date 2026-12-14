import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  assertSupportedPlatform,
  DITHER_SEED,
  ensureElectronRuntime,
  GPU_RASTER_ARGS,
  resolveElectronBinary,
  resolveFfmpeg,
  shutterTimes
} from './env.js';
import { writeFaststartMp4, type AvccSegment } from './mp4-muxer.js';
import { createPersistentPool, runWorkerPool, type PersistentPool, type SegmentJob, type SegmentStats } from './pool.js';

export type EncoderChoice = 'auto' | 'nvenc' | 'x264';
export type SeekMode = 'auto' | 'custom' | 'media' | 'remotion' | 'hyperframes';
export type BlurMode = 'subframe' | 'optical-flow';
export type NvencPreset = 'fast' | 'balanced' | 'quality';
export type ResolvedEncoder = 'nvenc' | 'x264';
export type ResolvedMuxer = 'native-mp4' | 'ffmpeg';

export interface GpuDeviceCapability {
  name: string;
  nvencEngines: number;
}

export interface GpuCapabilities {
  gpuRenderer: string;
  nvencAvailable: boolean;
  nvencEngines: number;
  nvencEnginesSource: 'env' | 'nvml' | 'dxgi' | 'none';
  physicalGpus: number;
  gpus: GpuDeviceCapability[];
  nvofAvailable: boolean;
  nvofApiVersion: string;
}

export interface RenderOptions {
  entry: string;
  output: string;
  width: number;
  height: number;
  fps: number;
  duration: number;
  subframes?: number;
  shutter?: number;
  /**
   * Motion-blur method:
   * - "subframe" (default): capture `subframes` shutter timestamps per frame and average on GPU.
   * - "optical-flow": capture 1 frame per step (+1 segment lookahead) and synthesize motion blur
   *   via NVIDIA Hardware Optical Flow (NVOF) + directional blur compute shaders.
   */
  blurMode?: BlurMode;
  workers?: number;
  segmentSeconds?: number;
  seek?: SeekMode;
  /**
   * With subframes >= 2, paint up to 8 subframes of a frame in one Chromium paint, one per copy
   * of the page in a grid (local file entries only). Output is repeatable but not byte-identical
   * to a normal render: gradients can differ by one level. Pages that decode video get slower,
   * because every copy decodes its own video.
   */
  atlas?: boolean;
  encoder?: EncoderChoice;
  /** NVENC speed/quality preset: "balanced" (P4 HQ+AQ, default), "fast" (P1 peak FPS), or "quality" (P6 HQ+AQ). */
  preset?: NvencPreset;
  qp?: number;
  crf?: number;
  ffmpegPath?: string;
  onProgress?: (completedFrames: number, totalFrames: number) => void;
  signal?: AbortSignal;
}

export interface RenderResult {
  frames: number;
  wallMs: number;
  outputBytes: number;
  encoder: ResolvedEncoder;
  blurMode: BlurMode;
  muxer: ResolvedMuxer;
  muxMs: number;
  nvencEngines: number;
  segments: number;
  workers: number;
  /** GPU renderer string of the device that captured the frames. */
  gpuRenderer: string;
  /** Per-segment timings and counters, in segment order. */
  segmentStats: SegmentStats[];
}

export interface RendererOptions {
  /** Optional initial HTML file path or http(s) URL to pre-load during warm startup. */
  entry?: string;
  width: number;
  height: number;
  fps: number;
  subframes?: number;
  shutter?: number;
  blurMode?: BlurMode;
  workers?: number;
  seek?: SeekMode;
  atlas?: boolean;
  encoder?: EncoderChoice;
  preset?: NvencPreset;
  qp?: number;
  crf?: number;
  ffmpegPath?: string;
}

export interface RendererJobOptions {
  /** Optional entry override; omits navigation cost when unchanged from the warm page. */
  entry?: string;
  output: string;
  duration: number;
  segmentSeconds?: number;
  seek?: SeekMode;
  onProgress?: (completedFrames: number, totalFrames: number) => void;
  signal?: AbortSignal;
}

export interface Renderer {
  readonly workers: number;
  readonly encoder: ResolvedEncoder;
  readonly blurMode: BlurMode;
  readonly nvencEngines: number;
  readonly gpuRenderer: string;
  render(job: RendererJobOptions): Promise<RenderResult>;
  close(): Promise<void>;
}

function validateOptions(opts: RenderOptions): void {
  if (!opts.entry || typeof opts.entry !== 'string') {
    throw new Error('Missing required option: entry (file path or http(s) URL).');
  }
  if (!opts.output || typeof opts.output !== 'string') {
    throw new Error('Missing required option: output (path to output .mp4 file).');
  }
  if (!Number.isInteger(opts.width) || opts.width <= 0 || opts.width % 2 !== 0) {
    throw new Error(`Invalid width (${opts.width}): width must be a positive even integer for yuv420p.`);
  }
  if (!Number.isInteger(opts.height) || opts.height <= 0 || opts.height % 2 !== 0) {
    throw new Error(`Invalid height (${opts.height}): height must be a positive even integer for yuv420p.`);
  }
  if (typeof opts.fps !== 'number' || !Number.isFinite(opts.fps) || opts.fps <= 0) {
    throw new Error(`Invalid fps (${opts.fps}): fps must be a positive number.`);
  }
  if (typeof opts.duration !== 'number' || !Number.isFinite(opts.duration) || opts.duration <= 0) {
    throw new Error(`Invalid duration (${opts.duration}): duration must be a positive number of seconds.`);
  }
  const sub = opts.subframes ?? 1;
  if (!Number.isInteger(sub) || sub < 1 || sub > 16) {
    throw new Error(`Invalid subframes (${sub}): subframes must be an integer between 1 and 16.`);
  }
  const shutter = opts.shutter ?? 0.5;
  if (typeof shutter !== 'number' || !Number.isFinite(shutter) || shutter < 0 || shutter > 1) {
    throw new Error(`Invalid shutter (${shutter}): shutter must be a number between 0 and 1.`);
  }
  if (opts.workers !== undefined && (!Number.isInteger(opts.workers) || opts.workers < 1)) {
    throw new Error(`Invalid workers (${opts.workers}): workers must be a positive integer.`);
  }
  const segSec = opts.segmentSeconds ?? 2;
  if (typeof segSec !== 'number' || !Number.isFinite(segSec) || segSec <= 0) {
    throw new Error(`Invalid segmentSeconds (${segSec}): segmentSeconds must be a positive number.`);
  }
  const seekMode = opts.seek ?? 'auto';
  if (seekMode !== 'auto' && seekMode !== 'custom' && seekMode !== 'media' && seekMode !== 'remotion' && seekMode !== 'hyperframes') {
    throw new Error(`Invalid seek mode (${seekMode}): must be "auto", "custom", "media", "remotion", or "hyperframes".`);
  }
  const blurMode = opts.blurMode ?? 'subframe';
  if (blurMode !== 'subframe' && blurMode !== 'optical-flow') {
    throw new Error(`Invalid blurMode (${blurMode}): must be "subframe" or "optical-flow".`);
  }
  if (blurMode === 'optical-flow' && opts.subframes !== undefined && opts.subframes > 1) {
    throw new Error('Cannot combine blurMode "optical-flow" (--nvof) with subframes > 1: NVOF synthesizes motion blur from 1 capture per frame using --shutter.');
  }
  const preset = opts.preset ?? 'balanced';
  if (preset !== 'fast' && preset !== 'balanced' && preset !== 'quality') {
    throw new Error(`Invalid preset (${preset}): must be "fast", "balanced", or "quality".`);
  }
  const enc = opts.encoder ?? 'auto';
  if (enc !== 'auto' && enc !== 'nvenc' && enc !== 'x264') {
    throw new Error(`Invalid encoder (${enc}): must be "auto", "nvenc", or "x264".`);
  }
}

function resolveEntryUrl(entry: string): string {
  if (/^https?:\/\//i.test(entry) || /^file:\/\//i.test(entry)) {
    return entry;
  }
  const abs = path.resolve(entry);
  if (!fs.existsSync(abs)) {
    throw new Error(`Entry file not found: "${abs}".`);
  }
  return pathToFileURL(abs).href;
}

const requireNode = createRequire(import.meta.url);

function tryLoadNativeAddonNode(): any {
  try {
    const addonPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'native', 'seek2mp4_gpu.node');
    return requireNode(addonPath);
  } catch {
    return null;
  }
}

export function getGpuCapabilities(): GpuCapabilities {
  const addon = tryLoadNativeAddonNode();
  if (addon && typeof addon.getGpuCapabilities === 'function') {
    try {
      const c = addon.getGpuCapabilities();
      return {
        gpuRenderer: String(c.gpuRenderer || ''),
        nvencAvailable: Boolean(c.nvencAvailable),
        nvencEngines: Number(c.nvencEngines) || 0,
        nvencEnginesSource: (c.nvencEnginesSource || 'none') as GpuCapabilities['nvencEnginesSource'],
        physicalGpus: Number(c.physicalGpus) || 0,
        gpus: Array.isArray(c.gpus)
          ? c.gpus.map((g: any) => ({ name: String(g.name || ''), nvencEngines: Number(g.nvencEngines) || 0 }))
          : [],
        nvofAvailable: Boolean(c.nvofAvailable),
        nvofApiVersion: String(c.nvofApiVersion || '')
      };
    } catch {}
  }
  const envRaw = Number(process.env.SEEK2MP4_NVENC_ENGINES);
  const envEngines = Number.isInteger(envRaw) && envRaw >= 1 && envRaw <= 16 ? envRaw : 0;
  return {
    gpuRenderer: '',
    nvencAvailable: false,
    nvencEngines: envEngines,
    nvencEnginesSource: envEngines > 0 ? 'env' : 'none',
    physicalGpus: 0,
    gpus: [],
    nvofAvailable: false,
    nvofApiVersion: ''
  };
}

function hasNativeNvencFast(): boolean {
  if (String(process.env.SEEK2MP4_BACKEND || '').toLowerCase() === 'webgl') return false;
  if (String(process.env.SEEK2MP4_NVENC || '').toLowerCase() === 'ffmpeg') return false;
  const addon = tryLoadNativeAddonNode();
  return Boolean(addon && typeof addon.hasNativeNvenc === 'function' && addon.hasNativeNvenc());
}

export function probeNvenc(ffmpegBin: string): boolean {
  try {
    execFileSync(
      ffmpegBin,
      [
        '-v', 'error',
        '-f', 'lavfi',
        // 256x256: h264_nvenc rejects frames below its minimum size, so a tiny probe reports a false negative.
        '-i', 'color=c=black:s=256x256:r=30:d=0.04',
        '-frames:v', '1',
        '-pix_fmt', 'yuv420p',
        '-c:v', 'h264_nvenc',
        '-preset', 'p4',
        '-tune', 'hq',
        '-rc', 'constqp',
        '-qp', '14',
        '-spatial-aq', '1',
        '-aq-strength', '1',
        '-f', 'null',
        '-'
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 10000 }
    );
    return true;
  } catch {
    return false;
  }
}

function buildFfmpegArgs(
  ffmpegBin: string,
  width: number,
  height: number,
  fps: number,
  encoder: ResolvedEncoder,
  qp: number,
  crf: number,
  outputPath: string
): string[] {
  const inputArgs = [
    ffmpegBin,
    '-v', 'error',
    '-y',
    '-f', 'rawvideo',
    '-pix_fmt', 'yuv420p',
    '-s:v', `${width}x${height}`,
    '-r', String(fps),
    '-color_range', 'tv',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-i', 'pipe:0'
  ];

  const codecArgs = encoder === 'nvenc'
    ? [
        '-c:v', 'h264_nvenc',
        '-preset', 'p4',
        '-tune', 'hq',
        '-rc', 'constqp',
        '-qp', String(qp),
        '-spatial-aq', '1',
        '-aq-strength', '1'
      ]
    : [
        '-c:v', 'libx264',
        '-preset', 'medium',
        '-crf', String(crf),
        '-threads', '2'
      ];

  return [
    ...inputArgs,
    ...codecArgs,
    '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-color_range', 'tv',
    '-movflags', '+faststart',
    outputPath
  ];
}

async function concatRawH264ToMp4(ffmpegBin: string, h264Paths: string[], outputPath: string, fps: number): Promise<void> {
  if (h264Paths.length === 1) {
    execFileSync(
      ffmpegBin,
      [
        '-v', 'error',
        '-y',
        '-f', 'h264',
        '-r', String(fps),
        '-i', h264Paths[0],
        '-c:v', 'copy',
        '-movflags', '+faststart',
        outputPath
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
    );
    return;
  }
  // Stream raw Annex-B .h264 segments directly into ffmpeg stdin (avoids writing a merged all.h264 temp copy).
  await new Promise<void>((resolve, reject) => {
    const proc = spawn(
      ffmpegBin,
      [
        '-v', 'error',
        '-y',
        '-f', 'h264',
        '-r', String(fps),
        '-i', 'pipe:0',
        '-c:v', 'copy',
        '-movflags', '+faststart',
        outputPath
      ],
      { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true }
    );
    let stderr = '';
    proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    proc.once('error', reject);
    const exitP = new Promise<void>((res, rej) => {
      proc.once('close', (code) => {
        if (code === 0) res();
        else rej(new Error(`ffmpeg h264 mux exited with code ${code ?? -1}${stderr ? ': ' + stderr.trim() : ''}`));
      });
    });
    const pump = async () => {
      const buf = Buffer.allocUnsafe(2 * 1024 * 1024);
      try {
        for (const p of h264Paths) {
          const fd = fs.openSync(p, 'r');
          try {
            let n = 0;
            while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
              const slice = n === buf.length ? buf : buf.subarray(0, n);
              if (!proc.stdin.write(Buffer.from(slice))) {
                await new Promise<void>((r) => proc.stdin.once('drain', r));
              }
            }
          } finally {
            fs.closeSync(fd);
          }
        }
        proc.stdin.end();
      } catch (err) {
        try { proc.kill(); } catch {}
        throw err;
      }
    };
    Promise.all([pump(), exitP]).then(() => resolve(), reject);
  });
}

async function concatSegments(
  ffmpegBin: string,
  segments: SegmentJob[],
  segmentStats: SegmentStats[],
  outputPath: string,
  tmpDir: string,
  fps: number
): Promise<void> {
  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  const allRawH264 = segments.length > 0 && segments.every((s, idx) => Boolean(segmentStats[idx]?.rawH264 && s.rawH264Path));
  if (allRawH264) {
    await concatRawH264ToMp4(ffmpegBin, segments.map((s) => s.rawH264Path!), outputPath, fps);
    return;
  }
  const segmentPaths: string[] = [];
  for (let idx = 0; idx < segments.length; idx++) {
    const s = segments[idx];
    if (segmentStats[idx]?.rawH264 && s.rawH264Path) {
      await concatRawH264ToMp4(ffmpegBin, [s.rawH264Path], s.outputPath, fps);
    }
    segmentPaths.push(s.outputPath);
  }
  if (segmentPaths.length === 1) {
    fs.copyFileSync(segmentPaths[0], outputPath);
    return;
  }
  const listPath = path.join(tmpDir, 'concat.txt');
  const lines = segmentPaths.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
  fs.writeFileSync(listPath, lines.join('\n') + '\n', 'utf8');
  execFileSync(
    ffmpegBin,
    [
      '-v', 'error',
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', listPath,
      '-c', 'copy',
      '-movflags', '+faststart',
      outputPath
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
  );
}

function shouldUseMemoryMux(encoder: ResolvedEncoder, width: number, height: number, totalFrames: number): boolean {
  if (encoder !== 'nvenc') return false;
  if (!hasNativeNvencFast()) return false;
  if (String(process.env.SEEK2MP4_MUX || '').toLowerCase() === 'ffmpeg') return false;
  const ramLimitMb = Number(process.env.SEEK2MP4_MUX_RAM_MB) || 512;
  const estMb = (totalFrames * width * height) / (1920 * 1080 * 12);
  return estMb <= ramLimitMb;
}

function buildSegments(params: {
  duration: number;
  fps: number;
  segmentSeconds: number;
  blurMode: BlurMode;
  subframes: number;
  shutter: number;
  width: number;
  height: number;
  encoder: ResolvedEncoder;
  qp: number;
  crf: number;
  ffmpegBin: string;
  tmpDir: string;
  useMemoryMux: boolean;
}): { totalFrames: number; segments: SegmentJob[] } {
  const totalFrames = Math.max(1, Math.round(params.duration * params.fps));
  const segFramesTarget = Math.max(1, Math.round(params.segmentSeconds * params.fps));
  const segments: SegmentJob[] = [];
  for (let startFrame = 0, segIdx = 0; startFrame < totalFrames; startFrame += segFramesTarget, segIdx++) {
    const frames = Math.min(segFramesTarget, totalFrames - startFrame);
    const fromT = startFrame / params.fps;
    const times: number[] = [];
    if (params.blurMode === 'optical-flow') {
      for (let f = 0; f < frames; f++) times.push((startFrame + f) / params.fps);
      const lookaheadFrame = Math.min(startFrame + frames, totalFrames - 1);
      times.push(lookaheadFrame / params.fps);
    } else {
      for (let f = 0; f < frames; f++) {
        times.push(...shutterTimes(params.duration, fromT, f, params.fps, params.subframes, params.shutter));
      }
    }
    const segOut = path.join(params.tmpDir, `seg-${String(segIdx).padStart(4, '0')}.mp4`);
    const segH264 = params.encoder === 'nvenc' && !params.useMemoryMux
      ? path.join(params.tmpDir, `seg-${String(segIdx).padStart(4, '0')}.h264`)
      : undefined;
    segments.push({
      index: segIdx,
      startFrame,
      frames,
      times,
      outputPath: segOut,
      ...(segH264 ? { rawH264Path: segH264 } : {}),
      ffmpegArgs: params.ffmpegBin
        ? buildFfmpegArgs(params.ffmpegBin, params.width, params.height, params.fps, params.encoder, params.qp, params.crf, segOut)
        : []
    });
  }
  return { totalFrames, segments };
}

async function muxOutput(params: {
  avccSegments: Array<AvccSegment | undefined>;
  segments: SegmentJob[];
  segmentStats: SegmentStats[];
  width: number;
  height: number;
  fps: number;
  outputPath: string;
  tmpDir: string;
  ffmpegBin: string;
  ffmpegPathOpt?: string;
}): Promise<{ muxer: ResolvedMuxer; muxMs: number; outputBytes: number }> {
  const tMux = performance.now();
  fs.mkdirSync(path.dirname(params.outputPath), { recursive: true });
  const allInMemoryAvcc = params.segments.length > 0
    && params.avccSegments.length === params.segments.length
    && params.avccSegments.every((s) => Boolean(s && s.sps.length > 0 && s.pps.length > 0 && s.sampleSizes.length > 0));
  if (allInMemoryAvcc) {
    const outputBytes = writeFaststartMp4({
      width: params.width,
      height: params.height,
      fps: params.fps,
      segments: params.avccSegments as AvccSegment[],
      outputPath: params.outputPath
    });
    return { muxer: 'native-mp4', muxMs: Math.round(performance.now() - tMux), outputBytes };
  }
  const ff = params.ffmpegBin || resolveFfmpeg(params.ffmpegPathOpt);
  await concatSegments(ff, params.segments, params.segmentStats, params.outputPath, params.tmpDir, params.fps);
  return { muxer: 'ffmpeg', muxMs: Math.round(performance.now() - tMux), outputBytes: fs.statSync(params.outputPath).size };
}

function resolveRuntimeConfig(opts: {
  width: number;
  height: number;
  fps: number;
  subframes?: number;
  shutter?: number;
  blurMode?: BlurMode;
  workers?: number;
  encoder?: EncoderChoice;
  preset?: NvencPreset;
  qp?: number;
  crf?: number;
  ffmpegPath?: string;
  estimatedFrames?: number;
}) {
  const blurMode: BlurMode = opts.blurMode ?? 'subframe';
  const subframes = blurMode === 'optical-flow' ? 1 : (opts.subframes ?? 1);
  const shutter = opts.shutter ?? 0.5;
  const preset: NvencPreset = opts.preset ?? 'balanced';
  const qp = opts.qp ?? 14;
  const crf = opts.crf ?? 16;

  let ffmpegBin = opts.ffmpegPath ? resolveFfmpeg(opts.ffmpegPath) : '';

  const gpuCaps = getGpuCapabilities();
  if (blurMode === 'optical-flow') {
    if (String(process.env.SEEK2MP4_BACKEND || '').toLowerCase() === 'webgl') {
      throw new Error('blurMode "optical-flow" (--nvof) requires the native D3D11 backend (unset SEEK2MP4_BACKEND=webgl).');
    }
    if (!gpuCaps.nvofAvailable) {
      throw new Error('blurMode "optical-flow" (--nvof) requires an NVIDIA Turing+ GPU with nvofapi64.dll (NVOF unavailable on this machine).');
    }
  }

  let encoder: ResolvedEncoder;
  const encChoice = opts.encoder ?? 'auto';
  if (encChoice === 'auto') {
    if (hasNativeNvencFast()) {
      encoder = 'nvenc';
    } else {
      if (!ffmpegBin) ffmpegBin = resolveFfmpeg(opts.ffmpegPath);
      if (probeNvenc(ffmpegBin)) {
        encoder = 'nvenc';
      } else {
        process.stderr.write('seek2mp4: h264_nvenc unavailable, falling back to libx264.\n');
        encoder = 'x264';
      }
    }
  } else {
    encoder = encChoice;
  }

  const estFrames = opts.estimatedFrames ?? Math.round(opts.fps * 15);
  const canMemoryMux = shouldUseMemoryMux(encoder, opts.width, opts.height, estFrames);
  if (!canMemoryMux && !ffmpegBin) {
    ffmpegBin = resolveFfmpeg(opts.ffmpegPath);
  }

  const detectedNvencEngines = encoder === 'nvenc' ? Math.max(1, gpuCaps.nvencEngines || 1) : 0;
  const minForNvenc = encoder === 'nvenc' ? detectedNvencEngines : 1;
  const maxAutoWorkers = Math.max(4, minForNvenc * 2);
  const defaultWorkers = Math.max(minForNvenc, Math.min(maxAutoWorkers, Math.floor(os.cpus().length / 2)));
  const requestedWorkers = opts.workers ?? defaultWorkers;

  return { blurMode, subframes, shutter, preset, qp, crf, encoder, ffmpegBin, detectedNvencEngines, requestedWorkers };
}

export async function render(options: RenderOptions): Promise<RenderResult> {
  const tStart = performance.now();
  assertSupportedPlatform();
  validateOptions(options);

  const url = resolveEntryUrl(options.entry);
  if (options.atlas && !url.startsWith('file:')) {
    throw new Error('--atlas needs a local file entry: the atlas page must be able to script every copy of the page.');
  }
  const totalFramesEst = Math.max(1, Math.round(options.duration * options.fps));
  const rc = resolveRuntimeConfig({ ...options, estimatedFrames: totalFramesEst });
  await ensureElectronRuntime();
  const electronBin = resolveElectronBinary();
  const segmentSeconds = options.segmentSeconds ?? 2;
  const useMemoryMux = shouldUseMemoryMux(rc.encoder, options.width, options.height, totalFramesEst);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-'));
  try {
    const { totalFrames, segments } = buildSegments({
      duration: options.duration, fps: options.fps, segmentSeconds,
      blurMode: rc.blurMode, subframes: rc.subframes, shutter: rc.shutter,
      width: options.width, height: options.height, encoder: rc.encoder,
      qp: rc.qp, crf: rc.crf, ffmpegBin: rc.ffmpegBin, tmpDir, useMemoryMux
    });

    const effectiveWorkers = Math.max(1, Math.min(rc.requestedWorkers, segments.length));
    let segmentStats: SegmentStats[];
    let avccSegments: Array<AvccSegment | undefined> = [];
    let poolShutdown: Promise<void> = Promise.resolve();
    try {
      const poolResult = await runWorkerPool({
        electronBin, url, width: options.width, height: options.height, fps: options.fps,
        subframes: rc.subframes, seekMode: options.seek ?? 'auto', atlas: Boolean(options.atlas),
        blurMode: rc.blurMode, shutter: rc.shutter, encoder: rc.encoder, preset: rc.preset, qp: rc.qp,
        ditherSeed: DITHER_SEED, chromiumArgs: GPU_RASTER_ARGS, workers: effectiveWorkers,
        tmpDir, segments, onProgress: options.onProgress, signal: options.signal
      });
      segmentStats = poolResult.stats;
      avccSegments = poolResult.avccSegments;
      poolShutdown = poolResult.shutdown;
    } catch (err) {
      if (err instanceof Error && /stream stalled/.test(err.message) && effectiveWorkers > 1) {
        err.message += `\nThe GPU may be overloaded by ${effectiveWorkers} parallel workers. `
          + `Retry with fewer, e.g. --workers ${Math.max(1, Math.floor(effectiveWorkers / 2))} (workers in the API).`;
      }
      throw err;
    }

    const outPath = path.resolve(options.output);
    let muxRes: { muxer: ResolvedMuxer; muxMs: number; outputBytes: number } | null = null;
    let muxErr: unknown = null;
    try {
      muxRes = await muxOutput({
        avccSegments, segments, segmentStats, width: options.width, height: options.height,
        fps: options.fps, outputPath: outPath, tmpDir, ffmpegBin: rc.ffmpegBin, ffmpegPathOpt: options.ffmpegPath
      });
    } catch (err) {
      muxErr = err;
    }
    await poolShutdown;
    if (muxErr) throw muxErr;

    return {
      frames: totalFrames,
      wallMs: Math.round(performance.now() - tStart),
      outputBytes: muxRes!.outputBytes,
      encoder: rc.encoder,
      blurMode: rc.blurMode,
      muxer: muxRes!.muxer,
      muxMs: muxRes!.muxMs,
      nvencEngines: rc.detectedNvencEngines,
      segments: segments.length,
      workers: effectiveWorkers,
      gpuRenderer: segmentStats.find((s) => s?.gpuRenderer)?.gpuRenderer ?? '',
      segmentStats
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export async function createRenderer(options: RendererOptions): Promise<Renderer> {
  assertSupportedPlatform();
  validateOptions({
    entry: options.entry || 'about:blank', output: 'warm.mp4',
    width: options.width, height: options.height, fps: options.fps, duration: 1,
    subframes: options.subframes, shutter: options.shutter, blurMode: options.blurMode,
    workers: options.workers, seek: options.seek, atlas: options.atlas,
    encoder: options.encoder, preset: options.preset, qp: options.qp, crf: options.crf, ffmpegPath: options.ffmpegPath
  });

  const initialUrl = options.entry ? resolveEntryUrl(options.entry) : '';
  if (options.atlas && initialUrl && !initialUrl.startsWith('file:')) {
    throw new Error('--atlas needs a local file entry: the atlas page must be able to script every copy of the page.');
  }
  const rc = resolveRuntimeConfig(options);
  await ensureElectronRuntime();
  const electronBin = resolveElectronBinary();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-warm-'));
  let jobCounter = 0;
  let closed = false;
  let pool: PersistentPool;
  try {
    pool = await createPersistentPool({
      electronBin, url: initialUrl, width: options.width, height: options.height, fps: options.fps,
      subframes: rc.subframes, seekMode: options.seek ?? 'auto', atlas: Boolean(options.atlas),
      blurMode: rc.blurMode, shutter: rc.shutter, encoder: rc.encoder, preset: rc.preset, qp: rc.qp,
      ditherSeed: DITHER_SEED, chromiumArgs: GPU_RASTER_ARGS, workers: rc.requestedWorkers,
      tmpDir, waitReady: true
    });
  } catch (err) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    throw err;
  }

  let activeUrl = initialUrl;

  return {
    get workers() { return pool.workerCount; },
    get encoder() { return rc.encoder; },
    get blurMode() { return rc.blurMode; },
    get nvencEngines() { return rc.detectedNvencEngines; },
    get gpuRenderer() { return pool.gpuRenderer; },
    async render(job: RendererJobOptions): Promise<RenderResult> {
      if (closed) throw new Error('Renderer has been closed');
      const tStart = performance.now();
      if (!job.output || typeof job.output !== 'string') throw new Error('Missing required option: output (path to output .mp4 file).');
      if (typeof job.duration !== 'number' || !Number.isFinite(job.duration) || job.duration <= 0) {
        throw new Error(`Invalid duration (${job.duration}): duration must be a positive number of seconds.`);
      }
      const segmentSeconds = job.segmentSeconds ?? 2;
      if (typeof segmentSeconds !== 'number' || !Number.isFinite(segmentSeconds) || segmentSeconds <= 0) {
        throw new Error(`Invalid segmentSeconds (${segmentSeconds}): segmentSeconds must be a positive number.`);
      }
      const jobUrl = job.entry ? resolveEntryUrl(job.entry) : activeUrl;
      if (!jobUrl) throw new Error('Missing required option: entry (specify in createRenderer() or renderer.render()).');
      if (options.atlas && !jobUrl.startsWith('file:')) {
        throw new Error('--atlas needs a local file entry: the atlas page must be able to script every copy of the page.');
      }
      activeUrl = jobUrl;

      const totalFramesEst = Math.max(1, Math.round(job.duration * options.fps));
      const useMemoryMux = shouldUseMemoryMux(rc.encoder, options.width, options.height, totalFramesEst);
      const ffmpegBin = useMemoryMux ? rc.ffmpegBin : (rc.ffmpegBin || resolveFfmpeg(options.ffmpegPath));
      const jobTmpDir = path.join(tmpDir, `job-${++jobCounter}`);
      fs.mkdirSync(jobTmpDir, { recursive: true });
      try {
        const { totalFrames, segments } = buildSegments({
          duration: job.duration, fps: options.fps, segmentSeconds,
          blurMode: rc.blurMode, subframes: rc.subframes, shutter: rc.shutter,
          width: options.width, height: options.height, encoder: rc.encoder,
          qp: rc.qp, crf: rc.crf, ffmpegBin, tmpDir: jobTmpDir, useMemoryMux
        });
        const res = await pool.runJob({
          url: jobUrl, seekMode: job.seek ?? options.seek ?? 'auto', segments,
          onProgress: job.onProgress, signal: job.signal, shutdownWhenIdle: false
        });
        const outPath = path.resolve(job.output);
        const muxRes = await muxOutput({
          avccSegments: res.avccSegments, segments, segmentStats: res.stats,
          width: options.width, height: options.height, fps: options.fps,
          outputPath: outPath, tmpDir: jobTmpDir, ffmpegBin, ffmpegPathOpt: options.ffmpegPath
        });
        return {
          frames: totalFrames,
          wallMs: Math.round(performance.now() - tStart),
          outputBytes: muxRes.outputBytes,
          encoder: rc.encoder,
          blurMode: rc.blurMode,
          muxer: muxRes.muxer,
          muxMs: muxRes.muxMs,
          nvencEngines: rc.detectedNvencEngines,
          segments: segments.length,
          workers: Math.min(pool.workerCount, segments.length),
          gpuRenderer: res.stats.find((s) => s?.gpuRenderer)?.gpuRenderer ?? pool.gpuRenderer,
          segmentStats: res.stats
        };
      } finally {
        try { fs.rmSync(jobTmpDir, { recursive: true, force: true }); } catch {}
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await pool.close();
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  };
}

export { DITHER_SEED, shutterTimes, resolveFfmpeg } from './env.js';
export { writeFaststartMp4, annexBToAvccSegment, type AvccSegment, type FaststartMp4Options } from './mp4-muxer.js';
export type { SegmentStats } from './pool.js';
