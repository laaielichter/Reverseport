// Static linkage of caller-supplied core modules. Module names are opaque keys, never paths.
import { readWasmInterface } from './wasm.mjs';
import { MiB, RPError, readAt, requireFile, sha256 } from './util.mjs';
import { page } from './local-evidence.mjs';

const invalid = message => { throw new RPError('INVALID_ARGUMENT', message); };
const large = message => { throw new RPError('TOO_LARGE', message); };
const key = (...parts) => JSON.stringify(parts);
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const kinds = ['func','memory','table','global','tag'];

function describe(mod, kind, item) {
  if (!item) throw new RPError('BAD_FORMAT', 'Unresolved ' + kind + ' index.');
  if (kind === 'func' || kind === 'tag') {
    const sig = mod.types[item.type];
    if (!sig) throw new RPError('BAD_FORMAT', 'Unresolved function type.');
    if (sig.params.length + sig.results.length > 128) large('Signature exceeds 128 values.');
    return { kind, ...sig };
  }
  if (kind === 'global') return { kind, type:item.type, mutable:item.mutable };
  return { kind, min:item.min, max:item.max ?? null, shared:item.shared ?? false,
    width:item.memory64 ? 64 : 32, ...(kind === 'table' ? { element:item.elem } : {}) };
}

async function loadModule({name,file,sha256:pin}, budget) {
  const {abs,size} = await requireFile(file);
  if (size > 32*MiB || (budget.bytes += size) > 64*MiB) large('Limit each module to 32 MiB and the set to 64 MiB.');
  const bytes = await readAt(abs,0,size+1);
  if (bytes.length !== size) invalid('Module size changed while reading ' + abs);
  const digest = sha256(bytes);
  if (pin !== undefined && pin !== digest) invalid('Digest mismatch for ' + name);
  const mod = readWasmInterface(bytes);
  if ((budget.symbols += mod.imports.length + mod.exports.length) > 20000)
    large('Limit the set to 20000 import and export occurrences.');
  const spaces = new Map(kinds.map(kind=>[kind,[]]));
  const imports = mod.imports.map((imp,ordinal)=>{
    const row = { consumer:name, provider:imp.module, field:imp.name, ordinal,
      offset:imp.offset, need:describe(mod,imp.kind,imp) };
    spaces.get(imp.kind).push({ type:row.need, from:row });
    return row;
  });
  // The reader already includes imported memories in mod.memories.
  const locals = { func:mod.funcTypes.map(type=>({type})), tag:(mod.tagTypes ?? []).map(type=>({type})),
    table:mod.tables, memory:mod.memories.slice(mod.importCounts.memory), global:mod.globals };
  const exports = new Map();
  for (const e of mod.exports) {
    const imported = spaces.get(e.kind);
    const ref = imported[e.index];
    const type = ref?.type ?? describe(mod,e.kind,locals[e.kind][e.index-imported.length]);
    exports.set(e.name,{ type, offset:e.offset, index:e.index, from:ref?.from });
  }
  for (const s of [...imports.flatMap(i=>[i.provider,i.field]), ...exports.keys()])
    if (s.length > 512) large('Interface names are limited to 512 UTF-16 units.');
  const resources = ['memory','table'].flatMap(kind=>locals[kind].map((x,i)=>({
    owner:name,index:i+mod.importCounts[kind], ...describe(mod,kind,x),
  })));
  return { name, imports, exports, resources, source:{name,file:abs,sha256:digest,bytes:size} };
}

// All limits are directional. A provider with a tighter maximum can satisfy a wider request.
function differences(need,have) {
  if (need.kind !== have.kind) return ['kind'];
  const issues = [];
  if (need.kind === 'func' || need.kind === 'tag') {
    if (!equal(need.params,have.params)) issues.push(need.kind === 'tag' ? 'tag-payload' : 'parameters');
    if (!equal(need.results,have.results)) issues.push('results');
  } else if (need.kind === 'global') {
    if (need.type !== have.type) issues.push('global-type');
    if (need.mutable !== have.mutable) issues.push('mutability');
  } else {
    if (need.element !== have.element) issues.push('table-element');
    if (need.width !== have.width) issues.push('address-width');
    if (need.shared !== have.shared) issues.push('sharing');
    if (have.min < need.min) issues.push('minimum');
    if (need.max !== null && (have.max === null || have.max > need.max)) issues.push('maximum');
  }
  return issues;
}

