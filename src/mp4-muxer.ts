import fs from 'node:fs';

export interface AvccSegment {
  /** SPS NAL unit bytes (without start code or length prefix; first byte has nal_unit_type = 7). */
  sps: Buffer;
  /** PPS NAL unit bytes (without start code or length prefix; first byte has nal_unit_type = 8). */
  pps: Buffer;
  /** Concatenated AVCC samples (each NAL prefixed with 4-byte big-endian length). */
  mdat: Buffer;
  /** Byte length of each video frame sample in `mdat`. */
  sampleSizes: Uint32Array | number[];
  /** 1-based indices within this segment of IDR keyframes (e.g. [1, 251]). */
  syncSamples: Uint32Array | number[];
}

export interface AvccSegmentMeta {
  sps: Buffer;
  pps: Buffer;
  sampleSizes: Uint32Array | number[];
  syncSamples: Uint32Array | number[];
  mdatBytes: number;
}

export interface FaststartMp4Options {
  width: number;
  height: number;
  fps: number;
  segments: AvccSegment[];
  outputPath: string;
}

export interface FaststartReserveOptions {
  totalFrames: number;
  segmentCount: number;
}

export interface PatchFaststartHeaderOptions {
  outputPath: string;
  reserveBytes: number;
  width: number;
  height: number;
  fps: number;
  segments: AvccSegmentMeta[];
}

export interface Fmp4InitOptions {
  width: number;
  height: number;
  fps: number;
  sps: Buffer;
  pps: Buffer;
}

export interface Fmp4MediaSegmentOptions {
  /** 1-based fragment sequence number. */
  sequenceNumber: number;
  /** Decode timestamp of first sample in timescale units. */
  baseMediaDecodeTime: bigint;
  /** Duration of each sample in timescale units. */
  sampleDelta: number;
  /** Concatenated AVCC sample payloads for this fragment. */
  mdat: Buffer;
  /** Byte length of each frame sample in `mdat`. */
  sampleSizes: Uint32Array | number[];
  /** 1-based indices within this fragment of IDR keyframes. */
  syncSamples: Uint32Array | number[];
}

export function resolveMp4Timescale(fps: number): { timescale: number; sampleDelta: number } {
  if (Number.isInteger(fps) && fps > 0) {
    return { timescale: fps * 1000, sampleDelta: 1000 };
  }
  if (Math.abs(fps - 24000 / 1001) < 0.005) return { timescale: 24000, sampleDelta: 1001 };
  if (Math.abs(fps - 30000 / 1001) < 0.005) return { timescale: 30000, sampleDelta: 1001 };
  if (Math.abs(fps - 60000 / 1001) < 0.005) return { timescale: 60000, sampleDelta: 1001 };
  const scale = Math.max(1000, Math.round(fps * 1000));
  return { timescale: scale, sampleDelta: 1000 };
}

function box(type: string, ...parts: Buffer[]): Buffer {
  let payloadLen = 0;
  for (const p of parts) payloadLen += p.length;
  const out = Buffer.allocUnsafe(8 + payloadLen);
  out.writeUInt32BE(8 + payloadLen, 0);
  out.write(type, 4, 4, 'ascii');
  let off = 8;
  for (const p of parts) {
    p.copy(out, off);
    off += p.length;
  }
  return out;
}

function fullBox(type: string, version: number, flags: number, ...parts: Buffer[]): Buffer {
  const hdr = Buffer.allocUnsafe(4);
  hdr.writeUInt32BE(((version & 0xff) << 24) | (flags & 0xffffff), 0);
  return box(type, hdr, ...parts);
}

function buildFtyp(fragmented = false): Buffer {
  if (fragmented) {
    const b = Buffer.allocUnsafe(28);
    b.write('isom', 0, 4, 'ascii');
    b.writeUInt32BE(512, 4);
    b.write('isom', 8, 4, 'ascii');
    b.write('iso5', 12, 4, 'ascii');
    b.write('iso6', 16, 4, 'ascii');
    b.write('avc1', 20, 4, 'ascii');
    b.write('mp41', 24, 4, 'ascii');
    return box('ftyp', b);
  }
  const b = Buffer.allocUnsafe(24);
  b.write('isom', 0, 4, 'ascii');
  b.writeUInt32BE(512, 4);
  b.write('isom', 8, 4, 'ascii');
  b.write('iso2', 12, 4, 'ascii');
  b.write('avc1', 16, 4, 'ascii');
  b.write('mp41', 20, 4, 'ascii');
  return box('ftyp', b);
}

