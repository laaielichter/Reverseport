// x86 and x86-64 instruction decoder (Intel syntax). Table driven, hand-written, no dependencies.
// decodeX86(buf, at, addr, bits) → { size, mnem, ops, flow, target, … }. Unknown bytes return null, never a guess.
// Checked instruction by instruction against GNU objdump (port/test/disasm.test.mjs does so where objdump is installed).

const CC = ['o', 'no', 'b', 'ae', 'e', 'ne', 'be', 'a', 's', 'ns', 'p', 'np', 'l', 'ge', 'le', 'g'];
const R64 = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15'];
const R32 = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi', 'r8d', 'r9d', 'r10d', 'r11d', 'r12d', 'r13d', 'r14d', 'r15d'];
const R16 = ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di', 'r8w', 'r9w', 'r10w', 'r11w', 'r12w', 'r13w', 'r14w', 'r15w'];
const R8 = ['al', 'cl', 'dl', 'bl', 'spl', 'bpl', 'sil', 'dil', 'r8b', 'r9b', 'r10b', 'r11b', 'r12b', 'r13b', 'r14b', 'r15b'];
const R8L = ['al', 'cl', 'dl', 'bl', 'ah', 'ch', 'dh', 'bh'];
const SEG = ['es', 'cs', 'ss', 'ds', 'fs', 'gs', '?', '?'];
export const regName = (n, size, rex = true) => (size === 8 ? R64[n] : size === 4 ? R32[n] : size === 2 ? R16[n] : size === 1 ? (rex || n > 7 ? R8[n] : R8L[n]) : null);

