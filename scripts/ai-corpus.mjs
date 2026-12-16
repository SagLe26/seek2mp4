#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveFfmpeg } from '../dist/index.js';

const ffmpegBin = resolveFfmpeg();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'dist', 'cli.js');
const pagesDir = path.join(root, 'bench', 'ai-pages');
const outDir = path.join(root, '.tmp', 'ai-corpus');
fs.mkdirSync(outDir, { recursive: true });

if (!fs.existsSync(path.join(pagesDir, 'vendor', 'node_modules'))) {
  console.error('Missing bench/ai-pages/vendor/. Run: node bench/ai-pages/setup.mjs');
  process.exit(1);
}

const pages = [
  { id: 'a-gsap', file: 'a-gsap.html', expectedFrame: 60 },
  { id: 'b-react-framer', file: 'b-react-framer.html', expectedFrame: 60 },
  { id: 'c-threejs', file: 'c-threejs.html', expectedFrame: 61 },
  { id: 'd-lottie', file: 'd-lottie.html', expectedFrame: 60 },
  { id: 'e-pixi', file: 'e-pixi.html', expectedFrame: 60 },
  { id: 'f-anime', file: 'f-anime.html', expectedFrame: 60 },
  { id: 'g-canvas-particles', file: 'g-canvas-particles.html', expectedFrame: 61 },
  { id: 'h-css-toggle', file: 'h-css-toggle.html', expectedFrame: 60 },
  { id: 'i-slides-timers', file: 'i-slides-timers.html', expectedFrame: 60 }
];

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, 16);
}

function renderPage(entry, outPath, workers, duration = 6) {
  const t0 = performance.now();
  execFileSync(process.execPath, [
    cli, 'render', entry, '-o', outPath,
    '--width', '1920', '--height', '1080', '--fps', '60',
    '--duration', String(duration), '--subframes', '1', '--workers', String(workers)
  ], { cwd: root, stdio: 'pipe' });
  return performance.now() - t0;
}

function findFirstGreenFrame(mp4Path) {
  // Sample 1x1 pixel at (100, 100) inside the 120x120 indicator at (50, 50)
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

function compareDiff(mp4A, mp4B) {
  const psnrRes = spawnSync(ffmpegBin, [
    '-hide_banner', '-i', mp4A, '-i', mp4B,
    '-lavfi', '[0:v][1:v]psnr', '-f', 'null', '-'
  ], { encoding: 'utf8', windowsHide: true });
  const psnrMatch = /average:([\d.]+|inf)/i.exec(psnrRes.stderr || '');
  const psnrAvg = psnrMatch ? (psnrMatch[1] === 'inf' ? Infinity : Number(psnrMatch[1])) : 0;

  const log = execFileSync(ffmpegBin, [
    '-v', 'error', '-i', mp4A, '-i', mp4B,
    '-filter_complex',
    '[0:v]format=gbrp[a];[1:v]format=gbrp[b];[a][b]blend=all_mode=difference,extractplanes=r+g+b[r][g][b];'
    + '[r]signalstats,metadata=mode=print:key=lavfi.signalstats.YMAX:file=-[mr];'
    + '[g]signalstats,metadata=mode=print:key=lavfi.signalstats.YMAX:file=-[mg];'
    + '[b]signalstats,metadata=mode=print:key=lavfi.signalstats.YMAX:file=-[mb];'
    + '[mr][mg][mb]hstack=inputs=3',
    '-f', 'null', '-'
  ], { maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: 'utf8' });
  let maxD = 0;
  for (const m of log.matchAll(/YMAX=(\d+)/g)) {
    const v = Number(m[1]);
    if (v > maxD) maxD = v;
  }
  return { maxD, psnrAvg };
}

console.log('| Page | Status | Event Frame | w1 Repeat | w1 vs w2 | Wall w1 | Wall w2 |');
console.log('|---|---|---|---|---|---|---|');

let allOk = true;
for (const p of pages) {
  const entry = path.join(pagesDir, p.file);
  const outW1a = path.join(outDir, `${p.id}-w1a.mp4`);
  const outW1b = path.join(outDir, `${p.id}-w1b.mp4`);
  const outW2 = path.join(outDir, `${p.id}-w2.mp4`);
  try {
    const wall1 = renderPage(entry, outW1a, 1);
    renderPage(entry, outW1b, 1);
    const wall2 = renderPage(entry, outW2, 2);
    const sha1a = sha256(outW1a);
    const sha1b = sha256(outW1b);
    const sha2 = sha256(outW2);
    const repeatExact = sha1a === sha1b;
    const repeatDiff = repeatExact ? { maxD: 0, psnrAvg: Infinity } : compareDiff(outW1a, outW1b);
    const w12Exact = sha1a === sha2;
    const w12Diff = w12Exact ? { maxD: 0, psnrAvg: Infinity } : compareDiff(outW1a, outW2);
    const evFrame = findFirstGreenFrame(outW1a);
    const repeatOk = repeatExact || repeatDiff.maxD <= 3 || repeatDiff.psnrAvg >= 60;
    const w12Ok = w12Exact || w12Diff.maxD <= 3 || w12Diff.psnrAvg >= 60;
    const ok = (evFrame === p.expectedFrame || (p.expectedFrame === 61 && evFrame === 60)) && repeatOk && w12Ok;
    if (!ok) allOk = false;
    const fmt = (exact, d) => exact ? 'EXACT' : `${d.psnrAvg.toFixed(1)}dB (max=${d.maxD})`;
    console.log(
      `| ${p.id} | ${ok ? 'PASS' : 'FAIL'} | ${evFrame} (exp ${p.expectedFrame}) | ${fmt(repeatExact, repeatDiff)} | ${fmt(w12Exact, w12Diff)} | ${(wall1 / 1000).toFixed(2)}s | ${(wall2 / 1000).toFixed(2)}s |`
    );
  } catch (err) {
    allOk = false;
    console.log(`| ${p.id} | ERROR | - | - | - | - | - |`);
    console.error(`  ${p.id}: ${err.message}`);
  }
}

process.exit(allOk ? 0 : 1);
