import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { acquireCacheSet, type CacheLease, HTTP_CACHE_MAX_BYTES, linkProfileCaches, resolveCacheRoot } from './cache.js';
import { electronDir, killProcessTree } from './env.js';
import { defaultQpFor } from './qp.js';
import type { AvccSegment } from './mp4-muxer.js';

const EVENT_PREFIX = '__SEEK2MP4_EVENT__ ';

export interface SegmentJob {
  index: number;
  startFrame: number;
  frames: number;
  times: number[];
  outputPath: string;
  rawH264Path?: string;
  ffmpegArgs: string[];
}

/** Per-segment timings and counters reported by the worker that rendered the segment. */
export interface SegmentStats {
  segIndex: number;
  /** Index of the worker slot that rendered this segment. */
  worker: number;
  frames: number;
  subframes: number;
  /** Capture rewinds (a subframe re-requested after a stale or out-of-order paint). */
  rewinds: number;
  captureGaps: number;
  staleCaptures: number;
  /** Paints whose embedded frame marker disagreed with the expected subframe (then re-checked). */
  markerDisagreements: number;
  /** Capture loop time, from the first seek to the last subframe accumulated. */
  runMs: number;
  /** Mean time the page's window.seek(t) call took per subframe. */
  seekAvgMs: number;
  /** CPU time spent issuing the accumulation draws (not GPU execution time). */
  accumMs: number;
  /**
   * Readback/encode latency summed over frames. Overlaps with capture, so not part of runMs.
   */
  readMs: number;
  /** Per-segment setup and teardown outside the capture loop (reset, warmup, finish). */
  overheadMs: number;
  /** Time from the last frame to encoder finishing the segment file. */
  drainMs: number;
  totalMs: number;
  /** Segment dispatch timestamp relative to job start (ms). */
  startMs: number;
  /** Capture completion timestamp relative to job start (ms). */
  captureEndMs: number;
  /** Full segment completion timestamp including encoder drain relative to job start (ms). */
  endMs: number;
  /** Worker idle gap before starting this segment (ms; 0 for the worker's first segment). */
  idleBeforeMs: number;
  /** Per-frame capture durations in milliseconds (0-based frame index within this segment). */
  frameMs: number[];
  gpuRenderer: string;
  rawH264?: boolean;
  inMemoryAvcc?: boolean;
}

export interface PersistentPoolOptions {
  electronBin: string;
  url: string;
  width: number;
  height: number;
  fps: number;
  subframes: number;
  seekMode?: string;
  atlas?: boolean;
  compositeTransforms?: boolean;
  blurMode?: 'subframe' | 'optical-flow';
  shutter?: number;
  encoder?: string;
  preset?: 'fast' | 'balanced' | 'quality';
  qp?: number;
  ditherSeed: number;
  chromiumArgs: string[];
  workers: number;
  tmpDir: string;
  waitReady?: boolean;
}

export interface DirectChunkRecord {
  segIndex: number;
  chunkIdx: number;
  shmName: string;
  /** Core v4.2: byte offset of this chunk inside the single per-segment SHM; undefined = legacy per-chunk SHM. */
  shmOffset?: number;
  mdatBytes: number;
  sps: Buffer;
  pps: Buffer;
  sampleSizes: Uint32Array;
  syncSamples: Uint32Array;
}

export interface DirectSegmentRecord {
  segIndex: number;
  outMode: 1 | 2 | 3;
  sps: Buffer;
  pps: Buffer;
  sampleSizes: Uint32Array;
  syncSamples: Uint32Array;
  mdatBytes: number;
  directPath?: string;
  directEndOffset?: number;
  shmName?: string;
  chunkCount?: number;
}

export type DirectStreamConfig =
  | {
      mode: 'direct-file';
      outputPath: string;
      reserveBytes: number;
      shmPrefix: string;
      spillDir: string;
      maxShmBytes: number;
      estBytesPerFrame: number;
    }
  | {
      mode: 'fmp4-shm';
      shmPrefix: string;
      chunkFrames?: number;
    };

export interface PoolJobOptions {
  url: string;
  seekMode?: string;
  segments: SegmentJob[];
  directStream?: DirectStreamConfig;
  onSegmentDone?: (seg: DirectSegmentRecord) => void;
  onLiveChunk?: (chunk: DirectChunkRecord) => void;
  onProgress?: (completedFrames: number, totalFrames: number) => void;
  signal?: AbortSignal;
  shutdownWhenIdle?: boolean;
}

export interface PoolJobResult {
  stats: SegmentStats[];
  avccSegments: Array<AvccSegment | undefined>;
  directSegments: Array<DirectSegmentRecord | undefined>;
  headLastSegIndex: number;
  headEndOffset: number;
}

export interface PersistentPool {
  readonly workerCount: number;
  readonly gpuRenderer: string;
  runJob(job: PoolJobOptions): Promise<PoolJobResult>;
  releaseShm(names?: string[]): void;
  close(): Promise<void>;
}

