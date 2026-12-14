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

export interface FaststartMp4Options {
  width: number;
  height: number;
  fps: number;
  segments: AvccSegment[];
  outputPath: string;
}

function resolveTimescale(fps: number): { timescale: number; sampleDelta: number } {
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

function buildFtyp(): Buffer {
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
    b.writeUInt32BE(0, 0); // creation_time
    b.writeUInt32BE(0, 4); // modification_time
    b.writeUInt32BE(timescale >>> 0, 8);
    b.writeUInt32BE(Number(duration) >>> 0, 12);
    b.writeUInt32BE(0x00010000, 16); // rate 1.0
    b.writeUInt16BE(0x0100, 20); // volume 1.0
    writeUnityMatrix(b, 32);
    b.writeUInt32BE(2, 92); // next_track_ID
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
    b.writeUInt32BE(0, 0); // creation_time
    b.writeUInt32BE(0, 4); // modification_time
    b.writeUInt32BE(1, 8); // track_ID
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
  b[o++] = 1; // configurationVersion
  b[o++] = sps[1]; // AVCProfileIndication
  b[o++] = sps[2]; // profile_compatibility
  b[o++] = sps[3]; // AVCLevelIndication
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
  hdr.writeUInt16BE(1, 6); // data_reference_index
  hdr.writeUInt16BE(width, 24);
  hdr.writeUInt16BE(height, 26);
  hdr.writeUInt32BE(0x00480000, 28); // 72 dpi
  hdr.writeUInt32BE(0x00480000, 32); // 72 dpi
  hdr.writeUInt16BE(1, 40); // frame_count
  hdr.writeUInt16BE(0x0018, 74); // depth 24
  hdr.writeInt16BE(-1, 76); // pre_defined
  const avc1 = box('avc1', hdr, buildAvcC(sps, pps), buildColrBt709Tv(), buildPasp());
  const cnt = Buffer.allocUnsafe(4);
  cnt.writeUInt32BE(1, 0);
  return fullBox('stsd', 0, 0, cnt, avc1);
}

function buildStts(totalFrames: number, sampleDelta: number): Buffer {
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

function buildStsz(totalFrames: number, segments: AvccSegment[]): Buffer {
  const b = Buffer.allocUnsafe(8 + totalFrames * 4);
  b.writeUInt32BE(0, 0); // variable sample sizes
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
 * Writes a standards-compliant, +faststart (moov before mdat) H.264 MP4 directly from in-memory
 * AVCC segments in a single sequential disk write pass (zero temp files, zero ffmpeg spawn).
 */
export function writeFaststartMp4(opts: FaststartMp4Options): number {
  const { width, height, fps, segments, outputPath } = opts;
  if (segments.length === 0) throw new Error('writeFaststartMp4 requires at least one segment');
  const first = segments[0];
  const { timescale, sampleDelta } = resolveTimescale(fps);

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
  const ftyp = buildFtyp();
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

  // First pass computes exact moov size; switch to co64 if any chunk offset exceeds 32 bits.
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

  // Single sequential pass directly to final output .mp4 (zero temp file, zero second +faststart pass).
  const chunks: Buffer[] = [ftyp, moov, mdatHdr];
  for (const seg of segments) {
    if (seg.mdat.length > 0) chunks.push(seg.mdat);
  }

  const fd = fs.openSync(outputPath, 'w');
  let written = 0;
  try {
    // Write in bounded batches to stay safely within OS writev iov limits.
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
  let i = 0;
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
    if (nalType === 9) { // AUD marks new access unit
      if (curHasVcl) flushSample();
      continue;
    }
    const isVcl = nalType >= 1 && nalType <= 5;
    if (isVcl && curHasVcl) {
      // first_mb_in_slice == 0 (bit 7 of nal[1] == 1 for Exp-Golomb 0) starts a new frame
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
