import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { acquireCacheSet, type CacheLease, HTTP_CACHE_MAX_BYTES, linkProfileCaches, resolveCacheRoot } from './cache.js';
import { electronDir, killProcessTree } from './env.js';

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
  gpuRenderer: string;
  rawH264?: boolean;
}

export interface PoolOptions {
  electronBin: string;
  url: string;
  width: number;
  height: number;
  fps: number;
  subframes: number;
  seekMode?: string;
  /** Paint several subframes per Chromium paint (electron/atlas.html); see RenderOptions.atlas. */
  atlas?: boolean;
  blurMode?: 'subframe' | 'optical-flow';
  shutter?: number;
  encoder?: string;
  qp?: number;
  ditherSeed: number;
  chromiumArgs: string[];
  workers: number;
  tmpDir: string;
  segments: SegmentJob[];
  onProgress?: (completedFrames: number, totalFrames: number) => void;
  signal?: AbortSignal;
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
  ffmpegPids: Set<number>;
  pendingSegs: Set<number>;
}

function buildContiguousQueues(segments: SegmentJob[], workerCount: number): SegmentJob[][] {
  const ordered = [...segments].sort((a, b) => a.index - b.index);
  const queues: SegmentJob[][] = Array.from({ length: workerCount }, () => []);
  const totalFrames = ordered.reduce((s, j) => s + j.frames, 0);
  let idx = 0;
  let remainingFrames = totalFrames;
  for (let w = 0; w < workerCount; w++) {
    const remainingWorkers = workerCount - w;
    const remainingSegs = ordered.length - idx;
    if (remainingSegs <= 0) break;
    if (w === workerCount - 1) {
      while (idx < ordered.length) queues[w].push(ordered[idx++]);
      break;
    }
    const target = remainingFrames / remainingWorkers;
    let acc = 0;
    // Always assign at least 1 segment per worker while reserving >= 1 segment for each remaining worker.
    while (idx < ordered.length && (ordered.length - idx) > (remainingWorkers - 1)) {
      const next = ordered[idx];
      if (queues[w].length > 0 && acc + next.frames > target && Math.abs(acc - target) <= Math.abs(acc + next.frames - target)) {
        break;
      }
      queues[w].push(next);
      acc += next.frames;
      remainingFrames -= next.frames;
      idx++;
      if (acc >= target) break;
    }
  }
  return queues;
}

// With >= 2 workers and subframes >= 3, a single Chromium GPU/Browser host saturates;
// per-worker processes cut 8s sub=8 wall from ~4.8s to ~3.85s (w=4) and beat shared
// down to sub=3 (~2.35s vs ~2.74s), while sub<=2 stays faster on the shared host.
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
  return opts.subframes < 3;
}

export interface PoolResult {
  stats: SegmentStats[];
  shutdown: Promise<void>;
}

