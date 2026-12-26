// Godot semantics for ported GDScript, in one file without dependencies. Written by ReversePort (port_draft).
//
// Why this exists: GDScript and JavaScript disagree in ways no compiler reports. 7 / 2 is 3, vectors are values and
// their components are 32-bit floats, a child is ready before its parent, "await" continues inside emit(), a seeded
// random sequence always gives the same world. The classes below keep those rules, so a port can be compared with the
// original number by number. godot-three.ts connects the nodes to three.js.
//
// Vectors, colors, bases and transforms are immutable here: "v.x = 1" in GDScript is written v = v.with('x', 1).
// The math follows Godot Engine (MIT, godotengine.org/license); the random numbers follow PCG32 (pcg-random.org).

const f32 = Math.fround;
const EPS = 0.00001;

/** A script error: what Godot prints in red. The port stops here instead of going on with a wrong value. */
export class GodotError extends Error {}
const fail = (message: string): never => { throw new GodotError(message); };

// ------------------------------------------------------------------------------------------------ whole numbers
// A GDScript int has 64 bits, a JavaScript number is exact up to 2^53. These functions give the exact 64-bit result:
// a number when it fits, otherwise a bigint that the next one of them accepts.
const fit = (b: bigint): number => { const v = BigInt.asIntN(64, b); return (v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v) as number; };
const small = (a: number, b: number) => typeof a === 'number' && typeof b === 'number';
const inInt32 = (a: number) => a === (a | 0);
export const big = (digits: string): number => fit(BigInt(digits));
export function iadd(a: number, b: number): number { if (small(a, b)) { const r = a + b; if (Number.isSafeInteger(r)) return r; } return fit(BigInt(a) + BigInt(b)); }
export function isub(a: number, b: number): number { if (small(a, b)) { const r = a - b; if (Number.isSafeInteger(r)) return r; } return fit(BigInt(a) - BigInt(b)); }
export function imul(a: number, b: number): number { if (small(a, b)) { const r = a * b; if (Number.isSafeInteger(r)) return r + 0; } return fit(BigInt(a) * BigInt(b)); }
export function ineg(a: number): number { return typeof a === 'number' ? 0 - a : fit(-BigInt(a)); }
/** int / int: the fraction is dropped. */
export function idiv(a: number, b: number): number {
  if (b == 0) fail('Division by zero error in operator \'/\'.');
  return small(a, b) ? Math.trunc(a / b) + 0 : fit(BigInt(a) / BigInt(b));
}
/** int % int: the sign follows the left side. */
export function imod(a: number, b: number): number {
  if (b == 0) fail('Modulo by zero error in operator \'%\'.');
  return small(a, b) ? a % b + 0 : fit(BigInt(a) % BigInt(b));
}
export function ipow(a: number, b: number): number { return b < 0 ? toInt(Math.pow(Number(a), Number(b))) : fit(BigInt(a) ** BigInt(b)); }
export function band(a: number, b: number): number { return small(a, b) && inInt32(a) && inInt32(b) ? a & b : fit(BigInt(a) & BigInt(b)); }
export function bor(a: number, b: number): number { return small(a, b) && inInt32(a) && inInt32(b) ? a | b : fit(BigInt(a) | BigInt(b)); }
export function bxor(a: number, b: number): number { return small(a, b) && inInt32(a) && inInt32(b) ? a ^ b : fit(BigInt(a) ^ BigInt(b)); }
export function bnot(a: number): number { return isub(-1, a); }
const shift = (n: number) => BigInt(n) & 63n;
export function shl(a: number, b: number): number { return fit(BigInt(a) << shift(b)); }
export function shr(a: number, b: number): number { return fit(BigInt(a) >> shift(b)); }
/** What an int variable stores when it is given another number, a bool or a text. */
export function toInt(x: any): number {
  if (typeof x === 'number') return Number.isFinite(x) ? Math.trunc(x) + 0 : fail(`cannot store ${x} in an int`);
  if (typeof x === 'bigint') return fit(x);
  if (typeof x === 'boolean') return x ? 1 : 0;
  if (typeof x === 'string') return S.to_int(x);
  if (x === null || x === undefined) return fail('cannot convert null to an int');
  return fail(`cannot convert ${str(x)} to an int`);
}
export function toFloat(x: any): number {
  if (typeof x === 'number') return x;
  if (typeof x === 'bigint') return Number(x);
  if (typeof x === 'boolean') return x ? 1 : 0;
  if (typeof x === 'string') return S.to_float(x);
  return fail(`cannot convert ${str(x)} to a float`);
}

// ------------------------------------------------------------------------------------------------ math functions
export const PI = Math.PI, TAU = 2 * Math.PI;
type Same = <T>(x: T) => T;
const each = (n: (x: number) => number, name: string): Same => ((x: any) => (typeof x === 'number' ? n(x) + 0 : typeof x === 'bigint' ? fit(BigInt(n(Number(x)))) : x[name]())) as Same;
const roundAway = (x: number) => (x < 0 ? -Math.floor(-x + 0.5) : Math.floor(x + 0.5));
/** Halves go away from zero: round(-2.5) is -3. */
export const round = each(x => (Math.abs(x) >= 4503599627370496 ? x : Math.abs(x) === 0.49999999999999994 ? 0 : roundAway(x)), 'round');
export const abs = each(Math.abs, 'abs');
export const sign = each(x => (x > 0 ? 1 : x < 0 ? -1 : 0), 'sign');
export const floor = each(Math.floor, 'floor');
export const ceil = each(Math.ceil, 'ceil');
export const floori = (x: number) => Math.floor(x) + 0;
export const ceili = (x: number) => Math.ceil(x) + 0;
export const roundi = (x: number) => round(x);
export const sin = Math.sin, cos = Math.cos, tan = Math.tan, atan = Math.atan, atan2 = Math.atan2, exp = Math.exp, log = Math.log, sqrt = Math.sqrt, pow = Math.pow;
export const sinh = Math.sinh, cosh = Math.cosh, tanh = Math.tanh;
export const asin = (x: number) => (x < -1 ? -PI / 2 : x > 1 ? PI / 2 : Math.asin(x));
export const acos = (x: number) => (x < -1 ? PI : x > 1 ? 0 : Math.acos(x));
export const fmod = (a: number, b: number) => a % b;
export function fposmod(a: number, b: number): number { let v = a % b; if ((v < 0 && b > 0) || (v > 0 && b < 0)) v += b; return v + 0; }
export function posmod(a: number, b: number): number { if (b === 0) fail('Division by zero in posmod.'); let v = a % b; if ((v < 0 && b > 0) || (v > 0 && b < 0)) v += b; return v + 0; }
export function max(...n: any[]): any { return n.reduce((a, b) => (lt(a, b) ? b : a)); }
export function min(...n: any[]): any { return n.reduce((a, b) => (lt(b, a) ? b : a)); }
export function clamp(v: any, lo: any, hi: any): any { return typeof v === 'object' && v !== null ? v.clamp(lo, hi) : lt(v, lo) ? lo : lt(hi, v) ? hi : v; }
/** Does not stop at 0 and 1. */
export function lerp(a: any, b: any, t: number): any { return typeof a === 'number' ? a + (b - a) * t : a instanceof Quaternion || a instanceof Basis ? a.slerp(b, t) : a.lerp(b, t); }
export const inverse_lerp = (a: number, b: number, v: number) => (v - a) / (b - a);
export const remap = (v: number, a: number, b: number, c: number, d: number) => c + (d - c) * inverse_lerp(a, b, v);
export const move_toward = (from: number, to: number, delta: number) => (Math.abs(to - from) <= delta ? to : from + sign(to - from) * delta);
export const deg_to_rad = (d: number) => d * (PI / 180);
export const rad_to_deg = (r: number) => r * (180 / PI);
export function angle_difference(from: number, to: number): number { const d = (to - from) % TAU; return (2 * d) % TAU - d; }
export const lerp_angle = (from: number, to: number, t: number) => from + angle_difference(from, to) * t;
export function rotate_toward(from: number, to: number, delta: number): number {
  const d = angle_difference(from, to), a = Math.abs(d);
  return from + Math.min(Math.max(delta, a - PI), a) * (d >= 0 ? 1 : -1);
}
export function smoothstep(from: number, to: number, x: number): number {
  if (is_equal_approx(from, to)) return from <= to ? (x <= from ? 0 : 1) : x <= to ? 1 : 0;
  const s = Math.min(Math.max((x - from) / (to - from), 0), 1);
  return s * s * (3 - 2 * s);
}
export function snapped(x: any, step: any): any { return typeof x === 'number' ? (step !== 0 ? Math.floor(x / step + 0.5) * step : x) : x.snapped(step); }
export const snappedi = (x: number, step: number) => toInt(snapped(x, step));
export function wrapi(v: number, lo: number, hi: number): number { const r = hi - lo; return r === 0 ? lo : lo + ((((v - lo) % r) + r) % r); }
export function wrapf(v: number, lo: number, hi: number): number {
  const r = hi - lo;
  if (Math.abs(r) < EPS) return lo;
  const x = v - r * Math.floor((v - lo) / r);
  return is_equal_approx(x, hi) ? lo : x;
}
export const pingpong = (v: number, length: number) => (length !== 0 ? Math.abs(fract((v - length) / (length * 2)) * length * 2 - length) : 0);
const fract = (x: number) => x - Math.floor(x);
export function ease(x: number, c: number): number {
  x = Math.min(Math.max(x, 0), 1);
  if (c > 0) return c < 1 ? 1 - Math.pow(1 - x, 1 / c) : Math.pow(x, c);
  if (c < 0) return x < 0.5 ? Math.pow(x * 2, -c) * 0.5 : (1 - Math.pow(1 - (x - 0.5) * 2, -c)) * 0.5 + 0.5;
  return 0;
}
export const db_to_linear = (db: number) => Math.exp(db * 0.11512925464970228420089957273422);
export const linear_to_db = (x: number) => Math.log(x) * 8.6858896380650365530225783783321;
export function is_equal_approx(a: number, b: number): boolean { return a === b || Math.abs(a - b) < Math.max(EPS * Math.abs(a), EPS); }
export const is_zero_approx = (a: number) => Math.abs(a) < EPS;
export const is_nan = Number.isNaN;
export const is_inf = (x: number) => x === Infinity || x === -Infinity;
export const is_finite = Number.isFinite;
export function nearest_po2(x: number): number { let p = 1; while (p < x) p *= 2; return x <= 0 ? 0 : p; }
// The same test with 32-bit floats, as the vector classes use it.
const near = (a: number, b: number) => { if (a === b) return true; let t = f32(f32(EPS) * Math.abs(a)); if (t < f32(EPS)) t = f32(EPS); return Math.abs(f32(a - b)) < t; };

// ------------------------------------------------------------------------------------------------ vectors
const add3 = (a: number, b: number, c: number) => f32(f32(f32(a) + f32(b)) + f32(c));
const snapf = (v: number, s: number) => f32(snapped(v, s));

export class Vector2 {
  readonly x: number; readonly y: number;
  static readonly ZERO = new Vector2(0, 0); static readonly ONE = new Vector2(1, 1); static readonly INF = new Vector2(Infinity, Infinity);
  static readonly LEFT = new Vector2(-1, 0); static readonly RIGHT = new Vector2(1, 0); static readonly UP = new Vector2(0, -1); static readonly DOWN = new Vector2(0, 1);
  constructor(x = 0, y = 0) { this.x = f32(x); this.y = f32(y); }
  static from(v: any): Vector2 { return new Vector2(v.x, v.y); }
  static from_angle(a: number) { a = f32(a); return new Vector2(Math.cos(a), Math.sin(a)); }
  with(k: 'x' | 'y', v: number) { return k === 'x' ? new Vector2(v, this.y) : new Vector2(this.x, v); }
  at(i: number): number { return i === 0 ? this.x : i === 1 ? this.y : fail(`Vector2 has no component ${i}`); }
  add(b: any) { return new Vector2(this.x + b.x, this.y + b.y); }
  sub(b: any) { return new Vector2(this.x - b.x, this.y - b.y); }
  mul(b: any) { if (typeof b === 'number') { const s = f32(b); return new Vector2(this.x * s, this.y * s); } return new Vector2(this.x * b.x, this.y * b.y); }
  div(b: any) { if (typeof b === 'number') { const s = f32(b); return new Vector2(this.x / s, this.y / s); } return new Vector2(this.x / b.x, this.y / b.y); }
  neg() { return new Vector2(-this.x, -this.y); }
  equals(b: any) { return b instanceof Vector2 && this.x === b.x && this.y === b.y; }
  length_squared() { return f32(f32(this.x * this.x) + f32(this.y * this.y)); }
  length() { return f32(Math.sqrt(this.length_squared())); }
  normalized() { const l = this.length_squared(); if (l === 0) return this; const n = f32(Math.sqrt(l)); return new Vector2(this.x / n, this.y / n); }
  is_normalized() { return Math.abs(this.length_squared() - 1) < 0.001; }
  dot(b: Vector2) { return f32(f32(this.x * b.x) + f32(this.y * b.y)); }
  cross(b: Vector2) { return f32(f32(this.x * b.y) - f32(this.y * b.x)); }
  angle() { return f32(Math.atan2(this.y, this.x)); }
  angle_to(b: Vector2) { return f32(Math.atan2(this.cross(b), this.dot(b))); }
  angle_to_point(b: Vector2) { return b.sub(this).angle(); }
  distance_squared_to(b: Vector2) { return this.sub(b).length_squared(); }
  distance_to(b: Vector2) { return this.sub(b).length(); }
  direction_to(b: Vector2) { return b.sub(this).normalized(); }
  rotated(a: number) { const s = f32(Math.sin(f32(a))), c = f32(Math.cos(f32(a))); return new Vector2(f32(this.x * c) - f32(this.y * s), f32(this.x * s) + f32(this.y * c)); }
  orthogonal() { return new Vector2(this.y, -this.x); }
  lerp(b: Vector2, t: number) { const w = f32(t), l = (p: number, q: number) => p + f32(f32(q - p) * w); return new Vector2(l(this.x, b.x), l(this.y, b.y)); }
  move_toward(to: Vector2, delta: number) { const d = to.sub(this), l = d.length(); return l <= f32(delta) || l < f32(EPS) ? to : this.add(d.div(l).mul(delta)); }
  limit_length(n = 1) { const l = this.length(); return l > 0 && f32(n) < l ? this.div(l).mul(n) : this; }
  slide(n: Vector2) { return this.sub(n.mul(this.dot(n))); }
  reflect(n: Vector2) { return n.mul(2).mul(this.dot(n)).sub(this); }
  bounce(n: Vector2) { return this.reflect(n).neg(); }
  project(b: Vector2) { return b.mul(f32(this.dot(b) / b.length_squared())); }
  aspect() { return f32(this.x / this.y); }
  abs() { return new Vector2(Math.abs(this.x), Math.abs(this.y)); }
  sign() { return new Vector2(sign(this.x), sign(this.y)); }
  floor() { return new Vector2(Math.floor(this.x), Math.floor(this.y)); }
  ceil() { return new Vector2(Math.ceil(this.x), Math.ceil(this.y)); }
  round() { return new Vector2(round(this.x), round(this.y)); }
  min(b: Vector2) { return new Vector2(Math.min(this.x, b.x), Math.min(this.y, b.y)); }
  max(b: Vector2) { return new Vector2(Math.max(this.x, b.x), Math.max(this.y, b.y)); }
  clamp(a: Vector2, b: Vector2) { return new Vector2(clamp(this.x, a.x, b.x), clamp(this.y, a.y, b.y)); }
  snapped(s: Vector2) { return new Vector2(snapf(this.x, s.x), snapf(this.y, s.y)); }
  is_equal_approx(b: Vector2) { return near(this.x, b.x) && near(this.y, b.y); }
  is_zero_approx() { return Math.abs(this.x) < f32(EPS) && Math.abs(this.y) < f32(EPS); }
  toString() { return `(${realText(this.x)}, ${realText(this.y)})`; }
}

