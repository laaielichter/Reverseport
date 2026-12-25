// Admit valid JSON first, then index exact source spans. No object-key lookup by dotted paths.
import { RPError, readAt, requireFile, sha256, MiB } from './util.mjs';
import { page } from './local-evidence.mjs';

const bad = message => { throw new RPError('BAD_FORMAT',message); };
const invalid = message => { throw new RPError('INVALID_ARGUMENT',message); };
const large = () => { throw new RPError('TOO_LARGE','Split the localization catalog into smaller namespaces.'); };
const escapeKey = key => key.replaceAll('~','~0').replaceAll('/','~1');
export function indexCatalog(raw) {
  const text = raw.replace(/^\uFEFF/,'');
  const shift = raw.length-text.length;
  try { JSON.parse(text); } catch { bad('Expected valid localization JSON.'); }
  const tokens = /"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/gu;
  const next = ()=>tokens.exec(text);
  const items = new Map(), kinds = new Map(), names = new Map();
  let volume = 0;
  function visit(token,path,label,depth) {
    if (depth>64 || kinds.size>=100000 || path.length>2048 || (volume+=path.length)>8*MiB) large();
    if (kinds.has(path)) bad('Duplicate JSON key at '+path);
    const value = token[0];
    if (value === '{' || value === '[') {
      const object = value === '{', end = object ? '}' : ']';
      kinds.set(path,object ? 'object' : 'array');
      let child = next(), i = 0;
      while (child[0] !== end) {
        const key = object ? JSON.parse(child[0]) : String(i++);
        if (object) { next(); child = next(); }
        const segment = object ? (label ? '.' : '')+key : '['+key+']';
        visit(child,path+'/'+escapeKey(key),label+segment,depth+1);
        child = next();
        if (child[0] === ',') child = next();
      }
    } else {
      const data = JSON.parse(value);
      kinds.set(path,data === null ? 'null' : typeof data);
      if (typeof data === 'string') {
        const start = shift + token.index;
        items.set(path,{path,label,text:data,start,end:start+value.length});
        if (names.has(label)) names.set(label,false);
        else names.set(label,true);
      }
    }
  }
  visit(next(),'','',0);
  for (const item of items.values()) if (!names.get(item.label)) item.ambiguous = true;
  return {items,kinds};
}

async function catalog(file) {
  const {abs,size} = await requireFile(file);
  if (size>4*MiB) large();
  const bytes = await readAt(abs,0,size+1);
  if (bytes.length!==size) invalid('Catalog changed during inspection.');
  const raw = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const result = indexCatalog(raw);
  if (!['object','array'].includes(result.kinds.get(''))) bad('Expected a JSON object or array.');
  for (const {text} of result.items.values()) if (text.length>8192) large();
  return {...result,source:{file:abs,bytes:size,sha256:sha256(bytes)}};
}

