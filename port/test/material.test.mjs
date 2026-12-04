import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from './helpers.mjs';

// A quote in a file name proves the .tres escaping; Windows has no quotes in file names.
const DETAIL = process.platform === 'win32' ? "grit 'detail'.png" : 'grit "detail".png';

process.env.REVERSEPORT_HOME = await tempDir('rp-material-home-');
const { portMaterialTool, parseUnityMaterial } = await import('../src/material.mjs');

const guid = n => n.toString(16).padStart(32, '0');
const G = { albedo: guid(0xa1), normal: guid(0xa2), metal: guid(0xa3), ao: guid(0xa4), emission: guid(0xa5), detail: guid(0xa6), customShader: guid(0xb1), urpCopy: guid(0xb2), gone: guid(0xdead), graph: guid(0xb3) };
const BUILTIN = '0000000000000000f000000000000000', URP_LIT = '933532a4fcc9baf4fa0491de14d08ed7', URP_UNLIT = '650dd9526735d5b46b79224bc6e94025', HDRP_LIT = '6e4ae4064600d784cac1e41a9e6f2e59';
const tex = (g, scale = [1, 1], offset = [0, 0]) => ({ guid: g, scale, offset });

/** A .mat in the current (Unity 5.6+) layout. textures: { _Name: tex(...) | null }, floats, colors: { _Name: [r, g, b, a] }. */
function mat({ name = 'Mat', shader = { fileID: 46, guid: BUILTIN }, keywords = [], validKeywords, textures = {}, floats = {}, colors = {} } = {}) {
  const lines = ['%YAML 1.1', '%TAG !u! tag:unity3d.com,2011:', '--- !u!21 &2100000', 'Material:', '  serializedVersion: 8', '  m_ObjectHideFlags: 0', `  m_Name: ${name}`,
    `  m_Shader: {fileID: ${shader.fileID}, guid: ${shader.guid}, type: ${shader.guid === BUILTIN ? 0 : 3}}`];
  if (validKeywords) lines.push('  m_ValidKeywords:', ...validKeywords.map(k => `  - ${k}`), '  m_InvalidKeywords: []'); else lines.push(`  m_ShaderKeywords: ${keywords.join(' ')}`);
  lines.push('  m_LightmapFlags: 4', '  m_CustomRenderQueue: -1', '  stringTagMap: {}', '  disabledShaderPasses: []', '  m_SavedProperties:', '    serializedVersion: 3', '    m_TexEnvs:');
  for (const [k, t] of Object.entries(textures)) lines.push(`    - ${k}:`, `        m_Texture: {fileID: ${t ? 2800000 : 0}${t ? `, guid: ${t.guid}, type: 3` : ''}}`, `        m_Scale: {x: ${t?.scale[0] ?? 1}, y: ${t?.scale[1] ?? 1}}`, `        m_Offset: {x: ${t?.offset[0] ?? 0}, y: ${t?.offset[1] ?? 0}}`);
  lines.push('    m_Ints: []', '    m_Floats:');
  for (const [k, v] of Object.entries(floats)) lines.push(`    - ${k}: ${v}`);
  lines.push('    m_Colors:');
  for (const [k, c] of Object.entries(colors)) lines.push(`    - ${k}: {r: ${c[0]}, g: ${c[1]}, b: ${c[2]}, a: ${c[3]}}`);
  lines.push('  m_BuildTextureStacks: []');
  return `${lines.join('\n')}\n`;
}
const meta = (g, body = 'NativeFormatImporter:\n  userData: \n') => `fileFormatVersion: 2\nguid: ${g}\n${body}`;
const textureMeta = (g, { sRGB = 1, type = 0, wrap = 0, filter = 1, maxSize = 2048, mipmaps = 1 } = {}) => meta(g, `TextureImporter:\n  internalIDToNameTable: []\n  serializedVersion: 12\n  mipmaps:\n    mipMapMode: 0\n    enableMipMap: ${mipmaps}\n    sRGBTexture: ${sRGB}\n  maxTextureSize: ${maxSize}\n  textureSettings:\n    serializedVersion: 2\n    filterMode: ${filter}\n    aniso: 1\n    wrapU: ${wrap}\n    wrapV: ${wrap}\n  textureType: ${type}\n  platformSettings:\n  - serializedVersion: 3\n    buildTarget: DefaultTexturePlatform\n    maxTextureSize: 512\n`);

