import assert from 'node:assert/strict';
import test from 'node:test';
import {inlineCodeKind, inlineCodeKinds} from './inline-code-kind.ts';

test('inline code that names a file is a path; code, globs, versions and commands are not', () => {
  for (const path of ['src/chat/view/Run.tsx', 'package.json', 'Run.tsx:12', 'a.ts:12:4', 'a.ts#L3-L9', './scripts', '~/.zshrc', 'Makefile', 'C:\\work\\a.txt']) assert.equal(inlineCodeKind(path), 'path', path);
  for (const other of ['pnpm test', 'useState()', 'a => b', '*.ts', '1.2.3', '...', 'const', 'x=1', '{a}']) assert.equal(inlineCodeKind(other), undefined, other);
  assert.equal(inlineCodeKind('https://getaux.co/docs'), 'url');
});

test('the rehype step marks inline code only, never a fence', () => {
  const inline = {type: 'element', tagName: 'code', children: [{type: 'text', value: 'src/a.ts'}]};
  const fenced = {type: 'element', tagName: 'code', children: [{type: 'text', value: 'src/a.ts'}]};
  const tree = {type: 'root', children: [{type: 'element', tagName: 'p', children: [inline]}, {type: 'element', tagName: 'pre', children: [fenced]}]};
  inlineCodeKinds()(tree);
  assert.deepEqual([inline, fenced].map(node => (node as {properties?: Record<string, unknown>}).properties?.dataInlineCodeKind), ['path', undefined]);
});
