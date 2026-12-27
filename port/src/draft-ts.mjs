// port_draft for three.js: GDScript → TypeScript on the runtime in port/templates/threejs/godot.ts.
// The draft keeps GDScript's rules where JavaScript differs: whole-number division and 64-bit ints, vectors as
// values, == by content, lambdas that copy what they capture, await that continues inside emit(). That needs types,
// so every expression is translated together with its type: declared, inferred from the code, read from the scenes or
// from the other scripts of the project. Where the type decides the result and cannot be known, the line gets a
// PORT: comment. An engine API the runtime does not have gets one too, and fails loudly when it is reached.
import fs from 'node:fs/promises';
import path from 'node:path';
import { walk, pascalCase, kebabCase } from './util.mjs';
import { snapshot, members as apiMembers, resolveVersion } from './apicheck.mjs';
import { parseGdscript, walkTree, GdSyntaxError } from './gdparse.mjs';

// ------------------------------------------------------------------------------------------------ what the runtime has
/** "a:float b:Vector3 c" → Map(a → 'float', b → 'Vector3', c → null). A test checks every name against godot.ts. */
const sig = text => new Map(text.trim().split(/\s+/).filter(Boolean).map(x => { const [n, t] = x.split(':'); return [n, t ?? null]; }));
const vec = (T, F, n, extra = '') => ({ props: sig(['x', 'y', 'z'].slice(0, n).map(c => `${c}:float`).join(' ')), methods: sig(`length:float length_squared:float normalized:${T} is_normalized:bool dot:float distance_to:float distance_squared_to:float direction_to:${T} angle_to:float
  lerp:${T} move_toward:${T} limit_length:${T} slide:${T} reflect:${T} bounce:${T} project:${T} abs:${T} sign:${T} floor:${T} ceil:${T} round:${T} min:${T} max:${T} clamp:${T} snapped:${T} is_equal_approx:bool is_zero_approx:bool ${extra}`), consts: sig(F), item: 'float' });
const veci = (T, F, n, extra = '') => ({ props: sig(['x', 'y', 'z'].slice(0, n).map(c => `${c}:int`).join(' ')), methods: sig(`length:float length_squared:int distance_to:float distance_squared_to:int abs:${T} sign:${T} min:${T} max:${T} clamp:${T} ${extra}`), consts: sig(F), item: 'int' });
export const VALUES = {
  Vector2: vec('Vector2', 'ZERO:Vector2 ONE:Vector2 INF:Vector2 LEFT:Vector2 RIGHT:Vector2 UP:Vector2 DOWN:Vector2', 2, 'cross:float angle:float angle_to_point:float rotated:Vector2 orthogonal:Vector2 aspect:float'),
  Vector3: vec('Vector3', 'ZERO:Vector3 ONE:Vector3 INF:Vector3 LEFT:Vector3 RIGHT:Vector3 UP:Vector3 DOWN:Vector3 FORWARD:Vector3 BACK:Vector3 AXIS_X:int AXIS_Y:int AXIS_Z:int', 3, 'cross:Vector3 signed_angle_to:float rotated:Vector3 slerp:Vector3 inverse:Vector3 max_axis_index:int min_axis_index:int'),
  Vector2i: veci('Vector2i', 'ZERO:Vector2i ONE:Vector2i LEFT:Vector2i RIGHT:Vector2i UP:Vector2i DOWN:Vector2i', 2, 'aspect:float'),
  Vector3i: veci('Vector3i', 'ZERO:Vector3i ONE:Vector3i LEFT:Vector3i RIGHT:Vector3i UP:Vector3i DOWN:Vector3i FORWARD:Vector3i BACK:Vector3i', 3),
  Color: { props: sig('r:float g:float b:float a:float'), methods: sig('lerp:Color darkened:Color lightened:Color inverted:Color to_html:String is_equal_approx:bool'), consts: sig(''), item: null },
  Quaternion: { props: sig('x:float y:float z:float w:float'), methods: sig('dot:float length:float length_squared:float normalized:Quaternion is_normalized:bool inverse:Quaternion angle_to:float get_angle:float get_axis:Vector3 get_euler:Vector3 slerp:Quaternion is_equal_approx:bool'), consts: sig('IDENTITY:Quaternion'), item: null },
  Basis: { props: sig('x:Vector3 y:Vector3 z:Vector3'), methods: sig('transposed:Basis determinant:float inverse:Basis orthonormalized:Basis rotated:Basis scaled:Basis scaled_local:Basis get_scale:Vector3 get_euler:Vector3 get_rotation_quaternion:Quaternion slerp:Basis is_equal_approx:bool'), consts: sig('IDENTITY:Basis'), item: 'Vector3' },
  Transform3D: { props: sig('basis:Basis origin:Vector3'), methods: sig('affine_inverse:Transform3D inverse:Transform3D orthonormalized:Transform3D translated:Transform3D translated_local:Transform3D rotated:Transform3D rotated_local:Transform3D scaled:Transform3D scaled_local:Transform3D looking_at:Transform3D interpolate_with:Transform3D is_equal_approx:bool'), consts: sig('IDENTITY:Transform3D'), item: null },
};
/** Functions called on the type itself. */
const VALUE_STATICS = { 'Vector2.from_angle': 'Vector2', 'Color.html': 'Color', 'Color.from_hsv': 'Color', 'Basis.looking_at': 'Basis', 'Basis.from_euler': 'Basis', 'Basis.from_scale': 'Basis', 'Quaternion.from_euler': 'Quaternion' };
/** The named colors scripts use most; the values are Godot's (core/math/color_names.inc). */
const COLORS = { WHITE: 'ffffff', BLACK: '000000', RED: 'ff0000', GREEN: '00ff00', BLUE: '0000ff', YELLOW: 'ffff00', CYAN: '00ffff', MAGENTA: 'ff00ff', ORANGE: 'ffa500', PURPLE: 'a020f0', PINK: 'ffc0cb', GRAY: 'bebebe', TRANSPARENT: 'ffffff00', DARK_GRAY: 'a9a9a9', LIGHT_GRAY: 'd3d3d3', DARK_RED: '8b0000', DARK_GREEN: '006400', DARK_BLUE: '00008b', BROWN: 'a52a2a', GOLD: 'ffd700', LIME: '00ff00', NAVY_BLUE: '000080', SKY_BLUE: '87ceeb', SILVER: 'c0c0c0' };

export const STRING_METHODS = sig(`length:int is_empty:bool begins_with:bool ends_with:bool contains:bool find:int rfind:int count:int replace:String split:PackedStringArray join:String strip_edges:String to_upper:String to_lower:String to_int:int to_float:float
  is_valid_int:bool is_valid_float:bool hex_to_int:int substr:String left:String right:String lpad:String rpad:String pad_zeros:String pad_decimals:String repeat:String reverse:String trim_prefix:String trim_suffix:String capitalize:String unicode_at:int get_file:String get_extension:String get_basename:String format:String`);
/** T is the element type. */
export const ARRAY_METHODS = sig(`size:int is_empty:bool append:void push_back:void push_front:void append_array:void pop_back:T pop_front:T pop_at:T insert:int remove_at:void erase:void clear:void resize:int fill:void has:bool find:int rfind:int count:int front:T back:T
  reverse:void slice:SELF duplicate:SELF assign:void map:Array filter:SELF reduce any:bool all:bool min:T max:T sort:void sort_custom:void shuffle:void pick_random:T get:T set:void`);
export const DICT_METHODS = sig('get:V set:bool get_or_add:V has:bool has_all:bool erase:bool clear:void size:int is_empty:bool keys:KEYS values:VALUES find_key merge:void merged:SELF duplicate:SELF');
const CALLABLE_METHODS = sig('call callv call_deferred:void bind:Callable bindv:Callable unbind:Callable is_valid:bool is_null:bool get_object get_method:String');
const SIGNAL_METHODS = sig('emit:void connect:int disconnect:void is_connected:bool has_connections:bool get_connections:Array get_name:String get_object');

const spatial = base => ({ base });
export const ENGINE = {
  Object: { ts: 'GodotObject', props: '', methods: 'get_class:String is_class:bool get_instance_id:int get set:void call callv call_deferred:void set_deferred:void has_method:bool has_meta:bool get_meta set_meta:void remove_meta:void add_user_signal:void has_signal:bool emit_signal:int connect:int disconnect:void is_connected:bool free:void is_queued_for_deletion:bool', consts: 'CONNECT_DEFERRED:int CONNECT_PERSIST:int CONNECT_ONE_SHOT:int CONNECT_REFERENCE_COUNTED:int' },
  RefCounted: { base: 'Object' },
  Resource: { base: 'RefCounted', props: 'resource_path:String resource_name:String', methods: 'emit_changed:void', signals: 'changed' },
  PackedScene: { base: 'Resource', methods: 'instantiate' },
  RandomNumberGenerator: { base: 'RefCounted', props: 'seed:int state:int', methods: 'randomize:void randi:int randf:float randf_range:float randi_range:int randfn:float' },
  SceneTreeTimer: { base: 'RefCounted', props: 'time_left:float', signals: 'timeout' },
  Tweener: { base: 'RefCounted', signals: 'finished' },
  PropertyTweener: { base: 'Tweener', methods: 'from:PropertyTweener from_current:PropertyTweener as_relative:PropertyTweener set_trans:PropertyTweener set_ease:PropertyTweener set_delay:PropertyTweener' },
  IntervalTweener: { base: 'Tweener' },
  CallbackTweener: { base: 'Tweener', methods: 'set_delay:CallbackTweener' },
  MethodTweener: { base: 'Tweener', methods: 'set_trans:MethodTweener set_ease:MethodTweener set_delay:MethodTweener' },
  Tween: {
    base: 'RefCounted', signals: 'finished step_finished loop_finished',
    methods: `tween_property:PropertyTweener tween_interval:IntervalTweener tween_callback:CallbackTweener tween_method:MethodTweener set_parallel:Tween parallel:Tween chain:Tween set_trans:Tween set_ease:Tween set_loops:Tween get_loops_left:int set_speed_scale:Tween set_process_mode:Tween set_pause_mode:Tween
      bind_node:Tween stop:void pause:void play:void kill:void is_running:bool is_valid:bool get_total_elapsed_time:float custom_step:bool`,
    consts: ['TWEEN_PROCESS_PHYSICS TWEEN_PROCESS_IDLE TWEEN_PAUSE_BOUND TWEEN_PAUSE_STOP TWEEN_PAUSE_PROCESS EASE_IN EASE_OUT EASE_IN_OUT EASE_OUT_IN', ...['LINEAR', 'SINE', 'QUINT', 'QUART', 'QUAD', 'EXPO', 'ELASTIC', 'CUBIC', 'CIRC', 'BOUNCE', 'BACK', 'SPRING'].map(x => `TRANS_${x}`)].join(' ').replace(/\w+/g, '$&:int'),
  },
  InputEvent: { base: 'Resource', props: 'device:int', methods: 'is_pressed:bool is_released:bool is_echo:bool is_action:bool is_action_pressed:bool is_action_released:bool' },
  InputEventWithModifiers: { base: 'InputEvent', props: 'alt_pressed:bool shift_pressed:bool ctrl_pressed:bool meta_pressed:bool' },
  InputEventKey: { base: 'InputEventWithModifiers', props: 'pressed:bool keycode:int physical_keycode:int unicode:int echo:bool' },
  InputEventMouse: { base: 'InputEventWithModifiers', props: 'button_mask:int position:Vector2 global_position:Vector2' },
  InputEventMouseButton: { base: 'InputEventMouse', props: 'factor:float button_index:int pressed:bool double_click:bool canceled:bool' },
  InputEventMouseMotion: { base: 'InputEventMouse', props: 'relative:Vector2 screen_relative:Vector2 velocity:Vector2' },
  InputEventAction: { base: 'InputEvent', props: 'action:String pressed:bool strength:float' },
  Node: {
    base: 'Object', props: 'name:String owner:Node scene_file_path:String unique_name_in_owner:bool process_mode:int process_priority:int process_physics_priority:int', signals: 'ready renamed tree_entered tree_exiting tree_exited child_entered_tree child_exiting_tree child_order_changed',
    methods: `add_child:void add_sibling:void remove_child:void reparent:void move_child:void request_ready:void is_node_ready:bool get_parent get_children:Array get_child_count:int get_child get_index:int is_ancestor_of:bool get_node get_node_or_null has_node:bool find_child get_path:String is_inside_tree:bool get_tree:SceneTree get_viewport:Viewport create_tween:Tween
      add_to_group:void remove_from_group:void is_in_group:bool get_groups:Array set_process:void set_physics_process:void set_process_input:void set_process_unhandled_input:void is_processing:bool is_physics_processing:bool can_process:bool get_process_delta_time:float get_physics_process_delta_time:float queue_free:void`,
    consts: 'PROCESS_MODE_INHERIT:int PROCESS_MODE_PAUSABLE:int PROCESS_MODE_WHEN_PAUSED:int PROCESS_MODE_ALWAYS:int PROCESS_MODE_DISABLED:int',
  },
  SceneTree: { base: 'Object', props: 'root:Node current_scene:Node paused:bool', signals: 'process_frame physics_frame node_added', methods: 'create_timer:SceneTreeTimer create_tween:Tween get_nodes_in_group:Array get_first_node_in_group get_node_count_in_group:int has_group:bool call_group:void set_group:void queue_delete:void get_frame:int quit:void' },
  Viewport: { base: 'Node', methods: 'set_input_as_handled:void is_input_handled:bool' },
  Timer: { base: 'Node', props: 'wait_time:float one_shot:bool autostart:bool paused:bool process_callback:int time_left:float', signals: 'timeout', methods: 'start:void stop:void is_stopped:bool', consts: 'TIMER_PROCESS_PHYSICS:int TIMER_PROCESS_IDLE:int' },
  Node3D: {
    base: 'Node', signals: 'visibility_changed',
    props: 'transform:Transform3D basis:Basis position:Vector3 rotation:Vector3 rotation_degrees:Vector3 scale:Vector3 quaternion:Quaternion global_transform:Transform3D global_basis:Basis global_position:Vector3 global_rotation:Vector3 top_level:bool visible:bool',
    methods: 'rotate:void rotate_x:void rotate_y:void rotate_z:void rotate_object_local:void translate:void translate_object_local:void global_translate:void global_rotate:void orthonormalize:void look_at:void look_at_from_position:void to_local:Vector3 to_global:Vector3 get_parent_node_3d:Node3D show:void hide:void is_visible_in_tree:bool',
  },
  VisualInstance3D: spatial('Node3D'), MeshInstance3D: spatial('VisualInstance3D'), Camera3D: spatial('Node3D'), Light3D: spatial('VisualInstance3D'), DirectionalLight3D: spatial('Light3D'), OmniLight3D: spatial('Light3D'), SpotLight3D: spatial('Light3D'), Marker3D: spatial('Node3D'),
  CollisionObject3D: spatial('Node3D'), PhysicsBody3D: spatial('CollisionObject3D'), StaticBody3D: spatial('PhysicsBody3D'), RigidBody3D: spatial('PhysicsBody3D'), Area3D: spatial('CollisionObject3D'), CollisionShape3D: spatial('Node3D'),
  CharacterBody3D: { base: 'PhysicsBody3D', props: 'velocity:Vector3 up_direction:Vector3' },
};
for (const c of Object.values(ENGINE)) for (const k of ['props', 'methods', 'signals', 'consts']) c[k] = sig(c[k] ?? '');
export const SINGLETONS = {
  Input: { props: sig('mouse_mode:int'), methods: sig('is_action_pressed:bool is_action_just_pressed:bool is_action_just_released:bool get_action_strength:float get_action_raw_strength:float get_axis:float get_vector:Vector2 action_press:void action_release:void parse_input_event:void is_key_pressed:bool is_physical_key_pressed:bool is_mouse_button_pressed:bool is_anything_pressed:bool'), consts: sig('MOUSE_MODE_VISIBLE:int MOUSE_MODE_HIDDEN:int MOUSE_MODE_CAPTURED:int') },
  Time: { props: sig(''), methods: sig('get_ticks_msec:int get_ticks_usec:int get_unix_time_from_system:float'), consts: sig('') },
  Engine: { props: sig('physics_ticks_per_second:int time_scale:float'), methods: sig('is_editor_hint:bool get_physics_ticks_per_second:int get_process_frames:int'), consts: sig('') },
};
/** Global functions: result type, or how it follows from the arguments. */
export const GLOBALS = sig(`abs:same sign:same floor:same ceil:same round:same min:join max:join clamp:join lerp:lerp snapped:first floori:int ceili:int roundi:int snappedi:int
  sin:float cos:float tan:float asin:float acos:float atan:float atan2:float sinh:float cosh:float tanh:float exp:float log:float sqrt:float pow:float fmod:float fposmod:float posmod:int inverse_lerp:float remap:float move_toward:float deg_to_rad:float rad_to_deg:float
  angle_difference:float lerp_angle:float rotate_toward:float smoothstep:float wrapi:int wrapf:float pingpong:float ease:float db_to_linear:float linear_to_db:float is_equal_approx:bool is_zero_approx:bool is_nan:bool is_inf:bool is_finite:bool nearest_po2:int
  seed:void randomize:void randi:int randf:float randf_range:float randi_range:int randfn:float print:void prints:void printt:void push_error:void push_warning:void str:String len:int range:Array assert:void load is_instance_valid:bool`);