const STANDARD = mat({
  name: 'Enemy', keywords: ['_EMISSION', '_NORMALMAP'],
  textures: { _MainTex: tex(G.albedo, [2, 3], [0.25, 0.5]), _BumpMap: tex(G.normal), _MetallicGlossMap: tex(G.metal), _OcclusionMap: tex(G.ao), _EmissionMap: tex(G.emission), _DetailAlbedoMap: tex(G.detail), _ParallaxMap: null, _DetailMask: null },
  floats: { _BumpScale: 0.8, _Cutoff: 0.5, _Glossiness: 0.5, _GlossMapScale: 0.75, _Metallic: 0.3, _Mode: 0, _OcclusionStrength: 0.6, _Parallax: 0.02, _SrcBlend: 1, _DstBlend: 0, _ZWrite: 1 },
  colors: { _Color: [1, 0.5, 0.25, 1], _EmissionColor: [2, 4, 1, 1] },
});

async function project(extra = {}) {
  const root = await tempDir('rp-material-');
  const files = {
    'Assets/Materials/Enemy.mat': STANDARD, 'Assets/Materials/Enemy.mat.meta': meta(guid(0xc1)),
    'Assets/Textures/enemy_albedo.png': 'png', 'Assets/Textures/enemy_albedo.png.meta': textureMeta(G.albedo, { wrap: 1, filter: 0, maxSize: 1024 }),
    'Assets/Textures/enemy_normal.png': 'png', 'Assets/Textures/enemy_normal.png.meta': textureMeta(G.normal, { sRGB: 0, type: 1 }),
    'Assets/Textures/enemy_metal.png': 'png', 'Assets/Textures/enemy_metal.png.meta': textureMeta(G.metal, { sRGB: 0, mipmaps: 0 }),
    'Assets/Textures/enemy_ao.png': 'png', 'Assets/Textures/enemy_ao.png.meta': textureMeta(G.ao, { sRGB: 0 }),
    'Assets/Textures/enemy_glow.png.meta': textureMeta(G.emission), // the meta is there, the texture file is not
    [`Assets/Textures/${DETAIL}`]: 'png', [`Assets/Textures/${DETAIL}.meta`]: textureMeta(G.detail),
    'Assets/Shaders/Water.shader': 'Shader "Custom/Water"\n{\n  Properties { _Color ("Color", Color) = (1,1,1,1) }\n}\n', 'Assets/Shaders/Water.shader.meta': meta(G.customShader, 'ShaderImporter:\n  userData: \n'),
    'Assets/Shaders/LitCopy.shader': '// copy of the URP shader\nShader "Universal Render Pipeline/Lit"\n{\n}\n', 'Assets/Shaders/LitCopy.shader.meta': meta(G.urpCopy),
    'Assets/Shaders/Toon.shadergraph': '{}', 'Assets/Shaders/Toon.shadergraph.meta': meta(G.graph),
    ...extra,
  };
  for (const [rel, data] of Object.entries(files)) { const abs = path.join(root, rel); await fs.mkdir(path.dirname(abs), { recursive: true }); await fs.writeFile(abs, data); }
  return root;
}

