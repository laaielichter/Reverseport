// Tests for port/src/secrets.mjs. Fixtures are built in code. Every credential-shaped string below is made up
// and assembled from pieces at run time, so this file itself holds no token-shaped literal.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { tempDir } from './helpers.mjs';

process.env.REVERSEPORT_HOME = await tempDir('rp-secrets-home-');
const { secretsTool, redact, KINDS } = await import('../src/secrets.mjs');

const rejects = (promise, code) => assert.rejects(promise, e => { assert.equal(e.code, code, `${e.code}: ${e.message}`); return true; });
const dir = await tempDir('rp-secrets-');
const put = async (name, content) => { const p = path.join(dir, name); await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, content); return p; };
const find = (r, kind) => r.hits.items.filter(h => h.kind === kind);
const all = { limit: 1000 };

// Made-up values in the documented shapes.
const FAKE = {
  aws: 'AKIA' + 'Q7ZP2LMX9VB4TRK8',
  google: 'AIza' + 'B3kq9Zt7LmX2vN8pR4wY6uJ1hG5fD0cAeQx',
  github: 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
  gitlab: 'glpat-' + 'x9Y8z7W6v5U4t3S2r1Q0',
  slack: 'xoxb-' + '123456789012-abcdefABCDEF',
  stripe: 'sk_' + 'live_' + '4eC39HqLyjWDarjtT1zdp7dc',
  stripePublic: 'pk_' + 'test_' + 'TYooMQauvdEDq54NiTphI7jx',
  twilio: 'AC' + '0123456789abcdef0123456789abcdef',
  sendgrid: 'SG.' + 'abcdefghijklmnopqrstuv' + '.' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq',
};
const b64url = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const JWT = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: '1234567890', name: 'Test' })}.${'s1Gn4tur3'.repeat(4)}`;

test('plain text: URLs grouped by host, endpoints, IPs, e-mail, buckets, Firebase, with exact offsets', async () => {
  const text = [
    'const API = "https://api.game-backend.io/v2/login";',
    'fetch("https://api.game-backend.io/v2/scores?top=10")',
    'ws = "wss://live.game-backend.io:8443/socket"',
    'route("/api/v1/players/{id}")',
    'server=203.0.113.77:27015 fallback=198.51.100.9',
    'mail support@game-studio.io for help, not icon@2x.png',
    'cdn: game-assets.s3.eu-west-1.amazonaws.com and gs://game-saves-prod',
    'db: https://my-game-1234.firebaseio.com/scores.json',
    '',
  ].join('\n');
  const file = await put('plain.js', text);
  const r = await secretsTool({ path: file, ...all });
  assert.equal(r.kind, 'secrets');
  assert.equal(r.counts.files, 1);
  assert.equal(r.counts.bytes, text.length);
  const urls = find(r, 'url');
  const login = urls.find(u => u.value === 'https://api.game-backend.io/v2/login');
  assert.deepEqual(login, { kind: 'url', value: 'https://api.game-backend.io/v2/login', file, offset: text.indexOf('https://api'), encoding: 'ascii', confidence: 'high', why: 'https URL', host: 'api.game-backend.io' });
  assert.deepEqual(r.hosts.items.find(h => h.host === 'api.game-backend.io'), { host: 'api.game-backend.io', urls: 2, paths: ['/v2/login', '/v2/scores'] });
  assert.equal(urls.some(u => u.value === 'wss://live.game-backend.io:8443/socket' && u.host === 'live.game-backend.io'), true);
  assert.deepEqual(find(r, 'endpoint').map(e => [e.value, e.offset]), [['/api/v1/players/{id}', text.indexOf('/api/v1')]]);
  assert.deepEqual(find(r, 'ip').map(i => [i.value, i.confidence]), [['203.0.113.77:27015', 'high'], ['198.51.100.9', 'medium']]);
  assert.deepEqual(find(r, 'email').map(e => e.value), ['support@game-studio.io']);
  assert.deepEqual(find(r, 'bucket').map(b => b.value).sort(), ['game-assets.s3.eu-west-1.amazonaws.com', 'gs://game-saves-prod']);
  assert.deepEqual(find(r, 'firebase').map(b => b.value), ['my-game-1234.firebaseio.com']);
  assert.equal(r.counts.byKind.url, urls.length);
  assert.equal(r.counts.secrets, 0);
  assert.match(r.next, /re_probe/);
});

test('credential formats are found and redacted by default; reveal shows them', async () => {
  const lines = Object.entries(FAKE).map(([name, value]) => `${name}: "${value}"`);
  const text = lines.join('\n') + `\nsession ${JWT}\nhook https://hooks.slack.com/services/T00000000/B00000000/${'x'.repeat(24)}\n`;
  const file = await put('creds.txt', text);
  const r = await secretsTool({ path: file, ...all });
  const expectKind = { aws: 'aws_access_key', google: 'google_api_key', github: 'github_token', gitlab: 'gitlab_token', slack: 'slack_token', stripe: 'stripe_key', stripePublic: 'stripe_key', twilio: 'twilio_sid', sendgrid: 'sendgrid_key' };
  for (const [name, kind] of Object.entries(expectKind)) {
    const hit = r.hits.items.find(h => h.kind === kind && h.offset === text.indexOf(FAKE[name]));
    assert.ok(hit, `${name} not found`);
    assert.equal(hit.value, redact(FAKE[name]));
    assert.equal(hit.redacted, true);
    assert.equal(hit.encoding, 'ascii');
  }
  assert.match(redact(FAKE.aws), /^AKIA…\[redacted, 20 chars, id:[0-9a-f]{12}\]$/);
  assert.equal(redact(FAKE.aws), redact(FAKE.aws), 'the same value gets the same id within a run');
  assert.notEqual(redact(FAKE.aws), redact(FAKE.aws.replace(/.$/, 'Q')));
  assert.equal(JSON.stringify(r).includes(FAKE.aws.slice(4)), false);
  assert.equal(JSON.stringify(r).includes(FAKE.github.slice(8)), false);
  assert.equal(JSON.stringify(r).includes('x'.repeat(24)), false, 'the Slack webhook path is masked in the URL hit too');
  assert.equal(find(r, 'aws_access_key')[0].confidence, 'high');
  assert.equal(find(r, 'twilio_sid')[0].confidence, 'medium');
  assert.equal(find(r, 'stripe_key').find(h => /publishable/.test(h.why)).confidence, 'medium');
  const jwt = find(r, 'jwt')[0];
  assert.deepEqual([jwt.offset, jwt.confidence, jwt.why, jwt.redacted], [text.indexOf(JWT), 'high', 'JSON Web Token, header alg HS256', true]);
  assert.match(r.redaction, /^on/);
  assert.equal(r.counts.secrets >= 11, true);

  const open = await secretsTool({ path: file, reveal: true, ...all });
  assert.equal(find(open, 'aws_access_key')[0].value, FAKE.aws);
  assert.equal(find(open, 'jwt')[0].value, JWT);
  assert.equal(find(open, 'aws_access_key')[0].redacted, undefined);
  assert.match(open.redaction, /^off/);
});

