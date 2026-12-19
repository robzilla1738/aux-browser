import assert from 'node:assert/strict';
import {test} from 'node:test';
import {collectReferencedDefinitions, PatchmarkStream, splitPatchmarkBlocks} from './patchmark-stream.ts';
import {classifyBlockIsland, MARKDOWN_HTML_CACHE_MAX, MarkdownHtmlCache, renderMathHtml, renderStaticBlockHtml} from './markdown-islands.ts';
import {handleMarkdownWorkerRequest} from './markdown.worker.ts';
import {isSuperseded, SUPERSEDED} from './markdown-worker-client.ts';
import {AUX_MERMAID_THEME_VARS, clearMermaidCache, renderMermaidSvg} from './markdown-mermaid.ts';

test('PatchmarkStream preserves settled block references across streaming frames and extracts footnotes without disabling block memoization', () => {
  const stream = new PatchmarkStream();

  const frame1 = stream.project('First paragraph.\n\nSecond paragraph with ref[^1].\n\nThird', true);
  assert.equal(frame1.blocks.length, 3);
  assert.equal(frame1.blocks[0]!.settled, true);
  assert.equal(frame1.blocks[1]!.settled, true);
  assert.equal(frame1.blocks[2]!.settled, false);

  const frame2 = stream.project('First paragraph.\n\nSecond paragraph with ref[^1].\n\nThird paragraph completed.\n\n[^1]: Footnote explanation text.', false);
  assert.equal(frame2.blocks[0], frame1.blocks[0], 'settled block 0 keeps identical object reference');
  assert.equal(frame2.blocks[1], frame1.blocks[1], 'settled block 1 keeps identical object reference');
  assert.equal(frame2.footnotes.length, 1);
  assert.equal(frame2.footnotes[0]!.id, '1');
  assert.equal(frame2.footnotes[0]!.body, 'Footnote explanation text.');
  assert.equal(frame2.blocks.length, 3, 'footnote definition does not collapse blocks into one un-memoized document');
});

test('PatchmarkStream heals unclosed code fences, mermaid blocks, and display math during streaming', () => {
  const {blocks: chunks} = splitPatchmarkBlocks('Intro\n\n```mermaid\ngraph TD\nA --> B', true);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[1]!.kind, 'mermaid');
  assert.equal(chunks[1]!.settled, false);
  assert.equal(chunks[1]!.code?.trim(), 'graph TD\nA --> B');

  // Unclosed $$ during streaming is held as unsettled prose to avoid red KaTeX parse flashes, then promoted to math once closed or finished.
  const {blocks: streamingMath} = splitPatchmarkBlocks('Formula:\n\n$$\n\\int_0^1 x^2 dx', true);
  assert.equal(streamingMath.length, 2);
  assert.equal(streamingMath[1]!.settled, false);

  const {blocks: settledMath} = splitPatchmarkBlocks('Formula:\n\n$$\n\\int_0^1 x^2 dx', false);
  assert.equal(settledMath.length, 2);
  assert.equal(settledMath[1]!.kind, 'math');
  assert.equal(settledMath[1]!.settled, true);
});

