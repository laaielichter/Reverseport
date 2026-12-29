// Block decoders for the texture formats of modern games: BC7 and BC6H (desktop and consoles) and ASTC (mobile), written
// from the public format descriptions (Khronos Data Format Specification; Microsoft's BC6H and BC7 pages).
// Each decoder writes one block, row by row, into `out`: bytes for ordinary colours, floats for HDR.

const HALF = new DataView(new ArrayBuffer(4));
/** 16-bit float → number. */
export function half(h) {
  const e = h >> 10 & 31, m = h & 1023, s = h & 0x8000 ? -1 : 1;
  if (e === 31) return m ? NaN : s * Infinity;
  if (!e) return s * m * 2 ** -24;
  HALF.setUint32(0, (h & 0x8000) << 16 | (e + 112) << 23 | m << 13); return HALF.getFloat32(0);
}
const byte = f => (f >= 1 ? 255 : f > 0 ? Math.floor(f * 255 + 0.5) : 0);

// ------------------------------------------------------------------------------------------------ BC6H and BC7
const PART2 = [0xcccc, 0x8888, 0xeeee, 0xecc8, 0xc880, 0xfeec, 0xfec8, 0xec80, 0xc800, 0xffec, 0xfe80, 0xe800, 0xffe8, 0xff00, 0xfff0, 0xf000, 0xf710, 0x008e, 0x7100, 0x08ce, 0x008c, 0x7310, 0x3100, 0x8cce, 0x088c, 0x3110, 0x6666, 0x366c, 0x17e8, 0x0ff0, 0x718e, 0x399c,
  0xaaaa, 0xf0f0, 0x5a5a, 0x33cc, 0x3c3c, 0x55aa, 0x9696, 0xa55a, 0x73ce, 0x13c8, 0x324c, 0x3bdc, 0x6996, 0xc33c, 0x9966, 0x0660, 0x0272, 0x04e4, 0x4e40, 0x2720, 0xc936, 0x936c, 0x39c6, 0x639c, 0x9336, 0x9cc6, 0x817e, 0xe718, 0xccf0, 0x0fcc, 0x7744, 0xee22];
const PART3 = [0xaa685050, 0x6a5a5040, 0x5a5a4200, 0x5450a0a8, 0xa5a50000, 0xa0a05050, 0x5555a0a0, 0x5a5a5050, 0xaa550000, 0xaa555500, 0xaaaa5500, 0x90909090, 0x94949494, 0xa4a4a4a4, 0xa9a59450, 0x2a0a4250, 0xa5945040, 0x0a425054, 0xa5a5a500, 0x55a0a0a0, 0xa8a85454, 0x6a6a4040, 0xa4a45000, 0x1a1a0500, 0x0050a4a4, 0xaaa59090, 0x14696914, 0x69691400, 0xa08585a0, 0xaa821414, 0x50a4a450, 0x6a5a0200,
  0xa9a58000, 0x5090a0a8, 0xa8a09050, 0x24242424, 0x00aa5500, 0x24924924, 0x24499224, 0x50a50a50, 0x500aa550, 0xaaaa4444, 0x66660000, 0xa5a0a5a0, 0x50a050a0, 0x69286928, 0x44aaaa44, 0x66666600, 0xaa444444, 0x54a854a8, 0x95809580, 0x96969600, 0xa85454a8, 0x80959580, 0xaa141414, 0x96960000, 0xaaaa1414, 0xa05050a0, 0xa0a5a5a0, 0x96000000, 0x40804080, 0xa9a8a9a8, 0xaaaaaa44, 0x2a4a5254];
const ANCHOR2 = [15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 2, 8, 2, 2, 8, 8, 15, 2, 8, 2, 2, 8, 8, 2, 2, 15, 15, 6, 8, 2, 8, 15, 15, 2, 8, 2, 2, 2, 15, 15, 6, 6, 2, 6, 8, 15, 15, 2, 2, 15, 15, 15, 15, 15, 2, 2, 15];
const ANCHOR3A = [3, 3, 15, 15, 8, 3, 15, 15, 8, 8, 6, 6, 6, 5, 3, 3, 3, 3, 8, 15, 3, 3, 6, 10, 5, 8, 8, 6, 8, 5, 15, 15, 8, 15, 3, 5, 6, 10, 8, 15, 15, 3, 15, 5, 15, 15, 15, 15, 3, 15, 5, 5, 5, 8, 5, 10, 5, 10, 8, 13, 15, 12, 3, 3];
const ANCHOR3B = [15, 8, 8, 3, 15, 15, 3, 8, 15, 15, 15, 15, 15, 15, 15, 8, 15, 8, 15, 3, 15, 8, 15, 8, 3, 15, 6, 10, 15, 15, 10, 8, 15, 3, 15, 10, 10, 8, 9, 10, 6, 15, 8, 15, 3, 6, 6, 8, 15, 3, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 3, 15, 15, 8];
const WEIGHTS = { 2: [0, 21, 43, 64], 3: [0, 9, 18, 27, 37, 46, 55, 64], 4: [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64] };
// Per mode: subsets, partition bits, rotation bits, index selection bits, colour bits, alpha bits, one p-bit per endpoint, one per subset, index bits, second index bits.
const BC7 = [[3, 4, 0, 0, 4, 0, 1, 0, 3, 0], [2, 6, 0, 0, 6, 0, 0, 1, 3, 0], [3, 6, 0, 0, 5, 0, 0, 0, 2, 0], [2, 6, 0, 0, 7, 0, 1, 0, 2, 0], [1, 0, 2, 1, 5, 6, 0, 0, 2, 3], [1, 0, 2, 0, 7, 8, 0, 0, 2, 2], [1, 0, 0, 0, 7, 7, 1, 0, 4, 0], [2, 6, 0, 0, 5, 5, 1, 0, 2, 0]];

