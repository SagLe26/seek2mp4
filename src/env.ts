import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DITHER_SEED = 1701;

export const CPU_RASTER_ARGS = ['--force-color-profile=srgb', '--disable-lcd-text'];

export const GPU_RASTER_ARGS = [
  ...CPU_RASTER_ARGS,
  '--use-angle=d3d11',
  '--enable-gpu',
  '--ignore-gpu-blocklist',
  '--enable-gpu-rasterization',
  '--enable-accelerated-2d-canvas',
  '--disable-features=StatefulMemoryPressure'
];

/**
 * Chromium switches for the portable CPU backend: software compositing (Chromium's fastest
 * no-GPU path; SwiftShader GPU compositing measured ~10x slower at 1080x1920), with WebGL kept
 * alive through SwiftShader so three.js / PixiJS pages still render.
 */
export const CPU_BACKEND_ARGS = [
  ...CPU_RASTER_ARGS,
  '--use-gl=angle',
  '--use-angle=swiftshader-webgl',
  '--enable-unsafe-swiftshader',
  '--disable-features=StatefulMemoryPressure'
];

/**
 * Which capture backend renders a job:
 * - 'gpu': Windows, Direct3D 11 shared textures (+ NVENC / NVOF when present). The fast path.
 * - 'cpu': everything else (Linux, macOS, cloud VMs, Colab, containers without a GPU), or
 *   SEEK2MP4_BACKEND=cpu anywhere. Electron paints offscreen into a CPU bitmap, JS accumulates
 *   subframes and packs YUV, ffmpeg encodes (h264_nvenc when ffmpeg has it, else libx264).
 */
export type Backend = 'gpu' | 'cpu';

export function resolveBackend(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Backend {
  const v = String(env.SEEK2MP4_BACKEND || '').trim().toLowerCase();
  if (v === 'cpu') return 'cpu';
  if (platform !== 'win32') return 'cpu';
  return 'gpu';
}

/**
 * Switches that must be on Electron's real command line (before the app script): they are read
 * before worker.cjs runs, so app.commandLine.appendSwitch() would be too late for them.
 */
let physicalCoresCache: number | undefined;

/**
 * Physical CPU cores of this machine, counting SMT siblings once: unique (physical id, core id)
 * pairs in /proc/cpuinfo on Linux, hw.physicalcpu on macOS. 0 when unknown.
 */
export function physicalCpuCores(cpuinfo?: string): number {
  if (cpuinfo === undefined && physicalCoresCache !== undefined) return physicalCoresCache;
  let n = 0;
  try {
    if (cpuinfo !== undefined || process.platform === 'linux') {
      const text = cpuinfo ?? fs.readFileSync('/proc/cpuinfo', 'utf8');
      const cores = new Set<string>();
      for (const block of text.split(/\n\s*\n/)) {
        const phys = /^physical id\s*:\s*(\d+)/m.exec(block)?.[1];
        const core = /^core id\s*:\s*(\d+)/m.exec(block)?.[1];
        if (core !== undefined) cores.add(`${phys ?? 0}:${core}`);
      }
      n = cores.size;
    } else if (process.platform === 'darwin') {
      n = Number(execFileSync('sysctl', ['-n', 'hw.physicalcpu'], { encoding: 'utf8', timeout: 2000 }).trim()) || 0;
    }
  } catch {
    n = 0;
  }
  if (cpuinfo === undefined) physicalCoresCache = n;
  return n;
}

/**
 * libx264 threads per encoder on the CPU backend. On machines with at most 2 physical cores (a
 * Colab or small cloud VM: 2 vCPU = 1 core with 2 hyperthreads) a second x264 thread only competes
 * with Chromium for the same core: measured on a Colab CPU runtime, 1 thread renders 6 s of
 * 1080x1920@60 in 25.7 s against 30.8 s for 2. Elsewhere 2 threads. Chosen from the machine only,
 * never from the worker count, so output stays byte-identical across worker counts.
 * SEEK2MP4_X264_THREADS overrides it.
 */
export function cpuBackendX264Threads(env: NodeJS.ProcessEnv = process.env, physicalCores = physicalCpuCores()): number {
  const forced = Number(env.SEEK2MP4_X264_THREADS);
  if (Number.isInteger(forced) && forced >= 1 && forced <= 64) return forced;
  return physicalCores > 0 && physicalCores <= 2 ? 1 : 2;
}

export function electronLaunchArgs(backend: Backend, platform: NodeJS.Platform = process.platform): string[] {
  if (backend !== 'cpu' || platform !== 'linux') return [];
  // No display server on cloud VMs / Colab / containers: Ozone's headless platform needs none.
  // Chromium refuses to run as root with its sandbox (Colab and most containers run as root), and
  // the SUID helper is rarely configured on pip/npm installs. Pages are the user's own content.
  return ['--no-sandbox', '--ozone-platform=headless'];
}

export function shutterTimes(
  duration: number,
  fromT: number,
  frame: number,
  fps: number,
  sub: number,
  shutter: number
): number[] {
  return Array.from({ length: sub }, (_, k) =>
    Math.min(duration - 1e-4, fromT + frame / fps + (k / sub) * shutter / fps)
  );
}

export function electronDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', 'electron');
}

