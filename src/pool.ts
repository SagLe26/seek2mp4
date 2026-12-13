import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { electronDir, killProcessTree } from './env.js';

const EVENT_PREFIX = '__SEEK2MP4_EVENT__ ';

export interface SegmentJob {
  index: number;
  startFrame: number;
  frames: number;
  times: number[];
  outputPath: string;
  ffmpegArgs: string[];
}

/** Per-segment timings and counters reported by the worker that rendered the segment. */
export interface SegmentStats {
  segIndex: number;
  /** Index of the worker process that rendered this segment. */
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
   * Readback latency summed over frames: from queuing a frame's YUV readback until it reached
   * the CPU. Readbacks overlap with capture, so this is not part of runMs.
   */
  readMs: number;
  /** Per-segment setup and teardown outside the capture loop (reset, warmup, finish). */
  overheadMs: number;
  /** Time from the last frame to ffmpeg finishing the segment file. */
  drainMs: number;
  totalMs: number;
  gpuRenderer: string;
}

export interface PoolOptions {
  electronBin: string;
  url: string;
  width: number;
  height: number;
  subframes: number;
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
  // Segments dispatched to this worker that have not reported seg-done yet.
  pendingSegs: Set<number>;
}

export async function runWorkerPool(opts: PoolOptions): Promise<SegmentStats[]> {
  const { segments, workers, tmpDir, signal } = opts;
  if (segments.length === 0) return [];
  if (signal?.aborted) throw new Error('Render aborted');

  const totalFrames = segments.reduce((sum, s) => sum + s.frames, 0);
  const segFrameProgress = new Array<number>(segments.length).fill(0);
  const results = new Array<SegmentStats>(segments.length);
  let completedSegs = 0;

  // Longest-processing-time-first queue (most frames first, tie-break by segment index).
  const queue = [...segments].sort((a, b) => (b.frames - a.frames) || (a.index - b.index));
  const workerCount = Math.max(1, Math.min(workers, segments.length));
  const ipcToken = crypto.randomBytes(16).toString('hex');
  const workerScript = path.join(electronDir(), 'worker.cjs');

  const slots: WorkerSlot[] = [];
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
      if (!slot.exited && slot.proc.pid) {
        killProcessTree(slot.proc.pid);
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

  const dispatchNext = (slot: WorkerSlot) => {
    if (aborted || !slot.ready || !slot.sock || slot.busy) return;
    const job = queue.shift();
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
        ffmpegArgs: job.ffmpegArgs
      }) + '\n'
    );
  };

  // Sockets are bound to the slot whose process opened them (by workerId), never by arrival
  // order: workers connect in a nondeterministic order, and a crossed binding sends one
  // process's commands (including shutdown) to another.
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
    opts.onProgress(done, totalFrames);
  };

  for (let i = 0; i < workerCount; i++) {
    const userDataDir = path.join(tmpDir, `ud-${i}`);
    fs.mkdirSync(userDataDir, { recursive: true });
    const cfgPath = path.join(tmpDir, `worker-${i}.json`);
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        url: opts.url,
        W: opts.width,
        H: opts.height,
        sub: opts.subframes,
        ditherSeed: opts.ditherSeed,
        chromiumArgs: opts.chromiumArgs,
        userDataDir,
        ipcPort,
        ipcToken,
        workerId: i,
        parentPid: process.pid,
        maxInFlight: 2
      })
    );

    const proc = spawn(opts.electronBin, [workerScript], {
      env: { ...process.env, SEEK2MP4_CFG: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    const slot: WorkerSlot = {
      id: i,
      proc,
      sock: null,
      ready: false,
      busy: false,
      shuttingDown: false,
      exited: false,
      stderr: '',
      ffmpegPids: new Set(),
      pendingSegs: new Set()
    };
    slots.push(slot);
    const earlySock = pendingAuthSockets.get(i);
    if (earlySock) {
      pendingAuthSockets.delete(i);
      slot.sock = earlySock;
    }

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
            worker: i,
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
            gpuRenderer: String(ev.gpuRenderer || '')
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
          fail(new Error(ev.message || `Worker ${i} failed`));
        }
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      slot.stderr += chunk.toString('utf8');
      if (slot.stderr.length > 8192) slot.stderr = slot.stderr.slice(-8192);
    });

    proc.on('error', (err) => {
      slot.exited = true;
      fail(new Error(`Worker ${i} failed to start: ${err.message}`));
    });

    // 'close' fires after stdout is drained, so every seg-done this worker emitted is counted.
    proc.on('close', (code) => {
      slot.exited = true;
      if (aborted || completedSegs >= segments.length) return;
      const detail = slot.stderr.trim() ? `\nWorker stderr\n${slot.stderr.trim()}` : '';
      if (!slot.shuttingDown || code !== 0) {
        fail(new Error(`Worker ${i} exited unexpectedly with code ${code ?? -1}${detail}`));
      } else if (slot.pendingSegs.size > 0) {
        fail(new Error(`Worker ${i} shut down before finishing segment(s) ${[...slot.pendingSegs].join(', ')}${detail}`));
      } else if (slots.every((s) => s.exited)) {
        fail(new Error(`All workers exited but only ${completedSegs} of ${segments.length} segments completed`));
      }
    });
  }

  try {
    const out = await donePromise;
    // Give workers a brief moment to exit cleanly after shutdown, then clean up any stragglers.
    await Promise.race([
      Promise.all(slots.map((s) => s.exited ? Promise.resolve() : new Promise<void>((r) => s.proc.once('close', () => r())))),
      new Promise<void>((r) => setTimeout(r, 1500))
    ]);
    cleanup();
    return out;
  } catch (err) {
    signal?.removeEventListener('abort', onAbort);
    cleanup();
    throw fatalError || err;
  }
}