function resolve(set,row) {
  const module = set.get(row.provider);
  const exp = module?.exports.get(row.field);
  const issues = !module ? ['external'] : !exp ? ['missing-export'] : differences(row.need,exp.type);
  return { ...row, issues, provided:exp?.type ?? null, exportOffset:exp?.offset ?? null };
}

function graph(set) {
  const deps = new Map(), reverse = new Map();
  for (const name of set.keys()) { deps.set(name,new Set()); reverse.set(name,new Set()); }
  for (const m of set.values()) for (const i of m.imports) if (set.has(i.provider)) {
    deps.get(m.name).add(i.provider);
    reverse.get(i.provider).add(m.name);
  }
  return {deps,reverse};
}

function walk(edges,root) {
  if (!edges.has(root)) invalid('Unknown module '+root);
  const paths = new Map([[root,[root]]]);
  for (const [name,path] of paths) for (const next of edges.get(name))
    if (!paths.has(next)) paths.set(next,[...path,next]);
  return paths;
}

function order({deps}) {
  const reach = new Map([...deps.keys()].map(k=>[k,walk(deps,k)]));
  const pending = new Set(deps.keys()), layers = [];
  while (pending.size) {
    const layer = [...pending].filter(k=>[...deps.get(k)].every(n=>!pending.has(n)));
    if (!layer.length) break;
    layers.push(layer);
    for (const name of layer) pending.delete(name);
  }
  const cycles = [], blocked = [];
  for (const k of pending) {
    const group = [...pending].filter(n=>reach.get(k).has(n) && reach.get(n).has(k));
    if (group.length > 1 || deps.get(k).has(k)) cycles.push(group);
    else blocked.push(k);
    for (const n of group) pending.delete(n);
  }
  return {layers,cycles,blocked};
}

function demand(rows) {
  const groups = new Map();
  for (const {provider,field,consumer,need,offset} of rows) {
    const id = key(provider,field);
    if (!groups.has(id)) groups.set(id,{provider,field,requirement:{...need},occurrences:0,conflict:null});
    const group = groups.get(id), req = group.requirement;
    group.occurrences++;
    if (group.conflict) continue;
    if (req.kind === need.kind && ['memory','table'].includes(req.kind)) {
      req.min = Math.max(req.min,need.min);
      if (need.max !== null) req.max = Math.min(req.max ?? Infinity,need.max);
      if (req.max !== null && req.max < req.min) group.conflict = {consumer,offset,reason:'empty range'};
    }
    const issues = differences(need,req);
    if (issues.length) group.conflict = {consumer,offset,reason:issues};
    if (group.conflict) group.requirement = null;
  }
  return [...groups.values()];
}

function origins(set,module,field) {
  const chain = [], seen = new Set();
  for (;;) {
    const id = key(module,field);
    if (seen.has(id)) return {chain,status:'cycle',at:{module,field}};
    seen.add(id);
    const exp = set.get(module)?.exports.get(field);
    if (!exp) return {chain,status:set.has(module) ? 'missing-export' : 'external',at:{module,field}};
    chain.push({module,field,index:exp.index,offset:exp.offset,kind:exp.type.kind});
    if (!exp.from) return {chain,status:'definition',type:exp.type};
    const link = resolve(set,exp.from);
    if (link.issues.length && link.issues[0] !== 'external') return {chain,status:'mismatch',link};
    module = exp.from.provider;
    field = exp.from.field;
  }
}

