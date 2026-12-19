// Temporary diagnostic (removed before merge): which Chromium GL switches give working WebGL
// under offscreen software compositing on macOS? Run: electron mac-webgl-probe.cjs <label> <switches...>
const { app, BrowserWindow } = require('electron');
const [label, ...sw] = process.argv.slice(2).filter((a) => !a.endsWith('.cjs') && a !== '.');
for (const s of sw) { const [k, v] = s.replace(/^--/, '').split('='); app.commandLine.appendSwitch(k, v); }
const page = `<canvas id=c width=64 height=64></canvas><script>
const gl=document.getElementById('c').getContext('webgl2')||document.getElementById('c').getContext('webgl');
let info={ok:!!gl};
if(gl){const e=gl.getExtension('WEBGL_debug_renderer_info');info.renderer=e?gl.getParameter(e.UNMASKED_RENDERER_WEBGL):gl.getParameter(gl.RENDERER);
gl.clearColor(1,0,0,1);gl.clear(gl.COLOR_BUFFER_BIT);const p=new Uint8Array(4);gl.readPixels(32,32,1,1,gl.RGBA,gl.UNSIGNED_BYTE,p);info.readPixels=[...p];}
window.info=info;</script>`;
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 64, height: 64, webPreferences: { offscreen: true } });
  let painted = null;
  win.webContents.on('paint', (_e, _d, img) => { const b = img.toBitmap(); const sz = img.getSize(); if (sz.width) { const i = ((sz.height >> 1) * sz.width + (sz.width >> 1)) * 4; painted = [b[i + 2], b[i + 1], b[i], b[i + 3]]; } });
  win.webContents.setFrameRate(30);
  await win.loadURL('data:text/html,' + encodeURIComponent(page));
  await new Promise((r) => setTimeout(r, 1500));
  const info = await win.webContents.executeJavaScript('window.info');
  const gpu = await app.getGPUInfo('basic').catch((e) => String(e));
  console.log('RESULT ' + JSON.stringify({ label, sw, info, paintedCenterRGBA: painted, gpuDevices: gpu && gpu.gpuDevice }));
  app.exit(0);
});
setTimeout(() => { console.log('RESULT ' + JSON.stringify({ label, sw, timeout: true })); app.exit(1); }, 20000);