const words = new Uint32Array(5);
let cursor = 0;
const load = (d, o) => { for (let i = 0; i < 4; i++) words[i] = (d[o + 4 * i] | d[o + 4 * i + 1] << 8 | d[o + 4 * i + 2] << 16 | d[o + 4 * i + 3] << 24) >>> 0; };
/** n bits (at most 25) from bit `at` of the loaded block. */
function bitsAt(at, n) { if (n <= 0) return 0; const w = at >> 5, s = at & 31; let v = words[w] >>> s; if (s + n > 32 && w < 3) v |= words[w + 1] << 32 - s; return v & (1 << n) - 1; }
const take = n => { const v = bitsAt(cursor, n); cursor += n; return v; };
const ends = new Int32Array(24), index1 = new Uint8Array(16), index2 = new Uint8Array(16);

export function bc7(d, o, out) {
  load(d, o); cursor = 0;
  let mode = 0; while (mode < 8 && !take(1)) mode++;
  if (mode === 8) { out.fill(0, 0, 64); return; }
  const [subsets, partBits, rotBits, selBits, colour, alpha, pEnd, pSub, ib, ib2] = BC7[mode];
  const part = take(partBits), rot = take(rotBits), sel = take(selBits), n = subsets * 2, ch = alpha ? 4 : 3;
  for (let c = 0; c < ch; c++) for (let e = 0; e < n; e++) ends[e * 4 + c] = take(c < 3 ? colour : alpha);
  const p = pEnd ? 1 : pSub ? 1 : 0;
  if (p) { let last = 0; for (let e = 0; e < n; e++) { if (pEnd || !(e & 1)) last = take(1); for (let c = 0; c < ch; c++) ends[e * 4 + c] = ends[e * 4 + c] << 1 | last; } }
  for (let e = 0; e < n; e++) for (let c = 0; c < 4; c++) {
    if (c >= ch) { ends[e * 4 + c] = 255; continue; }
    const b = (c < 3 ? colour : alpha) + p, v = ends[e * 4 + c] << 8 - b; ends[e * 4 + c] = v | v >> b;
  }
  const subset = i => (subsets === 1 ? 0 : subsets === 2 ? PART2[part] >> i & 1 : PART3[part] >>> 2 * i & 3);
  for (let i = 0; i < 16; i++) { const anchor = i === 0 || subsets === 2 && i === ANCHOR2[part] || subsets === 3 && (i === ANCHOR3A[part] || i === ANCHOR3B[part]); index1[i] = take(anchor ? ib - 1 : ib); }
  if (ib2) for (let i = 0; i < 16; i++) index2[i] = take(i ? ib2 : ib2 - 1);
  const w1 = WEIGHTS[ib], w2 = WEIGHTS[ib2];
  for (let i = 0; i < 16; i++) {
    const a = subset(i) * 8, b = a + 4;
    let wc = w1[index1[i]], wa = wc; if (ib2) { wa = w2[index2[i]]; if (sel) { const t = wc; wc = wa; wa = t; } }
    for (let c = 0; c < 4; c++) { const w = c < 3 ? wc : wa; out[i * 4 + c] = ends[a + c] * (64 - w) + ends[b + c] * w + 32 >> 6; }
    if (rot) { const t = out[i * 4 + 3]; out[i * 4 + 3] = out[i * 4 + rot - 1]; out[i * 4 + rot - 1] = t; }
  }
}

