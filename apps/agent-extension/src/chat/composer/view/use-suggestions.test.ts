// What `/` at the start of a field offers: a chat that exists offers /clear and /compact, a new one on New Tab does not,
// /new only where the page runs it, and /feedback wherever a chat sends.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import type {Attachment} from '../../messages.ts';
import type {MenuItem} from '../menus.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'localStorage'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

let vite: ViteDevServer;
let offered: (inputs: {offersNew: boolean; offersFeedback: boolean; offersChatCommands: boolean}) => Promise<string[]>;
let chooseWorkspace: (nextCaret?: number | null) => Promise<{attachment: Attachment | undefined; text: string}>;
type Hook = ReturnType<typeof import('./use-suggestions.ts').useSuggestions>;
type Inputs = Parameters<typeof import('./use-suggestions.ts').useSuggestions>[0];
/** The hook drawn with `inputs()` (read again each draw), and `steps` run against what it gives. */
let withSuggestions: (inputs: () => Partial<Inputs> & Pick<Inputs, 'text' | 'caret' | 'actions'>, steps: (hook: () => Hook, act: (work: () => Promise<unknown> | void) => Promise<void>) => Promise<void>) => Promise<void>;
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {useSuggestions} = (await vite.ssrLoadModule('/src/chat/composer/view/use-suggestions.ts')) as typeof import('./use-suggestions.ts');
  const {NO_AGENT_FILES} = (await vite.ssrLoadModule('/src/chat/composer/agents.ts')) as typeof import('../agents.ts');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  offered = async flags => {
    let names: string[] = [];
    const Probe = () => {
      const suggest = useSuggestions({text: '/', caret: 1, mentionable: [], mentions: undefined, skills: [], agentFiles: NO_AGENT_FILES, models: [], isIncognito: false, hasParent: false, attachments: [], actions: {typed() {}, setCaret() {}, attach() {}, currentText: () => '', currentCaret: () => 1, currentAttachments: () => [], notify() {}, run() {}, insertToken: () => false}, ...flags});
      names = suggest.offered.map(item => item.name);
      return null;
    };
    const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    await react.act(async () => root.render(react.createElement(Probe)));
    await react.act(async () => root.unmount());
    return names;
  };
  chooseWorkspace = async nextCaret => {
    let suggest: ReturnType<typeof useSuggestions> | undefined, attached: Attachment | undefined, text = '@gui';
    const path = '/project/src/guide.md';
    const file = {id: 'workspace-path:guide', type: 'file', name: 'src/guide.md', path};
    let liveCaret: number | undefined = text.length;
    const resolved = Promise.withResolvers<Attachment>();
    const searched = Promise.withResolvers<void>();
    const workspacePaths = async (query: string): Promise<MenuItem[]> => {
      assert.equal(query, 'gui');
      searched.resolve();
      return [{id: file.id, name: file.name, group: 'Workspace', workspacePath: {type: 'file', attach: () => resolved.promise}}];
    };
    const Probe = () => {
      suggest = useSuggestions({text, caret: text.length, mentionable: [], mentions: undefined, workspacePaths, skills: [], agentFiles: NO_AGENT_FILES, models: [], isIncognito: false, hasParent: false, offersNew: false, offersFeedback: false, offersChatCommands: false, attachments: [], actions: {typed: next => void (text = next), setCaret() {}, attach: file => void (attached = file), currentText: () => text, currentCaret: () => liveCaret, currentAttachments: () => [], notify() {}, run() {}, insertToken: () => false}});
      return null;
    };
    const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    try {
      await react.act(async () => root.render(react.createElement(Probe)));
      await react.act(async () => searched.promise);
      const row = suggest?.offered.find(item => item.name === file.name);
      assert.ok(row);
      await react.act(async () => {
        suggest?.choose(row);
        if (nextCaret !== undefined) liveCaret = nextCaret ?? undefined;
        resolved.resolve(file);
      });
      return {attachment: attached, text};
    } finally {
      await react.act(async () => root.unmount());
    }
  };
  withSuggestions = async (inputs, steps) => {
    let hook: Hook | undefined;
    const Probe = () => {
      hook = useSuggestions({mentionable: [], mentions: undefined, skills: [], agentFiles: NO_AGENT_FILES, models: [], isIncognito: false, hasParent: false, offersNew: false, offersFeedback: false, offersChatCommands: false, attachments: [], ...inputs()});
      return null;
    };
    const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    // Each step draws the hook again after it, as the composer does when its text changes.
    const act = async (work: () => Promise<unknown> | void) => void (await react.act(async () => void (await work(), root.render(react.createElement(Probe)))));
    try {
      await act(() => {});
      await steps(() => hook!, act);
    } finally {
      await react.act(async () => root.unmount());
    }
  };
}
after(() => vite.close());

