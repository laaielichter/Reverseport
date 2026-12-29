import test from 'node:test';
import assert from 'node:assert/strict';
import { convert, quatToMat, matToEulerYXZ, eulerYXZToMat, SYSTEMS } from '../src/convert.mjs';

const close = (a, b, eps = 1e-4) => assert.ok(a.every((v, i) => Math.abs(v - b[i]) < eps), `${JSON.stringify(a)} ≈ ${JSON.stringify(b)}`);
const sameRotation = (q1, q2) => { const d = Math.abs(q1.reduce((s, v, i) => s + v * q2[i], 0)); assert.ok(Math.abs(d - 1) < 1e-4, `${q1} vs ${q2}`); };

test('Godot → Unity mirrors Z', () => {
  const r = convert({ from: 'godot', to: 'unity', position: [1, 2, 3], rotation: [0, 0.7071068, 0, 0.7071068] });
  close(r.position, [1, 2, -3]);
  sameRotation(r.rotation.quaternion, [0, -0.7071068, 0, 0.7071068]);
  close(r.rotation.euler.degrees, [0, -90, 0]);
});

test('Godot → Unreal: forward -Z becomes +X, meters become centimeters', () => {
  const r = convert({ from: 'godot', to: 'unreal', position: [1, 2, -3] });
  close(r.position, [300, 100, 200]);
  assert.equal(r.unitFactor, 100);
});

test('round trips through every system keep position and rotation', () => {
  const q = [0.1, 0.2, 0.3, Math.sqrt(1 - 0.14)];
  for (const sys of Object.keys(SYSTEMS)) {
    const there = convert({ from: 'godot', to: sys, position: [1.5, -2, 4], rotation: q });
    const back = convert({ from: sys, to: 'godot', position: there.position, rotation: there.rotation.quaternion });
    close(back.position, [1.5, -2, 4]);
    sameRotation(back.rotation.quaternion, q);
  }
});

test('visual direction is preserved (camera forward)', () => {
  const rotY = deg => [0, Math.sin((deg * Math.PI) / 360), 0, Math.cos((deg * Math.PI) / 360)];
  const fwd = (q, f) => { const m = quatToMat(q); return [0, 1, 2].map(i => m[i][0] * f[0] + m[i][1] * f[1] + m[i][2] * f[2]); };
  const g = rotY(30);
  const gDir = fwd(g, [0, 0, -1]);
  const u = convert({ from: 'godot', to: 'unity', rotation: g }).rotation.quaternion;
  close(fwd(u, [0, 0, 1]), [gDir[0], gDir[1], -gDir[2]]);
  const ue = convert({ from: 'godot', to: 'unreal', rotation: g }).rotation.quaternion;
  close(fwd(ue, [1, 0, 0]), [-gDir[2], gDir[0], gDir[1]]);
});

test('Euler YXZ decomposition is exact', () => {
  const e = [0.3, -1.1, 0.7];
  close(matToEulerYXZ(eulerYXZToMat(e)), e);
});

test('FOV: vertical ↔ horizontal for Unreal', () => {
  const r = convert({ from: 'godot', to: 'unreal', fov: 70, aspect: 16 / 9 });
  assert.equal(r.fov.axis, 'horizontal');
  assert.ok(Math.abs(r.fov.degrees - 102.45) < 0.01);
  const back = convert({ from: 'unreal', to: 'unity', fov: r.fov.degrees, aspect: 16 / 9 });
  assert.ok(Math.abs(back.fov.degrees - 70) < 1e-6);
});

test('physics profile: units, jump velocity, layer masks and engine differences', async () => {
  const { convert } = await import('../src/convert.mjs');
  const r = convert({ from: 'unity', to: 'godot', physics: { gravity: -9.81, fixedStep: 0.02, linearDamp: 0.5, friction: 0.6, jumpVelocity: 7, layers: [{ name: 'Player', index: 3, collidesWith: ['Ground'] }, { name: 'Ground', index: 0, collidesWith: ['Player'] }] } }).physics;
  assert.equal(r.converted.gravity, 9.81);
  assert.equal(r.converted.layers[0].collision_layer, 8);
  assert.equal(r.converted.layers[0].collision_mask, 1);
  assert.equal(r.converted.layers[1].collision_mask, 8);
  assert.ok(Math.abs(r.converted.jumpVelocity - 7) < 0.01);
  assert.ok(r.settings.some(s => /linear_damp_mode = Replace/.test(s)));
  assert.ok(r.differences.some(d => /50 Hz to 60 Hz/.test(d)) && r.differences.some(d => /Friction combination differs/.test(d)));
  const u = convert({ from: 'godot', to: 'unreal', physics: { speed: 5, jumpHeight: 1.2 } }).physics;
  assert.equal(u.converted.speed, 500);
  assert.equal(u.converted.jumpHeight, 120);
  assert.ok(Math.abs(u.converted.jumpVelocity - Math.sqrt(2 * 980 * 120)) < 0.01);
  const d = convert({ from: 'unity', to: 'godot', physics: { dimension: '2d', speed: 4 } }).physics;
  assert.equal(d.converted.speed, 400);
  const { portMapTool } = await import('../src/knowledge.mjs');
  assert.ok(portMapTool({ from: 'unity', to: 'godot' }).physics.differences.length > 0);
});

