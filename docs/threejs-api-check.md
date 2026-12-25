# Check three.js code against the release it targets

three.js publishes a release about once a month and removes old names. A model that learned from many years of examples
mixes them: `Geometry` (gone since r125), `outputEncoding` (gone since r162), or an import path that never existed.
`re_apicheck` finds those names before you open the page.

```bash
reverseport apicheck ./src
reverseport apicheck ./src/main.ts --engine three@0.160
```

The release comes from `--engine`, else from the installed `three` package, else from `package.json`, else the newest one
in the table. The table covers r105 to r188 and is built from the published packages.

| Finding                                             | Example                                                                             |
| --------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `removed-export`, `removed-member`, `removed-addon` | `renderer.outputEncoding` → `outputColorSpace`, `BoxBufferGeometry` → `BoxGeometry` |
| `unknown-export`                                    | `import { OrbitControls } from 'three'` → the addon path it lives in                |
| `unknown-addon`                                     | `three/addons/geometry/…` → `three/addons/geometries/…`                             |
| `unknown-member`                                    | `renderer.setSizes()` → `setSize`                                                   |
| `unknown-parameter`                                 | `new MeshStandardMaterial({ roughnes: 0.4 })` → `roughness`                         |
| `too-new`                                           | `BatchedMesh` in a project on r150                                                  |
| `webgpu-only`                                       | `WebGPURenderer` imported from `three` instead of `three/webgpu`                    |

It reads `.js`, `.ts`, `.jsx`, `.tsx`, `.vue`, `.svelte` and `.html`.

## How it was checked

- The addon files that ship with three.js were checked against their own release. r124, r130, r140, r150, r160 and r188
  (251 to 426 files each) gave no findings. r170 gave 29 and r180 gave 6, all `webgpu-only`: those addons rely on a
  bundler that maps `three` to `three/webgpu`.
- 619 removed members were looked up in the source of the release after the one they were last seen in. None was still
  there.

## Limits

- A member is checked only when the class is visible in the file: `new THREE.Mesh()`, `mesh: THREE.Mesh`, or a class
  field. Other values are skipped, not guessed. Type annotations make more code checkable.
- Your own fields on three.js objects are not reported when the file also sets them.
- The nodes system (`three/tsl`, `three/webgpu`) is not covered.
- Names only: a function that kept its name and changed its behaviour is not found. The
  [migration guide](https://github.com/mrdoob/three.js/wiki/Migration-Guide) lists those.
