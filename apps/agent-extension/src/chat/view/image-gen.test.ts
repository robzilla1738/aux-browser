// Tests for inline image generation loading & reveal card (ImageGenCard.tsx + image-gen.ts).
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {buildRows, type ToolStep} from '../rows.ts';
import {assistant, call, result, text, user} from '../testing.ts';
import {foldOf, turnsOf} from './turns.ts';
import {
  canDisplayImageCard,
  displayedImagePathsOfItems,
  imageGenMeta,
  imageLoadingLabel,
  inlineDownloadName,
  isInlineImagePath,
  showsImageCard,
  withoutInlineImages,
} from './image-gen.ts';
import type {FileActions} from './changed-files.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'matchMedia'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

const step = (overrides: Partial<ToolStep> = {}): ToolStep => ({
  kind: 'tool',
  id: 'img-1',
  name: 'generate_image',
  arguments: {prompt: 'A cheerful yellow smiley face'},
  state: 'running',
  result: undefined,
  interactions: [],
  ...overrides,
});

test('imageGenMeta extracts shape, count, edit mode, prompt, model name, and file or inline image refs', () => {
  const running = imageGenMeta(step({arguments: {prompt: '  Sunset skyline  ', shape: 'landscape', count: 3}}));
  assert.deepEqual(running, {
    shape: 'landscape',
    requestedCount: 3,
    placeholderCount: 3,
    isEdit: false,
    prompt: 'Sunset skyline',
    modelName: '',
    images: [],
  });

  const capped = imageGenMeta(step({arguments: {prompt: 'Variations', shape: 'portrait', count: 8, images: ['artifacts/base.png']}}));
  assert.equal(capped.shape, 'portrait');
  assert.equal(capped.requestedCount, 8);
  assert.equal(capped.placeholderCount, 4);
  assert.equal(capped.isEdit, true);
  assert.equal(imageLoadingLabel(capped), 'Editing 8 images');
  assert.equal(imageLoadingLabel({isEdit: true, requestedCount: 1}), 'Editing image');
  assert.equal(imageLoadingLabel({isEdit: false, requestedCount: 1}), 'Generating image');
  assert.equal(imageLoadingLabel({isEdit: false, requestedCount: 2}), 'Generating 2 images');

  const doneFile = step({
    state: 'done',
    result: {
      role: 'toolResult',
      toolCallId: 'img-1',
      toolName: 'generate_image',
      content: [{type: 'text', text: 'Saved 1 picture.'}],
      details: {images: [{path: 'artifacts/smiley.png', mimeType: 'image/png', bytes: 1200}], model: {name: 'GPT Image 2'}},
      isError: false,
      timestamp: 2,
    },
  });
  assert.deepEqual(imageGenMeta(doneFile).images, [{kind: 'file', path: 'artifacts/smiley.png', mimeType: 'image/png'}]);
  assert.equal(imageGenMeta(doneFile).modelName, 'GPT Image 2');
  assert.equal(showsImageCard(doneFile), true);
  assert.equal(canDisplayImageCard(doneFile, true), true);
  assert.equal(canDisplayImageCard(doneFile, false), false);

  const doneInline = step({
    state: 'done',
    result: {
      role: 'toolResult',
      toolCallId: 'img-1',
      toolName: 'generate_image',
      content: [{type: 'image', mimeType: 'image/png', data: 'iVBORw0='}],
      isError: false,
      timestamp: 2,
    },
  });
  assert.deepEqual(imageGenMeta(doneInline).images, [{kind: 'inline', src: 'data:image/png;base64,iVBORw0=', mimeType: 'image/png'}]);
  assert.equal(canDisplayImageCard(doneInline, false), true);

  assert.equal(showsImageCard(step({state: 'error'})), false);
  assert.equal(showsImageCard(step({state: 'waiting'})), false);
  assert.equal(showsImageCard(step({name: 'bash', state: 'running'})), false);
});

