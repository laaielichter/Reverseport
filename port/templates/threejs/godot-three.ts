// Connects the ported node tree (godot.ts) to three.js. Written by ReversePort.
//
// Scenes come from port_scene as functions that build three.js objects and keep the Godot type, script, transform,
// properties and signal connections in userData. The bridge makes the nodes for them, runs the frames in Godot's
// order and copies every transform that changed to its object. Godot and three.js share axes and units, so a
// matrix goes across unchanged. Works with WebGLRenderer and WebGPURenderer: it only touches Object3D.
import * as THREE from 'three';
import * as gd from './godot.ts';

type NodeClass = new (...args: any[]) => gd.Node;
export interface Registry {
  /** Ported scripts by res:// path. */
  scripts: Record<string, NodeClass>;
  /** Autoloads in the order of the project settings. */
  autoloads: [name: string, script: NodeClass][];
  /** Ported scenes by res:// path. */
  scenes: Record<string, () => THREE.Object3D>;
  /** Input actions with the KeyboardEvent.code of their keys. */
  actions: Record<string, { deadzone: number; keys: string[] }>;
}
interface NodeData { godotType?: string; script?: string; groups?: string[]; matrix?: number[]; properties?: Record<string, string>; connections?: { signal: string; from: string; to: string; method: string; flags?: number }[]; sceneRoot?: boolean }

const classes = gd as unknown as Record<string, NodeClass | undefined>;
/** A property value as a .tscn file writes it. undefined: a kind this bridge does not read. */
export function readValue(text: string): any {
  if (/^-?\d+$/.test(text)) return gd.big(text);
  if (/^-?[\d.]+(e[-+]?\d+)?$/i.test(text)) return Number(text);
  if (text === 'true' || text === 'false') return text === 'true';
  if (text === 'null') return null;
  let m = /^(?:&|NodePath\()?("(?:[^"\\]|\\[\s\S])*")\)?$/.exec(text);
  if (m) { try { return JSON.parse(m[1]!.replace(/\n/g, '\\n')); } catch { return undefined; } }
  m = /^(Vector2|Vector3|Vector2i|Vector3i|Color|Quaternion)\(([-\d., e+]+)\)$/.exec(text);
  return m ? new (classes[m[1]!] as any)(...m[2]!.split(',').map(Number)) : undefined;
}

export class GodotBridge {
  readonly tree = new gd.SceneTree();
  readonly scene: THREE.Object3D;
  /** How many fixed steps one frame may catch up; time beyond that is dropped, as in Godot. */
  maxSteps = 8;
  fixedDelta = 1 / 60;
  private readonly registry: Registry;
  private readonly objects = new Map<gd.Node3D, { object: THREE.Object3D; version: number }>();
  private left = 0;
  private started = false;

  constructor(scene: THREE.Object3D, registry: Partial<Registry> = {}) {
    this.scene = scene;
    this.registry = { scripts: {}, autoloads: [], scenes: {}, actions: {}, ...registry };
    for (const [path, build] of Object.entries(this.registry.scenes)) gd.registerScene(path, () => this.nodes(build()));
    for (const [name, a] of Object.entries(this.registry.actions)) gd.Input.add_action(name, a.deadzone);
  }

  /** The nodes for a built scene, each bound to its object. They are not in the tree yet. */
  nodes(object: THREE.Object3D): gd.Node { return this.make(object, null); }
  private make(object: THREE.Object3D, owner: gd.Node | null): gd.Node {
    const data = object.userData as NodeData, type = data.godotType ?? 'Node3D';
    const script = data.script ? this.registry.scripts[data.script] : undefined;
    if (data.script && !script) console.warn(`${object.name}: script ${data.script} is not in the registry, so the bridge does not run it`);
    const known = classes[type], cls = script ?? (typeof known === 'function' && (known.prototype instanceof gd.Node || (known as unknown) === gd.Node) ? known : type.endsWith('3D') ? gd.Node3D : gd.Node);
    const node = gd.create(cls as NodeClass);
    node.name = object.name;
    if (owner) node.owner = owner;
    if (node instanceof gd.Node3D) {
      const m = data.matrix, { position: p, quaternion: q, scale: s } = object;
      node.transform = m ? new gd.Transform3D(new gd.Basis(new gd.Vector3(m[0], m[3], m[6]), new gd.Vector3(m[1], m[4], m[7]), new gd.Vector3(m[2], m[5], m[8])), new gd.Vector3(m[9], m[10], m[11]))
        : new gd.Transform3D(gd.Basis.from_quaternion(new gd.Quaternion(q.x, q.y, q.z, q.w)).scaled_local(new gd.Vector3(s.x, s.y, s.z)), new gd.Vector3(p.x, p.y, p.z));
      this.bind(node, object);
    }
    for (const g of data.groups ?? []) node.add_to_group(g);
    for (const [name, text] of Object.entries(data.properties ?? {})) { const v = name in node ? readValue(text) : undefined; if (v !== undefined) node.set(name, v); }
    // Nodes of an instanced scene belong to that scene's root, the root itself to the scene around it.
    const inside = data.sceneRoot || !owner ? node : owner;
    for (const c of object.children.slice()) if ((c.userData as NodeData).godotType) node.add_child(this.make(c, inside));
    for (const c of data.connections ?? []) {
      const from = node.get_node_or_null<gd.Node>(c.from), to = node.get_node_or_null<gd.Node>(c.to);
      if (from?.has_signal(c.signal) && to) from.connect(c.signal, gd.callable(to, c.method), c.flags ?? 0); else console.warn(`signal ${c.from}.${c.signal} → ${c.to}.${c.method} is not connected`);
    }
    return node;
  }
  /** Let an object of your own (a loaded model, a camera) follow a node. */
  bind(node: gd.Node3D, object: THREE.Object3D): void { this.objects.set(node, { object, version: -1 }); }
  objectOf(node: gd.Node3D): THREE.Object3D | null { return this.objects.get(node)?.object ?? null; }

