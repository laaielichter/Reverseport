import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir, buildPe } from './helpers.mjs';
import { demangle, classesTool } from '../src/demangle.mjs';

const text = name => demangle(name).demangled;
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
async function write(name, data) { const dir = await tempDir('rp-classes-'); const file = path.join(dir, name); await fs.writeFile(file, data); return file; }

// ------------------------------------------------------------------------------------------------ fixtures
/**
 * MSVC RTTI for: struct game::Entity; class game::Player : Entity; struct game::Drawable; class game::Sprite : Player, Drawable.
 * Each class gets a type descriptor, base class descriptors, base class array, hierarchy descriptor, complete
 * object locator and a vtable whose slot -1 points at the locator.
 */
function buildMsvcRtti(rva0, { is64, imageBase }) {
  const ptr = is64 ? 8 : 4, ref = rva => (is64 ? rva : imageBase + rva);
  // chain: the class's bases depth-first as [class index, numContainedBases]
  const classes = [
    { name: '.?AUEntity@game@@', chain: [] },
    { name: '.?AVPlayer@game@@', chain: [[0, 0]] },
    { name: '.?AUDrawable@game@@', chain: [] },
    { name: '.?AVSprite@game@@', chain: [[1, 1], [0, 0], [2, 0]] },
  ];
  const off = {};
  let pos = 0;
  const take = (key, size, align) => { pos = Math.ceil(pos / align) * align; off[key] = pos; pos += size; };
  classes.forEach((c, i) => {
    c.all = [[i, c.chain.length], ...c.chain];
    take(`td${i}`, 2 * ptr + c.name.length + 1, 8);
    c.all.forEach((_, j) => take(`bcd${i}_${j}`, 28, 4));
    take(`bca${i}`, 4 * c.all.length, 4); take(`chd${i}`, 16, 4); take(`col${i}`, is64 ? 24 : 20, 4); take(`vt${i}`, ptr * 3, 8);
  });
  const data = Buffer.alloc(Math.ceil(pos / 8) * 8);
  const at = key => ref(rva0 + off[key]);
  classes.forEach((c, i) => {
    data.write(c.name, off[`td${i}`] + 2 * ptr, 'latin1');
    c.all.forEach(([base, contained], j) => {
      const o = off[`bcd${i}_${j}`];
      data.writeUInt32LE(at(`td${base}`), o); data.writeUInt32LE(contained, o + 4); data.writeInt32LE(-1, o + 12); data.writeUInt32LE(at(`chd${base}`), o + 24);
      data.writeUInt32LE(at(`bcd${i}_${j}`), off[`bca${i}`] + 4 * j);
    });
    data.writeUInt32LE(c.all.length, off[`chd${i}`] + 8); data.writeUInt32LE(at(`bca${i}`), off[`chd${i}`] + 12);
    const col = off[`col${i}`];
    data.writeUInt32LE(is64 ? 1 : 0, col); data.writeUInt32LE(at(`td${i}`), col + 12); data.writeUInt32LE(at(`chd${i}`), col + 16);
    if (is64) { data.writeUInt32LE(rva0 + col, col + 20); data.writeBigUInt64LE(BigInt(imageBase) + BigInt(rva0 + col), off[`vt${i}`]); } else data.writeUInt32LE(imageBase + rva0 + col, off[`vt${i}`]);
  });
  return { data, vtable: i => `0x${(imageBase + rva0 + off[`vt${i}`] + ptr).toString(16)}`, nameOffset: i => off[`td${i}`] + 2 * ptr };
}

