// Java .class files → the class model that dex.mjs also produces, so one decompiler (java.mjs) serves both.
//
// ClassDef: { name, sup, ifs[], flags, sig, fields[], methods[], inner[], outer, annotations[], source, deprecated }
//   name and sup are internal names (a/b/C$D); types are descriptors (I, Ljava/lang/String;, [J).
// Member: { name, desc, flags, sig, value?, throws[], annotations[], code() → decoded body or null }
import { RPError } from './util.mjs';

/** Modified UTF-8: NUL as C0 80 and supplementary characters as two surrogates of three bytes each. */
export function mutf8(buf, off, len) {
  let plain = true;
  for (let i = off; i < off + len; i++) if (buf[i] >= 0x80) { plain = false; break; }
  if (plain) return buf.latin1Slice(off, off + len);
  let s = '';
  for (let i = off, end = off + len; i < end;) {
    const c = buf[i++];
    if (c < 0x80) s += String.fromCharCode(c);
    else if ((c & 0xe0) === 0xc0) s += String.fromCharCode(((c & 0x1f) << 6) | (buf[i++] & 0x3f));
    else { s += String.fromCharCode(((c & 0x0f) << 12) | ((buf[i] & 0x3f) << 6) | (buf[i + 1] & 0x3f)); i += 2; }
  }
  return s;
}

/** (ILjava/lang/String;[J)V → { params: ['I', …], ret: 'V' } */
const descCache = new Map();
export function parseDesc(desc) {
  let r = descCache.get(desc);
  if (r) return r;
  const params = [];
  let i = 1;
  if (desc[0] !== '(') throw new RPError('BAD_FORMAT', `"${String(desc).slice(0, 80)}" is not a method descriptor; the file is damaged.`);
  while (desc[i] !== ')') {
    const from = i;
    while (desc[i] === '[') i++;
    if (desc[i] === 'L') { const e = desc.indexOf(';', i); if (e < 0) throw new RPError('BAD_FORMAT', 'A method descriptor is cut off; the file is damaged.'); i = e + 1; } else if (i++ >= desc.length) throw new RPError('BAD_FORMAT', 'A method descriptor is cut off; the file is damaged.');
    params.push(desc.slice(from, i));
  }
  r = { params, ret: desc.slice(i + 1) };
  if (descCache.size > 200000) descCache.clear();
  descCache.set(desc, r);
  return r;
}

export const isClassFile = buf => buf.length > 10 && buf.readUInt32BE(0) === 0xcafebabe && buf.readUInt16BE(6) >= 45;