test('markdown-islands routes static prose to HTML, renders KaTeX safely with trust:false, and enforces 200-entry LRU cache', () => {
  const {blocks} = splitPatchmarkBlocks(
    '# Heading\n\nPlain **bold** prose with $E = mc^2$.\n\n$$\n\\frac{a}{b}\n$$\n\nSee [docs](https://example.com).',
    false,
  );
  assert.equal(classifyBlockIsland(blocks[0]!, false), 'static-html');
  assert.equal(classifyBlockIsland(blocks[1]!, false), 'static-html');
  assert.equal(classifyBlockIsland(blocks[1]!, true), 'react', 'streaming tail stays in React');
  assert.equal(classifyBlockIsland(blocks[2]!, false), 'math');
  assert.equal(classifyBlockIsland(blocks[3]!, false), 'react', 'links stay in interactive React island');

  const proseHtml = renderStaticBlockHtml(blocks[1]!);
  assert.match(proseHtml, /<strong[^>]*>bold<\/strong>/);
  assert.match(proseHtml, /class="katex"/, 'inline KaTeX math renders to HTML');

  // Verify raw HTML tags are escaped if ever rendered through renderStaticBlockHtml
  const escapedHtml = renderStaticBlockHtml({...blocks[1]!, raw: 'Safe <script>alert(1)</script> text'});
  assert.ok(!escapedHtml.includes('<script>'), 'raw script tags are escaped');
  assert.match(escapedHtml, /&lt;script&gt;/);

  const mathHtml = renderStaticBlockHtml(blocks[2]!);
  assert.match(mathHtml, /chat-math-block/);
  assert.match(mathHtml, /class="katex-display"/);

  // KaTeX trust: false refuses to render \href{javascript:...} as an anchor link
  const unsafeMath = renderMathHtml('\\href{javascript:alert(1)}{click}', false);
  assert.ok(!/<a\b/i.test(unsafeMath), 'trust:false blocks javascript: href anchor rendering in KaTeX');

  // 200-entry LRU cache
  assert.equal(MARKDOWN_HTML_CACHE_MAX, 200);
  const cache = new MarkdownHtmlCache(3);
  cache.set('k1', 'v1');
  cache.set('k2', 'v2');
  cache.set('k3', 'v3');
  assert.equal(cache.get('k1'), 'v1', 'touching k1 promotes it');
  cache.set('k4', 'v4');
  assert.equal(cache.get('k2'), undefined, 'least recently used k2 was evicted');
  assert.equal(cache.get('k1'), 'v1');
  assert.equal(cache.size, 3);
});

test('markdown worker lifts the 3,000-line Shiki cliff and highlights 3,500-line blocks off-thread', async () => {
  const bigCode = Array.from({length: 3_500}, (_, i) => `export const value_${i}: number = ${i};`).join('\n');
  const response = await handleMarkdownWorkerRequest({
    kind: 'highlight',
    id: 1,
    code: bigCode,
    language: 'ts',
    isIncomplete: false,
  });
  assert.ok(response && response.kind === 'highlight');
  assert.equal(response.result.tokens.length, 3_500);
  const firstColored = response.result.tokens[0]!.some(tok => tok.light || tok.dark);
  assert.equal(firstColored, true, '3,500-line TypeScript block is syntax-highlighted off-thread');
});

test('markdown worker project op produces settled static HTML islands incrementally and SUPERSEDED sentinel is pre-allocated', async () => {
  assert.equal(isSuperseded(SUPERSEDED), true);
  assert.equal(isSuperseded(new Error('other')), false);

  const res = await handleMarkdownWorkerRequest({
    kind: 'project',
    id: 2,
    streamId: 'doc-1',
    text: 'Hello **world**\n\n$$\nx^2 + y^2 = z^2\n$$',
    isStreaming: false,
  });
  assert.ok(res && res.kind === 'project');
  assert.equal(res.projection.blocks.length, 2);
  const block0Id = res.projection.blocks[0]!.id;
  const block1Id = res.projection.blocks[1]!.id;
  assert.match(res.htmlByBlockId[block0Id] ?? '', /<strong[^>]*>world<\/strong>/);
  assert.match(res.htmlByBlockId[block1Id] ?? '', /katex-display/);

  const released = await handleMarkdownWorkerRequest({kind: 'release', id: 3, streamId: 'doc-1'});
  assert.equal(released, undefined);
});

test('renderMermaidSvg renders valid SVG via pele/lazy mapped to Aux theme tokens and isolates cached idPrefix per instance', async () => {
  assert.equal(AUX_MERMAID_THEME_VARS['--pele-font'], 'var(--aux-font)');
  assert.equal(AUX_MERMAID_THEME_VARS['--pele-accent'], 'var(--aux-brand)');
  clearMermaidCache();

  const source = 'graph TD\n  A[Start] --> B[Verify]\n  B --> C[Ship]';
  const first = await renderMermaidSvg(source, 'aux-mmd-one-');
  const second = await renderMermaidSvg(source, 'aux-mmd-two-');
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (first.ok && second.ok) {
    assert.match(first.svg, /<svg[\s>]/);
    assert.match(first.svg, /Start/);
    assert.match(first.svg, /Ship/);
    assert.ok(first.svg.includes('aux-mmd-one-'), 'first copy uses its own idPrefix');
    assert.ok(!first.svg.includes('aux-mmd-two-'));
    assert.ok(second.svg.includes('aux-mmd-two-'), 'cached second copy rewrites idPrefix cleanly');
    assert.ok(!second.svg.includes('aux-mmd-one-'), 'cached second copy never reuses copy 1 defs IDs');
  }
});