export interface PoolOptions extends PersistentPoolOptions {
  segments: SegmentJob[];
  directStream?: DirectStreamConfig;
  onSegmentDone?: (seg: DirectSegmentRecord) => void;
  onProgress?: (completedFrames: number, totalFrames: number) => void;
  signal?: AbortSignal;
}

export interface PoolResult extends PoolJobResult {
  releaseShm(names?: string[]): void;
  finishShutdown(): Promise<void>;
  shutdown: Promise<void>;
}

interface WorkerSlot {
  id: number;
  proc: ChildProcess;
  sock: net.Socket | null;
  ready: boolean;
  busy: boolean;
  shuttingDown: boolean;
  exited: boolean;
  stderr: string;
  gpuRenderer: string;
  ffmpegPids: Set<number>;
  pendingSegs: Set<number>;
}

export interface SharedSchedule {
  pendingQueue: SegmentJob[];
  headSegSet: Set<number>;
  headFirstSegIndex: number;
  headLastSegIndex: number;
}

/**
 * Shared dynamic FIFO segment queue ordered by segment index.
 * - No worker sits idle while any segment remains unstarted.
 * - Every worker receives strictly increasing segment indices (no backward virtual-time rewinds).
 * - In direct-file mode:
 *   - workerCount === 1: worker 0 writes every segment directly to outputPath (zero SHM copies).
 *   - workerCount > 1: whichever worker claims the first segment writes it directly to outputPath
 *     at reserveBytes (closeDirect = true); all later segments use the normal SHM/spill path and
 *     are appended in order after headEndOffset in finalizeDirectMp4().
 */
export function createSharedSchedule(
  segments: SegmentJob[],
  workerCount: number,
  directFile: boolean
): SharedSchedule {
  const pendingQueue = [...segments].sort((a, b) => a.index - b.index);
  const headSegSet = new Set<number>();
  let headFirstSegIndex = -1;
  let headLastSegIndex = -1;
  if (directFile && pendingQueue.length > 0) {
    headFirstSegIndex = pendingQueue[0].index;
    if (workerCount <= 1) {
      for (const seg of pendingQueue) {
        headSegSet.add(seg.index);
        headLastSegIndex = seg.index;
      }
    } else {
      headSegSet.add(headFirstSegIndex);
      headLastSegIndex = headFirstSegIndex;
    }
  }
  return { pendingQueue, headSegSet, headFirstSegIndex, headLastSegIndex };
}

export function shouldUseSharedHost(opts: {
  workerCount: number;
  subframes: number;
  hasNativeAddon: boolean;
  backend?: string;
  multiProcessEnv?: string;
}): boolean {
  if (opts.workerCount <= 1) return false;
  if (String(opts.backend || '').toLowerCase() === 'webgl') return false;
  if (!opts.hasNativeAddon) return false;
  const mp = String(opts.multiProcessEnv ?? '');
  if (mp === '1') return false;
  if (mp === '0') return true;
  // Multi-process by default for workerCount >= 2: shared-host serializes all workers on one
  // CrGpuMain thread, slowing heavy canvas pages by ~40% warm (motion-reel w=2: 10.08 -> 6.10 s,
  // w=4: 9.85 -> 5.70 s) while video/DOM warm times are within 0.0-0.4%.
  return false;
}

function readUint32ArrayLE(buf: Buffer): Uint32Array {
  const count = Math.floor(buf.length / 4);
  const out = new Uint32Array(count);
  for (let i = 0; i < count; i++) out[i] = buf.readUInt32LE(i * 4);
  return out;
}

interface ActiveJobState {
  segments: SegmentJob[];
  activeWorkers: number;
  totalFrames: number;
  pendingQueue: SegmentJob[];
  directStream?: DirectStreamConfig;
  headSegSet: Set<number>;
  headFirstSegIndex: number;
  headLastSegIndex: number;
  headEndOffset: number;
  tailShmEstBytes: number;
  jobStartMs: number;
  segTiming: Map<number, { startMs: number; captureEndMs: number; endMs: number; idleBeforeMs: number }>;
  workerLastCapEndMs: Map<number, number>;
  workerActiveSeg: Map<number, number>;
  segDirectTarget: Map<number, string>;
  segFrameProgress: number[];
  results: SegmentStats[];
  avccSegments: Array<AvccSegment | undefined>;
  directSegments: Array<DirectSegmentRecord | undefined>;
  completedSegs: number;
  shutdownWhenIdle: boolean;
  onSegmentDone?: (seg: DirectSegmentRecord) => void;
  onLiveChunk?: (chunk: DirectChunkRecord) => void;
  onProgress?: (completedFrames: number, totalFrames: number) => void;
  resolve: (res: PoolJobResult) => void;
  reject: (err: Error) => void;
  settled: boolean;
  cleanupAbort: () => void;
}