/** Minimal PE32+ with a .text and a .rdata section (file alignment 0x200, section alignment 0x1000). */
function buildPe64(rdata, imageBase = 0x140000000) {
  const head = Buffer.alloc(0x400);
  head.write('MZ'); head.writeUInt32LE(0x80, 0x3c); head.write('PE\0\0', 0x80, 'latin1');
  const coff = 0x84, opt = coff + 20, sec = opt + 240;
  head.writeUInt16LE(0x8664, coff); head.writeUInt16LE(2, coff + 2); head.writeUInt16LE(240, coff + 16);
  head.writeUInt16LE(0x20b, opt); head.writeBigUInt64LE(BigInt(imageBase), opt + 24); head.writeUInt32LE(0x1000, opt + 32); head.writeUInt32LE(0x200, opt + 36); head.writeUInt32LE(16, opt + 108);
  const rawSize = Math.ceil(rdata.length / 0x200) * 0x200;
  const section = (i, name, vsize, va, size, raw, flags) => { const h = sec + i * 40; head.write(name, h, 'latin1'); head.writeUInt32LE(vsize, h + 8); head.writeUInt32LE(va, h + 12); head.writeUInt32LE(size, h + 16); head.writeUInt32LE(raw, h + 20); head.writeUInt32LE(flags, h + 36); };
  section(0, '.text', 0x200, 0x1000, 0x200, 0x400, 0x60000020);
  section(1, '.rdata', rdata.length, 0x2000, rawSize, 0x600, 0x40000040);
  return Buffer.concat([head, Buffer.alloc(0x200, 0xcc), rdata, Buffer.alloc(rawSize - rdata.length)]);
}

/** ELF64 little-endian with real section addresses. sections: [{ name, type, flags, addr, data, link: 'name' }]. */
function buildElf64(sections, { type = 2, machine = 62, sectionHeaders = true } = {}) {
  const all = [{ name: '', type: 0, data: Buffer.alloc(0) }, ...sections];
  const names = [];
  let nameLen = 0;
  for (const s of [...all, { name: '.shstrtab' }]) { s.nameOff = nameLen; const b = Buffer.from(`${s.name}\0`); names.push(b); nameLen += b.length; }
  all.push({ name: '.shstrtab', type: 3, data: Buffer.concat(names), nameOff: nameLen - '.shstrtab\0'.length });
  let off = 64;
  const blobs = [];
  for (const s of all) { const pad = (8 - (off % 8)) % 8; blobs.push(Buffer.alloc(pad)); off += pad; s.offset = off; blobs.push(s.data); off += s.data.length; }
  const pad = (8 - (off % 8)) % 8; blobs.push(Buffer.alloc(pad)); off += pad;
  const head = Buffer.alloc(64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]).copy(head);
  head.writeUInt16LE(type, 16); head.writeUInt16LE(machine, 18); head.writeUInt32LE(1, 20);
  if (sectionHeaders) { head.writeBigUInt64LE(BigInt(off), 40); head.writeUInt16LE(64, 58); head.writeUInt16LE(all.length, 60); head.writeUInt16LE(all.length - 1, 62); }
  head.writeUInt16LE(64, 52);
  const table = Buffer.alloc(sectionHeaders ? all.length * 64 : 0);
  if (sectionHeaders) all.forEach((s, i) => {
    const h = i * 64;
    table.writeUInt32LE(s.nameOff, h); table.writeUInt32LE(s.type ?? 1, h + 4); table.writeBigUInt64LE(BigInt(s.flags ?? 0), h + 8); table.writeBigUInt64LE(BigInt(s.addr ?? 0), h + 16);
    table.writeBigUInt64LE(BigInt(s.offset), h + 24); table.writeBigUInt64LE(BigInt(s.data.length), h + 32); table.writeUInt32LE(s.link ? all.findIndex(x => x.name === s.link) : 0, h + 40);
  });
  return Buffer.concat([head, ...blobs, table]);
}

const CLASS_VT = '_ZTVN10__cxxabiv117__class_type_infoE', SI_VT = '_ZTVN10__cxxabiv120__si_class_type_infoE', VMI_VT = '_ZTVN10__cxxabiv121__vmi_class_type_infoE';

/**
 * Itanium typeinfo for game::Entity, game::Player : Entity, game::Drawable, game::Sprite : Player, Drawable and
 * game::Boss : ext::Base (a base in another library). pie: pointers are zero on disk and come from .rela.dyn.
 */
