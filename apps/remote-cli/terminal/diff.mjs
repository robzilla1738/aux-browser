// Diffs as the terminal shows an edit: changed lines with three lines of context, numbered in a dim gutter, an added line
// on a faint accent wash and a removed one dimmed (green and red are kept for "needs you" and failure).
import {textWidth, wrapSpans} from './ansi.mjs';

/** The style of one line of a unified diff. */
export function diffLineStyle(line) {
  if (line.startsWith('+++') || line.startsWith('---')) return 'bold';
  if (line.startsWith('+')) return 'added';
  if (line.startsWith('-')) return 'removed dim';
  if (line.startsWith('@@')) return 'dim';
  return '';
}

/** The shortest edit from `before` to `after` by lines (Myers): each line kept (' '), added ('+') or removed ('-'). */
export function lineDiff(before, after) {
  const a = before === '' ? [] : String(before).split('\n'), b = after === '' ? [] : String(after).split('\n');
  const n = a.length, m = b.length, max = n + m, offset = max + 1;
  const v = new Int32Array(2 * max + 3), trace = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { found = true; break; }
    }
  }
  const ops = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const row = trace[d], k = x - y;
    const down = k === -d || (k !== d && row[offset + k - 1] < row[offset + k + 1]);
    const previousK = down ? k + 1 : k - 1, previousX = row[offset + previousK], previousY = previousX - previousK;
    while (x > previousX && y > previousY) ops.push({op: ' ', text: a[--x], old: x + 1, new: --y + 1});
    if (d === 0) break;
    if (down) ops.push({op: '+', text: b[--y], new: y + 1});
    else ops.push({op: '-', text: a[--x], old: x + 1});
  }
  return ops.reverse();
}

/** The changed lines with `context` kept lines around each; a gap between hunks is `{op: 'gap'}`. */
export function hunks(ops, context = 3) {
  const keep = new Set();
  ops.forEach((line, index) => {
    if (line.op === ' ') return;
    for (let at = Math.max(0, index - context); at <= Math.min(ops.length - 1, index + context); at++) keep.add(at);
  });
  const out = [];
  let last = -1;
  for (const index of [...keep].sort((x, y) => x - y)) {
    if (last >= 0 && index > last + 1) out.push({op: 'gap'});
    out.push(ops[index]);
    last = index;
  }
  return out;
}

export const counts = ops => ({added: ops.filter(line => line.op === '+').length, removed: ops.filter(line => line.op === '-').length});

/** Diff lines (from `lineDiff`/`hunks` or `parsePatch`) at `width`, each starting with `indent`. */
export function renderDiff(lines, width, theme, indent = '') {
  const numbers = lines.map(line => line.op === '-' ? line.old : line.new ?? line.old).filter(Number.isInteger);
  const gutter = numbers.length ? String(Math.max(...numbers)).length : 0;
  const room = Math.max(10, width - textWidth(indent) - gutter - 3);
  const out = [];
  for (const line of lines) {
    if (line.op === 'gap') { out.push(`${indent}${theme.paint(' '.repeat(gutter) + ' ⋯', 'dim')}`); continue; }
    const number = line.op === '-' ? line.old : line.new ?? line.old;
    const style = line.op === '+' ? 'added' : line.op === '-' ? 'removed dim' : '';
    const sign = line.op === ' ' ? ' ' : line.op === '-' ? '−' : '+';
    const lead = `${indent}${theme.paint(String(number ?? '').padStart(gutter), 'dim')} `;
    const pieces = wrapSpans([[String(line.text ?? '').replace(/\t/g, '  ') || ' ', style]], room, theme, {hard: true});
    pieces.forEach((piece, at) => {
      // The pad carries an added or removed line's wash to the edge; with no wash it would only be trailing spaces.
      const fill = style && theme.washes ? theme.paint(' '.repeat(Math.max(0, room - textWidth(piece))), style) : '';
      const row = `${at === 0 ? lead : `${indent}${' '.repeat(gutter + 1)}`}${theme.paint(at === 0 ? `${sign} ` : '  ', style)}${piece}${fill}`;
      out.push(theme.washes ? row : row.trimEnd());
    });
  }
  return out;
}

/**
 * Files and their lines from a patch: Aux's `apply_patch` envelope (`*** Update File: …`, `*** Add File: …`) or a unified
 * diff (`diff --git`, `+++ b/…`). Line numbers come from `@@ -a,b +c,d @@` where the patch has them.
 */
export function parsePatch(text) {
  const files = [];
  let file, oldNo = 0, newNo = 0;
  for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const envelope = /^\*\*\* (Update|Add|Delete) File: (.+)$/.exec(raw);
    const moved = /^\*\*\* Move to: (.+)$/.exec(raw);
    const git = /^\+\+\+ (?:b\/)?(.+)$/.exec(raw);
    if (envelope) { files.push(file = {path: envelope[2].trim(), kind: envelope[1].toLowerCase(), lines: []}); oldNo = newNo = 0; continue; }
    if (moved && file) { file.path = `${file.path} → ${moved[1].trim()}`; continue; }
    if (/^\*\*\* (Begin|End) Patch/.test(raw) || raw.startsWith('diff --git') || raw.startsWith('index ') || raw.startsWith('--- ')) continue;
    if (git) { files.push(file = {path: git[1].trim(), kind: 'update', lines: []}); continue; }
    if (!file) continue;
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (raw.startsWith('@@')) {
      if (file.lines.length) file.lines.push({op: 'gap'});
      if (header) { oldNo = Number(header[1]); newNo = Number(header[2]); }
      continue;
    }
    const known = oldNo > 0 || newNo > 0;
    if (raw.startsWith('+')) file.lines.push({op: '+', text: raw.slice(1), ...known ? {new: newNo++} : {}});
    else if (raw.startsWith('-')) file.lines.push({op: '-', text: raw.slice(1), ...known ? {old: oldNo++} : {}});
    else if (raw.startsWith(' ') || (raw === '' && file.lines.length)) file.lines.push({op: ' ', text: raw.slice(1), ...known ? {old: oldNo++, new: newNo++} : {}});
  }
  for (const each of files) while (each.lines.at(-1)?.op === ' ' && !each.lines.at(-1).text) each.lines.pop();
  return files;
}
