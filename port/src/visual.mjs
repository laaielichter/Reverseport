// PNG screenshot comparison in file coordinates. Never run a renderer or load external resources.
import fs from 'node:fs/promises';
import { inflateSync, crc32 } from 'node:zlib';
import { RPError, requireFile } from './util.mjs';

function paeth(a, b, c) {
  const x = Math.abs(b - c), y = Math.abs(a - c), z = Math.abs(a + b - 2 * c);
  return x <= y && x <= z ? a : y <= z ? b : c;
}

async function screenshot(file) {
  const { abs, size } = await requireFile(file);
  const bad = () => { throw new RPError('BAD_FORMAT', 'Expected a valid non-interlaced RGB/RGBA 8-bit PNG (max 32 MiB, 9 MP): ' + abs); };
  if (size > 32 * 1024 ** 2) bad();
  const buf = await fs.readFile(abs);
  if (buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') bad();
  const parts = [];
  let w, h, channels, end = false, chunks = 0;
  for (let i = 8; i + 12 <= buf.length;) {
    const n = buf.readUInt32BE(i), type = buf.toString('latin1', i + 4, i + 8);
    const data = buf.subarray(i + 8, i + 8 + n);
    if (++chunks > 16384 || i + 12 + n > buf.length ||
        crc32(buf.subarray(i + 4, i + 8 + n)) !== buf.readUInt32BE(i + 8 + n)) bad();
    if (type === 'IHDR') {
      if (i !== 8 || n !== 13 || data[8] !== 8 || ![2, 6].includes(data[9]) || data[10] || data[11] || data[12]) bad();
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      channels = data[9] === 6 ? 4 : 3;
      if (!w || !h || w * h > 9000000) bad();
    } else if (!w || ['acTL', 'tRNS'].includes(type)) bad();
    else if (type === 'IDAT') parts.push(data);
    else if (type === 'IEND') { end = !n && i + 12 === buf.length; break; }
    else if (/^[A-Z]/.test(type) && type !== 'PLTE') bad();
    i += n + 12;
  }
  if (!end || !parts.length) bad();
  const stride = w * channels + 1, length = stride * h;
  let pixels;
  try { pixels = inflateSync(Buffer.concat(parts), { maxOutputLength: length }); }
  catch { bad(); }
  if (pixels.length !== length) bad();
  for (let row = 0; row < length; row += stride) {
    const filter = pixels[row];
    if (filter > 4) bad();
    if (!filter) continue;
    for (let i = row + 1; i < row + stride; i++) {
      const a = i > row + channels ? pixels[i - channels] : 0;
      const b = row ? pixels[i - stride] : 0;
      const c = row && i > row + channels ? pixels[i - stride - channels] : 0;
      pixels[i] += filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c);
    }
  }
  return { file: abs, w, h, channels, stride, pixels };
}

function prepareRegions(regions, width, height) {
  if (regions === undefined) return [];
  const invalid = message => { throw new RPError('INVALID_ARGUMENT', message); };
  if (!Array.isArray(regions) || !regions.length || regions.length > 16) invalid('Give 1 to 16 visual regions.');
  const names = new Set();
  return regions.map(r => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) invalid('Each visual region must be an object.');
    const { name, x, y, width: w, height: h, allowedPixels = 0 } = r;
    if (typeof name !== 'string' || !name.trim() || name.length > 80 || names.has(name)) invalid('Visual region names must be unique nonempty strings of at most 80 characters.');
    if (![x, y, w, h, allowedPixels].every(Number.isSafeInteger) || x < 0 || y < 0 || w < 1 || h < 1 ||
        x > width - w || y > height - h || allowedPixels < 0 || allowedPixels > w * h) invalid('Invalid bounds or pixel allowance for visual region: ' + name);
    names.add(name);
    return { name, x, y, width: w, height: h, allowedPixels, changed: 0 };
  });
}

export async function visual({ a, b, tolerance = 0, allowedPixels = 0, regions }) {
  const A = await screenshot(a), B = await screenshot(b);
  const checks = prepareRegions(regions, A.w, A.h);
  const info = { a: A.file, b: B.file, width: A.w, height: A.h, tolerance, allowedPixels };
  if (A.w !== B.w || A.h !== B.h) return { ...info, passed: false, reason: 'dimensions differ', bWidth: B.w, bHeight: B.h };
  let changed = 0, peak = 0, total = 0, left = A.w, top = A.h, right = 0, bottom = 0;
  const tiles = new Map();
  for (let y = 0; y < A.h; y++) for (let x = 0; x < A.w; x++) {
    const i = y * A.stride + 1 + x * A.channels, j = y * B.stride + 1 + x * B.channels;
    let delta = 0;
    for (let k = 0; k < 4; k++) {
      const av = k < A.channels ? A.pixels[i + k] : 255;
      const bv = k < B.channels ? B.pixels[j + k] : 255;
      delta = Math.max(delta, Math.abs(av - bv));
    }
    total += delta;
    peak = Math.max(peak, delta);
    if (delta <= tolerance) continue;
    changed++;
    for (const r of checks) {
      if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) r.changed++;
    }
    left = Math.min(left, x); top = Math.min(top, y);
    right = Math.max(right, x); bottom = Math.max(bottom, y);
    const key = (y >> 6) * A.w + (x >> 6);
    tiles.set(key, (tiles.get(key) ?? 0) + 1);
  }
  const hotspots = [...tiles].sort((a, b) => b[1] - a[1]).slice(0, 12)
    .map(([key, count]) => ({ x: (key % A.w) * 64, y: Math.floor(key / A.w) * 64, count }));
  const regionResults = checks.map(r => ({ ...r, examinedPixels: r.width * r.height,
    fraction: r.changed / (r.width * r.height), passed: r.changed <= r.allowedPixels }));
  return { ...info, passed: changed <= allowedPixels && regionResults.every(r => r.passed),
    ...(regions === undefined ? {} : { regions: regionResults }), changed, fraction: changed / (A.w * A.h),
    peak, meanMaxDelta: total / (A.w * A.h), bounds: changed ? { left, top, right, bottom } : null, hotspots };
}
