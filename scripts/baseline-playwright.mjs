#!/usr/bin/env node
// Baseline for benchmarks: render a window.seek(t) page the usual way, with Playwright screenshots
// piped into ffmpeg, using several browsers in parallel. Not part of the seek2mp4 package.
//
// Setup (in any folder): npm install playwright && npx playwright install chromium
// Run:  node baseline-playwright.mjs --entry <page.html> -o out.mp4 [options]   (--help)
//
// Method, per browser: launch headless Chromium, load the page, await window.ready and fonts, then
// for its contiguous share of frames: seek to t, wait two animation frames, page.screenshot().
// Seeking uses window.seek(t) when the page defines it. Otherwise (--seek media) it does what a
// Playwright user would write by hand: pause every <video>, set currentTime = t and wait for
// 'seeked' plus the next presented video frame, and set currentTime on document.getAnimations().
// Screenshots stream into one ffmpeg per browser (h264_nvenc constant QP by default). Motion blur
// takes `subframes` screenshots per frame at the same times seek2mp4 uses and averages them with
// ffmpeg tmix. The segments are joined with the concat demuxer (-c copy). Wall time covers
// everything from the first browser launch to the finished MP4.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

function usage() {
  console.log(`Usage: node baseline-playwright.mjs --entry <page.html|url> -o <out.mp4> [options]
  --width <px>        default 1080          --height <px>     default 1920
  --fps <n>           default 60            --duration <s>    default 6
  --browsers <n>      default 6             --format jpeg|png default jpeg
  --quality <0-100>   default 90 (jpeg)     --subframes <n>   default 1 (blur via tmix when > 1)
  --shutter <0-1>     default 0.5           --encoder <name>  default h264_nvenc (or libx264, h264_qsv, h264_amf)
  --qp <n>            default 14            --ffmpeg <path>   default SEEK2MP4_FFMPEG or PATH
  --seek auto|custom|media   default auto: window.seek(t) if the page defines it, else <video> + CSS animations
  --json              print the result as JSON`);
}

const a = process.argv.slice(2);
if (a.includes('-h') || a.includes('--help')) { usage(); process.exit(0); }
const opt = { width: 1080, height: 1920, fps: 60, duration: 6, browsers: 6, format: 'jpeg', quality: 90,
  subframes: 1, shutter: 0.5, encoder: 'h264_nvenc', qp: 14, ffmpeg: process.env.SEEK2MP4_FFMPEG || 'ffmpeg', json: false, seek: 'auto' };
for (let i = 0; i < a.length; i++) {
  const k = a[i];
  const v = () => { if (i + 1 >= a.length) throw new Error(`${k} needs a value`); return a[++i]; };
  if (k === '--entry') opt.entry = v();
  else if (k === '-o' || k === '--output') opt.output = v();
  else if (k === '--format' || k === '--encoder' || k === '--ffmpeg' || k === '--seek') opt[k.slice(2)] = v();
  else if (k === '--json') opt.json = true;
  else if (k.startsWith('--') && k.slice(2) in opt) opt[k.slice(2)] = Number(v());
  else { console.error(`Unknown option ${k}`); usage(); process.exit(1); }
}
if (!opt.entry || !opt.output) { usage(); process.exit(1); }

let chromium;
try {
  ({ chromium } = createRequire(path.join(process.cwd(), 'noop.js'))('playwright'));
} catch {
  console.error('playwright is not installed here. Run: npm install playwright && npx playwright install chromium');
  process.exit(1);
}

const url = /^https?:/.test(opt.entry) ? opt.entry : pathToFileURL(path.resolve(opt.entry)).href;
const totalFrames = Math.round(opt.duration * opt.fps);
const S = Math.max(1, Math.floor(opt.subframes));
const times = (f) => Array.from({ length: S }, (_, k) =>
  Math.min(opt.duration - 1e-4, f / opt.fps + (k / S) * opt.shutter / opt.fps));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-baseline-'));
const nB = Math.max(1, Math.min(opt.browsers, totalFrames));
const per = Math.ceil(totalFrames / nB);

function ffmpegArgs(out) {
  const input = ['-f', 'image2pipe', '-c:v', opt.format === 'png' ? 'png' : 'mjpeg', '-framerate', String(opt.fps * S), '-i', '-'];
  const vf = S > 1
    ? ['-vf', `tmix=frames=${S}:weights=1,select='eq(mod(n\\,${S})\\,${S - 1})',setpts=N/(${opt.fps}*TB)`, '-r', String(opt.fps)]
    : [];
  // h264_qsv: the same arguments as seek2mp4's QSV encoder with the default preset (src/index.ts).
  const enc = opt.encoder === 'libx264'
    ? ['-c:v', 'libx264', '-qp', String(opt.qp), '-preset', 'veryfast']
    : opt.encoder === 'h264_qsv'
      ? ['-c:v', 'h264_qsv', '-preset', 'medium', '-global_quality', String(opt.qp), '-look_ahead', '0', '-bf', '0']
      : opt.encoder === 'h264_amf'
        ? ['-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', String(opt.qp), '-qp_p', String(opt.qp), '-bf', '0']
        : ['-c:v', opt.encoder, '-rc', 'constqp', '-qp', String(opt.qp)];
  const pixFmt = opt.encoder === 'h264_qsv' ? 'nv12' : 'yuv420p';
  return ['-hide_banner', '-loglevel', 'error', '-y', ...input, ...vf, ...enc, '-pix_fmt', pixFmt, out];
}