test('`@diff` leaves the field and attaches what it gathers; `@commits:fix` lists the live commits for its query', async () => {
  let text = 'see @dif', attached: Attachment | undefined;
  const queries: string[] = [];
  const gathered: Attachment = {id: 'context:git-diff', type: 'file', name: 'git-diff.diff'};
  const context = {
    quick: [{id: 'context:diff', name: 'diff', group: 'Context', detail: 'Working tree diff', contextMention: {kind: 'diff' as const, attach: async () => gathered}}],
    commits: async (query: string) => (queries.push(query), [{id: 'commit:abc', name: 'abc Fix', group: 'Commits'}]),
    symbols: async () => [],
    resources: async () => [],
  };
  const actions = {typed: (next: string) => void (text = next), setCaret() {}, attach: (file: Attachment) => void (attached = file), currentText: () => text, currentCaret: () => text.length, currentAttachments: () => [], notify() {}, run() {}, insertToken: () => false};
  await withSuggestions(() => ({text, caret: text.length, context, actions}), async (hook, act) => {
    const row = hook().offered.find(item => item.id === 'context:diff');
    assert.ok(row);
    await act(() => hook().choose(row));
    assert.deepEqual([text, attached], ['see ', gathered]);
    text = '@commits:fix';
    await act(() => {});
    await act(() => new Promise(resolve => setTimeout(resolve, 150)));
    assert.deepEqual([queries, hook().offered.map(item => item.name)], [['fix'], ['abc Fix']]);
  });
});

test('an MCP prompt without arguments replaces the `/` typed with its text; one with arguments asks for them first', async () => {
  let text = '/rev', asked: string | undefined;
  const plain = {server: 'gh', name: 'review', load: async () => ({text: 'Review this PR'})};
  const withArgs = {server: 'gh', name: 'triage', arguments: [{name: 'issue', required: true}], load: async () => ({text: ''})};
  const list = async (): Promise<MenuItem[]> => [{id: 'mcp-prompt:gh:review', name: 'review', group: 'MCP prompts', mcpPrompt: plain}, {id: 'mcp-prompt:gh:triage', name: 'triage', group: 'MCP prompts', mcpPrompt: withArgs}];
  const actions = {typed: (next: string) => void (text = next), setCaret() {}, attach() {}, currentText: () => text, currentCaret: () => text.length, currentAttachments: () => [], notify() {}, run() {}, insertToken: () => false};
  await withSuggestions(() => ({text, caret: text.length, mcpPrompts: {list, askArguments: prompt => void (asked = prompt.name)}, actions}), async (hook, act) => {
    await act(() => Promise.resolve());
    const row = hook().offered.find(item => item.mcpPrompt?.name === 'review');
    assert.ok(row);
    await act(() => hook().choose(row));
    assert.equal(text, 'Review this PR');
    text = '/tri';
    await act(() => {});
    await act(() => hook().choose(hook().offered.find(item => item.mcpPrompt?.name === 'triage')));
    assert.deepEqual([asked, text], ['triage', '/tri']);
  });
});

test('the commands `/` offers follow what the page can run', async () => {
  assert.deepEqual(await offered({offersNew: true, offersFeedback: true, offersChatCommands: true}), ['clear', 'compact', 'feedback', 'goal', 'moa', 'new', 'swarm']);
  assert.deepEqual(await offered({offersNew: false, offersFeedback: true, offersChatCommands: true}), ['clear', 'compact', 'feedback', 'goal', 'moa', 'swarm'], 'a side chat sends /feedback to its agent, with no page to open /new');
  assert.deepEqual(await offered({offersNew: false, offersFeedback: false, offersChatCommands: false}), ['goal', 'swarm'], 'New Tab: no chat to clear or compact, and no page to open /new');
});

test('choosing a matching workspace file attaches the resolved path and its written mention', async () => {
  const selected = await chooseWorkspace();
  assert.deepEqual(selected, {attachment: {id: 'workspace-path:guide', type: 'file', name: 'src/guide.md', path: '/project/src/guide.md'}, text: '@src/guide.md '});
});

test('a workspace result leaves the draft untouched if the caret moves or the user selects text before it resolves', async () => {
  for (const caret of [0, null]) assert.deepEqual(await chooseWorkspace(caret), {attachment: undefined, text: '@gui'});
});