test('Unity -> Unreal map: audio, animation, time, transform and resources hit their own line', async () => {
  const { apiHits } = await import('../src/knowledge.mjs');
  // Line numbers are the contract: a hint on the wrong line is worse than no hint.
  const source = [
    'void Update() {',                                               // 1
    '    float dt = Time.deltaTime;',                                // 2  time
    '    transform.position += Vector3.forward * dt;',               // 3  transform-position
    '    animator.SetTrigger("Jump");',                            // 4  animation-params
    '    audioSource.PlayOneShot(clip);',                           // 5  audio-source
    '    var prefab = Resources.Load<GameObject>("Enemies/Slime");', // 6  resources-load
    '    child.transform.SetParent(transform);',                     // 7  transform-setparent
    '}'
  ].join('\n');

  const hits = apiHits(source, 'unity', 'unreal');
  const lineOf = id => hits.find(h => h.id === id)?.lines?.[0];

  for (const [id, line, topic] of [
    ['time', 2, 'time'],
    ['transform-position', 3, 'transform'],
    ['animation-params', 4, 'animation'],
    ['audio-source', 5, 'audio'],
    ['resources-load', 6, 'resources'],
    ['transform-setparent', 7, 'transform']
  ]) {
    const hit = hits.find(h => h.id === id);
    assert.ok(hit, `${id} should be found`);
    assert.equal(lineOf(id), line, `${id} should be found on line ${line}`);
    assert.equal(hit.topic, topic);
    assert.ok(hit.from && hit.to, `${id} needs from and to`);
  }
});

test('Unity hints and leftover checks require identifiable receivers and calls', async () => {
  const {apiHits,leftovers} = await import('../src/knowledge.mjs');
  for (const inspect of [apiHits,leftovers]) {
    const ids = text=>inspect(text,'unity','unreal').map(h=>h.id);
    assert.deepEqual(ids('Config.SetBool("enabled",true); Resources.Loading(); view.SetParent(root);'),[]);
    assert.ok(ids('child.transform.SetParent(parent);').includes('transform-setparent'));
    assert.ok(ids('Resources.Load("material");').includes('resources-load'));
    assert.ok(ids('animator.SetFloat("speed",1);').includes('animation-params'));
  }
});

test('all shipped API maps have unique ids and valid regexes', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const mapsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'knowledge', 'maps');
  for (const f of fs.readdirSync(mapsDir).filter(x => x.endsWith('.json')).sort()) {
    const m = JSON.parse(fs.readFileSync(path.join(mapsDir, f), 'utf8'));
    assert.ok(m.from && m.to && m.title && Array.isArray(m.entries), `${f}: missing metadata`);
    const ids = new Set();
    for (const e of m.entries) {
      assert.ok(e.id && e.topic && e.from && e.to, `${f}: incomplete entry ${JSON.stringify(e)}`);
      assert.ok(!ids.has(e.id), `${f}: duplicate id ${e.id}`);
      ids.add(e.id);
      if (e.pattern) assert.doesNotThrow(() => new RegExp(e.pattern, 'gm'), `${f}:${e.id} pattern`);
      if (e.leftover) assert.doesNotThrow(() => new RegExp(e.leftover, 'gm'), `${f}:${e.id} leftover`);
    }
  }
});

test('Unity -> three.js map covers core calls and reports on unity-mini plans', async () => {
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { portMapTool, apiHits, leftovers } = await import('../src/knowledge.mjs');
  const { simulate } = await import('../src/plan.mjs');
  const map = portMapTool({ from: 'unity', to: 'threejs' });
  assert.equal(map.from, 'unity');
  assert.equal(map.to, 'threejs');
  assert.ok(map.entries.length >= 20, `expected >=20 entries, got ${map.entries.length}`);

  const source = [
    'public class Player : MonoBehaviour {', // 1 monobehaviour
    '  void Update() {',                     // 2 update
    '    float dt = Time.deltaTime;',        // 3 time
    '    transform.position += Vector3.forward * dt;', // 4 transform-position, vector3-math
    '    var q = Quaternion.Euler(0, 90, 0);', // 5 quaternion-euler
    '    if (Input.GetKey(KeyCode.Space)) rb.AddForce(Vector3.up);', // 6 input-legacy, rigidbody
    '    Physics.Raycast(transform.position, Vector3.forward, out var hit, 5f);', // 7 raycast
    '    audioSource.PlayOneShot(jumpClip);', // 8 audio-source
    '    animator.SetTrigger("Jump");',      // 9 animator
    '    Debug.Log(Mathf.Clamp(dt, 0f, 1f));', // 10 debug-log, mathf
    '  }',
    '}',
  ].join('\n');
  const hits = apiHits(source, 'unity', 'threejs');
  const lineOf = id => hits.find(h => h.id === id)?.lines?.[0];
  for (const [id, line] of [
    ['monobehaviour', 1],
    ['update', 2],
    ['time', 3],
    ['transform-position', 4],
    ['quaternion-euler', 5],
    ['input-legacy', 6],
    ['raycast', 7],
    ['audio-source', 8],
    ['animator', 9],
    ['debug-log', 10],
    ['mathf', 10],
  ]) {
    assert.equal(lineOf(id), line, `${id} expected on line ${line}`);
  }
  assert.deepEqual(leftovers('Config.SetBool("ok", true); Resources.Loading();', 'unity', 'threejs'), []);
  assert.ok(leftovers('Debug.Log("hi");', 'unity', 'threejs').some(l => l.id === 'debug-log'));

  const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'unity-mini');
  const plan = await simulate({ source: fixture, to: 'threejs' });
  assert.equal(plan.apiMap, 'unity->threejs');
});