// BC6H: where each bit of the end points is. "r0:9-0" reads bits 0…9, "r0:10-15" reads bit 15 first.
const BC6 = {
  0: ['g2:4 b2:4 b3:4 r0:9-0 g0:9-0 b0:9-0 r1:4-0 g3:4 g2:3-0 g1:4-0 b3:0 g3:3-0 b1:4-0 b3:1 b2:3-0 r2:4-0 b3:2 r3:4-0 b3:3', 10, [5, 5, 5]],
  1: ['g2:5 g3:4 g3:5 r0:6-0 b3:0 b3:1 b2:4 g0:6-0 b2:5 b3:2 g2:4 b0:6-0 b3:3 b3:5 b3:4 r1:5-0 g2:3-0 g1:5-0 g3:3-0 b1:5-0 b2:3-0 r2:5-0 r3:5-0', 7, [6, 6, 6]],
  2: ['r0:9-0 g0:9-0 b0:9-0 r1:4-0 r0:10 g2:3-0 g1:3-0 g0:10 b3:0 g3:3-0 b1:3-0 b0:10 b3:1 b2:3-0 r2:4-0 b3:2 r3:4-0 b3:3', 11, [5, 4, 4]],
  6: ['r0:9-0 g0:9-0 b0:9-0 r1:3-0 r0:10 g3:4 g2:3-0 g1:4-0 g0:10 g3:3-0 b1:3-0 b0:10 b3:1 b2:3-0 r2:3-0 b3:0 b3:2 r3:3-0 g2:4 b3:3', 11, [4, 5, 4]],
  10: ['r0:9-0 g0:9-0 b0:9-0 r1:3-0 r0:10 b2:4 g2:3-0 g1:3-0 g0:10 b3:0 g3:3-0 b1:4-0 b0:10 b2:3-0 r2:3-0 b3:1 b3:2 r3:3-0 b3:4 b3:3', 11, [4, 4, 5]],
  14: ['r0:8-0 b2:4 g0:8-0 g2:4 b0:8-0 b3:4 r1:4-0 g3:4 g2:3-0 g1:4-0 b3:0 g3:3-0 b1:4-0 b3:1 b2:3-0 r2:4-0 b3:2 r3:4-0 b3:3', 9, [5, 5, 5]],
  18: ['r0:7-0 g3:4 b2:4 g0:7-0 b3:2 g2:4 b0:7-0 b3:3 b3:4 r1:5-0 g2:3-0 g1:4-0 b3:0 g3:3-0 b1:4-0 b3:1 b2:3-0 r2:5-0 r3:5-0', 8, [6, 5, 5]],
  22: ['r0:7-0 b3:0 b2:4 g0:7-0 g2:5 g2:4 b0:7-0 g3:5 b3:4 r1:4-0 g3:4 g2:3-0 g1:5-0 g3:3-0 b1:4-0 b3:1 b2:3-0 r2:4-0 b3:2 r3:4-0 b3:3', 8, [5, 6, 5]],
  26: ['r0:7-0 b3:1 b2:4 g0:7-0 b2:5 g2:4 b0:7-0 b3:5 b3:4 r1:4-0 g3:4 g2:3-0 g1:4-0 b3:0 g3:3-0 b1:5-0 b2:3-0 r2:4-0 b3:2 r3:4-0 b3:3', 8, [5, 5, 6]],
  30: ['r0:5-0 g3:4 b3:0 b3:1 b2:4 g0:5-0 g2:5 b2:5 b3:2 g2:4 b0:5-0 g3:5 b3:3 b3:5 b3:4 r1:5-0 g2:3-0 g1:5-0 g3:3-0 b1:5-0 b2:3-0 r2:5-0 r3:5-0', 6, null],
  3: ['r0:9-0 g0:9-0 b0:9-0 r1:9-0 g1:9-0 b1:9-0', 10, null],
  7: ['r0:9-0 g0:9-0 b0:9-0 r1:8-0 r0:10 g1:8-0 g0:10 b1:8-0 b0:10', 11, [9, 9, 9]],
  11: ['r0:9-0 g0:9-0 b0:9-0 r1:7-0 r0:10-11 g1:7-0 g0:10-11 b1:7-0 b0:10-11', 12, [8, 8, 8]],
  15: ['r0:9-0 g0:9-0 b0:9-0 r1:3-0 r0:10-15 g1:3-0 g0:10-15 b1:3-0 b0:10-15', 16, [4, 4, 4]],
};
for (const m of Object.values(BC6)) m[0] = m[0].split(' ').map(t => { const [, c, e, a, b] = /^([rgb])(\d):(\d+)(?:-(\d+))?$/.exec(t), hi = Number(a), lo = Number(b ?? a); return [Number(e) * 4 + 'rgb'.indexOf(c), Math.min(hi, lo), Math.abs(hi - lo) + 1, lo > hi]; });
const signExtend = (v, n) => v << 32 - n >> 32 - n;

