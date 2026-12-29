// AArch64 instruction decoder. decodeA64(word, addr) → { addr, size: 4, mnem, ops, flow, target }.
// Integer, branch, load/store, floating point and the common vector instructions are named with the aliases a
// disassembler prints (mov, cmp, lsl, ubfx…). Everything else comes back as `.inst` with unsure: true.

const COND = ['eq', 'ne', 'cs', 'cc', 'mi', 'pl', 'vs', 'vc', 'hi', 'ls', 'ge', 'lt', 'gt', 'le', 'al', 'nv'];
const SHIFT = ['lsl', 'lsr', 'asr', 'ror'], EXT = ['uxtb', 'uxth', 'uxtw', 'uxtx', 'sxtb', 'sxth', 'sxtw', 'sxtx'];
const x = n => (n === 31 ? 'xzr' : `x${n}`), w = n => (n === 31 ? 'wzr' : `w${n}`), xs = n => (n === 31 ? 'sp' : `x${n}`), ws = n => (n === 31 ? 'wsp' : `w${n}`);
const R = (n, sf) => (sf ? x(n) : w(n)), RS = (n, sf) => (sf ? xs(n) : ws(n));
const sx = (v, bits) => (v << (32 - bits)) >> (32 - bits);
const hex = v => (v < 0 ? `-0x${(-v).toString(16)}` : `0x${v.toString(16)}`);
const SYSREG = { 0xde82: 'tpidr_el0', 0xde83: 'tpidrro_el0', 0xda20: 'fpcr', 0xda21: 'fpsr', 0xda10: 'nzcv', 0xda11: 'daif', 0xd801: 'ctr_el0', 0xd807: 'dczid_el0', 0xdf02: 'cntvct_el0', 0xdf00: 'cntfrq_el0', 0xc000: 'midr_el1' };

/** Bitmask immediate of and/orr/eor as BigInt, or null. */
function bitmask(n, immr, imms, sf) {
  const len = 31 - Math.clz32((n << 6) | (~imms & 0x3f));
  if (len < 1) return null;
  const size = 1 << len, levels = size - 1, s = imms & levels, r = immr & levels;
  if (s === levels) return null;
  let e = (1n << BigInt(s + 1)) - 1n;
  const m = (1n << BigInt(size)) - 1n;
  if (r) e = ((e >> BigInt(r)) | (e << BigInt(size - r))) & m;
  let v = 0n; for (let i = 0; i < 64; i += size) v |= e << BigInt(i);
  return sf ? v : v & 0xffffffffn;
}
const fpImm = b => { const s = b & 0x80 ? -1 : 1, e = ((b >> 4) & 7) ^ 4, m = (b & 15) + 16; return s * m * 2 ** (e - 7); };
const VT = { 0: ['8b', '16b'], 1: ['4h', '8h'], 2: ['2s', '4s'], 3: ['1d', '2d'] };
const vt = (size, q) => VT[size][q];