export class Vector3 {
  readonly x: number; readonly y: number; readonly z: number;
  static readonly ZERO = new Vector3(0, 0, 0); static readonly ONE = new Vector3(1, 1, 1); static readonly INF = new Vector3(Infinity, Infinity, Infinity);
  static readonly LEFT = new Vector3(-1, 0, 0); static readonly RIGHT = new Vector3(1, 0, 0); static readonly UP = new Vector3(0, 1, 0); static readonly DOWN = new Vector3(0, -1, 0);
  static readonly FORWARD = new Vector3(0, 0, -1); static readonly BACK = new Vector3(0, 0, 1);
  static readonly AXIS_X = 0; static readonly AXIS_Y = 1; static readonly AXIS_Z = 2;
  constructor(x = 0, y = 0, z = 0) { this.x = f32(x); this.y = f32(y); this.z = f32(z); }
  static from(v: any): Vector3 { return new Vector3(v.x, v.y, v.z); }
  with(k: 'x' | 'y' | 'z', v: number) { return new Vector3(k === 'x' ? v : this.x, k === 'y' ? v : this.y, k === 'z' ? v : this.z); }
  at(i: number): number { return i === 0 ? this.x : i === 1 ? this.y : i === 2 ? this.z : fail(`Vector3 has no component ${i}`); }
  add(b: any) { return new Vector3(this.x + b.x, this.y + b.y, this.z + b.z); }
  sub(b: any) { return new Vector3(this.x - b.x, this.y - b.y, this.z - b.z); }
  mul(b: any): Vector3 {
    if (typeof b === 'number') { const s = f32(b); return new Vector3(this.x * s, this.y * s, this.z * s); }
    if (b instanceof Vector3 || b instanceof Vector3i) return new Vector3(this.x * b.x, this.y * b.y, this.z * b.z);
    // vector * transform is the inverse transform.
    return b instanceof Basis ? b.xform_inv(this) : b instanceof Quaternion ? b.inverse().xform(this) : b instanceof Transform3D ? b.basis.xform_inv(this.sub(b.origin)) : fail('Invalid operands for Vector3 *');
  }
  div(b: any) { if (typeof b === 'number') { const s = f32(b); return new Vector3(this.x / s, this.y / s, this.z / s); } return new Vector3(this.x / b.x, this.y / b.y, this.z / b.z); }
  neg() { return new Vector3(-this.x, -this.y, -this.z); }
  equals(b: any) { return b instanceof Vector3 && this.x === b.x && this.y === b.y && this.z === b.z; }
  length_squared() { return add3(this.x * this.x, this.y * this.y, this.z * this.z); }
  length() { return f32(Math.sqrt(this.length_squared())); }
  normalized() { const l = this.length_squared(); if (l === 0) return Vector3.ZERO; const n = f32(Math.sqrt(l)); return new Vector3(this.x / n, this.y / n, this.z / n); }
  is_normalized() { return Math.abs(this.length_squared() - 1) < 0.001; }
  dot(b: Vector3) { return add3(this.x * b.x, this.y * b.y, this.z * b.z); }
  cross(b: Vector3) { return new Vector3(f32(this.y * b.z) - f32(this.z * b.y), f32(this.z * b.x) - f32(this.x * b.z), f32(this.x * b.y) - f32(this.y * b.x)); }
  distance_squared_to(b: Vector3) { return b.sub(this).length_squared(); }
  distance_to(b: Vector3) { return b.sub(this).length(); }
  direction_to(b: Vector3) { return b.sub(this).normalized(); }
  angle_to(b: Vector3) { return f32(Math.atan2(this.cross(b).length(), this.dot(b))); }
  signed_angle_to(b: Vector3, axis: Vector3) { const c = this.cross(b), a = f32(Math.atan2(c.length(), this.dot(b))); return c.dot(axis) < 0 ? -a : a; }
  rotated(axis: Vector3, a: number) { return Basis.from_axis_angle(axis, a).xform(this); }
  lerp(b: Vector3, t: number) { const w = f32(t), l = (p: number, q: number) => p + f32(f32(q - p) * w); return new Vector3(l(this.x, b.x), l(this.y, b.y), l(this.z, b.z)); }
  slerp(b: Vector3, t: number): Vector3 {
    const s = this.length_squared(), e = b.length_squared();
    if (s === 0 || e === 0) return this.lerp(b, t);
    const axis = this.cross(b), l = axis.length_squared();
    if (l === 0) return this.lerp(b, t);
    const from = f32(Math.sqrt(s)), size = f32(lerp(from, f32(Math.sqrt(e)), f32(t)));
    return this.rotated(axis.div(f32(Math.sqrt(l))), f32(this.angle_to(b) * f32(t))).mul(f32(size / from));
  }
  move_toward(to: Vector3, delta: number) { const d = to.sub(this), l = d.length(); return l <= f32(delta) || l < f32(EPS) ? to : this.add(d.div(l).mul(delta)); }
  limit_length(n = 1) { const l = this.length(); return l > 0 && f32(n) < l ? this.div(l).mul(n) : this; }
  slide(n: Vector3) { return this.sub(n.mul(this.dot(n))); }
  reflect(n: Vector3) { return n.mul(2).mul(this.dot(n)).sub(this); }
  bounce(n: Vector3) { return this.reflect(n).neg(); }
  project(b: Vector3) { return b.mul(f32(this.dot(b) / b.length_squared())); }
  inverse() { return new Vector3(1 / this.x, 1 / this.y, 1 / this.z); }
  abs() { return new Vector3(Math.abs(this.x), Math.abs(this.y), Math.abs(this.z)); }
  sign() { return new Vector3(sign(this.x), sign(this.y), sign(this.z)); }
  floor() { return new Vector3(Math.floor(this.x), Math.floor(this.y), Math.floor(this.z)); }
  ceil() { return new Vector3(Math.ceil(this.x), Math.ceil(this.y), Math.ceil(this.z)); }
  round() { return new Vector3(round(this.x), round(this.y), round(this.z)); }
  min(b: Vector3) { return new Vector3(Math.min(this.x, b.x), Math.min(this.y, b.y), Math.min(this.z, b.z)); }
  max(b: Vector3) { return new Vector3(Math.max(this.x, b.x), Math.max(this.y, b.y), Math.max(this.z, b.z)); }
  clamp(a: Vector3, b: Vector3) { return new Vector3(clamp(this.x, a.x, b.x), clamp(this.y, a.y, b.y), clamp(this.z, a.z, b.z)); }
  snapped(s: Vector3) { return new Vector3(snapf(this.x, s.x), snapf(this.y, s.y), snapf(this.z, s.z)); }
  max_axis_index() { return this.x < this.y ? (this.y < this.z ? 2 : 1) : this.x < this.z ? 2 : 0; }
  min_axis_index() { return this.x < this.y ? (this.x < this.z ? 0 : 2) : this.y < this.z ? 1 : 2; }
  is_equal_approx(b: Vector3) { return near(this.x, b.x) && near(this.y, b.y) && near(this.z, b.z); }
  is_zero_approx() { return Math.abs(this.x) < f32(EPS) && Math.abs(this.y) < f32(EPS) && Math.abs(this.z) < f32(EPS); }
  toString() { return `(${realText(this.x)}, ${realText(this.y)}, ${realText(this.z)})`; }
}

const i32 = (x: number) => toInt(x) | 0;
export class Vector2i {
  readonly x: number; readonly y: number;
  static readonly ZERO = new Vector2i(0, 0); static readonly ONE = new Vector2i(1, 1);
  static readonly LEFT = new Vector2i(-1, 0); static readonly RIGHT = new Vector2i(1, 0); static readonly UP = new Vector2i(0, -1); static readonly DOWN = new Vector2i(0, 1);
  constructor(x = 0, y = 0) { this.x = i32(x); this.y = i32(y); }
  static from(v: any): Vector2i { return new Vector2i(v.x, v.y); }
  with(k: 'x' | 'y', v: number) { return k === 'x' ? new Vector2i(v, this.y) : new Vector2i(this.x, v); }
  at(i: number): number { return i === 0 ? this.x : i === 1 ? this.y : fail(`Vector2i has no component ${i}`); }
  add(b: any): any { return b instanceof Vector2 ? Vector2.from(this).add(b) : new Vector2i(this.x + b.x, this.y + b.y); }
  sub(b: any): any { return b instanceof Vector2 ? Vector2.from(this).sub(b) : new Vector2i(this.x - b.x, this.y - b.y); }
  mul(b: any): any { return typeof b === 'number' && !Number.isInteger(b) ? Vector2.from(this).mul(b) : typeof b === 'number' ? new Vector2i(imul(this.x, b), imul(this.y, b)) : new Vector2i(imul(this.x, b.x), imul(this.y, b.y)); }
  div(b: any): Vector2i { return typeof b === 'number' ? new Vector2i(idiv(this.x, b), idiv(this.y, b)) : new Vector2i(idiv(this.x, b.x), idiv(this.y, b.y)); }
  mod(b: any): Vector2i { return typeof b === 'number' ? new Vector2i(imod(this.x, b), imod(this.y, b)) : new Vector2i(imod(this.x, b.x), imod(this.y, b.y)); }
  neg() { return new Vector2i(0 - this.x, 0 - this.y); }
  equals(b: any) { return b instanceof Vector2i && this.x === b.x && this.y === b.y; }
  length_squared() { return this.x * this.x + this.y * this.y; }
  length() { return f32(Math.sqrt(this.length_squared())); }
  distance_squared_to(b: Vector2i) { return b.sub(this).length_squared(); }
  distance_to(b: Vector2i) { return b.sub(this).length(); }
  aspect() { return f32(this.x / this.y); }
  abs() { return new Vector2i(Math.abs(this.x), Math.abs(this.y)); }
  sign() { return new Vector2i(sign(this.x), sign(this.y)); }
  min(b: Vector2i) { return new Vector2i(Math.min(this.x, b.x), Math.min(this.y, b.y)); }
  max(b: Vector2i) { return new Vector2i(Math.max(this.x, b.x), Math.max(this.y, b.y)); }
  clamp(a: Vector2i, b: Vector2i) { return new Vector2i(clamp(this.x, a.x, b.x), clamp(this.y, a.y, b.y)); }
  toString() { return `(${this.x}, ${this.y})`; }
}

export class Vector3i {
  readonly x: number; readonly y: number; readonly z: number;
  static readonly ZERO = new Vector3i(0, 0, 0); static readonly ONE = new Vector3i(1, 1, 1);
  static readonly LEFT = new Vector3i(-1, 0, 0); static readonly RIGHT = new Vector3i(1, 0, 0); static readonly UP = new Vector3i(0, 1, 0); static readonly DOWN = new Vector3i(0, -1, 0);
  static readonly FORWARD = new Vector3i(0, 0, -1); static readonly BACK = new Vector3i(0, 0, 1);
  constructor(x = 0, y = 0, z = 0) { this.x = i32(x); this.y = i32(y); this.z = i32(z); }
  static from(v: any): Vector3i { return new Vector3i(v.x, v.y, v.z); }
  with(k: 'x' | 'y' | 'z', v: number) { return new Vector3i(k === 'x' ? v : this.x, k === 'y' ? v : this.y, k === 'z' ? v : this.z); }
  at(i: number): number { return i === 0 ? this.x : i === 1 ? this.y : i === 2 ? this.z : fail(`Vector3i has no component ${i}`); }
  add(b: any): any { return b instanceof Vector3 ? Vector3.from(this).add(b) : new Vector3i(this.x + b.x, this.y + b.y, this.z + b.z); }
  sub(b: any): any { return b instanceof Vector3 ? Vector3.from(this).sub(b) : new Vector3i(this.x - b.x, this.y - b.y, this.z - b.z); }
  mul(b: any): any { return typeof b === 'number' && !Number.isInteger(b) ? Vector3.from(this).mul(b) : typeof b === 'number' ? new Vector3i(imul(this.x, b), imul(this.y, b), imul(this.z, b)) : new Vector3i(imul(this.x, b.x), imul(this.y, b.y), imul(this.z, b.z)); }
  div(b: any): Vector3i { return typeof b === 'number' ? new Vector3i(idiv(this.x, b), idiv(this.y, b), idiv(this.z, b)) : new Vector3i(idiv(this.x, b.x), idiv(this.y, b.y), idiv(this.z, b.z)); }
  mod(b: any): Vector3i { return typeof b === 'number' ? new Vector3i(imod(this.x, b), imod(this.y, b), imod(this.z, b)) : new Vector3i(imod(this.x, b.x), imod(this.y, b.y), imod(this.z, b.z)); }
  neg() { return new Vector3i(0 - this.x, 0 - this.y, 0 - this.z); }
  equals(b: any) { return b instanceof Vector3i && this.x === b.x && this.y === b.y && this.z === b.z; }
  length_squared() { return this.x * this.x + this.y * this.y + this.z * this.z; }
  length() { return f32(Math.sqrt(this.length_squared())); }
  distance_squared_to(b: Vector3i) { return b.sub(this).length_squared(); }
  distance_to(b: Vector3i) { return b.sub(this).length(); }
  abs() { return new Vector3i(Math.abs(this.x), Math.abs(this.y), Math.abs(this.z)); }
  sign() { return new Vector3i(sign(this.x), sign(this.y), sign(this.z)); }
  min(b: Vector3i) { return new Vector3i(Math.min(this.x, b.x), Math.min(this.y, b.y), Math.min(this.z, b.z)); }
  max(b: Vector3i) { return new Vector3i(Math.max(this.x, b.x), Math.max(this.y, b.y), Math.max(this.z, b.z)); }
  clamp(a: Vector3i, b: Vector3i) { return new Vector3i(clamp(this.x, a.x, b.x), clamp(this.y, a.y, b.y), clamp(this.z, a.z, b.z)); }
  toString() { return `(${this.x}, ${this.y}, ${this.z})`; }
}

