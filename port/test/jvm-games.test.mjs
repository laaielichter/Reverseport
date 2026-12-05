// JVM game libraries (libGDX, LWJGL, jMonkeyEngine) are named by the Maven group in a build file (issue #173).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from './helpers.mjs';

const { scanProject } = await import('../src/scan.mjs');

async function scan(tree) {
  const root = await tempDir('rp-jvm-');
  for (const [rel, content] of Object.entries(tree)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  const ids = (await scanProject({ path: root })).engines;
  return { ids: ids.map(e => e.id), get: id => ids.find(e => e.id === id) };
}

test('libGDX is reported next to gradle, with the build file as evidence', async () => {
  const s = await scan({
    'build.gradle': 'dependencies {\n  api "com.badlogicgames.gdx:gdx:1.12.1"\n}\n',
    'core/G.java': 'package x;\nimport com.badlogic.gdx.ApplicationAdapter;\npublic class G extends ApplicationAdapter {}\n',
  });
  assert.ok(s.ids.includes('gradle'));
  assert.deepEqual(s.get('libgdx').evidence, ['build.gradle']);
  assert.equal(s.get('libgdx').name, 'libGDX');
  assert.equal(s.get('libgdx').kind, 'project');
});

test('libGDX is found in a sub-project build file and in a Gradle version catalog', async () => {
  const sub = await scan({ 'build.gradle': 'plugins {}\n', 'core/build.gradle': 'dependencies { api "com.badlogicgames.gdx:gdx:1.12.1" }\n' });
  assert.deepEqual(sub.get('libgdx').evidence, ['core/build.gradle']);
  const cat = await scan({ 'build.gradle.kts': 'plugins {}\n', 'gradle/libs.versions.toml': '[libraries]\ngdx = { module = "com.badlogicgames.gdx:gdx", version = "1.12.1" }\n' });
  assert.deepEqual(cat.get('libgdx').evidence, ['gradle/libs.versions.toml']);
});

test('LWJGL is found in a Kotlin build file', async () => {
  const s = await scan({ 'build.gradle.kts': 'dependencies {\n  implementation("org.lwjgl:lwjgl:3.3.3")\n}\n' });
  assert.deepEqual(s.get('lwjgl').evidence, ['build.gradle.kts']);
  assert.equal(s.get('lwjgl').name, 'LWJGL');
  assert.ok(s.ids.includes('gradle'));
});

test('LWJGL is not reported when libGDX was found (its desktop backend pulls LWJGL in)', async () => {
  const s = await scan({ 'build.gradle': 'dependencies {\n  api "com.badlogicgames.gdx:gdx:1.12.1"\n  implementation "org.lwjgl:lwjgl:3.3.3"\n}\n' });
  assert.ok(s.ids.includes('libgdx'));
  assert.ok(!s.ids.includes('lwjgl'));
});

test('jMonkeyEngine is found in a pom.xml, next to maven', async () => {
  const s = await scan({ 'pom.xml': '<project><dependencies><dependency><groupId>org.jmonkeyengine</groupId><artifactId>jme3-core</artifactId></dependency></dependencies></project>\n' });
  assert.deepEqual(s.get('jmonkeyengine').evidence, ['pom.xml']);
  assert.equal(s.get('jmonkeyengine').name, 'jMonkeyEngine');
  assert.ok(s.ids.includes('maven'));
});

test('a plain Gradle project reports only gradle', async () => {
  const s = await scan({ 'build.gradle': 'dependencies {\n  implementation "com.google.guava:guava:33.0.0-jre"\n}\n', 'src/Main.java': 'class Main {}\n' });
  assert.deepEqual(s.ids, ['gradle']);
});
