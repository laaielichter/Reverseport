// Writes small .NET assemblies for the tests, so no binary has to be in the repository. Opcode and table numbers are
// typed in from ECMA-335 here, apart from the ones the reader uses, so a mistake in one of them shows.
const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n & 0xffff); return b; };
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const pad4 = b => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);

const OP = { nop: 0, 'ldarg.0': 2, 'ldarg.1': 3, 'ldarg.2': 4, 'ldloc.0': 6, 'ldloc.1': 7, 'stloc.0': 10, 'stloc.1': 11, ldnull: 0x14, 'ldc.i4.0': 0x16, 'ldc.i4.1': 0x17, 'ldc.i4.s': 0x1f, 'ldc.i4': 0x20, 'ldc.r4': 0x22, dup: 0x25, pop: 0x26, call: 0x28, ret: 0x2a, 'br.s': 0x2b, 'brfalse.s': 0x2c, 'brtrue.s': 0x2d, 'bge.s': 0x2f, 'bgt.s': 0x30, 'ble.s': 0x31, 'blt.s': 0x32, add: 0x58, sub: 0x59, mul: 0x5a, callvirt: 0x6f, ldstr: 0x72, newobj: 0x73, throw: 0x7a, ldfld: 0x7b, stfld: 0x7d, ldlen: 0x8e, 'ldelem.i4': 0x94, 'conv.i4': 0x69, bad: 0x24 };
const SHORT = new Set(['br.s', 'brfalse.s', 'brtrue.s', 'bge.s', 'bgt.s', 'ble.s', 'blt.s']);
export const SIG = { void: 1, bool: 2, int: 8, float: 12, string: 14, object: 0x1c, ints: [0x1d, 8] };
const flat = x => [x].flat();

/**
 * types: { Name: { ns, base: 'Ns.Type', fields: { hp: 'int' }, methods: { 'Hit(damage)': { ret, args, il: [...] } } } }
 * il lines: 'ldarg.0', 'ldfld Player.hp', 'call UnityEngine.Debug.Log(object):void', 'ldstr text', 'br.s label', 'label:'.
 */