export function parseClass(buf) {
  if (!isClassFile(buf)) throw new RPError('BAD_FORMAT', 'This is not a Java class file.');
  const n = buf.readUInt16BE(8), tags = new Uint8Array(n), offs = new Int32Array(n), cache = new Array(n);
  let p = 10;
  for (let i = 1; i < n; i++) {
    const tag = tags[i] = buf[p++]; offs[i] = p;
    switch (tag) {
      case 1: p += 2 + buf.readUInt16BE(p); break;
      case 3: case 4: case 9: case 10: case 11: case 12: case 17: case 18: p += 4; break;
      case 5: case 6: p += 8; i++; break;
      case 7: case 8: case 16: case 19: case 20: p += 2; break;
      case 15: p += 3; break;
      default: throw new RPError('BAD_FORMAT', `Unknown constant ${tag} in the constant pool; the class file is damaged.`);
    }
  }
  const u2 = o => buf.readUInt16BE(o);
  const utf = i => { if (!i) return null; if (tags[i] !== 1) throw new RangeError(`constant ${i} is not text`); return cache[i] ??= mutf8(buf, offs[i] + 2, u2(offs[i])); };
  const cls = i => (i ? utf(u2(offs[i])) : null);
  const nat = i => ({ name: utf(u2(offs[i])), desc: utf(u2(offs[i] + 2)) });
  const ref = i => cache[i] ??= { own: cls(u2(offs[i])), ...nat(u2(offs[i] + 2)), itf: tags[i] === 11 };
  const handle = i => ({ kind: buf[offs[i]], ...ref(u2(offs[i] + 1)) });
  const boots = [];
  /** A loadable constant as { t, v }; t is a descriptor, 'class', 'mtype' or 'handle'. */
  const constant = i => {
    const o = offs[i];
    switch (tags[i]) {
      case 3: return { t: 'I', v: buf.readInt32BE(o) };
      case 4: return { t: 'F', v: buf.readFloatBE(o), bits: buf.readUInt32BE(o) };
      case 5: return { t: 'J', v: buf.readBigInt64BE(o) };
      case 6: return { t: 'D', v: buf.readDoubleBE(o) };
      case 7: { const c = cls(i); return { t: 'class', v: c[0] === '[' ? c : `L${c};` }; }
      case 8: return { t: 'Ljava/lang/String;', v: utf(u2(o)) };
      case 15: return { t: 'handle', v: handle(i) };
      case 16: return { t: 'mtype', v: utf(u2(o)) };
      case 17: return { t: 'dynamic', v: { boot: boots[u2(o)], ...nat(u2(o + 2)) } };
      default: throw new RangeError(`constant ${i} cannot be loaded`);
    }
  };
  const indy = i => ({ boot: boots[u2(offs[i])], ...nat(u2(offs[i] + 2)) });
  const attrs = (at, fn) => { let q = at + 2; for (let k = u2(at); k--;) { const len = buf.readUInt32BE(q + 2); if (q + 6 + len > buf.length) throw new RangeError('an attribute runs past the end of the file'); fn(utf(u2(q)), q + 6, len); q += 6 + len; } return q; };
  const element = o => {
    const tag = String.fromCharCode(buf[o]), i = u2(o + 1);
    if (tag === 's') return [{ t: 's', v: utf(i) }, o + 3];
    if (tag === 'e') return [{ t: 'e', own: utf(i), v: utf(u2(o + 3)) }, o + 5];
    if (tag === 'c') return [{ t: 'c', v: utf(i) }, o + 3];
    if (tag === '@') { const [a, e] = annotation(o + 1); return [{ t: '@', v: a }, e]; }
    if (tag === '[') { const list = []; let q = o + 3; for (let k = i; k--;) { const [v, e] = element(q); list.push(v); q = e; } return [{ t: '[', v: list }, q]; }
    return [{ t: tag, v: constant(i).v }, o + 3];
  };
  const annotation = o => { const values = []; let q = o + 4; for (let k = u2(o + 2); k--;) { const [v, e] = element(q + 2); values.push([utf(u2(q)), v]); q = e; } return [{ type: utf(u2(o)), values }, q]; };
  const annotations = (o, visible) => { const out = []; let q = o + 2; for (let k = u2(o); k--;) { const [a, e] = annotation(q); a.visible = visible; out.push(a); q = e; } return out; };
  const common = (into, name, o) => {
    if (name === 'Signature') into.sig = utf(u2(o));
    else if (name === 'RuntimeVisibleAnnotations' || name === 'RuntimeInvisibleAnnotations') into.annotations.push(...annotations(o, name[7] === 'V'));
    else if (name === 'Deprecated') into.deprecated = true;
    else if (name === 'Synthetic') into.flags |= 0x1000;
  };

  const c = { format: 'class', version: u2(6), flags: u2(p), name: cls(u2(p + 2)), sup: cls(u2(p + 4)), ifs: [], sig: null, fields: [], methods: [], inner: [], outer: null, annotations: [], source: null };
  if (typeof c.name !== 'string' || !c.name) throw new RPError('BAD_FORMAT', 'This class file has no name for its own class: it is damaged.');
  let q = p + 8;
  for (let k = u2(p + 6); k--; q += 2) c.ifs.push(cls(u2(q)));
  for (let k = u2(q), from = q += 2; k--; from = q) { // fields
    const f = { name: utf(u2(from + 2)), desc: utf(u2(from + 4)), flags: u2(from), sig: null, annotations: [] };
    q = attrs(from + 6, (name, o) => { if (name === 'ConstantValue') f.value = constant(u2(o)); else common(f, name, o); });
    c.fields.push(f);
  }
  for (let k = u2(q), from = q += 2; k--; from = q) { // methods
    const m = { name: utf(u2(from + 2)), desc: utf(u2(from + 4)), flags: u2(from), sig: null, throws: [], annotations: [], paramAnnotations: null, paramNames: null, codeAt: 0 };
    q = attrs(from + 6, (name, o) => {
      if (name === 'Code') m.codeAt = o;
      else if (name === 'Exceptions') for (let j = 0; j < u2(o); j++) m.throws.push(cls(u2(o + 2 + 2 * j)));
      else if (name === 'MethodParameters') { m.paramNames = []; m.paramFlags = []; for (let j = 0; j < buf[o]; j++) { m.paramNames.push(utf(u2(o + 1 + 4 * j))); m.paramFlags.push(u2(o + 3 + 4 * j)); } } else if (name === 'RuntimeVisibleParameterAnnotations') { m.paramAnnotations = []; let z = o + 1; for (let j = 0; j < buf[o]; j++) { const list = []; let e = z + 2; for (let i = u2(z); i--;) { const [a, end] = annotation(e); list.push(a); e = end; } m.paramAnnotations.push(list); z = e; } } else if (name === 'AnnotationDefault') m.dflt = element(o)[0];
      else common(m, name, o);
    });
    c.methods.push(m);
  }
  attrs(q, (name, o) => {
    if (name === 'SourceFile') c.source = utf(u2(o));
    else if (name === 'InnerClasses') for (let j = 0; j < u2(o); j++) { const e = o + 2 + 8 * j; c.inner.push({ name: cls(u2(e)), outer: cls(u2(e + 2)), simple: utf(u2(e + 4)), flags: u2(e + 6) }); } else if (name === 'EnclosingMethod') c.enclosing = { own: cls(u2(o)), ...(u2(o + 2) ? nat(u2(o + 2)) : {}) };
    else if (name === 'BootstrapMethods') { let z = o + 2; for (let j = u2(o); j--;) { const b = { at: z, get method() { return handle(u2(this.at)); }, get args() { const list = []; for (let i = 0; i < u2(this.at + 2); i++) list.push(constant(u2(this.at + 4 + 2 * i))); return list; } }; boots.push(b); z += 4 + 2 * u2(z + 2); } } else if (name === 'Record') { c.record = []; let z = o + 2; for (let j = u2(o); j--;) { const r = { name: utf(u2(z)), desc: utf(u2(z + 2)), sig: null, annotations: [], flags: 0 }; z = attrs(z + 4, (an, ao) => common(r, an, ao)); c.record.push(r); } } else if (name === 'PermittedSubclasses') { c.permitted = []; for (let j = 0; j < u2(o); j++) c.permitted.push(cls(u2(o + 2 + 2 * j))); } else common(c, name, o);
  });
  for (const m of c.methods) m.code = () => (m.codeAt ? code(m.codeAt) : null);

  function code(o) {
    const len = buf.readUInt32BE(o + 4), from = o + 8, eh = [];
    let z = from + len + 2;
    for (let j = u2(from + len); j--; z += 8) eh.push({ from: u2(z), to: u2(z + 2), at: u2(z + 4), type: u2(z + 6) ? cls(u2(z + 6)) : null });
    const vars = [], generic = [], lines = [];
    attrs(z, (name, a) => {
      const list = name === 'LocalVariableTable' ? vars : name === 'LocalVariableTypeTable' ? generic : null;
      if (list) for (let j = 0; j < u2(a); j++) { const e = a + 2 + 10 * j; list.push({ from: u2(e), to: u2(e) + u2(e + 2), name: utf(u2(e + 4)), desc: utf(u2(e + 6)), slot: u2(e + 8) }); }
      else if (name === 'LineNumberTable') for (let j = 0; j < u2(a); j++) lines.push([u2(a + 2 + 4 * j), u2(a + 4 + 4 * j)]);
    });
    for (const g of generic) { const v = vars.find(x => x.slot === g.slot && x.from === g.from); if (v) v.sig = g.desc; }
    return { kind: 'jvm', registers: u2(o + 2), insns: decode(from, len), eh, vars, lines };
  }

  /** Bytecode → [{ at, end, op, … }]. Wide forms are folded into the plain ones. */
  function decode(from, len) {
    const out = [], end = from + len;
    const at = i => i - from;
    for (let i = from; i < end;) {
      const s = i, op = buf[i++], x = { at: at(s), end: 0, op: OPS[op], a: null };
      if (!x.op) throw new RangeError(`unknown opcode 0x${op.toString(16)}`);
      switch (KIND[op]) {
        case 0: break;
        case 1: x.a = buf.readInt8(i++); break; // bipush
        case 2: x.a = buf.readInt16BE(i); i += 2; break; // sipush
        case 3: x.a = constant(buf[i++]); break; // ldc
        case 4: x.a = constant(u2(i)); i += 2; break;
        case 5: x.a = buf[i++]; break; // local
        case 6: x.a = buf[i]; x.b = buf.readInt8(i + 1); i += 2; break; // iinc
        case 7: x.a = at(s) + buf.readInt16BE(i); i += 2; break; // branch
        case 8: x.a = at(s) + buf.readInt32BE(i); i += 4; break;
        case 9: x.a = ref(u2(i)); i += 2; break;
        case 10: x.a = ref(u2(i)); i += 4; break; // invokeinterface
        case 11: x.a = indy(u2(i)); i += 4; break;
        case 12: { const c0 = cls(u2(i)); x.a = c0[0] === '[' ? c0 : `L${c0};`; i += 2; break; }
        case 13: x.a = 'ZCFDBSIJ'[buf[i++] - 4]; break; // newarray
        case 14: x.a = cls(u2(i)); x.b = buf[i + 2]; i += 3; break; // multianewarray
        case 15: { // tableswitch
          i += (4 - (at(i) % 4)) % 4; const lo = buf.readInt32BE(i + 4), hi = buf.readInt32BE(i + 8);
          if (hi < lo || hi - lo > 70000) throw new RangeError('a switch table is damaged');
          x.def = at(s) + buf.readInt32BE(i); x.cases = []; for (let k = 0; k <= hi - lo; k++) x.cases.push([lo + k, at(s) + buf.readInt32BE(i + 12 + 4 * k)]);
          i += 12 + 4 * (hi - lo + 1); break;
        }
        case 16: { // lookupswitch
          i += (4 - (at(i) % 4)) % 4; const k0 = buf.readInt32BE(i + 4);
          if (k0 < 0 || k0 > 70000) throw new RangeError('a switch table is damaged');
          x.def = at(s) + buf.readInt32BE(i); x.cases = []; for (let k = 0; k < k0; k++) x.cases.push([buf.readInt32BE(i + 8 + 8 * k), at(s) + buf.readInt32BE(i + 12 + 8 * k)]);
          i += 8 + 8 * k0; break;
        }
        case 17: { const w = buf[i]; x.op = OPS[w]; x.a = u2(i + 1); i += 3; if (w === 132) { x.b = buf.readInt16BE(i); i += 2; } break; }
        default: break;
      }
      // xload_0 … xstore_3 and the constants are the general form with a fixed operand.
      const short = /^([ilfda](?:load|store))_(\d)$/.exec(x.op);
      if (short) { x.op = short[1]; x.a = +short[2]; }
      x.end = at(i); out.push(x);
    }
    return out;
  }
  return c;
}

