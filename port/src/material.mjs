// port_material: Unity materials (.mat, YAML text) → Godot 4 StandardMaterial3D (.tres), plus import hints
// for the textures they use (read from the textures' .meta files). Only text assets are read: no binary
// serialization, no shader compilation. What has no StandardMaterial3D equivalent is never dropped silently:
// it is listed as `unmapped` and written into the .tres as `; PORT:` comment lines.
import fs from 'node:fs/promises';
import path from 'node:path';
import { RPError, statOrNull, readAt, walk, toPosix, sha256 } from './util.mjs';
import { workspaceDir, safeJoin, extractionName } from './workspace.mjs';

const MAX_MAT = 8 * 1024 * 1024, MAX_MATERIALS = 5000, MAX_META = 200000;
const cut = (s, n = 300) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}…` : s);

// ------------------------------------------------------------------------------------------------ Unity YAML
/** `{fileID: 2800000, guid: abc, type: 3}` or `{r: 1, g: 0.5, b: 0, a: 1}` → plain object of strings. */
function flowMap(text) {
  const m = /\{([^{}]*)\}/.exec(text ?? '');
  if (!m) return null;
  const out = {};
  for (const part of m[1].split(',')) { const i = part.indexOf(':'); if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim(); }
  return out;
}
const num = (v, fallback = 0) => { const n = Number.parseFloat(v); return Number.isFinite(n) ? n : fallback; };

/**
 * Parse the Material document of a .mat file. Saved properties come in three layouts:
 *   Unity 5.6+      `- _Name: value`                         (list of single-key maps)
 *   Unity 5.0–5.5   `data:` / `first:` / `name: _Name` / `second: value`
 *   in between      `- first:` / `name: _Name` / `second: value`
 * Returns { name, shader, keywords, textures, floats, colors }.
 */
export function parseUnityMaterial(text) {
  if (typeof text !== 'string' || !/^\s*Material:\s*$/m.test(text)) {
    throw new RPError('BAD_FORMAT', 'No "Material:" document: not a text-serialized Unity material. Binary .mat files (Asset Serialization not set to Force Text) are not read.');
  }
  // Unity wraps long flow maps over two lines: join them first.
  const raw = text.split(/\r?\n/), lines = [];
  for (let i = 0; i < raw.length; i++) {
    let line = raw[i];
    for (let joins = 0; line.includes('{') && !line.includes('}') && /,\s*$/.test(line) && i + 1 < raw.length && joins < 8; joins++) line += ` ${raw[++i].trim()}`; // the break is always after a comma
    lines.push(line);
  }
  const start = lines.findIndex(l => /^\s*Material:\s*$/.test(l));
  const mat = { name: null, shader: { fileID: 0, guid: null }, keywords: new Set(), textures: new Map(), floats: new Map(), colors: new Map() };
  let section = null, list = null, pendingName = null, currentTexture = null;
  const setValue = (name, value) => {
    if (!name || !/^[A-Za-z_][\w.]*$/.test(name) || mat.textures.size + mat.floats.size + mat.colors.size > 4000) return;
    if (section === 'm_TexEnvs') { currentTexture = { guid: null, fileID: 0, scale: [1, 1], offset: [0, 0] }; mat.textures.set(name, currentTexture); }
    else if (section === 'm_Colors') { const c = flowMap(value); if (c) mat.colors.set(name, [num(c.r), num(c.g), num(c.b), num(c.a, 1)]); }
    else if (value !== undefined && value !== '') mat.floats.set(name, num(value));
  };
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^--- /.test(line)) break; // next YAML document
    const top = /^ {2}(\w+):\s*(.*)$/.exec(line);
    if (top) {
      section = null; list = null;
      if (top[1] === 'm_Name') mat.name = top[2].replace(/^["']|["']$/g, '');
      else if (top[1] === 'm_Shader') { const s = flowMap(top[2]); if (s) mat.shader = { fileID: num(s.fileID), guid: /^[0-9a-f]{32}$/.test(s.guid ?? '') ? s.guid : null }; }
      else if (top[1] === 'm_ShaderKeywords') { for (const k of top[2].split(/\s+/)) { if (k) mat.keywords.add(k); } list = 'wrapped-keywords'; }
      else if (top[1] === 'm_ValidKeywords') list = 'keywords';
      continue;
    }
    if (list === 'keywords') { const k = /^ {2}- (\S+)\s*$/.exec(line); if (k) { mat.keywords.add(k[1]); continue; } }
    // Unity's YAML writer folds a long plain scalar onto deeper-indented lines: they continue the keyword list.
    if (list === 'wrapped-keywords') {
      if (/^ {3,}\S/.test(line) && !/^\s*(?:- |[\w.]+:(?:\s|$))/.test(line)) { for (const k of line.trim().split(/\s+/)) mat.keywords.add(k); continue; }
      list = null;
    }
    const head = /^ {4}(m_TexEnvs|m_Floats|m_Colors|m_Ints):/.exec(line);
    if (head) { section = head[1] === 'm_Ints' ? 'm_Floats' : head[1]; pendingName = null; currentTexture = null; continue; }
    if (!section) continue;
    const body = line.trim();
    let m;
    if ((m = /^(?:- )?(?:data|first|second):\s*$/.exec(body))) continue; // structure lines of the old layouts
    if ((m = /^name:\s*(\S+)\s*$/.exec(body))) { pendingName = m[1]; if (section === 'm_TexEnvs') setValue(pendingName); continue; }
    if ((m = /^(?:- )?second:\s*(.+)$/.exec(body))) { if (section !== 'm_TexEnvs') setValue(pendingName, m[1]); continue; }
    if (section === 'm_TexEnvs' && currentTexture && (m = /^(m_Texture|m_Scale|m_Offset):\s*(.*)$/.exec(body))) {
      const v = flowMap(m[2]) ?? {};
      if (m[1] === 'm_Texture') { currentTexture.fileID = num(v.fileID); currentTexture.guid = /^[0-9a-f]{32}$/.test(v.guid ?? '') ? v.guid : null; }
      else currentTexture[m[1] === 'm_Scale' ? 'scale' : 'offset'] = [num(v.x, m[1] === 'm_Scale' ? 1 : 0), num(v.y, m[1] === 'm_Scale' ? 1 : 0)];
      continue;
    }
    if ((m = /^- ([A-Za-z_][\w.]*):\s*(.*)$/.exec(body))) setValue(m[1], m[2]);
  }
  return mat;
}

// ------------------------------------------------------------------------------------------------ shaders
const BUILTIN_GUID = '0000000000000000f000000000000000'; // "Resources/unity_builtin_extra": shaders are told apart by fileID
const BUILTIN_SHADERS = {
  46: ['builtin-standard', 'Standard'], 45: ['builtin-standard-specular', 'Standard (Specular setup)'], 7: ['builtin-legacy', 'Legacy Shaders/Diffuse'],
  10750: ['builtin-unlit', 'Unlit/Transparent'], 10751: ['builtin-unlit', 'Unlit/Transparent Cutout'], 10752: ['builtin-unlit', 'Unlit/Texture'], 10755: ['builtin-unlit', 'Unlit/Color'],
};
const PIPELINE_SHADERS = {
  '933532a4fcc9baf4fa0491de14d08ed7': ['urp-lit', 'Universal Render Pipeline/Lit'],
  '650dd9526735d5b46b79224bc6e94025': ['urp-unlit', 'Universal Render Pipeline/Unlit'],
  '8d2bb70cbf9db8d4da26e15b26e74248': ['urp-simple-lit', 'Universal Render Pipeline/Simple Lit'],
  '6e4ae4064600d784cac1e41a9e6f2e59': ['hdrp-lit', 'HDRP/Lit'],
  c4edd00ff2db5b24391a4fcb1762e459: ['hdrp-unlit', 'HDRP/Unlit'],
};
const SHADER_NAMES = {
  Standard: 'builtin-standard', 'Standard (Specular setup)': 'builtin-standard-specular', 'Legacy Shaders/Diffuse': 'builtin-legacy',
  'Unlit/Texture': 'builtin-unlit', 'Unlit/Color': 'builtin-unlit', 'Unlit/Transparent': 'builtin-unlit', 'Unlit/Transparent Cutout': 'builtin-unlit',
  'Universal Render Pipeline/Lit': 'urp-lit', 'Universal Render Pipeline/Unlit': 'urp-unlit', 'Universal Render Pipeline/Simple Lit': 'urp-simple-lit',
  'Lightweight Render Pipeline/Lit': 'urp-lit', 'Lightweight Render Pipeline/Unlit': 'urp-unlit', 'Lightweight Render Pipeline/Simple Lit': 'urp-simple-lit',
  'HDRP/Lit': 'hdrp-lit', 'HDRP/Unlit': 'hdrp-unlit', 'HDRenderPipeline/Lit': 'hdrp-lit', 'HDRenderPipeline/Unlit': 'hdrp-unlit',
};

async function identifyShader(shader, index) {
  if (shader.guid === BUILTIN_GUID) {
    const known = BUILTIN_SHADERS[shader.fileID];
    return known ? { family: known[0], name: known[1] } : { family: 'custom', name: null, reason: `built-in shader fileID ${shader.fileID} is not one this tool maps` };
  }
  if (shader.guid && PIPELINE_SHADERS[shader.guid]) return { family: PIPELINE_SHADERS[shader.guid][0], name: PIPELINE_SHADERS[shader.guid][1] };
  const file = shader.guid ? index.byGuid.get(shader.guid) : null;
  if (!file) return { family: 'custom', name: null, reason: shader.guid ? 'the shader GUID is not a known built-in/URP/HDRP shader and no .meta in the project has it' : 'the material names no shader' };
  let name = null;
  if (/\.shader$/i.test(file.rel)) { try { name = /^\s*Shader\s+"([^"\n]{1,200})"/m.exec((await readAt(file.abs, 0, 8192)).toString('utf8'))?.[1] ?? null; } catch { name = null; } }
  const family = name ? SHADER_NAMES[name] ?? 'custom' : 'custom';
  return { family, name, path: file.rel, ...(family === 'custom' ? { reason: /\.shadergraph$/i.test(file.rel) ? 'a Shader Graph asset' : 'a project shader' } : {}) };
}

// ------------------------------------------------------------------------------------------------ conversion
const f = n => { const v = Number.isFinite(n) ? Number(n.toFixed(6)) : 0; return Object.is(v, -0) ? '0' : String(v); };
const color = c => `Color(${c.map(f).join(', ')})`;
const quote = s => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ')}"`;