export function buildAssembly({ name = 'Game', types }) {
  const strings = [Buffer.from([0])], index = new Map([['', 0]]); let slen = 1;
  const str = s => { if (!index.has(s)) { index.set(s, slen); const b = Buffer.from(`${s}\0`); strings.push(b); slen += b.length; } return index.get(s); };
  const blobs = [Buffer.from([0])]; let blen = 1; const blob = bytes => { const b = Buffer.from([bytes.length, ...bytes]), at = blen; blobs.push(b); blen += b.length; return at; };
  const us = [Buffer.from([0])]; let ulen = 1; const text = s => { const t = Buffer.from(s, 'utf16le'), b = Buffer.concat([Buffer.from([t.length + 1]), t, Buffer.from([0])]), at = ulen; us.push(b); ulen += b.length; return 0x70000000 + at; };
  const T = { 0: [], 1: [], 2: [], 4: [], 6: [], 8: [], 10: [], 17: [], 32: [], 35: [] }, add = (t, ...cols) => { T[t].push(Buffer.concat(cols)); return T[t].length; };
  add(0, u16(0), u16(str(`${name}.dll`)), u16(1), u16(0), u16(0));
  add(32, u32(0x8004), u16(1), u16(0), u16(0), u16(0), u32(0), u16(0), u16(str(name)), u16(0));
  const asm = new Map(), asmRef = n => { if (!asm.has(n)) asm.set(n, add(35, u16(4), u16(0), u16(0), u16(0), u32(0), u16(0), u16(str(n)), u16(0), u16(0))); return asm.get(n); };
  const refs = new Map(), typeRef = full => { if (!refs.has(full)) { const k = full.lastIndexOf('.'), ns = full.slice(0, k); refs.set(full, add(1, u16((asmRef(ns.startsWith('UnityEngine') ? 'UnityEngine.CoreModule' : 'mscorlib') << 2) | 2), u16(str(full.slice(k + 1))), u16(str(ns)))); } return refs.get(full); };
  const fields = new Map(), methods = new Map(), members = new Map(), names = Object.keys(types); let f = 1, m = 1;
  for (const t of names) { for (const x of Object.keys(types[t].fields ?? {})) fields.set(`${t}.${x}`, f++); for (const x of Object.keys(types[t].methods ?? {})) methods.set(`${t}.${x.replace(/\(.*/, '')}`, m++); }
  const member = what => { // Ns.Type.Name(args):ret, "instance " in front for instance methods
    if (!members.has(what)) { const [, inst, type, nm, args, ret] = /^(instance )?(.+?)\.(\.ctor|\w+)\((.*?)\):(\w+)$/.exec(what), list = args ? args.split(',') : []; members.set(what, add(10, u16((typeRef(type) << 3) | 1), u16(str(nm)), u16(blob([inst ? 0x20 : 0, list.length, ...flat(SIG[ret]), ...list.flatMap(a => flat(SIG[a]))])))); }
    return 0x0a000000 + members.get(what);
  };
  const assemble = il => {
    const out = [], at = new Map(), fix = [];
    for (const line of il) {
      if (/^\w+:$/.test(line)) { at.set(line.slice(0, -1), out.length); continue; }
      const k = line.indexOf(' '), op = k < 0 ? line : line.slice(0, k), arg = k < 0 ? null : line.slice(k + 1); out.push(OP[op]);
      if (SHORT.has(op)) { fix.push([out.length, arg]); out.push(0); } else if (op === 'ldc.i4.s') out.push(Number(arg) & 0xff); else if (op === 'ldc.i4') out.push(...u32(Number(arg))); else if (op === 'ldc.r4') { const b = Buffer.alloc(4); b.writeFloatLE(Number(arg)); out.push(...b); } else if (op === 'ldstr') out.push(...u32(text(arg)));
      else if (arg !== null) out.push(...u32(fields.has(arg) ? 0x04000000 + fields.get(arg) : methods.has(arg) ? 0x06000000 + methods.get(arg) : member(arg)));
    }
    for (const [p, l] of fix) out[p] = (at.get(l) - p - 1) & 0xff;
    return Buffer.from(out);
  };
  const base = 0x2000; let code = Buffer.alloc(72); const row = { f: 1, m: 1 };
  add(2, u32(0), u16(str('<Module>')), u16(0), u16(0), u16(1), u16(1));
  for (const t of names) {
    const d = types[t]; add(2, u32(0x100001), u16(str(t)), u16(str(d.ns ?? '')), u16((typeRef(d.base ?? 'System.Object') << 2) | 1), u16(row.f), u16(row.m));
    for (const [n, s] of Object.entries(d.fields ?? {})) { add(4, u16(6), u16(str(n)), u16(blob([6, ...flat(SIG[s])]))); row.f++; }
    for (const [key, x] of Object.entries(d.methods ?? {})) {
      const [, n, ps] = /^([^(]+)\((.*)\)$/.exec(key), params = ps ? ps.split(',') : [], il = assemble(x.il), locals = x.locals ? 0x11000000 + add(17, u16(blob([7, x.locals.length, ...x.locals.flatMap(l => flat(SIG[l]))]))) : 0;
      code = pad4(code); const rva = base + code.length; code = Buffer.concat([code, u16(0x3013), u16(8), u32(il.length), u32(locals), il]);
      const first = T[8].length + 1; add(6, u32(rva), u16(0), u16(n === '.ctor' ? 0x1886 : x.static ? 0x96 : 0x86), u16(str(n)), u16(blob([x.static ? 0 : 0x20, params.length, ...flat(SIG[x.ret ?? 'void']), ...(x.args ?? []).flatMap(a => flat(SIG[a]))])), u16(first)); row.m++;
      params.forEach((p, i) => add(8, u16(0), u16(i + 1), u16(str(p.trim()))));
    }
  }
  const used = Object.keys(T).map(Number).filter(t => T[t].length); let valid = 0n; for (const t of used) valid |= 1n << BigInt(t);
  const v = Buffer.alloc(8); v.writeBigUInt64LE(valid);
  const streams = [['#~', Buffer.concat([u32(0), Buffer.from([2, 0, 0, 1]), v, Buffer.alloc(8), ...used.map(t => u32(T[t].length)), ...used.flatMap(t => T[t])])], ['#Strings', Buffer.concat(strings)], ['#US', Buffer.concat(us)], ['#GUID', Buffer.alloc(16, 7)], ['#Blob', Buffer.concat(blobs)]].map(([n, b]) => [pad4(Buffer.from(`${n}\0`)), pad4(b)]);
  let at = 32 + streams.reduce((s, [n]) => s + 8 + n.length, 0); const heads = []; for (const [n, b] of streams) { heads.push(u32(at), u32(b.length), n); at += b.length; }
  const metadata = Buffer.concat([u32(0x424a5342), u16(1), u16(1), u32(0), u32(12), Buffer.from('v4.0.30319\0\0'), u16(0), u16(streams.length), ...heads, ...streams.map(([, b]) => b)]);
  code = pad4(code); const md = base + code.length, section = Buffer.concat([code, metadata]);
  section.writeUInt32LE(72, 0); section.writeUInt16LE(2, 4); section.writeUInt16LE(5, 6); section.writeUInt32LE(md, 8); section.writeUInt32LE(metadata.length, 12); section.writeUInt32LE(1, 16);
  const raw = Math.ceil(section.length / 512) * 512, h = Buffer.alloc(512), opt = 0x58, sec = opt + 224;
  h.write('MZ'); h.writeUInt32LE(0x40, 0x3c); h.write('PE\0\0', 0x40, 'latin1'); h.writeUInt16LE(0x14c, 0x44); h.writeUInt16LE(1, 0x46); h.writeUInt16LE(224, 0x54); h.writeUInt16LE(0x2102, 0x56);
  h.writeUInt16LE(0x10b, opt); h.writeUInt32LE(0x400000, opt + 28); h.writeUInt32LE(0x2000, opt + 32); h.writeUInt32LE(0x200, opt + 36); h.writeUInt32LE(16, opt + 92); h.writeUInt32LE(base, opt + 208); h.writeUInt32LE(72, opt + 212);
  h.write('.text', sec, 'latin1'); h.writeUInt32LE(section.length, sec + 8); h.writeUInt32LE(base, sec + 12); h.writeUInt32LE(raw, sec + 16); h.writeUInt32LE(0x200, sec + 20); h.writeUInt32LE(0x60000020, sec + 36);
  return Buffer.concat([h, section, Buffer.alloc(raw - section.length)]);
}

/** A Unity-like game assembly: a component with fields, a loop, a text, and one method whose IL is damaged. */
export const gameAssembly = () => buildAssembly({
  name: 'Assembly-CSharp',
  types: {
    Player: {
      ns: 'Demo', base: 'UnityEngine.MonoBehaviour', fields: { hp: 'int', speed: 'float' },
      methods: {
        'Hit(damage)': { args: ['int'], il: ['ldarg.0', 'ldarg.0', 'ldfld Player.hp', 'ldarg.1', 'sub', 'stfld Player.hp', 'ldarg.0', 'ldfld Player.hp', 'ldc.i4.0', 'bgt.s alive', 'ldstr player died', 'call UnityEngine.Debug.Log(object):void', 'alive:', 'ret'] },
        'Sum(values)': { args: ['ints'], ret: 'int', static: true, locals: ['int', 'int'], il: ['ldc.i4.0', 'stloc.0', 'ldc.i4.0', 'stloc.1', 'br.s test', 'body:', 'ldloc.0', 'ldarg.0', 'ldloc.1', 'ldelem.i4', 'ldc.i4.1', 'add', 'add', 'stloc.0', 'ldloc.1', 'ldc.i4.1', 'add', 'stloc.1', 'test:', 'ldloc.1', 'ldarg.0', 'ldlen', 'conv.i4', 'blt.s body', 'ldloc.0', 'ret'] },
        'Boost(on)': { args: ['bool'], ret: 'float', il: ['ldarg.0', 'ldfld Player.speed', 'ldarg.1', 'brtrue.s yes', 'ldc.r4 1', 'br.s end', 'yes:', 'ldc.r4 1.5', 'end:', 'mul', 'ret'] },
        '.ctor()': { il: ['ldarg.0', 'ldc.i4.s 100', 'stfld Player.hp', 'ldarg.0', 'call instance UnityEngine.MonoBehaviour..ctor():void', 'ret'] },
      },
    },
    Broken: { ns: 'Demo', methods: { 'Run()': { il: ['ldarg.0', 'bad', 'ret'] }, '.ctor()': { il: ['ldarg.0', 'call instance System.Object..ctor():void', 'ret'] } } },
  },
});