export async function runWorkerPool(opts: PoolOptions): Promise<PoolResult> {
  const { segments, workers, tmpDir, signal } = opts;
  if (segments.length === 0) return { stats: [], shutdown: Promise.resolve() };
  if (signal?.aborted) throw new Error('Render aborted');

  const totalFrames = segments.reduce((sum, s) => sum + s.frames, 0);
  const segFrameProgress = new Array<number>(segments.length).fill(0);
  const results = new Array<SegmentStats>(segments.length);
  let completedSegs = 0;

  const workerCount = Math.max(1, Math.min(workers, segments.length));
  // Partition segments into contiguous per-worker queues so sequential media decoders stay
  // on contiguous GOPs without wasted keyframe seeks, stealing from the tail of the fullest
  // remaining queue if a worker finishes early.
  const workerQueues = buildContiguousQueues(segments, workerCount);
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

  // Each Electron process gets a fresh profile whose cache folders link to a locked cache set
  // (see cache.ts). The set is released only once that process has exited, so two Chromium
  // instances never use the same cache folders.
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
      if (proc.pid === undefined) lease.release();  // Never started.
    });
  };

  const slots: WorkerSlot[] = [];
  const procs = new Set<ChildProcess>();
  let aborted = false;
  let fatalError: Error | null = null;
  let resolveAll!: (res: SegmentStats[]) => void;
  let rejectAll!: (err: Error) => void;
  const donePromise = new Promise<SegmentStats[]>((res, rej) => {
    resolveAll = res;
    rejectAll = rej;
  });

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

  const cleanup = () => {
    try { server.close(); } catch {}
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

  const fail = (err: Error) => {
    if (aborted) return;
    aborted = true;
    fatalError = err;
    cleanup();
    rejectAll(err);
  };

  const onAbort = () => fail(new Error('Render aborted'));
  signal?.addEventListener('abort', onAbort, { once: true });

  const takeNextJob = (workerId: number): SegmentJob | undefined => {
    const own = workerQueues[workerId];
    if (own && own.length > 0) return own.shift();
    let bestIdx = -1;
    let bestFrames = 0;
    for (let j = 0; j < workerQueues.length; j++) {
      const q = workerQueues[j];
      if (!q || q.length === 0) continue;
      const rem = q.reduce((s, seg) => s + seg.frames, 0);
      if (rem > bestFrames) {
        bestFrames = rem;
        bestIdx = j;
      }
    }
    if (bestIdx !== -1) return workerQueues[bestIdx].pop();
    return undefined;
  };

  const dispatchNext = (slot: WorkerSlot) => {
    if (aborted || !slot.ready || !slot.sock || slot.busy) return;
    const job = takeNextJob(slot.id);
    if (!job) {
      slot.shuttingDown = true;
      try { slot.sock.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch {}
      return;
    }
    slot.busy = true;
    slot.pendingSegs.add(job.index);
    slot.sock.write(
      JSON.stringify({
        type: 'segment',
        segIndex: job.index,
        frames: job.frames,
        times: job.times,
        ffmpegArgs: job.ffmpegArgs,
        ...(job.rawH264Path ? { rawH264Path: job.rawH264Path } : {})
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

  const emitProgress = () => {
    if (!opts.onProgress) return;
    const done = segFrameProgress.reduce((a, b) => a + b, 0);
    opts.onProgress(Math.min(done, totalFrames), totalFrames);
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
          dispatchNext(slot);
        } else if (ev.type === 'ffmpeg' && typeof ev.pid === 'number') {
          slot.ffmpegPids.add(ev.pid);
        } else if (ev.type === 'progress' && typeof ev.segIndex === 'number' && typeof ev.frame === 'number') {
          segFrameProgress[ev.segIndex] = ev.frame;
          emitProgress();
        } else if (ev.type === 'seg-captured') {
          slot.busy = false;
          dispatchNext(slot);
        } else if (ev.type === 'seg-done' && typeof ev.segIndex === 'number') {
          slot.pendingSegs.delete(ev.segIndex);
          const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
          results[ev.segIndex] = {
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
            gpuRenderer: String(ev.gpuRenderer || ''),
            ...(ev.rawH264 ? { rawH264: true } : {})
          };
          segFrameProgress[ev.segIndex] = ev.frames;
          emitProgress();
          completedSegs++;
          if (completedSegs === segments.length && !aborted) {
            aborted = true;
            signal?.removeEventListener('abort', onAbort);
            try { server.close(); } catch {}
            for (const s of slots) {
              try { s.sock?.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch {}
            }
            resolveAll(results);
          }
        } else if (ev.type === 'error') {
          fail(new Error(ev.message || `Worker ${targetId} failed`));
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
      fail(new Error(`Worker ${hostedIds[0]} failed to start: ${err.message}`));
    });

    proc.on('close', (code) => {
      for (const id of hostedIds) if (slots[id]) slots[id].exited = true;
      if (aborted || completedSegs >= segments.length) return;
      const firstSlot = slots[hostedIds[0]];
      const detail = firstSlot?.stderr.trim() ? `\nWorker stderr\n${firstSlot.stderr.trim()}` : '';
      const anyNotShuttingDown = hostedIds.some((id) => slots[id] && !slots[id].shuttingDown);
      const pendingList = hostedIds.flatMap((id) => (slots[id] ? [...slots[id].pendingSegs] : []));
      if (anyNotShuttingDown || code !== 0) {
        fail(new Error(`Worker ${hostedIds[0]} exited unexpectedly with code ${code ?? -1}${detail}`));
      } else if (pendingList.length > 0) {
        fail(new Error(`Worker ${hostedIds[0]} shut down before finishing segment(s) ${pendingList.join(', ')}${detail}`));
      } else if (slots.every((s) => s.exited)) {
        fail(new Error(`All workers exited but only ${completedSegs} of ${segments.length} segments completed`));
      }
    });
  };

  if (useSharedHost) {
    const workerIds = Array.from({ length: workerCount }, (_, i) => i);
    const userDataDir = path.join(tmpDir, 'electron-host');
    const profile = prepareProfile(userDataDir, workerIds);
    const cfgPath = path.join(tmpDir, 'cfg-host.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        url: opts.url,
        W: opts.width,
        H: opts.height,
        fps: opts.fps,
        sub: opts.subframes,
        seekMode: opts.seekMode || 'auto',
        atlas: Boolean(opts.atlas),
        blurMode: opts.blurMode || 'subframe',
        shutter: opts.shutter ?? 0.5,
        encoder: opts.encoder || 'nvenc',
        qp: opts.qp ?? 14,
        ditherSeed: opts.ditherSeed,
        chromiumArgs: profile.chromiumArgs,
        persistentCache: profile.persistentCache,
        userDataDir,
        ipcPort,
        ipcToken,
        workerId: 0,
        workerIds,
        parentPid: process.pid
      })
    );
    const proc = spawn(opts.electronBin, [workerScript], {
      env: { ...process.env, SEEK2MP4_CFG: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    releaseCacheOnExit(proc, profile.lease);
    for (const id of workerIds) {
      const slot: WorkerSlot = {
        id, proc, sock: null, ready: false, busy: false, shuttingDown: false,
        exited: false, stderr: '', ffmpegPids: new Set(), pendingSegs: new Set()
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
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          url: opts.url,
          W: opts.width,
          H: opts.height,
          fps: opts.fps,
          sub: opts.subframes,
          seekMode: opts.seekMode || 'auto',
          atlas: Boolean(opts.atlas),
          blurMode: opts.blurMode || 'subframe',
          shutter: opts.shutter ?? 0.5,
          encoder: opts.encoder || 'nvenc',
          qp: opts.qp ?? 14,
          ditherSeed: opts.ditherSeed,
          chromiumArgs: profile.chromiumArgs,
          persistentCache: profile.persistentCache,
          userDataDir,
          ipcPort,
          ipcToken,
          workerId: i,
          workerIds: [i],
          parentPid: process.pid
        })
      );
      const proc = spawn(opts.electronBin, [workerScript], {
        env: { ...process.env, SEEK2MP4_CFG: cfgPath },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      releaseCacheOnExit(proc, profile.lease);
      const slot: WorkerSlot = {
        id: i, proc, sock: null, ready: false, busy: false, shuttingDown: false,
        exited: false, stderr: '', ffmpegPids: new Set(), pendingSegs: new Set()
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

  try {
    const stats = await donePromise;
    // Overlap graceful Electron shutdown (capped at 400 ms) with the caller's ffmpeg mux.
    const shutdown = Promise.race([
      Promise.all([...procs].map((p) => p.exitCode !== null ? Promise.resolve() : new Promise<void>((r) => p.once('close', () => r())))),
      new Promise<void>((r) => setTimeout(r, 400))
    ]).then(() => {
      cleanup();
    });
    return { stats, shutdown };
  } catch (err) {
    signal?.removeEventListener('abort', onAbort);
    cleanup();
    throw fatalError || err;
  }
}