  /** Put the autoloads in the tree. play() does this by itself. */
  start(): void {
    if (this.started) return;
    this.started = true;
    for (const [name, cls] of this.registry.autoloads) { const n = gd.create(cls); n.name = name; this.tree.root.add_child(n); }
  }
  /** Make a built scene the current scene. */
  play(object: THREE.Object3D): gd.Node {
    this.start();
    if (this.tree.current_scene) this.tree.current_scene.free();
    const node = this.nodes(object);
    this.tree.current_scene = node;
    this.tree.root.add_child(node);
    this.sync();
    return node;
  }

  /** One drawn frame: the fixed steps that are due, one _process(), then the transforms. */
  advance(delta: number): void {
    this.left += delta;
    let steps = 0;
    while (this.left >= this.fixedDelta - 1e-9 && steps < this.maxSteps) { this.left -= this.fixedDelta; steps++; this.tree.physics_step(this.fixedDelta); }
    if (steps === this.maxSteps) this.left = 0;
    this.tree.process_step(delta);
    this.sync();
  }

  /** Bring the three.js scene in line with the node tree. */
  sync(): void {
    const seen = new Set<gd.Node3D>();
    const visit = (node: gd.Node, parent: THREE.Object3D) => {
      let below = this.scene;
      if (node instanceof gd.Node3D) {
        let b = this.objects.get(node);
        if (!b) { b = { object: new THREE.Group(), version: -1 }; b.object.name = node.name; this.objects.set(node, b); }
        const { object } = b, to = node.top_level ? this.scene : parent;
        seen.add(node);
        if (object.parent !== to) to.add(object);
        if (b.version !== node.$version) {
          const { basis: { x, y, z }, origin: o } = node.transform;
          // Until a script moves the node, the object keeps three.js's own way of updating, so code that is not
          // ported to nodes can still move it. A skewed matrix only exists as a matrix.
          const skew = Math.abs(x.dot(y)) + Math.abs(y.dot(z)) + Math.abs(z.dot(x)) > 1e-4 * (x.length_squared() + y.length_squared() + z.length_squared());
          object.matrixAutoUpdate = b.version === -1 && !skew;
          object.matrix.set(x.x, y.x, z.x, o.x, x.y, y.y, z.y, o.y, x.z, y.z, z.z, o.z, 0, 0, 0, 1);
          object.matrix.decompose(object.position, object.quaternion, object.scale);
          object.matrixWorldNeedsUpdate = true;
          object.visible = node.visible;
          b.version = node.$version;
        }
        below = object;
      }
      for (const c of node.$children) visit(c, below);
    };
    visit(this.tree.root, this.scene);
    // A node that left the tree leaves the picture. Its geometry and materials may be shared, so they are not disposed.
    for (const [node, b] of this.objects) if (!seen.has(node)) { b.object.removeFromParent(); if (node.$freed) this.objects.delete(node); else b.version = -1; }
  }

  /** The first camera of the scene. */
  get camera(): THREE.PerspectiveCamera | null { for (const [node, b] of this.objects) if (b.object instanceof THREE.PerspectiveCamera && node.is_inside_tree()) return b.object; return null; }

  /** Drive the input actions from the keyboard. Returns a function that stops it. */
  listen(target: Window = window): () => void {
    const held = new Set<string>(), users = new Map<string, string[]>();
    for (const [name, a] of Object.entries(this.registry.actions)) for (const k of a.keys) users.set(k, [...(users.get(k) ?? []), name]);
    const update = (code: string) => { for (const name of users.get(code) ?? []) { const on = this.registry.actions[name]!.keys.some(k => held.has(k)); if (on !== gd.Input.is_action_pressed(name)) { if (on) gd.Input.action_press(name); else gd.Input.action_release(name); } } };
    const down = (e: KeyboardEvent) => { if (!e.repeat) { held.add(e.code); update(e.code); } };
    const up = (e: KeyboardEvent) => { held.delete(e.code); update(e.code); };
    const blur = () => { for (const k of [...held]) { held.delete(k); update(k); } };
    target.addEventListener('keydown', down); target.addEventListener('keyup', up); target.addEventListener('blur', blur);
    return () => { target.removeEventListener('keydown', down); target.removeEventListener('keyup', up); target.removeEventListener('blur', blur); };
  }
}
