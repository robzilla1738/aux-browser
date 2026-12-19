import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync, writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {findRipgrep, fdTool, rgTool} from '../src/tools/search.ts';
import {directLauncher} from '../src/tools/shell.ts';

const rg = findRipgrep('/unused');
const text = result => result.content[0].text;
function fixture(t) {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-search-complete-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const cwd = path.join(home, 'project'), taskDir = path.join(home, 'task');
  mkdirSync(cwd);
  return {cwd, taskDir, memoryDir: home, shell: {cwd}, rg: () => rg};
}

function continuation(result) {
  const matched = /full output is in (tmp\/[^;]+);/.exec(text(result));
  assert.ok(matched, text(result).slice(-300));
  return matched[1];
}

test('rg uses the requested preview limit, counts the whole search, and saves the rest', {skip: !rg}, async t => {
  const context = fixture(t);
  writeFileSync(path.join(context.cwd, 'matches.txt'), 'needle\n'.repeat(1505));
  const result = await rgTool(context)('search', {path: 'matches.txt', pattern: 'needle', limit: 1500});
  assert.equal(result.details.lines, 1505);
  assert.match(text(result), /^1500:needle$/m);
  assert.doesNotMatch(text(result), /^1501:needle$/m);
  assert.match(text(result), /Showing 1500 of 1505 matching lines/);
  const full = readFileSync(path.join(context.taskDir, continuation(result)), 'utf8');
  assert.match(full, /^1505:needle$/m);
});

test('rg counts matching lines separately from numeric file headings and context', {skip: !rg}, async t => {
  const context = fixture(t);
  writeFileSync(path.join(context.cwd, '8:file.txt'), 'nearby\nneedle\nmore\n');
  writeFileSync(path.join(context.cwd, 'other.txt'), 'needle\nzero\n');
  const result = await rgTool(context)('search', {pattern: 'needle', context: 1});
  assert.equal(result.details.lines, 2);
  assert.match(text(result), /8:file.txt\n1-nearby\n2:needle\n3-more/);
  assert.match(text(result), /other.txt\n1:needle\n2-zero/);
});

test('rg streams a file-sized matching line and retains the next match', {skip: !rg}, async t => {
  const context = fixture(t), input = path.join(context.cwd, 'wide.txt');
  const fd = openSync(input, 'w');
  try {
    writeSync(fd, 'needle ');
    const block = Buffer.alloc(1024 * 1024, 'x');
    for (let at = 0; at < 65; at++) writeSync(fd, block);
    writeSync(fd, ' end-of-long-line\nneedle last\n');
  } finally {
    closeSync(fd);
  }
  const result = await rgTool(context)('search', {path: 'wide.txt', pattern: 'needle'});
  assert.equal(result.details.lines, 2);
  assert.match(text(result), /^2:needle last$/m);
  const full = path.join(context.taskDir, continuation(result));
  assert.ok(statSync(full).size > 64 * 1024 * 1024);
  const tail = Buffer.alloc(64), read = openSync(full, 'r');
  try { readSync(read, tail, 0, tail.length, statSync(full).size - tail.length); }
  finally { closeSync(read); }
  assert.match(tail.toString(), /end-of-long-line\n2:needle last\n$/);
});

test('fd discovers empty directories, respecting ignore precedence, depth and hidden paths', {skip: !rg}, async t => {
  const context = fixture(t), {cwd} = context;
  execFileSync('/usr/bin/git', ['init', '-q'], {cwd});
  for (const folder of ['empty', 'git-ignored', 'dot-ignored', 'rg-ignored', 'info-ignored', 'visible-again', '.hidden', 'parent/deep/leaf', 'parent/filtered']) {
    mkdirSync(path.join(cwd, folder), {recursive: true});
  }
  writeFileSync(path.join(cwd, '.gitignore'), 'git-ignored/\nvisible-again/\n');
  writeFileSync(path.join(cwd, '.git/info/exclude'), 'info-ignored/\n');
  writeFileSync(path.join(cwd, '.ignore'), 'dot-ignored/\n!visible-again/\n!rg-ignored/\n');
  writeFileSync(path.join(cwd, '.rgignore'), 'rg-ignored/\n');
  writeFileSync(path.join(cwd, 'parent/.ignore'), 'filtered/\n');
  const find = fdTool(context);
  assert.deepEqual(text(await find('search', {type: 'directory'})).split('\n'),
    ['empty/', 'parent/', 'parent/deep/', 'parent/deep/leaf/', 'visible-again/']);
  assert.equal(text(await find('search', {path: 'parent', type: 'directory', max_depth: 1})), 'parent/deep/');
  assert.equal(text(await find('search', {pattern: '.hidden', glob: true, type: 'directory', hidden: true})), '.hidden/');
});

test('fd keeps files on the one-ripgrep path and makes clipped names recoverable', {skip: !rg}, async t => {
  const context = fixture(t), calls = [];
  context.prepare = command => {
    calls.push(command);
    return {...command, env: process.env};
  };
  writeFileSync(path.join(context.cwd, 'first'), '');
  writeFileSync(path.join(context.cwd, 'last\nwith newline'), '');
  const result = await fdTool({...context, launch: directLauncher})('search', {type: 'file', limit: 1});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, rg);
  assert.ok(calls[0].args.includes('--files'));
  assert.equal(result.details.count, 2);
  const full = readFileSync(path.join(context.taskDir, continuation(result)), 'utf8');
  assert.equal(full, 'first\n"last\\nwith newline"');
});