/** Typed twins: absf(x) is abs(x) on a float. */
const TWINS = { absf: 'abs', absi: 'abs', signf: 'sign', signi: 'sign', floorf: 'floor', ceilf: 'ceil', roundf: 'round', minf: 'min', mini: 'min', maxf: 'max', maxi: 'max', clampf: 'clamp', clampi: 'clamp', lerpf: 'lerp', snappedf: 'snapped', printerr: 'push_error', print_debug: 'print', print_rich: 'print' };
const CONSTANTS = { PI: 'float', TAU: 'float' };
/** KEY_ and MOUSE_BUTTON_ constants that the runtime has: all but the modifier masks. */
export const isKeyConstant = n => /^(KEY|MOUSE_BUTTON)_\w+$/.test(n) && !/^KEY_(MASK_|CODE_MASK|MODIFIER_MASK|LOCATION_|UNKNOWN$)/.test(n);
const NATIVE = new Set(['sin', 'cos', 'tan', 'atan', 'atan2', 'exp', 'log', 'sqrt', 'pow', 'sinh', 'cosh', 'tanh', 'abs', 'floor', 'ceil', 'min', 'max']);

const PACKED = { PackedFloat32Array: ['float', 'f32'], PackedFloat64Array: ['float', 'float'], PackedInt32Array: ['int', 'i32'], PackedInt64Array: ['int', 'int'], PackedByteArray: ['int', 'u8'], PackedStringArray: ['String', 'String'], PackedVector2Array: ['Vector2', 'Vector2'], PackedVector3Array: ['Vector3', 'Vector3'], PackedColorArray: ['Color', 'Color'] };
const KNOWN_ITEMS = new Set(['float', 'int', 'String', 'bool', 'Vector2', 'Vector3', 'Color']);
const TEXT = new Set(['String', 'StringName', 'NodePath']);
const isArray = t => !!t && (t === 'Array' || t.startsWith('Array[') || t in PACKED);
const isDict = t => !!t && (t === 'Dictionary' || t.startsWith('Dictionary['));
const isNum = t => t === 'int' || t === 'float' || t === 'num';
const typeArgs = t => { const m = /^\w+\[(.*)\]$/.exec(t ?? ''); if (!m) return []; let d = 0, cur = ''; const out = []; for (const c of m[1]) { if (c === '[') d++; if (c === ']') d--; if (c === ',' && !d) { out.push(cur.trim()); cur = ''; } else cur += c; } return [...out, cur.trim()]; };
const itemOf = t => (t in PACKED ? PACKED[t][0] : norm(typeArgs(t)[0]));
const itemTag = t => (t in PACKED ? PACKED[t][1] : KNOWN_ITEMS.has(typeArgs(t)[0]) ? typeArgs(t)[0] : null);
const norm = t => (!t || t === 'Variant' ? null : t);

const JS_WORDS = new Set('arguments await case catch class const debugger default delete do else enum eval export extends finally for function if implements import in instanceof interface let new package private protected public return static super switch this throw try typeof var void while with yield gd undefined Math Number'.split(' '));
const local = n => (JS_WORDS.has(n) ? `${n}_` : n);
const q = s => JSON.stringify(s);
/** A file name such as 3d_labels.gd gives a class name that TypeScript does not accept. */
const validName = n => (/^\d/.test(n) ? `_${n}` : n);
const VALUE_FIELDS = new Set(['x', 'y', 'z', 'w', 'r', 'g', 'b', 'a', 'basis', 'origin']);

// ------------------------------------------------------------------------------------------------ classes of the project
/** What a class declares, from its syntax tree. */
function classInfo(body, { name, file, outer = null }) {
  const info = { name, ts: outer ? `${outer.ts}_${name}` : name, file, outer, base: null, className: null, members: new Map(), inner: new Map(), body, tool: false };
  for (const n of body) {
    if (n.k === 'extends') info.base = n.base;
    else if (n.k === 'class_name') { info.className = n.name; if (n.base) info.base = n.base; }
    else if (n.k === 'var' || n.k === 'const') info.members.set(n.name, { kind: n.k, node: n, static: !!n.static, declared: norm(n.type) });
    else if (n.k === 'signal') info.members.set(n.name, { kind: 'signal', node: n });
    else if (n.k === 'func') info.members.set(n.name, { kind: 'func', node: n, static: !!n.static, declared: n.returns === 'void' ? 'void' : norm(n.returns) });
    else if (n.k === 'enum') { if (n.name) info.members.set(n.name, { kind: 'enum', node: n }); else for (const i of n.items) info.members.set(i.name, { kind: 'const', node: n, declared: 'int', enumItem: true }); }
    else if (n.k === 'class') { const c = classInfo(n.body, { name: n.name, file, outer: info }); if (n.base) c.base = n.base; info.inner.set(n.name, c); info.members.set(n.name, { kind: 'class', info: c, node: n }); }
  }
  return info;
}
/** A script file as a class: named by its class_name, or after the file. */
function scriptInfo(body, file, name) {
  const declared = body.find(n => n.k === 'class_name')?.name;
  return classInfo(body, { name: validName(name ?? declared ?? pascalCase(path.posix.basename(file))), file });
}
/** Names that are assigned through another object ("enemy.hp = 2.5"): an untyped field with such a name can change type. */
function assignedFields(body, into) { walkTree(body, n => { if (n.k === 'assign' && n.target.k === 'attr' && !(n.target.e.k === 'name' && n.target.e.v === 'self')) into.add(n.target.name); }); return into; }

const indexCache = new Map();
/** Every script of a Godot project by class_name and by path. Kept for a few seconds so a batch reads the project once. */
export async function projectScripts(root) {
  const hit = indexCache.get(root);
  if (hit && Date.now() - hit.at < 5000) return hit.index;
  const index = { byName: new Map(), byFile: new Map(), assigned: new Map() };
  const { files } = await walk(root, { maxFiles: 20000 });
  for (const f of files.filter(x => x.ext === '.gd' && x.size <= 2 * 1024 * 1024).slice(0, 3000)) {
    try {
      const { body } = parseGdscript(await fs.readFile(f.abs, 'utf8'));
      const info = scriptInfo(body, f.rel);
      index.byFile.set(f.rel, info);
      if (info.className) index.byName.set(info.className, info);
      index.assigned.set(f.rel, assignedFields(body, new Set()));
    } catch (e) { if (!(e instanceof GdSyntaxError)) throw e; }
  }
  indexCache.set(root, { at: Date.now(), index });
  return index;
}

// ------------------------------------------------------------------------------------------------ the translator
class Unsupported extends Error {}
// Precedence of the TypeScript code an expression produced; brackets are added where a looser one is used in a tighter place.
const P = { atom: 20, unary: 15, mul: 13, add: 12, rel: 10, eq: 9, and: 5, or: 4, cond: 3 };
const r = (c, t = null, p = P.atom, extra = {}) => ({ c, t, p, ...extra });
const w = (x, min) => (x.p < min ? `(${x.c})` : x.c);

class Gen {
  constructor(opts) {
    Object.assign(this, opts);
    this.out = []; this.marks = []; this.markers = []; this.notes = new Set(); this.uses = new Map(); this.imports = new Map();
    this.line = 1; this.ind = 0; this.pending = []; this.temp = 0; this.fn = null; this.scope = null; this.memo = new Map(); this.quiet = 0; this.last = 0;
  }
  mark(note) { if (!this.quiet) this.marks.push(note); }
  use(name) { if (!this.quiet) this.uses.set(name, true); return name; }
  /** Run fn for its result only: no lines, no markers. */
  dry(fn) {
    const saved = { out: this.out, marks: this.marks, pending: this.pending, temp: this.temp, line: this.line, scope: this.scope, fn: this.fn, ind: this.ind, last: this.last, cls: this.cls };
    this.quiet++; this.out = []; this.marks = []; this.pending = [];
    try { return fn(); } catch (e) { if (e instanceof Unsupported) return null; throw e; } finally { this.quiet--; Object.assign(this, saved); }
  }

  // ---------------------------------------------------------------------------------------------- names and types
  /** A class of the project visible from here: inner classes first, then class_name. */
  findClass(name) {
    if (String(name).startsWith('res://')) return this.scriptAt(name);
    const [head, ...rest] = String(name ?? '').split('.');
    let c = null;
    for (let k = this.cls; k && !c; k = k.outer) for (let b = k; b && !c; b = this.parentOf(b)) {
      c = b.inner.get(head) ?? null;
      const alias = b.members.get(head);
      if (!c && alias?.kind === 'const' && alias.node.init?.k === 'call') { const t = this.preloaded(alias.node.init); if (t) c = t; }
      if (!c && !k.outer && (k.name === head || k.className === head)) c = k;
    }
    c ??= this.index.byName.get(head) ?? null;
    if (c && c.file === this.top.file && !c.outer) c = this.top;
    for (const p of rest) c = c?.inner.get(p) ?? null;
    return c;
  }
  preloaded(call) {
    if (call.f?.k !== 'name' || !['preload', 'load'].includes(call.f.v) || call.args[0]?.k !== 'str' || !/\.gd$/i.test(call.args[0].v)) return null;
    return this.scriptAt(call.args[0].v);
  }
  scriptAt(p) { const rel = p.startsWith('res://') ? p.slice(6) : path.posix.join(path.posix.dirname(this.top.file), p); return rel === this.top.file ? this.top : this.index.byFile.get(rel) ?? null; }
  parentOf(c) {
    if (!c.base) return null;
    this.parents ??= new Map();
    if (this.parents.has(c)) return this.parents.get(c);
    this.parents.set(c, null);
    const p = this.findParent(c);
    this.parents.set(c, p);
    return p;
  }
  findParent(c) {
    if (c.base.path) return this.scriptAt(c.base.path);
    const saved = this.cls;
    this.cls = c.outer ?? this.top;
    try { const p = c.outer || !this.api.classSet.has(c.base.name) ? this.findClass(c.base.name) : null; return p === c ? null : p; } finally { this.cls = saved; }
  }
  /** The engine class a project class ends in. */
  engineOf(c) { let k = c; for (let i = 0; k && i < 50; i++) { const p = this.parentOf(k); if (!p) return k.base?.name ?? 'RefCounted'; k = p; } return 'RefCounted'; }
  member(c, name) { for (let k = c, i = 0; k && i < 50; k = this.parentOf(k), i++) if (k.members.has(name)) return { m: k.members.get(name), owner: k }; return null; }
  /** A member of an engine class in the runtime: { kind, t }, or { missing: true } when Godot has it and the runtime does not. */
  engineMember(cls, name) {
    for (let c = cls; c; c = ENGINE[c]?.base ?? (ENGINE[c] ? null : this.api.classes[c]?.inherits)) {
      const e = ENGINE[c];
      if (!e) continue;
      for (const [k, kind] of [['props', 'prop'], ['methods', 'method'], ['signals', 'signal'], ['consts', 'const']]) if (e[k].has(name)) return { kind, t: kind === 'signal' ? 'Signal' : e[k].get(name), on: c };
    }
    if (!this.api.classSet.has(cls)) return null;
    const a = apiMembers(this.api, cls);
    const kind = a.methods.has(name) ? 'method' : a.properties.has(name) ? 'prop' : a.signals.has(name) ? 'signal' : a.constants.has(name) ? 'const' : null;
    return kind ? { kind, t: null, missing: true } : null;
  }
  /** The nearest engine class the runtime has. */
  runtimeClass(name) { let c = name; while (c && !ENGINE[c]) c = this.api.classes[c]?.inherits; return c ?? 'RefCounted'; }
  engineTs(name) { return this.use(ENGINE[name].ts ?? name); }
  classTs(c) {
    if (c.file !== this.top.file && !this.quiet) this.imports.set(c.ts, c.file);
    return c.ts;
  }
  isObject(t) { return !!t && !isNum(t) && !isArray(t) && !isDict(t) && !TEXT.has(t) && !VALUES[t] && !['bool', 'Callable', 'Signal', 'void', 'null'].includes(t) && !t.startsWith('class:'); }
  /** Enum names are ints; "Outer.State" too. */
  resolveType(t) {
    t = norm(t);
    if (!t || isNum(t) || VALUES[t] || TEXT.has(t) || isArray(t) || isDict(t)) return t;
    const parts = t.split('.'), last = parts.pop();
    const c = parts.length ? this.findClass(parts.join('.')) : this.cls;
    for (let k = c; k; k = k.outer) if (this.member(k, last)?.m.kind === 'enum') return 'int';
    if (parts.length && ENGINE[parts[0]] || this.api.globalEnums.has(t) || (parts.length && this.api.classSet.has(parts[0]))) return 'int';
    return t;
  }
  tsType(t) {
    t = this.resolveType(t);
    if (!t) return 'any';
    if (isNum(t)) return 'number';
    if (TEXT.has(t)) return 'string';
    if (t === 'bool') return 'boolean';
    if (t === 'void') return 'void';
    if (VALUES[t] || t === 'Callable' || t === 'Signal') return this.use(t);
    if (isArray(t)) return `${this.use('GDArray')}<${this.tsType(itemOf(t))}>`;
    if (isDict(t)) { const [k, v] = typeArgs(t); return `${this.use('GDDictionary')}<${this.tsType(k)}, ${this.tsType(v)}>`; }
    const c = this.findClass(t);
    if (c) return this.classTs(c);
    return ENGINE[t] ? this.engineTs(t) : 'any';
  }
  zero(t) {
    t = this.resolveType(t);
    if (isNum(t)) return '0';
    if (TEXT.has(t)) return '""';
    if (t === 'bool') return 'false';
    if (t === 'Color') return `new ${this.use('Color')}()`;
    if (VALUES[t]) return `${this.use(t)}.${VALUES[t].consts.has('ZERO') ? 'ZERO' : 'IDENTITY'}`;
    if (isArray(t)) return this.arrayOf([], t);
    if (isDict(t)) return `new ${this.use('GDDictionary')}()`;
    if (t === 'Callable') return `new ${this.use('Callable')}()`;
    return t ? 'null!' : 'null';
  }
  arrayOf(items, t) { const tag = t && itemTag(t); return `new ${this.use('GDArray')}${items.length ? '' : `<${t ? this.tsType(itemOf(t)) : 'any'}>`}(${items.length || tag ? `[${items.join(', ')}]` : ''}${tag ? `, '${tag}'` : ''})`; }