// Operand letters follow the Intel manual: E modrm r/m, G modrm reg, I immediate, J relative, M memory only, Z register
// in the opcode, V/W/H/U xmm (reg, r/m, vvvv, register-only r/m), P/Q/N mmx. Sizes: b w d q v (16/32/64) z (16/32 imm) y (32/64).
const ALU = ['add', 'or', 'adc', 'sbb', 'and', 'sub', 'xor', 'cmp'];
const ONE = new Array(256).fill(null);
ALU.forEach((n, i) => ['Eb,Gb', 'Ev,Gv', 'Gb,Eb', 'Gv,Ev', 'AL,Ib', 'rA,Iz'].forEach((o, j) => { ONE[i * 8 + j] = `${n} ${o}`; }));
const put = (tab, from, list) => list.forEach((x, i) => { if (x) tab[from + i] = x; });
for (let i = 0; i < 8; i++) { ONE[0x50 + i] = 'push Zq'; ONE[0x58 + i] = 'pop Zq'; ONE[0xb0 + i] = 'mov Zb,Ib'; ONE[0xb8 + i] = 'mov Zv,Iv'; if (i) ONE[0x90 + i] = 'xchg Zv,rA'; }
CC.forEach((c, i) => { ONE[0x70 + i] = `j${c} Jb`; });
put(ONE, 0x68, ['push Iz', 'imul Gv,Ev,Iz', 'push Ibs', 'imul Gv,Ev,Ibs', 'ins', 'ins', 'outs', 'outs']);
put(ONE, 0x80, ['#1 Eb,Ib', '#1 Ev,Iz', null, '#1 Ev,Ibs', 'test Eb,Gb', 'test Ev,Gv', 'xchg Eb,Gb', 'xchg Ev,Gv', 'mov Eb,Gb', 'mov Ev,Gv', 'mov Gb,Eb', 'mov Gv,Ev', 'mov Ev,Sw', 'lea Gv,M', 'mov Sw,Ev', '#1a Eq']);
put(ONE, 0x98, ['cbw', 'cwd', null, 'fwait', 'pushf', 'popf', 'sahf', 'lahf', 'movabs AL,Ob', 'movabs rA,Ov', 'movabs Ob,AL', 'movabs Ov,rA', 'movs', 'movs', 'cmps', 'cmps', 'test AL,Ib', 'test rA,Iz', 'stos', 'stos', 'lods', 'lods', 'scas', 'scas']);
put(ONE, 0xc0, ['#2 Eb,Ib', '#2 Ev,Ib', 'ret Iw', 'ret', null, null, '#11 Eb,Ib', '#11 Ev,Iz', 'enter Iw,Ib', 'leave', 'retf Iw', 'retf', 'int3', 'int Ib', null, 'iret', '#2 Eb,1', '#2 Ev,1', '#2 Eb,CL', '#2 Ev,CL']);
put(ONE, 0xd7, ['xlat']);
put(ONE, 0xe0, ['loopne Jb', 'loope Jb', 'loop Jb', 'jrcxz Jb', 'in AL,Ib', 'in eA,Ib', 'out Ib,AL', 'out Ib,eA', 'call Jz', 'jmp Jz', null, 'jmp Jb', 'in AL,DX', 'in eA,DX', 'out DX,AL', 'out DX,eA']);
put(ONE, 0xf1, ['int1', null, null, 'hlt', 'cmc', '#3 Eb', '#3 Ev', 'clc', 'stc', 'cli', 'sti', 'cld', 'std', '#4 Eb', '#5 Ev']);
const ONE32 = { 0x06: 'push es', 0x07: 'pop es', 0x0e: 'push cs', 0x16: 'push ss', 0x17: 'pop ss', 0x1e: 'push ds', 0x1f: 'pop ds', 0x27: 'daa', 0x2f: 'das', 0x37: 'aaa', 0x3f: 'aas', 0x60: 'pusha', 0x61: 'popa', 0x82: '#1 Eb,Ib', 0xce: 'into', 0xd4: 'aam Ib', 0xd5: 'aad Ib' };
for (let i = 0; i < 8; i++) { ONE32[0x40 + i] = 'inc Zv'; ONE32[0x48 + i] = 'dec Zv'; }
const GROUP = {
  1: ALU, '1a': ['pop', null, null, null, null, null, null, null], 2: ['rol', 'ror', 'rcl', 'rcr', 'shl', 'shr', 'shl', 'sar'], 4: ['inc', 'dec'],
  6: ['sldt Ev', 'str Ev', 'lldt Ew', 'ltr Ew', 'verr Ew', 'verw Ew'], 8: [null, null, null, null, 'bt', 'bts', 'btr', 'btc'], 11: ['mov'],
};
// Second map: the four columns are no prefix, 66, F3, F2. A lone column applies to every prefix.
const TWO = new Array(256).fill(null);
const row = (op, a, b, c, d) => { TWO[op] = b === undefined && c === undefined && d === undefined ? [a] : [a ?? null, b ?? null, c ?? null, d ?? null]; };
row(0x02, 'lar Gv,Ew'); row(0x03, 'lsl Gv,Ew'); row(0x05, 'syscall'); row(0x06, 'clts'); row(0x07, 'sysret'); row(0x08, 'invd'); row(0x09, 'wbinvd'); row(0x0b, 'ud2'); row(0x0d, '#p Mb'); row(0x00, '#6'); row(0x01, '#7');
row(0x10, 'movups V,W', 'movupd V,W', 'movss V,Hr,Wss', 'movsd V,Hr,Wsd'); row(0x11, 'movups W,V', 'movupd W,V', 'movss Wss,Hr,V', 'movsd Wsd,Hr,V');
row(0x12, 'movlps V,H,Wq', 'movlpd V,H,Mq', 'movsldup V,W', 'movddup V,Wdd'); row(0x13, 'movlps Mq,V', 'movlpd Mq,V', null, null);
row(0x14, 'unpcklps V,H,W', 'unpcklpd V,H,W', null, null); row(0x15, 'unpckhps V,H,W', 'unpckhpd V,H,W', null, null); row(0x16, 'movhps V,H,Wq', 'movhpd V,H,Mq', 'movshdup V,W', null); row(0x17, 'movhps Mq,V', 'movhpd Mq,V', null, null);
row(0x18, '#16 Mb'); for (let i = 0x19; i < 0x20; i++) row(i, 'nop Ev');
row(0x20, 'mov Rq,Cd'); row(0x21, 'mov Rq,Dd'); row(0x22, 'mov Cd,Rq'); row(0x23, 'mov Dd,Rq');
row(0x28, 'movaps V,W', 'movapd V,W', null, null); row(0x29, 'movaps W,V', 'movapd W,V', null, null); row(0x2a, 'cvtpi2ps V,Qq', 'cvtpi2pd V,Qq', 'cvtsi2ss V,H,Ey', 'cvtsi2sd V,H,Ey'); row(0x2b, 'movntps M,V', 'movntpd M,V', null, null);
row(0x2c, 'cvttps2pi P,Wq', 'cvttpd2pi P,W', 'cvttss2si Gy,Wss', 'cvttsd2si Gy,Wsd'); row(0x2d, 'cvtps2pi P,Wq', 'cvtpd2pi P,W', 'cvtss2si Gy,Wss', 'cvtsd2si Gy,Wsd'); row(0x2e, 'ucomiss V,Wss', 'ucomisd V,Wsd', null, null); row(0x2f, 'comiss V,Wss', 'comisd V,Wsd', null, null);
row(0x30, 'wrmsr'); row(0x31, 'rdtsc'); row(0x32, 'rdmsr'); row(0x33, 'rdpmc'); row(0x34, 'sysenter'); row(0x35, 'sysexit');
CC.forEach((c, i) => { row(0x40 + i, `cmov${c} Gv,Ev`); row(0x80 + i, `j${c} Jz`); row(0x90 + i, `set${c} Eb`); });
row(0x50, 'movmskps Gd,U', 'movmskpd Gd,U', null, null);
[['sqrt', 0x51], ['add', 0x58], ['mul', 0x59], ['sub', 0x5c], ['min', 0x5d], ['div', 0x5e], ['max', 0x5f]].forEach(([n, o]) => { const h = n === 'sqrt' ? '' : 'H,'; row(o, `${n}ps V,${h}W`, `${n}pd V,${h}W`, `${n}ss V,H,Wss`, `${n}sd V,H,Wsd`); });
row(0x52, 'rsqrtps V,W', null, 'rsqrtss V,H,Wss', null); row(0x53, 'rcpps V,W', null, 'rcpss V,H,Wss', null);
[['and', 0x54], ['andn', 0x55], ['or', 0x56], ['xor', 0x57]].forEach(([n, o]) => row(o, `${n}ps V,H,W`, `${n}pd V,H,W`, null, null));
row(0x5a, 'cvtps2pd V,Wh', 'cvtpd2ps Vx,W', 'cvtss2sd V,H,Wss', 'cvtsd2ss V,H,Wsd'); row(0x5b, 'cvtdq2ps V,W', 'cvtps2dq V,W', 'cvttps2dq V,W', null);
const MMX = { 0x60: 'punpcklbw', 0x61: 'punpcklwd', 0x62: 'punpckldq', 0x63: 'packsswb', 0x64: 'pcmpgtb', 0x65: 'pcmpgtw', 0x66: 'pcmpgtd', 0x67: 'packuswb', 0x68: 'punpckhbw', 0x69: 'punpckhwd', 0x6a: 'punpckhdq', 0x6b: 'packssdw', 0x74: 'pcmpeqb', 0x75: 'pcmpeqw', 0x76: 'pcmpeqd', 0xd1: 'psrlw', 0xd2: 'psrld', 0xd3: 'psrlq', 0xd4: 'paddq', 0xd5: 'pmullw', 0xd8: 'psubusb', 0xd9: 'psubusw', 0xda: 'pminub', 0xdb: 'pand', 0xdc: 'paddusb', 0xdd: 'paddusw', 0xde: 'pmaxub', 0xdf: 'pandn', 0xe0: 'pavgb', 0xe1: 'psraw', 0xe2: 'psrad', 0xe3: 'pavgw', 0xe4: 'pmulhuw', 0xe5: 'pmulhw', 0xe8: 'psubsb', 0xe9: 'psubsw', 0xea: 'pminsw', 0xeb: 'por', 0xec: 'paddsb', 0xed: 'paddsw', 0xee: 'pmaxsw', 0xef: 'pxor', 0xf1: 'psllw', 0xf2: 'pslld', 0xf3: 'psllq', 0xf4: 'pmuludq', 0xf5: 'pmaddwd', 0xf6: 'psadbw', 0xf8: 'psubb', 0xf9: 'psubw', 0xfa: 'psubd', 0xfb: 'psubq', 0xfc: 'paddb', 0xfd: 'paddw', 0xfe: 'paddd' };
const SHIFTX = new Set([0xd1, 0xd2, 0xd3, 0xe1, 0xe2, 0xf1, 0xf2, 0xf3]); // the count is always a 128-bit operand
for (const [o, n] of Object.entries(MMX)) row(Number(o), Number(o) <= 0x62 ? `${n} P,Qd` : `${n} P,Qq`, `${n} V,H,${SHIFTX.has(Number(o)) ? 'Wx' : 'W'}`, null, null);
row(0x6c, null, 'punpcklqdq V,H,W', null, null); row(0x6d, null, 'punpckhqdq V,H,W', null, null);
row(0x6e, 'mov? P,Ey', 'mov? Vx,Ey', null, null); row(0x6f, 'movq P,Qq', 'movdqa V,W', 'movdqu V,W', null); row(0x70, 'pshufw P,Qq,Ib', 'pshufd V,W,Ib', 'pshufhw V,W,Ib', 'pshuflw V,W,Ib');
row(0x71, '#12'); row(0x72, '#13'); row(0x73, '#14'); row(0x77, 'emms'); row(0x7c, null, 'haddpd V,H,W', null, 'haddps V,H,W'); row(0x7d, null, 'hsubpd V,H,W', null, 'hsubps V,H,W'); row(0x7e, 'mov? Ey,P', 'mov? Ey,Vx', 'movq Vx,Wsd', null); row(0x7f, 'movq Qq,P', 'movdqa W,V', 'movdqu W,V', null);
row(0xa0, 'push fs'); row(0xa1, 'pop fs'); row(0xa2, 'cpuid'); row(0xa3, 'bt Ev,Gv'); row(0xa4, 'shld Ev,Gv,Ib'); row(0xa5, 'shld Ev,Gv,CL'); row(0xa8, 'push gs'); row(0xa9, 'pop gs'); row(0xab, 'bts Ev,Gv'); row(0xac, 'shrd Ev,Gv,Ib'); row(0xad, 'shrd Ev,Gv,CL'); row(0xae, '#15'); row(0xaf, 'imul Gv,Ev');
row(0xb0, 'cmpxchg Eb,Gb'); row(0xb1, 'cmpxchg Ev,Gv'); row(0xb2, 'lss Gv,M'); row(0xb3, 'btr Ev,Gv'); row(0xb4, 'lfs Gv,M'); row(0xb5, 'lgs Gv,M'); row(0xb6, 'movzx Gv,Eb'); row(0xb7, 'movzx Gv,Ew'); row(0xb8, null, null, 'popcnt Gv,Ev', null); row(0xb9, 'ud1 Gv,Ev'); row(0xba, '#8 Ev,Ib'); row(0xbb, 'btc Ev,Gv'); row(0xbc, 'bsf Gv,Ev', 'bsf Gv,Ev', 'tzcnt Gv,Ev', 'bsf Gv,Ev'); row(0xbd, 'bsr Gv,Ev', 'bsr Gv,Ev', 'lzcnt Gv,Ev', 'bsr Gv,Ev'); row(0xbe, 'movsx Gv,Eb'); row(0xbf, 'movsx Gv,Ew');
row(0xc0, 'xadd Eb,Gb'); row(0xc1, 'xadd Ev,Gv'); row(0xc2, 'cmpps V,H,W,Ib', 'cmppd V,H,W,Ib', 'cmpss V,H,Wss,Ib', 'cmpsd V,H,Wsd,Ib'); row(0xc3, 'movnti M,Gy'); row(0xc4, 'pinsrw P,Rdw,Ib', 'pinsrw V,H,Rdw,Ib', null, null); row(0xc5, 'pextrw Gd,N,Ib', 'pextrw Gd,U,Ib', null, null); row(0xc6, 'shufps V,H,W,Ib', 'shufpd V,H,W,Ib', null, null); row(0xc7, '#9'); for (let i = 0; i < 8; i++) row(0xc8 + i, 'bswap Zv');
row(0xd0, null, 'addsubpd V,H,W', null, 'addsubps V,H,W'); row(0xd6, null, 'movq Wsd,Vx', 'movq2dq V,N', 'movdq2q P,U'); row(0xd7, 'pmovmskb Gd,N', 'pmovmskb Gd,U', null, null); row(0xe6, null, 'cvttpd2dq Vx,W', 'cvtdq2pd V,Wh', 'cvtpd2dq Vx,W'); row(0xe7, 'movntq M,P', 'movntdq M,V', null, null); row(0xf0, null, null, null, 'lddqu V,M'); row(0xf7, 'maskmovq P,N', 'maskmovdqu V,U', null, null); row(0xff, 'ud0 Gv,Ev');
// 0F 38 and 0F 3A: "name operands" for the 66 form; MMX twins exist for the first rows. A leading * is VEX only.
const T38 = { 0x00: 'pshufb', 0x01: 'phaddw', 0x02: 'phaddd', 0x03: 'phaddsw', 0x04: 'pmaddubsw', 0x05: 'phsubw', 0x06: 'phsubd', 0x07: 'phsubsw', 0x08: 'psignb', 0x09: 'psignw', 0x0a: 'psignd', 0x0b: 'pmulhrsw', 0x1c: 'pabsb', 0x1d: 'pabsw', 0x1e: 'pabsd' };
const S38 = {
  0x10: 'pblendvb V,W,X0', 0x14: 'blendvps V,W,X0', 0x15: 'blendvpd V,W,X0', 0x17: 'ptest V,W', 0x20: 'pmovsxbw V,Wh', 0x21: 'pmovsxbd V,W4', 0x22: 'pmovsxbq V,W8', 0x23: 'pmovsxwd V,Wh', 0x24: 'pmovsxwq V,W4', 0x25: 'pmovsxdq V,Wh', 0x28: 'pmuldq V,H,W', 0x29: 'pcmpeqq V,H,W', 0x2a: 'movntdqa V,M', 0x2b: 'packusdw V,H,W',
  0x30: 'pmovzxbw V,Wh', 0x31: 'pmovzxbd V,W4', 0x32: 'pmovzxbq V,W8', 0x33: 'pmovzxwd V,Wh', 0x34: 'pmovzxwq V,W4', 0x35: 'pmovzxdq V,Wh', 0x37: 'pcmpgtq V,H,W', 0x38: 'pminsb V,H,W', 0x39: 'pminsd V,H,W', 0x3a: 'pminuw V,H,W', 0x3b: 'pminud V,H,W', 0x3c: 'pmaxsb V,H,W', 0x3d: 'pmaxsd V,H,W', 0x3e: 'pmaxuw V,H,W', 0x3f: 'pmaxud V,H,W', 0x40: 'pmulld V,H,W', 0x41: 'phminposuw V,W', 0xdb: 'aesimc V,W', 0xdc: 'aesenc V,H,W', 0xdd: 'aesenclast V,H,W', 0xde: 'aesdec V,H,W', 0xdf: 'aesdeclast V,H,W', 0xcf: 'gf2p8mulb V,H,W',
};
const V38 = { 0x0c: 'permilps V,H,W', 0x0d: 'permilpd V,H,W', 0x0e: 'testps V,W', 0x0f: 'testpd V,W', 0x13: 'cvtph2ps V,Wh', 0x16: 'permps V,H,W', 0x18: 'broadcastss V,Wss', 0x19: 'broadcastsd V,Wsd', 0x1a: 'broadcastf128 V,Mx', 0x2c: 'maskmovps V,H,M', 0x2d: 'maskmovpd V,H,M', 0x2e: 'maskmovps M,H,V', 0x2f: 'maskmovpd M,H,V', 0x36: 'permd V,H,W', 0x45: 'psrlv? V,H,W', 0x46: 'psravd V,H,W', 0x47: 'psllv? V,H,W', 0x58: 'pbroadcastd V,Wss', 0x59: 'pbroadcastq V,Wsd', 0x5a: 'broadcasti128 V,Mx', 0x78: 'pbroadcastb V,Wb', 0x79: 'pbroadcastw V,Ww', 0x8c: 'pmaskmov? V,H,M', 0x8e: 'pmaskmov? M,H,V' };
[['fmaddsub', 6], ['fmsubadd', 7], ['fmadd', 8], ['fmadd', 9], ['fmsub', 10], ['fmsub', 11], ['fnmadd', 12], ['fnmadd', 13], ['fnmsub', 14], ['fnmsub', 15]].forEach(([n, lo]) => [[0x90, '132'], [0xa0, '213'], [0xb0, '231']].forEach(([hi, form]) => { V38[hi + lo] = lo >= 8 && lo & 1 ? `${n}${form}s! V,H,Wfs` : `${n}${form}p! V,H,W`; }));
const S3A = { 0x08: 'roundps V,W,Ib', 0x09: 'roundpd V,W,Ib', 0x0a: 'roundss V,H,Wss,Ib', 0x0b: 'roundsd V,H,Wsd,Ib', 0x0c: 'blendps V,H,W,Ib', 0x0d: 'blendpd V,H,W,Ib', 0x0e: 'pblendw V,H,W,Ib', 0x0f: 'palignr V,H,W,Ib', 0x14: 'pextrb Rdb,Vx,Ib', 0x15: 'pextrw Rdw,Vx,Ib', 0x16: 'pextr? Ey,Vx,Ib', 0x17: 'extractps Ed,Vx,Ib', 0x20: 'pinsrb Vx,H,Rdb,Ib', 0x21: 'insertps V,H,Wss,Ib', 0x22: 'pinsr? Vx,H,Ey,Ib', 0x40: 'dpps V,H,W,Ib', 0x41: 'dppd V,H,W,Ib', 0x42: 'mpsadbw V,H,W,Ib', 0x44: 'pclmulqdq V,H,W,Ib', 0x60: 'pcmpestrm V,W,Ib', 0x61: 'pcmpestri V,W,Ib', 0x62: 'pcmpistrm V,W,Ib', 0x63: 'pcmpistri V,W,Ib', 0xdf: 'aeskeygenassist V,W,Ib' };
const V3A = { 0x00: 'permq V,W,Ib', 0x01: 'permpd V,W,Ib', 0x02: 'pblendd V,H,W,Ib', 0x04: 'permilps V,W,Ib', 0x05: 'permilpd V,W,Ib', 0x06: 'perm2f128 V,H,W,Ib', 0x18: 'insertf128 V,H,Wx,Ib', 0x19: 'extractf128 Wx,V,Ib', 0x1d: 'cvtps2ph Wh,V,Ib', 0x38: 'inserti128 V,H,Wx,Ib', 0x39: 'extracti128 Wx,V,Ib', 0x46: 'perm2i128 V,H,W,Ib', 0x4a: 'blendvps V,H,W,L', 0x4b: 'blendvpd V,H,W,L', 0x4c: 'pblendvb V,H,W,L' };
const PTR = { 1: 'BYTE PTR ', 2: 'WORD PTR ', 4: 'DWORD PTR ', 6: 'FWORD PTR ', 8: 'QWORD PTR ', 10: 'TBYTE PTR ', 16: 'XMMWORD PTR ', 32: 'YMMWORD PTR ', 64: 'ZMMWORD PTR ' };
const CMPP = ['eq', 'lt', 'le', 'unord', 'neq', 'nlt', 'nle', 'ord', 'eq_uq', 'nge', 'ngt', 'false', 'neq_oq', 'ge', 'gt', 'true', 'eq_os', 'lt_oq', 'le_oq', 'unord_s', 'neq_us', 'nlt_uq', 'nle_uq', 'ord_s', 'eq_us', 'nge_uq', 'ngt_uq', 'false_os', 'neq_os', 'ge_oq', 'gt_oq', 'true_us'];

