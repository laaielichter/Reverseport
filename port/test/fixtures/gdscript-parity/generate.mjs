// Writes cases/generated.gd: random but reproducible expressions over ints, floats and vectors.
// node generate.mjs, then record.gd in Godot (see record.gd) to renew golden.json.
import fs from 'node:fs';
let state = 20261226;
const rnd = n => { state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d); state = Math.imul(state ^ (state >>> 12), 0x297a2d39) ^ (state >>> 15); return (state >>> 0) % n; };
const pick = a => a[rnd(a.length)];
const INTS = ['a', 'b', 'c', 'd', 'e'], FLOATS = ['p', 'q', 'r', 's'], VECS = ['u', 'v', 'w'];
const int = d => (d <= 0 ? pick([...INTS, String(rnd(100)), String(rnd(100000))]) : pick([
  () => `(${int(d - 1)} ${pick(['+', '-', '*'])} ${int(d - 1)})`, () => `(${int(d - 1)} ${pick(['+', '-', '*'])} ${int(d - 1)})`,
  () => `${int(d - 1)} / ${pick(['7', '3', 'b', '-5'])}`, () => `${pick(['a', 'c', 'd'])} % ${pick(['7', 'b', '-5'])}`,
  () => `(${int(d - 1)} ${pick(['&', '|', '^'])} ${int(d - 1)})`, () => `(${int(d - 1)} & 0xffff) ${pick(['<<', '>>'])} ${rnd(20)}`,
  () => `-${pick(INTS)}`, () => `~${pick(INTS)}`, () => `absi(${int(d - 1)})`, () => `mini(${int(d - 1)}, ${int(d - 1)})`, () => `int(${float(d - 1)})`,
  () => `posmod(${int(d - 1)}, 9)`, () => `(${int(d - 1)} if ${bool(d - 1)} else ${int(d - 1)})`,
])());
const float = d => (d <= 0 ? pick([...FLOATS, '0.5', '2.25', `${rnd(50)}.0`]) : pick([
  () => `(${float(d - 1)} ${pick(['+', '-', '*'])} ${float(d - 1)})`, () => `(${float(d - 1)} ${pick(['+', '-', '*'])} ${pick(INTS)})`, () => `(${pick(INTS)} ${pick(['+', '-', '*'])} ${float(d - 1)})`,
  () => `${float(d - 1)} / ${pick(['3', '1.5', 'q', 'b'])}`, () => `-${pick(FLOATS)}`, () => `floor(${float(d - 1)})`, () => `round(${float(d - 1)})`, () => `snapped(${float(d - 1)}, 0.25)`,
  () => `clampf(${float(d - 1)}, -3.0, 40)`, () => `lerp(${float(d - 1)}, ${float(d - 1)}, 0.3)`, () => `fposmod(${float(d - 1)}, 7.5)`, () => `move_toward(${float(d - 1)}, 4.0, 1.5)`, () => `wrapf(${float(d - 1)}, -2.0, 5.0)`,
  () => `${vec(d - 1)}.${pick(['x', 'y', 'z'])}`, () => `${vec(d - 1)}.dot(${pick(VECS)})`, () => `${vec(d - 1)}.length()`, () => `absf(${float(d - 1)})`,
])());
const vec = d => (d <= 0 ? pick(VECS) : pick([
  () => `(${vec(d - 1)} ${pick(['+', '-', '*'])} ${vec(d - 1)})`, () => `(${vec(d - 1)} * ${float(d - 1)})`, () => `(${pick(FLOATS)} * ${vec(d - 1)})`, () => `(${vec(d - 1)} / ${pick(['3', '1.5', 'b'])})`, () => `(-${pick(VECS)})`,
  () => `${vec(d - 1)}.cross(${pick(VECS)})`, () => `${vec(d - 1)}.normalized()`, () => `${vec(d - 1)}.lerp(${pick(VECS)}, 0.4)`, () => `Vector3(${float(d - 1)}, ${pick(INTS)}, ${float(d - 1)})`, () => `${vec(d - 1)}.limit_length(5)`, () => `${vec(d - 1)}.floor()`, () => `${vec(d - 1)}.move_toward(${pick(VECS)}, 0.7)`,
])());
const bool = d => (d <= 0 ? pick(['a > b', 'p < q', 'c == 7', 'u == v']) : pick([
  () => `(${int(d - 1)} ${pick(['<', '>', '==', '!=', '<=', '>='])} ${int(d - 1)})`, () => `(${float(d - 1)} ${pick(['<', '>', '<=', '>='])} ${float(d - 1)})`, () => `(${bool(d - 1)} ${pick(['and', 'or'])} ${bool(d - 1)})`, () => `(not ${bool(d - 1)})`,
])());
const N = 700, SIZE = 50;
let out = `extends RefCounted
## Written by generate.mjs: ${N} random expressions over ints, floats and vectors.

var a := 17
var b := -6
var c := 7
var d := 123456789
var e := 4294967311
var p := 3.7
var q := -0.8
var r := 1234.5625
var s := 0.1
var u := Vector3(1.5, -2, 0.1)
var v := Vector3(-0.3, 7, 12.25)
var w := Vector3(100.7, 0.001, -3)

func run(t) -> void:
`;
for (let i = 0; i < N / SIZE; i++) out += `\tpart_${i + 1}(t)\n`;
for (let i = 0; i < N; i++) {
  if (i % SIZE === 0) out += `\nfunc part_${i / SIZE + 1}(t) -> void:\n`;
  out += `\tt.check("${i + 1}", ${pick([int, float, float, vec, vec, bool])(1 + rnd(4))})\n`;
}
fs.writeFileSync(new URL('./cases/generated.gd', import.meta.url), out);
