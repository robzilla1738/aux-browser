import {testAll} from '../browser/bounded-regex.ts';

export interface TreeNode {
  /** The line without its indent. */
  line: string;
  depth: number;
  role: string;
  name: string;
  ref?: string | undefined;
  children: TreeNode[];
  parent?: TreeNode | undefined;
}

const LINE = /^- ([a-z][\w-]*)(?: "((?:[^"\\]|\\.)*)")?/;
const REF = /\[ref=([\w-]+)\]/;
export const bytes = (text: string) => Buffer.byteLength(text);

/** The tree's nodes under one root (depth −1); note lines and blank lines are left out. */
export function parseTree(text: string): TreeNode {
  const root: TreeNode = {line: '', depth: -1, role: 'root', name: '', children: []};
  const stack: TreeNode[] = [root];
  for (const raw of text.split('\n')) {
    const trimmed = raw.trimStart();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const depth = Math.floor((raw.length - trimmed.length) / 2), match = LINE.exec(trimmed);
    while (stack.length > 1 && stack.at(-1)!.depth >= depth) stack.pop();
    const parent = stack.at(-1)!;
    const node: TreeNode = {line: trimmed, depth: parent.depth + 1, role: match?.[1] ?? 'text', name: match?.[2] ? JSON.parse(`"${match[2]}"`) as string : '', ref: REF.exec(trimmed)?.[1], children: [], parent};
    parent.children.push(node);
    stack.push(node);
  }
  return root;
}

