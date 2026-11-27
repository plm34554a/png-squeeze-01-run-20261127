// PNG squeezer for make.fun's "Squeeze screenshots into the smallest PNG" bounty.
//
// Strategy, per 1280x720 RGBA screenshot:
//   1. Decode the input PNG (general 8-bit, non-interlaced decoder).
//   2. Reduce the colour type: palette (<=256 distinct RGBA colours, with tRNS
//      when any alpha < 255), grey / grey+alpha (R==G==B everywhere), RGB
//      (opaque), or RGBA as the fallback. The smallest representation wins.
//   3. Pick filters: every fixed filter (0-4) for the whole image, plus two
//      per-row searches — fewest-distinct-byte-pairs, and brute force (each
//      row's five filters trialled by zlib against the previous 32 KiB as a
//      dictionary). No proxy predicts the winner, so every variant is
//      compressed for real and the smallest file wins.
//   4. DEFLATE with Node's zlib at level 9, trying memLevel 8/9 and the
//      default/filtered strategies on the winner, and keep the smallest
//      complete PNG.
//   5. Only IHDR, PLTE, tRNS, IDAT, IEND chunks; bit depth 8; deterministic:
//      no clock, no environment, no randomness — the same input always yields
//      the same bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC32 (PNG chunk checksums) -------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdr(width: number, height: number, colorType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colorType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return chunk('IHDR', d);
}

function pngOf(chunks: Uint8Array[]): Uint8Array {
  const total = 8 + chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let pos = 8;
  for (const c of chunks) { out.set(c, pos); pos += c.length; }
  return out;
}

// ---- PNG decoding ------------------------------------------------------------
interface Decoded { width: number; height: number; rgba: Uint8Array }

