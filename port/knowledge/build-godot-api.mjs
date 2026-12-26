// Builds apis/godot-<version>.json, the names re_apicheck knows, from the engine itself:
//   godot --headless --dump-extension-api        (writes extension_api.json)
//   node port/knowledge/build-godot-api.mjs extension_api.json
// Names only: classes with their parent, methods, properties, signals and constants. No descriptions.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export function apiSnapshot(api) {
  const { version_major: major, version_minor: minor, version_status: status } = api.header;
  if (status !== 'stable') throw new Error(`This is Godot ${major}.${minor} ${status}; a snapshot needs a stable release.`);
  const names = list => [...new Set((list ?? []).map(x => x.name))].sort();
  const values = enums => (enums ?? []).flatMap(e => e.values.map(v => v.name));
  const classes = {};
  for (const c of [...api.classes, ...api.builtin_classes]) {
    const builtin = api.builtin_classes.includes(c);
    classes[c.name] = {
      inherits: c.inherits ?? null, ...(builtin ? { builtin: true } : {}),
      methods: names(c.methods), properties: names(builtin ? c.members : c.properties).filter(n => !n.includes('/')), signals: names(c.signals),
      constants: [...new Set([...(c.constants ?? []).map(k => k.name), ...values(c.enums)])].sort(),
    };
  }
  return {
    version: `${major}.${minor}`,
    classes: Object.fromEntries(Object.entries(classes).sort(([a], [b]) => (a < b ? -1 : 1))),
    global_enums: [...new Set([...api.global_enums.map(e => e.name), ...values(api.global_enums), ...(api.global_constants ?? []).map(c => c.name)])].sort(),
    utility_functions: names(api.utility_functions),
    singletons: Object.fromEntries(api.singletons.map(s => [s.name, s.type]).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const snapshot = apiSnapshot(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')));
  const file = new URL(`./apis/godot-${snapshot.version}.json`, import.meta.url);
  fs.writeFileSync(file, `${JSON.stringify(snapshot)}\n`);
  console.log(`${fileURLToPath(file)}: ${Object.keys(snapshot.classes).length} classes`);
}
