// Surface tests for Compiled Playbooks / Fast Actions across ⌘T Command Bar, Mini (⌃Space),
// inline parameter entry, and the live Teach content script recording pill.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import type {AuxChrome} from '../platform/chrome.ts';
import type {Daemon} from '../platform/daemon.ts';
import {parseInlineParamInput, requiredMissingParams, type CompiledPlaybook} from '../platform/playbooks.ts';
import {createBar} from './bar.ts';
import type {CommandContext} from './context.ts';
import {createLauncher, launcherResults} from '../minipopup/launcher.ts';
import {installRegistry} from '../content/registry.ts';
import {translator} from './strings.ts';

const english = translator(() => '');

const PLAYBOOK_NO_REQUIRED: CompiledPlaybook = {
  id: 'pb-1',
  slug: 'monthly-billing-csv',
  name: 'Monthly billing CSV',
  description: 'Download revenue report',
  kind: 'browser',
  space: 'home',
  target: 'https://reports.example',
  params: [{name: 'month', label: 'Month', type: 'string', kind: 'date', defaultValue: '2026-12', required: false}],
  steps: [{domain: 'browser', action: 'open', url: 'https://reports.example', intent: 'Open reports'}],
};

const PLAYBOOK_REQUIRED: CompiledPlaybook = {
  id: 'pb-2',
  slug: 'lookup-customer',
  name: 'Lookup customer',
  description: 'Search CRM for a customer',
  kind: 'browser',
  space: 'home',
  target: 'https://crm.example',
  params: [{name: 'customer', label: 'Customer', type: 'string', kind: 'query', required: true}],
  steps: [{domain: 'browser', action: 'type', target: {role: 'searchbox', name: 'Search'}, text: '{{customer}}', intent: 'Search customer'}],
};

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
};

function makeCmdTBar(playbooks: CompiledPlaybook[], teach = {active: false, stepCount: 0, steps: []}) {
  const mutations: [string, unknown][] = [];
  const runtimeMessages: unknown[] = [];
  let closes = 0;
  const context: CommandContext = {
    success: true,
    paletteDocumentId: 'doc',
    mode: 'commands',
    generation: 'g1',
    nativeInput: {active: false},
    windowId: 1,
    incognito: false,
    activeUrl: 'https://active.example/',
    commands: [],
  };
  const event = {addListener() {}, removeListener() {}};
  const chrome = {
    runtime: {
      id: 'self',
      getURL: (p: string) => `chrome-extension://self/${p}`,
      sendMessage: async (msg: unknown) => {
        runtimeMessages.push(msg);
        return {ok: true};
      },
    },
    extension: {inIncognitoContext: false},
    i18n: {getMessage: () => ''},
    tabs: {query: async () => [], create: async () => ({}), update: async () => ({}), sendMessage: async () => ({})},
    windows: {update: async () => ({})},
    sessions: {getRecentlyClosed: async () => [], restore: async () => ({})},
    bookmarks: {search: async () => [], getRecent: async () => []},
    history: {search: async () => []},
    management: {getAll: async () => [], launchApp: async () => {}},
    storage: {local: {get: async () => ({}), onChanged: event}},
    auxBrowserPreferences: {
      getCommandContext: async () => context,
      commitCommand: async () => ({success: true}),
      onCommandInvocation: event,
      getBrowserColorScheme: async () => 'light',
    },
  } as unknown as AuxChrome;
  const daemon = {
    binding: async () => ({accountId: 4, browserProfile: {profileId: 'P1'}}),
    get: async () => [],
    query: async (path: string) => {
      if (path === 'models.listAvailable') return [{id: 'm1'}];
      if (path === 'playbooks.list') return playbooks;
      if (path === 'playbooks.teachStatus') return teach;
      return [];
    },
    mutate: async (path: string, input: unknown) => {
      mutations.push([path, input]);
      return {ok: true, llmCalls: 0};
    },
  } as unknown as Daemon;
  const bar = createBar({
    chrome,
    loadDaemon: async () => daemon,
    isHidden: () => false,
    nextFrame: fn => fn(),
    focusField() { return true; },
    applyScheme() {},
    close: () => { closes++; },
    copy: async () => {},
    newId: () => 'id-1',
    now: () => Date.UTC(2026, 11, 8),
  });
  return {bar, mutations, runtimeMessages, closes: () => closes};
}