/** One BC6H block as 16 RGB pixels with alpha 1 (floats). */
export function bc6h(d, o, out, signed = false) {
  load(d, o); cursor = 0;
  let mode = take(2); if (mode > 1) mode |= take(3) << 2;
  const m = BC6[mode];
  if (!m) { for (let i = 0; i < 16; i++) { out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = 0; out[i * 4 + 3] = 1; } return; }
  const [layout, bits, delta] = m, two = mode < 2 || (mode & 3) === 2, n = two ? 4 : 2;
  ends.fill(0, 0, 16);
  for (const [slot, low, count, reversed] of layout) { if (reversed) for (let i = count - 1; i >= 0; i--) ends[slot] |= take(1) << low + i; else ends[slot] |= take(count) << low; }
  const part = two ? take(5) : 0;
  for (let c = 0; c < 3; c++) {
    if (signed) ends[c] = signExtend(ends[c], bits);
    for (let e = 1; e < n; e++) {
      if (delta) { ends[e * 4 + c] = ends[c] + signExtend(ends[e * 4 + c], delta[c]) & (1 << bits) - 1; }
      if (signed) ends[e * 4 + c] = signExtend(ends[e * 4 + c], bits);
    }
    for (let e = 0; e < n; e++) {
      let v = ends[e * 4 + c];
      if (!signed) { if (bits < 15 && v) v = v === (1 << bits) - 1 ? 0xffff : (v << 16) + 0x8000 >>> bits; } else if (bits < 16 && v) { const a = Math.abs(v), u = a >= (1 << bits - 1) - 1 ? 0x7fff : (a << 15) + 0x4000 >> bits - 1; v = v < 0 ? -u : u; }
      ends[e * 4 + c] = v;
    }
  }
  const ib = two ? 3 : 4, w = WEIGHTS[ib];
  for (let i = 0; i < 16; i++) {
    const at = w[take(i === 0 || two && i === ANCHOR2[part] ? ib - 1 : ib)], a = two ? (PART2[part] >> i & 1) * 8 : 0;
    for (let c = 0; c < 3; c++) {
      const v = ends[a + c] * (64 - at) + ends[a + 4 + c] * at + 32 >> 6;
      out[i * 4 + c] = signed ? half(v < 0 ? 0x8000 | -v * 31 >> 5 : v * 31 >> 5) : half(v * 31 >> 6);
    }
    out[i * 4 + 3] = 1;
  }
}

// ------------------------------------------------------------------------------------------------ ASTC
// Ranges of the integer sequence encoding: [values, bits, trits or quints].
const ISE = [[2, 1, 0], [3, 0, 3], [4, 2, 0], [5, 0, 5], [6, 1, 3], [8, 3, 0], [10, 1, 5], [12, 2, 3], [16, 4, 0], [20, 2, 5], [24, 3, 3], [32, 5, 0], [40, 3, 5], [48, 4, 3], [64, 6, 0], [80, 4, 5], [96, 5, 3], [128, 7, 0], [160, 5, 5], [192, 6, 3], [256, 8, 0]];
const iseBits = (n, [, b, k]) => n * b + (k === 3 ? Math.ceil(8 * n / 5) : k === 5 ? Math.ceil(7 * n / 3) : 0);
const TRITS = Array.from({ length: 256 }, (_, T) => {
  let c, t3, t4; if ((T >> 2 & 7) === 7) { c = T >> 5 << 2 | T & 3; t3 = t4 = 2; } else { c = T & 31; if ((T >> 5 & 3) === 3) { t4 = 2; t3 = T >> 7; } else { t4 = T >> 7; t3 = T >> 5 & 3; } }
  if ((c & 3) === 3) return [c >> 3 << 1 & 2 | c >> 2 & ~(c >> 3) & 1, c >> 4, 2, t3, t4];
  if ((c >> 2 & 3) === 3) return [c & 3, 2, 2, t3, t4];
  return [c & 2 | c & ~(c >> 1) & 1, c >> 2 & 3, c >> 4, t3, t4];
});
const QUINTS = Array.from({ length: 128 }, (_, Q) => {
  if ((Q >> 1 & 3) === 3 && !(Q >> 5 & 3)) { const z = Q & 1; return [4, 4, z << 2 | (Q >> 4 & ~z & 1) << 1 | Q >> 3 & ~z & 1]; }
  let c, q2; if ((Q >> 1 & 3) === 3) { q2 = 4; c = (Q >> 3 & 3) << 3 | (~(Q >> 5) & 3) << 1 | Q & 1; } else { q2 = Q >> 5; c = Q & 31; }
  return (c & 7) === 5 ? [c >> 3, 4, q2] : [c & 7, c >> 3, q2];
});
/** Stretches b bits to n by repeating them. */
const repeat = (v, b, n) => { let r = 0; for (let at = n - b; at > -b; at -= b) r |= at >= 0 ? v << at : v >> -at; return r; };
const pattern = (text, v) => { let r = 0; for (const ch of text) r = r << 1 | (ch === '0' ? 0 : v >> ch.charCodeAt(0) - 97 & 1); return r; };
const COLOUR = { '3,1': [204, '0'], '3,2': [93, 'b000b0bb0'], '3,3': [44, 'cb000cbcb'], '3,4': [22, 'dcb000dcb'], '3,5': [11, 'edcb000ed'], '3,6': [5, 'fedcb000f'], '5,1': [113, '0'], '5,2': [54, 'b0000bb00'], '5,3': [26, 'cb0000cbc'], '5,4': [13, 'dcb0000dc'], '5,5': [6, 'edcb0000e'] };
const WEIGHT = { '3,1': [50, '0'], '3,2': [23, 'b000b0b'], '3,3': [11, 'cb000cb'], '5,1': [28, '0'], '5,2': [13, 'b0000b0'] };
/** Stored value (kind value × 2^bits + bits) → colour 0…255 or weight 0…64, per range. */
const COLOURS = ISE.map(([n, b, k]) => Uint8Array.from({ length: n }, (_, v) => {
  if (!k) return repeat(v, b, 8);
  if (!b) return 0; // colours never use these
  const [c, text] = COLOUR[`${k},${b}`], low = v & (1 << b) - 1, a = low & 1 ? 511 : 0, t = (v >> b) * c + pattern(text, low) ^ a;
  return a & 128 | t >> 2;
}));
const WEIGHTS64 = ISE.slice(0, 12).map(([n, b, k]) => Uint8Array.from({ length: n }, (_, v) => {
  let w; if (!k) w = repeat(v, b, 6); else if (!b) w = n === 3 ? [0, 32, 63][v] : [0, 16, 32, 47, 63][v]; else { const [c, text] = WEIGHT[`${k},${b}`], low = v & (1 << b) - 1, a = low & 1 ? 127 : 0, t = (v >> b) * c + pattern(text, low) ^ a; w = a & 32 | t >> 2; }
  return w > 32 ? w + 1 : w;
}));

