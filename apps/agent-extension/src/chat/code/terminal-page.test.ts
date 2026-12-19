// The terminal pane over a stand-in for Ghostty: display the shell output, send input, and show the shell's exit.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, beforeEach, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import type {Terminal as FakeTerminal} from './testing/xterm.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}}});
// The fixture replaces Ghostty's renderer. Happy DOM has no 2D compositor for the wrapper's theme color sample either.
Object.defineProperty(browser.HTMLCanvasElement.prototype, 'getContext', {value: () => ({
  fillStyle: '', fillRect() {}, getImageData: () => ({data: new Uint8ClampedArray([30, 32, 36, 255])}),
})});

let vite: ViteDevServer;
let act: typeof import('react').act;
let react: typeof import('react');
let mount: (element: import('react').ReactNode) => Promise<void>;
let render: typeof mount;
let modules: {terminal: typeof import('./Terminal.tsx'); parts: typeof import('./parts.tsx'); data: typeof import('./data.ts'); fake: typeof import('./testing/xterm.ts'); look: typeof import('./terminal-settings.ts')};
let unmount = () => {};

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  const here = import.meta.dirname;
  vite = await createServer({
    configFile: false,
    root: path.join(here, '../../..'),
    appType: 'custom',
    logLevel: 'error',
    resolve: {alias: [{find: /^ghostty-web$/, replacement: path.join(here, 'testing/xterm.ts')}]},
    server: {middlewareMode: true, hmr: false, ws: false},
    optimizeDeps: {noDiscovery: true, include: []},
  });
  const load = <Module,>(file: string) => vite.ssrLoadModule(file) as Promise<Module>;
  modules = {terminal: await load('/src/chat/code/Terminal.tsx'), parts: await load('/src/chat/code/parts.tsx'), data: await load('/src/chat/code/data.ts'), fake: await load('/src/chat/code/testing/xterm.ts'), look: await load('/src/chat/code/terminal-settings.ts')};
  react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  let root: ReturnType<typeof createRoot> | undefined;
  render = async element => { await act(async () => root!.render(element)); };
  mount = async element => {
    if (root) act(() => root!.unmount());
    browser.document.body.innerHTML = '';
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    await render(element);
    unmount = () => {
      if (root) act(() => root!.unmount());
      root = undefined;
    };
  };
}
after(() => (unmount(), vite.close()));
beforeEach(() => {
  modules.data.forgetCode();
  browser.localStorage.clear();
  modules.fake.Terminal.last = undefined;
});

const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 30)));
/** Settles until `done` holds (at most 3 s): the shell's open, read and write are a chain of async steps, and a fixed
 * pause loses the race on a busy machine. */
const until = async (done: () => boolean) => {
  for (let tries = 0; tries < 100 && !done(); tries++) await settle();
  assert.ok(done(), 'the terminal did not reach the expected state');
};
const STATUS = {repo: true, cwd: '/Users/someone/atlas', branch: 'main', worktree: false};

/** A daemon whose shell answers reads from a script: each read takes the next answer, then waits. */
function daemon(reads: object[]) {
  const asked: [string, object | undefined][] = [];
  const attachments: {name?: string; data?: unknown}[] = [];
  const answer = async (procedure: string, input?: object) => {
    asked.push([procedure, input]);
    if (procedure === 'status') return STATUS;
    if (procedure === 'terminalOpen') return {terminal: 1, started: true};
    if (procedure === 'terminalRead') return reads.shift() ?? new Promise(() => {});
    return {ok: true};
  };
  const chat = {whileReading: async (work: Promise<{attached: {name?: string; data?: unknown}[]}>) => { const read = await work; attachments.push(...read.attached); return read; }};
  return {asked, attachments, host: {api: {query: answer, mutate: answer}, sessionId: 's1', chat, toast() {}, confirm() {}, openTab() {}, openBeside() {}} as never};
}
const panel = (host: never, isVisible = true) => react.createElement(modules.parts.CodeHostContext, {value: host},
  react.createElement(modules.terminal.TerminalPanel, {folder: STATUS.cwd, label: 'atlas', isVisible}));