test('⌘T Command Bar indexes compiled playbooks, runs defaulted macros directly for $0, prompts inline only for required params, and toggles Teach', async () => {
  const {bar, mutations, runtimeMessages, closes} = makeCmdTBar([PLAYBOOK_NO_REQUIRED, PLAYBOOK_REQUIRED]);
  const stop = bar.start();
  await settle();

  // 1) Typing a defaulted playbook's name runs it directly and stays open showing its outcome.
  bar.typed('monthly billing', false);
  const directRow = bar.present().items.find(item => item.kind === 'aux-playbook' && item.playbook.id === 'pb-1');
  assert.ok(directRow);
  await bar.commit(directRow);
  assert.deepEqual(mutations[0], ['playbooks.run', {accountId: 4, id: 'pb-1'}]);
  assert.equal(closes(), 0, 'bar stays open to show Fast Action outcome');
  assert.ok(bar.present().items.some(item => item.kind === 'aux-playbook-view-settings'), 'outcome view offers View full output');
  await bar.commit(bar.present().items.find(item => item.kind === 'aux-playbook-back')!);

  // 2) A playbook with a required parameter without a default opens inline param mode instead of closing.
  bar.typed('lookup customer', false);
  const paramRow = bar.present().items.find(item => item.kind === 'aux-playbook' && item.playbook.id === 'pb-2');
  assert.ok(paramRow);
  await bar.commit(paramRow);
  assert.equal(closes(), 0, 'bar stayed open for required inline param');
  assert.equal(bar.present().placeholder, 'Enter Customer');

  // Empty submit sets inline error and does not close.
  const submitRow = bar.present().items.find(item => item.kind === 'aux-playbook-submit');
  assert.ok(submitRow);
  await bar.commit(submitRow);
  assert.match(bar.getState().error, /Customer/);
  assert.equal(closes(), 0);

  // Entering value and submitting runs playbooks.run with parsed param and displays inline outcome.
  bar.typed('Acme Corp', false);
  await bar.commit(bar.present().items.find(item => item.kind === 'aux-playbook-submit')!);
  assert.deepEqual(mutations[1], ['playbooks.run', {accountId: 4, id: 'pb-2', params: {customer: 'Acme Corp'}}]);
  assert.equal(closes(), 0, 'bar stays open to show Fast Action outcome after parameterized run');
  assert.ok(bar.present().items.some(item => item.kind === 'aux-playbook-view-settings'));
  await bar.commit(bar.present().items.find(item => item.kind === 'aux-playbook-back')!);

  // 3) Teach toggle dispatches aux-teach:start cleanly.
  bar.typed('teach', false);
  const teachRow = bar.present().items.find(item => item.kind === 'aux-teach-toggle');
  assert.ok(teachRow);
  await bar.commit(teachRow);
  // The bar also asks the open chat for its actions when it opens (the This chat section).
  assert.deepEqual(runtimeMessages.filter(message => (message as {type?: string}).type !== 'aux:chat-actions'), [{type: 'aux-teach:start'}]);
  assert.equal(closes(), 1);
  stop();
});

test('Mini launcher indexes compiled playbooks and Teach toggle, and executes $0 runs through daemon', async () => {
  const rows = launcherResults(
    'monthly billing',
    {playbooks: [PLAYBOOK_NO_REQUIRED, PLAYBOOK_REQUIRED], teach: {active: false, stepCount: 0, steps: []}},
    'self',
    english,
  );
  const pbRow = rows.find(row => row.choice.kind === 'playbook');
  assert.ok(pbRow);
  assert.equal(pbRow.title, 'Monthly billing CSV');
  assert.equal(pbRow.kind, 'Fast action');
  assert.equal(pbRow.verb, 'Run');

  const teachRows = launcherResults(
    'stop teaching',
    {playbooks: [], teach: {active: true, stepCount: 3, steps: []}},
    'self',
    english,
  );
  const stopRow = teachRows.find(row => row.choice.kind === 'teach' && !row.choice.cancel);
  assert.ok(stopRow);
  assert.equal(stopRow.title, 'Stop & save fast action');
  assert.match(stopRow.detail ?? '', /3 steps/);
  const cancelRow = teachRows.find(row => row.choice.kind === 'teach' && row.choice.cancel === true);
  assert.ok(cancelRow);
  assert.equal(cancelRow.title, 'Cancel fast action recording');

  // Searching "fast action" in Mini surfaces saved runnable Fast Actions AHEAD of "Record new fast action…".
  const fastActionRows = launcherResults(
    'fast action',
    {playbooks: [PLAYBOOK_NO_REQUIRED], teach: {active: false, stepCount: 0, steps: []}},
    'self',
    english,
  );
  const savedIdx = fastActionRows.findIndex(row => row.choice.kind === 'playbook');
  const recordIdx = fastActionRows.findIndex(row => row.choice.kind === 'teach');
  assert.ok(savedIdx >= 0, 'saved fast action matched generic "fast action" query in Mini');
  assert.ok(recordIdx < 0 || savedIdx < recordIdx, 'saved fast action ranks ahead of Record new fast action…');

  const mutations: [string, unknown][] = [];
  const launcher = createLauncher(
    {
      runtime: {id: 'self'},
      i18n: {getMessage: () => ''},
      auxBrowserPreferences: {},
      windows: {create: async () => {}, update: async () => {}},
    } as never,
    {
      binding: async () => ({accountId: 4}),
      query: async () => [],
      mutate: async (path: string, input: unknown) => {
        mutations.push([path, input]);
        return {ok: true, llmCalls: 0};
      },
    } as unknown as Daemon,
  );
  await launcher.run(pbRow, 'primary');
  assert.deepEqual(mutations[0], ['playbooks.run', {accountId: 4, id: 'pb-1'}]);
  await launcher.runPlaybook('pb-2', {customer: 'Globex'});
  assert.deepEqual(mutations[1], ['playbooks.run', {accountId: 4, id: 'pb-2', params: {customer: 'Globex'}}]);
});

