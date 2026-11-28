// png-squeeze: lossless PNG recompressor for 1280x720 RGBA screenshots.
// Own implementation (no dependencies, Node builtins only): PNG decode,
// colour-type reduction (palette / grey / RGB / RGBA + tRNS key), per-row
// filter screening (fixed / min-sum / distinct-pairs / brute-force with
// dictionary context), and a custom optimal-parse DEFLATE encoder.
// Deterministic: no clock, no randomness, no environment input.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG out
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function pngOf(chunks) {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  let total = sig.length;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  out.set(sig, 0);
  let at = sig.length;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}
function ihdrOf(w, h, ct) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h);
  d[8] = 8; d[9] = ct; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}
function pngOfForm(w, h, form, idat) {
  const chunks = [chunk('IHDR', ihdrOf(w, h, form.colourType))];
  if (form.plte !== null) chunks.push(chunk('PLTE', form.plte));
  if (form.trns !== null) chunks.push(chunk('tRNS', form.trns));
  chunks.push(chunk('IDAT', idat));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

// ---------------------------------------------------------------- PNG in
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('short png');
  let pos = 8;
  let w = 0, h = 0, ct = 6;
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const len = (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      h = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      ct = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (ct !== 6) throw new Error('expected RGBA input, got colour type ' + ct);
  const ch = 4;
  const stride = w * ch;
  const raw = inflateSync(Buffer.concat(idat));
  const rgba = new Uint8Array(w * h * ch);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const dst = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? dst[x - ch] : 0;
      const b = prev ? prev[x] : 0;
      const c = x >= ch && prev ? prev[x - ch] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) v = (v + paeth(a, b, c)) & 255;
      dst[x] = v;
    }
  }
  return { w, h, rgba };
}

// ---------------------------------------------------------------- analyse
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      colours.push({
        r: (word >>> 24) & 255, g: (word >>> 16) & 255,
        b: (word >>> 8) & 255, a: word & 255, word, count,
      });
    }
  }
  return { opaque, grey, colours };
}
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
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// ---------------------------------------------------------------- palette
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const trans = colours.filter((c) => c.a !== 255).sort((x, y) => x.a - y.a || x.word - y.word);
  const opaq = colours.filter((c) => c.a === 255);
  let rest;
  if (order === 'luminance') rest = [...opaq].sort((x, y) => lum(x) - lum(y) || x.word - y.word);
  else if (order === 'greedy') {
    // Greedy nearest-neighbour walk through RGB space from the most common
    // colour: neighbours in the image then map to nearby indices, which
    // keeps Sub/Up-filtered deltas small.
    rest = [];
    const left = [...opaq].sort((x, y) => y.count - x.count || x.word - y.word);
    let cur = left.shift();
    while (cur) {
      rest.push(cur);
      if (!left.length) break;
      let bi = 0, bd = Infinity;
      for (let i = 0; i < left.length; i++) {
        const c = left[i];
        const dr = c.r - cur.r, dg = c.g - cur.g, db = c.b - cur.b;
        const d = dr * dr + dg * dg + db * db;
        if (d < bd) { bd = d; bi = i; if (d === 0) break; }
      }
      cur = left.splice(bi, 1)[0];
    }
  } else rest = [...opaq].sort((x, y) => y.count - x.count || x.word - y.word);
  return [...trans, ...rest];
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = x >= bpp && prev ? prev[x - bpp] : 0;
    let v;
    if (type === 1) v = cur[x] - a;
    else if (type === 2) v = cur[x] - b;
    else if (type === 3) v = cur[x] - ((a + b) >> 1);
    else v = cur[x] - paeth(a, b, c);
    out[x] = v & 255;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
const BRUTE_CONTEXT = 32768;
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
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
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- forms
const FILTERS_PALETTE = [0];
const FILTERS_PALETTE_LUM = [0, 'minsum', 'brute'];
const FILTERS_CHANNELS = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', FILTERS_PALETTE], ['luminance', FILTERS_PALETTE_LUM], ['greedy', FILTERS_PALETTE_LUM]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form x filter with zlib level 6; return the winner.
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, bytes };
      }
    }
  }
  return best;
}

// Prototype custom DEFLATE (lazy matching + dynamic/fixed Huffman + block split).
// Standalone test: node /tmp/deflate.mjs <file> — prints sizes zlib-6/9 vs custom.

