'use strict';
const hasElectron = typeof process !== 'undefined' && Boolean(process.versions && process.versions.electron);
const ipcRenderer = hasElectron ? require('electron').ipcRenderer : null;
const mediaSeek = hasElectron ? require('./media-seek.cjs') : null;

let curSegGen = 0;
let segSdftUsed = false;
let segTextNotified = false;

// Install WebGL and Canvas 2D hooks BEFORE virtual-time.cjs patches CanvasRenderingContext2D.prototype,
// so virtual-time.disable() restores to our wrappers instead of wiping them out on window.seek pages,
// and virtual-time fast-forward no-op skips do not trigger false SDFT/canvas-to-canvas signals.
if (typeof window !== 'undefined' && ipcRenderer) {
  const sdftGate = require('./sdft-gate.cjs');
  let webglNotified = false;
  let canvasToCanvasNotified = false;
  let lastFontStr = null;
  let lastFontPx = null;
  const isInternalOverlayCanvas = (el) => Boolean(
    el && typeof el.getAttribute === 'function' && el.getAttribute('data-seek2mp4-video-overlay') === '1'
  );
  const isCanvasSource = (src) => Boolean(
    src && (
      (typeof window.HTMLCanvasElement === 'function' && src instanceof window.HTMLCanvasElement)
      || (typeof window.OffscreenCanvas === 'function' && src instanceof window.OffscreenCanvas)
    )
  );
  const noteCanvasToCanvas = (ctx, src) => {
    if (canvasToCanvasNotified || !isCanvasSource(src)) return;
    if (isInternalOverlayCanvas(ctx && ctx.canvas) || isInternalOverlayCanvas(src)) return;
    canvasToCanvasNotified = true;
    try { ipcRenderer.send('seek2mp4-canvas-to-canvas'); } catch {}
  };
  const noteCanvasTextDraw = (ctx) => {
    if (isInternalOverlayCanvas(ctx && ctx.canvas)) return;
    if (!segTextNotified) {
      segTextNotified = true;
      try { ipcRenderer.send('seek2mp4-canvas-text'); } catch {}
    }
    if (segSdftUsed) return;
    let isSdft = true;
    try {
      const fontStr = ctx.font;
      if (fontStr !== lastFontStr) {
        lastFontStr = fontStr;
        lastFontPx = sdftGate.parseFontSizePx(fontStr);
      }
      if (lastFontPx !== null && typeof ctx.getTransform === 'function') {
        const scale = sdftGate.getMatrixMaxScale(ctx.getTransform());
        const dpr = Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
        if (scale !== null) {
          isSdft = (lastFontPx * scale * dpr) > sdftGate.SDFT_DEVICE_FONT_PX_THRESHOLD;
        }
      }
    } catch {
      isSdft = true;
    }
    if (isSdft) {
      segSdftUsed = true;
      try { ipcRenderer.send('seek2mp4-sdft-text', { segGen: curSegGen }); } catch {}
    }
  };
  const watchWebgl = (Ctor) => {
    if (!Ctor || !Ctor.prototype || typeof Ctor.prototype.getContext !== 'function') return;
    const orig = Ctor.prototype.getContext;
    Ctor.prototype.getContext = function (type) {
      const res = orig.apply(this, arguments);
      if (!webglNotified && res && (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl')) {
        webglNotified = true;
        try { ipcRenderer.send('seek2mp4-webgl-used'); } catch {}
      }
      return res;
    };
  };
  const watchCanvas2dProto = (Ctor) => {
    if (!Ctor || !Ctor.prototype) return;
    const proto = Ctor.prototype;
    for (const method of ['drawImage', 'createPattern']) {
      if (typeof proto[method] === 'function') {
        const orig = proto[method];
        proto[method] = function (source) {
          noteCanvasToCanvas(this, source);
          return orig.apply(this, arguments);
        };
      }
    }
    for (const method of ['fillText', 'strokeText']) {
      if (typeof proto[method] === 'function') {
        const orig = proto[method];
        proto[method] = function () {
          noteCanvasTextDraw(this);
          return orig.apply(this, arguments);
        };
      }
    }
  };
  watchWebgl(window.HTMLCanvasElement);
  watchWebgl(window.OffscreenCanvas);
  watchCanvas2dProto(window.CanvasRenderingContext2D);
  watchCanvas2dProto(window.OffscreenCanvasRenderingContext2D);
}

const idleFastPath = (hasElectron && typeof window !== 'undefined')
  ? require('./idle-fast-path.cjs').installIdleFastPath(window, { ipcRenderer })
  : null;

const vtMod = (hasElectron && typeof window !== 'undefined') ? require('./virtual-time.cjs') : null;
const vtInst = vtMod ? vtMod.install(window) : null;
const nativeRAF = vtInst ? vtInst.natives.raf : ((cb) => requestAnimationFrame(cb));
const nativePerfNow = vtInst ? vtInst.natives.perfNow : (() => performance.now());
const nativeSetInterval = vtInst ? vtInst.natives.setInterval : ((fn, ms) => setInterval(fn, ms));
const nativeClearInterval = vtInst ? vtInst.natives.clearInterval : ((id) => clearInterval(id));

// Production run-ahead & rewind state controller (pure & exported for unit testing).
// Enforces: 0 <= inFlight <= effectiveInFlight <= maxInFlight, epoch monotonicity,
// and lockstep fallback on repeated same-frame rewinds.
const MAX_IN_FLIGHT_CAP = 8;
// 3, not 5: dom-motion sub=8 (2 s, 1 worker) busiest time ~2.75 s -> ~1.6 s; motion-reel
// at preset P1 with 2 workers is ~3% slower (2.86 vs 2.76 s). Bytes do not depend on depth.
const DEFAULT_MAX_IN_FLIGHT = 3;
const CLEAN_ACKS_PER_RECOVERY = 64;

function createRunAheadController(opts = {}) {
  const maxInFlight = Math.max(1, Math.min(MAX_IN_FLIGHT_CAP, Number(opts.maxInFlight) || DEFAULT_MAX_IN_FLIGHT));
  let epoch = (Number(opts.initialEpoch) || 0) & 0xf;
  const lockstepFirstFrame = Boolean(opts.lockstepFirstFrame);
  let firstFrameAcked = !lockstepFirstFrame;
  let awaitingPaint = false;
  let lastSentId = 0;
  let rewinds = 0;
  let sameFrameRewinds = 0;
  let lastRewindId = -1;
  let adaptiveCap = maxInFlight;
  let cleanAcksSinceRewind = 0;
  const inFlight = [];

  const effectiveInFlight = () => ((sameFrameRewinds >= 2 || !firstFrameAcked) ? 1 : adaptiveCap);

  const assertBoundedFlight = () => {
    const cap = effectiveInFlight();
    if (inFlight.length < 0 || inFlight.length > maxInFlight || (sameFrameRewinds >= 2 && inFlight.length > cap)) {
      throw new Error(`seek2mp4 run-ahead bound violated: inFlight=${inFlight.length}, effectiveCap=${cap}, max=${maxInFlight}`);
    }
  };

  const canEarlyUnblock = (ctx = {}) => Boolean(
    effectiveInFlight() > 1
    && sameFrameRewinds === 0
    && !ctx.isBarrier
  );

  // Inside requestAnimationFrame (one call per Chromium BeginMainFrame), Blink will not
  // coalesce distinct seeks into the same frame, so we can overlap Blink layout/paint
  // with GPU raster/CopyOutput/accumulation without draining the pipeline every subframe.
  const canPipelineRaf = () => effectiveInFlight() > 1 && sameFrameRewinds === 0;

  const canPump = (ctx = {}) => {
    const needPaintWait = ctx.inRaf ? !canPipelineRaf() : true;
    return (
      !ctx.busy
      && (!needPaintWait || !awaitingPaint)
      && inFlight.length < effectiveInFlight()
      && Boolean(ctx.canPaint)
    );
  };

  const onSent = (item, trackInFlight = true) => {
    if (trackInFlight) {
      if (inFlight.length >= effectiveInFlight()) {
        throw new Error(`seek2mp4 run-ahead overflow on send: inFlight=${inFlight.length}, cap=${effectiveInFlight()}`);
      }
      inFlight.push(item);
    }
    lastSentId = item.id;
    awaitingPaint = true;
    assertBoundedFlight();
  };

  const onCaptured = (msg) => {
    if (!msg || msg.epoch !== epoch) return false;
    if (msg.id === lastSentId && awaitingPaint) {
      awaitingPaint = false;
      return true;
    }
    return false;
  };

  const onCopied = (msg) => {
    if (!msg || msg.epoch !== epoch) return false;
    if (msg.id === lastSentId) {
      awaitingPaint = false;
      return true;
    }
    return false;
  };

  const onAck = (msg) => {
    if (!msg || msg.epoch !== epoch) return { accepted: false, empty: inFlight.length === 0 };
    const pos = inFlight.findIndex((item) => item.id === msg.id);
    if (pos !== -1) inFlight.splice(pos, 1);
    if (!firstFrameAcked && msg.id >= 1) firstFrameAcked = true;
    if (msg.id === lastSentId) awaitingPaint = false;
    if (msg.id > lastRewindId) sameFrameRewinds = 0;
    if (adaptiveCap < maxInFlight) {
      cleanAcksSinceRewind++;
      if (cleanAcksSinceRewind >= CLEAN_ACKS_PER_RECOVERY) {
        adaptiveCap = Math.min(maxInFlight, adaptiveCap + 1);
        cleanAcksSinceRewind = 0;
      }
    }
    assertBoundedFlight();
    return { accepted: true, empty: inFlight.length === 0 };
  };

  const onRewind = (msg, sub) => {
    rewinds++;
    cleanAcksSinceRewind = 0;
    epoch = (Number(msg.epoch) || 0) & 0xf;
    const rewindFrame = typeof msg.rewindFrame === 'number'
      ? msg.rewindFrame
      : Math.floor((msg.rewindId - 1) / sub);
    const rewindId = typeof msg.rewindId === 'number' ? msg.rewindId : (rewindFrame * sub + 1);
    if (rewindId === lastRewindId) {
      sameFrameRewinds++;
    } else {
      lastRewindId = rewindId;
      sameFrameRewinds = 1;
    }
    // Step down run-ahead depth if rewinds recur under heavy GPU load (or unstable flags),
    // down to lockstep (1) if frames keep dropping even at depth 2.
    if (rewinds >= 2 && adaptiveCap > 2) {
      adaptiveCap--;
    } else if (rewinds >= 6 && adaptiveCap > 1) {
      adaptiveCap = 1;
    }
    inFlight.length = 0;
    awaitingPaint = false;
    lastSentId = 0;
    assertBoundedFlight();
    return { rewindFrame, rewindId, epoch, sameFrameRewinds, effectiveInFlight: effectiveInFlight() };
  };

  const clearAwaiting = () => { awaitingPaint = false; };

  return {
    get epoch() { return epoch; },
    get awaitingPaint() { return awaitingPaint; },
    get lastSentId() { return lastSentId; },
    get rewinds() { return rewinds; },
    get sameFrameRewinds() { return sameFrameRewinds; },
    get inFlight() { return inFlight; },
    effectiveInFlight,
    canEarlyUnblock,
    canPipelineRaf,
    canPump,
    onSent,
    onCaptured,
    onCopied,
    onAck,
    onRewind,
    clearAwaiting,
    assertBoundedFlight
  };
}

const runSegmentImpl = (segCfg) => new Promise((resolve, reject) => {
  if (idleFastPath) idleFastPath.stopPump();
  const times = Array.isArray(segCfg.times) ? segCfg.times : [];
  const sub = Number(segCfg.sub) || 1;
  const maxInFlight = Number(segCfg.maxInFlight) || DEFAULT_MAX_IN_FLIGHT;
  const nativeMode = Boolean(segCfg.nativeMode);
  if (times.length === 0) {
    resolve({ producerMs: 0, rewinds: 0, seekAvgMs: 0 });
    return;
  }

  let targetCount = times.length;
  let nextIdx = 0;
  let ackedIdx = 0;
  const ctrl = createRunAheadController({
    maxInFlight,
    initialEpoch: segCfg.initialEpoch,
    lockstepFirstFrame: Boolean(segCfg.lockstepFirstFrame)
  });
  let busy = false;
  // When an async window.seek Promise resolves outside a rAF turn in pipelined mode,
  // let the next BeginMainFrame paint that state before mutating the DOM for idx + 1.
  let skipNextRaf = false;
  // The async window.seek call currently pending, for the stall message.
  let pendingSeek = { idx: -1, startedAt: 0 };
  let pokeCount = 0;
  let finished = false;
  let seekTotalMs = 0;
  let pokeToggle = false;
  let pumpScheduled = false;
  let rafScheduled = false;
  let watchdogTimer = null;
  const tStart = nativePerfNow();
  let lastProgress = tStart;
  let lastAck = tStart;

  // Demand-driven requestAnimationFrame: only register a rAF callback when the pipeline
  // can actually produce a new frame (or needs one BeginMainFrame to flush an async seek).
  // Eliminates idle 480-960 Hz BeginMainFrame -> DidNotProduceFrame IPC storms while waiting for ack.
  const shouldRequestRaf = () => !finished && !busy && nextIdx < targetCount
    && (skipNextRaf || ctrl.canPump({ busy: false, canPaint: true, inRaf: true }));

  const ensureRaf = () => {
    if (rafScheduled || !shouldRequestRaf()) return;
    rafScheduled = true;
    nativeRAF(() => {
      rafScheduled = false;
      step(false);
    });
  };

  const schedulePump = () => {
    if (finished) return;
    if (ctrl.canPipelineRaf()) {
      ensureRaf();
      return;
    }
    if (pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(() => {
      pumpScheduled = false;
      step(true);
    });
  };

  const setMarker = (idx) => {
    const raw = ((ctrl.epoch & 0xf) << 20) | ((idx + 1) & 0xfffff);
    window.__mk.style.background = 'rgb(' + (raw & 255) + ',' + ((raw >> 8) & 255) + ',' + ((raw >> 16) & 255) + ')';
  };

  const commitPaint = (idx) => {
    if (flushCompositeTransforms) flushCompositeTransforms();
    setMarker(idx);
    const id = idx + 1;
    ctrl.onSent({ id, frame: Math.floor(idx / sub), k: idx % sub }, true);
    pokeCount = 0;
    if (!nativeMode) {
      ipcRenderer.send('seek2mp4-painted-req', {
        id,
        epoch: ctrl.epoch,
        canEarlyUnblock: ctrl.canEarlyUnblock({ isBarrier: false }),
        maxInFlight: ctrl.effectiveInFlight()
      });
    }
  };

  const paintIdx = (idx, fromRaf) => {
    const a = nativePerfNow();
    const res = window.seek(times[idx]);
    if (res && typeof res.then === 'function') {
      const myEpoch = ctrl.epoch;
      busy = true;
      pendingSeek = { idx, startedAt: a };
      let sameRafMicrotask = Boolean(fromRaf);
      res.then(() => {
        seekTotalMs += nativePerfNow() - a;
        busy = false;
        if (finished || myEpoch !== ctrl.epoch) return;
        if (!sameRafMicrotask && ctrl.canPipelineRaf()) skipNextRaf = true;
        commitPaint(idx);
        nextIdx = idx + 1;
        lastProgress = nativePerfNow();
        schedulePump();
      }, (err) => {
        busy = false;
        if (!finished) {
          finished = true;
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      if (sameRafMicrotask) queueMicrotask(() => { sameRafMicrotask = false; });
      return false;
    }
    seekTotalMs += nativePerfNow() - a;
    commitPaint(idx);
    return true;
  };

  const cleanup = () => {
    if (watchdogTimer !== null) {
      nativeClearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    ipcRenderer.removeListener('ctrl', onCtrl);
    if (window.__mk) window.__mk.style.background = 'rgb(0,0,0)';
  };

  const onCtrl = (_event, msg) => {
    if (finished) return;
    const now = nativePerfNow();
    lastProgress = now;
    if (msg.type === 'abort') {
      finished = true;
      cleanup();
      reject(new Error(msg.error || 'seek2mp4 stream aborted'));
      return;
    }
    if (msg.type === 'captured') {
      if (ctrl.onCaptured(msg)) {
        pokeCount = 0;
        schedulePump();
      }
    } else if (msg.type === 'copied') {
      if (ctrl.onCopied(msg)) {
        pokeCount = 0;
        schedulePump();
      }
    } else if (msg.type === 'ack') {
      const res = ctrl.onAck(msg);
      if (!res.accepted) return;
      if (msg.id > ackedIdx) {
        ackedIdx = msg.id;
        lastAck = now;
      }
      pokeCount = 0;
      if (msg.done) {
        finished = true;
        cleanup();
        resolve({
          producerMs: now - tStart,
          rewinds: ctrl.rewinds,
          seekAvgMs: seekTotalMs / Math.max(1, targetCount),
          actualSubframes: targetCount,
          vtLastFrame: (vtInst && vtInst.isActive()) ? vtInst.getMetrics().lastSteppedFrame : -1
        });
        return;
      }
      schedulePump();
    } else if (msg.type === 'rewind') {
      const rw = ctrl.onRewind(msg, sub);
      nextIdx = rw.rewindId - 1;
      ackedIdx = rw.rewindId - 1;
      pokeCount = 0;
      skipNextRaf = false;
      lastAck = now;
      schedulePump();
    } else if (msg.type === 'truncate') {
      const reqFrames = Math.floor(Number(msg.targetEndFrame) || 0);
      const curSent = busy ? (pendingSeek.idx + 1) : nextIdx;
      const minStopFrames = Math.ceil(curSent / sub) + 2;
      const curTargetFrames = Math.floor(targetCount / sub);
      const clampedFrames = Math.min(curTargetFrames, Math.max(minStopFrames, reqFrames));
      const nonSplittable = segSdftUsed;
      const accepted = !nonSplittable && clampedFrames < curTargetFrames;
      if (accepted) targetCount = clampedFrames * sub;
      try {
        ipcRenderer.sendSync('seek2mp4-truncate-apply', {
          reqId: msg.reqId,
          accepted,
          nonSplittable,
          actualEndFrame: Math.floor(targetCount / sub)
        });
      } catch {}
    }
  };

  ipcRenderer.on('ctrl', onCtrl);

  function checkStall() {
    if (finished) return;
    const now = nativePerfNow();
    if (now - lastAck > 30000) {
      finished = true;
      cleanup();
      // A pending window.seek Promise means the page is stuck, not the capture pipeline.
      reject(new Error(busy
        ? `window.seek(${Array.isArray(times[pendingSeek.idx]) ? JSON.stringify(times[pendingSeek.idx]) : Number(times[pendingSeek.idx].toFixed(6))}) returned a Promise that has not resolved after `
          + `${Math.round((now - pendingSeek.startedAt) / 1000)} s (subframe ${pendingSeek.idx + 1}/${times.length}). `
          + 'An async window.seek must resolve for every t.'
        : 'seek2mp4 stream stalled waiting for subframe ' + (ackedIdx + 1) + '/' + times.length));
      return;
    }
    if (!busy && ackedIdx < targetCount && (now - lastProgress) > 1500) {
      pokeToggle = !pokeToggle;
      if (window.__mk2) {
        window.__mk2.style.background = pokeToggle ? 'rgb(255,255,255)' : 'rgb(0,0,0)';
      }
      pokeCount++;
      // Nudge compositor without mutating DOM/canvas for the first 3 pokes.
      if (pokeCount >= 4) {
        nextIdx = ackedIdx;
        ctrl.inFlight.length = 0;
        pokeCount = 0;
        skipNextRaf = false;
        ctrl.clearAwaiting();
      }
      lastProgress = now;
      ipcRenderer.send('seek2mp4-invalidate');
      schedulePump();
    }
  }

  function step(fromImmediate) {
    if (finished) return;
    const now = nativePerfNow();
    const inRaf = fromImmediate !== true;
    if (skipNextRaf && inRaf) {
      skipNextRaf = false;
    } else if (ctrl.canPump({ busy, canPaint: nextIdx < targetCount, inRaf })) {
      try {
        const sync = paintIdx(nextIdx, inRaf);
        if (sync) {
          nextIdx++;
          lastProgress = now;
        }
      } catch (err) {
        finished = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
    }
    if (fromImmediate !== true) ensureRaf();
  }
  watchdogTimer = nativeSetInterval(checkStall, 250);
  schedulePump();
});

let flushCompositeTransforms = null;

if (typeof window !== 'undefined') {
  // Before any page script: set up the host environment Remotion bundles and HyperFrames
  // compositions expect from their own renderers (see page-hosts.cjs).
  if (ipcRenderer) {
    try {
      const pageCfg = ipcRenderer.sendSync('seek2mp4-page-config');
      const seekModeWire = typeof pageCfg === 'string' ? pageCfg : (pageCfg && pageCfg.seekMode);
      if (seekModeWire) require('./page-hosts.cjs').primePageHost(window, seekModeWire);
      if (pageCfg && typeof pageCfg === 'object' && pageCfg.compositeTransforms) {
        const promoter = require('./composite-transforms.cjs').installCompositeTransforms(window, {
          smoothScaleRatio: pageCfg.smoothScaleRatio !== false
        });
        flushCompositeTransforms = promoter.flush;
        window.__seek2mp4FlushCompositeTransforms = promoter.flush;
      }
    } catch {}
  }
  // Atlas mode also runs this preload in every iframe (for the seek adapters); only the top
  // frame drives the capture loop.
  if (window === window.top) {
    window.__runSegment = runSegmentImpl;
    window.__seek2mp4ResetSegState = (segGen) => {
      curSegGen = Number(segGen) || 0;
      segSdftUsed = false;
      segTextNotified = false;
    };
    if (ipcRenderer) {
      window.__seek2mp4NativeVideo = {
        open: (req) => ipcRenderer.invoke('seek2mp4-native-video', { op: 'open', ...req }),
        rect: (req) => ipcRenderer.invoke('seek2mp4-native-video', { op: 'rect', ...req }),
        close: () => ipcRenderer.invoke('seek2mp4-native-video', { op: 'close' })
      };
    }
  }
  let activeSeekAdapter = null;
  window.__seek2mp4InstallAdapter = async (opts) => {
    if (!mediaSeek) return { installed: typeof window.seek === 'function', driver: typeof window.seek === 'function' ? 'window.seek' : null };
    if (activeSeekAdapter) return { installed: true, driver: activeSeekAdapter.driver };
    const res = await mediaSeek.installSeekAdapter(opts);
    if (res && res.installed) activeSeekAdapter = res;
    return { installed: Boolean(res && res.installed), driver: res ? res.driver : null };
  };
  window.__seek2mp4CleanupAdapter = () => {
    if (activeSeekAdapter) {
      try { activeSeekAdapter.destroy(); } catch {}
      activeSeekAdapter = null;
    }
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createRunAheadController, MAX_IN_FLIGHT_CAP };
}