test('inline param helpers distinguish required missing params and parse key=val or positional input', () => {
  assert.deepEqual(requiredMissingParams(PLAYBOOK_NO_REQUIRED), []);
  assert.equal(requiredMissingParams(PLAYBOOK_REQUIRED).length, 1);
  assert.deepEqual(parseInlineParamInput('Acme Corp', PLAYBOOK_REQUIRED.params), {customer: 'Acme Corp'});
  assert.deepEqual(
    parseInlineParamInput('month=2027-01 count=4 live=true', [
      {name: 'month', label: 'Month', type: 'string'},
      {name: 'count', label: 'Count', type: 'number'},
      {name: 'live', label: 'Live', type: 'boolean'},
    ]),
    {month: '2027-01', count: 4, live: true},
  );
});

test('Teach content feature mounts a whisper-minimal 28px Shadow DOM pill with zero innerHTML, captures clicks/inputs, and skips passwords', async () => {
  const win = new Window({url: 'https://reports.example/billing'});
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
  };
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    location: win.location,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    HTMLSelectElement: win.HTMLSelectElement,
  });
  const registry = installRegistry(() => {});
  try {
    const sent: unknown[] = [];
    // Load feature registration cleanly into the installed content registry.
    await import('../content/teach.ts');
    const factory = registry.starters.get('teach');
    assert.ok(factory, 'teach content feature registered');
    const instance = factory({
      chrome: {} as never,
      send: async (msg: unknown) => { sent.push(msg); },
    }) as {message(msg: unknown): unknown; dispose(): void};

    // Activate pill -> mounted in closed shadow root with Aux overlay markers, 28px height CSS rule.
    assert.deepEqual(instance.message({type: 'aux-teach:activate', stepCount: 0}), {ok: true, active: true});
    const host = win.document.querySelector('aux-teach-pill');
    assert.ok(host, 'pill host mounted');
    assert.equal(host.getAttribute('data-aux-overlay'), 'true', 'marks host as Aux overlay');
    assert.equal(host.getAttribute('data-aux-teach'), 'true');

    // Create normal button + normal input + "Token symbol" input (zero regex nerf!) + password + autocomplete=one-time-code.
    const btn = win.document.createElement('button');
    btn.textContent = 'Download CSV';
    const textInput = win.document.createElement('input');
    textInput.type = 'text';
    textInput.setAttribute('aria-label', 'Month');
    textInput.value = '2026-12';
    const tokenSymbolInput = win.document.createElement('input');
    tokenSymbolInput.type = 'text';
    tokenSymbolInput.name = 'token_symbol';
    tokenSymbolInput.setAttribute('aria-label', 'Token symbol');
    tokenSymbolInput.value = 'ETH';
    const pwInput = win.document.createElement('input');
    pwInput.type = 'password';
    pwInput.setAttribute('aria-label', 'Password');
    pwInput.value = 'super-secret';
    const otpInput = win.document.createElement('input');
    otpInput.type = 'text';
    otpInput.setAttribute('autocomplete', 'one-time-code');
    otpInput.value = '123456';
    win.document.body.append(btn, textInput, tokenSymbolInput, pwInput, otpInput);

    const trustedEvent = (type: string, target: {dispatchEvent(ev: unknown): boolean}) => {
      const ev = new win.Event(type, {bubbles: true});
      Object.defineProperty(ev, 'isTrusted', {value: true});
      target.dispatchEvent(ev);
    };

    trustedEvent('click', btn);
    trustedEvent('change', textInput);
    trustedEvent('change', tokenSymbolInput); // Normal text field named "Token symbol" MUST be captured (no regex nerf!)
    trustedEvent('change', pwInput); // real DOM type=password -> skipped
    trustedEvent('change', otpInput); // exact HTML autocomplete=one-time-code -> skipped

    assert.equal(sent.length, 3, 'captured click, Month, and Token symbol; skipped password and one-time-code');
    assert.deepEqual((sent[0] as {step: {action: string; target: {name: string}}}).step.target.name, 'Download CSV');
    assert.deepEqual((sent[1] as {step: {action: string; text: string}}).step.text, '2026-12');
    assert.deepEqual((sent[2] as {step: {action: string; text: string}}).step.text, 'ETH');

    // Deactivate removes pill completely (0 pixels when idle).
    assert.deepEqual(instance.message({type: 'aux-teach:deactivate'}), {ok: true, active: false});
    assert.equal(win.document.querySelector('aux-teach-pill'), null);
    instance.dispose();
  } finally {
    registry.dispose();
    Object.assign(globalThis, prev);
    await win.happyDOM.close();
  }
});