test('look-alikes are not credentials', async () => {
  const notJwt = `eyJ${'A'.repeat(20)}.eyJ${'B'.repeat(20)}.${'C'.repeat(20)}`; // header is not JSON with alg
  const text = `id XAKIA${'A'.repeat(16)} key=${FAKE.aws}Z ${notJwt} v1.2.3.4 version "2.0.1.15" 999.1.1.1 a@b.png\n`;
  const r = await secretsTool({ path: await put('lookalike.txt', text), ...all });
  assert.equal(find(r, 'aws_access_key').length, 0);
  assert.equal(find(r, 'jwt').length, 0);
  assert.equal(find(r, 'email').length, 0);
  assert.deepEqual(find(r, 'ip').map(i => [i.value, i.confidence]), [['1.2.3.4', 'low'], ['2.0.1.15', 'low']]);
});

test('private key blocks: reported whole, never printed unless revealed', async () => {
  const body = crypto.randomBytes(96).toString('base64');
  const pem = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
  const text = `# config\n${pem}\ntrailer -----BEGIN PRIVATE KEY-----\ncut off`;
  const file = await put('key.pem', text);
  const r = await secretsTool({ path: file, kinds: ['private_key'] });
  assert.equal(r.hits.total, 2);
  assert.deepEqual([r.hits.items[0].offset, r.hits.items[0].why, r.hits.items[0].value], [9, 'PEM RSA PRIVATE KEY block', redact(pem)]);
  assert.match(r.hits.items[1].why, /without its END line/);
  assert.equal(JSON.stringify(r).includes(body.slice(0, 20)), false);
  const open = await secretsTool({ path: file, kinds: ['private_key'], reveal: true });
  assert.equal(open.hits.items[0].value.startsWith('-----BEGIN RSA PRIVATE KEY----- '), true);
  assert.equal(open.hits.items[0].value.length <= 301, true);
});