test('inline image path matching deduplicates generated images without hiding unrelated files', () => {
  assert.equal(isInlineImagePath('artifacts/cat.png', ['artifacts/cat.png']), true);
  assert.equal(isInlineImagePath('./artifacts/cat.png', ['artifacts/cat.png']), true);
  assert.equal(isInlineImagePath('artifacts\\Cat.PNG', ['artifacts/cat.png']), true);
  assert.equal(
    isInlineImagePath('/Users/alice/Library/Application Support/Aux/task/u/0/sessions/s1/artifacts/cat.png', ['artifacts/cat.png']),
    true,
  );
  assert.equal(
    isInlineImagePath('artifacts/cat.png', ['/Users/alice/task/u/0/sessions/s1/artifacts/cat.png']),
    true,
  );
  assert.equal(isInlineImagePath('other/cat.png', ['artifacts/cat.png']), false);
  assert.equal(isInlineImagePath('/tmp/a/cat.png', ['/tmp/b/cat.png']), false);
  assert.equal(isInlineImagePath('artifacts/dog.png', ['artifacts/cat.png']), false);

  assert.deepEqual(
    withoutInlineImages(
      [
        {type: 'created', path: 'artifacts/cat.png'},
        {type: 'created', path: 'artifacts/notes.md'},
        {type: 'created', path: 'artifacts/chart.png'},
      ],
      ['artifacts/cat.png'],
    ),
    [
      {type: 'created', path: 'artifacts/notes.md'},
      {type: 'created', path: 'artifacts/chart.png'},
    ],
  );

  assert.equal(inlineDownloadName('image/png'), 'image.png');
  assert.equal(inlineDownloadName('image/jpeg; charset=binary'), 'image.jpg');
  assert.equal(inlineDownloadName('image/webp'), 'image.webp');
  assert.equal(inlineDownloadName('image/gif'), 'image.gif');
  assert.equal(inlineDownloadName(undefined), 'image.png');

  const doneFile = step({
    state: 'done',
    result: {
      role: 'toolResult',
      toolCallId: 'img-1',
      toolName: 'generate_image',
      content: [{type: 'text', text: 'Saved.'}],
      details: {images: [{path: 'artifacts/a.png'}, {path: 'artifacts/b.png'}]},
      isError: false,
      timestamp: 2,
    },
  });
  assert.deepEqual(
    displayedImagePathsOfItems([{kind: 'steps', key: 's1', status: 'done', steps: [doneFile]}], true),
    ['artifacts/a.png', 'artifacts/b.png'],
  );
  assert.deepEqual(
    displayedImagePathsOfItems([{kind: 'steps', key: 's1', status: 'done', steps: [doneFile]}], false),
    [],
  );
});

let vite: ViteDevServer;
let unmount = () => {};
let act: typeof import('react').act;
let renderRow: (options: {
  items: import('../rows.ts').RunItem[];
  files?: FileActions;
  filesChanged?: {type: 'created' | 'updated'; path: string}[];
  turnInlineImages?: readonly string[];
  visibilityMode?: import('./VisibilityMode.ts').VisibilityMode;
  isStreaming?: boolean;
}) => Promise<void>;
let renderStep: (toolStep: ToolStep, files?: FileActions) => Promise<void>;

