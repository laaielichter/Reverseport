import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { callTool, tools } from '../src/tools.mjs';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rp-reconstruct-'));
const write = async (name, value) => { const p = path.join(dir,name); await fs.writeFile(p, JSON.stringify(value)); return p; };
const h = (name,value) => ({name,value});
function entry(method, url, status, extra = {}) {
  return { request: {method, url, headers: [], ...extra.request}, response: {status, headers: [], ...extra.response}, time: extra.time ?? 10 };
}
const origin = 'https://api.example.test';
const entries = [
  entry('POST', `${origin}/v1/items?sort=asc`, 201, {request: {headers:[h('Authorization','Bearer PRIVATE_VALUE')], postData: {text: '{"name":"private body","flag":true}'}}, response: {headers:[h('cache-control','public, s-maxage=60')], content:{text:'{"id":1,"values":[1,null,"a"]}'}}}),
  entry('POST', `${origin}/v1/items?sort=desc`, 500, {time:100, response: {headers:[h('cache-control','no-store, s-maxage=60')], content:{encoding:'base64',text:Buffer.from('{"error":true}').toString('base64')}}}),
  entry('GET', `${origin}/start`, 302, {response:{headers:[h('Location','/end')]}}),
  entry('GET', `${origin}/end`, 304),
  entry('OPTIONS', `${origin}/cors`, 200, {request: {headers:[h('Origin','https://ui.example.test')]}, response:{headers:[h('Access-Control-Allow-Origin','*'),h('Access-Control-Allow-Credentials','true')]}}),
  entry('POST', `${origin}/graphql`, 200, {request: {postData:{text:JSON.stringify({query:'# comment\nmutation Update($id: ID!) { update(id:$id) { id } }', operationName:'Update', variables:{id:'PRIVATE_VARIABLE'}})}}}),
  entry('GET', `${origin}/cookies`, 200, {response:{headers:[h('Set-Cookie','__Host-session=PRIVATE_COOKIE; SameSite=None; Domain=example.test'),h('Set-Cookie','__Secure-id=PRIVATE_COOKIE; Path=/'), {name:5,value:'ignored'}]}}),
  {request:{method:'GET',url:`${origin}/offline`},response:{status:0}},
  {request:{method:'GET',url:'bad-url'},response:{status:200}},
];
const har = await write('traffic.har', {log:{version:'1.2',entries}});
const capture = async section => (await callTool('re_capture', {file:har,section})).sections[section];

const spec = {
  openapi:'3.1.0', servers:[{url:`${origin}/v1`}], security:[{bearer:[]}],
  components:{securitySchemes:{bearer:{type:'http',scheme:'bearer'}},parameters:{id:{name:'id',in:'path',required:true,schema:{type:'string'}}}, schemas:{'a/b':{type:'string'}, Recursive: {properties:{next:{$ref:'#/components/schemas/Recursive'}}}}},
  paths:{
    '/items/{id}':{parameters:[{$ref:'#/components/parameters/id'}], get:{operationId:'readItem',responses:{'200':{description:'ok'}},parameters:[{name:'q',in:'query',required:true}]}},
    '/items/me':{get:{security:[],responses:{'200':{description:'ok'}}}},
    '/items':{post:{requestBody:{required:true},responses:{'201':{description:'ok'}}}},
    '/external':{$ref:'other.json#/paths/~1external'},
    '/bad':{get:{security:[{missing:[]}],responses:{'200':{description:'ok',content:{'application/json':{schema:{$ref:'#/components/schemas/missing'}}}}}}},
    '/escaped':{get:{responses:{'200':{description:'ok',schema:{$ref:'#/components/schemas/a~1b'}}}}},
  }
};
const api = await write('api.json',spec);
const old = structuredClone(spec); old.paths['/items/{id}'].get.parameters=[]; old.paths['/items'].post.requestBody.required=false; old.paths['/removed']={get:{responses:{'200':{}}}};
const baseline = await write('baseline.json',old);
const traffic = await write('api.har',{log:{entries:[entry('GET',`${origin}/v1/items/42`,200),entry('GET',`${origin}/v1/items/me`,200),entry('POST',`${origin}/v1/items`,500),entry('GET','https://other.example.test/v1/items/42',200)]}});
const apiSection = async (section,args={}) => (await callTool('re_openapi',{file:api,section,...args})).sections[section];
const project = path.join(dir,'project'); await fs.mkdir(project);
const pathChecks = process.platform === 'linux';
if (pathChecks) {
for (const name of ['Sprite.png','sprite.png','caf\u00e9.txt','cafe\u0301.txt','CON.txt','bad:name','trailing.','long-path-component.txt']) await fs.writeFile(path.join(project,name),'test');
await fs.symlink('Sprite.png',path.join(project,'internal'));
await fs.symlink('../api.json',path.join(project,'outside'));
await fs.symlink('absent',path.join(project,'broken'));
}
const portability = async (section,args={}) => (await callTool('re_portability',{path:project,section,...args})).sections[section];

