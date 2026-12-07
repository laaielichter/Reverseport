// CrossCheck: compare retained, content-addressed REA function observations.
// No provider process, target execution, network or filesystem writes.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { RPError } from './util.mjs';

const MAX_FILE = 4 * 1024 * 1024;
const MAX_TOTAL = 16 * 1024 * 1024;
const MAX_NODES = 100000;
const MAX_DEPTH = 48;
const fail = message => { throw new RPError('INVALID_ARGUMENT', message); };
const sha = value => createHash('sha256').update(value).digest('hex');
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;

async function loadCore() {
  try {
    const [dossier, comparison, bundle, evidence, address] = await Promise.all([
      import('../../dist/domain/functionDossierEvidence.js'),
      import('../../dist/domain/functionComparison.js'),
      import('../../dist/domain/evidenceBundle.js'),
      import('../../dist/domain/evidenceValidation.js'),
      import('../../dist/domain/native/nativeAddress.js'),
    ]);
    return { ...dossier, ...comparison, ...bundle, ...evidence, ...address };
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      throw new RPError('ENGINE_UNAVAILABLE', 'CrossCheck needs the locally built REA evidence modules. Install the complete package, or run npm ci && npm run build in a checkout.');
    }
    throw error;
  }
}

// Check depth and width before passing untrusted JSON to recursive validators.
function boundJson(value) {
  const stack = [[value, 0]];
  let nodes = 0;
  while (stack.length) {
    const [node, depth] = stack.pop();
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) {
      throw new RPError('TOO_LARGE', 'CrossCheck evidence exceeds the JSON depth or node budget.');
    }
    if (node !== null && typeof node === 'object') {
      for (const child of Object.values(node)) {
        if (stack.length + nodes >= MAX_NODES) throw new RPError('TOO_LARGE', 'CrossCheck evidence exceeds the JSON node budget.');
        stack.push([child, depth + 1]);
      }
    }
  }
}

async function readJson(file, budget) {
  if (typeof file !== 'string' || !file.trim() || file.includes('\0') || file.length > 4096) fail('Give a local Evidence JSON file path.');
  if (!(await fs.stat(file)).isFile()) throw new RPError('NOT_A_FILE', 'CrossCheck accepts regular JSON files only.');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new RPError('NOT_A_FILE', 'CrossCheck accepts regular JSON files only.');
    if (before.size > MAX_FILE || before.size > budget.remaining) {
      throw new RPError('TOO_LARGE', 'CrossCheck allows 4 MiB per file and 16 MiB per request. Export only the selected evidence.');
    }
    const buffer = Buffer.alloc(before.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    const after = await handle.stat();
    if (used !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) fail('Evidence file changed during reading; export it again.');
    budget.remaining -= used;
    let value;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, used)));
    } catch {
      fail('CrossCheck requires valid UTF-8 Evidence JSON.');
    }
    boundJson(value);
    return value;
  } finally { await handle.close(); }
}

function selectRecord(core, value, id, operation) {
  if (value && typeof value === 'object' && Array.isArray(value.records)) {
    const parsed = core.safeParseEvidenceBundle(value);
    if (!parsed.ok) fail('Evidence bundle failed integrity or manifest validation.');
    const matches = parsed.value.records.filter(record => record.operation === operation && (id === undefined || record.evidence_id === id));
    if (matches.length !== 1) fail('Select exactly one ' + operation + ' record with its Evidence ID.');
    return matches[0];
  }
  const parsed = core.readEvidence(value);
  if (!parsed.ok || parsed.value.operation !== operation || (id !== undefined && parsed.value.evidence_id !== id)) {
    fail('Evidence record failed integrity, operation or ID validation (' + operation + ').');
  }
  return parsed.value;
}

function subjectKey(subject) {
  return JSON.stringify([subject?.digest?.sha256, subject?.format, subject?.architecture]);
}