const byte = (x: number) => Math.min(Math.max(Math.round(x * 255), 0), 255);
export class Color {
  readonly r: number; readonly g: number; readonly b: number; readonly a: number;
  constructor(r = 0, g = 0, b = 0, a = 1) { this.r = f32(r); this.g = f32(g); this.b = f32(b); this.a = f32(a); }
  static html(code: string): Color {
    let h = code.replace(/^#/, '');
    if (h.length === 3 || h.length === 4) h = [...h].map(c => c + c).join('');
    if (!/^([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(h)) fail(`Invalid color code: ${code}.`);
    const n = (i: number) => (i < h.length ? parseInt(h.slice(i, i + 2), 16) / 255 : 1);
    return new Color(n(0), n(2), n(4), n(6));
  }
  static from_hsv(h: number, s: number, v: number, a = 1): Color {
    h = f32(h); s = f32(s); v = f32(v);
    if (s === 0) return new Color(v, v, v, a);
    h = f32(f32(h * 6) % 6); if (h < 0) h = f32(h + 6);
    const i = Math.floor(h), f = f32(h - i), p = f32(v * f32(1 - s)), q = f32(v * f32(1 - f32(s * f))), t = f32(v * f32(1 - f32(s * f32(1 - f))));
    const [r, g, b] = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i]!;
    return new Color(r, g, b, a);
  }
  with(k: 'r' | 'g' | 'b' | 'a', v: number) { return new Color(k === 'r' ? v : this.r, k === 'g' ? v : this.g, k === 'b' ? v : this.b, k === 'a' ? v : this.a); }
  add(o: Color) { return new Color(this.r + o.r, this.g + o.g, this.b + o.b, this.a + o.a); }
  sub(o: Color) { return new Color(this.r - o.r, this.g - o.g, this.b - o.b, this.a - o.a); }
  mul(o: any) { if (typeof o === 'number') { const s = f32(o); return new Color(this.r * s, this.g * s, this.b * s, this.a * s); } return new Color(this.r * o.r, this.g * o.g, this.b * o.b, this.a * o.a); }
  div(o: any) { if (typeof o === 'number') { const s = f32(o); return new Color(this.r / s, this.g / s, this.b / s, this.a / s); } return new Color(this.r / o.r, this.g / o.g, this.b / o.b, this.a / o.a); }
  equals(o: any) { return o instanceof Color && this.r === o.r && this.g === o.g && this.b === o.b && this.a === o.a; }
  lerp(o: Color, t: number) { const w = f32(t), l = (p: number, q: number) => p + f32(f32(q - p) * w); return new Color(l(this.r, o.r), l(this.g, o.g), l(this.b, o.b), l(this.a, o.a)); }
  darkened(n: number) { const k = f32(1 - f32(n)); return new Color(this.r * k, this.g * k, this.b * k, this.a); }
  lightened(n: number) { const w = f32(n), l = (c: number) => c + f32(f32(1 - c) * w); return new Color(l(this.r), l(this.g), l(this.b), this.a); }
  inverted() { return new Color(1 - this.r, 1 - this.g, 1 - this.b, this.a); }
  to_html(alpha = true) { return [this.r, this.g, this.b, ...(alpha ? [this.a] : [])].map(c => byte(c).toString(16).padStart(2, '0')).join(''); }
  is_equal_approx(o: Color) { return near(this.r, o.r) && near(this.g, o.g) && near(this.b, o.b) && near(this.a, o.a); }
  toString() { return `(${realText(this.r)}, ${realText(this.g)}, ${realText(this.b)}, ${realText(this.a)})`; }
}

export class Quaternion {
  readonly x: number; readonly y: number; readonly z: number; readonly w: number;
  static readonly IDENTITY = new Quaternion(0, 0, 0, 1);
  constructor(x = 0, y = 0, z = 0, w = 1) { this.x = f32(x); this.y = f32(y); this.z = f32(z); this.w = f32(w); }
  static from_axis_angle(axis: Vector3, angle: number): Quaternion {
    const d = axis.length();
    if (d === 0) return new Quaternion(0, 0, 0, 0);
    const half = f32(f32(angle) * 0.5), s = f32(f32(Math.sin(half)) / d);
    return new Quaternion(axis.x * s, axis.y * s, axis.z * s, Math.cos(half));
  }
  /** The shortest turn that takes one direction to another. */
  static from_to(a: Vector3, b: Vector3): Quaternion {
    const d = a.dot(b);
    if (d < -1 + EPS) return new Quaternion(0, 1, 0, 0);
    const s = f32(Math.sqrt(f32(f32(1 + d) * 2))), c = a.cross(b).mul(f32(1 / s));
    return new Quaternion(c.x, c.y, c.z, s * 0.5);
  }
  static from_euler(e: Vector3): Quaternion {
    const h = [e.y, e.x, e.z].map(a => f32(a * 0.5)) as [number, number, number];
    const [c1, c2, c3] = h.map(a => f32(Math.cos(a))) as [number, number, number], [s1, s2, s3] = h.map(a => f32(Math.sin(a))) as [number, number, number];
    const m = (a: number, b: number, c: number) => f32(f32(a * b) * c);
    return new Quaternion(m(s1, c2, s3) + m(c1, s2, c3), m(s1, c2, c3) - m(c1, s2, s3), m(-s1, s2, c3) + m(c1, c2, s3), m(s1, s2, s3) + m(c1, c2, c3));
  }
  with(k: 'x' | 'y' | 'z' | 'w', v: number) { return new Quaternion(k === 'x' ? v : this.x, k === 'y' ? v : this.y, k === 'z' ? v : this.z, k === 'w' ? v : this.w); }
  add(q: Quaternion) { return new Quaternion(this.x + q.x, this.y + q.y, this.z + q.z, this.w + q.w); }
  sub(q: Quaternion) { return new Quaternion(this.x - q.x, this.y - q.y, this.z - q.z, this.w - q.w); }
  mul(q: any): any {
    if (typeof q === 'number') { const s = f32(q); return new Quaternion(this.x * s, this.y * s, this.z * s, this.w * s); }
    if (q instanceof Vector3) return this.xform(q);
    const { x, y, z, w } = this, m = (a: number, b: number) => f32(a * b), sum = (a: number, b: number, c: number, d: number) => f32(f32(f32(a + b) + c) + d);
    return new Quaternion(sum(m(w, q.x), m(x, q.w), m(y, q.z), -m(z, q.y)), sum(m(w, q.y), m(y, q.w), m(z, q.x), -m(x, q.z)),
      sum(m(w, q.z), m(z, q.w), m(x, q.y), -m(y, q.x)), sum(m(w, q.w), -m(x, q.x), -m(y, q.y), -m(z, q.z)));
  }
  div(s: number) { return this.mul(f32(1 / f32(s))) as Quaternion; }
  neg() { return new Quaternion(-this.x, -this.y, -this.z, -this.w); }
  equals(q: any) { return q instanceof Quaternion && this.x === q.x && this.y === q.y && this.z === q.z && this.w === q.w; }
  xform(v: Vector3): Vector3 { const u = new Vector3(this.x, this.y, this.z), uv = u.cross(v); return v.add(uv.mul(this.w).add(u.cross(uv)).mul(2)); }
  dot(q: Quaternion) { return f32(add3(this.x * q.x, this.y * q.y, this.z * q.z) + f32(this.w * q.w)); }
  length_squared() { return this.dot(this); }
  length() { return f32(Math.sqrt(this.length_squared())); }
  normalized() { return this.div(this.length()); }
  is_normalized() { return Math.abs(this.length_squared() - 1) < 0.001; }
  inverse() { return new Quaternion(-this.x, -this.y, -this.z, this.w); }
  angle_to(q: Quaternion) { const d = this.dot(q); return f32(Math.acos(Math.min(Math.max(f32(f32(f32(d * d) * 2) - 1), -1), 1))); }
  get_angle() { return f32(2 * f32(acos(this.w))); }
  get_axis() { if (Math.abs(this.w) > 1 - EPS) return new Vector3(this.x, this.y, this.z); const r = f32(1 / f32(Math.sqrt(f32(1 - f32(this.w * this.w))))); return new Vector3(this.x * r, this.y * r, this.z * r); }
  get_euler() { return Basis.from_quaternion(this).get_euler(); }
  slerp(to: Quaternion, t: number): Quaternion {
    const w = f32(t);
    let cos = this.dot(to), q = to;
    if (cos < 0) { cos = -cos; q = to.neg(); }
    let a = f32(1 - w), b = w;
    if (f32(1 - cos) > f32(EPS)) { const o = f32(Math.acos(cos)), s = f32(Math.sin(o)); a = f32(f32(Math.sin(f32(f32(1 - w) * o))) / s); b = f32(f32(Math.sin(f32(w * o))) / s); }
    const m = (p: number, r: number) => f32(a * p) + f32(b * r);
    return new Quaternion(m(this.x, q.x), m(this.y, q.y), m(this.z, q.z), m(this.w, q.w));
  }
  is_equal_approx(q: Quaternion) { return near(this.x, q.x) && near(this.y, q.y) && near(this.z, q.z) && near(this.w, q.w); }
  toString() { return `(${realText(this.x)}, ${realText(this.y)}, ${realText(this.z)}, ${realText(this.w)})`; }
}

/** A 3×3 matrix. x, y and z are its columns, the axes of the basis; it is stored by rows, as Godot does. */
export class Basis {
  readonly rows: readonly [Vector3, Vector3, Vector3];
  static readonly IDENTITY = Basis.of(new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1));
  constructor(x: Vector3 = new Vector3(1, 0, 0), y: Vector3 = new Vector3(0, 1, 0), z: Vector3 = new Vector3(0, 0, 1)) {
    this.rows = [new Vector3(x.x, y.x, z.x), new Vector3(x.y, y.y, z.y), new Vector3(x.z, y.z, z.z)];
  }
  private static of(a: Vector3, b: Vector3, c: Vector3): Basis { const m = Object.create(Basis.prototype); m.rows = [a, b, c]; return m; }
  static from_axis_angle(v: Vector3, angle: number): Basis {
    const m = (a: number, b: number) => f32(a * b), a = f32(angle), cos = f32(Math.cos(a)), sin = f32(Math.sin(a)), t = f32(1 - cos);
    const d = (c: number) => { const q = m(c, c); return f32(q + f32(cos * f32(1 - q))); };
    const xy = m(m(v.x, v.y), t), zs = m(v.z, sin), xz = m(m(v.x, v.z), t), ys = m(v.y, sin), yz = m(m(v.y, v.z), t), xs = m(v.x, sin);
    return Basis.of(new Vector3(d(v.x), xy - zs, xz + ys), new Vector3(xy + zs, d(v.y), yz - xs), new Vector3(xz - ys, yz + xs, d(v.z)));
  }
  static from_quaternion(q: Quaternion): Basis {
    const m = (a: number, b: number) => f32(a * b), s = f32(2 / q.length_squared()), xs = m(q.x, s), ys = m(q.y, s), zs = m(q.z, s);
    const wx = m(q.w, xs), wy = m(q.w, ys), wz = m(q.w, zs), xx = m(q.x, xs), xy = m(q.x, ys), xz = m(q.x, zs), yy = m(q.y, ys), yz = m(q.y, zs), zz = m(q.z, zs);
    return Basis.of(new Vector3(1 - f32(yy + zz), xy - wz, xz + wy), new Vector3(xy + wz, 1 - f32(xx + zz), yz - wx), new Vector3(xz - wy, yz + wx, 1 - f32(xx + yy)));
  }
  /** Order YXZ, the default of every Node3D. */
  static from_euler(e: Vector3): Basis {
    const c = (a: number) => f32(Math.cos(a)), s = (a: number) => f32(Math.sin(a));
    const x = Basis.of(new Vector3(1, 0, 0), new Vector3(0, c(e.x), -s(e.x)), new Vector3(0, s(e.x), c(e.x)));
    const y = Basis.of(new Vector3(c(e.y), 0, s(e.y)), new Vector3(0, 1, 0), new Vector3(-s(e.y), 0, c(e.y)));
    const z = Basis.of(new Vector3(c(e.z), -s(e.z), 0), new Vector3(s(e.z), c(e.z), 0), new Vector3(0, 0, 1));
    return y.mul(x).mul(z) as Basis;
  }
  static from_scale(s: Vector3): Basis { return Basis.of(new Vector3(s.x, 0, 0), new Vector3(0, s.y, 0), new Vector3(0, 0, s.z)); }
  static looking_at(target: Vector3, up: Vector3 = Vector3.UP, model_front = false): Basis {
    if (target.is_zero_approx()) fail('The target vector can\'t be zero.');
    const z = model_front ? target.normalized() : target.normalized().neg();
    let x = up.cross(z);
    if (x.is_zero_approx()) x = (Math.abs(up.x) <= Math.abs(up.y) && Math.abs(up.x) <= Math.abs(up.z) ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0)).cross(up);
    x = x.normalized();
    return new Basis(x, z.cross(x), z);
  }
  private col(i: 'x' | 'y' | 'z') { return new Vector3(this.rows[0][i], this.rows[1][i], this.rows[2][i]); }
  get x() { return this.col('x'); }
  get y() { return this.col('y'); }
  get z() { return this.col('z'); }
  with(k: 'x' | 'y' | 'z', v: Vector3) { return new Basis(k === 'x' ? v : this.x, k === 'y' ? v : this.y, k === 'z' ? v : this.z); }
  at(i: number): Vector3 { return i === 0 ? this.x : i === 1 ? this.y : i === 2 ? this.z : fail(`Basis has no column ${i}`); }
  mul(b: any): any {
    if (b instanceof Vector3) return this.xform(b);
    if (typeof b === 'number') return Basis.of(this.rows[0].mul(b), this.rows[1].mul(b), this.rows[2].mul(b));
    const row = (r: Vector3) => new Vector3(b.x.dot(r), b.y.dot(r), b.z.dot(r));
    return Basis.of(row(this.rows[0]), row(this.rows[1]), row(this.rows[2]));
  }
  equals(b: any) { return b instanceof Basis && this.rows.every((r, i) => r.equals(b.rows[i])); }
  xform(v: Vector3) { return new Vector3(this.rows[0].dot(v), this.rows[1].dot(v), this.rows[2].dot(v)); }
  xform_inv(v: Vector3) { return new Vector3(this.x.dot(v), this.y.dot(v), this.z.dot(v)); }
  transposed() { return new Basis(...this.rows); }
  determinant() {
    const [a, b, c] = this.rows, m = (p: number, q: number) => f32(p * q);
    return f32(f32(m(a.x, f32(m(b.y, c.z) - m(c.y, b.z))) - m(b.x, f32(m(a.y, c.z) - m(c.y, a.z)))) + m(c.x, f32(m(a.y, b.z) - m(b.y, a.z))));
  }
  inverse(): Basis {
    const [a, b, c] = this.rows, m = (p: number, q: number, r: number, s: number) => f32(f32(p * q) - f32(r * s));
    const co = [m(b.y, c.z, b.z, c.y), m(b.z, c.x, b.x, c.z), m(b.x, c.y, b.y, c.x)] as const;
    const det = add3(a.x * co[0], a.y * co[1], a.z * co[2]);
    if (det === 0) fail('Condition "det == 0" is true.');
    const s = f32(1 / det);
    return Basis.of(new Vector3(co[0] * s, m(a.z, c.y, a.y, c.z) * s, m(a.y, b.z, a.z, b.y) * s), new Vector3(co[1] * s, m(a.x, c.z, a.z, c.x) * s, m(a.z, b.x, a.x, b.z) * s), new Vector3(co[2] * s, m(a.y, c.x, a.x, c.y) * s, m(a.x, b.y, a.y, b.x) * s));
  }
  orthonormalized(): Basis {
    const x = this.x.normalized(), y = this.y.sub(x.mul(x.dot(this.y))).normalized();
    return new Basis(x, y, this.z.sub(x.mul(x.dot(this.z))).sub(y.mul(y.dot(this.z))).normalized());
  }
  rotated(axis: Vector3, angle: number): Basis { return Basis.from_axis_angle(axis, angle).mul(this); }
  scaled(s: Vector3): Basis { return Basis.of(this.rows[0].mul(s.x), this.rows[1].mul(s.y), this.rows[2].mul(s.z)); }
  scaled_local(s: Vector3): Basis { return this.mul(Basis.from_scale(s)); }
  get_scale(): Vector3 { return new Vector3(this.x.length(), this.y.length(), this.z.length()).mul(sign(this.determinant())); }
  private rotation(): Basis { const m = this.orthonormalized(); return m.determinant() < 0 ? m.scaled(new Vector3(-1, -1, -1)) : m; }
  /** The rotation without the scale. */
  get_euler_normalized() { return this.rotation().get_euler(); }
  get_rotation_quaternion(): Quaternion { return this.rotation().get_quaternion(); }
  get_euler(): Vector3 {
    const [a, b, c] = this.rows, m = b.z, at = (p: number, q: number) => f32(Math.atan2(p, q)), edge = f32(1 - f32(EPS));
    if (m >= edge) return new Vector3(f32(-PI * 0.5), -at(a.y, a.x), 0);
    if (m <= -edge) return new Vector3(f32(PI * 0.5), at(a.y, a.x), 0);
    if (b.x === 0 && a.y === 0 && a.z === 0 && c.x === 0 && a.x === 1) return new Vector3(at(-m, b.y), 0, 0);
    return new Vector3(asin(-m), at(a.z, c.z), at(b.x, b.y));
  }
  get_quaternion(): Quaternion {
    const m = this.rows, trace = add3(m[0].x, m[1].y, m[2].z), g = (r: number, c: number) => m[r]!.at(c), t = [0, 0, 0, 0];
    if (trace > 0) {
      let s = f32(Math.sqrt(f32(trace + 1)));
      t[3] = f32(s * 0.5);
      s = f32(0.5 / s);
      t[0] = f32(g(2, 1) - g(1, 2)) * s; t[1] = f32(g(0, 2) - g(2, 0)) * s; t[2] = f32(g(1, 0) - g(0, 1)) * s;
    } else {
      const i = g(0, 0) < g(1, 1) ? (g(1, 1) < g(2, 2) ? 2 : 1) : g(0, 0) < g(2, 2) ? 2 : 0, j = (i + 1) % 3, k = (i + 2) % 3;
      let s = f32(Math.sqrt(f32(f32(f32(g(i, i) - g(j, j)) - g(k, k)) + 1)));
      t[i] = f32(s * 0.5);
      s = f32(0.5 / s);
      t[3] = f32(g(k, j) - g(j, k)) * s; t[j] = f32(g(j, i) + g(i, j)) * s; t[k] = f32(g(k, i) + g(i, k)) * s;
    }
    return new Quaternion(...(t as [number, number, number, number]));
  }
  slerp(to: Basis, t: number): Basis {
    const r = Basis.from_quaternion(this.get_quaternion().slerp(to.get_quaternion(), t)), k = (i: 0 | 1 | 2) => r.rows[i].mul(f32(lerp(this.rows[i].length(), to.rows[i].length(), f32(t))));
    return Basis.of(k(0), k(1), k(2));
  }
  is_equal_approx(b: Basis) { return this.rows.every((r, i) => r.is_equal_approx(b.rows[i]!)); }
  toString() { return `[X: ${this.x}, Y: ${this.y}, Z: ${this.z}]`; }
}

export class Transform3D {
  readonly basis: Basis; readonly origin: Vector3;
  static readonly IDENTITY = new Transform3D();
  constructor(basis: Basis = Basis.IDENTITY, origin: Vector3 = Vector3.ZERO) { this.basis = basis; this.origin = origin; }
  with(k: 'basis' | 'origin', v: any) { return k === 'basis' ? new Transform3D(v, this.origin) : new Transform3D(this.basis, v); }
  mul(b: any): any {
    if (b instanceof Vector3) return this.xform(b);
    return new Transform3D(this.basis.mul(b.basis), this.xform(b.origin));
  }
  equals(b: any) { return b instanceof Transform3D && this.basis.equals(b.basis) && this.origin.equals(b.origin); }
  xform(v: Vector3) { return this.basis.xform(v).add(this.origin); }
  affine_inverse() { const b = this.basis.inverse(); return new Transform3D(b, b.xform(this.origin.neg())); }
  inverse() { const b = this.basis.transposed(); return new Transform3D(b, b.xform(this.origin.neg())); }
  orthonormalized() { return new Transform3D(this.basis.orthonormalized(), this.origin); }
  translated(o: Vector3) { return new Transform3D(this.basis, this.origin.add(o)); }
  translated_local(o: Vector3) { return new Transform3D(this.basis, this.origin.add(this.basis.xform(o))); }
  rotated(axis: Vector3, a: number) { const b = Basis.from_axis_angle(axis, a); return new Transform3D(b.mul(this.basis), b.xform(this.origin)); }
  rotated_local(axis: Vector3, a: number) { return new Transform3D(this.basis.mul(Basis.from_axis_angle(axis, a)), this.origin); }
  scaled(s: Vector3) { return new Transform3D(this.basis.scaled(s), this.origin.mul(s)); }
  scaled_local(s: Vector3) { return new Transform3D(this.basis.scaled_local(s), this.origin); }
  looking_at(target: Vector3, up: Vector3 = Vector3.UP, model_front = false) { return new Transform3D(Basis.looking_at(target.sub(this.origin), up, model_front), this.origin); }
  interpolate_with(to: Transform3D, t: number) {
    const q = this.basis.get_rotation_quaternion().slerp(to.basis.get_rotation_quaternion(), t).normalized();
    return new Transform3D(Basis.from_quaternion(q).mul(Basis.from_scale(this.basis.get_scale().lerp(to.basis.get_scale(), t))), this.origin.lerp(to.origin, t));
  }
  is_equal_approx(b: Transform3D) { return this.basis.is_equal_approx(b.basis) && this.origin.is_equal_approx(b.origin); }
  toString() { return `[X: ${this.basis.x}, Y: ${this.basis.y}, Z: ${this.basis.z}, O: ${this.origin}]`; }
}

