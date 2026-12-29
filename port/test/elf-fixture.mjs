// Writes ELF object files for the tests, from machine code typed in as hex, so no binary has to be in the repository.
const pad = (b, n) => Buffer.concat([b, Buffer.alloc((n - (b.length % n)) % n)]);

/**
 * functions: { name: { code: 'f30f1efa …', relocs: [[offset, type, symbol, addend]], local } }
 * data: { name: Buffer } go to .rodata, each with a local symbol. Undefined symbols are added by themselves.
 */
export function buildObject({ machine = 62, functions, data = {}, align = 16 }) {
  const names = [Buffer.from([0])]; let nl = 1; const str = s => { const at = nl, b = Buffer.from(`${s}\0`); names.push(b); nl += b.length; return at; };
  let text = Buffer.alloc(0), ro = Buffer.alloc(0); const syms = [[0, 0, 0, 0, 0]], index = new Map(), rel = [];
  const define = (n, info, shndx, value, size) => { index.set(n, syms.length); syms.push([str(n), info, shndx, value, size]); };
  for (const [n, b] of Object.entries(data)) { ro = pad(ro, 4); define(n, 1, 2, ro.length, b.length); ro = Buffer.concat([ro, b]); }
  const placed = Object.entries(functions).map(([n, f]) => { const code = Buffer.from(f.code.replace(/\s+/g, ''), 'hex'); text = Buffer.concat([text, Buffer.alloc((align - (text.length % align)) % align, machine === 62 ? 0x90 : 0)]); const at = text.length; text = Buffer.concat([text, code]); return { n, f, at, size: code.length }; });
  const order = [...placed].sort((a, b) => Number(!!b.f.local) - Number(!!a.f.local)); for (const p of order.filter(p => p.f.local)) define(p.n, 2, 1, p.at, p.size);
  const locals = syms.length; for (const p of order.filter(p => !p.f.local)) define(p.n, 0x12, 1, p.at, p.size);
  for (const p of placed) for (const [at, type, sym, addend = 0] of p.f.relocs ?? []) { if (!index.has(sym)) define(sym, 0x10, 0, 0, 0); rel.push([p.at + at, type, index.get(sym), addend]); }
  const sym = Buffer.alloc(syms.length * 24); syms.forEach(([n, info, sh, v, size], i) => { const o = i * 24; sym.writeUInt32LE(n, o); sym[o + 4] = info; sym.writeUInt16LE(sh, o + 6); sym.writeBigUInt64LE(BigInt(v), o + 8); sym.writeBigUInt64LE(BigInt(size), o + 16); });
  const rela = Buffer.alloc(rel.length * 24); rel.forEach(([at, type, s, add], i) => { const o = i * 24; rela.writeBigUInt64LE(BigInt(at), o); rela.writeUInt32LE(type, o + 8); rela.writeUInt32LE(s, o + 12); rela.writeBigInt64LE(BigInt(add), o + 16); });
  const shstr = Buffer.from('\0.text\0.rodata\0.symtab\0.strtab\0.rela.text\0.shstrtab\0'), nm = s => shstr.indexOf(`${s}\0`);
  const parts = [[nm('.text'), 1, 6, text, 0, 0, 16, 0], [nm('.rodata'), 1, 2, ro, 0, 0, 4, 0], [nm('.symtab'), 2, 0, sym, 4, locals, 8, 24], [nm('.strtab'), 3, 0, Buffer.concat(names), 0, 0, 1, 0], [nm('.rela.text'), 4, 0x40, rela, 3, 1, 8, 24], [nm('.shstrtab'), 3, 0, shstr, 0, 0, 1, 0]];
  const body = [], heads = [Buffer.alloc(64)]; let at = 64;
  for (const [n, type, flags, b, link, info, al, ent] of parts) { const h = Buffer.alloc(64); h.writeUInt32LE(n, 0); h.writeUInt32LE(type, 4); h.writeBigUInt64LE(BigInt(flags), 8); h.writeBigUInt64LE(BigInt(at), 24); h.writeBigUInt64LE(BigInt(b.length), 32); h.writeUInt32LE(link, 40); h.writeUInt32LE(info, 44); h.writeBigUInt64LE(BigInt(al), 48); h.writeBigUInt64LE(BigInt(ent), 56); heads.push(h); const p = pad(b, 16); body.push(p); at += p.length; }
  const e = Buffer.alloc(64); Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(e); e.writeUInt16LE(1, 16); e.writeUInt16LE(machine, 18); e.writeUInt32LE(1, 20); e.writeBigUInt64LE(BigInt(at), 40); e.writeUInt16LE(64, 52); e.writeUInt16LE(64, 58); e.writeUInt16LE(heads.length, 60); e.writeUInt16LE(6, 62);
  return Buffer.concat([e, ...body, ...heads]);
}

/**
 * int spawn(float x) { if (count >= 32) { sink("too many", 1); return -1; } … enemies[count].health = 100; return count++; }
 * and its caller. `health`, `text` and `call` change the source; `sign` swaps the signed jump for the unsigned one.
 */
export const game = ({ health = 100, text = 'too many', call = 'sink', sign = false, swap = false, data = {} } = {}) => buildObject({
  data: { ...data, '.LC0': Buffer.from(`${text}\0`), '.LC1': Buffer.from([0, 0, 0, 0x3f]) },
  functions: {
    spawn: { code: `f30f1efa 8b1500000000 83fa1f ${sign ? '77' : '7f'}2f 4863ca 488d0500000000 48c1e105 4801c8 ${swap ? `c7400c${health.toString(16).padStart(2, '0')}000000 c7400400000000` : `c7400400000000 c7400c${health.toString(16).padStart(2, '0')}000000`} f30f1100 8d4201 890500000000 89d0 c3 4883ec08 be01000000 488d3d00000000 e800000000 b8ffffffff 4883c408 c3`, relocs: [[6, 2, 'count', -4], [0x15, 2, 'enemies', -4], [0x37, 2, 'count', -4], [0x4a, 2, '.LC0', -4], [0x4f, 4, call, -4]] },
    wave: { code: '53 bb03000000 f30f100500000000 e800000000 83eb01 75ee 5b c3', relocs: [[0xa, 2, '.LC1', -4], [0xf, 4, 'spawn', -4]] },
    leaf: { code: '8d0437 c3', local: true },
  },
});