// Finish async setup before registering tests so the file hook cannot race fixture writes.
after(() => fs.rm(dir, { recursive: true, force: true }));
test('01 endpoint inventory groups methods/paths, retains query names and evidence indexes', async () => {
  const r = await capture('endpoints'); const item = r.items.find(e => e.path === '/v1/items');
  assert.deepEqual(item.entries,[0,1]); assert.deepEqual(item.queryNames,['sort']); assert.deepEqual(item.statuses,[201,500]);
});
test('02 observed request JSON shapes expose types without body values', async () => {
  const r = await capture('requests');
  assert.deepEqual(r.items[0].observed.fields.find(f => f.pointer === '/flag').types,['boolean']);
  assert.doesNotMatch(JSON.stringify(r), /private body|PRIVATE_VALUE/);
});
test('03 response shapes support base64 and heterogeneous array elements', async () => {
  const r = await capture('responses');
  assert.deepEqual(r.items[0].observed.fields.find(f => f.pointer === '/values/*').types,['null','number','string']);
  assert.equal(r.items[1].observed.fields[1].pointer,'/error');
  assert.equal(r.items[2].reason,'body-not-retained');
});
test('04 failures distinguish HTTP errors from recorded transport failures', async () => {
  const r = await capture('failures');
  assert.deepEqual(r.items.map(i => [i.entry,i.kind]),[[1,'http-error'],[7,'transport-failure']]);
});
test('05 latency percentiles report measured and missing samples', async () => {
  const r = await capture('latency'); const op = r.items.find(i => i.endpoint.includes('/v1/items'));
  assert.equal(op.p95Ms,100); assert.equal(op.medianMs,10); assert.equal(op.slowestEntry,1);
  assert.equal(r.items.find(i => i.endpoint.includes('/offline')).missing,1);
});
test('06 redirects resolve relative targets and identify retained followups, not causality', async () => {
  const r = await capture('redirects'); assert.equal(r.total,1);
  assert.equal(r.items[0].target,`${origin}/end`); assert.deepEqual(r.items[0].capturedFollowups,[3]);
});
test('07 cache review detects shared authenticated caching and missing validators', async () => {
  const r = await capture('cache');
  assert.ok(r.items[0].findings.includes('shared-cache-with-auth-or-cookie-review'));
  assert.ok(r.items[1].findings.includes('no-store-with-shared-cache-directive'));
  assert.ok(r.items[3].findings.includes('304-without-retained-validator'));
});
test('08 CORS review detects credential wildcard contradictions', async () => {
  const r = await capture('cors'); assert.deepEqual(r.items[0].findings,['wildcard-with-credentials']);
});
test('09 GraphQL inventory retains operation and variable names without variable values', async () => {
  const r = await capture('graphql'); assert.equal(r.items[0].selectedOperation,'Update');
  assert.deepEqual(r.items[0].operations,[{type:'mutation',name:'Update'}]);
  assert.deepEqual(r.items[0].variableNames,['id']); assert.doesNotMatch(JSON.stringify(r),/PRIVATE_VARIABLE/);
});
test('10 cookie checks detect prefix/SameSite requirements without exporting cookie values', async () => {
  const r = await capture('cookies'); assert.equal(r.total,2);
  assert.ok(r.items[0].findings.includes('host-prefix-requirements-not-met'));
  assert.ok(r.items[0].findings.includes('samesite-none-without-secure'));
  assert.deepEqual(r.items[1].findings,['secure-prefix-without-secure']); assert.doesNotMatch(JSON.stringify(r),/PRIVATE_COOKIE/);
});

