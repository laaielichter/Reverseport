// Control flow back into if / while / do / for / switch. Shared by the C# decompiler (csharp.mjs) and the pseudocode
// for machine code (native-pseudo.mjs).
//
// The base form is always correct: every block becomes a label with explicit gotos, nested along the dominator tree.
// The passes after that only remove a goto when the text around it already goes there, so a graph that has no neat
// shape keeps a goto instead of getting a wrong loop.

/**
 * nodes: Map id → { id, order, stmts: [], end }.
 * end: { k:'goto', to } | { k:'if', c, t, f } | { k:'switch', e, cases:[{ v:[…], to }], def } | { k:'stop' } | { k:'multi', to:[…] }
 * `multi` belongs to a node whose statements jump by themselves (a try statement).
 * goCase: the language can jump from one case into another; without it such a case moves behind the switch.
 */
export function structure(nodes, entry, { not, goCase = true }) {
  const succ = n => {
    const e = n.end;
    switch (e.k) {
      case 'goto': return [e.to];
      case 'if': return e.t === e.f ? [e.t] : [e.f, e.t];
      case 'switch': return [...new Set([...e.cases.map(c => c.to), e.def])];
      case 'multi': return e.to;
      default: return [];
    }
  };
  // Reverse postorder without recursion: methods with thousands of blocks exist.
  const rpo = [], seen = new Set([entry]), stack = [[entry, 0, null]];
  while (stack.length) {
    const top = stack[stack.length - 1], n = nodes.get(top[0]);
    top[2] ??= succ(n).filter(x => nodes.has(x)).sort((a, b) => nodes.get(b).order - nodes.get(a).order);
    if (top[1] < top[2].length) { const s = top[2][top[1]++]; if (!seen.has(s)) { seen.add(s); stack.push([s, 0, null]); } } else { rpo.push(top[0]); stack.pop(); }
  }
  rpo.reverse();
  const num = new Map(rpo.map((id, i) => [id, i]));
  const preds = new Map(rpo.map(id => [id, []]));
  for (const id of rpo) for (const s of succ(nodes.get(id))) if (num.has(s)) preds.get(s).push(id);

  // Immediate dominators (Cooper, Harvey, Kennedy).
  const idom = new Map([[entry, entry]]);
  const meet = (a, b) => { while (a !== b) { while (num.get(a) > num.get(b)) a = idom.get(a); while (num.get(b) > num.get(a)) b = idom.get(b); } return a; };
  for (let changed = true; changed;) {
    changed = false;
    for (const id of rpo) {
      if (id === entry) continue;
      let d = null;
      for (const p of preds.get(id)) if (idom.has(p)) d = d === null ? p : meet(p, d);
      if (d !== null && idom.get(id) !== d) { idom.set(id, d); changed = true; }
    }
  }
  const kids = new Map(rpo.map(id => [id, []]));
  for (const id of rpo) if (id !== entry) kids.get(idom.get(id)).push(id);
  // Interval numbering of the dominator tree makes "a dominates b" a comparison.
  const tin = new Map(), tout = new Map();
  { let clock = 0; const st = [[entry, 0]]; tin.set(entry, clock++); while (st.length) { const top = st[st.length - 1], ch = kids.get(top[0]); if (top[1] < ch.length) { const c = ch[top[1]++]; tin.set(c, clock++); st.push([c, 0]); } else { tout.set(top[0], clock++); st.pop(); } } }
  const dom = (a, b) => tin.get(a) <= tin.get(b) && tout.get(b) <= tout.get(a);

  // Natural loops, merged per header.
  const loops = new Map();
  for (const id of rpo) for (const s of succ(nodes.get(id))) {
    if (!num.has(s) || !dom(s, id)) continue;
    const body = loops.get(s) ?? loops.set(s, new Set([s])).get(s), work = [id];
    while (work.length) { const x = work.pop(); if (body.has(x)) continue; body.add(x); work.push(...preds.get(x)); }
  }

  const goto = to => ({ s: 'goto', to });
  // Children of a loop that belong after it, chosen when the loop is entered and emitted by emitLoop.
  const moved = new Set();

  const append = (out, more) => { for (const x of more) out.push(x); };
  function emitNode(first) {
    const out = [];
    // The last child continues in this loop instead of recursing, so long straight code does not eat the stack.
    for (let id = first, tail; id !== null; id = tail) {
      tail = null;
      if (id !== first || !loops.has(id)) out.push({ s: 'label', id });
      const rest = emitOne(id, out);
      for (const k of rest) if (k === rest[rest.length - 1] && !loops.has(k)) tail = k; else append(out, emit(k));
    }
    return out;
  }
  function emitOne(id, out) {
    const n = nodes.get(id), e = n.end, own = kids.get(id).filter(k => !moved.has(k)), used = new Set();
    append(out, n.stmts);
    const branch = to => {
      if (own.includes(to) && !used.has(to) && preds.get(to).length === 1) { used.add(to); return emit(to); }
      return [goto(to)];
    };
    if (e.k === 'goto') { if (!own.includes(e.to) || preds.get(e.to).length > 1) out.push(goto(e.to)); }
    else if (e.k === 'if') {
      if (e.t === e.f) out.push({ s: 'expr', e: e.c }, goto(e.t));
      else {
        // The branch that directly follows in the code is what the source wrote inside the braces.
        const tn = nodes.get(e.t)?.order ?? Infinity, fn = nodes.get(e.f)?.order ?? Infinity;
        const swap = fn > n.order && (fn < tn || tn <= n.order);
        const [c, a, b] = swap ? [not(e.c), e.f, e.t] : [e.c, e.t, e.f];
        out.push({ s: 'if', c, a: branch(a), b: branch(b) });
      }
    } else if (e.k === 'switch') {
      const byTarget = new Map();
      // A case that another case jumps into (`goto case`) still belongs inside the switch, unless it is where all go on.
      const joins = own.filter(k => preds.get(k).length > 1), lastJoin = Math.max(-1, ...joins.map(k => nodes.get(k).order)), inside = new Set();
      const targets = new Set(e.cases.map(c => c.to));
      const late = own.filter(k => !targets.has(k) && k !== e.def);
      if (goCase) for (const k of joins) if (targets.has(k) && k !== e.def && (late.length || nodes.get(k).order !== lastJoin) && preds.get(k).every(p => p === id || own.some(o => o !== k && targets.has(o) && dom(o, p) && !(loops.get(o)?.has(p))))) inside.add(k);
      for (let again = true; again;) { again = false; for (const k of inside) if (!preds.get(k).every(p => p === id || own.some(o => o !== k && (preds.get(o).length === 1 || inside.has(o)) && dom(o, p)))) { inside.delete(k); again = true; } }
      for (const c of e.cases) { if (c.to === e.def) continue; (byTarget.get(c.to) ?? byTarget.set(c.to, []).get(c.to)).push(...c.v); }
      out.push({ s: 'switch', e: e.e, cases: [...byTarget].sort((x, y) => (nodes.get(x[0])?.order ?? 0) - (nodes.get(y[0])?.order ?? 0)).map(([to, v]) => { if (!inside.has(to)) return { v, body: branch(to) }; used.add(to); return { v, body: emit(to), id: to }; }), def: branch(e.def) });
      const sw = out[out.length - 1];
      for (const c of sw.cases) if (c.id) {
        // `goto case` only reaches the innermost switch.
        let deep = 0; const all = [...sw.cases.map(x => x.body), sw.def];
        for (const l of all) eachStmt(l, x => { if (x.s === 'switch') deep += countGotos([x], c.id); });
        if (deep) { out.push(...c.body); c.body = [goto(c.id)]; } else { for (const l of all) mapGotos(l, c.id, () => ({ s: 'gotocase', c })); if (c.body[0]?.s === 'label') c.body.shift(); }
      }
    }
    return own.filter(k => !used.has(k));
  }
  function emitLoop(h, body) {
    // Every subtree that hangs off the loop but is not part of it: exits.
    const hangs = [];
    for (const x of body) for (const k of kids.get(x)) if (!body.has(k) && !moved.has(k)) hangs.push(k);
    let follow = null;
    const hn = nodes.get(h).end;
    if (hn.k === 'if') { const out = [hn.t, hn.f].filter(x => !body.has(x)); if (out.length === 1 && hangs.includes(out[0])) follow = out[0]; }
    if (follow === null) {
      // do-while: the block that jumps back also decides to leave
      for (const x of body) { const e = nodes.get(x).end; if (e.k === 'if' && (e.t === h || e.f === h)) { const o = e.t === h ? e.f : e.t; if (hangs.includes(o)) follow = o; } }
    }
    if (follow === null && hangs.length) {
      // Otherwise the exit most code falls into, and the last one in the file when there is a tie.
      const live = hangs.filter(k => nodes.get(k).end.k !== 'stop' || preds.get(k).length > 1);
      const pick = (live.length ? live : []).sort((a, b) => preds.get(b).length - preds.get(a).length || nodes.get(b).order - nodes.get(a).order);
      follow = pick[0] ?? null;
    }
    const after = new Set(follow === null ? [] : [follow]);
    for (let changed = after.size > 0; changed;) {
      changed = false;
      for (const k of hangs) if (!after.has(k) && preds.get(k).some(p => [...after].some(a => dom(a, p)))) { after.add(k); changed = true; }
    }
    for (const k of after) moved.add(k);
    const inner = emitNode(h);
    for (const k of after) moved.delete(k);
    // The label stands in front of the loop, so a jump from outside may start it and a jump from an inner loop restart it.
    const out = [{ s: 'label', id: h }, { s: 'loop', head: h, body: inner }];
    for (const k of [...after].sort((a, b) => num.get(a) - num.get(b))) append(out, emit(k));
    return out;
  }
  const emit = id => (loops.has(id) ? emitLoop(id, loops.get(id)) : emitNode(id));
  return emit(entry);
}