function paeth(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
    throw new Error('not a PNG');
  }
  let width = 0, height = 0, bitDepth = 8, colorType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let pos = 8;
  while (pos + 8 <= bytes.length) {
    const len = (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8];
      colorType = data[9];
      if (bitDepth !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const totalIdat = idat.reduce((s, c) => s + c.length, 0);
  const raw = new Uint8Array(totalIdat);
  let p = 0;
  for (const c of idat) { raw.set(c, p); p += c.length; }
  const inflated = inflateSync(raw);
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const rowBytes = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  // Keep the previous row in source form: the unfilter predictors read source
  // bytes, whose stride differs from RGBA for colour types other than 6.
  let prevSrc: Uint8Array | null = null;
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[src++];
    const row = inflated.subarray(src, src + rowBytes);
    src += rowBytes;
    const unfiltered = new Uint8Array(rowBytes);
    const bpp = channels; // bytes per pixel in the source representation
    for (let x = 0; x < rowBytes; x++) {
      const rawByte = row[x];
      const left = x >= bpp ? unfiltered[x - bpp] : 0;
      const up = prevSrc ? prevSrc[x] : 0;
      const upLeft = prevSrc && x >= bpp ? prevSrc[x - bpp] : 0;
      let v: number;
      if (filter === 0) v = rawByte;
      else if (filter === 1) v = rawByte + left;
      else if (filter === 2) v = rawByte + up;
      else if (filter === 3) v = rawByte + ((left + up) >> 1);
      else v = rawByte + paeth(left, up, upLeft);
      unfiltered[x] = v & 0xff;
    }
    prevSrc = unfiltered;
    const out = rgba.subarray(y * width * 4, (y + 1) * width * 4);
    // Expand the unfiltered row into RGBA (offsets relative to this row).
    for (let x = width - 1; x >= 0; x--) {
      const o = x * 4;
      if (colorType === 6) {
        out[o] = unfiltered[x * 4];
        out[o + 1] = unfiltered[x * 4 + 1];
        out[o + 2] = unfiltered[x * 4 + 2];
        out[o + 3] = unfiltered[x * 4 + 3];
      } else if (colorType === 2) {
        const s = x * 3;
        out[o] = unfiltered[s]; out[o + 1] = unfiltered[s + 1]; out[o + 2] = unfiltered[s + 2]; out[o + 3] = 255;
      } else if (colorType === 0) {
        const g = unfiltered[x];
        out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = 255;
      } else if (colorType === 4) {
        const s = x * 2;
        const g = unfiltered[s];
        out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = unfiltered[s + 1];
      } else if (colorType === 3) {
        const idx = unfiltered[x] * 3;
        out[o] = palette![idx]; out[o + 1] = palette![idx + 1]; out[o + 2] = palette![idx + 2];
        out[o + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---- Filtering ---------------------------------------------------------------
// Filter one row (bpp bytes per pixel) with the given filter type into `dst`.
function filterRow(src: Uint8Array, srcOff: number, prev: Uint8Array | null, rowBytes: number, bpp: number, type: number, dst: Uint8Array): void {
  if (type === 0) {
    dst.set(src.subarray(srcOff, srcOff + rowBytes));
    return;
  }
  for (let x = 0; x < rowBytes; x++) {
    const left = x >= bpp ? src[srcOff + x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    const v = src[srcOff + x];
    let pred: number;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    dst[x] = (v - pred) & 0xff;
  }
}

// Filter every row with one fixed filter type throughout.
function filterFixed(data: Uint8Array, width: number, height: number, rowBytes: number, bpp: number, type: number): Uint8Array {
  const out = new Uint8Array((rowBytes + 1) * height);
  const scratch = new Uint8Array(rowBytes);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const srcOff = y * rowBytes;
    filterRow(data, srcOff, prev, rowBytes, bpp, type, scratch);
    const o = y * (rowBytes + 1);
    out[o] = type;
    out.set(scratch, o + 1);
    prev = data.subarray(srcOff, srcOff + rowBytes);
  }
  return out;
}

// Per-row filter choice by the fewest-distinct-byte-pairs heuristic: a row
// whose filtered bytes hold few distinct adjacent pairs compresses well,
// because DEFLATE's matches and Huffman codes both exploit repetition.
function filterPairs(data: Uint8Array, width: number, height: number, rowBytes: number, bpp: number): Uint8Array {
  const out = new Uint8Array((rowBytes + 1) * height);
  const trial = new Uint8Array(rowBytes);
  const best = new Uint8Array(rowBytes);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const srcOff = y * rowBytes;
    let bestType = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(data, srcOff, prev, rowBytes, bpp, t, trial);
      stamp++;
      let n = 0;
      for (let i = 1; i < rowBytes; i++) {
        const pair = (trial[i - 1] << 8) | trial[i];
        if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
      }
      if (n < bestCost) { bestCost = n; best.set(trial); bestType = t; }
    }
    const o = y * (rowBytes + 1);
    out[o] = bestType;
    out.set(best, o + 1);
    prev = data.subarray(srcOff, srcOff + rowBytes);
  }
  return out;
}

// Per-row brute force: each row's five filters are trialled by zlib (level 4)
// against the 32 KiB of filtered data written before it as a dictionary, and
// the filter whose trial stream is smallest wins the row. This measures what
// DEFLATE actually spends, including cross-row matches, instead of guessing
// from a per-row proxy.
function filterBrute(data: Uint8Array, width: number, height: number, rowBytes: number, bpp: number): Uint8Array {
  const out = new Uint8Array((rowBytes + 1) * height);
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(rowBytes + 1);
    row[0] = t;
    trial.push(row);
  }
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const srcOff = y * rowBytes;
    const at = y * (rowBytes + 1);
    const before = out.subarray(Math.max(0, at - 32768), at);
    let bestType = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(data, srcOff, prev, rowBytes, bpp, t, trial[t].subarray(1));
      const cost = deflateSync(trial[t], before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < bestCost) { bestCost = cost; bestType = t; }
    }
    out.set(trial[bestType], at);
    prev = data.subarray(srcOff, srcOff + rowBytes);
  }
  return out;
}

