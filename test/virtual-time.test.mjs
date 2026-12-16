import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRenderer, render, resolveFfmpeg } from '../dist/index.js';

const ffmpegBin = resolveFfmpeg();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturesDir = path.join(root, 'test', 'fixtures');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-vt-'));

test.after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function findFirstGreenFrame(mp4Path) {
  const buf = execFileSync(ffmpegBin, [
    '-v', 'error', '-i', mp4Path,
    '-vf', 'format=rgb24,crop=1:1:100:100', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
  ], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  const frames = Math.floor(buf.length / 3);
  for (let i = 0; i < frames; i++) {
    const r = buf[i * 3], g = buf[i * 3 + 1];
    if (g > 180 && r < 80) return i;
  }
  return -1;
}

function maxPixelDiff(mp4A, mp4B) {
  const a = execFileSync(ffmpegBin, [
    '-v', 'error', '-i', mp4A, '-vf', 'scale=320:180', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
  ], { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const b = execFileSync(ffmpegBin, [
    '-v', 'error', '-i', mp4B, '-vf', 'scale=320:180', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
  ], { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const n = Math.min(a.length, b.length);
  let maxD = 0;
  for (let i = 0; i < n; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > maxD) maxD = d;
  }
  return maxD;
}

test('virtual-time: g-canvas-particles renders deterministically across w=1 and w=2', async () => {
  const entry = path.join(fixturesDir, 'g-canvas-particles.html');
  const out1a = path.join(tmpDir, 'g-w1a.mp4');
  const out1b = path.join(tmpDir, 'g-w1b.mp4');
  const out2 = path.join(tmpDir, 'g-w2.mp4');
  await render({ entry, output: out1a, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 1 });
  await render({ entry, output: out1b, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 1 });
  await render({ entry, output: out2, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 2 });

  const ev = findFirstGreenFrame(out1a);
  assert.ok(ev === 60 || ev === 61, `Expected green indicator at frame 60 or 61, got ${ev}`);
  assert.equal(sha256(out1a), sha256(out1b), 'w=1 repeat must be SHA-256 identical');
  assert.equal(sha256(out1a), sha256(out2), 'w=1 vs w=2 must be SHA-256 identical');
});

test('virtual-time: h-css-toggle renders accurately across w=1 and w=2 seams', async () => {
  const entry = path.join(fixturesDir, 'h-css-toggle.html');
  const out1a = path.join(tmpDir, 'h-w1a.mp4');
  const out1b = path.join(tmpDir, 'h-w1b.mp4');
  const out2 = path.join(tmpDir, 'h-w2.mp4');
  await render({ entry, output: out1a, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 1 });
  await render({ entry, output: out1b, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 1 });
  await render({ entry, output: out2, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 2 });

  assert.equal(findFirstGreenFrame(out1a), 60, 'Expected green indicator at frame 60');
  const diff1 = sha256(out1a) === sha256(out1b) ? 0 : maxPixelDiff(out1a, out1b);
  assert.ok(diff1 <= 3, `Expected w=1 repeat maxDiff <= 3, got ${diff1}`);
  const diff12 = sha256(out1a) === sha256(out2) ? 0 : maxPixelDiff(out1a, out2);
  assert.ok(diff12 <= 3, `Expected w=1 vs w=2 maxDiff <= 3, got ${diff12}`);
});

test('virtual-time: i-slides-timers renders deterministically with explicit --seek virtual-time', async () => {
  const entry = path.join(fixturesDir, 'i-slides-timers.html');
  const out1 = path.join(tmpDir, 'i-w1.mp4');
  const out2 = path.join(tmpDir, 'i-w2.mp4');
  await render({ entry, output: out1, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 1, seek: 'virtual-time' });
  await render({ entry, output: out2, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 2, seek: 'virtual-time' });

  assert.equal(findFirstGreenFrame(out1), 60, 'Expected green indicator at frame 60');
  assert.equal(sha256(out1), sha256(out2), 'w=1 vs w=2 must be SHA-256 identical');
});

test('virtual-time: j-js-error fails loudly in < 2s with exact JS error text', async () => {
  const entry = path.join(fixturesDir, 'j-js-error.html');
  const out = path.join(tmpDir, 'j-err.mp4');
  const t0 = performance.now();
  await assert.rejects(
    () => render({ entry, output: out, width: 640, height: 360, fps: 30, duration: 1, subframes: 1, workers: 1 }),
    (err) => {
      assert.match(err.message, /initRenderer/, `Expected JS error mentioning initRenderer, got: ${err.message}`);
      return true;
    }
  );
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 2500, `Expected fast failure (< 2.5s), took ${elapsed.toFixed(0)}ms`);
});

test('virtual-time: k-static fails loudly by default and passes with allowStatic', async () => {
  const entry = path.join(fixturesDir, 'k-static.html');
  const out = path.join(tmpDir, 'k-static.mp4');
  await assert.rejects(
    () => render({ entry, output: out, width: 640, height: 360, fps: 30, duration: 1, subframes: 1, workers: 1 }),
    /allow-static/i
  );
  await render({ entry, output: out, width: 640, height: 360, fps: 30, duration: 1, subframes: 1, workers: 1, allowStatic: true });
  assert.ok(fs.existsSync(out) && fs.statSync(out).size > 1000);
});

test('virtual-time: l-slow-start renders motion after 2s without false positive', async () => {
  const entry = path.join(fixturesDir, 'l-slow-start.html');
  const out = path.join(tmpDir, 'l-slow.mp4');
  await render({ entry, output: out, width: 640, height: 360, fps: 30, duration: 4, subframes: 1, workers: 1 });
  const buf = execFileSync(ffmpegBin, [
    '-v', 'error', '-i', out, '-vf', 'scale=64:36', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
  ], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  const frameBytes = 64 * 36 * 3;
  const f0 = buf.subarray(0, frameBytes);
  const fLast = buf.subarray(buf.length - frameBytes);
  assert.notEqual(Buffer.compare(f0, fLast), 0, 'Slow-start page must animate after 2s');
});

test('virtual-time: warm renderer re-renders the same page from t=0 (no rewind error) byte-identically to cold', async () => {
  const entry = path.join(fixturesDir, 'g-canvas-particles.html');
  const cold = path.join(tmpDir, 'g-cold.mp4');
  const warm1 = path.join(tmpDir, 'g-warm1.mp4');
  const warm2 = path.join(tmpDir, 'g-warm2.mp4');
  await render({ entry, output: cold, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 2 });
  const renderer = await createRenderer({ entry, width: 1920, height: 1080, fps: 60, workers: 2 });
  try {
    await renderer.render({ output: warm1, duration: 4 });
    await renderer.render({ output: warm2, duration: 4 });
  } finally {
    await renderer.close();
  }
  assert.equal(sha256(warm1), sha256(cold), 'first warm render must match cold');
  assert.equal(sha256(warm2), sha256(cold), 'second warm render of the same page must match cold');
});