const terminal = (host: never) => mount(panel(host));
const button = (label: string, parent = '.code-terminal') => {
  const found = browser.document.querySelector(`${parent} button[aria-label="${label}"]`);
  assert.ok(found instanceof browser.HTMLButtonElement, label);
  return found;
};

test('the terminal opens the shell at its size, displays its output and forwards keystrokes', async () => {
  const {asked, host} = daemon([{open: true, terminal: 1, running: true, exitCode: null, data: '$ ', offset: 2, command: {label: 'vim'}}]);
  await terminal(host);
  await until(() => ((modules.fake.Terminal.last as unknown as FakeTerminal | undefined)?.written.length ?? 0) > 0 && !!browser.document.querySelector('.code-chip__label'));
  const term = modules.fake.Terminal.last as unknown as FakeTerminal;
  assert.deepEqual([asked.find(([procedure]) => procedure === 'terminalOpen')?.[1], term.written], [{cols: 80, rows: 24}, ['$ ']]);
  assert.deepEqual([browser.document.querySelector('.code-terminal__note')?.textContent, browser.document.querySelector('.code-chip__label')?.textContent], ['atlas', 'vim']);
  assert.equal(term.keyHandler?.({ctrlKey: true, code: 'Backquote'}), true);
  term.type('ls\r');
  await until(() => asked.some(([procedure]) => procedure === 'terminalWrite'));
  assert.deepEqual(asked.filter(([procedure]) => procedure === 'terminalWrite').map(([, input]) => input), [{data: 'ls\r'}]);
  unmount();
  assert.equal(asked.some(([procedure]) => procedure === 'terminalClose'), false);
});

test('the terminal stands on the surface beside it in every material, without changing the Space palette or replacing its shell', async () => {
  const root = browser.document.documentElement;
  const {asked, host} = daemon([{open: true, terminal: 1, running: true, exitCode: null, data: '$ ', offset: 2}]);
  try {
    await terminal(host);
    await until(() => (modules.fake.Terminal.last?.written.length ?? 0) > 0);
    const term = modules.fake.Terminal.last!;
    const theme = term.options.theme;
    // An opaque window, an Aura light, Transparent and Frosted alike: the screen paints no slab of its own.
    for (const material of [undefined, 'glass', 'frosted', undefined]) {
      await act(async () => { if (material) root.dataset.auxGlass = material; else delete root.dataset.auxGlass; });
      await settle();
      assert.equal(term.options.allowTransparency, true);
    }
    assert.equal(term.options.theme, theme);
    assert.equal(modules.fake.Terminal.last, term);
    assert.equal(asked.filter(([name]) => name === 'terminalOpen').length, 1);
  } finally {
    delete root.dataset.auxGlass;
    unmount();
  }
});

test('the terminal takes the look Settings chooses as it opens, and changes live without a new shell', async () => {
  const {setTerminalCursor, setTerminalCursorBlink, setTerminalFont, setTerminalFontSize, setTerminalLineHeight} = modules.look;
  browser.localStorage.setItem('aux.code.terminal.font-size.v1', '16');
  browser.localStorage.setItem('aux.code.terminal.cursor.v1', 'nonsense');
  const {asked, host} = daemon([{open: true, terminal: 1, running: true, exitCode: null, data: '$ ', offset: 2}]);
  try {
    await terminal(host);
    await until(() => (modules.fake.Terminal.last?.written.length ?? 0) > 0);
    const term = modules.fake.Terminal.last!;
    const look = () => [term.options.fontFamily, term.options.fontSize, term.options.lineHeight, term.options.cursorStyle, term.options.cursorBlink];
    // A value Settings never writes reads as the default.
    assert.deepEqual(look(), ['monospace', 16, 1, 'bar', true]);
    await act(async () => (setTerminalFont('menlo'), setTerminalFontSize(20), setTerminalLineHeight(1.3), setTerminalCursor('block'), setTerminalCursorBlink(false)));
    await until(() => term.options.fontSize === 20);
    assert.deepEqual(look(), ['Menlo, monospace', 20, 1.3, 'block', false]);
    await act(async () => (setTerminalFont('aux'), setTerminalFontSize(12), setTerminalCursor('underline'), setTerminalCursorBlink(true)));
    await until(() => term.options.fontSize === 12);
    assert.deepEqual(look(), ['monospace', 12, 1.3, 'underline', true]);
    // The defaults are kept as no value, so a later default applies.
    assert.deepEqual(['aux.code.terminal.font.v1', 'aux.code.terminal.font-size.v1', 'aux.code.terminal.cursor-blink.v1'].map(key => browser.localStorage.getItem(key)), [null, null, null]);
    assert.equal(modules.fake.Terminal.last, term);
    assert.equal(asked.filter(([name]) => name === 'terminalOpen').length, 1);
  } finally {
    unmount();
  }
});

