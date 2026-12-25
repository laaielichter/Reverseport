// Local glTF 2 metadata. Never fetch a URI, open a sidecar or decompress a payload.
import { createHash } from 'node:crypto';
import { localBytes, parseJsonBytes, record, page } from './local-evidence.mjs';
import { RPError } from './util.mjs';

export const sections = ['hierarchy', 'pose', 'geometry', 'materials', 'textures',
  'rigs', 'morphs', 'clips', 'cameras', 'extensions'];
const kinds = ['scenes','nodes','meshes','skins','animations','cameras','materials',
  'textures','images','samplers','accessors','bufferViews','buffers'];
const fail = message => { throw new RPError('BAD_FORMAT', message); };
const invalid = message => { throw new RPError('INVALID_ARGUMENT', message); };
const digest = value => createHash('sha256').update(value).digest('hex');
const sorted = a => a.map(x=>JSON.stringify(x)).sort().map(x=>JSON.parse(x));
const uint = n => Number.isSafeInteger(n) && n >= 0;
const array = (v, at) => {
  if (!Array.isArray(v)) fail('Expected array at ' + at);
  return v;
};

function jsonChunk(bytes) {
  if (bytes.toString('latin1', 0, 4) !== 'glTF') return { json:bytes };
  if (bytes.length < 20 || bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length)
    fail('Invalid GLB 2 header.');
  let json, bin;
  for (let i = 12; i < bytes.length;) {
    if (i + 8 > bytes.length) fail('Truncated GLB chunk.');
    const length = bytes.readUInt32LE(i), type = bytes.readUInt32LE(i+4);
    if (length % 4 || i + 8 + length > bytes.length) fail('Invalid GLB chunk length.');
    if ((i === 12) !== (type === 0x4e4f534a)) fail('Expected exactly one leading GLB JSON chunk.');
    if (type === 0x004e4942) {
      if (!json || bin || i !== 20 + json.length) fail('Invalid GLB BIN chunk order.');
      bin = bytes.subarray(i+8, i+8+length);
    }
    if (i === 12) json = bytes.subarray(i+8, i+8+length);
    i += 8 + length;
  }
  return { json,bin };
}