const KOP = { 0x41: 'kand', 0x42: 'kandn', 0x44: 'knot', 0x45: 'kor', 0x46: 'kxnor', 0x47: 'kxor', 0x4a: 'kadd', 0x4b: 'kunpck', 0x90: 'kmov', 0x91: 'kmov', 0x92: 'kmov', 0x93: 'kmov', 0x98: 'kortest', 0x99: 'ktest' };
// Opcodes that mean something else (or write a mask register) under EVEX: their length is known, their name is not.
const EVEX_ONLY = new Set([0x264, 0x265, 0x266, 0x274, 0x275, 0x276, 0x2c2, 0x278, 0x279, 0x27a, 0x27b, 0x2e6, 0x2f7, 0x329, 0x337, 0x315, 0x314, 0x310, 0x328, 0x32a, 0x33a, 0x320, 0x321, 0x322, 0x323, 0x324, 0x325, 0x330, 0x331, 0x332, 0x333, 0x334, 0x335, 0x32c, 0x32d, 0x38c, 0x38e, 0x319, 0x31a, 0x31b, 0x35a, 0x35b, 0x390, 0x391, 0x392, 0x393, 0x408, 0x409, 0x40a, 0x40b, 0x418, 0x419, 0x438, 0x439, 0x271, 0x272, 0x273]);

const parsed = new Map();
const parse = s => { let r = parsed.get(s); if (!r) { const i = s.indexOf(' '); parsed.set(s, r = i < 0 ? [s, []] : [s.slice(0, i), s.slice(i + 1).split(',')]); } return r; };
const hx = v => (v < 0 ? `-0x${(-v).toString(16)}` : `0x${v.toString(16)}`);

