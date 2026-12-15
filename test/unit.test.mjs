import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireCacheSet, linkProfileCaches, resolveCacheRoot } from '../dist/cache.js';
import { annexBToAvccSegment, buildFmp4InitSegment, buildFmp4MediaSegment, computeFaststartReserve, getGpuCapabilities, patchFaststartHeader, render, resolveSegmentSeconds, writeFaststartMp4 } from '../dist/index.js';
import { shouldUseSharedHost } from '../dist/pool.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { createRunAheadController, MAX_IN_FLIGHT_CAP } = require(path.join(root, 'electron', 'preload.cjs'));
const { parseMp4VideoTrack, computeObjectFitRect } = require(path.join(root, 'electron', 'media-seek.cjs'));
const { chooseAtlasGrid, chooseTemporalAtlasGrid, ATLAS_MAX_DIM, ATLAS_MAX_PIXELS } = require(path.join(root, 'electron', 'atlas-grid.cjs'));

function loadYuvBufferRing() {
  const html = fs.readFileSync(path.join(root, 'electron', 'acc.html'), 'utf8');
  const start = html.indexOf('// BEGIN YUV_BUFFER_RING');
  const end = html.indexOf('// END YUV_BUFFER_RING');
  assert.ok(start !== -1 && end > start, 'YUV_BUFFER_RING markers must exist in acc.html');
  const src = html.slice(start, end);
  return new Function(`${src}; return createYuvBufferRing;`)();
}

function loadDecodeMarker() {
  const html = fs.readFileSync(path.join(root, 'electron', 'acc.html'), 'utf8');
  const m = /const decodeMarker = \(px\) => \{[\s\S]*?\n\};/.exec(html);
  assert.ok(m, 'decodeMarker must exist in acc.html');
  return new Function(`const MK = 8; let markerDisagreements = 0; ${m[0]}; return { decodeMarker, getDisagreements: () => markerDisagreements };`)();
}

