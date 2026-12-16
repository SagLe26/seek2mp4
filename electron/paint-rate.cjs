'use strict';

// Core v4.3: with demand-driven requestAnimationFrame in preload.cjs (zero idle Blink BeginMainFrames),
// 720 Hz (1.39 ms period) matches Chromium's ~1.35 ms 1080p OSR paint latency cleanly: avoids both the
// 960 Hz (1.04 ms) Nyquist beat penalty and the 480 Hz quantization floor. Atlas paints 4-8x fewer times
// and stays at 480 Hz. At >=3 active workers, 720 Hz with sync VT outruns Viz's WebGL DrawingBuffer
// color-buffer return cycle (SharedImageStub::OnCreateSharedImage 17 -> 41/worker); 360 Hz restores 18.
const DEFAULT_PAINT_RATE = 720;
const ADAPTIVE_ATLAS_PAINT_RATE = 480;
const WEBGL_MULTI_WORKER_PAINT_RATE = 360;
const WEBGL_MULTI_WORKER_MIN_WORKERS = 3;

function resolvePaintRate({
  webglUsed = false,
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
  if (webglUsed && Number(activeWorkers) >= WEBGL_MULTI_WORKER_MIN_WORKERS && Number(subframes) === 1) {
    return WEBGL_MULTI_WORKER_PAINT_RATE;
  }
  return DEFAULT_PAINT_RATE;
}

module.exports = {
  DEFAULT_PAINT_RATE,
  ADAPTIVE_ATLAS_PAINT_RATE,
  WEBGL_MULTI_WORKER_PAINT_RATE,
  WEBGL_MULTI_WORKER_MIN_WORKERS,
  resolvePaintRate
};