function buildTypeinfoElf({ pie = false, sectionHeaders = true, typeNames = ['N4game6EntityE', 'N4game6PlayerE', 'N4game8DrawableE', 'N4game6SpriteE', 'N4game4BossE'] } = {}) {
  const rodataAddr = 0x400200, dataAddr = 0x401000;
  const nameAddr = [];
  let rodata = Buffer.alloc(0);
  for (const n of typeNames) { nameAddr.push(rodataAddr + rodata.length); rodata = Buffer.concat([rodata, Buffer.from(`${n}\0`)]); }
  // symbols: [name, value]; undefined (value 0) in the PIE variant, as when libstdc++ provides them
  const symbols = [[CLASS_VT, pie ? 0 : 0x500000], [SI_VT, pie ? 0 : 0x500100], [VMI_VT, pie ? 0 : 0x500200], ['_ZTIN3ext4BaseE', 0], ['_ZTVN4game6PlayerE', 0x401800]];
  let strtab = Buffer.from('\0');
  const symtab = [Buffer.alloc(24)];
  for (const [name, value] of symbols) { const s = Buffer.alloc(24); s.writeUInt32LE(strtab.length, 0); s[4] = 0x11; s.writeBigUInt64LE(BigInt(value), 8); symtab.push(s); strtab = Buffer.concat([strtab, Buffer.from(`${name}\0`)]); }
  const record = { Entity: 0, Player: 16, Drawable: 40, Sprite: 56, Boss: 112 }; // offsets inside .data.rel.ro
  const data = Buffer.alloc(136), rela = [];
  const relocation = (offset, symbol, kind, addend) => { const r = Buffer.alloc(24); r.writeBigUInt64LE(BigInt(dataAddr + offset), 0); r.writeUInt32LE(kind, 8); r.writeUInt32LE(symbol, 12); r.writeBigInt64LE(BigInt(addend), 16); rela.push(r); };
  const pointer = (offset, value) => { if (pie) relocation(offset, 0, 8, value); else data.writeBigUInt64LE(BigInt(value), offset); }; // R_X86_64_RELATIVE
  const vptr = (offset, symbolIndex) => { if (pie) relocation(offset, symbolIndex, 1, 16); else pointer(offset, symbols[symbolIndex - 1][1] + 16); }; // R_X86_64_64
  vptr(record.Entity, 1); pointer(record.Entity + 8, nameAddr[0]);
  vptr(record.Player, 2); pointer(record.Player + 8, nameAddr[1]); pointer(record.Player + 16, dataAddr + record.Entity);
  vptr(record.Drawable, 1); pointer(record.Drawable + 8, nameAddr[2]);
  vptr(record.Sprite, 3); pointer(record.Sprite + 8, nameAddr[3]);
  data.writeUInt32LE(0, record.Sprite + 16); data.writeUInt32LE(2, record.Sprite + 20); // flags, base count
  pointer(record.Sprite + 24, dataAddr + record.Player); data.writeBigUInt64LE(2n, record.Sprite + 32);
  pointer(record.Sprite + 40, dataAddr + record.Drawable); data.writeBigUInt64LE(0x802n, record.Sprite + 48);
  vptr(record.Boss, 2); pointer(record.Boss + 8, nameAddr[4]);
  relocation(record.Boss + 16, 4, 1, 0); // the base's typeinfo lives in another library
  if (!pie) rela.pop(); // a non-PIE fixture has no relocations: the external base stays unresolved
  const sections = [
    { name: '.rodata', flags: 2, addr: rodataAddr, data: rodata },
    { name: '.data.rel.ro', flags: 3, addr: dataAddr, data },
    { name: '.dynstr', type: 3, data: strtab },
    { name: '.dynsym', type: 11, link: '.dynstr', data: Buffer.concat(symtab) },
    ...(pie ? [{ name: '.rela.dyn', type: 4, link: '.dynsym', data: Buffer.concat(rela) }] : []),
  ];
  return buildElf64(sections, { type: pie ? 3 : 2, sectionHeaders });
}

// ------------------------------------------------------------------------------------------------ demangle
test('Itanium: nested names, constructors, operators, cv-qualifiers and parameter lists', () => {
  assert.equal(text('_ZN3foo3BarC1Ev'), 'foo::Bar::Bar()');
  assert.equal(text('_ZN3foo3BarD0Ev'), 'foo::Bar::~Bar()');
  assert.equal(text('_ZNK3foo3Bar3getEi'), 'foo::Bar::get(int) const');
  assert.equal(text('_ZN3FooplERKS_'), 'Foo::operator+(Foo const&)');
  assert.equal(text('_ZN6engine4core6PlayerpLEi'), 'engine::core::Player::operator+=(int)');
  assert.equal(text('_ZNK6engine4core6PlayercvbEv'), 'engine::core::Player::operator bool() const');
  assert.equal(text('_ZN6engine4core6PlayernwEm'), 'engine::core::Player::operator new(unsigned long)');
  assert.equal(text('_Z1fPFivE'), 'f(int (*)())');
  assert.equal(text('_Z8callbackPFiiPKcEMN6engine4core6PlayerEFvfEMS5_iRA4_Ki'), 'callback(int (*)(int, char const*), void (engine::core::Player::*)(float), int engine::core::Player::*, int const (&)[4])');
  assert.equal(text('_ZSt4cout'), 'std::cout');
  assert.equal(text('__ZN3foo3BarC1Ev'), 'foo::Bar::Bar()', 'Mach-O adds one more underscore');
  assert.deepEqual(demangle('_ZN3foo3BarC1Ev'), { name: '_ZN3foo3BarC1Ev', scheme: 'itanium', demangled: 'foo::Bar::Bar()', kind: 'function' });
  assert.deepEqual(demangle('main'), { name: 'main', scheme: null, demangled: 'main' });
});