test('generic assignments need entropy; high-entropy strings are low confidence', async () => {
  const strong = 'q7Zp2LmX9vB4tRk8Wd3N';
  const blob = crypto.createHash('sha512').update('fixture').digest('base64').replace(/[+/=]/g, 'x').slice(0, 64);
  const text = `api_key = "${strong}"\npassword: "changeme"\nsecret=aaaaaaaaaaaaaaaa\ntoken = undefined\nclient_secret: 'banana-banana'\ndata ${blob}\npath /usr/lib/python3/dist-packages/some_module_name_here/file\n`;
  const r = await secretsTool({ path: await put('assign.env', text), ...all });
  const generic = find(r, 'generic_secret');
  assert.equal(generic.length, 1);
  assert.deepEqual([generic[0].value, generic[0].confidence, generic[0].offset], [redact(strong), 'medium', 0]);
  assert.match(generic[0].why, /assigned to "api_key", entropy \d\.\d bits\/char/);
  const entropy = find(r, 'high_entropy');
  assert.deepEqual(entropy.map(h => [h.value, h.confidence]), [[redact(blob), 'low']]);
  assert.match(entropy[0].why, /high-entropy/);
});

test('URLs with credentials inside are masked', async () => {
  const text = 'db = "https://admin:Sup3rS3cretPw@db.internal.example-game.io:5432/main"\nget https://files.game-cdn.io/dl?file=a.zip&api_key=Zx9Kq2Lm8Vb4Tr7Wd1\n';
  const file = await put('urlcreds.txt', text);
  const r = await secretsTool({ path: file, kinds: ['url'] });
  const db = r.hits.items.find(h => h.host === 'db.internal.example-game.io');
  assert.equal(db.value, `https://admin:${redact('Sup3rS3cretPw')}@db.internal.example-game.io:5432/main`);
  assert.deepEqual([db.redacted, db.why], [true, 'URL that carries a user name and password']);
  const dl = r.hits.items.find(h => h.host === 'files.game-cdn.io');
  assert.equal(dl.value, `https://files.game-cdn.io/dl?file=a.zip&api_key=${redact('Zx9Kq2Lm8Vb4Tr7Wd1')}`);
  assert.equal(r.counts.secrets, 2);
  const open = await secretsTool({ path: file, kinds: ['url'], reveal: true });
  assert.equal(open.hits.items.some(h => h.value.includes('Sup3rS3cretPw')), true);
});

test('tokens in URL paths are masked in the hit and in the host table: Telegram bot, Discord webhook', async () => {
  const bot = ['AAH', 'dqTcvCH1vGWJxfSeofSAs0K5PALDsawQ'].join(''), hook = ['Zx9', '_testWebhookToken0123456789abcdef'].join('');
  const file = await put('pathcreds.js', `a("https://api.telegram.org/bot123456789:${bot}/sendMessage")\nb("https://discord.com/api/webhooks/112233445566778899/${hook}")\n`);
  const r = await secretsTool({ path: file, kinds: ['url'] });
  const tg = r.hits.items.find(h => h.host === 'api.telegram.org'), dc = r.hits.items.find(h => h.host === 'discord.com');
  assert.equal(tg.value, `https://api.telegram.org/bot123456789:${redact(bot)}/sendMessage`);
  assert.deepEqual([tg.redacted, tg.why], [true, 'Telegram bot URL with its bot token']);
  assert.equal(dc.value, `https://discord.com/api/webhooks/112233445566778899/${redact(hook)}`);
  assert.deepEqual(r.hosts.items.find(h => h.host === 'api.telegram.org').paths, ['/bot123456789:[redacted]/sendMessage']);
  assert.deepEqual(r.hosts.items.find(h => h.host === 'discord.com').paths, ['/api/webhooks/112233445566778899/[redacted]']);
  assert.ok(!JSON.stringify(r).includes(bot) && !JSON.stringify(r).includes(hook));
  const open = await secretsTool({ path: file, kinds: ['url'], reveal: true });
  assert.ok(open.hits.items.some(h => h.value.includes(bot)), 'reveal shows them');
});