/**
 * Map one parsed material to StandardMaterial3D properties.
 * resolve(guid) → { res, rel } for a texture in the project, or null.
 */
function convertMaterial(mat, shader, resolve) {
  const props = [], ext = [], notes = [], used = new Set(), missing = [], slots = [];
  const lit = !/unlit/.test(shader.family), hdrp = shader.family.startsWith('hdrp'), builtin = shader.family.startsWith('builtin');
  const set = (key, value) => props.push([key, value]);
  const float = (...names) => { for (const n of names) if (mat.floats.has(n)) { used.add(n); return mat.floats.get(n); } return undefined; };
  const colour = (...names) => { for (const n of names) if (mat.colors.has(n)) { used.add(n); return mat.colors.get(n); } return undefined; };
  const alias = (...names) => names.forEach(n => used.add(n));
  /** First assigned texture among names → ExtResource reference (or null, with the reason recorded). */
  const texture = (godot, ...names) => {
    for (const n of names) {
      const t = mat.textures.get(n);
      if (!t) continue;
      used.add(n);
      if (!t.guid || t.fileID === 0) continue; // slot exists but nothing is assigned
      const found = resolve(t.guid);
      if (!found) { missing.push({ property: n, guid: t.guid, wanted: godot }); notes.push(`${godot}: texture ${n} (guid ${t.guid}) was not found in the project; assign it by hand.`); return { slot: t, ref: null }; }
      let e = ext.find(x => x.res === found.res);
      if (!e) { e = { res: found.res, id: `${ext.length + 1}_${t.guid.slice(0, 5)}`, rel: found.rel, guid: t.guid }; ext.push(e); }
      slots.push({ property: n, godot, texture: found.rel });
      return { slot: t, ref: `ExtResource("${e.id}")` };
    }
    return null;
  };

  if (mat.name) set('resource_name', quote(mat.name));
  if (!lit) set('shading_mode', '0'); // SHADING_MODE_UNSHADED

  // Transparency: built-in _Mode (0 opaque, 1 cutout, 2 fade, 3 transparent); URP _Surface + _AlphaClip; HDRP _SurfaceType + _AlphaCutoffEnable.
  const mode = builtin ? float('_Mode') : undefined;
  const surface = builtin ? undefined : float('_Surface', '_SurfaceType');
  const clip = float('_AlphaClip', '_AlphaCutoffEnable');
  const cutoff = float('_Cutoff', '_AlphaCutoff');
  const cutout = mode === 1 || clip === 1 || mat.keywords.has('_ALPHATEST_ON') || shader.name === 'Unlit/Transparent Cutout';
  const blended = mode === 2 || mode === 3 || surface === 1 || mat.keywords.has('_ALPHABLEND_ON') || mat.keywords.has('_ALPHAPREMULTIPLY_ON') || mat.keywords.has('_SURFACE_TYPE_TRANSPARENT') || shader.name === 'Unlit/Transparent';
  if (cutout) { set('transparency', '2'); set('alpha_scissor_threshold', f(cutoff ?? 0.5)); } // TRANSPARENCY_ALPHA_SCISSOR
  else if (blended) {
    set('transparency', '1'); // TRANSPARENCY_ALPHA
    // URP _Blend: 0 alpha, 1 premultiply, 2 additive, 3 multiply. HDRP _BlendMode: 0 alpha, 1 additive, 4 premultiply.
    const blend = hdrp ? float('_BlendMode') : float('_Blend');
    const additive = hdrp ? blend === 1 : blend === 2, premultiplied = hdrp ? blend === 4 : blend === 1;
    if (additive) set('blend_mode', '1'); // BLEND_MODE_ADD
    else if (!hdrp && blend === 3) set('blend_mode', '3'); // BLEND_MODE_MUL
    else if (premultiplied) notes.push('Unity blends this material premultiplied; Godot alpha blending is straight alpha, check bright edges.');
    if (mode === 3) notes.push('_Mode = Transparent keeps specular highlights on see-through parts; Godot alpha blending fades them with the surface.');
  }
  // Culling: URP _Cull / HDRP _CullMode use 0 off, 1 front, 2 back. Godot cull_mode: 0 back, 1 front, 2 disabled.
  const cull = float('_Cull', '_CullMode');
  const doubleSided = float('_DoubleSidedEnable');
  if (cull === 0 || doubleSided === 1) set('cull_mode', '2'); else if (cull === 1) set('cull_mode', '1');

  // Albedo. URP/HDRP keep _MainTex/_Color as legacy aliases of _BaseMap/_BaseColor.
  const base = builtin ? colour('_Color') : colour('_BaseColor', '_Color');
  if (!builtin) alias('_Color', '_MainTex');
  if (base) set('albedo_color', color(base));
  const albedo = builtin ? texture('albedo_texture', '_MainTex') : texture('albedo_texture', '_BaseMap', '_BaseColorMap', '_MainTex');
  if (albedo?.ref) set('albedo_texture', albedo.ref);
  const tiling = albedo?.slot ?? mat.textures.get(builtin ? '_MainTex' : '_BaseMap') ?? mat.textures.get('_BaseColorMap');
  if (tiling && (tiling.scale[0] !== 1 || tiling.scale[1] !== 1 || tiling.offset[0] !== 0 || tiling.offset[1] !== 0)) {
    const [sx, sy] = tiling.scale, [ox, oy] = tiling.offset;
    set('uv1_scale', `Vector3(${f(sx)}, ${f(sy)}, 1)`);
    // Unity's V axis points up, Godot's down: v' = v·sy + (1 − sy − oy) gives the same picture.
    set('uv1_offset', `Vector3(${f(ox)}, ${f(1 - sy - oy)}, 0)`);
    notes.push(`Tiling ${f(sx)}×${f(sy)} offset ${f(ox)},${f(oy)} of the base map became uv1_scale/uv1_offset (V flipped); it applies to every texture of the Godot material.`);
  }

  if (lit) {
    if (shader.family === 'builtin-standard-specular') {
      notes.push('Standard (Specular setup): StandardMaterial3D is metallic-workflow only. _SpecColor/_SpecGlossMap are left unmapped; re-author metallic and roughness by eye.');
    } else if (shader.family !== 'builtin-legacy') {
      // Metallic and smoothness. With a metallic map Unity ignores the _Metallic slider (metallic = map R, smoothness = map A × scale).
      const metalMap = texture('metallic_texture', '_MetallicGlossMap', '_MaskMap');
      const metallic = float('_Metallic');
      const usedMask = hdrp && mat.textures.get('_MaskMap')?.guid;
      if (metalMap?.ref) {
        set('metallic', '1'); set('metallic_texture', metalMap.ref); set('metallic_texture_channel', '0'); // TEXTURE_CHANNEL_RED
        if (builtin) alias('_Glossiness');
        const scale = builtin ? float('_GlossMapScale') ?? 1 : float('_Smoothness') ?? 1;
        set('roughness', f(1 - Math.min(1, Math.max(0, scale))));
        notes.push(`${usedMask ? '_MaskMap' : '_MetallicGlossMap'} holds metallic in R and smoothness in A: roughness needs the inverted alpha channel as its own texture (roughness_texture); only the scalar ${f(scale)} was converted.`);
        if (usedMask) notes.push('HDRP _MaskMap also carries ambient occlusion in G and detail mask in B.');
      } else {
        if (metallic !== undefined) set('metallic', f(metallic));
        const smooth = builtin ? float('_Glossiness') : shader.family === 'custom' ? float('_Smoothness', '_Glossiness') : float('_Smoothness');
        if (builtin) alias('_GlossMapScale');
        if (smooth !== undefined) set('roughness', f(1 - Math.min(1, Math.max(0, smooth)))); // roughness = 1 − smoothness
      }
      if (float('_SmoothnessTextureChannel') === 1) notes.push('Smoothness is read from the albedo alpha channel in Unity; Godot needs it inverted in a roughness_texture.');
    }
    // Normal map
    const normal = texture('normal_texture', '_BumpMap', '_NormalMap');
    const normalScale = float('_BumpScale', '_NormalScale');
    if (normal?.ref) { set('normal_enabled', 'true'); set('normal_texture', normal.ref); set('normal_scale', f(normalScale ?? 1)); }
    // Occlusion: Unity samples G, Godot's default channel is R.
    const ao = texture('ao_texture', '_OcclusionMap');
    const aoStrength = float('_OcclusionStrength');
    if (ao?.ref) {
      set('ao_enabled', 'true'); set('ao_texture', ao.ref); set('ao_texture_channel', '1'); // TEXTURE_CHANNEL_GREEN
      if (aoStrength !== undefined && aoStrength !== 1) notes.push(`_OcclusionStrength = ${f(aoStrength)} has no direct StandardMaterial3D property (ao_light_affect is a different control); darken or lighten the map instead.`);
    }
    // Detail maps
    const detailAlbedo = texture('detail_albedo', '_DetailAlbedoMap', '_DetailMap'), detailNormal = texture('detail_normal', '_DetailNormalMap'), detailMask = texture('detail_mask', '_DetailMask');
    if (detailAlbedo?.ref || detailNormal?.ref) {
      set('detail_enabled', 'true');
      if (detailAlbedo?.ref) set('detail_albedo', detailAlbedo.ref);
      if (detailNormal?.ref) set('detail_normal', detailNormal.ref);
      if (detailMask?.ref) set('detail_mask', detailMask.ref);
      notes.push('Unity detail maps tile on their own and blend as multiply ×2; Godot detail uses detail_blend_mode and the material UVs, so check the look.');
    }
  }
  // Emission: built-in/URP need the _EMISSION keyword; HDRP uses _EmissiveColor directly.
  const emissionColor = hdrp ? colour('_EmissiveColor') : colour('_EmissionColor');
  const emissionMap = hdrp ? texture('emission_texture', '_EmissiveColorMap') : (mat.keywords.has('_EMISSION') ? texture('emission_texture', '_EmissionMap') : null);
  const lit3 = emissionColor ? Math.max(emissionColor[0], emissionColor[1], emissionColor[2]) : 0;
  const emissive = lit && (hdrp ? lit3 > 0 || !!emissionMap?.ref : mat.keywords.has('_EMISSION'));
  if (emissive) {
    set('emission_enabled', 'true');
    const c = emissionColor ?? [0, 0, 0, 1];
    // HDR colours above 1 become a unit colour and an energy multiplier.
    if (lit3 > 1) { set('emission', color([c[0] / lit3, c[1] / lit3, c[2] / lit3, 1])); set('emission_energy_multiplier', f(lit3)); }
    else { set('emission', color([c[0], c[1], c[2], 1])); set('emission_energy_multiplier', '1'); }
    if (emissionMap?.ref) { set('emission_texture', emissionMap.ref); set('emission_operator', '1'); } // EMISSION_OP_MULTIPLY: Unity multiplies map × colour
  } else if (!hdrp && lit3 > 0) notes.push('_EmissionColor is set but the _EMISSION keyword is off, so Unity does not emit; emission stays disabled.');
  if (!hdrp && !mat.keywords.has('_EMISSION')) alias('_EmissionMap');

  // Everything else is reported, never dropped. Empty texture slots carry no value and are skipped.
  const unmapped = [];
  for (const [name, t] of mat.textures) if (!used.has(name) && t.guid && t.fileID !== 0) unmapped.push({ property: name, value: `texture ${resolve(t.guid)?.rel ?? `guid ${t.guid}`}` });
  for (const [name, v] of mat.floats) if (!used.has(name)) unmapped.push({ property: name, value: f(v) });
  for (const [name, c] of mat.colors) if (!used.has(name)) unmapped.push({ property: name, value: `(${c.map(f).join(', ')})` });
  return { props, ext, notes, unmapped, missing, slots };
}