// ---- Candidate representations -----------------------------------------------
interface Candidate {
  colorType: number;
  bpp: number;
  data: Uint8Array; // rowBytes = width * bpp per row
  palette?: Uint8Array; // RGB triples, colour type 3
  trns?: Uint8Array; // alpha per palette entry, colour type 3
}

function buildCandidates(rgba: Uint8Array, width: number, height: number): Candidate[] {
  const n = width * height;
  const counts = new Map<number, number>();
  let isGrey = true;
  let opaque = true;
  let over256 = false;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2], a = rgba[o + 3];
    if (r !== g || g !== b) isGrey = false;
    if (a !== 255) opaque = false;
    if (!over256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const c = (counts.get(key) ?? 0) + 1;
      counts.set(key, c);
      if (counts.size > 256) { over256 = true; counts.clear(); }
    }
  }

  const candidates: Candidate[] = [];

  // An opaque grey image is covered by the grey candidate alone: it holds the
  // same one byte per pixel as a palette with no PLTE overhead, so a palette
  // can never beat it.
  if (!over256 && !(isGrey && opaque)) {
    // Palette candidate. Two index orderings are tried: frequency order
    // (common colours first) and luminance order (neighbouring indices hold
    // similar colours, so filters shrink). Transparent entries come first in
    // both, ordered by alpha, so the tRNS chunk stays short.
    const entries = [...counts.entries()];
    const lum = (k: number) => ((k >>> 24) & 0xff) * 299 + ((k >>> 16) & 0xff) * 587 + ((k >>> 8) & 0xff) * 114;
    const orderKey = (e: [number, number], byLum: boolean) => {
      const k = e[0];
      const transparent = (k & 0xff) === 255 ? 1 : 0;
      return [transparent, k & 0xff, byLum ? lum(k) : -e[1], k];
    };
    const compare = (byLum: boolean) => (x: [number, number], y: [number, number]) => {
      const kx = orderKey(x, byLum);
      const ky = orderKey(y, byLum);
      for (let i = 0; i < kx.length; i++) if (kx[i] !== ky[i]) return kx[i] - ky[i];
      return 0;
    };
    const orderings: number[][] = [];
    const byFreq = entries.slice().sort(compare(false)).map((e) => e[0]);
    orderings.push(byFreq);
    const byLum = entries.slice().sort(compare(true)).map((e) => e[0]);
    if (byLum.join(',') !== byFreq.join(',')) orderings.push(byLum);
    for (const order of orderings) {
      const indexOf = new Map<number, number>();
      const palette = new Uint8Array(order.length * 3);
      const trnsFull = new Uint8Array(order.length);
      for (let i = 0; i < order.length; i++) {
        const k = order[i];
        indexOf.set(k, i);
        palette[i * 3] = (k >>> 24) & 0xff;
        palette[i * 3 + 1] = (k >>> 16) & 0xff;
        palette[i * 3 + 2] = (k >>> 8) & 0xff;
        trnsFull[i] = k & 0xff;
      }
      const data = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const o = i * 4;
        data[i] = indexOf.get((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3])!;
      }
      let lastOpaque = -1;
      for (let i = 0; i < trnsFull.length; i++) if (trnsFull[i] !== 255) lastOpaque = i;
      const cand: Candidate = { colorType: 3, bpp: 1, data, palette };
      if (lastOpaque >= 0) cand.trns = trnsFull.subarray(0, lastOpaque + 1);
      candidates.push(cand);
    }
    // A palette at 1 byte/px dominates RGB/RGBA; a grey image is covered by
    // the grey candidate below (same size, no PLTE overhead), so only the
    // grey forms are added alongside it.
    if (isGrey) {
      candidates.push(greyCandidate(rgba, width, height, opaque));
    }
    return candidates;
  }

  if (isGrey) {
    candidates.push(greyCandidate(rgba, width, height, opaque));
    return candidates;
  }
  if (opaque) {
    const data = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      data[i * 3] = rgba[i * 4];
      data[i * 3 + 1] = rgba[i * 4 + 1];
      data[i * 3 + 2] = rgba[i * 4 + 2];
    }
    candidates.push({ colorType: 2, bpp: 3, data });
    return candidates;
  }
  candidates.push({ colorType: 6, bpp: 4, data: rgba });
  return candidates;
}

