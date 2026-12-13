// Read-only path portability inventory. Symbolic links are listed, never traversed.
import fs from 'node:fs/promises';
import path from 'node:path';
import { IGNORED_DIRS, IGNORED_DIRS_BESIDE, requireDir } from './util.mjs';
import { pickSections } from './local-evidence.mjs';
export const PORTABILITY_SECTIONS = ['case', 'unicode', 'windows', 'length', 'links'];
export async function portabilityTool({ path: input, section = 'all', maxPath = 240, maxEntries = 20000, offset = 0, limit = 20 } = {}) {
  const root = await requireDir(input), canonicalRoot = await fs.realpath(root), out = Object.fromEntries(PORTABILITY_SECTIONS.map(s => [s, []]));
  const caseNames = new Map(), unicodeNames = new Map(), skipped = [], unreadable = [];
  let examined = 0, truncated = false;
  const add = (map, key, rel) => { if (!map.has(key)) map.set(key, []); map.get(key).push(rel); };
  async function visit(dir, depth) {
    if (depth > 64) { skipped.push({ path: path.relative(root, dir), reason: 'depth-limit' }); return; }
    let entries; try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch(e) { unreadable.push({ path: path.relative(root, dir), code: e.code }); return; }
    entries.sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const names = new Set(entries.map(e => e.name));
    for (const e of entries) {
      if (examined >= maxEntries) { truncated = true; return; }
      const abs = path.join(dir, e.name), rel = path.relative(root, abs).split(path.sep).join('/');
      if (e.isDirectory() && (IGNORED_DIRS.has(e.name) || IGNORED_DIRS_BESIDE[e.name]?.some(n => names.has(n)))) { skipped.push({ path: rel, reason: 'generated-or-cache-directory' }); continue; }
      examined++;
      add(caseNames, rel.toLowerCase(), rel); add(unicodeNames, rel.normalize('NFC'), rel);
      const findings = [];
      if (/[<>:"\\|?*\x00-\x1f]/.test(e.name)) findings.push('windows-invalid-character');
      if (/[. ]$/.test(e.name)) findings.push('windows-trailing-dot-or-space');
      if (/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(e.name)) findings.push('windows-reserved-name');
      if (findings.length) out.windows.push({ path: rel, findings });
      if (rel.length > maxPath || e.name.length > 255) out.length.push({ path: rel, relativeUtf16Units: rel.length, componentUtf16Units: e.name.length, threshold: maxPath });
      if (e.isSymbolicLink()) {
        let target = null, status = 'unknown';
        try {
          target = await fs.readlink(abs);
          const resolved = await fs.realpath(abs), relative = path.relative(canonicalRoot, resolved);
          status = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? 'outside-project' : 'inside-project';
        } catch(e) { status = e.code === 'ENOENT' ? 'broken' : e.code === 'ELOOP' ? 'cycle' : 'unreadable'; }
        out.links.push({ path: rel, target, status });
      } else if (e.isDirectory()) await visit(abs, depth + 1);
      if (truncated) return;
    }
  }
  await visit(root, 0);
  out.case = [...caseNames.values()].filter(v => v.length > 1).map(paths => ({ paths, reason: 'case-insensitive-name-collision' }));
  out.unicode = [...unicodeNames.values()].filter(v => v.length > 1).map(paths => ({ paths, reason: 'NFC-name-collision' }));
  return { source: { root, canonicalRoot }, coverage: { examined, truncated, skipped: pickSections({ skipped }, 'skipped', offset, limit).skipped, unreadable: pickSections({ unreadable }, 'unreadable', offset, limit).unreadable }, limitations: ['Paths only: source-code references are not rewritten.', 'Case check uses Unicode lowercase, not every filesystem collation rule.', 'Length uses relative UTF-16 units; destination root and platform long-path settings remain caller responsibilities.', 'Symlinks are resolved for classification but directory links are never traversed.'], sections: pickSections(out, section, offset, limit) };
}