function writeTres({ props, ext, notes, unmapped }, shader, source) {
  const out = [ext.length ? `[gd_resource type="StandardMaterial3D" load_steps=${ext.length + 1} format=3]` : '[gd_resource type="StandardMaterial3D" format=3]', ''];
  out.push(`; Converted by ReversePort port_material from ${source.replace(/[\r\n]+/g, ' ')}`);
  out.push(`; Unity shader: ${(shader.name ?? shader.path ?? 'unknown').replace(/[\r\n]+/g, ' ')} (${shader.family})`);
  if (shader.family === 'custom') out.push('; PORT: custom shader. Only the properties with standard names were mapped; port the shader itself with port_shader.');
  out.push('');
  for (const e of ext) out.push(`[ext_resource type="Texture2D" path=${quote(e.res)} id="${e.id}"]`);
  if (ext.length) out.push('');
  out.push('[resource]');
  for (const [key, value] of props) out.push(`${key} = ${value}`);
  if (notes.length || unmapped.length) out.push('');
  for (const n of notes) out.push(`; PORT: ${n.replace(/[\r\n]+/g, ' ')}`);
  for (const u of unmapped) out.push(`; PORT: ${u.property} = ${String(u.value).replace(/[\r\n]+/g, ' ')}`);
  return `${out.join('\n')}\n`;
}

