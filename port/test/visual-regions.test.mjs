import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { callTool } from '../src/tools.mjs';

function chunk(type, data) {
  const name = Buffer.from(type), size = Buffer.alloc(4), crc = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([size, name, data, crc]);
}
function png(width, height, changed = []) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2;
  const stride = 1 + width * 3, pixels = Buffer.alloc(stride * height);
  for (const [x, y] of changed) pixels[y * stride + 1 + x * 3] = 255;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
test('port_visual: critical rectangles supplement rather than replace global parity', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rp-visual-regions-'));
  try {
    const a = path.join(dir, 'a.png'), b = path.join(dir, 'b.png');
    await fs.writeFile(a, png(4, 3));
    await fs.writeFile(b, png(4, 3, [[1, 1], [3, 2]]));
    const args = { a, b, allowedPixels: 2 };
    const hud = { name: 'HUD', x: 0, y: 0, width: 2, height: 2 };
    const overlap = { name: 'button', x: 1, y: 1, width: 3, height: 2, allowedPixels: 2 };
    const old = await callTool('port_visual', args);
    assert.equal(old.passed, true);
    assert.equal(old.changed, 2);
    assert.equal(Object.hasOwn(old, 'regions'), false);
    const critical = await callTool('port_visual', { ...args, regions: [hud, overlap] });
    assert.equal(critical.passed, false);
    assert.equal(critical.changed, 2);
    assert.deepEqual(critical.regions.map(r => [r.changed, r.examinedPixels, r.fraction, r.passed]),
      [[1, 4, 0.25, false], [2, 6, 2 / 6, true]]);
    const allowed = await callTool('port_visual', { ...args, regions: [{ ...hud, allowedPixels: 1 }, overlap] });
    assert.equal(allowed.passed, true);
    assert.equal((await callTool('port_visual', { ...args, allowedPixels: 0, regions: [overlap] })).passed, false);
    assert.equal((await callTool('port_visual', { a, b: a, regions: [hud] })).passed, true);
    for (const regions of [
      [{ ...hud, x: 3 }], [hud, hud], [{ ...hud, allowedPixels: 5 }], [],
      [{ ...hud, width: 0 }], [{ ...hud, x: -1 }], [{ ...hud, height: 1.5 }],
      [{ ...hud, allowedPixels: -1 }], [{ ...hud, allowedPixels: 0.5 }],
    ]) {
      await assert.rejects(callTool('port_visual', { ...args, regions }), { code: 'INVALID_ARGUMENT' });
    }
    await fs.writeFile(b, png(3, 3));
    const mismatch = await callTool('port_visual', { ...args, regions: [hud] });
    assert.equal(mismatch.passed, false);
    assert.equal(mismatch.reason, 'dimensions differ');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
