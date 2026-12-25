import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callTool, tools } from '../src/tools.mjs';

const scene = {
  asset:{version:'2.0'},scene:0,scenes:[{name:'World',nodes:[0]}],
  nodes:[{name:'Arm',children:[1],mesh:0,skin:0},{name:'Hand',camera:0}],
  skins:[{name:'Skin',joints:[0,1]}],cameras:[{name:'Eye',type:'perspective',perspective:{yfov:1,znear:0.1}}],
  meshes:[{name:'Box',primitives:[{attributes:{POSITION:0},material:0}]}],
  materials:[{name:'Paint',pbrMetallicRoughness:{baseColorTexture:{index:0}}}],
  textures:[{name:'Decal',source:0}],images:[{name:'Logo',uri:'https://example.invalid/logo.png'},{name:'Unused',uri:'unused'}],
  buffers:[{byteLength:56}],bufferViews:[{buffer:0,byteLength:44,byteStride:16},{buffer:0,byteOffset:44,byteLength:12}],
  accessors:[{bufferView:0,type:'VEC3',componentType:5126,count:3},{bufferView:1,type:'SCALAR',componentType:5126,count:3,min:[0],max:[2]}],
  animations:[{name:'Grab',samplers:[{input:1,output:0}],channels:[{sampler:0,target:{node:1,path:'translation'}}]}],
};

