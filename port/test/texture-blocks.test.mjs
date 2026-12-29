// BC7, BC6H, ASTC and the smaller ETC2 and BC formats. The checksums are of this decoder's output for pseudo-random blocks,
// which use every mode. When they were written, the same blocks gave the same pixels in other decoders: BC7, BC2 and
// EAC in texture2ddecoder and Pillow, unsigned BC6H in Pillow, ASTC (ordinary and HDR, nine block sizes) in Arm's astcenc.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { decodeTexture, decodeHdr, encodeHdr, textureExt, textureFile } from '../src/texture.mjs';
import { astc, half } from '../src/texture-blocks.mjs';

function noise(n, seed = 1) { const out = Buffer.alloc(n); let s = seed; for (let i = 0; i < n; i++) { s = Math.imul(s, 1664525) + 1013904223 | 0; out[i] = s >>> 24; } return out; }
const sum = a => crypto.createHash('sha256').update(Buffer.from(a.buffer, a.byteOffset, a.byteLength)).digest('hex').slice(0, 16);
/** Floats as text with six digits, so that the checksum is the same on every processor. */
const sumHdr = a => crypto.createHash('sha256').update(Array.from(a, v => v.toPrecision(6)).join()).digest('hex').slice(0, 16);

test('every block mode decodes to the pixels other decoders give', () => {
  const bc7 = noise(1024 * 16); for (let i = 0; i < 1024; i++) bc7[i * 16] = bc7[i * 16] >> i % 8 + 1 << i % 8 + 1 | 1 << i % 8; // all eight modes
  const got = { bc7: sum(decodeTexture(bc7, 25, 128, 128)) };
  for (const [name, id, bytes] of [['bc2', 11, 16], ['eac_r', 41, 8], ['eac_rg', 43, 16], ['etc2_a1', 46, 8]]) got[name] = sum(decodeTexture(noise(1024 * bytes), id, 128, 128));
  for (const [id, e] of [[54, 4], [55, 5], [56, 6], [57, 8], [58, 10], [59, 12]]) got[`astc_${e}`] = sum(decodeTexture(noise(1024 * 16), id, 32 * e, 32 * e));
  for (const [id, e] of [[66, 4], [68, 6], [71, 12]]) got[`astc_hdr_${e}`] = sumHdr(decodeHdr(noise(1024 * 16), id, 32 * e, 32 * e));
  got.bc6h = sumHdr(decodeHdr(noise(1024 * 16), 24, 128, 128)); got.bc6h_signed = sumHdr(decodeHdr(noise(1024 * 16), 'BC6H_SIGNED', 128, 128));
  assert.deepEqual(got, {
    bc7: '10ab8a32328121a6', bc2: '887499766e33b9d1', eac_r: '1dba917d49f97d75', eac_rg: '1efb620e8387d038', etc2_a1: '9eeee46f4cb79fa2',
    astc_4: 'f835d2c7bbe54888', astc_5: 'ee0976168b1230d7', astc_6: '28aeb72d57db8acc', astc_8: 'b0751cab7c3c3044', astc_10: '71a53c2e93d4c9fd', astc_12: '40209ca4caa2eb56',
    astc_hdr_4: '152609fb166b1d91', astc_hdr_6: '44dc9443fda319f0', astc_hdr_12: '4a4ba884d27eab96', bc6h: '17451798a980d301', bc6h_signed: '6ac709e7f29baf21',
  });
});

test('a block of one colour, a block that is not valid, and an image that does not fill its last blocks', () => {
  const out = new Uint8Array(4 * 4 * 4);
  assert.equal(astc(Buffer.from('fcfdffffffffffff0000ffff00808080', 'hex'), 0, 4, 4, out), true);
  assert.deepEqual([...out.subarray(60)], [0, 255, 128, 128]);
  assert.equal(astc(Buffer.alloc(16), 0, 4, 4, out), false);
  assert.deepEqual([...out.subarray(0, 4)], [255, 0, 255, 255], 'magenta, as the format asks');
  assert.equal(decodeTexture(noise(16 * 4), 57, 9, 13).length, 9 * 13 * 4);
  assert.equal(decodeTexture(noise(16 * 3), 57, 9, 13), null, 'too little data');
});

test('HDR formats become a Radiance file that keeps values above 1', () => {
  assert.deepEqual([half(0x3c00), half(0xc000), half(0x7bff), half(1)], [1, -2, 65504, 2 ** -24]);
  const px = Buffer.alloc(16 * 8); for (let i = 0; i < 8; i++) { px.writeFloatLE(i * 4, i * 16); px.writeFloatLE(0.5, i * 16 + 4); px.writeFloatLE(-1, i * 16 + 8); px.writeFloatLE(1, i * 16 + 12); }
  const f = textureFile(px, 20, 8, 1);
  assert.equal(f.ext, '.hdr'); assert.equal(textureExt(20), '.hdr'); assert.match(f.note, /alpha/);
  const at = f.data.indexOf('+X 8\n') + 5;
  assert.match(f.data.toString('latin1', 0, at), /^#\?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 \+X 8\n$/);
  const planes = []; let p = at + 4; for (let c = 0; c < 4; c++) { const line = []; while (line.length < 8) { const n = f.data[p++]; if (n > 128) { line.push(...Array(n - 128).fill(f.data[p++])); } else { line.push(...f.data.subarray(p, p + n)); p += n; } } planes.push(line); }
  assert.equal(p, f.data.length);
  const value = (x, c) => planes[c][x] * 2 ** (planes[3][x] - 136);
  assert.deepEqual([value(0, 0), value(7, 0), value(7, 1), value(7, 2)], [0, 28, 0.5, 0]);
  assert.ok(encodeHdr(new Float32Array([Infinity, NaN, 1, 1]), 1, 1).length > 40, 'infinity and NaN do not break the file');
});