// ------------------------------------------------------------------------------------------------ operators on values of unknown type
const isValue = (x: any): boolean => typeof x === 'object' && x !== null && typeof x.with === 'function';
export function add(a: any, b: any): any { return typeof a === 'number' || typeof a === 'string' ? a + b : a instanceof GDArray ? a.concat(b) : isValue(a) ? a.add(b) : typeof a === 'bigint' ? iadd(a as any, b) : fail(`Invalid operands for +: ${str(a)} and ${str(b)}`); }
export function sub(a: any, b: any): any { return typeof a === 'number' ? a - b : isValue(a) ? a.sub(b) : typeof a === 'bigint' ? isub(a as any, b) : fail(`Invalid operands for -: ${str(a)} and ${str(b)}`); }
export function mul(a: any, b: any): any { return typeof a === 'number' ? (typeof b === 'number' ? a * b : isValue(b) ? b.mul(a) : imul(a, b)) : isValue(a) ? a.mul(b) : typeof a === 'bigint' ? imul(a as any, b) : fail(`Invalid operands for *: ${str(a)} and ${str(b)}`); }
/** Two numbers divide as floats here: the draft marks every line where they could be ints. */
export function div(a: any, b: any): any { return typeof a === 'number' ? a / b : isValue(a) ? a.div(b) : fail(`Invalid operands for /: ${str(a)} and ${str(b)}`); }
export function mod(a: any, b: any): any { return typeof a === 'string' ? S.format(a, b) : isValue(a) ? a.mod(b) : imod(a, b); }
export function neg(a: any): any { return typeof a === 'number' ? -a : a.neg(); }
/** == compares values: vectors, arrays and dictionaries by content, nodes by identity, a freed object equals null. */
export function eq(a: any, b: any): boolean {
  if (a === b) return true;
  if (isNull(a) || isNull(b)) return isNull(a) && isNull(b);
  return typeof a === 'object' && typeof a.equals === 'function' ? a.equals(b) : false;
}
export function lt(a: any, b: any): boolean {
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    for (const k of ['x', 'y', 'z', 'w', 'r', 'g', 'b', 'a']) if (k in a && a[k] !== b[k]) return a[k] < b[k];
    if (a instanceof GDArray && b instanceof GDArray) { for (let i = 0; i < Math.min(a.size(), b.size()); i++) if (!eq(a.at(i), b.at(i))) return lt(a.at(i), b.at(i)); return a.size() < b.size(); }
    return a instanceof GodotObject && b instanceof GodotObject ? a.get_instance_id() < b.get_instance_id() : false;
  }
  if (typeof a === 'string' && typeof b === 'string') { const p = [...a], q = [...b]; for (let i = 0; i < Math.min(p.length, q.length); i++) if (p[i] !== q[i]) return p[i]!.codePointAt(0)! < q[i]!.codePointAt(0)!; return p.length < q.length; }
  return a < b;
}
export const isNull = (x: any): boolean => x === null || x === undefined || (x instanceof GodotObject && x.$freed);
/** What "if x:" tests: 0, "", empty collections, zero vectors and null are false. */
export function truthy(x: any): boolean {
  if (typeof x === 'object' && x !== null) return x instanceof GDArray || x instanceof GDDictionary ? !x.is_empty() : isValue(x) ? !eq(x, new x.constructor()) : !isNull(x);
  return typeof x === 'number' ? x !== 0 : !!x;
}
export function has(container: any, x: any): boolean {
  return typeof container === 'string' ? container.includes(x) : container instanceof GDArray || container instanceof GDDictionary ? container.has(x) : container instanceof GodotObject ? x in container : fail(`Invalid operand for "in": ${str(container)}`);
}
/** x[i] and x.name when the type of x is not known. */
export function getAt(x: any, i: any): any { return typeof x === 'string' ? S.at(x, i) : typeof x?.at === 'function' && (typeof i !== 'string' || x instanceof GDDictionary) ? x.at(i) : typeof i === 'string' && x ? x[i] : fail(`Invalid access to ${str(i)} on ${str(x)}`); }
export function getField(x: any, name: string): any {
  if (x instanceof GDDictionary) return x.at(name);
  if (isNull(x)) fail(`Invalid access to property or key '${name}' on a base object of type 'null'.`);
  const v = x[name] ?? x.constructor[name];
  if (v === undefined) fail(`Invalid access to property or key '${name}' on ${str(x)}: the object, or this runtime, does not have it.`);
  return typeof v === 'function' && x instanceof GodotObject ? new Callable(x, name) : v;
}
/** Stands for an engine API that this runtime does not have. Reaching it stops the port with its name. */
export const missing = (name: string): any => fail(`${name} is not in the ported runtime: see the PORT: line that leads here.`);
/** Assign to a field or element. Returns the container to store back: a new one for a vector, the same one otherwise. */
export function put(x: any, k: any, v: any): any {
  if (isNull(x)) fail(`Invalid assignment of property or key '${str(k)}' on a base object of type 'null'.`);
  if (isValue(x)) return x.with(typeof k === 'number' ? 'xyz'[k] : k, v);
  if (x instanceof GDArray || x instanceof GDDictionary) x.put(k as never, v); else x[k] = v;
  return x;
}
export function* iterate(x: any): Generator<any> {
  if (typeof x === 'number') { for (let i = 0; i < x; i++) yield i; return; }
  if (typeof x === 'string') { yield* [...x]; return; }
  if (x instanceof Vector2i || x instanceof Vector2) { for (let i = x.x; i < x.y; i++) yield i; return; }
  yield* x;
}
export function range(...n: number[]): GDArray<number> {
  const [from, to, step] = n.length === 1 ? [0, n[0]!, 1] : [n[0]!, n[1]!, n[2] ?? 1], out: number[] = [];
  if (step === 0) fail('Step argument is zero!');
  for (let i = from; step > 0 ? i < to : i > to; i += step) out.push(i);
  return new GDArray(out);
}
export const len = (x: any): number => (typeof x === 'string' ? S.length(x) : x.size());
/** Call a method on a value whose type is not known: text has its methods in S. */
export function invoke(x: any, name: string, ...args: any[]): any {
  if (typeof x === 'string') { const f = (S as any)[name]; return f ? f(x, ...args) : fail(`String.${name}() is not in this runtime`); }
  if (isNull(x)) fail(`Cannot call method '${name}' on a null value.`);
  return typeof x[name] === 'function' ? x[name](...args) : fail(`Nonexistent function '${name}' in base '${x.constructor?.name}'.`);
}

// ------------------------------------------------------------------------------------------------ text
/** Marks a number as a float for text: str(5.0) is "5.0" in Godot, and JavaScript cannot see the difference. */
export class Float { readonly v: number; constructor(v: number) { this.v = v; } }
export const float = (v: number): any => new Float(v);
function numText(x: number, decimals: number): string {
  if (Number.isNaN(x)) return 'nan';
  if (!Number.isFinite(x)) return x > 0 ? 'inf' : '-inf';
  if (x === Math.trunc(x) && Math.abs(x) < 9223372036854775807) return `${BigInt(x)}.0`;
  const a = Math.abs(x), digits = Math.max(0, a > 10 ? decimals - Math.floor(Math.log10(a)) : decimals);
  const s = x.toFixed(Math.min(digits, 100));
  if (!s.includes('.')) return s;
  const t = s.replace(/0+$/, '');
  return t.endsWith('.') ? `${t}0` : t;
}
const floatText = (x: number) => numText(x, 14);
const realText = (x: number) => numText(x, 6);
const inner = (x: any, as?: string) => (typeof x === 'string' ? `"${x}"` : typeof x === 'number' && as === 'float' ? floatText(x) : str(x));
export function str(...parts: any[]): string {
  return parts.map((x: any) => {
    if (x === null || x === undefined) return '<null>';
    if (x instanceof Float) return typeof x.v === 'number' ? floatText(x.v) : str(x.v);
    if (typeof x === 'number') return Number.isInteger(x) ? String(BigInt(x)) : floatText(x);
    if (x instanceof GDArray) return `[${x.items.map((i: any) => inner(i, x.of)).join(', ')}]`;
    if (x instanceof GDDictionary) return x.is_empty() ? '{  }' : `{ ${[...x.entries()].map(([k, v]) => `${inner(k)}: ${inner(v)}`).join(', ')} }`;
    if (x instanceof GodotObject && isNull(x)) return '<Freed Object>';
    return String(x);
  }).join('');
}
export const output = { print: (text: string): void => console.log(text), error: (text: string): void => console.error(text), warning: (text: string): void => console.warn(text) };
export const print = (...a: any[]) => output.print(str(...a));
export const prints = (...a: any[]) => output.print(a.map(x => str(x)).join(' '));
export const printt = (...a: any[]) => output.print(a.map(x => str(x)).join('\t'));
export const push_error = (...a: any[]) => output.error(str(...a));
export const push_warning = (...a: any[]) => output.warning(str(...a));
export function assert(ok: any, message = ''): void { if (!truthy(ok)) fail(`Assertion failed${message ? `: ${message}` : ''}.`); }

const chars = (s: string) => [...s];
/** The String methods. Positions count characters, not UTF-16 units. */
export const S = {
  length: (s: string) => (/[\ud800-\udfff]/.test(s) ? chars(s).length : s.length),
  at(s: string, i: number): string { const c = chars(s), k = i < 0 ? c.length + i : i; return c[k] ?? fail(`Index ${i} is out of bounds of the text.`); },
  is_empty: (s: string) => s === '',
  begins_with: (s: string, x: string) => s.startsWith(x),
  ends_with: (s: string, x: string) => s.endsWith(x),
  contains: (s: string, x: string) => s.includes(x),
  find: (s: string, x: string, from = 0) => (x === '' ? -1 : s.indexOf(x, from)),
  rfind: (s: string, x: string, from = -1) => (from === -1 ? s.lastIndexOf(x) : s.lastIndexOf(x, from)),
  count: (s: string, x: string) => (x === '' ? 0 : s.split(x).length - 1),
  replace: (s: string, a: string, b: string) => (a === '' ? s : s.split(a).join(b)),
  split(s: string, by = '', allow_empty = true, maxsplit = 0): GDArray<string> {
    let out = by === '' ? chars(s) : s.split(by);
    if (maxsplit > 0 && by !== '' && out.length > maxsplit + 1) out = [...out.slice(0, maxsplit), out.slice(maxsplit).join(by)];
    return new GDArray(allow_empty ? out : out.filter(Boolean), 'String');
  },
  join: (s: string, parts: GDArray<string>) => parts.items.join(s),
  strip_edges(s: string, left = true, right = true): string { let a = 0, b = s.length; while (left && a < b && s.charCodeAt(a) <= 32) a++; while (right && b > a && s.charCodeAt(b - 1) <= 32) b--; return s.slice(a, b); },
  to_upper: (s: string) => s.toUpperCase(),
  to_lower: (s: string) => s.toLowerCase(),
  /** Reads the digits and skips everything else, up to a dot. */
  to_int(s: string): number { const t = s.split('.')[0]!; let sign = 1n, n = 0n, seen = false; for (const c of t) { if (c >= '0' && c <= '9') { n = n * 10n + BigInt(c); seen = true; } else if (c === '-' && !seen) sign = -sign; } return fit(n * sign); },
  to_float(s: string): number { const m = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(s); return m ? Number(m[0]) : 0; },
  is_valid_int: (s: string) => /^[-+]?\d+$/.test(s),
  is_valid_float: (s: string) => /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s),
  hex_to_int: (s: string) => { const m = /^(-?)(?:0[xX])?([0-9a-fA-F]+)$/.exec(s); return m ? fit(BigInt(`0x${m[2]}`) * (m[1] ? -1n : 1n)) : 0; },
  substr(s: string, from: number, n = -1): string { const c = chars(s); return c.slice(from, n < 0 ? undefined : from + n).join(''); },
  left(s: string, n: number): string { const c = chars(s); return c.slice(0, n < 0 ? Math.max(0, c.length + n) : n).join(''); },
  right(s: string, n: number): string { const c = chars(s); return c.slice(n < 0 ? Math.min(c.length, -n) : Math.max(0, c.length - n)).join(''); },
  lpad: (s: string, n: number, c = ' ') => s.padStart(n, c),
  rpad: (s: string, n: number, c = ' ') => s.padEnd(n, c),
  pad_zeros(s: string, n: number): string { const [a, b] = s.split('.') as [string, string?], neg = a.startsWith('-'); return `${neg ? '-' : ''}${a.replace(/^-/, '').padStart(n, '0')}${b === undefined ? '' : `.${b}`}`; },
  pad_decimals(s: string, n: number): string { const [a, b = ''] = s.split('.') as [string, string?]; return n > 0 ? `${a}.${b.slice(0, n).padEnd(n, '0')}` : a; },
  repeat: (s: string, n: number) => s.repeat(Math.max(0, n)),
  reverse: (s: string) => chars(s).reverse().join(''),
  trim_prefix: (s: string, x: string) => (x && s.startsWith(x) ? s.slice(x.length) : s),
  trim_suffix: (s: string, x: string) => (x && s.endsWith(x) ? s.slice(0, -x.length) : s),
  capitalize: (s: string) => s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([a-zA-Z])(\d)/g, '$1 $2').replace(/(\d)([a-zA-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().split(/\s+/).map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' '),
  unicode_at: (s: string, i: number) => chars(s)[i]?.codePointAt(0) ?? fail(`Index ${i} is out of bounds of the text.`),
  get_file: (s: string) => s.slice(Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) + 1),
  get_extension: (s: string) => { const p = s.lastIndexOf('.'); return p < 0 || p < Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) ? '' : s.slice(p + 1); },
  get_basename: (s: string) => { const p = s.lastIndexOf('.'); return p < 0 || p < Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) ? s : s.slice(0, p); },
  /** "%s has %d" % [a, b] */
  format(s: string, args: any): string {
    if (args instanceof GDDictionary) { let t = s; for (const [k, v] of args.entries()) t = t.split(`{${str(k)}}`).join(str(v)); return t; }
    const list: any[] = args instanceof GDArray ? args.items : [args];
    let n = 0;
    const next = () => (n < list.length ? list[n++] : fail(`String formatting error: not enough arguments for format string.`));
    const out = s.replace(/%([-+0 ]*)(\*|\d+)?(?:\.(\*|\d+)?)?([sdfxXocv%])/g, (whole, flags: string, w, p, type: string) => {
      if (type === '%') return '%';
      const width = w === '*' ? toInt(next()) : Number(w ?? 0), hasDot = /\./.test(whole), prec = p === '*' ? toInt(next()) : p === undefined ? (hasDot ? 0 : 6) : Number(p);
      const arg = next(), v = arg instanceof Float ? arg.v : arg;
      let sign = '', body: string;
      if (type === 's') body = str(arg);
      else if (type === 'c') body = typeof v === 'number' ? String.fromCodePoint(v) : String(v);
      else if (type === 'v') body = `(${['x', 'y', 'z', 'w'].filter(k => k in v).map(k => fixed(v[k], prec)).join(', ')})`;
      else {
        if (typeof v !== 'number' && typeof v !== 'bigint') fail('String formatting error: a number is required.');
        const neg = v < 0 || Object.is(v, -0) && type === 'f';
        sign = neg ? '-' : flags.includes('+') ? '+' : '';
        body = type === 'f' ? fixed(Math.abs(Number(v)), prec) : BigInt(toInt(neg ? ineg(toInt(v)) : v)).toString(type === 'd' ? 10 : type === 'o' ? 8 : 16);
        if (type === 'X') body = body.toUpperCase();
      }
      if (flags.includes('0') && !flags.includes('-') && 'dfxXo'.includes(type)) return sign + body.padStart(width - sign.length, '0');
      return flags.includes('-') ? (sign + body).padEnd(width) : (sign + body).padStart(width);
    });
    return n < list.length ? fail('String formatting error: not all arguments converted during string formatting.') : out;
  },
};
const fixed = (x: number, digits: number) => (Number.isFinite(x) ? x.toFixed(digits) : floatText(x));

// ------------------------------------------------------------------------------------------------ arrays and dictionaries
const BLACK = new Color(0, 0, 0, 1);
const NARROW: Record<string, (x: any) => any> = { f32, i32, u8: (x: number) => toInt(x) & 255, int: toInt };
export class GDArray<T = any> {
  items: T[];
  /** Element type: 'float' matters for text, 'f32', 'i32' and 'u8' are the packed arrays that store fewer bits. */
  readonly of: string | undefined;
  constructor(items: Iterable<T> = [], of?: string) { this.of = of; const n = of && NARROW[of]; this.items = n ? Array.from(items, n) : [...items]; }
  private store(v: T): T { const n = this.of && NARROW[this.of]; return n ? n(v) : v; }
  private index(i: number): number { const k = i < 0 ? this.items.length + i : i; return k >= 0 && k < this.items.length ? k : fail(`Out of bounds get index '${i}' (on base: 'Array').`); }
  *[Symbol.iterator](): Iterator<T> { for (let i = 0; i < this.items.length; i++) yield this.items[i]!; }
  at(i: number): T { return this.items[this.index(i)]!; }
  put(i: number, v: T): void { this.items[this.index(i)] = this.store(v); }
  get(i: number): T { return this.at(i); }
  set(i: number, v: T): void { this.put(i, v); }
  size(): number { return this.items.length; }
  is_empty(): boolean { return this.items.length === 0; }
  append(v: T): void { this.items.push(this.store(v)); }
  push_back(v: T): void { this.append(v); }
  push_front(v: T): void { this.items.unshift(this.store(v)); }
  append_array(o: GDArray<T>): void { for (const v of [...o.items]) this.append(v); }
  pop_back(): T { return this.items.pop() ?? (null as T); }
  pop_front(): T { return this.items.shift() ?? (null as T); }
  pop_at(i: number): T { return this.items.length ? this.items.splice(this.index(i), 1)[0]! : (null as T); }
  insert(i: number, v: T): number { const k = i < 0 ? this.items.length + i : i; if (k < 0 || k > this.items.length) return 31; this.items.splice(k, 0, this.store(v)); return 0; }
  remove_at(i: number): void { this.items.splice(this.index(i), 1); }
  erase(v: T): void { const i = this.find(v); if (i >= 0) this.items.splice(i, 1); }
  clear(): void { this.items.length = 0; }
  resize(n: number): number { const empty: any = { String: '', bool: false, Vector2: Vector2.ZERO, Vector3: Vector3.ZERO, Color: BLACK }[this.of as string] ?? (this.of ? 0 : null); while (this.items.length > n) this.items.pop(); while (this.items.length < n) this.items.push(empty); return 0; }
  fill(v: T): void { this.items.fill(this.store(v)); }
  has(v: T): boolean { return this.find(v) >= 0; }
  find(v: T, from = 0): number { for (let i = Math.max(0, from); i < this.items.length; i++) if (eq(this.items[i], v)) return i; return -1; }
  rfind(v: T, from = -1): number { for (let i = from < 0 ? this.items.length + from : Math.min(from, this.items.length - 1); i >= 0; i--) if (eq(this.items[i], v)) return i; return -1; }
  count(v: T): number { return this.items.filter(x => eq(x, v)).length; }
  front(): T { return this.items[0] ?? (null as T); }
  back(): T { return this.items.at(-1) ?? (null as T); }
  reverse(): void { this.items.reverse(); }
  slice(begin: number, end = 2147483647, step = 1, deep = false): GDArray<T> {
    const n = this.items.length, out: T[] = [];
    const lim = (i: number) => Math.min(Math.max(i < 0 ? i + n : i, step < 0 ? -1 : 0), step < 0 ? n - 1 : n);
    if (step === 0) fail('Slice step cannot be zero.');
    if (n) for (let i = lim(begin), e = end < -n ? (step < 0 ? -1 : 0) : lim(end); step > 0 ? i < e : i > e; i += step) out.push(deep ? copy(this.items[i]) : this.items[i]!);
    return new GDArray(out, this.of);
  }
  concat(o: GDArray<any>): GDArray<T> { return new GDArray<T>([...this.items, ...o.items], this.of === o.of ? this.of : undefined); }
  duplicate(deep = false): GDArray<T> { return new GDArray(deep ? this.items.map(copy) : this.items, this.of); }
  assign(o: GDArray<T>): void { this.items = Array.from(o.items, v => this.store(v)); }
  map(f: Callable): GDArray<any> { return new GDArray(this.items.map(v => f.call(v))); }
  filter(f: Callable): GDArray<T> { return new GDArray(this.items.filter(v => truthy(f.call(v))), this.of); }
  reduce(f: Callable, start: any = null): any { let a = start, i = 0; if (a === null && this.items.length) a = this.items[i++]; for (; i < this.items.length; i++) a = f.call(a, this.items[i]); return a; }
  any(f: Callable): boolean { return this.items.some(v => truthy(f.call(v))); }
  all(f: Callable): boolean { return this.items.every(v => truthy(f.call(v))); }
  min(): T { return this.items.length ? this.items.reduce((a, b) => (lt(b, a) ? b : a)) : (null as T); }
  max(): T { return this.items.length ? this.items.reduce((a, b) => (lt(a, b) ? b : a)) : (null as T); }
  sort(): void { sortLikeGodot(this.items, lt); }
  /** Equal elements end up in the order Godot leaves them in: its sort is not stable. */
  sort_custom(f: Callable): void { sortLikeGodot(this.items, (a, b) => truthy(f.call(a, b))); }
  shuffle(): void { for (let i = this.items.length - 1; i >= 1; i--) { const j = globalRandom.rand() % (i + 1), t = this.items[j]!; this.items[j] = this.items[i]!; this.items[i] = t; } }
  pick_random(): T { return this.items.length ? this.items[globalRandom.rand() % this.items.length]! : fail('Can\'t take value from empty array.'); }
  equals(o: any): boolean { return o instanceof GDArray && o.items.length === this.items.length && this.items.every((v, i) => eq(v, o.items[i])); }
}
const copy = (x: any): any => (x instanceof GDArray || x instanceof GDDictionary ? x.duplicate(true) : x);