{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  await vite.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx');
  await vite.ssrLoadModule('/src/chat/view/ChangedFiles.tsx');
  const {RunRow, TurnEndContext, preloadImageGenCard} = (await vite.ssrLoadModule('/src/chat/view/Run.tsx')) as typeof import('./Run.tsx');
  await preloadImageGenCard();
  const {FileActionsContext, TurnInlineImagesContext} = (await vite.ssrLoadModule('/src/chat/view/changed-files.ts')) as typeof import('./changed-files.ts');
  const {RowActionsContext} = (await vite.ssrLoadModule('/src/chat/view/row-actions.ts')) as typeof import('./row-actions.ts');
  const {VisibilityModeContext} = (await vite.ssrLoadModule('/src/chat/view/VisibilityMode.ts')) as typeof import('./VisibilityMode.ts');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  const host = browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement;
  const root = createRoot(host);
  unmount = () => act(() => root.unmount());
  renderRow = async ({items, files, filesChanged, turnInlineImages, visibilityMode = 'show-all', isStreaming = false}) => {
    const row = {
      type: 'assistant-activity' as const,
      key: 'agent-run/img',
      runId: 'img',
      isStreaming,
      sources: {},
      timestamp: 1000,
      items,
    };
    const rowIndex = filesChanged
      ? {
          ids: {'assistant:1000': '10'},
          runs: [{id: 1, finishedAt: '2026-12-09T15:00:00Z', jsonlReadOffset: 0, jsonlReadSize: 20, filesChanged}],
        }
      : undefined;
    const rowActions = {rowIndex, editMessage: async () => {}, rewind: async () => {}};
    await act(async () => {
      root.render(
        react.createElement(
          VisibilityModeContext,
          {value: visibilityMode},
          react.createElement(
            FileActionsContext,
            {value: files},
            react.createElement(
              RowActionsContext,
              {value: rowActions},
              react.createElement(
                TurnEndContext,
                {value: 'agent-run/img'},
                react.createElement(
                  TurnInlineImagesContext,
                  {value: turnInlineImages},
                  react.createElement(RunRow, {row}),
                ),
              ),
            ),
          ),
        ),
      );
    });
  };
  renderStep = async (toolStep, files) =>
    renderRow({
      items: [{kind: 'steps', key: 's1', status: toolStep.state === 'running' ? 'streaming' : 'done', steps: [toolStep]}],
      files,
      isStreaming: toolStep.state === 'running',
    });
}

after(async () => {
  await unmount();
  await vite.close();
  await browser.happyDOM.close();
});

