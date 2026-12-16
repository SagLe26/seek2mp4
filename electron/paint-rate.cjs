'use strict';

// Core v4.3: with demand-driven requestAnimationFrame in preload.cjs (zero idle Blink BeginMainFrames),
// 720 Hz (1.39 ms period) matches Chromium's ~1.35 ms 1080p OSR paint latency cleanly: avoids both the
// 960 Hz (1.04 ms) Nyquist beat penalty and the 480 Hz quantization floor. Atlas paints 4-8x fewer times
// and stays at 480 Hz. At >=3 active workers, 720 Hz with sync VT outruns Viz's WebGL DrawingBuffer
// color-buffer return cycle (SharedImageStub::OnCreateSharedImage 17 -> 41/worker); 360 Hz restores 18.
const DEFAULT_PAINT_RATE = 720;
const ADAPTIVE_ATLAS_PAINT_RATE = 480;
const CANVAS_TO_CANVAS_PAINT_RATE = 240;
const WEBGL_MULTI_WORKER_PAINT_RATE = 360;
const WEBGL_MULTI_WORKER_MIN_WORKERS = 3;
const IDLE_PUMP_PAINT_RATE = 20;

// Precedence: SEEK2MP4_PAINT_RATE env > atlas 480 > canvas-to-canvas 240 > WebGL multi-worker 360 > 720.
// Canvas-to-canvas draws (drawImage/createPattern from an HTMLCanvasElement/OffscreenCanvas) trigger
// Skia Ganesh's per-flush GrAtlasPathRenderer overlap flake at >=360 Hz; 240 Hz keeps maxInFlight=3
// deterministic while fast single-canvas pages stay at 720 Hz. When both WebGL and canvas-to-canvas
// are used, 240 Hz is strictly lower-risk and measured parity/faster on WebGL (1619 vs 1641 ms).
function resolvePaintRate({
  webglUsed = false,
  canvasToCanvas = false,
  activeWorkers = 1,
  subframes = 1,
  atlas = false,
  envPaintRate
} = {}) {
  if (envPaintRate !== undefined && envPaintRate !== null && envPaintRate !== '') {
    const n = Number(envPaintRate);
    if (Number.isInteger(n) && n >= 1 && n <= 1920) return n;
  }
  if (atlas) return ADAPTIVE_ATLAS_PAINT_RATE;
  if (canvasToCanvas && Number(subframes) === 1) {
    return CANVAS_TO_CANVAS_PAINT_RATE;
  }
  if (webglUsed && Number(activeWorkers) >= WEBGL_MULTI_WORKER_MIN_WORKERS && Number(subframes) === 1) {
    return WEBGL_MULTI_WORKER_PAINT_RATE;
  }
  return DEFAULT_PAINT_RATE;
}

const FEATURE_LIST_SWITCHES = new Set(['disable-features', 'enable-features']);

/**
 * Parses CLI switch args (`--name` / `--name=value`) and merges comma-separated feature list
 * switches (`disable-features`, `enable-features`) with any pre-existing values so later args
 * never clobber earlier features (Chromium's appendSwitch overwrites prior values).
 */
function collectChromiumSwitches(args, existingSwitches = {}) {
  const mergedLists = new Map();
  for (const key of FEATURE_LIST_SWITCHES) {
    const existing = existingSwitches && existingSwitches[key];
    if (typeof existing === 'string' && existing.trim()) {
      const items = existing.split(',').map((s) => s.trim()).filter(Boolean);
      if (items.length > 0) mergedLists.set(key, items);
    }
  }
  const out = [];
  for (const arg of Array.isArray(args) ? args : []) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(String(arg || ''));
    if (!m) continue;
    const name = m[1];
    const val = m[2];
    if (FEATURE_LIST_SWITCHES.has(name) && val !== undefined) {
      const list = mergedLists.get(name) || [];
      for (const item of val.split(',')) {
        const t = item.trim();
        if (t && !list.includes(t)) list.push(t);
      }
      mergedLists.set(name, list);
      continue;
    }
    out.push({ name, value: val });
  }
  for (const [name, list] of mergedLists.entries()) {
    if (list.length > 0) out.push({ name, value: list.join(',') });
  }
  return out;
}

module.exports = {
  DEFAULT_PAINT_RATE,
  ADAPTIVE_ATLAS_PAINT_RATE,
  CANVAS_TO_CANVAS_PAINT_RATE,
  WEBGL_MULTI_WORKER_PAINT_RATE,
  WEBGL_MULTI_WORKER_MIN_WORKERS,
  IDLE_PUMP_PAINT_RATE,
  resolvePaintRate,
  collectChromiumSwitches
};