function boundary(name,field,type,direction) {
  const flags = [];
  const types = type.params ? [...type.params,...type.results] : [type.type];
  if (types.includes('v128')) flags.push('v128 cannot cross the ordinary JS value boundary');
  if (types.includes('i64')) flags.push('use bigint for i64');
  if (types.includes('funcref')) flags.push('use a WebAssembly function reference or null');
  if (type.results?.length > 1) flags.push('multiple results');
  if (type.shared) flags.push('shared memory requires a compatible host');
  if (type.width === 64) flags.push('64-bit indices');
  if (type.mutable && direction === 'host import') flags.push('mutable global requires a WebAssembly.Global');
  return {name,field,direction,flags};
}

function declaration(field,t) {
  const scalar = v => ({i32:'number',f32:'number',f64:'number',i64:'bigint',funcref:'Function | null',externref:'unknown'})[v];
  let value = {global:'WebAssembly.Global',table:'WebAssembly.Table',memory:'WebAssembly.Memory',tag:'unknown'}[t.kind];
  if (t.kind === 'func') {
    if ([...t.params,...t.results].includes('v128')) value = 'never';
    else {
      const args = t.params.map((p,i)=>'p'+i+': '+scalar(p)).join(', ');
      const out = t.results.map(scalar);
      value = '('+args+') => '+(out.length > 1 ? '['+out.join(', ')+']' : out[0] ?? 'void');
    }
  }
  // Quote arbitrary names including control characters, comments and line separators.
  return '  readonly '+JSON.stringify(field).replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029')+': '+value+';';
}

function report(set) {
  const links = [...set.values()].flatMap(m=>m.imports.map(i=>resolve(set,i)));
  const external = links.filter(r=>r.issues[0] === 'external');
  const mismatches = links.filter(r=>r.issues.length && r.issues[0] !== 'external');
  const summary = {imports:links.length, external:external.length, mismatches:mismatches.length,
    matched:links.length-external.length-mismatches.length};
  return {links,external,mismatches,summary};
}

function budget(set,limits) {
  const metrics = {fileBytes:0, memoryPages:0, tableEntries:0, imports:0};
  for (const m of set.values()) {
    metrics.fileBytes += m.source.bytes;
    metrics.imports += m.imports.length;
    for (const r of m.resources) metrics[r.kind === 'memory' ? 'memoryPages' : 'tableEntries'] += r.min;
  }
  if (!Object.values(metrics).every(Number.isSafeInteger)) large('Resource total exceeds safe integer range.');
  const checks = Object.entries(limits).map(([metric,max])=>({metric,max,actual:metrics[metric],excess:Math.max(0,metrics[metric]-max)}));
  if (!checks.length) invalid('Give at least one budget.');
  return {metrics,checks,exceeded:checks.some(c=>c.excess>0),scope:'Local definitions once per module. External host allocations excluded.'};
}

function propose(set,links,p) {
  const gaps = links.filter(l=>l.issues.includes('missing-export'));
  const selected = p(gaps);
  const items = selected.items.map(({provider,field,consumer,need,offset})=>{
    const candidates = [];
    let total = 0;
    for (const [name,exp] of set.get(provider).exports) if (!differences(need,exp.type).length) {
      total++;
      if (candidates.length < 5) candidates.push(name);
    }
    return {provider,field,consumer,offset,candidates,total,ambiguous:total>1};
  });
  return { suggestions:{...selected,items},basis:'Compatible declared type only. Review behavior before renaming.' };
}

function replacement(set,a,next,p,links) {
  const changed = new Map(set);
  changed.set(a.name,next);
  const after = report(changed);
  const consumers = links.filter(i=>i.provider === a.name && i.consumer !== a.name);
  const delta = [];
  let regressions = 0, fixes = 0;
  for (const old of consumers) {
    const current = resolve(changed,old);
    if (equal(old.issues,current.issues) && equal(old.provided,current.provided)) continue;
    if (!old.issues.length && current.issues.length) regressions++;
    if (old.issues.length && !current.issues.length) fixes++;
    delta.push({consumer:old.consumer,field:old.field,offset:old.offset,before:old.issues,after:current.issues,
      previousType:old.provided,nextType:current.provided});
  }
  const plan = order(graph(changed));
  return {candidate:next.source,after:after.summary,regressions,fixes,consumers:p(delta),
    candidateGaps:p(after.links.filter(i=>i.consumer === a.name && i.issues.length)),cyclesAfter:plan.cycles,
    scope:'Direct consumers supplied in this set. Review candidate imports and cycles separately.'};
}

