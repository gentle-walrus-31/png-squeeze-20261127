// png-squeeze-01-run-20261127: squeeze screenshots into the smallest PNG.
//
// One program, one run: reads /input/<id>/image.png (1280x720 RGBA, stored PNG)
// and writes a lossless, smaller PNG to /output/<id>/image.png for each of the
// 8 instances. Pure Node built-ins (fs, path, zlib), no network, no clock,
// no randomness: the same input always writes the same bytes.
//
// How it squeezes, in order of value:
//   1. Colour-type reduction: palette (<=256 colours, three orderings), grey,
//      grey+alpha, RGB, RGBA, plus a tRNS key when one transparent value fits.
//   2. Per-row filter search: fixed filters 0-4, minimum-signed-sum, fewest
//      distinct byte pairs, and brute force (each filter's real deflate cost
//      with the 32 KiB written before it as dictionary, level 4).
//   3. Deflate: the winning filtered stream is compressed with several zlib
//      level-9 settings (strategy default / filtered / Huffman-only / fixed,
//      memLevel 8 and 9) and the smallest stream wins.
// Every candidate is weighed with its PLTE/tRNS chunk overhead included, so
// the winner is the smallest whole file, not the smallest IDAT alone.

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG chunk plumbing: signature, CRC-32, chunk assembly, IHDR.
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunkOf(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType;
  return chunkOf('IHDR', data);
}

// ---------------------------------------------------------------------------
// PNG filters (PNG spec section 12.8) and the two cheap filter heuristics.
// ---------------------------------------------------------------------------

function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Filter one row of `cur` (stride samples, bpp bytes a pixel) against the row
// above (`prev`, null for the first row) with filter `type` into `out`.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((left + up) >> 1);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paethPredict(a, b, c);
  }
}

// Sum of a filtered row's bytes read as signed (-128..127), absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct neighbouring byte pairs a filtered row holds (fewer is
// better: DEFLATE's LZ77 finds more repeats). `seen` is a Uint32Array(65536)
// stamp table shared across rows; `stamp` must rise every call.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// PNG decode: reads the contest's accepted PNGs (8-bit, non-interlaced,
// colour types 0, 2, 3, 4, 6; chunks IHDR, PLTE, tRNS, IDAT, IEND only)
// into { width, height, rgba } or { ok: false, why }.
// ---------------------------------------------------------------------------

function decodePng(bytes) {
  if (!(bytes instanceof Uint8Array)) return { ok: false, why: 'not bytes' };
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    return { ok: false, why: 'no PNG signature' };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let idatDone = false;
  let ended = false;
  while (at < bytes.length) {
    if (ended) return { ok: false, why: 'bytes after IEND' };
    if (at + 12 > bytes.length) return { ok: false, why: 'chunk cut short' };
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return { ok: false, why: 'chunk length overruns file' };
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return { ok: false, why: type + ' CRC fails' };
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type)) return { ok: false, why: 'chunk ' + type + ' not read' };
    if (header === null && type !== 'IHDR') return { ok: false, why: 'first chunk is not IHDR' };
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null) return { ok: false, why: 'IHDR twice' };
      if (len !== 13) return { ok: false, why: 'IHDR not 13 bytes' };
      header = { width: 0, height: 0, depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header.width = dv.getUint32(0);
      header.height = dv.getUint32(4);
      if (header.width === 0 || header.height === 0) return { ok: false, why: 'zero size' };
      if (header.depth !== 8) return { ok: false, why: 'bit depth ' + header.depth };
      if (!(header.colourType in CHANNELS)) return { ok: false, why: 'colour type ' + header.colourType };
      if (header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) return { ok: false, why: 'bad compression/filter/interlace' };
    } else if (type === 'PLTE') {
      if (palette !== null) return { ok: false, why: 'PLTE twice' };
      if (header.colourType !== 3) return { ok: false, why: 'PLTE with colour type ' + header.colourType };
      if (idat.length > 0) return { ok: false, why: 'PLTE after IDAT' };
      if (len === 0 || len % 3 !== 0 || len > 768) return { ok: false, why: 'bad PLTE length' };
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return { ok: false, why: 'tRNS twice' };
      if (idat.length > 0) return { ok: false, why: 'tRNS after IDAT' };
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null) return { ok: false, why: 'tRNS before PLTE' };
        if (len > palette.length / 3) return { ok: false, why: 'tRNS longer than palette' };
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return { ok: false, why: 'bad tRNS length for type ' + ct };
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return { ok: false, why: 'tRNS sample over 255' };
      } else return { ok: false, why: 'tRNS with colour type ' + ct };
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return { ok: false, why: 'IDAT chunks not in a row' };
      if (header.colourType === 3 && palette === null) return { ok: false, why: 'IDAT before PLTE' };
      idat.push(data);
    } else {
      if (len !== 0) return { ok: false, why: 'IEND not empty' };
      ended = true;
    }
  }
  if (!ended) return { ok: false, why: 'no IEND' };
  if (idat.length === 0) return { ok: false, why: 'no IDAT' };
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (err) {
    return { ok: false, why: 'IDAT does not inflate: ' + String(err && err.message).split('\n')[0] };
  }
  if (raw.length !== expected) return { ok: false, why: 'IDAT inflates to ' + raw.length + ', not ' + expected };
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return { ok: false, why: 'row ' + y + ' filter ' + ft };
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredict(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return { ok: false, why: 'palette index ' + e + ' of ' + entries };
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: opacity, greyness, colour census, transparent key.
// ---------------------------------------------------------------------------

// What the image holds: whether every pixel is opaque, whether every pixel
// is grey (r == g == b), and its colours when there are at most 256 of them.
// A colour is keyed by its four bytes read as one 32-bit word; the components
// recorded alongside come from the bytes themselves, so no byte-order
// assumption is needed.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const w = words[i];
      const seen = counts.get(w);
      if (seen === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, { word: w, r: rgba[d], g: rgba[d + 1], b: rgba[d + 2], a: rgba[d + 3], count: 1, first: i });
      } else seen.count++;
    }
  }
  return { opaque, grey, colours: many ? null : [...counts.values()] };
}

