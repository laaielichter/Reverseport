// Writers for small Java class files and Android DEX files, so that no compiled file has to be in the repository.

/** One class file. methods: [{ flags, name, desc, code: Buffer | (pool => Buffer), stack, locals }] */
export function buildClass({ name, sup = 'java/lang/Object', flags = 0x21, fields = [], methods = [] }) {
  const pool = [], index = new Map(), u2 = n => Buffer.from([n >> 8 & 255, n & 255]), u4 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
  const put = (key, make) => { if (!index.has(key)) { const data = make(); pool.push(data); index.set(key, pool.length); } return index.get(key); };
  const cp = {
    utf: s => put(`u${s}`, () => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([Buffer.from([1]), u2(b.length), b]); }),
    cls: s => put(`c${s}`, () => { const i = cp.utf(s); return Buffer.concat([Buffer.from([7]), u2(i)]); }),
    str: s => put(`s${s}`, () => { const i = cp.utf(s); return Buffer.concat([Buffer.from([8]), u2(i)]); }),
    nat: (n, d) => put(`n${n}:${d}`, () => { const a = cp.utf(n), b = cp.utf(d); return Buffer.concat([Buffer.from([12]), u2(a), u2(b)]); }),
    ref: (tag, c, n, d) => put(`r${tag}${c}.${n}:${d}`, () => { const a = cp.cls(c), b = cp.nat(n, d); return Buffer.concat([Buffer.from([tag]), u2(a), u2(b)]); }),
  };
  const self = cp.cls(name), base = cp.cls(sup), codeName = cp.utf('Code');
  const f = fields.map(x => Buffer.concat([u2(x.flags ?? 1), u2(cp.utf(x.name)), u2(cp.utf(x.desc)), u2(0)]));
  const m = methods.map(x => {
    const code = typeof x.code === 'function' ? x.code({ ...cp, u2 }) : x.code, body = Buffer.concat([u2(x.stack ?? 4), u2(x.locals ?? 4), u4(code.length), code, u2(0), u2(0)]);
    return Buffer.concat([u2(x.flags ?? 1), u2(cp.utf(x.name)), u2(cp.utf(x.desc)), u2(1), u2(codeName), u4(body.length), body]);
  });
  return Buffer.concat([u4(0xcafebabe), u2(0), u2(52), u2(pool.length + 1), ...pool, u2(flags), u2(self), u2(base), u2(0), u2(f.length), ...f, u2(m.length), ...m, u2(0)]);
}

