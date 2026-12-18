// Builds electron/cpu-pack.wasm (CPU backend SIMD kernels) from native/cpu-pack/pack.c.
// Needs clang with the wasm32 target and wasm-ld (LLVM 16+). The .wasm is committed, so installs
// never run this; electron/cpu-acc.cjs checks it bit-exact against its JavaScript reference at load.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clang = process.env.CLANG || 'clang';
const out = path.join(root, 'electron', 'cpu-pack.wasm');
execFileSync(clang, [
  '--target=wasm32', '-O3', '-msimd128', '-nostdlib', '-ffreestanding',
  '-Wl,--no-entry', '-Wl,--import-memory', '-Wl,--export=__heap_base', '-Wl,--strip-all',
  '-o', out, path.join(root, 'native', 'cpu-pack', 'pack.c')
], { stdio: 'inherit' });
console.log('wrote ' + path.relative(root, out));