const indent = (node: TreeNode) => '  '.repeat(Math.max(0, node.depth));
function appendAll<T>(target: T[], source: readonly T[]) {
  for (const item of source) target.push(item);
}
function flattenChildren(root: TreeNode): TreeNode[] {
  const nodes: TreeNode[] = [];
  const stack: TreeNode[] = [];
  for (let i = root.children.length - 1; i >= 0; i--) stack.push(root.children[i]!);
  while (stack.length) {
    const node = stack.pop()!;
    nodes.push(node);
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return nodes;
}
/** Every line of a node and what it holds, indented. */
export function linesOf(node: TreeNode, out: string[] = []): string[] {
  const stack: TreeNode[] = [node];
  while (stack.length) {
    const at = stack.pop()!;
    if (at.depth >= 0) out.push(indent(at) + at.line);
    for (let i = at.children.length - 1; i >= 0; i--) stack.push(at.children[i]!);
  }
  return out;
}
const sizes = new WeakMap<TreeNode, {bytes: number; lines: number}>();
/** The bytes (with indents and newlines) and lines of a node's whole subtree. */
export function sizeOf(node: TreeNode): {bytes: number; lines: number} {
  const cached = sizes.get(node);
  if (cached) return cached;
  const stack: {node: TreeNode; done: boolean}[] = [{node, done: false}];
  while (stack.length) {
    const frame = stack.pop()!;
    if (sizes.has(frame.node)) continue;
    if (frame.done) {
      let totalBytes = frame.node.depth >= 0 ? bytes(indent(frame.node) + frame.node.line) + 1 : 0;
      let totalLines = frame.node.depth >= 0 ? 1 : 0;
      for (const child of frame.node.children) {
        const inner = sizes.get(child)!;
        totalBytes += inner.bytes;
        totalLines += inner.lines;
      }
      sizes.set(frame.node, {bytes: totalBytes, lines: totalLines});
    } else {
      stack.push({node: frame.node, done: true});
      for (let i = frame.node.children.length - 1; i >= 0; i--) {
        const child = frame.node.children[i]!;
        if (!sizes.has(child)) stack.push({node: child, done: false});
      }
    }
  }
  return sizes.get(node)!;
}

// --- handles -----------------------------------------------------------------------------------------------------

/** The way back to a part: from the nearest ancestor with a ref (or the root), by role, name and position. */
export interface PartPath {ref?: string | undefined; steps: {role: string; name: string; index: number}[]}
export type Handle = {path: PartPath; kind: 'part'} | {path: PartPath; kind: 'rest'; start: number} | {path: PartPath; kind: 'line'; offset: number};

export function pathOf(node: TreeNode): PartPath {
  const steps: PartPath['steps'] = [];
  let at: TreeNode | undefined = node;
  while (at && at.depth >= 0 && !(at.ref && at !== node)) {
    if (at.ref && at === node && steps.length === 0) return {ref: at.ref, steps: []};
    const siblings = at.parent?.children ?? [];
    steps.unshift({role: at.role, name: at.name, index: siblings.filter(sibling => sibling.role === at!.role && sibling.name === at!.name).indexOf(at)});
    at = at.parent;
  }
  return {...at && at.depth >= 0 && at.ref ? {ref: at.ref} : {}, steps};
}
export function findByRef(root: TreeNode, ref: string): TreeNode | undefined {
  const stack: TreeNode[] = [];
  for (let i = root.children.length - 1; i >= 0; i--) stack.push(root.children[i]!);
  while (stack.length) {
    const child = stack.pop()!;
    if (child.ref === ref) return child;
    for (let i = child.children.length - 1; i >= 0; i--) stack.push(child.children[i]!);
  }
  return undefined;
}
export function resolvePath(root: TreeNode, path: PartPath): TreeNode | undefined {
  let at: TreeNode | undefined = path.ref ? findByRef(root, path.ref) : root;
  for (const step of path.steps) {
    at = at?.children.filter(child => child.role === step.role && child.name === step.name)[step.index];
    if (!at) return undefined;
  }
  return at;
}

// --- the outline (2.1) -------------------------------------------------------------------------------------------

const MIN_CHILD = 110, WHOLE_ENTRY = 480, LIST_SHARE = 8;
const ACTIONABLE = new Set(['link', 'button', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'menuitem', 'tab', 'option', 'switch', 'slider', 'spinbutton', 'listbox']);
const ROLE_WEIGHTS: Record<string, number> = {dialog: 10, alertdialog: 10, main: 6, form: 3, search: 2, banner: 0.8, complementary: 0.8, navigation: 0.6, contentinfo: 0.4};
const weights = new WeakMap<TreeNode, number>();
function weightOf(node: TreeNode): number {
  const cached = weights.get(node);
  if (cached !== undefined) return cached;
  const stack: {node: TreeNode; done: boolean}[] = [{node, done: false}];
  while (stack.length) {
    const frame = stack.pop()!;
    if (weights.has(frame.node)) continue;
    if (frame.done) {
      let weight = ROLE_WEIGHTS[frame.node.role] ?? 2;
      // A wrapper of main content or of a dialog weighs what it holds.
      if (!(frame.node.role in ROLE_WEIGHTS)) {
        for (const child of frame.node.children) {
          const childWeight = weights.get(child)!;
          if (child.role === 'main' || child.role === 'dialog' || child.role === 'alertdialog' || childWeight > 2) {
            weight = Math.max(weight, childWeight);
          }
        }
      }
      if (holdsFocus(frame.node)) weight *= 2;
      weights.set(frame.node, weight);
    } else {
      stack.push({node: frame.node, done: true});
      if (!(frame.node.role in ROLE_WEIGHTS)) {
        for (let i = frame.node.children.length - 1; i >= 0; i--) {
          const child = frame.node.children[i]!;
          if (!weights.has(child)) stack.push({node: child, done: false});
        }
      }
    }
  }
  return weights.get(node)!;
}
const focus = new WeakMap<TreeNode, boolean>();
function holdsFocus(node: TreeNode): boolean {
  const cached = focus.get(node);
  if (cached !== undefined) return cached;
  const stack: {node: TreeNode; done: boolean}[] = [{node, done: false}];
  while (stack.length) {
    const frame = stack.pop()!;
    if (focus.has(frame.node)) continue;
    if (frame.node.line.includes('[focused]')) {
      focus.set(frame.node, true);
      continue;
    }
    if (frame.done) {
      let held = false;
      for (const child of frame.node.children) {
        if (focus.get(child)) {
          held = true;
          break;
        }
      }
      focus.set(frame.node, held);
    } else {
      stack.push({node: frame.node, done: true});
      for (let i = frame.node.children.length - 1; i >= 0; i--) {
        const child = frame.node.children[i]!;
        if (!focus.has(child)) stack.push({node: child, done: false});
      }
    }
  }
  return focus.get(node)!;
}
function isList(node: TreeNode) {
  if (node.children.length < 6) return false;
  const counts = new Map<string, number>();
  let maxCount = 0;
  for (const child of node.children) {
    const count = (counts.get(child.role) ?? 0) + 1;
    counts.set(child.role, count);
    if (count > maxCount) maxCount = count;
  }
  return maxCount >= 0.7 * node.children.length;
}
function firstName(node: TreeNode): string {
  const stack: TreeNode[] = [];
  for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  while (stack.length) {
    const child = stack.pop()!;
    if (child.name) return child.name;
    for (let i = child.children.length - 1; i >= 0; i--) stack.push(child.children[i]!);
  }
  return '';
}
function roleCounts(node: TreeNode): string {
  const counts = new Map<string, number>();
  const stack: TreeNode[] = [];
  for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  while (stack.length) {
    const child = stack.pop()!;
    if (ACTIONABLE.has(child.role)) counts.set(child.role, (counts.get(child.role) ?? 0) + 1);
    for (let i = child.children.length - 1; i >= 0; i--) stack.push(child.children[i]!);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([role, count]) => `${count} ${role}${count === 1 ? '' : 's'}`).join(', ');
}

/** Hands out `x<n>` handles; the caller keeps them. */
export type Mint = (handle: Handle) => string;

type OutlineTask =
  | {kind: 'render'; node: TreeNode; room: number; out: string[]}
  | {kind: 'share'; parent: TreeNode; children: TreeNode[]; room: number; start: number; out: string[]}
  | {kind: 'shareLoop'; rest: TreeNode[]; grants: number[]; index: number; carry: number; out: string[]}
  | {kind: 'shareAfter'; rest: TreeNode[]; grants: number[]; index: number; allowed: number; childOut: string[]; out: string[]}
  | {kind: 'list'; parent: TreeNode; children: TreeNode[]; index: number; left: number; out: string[]}
  | {kind: 'listAfter'; parent: TreeNode; children: TreeNode[]; index: number; left: number; remaining: number; restLine: string; childOut: string[]; out: string[]};

const lineBytes = (lines: readonly string[]) => {
  let total = 0;
  for (const line of lines) total += bytes(line) + 1;
  return total;
};

/** Runs outline rendering iteratively so arbitrarily deep trees never overflow the JS call stack. */
function runOutline(initial: OutlineTask, mint: Mint) {
  const stack: OutlineTask[] = [initial];
  while (stack.length) {
    const task = stack.pop()!;
    if (task.kind === 'render') {
      const {node, room, out} = task;
      const {bytes: whole, lines} = sizeOf(node), pad = indent(node);
      if (whole <= room) {
        linesOf(node, out);
        continue;
      }
      const own = bytes(pad + node.line) + 1;
      if (!node.children.length) {
        // A leaf too long for its share: cut, with a handle that reads on from where it stopped.
        const keep = Math.max(40, room - bytes(pad) - 40), start = Buffer.from(node.line).subarray(0, keep).toString('utf8').replace(/\uFFFD$/, '');
        out.push(`${pad}${start}… +${bytes(node.line) - bytes(start)} bytes [expand=${mint({path: pathOf(node), kind: 'line', offset: bytes(start)})}]`);
        continue;
      }
      if (room - own < MIN_CHILD) {
        const named = node.name ? '' : firstName(node), counted = roleCounts(node);
        out.push(`${pad}${node.line} … ${named ? `${JSON.stringify(named)} ` : ''}${lines - 1} lines${counted ? ` (${counted})` : ''} [expand=${node.ref ?? mint({path: pathOf(node), kind: 'part'})}]`);
        continue;
      }
      out.push(pad + node.line);
      stack.push({kind: 'share', parent: node, children: node.children, room: room - own, start: 0, out});
      continue;
    }
    if (task.kind === 'share') {
      const {parent, children, room, start, out} = task;
      const rest = children.slice(start);
      let restBytes = 0;
      for (const child of rest) restBytes += sizeOf(child).bytes;
      if (restBytes <= room) {
        for (const child of rest) linesOf(child, out);
        continue;
      }
      if (isList(parent) || room < MIN_CHILD * rest.length) {
        stack.push({kind: 'list', parent, children, index: start, left: room, out});
        continue;
      }
      // Each child gets 110 bytes plus a weighted share of the rest; a small want is met in full, and what a child leaves over
      // goes to the next.
      const wants = rest.map(child => Math.max(0, sizeOf(child).bytes - MIN_CHILD)), grants = rest.map(() => 0);
      let extra = room - MIN_CHILD * rest.length, open = rest.map((_, index) => index);
      while (extra > 1 && open.length) {
        const total = open.reduce((sum, index) => sum + weightOf(rest[index]!), 0), met: number[] = [];
        let given = 0;
        for (const index of open) {
          const share = extra * weightOf(rest[index]!) / total;
          if (wants[index]! - grants[index]! <= share) met.push(index);
        }
        if (!met.length) {
          for (const index of open) grants[index]! += extra * weightOf(rest[index]!) / total;
          break;
        }
        for (const index of met) {
          given += wants[index]! - grants[index]!;
          grants[index] = wants[index]!;
        }
        extra -= given;
        open = open.filter(index => !met.includes(index));
      }
      stack.push({kind: 'shareLoop', rest, grants, index: 0, carry: 0, out});
      continue;
    }
    if (task.kind === 'shareLoop') {
      const {rest, grants, index, carry, out} = task;
      if (index >= rest.length) continue;
      const allowed = Math.floor(MIN_CHILD + grants[index]! + carry), childOut: string[] = [];
      stack.push({kind: 'shareAfter', rest, grants, index, allowed, childOut, out});
      stack.push({kind: 'render', node: rest[index]!, room: allowed, out: childOut});
      continue;
    }
    if (task.kind === 'shareAfter') {
      const {rest, grants, index, allowed, childOut, out} = task;
      appendAll(out, childOut);
      const nextCarry = Math.max(0, allowed - lineBytes(childOut));
      stack.push({kind: 'shareLoop', rest, grants, index: index + 1, carry: nextCarry, out});
      continue;
    }
    if (task.kind === 'list') {
      const {parent, children, out} = task;
      let {index, left} = task;
      while (index < children.length) {
        const child = children[index]!, remaining = children.length - index, share = remaining < LIST_SHARE ? left : left / LIST_SHARE;
        const whole = sizeOf(child).bytes, restLine = moreLine(parent, children, index, () => 'x0');
        if (whole <= share) {
          const lines = linesOf(child), used = lineBytes(lines);
          if (used > left - (remaining > 1 ? bytes(restLine) + 1 : 0)) {
            out.push(moreLine(parent, children, index, mint));
            break;
          }
          appendAll(out, lines);
          left -= used;
          index++;
          continue;
        }
        if (whole > WHOLE_ENTRY && share >= MIN_CHILD) {
          const childOut: string[] = [];
          stack.push({kind: 'listAfter', parent, children, index, left, remaining, restLine, childOut, out});
          stack.push({kind: 'render', node: child, room: share, out: childOut});
          break;
        }
        out.push(moreLine(parent, children, index, mint));
        break;
      }
      continue;
    }
    const {parent, children, index, left, remaining, restLine, childOut, out} = task;
    const used = lineBytes(childOut);
    if (used > left - (remaining > 1 ? bytes(restLine) + 1 : 0)) {
      out.push(moreLine(parent, children, index, mint));
      continue;
    }
    appendAll(out, childOut);
    stack.push({kind: 'list', parent, children, index: index + 1, left: left - used, out});
  }
}

/** The outline of a node's children within `room` bytes (2.1). */
export function outline(node: TreeNode, room: number, mint: Mint): string[] {
  const out: string[] = [];
  if (node.depth >= 0) runOutline({kind: 'render', node, room, out}, mint);
  else runOutline({kind: 'share', parent: node, children: node.children, room, start: 0, out}, mint);
  return out;
}

function moreLine(parent: TreeNode, children: TreeNode[], index: number, mint: Mint) {
  const rest = children.slice(index), roles = new Set(rest.map(child => child.role)), role = roles.size === 1 ? rest[0]!.role : '';
  const label = role ? `${role}${rest.length === 1 ? '' : 's'}` : 'items';
  return `${'  '.repeat(parent.depth + 1)}- … ${rest.length} more ${label} [expand=${mint({path: pathOf(parent), kind: 'rest', start: index})}]`;
}

/** Opening a handle or a ref over a fresh tree (2.2): its ancestors cut to 160 bytes, then the part within `room`. */
export function openPart(root: TreeNode, target: {ref: string} | Handle, room: number, mint: Mint): {lines: string[]; partLines: number} | undefined {
  const node = 'ref' in target && !('kind' in target) ? findByRef(root, target.ref) : resolvePath(root, (target as Handle).path);
  if (!node || node === root && !('kind' in target)) return undefined;
  const ancestors: string[] = [];
  for (let at = node.parent; at && at.depth >= 0; at = at.parent) {
    const line = indent(at) + at.line;
    ancestors.unshift(bytes(line) > 160 ? `${Buffer.from(line).subarray(0, 157).toString('utf8').replace(/\uFFFD$/, '')}…` : line);
  }
  const left = room - ancestors.reduce((sum, line) => sum + bytes(line) + 1, 0);
  if ('kind' in target && target.kind === 'rest') {
    const out = [...ancestors, indent(node) + node.line];
    runOutline({kind: 'list', parent: node, children: node.children, index: target.start, left: left - bytes(indent(node) + node.line) - 1, out}, mint);
    return {lines: out, partLines: node.children.slice(target.start).reduce((sum, child) => sum + sizeOf(child).lines, 0)};
  }
  if ('kind' in target && target.kind === 'line') {
    const text = Buffer.from(node.line), piece = text.subarray(target.offset, target.offset + Math.max(200, left - 60)).toString('utf8').replace(/\uFFFD$/, '');
    const next = target.offset + bytes(piece), more = next < text.length ? `… +${text.length - next} bytes [expand=${mint({path: target.path, kind: 'line', offset: next})}]` : '';
    return {lines: [...ancestors, `${indent(node)}…${piece}${more}`], partLines: 1};
  }
  const out = ancestors.slice();
  runOutline({kind: 'render', node, room: left, out}, mint);
  return {lines: out, partLines: sizeOf(node).lines};
}

// --- search (2.3) ------------------------------------------------------------------------------------------------

/** The lines that match, each with its ancestors and `context` lines either side, a gap marked `…`, within `room`. */
export function search(root: TreeNode, find: string | RegExp, context: number, room: number): {lines: string[]; matches: number; shown: number} {
  const nodes = flattenChildren(root);
  const matched = typeof find === 'string' ? nodes.map(node => node.line.toLowerCase().includes(find.toLowerCase())) : testAll(find, nodes.map(node => node.line));
  const hits = nodes.flatMap((node, index) => matched[index] ? [index] : []);
  const kept = new Set<number>(), out: string[] = [];
  let used = 0, shown = 0;
  const indexOf = new Map(nodes.map((node, index) => [node, index]));
  for (const hit of hits) {
    const wanted = new Set<number>();
    for (let at = nodes[hit]!.parent; at && at.depth >= 0; at = at.parent) wanted.add(indexOf.get(at)!);
    for (let index = Math.max(0, hit - context); index <= Math.min(nodes.length - 1, hit + context); index++) wanted.add(index);
    const added = [...wanted].filter(index => !kept.has(index));
    const cost = added.reduce((sum, index) => sum + bytes(indent(nodes[index]!) + nodes[index]!.line) + 3, 0);
    if (used + cost > room) continue;
    used += cost;
    shown++;
    for (const index of added) kept.add(index);
  }
  let last = -1;
  for (const index of [...kept].sort((a, b) => a - b)) {
    if (last >= 0 && index > last + 1) out.push('…');
    out.push(indent(nodes[index]!) + nodes[index]!.line);
    last = index;
  }
  return {lines: out, matches: hits.length, shown};
}

// --- the diff (2.4) ----------------------------------------------------------------------------------------------

const MAX_EDITS = 300, MAX_CELLS = 4_000_000;
/** The line edits from `before` to `after` (the common start and end kept, the rest by longest common subsequence), or
 * undefined past `limit` edits. `index` is the line's index in `after` for `+` and `=`, in `before` for `-`. */
export function lineEdits(before: string[], after: string[], limit = MAX_EDITS): {kind: '+' | '-' | '='; index: number}[] | undefined {
  let head = 0, tail = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const old = before.slice(head, before.length - tail), now = after.slice(head, after.length - tail);
  if (Math.abs(old.length - now.length) > limit || old.length * now.length > MAX_CELLS) return undefined;
  // lcs[i][j]: the common length of old[i..] and now[j..].
  const width = now.length + 1, lcs = new Uint32Array((old.length + 1) * width);
  for (let i = old.length - 1; i >= 0; i--) for (let j = now.length - 1; j >= 0; j--)
    lcs[i * width + j] = old[i] === now[j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
  if (old.length + now.length - 2 * lcs[0]! > limit) return undefined;
  const edits: {kind: '+' | '-' | '='; index: number}[] = [];
  for (let index = 0; index < head; index++) edits.push({kind: '=', index});
  let i = 0, j = 0;
  while (i < old.length || j < now.length) {
    if (i < old.length && j < now.length && old[i] === now[j]) edits.push({kind: '=', index: head + j++}), i++;
    // What went comes before what came.
    else if (i < old.length && (j >= now.length || lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!)) edits.push({kind: '-', index: head + i++});
    else edits.push({kind: '+', index: head + j++});
  }
  for (let index = after.length - tail; index < after.length; index++) edits.push({kind: '=', index});
  return edits;
}

/** The diff text: each changed line marked `+ ` or `- `, under its unchanged ancestors; undefined when too much changed. */
export function diffTrees(before: TreeNode, after: TreeNode, room: number): {text: string; added: number; removed: number} | undefined {
  const old = flattenChildren(before), now = flattenChildren(after), lineOf = (node: TreeNode) => indent(node) + node.line;
  const edits = lineEdits(old.map(lineOf), now.map(lineOf));
  if (!edits) return undefined;
  const out: string[] = [];
  let added = 0, removed = 0, chain: string[] = [];
  for (const edit of edits) {
    if (edit.kind === '=') continue;
    const node = edit.kind === '+' ? now[edit.index]! : old[edit.index]!;
    // Its unchanged ancestors, less those the line before already printed.
    const ancestors: string[] = [];
    for (let at = node.parent; at && at.depth >= 0; at = at.parent) ancestors.unshift(lineOf(at));
    let same = 0;
    while (same < ancestors.length && ancestors[same] === chain[same]) same++;
    for (const line of ancestors.slice(same)) out.push(`  ${line}`);
    chain = [...ancestors, lineOf(node)];
    out.push(`${edit.kind} ${lineOf(node)}`);
    if (edit.kind === '+') added++;
    else removed++;
  }
  const text = out.join('\n');
  return bytes(text) > Math.min(room, 16_000) ? undefined : {text, added, removed};
}