// C-style positional arguments, simple named slots and i18next interpolation.
// Nested ICU syntax requires a real ICU parser and is explicitly unresolved.
const slot = /%%|%(?:\d+\$)?[-+0# ]*\d*(?:\.\d+)?[diuoxXfFeEgGcs]|\{\{\s*-?\s*[\w.]+(?:\s*,[^{}]+)?\s*\}\}|\{[\w.]+\}/gu;
const tag = /<\/?[A-Za-z][\w:-]*(?:\s+[^<>]*?)?\s*\/?>/gu;
const protectedText = new RegExp(slot.source+'|'+tag.source,'gu');
const same = (a,b)=>JSON.stringify(a)===JSON.stringify(b);
function placeholders(text) {
  const named = [], sequential = [];
  for (const [s] of text.matchAll(slot)) {
    if (s==='%%') continue;
    if (s.startsWith('%') && !/^%\d+\$/.test(s)) sequential.push(s);
    else named.push(s.replace(/\s/g,''));
  }
  return [named.sort(),sequential];
}
function tags(text) {
  const stack = [], list = [];
  for (const [s] of text.matchAll(tag)) {
    const name = s.match(/^<\/?([\w:-]+)/)[1];
    if (s.startsWith('</')) {
      if (stack.pop()!==name) return null;
    } else if (!s.endsWith('/>') && !['br','hr','img','input','wbr'].includes(name)) stack.push(name);
    list.push(s);
  }
  return stack.length ? null : list;
}
const edges = s=>[s.length-s.trimStart().length,s.length-s.trimEnd().length].map((n,i)=>i?s.slice(s.length-n):s.slice(0,n));
const breaks = s=>(s.match(/\r\n|\r|\n/g)??[]).length;
const controls = s=>s.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g)??[];
const segmenter = new Intl.Segmenter('en',{granularity:'grapheme'});
function length(text) {
  let total=0;
  for (const _ of segmenter.segment(text)) total++;
  return total;
}
const unsupported = s=>/[{}]/.test(s.replace(slot,''));
export function messageChecks(a,b) {
  const codes = [];
  if (a.trim() && !b.trim()) codes.push('blank');
  if (unsupported(a)||unsupported(b)) codes.push('unsupported-braces');
  else if (!same(placeholders(a),placeholders(b))) codes.push('placeholders');
  const sourceTags = tags(a), targetTags = tags(b);
  if (!sourceTags || !targetTags || !same(sourceTags,targetTags)) codes.push('markup');
  if (!same(edges(a),edges(b))) codes.push('whitespace');
  if (breaks(a)!==breaks(b)) codes.push('line-breaks');
  if (!same(controls(a),controls(b))) codes.push('controls');
  if (b.length<=8192 && a.length<=8192 && b.length>12 && length(b)>Math.max(12,length(a)*1.5)) codes.push('growth');
  return codes;
}
const review = new Set(['growth','line-breaks','whitespace','extra','unsupported-braces']);
function audit(a,b) {
  const issues = [], counts = {};
  const add = (path,code)=>{ issues.push({path,code,level:review.has(code)?'review':'error'}); counts[code]=(counts[code]??0)+1; };
  for (const [path,kind] of a.kinds) {
    if (!b.kinds.has(path)) { if (kind==='string') add(path,'missing'); continue; }
    if (kind!==b.kinds.get(path)) { add(path,'type'); continue; }
    if (kind==='string') for (const code of messageChecks(a.items.get(path).text,b.items.get(path).text)) add(path,code);
  }
  for (const path of b.items.keys()) if (!a.kinds.has(path)) add(path,'extra');
  return {counts,issues};
}
const filled = (m,path)=>!!m.items.get(path)?.text.trim();
function coverage(a,b) {
  const groups = new Map();
  for (const path of a.items.keys()) {
    const prefix = path.slice(0,path.lastIndexOf('/'));
    if (!groups.has(prefix)) groups.set(prefix,{prefix,total:0,translated:0,unchanged:0,absent:0});
    const group = groups.get(prefix);
    group.total++;
    if (!filled(b,path)) group.absent++;
    else if (a.items.get(path).text===b.items.get(path).text) group.unchanged++;
    else group.translated++;
  }
  return [...groups.values()];
}
function plural(a,b,locale,ordinal) {
  let categories;
  try {
    if (!Intl.PluralRules.supportedLocalesOf([locale]).length) invalid('Unsupported locale.');
    categories = new Intl.PluralRules(locale,{type:ordinal?'ordinal':'cardinal'}).resolvedOptions().pluralCategories;
  } catch { invalid('Give a supported BCP 47 locale.'); }
  const families = new Set();
  for (const m of [a,b]) for (const path of m.items.keys()) {
    const match = /^(.*)_(zero|one|two|few|many|other)$/.exec(path);
    if (match && match[1].endsWith('_ordinal')===!!ordinal) families.add(match[1]);
  }
  return {categories,rows:[...families].map(prefix=>({prefix,missing:categories.filter(c=>!filled(b,prefix+'_'+c))}))};
}
function divergent(a,b) {
  const groups = new Map();
  for (const [path,{text}] of a.items) if (filled(b,path)) {
    if (!groups.has(text)) groups.set(text,new Map());
    const variants=groups.get(text);
    const translated=b.items.get(path).text;
    if (!variants.has(translated)) variants.set(translated,path);
  }
  return [...groups.values()].filter(v=>v.size>1).map(v=>({variants:v.size,examples:[...v.values()].slice(0,5)}));
}
function pseudo(text) {
  if (unsupported(text)) return null;
  let output='', i=0;
  const expand = s=>s.replace(/[aeiouAEIOU]/g,c=>c+c);
  for (const m of text.matchAll(protectedText)) {
    output+=expand(text.slice(i,m.index))+m[0];
    i=m.index+m[0].length;
  }
  return '⟦'+output+expand(text.slice(i))+'⟧';
}
function distribute(issues,a,workers,p) {
  const jobs = new Map();
  for (const {path,code} of issues) {
    if (!jobs.has(path)) jobs.set(path,{path,codes:[],weight:1+Math.ceil((a.items.get(path)?.text.length??0)/50)});
    jobs.get(path).codes.push(code);
  }
  const loads = Array(workers).fill(0);
  const assigned = [...jobs.values()].sort((x,y)=>y.weight-x.weight);
  for (const job of assigned) {
    const i=loads.indexOf(Math.min(...loads));
    loads[i]+=job.weight;
    job.worker=i+1;
  }
  return {loads,jobs:p(assigned)};
}