  /** Type of a field, constant or function of a project class. */
  memberType(owner, name, m) {
    if (m.kind === 'signal') return 'Signal';
    if (m.kind === 'class') return `class:${name}`;
    if (m.kind === 'enum') return 'enum';
    const key = `${owner.file}|${owner.ts}|${name}`;
    if (this.memo.has(key)) return this.memo.get(key);
    this.memo.set(key, null);
    const at = this.inClass(owner, () => {
      if (m.declared) return m.declared === 'void' ? 'void' : this.resolveType(m.declared);
      if (m.kind === 'func') return this.dry(() => this.returnType(m.node));
      const n = m.node;
      if (!n.init) return null;
      const t = this.dry(() => { this.scope = null; return this.x(n.init).t; });
      if (m.kind === 'const' || n.infer) return t;
      if ([...this.index.assigned].some(([file, names]) => file !== owner.file && names.has(name)) || !t || t === 'null') return null;
      let type = t;
      walkTree(owner.body, x => {
        if (x.k !== 'assign' || !(x.target.k === 'name' && x.target.v === name || x.target.k === 'attr' && x.target.name === name)) return;
        type = this.joinAssigned(type, x);
      });
      return type;
    });
    this.memo.set(key, at);
    return at;
  }
  inClass(owner, fn) { const saved = [this.cls, this.scope, this.fn]; this.cls = owner; this.scope = null; this.fn = null; try { return fn(); } finally { [this.cls, this.scope, this.fn] = saved; } }
  /** The type a name keeps when statement x also assigns to it. */
  joinAssigned(type, x) {
    if (!type) return null;
    const v = this.dry(() => this.x(x.value).t) ?? null;
    const t = x.op === '=' ? v : this.binType(x.op.slice(0, -1), type, v);
    return t === type ? type : isNum(t) && isNum(type) ? 'num' : null;
  }
  returnType(fn) {
    let type, any = false;
    const outer = this.onReturn;
    this.onReturn = t => { any = true; type = type === undefined ? t : type === t ? t : isNum(type) && isNum(t) ? 'num' : null; };
    try { this.func(fn); } finally { this.onReturn = outer; }
    return any ? type ?? null : 'void';
  }
  binType(op, a, b) {
    if (VALUES[a] || VALUES[b]) return this.valueBin(op, r('a', a), r('b', b))?.t ?? null;
    if (op === '+' && TEXT.has(a)) return 'String';
    if (op === '%' && TEXT.has(a)) return 'String';
    if (op === '+' && isArray(a) && a === b) return a;
    if (['&', '|', '^', '<<', '>>', '%'].includes(op)) return a === 'int' || b === 'int' ? 'int' : null;
    if (a === 'int' && b === 'int') return 'int';
    if ((a === 'float' && (isNum(b) || !b)) || (b === 'float' && (isNum(a) || !a))) return a && b ? 'float' : op === '*' || (op === '/' && !a) ? null : 'float';
    return isNum(a) && isNum(b) ? 'num' : null;
  }

  // ---------------------------------------------------------------------------------------------- scopes
  lookup(name) { for (let s = this.scope; s; s = s.up) if (s.vars.has(name)) return s.vars.get(name); return null; }
  declare(name, t, extra = {}) { const v = { t: norm(t), c: local(name), big: this.fn?.big.has(name), ...extra }; this.scope.vars.set(name, v); return v; }
  scoped(fn) { this.scope = { up: this.scope, vars: new Map() }; try { return fn(); } finally { this.scope = this.scope.up; } }
  /** Names that a function changes after declaring them, and names that may hold ints above 2^53. */
  survey(node) {
    const changed = new Set(), big = new Set(), parts = [];
    walkTree(node, n => {
      if (n.k === 'assign') { let t = n.target; while (t.k === 'attr' || t.k === 'index') t = t.e; if (t.k === 'name') { changed.add(t.v); parts.push([t.v, n.value, n.op]); } }
      if (n.k === 'var' && n.init) parts.push([n.name, n.init, '=']);
    });
    for (let again = true; again;) { again = false; for (const [name, e, op] of parts) if (!big.has(name) && (['*=', '<<=', '**='].includes(op) || this.growing(e, big))) { big.add(name); again = true; } }
    return { changed, big };
  }
  growing(e, big) {
    let hit = false;
    walkTree(e, n => { if (n.k === 'call' || n.k === 'lambda' || n.k === 'array' || n.k === 'dict') return false; if (n.k === 'bin' && (n.op === '%' || (n.op === '&' && n.b.k === 'num'))) return false; if (n.k === 'bin' && ['*', '<<', '**'].includes(n.op) || n.k === 'name' && big.has(n.v)) hit = true; return !hit; });
    return hit;
  }

  // ---------------------------------------------------------------------------------------------- expressions
  /** Translate an expression: { c: code, t: GDScript type or null, p: precedence, b: how many bits an int can have }. */
  x(e, want = null) {
    if (e.line) this.line = this.quiet ? this.line : e.line;
    switch (e.k) {
      case 'raw': return e.r;
      case 'num': {
        if (e.float) return r(e.v.replace(/\.(?=$|[eE])/, '.0').replace(/^(-?)\./, '$10.'), 'float', e.v.startsWith('-') ? P.unary : P.atom);
        const minus = e.v.startsWith('-'), n = BigInt(minus ? e.v.slice(1) : e.v), bits = n.toString(2).length;
        if (bits > 63) this.mark(`${e.v} does not fit in a 64-bit int`);
        return n > 9007199254740991n ? r(`gd.big('${minus ? '-' : ''}${n}')`, 'int', P.atom, { b: 64 }) : r(e.v === '-0' ? '0' : e.v, 'int', minus ? P.unary : P.atom, { b: bits });
      }
      case 'str': return r(q(e.v), e.prefix === '&' ? 'StringName' : e.prefix === '^' ? 'NodePath' : 'String');
      case 'paren': { const v = this.x(e.e, want); return v.p === P.atom ? v : { ...v, c: `(${v.c})`, p: P.atom }; }
      case 'name': return this.name(e.v);
      case 'node': { const t = this.nodeType(e.path); return this.self(r(`this.get_node${this.typeArg(t)}(${q(e.path)})`, t)); }
      case 'array': return this.array(e, want);
      case 'dict': {
        const [k, v] = typeArgs(want);
        const pairs = e.pairs.map(([a, b]) => `[${this.coerce(this.x(a), k).c}, ${this.coerce(this.x(b, norm(v)), v).c}]`);
        this.use('GDDictionary');
        return r(pairs.length ? `new GDDictionary<any, any>([${pairs.join(', ')}])` : 'new GDDictionary()', isDict(want) ? want : 'Dictionary');
      }
      case 'un': return this.unary(e);
      case 'bin': return this.binary(e);
      case 'tern': {
        const c = this.cond(e.c), a = this.x(e.a, want), b = this.x(e.b, want), t = a.t === b.t ? a.t : isNum(a.t) && isNum(b.t) ? 'num' : a.t === 'null' ? b.t : b.t === 'null' ? a.t : null;
        const side = v => (v.t === 'null' && this.isObject(t) ? 'null!' : w(v, P.cond));
        return r(`${w(c, P.or)} ? ${side(a)} : ${side(b)}`, t, P.cond - 1, { b: Math.max(a.b ?? 53, b.b ?? 53) });
      }
      case 'is': return this.isType(e);
      case 'as': return this.asType(e);
      case 'await': return this.awaited(e);
      case 'lambda': return this.lambda(e);
      case 'index': return this.index_(e);
      case 'attr': return this.attr(e);
      case 'call': return this.call(e, want);
      default: throw new Unsupported(`cannot translate ${e.k}`);
    }
  }
  list(args) { return args.map(a => { const v = this.x(a); return v.t === 'null' ? 'null!' : w(v, P.cond - 1); }).join(', '); }
  typeArg(t) { const s = t ? this.tsType(t) : 'any'; return s === 'any' ? '' : `<${s}>`; }
  self(v) { if (this.fn?.static) throw new Unsupported('a static function has no self'); return v; }
  nodeType(p) { const f = this.facts; const t = p.startsWith('%') && !p.includes('/') ? f.unique.get(p.slice(1)) : f.nodeTypes.get(p); return t ? this.typeByScript(t) : null; }
  /** Scenes name a scripted node after its file; the class may have another class_name. */
  typeByScript(t) { if (ENGINE[t] || this.api.classSet.has(t)) return t; for (const [file, c] of this.index.byFile) if (pascalCase(path.posix.basename(file)) === t) return c.className ?? `res://${file}`; return t; }

  name(n) {
    const v = this.lookup(n);
    if (v) return r(v.c, v.t, P.atom, { b: v.b ?? (v.big ? 64 : 53) });
    if (n === 'self') return this.self(r('this', this.typeOf(this.cls), P.atom, { info: this.cls }));
    if (n === 'true' || n === 'false') return r(n, 'bool');
    if (n === 'null') return r('null', 'null');
    if (n === 'INF') return r('Infinity', 'float');
    if (n === 'NAN') return r('NaN', 'float');
    for (let k = this.cls; k; k = k.outer) {
      const hit = this.member(k, n);
      if (hit && (k === this.cls || !['var', 'func', 'signal'].includes(hit.m.kind) || hit.m.static)) return this.own(hit, n);
    }
    const eng = this.engineMember(this.engineOf(this.cls), n);
    if (eng) return this.engineAccess(r('this', null), this.engineOf(this.cls), n, eng);
    if (n in CONSTANTS) return r(`gd.${n}`, CONSTANTS[n]);
    const code = isKeyConstant(n) && this.api.globalEnums.has(n) && /^(KEY|MOUSE_BUTTON)_(\w+)$/.exec(n);
    if (code) return r(`gd.${code[1]}${/^\d/.test(code[2]) ? `[${q(code[2])}]` : `.${code[2]}`}`, 'int', P.atom, { b: 31 });
    if (n === 'OK' || n === 'FAILED') return r(n === 'OK' ? '0' : '1', 'int');
    if (this.facts.autoloads.has(n)) { const c = this.scriptAt(`res://${this.facts.autoloads.get(n)}`); return r(`gd.autoload${c ? `<${this.classTs(c)}>` : ''}(${q(n)})`, c ? this.typeOf(c) : null, P.atom, { info: c }); }
    const c = this.findClass(n);
    if (c) return r(this.classTs(c), `class:${n}`, P.atom, { info: c });
    if (SINGLETONS[n]) return r(this.use(n), `single:${n}`);
    if (ENGINE[n]) return r(this.engineTs(n), `class:${n}`);
    if (VALUES[n]) return r(this.use(n), `class:${n}`);
    if (GLOBALS.has(n) || n in TWINS) return r(`gd.lambda(null, gd.${TWINS[n] ?? n})`, 'Callable');
    this.mark(this.api.classSet.has(n) || this.api.singletons?.[n] ? `Godot API ${n} is not in the runtime` : /^[A-Z][A-Z0-9_]+$/.test(n) ? `constant ${n} is not in the runtime` : `unknown name ${n}`);
    return r(`gd.missing(${q(n)})`, this.api.classSet.has(n) ? `class:${n}` : null);
  }
  /** The type name that leads back to a class: its class_name, or its path when it has none. */
  typeOf(c) { return c.outer ? c.name : c.className ?? `res://${c.file}`; }
  /** A member of this class, or of a class around it. */
  own({ m, owner }, n) {
    const t = this.memberType(owner, n, m), cls = () => this.classTs(owner);
    if (m.kind === 'enum') return r(`${cls()}.${n}`, 'enum');
    if (m.kind === 'class') return r(this.classTs(m.info), `class:${n}`, P.atom, { info: m.info });
    if (m.kind === 'const' || m.static) {
      const alias = m.kind === 'const' && m.node.init?.k === 'call' ? this.preloaded(m.node.init) : null;
      if (m.kind === 'func') return r(`gd.lambda(null, ${cls()}.${n})`, 'Callable');
      return alias ? r(this.classTs(alias), `class:${n}`, P.atom, { info: alias }) : r(`${cls()}.${n}`, t, P.atom, { b: m.enumItem ? 31 : 64 });
    }
    if (m.kind === 'func') return this.self(r(`gd.callable(this, ${q(n)})`, 'Callable'));
    // Inside its own setter and getter a property is the stored value.
    return this.self(r(`this.${this.fn?.backing === n ? '$' : ''}${n}`, t, P.atom, { b: this.classBig(owner).has(n) ? 64 : 53 }));
  }
  classBig(c) { return c.big ??= this.survey(c.body).big; }
  engineAccess(base, cls, n, eng) {
    if (eng.missing) {
      this.mark(`Godot API ${cls}.${n} is not in the runtime`);
      if (eng.kind === 'const') return r(`gd.missing(${q(`${cls}.${n}`)})`, 'int');
      return r(eng.kind === 'method' ? `gd.callable(${base.c}, ${q(n)})` : `gd.getField(${base.c}, ${q(n)})`, eng.kind === 'signal' ? 'Signal' : null);
    }
    if (eng.kind === 'const') return r(`${this.engineTs(eng.on)}.${n}`, 'int');
    if (base.c === 'this') this.self(base);
    if (eng.kind === 'method') return r(`gd.callable(${base.c}, ${q(n)})`, 'Callable');
    return r(`${w(base, P.atom)}.${n}`, eng.t);
  }
  array(e, want) {
    const t = isArray(want) ? want : null, item = t ? itemOf(t) : null;
    const items = e.items.map(i => this.coerce(this.x(i, item), item));
    // [1.0, 2.0] keeps its floats for text; a mixed list cannot.
    if (!t && items.length && items.every(i => i.t === items[0].t) && ['float', 'int', 'String'].includes(items[0].t)) { return r(this.arrayOf(items.map(i => w(i, P.cond - 1)), items[0].t === 'float' ? 'Array[float]' : null), 'Array', P.atom, { items: items[0].t }); }
    return r(this.arrayOf(items.map(i => (i.t === 'null' ? 'null' : w(i, P.cond - 1))), t), t ?? 'Array');
  }