export async function inspectLink(action,args) {
  const {modules,name,offset=0,limit=20} = args;
  const p = items=>page(items,offset,limit);
  const set = new Map(), caps = {bytes:0,symbols:0};
  for (const entry of modules) {
    if (entry.name.length > 128 || set.has(entry.name)) invalid('Use distinct module names of at most 128 UTF-16 units.');
    set.set(entry.name,await loadModule(entry,caps));
  }
  if (name !== undefined && !set.has(name)) invalid('Unknown module '+name);
  const {summary,links,external} = report(set);
  const base = {sources:[...set.values()].map(m=>m.source), summary,
    scope:'Declared core module interfaces only. External bindings and runtime behavior are unverified.'};
  const m = set.get(name);
  switch (action) {
    case 'port_wasm_link': {
      const counts = {};
      for (const l of links) for (const issue of l.issues) counts[issue]=(counts[issue] ?? 0)+1;
      return {...base,counts,links:p(args.all ? links : links.filter(l=>l.issues.length))};
    }
    case 'port_wasm_order': return {...base,...order(graph(set)),scope:'Internal dependency order only. Check link errors and external imports before loading.'};
    case 're_wasm_impact': {
      const paths = walk(graph(set).reverse,name);
      return {...base,consumers:p([...paths.values()].slice(1).map(path=>({path,distance:path.length-1})))};
    }
    case 'port_wasm_slice': {
      const paths = walk(graph(set).deps,name);
      const retained = [...paths.keys()];
      const fileBytes = retained.reduce((n,k)=>n+set.get(k).source.bytes,0);
      return {...base,retained,fileBytes,excluded:[...set.keys()].filter(k=>!paths.has(k)),
        external:p(external.filter(i=>paths.has(i.consumer))),scope:'Static imports from the selected root. Dynamic loads and host usage are unknown.'};
    }
    case 're_wasm_demand': {
      const needed = demand(external);
      return {...base,conflicts:needed.filter(n=>n.conflict).length,requirements:p(needed),
        scope:'One typed core export per external name. JS adapters can have different constraints.'};
    }
    case 'port_wasm_budget': return {...base,...budget(set,args.limits)};
    case 'port_wasm_types': {
      const entries = p([...m.exports]);
      const declarations = entries.items.map(([field,exp])=>declaration(field,exp.type));
      return {...base,total:entries.total,nextOffset:entries.nextOffset,
        typescript:['export interface WasmExports {',...declarations,'}'].join('\n'),
        scope:'Concatenate all pages for one module. Tags are unknown and JS-inaccessible vector functions are never.'};
    }
    case 're_wasm_js': {
      const checks = external.map(i=>({...boundary(i.provider,i.field,i.need,'host import'),consumer:i.consumer,offset:i.offset}));
      for (const module of set.values()) for (const [field,e] of module.exports)
        checks.push({...boundary(module.name,field,e.type,'export'),offset:e.offset});
      return {...base,review:p(checks.filter(c=>c.flags.length))};
    }
    case 'port_wasm_replace': return {...base,...replacement(set,args,await loadModule({name,file:args.candidate,sha256:args.candidateHash},caps),p,links)};
    case 're_wasm_origin': {
      const result = origins(set,name,args.field);
      return {...base,...result,chain:p(result.chain)};
    }
    case 'port_wasm_suggest': return {...base,...propose(set,links,p)};
    default: invalid('Unknown linkage operation.');
  }
}