export async function inspectCatalog(tool,args) {
  const {file,target,offset=0,limit=20} = args;
  const a=await catalog(file), b=target !== undefined ? await catalog(target) : null;
  const p = items=>page(items,offset,limit);
  const base = {sources:[a.source,...(b?[b.source]:[])],messages:a.items.size};
  switch (tool) {
    case 're_locale_coverage': return {...base,groups:p(coverage(a,b))};
    case 're_locale_variants': return {...base,groups:p(divergent(a,b))};
    case 'port_locale_plurals': {
      const {categories,rows}=plural(a,b,args.locale,args.ordinal);
      return {...base,categories,families:p(rows)};
    }
    case 'port_locale_pseudo': {
      const messages=p([...a.items.values()]);
      messages.items=messages.items.map(({path,text})=>({path,preview:pseudo(text)}));
      return {...base,messagesPage:messages};
    }
    case 'port_locale_budget': {
      const rows=args.budgets.map(({path,max})=>{
        const text=a.items.get(path)?.text;
        const actual=text===undefined ? null : length(text);
        return {path,max,actual,status:actual===null?'unknown':actual>max?'exceeded':'within'};
      });
      return {...base,unit:'graphemes',budgets:p(rows)};
    }
    case 'port_locale_patch': {
      if (args.expectedHash!==a.source.sha256) invalid('Catalog changed. Refresh its hash before proposing a patch.');
      const paths=new Set(), operations=[],blocked=[];
      for (const {path,value} of args.edits) {
        if (paths.has(path)) invalid('Duplicate edit for '+path);
        paths.add(path);
        if (value.length>8192) large();
        const text=a.items.get(path)?.text;
        const codes=text===undefined?['missing']:messageChecks(text,value);
        if (codes.length) blocked.push({path,codes});
        else operations.push({op:'test',path,value:text},{op:'replace',path,value});
      }
      return {...base,blocked,operations:blocked.length?[]:operations};
    }
    case 're_locale_stale': {
      const old=await catalog(args.previous);
      const rows=[];
      for (const [path,{text}] of a.items) if (old.items.has(path) && old.items.get(path).text!==text && filled(b,path))
        rows.push({path,reason:'source changed, translation needs review'});
      return {...base,sources:[...base.sources,old.source],review:p(rows)};
    }
    case 'port_locale_fallback': {
      const catalogs=[b];
      for (const file of args.fallbacks) catalogs.push(await catalog(file));
      const rows=[];
      for (const path of a.items.keys()) if (!filled(b,path)) {
        const index=catalogs.findIndex(m=>filled(m,path));
        rows.push({path,sourceIndex:index<0?null:index+1});
      }
      return {...base,sources:[a.source,...catalogs.map(c=>c.source)],resolutions:p(rows)};
    }
  }
  const {counts,issues}=audit(a,b);
  if (tool==='port_locale_tasks') return {...base,...distribute(issues,a,args.workers,p)};
  const errors=issues.filter(i=>i.level==='error').length;
  const summary={...base,counts,errors,reviews:issues.length-errors};
  if (tool==='port_locale_gate') return {...summary,decision:errors?'block':!a.items.size||issues.length?'review':'clear'};
  return {...summary,findings:p(issues)};
}