test('OpenMono Nerd opens and changes in its bundled faces, each style loaded before the grid is measured', async () => {
  const loads: string[] = [];
  Object.defineProperty(browser.document, 'fonts', {value: {load: async (font: string) => (loads.push(font), [])}, configurable: true});
  browser.localStorage.setItem('aux.code.terminal.font.v1', 'openmono');
  const {host} = daemon([{open: true, terminal: 1, running: true, exitCode: null, data: '$ ', offset: 2}]);
  const openMono = '"OpenMono Nerd", Menlo, monospace';
  try {
    await terminal(host);
    await until(() => (modules.fake.Terminal.last?.written.length ?? 0) > 0);
    const term = modules.fake.Terminal.last!;
    assert.equal(term.options.fontFamily, openMono);
    assert.deepEqual(loads, ['', 'bold ', 'italic ', 'italic bold '].map(style => `${style}12px ${openMono}`));
    loads.length = 0;
    await act(async () => modules.look.setTerminalFontSize(14));
    await until(() => term.options.fontSize === 14);
    assert.deepEqual(loads, ['', 'bold ', 'italic ', 'italic bold '].map(style => `${style}14px ${openMono}`));
  } finally {
    unmount();
    delete (browser.document as {fonts?: unknown}).fonts;
  }
});

test('an ended shell says how it ended and offers a new one', async () => {
  const {host} = daemon([{open: true, terminal: 1, running: false, exitCode: 2, data: 'bye\r\n', offset: 5}]);
  await terminal(host);
  await until(() => !!browser.document.querySelector('[aria-label="Start a new shell"]'));
  assert.equal(browser.document.querySelector('.code-terminal__note[role="status"]')?.textContent, 'Exited with 2');
});

test('the Ghostty selection attaches its exact output, working directory and scrollback coordinates', async () => {
  const {host, attachments} = daemon([{open: true, terminal: 1, running: true, exitCode: null, data: 'starting', offset: 1}]);
  await terminal(host);
  await until(() => (modules.fake.Terminal.last?.written.length ?? 0) > 0);
  await act(async () => { modules.fake.Terminal.last?.selectText('failure\n  expected true', 4, 5); });
  const attach = browser.document.querySelector('[aria-label="Add selection to message"]');
  assert.ok(attach instanceof browser.HTMLButtonElement);
  await act(async () => attach.click());
  await until(() => !!attachments.length);
  assert.equal(attachments[0]?.name, 'terminal-1-rows-5-6.txt');
  assert.match(Buffer.from(String(attachments[0]?.data), 'base64').toString(), /Working directory: "\/Users\/someone\/atlas"\nScrollback rows: 5-6\n\nfailure\n  expected true$/);
});

test("the terminal's chips: the command in front with a pulse, else how the last one ended", async () => {
  const {TerminalChips} = modules.terminal;
  await mount(react.createElement(TerminalChips, {chips: {command: null, last: {label: 'npm test', exitCode: 1}}}));
  assert.deepEqual([browser.document.querySelector('.code-chip')?.getAttribute('title'), browser.document.querySelector('.code-chip__pulse')], ['npm test exited with 1', null]);
  await mount(react.createElement(TerminalChips, {chips: {command: null, last: {label: 'ls', exitCode: null}}}));
  assert.equal(browser.document.querySelector('.code-chip'), null);
});