const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const LEN_CODE = new Int16Array(259);
for (let c = 0; c < 29; c++) for (let l = LEN_BASE[c]; l < (c === 28 ? 259 : LEN_BASE[c + 1]); l++) LEN_CODE[l] = c;
const DIST_CODE = new Int16Array(32769);
for (let c = 0; c < 30; c++) for (let d = DIST_BASE[c]; d < (c === 29 ? 32769 : DIST_BASE[c + 1]); d++) DIST_CODE[d] = c;

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------- tokenize: lazy matching, hash chains ----------------
function tokenize(data) {
  const n = data.length;
  const ops = new Int32Array(n + 16);   // >=0 literal byte; <0 match: -len
  const dists = new Int32Array(n + 16); // dist for matches
  let ntok = 0;
  const HSIZE = 1 << 15;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(n);
  const hashAt = (p) => (Math.imul(((data[p] << 16) ^ (data[p + 1] << 8) ^ data[p + 2]), 2654435761) >>> 17) & 0x7fff;
  const insert = (p) => { const h = hashAt(p); prev[p] = head[h]; head[h] = p; };
  let pos = 0;
  const CHAIN = 4096;
  while (pos < n) {
    insert(pos);
    if (pos + 2 >= n) { ops[ntok] = data[pos]; dists[ntok] = 0; ntok++; pos++; continue; }
    // longest match at pos
    let bestLen = 0, bestDist = 0;
    {
      const h = hashAt(pos);
      let cand = head[h] === pos ? prev[pos] : head[h];
      const limit = pos > 32768 ? pos - 32768 : 0;
      const maxLen = Math.min(258, n - pos);
      let steps = 0;
      while (cand >= limit && steps < CHAIN) {
        // quick reject on byte bestLen ahead
        if (bestLen < maxLen && data[cand + bestLen] === data[pos + bestLen]) {
          let len = 0;
          while (len < maxLen && data[cand + len] === data[pos + len]) len++;
          if (len > bestLen) {
            bestLen = len; bestDist = pos - cand;
            if (len >= maxLen) break;
          }
        }
        cand = prev[cand];
        steps++;
      }
    }
    if (bestLen >= 3 && bestLen < 64 && pos + 3 < n) {
      // lazy: is the match at pos+1 better?
      const h1 = hashAt(pos + 1);
      let cand = head[h1];
      const limit = pos + 1 > 32768 ? pos + 1 - 32768 : 0;
      const maxLen1 = Math.min(258, n - pos - 1);
      let len1 = 0;
      let steps = 0;
      while (cand >= limit && steps < CHAIN) {
        if (len1 < maxLen1 && data[cand + len1] === data[pos + 1 + len1]) {
          let len = 0;
          while (len < maxLen1 && data[cand + len] === data[pos + 1 + len]) len++;
          if (len > len1) { len1 = len; if (len >= maxLen1 || len >= 48) break; }
        }
        cand = prev[cand];
        steps++;
      }
      if (len1 > bestLen) {
        ops[ntok] = data[pos]; dists[ntok] = 0; ntok++; pos++;
        continue;
      }
    }
    if (bestLen >= 3) {
      ops[ntok] = -bestLen; dists[ntok] = bestDist; ntok++;
      for (let k = 1; k < bestLen; k++) insert(pos + k);
      pos += bestLen;
    } else {
      ops[ntok] = data[pos]; dists[ntok] = 0; ntok++; pos++;
    }
  }
  return { ops: ops.subarray(0, ntok), dists: dists.subarray(0, ntok) };
}

// ---------------- tokenize reusing findMatches fronts (x1) ----------------
// Same lazy-parse shape as tokenize(), but the match at each position comes
// from the already-computed fronts (lens/dists) instead of a second,
// deeper (CHAIN 4096) hash-chain walk. Only the initial cost model sees
// the difference; the DP iterations re-derive costs from DP tokens.
function tokenizeFast(data, fronts) {
  const n = data.length;
  const { lens, dists } = fronts;
  const ops = new Int32Array(n + 16);
  const ds = new Int32Array(n + 16);
  let ntok = 0;
  let pos = 0;
  while (pos < n) {
    if (pos + 2 >= n) { ops[ntok] = data[pos]; ds[ntok] = 0; ntok++; pos++; continue; }
    const bestLen = lens[pos];
    const bestDist = dists[pos];
    if (bestLen >= 3 && bestLen < 64 && pos + 3 < n) {
      // lazy: is the match at pos+1 better?
      if (lens[pos + 1] > bestLen) {
        ops[ntok] = data[pos]; ds[ntok] = 0; ntok++; pos++;
        continue;
      }
    }
    if (bestLen >= 3) {
      ops[ntok] = -bestLen; ds[ntok] = bestDist; ntok++;
      pos += bestLen;
    } else {
      ops[ntok] = data[pos]; ds[ntok] = 0; ntok++; pos++;
    }
  }
  return { ops: ops.subarray(0, ntok), dists: ds.subarray(0, ntok) };
}