/** The introsort of core/templates/sort_array.h, step for step, so ties fall the same way. */
function sortLikeGodot<T>(a: T[], less: (a: T, b: T) => boolean): void {
  const swap = (i: number, j: number) => { const t = a[i]!; a[i] = a[j]!; a[j] = t; };
  const median = (x: number, y: number, z: number) => (less(a[x]!, a[y]!) ? (less(a[y]!, a[z]!) ? y : less(a[x]!, a[z]!) ? z : x) : less(a[x]!, a[z]!) ? x : less(a[y]!, a[z]!) ? z : y);
  const intro = (first: number, last: number, depth: number): void => {
    while (last - first > 16) {
      if (depth-- === 0) { a.splice(first, last - first, ...a.slice(first, last).sort((p, q) => (less(p, q) ? -1 : less(q, p) ? 1 : 0))); return; }
      const pivot = a[median(first, first + ((last - first) >> 1), last - 1)]!;
      let i = first, j = last;
      for (;;) { while (less(a[i]!, pivot)) i++; j--; while (less(pivot, a[j]!)) j--; if (i >= j) break; swap(i, j); i++; }
      intro(i, last, depth);
      last = i;
    }
  };
  const unguarded = (last: number, v: T) => { let next = last - 1; while (next >= 0 && less(v, a[next]!)) { a[last] = a[next]!; last = next--; } a[last] = v; };
  const n = a.length;
  if (!n) return;
  intro(0, n, 2 * Math.floor(Math.log2(n)));
  for (let i = 1; i < n; i++) { const v = a[i]!; if (i < 16 && less(v, a[0]!)) { a.splice(i, 1); a.unshift(v); } else unguarded(i, v); }
}

let nextId = 1;
const ids = new WeakMap<object, number>();
const idOf = (o: object) => { let i = ids.get(o); if (!i) ids.set(o, i = nextId++); return i; };
function keyOf(k: any): string | number | bigint | boolean | null {
  if (typeof k === 'string') return `s${k}`;
  if (typeof k !== 'object' || k === null) return k ?? null;
  if (isValue(k)) return `v${k.constructor.name}${k}`;
  return k instanceof GDArray ? `a${k.items.map(x => String(keyOf(x))).join('\u0000')}` : `o${idOf(k)}`;
}
/** Keeps insertion order; vectors and arrays are found by their value. */
export class GDDictionary<K = any, V = any> {
  private readonly map = new Map<any, [K, V]>();
  constructor(pairs: Iterable<readonly [K, V]> = []) { for (const [k, v] of pairs) this.put(k, v); }
  *[Symbol.iterator](): Iterator<K> { for (const [k] of this.map.values()) yield k; }
  *entries(): Generator<[K, V]> { for (const [k, v] of this.map.values()) yield [k, v]; }
  at(k: K): V { const e = this.map.get(keyOf(k)); return e ? e[1] : fail(`Invalid access to property or key '${str(k)}' on a base object of type 'Dictionary'.`); }
  put(k: K, v: V): void { const id = keyOf(k), e = this.map.get(id); if (e) e[1] = v; else this.map.set(id, [k, v]); }
  get(k: K, otherwise: any = null): V { const e = this.map.get(keyOf(k)); return e ? e[1] : otherwise; }
  set(k: K, v: V): boolean { this.put(k, v); return true; }
  get_or_add(k: K, v: any = null): V { if (!this.has(k)) this.put(k, v); return this.at(k); }
  has(k: K): boolean { return this.map.has(keyOf(k)); }
  has_all(keys: GDArray<K>): boolean { return keys.items.every(k => this.has(k)); }
  erase(k: K): boolean { return this.map.delete(keyOf(k)); }
  clear(): void { this.map.clear(); }
  size(): number { return this.map.size; }
  is_empty(): boolean { return this.map.size === 0; }
  keys(): GDArray<K> { return new GDArray([...this]); }
  values(): GDArray<V> { return new GDArray([...this.map.values()].map(e => e[1])); }
  find_key(v: V): K { for (const [k, x] of this.map.values()) if (eq(x, v)) return k; return null as K; }
  merge(o: GDDictionary<K, V>, overwrite = false): void { for (const [k, v] of o.entries()) if (overwrite || !this.has(k)) this.put(k, v); }
  merged(o: GDDictionary<K, V>, overwrite = false): GDDictionary<K, V> { const d = this.duplicate(); d.merge(o, overwrite); return d; }
  duplicate(deep = false): GDDictionary<K, V> { return new GDDictionary<K, V>([...this.entries()].map(([k, v]) => [k, deep ? copy(v) : v])); }
  equals(o: any): boolean { return o instanceof GDDictionary && o.size() === this.size() && [...this.entries()].every(([k, v]) => o.has(k) && eq(o.at(k), v)); }
}
export const enumDict = (e: Readonly<Record<string, number>>): GDDictionary<string, number> => new GDDictionary(Object.entries(e));

// ------------------------------------------------------------------------------------------------ random numbers
const mulHi = (a: number, b: number) => { const al = a & 65535, ah = a >>> 16, bl = b & 65535, bh = b >>> 16, m = ah * bl + ((al * bl) >>> 16), n = al * bh + (m & 65535); return (ah * bh + Math.floor(m / 65536) + Math.floor(n / 65536)) >>> 0; };
const CLZ = Math.clz32;
/** PCG32 with the state as two 32-bit halves. The same seed gives the same sequence as in Godot. */
class Pcg {
  hi = 0; lo = 0; seed = 0;
  static readonly INC_HI = Number(((1442695040888963407n << 1n | 1n) >> 32n) & 0xffffffffn); static readonly INC_LO = Number((1442695040888963407n << 1n | 1n) & 0xffffffffn);
  constructor(seed: number) { this.reseed(seed); }
  reseed(seed: number) { this.seed = seed; const s = BigInt.asUintN(64, BigInt(seed)); this.hi = this.lo = 0; this.rand(); this.plus(Number(s >> 32n), Number(s & 0xffffffffn)); this.rand(); }
  private plus(hi: number, lo: number) { const l = this.lo + lo; this.hi = (this.hi + hi + (l > 0xffffffff ? 1 : 0)) >>> 0; this.lo = l >>> 0; }
  rand(): number {
    const { hi, lo } = this, M = 0x4c957f2d;
    this.hi = (mulHi(lo, M) + Math.imul(hi, M) + Math.imul(lo, 0x5851f42d)) >>> 0; this.lo = Math.imul(lo, M) >>> 0;
    this.plus(Pcg.INC_HI, Pcg.INC_LO);
    const h = (hi >>> 18) ^ hi, l = ((hi << 14) | (lo >>> 18)) ^ lo, x = ((h << 5) | (l >>> 27)) >>> 0, r = hi >>> 27;
    return ((x >>> r) | (x << (-r & 31))) >>> 0;
  }
  bounded(n: number): number { const t = (4294967296 - n) % n; for (;;) { const r = this.rand(); if (r >= t) return r % n; } }
  randf(): number { const e = this.rand(); return e === 0 ? 0 : f32(f32((this.rand() | 0x80000001) >>> 0) * 2 ** (-32 - CLZ(e))); }
  randd(): number { const e = this.rand(); if (e === 0) return 0; const h = BigInt(this.rand()), s = (h << 32n) | BigInt(this.rand()) | 0x8000000000000001n; return Number(s) * 2 ** (-64 - CLZ(e)); }
  int(a: number, b: number): number { if (a === b) return a; const lo = Math.min(a, b), d = Math.max(a, b) - lo; return d >= 4294967295 ? this.rand() + lo : this.bounded(d + 1) + lo; }
  /** The 32-bit version, as RandomNumberGenerator.randfn() computes it. */
  normalf(mean: number, dev: number): number { let t = this.randf(); if (t < f32(EPS)) t = f32(t + f32(EPS)); const c = f32(Math.cos(f32(f32(TAU) * this.randf()))); return f32(mean + f32(dev * f32(c * f32(Math.sqrt(f32(-2 * f32(Math.log(t)))))))); }
  normal(mean: number, dev: number): number { let t = this.randd(); if (t < EPS) t += EPS; return mean + dev * (Math.cos(TAU * this.randd()) * Math.sqrt(-2 * Math.log(t))); }
}
const globalRandom = new Pcg(Math.floor(Math.random() * 2 ** 48));
export const seed = (n: number) => globalRandom.reseed(n);
export const randomize = () => globalRandom.reseed(Math.floor(Math.random() * 2 ** 48));
export const randi = () => globalRandom.rand();
export const randf = () => f32(globalRandom.rand()) / 4294967296;
export const randf_range = (a: number, b: number) => globalRandom.randd() * (b - a) + a;
export const randi_range = (a: number, b: number) => globalRandom.int(a, b);
export const randfn = (mean: number, dev: number) => globalRandom.normal(mean, dev);

// ------------------------------------------------------------------------------------------------ callables, signals, await
/** A method of an object, or a lambda with the object it was made in. */
export class Callable {
  readonly object: any; readonly method: string; private readonly fn: ((...a: any[]) => any) | null;
  constructor(object: any = null, method = '', fn: ((...a: any[]) => any) | null = null) { this.object = object; this.method = method; this.fn = fn; }
  call(...a: any[]): any {
    if (this.fn) return this.fn(...a);
    if (isNull(this.object) || typeof this.object[this.method] !== 'function') return fail(`Attempt to call a null or missing function '${this.method}'.`);
    return this.object[this.method](...a);
  }
  callv(a: GDArray): any { return this.call(...a.items); }
  call_deferred(...a: any[]): void { deferred.push(() => { if (this.is_valid()) this.call(...a); }); }
  bind(...b: any[]): Callable { return new Callable(this.object, this.method, (...a) => this.call(...a, ...b)); }
  bindv(b: GDArray): Callable { return this.bind(...b.items); }
  unbind(n: number): Callable { return new Callable(this.object, this.method, (...a) => this.call(...a.slice(0, Math.max(0, a.length - n)))); }
  is_valid(): boolean { return this.object instanceof GodotObject ? !this.object.$freed && (!!this.fn || typeof (this.object as any)[this.method] === 'function') : !!this.fn; }
  is_null(): boolean { return !this.fn && isNull(this.object); }
  get_object(): any { return this.object; }
  get_method(): string { return this.method; }
  equals(o: any): boolean { return o instanceof Callable && (this.fn || o.fn ? this.fn === o.fn : this.object === o.object && this.method === o.method); }
}
export const callable = (object: any, method: string): Callable => new Callable(object, method);
export const lambda = (owner: any, fn: (...a: any[]) => any): Callable => new Callable(owner, '<anonymous lambda>', fn);

const deferred: (() => void)[] = [];
/** Run what call_deferred() left behind, including what those calls add. */
export function flushDeferred(): void { for (let i = 0; i < deferred.length; i++) deferred[i]!(); deferred.length = 0; }

export const CONNECT_DEFERRED = 1, CONNECT_PERSIST = 2, CONNECT_ONE_SHOT = 4, CONNECT_REFERENCE_COUNTED = 8;
export class Signal {
  readonly object: any; readonly name: string; private slots: { to: Callable; flags: number; refs: number }[] = [];
  constructor(object: any, name: string) { this.object = object; this.name = name; }
  private slot(c: Callable) { return this.slots.find(s => s.to.equals(c)); }
  connect(to: Callable, flags = 0): number {
    const s = this.slot(to);
    if (s) { if (flags & CONNECT_REFERENCE_COUNTED) { s.refs++; return 0; } output.error(`Signal '${this.name}' is already connected to the given callable.`); return 31; }
    this.slots.push({ to, flags, refs: 1 });
    return 0;
  }
  disconnect(to: Callable): void { const s = this.slot(to); if (!s) { output.error(`Attempt to disconnect a nonexistent connection from '${this.name}'.`); return; } if (--s.refs <= 0) this.slots = this.slots.filter(x => x !== s); }
  is_connected(to: Callable): boolean { return !!this.slot(to); }
  has_connections(): boolean { return this.slots.length > 0; }
  get_connections(): GDArray { return new GDArray(this.slots.map(s => new GDDictionary<any, any>([['signal', this], ['callable', s.to], ['flags', s.flags]]))); }
  emit(...a: any[]): void {
    const now = this.slots.slice();
    for (const s of now) if (s.flags & CONNECT_ONE_SHOT) this.slots = this.slots.filter(x => x !== s);
    for (const s of now) {
      if (s.to.object instanceof GodotObject && s.to.object.$freed) { this.slots = this.slots.filter(x => x !== s); continue; }
      if (s.flags & CONNECT_DEFERRED) s.to.call_deferred(...a); else s.to.call(...a);
    }
  }
  get_name(): string { return this.name; }
  get_object(): any { return this.object; }
  toString() { return `${str(this.object)}::[signal]${this.name}`; }
}

/** A function that is waiting for a signal. It goes on inside emit(), as in Godot, and not in a later microtask. */
export class Coroutine {
  done = false; result: any = null; private waiting: ((v: any) => void)[] = [];
  private readonly owner: any; private readonly body: Generator<any, any, any>;
  constructor(owner: any, body: Generator<any, any, any>) { this.owner = owner; this.body = body; this.step(undefined); }
  private step(value: any): void {
    if (this.owner instanceof GodotObject && this.owner.$freed) return;
    const r = this.body.next(value);
    if (r.done) { this.done = true; this.result = r.value ?? null; for (const f of this.waiting.splice(0)) f(this.result); return; }
    if (r.value instanceof Coroutine) r.value.waiting.push(v => this.step(v));
    else (r.value as Signal).connect(new Callable(null, '', (...a) => this.step(a.length === 0 ? null : a.length === 1 ? a[0] : new GDArray(a))), CONNECT_ONE_SHOT);
  }
}
/** Start a function that contains await: runs up to the first signal it waits for. */
export function coroutine(owner: any, body: Generator<any, any, any>): any { const c = new Coroutine(owner, body); return c.done ? c.result : c; }
/** await x: a signal or a waiting function suspends the caller, any other value passes straight through. */
export function* wait(x: any): Generator<any, any, any> { return x instanceof Signal || (x instanceof Coroutine && !x.done) ? yield x : x instanceof Coroutine ? x.result : x; }

// ------------------------------------------------------------------------------------------------ objects
type Class<T> = new (...a: any[]) => T;
/** Class.new(…): makes the object with all its fields, then runs _init(…). */
export function create<T>(cls: Class<T>, ...args: any[]): T { const o = new cls() as any; if (o instanceof GodotObject) (o as any)._init(...args); return o; }
export const asType = <T>(x: any, cls: Class<T>): T => (x instanceof cls && !isNull(x) ? x : (null as T));
/** Godot checks when it runs that a value has the declared class; TypeScript only takes the word for it. */
export const cast = <T = any>(x: any): T => x;
export const is_instance_valid = (x: any): boolean => x instanceof GodotObject && !x.$freed;
/** For engine classes this runtime does not have: is the class of x, or one it extends, called this? */
export function isClass(x: any, name: string): boolean { for (let p = x && Object.getPrototypeOf(x); p; p = Object.getPrototypeOf(p)) if (p.constructor.name === name) return true; return false; }