function mappingAnchor(core, snapshot, record) {
  const source = snapshot.evidence;
  const result = record.normalized_result;
  const entry = core.nativeAddressInputSchema.safeParse(snapshot.dossier.procedure.address);
  const mapped = core.nativeAddressInputSchema.safeParse(result?.address);
  if (record.predicate_type !== 'rea.analysis' || record.authority !== 'shipped-artifact' ||
      record.confidence === 'inferred' || subjectKey(record.subject) !== subjectKey(source.subject) ||
      record.provider.id !== source.provider.id || !source.analysis_profile ||
      record.analysis_profile?.digest !== source.analysis_profile.digest ||
      !entry.success || !mapped.success || entry.data !== mapped.data ||
      !Number.isSafeInteger(result?.file_offset) || result.file_offset < 0) {
    fail('Entry mapping must identify the exact function entry, artifact, provider and analysis profile.');
  }
  return { file_offset: result.file_offset, evidence_id: record.evidence_id };
}

async function readSource(core, input, budget, index) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Each CrossCheck source must be an object.');
  for (const id of [input.evidenceId, input.mappingId]) {
    if (id !== undefined && (typeof id !== 'string' || !/^ev_[a-f0-9]{64}$/.test(id))) fail('Use a complete Evidence ID.');
  }
  const value = await readJson(input.file, budget);
  const evidence = selectRecord(core, value, input.evidenceId, 'analyze_function');
  const parsed = core.parseFunctionEvidence(evidence, { operation: 'compare_functions', path: ['sources', index] });
  if (!parsed.ok) fail('Source is not a valid complete artifact-bound function dossier.');
  const snapshot = parsed.value;
  if (evidence.authority !== 'shipped-artifact' || evidence.confidence === 'inferred') fail('CrossCheck needs static shipped-artifact Evidence, not inferred or replayed results.');
  if (!evidence.provider.id || evidence.provider.id.length > 128 || !evidence.provider.version || evidence.provider.version.length > 256) fail('Each source needs a concrete provider ID and version.');
  let anchor = null;
  if (input.mappingFile !== undefined || input.mappingId !== undefined) {
    const mapping = input.mappingFile === undefined ? value : await readJson(input.mappingFile, budget);
    anchor = mappingAnchor(core, snapshot, selectRecord(core, mapping, input.mappingId, 'address_to_file_offset'));
  }
  return { snapshot, anchor };
}

function representation(snapshot, facet) {
  const dossier = snapshot.dossier;
  if (dossier.facet_availability?.[facet]?.available === false) return null;
  const value = dossier[facet];
  if (!value.length) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return { sha256: sha(text), bytes: Buffer.byteLength(text) };
}

function representationPair(left, right, facet) {
  const a = representation(left, facet), b = representation(right, facet);
  return { left: a, right: b, status: !a || !b ? 'unknown' : a.sha256 === b.sha256 ? 'same-text' : 'different-text' };
}

function pair(core, left, right) {
  const a = left.snapshot, b = right.snapshot;
  const evidence_ids = [a.evidence.evidence_id, b.evidence.evidence_id];
  const providers = [a.evidence.provider.id, b.evidence.provider.id];
  const mapping_evidence_ids = [left.anchor?.evidence_id ?? null, right.anchor?.evidence_id ?? null];
  const offsets = [left.anchor?.file_offset ?? null, right.anchor?.file_offset ?? null];
  const bothMapped = left.anchor !== null && right.anchor !== null;
  if (bothMapped && offsets[0] !== offsets[1]) {
    return { providers, evidence_ids, mapping_evidence_ids, offsets, identity: 'entry-offset-conflict', dimensions: [], representations: null };
  }
  const comparison = core.compareFunctions(a, b);
  const symbolCandidate = comparison.function_match.status === 'matched' && comparison.function_match.method === 'symbol';
  const identity = bothMapped ? 'entry-offset-agreement' : symbolCandidate ? 'symbol-candidate' : 'unresolved';
  if (identity === 'unresolved') return { providers, evidence_ids, mapping_evidence_ids, offsets, identity, dimensions: [], representations: null };
  return {
    providers, evidence_ids, mapping_evidence_ids, offsets, identity,
    dimensions: comparison.dimensions.map(d => ({
      dimension: d.dimension, status: d.status, left_count: d.left_count, right_count: d.right_count,
      left_digest: d.left_digest, right_digest: d.right_digest, evidence_links: d.evidence_links,
      ...(d.discovery_status === undefined ? {} : { discovery_status: d.discovery_status }),
      limitations: d.limitations.slice(0, 4).map(s => s.slice(0, 300)),
      omitted_limitations: Math.max(0, d.limitations.length - 4),
    })),
    representations: {
      pseudocode: representationPair(a, b, 'pseudocode'),
      assembly: representationPair(a, b, 'assembly'),
    },
  };
}

