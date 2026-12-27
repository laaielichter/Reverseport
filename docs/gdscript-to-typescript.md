# Turn GDScript into TypeScript for three.js

`port_draft` translates a GDScript file to TypeScript that runs next to three.js. The translated code stands on
`godot.ts`, one file without dependencies that ReversePort writes into your project. It keeps the rules in which
GDScript and JavaScript differ, so a port can be compared with the original number by number.

The result is a draft. Lines that need a decision carry a `PORT:` comment, and a unit of a plan stays `partial` until
someone has reviewed it and sent it with `port_write`.

## Translate

One file:

```sh
npx reverseport draft --file player.gd --to threejs --out src/player.ts
```

A whole project, scripts and scenes:

```sh
npx reverseport plan my-game --to threejs --output my-game-web
npx reverseport draft <planId> --all
npx reverseport port-scene <planId>      # repeat until every scene is converted
cd my-game-web && npm install && npm run dev
```

The plan writes these files next to your ported code:

| File                        | What it does                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| `src/engine/godot.ts`       | Godot's values, nodes, signals, timers, tweens, input, random numbers and frame order                   |
| `src/engine/godot-three.ts` | `GodotBridge`: makes the nodes for the converted scenes, runs the frames, moves the three.js objects    |
| `src/scripts.ts`            | Generated: which script, scene, autoload and key belongs to which name. Written again after every draft |

## What it takes care of

| GDScript                                                 | A line-by-line port in JavaScript | The draft                                       |
| -------------------------------------------------------- | --------------------------------- | ----------------------------------------------- |
| `7 / 2` is `3`                                           | `3.5`                             | `gd.idiv(7, 2)`, chosen by type                 |
| `seed * 1103515245 + 12345` is exact in 64 bits          | loses digits above 2^53           | exact 64-bit functions where the size needs it  |
| `var b = a; b.x = 1` leaves `a` alone                    | both change                       | vectors are values: `b = b.with('x', 1)`        |
| `Vector3` holds 32-bit floats                            | 64-bit floats drift away          | 32-bit floats                                   |
| `[1, 2] == [1, 2]`, `grid[Vector2i(3, 4)]`               | compares references               | compares contents                               |
| a lambda keeps the value a variable had when it was made | sees later changes                | copies it                                       |
| `await` continues inside `emit()`                        | continues later                   | continues inside `emit()`                       |
| children are ready before their parent                   | your own order                    | the order of Godot, also for timers and removal |
| `seed(7)` always gives the same world                    | another generator                 | the same numbers (PCG32)                        |
| `sort_custom()` leaves equal items in a fixed order      | another order                     | the same order                                  |
| `break` in a `match` leaves the loop                     | leaves the `switch`               | leaves the loop                                 |

Types come from the declarations, from how a variable is used, from the scenes and from the other scripts of the
project. When the type decides the result and cannot be known, the line is marked:

```ts
this.free = gd.div(x, 2); // PORT: division: the types are not known here, and int / int drops the fraction in GDScript; the draft divides as floats
```

Adding a type to the GDScript (`x: int`) and drafting again removes such a mark.

## What was measured

`port/test/fixtures/gdscript-parity` holds GDScript cases that Godot 4.8 (stable, Linux x86_64) ran and recorded bit
for bit. `npm run test:port` translates the same scripts, runs them in Node.js and compares every value.

| Compared with Godot 4.8                                                                 | Values | Exactly equal | Within rounding | Different |
| --------------------------------------------------------------------------------------- | -----: | ------------: | --------------: | --------: |
| 700 generated expressions over ints, floats and vectors                                 |    700 |           700 |               0 |         0 |
| Language, text, collections, random numbers, a generated world                          |    144 |           144 |               0 |         0 |
| Vectors and transforms                                                                  |     26 |            23 |               3 |         0 |
| Order of callbacks, timers, deferred calls and removal over 40 frames                   |     54 |            54 |               0 |         0 |
| A vehicle, a turret and a chase camera driven by input over 40 frames                   |    124 |            52 |              72 |         0 |
| Keys and mouse buttons as events, actions and polling, over 40 frames                   |     62 |            62 |               0 |         0 |
| 48 tween curves, sequences, parallel steps, loops and stopping, over 40 frames          |     50 |            32 |              18 |         0 |
| A scene with instances, signals and nodes made at run time: 13 moments within 90 frames |    218 |           163 |              55 |         0 |

A row of the vehicle holds several numbers; it counts as exact only when all of them are. "Within rounding" is where
`sin()` and `cos()` round their last bit differently, at most 4.2e-7 of the size of the value; in the steep curves of a
tween, which Godot works out with 32-bit floats, at most 7.9e-6. The scene was also run on the real three.js r180: its world matrices match Godot's `global_transform`.

The test also breaks the runtime on purpose in 22 ways, such as a division that keeps its fraction or a timer that
fires a frame early. The comparison has to notice every one of them.

Robustness was tried on the [official Godot demo projects](https://github.com/godotengine/godot-demo-projects): all
462 scripts of its 140 projects are translated without a crash and without an unreadable line. 71% of their statements
came through without a mark. Of the 462 files, 461 pass the strict TypeScript compiler; the other one returns text
from a function that its own source declares as `void`. Those demos were compiled, not played: most need engine parts
that the runtime does not have.

To renew the recording with your own Godot: `port/test/fixtures/gdscript-parity/record.sh /path/to/godot`.

## What is not there yet

- **Physics.** `move_and_slide()`, collisions, areas and ray casts. The nodes exist as places in the tree; use a
  library such as Rapier and call it from `_physics_process()`.
- **2D nodes and user interface**: `Control`, `Label`, `Sprite2D`, `Node2D`.
- **Animation players, sound and particles.** `AnimationPlayer` and `AudioStreamPlayer` calls are marked.
- **Controllers and touch.** Keys, mouse and input actions work, with the keys and buttons of your project settings.
  A tween can move numbers, vectors and colors, not whole transforms.
- **Files, networking, threads** and other services such as `OS`, `FileAccess` and `DisplayServer`.

Each of these gets a `PORT:` comment that names the missing part. When the code reaches it anyway, it stops with that
name instead of going on with a wrong value.

Three differences cannot be seen in the source and are not marked: JavaScript has one number type, so `1` and `1.0`
are the same dictionary key and array element; text of an untyped list writes `1.0` as `1`; and a script error stops
the port, where Godot leaves that function and goes on.
