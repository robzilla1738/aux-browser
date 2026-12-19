import assert from 'node:assert/strict';
import {test} from 'node:test';
import {codeHighlighter, codeTokens} from './code-highlighter.ts';

type Result = NonNullable<ReturnType<typeof codeHighlighter.highlight>>;
const color = (code: string, isIncomplete: boolean) => new Promise<Result>(resolve => {
  const result = codeHighlighter.highlight({code, isIncomplete, language: 'python', themes: codeHighlighter.getThemes()}, resolve);
  if (result) resolve(result);
});

test('a growing code fence reuses complete lines and keeps multiline grammar, offsets and both theme colors', async () => {
  const first = 'heading = """begin\nfirst';
  const next = first + ' line\nsecond';
  const final = next + ' line"""\nprint(heading)';
  const one = await color(first, true);
  const two = await color(next, true);
  const done = await color(final, false);
  assert.equal(two.tokens[0], one.tokens[0]);
  assert.equal(done.tokens[1], two.tokens[1]);
  assert.deepEqual(done.tokens, codeTokens(final, 'python')?.tokens);
  assert.equal(await color(final, false), done);
  const edited = final.replace('first line', 'different');
  assert.deepEqual((await color(edited, true)).tokens, codeTokens(edited, 'python')?.tokens);
});

test('code past the colouring cap is plain, in a reply\'s block and in a diff or file, at once and with no grammar loaded', async () => {
  const many = 'x = 1\n'.repeat(3_000), long = `s = "${'a'.repeat(150_001)}"`;
  for (const code of [many, long]) {
    const plain = codeHighlighter.highlight({code, isIncomplete: false, language: 'python', themes: codeHighlighter.getThemes()});
    assert.deepEqual([plain?.tokens.length, plain?.tokens[0]?.[0]?.color, codeTokens(code, 'python')], [code.split('\n').length, 'inherit', undefined]);
  }
  assert.ok((await color('x = 1\n'.repeat(2_999), false)).tokens[0]!.length > 1, 'just under the cap is coloured');
});