test('a failed command is a button that sends it and its output to the chat; a running or passing one stays a status', async () => {
  const {TerminalChips} = modules.terminal;
  let sent = 0;
  const onSendFailed = () => void (sent += 1);
  await mount(react.createElement(TerminalChips, {chips: {command: {label: 'npm test'}, last: null}, onSendFailed}));
  assert.deepEqual([browser.document.querySelector('.code-chip')?.tagName, browser.document.querySelector('.code-chip')?.getAttribute('role')], ['SPAN', 'status']);
  await mount(react.createElement(TerminalChips, {chips: {command: null, last: {label: 'ls', exitCode: 0}}, onSendFailed}));
  assert.equal(browser.document.querySelector('.code-chip')?.tagName, 'SPAN');
  await mount(react.createElement(TerminalChips, {chips: {command: null, last: {label: 'npm test', exitCode: 2}}, onSendFailed}));
  const chip = browser.document.querySelector('button.code-chip--failed');
  assert.ok(chip instanceof browser.HTMLButtonElement);
  assert.deepEqual([chip.type, chip.getAttribute('aria-label'), chip.textContent, !!chip.querySelector('svg')], ['button', 'Send failed command and output to chat: npm test (exit 2)', '2npm test', true]);
  await act(async () => chip.click());
  assert.equal(sent, 1);
});

test('a failed command’s output is what it wrote, bounded, and goes inline when short or attached with its tail when long', () => {
  const {commandOutput, failedCommandDraft} = modules.terminal;
  assert.deepEqual(commandOutput(['$ npm test', 'FAIL a.test.ts', '  expected 1', '', ''], 1), {text: 'FAIL a.test.ts\n  expected 1', first: 2, last: 3});
  const many = Array.from({length: 900}, (_, index) => `line ${index}`);
  const bounded = commandOutput(many, 0);
  assert.deepEqual([bounded.text.split('\n').length, bounded.first, bounded.last, bounded.text.split('\n')[0]], [500, 401, 900, 'line 400']);
  const wide = commandOutput(Array.from({length: 100}, () => 'x'.repeat(2_000)), 0);
  assert.ok(wide.text.length <= 64 * 1024 && wide.text.length > 60 * 1024);
  assert.equal(commandOutput(['a', 'b']).text, 'a\nb', 'with no start, the last lines');
  assert.equal(failedCommandDraft({label: 'npm test', exitCode: 1, cwd: '/r', output: 'FAIL ```x```', isAttached: false}),
    'Command failed in /r: `npm test` (exit 1)\n\n````text\nFAIL ```x```\n````');
  const long = failedCommandDraft({label: 'make', exitCode: 2, cwd: undefined, output: many.join('\n'), isAttached: true});
  assert.match(long, /^Command failed: `make` \(exit 2\)\n\nThe last 40 lines; the full output is attached\.\n\n```text\nline 860\n/);
  assert.match(long, /line 899\n```$/);
});

test('clicking the failed chip drafts the command, its folder and the output it wrote since it started', async () => {
  const drafts: string[] = [];
  const toasts: string[] = [];
  const reads: object[] = [
    {open: true, terminal: 1, running: true, exitCode: null, data: '$ npm test\r\n', offset: 1},
    {open: true, terminal: 1, running: true, exitCode: null, data: 'FAIL src/a.test.ts\r\n  expected 1, got 2\r\n', offset: 2, command: {label: 'npm test'}},
    {open: true, terminal: 1, running: true, exitCode: null, data: '$ ', offset: 3, command: null, last: {label: 'npm test', exitCode: 1, at: 5}},
  ];
  const answer = async (procedure: string) => {
    if (procedure === 'terminalOpen') return {terminal: 1, started: true};
    if (procedure === 'terminalRead') return reads.shift() ?? new Promise(() => {});
    if (procedure === 'terminalSlots') return {terminals: [{slot: null, number: 1, running: true}]};
    return {ok: true};
  };
  const host = {api: {query: answer, mutate: answer}, sessionId: 's1', chat: {addDraft: (text: string) => void drafts.push(text), whileReading: async <T,>(work: Promise<T>) => work},
    toast: (_kind: string, text: string) => void toasts.push(text), confirm() {}, openTab() {}, openBeside() {}} as never;
  await terminal(host);
  await until(() => !!browser.document.querySelector('button.code-chip--failed'));
  await act(async () => (browser.document.querySelector('button.code-chip--failed') as unknown as HTMLButtonElement).click());
  await until(() => drafts.length > 0);
  assert.equal(drafts[0], 'Command failed in /Users/someone/atlas: `npm test` (exit 1)\n\n```text\nFAIL src/a.test.ts\n  expected 1, got 2\n```');
  assert.deepEqual(toasts, ['Failed command added to chat draft.']);
});