describe('run-ahead controller', () => {
  it('enforces maxInFlight cap and early unblock rules', () => {
    const ctrl = createRunAheadController({ maxInFlight: 99, initialEpoch: 3 });
    assert.equal(ctrl.effectiveInFlight(), MAX_IN_FLIGHT_CAP);
    assert.equal(ctrl.epoch, 3);

    const c2 = createRunAheadController({ maxInFlight: 2, initialEpoch: 0 });
    assert.equal(c2.canPump({ busy: false, canPaint: true }), true);
    assert.equal(c2.canEarlyUnblock({ isBarrier: false }), true);
    assert.equal(c2.canEarlyUnblock({ isBarrier: true }), false);

    c2.onSent({ id: 1, frame: 0, k: 0 }, true);
    assert.equal(c2.awaitingPaint, true);
    assert.equal(c2.canPump({ busy: false, canPaint: true }), false);

    assert.equal(c2.onCaptured({ id: 1, epoch: 1 }), false); // wrong epoch
    assert.equal(c2.onCaptured({ id: 1, epoch: 0 }), true);
    assert.equal(c2.awaitingPaint, false);
    assert.equal(c2.canPump({ busy: false, canPaint: true }), true);

    c2.onSent({ id: 2, frame: 0, k: 1 }, true);
    assert.equal(c2.inFlight.length, 2);
    assert.throws(() => c2.onSent({ id: 3, frame: 0, k: 2 }, true), /overflow/i);

    const ack1 = c2.onAck({ id: 1, epoch: 0 });
    assert.equal(ack1.accepted, true);
    assert.equal(ack1.empty, false);
    const ack2 = c2.onAck({ id: 2, epoch: 0 });
    assert.equal(ack2.accepted, true);
    assert.equal(ack2.empty, true);
  });

  it('drops to lockstep on repeated same-frame rewinds and recovers on progress', () => {
    const ctrl = createRunAheadController({ maxInFlight: 2, initialEpoch: 0 });
    ctrl.onSent({ id: 1, frame: 0, k: 0 }, true);
    const rw1 = ctrl.onRewind({ rewindId: 1, epoch: 1 }, 8);
    assert.equal(rw1.epoch, 1);
    assert.equal(rw1.sameFrameRewinds, 1);
    assert.equal(rw1.effectiveInFlight, 2);
    assert.equal(ctrl.canEarlyUnblock(), false);

    const rw2 = ctrl.onRewind({ rewindId: 1, epoch: 2 }, 8);
    assert.equal(rw2.sameFrameRewinds, 2);
    assert.equal(rw2.effectiveInFlight, 1);
    assert.equal(ctrl.inFlight.length, 0);

    ctrl.onSent({ id: 2, frame: 0, k: 1 }, true);
    ctrl.onAck({ id: 2, epoch: 2 });
    assert.equal(ctrl.sameFrameRewinds, 0);
    assert.equal(ctrl.effectiveInFlight(), 2);
  });

  it('pipelines one commit per rAF up to effectiveInFlight and backs off adaptively on rewinds', () => {
    const ctrl = createRunAheadController({ maxInFlight: 5, initialEpoch: 0 });
    assert.equal(ctrl.effectiveInFlight(), 5);
    assert.equal(ctrl.canPipelineRaf(), true);

    ctrl.onSent({ id: 1, frame: 0, k: 0 }, true);
    assert.equal(ctrl.canPump({ busy: false, canPaint: true, inRaf: false }), false);
    assert.equal(ctrl.canPump({ busy: false, canPaint: true, inRaf: true }), true);
    for (let id = 2; id <= 5; id++) ctrl.onSent({ id, frame: 0, k: id - 1 }, true);
    assert.equal(ctrl.canPump({ busy: false, canPaint: true, inRaf: true }), false);

    ctrl.onRewind({ rewindId: 1, epoch: 1 }, 8);
    assert.equal(ctrl.canPipelineRaf(), false);
    assert.equal(ctrl.effectiveInFlight(), 5);
    ctrl.onSent({ id: 1, frame: 0, k: 0 }, true);
    assert.equal(ctrl.canPump({ busy: false, canPaint: true, inRaf: true }), false);

    ctrl.onAck({ id: 1, epoch: 1 });
    ctrl.onAck({ id: 2, epoch: 1 });
    assert.equal(ctrl.canPipelineRaf(), true);
    ctrl.onRewind({ rewindId: 9, epoch: 2 }, 8);
    assert.equal(ctrl.effectiveInFlight(), 4);

    for (let r = 3; r <= 6; r++) ctrl.onRewind({ rewindId: r * 8 + 1, epoch: r }, 8);
    assert.equal(ctrl.effectiveInFlight(), 1);
    assert.equal(ctrl.canPipelineRaf(), false);

    for (let i = 0; i < 64; i++) ctrl.onAck({ id: 50 + i, epoch: 6 });
    assert.equal(ctrl.effectiveInFlight(), 2);
    assert.equal(ctrl.canPipelineRaf(), true);
  });
});

describe('YUV buffer ring', () => {
  it('handles backpressure drain and abort cleanly', async () => {
    const createYuvBufferRing = loadYuvBufferRing();
    const written = [];
    let allowImmediate = false;
    const stream = new EventEmitter();
    stream.writable = true;
    stream.write = (buf, cb) => {
      written.push(buf[0]);
      setImmediate(cb);
      return allowImmediate;
    };

    const ring = createYuvBufferRing({
      frameBytes: 16,
      poolSize: 2,
      getStream: () => stream,
      isDeferred: () => false,
      isClosed: () => false,
      hasPendingGpu: () => false
    });

    const b1 = ring.borrow(); b1[0] = 11;
    const b2 = ring.borrow(); b2[0] = 22;
    ring.enqueue(b1, 1);
    ring.enqueue(b2, 1);
    assert.equal(ring.stats().writePaused, true);
    assert.equal(written.length, 1);

    allowImmediate = true;
    stream.emit('drain');
    await ring.waitIdle();
    assert.deepEqual(written, [11, 22]);
    assert.equal(ring.stats().writePaused, false);

    // Abort clears queued items and resolves waitIdle.
    allowImmediate = false;
    const b3 = ring.borrow(); b3[0] = 33;
    const b4 = ring.borrow(); b4[0] = 44;
    let doneCalled = false;
    ring.enqueue(b3, 1);
    ring.enqueue(b4, 1, () => { doneCalled = true; });
    ring.abort();
    await ring.waitIdle();
    assert.equal(doneCalled, true);
    assert.equal(ring.stats().queueLength, 0);
  });
});