test('Built-in Standard → StandardMaterial3D: every mapped property, exact .tres text', async () => {
  const root = await project();
  const r = await portMaterialTool({ path: path.join(root, 'Assets/Materials/Enemy.mat') });
  assert.equal(r.kind, 'unity-materials'); assert.equal(r.projectRoot, root);
  assert.deepEqual(r.counts, { materials: 1, written: 1, needShaderPort: 0, texturesReferenced: 6, texturesMissing: 1, metaFilesIndexed: 10 });
  assert.deepEqual(r.byShaderFamily, { 'builtin-standard': 1 });
  const m = r.materials[0];
  assert.equal(m.name, 'Enemy'); assert.equal(m.source, 'Assets/Materials/Enemy.mat');
  assert.deepEqual(m.shader, { family: 'builtin-standard', name: 'Standard', guid: BUILTIN, fileID: 46 });
  assert.deepEqual(m.properties, {
    albedo_color: 'Color(1, 0.5, 0.25, 1)', albedo_texture: 'res://Assets/Textures/enemy_albedo.png',
    uv1_scale: 'Vector3(2, 3, 1)', uv1_offset: 'Vector3(0.25, -2.5, 0)',
    metallic: '1', metallic_texture: 'res://Assets/Textures/enemy_metal.png', metallic_texture_channel: '0', roughness: '0.25',
    normal_enabled: 'true', normal_texture: 'res://Assets/Textures/enemy_normal.png', normal_scale: '0.8',
    ao_enabled: 'true', ao_texture: 'res://Assets/Textures/enemy_ao.png', ao_texture_channel: '1',
    detail_enabled: 'true', detail_albedo: `res://Assets/Textures/${DETAIL}`,
    emission_enabled: 'true', emission: 'Color(0.5, 1, 0.25, 1)', emission_energy_multiplier: '4', emission_texture: 'res://Assets/Textures/enemy_glow.png', emission_operator: '1',
  });
  assert.deepEqual(m.unmapped, [{ property: '_Parallax', value: '0.02' }, { property: '_SrcBlend', value: '1' }, { property: '_DstBlend', value: '0' }, { property: '_ZWrite', value: '1' }]);
  assert.equal(m.needsShaderPort, undefined);
  assert.equal(m.output, path.join(r.out, 'Assets/Materials/Enemy.tres'));
  assert.ok(r.out.startsWith(process.env.REVERSEPORT_HOME));
  const tres = await fs.readFile(m.output, 'utf8');
  assert.equal(tres, m.tres);
  const lines = tres.split('\n');
  assert.equal(lines[0], '[gd_resource type="StandardMaterial3D" load_steps=7 format=3]');
  assert.ok(lines.includes('[ext_resource type="Texture2D" path="res://Assets/Textures/enemy_albedo.png" id="1_00000"]'));
  assert.ok(lines.includes(`[ext_resource type="Texture2D" path="res://Assets/Textures/${DETAIL.replace(/[\\"]/g, '\\$&')}" id="5_00000"]`), 'quotes in paths are escaped');
  assert.equal(lines.filter(l => l.startsWith('[ext_resource')).length, 6);
  const resourceAt = lines.indexOf('[resource]');
  assert.deepEqual(lines.slice(resourceAt + 1, resourceAt + 6), ['resource_name = "Enemy"', 'albedo_color = Color(1, 0.5, 0.25, 1)', 'albedo_texture = ExtResource("1_00000")', 'uv1_scale = Vector3(2, 3, 1)', 'uv1_offset = Vector3(0.25, -2.5, 0)']);
  assert.ok(lines.includes('; PORT: _Parallax = 0.02') && lines.includes('; PORT: _ZWrite = 1'));
  assert.ok(lines.some(l => /^; PORT: _MetallicGlossMap holds metallic in R and smoothness in A: roughness needs the inverted alpha channel/.test(l)));
  assert.ok(lines.some(l => /^; PORT: _OcclusionStrength = 0\.6 has no direct/.test(l)));
  assert.ok(lines.every(l => l === '' || l.startsWith('[') || l.startsWith(';') || /^[a-z0-9_]+ = /.test(l)), 'only tags, comments and assignments');
});

test('texture .meta importer settings become Godot import hints', async () => {
  const root = await project();
  const r = await portMaterialTool({ path: path.join(root, 'Assets/Materials/Enemy.mat'), write: false });
  assert.equal(r.out, undefined); assert.equal(r.materials[0].output, null); assert.equal(r.counts.written, 0);
  assert.equal(r.textures.total, 6);
  const byPath = Object.fromEntries(r.textures.items.map(t => [path.basename(t.path), t]));
  const albedo = byPath['enemy_albedo.png'];
  assert.deepEqual(albedo.unity, { sRGB: true, type: 'default', wrap: 'clamp', filter: 'point', maxSize: 1024, mipmaps: true });
  assert.equal(albedo.res, 'res://Assets/Textures/enemy_albedo.png'); assert.equal(albedo.exists, true); assert.deepEqual(albedo.usedAs, ['albedo_texture']);
  assert.equal(albedo.godot.length, 4);
  assert.match(albedo.godot[0], /texture_repeat = false/); assert.match(albedo.godot[1], /texture_filter = 0/); assert.match(albedo.godot[2], /process\/size_limit=1024/); assert.match(albedo.godot[3], /mipmaps\/generate=true/);
  assert.equal(byPath['enemy_normal.png'].unity.type, 'normal map');
  assert.match(byPath['enemy_normal.png'].godot[0], /compress\/normal_map=1/);
  assert.equal(byPath['enemy_metal.png'].unity.sRGB, false);
  assert.match(byPath['enemy_metal.png'].godot[0], /Linear data/);
  assert.match(byPath['enemy_metal.png'].godot.at(-1), /mipmaps\/generate=false/);
  assert.equal(byPath['enemy_glow.png'].exists, false, 'the .meta is there but the file is gone');
});

