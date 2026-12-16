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
    intersectionObserverCalls: 0,
    resizeObserverCalls: 0,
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

  // 5. WAAPI / CSS animation & SVG SMIL tracker
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const animBirthTime = new WeakMap();
  const explicitStartTime = new WeakMap();
  const explicitCurrentTime = new WeakMap();
  const effectivePlaybackRate = new WeakMap();
  let settingInternalAnimTime = false;

  function isDocTimelineAnim(a) {
    return Boolean(a && win.document && a.timeline === win.document.timeline);
  }

  function getAnimRate(a) {
    if (effectivePlaybackRate.has(a)) return effectivePlaybackRate.get(a);
    return (typeof a.playbackRate === 'number' && Number.isFinite(a.playbackRate)) ? a.playbackRate : 1;
  }

  function trackAndPinAnim(a, tMs) {
    if (!isDocTimelineAnim(a)) return;
    try {
      let birth = animBirthTime.get(a);
      if (birth === undefined) {
        birth = tMs;
        animBirthTime.set(a, birth);
      }
      if (a.playState !== 'paused') a.pause();
      const rate = getAnimRate(a);
      const baseCt = explicitCurrentTime.has(a) ? explicitCurrentTime.get(a) : 0;
      let ct = explicitStartTime.has(a)
        ? (tMs - explicitStartTime.get(a)) * rate
        : baseCt + (tMs - birth) * rate;
      if (rate >= 0 && !explicitStartTime.has(a) && !explicitCurrentTime.has(a)) {
        ct = Math.max(0, ct);
      }
      settingInternalAnimTime = true;
      try {
        a.currentTime = ct;
      } finally {
        settingInternalAnimTime = false;
      }
    } catch {}
  }

  let smilCols = null;
  const smilBirthSec = new WeakMap();
  const smilPaused = new WeakSet();

  function getSmilCollections() {
    if (smilCols) return smilCols;
    if (!win.document || typeof win.document.getElementsByTagNameNS !== 'function') return null;
    smilCols = [
      win.document.getElementsByTagNameNS(SVG_NS, 'animate'),
      win.document.getElementsByTagNameNS(SVG_NS, 'animateTransform'),
      win.document.getElementsByTagNameNS(SVG_NS, 'animateMotion'),
      win.document.getElementsByTagNameNS(SVG_NS, 'set'),
      win.document.getElementsByTagNameNS(SVG_NS, 'animateColor')
    ];
    return smilCols;
  }

  function syncSmil(tSec) {
    const cols = getSmilCollections();
    if (!cols) return;
    if ((cols[0].length | cols[1].length | cols[2].length | cols[3].length | cols[4].length) === 0) return;
    const roots = new Set();
    for (let i = 0; i < cols.length; i++) {
      const col = cols[i];
      for (let j = 0; j < col.length; j++) {
        let cur = col[j] && col[j].ownerSVGElement;
        while (cur) {
          roots.add(cur);
          cur = cur.ownerSVGElement;
        }
      }
    }
    for (const svg of roots) {
      try {
        if (!smilBirthSec.has(svg)) smilBirthSec.set(svg, tSec);
        if (typeof svg.pauseAnimations === 'function'
          && (!smilPaused.has(svg) || (typeof svg.animationsPaused === 'function' && !svg.animationsPaused()))) {
          svg.pauseAnimations();
          smilPaused.add(svg);
        }
        if (typeof svg.setCurrentTime === 'function') {
          svg.setCurrentTime(Math.max(0, tSec - smilBirthSec.get(svg)));
        }
      } catch {}
    }
  }

  function syncWaapi(tMs) {
    if (!isVirtual() || !win.document) return;
    if (typeof win.document.getAnimations === 'function') {
      const anims = win.document.getAnimations();
      for (const a of anims) {
        trackAndPinAnim(a, tMs);
      }
    }
    syncSmil(tMs / 1000);
  }

  // Preserve CSS animation birth times across compositor resets (display:none -> display:prev)
  // which cause Blink to destroy and re-create CSSAnimation instances.
  let savedCssAnimBirths = null;
  function beginCompositorReset() {
    if (!isVirtual() || !win.document || typeof win.document.getAnimations !== 'function') return;
    const list = [];
    for (const a of win.document.getAnimations()) {
      if (isDocTimelineAnim(a) && a.animationName && a.effect && a.effect.target) {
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
        if (isDocTimelineAnim(a) && a.animationName && a.effect && a.effect.target) {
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
  const patchedDescriptors = [];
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

  // Prevent libraries (e.g. Framer Motion) that anchor WAAPI animations via
  // `animation.startTime = performance.now()` from unpausing against real-wall
  // `document.timeline.currentTime` when the page has waited before rendering.
  // Also record explicit startTime / currentTime / reverse() / updatePlaybackRate()
  // so both virtual-time and pure WAAPI (media-seek.cjs) honor playbackRate, negative rates,
  // and startTime accurately.
  if (win.Animation && win.Animation.prototype) {
    const startTimeDesc = Object.getOwnPropertyDescriptor(win.Animation.prototype, 'startTime');
    if (startTimeDesc && typeof startTimeDesc.set === 'function' && startTimeDesc.configurable) {
      patchedDescriptors.push([win.Animation.prototype, 'startTime', startTimeDesc]);
      Object.defineProperty(win.Animation.prototype, 'startTime', {
        configurable: true,
        enumerable: startTimeDesc.enumerable,
        get: startTimeDesc.get,
        set(v) {
          if (isVirtual() && isDocTimelineAnim(this) && typeof v === 'number' && Number.isFinite(v)) {
            animBirthTime.set(this, v);
            explicitStartTime.set(this, v);
            explicitCurrentTime.delete(this);
            try {
              if (this.playState !== 'paused') this.pause();
              const rate = getAnimRate(this);
              settingInternalAnimTime = true;
              try {
                this.currentTime = (virtualNow - v) * rate;
              } finally {
                settingInternalAnimTime = false;
              }
            } catch {}
            return;
          }
          return startTimeDesc.set.call(this, v);
        }
      });
    }
    const currentTimeDesc = Object.getOwnPropertyDescriptor(win.Animation.prototype, 'currentTime');
    if (currentTimeDesc && typeof currentTimeDesc.set === 'function' && currentTimeDesc.configurable) {
      patchedDescriptors.push([win.Animation.prototype, 'currentTime', currentTimeDesc]);
      Object.defineProperty(win.Animation.prototype, 'currentTime', {
        configurable: true,
        enumerable: currentTimeDesc.enumerable,
        get: currentTimeDesc.get,
        set(v) {
          if (!settingInternalAnimTime && active && isDocTimelineAnim(this) && typeof v === 'number' && Number.isFinite(v)) {
            explicitCurrentTime.set(this, v);
            explicitStartTime.delete(this);
            animBirthTime.set(this, virtualNow);
          }
          return currentTimeDesc.set.call(this, v);
        }
      });
    }
    const playbackRateDesc = Object.getOwnPropertyDescriptor(win.Animation.prototype, 'playbackRate');
    if (playbackRateDesc && typeof playbackRateDesc.set === 'function' && playbackRateDesc.configurable) {
      patchedDescriptors.push([win.Animation.prototype, 'playbackRate', playbackRateDesc]);
      Object.defineProperty(win.Animation.prototype, 'playbackRate', {
        configurable: true,
        enumerable: playbackRateDesc.enumerable,
        get: playbackRateDesc.get,
        set(v) {
          if (active && typeof v === 'number' && Number.isFinite(v)) {
            effectivePlaybackRate.set(this, v);
          }
          return playbackRateDesc.set.call(this, v);
        }
      });
    }
    patchProto(win.Animation.prototype, 'reverse', (orig) => function (...args) {
      const prevRate = getAnimRate(this);
      const res = orig.apply(this, args);
      if (active && isDocTimelineAnim(this)) {
        effectivePlaybackRate.set(this, -prevRate);
        explicitStartTime.delete(this);
        animBirthTime.set(this, virtualNow);
        if (typeof this.currentTime === 'number' && Number.isFinite(this.currentTime)) {
          explicitCurrentTime.set(this, this.currentTime);
        }
        if (isVirtual()) {
          try { if (this.playState !== 'paused') this.pause(); } catch {}
        }
      }
      return res;
    });
    patchProto(win.Animation.prototype, 'updatePlaybackRate', (orig) => function (rate, ...rest) {
      const res = orig.apply(this, [rate, ...rest]);
      if (active && typeof rate === 'number' && Number.isFinite(rate)) {
        effectivePlaybackRate.set(this, rate);
      }
      return res;
    });
  }

  // During virtual-time fast-forward (multi-worker segments starting at t > 0), no compositor
  // frames are painted. If a page calls document.startViewTransition(cb) during fast-forward,
  // run the DOM update callback synchronously without starting a deferred visual transition so
  // the DOM state at the segment start matches single-worker rendering deterministically.
  // During normal VT playback, track the active transition's `ready` promise so the very next
  // frame deterministically waits for Blink's async snapshot capture before pinning ::view-transition-*
  // animations (eliminating 1-frame phase jitter across runs/workers).
  let pendingViewTransitionReady = null;
  if (win.Document && win.Document.prototype && typeof win.Document.prototype.startViewTransition === 'function') {
    patchProto(win.Document.prototype, 'startViewTransition', (orig) => function startViewTransition(cbOrOpts) {
      if (!isVirtual()) {
        return orig.apply(this, arguments);
      }
      if (!isFastForwarding) {
        const vtObj = orig.apply(this, arguments);
        if (vtObj && vtObj.ready && typeof vtObj.ready.then === 'function') {
          const p = vtObj.ready.then(() => undefined, () => undefined);
          pendingViewTransitionReady = p;
          p.then(() => { if (pendingViewTransitionReady === p) pendingViewTransitionReady = null; });
        }
        return vtObj;
      }
      const updateFn = typeof cbOrOpts === 'function'
        ? cbOrOpts
        : (cbOrOpts && typeof cbOrOpts.update === 'function' ? cbOrOpts.update : null);
      let updatePromise;
      if (updateFn) {
        try {
          updatePromise = Promise.resolve(updateFn());
        } catch (err) {
          updatePromise = Promise.reject(err);
        }
      } else {
        updatePromise = Promise.resolve();
      }
      const settled = updatePromise.then(() => undefined, () => undefined);
      return {
        updateCallbackDone: updatePromise,
        ready: settled,
        finished: settled,
        types: new Set(),
        skipTransition() {}
      };
    });
  }

  // Track IntersectionObserver / ResizeObserver construction for multi-worker VT warnings.
  if (typeof win.IntersectionObserver === 'function') {
    const OrigIO = win.IntersectionObserver;
    patchedMethods.push([win, 'IntersectionObserver', OrigIO]);
    win.IntersectionObserver = new Proxy(OrigIO, {
      construct(target, args, newTarget) {
        if (active) metrics.intersectionObserverCalls++;
        return Reflect.construct(target, args, newTarget);
      }
    });
  }
  if (typeof win.ResizeObserver === 'function') {
    const OrigRO = win.ResizeObserver;
    natives.ResizeObserver = OrigRO;
    patchedMethods.push([win, 'ResizeObserver', OrigRO]);
    win.ResizeObserver = new Proxy(OrigRO, {
      construct(target, args, newTarget) {
        if (active) metrics.resizeObserverCalls++;
        return Reflect.construct(target, args, newTarget);
      }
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
  let isFastForwardPathSafe = false;
  let noOpUnsafe = false;
  const allowNoOp = (typeof process === 'undefined' || !process.env || process.env.SEEK2MP4_NOOP_FF !== '0');
  const allowSyncSeek = (typeof process === 'undefined' || !process.env || process.env.SEEK2MP4_VT_SYNC !== '0');
  const allowFastFf = (typeof process === 'undefined' || !process.env || process.env.SEEK2MP4_VT_FAST_FF !== '0');
  const canvasClearedState = new WeakMap(); // ctx -> { cleared: boolean, draws: number }
  let lastClearedCtx = null;
  const c2dPendingStyle = new WeakMap(); // ctx -> { hasFill: boolean, fill: any, hasStroke: boolean, stroke: any }
  let lastStyleCtx = null;
  let lastStyleRec = null;
  const dirtyC2dContexts = new Set();
  const validStyleCache = new Set();
  let origFillStyleSet = null;
  let origStrokeStyleSet = null;

  function getStyleRec(ctx, create) {
    if (ctx === lastStyleCtx && lastStyleRec) return lastStyleRec;
    let p = c2dPendingStyle.get(ctx);
    if (!p && create) {
      p = { hasFill: false, fill: undefined, hasStroke: false, stroke: undefined };
      c2dPendingStyle.set(ctx, p);
    }
    if (p) { lastStyleCtx = ctx; lastStyleRec = p; }
    return p;
  }

  // Strict guaranteed-valid CSS color / CanvasGradient / CanvasPattern fast-path check.
  // Any string or value not matching these exact valid forms flushes pending state and delegates
  // directly to Blink so invalid colors are ignored and normalized values match Chromium identically.
  const VALID_HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
  const VALID_RGB_RE = /^rgb\(\s*\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?\s*\)$/;
  const VALID_RGBA_RE = /^rgba\(\s*\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?\s*,\s*(?:\d+(?:\.\d+)?|\.\d+)\s*\)$/;
  const VALID_HSL_RE = /^hsl\(\s*-?\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?%\s*,\s*\d+(?:\.\d+)?%\s*\)$/;
  const VALID_HSLA_RE = /^hsla\(\s*-?\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?%\s*,\s*\d+(?:\.\d+)?%\s*,\s*(?:\d+(?:\.\d+)?|\.\d+)\s*\)$/;

  function isGuaranteedValidStyle(v) {
    if (typeof v === 'string') {
      if (v.length === 0) return false;
      if (validStyleCache.has(v)) return true;
      const c0 = v.charCodeAt(0);
      let ok = false;
      if (c0 === 0x23) ok = VALID_HEX_RE.test(v); // '#'
      else if (c0 === 0x68) ok = VALID_HSL_RE.test(v) || VALID_HSLA_RE.test(v); // 'h'
      else if (c0 === 0x72) ok = VALID_RGB_RE.test(v) || VALID_RGBA_RE.test(v); // 'r'
      if (ok && validStyleCache.size < 2048) validStyleCache.add(v);
      return ok;
    }
    if (v && typeof v === 'object') {
      return Boolean(
        (win.CanvasGradient && v instanceof win.CanvasGradient)
        || (win.CanvasPattern && v instanceof win.CanvasPattern)
      );
    }
    return false;
  }

  function flushC2dContext(ctx) {
    const p = c2dPendingStyle.get(ctx);
    if (!p) return;
    if (p.hasFill && origFillStyleSet) {
      p.hasFill = false;
      try { origFillStyleSet.call(ctx, p.fill); } catch {}
    }
    if (p.hasStroke && origStrokeStyleSet) {
      p.hasStroke = false;
      try { origStrokeStyleSet.call(ctx, p.stroke); } catch {}
    }
    dirtyC2dContexts.delete(ctx);
  }

  function flushAllDeferredC2dStyles() {
    if (dirtyC2dContexts.size === 0) return;
    for (const ctx of dirtyC2dContexts) {
      const p = c2dPendingStyle.get(ctx);
      if (!p) continue;
      if (p.hasFill && origFillStyleSet) {
        p.hasFill = false;
        try { origFillStyleSet.call(ctx, p.fill); } catch {}
      }
      if (p.hasStroke && origStrokeStyleSet) {
        p.hasStroke = false;
        try { origStrokeStyleSet.call(ctx, p.stroke); } catch {}
      }
    }
    dirtyC2dContexts.clear();
  }

  function markNoOpUnsafe() {
    if (!noOpUnsafe) {
      noOpUnsafe = true;
      flushAllDeferredC2dStyles();
    }
  }

  function noteCanvas2dDraw(ctx, isClear) {
    metrics.canvasDraws++;
    if (noOpUnsafe || !ctx) return;
    if (ctx === lastClearedCtx) return;
    let st = canvasClearedState.get(ctx);
    if (!st) {
      st = { cleared: false, draws: 0 };
      canvasClearedState.set(ctx, st);
    }
    if (st.cleared) {
      lastClearedCtx = ctx;
      return;
    }
    if (isClear) {
      st.cleared = true;
      lastClearedCtx = ctx;
    } else {
      st.draws++;
      // If a canvas draws across multiple frames without ever clearing (trail/accumulation), disable no-op
      if (lastSteppedFrame >= 1 && st.draws > 1) {
        markNoOpUnsafe();
      }
    }
  }

  if (win.CanvasRenderingContext2D) {
    const p2d = win.CanvasRenderingContext2D.prototype;
    if (allowFastFf) {
      const fillDesc = Object.getOwnPropertyDescriptor(p2d, 'fillStyle');
      if (fillDesc && typeof fillDesc.get === 'function' && typeof fillDesc.set === 'function' && fillDesc.configurable) {
        origFillStyleSet = fillDesc.set;
        const origGet = fillDesc.get;
        const origSet = fillDesc.set;
        patchedDescriptors.push([p2d, 'fillStyle', fillDesc]);
        Object.defineProperty(p2d, 'fillStyle', {
          configurable: true,
          enumerable: fillDesc.enumerable,
          get() {
            const p = c2dPendingStyle.get(this);
            if (p && p.hasFill) {
              p.hasFill = false;
              origSet.call(this, p.fill);
              if (!p.hasStroke) dirtyC2dContexts.delete(this);
            }
            return origGet.call(this);
          },
          set(v) {
            if (isFastForwarding && allowNoOp && !noOpUnsafe && isGuaranteedValidStyle(v)) {
              const p = getStyleRec(this, true);
              p.fill = v;
              p.hasFill = true;
              dirtyC2dContexts.add(this);
              return;
            }
            const p = getStyleRec(this, false);
            if (p && p.hasFill) {
              p.hasFill = false;
              origSet.call(this, p.fill);
              if (!p.hasStroke) dirtyC2dContexts.delete(this);
            }
            origSet.call(this, v);
          }
        });
      }
      const strokeDesc = Object.getOwnPropertyDescriptor(p2d, 'strokeStyle');
      if (strokeDesc && typeof strokeDesc.get === 'function' && typeof strokeDesc.set === 'function' && strokeDesc.configurable) {
        origStrokeStyleSet = strokeDesc.set;
        const origGet = strokeDesc.get;
        const origSet = strokeDesc.set;
        patchedDescriptors.push([p2d, 'strokeStyle', strokeDesc]);
        Object.defineProperty(p2d, 'strokeStyle', {
          configurable: true,
          enumerable: strokeDesc.enumerable,
          get() {
            const p = c2dPendingStyle.get(this);
            if (p && p.hasStroke) {
              p.hasStroke = false;
              origSet.call(this, p.stroke);
              if (!p.hasFill) dirtyC2dContexts.delete(this);
            }
            return origGet.call(this);
          },
          set(v) {
            if (isFastForwarding && allowNoOp && !noOpUnsafe && isGuaranteedValidStyle(v)) {
              const p = getStyleRec(this, true);
              p.stroke = v;
              p.hasStroke = true;
              dirtyC2dContexts.add(this);
              return;
            }
            const p = getStyleRec(this, false);
            if (p && p.hasStroke) {
              p.hasStroke = false;
              origSet.call(this, p.stroke);
              if (!p.hasFill) dirtyC2dContexts.delete(this);
            }
            origSet.call(this, v);
          }
        });
      }
      patchProto(p2d, 'save', (orig) => function () {
        if (dirtyC2dContexts.size > 0) flushC2dContext(this);
        return orig.call(this);
      });
      patchProto(p2d, 'restore', (orig) => function () {
        if (dirtyC2dContexts.size > 0) {
          const p = c2dPendingStyle.get(this);
          if (p) {
            p.hasFill = false;
            p.hasStroke = false;
            dirtyC2dContexts.delete(this);
          }
        }
        return orig.call(this);
      });
      if (typeof p2d.reset === 'function') {
        patchProto(p2d, 'reset', (orig) => function () {
          if (dirtyC2dContexts.size > 0) {
            const p = c2dPendingStyle.get(this);
            if (p) {
              p.hasFill = false;
              p.hasStroke = false;
              dirtyC2dContexts.delete(this);
            }
          }
          return orig.call(this);
        });
      }
    }
    patchProto(p2d, 'clearRect', (orig) => function (x, y, w, h) {
      noteCanvas2dDraw(this, true);
      if (isFastForwarding && allowNoOp && !noOpUnsafe) return;
      return orig.call(this, x, y, w, h);
    });
    patchProto(p2d, 'fillRect', (orig) => function (x, y, w, h) {
      const c = this.canvas;
      const isFullClear = Boolean(c && x <= 0 && y <= 0 && w >= c.width && h >= c.height);
      noteCanvas2dDraw(this, isFullClear);
      if (isFastForwarding && allowNoOp && !noOpUnsafe) return;
      if (dirtyC2dContexts.size > 0) flushC2dContext(this);
      return orig.call(this, x, y, w, h);
    });
    for (const m of ['strokeRect', 'fill', 'stroke', 'fillText', 'strokeText']) {
      patchProto(p2d, m, (orig) => function () {
        noteCanvas2dDraw(this, false);
        if (isFastForwarding && allowNoOp && !noOpUnsafe) return;
        if (dirtyC2dContexts.size > 0) flushC2dContext(this);
        return orig.apply(this, arguments);
      });
    }
    patchProto(p2d, 'drawImage', (orig) => function (src) {
      noteCanvas2dDraw(this, false);
      if (src && (src instanceof win.HTMLCanvasElement || (win.OffscreenCanvas && src instanceof win.OffscreenCanvas))) {
        markNoOpUnsafe();
      }
      if (isFastForwarding && allowNoOp && !noOpUnsafe) return;
      return orig.apply(this, arguments);
    });
    patchProto(p2d, 'getImageData', (orig) => function () {
      markNoOpUnsafe();
      return orig.apply(this, arguments);
    });
    if (allowFastFf) {
      for (const m of ['clip', 'isPointInPath', 'isPointInStroke']) {
        if (typeof p2d[m] === 'function') {
          patchProto(p2d, m, (orig) => function () {
            markNoOpUnsafe();
            return orig.apply(this, arguments);
          });
        }
      }
      for (const m of ['beginPath', 'closePath', 'moveTo', 'lineTo', 'arc', 'arcTo', 'rect', 'roundRect', 'ellipse', 'quadraticCurveTo', 'bezierCurveTo']) {
        if (typeof p2d[m] === 'function') {
          patchProto(p2d, m, (orig) => function () {
            if (isFastForwardPathSafe && allowNoOp && !noOpUnsafe) {
              if (this === lastClearedCtx) return;
              const st = canvasClearedState.get(this);
              if (st && st.cleared) { lastClearedCtx = this; return; }
            }
            return orig.apply(this, arguments);
          });
        }
      }
    }
  }
  if (win.HTMLCanvasElement) {
    patchProto(win.HTMLCanvasElement.prototype, 'toDataURL', (orig) => function () {
      markNoOpUnsafe();
      return orig.apply(this, arguments);
    });
    patchProto(win.HTMLCanvasElement.prototype, 'toBlob', (orig) => function () {
      markNoOpUnsafe();
      return orig.apply(this, arguments);
    });
  }

  const currentFboMap = new WeakMap();
  let anyFboBound = false;
  for (const ctorName of ['WebGLRenderingContext', 'WebGL2RenderingContext']) {
    const Ctor = win[ctorName];
    if (!Ctor || !Ctor.prototype) continue;
    const proto = Ctor.prototype;
    patchProto(proto, 'bindFramebuffer', (orig) => function (target, fb) {
      if (fb) anyFboBound = true;
      currentFboMap.set(this, fb || null);
      return orig.call(this, target, fb);
    });
    patchProto(proto, 'readPixels', (orig) => function () {
      markNoOpUnsafe();
      return orig.apply(this, arguments);
    });
    patchProto(proto, 'texImage2D', (orig) => function () {
      const last = arguments[arguments.length - 1];
      if (last && (last instanceof win.HTMLCanvasElement || (win.OffscreenCanvas && last instanceof win.OffscreenCanvas))) {
        markNoOpUnsafe();
      }
      return orig.apply(this, arguments);
    });
    for (const m of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'clear']) {
      patchProto(proto, m, (orig) => function () {
        metrics.webglDraws++;
        if (isFastForwarding && allowNoOp && !noOpUnsafe && (!anyFboBound || !currentFboMap.get(this))) return;
        return orig.apply(this, arguments);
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
    if (pendingViewTransitionReady && !isFastForwarding) {
      const p = pendingViewTransitionReady;
      pendingViewTransitionReady = null;
      let tid = null;
      await Promise.race([
        p,
        new Promise((r) => { tid = natives.setTimeout(r, 500); })
      ]);
      if (tid !== null) natives.clearTimeout(tid);
    }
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
      try {
        const lastPathSafeFrame = targetFrame - 1;
        for (let f = lastSteppedFrame + 1; f < targetFrame; f++) {
          isFastForwardPathSafe = allowFastFf && f < lastPathSafeFrame;
          if (allowFastFf && allowSyncSeek && !messageChannelUsed && !hasDueTimer((f / stepFps) * 1000)) {
            const maybeP = stepSingleFrameSync(f, stepFps);
            if (maybeP) await maybeP;
          } else {
            await stepSingleFrame(f, stepFps);
          }
        }
      } finally {
        isFastForwardPathSafe = false;
        flushAllDeferredC2dStyles();
        isFastForwarding = false;
      }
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
    if (framesToSkip === 0 && !messageChannelUsed && !pendingViewTransitionReady && allowSyncSeek) {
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
    flushAllDeferredC2dStyles();
    for (const [obj, key, orig] of patchedMethods) {
      try { obj[key] = orig; } catch {}
    }
    patchedMethods.length = 0;
    for (const [obj, key, desc] of patchedDescriptors) {
      try { Object.defineProperty(obj, key, desc); } catch {}
    }
    patchedDescriptors.length = 0;
    win.removeEventListener('animationstart', onCssAnimStart, true);
    win.removeEventListener('transitionstart', onCssAnimStart, true);
    flushQueuedToNative();
  }

  function markBootstrapDone() {
    bootstrapDone = true;
  }

  function getWaapiState(a) {
    if (!a) return null;
    return {
      explicitStartTime: explicitStartTime.has(a) ? explicitStartTime.get(a) : null,
      explicitCurrentTime: explicitCurrentTime.has(a) ? explicitCurrentTime.get(a) : null,
      effectivePlaybackRate: effectivePlaybackRate.has(a) ? effectivePlaybackRate.get(a) : null
    };
  }

  const api = {
    natives,
    seekTo,
    disarm,
    awaitReady,
    beginCompositorReset,
    endCompositorReset,
    markBootstrapDone,
    getWaapiState,
    isActive: () => active,
    getMetrics: () => ({ ...metrics, noOpUnsafe, messageChannelUsed, virtualNow, lastSteppedFrame })
  };
  win.__seek2mp4VT = api;
  return api;
}

module.exports = { install };