  /** Adapt a value to the type it is stored in, as Godot converts on assignment. */
  coerce(v, type) {
    type = this.resolveType(type);
    if (!type) return v;
    if (v.t === 'null') return this.isObject(type) ? r('null!', type) : v;
    if (type === 'int' && v.t !== 'int') return v.t === 'enum' ? v : r(`gd.toInt(${v.c})`, 'int');
    if (type === 'float') { if (v.t === 'int') return v.b > 53 ? r(`Number(${v.c})`, 'float') : { ...v, t: 'float' }; if (v.t === 'bool' || TEXT.has(v.t)) return r(`gd.toFloat(${v.c})`, 'float'); return v.t === 'float' ? v : { ...v, t: 'float' }; }
    if ((type === 'Vector3' && v.t === 'Vector3i') || (type === 'Vector2' && v.t === 'Vector2i') || (type === 'Vector3i' && v.t === 'Vector3') || (type === 'Vector2i' && v.t === 'Vector2')) return r(`${this.use(type)}.from(${v.c})`, type);
    if (type === 'Quaternion' && v.t === 'Basis') return r(`${w(v, P.atom)}.get_rotation_quaternion()`, type);
    if (type === 'Basis' && v.t === 'Quaternion') return r(`${this.use('Basis')}.from_quaternion(${v.c})`, type);
    if (type in PACKED && v.t !== type && isArray(v.t)) return r(`new ${this.use('GDArray')}(${v.c}, '${PACKED[type][1]}')`, type);
    if (type === 'bool' && isNum(v.t)) return this.cond(null, v);
    // Godot checks at run time that a Node really is the Enemy it is stored as.
    if (this.isObject(type) && this.isObject(v.t) && v.t !== type && !this.isKind(v, type)) return r(`gd.cast(${v.c})`, type);
    return { ...v, t: v.t ?? type };
  }
  /** Is the class of v the class `type`, or below it? */
  isKind(v, type) {
    const want = this.findClass(type);
    for (let c = v.info ?? this.findClass(v.t), i = 0; c && i < 50; c = this.parentOf(c), i++) { if (c === want) return true; if (!this.parentOf(c)) { if (want) return false; v = { t: this.engineOf(c) }; } }
    if (want) return false;
    for (let c = v.t; c; c = ENGINE[c]?.base ?? this.api.classes[c]?.inherits) if (c === type) return true;
    return false;
  }
  /** An expression as a JavaScript condition with GDScript's idea of true. */
  cond(e, given) {
    const v = given ?? this.x(e);
    if (v.t === 'bool') return v;
    if (isNum(v.t)) return r(`${w(v, P.eq + 1)} !== 0`, 'bool', P.eq);
    if (TEXT.has(v.t)) return e?.k === 'str' ? r(String(e.v !== ''), 'bool') : r(`${w(v, P.eq + 1)} !== ""`, 'bool', P.eq);
    if (v.t === 'null') return r('false', 'bool');
    if (this.isObject(v.t)) return r(`!gd.isNull(${v.c})`, 'bool', P.unary);
    return r(`gd.truthy(${v.c})`, 'bool');
  }
  unary(e) {
    if (e.op === 'not') { const c = this.cond(e.e); if (c.c.startsWith('!gd.')) return r(c.c.slice(1), 'bool'); return r(`!${w(c, P.unary)}`, 'bool', P.unary); }
    const v = this.x(e.e);
    if (e.op === '+') return v;
    if (e.op === '~') return r(`gd.bnot(${v.c})`, 'int', P.atom, { b: v.b ?? 64 });
    if (VALUES[v.t]) return r(`${w(v, P.atom)}.neg()`, v.t);
    if (v.t === 'int') return e.e.k === 'num' ? r(e.e.v === '0' ? '0' : `-${w(v, P.unary)}`, 'int', P.unary, { b: v.b }) : v.b > 53 ? r(`gd.ineg(${v.c})`, 'int', P.atom, { b: 64 }) : r(`0 - ${w(v, P.add + 1)}`, 'int', P.add, { b: v.b });
    if (isNum(v.t)) return r(`-${v.c.startsWith('-') ? `(${v.c})` : w(v, P.unary)}`, v.t, P.unary);
    return r(`gd.neg(${v.c})`);
  }
  valueBin(op, a, b) {
    const A = VALUES[a.t] ? a.t : null, B = VALUES[b.t] ? b.t : null, ints = t => t === 'Vector2i' || t === 'Vector3i', wide = t => ({ Vector2i: 'Vector2', Vector3i: 'Vector3' })[t] ?? t;
    const on = (x, m, y, t) => r(`${w(x, P.atom)}.${m}(${y.c})`, t), real = x => (ints(x.t) ? r(`${this.use(wide(x.t))}.from(${x.c})`, wide(x.t)) : x);
    if (op === '+' || op === '-') return A ? on(a, op === '+' ? 'add' : 'sub', b, B && wide(A) === B ? B : A) : null;
    if (op === '*') {
      if (!A) return isNum(a.t) ? (ints(B) && a.t !== 'int' ? on(real(b), 'mul', a, wide(B)) : on(b, 'mul', a, B)) : r(`gd.mul(${a.c}, ${b.c})`, ['Vector2', 'Vector3', 'Color'].includes(B) ? B : null);
      if (ints(A) && b.t === 'float') return on(real(a), 'mul', b, wide(A));
      if (['Basis', 'Transform3D', 'Quaternion'].includes(A)) return on(a, 'mul', b, B ?? (isNum(b.t) ? A : null));
      return on(a, 'mul', b, ints(A) && !b.t ? null : A);
    }
    if (op === '/') return A ? (ints(A) && b.t === 'float' ? on(real(a), 'div', b, wide(A)) : on(a, 'div', b, A)) : null;
    if (op === '%') return A && ints(A) ? on(a, 'mod', b, A) : null;
    return null;
  }
  binary(e) {
    const { op } = e;
    if (op === 'and' || op === 'or') { const p = op === 'and' ? P.and : P.or; const a = this.cond(e.a), right = () => this.cond(e.b), b = op === 'and' ? this.knowing(e.a, right) : right(); return r(`${w(a, p)} ${op === 'and' ? '&&' : '||'} ${w(b, p + 1)}`, 'bool', p); }
    if (op === '%' && e.a.k === 'str') return this.format(e);
    return this.op(op, this.x(e.a), this.x(e.b), e);
  }
  op(op, a, b, e = {}) {
    if (op === 'in' || op === 'not in') {
      const no = op === 'in' ? '' : '!', p = no ? P.unary : P.atom;
      if (isArray(b.t) || isDict(b.t)) return r(`${no}${w(b, P.atom)}.has(${a.c})`, 'bool', p);
      if (TEXT.has(b.t)) return r(`${no}${w(b, P.atom)}.includes(${a.c})`, 'bool', p);
      return r(`${no}gd.has(${b.c}, ${a.c})`, 'bool', p);
    }
    const prim = t => isNum(t) || TEXT.has(t) || t === 'bool';
    if (op === '==' || op === '!=') {
      const no = op === '!=';
      if (a.t === 'null' || b.t === 'null') return r(`${no ? '!' : ''}gd.isNull(${a.t === 'null' ? b.c : a.c})`, 'bool', no ? P.unary : P.atom);
      if (prim(a.t) && prim(b.t)) return r(`${w(a, P.eq)} ${no ? '!==' : '==='} ${w(b, P.eq + 1)}`, 'bool', P.eq);
      return r(`${no ? '!' : ''}gd.eq(${a.c}, ${b.c})`, 'bool', no ? P.unary : P.atom);
    }
    if (['<', '>', '<=', '>='].includes(op)) {
      if (isNum(a.t) || isNum(b.t)) return r(`${w(a, P.rel)} ${op} ${w(b, P.rel + 1)}`, 'bool', P.rel);
      const [m, n] = op === '<' || op === '>=' ? [a, b] : [b, a];
      return r(`${op.length === 2 ? '!' : ''}gd.lt(${m.c}, ${n.c})`, 'bool', op.length === 2 ? P.unary : P.atom);
    }
    if (VALUES[a.t] || VALUES[b.t]) { const v = this.valueBin(op, a, b); if (v) return v; }
    if (TEXT.has(a.t)) { if (op === '+') return r(`${w(a, P.add)} + ${w(b, P.add + 1)}`, 'String', P.add); if (op === '%') return this.format({ ...e, a: { k: 'raw', r: a } }); }
    if (isArray(a.t) && op === '+') return r(`${w(a, P.atom)}.concat(${b.c})`, a.t === b.t ? a.t : 'Array');
    if (['&', '|', '^', '<<', '>>'].includes(op)) {
      const f = { '&': 'band', '|': 'bor', '^': 'bxor', '<<': 'shl', '>>': 'shr' }[op];
      const bits = op === '&' ? Math.min(e.a?.k === 'num' ? a.b : 64, e.b?.k === 'num' ? b.b : 64) : op === '<<' ? (e.b?.k === 'num' ? Math.min(64, (a.b ?? 64) + Number(e.b.v)) : 64) : Math.max(a.b ?? 64, op === '>>' ? 0 : b.b ?? 64);
      return r(`gd.${f}(${a.c}, ${b.c})`, 'int', P.atom, { b: bits });
    }
    if (a.t === 'int' && b.t === 'int') return this.intOp(op, a, b);
    if (op === '%') { if (a.t === 'int' || b.t === 'int') return r(`gd.imod(${a.c}, ${b.c})`, 'int', P.atom, { b: 53 }); return r(`gd.mod(${a.c}, ${b.c})`); }
    const t = this.binType(op, a.t, b.t);
    const f = x => (x.t === 'int' && x.b > 53 ? r(`Number(${x.c})`, 'float') : x);
    if (op === '**') return isNum(a.t) && isNum(b.t) ? r(`Math.pow(${f(a).c}, ${f(b).c})`, 'float') : (this.mark('** on a value of unknown type: int or float?'), r(`Math.pow(${a.c}, ${b.c})`, 'num'));
    if (isNum(a.t) && isNum(b.t)) {
      if (op === '/' && t !== 'float') this.mark('division: one side may be an int or a float, and int / int drops the fraction in GDScript; the draft divides as floats');
      const p = op === '+' || op === '-' ? P.add : P.mul;
      return r(`${w(f(a), p)} ${op} ${w(f(b), p + 1)}`, t, p);
    }
    if (op === '/' && a.t !== 'float' && b.t !== 'float') this.mark('division: the types are not known here, and int / int drops the fraction in GDScript; the draft divides as floats');
    // A float next to an unknown: + - / only work with another number.
    if (t === 'float') { const p = op === '+' || op === '-' ? P.add : P.mul; return r(`${w(f(a), p)} ${op} ${w(f(b), p + 1)}`, 'float', p); }
    return r(`gd.${{ '+': 'add', '-': 'sub', '*': 'mul', '/': 'div' }[op]}(${a.c}, ${b.c})`, null);
  }
  /** int with int. Plain operators while the result surely fits in 2^53, exact 64-bit functions otherwise. */
  intOp(op, a, b) {
    const x = a.b ?? 53, y = b.b ?? 53;
    if (op === '+' || op === '-') return x > 53 || y > 53 ? r(`gd.${op === '+' ? 'iadd' : 'isub'}(${a.c}, ${b.c})`, 'int', P.atom, { b: 64 }) : r(`${w(a, P.add)} ${op} ${w(b, P.add + 1)}`, 'int', P.add, { b: Math.min(53, Math.max(x, y) + 1) });
    if (op === '*') return x + y > 53 ? r(`gd.imul(${a.c}, ${b.c})`, 'int', P.atom, { b: 64 }) : r(`${w(a, P.mul)} * ${w(b, P.mul + 1)}`, 'int', P.mul, { b: x + y });
    if (op === '/') return r(`gd.idiv(${a.c}, ${b.c})`, 'int', P.atom, { b: x });
    if (op === '%') return r(`gd.imod(${a.c}, ${b.c})`, 'int', P.atom, { b: Math.min(x, y) });
    return r(`gd.ipow(${a.c}, ${b.c})`, 'int', P.atom, { b: 64 });
  }
  /** A value as an argument for text: a float says that it is one, because 5.0 prints as "5.0". */
  text(v, what) {
    if (v.t === 'float') return `gd.float(${v.c})`;
    if (v.t === 'num' || v.t === null) this.mark(`${what}: the type is not known here; Godot writes a float as 5.0 and an int as 5`);
    return v.c;
  }
  format(e) {
    const f = this.x(e.a);
    const specs = e.a.k === 'str' ? [...e.a.v.matchAll(/%[-+0 ]*(\*|\d+)?(?:\.(\*|\d+)?)?([sdfxXocv%])/g)].filter(m => m[3] !== '%').flatMap(m => [...(m[1] === '*' ? ['d'] : []), ...(m[2] === '*' ? ['d'] : []), m[3]]) : null;
    const arg = (a, i) => { const v = this.x(a); return !specs || specs[i] === 's' ? this.text(v, '%s') : v.c; };
    let list = e.b;
    while (list.k === 'paren') list = list.e;
    const args = list.k === 'array' ? `new ${this.use('GDArray')}([${list.items.map(arg).join(', ')}])` : arg(list, 0);
    return r(`gd.S.format(${f.c}, ${args})`, 'String');
  }
  isType(e) {
    const v = this.x(e.e), no = e.negate ? '!' : '', t = this.resolveType(e.type), p = no ? P.unary : P.atom;
    const inst = c => r(e.negate ? `!(${w(v, P.rel)} instanceof ${c})` : `${w(v, P.rel)} instanceof ${c}`, 'bool', e.negate ? P.unary : P.rel);
    if (isNum(t)) { if (!v.t || v.t === 'num') this.mark(`is ${t}: JavaScript has one number type, so int and float cannot be told apart here`); return isNum(v.t) && v.t !== 'num' ? r(String((v.t === t) !== !!e.negate), 'bool') : r(`${no}(typeof ${w(v, P.unary)} === 'number' && ${t === 'int' ? '' : '!'}Number.isInteger(${v.c}))`, 'bool', p); }
    if (TEXT.has(t) || t === 'bool') return r(`typeof ${w(v, P.unary)} ${e.negate ? '!==' : '==='} '${t === 'bool' ? 'boolean' : 'string'}'`, 'bool', P.eq);
    if (isArray(t)) return inst(this.use('GDArray'));
    if (isDict(t)) return inst(this.use('GDDictionary'));
    if (VALUES[t] || t === 'Callable' || t === 'Signal') return inst(this.use(t));
    const c = this.findClass(t);
    if (c) return inst(this.classTs(c));
    if (ENGINE[t]) return inst(this.engineTs(t));
    this.mark(`class ${t} is not in the runtime`);
    return r(`${no}gd.isClass(${v.c}, ${q(t)})`, 'bool', p);
  }
  asType(e) {
    const v = this.x(e.e), t = this.resolveType(e.type);
    if (!this.isObject(t)) return this.coerce(v, t);
    const c = this.findClass(t), ts = c ? this.classTs(c) : ENGINE[t] ? this.engineTs(t) : null;
    if (e.e.k === 'node' && ts) return r(`gd.asType(this.get_node(${q(e.e.path)}), ${ts})`, t);
    return ts ? r(`gd.asType(${v.c}, ${ts})`, t) : { ...v, t };
  }
  awaited(e) {
    if (!this.fn) throw new Unsupported('await outside a function');
    this.fn.awaits = true;
    const v = this.x(e.e);
    return r(`(yield* gd.wait(${v.c}))`, e.e.k === 'call' && v.t !== 'void' ? v.t : null);
  }
  /** What a condition says about types: after "event is InputEventKey" the event is one. */
  proven(e, out = []) {
    if (e.k === 'paren') return this.proven(e.e, out);
    if (e.k === 'bin' && e.op === 'and') { this.proven(e.a, out); return this.proven(e.b, out); }
    if (e.k === 'is' && !e.negate && e.e.k === 'name' && this.lookup(e.e.v) && this.isObject(this.resolveType(e.type))) out.push([e.e.v, this.resolveType(e.type)]);
    return out;
  }
  knowing(e, fn, body = []) {
    let facts = this.proven(e);
    // A name that the block fills again can hold something else from there on.
    if (facts.length) walkTree(body, n => { if (n.k === 'assign' && n.target.k === 'name') facts = facts.filter(([name]) => name !== n.target.v); });
    return facts.length ? this.scoped(() => { for (const [name, t] of facts) this.scope.vars.set(name, { ...this.lookup(name), t, info: undefined }); return fn(); }) : fn();
  }
  lambda(e) {
    const outer = this.fn, info = this.survey(e.body), free = [];
    const inner = new Set(e.params.map(p => p.name));
    // GDScript copies a captured variable when the lambda is made; JavaScript would see later changes.
    walkTree(e.body, n => { if (n.k === 'var') inner.add(n.name); if (n.k === 'name' && !inner.has(n.v) && this.lookup(n.v) && (outer?.changed.has(n.v) || info.changed.has(n.v)) && !free.includes(n.v)) free.push(n.v); });
    const kept = free.filter(n => info.changed.has(n));
    this.fn = { ...info, static: outer?.static, name: outer?.name, big: new Set([...(outer?.big ?? []), ...info.big]), lambda: true };
    try {
      return this.scoped(() => {
        for (const p of e.params) this.declare(p.name, this.resolveType(p.type));
        const params = `(${e.params.map(p => this.param(p)).join(', ')})`;
        const one = e.body.length === 1 ? e.body[0] : null;
        let code;
        const simple = one && !kept.length && (one.k === 'return' && one.e || one.k === 'expr') && !this.hasAwait(e.body);
        if (simple) { const v = this.coerce(this.x(one.e), e.returns === 'void' ? null : e.returns); code = one.k === 'return' ? `${params} => ${v.c.startsWith('{') ? `(${v.c})` : w(v, P.cond - 1)}` : `${params} => { ${v.c}; }`; }
        else code = `${params} => {${this.nested(() => { for (const n of kept) this.push(`let ${local(n)} = ${local(n)}$;`); this.body(e.body, e.returns); })}}`;
        if (free.length) code = `((${free.map(n => `${local(n)}${kept.includes(n) ? '$' : ''}: ${this.tsType(this.lookup(n).t)}`).join(', ')}) => ${code})(${free.map(local).join(', ')})`;
        return r(`gd.lambda(${outer?.static ? 'null' : 'this'}, ${code})`, 'Callable');
      });
    } finally { this.fn = outer; }
  }
  hasAwait(body) { let hit = false; walkTree(body, n => { if (n.k === 'await') hit = true; if (n.k === 'lambda') return false; }); return hit; }
  /** Lines written by fn, as text inside the current line. */
  nested(fn) {
    const { out, ind, last } = this;
    this.out = []; this.ind = ind + 1; this.last = 0;
    try { fn(); return `\n${render(this.out)}\n${PAD.repeat(ind)}`; } finally { this.out = out; this.ind = ind; this.last = last; }
  }
  index_(e) {
    const b = this.x(e.e), i = this.x(e.idx);
    const at = `${w(b, P.atom)}.at(${i.c})`;
    if (isArray(b.t)) return r(at, itemOf(b.t));
    if (isDict(b.t)) return r(at, norm(typeArgs(b.t)[1]));
    if (TEXT.has(b.t)) return r(`gd.S.at(${b.c}, ${i.c})`, 'String');
    if (VALUES[b.t]?.item) return i.t === 'int' ? r(at, VALUES[b.t].item) : r(`gd.getField(${b.c}, ${i.c})`, VALUES[b.t].item);
    if (b.t === 'enum') return r(`gd.enumDict(${b.c}).at(${i.c})`, 'int');
    return r(`gd.getAt(${b.c}, ${i.c})`);
  }

