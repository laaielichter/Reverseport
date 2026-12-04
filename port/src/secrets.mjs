// re_secrets: the strings an analyst wants first. URLs and endpoints, IPs, e-mail addresses, buckets, JWTs,
// private keys and well-known credential formats, found in plain ASCII and behind four simple layers
// (UTF-16LE, base64, single-byte XOR, x86/x64 stack strings). Read-only: nothing is decrypted or executed,
// and credential values are redacted unless the caller asks for them.
import fsSync from 'node:fs';
import path from 'node:path';
import { RPError, statOrNull, walk, fingerprint, MiB, compileMatcher } from './util.mjs';

const WHOLE_READ = 64 * MiB;      // files up to this size are read in one piece
const CHUNK = 32 * MiB;           // larger files: pieces of this size ...
const OVERLAP = 64 * 1024;        // ... that overlap by this much, so a hit on a border is still seen whole
const LEAD = 256;                 // bytes kept before a piece so "not preceded by" checks see real context
const MAX_FILES = 5000;
const MAX_HITS = 50000;           // unique hits kept per run
const MAX_LAYER_TEXT = 16 * MiB;  // decoded text kept per layer and piece
const MAX_ENTROPY_HITS = 200;     // low-confidence high-entropy candidates per file
const CAP = 300;                  // target text shown in answers

export const SECRET_KINDS = ['private_key', 'aws_access_key', 'google_api_key', 'github_token', 'gitlab_token', 'slack_token', 'stripe_key', 'twilio_sid', 'sendgrid_key', 'jwt', 'generic_secret', 'high_entropy'];
export const KINDS = [...SECRET_KINDS, 'firebase', 'bucket', 'url', 'endpoint', 'ip', 'email', 'xor_string', 'stack_string'];
const KIND_RANK = Object.fromEntries(KINDS.map((k, i) => [k, i]));
const CONFIDENCE_RANK = { high: 0, medium: 1, low: 2 };
const isSecret = kind => SECRET_KINDS.includes(kind);

const cap = s => (s.length > CAP ? s.slice(0, CAP) + '…' : s);
/** Redacted form: enough to recognise the value and to compare two finds, not enough to use it. */
export const redact = value => `${value.slice(0, 4)}…[redacted, ${value.length} chars, id:${fingerprint(Buffer.from(value, 'latin1'))}]`;

function intArg(value, name, fallback, min, max) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new RPError('INVALID_ARGUMENT', `${name} must be a whole number from ${min} to ${max}.`);
  return value;
}

/** Shannon entropy of a string in bits per character. */
function textEntropy(s) {
  const counts = new Map();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let e = 0;
  for (const c of counts.values()) { const p = c / s.length; e -= p * Math.log2(p); }
  return e;
}

// ---------------------------------------------------------------- noise
const NOISE_HOSTS = ['w3.org', 'xmlsoap.org', 'openxmlformats.org', 'schemas.microsoft.com', 'schemas.android.com', 'example.com', 'example.org', 'example.net',
  'purl.org', 'json-schema.org', 'ns.adobe.com', 'apache.org', 'opensource.org', 'creativecommons.org', 'gnu.org', 'spdx.org', 'xml.org', 'relaxng.org'];
const NOISE_PATH = /licen[sc]e|\/MPL\/|\/[AL]?GPL|\/DTDs?\/|\.dtd$|\.xsd$|xmlns/i;
const isNoiseHost = host => NOISE_HOSTS.some(n => host === n || host.endsWith(`.${n}`)) || /^(crl\d*|ocsp\d*)\./.test(host); // schemas, licences, certificate plumbing
const NOT_A_TLD = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'ico', 'js', 'mjs', 'ts', 'css', 'json', 'xml', 'html', 'htm', 'txt', 'md', 'dll', 'exe', 'so', 'dylib',
  'h', 'c', 'cc', 'cpp', 'hpp', 'cs', 'py', 'lua', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'gd', 'tres', 'tscn', 'pak', 'bin', 'dat', 'cfg', 'ini', 'log', 'lib', 'obj', 'o', 'a']);