export class GodotObject {
  static readonly CONNECT_DEFERRED = 1; static readonly CONNECT_PERSIST = 2; static readonly CONNECT_ONE_SHOT = 4; static readonly CONNECT_REFERENCE_COUNTED = 8;
  $freed = false;
  private $meta: Map<string, any> | null = null;
  private $signals: Map<string, Signal> | null = null;
  _init(..._args: any[]): void {}
  _to_string(): string { return `<${this.get_class()}#${this.get_instance_id()}>`; }
  toString(): string { return this._to_string(); }
  get_class(): string { return this.constructor.name; }
  is_class(name: string): boolean { return isClass(this, name); }
  get_instance_id(): number { return idOf(this); }
  get(name: string): any { return (this as any)[name] ?? null; }
  set(name: string, v: any): void { (this as any)[name] = v; }
  call(name: string, ...a: any[]): any { return invoke(this, name, ...a); }
  callv(name: string, a: GDArray): any { return invoke(this, name, ...a.items); }
  call_deferred(name: string, ...a: any[]): void { new Callable(this, name).call_deferred(...a); }
  set_deferred(name: string, v: any): void { deferred.push(() => { if (!this.$freed) this.set(name, v); }); }
  has_method(name: string): boolean { return typeof (this as any)[name] === 'function'; }
  has_meta(name: string): boolean { return !!this.$meta?.has(name); }
  get_meta(name: string, otherwise: any = null): any { return this.$meta?.get(name) ?? otherwise; }
  set_meta(name: string, v: any): void { (this.$meta ??= new Map()).set(name, v); }
  remove_meta(name: string): void { this.$meta?.delete(name); }
  private $signal(name: string): Signal { const s = (this as any)[name] ?? this.$signals?.get(name); return s instanceof Signal ? s : fail(`Nonexistent signal '${name}' on ${this.get_class()}.`); }
  add_user_signal(name: string): void { (this.$signals ??= new Map()).set(name, new Signal(this, name)); }
  has_signal(name: string): boolean { return (this as any)[name] instanceof Signal || !!this.$signals?.has(name); }
  emit_signal(name: string, ...a: any[]): number { this.$signal(name).emit(...a); return 0; }
  connect(name: string, to: Callable, flags = 0): number { return this.$signal(name).connect(to, flags); }
  disconnect(name: string, to: Callable): void { this.$signal(name).disconnect(to); }
  is_connected(name: string, to: Callable): boolean { return this.$signal(name).is_connected(to); }
  free(): void { this.$freed = true; }
  is_queued_for_deletion(): boolean { return false; }
}
export class RefCounted extends GodotObject {}
export class Resource extends RefCounted { resource_path = ''; resource_name = ''; readonly changed = new Signal(this, 'changed'); emit_changed(): void { this.changed.emit(); } }

export class RandomNumberGenerator extends RefCounted {
  private $r = new Pcg(Math.floor(Math.random() * 2 ** 48));
  get seed(): number { return this.$r.seed; }
  set seed(v: number) { this.$r.reseed(v); }
  get state(): number { return fit(BigInt(this.$r.hi) << 32n | BigInt(this.$r.lo)); }
  set state(v: number) { const s = BigInt.asUintN(64, BigInt(v)); this.$r.hi = Number(s >> 32n); this.$r.lo = Number(s & 0xffffffffn); }
  randomize(): void { this.$r.reseed(Math.floor(Math.random() * 2 ** 48)); }
  randi(): number { return this.$r.rand(); }
  randf(): number { return this.$r.randf(); }
  randf_range(a: number, b: number): number { return f32(f32(this.$r.randf() * f32(f32(b) - f32(a))) + f32(a)); }
  randi_range(a: number, b: number): number { return this.$r.int(a, b); }
  randfn(mean = 0, dev = 1): number { return this.$r.normalf(f32(mean), f32(dev)); }
}

// ------------------------------------------------------------------------------------------------ nodes
export const PROCESS_MODE_INHERIT = 0, PROCESS_MODE_PAUSABLE = 1, PROCESS_MODE_WHEN_PAUSED = 2, PROCESS_MODE_ALWAYS = 3, PROCESS_MODE_DISABLED = 4;
export class Node extends GodotObject {
  static readonly PROCESS_MODE_INHERIT = 0; static readonly PROCESS_MODE_PAUSABLE = 1; static readonly PROCESS_MODE_WHEN_PAUSED = 2; static readonly PROCESS_MODE_ALWAYS = 3; static readonly PROCESS_MODE_DISABLED = 4;
  readonly ready = new Signal(this, 'ready'); readonly renamed = new Signal(this, 'renamed');
  readonly tree_entered = new Signal(this, 'tree_entered'); readonly tree_exiting = new Signal(this, 'tree_exiting'); readonly tree_exited = new Signal(this, 'tree_exited');
  readonly child_entered_tree = new Signal(this, 'child_entered_tree'); readonly child_exiting_tree = new Signal(this, 'child_exiting_tree'); readonly child_order_changed = new Signal(this, 'child_order_changed');
  owner: Node = null!; scene_file_path = ''; unique_name_in_owner = false; process_mode = 0;
  $children: Node[] = []; $parent: Node | null = null; $tree: SceneTree | null = null; $first = true; $queued = false;
  $process = false; $physics = false; $input = false; $unhandled = false;
  private $name = ''; private $groups = new Set<string>(); private $priority = 0; private $physicsPriority = 0;

  _enter_tree(): void {}
  _exit_tree(): void {}
  /** Fields marked @onready are filled in here, just before _ready(). */
  $onready(): void {}
  _ready(): void {}
  _process(_delta: number): void {}
  _physics_process(_delta: number): void {}
  _input(_event: any): void {}
  _unhandled_input(_event: any): void {}