// ------------------------------------------------------------------------------------------------ clean-up
const EXITS = new Set(['goto', 'gotocase', 'ret', 'throw', 'break', 'continue', 'ybreak']);
/** Does control never fall out of the end of this list? */
export function ends(list) {
  const x = list[list.length - 1];
  if (!x) return false;
  if (EXITS.has(x.s)) return true;
  if (x.s === 'if') return ends(x.a) && x.b.length > 0 && ends(x.b);
  if (x.s === 'loop') return !hasBreak(x.body);
  if (x.s === 'try') return (ends(x.body) && x.catches.every(c => ends(c.body))) || (x.fin ? ends(x.fin) : false);
  if (x.s === 'switch') return !!x.def && ends(x.def) && x.cases.every(c => ends(c.body)) && ![...x.cases.map(c => c.body), x.def].some(hasBreak);
  return false;
}
/** A break that leaves the statement this list belongs to (not a nested loop or switch). */
export function hasBreak(list) {
  return list.some(x => x.s === 'break' || (x.s === 'if' && (hasBreak(x.a) || hasBreak(x.b))) || (x.s === 'try' && (hasBreak(x.body) || x.catches.some(c => hasBreak(c.body)) || (x.fin && hasBreak(x.fin)))) || (['using', 'lock', 'block'].includes(x.s) && hasBreak(x.body)));
}
export const lists = x => {
  switch (x.s) {
    case 'if': return [x.a, x.b];
    case 'loop': case 'while': case 'do': case 'for': case 'foreach': case 'using': case 'lock': case 'block': return [x.body];
    case 'localfn': return [x.fn.body];
    case 'try': return [x.body, ...x.catches.map(c => c.body), ...(x.fin ? [x.fin] : [])];
    case 'switch': return [...x.cases.map(c => c.body), ...(x.def ? [x.def] : [])];
    default: return [];
  }
};
export function eachStmt(list, fn) { for (const x of list) { fn(x); for (const l of lists(x)) eachStmt(l, fn); } }