// ---------------- Huffman ----------------
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  let syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  // heap Huffman
  const heap = syms.map((s) => ({ s, f: freq[s] }));
  heap.sort((a, b) => a.f - b.f);
  const nodes = heap.map((h) => ({ f: h.f, syms: [h.s] }));
  // simple two-queue method
  const q1 = nodes.slice().sort((a, b) => a.f - b.f);
  const q2 = [];
  let i1 = 0, i2 = 0;
  const take = () => {
    const a = i1 < q1.length ? q1[i1] : null;
    const b = i2 < q2.length ? q2[i2] : null;
    if (!b || (a && a.f <= b.f)) { i1++; return a; }
    i2++; return b;
  };
  while ((q1.length - i1) + (q2.length - i2) > 1) {
    const a = take(), b = take();
    const m = { f: a.f + b.f, syms: a.syms.concat(b.syms), kids: [a, b] };
    q2.push(m);
  }
  const root = take();
  // zlib counts overflow over EVERY tree node (leaf and internal) deeper
  // than maxBits, not just leaves: that count is even and the fix loop
  // (overflow/2 steps) then restores Kraft to exactly 1.
  let overflowNodes = 0;
  const assign = (node, d) => {
    if (d > maxBits) overflowNodes++;
    if (!node.kids) { len[node.syms[0]] = d; return; }
    assign(node.kids[0], d + 1);
    assign(node.kids[1], d + 1);
  };
  assign(root, 0);
  // limit to maxBits (zlib overflow fix on bl_count)
  let maxLen = 0;
  for (const s of syms) if (len[s] > maxLen) maxLen = len[s];
  if (maxLen <= maxBits) return len;
  const blCount = new Int32Array(maxBits + 1);
  for (const s of syms) blCount[Math.min(len[s], maxBits)]++;
  let overflow = overflowNodes;
  // move leaves down until overflow resolved
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  // reassign: most frequent symbols get shortest lengths
  syms.sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let b = 1; b <= maxBits; b++) {
    for (let k = 0; k < blCount[b]; k++) len[syms[idx++]] = b;
  }
  return len;
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}
function canonicalCodes(len) {
  const maxBits = Math.max(1, ...len);
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < len.length; i++) if (len[i]) blCount[len[i]]++;
  const nextCode = new Int32Array(maxBits + 2);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(len.length);
  for (let i = 0; i < len.length; i++) {
    if (len[i]) codes[i] = reverseBits(nextCode[len[i]]++, len[i]);
  }
  return codes;
}