export async function createPersistentPool(opts: PersistentPoolOptions): Promise<PersistentPool> {
  const { tmpDir } = opts;
  const workerCount = Math.max(1, opts.workers);
  const ipcToken = crypto.randomBytes(16).toString('hex');
  const workerScript = path.join(electronDir(), 'worker.cjs');
  const addonPath = path.resolve(electronDir(), '..', 'native', 'seek2mp4_gpu.node');
  const useSharedHost = shouldUseSharedHost({
    workerCount,
    subframes: opts.subframes,
    hasNativeAddon: fs.existsSync(addonPath),
    backend: process.env.SEEK2MP4_BACKEND,
    multiProcessEnv: process.env.SEEK2MP4_MULTI_PROCESS
  });

  const cacheRoot = resolveCacheRoot();
  const prepareProfile = (userDataDir: string, slotIds: number[]) => {
    fs.mkdirSync(userDataDir, { recursive: true });
    let lease: CacheLease | null = cacheRoot ? acquireCacheSet(cacheRoot) : null;
    if (lease && !linkProfileCaches(userDataDir, lease.dir, slotIds)) {
      lease.release();
      lease = null;
    }
    return {
      lease,
      persistentCache: Boolean(lease),
      chromiumArgs: lease
        ? [...opts.chromiumArgs, `--disk-cache-size=${HTTP_CACHE_MAX_BYTES}`]
        : opts.chromiumArgs
    };
  };
  const releaseCacheOnExit = (proc: ChildProcess, lease: CacheLease | null) => {
    if (!lease) return;
    proc.once('close', () => lease.release());
    proc.on('error', () => {
      if (proc.pid === undefined) lease.release();
    });
  };

  const slots: WorkerSlot[] = [];
  const procs = new Set<ChildProcess>();
  let closed = false;
  let poolFatal: Error | null = null;
  let currentUrl = opts.url || '';
  let currentSeekMode = opts.seekMode || 'auto';
  let activeJob: ActiveJobState | null = null;
  let navWaiters: Map<number, () => void> | null = null;
  let readyWaiters: Array<() => void> = [];
  let detectedGpuRenderer = '';

  // 1. JSON control IPC server
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const ipcPort = typeof addr === 'object' && addr ? addr.port : 0;

  // 2. Zero-disk binary AVCC segment receiver over localhost loopback
  const binServer = net.createServer((sock) => {
    sock.setNoDelay(true);
    const chunks: Buffer[] = [];
    let received = 0;
    let parsedHdr: {
      segIndex: number;
      spsLen: number;
      ppsLen: number;
      sampleSizesLen: number;
      syncSamplesLen: number;
      mdatLen: number;
      expectedTotal: number;
    } | null = null;

    sock.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      received += chunk.length;
      if (!parsedHdr && received >= 56) {
        const hdrAll = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, received);
        const tokenStr = hdrAll.subarray(0, 32).toString('ascii');
        if (tokenStr !== ipcToken) {
          sock.destroy();
          return;
        }
        const segIndex = hdrAll.readUInt32LE(32);
        const spsLen = hdrAll.readUInt32LE(36);
        const ppsLen = hdrAll.readUInt32LE(40);
        const sampleSizesLen = hdrAll.readUInt32LE(44);
        const syncSamplesLen = hdrAll.readUInt32LE(48);
        const mdatLen = hdrAll.readUInt32LE(52);
        parsedHdr = {
          segIndex,
          spsLen,
          ppsLen,
          sampleSizesLen,
          syncSamplesLen,
          mdatLen,
          expectedTotal: 56 + spsLen + ppsLen + sampleSizesLen + syncSamplesLen + mdatLen
        };
      }
      if (parsedHdr && received >= parsedHdr.expectedTotal) {
        const full = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, received);
        let o = 56;
        const sps = Buffer.from(full.subarray(o, o + parsedHdr.spsLen)); o += parsedHdr.spsLen;
        const pps = Buffer.from(full.subarray(o, o + parsedHdr.ppsLen)); o += parsedHdr.ppsLen;
        const sampleSizes = readUint32ArrayLE(full.subarray(o, o + parsedHdr.sampleSizesLen)); o += parsedHdr.sampleSizesLen;
        const syncSamples = readUint32ArrayLE(full.subarray(o, o + parsedHdr.syncSamplesLen)); o += parsedHdr.syncSamplesLen;
        const mdat = full.subarray(o, o + parsedHdr.mdatLen);
        if (activeJob && parsedHdr.segIndex >= 0 && parsedHdr.segIndex < activeJob.avccSegments.length) {
          activeJob.avccSegments[parsedHdr.segIndex] = { sps, pps, sampleSizes, syncSamples, mdat };
        }
        try { sock.end(Buffer.from([0x4b])); } catch {}
      }
    });
    sock.on('error', () => {});
  });
  await new Promise<void>((resolve, reject) => {
    binServer.once('error', reject);
    binServer.listen(0, '127.0.0.1', () => {
      binServer.removeListener('error', reject);
      resolve();
    });
  });
  const binAddr = binServer.address();
  const binPort = typeof binAddr === 'object' && binAddr ? binAddr.port : 0;

  const hardCleanup = () => {
    try { server.close(); } catch {}
    try { binServer.close(); } catch {}
    for (const slot of slots) {
      try { slot.sock?.destroy(); } catch {}
      for (const ffPid of slot.ffmpegPids) killProcessTree(ffPid);
      slot.ffmpegPids.clear();
    }
    for (const proc of procs) {
      if (proc.exitCode === null && proc.pid) {
        killProcessTree(proc.pid);
      }
    }
  };

  const failPool = (err: Error) => {
    if (poolFatal) return;
    poolFatal = err;
    closed = true;
    const job = activeJob;
    activeJob = null;
    if (job && !job.settled) {
      job.settled = true;
      job.cleanupAbort();
      job.reject(err);
    }
    while (readyWaiters.length > 0) {
      const fn = readyWaiters.shift();
      try { fn?.(); } catch {}
    }
    if (navWaiters) {
      const nw = navWaiters;
      navWaiters = null;
      for (const fn of nw.values()) { try { fn(); } catch {} }
    }
    hardCleanup();
  };

  const checkAllReady = () => {
    if (slots.length === workerCount && slots.every((s) => s.ready && s.sock)) {
      while (readyWaiters.length > 0) {
        const fn = readyWaiters.shift();
        try { fn?.(); } catch {}
      }
    }
  };

  const takeNextJob = (job: ActiveJobState): SegmentJob | undefined => job.pendingQueue.shift();

  const dispatchNext = (slot: WorkerSlot) => {
    if (closed || poolFatal || !activeJob || activeJob.settled || !slot.ready || !slot.sock || slot.busy) return;
    const seg = takeNextJob(activeJob);
    if (!seg) {
      if (activeJob.shutdownWhenIdle) {
        slot.shuttingDown = true;
        try { slot.sock.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch {}
      }
      return;
    }
    slot.busy = true;
    slot.pendingSegs.add(seg.index);
    const dispatchRel = Number((performance.now() - activeJob.jobStartMs).toFixed(2));
    const prevCapEnd = activeJob.workerLastCapEndMs.get(slot.id);
    const idleBeforeMs = prevCapEnd !== undefined ? Number(Math.max(0, dispatchRel - prevCapEnd).toFixed(2)) : 0;
    activeJob.segTiming.set(seg.index, { startMs: dispatchRel, captureEndMs: -1, endMs: -1, idleBeforeMs });
    activeJob.workerActiveSeg.set(slot.id, seg.index);
    let outMode = 0;
    let directTarget = '';
    let directOffset = -1;
    let closeDirect = true;
    const ds = activeJob.directStream;
    if (ds?.mode === 'direct-file') {
      if (activeJob.headSegSet.has(seg.index)) {
        outMode = 1;
        directTarget = ds.outputPath;
        directOffset = seg.index === activeJob.headFirstSegIndex ? ds.reserveBytes : -1;
        closeDirect = seg.index === activeJob.headLastSegIndex;
      } else {
        const segEst = seg.frames * ds.estBytesPerFrame;
        if (activeJob.tailShmEstBytes + segEst <= ds.maxShmBytes) {
          activeJob.tailShmEstBytes += segEst;
          outMode = 2;
          directTarget = `${ds.shmPrefix}-s${seg.index}`;
        } else {
          outMode = 1;
          directTarget = path.join(ds.spillDir, `tail-${seg.index}.avcc`);
          directOffset = 0;
          closeDirect = true;
        }
      }
      activeJob.segDirectTarget.set(seg.index, directTarget);
    } else if (ds?.mode === 'fmp4-shm') {
      const cf = Number(ds.chunkFrames) || 0;
      outMode = cf > 0 ? 3 : 2;
      directTarget = `${ds.shmPrefix}-s${seg.index}`;
      activeJob.segDirectTarget.set(seg.index, directTarget);
    }
    slot.sock.write(
      JSON.stringify({
        type: 'segment',
        segIndex: seg.index,
        activeWorkers: activeJob.activeWorkers,
        frames: seg.frames,
        times: seg.times,
        ffmpegArgs: seg.ffmpegArgs,
        reportProgress: Boolean(activeJob.onProgress),
        ...(seg.rawH264Path ? { rawH264Path: seg.rawH264Path } : {}),
        ...(outMode > 0 ? { outMode, directTarget, directOffset, closeDirect, ...(outMode === 3 && ds?.mode === 'fmp4-shm' ? { chunkFrames: Number(ds.chunkFrames) || 15 } : {}) } : {})
      }) + '\n'
    );
  };

  const pendingAuthSockets = new Map<number, net.Socket>();
  server.on('connection', (sock) => {
    sock.setNoDelay(true);
    sock.setEncoding('utf8');
    let buf = '';
    const onData = (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      sock.removeListener('data', onData);
      try {
        const msg = JSON.parse(line);
        const workerId = msg?.workerId;
        if (
          msg?.type === 'auth'
          && msg.token === ipcToken
          && Number.isInteger(workerId) && workerId >= 0 && workerId < workerCount
          && !pendingAuthSockets.has(workerId)
        ) {
          const target = slots[workerId];
          if (!target) {
            pendingAuthSockets.set(workerId, sock);
            return;
          }
          if (!target.sock && !target.exited) {
            target.sock = sock;
            checkAllReady();
            dispatchNext(target);
            return;
          }
        }
      } catch {}
      sock.destroy();
    };
    sock.on('data', onData);
    sock.on('error', () => {});
  });

  const emitProgress = (job: ActiveJobState) => {
    if (!job.onProgress) return;
    const done = job.segFrameProgress.reduce((a, b) => a + b, 0);
    job.onProgress(Math.min(done, job.totalFrames), job.totalFrames);
  };

  const attachHostProcess = (proc: ChildProcess, hostedIds: number[]) => {
    procs.add(proc);
    let outBuf = '';
    proc.stdout?.on('data', (chunk: Buffer) => {
      outBuf += chunk.toString('utf8');
      let nl = outBuf.indexOf('\n');
      while (nl !== -1) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        nl = outBuf.indexOf('\n');
        if (!line.startsWith(EVENT_PREFIX)) continue;
        let ev: any;
        try { ev = JSON.parse(line.slice(EVENT_PREFIX.length)); } catch { continue; }
        const targetId = (typeof ev.workerId === 'number' && slots[ev.workerId]) ? ev.workerId : hostedIds[0];
        const slot = slots[targetId];
        if (!slot) continue;

        if (ev.type === 'ready') {
          slot.ready = true;
          if (ev.gpuRenderer) {
            slot.gpuRenderer = String(ev.gpuRenderer);
            if (!detectedGpuRenderer) detectedGpuRenderer = slot.gpuRenderer;
          }
          checkAllReady();
          dispatchNext(slot);
        } else if (ev.type === 'navigated') {
          if (ev.gpuRenderer) {
            slot.gpuRenderer = String(ev.gpuRenderer);
            if (!detectedGpuRenderer) detectedGpuRenderer = slot.gpuRenderer;
          }
          const fn = navWaiters?.get(targetId);
          if (fn) {
            navWaiters!.delete(targetId);
            fn();
          }
        } else if (ev.type === 'ffmpeg' && typeof ev.pid === 'number') {
          slot.ffmpegPids.add(ev.pid);
        } else if (ev.type === 'progress' && activeJob && typeof ev.segIndex === 'number' && typeof ev.frame === 'number') {
          activeJob.segFrameProgress[ev.segIndex] = ev.frame;
          emitProgress(activeJob);
        } else if (ev.type === 'seg-captured') {
          if (activeJob) {
            const capRel = Number((performance.now() - activeJob.jobStartMs).toFixed(2));
            const capSegIdx = typeof ev.segIndex === 'number' ? ev.segIndex : activeJob.workerActiveSeg.get(targetId);
            if (typeof capSegIdx === 'number') {
              const rec = activeJob.segTiming.get(capSegIdx);
              if (rec && rec.captureEndMs < 0) rec.captureEndMs = capRel;
            }
            activeJob.workerLastCapEndMs.set(targetId, capRel);
          }
          slot.busy = false;
          dispatchNext(slot);
        } else if (ev.type === 'seg-chunk' && activeJob && activeJob.onLiveChunk && ev.chunk) {
          const c = ev.chunk;
          const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
          const rec: DirectChunkRecord = {
            segIndex: num(c.segIndex),
            chunkIdx: num(c.chunkIdx),
            shmName: String(c.shmName || ''),
            ...(typeof c.shmOffset === 'number' && Number.isFinite(c.shmOffset) && c.shmOffset >= 0 ? { shmOffset: c.shmOffset } : {}),
            mdatBytes: num(c.mdatBytes),
            sps: Buffer.from(String(c.spsBase64 || ''), 'base64'),
            pps: Buffer.from(String(c.ppsBase64 || ''), 'base64'),
            sampleSizes: readUint32ArrayLE(Buffer.from(String(c.sampleSizesBase64 || ''), 'base64')),
            syncSamples: readUint32ArrayLE(Buffer.from(String(c.syncSamplesBase64 || ''), 'base64'))
          };
          try { activeJob.onLiveChunk(rec); } catch (cbErr) { failPool(cbErr instanceof Error ? cbErr : new Error(String(cbErr))); }
        } else if (ev.type === 'seg-done' && activeJob && typeof ev.segIndex === 'number') {
          slot.pendingSegs.delete(ev.segIndex);
          const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
          const endRel = Number((performance.now() - activeJob.jobStartMs).toFixed(2));
          const timing = activeJob.segTiming.get(ev.segIndex);
          const startMs = timing ? timing.startMs : 0;
          const captureEndMs = timing ? (timing.captureEndMs >= 0 ? timing.captureEndMs : endRel) : endRel;
          if (timing) {
            timing.endMs = endRel;
            if (timing.captureEndMs < 0) timing.captureEndMs = endRel;
          }
          const frameMs: number[] = Array.isArray(ev.frameMs)
            ? ev.frameMs.map((v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0))
            : [];
          activeJob.results[ev.segIndex] = {
            segIndex: ev.segIndex,
            worker: targetId,
            frames: num(ev.frames),
            subframes: num(ev.subframes),
            rewinds: num(ev.rewinds),
            captureGaps: num(ev.captureGaps),
            staleCaptures: num(ev.rejectedStale),
            markerDisagreements: num(ev.markerDisagreements),
            runMs: num(ev.runMs),
            seekAvgMs: num(ev.seekAvgMs),
            accumMs: num(ev.accumMs),
            readMs: num(ev.readMs),
            overheadMs: Math.max(0, num(ev.preDrainTotalMs) - num(ev.runMs)),
            drainMs: num(ev.drainMs),
            totalMs: num(ev.totalMs),
            startMs,
            captureEndMs,
            endMs: endRel,
            idleBeforeMs: timing ? timing.idleBeforeMs : 0,
            frameMs,
            gpuRenderer: String(ev.gpuRenderer || ''),
            ...(ev.rawH264 ? { rawH264: true } : {}),
            ...(ev.inMemoryAvcc ? { inMemoryAvcc: true } : {})
          };
          if (ev.directMeta && (ev.directMeta.outMode === 1 || ev.directMeta.outMode === 2 || ev.directMeta.outMode === 3)) {
            const dm = ev.directMeta;
            const rec: DirectSegmentRecord = dm.outMode === 3
              ? {
                  segIndex: ev.segIndex,
                  outMode: 3,
                  sps: Buffer.alloc(0),
                  pps: Buffer.alloc(0),
                  sampleSizes: new Uint32Array(0),
                  syncSamples: new Uint32Array(0),
                  mdatBytes: num(dm.mdatBytes),
                  chunkCount: num(dm.chunkCount)
                }
              : {
                  segIndex: ev.segIndex,
                  outMode: dm.outMode === 1 ? 1 : 2,
                  sps: Buffer.from(String(dm.spsBase64 || ''), 'base64'),
                  pps: Buffer.from(String(dm.ppsBase64 || ''), 'base64'),
                  sampleSizes: readUint32ArrayLE(Buffer.from(String(dm.sampleSizesBase64 || ''), 'base64')),
                  syncSamples: readUint32ArrayLE(Buffer.from(String(dm.syncSamplesBase64 || ''), 'base64')),
                  mdatBytes: num(dm.mdatBytes),
                  ...(dm.outMode === 1 ? { directPath: activeJob.segDirectTarget.get(ev.segIndex), directEndOffset: num(dm.directEndOffset) } : {}),
                  ...(dm.outMode === 2 ? { shmName: String(dm.shmName || '') } : {})
                };
            activeJob.directSegments[ev.segIndex] = rec;
            if (ev.segIndex === activeJob.headLastSegIndex && rec.outMode === 1) {
              activeJob.headEndOffset = rec.directEndOffset ?? activeJob.headEndOffset;
            }
            if (activeJob.onSegmentDone) {
              try { activeJob.onSegmentDone(rec); } catch (cbErr) { failPool(cbErr instanceof Error ? cbErr : new Error(String(cbErr))); }
            }
          }
          if (!activeJob) continue;
          activeJob.segFrameProgress[ev.segIndex] = ev.frames;
          emitProgress(activeJob);
          activeJob.completedSegs++;
          if (activeJob.completedSegs === activeJob.segments.length && !activeJob.settled) {
            const finished = activeJob;
            activeJob = null;
            finished.settled = true;
            finished.cleanupAbort();
            if (finished.shutdownWhenIdle) {
              for (const s of slots) {
                s.shuttingDown = true;
                try { s.sock?.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch {}
              }
            }
            finished.resolve({
              stats: finished.results,
              avccSegments: finished.avccSegments,
              directSegments: finished.directSegments,
              headLastSegIndex: finished.headLastSegIndex,
              headEndOffset: finished.headEndOffset
            });
          }
        } else if (ev.type === 'error') {
          failPool(new Error(ev.message || `Worker ${targetId} failed`));
        }
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      const txt = chunk.toString('utf8');
      for (const id of hostedIds) {
        const s = slots[id];
        if (!s) continue;
        s.stderr += txt;
        if (s.stderr.length > 8192) s.stderr = s.stderr.slice(-8192);
      }
    });

    proc.on('error', (err) => {
      for (const id of hostedIds) if (slots[id]) slots[id].exited = true;
      failPool(new Error(`Worker ${hostedIds[0]} failed to start: ${err.message}`));
    });

    proc.on('close', (code) => {
      for (const id of hostedIds) if (slots[id]) slots[id].exited = true;
      if (closed || poolFatal) return;
      if (!activeJob && hostedIds.every((id) => slots[id]?.shuttingDown)) return;
      const firstSlot = slots[hostedIds[0]];
      const detail = firstSlot?.stderr.trim() ? `\nWorker stderr\n${firstSlot.stderr.trim()}` : '';
      const anyNotShuttingDown = hostedIds.some((id) => slots[id] && !slots[id].shuttingDown);
      const pendingList = hostedIds.flatMap((id) => (slots[id] ? [...slots[id].pendingSegs] : []));
      if (anyNotShuttingDown || code !== 0) {
        failPool(new Error(`Worker ${hostedIds[0]} exited unexpectedly with code ${code ?? -1}${detail}`));
      } else if (pendingList.length > 0) {
        failPool(new Error(`Worker ${hostedIds[0]} shut down before finishing segment(s) ${pendingList.join(', ')}${detail}`));
      } else if (activeJob && slots.every((s) => s.exited)) {
        failPool(new Error(`All workers exited but only ${activeJob.completedSegs} of ${activeJob.segments.length} segments completed`));
      }
    });
  };

  const buildCfg = (
    userDataDir: string,
    profile: { chromiumArgs: string[]; persistentCache: boolean },
    workerId: number,
    workerIds: number[]
  ) => ({
    url: currentUrl,
    W: opts.width,
    H: opts.height,
    fps: opts.fps,
    sub: opts.subframes,
    seekMode: currentSeekMode,
    atlas: Boolean(opts.atlas),
    compositeTransforms: opts.compositeTransforms !== false,
    blurMode: opts.blurMode || 'subframe',
    shutter: opts.shutter ?? 0.5,
    encoder: opts.encoder || 'nvenc',
    preset: opts.preset || 'balanced',
    qp: opts.qp ?? defaultQpFor(opts.encoder || 'nvenc'),
    ditherSeed: opts.ditherSeed,
    chromiumArgs: profile.chromiumArgs,
    persistentCache: profile.persistentCache,
    userDataDir,
    ipcPort,
    binPort,
    ipcToken,
    workerId,
    workerIds,
    parentPid: process.pid
  });

  if (useSharedHost) {
    const workerIds = Array.from({ length: workerCount }, (_, i) => i);
    const userDataDir = path.join(tmpDir, 'electron-host');
    const profile = prepareProfile(userDataDir, workerIds);
    const cfgPath = path.join(tmpDir, 'cfg-host.json');
    fs.writeFileSync(cfgPath, JSON.stringify(buildCfg(userDataDir, profile, 0, workerIds)));
    const proc = spawn(opts.electronBin, [workerScript], {
      env: { ...process.env, SEEK2MP4_CFG: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    releaseCacheOnExit(proc, profile.lease);
    for (const id of workerIds) {
      const slot: WorkerSlot = {
        id, proc, sock: null, ready: false, busy: false, shuttingDown: false,
        exited: false, stderr: '', gpuRenderer: '', ffmpegPids: new Set(), pendingSegs: new Set()
      };
      slots.push(slot);
      const earlySock = pendingAuthSockets.get(id);
      if (earlySock) {
        pendingAuthSockets.delete(id);
        slot.sock = earlySock;
      }
    }
    attachHostProcess(proc, workerIds);
  } else {
    for (let i = 0; i < workerCount; i++) {
      const userDataDir = path.join(tmpDir, `electron-${i}`);
      const profile = prepareProfile(userDataDir, [i]);
      const cfgPath = path.join(tmpDir, `cfg-${i}.json`);
      fs.writeFileSync(cfgPath, JSON.stringify(buildCfg(userDataDir, profile, i, [i])));
      const proc = spawn(opts.electronBin, [workerScript], {
        env: { ...process.env, SEEK2MP4_CFG: cfgPath },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      releaseCacheOnExit(proc, profile.lease);
      const slot: WorkerSlot = {
        id: i, proc, sock: null, ready: false, busy: false, shuttingDown: false,
        exited: false, stderr: '', gpuRenderer: '', ffmpegPids: new Set(), pendingSegs: new Set()
      };
      slots.push(slot);
      const earlySock = pendingAuthSockets.get(i);
      if (earlySock) {
        pendingAuthSockets.delete(i);
        slot.sock = earlySock;
      }
      attachHostProcess(proc, [i]);
    }
  }

  const waitAllReady = async (): Promise<void> => {
    if (poolFatal) throw poolFatal;
    if (slots.every((s) => s.ready && s.sock)) return;
    await new Promise<void>((resolve) => {
      readyWaiters.push(resolve);
      checkAllReady();
    });
    if (poolFatal) throw poolFatal;
  };

  if (opts.waitReady) {
    await waitAllReady();
  }

  // Same URL and seek mode still sends `navigate`: each worker then reloads only if its page holds
  // state that cannot rewind (virtual time already stepped), so warm/daemon re-renders of
  // rAF/timer pages start from t=0 like a cold render. Other pages skip the reload.
  const navigateAll = async (url: string, seekMode: string): Promise<void> => {
    await waitAllReady();
    currentUrl = url;
    currentSeekMode = seekMode;
    navWaiters = new Map();
    const promises: Promise<void>[] = [];
    for (const s of slots) {
      promises.push(new Promise<void>((res) => navWaiters!.set(s.id, res)));
      s.sock!.write(JSON.stringify({ type: 'navigate', url, seekMode }) + '\n');
    }
    await Promise.all(promises);
    navWaiters = null;
    if (poolFatal) throw poolFatal;
  };

  const runJob = async (jobOpts: PoolJobOptions): Promise<PoolJobResult> => {
    if (closed || poolFatal) throw poolFatal || new Error('Renderer pool is closed');
    if (activeJob) throw new Error('Renderer pool only supports one active render job at a time');
    if (jobOpts.segments.length === 0) {
      return { stats: [], avccSegments: [], directSegments: [], headLastSegIndex: -1, headEndOffset: 0 };
    }
    if (jobOpts.signal?.aborted) throw new Error('Render aborted');

    const nextSeek = jobOpts.seekMode || 'auto';
    if (jobOpts.url) {
      await navigateAll(jobOpts.url, nextSeek);
    }

    const totalFrames = jobOpts.segments.reduce((sum, s) => sum + s.frames, 0);
    const schedule = createSharedSchedule(
      jobOpts.segments,
      workerCount,
      jobOpts.directStream?.mode === 'direct-file'
    );

    return await new Promise<PoolJobResult>((resolve, reject) => {
      const onAbort = () => failPool(new Error('Render aborted'));
      jobOpts.signal?.addEventListener('abort', onAbort, { once: true });
      activeJob = {
        segments: jobOpts.segments,
        activeWorkers: Math.max(1, Math.min(workerCount, jobOpts.segments.length)),
        totalFrames,
        pendingQueue: schedule.pendingQueue,
        directStream: jobOpts.directStream,
        headSegSet: schedule.headSegSet,
        headFirstSegIndex: schedule.headFirstSegIndex,
        headLastSegIndex: schedule.headLastSegIndex,
        headEndOffset: jobOpts.directStream?.mode === 'direct-file' ? jobOpts.directStream.reserveBytes : 0,
        tailShmEstBytes: 0,
        jobStartMs: performance.now(),
        segTiming: new Map(),
        workerLastCapEndMs: new Map(),
        workerActiveSeg: new Map(),
        segDirectTarget: new Map(),
        segFrameProgress: new Array<number>(jobOpts.segments.length).fill(0),
        results: new Array<SegmentStats>(jobOpts.segments.length),
        avccSegments: new Array<AvccSegment | undefined>(jobOpts.segments.length).fill(undefined),
        directSegments: new Array<DirectSegmentRecord | undefined>(jobOpts.segments.length).fill(undefined),
        completedSegs: 0,
        shutdownWhenIdle: Boolean(jobOpts.shutdownWhenIdle),
        onSegmentDone: jobOpts.onSegmentDone,
        onLiveChunk: jobOpts.onLiveChunk,
        onProgress: jobOpts.onProgress,
        resolve,
        reject,
        settled: false,
        cleanupAbort: () => jobOpts.signal?.removeEventListener('abort', onAbort)
      };
      for (const s of slots) dispatchNext(s);
    });
  };

  const releaseShm = (names?: string[]): void => {
    const payload = JSON.stringify({ type: 'release-shm', ...(names ? { names } : {}) }) + '\n';
    for (const s of slots) {
      if (s.sock && !s.exited) {
        try { s.sock.write(payload); } catch {}
      }
    }
  };

  const close = async (): Promise<void> => {
    if (closed) {
      hardCleanup();
      return;
    }
    closed = true;
    for (const s of slots) {
      s.shuttingDown = true;
      try { s.sock?.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch {}
    }
    await Promise.race([
      Promise.all([...procs].map((p) => p.exitCode !== null ? Promise.resolve() : new Promise<void>((r) => p.once('close', () => r())))),
      new Promise<void>((r) => setTimeout(r, 400))
    ]);
    hardCleanup();
  };

  return {
    get workerCount() { return workerCount; },
    get gpuRenderer() { return detectedGpuRenderer; },
    runJob,
    releaseShm,
    close
  };
}

export async function runWorkerPool(opts: PoolOptions): Promise<PoolResult> {
  if (opts.segments.length === 0) {
    return {
      stats: [], avccSegments: [], directSegments: [], headLastSegIndex: -1, headEndOffset: 0,
      releaseShm: () => {}, finishShutdown: () => Promise.resolve(), shutdown: Promise.resolve()
    };
  }
  if (opts.signal?.aborted) throw new Error('Render aborted');

  const workerCount = Math.max(1, Math.min(opts.workers, opts.segments.length));
  const pool = await createPersistentPool({ ...opts, workers: workerCount, waitReady: false });
  const deferShutdown = Boolean(opts.directStream);
  try {
    const res = await pool.runJob({
      url: opts.url,
      seekMode: opts.seekMode,
      segments: opts.segments,
      directStream: opts.directStream,
      onSegmentDone: opts.onSegmentDone,
      onProgress: opts.onProgress,
      signal: opts.signal,
      shutdownWhenIdle: !deferShutdown
    });
    if (deferShutdown) {
      let closePromise: Promise<void> | null = null;
      const finishShutdown = () => {
        if (!closePromise) {
          pool.releaseShm();
          closePromise = pool.close();
        }
        return closePromise;
      };
      return { ...res, releaseShm: pool.releaseShm, finishShutdown, shutdown: Promise.resolve() };
    }
    const shutdown = pool.close();
    return { ...res, releaseShm: pool.releaseShm, finishShutdown: () => shutdown, shutdown };
  } catch (err) {
    await pool.close().catch(() => {});
    throw err;
  }
}