  // ---------------------------------------------------------------------------------------------- members of a value
  attr(e) {
    if (e.e.k === 'name' && e.e.v === 'self' && !this.lookup('self')) { const hit = this.member(this.cls, e.name); if (hit) return this.own(hit, e.name); }
    const b = this.x(e.e), n = e.name, t = b.t;
    if (t === 'enum') return r(`${b.c}.${n}`, 'int', P.atom, { b: 31 });
    if (t?.startsWith('class:')) return this.staticAttr(b, t.slice(6), n);
    if (t?.startsWith('single:')) {
      const s = SINGLETONS[t.slice(7)], kind = s.props.get(n) ?? s.consts.get(n);
      if (kind) return r(`${b.c}.${n}`, kind);
      this.mark(`Godot API ${t.slice(7)}.${n} is not in the runtime`);
      return r(`gd.missing(${q(`${t.slice(7)}.${n}`)})`);
    }
    const base = w(b, P.atom);
    if (VALUES[t]) { if (VALUES[t].props.has(n)) return r(`${base}.${n}`, VALUES[t].props.get(n)); this.mark(`Godot API ${t}.${n} is not in the runtime`); return r(`gd.getField(${b.c}, ${q(n)})`); }
    if (isDict(t)) return r(`${base}.at(${q(n)})`, norm(typeArgs(t)[1]));
    if (this.isObject(t)) {
      const c = b.info ?? this.findClass(t), hit = c && this.member(c, n);
      if (hit) return hit.m.kind === 'func' ? r(`gd.callable(${b.c}, ${q(n)})`, 'Callable') : hit.m.kind === 'const' || hit.m.kind === 'enum' || hit.m.static ? this.own(hit, n) : r(`${base}.${n}`, this.memberType(hit.owner, n, hit.m), P.atom, { b: 64 });
      const cls = c ? this.engineOf(c) : t, eng = this.engineMember(cls, n);
      if (eng) return this.engineAccess(b, cls, n, eng);
    }
    return r(`gd.getField(${b.c}, ${q(n)})`);
  }
  staticAttr(b, cls, n) {
    const c = b.info ?? this.findClass(cls);
    if (c) { const hit = this.member(c, n); if (hit) return this.own(hit, n); }
    if (VALUES[cls]?.consts.has(n)) return r(`${b.c}.${n}`, VALUES[cls].consts.get(n));
    if (cls === 'Color' && COLORS[n]) return r(`${b.c}.html('${COLORS[n]}')`, 'Color');
    const eng = this.engineMember(c ? this.engineOf(c) : cls, n);
    if (eng?.kind === 'const' && !eng.missing) return r(`${this.engineTs(eng.on)}.${n}`, 'int');
    this.mark(`Godot API ${cls}.${n} is not in the runtime`);
    return r(`gd.missing(${q(`${cls}.${n}`)})`, /^[A-Z][A-Z0-9_]*$/.test(n) && cls !== 'Color' ? 'int' : null);
  }