test('UTF-16LE and base64 layers', async () => {
  const wideUrl = 'https://telemetry.wide-game.net/report';
  const hidden = `{"endpoint":"https://hidden.b64-game.net/config","key":"${FAKE.aws}"}`;
  const encoded = Buffer.from(hidden).toString('base64');
  const bin = Buffer.concat([crypto.randomBytes(0), Buffer.from([1, 2, 3, 0, 0xff, 0xfe, 7, 0]), Buffer.from(wideUrl, 'utf16le'), Buffer.from([0, 0, 9, 9]), Buffer.from(`\x01\x02${encoded}\x00`, 'latin1')]);
  const file = await put('layers.bin', bin);
  const r = await secretsTool({ path: file, ...all });
  const wide = r.hits.items.find(h => h.value === wideUrl);
  assert.deepEqual([wide.encoding, wide.offset, wide.kind], ['utf16le', 8, 'url']);
  const inner = r.hits.items.find(h => h.value === 'https://hidden.b64-game.net/config');
  assert.deepEqual([inner.encoding, inner.offset], ['base64', bin.indexOf(encoded)]);
  const key = find(r, 'aws_access_key')[0];
  assert.deepEqual([key.encoding, key.value], ['base64', redact(FAKE.aws)]);
  assert.deepEqual(r.counts.byEncoding.utf16le, 1);
  assert.equal(r.counts.byEncoding.base64 >= 2, true);
});

test('single-byte XOR: only keys that decode to a URL or the DOS stub text', async () => {
  const xor = (s, key) => Buffer.from(s, 'latin1').map(b => b ^ key);
  const url = 'https://c2.xor-game.net/beacon?id=7';
  const stub = 'This program cannot be run in DOS mode.';
  const bin = Buffer.concat([Buffer.alloc(16, 0xaa), xor(url, 0x5a), Buffer.from([0x5a ^ 0x00]), Buffer.alloc(8, 0x11), xor(stub, 0x37), Buffer.from([0x37 ^ 0x0d]), xor('just some text without a marker', 0x21)]);
  const file = await put('xor.bin', bin);
  const r = await secretsTool({ path: file, ...all });
  const hit = r.hits.items.find(h => h.kind === 'url');
  assert.deepEqual([hit.value, hit.encoding, hit.key, hit.offset, hit.host], [url, 'xor', '0x5a', 16, 'c2.xor-game.net']);
  const pe = find(r, 'xor_string')[0];
  assert.deepEqual([pe.value, pe.key, pe.offset, pe.confidence], [stub, '0x37', 16 + url.length + 1 + 8, 'high']);
  assert.match(pe.why, /XOR key 0x37/);
  assert.equal(r.hits.total, 2);
});

test('stack strings: byte and dword stores through rbp and rsp', async () => {
  const mov8bp = (disp, ch) => Buffer.from([0xc6, 0x45, disp & 0xff, ch.charCodeAt(0)]);
  const mov32bp = (disp, four) => Buffer.concat([Buffer.from([0xc7, 0x45, disp & 0xff]), Buffer.from(four, 'latin1')]);
  const mov8sp = (disp, ch) => Buffer.from([0xc6, 0x44, 0x24, disp, ch.charCodeAt(0)]);
  const mov32sp = (disp, four) => Buffer.concat([Buffer.from([0xc7, 0x44, 0x24, disp]), Buffer.from(four, 'latin1')]);
  const bytewise = [...'cmd.exe /c\0'].map((ch, i) => mov8bp(-0x20 + i, ch));
  // Stored out of order and four characters at a time: "http://stack-game.net/x\0"
  const dwords = ['http', '://s', 'tack', '-gam', 'e.ne', 't/x\0'].map((four, i) => mov32sp(0x10 + 4 * i, four)).reverse();
  const mixed = [mov32bp(-0x10, 'play'), mov32bp(-0x0c, 'er_s'), mov8bp(-0x08, 'a'), mov8bp(-0x07, 'v'), mov8bp(-0x06, 'e'), mov8bp(-0x05, '\0')];
  const tooShort = [mov8sp(0, 'a'), mov8sp(1, 'b')];
  const code = Buffer.concat([Buffer.from([0x55, 0x48, 0x89, 0xe5]), ...bytewise, Buffer.from([0x90, 0x90]), ...dwords, Buffer.from([0xc3, 0x90]), ...mixed, Buffer.from([0xc3]), ...tooShort, Buffer.from([0xc3, 0, 0])]);
  const file = await put('stack.bin', code);
  const r = await secretsTool({ path: file, ...all });
  const stack = find(r, 'stack_string');
  assert.deepEqual(stack.map(s => [s.value, s.offset, s.encoding]).sort((a, b) => a[1] - b[1]), [
    ['cmd.exe /c', 4, 'stack'], ['http://stack-game.net/x', 4 + 44 + 2, 'stack'], ['player_save', 4 + 44 + 2 + 48 + 2, 'stack']]);
  assert.match(stack.find(s => s.value === 'cmd.exe /c').why, /11 mov instructions/);
  const url = find(r, 'url')[0];
  assert.deepEqual([url.value, url.encoding, url.offset], ['http://stack-game.net/x', 'stack', 50]);
});