// ------------------------------------------------------------------------------------------------ project index
/** guid → asset, from the first lines of every .meta file (`guid: <32 hex>` is the second line). */
async function indexMetas(root, warnings) {
  const { files, truncated } = await walk(root, { maxFiles: MAX_META * 2, maxDepth: 40 });
  if (truncated) warnings.push(`The project has more files than the ${MAX_META * 2} looked at: some textures may be reported as not found.`);
  const metas = files.filter(f => f.ext === '.meta').slice(0, MAX_META);
  const byGuid = new Map(), present = new Set(files.map(f => f.rel));
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < metas.length; i = next++) {
      const m = metas[i];
      try {
        const guid = /^guid:\s*([0-9a-f]{32})\s*$/m.exec((await readAt(m.abs, 0, 256)).toString('latin1'))?.[1];
        if (guid && !byGuid.has(guid)) { const rel = m.rel.slice(0, -5); byGuid.set(guid, { rel, abs: m.abs.slice(0, -5), meta: m.abs, exists: present.has(rel) }); }
      } catch { /* unreadable .meta: its asset simply stays unresolved */ }
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
  return { byGuid, files, metaCount: metas.length };
}

const WRAP = { 0: 'repeat', 1: 'clamp', 2: 'mirror', 3: 'mirror once' };
const FILTER = { 0: 'point', 1: 'bilinear', 2: 'trilinear' };