test('ImageGenCard renders loading frame in place and crossfades to revealed image without remounting', async () => {
  const opened: string[] = [];
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const revoked: string[] = [];
  URL.createObjectURL = () => 'blob:aux-test/smiley';
  URL.revokeObjectURL = url => void revoked.push(url);
  try {
    const files: FileActions = {
      open: filePath => void opened.push(filePath),
      apps: async () => [],
      openWith: async () => {},
      openOnMac: async () => {},
      reveal: async () => {},
      copyFile: async () => {},
      copyPath: async () => {},
      rename: async () => {},
      remove: async () => {},
      read: async () => new Blob(['png'], {type: 'image/png'}),
      toast: () => {},
    };

    const running = step({arguments: {prompt: 'A smiley face', shape: 'landscape'}});
    await renderStep(running, files);
    const frame = browser.document.querySelector('.chat-image-gen__frame');
    assert.ok(frame, 'renders loading frame while running');
    assert.equal(frame.getAttribute('data-shape'), 'landscape');
    assert.equal(frame.getAttribute('data-state'), 'loading');
    assert.equal(frame.getAttribute('role'), 'status');
    assert.equal(browser.document.querySelector('.chat-image-gen__label')?.textContent, 'Generating image');
    assert.equal(browser.document.querySelector('.chat-image-gen__prompt')?.textContent, 'A smiley face');

    const done = step({
      arguments: {prompt: 'A smiley face', shape: 'landscape'},
      state: 'done',
      result: {
        role: 'toolResult',
        toolCallId: 'img-1',
        toolName: 'generate_image',
        content: [{type: 'text', text: 'Saved 1 picture.'}],
        details: {images: [{path: 'artifacts/smiley.png', mimeType: 'image/png', bytes: 2048}], model: {name: 'GPT Image 2'}},
        isError: false,
        timestamp: 2000,
      },
    });
    await renderStep(done, files);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(browser.document.querySelector('.chat-image-gen__frame'), frame, 'preserves frame DOM node across loading → done');
    const img = browser.document.querySelector('.chat-image-gen__img');
    assert.ok(img, 'renders generated img element');
    assert.equal(img.getAttribute('src'), 'blob:aux-test/smiley');
    assert.equal(frame.getAttribute('data-state'), 'loading', 'stays in loading state until image finishes decoding');

    Object.defineProperties(img, {naturalWidth: {value: 720}, naturalHeight: {value: 1280}});
    await act(async () => {
      img.dispatchEvent(new browser.Event('load'));
    });
    assert.equal(frame.getAttribute('data-state'), 'ready');
    assert.match(frame.getAttribute('style') ?? '', /aspect-ratio:\s*720\s*\/\s*1280/, 'decoded dimensions override the requested landscape shape');
    assert.equal(browser.document.querySelector('.chat-image-gen__model'), null, 'no redundant model badge overlay');
    const chromeButtons = Array.from(browser.document.querySelectorAll('.chat-image-gen__chrome > button'));
    assert.deepEqual(
      chromeButtons.map(button => button.getAttribute('aria-label')),
      ['Copy', 'File options'],
    );

    await act(async () => {
      (browser.document.querySelector('.chat-image-gen__trigger') as {click(): void} | null)?.click();
    });
    assert.deepEqual(opened, ['artifacts/smiley.png']);
  } finally {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});

test('ImageGenCard suppresses duplicate Created file card while preserving other created files and failed-state menu', async () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = () => 'blob:aux-test/cat';
  URL.revokeObjectURL = () => {};
  const copied: string[] = [];
  const toasts: [string, string][] = [];
  let failCopy = false;
  let failRead = false;
  const files: FileActions = {
    open: () => {},
    apps: async () => [],
    openWith: async () => {},
    openOnMac: async () => {},
    reveal: async () => {},
    copyFile: async filePath => {
      copied.push(filePath);
      if (failCopy) throw new Error('Copy denied');
    },
    copyPath: async () => {},
    rename: async () => {},
    remove: async () => {},
    read: async () => {
      if (failRead) throw new Error('File not found');
      return new Blob(['png'], {type: 'image/png'});
    },
    toast: (kind, title) => void toasts.push([kind, title]),
  };

  try {
    const catStep = step({
      id: 'img-cat',
      state: 'done',
      result: {
        role: 'toolResult',
        toolCallId: 'img-cat',
        toolName: 'generate_image',
        content: [{type: 'text', text: 'Saved 1 picture.'}],
        details: {images: [{path: 'artifacts/cat.png', mimeType: 'image/png', bytes: 1024}]},
        isError: false,
        timestamp: 1000,
      },
    });
    const runItems: import('../rows.ts').RunItem[] = [
      {kind: 'steps', key: 's1', status: 'done', steps: [catStep]},
      {kind: 'content', key: 'c1', text: 'Here is your cat.'},
    ];

    // 1. Single generated image: bottom Created file card is suppressed.
    await renderRow({items: runItems, files, filesChanged: [{type: 'created', path: 'artifacts/cat.png'}]});
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.ok(browser.document.querySelector('.chat-image-gen__frame'));
    assert.equal(browser.document.querySelector('.chat-file'), null, 'no duplicate cat.png card at bottom');
    assert.equal(browser.document.querySelector('.chat-files'), null);

    // 2. Copy button swaps to Copied with no success toast; error surfaces toast.
    const img = browser.document.querySelector('.chat-image-gen__img')!;
    await act(async () => {
      img.dispatchEvent(new browser.Event('load'));
    });
    const copyButton = browser.document.querySelector('.chat-image-gen__chrome > button') as unknown as {click(): void; getAttribute(name: string): string | null};
    await act(async () => {
      copyButton.click();
      await Promise.resolve();
    });
    assert.deepEqual(copied, ['artifacts/cat.png']);
    assert.equal(copyButton.getAttribute('aria-label'), 'Copied');
    assert.deepEqual(toasts, [], 'no toast on copy success');

    failCopy = true;
    await act(async () => {
      copyButton.click();
      await Promise.resolve();
    });
    assert.deepEqual(toasts, [['error', 'Copy denied']]);
    failCopy = false;

    // 3. Mixed turn: cat.png suppressed while notes.md stays visible as a FileCard.
    await renderRow({
      items: runItems,
      files,
      filesChanged: [
        {type: 'created', path: 'artifacts/cat.png'},
        {type: 'created', path: 'artifacts/notes.md'},
      ],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(browser.document.querySelector('.chat-file__name')?.textContent, 'notes.md');

    // 4. Multi-run turn: inline image displayed in earlier run suppresses bottom card in final text run.
    await renderRow({
      items: [{kind: 'content', key: 'c-final', text: 'Done.'}],
      files,
      filesChanged: [{type: 'created', path: 'artifacts/cat.png'}],
      turnInlineImages: ['artifacts/cat.png'],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(browser.document.querySelector('.chat-file'), null);

    // 5. Hide-all visibility mode: when ImageGenCard is hidden, Created file card stays available.
    await renderRow({
      items: runItems,
      files,
      filesChanged: [{type: 'created', path: 'artifacts/cat.png'}],
      visibilityMode: 'hide-all',
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(browser.document.querySelector('.chat-image-gen__frame'), null);
    assert.equal(browser.document.querySelector('.chat-file__name')?.textContent, 'cat.png');

    // 6. Failed image read still offers Open generated image + FileMenu (⋯) in fallback.
    failRead = true;
    await renderStep(
      step({
        id: 'img-fail',
        state: 'done',
        result: {
          role: 'toolResult',
          toolCallId: 'img-fail',
          toolName: 'generate_image',
          content: [{type: 'text', text: 'Saved.'}],
          details: {images: [{path: 'artifacts/missing.png', mimeType: 'image/png'}]},
          isError: false,
          timestamp: 1001,
        },
      }),
      files,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(browser.document.querySelector('.chat-image-gen__frame')?.getAttribute('data-state'), 'failed');
    assert.ok(browser.document.querySelector('.chat-image-gen__fallback .kit-button--outline.kit-button--xs'));
    assert.ok(browser.document.querySelector('.chat-image-gen__fallback .kit-button--outline.kit-button--icon-xs.chat-file__menu'));
  } finally {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});

test('inline-only ImageGenCard renders Copy and Download controls with MIME-derived filename', async () => {
  const inlineStep = step({
    id: 'img-inline',
    state: 'done',
    result: {
      role: 'toolResult',
      toolCallId: 'img-inline',
      toolName: 'generate_image',
      content: [{type: 'image', mimeType: 'image/webp', data: 'UklGRg=='}],
      isError: false,
      timestamp: 2000,
    },
  });
  await renderStep(inlineStep, undefined);
  const img = browser.document.querySelector('.chat-image-gen__img')!;
  await act(async () => {
    img.dispatchEvent(new browser.Event('load'));
  });
  const buttons = Array.from(browser.document.querySelectorAll('.chat-image-gen__chrome > button'));
  assert.deepEqual(
    buttons.map(button => button.getAttribute('aria-label')),
    ['Copy', 'Download'],
  );
});

test('ImageGenCard renders multi-image grid while generating count > 1', async () => {
  await renderStep(step({id: 'img-grid', arguments: {prompt: 'Four icons', count: 3}}));
  assert.ok(browser.document.querySelector('.chat-image-gen--grid'));
  assert.equal(browser.document.querySelectorAll('.chat-image-gen__frame').length, 3);
  assert.equal(browser.document.querySelectorAll('.chat-image-gen__status').length, 1, 'shows one clean caption overlay for the grid');
  assert.equal(browser.document.querySelector('.chat-image-gen__label')?.textContent, 'Generating 3 images');
});

const file = {path: 'artifacts/aux-image-0123456789abcdef.png', bytes: 321, mimeType: 'image/png'};
const details = {providerName: 'Aux', images: [file]};
const settled = {isStreaming: false, isLatest: true};

test('attached images stay with the folded answer across API, CLI, deferred, projected and final reply receipts', () => {
  const direct = result('pic', '', {toolName: 'attach_image', details});
  const reply = assistant(4, [text('Done.')]);
  for (const messages of [
    [assistant(2, [call('pic', 'attach_image')]), direct, reply],
    [assistant(2, [call('pic', 'mcp__aux__attach_image')]), {...direct, toolName: 'mcp__aux__attach_image'}, reply],
    [assistant(2, [call('pic', 'tool_call')]), result('pic', '', {toolName: 'tool_call', details: {results: [{name: 'attach_image', isError: false, details}]}}), reply],
    [reply, direct],
    [{...reply, details}],
    [assistant(2, [call('pic', 'attach_image')]), direct, {...reply, details}, direct],
  ]) {
    const rows = buildRows([user(1), ...messages], settled);
    const folded = foldOf(turnsOf(rows)[0]!)!.folded;
    const run = folded.find(row => row.type === 'assistant-activity')!;
    assert.equal(run.items.at(-1)?.kind, 'content');
    assert.deepEqual(displayedImagePathsOfItems(run.items, true), [file.path]);
    assert.deepEqual(displayedImagePathsOfItems(run.items, false), []);
  }
  const rows = buildRows([assistant(1, [], {details}), user(2), assistant(3, [], {details})], settled);
  assert.equal(rows.filter(row => row.type === 'assistant-activity').length, 2, 'receipts deduplicate within a turn only');
});

test('only Aux image receipts can cause a chat file read', () => {
  const wrong = [
    {...file, path: '../outside.png'}, {...file, path: '/absolute.png'}, {...file, path: 'artifacts/unverified.png'},
    {...file, mimeType: 'text/html'}, {...file, bytes: 0}, {...file, bytes: 25 * 1024 * 1024},
  ];
  const rows = buildRows([
    assistant(1, [text('![picture](file:///unverified.png)'), call('pic', 'attach_image', {path: file.path})]),
    result('pic', '', {toolName: 'attach_image', details, isError: true}),
    assistant(2, [text('Test')], {details: {...details, images: wrong}}),
    assistant(3, [], {details: {...details, providerName: 'Other'}}),
    result('other', '', {toolName: 'read_file', details}),
  ], settled);
  assert.deepEqual(rows.flatMap(row => row.type === 'assistant-activity' ? displayedImagePathsOfItems(row.items, true) : []), []);
});

test('an attached picture opens the recorded artifact, without generation wording or a duplicate file card', async () => {
  const rows = buildRows([assistant(2, [text('See the screenshot.')], {details})], settled);
  const run = rows.find(row => row.type === 'assistant-activity')!;
  const opened: string[] = [], read: string[] = [];
  const files: FileActions = {
    open: path => void opened.push(path), apps: async () => [], openWith: async () => {}, openOnMac: async () => {},
    reveal: async () => {}, copyFile: async () => {}, copyPath: async () => {}, rename: async () => {}, remove: async () => {},
    read: async path => { read.push(path); return new Blob(['png'], {type: 'image/png'}); }, toast: () => {},
  };
  await renderRow({items: run.items, files, visibilityMode: 'zen', filesChanged: [{type: 'created', path: file.path}]});
  assert.deepEqual(read, [file.path]);
  const img = browser.document.querySelector('.chat-image-gen__img')!;
  assert.equal(img.getAttribute('alt'), 'Image attachment');
  assert.equal(browser.document.querySelector('.chat-image-gen__label')?.textContent, 'Loading…');
  assert.equal(browser.document.querySelector('.chat-file'), null);
  const trigger = browser.document.querySelector('.chat-image-gen__trigger')!;
  assert.equal(trigger.getAttribute('aria-label'), 'Open file');
  await act(async () => { trigger.dispatchEvent(new browser.MouseEvent('click', {bubbles: true})); });
  assert.deepEqual(opened, [file.path]);
});