const NONE = new Set();
/** Labels that stand at the start of list[i…]: jumping to any of them is the same as falling through. */
function labelsAt(list, i, next) {
  const out = new Set();
  while (i < list.length && list[i].s === 'label') out.add(list[i++].id);
  if (i >= list.length) for (const x of next) out.add(x);
  return out;
}

/** Repeats until nothing changes: gotos → fallthrough, break and continue; empty branches; dead code; unused labels. */
export function tidy(root, { not }) {
  for (let round = 0; round < 40; round++) {
    let changed = false;
    const used = new Map();
    const pass = (list, next, brk, cont, inSwitch) => {
      for (let i = 0; i < list.length; i++) {
        const x = list[i];
        const after = labelsAt(list, i + 1, next);
        if (x.s === 'goto') {
          if (after.has(x.to)) { list.splice(i--, 1); changed = true; continue; }
          if (brk.has(x.to)) { list[i] = { s: 'break' }; changed = true; }
          else if (cont.has(x.to)) { list[i] = { s: 'continue' }; changed = true; }
          else used.set(x.to, (used.get(x.to) ?? 0) + 1);
        } else if (x.s === 'continue' && !inSwitch && i === list.length - 1 && next === cont) { list.splice(i--, 1); changed = true; continue; }
        // Nothing after an exit runs until the next label.
        if (EXITS.has(list[i]?.s) || (list[i] && list[i].s !== 'goto' && ends([list[i]]))) {
          let j = i + 1;
          while (j < list.length && list[j].s !== 'label') j++;
          if (j > i + 1) { list.splice(i + 1, j - i - 1); changed = true; }
        }
        const y = list[i];
        if (!y) continue;
        if (y.s === 'if') {
          pass(y.a, after, brk, cont, inSwitch); pass(y.b, after, brk, cont, inSwitch);
          if (!y.a.length && !y.b.length) { list[i] = { s: 'expr', e: y.c }; changed = true; }
          else if (!y.a.length) { y.c = not(y.c); y.a = y.b; y.b = []; changed = true; }
          else if (y.b.length && ends(y.a)) { list.splice(i + 1, 0, ...y.b); y.b = []; changed = true; }
          else if (y.b.length && ends(y.b) && !ends(y.a)) { const a = y.a; y.c = not(y.c); y.a = y.b; y.b = []; list.splice(i + 1, 0, ...a); changed = true; }
        } else if (y.s === 'loop') {
          const c = new Set([y.head]);
          pass(y.body, c, after, c, false);
        } else if (y.s === 'switch') {
          for (const c of y.cases) pass(c.body, NONE, after, cont, true);
          pass(y.def, NONE, after, cont, true);
          for (const c of [...y.cases, { body: y.def }]) if (!ends(c.body)) c.body.push({ s: 'break' });
        } else if (y.s === 'try') {
          pass(y.body, after, brk, cont, inSwitch);
          for (const c of y.catches) pass(c.body, after, brk, cont, inSwitch);
          if (y.fin) pass(y.fin, new Set([y.finEnd]), NONE, NONE, false);
        } else for (const l of lists(y)) pass(l, after, brk, cont, inSwitch);
      }
    };
    pass(root, NONE, NONE, NONE, false);
    const drop = list => {
      for (let i = 0; i < list.length; i++) {
        if (list[i].s === 'label' && !used.has(list[i].id)) { list.splice(i--, 1); changed = true; } else for (const l of lists(list[i])) drop(l);
      }
    };
    drop(root);
    if (!changed) break;
  }
  return root;
}

