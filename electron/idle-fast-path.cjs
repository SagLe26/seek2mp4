'use strict';

// Fast path for HTMLCanvasElement.prototype.toBlob and on-demand OSR idle-period pump.
//
// Why both exist:
// Under --run-all-compositor-stages-before-draw + 720 Hz OSR paint rate, Blink's main thread
// never enters a 50 ms long idle period after initial paint. CanvasAsyncBlobCreator (used by
// canvas.toBlob and OffscreenCanvas.convertToBlob) and requestIdleCallback starve until
// Blink's fallback timers fire (1,000 ms start timeout or 6,700 ms completion timeout).
//
// 1. toBlob fast path (SEEK2MP4_TOBLOB_FAST !== '0'):
//    Encodes supported types (image/png, image/jpeg, image/webp) via toDataURL -> Blob and
//    delivers the callback asynchronously on a macrotask (MessageChannel / setTimeout), so it
//    works both during window.ready and during active capture. For GPU-backed 2D alpha:true
//    canvases with PNG/WebP, pixels are copied through a software (willReadFrequently) canvas
//    so GPU vs CPU unpremultiplication matches native CanvasAsyncBlobCreator byte-for-byte.
//    All cases that are not guaranteed byte-identical (unknown/unsupported types, { alpha: false }
//    PNG which writes RGB colorType 2 natively, WebGL/other contexts, transferControlToOffscreen,
//    0x0 canvases, or any thrown error such as SecurityError on tainted canvases) delegate to
//    native toBlob.
//
// 2. On-demand idle pump (SEEK2MP4_IDLE_PUMP !== '0'):
//    While the page is loading / awaiting window.ready (never during capture), any pending
//    requestIdleCallback, OffscreenCanvas.convertToBlob, or delegated toBlob synchronously asks
//    the main process to lower OSR setFrameRate to 20 Hz (50 ms interval) and keeps a lightweight
//    native rAF tick running until pending idle work drains to 0, restoring the normal paint rate
//    immediately. Pages that never call these APIs pay 0 IPC and 0 ms.

const SUPPORTED_FAST_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