/** Decode one instruction at buf[at]. addr is its address (Number). bits: 64 or 32. */
export function decodeX86(buf, at, addr, bits) {
  const x64 = bits === 64, start = at, limit = Math.min(buf.length, at + 15);
  let p = at, rex = 0, osz = false, asz = false, rep = 0, lock = false, seg = null, b = 0;
  const u8 = () => { if (p >= limit) throw CUT; return buf[p++]; };
  try {
    for (;;) {
      b = u8();
      if (b === 0x66) osz = true; else if (b === 0x67) asz = true; else if (b === 0xf2 || b === 0xf3) rep = b; else if (b === 0xf0) lock = true;
      else if (b === 0x2e || b === 0x36 || b === 0x3e || b === 0x26) seg = { 0x2e: 'cs', 0x36: 'ss', 0x3e: 'ds', 0x26: 'es' }[b]; else if (b === 0x64) seg = 'fs'; else if (b === 0x65) seg = 'gs'; else break;
    }
    if (x64 && (b & 0xf0) === 0x40) { rex = b; b = u8(); if ((b & 0xf0) === 0x40 || b === 0x66 || b === 0x67 || b === 0xf2 || b === 0xf3 || b === 0xf0) return null; }
    const st = { W: !!(rex & 8), R: rex & 4 ? 8 : 0, X: rex & 2 ? 8 : 0, B: rex & 1 ? 8 : 0, R2: 0, V: 0, L: 0, vex: false, evex: null, vvvv: 0 };
    let spec, modrm = -1, mod = 0, reg = 0, rm = 0, map = 1, usedRep = false, used66 = false, mnem = null;
    const needModrm = () => { if (modrm < 0) { modrm = u8(); mod = modrm >> 6; reg = (modrm >> 3) & 7; rm = modrm & 7; } };
    const peekReg = () => { if (p >= limit) throw CUT; return (buf[p] >> 3) & 7; }, peekMod = () => { if (p >= limit) throw CUT; return buf[p] >> 6; };
    // ---- opcode maps
    if ((b === 0xc4 || b === 0xc5) && (x64 || (buf[p] & 0xc0) === 0xc0)) {
      let v; st.vex = true;
      if (b === 0xc5) { v = u8(); st.R = v & 0x80 ? 0 : 8; map = 2; } else { const m = u8(); st.R = m & 0x80 ? 0 : 8; st.X = m & 0x40 ? 0 : 8; st.B = m & 0x20 ? 0 : 8; map = [0, 2, 3, 4][m & 0x1f]; v = u8(); st.W = !!(v & 0x80); }
      st.vvvv = (~v >> 3) & 15; st.L = v & 4 ? 1 : 0; osz = (v & 3) === 1; rep = [0, 0, 0xf3, 0xf2][v & 3];
      if (!map) return null;
      if (!x64) { st.R = st.X = st.B = 0; st.vvvv &= 7; }
      b = u8();
    } else if (b === 0x62 && (x64 || (buf[p] & 0xc0) === 0xc0)) {
      const p0 = u8(), p1 = u8(), p2 = u8();
      if ((p0 & 8) || !(p1 & 4)) return null;
      st.vex = true; st.evex = { z: !!(p2 & 0x80), b: !!(p2 & 0x10), k: p2 & 7 };
      st.R = p0 & 0x80 ? 0 : 8; st.X = p0 & 0x40 ? 0 : 8; st.B = p0 & 0x20 ? 0 : 8; st.R2 = p0 & 0x10 ? 0 : 16; map = [0, 2, 3, 4, 0, 5, 6, 0][p0 & 7];
      st.W = !!(p1 & 0x80); st.vvvv = ((~p1 >> 3) & 15) | (p2 & 8 ? 0 : 16); osz = (p1 & 3) === 1; rep = [0, 0, 0xf3, 0xf2][p1 & 3]; st.L = (p2 >> 5) & 3;
      if (!map) return null;
      b = u8();
    } else if (b === 0x0f) { b = u8(); map = 2; if (b === 0x38) { map = 3; b = u8(); } else if (b === 0x3a) { map = 4; b = u8(); } }
    const col = rep === 0xf3 ? 2 : rep === 0xf2 ? 3 : osz ? 1 : 0;
    if (map === 1) {
      if (b >= 0xd8 && b <= 0xdf) spec = 'x87';
      else spec = (!x64 && ONE32[b]) || ONE[b];
      if (b === 0x63) spec = x64 ? (st.W || true) && 'movsxd Gv,Ed' : 'arpl Ew,Gw';
      if (b === 0x90) { spec = rep === 0xf3 ? 'pause' : st.B || osz ? 'xchg Zv,rA' : 'nop'; if (rep === 0xf3) usedRep = true; }
      if (!x64 && b === 0xa0) spec = 'mov AL,Ob'; if (!x64 && b === 0xa1) spec = 'mov rA,Ov'; if (!x64 && b === 0xa2) spec = 'mov Ob,AL'; if (!x64 && b === 0xa3) spec = 'mov Ov,rA';
      if (b === 0x9a && !x64) spec = 'call Ap'; if (b === 0xea && !x64) spec = 'jmp Ap';
      if (x64 && [0x06, 0x07, 0x0e, 0x16, 0x17, 0x1e, 0x1f, 0x27, 0x2f, 0x37, 0x3f, 0x60, 0x61, 0x82, 0x9a, 0xce, 0xd4, 0xd5, 0xd6, 0xea].includes(b)) return null;
    } else if (map === 2) {
      const t = TWO[b];
      if (!t) return null;
      if (t.length === 1) spec = t[0]; else { spec = t[col]; if (col >= 2) usedRep = true; else if (col === 1) used66 = true; if (!spec && col >= 2 && !st.vex) { spec = t[osz ? 1 : 0]; usedRep = false; used66 = osz; } }
      if (b === 0x1e && rep === 0xf3 && peekMod() === 3) { const m = u8(); if (m === 0xfa || m === 0xfb) return done(m === 0xfa ? 'endbr64' : 'endbr32', []); p--; }
      if (st.vex && !st.evex && KOP[b]) {
        needModrm();
        const n = KOP[b], kr = k => ({ k: 'reg', r: `k${k}`, size: 8 }), sfx = b === 0x92 || b === 0x93 ? (rep === 0xf2 ? (st.W ? 'q' : 'd') : osz ? 'b' : 'w') : st.W ? (osz ? 'd' : 'q') : osz ? 'b' : 'w', sz = { b: 1, w: 2, d: 4, q: 8 }[sfx];
        if (b === 0x4b) return mod === 3 ? done(st.W ? 'kunpckdq' : osz ? 'kunpckbw' : 'kunpckwd', [kr(reg), kr(st.vvvv & 7), kr(rm)]) : null;
        if (b === 0x92 || b === 0x93) { const g = { k: 'reg', r: regName((b === 0x92 ? rm | st.B : reg | st.R), sfx === 'q' ? 8 : 4), size: 4 }; return mod === 3 ? done(n + sfx, b === 0x92 ? [kr(reg), g] : [g, kr(rm)]) : null; }
        if (b === 0x90 || b === 0x91) { const m = mod === 3 ? kr(rm) : mem2(sz); return done(n + sfx, b === 0x90 ? [kr(reg), m] : [m, kr(reg)]); }
        return mod === 3 ? done(n + sfx, b === 0x44 || b >= 0x98 ? [kr(reg), kr(rm)] : [kr(reg), kr(st.vvvv & 7), kr(rm)]) : null;
      }
      if (st.vex) { if (b === 0x77) spec = st.L ? 'zeroall' : 'zeroupper'; else if (!spec || t.length === 1 && spec[0] !== '#') return st.evex ? evexGuess() : null; }
      if (b === 0xb8 && rep !== 0xf3) return null;
    } else if (map === 3) {
      if (b === 0xf0 || b === 0xf1) { if (rep === 0xf2) { spec = b === 0xf0 ? 'crc32 Gy,Eb' : 'crc32 Gy,Ev'; usedRep = true; } else spec = b === 0xf0 ? 'movbe Gv,M' : 'movbe M,Gv'; if (st.vex) return null; }
      else if (st.vex && b === 0xf2) spec = 'andn Gy,By,Ey'; else if (st.vex && b === 0xf3) spec = ['', 'blsr By,Ey', 'blsmsk By,Ey', 'blsi By,Ey'][peekReg()]; else if (st.vex && b === 0xf5) spec = ['bzhi Gy,Ey,By', null, 'pext Gy,By,Ey', 'pdep Gy,By,Ey'][col]; else if (st.vex && b === 0xf6) spec = col === 3 ? 'mulx Gy,By,Ey' : null; else if (st.vex && b === 0xf7) spec = ['bextr', 'shlx', 'sarx', 'shrx'][col] + ' Gy,Ey,By';
      else if (b === 0xf6 && !st.vex) { spec = col === 1 ? 'adcx Gy,Ey' : col === 2 ? 'adox Gy,Ey' : null; usedRep = true; used66 = true; } else if (b >= 0xc8 && b <= 0xcd && !st.vex) spec = ['sha1nexte V,W', 'sha1msg1 V,W', 'sha1msg2 V,W', 'sha256rnds2 V,W,X0', 'sha256msg1 V,W', 'sha256msg2 V,W'][b - 0xc8];
      else if (T38[b]) { const abs = b >= 0x1c; spec = osz || st.vex ? `${T38[b]} V,${abs ? '' : 'H,'}W` : `${T38[b]} P,Qq`; used66 = osz; } else if (S38[b]) { if (!osz && !st.vex) return null; spec = S38[b]; used66 = true; }
      if (st.vex && !spec && V38[b]) spec = V38[b];
      if (st.vex && b >= 0x90 && b <= 0x93) spec = `${b < 0x92 ? 'pgather' : 'gather'}${b & 1 ? 'q' : 'd'}${b < 0x92 ? '?' : 'p!'} V,Mvs,H`;
      if (!spec) return st.evex ? evexGuess() : null;
    } else if (map === 4) {
      if (b === 0x0f && !osz && !st.vex) spec = 'palignr P,Qq,Ib'; else if (b === 0xcc && !st.vex) spec = 'sha1rnds4 V,W,Ib'; else if (st.vex && b === 0xf0) spec = 'rorx Gy,Ey,Ib'; else if (S3A[b] && (osz || st.vex)) { spec = S3A[b]; used66 = true; } else if (st.vex && V3A[b]) spec = V3A[b];
      if (!spec && st.vex && !st.evex && b >= 0x30 && b <= 0x33) { needModrm(); const v = u8(); return done(`kshift${b < 0x32 ? 'r' : 'l'}${b & 1 ? (st.W ? 'q' : 'd') : st.W ? 'w' : 'b'}`, [{ k: 'reg', r: `k${reg}`, size: 8 }, { k: 'reg', r: `k${rm}`, size: 8 }, { k: 'imm', v, size: 1 }]); }
      if (!spec) return st.evex ? evexGuess() : null;
    } else return st.evex ? evexGuess() : null;
    if (!spec) return null;
    if (st.evex && EVEX_ONLY.has(map * 256 + b)) return evexGuess();

    // ---- groups
    let names, want;
    if (spec === 'x87') { needModrm(); return x87(); }
    if (spec[0] === '#') {
      const [g, ops] = parse(spec), id = g.slice(1);
      needModrm();
      if (GROUP[id]) { mnem = GROUP[id][reg]; if (!mnem) return null; if (mnem.includes(' ')) [mnem, want] = parse(mnem); else want = ops; }
      else if (id === '3') { mnem = ['test', 'test', 'not', 'neg', 'mul', 'imul', 'div', 'idiv'][reg]; want = reg < 2 ? [ops[0], ops[0] === 'Eb' ? 'Ib' : 'Iz'] : ops; }
      else if (id === '5') { mnem = ['inc', 'dec', 'call', 'callf', 'jmp', 'jmpf', 'push', null][reg]; if (!mnem) return null; want = reg < 2 ? ops : reg === 3 || reg === 5 ? ['Mp'] : [x64 ? 'Eq' : 'Ev']; if (rep === 0xf2) usedRep = false; }
      else if (id === '7') {
        if (mod === 3) { const n = { 0xc1: 'vmcall', 0xc8: 'monitor', 0xc9: 'mwait', 0xca: 'clac', 0xcb: 'stac', 0xd0: 'xgetbv', 0xd1: 'xsetbv', 0xd5: 'xend', 0xd6: 'xtest', 0xee: 'rdpkru', 0xef: 'wrpkru', 0xf8: 'swapgs', 0xf9: 'rdtscp', 0xfc: 'clzero' }[modrm]; if (n) return done(n, []); if (reg === 4) { mnem = 'smsw'; want = ['Ev']; } else if (reg === 6) { mnem = 'lmsw'; want = ['Ew']; } else return null; }
        else { mnem = ['sgdt', 'sidt', 'lgdt', 'lidt', 'smsw', null, 'lmsw', 'invlpg'][reg]; if (!mnem) return null; want = [reg === 4 || reg === 6 ? 'Ew' : reg === 7 ? 'Mb' : 'M']; }
      } else if (id === '9') { if (mod === 3) { if (reg === 7 && rep === 0xf3) { mnem = 'rdpid'; want = ['Rq']; usedRep = true; } else { mnem = reg === 6 ? 'rdrand' : reg === 7 ? 'rdseed' : null; want = ['Ev']; } } else { mnem = reg === 1 ? (st.W ? 'cmpxchg16b' : 'cmpxchg8b') : { 3: 'xrstors', 4: 'xsavec', 5: 'xsaves' }[reg]; want = [reg === 1 ? (st.W ? 'Mx' : 'Mq') : 'M']; if (mnem && reg !== 1 && st.W) mnem += '64'; } if (!mnem) return null; }
      else if (id === '12' || id === '13' || id === '14') { if (mod !== 3) return null; const n = { 12: [null, null, 'psrlw', null, 'psraw', null, 'psllw', null], 13: [null, null, 'psrld', null, 'psrad', null, 'pslld', null], 14: [null, null, 'psrlq', osz ? 'psrldq' : null, null, null, 'psllq', osz ? 'pslldq' : null] }[id][reg]; if (!n) return null; mnem = n; used66 = true; want = osz ? (st.vex ? ['H', 'U', 'Ib'] : ['U', 'Ib']) : ['N', 'Ib']; }
      else if (id === '15') {
        if (mod === 3) { if (rep === 0xf3 && x64 && reg < 4) { mnem = ['rdfsbase', 'rdgsbase', 'wrfsbase', 'wrgsbase'][reg]; want = ['Ey']; usedRep = true; } else if (rep === 0xf3 && reg === 5) { mnem = st.W ? 'incsspq' : 'incsspd'; want = ['Ey']; usedRep = true; } else { const n = { 5: 'lfence', 6: 'mfence', 7: 'sfence' }[reg]; if (!n || rep) return null; return done(n, []); } }
        else { mnem = (st.vex ? [null, null, 'vldmxcsr', 'vstmxcsr'] : osz ? [null, null, null, null, null, null, 'clwb', 'clflushopt'] : ['fxsave', 'fxrstor', 'ldmxcsr', 'stmxcsr', 'xsave', 'xrstor', 'xsaveopt', 'clflush'])[reg]; if (!mnem) return null; if (st.W && ['fxsave', 'fxrstor', 'xsave', 'xrstor', 'xsaveopt'].includes(mnem)) mnem += '64'; used66 = true; want = [reg === 2 || reg === 3 ? 'Md' : reg === 7 || (osz && reg === 6) ? 'Mb' : 'M']; }
      } else if (id === '16') { mnem = ['prefetchnta', 'prefetcht0', 'prefetcht1', 'prefetcht2'][reg]; if (!mnem || mod === 3) { mnem = 'nop'; want = ['Ev']; } else want = ops; } else if (id === 'p') { if (mod === 3) return null; mnem = ['prefetch', 'prefetchw', 'prefetchwt1'][reg] ?? 'prefetch'; want = ops; } else return null;
    } else [mnem, want] = parse(spec);
    names = want;

    // ---- string and accumulator instructions whose name carries the size
    const os = st.W ? 8 : osz ? 2 : 4;
    if (map === 1 && !st.vex) {
      if (['movs', 'cmps', 'stos', 'lods', 'scas', 'ins', 'outs'].includes(mnem) && !want.length) {
        const n = b & 1 ? (mnem === 'ins' || mnem === 'outs' ? Math.min(4, os) : os) : 1, A = asz ? (x64 ? 4 : 2) : x64 ? 8 : 4, di = { k: 'mem', base: regName(7, A), index: null, scale: 1, disp: 0, size: n, seg: 'es', str: true }, si = { k: 'mem', base: regName(6, A), index: null, scale: 1, disp: 0, size: n, seg: seg ?? 'ds', str: true }, acc = { k: 'reg', r: regName(0, n), size: n }, dx = { k: 'reg', r: 'dx', size: 2 };
        const ops = { movs: [di, si], cmps: [si, di], stos: [di, acc], lods: [acc, si], scas: [acc, di], ins: [di, dx], outs: [dx, si] }[mnem];
        const r = rep ? (mnem === 'cmps' || mnem === 'scas' ? (rep === 0xf3 ? 'repz ' : 'repnz ') : rep === 0xf3 ? 'rep ' : 'repnz ') : '';
        return done(r + mnem, ops, true);
      }
      if (b === 0x98) return done(st.W ? 'cdqe' : osz ? 'cbw' : 'cwde', []);
      if (b === 0x99) return done(st.W ? 'cqo' : osz ? 'cwd' : 'cdq', []);
      if (b === 0xcf) return done(st.W ? 'iretq' : osz ? 'iretw' : 'iret', []);
      if (b === 0xe3) mnem = x64 ? (asz ? 'jecxz' : 'jrcxz') : asz ? 'jcxz' : 'jecxz';
      if (b >= 0xb8 && b <= 0xbf && st.W) mnem = 'movabs';
      if (b === 0x9c || b === 0x9d) return done(mnem + (osz ? 'w' : ''), []);
      if (b === 0x60 || b === 0x61) return done(mnem + (osz ? 'w' : ''), []);
    }
    // names that depend on W or on the register form
    if (mnem.endsWith('?')) mnem = mnem.slice(0, -1) + (st.W ? 'q' : 'd');
    if (mnem.endsWith('!')) mnem = mnem.slice(0, -1) + (st.W ? 'd' : 's');
    if (map === 2 && (b === 0x12 || b === 0x16) && col === 0 && peekMod2() === 3) mnem = b === 0x12 ? 'movhlps' : 'movlhps';
    const vexInt = st.vex && ((map === 3 && b >= 0xf2 && b <= 0xf7) || (map === 4 && b === 0xf0));
    if (st.vex && !vexInt && mnem[0] !== 'v') mnem = `v${mnem}`;
    if (st.evex) { if (['vmovdqa', 'vmovdqu'].includes(mnem)) mnem = mnem === 'vmovdqu' && rep === 0xf2 ? (st.W ? 'vmovdqu16' : 'vmovdqu8') : `${mnem}${st.W ? 64 : 32}`; else if (['vpand', 'vpandn', 'vpor', 'vpxor'].includes(mnem)) mnem += st.W ? 'q' : 'd'; }

    // ---- operands
    const out = [];
    const V = st.L === 2 ? 64 : st.L === 1 ? 32 : 16;
    const xmm = (n, size) => ({ k: 'reg', r: `${size === 64 ? 'z' : size === 32 ? 'y' : 'x'}mm${n}`, size });
    const gp = (n, size) => ({ k: 'reg', r: regName(n, size, !!rex), size });
    let memOp = null;
    const mem = size => {
      needModrm();
      if (memOp) return { ...memOp, size };
      const A = asz ? (x64 ? 4 : 2) : x64 ? 8 : 4;
      let base = null, index = null, scale = 1, disp = 0, rip = false, dsz = mod === 1 ? 1 : mod === 2 ? (A === 2 ? 2 : 4) : 0;
      if (A === 2) {
        const [bb, ii] = [['bx', 'si'], ['bx', 'di'], ['bp', 'si'], ['bp', 'di'], ['si'], ['di'], ['bp'], ['bx']][rm];
        base = bb; index = ii ?? null; if (mod === 0 && rm === 6) { base = null; dsz = 2; }
      } else if (rm === 4) {
        const sib = u8(), bn = sib & 7, inx = ((sib >> 3) & 7) | st.X; scale = 1 << (sib >> 6);
        if (inx !== 4) index = regName(inx, A); else if (scale > 1 || (bn !== 4 && x64) || (bn !== 4 && !x64)) index = scale > 1 || bn !== 4 ? (A === 8 ? 'riz' : 'eiz') : null;
        if (bn === 5 && mod === 0) dsz = 4; else base = regName(bn | st.B, A);
        if (index === 'riz' || index === 'eiz') { if (bn === 5 && mod === 0 && scale === 1) index = null; }
      } else if (rm === 5 && mod === 0) { dsz = 4; if (x64) rip = true; } else base = regName(rm | st.B, A);
      if (dsz === 1) { if (p >= limit) throw CUT; disp = buf.readInt8(p); p += 1; } else if (dsz === 2) { if (p + 2 > limit) throw CUT; disp = base || index ? buf.readInt16LE(p) : buf.readUInt16LE(p); p += 2; } else if (dsz === 4) { if (p + 4 > limit) throw CUT; disp = buf.readInt32LE(p); p += 4; if (!base && !index && !rip && !x64) disp >>>= 0; }
      if (st.evex && dsz === 1) disp *= st.evex.b ? (st.W ? 8 : 4) : size || 1; // EVEX stores disp8 in units of the operand
      memOp = { k: 'mem', base, index, scale, disp, seg, rip, dsz };
      return { ...memOp, size };
    };
    const E = size => { needModrm(); return mod === 3 ? gp(rm | st.B, size) : mem(size); };
    const X = (regSize, memSize) => { needModrm(); return mod === 3 ? xmm(rm | st.B | (st.evex ? (st.X ? 16 : 0) : 0), regSize) : mem(memSize); };
    const imm = (n, signed) => { if (p + n > limit) throw CUT; const v = n === 1 ? (signed ? buf.readInt8(p) : buf[p]) : n === 2 ? (signed ? buf.readInt16LE(p) : buf.readUInt16LE(p)) : (signed ? buf.readInt32LE(p) : buf.readUInt32LE(p)); p += n; return v; };
    const immOf = (n, to) => { const v = imm(n, true); return { k: 'imm', v, size: to }; };
    let target = null;
    const lowMem = size => size;
    for (const o of names) {
      switch (o) {
        case 'Eb': out.push(E(1)); break; case 'Ew': out.push(E(2)); break; case 'Ed': out.push(E(4)); break; case 'Eq': out.push(E(osz && !st.W ? 2 : x64 ? 8 : 4)); break;
        case 'Ev': out.push(E(os)); break; case 'Ey': out.push(E(st.W ? 8 : 4)); break;
        case 'Gb': needModrm(); out.push(gp(reg | st.R, 1)); break; case 'Gw': needModrm(); out.push(gp(reg | st.R, 2)); break; case 'Gd': needModrm(); out.push(gp(reg | st.R, 4)); break; case 'Gv': needModrm(); out.push(gp(reg | st.R, os)); break; case 'Gy': needModrm(); out.push(gp(reg | st.R, st.W ? 8 : 4)); break;
        case 'By': out.push(gp(st.vvvv, st.W ? 8 : 4)); break;
        case 'M': needModrm(); if (mod === 3) return null; out.push(mem(st.vex || /^(movnt|v?lddqu|movntdqa)/.test(mnem) ? (mnem === 'movntq' ? 8 : V) : mnem === 'lea' ? 0 : mnem === 'movnti' ? (st.W ? 8 : 4) : mnem === 'movbe' ? os : 0)); break;
        case 'Mb': needModrm(); if (mod === 3) return null; out.push(mem(1)); break; case 'Md': needModrm(); if (mod === 3) return null; out.push(mem(4)); break; case 'Mq': needModrm(); if (mod === 3) return null; out.push(mem(8)); break; case 'Mx': needModrm(); if (mod === 3) return null; out.push(mem(16)); break;
        case 'Mp': needModrm(); if (mod === 3) return null; out.push(mem(st.W ? 10 : osz ? 4 : 6)); break;
        case 'Mvs': { needModrm(); if (mod === 3 || rm !== 4) return null; const m = mem(st.W ? 8 : 4); const sib = buf[start + (p - start) - (m.dsz ?? 0) - 1], ix = ((sib >> 3) & 7) | st.X, q = b & 1; m.index = `${(q && !st.W ? st.L : q || !st.W ? st.L : 0) ? 'y' : 'x'}mm${ix}`; out.push(m); break; }
        case 'Rq': needModrm(); if (map === 2 && b < 0x24) { out.push(gp(rm | st.B, x64 ? 8 : 4)); break; } out.push(gp(rm | st.B, x64 ? 8 : 4)); break;
        case 'Rdb': case 'Rdw': { needModrm(); out.push(mod === 3 ? gp(rm | st.B, 4) : mem(o === 'Rdb' ? 1 : 2)); break; }
        case 'Cd': needModrm(); out.push({ k: 'reg', r: `cr${reg | st.R}`, size: 8 }); break; case 'Dd': needModrm(); out.push({ k: 'reg', r: `${'db'}${reg | st.R}`, size: 8 }); break;
        case 'Sw': needModrm(); if (reg > 5) return null; out.push({ k: 'reg', r: SEG[reg], size: 2 }); if (out.length === 1) { const e = E(mod === 3 ? 4 : 2); out.push(e); names = null; } else if (mod !== 3) out[0] = mem(2); break;
        case 'Zq': out.push(gp((b & 7) | st.B, osz ? 2 : x64 ? 8 : 4)); break; case 'Zv': out.push(gp((b & 7) | st.B, os)); break; case 'Zb': out.push(gp((b & 7) | st.B, 1)); break;
        case 'AL': out.push({ k: 'reg', r: 'al', size: 1 }); break; case 'CL': out.push({ k: 'reg', r: 'cl', size: 1 }); break; case 'DX': out.push({ k: 'reg', r: 'dx', size: 2 }); break;
        case 'rA': out.push({ k: 'reg', r: regName(0, os), size: os }); break; case 'eA': out.push({ k: 'reg', r: osz ? 'ax' : 'eax', size: 4 }); break;
        case '1': out.push({ k: 'imm', v: 1, size: 1, one: true }); break;
        case 'es': case 'cs': case 'ss': case 'ds': case 'fs': case 'gs': out.push({ k: 'reg', r: o, size: 2 }); break;
        case 'Ib': out.push({ k: 'imm', v: imm(1, false), size: 1 }); break; case 'Iw': out.push({ k: 'imm', v: imm(2, false), size: 2 }); break;
        case 'Ibs': out.push(immOf(1, mnem === 'push' ? (x64 ? 8 : 4) : os)); break;
        case 'Iz': out.push(immOf(osz && !st.W ? 2 : 4, mnem === 'push' ? (x64 ? 8 : 4) : os)); break;
        case 'Iv': if (st.W) { if (p + 8 > limit) throw CUT; const v = buf.readBigUInt64LE(p); p += 8; out.push({ k: 'imm', v: v <= 9007199254740991n ? Number(v) : v, size: 8, wide: true }); } else out.push({ k: 'imm', v: imm(osz ? 2 : 4, false), size: os }); break;
        case 'Ob': case 'Ov': { const n = x64 ? (asz ? 4 : 8) : asz ? 2 : 4; if (p + n > limit) throw CUT; const v = n === 8 ? Number(buf.readBigUInt64LE(p)) : n === 4 ? buf.readUInt32LE(p) : buf.readUInt16LE(p); p += n; out.push({ k: 'mem', base: null, index: null, scale: 1, disp: v, seg: seg ?? 'ds', rip: false, abs: true, size: o === 'Ob' ? 1 : os }); break; }
        case 'Ap': { const off = imm(osz ? 2 : 4, false), s = imm(2, false); out.push({ k: 'far', s, off }); break; }
        case 'Jb': case 'Jz': { const d = o === 'Jb' ? imm(1, true) : imm(osz && !x64 ? 2 : 4, true); target = addr + (p - start) + d; if (!x64) target = osz ? target & 0xffff : target >>> 0; out.push({ k: 'rel', v: target }); break; }
        case 'V': needModrm(); out.push(xmm(reg | st.R | st.R2, V)); break; case 'Vx': needModrm(); out.push(xmm(reg | st.R | st.R2, 16)); break;
        case 'H': if (st.vex) out.push(xmm(st.vvvv, V)); break; case 'Hr': needModrm(); if (st.vex && mod === 3) out.push(xmm(st.vvvv, 16)); break;
        case 'U': needModrm(); if (mod !== 3) return null; out.push(xmm(rm | st.B, V)); break;
        case 'W': out.push(X(V, V)); break; case 'Wx': out.push(X(16, 16)); break; case 'Wss': out.push(X(16, 4)); break; case 'Wsd': out.push(X(16, 8)); break; case 'Wq': out.push(X(16, 8)); break; case 'Wdd': out.push(X(V, V === 16 ? 8 : V)); break; case 'Wh': out.push(X(V === 16 ? 16 : V / 2, V / 2)); break; case 'W4': out.push(X(16, V / 4)); break; case 'W8': out.push(X(16, V / 8)); break; case 'Wfs': out.push(X(16, st.W ? 8 : 4)); break; case 'Wb': out.push(X(16, 1)); break; case 'Ww': out.push(X(16, 2)); break;
        case 'X0': out.push(xmm(0, 16)); break; case 'L': out.push(xmm(imm(1, false) >> 4, V)); break;
        case 'P': needModrm(); out.push({ k: 'reg', r: `mm${reg}`, size: 8 }); break; case 'N': needModrm(); if (mod !== 3) return null; out.push({ k: 'reg', r: `mm${rm}`, size: 8 }); break;
        case 'Qq': case 'Qd': needModrm(); out.push(mod === 3 ? { k: 'reg', r: `mm${rm}`, size: 8 } : mem(o === 'Qd' ? 4 : 8)); break;
        default: return null;
      }
      if (names === null) break;
    }
    void lowMem;
    // scalar forms always print xmm registers
    if (/s[sd]$/.test(mnem) && /^v?(mov|add|sub|mul|div|min|max|sqrt|rcp|rsqrt|cmp|ucomi|comi|round|cvt|f)/.test(mnem) && st.L) for (const o of out) if (o.k === 'reg' && /^y/.test(o.r)) { o.r = `x${o.r.slice(1)}`; o.size = 16; }
    if (/^v?cvt(t)?s[sd]2si$/.test(mnem) || /^v?u?comis[sd]$/.test(mnem)) for (const o of out) if (o.k === 'reg' && /^y/.test(o.r)) o.r = `x${o.r.slice(1)}`;
    if (/^v?cmp(ps|pd|ss|sd)$/.test(mnem)) { const i = out[out.length - 1]; if (i.k === 'imm' && i.v < (st.vex ? 32 : 8)) { out.pop(); mnem = mnem.replace('cmp', `cmp${CMPP[i.v]}`); } }
    if (/^v?pclmulqdq$/.test(mnem)) { const i = out[out.length - 1], n = { 0: 'lqlq', 1: 'hqlq', 16: 'lqhq', 17: 'hqhq' }[i.v]; if (n) { out.pop(); mnem = mnem.replace('pclmulqdq', `pclmul${n}dq`); } }
    if (map === 1 && b === 0x90) mnem = mnem === 'xchg' ? 'xchg' : mnem;
    return done(mnem, out, usedRep, target);

    function peekMod2() { return modrm >= 0 ? mod : peekMod(); }
    function evexGuess() {
      // Length is certain (modrm, disp8 or disp32, an immediate in map 0F3A); the name is not known here.
      needModrm(); const ops = []; if (mod !== 3) ops.push(memLen());
      if (map === 4 || (map === 2 && [0x70, 0x71, 0x72, 0x73, 0xc2, 0xc4, 0xc5, 0xc6].includes(b))) u8();
      return done(`evex_${['', '', '0f', '0f38', '0f3a', 'map5', 'map6'][map]}_${b.toString(16).padStart(2, '0')}`, [], true, null, true);
    }
    function memLen() { if (rm === 4) { const sib = u8(); if (mod === 0 && (sib & 7) === 5) p += 4; } else if (mod === 0 && rm === 5) p += 4; if (mod === 1) p += 1; if (mod === 2) p += 4; if (p > limit) throw CUT; return { k: 'mem' }; }
    function x87() {
      const sti = { k: 'reg', r: `st(${rm})`, size: 10 }, st0 = { k: 'reg', r: 'st', size: 10 }, A = ['fadd', 'fmul', 'fcom', 'fcomp', 'fsub', 'fsubr', 'fdiv', 'fdivr'];
      const m = size => { const A2 = asz ? (x64 ? 4 : 2) : x64 ? 8 : 4; void A2; return size; };
      const memory = (n, size) => (n ? done(n, [mem2(m(size))]) : null);
      if (mod !== 3) switch (b) {
        case 0xd8: return memory(A[reg], 4); case 0xdc: return memory(A[reg], 8); case 0xda: return memory(A[reg].replace('f', 'fi'), 4); case 0xde: return memory(A[reg].replace('f', 'fi'), 2);
        case 0xd9: return memory(['fld', null, 'fst', 'fstp', 'fldenv', 'fldcw', 'fnstenv', 'fnstcw'][reg], reg < 4 ? 4 : reg & 1 ? 2 : 0);
        case 0xdb: return memory(['fild', 'fisttp', 'fist', 'fistp', null, 'fld', null, 'fstp'][reg], reg < 4 ? 4 : 10);
        case 0xdd: return memory(['fld', 'fisttp', 'fst', 'fstp', 'frstor', null, 'fnsave', 'fnstsw'][reg], reg < 4 ? 8 : reg === 7 ? 2 : 0);
        case 0xdf: return memory(['fild', 'fisttp', 'fist', 'fistp', 'fbld', 'fild', 'fbstp', 'fistp'][reg], reg < 4 ? 2 : reg & 1 ? 8 : 10);
        default: return null;
      }
      switch (b) {
        case 0xd8: return done(A[reg], [st0, sti]);
        case 0xd9: if (reg === 0) return done('fld', [sti]); if (reg === 1) return done('fxch', [sti]); { const n = { 0xd0: 'fnop', 0xe0: 'fchs', 0xe1: 'fabs', 0xe4: 'ftst', 0xe5: 'fxam', 0xe8: 'fld1', 0xe9: 'fldl2t', 0xea: 'fldl2e', 0xeb: 'fldpi', 0xec: 'fldlg2', 0xed: 'fldln2', 0xee: 'fldz', 0xf0: 'f2xm1', 0xf1: 'fyl2x', 0xf2: 'fptan', 0xf3: 'fpatan', 0xf4: 'fxtract', 0xf5: 'fprem1', 0xf6: 'fdecstp', 0xf7: 'fincstp', 0xf8: 'fprem', 0xf9: 'fyl2xp1', 0xfa: 'fsqrt', 0xfb: 'fsincos', 0xfc: 'frndint', 0xfd: 'fscale', 0xfe: 'fsin', 0xff: 'fcos' }[modrm]; return n ? done(n, []) : null; }
        case 0xda: if (reg < 4) return done(['fcmovb', 'fcmove', 'fcmovbe', 'fcmovu'][reg], [st0, sti]); return modrm === 0xe9 ? done('fucompp', []) : null;
        case 0xdb: if (reg < 4) return done(['fcmovnb', 'fcmovne', 'fcmovnbe', 'fcmovnu'][reg], [st0, sti]); if (modrm === 0xe2) return done('fnclex', []); if (modrm === 0xe3) return done('fninit', []); return reg === 5 ? done('fucomi', [st0, sti]) : reg === 6 ? done('fcomi', [st0, sti]) : null;
        case 0xdc: return reg === 2 || reg === 3 ? null : done(['fadd', 'fmul', null, null, 'fsubr', 'fsub', 'fdivr', 'fdiv'][reg], [sti, st0]);
        case 0xdd: { const n = ['ffree', null, 'fst', 'fstp', 'fucom', 'fucomp'][reg]; return n ? done(n, [sti]) : null; }
        case 0xde: if (modrm === 0xd9) return done('fcompp', []); return reg === 2 || reg === 3 ? null : done(['faddp', 'fmulp', null, null, 'fsubrp', 'fsubp', 'fdivrp', 'fdivp'][reg], [sti, st0]);
        case 0xdf: if (modrm === 0xe0) return done('fnstsw', [{ k: 'reg', r: 'ax', size: 2 }]); return reg === 5 ? done('fucomip', [st0, sti]) : reg === 6 ? done('fcomip', [st0, sti]) : null;
      }
      return null;
    }
    function mem2(size) {
      const A = asz ? (x64 ? 4 : 2) : x64 ? 8 : 4; let base = null, index = null, scale = 1, disp = 0, rip = false, dsz = mod === 1 ? 1 : mod === 2 ? 4 : 0;
      if (A === 2) return { k: 'mem', base: null, index: null, scale: 1, disp: 0, size, seg };
      if (rm === 4) { const sib = u8(), bn = sib & 7, inx = ((sib >> 3) & 7) | st.X; scale = 1 << (sib >> 6); if (inx !== 4) index = regName(inx, A); if (bn === 5 && mod === 0) dsz = 4; else base = regName(bn | st.B, A); } else if (rm === 5 && mod === 0) { dsz = 4; if (x64) rip = true; } else base = regName(rm | st.B, A);
      if (p + dsz > limit) throw CUT;
      if (dsz === 1) disp = buf.readInt8(p); else if (dsz === 4) { disp = buf.readInt32LE(p); if (!base && !index && !rip && !x64) disp >>>= 0; }
      p += dsz; return { k: 'mem', base, index, scale, disp, seg, rip, size };
    }
    function done(name, ops, repUsed = false, to = null, unsure = false) {
      const size = p - start;
      for (const o of ops) if (o.rip) o.addr = addr + size + o.disp; else if (o.k === 'mem' && !o.base && !o.index) o.addr = o.disp;
      let pre = lock ? 'lock ' : '';
      if (rep && !repUsed && !st.vex && !used66 && map === 1) { if (rep === 0xf2 && /^(call|jmp|ret|j[a-z]+)$/.test(name)) pre += 'bnd '; else if (rep === 0xf3 && name === 'ret') pre += 'repz '; else if (lock || b === 0x86 || b === 0x87 || b === 0x88 || b === 0x89 || b === 0xc6 || b === 0xc7) pre = `${rep === 0xf2 ? 'xacquire ' : 'xrelease '}${pre}`; }
      const base = name.replace(/^(rep\w*|lock) /, ''), i = { addr, size, mnem: pre + name, ops, flow: null, target: to };
      if (unsure) i.unsure = true;
      if (st.evex) i.evex = st.evex;
      if (base === 'call') i.flow = 'call'; else if (base === 'jmp' || base === 'jmpf') i.flow = 'jmp'; else if (/^(j|loop)/.test(base)) i.flow = 'jcc'; else if (/^(ret|iret|sysret|sysexit)/.test(base)) i.flow = 'ret'; else if (base === 'ud2' || base === 'hlt') i.flow = 'stop'; else if (base === 'int3') i.flow = 'trap';
      return i;
    }
  } catch (e) { if (e === CUT) return null; throw e; }
}
const CUT = new RangeError('instruction cut short');

