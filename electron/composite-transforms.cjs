'use strict';

// Automatic will-change: transform promoter for JS-animated DOM elements (--composite-transforms).
// Any element whose inline style.transform is non-empty and !== 'none' already establishes a
// stacking context and containing block per CSS Transforms spec. Adding will-change: transform
// tells Chromium's compositor to cache the element's rasterized tiles and transform them on the
// GPU instead of re-rasterizing every frame on fractional translation/scale deltas.
//
// Guards:
// - Never touches #__mk/#__mk2, <html>/<body>, non-root SVG shapes, or author-defined will-change.
// - Skips/demotes elements scaled above maxScale (default 2.0x) so scaled-up content stays sharp.
// - Skips/demotes elements using perspective(...) or transform-style: preserve-3d.
// - Bounds total promoted layer area (default 32 Mpx ~ 128 MB RGBA8 per worker) and single-layer
//   area (8.5 Mpx) to protect VRAM on pages with many huge animated surfaces.

const DEFAULT_MAX_SCALE = 2.0;
const DEFAULT_MAX_LAYERS = 512;
const DEFAULT_MAX_SINGLE_PIXELS = 8_500_000;
const DEFAULT_MAX_TOTAL_PIXELS = 32_000_000;

const TF_FN_RE = /([a-z0-9]+)\s*\(([^)]*)\)/gi;
const PERSPECTIVE_FN_RE = /\bperspective\s*\(/i;

function parseTransformMaxScale(tf) {
  if (!tf || tf === 'none') return 1;
  const lower = tf.toLowerCase();
  if (lower.indexOf('scale') === -1 && lower.indexOf('matrix') === -1) return 1;
  let sx = 1;
  let sy = 1;
  TF_FN_RE.lastIndex = 0;
  let m;
  while ((m = TF_FN_RE.exec(lower)) !== null) {
    const fn = m[1];
    const parts = m[2].split(',').map((s) => parseFloat(s.trim()));
    if (fn === 'scale') {
      const a = Math.abs(parts[0]);
      const b = parts.length > 1 ? Math.abs(parts[1]) : a;
      if (Number.isFinite(a)) sx *= a;
      if (Number.isFinite(b)) sy *= b;
    } else if (fn === 'scalex') {
      const a = Math.abs(parts[0]);
      if (Number.isFinite(a)) sx *= a;
    } else if (fn === 'scaley') {
      const b = Math.abs(parts[0]);
      if (Number.isFinite(b)) sy *= b;
    } else if (fn === 'scale3d') {
      const a = Math.abs(parts[0]);
      const b = Math.abs(parts[1]);
      if (Number.isFinite(a)) sx *= a;
      if (Number.isFinite(b)) sy *= b;
    } else if (fn === 'matrix' && parts.length >= 4) {
      const a = Math.hypot(parts[0], parts[1]);
      const b = Math.hypot(parts[2], parts[3]);
      if (Number.isFinite(a)) sx *= a;
      if (Number.isFinite(b)) sy *= b;
    } else if (fn === 'matrix3d' && parts.length >= 7) {
      const a = Math.hypot(parts[0], parts[1], parts[2]);
      const b = Math.hypot(parts[4], parts[5], parts[6]);
      if (Number.isFinite(a)) sx *= a;
      if (Number.isFinite(b)) sy *= b;
    }
  }
  const maxS = Math.max(sx, sy);
  return Number.isFinite(maxS) ? maxS : 1;
}

function measureLayoutArea(el) {
  if (typeof el.offsetWidth === 'number' && typeof el.offsetHeight === 'number') {
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    if (w > 0 && h > 0) return w * h;
  }
  if (typeof el.getBBox === 'function') {
    try {
      const b = el.getBBox();
      if (b && b.width > 0 && b.height > 0) return Math.ceil(b.width) * Math.ceil(b.height);
    } catch {}
  }
  return 0;
}

function createCompositeTransformPromoter(win, opts = {}) {
  const maxScale = Number(opts.maxScale) > 0 ? Number(opts.maxScale) : DEFAULT_MAX_SCALE;
  const maxLayers = Number(opts.maxLayers) > 0 ? Number(opts.maxLayers) : DEFAULT_MAX_LAYERS;
  const maxSinglePixels = Number(opts.maxSinglePixels) > 0 ? Number(opts.maxSinglePixels) : DEFAULT_MAX_SINGLE_PIXELS;
  const maxTotalPixels = Number(opts.maxTotalPixels) > 0 ? Number(opts.maxTotalPixels) : DEFAULT_MAX_TOTAL_PIXELS;

  const doc = win.document;
  const getCS = typeof win.getComputedStyle === 'function' ? (el) => win.getComputedStyle(el) : null;
  const SVGEl = typeof win.SVGElement === 'function' ? win.SVGElement : null;

  const ourPromoted = new WeakMap();
  const skipped = new WeakSet();
  const dirty = new Set();
  let promotedCount = 0;
  let promotedPixels = 0;
  let fullScansRemaining = 2;
  let mo = null;

  const isNonRootSvg = (el) => Boolean(SVGEl && el instanceof SVGEl && String(el.tagName || '').toLowerCase() !== 'svg');

  const has3dPerspective = (el, tf) => {
    if (PERSPECTIVE_FN_RE.test(tf)) return true;
    if (el.style && el.style.transformStyle === 'preserve-3d') return true;
    if (!getCS) return false;
    try {
      const cs = getCS(el);
      if (cs.transformStyle === 'preserve-3d' || (cs.perspective && cs.perspective !== 'none')) return true;
      const parent = el.parentElement;
      if (parent) {
        const pcs = getCS(parent);
        if (pcs.transformStyle === 'preserve-3d') return true;
      }
    } catch {}
    return false;
  };

  const demote = (el) => {
    const area = ourPromoted.get(el);
    if (area === undefined) return;
    ourPromoted.delete(el);
    promotedCount = Math.max(0, promotedCount - 1);
    promotedPixels = Math.max(0, promotedPixels - area);
    try {
      if (el.style && el.style.willChange === 'transform') el.style.willChange = '';
    } catch {}
    skipped.add(el);
  };

  const inspectElement = (el) => {
    if (!el || el.nodeType !== 1) return;
    const st = el.style;
    if (!st) return;
    const tf = st.transform;

    if (ourPromoted.has(el)) {
      if (tf && tf !== 'none' && (parseTransformMaxScale(tf) > maxScale || PERSPECTIVE_FN_RE.test(tf))) {
        demote(el);
      }
      return;
    }
    if (skipped.has(el)) return;
    if (!tf || tf === 'none') return;

    if (
      el.id === '__mk'
      || el.id === '__mk2'
      || el === doc.documentElement
      || el === doc.body
      || isNonRootSvg(el)
    ) {
      skipped.add(el);
      return;
    }

    const wc = st.willChange;
    if (wc && wc !== 'auto') {
      skipped.add(el);
      return;
    }

    if (parseTransformMaxScale(tf) > maxScale) {
      skipped.add(el);
      return;
    }

    if (has3dPerspective(el, tf)) {
      skipped.add(el);
      return;
    }

    const area = measureLayoutArea(el);
    if (area <= 0) return; // Hidden (e.g. display:none scene); retry when mutated while visible.
    if (area > maxSinglePixels) {
      skipped.add(el);
      return;
    }
    if (promotedCount >= maxLayers || promotedPixels + area > maxTotalPixels) {
      return;
    }

    st.willChange = 'transform';
    ourPromoted.set(el, area);
    promotedCount++;
    promotedPixels += area;
  };

  const flush = () => {
    if (!mo && doc && doc.documentElement) attachObserver();
    if (mo) {
      const recs = mo.takeRecords();
      for (let i = 0; i < recs.length; i++) dirty.add(recs[i].target);
    }
    if (fullScansRemaining > 0 && doc && typeof doc.querySelectorAll === 'function') {
      const all = doc.querySelectorAll('[style]');
      for (let i = 0; i < all.length; i++) dirty.add(all[i]);
      fullScansRemaining--;
    }
    if (dirty.size === 0) return;
    for (const el of dirty) inspectElement(el);
    dirty.clear();
  };

  const attachObserver = () => {
    if (mo || typeof win.MutationObserver !== 'function' || !doc) return;
    const root = doc.documentElement || doc;
    mo = new win.MutationObserver((recs) => {
      for (let i = 0; i < recs.length; i++) dirty.add(recs[i].target);
    });
    mo.observe(root, { attributes: true, attributeFilter: ['style'], subtree: true });
  };

  if (doc && doc.documentElement) {
    attachObserver();
  } else if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('DOMContentLoaded', () => {
      attachObserver();
      flush();
    }, { once: true });
  }

  return {
    flush,
    inspectElement,
    getStats: () => ({ promotedCount, promotedPixels }),
    disconnect: () => {
      if (mo) {
        try { mo.disconnect(); } catch {}
        mo = null;
      }
      dirty.clear();
    }
  };
}

function installCompositeTransforms(win, opts) {
  return createCompositeTransformPromoter(win, opts);
}

module.exports = {
  parseTransformMaxScale,
  createCompositeTransformPromoter,
  installCompositeTransforms,
  DEFAULT_MAX_SCALE,
  DEFAULT_MAX_LAYERS,
  DEFAULT_MAX_SINGLE_PIXELS,
  DEFAULT_MAX_TOTAL_PIXELS
};