const OPS = (`nop aconst_null iconst_m1 iconst_0 iconst_1 iconst_2 iconst_3 iconst_4 iconst_5 lconst_0 lconst_1 fconst_0 fconst_1 fconst_2 dconst_0 dconst_1 bipush sipush ldc ldc ldc `
  + `iload lload fload dload aload ${['i', 'l', 'f', 'd', 'a'].flatMap(t => [0, 1, 2, 3].map(n => `${t}load_${n}`)).join(' ')} iaload laload faload daload aaload baload caload saload `
  + `istore lstore fstore dstore astore ${['i', 'l', 'f', 'd', 'a'].flatMap(t => [0, 1, 2, 3].map(n => `${t}store_${n}`)).join(' ')} iastore lastore fastore dastore aastore bastore castore sastore `
  + 'pop pop2 dup dup_x1 dup_x2 dup2 dup2_x1 dup2_x2 swap '
  + 'iadd ladd fadd dadd isub lsub fsub dsub imul lmul fmul dmul idiv ldiv fdiv ddiv irem lrem frem drem ineg lneg fneg dneg ishl lshl ishr lshr iushr lushr iand land ior lor ixor lxor iinc '
  + 'i2l i2f i2d l2i l2f l2d f2i f2l f2d d2i d2l d2f i2b i2c i2s lcmp fcmpl fcmpg dcmpl dcmpg '
  + 'ifeq ifne iflt ifge ifgt ifle if_icmpeq if_icmpne if_icmplt if_icmpge if_icmpgt if_icmple if_acmpeq if_acmpne goto jsr ret tableswitch lookupswitch ireturn lreturn freturn dreturn areturn return '
  + 'getstatic putstatic getfield putfield invokevirtual invokespecial invokestatic invokeinterface invokedynamic new newarray anewarray arraylength athrow checkcast instanceof monitorenter monitorexit wide multianewarray ifnull ifnonnull goto jsr').split(' ');
const KIND = new Uint8Array(256);
{
  const set = (k, ...ops) => { for (const o of ops) KIND[o] = k; };
  set(1, 16); set(2, 17); set(3, 18); set(4, 19, 20); set(5, 21, 22, 23, 24, 25, 54, 55, 56, 57, 58, 169); set(6, 132);
  for (let o = 153; o <= 168; o++) KIND[o] = 7;
  set(7, 198, 199); set(8, 200, 201); for (let o = 178; o <= 184; o++) KIND[o] = 9;
  set(10, 185); set(11, 186); set(12, 187, 189, 192, 193); set(13, 188); set(14, 197); set(15, 170); set(16, 171); set(17, 196);
}