/** n values of a range from bit `at`; bits past `at + iseBits` read as zero. */
function sequence(at, n, range, table, out) {
  const [, b, k] = ISE[range], stop = at + iseBits(n, ISE[range]), get = c => { const v = at >= stop ? 0 : bitsAt(at, Math.min(c, stop - at)); at += c; return v; };
  if (!k) { for (let i = 0; i < n; i++) out[i] = table[get(b)]; return; }
  const m = seq, size = k === 3 ? 5 : 3, shape = k === 3 ? SHAPE3 : SHAPE5;
  for (let i = 0; i < n; i += size) {
    let packed = 0, s = 0; for (let j = 0; j < size; j++) { m[j] = get(b); packed |= get(shape[j]) << s; s += shape[j]; }
    const t = (k === 3 ? TRITS : QUINTS)[packed]; for (let j = 0; j < size && i + j < n; j++) out[i + j] = table[t[j] << b | m[j]];
  }
}
const SHAPE3 = [2, 2, 1, 2, 1], SHAPE5 = [3, 2, 2], seq = new Uint8Array(5);

/** The partition of a pixel, by the hash of the specification. */
function partition(seed, x, y, count, small) {
  if (small) { x <<= 1; y <<= 1; }
  seed += (count - 1) * 1024;
  let r = seed; r ^= r >>> 15; r = Math.imul(r, 0xeede0891); r ^= r >>> 5; r = r + (r << 16) | 0; r ^= r >>> 7; r ^= r >>> 3; r ^= r << 6; r ^= r >>> 17;
  const s = i => { const v = r >>> i & 15; return v * v; };
  const a = seed & 2 ? 4 : 5, b = count === 3 ? 6 : 5, sh1 = seed & 1 ? a : b, sh2 = seed & 1 ? b : a;
  const p0 = (s(0) >> sh1) * x + (s(4) >> sh2) * y + (r >>> 14) & 63, p1 = (s(8) >> sh1) * x + (s(12) >> sh2) * y + (r >>> 10) & 63;
  const p2 = count < 3 ? 0 : (s(16) >> sh1) * x + (s(20) >> sh2) * y + (r >>> 6) & 63, p3 = count < 4 ? 0 : (s(24) >> sh1) * x + (s(28) >> sh2) * y + (r >>> 2) & 63;
  return p0 >= p1 && p0 >= p2 && p0 >= p3 ? 0 : p1 >= p2 && p1 >= p3 ? 1 : p2 >= p3 ? 2 : 3;
}

