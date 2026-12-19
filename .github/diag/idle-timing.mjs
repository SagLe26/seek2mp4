// Temporary: measures the idle-ready test's timings on this runner (removed after the diagnosis).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const plain = '.github/diag/plain.html';
fs.writeFileSync(plain, `<!doctype html><html><body style="margin:0;width:1280px;height:720px;background:#0f172a">
<div id="b" style="position:absolute;left:0;top:200px;width:120px;height:120px;background:#38bdf8"></div>
<script>const b=document.getElementById('b');window.seek=t=>{b.style.transform='translate3d('+Math.round(120+t*360)+'px,0,0)';};</script></body></html>`);
const run = (entry, env = {}) => {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, ['dist/cli.js', 'render', entry, '-o', 'diag.mp4', '--width', '1280', '--height', '720', '--fps', '60', '--duration', '2', '--workers', '1'],
    { env: { ...process.env, SEEK2MP4_SKIP_SETUP_CHECK: '1', ...env }, encoding: 'utf8', timeout: 120000 });
  if (r.status !== 0) return `ERR(${r.status})`;
  return Math.round(performance.now() - t0);
};
const cases = [
  ['plain', plain, {}],
  ['idle', 'test/fixtures/idle-ready.html', {}],
  ['idle-fast0', 'test/fixtures/idle-ready.html', { SEEK2MP4_TOBLOB_FAST: '0' }],
  ['optout-on', '.github/diag/optout.html', { SEEK2MP4_TOBLOB_FAST: '0', SEEK2MP4_IDLE_PUMP: '1' }],
  ['optout-off', '.github/diag/optout.html', { SEEK2MP4_TOBLOB_FAST: '0', SEEK2MP4_IDLE_PUMP: '0' }],
];
const res = Object.fromEntries(cases.map(([n]) => [n, []]));
for (let k = 0; k < 5; k++) for (const [n, e, env] of cases) { const ms = run(e, env); res[n].push(ms); console.log(`round ${k} ${n} ${ms}`); }
console.log('RESULT ' + JSON.stringify(res));