test('URP Lit, URP Unlit and HDRP Lit: surface type, alpha clip, culling, smoothness', async () => {
  const root = await project({
    'Assets/Materials/Glass.mat': mat({ name: 'Glass', shader: { fileID: 4800000, guid: URP_LIT }, validKeywords: ['_SURFACE_TYPE_TRANSPARENT'],
      textures: { _BaseMap: tex(G.albedo), _MainTex: tex(G.albedo), _BumpMap: null }, floats: { _Surface: 1, _Blend: 2, _Cull: 0, _Smoothness: 0.9, _Metallic: 0, _AlphaClip: 0, _Cutoff: 0.5, _WorkflowMode: 1, _QueueOffset: 0 }, colors: { _BaseColor: [0.2, 0.4, 0.6, 0.5], _Color: [1, 1, 1, 1], _EmissionColor: [1, 1, 1, 1] } }),
    'Assets/Materials/Leaf.mat': mat({ name: 'Leaf', shader: { fileID: 4800000, guid: URP_UNLIT }, validKeywords: ['_ALPHATEST_ON'], textures: { _BaseMap: tex(G.albedo) }, floats: { _AlphaClip: 1, _Cutoff: 0.33, _Cull: 1, _Surface: 0 }, colors: { _BaseColor: [1, 1, 1, 1] } }),
    'Assets/Materials/Rock.mat': mat({ name: 'Rock', shader: { fileID: 4800000, guid: HDRP_LIT }, textures: { _BaseColorMap: tex(G.albedo), _NormalMap: tex(G.normal), _MaskMap: null, _EmissiveColorMap: null },
      floats: { _Smoothness: 0.2, _Metallic: 1, _NormalScale: 2, _SurfaceType: 0, _AlphaCutoffEnable: 0, _DoubleSidedEnable: 1, _CullMode: 2 }, colors: { _BaseColor: [0.5, 0.5, 0.5, 1], _EmissiveColor: [0, 0, 0, 1] } }),
  });
  const r = await portMaterialTool({ path: root });
  assert.deepEqual(r.byShaderFamily, { 'builtin-standard': 1, 'urp-lit': 1, 'urp-unlit': 1, 'hdrp-lit': 1 });
  const by = Object.fromEntries(r.materials.map(m => [m.name, m]));
  assert.deepEqual(by.Glass.properties, { transparency: '1', blend_mode: '1', cull_mode: '2', albedo_color: 'Color(0.2, 0.4, 0.6, 0.5)', albedo_texture: 'res://Assets/Textures/enemy_albedo.png', metallic: '0', roughness: '0.1' });
  assert.deepEqual(by.Glass.unmapped, [{ property: '_WorkflowMode', value: '1' }, { property: '_QueueOffset', value: '0' }], '_MainTex/_Color are aliases in URP, not unmapped');
  assert.match(by.Glass.notes.join(' '), /_EMISSION keyword is off/);
  assert.deepEqual(by.Leaf.properties, { shading_mode: '0', transparency: '2', alpha_scissor_threshold: '0.33', cull_mode: '1', albedo_color: 'Color(1, 1, 1, 1)', albedo_texture: 'res://Assets/Textures/enemy_albedo.png' });
  assert.deepEqual(by.Rock.properties, { cull_mode: '2', albedo_color: 'Color(0.5, 0.5, 0.5, 1)', albedo_texture: 'res://Assets/Textures/enemy_albedo.png', metallic: '1', roughness: '0.8', normal_enabled: 'true', normal_texture: 'res://Assets/Textures/enemy_normal.png', normal_scale: '2' });
  assert.equal(by.Rock.tres, undefined, 'folder runs do not inline the .tres text');
  assert.equal(r.counts.written, 4);
  assert.equal((await fs.readFile(by.Leaf.output, 'utf8')).split('\n')[0], '[gd_resource type="StandardMaterial3D" load_steps=2 format=3]');
});

