import type { SegmentStats } from './pool.js';

export interface WorkerGanttSegment {
  segIndex: number;
  startMs: number;
  captureEndMs: number;
  endMs: number;
  frames: number;
}

export interface WorkerGanttRow {
  worker: number;
  segments: WorkerGanttSegment[];
}

export interface SlowFrameEntry {
  globalFrame: number;
  segIndex: number;
  localFrame: number;
  worker: number;
  ms: number;
}

export interface PoolTelemetry {
  idleWhileUnstartedMs: number;
  idleWhileUnstartedRatio: number;
  tailIdleMs: number;
  tailIdleRatio: number;
  workerGantt: WorkerGanttRow[];
  frameCount: number;
  frameP50Ms: number;
  frameP95Ms: number;
  frameP99Ms: number;
  frameMaxMs: number;
  segStartP50Ms: number;
  firstAfterIdleCount: number;
  firstAfterIdleP50Ms: number;
  slowestFrames: SlowFrameEntry[];
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function busyInRange(intervals: Array<[number, number]>, lo: number, hi: number): number {
  if (hi <= lo || intervals.length === 0) return 0;
  const clipped = intervals
    .map(([a, b]): [number, number] => [Math.max(lo, a), Math.min(hi, b)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let sum = 0;
  let curA = -1;
  let curB = -1;
  for (const [a, b] of clipped) {
    if (a > curB) {
      if (curB > curA) sum += curB - curA;
      curA = a;
      curB = b;
    } else if (b > curB) {
      curB = b;
    }
  }
  if (curB > curA) sum += curB - curA;
  return sum;
}

export function computePoolTelemetry(segmentStats: SegmentStats[], workers: number): PoolTelemetry {
  const segs = segmentStats.filter(Boolean).slice().sort((a, b) => a.segIndex - b.segIndex);
  const wCount = Math.max(1, workers || 1, ...segs.map((s) => s.worker + 1));

  let gf = 0;
  const segStartFrame = new Map<number, number>();
  for (const s of segs) {
    segStartFrame.set(s.segIndex, gf);
    gf += s.frames;
  }

  const ganttSegs = segs.map((s) => {
    const startMs = Number.isFinite(s.startMs) ? s.startMs : 0;
    const endMs = Number.isFinite(s.endMs) && s.endMs >= startMs ? s.endMs : startMs + (s.totalMs || 0);
    const captureEndMs = Number.isFinite(s.captureEndMs) && s.captureEndMs >= startMs ? s.captureEndMs : endMs;
    return {
      worker: s.worker,
      segIndex: s.segIndex,
      startMs,
      captureEndMs,
      endMs,
      frames: s.frames
    };
  });

  const minStart = ganttSegs.length > 0 ? Math.min(...ganttSegs.map((g) => g.startMs)) : 0;
  const maxStart = ganttSegs.length > 0 ? Math.max(...ganttSegs.map((g) => g.startMs)) : 0;
  const maxCapEnd = ganttSegs.length > 0 ? Math.max(...ganttSegs.map((g) => g.captureEndMs)) : 0;
  const totalSpan = Math.max(1, maxCapEnd - minStart);
  const unstartedSpan = Math.max(0, maxStart - minStart);

  const intervalsByWorker = new Map<number, Array<[number, number]>>();
  const rowsByWorker = new Map<number, WorkerGanttSegment[]>();
  for (let w = 0; w < wCount; w++) {
    intervalsByWorker.set(w, []);
    rowsByWorker.set(w, []);
  }
  for (const g of ganttSegs) {
    if (!intervalsByWorker.has(g.worker)) intervalsByWorker.set(g.worker, []);
    if (!rowsByWorker.has(g.worker)) rowsByWorker.set(g.worker, []);
    intervalsByWorker.get(g.worker)!.push([g.startMs, g.captureEndMs]);
    rowsByWorker.get(g.worker)!.push({
      segIndex: g.segIndex,
      startMs: g.startMs,
      captureEndMs: g.captureEndMs,
      endMs: g.endMs,
      frames: g.frames
    });
  }

  let busyWhileUnstarted = 0;
  let busyTotal = 0;
  for (let w = 0; w < wCount; w++) {
    const ivs = intervalsByWorker.get(w) || [];
    busyWhileUnstarted += busyInRange(ivs, minStart, maxStart);
    busyTotal += busyInRange(ivs, minStart, maxCapEnd);
  }
  const idleWhileUnstartedMs = Math.max(0, wCount * unstartedSpan - busyWhileUnstarted);
  const totalIdleMs = Math.max(0, wCount * totalSpan - busyTotal);
  const tailIdleMs = Math.max(0, totalIdleMs - idleWhileUnstartedMs);
  const poolCap = wCount * totalSpan;
  const idleWhileUnstartedRatio = poolCap > 0 ? idleWhileUnstartedMs / poolCap : 0;
  const tailIdleRatio = poolCap > 0 ? tailIdleMs / poolCap : 0;

  const workerGantt: WorkerGanttRow[] = [];
  for (let w = 0; w < wCount; w++) {
    const list = (rowsByWorker.get(w) || []).slice().sort((a, b) => a.startMs - b.startMs || a.segIndex - b.segIndex);
    workerGantt.push({ worker: w, segments: list });
  }

  const allFrames: SlowFrameEntry[] = [];
  const segStartDts: number[] = [];
  const firstAfterIdleDts: number[] = [];
  for (const s of segs) {
    const base = segStartFrame.get(s.segIndex) ?? 0;
    const fms = Array.isArray(s.frameMs) ? s.frameMs : [];
    const idleBefore = typeof s.idleBeforeMs === 'number' && Number.isFinite(s.idleBeforeMs) ? s.idleBeforeMs : 0;
    for (let i = 0; i < fms.length; i++) {
      const ms = fms[i];
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) continue;
      allFrames.push({
        globalFrame: base + i,
        segIndex: s.segIndex,
        localFrame: i,
        worker: s.worker,
        ms
      });
      if (i === 0) {
        segStartDts.push(ms);
        if (idleBefore > 50) firstAfterIdleDts.push(ms);
      }
    }
  }

  const dtsSorted = allFrames.map((f) => f.ms).sort((a, b) => a - b);
  const segStartSorted = segStartDts.slice().sort((a, b) => a - b);
  const firstAfterIdleSorted = firstAfterIdleDts.slice().sort((a, b) => a - b);
  const slowestFrames = allFrames
    .slice()
    .sort((a, b) => b.ms - a.ms || a.globalFrame - b.globalFrame)
    .slice(0, 5);

  return {
    idleWhileUnstartedMs: Number(idleWhileUnstartedMs.toFixed(2)),
    idleWhileUnstartedRatio: Number(idleWhileUnstartedRatio.toFixed(4)),
    tailIdleMs: Number(tailIdleMs.toFixed(2)),
    tailIdleRatio: Number(tailIdleRatio.toFixed(4)),
    workerGantt,
    frameCount: allFrames.length,
    frameP50Ms: Number(percentile(dtsSorted, 50).toFixed(2)),
    frameP95Ms: Number(percentile(dtsSorted, 95).toFixed(2)),
    frameP99Ms: Number(percentile(dtsSorted, 99).toFixed(2)),
    frameMaxMs: Number((dtsSorted.length > 0 ? dtsSorted[dtsSorted.length - 1] : 0).toFixed(2)),
    segStartP50Ms: Number(percentile(segStartSorted, 50).toFixed(2)),
    firstAfterIdleCount: firstAfterIdleSorted.length,
    firstAfterIdleP50Ms: Number(percentile(firstAfterIdleSorted, 50).toFixed(2)),
    slowestFrames
  };
}

export function formatPoolTelemetryLines(wallMs: number, stats: PoolTelemetry): string[] {
  const lines: string[] = [];
  lines.push(
    `Pool: wall=${(wallMs / 1000).toFixed(2)}s `
    + `| idle(unstarted)=${(stats.idleWhileUnstartedMs / 1000).toFixed(2)}s (${(stats.idleWhileUnstartedRatio * 100).toFixed(1)}%) `
    + `| idle(tail)=${(stats.tailIdleMs / 1000).toFixed(2)}s (${(stats.tailIdleRatio * 100).toFixed(1)}%)`
  );
  for (const row of stats.workerGantt) {
    const segStr = row.segments.length > 0
      ? row.segments.map((s) => `s${s.segIndex}[${(s.startMs / 1000).toFixed(2)}-${(s.captureEndMs / 1000).toFixed(2)}s]`).join(' ')
      : '(idle)';
    lines.push(`  w${row.worker}: ${segStr}`);
  }
  const afterIdle = stats.firstAfterIdleCount > 0
    ? `p50=${stats.firstAfterIdleP50Ms.toFixed(0)}ms (n=${stats.firstAfterIdleCount})`
    : 'none';
  lines.push(
    `Frames (n=${stats.frameCount}): p50=${stats.frameP50Ms.toFixed(1)}ms p95=${stats.frameP95Ms.toFixed(1)}ms `
    + `p99=${stats.frameP99Ms.toFixed(1)}ms max=${stats.frameMaxMs.toFixed(1)}ms `
    + `| segStart p50=${stats.segStartP50Ms.toFixed(0)}ms | firstAfterIdle: ${afterIdle}`
  );
  const slowStr = stats.slowestFrames.length > 0
    ? stats.slowestFrames.map((f) => `f${f.globalFrame}(s${f.segIndex}:${f.localFrame},w${f.worker})=${Math.round(f.ms)}ms`).join(', ')
    : 'none';
  lines.push(`Slowest 5: ${slowStr}`);
  return lines;
}
