'use strict';
// Grid for atlas mode (--atlas, electron/atlas.html): how many subframes one paint carries and
// how the copies of the page are laid out. A cell is W x (H + 1): the extra row holds the marker.
const ATLAS_MAX_CELLS = 8;
// Per side of the window. Chromium allows 16384, but the measured sizes stay below 8192.
const ATLAS_MAX_DIM = 8192;
// 8 cells of 1080 x 1921. More pixels per paint did not pay off: past this the GPU is the limit.
const ATLAS_MAX_PIXELS = 17e6;

// Largest cell count n <= maxCells that divides sub and fits the limits, in the layout with the
// shortest longest side; null when no grid of 2+ cells fits.
function chooseAtlasGrid(W, H, sub, maxCells = ATLAS_MAX_CELLS) {
  const cellH = H + 1;
  const cap = Math.max(1, Math.min(ATLAS_MAX_CELLS, Math.floor(Number(maxCells) || ATLAS_MAX_CELLS)));
  for (let n = Math.min(cap, sub); n >= 2; n--) {
    if (sub % n !== 0 || n * W * cellH > ATLAS_MAX_PIXELS) continue;
    let best = null;
    for (let cols = 1; cols <= n; cols++) {
      if (n % cols !== 0) continue;
      const rows = n / cols;
      if (cols * W > ATLAS_MAX_DIM || rows * cellH > ATLAS_MAX_DIM) continue;
      const span = Math.max(cols * W, rows * cellH);
      if (!best || span < best.span) best = { cols, rows, span };
    }
    if (best) return { cols: best.cols, rows: best.rows, cells: n, steps: sub / n };
  }
  return null;
}

// Temporal Frame Atlas: for subframes=1 or --nvof, packs up to maxCells consecutive output frames
// into one Chromium paint (no divisibility constraint against subframes).
function chooseTemporalAtlasGrid(W, H, maxCells = ATLAS_MAX_CELLS) {
  const cellH = H + 1;
  const cap = Math.max(1, Math.min(ATLAS_MAX_CELLS, Math.floor(Number(maxCells) || ATLAS_MAX_CELLS)));
  for (let n = cap; n >= 2; n--) {
    if (n * W * cellH > ATLAS_MAX_PIXELS) continue;
    let best = null;
    for (let cols = 1; cols <= n; cols++) {
      if (n % cols !== 0) continue;
      const rows = n / cols;
      if (cols * W > ATLAS_MAX_DIM || rows * cellH > ATLAS_MAX_DIM) continue;
      const span = Math.max(cols * W, rows * cellH);
      if (!best || span < best.span) best = { cols, rows, span };
    }
    if (best) return { cols: best.cols, rows: best.rows, cells: n, steps: 1, temporal: true };
  }
  return null;
}

module.exports = { chooseAtlasGrid, chooseTemporalAtlasGrid, ATLAS_MAX_CELLS, ATLAS_MAX_DIM, ATLAS_MAX_PIXELS };