test('custom and unknown shaders: mapped where names match, flagged for port_shader', async () => {
  const waterProps = { textures: { _MainTex: tex(G.albedo), _FoamTex: tex(G.detail), _NoiseTex: tex(G.gone) }, floats: { _WaveSpeed: 1.5, _Glossiness: 0.9 }, colors: { _Color: [0, 0.5, 1, 1], _DeepColor: [0, 0, 0.2, 1] } };
  const root = await project({
    'Assets/Materials/Water.mat': mat({ name: 'Water', shader: { fileID: 4800000, guid: G.customShader }, ...waterProps }),
    'Assets/Materials/Mystery.mat': mat({ name: 'Mystery', shader: { fileID: 4800000, guid: G.gone }, colors: { _Color: [1, 0, 0, 1] } }),
    'Assets/Materials/Toon.mat': mat({ name: 'Toon', shader: { fileID: -6465566751694194690, guid: G.graph } }),
    'Assets/Materials/Copy.mat': mat({ name: 'Copy', shader: { fileID: 4800000, guid: G.urpCopy }, floats: { _Smoothness: 1 }, colors: { _BaseColor: [1, 1, 1, 1] } }),
    'Assets/Materials/Odd.mat': mat({ name: 'Odd', shader: { fileID: 12345, guid: BUILTIN } }),
  });
  const r = await portMaterialTool({ path: path.join(root, 'Assets/Materials') });
  const by = Object.fromEntries(r.materials.map(m => [m.name, m]));
  assert.equal(r.counts.materials, 6); assert.equal(r.counts.needShaderPort, 4);
  assert.deepEqual(by.Water.shader, { family: 'custom', name: 'Custom/Water', path: 'Assets/Shaders/Water.shader', guid: G.customShader, fileID: 4800000, reason: 'a project shader' });
  assert.equal(by.Water.needsShaderPort, true); assert.equal(by.Water.next, 'port_shader');
  assert.deepEqual(by.Water.properties, { albedo_color: 'Color(0, 0.5, 1, 1)', albedo_texture: 'res://Assets/Textures/enemy_albedo.png', roughness: '0.1' });
  assert.deepEqual(by.Water.unmapped, [{ property: '_FoamTex', value: `texture Assets/Textures/${DETAIL}` }, { property: '_NoiseTex', value: `texture guid ${G.gone}` }, { property: '_WaveSpeed', value: '1.5' }, { property: '_DeepColor', value: '(0, 0, 0.2, 1)' }]);
  assert.match(await fs.readFile(by.Water.output, 'utf8'), /^; PORT: custom shader\./m);
  assert.match(by.Mystery.shader.reason, /not a known built-in\/URP\/HDRP shader/);
  assert.equal(by.Toon.shader.reason, 'a Shader Graph asset');
  assert.equal(by.Copy.shader.family, 'urp-lit', 'a project copy is recognised by its Shader "name"');
  assert.equal(by.Copy.needsShaderPort, undefined);
  assert.match(by.Odd.shader.reason, /fileID 12345/);
  assert.deepEqual(r.unmappedProperties, { _DeepColor: 1, _DstBlend: 1, _FoamTex: 1, _NoiseTex: 1, _Parallax: 1, _SrcBlend: 1, _WaveSpeed: 1, _ZWrite: 1 });
  assert.match(r.next, /port_shader on Assets\/Shaders\/Water\.shader/);
});

test('missing textures are reported and written as PORT notes, not as broken references', async () => {
  const root = await project({ 'Assets/Materials/Lost.mat': mat({ name: 'Lost', textures: { _MainTex: tex(G.gone), _BumpMap: tex(G.normal) }, floats: { _BumpScale: 1 } }) });
  const r = await portMaterialTool({ path: path.join(root, 'Assets/Materials/Lost.mat') });
  const m = r.materials[0];
  assert.deepEqual(m.missingTextures, [{ property: '_MainTex', guid: G.gone, wanted: 'albedo_texture' }]);
  assert.equal(m.properties.albedo_texture, undefined);
  assert.equal(m.properties.normal_texture, 'res://Assets/Textures/enemy_normal.png');
  assert.equal(r.counts.texturesMissing, 1);
  assert.equal(m.tres.split('\n').filter(l => l.startsWith('[ext_resource')).length, 1, 'no ext_resource for the missing texture');
  assert.match(m.tres, /load_steps=2 /);
  assert.match(m.tres, new RegExp(`^; PORT: albedo_texture: texture _MainTex \\(guid ${G.gone}\\) was not found`, 'm'));
});

