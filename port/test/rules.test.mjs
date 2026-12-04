// Tests for port/src/rules.mjs and the bundled pack port/knowledge/rules/builtin.json.
// All scanned files are built here in code from the same published markers the pack names; they show that the
// parser, the matcher and the pack agree, not that a real game binary carries a given marker.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { tempDir } from './helpers.mjs';

process.env.REVERSEPORT_HOME = await tempDir('rp-rules-home-');
const { rulesTool, compileRuleText } = await import('../src/rules.mjs');

const dir = await tempDir('rp-rules-');
const put = async (name, content) => { const p = path.join(dir, name); await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, content); return p; };
const rejects = (promise, code, pattern) => assert.rejects(promise, e => { assert.equal(e.code, code, `${e.code}: ${e.message}`); if (pattern) assert.match(e.message, pattern); return true; });
const names = r => r.matches.items.map(m => m.rule).sort();
const at = (buf, offset, piece) => { Buffer.from(piece).copy(buf, offset); return buf; };
const wide = s => Buffer.from(s, 'utf16le');

test('list: the bundled packs, filtered by packs and tags, paged', async () => {
  const all = await rulesTool({ action: 'list', limit: 1000 });
  assert.equal(all.kind, 'rules-list');
  assert.deepEqual(all.packs, ['middleware', 'protection', 'packers', 'crypto', 'engines']);
  assert.equal(all.counts.rules, all.rules.items.length);
  assert.equal(all.counts.rules >= 55, true);
  for (const wanted of ['fmod', 'wwise', 'bink', 'criware', 'steamworks', 'epic_online_services', 'discord_sdk', 'physx', 'havok', 'bullet_physics', 'box2d', 'spine', 'lua', 'luajit', 'mono', 'il2cpp',
    'sdl', 'openal', 'enet', 'photon', 'playfab', 'easy_anti_cheat', 'battleye', 'denuvo_marker', 'vmprotect', 'themida_winlicense', 'steam_drm_stub', 'upx', 'mpress', 'aspack', 'pecompact',
    'aes_tables', 'sha256_constants', 'md5_constants', 'crc32_table', 'chacha_salsa_constant', 'blowfish_p_array', 'zlib', 'unity', 'unreal_engine', 'godot', 'gamemaker_data', 'renpy', 'rpgmaker', 'electron', 'nwjs']) {
    assert.ok(all.rules.items.some(r => r.rule === wanted), `rule ${wanted} is missing from the bundled pack`);
  }
  assert.equal(all.rules.items.every(r => typeof r.description === 'string' && r.description.length > 10 && r.tags.length > 0), true);
  const packers = await rulesTool({ action: 'list', packs: ['packers'] });
  assert.deepEqual(packers.rules.items.map(r => r.rule), ['upx', 'mpress', 'aspack', 'pecompact']);
  assert.deepEqual(packers.rules.items[0], { rule: 'upx', pack: 'packers', tags: ['packer'], description: 'UPX: the "UPX!" magic together with UPX0/UPX1 section names or the UPX info string.', strings: 4, condition: '$magic and any of ($s*, $info)' });
  const tagged = await rulesTool({ action: 'list', tags: ['AntiCheat'] });
  assert.deepEqual(tagged.rules.items.map(r => r.rule), ['easy_anti_cheat', 'battleye', 'denuvo_marker']);
  const page = await rulesTool({ action: 'list', limit: 2, offset: 3 });
  assert.deepEqual([page.rules.shown, page.rules.offset, page.rules.truncated, page.rules.total], [2, 3, true, all.counts.rules]);
  await rejects(rulesTool({ action: 'list', packs: ['nope'] }), 'INVALID_ARGUMENT', /Bundled packs: middleware/);
  await rejects(rulesTool({ action: 'explode' }), 'INVALID_ARGUMENT');
});