/** `while (true)` with a test at the start or the end becomes while or do-while. */
export function shapeLoops(list, { not }) {
  for (let i = 0; i < list.length; i++) {
    const x = list[i];
    for (const l of lists(x)) shapeLoops(l, { not });
    if (x.s !== 'loop') continue;
    const b = x.body, first = b[0], last = b[b.length - 1];
    const only = (l, s) => l.length === 1 && l[0].s === s;
    if (first?.s === 'if' && only(first.a, 'break') && !first.b.length) list[i] = { s: 'while', c: not(first.c), body: b.slice(1) };
    else if (first?.s === 'if' && b.length === 1 && only(first.b, 'break')) list[i] = { s: 'while', c: first.c, body: first.a };
    else if (last?.s === 'if' && !last.b.length && only(last.a, 'break') && !hasContinue(b)) list[i] = { s: 'do', c: not(last.c), body: b.slice(0, -1) };
    else if (last?.s === 'break' && b.length > 1 && b[b.length - 2].s === 'if' && !b[b.length - 2].b.length && only(b[b.length - 2].a, 'continue') && !hasContinue(b.slice(0, -2))) list[i] = { s: 'do', c: b[b.length - 2].c, body: b.slice(0, -2) };
    else list[i] = { s: 'while', c: null, body: b };
  }
  return list;
}
export function hasContinue(list) { return list.some(x => x.s === 'continue' || (!['loop', 'while', 'do', 'for', 'foreach'].includes(x.s) && lists(x).some(hasContinue))); }

/** Rewrites every goto to `label` in this list (not in nested loops for break/continue targets) through `fn`. */
export function mapGotos(list, label, make, intoLoops = true) {
  for (let i = 0; i < list.length; i++) {
    const x = list[i];
    if (x.s === 'goto' && x.to === label) list[i] = make(); else if (intoLoops || !['loop', 'while', 'do', 'for', 'foreach'].includes(x.s)) for (const l of lists(x)) mapGotos(l, label, make, intoLoops);
  }
}
export function countGotos(list, label) { let n = 0; eachStmt(list, x => { if (x.s === 'goto' && (label === undefined || x.to === label)) n++; }); return n; }