  get name(): string { return this.$name; }
  set name(v: string) { this.$name = v.replace(/[.:@/"%]/g, '_'); if (this.$parent) this.$parent.$unique(this); this.renamed.emit(); }
  get process_priority(): number { return this.$priority; }
  set process_priority(v: number) { this.$priority = v; this.$tree?.$changed(); }
  get process_physics_priority(): number { return this.$physicsPriority; }
  set process_physics_priority(v: number) { this.$physicsPriority = v; this.$tree?.$changed(); }

  $unique(c: Node): void { if (!c.$name || this.$children.some(o => o !== c && o.$name === c.$name)) c.$name = `@${c.$name || c.get_class()}@${nextId++}`; }
  add_child(c: Node, _force_readable = false, _internal = 0): void {
    if (c.$parent) { output.error(`Can't add child '${c.name}' to '${this.name}', already has a parent '${c.$parent.name}'.`); return; }
    if (c === this) { output.error(`Can't add child '${c.name}' to itself.`); return; }
    this.$unique(c);
    this.$children.push(c);
    c.$parent = this;
    if (this.$tree) { this.$tree.$changed(); c.$enter(this.$tree); if (!this.$first) c.$makeReady(); }
    this.child_order_changed.emit();
  }
  add_sibling(c: Node): void { const p = this.get_parent(); p.add_child(c); p.move_child(c, this.get_index() + 1); }
  remove_child(c: Node): void {
    if (c.$parent !== this) { output.error(`Cannot remove child node '${c.name}' as it is not a child of this node.`); return; }
    const tree = this.$tree;
    if (tree) c.$exit();
    this.$children = this.$children.filter(x => x !== c);
    c.$parent = null;
    if (tree) { tree.$changed(); c.$exited(); }
    this.child_order_changed.emit();
  }
  reparent(to: Node, keep_global = true): void { const g = keep_global && this instanceof Node3D ? this.global_transform : null; this.$parent?.remove_child(this); to.add_child(this); if (g) (this as unknown as Node3D).global_transform = g; }
  move_child(c: Node, to: number): void { const rest = this.$children.filter(x => x !== c); rest.splice(to < 0 ? rest.length + 1 + to : to, 0, c); this.$children = rest; this.$tree?.$changed(); this.child_order_changed.emit(); }
  $enter(tree: SceneTree): void {
    this.$tree = tree;
    this._enter_tree();
    this.tree_entered.emit();
    this.$parent?.child_entered_tree.emit(this);
    for (const c of this.$children.slice()) if (!c.$tree) c.$enter(tree);
  }
  $makeReady(): void {
    for (const c of this.$children.slice()) if (c.$first || c.$children.length) c.$makeReady();
    if (!this.$first) return;
    this.$first = false;
    const own = (k: '_process' | '_physics_process' | '_input' | '_unhandled_input') => this[k] !== Node.prototype[k];
    if (own('_process')) this.set_process(true);
    if (own('_physics_process')) this.set_physics_process(true);
    if (own('_input')) this.$input = true;
    if (own('_unhandled_input')) this.$unhandled = true;
    this.$engineReady();
    this.$onready();
    this._ready();
    this.ready.emit();
  }
  /** What the engine class itself does when it becomes ready, before the script. */
  $engineReady(): void {}
  /** The engine's own step of a node, before its _process() or _physics_process(). */
  $internal(_delta: number, _physics: boolean): void {}
  $exit(): void {
    for (const c of this.$children.slice().reverse()) c.$exit();
    this._exit_tree();
    this.tree_exiting.emit();
    this.$parent?.child_exiting_tree.emit(this);
    this.$tree = null;
  }
  $exited(): void { for (const c of this.$children.slice().reverse()) c.$exited(); this.tree_exited.emit(); }
  request_ready(): void { this.$first = true; }
  is_node_ready(): boolean { return !this.$first; }

  get_parent(): any { return this.$parent; }
  get_children(_internal = false): GDArray<any> { return new GDArray(this.$children); }
  get_child_count(_internal = false): number { return this.$children.length; }
  get_child(i: number): any { return this.$children.at(i) ?? fail(`Child index ${i} is out of bounds.`); }
  get_index(): number { return this.$parent ? this.$parent.$children.indexOf(this) : 0; }
  is_ancestor_of(n: Node): boolean { for (let p = n.$parent; p; p = p.$parent) if (p === this) return true; return false; }
  get_node_or_null<T = any>(path: string): T {
    let at: Node | null = this, rest = path;
    if (path.startsWith('/')) { if (!this.$tree) return null as T; at = this.$tree.root; rest = path.replace(/^\/root\/?/, ''); }
    for (const part of rest.split('/')) {
      if (!at) break;
      if (part === '' || part === '.') continue;
      const from: Node = at;
      at = part === '..' ? from.$parent : part.startsWith('%') ? from.$findUnique(part.slice(1)) : from.$children.find(c => c.$name === part) ?? null;
    }
    return (at ?? null) as T;
  }
  $findUnique(name: string): Node | null {
    const search = (n: Node, scene: Node): Node | null => { for (const c of n.$children) { if (c.unique_name_in_owner && c.$name === name && c.owner === scene) return c; const f = search(c, scene); if (f) return f; } return null; };
    return search(this, this) ?? (this.owner ? search(this.owner, this.owner) : null);
  }
  get_node<T = any>(path: string): T { return this.get_node_or_null<T>(path) ?? (output.error(`Node not found: "${path}" (relative to "${this.$path()}").`), null as T); }
  has_node(path: string): boolean { return this.get_node_or_null(path) !== null; }
  find_child(pattern: string, recursive = true, owned = true): any {
    const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
    for (const c of this.$children) { if ((!owned || c.owner) && re.test(c.$name)) return c; if (recursive) { const f = c.find_child(pattern, true, owned); if (f) return f; } }
    return null;
  }
  $path(): string { return this.$parent ? `${this.$parent.$path()}/${this.$name}` : (this.$tree?.root as Node | undefined) === this ? '/root' : this.$name; }
  get_path(): string { return this.is_inside_tree() ? this.$path() : ''; }
  is_inside_tree(): boolean { return this.$tree !== null; }
  get_tree(): SceneTree { return this.$tree!; }
  get_viewport(): Viewport { return this.$tree!.root; }
  create_tween(): Tween { const t = this.$tree ? this.$tree.create_tween() : fail('Can\'t create a Tween: the node is not in the tree.'); return t.bind_node(this); }

  add_to_group(g: string, _persistent = false): void { this.$groups.add(g); }
  remove_from_group(g: string): void { this.$groups.delete(g); }
  is_in_group(g: string): boolean { return this.$groups.has(g); }
  get_groups(): GDArray<string> { return new GDArray(this.$groups); }

  set_process(on: boolean): void { this.$process = on; }
  set_physics_process(on: boolean): void { this.$physics = on; }
  set_process_input(on: boolean): void { this.$input = on; }
  set_process_unhandled_input(on: boolean): void { this.$unhandled = on; }
  is_processing(): boolean { return this.$process; }
  is_physics_processing(): boolean { return this.$physics; }
  can_process(): boolean {
    let n: Node | null = this;
    while (n && n.process_mode === PROCESS_MODE_INHERIT) n = n.$parent;
    const mode = n?.process_mode ?? PROCESS_MODE_PAUSABLE, paused = !!this.$tree?.paused;
    return mode === PROCESS_MODE_ALWAYS || (mode === PROCESS_MODE_PAUSABLE ? !paused : mode === PROCESS_MODE_WHEN_PAUSED && paused);
  }
  get_process_delta_time(): number { return this.$tree?.$delta ?? 0; }
  get_physics_process_delta_time(): number { return this.$tree?.$physicsDelta ?? 0; }

  queue_free(): void { if (this.$tree) { if (!this.$queued) { this.$queued = true; this.$tree.$deleted.push(this); } } else { this.$queued = true; deferred.push(() => { if (!this.$freed) this.free(); }); } }
  override is_queued_for_deletion(): boolean { return this.$queued; }
  override free(): void {
    if (this.$parent) this.$parent.remove_child(this);
    for (const c of this.$children.slice().reverse()) c.free();
    this.$freed = true;
  }
  override _to_string(): string { return `${this.$name ? `${this.$name}:` : ''}<${this.get_class()}#${this.get_instance_id()}>`; }
}

/** The root of the tree. */
export class Viewport extends Node { set_input_as_handled(): void { this.$tree?.set_input_as_handled(); } is_input_handled(): boolean { return this.$tree?.$handled ?? false; } }

/** Where a node is in 3D. Rotation and scale are kept apart from the matrix until one of them is needed, as Godot does. */
export class Node3D extends Node {
  readonly visibility_changed = new Signal(this, 'visibility_changed');
  top_level = false;
  private $basis = Basis.IDENTITY; private $origin = Vector3.ZERO; private $euler = Vector3.ZERO; private $scale = Vector3.ONE; private $stale: 0 | 1 | 2 = 0; private $visible = true;
  /** Counts changes, so a renderer copies only what moved. */
  $version = 0;
  private $split(): void { if (this.$stale === 1) { this.$scale = this.$basis.get_scale(); this.$euler = this.$basis.get_euler_normalized(); this.$stale = 0; } }
  private $local(): Basis { if (this.$stale === 2) { this.$basis = Basis.from_euler(this.$euler).mul(Basis.from_scale(this.$scale)); this.$stale = 0; } return this.$basis; }
  get transform(): Transform3D { return new Transform3D(this.$local(), this.$origin); }
  set transform(t: Transform3D) { this.$basis = t.basis; this.$origin = t.origin; this.$stale = 1; this.$version++; }
  get basis(): Basis { return this.$local(); }
  set basis(b: Basis) { this.transform = new Transform3D(b, this.$origin); }
  get position(): Vector3 { return this.$origin; }
  set position(p: Vector3) { this.$origin = p; this.$version++; }
  get rotation(): Vector3 { this.$split(); return this.$euler; }
  set rotation(r: Vector3) { this.$split(); this.$euler = r; this.$stale = 2; this.$version++; }
  get rotation_degrees(): Vector3 { const r = this.rotation; return new Vector3(rad_to_deg(r.x), rad_to_deg(r.y), rad_to_deg(r.z)); }
  set rotation_degrees(d: Vector3) { this.rotation = new Vector3(deg_to_rad(d.x), deg_to_rad(d.y), deg_to_rad(d.z)); }
  get scale(): Vector3 { this.$split(); return this.$scale; }
  set scale(s: Vector3) { this.$split(); this.$scale = s; this.$stale = 2; this.$version++; }
  get quaternion(): Quaternion { return this.$local().get_rotation_quaternion(); }
  set quaternion(q: Quaternion) { const s = this.scale; this.$basis = Basis.from_quaternion(q).mul(Basis.from_scale(s)); this.$stale = 1; this.$version++; }
  private $space(): Node3D | null { return !this.top_level && this.$parent instanceof Node3D ? this.$parent : null; }
  get global_transform(): Transform3D { const p = this.$space(); return p ? p.global_transform.mul(this.transform) : this.transform; }
  set global_transform(t: Transform3D) { const p = this.$space(); this.transform = p ? p.global_transform.affine_inverse().mul(t) : t; }
  get global_basis(): Basis { return this.global_transform.basis; }
  set global_basis(b: Basis) { this.global_transform = new Transform3D(b, this.global_transform.origin); }
  get global_position(): Vector3 { return this.global_transform.origin; }
  set global_position(p: Vector3) { this.global_transform = new Transform3D(this.global_transform.basis, p); }
  get global_rotation(): Vector3 { return this.global_transform.basis.get_euler_normalized(); }
  set global_rotation(r: Vector3) { this.global_transform = new Transform3D(Basis.from_euler(r), this.global_transform.origin); }
  rotate(axis: Vector3, a: number): void { this.transform = new Transform3D(this.$local().rotated(axis, a), this.$origin); }
  rotate_x(a: number): void { this.rotate(new Vector3(1, 0, 0), a); }
  rotate_y(a: number): void { this.rotate(new Vector3(0, 1, 0), a); }
  rotate_z(a: number): void { this.rotate(new Vector3(0, 0, 1), a); }
  rotate_object_local(axis: Vector3, a: number): void { this.transform = this.transform.rotated_local(axis, a); }
  translate(o: Vector3): void { this.transform = this.transform.translated_local(o); }
  translate_object_local(o: Vector3): void { this.translate(o); }
  global_translate(o: Vector3): void { this.global_transform = this.global_transform.translated(o); }
  global_rotate(axis: Vector3, a: number): void { const t = this.global_transform; this.global_transform = new Transform3D(t.basis.rotated(axis, a), t.origin); }
  orthonormalize(): void { this.transform = this.transform.orthonormalized(); }
  look_at(target: Vector3, up: Vector3 = Vector3.UP, model_front = false): void { this.look_at_from_position(this.global_transform.origin, target, up, model_front); }
  look_at_from_position(from: Vector3, target: Vector3, up: Vector3 = Vector3.UP, model_front = false): void {
    if (from.is_equal_approx(target)) { output.error('Node origin and target are in the same position, look_at() failed.'); return; }
    const s = this.scale;
    this.global_transform = new Transform3D(Basis.looking_at(target.sub(from), up, model_front), from);
    this.scale = s;
  }
  to_local(p: Vector3): Vector3 { return this.global_transform.affine_inverse().xform(p); }
  to_global(p: Vector3): Vector3 { return this.global_transform.xform(p); }
  get_parent_node_3d(): Node3D { return (this.$parent instanceof Node3D ? this.$parent : null)!; }
  get visible(): boolean { return this.$visible; }
  set visible(v: boolean) { if (v === this.$visible) return; this.$visible = v; this.$version++; this.visibility_changed.emit(); }
  show(): void { this.visible = true; }
  hide(): void { this.visible = false; }
  is_visible_in_tree(): boolean { let n: Node | null = this; while (n instanceof Node3D) { if (!n.$visible) return false; n = n.$parent; } return this.is_inside_tree(); }
}

export class Timer extends Node {
  static readonly TIMER_PROCESS_PHYSICS = 0; static readonly TIMER_PROCESS_IDLE = 1;
  readonly timeout = new Signal(this, 'timeout');
  wait_time = 1; one_shot = false; autostart = false; paused = false; process_callback = 1;
  private $left = -1; private $on = false;
  get time_left(): number { return this.$left > 0 ? this.$left : 0; }
  start(seconds = -1): void { if (seconds > 0) this.wait_time = seconds; this.$left = this.wait_time; this.$on = true; }
  stop(): void { this.$left = -1; this.$on = false; this.autostart = false; }
  is_stopped(): boolean { return this.time_left <= 0; }
  override $engineReady(): void { if (this.autostart) { this.start(); this.autostart = false; } }
  override $internal(delta: number, physics: boolean): void {
    if (!this.$on || this.paused || physics !== (this.process_callback === 0)) return;
    this.$left -= delta;
    if (this.$left >= 0) return;
    if (this.one_shot) this.stop(); else this.$left += this.wait_time;
    this.timeout.emit();
  }
}
export class SceneTreeTimer extends RefCounted { readonly timeout = new Signal(this, 'timeout'); time_left = 0; $always = true; $physics = false; }

// Nodes that carry a place and a name here; godot-three.ts gives them their three.js object. What the engine class
// itself does (collisions, playing sounds, playing animations) is not part of this runtime.
export class VisualInstance3D extends Node3D {}
export class MeshInstance3D extends VisualInstance3D {}
export class Camera3D extends Node3D {}
export class Light3D extends VisualInstance3D {}
export class DirectionalLight3D extends Light3D {}
export class OmniLight3D extends Light3D {}
export class SpotLight3D extends Light3D {}
export class Marker3D extends Node3D {}
export class CollisionObject3D extends Node3D {}
export class PhysicsBody3D extends CollisionObject3D {}
export class StaticBody3D extends PhysicsBody3D {}
export class RigidBody3D extends PhysicsBody3D {}
export class Area3D extends CollisionObject3D {}
export class CollisionShape3D extends Node3D {}
export class CharacterBody3D extends PhysicsBody3D { velocity = Vector3.ZERO; up_direction = Vector3.UP; }

// ------------------------------------------------------------------------------------------------ tweens
type Ease = (t: number, d: number) => number;
const turn = (a: Ease, b: Ease): Ease => (t, d) => (t < d / 2 ? a(t * 2, d) / 2 : b(t * 2 - d, d) / 2 + 0.5);
const power = (n: number): [Ease, Ease, Ease] => [(t, d) => (t / d) ** n, (t, d) => 1 - (1 - t / d) ** n, (t, d) => { const u = t / d * 2; return u < 1 ? u ** n / 2 : 1 - (2 - u) ** n / 2; }];
const bounceOut: Ease = (t, d) => { let u = t / d; if (u < 1 / 2.75) return 7.5625 * u * u; if (u < 2 / 2.75) return 7.5625 * (u -= 1.5 / 2.75) * u + 0.75; if (u < 2.5 / 2.75) return 7.5625 * (u -= 2.25 / 2.75) * u + 0.9375; return 7.5625 * (u -= 2.625 / 2.75) * u + 0.984375; };
const springOut: Ease = (t, d) => { const u = t / d, r = 1 - u; return (Math.sin(u * PI * (0.2 + 2.5 * u * u * u)) * r ** 2.2 + u) * (1 + 1.2 * r); };
const mirror = (f: Ease): Ease => (t, d) => 1 - f(d - t, d);
const BACK_ = 1.70158, BACK2 = BACK_ * 1.525;
/** In, out and in-out for every TRANS_ constant, in its order; out-in is made of the first two. */
const EASES: [Ease, Ease, Ease][] = [
  [(t, d) => t / d, (t, d) => t / d, (t, d) => t / d],
  [(t, d) => 1 - Math.cos(t / d * (PI / 2)), (t, d) => Math.sin(t / d * (PI / 2)), (t, d) => (1 - Math.cos(PI * t / d)) / 2],
  power(5), power(4), power(2),
  [(t, d) => (t === 0 ? 0 : 2 ** (10 * (t / d - 1)) - 0.001), (t, d) => (t === d ? 1 : 1.001 * (1 - 2 ** (-10 * t / d))), (t, d) => { if (t === 0 || t === d) return t / d; const u = t / d * 2; return u < 1 ? 2 ** (10 * (u - 1)) / 2 - 0.0005 : 1.0005 / 2 * (2 - 2 ** (-10 * (u - 1))); }],
  [
    (t, d) => { let u = t / d; if (u === 0 || u === 1) return u; const p = d * 0.3; u -= 1; return -(2 ** (10 * u) * Math.sin((u * d - p / 4) * TAU / p)); },
    (t, d) => { const u = t / d, p = d * 0.3; return u === 0 || u === 1 ? u : 2 ** (-10 * u) * Math.sin((u * d - p / 4) * TAU / p) + 1; },
    (t, d) => { let u = t / (d / 2); if (u === 0 || u === 2) return u / 2; const p = d * 0.45; u -= 1; const w = Math.sin((u * d - p / 4) * TAU / p); return u < 0 ? -0.5 * 2 ** (10 * u) * w : 2 ** (-10 * u) * w * 0.5 + 1; },
  ],
  power(3),
  [(t, d) => 1 - Math.sqrt(1 - (t / d) ** 2), (t, d) => Math.sqrt(1 - (t / d - 1) ** 2), (t, d) => { const u = t / (d / 2); return u < 1 ? (1 - Math.sqrt(1 - u * u)) / 2 : (Math.sqrt(1 - (u - 2) ** 2) + 1) / 2; }],
  [mirror(bounceOut), bounceOut, turn(mirror(bounceOut), bounceOut)],
  [(t, d) => { const u = t / d; return u * u * ((BACK_ + 1) * u - BACK_); }, (t, d) => { const u = t / d - 1; return u * u * ((BACK_ + 1) * u + BACK_) + 1; }, (t, d) => { let u = t / (d / 2); if (u < 1) return u * u * ((BACK2 + 1) * u - BACK2) / 2; u -= 2; return (u * u * ((BACK2 + 1) * u + BACK2) + 2) / 2; }],
  [mirror(springOut), springOut, turn(mirror(springOut), springOut)],
];
function easeAt(trans: number, kind: number, t: number, d: number): number {
  if (d === 0) return 1;
  const e = EASES[trans] ?? fail(`Unknown transition ${trans}.`);
  return f32(kind === 3 ? turn(e[1], e[0])(t, d) : e[kind as 0 | 1 | 2](t, d));
}
const minus = (a: any, b: any): any => (typeof a === 'number' ? a - b : a.sub(b));
const blend = (a: any, delta: any, w: number): any => (typeof a === 'number' ? a + delta * w : typeof a?.add === 'function' && typeof a.mul === 'function' ? a.add(delta.mul(w)) : fail(`A tween of ${str(a)} is not in this runtime.`));
/** "position:y" and the like. */
const readPath = (o: any, path: string[]): any => path.reduce((v, k) => getField(v, k), o);
function writePath(o: any, path: string[], v: any): void { if (path.length === 1) { o[path[0]!] = v; return; } const inner = o[path[0]!]; o[path[0]!] = writeValue(inner, path.slice(1), v); }
const writeValue = (x: any, path: string[], v: any): any => put(x, path[0]!, path.length === 1 ? v : writeValue(getField(x, path[0]!), path.slice(1), v));

export class Tweener extends RefCounted {
  readonly finished = new Signal(this, 'finished');
  $elapsed = 0; $done = false; $delay = 0;
  $start(): void { this.$elapsed = 0; this.$done = false; }
  /** Use up time. Returns what is left when it is done, or -1 while it is busy. */
  $run(_delta: number, _tween: Tween): number { return -1; }
  protected end(left: number): number { this.$done = true; this.finished.emit(); return left; }
}
export class PropertyTweener extends Tweener {
  private readonly target: any; private readonly path: string[]; private readonly goal: any; private readonly time: number; private readonly whole: boolean;
  private initial: any; private final: any; private delta: any; private fromNow = true; private late = false; private relative = false; private trans = -1; private kind = -1;
  constructor(target: any = null, path = '', goal: any = null, time = 0, whole = false) { super(); this.target = target; this.path = path.split(':'); this.goal = this.final = goal; this.time = time; this.whole = whole; if (target) this.initial = readPath(target, this.path); }
  from(v: any): PropertyTweener { this.initial = v; this.fromNow = false; return this; }
  from_current(): PropertyTweener { this.fromNow = false; return this; }
  as_relative(): PropertyTweener { this.relative = true; return this; }
  set_trans(t: number): PropertyTweener { this.trans = t; return this; }
  set_ease(e: number): PropertyTweener { this.kind = e; return this; }
  set_delay(d: number): PropertyTweener { this.$delay = d; return this; }
  private measure(): void { this.final = this.relative ? add(this.initial, this.goal) : this.goal; this.delta = minus(this.final, this.initial); }
  private write(v: any): void { writePath(this.target, this.path, this.whole ? roundi(v) : v); }
  override $start(): void {
    super.$start();
    if (isNull(this.target)) return;
    if (this.fromNow) { if (is_zero_approx(this.$delay)) this.initial = readPath(this.target, this.path); else this.late = true; }
    this.measure();
  }
  override $run(delta: number, tween: Tween): number {
    if (this.$done) return delta;
    if (isNull(this.target)) return this.end(delta);
    this.$elapsed += delta;
    if (this.$elapsed < this.$delay) return -1;
    if (this.late) { this.initial = readPath(this.target, this.path); this.measure(); this.late = false; }
    const t = Math.min(this.$elapsed - this.$delay, this.time);
    if (t < this.time) { this.write(blend(this.initial, this.delta, easeAt(this.trans < 0 ? tween.$trans : this.trans, this.kind < 0 ? tween.$ease : this.kind, t, this.time))); return -1; }
    this.write(this.final);
    return this.end(this.$elapsed - this.$delay - this.time);
  }
}
export class IntervalTweener extends Tweener {
  private readonly time: number;
  constructor(time = 0) { super(); this.time = time; }
  override $run(delta: number): number { if (this.$done) return delta; this.$elapsed += delta; return this.$elapsed < this.time ? -1 : this.end(this.$elapsed - this.time); }
}
export class CallbackTweener extends Tweener {
  private readonly to: Callable;
  constructor(to: Callable = new Callable()) { super(); this.to = to; }
  set_delay(d: number): CallbackTweener { this.$delay = d; return this; }
  override $run(delta: number): number { if (this.$done) return delta; if (!this.to.is_valid()) return this.end(delta); this.$elapsed += delta; if (this.$elapsed < this.$delay) return -1; this.to.call(); return this.end(this.$elapsed - this.$delay); }
}
export class MethodTweener extends Tweener {
  private readonly to: Callable; private readonly initial: any; private readonly final: any; private readonly time: number; private trans = -1; private kind = -1;
  constructor(to: Callable = new Callable(), from: any = 0, final: any = 0, time = 0) { super(); this.to = to; this.initial = from; this.final = final; this.time = time; }
  set_trans(t: number): MethodTweener { this.trans = t; return this; }
  set_ease(e: number): MethodTweener { this.kind = e; return this; }
  set_delay(d: number): MethodTweener { this.$delay = d; return this; }
  override $run(delta: number, tween: Tween): number {
    if (this.$done) return delta;
    if (!this.to.is_valid()) return this.end(delta);
    this.$elapsed += delta;
    if (this.$elapsed < this.$delay) return -1;
    const t = Math.min(this.$elapsed - this.$delay, this.time);
    this.to.call(t < this.time ? blend(this.initial, minus(this.final, this.initial), easeAt(this.trans < 0 ? tween.$trans : this.trans, this.kind < 0 ? tween.$ease : this.kind, t, this.time)) : this.final);
    return t < this.time ? -1 : this.end(this.$elapsed - this.$delay - this.time);
  }
}
export class Tween extends RefCounted {
  static readonly TWEEN_PROCESS_PHYSICS = 0; static readonly TWEEN_PROCESS_IDLE = 1; static readonly TWEEN_PAUSE_BOUND = 0; static readonly TWEEN_PAUSE_STOP = 1; static readonly TWEEN_PAUSE_PROCESS = 2;
  static readonly TRANS_LINEAR = 0; static readonly TRANS_SINE = 1; static readonly TRANS_QUINT = 2; static readonly TRANS_QUART = 3; static readonly TRANS_QUAD = 4; static readonly TRANS_EXPO = 5; static readonly TRANS_ELASTIC = 6; static readonly TRANS_CUBIC = 7; static readonly TRANS_CIRC = 8; static readonly TRANS_BOUNCE = 9; static readonly TRANS_BACK = 10; static readonly TRANS_SPRING = 11;
  static readonly EASE_IN = 0; static readonly EASE_OUT = 1; static readonly EASE_IN_OUT = 2; static readonly EASE_OUT_IN = 3;
  readonly finished = new Signal(this, 'finished'); readonly step_finished = new Signal(this, 'step_finished'); readonly loop_finished = new Signal(this, 'loop_finished');
  $trans = 0; $ease = 2; $physics = false; $valid = true;
  private steps: Tweener[][] = []; private node: Node | null = null; private bound = false; private pauseMode = 0; private running = true; private dead = false; private started = false;
  private at = -1; private loops = 1; private rounds = 0; private speed = 1; private total = 0; private side = false; private sideDefault = false;
  private append<T extends Tweener>(t: T): T {
    if (this.started) fail('Can\'t append to a Tween that has started. Use stop() first.');
    if (this.side) this.at = Math.max(this.at, 0); else this.at++;
    this.side = this.sideDefault;
    (this.steps[this.at] ??= []).push(t);
    return t;
  }
  /** whole: the property is declared as an int, so it stores whole numbers on the way. */
  tween_property(target: any, path: string, final: any, seconds: number, whole = false): PropertyTweener { return this.append(new PropertyTweener(target, path, final, seconds, whole)); }
  tween_interval(seconds: number): IntervalTweener { return this.append(new IntervalTweener(seconds)); }
  tween_callback(to: Callable): CallbackTweener { return this.append(new CallbackTweener(to)); }
  tween_method(to: Callable, from: any, final: any, seconds: number): MethodTweener { return this.append(new MethodTweener(to, from, final, seconds)); }
  set_parallel(on = true): Tween { this.sideDefault = this.side = on; return this; }
  parallel(): Tween { this.side = true; return this; }
  chain(): Tween { this.side = false; return this; }
  set_trans(t: number): Tween { this.$trans = t; return this; }
  set_ease(e: number): Tween { this.$ease = e; return this; }
  set_loops(n = 0): Tween { this.loops = n; return this; }
  get_loops_left(): number { return this.loops <= 0 ? -1 : this.loops - this.rounds; }
  set_speed_scale(n: number): Tween { this.speed = n; return this; }
  set_process_mode(mode: number): Tween { this.$physics = mode === 0; return this; }
  set_pause_mode(mode: number): Tween { this.pauseMode = mode; return this; }
  bind_node(n: Node): Tween { this.node = n; this.bound = true; return this; }
  stop(): void { this.started = this.running = this.dead = false; }
  pause(): void { this.running = false; }
  play(): void { if (!this.$valid) fail('Tween invalid. Either finished or created outside scene tree.'); this.dead = false; this.running = true; }
  kill(): void { this.running = this.$valid = false; this.dead = true; }
  is_running(): boolean { return this.running; }
  is_valid(): boolean { return this.$valid; }
  get_total_elapsed_time(): number { return this.total; }
  custom_step(delta: number): boolean { const r = this.running; this.running = true; const more = this.$step(delta); this.running = this.running && r; return more; }
  $mayRun(paused: boolean): boolean { return this.pauseMode === 2 || (this.pauseMode === 0 && this.node && !isNull(this.node) && this.node.is_inside_tree() ? this.node.can_process() : !paused); }
  private begin(): void { for (const t of this.steps[this.at]!) t.$start(); }
  /** Returns false when the tween is over and can be dropped. */
  $step(delta: number): boolean {
    if (this.dead) return false;
    if (this.bound) { if (isNull(this.node)) return false; if (!this.node!.is_inside_tree()) return true; }
    if (!this.running) return true;
    if (!this.started) { if (!this.steps.length) { output.error('Tween started with no Tweeners.'); return false; } this.at = this.rounds = this.total = 0; this.begin(); this.started = true; }
    let left = delta * this.speed, turns = 0;
    this.total += left;
    while (left > 0 && this.running) {
      let used = left, busy = false;
      for (const t of this.steps[this.at]!) { const r = t.$run(left, this); if (r < 0) { busy = true; used = 0; } else used = Math.min(used, r); }
      left = used;
      if (busy) continue;
      this.step_finished.emit(this.at++);
      if (this.at < this.steps.length) { this.begin(); continue; }
      if (++this.rounds === this.loops) { this.running = false; this.dead = true; this.finished.emit(); break; }
      this.loop_finished.emit(this.rounds);
      this.at = 0;
      this.begin();
      if (++turns > 10000) fail('Infinite loop detected: a tween that repeats needs a step that takes time.');
    }
    return true;
  }
}

// ------------------------------------------------------------------------------------------------ the scene tree and its frames
let current: SceneTree | null = null;
export class SceneTree extends GodotObject {
  readonly process_frame = new Signal(this, 'process_frame'); readonly physics_frame = new Signal(this, 'physics_frame'); readonly node_added = new Signal(this, 'node_added');
  readonly root: Viewport = new Viewport();
  current_scene: Node = null!; paused = false;
  $delta = 0; $physicsDelta = 0; $deleted: Node[] = [];
  private $tweens: Tween[] = []; private $timers: SceneTreeTimer[] = []; private $order: Node[] | null = null; private $frame = 0;
  constructor() { super(); current = this; this.root.name = 'root'; this.root.$enter(this); this.root.$makeReady(); }
  $changed(): void { this.$order = null; }
  private $nodes(physics: boolean): Node[] {
    if (!this.$order) { const out: Node[] = []; const visit = (n: Node) => { out.push(n); for (const c of n.$children) visit(c); }; visit(this.root); this.$order = out; }
    const key = physics ? 'process_physics_priority' : 'process_priority';
    return this.$order.some(n => n[key] !== 0) ? this.$order.slice().sort((a, b) => a[key] - b[key]) : this.$order;
  }
  private $step(delta: number, physics: boolean): void {
    for (const n of this.$nodes(physics)) {
      if (n.$tree !== this || !n.can_process()) continue;
      n.$internal(delta, physics);
      if (n.$tree !== this) continue;
      if (physics) { if (n.$physics) n._physics_process(delta); } else if (n.$process) n._process(delta);
    }
  }
  private $tick(delta: number, physics: boolean): void {
    const last = this.$timers.at(-1);
    for (const t of this.$timers.slice()) {
      if ((physics === t.$physics) && (t.$always || !this.paused)) { t.time_left -= delta; if (t.time_left <= 0) { t.timeout.emit(); this.$timers = this.$timers.filter(x => x !== t); } }
      if (t === last) break;
    }
  }
  create_tween(): Tween { const t = new Tween(); this.$tweens.push(t); return t; }
  private $tween(delta: number, physics: boolean): void {
    for (const t of this.$tweens.slice()) if (t.$physics === physics && t.$mayRun(this.paused) && !t.$step(delta)) { t.$valid = false; this.$tweens = this.$tweens.filter(x => x !== t); }
  }
  $flushDeleted(): void { for (let i = 0; i < this.$deleted.length; i++) { const n = this.$deleted[i]!; if (!n.$freed) n.free(); } this.$deleted.length = 0; }
  /** One fixed step: _physics_process() of every node, then deferred calls, timers and queue_free(). */
  physics_step(delta = 1 / 60): void {
    this.$physicsDelta = delta;
    Input.$begin(true);
    this.physics_frame.emit();
    this.$step(delta, true);
    flushDeferred();
    this.$tick(delta, true);
    this.$tween(delta, true);
    this.$flushDeleted();
    flushDeferred();
    Input.$end(true);
  }
  /** One drawn frame: _process() of every node, then deferred calls, queue_free() and timers. */
  process_step(delta: number): void {
    this.$delta = delta;
    this.$frame++;
    Input.$begin(false);
    this.process_frame.emit();
    flushDeferred();
    this.$step(delta, false);
    flushDeferred();
    this.$flushDeleted();
    this.$tick(delta, false);
    this.$tween(delta, false);
    flushDeferred();
    Input.$end(false);
  }
  /** One turn of the main loop: the input that came in, the fixed steps that are due, one drawn frame. */
  frame(delta: number, steps = 1, fixed = 1 / 60): void { Input.$flush(e => this.input(e)); for (let i = 0; i < steps; i++) this.physics_step(fixed); this.process_step(delta); }
  /** Deliver an input event: _input() from the last node to the first, then _unhandled_input() unless one handled it. */
  input(event: InputEvent): void {
    this.$handled = false;
    for (const kind of ['$input', '$unhandled'] as const) for (const n of this.$nodes(false).slice().reverse()) {
      if (this.$handled) return;
      if (n.$tree === this && n[kind] && n.can_process()) { if (kind === '$input') n._input(event); else n._unhandled_input(event); }
    }
  }
  $handled = false;
  set_input_as_handled(): void { this.$handled = true; }
  create_timer(seconds: number, process_always = true, process_in_physics = false, _ignore_time_scale = false): SceneTreeTimer {
    const t = new SceneTreeTimer(); t.time_left = seconds; t.$always = process_always; t.$physics = process_in_physics; this.$timers.push(t); return t;
  }
  get_nodes_in_group(g: string): GDArray<any> { return new GDArray(this.$nodes(false).filter(n => n.is_in_group(g)).slice()); }
  get_first_node_in_group(g: string): any { return this.$nodes(false).find(n => n.is_in_group(g)) ?? null; }
  get_node_count_in_group(g: string): number { return this.get_nodes_in_group(g).size(); }
  has_group(g: string): boolean { return this.$nodes(false).some(n => n.is_in_group(g)); }
  call_group(g: string, method: string, ...a: any[]): void { for (const n of this.get_nodes_in_group(g).items) if (!isNull(n) && n.has_method(method)) n.call(method, ...a); }
  set_group(g: string, name: string, v: any): void { for (const n of this.get_nodes_in_group(g).items) if (!isNull(n)) n.set(name, v); }
  queue_delete(n: Node): void { n.queue_free(); }
  get_frame(): number { return this.$frame; }
  quit(_code = 0): void { this.quitting = true; }
  quitting = false;
}
/** An autoload by the name it has in the project settings. Add it with tree.root.add_child() before the first scene. */
export function autoload<T = any>(name: string): T { return current?.root.get_node_or_null<T>(name) ?? fail(`Autoload ${name} is not in the tree: create it, set its name and add it to tree.root before the main scene.`); }

/** Scenes by their res:// path. A ported scene registers the function that builds its node tree. */
export class PackedScene extends Resource { private readonly build: () => Node; constructor(path = '', build: () => Node = () => fail(`Scene ${path} is empty.`)) { super(); this.resource_path = path; this.build = build; } instantiate(_state = 0): any { const n = this.build(); n.scene_file_path = this.resource_path; return n; } }
const resources = new Map<string, any>();
export function registerScene(path: string, build: () => Node): void { resources.set(path, new PackedScene(path, build)); }
export function registerResource(path: string, value: any): void { resources.set(path, value); }
export function load(path: string): any {
  if (resources.has(path)) return resources.get(path);
  // A constant with preload() is read while the modules load, so a scene may still be registered after this.
  return /\.t?scn$/.test(path) ? new PackedScene(path, () => (resources.get(path) ?? fail(`Scene ${path} is not registered: call registerScene('${path}', …).`)).instantiate()) : fail(`Resource ${path} is not registered: call registerResource('${path}', …).`);
}

// ------------------------------------------------------------------------------------------------ input and time
/** KEY_ESCAPE is KEY.ESCAPE here; the numbers are Godot's. */
export const KEY = { NONE: 0, SPECIAL: 4194304, ESCAPE: 4194305, TAB: 4194306, BACKTAB: 4194307, BACKSPACE: 4194308, ENTER: 4194309, KP_ENTER: 4194310, INSERT: 4194311, DELETE: 4194312, PAUSE: 4194313, PRINT: 4194314, SYSREQ: 4194315, CLEAR: 4194316, HOME: 4194317, END: 4194318, LEFT: 4194319, UP: 4194320, RIGHT: 4194321, DOWN: 4194322, PAGEUP: 4194323, PAGEDOWN: 4194324, SHIFT: 4194325, CTRL: 4194326, META: 4194327, ALT: 4194328, CAPSLOCK: 4194329, NUMLOCK: 4194330, SCROLLLOCK: 4194331, F1: 4194332, F2: 4194333, F3: 4194334, F4: 4194335, F5: 4194336, F6: 4194337, F7: 4194338, F8: 4194339, F9: 4194340, F10: 4194341, F11: 4194342, F12: 4194343, F13: 4194344, F14: 4194345, F15: 4194346, F16: 4194347, F17: 4194348, F18: 4194349, F19: 4194350, F20: 4194351, F21: 4194352, F22: 4194353, F23: 4194354, F24: 4194355, F25: 4194356, F26: 4194357, F27: 4194358, F28: 4194359, F29: 4194360, F30: 4194361, F31: 4194362, F32: 4194363, F33: 4194364, F34: 4194365, F35: 4194366, KP_MULTIPLY: 4194433, KP_DIVIDE: 4194434, KP_SUBTRACT: 4194435, KP_PERIOD: 4194436, KP_ADD: 4194437, KP_0: 4194438, KP_1: 4194439, KP_2: 4194440, KP_3: 4194441, KP_4: 4194442, KP_5: 4194443, KP_6: 4194444, KP_7: 4194445, KP_8: 4194446, KP_9: 4194447, MENU: 4194370, HYPER: 4194371, HELP: 4194373, BACK: 4194376, FORWARD: 4194377, STOP: 4194378, REFRESH: 4194379, VOLUMEDOWN: 4194380, VOLUMEMUTE: 4194381, VOLUMEUP: 4194382, MEDIAPLAY: 4194388, MEDIASTOP: 4194389, MEDIAPREVIOUS: 4194390, MEDIANEXT: 4194391, MEDIARECORD: 4194392, HOMEPAGE: 4194393, FAVORITES: 4194394, SEARCH: 4194395, STANDBY: 4194396, OPENURL: 4194397, LAUNCHMAIL: 4194398, LAUNCHMEDIA: 4194399, LAUNCH0: 4194400, LAUNCH1: 4194401, LAUNCH2: 4194402, LAUNCH3: 4194403, LAUNCH4: 4194404, LAUNCH5: 4194405, LAUNCH6: 4194406, LAUNCH7: 4194407, LAUNCH8: 4194408, LAUNCH9: 4194409, LAUNCHA: 4194410, LAUNCHB: 4194411, LAUNCHC: 4194412, LAUNCHD: 4194413, LAUNCHE: 4194414, LAUNCHF: 4194415, GLOBE: 4194416, KEYBOARD: 4194417, JIS_EISU: 4194418, JIS_KANA: 4194419, SPACE: 32, EXCLAM: 33, QUOTEDBL: 34, NUMBERSIGN: 35, DOLLAR: 36, PERCENT: 37, AMPERSAND: 38, APOSTROPHE: 39, PARENLEFT: 40, PARENRIGHT: 41, ASTERISK: 42, PLUS: 43, COMMA: 44, MINUS: 45, PERIOD: 46, SLASH: 47, "0": 48, "1": 49, "2": 50, "3": 51, "4": 52, "5": 53, "6": 54, "7": 55, "8": 56, "9": 57, COLON: 58, SEMICOLON: 59, LESS: 60, EQUAL: 61, GREATER: 62, QUESTION: 63, AT: 64, A: 65, B: 66, C: 67, D: 68, E: 69, F: 70, G: 71, H: 72, I: 73, J: 74, K: 75, L: 76, M: 77, N: 78, O: 79, P: 80, Q: 81, R: 82, S: 83, T: 84, U: 85, V: 86, W: 87, X: 88, Y: 89, Z: 90, BRACKETLEFT: 91, BACKSLASH: 92, BRACKETRIGHT: 93, ASCIICIRCUM: 94, UNDERSCORE: 95, QUOTELEFT: 96, BRACELEFT: 123, BAR: 124, BRACERIGHT: 125, ASCIITILDE: 126, YEN: 165, SECTION: 167 } as const;
export const MOUSE_BUTTON = { NONE: 0, LEFT: 1, RIGHT: 2, MIDDLE: 3, WHEEL_UP: 4, WHEEL_DOWN: 5, WHEEL_LEFT: 6, WHEEL_RIGHT: 7, XBUTTON1: 8, XBUTTON2: 9, MASK_LEFT: 1, MASK_RIGHT: 2, MASK_MIDDLE: 4, MASK_MB_XBUTTON1: 128, MASK_MB_XBUTTON2: 256 } as const;
/** What happened, as _input() gets it. */
export class InputEvent extends Resource {
  device = 0;
  is_pressed(): boolean { return false; }
  is_released(): boolean { return !this.is_pressed(); }
  is_echo(): boolean { return false; }
  is_action(name: string, _exact = false): boolean { return Input.$matches(this, name); }
  is_action_pressed(name: string, allow_echo = false, _exact = false): boolean { return this.is_action(name) && this.is_pressed() && (allow_echo || !this.is_echo()); }
  is_action_released(name: string, _exact = false): boolean { return this.is_action(name) && !this.is_pressed(); }
}
export class InputEventWithModifiers extends InputEvent { alt_pressed = false; shift_pressed = false; ctrl_pressed = false; meta_pressed = false; }
export class InputEventKey extends InputEventWithModifiers {
  pressed = false; keycode = 0; physical_keycode = 0; unicode = 0; echo = false;
  override is_pressed(): boolean { return this.pressed; }
  override is_echo(): boolean { return this.echo; }
}
export class InputEventMouse extends InputEventWithModifiers { button_mask = 0; position = Vector2.ZERO; global_position = Vector2.ZERO; }
export class InputEventMouseButton extends InputEventMouse {
  factor = 1; button_index = 0; pressed = false; double_click = false; canceled = false;
  override is_pressed(): boolean { return this.pressed; }
}
export class InputEventMouseMotion extends InputEventMouse { relative = Vector2.ZERO; screen_relative = Vector2.ZERO; velocity = Vector2.ZERO; }
export class InputEventAction extends InputEvent { action = ''; pressed = false; strength = 1; override is_pressed(): boolean { return this.pressed; } }

type Action = { strength: number; pressed: boolean; frame: [number, number]; up: [number, number]; deadzone: number; keys: readonly number[]; buttons: readonly number[] };
class InputState {
  private actions = new Map<string, Action>(); private now: [number, number] = [0, 0]; private physics = false;
  private keys = new Set<number>(); private physical = new Set<number>(); private buttons = new Set<number>(); private queue: InputEvent[] = [];
  mouse_mode = 0; readonly MOUSE_MODE_VISIBLE = 0; readonly MOUSE_MODE_HIDDEN = 1; readonly MOUSE_MODE_CAPTURED = 2;
  $begin(physics: boolean): void { this.physics = physics; }
  $end(physics: boolean): void { this.now[physics ? 1 : 0]++; }
  /** Declare an action of the project's input map, with the Godot codes of its keys and mouse buttons. */
  add_action(name: string, deadzone = 0.2, keys: readonly number[] = [], buttons: readonly number[] = []): void { if (!this.actions.has(name)) this.actions.set(name, { strength: 0, pressed: false, frame: [-1, -1], up: [-1, -1], deadzone, keys, buttons }); }
  has_action(name: string): boolean { return this.actions.has(name); }
  private get(name: string): Action { return this.actions.get(name) ?? fail(`The InputMap action "${name}" doesn't exist: call Input.add_action('${name}').`); }
  private stamp(): [number, number] { return [this.now[0], this.now[1]]; }
  $matches(e: InputEvent, name: string): boolean {
    const a = this.get(name);
    return e instanceof InputEventKey ? a.keys.includes(e.physical_keycode || e.keycode) || a.keys.includes(e.keycode) : e instanceof InputEventMouseButton ? a.buttons.includes(e.button_index) : e instanceof InputEventAction && e.action === name;
  }
  /** Events wait here until the next frame starts, as in Godot. */
  parse_input_event(e: InputEvent): void { this.queue.push(e); }
  $flush(deliver: (e: InputEvent) => void): void {
    for (const e of this.queue.splice(0)) {
      const on = e.is_pressed(), set = <T>(s: Set<T>, v: T) => { if (on) s.add(v); else s.delete(v); };
      if (e instanceof InputEventKey) { if (e.keycode) set(this.keys, e.keycode); if (e.physical_keycode) set(this.physical, e.physical_keycode); }
      if (e instanceof InputEventMouseButton) set(this.buttons, e.button_index);
      if (!e.is_echo()) for (const name of this.actions.keys()) if (this.$matches(e, name)) { if (on) this.action_press(name, e instanceof InputEventAction ? e.strength : 1); else this.action_release(name); }
      deliver(e);
    }
  }
  is_key_pressed(k: number): boolean { return this.keys.has(k); }
  is_physical_key_pressed(k: number): boolean { return this.physical.has(k); }
  is_mouse_button_pressed(b: number): boolean { return this.buttons.has(b); }
  is_anything_pressed(): boolean { return this.keys.size + this.buttons.size > 0 || [...this.actions.values()].some(a => a.pressed); }
  action_press(name: string, strength = 1): void { const a = this.get(name); if (!a.pressed) a.frame = this.stamp(); a.pressed = true; a.strength = strength; }
  action_release(name: string): void { const a = this.get(name); if (a.pressed) a.up = this.stamp(); a.pressed = false; a.strength = 0; }
  is_action_pressed(name: string): boolean { return this.get(name).pressed; }
  is_action_just_pressed(name: string): boolean { const a = this.get(name), i = this.physics ? 1 : 0; return a.pressed && a.frame[i] === this.now[i]; }
  is_action_just_released(name: string): boolean { const a = this.get(name), i = this.physics ? 1 : 0; return !a.pressed && a.up[i] === this.now[i]; }
  get_action_strength(name: string): number { return f32(this.get(name).strength); }
  get_action_raw_strength(name: string): number { return f32(this.get(name).strength); }
  get_axis(negative: string, positive: string): number { return f32(this.get_action_strength(positive) - this.get_action_strength(negative)); }
  get_vector(nx: string, px: string, ny: string, py: string, deadzone = -1): Vector2 {
    const v = new Vector2(this.get_action_raw_strength(px) - this.get_action_raw_strength(nx), this.get_action_raw_strength(py) - this.get_action_raw_strength(ny));
    const d = deadzone < 0 ? f32(0.25 * f32(f32(f32(f32(this.get(px).deadzone) + f32(this.get(nx).deadzone)) + f32(this.get(py).deadzone)) + f32(this.get(ny).deadzone))) : f32(deadzone), l = v.length();
    return l <= d ? Vector2.ZERO : l > 1 ? v.div(l) : v.mul(f32(inverse_lerp(d, 1, l) / l));
  }
}
export const Input = new InputState();
export const Time = { get_ticks_msec: () => Math.floor(performance.now()), get_ticks_usec: () => Math.floor(performance.now() * 1000), get_unix_time_from_system: () => Date.now() / 1000 };
export const Engine = { physics_ticks_per_second: 60, time_scale: 1, is_editor_hint: () => false, get_physics_ticks_per_second: () => 60, get_process_frames: () => current?.get_frame() ?? 0 };