/** TextureImporter settings from a texture's .meta → Unity facts and what to set on the Godot side. */
async function textureHints(asset) {
  let text;
  try { text = (await readAt(asset.meta, 0, 256 * 1024)).toString('utf8'); } catch { return { unity: null, godot: [] }; }
  if (!/^TextureImporter:/m.test(text)) return { unity: null, godot: [] };
  const value = key => { const m = new RegExp(`^\\s+${key}:\\s*(-?\\d+)\\s*$`, 'm').exec(text); return m ? Number(m[1]) : undefined; };
  const unity = { sRGB: value('sRGBTexture'), textureType: value('textureType'), wrap: value('wrapU') ?? value('wrapMode'), filter: value('filterMode'), maxSize: value('maxTextureSize'), mipmaps: value('enableMipMap') };
  const godot = [];
  if (unity.textureType === 1) godot.push('Normal map: set Compress > Normal Map to Enable in the Import dock (compress/normal_map=1).');
  else if (unity.sRGB === 0) godot.push('Linear data (sRGB off in Unity): Godot treats a texture as colour only when it is used as albedo or emission, so use it in data slots only (metallic, roughness, AO, masks).');
  if (unity.wrap === 1) godot.push('Clamp wrap: set texture_repeat = false on the material (Godot sets repeat per material, not per texture).');
  else if (unity.wrap === 2 || unity.wrap === 3) godot.push('Mirrored wrap has no StandardMaterial3D setting; it needs a ShaderMaterial with a repeat_mirror… sampler hint, or a tiled texture.');
  if (unity.filter === 0) godot.push('Point filter: set texture_filter = 0 (Nearest) on the material, or 2 for nearest with mipmaps.');
  if (unity.maxSize !== undefined && unity.maxSize > 0 && unity.maxSize < 8192) godot.push(`Max size ${unity.maxSize}: set Process > Size Limit to ${unity.maxSize} in the Import dock (process/size_limit=${unity.maxSize}).`);
  if (unity.mipmaps === 0) godot.push('Mipmaps off: leave Mipmaps > Generate off in the Import dock (mipmaps/generate=false).');
  else if (unity.mipmaps === 1) godot.push('Mipmaps on: turn Mipmaps > Generate on in the Import dock (mipmaps/generate=true).');
  return {
    unity: { sRGB: unity.sRGB === undefined ? null : unity.sRGB === 1, type: unity.textureType === 1 ? 'normal map' : unity.textureType === 0 ? 'default' : unity.textureType === undefined ? null : `type ${unity.textureType}`, wrap: WRAP[unity.wrap] ?? null, filter: FILTER[unity.filter] ?? null, maxSize: unity.maxSize ?? null, mipmaps: unity.mipmaps === undefined ? null : unity.mipmaps === 1 },
    godot,
  };
}