// ---------------- bit writer ----------------
class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.bitbuf = 0; this.bitcnt = 0; }
  write(code, length) {
    this.bitbuf |= code << this.bitcnt;
    this.bitcnt += length;
    while (this.bitcnt >= 8) {
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  writeBit(b) { this.write(b, 1); }
  align() {
    if (this.bitcnt > 0) { this.buf[this.pos++] = this.bitbuf & 0xff; this.bitbuf = 0; this.bitcnt = 0; }
  }
  bytes() { return this.buf.subarray(0, this.pos); }
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function rleLengths(all) {
  const seq = []; // [symbol, extraValue, extraBits]
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const t = Math.min(r, 138); seq.push([18, t - 11, 7]); r -= t; }
      if (r >= 3) { seq.push([17, r - 3, 3]); r = 0; }
      while (r > 0) { seq.push([0, 0, 0]); r--; }
    } else {
      seq.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const t = Math.min(r, 6); seq.push([16, t - 3, 2]); r -= t; }
      while (r > 0) { seq.push([v, 0, 0]); r--; }
    }
    i += run;
  }
  return seq;
}
function encodeBlock(w, ops, dists, start, end, isLast, useDynamic) {
  if (!useDynamic) {
    // fixed Huffman
    w.write(isLast ? 1 : 0, 1);
    w.write(1, 2); // BTYPE=01
    for (let i = start; i < end; i++) {
      const op = ops[i];
      if (op >= 0) {
        if (op < 144) w.write(reverseBits(0x30 + op, 8), 8);
        else if (op < 256) w.write(reverseBits(0x190 + (op - 144), 9), 9);
      } else {
        const l = -op;
        const lc = LEN_CODE[l];
        const code = 257 + lc;
        // fixed lit/len codes: 256-279: 7 bits, 280-287: 8 bits
        if (code <= 279) w.write(reverseBits(code - 256, 7), 7);
        else w.write(reverseBits(0xc0 + (code - 280), 8), 8);
        if (LEN_EXTRA[lc]) w.write(l - LEN_BASE[lc], LEN_EXTRA[lc]);
        const dc = DIST_CODE[dists[i]];
        w.write(reverseBits(dc, 5), 5);
        if (DIST_EXTRA[dc]) w.write(dists[i] - DIST_BASE[dc], DIST_EXTRA[dc]);
      }
    }
    w.write(0, 7); // end of block (256 -> 7 bits 0000000)
    return;
  }
  // dynamic
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let i = start; i < end; i++) {
    const op = ops[i];
    if (op >= 0) litFreq[op]++;
    else { litFreq[257 + LEN_CODE[-op]]++; distFreq[DIST_CODE[dists[i]]]++; }
  }
  litFreq[256]++;
  let nLit = 286;
  while (nLit > 257 && litFreq[nLit - 1] === 0) nLit--;
  let nDist = 30;
  while (nDist > 1 && distFreq[nDist - 1] === 0) nDist--;
  const litLen = buildLengths(litFreq, 15);
  const distLen = buildLengths(distFreq, 15);
  const all = [];
  for (let i = 0; i < nLit; i++) all.push(litLen[i]);
  for (let i = 0; i < nDist; i++) all.push(distLen[i]);
  const seq = rleLengths(all);
  const clFreq = new Uint32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  let nCl = 19;
  while (nCl > 4 && clLen[CL_ORDER[nCl - 1]] === 0) nCl--;
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  const clCode = canonicalCodes(clLen);
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2); // BTYPE=10
  w.write(nLit - 257, 5);
  w.write(nDist - 1, 5);
  w.write(nCl - 4, 4);
  for (let k = 0; k < nCl; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (const [s, extra, ebits] of seq) {
    w.write(clCode[s], clLen[s]);
    if (ebits) w.write(extra, ebits);
  }
  for (let i = start; i < end; i++) {
    const op = ops[i];
    if (op >= 0) {
      w.write(litCode[op], litLen[op]);
    } else {
      const l = -op;
      const lc = LEN_CODE[l];
      const code = 257 + lc;
      w.write(litCode[code], litLen[code]);
      if (LEN_EXTRA[lc]) w.write(l - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE[dists[i]];
      w.write(distCode[dc], distLen[dc]);
      if (DIST_EXTRA[dc]) w.write(dists[i] - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.write(litCode[256], litLen[256]);
}

// Estimate bit cost of a block (dynamic vs fixed) without writing.
function blockCost(ops, dists, start, end, dynamic) {
  let bits = 3;
  if (!dynamic) {
    for (let i = start; i < end; i++) {
      const op = ops[i];
      if (op >= 0) bits += op < 144 ? 8 : 9;
      else {
        const l = -op, lc = LEN_CODE[l];
        bits += (257 + lc) <= 279 ? 7 : 8;
        bits += LEN_EXTRA[lc];
        const dc = DIST_CODE[dists[i]];
        bits += 5 + DIST_EXTRA[dc];
      }
    }
    return bits + 7;
  }
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let i = start; i < end; i++) {
    const op = ops[i];
    if (op >= 0) litFreq[op]++;
    else { litFreq[257 + LEN_CODE[-op]]++; distFreq[DIST_CODE[dists[i]]]++; }
  }
  litFreq[256]++;
  let nLit = 286;
  while (nLit > 257 && litFreq[nLit - 1] === 0) nLit--;
  let nDist = 30;
  while (nDist > 1 && distFreq[nDist - 1] === 0) nDist--;
  const litLen = buildLengths(litFreq, 15);
  const distLen = buildLengths(distFreq, 15);
  const all = [];
  for (let i = 0; i < nLit; i++) all.push(litLen[i]);
  for (let i = 0; i < nDist; i++) all.push(distLen[i]);
  const seq = rleLengths(all);
  const clFreq = new Uint32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  let nCl = 19;
  while (nCl > 4 && clLen[CL_ORDER[nCl - 1]] === 0) nCl--;
  bits += 5 + 5 + 4 + nCl * 3;
  for (const [s, , ebits] of seq) bits += clLen[s] + ebits;
  for (let i = start; i < end; i++) {
    const op = ops[i];
    if (op >= 0) bits += litLen[op];
    else {
      const l = -op, lc = LEN_CODE[l];
      bits += litLen[257 + lc] + LEN_EXTRA[lc];
      const dc = DIST_CODE[dists[i]];
      bits += distLen[dc] + DIST_EXTRA[dc];
    }
  }
  bits += litLen[256];
  return bits;
}

function deflateCustom(data, blockBytes = +(process.env.BLOCK_BYTES || 131072)) {
  const { ops, dists } = tokenize(data);
  const n = ops.length;
  // block boundaries by input position: recompute token input offsets
  // (approximate: walk tokens accumulating lengths)
  const bounds = [0];
  {
    let pos = 0;
    for (let i = 0; i < n; i++) {
      const adv = ops[i] >= 0 ? 1 : -ops[i];
      pos += adv;
      if (pos >= blockBytes * bounds.length && i + 1 < n) bounds.push(i + 1);
    }
  }
  bounds.push(n);
  const cap = data.length + 1024 + n; // generous
  const w = new BitWriter(cap);
  for (let b = 0; b + 1 < bounds.length; b++) {
    const s = bounds[b], e = bounds[b + 1];
    const last = b + 2 === bounds.length;
    const dyn = blockCost(ops, dists, s, e, true);
    const fix = blockCost(ops, dists, s, e, false);
    encodeBlock(w, ops, dists, s, e, last, dyn <= fix);
  }
  w.align();
  const body = w.bytes();
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 255;
  out[out.length - 3] = (ad >>> 16) & 255;
  out[out.length - 2] = (ad >>> 8) & 255;
  out[out.length - 1] = ad & 255;
  return out;
}


// ---------------- DP-lite optimal parse (own design) ----------------
// Cost model from a token stream's Huffman lengths, then a backward DP
// over {literal, longest-match} options; matches come from a hash-chain
// search at every position (capped chain, early exit on a "nice" length).
function costsFromTokens(ops, dists) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op >= 0) litFreq[op]++;
    else { litFreq[257 + LEN_CODE[-op]]++; distFreq[DIST_CODE[dists[i]]]++; }
  }
  litFreq[256]++;
  const litLen = buildLengths(litFreq, 15);
  const distLen = buildLengths(distFreq, 15);
  // Symbols the model never saw are NOT free: price them at 15 bits, else
  // the DP invents literals/matches the final tables would charge for.
  const litCost = new Int32Array(286);
  for (let i = 0; i < 286; i++) litCost[i] = litLen[i] || 15;
  const lenCost = new Int32Array(259);
  for (let l = 3; l <= 258; l++) {
    const lc = LEN_CODE[l];
    lenCost[l] = (litLen[257 + lc] || 15) + LEN_EXTRA[lc];
  }
  const distCost = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const dc = DIST_CODE[d];
    distCost[d] = (distLen[dc] || 15) + DIST_EXTRA[dc];
  }
  return { litCost, lenCost, distCost };
}