test('PatchmarkStream routes GFM nested fences, task lists, rich blockquotes to React and preserves cross-block reference links', () => {
  const md = [
    'See [Aux docs][aux-ref] and shortcut [Home].',
    '',
    'Plain unrelated paragraph.',
    '',
    '- [x] Completed task',
    '- [ ] Pending task',
    '',
    'Transition paragraph.',
    '',
    '- Item with nested fence:',
    '  ```ts',
    '  export const ok = true;',
    '  ```',
    '',
    '> ### Quoted Heading',
    '> - Quoted item',
    '> > Nested quote',
    '',
    '[aux-ref]: https://aux.dev "Aux"',
    '[Home]: https://example.com',
  ].join('\n');

  const proj = splitPatchmarkBlocks(md, false);
  assert.equal(proj.blocks.length, 6, 'reference definitions are extracted out-of-band');
  assert.equal(Object.keys(proj.referenceDefinitions).length, 2);

  // Block 0 references [aux-ref] and [Home]
  const block0Defs = collectReferencedDefinitions(proj.blocks[0]!.raw, proj.referenceDefinitions);
  assert.ok(block0Defs?.includes('https://aux.dev'));
  assert.ok(block0Defs?.includes('https://example.com'));

  // Block 1 (plain paragraph) gets no reference defs and stays a fast static-html island
  assert.equal(collectReferencedDefinitions(proj.blocks[1]!.raw, proj.referenceDefinitions), undefined);
  assert.equal(classifyBlockIsland(proj.blocks[1]!, false), 'static-html');

  // Block 2 (task list), Block 4 (list with nested fence), Block 5 (rich blockquote) all route to React
  assert.equal(proj.blocks[2]!.interactive, true, 'task list routes to React');
  assert.equal(classifyBlockIsland(proj.blocks[2]!, false), 'react');
  assert.equal(proj.blocks[4]!.interactive, true, 'list with nested fenced code routes to React');
  assert.equal(classifyBlockIsland(proj.blocks[4]!, false), 'react');
  assert.equal(proj.blocks[5]!.interactive, true, 'rich blockquote routes to React');
  assert.equal(classifyBlockIsland(proj.blocks[5]!, false), 'react');
});

test('WorkerCodeBlock preserves syntax highlighting when code ends with a trailing newline', async () => {
  // Trailing newline code must normalize consistently between highlight input and displayed lines.
  const codeWithTrailingNewline = 'export const answer = 42;\n';
  const displayCode = codeWithTrailingNewline.replace(/\n$/, '');
  const res = await handleMarkdownWorkerRequest({
    kind: 'highlight',
    id: 99,
    code: displayCode,
    language: 'ts',
    isIncomplete: false,
  });
  assert.ok(res && res.kind === 'highlight');
  assert.equal(res.result.tokens.length, displayCode.split('\n').length);
  assert.equal(res.result.tokens[0]!.some(tok => Boolean(tok.light && tok.dark)), true);
});

test('render reuse is bounded by source and output weight, independently of count', () => {
  const cache = new MarkdownHtmlCache<string>(200, 32);
  cache.set('key', 'value');
  cache.set('new', 'value');
  assert.equal(cache.bytes, 32);
  cache.set('new', 'longer');
  assert.equal(cache.get('key'), undefined);
  assert.equal(cache.bytes, 18);
  cache.set('huge', 'x'.repeat(100_000));
  assert.equal(cache.size, 1, 'one-use oversized content leaves reusable entries intact');
  assert.equal(cache.get('new'), 'longer');
  cache.clear();
  assert.equal(cache.bytes, 0);
});

test('prices stay literal alongside math, including a compact price range', () => {
  const [block] = splitPatchmarkBlocks('The $42–$45 range and $x^2$').blocks;
  const html = renderStaticBlockHtml(block!);
  assert.match(html, /The \$42–\$45 range/);
  assert.equal(html.match(/class="katex"/g)?.length, 1);
});