// Mirrors electron/install.js isInstalled(): electron 45 ships without a postinstall script,
// so `npm install` leaves no binary and the first require('electron') downloads it.
function electronRuntimeInstalled(pkgDir: string, version: string): boolean {
  try {
    const distVersion = fs.readFileSync(path.join(pkgDir, 'dist', 'version'), 'utf8').trim().replace(/^v/, '');
    const exe = fs.readFileSync(path.join(pkgDir, 'path.txt'), 'utf8').trim();
    return distVersion === version && !!exe && fs.existsSync(path.join(pkgDir, 'dist', exe));
  } catch {
    return false;
  }
}

// Picks the error summary out of install.js stderr (e.g. "TypeError: fetch failed"),
// skipping stack frames; falls back to the last non-empty line.
function installErrorCause(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const errLine = lines.find((l) => !l.startsWith('at ') && /\b\w*Error\b/.test(l));
  return (errLine || lines[lines.length - 1] || '').slice(0, 300);
}

/** Pinned Electron version and whether its runtime binary is already downloaded (no network, no spawn). */
export function electronRuntimeStatus(): { version: string; installed: boolean } {
  if (process.env.ELECTRON_OVERRIDE_DIST_PATH) return { version: 'override', installed: true };
  const require = createRequire(import.meta.url);
  const pkgJsonPath = require.resolve('electron/package.json');
  const { version } = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { version: string };
  return { version, installed: electronRuntimeInstalled(path.dirname(pkgJsonPath), version) };
}

/** Root folder of this seek2mp4 install (the folder holding package.json, dist/ and electron/). */
export function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/**
 * Downloads the pinned Electron runtime into node_modules/electron/dist if it is missing
 * (about 160 MB, once). Resolves true when a download happened.
 */
export async function ensureElectronRuntime(
  log: (line: string) => void = (l) => process.stderr.write(l + '\n')
): Promise<boolean> {
  if (process.env.ELECTRON_OVERRIDE_DIST_PATH) return false;
  const require = createRequire(import.meta.url);
  const pkgJsonPath = require.resolve('electron/package.json');
  const pkgDir = path.dirname(pkgJsonPath);
  const { version } = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { version: string };
  if (electronRuntimeInstalled(pkgDir, version)) return false;

  log(`seek2mp4: downloading the Electron ${version} runtime (about 160 MB, first run only)...`);
  // stderr is captured so a failed download ends in one readable error instead of install.js's
  // stack trace. That also hides @electron/get's TTY progress bar, so print a heartbeat instead.
  const started = Date.now();
  const res = await new Promise<{ code: number | null; stderr: string; error?: Error }>((resolve) => {
    const child = spawn(process.execPath, [path.join(pkgDir, 'install.js')], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 16384) stderr = stderr.slice(-16384);
    });
    const heartbeat = setInterval(() => {
      log(`seek2mp4: still downloading Electron (${Math.round((Date.now() - started) / 1000)}s)...`);
    }, 20000);
    child.on('error', (error) => { clearInterval(heartbeat); resolve({ code: null, stderr, error }); });
    child.on('close', (code) => { clearInterval(heartbeat); resolve({ code, stderr }); });
  });
  if (res.code !== 0 || !electronRuntimeInstalled(pkgDir, version)) {
    const cause = res.error ? res.error.message : installErrorCause(res.stderr);
    throw new Error(
      [
        `Could not download the Electron ${version} runtime that seek2mp4 needs (one-time, about 160 MB).`,
        '  Check the internet connection. Behind a proxy, set HTTPS_PROXY and ELECTRON_GET_USE_PROXY=1.',
        '  If github.com downloads are blocked, set ELECTRON_MIRROR to a reachable Electron mirror.',
        '  Then retry, or run the seek2mp4 "setup" command to download it ahead of time.',
        ...(cause ? [`  Cause: ${cause}`] : [])
      ].join('\n')
    );
  }
  log('seek2mp4: Electron runtime ready.');
  return true;
}