function slotDaemon(initial: (string | null)[]) {
  let slots = initial;
  const asked: [string, object | undefined][] = [];
  const answer = async (procedure: string, input?: Record<string, unknown>) => {
    asked.push([procedure, input]);
    if (procedure === 'terminalSlots') return {terminals: slots.map((slot, i) => ({slot, number: i + 1, running: true}))};
    if (procedure === 'terminalOpen') {
      if (input?.create && typeof input.slot === 'string') slots = [...slots, input.slot];
      return {terminal: 1, started: true};
    }
    if (procedure === 'terminalClose') slots = slots.filter(slot => slot !== (input?.slot ?? null));
    if (procedure === 'terminalRead') {
      return input?.since === 0
        ? {open: true, terminal: 1, running: true, exitCode: null, data: input.slot ?? 'primary', offset: 2}
        : new Promise(() => {});
    }
    return {ok: true};
  };
  const host = {api: {query: answer, mutate: answer}, sessionId: 's1', chat: {whileReading: async <T,>(w: Promise<T>) => w}, toast() {}, confirm() {}, openTab() {}, openBeside() {}} as never;
  return {asked, host, replaceSlots(next: (string | null)[]) {
    slots = next;
    modules.data.invalidateCode('s1', ['terminalSlots']);
  }};
}

test('renumbering terminal slots updates aria-label without disposing or reopening Ghostty', async () => {
  const {asked, host, replaceSlots} = slotDaemon([null, 's2']);
  await terminal(host);
  await until(() => !!browser.document.querySelector('button[aria-label="Terminal 2"]'));
  await act(async () => (browser.document.querySelector('button[aria-label="Terminal 2"]') as unknown as HTMLButtonElement).click());
  await until(() => (modules.fake.Terminal.last?.written.length ?? 0) > 0 && browser.document.querySelector('.code-terminal')?.getAttribute('aria-label') === 'Terminal 2');
  const term = modules.fake.Terminal.last!;
  const openCountBefore = asked.filter(([name]) => name === 'terminalOpen').length;
  assert.equal(browser.document.querySelector('.code-terminal__screen')?.getAttribute('aria-label'), 'Terminal 2');

  // Slot 1 closes so s2 renumbers from 2 to 1 ("Terminal 2" -> "Terminal") without disposing Ghostty or reopening the PTY.
  await act(async () => replaceSlots(['s2']));
  await until(() => browser.document.querySelector('.code-terminal')?.getAttribute('aria-label') === 'Terminal');
  assert.equal(modules.fake.Terminal.last, term, 'live Ghostty instance is preserved across title change');
  assert.equal(asked.filter(([name]) => name === 'terminalOpen').length, openCountBefore, 'PTY is not reopened');
  assert.equal(browser.document.querySelector('.code-terminal__screen')?.getAttribute('aria-label'), 'Terminal');
});

test('reopening a split refits both live terminals and focuses only the primary when Find is closed', async t => {
  const {host, asked} = slotDaemon([null, 's2']);
  browser.localStorage.setItem('aux.terminal.s1.split', 's2');
  const focus = t.mock.method(modules.fake.Terminal.prototype, 'focus');
  const fit = t.mock.method(modules.fake.FitAddon.prototype, 'fit');
  await mount(panel(host, false));
  await until(() => asked.filter(([procedure]) => procedure === 'terminalRead').length === 4);
  assert.equal(focus.mock.callCount(), 0);
  const screens = browser.document.querySelectorAll('.code-terminal__screen-parked');
  assert.equal(screens.length, 2);
  for (const screen of screens) Object.defineProperties(screen, {clientWidth: {value: 480}, clientHeight: {value: 320}});
  fit.mock.resetCalls();

  await render(panel(host));
  await until(() => fit.mock.callCount() === 2);
  assert.equal(focus.mock.callCount(), 1);
  assert.deepEqual((focus.mock.calls[0]!.this as FakeTerminal).written, ['primary']);

  await act(async () => button('Find').click());
  await render(panel(host, false));
  await render(panel(host));
  await until(() => fit.mock.callCount() === 4);
  assert.equal(focus.mock.callCount(), 1);
  assert.equal(asked.filter(([procedure]) => procedure === 'terminalOpen').length, 2);
});