describe('8-px marker consensus', () => {
  it('decodes exact 8-pixel consensus and rejects any single-pixel disagreement', () => {
    const { decodeMarker, getDisagreements } = loadDecodeMarker();
    const mk = new Uint8Array(8 * 4);
    const raw = (0x5 << 20) | 12345;
    const r = raw & 255;
    const g = (raw >> 8) & 255;
    const b = (raw >> 16) & 255;
    for (let i = 0; i < 8; i++) {
      mk[i * 4] = r;
      mk[i * 4 + 1] = g;
      mk[i * 4 + 2] = b;
      mk[i * 4 + 3] = 255;
    }
    assert.equal(decodeMarker(mk), raw);
    assert.equal(getDisagreements(), 0);

    mk[5 * 4 + 1] = (g + 1) & 255;
    assert.equal(decodeMarker(mk), -1);
    assert.equal(getDisagreements(), 1);
  });
});

describe('media-seek MP4 demuxer and object-fit geometry', () => {
  it('computes contain, cover, and fill rects accurately', () => {
    const contain = computeObjectFitRect('contain', 1920, 1080, 1000, 1000);
    assert.equal(contain.dx, 0);
    assert.equal(contain.dw, 1000);
    assert.ok(Math.abs(contain.dh - 562.5) < 0.01);
    assert.ok(Math.abs(contain.dy - 218.75) < 0.01);

    const cover = computeObjectFitRect('cover', 1920, 1080, 1000, 1000);
    assert.equal(cover.dx, 0);
    assert.equal(cover.dy, 0);
    assert.equal(cover.dw, 1000);
    assert.equal(cover.dh, 1000);
    assert.equal(cover.sw, 1080);
    assert.equal(cover.sx, 420);

    const fill = computeObjectFitRect('fill', 1920, 1080, 640, 480);
    assert.deepEqual(fill, { sx: 0, sy: 0, sw: 1920, sh: 1080, dx: 0, dy: 0, dw: 640, dh: 480 });
  });

  it('parses ISO-BMFF video track metadata, avcC codec string, and sample timing tables', () => {
    const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; };
    const box = (type, ...parts) => {
      const body = Buffer.concat(parts);
      return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'ascii'), body]);
    };
    const avcC = box('avcC', Buffer.from([1, 0x64, 0x00, 0x28, 0xff]));
    const avc1Body = Buffer.alloc(78);
    avc1Body.writeUInt16BE(1280, 24);
    avc1Body.writeUInt16BE(720, 26);
    const avc1 = box('avc1', avc1Body, avcC);
    const stsd = box('stsd', u32(0), u32(1), avc1);
    const stts = box('stts', u32(0), u32(1), u32(3), u32(1000));
    const ctts = box('ctts', u32(0), u32(3), u32(1), u32(1000), u32(1), u32(0), u32(1), u32(2000));
    const stsc = box('stsc', u32(0), u32(1), u32(1), u32(3), u32(1));
    const stsz = box('stsz', u32(0), u32(0), u32(3), u32(100), u32(50), u32(75));
    const stco = box('stco', u32(0), u32(1), u32(500));
    const stss = box('stss', u32(0), u32(1), u32(1));
    const stbl = box('stbl', stsd, stts, ctts, stsc, stsz, stco, stss);
    const minf = box('minf', stbl);
    const mdhd = box('mdhd', Buffer.alloc(12), u32(30000), u32(3000), Buffer.alloc(4));
    const hdlr = box('hdlr', Buffer.alloc(8), Buffer.from('vide', 'ascii'), Buffer.alloc(12));
    const mdia = box('mdia', mdhd, hdlr, minf);
    const trak = box('trak', mdia);
    const moov = box('moov', trak);

    const track = parseMp4VideoTrack(moov);
    assert.ok(track);
    assert.equal(track.codec, 'avc1.640028');
    assert.equal(track.codedWidth, 1280);
    assert.equal(track.codedHeight, 720);
    assert.equal(track.samples.length, 3);
    assert.deepEqual(track.keyframeIndices, [0]);
    assert.equal(track.samples[0].offset, 500);
    assert.equal(track.samples[1].offset, 600);
    assert.equal(track.samples[2].offset, 650);
    assert.equal(track.samples[0].isKey, true);
    assert.equal(track.samples[1].isKey, false);
    assert.equal(track.samples[0].ptsUs, 0);
    assert.equal(track.samples[1].ptsUs, 0);
    assert.equal(track.samples[2].ptsUs, 100000);
  });
});