async function model(file, payload = false) {
  const { bytes, source } = await localBytes(file);
  const { json,bin } = jsonChunk(bytes);
  const d = parseJsonBytes(json, source.file);
  if (d?.asset?.version !== '2.0') fail('Expected glTF asset.version 2.0.');
  // Bound values that can be shared by thousands of references.
  for (const a of array(d.accessors ?? [],'accessors')) {
    if (!uint(a?.count) || !a.count || !uint(a.componentType) ||
        !['SCALAR','VEC2','VEC3','VEC4','MAT2','MAT3','MAT4'].includes(a.type) ||
        (a.normalized !== undefined && typeof a.normalized !== 'boolean')) fail('Invalid accessor metadata.');
    for (const bounds of [a.min,a.max]) if (bounds !== undefined &&
      (!Array.isArray(bounds) || bounds.length > 16 || !bounds.every(Number.isFinite))) fail('Invalid accessor bounds.');
  }
  const vertices = new Map(), names = new Map(), uncertain = [], broken = [], edges = [];
  const facts = new Map(), bindings = [], times = [], layouts = [];
  let work = 0;
  function tick(n = 1) {
    work += n;
    if (work > 100000) throw new RPError('TOO_LARGE', 'Split this scene into smaller exports.');
  }
  for (const kind of kinds) {
    if (d[kind] === undefined) d[kind] = [];
    array(d[kind], kind).forEach((item,i) => {
      tick();
      const id = kind + '/' + i;
      if (!record(item) || (item.name !== undefined && (typeof item.name !== 'string' || item.name.length > 256))) fail('Invalid '+id);
      const key = item.name && kind + ':' + item.name;
      if (key) names.set(key, (names.get(key) ?? 0)+1);
      vertices.set(id, { id, kind, item, key });
    });
  }
  for (const v of vertices.values()) {
    v.identity = names.get(v.key) === 1 ? v.key : v.id;
    if (v.identity === v.id && !['accessors','buffers'].includes(v.kind))
      uncertain.push({ id:v.id, reason:v.key ? 'duplicate name' : 'unnamed' });
  }
  function ref(from, field, kind, index, optional = false) {
    if (index === undefined && optional) return null;
    tick();
    const to = kind + '/' + (uint(index) ? index : '?');
    const target = vertices.get(to);
    if (!target) broken.push({ from, field, to });
    else edges.push({ from, field, to });
    return target;
  }
  function fact(section, v, value) {
    facts.set(JSON.stringify([section,v.identity]), { section, id:v.id, identity:v.identity, value });
  }
  // Hash logical elements only. Padding and neighbouring interleaved streams are irrelevant.
  const fingerprints = new Map();
  let bytesHashed = 0, elementsHashed = 0;
  function fingerprint(index,a) {
    if (fingerprints.has(index)) return fingerprints.get(index);
    const v = uint(a.bufferView) ? d.bufferViews[a.bufferView] : undefined, buffer = d.buffers[0];
    const span = layout('accessors/'+index,a,v);
    if (!bin || !uint(a.bufferView) || v?.buffer !== 0 || !buffer || buffer.uri !== undefined || span.status !== 'fits' ||
        !uint(v.byteOffset ?? 0) || (v.byteOffset ?? 0)+v.byteLength > buffer.byteLength || buffer.byteLength > bin.length)
      invalid('Cannot compare payload at accessors/'+index+'. Supply dense GLB scalar/vector data or omit payload.');
    const start = (v.byteOffset ?? 0)+(a.byteOffset ?? 0);
    const size = span.elementBytes;
    bytesHashed += size*a.count;
    elementsHashed += span.stride === size ? 1 : a.count;
    if (bytesHashed > 64*1024*1024 || elementsHashed > 1000000)
      throw new RPError('TOO_LARGE','Split the GLB to compare fewer streams.');
    const hash = createHash('sha256');
    if (span.stride === size) hash.update(bin.subarray(start,start+size*a.count));
    else for (let i=0, pos=start; i<a.count; i++,pos+=span.stride) hash.update(bin.subarray(pos,pos+size));
    fingerprints.set(index,hash.digest('hex'));
    return fingerprints.get(index);
  }
  function acc(from, field, index) {
    const a = ref(from,field,'accessors',index)?.item;
    return a && [a.type,a.componentType,a.count,a.normalized ?? false,...(payload ? [fingerprint(index,a)] : [])];
  }
  function attrs(id,field,dict) {
    if (!record(dict)) fail('Invalid attributes at '+id);
    return Object.keys(dict).sort().map(k => [k,acc(id,field+'.'+k,dict[k])]);
  }
  const metrics = { nodes:d.nodes.length, primitives:0, vertices:0, triangles:0, bufferBytes:0, channels:0 };
  if (d.scene !== undefined && !uint(d.scene)) fail('Invalid scene index.');
  if (d.scene !== undefined) ref('default','scene','scenes',d.scene);
  for (const v of vertices.values()) {
    const { id, kind, item:x } = v;
    const link = (field,type,index=x[field],optional=true) => ref(id,field,type,index,optional)?.identity ?? null;
    const nodes = field => array(x[field] ?? [],id).map((n,i)=>link(field+'.'+i,'nodes',n,false));
    switch (kind) {
      case 'scenes':
        fact('hierarchy',v,[id === 'scenes/'+d.scene,sorted(nodes('nodes'))]);
        break;
      case 'nodes':
        fact('hierarchy',v,[sorted(nodes('children')),link('mesh','meshes'),link('camera','cameras')]);
        fact('pose',v,x.matrix ?? [x.translation ?? [0,0,0],x.rotation ?? [0,0,0,1],x.scale ?? [1,1,1]]);
        fact('rigs',v,link('skin','skins'));
        fact('morphs',v,x.weights ?? []);
        break;
      case 'meshes': {
        const morphs = [], materials = [];
        const geometry = array(x.primitives,id).map((p,i)=>{
          tick();
          const field = 'primitives.'+i;
          const attributes = attrs(id,field+'.attributes',p.attributes);
          const indices = p.indices === undefined ? null : acc(id,field+'.indices',p.indices);
          const count = attributes.find(([key])=>key==='POSITION')?.[1]?.[2] ?? attributes[0]?.[1]?.[2] ?? 0;
          const n = indices?.[2] ?? count, mode = p.mode ?? 4;
          metrics.primitives++;
          metrics.vertices += count;
          metrics.triangles += mode === 4 ? Math.floor(n/3) : [5,6].includes(mode) ? Math.max(n-2,0) : 0;
          materials.push(link(field+'.material','materials',p.material));
          morphs.push(array(p.targets ?? [],field).map((t,j)=>attrs(id,field+'.targets.'+j,t)));
          return [mode,attributes,indices];
        });
        fact('geometry',v,geometry);
        fact('morphs',v,[x.weights ?? [],x.extras?.targetNames ?? [],morphs]);
        fact('materials',v,materials);
        break;
      }
      case 'materials': {
        const p = x.pbrMetallicRoughness ?? {};
        fact('materials',v,[p.baseColorFactor ?? [1,1,1,1],p.metallicFactor ?? 1,p.roughnessFactor ?? 1,
          x.emissiveFactor ?? [0,0,0],x.alphaMode ?? 'OPAQUE',x.alphaCutoff ?? 0.5,x.doubleSided ?? false]);
        fact('textures',v,['baseColorTexture','metallicRoughnessTexture','normalTexture','occlusionTexture','emissiveTexture']
          .map(k=>{
            const t = p[k] ?? x[k];
            return t === undefined ? null : [link(k+'.index','textures',t.index,false),t.texCoord ?? 0,t.scale ?? t.strength ?? 1];
          }));
        break;
      }
      case 'textures': fact('textures',v,[link('source','images'),link('sampler','samplers')]); break;
      case 'images': fact('textures',v,[x.mimeType, x.uri === undefined ? null : digest(x.uri),link('bufferView','bufferViews')]); break;
      case 'samplers': fact('textures',v,[x.magFilter,x.minFilter,x.wrapS ?? 10497,x.wrapT ?? 10497]); break;
      case 'skins': fact('rigs',v,[nodes('joints'),link('skeleton','nodes'),
        x.inverseBindMatrices === undefined ? null : acc(id,'inverseBindMatrices',x.inverseBindMatrices)]); break;
      case 'animations': {
        const samplers = array(x.samplers,id).map((s,i)=>{
          const field = 'samplers.'+i;
          if (s.interpolation !== undefined && !['LINEAR','STEP','CUBICSPLINE'].includes(s.interpolation)) fail('Invalid interpolation.');
          const input = acc(id,field+'.input',s.input), output = acc(id,field+'.output',s.output);
          const a = input ? d.accessors[s.input] : undefined;
          const start = a?.min?.[0], end = a?.max?.[0];
          const known = Number.isFinite(start) && Number.isFinite(end) && end >= start && start >= 0;
          times.push({ id, sampler:i, samples:input?.[2], duration:known ? end-start : null, start, end });
          return [s.interpolation ?? 'LINEAR',input,output,start,end];
        });
        const seen = new Set();
        const channels = array(x.channels,id).map((c,i)=>{
          tick();
          const field = 'channels.'+i;
          const node = link(field+'.target.node','nodes',c.target.node);
          const path = c.target.path, key = JSON.stringify([node,path]);
          if (typeof path !== 'string' || path.length > 128) fail('Invalid animation path.');
          const sampler = uint(c.sampler) && samplers[c.sampler];
          if (!sampler) broken.push({from:id,field:field+'.sampler',to:'missing sampler'});
          bindings.push({ id, channel:i, node, path, duplicate:!!node && seen.has(key), resolved:!!node && !!sampler });
          seen.add(key);
          metrics.channels++;
          return [node,path,sampler];
        });
        fact('clips',v,sorted(channels));
        break;
      }
      case 'cameras': {
        const p = x[x.type];
        fact('cameras',v,[x.type,p.xmag,p.ymag,p.yfov,p.aspectRatio,p.znear,p.zfar]);
        break;
      }
      case 'accessors': {
        const view = ref(id,'bufferView','bufferViews',x.bufferView,true)?.item;
        if (x.sparse) for (const key of ['indices','values']) link('sparse.'+key,'bufferViews',x.sparse[key].bufferView,false);
        layouts.push(layout(id,x,view));
        break;
      }
      case 'bufferViews': link('buffer','buffers',x.buffer,false); break;
      case 'buffers':
        if (!uint(x.byteLength)) fail('Invalid buffer size at '+id);
        metrics.bufferBytes += x.byteLength;
        break;
    }
  }
  for (const key of ['extensionsUsed','extensionsRequired']) {
    const list = array(d[key] ?? [],key);
    if (list.some(s=>typeof s !== 'string' || s.length > 256)) fail('Invalid '+key);
    fact('extensions',{id:key,identity:key},[...new Set(list)].sort());
  }
  if (!Object.values(metrics).every(uint)) fail('Invalid or overflowing scene counts.');
  return { source,hashed:fingerprints.size,d,vertices,facts,edges,broken,uncertain,metrics,bindings,times,layouts };
}