/** A bounded, deterministic diagnostic, not a proof of source authenticity or semantic equivalence. */
export async function crosscheckTool({ sources } = {}) {
  if (!Array.isArray(sources) || sources.length < 2 || sources.length > 4) fail('CrossCheck needs two to four independent provider Evidence sources.');
  const core = await loadCore();
  const budget = { remaining: MAX_TOTAL };
  const observations = [];
  for (let i = 0; i < sources.length; i++) observations.push(await readSource(core, sources[i], budget, i));
  const first = observations[0].snapshot.subject;
  if (!first.architecture || !['elf', 'pe', 'mach-o'].includes(first.format)) fail('CrossCheck v1 needs a known-architecture ELF, PE or single-image Mach-O artifact.');
  if (observations.some(x => subjectKey(x.snapshot.subject) !== subjectKey(first))) fail('All sources must identify the same artifact SHA-256, format and architecture.');
  const ids = observations.map(x => x.snapshot.evidence.provider.id);
  if (new Set(ids).size !== ids.length) fail('Repeated provider IDs are not independent observations.');
  observations.sort((a, b) => order(a.snapshot.evidence.provider.id, b.snapshot.evidence.provider.id));
  const pairs = [];
  for (let i = 0; i < observations.length; i++) {
    for (let j = i + 1; j < observations.length; j++) pairs.push(pair(core, observations[i], observations[j]));
  }
  const count = identity => pairs.filter(p => p.identity === identity).length;
  return {
    schema_version: 1,
    subject: { sha256: first.digest.sha256, format: first.format, architecture: first.architecture },
    sources: observations.map(({ snapshot, anchor }) => ({
      provider: { id: snapshot.evidence.provider.id, version: snapshot.evidence.provider.version },
      evidence_id: snapshot.evidence.evidence_id,
      profile_digest: snapshot.evidence.analysis_profile?.digest ?? null,
      anchor,
    })),
    summary: {
      pairs: pairs.length,
      entry_offset_agreement: count('entry-offset-agreement'),
      entry_offset_conflict: count('entry-offset-conflict'),
      symbol_candidates: count('symbol-candidate'),
      unresolved: count('unresolved'),
      pairs_with_fact_differences: pairs.filter(p => p.dimensions.some(d => d.status === 'changed')).length,
      pairs_with_text_differences: pairs.filter(p => p.representations && Object.values(p.representations).some(r => r.status === 'different-text')).length,
      pairs_with_unknown_dimensions: pairs.filter(p => p.dimensions.length === 0 || p.dimensions.some(d => d.status === 'unknown')).length,
    },
    pairs,
    verdict: 'not-a-semantic-equivalence-proof',
    limitations: [
      'Evidence IDs bind content, not provider authorship or trustworthiness; inputs are retained observations, not live reruns.',
      'An equal file offset is a reported physical-entry agreement, not proof of equal function boundaries or behavior.',
      'Symbol-only matches are candidates. Differences on candidate pairs are diagnostic leads only.',
      'Different pseudocode or assembly text can represent identical behavior; equal text does not establish correctness.',
      'Existing REA dimension comparisons retain unknown coverage and provider-specific representation limits. No majority vote selects a correct engine.',
    ],
  };
}