test('split preferences follow closed slots and newly created splits survive the slot-list refresh', async () => {
  const splitKey = 'aux.terminal.s1.split';
  const selectedKey = 'aux.terminal.s1.selected';
  browser.localStorage.setItem(splitKey, 'missing');
  const {host, replaceSlots} = slotDaemon([null]);
  await terminal(host);
  await until(() => browser.localStorage.getItem(splitKey) === null);
  await act(async () => button('Split side by side').click());
  await until(() => browser.document.querySelectorAll('.code-terminal').length === 2);
  const partner = browser.localStorage.getItem(splitKey);
  assert.ok(partner);

  await act(async () => button('End the shell', '.code-terminal[aria-label="Terminal"]').click());
  await until(() => browser.document.querySelectorAll('.code-terminal').length === 1);
  assert.equal(browser.localStorage.getItem(selectedKey), partner);
  assert.equal(browser.localStorage.getItem(splitKey), null);

  await act(async () => replaceSlots([partner, 's3']));
  await until(() => !!browser.document.querySelector('button[aria-label="Terminal 2"]'));
  await act(async () => button('Split side by side').click());
  await act(async () => button('End the shell', '.code-terminal[aria-label="Terminal 2"]').click());
  assert.equal(browser.localStorage.getItem(selectedKey), partner);
  assert.equal(browser.localStorage.getItem(splitKey), null);
  await act(async () => button('End the shell').click());
  assert.equal(browser.localStorage.getItem(selectedKey), null);
});

test('a split saved for the primary slot is cleared when the real slot list arrives', async () => {
  const splitKey = 'aux.terminal.s1.split';
  browser.localStorage.setItem(splitKey, '__default__');
  const {host} = slotDaemon([null, 's2']);
  await terminal(host);
  await until(() => !!browser.document.querySelector('button[aria-label="Terminal 2"]'));
  assert.equal(browser.localStorage.getItem(splitKey), null);
  assert.equal(browser.document.querySelectorAll('.code-terminal').length, 1);
});

test('Find indexes output without rendering while closed, follows live output, and clears history on reset and restart', async () => {
  const reads = Array.from({length: 5}, () => Promise.withResolvers<object>());
  const {host, asked} = daemon(reads.map(read => read.promise));
  let commits = 0;
  await mount(react.createElement(react.Profiler, {id: 'terminal', onRender: () => commits++}, panel(host)));
  const publish = async (i: number, data: string, extra: object = {}) => {
    await until(() => asked.filter(([name]) => name === 'terminalRead').length > i);
    await act(async () => reads[i]!.resolve({open: true, terminal: 1, running: true, exitCode: null, offset: i + 1, data, ...extra}));
  };

  await publish(0, 'obsolete match\n' + 'row\n'.repeat(4999));
  const before = commits;
  await publish(1, '\x1b[32mMatch\x1b[0m at prompt');
  assert.equal(commits, before);
  await act(async () => button('Find').click());
  const input = browser.document.querySelector('.code-terminal__find input');
  assert.ok(input instanceof browser.HTMLInputElement);
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(input, 'match');
    input.dispatchEvent(new browser.Event('input', {bubbles: true}));
  });
  const count = () => browser.document.querySelector('.code-inline-find__count')?.textContent;
  assert.equal(count(), '1/1');
  assert.equal(browser.document.querySelector('.code-terminal__match-preview mark')?.textContent, 'Match');
  await publish(2, '\nnext match');
  assert.equal(count(), '1/2');
  await publish(3, 'fresh match', {reset: true, running: false, exitCode: 0});
  assert.equal(count(), '1/1');
  assert.match(browser.document.querySelector('.code-terminal__match-preview')!.textContent, /fresh match/);
  await act(async () => button('Start a new shell').click());
  assert.equal(count(), '0/0');
  await publish(4, 'new match');
  assert.equal(count(), '1/1');
});
