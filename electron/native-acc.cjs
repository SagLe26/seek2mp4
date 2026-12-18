'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
const zlib = require('node:zlib');

// Native D3D11 + HLSL Compute + Direct NVENC accumulator wrapper running directly inside worker.cjs.
// Zero-copy path (encoder === 'nvenc' on NVIDIA): OpenSharedResource1 -> HLSL NV12 Compute
// -> NVENC hardware H.264 directly in VRAM -> .h264 Annex-B segment file (no PCIe YUV round-trip,
// no per-segment ffmpeg spawn). Falls back cleanly to D3D11 YUV420p staging -> ffmpeg (x264 / non-NVIDIA).

function tryLoadNativeAddon() {
  if (String(process.env.SEEK2MP4_BACKEND || '').toLowerCase() === 'webgl') return null;
  const addonPath = path.resolve(__dirname, '..', 'native', 'seek2mp4_gpu.node');
  try {
    return require(addonPath);
  } catch {
    return null;
  }
}

function createYuvRing({ frameBytes, poolSize, getStream, isDeferred, isClosed, hasPendingGpu }) {
  const pool = [];
  for (let i = 0; i < poolSize; i++) pool.push(Buffer.allocUnsafe(frameBytes));
  const queue = [];
  let writePaused = false;
  let inFlightWrites = 0;
  let aborted = false;
  let drainEpoch = 0;
  const idleResolvers = [];

  const borrow = () => (pool.length > 0 ? pool.pop() : Buffer.allocUnsafe(frameBytes));
  const release = (buf) => {
    if (buf && buf.length === frameBytes && pool.length < poolSize) pool.push(buf);
  };
  const maybeResolveIdle = () => {
    if (!hasPendingGpu() && queue.length === 0 && !writePaused && inFlightWrites === 0) {
      while (idleResolvers.length > 0) {
        const fn = idleResolvers.shift();
        try { fn(); } catch {}
      }
    }
  };
  const pump = () => {
    if (aborted || isDeferred()) return;
    while (!writePaused && queue.length > 0 && !aborted) {
      const w = queue[0];
      const stream = getStream();
      if (isClosed() || !stream || !stream.writable) {
        queue.shift();
        release(w.buf);
        if (w.onDone) { const cb = w.onDone; w.onDone = null; cb(); }
        continue;
      }
      queue.shift();
      inFlightWrites++;
      const ok = stream.write(w.buf, () => {
        inFlightWrites--;
        release(w.buf);
        maybeResolveIdle();
      });
      if (w.onDone) { const cb = w.onDone; w.onDone = null; cb(); }
      if (!ok) {
        writePaused = true;
        const myEpoch = drainEpoch;
        stream.once('drain', () => {
          if (myEpoch !== drainEpoch) return;
          writePaused = false;
          pump();
          maybeResolveIdle();
        });
        break;
      }
    }
    maybeResolveIdle();
  };
  const enqueue = (buf, onDone) => {
    if (aborted) {
      release(buf);
      if (onDone) { try { onDone(); } catch {} }
      return;
    }
    queue.push({ buf, onDone: onDone || null });
    pump();
  };
  const abort = () => {
    aborted = true;
    drainEpoch++;
    while (queue.length > 0) {
      const w = queue.shift();
      release(w.buf);
      if (w.onDone) { const cb = w.onDone; w.onDone = null; try { cb(); } catch {} }
    }
    writePaused = false;
    maybeResolveIdle();
  };
  const reset = () => {
    aborted = false;
    drainEpoch++;
    writePaused = false;
  };
  const waitIdle = () => {
    if (!hasPendingGpu() && queue.length === 0 && !writePaused && inFlightWrites === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      idleResolvers.push(resolve);
      maybeResolveIdle();
    });
  };
  return { borrow, release, enqueue, pump, abort, reset, waitIdle, maybeResolveIdle };
}

