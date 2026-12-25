import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { callTool, tools } from '../src/tools.mjs';
import { indexCatalog, messageChecks } from '../src/catalog.mjs';
import { extractStrings } from '../src/strings.mjs';

async function files(t,a,b={},c={}) {
  const dir=await mkdtemp(join(tmpdir(),'rp-catalog-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const paths=['en','nl','de'].map(k=>join(dir,k+'.json'));
  for (const [i,v] of [a,b,c].entries()) await writeFile(paths[i],JSON.stringify(v));
  return paths;
}
for (const [code,a,b] of [
  ['missing',{go:'Play'},{}], ['extra',{},{go:'Start'}], ['type',{x:'one'},{x:1}],
  ['blank',{x:'Play'},{x:''}], ['placeholders',{x:'{{user}}'},{x:'{{- user}}'}],
  ['markup',{x:'<b>Play</b>'},{x:'<b>Speel</i>'}],
  ['whitespace',{x:' Play'},{x:'Speel'}],['line-breaks',{x:'a\nb'},{x:'a b'}],
  ['controls',{x:'Play'},{x:'Pl\u202eay'}],['growth',{x:'Go'},{x:'A very long string'}],
]) test('catalog detects '+code,async t=>{
  const [file,target]=await files(t,a,b);
  const r=await callTool('port_locale_audit',{file,target});
  assert.deepEqual(r.counts,{[code]:1});
  assert.equal(r.findings.items[0].code,code);
});
test('named and positional arguments may move, sequential arguments retain order',()=>{
  assert.deepEqual(messageChecks('{a} {b} %2$d %1$s','%1$s {b} %2$d {a}'),[]);
  assert.deepEqual(messageChecks('%s %d','%d %s'),['placeholders']);
  assert.deepEqual(messageChecks('{{x}} {{x}}','{{x}}'),['placeholders']);
  assert.ok(messageChecks('{n, plural, other {hi}}','{n, plural, other {hi}}').includes('unsupported-braces'));
});
test('catalog detects escaped duplicate keys, handles RFC 6901 and rejects excessive depth',()=>{
  assert.throws(()=>indexCatalog('{"a":"one","\\u0061":"two"}'),{code:'BAD_FORMAT'});
  assert.throws(()=>indexCatalog('['.repeat(70)+']'.repeat(70)),{code:'TOO_LARGE'});
  assert.equal(indexCatalog('{"a/b~":["hey"]}').items.get('/a~1b~0/0').text,'hey');
});
test('re_strings copies only the selected value, preserving whitespace, keys, numbers and the original',async t=>{
  const [path]=await files(t,{});
  const dir=path.slice(0,-7), root=join(dir,'root'),out=join(dir,'result');
  await mkdir(join(root,'locales'),{recursive:true});
  const file=join(root,'locales','en.json'), translations=join(dir,'changes.json');
  const raw='{"Play": "Play", "second": "Play", "id": 9007199254740993, "a.b":"One","a":{"b":"Two"}}';
  await writeFile(file,raw);
  const rows=(await extractStrings(root)).entries;
  assert.equal(new Set(rows.map(e=>e.id)).size,4);
  const id=rows.find(e=>e.pointer==='/second').id;
  await writeFile(translations,JSON.stringify({[id]:'Start $&'}));
  const result=await callTool('re_strings',{action:'apply',path:root,out,translations});
  assert.equal(result.applied,1);
  assert.equal(await readFile(file,'utf8'),raw);
  assert.equal(await readFile(join(out,'locales','en.json'),'utf8'),raw.replace('"second": "Play"',()=>'"second": "Start $&"'));
});
test('gate and grouped tasks include later pages and no path is split between agents',async t=>{
  const [file,target]=await files(t,{a:' Name',b:'Play',c:'{a}'},{a:'Naam',c:'{b}'});
  const result=await callTool('port_locale_audit',{file,target,limit:1});
  assert.equal(result.findings.nextOffset,1);
  assert.equal((await callTool('port_locale_gate',{file,target})).decision,'block');
  const tasks=await callTool('port_locale_tasks',{file,target,workers:2});
  assert.equal(tasks.jobs.total,3);
  assert.deepEqual(tasks.loads,[4,2]);
  assert.equal((await callTool('port_locale_gate',{file,target:file})).decision,'clear');
});
test('plural locale requirements, variants, context coverage and fallback chains',async t=>{
  const [file,target,previous]=await files(t,{a:'Play',b:'Play',c:'Next',n_one:'one',n_other:'many'},
    {a:'Speel',b:'Start',c:'',n_one:'1',n_other:'meer'},{a:'Start',c:'Weiter'});
  const run=(name,opt={})=>callTool(name,{file,target,...opt});
  const ar=await run('port_locale_plurals',{locale:'ar'});
  assert.deepEqual(ar.families.items[0].missing.sort(),['few','many','two','zero']);
  assert.deepEqual((await run('port_locale_plurals',{locale:'nl'})).families.items[0].missing,[]);
  assert.equal((await run('re_locale_variants')).groups.items[0].variants,2);
  assert.equal((await run('re_locale_coverage')).groups.items[0].absent,1);
  assert.equal((await run('re_locale_stale',{previous})).review.total,1);
  assert.equal((await run('port_locale_fallback',{fallbacks:[previous]})).resolutions.items[0].sourceIndex,2);
});
test('pseudo expansion preserves slots and tags, budget counts graphemes',async t=>{
  const [file]=await files(t,{x:'<b>Hello {{name}}</b>',emoji:'👨‍👩‍👧‍👦'});
  const r=await callTool('port_locale_pseudo',{file});
  assert.equal(r.messagesPage.items[0].preview,'⟦<b>Heelloo {{name}}</b>⟧');
  const b=await callTool('port_locale_budget',{file,budgets:[{path:'/emoji',max:1},{path:'/absent',max:5}]});
  assert.deepEqual(b.budgets.items.map(x=>x.status),['within','unknown']);
});
test('patch previews are atomic, pinned to source, and read only',async t=>{
  const [file]=await files(t,{a:'Play',b:'{user}'});
  const expectedHash=(await callTool('port_locale_pseudo',{file})).sources[0].sha256;
  const edits=[{path:'/a',value:'Start'}];
  const preview=()=>callTool('port_locale_patch',{file,expectedHash,edits});
  assert.deepEqual((await preview()).operations.map(o=>o.op),['test','replace']);
  edits.push({path:'/b',value:'user'});
  assert.deepEqual((await preview()).operations,[]);
  assert.equal(JSON.parse(await readFile(file,'utf8')).a,'Play');
  await writeFile(file,'{}');
  await assert.rejects(preview(),{code:'INVALID_ARGUMENT'});
});
test('all localization tools are read-only and available in CLI, compact MCP and strict exports',async t=>{
  const names=tools.filter(t=>t.name.includes('_locale_')).map(t=>t.name);
  assert.equal(names.length,11);
  const found=await callTool('re_discover',{query:'locale',readOnly:true,limit:50});
  assert.equal(found.total,11);
  const contract=await callTool('re_contract',{names,format:'responses'});
  assert.ok(contract.definitions.every(d=>d.strict));
  const [file,target]=await files(t,{play:'Play'});
  const env={...process.env,REVERSEPORT_ENGINE:'off',REVERSEPORT_PROFILE:'compact'};
  const cli=spawnSync(process.execPath,['bin/reverseport.mjs','port_locale_gate','--file',file,'--target',target],{env,encoding:'utf8'});
  assert.equal(JSON.parse(cli.stdout).decision,'block');
  const requests=[{id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}}},
    {method:'notifications/initialized'},{id:2,method:'tools/call',params:{name:'port_locale_gate',arguments:{file,target}}}];
  const input=requests.map(o=>JSON.stringify({jsonrpc:'2.0',...o})).join('\n')+'\n';
  const mcp=spawnSync(process.execPath,['port/mcp.mjs'],{input,encoding:'utf8',env});
  assert.equal(mcp.stdout.trim().split('\n').map(l=>JSON.parse(l)).find(o=>o.id===2).result.structuredContent.decision,'block');
});