describe('shouldUseSharedHost', () => {
  it('uses shared host for subframes < 3 and multi-process for subframes >= 3 when unset', () => {
    assert.equal(shouldUseSharedHost({ workerCount: 2, subframes: 1, hasNativeAddon: true }), true);
    assert.equal(shouldUseSharedHost({ workerCount: 4, subframes: 2, hasNativeAddon: true }), true);
    assert.equal(shouldUseSharedHost({ workerCount: 2, subframes: 3, hasNativeAddon: true }), false);
    assert.equal(shouldUseSharedHost({ workerCount: 4, subframes: 8, hasNativeAddon: true }), false);
  });

  it('respects SEEK2MP4_MULTI_PROCESS=1 and =0 overrides', () => {
    assert.equal(
      shouldUseSharedHost({ workerCount: 2, subframes: 1, hasNativeAddon: true, multiProcessEnv: '1' }),
      false
    );
    assert.equal(
      shouldUseSharedHost({ workerCount: 4, subframes: 8, hasNativeAddon: true, multiProcessEnv: '0' }),
      true
    );
  });

  it('requires workerCount > 1, native addon, and non-webgl backend', () => {
    assert.equal(shouldUseSharedHost({ workerCount: 1, subframes: 1, hasNativeAddon: true }), false);
    assert.equal(shouldUseSharedHost({ workerCount: 1, subframes: 1, hasNativeAddon: true, multiProcessEnv: '0' }), false);
    assert.equal(shouldUseSharedHost({ workerCount: 2, subframes: 1, hasNativeAddon: false, multiProcessEnv: '0' }), false);
    assert.equal(shouldUseSharedHost({ workerCount: 2, subframes: 1, hasNativeAddon: true, backend: 'webgl', multiProcessEnv: '0' }), false);
  });
});

describe('chooseAtlasGrid', () => {
  it('packs up to 8 subframes per paint in the layout with the shortest longest side', () => {
    assert.deepEqual(chooseAtlasGrid(1080, 1920, 8), { cols: 4, rows: 2, cells: 8, steps: 1 });
    assert.deepEqual(chooseAtlasGrid(1920, 1080, 8), { cols: 2, rows: 4, cells: 8, steps: 1 });
    assert.deepEqual(chooseAtlasGrid(1080, 1920, 16), { cols: 4, rows: 2, cells: 8, steps: 2 });
    assert.deepEqual(chooseAtlasGrid(1080, 1920, 6), { cols: 3, rows: 2, cells: 6, steps: 1 });
    assert.deepEqual(chooseAtlasGrid(1920, 1080, 7), { cols: 1, rows: 7, cells: 7, steps: 1 });
  });

  it('uses fewer cells for large frames or a lower cap, and none when no grid fits', () => {
    assert.deepEqual(chooseAtlasGrid(3840, 2160, 8), { cols: 1, rows: 2, cells: 2, steps: 4 });
    assert.deepEqual(chooseAtlasGrid(1080, 1920, 8, 4), { cols: 2, rows: 2, cells: 4, steps: 2 });
    assert.equal(chooseAtlasGrid(1080, 1920, 1), null);
    assert.equal(chooseAtlasGrid(4000, 4000, 5), null);
    for (const [W, H, sub] of [[1080, 1920, 8], [1920, 1080, 16], [3840, 2160, 8], [540, 960, 12]]) {
      const g = chooseAtlasGrid(W, H, sub);
      assert.equal(g.cols * g.rows, g.cells);
      assert.equal(g.cells * g.steps, sub);
      assert.ok(g.cols * W <= ATLAS_MAX_DIM && g.rows * (H + 1) <= ATLAS_MAX_DIM);
      assert.ok(g.cells * W * (H + 1) <= ATLAS_MAX_PIXELS);
    }
  });
});

