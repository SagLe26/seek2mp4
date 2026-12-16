'use strict';

// Skia Ganesh switches Canvas 2D text from 1:1 DirectMaskSubRun (<= 162 px) to Signed Distance
// Field Text (SDFT, 163..~470 px) in the persistent GPU-process GrDrawOpAtlas. We use a small
// safety margin at 160 device pixels and fail closed (non-splittable / SDFT-dirty) when unsure.
const SDFT_DEVICE_FONT_PX_THRESHOLD = 160;

const PRE_SIZE_KEYWORDS = new Set([
  'normal', 'italic', 'oblique',
  'small-caps',
  'bold', 'bolder', 'lighter',
  'ultra-condensed', 'extra-condensed', 'condensed', 'semi-condensed',
  'semi-expanded', 'expanded', 'extra-expanded', 'ultra-expanded'
]);

const ABSOLUTE_SIZE_PX = {
  'xx-small': 9,
  'x-small': 10,
  'small': 13,
  'medium': 16,
  'large': 18,
  'x-large': 24,
  'xx-large': 32,
  'xxx-large': 48
};

const ANGLE_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:deg|rad|grad|turn)$/i;
const UNITLESS_NUM_RE = /^(?:\d+\.?\d*|\.\d+)$/;
const PERCENT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?%$/;
const LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|pt|pc|in|cm|mm|q|em|rem)$/i;

function parseSizeToken(token, basePx) {
  if (!token) return null;
  const slashIdx = token.indexOf('/');
  const sizePart = slashIdx >= 0 ? token.slice(0, slashIdx) : token;
  if (!sizePart) return null;
  const m = LENGTH_RE.exec(sizePart);
  if (m) {
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val < 0) return null;
    switch (m[2].toLowerCase()) {
      case 'px': return val;
      case 'pt': return val * (96 / 72);
      case 'pc': return val * 16;
      case 'in': return val * 96;
      case 'cm': return val * (96 / 2.54);
      case 'mm': return val * (96 / 25.4);
      case 'q': return val * (96 / 101.6);
      case 'em':
      case 'rem': return val * basePx;
      default: return null;
    }
  }
  const lower = sizePart.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ABSOLUTE_SIZE_PX, lower)) {
    return ABSOLUTE_SIZE_PX[lower];
  }
  return null;
}

/**
 * Parses the CSS font-size (in CSS pixels) from a Canvas 2D `ctx.font` string.
 * Returns null when the size cannot be determined reliably (e.g. calc(), var(), vw, %, unknown).
 */
function parseFontSizePx(fontStr, basePx = 16) {
  if (typeof fontStr !== 'string') return null;
  const trimmed = fontStr.trim();
  if (!trimmed) return null;
  const base = Number.isFinite(basePx) && basePx > 0 ? basePx : 16;
  const tokens = trimmed.split(/\s+/);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    // Quotes or parentheses before font-size indicate font-family or CSS functions (calc/var/clamp).
    if (tok[0] === '"' || tok[0] === "'" || tok.indexOf('(') >= 0) return null;
    const lower = tok.toLowerCase();
    if (PRE_SIZE_KEYWORDS.has(lower)) continue;
    if (ANGLE_RE.test(tok)) continue;
    if (UNITLESS_NUM_RE.test(tok)) continue;
    // font-stretch can be a percentage before font-size (e.g. "bold 125% 24px Arial").
    if (PERCENT_RE.test(tok)) {
      if (i + 1 < tokens.length && parseSizeToken(tokens[i + 1], base) !== null) {
        continue;
      }
      return null;
    }
    return parseSizeToken(tok, base);
  }
  return null;
}

/**
 * Computes the maximum linear scale factor (largest singular value) of a 2D affine matrix {a,b,c,d}.
 * Returns null if the transform is missing or non-finite.
 */
function getMatrixMaxScale(m) {
  if (!m || typeof m !== 'object') return null;
  const a = Number(m.a);
  const b = Number(m.b);
  const c = Number(m.c);
  const d = Number(m.d);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c) || !Number.isFinite(d)) {
    return null;
  }
  if (b === 0 && c === 0) {
    return Math.max(Math.abs(a), Math.abs(d));
  }
  const p = a * a + b * b + c * c + d * d;
  const det = a * d - b * c;
  const disc = Math.max(0, p * p - 4 * det * det);
  return Math.sqrt(Math.max(0, (p + Math.sqrt(disc)) * 0.5));
}

function computeDeviceFontPx(fontStr, transform, dpr = 1, basePx = 16) {
  const fontPx = parseFontSizePx(fontStr, basePx);
  if (fontPx === null) return null;
  const scale = getMatrixMaxScale(transform);
  if (scale === null) return null;
  const ratio = Number(dpr);
  if (!Number.isFinite(ratio) || ratio <= 0) return null;
  return fontPx * scale * ratio;
}

/**
 * Returns true if the text draw may use Skia SDFT (> 160 device px) or if size/transform is uncertain.
 */
function isSdftDeviceFont(fontStr, transform, dpr = 1, basePx = 16) {
  const devicePx = computeDeviceFontPx(fontStr, transform, dpr, basePx);
  if (devicePx === null) return true;
  return devicePx > SDFT_DEVICE_FONT_PX_THRESHOLD;
}

module.exports = {
  SDFT_DEVICE_FONT_PX_THRESHOLD,
  parseFontSizePx,
  getMatrixMaxScale,
  computeDeviceFontPx,
  isSdftDeviceFont
};