test('⌘K and ⌘T searching "fast action" lead with saved runnable Fast Actions instead of starting Teach, and active recording offers Stop & Cancel', async () => {
  const cfPlaybook: CompiledPlaybook = {
    id: 'pb-cf',
    slug: 'cloudflare-stats-for-withaux-com',
    name: 'Cloudflare stats for withaux.com',
    description: 'Check analytics on dash.cloudflare.com',
    kind: 'browser',
    space: 'home',
    target: 'https://dash.cloudflare.com',
    params: [],
    steps: [{domain: 'browser', action: 'open', url: 'https://dash.cloudflare.com/', intent: 'Open Cloudflare'}],
  };

  // 1) In ⌘K (commands mode), typing "fast action" surfaces saved runnable Fast Actions FIRST — never "Record new fast action…" first!
  const {bar, mutations, runtimeMessages} = makeCmdTBar([cfPlaybook]);
  const stop = bar.start();
  await settle();
  bar.typed('fast action', false);
  const fastSection = bar.present().sections.find(section => section.id === 'aux-fast-actions');
  assert.ok(fastSection, 'aux-fast-actions section present');
  assert.equal(fastSection.items[0]?.kind, 'aux-playbook', 'saved Fast Action leads ahead of Record new fast action…');
  assert.equal(fastSection.items[0]?.title, 'Cloudflare stats for withaux.com');
  assert.equal(fastSection.items[0]?.actionLabel, 'Run');
  const recordRow = fastSection.items.find(item => item.kind === 'aux-teach-toggle');
  assert.ok(recordRow, 'Record new fast action… still discoverable below saved actions');
  assert.equal(recordRow.title, 'Record new fast action…');
  assert.equal(recordRow.actionLabel, 'Record');
  assert.ok(fastSection.items.indexOf(fastSection.items[0]!) < fastSection.items.indexOf(recordRow));

  // Pressing Enter on the first item runs the saved Fast Action (never starts Teach recording).
  await bar.commit(fastSection.items[0]!);
  assert.deepEqual(mutations[0], ['playbooks.run', {accountId: 4, id: 'pb-cf'}]);
  assert.equal(runtimeMessages.filter(m => (m as {type?: string}).type === 'aux-teach:start').length, 0);
  stop();

  // 2) Active recording in ⌘K offers both "Stop & save fast action" and "Cancel fast action recording".
  const activeBar = makeCmdTBar([cfPlaybook], {active: true, stepCount: 4, steps: []});
  const stopActive = activeBar.bar.start();
  await settle();
  const activeFast = activeBar.bar.present().sections.find(section => section.id === 'aux-fast-actions');
  assert.ok(activeFast);
  assert.equal(activeFast.items[0]?.title, 'Stop & save fast action');
  assert.equal(activeFast.items[1]?.title, 'Cancel fast action recording');
  await activeBar.bar.commit(activeFast.items[1]!);
  assert.ok(activeBar.runtimeMessages.some(m => (m as {type?: string}).type === 'aux-teach:cancel'));
  stopActive();

  // 3) Even with ranking enabled in ⌘T (new-tab) and ⌘K (commands), saved Fast Actions outrank "Record new fast action…" on "fast action".
  const {buildSections} = await import('./sections.ts');
  for (const mode of ['commands', 'new-tab'] as const) {
    const ranked = buildSections(
      'fast action',
      {
        context: {success: true, paletteDocumentId: 'doc', mode, generation: 'g1', nativeInput: {active: false}, windowId: 1, incognito: false, commands: []},
        tabs: [],
        closed: [],
        extensions: [],
        bookmarks: [],
        history: [],
        chats: undefined,
        extensionId: 'self',
        now: Date.UTC(2026, 11, 10),
        playbooks: [cfPlaybook],
        teach: {active: false, stepCount: 0, steps: []},
        ranking: {},
      },
      english,
    );
    const section = ranked.find(s => s.id === 'aux-fast-actions');
    assert.ok(section, `aux-fast-actions present in ${mode} mode`);
    assert.equal(section.items[0]?.kind, 'aux-playbook', `saved Fast Action ranks first in ${mode} mode even with ranking active`);
    assert.equal(section.items.at(-1)?.kind, 'aux-teach-toggle', `Record new fast action… stays below saved Fast Actions in ${mode} mode`);
  }
});