function writeUnityMatrix(buf: Buffer, off: number): void {
  buf.fill(0, off, off + 36);
  buf.writeUInt32BE(0x00010000, off + 0);
  buf.writeUInt32BE(0x00010000, off + 16);
  buf.writeUInt32BE(0x40000000, off + 32);
}

function buildMvhd(timescale: number, duration: bigint): Buffer {
  const use64 = duration > 0xffffffffn;
  if (!use64) {
    const b = Buffer.alloc(96);
    b.writeUInt32BE(0, 0);
    b.writeUInt32BE(0, 4);
    b.writeUInt32BE(timescale >>> 0, 8);
    b.writeUInt32BE(Number(duration) >>> 0, 12);
    b.writeUInt32BE(0x00010000, 16);
    b.writeUInt16BE(0x0100, 20);
    writeUnityMatrix(b, 32);
    b.writeUInt32BE(2, 92);
    return fullBox('mvhd', 0, 0, b);
  }
  const b = Buffer.alloc(108);
  b.writeBigUInt64BE(0n, 0);
  b.writeBigUInt64BE(0n, 8);
  b.writeUInt32BE(timescale >>> 0, 16);
  b.writeBigUInt64BE(duration, 20);
  b.writeUInt32BE(0x00010000, 28);
  b.writeUInt16BE(0x0100, 32);
  writeUnityMatrix(b, 44);
  b.writeUInt32BE(2, 104);
  return fullBox('mvhd', 1, 0, b);
}

function buildTkhd(width: number, height: number, duration: bigint): Buffer {
  const use64 = duration > 0xffffffffn;
  if (!use64) {
    const b = Buffer.alloc(80);
    b.writeUInt32BE(0, 0);
    b.writeUInt32BE(0, 4);
    b.writeUInt32BE(1, 8);
    b.writeUInt32BE(0, 12);
    b.writeUInt32BE(Number(duration) >>> 0, 16);
    writeUnityMatrix(b, 36);
    b.writeUInt32BE((width << 16) >>> 0, 72);
    b.writeUInt32BE((height << 16) >>> 0, 76);
    return fullBox('tkhd', 0, 0x000003, b);
  }
  const b = Buffer.alloc(92);
  b.writeBigUInt64BE(0n, 0);
  b.writeBigUInt64BE(0n, 8);
  b.writeUInt32BE(1, 16);
  b.writeUInt32BE(0, 20);
  b.writeBigUInt64BE(duration, 24);
  writeUnityMatrix(b, 48);
  b.writeUInt32BE((width << 16) >>> 0, 84);
  b.writeUInt32BE((height << 16) >>> 0, 88);
  return fullBox('tkhd', 1, 0x000003, b);
}

function buildMdhd(timescale: number, duration: bigint): Buffer {
  const use64 = duration > 0xffffffffn;
  if (!use64) {
    const b = Buffer.alloc(20);
    b.writeUInt32BE(timescale >>> 0, 8);
    b.writeUInt32BE(Number(duration) >>> 0, 12);
    b.writeUInt16BE(0x55c4, 16); // 'und'
    return fullBox('mdhd', 0, 0, b);
  }
  const b = Buffer.alloc(32);
  b.writeUInt32BE(timescale >>> 0, 16);
  b.writeBigUInt64BE(duration, 20);
  b.writeUInt16BE(0x55c4, 28);
  return fullBox('mdhd', 1, 0, b);
}

function buildHdlr(): Buffer {
  const name = Buffer.from('VideoHandler\0', 'ascii');
  const b = Buffer.alloc(20 + name.length);
  b.write('vide', 4, 4, 'ascii');
  name.copy(b, 20);
  return fullBox('hdlr', 0, 0, b);
}

function buildVmhd(): Buffer {
  return fullBox('vmhd', 0, 1, Buffer.alloc(8));
}

function buildDinf(): Buffer {
  const urlBox = fullBox('url ', 0, 1);
  const cnt = Buffer.allocUnsafe(4);
  cnt.writeUInt32BE(1, 0);
  return box('dinf', fullBox('dref', 0, 0, cnt, urlBox));
}