test('bundled pack on a made-up game executable: middleware, protection, crypto, engine', async () => {
  const exe = Buffer.alloc(0x3000, 0);
  at(exe, 0, 'MZ');
  at(exe, 0x1f8, Buffer.from('.vmp0\0\0\0', 'latin1'));      // a section name in the header
  at(exe, 0x800, 'steam_api64.dll\0');
  at(exe, 0x900, 'FMOD_System_Create\0');
  at(exe, 0xa00, Buffer.from('637c777bf26b6fc53001672bfed7ab76', 'hex'));
  at(exe, 0xb00, wide('EASYANTICHEAT'));
  at(exe, 0xc00, 'expand 32-byte k');
  at(exe, 0xd00, wide('UnityPlayer.dll'));
  at(exe, 0xe00, 'btRigidBody\0');                            // one Bullet name alone is not enough
  at(exe, 0x2800, Buffer.from('.themida', 'latin1'));         // a section name far outside the header: no match
  const file = await put('game.exe', exe);
  const r = await rulesTool({ path: file });
  assert.equal(r.kind, 'rules');
  assert.deepEqual(names(r), ['aes_tables', 'chacha_salsa_constant', 'easy_anti_cheat', 'fmod', 'steamworks', 'unity', 'vmprotect']);
  assert.deepEqual(r.counts, { files: 1, bytes: 0x3000, rules: (await rulesTool({ action: 'list' })).counts.rules, matches: 7, filesWithMatches: 1 });
  const get = rule => r.matches.items.find(m => m.rule === rule);
  assert.deepEqual(get('steamworks'), { rule: 'steamworks', pack: 'middleware', tags: ['middleware', 'platform'], description: 'Steamworks API (steam_api library or its flat API names).', file, strings: [{ id: '$a', offset: 0x800, length: 15, data: 'steam_api64.dll' }] });
  assert.deepEqual(get('vmprotect').strings, [{ id: '$s0', offset: 0x1f8, length: 8, data: 'hex:2e766d7030000000' }]);
  assert.deepEqual(get('aes_tables').strings, [{ id: '$sbox', offset: 0xa00, length: 16, data: 'hex:637c777bf26b6fc53001672bfed7ab76' }]);
  assert.deepEqual(get('easy_anti_cheat').strings, [{ id: '$a', offset: 0xb00, length: 26, data: 'EASYANTICHEAT', wide: true }]);
  assert.deepEqual(get('unity').strings[0], { id: '$a', offset: 0xd00, length: 30, data: 'UnityPlayer.dll', wide: true });
  assert.deepEqual(r.byTag, { middleware: 2, audio: 1, anticheat: 1, cipher: 2, crypto: 2, engine: 1, platform: 1, protection: 2, protector: 1 });
  assert.match(r.note, /presence|present/);
  assert.match(r.next, /re_probe/);
  const onlyProtection = await rulesTool({ path: file, packs: ['protection'] });
  assert.deepEqual(names(onlyProtection), ['easy_anti_cheat', 'vmprotect']);
  const byTag = await rulesTool({ path: file, tags: ['audio', 'cipher'] });
  assert.deepEqual(names(byTag), ['aes_tables', 'chacha_salsa_constant', 'fmod']);
});

test('bundled pack: file magics count only at the start; packers and crypto tables', async () => {
  const magic = async (name, bytes) => names(await rulesTool({ path: await put(name, Buffer.concat([Buffer.from(bytes), Buffer.alloc(64)])) }));
  assert.deepEqual(await magic('a.pck', 'GDPC'), ['godot_pack']);
  assert.deepEqual(await magic('a.bundle', 'UnityFS\0'), ['unity_asset_bundle']);
  assert.deepEqual(await magic('data.win', Buffer.concat([Buffer.from('FORM'), Buffer.from([1, 2, 3, 4]), Buffer.from('GEN8')])), ['gamemaker_data']);
  assert.deepEqual(await magic('a.bik', 'BIKi'), ['bink_video']);
  assert.deepEqual(await magic('a.bk2', 'KB2j'), ['bink_video']);
  assert.deepEqual(await magic('a.uasset', Buffer.from('c1832a9e', 'hex')), ['unreal_package']);
  assert.deepEqual(await magic('a.rpa', 'RPA-3.0 0000000000000000 00000000\n'), ['renpy_file']);
  assert.deepEqual(await magic('a.rgss3a', Buffer.from('RGSSAD\0\x03', 'latin1')), ['rpgmaker_archive']);
  assert.deepEqual(await magic('a.bnk', 'BKHD'), ['wwise_soundbank']);
  assert.deepEqual(await magic('a.luac', Buffer.from('\x1bLuaS', 'latin1')), ['lua_bytecode']);
  assert.deepEqual(await magic('metadata.dat', Buffer.from('af1bb1fa1d000000', 'hex')), ['il2cpp_metadata']);
  assert.deepEqual(await magic('shifted.bin', '\0GDPC UnityFS FORM....GEN8 BIKi BKHD RPA-3.0 '), []);

  const upx = Buffer.alloc(0x600);
  at(upx, 0, 'MZ'); at(upx, 0x178, 'UPX0\0\0\0\0'); at(upx, 0x1a0, 'UPX1\0\0\0\0'); at(upx, 0x3e0, 'UPX!');
  assert.deepEqual(names(await rulesTool({ path: await put('packed.exe', upx) })), ['upx']);
  assert.deepEqual(names(await rulesTool({ path: await put('upx-word.txt', 'the string UPX! alone proves nothing') })), []);
  const md5 = Buffer.concat([Buffer.alloc(9), Buffer.from('78a46ad7', 'hex'), Buffer.alloc(3, 0x90), Buffer.from('56b7c7e8', 'hex'), Buffer.alloc(5, 0x90), Buffer.from('db702024', 'hex')]);
  assert.deepEqual(names(await rulesTool({ path: await put('md5-immediates.bin', md5) })), ['md5_constants']);
  const tables = Buffer.concat([Buffer.from('428a2f9871374491b5c0fbcfe9b5dba5', 'hex'), Buffer.from('0000000096300777 2c610eee ba510999'.replace(/ /g, ''), 'hex'), Buffer.from('886a3f24d308a3852e8a191344737003', 'hex'),
    Buffer.from(' deflate 1.3.1 Copyright 1995-2024 Jean-loup Gailly and Mark Adler ')]);
  assert.deepEqual(names(await rulesTool({ path: await put('tables.bin', tables), packs: ['crypto'] })), ['blowfish_p_array', 'crc32_table', 'sha256_constants', 'zlib']);
});