const cap = (v, m = 255) => (v < 0 ? 0 : v > m ? m : v);
const v = new Uint8Array(18 + 8), e0 = new Int32Array(4), e1 = new Int32Array(4);
const set = (e, r, g, b, a) => { e[0] = r; e[1] = g; e[2] = b; e[3] = a; }, contract = (e, r, g, b, a) => set(e, r + b >> 1, g + b >> 1, b, a);
const lift = i => v[i] >> 1 | v[i + 1] & 128, step = i => { const a = v[i + 1] >> 1 & 63; return a & 32 ? a - 64 : a; };
/** End points of one partition into e0 and e1. Returns 0 for ordinary colours, 1 for HDR, 2 for HDR with ordinary alpha. */
function endpoints(mode, p) {
  const a = i => v[p + i];
  switch (mode) {
    case 0: set(e0, a(0), a(0), a(0), 255); set(e1, a(1), a(1), a(1), 255); return 0;
    case 1: { const l = a(0) >> 2 | a(1) & 192, h = Math.min(l + (a(1) & 63), 255); set(e0, l, l, l, 255); set(e1, h, h, h, 255); return 0; }
    case 4: set(e0, a(0), a(0), a(0), a(2)); set(e1, a(1), a(1), a(1), a(3)); return 0;
    case 5: { const l = lift(p), h = cap(l + step(p)), m = lift(p + 2); set(e0, l, l, l, m); set(e1, h, h, h, cap(m + step(p + 2))); return 0; }
    case 6: case 10: { const s = a(3), x = mode === 10; set(e0, a(0) * s >> 8, a(1) * s >> 8, a(2) * s >> 8, x ? a(4) : 255); set(e1, a(0), a(1), a(2), x ? a(5) : 255); return 0; }
    case 8: case 12: {
      const x = mode === 12, l = x ? a(6) : 255, h = x ? a(7) : 255;
      if (a(1) + a(3) + a(5) >= a(0) + a(2) + a(4)) { set(e0, a(0), a(2), a(4), l); set(e1, a(1), a(3), a(5), h); } else { contract(e0, a(1), a(3), a(5), h); contract(e1, a(0), a(2), a(4), l); }
      return 0;
    }
    case 9: case 13: {
      const x = mode === 13, r = lift(p), g = lift(p + 2), b = lift(p + 4), l = x ? lift(p + 6) : 255, dr = step(p), dg = step(p + 2), db = step(p + 4), h = x ? l + step(p + 6) : 255;
      if (dr + dg + db >= 0) { set(e0, r, g, b, l); set(e1, r + dr, g + dg, b + db, h); } else { contract(e0, r + dr, g + dg, b + db, h); contract(e1, r, g, b, l); }
      for (let i = 0; i < 4; i++) { e0[i] = cap(e0[i]); e1[i] = cap(e1[i]); }
      return 0;
    }
    case 2: { const up = a(1) >= a(0), l = up ? a(0) << 4 : (a(1) << 4) + 8, h = up ? a(1) << 4 : (a(0) << 4) - 8; set(e0, l, l, l, 0x780); set(e1, h, h, h, 0x780); return 1; }
    case 3: { const x = a(0) & 128, l = x ? (a(1) & 224) << 4 | (a(0) & 127) << 2 : (a(1) & 240) << 4 | (a(0) & 127) << 1, h = Math.min(l + (x ? (a(1) & 31) << 2 : (a(1) & 15) << 1), 0xfff); set(e0, l, l, l, 0x780); set(e1, h, h, h, 0x780); return 1; }
    case 7: {
      const k = a(0) >> 6 | a(1) >> 7 << 2 | a(2) >> 7 << 3; let major, m; if ((k & 12) !== 12) { major = k >> 2; m = k & 3; } else if (k !== 15) { major = k & 3; m = 4; } else { major = 0; m = 5; }
      let r = a(0) & 63, g = a(1) & 31, b = a(2) & 31, s = a(3) & 31; const o = 1 << m, x0 = a(1) >> 6 & 1, x1 = a(1) >> 5 & 1, x2 = a(2) >> 6 & 1, x3 = a(2) >> 5 & 1, x4 = a(3) >> 7, x5 = a(3) >> 6 & 1, x6 = a(3) >> 5 & 1;
      if (o & 0x30) { g |= x0 << 6; b |= x2 << 6; } if (o & 0x3a) { g |= x1 << 5; b |= x3 << 5; }
      if (o & 0x3d) s |= x6 << 5; if (o & 0x2d) s |= x5 << 6; if (o & 0x04) s |= x4 << 7;
      if (o & 0x3b) r |= x4 << 6; if (o & 0x04) r |= x3 << 6; if (o & 0x10) r |= x5 << 7; if (o & 0x0f) r |= x2 << 7; if (o & 0x05) r |= x1 << 8 | x0 << 9; if (o & 0x0a) r |= x0 << 8; if (o & 0x02) r |= x6 << 9 | x5 << 10; if (o & 0x01) r |= x3 << 10;
      const sh = [1, 1, 2, 3, 4, 5][m]; r <<= sh; g <<= sh; b <<= sh; s <<= sh;
      if (m !== 5) { g = r - g; b = r - b; }
      if (major === 1) [r, g] = [g, r]; else if (major === 2) [r, b] = [b, r];
      set(e0, cap(r - s, 0xfff), cap(g - s, 0xfff), cap(b - s, 0xfff), 0x780); set(e1, cap(r, 0xfff), cap(g, 0xfff), cap(b, 0xfff), 0x780); return 1;
    }
    default: { // 11, 14, 15
      const major = a(4) >> 7 | a(5) >> 7 << 1;
      if (major === 3) { set(e0, a(0) << 4, a(2) << 4, (a(4) & 127) << 5, 0x780); set(e1, a(1) << 4, a(3) << 4, (a(5) & 127) << 5, 0x780); } else {
        const m = a(1) >> 7 | a(2) >> 7 << 1 | a(3) >> 7 << 2, o = 1 << m, x0 = a(2) >> 6 & 1, x1 = a(3) >> 6 & 1, x2 = a(4) >> 6 & 1, x3 = a(5) >> 6 & 1, x4 = a(4) >> 5 & 1, x5 = a(5) >> 5 & 1;
        const db = [7, 6, 7, 6, 5, 6, 5, 6][m], sh = m >> 1 ^ 3; let A = a(0) | (a(1) & 64) << 2, b0 = a(2) & 63, b1 = a(3) & 63, c = a(1) & 63, d0 = signExtend(a(4) & 127, db), d1 = signExtend(a(5) & 127, db);
        if (o & 0xa4) A |= x0 << 9; if (o & 0x08) A |= x2 << 9; if (o & 0x50) A |= x4 << 9 | x5 << 10; if (o & 0xa0) A |= x1 << 10; if (o & 0xc0) A |= x2 << 11;
        if (o & 0x04) c |= x1 << 6; if (o & 0xe8) c |= x3 << 6; if (o & 0x20) c |= x2 << 7;
        if (o & 0x5b) { b0 |= x0 << 6; b1 |= x1 << 6; } if (o & 0x12) { b0 |= x2 << 7; b1 |= x3 << 7; }
        A <<= sh; b0 <<= sh; b1 <<= sh; c <<= sh; d0 *= 1 << sh; d1 *= 1 << sh;
        const hi = [A, A - b0, A - b1].map(x => cap(x, 0xfff)), lo = [A - c, A - b0 - c - d0, A - b1 - c - d1].map(x => cap(x, 0xfff));
        if (major) for (const t of [hi, lo]) [t[0], t[major]] = [t[major], t[0]];
        set(e0, ...lo, 0x780); set(e1, ...hi, 0x780);
      }
      if (mode === 14) { e0[3] = a(6); e1[3] = a(7); return 2; }
      if (mode === 15) {
        const m = a(6) >> 7 | a(7) >> 7 << 1; let l = a(6) & 127, h = a(7) & 127;
        if (m === 3) { l <<= 5; h <<= 5; } else { l |= h << m + 1 & 0x780; h &= 63 >> m; h = (h ^ 32 >> m) - (32 >> m); l <<= 4 - m; h = cap(h * (1 << 4 - m) + l, 0xfff); }
        e0[3] = l; e1[3] = h;
      }
      return 1;
    }
  }
}
/** Logarithmic 16-bit value of HDR interpolation → number. */
const fromLog = c => { const m = c & 2047, t = m < 512 ? 3 * m : m < 1536 ? 4 * m - 512 : 5 * m - 2048; return half(Math.min(c >> 11 << 10 | t >> 3, 0x7bff)); };

