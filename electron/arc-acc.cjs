'use strict';

// Linux zero-copy engine for Intel Arc (VAAPI): the API native-acc.cjs drives, like the D3D11 engine.
//   Chromium (ANGLE Vulkan) paints into a dma-buf ─► marker row read through mmap ─► same stale /
//   rewind / accept protocol ─► fd passed to native/arc/arcenc ─► VAAPI import, RGB->NV12 on the GPU,
//   hardware H.264 ─► raw .h264 segment. Frame pixels never pass through system memory copies.
const path = require('node:path');
const dir = path.resolve(__dirname, '..', 'native', 'arc');

const READY = 1, RELEASED = 2, FINISHED = 3, ERROR = 4;
const MAX_HELD = 6;

function createArcAddon() {
  const nat = require(path.join(dir, 'dmabuf.node'));
  const engines = new Map();
  let nextId = 1;

  const pump = (e, wantType, timeoutMs) => {
    for (;;) {
      const r = nat.recv(e.sock, wantType ? timeoutMs : 0);
      if (!r) return wantType ? { type: ERROR, msg: 'arcenc timed out' } : null;
      if (r[0] === RELEASED) { e.released += r[1]; e.held -= r[1]; if (wantType === RELEASED) return { type: RELEASED }; continue; }
      if (r[0] === ERROR) { e.error = r[5] || 'arcenc failed'; return { type: ERROR, msg: e.error }; }
      if (r[0] === wantType) return { type: r[0], a: r[1], b: r[2], tVpp: r[3], tEnc: r[4] };
    }
  };

  const init = (W, H, sub, _seed, _nv, fps, qp) => {
    if (sub !== 1) return { ok: false, error: 'the Arc zero-copy engine has no motion blur (--subframes 1 only)' };
    const enc = process.env.SEEK2MP4_ARC_ENCODER || 'h264_vaapi';
    const node = process.env.SEEK2MP4_ARC_NODE || '/dev/dri/renderD128';
    let sock, pid;
    try { [sock, pid] = nat.start([path.join(dir, 'arcenc'), String(W), String(H), String(Math.round(fps)), String(qp), enc, node]); } catch (err) { return { ok: false, error: String(err.message || err) }; }
    const e = { W, H, sock, pid, held: 0, released: 0, error: null, totalFrames: 0, frames: 0, nextExpected: 1, epoch: 0, rewinds: 0, stale: 0, disagree: 0, markerMs: 0, encMs: 0 };
    const r = pump(e, READY, 15000);
    if (r.type !== READY) { nat.stop(sock, pid); return { ok: false, error: r.msg }; }
    const id = nextId++;
    engines.set(id, e);
    return { ok: true, id, yuvBytes: 0, gpuRenderer: 'Intel Arc (Chromium Vulkan -> dma-buf -> ' + enc + ')', nvencActive: true, directEncoder: 'qsv', nvofActive: false };
  };

  const beginSegment = (id, totalFrames, epoch, h264Path) => {
    const e = engines.get(id);
    if (!e) return { ok: false, error: 'unknown engine' };
    if (!h264Path) return { ok: false, error: 'arc engine needs a raw h264 path' };
    Object.assign(e, { totalFrames, frames: 0, nextExpected: 1, epoch: epoch & 0xf, rewinds: 0, stale: 0, disagree: 0, markerMs: 0, encMs: 0 });
    const s = nat.send(e.sock, 1, -1, 0, 0, 0, '0', h264Path);
    return s === 0 ? { ok: true } : { ok: false, error: 'arcenc is gone (' + s + ')' };
  };

  const processTexture = (id, info) => {
    const e = engines.get(id);
    if (!e || e.frames >= e.totalFrames) return { status: 'ignore' };
    const pix = info && info.handle && info.handle.nativePixmap;
    const p = pix && pix.planes && pix.planes[0];
    if (!p || info.codedSize.height < e.H + 1 || info.codedSize.width < e.W) return { status: 'fatal', error: 'unexpected dma-buf frame ' + JSON.stringify(info && info.codedSize) };
    if (String(pix.modifier) !== '0') return { status: 'fatal', error: 'dma-buf is not linear (modifier ' + pix.modifier + ')' };
    const t0 = performance.now();
    const raw = nat.marker(p.fd, p.offset + e.H * p.stride, p.size);
    e.markerMs += performance.now() - t0;
    if (raw < -1) return { status: 'fatal', error: 'cannot read the marker row on the GPU (' + raw + ')' };
    if (raw < 0) { e.disagree++; e.stale++; return { status: 'stale' }; }
    const ep = (raw >>> 20) & 0xf, fid = raw & 0xfffff;
    if (fid === 0 || ep !== e.epoch || fid < e.nextExpected) { e.stale++; return { status: 'stale' }; }
    if (fid > e.nextExpected) {
      if (++e.rewinds > Math.max(200, e.totalFrames * 4)) return { status: 'fatal', error: 'seek2mp4 rewind limit exceeded' };
      e.epoch = (e.epoch + 1) & 0xf;
      e.nextExpected = e.frames + 1;
      return { status: 'rewind', rewindId: e.nextExpected, epoch: e.epoch };
    }
    const s = nat.send(e.sock, 2, p.fd, p.stride, p.offset, p.size, '0', '');
    if (s !== 0) { const r = pump(e, FINISHED, 1000); return { status: 'fatal', error: 'arcenc failed: ' + (r.msg || s) }; }
    e.held++;
    e.nextExpected++;
    e.frames++;
    while (e.held > MAX_HELD) { const r = pump(e, RELEASED, 10000); if (r.type === ERROR) return { status: 'fatal', error: r.msg }; }
    return { status: 'ok', id: fid, epoch: e.epoch, emitted: true, done: e.frames >= e.totalFrames, frames: e.frames, pendingYuv: 0, holdTex: true };
  };

  // How many of the oldest held textures the GPU has finished reading.
  const pollTexReleases = (id, blocking) => {
    const e = engines.get(id);
    if (!e) return 0;
    if (blocking) { while (e.held > 0) if (pump(e, RELEASED, 10000).type === ERROR) break; } else pump(e, 0, 0);
    const n = e.released;
    e.released = 0;
    return n;
  };

  const finishNvencSegment = (id) => {
    const e = engines.get(id);
    nat.send(e.sock, 3, -1, 0, 0, 0, '0', '');
    const r = pump(e, FINISHED, 30000);
    if (r.type !== FINISHED) return { ok: false, error: r.msg };
    e.encMs = r.tVpp + r.tEnc;
    if (process.env.SEEK2MP4_ARC_LOG) process.stderr.write(`[arc] frames ${r.a} packets ${r.b} vpp ${r.tVpp.toFixed(0)}ms enc ${r.tEnc.toFixed(0)}ms marker ${e.markerMs.toFixed(0)}ms\n`);
    if (r.a !== e.totalFrames || r.b !== e.totalFrames) return { ok: false, error: `arcenc wrote ${r.b} of ${e.totalFrames} frames` };
    return { ok: true, outMode: 0 };
  };

  const getStats = (id) => {
    const e = engines.get(id) || {};
    return { frames: e.frames || 0, subframes: e.frames || 0, rejectedStale: e.stale || 0, rewinds: e.rewinds || 0, markerDisagreements: e.disagree || 0, accumMs: e.encMs || 0, readMs: e.markerMs || 0, finalEpoch: e.epoch || 0, pendingYuv: 0 };
  };

  const destroy = (id) => { const e = engines.get(id); if (e) { engines.delete(id); nat.stop(e.sock, e.pid); } };
  return { init, beginSegment, processTexture, pollTexReleases, readYuvFrame: () => false, finishNvencSegment, getStats, destroy };
}

module.exports = { createArcAddon };