// The one fully transparent value (grey sample or RGB triple) the image may
// key by tRNS instead of carrying an alpha channel: every non-opaque pixel
// is exactly that value at alpha 0, and no opaque pixel shares the value.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Palette forms.
// ---------------------------------------------------------------------------

const luminanceOf = (c) => 299 * c.r + 587 * c.g + 114 * c.b;

// Palette entries in write order for `order` ('count' | 'luminance' |
// 'first'): fully transparent entries first (by alpha, so tRNS stays short),
// then the opaque ones by the order.
function paletteOrder(colours, order) {
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminanceOf(x) - luminanceOf(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------------------
// Candidate forms: every exact way the image can be written.
// ---------------------------------------------------------------------------

const PALETTE_FILTERS = {
  count: [0],
  luminance: [0, 'minsum', 'brute'],
  first: [0, 'minsum', 'brute'],
};
const CHANNEL_FILTERS = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: PALETTE_FILTERS[order] });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: CHANNEL_FILTERS });
  return forms;
}

// Bytes a form's PLTE and tRNS chunks take in the file (12 bytes of length,
// type and CRC around each chunk's data).
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------------------------------------------------------------------------
// Filtering: the raw data of an image (each row behind its filter byte) for
// one filter choice. 'brute' weighs each row's five filters by their real
// deflate cost at level 4, with the 32 KiB already written as dictionary.
// ---------------------------------------------------------------------------

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        cost = deflateSync(trial[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Screening and final deflate.
// ---------------------------------------------------------------------------

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

// The screen's winner for an image: the form and filter choice whose filtered
// data, compressed at SCREEN, plus its PLTE/tRNS chunks, is smallest; the
// first on a tie. Reuses a loser's buffer as scratch for the next choice.
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
    }
  }
  return best;
}

// zlib level-9 settings the winner's stream is tried with; the smallest wins.
// Z_RLE added 29 Nov: flat images have long runs of equal filtered bytes and
// the run-length strategy can beat the default there.
const FINAL_SETTINGS = [
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_HUFFMAN_ONLY },
  { level: 9, memLevel: 9, strategy: constants.Z_HUFFMAN_ONLY },
  { level: 9, memLevel: 8, strategy: constants.Z_FIXED },
  { level: 9, memLevel: 9, strategy: constants.Z_FIXED },
  { level: 9, memLevel: 8, strategy: constants.Z_RLE },
  { level: 9, memLevel: 9, strategy: constants.Z_RLE },
];

function bestDeflate(data) {
  let best = null;
  for (const settings of FINAL_SETTINGS) {
    const out = deflateSync(data, settings);
    if (best === null || out.length < best.length) best = out;
  }
  return best;
}

// The PNG of an image: screen the forms and filters, deflate the winner with
// the best level-9 setting, and assemble the file (IHDR, PLTE, tRNS, one
// IDAT, IEND — the only chunks the contest reads).
function encodeImage(rgba, width, height) {
  const { form, data } = screen(rgba, width, height);
  const idat = bestDeflate(data);
  const chunks = [ihdrOf(width, height, form.colourType)];
  if (form.plte !== null) chunks.push(chunkOf('PLTE', form.plte));
  if (form.trns !== null) chunks.push(chunkOf('tRNS', form.trns));
  chunks.push(chunkOf('IDAT', new Uint8Array(idat)));
  chunks.push(chunkOf('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  let st;
  try {
    st = statSync(join(I, id));
  } catch {
    continue;
  }
  if (!st.isDirectory()) continue;
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(id + '/image.png: ' + image.why);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