function run(bin, args, opts = {}) {
  const p = spawn(bin, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, ...opts });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  const done = new Promise((res, rej) => {
    p.on('error', rej);
    p.on('close', (code) => (code === 0 ? res() : rej(new Error(`${path.basename(bin)} exited ${code}: ${err.trim()}`))));
  });
  return { p, done };
}

const write = async (stream, buf) => { if (!stream.write(buf)) await once(stream, 'drain'); };

const timing = { launchMs: [], captureMs: [], screenshotMs: 0, seekMs: 0 };

async function worker(idx, from, to) {
  const seg = path.join(tmp, `seg-${idx}.mp4`);
  const t0 = performance.now();
  const browser = await chromium.launch({ headless: true, args: ['--force-color-profile=srgb', '--hide-scrollbars'] });
  try {
    const page = await browser.newPage({ viewport: { width: opt.width, height: opt.height }, deviceScaleFactor: 1 });
    await page.goto(url, { waitUntil: 'load' });
    const mode = await page.evaluate(async (want) => {
      if (window.ready && typeof window.ready.then === 'function') await window.ready;
      await document.fonts.ready;
      const custom = typeof window.seek === 'function';
      if (want === 'custom' && !custom) throw new Error('page does not define window.seek(t)');
      const m = want === 'auto' ? (custom ? 'custom' : 'media') : want;
      if (m === 'media') {
        const vids = [...document.querySelectorAll('video')];
        if (!vids.length && !document.getAnimations().length) throw new Error('page has no window.seek(t), <video> or CSS animations');
        await Promise.all(vids.map((v) => v.readyState >= 2 ? null : new Promise((r) => v.addEventListener('loadeddata', r, { once: true }))));
        for (const v of vids) { v.muted = true; v.pause(); }
        window.__pwSeek = async (t) => {
          await Promise.all([...document.querySelectorAll('video')].map((v) => new Promise((r) => {
            let left = 2;
            const done = () => { if (--left === 0) r(); };
            setTimeout(r, 1000); // never hang on a frame that does not present
            if ('requestVideoFrameCallback' in v) v.requestVideoFrameCallback(done); else left--;
            v.addEventListener('seeked', done, { once: true });
            v.currentTime = t;
          })));
          for (const a of document.getAnimations()) { a.pause(); a.currentTime = t * 1000; }
        };
      } else {
        window.__pwSeek = (t) => window.seek(t);
      }
      return m;
    }, opt.seek);
    timing.mode = mode;
    timing.launchMs.push(performance.now() - t0);
    const ff = run(opt.ffmpeg, ffmpegArgs(seg));
    const c0 = performance.now();
    for (let f = from; f < to; f++) {
      for (const t of times(f)) {
        const s0 = performance.now();
        await page.evaluate((tt) => Promise.resolve(window.__pwSeek(tt)).then(
          () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))), t);
        const s1 = performance.now();
        const img = await page.screenshot({ type: opt.format, ...(opt.format === 'jpeg' ? { quality: opt.quality } : {}) });
        timing.seekMs += s1 - s0;
        timing.screenshotMs += performance.now() - s1;
        await write(ff.p.stdin, img);
      }
    }
    ff.p.stdin.end();
    await ff.done;
    timing.captureMs.push(performance.now() - c0);
    return seg;
  } finally {
    await browser.close();
  }
}

const w0 = performance.now();
const jobs = [];
for (let i = 0; i < nB; i++) {
  const from = i * per;
  const to = Math.min(totalFrames, from + per);
  if (from < to) jobs.push(worker(i, from, to));
}
const segs = await Promise.all(jobs);
const list = path.join(tmp, 'list.txt');
fs.writeFileSync(list, segs.map((s) => `file '${s.replace(/\\/g, '/')}'`).join('\n'));
await run(opt.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', path.resolve(opt.output)]).done;
const wallMs = performance.now() - w0;
fs.rmSync(tmp, { recursive: true, force: true });

const captures = totalFrames * S;
const result = {
  pipeline: `playwright x${jobs.length} seek=${timing.mode} ${opt.format}${opt.format === 'jpeg' ? ` q${opt.quality}` : ''} + ffmpeg ${opt.encoder} qp ${opt.qp}${S > 1 ? ` + tmix ${S}` : ''}`,
  frames: totalFrames, subframes: S, wallS: +(wallMs / 1000).toFixed(2),
  realtime: +(opt.duration / (wallMs / 1000)).toFixed(2),
  outputBytes: fs.statSync(opt.output).size,
  maxLaunchS: +(Math.max(...timing.launchMs) / 1000).toFixed(2),
  seekMsPerCapture: +(timing.seekMs / captures).toFixed(1),
  screenshotMsPerCapture: +(timing.screenshotMs / captures).toFixed(1),
};
if (opt.json) console.log(JSON.stringify(result));
else console.log(`${result.pipeline}: ${result.frames} frames in ${result.wallS} s (${result.realtime}x realtime), ${result.outputBytes} bytes; `
  + `launch ${result.maxLaunchS} s, seek+2rAF ${result.seekMsPerCapture} ms and screenshot ${result.screenshotMsPerCapture} ms per capture (summed over browsers)`);