  // ---------------------------------------------------------------------------------------------- calls
  /** Arguments for a function of the project: converted to the declared parameter types. */
  args(list, params) { return list.map((a, i) => { const p = params?.[i], v = this.x(a, p?.type); return w(this.coerce(v, p?.type), P.cond - 1).replace(/^null$/, 'null!'); }).join(', '); }
  call(e, want) {
    const f = e.f;
    if (f.k === 'name') return this.callName(f.v, e, want);
    if (f.k === 'attr') return this.callAttr(f, e);
    throw new Unsupported('call of an expression: use .call()');
  }
  callName(n, e, want) {
    const { args } = e;
    if (this.lookup(n)) throw new Unsupported(`${n} is a variable: use ${n}.call()`);
    if (n === 'super') { if (!this.fn?.name) throw new Unsupported('super() outside a method'); return this.superCall(this.fn.name, args); }
    for (let k = this.cls; k; k = k.outer) {
      const hit = this.member(k, n);
      if (hit?.m.kind !== 'func' || (k !== this.cls && !hit.m.static)) continue;
      const code = `${hit.m.static ? this.classTs(hit.owner) : this.self(r('this')).c}.${n}(${this.args(args, hit.m.node.params)})`;
      return r(code, this.hasAwait(hit.m.node.body) && !this.waiting(e) ? null : this.memberType(hit.owner, n, hit.m), P.atom, { b: 64 });
    }
    const cls = this.engineOf(this.cls), eng = this.engineMember(cls, n);
    if (eng?.kind === 'method') return this.engineCall(r('this'), cls, n, eng, args, want);
    if (n === 'preload' || n === 'load') return this.loaded(n, args);
    if (n === 'int' || n === 'float' || n === 'bool') { const v = args[0] ? this.x(args[0]) : null; if (!v) return r(this.zero(n), n); if (n === 'bool') return this.cond(null, v); return v.t === n ? v : n === 'float' && !isNum(v.t) ? r(`gd.toFloat(${v.c})`, 'float') : this.coerce(v, n); }
    if (n === 'String' || n === 'StringName' || n === 'NodePath') { if (!args.length) return r('""', n); const v = this.x(args[0]); return TEXT.has(v.t) ? { ...v, t: n } : r(`gd.str(${this.text(v, n)})`, n); }
    if (n === 'str' || TWINS[n] === 'print' || TWINS[n] === 'push_error' || ['print', 'prints', 'printt', 'push_error', 'push_warning'].includes(n)) { const show = args.map(a => { const v = this.x(a); return n === 'str' ? this.text(v, 'str()') : v.t === 'float' ? `gd.float(${v.c})` : v.c; }).join(', '); return r(`gd.${TWINS[n] ?? n}(${show})`, n === 'str' ? 'String' : 'void'); }
    if (n === 'Callable') return args.length ? r(`gd.callable(${this.list(args)})`, 'Callable') : r(`new ${this.use('Callable')}()`, 'Callable');
    if (n === 'Array' || n in PACKED) { if (!args.length) return r(this.arrayOf([], n), n); const v = this.x(args[0]); return r(`new ${this.use('GDArray')}(${v.c}${n in PACKED ? `, '${PACKED[n][1]}'` : ''})`, n); }
    if (n === 'Dictionary') return r(`new ${this.use('GDDictionary')}()`, 'Dictionary');
    if (VALUES[n]) return this.construct(n, args);
    if (n === 'Color8') { const c = args.map(a => `${w(this.x(a), P.mul)} / 255`); return r(`new ${this.use('Color')}(${c.join(', ')})`, 'Color'); }
    if (TWINS[n] || GLOBALS.has(n)) return this.global(n, args);
    this.mark(this.api.utility.has(n) ? `Godot function ${n}() is not in the runtime` : `unknown function ${n}()`);
    return r(`gd.missing(${q(`${n}()`)})(${this.list(args)})`);
  }
  waiting(e) { return this.awaitedCall === e; }
  superCall(name, args) {
    const p = this.parentOf(this.cls), hit = p && this.member(p, name);
    if (this.fn.awaits !== undefined && this.fn.generator) { this.fn.supers.add(name); return r(`$super.${name}(${this.args(args, hit?.m.node.params)})`, hit ? this.memberType(hit.owner, name, hit.m) : null); }
    return r(`super.${name}(${this.args(args, hit?.m.node.params)})`, hit ? this.memberType(hit.owner, name, hit.m) : null);
  }
  engineCall(base, cls, n, eng, args, want) {
    if (base.c === 'this') this.self(base);
    if (eng.missing) {
      // set_position(v), get_position() and is_visible() are the property under another name.
      const m = /^(set|get|is)_(\w+)$/.exec(n), prop = m && this.engineMember(cls, m[2]);
      if (prop?.kind === 'prop' && !prop.missing && args.length === (m[1] === 'set' ? 1 : 0)) return m[1] === 'set' ? r(`${w(base, P.atom)}.${m[2]} = ${this.coerce(this.x(args[0]), prop.t).c}`, 'void', 1) : r(`${w(base, P.atom)}.${m[2]}`, prop.t);
      this.mark(`Godot API ${cls}.${n}() is not in the runtime`);
      return r(`(${base.c} as any).${n}(${this.list(args)})`);
    }
    let t = eng.t, generic = '';
    if ((n === 'get_node' || n === 'get_node_or_null') && args[0]?.k === 'str' && base.c === 'this') { t = this.nodeType(args[0].v) ?? norm(want); generic = this.typeArg(t); }
    if (n === 'instantiate') t = null;
    // Godot stores what a tween writes in the declared type: an int property only takes whole numbers.
    if (n === 'tween_property' && args[1]?.k === 'str' && args.length === 4) {
      const name = args[1].v, what = this.dry(() => this.x({ k: 'attr', e: args[0], name }).t);
      if (what === 'int') return r(`${w(base, P.atom)}.${n}(${this.list(args)}, true)`, t);
    }
    // Names given as text ("hit", "queue_free") stay text: the runtime finds the member by name.
    return r(`${w(base, P.atom)}.${n}${generic}(${this.list(args)})`, t);
  }
  loaded(n, args) {
    const p = args[0]?.k === 'str' ? args[0].v : null;
    if (p && /\.gd$/i.test(p)) { const c = this.scriptAt(p); if (c) return r(this.classTs(c), `class:${this.typeOf(c)}`, P.atom, { info: c }); }
    if (p && !this.registered?.has(p.replace(/^res:\/\//, ''))) this.mark(/\.t?scn$/i.test(p) ? `scene ${p}: register it with gd.registerScene()` : `resource ${p}: register it with gd.registerResource()`);
    return r(`gd.load(${this.list(args)})`, p && /\.t?scn$/i.test(p) ? 'PackedScene' : null);
  }
  construct(n, args) {
    const a = args.map(x => this.x(x)), list = a.map(x => x.c).join(', '), T = this.use(n);
    if (!a.length) return r(this.zero(n), n);
    if (n === 'Color' && TEXT.has(a[0].t)) { if (a[0].t && !/^"#?[0-9a-fA-F]{3,8}"$/.test(a[0].c) && args[0].k === 'str') this.mark(`color name ${a[0].c}: give its hex code`); return r(`${T}.html(${a[0].c})${a[1] ? `.with('a', ${a[1].c})` : ''}`, n); }
    if (n === 'Color' && a[0].t === 'Color') return r(a[1] ? `${w(a[0], P.atom)}.with('a', ${a[1].c})` : a[0].c, n);
    if (a.length === 1) {
      if (a[0].t === n) return a[0];
      if (n === 'Quaternion') return a[0].t === 'Vector3' ? r(`${T}.from_euler(${list})`, n) : r(`${w(a[0], P.atom)}.get_rotation_quaternion()`, n);
      if (n === 'Basis') return r(`${T}.from_quaternion(${list})`, n);
      if (n.startsWith('Vector')) return r(`${T}.from(${list})`, n);
    }
    if (a.length === 2 && n === 'Basis') return r(`${T}.from_axis_angle(${list})`, n);
    if (a.length === 2 && n === 'Quaternion') { if (a[1].t === 'Vector3') return r(`${T}.from_to(${list})`, n); return r(`${T}.from_axis_angle(${list})`, n); }
    return r(`new ${T}(${a.map(x => w(x, P.cond - 1)).join(', ')})`, n);
  }
  global(n, args) {
    const name = TWINS[n] ?? n, suffix = TWINS[n] ? { f: 'float', i: 'int' }[n.at(-1)] : null;
    let a = args.map(x => this.x(x));
    if (suffix) a = a.map(x => this.coerce(x, suffix));
    if (name === 'range') a = a.map(x => this.coerce(x, 'int'));
    if (name === 'len' && isArray(a[0]?.t)) return r(`${w(a[0], P.atom)}.size()`, 'int', P.atom, { b: 31 });
    const kinds = a.map(x => x.t), nums = kinds.every(isNum), rule = GLOBALS.get(name);
    let t = rule;
    if (suffix) t = suffix;
    else if (rule === 'same' || rule === 'first') t = kinds[0] === 'int' && rule === 'first' && kinds[1] !== 'int' ? 'float' : kinds[0];
    else if (rule === 'join') t = kinds.every(k => k === kinds[0]) ? kinds[0] : nums ? (kinds.every((k, i) => k !== 'int' || /^-?0$/.test(a[i].c)) ? 'float' : 'num') : VALUES[kinds[0]] ? kinds[0] : null;
    else if (rule === 'lerp') t = nums ? 'float' : VALUES[kinds[0]] ? kinds[0] : null;
    const list = a.map(x => (x.t === 'int' && x.b > 53 && t === 'float' ? `Number(${x.c})` : w(x, P.cond - 1))).join(', ');
    const native = NATIVE.has(name) && nums && !(t === 'int' && a.some(x => x.b > 53)) && a.length > 0;
    return r(native ? `Math.${name}(${list})` : `gd.${name}(${list})`, t, P.atom, { b: name === 'range' ? undefined : ['randi', 'nearest_po2'].includes(name) ? 33 : t === 'int' ? Math.max(...a.map(x => x.b ?? 53), 0) || 53 : undefined });
  }
  callAttr(f, e) {
    const n = f.name, { args } = e;
    if (f.e.k === 'name' && f.e.v === 'super') return this.superCall(n, args);
    if (f.e.k === 'name' && f.e.v === 'self' && this.member(this.cls, n)?.m.kind === 'func') return this.callName(n, e);
    const b = this.x(f.e), t = b.t, base = w(b, P.atom), list = () => this.list(args);
    if (t?.startsWith('class:')) return this.staticCall(b, t.slice(6), n, args);
    if (t?.startsWith('single:')) { const s = SINGLETONS[t.slice(7)]; if (s.methods.has(n)) return r(`${b.c}.${n}(${list()})`, s.methods.get(n), P.atom, { b: 53 }); this.mark(`Godot API ${t.slice(7)}.${n}() is not in the runtime`); return r(`(${b.c} as any).${n}(${list()})`); }
    if (t === 'enum') { const d = `gd.enumDict(${b.c})`; return r(`${d}.${n}(${list()})`, { size: 'int', keys: 'Array[String]', values: 'Array[int]', has: 'bool' }[n] ?? null); }
    if (TEXT.has(t)) {
      if (!STRING_METHODS.has(n)) { this.mark(`Godot API String.${n}() is not in the runtime`); return r(`gd.invoke(${[b.c, q(n), ...args.map(a => this.x(a).c)].join(', ')})`); }
      return r(`gd.S.${n}(${[b.c, ...args.map(a => this.x(a).c)].join(', ')})`, STRING_METHODS.get(n), P.atom, { b: 53 });
    }
    const table = isArray(t) ? ARRAY_METHODS : isDict(t) ? DICT_METHODS : VALUES[t] ? VALUES[t].methods : t === 'Callable' ? CALLABLE_METHODS : t === 'Signal' ? SIGNAL_METHODS : null;
    if (table) {
      if (!table.has(n)) { this.mark(`Godot API ${t}.${n}() is not in the runtime`); return r(`(${b.c} as any).${n}(${list()})`); }
      const [k, v] = typeArgs(t);
      const type = { T: isArray(t) ? itemOf(t) : null, SELF: t, V: norm(v), KEYS: k ? `Array[${k}]` : 'Array', VALUES: v ? `Array[${v}]` : 'Array' }[table.get(n)];
      const item = isArray(t) ? itemOf(t) : null;
      const given = args.map(a => { const x = this.x(a, item); return w(item && ['append', 'push_back', 'push_front', 'fill'].includes(n) ? this.coerce(x, item) : x, P.cond - 1).replace(/^null$/, 'null!'); }).join(', ');
      return r(`${base}.${n}(${given})`, type === undefined ? table.get(n) : type, P.atom, { b: n === 'size' ? 31 : 53 });
    }
    if (this.isObject(t)) {
      const c = b.info ?? this.findClass(t), hit = c && this.member(c, n);
      if (hit?.m.kind === 'func') return r(`${hit.m.static ? this.classTs(hit.owner) : base}.${n}(${this.args(args, hit.m.node.params)})`, this.hasAwait(hit.m.node.body) ? null : this.inClass(hit.owner, () => this.memberType(hit.owner, n, hit.m)), P.atom, { b: 64 });
      const cls = c ? this.engineOf(c) : t, eng = this.engineMember(cls, n);
      if (eng?.kind === 'method') return this.engineCall(b, cls, n, eng, args);
    }
    // Unknown type: text keeps its methods outside the value, everything else has them itself.
    if (STRING_METHODS.has(n)) return r(`gd.invoke(${[b.c, q(n), ...args.map(a => this.x(a).c)].join(', ')})`);
    return r(`${this.isObject(t) ? `(${b.c} as any)` : base}.${n}(${list()})`, n === 'size' && !args.length ? 'int' : null, P.atom, { b: n === 'size' ? 31 : 53 });
  }
  staticCall(b, cls, n, args) {
    const c = b.info ?? this.findClass(cls);
    if (n === 'new') {
      if (c) { const init = this.member(c, '_init'); return r(`gd.create(${[this.classTs(c), this.args(args, init?.m.node.params)].filter(Boolean).join(', ')})`, c.outer ? cls : this.typeOf(c), P.atom, { info: c }); }
      if (ENGINE[cls]) return r(`new ${this.engineTs(cls)}()`, cls);
      this.mark(`class ${cls} is not in the runtime`);
      return r(`gd.missing(${q(`${cls}.new()`)})`, cls);
    }
    if (c) { const hit = this.member(c, n); if (hit?.m.kind === 'func') return r(`${this.classTs(hit.owner)}.${n}(${this.args(args, hit.m.node.params)})`, this.memberType(hit.owner, n, hit.m), P.atom, { b: 64 }); }
    const st = VALUE_STATICS[`${cls}.${n}`];
    if (st) return r(`${b.c}.${n}(${this.list(args)})`, st);
    this.mark(`Godot API ${cls}.${n}() is not in the runtime`);
    return r(`gd.missing(${q(`${cls}.${n}()`)})(${this.list(args)})`);
  }

  // ---------------------------------------------------------------------------------------------- statements
  push(code, extra = {}) { this.out.push({ ind: this.ind, code, ...extra }); }
  /** Comments that stand between the previous statement and this one, and the blank line before it. */
  lead(line) {
    if (this.quiet) return;
    let last = this.last;
    while (this.comments.length && this.comments[0].line < line) {
      const c = this.comments.shift();
      if (last && c.line - last > 1) this.push('', { blank: true });
      this.push(comment(c.text));
      last = c.line;
    }
    if (last && line - last > 1) this.push('', { blank: true });
  }
  statement(n, fn) {
    this.lead(n.line);
    const outer = { marks: this.marks, pending: this.pending };
    this.marks = []; this.pending = [];
    this.line = n.line;
    const at = this.out.length, tail = !this.quiet && this.comments[0]?.line === n.line ? comment(this.comments.shift().text) : null;
    try { fn(); } catch (err) {
      if (!(err instanceof Unsupported)) throw err;
      this.out.length = at;
      this.marks = [`could not translate (${err.message})`];
      this.raw(this.source.slice(n.line - 1, n.last ?? n.line));
    }
    const notes = [...new Set(this.marks)];
    if (!this.quiet) for (const note of notes) this.markers.push({ line: n.line, note });
    const first = this.out.slice(at).find(l => !l.blank);
    if (first) { if (notes.length) first.marks = [...(first.marks ?? []), ...notes]; if (tail) first.comment = tail; }
    else if (notes.length || tail) this.push('', { marks: notes, comment: tail });
    this.marks = outer.marks; this.pending = outer.pending;
    this.last = n.last ?? n.line;
  }
  raw(lines) { const min = Math.min(...lines.filter(l => l.trim()).map(l => /^\s*/.exec(l)[0].length)); for (const l of lines) this.push(`// ${l.slice(Number.isFinite(min) ? min : 0).replace(/\t/g, '  ')}`); }
  block(body) { this.ind++; this.scoped(() => { for (const s of body) this.statement(s, () => this.stmt(s)); }); this.ind--; }
  /** A function body; with await inside it becomes a generator that the runtime drives. */
  body(body, returns, { before = [], owner = this.fn?.static ? 'null' : 'this' } = {}) {
    if (!this.hasAwait(body)) { for (const l of before) this.push(l); this.returns = returns; this.inBody(body, returns); return; }
    this.fn.generator = true; this.fn.awaits = true; this.fn.supers = new Set();
    const at = this.out.length;
    const head = owner === 'null' ? 'function* (): Generator<any, any, any>' : `function* (this: ${this.cls.ts}): Generator<any, any, any>`;
    this.push(`return gd.coroutine(${owner}, (${head} {`);
    this.ind++;
    for (const l of before) this.push(l);
    this.inBody(body, returns);
    this.ind--;
    this.push(`}).call(${owner === 'null' ? 'undefined' : 'this'}));`);
    // "super" is not allowed inside a generator function, so it is reached through this object.
    if (this.fn.supers.size) this.out.splice(at, 0, { ind: this.ind, code: `const $super = { ${[...this.fn.supers].map(s => `${s}: (...a: any[]): any => (super.${s} as any)(...a)`).join(', ')} };` });
  }
  inBody(body, returns) { const saved = this.fnReturns; this.fnReturns = returns; try { this.scoped(() => { for (const s of body) this.statement(s, () => this.stmt(s)); }); } finally { this.fnReturns = saved; } }
  stmt(n) {
    switch (n.k) {
      case 'pass': return;
      case 'annotation': return;
      case 'break': case 'continue': this.push(`${n.k};`); return;
      case 'breakpoint': this.push('debugger;'); return;
      case 'bad': this.mark(`could not read this line (${n.error})`); this.raw(n.text.split('\n')); return;
      case 'return': {
        if (!n.e) { this.push('return;'); return; }
        const v = this.coerce(this.x(n.e, norm(this.fnReturns)), this.fnReturns === 'void' ? null : this.fnReturns);
        if (!this.fn?.lambda) this.onReturn?.(v.t);
        this.push(`return ${v.c};`);
        return;
      }
      case 'var': case 'const': return this.localVar(n);
      case 'expr': this.push(`${this.guard(this.x(n.e).c)};`); return;
      case 'assign': return this.assign(n);
      case 'if': {
        n.arms.forEach((a, i) => {
          const c = this.cond(a.c);
          if (i) { this.out.at(-1).code = `} else if (${c.c}) {`; } else this.push(`if (${c.c}) {`);
          this.knowing(a.c, () => this.block(a.body), a.body);
          this.push('}');
        });
        if (n.otherwise) { this.out.at(-1).code = '} else {'; this.block(n.otherwise); this.push('}'); }
        return;
      }
      case 'while': this.push(`while (${this.cond(n.c).c}) {`); this.block(n.body); this.push('}'); return;
      case 'for': return this.loop(n);
      case 'match': return this.match(n);
      default: throw new Unsupported(`${n.k} inside a function`);
    }
  }
  /** A statement may not start with "{", "(" is fine because every line ends in ";". */
  guard(c) { return c.startsWith('(yield*') && c.endsWith(')') && balanced(c.slice(1, -1)) ? c.slice(1, -1) : c; }
  localVar(n) {
    let t = n.type ? this.resolveType(n.type) : null, v = n.init ? this.x(n.init, t) : null;
    if (n.type) v = v && this.coerce(v, t);
    else if (n.infer || n.k === 'const') t = v.t;
    else {
      t = v?.t === 'null' ? null : v?.t ?? null;
      // Without a type the variable can hold anything: its first type counts only when every assignment keeps it.
      if (t && this.fn) { const name = n.name, probe = this.scope; this.dry(() => { this.scope = { up: probe, vars: new Map() }; this.declare(name, t); walkTree(this.fn.node?.body ?? [], x => { if (x.k === 'assign' && x.target.k === 'name' && x.target.v === name) t = this.joinAssigned(t, x); }); }); }
    }
    const info = this.declare(n.name, t, v?.info ? { info: v.info } : {});
    if (n.k === 'const' && v?.t === 'int') info.b = v.b;
    const shown = t && this.tsType(t), needs = n.type || !v || v.t === 'null' || (!t && isNum(v?.t)) || !t;
    const val = v ? (v.t === 'null' && !t ? 'null' : v.c) : t ? this.zero(t) : 'null';
    this.push(`${n.k === 'const' || !this.fn?.changed.has(n.name) ? 'const' : 'let'} ${info.c}${needs ? `: ${shown ?? 'any'}` : ''} = ${val};`);
  }
  /** Give an expression with a side effect a name, so that writing back to it does not run it twice. */
  steady(e) {
    if (e.k === 'attr') return { ...e, e: this.steady(e.e) };
    if (e.k === 'index') return { ...e, e: this.steady(e.e), idx: this.once(e.idx) };
    return this.once(e);
  }
  once(e) {
    let call = false;
    walkTree(e, n => { if (n.k === 'call' || n.k === 'await') call = true; });
    if (!call) return e;
    const v = this.x(e), name = `$${++this.temp}`;
    this.push(`const ${name} = ${v.c};`);
    return { k: 'raw', r: { ...v, c: name, p: P.atom } };
  }
  assign(n) {
    let target = n.target;
    while (target.k === 'paren') target = target.e;
    if (!['name', 'attr', 'index'].includes(target.k)) throw new Unsupported('cannot assign to this');
    const compound = n.op !== '=', nested = (target.k === 'attr' || target.k === 'index');
    if (nested && (compound || this.writesBack(target))) target = this.steady(target);
    const declared = this.storeType(target);
    if (!compound) { const v = this.coerce(this.x(n.value, declared), declared); this.store(target, v); return; }
    const op = n.op.slice(0, -1), cur = this.x(target), val = this.x(n.value);
    const res = this.coerce(this.op(op, cur, val, { b: n.value }), declared);
    // Plain arithmetic keeps its short form.
    const short = !cur.c.startsWith('gd.') && ['+', '-', '*', '/'].includes(op) && res.c === `${w(cur, op === '+' || op === '-' ? P.add : P.mul)} ${op} ${w(val, (op === '+' || op === '-' ? P.add : P.mul) + 1)}` && this.direct(target);
    if (short) this.push(`${cur.c} ${op}= ${val.c};`); else this.store(target, res);
  }
  /** The declared type of the place a value goes to; null when it takes anything. */
  storeType(e) {
    const v = this.dry(() => {
      if (e.k === 'name') { const l = this.lookup(e.v); if (l) return l.t; }
      return this.x(e).t;
    });
    return v === 'num' || v === 'null' ? null : v;
  }
  /** Is this a plain JavaScript assignment target? */
  direct(e) {
    if (e.k === 'name') return true;
    if (e.k === 'index') return false;
    const t = e.e.k === 'raw' ? e.e.r.t : this.dry(() => this.x(e.e).t);
    return t === undefined || (e.e.k === 'name' && e.e.v === 'self') || this.isObject(t) || !!t?.startsWith?.('class:') || !!t?.startsWith?.('single:');
  }
  writesBack(e) { const t = this.dry(() => this.x(e.e).t); return !!VALUES[t] || !t; }
  store(e, v) {
    const code = v.t === 'null' ? 'null!' : v.c;
    if (e.k === 'name') { const at = this.x(e); if (/^gd\.(missing|callable|lambda)\(/.test(at.c)) throw new Unsupported(`cannot assign to ${e.v}`); if (at.c.startsWith('gd.getField(')) { this.push(`(this as any).${e.v} = ${code};`); return; } this.push(`${at.c} = ${code};`); return; }
    if (e.k === 'raw') return;
    const b = this.x(e.e), back = x => (['name', 'attr', 'index'].includes(e.e.k) && !(e.e.k === 'name' && e.e.v === 'self') ? this.store(e.e, x) : this.push(`${x.c};`));
    if (e.k === 'index') {
      const i = this.x(e.idx);
      if (isArray(b.t) || isDict(b.t)) { this.push(`${w(b, P.atom)}.put(${i.c}, ${code});`); return; }
      if (VALUES[b.t]) { back(r(`gd.put(${b.c}, ${i.c}, ${code})`, b.t)); return; }
      if (i.t === 'int' || !i.t) back(r(`gd.put(${b.c}, ${i.c}, ${code})`, b.t)); else this.push(`gd.put(${b.c}, ${i.c}, ${code});`);
      return;
    }
    if (VALUES[b.t]) { if (!VALUES[b.t].props.has(e.name)) throw new Unsupported(`${b.t}.${e.name} cannot be set here`); back(r(`${w(b, P.atom)}.with('${e.name}', ${code})`, b.t)); return; }
    if (isDict(b.t)) { this.push(`${w(b, P.atom)}.put(${q(e.name)}, ${code});`); return; }
    if (b.c === 'this' || this.isObject(b.t) || b.t?.startsWith('class:') || b.t?.startsWith('single:')) {
      const at = this.attr(e);
      this.push(at.c.startsWith('gd.getField(') ? `(${b.c} as any).${e.name} = ${code};` : /^gd\./.test(at.c) && !at.c.startsWith('gd.autoload') ? `(${b.c} as any).${e.name} = ${code};` : `${at.c} = ${code};`);
      return;
    }
    // Unknown type: x, y, z… may belong to a vector, which has to be stored back.
    if (VALUE_FIELDS.has(e.name)) back(r(`gd.put(${b.c}, ${q(e.name)}, ${code})`, b.t)); else this.push(`gd.put(${b.c}, ${q(e.name)}, ${code});`);
  }
  loop(n) {
    let it = n.it;
    while (it.k === 'paren') it = it.e;
    const given = n.type ? this.resolveType(n.type) : null, changed = this.survey(n.body).changed.has(n.name);
    const range = it.k === 'call' && it.f.k === 'name' && it.f.v === 'range' && !this.member(this.cls, 'range') && it.args.length >= 1 && it.args.length <= 3 ? it.args : null;
    const v = range ? null : this.x(it), i = local(n.name);
    const open = (head, t, b) => { this.push(head); this.scoped(() => { this.declare(n.name, given ?? t, b ? { b } : {}); this.block(n.body); }); this.push('}'); };
    if ((range || v?.t === 'int') && !changed) {
      const a = range ? range.map(x => this.coerce(this.x(x), 'int')) : [v];
      const from = a.length > 1 ? a[0] : r('0', 'int', P.atom, { b: 1 }), to = a.length > 1 ? a[1] : a[0], stepLit = a[2] && /^-?\d+$/.test(a[2].c) ? Number(a[2].c) : a[2] ? null : 1;
      // The bounds are read once, before the loop.
      if (stepLit) {
        const fixed = /^-?\d+$/.test(to.c), end = `${i}_end`;
        const step = stepLit === 1 ? `${i}++` : stepLit === -1 ? `${i}--` : `${i} += ${stepLit}`;
        open(`for (let ${i} = ${from.c}${fixed ? '' : `, ${end} = ${to.c}`}; ${i} ${stepLit > 0 ? '<' : '>'} ${fixed ? to.c : end}; ${step}) {`, 'int', Math.max(from.b ?? 53, to.b ?? 53) > 53 ? 64 : Math.min(31, Math.max(from.b ?? 31, to.b ?? 31)));
        return;
      }
    }
    const over = range ? r(`gd.range(${range.map(x => this.coerce(this.x(x), 'int').c).join(', ')})`, 'Array[int]') : v;
    const decl = changed ? 'let' : 'const';
    if (isArray(over.t)) return open(`for (${decl} ${i} of ${over.c}) {`, itemOf(over.t) ?? over.items ?? null);
    if (isDict(over.t)) return open(`for (${decl} ${i} of ${over.c}) {`, norm(typeArgs(over.t)[0]));
    if (over.t === 'enum') return open(`for (${decl} ${i} of gd.enumDict(${over.c})) {`, 'String');
    return open(`for (${decl} ${i} of gd.iterate(${over.c})) {`, TEXT.has(over.t) ? 'String' : isNum(over.t) ? over.t : null);
  }
  /** match → an if chain on the value, so break and continue keep meaning the loop around it. */
  match(n) {
    const v = this.x(n.e), binds = new Set();
    walkTree(n.arms.map(a => a.patterns), p => { if (p.k === 'bind') binds.add(p.name); });
    const simple = n.e.k === 'name' && !binds.size && !n.arms.some(a => this.survey(a.body).changed.has(n.e.v)), wrap = !simple;
    const on = simple ? v : r(`$m${++this.temp}`, v.t, P.atom, { b: v.b });
    if (wrap) { this.push('{'); this.ind++; this.push(`const ${on.c} = ${v.c};`); for (const b of binds) this.push(`let ${local(b)}: any;`); }
    this.scoped(() => {
      for (const b of binds) this.declare(b, null);
      let first = true;
      for (const arm of n.arms) {
        const always = arm.patterns.length === 1 && ['any', 'bind'].includes(arm.patterns[0].k) && !arm.guard;
        for (const p of arm.patterns) if (p.k === 'bind') this.scope.vars.get(p.name).t = v.t;
        const tests = arm.patterns.map(p => this.pattern(p, on));
        let c = tests.length === 1 ? tests[0] : r(tests.map(t => w(t, P.or)).join(' || '), 'bool', P.or);
        if (arm.guard) c = r(`${w(c, P.and)} && ${w(this.cond(arm.guard), P.and + 1)}`, 'bool', P.and);
        const head = always && arm.patterns[0].k === 'any' ? (first ? '{' : '} else {') : `${first ? '' : '} else '}if (${c.c}) {`;
        if (first) this.push(head); else this.out.at(-1).code = head;
        this.block(arm.body);
        this.push('}');
        first = false;
        if (always) break;
      }
    });
    if (wrap) { this.ind--; this.push('}'); }
  }
  pattern(p, on) {
    switch (p.k) {
      case 'any': return r('true', 'bool');
      case 'bind': return r(`((${local(p.name)} = ${on.c}), true)`, 'bool');
      // match also compares the type: 1.0 does not match 1.
      case 'pexpr': { const v = this.x(p.e); return (v.t === 'int' && on.t === 'float') || (v.t === 'float' && on.t === 'int') ? r('false', 'bool') : this.op('==', on, v); }
      case 'parray': {
        const size = `${on.c} instanceof ${this.use('GDArray')} && ${on.c}.size() ${p.rest ? '>=' : '==='} ${p.items.length}`;
        return r([size, ...p.items.map((x, i) => w(this.pattern(x, r(`${on.c}.at(${i})`, null)), P.and + 1)).filter(c => c !== 'true')].join(' && '), 'bool', P.and);
      }
      case 'pdict': {
        const size = `${on.c} instanceof ${this.use('GDDictionary')} && ${on.c}.size() ${p.rest ? '>=' : '==='} ${p.pairs.length}`;
        return r([size, ...p.pairs.flatMap(([k, x]) => { const key = this.x(k).c; const t = x && w(this.pattern(x, r(`${on.c}.at(${key})`, null)), P.and + 1); return [`${on.c}.has(${key})`, ...(t && t !== 'true' ? [t] : [])]; })].join(' && '), 'bool', P.and);
      }
      default: throw new Unsupported('match pattern');
    }
  }

  // ---------------------------------------------------------------------------------------------- functions and classes
  param(p) { const t = this.lookup(p.name).t; return `${p.rest ? '...' : ''}${local(p.name)}: ${p.rest ? 'any[]' : this.tsType(t)}${p.init ? ` = ${this.coerce(this.x(p.init, t), t).c.replace(/^null$/, 'null!')}` : ''}`; }
  func(n) {
    const saved = this.fn, scope = this.scope;
    this.fn = { ...this.survey(n), static: !!n.static, name: n.name, node: n };
    this.scope = null;
    for (const [prop, m] of this.cls.members) if (m.kind === 'var' && (m.node.set?.fn === n.name || m.node.get?.fn === n.name)) this.fn.backing = prop;
    try {
      this.scoped(() => {
        for (const p of n.params) {
          if (p.rest) this.mark('rest parameters: read as a plain list');
          this.declare(p.name, this.resolveType(p.type) ?? (p.infer ? this.dry(() => this.x(p.init).t) : ['_process', '_physics_process'].includes(n.name) && !p.type ? 'float' : ['_input', '_unhandled_input'].includes(n.name) && !p.type ? 'InputEvent' : null));
        }
        const params = n.params.map(p => this.param(p)).join(', ');
        const wait = this.hasAwait(n.body), before = [];
        const ret = n.name === '_init' ? 'void' : wait ? 'any' : n.returns ? this.tsType(n.returns) : null;
        // A parent's _init() runs by itself when it needs no arguments.
        if (n.name === '_init') { let calls = false; walkTree(n.body, x => { if (x.k === 'call' && x.f.k === 'name' && x.f.v === 'super') calls = true; }); if (!calls) before.push('super._init();'); }
        this.push(`${n.static ? 'static ' : ''}${n.name}(${params})${ret ? `: ${ret}` : this.returnsValue(n.body) ? ': any' : ': void'} {`);
        this.ind++;
        this.last = 0;
        if (n.abstract) this.push(`gd.missing(${q(`${this.cls.name}.${n.name}() is abstract`)});`);
        this.body(n.body, n.returns, { before });
        this.ind--;
        this.push('}');
      });
    } finally { this.fn = saved; this.scope = scope; }
  }
  returnsValue(body) { let hit = false; walkTree(body, n => { if (n.k === 'return' && n.e) hit = true; if (n.k === 'lambda') return false; }); return hit; }
  field(n, ready) {
    const m = this.cls.members.get(n.name), ann = n.annotations ?? [];
    let t = this.memberType(this.cls, n.name, m);
    if (t === 'num' || t === 'null') t = null;
    const onready = ann.some(a => a.name === 'onready');
    const exported = ann.filter(a => a.name.startsWith('export') || a.name === 'rpc');
    if (exported.length) this.push(`/** ${exported.map(a => `@${a.name}${a.args.length ? `(${a.args.map(x => this.dry(() => this.x(x).c) ?? '…').join(', ')})` : ''}`).join(' ')} */`);
    this.fn = { ...this.survey(n), static: !!n.static, node: null };
    this.scope = { up: null, vars: new Map() };
    try {
      if (n.k === 'const' && n.init?.k === 'call' && this.preloaded(n.init)) { const c = this.preloaded(n.init); this.push(`static get ${n.name}() { return ${this.classTs(c)}; }`); return; }
      let v = null;
      if (n.init) { const saved = onready ? this.marks : null; v = this.coerce(this.x(n.init, t), n.type || n.infer || n.k === 'const' ? t : null); if (saved) this.marks = saved; }
      const type = t ? this.tsType(t) : 'any', value = v ? (v.t === 'null' ? 'null!' : v.c) : null, empty = this.zero(t);
      const access = n.set || n.get, name = `${access ? '$' : ''}${n.name}`;
      if (n.k === 'const') { this.push(`static readonly ${n.name}: ${type} = ${value};`); return; }
      this.push(`${n.static ? 'static ' : ''}${name}: ${type} = ${onready ? empty : value ?? empty};`);
      if (onready && value) ready.push(`this.${n.name} = ${value};`);
      if (access) this.accessors(n, type);
    } finally { this.fn = null; this.scope = null; }
  }
  accessors(n, type) {
    const { set, get } = n, st = n.static ? 'static ' : '';
    const one = (head, a, param) => {
      if (a.fn) { this.push(`${head} { ${param ? `this.${a.fn}(value)` : `return this.${a.fn}()`}; }`); return; }
      this.fn = { ...this.survey(a.body), static: !!n.static, name: null, backing: n.name, node: a };
      this.scope = { up: null, vars: new Map() };
      if (param) this.declare(a.param ?? 'value', this.memberType(this.cls, n.name, this.cls.members.get(n.name)));
      this.push(`${head} {`);
      this.ind++; this.last = 0;
      if (this.hasAwait(a.body)) throw new Unsupported('await in a setter or getter');
      this.body(a.body, param ? 'void' : n.type);
      this.ind--;
      this.push('}');
    };
    if (get) one(`${st}get ${n.name}(): ${type}`, get, false); else this.push(`${st}get ${n.name}(): ${type} { return this.$${n.name}; }`);
    if (set) one(`${st}set ${n.name}(${set.fn ? 'value' : local(set.param ?? 'value')}: ${type})`, set, true); else this.push(`${st}set ${n.name}(value: ${type}) { this.$${n.name} = value; }`);
  }
  /** The value of a constant whole-number expression, or null. */
  constInt(e, own = new Map(), depth = 0) {
    const two = f => { const a = this.constInt(e.a, own, depth + 1), b = this.constInt(e.b, own, depth + 1); return a === null || b === null ? null : f(a, b); };
    if (!e || depth > 40) return null;
    switch (e.k) {
      case 'num': return e.float ? null : e.v.startsWith('-') ? -BigInt(e.v.slice(1)) : BigInt(e.v);
      case 'paren': return this.constInt(e.e, own, depth + 1);
      case 'un': { const v = this.constInt(e.e, own, depth + 1); return v === null ? null : e.op === '-' ? -v : e.op === '~' ? ~v : e.op === '+' ? v : null; }
      case 'bin': return { '+': two((a, b) => a + b), '-': two((a, b) => a - b), '*': two((a, b) => a * b), '/': two((a, b) => (b ? a / b : null)), '%': two((a, b) => (b ? a % b : null)), '<<': two((a, b) => a << b), '>>': two((a, b) => a >> b), '|': two((a, b) => a | b), '&': two((a, b) => a & b), '^': two((a, b) => a ^ b) }[e.op] ?? null;
      case 'name': {
        if (own.has(e.v)) return own.get(e.v);
        const m = this.cls.members.get(e.v)?.node;
        return m?.k === 'const' ? this.constInt(m.init, own, depth + 1) : m?.k === 'enum' && !m.name ? this.enumValues(m).get(e.v) ?? null : null;
      }
      default: return null;
    }
  }
  enumValues(n) {
    const out = new Map();
    let next = 0n;
    for (const i of n.items) { const v = i.value ? this.constInt(i.value, out) : next; out.set(i.name, v); next = v === null ? null : v + 1n; }
    return out;
  }
  enumItems(n) { return [...this.enumValues(n)].map(([k, v]) => { if (v === null) throw new Unsupported(`the value of ${k} is not a plain constant`); return [k, String(v)]; }); }
  /** One class. Inner classes come first as classes of their own (Outer_Inner), so the file loads in order. */
  klass(c) {
    const inner = [...c.inner.values()], done = new Set();
    const emit = k => { if (done.has(k)) return; done.add(k); const p = this.inClass(c, () => this.parentOf(k)); if (p && inner.includes(p)) emit(p); this.inClass(k, () => { this.cls = k; this.klass(k); }); this.push('', { blank: true }); };
    const held = this.comments;
    for (const k of inner) { const node = c.members.get(k.name).node; this.comments = held.filter(x => x.line >= node.line && x.line <= node.last); this.last = 0; emit(k); }
    this.comments = held.filter(x => !inner.some(k => { const node = c.members.get(k.name).node; return x.line >= node.line && x.line <= node.last; }));
    this.cls = c;
    this.last = 0;
    const parent = this.parentOf(c), engine = this.engineOf(c), has = this.runtimeClass(engine);
    const headMarks = [];
    if (!parent && has !== engine) headMarks.push(`extends ${engine}: the runtime has no ${engine}, so this extends ${ENGINE[has].ts ?? has}`);
    if (!parent && c.base?.path) headMarks.push(`extends "${c.base.path}": the script was not found`);
    for (const note of headMarks) this.markers.push({ line: 1, note });
    this.push(`export class ${c.ts} extends ${parent ? this.classTs(parent) : this.engineTs(has)} {`, headMarks.length ? { marks: headMarks } : {});
    this.ind++;
    const ready = [];
    // A constant may stand below the line that uses it; a static field in JavaScript has to stand above it.
    const fixed = n => n.k === 'const' || n.k === 'enum', body = [], seen = new Set(), early = new Set();
    const place = (n, from) => {
      if (seen.has(n)) return;
      seen.add(n);
      if (fixed(n) || n.k === 'var') walkTree(n.k === 'enum' ? n.items : n.init, x => { if (x.k === 'name') { const m = c.members.get(x.v); if (m && fixed(m.node) && !seen.has(m.node)) { early.add(m.node); place(m.node, from); } } });
      body.push(n);
    };
    c.body.forEach(place);
    let wrote = 0;
    let carried = [];
    for (const n of body) {
      if (['extends', 'class_name', 'class'].includes(n.k)) { this.lead(n.line); this.last = n.last; if (this.comments[0]?.line === n.line) this.push(comment(this.comments.shift().text)); continue; }
      if (n.k === 'annotation') { carried.push(...n.annotations.filter(a => a.name.startsWith('export_'))); this.last = n.last; continue; }
      // A constant that moved up leaves the comments where they are.
      const keep = early.has(n) ? { comments: this.comments, last: this.last } : null;
      if (keep) { this.comments = []; this.last = 0; }
      this.statement(n, () => {
        if (carried.length) { this.push(`// ${carried.map(a => `${a.name.replace('export_', '')} ${a.args.map(x => (x.k === 'str' ? x.v : '')).join(' ')}`.trim()).join(', ')}`); carried = []; }
        if (n.k === 'var' || n.k === 'const') this.field(n, ready);
        else if (n.k === 'signal') this.push(`readonly ${n.name} = new ${this.use('Signal')}(this, ${q(n.name)});${n.params.length ? ` // (${n.params.map(p => `${p.name}${p.type ? `: ${p.type}` : ''}`).join(', ')})` : ''}`);
        else if (n.k === 'enum') { this.fn = { changed: new Set(), big: new Set(), static: true }; const items = this.enumItems(n); this.fn = null; if (n.name) this.push(`static readonly ${n.name}: Readonly<Record<${n.items.map(i => q(i.name)).join(' | ')}, number>> = { ${items.map(([k, v]) => `${k}: ${v}`).join(', ')} };`); else for (const [k, v] of items) this.push(`static readonly ${k}: number = ${v};`); }
        else if (n.k === 'func') { if (n.name === '_static_init' || n.name === '_notification') this.mark(`${n.name}() is not called by the runtime`); if (wrote && !this.out.at(-1).blank && !this.out.at(-1).code.startsWith('//')) this.push('', { blank: true }); this.func(n); }
        else if (n.k === 'bad') { this.mark(`could not read this line (${n.error})`); this.raw(n.text.split('\n')); }
        else throw new Unsupported('statement outside a function');
      });
      if (keep) Object.assign(this, keep);
      wrote++;
    }
    this.lead(c.outer ? (c.body.at(-1)?.last ?? 0) + 1 : Infinity);
    for (const k of inner) this.push(`static readonly ${k.name} = ${k.ts};`);
    if (ready.length) {
      this.push('', { blank: true });
      this.push('$onready(): void {');
      this.ind++;
      this.push('super.$onready();');
      for (const l of ready) this.push(l);
      this.ind--;
      this.push('}');
    }
    this.ind--;
    this.push('}');
  }
}

const PAD = '  ';
const comment = c => c.replace(/^##?\s?/, '// ').trimEnd();
const balanced = s => { let d = 0; for (const c of s) { if (c === '(') d++; if (c === ')' && --d < 0) return false; } return d === 0; };
function render(out) {
  const lines = [];
  for (const l of out) {
    if (l.blank || (!l.code && !l.marks?.length && !l.comment)) { if (lines.length && lines.at(-1) !== '') lines.push(''); continue; }
    const note = l.marks?.length ? `// PORT: ${l.marks.join('; ')}` : '', pad = PAD.repeat(l.ind);
    // A note about code that spans lines goes above it.
    if (note && l.code.includes('\n')) { lines.push(pad + note); lines.push(`${pad}${l.code}${l.comment ? ` ${l.comment}` : ''}`); continue; }
    lines.push(`${pad}${[l.code, note, l.comment].filter(Boolean).join(' ')}`.trimEnd());
  }
  return lines.filter((l, i) => !(l === '' && (/^\s*\}/.test(lines[i + 1] ?? '') || /\{(?: \/\/ PORT:.*)?$/.test(lines[i - 1] ?? '')))).join('\n');
}

const isBelowNode = c => { for (let k = c; k; k = ENGINE[k]?.base) if (k === 'Node') return true; return false; };
/** Every Godot name the runtime implements. */
export const runtimeNames = new Set([...Object.entries(ENGINE).flatMap(([n, c]) => [n, ...c.props.keys(), ...c.methods.keys(), ...c.signals.keys()]), ...Object.values(SINGLETONS).flatMap(s => [...s.methods.keys()]), ...GLOBALS.keys(), ...SIGNAL_METHODS.keys()]);
const relative = (from, to) => { const p = path.posix.relative(path.posix.dirname(from), to); return p.startsWith('.') ? p : `./${p}`; };
/** Where a script goes when no plan says so: next to the others, in kebab-case. */
export const targetPath = file => path.posix.join(path.posix.dirname(file), `${kebabCase(path.posix.basename(file, path.posix.extname(file)))}.ts`);

/**
 * Draft GDScript as TypeScript. Pure: no file access.
 * registered: scenes that src/scripts.ts registers, so loading them needs no work by hand.
 * index: projectScripts() of the project. targetOf: source path → output path. runtime: output path of godot.ts.
 */
export function draftTypescript(text, { className, facts, index, source = 'script.gd', targetOf = targetPath, runtime = 'godot.ts', godot = '4', registered } = {}) {
  const api = snapshot(resolveVersion(godot));
  api.utility ??= new Set(api.utility_functions ?? []);
  api.globalEnums ??= new Set(api.global_enums ?? []);
  let parsed;
  try { parsed = parseGdscript(text); } catch (e) {
    if (!(e instanceof GdSyntaxError)) throw e;
    parsed = { body: [{ k: 'bad', line: 1, last: text.split('\n').length, error: `${e.message}, line ${e.line}`, text }], comments: [] };
  }
  const known = index ?? { byName: new Map(), byFile: new Map(), assigned: new Map() };
  const top = scriptInfo(parsed.body, source, className);
  const gen = new Gen({ api, registered, facts: facts ?? { autoloads: new Map(), nodeTypes: new Map(), unique: new Map() }, index: known, top, cls: top, comments: parsed.comments.slice(), source: text.replace(/\r\n?/g, '\n').split('\n') });
  gen.klass(top);
  const body = render(gen.out);
  const here = targetOf(source), engine = relative(here, runtime);
  const byFile = new Map();
  for (const [name, file] of gen.imports) byFile.set(file, [...(byFile.get(file) ?? []), name]);
  const bare = body.replace(/"(?:[^"\\]|\\.)*"|\/\/.*$/gm, m => (m[0] === '"' ? '""' : ''));
  const used = [...gen.uses.keys()].filter(n => new RegExp(`(?<![\\w.$])${n}\\b`).test(bare)).sort();
  const imports = [
    ...(/\bgd\./.test(body) ? [`import * as gd from '${engine}';`] : []),
    ...(used.length ? [`import { ${used.join(', ')} } from '${engine}';`] : []),
    ...[...byFile].map(([file, names]) => `import { ${names.sort().join(', ')} } from '${relative(here, targetOf(file))}';`),
  ];
  const content = `// Draft from ${source}, written by ReversePort (port_draft). Review the marked lines, then compile.\n${imports.join('\n')}\n\n${body}\n`;
  let statements = 0;
  walkTree(parsed.body, n => { if (n.line && ['var', 'const', 'signal', 'enum', 'func', 'class', 'class_name', 'extends', 'if', 'for', 'while', 'match', 'return', 'pass', 'break', 'continue', 'breakpoint', 'assign', 'expr', 'annotation', 'bad'].includes(n.k)) statements++; });
  return { content, className: top.ts, isNode: isBelowNode(gen.runtimeClass(gen.engineOf(top))), markers: gen.markers, notes: [...gen.notes], statements, markedStatements: new Set(gen.markers.map(m => m.line)).size, usedHints: [] };
}