test('Itanium: templates, literals, substitutions and template parameters', () => {
  assert.equal(text('_Z5maxOfIiET_S0_S0_'), 'int maxOf<int>(int, int)');
  assert.equal(text('_ZNK6engine4core5ArrayIiLi5EE3getEi'), 'engine::core::Array<int, 5>::get(int) const');
  assert.equal(text('_ZN6engine4core5ArrayIiLi5EE4castIdEET_S4_i'), 'double engine::core::Array<int, 5>::cast<double>(double, int)');
  assert.equal(text('_ZNSt6vectorIiSaIiEE9push_backERKi'), 'std::vector<int, std::allocator<int>>::push_back(int const&)');
  assert.equal(text('_Z1fSsSt6vectorISsSaISsEE'), 'f(std::string, std::vector<std::string, std::allocator<std::string>>)');
  assert.equal(text('_Z1gILb1ELin3EEvv'), 'void g<true, -3>()');
  assert.equal(text('_ZN12_GLOBAL__N_16Hidden6updateEf'), '(anonymous namespace)::Hidden::update(float)');
  assert.equal(text('_Z3fooIJidEEvDpT_'), 'void foo<int, double>(int, double)');
  assert.equal(demangle('_Z3fooIJidEEvDpRT_').partial, true, 'a pattern over a pack is not expanded');
});

test('Itanium: special names (vtable, typeinfo, thunks, guard variables)', () => {
  assert.deepEqual(demangle('_ZTVN3foo3BarE'), { name: '_ZTVN3foo3BarE', scheme: 'itanium', demangled: 'vtable for foo::Bar', kind: 'vtable', className: 'foo::Bar' });
  assert.equal(text('_ZTI3Foo'), 'typeinfo for Foo');
  assert.equal(demangle('_ZTSN3foo3BarE').kind, 'typeinfo-name');
  assert.equal(text('_ZTSN3foo3BarE'), 'typeinfo name for foo::Bar');
  assert.equal(text('_ZThn8_N3Foo3barEv'), 'non-virtual thunk to Foo::bar()');
  assert.equal(text('_ZTv0_n24_N3Foo3barEv'), 'virtual thunk to Foo::bar()');
  assert.equal(text('_ZGVZ4mainE1x'), 'guard variable for main::x');
  assert.equal(text('_ZZN6engine4core6Player6updateEfE1p'), 'engine::core::Player::update(float)::p');
  assert.equal(text('_ZN3foo3barEv.cold'), 'foo::bar() [clone .cold]');
  assert.equal(text('_ZNSt9exceptionD2Ev@@GLIBCXX_3.4'), 'std::exception::~exception()');
});