function greyCandidate(rgba: Uint8Array, width: number, height: number, opaque: boolean): Candidate {
  const n = width * height;
  if (opaque) {
    const data = new Uint8Array(n);
    for (let i = 0; i < n; i++) data[i] = rgba[i * 4];
    return { colorType: 0, bpp: 1, data };
  }
  const data = new Uint8Array(n * 2);
  for (let i = 0; i < n; i++) {
    data[i * 2] = rgba[i * 4];
    data[i * 2 + 1] = rgba[i * 4 + 3];
  }
  return { colorType: 4, bpp: 2, data };
}

// ---- Encoding -----------------------------------------------------------------
function encodeCandidate(cand: Candidate, width: number, height: number, filtered: Uint8Array, strategy: number, memLevel = 9): Uint8Array {
  const compressed = deflateSync(filtered, { level: 9, memLevel, strategy });
  const chunks: Uint8Array[] = [ihdr(width, height, cand.colorType)];
  if (cand.colorType === 3) {
    chunks.push(chunk('PLTE', cand.palette!));
    if (cand.trns) chunks.push(chunk('tRNS', cand.trns));
  }
  chunks.push(chunk('IDAT', new Uint8Array(compressed)));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const debug = process.env.MAKEFUN_DEBUG === '1';
  const candidates = buildCandidates(rgba, width, height);
  let best: Uint8Array | null = null;
  let bestFiltered: Uint8Array | null = null;
  let bestCand: Candidate | null = null;
  // No single filter rule wins everywhere: fixed filter 0 wins outright on
  // captures with large transparent areas (raw bytes keep long LZ77-matchable
  // runs), the pairs heuristic wins on grey captures, brute force wins
  // elsewhere. No proxy predicts which, so every variant is compressed for
  // real at level 9 and the smallest file wins.
  for (const cand of candidates) {
    const rowBytes = width * cand.bpp;
    const streams: Uint8Array[] = [];
    for (let t = 0; t < 5; t++) streams.push(filterFixed(cand.data, width, height, rowBytes, cand.bpp, t));
    streams.push(filterPairs(cand.data, width, height, rowBytes, cand.bpp));
    streams.push(filterBrute(cand.data, width, height, rowBytes, cand.bpp));
    for (const filtered of streams) {
      const png = encodeCandidate(cand, width, height, filtered, 0);
      if (debug) console.error(`  cand type=${cand.colorType} bytes=${png.length}`);
      if (best === null || png.length < best.length) {
        best = png; bestFiltered = filtered; bestCand = cand;
      }
    }
  }
  // Last tries on the winner: the filtered zlib strategy and memLevel 8
  // (a smaller hash table sometimes matches better than memLevel 9), each
  // kept only when it actually shrinks the file.
  if (bestCand !== null && bestFiltered !== null) {
    for (const [strategy, memLevel] of [[1, 9], [0, 8], [1, 8]] as const) {
      const png = encodeCandidate(bestCand, width, height, bestFiltered, strategy, memLevel);
      if (png.length < best!.length) best = png;
    }
  }
  return best!;
}

// ---- Main ----------------------------------------------------------------------
for (const id of readdirSync(INPUT_DIR).sort()) {
  const inPath = join(INPUT_DIR, id, 'image.png');
  let buf: Buffer;
  try {
    buf = readFileSync(inPath);
  } catch {
    continue;
  }
  const image = decodePng(new Uint8Array(buf));
  const png = encodeImage(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
