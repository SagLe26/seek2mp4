import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  electronDir,
  ensureElectronRuntime,
  GPU_RASTER_ARGS,
  killProcessTree,
  resolveElectronBinary,
  resolveFfmpeg
} from './env.js';
import { getGpuCapabilities, probeAmf, probeNvenc, probeQsv } from './index.js';

const EVENT_PREFIX = '__SEEK2MP4_EVENT__ ';
const MIN_NODE = [22, 12] as const;

export interface SetupOptions {
  ffmpegPath?: string;
  log?: (line: string) => void;
}

function nodeVersionOk(): boolean {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function indent(text: string): string {
  return text.split('\n').map((l) => '        ' + l).join('\n');
}

function ffmpegEncoders(ffmpegBin: string): { version: string; x264: boolean; nvencListed: boolean; qsvListed: boolean; amfListed: boolean } {
  const ver = spawnSync(ffmpegBin, ['-hide_banner', '-version'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const enc = spawnSync(ffmpegBin, ['-hide_banner', '-encoders'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const version = (ver.stdout || '').split(/\r?\n/)[0]?.replace(/\s*Copyright.*$/, '').replace(/^ffmpeg version /, '').trim() || 'unknown version';
  const list = enc.stdout || '';
  return {
    version,
    x264: /\blibx264\b/.test(list),
    nvencListed: /\bh264_nvenc\b/.test(list),
    qsvListed: /\bh264_qsv\b/.test(list),
    amfListed: /\bh264_amf\b/.test(list)
  };
}

// Launches one offscreen Electron worker in probe mode: it creates the WebGL2 accumulator,
// reports the GPU renderer string and exits, without loading a page or encoding.
function probeGpu(electronBin: string): Promise<string> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-setup-'));
  const cfgPath = path.join(tmpDir, 'probe.json');
  const userDataDir = path.join(tmpDir, 'ud');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({
    probeEnvOnly: true,
    W: 16,
    H: 16,
    sub: 1,
    chromiumArgs: GPU_RASTER_ARGS,
    userDataDir,
    parentPid: process.pid
  }));

  return new Promise<string>((resolve, reject) => {
    const proc = spawn(electronBin, [path.join(electronDir(), 'worker.cjs')], {
      env: { ...process.env, SEEK2MP4_CFG: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let out = '';
    let stderr = '';
    let settled = false;
    const finish = (err: Error | null, renderer?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (proc.pid && proc.exitCode === null) killProcessTree(proc.pid);
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      if (err) reject(err);
      else resolve(renderer || '');
    };
    const timer = setTimeout(() => finish(new Error('GPU probe timed out after 60s')), 60000);

    proc.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      for (const line of out.split(/\r?\n/)) {
        if (!line.startsWith(EVENT_PREFIX)) continue;
        try {
          const ev = JSON.parse(line.slice(EVENT_PREFIX.length));
          if (ev.type === 'env') finish(null, String(ev.gpuRenderer || ''));
          else if (ev.type === 'error') finish(new Error(String(ev.message)));
        } catch {}
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    proc.on('error', (err) => finish(err));
    proc.on('exit', (code) => {
      // Give a trailing stdout chunk a moment to arrive before reporting a silent exit.
      setTimeout(() => finish(new Error(
        `Electron exited with code ${code} before reporting a GPU${stderr.trim() ? ': ' + stderr.trim().slice(-500) : ''}`
      )), 200);
    });
  });
}

/**
 * Prefetches the Electron runtime and checks Node.js, ffmpeg and the GPU.
 * Returns true when this machine can render.
 */
export async function setup(options: SetupOptions = {}): Promise<boolean> {
  const log = options.log ?? ((l: string) => console.log(l));
  let ok = true;

  if (nodeVersionOk()) {
    log(`  ok    Node.js ${process.versions.node}`);
  } else {
    log(`  warn  Node.js ${process.versions.node}: Electron 45 expects >= ${MIN_NODE.join('.')}. Install the current LTS from https://nodejs.org`);
  }

  let electronBin = '';
  try {
    const downloaded = await ensureElectronRuntime((l) => log('        ' + l.replace(/^seek2mp4: /, '')));
    electronBin = resolveElectronBinary();
    log(`  ok    Electron runtime ${downloaded ? 'downloaded' : 'already installed'} (${electronBin})`);
  } catch (err) {
    ok = false;
    log(`  FAIL  Electron runtime\n${indent(errorMessage(err))}`);
  }

  try {
    const ffmpegBin = resolveFfmpeg(options.ffmpegPath);
    const { version, x264, nvencListed, qsvListed, amfListed } = ffmpegEncoders(ffmpegBin);
    const nvenc = nvencListed && probeNvenc(ffmpegBin);
    const qsv = qsvListed && probeQsv(ffmpegBin);
    const amf = amfListed && probeAmf(ffmpegBin);
    if (!x264 && !nvenc && !qsv && !amf) {
      ok = false;
      log(`  FAIL  ffmpeg ${version} (${ffmpegBin}) has no working H.264 encoder (libx264/h264_nvenc/h264_qsv/h264_amf).`);
      log('        Use a full build such as gyan.dev "release essentials": https://www.gyan.dev/ffmpeg/builds/');
    } else {
      log(`  ok    ffmpeg ${version} (${ffmpegBin})`);
      log(
        `        encoders: h264_nvenc ${nvenc ? 'yes' : nvencListed ? 'no (driver/GPU)' : 'no'}, `
        + `h264_qsv ${qsv ? 'yes' : qsvListed ? 'no (Intel iGPU)' : 'no'}, `
        + `h264_amf ${amf ? 'yes' : amfListed ? 'no (AMD GPU)' : 'no'}, `
        + `libx264 ${x264 ? 'yes' : 'no'}`
      );
    }
  } catch (err) {
    ok = false;
    log(`  FAIL  ffmpeg\n${indent(errorMessage(err))}`);
  }

  if (electronBin) {
    try {
      const renderer = await probeGpu(electronBin);
      log(`  ok    GPU ${renderer}`);
      const caps = getGpuCapabilities();
      if (caps.nvencAvailable || caps.nvofAvailable || caps.nvencEngines > 0) {
        const nvofText = caps.nvofAvailable ? `yes (API ${caps.nvofApiVersion || 'ok'})` : 'no';
        log(`        hardware: NVENC engines ${caps.nvencEngines} (${caps.nvencEnginesSource}), NVOF optical flow ${nvofText}`);
      }
    } catch (err) {
      ok = false;
      log(`  FAIL  GPU\n${indent(errorMessage(err))}`);
    }
  }

  return ok;
}