const YARA = `/* demo rules */
rule demo_all : alpha beta
{
  meta:
    description = "all features in one rule"
    version = 3
    stable = true
  strings:
    $text = "Hello\\x20World\\n" nocase
    $wide = "config" wide ascii fullword
    $hex = { 4D 5A ?? 9? [2-4] DE AD BE EF }   // jump before the longest fixed run
    $re = /user[0-9]{2,4}@[a-z]+\\.io/i
  condition:
    uint16(0) == 0x5A4D and filesize < 1MB and all of them
}

rule counts_and_places : beta {
  strings:
    $a = "tick"
    $b = "tock"
    $z = "never-there"
  condition:
    #a > 2 and $b at 100 and $a in (0..20) and not $z and (2 of ($a, $b, $z) or false)
}

rule header_only { condition: uint32be(0) == 0x7F454C46 and int8(4) == -1 and uint8(filesize - 1) == 0x21 }
`;

test('YARA text: strings, modifiers, hex with wildcards and jumps, regex, the supported conditions', async () => {
  const good = Buffer.alloc(400, 0x2e);
  at(good, 0, Buffer.from([0x4d, 0x5a, 0x00, 0x97, 1, 2, 3, 0xde, 0xad, 0xbe, 0xef]));
  at(good, 40, 'hELLO wORLD\n');
  at(good, 80, Buffer.concat([Buffer.from([0]), wide('config'), Buffer.from([0, 0])]));
  at(good, 120, 'mail USER123@Game.io now');
  const file = await put('demo-good.bin', good);
  const r = await rulesTool({ path: file, rules: YARA });
  assert.equal(r.source, 'inline');
  assert.deepEqual(names(r), ['demo_all']);
  assert.deepEqual(r.matches.items[0], {
    rule: 'demo_all', pack: 'custom', tags: ['alpha', 'beta'], description: 'all features in one rule', file,
    strings: [
      { id: '$text', offset: 40, length: 12, data: 'hex:68454c4c4f20774f524c440a' },
      { id: '$wide', offset: 81, length: 12, data: 'config', wide: true },
      { id: '$hex', offset: 0, length: 11, data: 'hex:4d5a009701020 3dead beef'.replace(/ /g, '') },
      { id: '$re', offset: 125, length: 15, data: 'USER123@Game.io' },
    ],
  });
  // Each change breaks exactly one part of the condition.
  const variant = async (name, change) => { const b = Buffer.from(good); change(b); return names(await rulesTool({ path: await put(name, b), rules: YARA })); };
  assert.deepEqual(await variant('v-magic.bin', b => { b[0] = 0x4e; }), []);
  assert.deepEqual(await variant('v-nibble.bin', b => { b[3] = 0x87; }), []);
  assert.deepEqual(await variant('v-jump-short.bin', b => { Buffer.from([0x4d, 0x5a, 0, 0x97, 1, 0xde, 0xad, 0xbe, 0xef, 0, 0]).copy(b, 0); }), []);
  assert.deepEqual(await variant('v-jump-max.bin', b => { Buffer.from([0x4d, 0x5a, 0, 0x97, 1, 2, 3, 4, 0xde, 0xad, 0xbe, 0xef]).copy(b, 0); }), ['demo_all']);
  assert.deepEqual(await variant('v-fullword.bin', b => { b[79] = 0x41; b[80] = 0x41; }), ['demo_all'], 'the ascii reading is not there, the wide one still is');
  assert.deepEqual(await variant('v-fullword-wide.bin', b => { b[79] = 0x41; b[80] = 0; }), []);
  assert.deepEqual(await variant('v-regex.bin', b => { b[124] = 0x20; b[125] = 0x20; }), []);
  assert.deepEqual(await variant('v-size.bin', () => {}), ['demo_all']);
  assert.deepEqual(names(await rulesTool({ path: await put('v-big.bin', Buffer.concat([good, Buffer.alloc(1024 * 1024)])), rules: YARA })), []);

  const ticks = Buffer.alloc(200, 0x20);
  at(ticks, 3, 'tick'); at(ticks, 50, 'tick'); at(ticks, 150, 'tick'); at(ticks, 100, 'tock');
  const t = await rulesTool({ path: await put('ticks.txt', ticks), rules: YARA });
  assert.deepEqual(names(t), ['counts_and_places']);
  assert.deepEqual(t.matches.items[0].strings, [{ id: '$a', offset: 3, length: 4, data: 'tick', count: 3 }, { id: '$b', offset: 100, length: 4, data: 'tock' }]);
  const tv = async (name, change) => { const b = Buffer.from(ticks); change(b); return names(await rulesTool({ path: await put(name, b), rules: YARA })); };
  assert.deepEqual(await tv('t-count.txt', b => { b[150] = 0x58; }), []);
  assert.deepEqual(await tv('t-at.txt', b => { at(b, 100, '    '); at(b, 101, 'tock'); }), []);
  assert.deepEqual(await tv('t-in.txt', b => { at(b, 3, '    '); at(b, 21, 'tick'); }), []);
  assert.deepEqual(await tv('t-in-edge.txt', b => { at(b, 3, '    '); at(b, 20, 'tick'); }), ['counts_and_places']);
  assert.deepEqual(await tv('t-not.txt', b => { at(b, 170, 'never-there'); }), []);

  const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0xff]), Buffer.from('....!')]);
  assert.deepEqual(names(await rulesTool({ path: await put('h.elf', elf), rules: YARA })), ['header_only']);
  // Reads past the end are "undefined": the comparison is false, nothing throws.
  assert.deepEqual(names(await rulesTool({ path: await put('h3.elf', elf.subarray(0, 3)), rules: YARA })), []);
});