function layout(id,a,v) {
  const width = ({5120:1,5121:1,5122:2,5123:2,5125:4,5126:4})[a.componentType];
  const size = ({SCALAR:1,VEC2:2,VEC3:3,VEC4:4})[a.type] * width;
  if (!v || !size || a.sparse || v.extensions) return { id,status:'unknown' };
  const offset = a.byteOffset ?? 0, stride = v.byteStride ?? size;
  if (!uint(offset) || !uint(stride) || !uint(v.byteLength)) fail('Invalid dense accessor layout.');
  const end = offset + stride*(a.count-1) + size;
  const fits = [offset,stride,end,v.byteLength].every(uint) && stride >= size && end <= v.byteLength;
  return { id, status:fits ? 'fits' : 'invalid', end, available:v.byteLength, stride, elementBytes:size };
}

function walk(m, roots, reverse = false) {
  const links = new Map(), queue = [], seen = new Set();
  for (const {from,to} of m.edges) {
    const [a,b] = reverse ? [to,from] : [from,to];
    if (!links.has(a)) links.set(a,[]);
    links.get(a).push(b);
  }
  for (const id of roots) {
    if (!m.vertices.has(id)) invalid('Unknown resource '+id+'. See re_gltf_inventory.');
    seen.add(id);
    queue.push({id,distance:0});
  }
  for (const {id,distance} of queue) {
    for (const next of links.get(id) ?? []) if (!seen.has(next)) {
      seen.add(next);
      queue.push({id:next,via:id,distance:distance+1});
    }
  }
  return queue;
}

