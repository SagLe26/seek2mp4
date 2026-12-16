#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const vendorDir = path.join(root, 'vendor');
const srcDir = path.join(root, 'src');

fs.mkdirSync(vendorDir, { recursive: true });

const pkg = {
  name: 'seek2mp4-ai-pages-vendor',
  private: true,
  version: '1.0.0',
  dependencies: {
    animejs: '5.0.1',
    esbuild: '0.28.2',
    'framer-motion': '15.0.3',
    gsap: '3.15.1',
    'lottie-web': '5.13.0',
    'pixi.js': '8.23.0',
    react: '19.3.1',
    'react-dom': '19.3.1',
    three: '0.187.0'
  }
};

fs.writeFileSync(path.join(vendorDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
console.log('Installing pinned AI-page corpus libraries into bench/ai-pages/vendor/ ...');
execFileSync(npmCmd, ['install', '--no-audit', '--no-fund'], {
  cwd: vendorDir,
  stdio: 'inherit',
  shell: process.platform === 'win32'
});

const esbuildBin = path.join(vendorDir, 'node_modules', '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild');
const bundles = [
  ['b-react-framer.jsx', 'b-react-framer.bundle.js'],
  ['c-threejs.js', 'c-threejs.bundle.js'],
  ['e-pixi.js', 'e-pixi.bundle.js'],
  ['f-anime.js', 'f-anime.bundle.js']
];

const esbuildEnv = { ...process.env, NODE_PATH: path.join(vendorDir, 'node_modules') };
for (const [src, out] of bundles) {
  execFileSync(esbuildBin, [
    path.join(srcDir, src),
    '--bundle',
    '--format=iife',
    `--outfile=${path.join(vendorDir, out)}`
  ], {
    cwd: vendorDir,
    env: esbuildEnv,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
}

fs.copyFileSync(path.join(srcDir, 'd-lottie.json'), path.join(vendorDir, 'd-lottie.json'));
console.log('bench/ai-pages/vendor/ is ready.');