test('JSON rules, a rules file on disk, and custom rules next to a named pack', async () => {
  const json = { pack: 'mine', rules: [
    { name: 'json_text', tags: ['custom'], meta: { description: 'plain and object strings', weight: 2 }, strings: { $a: 'save_slot_', $b: { text: 'PROFILE', nocase: true, fullword: true } }, condition: 'all of them' },
    { name: 'json_hex', strings: { $h: { hex: 'CA FE ?? BE [1-2] 00 11 22' } } },
    { name: 'json_regex', strings: { $r: { regex: 'build-[0-9]+', flags: 'i' } }, condition: '#r == 2' },
  ] };
  const rulesFile = await put('rules/mine.json', JSON.stringify(json));
  const data = Buffer.concat([Buffer.from('save_slot_3 my profile; '), Buffer.from([0xca, 0xfe, 0x99, 0xbe, 7, 7, 0, 0x11, 0x22]), Buffer.from(' BUILD-12 build-7 GDPC')]);
  const file = await put('json-target.bin', data);
  const r = await rulesTool({ path: file, rules: rulesFile });
  assert.equal(r.source, rulesFile);
  assert.deepEqual(r.matches.items.map(m => [m.rule, m.pack, m.strings.map(s => s.offset)]), [['json_text', 'mine', [0, 15]], ['json_hex', 'mine', [24]], ['json_regex', 'mine', [34]]]);
  assert.equal(r.counts.rules, 3, 'with your own rules the bundled packs are off unless named');
  const withPack = await rulesTool({ path: await put('godot.pck', Buffer.concat([Buffer.from('GDPC'), data])), rules: JSON.stringify(json), packs: ['engines'] });
  assert.deepEqual(names(withPack), ['godot_pack', 'json_hex', 'json_regex', 'json_text']);
  const list = await rulesTool({ action: 'list', rules: rulesFile });
  assert.deepEqual(list.rules.items.map(i => [i.rule, i.strings, i.condition]), [['json_text', 2, 'all of them'], ['json_hex', 1, 'any of them'], ['json_regex', 1, '#r == 2']]);
  await rejects(rulesTool({ path: file, rules: path.join(dir, 'rules/absent.yar') }), 'NOT_FOUND');
  await rejects(rulesTool({ path: file, rules: '{"rules": [' }), 'RULE_SYNTAX', /do not parse/);
  await rejects(rulesTool({ path: file, rules: '{"rules": [{"name": "x", "strings": {"$a": {"text": "ab", "xor": true}}}]}' }), 'RULE_SYNTAX', /rule x: \$a: "xor" is not supported/);
  await rejects(rulesTool({ path: file, rules: '{"rules": [{"name": "x", "strings": {"$a": {"hex": "4D ?? [4-] 5A 5A"}}}]}' }), 'RULE_SYNTAX', /unbounded jumps/);
  await rejects(rulesTool({ path: file, rules: '{"rules": [{"name": "x", "strings": {"$a": "ab"}, "condition": "$b"}]}' }), 'RULE_SYNTAX', /rule x: string \$b is used in the condition but not defined/);
  await rejects(rulesTool({ path: file, rules: '{"something": 1}' }), 'RULE_SYNTAX');
});