function buildAvcC(sps: Buffer, pps: Buffer): Buffer {
  if (sps.length < 4 || pps.length < 1) {
    throw new Error(`Invalid H.264 SPS/PPS length (sps=${sps.length}, pps=${pps.length})`);
  }
  const profileIdc = sps[1];
  const needExt = profileIdc === 100 || profileIdc === 110 || profileIdc === 122 || profileIdc === 144;
  const b = Buffer.allocUnsafe(11 + sps.length + pps.length + (needExt ? 4 : 0));
  let o = 0;
  b[o++] = 1;
  b[o++] = sps[1];
  b[o++] = sps[2];
  b[o++] = sps[3];
  b[o++] = 0xff; // 4-byte NAL length size
  b[o++] = 0xe1; // 1 SPS
  b.writeUInt16BE(sps.length, o); o += 2;
  sps.copy(b, o); o += sps.length;
  b[o++] = 1; // 1 PPS
  b.writeUInt16BE(pps.length, o); o += 2;
  pps.copy(b, o); o += pps.length;
  if (needExt) {
    b[o++] = 0xfd; // chroma_format = 1 (4:2:0)
    b[o++] = 0xf8; // bit_depth_luma_minus8 = 0
    b[o++] = 0xf8; // bit_depth_chroma_minus8 = 0
    b[o++] = 0x00; // numOfSequenceParameterSetExt = 0
  }
  return box('avcC', b);
}

function buildColrBt709Tv(): Buffer {
  const b = Buffer.allocUnsafe(11);
  b.write('nclx', 0, 4, 'ascii');
  b.writeUInt16BE(1, 4); // BT.709 primaries
  b.writeUInt16BE(1, 6); // BT.709 transfer
  b.writeUInt16BE(1, 8); // BT.709 matrix
  b[10] = 0x00; // full_range_flag = 0 (TV / limited range)
  return box('colr', b);
}

function buildPasp(): Buffer {
  const b = Buffer.allocUnsafe(8);
  b.writeUInt32BE(1, 0);
  b.writeUInt32BE(1, 4);
  return box('pasp', b);
}

function buildStsd(width: number, height: number, sps: Buffer, pps: Buffer): Buffer {
  const hdr = Buffer.alloc(78);
  hdr.writeUInt16BE(1, 6);
  hdr.writeUInt16BE(width, 24);
  hdr.writeUInt16BE(height, 26);
  hdr.writeUInt32BE(0x00480000, 28);
  hdr.writeUInt32BE(0x00480000, 32);
  hdr.writeUInt16BE(1, 40);
  hdr.writeUInt16BE(0x0018, 74);
  hdr.writeInt16BE(-1, 76);
  const avc1 = box('avc1', hdr, buildAvcC(sps, pps), buildColrBt709Tv(), buildPasp());
  const cnt = Buffer.allocUnsafe(4);
  cnt.writeUInt32BE(1, 0);
  return fullBox('stsd', 0, 0, cnt, avc1);
}

function buildStts(totalFrames: number, sampleDelta: number): Buffer {
  if (totalFrames === 0) {
    const z = Buffer.alloc(4);
    return fullBox('stts', 0, 0, z);
  }
  const b = Buffer.allocUnsafe(12);
  b.writeUInt32BE(1, 0);
  b.writeUInt32BE(totalFrames >>> 0, 4);
  b.writeUInt32BE(sampleDelta >>> 0, 8);
  return fullBox('stts', 0, 0, b);
}

function buildStss(syncSamples: number[]): Buffer {
  const b = Buffer.allocUnsafe(4 + syncSamples.length * 4);
  b.writeUInt32BE(syncSamples.length >>> 0, 0);
  for (let i = 0; i < syncSamples.length; i++) {
    b.writeUInt32BE(syncSamples[i] >>> 0, 4 + i * 4);
  }
  return fullBox('stss', 0, 0, b);
}

