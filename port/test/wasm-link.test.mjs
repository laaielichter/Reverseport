import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { callTool, tools } from '../src/tools.mjs';

// Tiny self-authored core binaries, with no start sections. No application files are instantiated.
const u = n => n < 128 ? [n] : [(n&127)|128,...u(n>>>7)];
const vec = items => [...u(items.length),...items.flat()];
const str = s => vec([...Buffer.from(s)]);
const section = (id,items) => items.length ? [id,...vec(vec(items))] : [];
const i32 = 127, i64 = 126;
const sig = (p=[],r=[]) => [96,...vec(p),...vec(r)];
const imp = (ns,field,kind=0,...type) => [...str(ns),...str(field),kind,...(type.length ? type : [0])];
const exp = (field,kind=0,index=0) => [...str(field),kind,index];
function wasm({types=[sig()],imports=[],funcs=[],mem=[],tables=[],globals=[],tags=[],exports=[]}={}) {
  const b = Buffer.from([0,97,115,109,1,0,0,0,...section(1,types),...section(2,imports),
    ...section(3,funcs),...section(4,tables),...section(5,mem),...section(13,tags),
    ...section(6,globals),...section(7,exports),...section(10,funcs.map(()=>[3,0,0,11]))]);
  assert.ok(WebAssembly.validate(b),'fixture must validate');
  return b;
}
async function fixture(t,specs) {
  const dir = await mkdtemp(join(tmpdir(),'rp-link-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const modules = [];
  for (const [name,spec] of Object.entries(specs)) {
    const file = join(dir,modules.length+'.wasm');
    await writeFile(file,wasm(spec));
    modules.push({name,file});
  }
  return modules;
}
const run = (tool,modules,extra={})=>callTool(tool,{modules,...extra});
const provider = {funcs:[0],exports:[exp('f')]};
const consumer = {imports:[imp('p','f')]};
const forward = name => ({imports:[imp(name,'f')],exports:[exp('f')]});
const memory = (min,max,flags=max===undefined?0:1)=>max===undefined?[flags,min]:[flags,min,max];
const give = limits=>({mem:[limits],exports:[exp('f',2)]});
const want = limits=>({imports:[imp('p','f',2,...limits)]});

for (const [issue,p,c] of [
  ['missing-export',{},consumer],
  ['kind',give(memory(1)),consumer],
  ['parameters',provider,{...consumer,types:[sig([i32])]}],
  ['results',provider,{...consumer,types:[sig([],[i64])]}],
  ['minimum',give(memory(1,4)),want(memory(2,4))],
  ['maximum',give(memory(2)),want(memory(1,4))],
  ['maximum',give(memory(1,5)),want(memory(1,4))],
  ['sharing',give(memory(1,4,3)),want(memory(1,4))],
  ['table-element',{tables:[[112,0,1]],exports:[exp('f',1)]},{imports:[imp('p','f',1,111,0,1)]}],
  ['mutability',{globals:[[i32,1,65,0,11]],exports:[exp('f',3)]},{imports:[imp('p','f',3,i32,0)]}],
  ['global-type',{globals:[[i32,0,65,0,11]],exports:[exp('f',3)]},{imports:[imp('p','f',3,i64,0)]}],
  ['tag-payload',{tags:[[0,0]],exports:[exp('f',4)]},{types:[sig([i32])],imports:[imp('p','f',4,0,0)]}],
]) test('link diagnostic '+issue+' '+JSON.stringify(p),async t=>{
  const modules = await fixture(t,{p,c});
  const result = await run('port_wasm_link',modules);
  assert.deepEqual(result.counts,{[issue]:1});
  assert.equal(result.summary.mismatches,1);
  assert.ok(result.links.items[0].offset > 8);
});

test('static memory checks agree with Node linking for synthetic limits',async t=>{
  for (const [supply,request] of [[memory(2,3),memory(1,4)],[memory(1,2),memory(1,2)],
    [memory(1,3),memory(2,3)],[memory(1),memory(1,4)],[memory(1,5),memory(1,4)],[memory(1,2),memory(1)]]) {
    const p = give(supply), c = want(request);
    const result = await run('port_wasm_link',await fixture(t,{p,c}));
    // Oracle uses only the code-free synthetic fixtures above.
    const build = spec=>new WebAssembly.Module(wasm(spec));
    const host = new WebAssembly.Instance(build(p));
    const bind = ()=>new WebAssembly.Instance(build(c),{p:host.exports});
    if (result.summary.matched) assert.doesNotThrow(bind);
    else assert.throws(bind,WebAssembly.LinkError);
  }
});

test('shortest paths, load layers, closure and exact re-export ownership',async t=>{
  const modules = await fixture(t,{app:forward('bridge'),bridge:forward('p'),p:provider,unused:{}});
  const o = await run('port_wasm_order',modules);
  assert.deepEqual(o.layers,[['p','unused'],['bridge'],['app']]);
  assert.deepEqual((await run('re_wasm_impact',modules,{name:'p'})).consumers.items[1].path,['p','bridge','app']);
  const root = await run('port_wasm_slice',modules,{name:'app'});
  assert.deepEqual(root.excluded,['unused']);
  assert.equal(root.fileBytes,root.sources.slice(0,3).reduce((n,m)=>n+m.bytes,0));
  const result = await run('re_wasm_origin',modules,{name:'app',field:'f'});
  assert.equal(result.status,'definition');
  assert.deepEqual(result.chain.items.map(e=>e.module),['app','bridge','p']);
});

test('cycles are separated from blocked nodes even if all names match',async t=>{
  const modules = await fixture(t,{app:forward('b'),b:forward('c'),c:forward('b'),d:forward('d')});
  const plan = await run('port_wasm_order',modules);
  assert.deepEqual(plan.cycles,[['b','c'],['d']]);
  assert.deepEqual(plan.blocked,['app']);
  assert.equal((await run('re_wasm_origin',modules,{name:'app',field:'f'})).status,'cycle');
});

test('external requirements intersect or report conflict, preserving repetitions',async t=>{
  const modules = await fixture(t,{a:want(memory(1,6)),b:want(memory(3,5)),c:want(memory(6,9))});
  const linked = await run('port_wasm_link',modules,{limit:1});
  assert.equal(linked.summary.external,3);
  assert.equal(linked.links.nextOffset,1);
  const merged = (await run('re_wasm_demand',modules.slice(0,2))).requirements.items[0];
  assert.equal(merged.requirement.min,3);
  assert.equal(merged.requirement.max,5);
  assert.equal(merged.occurrences,2);
  const r = await run('re_wasm_demand',modules);
  assert.equal(r.conflicts,1);
  assert.equal(r.requirements.items[0].requirement,null);
});

test('same namespace with punctuation and BOM is never silently normalized',async t=>{
  const modules = await fixture(t,{p:{funcs:[0],exports:[exp('f'),exp('\uFEFFf')]},
    c:{imports:[imp('p','f'),imp('p','\uFEFFf'),imp('p.f','x'),imp('p','f.x')]}});
  const r = await run('port_wasm_link',modules,{all:true});
  assert.deepEqual(r.summary,{matched:2,imports:4,mismatches:1,external:1});
  assert.equal(r.links.items[1].field,'\uFEFFf');
});

test('budgets count distinct local definitions once through imported memory re-exports',async t=>{
  const modules = await fixture(t,{p:give(memory(3,5)),b:{...want(memory(1,6)),exports:[exp('f',2)]}});
  const r = await run('port_wasm_budget',modules,{limits:{memoryPages:2}});
  assert.equal(r.metrics.memoryPages,3);
  assert.equal(r.checks[0].excess,1);
  assert.equal((await run('re_wasm_origin',modules,{name:'b',field:'f'})).chain.items[1].module,'p');
});

test('replacement isolates regressions, fixes and candidate dependencies',async t=>{
  const [p,c,next] = await fixture(t,{p:provider,c:consumer,next:{imports:[imp('host','clock')]}});
  const r = await run('port_wasm_replace',[p,c],{name:'p',candidate:next.file});
  assert.equal(r.regressions,1);
  assert.equal(r.candidateGaps.total,1);
  assert.equal(r.after.external,1);
  const fixed = await run('port_wasm_replace',[{...next,name:'p'},c],{name:'p',candidate:p.file});
  assert.equal(fixed.fixes,1);
});

test('rename candidates exclude incompatible signatures and expose ambiguity',async t=>{
  const modules = await fixture(t,{p:{types:[sig(),sig([i32])],funcs:[0,1],exports:[exp('a'),exp('b'),exp('wrong',0,1)]},c:consumer});
  const result = await run('port_wasm_suggest',modules);
  assert.deepEqual(result.suggestions.items[0].candidates,['a','b']);
  assert.equal(result.suggestions.items[0].ambiguous,true);
});

test('TypeScript output quotes names, distinguishes vector and BigInt boundaries',async t=>{
  const modules = await fixture(t,{p:{types:[sig([i64],[i32,i64]),sig([123])],funcs:[0,1],
    exports:[exp('x"\n'),exp('v',0,1)]}});
  const r = await run('port_wasm_types',modules,{name:'p'});
  assert.ok(r.typescript.includes(JSON.stringify('x"\n')+': (p0: bigint) => [number, bigint]'));
  assert.ok(r.typescript.includes('"v": never'));
  assert.equal((await run('re_wasm_js',modules)).review.total,2);
});

test('all eleven read-only tools appear in exported agent contracts and CLI',async t=>{
  const names = tools.filter(tool=>tool.name.includes('_wasm_')).map(t=>t.name);
  assert.equal(names.length,11);
  const result = await callTool('re_contract',{names,format:'responses'});
  assert.ok(result.definitions.every(d=>d.strict));
  const found = await callTool('re_discover',{query:'wasm',readOnly:true,limit:100});
  assert.ok(names.every(n=>found.items.some(t=>t.name===n)));
  const modules = await fixture(t,{p:provider,c:consumer});
  const proc = spawnSync(process.execPath,['bin/reverseport.mjs','port_wasm_link','--args',JSON.stringify({modules})],
    {encoding:'utf8',env:{...process.env,REVERSEPORT_ENGINE:'off'}});
  assert.equal(proc.status,0,proc.stderr);
  assert.equal(JSON.parse(proc.stdout).summary.matched,1);
});

test('incomplete evidence, duplicate identities and stale digests stop analysis',async t=>{
  const modules = await fixture(t,{p:provider});
  const [p] = modules;
  await assert.rejects(run('port_wasm_link',[p,p]),{code:'INVALID_ARGUMENT'});
  const pinned = (await run('port_wasm_link',modules)).sources[0];
  await writeFile(p.file,wasm({}));
  await assert.rejects(run('port_wasm_link',[{...p,sha256:pinned.sha256}]),{code:'INVALID_ARGUMENT'});
  await writeFile(p.file,Buffer.from([0,97,115,109,1,0,0,0,2,4]));
  await assert.rejects(run('port_wasm_link',modules),{code:'BAD_FORMAT'});
});