// `addonOverride` swaps in another engine with the same API (electron/cpu-acc.cjs on the CPU backend).
async function createNativeAccumulator({ W, H, sub, ditherSeed, encoder, fps, qp, preset = 'balanced', atlasCols = 1, atlasRows = 1, blurMode = 'subframe', shutter = 0.5, onFfmpegSpawn, onProgress, onDrainDone, onFatal, onPaintResult, onLiveChunk, addonOverride = null }) {
  const addon = addonOverride || tryLoadNativeAddon();
  if (!addon) return null;

  const wantDirectNvenc = encoder === 'nvenc'
    && String(process.env.SEEK2MP4_NVENC || '').toLowerCase() !== 'ffmpeg';
  const wantNvof = blurMode === 'optical-flow';
  const shutterNum = Number.isFinite(Number(shutter)) ? Number(shutter) : 0.5;
  const presetMode = preset === 'fast' ? 1 : preset === 'quality' ? 2 : 0;
  const useAsyncInit = process.env.SEEK2MP4_ASYNC_INIT !== '0' && typeof addon.initAsync === 'function';

  let initRes;
  try {
    initRes = useAsyncInit
      ? await addon.initAsync(
        W, H, sub, ditherSeed >>> 0, wantDirectNvenc,
        Number(fps) || 60, Number.isFinite(Number(qp)) ? Number(qp) : 11,
        atlasCols, atlasRows,
        wantNvof ? 1 : 0, shutterNum, presetMode
      )
      : addon.init(
        W, H, sub, ditherSeed >>> 0, wantDirectNvenc,
        Number(fps) || 60, Number.isFinite(Number(qp)) ? Number(qp) : 11,
        atlasCols, atlasRows,
        wantNvof ? 1 : 0, shutterNum, presetMode
      );
  } catch (err) {
    if (wantNvof) throw err;
    return null;
  }
  if (addonOverride && (!initRes || !initRes.ok)) {
    throw new Error('seek2mp4 CPU backend: ' + ((initRes && initRes.error) || 'engine init failed'));
  }
  if (!initRes || !initRes.ok) return null;

  const engineId = initRes.id;
  const yuvBytes = initRes.yuvBytes;
  const gpuRenderer = initRes.gpuRenderer;
  const nvencActive = Boolean(initRes.nvencActive);
  const nvofActive = Boolean(initRes.nvofActive);

  let ff = null;
  let ffExit = null;
  let ffErr = '';
  let ffClosed = false;
  let drainingFf = null;
  let pendingFfmpegArgs = null;
  let pendingFfmpegMeta = null;
  let liveFfmpegCount = 0;
  let activeFfEpoch = 0;
  let currentSegIndex = 0;
  let currentCloseDirect = true;
  let totalFrames = 0;
  let lastProgressSent = 0;
  let pollTimer = null;
  let pendingYuvCount = 0;
  // Still-frame check for the segment: CRC-32 of every YUV frame handed to the encoder, until one
  // differs from the first. A page that animates differs at its second frame, so this costs one
  // CRC of a frame (~1 ms at 1080x1920); a segment whose frames are all identical reports the
  // shared CRC, and the pool fails a virtual-time render whose whole output is one still image.
  // With direct NVENC the frames never reach JavaScript: the segment reports null (unknown).
  let stillFrames = 0;
  let stillCrc = -1;
  let stillVaries = false;
  const trackStill = (buf) => {
    if (stillVaries) return;
    const c = zlib.crc32(buf);
    if (stillFrames === 0) stillCrc = c;
    else if (c !== stillCrc) { stillVaries = true; return; }
    stillFrames++;
  };
  const stillState = () => (nvencActive ? null : { frames: stillFrames, crc: stillVaries ? null : stillCrc });
  let fatalError = null;
  const heldTextureCallbacks = [];
  const heldTokenMap = new Map();
  let nextPaintTokenId = 0;
  let activeSegGen = 0;
  let asyncPaintActive = false;
  const releasePaintToken = (tid) => {
    const fn = heldTokenMap.get(tid);
    if (fn) {
      heldTokenMap.delete(tid);
      try { fn(); } catch {}
    }
  };
  const releaseAllPaintTokens = () => {
    for (const [tid, fn] of Array.from(heldTokenMap.entries())) {
      heldTokenMap.delete(tid);
      try { fn(); } catch {}
    }
  };
  let segChunksDelivered = 0;
  let chunkWaitNeed = 0;
  let chunkWaitResolve = null;
  const waitForChunksDelivered = (needCount) => {
    if (needCount <= 0 || segChunksDelivered >= needCount) return Promise.resolve();
    chunkWaitNeed = needCount;
    return new Promise((resolve) => {
      chunkWaitResolve = resolve;
      setTimeout(() => { if (chunkWaitResolve === resolve) { chunkWaitResolve = null; resolve(); } }, 5000);
    });
  };
  if (nvencActive && typeof onLiveChunk === 'function' && typeof addon.setChunkCallback === 'function') {
    addon.setChunkCallback(engineId, (ce) => {
      if (!ce || ce.segGen !== activeSegGen) return;
      onLiveChunk({
        segIndex: ce.segIndex,
        chunkIdx: ce.chunkIdx,
        shmName: String(ce.shmName || ''),
        ...(typeof ce.shmOffset === 'number' && ce.shmOffset >= 0 ? { shmOffset: ce.shmOffset } : {}),
        mdatBytes: Number(ce.mdatBytes) || 0,
        spsBase64: ce.sps ? ce.sps.toString('base64') : '',
        ppsBase64: ce.pps ? ce.pps.toString('base64') : '',
        sampleSizesBase64: ce.sampleSizes ? ce.sampleSizes.toString('base64') : '',
        syncSamplesBase64: ce.syncSamples ? ce.syncSamples.toString('base64') : ''
      });
      segChunksDelivered++;
      if (chunkWaitResolve && segChunksDelivered >= chunkWaitNeed) {
        const r = chunkWaitResolve; chunkWaitResolve = null; r();
      }
    });
  }
  const wantAsyncPaint = nvencActive && typeof onPaintResult === 'function'
    && typeof addon.setPaintCallback === 'function' && typeof addon.submitTextureAsync === 'function'
    && String(process.env.SEEK2MP4_ASYNC_PAINT || '') !== '0';
  if (wantAsyncPaint) {
    // (chunk callback registered unconditionally below for all nvencActive engines)
    asyncPaintActive = Boolean(addon.setPaintCallback(engineId, (ev) => {
      if (!ev) return;
      if (Array.isArray(ev.releasedTokens)) {
        for (const tid of ev.releasedTokens) releasePaintToken(tid);
      }
      if (ev.tokenId) releasePaintToken(ev.tokenId);
      if (ev.status === 'release') return;
      if (ev.segGen !== activeSegGen) return;
      if (ev.status === 'fatal') {
        failFatal(ev.error || 'native D3D11 fatal error');
        return;
      }
      if (ev.status === 'ok' && ev.emitted) {
        const now = performance.now();
        if (ev.frames === totalFrames || now - lastProgressSent >= 200) {
          lastProgressSent = now;
          if (onProgress) onProgress(ev.frames);
        }
      }
      onPaintResult(ev);
    }));
  }

  const yuvRing = nvencActive ? null : createYuvRing({
    frameBytes: yuvBytes,
    poolSize: 10,
    getStream: () => (ff ? ff.stdin : null),
    isDeferred: () => Boolean(pendingFfmpegArgs && !ff),
    isClosed: () => ffClosed,
    hasPendingGpu: () => pendingYuvCount > 0
  });

  const cancelPoll = () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const failFatal = (msg) => {
    if (fatalError) return;
    fatalError = String(msg);
    cancelPoll();
    if (onFatal) onFatal(fatalError);
  };

  const drainTexReleases = (blocking = false) => {
    if (heldTextureCallbacks.length === 0) return;
    const n = addon.pollTexReleases(engineId, blocking);
    for (let i = 0; i < n && heldTextureCallbacks.length > 0; i++) {
      const releaseFn = heldTextureCallbacks.shift();
      try { releaseFn(); } catch {}
    }
  };

  const drainYuv = (blockingOne = false) => {
    if (!yuvRing) return 0;
    let drained = 0;
    while (pendingYuvCount > 0) {
      const buf = yuvRing.borrow();
      const got = addon.readYuvFrame(engineId, buf, blockingOne && drained === 0);
      if (!got) {
        yuvRing.release(buf);
        break;
      }
      pendingYuvCount = Math.max(0, pendingYuvCount - 1);
      drained++;
      trackStill(buf);
      yuvRing.enqueue(buf);
      if (blockingOne) break;
    }
    yuvRing.maybeResolveIdle();
    return drained;
  };

  const schedulePoll = () => {
    if (fatalError || pollTimer !== null) return;
    if (pendingYuvCount === 0 && heldTextureCallbacks.length === 0) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (fatalError) return;
      drainTexReleases(false);
      if (!nvencActive) drainYuv(false);
      if (pendingYuvCount > 0 || heldTextureCallbacks.length > 0) schedulePoll();
    }, 1);
  };

  const spawnFfmpeg = (ffmpegArgs, segIndex, segEpoch) => {
    if (liveFfmpegCount > 0 || ff || drainingFf) {
      failFatal('seek2mp4 invariant violation: attempted concurrent ffmpeg spawn (live=' + liveFfmpegCount + ')');
      return;
    }
    const errBox = { text: '' };
    ffErr = '';
    ffClosed = false;
    const proc = spawn(ffmpegArgs[0], ffmpegArgs.slice(1), {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true
    });
    proc.__errBox = errBox;
    proc.__segEpoch = segEpoch;
    proc.__segIndex = segIndex;
    proc.__countedExit = false;
    liveFfmpegCount++;
    const markProcExited = () => {
      if (!proc.__countedExit) {
        proc.__countedExit = true;
        liveFfmpegCount = Math.max(0, liveFfmpegCount - 1);
      }
    };
    ff = proc;
    if (proc.pid && onFfmpegSpawn) onFfmpegSpawn({ pid: proc.pid, segIndex, segEpoch });
    proc.stderr.on('data', (chunk) => {
      errBox.text += chunk.toString('utf8');
      if (errBox.text.length > 16384) errBox.text = errBox.text.slice(-16384);
      if (ff === proc && proc.__segEpoch === activeFfEpoch) ffErr = errBox.text;
    });
    let resolveExit = null;
    let exitSettled = false;
    const settleExit = (res) => {
      markProcExited();
      if (!exitSettled) {
        exitSettled = true;
        if (resolveExit) resolveExit(res);
      }
    };
    ffExit = new Promise((resolve) => { resolveExit = resolve; });
    proc.on('error', (err) => {
      errBox.text += '\n' + (err?.message || String(err));
      if (ff === proc) ffClosed = true;
      settleExit({ code: -1, sig: null, err: errBox.text });
    });
    proc.on('close', (code, sig) => {
      if (ff === proc) ffClosed = true;
      settleExit({ code: code ?? -1, sig, err: errBox.text });
    });
    proc.stdin.on('error', () => {
      if (ff === proc) ffClosed = true;
    });
  };

  const beginSegment = ({ segIndex, segEpoch, frames, ffmpegArgs, rawH264Path, initialEpoch, outMode = 0, directTarget = '', directOffset = -1, closeDirect = true, chunkFrames = 0, segTimes = null }) => {
    cancelPoll();
    drainTexReleases(true);
    while (heldTextureCallbacks.length > 0) {
      const fn = heldTextureCallbacks.shift();
      try { fn(); } catch {}
    }
    releaseAllPaintTokens();
    activeSegGen++;
    segChunksDelivered = 0;
    chunkWaitNeed = 0;
    chunkWaitResolve = null;
    if (yuvRing) {
      yuvRing.abort();
      if (ff && !ffClosed) { try { ff.kill(); } catch {} }
      ff = null;
      ffExit = null;
      ffClosed = false;
      yuvRing.reset();
    }
    releaseAllPaintTokens();
    pendingFfmpegArgs = null;
    pendingFfmpegMeta = null;
    pendingYuvCount = 0;
    fatalError = null;
    stillFrames = 0;
    stillCrc = -1;
    stillVaries = false;

    activeFfEpoch = typeof segEpoch === 'number' ? segEpoch : (activeFfEpoch + 1);
    currentSegIndex = typeof segIndex === 'number' ? segIndex : currentSegIndex;
    totalFrames = Number(frames) || 0;
    lastProgressSent = 0;

    currentCloseDirect = closeDirect !== false;
    const effOutMode = nvencActive ? (Number(outMode) || 0) : 0;
    if (Array.isArray(segTimes) && typeof addon.setSegmentTimes === 'function') {
      addon.setSegmentTimes(engineId, segTimes);
    }
    const bRes = addon.beginSegment(
      engineId,
      totalFrames,
      (Number(initialEpoch) || 0) & 0xf,
      nvencActive ? String(rawH264Path || '') : '',
      effOutMode,
      effOutMode > 0 ? String(directTarget || '') : '',
      effOutMode === 1 ? Number(directOffset ?? -1) : -1,
      effOutMode === 3 ? (Number(chunkFrames) || 15) : 0,
      Number(segIndex) || 0
    );
    if (!bRes || !bRes.ok) {
      return { ok: false, error: (bRes && bRes.error) || 'native beginSegment failed' };
    }

    if (!nvencActive) {
      if (drainingFf) {
        pendingFfmpegArgs = ffmpegArgs;
        pendingFfmpegMeta = { segIndex: currentSegIndex, segEpoch: activeFfEpoch };
      } else if (Array.isArray(ffmpegArgs) && ffmpegArgs.length > 0) {
        spawnFfmpeg(ffmpegArgs, currentSegIndex, activeFfEpoch);
      }
    }
    return { ok: true, nvencActive };
  };

  const processPaint = (ntHandleBuf, releaseTextureFn) => {
    if (fatalError) {
      try { releaseTextureFn(); } catch {}
      return { status: 'ignore' };
    }
    if (asyncPaintActive) {
      const tid = (++nextPaintTokenId) >>> 0 || 1;
      heldTokenMap.set(tid, releaseTextureFn);
      if (!addon.submitTextureAsync(engineId, ntHandleBuf, tid)) {
        releasePaintToken(tid);
        return { status: 'ignore' };
      }
      return { status: 'queued' };
    }
    drainTexReleases(false);
    if (!nvencActive) drainYuv(false);

    let r = addon.processTexture(engineId, ntHandleBuf);
    if (!nvencActive && r.status === 'need_drain') {
      drainYuv(true);
      r = addon.processTexture(engineId, ntHandleBuf);
    }

    if (r.holdTex) {
      heldTextureCallbacks.push(releaseTextureFn);
    } else {
      try { releaseTextureFn(); } catch {}
    }

    if (r.status === 'fatal') {
      failFatal(r.error || 'native D3D11 fatal error');
      return r;
    }
    if (r.status === 'ok') {
      pendingYuvCount = r.pendingYuv || 0;
      drainTexReleases(false);
      if (!nvencActive) drainYuv(false);
      if (r.emitted) {
        const now = performance.now();
        if (r.frames === totalFrames || now - lastProgressSent >= 200) {
          lastProgressSent = now;
          if (onProgress) onProgress(r.frames);
        }
      }
      if (pendingYuvCount > 0 || heldTextureCallbacks.length > 0) schedulePoll();
    }
    return r;
  };

  const finishAsyncDrain = async (segIndex, segEpoch) => {
    const t0 = performance.now();
    cancelPoll();
    drainTexReleases(true);
    while (heldTextureCallbacks.length > 0) {
      const fn = heldTextureCallbacks.shift();
      try { fn(); } catch {}
    }

    const stampEpoch = typeof segEpoch === 'number' ? segEpoch : activeFfEpoch;

    if (nvencActive) {
      const fRes = addon.finishNvencSegment(engineId, currentCloseDirect);
      releaseAllPaintTokens();
      if (fRes && fRes.ok && fRes.outMode === 3 && Number(fRes.chunkCount) > 0) {
        await waitForChunksDelivered(Number(fRes.chunkCount));
      }
      const st = addon.getStats(engineId);
      const flushMs = performance.now() - t0;
      const outMode = (fRes && typeof fRes.outMode === 'number') ? fRes.outMode : 0;
      const directMeta = (fRes && fRes.ok && (outMode === 1 || outMode === 2 || outMode === 3))
        ? (outMode === 3
            ? { outMode: 3, chunkCount: Number(fRes.chunkCount) || 0, mdatBytes: Number(fRes.mdatBytes) || 0 }
            : {
                outMode,
                spsBase64: fRes.sps ? fRes.sps.toString('base64') : '',
                ppsBase64: fRes.pps ? fRes.pps.toString('base64') : '',
                sampleSizesBase64: fRes.sampleSizes ? fRes.sampleSizes.toString('base64') : '',
                syncSamplesBase64: fRes.syncSamples ? fRes.syncSamples.toString('base64') : '',
                mdatBytes: Number(fRes.mdatBytes) || 0,
                ...(outMode === 1 ? { directEndOffset: Number(fRes.directEndOffset) || 0 } : {}),
                ...(outMode === 2 ? { shmName: String(fRes.shmName || '') } : {})
              })
        : null;
      const avccSegment = (!directMeta && fRes && fRes.ok && fRes.inMemory)
        ? {
            sps: fRes.sps,
            pps: fRes.pps,
            mdat: fRes.mdat,
            sampleSizes: fRes.sampleSizes,
            syncSamples: fRes.syncSamples
          }
        : null;
      if (onDrainDone) {
        await Promise.resolve(onDrainDone({
          segIndex,
          segEpoch: stampEpoch,
          code: fRes && fRes.ok ? 0 : 1,
          sig: null,
          err: fRes && fRes.ok ? '' : (fRes && fRes.error ? fRes.error : 'native NVENC segment flush failed'),
          drainMs: flushMs,
          rawH264: true,
          inMemoryAvcc: Boolean(avccSegment),
          avccSegment,
          directMeta
        }));
      }
      return {
        code: fRes && fRes.ok ? 0 : 1,
        signal: null,
        err: '',
        fatalError,
        frames: st.frames,
        subframes: st.subframes,
        paints: st.subframes,
        rejectedStale: st.rejectedStale,
        rewinds: st.rewinds,
        captureGaps: 0,
        markerDisagreements: st.markerDisagreements,
        syncsCreated: 0,
        syncsDeleted: 0,
        syncsLive: 0,
        accumMs: st.accumMs,
        readMs: st.readMs,
        drainMs: flushMs,
        gpuRenderer: st.gpuRenderer || gpuRenderer,
        finalEpoch: st.finalEpoch,
        rawH264: true,
        still: null
      };
    }

    const stBefore = addon.getStats(engineId);
    pendingYuvCount = stBefore.pendingYuv || 0;
    while (pendingYuvCount > 0) {
      if (drainYuv(true) === 0) break;
    }
    await yuvRing.waitIdle();

    const proc = ff;
    const exitP = ffExit;
    ff = null;
    ffExit = null;
    ffClosed = false;
    if (proc && proc.stdin && proc.stdin.writable) {
      try { proc.stdin.end(); } catch {}
    }
    const st = addon.getStats(engineId);
    const entry = { segIndex, segEpoch: stampEpoch, proc, donePromise: null };
    entry.donePromise = (exitP ? exitP : Promise.resolve({ code: 0, sig: null, err: '' })).then((exited) => {
      const drainMs = performance.now() - t0;
      if (drainingFf === entry) drainingFf = null;
      if (onDrainDone) {
        onDrainDone({
          segIndex,
          segEpoch: stampEpoch,
          code: exited.code,
          sig: exited.sig,
          err: String(exited.err || '').slice(-2000),
          drainMs,
          rawH264: false
        });
      }
      if (pendingFfmpegArgs && !ff && !fatalError) {
        const args = pendingFfmpegArgs;
        const meta = pendingFfmpegMeta || { segIndex: currentSegIndex, segEpoch: activeFfEpoch };
        pendingFfmpegArgs = null;
        pendingFfmpegMeta = null;
        spawnFfmpeg(args, meta.segIndex, meta.segEpoch);
        yuvRing.pump();
      }
      return exited;
    });
    drainingFf = entry;

    return {
      code: 0,
      signal: null,
      err: '',
      fatalError,
      frames: st.frames,
      subframes: st.subframes,
      paints: st.subframes,
      rejectedStale: st.rejectedStale,
      rewinds: st.rewinds,
      captureGaps: 0,
      markerDisagreements: st.markerDisagreements,
      syncsCreated: 0,
      syncsDeleted: 0,
      syncsLive: 0,
      accumMs: st.accumMs,
      readMs: st.readMs,
      drainMs: performance.now() - t0,
      gpuRenderer: st.gpuRenderer || gpuRenderer,
      finalEpoch: st.finalEpoch,
      rawH264: false,
      still: stillState()
    };
  };

  const waitDrainIdle = async () => {
    if (drainingFf) await drainingFf.donePromise;
    return true;
  };

  const abort = () => {
    cancelPoll();
    try { drainTexReleases(true); } catch {}
    while (heldTextureCallbacks.length > 0) {
      const fn = heldTextureCallbacks.shift();
      try { fn(); } catch {}
    }
    pendingFfmpegArgs = null;
    pendingFfmpegMeta = null;
    if (yuvRing) yuvRing.abort();
    if (ff && !ffClosed) { try { ff.kill(); } catch {} }
    if (drainingFf && drainingFf.proc) { try { drainingFf.proc.kill(); } catch {} }
  };

  const destroy = () => {
    abort();
    try { addon.destroy(engineId); } catch {}
  };

  const openNativeVideo = (p) => {
    if (!nvencActive || typeof addon.openNativeVideo !== 'function') return { ok: false, error: 'unavailable' };
    return addon.openNativeVideo(
      engineId, String(p.path || ''),
      Number(p.dstX) || 0, Number(p.dstY) || 0, Number(p.dstW) || 0, Number(p.dstH) || 0,
      Number(p.radius) || 0, String(p.fit || 'contain'),
      Number(p.alphaOverlay) || 0, Number(p.rate) || 1, Boolean(p.loop)
    );
  };
  const updateNativeVideoRect = (p) => {
    if (!nvencActive || typeof addon.updateNativeVideoRect !== 'function') return false;
    return addon.updateNativeVideoRect(
      engineId, Number(p.dstX) || 0, Number(p.dstY) || 0, Number(p.dstW) || 0, Number(p.dstH) || 0,
      Number(p.radius) || 0, String(p.fit || 'contain'), Number(p.alphaOverlay) || 0
    );
  };
  const closeNativeVideo = () => {
    if (typeof addon.closeNativeVideo === 'function') addon.closeNativeVideo(engineId);
  };

  const truncateSegment = (newFrames) => {
    const n = Number(newFrames) || 0;
    if (!nvencActive || typeof addon.truncateSegment !== 'function' || n <= 0) {
      return { ok: false, error: 'truncateSegment unavailable' };
    }
    const r = addon.truncateSegment(engineId, n);
    if (r && r.ok) totalFrames = Number(r.totalFrames) || n;
    return r || { ok: false, error: 'truncateSegment failed' };
  };

  const finishCoopChunk = () => {
    cancelPoll();
    drainTexReleases(true);
    while (heldTextureCallbacks.length > 0) {
      const fn = heldTextureCallbacks.shift();
      try { fn(); } catch {}
    }
    const fRes = addon.finishCoopChunk(engineId);
    releaseAllPaintTokens();
    const st = addon.getStats(engineId);
    return {
      ok: Boolean(fRes && fRes.ok),
      code: fRes && fRes.ok ? 0 : 1,
      err: fRes && fRes.error ? String(fRes.error) : '',
      error: fRes && fRes.error ? String(fRes.error) : '',
      fatalError,
      shmName: fRes && fRes.shmName ? String(fRes.shmName) : '',
      frames: st.frames,
      subframes: st.subframes,
      paints: st.subframes,
      rejectedStale: st.rejectedStale,
      rewinds: st.rewinds,
      markerDisagreements: st.markerDisagreements,
      accumMs: st.accumMs,
      readMs: st.readMs,
      finalEpoch: st.finalEpoch,
      gpuRenderer: st.gpuRenderer || gpuRenderer
    };
  };

  const openCoopInput = (shmName, expectedFrames) => {
    if (!nvencActive || typeof addon.openCoopInput !== 'function') {
      return { ok: false, error: 'openCoopInput unavailable' };
    }
    return addon.openCoopInput(engineId, String(shmName || ''), Number(expectedFrames) || 0);
  };

  const feedCoopAvailable = () => {
    if (!nvencActive || typeof addon.feedCoopAvailable !== 'function') {
      return { ok: false, error: 'feedCoopAvailable unavailable' };
    }
    return addon.feedCoopAvailable(engineId);
  };

  const closeCoopInput = () => {
    if (typeof addon.closeCoopInput === 'function') addon.closeCoopInput(engineId);
  };

  return {
    gpuRenderer,
    nvencActive,
    nvofActive,
    openNativeVideo,
    updateNativeVideoRect,
    closeNativeVideo,
    beginSegment,
    processPaint,
    finishAsyncDrain,
    truncateSegment,
    finishCoopChunk,
    openCoopInput,
    feedCoopAvailable,
    closeCoopInput,
    waitDrainIdle,
    abort,
    destroy
  };
}

function releaseNativeShm(names) {
  const addon = tryLoadNativeAddon();
  if (addon && typeof addon.releaseShm === 'function') {
    try { addon.releaseShm(names); } catch {}
  }
}

module.exports = { createNativeAccumulator, tryLoadNativeAddon, releaseNativeShm };