function buildStsc(chunkSampleCounts: number[]): Buffer {
  if (chunkSampleCounts.length === 0) {
    return fullBox('stsc', 0, 0, Buffer.alloc(4));
  }
  const entries: Array<[number, number]> = [];
  for (let i = 0; i < chunkSampleCounts.length; i++) {
    const spc = chunkSampleCounts[i];
    if (entries.length === 0 || entries[entries.length - 1][1] !== spc) {
      entries.push([i + 1, spc]);
    }
  }
  const b = Buffer.allocUnsafe(4 + entries.length * 12);
  b.writeUInt32BE(entries.length >>> 0, 0);
  for (let i = 0; i < entries.length; i++) {
    const o = 4 + i * 12;
    b.writeUInt32BE(entries[i][0] >>> 0, o);
    b.writeUInt32BE(entries[i][1] >>> 0, o + 4);
    b.writeUInt32BE(1, o + 8);
  }
  return fullBox('stsc', 0, 0, b);
}

function buildStsz(totalFrames: number, segments: Array<{ sampleSizes: Uint32Array | number[] }>): Buffer {
  const b = Buffer.allocUnsafe(8 + totalFrames * 4);
  b.writeUInt32BE(0, 0);
  b.writeUInt32BE(totalFrames >>> 0, 4);
  let o = 8;
  for (const seg of segments) {
    const sizes = seg.sampleSizes;
    for (let i = 0; i < sizes.length; i++) {
      b.writeUInt32BE(sizes[i] >>> 0, o);
      o += 4;
    }
  }
  return fullBox('stsz', 0, 0, b);
}

function buildChunkOffsets(offsets: bigint[], useCo64: boolean): Buffer {
  if (!useCo64) {
    const b = Buffer.allocUnsafe(4 + offsets.length * 4);
    b.writeUInt32BE(offsets.length >>> 0, 0);
    for (let i = 0; i < offsets.length; i++) b.writeUInt32BE(Number(offsets[i]) >>> 0, 4 + i * 4);
    return fullBox('stco', 0, 0, b);
  }
  const b = Buffer.allocUnsafe(4 + offsets.length * 8);
  b.writeUInt32BE(offsets.length >>> 0, 0);
  for (let i = 0; i < offsets.length; i++) b.writeBigUInt64BE(offsets[i], 4 + i * 8);
  return fullBox('co64', 0, 0, b);
}

/**
 * Computes a deterministic, 4096-byte-aligned leading byte reservation for
 * `ftyp + moov + free + mdat_largesize_hdr(16B)` so C++ NVENC threads can stream
 * AVCC video frames directly into the final MP4 file starting at `reserveBytes`
 * while rendering, and finish in <1 ms by patching only the leading header.
 *
 * Depends solely on (totalFrames, segmentCount), never on worker count, guaranteeing
 * byte-identical MP4 output across --workers 1 and --workers N.
 */
export function computeFaststartReserve(opts: FaststartReserveOptions): number {
  const frames = Math.max(1, Math.floor(opts.totalFrames));
  const segs = Math.max(1, Math.floor(opts.segmentCount));
  // Fixed MP4 box overhead (~1.2 KB with SPS/PPS up to 512 B) + stsz (4 B/frame)
  // + stss (4 B/IDR; conservatively reserve up to 1 IDR per 8 frames + 4 per segment)
  // + stsc (12 B/seg) + co64 (8 B/seg) + free header (8 B) + 16-byte mdat header.
  const maxSyncEntries = Math.min(frames, Math.max(segs * 4, Math.ceil(frames / 8) + segs * 2 + 16));
  const raw = 2048 + frames * 4 + maxSyncEntries * 4 + segs * 20 + 64;
  return Math.ceil(raw / 4096) * 4096;
}

/**
 * Patches `[0 .. reserveBytes)` of a pre-streamed MP4 file with `ftyp + moov + free + mdat_hdr(16B)`
 * in a single small write (~few KB, <0.5 ms regardless of video file size).
 */