async function files(t,edit=()=>{}) {
  const dir = await mkdtemp(join(tmpdir(),'rp-gltf-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file = join(dir,'a.gltf'), target = join(dir,'b.gltf'), b = structuredClone(scene);
  edit(b);
  await writeFile(file,JSON.stringify(scene));
  await writeFile(target,JSON.stringify(b));
  return {file,target};
}

for (const [section,edit] of Object.entries({
  hierarchy:b=>b.nodes[0].children=[],
  pose:b=>b.nodes[1].scale=[2,2,2],
  geometry:b=>b.meshes[0].primitives[0].mode=1,
  materials:b=>b.materials[0].doubleSided=true,
  textures:b=>b.images[0].uri='other.png',
  rigs:b=>b.skins[0].joints.reverse(),
  morphs:b=>b.meshes[0].primitives[0].targets=[{POSITION:0}],
  clips:b=>b.animations[0].channels[0].target.node=0,
  cameras:b=>b.cameras[0].perspective.znear=1,
  extensions:b=>b.extensionsRequired=['EXT_example'],
})) test('isolates '+section,async t=>{
  const r = await callTool('port_gltf_diff',await files(t,edit));
  assert.deepEqual(r.counts,{[section]:1});
  assert.notEqual(r.source.sha256,r.target.sha256);
});

test('named node reindex, explicit defaults and GLB container preserve facts',async t=>{
  const {file,target} = await files(t,b=>{
    b.nodes.reverse();
    b.nodes[1].children=[0];
    b.nodes[0].scale=[1,1,1];
    b.scenes[0].nodes=[1];
    b.skins[0].joints.reverse();
    b.animations[0].channels[0].target.node=0;
  });
  assert.equal((await callTool('port_gltf_diff',{file,target})).changes.total,0);
  const bytes = Buffer.from(JSON.stringify(scene)), glb = Buffer.alloc(20+Math.ceil(bytes.length/4)*4,32);
  [0x46546c67,2,glb.length,glb.length-20,0x4e4f534a].forEach((n,i)=>glb.writeUInt32LE(n,i*4));
  bytes.copy(glb,20);
  await writeFile(target,glb);
  assert.equal((await callTool('port_gltf_diff',{file,target})).changes.total,0);
  await writeFile(target,glb.subarray(0,-1));
  await assert.rejects(callTool('port_gltf_diff',{file,target}),{code:'BAD_FORMAT'});
});

test('closure, impact and unused candidates terminate on skin cycles',async t=>{
  const {file} = await files(t);
  const deps = await callTool('re_gltf_closure',{file,id:'nodes/0'});
  assert.equal(new Set(deps.dependencies.items.map(x=>x.id)).size,deps.dependencies.total);
  assert.ok(deps.dependencies.items.some(x=>x.id==='images/0'));
  const r = await callTool('re_gltf_impact',{file,id:'images/0'});
  assert.ok(r.consumers.items.some(x=>x.id==='scenes/0' && x.distance===5));
  assert.deepEqual((await callTool('re_gltf_orphans',{file})).candidates.items,['images/1']);
  await assert.rejects(callTool('re_gltf_impact',{file,id:'nodes/9'}),{code:'INVALID_ARGUMENT'});
});

test('agent diagnostics preserve uncertainty, broken references and paging',async t=>{
  const {target:file} = await files(t,b=>{
    b.nodes[1].name='Arm';
    b.textures[0].source=42;
    b.animations[0].channels.push(b.animations[0].channels[0]);
    delete b.accessors[1].max;
    b.bufferViews[0].byteLength=43;
    b.extensionsUsed=['A','B','C']; b.extensionsRequired=['B'];
  });
  const run = (name,args={})=>callTool(name,{file,...args});
  const inventory = await run('re_gltf_inventory',{limit:1});
  assert.equal(inventory.resources.nextOffset,1);
  assert.equal(inventory.indexFallback.total,4);
  assert.equal((await run('re_gltf_links')).missing.items[0].to,'images/42');
  assert.equal((await run('re_gltf_bindings')).problems,1);
  assert.equal((await run('re_gltf_timing')).samplers.items[0].duration,null);
  assert.equal((await run('re_gltf_layout')).invalid,1);
  const s = await run('port_gltf_support',{supported:['A']});
  assert.deepEqual(s.missing.items,['B']);
  assert.deepEqual(s.review.items,['C']);
  assert.equal((await run('port_gltf_budget',{limits:{triangles:0}})).checks[0].excess,1);
  assert.equal((await run('port_gltf_budget',{limits:{nodes:2}})).status,'unknown');
  assert.equal((await run('port_gltf_budget',{limits:{nodes:-1}})).checks[0].max,0);
});

test('contracts are discoverable, read-only and available to preflight',async()=>{
  const names = tools.filter(t=>t.name.includes('_gltf_')).map(t=>t.name);
  assert.equal(names.length,11);
  const found = await callTool('re_discover',{query:'gltf',readOnly:true,limit:100});
  assert.ok(names.every(n=>JSON.stringify(found).includes(n)));
  assert.equal((await callTool('re_contract',{names})).definitions.length,11);
  const r = await callTool('re_preflight',{calls:[{tool:'re_gltf_impact',arguments:{file:'absent'}}]});
  assert.match(JSON.stringify(r),/Missing id/);
});

test('GLB stream comparison catches changed keyframes and ignores interleaved padding',async t=>{
  const {file,target} = await files(t);
  const args = {file,target,payload:true};
  await assert.rejects(callTool('port_gltf_diff',args),{code:'INVALID_ARGUMENT'});
  const data = Buffer.from(JSON.stringify(scene));
  const size = Math.ceil(data.length/4)*4;
  const glb = Buffer.alloc(20+size+8+56);
  glb.fill(32,20,20+size);
  [0x46546c67,2,glb.length,size,0x4e4f534a].forEach((n,i)=>glb.writeUInt32LE(n,i*4));
  data.copy(glb,20);
  glb.writeUInt32LE(56,20+size);
  glb.writeUInt32LE(0x004e4942,24+size);
  await writeFile(file,glb);
  glb[28+size+12]=1;
  await writeFile(target,glb);
  assert.equal((await callTool('port_gltf_diff',args)).changes.total,0);
  glb.writeFloatLE(1,28+size+48);
  await writeFile(target,glb);
  const diff = await callTool('port_gltf_diff',args);
  assert.deepEqual(diff.hashedAccessors,[2,2]);
  assert.deepEqual(diff.counts,{clips:1});
});