const wide = v => (v < 0 ? `0x${BigInt.asUintN(64, BigInt(v)).toString(16)}` : hx(v));
/** Text of one instruction. name(addr) may return a symbol; reloc {mem, imm} fills in what the linker will; full:true always prints operand sizes like objdump does. */
export function textX86(i, { name, full = false, reloc = null } = {}) {
  const sized = i.ops.some(o => o.k === 'reg' && !/^(cl|dx|al)$/.test(o.r)) && !/^(movzx|movsx|movsxd|cvt|vcvt|pmov|vpmov|call|jmp|crc32|bt)/.test(i.mnem);
  const ops = i.ops.map(o => {
    if (o.k === 'reg') return o.r;
    if (o.k === 'imm') { if (o.one) return '1'; if (reloc?.imm) return `offset ${reloc.imm}`; if (o.v < 0 && (full || o.v < -4096)) { const v = o.size === 8 ? BigInt.asUintN(64, BigInt(o.v)) : o.v >>> 0; return `0x${(o.size === 2 ? Number(v) & 0xffff : o.size === 1 ? Number(v) & 0xff : v).toString(16)}`; } return hx(o.v); }
    if (o.k === 'rel') return reloc?.mem ?? name?.(o.v) ?? hx(o.v);
    if (o.k === 'far') return `0x${o.s.toString(16)}:0x${o.off.toString(16)}`;
    const size = full || !sized ? PTR[o.size] ?? '' : '', sg = o.seg && (o.str || o.abs || o.seg === 'fs' || o.seg === 'gs') ? `${o.seg}:` : '';
    if (reloc?.mem) return `${size}${sg}[${[o.base === 'rip' ? null : o.base, o.index ? `${o.index}*${o.scale}` : null, reloc.mem].filter(Boolean).join('+')}]`;
    if (o.addr !== undefined && !o.base && !o.index && !o.str) { const n = !full && name?.(o.addr); return n ? `${size}[${n}]` : o.rip ? (full ? `${size}${sg}[rip+${wide(o.disp)}]` : `${size}[${hx(o.addr)}]`) : (full ? `${size}${sg || 'ds:'}${wide(o.disp)}` : `${size}${o.seg === 'ds' ? '' : sg}[${hx(o.disp >>> 0 === o.disp ? o.disp : o.disp >>> 0)}]`); }
    let s = o.base ?? '';
    if (o.index) s += `${s ? '+' : ''}${o.index}*${o.scale}`;
    if (o.disp || (full && o.dsz)) s += o.disp < 0 ? hx(o.disp) : `${s ? '+' : ''}${hx(o.disp)}`;
    return `${size}${sg}[${s}]`;
  });
  return ops.length ? `${i.mnem} ${ops.join(full ? ',' : ', ')}` : i.mnem;
}