export function decodeA64(i, addr) {
  i >>>= 0;
  const out = (mnem, ops = [], more = {}) => ({ addr, size: 4, mnem, ops, flow: null, target: null, ...more });
  const reg = r => ({ k: 'reg', r }), imm = v => ({ k: 'imm', v }), raw = t => ({ k: 'raw', t }), rel = v => ({ k: 'rel', v });
  const unknown = () => out('.inst', [raw(`0x${i.toString(16).padStart(8, '0')}`)], { unsure: true });
  const f = (hi, lo) => (i >>> lo) & ((1 << (hi - lo + 1)) - 1), bit = n => (i >>> n) & 1;
  const sf = bit(31), rd = f(4, 0), rn = f(9, 5), rm = f(20, 16), op0 = f(28, 25);
  const mem = (base, more = {}) => ({ k: 'mem', base, index: null, disp: 0, ...more });

  // ---------------------------------------------------------------- data processing, immediate
  if ((op0 & 0b1110) === 0b1000) {
    const k = f(25, 23);
    if (k <= 1) { const lo = f(30, 29), hi = sx(f(23, 5), 19), v = hi * 4 + lo; if (sf) { const t = Math.floor(addr / 4096) * 4096 + v * 4096; return out('adrp', [reg(x(rd)), rel(t)], { page: t }); } return out('adr', [reg(x(rd)), rel(addr + v)], { ref: addr + v }); }
    if (k === 2) {
      const v = f(21, 10), sh = bit(22), op = bit(30), s = bit(29), iv = sh ? v * 4096 : v;
      if (s && rd === 31) return out(op ? 'cmp' : 'cmn', [reg(RS(rn, sf)), { ...imm(v), ...(sh ? { sh: 12 } : {}) }], { imm: iv });
      if (!op && !s && !v && !sh && (rd === 31 || rn === 31)) return out('mov', [reg(RS(rd, sf)), reg(RS(rn, sf))]);
      return out(`${op ? 'sub' : 'add'}${s ? 's' : ''}`, [reg(s ? R(rd, sf) : RS(rd, sf)), reg(RS(rn, sf)), { ...imm(v), ...(sh ? { sh: 12 } : {}) }], { imm: iv });
    }
    if (k === 3) return unknown();
    if (k === 4) {
      const opc = f(30, 29), v = bitmask(bit(22), f(21, 16), f(15, 10), sf);
      if (v === null || (!sf && bit(22))) return unknown();
      const val = v <= 9007199254740991n ? Number(v) : v;
      if (opc === 3 && rd === 31) return out('tst', [reg(R(rn, sf)), imm(val)]);
      if (opc === 1 && rn === 31) { const wide = v; const mv = movable(wide, sf); if (!mv) return out('mov', [reg(RS(rd, sf)), imm(signed(wide, sf))]); }
      return out(['and', 'orr', 'eor', 'ands'][opc], [reg(opc === 3 ? R(rd, sf) : RS(rd, sf)), reg(R(rn, sf)), imm(val)]);
    }
    if (k === 5) {
      const opc = f(30, 29), hw = f(22, 21), v = f(20, 5);
      if (opc === 1 || (!sf && hw > 1)) return unknown();
      if (opc === 2) { if (v || !hw) return out('mov', [reg(R(rd, sf)), imm(signed(BigInt(v) << BigInt(hw * 16), sf))], { wide: true }); return out('movz', [reg(R(rd, sf)), imm(v), raw(`lsl #${hw * 16}`)]); }
      if (opc === 0) { if ((v || !hw) && !(!sf && v === 0xffff)) { const n = ~(BigInt(v) << BigInt(hw * 16)); return out('mov', [reg(R(rd, sf)), imm(signed(BigInt.asUintN(sf ? 64 : 32, n), sf))]); } return out('movn', [reg(R(rd, sf)), imm(v), ...(hw ? [raw(`lsl #${hw * 16}`)] : [])]); }
      return out('movk', [reg(R(rd, sf)), imm(v), ...(hw ? [raw(`lsl #${hw * 16}`)] : [])], { hw });
    }
    if (k === 6) {
      const opc = f(30, 29), r = f(21, 16), s = f(15, 10), W = sf ? 64 : 32, a = [reg(R(rd, sf)), reg(R(rn, sf))];
      if (opc === 3 || bit(22) !== sf) return unknown();
      const p = opc === 0 ? 's' : 'u';
      if (opc !== 1) {
        if (opc === 0 && s === W - 1) return out('asr', [...a, imm(r)]);
        if (opc === 2 && s === W - 1) return out('lsr', [...a, imm(r)]);
        if (opc === 2 && s + 1 === r) return out('lsl', [...a, imm(W - r)]);
        if (r === 0 && (s === 7 || s === 15 || (s === 31 && opc === 0 && sf)) && !(opc === 2 && sf)) return out(`${p}xt${s === 7 ? 'b' : s === 15 ? 'h' : 'w'}`, [a[0], reg(w(rn))]);
        if (s < r) return out(`${p}bfiz`, [...a, imm(W - r), imm(s + 1)]);
        return out(`${p}bfx`, [...a, imm(r), imm(s - r + 1)]);
      }
      if (s < r) return rn === 31 ? out('bfc', [a[0], imm(W - r), imm(s + 1)]) : out('bfi', [...a, imm(W - r), imm(s + 1)]);
      return out('bfxil', [...a, imm(r), imm(s - r + 1)]);
    }
    if (k === 7) { if (f(30, 29) || bit(21) || bit(22) !== sf) return unknown(); const s = f(15, 10); return rn === rm ? out('ror', [reg(R(rd, sf)), reg(R(rn, sf)), imm(s)]) : out('extr', [reg(R(rd, sf)), reg(R(rn, sf)), reg(R(rm, sf)), imm(s)]); }
    return unknown();
  }
  // ---------------------------------------------------------------- branches and system
  if ((op0 & 0b1110) === 0b1010) {
    const top = f(31, 26);
    if (top === 0b000101 || top === 0b100101) { const t = addr + sx(f(25, 0), 26) * 4; return out(sf ? 'bl' : 'b', [rel(t)], { flow: sf ? 'call' : 'jmp', target: t }); }
    if (f(30, 25) === 0b011010) { const t = addr + sx(f(23, 5), 19) * 4; return out(bit(24) ? 'cbnz' : 'cbz', [reg(R(rd, sf)), rel(t)], { flow: 'jcc', target: t }); }
    if (f(30, 25) === 0b011011) { const t = addr + sx(f(18, 5), 14) * 4, b = (sf << 5) | f(23, 19); return out(bit(24) ? 'tbnz' : 'tbz', [reg(R(rd, sf)), imm(b), rel(t)], { flow: 'jcc', target: t }); }
    if (f(31, 24) === 0x54) { const t = addr + sx(f(23, 5), 19) * 4; return out(`${bit(4) ? 'bc' : 'b'}.${COND[f(3, 0)]}`, [rel(t)], { flow: 'jcc', target: t }); }
    if (f(31, 25) === 0x6b) {
      const opc = f(24, 21), a = f(15, 10), pac = f(11, 10);
      if (rm !== 31) return unknown();
      const base = ['br', 'blr', 'ret', null, 'eret', 'drps'][opc & 7];
      if (!base) return unknown();
      if (a === 0) { if (opc === 2) return out('ret', rn === 30 ? [] : [reg(x(rn))], { flow: 'ret' }); if (opc > 2) return out(base, [], { flow: 'ret' }); return out(base, [reg(x(rn))], { flow: opc ? 'call' : 'jmp', indirect: true }); }
      if (a >> 1 === 1) { const l = pac & 1 ? 'b' : 'a'; if (opc === 2) return out(`reta${l}`, [], { flow: 'ret' }); if (opc === 4) return out(`ereta${l}`, [], { flow: 'ret' }); if (opc & 8) return out(`${base}a${l}`, [reg(x(rn)), reg(xs(rd))], { flow: opc & 1 ? 'call' : 'jmp', indirect: true }); return out(`${base}a${l}z`, [reg(x(rn))], { flow: opc & 1 ? 'call' : 'jmp', indirect: true }); }
      return unknown();
    }
    if (f(31, 24) === 0xd4) { const o = f(23, 21), l = f(4, 0), v = f(20, 5); const n = { '0:1': 'svc', '0:2': 'hvc', '0:3': 'smc', '1:0': 'brk', '2:0': 'hlt' }[`${o}:${l}`]; return n ? out(n, [imm(v)], n === 'brk' ? { flow: 'stop' } : {}) : l === 0 && o === 0 ? out('udf', [imm(v)], { flow: 'stop' }) : unknown(); }
    if (f(31, 22) === 0x354) {
      const L = bit(21), o0 = f(20, 19), o1 = f(18, 16), crn = f(15, 12), crm = f(11, 8), o2 = f(7, 5);
      if (!L && o0 === 0 && o1 === 3 && crn === 2 && rd === 31) { const h = (crm << 3) | o2, n = ['nop', 'yield', 'wfe', 'wfi', 'sev', 'sevl', 'dgh', 'xpaclri'][h] ?? { 8: 'pacia1716', 10: 'pacib1716', 12: 'autia1716', 14: 'autib1716', 16: 'esb', 18: 'tsb csync', 20: 'csdb', 24: 'paciaz', 25: 'paciasp', 26: 'pacibz', 27: 'pacibsp', 28: 'autiaz', 29: 'autiasp', 30: 'autibz', 31: 'autibsp', 32: 'bti', 34: 'bti c', 36: 'bti j', 38: 'bti jc' }[h]; return n ? out(n) : out('hint', [imm(h)]); }
      if (!L && o0 === 0 && o1 === 3 && crn === 3 && rd === 31) { const B = { 1: 'oshld', 2: 'oshst', 3: 'osh', 5: 'nshld', 6: 'nshst', 7: 'nsh', 9: 'ishld', 10: 'ishst', 11: 'ish', 13: 'ld', 14: 'st', 15: 'sy' }; if (o2 === 2) return out('clrex', crm === 15 ? [] : [imm(crm)]); if (o2 === 4 && crm === 0) return out('ssbb'); if (o2 === 4 && crm === 4) return out('pssbb'); if (o2 === 4 || o2 === 5) return out(o2 === 4 ? 'dsb' : 'dmb', [B[crm] ? raw(B[crm]) : imm(crm)]); if (o2 === 6) return out('isb', crm === 15 ? [] : [imm(crm)]); if (o2 === 7) return out('sb'); return unknown(); }
      if (o0 >= 2) { const id = (o0 << 14) | (o1 << 11) | (crn << 7) | (crm << 3) | o2, n = SYSREG[id] ?? `s${o0}_${o1}_c${crn}_c${crm}_${o2}`; return L ? out('mrs', [reg(x(rd)), raw(n)]) : out('msr', [raw(n), reg(x(rd))]); }
      if (o0 === 1 && !L) { const n = { '3:7:4:1': 'dc zva', '3:7:10:1': 'dc cvac', '3:7:11:1': 'dc cvau', '3:7:14:1': 'dc civac', '3:7:5:1': 'ic ivau' }[`${o1}:${crn}:${crm}:${o2}`]; return n ? out(n.split(' ')[0], [raw(n.split(' ')[1]), reg(x(rd))]) : out('sys', [imm(o1), raw(`C${crn}`), raw(`C${crm}`), imm(o2), ...(rd === 31 ? [] : [reg(x(rd))])]); }
    }
    return unknown();
  }
  // ---------------------------------------------------------------- loads and stores
  if ((op0 & 0b0101) === 0b0100) {
    const size = f(31, 30), V = bit(26), g = f(29, 27);
    const fp = s => `${['b', 'h', 's', 'd', 'q'][s]}${rd}`;
    if (g === 0b011 && !bit(24)) { // literal
      const t = addr + sx(f(23, 5), 19) * 4;
      if (V) return size === 3 ? unknown() : out('ldr', [reg(`${['s', 'd', 'q'][size]}${rd}`), rel(t)], { ref: t });
      return size === 3 ? out('prfm', [raw(prfop(rd)), rel(t)]) : out(size === 2 ? 'ldrsw' : 'ldr', [reg(size === 0 ? w(rd) : x(rd)), rel(t)], { ref: t });
    }
    if ((g & 0b111) === 0b101) { // pairs
      const mode = f(24, 23), L = bit(22), t2 = f(14, 10); let sc, a, b, n = L ? 'ldp' : 'stp';
      if (V) { if (size === 3) return unknown(); sc = 4 << size; const c = ['s', 'd', 'q'][size]; a = `${c}${rd}`; b = `${c}${t2}`; } else { if (size === 3 || (size === 1 && !L && mode === 0)) return unknown(); sc = size === 2 ? 8 : 4; if (size === 1) { if (!L) return unknown(); n = 'ldpsw'; } a = size === 0 ? w(rd) : x(rd); b = size === 0 ? w(t2) : x(t2); }
      if (mode === 0) n = n.replace('p', 'np');
      const d = sx(f(21, 15), 7) * sc;
      return out(n, [reg(a), reg(b), mem(xs(rn), { disp: d, ...(mode === 1 ? { post: true } : mode === 3 ? { pre: true } : {}) })], { access: sc * 2, load: !!L });
    }
    if ((g & 0b111) === 0b111) {
      const opc = f(23, 22); let n, t, bytes, load;
      if (f(11, 10) === 0 && !V && bit(21) && !bit(24)) { // atomics
        const A = bit(23), Rl = bit(22), o3 = bit(15), o = f(14, 12), suf = ['b', 'h', '', ''][size], rr = r => (size === 3 ? x(r) : w(r)), al = `${A ? 'a' : ''}${Rl ? 'l' : ''}`;
        if (o3) { if (o === 0) return out(`swp${al}${suf}`, [reg(rr(rm)), reg(rr(rd)), mem(xs(rn))]); if (o === 4 && A && !Rl && rm === 31) return out(`ldapr${suf}`, [reg(rr(rd)), mem(xs(rn))]); return unknown(); }
        const nm = ['add', 'clr', 'eor', 'set', 'smax', 'smin', 'umax', 'umin'][o];
        if (rd === 31 && !A) return out(`st${nm}${Rl ? 'l' : ''}${suf}`, [reg(rr(rm)), mem(xs(rn))]);
        return out(`ld${nm}${al}${suf}`, [reg(rr(rm)), reg(rr(rd)), mem(xs(rn))]);
      }
      if (V) { const s = opc & 2 ? 4 : size; if (opc & 2 && size) return unknown(); bytes = 1 << s; n = opc & 1 ? 'ldr' : 'str'; load = !!(opc & 1); t = fp(s); } else {
        bytes = 1 << size; load = opc !== 0;
        const suf = ['b', 'h', '', ''][size];
        if (size === 3) { if (opc === 2) { n = 'prfm'; } else if (opc === 3) return unknown(); else { n = opc ? 'ldr' : 'str'; t = x(rd); } } else if (opc < 2) { n = (opc ? 'ldr' : 'str') + suf; t = w(rd); } else { if (size === 2 && opc === 3) return unknown(); n = `ldrs${suf || 'w'}`; t = opc === 2 ? x(rd) : w(rd); }
      }
      const T = n === 'prfm' ? raw(prfop(rd)) : reg(t);
      if (bit(24)) return out(n, [T, mem(xs(rn), { disp: f(21, 10) * bytes })], { access: bytes, load });
      if (!bit(21)) {
        const d = sx(f(20, 12), 9), m = f(11, 10);
        if (m === 0) return out(n === 'prfm' ? 'prfum' : n.replace(/^(ld|st)r/, '$1ur'), [T, mem(xs(rn), { disp: d })], { access: bytes, load });
        if (m === 2) return V || n === 'prfm' ? unknown() : out(n.replace(/^(ld|st)r/, '$1tr'), [T, mem(xs(rn), { disp: d })], { access: bytes, load });
        if (n === 'prfm') return unknown();
        return out(n, [T, mem(xs(rn), { disp: d, ...(m === 1 ? { post: true } : { pre: true }) })], { access: bytes, load });
      }
      if (f(11, 10) === 2) { const o = f(15, 13), S = bit(12); if (!(o & 2)) return unknown(); const sh = V && f(23, 22) & 2 ? 4 : size; return out(n, [T, mem(xs(rn), { index: o & 1 ? x(rm) : w(rm), ext: o === 3 ? 'lsl' : EXT[o], amount: S ? sh : null })], { access: bytes, load }); }
      return unknown();
    }
    if (g === 0b001 && !V) {
      if (bit(24)) return unknown();
      const o2 = bit(23), L = bit(22), o1 = bit(21), o0 = bit(15), t2 = f(14, 10), rr = r => (size === 3 ? x(r) : w(r)), suf = ['b', 'h', '', ''][size];
      if (!o2) {
        if (!o1) return L ? out(`ld${o0 ? 'a' : ''}xr${suf}`, [reg(rr(rd)), mem(xs(rn))]) : out(`st${o0 ? 'l' : ''}xr${suf}`, [reg(w(rm)), reg(rr(rd)), mem(xs(rn))]);
        if (size >= 2) return L ? out(`ld${o0 ? 'a' : ''}xp`, [reg(rr(rd)), reg(rr(t2)), mem(xs(rn))]) : out(`st${o0 ? 'l' : ''}xp`, [reg(w(rm)), reg(rr(rd)), reg(rr(t2)), mem(xs(rn))]);
        const p = r => (size === 1 ? x(r) : w(r)); return t2 === 31 ? out(`casp${L ? 'a' : ''}${o0 ? 'l' : ''}`, [reg(p(rm)), reg(p(rm + 1)), reg(p(rd)), reg(p(rd + 1)), mem(xs(rn))]) : unknown();
      }
      if (o1) return t2 === 31 ? out(`cas${L ? 'a' : ''}${o0 ? 'l' : ''}${suf}`, [reg(rr(rm)), reg(rr(rd)), mem(xs(rn))]) : unknown();
      return out(L ? (o0 ? `ldar${suf}` : `ldlar${suf}`) : o0 ? `stlr${suf}` : `stllr${suf}`, [reg(rr(rd)), mem(xs(rn))]);
    }
    if (g === 0b001 && V && !bit(31)) { // ld1..ld4, st1..st4
      const q = bit(30), L = bit(22), post = bit(23), sz = f(11, 10);
      if (!bit(24)) {
        const o = f(15, 12), cfg = { 0: [4, 4], 2: [4, 1], 4: [3, 3], 6: [3, 1], 7: [1, 1], 8: [2, 2], 10: [2, 1] }[o]; if (!cfg || bit(21)) return unknown();
        const [regs, el] = cfg, list = `{${span(rd, regs, vt(sz, q))}}`, bytes = regs * (q ? 16 : 8);
        return out(`${L ? 'ld' : 'st'}${el}`, [raw(list), mem(xs(rn), post ? (rm === 31 ? { disp: bytes, post: true } : { postReg: x(rm) }) : {})], { access: bytes, load: !!L });
      }
      const Rb = bit(21), oo = f(15, 13), S = bit(12), el = ((oo & 1) << 1 | Rb) + 1, sc = oo >> 1;
      if (sc === 3) { if (!L || S) return unknown(); return out(`ld${el}r`, [raw(`{${span(rd, el, vt(sz, q))}}`), mem(xs(rn), post ? (rm === 31 ? { disp: el << sz, post: true } : { postReg: x(rm) }) : {})], { access: el << sz, load: true }); }
      let ix, T; if (sc === 0) { ix = (q << 3) | (S << 2) | sz; T = 'b'; } else if (sc === 1) { if (sz & 1) return unknown(); ix = (q << 2) | (S << 1) | (sz >> 1); T = 'h'; } else if (sz === 0) { ix = (q << 1) | S; T = 's'; } else if (sz === 1 && !S) { ix = q; T = 'd'; } else return unknown();
      const by = el * { b: 1, h: 2, s: 4, d: 8 }[T];
      return out(`${L ? 'ld' : 'st'}${el}`, [raw(`{${span(rd, el, T)}}[${ix}]`), mem(xs(rn), post ? (rm === 31 ? { disp: by, post: true } : { postReg: x(rm) }) : {})], { access: by, load: !!L });
    }
    return unknown();
  }
  // ---------------------------------------------------------------- data processing, register
  if ((op0 & 0b0111) === 0b0101) {
    const a = bit(28), k = f(24, 21), D = reg(R(rd, sf)), N = reg(R(rn, sf)), M = reg(R(rm, sf));
    if (!a) {
      const am = f(15, 10), sh = f(23, 22), op = f(30, 29), sfx = am || sh ? [raw(`${SHIFT[sh]} #${am}`)] : [];
      if (!sf && am > 31) return unknown();
      if (!bit(24)) { // logical, shifted register
        const n = ['and', 'bic', 'orr', 'orn', 'eor', 'eon', 'ands', 'bics'][(op << 1) | bit(21)];
        if (n === 'orr' && rn === 31 && !am && !sh) return out('mov', [D, M]);
        if (n === 'orn' && rn === 31) return out('mvn', [D, M, ...sfx]);
        if (n === 'ands' && rd === 31) return out('tst', [N, M, ...sfx]);
        return out(n, [D, N, M, ...sfx]);
      }
      const nm = ['add', 'adds', 'sub', 'subs'][op];
      if (!bit(21)) {
        if (sh === 3) return unknown();
        if (op & 1 && rd === 31) return out(op === 1 ? 'cmn' : 'cmp', [N, M, ...sfx]);
        if (op >= 2 && rn === 31) return out(op === 2 ? 'neg' : 'negs', [D, M, ...sfx]);
        return out(nm, [D, N, M, ...sfx]);
      }
      const o = f(15, 13), s3 = f(12, 10), mr = reg((o & 3) === 3 && sf ? x(rm) : w(rm));
      if (sh || s3 > 4) return unknown();
      const isLsl = o === (sf ? 3 : 2) && (rn === 31 || (!(op & 1) && rd === 31)), e = isLsl ? (s3 ? [raw(`lsl #${s3}`)] : []) : [raw(`${EXT[o]}${s3 ? ` #${s3}` : ''}`)];
      if (op & 1 && rd === 31) return out(op === 1 ? 'cmn' : 'cmp', [reg(RS(rn, sf)), mr, ...e]);
      return out(nm, [reg(op & 1 ? R(rd, sf) : RS(rd, sf)), reg(RS(rn, sf)), mr, ...e]);
    }
    if (k === 0 && f(15, 10) === 0) { const op = f(30, 29), n = ['adc', 'adcs', 'sbc', 'sbcs'][op]; if (op >= 2 && rn === 31) return out(op === 2 ? 'ngc' : 'ngcs', [D, M]); return out(n, [D, N, M]); }
    if (k === 2 && bit(29) && !bit(10) && !bit(4)) { const c = bit(11); return out(bit(30) ? 'ccmp' : 'ccmn', [N, c ? imm(rm) : M, imm(f(3, 0)), raw(COND[f(15, 12)])]); }
    if (k === 4 && !bit(29) && !bit(11)) {
      const c = f(15, 12), o = (bit(30) << 1) | bit(10), n = ['csel', 'csinc', 'csinv', 'csneg'][o], inv = COND[c ^ 1];
      if (o === 1 && rn === 31 && rm === 31 && c < 14) return out('cset', [D, raw(inv)]);
      if (o === 2 && rn === 31 && rm === 31 && c < 14) return out('csetm', [D, raw(inv)]);
      if (o && rn === rm && rn !== 31 && c < 14) return out(['', 'cinc', 'cinv', 'cneg'][o], [D, N, raw(inv)]);
      if (o === 3 && rn === rm && c < 14) return out('cneg', [D, N, raw(inv)]);
      return out(n, [D, N, M, raw(COND[c])]);
    }
    if (k === 6 && !bit(29)) {
      const o = f(15, 10);
      if (bit(30)) { if (rm === 0) { const n = sf ? ['rbit', 'rev16', 'rev32', 'rev', 'clz', 'cls', 'ctz', 'cnt', 'abs'][o] : ['rbit', 'rev16', 'rev', null, 'clz', 'cls', 'ctz', 'cnt', 'abs'][o]; return n ? out(n, [D, N]) : unknown(); } if (rm === 1 && sf) { const base = ['pacia', 'pacib', 'pacda', 'pacdb', 'autia', 'autib', 'autda', 'autdb']; if (o < 8) return out(base[o], [D, reg(xs(rn))]); if (o < 16 && rn === 31) return out(base[o - 8].replace(/(i|d)(a|b)$/, '$1z$2'), [D]); if (rn === 31 && o === 16) return out('xpaci', [D]); if (rn === 31 && o === 17) return out('xpacd', [D]); } return unknown(); }
      const n = { 2: 'udiv', 3: 'sdiv', 8: 'lsl', 9: 'lsr', 10: 'asr', 11: 'ror' }[o];
      if (n) return out(n, [D, N, M]);
      if (o >= 16 && o < 24) return out(`crc32${o & 4 ? 'c' : ''}${['b', 'h', 'w', 'x'][o & 3]}`, [reg(w(rd)), reg(w(rn)), reg((o & 3) === 3 ? x(rm) : w(rm))]);
      if (o === 12 && sf) return out('pacga', [D, N, reg(xs(rm))]);
      return unknown();
    }
    if (k >= 8 && f(30, 29) === 0) {
      const ra = f(14, 10), o0 = bit(15), o = f(23, 21);
      if (o === 0) return ra === 31 ? out(o0 ? 'mneg' : 'mul', [D, N, M]) : out(o0 ? 'msub' : 'madd', [D, N, M, reg(R(ra, sf))]);
      if (!sf) return unknown();
      const Wn = reg(w(rn)), Wm = reg(w(rm));
      if (o === 1 || o === 5) { const p = o === 1 ? 's' : 'u'; return ra === 31 ? out(`${p}m${o0 ? 'neg' : 'ul'}l`, [D, Wn, Wm]) : out(`${p}m${o0 ? 'sub' : 'add'}l`, [D, Wn, Wm, reg(x(ra))]); }
      if ((o === 2 || o === 6) && !o0) return out(o === 2 ? 'smulh' : 'umulh', [D, N, M]);
    }
    return unknown();
  }
  // ---------------------------------------------------------------- floating point and SIMD
  const T = f(23, 22), P = ['s', 'd', null, 'h'][T];
  if (f(30, 24) === 0b0011110 && bit(21)) {
    if (!P) { if (T === 2 && sf && f(20, 10) === 0b01110000000) return out('fmov', [reg(x(rd)), raw(`v${rn}.d[1]`)]); if (T === 2 && sf && f(20, 10) === 0b01111000000) return out('fmov', [raw(`v${rd}.d[1]`), reg(x(rn))]); return unknown(); }
    const fr = n => reg(`${P}${n}`), lo = f(11, 10);
    if (lo === 0 && !bit(12)) {
      if (f(15, 10) === 0) { // integer conversions
        const rmode = f(20, 19), op = f(18, 16), g = reg(R(rd, sf)), gn = reg(R(rn, sf));
        if (op === 2 && rmode === 0) return out('scvtf', [fr(rd), gn]); if (op === 3 && rmode === 0) return out('ucvtf', [fr(rd), gn]);
        if (op === 7 && rmode === 0) return out('fmov', [fr(rd), gn]); if (op === 6 && rmode === 0) return out('fmov', [g, fr(rn)]);
        if (op === 4 && rmode === 0) return out('fcvtas', [g, fr(rn)]); if (op === 5 && rmode === 0) return out('fcvtau', [g, fr(rn)]);
        if (op < 2) return out(`fcvt${['n', 'p', 'm', 'z'][rmode]}${op ? 'u' : 's'}`, [g, fr(rn)]);
        return unknown();
      }
      if (sf) return unknown();
      if (f(14, 10) === 0b10000) { // one source
        const o = f(20, 15), n = { 0: 'fmov', 1: 'fabs', 2: 'fneg', 3: 'fsqrt', 8: 'frintn', 9: 'frintp', 10: 'frintm', 11: 'frintz', 12: 'frinta', 14: 'frintx', 15: 'frinti', 16: 'frint32z', 17: 'frint32x', 18: 'frint64z', 19: 'frint64x' }[o];
        if (n) return out(n, [fr(rd), fr(rn)]);
        if (o >= 4 && o < 8) { const to = ['s', 'd', null, 'h'][o & 3]; return to && to !== P ? out('fcvt', [reg(`${to}${rd}`), fr(rn)]) : unknown(); }
        return unknown();
      }
      if (f(13, 10) === 0b1000 && !f(15, 14)) { const o = f(4, 0); return o & 7 ? unknown() : out(o & 16 ? 'fcmpe' : 'fcmp', [fr(rn), o & 8 ? raw('#0.0') : fr(rm)]); }
      return unknown();
    }
    if (sf) return unknown();
    if (f(12, 10) === 0b100 && rn === 0) return out('fmov', [fr(rd), { k: 'fimm', v: fpImm(f(20, 13)) }]);
    if (lo === 1) return out(bit(4) ? 'fccmpe' : 'fccmp', [fr(rn), fr(rm), imm(f(3, 0)), raw(COND[f(15, 12)])]);
    if (lo === 2) { const n = ['fmul', 'fdiv', 'fadd', 'fsub', 'fmax', 'fmin', 'fmaxnm', 'fminnm', 'fnmul'][f(15, 12)]; return n ? out(n, [fr(rd), fr(rn), fr(rm)]) : unknown(); }
    if (lo === 3) return out('fcsel', [fr(rd), fr(rn), fr(rm), raw(COND[f(15, 12)])]);
    return unknown();
  }
  if (f(30, 24) === 0b0011110 && !bit(21) && P) { const s = 64 - f(15, 10), rmode = f(20, 19), op = f(18, 16), g = R(rd, sf); if (op === 2 && !rmode) return out('scvtf', [reg(`${P}${rd}`), reg(R(rn, sf)), imm(s)]); if (op === 3 && !rmode) return out('ucvtf', [reg(`${P}${rd}`), reg(R(rn, sf)), imm(s)]); if (rmode === 3 && op < 2) return out(op ? 'fcvtzu' : 'fcvtzs', [reg(g), reg(`${P}${rn}`), imm(s)]); return unknown(); }
  if (f(31, 24) === 0b00011111 && P) { const n = [['fmadd', 'fmsub'], ['fnmadd', 'fnmsub']][bit(21)][bit(15)]; return out(n, [reg(`${P}${rd}`), reg(`${P}${rn}`), reg(`${P}${rm}`), reg(`${P}${f(14, 10)}`)]); }
  return simd() ?? unknown();

  function simd() {
    if (bit(31)) return null;
    const q = bit(30), U = bit(29), size = f(23, 22), sc = bit(28), v = (n, a) => reg(`v${n}.${a}`), A = vt(size, q), fa = size & 1 ? (q ? '2d' : null) : q ? '4s' : '2s', half = vt(size, q), wide = size < 3 ? vt(size + 1, 1) : null, s2 = q ? '2' : '', one = (n, z) => reg(`${['b', 'h', 's', 'd'][z]}${n}`), fs = n => reg(`${size & 1 ? 'd' : 's'}${n}`);
    if (f(28, 24) === 0b01110 || f(28, 24) === 0b11110) {
      if (sc && !q) return null;
      if (bit(21) && bit(10)) { // three same
        const o = f(15, 11);
        if (o === 3 && !sc) { const n = U ? ['eor', 'bsl', 'bit', 'bif'][size] : ['and', 'bic', 'orr', 'orn'][size], a = q ? '16b' : '8b'; return n === 'orr' && rn === rm ? out('mov', [v(rd, a), v(rn, a)]) : out(n, [v(rd, a), v(rn, a), v(rm, a)]); }
        if (o >= 24) { const n = { '024': 'fmaxnm', '025': 'fmla', '026': 'fadd', '027': 'fmulx', '028': 'fcmeq', '030': 'fmax', '031': 'frecps', '124': 'fmaxnmp', '126': 'faddp', '127': 'fmul', '128': 'fcmge', '129': 'facge', '130': 'fmaxp', '131': 'fdiv', '224': 'fminnm', '225': 'fmls', '226': 'fsub', '230': 'fmin', '231': 'frsqrts', '324': 'fminnmp', '326': 'fabd', '328': 'fcmgt', '329': 'facgt', '330': 'fminp' }[`${(size & 2 ? 2 : 0) + U}${o}`]; if (!n) return null; if (sc) return ['fmulx', 'fcmeq', 'frecps', 'fcmge', 'facge', 'frsqrts', 'fabd', 'fcmgt', 'facgt'].includes(n) ? out(n, [fs(rd), fs(rn), fs(rm)]) : null; return fa ? out(n, [v(rd, fa), v(rn, fa), v(rm, fa)]) : null; }
        const n = [['shadd', 'uhadd'], ['sqadd', 'uqadd'], ['srhadd', 'urhadd'], null, ['shsub', 'uhsub'], ['sqsub', 'uqsub'], ['cmgt', 'cmhi'], ['cmge', 'cmhs'], ['sshl', 'ushl'], ['sqshl', 'uqshl'], ['srshl', 'urshl'], ['sqrshl', 'uqrshl'], ['smax', 'umax'], ['smin', 'umin'], ['sabd', 'uabd'], ['saba', 'uaba'], ['add', 'sub'], ['cmtst', 'cmeq'], ['mla', 'mls'], ['mul', 'pmul'], ['smaxp', 'umaxp'], ['sminp', 'uminp'], ['sqdmulh', 'sqrdmulh'], ['addp', null]][o]?.[U];
        if (!n || (size === 3 && !q)) return null;
        if (sc) return size === 3 && ['cmgt', 'cmhi', 'cmge', 'cmhs', 'sshl', 'ushl', 'srshl', 'urshl', 'add', 'sub', 'cmtst', 'cmeq'].includes(n) ? out(n, [one(rd, 3), one(rn, 3), one(rm, 3)]) : null;
        if (size === 3 && ['shadd', 'uhadd', 'srhadd', 'urhadd', 'shsub', 'uhsub', 'smax', 'umax', 'smin', 'umin', 'sabd', 'uabd', 'saba', 'uaba', 'mla', 'mls', 'mul', 'pmul', 'smaxp', 'umaxp', 'sminp', 'uminp', 'sqdmulh', 'sqrdmulh'].includes(n)) return null;
        return out(n, [v(rd, A), v(rn, A), v(rm, A)]);
      }
      if (bit(21) && f(11, 10) === 0 && !sc) { // three different
        const o = f(15, 12), n = [['saddl', 'uaddl'], ['saddw', 'uaddw'], ['ssubl', 'usubl'], ['ssubw', 'usubw'], ['addhn', 'raddhn'], ['sabal', 'uabal'], ['subhn', 'rsubhn'], ['sabdl', 'uabdl'], ['smlal', 'umlal'], ['sqdmlal', null], ['smlsl', 'umlsl'], ['sqdmlsl', null], ['smull', 'umull'], ['sqdmull', null], ['pmull', null]][o]?.[U];
        if (!n || (size === 3 && n !== 'pmull')) return null;
        const w2 = size === 3 ? '1q' : wide;
        return o === 1 || o === 3 ? out(n + s2, [v(rd, w2), v(rn, w2), v(rm, half)]) : o === 4 || o === 6 ? out(n + s2, [v(rd, half), v(rn, w2), v(rm, w2)]) : out(n + s2, [v(rd, w2), v(rn, half), v(rm, half)]);
      }
      if (f(21, 17) === 0b10000 && f(11, 10) === 2) { // two register misc
        const o = f(16, 12);
        if (o === 5 && !U && size === 0 && !sc) return out('cnt', [v(rd, A), v(rn, A)]);
        if (o === 5 && U && !sc) { const a = q ? '16b' : '8b'; return size === 0 ? out('mvn', [v(rd, a), v(rn, a)]) : size === 1 ? out('rbit', [v(rd, a), v(rn, a)]) : null; }
        if (o === 0 && !U && !sc) return out('rev64', [v(rd, A), v(rn, A)]); if (o === 0 && U && !sc) return out('rev32', [v(rd, A), v(rn, A)]); if (o === 1 && !U && !sc) return out('rev16', [v(rd, A), v(rn, A)]);
        if (o >= 8 && o <= 11) { const n = [['cmgt', 'cmge'], ['cmeq', 'cmle'], ['cmlt', null], ['abs', 'neg']][o - 8][U]; if (!n) return null; const z = o === 11 ? [] : [imm(0)]; return sc ? (size === 3 ? out(n, [one(rd, 3), one(rn, 3), ...z]) : null) : out(n, [v(rd, A), v(rn, A), ...z]); }
        if (o === 18 && !sc) return size === 3 ? null : U ? out(`sqxtun${s2}`, [v(rd, half), v(rn, wide)]) : out(`xtn${s2}`, [v(rd, half), v(rn, wide)]); if (o === 20 && !sc) return size === 3 ? null : out(`${U ? 'uqxtn' : 'sqxtn'}${s2}`, [v(rd, half), v(rn, wide)]);
        if (o === 19 && U && !sc) return size === 3 ? null : out(`shll${s2}`, [v(rd, wide), v(rn, half), imm(8 << size)]);
        if ((o === 2 || o === 6) && !sc && size < 3) return out(`${U ? 'u' : 's'}ada${'dl'}p`.replace('adadlp', o === 2 ? 'addlp' : 'adalp'), [v(rd, vt(size + 1, q)), v(rn, A)]);
        if (o === 4 && !sc && size < 3) return out(U ? 'clz' : 'cls', [v(rd, A), v(rn, A)]);
        if (o === 22 && !sc && size < 2) return U ? (size === 1 ? out(`fcvtxn${s2}`, [v(rd, q ? '4s' : '2s'), v(rn, '2d')]) : null) : out(`fcvtn${s2}`, [v(rd, size ? (q ? '4s' : '2s') : q ? '8h' : '4h'), v(rn, size ? '2d' : '4s')]); if (o === 23 && !U && !sc && size < 2) return out(`fcvtl${s2}`, [v(rd, size ? '2d' : '4s'), v(rn, size ? (q ? '4s' : '2s') : q ? '8h' : '4h')]);
        const n = { '012': 'fcmgt', '013': 'fcmeq', '014': 'fcmlt', '015': 'fabs', '112': 'fcmge', '113': 'fcmle', '115': 'fneg', '029': 'scvtf', '129': 'ucvtf', '227': 'fcvtzs', '327': 'fcvtzu', '026': 'fcvtns', '126': 'fcvtnu', '027': 'fcvtms', '127': 'fcvtmu', '028': 'fcvtas', '128': 'fcvtau', '226': 'fcvtps', '326': 'fcvtpu', '229': 'frecpe', '329': 'frsqrte', '331': 'fsqrt', '024': 'frintn', '025': 'frintm', '124': 'frinta', '125': 'frintx', '224': 'frintp', '225': 'frintz', '325': 'frinti', '228': 'urecpe', '328': 'ursqrte' }[`${(size & 2 ? 2 : 0) + U}${o >= 12 && o <= 15 && size & 2 ? o : o}`] ?? (size & 2 ? { '012': 'fcmgt', '112': 'fcmge', '013': 'fcmeq', '113': 'fcmle', '014': 'fcmlt', '015': 'fabs', '115': 'fneg' }[`${U}${o}`.padStart(3, '0')] ?? { 12: U ? 'fcmge' : 'fcmgt', 13: U ? 'fcmle' : 'fcmeq', 14: U ? null : 'fcmlt', 15: U ? 'fneg' : 'fabs' }[o] : null);
        if (!n || (o >= 12 && o <= 15 && !(size & 2))) return null;
        const z = /^fcm/.test(n) ? [raw('#0.0')] : [];
        if (sc) return /^(fcm|scvtf|ucvtf|fcvt|frecpe|frsqrte)/.test(n) ? out(n, [fs(rd), fs(rn), ...z]) : null;
        return fa ? out(n, [v(rd, fa), v(rn, fa), ...z]) : null;
      }
      if (f(21, 17) === 0b11000 && f(11, 10) === 2) { // across lanes and scalar pairwise
        const o = f(16, 12);
        if (sc) { if (o === 27 && !U && size === 3) return out('addp', [one(rd, 3), v(rn, '2d')]); if (U && [12, 13, 15].includes(o)) { const n = o === 12 ? (size & 2 ? 'fminnmp' : 'fmaxnmp') : o === 13 ? 'faddp' : size & 2 ? 'fminp' : 'fmaxp'; return out(n, [fs(rd), v(rn, size & 1 ? '2d' : '2s')]); } return null; }
        if (U && (o === 12 || o === 15) && q && !(size & 1)) return out(`${size & 2 ? 'fmin' : 'fmax'}${o === 12 ? 'nm' : ''}v`, [reg(`s${rd}`), v(rn, '4s')]);
        const n = { 3: U ? 'uaddlv' : 'saddlv', 10: U ? 'umaxv' : 'smaxv', 26: U ? 'uminv' : 'sminv', 27: U ? null : 'addv' }[o]; if (!n || size === 3 || (size === 2 && !q)) return null; return out(n, [one(rd, o === 3 ? size + 1 : size), v(rn, A)]);
      }
      if (!bit(21) && !bit(15) && bit(10) && size === 0) { // copy
        const i5 = rm, i4 = f(14, 11), z = i5 & 1 ? 0 : i5 & 2 ? 1 : i5 & 4 ? 2 : i5 & 8 ? 3 : -1; if (z < 0) return null; const ts = 'bhsd'[z], ix = i5 >> (z + 1), g = n => reg(z === 3 ? x(n) : w(n));
        if (sc) return !U && i4 === 0 ? out('mov', [one(rd, z), raw(`v${rn}.${ts}[${ix}]`)]) : null;
        if (U) return q ? out('mov', [raw(`v${rd}.${ts}[${ix}]`), raw(`v${rn}.${ts}[${i4 >> z}]`)]) : null;
        if (i4 === 0) return z === 3 && !q ? null : out('dup', [v(rd, vt(z, q)), raw(`v${rn}.${ts}[${ix}]`)]); if (i4 === 1) return z === 3 && !q ? null : out('dup', [v(rd, vt(z, q)), g(rn)]); if (i4 === 3 && q) return out('mov', [raw(`v${rd}.${ts}[${ix}]`), g(rn)]);
        if (i4 === 7) return z === 3 && !q ? null : (z === 3 && q) || (z === 2 && !q) ? out('mov', [reg(q ? x(rd) : w(rd)), raw(`v${rn}.${ts}[${ix}]`)]) : z === 2 && q ? null : q ? null : out('umov', [reg(w(rd)), raw(`v${rn}.${ts}[${ix}]`)]); if (i4 === 5) return z === 3 || (z === 2 && !q) ? null : out('smov', [reg(R(rd, q)), raw(`v${rn}.${ts}[${ix}]`)]);
        return null;
      }
      if (!sc && !bit(21) && !bit(15) && f(11, 10) === 2 && !U) { const o = f(14, 12), n = [null, 'uzp1', 'trn1', 'zip1', null, 'uzp2', 'trn2', 'zip2'][o]; return n && !(size === 3 && !q) ? out(n, [v(rd, A), v(rn, A), v(rm, A)]) : null; }
      if (!sc && !bit(21) && !bit(15) && f(11, 10) === 0 && !U && size === 0) { const a = q ? '16b' : '8b'; return out(bit(12) ? 'tbx' : 'tbl', [v(rd, a), raw(`{${span(rn, f(14, 13) + 1, '16b')}}`), v(rm, a)]); }
      if (!sc && !bit(21) && !bit(15) && !bit(10) && U && size === 0) { const a = q ? '16b' : '8b'; return out('ext', [v(rd, a), v(rn, a), v(rm, a), imm(f(14, 11))]); }
      if (!sc && f(21, 17) === 0b10100 && f(11, 10) === 2 && q && !U && size === 0) { const n = { 4: 'aese', 5: 'aesd', 6: 'aesmc', 7: 'aesimc' }[f(16, 12)]; return n ? out(n, [v(rd, '16b'), v(rn, '16b')]) : null; }
      return null;
    }
    if ((f(28, 24) === 0b01111 || f(28, 24) === 0b11111) && !bit(10)) { // by element
      const o = f(15, 12), L = bit(21), M = bit(20), H = bit(11), key = `${U}${o}`, fl = { '01': 'fmla', '05': 'fmls', '09': 'fmul', '19': 'fmulx' }[key];
      if (fl) { if (!(size & 2)) return null; const d = size & 1, ix = d ? H : (H << 1) | L, e = raw(`v${rm}.${d ? 'd' : 's'}[${ix}]`); if (d && L) return null; return sc ? (q ? out(fl, [fs(rd), fs(rn), e]) : null) : fa ? out(fl, [v(rd, fa), v(rn, fa), e]) : null; }
      if (sc || size === 0 || size === 3) return null;
      const n = { '08': 'mul', '10': 'mla', '14': 'mls', '02': 'smlal', '12': 'umlal', '06': 'smlsl', '16': 'umlsl', '010': 'smull', '110': 'umull', '012': 'sqdmulh', '013': 'sqrdmulh', '011': 'sqdmull', '03': 'sqdmlal', '07': 'sqdmlsl' }[key]; if (!n) return null;
      const rmx = size === 1 ? f(19, 16) : rm, ix = size === 1 ? (H << 2) | (L << 1) | M : (H << 1) | L, e = raw(`v${rmx}.${'bhsd'[size]}[${ix}]`);
      return /l$/.test(n) && !/^(mul|sqdmulh)$/.test(n) && n !== 'mul' ? out(n + s2, [v(rd, wide), v(rn, half), e]) : out(n, [v(rd, A), v(rn, A), e]);
    }
    if ((f(28, 23) === 0b011110 || f(28, 23) === 0b111110) && bit(10)) {
      const immh = f(22, 19), o = f(15, 11), v7 = f(22, 16);
      if (!immh) { // modified immediate
        if (sc) return null;
        const cm = f(15, 12), ab = (f(18, 16) << 5) | f(9, 5), o2 = bit(11);
        if (o2) return null;
        if (cm === 14) { if (!U) return out('movi', [v(rd, q ? '16b' : '8b'), imm(ab)]); let m = 0n; for (let b = 0; b < 8; b++) if (ab & (1 << b)) m |= 0xffn << BigInt(b * 8); const val = m <= 9007199254740991n ? Number(m) : m; return q ? out('movi', [v(rd, '2d'), imm(val)]) : out('movi', [reg(`d${rd}`), imm(val)]); }
        if (cm === 15) return U ? (q ? out('fmov', [v(rd, '2d'), { k: 'fimm', v: fpImm(ab) }]) : null) : out('fmov', [v(rd, q ? '4s' : '2s'), { k: 'fimm', v: fpImm(ab) }]);
        if (cm >= 12) return out(U ? 'mvni' : 'movi', [v(rd, q ? '4s' : '2s'), imm(ab), raw(`msl #${cm & 1 ? 16 : 8}`)]);
        const h = cm >= 8, sh = h ? ((cm >> 1) & 1) * 8 : ((cm >> 1) & 3) * 8, a = h ? (q ? '8h' : '4h') : q ? '4s' : '2s', n = cm & 1 ? (U ? 'bic' : 'orr') : U ? 'mvni' : 'movi';
        return out(n, [v(rd, a), imm(ab), ...(sh ? [raw(`lsl #${sh}`)] : [])]);
      }
      const z = 31 - Math.clz32(immh), es = 8 << z, right = 2 * es - v7, left = v7 - es, a = vt(z, q);
      if (sc) { if (!q || z !== 3) return null; const n = { '00': 'sshr', '10': 'ushr', '010': 'shl', '02': 'ssra', '12': 'usra', '110': 'sli', '18': 'sri' }[`${U}${o}`]; return n ? out(n, [one(rd, 3), one(rn, 3), imm(/^(shl|sli)$/.test(n) ? left : right)]) : null; }
      if (z === 3 && !q) return null;
      if (o === 20 && z < 3) { const w2 = vt(z + 1, 1); return left === 0 ? out(`${U ? 'u' : 's'}xtl${s2}`, [v(rd, w2), v(rn, a)]) : out(`${U ? 'u' : 's'}shll${s2}`, [v(rd, w2), v(rn, a), imm(left)]); }
      if (o >= 16 && o <= 19 && z < 3) { const n = [['shrn', 'sqshrun'], ['rshrn', 'sqrshrun'], ['sqshrn', 'uqshrn'], ['sqrshrn', 'uqrshrn']][o - 16][U]; return out(n + s2, [v(rd, a), v(rn, vt(z + 1, 1)), imm(right)]); }
      const n = { '00': 'sshr', '10': 'ushr', '02': 'ssra', '12': 'usra', '04': 'srshr', '14': 'urshr', '06': 'srsra', '16': 'ursra', '18': 'sri', '010': 'shl', '110': 'sli', '014': 'sqshl', '114': 'uqshl', '112': 'sqshlu', '028': 'scvtf', '128': 'ucvtf', '031': 'fcvtzs', '131': 'fcvtzu' }[`${U}${o}`];
      return n && !(o >= 28 && z < 2) ? out(n, [v(rd, a), v(rn, a), imm([10, 14, 12].includes(o) ? left : right)]) : null;
    }
    return null;
  }
}
const span = (n, count, t) => (count === 1 ? `v${n}.${t}` : count > 2 && n + count - 1 < 32 ? `v${n}.${t}-v${n + count - 1}.${t}` : Array.from({ length: count }, (_, i) => `v${(n + i) % 32}.${t}`).join(', '));
const signed = (v, sf) => { const s = BigInt.asIntN(sf ? 64 : 32, v); return s <= 9007199254740991n && s >= -9007199254740991n ? Number(s) : s; };
function movable(v, sf) { const n = sf ? 4 : 2, m = sf ? 64 : 32, inv = BigInt.asUintN(m, ~v); const single = u => { let c = 0; for (let k = 0; k < n; k++) if ((u >> BigInt(16 * k)) & 0xffffn) c++; return c <= 1; }; return single(v) || single(inv); }
const prfop = t => { const ty = ['pld', 'pli', 'pst'][t >> 3], l = (t >> 1) & 3; return ty && l < 3 ? `${ty}l${l + 1}${t & 1 ? 'strm' : 'keep'}` : `#0x${t.toString(16).padStart(2, '0')}`; };

export function textA64(i, { name, full = false, reloc = false } = {}) {
  const n = v => (typeof v === 'bigint' ? `#0x${BigInt.asUintN(64, v).toString(16)}` : `#${hex(v)}`);
  const ops = i.ops.map(o => {
    switch (o.k) {
      case 'reg': return o.r;
      case 'imm': return n(o.v) + (o.sh ? `, lsl #${o.sh}` : '');
      case 'fimm': return !full ? `#${Number.isInteger(o.v) ? o.v.toFixed(1) : o.v}` : `#${o.v.toExponential(18).replace(/e([+-])(\d)$/, 'e$10$2')}`;
      case 'raw': return o.t;
      case 'rel': return (i.page === undefined || reloc ? name?.(o.v) : null) ?? `0x${o.v.toString(16)}`;
      default: {
        if (o.postReg) return `[${o.base}], ${o.postReg}`;
        if (o.post) return `[${o.base}], #${o.disp}`;
        if (o.index) return `[${o.base}, ${o.index}${o.ext === 'lsl' ? (o.amount ? `, lsl #${o.amount}` : '') : `, ${o.ext}${o.amount !== null ? ` #${o.amount}` : ''}`}]`;
        return `[${o.base}${o.disp || o.pre ? `, #${o.disp}` : ''}]${o.pre ? '!' : ''}`;
      }
    }
  });
  return ops.length ? `${i.mnem} ${ops.join(', ')}` : i.mnem;
}