test('noise is kept, tagged and sorted last', async () => {
  const text = '<svg xmlns="http://www.w3.org/2000/svg"> see https://www.apache.org/licenses/LICENSE-2.0 mail a.person@example.com\nhttp://ocsp.digicert.com real https://real.game-api.io/x 0.0.0.0\n';
  const r = await secretsTool({ path: await put('noise.xml', text), ...all });
  const kinds = r.hits.items.map(h => [h.value, Boolean(h.noise)]);
  assert.deepEqual(kinds[0], ['https://real.game-api.io/x', false]);
  assert.deepEqual(kinds.slice(1).every(k => k[1]), true);
  assert.equal(r.counts.noise, 5);
  assert.equal(r.hits.items.find(h => h.value === 'http://www.w3.org/2000/svg').noise, true);
  assert.equal(r.hosts.items[0].host, 'real.game-api.io');
  assert.equal(r.hosts.items.at(-1).noise, true);
});

test('kinds, match, limit and offset', async () => {
  const text = Array.from({ length: 12 }, (_, i) => `https://host${String(i).padStart(2, '0')}.paging-game.io/p${i} user${i}@paging-game.io`).join('\n');
  const file = await put('paging.txt', text);
  const onlyUrls = await secretsTool({ path: file, kinds: ['url'], limit: 5 });
  assert.deepEqual([onlyUrls.hits.total, onlyUrls.hits.shown, onlyUrls.hits.truncated, onlyUrls.counts.hits], [12, 5, true, 12]);
  assert.deepEqual(onlyUrls.hits.items.map(h => h.host), ['host00', 'host01', 'host02', 'host03', 'host04'].map(h => `${h}.paging-game.io`));
  const lastPage = await secretsTool({ path: file, kinds: ['url'], limit: 5, offset: 10 });
  assert.deepEqual([lastPage.hits.shown, lastPage.hits.truncated, lastPage.hits.offset], [2, undefined, 10]);
  const matched = await secretsTool({ path: file, match: 'USER1' });
  assert.deepEqual(matched.hits.items.map(h => h.value), ['user1@paging-game.io', 'user10@paging-game.io', 'user11@paging-game.io']);
  assert.equal(matched.counts.hits, 24);
  await rejects(secretsTool({ path: file, kinds: ['passwords'] }), 'INVALID_ARGUMENT');
  await rejects(secretsTool({ path: file, kinds: [] }), 'INVALID_ARGUMENT');
  await rejects(secretsTool({ path: file, limit: 0 }), 'INVALID_ARGUMENT');
  await rejects(secretsTool({ path: file, reveal: 'yes' }), 'INVALID_ARGUMENT');
  assert.equal(KINDS.includes('url') && KINDS.includes('stack_string'), true);
});

test('folders: walked, ignored folders skipped, the same value counted once', async () => {
  const root = await tempDir('rp-secrets-tree-');
  const write = async (rel, content) => { await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await fs.writeFile(path.join(root, rel), content); };
  await write('src/a.js', 'x = "https://shared.tree-game.io/a"; y = "https://only-a.tree-game.io/"');
  await write('src/deep/b.js', 'x = "https://shared.tree-game.io/a"');
  await write('node_modules/pkg/index.js', 'x = "https://ignored.tree-game.io/"');
  await write('.git/config', 'url = https://git.tree-game.io/repo.git');
  await write('empty.bin', '');
  const r = await secretsTool({ path: root, kinds: ['url'] });
  assert.equal(r.counts.files, 2);
  assert.deepEqual(r.hits.items.map(h => [h.value, h.file, h.count]), [
    ['https://shared.tree-game.io/a', 'src/a.js', 2], ['https://only-a.tree-game.io/', 'src/a.js', undefined]]);
});