test('Itanium: what is not understood comes back partial, never as a confident answer', () => {
  const expr = demangle('_ZN3foo3barIXadL_Z1xEEEEvv'); // template argument is an expression
  assert.equal(expr.partial, true);
  assert.equal(expr.scheme, 'itanium');
  assert.equal(demangle('_ZN3foo3Bar').partial, true);
  assert.equal(demangle('_ZN3foo3BarC1Evjunk!').partial, true);
  assert.equal(demangle('_ZN3foo3BarC1Evjunk!').demangled, 'foo::Bar::Bar');
  assert.equal(demangle(`_Z${'P'.repeat(5000)}i`).partial, true);
  assert.equal(demangle(`_Z1f${'P'.repeat(200)}i`).partial, true, 'recursion depth is capped');
  // mutations of valid names never throw and always give a string
  const seeds = ['_ZNSt6vectorIiSaIiEE9push_backERKi', '_Z8callbackPFiiPKcEMN6engine4core6PlayerEFvfEMS5_iRA4_Ki', '?pick@core@engine@@YA?AW4Mode@12@W4312@PEATBits@12@AEBU?$Array@H$04@12@@Z', '.?AV?$Vec@H@math@@'];
  let state = 12345;
  const random = n => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state % n; };
  for (const seed of seeds) for (let i = 0; i < 400; i++) {
    const at = random(seed.length), mutated = random(3) === 0 ? seed.slice(0, at) : seed.slice(0, at) + 'ESTI0_?@$Zn9'[random(12)] + seed.slice(at + random(2));
    const d = demangle(mutated);
    assert.equal(typeof d.demangled, 'string', mutated);
  }
  assert.throws(() => demangle(42), e => e.code === 'INVALID_ARGUMENT');
});

test('MSVC: qualified names, constructors, operators, access and calling convention', () => {
  assert.equal(text('?get@Bar@foo@@QEBAHH@Z'), 'public: int __cdecl foo::Bar::get(int) const');
  assert.equal(text('??0Bar@foo@@QEAA@XZ'), 'public: __cdecl foo::Bar::Bar()');
  assert.equal(text('??1Bar@foo@@UEAA@XZ'), 'public: virtual __cdecl foo::Bar::~Bar()');
  assert.equal(text('??0Player@core@engine@@QAE@ABV012@@Z'), 'public: __thiscall engine::core::Player::Player(const engine::core::Player &)');
  assert.equal(text('??8Player@core@engine@@QEBA_NAEBV012@@Z'), 'public: bool __cdecl engine::core::Player::operator==(const engine::core::Player &) const');
  assert.equal(text('??9Bar@@QEBA_NAEBV0@@Z'), 'public: bool __cdecl Bar::operator!=(const Bar &) const');
  assert.equal(text('??4Bar@@QEAAAEAV0@AEBV0@@Z'), 'public: Bar & __cdecl Bar::operator=(const Bar &)');
  assert.equal(text('??2@YAPEAX_K@Z'), 'void * __cdecl operator new(unsigned __int64)');
  assert.equal(text('??3@YAXPEAX@Z'), 'void __cdecl operator delete(void *)');
  assert.equal(text('?reset@Player@core@engine@@SAXPEAV123@0PEBDZZ'), 'public: static void __cdecl engine::core::Player::reset(engine::core::Player *, engine::core::Player *, const char *, ...)');
  assert.equal(text('?name@Player@core@engine@@EEBAPEBDXZ'), 'private: virtual const char * __cdecl engine::core::Player::name() const');
  assert.equal(text('?instance@Player@core@engine@@2PEAV123@EA'), 'public: static engine::core::Player * engine::core::Player::instance');
  assert.equal(text('?globalCounter@@3HA'), 'int globalCounter');
  assert.equal(text('??_7Bar@foo@@6B@'), "const foo::Bar::`vftable'");
  assert.equal(text('??_R4Bar@foo@@6B@'), "const foo::Bar::`RTTI Complete Object Locator'");
  const d = demangle('?get@Bar@foo@@QEBAHH@Z');
  assert.equal(d.scheme, 'msvc'); assert.equal(d.kind, 'function'); assert.equal(d.className, 'foo::Bar'); assert.equal(d.partial, undefined);
});

test('MSVC: RTTI descriptor names and template names', () => {
  assert.deepEqual(demangle('.?AVBar@foo@@'), { name: '.?AVBar@foo@@', scheme: 'msvc', demangled: 'class foo::Bar', kind: 'rtti-descriptor', className: 'foo::Bar', classKind: 'class' });
  assert.equal(text('.?AUStruct@@'), 'struct Struct');
  assert.equal(demangle('.?AV?$Vec@H@math@@').className, 'math::Vec<int>');
  assert.equal(demangle('.?AU?$Box@PEAVPlayer@core@engine@@@core@engine@@').className, 'engine::core::Box<engine::core::Player *>');
  assert.equal(demangle('.?AU?$Array@H$04@core@engine@@').className, 'engine::core::Array<int, 5>');
  assert.equal(text('?pick@core@engine@@YA?AW4Mode@12@W4312@PEATBits@12@AEBU?$Array@H$04@12@@Z'), 'engine::core::Mode __cdecl engine::core::pick(engine::core::Mode, engine::core::Bits *, const engine::core::Array<int, 5> &)');
  const hard = demangle('.?AV?$Holder@$1?value@@3HA@game@@'); // address-of template argument: not read
  assert.equal(hard.partial, true);
  assert.equal(hard.demangled, 'Holder<?>');
  const thunk = demangle('??_ESprite@core@engine@@WBA@EAAPEAXI@Z'); // adjustor thunk
  assert.equal(thunk.partial, true);
  assert.equal(thunk.demangled, "engine::core::Sprite::`vector deleting destructor'");
  assert.equal(demangle('?broken').partial, true);
});