function decodeBase64ToUint8Array(b64, win) {
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const atobFn = (win && typeof win.atob === 'function') ? win.atob.bind(win) : atob;
  const bin = atobFn(b64);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function installIdleFastPath(win, opts = {}) {
  const noop = {
    stopPump: () => {},
    getStats: () => ({ fastToBlobCount: 0, delegatedToBlobCount: 0, pumpStarts: 0, pendingIdle: 0 })
  };
  if (!win) return noop;

  const env = (typeof process !== 'undefined' && process.env) ? process.env : {};
  const toBlobFast = opts.toBlobFast !== undefined
    ? Boolean(opts.toBlobFast)
    : env.SEEK2MP4_TOBLOB_FAST !== '0';
  const idlePump = opts.idlePump !== undefined
    ? Boolean(opts.idlePump)
    : env.SEEK2MP4_IDLE_PUMP !== '0';
  const ipcRenderer = opts.ipcRenderer || null;

  if (!toBlobFast && !idlePump) return noop;

  const stats = {
    fastToBlobCount: 0,
    delegatedToBlobCount: 0,
    pumpStarts: 0
  };

  // Capture genuine native APIs before virtual-time.cjs or page scripts run.
  const origRAF = typeof win.requestAnimationFrame === 'function' ? win.requestAnimationFrame.bind(win) : null;
  const origCAF = typeof win.cancelAnimationFrame === 'function' ? win.cancelAnimationFrame.bind(win) : null;
  const origSetTimeout = typeof win.setTimeout === 'function' ? win.setTimeout.bind(win) : null;
  const OrigMessageChannel = typeof win.MessageChannel === 'function' ? win.MessageChannel : null;
  const OrigBlob = typeof win.Blob === 'function' ? win.Blob : (typeof Blob === 'function' ? Blob : null);

  const HTMLCanvasCtor = win.HTMLCanvasElement;
  const OffscreenCanvasCtor = win.OffscreenCanvas;
  const C2DCtor = win.CanvasRenderingContext2D;

  const origGetContext = HTMLCanvasCtor && HTMLCanvasCtor.prototype && HTMLCanvasCtor.prototype.getContext;
  const origToDataURL = HTMLCanvasCtor && HTMLCanvasCtor.prototype && HTMLCanvasCtor.prototype.toDataURL;
  const origToBlob = HTMLCanvasCtor && HTMLCanvasCtor.prototype && HTMLCanvasCtor.prototype.toBlob;
  const origTransferControl = HTMLCanvasCtor && HTMLCanvasCtor.prototype && HTMLCanvasCtor.prototype.transferControlToOffscreen;
  const origGetImageData = C2DCtor && C2DCtor.prototype && C2DCtor.prototype.getImageData;
  const origPutImageData = C2DCtor && C2DCtor.prototype && C2DCtor.prototype.putImageData;
  const origConvertToBlob = OffscreenCanvasCtor && OffscreenCanvasCtor.prototype && OffscreenCanvasCtor.prototype.convertToBlob;
  const origRIC = typeof win.requestIdleCallback === 'function' ? win.requestIdleCallback : null;
  const origCIC = typeof win.cancelIdleCallback === 'function' ? win.cancelIdleCallback : null;

  // Lazily-allocated FIFO macrotask queue (preserves macrotask ordering after microtasks and
  // uncaught callback error dispatch to window.onerror without MessageChannel overhead on unused pages).
  let taskChannel = null;
  const taskQueue = [];
  const scheduleAsyncTask = (fn) => {
    if (OrigMessageChannel) {
      if (!taskChannel) {
        taskChannel = new OrigMessageChannel();
        taskChannel.port1.onmessage = () => {
          const next = taskQueue.shift();
          if (next) next();
        };
      }
      taskQueue.push(fn);
      taskChannel.port2.postMessage(null);
      return;
    }
    if (origSetTimeout) {
      origSetTimeout(fn, 0);
      return;
    }
    queueMicrotask(fn);
  };

  // On-demand OSR idle pump state machine
  let pendingIdle = 0;
  let pumpActive = false;
  let pumpRafId = 0;
  let pumpStoppedForCapture = false;

  const stopPumpRaf = () => {
    if (pumpRafId && origCAF) {
      try { origCAF(pumpRafId); } catch {}
    }
    pumpRafId = 0;
  };

  const tickPumpRaf = () => {
    pumpRafId = 0;
    if (!pumpActive || pendingIdle <= 0 || pumpStoppedForCapture || !origRAF) return;
    pumpRafId = origRAF(tickPumpRaf);
  };

  const acquireIdleWork = () => {
    if (!idlePump) return false;
    pendingIdle++;
    if (pendingIdle === 1 && !pumpStoppedForCapture && ipcRenderer) {
      let allowed = false;
      try {
        allowed = Boolean(ipcRenderer.sendSync('seek2mp4-idle-pump-start'));
      } catch {
        allowed = false;
      }
      if (allowed) {
        pumpActive = true;
        stats.pumpStarts++;
        if (!pumpRafId && origRAF) {
          pumpRafId = origRAF(tickPumpRaf);
        }
      }
    }
    return pumpActive;
  };

  const releaseIdleWork = () => {
    if (!idlePump) return;
    if (pendingIdle > 0) pendingIdle--;
    if (pendingIdle === 0 && pumpActive) {
      pumpActive = false;
      stopPumpRaf();
      if (ipcRenderer) {
        try { ipcRenderer.send('seek2mp4-idle-pump-stop'); } catch {}
      }
    }
  };

  const stopPump = () => {
    pumpStoppedForCapture = true;
    if (pumpActive) {
      pumpActive = false;
      stopPumpRaf();
      if (ipcRenderer) {
        try { ipcRenderer.send('seek2mp4-idle-pump-stop'); } catch {}
      }
    }
  };

  // Track canvas context type/attributes and transferControlToOffscreen when toBlobFast is active
  const canvasMeta = new WeakMap();
  const transferredCanvases = new WeakSet();

  if (toBlobFast && HTMLCanvasCtor && HTMLCanvasCtor.prototype) {
    if (typeof origGetContext === 'function') {
      HTMLCanvasCtor.prototype.getContext = function getContext(type, attrs) {
        const res = origGetContext.apply(this, arguments);
        if (res && !canvasMeta.has(this)) {
          const kind = type === '2d' ? '2d' : 'other';
          let alpha = true;
          let sw = false;
          let colorSpace = 'srgb';
          if (kind === '2d' && typeof res.getContextAttributes === 'function') {
            try {
              const a = res.getContextAttributes();
              if (a) {
                alpha = a.alpha !== false;
                sw = Boolean(a.willReadFrequently);
                if (typeof a.colorSpace === 'string' && a.colorSpace) colorSpace = a.colorSpace;
              }
            } catch {}
          } else if (attrs && typeof attrs === 'object') {
            alpha = attrs.alpha !== false;
            sw = Boolean(attrs.willReadFrequently);
            if (typeof attrs.colorSpace === 'string' && attrs.colorSpace) colorSpace = attrs.colorSpace;
          }
          canvasMeta.set(this, { kind, alpha, sw, colorSpace });
        }
        return res;
      };
    }

    if (typeof origTransferControl === 'function') {
      HTMLCanvasCtor.prototype.transferControlToOffscreen = function transferControlToOffscreen() {
        const off = origTransferControl.apply(this, arguments);
        transferredCanvases.add(this);
        return off;
      };
    }
  }

  // Wrap HTMLCanvasElement.prototype.toBlob
  if (HTMLCanvasCtor && HTMLCanvasCtor.prototype && typeof origToBlob === 'function') {
    const delegateNativeToBlob = (canvas, callback, extraArgs) => {
      stats.delegatedToBlobCount++;
      if (!idlePump || canvas.width === 0 || canvas.height === 0) {
        return origToBlob.apply(canvas, [callback, ...extraArgs]);
      }
      acquireIdleWork();
      let released = false;
      const done = () => {
        if (!released) {
          released = true;
          releaseIdleWork();
        }
      };
      const wrappedCb = function (blob) {
        try {
          return callback(blob);
        } finally {
          done();
        }
      };
      try {
        return origToBlob.apply(canvas, [wrappedCb, ...extraArgs]);
      } catch (err) {
        done();
        throw err;
      }
    };

    HTMLCanvasCtor.prototype.toBlob = function toBlob(callback, type, quality) {
      if (!(this instanceof HTMLCanvasCtor) || arguments.length < 1 || typeof callback !== 'function') {
        return origToBlob.apply(this, arguments);
      }
      if (this.width === 0 || this.height === 0) {
        return origToBlob.apply(this, arguments);
      }
      const hasType = arguments.length >= 2 && type !== undefined;
      const hasQuality = arguments.length >= 3;
      if (!toBlobFast || typeof origToDataURL !== 'function' || !OrigBlob) {
        const extra = hasQuality ? [type, quality] : (arguments.length >= 2 ? [type] : []);
        return delegateNativeToBlob(this, callback, extra);
      }

      const normType = hasType ? String(type).toLowerCase() : 'image/png';
      const extraCoerced = hasQuality ? [normType, quality] : (hasType ? [normType] : []);

      const meta = canvasMeta.get(this) || null;
      const canFast = SUPPORTED_FAST_TYPES.has(normType)
        && !transferredCanvases.has(this)
        && (!meta || (meta.kind === '2d' && (meta.alpha || normType !== 'image/png')));

      if (!canFast) {
        return delegateNativeToBlob(this, callback, extraCoerced);
      }

      let dataUrl = null;
      let tmpCanvas = null;
      try {
        let src = this;
        // GPU-backed 2D alpha:true canvases unpremultiply in GPU shader on native toBlob vs CPU
        // SkUnPreMultiply table on direct toDataURL. Copy through a software canvas so PNG/WebP
        // output is 100% byte-identical even on semi-transparent pixels.
        if ((normType === 'image/png' || normType === 'image/webp')
          && meta && meta.kind === '2d' && meta.alpha && !meta.sw
          && typeof origGetContext === 'function'
          && typeof origGetImageData === 'function'
          && typeof origPutImageData === 'function') {
          const ctx = origGetContext.call(this, '2d');
          if (ctx) {
            const w = this.width;
            const h = this.height;
            const imgData = origGetImageData.call(ctx, 0, 0, w, h);
            const doc = this.ownerDocument || win.document;
            if (doc && typeof doc.createElement === 'function') {
              tmpCanvas = doc.createElement('canvas');
              tmpCanvas.width = w;
              tmpCanvas.height = h;
              const swAttrs = { willReadFrequently: true };
              if (meta.colorSpace && meta.colorSpace !== 'srgb') swAttrs.colorSpace = meta.colorSpace;
              const swCtx = origGetContext.call(tmpCanvas, '2d', swAttrs);
              if (swCtx) {
                origPutImageData.call(swCtx, imgData, 0, 0);
                src = tmpCanvas;
              }
            }
          }
        }
        dataUrl = hasQuality
          ? origToDataURL.call(src, normType, quality)
          : (hasType ? origToDataURL.call(src, normType) : origToDataURL.call(src));
      } catch (err) {
        if (tmpCanvas) { tmpCanvas.width = 0; tmpCanvas.height = 0; tmpCanvas = null; }
        if (err && err.name === 'SecurityError') {
          // Tainted canvas: call native directly so it throws the exact synchronous SecurityError
          // with zero idle-pump IPC.
          return origToBlob.apply(this, [callback, ...extraCoerced]);
        }
        return delegateNativeToBlob(this, callback, extraCoerced);
      } finally {
        if (tmpCanvas) { tmpCanvas.width = 0; tmpCanvas.height = 0; }
      }

      if (typeof dataUrl !== 'string' || dataUrl === 'data:,') {
        return delegateNativeToBlob(this, callback, extraCoerced);
      }
      const comma = dataUrl.indexOf(',');
      if (comma === -1) {
        return delegateNativeToBlob(this, callback, extraCoerced);
      }
      const mimeMatch = /^data:([^;]*);base64$/i.exec(dataUrl.slice(0, comma));
      if (!mimeMatch) {
        return delegateNativeToBlob(this, callback, extraCoerced);
      }

      const mime = mimeMatch[1] || normType;
      const bytes = decodeBase64ToUint8Array(dataUrl.slice(comma + 1), win);
      const blob = new OrigBlob([bytes], { type: mime });
      stats.fastToBlobCount++;
      scheduleAsyncTask(() => {
        callback(blob);
      });
    };
  }

  // Wrap OffscreenCanvas.prototype.convertToBlob (idle pump)
  if (idlePump && OffscreenCanvasCtor && OffscreenCanvasCtor.prototype && typeof origConvertToBlob === 'function') {
    OffscreenCanvasCtor.prototype.convertToBlob = function convertToBlob() {
      if (!(this instanceof OffscreenCanvasCtor)) {
        return origConvertToBlob.apply(this, arguments);
      }
      acquireIdleWork();
      let released = false;
      const done = () => {
        if (!released) {
          released = true;
          releaseIdleWork();
        }
      };
      let p;
      try {
        p = origConvertToBlob.apply(this, arguments);
      } catch (err) {
        done();
        throw err;
      }
      if (p && typeof p.then === 'function') {
        p.then(done, done);
      } else {
        done();
      }
      return p;
    };
  }

  // Wrap requestIdleCallback / cancelIdleCallback (idle pump)
  if (idlePump && typeof origRIC === 'function' && typeof origCIC === 'function') {
    const pendingRicIds = new Set();
    win.requestIdleCallback = function requestIdleCallback(cb, options) {
      if (typeof cb !== 'function') {
        return origRIC.apply(win, arguments);
      }
      acquireIdleWork();
      let id = 0;
      let settled = false;
      const release = () => {
        if (!settled) {
          settled = true;
          if (id) pendingRicIds.delete(id);
          releaseIdleWork();
        }
      };
      const wrapped = function (deadline) {
        if (id) pendingRicIds.delete(id);
        try {
          return cb(deadline);
        } finally {
          release();
        }
      };
      try {
        id = arguments.length >= 2 ? origRIC.call(win, wrapped, options) : origRIC.call(win, wrapped);
      } catch (err) {
        release();
        throw err;
      }
      if (!settled) pendingRicIds.add(id);
      return id;
    };

    win.cancelIdleCallback = function cancelIdleCallback(id) {
      if (pendingRicIds.delete(id)) {
        releaseIdleWork();
      }
      return origCIC.apply(win, arguments);
    };
  }

  return {
    stopPump,
    getStats: () => ({ ...stats, pendingIdle, pumpActive })
  };
}

module.exports = {
  installIdleFastPath,
  SUPPORTED_FAST_TYPES
};