const uleb = n => { const out = []; do { let b = n & 127; n >>>= 7; if (n) b |= 128; out.push(b); } while (n); return Buffer.from(out); };
/** One DEX file. classes: [{ name, sup, fields: [{ name, desc }], methods: [{ name, desc, flags, direct, registers, ins, outs, code: ids => [u16, …] }] }], uses: [[class, name, desc], …] for methods of others. */
export function buildDex({ classes, uses = [], texts = [] }) {
  const parse = d => { const args = [...d.slice(1, d.indexOf(')')).matchAll(/\[*(?:L[^;]+;|[A-Z])/g)].map(x => x[0]), ret = d.slice(d.indexOf(')') + 1); return { args, ret, shorty: [ret, ...args].map(t => (t.length > 1 ? 'L' : t)).join('') }; };
  const L = n => `L${n};`, methods = [...classes.flatMap(c => c.methods.map(m => [c.name, m.name, m.desc])), ...uses], fields = classes.flatMap(c => (c.fields ?? []).map(f => [c.name, f.name, f.desc]));
  const strs = new Set(texts), typs = new Set(), prot = new Map();
  for (const c of classes) { typs.add(L(c.name)); typs.add(L(c.sup)); }
  for (const [c, n, d] of methods) { const p = parse(d); typs.add(L(c)); strs.add(n); strs.add(p.shorty); prot.set(d, p); for (const t of [p.ret, ...p.args]) typs.add(t); }
  for (const [, n, d] of fields) { strs.add(n); typs.add(d); }
  for (const t of typs) strs.add(t);
  const S = [...strs].sort((a, b) => (a < b ? -1 : 1)), T = [...typs].sort((a, b) => (a < b ? -1 : 1)), P = [...prot.keys()];
  const s = x => S.indexOf(x), t = x => T.indexOf(x), sameRef = (a, b) => a.every((x, i) => x === b[i]);
  const ids = { string: s, type: n => t(L(n)), method: (...m) => methods.findIndex(x => sameRef(x, m)), field: (...m) => fields.findIndex(x => sameRef(x, m)) };
  const u2 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n & 0xffff); return b; }, u4 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
  const at = { string: 0x70 }; at.type = at.string + S.length * 4; at.proto = at.type + T.length * 4; at.field = at.proto + P.length * 12; at.method = at.field + fields.length * 8; at.def = at.method + methods.length * 8; at.data = at.def + classes.length * 32;
  let size = at.data; const data = [], place = (b, align = 1) => { const pad = (align - size % align) % align; data.push(Buffer.alloc(pad), b); const o = size + pad; size = o + b.length; return o; };
  const strAt = S.map(x => place(Buffer.concat([uleb(x.length), Buffer.from(x, 'utf8'), Buffer.from([0])])));
  const args = P.map(d => { const a = prot.get(d).args; return a.length ? place(Buffer.concat([u4(a.length), ...a.map(x => u2(t(x)))]), 4) : 0; });
  const defs = classes.map(c => {
    const list = l => { let last = 0; return l.map(([i, ...rest]) => { const d = i - last; last = i; return Buffer.concat([uleb(d), ...rest.map(uleb)]); }); };
    const codeAt = m => { const ins = m.code(ids).flat(); return place(Buffer.concat([u2(m.registers), u2(m.ins), u2(m.outs ?? 0), u2(0), u4(0), u4(ins.length), ...ins.map(u2)]), 4); };
    const pick = direct => list(c.methods.filter(m => !!m.direct === direct).map(m => [ids.method(c.name, m.name, m.desc), m.flags ?? 1, codeAt(m)]).sort((a, b) => a[0] - b[0]));
    const f = list((c.fields ?? []).map(x => [ids.field(c.name, x.name, x.desc), x.flags ?? 0]).sort((a, b) => a[0] - b[0])), direct = pick(true), virtual = pick(false);
    const body = place(Buffer.concat([uleb(0), uleb(f.length), uleb(direct.length), uleb(virtual.length), ...f, ...direct, ...virtual]));
    return Buffer.concat([u4(t(L(c.name))), u4(1), u4(t(L(c.sup))), u4(0), u4(0xffffffff), u4(0), u4(body), u4(0)]);
  });
  const tables = Buffer.concat([...strAt.map(u4), ...T.map(x => u4(s(x))), ...P.map((d, i) => Buffer.concat([u4(s(prot.get(d).shorty)), u4(t(prot.get(d).ret)), u4(args[i])])), ...fields.map(([c, n, d]) => Buffer.concat([u2(t(L(c))), u2(t(d)), u4(s(n))])), ...methods.map(([c, n, d]) => Buffer.concat([u2(t(L(c))), u2(P.indexOf(d)), u4(s(n))])), ...defs]);
  const table = (n, off) => [u4(n), u4(n ? off : 0)];
  const head = Buffer.concat([Buffer.from('dex\n035\0', 'latin1'), Buffer.alloc(24), u4(size), u4(0x70), u4(0x12345678), u4(0), u4(0), u4(0), ...table(S.length, at.string), ...table(T.length, at.type), ...table(P.length, at.proto), ...table(fields.length, at.field), ...table(methods.length, at.method), ...table(classes.length, at.def), u4(size - at.data), u4(at.data)]);
  return Buffer.concat([head, tables, ...data]);
}

/** A small Android app: a MainActivity with a layout, a text and a method with a branch, next to a class of a library. */
export function appDex() {
  const MAIN = 'com/example/game/MainActivity', ACT = 'android/app/Activity', BUNDLE = '(Landroid/os/Bundle;)V', INIT = ['<init>', '()V'];
  return buildDex({
    texts: ['game over'],
    uses: [[ACT, ...INIT], [ACT, 'onCreate', BUNDLE], [ACT, 'setContentView', '(I)V'], [ACT, 'setTitle', '(Ljava/lang/CharSequence;)V'], ['java/lang/Object', ...INIT]],
    classes: [
      { name: MAIN, sup: ACT, fields: [{ name: 'health', desc: 'I' }], methods: [
        { name: '<init>', desc: '()V', flags: 0x10001, direct: true, registers: 1, ins: 1, outs: 1, code: id => [0x1070, id.method(ACT, ...INIT), 0, 0x000e] },
        { name: 'onCreate', desc: BUNDLE, registers: 3, ins: 2, outs: 2, code: id => [0x206f, id.method(ACT, 'onCreate', BUNDLE), 0x0021, 0x0014, 0x0000, 0x7f03, 0x206e, id.method(MAIN, 'setContentView', '(I)V') < 0 ? id.method(ACT, 'setContentView', '(I)V') : 0, 0x0001, 0x000e] },
        // int hit(int by) { health -= by; if (health < 0) { health = 0; setTitle("game over"); } return health; }
        { name: 'hit', desc: '(I)I', registers: 3, ins: 2, outs: 2, code: id => { const h = id.field(MAIN, 'health', 'I'); return [0x1052, h, 0x20b1, 0x1059, h, 0x1052, h, 0x003b, 10, 0x0012, 0x1059, h, 0x001a, id.string('game over'), 0x206e, id.method(ACT, 'setTitle', '(Ljava/lang/CharSequence;)V'), 0x0001, 0x1052, h, 0x000f]; } },
      ] },
      { name: 'androidx/core/Helper', sup: 'java/lang/Object', methods: [{ name: '<init>', desc: '()V', flags: 0x10001, direct: true, registers: 1, ins: 1, outs: 1, code: id => [0x1070, id.method('java/lang/Object', ...INIT), 0, 0x000e] }] },
    ],
  });
}