export function patchFaststartHeader(opts: PatchFaststartHeaderOptions): { totalBytes: number; headerBytes: number } {
  const { outputPath, reserveBytes, width, height, fps, segments } = opts;
  if (segments.length === 0) throw new Error('patchFaststartHeader requires at least one segment');
  const first = segments.find((s) => s.sps.length > 0 && s.pps.length > 0) ?? segments[0];
  const { timescale, sampleDelta } = resolveMp4Timescale(fps);

  let totalFrames = 0;
  let totalMdatBytes = 0n;
  const chunkSampleCounts: number[] = [];
  const syncSamples: number[] = [];
  const relativeChunkOffsets: bigint[] = [];

  for (const seg of segments) {
    const n = seg.sampleSizes.length;
    if (n === 0) continue;
    relativeChunkOffsets.push(totalMdatBytes);
    chunkSampleCounts.push(n);
    for (let i = 0; i < seg.syncSamples.length; i++) {
      syncSamples.push(totalFrames + Number(seg.syncSamples[i]));
    }
    totalFrames += n;
    totalMdatBytes += BigInt(seg.mdatBytes);
  }
  if (totalFrames === 0) throw new Error('patchFaststartHeader received 0 video samples');

  const duration = BigInt(totalFrames) * BigInt(sampleDelta);
  const ftyp = buildFtyp(false);
  const stsd = buildStsd(width, height, first.sps, first.pps);
  const stts = buildStts(totalFrames, sampleDelta);
  const stss = syncSamples.length > 0 ? buildStss(syncSamples) : null;
  const stsc = buildStsc(chunkSampleCounts);
  const stsz = buildStsz(totalFrames, segments);

  const mdatDataStart = BigInt(reserveBytes);
  const useCo64 = mdatDataStart + totalMdatBytes > 0xffffffffn;
  const finalOffsets = relativeChunkOffsets.map((rel) => mdatDataStart + rel);
  const stblChildren = stss
    ? [stsd, stts, stss, stsc, stsz, buildChunkOffsets(finalOffsets, useCo64)]
    : [stsd, stts, stsc, stsz, buildChunkOffsets(finalOffsets, useCo64)];
  const stbl = box('stbl', ...stblChildren);
  const minf = box('minf', buildVmhd(), buildDinf(), stbl);
  const mdia = box('mdia', buildMdhd(timescale, duration), buildHdlr(), minf);
  const trak = box('trak', buildTkhd(width, height, duration), mdia);
  const moov = box('moov', buildMvhd(timescale, duration), trak);

  // Always use 16-byte largesize mdat header so mdat payload starts at exact byte `reserveBytes`.
  const mdatHdrLen = 16;
  const usedBeforeMdat = ftyp.length + moov.length;
  const freeBytes = reserveBytes - mdatHdrLen - usedBeforeMdat;
  if (freeBytes !== 0 && freeBytes < 8) {
    throw new Error(`Reserved faststart header (${reserveBytes} B) too small for moov (${usedBeforeMdat} B)`);
  }

  const header = Buffer.alloc(reserveBytes);
  let o = 0;
  ftyp.copy(header, o); o += ftyp.length;
  moov.copy(header, o); o += moov.length;
  if (freeBytes >= 8) {
    header.writeUInt32BE(freeBytes >>> 0, o);
    header.write('free', o + 4, 4, 'ascii');
    o += freeBytes;
  }
  header.writeUInt32BE(1, o); // largesize sentinel
  header.write('mdat', o + 4, 4, 'ascii');
  header.writeBigUInt64BE(totalMdatBytes + 16n, o + 8);

  const fd = fs.openSync(outputPath, 'r+');
  try {
    let written = 0;
    while (written < header.length) {
      const n = fs.writeSync(fd, header, written, header.length - written, written);
      if (n <= 0) throw new Error('Short write while patching MP4 faststart header');
      written += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { totalBytes: Number(mdatDataStart + totalMdatBytes), headerBytes: reserveBytes };
}

/**
 * Builds an ISO-BMFF Fragmented MP4 (fMP4) initialization segment (`ftyp + moov[mvex/trex]`),
 * suitable for live streaming (MSE, HLS/DASH, HTTP chunked transfer, stdout pipes).
 */
export function buildFmp4InitSegment(opts: Fmp4InitOptions): Buffer {
  const { width, height, fps, sps, pps } = opts;
  const { timescale, sampleDelta } = resolveMp4Timescale(fps);
  const ftyp = buildFtyp(true);
  const stsd = buildStsd(width, height, sps, pps);
  const stbl = box('stbl', stsd, buildStts(0, sampleDelta), buildStsc([]), buildStsz(0, []), buildChunkOffsets([], false));
  const minf = box('minf', buildVmhd(), buildDinf(), stbl);
  const mdia = box('mdia', buildMdhd(timescale, 0n), buildHdlr(), minf);
  const trak = box('trak', buildTkhd(width, height, 0n), mdia);

  const trexBody = Buffer.allocUnsafe(20);
  trexBody.writeUInt32BE(1, 0); // track_ID
  trexBody.writeUInt32BE(1, 4); // default_sample_description_index
  trexBody.writeUInt32BE(sampleDelta >>> 0, 8); // default_sample_duration
  trexBody.writeUInt32BE(0, 12); // default_sample_size
  trexBody.writeUInt32BE(0x01010000, 16); // default_sample_flags (non-sync P-frame)
  const mvex = box('mvex', fullBox('trex', 0, 0, trexBody));
  const moov = box('moov', buildMvhd(timescale, 0n), trak, mvex);
  return Buffer.concat([ftyp, moov]);
}

/**
 * Builds an ISO-BMFF Fragmented MP4 media segment (`moof[mfhd + traf(tfhd + tfdt + trun)] + mdat`).
 * Returns separate `[moof, mdatHdr, mdat]` buffers or concatenated fragment for zero-copy streaming.
 */
export function buildFmp4MediaSegmentParts(opts: Fmp4MediaSegmentOptions): Buffer[] {
  const { sequenceNumber, baseMediaDecodeTime, mdat, sampleSizes, syncSamples } = opts;
  const n = sampleSizes.length;
  if (n === 0) throw new Error('buildFmp4MediaSegment requires at least one sample');

  const syncSet = new Set<number>();
  for (let i = 0; i < syncSamples.length; i++) syncSet.add(Number(syncSamples[i]));

  const mfhdBody = Buffer.allocUnsafe(4);
  mfhdBody.writeUInt32BE(sequenceNumber >>> 0, 0);
  const mfhd = fullBox('mfhd', 0, 0, mfhdBody);

  // tfhd: flags 0x020000 = default-base-is-moof
  const tfhdBody = Buffer.allocUnsafe(4);
  tfhdBody.writeUInt32BE(1, 0); // track_ID
  const tfhd = fullBox('tfhd', 0, 0x020000, tfhdBody);

  // tfdt v1 (64-bit baseMediaDecodeTime)
  const tfdtBody = Buffer.allocUnsafe(8);
  tfdtBody.writeBigUInt64BE(baseMediaDecodeTime, 0);
  const tfdt = fullBox('tfdt', 1, 0, tfdtBody);

  // trun: data-offset-present (0x1) | sample-size-present (0x200) | sample-flags-present (0x400)
  const trunFlags = 0x000001 | 0x000200 | 0x000400;
  const trunBody = Buffer.allocUnsafe(8 + n * 8);
  trunBody.writeUInt32BE(n >>> 0, 0);
  trunBody.writeInt32BE(0, 4); // placeholder for data_offset, patched once moof size is known
  let to = 8;
  for (let i = 0; i < n; i++) {
    trunBody.writeUInt32BE(sampleSizes[i] >>> 0, to);
    const isSync = syncSet.has(i + 1);
    trunBody.writeUInt32BE(isSync ? 0x02000000 : 0x01010000, to + 4);
    to += 8;
  }
  const trunPlaceholder = fullBox('trun', 0, trunFlags, trunBody);
  const trafPlaceholder = box('traf', tfhd, tfdt, trunPlaceholder);
  const moofSize = 8 + mfhd.length + trafPlaceholder.length;
  const mdatLarge = BigInt(mdat.length) + 8n > 0xffffffffn;
  const mdatHdrLen = mdatLarge ? 16 : 8;
  const dataOffset = moofSize + mdatHdrLen;

  trunBody.writeInt32BE(dataOffset, 4);
  const trun = fullBox('trun', 0, trunFlags, trunBody);
  const traf = box('traf', tfhd, tfdt, trun);
  const moof = box('moof', mfhd, traf);

  const mdatHdr = Buffer.allocUnsafe(mdatHdrLen);
  if (mdatLarge) {
    mdatHdr.writeUInt32BE(1, 0);
    mdatHdr.write('mdat', 4, 4, 'ascii');
    mdatHdr.writeBigUInt64BE(BigInt(mdat.length) + 16n, 8);
  } else {
    mdatHdr.writeUInt32BE((mdat.length + 8) >>> 0, 0);
    mdatHdr.write('mdat', 4, 4, 'ascii');
  }
  return mdat.length > 0 ? [moof, mdatHdr, mdat] : [moof, mdatHdr];
}

export function buildFmp4MediaSegment(opts: Fmp4MediaSegmentOptions): Buffer {
  return Buffer.concat(buildFmp4MediaSegmentParts(opts));
}

/**
 * Writes a standards-compliant, +faststart (moov before mdat) H.264 MP4 directly from in-memory
 * AVCC segments in a single sequential disk write pass (zero temp files, zero ffmpeg spawn).
 */
export function writeFaststartMp4(opts: FaststartMp4Options): number {
  const { width, height, fps, segments, outputPath } = opts;
  if (segments.length === 0) throw new Error('writeFaststartMp4 requires at least one segment');
  const first = segments.find((s) => s.sps.length > 0 && s.pps.length > 0) ?? segments[0];
  const { timescale, sampleDelta } = resolveMp4Timescale(fps);

  let totalFrames = 0;
  let totalMdatBytes = 0n;
  const chunkSampleCounts: number[] = [];
  const syncSamples: number[] = [];
  const relativeChunkOffsets: bigint[] = [];

  for (const seg of segments) {
    const n = seg.sampleSizes.length;
    if (n === 0) continue;
    relativeChunkOffsets.push(totalMdatBytes);
    chunkSampleCounts.push(n);
    for (let i = 0; i < seg.syncSamples.length; i++) {
      syncSamples.push(totalFrames + Number(seg.syncSamples[i]));
    }
    totalFrames += n;
    totalMdatBytes += BigInt(seg.mdat.length);
  }
  if (totalFrames === 0) throw new Error('writeFaststartMp4 received 0 video samples');

  const duration = BigInt(totalFrames) * BigInt(sampleDelta);
  const ftyp = buildFtyp(false);
  const stsd = buildStsd(width, height, first.sps, first.pps);
  const stts = buildStts(totalFrames, sampleDelta);
  const stss = syncSamples.length > 0 ? buildStss(syncSamples) : null;
  const stsc = buildStsc(chunkSampleCounts);
  const stsz = buildStsz(totalFrames, segments);

  const mdatLarge = totalMdatBytes + 8n > 0xffffffffn;
  const mdatHdrLen = mdatLarge ? 16n : 8n;

  const assembleMoov = (offsets: bigint[], useCo64: boolean): Buffer => {
    const stblChildren = stss
      ? [stsd, stts, stss, stsc, stsz, buildChunkOffsets(offsets, useCo64)]
      : [stsd, stts, stsc, stsz, buildChunkOffsets(offsets, useCo64)];
    const stbl = box('stbl', ...stblChildren);
    const minf = box('minf', buildVmhd(), buildDinf(), stbl);
    const mdia = box('mdia', buildMdhd(timescale, duration), buildHdlr(), minf);
    const trak = box('trak', buildTkhd(width, height, duration), mdia);
    return box('moov', buildMvhd(timescale, duration), trak);
  };

  let useCo64 = false;
  let probeMoov = assembleMoov(relativeChunkOffsets, false);
  let mdatDataStart = BigInt(ftyp.length) + BigInt(probeMoov.length) + mdatHdrLen;
  if (mdatDataStart + totalMdatBytes > 0xffffffffn) {
    useCo64 = true;
    probeMoov = assembleMoov(relativeChunkOffsets, true);
    mdatDataStart = BigInt(ftyp.length) + BigInt(probeMoov.length) + mdatHdrLen;
  }
  const finalOffsets = relativeChunkOffsets.map((rel) => mdatDataStart + rel);
  const moov = assembleMoov(finalOffsets, useCo64);

  const mdatHdr = mdatLarge ? Buffer.allocUnsafe(16) : Buffer.allocUnsafe(8);
  if (mdatLarge) {
    mdatHdr.writeUInt32BE(1, 0);
    mdatHdr.write('mdat', 4, 4, 'ascii');
    mdatHdr.writeBigUInt64BE(totalMdatBytes + 16n, 8);
  } else {
    mdatHdr.writeUInt32BE(Number(totalMdatBytes + 8n) >>> 0, 0);
    mdatHdr.write('mdat', 4, 4, 'ascii');
  }

  const chunks: Buffer[] = [ftyp, moov, mdatHdr];
  for (const seg of segments) {
    if (seg.mdat.length > 0) chunks.push(seg.mdat);
  }

  const fd = fs.openSync(outputPath, 'w');
  let written = 0;
  try {
    const MAX_IOV = 64;
    for (let i = 0; i < chunks.length; i += MAX_IOV) {
      const slice = chunks.slice(i, i + MAX_IOV);
      let sliceTotal = 0;
      for (const b of slice) sliceTotal += b.length;
      let done = 0;
      let idx = 0;
      let off = 0;
      while (done < sliceTotal) {
        const views: Buffer[] = [];
        if (off > 0) views.push(slice[idx].subarray(off));
        else views.push(slice[idx]);
        for (let j = idx + 1; j < slice.length; j++) views.push(slice[j]);
        const n = fs.writevSync(fd, views);
        if (n <= 0) throw new Error('Short write while writing MP4 output');
        done += n;
        written += n;
        let rem = n;
        while (rem > 0 && idx < slice.length) {
          const avail = slice[idx].length - off;
          if (rem >= avail) {
            rem -= avail;
            idx++;
            off = 0;
          } else {
            off += rem;
            rem = 0;
          }
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return written;
}

/**
 * Helper: converts a raw H.264 Annex-B bitstream (with 1 access unit per IDR/non-IDR frame)
 * into an AvccSegment for testing or file-based fallback.
 */
export function annexBToAvccSegment(annexB: Buffer): AvccSegment {
  const nals: Buffer[] = [];
  const len = annexB.length;
  const findStart = (pos: number): [number, number] => {
    for (let p = pos; p + 2 < len; p++) {
      if (annexB[p] === 0 && annexB[p + 1] === 0) {
        if (annexB[p + 2] === 1) return [p, 3];
        if (p + 3 < len && annexB[p + 2] === 0 && annexB[p + 3] === 1) return [p, 4];
      }
    }
    return [-1, 0];
  };
  let [cur, sc] = findStart(0);
  while (cur !== -1) {
    const nalStart = cur + sc;
    const [next, nextSc] = findStart(nalStart);
    const nalEnd = next === -1 ? len : next;
    if (nalEnd > nalStart) nals.push(annexB.subarray(nalStart, nalEnd));
    cur = next;
    sc = nextSc;
  }

  let sps = Buffer.alloc(0);
  let pps = Buffer.alloc(0);
  const sampleParts: Buffer[] = [];
  const sampleSizes: number[] = [];
  const syncSamples: number[] = [];
  let curSampleNals: Buffer[] = [];
  let curSampleIsIdr = false;
  let curHasVcl = false;

  const flushSample = () => {
    if (!curHasVcl) return;
    let sz = 0;
    for (const n of curSampleNals) {
      const lp = Buffer.allocUnsafe(4);
      lp.writeUInt32BE(n.length >>> 0, 0);
      sampleParts.push(lp, n);
      sz += 4 + n.length;
    }
    sampleSizes.push(sz);
    if (curSampleIsIdr) syncSamples.push(sampleSizes.length);
    curSampleNals = [];
    curSampleIsIdr = false;
    curHasVcl = false;
  };

  for (const nal of nals) {
    const nalType = nal[0] & 0x1f;
    if (nalType === 7) {
      if (curHasVcl) flushSample();
      if (sps.length === 0) sps = Buffer.from(nal);
      continue;
    }
    if (nalType === 8) {
      if (pps.length === 0) pps = Buffer.from(nal);
      continue;
    }
    if (nalType === 9) {
      if (curHasVcl) flushSample();
      continue;
    }
    const isVcl = nalType >= 1 && nalType <= 5;
    if (isVcl && curHasVcl) {
      if (nal.length >= 2 && (nal[1] & 0x80) !== 0) {
        flushSample();
      }
    }
    if (isVcl) {
      curHasVcl = true;
      if (nalType === 5) curSampleIsIdr = true;
    }
    curSampleNals.push(nal);
  }
  flushSample();

  return { sps, pps, mdat: Buffer.concat(sampleParts), sampleSizes, syncSamples };
}