test('11 OpenAPI inventory combines path and operation parameters', async () => {
  const r = await apiSection('operations'); const op = r.items.find(i=>i.operationId==='readItem');
  assert.deepEqual(op.parameters.map(p=>p.name),['id','q']); assert.equal(op.parameters[0].required,true);
});
test('12 JSON Pointer refs distinguish missing/local/external and escaped keys', async () => {
  const r = await apiSection('references');
  assert.equal(r.items.find(i=>i.ref.endsWith('/missing')).status,'missing');
  assert.equal(r.items.find(i=>i.ref.endsWith('/a~1b')).status,'resolved');
  assert.equal(r.items.find(i=>i.ref.startsWith('other.json')).status,'external-not-loaded');
});
test('13 authentication inspection handles inheritance, overrides and undefined schemes', async () => {
  const r = await apiSection('security');
  assert.equal(r.items.find(i=>i.path==='/items/{id}').authentication,'required');
  assert.equal(r.items.find(i=>i.path==='/items/me').authentication,'optional-or-none');
  assert.deepEqual(r.items.find(i=>i.path==='/bad').missingSchemes,['missing']);
});
test('14 baseline comparison reports removed operations and newly required inputs', async () => {
  const r = await apiSection('changes',{compare:baseline});
  for (const kind of ['operation-removed','required-parameter-added','request-body-now-required']) assert.ok(r.items.some(i=>i.kind===kind&&i.compatibility==='breaking'),kind);
});
test('15 traffic coverage matches server prefixes and concrete routes before templates', async () => {
  const r = await apiSection('coverage',{capture:traffic});
  assert.deepEqual(r.items.find(i=>i.entry===0).matches,['GET /items/{id}']);
  assert.deepEqual(r.items.find(i=>i.entry===1).matches,['GET /items/me']);
  assert.equal(r.items.find(i=>i.entry===2).responseDocumented,false);
  assert.equal(r.items.find(i=>i.entry===3).status,'undocumented-path');
  assert.ok(r.items.some(i=>i.operation==='GET /bad'&&i.status==='not-observed'));
});
test('16 case collision check finds names that overwrite each other on insensitive volumes', { skip: !pathChecks }, async () => {
  const r = await portability('case'); assert.deepEqual(r.items[0].paths,['Sprite.png','sprite.png']);
});
test('17 Unicode collision check finds canonically equivalent names', { skip: !pathChecks }, async () => {
  const r = await portability('unicode'); assert.equal(r.total,1); assert.equal(r.items[0].paths.length,2);
});
test('18 Windows names report reserved devices, invalid characters and trailing dots', { skip: !pathChecks }, async () => {
  const r = await portability('windows'); assert.deepEqual(r.items.map(i=>i.path),['CON.txt','bad:name','trailing.']);
});
test('19 path length checks apply caller destination budget', { skip: !pathChecks }, async () => {
  const r = await portability('length',{maxPath:20}); assert.ok(r.items.some(i=>i.path==='long-path-component.txt'));
});
test('20 symlink inventory distinguishes inside, outside and broken without traversing links', { skip: !pathChecks }, async () => {
  const r = await portability('links'); assert.deepEqual(Object.fromEntries(r.items.map(i=>[i.path,i.status])),{broken:'broken',internal:'inside-project',outside:'outside-project'});
});