describe('persistent Chromium cache sets', () => {
  const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-cache-test-'));

  it('resolves the cache root from SEEK2MP4_CACHE_DIR or LOCALAPPDATA, and can be disabled', () => {
    assert.equal(resolveCacheRoot({ LOCALAPPDATA: 'C:\\L' }), path.join('C:\\L', 'seek2mp4', 'chromium-cache'));
    assert.equal(resolveCacheRoot({ SEEK2MP4_CACHE_DIR: 'some/dir' }), path.resolve('some/dir'));
    for (const v of ['off', 'OFF', '0', 'none', 'false', 'no']) {
      assert.equal(resolveCacheRoot({ SEEK2MP4_CACHE_DIR: v }), null, v);
    }
  });

  it('gives each concurrent lease its own set and reuses released sets', () => {
    const root = tmpRoot();
    try {
      const a = acquireCacheSet(root);
      const b = acquireCacheSet(root);
      assert.equal(path.basename(a.dir), 'set-0');
      assert.equal(path.basename(b.dir), 'set-1');
      a.release();
      a.release();
      const c = acquireCacheSet(root);
      assert.equal(path.basename(c.dir), 'set-0');
      b.release();
      c.release();
      assert.deepEqual(fs.readdirSync(root).filter((n) => n.endsWith('.lock')), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reclaims locks left by dead processes, by this process or old empty ones, but not live ones', () => {
    const root = tmpRoot();
    try {
      const dead = spawnSync(process.execPath, ['-e', '']).pid;
      fs.writeFileSync(path.join(root, 'set-0.lock'), `${dead}:old`);
      fs.writeFileSync(path.join(root, 'set-1.lock'), `${process.pid}:crashed`);
      fs.writeFileSync(path.join(root, 'set-2.lock'), `${process.ppid}:live`);
      fs.writeFileSync(path.join(root, 'set-3.lock'), '');  // Its creator is still writing it.
      fs.writeFileSync(path.join(root, 'set-4.lock'), '');
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(path.join(root, 'set-4.lock'), old, old);
      const a = acquireCacheSet(root);
      const b = acquireCacheSet(root);
      const c = acquireCacheSet(root);
      assert.deepEqual([a, b, c].map((l) => path.basename(l.dir)), ['set-0', 'set-1', 'set-4']);
      assert.equal(fs.readFileSync(path.join(root, 'set-2.lock'), 'utf8'), `${process.ppid}:live`);
      assert.equal(fs.readFileSync(path.join(root, 'set-3.lock'), 'utf8'), '');
      assert.equal(fs.existsSync(path.join(root, 'reclaim.lock')), false);
      // A lease never deletes a lock it no longer owns.
      fs.writeFileSync(path.join(root, 'set-0.lock'), 'someone-else');
      a.release();
      assert.equal(fs.readFileSync(path.join(root, 'set-0.lock'), 'utf8'), 'someone-else');
      b.release();
      c.release();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('links profile cache folders so deleting the profile keeps the cache', () => {
    const root = tmpRoot();
    try {
      const setDir = path.join(root, 'set-0');
      const profile = path.join(root, 'profile');
      fs.mkdirSync(profile);
      assert.equal(linkProfileCaches(profile, setDir, [3, 5]), true);
      fs.writeFileSync(path.join(profile, 'GrShaderCache', 'a.bin'), 'x');
      fs.writeFileSync(path.join(profile, 'Partitions', 'seek2mp4-slot-5', 'Cache', 'b.bin'), 'y');
      fs.rmSync(profile, { recursive: true, force: true });
      assert.equal(fs.readFileSync(path.join(setDir, 'GrShaderCache', 'a.bin'), 'utf8'), 'x');
      assert.equal(fs.readFileSync(path.join(setDir, 'part-1', 'Cache', 'b.bin'), 'utf8'), 'y');
      assert.ok(fs.existsSync(path.join(setDir, 'part-0', 'Code Cache')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('GPU capabilities, NVOF validation, and multi-NVENC override', () => {
  it('reports GPU capabilities and honors SEEK2MP4_NVENC_ENGINES override', () => {
    const prev = process.env.SEEK2MP4_NVENC_ENGINES;
    try {
      delete process.env.SEEK2MP4_NVENC_ENGINES;
      const caps = getGpuCapabilities();
      assert.equal(typeof caps.gpuRenderer, 'string');
      assert.equal(typeof caps.nvencAvailable, 'boolean');
      assert.equal(typeof caps.nvencEngines, 'number');
      assert.equal(typeof caps.nvofAvailable, 'boolean');
      assert.ok(Array.isArray(caps.gpus));

      process.env.SEEK2MP4_NVENC_ENGINES = '3';
      const overridden = getGpuCapabilities();
      assert.equal(overridden.nvencEngines, 3);
      assert.equal(overridden.nvencEnginesSource, 'env');
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_NVENC_ENGINES;
      else process.env.SEEK2MP4_NVENC_ENGINES = prev;
    }
  });

  it('rejects invalid blurMode and preset combinations early', async () => {
    const base = { entry: 'page.html', output: 'out.mp4', width: 640, height: 480, fps: 30, duration: 1 };
    await assert.rejects(() => render({ ...base, blurMode: 'bogus' }), /Invalid blurMode/);
    await assert.rejects(() => render({ ...base, blurMode: 'optical-flow', subframes: 8 }), /Cannot combine blurMode "optical-flow"/);
    await assert.rejects(() => render({ ...base, preset: 'bogus' }), /Invalid preset/);
  });
});

describe('chooseTemporalAtlasGrid and native faststart MP4 muxer', () => {
  it('chooses optimal temporal atlas grids for subframes=1 and --nvof', () => {
    assert.deepEqual(chooseTemporalAtlasGrid(1080, 1920), { cols: 4, rows: 2, cells: 8, steps: 1, temporal: true });
    assert.deepEqual(chooseTemporalAtlasGrid(1920, 1080), { cols: 2, rows: 4, cells: 8, steps: 1, temporal: true });
    assert.deepEqual(chooseTemporalAtlasGrid(3840, 2160), { cols: 1, rows: 2, cells: 2, steps: 1, temporal: true });
    assert.deepEqual(chooseTemporalAtlasGrid(1080, 1920, 4), { cols: 2, rows: 2, cells: 4, steps: 1, temporal: true });
  });

  it('writes a valid +faststart ISO-BMFF MP4 parseable by parseMp4VideoTrack', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-mux-unit-'));
    try {
      const sps = Buffer.from([0x67, 0x64, 0x00, 0x2a, 0xac, 0xd9]);
      const pps = Buffer.from([0x68, 0xee, 0x3c, 0x80]);
      const idr = Buffer.from([0x65, 0x88, 0x84, 0x00, 0x11, 0x22]);
      const pfr = Buffer.from([0x41, 0x9a, 0x22, 0x00, 0x33]);
      const sc = Buffer.from([0, 0, 0, 1]);
      const annexB = Buffer.concat([sc, sps, sc, pps, sc, idr, sc, pfr]);
      const seg = annexBToAvccSegment(annexB);
      assert.deepEqual(seg.sps, sps);
      assert.deepEqual(seg.pps, pps);
      assert.equal(seg.sampleSizes.length, 2);
      assert.deepEqual(seg.syncSamples, [1]);

      const outPath = path.join(dir, 'unit.mp4');
      const bytes = writeFaststartMp4({ width: 1920, height: 1080, fps: 60, segments: [seg, seg], outputPath: outPath });
      const mp4 = fs.readFileSync(outPath);
      assert.equal(mp4.length, bytes);
      // Verify top-level box order is ftyp -> moov -> mdat (+faststart)
      const boxes = [];
      let off = 0;
      while (off + 8 <= mp4.length) {
        const sz = mp4.readUInt32BE(off);
        boxes.push(mp4.subarray(off + 4, off + 8).toString('ascii'));
        off += sz;
      }
      assert.deepEqual(boxes, ['ftyp', 'moov', 'mdat']);
      const parsed = parseMp4VideoTrack(mp4);
      assert.equal(parsed.codedWidth, 1920);
      assert.equal(parsed.codedHeight, 1080);
      assert.equal(parsed.samples.length, 4);
      assert.equal(parsed.samples[0].isKey, true);
      assert.equal(parsed.samples[1].isKey, false);
      assert.equal(parsed.samples[2].isKey, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('patches pre-reserved +faststart header and builds valid fMP4 init + media fragments', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-direct-unit-'));
    try {
      const sps = Buffer.from([0x67, 0x64, 0x00, 0x2a, 0xac, 0xd9]);
      const pps = Buffer.from([0x68, 0xee, 0x3c, 0x80]);
      const idr = Buffer.from([0x65, 0x88, 0x84, 0x00, 0x11, 0x22]);
      const pfr = Buffer.from([0x41, 0x9a, 0x22, 0x00, 0x33]);
      const sc = Buffer.from([0, 0, 0, 1]);
      const seg = annexBToAvccSegment(Buffer.concat([sc, sps, sc, pps, sc, idr, sc, pfr]));

      // 1. Pre-reserved +faststart patch
      const reserve = computeFaststartReserve({ totalFrames: 4, segmentCount: 2 });
      assert.equal(reserve % 4096, 0);
      const outPath = path.join(dir, 'patched.mp4');
      const payload = Buffer.concat([Buffer.alloc(reserve), seg.mdat, seg.mdat]);
      fs.writeFileSync(outPath, payload);
      const meta = { sps: seg.sps, pps: seg.pps, sampleSizes: seg.sampleSizes, syncSamples: seg.syncSamples, mdatBytes: seg.mdat.length };
      const patched = patchFaststartHeader({ outputPath: outPath, reserveBytes: reserve, width: 1920, height: 1080, fps: 60, segments: [meta, meta] });
      const mp4 = fs.readFileSync(outPath);
      assert.equal(mp4.length, patched.totalBytes);
      const boxes = [];
      for (let o = 0; o + 8 <= mp4.length;) {
        let sz = mp4.readUInt32BE(o);
        const t = mp4.subarray(o + 4, o + 8).toString('ascii');
        if (sz === 1) sz = Number(mp4.readBigUInt64BE(o + 8));
        boxes.push(t); o += sz;
      }
      assert.deepEqual(boxes, ['ftyp', 'moov', 'free', 'mdat']);
      const parsed = parseMp4VideoTrack(mp4);
      assert.equal(parsed.samples.length, 4);
      assert.equal(parsed.samples[0].isKey, true);
      assert.equal(parsed.samples[2].isKey, true);

      // 2. Fragmented MP4 (fMP4) init + media fragments
      const initBuf = buildFmp4InitSegment({ width: 1920, height: 1080, fps: 60, sps: seg.sps, pps: seg.pps });
      const frag1 = buildFmp4MediaSegment({ sequenceNumber: 1, baseMediaDecodeTime: 0n, sampleDelta: 1000, mdat: seg.mdat, sampleSizes: seg.sampleSizes, syncSamples: seg.syncSamples });
      const frag2 = buildFmp4MediaSegment({ sequenceNumber: 2, baseMediaDecodeTime: 2000n, sampleDelta: 1000, mdat: seg.mdat, sampleSizes: seg.sampleSizes, syncSamples: seg.syncSamples });
      const fmp4 = Buffer.concat([initBuf, frag1, frag2]);
      const fboxes = [];
      for (let o = 0; o + 8 <= fmp4.length;) {
        const sz = fmp4.readUInt32BE(o);
        fboxes.push(fmp4.subarray(o + 4, o + 8).toString('ascii'));
        o += sz;
      }
      assert.deepEqual(fboxes, ['ftyp', 'moov', 'moof', 'mdat', 'moof', 'mdat']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveSegmentSeconds', () => {
  it('keeps the 2 s default and explicit values unchanged', () => {
    assert.equal(resolveSegmentSeconds(undefined, 15, 2), 2);
    assert.equal(resolveSegmentSeconds(3, 8, 2), 3);
    assert.equal(resolveSegmentSeconds(0.5, 8, 4), 0.5);
  });
  it('gives one segment per worker for "auto" MP4 renders', () => {
    for (const [duration, workers] of [[15, 2], [8, 2], [2, 4], [15, 4], [3, 2], [1, 8], [6, 6]]) {
      const sec = resolveSegmentSeconds('auto', duration, workers);
      assert.equal(sec, Math.max(1, Math.ceil(duration / workers)));
      assert.equal(Math.ceil(duration / sec), Math.min(workers, Math.ceil(duration)), `segments for ${duration}s / w=${workers}`);
    }
  });
  it('keeps 2 s segments for "auto" live streams and rejects invalid values', () => {
    assert.equal(resolveSegmentSeconds('auto', 15, 2, true), 2);
    assert.throws(() => resolveSegmentSeconds(0, 1, 1), /segmentSeconds/);
    assert.throws(() => resolveSegmentSeconds(-1, 1, 1), /segmentSeconds/);
    assert.throws(() => resolveSegmentSeconds(Number.NaN, 1, 1), /segmentSeconds/);
    assert.throws(() => resolveSegmentSeconds('fast', 1, 1), /segmentSeconds/);
  });
});