/** The Unity project root for a path: the folder that holds `Assets`. */
async function projectRoot(start) {
  let dir = start;
  for (let i = 0; i < 16; i++) {
    if (path.basename(dir) === 'Assets') return path.dirname(dir);
    if ((await statOrNull(path.join(dir, 'Assets')))?.isDirectory()) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function page(items, limit, offset) {
  const max = Number.isFinite(limit) ? Math.min(500, Math.max(1, Math.floor(limit))) : 50;
  const from = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  const shown = items.slice(from, from + max);
  return { total: items.length, shown: shown.length, offset: from, ...(from + shown.length < items.length ? { truncated: true } : {}), items: shown };
}

/** port_material: convert Unity .mat files to Godot StandardMaterial3D .tres files and report texture import hints. */
export async function portMaterialTool({ path: input, out, write = true, limit, offset } = {}) {
  if (typeof input !== 'string' || !input.trim()) throw new RPError('INVALID_ARGUMENT', 'Give path: a Unity .mat file or a Unity project folder (the one that holds Assets).');
  if (typeof write !== 'boolean') throw new RPError('INVALID_ARGUMENT', 'write must be true or false.');
  const abs = path.resolve(input);
  const st = await statOrNull(abs);
  if (!st) throw new RPError('NOT_FOUND', `Not found: ${abs}`);
  const single = st.isFile();
  if (!single && !st.isDirectory()) throw new RPError('INVALID_ARGUMENT', `Not a file or folder: ${abs}`);
  if (single && st.size > MAX_MAT) throw new RPError('TOO_LARGE', 'A .mat over 8 MiB is not a text material; give the .mat file itself.');
  const warnings = [], skipped = [];
  const root = (await projectRoot(single ? path.dirname(abs) : abs)) ?? (single ? path.dirname(abs) : abs);
  const index = await indexMetas(root, warnings);
  let mats = single ? [{ abs, rel: toPosix(path.relative(root, abs)), size: st.size }] : index.files.filter(f => f.ext === '.mat' && (abs === root || f.abs.startsWith(abs + path.sep)));
  if (!single && !mats.length) throw new RPError('NOT_FOUND', `No .mat files under ${abs}. Give a Unity project (with Assets/) or a .mat file; materials embedded in models (.fbx) or in built asset bundles are not read here.`);
  if (mats.length > MAX_MATERIALS) { warnings.push(`${mats.length} materials found: only the first ${MAX_MATERIALS} were converted. Run port_material on sub-folders for the rest.`); mats = mats.slice(0, MAX_MATERIALS); }

  const resolve = guid => { const a = index.byGuid.get(guid); return a ? { res: `res://${a.rel}`, rel: a.rel, asset: a } : null; };
  const outDir = !write ? null : out ? path.resolve(out) : await workspaceDir('materials', extractionName(abs, sha256(Buffer.from(abs))));
  if (outDir && out) {
    const existing = await statOrNull(outDir);
    if (existing && !existing.isDirectory()) throw new RPError('INVALID_ARGUMENT', `out must be a folder for the .tres files: ${outDir}`);
  }
  const results = [], byFamily = {}, histogram = new Map(), textureUse = new Map(), missingGuids = new Set();
  let written = 0;
  for (const file of mats) {
    let mat;
    try {
      if (file.size > MAX_MAT) throw new RPError('TOO_LARGE', 'over 8 MiB');
      mat = parseUnityMaterial(await fs.readFile(file.abs, 'utf8'));
    } catch (e) {
      if (single) throw e;
      if (skipped.length < 50) skipped.push({ path: file.rel, reason: e.code === 'BAD_FORMAT' ? 'not a text-serialized material' : cut(e.message, 120) });
      continue;
    }
    const shader = await identifyShader(mat.shader, index);
    const converted = convertMaterial(mat, shader, resolve);
    const custom = shader.family === 'custom';
    const tres = writeTres(converted, shader, file.rel);
    byFamily[shader.family] = (byFamily[shader.family] ?? 0) + 1;
    for (const u of converted.unmapped) histogram.set(u.property, (histogram.get(u.property) ?? 0) + 1);
    for (const e of converted.ext) { if (!textureUse.has(e.guid)) textureUse.set(e.guid, { guid: e.guid, rel: e.rel, usedBy: 0, slots: new Set() }); textureUse.get(e.guid).usedBy++; }
    for (const s of converted.slots) for (const t of textureUse.values()) if (t.rel === s.texture) t.slots.add(s.godot);
    for (const m of converted.missing) missingGuids.add(m.guid);
    let output = null;
    if (outDir) {
      // The .tres keeps the material's place in the project so res:// paths line up when Assets is copied over.
      const rel = `${single && file.rel.startsWith('..') ? path.basename(file.rel, '.mat') : file.rel.replace(/\.mat$/i, '')}.tres`;
      try {
        output = safeJoin(outDir, rel);
        await fs.mkdir(path.dirname(output), { recursive: true });
        await fs.writeFile(output, tres);
        written++;
      } catch (e) {
        if (e.code !== 'UNSAFE_PATH') throw e;
        output = null;
        if (skipped.length < 50) skipped.push({ path: file.rel, reason: 'unsafe output path' });
      }
    }
    results.push({
      name: cut(mat.name ?? path.basename(file.rel, '.mat'), 120), source: file.rel,
      shader: { family: shader.family, name: shader.name ?? null, ...(shader.path ? { path: shader.path } : {}), guid: mat.shader.guid, fileID: mat.shader.fileID, ...(shader.reason ? { reason: shader.reason } : {}) },
      output,
      properties: Object.fromEntries(converted.props.filter(([k]) => k !== 'resource_name').map(([k, v]) => [k, v.startsWith('ExtResource') ? `res://${converted.ext.find(e => v.includes(`"${e.id}"`))?.rel}` : v])),
      textures: converted.slots,
      ...(converted.missing.length ? { missingTextures: converted.missing } : {}),
      unmapped: converted.unmapped.slice(0, 40), ...(converted.unmapped.length > 40 ? { unmappedTotal: converted.unmapped.length } : {}),
      ...(converted.notes.length ? { notes: converted.notes.slice(0, 12) } : {}),
      ...(custom ? { needsShaderPort: true, next: 'port_shader' } : {}),
      ...(single || !write ? { tres: cut(tres, 8000) } : {}),
    });
  }
  const textures = [];
  for (const t of [...textureUse.values()].sort((a, b) => a.rel.localeCompare(b.rel)).slice(0, 200)) {
    const asset = index.byGuid.get(t.guid);
    const hints = await textureHints(asset);
    textures.push({ path: t.rel, res: `res://${t.rel}`, guid: t.guid, exists: asset.exists, usedBy: t.usedBy, usedAs: [...t.slots].sort(), ...(hints.unity ? { unity: hints.unity } : {}), godot: hints.godot });
  }
  const { items, ...paging } = page(results, limit, offset);
  const answer = {
    kind: 'unity-materials', path: abs, projectRoot: root, ...(outDir ? { out: outDir } : {}),
    counts: { materials: results.length, written, needShaderPort: results.filter(r => r.needsShaderPort).length, texturesReferenced: textureUse.size, texturesMissing: missingGuids.size + textures.filter(t => !t.exists).length, metaFilesIndexed: index.metaCount },
    byShaderFamily: byFamily,
    unmappedProperties: Object.fromEntries([...histogram.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 25)),
    ...paging, materials: items,
    textures: { total: textureUse.size, ...(textureUse.size > textures.length ? { truncated: true } : {}), items: textures },
    ...(skipped.length ? { skipped } : {}),
    ...(warnings.length ? { warnings } : {}),
    note: 'Texture paths assume the Unity Assets folder is copied into the Godot project as res://Assets. `; PORT:` lines in each .tres list what was not mapped; Godot drops comments when it re-saves the file, so read them first.',
  };
  const custom = results.find(r => r.needsShaderPort && /\.shader$/i.test(r.shader.path ?? '')) ?? results.find(r => r.needsShaderPort && r.shader.path) ?? results.find(r => r.needsShaderPort);
  answer.next = custom ? `Call port_shader on ${custom.shader.path ?? `the custom shader of ${custom.name}`} to port the shader; its material then becomes a ShaderMaterial.`
    : write ? 'Copy the .tres files and the Assets textures into the Godot project, then apply the import hints under textures.' : 'Call port_material again with write true to save the .tres files.';
  return answer;
}