test('large files are streamed in overlapping pieces: border hits are found once, at the right offset', async () => {
  const filler = n => Buffer.alloc(n, 0x00);
  const parts = [], expected = [];
  let size = 0;
  const add = b => { parts.push(b); size += b.length; };
  // chunkBytes 4096 → overlap 1024; put hits on and around every piece border.
  for (let i = 0; i < 40; i++) {
    const url = `https://n${String(i).padStart(2, '0')}.stream-game.io/path/${'p'.repeat(i % 7)}`;
    add(filler(700 + (i * 37) % 300));
    expected.push([url, size]);
    add(Buffer.from(url, 'latin1'));
  }
  add(filler(500));
  const wide = 'https://wide.stream-game.io/w';
  expected.push([wide, size]);
  add(Buffer.from(wide, 'utf16le'));
  add(filler(3000));
  const file = await put('big.bin', Buffer.concat(parts));
  const whole = await secretsTool({ path: file, kinds: ['url'], ...all });
  const streamed = await secretsTool({ path: file, kinds: ['url'], chunkBytes: 4096, ...all });
  const view = r => r.hits.items.map(h => [h.value, h.offset, h.count ?? 1]).sort((a, b) => a[1] - b[1]);
  assert.deepEqual(view(whole), expected.map(([v, o]) => [v, o, 1]));
  assert.deepEqual(view(streamed), view(whole));
  assert.equal(streamed.counts.bytes, size);
  // A hit that straddles a border exactly is still whole.
  const straddle = Buffer.concat([Buffer.alloc(4096 - 1024 - 10, 0x20), Buffer.from('https://straddle.stream-game.io/exactly/on/the/border'), Buffer.alloc(6000, 0x20)]);
  const s = await secretsTool({ path: await put('straddle.bin', straddle), kinds: ['url'], chunkBytes: 4096 });
  assert.deepEqual(s.hits.items.map(h => [h.value, h.offset, h.count]), [['https://straddle.stream-game.io/exactly/on/the/border', 4096 - 1024 - 10, undefined]]);
});

test('hostile and empty input: no crash, clear errors, maxBytes marks a partial search', async () => {
  const empty = await secretsTool({ path: await put('empty.dat', '') });
  assert.deepEqual([empty.counts.files, empty.counts.hits, empty.hits.total], [0, 0, 0]);
  assert.match(empty.next, /re_binary/);
  const garbage = await secretsTool({ path: await put('garbage.dat', crypto.randomBytes(200000)), ...all });
  assert.equal(garbage.hits.items.every(h => h.confidence === 'low' || h.kind !== 'url'), true);
  // Truncated instruction and wide runs at the very end of a file.
  for (const tail of [[0xc6], [0xc6, 0x45], [0xc7, 0x44, 0x24], [0xc7, 0x45, 0x10, 0x41], [0x41, 0x00, 0x42], [0x68 ^ 5, 0x74 ^ 5, 0x74 ^ 5]]) {
    const r = await secretsTool({ path: await put('tail.dat', Buffer.concat([Buffer.from('https://tail.game.io/x '), Buffer.from(tail)])) });
    assert.equal(r.hits.items[0].value, 'https://tail.game.io/x');
  }
  const long = await put('long.txt', `https://first.partial-game.io/ ${' '.repeat(5000)} https://second.partial-game.io/`);
  const part = await secretsTool({ path: long, maxBytes: 2048, kinds: ['url'] });
  assert.deepEqual(part.hits.items.map(h => h.host), ['first.partial-game.io']);
  assert.deepEqual(part.partial, [{ file: long, size: 5063, searched: 2048 }]);
  await rejects(secretsTool({}), 'INVALID_ARGUMENT');
  await rejects(secretsTool({ path: path.join(dir, 'nope.bin') }), 'NOT_FOUND');
  await rejects(secretsTool({ path: long, maxBytes: 10 }), 'INVALID_ARGUMENT');
  await rejects(secretsTool({ path: long, match: 5 }), 'INVALID_ARGUMENT');
});