test('older saved-property layouts (first/second) parse to the same material', () => {
  const v2 = ['%YAML 1.1', '--- !u!21 &2100000', 'Material:', '  serializedVersion: 5', '  m_Name: Old', `  m_Shader: {fileID: 46, guid: ${BUILTIN}, type: 0}`, '  m_ShaderKeywords: _EMISSION _NORMALMAP', '  m_SavedProperties:', '    serializedVersion: 2', '    m_TexEnvs:',
    '      data:', '        first:', '          name: _MainTex', '        second:', `          m_Texture: {fileID: 2800000, guid: ${G.albedo}, type: 3}`, '          m_Scale: {x: 2, y: 2}', '          m_Offset: {x: 0, y: 0}',
    '      data:', '        first:', '          name: _BumpMap', '        second:', '          m_Texture: {fileID: 0}', '          m_Scale: {x: 1, y: 1}', '          m_Offset: {x: 0, y: 0}',
    '    m_Floats:', '      data:', '        first:', '          name: _Glossiness', '        second: 0.25', '      data:', '        first:', '          name: _Metallic', '        second: 1',
    '    m_Colors:', '      data:', '        first:', '          name: _Color', '        second: {r: 1, g: 0, b: 0, a: 1}'].join('\n');
  const mid = ['Material:', '  m_Name: Mid', `  m_Shader: {fileID: 46, guid: ${BUILTIN}, type: 0}`, '  m_ShaderKeywords: ', '  m_SavedProperties:', '    serializedVersion: 2', '    m_TexEnvs:',
    '    - first:', '        name: _MainTex', '      second:', `        m_Texture: {fileID: 2800000, guid: ${G.albedo},`, '          type: 3}', '        m_Scale: {x: 2, y: 2}', '        m_Offset: {x: 0, y: 0}',
    '    m_Floats:', '    - first:', '        name: _Glossiness', '      second: 0.25', '    - first:', '        name: _Metallic', '      second: 1',
    '    m_Colors:', '    - first:', '        name: _Color', '      second: {r: 1, g: 0, b: 0, a: 1}'].join('\r\n');
  for (const [text, name, keywords] of [[v2, 'Old', 2], [mid, 'Mid', 0]]) {
    const m = parseUnityMaterial(text);
    assert.equal(m.name, name); assert.equal(m.keywords.size, keywords);
    assert.deepEqual(m.shader, { fileID: 46, guid: BUILTIN });
    assert.deepEqual(m.textures.get('_MainTex'), { guid: G.albedo, fileID: 2800000, scale: [2, 2], offset: [0, 0] }, 'a flow map wrapped over two lines is joined');
    assert.deepEqual([...m.floats], [['_Glossiness', 0.25], ['_Metallic', 1]]);
    assert.deepEqual([...m.colors], [['_Color', [1, 0, 0, 1]]]);
  }
  assert.equal(parseUnityMaterial(v2).textures.get('_BumpMap').guid, null);
});