// Call ensureElectronRuntime() first: if the runtime is missing, require('electron') downloads
// it synchronously with raw output.
export function resolveElectronBinary(): string {
  const require = createRequire(import.meta.url);
  const bin = require('electron') as unknown;
  if (typeof bin !== 'string' || !bin || !fs.existsSync(bin)) {
    throw new Error('Could not locate Electron binary from installed electron package.');
  }
  return bin;
}

function findInPath(cmd: string): string | null {
  const envPath = process.env.PATH || '';
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd.endsWith(ext) ? cmd : cmd + ext);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {}
    }
  }
  return null;
}

export function resolveFfmpeg(explicitPath?: string): string {
  const chosen = explicitPath || process.env.SEEK2MP4_FFMPEG;
  if (chosen) {
    if (!fs.existsSync(chosen)) {
      throw new Error(
        `ffmpeg binary not found at "${chosen}". Pass a valid path via ffmpegPath / --ffmpeg or set SEEK2MP4_FFMPEG.`
      );
    }
    return chosen;
  }
  const fromPath = findInPath('ffmpeg');
  if (fromPath) return fromPath;
  throw new Error(
    [
      'ffmpeg not found on PATH.',
      '  Install it:   winget install --id Gyan.FFmpeg -e',
      '                then open a new terminal so PATH picks it up.',
      '  No winget?    download ffmpeg-release-essentials.zip from https://www.gyan.dev/ffmpeg/builds/,',
      '                extract it, and pass --ffmpeg <folder>\\bin\\ffmpeg.exe.',
      '  You can also set the SEEK2MP4_FFMPEG environment variable (ffmpegPath in the API).'
    ].join('\n')
  );
}

/**
 * Kept for API compatibility. Every platform is supported now: Windows with a hardware GPU takes the
 * Direct3D 11 path and everything else the portable CPU backend (see resolveBackend()).
 */
export function assertSupportedPlatform(): void {}

export function killProcessTree(pid: number): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true
      });
      return;
    }
  } catch {
    return;
  }
  // POSIX: Electron is spawned as a process-group leader (spawnGroupOptions), and its zygote,
  // renderer, GPU and network-service children stay in that group, so kill the whole group.
  try { process.kill(-pid, 'SIGKILL'); } catch {}
  try { process.kill(pid, 'SIGKILL'); } catch {}
}

/**
 * spawn() options that make a child the leader of its own process group on POSIX, so the whole
 * Electron tree can be signalled and awaited as one (Windows uses taskkill /T instead).
 */
export function spawnGroupOptions(): { detached?: boolean } {
  return process.platform === 'win32' ? {} : { detached: true };
}

function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * POSIX: waits until every process of the given groups has exited, SIGKILLing what is left after
 * `graceMs`. Chromium's network service outlives the Electron main process by a few ms and writes
 * its cache index on the way out; deleting the profile before that left a stray temp folder behind.
 */
export async function waitProcessGroupsExit(pgids: number[], graceMs = 1000): Promise<void> {
  if (process.platform === 'win32') return;
  const groups = pgids.filter((p) => Number.isInteger(p) && p > 0);
  const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let deadline = Date.now() + graceMs;
  while (groups.some(processGroupAlive) && Date.now() < deadline) await sleepMs(20);
  for (const g of groups) {
    if (processGroupAlive(g)) { try { process.kill(-g, 'SIGKILL'); } catch {} }
  }
  deadline = Date.now() + 1000;
  while (groups.some(processGroupAlive) && Date.now() < deadline) await sleepMs(10);
}