test('unsupported or broken rules are RULE_SYNTAX with the line number, never a silent mismatch', async () => {
  const cases = [
    ['import "pe"\nrule a { condition: true }', 1, /"import" is not supported/],
    ['\n\nprivate rule a { condition: true }', 3, /"private" rules are not supported/],
    ['rule a {\n strings:\n  $a = "x" xor\n condition: $a }', 3, /modifier "xor" is not supported/],
    ['rule a {\n strings:\n  $a = "abc" base64\n condition: $a }', 3, /"base64" is not supported/],
    ['rule a {\n strings:\n  $a = { 4D 5A ( 90 | 91 ) }\n condition: $a }', 3, /alternatives .* are not supported/],
    ['rule a {\n strings:\n  $a = { 4D 5A [4-] 90 90 }\n condition: $a }', 3, /unbounded jumps/],
    ['rule a {\n strings:\n  $a = { 4D 5A [0-5000] 90 90 }\n condition: $a }', 3, /too wide/],
    ['rule a {\n strings:\n  $a = { 4D ?? 5A ?? }\n condition: $a }', 3, /at least 2 fixed bytes in a row/],
    ['rule a {\n strings:\n  $a = { 4D 5A [2] }\n condition: $a }', 3, /cannot end with a jump/],
    ['rule a {\n strings:\n  $a = { 4D 5G }\n condition: $a }', 3, /in a hex string/],
    ['rule a {\n strings:\n  $a = "never closed\n condition: $a }', 3, /never closed/],
    ['rule a {\n strings:\n  $a = "bad \\q escape"\n condition: $a }', 3, /unsupported escape/],
    ['rule a {\n strings:\n  $a = /(unclosed/\n condition: $a }', 3, /does not compile/],
    ['rule a {\n strings:\n  $a = /abc/x\n condition: $a }', 3, /flag "x" is not supported/],
    [`rule a {\n strings:\n  $a = /${'a'.repeat(600)}/\n condition: $a }`, 3, /the limit is 512/],
    ['rule a {\n strings:\n  $a = /abc/ wide\n condition: $a }', 3, /not supported on regular expressions/],
    ['rule a {\n strings:\n  $a = "x"\n condition: $a }', 3, /shorter than 2 bytes/],
    ['rule a {\n strings:\n  $a = "abc"\n  $a = "def"\n condition: $a }', 4, /defined twice/],
    ['rule a {\n strings:\n  $a = "abc"\n condition:\n  $a and\n  $missing }', 6, /\$missing is used in the condition but not defined/],
    ['rule a {\n strings:\n  $a = "abc"\n condition:\n  for any i in (1..#a) : ( @a[i] < 100 ) }', 5, /"for" is not supported/],
    ['rule a {\n strings:\n  $a = "abc"\n condition:\n  @a < 100 }', 5, /match offsets \(@a\)/],
    ['rule a {\n condition:\n  pe.number_of_sections == 3 }', 3, /"pe" is not supported/],
    ['rule a {\n condition:\n  filesize > 1.5 }', 3, /unsupported number/],
    ['rule a {\n strings:\n  $a = "abc"\n condition:\n  50% of them }', 5, /unsupported "%/],
    ['rule a {\n strings:\n  $a = "abc"\n condition:\n  any of ($b*) }', 5, /no string matches \$b\*/],
    ['rule a {\n strings:\n  $a = "abc"\n condition:\n  $a and }', 5, /ends too early/],
    ['rule a {\n strings:\n  $a = "abc"\n condition:\n  ($a or true }', 5, /expected "\)"/],
    ['rule a {\n strings:\n  $a = "abc"\n condition:\n  any of them in (0..100) }', 5, /is not supported/],
    ['rule a {\n condition:\n  any of them }', 3, /"them" needs at least one string/],
    ['rule a {\n condition: true }\nrule a {\n condition: false }', 3, /rule a is defined twice/],
    ['rule a {\n meta:\n  note = 12\n magic:\n  x = 1\n condition: true }', 4, /unknown section "magic:"/],
    ['rule a {\n strings:\n  $a = "abc"\n}', 1, /has no condition/],
    ['rule a {\n condition: true', 3, /expected "}" to close rule a, found the end of the text/],
    ['rule {\n condition: true }', 1, /expected a rule name/],
    ['/* open comment\nrule a { condition: true }', 1, /never closed/],
    ['rule 9lives { condition: true }', 1, /expected a rule name/],
    ['just some text', 1, /expected "rule"/],
  ];
  const target = await put('any.bin', 'abc');
  for (const [text, line, pattern] of cases) {
    await assert.rejects(rulesTool({ path: target, rules: `${text}\n` }), e => {
      assert.equal(e.code, 'RULE_SYNTAX', `${e.code}: ${e.message}\n${text}`);
      assert.match(e.message, pattern, text);
      assert.equal(e.details?.line, line, `${e.message}\n${text}`);
      assert.equal(e.message.startsWith(`line ${line}: `), true);
      return true;
    });
  }
});

test('check validates rules without scanning', async () => {
  const ok = await rulesTool({ action: 'check', rules: YARA });
  assert.deepEqual([ok.kind, ok.ok, ok.counts.rules, ok.counts.strings], ['rules-check', true, 3, 7]);
  assert.deepEqual(ok.rules.items, ['demo_all', 'counts_and_places', 'header_only']);
  assert.deepEqual(ok.counts.byTag, { beta: 2, alpha: 1 });
  const file = await put('rules/demo.yar', YARA);
  assert.equal((await rulesTool({ action: 'check', rules: file })).source, file);
  await rejects(rulesTool({ action: 'check', rules: 'rule broken { condition: $nope }\n' }), 'RULE_SYNTAX', /^line 1: rule broken: /);
  await rejects(rulesTool({ action: 'check' }), 'INVALID_ARGUMENT');
  assert.equal(compileRuleText('rule tiny { strings: $ = "anonymous" condition: any of them }').length, 1);
});

test('multi-pattern search: shared prefixes, overlaps and 300 rules at once', async () => {
  const classic = ['he', 'she', 'his', 'hers'].map((w, i) => `rule w${i} { strings: $a = "${w}" condition: #a == ${[3, 1, 1, 1][i]} and $a at ${[1, 0, 10, 18][i]} or $a at ${[1, 0, 10, 18][i]} and #a == ${[3, 1, 1, 1][i]} }`).join('\n');
  const text = 'she said: his/he, hers';
  const r = await rulesTool({ path: await put('ushers.txt', text), rules: classic });
  assert.deepEqual(names(r), ['w0', 'w1', 'w2', 'w3']);
  assert.deepEqual(r.matches.items[0].strings, [{ id: '$a', offset: 1, length: 2, data: 'he', count: 3 }]);

  const words = Array.from({ length: 300 }, (_, i) => `marker_${i.toString(36)}_${crypto.createHash('md5').update(String(i)).digest('hex').slice(0, 6)}`);
  const many = words.map((w, i) => `rule many_${i} : bulk { strings: $a = "${w}" $b = { ${Buffer.from(w).subarray(0, 6).toString('hex').match(/../g).join(' ')} ?? [0-12] ${Buffer.from(w).subarray(-3).toString('hex').match(/../g).join(' ')} } condition: all of them }`).join('\n');
  const body = Buffer.alloc(300000, 0x61);
  const expected = [];
  for (let i = 0; i < 300; i += 7) { at(body, 500 + i * 900, words[i]); expected.push(`many_${i}`); }
  const m = await rulesTool({ path: await put('many.bin', body), rules: many, limit: 1000 });
  assert.equal(m.counts.rules, 300);
  assert.deepEqual(names(m), expected.sort());
  assert.deepEqual(m.byTag, { bulk: expected.length });
  assert.equal(m.matches.items.find(x => x.rule === 'many_7').strings[0].offset, 500 + 7 * 900);
});

test('folders: every file is scanned, ignored folders are skipped, matches are paged', async () => {
  const root = await tempDir('rp-rules-tree-');
  const write = async (rel, content) => { await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await fs.writeFile(path.join(root, rel), content); };
  await write('Game.exe', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64), Buffer.from('SDL_CreateWindow\0alcOpenDevice\0lua_newstate\0')]));
  await write('data/game.pck', 'GDPC....');
  await write('data/audio/music.bnk', 'BKHD....');
  await write('data/readme.txt', 'nothing to see');
  await write('data/empty.bin', '');
  await write('node_modules/x/steam.txt', 'SteamAPI_Init');
  const r = await rulesTool({ path: root });
  assert.deepEqual(r.counts.files, 4);
  assert.deepEqual(r.matches.items.map(m => [m.file, m.rule]), [['Game.exe', 'lua'], ['Game.exe', 'sdl'], ['Game.exe', 'openal'], ['data/audio/music.bnk', 'wwise_soundbank'], ['data/game.pck', 'godot_pack']]);
  assert.equal(r.counts.filesWithMatches, 3);
  assert.deepEqual(r.byRule, { godot_pack: 1, lua: 1, openal: 1, sdl: 1, wwise_soundbank: 1 });
  const page = await rulesTool({ path: root, limit: 2, offset: 1 });
  assert.deepEqual([page.matches.total, page.matches.shown, page.matches.offset, page.matches.truncated], [5, 2, 1, true]);
  assert.deepEqual(page.matches.items.map(m => m.rule), ['sdl', 'openal']);
  const tail = await rulesTool({ path: root, limit: 2, offset: 4 });
  assert.equal(tail.matches.truncated, undefined);
});