// ------------------------------------------------------------------------------------------------ tool
test('re_classes names: demangle only, with match and paging', async () => {
  const names = ['_ZN3foo3BarC1Ev', '?get@Bar@foo@@QEBAHH@Z', 'printf', '_ZN3foo', '_ZTV3Foo'];
  const all = await classesTool({ names });
  assert.equal(all.kind, 'cpp-demangle');
  assert.equal(all.total, 5); assert.equal(all.partial, 1); assert.equal(all.notMangled, 1);
  assert.deepEqual(all.names.map(n => n.demangled), ['foo::Bar::Bar()', 'public: int __cdecl foo::Bar::get(int) const', 'printf', '_ZN3foo', 'vtable for Foo']);
  const paged = await classesTool({ names, limit: 2, offset: 1 });
  assert.equal(paged.shown, 2); assert.equal(paged.offset, 1); assert.equal(paged.truncated, true);
  assert.equal(paged.names[0].scheme, 'msvc');
  const matched = await classesTool({ names, match: 'vtable' });
  assert.equal(matched.total, 1);
  await assert.rejects(classesTool({ names: 'x' }), e => e.code === 'INVALID_ARGUMENT');
  await assert.rejects(classesTool({}), e => e.code === 'INVALID_ARGUMENT');
  await assert.rejects(classesTool({ names, action: 'explode' }), e => e.code === 'INVALID_ARGUMENT');
});

test('re_classes: MSVC RTTI in a 64-bit PE gives classes, direct bases and vtable addresses', async () => {
  const rtti = buildMsvcRtti(0x2000, { is64: true, imageBase: 0x140000000 });
  const file = await write('game64.exe', buildPe64(rtti.data));
  const r = await classesTool({ file, action: 'classes' });
  assert.equal(r.format, 'pe64');
  assert.match(r.compiler, /^msvc/);
  assert.deepEqual(r.counts, { classes: 4, withBases: 2, withVtable: 4, hierarchyRecords: 4 });
  assert.deepEqual(r.classes.map(c => [c.name, c.kind, c.bases, c.vtable]), [
    ['game::Drawable', 'struct', [], rtti.vtable(2)],
    ['game::Entity', 'struct', [], rtti.vtable(0)],
    ['game::Player', 'class', ['game::Entity'], rtti.vtable(1)],
    ['game::Sprite', 'class', ['game::Player', 'game::Drawable'], rtti.vtable(3)],
  ]);
  const sprite = r.classes[3];
  assert.equal(sprite.source, 'rtti'); assert.equal(sprite.allBases, 3);
  assert.equal(sprite.offset, 0x600 + rtti.nameOffset(3), 'file offset of the descriptor name');
  assert.equal(r.classes[1].vtable, '0x140002078');
});

test('re_classes: MSVC RTTI in a 32-bit PE uses absolute addresses (signature 0)', async () => {
  const rtti = buildMsvcRtti(0x2000, { is64: false, imageBase: 0x400000 });
  const file = await write('game32.exe', buildPe({ sections: [{ name: '.text', data: Buffer.alloc(64, 0x90) }, { name: '.rdata', data: rtti.data, flags: 0x40000040 }] }));
  const r = await classesTool({ file, action: 'classes', match: 'Sprite' });
  assert.equal(r.format, 'pe32');
  assert.equal(r.total, 1);
  assert.deepEqual(r.classes[0].bases, ['game::Player', 'game::Drawable']);
  assert.equal(r.classes[0].vtable, rtti.vtable(3));
  assert.equal(r.counts.hierarchyRecords, 4);
});