const FMAX = 8;
function findMatches(data, chainCap, niceLen) {
  const n = data.length;
  const lens = new Uint16Array(n);
  const dists = new Int32Array(n);
  const fLen = new Uint16Array(n * FMAX);
  const fDist = new Int32Array(n * FMAX);
  const fCnt = new Uint8Array(n);
  const HSIZE = 1 << 18;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(n);
  for (let pos = 0; pos < n; pos++) {
    const h = (Math.imul(((data[pos] << 16) ^ (data[pos + 1] << 8) ^ data[pos + 2]), 2654435761) >>> 14) & 0x3ffff;
    prev[pos] = head[h];
    head[h] = pos;
    if (pos + 2 >= n) continue;
    const limit = pos > 32768 ? pos - 32768 : 0;
    const maxLen = Math.min(258, n - pos);
    let bestLen = 0, bestDist = 0;
    let cand = prev[pos];
    let steps = 0;
    while (cand >= limit && steps < chainCap) {
      if (bestLen < maxLen && data[cand + bestLen] === data[pos + bestLen]) {
        let len = 0;
        const lim4 = maxLen - 3;
        while (len < lim4) {
          const a = (data[cand + len] << 24) | (data[cand + len + 1] << 16) | (data[cand + len + 2] << 8) | data[cand + len + 3];
          const b = (data[pos + len] << 24) | (data[pos + len + 1] << 16) | (data[pos + len + 2] << 8) | data[pos + len + 3];
          if (a !== b) break;
          len += 4;
        }
        while (len < maxLen && data[cand + len] === data[pos + len]) len++;
        if (len > bestLen) {
          bestLen = len; bestDist = pos - cand;
          const c = fCnt[pos];
          if (c < FMAX) {
            fLen[pos * FMAX + c] = len;
            fDist[pos * FMAX + c] = pos - cand;
            fCnt[pos] = c + 1;
          }
          if (len >= niceLen || len >= maxLen) break;
        }
      }
      cand = prev[cand];
      steps++;
    }
    lens[pos] = bestLen;
    dists[pos] = bestDist;
  }
  return { lens, dists, fLen, fDist, fCnt };
}