test('large files are scanned in pieces: matches on and across a piece border', async () => {
  const CHUNK = 16 * 1024 * 1024;
  const big = Buffer.alloc(CHUNK * 2 + 4096, 0);
  at(big, CHUNK * 2 - 7, 'steam_api64.dll');                                       // text across the second border
  at(big, CHUNK + 12345, Buffer.from('637c777bf26b6fc53001672bfed7ab76', 'hex'));
  at(big, big.length - 16, 'expand 32-byte k');                                    // the very end
  const custom = `rule straddle {
  strings:
    $jump = { AA BB [100-200] CC DD EE FF 01 }
    $count = "tick-tock"
  condition:
    $jump at ${CHUNK - 60} and #count == 3 and $count in (${CHUNK - 4}..${CHUNK - 4})
}`;
  at(big, CHUNK - 60, Buffer.from([0xaa, 0xbb])); at(big, CHUNK - 60 + 2 + 150, Buffer.from([0xcc, 0xdd, 0xee, 0xff, 0x01]));
  at(big, 1000, 'tick-tock'); at(big, CHUNK - 4, 'tick-tock'); at(big, CHUNK + 5000, 'tick-tock');
  const file = await put('big.bin', big);
  const r = await rulesTool({ path: file, rules: custom, packs: ['middleware', 'crypto'] });
  assert.deepEqual(r.matches.items.map(m => [m.rule, m.strings[0].offset]), [['steamworks', CHUNK * 2 - 7], ['aes_tables', CHUNK + 12345], ['chacha_salsa_constant', big.length - 16], ['straddle', CHUNK - 60]]);
  assert.deepEqual(r.matches.items[3].strings, [{ id: '$jump', offset: CHUNK - 60, length: 157, data: 'hex:aabb0000000000000000000000000000…' }, { id: '$count', offset: 1000, length: 9, data: 'tick-tock', count: 3 }]);
  assert.equal(r.counts.bytes, big.length);
  const cut = await rulesTool({ path: file, packs: ['middleware', 'crypto'], maxBytes: CHUNK });
  assert.deepEqual(names(cut), []);
  assert.deepEqual(cut.partial, [{ file, size: big.length, scanned: CHUNK }]);
});

