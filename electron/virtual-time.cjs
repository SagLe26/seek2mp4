'use strict';

// Virtual-Time Shim for seek2mp4
// Installed in preload.cjs before any page script executes so libraries that
// capture Date.now / performance.now at import time (GSAP, Anime.js, etc.)
// bind to the virtual clock.

function install(win) {
  if (!win || win.__seek2mp4VT) return win && win.__seek2mp4VT;

  // 1. Capture native APIs BEFORE any page script runs
  const natives = {
    raf: win.requestAnimationFrame.bind(win),
    caf: win.cancelAnimationFrame.bind(win),
    setTimeout: win.setTimeout.bind(win),
    clearTimeout: win.clearTimeout.bind(win),
    setInterval: win.setInterval.bind(win),
    clearInterval: win.clearInterval.bind(win),
    perfNow: win.performance.now.bind(win.performance),
    Date: win.Date,
    dateNow: win.Date.now.bind(win.Date),
    MathRandom: win.Math.random.bind(win.Math),
    MessageChannel: win.MessageChannel,
    getRandomValues: win.crypto && win.crypto.getRandomValues ? win.crypto.getRandomValues.bind(win.crypto) : null,
    randomUUID: win.crypto && win.crypto.randomUUID ? win.crypto.randomUUID.bind(win.crypto) : null,
    ric: typeof win.requestIdleCallback === 'function' ? win.requestIdleCallback.bind(win) : null,
    cic: typeof win.cancelIdleCallback === 'function' ? win.cancelIdleCallback.bind(win) : null,
    docTimelineCurrentTimeDesc: win.DocumentTimeline && Object.getOwnPropertyDescriptor(win.DocumentTimeline.prototype, 'currentTime'),
    elemAnimate: win.Element && win.Element.prototype && typeof win.Element.prototype.animate === 'function'
      ? win.Element.prototype.animate
      : null
  };

  // 2. Always-on: force visible document state
  try {
    Object.defineProperty(win.Document.prototype, 'hidden', { get: () => false, configurable: true });
    Object.defineProperty(win.Document.prototype, 'visibilityState', { get: () => 'visible', configurable: true });
  } catch {}

  // 3. Always-on (unless SEEK2MP4_SEED_RANDOM=0): seeded deterministic PRNG (sfc32)
  const seedRandom = (typeof process === 'undefined' || !process.env || process.env.SEEK2MP4_SEED_RANDOM !== '0');
  if (seedRandom) {
    let a = 0x9e3779b9, b = 0x243f6a88, c = 0xb7e15162, d = 0x1337c0de;
    const rng = () => {
      a |= 0; b |= 0; c |= 0; d |= 0;
      const t = (a + b | 0) + d | 0;
      d = d + 1 | 0;
      a = b ^ (b >>> 9);
      b = c + (c << 3) | 0;
      c = (c << 21) | (c >>> 11);
      c = c + t | 0;
      return (t >>> 0) / 4294967296;
    };
    win.Math.random = rng;
    if (win.crypto && natives.getRandomValues) {
      win.crypto.getRandomValues = function (arr) {
        const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
        for (let i = 0; i < bytes.length; i++) bytes[i] = (rng() * 256) | 0;
        return arr;
      };
    }
    if (win.crypto && natives.randomUUID) {
      win.crypto.randomUUID = function () {
        const bytes = new Uint8Array(16);
        for (let i = 0; i < 16; i++) bytes[i] = (rng() * 256) | 0;
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const h = Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
      };
    }
  }

  // 4. Virtual clock & driver state
  let active = true; // armed from line 1; disarmed for explicit seek / Remotion / HyperFrames / pure WAAPI/video
  let pausedForReady = false; // temporary native passthrough while awaiting window.ready
  let bootstrapDone = false;
  let virtualNow = 0; // ms
  const EPOCH_MS = 1735689600000; // 2025-01-01T00:00:00.000Z
  const isVirtual = () => active && !pausedForReady;

  const metrics = {
    rafCalls: 0,
    timerCalls: 0,
    zeroTimers: 0,
    canvasDraws: 0,
    webglDraws: 0,
    errors: [],
    ffStats: null
  };

  // Capture page errors from line 1 (with source line when available)
  win.addEventListener('error', (ev) => {
    const msg = (ev && ev.error && ev.error.message) || (ev && ev.message) || 'Unknown error';
    const loc = ev && ev.filename ? ` (${ev.filename}:${ev.lineno || 0}:${ev.colno || 0})` : '';
    metrics.errors.push(String(msg) + loc);
  });
  win.addEventListener('unhandledrejection', (ev) => {
    const r = ev && ev.reason;
    metrics.errors.push('UnhandledRejection: ' + (r && r.message ? r.message : String(r)));
  });

  // Patch performance.now
  win.performance.now = () => (isVirtual() ? virtualNow : natives.perfNow());

  // Patch Date (preserves Date.UTC, Date.parse, instanceof, prototype)
  const NativeDate = natives.Date;
  function VirtualDate(...args) {
    if (!new.target) {
      return isVirtual() ? new NativeDate(Math.floor(EPOCH_MS + virtualNow)).toString() : NativeDate();
    }
    if (args.length === 0) {
      return new NativeDate(isVirtual() ? Math.floor(EPOCH_MS + virtualNow) : natives.dateNow());
    }
    return Reflect.construct(NativeDate, args, new.target);
  }
  VirtualDate.prototype = NativeDate.prototype;
  Object.setPrototypeOf(VirtualDate, NativeDate);
  VirtualDate.now = () => (isVirtual() ? Math.floor(EPOCH_MS + virtualNow) : natives.dateNow());
  VirtualDate.parse = NativeDate.parse;
  VirtualDate.UTC = NativeDate.UTC;
  win.Date = VirtualDate;

  // Patch DocumentTimeline.prototype.currentTime
  if (win.DocumentTimeline && natives.docTimelineCurrentTimeDesc) {
    try {
      Object.defineProperty(win.DocumentTimeline.prototype, 'currentTime', {
        get() {
          if (!isVirtual()) return natives.docTimelineCurrentTimeDesc.get.call(this);
          return virtualNow;
        },
        configurable: true
      });
    } catch {}
  }

  // Virtual rAF queue
  let nextRafId = 1;
  let rafQueue = new Map(); // id -> cb
  const remappedRafIds = new Map(); // virtualId -> nativeRafId

  win.requestAnimationFrame = function (cb) {
    if (!isVirtual()) return natives.raf(cb);
    metrics.rafCalls++;
    const id = 1000000 + nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  win.cancelAnimationFrame = function (id) {
    if (remappedRafIds.has(id)) {
      const nid = remappedRafIds.get(id);
      remappedRafIds.delete(id);
      natives.caf(nid);
      return;
    }
    if (!isVirtual()) return natives.caf(id);
    rafQueue.delete(id);
  };

  // Virtual requestIdleCallback
  let nextIdleId = 1;
  const idleQueue = new Map();
  if (natives.ric && natives.cic) {
    win.requestIdleCallback = function (cb, options) {
      if (!isVirtual()) return natives.ric(cb, options);
      const id = 1000000 + nextIdleId++;
      idleQueue.set(id, cb);
      return id;
    };
    win.cancelIdleCallback = function (id) {
      if (!isVirtual()) return natives.cic(id);
      idleQueue.delete(id);
    };
  }

  // Virtual timer queue
  let nextTimerId = 1;
  let timerSeq = 0;
  const timers = new Map(); // id -> { id, fn, args, due, interval, seq }
  const nativeTimerIds = new Set();
  const remappedTimerIds = new Map(); // virtualId -> { isInterval, nativeId }

  win.setTimeout = function (fn, delay, ...args) {
    if (!isVirtual()) return natives.setTimeout(fn, delay, ...args);
    const d = Math.max(0, Number(delay) || 0);
    // During bootstrap, delay === 0 runs natively so React/Pixi/Lottie init completes
    if (!bootstrapDone && d === 0) {
      metrics.zeroTimers++;
      const nid = natives.setTimeout(() => {
        nativeTimerIds.delete(nid);
        if (typeof fn === 'function') fn(...args);
      }, 0);
      nativeTimerIds.add(nid);
      return nid;
    }
    metrics.timerCalls++;
    const id = 1000000 + nextTimerId++;
    timers.set(id, { id, fn, args, due: virtualNow + d, interval: null, seq: timerSeq++ });
    return id;
  };
  win.clearTimeout = function (id) {
    if (remappedTimerIds.has(id)) {
      const r = remappedTimerIds.get(id);
      remappedTimerIds.delete(id);
      if (r.isInterval) natives.clearInterval(r.nativeId);
      else natives.clearTimeout(r.nativeId);
      return;
    }
    if (!isVirtual()) return natives.clearTimeout(id);
    if (nativeTimerIds.has(id)) {
      nativeTimerIds.delete(id);
      natives.clearTimeout(id);
      return;
    }
    timers.delete(id);
  };
  win.setInterval = function (fn, delay, ...args) {
    if (!isVirtual()) return natives.setInterval(fn, delay, ...args);
    metrics.timerCalls++;
    const d = Math.max(1, Number(delay) || 1);
    const id = 1000000 + nextTimerId++;
    timers.set(id, { id, fn, args, due: virtualNow + d, interval: d, seq: timerSeq++ });
    return id;
  };
  win.clearInterval = function (id) {
    if (remappedTimerIds.has(id)) {
      const r = remappedTimerIds.get(id);
      remappedTimerIds.delete(id);
      if (r.isInterval) natives.clearInterval(r.nativeId);
      else natives.clearTimeout(r.nativeId);
      return;
    }
    if (!isVirtual()) return natives.clearInterval(id);
    timers.delete(id);
  };

  // Track MessageChannel usage (React 19 Scheduler uses MessageChannel)
  let messageChannelUsed = false;
  if (natives.MessageChannel) {
    const OrigMC = natives.MessageChannel;
    win.MessageChannel = function () {
      messageChannelUsed = true;
      return new OrigMC();
    };
    win.MessageChannel.prototype = OrigMC.prototype;
  }

  // Real macrotask yield via MessageChannel (lets React commit flushed state updates)
  const yieldMC = new natives.MessageChannel();
  let yieldResolvers = [];
  yieldMC.port1.onmessage = () => {
    const list = yieldResolvers;
    yieldResolvers = [];
    for (const r of list) r();
  };
  function yieldMacrotask() {
    return new Promise((resolve) => {
      yieldResolvers.push(resolve);
      if (yieldResolvers.length === 1) yieldMC.port2.postMessage(null);
    });
  }

  // 5. WAAPI / CSS animation birth-time tracker
  const animBirthTime = new WeakMap();
  function trackAndPinAnim(a, tMs) {
    try {
      let birth = animBirthTime.get(a);
      if (birth === undefined) {
        birth = tMs;
        animBirthTime.set(a, birth);
      }
      if (a.playState !== 'paused') a.pause();
      const rate = typeof a.playbackRate === 'number' ? a.playbackRate : 1;
      a.currentTime = Math.max(0, (tMs - birth) * rate);
    } catch {}
  }

  function syncWaapi(tMs) {
    if (!isVirtual() || !win.document || typeof win.document.getAnimations !== 'function') return;
    const anims = win.document.getAnimations();
    for (const a of anims) {
      trackAndPinAnim(a, tMs);
    }
  }

  // Preserve CSS animation birth times across compositor resets (display:none -> display:prev)
  // which cause Blink to destroy and re-create CSSAnimation instances.
  let savedCssAnimBirths = null;
  function beginCompositorReset() {
    if (!isVirtual() || !win.document || typeof win.document.getAnimations !== 'function') return;
    const list = [];
    for (const a of win.document.getAnimations()) {
      if (a && a.animationName && a.effect && a.effect.target) {
        const birth = animBirthTime.get(a);
        list.push({
          target: a.effect.target,
          animationName: a.animationName,
          birth: birth !== undefined ? birth : virtualNow
        });
      }
    }
    savedCssAnimBirths = list;
  }
  function endCompositorReset() {
    if (!isVirtual() || !savedCssAnimBirths) return;
    const list = savedCssAnimBirths;
    savedCssAnimBirths = null;
    if (win.document && win.document.documentElement) {
      void win.document.documentElement.offsetHeight;
    }
    if (win.document && typeof win.document.getAnimations === 'function') {
      const anims = win.document.getAnimations();
      for (const a of anims) {
        if (a && a.animationName && a.effect && a.effect.target) {
          const idx = list.findIndex((item) => item.target === a.effect.target && item.animationName === a.animationName);
          if (idx !== -1) {
            animBirthTime.set(a, list[idx].birth);
            list.splice(idx, 1);
          }
        }
      }
    }
    syncWaapi(virtualNow);
  }

  const patchedMethods = [];
  function patchProto(obj, key, wrapper) {
    if (!obj || typeof obj[key] !== 'function') return;
    const orig = obj[key];
    patchedMethods.push([obj, key, orig]);
    obj[key] = wrapper(orig);
  }

  // Hook Element.prototype.animate to capture birth time synchronously
  if (natives.elemAnimate) {
    patchProto(win.Element.prototype, 'animate', (orig) => function (...args) {
      const anim = orig.apply(this, args);
      if (isVirtual() && anim) {
        trackAndPinAnim(anim, virtualNow);
      }
      return anim;
    });
  }

  // Capture CSS animationstart / transitionstart synchronously
  const onCssAnimStart = () => {
    if (isVirtual()) syncWaapi(virtualNow);
  };
  win.addEventListener('animationstart', onCssAnimStart, true);
  win.addEventListener('transitionstart', onCssAnimStart, true);

  // 6. Fast-forward no-op terminal draw guard with automatic bypass
  let isFastForwarding = false;
  let noOpUnsafe = false;
  const allowNoOp = (typeof process === 'undefined' || !process.env || process.env.SEEK2MP4_NOOP_FF !== '0');
  const allowSyncSeek = (typeof process === 'undefined' || !process.env || process.env.SEEK2MP4_VT_SYNC !== '0');
  const canvasClearedState = new WeakMap(); // ctx -> { cleared: boolean, draws: number }

  function noteCanvas2dDraw(ctx, isClear) {
    metrics.canvasDraws++;
    if (noOpUnsafe || !ctx) return;
    let st = canvasClearedState.get(ctx);
    if (!st) {
      st = { cleared: false, draws: 0 };
      canvasClearedState.set(ctx, st);
    }
    if (isClear) {
      st.cleared = true;
    } else {
      st.draws++;
      // If a canvas draws across multiple frames without ever clearing (trail/accumulation), disable no-op
      if (lastSteppedFrame >= 1 && !st.cleared && st.draws > 1) {
        noOpUnsafe = true;
      }
    }
  }

  if (win.CanvasRenderingContext2D) {
    const p2d = win.CanvasRenderingContext2D.prototype;
    patchProto(p2d, 'clearRect', (orig) => function (...args) {
      noteCanvas2dDraw(this, true);
      if (isFastForwarding && allowNoOp && !noOpUnsafe) return;
      return orig.apply(this, args);
    });
    patchProto(p2d, 'fillRect', (orig) => function (x, y, w, h) {
      const c = this.canvas;
      const isFullClear = Boolean(c && x <= 0 && y <= 0 && w >= c.width && h >= c.height);
      noteCanvas2dDraw(this, isFullClear);
      if (isFastForwarding && allowNoOp && !noOpUnsafe) return;
      return orig.call(this, x, y, w, h);
    });
    for (const m of ['strokeRect', 'fill', 'stroke', 'fillText', 'strokeText']) {
      patchProto(p2d, m, (orig) => function (...args) {
        noteCanvas2dDraw(this, false);
        if (isFastForwarding && allowNoOp && !noOpUnsafe) return;
        return orig.apply(this, args);
      });
    }
    patchProto(p2d, 'drawImage', (orig) => function (src, ...rest) {
      noteCanvas2dDraw(this, false);
      if (src && (src instanceof win.HTMLCanvasElement || (win.OffscreenCanvas && src instanceof win.OffscreenCanvas))) {
        noOpUnsafe = true;
      }
      if (isFastForwarding && allowNoOp && !noOpUnsafe) return;
      return orig.call(this, src, ...rest);
    });
    patchProto(p2d, 'getImageData', (orig) => function (...args) {
      noOpUnsafe = true;
      return orig.apply(this, args);
    });
  }
  if (win.HTMLCanvasElement) {
    patchProto(win.HTMLCanvasElement.prototype, 'toDataURL', (orig) => function (...args) {
      noOpUnsafe = true;
      return orig.apply(this, args);
    });
    patchProto(win.HTMLCanvasElement.prototype, 'toBlob', (orig) => function (...args) {
      noOpUnsafe = true;
      return orig.apply(this, args);
    });
  }

  const currentFboMap = new WeakMap();
  for (const ctorName of ['WebGLRenderingContext', 'WebGL2RenderingContext']) {
    const Ctor = win[ctorName];
    if (!Ctor || !Ctor.prototype) continue;
    const proto = Ctor.prototype;
    patchProto(proto, 'bindFramebuffer', (orig) => function (target, fb) {
      currentFboMap.set(this, fb || null);
      return orig.call(this, target, fb);
    });
    patchProto(proto, 'readPixels', (orig) => function (...args) {
      noOpUnsafe = true;
      return orig.apply(this, args);
    });
    patchProto(proto, 'texImage2D', (orig) => function (...args) {
      const last = args[args.length - 1];
      if (last && (last instanceof win.HTMLCanvasElement || (win.OffscreenCanvas && last instanceof win.OffscreenCanvas))) {
        noOpUnsafe = true;
      }
      return orig.apply(this, args);
    });
    for (const m of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'clear']) {
      patchProto(proto, m, (orig) => function (...args) {
        metrics.webglDraws++;
        if (isFastForwarding && allowNoOp && !noOpUnsafe && !currentFboMap.get(this)) return;
        return orig.apply(this, args);
      });
    }
  }

  // 7. Step engine
  let lastSteppedFrame = -1;

  async function drainTimersUpTo(targetMs) {
    let fired = 0;
    while (true) {
      let next = null;
      for (const item of timers.values()) {
        if (item.due <= targetMs + 1e-6) {
          if (!next || item.due < next.due || (item.due === next.due && item.seq < next.seq)) {
            next = item;
          }
        }
      }
      if (!next) break;
      timers.delete(next.id);
      virtualNow = next.due;
      if (next.interval !== null) {
        next.due += next.interval;
        next.seq = timerSeq++;
        timers.set(next.id, next);
      }
      fired++;
      try {
        if (typeof next.fn === 'function') next.fn(...next.args);
        else if (typeof next.fn === 'string') (0, eval)(next.fn);
      } catch (err) {
        metrics.errors.push(err && err.message ? err.message : String(err));
      }
      // Drain microtasks after each timer callback
      await Promise.resolve();
      // Force style recalc + pin any CSS animation/transition started by this timer at exact virtualNow
      if (win.document && win.document.documentElement) {
        void win.document.documentElement.offsetHeight;
        syncWaapi(virtualNow);
      }
      if (fired > 10000) break; // safety guard
    }
    virtualNow = targetMs;
    return fired;
  }

  function flushRaf(targetMs) {
    if (rafQueue.size === 0) return 0;
    const batch = Array.from(rafQueue.values());
    rafQueue = new Map();
    for (const cb of batch) {
      try { cb(targetMs); } catch (err) {
        metrics.errors.push(err && err.message ? err.message : String(err));
      }
    }
    return batch.length;
  }

  function flushIdle() {
    if (idleQueue.size === 0) return;
    const batch = Array.from(idleQueue.values());
    idleQueue.clear();
    for (const cb of batch) {
      try { cb({ didTimeout: false, timeRemaining: () => 16 }); } catch {}
    }
  }

  function hasDueTimer(targetMs) {
    if (timers.size === 0) return false;
    for (const item of timers.values()) {
      if (item.due <= targetMs + 1e-6) return true;
    }
    return false;
  }

  async function stepSingleFrame(frameIdx, stepFps) {
    const targetMs = (frameIdx / stepFps) * 1000;
    const timersFired = await drainTimersUpTo(targetMs);
    if (messageChannelUsed && timersFired > 0) {
      // Allow React Scheduler (MessageChannel) to commit state updates triggered by timers
      await yieldMacrotask();
      await yieldMacrotask();
    }
    flushRaf(targetMs);
    flushIdle();
    if (messageChannelUsed) {
      await yieldMacrotask();
    }
    if (win.document && win.document.documentElement) {
      void win.document.documentElement.offsetHeight;
    }
    syncWaapi(targetMs);
    lastSteppedFrame = frameIdx;
  }

  function stepSingleFrameSync(frameIdx, stepFps) {
    const targetMs = (frameIdx / stepFps) * 1000;
    virtualNow = targetMs;
    flushRaf(targetMs);
    flushIdle();
    if (messageChannelUsed) {
      // A rAF/idle callback just used MessageChannel for the first time; finish asynchronously.
      return yieldMacrotask().then(() => {
        if (win.document && win.document.documentElement) {
          void win.document.documentElement.offsetHeight;
        }
        syncWaapi(targetMs);
        lastSteppedFrame = frameIdx;
      });
    }
    if (win.document && win.document.documentElement) {
      void win.document.documentElement.offsetHeight;
    }
    syncWaapi(targetMs);
    lastSteppedFrame = frameIdx;
    return undefined;
  }

  async function seekToAsync(targetFrame, framesToSkip, stepFps) {
    if (framesToSkip > 0) {
      const ffStart = natives.perfNow();
      isFastForwarding = true;
      for (let f = lastSteppedFrame + 1; f < targetFrame; f++) {
        await stepSingleFrame(f, stepFps);
      }
      isFastForwarding = false;
      const ffMs = natives.perfNow() - ffStart;
      metrics.ffStats = {
        skippedFrames: framesToSkip,
        ffMs: Number(ffMs.toFixed(2)),
        noOpEnabled: allowNoOp && !noOpUnsafe,
        noOpUnsafe
      };
    }
    await stepSingleFrame(targetFrame, stepFps);
  }

  function seekTo(tSec, fps, subframes) {
    bootstrapDone = true;
    const stepFps = (Number(fps) || 60) * Math.max(1, Number(subframes) || 1);
    const targetFrame = Math.max(0, Math.round((Number(tSec) || 0) * stepFps));
    if (targetFrame < lastSteppedFrame) {
      return Promise.reject(new Error(
        `Virtual-time mode cannot rewind from step ${lastSteppedFrame} to ${targetFrame} `
        + `(t=${Number(tSec).toFixed(4)}s). Stateful pages must render monotonically forward.`
      ));
    }
    if (targetFrame === lastSteppedFrame) return undefined;

    const framesToSkip = targetFrame - lastSteppedFrame - 1;
    if (framesToSkip === 0 && !messageChannelUsed && allowSyncSeek) {
      const targetMs = (targetFrame / stepFps) * 1000;
      if (!hasDueTimer(targetMs)) {
        return stepSingleFrameSync(targetFrame, stepFps);
      }
    }
    return seekToAsync(targetFrame, framesToSkip, stepFps);
  }

  function flushQueuedToNative() {
    if (timers.size > 0) {
      const pending = Array.from(timers.values()).sort((a, b) => a.due - b.due || a.seq - b.seq);
      timers.clear();
      for (const item of pending) {
        const delay = Math.max(0, item.due - virtualNow);
        if (item.interval !== null) {
          const nid = natives.setInterval(() => {
            if (typeof item.fn === 'function') item.fn(...item.args);
            else if (typeof item.fn === 'string') (0, eval)(item.fn);
          }, item.interval);
          remappedTimerIds.set(item.id, { isInterval: true, nativeId: nid });
        } else {
          const nid = natives.setTimeout(() => {
            remappedTimerIds.delete(item.id);
            if (typeof item.fn === 'function') item.fn(...item.args);
            else if (typeof item.fn === 'string') (0, eval)(item.fn);
          }, delay);
          remappedTimerIds.set(item.id, { isInterval: false, nativeId: nid });
        }
      }
    }
    if (rafQueue.size > 0) {
      const pendingRaf = Array.from(rafQueue.entries());
      rafQueue = new Map();
      for (const [id, cb] of pendingRaf) {
        const nid = natives.raf((ts) => {
          remappedRafIds.delete(id);
          cb(ts);
        });
        remappedRafIds.set(id, nid);
      }
    }
    if (idleQueue.size > 0 && natives.ric) {
      const pendingIdle = Array.from(idleQueue.values());
      idleQueue.clear();
      for (const cb of pendingIdle) {
        natives.ric(cb);
      }
    }
  }

  async function awaitReady(readyPromise) {
    if (!readyPromise || typeof readyPromise.then !== 'function') return;
    if (typeof win.seek === 'function') {
      disarm();
      await readyPromise;
      return;
    }
    let settled = false;
    Promise.resolve(readyPromise).then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    if (settled) {
      await readyPromise;
      return;
    }
    pausedForReady = true;
    flushQueuedToNative();
    try {
      await readyPromise;
    } finally {
      pausedForReady = false;
    }
  }

  function disarm() {
    active = false;
    pausedForReady = false;
    for (const [obj, key, orig] of patchedMethods) {
      try { obj[key] = orig; } catch {}
    }
    patchedMethods.length = 0;
    win.removeEventListener('animationstart', onCssAnimStart, true);
    win.removeEventListener('transitionstart', onCssAnimStart, true);
    flushQueuedToNative();
  }

  function markBootstrapDone() {
    bootstrapDone = true;
  }

  const api = {
    natives,
    seekTo,
    disarm,
    awaitReady,
    beginCompositorReset,
    endCompositorReset,
    markBootstrapDone,
    isActive: () => active,
    getMetrics: () => ({ ...metrics, noOpUnsafe, messageChannelUsed, virtualNow, lastSteppedFrame })
  };
  win.__seek2mp4VT = api;
  return api;
}

module.exports = { install };