test('re_classes summary: namespaces, hierarchy roots and engine-system names; classes page by limit/offset', async () => {
  const rtti = buildMsvcRtti(0x2000, { is64: true, imageBase: 0x140000000 });
  const file = await write('game64.exe', buildPe64(rtti.data));
  const s = await classesTool({ file });
  assert.equal(s.kind, 'cpp-classes');
  assert.deepEqual(s.namespaces, { game: 4 });
  assert.deepEqual(s.hierarchies, [{ root: 'game::Entity', descendants: 2 }, { root: 'game::Drawable', descendants: 1 }]);
  assert.deepEqual(s.engineSystems, { total: 2, byNamespace: { game: { count: 2, classes: ['game::Entity', 'game::Player'] } } });
  assert.equal(s.classes, undefined, 'the summary does not list classes');
  const paged = await classesTool({ file, action: 'classes', limit: 1, offset: 2 });
  assert.equal(paged.total, 4); assert.equal(paged.shown, 1); assert.equal(paged.truncated, true);
  assert.equal(paged.classes[0].name, 'game::Player');
});

test('re_classes: damaged and foreign input', async () => {
  const rtti = buildMsvcRtti(0x2000, { is64: true, imageBase: 0x140000000 });
  const pe = buildPe64(rtti.data);
  const noSections = Buffer.from(pe); noSections.writeUInt16LE(0, 0x84 + 2); // section count 0: nothing can be mapped
  const names = await classesTool({ file: await write('broken.exe', noSections), action: 'classes' });
  assert.equal(names.counts.classes, 4); assert.equal(names.counts.withBases, 0);
  assert.match(names.warnings.join(' '), /sections could not be mapped/);
  const cutShort = await classesTool({ file: await write('cut.exe', pe.subarray(0, 0x600 + rtti.nameOffset(1) + 20)), action: 'classes' });
  assert.equal(cutShort.counts.classes, 2, 'only the descriptors that survived are listed');
  assert.equal(cutShort.counts.withVtable, 1, 'Entity is whole; the cut class has a name only');
  const garbageRefs = Buffer.from(pe); garbageRefs.fill(0xff, 0x600 + 64, 0x600 + 200); // pointers into nowhere
  const g = await classesTool({ file: await write('garbage.exe', garbageRefs), action: 'classes' });
  assert.ok(g.counts.classes >= 1);
  await assert.rejects(classesTool({ file: await write('notes.txt', 'hello world, not a binary') }), e => e.code === 'BAD_FORMAT');
  await assert.rejects(classesTool({ file: await write('tiny.bin', 'MZ') }), e => e.code === 'BAD_FORMAT');
  await assert.rejects(classesTool({ file: path.join(await tempDir(), 'missing.exe') }), e => e.code === 'NOT_FOUND');
  const plain = await classesTool({ file: await write('plain.exe', buildPe()) });
  assert.equal(plain.counts.classes, 0); assert.equal(plain.compiler, null);
  assert.match(plain.warnings[0], /No C\+\+ RTTI/);
});

test('re_classes: Itanium typeinfo records in a non-PIE ELF give single and multiple inheritance', async () => {
  const file = await write('game.elf', buildTypeinfoElf());
  const r = await classesTool({ file, action: 'classes' });
  assert.equal(r.format, 'elf64');
  assert.match(r.compiler, /Itanium/);
  assert.deepEqual(r.classes.map(c => [c.name, c.bases, c.source]), [
    ['ext::Base', [], 'symbol'],
    ['game::Boss', [], 'rtti'],
    ['game::Drawable', [], 'rtti'],
    ['game::Entity', [], 'rtti'],
    ['game::Player', ['game::Entity'], 'rtti'],
    ['game::Sprite', ['game::Player', 'game::Drawable'], 'rtti'],
  ]);
  assert.equal(r.classes[4].vtable, '0x401800', 'from the _ZTV symbol');
  assert.equal(r.counts.hierarchyRecords, 5);
  assert.match(r.warnings.join(' '), /1 base class pointer/);
});