test('hostile input and bad arguments', async () => {
  const empty = await rulesTool({ path: await put('empty.bin', '') });
  assert.deepEqual([empty.counts.files, empty.matches.total], [0, 0]);
  assert.match(empty.next, /re_binary/);
  const noise = await rulesTool({ path: await put('noise.bin', crypto.createHash('sha512').update('x').digest()) });
  assert.equal(noise.matches.total, 0);
  // Every prefix of a file full of markers: nothing throws, whatever the cut.
  const full = Buffer.concat([Buffer.from('MZ'), Buffer.from('.vmp0\0\0\0UPX!UPX0'), wide('BattlEye'), Buffer.from('637c777bf26b6fc53001672bfed7ab76', 'hex'), Buffer.from('FORM1234GEN8 steam_api.dll')]);
  for (let n = 1; n <= full.length; n++) {
    const r = await rulesTool({ path: await put('prefix.bin', full.subarray(0, n)) });
    assert.equal(r.kind, 'rules');
  }
  assert.deepEqual(names(await rulesTool({ path: await put('prefix.bin', full) })), ['aes_tables', 'battleye', 'steamworks', 'upx', 'vmprotect']);
  const target = await put('t.bin', 'abc');
  await rejects(rulesTool({}), 'INVALID_ARGUMENT', /path is required/);
  await rejects(rulesTool({ path: path.join(dir, 'missing.bin') }), 'NOT_FOUND');
  await rejects(rulesTool({ path: target, limit: 0 }), 'INVALID_ARGUMENT');
  await rejects(rulesTool({ path: target, offset: 1.5 }), 'INVALID_ARGUMENT');
  await rejects(rulesTool({ path: target, maxBytes: 5 }), 'INVALID_ARGUMENT');
  await rejects(rulesTool({ path: target, packs: 'engines' }), 'INVALID_ARGUMENT');
  await rejects(rulesTool({ path: target, tags: [] }), 'INVALID_ARGUMENT');
  await rejects(rulesTool({ path: target, tags: ['no-such-tag'] }), 'INVALID_ARGUMENT', /No rules are selected/);
  await rejects(rulesTool({ path: target, rules: 42 }), 'INVALID_ARGUMENT');
  // A string that matches very often keeps counting; position tests on it are flagged, not silently wrong.
  const flood = await rulesTool({ path: await put('flood.bin', Buffer.alloc(8000, 0x61)), rules: 'rule flood { strings: $a = "aa" condition: #a == 7999 and not $a at 7998 }\n' });
  assert.deepEqual(names(flood), ['flood']);
  const blind = await rulesTool({ path: path.join(dir, 'flood.bin'), rules: 'rule flood { strings: $a = "aa" condition: $a at 7998 }\n' });
  assert.equal(blind.matches.total, 0);
  assert.equal(blind.warnings.some(w => /matched more than 1000 times/.test(w)), true);
});

