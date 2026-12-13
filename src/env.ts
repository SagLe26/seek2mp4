import { execFileSync, spawnSync } from 'node:child_process';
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
  '--enable-accelerated-2d-canvas'
];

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

/**
 * Downloads the pinned Electron runtime into node_modules/electron/dist if it is missing
 * (about 160 MB, once). Returns true when a download happened.
 */
export function ensureElectronRuntime(log: (line: string) => void = (l) => process.stderr.write(l + '\n')): boolean {
  if (process.env.ELECTRON_OVERRIDE_DIST_PATH) return false;
  const require = createRequire(import.meta.url);
  const pkgJsonPath = require.resolve('electron/package.json');
  const pkgDir = path.dirname(pkgJsonPath);
  const { version } = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { version: string };
  if (electronRuntimeInstalled(pkgDir, version)) return false;

  log(`seek2mp4: downloading the Electron ${version} runtime (about 160 MB, first run only)...`);
  const res = spawnSync(process.execPath, [path.join(pkgDir, 'install.js')], {
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true
  });
  if (res.status !== 0 || !electronRuntimeInstalled(pkgDir, version)) {
    throw new Error(
      [
        `Could not download the Electron ${version} runtime that seek2mp4 needs (one-time, about 160 MB).`,
        '  Check the internet connection. Behind a proxy, set HTTPS_PROXY and ELECTRON_GET_USE_PROXY=1.',
        '  If github.com downloads are blocked, set ELECTRON_MIRROR to a reachable Electron mirror.',
        '  Then retry, or run "seek2mp4 setup" to download it ahead of time.',
        ...(res.error ? [`  Cause: ${res.error.message}`] : [])
      ].join('\n')
    );
  }
  log('seek2mp4: Electron runtime ready.');
  return true;
}

export function resolveElectronBinary(): string {
  ensureElectronRuntime();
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

export function assertSupportedPlatform(): void {
  if (process.platform !== 'win32') {
    throw new Error(
      `seek2mp4 only runs on Windows with a D3D11 hardware GPU (detected platform "${process.platform}"). `
      + 'It captures frames through Direct3D 11 shared textures, which other platforms do not provide.'
    );
  }
}

export function killProcessTree(pid: number): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true
      });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {}
}