const store = new Uint8Array(144), plane1 = new Uint8Array(144), plane2 = new Uint8Array(144), points = new Int32Array(32), kinds = new Uint8Array(4), cems = new Uint8Array(4);
const flip = Uint8Array.from({ length: 256 }, (_, n) => { let r = 0; for (let i = 0; i < 8; i++) r |= (n >> i & 1) << 7 - i; return r; }), back = new Uint8Array(16);
/** The weight grid stretched over the block. */
function spread(gw, gh, bw, bh, offset, stride, out) {
  const ds = Math.floor((1024 + (bw >> 1)) / (bw - 1)), dt = Math.floor((1024 + (bh >> 1)) / (bh - 1)), at = i => store[i * stride + offset] ?? 0, n = gw * gh;
  for (let y = 0, i = 0; y < bh; y++) for (let x = 0; x < bw; x++, i++) {
    const gs = ds * x * (gw - 1) + 32 >> 6, gt = dt * y * (gh - 1) + 32 >> 6, fs = gs & 15, ft = gt & 15, p = (gs >> 4) + (gt >> 4) * gw, w11 = fs * ft + 8 >> 4;
    const w = (q, f) => (f && q < n ? at(q) * f : 0);
    out[i] = w(p, 16 - fs - ft + w11) + w(p + 1, fs - w11) + w(p + gw, ft - w11) + w(p + gw + 1, w11) + 8 >> 4;
  }
}

