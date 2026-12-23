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
  let pausedForReady = false; // temporary native passthrough for timers/idle while awaiting window.ready
  let bootstrapDone = false;
  let virtualNow = 0; // ms
  const EPOCH_MS = 1735689600000; // 2025-01-01T00:00:00.000Z
  const isVirtual = () => active && !pausedForReady; // timers & idle callbacks
  const isClockVirtual = () => active; // clock, rAF, WAAPI/CSS stay pinned at virtualNow=0 during awaitReady
  const netIdleEnabled = (typeof process === 'undefined' || !process.env || process.env.SEEK2MP4_NET_IDLE !== '0');
  const preBootstrapCssGuard = (typeof process === 'undefined' || !process.env || process.env.SEEK2MP4_VT_PRELOAD_CSS_GUARD !== '0');
  const virtualAudioEnabled = (typeof process === 'undefined' || !process.env || process.env.SEEK2MP4_VIRTUAL_AUDIO !== '0');

  const metrics = {
    rafCalls: 0,
    timerCalls: 0,
    zeroTimers: 0,
    canvasDraws: 0,
    webglDraws: 0,
    intersectionObserverCalls: 0,
    resizeObserverCalls: 0,
    audioContextCalls: 0,
    analyserNodeCalls: 0,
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
  win.performance.now = () => (isClockVirtual() ? virtualNow : natives.perfNow());

  // Patch Date (preserves Date.UTC, Date.parse, instanceof, prototype)
  const NativeDate = natives.Date;
  function VirtualDate(...args) {
    if (!new.target) {
      return isClockVirtual() ? new NativeDate(Math.floor(EPOCH_MS + virtualNow)).toString() : NativeDate();
    }
    if (args.length === 0) {
      return new NativeDate(isClockVirtual() ? Math.floor(EPOCH_MS + virtualNow) : natives.dateNow());
    }
    return Reflect.construct(NativeDate, args, new.target);
  }
  VirtualDate.prototype = NativeDate.prototype;
  Object.setPrototypeOf(VirtualDate, NativeDate);
  VirtualDate.now = () => (isClockVirtual() ? Math.floor(EPOCH_MS + virtualNow) : natives.dateNow());
  VirtualDate.parse = NativeDate.parse;
  VirtualDate.UTC = NativeDate.UTC;
  win.Date = VirtualDate;

  // Patch DocumentTimeline.prototype.currentTime
  if (win.DocumentTimeline && natives.docTimelineCurrentTimeDesc) {
    try {
      Object.defineProperty(win.DocumentTimeline.prototype, 'currentTime', {
        get() {
          if (!isClockVirtual()) return natives.docTimelineCurrentTimeDesc.get.call(this);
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
    if (!isClockVirtual()) return natives.raf(cb);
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
    if (!isClockVirtual()) return natives.caf(id);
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
  const animFfState = new WeakMap();
  const waapiFinished = new WeakSet();
  const suppressedNativeCssEnds = new Map();
  let suppressedClearAfterFrame = -1;
  let settingInternalAnimTime = false;
  let waapiUsed = false;
  let queueMicrotaskUsed = false;
  let waapiJustFinished = false;
  let dispatchingSyntheticCssEvent = false;
  let pendingCssEvents = null;
  let deferredNativeCssEnds = null; // [{ kind, type, target, key, elapsedTime, tMs }] for non-FF runAhead determinism
  // True while a frame is being stepped (stepSingleFrame / stepSingleFrameSync). Blink starts the
  // ::view-transition-* animations at a rendering update that is not tied to our frame steps; when
  // the next frame request comes late (a loaded machine), their animationstart fires between two
  // steps while virtualNow is still the previous frame's time, and pinning them there started the
  // transition one frame early (w=2 differed from w=1 on macOS CI). They are held at their start
  // until the next frame step, which gives them that frame's time, as when the request comes on time.
  let inFrameStep = false;

  function isDocTimelineAnim(a) {
    return Boolean(a && win.document && a.timeline === win.document.timeline);
  }

  function isViewTransitionPseudoAnim(a) {
    const pe = a && a.effect && a.effect.pseudoElement;
    return typeof pe === 'string' && pe.startsWith('::view-transition');
  }

  function getAnimRate(a) {
    if (effectivePlaybackRate.has(a)) return effectivePlaybackRate.get(a);
    return (typeof a.playbackRate === 'number' && Number.isFinite(a.playbackRate)) ? a.playbackRate : 1;
  }

  function markSuppressedNativeCssEnd(target, evType, key) {
    if (!target) return;
    let m = suppressedNativeCssEnds.get(target);
    if (!m) { m = new Map(); suppressedNativeCssEnds.set(target, m); }
    const k = evType + ':' + key;
    m.set(k, (m.get(k) || 0) + 1);
  }

  function clearSuppressedNativeCssEnd(target, evType, key) {
    const m = suppressedNativeCssEnds.get(target);
    if (!m) return;
    m.delete(evType + ':' + key);
    if (m.size === 0) suppressedNativeCssEnds.delete(target);
  }

  function consumeSuppressedNativeCssEnd(target, evType, key) {
    const m = suppressedNativeCssEnds.get(target);
    if (!m) return false;
    const k = evType + ':' + key;
    const n = m.get(k) || 0;
    if (n <= 0) return false;
    if (n === 1) m.delete(k);
    else m.set(k, n - 1);
    if (m.size === 0) suppressedNativeCssEnds.delete(target);
    return true;
  }

  function trackAndPinAnim(a, tMs) {
    if (!isDocTimelineAnim(a)) return;
    try {
      const isCssTransition = typeof a.transitionProperty === 'string' && a.transitionProperty.length > 0;
      const isCssAnimation = typeof a.animationName === 'string' && a.animationName.length > 0;
      const isPureWaapi = !isCssTransition && !isCssAnimation;
      if (isPureWaapi) waapiUsed = true;

      let birth = animBirthTime.get(a);
      if (birth === undefined && !inFrameStep && isViewTransitionPseudoAnim(a)) {
        if (a.playState !== 'paused') a.pause();
        settingInternalAnimTime = true;
        try {
          a.currentTime = 0;
        } finally {
          settingInternalAnimTime = false;
        }
        return;
      }
      if (birth === undefined) {
        birth = tMs;
        animBirthTime.set(a, birth);
        if ((isCssTransition || isCssAnimation) && a.effect && a.effect.target) {
          clearSuppressedNativeCssEnd(
            a.effect.target,
            isCssTransition ? 'transitionend' : 'animationend',
            isCssTransition ? a.transitionProperty : a.animationName
          );
        }
      }
      const rate = getAnimRate(a);
      const baseCt = explicitCurrentTime.has(a) ? explicitCurrentTime.get(a) : 0;
      let ct = explicitStartTime.has(a)
        ? (tMs - explicitStartTime.get(a)) * rate
        : baseCt + (tMs - birth) * rate;
      if (rate >= 0 && !explicitStartTime.has(a) && !explicitCurrentTime.has(a)) {
        ct = Math.max(0, ct);
      }

      if (isPureWaapi && waapiFinished.has(a)) {
        return;
      }

      if (a.playState !== 'paused') a.pause();
      settingInternalAnimTime = true;
      try {
        a.currentTime = ct;
      } finally {
        settingInternalAnimTime = false;
      }

      // Pure WAAPI (Element.prototype.animate): when virtual time reaches endTime, call finish()
      // so anim.finished resolves and anim.onfinish fires deterministically in both normal & FF frames.
      if (isPureWaapi && rate > 0 && a.effect && typeof a.effect.getComputedTiming === 'function' && typeof a.finish === 'function') {
        const timing = a.effect.getComputedTiming();
        const endTime = typeof timing.endTime === 'number' ? timing.endTime : Infinity;
        if (Number.isFinite(endTime) && ct >= endTime - 1e-3) {
          waapiFinished.add(a);
          waapiJustFinished = true;
          try { a.finish(); } catch {}
          return;
        }
      }

      if ((isCssTransition || isCssAnimation) && rate > 0 && a.effect) {
        const target = a.effect.target;
        if (target && typeof target.dispatchEvent === 'function' && typeof a.effect.getComputedTiming === 'function') {
          let st = animFfState.get(a);
          if (!st) {
            st = { run: false, started: false, ended: false, lastIter: 0 };
            animFfState.set(a, st);
            clearSuppressedNativeCssEnd(target, isCssTransition ? 'transitionend' : 'animationend', isCssTransition ? a.transitionProperty : a.animationName);
          }
          if (!st.ended) {
            const timing = a.effect.getComputedTiming();
            const delay = (typeof timing.delay === 'number' && Number.isFinite(timing.delay)) ? timing.delay : 0;
            const duration = (typeof timing.duration === 'number' && Number.isFinite(timing.duration)) ? timing.duration : 0;
            const iterations = (typeof timing.iterations === 'number') ? timing.iterations : 1;
            const activeDuration = (typeof timing.activeDuration === 'number') ? timing.activeDuration : (duration * iterations);
            const endTime = (typeof timing.endTime === 'number') ? timing.endTime : (delay + activeDuration);
            if (isFastForwarding) {
              if (isCssTransition) {
                const prop = a.transitionProperty;
                if (!st.run) {
                  st.run = true;
                  (pendingCssEvents || (pendingCssEvents = [])).push({ kind: 'transition', type: 'transitionrun', target, prop, elapsedTime: 0 });
                }
                if (!st.started && ct >= delay - 1e-3) {
                  st.started = true;
                  const elapsed = Math.max(0, Math.min(duration, ct - delay)) / 1000;
                  (pendingCssEvents || (pendingCssEvents = [])).push({ kind: 'transition', type: 'transitionstart', target, prop, elapsedTime: elapsed });
                }
                if (Number.isFinite(endTime) && activeDuration > 0 && ct >= endTime - 1e-3) {
                  st.ended = true;
                  markSuppressedNativeCssEnd(target, 'transitionend', prop);
                  (pendingCssEvents || (pendingCssEvents = [])).push({ kind: 'transition', type: 'transitionend', target, prop, elapsedTime: activeDuration / 1000 });
                }
              } else if (isCssAnimation) {
                const name = a.animationName;
                if (!st.started && ct >= delay - 1e-3) {
                  st.started = true;
                  st.lastIter = 0;
                  (pendingCssEvents || (pendingCssEvents = [])).push({ kind: 'animation', type: 'animationstart', target, name, elapsedTime: 0 });
                }
                if (st.started && duration > 0 && ct > delay) {
                  const rawIter = Math.floor((ct - delay + 1e-6) / duration);
                  const maxIter = Number.isFinite(iterations) ? Math.max(0, Math.ceil(iterations) - 1) : rawIter;
                  const curIter = Math.min(rawIter, maxIter);
                  if (curIter > st.lastIter) {
                    const arr = pendingCssEvents || (pendingCssEvents = []);
                    for (let k = st.lastIter + 1; k <= curIter; k++) {
                      arr.push({ kind: 'animation', type: 'animationiteration', target, name, elapsedTime: (k * duration) / 1000 });
                    }
                    st.lastIter = curIter;
                  }
                }
                if (Number.isFinite(endTime) && ct >= endTime - 1e-3) {
                  st.ended = true;
                  markSuppressedNativeCssEnd(target, 'animationend', name);
                  (pendingCssEvents || (pendingCssEvents = [])).push({ kind: 'animation', type: 'animationend', target, name, elapsedTime: Math.max(0, activeDuration) / 1000 });
                }
              }
            } else if (Number.isFinite(endTime) && (!isCssTransition || activeDuration > 0) && ct >= endTime - 1e-3) {
              // Normal painted frame: Blink's queued native transitionend/animationend task can race
              // paint commit on frame N (firing before vs after paint). Suppress the racy native task
              // and dispatch deterministically right after frame N paints (at start of frame N+1 with virtualNow=tMs).
              st.ended = true;
              const evType = isCssTransition ? 'transitionend' : 'animationend';
              const key = isCssTransition ? a.transitionProperty : a.animationName;
              markSuppressedNativeCssEnd(target, evType, key);
              (deferredNativeCssEnds || (deferredNativeCssEnds = [])).push({
                kind: isCssTransition ? 'transition' : 'animation',
                type: evType,
                target,
                key,
                elapsedTime: Math.max(0, activeDuration) / 1000,
                tMs
              });
            }
          }
        }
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

  function flushPendingCssEvents(tMs, depth) {
    if (!pendingCssEvents || pendingCssEvents.length === 0) return;
    const events = pendingCssEvents;
    pendingCssEvents = null;
    dispatchingSyntheticCssEvent = true;
    try {
      for (const item of events) {
        try {
          let ev;
          if (item.kind === 'transition') {
            ev = typeof win.TransitionEvent === 'function'
              ? new win.TransitionEvent(item.type, { propertyName: item.prop, elapsedTime: item.elapsedTime, bubbles: true, cancelable: false })
              : new win.Event(item.type, { bubbles: true, cancelable: false });
          } else {
            ev = typeof win.AnimationEvent === 'function'
              ? new win.AnimationEvent(item.type, { animationName: item.name, elapsedTime: item.elapsedTime, bubbles: true, cancelable: false })
              : new win.Event(item.type, { bubbles: true, cancelable: false });
          }
          item.target.dispatchEvent(ev);
        } catch (err) {
          metrics.errors.push(err && err.message ? err.message : String(err));
        }
      }
    } finally {
      dispatchingSyntheticCssEvent = false;
    }
    if (win.document && win.document.documentElement) {
      void win.document.documentElement.offsetHeight;
    }
    if (depth < 2 && typeof win.document.getAnimations === 'function') {
      for (const a of win.document.getAnimations()) trackAndPinAnim(a, tMs);
      if (pendingCssEvents && pendingCssEvents.length > 0) flushPendingCssEvents(tMs, depth + 1);
    }
  }

  function syncWaapi(tMs) {
    if (!isClockVirtual() || !win.document) return;
    if (typeof win.document.getAnimations === 'function') {
      const anims = win.document.getAnimations();
      for (const a of anims) trackAndPinAnim(a, tMs);
      if (pendingCssEvents && pendingCssEvents.length > 0) flushPendingCssEvents(tMs, 0);
    }
    syncSmil(tMs / 1000);
  }

  // Preserve CSS animation birth times across compositor resets (display:none -> display:prev)
  // which cause Blink to destroy and re-create CSSAnimation instances.
  let savedCssAnimBirths = null;
  function beginCompositorReset() {
    if (!isClockVirtual() || !win.document || typeof win.document.getAnimations !== 'function') return;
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
    if (!isClockVirtual() || !savedCssAnimBirths) return;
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

  if (typeof win.queueMicrotask === 'function') {
    patchProto(win, 'queueMicrotask', (orig) => function (cb) {
      queueMicrotaskUsed = true;
      return orig.call(this, cb);
    });
  }

  // Hook Element.prototype.animate to capture birth time synchronously
  if (natives.elemAnimate) {
    patchProto(win.Element.prototype, 'animate', (orig) => function (...args) {
      waapiUsed = true;
      const anim = orig.apply(this, args);
      if (isClockVirtual() && anim) {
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
          if (isClockVirtual() && isDocTimelineAnim(this) && typeof v === 'number' && Number.isFinite(v)) {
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
            waapiFinished.delete(this);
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
        if (isClockVirtual()) {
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
      if (!isClockVirtual()) {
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

  // Track AudioContext / AnalyserNode usage in VT mode (real-time hardware audio clock warnings)
  const wrapAudioCtor = (propName) => {
    if (typeof win[propName] !== 'function') return;
    const OrigCtor = win[propName];
    patchedMethods.push([win, propName, OrigCtor]);
    win[propName] = new Proxy(OrigCtor, {
      construct(target, args, newTarget) {
        if (active) metrics.audioContextCalls++;
        return Reflect.construct(target, args, newTarget);
      }
    });
  };
  wrapAudioCtor('AudioContext');
  wrapAudioCtor('webkitAudioContext');
  if (typeof win.AnalyserNode === 'function') {
    const OrigAnalyser = win.AnalyserNode;
    patchedMethods.push([win, 'AnalyserNode', OrigAnalyser]);
    win.AnalyserNode = new Proxy(OrigAnalyser, {
      construct(target, args, newTarget) {
        if (active) metrics.analyserNodeCalls++;
        return Reflect.construct(target, args, newTarget);
      }
    });
  }
  const BaseAudioCtor = win.BaseAudioContext || win.AudioContext || win.webkitAudioContext;
  if (BaseAudioCtor && BaseAudioCtor.prototype && typeof BaseAudioCtor.prototype.createAnalyser === 'function') {
    patchProto(BaseAudioCtor.prototype, 'createAnalyser', (orig) => function (...args) {
      if (active) metrics.analyserNodeCalls++;
      return orig.apply(this, args);
    });
  }

  // 5b. Initial fetch / XHR / WebAssembly.instantiateStreaming network-idle tracker (opt-out: SEEK2MP4_NET_IDLE=0)
  let netInflight = 0;
  let netStarted = 0;
  let netLastActivity = 0;
  const netChangeListeners = new Set();
  const streamingResponses = new WeakSet();
  const xhrAsyncMap = new WeakMap();
  const notifyNetChange = () => {
    if (netChangeListeners.size === 0) return;
    for (const fn of netChangeListeners) {
      try { fn(); } catch {}
    }
  };
  const isEventStreamHeader = (val) => typeof val === 'string' && /text\/event-stream|multipart\/x-mixed-replace/i.test(val);
  const requestWantsEventStream = (input, init) => {
    try {
      const checkHeaders = (h) => {
        if (!h) return false;
        if (typeof h.get === 'function') return isEventStreamHeader(h.get('accept'));
        if (Array.isArray(h)) {
          for (const pair of h) {
            if (Array.isArray(pair) && String(pair[0] || '').toLowerCase() === 'accept' && isEventStreamHeader(String(pair[1] || ''))) return true;
          }
          return false;
        }
        if (typeof h === 'object') {
          for (const k of Object.keys(h)) {
            if (k.toLowerCase() === 'accept' && isEventStreamHeader(String(h[k] || ''))) return true;
          }
        }
        return false;
      };
      if (init && checkHeaders(init.headers)) return true;
      if (input && typeof input === 'object' && checkHeaders(input.headers)) return true;
    } catch {}
    return false;
  };
  const beginNetOp = (countAsNetStart) => {
    netInflight++;
    if (countAsNetStart) netStarted++;
    netLastActivity = natives.perfNow();
    notifyNetChange();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      netInflight = Math.max(0, netInflight - 1);
      netLastActivity = natives.perfNow();
      notifyNetChange();
    };
  };

  if (netIdleEnabled) {
    if (typeof win.fetch === 'function') {
      patchProto(win, 'fetch', (orig) => function (input, init) {
        if (bootstrapDone || requestWantsEventStream(input, init)) return orig.apply(this, arguments);
        const finish = beginNetOp(true);
        let p;
        try { p = orig.apply(this, arguments); } catch (err) { finish(); throw err; }
        if (p && typeof p.then === 'function') {
          p.then((res) => {
            try {
              const ct = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '';
              if (isEventStreamHeader(ct)) streamingResponses.add(res);
            } catch {}
            finish();
          }, () => { finish(); });
        } else { finish(); }
        return p;
      });
    }
    if (win.Response && win.Response.prototype) {
      for (const m of ['arrayBuffer', 'json', 'text', 'blob', 'bytes']) {
        if (typeof win.Response.prototype[m] === 'function') {
          patchProto(win.Response.prototype, m, (orig) => function (...args) {
            if (bootstrapDone || streamingResponses.has(this)) return orig.apply(this, args);
            const finish = beginNetOp(false);
            let p;
            try { p = orig.apply(this, args); } catch (err) { finish(); throw err; }
            if (p && typeof p.then === 'function') p.then(() => finish(), () => finish());
            else finish();
            return p;
          });
        }
      }
    }
    if (win.XMLHttpRequest && win.XMLHttpRequest.prototype) {
      patchProto(win.XMLHttpRequest.prototype, 'open', (orig) => function (method, url, asyncArg) {
        xhrAsyncMap.set(this, asyncArg !== false);
        return orig.apply(this, arguments);
      });
      patchProto(win.XMLHttpRequest.prototype, 'send', (orig) => function () {
        if (bootstrapDone) return orig.apply(this, arguments);
        if (xhrAsyncMap.get(this) === false) {
          netStarted++;
          netLastActivity = natives.perfNow();
          return orig.apply(this, arguments);
        }
        const finish = beginNetOp(true);
        const onRsc = () => {
          try {
            if (this.readyState === 2) {
              const ct = this.getResponseHeader && this.getResponseHeader('content-type');
              if (isEventStreamHeader(ct)) finish();
            }
          } catch {}
        };
        try {
          this.addEventListener('loadend', finish, { once: true });
          this.addEventListener('readystatechange', onRsc);
        } catch {}
        try { return orig.apply(this, arguments); } catch (err) { finish(); throw err; }
      });
    }
    if (win.WebAssembly) {
      for (const m of ['instantiateStreaming', 'compileStreaming']) {
        if (typeof win.WebAssembly[m] === 'function') {
          patchProto(win.WebAssembly, m, (orig) => function (...args) {
            if (bootstrapDone) return orig.apply(this, args);
            const finish = beginNetOp(true);
            let p;
            try { p = orig.apply(this, args); } catch (err) { finish(); throw err; }
            if (p && typeof p.then === 'function') p.then(() => finish(), () => finish());
            else finish();
            return p;
          });
        }
      }
    }
    if (typeof win.createImageBitmap === 'function') {
      patchProto(win, 'createImageBitmap', (orig) => function (...args) {
        if (bootstrapDone || netStarted === 0) return orig.apply(this, args);
        const finish = beginNetOp(false);
        let p;
        try { p = orig.apply(this, args); } catch (err) { finish(); throw err; }
        if (p && typeof p.then === 'function') p.then(() => finish(), () => finish());
        else finish();
        return p;
      });
    }
    if (BaseAudioCtor && BaseAudioCtor.prototype && typeof BaseAudioCtor.prototype.decodeAudioData === 'function') {
      patchProto(BaseAudioCtor.prototype, 'decodeAudioData', (orig) => function (buf, onOk, onErr) {
        if (bootstrapDone || netStarted === 0) return orig.apply(this, arguments);
        const finish = beginNetOp(false);
        const wrappedOk = typeof onOk === 'function' ? function (...a) { finish(); return onOk.apply(this, a); } : undefined;
        const wrappedErr = typeof onErr === 'function' ? function (...a) { finish(); return onErr.apply(this, a); } : undefined;
        let p;
        try { p = orig.call(this, buf, wrappedOk, wrappedErr); } catch (err) { finish(); throw err; }
        if (p && typeof p.then === 'function') p.then(() => finish(), () => finish());
        else if (!wrappedOk && !wrappedErr) finish();
        return p;
      });
    }
  }

  async function awaitNetIdle(opts = {}) {
    if (!netIdleEnabled) return { waitedMs: 0, timedOut: false, requests: 0 };
    if (netStarted === 0 && netInflight === 0) return { waitedMs: 0, timedOut: false, requests: 0 };
    if (opts && opts.onlyIfInflight && netInflight === 0) {
      return { waitedMs: 0, timedOut: false, requests: netStarted };
    }
    const quietMs = (opts && typeof opts.quietMs === 'number' && Number.isFinite(opts.quietMs)) ? Math.max(0, opts.quietMs) : 50;
    const capMs = (opts && typeof opts.capMs === 'number' && Number.isFinite(opts.capMs)) ? Math.max(50, opts.capMs) : 5000;
    const t0 = natives.perfNow();
    if (netInflight === 0 && (t0 - netLastActivity) >= quietMs) {
      return { waitedMs: 0, timedOut: false, requests: netStarted };
    }
    return new Promise((resolve) => {
      let quietTid = null;
      let capTid = null;
      let settled = false;
      const finish = (timedOut) => {
        if (settled) return;
        settled = true;
        if (quietTid !== null) { natives.clearTimeout(quietTid); quietTid = null; }
        if (capTid !== null) { natives.clearTimeout(capTid); capTid = null; }
        netChangeListeners.delete(check);
        resolve({ waitedMs: Math.round(natives.perfNow() - t0), timedOut, requests: netStarted });
      };
      const check = () => {
        if (settled) return;
        if (netInflight > 0) {
          if (quietTid !== null) { natives.clearTimeout(quietTid); quietTid = null; }
          return;
        }
        const rem = quietMs - (natives.perfNow() - netLastActivity);
        if (rem <= 0) {
          finish(false);
        } else if (quietTid === null) {
          quietTid = natives.setTimeout(() => { quietTid = null; check(); }, Math.ceil(rem));
        }
      };
      netChangeListeners.add(check);
      capTid = natives.setTimeout(() => finish(true), capMs);
      check();
    });
  }

  // 5c. Virtual <audio> element clock & WebAudio currentTime (opt-out: SEEK2MP4_VIRTUAL_AUDIO=0)
  const audioStates = new WeakMap();
  const trackedAudios = new Set();
  let checkedAutoplayAudio = false;
  const isAudioEl = (el) => Boolean(
    el && (
      (typeof win.HTMLAudioElement === 'function' && el instanceof win.HTMLAudioElement)
      || (el.tagName && String(el.tagName).toUpperCase() === 'AUDIO')
    )
  );
  const isVirtualAudio = (el) => active && virtualAudioEnabled && isAudioEl(el);
  const mediaProto = win.HTMLMediaElement && win.HTMLMediaElement.prototype;
  const nativeDurationDesc = mediaProto ? Object.getOwnPropertyDescriptor(mediaProto, 'duration') : null;
  const nativePlaybackRateDesc = mediaProto ? Object.getOwnPropertyDescriptor(mediaProto, 'playbackRate') : null;

  const getAudioState = (el) => {
    let st = audioStates.get(el);
    if (!st) {
      st = { playing: false, ended: false, baseTimeSec: 0, playStartMs: virtualNow, lastTimeupdateMs: -1 };
      audioStates.set(el, st);
    }
    return st;
  };
  const computeAudioTime = (el, st) => {
    let dur = NaN;
    try { dur = nativeDurationDesc && nativeDurationDesc.get ? nativeDurationDesc.get.call(el) : NaN; } catch {}
    if (!st.playing) return Math.max(0, st.baseTimeSec);
    let rate = 1;
    try {
      const r = nativePlaybackRateDesc && nativePlaybackRateDesc.get ? nativePlaybackRateDesc.get.call(el) : 1;
      if (typeof r === 'number' && Number.isFinite(r) && r >= 0) rate = r;
    } catch {}
    const elapsed = Math.max(0, (virtualNow - st.playStartMs) / 1000) * rate;
    let t = st.baseTimeSec + elapsed;
    if (Number.isFinite(dur) && dur > 0 && t >= dur) {
      if (el.loop) { t = t % dur; st.ended = false; }
      else { t = dur; st.baseTimeSec = dur; st.playing = false; st.ended = true; }
    }
    return Math.max(0, t);
  };

  if (virtualAudioEnabled && mediaProto) {
    if (typeof mediaProto.play === 'function') {
      patchProto(mediaProto, 'play', (orig) => function (...args) {
        if (!isVirtualAudio(this)) return orig.apply(this, args);
        const st = getAudioState(this);
        if (st.ended) { st.baseTimeSec = 0; st.ended = false; }
        st.playing = true;
        st.playStartMs = virtualNow;
        trackedAudios.add(this);
        const el = this;
        Promise.resolve().then(() => {
          if (!active) return;
          try { el.dispatchEvent(new win.Event('play')); } catch {}
          try { el.dispatchEvent(new win.Event('playing')); } catch {}
        });
        return Promise.resolve();
      });
    }
    if (typeof mediaProto.pause === 'function') {
      patchProto(mediaProto, 'pause', (orig) => function (...args) {
        if (!isVirtualAudio(this)) return orig.apply(this, args);
        const st = getAudioState(this);
        if (st.playing) {
          st.baseTimeSec = computeAudioTime(this, st);
          st.playing = false;
          try { this.dispatchEvent(new win.Event('pause')); } catch {}
        }
      });
    }
    if (typeof mediaProto.load === 'function') {
      patchProto(mediaProto, 'load', (orig) => function (...args) {
        if (isVirtualAudio(this)) {
          const st = getAudioState(this);
          st.playing = false; st.ended = false; st.baseTimeSec = 0; st.playStartMs = virtualNow; st.lastTimeupdateMs = -1;
        }
        return orig.apply(this, args);
      });
    }
    const ctDesc = Object.getOwnPropertyDescriptor(mediaProto, 'currentTime');
    if (ctDesc && typeof ctDesc.get === 'function' && typeof ctDesc.set === 'function' && ctDesc.configurable) {
      patchedDescriptors.push([mediaProto, 'currentTime', ctDesc]);
      Object.defineProperty(mediaProto, 'currentTime', {
        configurable: true, enumerable: ctDesc.enumerable,
        get() {
          if (!isVirtualAudio(this)) return ctDesc.get.call(this);
          return computeAudioTime(this, getAudioState(this));
        },
        set(v) {
          if (!isVirtualAudio(this)) return ctDesc.set.call(this, v);
          const st = getAudioState(this);
          st.baseTimeSec = Math.max(0, Number(v) || 0);
          st.playStartMs = virtualNow;
          st.ended = false;
          try { this.dispatchEvent(new win.Event('seeked')); } catch {}
          try { this.dispatchEvent(new win.Event('timeupdate')); } catch {}
        }
      });
    }
    const pausedDesc = Object.getOwnPropertyDescriptor(mediaProto, 'paused');
    if (pausedDesc && typeof pausedDesc.get === 'function' && pausedDesc.configurable) {
      patchedDescriptors.push([mediaProto, 'paused', pausedDesc]);
      Object.defineProperty(mediaProto, 'paused', {
        configurable: true, enumerable: pausedDesc.enumerable,
        get() {
          if (!isVirtualAudio(this)) return pausedDesc.get.call(this);
          const st = getAudioState(this);
          computeAudioTime(this, st);
          return !st.playing;
        }
      });
    }
    const endedDesc = Object.getOwnPropertyDescriptor(mediaProto, 'ended');
    if (endedDesc && typeof endedDesc.get === 'function' && endedDesc.configurable) {
      patchedDescriptors.push([mediaProto, 'ended', endedDesc]);
      Object.defineProperty(mediaProto, 'ended', {
        configurable: true, enumerable: endedDesc.enumerable,
        get() {
          if (!isVirtualAudio(this)) return endedDesc.get.call(this);
          const st = getAudioState(this);
          computeAudioTime(this, st);
          return st.ended;
        }
      });
    }
    if (nativePlaybackRateDesc && typeof nativePlaybackRateDesc.set === 'function' && nativePlaybackRateDesc.configurable) {
      patchedDescriptors.push([mediaProto, 'playbackRate', nativePlaybackRateDesc]);
      Object.defineProperty(mediaProto, 'playbackRate', {
        configurable: true, enumerable: nativePlaybackRateDesc.enumerable,
        get: nativePlaybackRateDesc.get,
        set(v) {
          if (isVirtualAudio(this)) {
            const st = audioStates.get(this);
            if (st && st.playing) { st.baseTimeSec = computeAudioTime(this, st); st.playStartMs = virtualNow; }
          }
          return nativePlaybackRateDesc.set.call(this, v);
        }
      });
    }
  }

  if (virtualAudioEnabled && BaseAudioCtor && BaseAudioCtor.prototype) {
    const acCtDesc = Object.getOwnPropertyDescriptor(BaseAudioCtor.prototype, 'currentTime');
    if (acCtDesc && typeof acCtDesc.get === 'function' && acCtDesc.configurable) {
      patchedDescriptors.push([BaseAudioCtor.prototype, 'currentTime', acCtDesc]);
      Object.defineProperty(BaseAudioCtor.prototype, 'currentTime', {
        configurable: true, enumerable: acCtDesc.enumerable,
        get() {
          if (!active || (typeof win.OfflineAudioContext === 'function' && this instanceof win.OfflineAudioContext)) {
            return acCtDesc.get.call(this);
          }
          return virtualNow / 1000;
        }
      });
    }
  }

  function syncVirtualAudio(tMs) {
    if (!active || !virtualAudioEnabled) return;
    if (!checkedAutoplayAudio) {
      checkedAutoplayAudio = true;
      try {
        if (win.document && typeof win.document.querySelectorAll === 'function') {
          for (const el of win.document.querySelectorAll('audio[autoplay]')) {
            const st = getAudioState(el);
            if (!st.playing && !st.ended) { st.playing = true; st.playStartMs = tMs; trackedAudios.add(el); }
          }
        }
      } catch {}
    }
    if (trackedAudios.size === 0) return;
    for (const el of Array.from(trackedAudios)) {
      const st = audioStates.get(el);
      if (!st) { trackedAudios.delete(el); continue; }
      const wasEnded = st.ended;
      computeAudioTime(el, st);
      if (st.playing && (st.lastTimeupdateMs < 0 || tMs - st.lastTimeupdateMs >= 250 - 1e-3)) {
        st.lastTimeupdateMs = tMs;
        try { el.dispatchEvent(new win.Event('timeupdate')); } catch {}
      }
      if (!wasEnded && st.ended) {
        st.lastTimeupdateMs = tMs;
        try { el.dispatchEvent(new win.Event('timeupdate')); } catch {}
        try { el.dispatchEvent(new win.Event('ended')); } catch {}
        trackedAudios.delete(el);
      }
    }
  }

  // Before the first virtual frame is stepped the page loads in real time while the virtual clock is pinned at 0.
  // A slow load (busy machine) lets Blink advance CSS animations/transitions in real time and
  // dispatch start/iteration/end events that cannot have happened at virtual time 0 (round 46:
  // a 500 ms keyframe animation ended during a 600 ms load). Pin the animation back to virtual 0
  // and drop the event unless it is legitimate at virtual 0; Blink re-fires it when virtual time
  // actually reaches it.
  function cssAnimPhaseAtNow(ev) {
    try {
      const target = ev.target;
      if (!target || typeof target.getAnimations !== 'function') return null;
      const isTransition = ev.type.startsWith('transition');
      const key = isTransition ? ev.propertyName : ev.animationName;
      for (const a of target.getAnimations()) {
        if (!isDocTimelineAnim(a)) continue;
        const k = isTransition ? a.transitionProperty : a.animationName;
        if (k !== key || !a.effect || typeof a.effect.getComputedTiming !== 'function') continue;
        return a.effect.getComputedTiming();
      }
    } catch {}
    return null;
  }
  function dropPreBootstrapCssEvent(ev) {
    if (lastSteppedFrame >= 0 || dispatchingSyntheticCssEvent || !isClockVirtual() || !preBootstrapCssGuard) return false;
    syncWaapi(virtualNow);
    const timing = cssAnimPhaseAtNow(ev);
    if (!timing) return false;
    const phase = timing.phase;
    let drop;
    if (ev.type === 'animationend' || ev.type === 'transitionend') drop = phase !== 'after';
    else if (ev.type === 'animationiteration') drop = phase === 'before' || (phase === 'active' && !(timing.currentIteration > 0));
    else drop = phase === 'before'; // animationstart / transitionstart
    if (drop) ev.stopImmediatePropagation();
    return drop;
  }
  const onCssAnimStart = (ev) => {
    if (dropPreBootstrapCssEvent(ev)) return;
    if (!dispatchingSyntheticCssEvent && isClockVirtual()) syncWaapi(virtualNow);
  };
  const onCssAnimIteration = (ev) => {
    dropPreBootstrapCssEvent(ev);
  };
  function flushDeferredNativeCssEnds() {
    if (!deferredNativeCssEnds || deferredNativeCssEnds.length === 0) return;
    const list = deferredNativeCssEnds;
    deferredNativeCssEnds = null;
    const savedNow = virtualNow;
    dispatchingSyntheticCssEvent = true;
    try {
      for (const item of list) {
        virtualNow = item.tMs;
        try {
          const ev = item.kind === 'transition'
            ? (typeof win.TransitionEvent === 'function'
                ? new win.TransitionEvent(item.type, { propertyName: item.key, elapsedTime: item.elapsedTime, bubbles: true, cancelable: false })
                : new win.Event(item.type, { bubbles: true, cancelable: false }))
            : (typeof win.AnimationEvent === 'function'
                ? new win.AnimationEvent(item.type, { animationName: item.key, elapsedTime: item.elapsedTime, bubbles: true, cancelable: false })
                : new win.Event(item.type, { bubbles: true, cancelable: false }));
          item.target.dispatchEvent(ev);
        } catch (err) {
          metrics.errors.push(err && err.message ? err.message : String(err));
        }
      }
    } finally {
      dispatchingSyntheticCssEvent = false;
      virtualNow = savedNow;
    }
    if (win.document && win.document.documentElement) {
      void win.document.documentElement.offsetHeight;
    }
  }

  const onNativeCssEnd = (ev) => {
    if (dropPreBootstrapCssEvent(ev)) return;
    if (dispatchingSyntheticCssEvent || isFastForwarding) return;
    const key = ev.type === 'transitionend' ? ev.propertyName : ev.animationName;
    if (suppressedNativeCssEnds.size > 0 && consumeSuppressedNativeCssEnd(ev.target, ev.type, key)) {
      ev.stopImmediatePropagation();
    }
  };
  win.addEventListener('animationstart', onCssAnimStart, true);
  win.addEventListener('transitionstart', onCssAnimStart, true);
  win.addEventListener('transitionend', onNativeCssEnd, true);
  win.addEventListener('animationend', onNativeCssEnd, true);
  win.addEventListener('animationiteration', onCssAnimIteration, true);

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

  // Round 47: per-canvas save() depth so a clip() inside save()/restore() does not disable no-op
  // fast-forward page-wide (Chart.js clips every chart area). Setting canvas width/height resets the
  // 2D state stack, so the depth is dropped then.
  const c2dSaveDepth = new WeakMap(); // canvas -> depth
  const allowScopedClip = (typeof process === 'undefined' || !process.env || process.env.SEEK2MP4_FF_SCOPED_CLIP !== '0');
  const allowPutImageNoOp = (typeof process === 'undefined' || !process.env || process.env.SEEK2MP4_FF_PUTIMAGE !== '0');
  function saveDepthOf(ctx) {
    const c = ctx && ctx.canvas;
    return c ? (c2dSaveDepth.get(c) || 0) : 0;
  }
  function isPathSkipped(ctx) {
    if (!(isFastForwardPathSafe && allowNoOp && !noOpUnsafe)) return false;
    if (ctx === lastClearedCtx) return true;
    const st = canvasClearedState.get(ctx);
    return Boolean(st && st.cleared);
  }

  // Skip a 2D draw during fast-forward only on a canvas that has been seen cleared (clearRect or a
  // full-canvas fillRect/putImageData). A canvas that is drawn but never cleared keeps its pixels
  // across frames, so dropping its first draws (before the trail heuristic below flags it) loses
  // pixels for good (round 47: a first-frame-only background or accumulating tiles).
  const strictC2dSkip = (typeof process === 'undefined' || !process.env || process.env.SEEK2MP4_FF_STRICT_2D !== '0');
  function canSkip2dDraw(ctx) {
    if (!(isFastForwarding && allowNoOp && !noOpUnsafe)) return false;
    if (!strictC2dSkip) return true;
    if (ctx === lastClearedCtx) return true;
    const st = canvasClearedState.get(ctx);
    return Boolean(st && st.cleared);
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
        const c = this.canvas;
        if (c) c2dSaveDepth.set(c, (c2dSaveDepth.get(c) || 0) + 1);
        return orig.call(this);
      });
      patchProto(p2d, 'restore', (orig) => function () {
        const c = this.canvas;
        if (c) {
          const d = c2dSaveDepth.get(c) || 0;
          if (d > 1) c2dSaveDepth.set(c, d - 1);
          else c2dSaveDepth.delete(c);
        }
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
          if (this.canvas) c2dSaveDepth.delete(this.canvas);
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
      if (canSkip2dDraw(this)) return;
      return orig.call(this, x, y, w, h);
    });
    patchProto(p2d, 'fillRect', (orig) => function (x, y, w, h) {
      const c = this.canvas;
      const isFullClear = Boolean(c && x <= 0 && y <= 0 && w >= c.width && h >= c.height);
      noteCanvas2dDraw(this, isFullClear);
      if (canSkip2dDraw(this)) return;
      if (dirtyC2dContexts.size > 0) flushC2dContext(this);
      return orig.call(this, x, y, w, h);
    });
    for (const m of ['strokeRect', 'fill', 'stroke', 'fillText', 'strokeText']) {
      patchProto(p2d, m, (orig) => function () {
        noteCanvas2dDraw(this, false);
        if (canSkip2dDraw(this)) return;
        if (dirtyC2dContexts.size > 0) flushC2dContext(this);
        return orig.apply(this, arguments);
      });
    }
    patchProto(p2d, 'drawImage', (orig) => function (src) {
      noteCanvas2dDraw(this, false);
      if (src && (src instanceof win.HTMLCanvasElement || (win.OffscreenCanvas && src instanceof win.OffscreenCanvas))) {
        markNoOpUnsafe();
      }
      if (canSkip2dDraw(this)) return;
      return orig.apply(this, arguments);
    });
    if (typeof p2d.putImageData === 'function') {
      patchProto(p2d, 'putImageData', (orig) => function (img, dx, dy) {
        if (!allowPutImageNoOp) return orig.apply(this, arguments);
        // A full-canvas putImageData replaces every pixel (ignores alpha/composite/clip/transform),
        // so it counts as a per-frame clear; a partial one accumulates like any other draw.
        const c = this.canvas;
        const isFull = Boolean(c && arguments.length <= 3 && img && dx <= 0 && dy <= 0
          && img.width + dx >= c.width && img.height + dy >= c.height);
        noteCanvas2dDraw(this, isFull);
        if (canSkip2dDraw(this)) return;
        return orig.apply(this, arguments);
      });
    }
    patchProto(p2d, 'getImageData', (orig) => function () {
      markNoOpUnsafe();
      return orig.apply(this, arguments);
    });
    if (allowFastFf) {
      if (typeof p2d.clip === 'function') {
        patchProto(p2d, 'clip', (orig) => function () {
          if (allowScopedClip && saveDepthOf(this) > 0) {
            // restore() discards this clip, so it cannot leak into a painted frame. When the path
            // feeding it was skipped (fast-forward on a per-frame-cleared canvas), skip it too.
            if (isPathSkipped(this)) return;
            return orig.apply(this, arguments);
          }
          markNoOpUnsafe();
          return orig.apply(this, arguments);
        });
      }
      for (const m of ['isPointInPath', 'isPointInStroke']) {
        if (typeof p2d[m] === 'function') {
          patchProto(p2d, m, (orig) => function () {
            markNoOpUnsafe();
            return orig.apply(this, arguments);
          });
        }
      }
      if (win.HTMLCanvasElement) {
        const cproto = win.HTMLCanvasElement.prototype;
        for (const dim of ['width', 'height']) {
          const d = Object.getOwnPropertyDescriptor(cproto, dim);
          if (d && typeof d.set === 'function' && d.configurable) {
            const origSet = d.set;
            patchedDescriptors.push([cproto, dim, d]);
            Object.defineProperty(cproto, dim, {
              configurable: true,
              enumerable: d.enumerable,
              get: d.get,
              set(v) {
                c2dSaveDepth.delete(this);
                return origSet.call(this, v);
              }
            });
          }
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
    inFrameStep = true;
    try {
      await stepSingleFrameBody(frameIdx, stepFps);
    } finally {
      inFrameStep = false;
    }
  }

  async function stepSingleFrameBody(frameIdx, stepFps) {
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
    syncVirtualAudio(targetMs);
    if (!isFastForwarding && suppressedClearAfterFrame >= 0 && frameIdx > suppressedClearAfterFrame) {
      suppressedNativeCssEnds.clear();
      suppressedClearAfterFrame = -1;
    }
    lastSteppedFrame = frameIdx;
  }

  function stepSingleFrameSync(frameIdx, stepFps) {
    inFrameStep = true;
    let res;
    try {
      res = stepSingleFrameSyncBody(frameIdx, stepFps);
    } finally {
      inFrameStep = false;
    }
    return res;
  }

  function stepSingleFrameSyncBody(frameIdx, stepFps) {
    const targetMs = (frameIdx / stepFps) * 1000;
    virtualNow = targetMs;
    flushRaf(targetMs);
    flushIdle();
    if (messageChannelUsed) {
      // A rAF/idle callback just used MessageChannel for the first time; finish asynchronously.
      return yieldMacrotask().then(() => {
        inFrameStep = true;
        try {
          stepSingleFrameSyncTail(frameIdx, targetMs);
        } finally {
          inFrameStep = false;
        }
      });
    }
    stepSingleFrameSyncTail(frameIdx, targetMs);
    return undefined;
  }

  function stepSingleFrameSyncTail(frameIdx, targetMs) {
    if (win.document && win.document.documentElement) {
      void win.document.documentElement.offsetHeight;
    }
    syncWaapi(targetMs);
    syncVirtualAudio(targetMs);
    if (!isFastForwarding && suppressedClearAfterFrame >= 0 && frameIdx > suppressedClearAfterFrame) {
      suppressedNativeCssEnds.clear();
      suppressedClearAfterFrame = -1;
    }
    lastSteppedFrame = frameIdx;
  }

  async function seekToAsync(targetFrame, framesToSkip, stepFps) {
    if (framesToSkip > 0) {
      const ffStart = natives.perfNow();
      isFastForwarding = true;
      try {
        const lastPathSafeFrame = targetFrame - 1;
        for (let f = lastSteppedFrame + 1; f < targetFrame; f++) {
          isFastForwardPathSafe = allowFastFf && f < lastPathSafeFrame;
          waapiJustFinished = false;
          if (allowFastFf && allowSyncSeek && !messageChannelUsed && !waapiUsed && !hasDueTimer((f / stepFps) * 1000)) {
            const maybeP = stepSingleFrameSync(f, stepFps);
            if (maybeP) await maybeP;
            else if (queueMicrotaskUsed) await Promise.resolve();
          } else {
            await stepSingleFrame(f, stepFps);
          }
          if (waapiJustFinished) {
            waapiJustFinished = false;
            await yieldMacrotask();
          }
        }
      } finally {
        isFastForwardPathSafe = false;
        flushAllDeferredC2dStyles();
        // Only suppress belated native transitionend/animationend for animations STILL alive in
        // document.getAnimations() that already ended synthetically during fast-forward.
        suppressedNativeCssEnds.clear();
        if (win.document && typeof win.document.getAnimations === 'function') {
          try {
            for (const a of win.document.getAnimations()) {
              const st = animFfState.get(a);
              if (st && st.ended && a.effect && a.effect.target) {
                if (typeof a.transitionProperty === 'string' && a.transitionProperty.length > 0) {
                  markSuppressedNativeCssEnd(a.effect.target, 'transitionend', a.transitionProperty);
                } else if (typeof a.animationName === 'string' && a.animationName.length > 0) {
                  markSuppressedNativeCssEnd(a.effect.target, 'animationend', a.animationName);
                }
              }
            }
          } catch {}
        }
        suppressedClearAfterFrame = suppressedNativeCssEnds.size > 0 ? targetFrame + 1 : -1;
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
      const err = new Error(
        `Virtual-time mode cannot rewind from step ${lastSteppedFrame} to ${targetFrame} `
        + `(t=${Number(tSec).toFixed(4)}s). Stateful pages must render monotonically forward.`
      );
      err.code = 'VT_REWIND'; // the capture loop answers it by loading the page again (preload.cjs)
      return Promise.reject(err);
    }
    if (targetFrame === lastSteppedFrame) return undefined;

    if (deferredNativeCssEnds && deferredNativeCssEnds.length > 0) {
      flushDeferredNativeCssEnds();
    }

    const framesToSkip = targetFrame - lastSteppedFrame - 1;
    if (framesToSkip === 0 && !messageChannelUsed && !pendingViewTransitionReady && allowSyncSeek) {
      const targetMs = (targetFrame / stepFps) * 1000;
      if (!hasDueTimer(targetMs)) {
        return stepSingleFrameSync(targetFrame, stepFps);
      }
    }
    return seekToAsync(targetFrame, framesToSkip, stepFps);
  }

  function flushTimersAndIdleToNative() {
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
    if (idleQueue.size > 0 && natives.ric) {
      const pendingIdle = Array.from(idleQueue.values());
      idleQueue.clear();
      for (const cb of pendingIdle) {
        natives.ric(cb);
      }
    }
  }

  function flushQueuedToNative() {
    flushTimersAndIdleToNative();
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
  }

  async function awaitReady(readyPromise, timeoutMs) {
    if (!readyPromise || typeof readyPromise.then !== 'function') return;
    const raceTimeout = (p) => {
      const ms = Number(timeoutMs);
      if (!Number.isFinite(ms) || ms <= 0) return p;
      let tid = null;
      return Promise.race([
        p,
        new Promise((_, reject) => {
          tid = natives.setTimeout(() => {
            reject(new Error(`window.ready timed out after ${ms} ms (use --load-timeout <ms> to increase).`));
          }, ms);
        })
      ]).finally(() => { if (tid !== null) natives.clearTimeout(tid); });
    };
    if (typeof win.seek === 'function') {
      disarm();
      await raceTimeout(readyPromise);
      return;
    }
    let settled = false;
    Promise.resolve(readyPromise).then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    if (settled) {
      await raceTimeout(readyPromise);
      return;
    }
    pausedForReady = true;
    flushTimersAndIdleToNative();
    try {
      await raceTimeout(readyPromise);
    } finally {
      pausedForReady = false;
    }
  }

  function disarm() {
    active = false;
    pausedForReady = false;
    trackedAudios.clear();
    suppressedNativeCssEnds.clear();
    deferredNativeCssEnds = null;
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
    win.removeEventListener('transitionend', onNativeCssEnd, true);
    win.removeEventListener('animationend', onNativeCssEnd, true);
    win.removeEventListener('animationiteration', onCssAnimIteration, true);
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
    awaitNetIdle,
    beginCompositorReset,
    endCompositorReset,
    markBootstrapDone,
    getWaapiState,
    isActive: () => active,
    getMetrics: () => ({ ...metrics, noOpUnsafe, messageChannelUsed, waapiUsed, virtualNow, lastSteppedFrame })
  };
  win.__seek2mp4VT = api;
  return api;
}

module.exports = { install };