test('bounded readers reject malformed/oversize JSON; paged coverage preserves partial evidence', async () => {
  const first = await callTool('re_capture',{file:har,section:'endpoints',limit:1});
  assert.equal(first.sections.endpoints.nextOffset,1); assert.equal(first.coverage.invalid,1);
  assert.equal(first.source.sha256.length,64);
  await assert.rejects(callTool('re_capture',{file:api}),{code:'BAD_FORMAT'});
  await assert.rejects(callTool('re_capture',{file:har,section:'invalid'}),{code:'INVALID_ARGUMENT'});
  const huge=path.join(dir,'huge.json'); const handle=await fs.open(huge,'w'); await handle.truncate(17*1024*1024); await handle.close();
  await assert.rejects(callTool('re_capture',{file:huge}),{code:'TOO_LARGE'});
  if (pathChecks) { const capped=await callTool('re_portability',{path:project,maxEntries:1}); assert.equal(capped.coverage.truncated,true); assert.equal(capped.coverage.examined,1); }
});
test('body and shape limits are explicit, not silent empty schemas', async () => {
  const wide = Object.fromEntries(Array.from({length:1100},(_,i)=>[`field${i}`,i]));
  const p = await write('wide.har',{log:{entries:[entry('POST',origin,200,{request:{postData:{text:JSON.stringify(wide)}}}),entry('POST',origin,200,{request:{postData:{text:'x'.repeat(1024*1024+1)}}})]}});
  const r=(await callTool('re_capture',{file:p,section:'requests'})).sections.requests;
  assert.equal(r.items[0].observed.complete,false); assert.equal(r.items[1].reason,'body-over-1-MiB');
});
test('component-only changes are surfaced even when operation references stay unchanged', async () => {
  const changed=structuredClone(spec); changed.components.schemas['a/b'].type='integer';
  const p=await write('components.json',changed);
  const r=await callTool('re_openapi',{file:p,compare:api,section:'changes'});
  assert.ok(r.sections.changes.items.some(i=>i.kind==='components-changed'));
});
test('public CLI aliases run each tool with engine off and preserve JSON output', () => {
  for (const [command,input] of [['har',har],['openapi',api],['portability',project]]) {
    const p=spawnSync(process.execPath,['bin/reverseport.mjs',command,input],{encoding:'utf8',env:{...process.env,REVERSEPORT_ENGINE:'off'}});
    assert.equal(p.status,0,p.stderr||p.stdout); assert.ok(JSON.parse(p.stdout).sections);
  }
});
test('all three tools are discoverable and exportable in strict API schemas', async () => {
  for (const name of ['re_capture','re_openapi','re_portability']) {
    const found=await callTool('re_discover',{query:name}); assert.equal(found.total,1);
    const t=tools.find(t=>t.name===name); assert.equal(t.annotations.readOnlyHint,true);
    const r=await callTool('re_contract',{names:[name],format:'responses'}); assert.equal(r.definitions[0].strict,true);
  }
});

test('HTTP tool calls expose the same three workflows and their evidence without an engine', async () => {
  const { createServer } = await import('../server.mjs');
  const { createRelay } = await import('../src/relay.mjs');
  // A local build can otherwise start a persistent engine child during this engine-free test.
  const server = createServer({ relay: createRelay({}, { engine: false }) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const [tool, args] of [['re_capture',{file:har,section:'failures'}],['re_openapi',{file:api,section:'references'}],['re_portability',{path:project,section:'links'}]]) {
      const response = await fetch(`${base}/api/agent/call`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:tool,arguments:args})});
      assert.equal(response.status,200); const result=await response.json(); assert.ok(result.sections,JSON.stringify(result));
    }
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('symlinked project roots classify internal links using canonical root identity', { skip: !pathChecks }, async () => {
  const alias=path.join(dir,'project-alias'); await fs.symlink(project,alias);
  const r=await callTool('re_portability',{path:alias,section:'links'});
  assert.equal(r.source.root,alias); assert.equal(r.source.canonicalRoot,project);
  assert.equal(r.sections.links.items.find(i=>i.path==='internal').status,'inside-project');
});
test('unsupported schema anchors and unresolved security refs stay unknown', async () => {
  const value=structuredClone(spec);
  value.components.securitySchemes.bearer={$ref:'other.json#/auth'};
  value.components.schemas.Anchored={$ref:'#an-anchor'};
  const file=await write('anchors.json',value); const r=await callTool('re_openapi',{file});
  assert.equal(r.sections.references.items.find(i=>i.ref==='#an-anchor').status,'anchor-not-resolved');
  assert.deepEqual(r.sections.security.items.find(i=>i.path==='/items/{id}').unresolvedSchemes,['bearer']);
});
test('malformed/nonfinite samples and unsupported payload encodings stay unavailable', async () => {
  const file=path.join(dir,'nonfinite.har');
  await fs.writeFile(file,'{"log":{"entries":[{"request":{"method":"GET","url":"https://api.example.test/x"},"response":{"status":200,"content":{"text":"e30=","encoding":"unknown"}},"time":1e999}]}}');
  const r=await callTool('re_capture',{file});
  assert.equal(r.sections.latency.items[0].measured,0);
  assert.equal(r.sections.responses.items[0].reason,'unsupported-content-encoding');
});

test('GraphQL fields/fragments and variable default objects are not extra operations', async () => {
  const query='query Read($input: X = {query: "text"}) { query { id } } fragment Details on Item { mutation } mutation Save { save }';
  const file=await write('graphql.har',{log:{entries:[entry('POST',origin,200,{request:{postData:{text:JSON.stringify({query})}}})]}});
  const r=await callTool('re_capture',{file,section:'graphql'});
  assert.deepEqual(r.sections.graphql.items[0].operations,[{type:'query',name:'Read'},{type:'mutation',name:'Save'}]);
});