/** One ASTC block of bw × bh pixels. hdr: write floats; otherwise bytes, with HDR colours clipped to 0…1. False for a block that is not valid (written as magenta). */
export function astc(d, o, bw, bh, out, hdr = false) {
  const count = bw * bh, one = hdr ? 1 : 255, bad = () => { for (let i = 0; i < count; i++) { out[i * 4] = out[i * 4 + 2] = out[i * 4 + 3] = one; out[i * 4 + 1] = 0; } return false; };
  load(d, o);
  const mode = bitsAt(0, 11);
  if ((mode & 511) === 508) { // one colour for the whole block
    if (bitsAt(10, 2) !== 3) return bad();
    const s0 = bitsAt(12, 13), s1 = bitsAt(25, 13), t0 = bitsAt(38, 13), t1 = bitsAt(51, 13);
    if (!(s0 === 8191 && s1 === 8191 && t0 === 8191 && t1 === 8191) && (s0 >= s1 || t0 >= t1)) return bad();
    for (let c = 0; c < 4; c++) { const x = bitsAt(64 + 16 * c, 16), f = mode & 512 ? half(x) : x / 65535, z = hdr ? f : byte(f); for (let i = 0; i < count; i++) out[i * 4 + c] = z; }
    return true;
  }
  let r, gw, gh, dual = mode >> 10 & 1, high = mode >> 9 & 1; const A = mode >> 5 & 3;
  if (mode & 3) {
    r = mode >> 4 & 1 | (mode & 3) << 1; const B = mode >> 7 & 3;
    switch (mode >> 2 & 3) { case 0: gw = B + 4; gh = A + 2; break; case 1: gw = B + 8; gh = A + 2; break; case 2: gw = A + 2; gh = B + 8; break; default: if (mode & 256) { gw = (B & 1) + 2; gh = A + 2; } else { gw = A + 2; gh = (B & 1) + 6; } }
  } else {
    r = mode >> 4 & 1 | (mode >> 2 & 3) << 1; if (r < 2) return bad();
    switch (mode >> 7 & 3) { case 0: gw = 12; gh = A + 2; break; case 1: gw = A + 2; gh = 12; break; case 2: gw = A + 6; gh = (mode >> 9 & 3) + 6; dual = high = 0; break; default: if (A > 1) return bad(); gw = A ? 10 : 6; gh = A ? 6 : 10; }
  }
  const range = r - 2 + 6 * high, weights = gw * gh * (dual + 1), parts = bitsAt(11, 2) + 1;
  if (gw > bw || gh > bh || weights > 64 || dual && parts === 4) return bad();
  const wbits = iseBits(weights, ISE[range]);
  if (wbits < 24 || wbits > 96) return bad();
  let start = 17, below = 128 - wbits, seed = 0;
  if (parts === 1) cems[0] = bitsAt(13, 4); else {
    seed = bitsAt(13, 10); start = 29;
    const same = bitsAt(23, 2);
    if (!same) cems.fill(bitsAt(25, 4)); else { const extra = 3 * parts - 4; below -= extra; const all = bitsAt(25, 4) | bitsAt(below, extra) << 4; for (let i = 0; i < parts; i++) cems[i] = same - 1 + (all >> i & 1) << 2 | all >> parts + 2 * i & 3; }
  }
  if (dual) below -= 2;
  const second = dual ? bitsAt(below, 2) : -1;
  let values = 0; for (let i = 0; i < parts; i++) values += (cems[i] >> 2) + 1 << 1;
  if (values > 18) return bad();
  const room = below - start; let q = 20; while (q > 3 && iseBits(values, ISE[q]) > room) q--;
  if (q < 4) return bad();
  sequence(start, values, q, COLOURS[q], v);
  for (let i = 0, p = 0; i < parts; i++) { kinds[i] = endpoints(cems[i], p); for (let c = 0; c < 4; c++) { points[i * 8 + c] = e0[c]; points[i * 8 + 4 + c] = e1[c]; } p += (cems[i] >> 2) + 1 << 1; }
  // Weights are stored from the end of the block, with their bits the other way round.
  for (let i = 0; i < 16; i++) back[i] = flip[d[o + 15 - i]];
  load(back, 0); sequence(0, weights, range, WEIGHTS64[range], store);
  spread(gw, gh, bw, bh, 0, dual + 1, plane1); if (dual) spread(gw, gh, bw, bh, 1, 2, plane2);
  for (let i = 0; i < count; i++) {
    const part = parts === 1 ? 0 : partition(seed, i % bw, Math.floor(i / bw), parts, count < 31), k = kinds[part];
    for (let c = 0; c < 4; c++) {
      const w = c === second ? plane2[i] : plane1[i], a = points[part * 8 + c], b = points[part * 8 + 4 + c];
      if (k === 1 || k === 2 && c < 3) { const f = fromLog((a << 4) * (64 - w) + (b << 4) * w + 32 >> 6); out[i * 4 + c] = hdr ? f : byte(f); } else { const x = a * 257 * (64 - w) + b * 257 * w + 32 >> 6; out[i * 4 + c] = hdr ? x / 65535 : Math.floor((x * 255 + 32767) / 65535); }
    }
  }
  return true;
}