test('paging, the out folder and write:false', async () => {
  const extra = {};
  for (let i = 0; i < 5; i++) extra[`Assets/Materials/M${i}.mat`] = mat({ name: `M${i}`, floats: { _Glossiness: i / 10 } });
  const root = await project(extra);
  const outDir = path.join(await tempDir('rp-material-out-'), 'godot');
  const r = await portMaterialTool({ path: root, out: outDir, limit: 2, offset: 1 });
  assert.equal(r.out, outDir);
  assert.equal(r.total, 6); assert.equal(r.shown, 2); assert.equal(r.offset, 1); assert.equal(r.truncated, true);
  assert.deepEqual(r.materials.map(m => m.name), ['M0', 'M1']);
  assert.equal(r.counts.written, 6, 'every material is written, the list is what is paged');
  assert.deepEqual((await fs.readdir(path.join(outDir, 'Assets/Materials'))).sort(), ['Enemy.tres', 'M0.tres', 'M1.tres', 'M2.tres', 'M3.tres', 'M4.tres']);
  assert.equal((await fs.readFile(path.join(root, 'Assets/Materials/M0.mat'), 'utf8')), extra['Assets/Materials/M0.mat'], 'originals are untouched');
  const dry = await portMaterialTool({ path: root, write: false, limit: 1 });
  assert.equal(dry.counts.written, 0); assert.match(dry.materials[0].tres, /^\[gd_resource type="StandardMaterial3D"/);
  assert.match(dry.next, /write true/);
  await assert.rejects(portMaterialTool({ path: root, out: path.join(root, 'Assets/Materials/M0.mat') }), e => e.code === 'INVALID_ARGUMENT');
});

test('malformed input: errors with a code, bad files in a folder are skipped', async () => {
  await assert.rejects(portMaterialTool({}), e => e.code === 'INVALID_ARGUMENT');
  await assert.rejects(portMaterialTool({ path: path.join(await tempDir(), 'none.mat') }), e => e.code === 'NOT_FOUND');
  await assert.rejects(portMaterialTool({ path: await tempDir() }), e => e.code === 'NOT_FOUND' && /No \.mat files/.test(e.message));
  const root = await project({
    'Assets/Materials/Binary.mat': Buffer.from([0, 0, 0, 21, 0, 0, 0, 9, 0xff, 0xfe, 0x00, 0x7f]),
    'Assets/Materials/Empty.mat': '',
    'Assets/Materials/Cut.mat': STANDARD.slice(0, STANDARD.indexOf('_BumpMap') + 30),
    'Assets/Materials/Junk.mat': 'Material:\n  m_Name: Junk\n  m_Shader: {fileID: banana, guid: zzz}\n  m_SavedProperties:\n    m_TexEnvs:\n    - _MainTex:\n        m_Texture: {{{{\n        m_Scale: nonsense\n    m_Floats:\n    - _Metallic: NaN\n    - _Glossiness: 1e999\n    - : 4\n    m_Colors:\n    - _Color: {r: x}\n',
  });
  await assert.rejects(portMaterialTool({ path: path.join(root, 'Assets/Materials/Binary.mat') }), e => e.code === 'BAD_FORMAT' && /Force Text/.test(e.message));
  await assert.rejects(portMaterialTool({ path: path.join(root, 'Assets/Materials/Empty.mat') }), e => e.code === 'BAD_FORMAT');
  await assert.rejects(portMaterialTool({ path: root, write: 'yes' }), e => e.code === 'INVALID_ARGUMENT');
  const r = await portMaterialTool({ path: root, write: false });
  assert.deepEqual(r.skipped, [{ path: 'Assets/Materials/Binary.mat', reason: 'not a text-serialized material' }, { path: 'Assets/Materials/Empty.mat', reason: 'not a text-serialized material' }]);
  const by = Object.fromEntries(r.materials.map(m => [m.name, m]));
  assert.deepEqual(r.materials.map(m => m.source), ['Assets/Materials/Cut.mat', 'Assets/Materials/Enemy.mat', 'Assets/Materials/Junk.mat']);
  assert.equal(r.counts.materials, 3, 'the truncated copy still parses as far as it goes');
  assert.deepEqual(by.Junk.properties, { albedo_color: 'Color(0, 0, 0, 1)', metallic: '0', roughness: '1' }, 'non-numbers become 0, never NaN in the .tres');
  assert.equal(by.Junk.shader.family, 'custom');
  assert.ok(!by.Junk.tres.includes('NaN') && !by.Junk.tres.includes('Infinity'));
});

test('a material name cannot steer the output path or break the .tres', async () => {
  const root = await project({ 'Assets/Materials/Evil.mat': mat({ name: '../../evil" = 1\\' }) });
  const outDir = await tempDir('rp-material-out-');
  const r = await portMaterialTool({ path: path.join(root, 'Assets/Materials/Evil.mat'), out: outDir });
  assert.equal(r.materials[0].output, path.join(outDir, 'Assets/Materials/Evil.tres'), 'the output path comes from the file path, not from m_Name');
  assert.ok(r.materials[0].tres.includes('resource_name = "../../evil\\" = 1\\\\"'));
  assert.deepEqual(await fs.readdir(outDir), ['Assets']);
});

test('a keyword list that Unity wrapped onto a second line is read whole', () => {
  const text = mat({ keywords: ['_ALPHAPREMULTIPLY_ON _GLOSSYREFLECTIONS_OFF _METALLICGLOSSMAP _NORMALMAP\n    _EMISSION _ALPHATEST_ON'] });
  const m = parseUnityMaterial(text);
  for (const k of ['_ALPHAPREMULTIPLY_ON', '_NORMALMAP', '_EMISSION', '_ALPHATEST_ON']) assert.ok(m.keywords.has(k), k);
  assert.equal(m.keywords.size, 6);
});