function dpParse(data, fronts, costs, bstart, bend) {
  const { litCost, lenCost, distCost } = costs;
  const { fLen, fDist, fCnt } = fronts;
  const cost = new Int32Array(bend - bstart + 1);
  const choice = new Uint16Array(bend - bstart);
  const choiceD = new Int32Array(bend - bstart);
  for (let i = bend - 1; i >= bstart; i--) {
    const j = i - bstart;
    let best = litCost[data[i]] + cost[j + 1];
    let ch = 0, chD = 0;
    const cnt = fCnt[i];
    for (let k = 0; k < cnt; k++) {
      const L0 = fLen[i * FMAX + k];
      if (L0 < 3) continue;
      const L = Math.min(L0, bend - i);
      if (L < 3) continue;
      const d = fDist[i * FMAX + k];
      const c = lenCost[L] + distCost[d] + cost[j + L];
      if (c < best) { best = c; ch = L; chD = d; }
    }
    cost[j] = best;
    choice[j] = ch;
    choiceD[j] = chD;
  }
  // emit tokens
  const ops = [];
  const ds = [];
  let i = bstart;
  while (i < bend) {
    const ch = choice[i - bstart];
    if (ch === 0) { ops.push(data[i]); ds.push(0); i++; }
    else { ops.push(-ch); ds.push(choiceD[i - bstart]); i += ch; }
  }
  return { ops: Int32Array.from(ops), dists: Int32Array.from(ds) };
}

function encodeTokens(ops, dists, data, blockBytes) {
  const n = ops.length;
  const bounds = [0];
  {
    let pos = 0;
    for (let i = 0; i < n; i++) {
      const adv = ops[i] >= 0 ? 1 : -ops[i];
      pos += adv;
      if (pos >= blockBytes * bounds.length && i + 1 < n) bounds.push(i + 1);
    }
  }
  bounds.push(n);
  const cap = data.length + 1024 + n;
  const w = new BitWriter(cap);
  for (let b = 0; b + 1 < bounds.length; b++) {
    const s = bounds[b], e = bounds[b + 1];
    const last = b + 2 === bounds.length;
    const dyn = blockCost(ops, dists, s, e, true);
    const fix = blockCost(ops, dists, s, e, false);
    encodeBlock(w, ops, dists, s, e, last, dyn <= fix);
  }
  w.align();
  const body = w.bytes();
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 255;
  out[out.length - 3] = (ad >>> 16) & 255;
  out[out.length - 2] = (ad >>> 8) & 255;
  out[out.length - 1] = ad & 255;
  return out;
}

function deflateDP(data, blockBytes) {
  const chainCap = 512;
  const niceLen = 128;
  const iters = 3;
  const fronts = findMatches(data, chainCap, niceLen);
  const { ops, dists } = tokenizeFast(data, fronts);
  let costs = costsFromTokens(ops, dists);
  let tok = null;
  for (let it = 0; it < iters; it++) {
    // DP per block segment
    const allOps = [];
    const allDs = [];
    const n = data.length;
    for (let bs = 0; bs < n; bs += blockBytes) {
      const be = Math.min(n, bs + blockBytes);
      const t = dpParse(data, fronts, costs, bs, be);
      for (let i = 0; i < t.ops.length; i++) { allOps.push(t.ops[i]); allDs.push(t.dists[i]); }
    }
    tok = { ops: Int32Array.from(allOps), dists: Int32Array.from(allDs) };
    if (it + 1 < iters) costs = costsFromTokens(tok.ops, tok.dists);
  }
  return encodeTokens(tok.ops, tok.dists, data, blockBytes);
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const best = screen(image.rgba, image.w, image.h);
  const z9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  const mine = deflateDP(best.data, 262144);
  const zlib = mine.length <= z9.length ? mine : z9;
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.w, image.h, best.form, zlib));
}
