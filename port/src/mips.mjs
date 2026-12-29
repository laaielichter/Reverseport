// MIPS I–IV and MIPS32 instruction decoder (N64, PlayStation, routers). decodeMips(word, addr) → { mnem, ops, … }.
// Vector units (N64 RSP, PS2 VU, PSP VFPU) and the PlayStation GTE come back as `.word` with unsure: true.
const G = ['zero', 'at', 'v0', 'v1', 'a0', 'a1', 'a2', 'a3', 't0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 's0', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 't8', 't9', 'k0', 'k1', 'gp', 'sp', 's8', 'ra'];
const hx = v => (v < 0 ? `-0x${(-v).toString(16)}` : `0x${v.toString(16)}`);
const SPECIAL = { 0: 'sll d,t,h', 2: 'srl d,t,h', 3: 'sra d,t,h', 4: 'sllv d,t,s', 6: 'srlv d,t,s', 7: 'srav d,t,s', 8: 'jr s', 9: 'jalr s', 10: 'movz d,s,t', 11: 'movn d,s,t', 12: 'syscall', 13: 'break', 15: 'sync', 16: 'mfhi d', 17: 'mthi s', 18: 'mflo d', 19: 'mtlo s', 20: 'dsllv d,t,s', 22: 'dsrlv d,t,s', 23: 'dsrav d,t,s', 24: 'mult s,t', 25: 'multu s,t', 26: 'div zero,s,t', 27: 'divu zero,s,t', 28: 'dmult s,t', 29: 'dmultu s,t', 30: 'ddiv zero,s,t', 31: 'ddivu zero,s,t', 32: 'add d,s,t', 33: 'addu d,s,t', 34: 'sub d,s,t', 35: 'subu d,s,t', 36: 'and d,s,t', 37: 'or d,s,t', 38: 'xor d,s,t', 39: 'nor d,s,t', 42: 'slt d,s,t', 43: 'sltu d,s,t', 44: 'dadd d,s,t', 45: 'daddu d,s,t', 46: 'dsub d,s,t', 47: 'dsubu d,s,t', 48: 'tge s,t', 49: 'tgeu s,t', 50: 'tlt s,t', 51: 'tltu s,t', 52: 'teq s,t', 54: 'tne s,t', 56: 'dsll d,t,h', 58: 'dsrl d,t,h', 59: 'dsra d,t,h', 60: 'dsll32 d,t,h', 62: 'dsrl32 d,t,h', 63: 'dsra32 d,t,h' };
const MAIN = { 4: 'beq s,t,b', 5: 'bne s,t,b', 6: 'blez s,b', 7: 'bgtz s,b', 8: 'addi t,s,i', 9: 'addiu t,s,i', 10: 'slti t,s,i', 11: 'sltiu t,s,i', 12: 'andi t,s,u', 13: 'ori t,s,u', 14: 'xori t,s,u', 15: 'lui t,u', 20: 'beql s,t,b', 21: 'bnel s,t,b', 22: 'blezl s,b', 23: 'bgtzl s,b', 24: 'daddi t,s,i', 25: 'daddiu t,s,i', 26: 'ldl t,m', 27: 'ldr t,m', 32: 'lb t,m', 33: 'lh t,m', 34: 'lwl t,m', 35: 'lw t,m', 36: 'lbu t,m', 37: 'lhu t,m', 38: 'lwr t,m', 39: 'lwu t,m', 40: 'sb t,m', 41: 'sh t,m', 42: 'swl t,m', 43: 'sw t,m', 44: 'sdl t,m', 45: 'sdr t,m', 46: 'swr t,m', 47: 'cache o,m', 48: 'll t,m', 49: 'lwc1 T,m', 51: 'pref o,m', 52: 'lld t,m', 53: 'ldc1 T,m', 55: 'ld t,m', 56: 'sc t,m', 57: 'swc1 T,m', 60: 'scd t,m', 61: 'sdc1 T,m', 63: 'sd t,m' };
const REGIMM = { 0: 'bltz s,b', 1: 'bgez s,b', 2: 'bltzl s,b', 3: 'bgezl s,b', 16: 'bltzal s,b', 17: 'bgezal s,b', 18: 'bltzall s,b', 19: 'bgezall s,b' };
const FPU = { 0: 'add D,S,T', 1: 'sub D,S,T', 2: 'mul D,S,T', 3: 'div D,S,T', 4: 'sqrt D,S', 5: 'abs D,S', 6: 'mov D,S', 7: 'neg D,S', 8: 'round.l D,S', 9: 'trunc.l D,S', 10: 'ceil.l D,S', 11: 'floor.l D,S', 12: 'round.w D,S', 13: 'trunc.w D,S', 14: 'ceil.w D,S', 15: 'floor.w D,S', 18: 'movz D,S,t', 19: 'movn D,S,t', 21: 'recip D,S', 22: 'rsqrt D,S', 32: 'cvt.s D,S', 33: 'cvt.d D,S', 36: 'cvt.w D,S', 37: 'cvt.l D,S' };
const CMP = ['f', 'un', 'eq', 'ueq', 'olt', 'ult', 'ole', 'ule', 'sf', 'ngle', 'seq', 'ngl', 'lt', 'nge', 'le', 'ngt'];
const EXT2 = { 0: 'madd s,t', 1: 'maddu s,t', 2: 'mul d,s,t', 4: 'msub s,t', 5: 'msubu s,t', 32: 'clz d,s', 33: 'clo d,s' };

export function decodeMips(i, addr) {
  i >>>= 0;
  const op = i >>> 26, s = (i >>> 21) & 31, t = (i >>> 16) & 31, d = (i >>> 11) & 31, h = (i >>> 6) & 31, fn = i & 63, imm = (i << 16) >> 16, u = i & 0xffff;
  const out = (mnem, ops = [], more = {}) => ({ addr, size: 4, mnem, ops, flow: null, target: null, ...more });
  const none = () => out('.word', [hx(i)], { unsure: true });
  const build = (spec, more = {}) => {
    const sp = spec.indexOf(' '), mnem = sp < 0 ? spec : spec.slice(0, sp); let target = null, mem = null;
    const ops = sp < 0 ? [] : spec.slice(sp + 1).split(',').map(o => {
      switch (o) {
        case 'd': return G[d]; case 's': return G[s]; case 't': return G[t]; case 'h': return hx(h); case 'i': return String(imm); case 'u': return hx(u); case 'o': return hx(t);
        case 'm': mem = { base: G[s], disp: imm }; return `${imm}(${G[s]})`; case 'b': target = addr + 4 + imm * 4; return hx(target); case 'T': return `$f${t}`; case 'D': return `$f${h}`; case 'S': return `$f${d}`; default: return o;
      }
    });
    return out(mnem, ops, { target, mem, imm: mem ? undefined : /,i$|,u$/.test(spec) ? (/u$/.test(spec) ? u : imm) : undefined, ...(target !== null ? { flow: /al/.test(mnem) ? 'call' : 'jcc', delay: true } : {}), ...more });
  };
  if (!i) return out('nop');
  if (op === 0) {
    if (fn === 8) return s === 31 ? out('jr', ['ra'], { flow: 'ret', delay: true }) : out('jr', [G[s]], { flow: 'jmp', indirect: true, delay: true });
    if (fn === 9) return out('jalr', d === 31 ? [G[s]] : [G[d], G[s]], { flow: 'call', indirect: true, delay: true });
    if ((fn === 33 || fn === 37 || fn === 45) && !t && !h) return out('move', [G[d], G[s]]);
    if ((fn === 34 || fn === 35) && !s) return out(fn === 34 ? 'neg' : 'negu', [G[d], G[t]]);
    if (fn === 39 && !t) return out('not', [G[d], G[s]]);
    if (fn === 13) return out('break', i >>> 6 ? [hx((i >>> 16) & 1023), ...((i >>> 6) & 1023 ? [hx((i >>> 6) & 1023)] : [])] : [], { flow: 'stop' });
    if (fn === 12) return out('syscall', i >>> 6 ? [hx(i >>> 6)] : []);
    if (fn === 1) return out(t & 1 ? 'movt' : 'movf', [G[d], G[s], `$fcc${t >> 2}`]);
    if ((fn === 2) && s === 1) return out('ror', [G[d], G[t], hx(h)]);
    return SPECIAL[fn] ? build(SPECIAL[fn]) : none();
  }
  if (op === 1) { if (t === 17 && !s) return build('bal b', { flow: 'call' }); return REGIMM[t] ? build(REGIMM[t]) : none(); }
  if (op === 2 || op === 3) { const target = (((addr + 4) & 0xf0000000) >>> 0) + (i & 0x3ffffff) * 4; return out(op === 2 ? 'j' : 'jal', [hx(target)], { flow: op === 2 ? 'jmp' : 'call', target, delay: true }); }
  if (op === 4 && !s && !t) return build('b b', { flow: 'jmp' });
  if (op === 4 && !t) return build('beqz s,b'); if (op === 5 && !t) return build('bnez s,b'); if (op === 20 && !t) return build('beqzl s,b'); if (op === 21 && !t) return build('bnezl s,b');
  if ((op === 9 || op === 8) && !s && op === 9) return out('li', [G[t], String(imm)], { imm }); if (op === 13 && !s) return out('li', [G[t], hx(u)], { imm: u });
  if (op === 16) { if (s & 16) return { 1: out('tlbr'), 2: out('tlbwi'), 6: out('tlbwr'), 8: out('tlbp'), 24: out('eret', [], { flow: 'ret' }), 32: out('wait') }[fn] ?? none(); const n = { 0: 'mfc0', 1: 'dmfc0', 4: 'mtc0', 5: 'dmtc0' }[s]; return n ? out(n, [G[t], `$${d}`, ...(i & 7 ? [String(i & 7)] : [])]) : none(); }
  if (op === 17) {
    const m = { 0: 'mfc1', 1: 'dmfc1', 2: 'cfc1', 3: 'mfhc1', 7: 'mthc1', 4: 'mtc1', 5: 'dmtc1', 6: 'ctc1' }[s];
    if (m) return out(m, [G[t], s === 2 || s === 6 ? `$${d}` : `$f${d}`]);
    if (s === 8) { const target = addr + 4 + imm * 4, cc = t >> 2; return out(['bc1f', 'bc1t', 'bc1fl', 'bc1tl'][t & 3], [...(cc ? [`$fcc${cc}`] : []), hx(target)], { flow: 'jcc', target, delay: true }); }
    const f = { 16: 's', 17: 'd', 20: 'w', 21: 'l' }[s]; if (!f) return none();
    if (fn >= 48) return out(`c.${CMP[fn - 48]}.${f}`, [...(h >> 2 ? [`$fcc${h >> 2}`] : []), `$f${d}`, `$f${t}`]);
    if (fn === 17) return out(`${t & 1 ? 'movt' : 'movf'}.${f}`, [`$f${h}`, `$f${d}`, `$fcc${t >> 2}`]);
    if (!FPU[fn]) return none(); const r = build(FPU[fn]); r.mnem += `.${f}`; return r;
  }
  if (op === 19) { const n = { 32: 'madd.s', 33: 'madd.d', 40: 'msub.s', 41: 'msub.d', 48: 'nmadd.s', 49: 'nmadd.d', 56: 'nmsub.s', 57: 'nmsub.d' }[fn]; if (n) return out(n, [`$f${h}`, `$f${s}`, `$f${d}`, `$f${t}`]); const x = { 0: 'lwxc1', 1: 'ldxc1', 8: 'swxc1', 9: 'sdxc1' }[fn]; return x ? out(x, [`$f${fn < 8 ? h : d}`, `${G[t]}(${G[s]})`]) : none(); }
  if (op === 28) return EXT2[fn] ? build(EXT2[fn]) : none();
  if (op === 31) { if (fn === 32) { const n = { 2: 'wsbh', 16: 'seb', 24: 'seh' }[h]; return n ? out(n, [G[d], G[t]]) : none(); } if (fn === 0) return out('ext', [G[t], G[s], hx(h), hx(d + 1)]); if (fn === 4) return out('ins', [G[t], G[s], hx(h), hx(d - h + 1)]); if (fn === 59) return out('rdhwr', [G[t], `$${d}`]); return none(); }
  return MAIN[op] ? build(MAIN[op]) : none();
}
export const textMips = (i, { name } = {}) => { const ops = i.ops.slice(); if (i.target !== null && name) { const n = name(i.target); if (n) ops[ops.length - 1] = n; } return ops.length ? `${i.mnem} ${ops.join(', ')}` : i.mnem; };