const PLACEHOLDER = /^(?:true|false|null|none|nil|undefined|changeme|placeholder|password|secret|example|required|optional|string|token)$|^[x*.<>{}$%_-]+$|^(?:your|my|the)[_-]|^\$\{|^%[sd]|^<|^\{\{/i;

// ---------------------------------------------------------------- detectors
// Each detector: a global regular expression with bounded repeats, and a check that returns null (not a hit) or
// { value?, confidence, why, ... }. `plainOnly` detectors do not run on decoded layers.
const URL_PARTS = /^([a-z0-9+.-]+):\/\/(?:([^@/]*)@)?(\[[0-9a-f:.]+\]|[^:/?#]*)(?::(\d{1,5}))?([/?#].*)?$/i;

// Hosts whose URL path carries the credential itself: (lead)(secret), the secret is masked.
const PATH_CREDENTIALS = [
  { host: /^hooks\.slack\.com$/, path: /(\/services\/)([^?#]+)/, why: 'Slack incoming-webhook URL' },
  { host: /^api\.telegram\.org$/, path: /(\/(?:file\/)?bot\d{3,}:)([A-Za-z0-9_-]{20,})/, why: 'Telegram bot URL with its bot token' },
  { host: /^(?:(?:canary|ptb)\.)?discord(?:app)?\.com$/, path: /(\/api\/(?:v\d+\/)?webhooks\/\d+\/)([A-Za-z0-9_-]{20,})/, why: 'Discord webhook URL with its token' },
];

function checkUrl(match) {
  const value = match.replace(/[.,;:!?)\]}'"]+$/, '').slice(0, 2000);
  const m = URL_PARTS.exec(value);
  if (!m) return null;
  const host = m[3].toLowerCase();
  if (!host || !/[a-z0-9]/.test(host)) return null;
  const pathPart = (m[5] ?? '/').replace(/[?#].*$/, '') || '/';
  const template = /[%{}$<>*]/.test(host);
  const named = host.includes('.') || host === 'localhost' || host.startsWith('[');
  const out = { value, host, path: cap(pathPart), confidence: template || !named ? 'low' : 'high', why: template ? 'URL template: the host is filled in at run time' : named ? `${m[1].toLowerCase()} URL` : 'URL with a single-label host' };
  if (m[2]?.includes(':')) {
    const [user, ...rest] = m[2].split(':');
    const password = rest.join(':');
    if (password) { out.masked = value.replace(`${user}:${password}@`, `${user}:${redact(password)}@`); out.confidence = 'high'; out.why = 'URL that carries a user name and password'; }
  } else if (m[2] && m[2].length >= 20) {
    // A long user part without a password is a token (https://<token>@github.com/…), not a user name.
    out.masked = value.replace(`${m[2]}@`, `${redact(m[2])}@`); out.confidence = 'high'; out.why = 'URL that carries a token as its user name';
  }
  // Credentials that travel in the URL itself: Slack webhook paths, Telegram bot tokens and Discord webhook tokens in
  // the path, and key/token/signature query values. The path is masked too, since hosts list it.
  const inPath = PATH_CREDENTIALS.find(p => p.host.test(host) && p.path.test(pathPart));
  const base = out.masked ?? value;
  const hidden = inPath
    ? base.replace(inPath.path, (all, lead, secret) => lead + redact(secret))
    : base.replace(/([?&][A-Za-z0-9_.-]{0,30}(?:key|token|secret|password|passwd|signature|sig|auth|jwt)=)([^&#]{6,})/gi, (all, lead, secret) => lead + redact(secret));
  if (hidden !== base) { out.masked = hidden; out.why = inPath ? inPath.why : 'URL with a credential in its query'; if (inPath) out.path = cap(pathPart.replace(inPath.path, (all, lead) => `${lead}[redacted]`)); }
  if (isNoiseHost(host) || NOISE_PATH.test(pathPart)) { out.noise = true; out.why = 'schema, licence or certificate URL (noise)'; }
  return out;
}

function checkIp(match, text, index) {
  const [address, port] = match.split(':');
  const octets = address.split('.').map(Number);
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return null;
  if (port !== undefined) return { confidence: 'high', why: 'IPv4 address with a port' };
  if (octets[0] === 0 || octets[0] === 255 || address === '127.0.0.1') return { confidence: 'low', why: 'bind-all, loopback or broadcast address', noise: true };
  if (/v(?:er(?:sion)?)?[ ="':]{0,3}$/i.test(text.slice(Math.max(0, index - 12), index)) || octets.every(o => o <= 20)) return { confidence: 'low', why: 'four dotted numbers that look like a version' };
  const privateRange = octets[0] === 10 || (octets[0] === 192 && octets[1] === 168) || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31);
  return { confidence: 'medium', why: privateRange ? 'IPv4 address in a private range' : 'IPv4 address' };
}

function checkEmail(match) {
  const domain = match.slice(match.lastIndexOf('@') + 1).toLowerCase();
  const tld = domain.slice(domain.lastIndexOf('.') + 1);
  if (NOT_A_TLD.has(tld) || /^\d/.test(tld)) return null;
  const local = match.slice(0, match.lastIndexOf('@'));
  if (/^[._%+-]|[.]$/.test(local)) return null;
  const noise = isNoiseHost(domain);
  return { confidence: local.length < 2 ? 'low' : 'medium', why: noise ? 'e-mail address at a documentation domain (noise)' : 'e-mail address', ...(noise ? { noise: true } : {}) };
}

function checkJwt(match) {
  // A JWT is three base64url parts; the first decodes to a JSON header that names the algorithm.
  let header;
  try { header = JSON.parse(Buffer.from(match.split('.')[0], 'base64url').toString('utf8')); } catch { return null; }
  if (!header || typeof header !== 'object' || typeof header.alg !== 'string') return null;
  return { confidence: 'high', why: `JSON Web Token, header alg ${cap(header.alg).slice(0, 20)}` };
}

function checkGeneric(match, text, index, groups) {
  const value = groups[2].replace(/[.,;]+$/, '');
  if (value.length < 8 || PLACEHOLDER.test(value)) return null;
  const mixed = /[0-9]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value));
  const e = textEntropy(value);
  if (!mixed || e < 3) return null; // a plain word or identifier, not a key
  return { value, confidence: e >= 3.5 && value.length >= 16 ? 'medium' : 'low', why: `assigned to "${groups[1].toLowerCase()}", entropy ${e.toFixed(1)} bits/char` };
}

function checkEntropy(match) {
  const value = match.replace(/=+$/, '');
  if (value.startsWith('eyJ')) return null; // base64 of a JSON object: the JWT detector's business
  if (!/[a-z]/.test(value) || !/[A-Z]/.test(value) || !/[0-9]/.test(value)) return null;
  if ((value.match(/[/_-]/g)?.length ?? 0) > value.length / 8) return null; // paths and identifiers
  const e = textEntropy(value);
  if (e < 4.5) return null;
  return { confidence: 'low', why: `high-entropy string (${e.toFixed(1)} bits/char): may be a key, a hash or packed data` };
}

const fixed = (confidence, why) => () => ({ confidence, why });
const B = '(?<![A-Za-z0-9_])', E = '(?![A-Za-z0-9_])'; // token borders
const DETECTORS = [
  { kind: 'private_key', re: /-----BEGIN ((?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?)-----/g, check: (match, text, index, groups) => {
    // PEM: the block runs to the matching END line; the whole block is the secret.
    const end = text.indexOf(`-----END ${groups[1]}-----`, index);
    const whole = end > 0 && end - index < 16384;
    return { value: whole ? text.slice(index, end + groups[1].length + 14) : match, confidence: 'high', why: whole ? `PEM ${groups[1]} block` : `PEM ${groups[1]} header without its END line` };
  } },
  // AWS access key id: AKIA (long-term) or ASIA (temporary), then 16 upper-case letters and digits.
  { kind: 'aws_access_key', re: new RegExp(`${B}(?:AKIA|ASIA)[A-Z0-9]{16}${E}`, 'g'), check: fixed('high', 'AWS access key id (AKIA/ASIA + 16 characters)') },
  { kind: 'google_api_key', re: new RegExp(`${B}AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])`, 'g'), check: fixed('high', 'Google API key (AIza + 35 characters)') },
  { kind: 'github_token', re: new RegExp(`${B}(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})${E}`, 'g'), check: fixed('high', 'GitHub token (ghp_/gho_/ghu_/ghs_/ghr_/github_pat_ prefix)') },
  { kind: 'gitlab_token', re: new RegExp(`${B}glpat-[A-Za-z0-9_-]{20,255}(?![A-Za-z0-9_-])`, 'g'), check: fixed('high', 'GitLab personal access token (glpat- prefix)') },
  { kind: 'slack_token', re: new RegExp(`${B}xox[baprs]-[A-Za-z0-9-]{10,255}(?![A-Za-z0-9-])`, 'g'), check: fixed('high', 'Slack token (xox?- prefix)') },
  { kind: 'slack_token', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/]{20,200}/g, check: fixed('high', 'Slack incoming-webhook URL') },
  { kind: 'stripe_key', re: new RegExp(`${B}(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,255}${E}`, 'g'), check: match => ({ confidence: match.startsWith('pk_') ? 'medium' : 'high', why: match.startsWith('pk_') ? 'Stripe publishable key (meant to be public)' : `Stripe ${match.startsWith('rk_') ? 'restricted' : 'secret'} key (${match.slice(3, 7)})` }) },
  // Twilio: AC + 32 hex digits is an account SID, SK + 32 hex digits an API key SID.
  { kind: 'twilio_sid', re: new RegExp(`${B}(?:AC|SK)[0-9a-f]{32}${E}`, 'g'), check: match => ({ confidence: 'medium', why: match.startsWith('AC') ? 'Twilio account SID shape (AC + 32 hex digits)' : 'Twilio API key SID shape (SK + 32 hex digits)' }) },
  { kind: 'sendgrid_key', re: new RegExp(`${B}SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])`, 'g'), check: fixed('high', 'SendGrid API key (SG.22.43 shape)') },
  { kind: 'jwt', re: new RegExp(`${B}eyJ[A-Za-z0-9_-]{8,2000}\\.eyJ[A-Za-z0-9_-]{8,4000}\\.[A-Za-z0-9_-]{8,1000}`, 'g'), check: checkJwt },
  { kind: 'generic_secret', re: /(api[_-]?key|apikey|secret|token|passwd|password|pwd|access[_-]?key)[A-Za-z0-9_]{0,20}["']?\s{0,3}[:=]\s{0,3}["']?([A-Za-z0-9+/=_\-.!@#$%^&*]{8,200})/gi, check: checkGeneric },
  { kind: 'firebase', re: /[a-z0-9-]{3,63}(?:\.firebaseio\.com|\.[a-z0-9-]{3,30}\.firebasedatabase\.app|\.firebaseapp\.com)(?![a-z0-9.-])/gi, check: fixed('high', 'Firebase project host') },
  { kind: 'bucket', re: /[a-z0-9.-]{3,63}\.s3[.-](?:[a-z0-9-]{1,30}\.)?amazonaws\.com(?![a-z0-9.-])/gi, check: fixed('high', 'Amazon S3 bucket host') },
  { kind: 'bucket', re: /(?<![A-Za-z0-9])(?:s3|gs):\/\/[a-z0-9][a-z0-9._-]{2,62}/gi, check: match => ({ confidence: 'high', why: match.toLowerCase().startsWith('s3') ? 'Amazon S3 bucket URI' : 'Google Cloud Storage bucket URI' }) },
  { kind: 'bucket', re: /storage\.googleapis\.com\/[a-z0-9][a-z0-9._-]{2,62}/gi, check: fixed('high', 'Google Cloud Storage bucket') },
  { kind: 'bucket', re: /[a-z0-9]{3,24}\.blob\.core\.windows\.net(?![a-z0-9.-])/gi, check: fixed('high', 'Azure Blob Storage account host') },
  { kind: 'bucket', re: /[a-z0-9.-]{3,63}\.(?:r2\.cloudflarestorage\.com|digitaloceanspaces\.com)(?![a-z0-9.-])/gi, check: fixed('high', 'S3-compatible bucket host') },
  { kind: 'url', re: /(?<![A-Za-z0-9])(?:https?|wss?|ftp|s3|gs):\/\/[^\s"'<>\\^`|\x00-\x1f\x7f-\xff]{1,2000}/gi, check: checkUrl },
  { kind: 'endpoint', re: /(?<![A-Za-z0-9_./:%-])\/(?:api|v[0-9]{1,2}|rest|graphql|oauth2?|auth)(?:\/[A-Za-z0-9_\-.{}:%]{1,80}){1,12}/g, check: fixed('medium', 'API path'), plainOnly: false },
  { kind: 'ip', re: /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?::\d{1,5})?(?![\d.])/g, check: checkIp },
  { kind: 'email', re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,4}\.[A-Za-z]{2,24}(?![A-Za-z0-9])/g, check: checkEmail },
  { kind: 'high_entropy', re: /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{32,256}={0,2}(?![A-Za-z0-9+/_=-])/g, check: checkEntropy, plainOnly: true },
];

// Fixed-format credentials (keys, tokens, JWTs) can sit inside other hits: a URL, an endpoint or an e-mail address.
// Without reveal they are masked there too, so a credential never shows in full in any hit.
const TOKEN_FORMATS = DETECTORS.filter(d => ['aws_access_key', 'google_api_key', 'github_token', 'gitlab_token', 'slack_token', 'stripe_key', 'sendgrid_key', 'jwt'].includes(d.kind) && !d.re.source.startsWith('https')).map(d => d.re);
const maskTokens = text => TOKEN_FORMATS.reduce((t, re) => t.replace(re, found => redact(found)), text);

// ---------------------------------------------------------------- layers
const printable = b => (b >= 0x20 && b <= 0x7e) || b === 9;

/** A decoded layer: pieces of recovered text, joined by newlines, each remembering where it came from. */
class Layer {
  constructor(encoding) { this.encoding = encoding; this.parts = []; this.starts = []; this.origins = []; this.length = 0; }
  /** step: file bytes per character (2 for UTF-16LE, 1 for XOR, 0 when only the start is known). */
  add(text, offset, step, extra) {
    if (this.length + text.length > MAX_LAYER_TEXT) { this.full = true; return; }
    this.starts.push(this.length); this.origins.push({ offset, step, extra });
    this.parts.push(text); this.length += text.length + 1;
  }
  text() { return this.parts.join('\n'); }
  origin(position) {
    let lo = 0, hi = this.starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.starts[mid] <= position) lo = mid; else hi = mid - 1; }
    const o = this.origins[lo];
    return { offset: o.offset + (position - this.starts[lo]) * o.step, extra: o.extra };
  }
}

/** UTF-16LE: runs of at least 6 printable ASCII characters each followed by a zero byte. */
function wideLayer(buf, base, lo, hi) {
  const layer = new Layer('utf16le');
  const end = buf.length - 1;
  for (let i = lo; i < hi && i < end;) {
    if (buf[i + 1] !== 0 || !printable(buf[i])) { i++; continue; }
    let j = i;
    while (j < end && buf[j + 1] === 0 && printable(buf[j])) j += 2;
    if ((j - i) / 2 >= 6) layer.add(buf.toString('utf16le', i, j), base + i, 2);
    i = j;
  }
  return layer;
}

/** base64: runs of 24+ alphabet characters whose decoded bytes are almost all printable text. */
function base64Layer(text, base, lo, hi) {
  const layer = new Layer('base64');
  const re = /[A-Za-z0-9+/]{24,8192}={0,2}/g;
  re.lastIndex = lo;
  for (let m; (m = re.exec(text)) && m.index < hi;) {
    const run = m[0].replace(/=+$/, '');
    const bytes = Buffer.from(run.slice(0, run.length - (run.length % 4 === 1 ? 1 : 0)), 'base64');
    if (bytes.length < 12) continue;
    let good = 0;
    for (const b of bytes) if (printable(b) || b === 10 || b === 13) good++;
    if (good / bytes.length >= 0.95) layer.add(bytes.toString('latin1'), base + m.index, 0);
  }
  return layer;
}

const XOR_HTTP = Buffer.from('http'), XOR_STUB = Buffer.from('This program cannot be run');
/**
 * Single-byte XOR: XOR with one key keeps the difference between neighbouring bytes, so `h^t` = 0x1c followed
 * by two equal bytes marks "htt" under every key, and `T^h` = 0x3c marks "Th". Only keys that then decode to
 * `http://`, `https://` or the DOS stub text "This program cannot be run" are accepted.
 */
function xorLayer(buf, base, lo, hi) {
  const layer = new Layer('xor');
  const decodesTo = (at, key, wanted) => { if (at + wanted.length > buf.length) return false; for (let k = 0; k < wanted.length; k++) if ((buf[at + k] ^ key) !== wanted[k]) return false; return true; };
  for (let i = lo; i < hi && i + 8 < buf.length; i++) {
    const d = buf[i] ^ buf[i + 1];
    let key = 0, stub = false;
    if (d === 0x1c && buf[i + 1] === buf[i + 2]) {
      key = buf[i] ^ 0x68;
      if (!key || !decodesTo(i, key, XOR_HTTP)) continue;
      const after = (buf[i + 4] ^ key) === 0x73 ? i + 5 : i + 4; // optional "s"
      if ((buf[after] ^ key) !== 0x3a || (buf[after + 1] ^ key) !== 0x2f || (buf[after + 2] ^ key) !== 0x2f) continue;
    } else if (d === 0x3c) {
      key = buf[i] ^ 0x54;
      if (!key || !decodesTo(i, key, XOR_STUB)) continue;
      stub = true;
    } else continue;
    let j = i;
    while (j < buf.length && j - i < CAP && printable(buf[j] ^ key)) j++;
    const decoded = Buffer.alloc(j - i);
    for (let k = 0; k < decoded.length; k++) decoded[k] = buf[i + k] ^ key;
    layer.add(decoded.toString('latin1'), base + i, 1, { key, stub });
    i = j - 1;
  }
  return layer;
}

/**
 * Stack strings: a compiler (or an obfuscator) that builds a string on the stack emits one store per piece.
 * Recognised stores, back to back:  C6 45 dd ii      mov byte  [rbp+disp8], imm8
 *                                   C7 45 dd i32     mov dword [rbp+disp8], imm32
 *                                   C6 44 24 dd ii   mov byte  [rsp+disp8], imm8
 *                                   C7 44 24 dd i32  mov dword [rsp+disp8], imm32
 * The immediates are placed by displacement and read back as text (ASCII, or UTF-16LE when every second byte is 0).
 */
function stackLayer(buf, base, lo, hi) {
  const layer = new Layer('stack');
  for (let i = lo; i < hi; i++) {
    if (buf[i] !== 0xc6 && buf[i] !== 0xc7) continue;
    const memory = new Map();
    let p = i, register = 0, stores = 0;
    while (stores < 1024 && p + 3 < buf.length && (buf[p] === 0xc6 || buf[p] === 0xc7)) {
      let q, reg;
      if (buf[p + 1] === 0x45) { q = p + 2; reg = 1; } else if (buf[p + 1] === 0x44 && buf[p + 2] === 0x24) { q = p + 3; reg = 2; } else break;
      const width = buf[p] === 0xc6 ? 1 : 4;
      if (q + 1 + width > buf.length || (register && reg !== register)) break;
      register = reg;
      const disp = buf.readInt8(q);
      for (let k = 0; k < width; k++) memory.set(disp + k, buf[q + 1 + k]);
      p = q + 1 + width; stores++;
    }
    if (stores < 2 || memory.size < 6) continue;
    const slots = [...memory.keys()].sort((a, b) => a - b);
    for (let s = 0; s < slots.length;) {
      let e = s;
      while (e + 1 < slots.length && slots[e + 1] === slots[e] + 1) e++;
      const bytes = Buffer.from(slots.slice(s, e + 1).map(slot => memory.get(slot)));
      let wide = bytes.length >= 12;
      for (let k = 1; wide && k < bytes.length && k < 12; k += 2) if (bytes[k] !== 0 || !printable(bytes[k - 1])) wide = false;
      const text = wide ? bytes.toString('utf16le', 0, bytes.length - (bytes.length % 2)) : bytes.toString('latin1');
      for (const piece of text.split('\0')) if (piece.length >= 6 && [...piece].every(ch => printable(ch.charCodeAt(0)))) layer.add(piece, base + i, 0, { stores });
      s = e + 1;
    }
    i = p - 1;
  }
  return layer;
}

// ---------------------------------------------------------------- one file
function scanPiece(buf, base, lo, hi, file, sink) {
  const text = buf.latin1Slice(0, buf.length);
  const run = (haystack, from, to, encoding, originOf, decoded) => {
    for (const det of DETECTORS) {
      if (decoded && det.plainOnly) continue;
      if (sink.wanted && !sink.wanted.has(det.kind)) continue;
      det.re.lastIndex = from;
      for (let m; (m = det.re.exec(haystack)) && m.index < to;) {
        if (!m[0].length) { det.re.lastIndex++; continue; }
        const verdict = det.check(m[0], haystack, m.index, m);
        if (!verdict) continue;
        const origin = originOf(m.index);
        sink.add(det.kind, verdict, m[0], file, origin.offset, encoding, origin.extra);
      }
    }
  };
  run(text, lo, hi, 'ascii', index => ({ offset: base + index }), false);
  const layers = [wideLayer(buf, base, lo, hi), base64Layer(text, base, lo, hi), xorLayer(buf, base, lo, hi), stackLayer(buf, base, lo, hi)];
  for (const layer of layers) {
    if (layer.full) sink.warn(`${file}: more than ${MAX_LAYER_TEXT / MiB} MiB of ${layer.encoding} text in one piece; the rest of that layer was not searched.`);
    if (!layer.parts.length) continue;
    // Strings that only exist decoded are finds of their own.
    if (layer.encoding === 'stack' && (!sink.wanted || sink.wanted.has('stack_string'))) {
      layer.parts.forEach((part, n) => sink.add('stack_string', { confidence: part.length >= 8 ? 'medium' : 'low', why: `built on the stack by ${layer.origins[n].extra.stores} mov instructions` }, part, file, layer.origins[n].offset, 'stack'));
    }
    if (layer.encoding === 'xor' && (!sink.wanted || sink.wanted.has('xor_string'))) {
      layer.parts.forEach((part, n) => { const { key, stub } = layer.origins[n].extra; if (stub) sink.add('xor_string', { confidence: 'high', why: `DOS stub text under XOR key 0x${key.toString(16).padStart(2, '0')}: an XOR-encoded executable is embedded here` }, part, file, layer.origins[n].offset, 'xor', { key }); });
    }
    const joined = layer.text();
    run(joined, 0, joined.length, layer.encoding, index => layer.origin(index), layer.encoding !== 'utf16le');
  }
}

function scanFile(abs, size, limitBytes, chunkBytes, file, sink) {
  const total = Math.min(size, limitBytes);
  const whole = total <= (chunkBytes ?? WHOLE_READ);
  const piece = whole ? total : (chunkBytes ?? CHUNK);
  const overlap = Math.min(OVERLAP, piece >> 2), lead = Math.min(LEAD, piece >> 4);
  const fd = fsSync.openSync(abs, 'r');
  try {
    // Each piece owns the hits that START in [ownStart, ownEnd); it is read a little earlier (lead) and `overlap`
    // bytes further, so an owned hit up to `overlap` bytes long is complete.
    for (let ownStart = 0; ownStart < total;) {
      const readStart = Math.max(0, ownStart - lead);
      const readEnd = Math.min(total, ownStart + piece);
      const buf = Buffer.allocUnsafe(readEnd - readStart);
      let got = 0;
      while (got < buf.length) { const n = fsSync.readSync(fd, buf, got, buf.length - got, readStart + got); if (!n) break; got += n; }
      const data = got < buf.length ? buf.subarray(0, got) : buf;
      const last = readEnd >= total || got < buf.length;
      const ownEnd = last ? readStart + data.length : readEnd - overlap;
      scanPiece(data, readStart, ownStart - readStart, ownEnd - readStart, file, sink);
      if (last) break;
      ownStart = ownEnd;
    }
  } finally { fsSync.closeSync(fd); }
  return { scanned: total, pieces: whole ? 1 : Math.ceil(total / (piece - overlap)) };
}

// ---------------------------------------------------------------- the tool
export async function secretsTool({ path: target, kinds, reveal = false, match, limit, offset, maxBytes, chunkBytes } = {}) {
  if (typeof target !== 'string' || !target.trim()) throw new RPError('INVALID_ARGUMENT', 'path is required: a file or a folder to search.');
  const max = intArg(limit, 'limit', 50, 1, 1000);
  const skip = intArg(offset, 'offset', 0, 0, 10_000_000);
  const perFile = intArg(maxBytes, 'maxBytes', 512 * MiB, 1024, 16 * 1024 * MiB);
  const pieceSize = intArg(chunkBytes, 'chunkBytes', undefined, 4096, WHOLE_READ);
  if (typeof reveal !== 'boolean') throw new RPError('INVALID_ARGUMENT', 'reveal must be true or false.');
  let wanted = null;
  if (kinds !== undefined) {
    if (!Array.isArray(kinds) || !kinds.length || kinds.some(k => !KINDS.includes(k))) throw new RPError('INVALID_ARGUMENT', `kinds must be a list with any of: ${KINDS.join(', ')}.`);
    wanted = new Set(kinds);
  }
  const matches = compileMatcher(match);
  const abs = path.resolve(target);
  const st = await statOrNull(abs);
  if (!st) throw new RPError('NOT_FOUND', `Not found: ${abs}`);
  if (!st.isFile() && !st.isDirectory()) throw new RPError('INVALID_ARGUMENT', `Not a file or folder: ${abs}`);

  const warnings = [];
  let files, walkTruncated = false;
  if (st.isDirectory()) {
    const tree = await walk(abs, { maxFiles: MAX_FILES });
    files = tree.files.map(f => ({ abs: f.abs, name: f.rel, size: f.size }));
    walkTruncated = tree.truncated;
    if (walkTruncated) warnings.push(`The folder holds more than ${MAX_FILES} files; only the first ${MAX_FILES} were searched. Point at a subfolder for the rest.`);
  } else files = [{ abs, name: abs, size: st.size }];

  const hits = new Map();
  let dropped = 0, entropyInFile = 0;
  const sink = {
    wanted,
    warn: message => { if (warnings.length < 30) warnings.push(message); },
    add(kind, verdict, matched, file, at, encoding, extra) {
      const value = verdict.value ?? matched;
      const key = `${kind}\0${value}`;
      const seen = hits.get(key);
      if (seen) {
        seen.count++;
        // The plainest sighting describes the hit; the others are listed as extra encodings.
        if (encoding !== seen.encoding && !seen.alsoAs.includes(encoding)) seen.alsoAs.push(encoding);
        return;
      }
      if (kind === 'high_entropy' && ++entropyInFile > MAX_ENTROPY_HITS) { dropped++; return; }
      if (hits.size >= MAX_HITS) { dropped++; return; }
      hits.set(key, { kind, value, masked: verdict.masked, file, offset: at, encoding, confidence: verdict.confidence, why: verdict.why, noise: verdict.noise === true, host: verdict.host, path: verdict.path, key: extra?.key, count: 1, alsoAs: [] });
    },
  };

  let bytes = 0, scannedFiles = 0;
  const partial = [];
  for (const f of files) {
    if (!f.size) continue;
    entropyInFile = 0;
    try {
      const { scanned } = scanFile(f.abs, f.size, perFile, pieceSize, f.name, sink);
      bytes += scanned; scannedFiles++;
      if (scanned < f.size && partial.length < 20) partial.push({ file: f.name, size: f.size, searched: scanned });
    } catch (e) {
      if (e instanceof RPError) throw e;
      sink.warn(`${f.name}: could not be read (${e.code ?? e.message}).`);
    }
  }
  if (dropped) warnings.push(`${dropped} further hits were dropped (at most ${MAX_HITS} unique hits per run and ${MAX_ENTROPY_HITS} high-entropy candidates per file). Narrow with kinds or a subfolder.`);

  const all = [...hits.values()].sort((a, b) =>
    (a.noise - b.noise) || (CONFIDENCE_RANK[a.confidence] - CONFIDENCE_RANK[b.confidence]) || (KIND_RANK[a.kind] - KIND_RANK[b.kind]) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || (a.offset - b.offset));

  const byKind = {}, byEncoding = {}, byConfidence = { high: 0, medium: 0, low: 0 };
  const hosts = new Map();
  let noise = 0, secrets = 0;
  for (const h of all) {
    byKind[h.kind] = (byKind[h.kind] ?? 0) + 1;
    byEncoding[h.encoding] = (byEncoding[h.encoding] ?? 0) + 1;
    byConfidence[h.confidence]++;
    if (h.noise) noise++;
    if (isSecret(h.kind) || h.masked) secrets++;
    if (h.kind === 'url' && h.host) {
      const entry = hosts.get(h.host) ?? { host: cap(h.host), urls: 0, paths: [], ...(h.noise ? { noise: true } : {}) };
      entry.urls++;
      const shownPath = reveal ? h.path : maskTokens(h.path);
      if (entry.paths.length < 8 && !entry.paths.includes(shownPath)) entry.paths.push(shownPath);
      hosts.set(h.host, entry);
    }
  }
  const hostList = [...hosts.values()].sort((a, b) => (Boolean(a.noise) - Boolean(b.noise)) || b.urls - a.urls || (a.host < b.host ? -1 : 1));

  const shape = h => {
    const hidden = !reveal && isSecret(h.kind);
    const shown = hidden || reveal ? null : maskTokens(h.masked ?? h.value);
    const value = hidden ? redact(h.value) : reveal ? cap(h.value.replace(/[\r\n]+/g, ' ')) : cap(shown.replace(/[\r\n]+/g, ' '));
    return {
      kind: h.kind, value, ...(hidden || (shown !== null && shown !== h.value) ? { redacted: true } : {}), file: h.file, offset: h.offset, encoding: h.encoding,
      ...(h.key !== undefined ? { key: `0x${h.key.toString(16).padStart(2, '0')}` } : {}),
      confidence: h.confidence, why: h.why, ...(h.host ? { host: cap(h.host) } : {}), ...(h.count > 1 ? { count: h.count } : {}),
      ...(h.alsoAs.length ? { alsoAs: h.alsoAs } : {}), ...(h.noise ? { noise: true } : {}),
    };
  };
  const listed = all.map(shape).filter(i => matches(i.value) || matches(i.file) || matches(i.kind) || (i.host && matches(i.host)));
  const page = listed.slice(skip, skip + max);

  return {
    kind: 'secrets', path: abs,
    counts: { files: scannedFiles, bytes, hits: all.length, secrets, noise, byConfidence, byKind, byEncoding },
    hosts: { total: hostList.length, shown: Math.min(hostList.length, 30), ...(hostList.length > 30 ? { truncated: true } : {}), items: hostList.slice(0, 30) },
    hits: { total: listed.length, shown: page.length, offset: skip, ...(skip + page.length < listed.length ? { truncated: true } : {}), items: page },
    redaction: reveal ? 'off: credential values are shown in full' : 'on: credential values show 4 characters, the length and an id that is the same for the same value within this run; reveal:true shows them',
    ...(partial.length ? { partial } : {}),
    ...(warnings.length ? { warnings: warnings.map(cap) } : {}),
    next: all.length
      ? 'Use re_probe on a hit\'s file and offset to see the bytes around it, and re_binary on an executable to see which code refers to it.'
      : 'Nothing found in plain or simply-encoded form; re_binary shows whether the file is packed or encrypted, which would hide its strings.',
  };
}