test('re_classes: PIE ELF with zero pointers on disk is read through .rela.dyn', async () => {
  const file = await write('game-pie.elf', buildTypeinfoElf({ pie: true }));
  const r = await classesTool({ file, action: 'classes', match: 'game::' });
  assert.deepEqual(r.classes.map(c => [c.name, c.bases]), [
    ['game::Boss', ['ext::Base']],
    ['game::Drawable', []],
    ['game::Entity', []],
    ['game::Player', ['game::Entity']],
    ['game::Sprite', ['game::Player', 'game::Drawable']],
  ]);
  assert.equal(r.warnings, undefined);
  const s = await classesTool({ file });
  assert.deepEqual(s.hierarchies[0], { root: 'game::Entity', descendants: 2 });
  assert.deepEqual(s.hierarchies.find(h => h.root === 'ext::Base'), { root: 'ext::Base', descendants: 1 });
});

test('re_classes: without section headers only the names are reported, with the reason', async () => {
  const file = await write('stripped.elf', buildTypeinfoElf({ sectionHeaders: false }));
  const r = await classesTool({ file, action: 'classes' });
  assert.deepEqual(r.classes.map(c => c.name), ['ext::Base', 'game::Boss', 'game::Drawable', 'game::Entity', 'game::Player', 'game::Sprite']);
  assert.ok(r.classes.every(c => c.bases.length === 0));
  assert.equal(r.counts.hierarchyRecords, 0);
  assert.match(r.warnings.join(' '), /Class names only, no hierarchy: the ELF has no section headers/);
  const truncated = await classesTool({ file: await write('cut.elf', buildTypeinfoElf().subarray(0, 300)), action: 'classes' });
  assert.ok(truncated.counts.classes >= 1);
  assert.equal(truncated.counts.withBases, 0);
});

test('re_classes demangle: mangled names stored in the file, with offsets', async () => {
  const file = await write('game.elf', buildTypeinfoElf());
  const r = await classesTool({ file, action: 'demangle', match: 'Player' });
  assert.equal(r.kind, 'cpp-demangle');
  assert.equal(r.total, 1);
  assert.equal(r.names[0].demangled, 'vtable for game::Player');
  assert.equal(r.names[0].name, '_ZTVN4game6PlayerE');
  assert.equal(typeof r.names[0].offset, 'number');
});

test('re_classes: typeinfo records keep their hierarchy when the class names are one or two characters', async () => {
  // struct L; struct Ab : L; struct R; struct D : Ab, R; struct E : (external) — names a string scan would call noise.
  const file = await write('short.elf', buildTypeinfoElf({ typeNames: ['1L', '2Ab', '1R', '1D', '1E'] }));
  const r = await classesTool({ file, action: 'classes' });
  const bases = Object.fromEntries(r.classes.map(c => [c.name, c.bases]));
  assert.deepEqual([bases.L, bases.Ab, bases.R, bases.D], [[], ['L'], [], ['Ab', 'R']]);
});

test('Itanium: reference collapsing in forwarding-reference instantiations', () => {
  assert.equal(text('_Z3fooIRiEvOT_'), 'void foo<int&>(int&)');
  assert.equal(text('_Z3fooIRKiEvOT_'), 'void foo<int const&>(int const&)');
  assert.equal(text('_Z3barIOiEvRT_'), 'void bar<int&&>(int&)');
  assert.equal(text('_Z3bazIOiEvOT_'), 'void baz<int&&>(int&&)');
  assert.equal(demangle('_Z3fooIRiEvOT_').partial, undefined);
});

test('Itanium and MSVC: substitutions that double the text stop at a fixed size, partial, without a memory blow-up', () => {
  const ref = i => (i === 0 ? 'S_' : `S${(i - 1).toString(36).toUpperCase()}_`);
  let bomb = '_Z1f1A1BIS_S_E', last = 2;
  for (let k = 0; k < 30; k++) { bomb += `S0_I${ref(last)}${ref(last)}E`; last++; }
  const started = Date.now();
  for (let i = 0; i < 40; i++) { const d = demangle(bomb); assert.equal(d.partial, true); assert.ok(d.demangled.length < 20000); }
  // MSVC: each template argument names the previous template twice through the back-reference table.
  let inner = 'V?$A@H@@';
  for (let k = 0; k < 30; k++) inner = `V?$A${k}@${inner}V1@V1@V1@@@`;
  const ms = demangle(`?f@@YAX${inner}@Z`);
  assert.deepEqual([ms.partial, ms.demangled.length < 20000], [true, true]);
  assert.ok(Date.now() - started < 10000, `took ${Date.now() - started} ms`);
});