test('a catastrophic user /regex/ is stopped, the scan finishes and says so', async () => {
  // /(a+)+$/ on 40 a's and a b backtracks for hours; before the fix this call never returned.
  const slow = Buffer.from(`${'a'.repeat(40)}b fast-marker`);
  const a = await put('slow/slow-a.txt', slow), b = await put('slow/slow-b.txt', slow);
  const rules = `rule slow_re { strings: $s = /(a+)+$/ condition: $s }
rule fast_text { strings: $t = "fast-marker" condition: $t }
rule fast_re { strings: $r = /fast-[a-z]+/ condition: $r }`;
  const t0 = Date.now();
  const r = await rulesTool({ path: path.dirname(a), rules }, { regexTimeMs: 200, regexBudgetMs: 5000 });
  assert.ok(Date.now() - t0 < 4000, `the scan must end quickly, took ${Date.now() - t0} ms`);
  const hits = r.matches.items.map(m => `${path.basename(m.file)}:${m.rule}`).sort();
  assert.deepEqual(hits, ['slow-a.txt:fast_re', 'slow-a.txt:fast_text', 'slow-b.txt:fast_re', 'slow-b.txt:fast_text'], 'the other rules, regexes included, still match');
  const stopped = r.warnings.filter(w => /regular expression \$s was stopped/.test(w));
  assert.equal(stopped.length, 1, 'stopped once, then not run again on the next file');
  assert.match(stopped[0], /rule slow_re: .* after 200 ms on slow-a\.txt and not used for the rest of the scan/);
  // The default limits also end it (2 s per file), so the MCP server keeps answering.
  const d0 = Date.now();
  const def = await rulesTool({ path: b, rules: 'rule slow_re { strings: $s = /(a+)+$/ condition: $s }' });
  assert.ok(Date.now() - d0 < 6000);
  assert.equal(def.matches.total, 0);
  assert.match(def.warnings.join('\n'), /stopped after 2000 ms/);
});

test('the regex budget of one scan skips the rest and names where it started skipping', async () => {
  const slow = Buffer.from(`${'a'.repeat(40)}b`);
  const sub = path.join(dir, 'budget');
  await put('budget/1.txt', slow); await put('budget/2.txt', slow); await put('budget/3.txt', slow);
  const rules = 'rule s1 { strings: $s = /(a+)+$/ condition: $s }\nrule s2 { strings: $s = /(a|aa)+$/ condition: $s }\nrule s3 { strings: $s = /(a*)*$/ condition: $s }';
  const r = await rulesTool({ path: sub, rules }, { regexTimeMs: 150, regexBudgetMs: 250 });
  assert.equal(r.matches.total, 0);
  assert.match(r.warnings.join('\n'), /used up their 0\.25 s for this scan; from \S+ on they were not run/);
});