function compare(a,b,section,offset,limit) {
  const changes = [], counts = {};
  for (const key of new Set([...a.facts.keys(),...b.facts.keys()])) {
    const before = a.facts.get(key), after = b.facts.get(key);
    const {section:group,identity} = before ?? after;
    if (section !== 'all' && section !== group) continue;
    const left = JSON.stringify(before?.value), right = JSON.stringify(after?.value);
    if (left === right) continue;
    const preview = (fact,str) => fact ? {id:fact.id, value:str.length > 1024 ? {sha256:digest(str),preview:str.slice(0,256)} : fact.value} : null;
    changes.push({section:group,identity,change:!before ? 'added' : !after ? 'removed' : 'changed',
      before:preview(before,left),after:preview(after,right)});
    counts[group] = (counts[group] ?? 0)+1;
  }
  return { hashedAccessors:[a.hashed,b.hashed], target:b.source, targetBroken:b.broken.length, sourceIndexFallback:a.uncertain.length, targetIndexFallback:b.uncertain.length,
    counts, changes:page(changes,offset,limit), scope:'Selected metadata only. Index matches are uncertain. Only explicitly hashed accessor streams cover payloads. Extension bodies and rendered parity are unverified.' };
}

export const operations = {
  re_gltf_inventory: ['List glTF resource IDs and identify ambiguous names before matching exports.', (m,a,p) =>
    ({ resources:p([...m.vertices.values()].map(({id,identity})=>({id,identity}))), indexFallback:p(m.uncertain) })],
  re_gltf_links: ['Locate dangling glTF references by owner and field.', (m,a,p) =>
    ({ missing:p(m.broken), linked:m.edges.length })],
  re_gltf_closure: ['Trace transitive dependencies of a glTF resource with shortest paths.', (m,a,p) =>
    ({ dependencies:p(walk(m,[a.id])) })],
  re_gltf_impact: ['Trace consumers affected by changing a glTF resource.', (m,a,p) =>
    ({ consumers:p(walk(m,[a.id],true)) })],
  re_gltf_orphans: ['Find glTF resources unreachable from all scenes and animation clips. Review only.', (m,a,p) => {
    const roots = [...m.vertices.values()].filter(v=>['scenes','animations'].includes(v.kind)).map(v=>v.id);
    const used = new Set(walk(m,roots).map(x=>x.id));
    return { roots:roots.length, candidates:p([...m.vertices.keys()].filter(id=>!used.has(id))), safeToDelete:false };
  }],
  port_gltf_budget: ['Check declared glTF mesh and buffer totals against explicit limits. Counts each primitive once, without instancing.', (m,a) => {
    const checks = Object.entries(a.limits).map(([metric,max])=>({metric,max,actual:m.metrics[metric],excess:Math.max(0,m.metrics[metric]-max)}));
    if (!checks.length || checks.some(c=>!uint(c.max))) invalid('Give at least one budget.');
    return { metrics:m.metrics, checks, status:checks.some(c=>c.excess) ? 'exceeded' : m.broken.length ? 'unknown' : 'within' };
  }],
  port_gltf_support: ['Separate missing required glTF extensions from optional fallback reviews for a given importer.', (m,a,p) => {
    const supported = new Set(a.supported), required = new Set(m.d.extensionsRequired ?? []);
    const missing = [...required].filter(k=>!supported.has(k));
    return { blocked:missing.length>0, missing:p(missing), review:p((m.d.extensionsUsed ?? []).filter(k=>!required.has(k) && !supported.has(k))) };
  }],
  re_gltf_bindings: ['Resolve glTF animation channels and flag duplicate node/path targets.', (m,a,p) =>
    ({ problems:m.bindings.filter(b=>!b.resolved || b.duplicate).length, bindings:p(m.bindings) })],
  re_gltf_timing: ['Derive per-sampler glTF durations from declared time bounds. Missing bounds remain unknown.', (m,a,p) =>
    ({ unknown:m.times.filter(t=>t.duration === null).length, samplers:p(m.times) })],
  re_gltf_layout: ['Check dense scalar/vector glTF accessor spans against buffer views, including interleaved strides. Sparse and matrix layouts remain unknown.', (m,a,p) =>
    ({ invalid:m.layouts.filter(l=>l.status==='invalid').length, unknown:m.layouts.filter(l=>l.status==='unknown').length, layouts:p(m.layouts) })],
};

export async function inspectGltf(name,args) {
  const {file,target,section='all',offset=0,limit=20} = args;
  const m = await model(file,args.payload);
  const result = name === 'port_gltf_diff' ? compare(m,await model(target,args.payload),section,offset,limit)
    : operations[name][1](m,args,items=>page(items,offset,limit));
  return { source:m.source, scope:'Core glTF 2 metadata, no external resources or extension-specific edges.',
    brokenReferences:m.broken.length, ...result };
}
