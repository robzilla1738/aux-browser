import assert from 'node:assert/strict';
import {mock, test} from 'node:test';
import type {AuxChrome, CommandInvocation} from '../platform/chrome.ts';
import type {Daemon} from '../platform/daemon.ts';
import {createBar, type FieldSelection} from './bar.ts';
import type {CommandContext, Mode} from './context.ts';

type Reply = unknown | ((request: never) => unknown);

const context = (mode: Mode, more: Partial<CommandContext> = {}): CommandContext => ({
  success: true,
  paletteDocumentId: 'doc',
  mode,
  generation: 'g1',
  nativeInput: {active: false},
  windowId: 1,
  incognito: false,
  activeUrl: 'https://active.example/',
  commands: [],
  ...more,
});

/** A promise settled from outside, for a reply that is still on its way. */
function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>(done => (resolve = done));
  return {promise, resolve};
}

/** Lets every promise chain that is ready run to its end. */
const settle = async () => {
  for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
};

/** A bar over a recording stand-in for the browser, the host and the daemon. `replies` answers by call name. */
function open(replies: Record<string, Reply> = {}) {
  const calls: unknown[][] = [];
  const invocationListeners = new Set<(invocation: CommandInvocation) => void>();
  const frames: (() => void)[] = [];
  const focused: FieldSelection[] = [];
  const seen = {closes: 0, copied: [] as string[], ids: 0};
  const answers: Record<string, Reply> = {
    getCommandContext: context('tabs'),
    'tabs.query': [{id: 1, windowId: 1, title: 'Alpha', url: 'https://alpha.example/'}, {id: 2, windowId: 1, title: 'Beta', url: 'https://beta.example/'}, {id: 3, windowId: 1, title: 'Gamma', url: 'https://gamma.example/'}],
    'sessions.getRecentlyClosed': [],
    'management.getAll': [],
    'bookmarks.search': [],
    'bookmarks.getRecent': [],
    'history.search': [],
    binding: {accountId: 4, browserProfile: {profileId: 'P1'}},
    recentChats: [],
    searchChats: [],
    ...replies,
  };
  const call =
    (name: string, fallback: unknown = {success: true}) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      const answer = name in answers ? answers[name] : fallback;
      return typeof answer === 'function' ? answer(...(args as [never])) : answer;
    };
  const quiet = (name: string) => async (...args: unknown[]) => {
    const answer = answers[name];
    return typeof answer === 'function' ? answer(...(args as [never])) : answer;
  };
  const event = {addListener() {}, removeListener() {}};
  const chrome = {
    runtime: {id: 'self', getURL: (path: string) => `chrome-extension://self/${path}`},
    extension: {inIncognitoContext: false},
    i18n: {getMessage: () => ''},
    tabs: {query: quiet('tabs.query'), create: call('tabs.create'), update: call('tabs.update'), sendMessage: call('tabs.sendMessage')},
    windows: {update: call('windows.update')},
    sessions: {getRecentlyClosed: quiet('sessions.getRecentlyClosed'), restore: call('sessions.restore')},
    bookmarks: {search: quiet('bookmarks.search'), getRecent: quiet('bookmarks.getRecent')},
    history: {search: quiet('history.search')},
    management: {getAll: quiet('management.getAll'), launchApp: call('management.launchApp')},
    storage: {local: {get: async () => ({}), set: quiet('storage.set'), onChanged: event}},
    auxBrowserPreferences: {
      getCommandContext: async (ack?: object) => {
        if (ack) calls.push(['getCommandContext', ack]);
        const answer = answers.getCommandContext;
        return typeof answer === 'function' ? answer(ack as never) : answer;
      },
      commitCommand: call('commitCommand'),
      onCommandInvocation: {addListener: (listener: (invocation: CommandInvocation) => void) => void invocationListeners.add(listener), removeListener: (listener: (invocation: CommandInvocation) => void) => void invocationListeners.delete(listener)},
      getBrowserColorScheme: async () => 'light',
      listRecentFiles: call('listRecentFiles'),
      revealRecentFile: call('revealRecentFile'),
      prepareDownloadRename: call('prepareDownloadRename'),
      applyDownloadRename: call('applyDownloadRename'),
      undoDownloadRename: call('undoDownloadRename'),
      dragRecentFile: call('dragRecentFile'),
      // Settings › Experiments' switches: on unless a test answers false.
      getExperimentGhostTabs: quiet('getExperimentGhostTabs'),
      getExperimentPopOutSmartCopy: quiet('getExperimentPopOutSmartCopy'),
    },
  } as unknown as AuxChrome;
  const daemon = {
    binding: quiet('binding'),
    get: (route: string) => quiet(route.endsWith('/recents') ? 'recentChats' : 'searchChats')(),
    query: async (path: string, input?: object) => {
      // Whether a model is connected, whether the account has a swarm and the compiled playbooks/teach status are read on
      // every show, like the other standing sources: not recorded.
      if (path === 'models.listAvailable') return answers[path] ?? [{id: 'model'}];
      if (path === 'swarm.list') return answers[path] ?? {swarms: []};
      if (path === 'playbooks.list') return answers[path] ?? [];
      if (path === 'playbooks.teachStatus') return answers[path] ?? undefined;
      // The words in the chats' messages are searched with every query, like the chat titles: recorded only when a test answers it.
      if (path === 'chats.search' && !(path in answers)) return {chats: []};
      calls.push([path, input]);
      const answer = answers[path];
      return typeof answer === 'function' ? answer(input as never) : answer;
    },
    mutate: async (path: string, input: object) => {
      calls.push([path, input]);
      const answer = answers[path];
      return typeof answer === 'function' ? answer(input as never) : answer;
    },
  } as unknown as Daemon;
  const bar = createBar({
    chrome,
    loadDaemon: async () => daemon,
    isHidden: () => false,
    nextFrame: run => void frames.push(run),
    focusField: selection => {
      if (answers.fieldHidden === true) return false;
      focused.push(selection);
      return true;
    },
    applyScheme() {},
    close: () => void seen.closes++,
    copy: async text => void seen.copied.push(text),
    newId: () => `id-${++seen.ids}`,
    now: () => Date.UTC(2026, 10, 12),
  });
  return {
    bar,
    calls,
    answers,
    focused,
    seen,
    invoke: (invocation: Partial<CommandInvocation>) => invocationListeners.forEach(listener => listener({documentId: 'doc', shown: true, ...invocation})),
    frame: () => frames.splice(0).forEach(run => run()),
    titles: () => bar.present().items.map(item => item.title),
    item: (kind: string) => bar.present().items.find(item => item.kind === kind) ?? assert.fail(`no ${kind} row among ${bar.present().items.map(item => item.kind)}`),
  };
}

/** A bar that has started and whose first opening is accepted. */
async function opened(replies: Record<string, Reply> = {}) {
  const given = open(replies);
  given.bar.start();
  await settle();
  return given;
}

test('once the context is accepted, a row commits against its generation and the bar closes', async () => {
  const {bar, calls, seen, item} = await opened();
  await bar.commit(item('open-tab'));
  assert.deepEqual([calls, seen.closes], [[['commitCommand', {generation: 'g1', kind: 'activate-tab', tabId: 1}]], 1]);
});

test('pointer and keyboard learn exactly once per successful choice and skip rejected actions', async () => {
  for (const path of ['pointer', 'keyboard']) {
    const writes: object[] = [];
    const {bar, item, answers} = await opened({
      'storage.set': (value: object) => writes.push(value),
      commitCommand: {success: false, error: 'Expired'},
    });
    bar.typed('alp', false);
    const choose = () => path === 'pointer' ? bar.commit(item('open-tab')) : bar.commitSelected();
    await choose();
    await settle();
    assert.equal(writes.length, 0);
    answers.commitCommand = {success: true};
    await choose();
    await settle();
    assert.equal(writes.length, 1);
  }
});

test('nothing commits before the context arrives, while another commit runs, or after the bar is hidden', async () => {
  const reply = deferred<CommandContext>();
  const {bar, calls, seen, invoke, item, answers} = open({getCommandContext: () => reply.promise});
  bar.start();
  await settle();
  await bar.commit(item('open-tab'));
  assert.deepEqual(calls, []);

  reply.resolve(context('tabs'));
  await settle();
  const first = deferred<object>();
  answers.commitCommand = () => first.promise;
  const running = bar.commit(item('open-tab'));
  await bar.commitSelected();
  assert.equal(calls.length, 1);
  first.resolve({success: true});
  await running;
  assert.equal(seen.closes, 1);

  const prior = item('open-tab');
  invoke({shown: false});
  assert.deepEqual(bar.present().items, []);
  await bar.commit(prior);
  await bar.openFeedback();
  assert.equal(calls.length, 1);
});

test('a reply that comes back after the bar was reopened changes nothing', async () => {
  const late = deferred<object>();
  const {bar, seen, invoke, item} = await opened({commitCommand: () => late.promise});
  const running = bar.commit(item('open-tab'));
  invoke({shown: true});
  await settle();
  late.resolve({success: false, error: 'Too late'});
  await running;
  assert.deepEqual([seen.closes, bar.getState().error], [0, '']);

  const lateSuccess = deferred<object>();
  const again = await opened({commitCommand: () => lateSuccess.promise});
  const stillRunning = again.bar.commit(again.item('open-tab'));
  again.invoke({shown: true});
  lateSuccess.resolve({success: true});
  await stillRunning;
  assert.equal(again.seen.closes, 0);
});

test("a refused commit keeps the bar open with the host's words, which the next show clears", async () => {
  const {bar, seen, invoke, item} = await opened({commitCommand: {success: false, error: 'Not in this window'}});
  await bar.commit(item('open-tab'));
  assert.deepEqual([seen.closes, bar.getState().error], [0, 'Not in this window']);
  invoke({shown: true});
  assert.equal(bar.getState().error, '');
});

test('a context the host refuses shows its error', async () => {
  const {bar} = await opened({getCommandContext: {success: false, error: 'Not a command bar'}});
  assert.equal(bar.getState().error, 'Not a command bar');
});

test('an invocation waits for the page to learn its document id, and another document’s is ignored', async () => {
  const reply = deferred<CommandContext>();
  let asked = 0;
  const {bar, invoke} = open({getCommandContext: () => (++asked === 1 ? reply.promise : context('commands', {generation: 'g2'}))});
  bar.start();
  invoke({shown: true});
  assert.equal(asked, 1);
  reply.resolve(context('tabs'));
  await settle();
  assert.deepEqual([asked, bar.getState().context?.generation], [2, 'g2']);
  invoke({documentId: 'other', shown: false});
  assert.equal(bar.getState().context?.generation, 'g2');
});

test('a show clears the field, unless typing is still on its way from the host', async () => {
  const {bar, invoke} = await opened();
  bar.typed('alp', false);
  invoke({shown: true, inputPending: true});
  assert.equal(bar.getState().field, 'alp');
  invoke({shown: true});
  assert.deepEqual([bar.getState().field, bar.getState().query, bar.getState().selected], ['', '', 0]);
});

test('a reopened bar accepts a paste before the context or first frame, leaving native handoff alone', async () => {
  const late = deferred<CommandContext>();
  let request = 0;
  const {bar, invoke, focused, frame} = await opened({getCommandContext: () => request++ === 0 ? context('new-tab') : late.promise});
  invoke({shown: false});
  invoke({inputPending: true});
  assert.deepEqual(focused, []);
  invoke({});
  assert.deepEqual(focused, ['all']);
  bar.typed('https://pasted.example/', false);
  late.resolve(context('navigate', {generation: 'g2'}));
  await settle();
  frame();
  assert.deepEqual([bar.getState().query, focused], ['https://pasted.example/', ['all']]);
});

test('each refresh selects the field, unless something was typed first', async () => {
  const {bar, focused, frame} = await opened();
  frame();
  assert.deepEqual(focused, ['all']);
  bar.refresh();
  bar.typed('a', false);
  frame();
  assert.deepEqual(focused, ['all']);
});

test('navigate mode fills in the page’s address and selects it, but never over typing', async () => {
  const {bar, focused, frame} = await opened({getCommandContext: context('navigate')});
  frame();
  assert.deepEqual([bar.getState().field, bar.getState().query, focused.at(-1)], ['https://active.example/', 'https://active.example/', 'all']);
  bar.fieldFocused();
  assert.equal(focused.length, 3);

  const reply = deferred<CommandContext>();
  const typedFirst = open({getCommandContext: () => reply.promise});
  typedFirst.bar.start();
  typedFirst.bar.typed('mine', false);
  reply.resolve(context('navigate'));
  await settle();
  assert.equal(typedFirst.bar.getState().field, 'mine');
});

test('typing filters at once; an input method’s composition does not search until it ends', async () => {
  const {bar, titles} = await opened();
  bar.typed('be', false);
  assert.deepEqual(titles(), ['Beta']);
  bar.typed('beが', true);
  assert.deepEqual([bar.getState().field, bar.getState().query], ['beが', 'be']);
  bar.compositionEnded('gam');
  assert.deepEqual(titles(), ['Gamma']);
});

test('arrows wrap, hovering selects, and the selection clamps when the list shrinks', async () => {
  const {bar, item} = await opened();
  bar.typed('a', false);
  bar.step(-1);
  assert.equal(bar.present().selectedItem?.title, 'Gamma');
  bar.step(1);
  assert.equal(bar.present().selectedItem?.title, 'Alpha');
  bar.select(item('open-tab'));
  bar.step(1);
  bar.step(1);
  assert.equal(bar.present().selectedItem?.title, 'Gamma');
  bar.typed('alpha', true);
  bar.compositionEnded('alpha');
  assert.equal(bar.present().selectedItem?.title, 'Alpha');
});

test('"No results" waits for the search to settle; an empty query never shows it', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const history = deferred<object[]>();
    const {bar, calls} = await opened({'tabs.query': [], 'history.search': () => history.promise});
    assert.equal(bar.present().showsNoResults, false);
    bar.typed('zz', false);
    bar.typed('zzz', false);
    mock.timers.tick(79);
    await settle();
    assert.equal(bar.present().showsNoResults, false);
    mock.timers.tick(1);
    await settle();
    assert.equal(bar.present().showsNoResults, false);
    history.resolve([]);
    await settle();
    assert.deepEqual([bar.present().showsNoResults, calls], [true, []]);
    bar.typed('', false);
    assert.equal(bar.present().showsNoResults, false);
  } finally {
    mock.timers.reset();
  }
});

test('a longer query keeps the last answer’s matching rows until its own answer arrives', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const later = deferred<object[]>();
    const pages = [{id: 'g', title: 'GitHub', url: 'https://github.com/'}, {id: 'i', title: 'Git internals', url: 'https://git.example/'}];
    const {bar, titles} = await opened({'tabs.query': [], 'history.search': ({text}: {text: string}) => (text === 'git' ? pages : later.promise)});
    bar.typed('git', false);
    mock.timers.tick(80);
    await settle();
    assert.deepEqual(titles(), ['GitHub', 'Git internals']);
    bar.typed('gith', false);
    assert.deepEqual(titles(), ['GitHub']);
    mock.timers.tick(80);
    await settle();
    assert.deepEqual(titles(), ['GitHub']);
    later.resolve([{id: 'h', title: 'GitHub Docs', url: 'https://docs.github.com/'}]);
    await settle();
    assert.deepEqual(titles(), ['GitHub Docs']);
  } finally {
    mock.timers.reset();
  }
});

test('"No results" stays up while a longer query is searched, and only then', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const later = deferred<object[]>();
    const {bar} = await opened({'tabs.query': [], 'history.search': ({text}: {text: string}) => (text === 'zz' ? [] : later.promise)});
    bar.typed('zz', false);
    mock.timers.tick(80);
    await settle();
    assert.equal(bar.present().showsNoResults, true);
    bar.typed('z', false);
    assert.equal(bar.present().showsNoResults, false, 'a shorter query may find something');
    bar.typed('zz', false);
    mock.timers.tick(80);
    await settle();
    assert.equal(bar.present().showsNoResults, true);
    bar.typed('zzz', false);
    assert.equal(bar.present().showsNoResults, true);
    later.resolve([{id: 'z', title: 'Zzz', url: 'https://zzz.example/'}]);
    mock.timers.tick(80);
    await settle();
    assert.equal(bar.present().showsNoResults, false);
  } finally {
    mock.timers.reset();
  }
});

test('"No results" in a scope does not stay up once the scope is left', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const {bar} = await opened({'tabs.query': [], 'history.search': () => new Promise(() => {})});
    const bookmarksKey = {key: '3', metaKey: true, altKey: false, ctrlKey: false, shiftKey: false};
    bar.scopeKey(bookmarksKey);
    bar.typed('zz', false);
    mock.timers.tick(80);
    await settle();
    assert.equal(bar.present().showsNoResults, true);
    bar.scopeKey(bookmarksKey);
    assert.deepEqual([bar.present().scope, bar.present().showsNoResults], [undefined, false]);
  } finally {
    mock.timers.reset();
  }
});

for (const [kept, committed] of [[true, 'https://github.com/'], [false, undefined]] as const)
  test(`a Return waiting for the search commits the chosen row ${kept ? 'when the answer keeps it' : 'only: once the answer drops it, nothing is committed'}`, async () => {
    mock.timers.enable({apis: ['setTimeout']});
    try {
      const later = deferred<object[]>();
      const github = {id: 'g', title: 'GitHub', url: 'https://github.com/'};
      const hub = {id: 'h', title: 'Hub', url: 'https://hub.example/'};
      const {bar, calls, item} = await opened({getCommandContext: context('commands'), 'tabs.query': [], 'history.search': ({text}: {text: string}) => (text === 'h' ? [github] : later.promise)});
      bar.typed('h', false);
      mock.timers.tick(80);
      await settle();
      bar.typed('hub', false);
      bar.select(item('history'));
      await bar.commitSelected();
      mock.timers.tick(80);
      later.resolve(kept ? [hub, github] : [hub]);
      await settle();
      assert.deepEqual(calls, committed ? [['commitCommand', {generation: 'g1', kind: 'navigate', text: committed}]] : []);
      if (!committed) assert.equal(bar.present().selectedItem, bar.present().items[0]);
    } finally {
      mock.timers.reset();
    }
  });

test('a daemon that never works out the account holds a waiting Return only as long as the chat limit', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    // Unanswered unless the caller gives a limit; this one has already run out.
    const binding = (signal?: AbortSignal) => (signal ? Promise.reject(new DOMException('Given up', 'TimeoutError')) : new Promise(() => {}));
    const {bar, calls} = await opened({getCommandContext: context('new-tab'), 'tabs.query': [], binding});
    bar.typed('example.com', false);
    await bar.commitSelected();
    mock.timers.tick(80);
    await settle();
    assert.deepEqual(calls.filter(([name]) => name === 'commitCommand'), [['commitCommand', {generation: 'g1', kind: 'navigate', text: 'example.com'}]]);
  } finally {
    mock.timers.reset();
  }
});

test('a search answer for an older query is dropped, and a failed source keeps its list', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const slow = deferred<object[]>();
    const {bar, titles, answers} = await opened({'tabs.query': [], 'bookmarks.search': (query: string) => (query === 'old' ? slow.promise : [{id: 'n', title: 'New find', url: 'https://new.example/'}])});
    bar.typed('old', false);
    mock.timers.tick(80);
    bar.typed('new', false);
    mock.timers.tick(80);
    await settle();
    slow.resolve([{id: 'o', title: 'Old find', url: 'https://old.example/'}]);
    await settle();
    assert.deepEqual(titles(), ['New find']);

    answers['bookmarks.search'] = () => Promise.reject(new Error('unavailable'));
    bar.refresh();
    mock.timers.tick(80);
    await settle();
    assert.deepEqual([titles(), bar.getState().error, bar.present().showsNoResults], [['New find'], '', false]);
  } finally {
    mock.timers.reset();
  }
});

test('reopening in a different Space drops cached results even if new reads fail and old reads finish late', async () => {
  const inSpace = (id: string) => context('new-tab', {
    generation: id,
    organization: {ownerGeneration: 'shared', revision: '1', activeSpaceId: id, spaces: [], tabs: []},
  });
  const pending = deferred<object[]>();
  const recent = [{id: 'a', title: 'Weekend trip', updatedAt: 1}];
  const {bar, invoke, answers, titles} = await opened({getCommandContext: inSpace('home'), recentChats: recent});
  const chats = () => bar.scopeKey({key: '4', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false});
  chats();
  assert.deepEqual(titles(), ['Weekend trip']);
  answers.recentChats = () => pending.promise;
  bar.refresh();
  await settle();
  invoke({shown: false});
  answers.getCommandContext = inSpace('other');
  answers.recentChats = () => Promise.reject(new Error('offline'));
  invoke({});
  await settle();
  chats();
  pending.resolve(recent);
  await settle();
  assert.equal(bar.getState().context?.organization?.activeSpaceId, 'other');
  assert.deepEqual(titles(), []);
  assert.equal(bar.getState().accountId, undefined);
  answers.recentChats = [{id: 'b', title: 'New list', updatedAt: 2}];
  bar.refresh();
  await settle();
  assert.deepEqual(titles(), ['New list']);
});

test('recent chats come from the daemon and a chat found by search opens in a tab', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const {bar, calls, seen, item, titles} = await opened({'tabs.query': [], recentChats: [{id: 'r', title: 'Yesterday', updatedAt: 1}], searchChats: [{id: 'f', title: 'Found chat', updatedAt: 1}]});
    assert.deepEqual(titles(), ['Yesterday']);
    bar.typed('found', false);
    mock.timers.tick(80);
    await settle();
    await bar.commit(item('chat'));
    assert.deepEqual([calls, seen.closes], [[['tabs.create', {windowId: 1, url: 'chrome-extension://self/aux-app.html#/u/4/tasks/f'}]], 1]);
  } finally {
    mock.timers.reset();
  }
});

test('the words in the chats’ messages are found, the bar looking until they come, and one opens the chat at its message', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const found = deferred<object>();
    const {bar, calls, item} = await opened({'tabs.query': [], 'chats.search': () => found.promise});
    bar.typed('slow start', false);
    mock.timers.tick(80);
    await settle();
    assert.equal(bar.present().sections.find(section => section.id === 'aux-messages')?.isLoading, undefined);
    mock.timers.tick(220);
    await settle();
    assert.equal(bar.present().sections.find(section => section.id === 'aux-messages')?.isLoading, true);
    found.resolve({chats: [{sessionId: 'c1', title: 'Daemon', updatedAt: 1, match: {turnId: 't4', role: 'user', snippet: 'a slow start'}}]});
    await settle();
    assert.deepEqual(item('aux-message').marks, [[2, 6], [7, 12]]);
    calls.length = 0;
    await bar.commit(item('aux-message'));
    assert.deepEqual(calls, [['tabs.create', {windowId: 1, url: 'chrome-extension://self/aux-app.html#/u/4/tasks/c1?turnId=t4&role=user&q=slow+start'}]]);
  } finally {
    mock.timers.reset();
  }
});

test('a pasted chat ID the daemon knows leads the list and opens that chat', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const {bar, titles} = await opened({'tabs.query': [], 'sessions.get': ({sessionId}: {sessionId: string}) => (sessionId === 'n_7Hc2kQ9x' ? {id: sessionId, title: 'Ship it'} : null)});
    bar.typed('n_7Hc2kQ9x', false);
    mock.timers.tick(80);
    await settle();
    assert.equal(titles()[0], 'Ship it');
    assert.equal(bar.present().selectedItem?.title, 'Ship it');
  } finally {
    mock.timers.reset();
  }
});

// ---- Scopes (4.6)

test('⌘ and a digit narrow the bar to a scope, which keeps the typing; again, Backspace in an empty field or a new show widens it', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const press = (key: string, metaKey = true) => ({key, metaKey, ctrlKey: false, altKey: false, shiftKey: false});
    const {bar, titles, invoke} = await opened({getCommandContext: context('new-tab'), 'tabs.query': [], 'bookmarks.getRecent': [{id: 'k', title: 'Kept', url: 'https://kept.example/'}]});
    assert.equal(bar.scopeKey(press('3')), true);
    mock.timers.tick(80);
    await settle();
    assert.deepEqual([bar.present().scope, bar.present().placeholder, titles()], ['bookmarks', 'Bookmarks', ['Kept']]);
    assert.equal(bar.scopeKey(press('3')), true);
    assert.equal(bar.present().scope, undefined);

    assert.equal(bar.scopeKey(press('2')), true);
    bar.typed('x', false);
    assert.deepEqual([bar.scopeKey(press('Backspace', false)), bar.present().scope], [false, 'history']);
    bar.typed('', false);
    assert.deepEqual([bar.scopeKey(press('Backspace', false)), bar.present().scope], [true, undefined]);

    bar.scopeKey(press('1'));
    invoke({});
    await settle();
    assert.equal(bar.present().scope, undefined);
  } finally {
    mock.timers.reset();
  }
});

test('the panel’s height goes to the host, which draws its shape', async () => {
  const {bar, calls} = await opened();
  bar.layout(312);
  assert.deepEqual(calls.at(-1), ['commitCommand', {kind: 'layout', panelHeight: 312}]);
});

// ---- The native field's hand-over (5.3)

const typing = (more: object) => ({active: true, revision: 'r1', text: 'alp', selectionStart: 3, selectionEnd: 3, composing: false, ...more});

test('Return on the first New blank tab waits for the native field to finish handing over', async () => {
  const ack = deferred<CommandContext>();
  const replies = [context('new-tab', {nativeInput: typing({text: '', selectionStart: 0, selectionEnd: 0})}), ack.promise];
  const {bar, calls, seen} = await opened({getCommandContext: () => replies.shift()});
  assert.equal(bar.present().selectedItem?.kind, 'aux-new-blank-tab');
  await bar.commitSelected();
  assert.equal(calls.length, 1);
  ack.resolve(context('new-tab', {nativeInput: {active: false, accepted: true}}));
  await settle();
  assert.deepEqual(calls.slice(1), [['commitCommand', {generation: 'g1', kind: 'new-blank-tab'}]]);
  assert.equal(seen.closes, 1);
});

test('a native input notice crossing a submitted acknowledgement cannot lose Return or open twice', async () => {
  const ack = deferred<CommandContext>();
  const replies = [context('new-tab', {nativeInput: typing({text: '', selectionStart: 0, selectionEnd: 0})}), ack.promise, context('new-tab')];
  const {invoke, calls, seen} = await opened({getCommandContext: () => replies.shift()});
  invoke({inputPending: true});
  ack.resolve(context('new-tab', {nativeInput: {active: false, accepted: true, submit: true}}));
  await settle();
  assert.deepEqual(calls.slice(1), [['commitCommand', {generation: 'g1', kind: 'new-blank-tab'}]]);
  assert.equal(seen.closes, 1);
});

test('Return before a new-tab context arrives opens exactly one blank tab with the accepted generation', async () => {
  const contextReady = deferred<CommandContext>();
  const {bar, calls, seen} = await opened({getCommandContext: () => contextReady.promise});
  await bar.commitSelected();
  assert.deepEqual(calls, []);
  contextReady.resolve(context('new-tab', {generation: 'live'}));
  await settle();
  assert.deepEqual(calls, [['commitCommand', {generation: 'live', kind: 'new-blank-tab'}]]);
  assert.equal(seen.closes, 1);
});

test('an edit or a dismissal cancels Return while the cold field is being accepted', async () => {
  for (const edit of [true, false]) {
    const ack = deferred<CommandContext>();
    const replies = [context('new-tab', {nativeInput: typing({text: '', selectionStart: 0, selectionEnd: 0})}), ack.promise, context('new-tab', {generation: 'g2'})];
    const {bar, calls, invoke, seen} = await opened({getCommandContext: () => replies.shift()});
    await bar.commitSelected();
    if (edit) bar.typed(' ', false);
    else {
      invoke({shown: false});
      invoke({});
    }
    ack.resolve(context('new-tab', {nativeInput: {active: false, accepted: true, submit: !edit}}));
    await settle();
    assert.deepEqual(calls.slice(1), []);
    assert.equal(seen.closes, 0);
  }
});

test('a fresh ⌘T accepts Return while the previous opening is still finishing its commit', async () => {
  const first = deferred<object>();
  const {bar, calls, invoke, seen, answers} = await opened({getCommandContext: context('new-tab'), commitCommand: () => first.promise});
  const running = bar.commitSelected();
  invoke({shown: false});
  answers.getCommandContext = context('new-tab', {generation: 'g2'});
  answers.commitCommand = {success: true};
  invoke({});
  await settle();
  await bar.commitSelected();
  first.resolve({success: true});
  await running;
  assert.deepEqual(calls, ['g1', 'g2'].map(generation => ['commitCommand', {generation, kind: 'new-blank-tab'}]));
  assert.equal(seen.closes, 1);
});

test('a Space check keeps the native field until the page has focus and the latest input', async () => {
  const replies = [
    context('new-tab', {nativeInput: typing({text: '', selectionStart: 0, selectionEnd: 0})}),
    context('new-tab', {nativeInput: typing({revision: 'r2', text: 'f', selectionStart: 1, selectionEnd: 1})}),
    context('new-tab', {nativeInput: {active: false, accepted: true}}),
  ];
  const {answers, bar, calls, frame, invoke} = await opened({fieldHidden: true, getCommandContext: () => replies.shift()});
  invoke({inputPending: true});
  frame();
  await settle();
  assert.deepEqual(calls, [], 'never release native input to the hidden document');
  answers.fieldHidden = false;
  frame();
  await settle();
  assert.deepEqual(calls, [
    ['getCommandContext', {generation: 'g1', inputRevision: 'r1'}],
    ['getCommandContext', {generation: 'g1', inputRevision: 'r2'}],
  ]);
  assert.equal(bar.getState().field, 'f');
});

test('a dismissed native field cannot reclaim focus on the next opening', async () => {
  const replies = [
    context('new-tab', {nativeInput: typing({})}),
    context('new-tab', {generation: 'g2'}),
  ];
  const {answers, bar, calls, frame, invoke} = await opened({fieldHidden: true, getCommandContext: () => replies.shift()});
  invoke({shown: false});
  answers.fieldHidden = false;
  invoke({shown: true});
  frame();
  await settle();
  assert.deepEqual(calls, []);
  assert.equal(bar.getState().context?.generation, 'g2');
});

test('text typed in the host’s field arrives with its selection, is acknowledged, and Return there commits', async () => {
  const replies = [
    context('tabs', {nativeInput: typing({selectionStart: 3, selectionEnd: 1})}),
    context('tabs', {nativeInput: typing({revision: 'r2', text: 'alph', selectionStart: 4, selectionEnd: 4})}),
    context('tabs', {nativeInput: {active: false, accepted: true, submit: true}}),
  ];
  const {bar, calls, focused, seen, frame} = await opened({getCommandContext: () => replies.shift()});
  frame();
  assert.deepEqual(focused, [{text: 'alp', start: 1, end: 3, direction: 'backward'}, {text: 'alph', start: 4, end: 4, direction: 'forward'}]);
  assert.deepEqual(calls, [
    ['getCommandContext', {generation: 'g1', inputRevision: 'r1'}],
    ['getCommandContext', {generation: 'g1', inputRevision: 'r2'}],
    ['commitCommand', {generation: 'g1', kind: 'activate-tab', tabId: 1}],
  ]);
  assert.deepEqual([bar.getState().field, seen.closes], ['alph', 1]);
});

test('a native edit notice crossing its acknowledgement retains the pasted caret through refresh', async () => {
  const ack = deferred<CommandContext>();
  const replies = [
    context('new-tab', {nativeInput: typing({text: 'pasted', selectionStart: 6, selectionEnd: 6})}),
    ack.promise,
    context('new-tab', {nativeInput: {active: false}}),
  ];
  const {bar, focused, invoke, frame} = await opened({getCommandContext: () => replies.shift()});
  invoke({inputPending: true});
  ack.resolve(context('new-tab', {nativeInput: {active: false, accepted: true}}));
  await settle();
  bar.refresh();
  frame();
  assert.equal(bar.getState().field, 'pasted');
  assert.deepEqual(focused, [{text: 'pasted', start: 6, end: 6, direction: 'forward'}]);
});

test('Return in the host’s field waits for the list to have a row', async () => {
  const tabs = deferred<object[]>();
  const replies = [context('tabs', {nativeInput: typing({})}), context('tabs', {nativeInput: {active: false, accepted: true, submit: true}})];
  const {calls} = await opened({getCommandContext: () => replies.shift(), 'tabs.query': () => tabs.promise});
  assert.equal(calls.length, 1);
  tabs.resolve([{id: 7, windowId: 1, title: 'Alpine', url: 'https://alpine.example/'}]);
  await settle();
  assert.deepEqual(calls.at(-1), ['commitCommand', {generation: 'g1', kind: 'activate-tab', tabId: 7}]);
});

test('while the host’s field composes the page does not take focus; an undecided host leaves the bar waiting', async () => {
  const replies = [context('tabs', {nativeInput: typing({composing: true})}), context('tabs', {nativeInput: {active: false}})];
  const {bar, calls, focused, item} = await opened({getCommandContext: () => replies.shift()});
  await bar.commit(item('open-tab'));
  assert.deepEqual([focused, calls.length, bar.getState().field, bar.getState().error], [[], 1, 'alp', '']);
});

test('a hand-over the host answers for another opening asks to reopen', async () => {
  const replies = [context('tabs', {nativeInput: typing({})}), context('tabs', {generation: 'g2'})];
  const {bar} = await opened({getCommandContext: () => replies.shift()});
  assert.equal(bar.getState().error, 'Command input changed; reopen the command bar');
});

// ---- Recent files (7)

const file = (id: string, more: object = {}) => ({id, name: `${id}.pdf`, mime: 'application/pdf', sourceHost: 'files.example', available: true, source: 'download', ...more});
const filesContext = {getCommandContext: context('commands'), listRecentFiles: {success: true, files: [file('invoice'), file('photo', {source: 'chosen'})], receipts: [{id: 'r9', filename: 'old.pdf', phase: 'complete'}]}};
const prepared = {success: true, downloadId: 'invoice', filename: 'invoice.pdf', mime: 'application/pdf', sourceHost: 'files.example', extension: '.pdf', capability: 'cap', accountId: 4};

test('Recent files replaces the list, filters by name, and goes back', async () => {
  const {bar, titles, item, seen} = await opened(filesContext);
  bar.typed('recent', false);
  await bar.commit(item('aux-files-open'));
  assert.deepEqual([bar.getState().field, titles(), bar.present().placeholder], ['', ['Back to commands', 'invoice.pdf', 'photo.pdf', 'Undo old.pdf'], 'Search recent files']);
  bar.typed('pho', false);
  assert.deepEqual(titles(), ['Back to commands', 'photo.pdf', 'Undo old.pdf']);
  await bar.commit(item('aux-files-back'));
  assert.deepEqual([bar.getState().files, bar.getState().field, seen.closes], [undefined, '', 0]);
});

test('a picked file is shown in Finder; a download goes to the rename view with its stem selected', async () => {
  const {bar, calls, focused, frame, item, titles} = await opened({...filesContext, prepareDownloadRename: prepared});
  await bar.commit(item('aux-files-open'));
  await bar.commit(bar.present().items[2]!);
  assert.deepEqual(calls.at(-1), ['revealRecentFile', {generation: 'g1', downloadId: 'photo'}]);
  await bar.commit(item('aux-file'));
  frame();
  assert.deepEqual([calls.at(-1), bar.getState().field, focused.at(-1), bar.present().placeholder], [['prepareDownloadRename', {generation: 'g1', downloadId: 'invoice'}], 'invoice', 'all', 'Filename without extension']);
  assert.deepEqual(titles(), ['Use invoice.pdf', 'Suggest a name with AI', 'Cancel rename', 'Drag original file']);
});

test('a rename is applied with a valid stem, can be undone once, and never closes the bar', async () => {
  const {bar, calls, seen, item, titles} = await opened({...filesContext, prepareDownloadRename: prepared, applyDownloadRename: {success: true, filename: 'march.pdf', receiptId: 'r1', undone: false}, undoDownloadRename: {success: true, filename: 'invoice.pdf', receiptId: 'r1', undone: true}});
  await bar.commit(item('aux-files-open'));
  await bar.commit(item('aux-file'));
  bar.typed('a/b', false);
  await bar.commit(item('aux-rename-apply'));
  assert.deepEqual([bar.getState().error, calls.some(call => call[0] === 'applyDownloadRename')], ['Choose a filename without path separators or hidden control characters.', false]);
  bar.typed('march', false);
  await bar.commit(item('aux-rename-apply'));
  assert.deepEqual([calls.at(-1), bar.getState().error, bar.present().sections[0]?.title, titles()], [['applyDownloadRename', {generation: 'g1', capability: 'cap', stem: 'march'}], '', 'Renamed to march.pdf', ['Undo rename', 'Back to recent files']]);
  await bar.commit(item('aux-rename-undo'));
  assert.deepEqual([calls.at(-1), bar.present().sections[0]?.title, titles(), seen.closes], [['undoDownloadRename', {generation: 'g1', receiptId: 'r1'}], 'Name restored', ['Back to recent files'], 0]);
  await bar.commit(item('aux-files-list'));
  assert.equal(bar.getState().files?.kind, 'list');
});

test('a receipt in the list undoes that rename; dragging a row asks the host to drag the file', async () => {
  const {bar, calls, item} = await opened({...filesContext, undoDownloadRename: {success: true, filename: 'old.pdf', receiptId: 'r9', undone: true}});
  await bar.commit(item('aux-files-open'));
  await bar.dragFile(file('invoice'));
  assert.deepEqual(calls.at(-1), ['dragRecentFile', {generation: 'g1', downloadId: 'invoice'}]);
  await bar.commit(item('aux-receipt-undo'));
  assert.deepEqual([calls.at(-1), bar.present().sections[0]?.title], [['undoDownloadRename', {generation: 'g1', receiptId: 'r9'}], 'Name restored']);
});

test('a file action the host refuses shows its error or the fallback, and a newer action drops an older one', async () => {
  const slow = deferred<object>();
  const {bar, item, answers} = await opened({...filesContext, revealRecentFile: {success: false}});
  await bar.commit(item('aux-files-open'));
  await bar.commit(bar.present().items[2]!);
  assert.equal(bar.getState().error, 'File action is unavailable.');
  answers.prepareDownloadRename = () => slow.promise;
  const older = bar.commit(item('aux-file'));
  answers.revealRecentFile = {success: true};
  await bar.commit(bar.present().items[2]!);
  slow.resolve({success: false, error: 'Gone'});
  await older;
  assert.deepEqual([bar.getState().error, bar.getState().files?.kind], ['', 'list']);
});

test('an AI name goes into the field for review, after the opening and profile are checked again', async () => {
  const {bar, calls, focused, frame, item} = await opened({...filesContext, prepareDownloadRename: prepared, 'models.downloadNameProposal': {stem: 'march-invoice'}});
  await bar.commit(item('aux-files-open'));
  await bar.commit(item('aux-file'));
  await bar.commit(item('aux-rename-suggest'));
  frame();
  assert.deepEqual(calls.at(-1), ['models.downloadNameProposal', {accountId: 4, profileId: 'P1', requestId: 'id-1', filename: 'invoice.pdf', mime: 'application/pdf', sourceHost: 'files.example'}]);
  assert.deepEqual([bar.getState().field, bar.getState().files?.kind, focused.at(-1)], ['march-invoice', 'rename', 'all']);
});

test('an AI name is refused when the profile is another, the opening moved on, or the name is unsafe', async () => {
  const suggest = async (replies: Record<string, Reply>, before: (given: Awaited<ReturnType<typeof opened>>) => void = () => {}) => {
    const given = await opened({...filesContext, prepareDownloadRename: prepared, 'models.downloadNameProposal': {stem: 'ok'}, ...replies});
    await given.bar.commit(given.item('aux-files-open'));
    await given.bar.commit(given.item('aux-file'));
    before(given);
    await given.bar.commit(given.item('aux-rename-suggest'));
    return [given.bar.getState().error, given.bar.getState().field];
  };
  assert.deepEqual(await suggest({binding: {accountId: 5, browserProfile: {profileId: 'P1'}}}), ['The active profile changed.', 'invoice']);
  assert.deepEqual(await suggest({binding: {accountId: 4, browserProfile: null}}), ['The active profile changed.', 'invoice']);
  assert.deepEqual(await suggest({'models.downloadNameProposal': {stem: '../etc'}}), ['Choose a filename without path separators or hidden control characters.', 'invoice']);
  assert.deepEqual(await suggest({}, given => (given.answers.getCommandContext = context('commands', {generation: 'g2'}))), ['The file review expired.', 'invoice']);
});

test('hiding the bar while a name is being suggested cancels the request and ignores its answer', async () => {
  const proposal = deferred<object>();
  const {bar, calls, invoke, item} = await opened({...filesContext, prepareDownloadRename: prepared, 'models.downloadNameProposal': () => proposal.promise});
  await bar.commit(item('aux-files-open'));
  await bar.commit(item('aux-file'));
  const suggesting = bar.commit(item('aux-rename-suggest'));
  await settle();
  invoke({shown: false});
  await settle();
  assert.deepEqual(calls.at(-1), ['models.downloadNameCancel', {accountId: 4, profileId: 'P1', requestId: 'id-1'}]);
  assert.equal(bar.getState().field, '');
  proposal.resolve({stem: 'late'});
  await suggesting;
  assert.deepEqual([bar.getState().field, bar.getState().error], ['', '']);
});

// ---- Other commits that touch the page

test('an answer is copied and the bar closes', async () => {
  const {bar, seen, item} = await opened({getCommandContext: context('commands')});
  bar.typed('6*7', false);
  await bar.commit(item('aux-answer'));
  assert.deepEqual([seen.copied, seen.closes], [['42'], 1]);
});

test('Submit feedback opens the Aux feedback form in the invoking window and closes the bar', async () => {
  const {bar, calls, seen} = await opened({getCommandContext: context('new-tab', {windowId: 23})});
  await bar.openFeedback();
  assert.deepEqual([calls, seen.closes], [[['tabs.create', {windowId: 23, url: 'chrome-extension://self/aux-feedback.html'}]], 1]);
});

test('Return in Bookmarks waits for the edited query and does not search other scopes', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const lookups: string[] = [];
    const {bar, calls} = await opened({
      getCommandContext: context('commands'),
      'bookmarks.search': (query: string) => [{id: query, title: query, url: 'https://' + query + '.example/'}],
      // The show's own read of recent history, which the sites come from, is not a search.
      'history.search': ({text}: {text: string}) => { if (text) lookups.push('history'); return []; },
      searchChats: () => { lookups.push('chats'); return []; },
    });
    bar.scopeKey({key: '3', metaKey: true, altKey: false, ctrlKey: false, shiftKey: false});
    bar.typed('old', false);
    mock.timers.tick(80);
    await settle();
    assert.equal(bar.present().selectedItem?.title, 'old');
    bar.typed('new', false);
    await bar.commitSelected();
    assert.deepEqual(calls, []);
    mock.timers.tick(80);
    await settle();
    assert.deepEqual(calls, [['commitCommand', {generation: 'g1', kind: 'navigate', text: 'https://new.example/'}]]);
    assert.deepEqual(lookups, []);
  } finally {
    mock.timers.reset();
  }
});

test('a chat hosted by aux-app is focused from its main.html result', async () => {
  const {bar, calls, item} = await opened({
    'tabs.query': [{id: 7, windowId: 5, url: 'chrome-extension://self/aux-app.html#/u/4/tasks/r/'}],
    recentChats: [{id: 'r', title: 'Existing chat', updatedAt: 1}],
  });
  await bar.commit(item('chat'));
  assert.deepEqual(calls, [['tabs.update', 7, {active: true}], ['windows.update', 5, {focused: true}]]);
});

test('Tab turns a commands opening to asking Aux, where the typed words are the one row, and back; a tabs opening keeps Tab', async () => {
  const tab = {key: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false};
  const {bar} = await opened({getCommandContext: context('commands', {commands: [{id: 'ask-aux', enabled: true} as CommandContext['commands'][number]]})});
  bar.typed('plan a trip', false);
  await settle();
  assert.equal(bar.askKey(tab), true);
  const asking = bar.present();
  assert.deepEqual([asking.isAsking, asking.placeholder, asking.items.map(item => [item.kind, item.subtitle])], [true, 'Ask Aux anything…', [['aux-ask-query', 'plan a trip']]]);
  assert.equal(bar.askKey(tab), true);
  assert.equal(bar.present().isAsking, false);
  const tabs = await opened();
  assert.deepEqual([tabs.bar.askKey(tab), tabs.bar.present().canAsk], [false, false]);
});

test('switching to Ask cancels a pending search Return and waits for a new choice', async () => {
  const commands = [{id: 'ask-aux', enabled: true} as CommandContext['commands'][number]];
  const {bar, calls, seen} = await opened({getCommandContext: context('new-tab', {commands}), 'sessions.createAndPrompt': {id: 'chat_1'}});
  bar.typed('plan a trip', false);
  await bar.commitSelected();
  assert.equal(bar.askKey({key: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false}), true);
  await settle();
  assert.deepEqual([calls, seen.closes], [[], 0]);
  await bar.commitSelected();
  assert.equal(calls.filter(([name]) => name === 'sessions.createAndPrompt').length, 1);
  assert.equal(seen.closes, 1);
});

test('a native Return arriving after Tab changed the mode cannot submit a prompt', async () => {
  const commands = [{id: 'ask-aux', enabled: true} as CommandContext['commands'][number]];
  const ack = deferred<CommandContext>();
  const replies = [context('new-tab', {commands, nativeInput: typing({})}), ack.promise];
  const {bar, calls, seen} = await opened({getCommandContext: () => replies.shift() ?? context('new-tab', {commands}), 'sessions.createAndPrompt': {id: 'chat_1'}});
  assert.equal(bar.askKey({key: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false}), true);
  ack.resolve(context('new-tab', {commands, nativeInput: {active: false, accepted: true, submit: true}}));
  await settle();
  assert.equal(bar.present().isAsking, true);
  assert.equal(calls.some(([name]) => name === 'sessions.createAndPrompt'), false);
  assert.equal(seen.closes, 0);
  await bar.commitSelected();
  assert.equal(seen.closes, 1);
});

test('Return in Ask Aux sends at once, without waiting for the search, and the bar closes', async () => {
  const askAux = [{id: 'ask-aux', enabled: true} as CommandContext['commands'][number]];
  const {bar, calls, seen} = await opened({getCommandContext: context('new-tab', {commands: askAux}), 'models.listAvailable': [{id: 'm1'}], 'sessions.createAndPrompt': {id: 'chat_1'}});
  bar.typed('plan a trip', false);
  assert.equal(bar.askKey({key: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false}), true);
  await bar.commitSelected();
  const made = calls.find(([name]) => name === 'sessions.createAndPrompt')?.[1] as {message: {content: string}[]} | undefined;
  assert.deepEqual([made?.message.map(entry => entry.content), calls.some(([name]) => name === 'history.search'), seen.closes], [['plan a trip'], false, 1]);
});

test('arrow keys, hover, and IME composition reuse sections and items without rebuilding or re-translating, while 15 s ticks refresh relative times', async () => {
  let now = Date.UTC(2026, 10, 12, 12, 0, 0);
  let i18nCalls = 0;
  let titleReads = 0;
  const count = 500;
  const tabs = Array.from({length: count}, (_, i) => ({id: i + 1, windowId: 1, title: `Tab ${i}`, url: `https://site${i}.example/`}));
  const logicalTabs = Array.from({length: count}, (_, i) => ({
    id: `L${i}`,
    get title() {
      titleReads++;
      return `Logical ${i}`;
    },
    url: `https://site${i}.example/`,
    spaceId: 'main',
    pinned: false,
    nativeTabId: i + 1,
  }));
  const chrome = {
    runtime: {id: 'self', getURL: (path: string) => `chrome-extension://self/${path}`},
    extension: {inIncognitoContext: false},
    i18n: {
      getMessage: () => {
        i18nCalls++;
        return '';
      },
    },
    tabs: {query: async () => tabs, create: async () => ({}), update: async () => ({}), sendMessage: async () => ({})},
    windows: {update: async () => ({})},
    sessions: {getRecentlyClosed: async () => [{lastModified: Math.floor((now - 40_000) / 1000), tab: {sessionId: 'c1', title: 'Closed', url: 'https://closed.example/'}}], restore: async () => ({})},
    bookmarks: {search: async () => [], getRecent: async () => []},
    history: {search: async () => []},
    management: {getAll: async () => [], launchApp: async () => {}},
    storage: {session: {set: async () => {}}, local: {onChanged: {addListener() {}, removeListener() {}}}},
    auxBrowserPreferences: {
      getCommandContext: async () =>
        context('tabs', {
          activeTabId: 1,
          windowTabIds: tabs.map(t => t.id),
          organization: {ownerGeneration: 'o1', revision: '1', activeSpaceId: 'main', spaces: [{id: 'main', title: 'Main', order: '0'}], tabs: logicalTabs},
        }),
      commitCommand: async () => ({success: true}),
      onCommandInvocation: {addListener() {}, removeListener() {}},
      getBrowserColorScheme: async () => 'light',
    },
  } as unknown as AuxChrome;
  const bar = createBar({
    chrome,
    loadDaemon: async () => ({binding: async () => ({accountId: 1}), get: async () => []}) as unknown as Daemon,
    isHidden: () => false,
    nextFrame() {},
    focusField() { return true; },
    applyScheme() {},
    close() {},
    copy: async () => {},
    newId: () => 'id-1',
    now: () => now,
  });
  bar.start();
  await settle();
  const initial = bar.present();
  assert.equal(initial.items[0]?.id, 'aux-logical-tab:L1');
  i18nCalls = 0;
  titleReads = 0;
  for (let i = 0; i < 20; i++) {
    bar.step(1);
    const next = bar.present();
    assert.equal(next.sections, initial.sections);
    assert.equal(next.items, initial.items);
  }
  bar.select(initial.items[5]!);
  assert.equal(bar.present().selectedItem, initial.items[5]);
  bar.typed('あ', true);
  assert.equal(bar.present().sections, initial.sections);
  assert.deepEqual([i18nCalls, titleReads], [0, 0]);
  // Crossing a 15-second bucket refreshes relative time labels.
  now += 20_000;
  const refreshed = bar.present();
  assert.notEqual(refreshed.sections, initial.sections);
  assert.equal(refreshed.items.find(item => item.kind === 'recently-closed')?.timeLabel, 'a minute ago');
});

test('a second window in the same Space ignores the first window’s early invocation and activates its own inactive tab', async () => {
  const reply = deferred<CommandContext>();
  const {bar, calls, invoke, seen, item} = open({
    getCommandContext: () => reply.promise,
    'tabs.query': [
      {id: 101, windowId: 2, title: 'Aux QA slow page', url: 'http://127.0.0.1:41234/slow'},
      {id: 102, windowId: 2, title: 'Example Domain', url: 'https://example.com/'},
    ],
  });
  bar.start();
  // Window 1's hide event arrives before Window 2 learns its paletteDocumentId.
  invoke({documentId: 'win1-doc', shown: false});
  reply.resolve(
    context('tabs', {
      paletteDocumentId: 'win2-doc',
      generation: 'win2-g1',
      windowId: 2,
      activeTabId: 101,
      windowTabIds: [101, 102],
      organization: {
        ownerGeneration: 'owner-1',
        revision: '14',
        activeSpaceId: 'main',
        spaces: [{id: 'main', title: 'Main', order: '0'}],
        tabs: [
          {id: 'L-slow', title: 'Aux QA slow page', url: 'http://127.0.0.1:41234/slow', spaceId: 'main', pinned: false, nativeTabId: 101},
          {id: 'L-example', title: 'Example Domain', url: 'https://example.com/', spaceId: 'main', pinned: false, nativeTabId: 102},
          {id: 'L-win1', title: 'Window 1 Tab', url: 'https://win1.example/', spaceId: 'main', pinned: false},
        ],
      },
    }),
  );
  await settle();
  bar.typed('Example', false);
  const target = item('aux-logical-tab');
  assert.equal(target.title, 'Example Domain');
  await bar.commit(target);
  assert.deepEqual(calls, [
    // Loaded in this window: activated by its tab ID, so later organization revisions can't expire the choice.
    ['commitCommand', {generation: 'win2-g1', kind: 'activate-tab', tabId: 102}],
  ]);
  assert.equal(seen.closes, 1);
});

test('plain horizontal arrows in an empty new-tab field hand off to the native strip for this opening', async () => {
  const {bar, calls, seen} = await opened({getCommandContext: context('new-tab', {commands: [{id: 'ask-aux', enabled: true} as CommandContext['commands'][number]]}), commitCommand: {success: true}});
  const key = {key: 'ArrowRight', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false};
  assert.equal(bar.switcherKey(key), true);
  assert.equal(bar.switcherKey({...key, key: 'ArrowLeft'}), true);
  assert.equal(bar.switcherKey({...key, repeat: true}), true);
  for (const flag of ['metaKey', 'shiftKey', 'altKey', 'ctrlKey', 'isComposing']) assert.equal(bar.switcherKey({...key, [flag]: true}), false);
  for (const value of ['word', ' ']) {
    bar.typed(value, false);
    assert.equal(bar.switcherKey(key), false);
  }
  bar.typed('', false);
  assert.equal(bar.askKey({...key, key: 'Tab'}), true);
  assert.equal(bar.switcherKey(key), false);
  await settle();
  assert.deepEqual(calls.filter(([name]) => name === 'commitCommand'), [
    ['commitCommand', {kind: 'switch-tabs-right', generation: 'g1'}],
    ['commitCommand', {kind: 'switch-tabs-left', generation: 'g1'}],
  ]);
  assert.equal(seen.closes, 0);
});

test('the switcher hint follows the current Space without restarting the command or replacing typed input', async () => {
  const {bar, invoke} = await opened({getCommandContext: context('new-tab', {windowTabIds: [1], switcherAvailable: false})});
  const key = {key: 'ArrowRight', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false};
  assert.equal(bar.switcherKey(key), false);
  invoke({documentId: 'another-bar', generation: 'g1', switcherAvailable: true});
  invoke({generation: 'old', switcherAvailable: true});
  assert.equal(bar.getState().context?.switcherAvailable, false);
  invoke({generation: 'g1', switcherAvailable: true});
  assert.equal(bar.switcherKey(key), true);
  bar.typed('unfinished search', false);
  invoke({generation: 'g1', switcherAvailable: false});
  assert.equal(bar.getState().field, 'unfinished search');
  assert.equal(bar.getState().context?.switcherAvailable, false);
});


test('recall intent searches memory, filters weak hits, and surfaces strong ones', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const hits = [
      {path: '/Tasks/memory/projects/launch.md', title: 'Launch plan', excerpt: 'The launcher rollout plan.', chunkId: 'strong', similarity: 0.8},
      {path: '/Tasks/memory/projects/weak.md', title: 'Weak note', excerpt: 'A weak match.', chunkId: 'weak', similarity: 0.4},
    ];
    const {bar, calls} = await opened({
      getCommandContext: context('new-tab', {commands: [{id: 'ask-aux', commandId: 1, title: 'Ask Aux', enabled: true}], organization: {ownerGeneration: 'o1', revision: '1', activeSpaceId: 'main', spaces: [], tabs: []}}),
      'tabs.query': [],
      'launcher.querySignals': {available: true, intentProbs: [0.01, 0.01, 0.01, 0.01, 0.01, 0.95], vectorSq8: '', scale: 0},
      'launcher.recall': hits,
    });
    bar.typed('where is the launch plan', false);
    mock.timers.tick(120);
    await settle();
    assert.ok(calls.some(([name, input]) => name === 'launcher.recall' && JSON.stringify(input) === JSON.stringify({text: 'where is the launch plan', spaceId: 'main'})));
    const memorySection = bar.present().sections.find(section => section.id === 'memory');
    assert.equal(memorySection?.title, 'Memory');
    const memories = bar.present().items.filter(item => item.kind === 'memory');
    assert.deepEqual(memories.map(item => [item.id, item.title, item.subtitle]), [['strong', 'Launch plan', 'The launcher rollout plan.']]);
    assert.match(memories[0] && 'url' in memories[0] ? memories[0].url : '', /aux-settings\.html#\/u\/4\/settings\/memories\/files\?path=projects%2Flaunch\.md/);
  } finally {
    mock.timers.reset();
  }
});

test('stage-one query signals promote Ask Page ahead of Search the web in a new-tab opening', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const askCommand = [{id: 'ask-aux', commandId: 1, title: 'Ask Aux', enabled: true}];
    const given = context('new-tab', {commands: askCommand, contextActions: {pageAvailable: true, selectedAvailable: false, selectedCount: 0}});
    const {bar, calls} = await opened({
      getCommandContext: given,
      'tabs.query': [],
      'launcher.querySignals': {available: true, intentProbs: [0.01, 0.02, 0.02, 0.9, 0.02, 0.03], vectorSq8: '', scale: 0},
    });
    bar.typed('what does this page mean', false);
    mock.timers.tick(120);
    await settle();
    assert.ok(calls.some(([name]) => name === 'launcher.querySignals'));
    assert.deepEqual(bar.present().items.slice(0, 2).map(row => row.id), ['aux-context:ask-page', 'aux-navigate']);
    bar.typed('new topic', false);
    assert.equal(bar.present().items[0]?.id, 'aux-navigate', 'previous intent must not send a new query to Ask Page');
  } finally {
    mock.timers.reset();
  }
});

test('the Ghost toggle opens an address in a Ghost where the host offers one, and nowhere else', async () => {
  const {bar, calls, seen, item} = await opened({getCommandContext: context('new-tab', {ghostAvailable: true})});
  bar.typed('example.com', false);
  await settle();
  assert.deepEqual([bar.present().canGhost, bar.present().ghost], [true, false]);
  bar.toggleGhost();
  assert.deepEqual([bar.present().ghost, bar.present().opensInGhost], [true, item('aux-navigate') === bar.present().selectedItem]);
  await bar.commit(item('aux-navigate'));
  assert.deepEqual([calls.filter(([name]) => name === 'commitCommand'), seen.closes], [[['commitCommand', {generation: 'g1', kind: 'navigate', text: 'example.com', ghost: true}]], 1]);

  // A tabs opening, or a host that offers no Ghost, has no toggle, and Option-Shift-Return opens plainly.
  for (const offered of [context('tabs', {ghostAvailable: true}), context('new-tab')]) {
    const plain = await opened({getCommandContext: offered});
    plain.bar.toggleGhost();
    assert.deepEqual([plain.bar.present().canGhost, plain.bar.present().ghost], [false, false]);
  }
  const unoffered = await opened({getCommandContext: context('new-tab')});
  unoffered.bar.typed('example.com', false);
  await settle();
  await unoffered.bar.commit(unoffered.item('aux-navigate'));
  assert.deepEqual(unoffered.calls.filter(([name]) => name === 'commitCommand'), [['commitCommand', {generation: 'g1', kind: 'navigate', text: 'example.com'}]]);
});

test('Ghost tabs switched off (Settings › Experiments): from the next opening no toggle, and Option-Shift-Return opens plainly', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    let isOn = true;
    const {bar, calls, invoke} = await opened({getCommandContext: context('new-tab', {ghostAvailable: true}), getExperimentGhostTabs: () => isOn});
    assert.equal(bar.present().canGhost, true);
    isOn = false;
    invoke({shown: false});
    invoke({shown: true});
    await settle();
    bar.typed('example.com', false);
    bar.toggleGhost();
    assert.deepEqual([bar.present().canGhost, bar.present().showsGhost, bar.present().ghost], [false, false, false]);
    await bar.commitSelected(true);
    assert.equal(bar.present().ghost, false);
    mock.timers.tick(80);
    await settle();
    assert.deepEqual(calls.filter(([name]) => name === 'commitCommand'), [['commitCommand', {generation: 'g1', kind: 'navigate', text: 'example.com'}]]);
  } finally {
    mock.timers.reset();
  }
});

test('Pop Out and Smart Copy switched off (Settings › Experiments): their commands leave the bar, the others stay', async () => {
  const commands = [{id: 'smart-copy', commandId: 34166, title: 'Smart copy', enabled: true}, {id: 'pop-out', commandId: 34170, title: 'Pop out element', enabled: true}, {id: 'reload', commandId: 33002, title: 'Reload', enabled: true}];
  const titles = (bar: Awaited<ReturnType<typeof opened>>['bar']) => bar.present().items.filter(each => each.kind === 'aux-command').map(each => each.title);
  assert.deepEqual(titles((await opened({getCommandContext: context('commands', {commands})})).bar), ['Smart copy', 'Pop out element', 'Reload']);
  assert.deepEqual(titles((await opened({getCommandContext: context('commands', {commands}), getExperimentPopOutSmartCopy: false})).bar), ['Reload']);
});

test('Option-Shift-Return opens the selected address in a Ghost once the search settles, and a new show turns the toggle off', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const {bar, calls, invoke} = await opened({getCommandContext: context('new-tab', {ghostAvailable: true})});
    bar.typed('example.com', false);
    await bar.commitSelected(true);
    assert.equal(bar.present().ghost, true);
    mock.timers.tick(80);
    await settle();
    assert.deepEqual(calls.filter(([name]) => name === 'commitCommand'), [['commitCommand', {generation: 'g1', kind: 'navigate', text: 'example.com', ghost: true}]]);
    invoke({});
    await settle();
    assert.equal(bar.present().ghost, false);
  } finally {
    mock.timers.reset();
  }
});

test('typing the start of a site the person uses completes its address; Return opens it at once, → takes it, Backspace drops it', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const visited = [{id: 'g', title: 'GitHub', url: 'https://github.com/', visitCount: 30, typedCount: 6, lastVisitTime: Date.UTC(2026, 10, 11)}];
    const keys = {metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false};
    const {bar, calls, seen} = await opened({getCommandContext: context('new-tab'), 'history.search': ({text}: {text: string}) => (text ? new Promise(() => {}) : visited)});
    await settle();
    bar.typed('gith', false);
    assert.deepEqual([bar.present().completion, bar.present().selectedItem?.kind], ['github.com', 'aux-site']);
    // Backspace takes the completion, not a letter: the search leads until more is typed.
    assert.equal(bar.completionKey({...keys, key: 'Backspace'}, true), true);
    assert.deepEqual([bar.getState().field, bar.present().completion, bar.present().selectedItem?.kind], ['gith', undefined, 'aux-navigate']);
    bar.typed('git', false);
    assert.equal(bar.present().completion, undefined, 'it stays away while the text shrinks');
    bar.typed('gith', false);
    assert.equal(bar.present().completion, 'github.com', 'growing text brings it back');
    // Not with the caret elsewhere or another row chosen.
    assert.equal(bar.completionKey({...keys, key: 'ArrowRight'}, false), false);
    assert.equal(bar.completionKey({...keys, key: 'ArrowRight'}, true), true);
    assert.equal(bar.getState().field, 'github.com');
    // Return does not wait for the history search: the site comes from what the person already has.
    await bar.commitSelected();
    assert.deepEqual([calls, seen.closes], [[['commitCommand', {generation: 'g1', kind: 'navigate', text: 'https://github.com/'}]], 1]);
  } finally {
    mock.timers.reset();
  }
});

test('the Ghost toggle shows once something is typed or while it is on, and Shift-Tab reaches it while Tab still asks', async () => {
  const tab = {key: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false};
  const backTab = {...tab, shiftKey: true};
  const askAux = [{id: 'ask-aux', enabled: true} as CommandContext['commands'][number]];
  const {bar} = await opened({getCommandContext: context('new-tab', {ghostAvailable: true, commands: askAux})});
  // At rest: no toggle, so Shift-Tab is not the toggle's.
  assert.deepEqual([bar.present().canGhost, bar.present().showsGhost, bar.ghostKey(backTab)], [true, false, false]);
  bar.typed('example.com', false);
  assert.deepEqual([bar.present().showsGhost, bar.ghostKey(backTab), bar.ghostKey(tab), bar.ghostKey({...backTab, isComposing: true}), bar.ghostKey({...backTab, altKey: true})], [true, true, false, false, false]);
  // On, it stays with the field cleared; off again with nothing typed, it goes.
  bar.toggleGhost();
  bar.typed('', false);
  assert.deepEqual([bar.present().showsGhost, bar.ghostKey(backTab)], [true, true]);
  bar.toggleGhost();
  assert.deepEqual([bar.present().showsGhost, bar.ghostKey(backTab)], [false, false]);
  // Tab is still the ask key, and asking hides the toggle.
  bar.typed('example.com', false);
  assert.equal(bar.askKey(tab), true);
  assert.deepEqual([bar.present().isAsking, bar.present().showsGhost, bar.ghostKey(backTab)], [true, false, false]);
});

test('a dismissed opening with the Ghost on leaves the next opening plain, even with typing on its way', async () => {
  const {bar, invoke} = await opened({getCommandContext: context('new-tab', {ghostAvailable: true})});
  bar.typed('example.com', false);
  bar.toggleGhost();
  assert.equal(bar.present().ghost, true);
  invoke({shown: false});
  invoke({shown: true, inputPending: true});
  await settle();
  // A pending handoff must not resurrect the preceding Space’s address.
  assert.deepEqual([bar.getState().field, bar.getState().ghost, bar.present().ghost], ['', false, false]);
});

test('a site row opens in a Ghost when the toggle is on, and the Ghost pick is not learned', async () => {
  const visited = [{id: 'g', title: 'GitHub', url: 'https://github.com/', visitCount: 30, typedCount: 6, lastVisitTime: Date.UTC(2026, 10, 11)}];
  const {bar, calls} = await opened({getCommandContext: context('new-tab', {ghostAvailable: true}), 'history.search': ({text}: {text: string}) => (text ? new Promise(() => {}) : visited)});
  await settle();
  bar.typed('gith', false);
  bar.toggleGhost();
  assert.deepEqual([bar.present().selectedItem?.kind, bar.present().opensInGhost], ['aux-site', true]);
  await bar.commitSelected();
  assert.deepEqual(calls.filter(([name]) => name === 'commitCommand'), [['commitCommand', {generation: 'g1', kind: 'navigate', text: 'https://github.com/', ghost: true}]]);
});

test('⌘3 over the address ⌘L opened with lists every bookmark rather than searching for that address', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const {bar, titles} = await opened({getCommandContext: context('navigate'), 'tabs.query': [], 'bookmarks.getRecent': [{id: 'k', title: 'Kept', url: 'https://kept.example/'}], 'bookmarks.search': []});
    assert.equal(bar.getState().field, 'https://active.example/');
    bar.scopeKey({key: '3', metaKey: true, altKey: false, ctrlKey: false, shiftKey: false});
    mock.timers.tick(80);
    await settle();
    assert.deepEqual([bar.getState().field, bar.present().scope, titles()], ['', 'bookmarks', ['Kept']]);
  } finally {
    mock.timers.reset();
  }
});

test('Tab with no model connected says so in the bar and opens Models', async () => {
  const askAux = [{id: 'ask-aux', enabled: true} as CommandContext['commands'][number]];
  const {bar, calls, seen} = await opened({getCommandContext: context('new-tab', {commands: askAux}), 'models.listAvailable': []});
  assert.equal(bar.askKey({key: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false}), true);
  assert.deepEqual(bar.present().items.map(item => [item.title, item.subtitle, item.actionLabel]), [['Connect a model to ask Aux', 'Opens Settings › Models', 'Connect']]);
  await bar.commitSelected();
  assert.deepEqual([calls, seen.closes], [[['tabs.create', {windowId: 1, url: 'chrome-extension://self/aux-settings.html#/settings/model'}]], 1]);
});

test('spanning-mode incognito command bar works end-to-end with zero history, sessions, daemon, or ranking leaks', async () => {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const leaked: string[] = [];
    const schemes: (boolean | undefined)[] = [];
    const calls: unknown[][] = [];
    const event = {addListener() {}, removeListener() {}};
    const incognitoTabs = [
      {id: 1, windowId: 1, title: 'Regular Tab', url: 'https://regular.example/', incognito: false},
      {id: 20, windowId: 2, title: 'Vercel Login', url: 'https://vercel.com/login', incognito: true},
      {id: 21, windowId: 2, title: 'Docs Private', url: 'https://docs.vercel.com/', incognito: true},
    ];
    const chrome = {
      runtime: {id: 'self', getURL: (file: string) => `chrome-extension://self/${file}`},
      // Spanning-mode WebContents runs in the regular profile context while targeting an Incognito window.
      extension: {inIncognitoContext: false},
      i18n: {getMessage: () => ''},
      tabs: {
        query: async () => incognitoTabs,
        create: async (args: unknown) => (calls.push(['tabs.create', args]), {}),
        update: async () => ({}),
        sendMessage: async () => ({}),
      },
      windows: {update: async () => ({})},
      sessions: {getRecentlyClosed: async () => (leaked.push('sessions.getRecentlyClosed'), [])},
      bookmarks: {
        search: async () => [{id: 'b1', title: 'Vercel Docs', url: 'https://vercel.com/docs'}],
        getRecent: async () => [{id: 'b1', title: 'Vercel Docs', url: 'https://vercel.com/docs'}],
      },
      history: {search: async () => (leaked.push('history.search'), [])},
      management: {getAll: async () => []},
      storage: {
        local: {
          get: async () => ({}),
          set: async () => void leaked.push('storage.local.set'),
          remove: async () => void leaked.push('storage.local.remove'),
          onChanged: event,
        },
      },
      auxBrowserPreferences: {
        getCommandContext: async () =>
          context('new-tab', {
            windowId: 2,
            incognito: true,
            activeTabId: 20,
            activeUrl: 'https://vercel.com/login',
            windowTabIds: [20, 21],
          }),
        commitCommand: async (args: unknown) => (calls.push(['commitCommand', args]), {success: true}),
        onCommandInvocation: event,
        getBrowserColorScheme: async () => 'light',
      },
    } as unknown as AuxChrome;
    const bar = createBar({
      chrome,
      loadDaemon: async () => {
        leaked.push('loadDaemon');
        throw new Error('daemon must not be called in incognito browsing');
      },
      isHidden: () => false,
      nextFrame: run => void run(),
      focusField() { return true; },
      applyScheme: incognito => void schemes.push(incognito),
      close() {},
      copy: async () => {},
      newId: () => 'id-1',
      now: () => Date.UTC(2026, 11, 8),
    });

    bar.start();
    await settle();
    assert.equal(schemes.at(-1), true, 'scheme forced to incognito dark once context arrives');
    assert.deepEqual(
      bar.present().items.map(item => [item.id, item.hint]),
      [['aux-new-blank-tab', undefined], ['aux-scope:tabs', '⌘1'], ['aux-scope:bookmarks', '⌘2'], ['aux-scope:actions', '⌘3']],
    );

    // ⌘2 selects Bookmarks in Incognito; ⌘4/⌘5 do nothing (no History/Chats scopes).
    const cmd = (key: string) => ({key, metaKey: true, altKey: false, ctrlKey: false, shiftKey: false});
    assert.equal(bar.scopeKey(cmd('4')), false);
    assert.equal(bar.scopeKey(cmd('2')), true);
    assert.equal(bar.present().scope, 'bookmarks');
    mock.timers.tick(80);
    await settle();
    assert.deepEqual(bar.present().items.map(item => item.title), ['Vercel Docs']);

    // Clear scope, type a search/URL, verify regular tab never autocompletes and navigation commits cleanly.
    bar.scopeKey(cmd('2'));
    bar.typed('regu', false);
    assert.equal(bar.present().completion, undefined, 'regular-window tab does not autocomplete in incognito');
    bar.typed('docs.ver', false);
    assert.equal(bar.present().completion, 'docs.vercel.com', 'open incognito tab autocompletes in incognito');
    mock.timers.tick(80);
    await settle();
    await bar.commitSelected();
    assert.deepEqual(calls, [['commitCommand', {generation: 'g1', kind: 'navigate', text: 'https://docs.vercel.com/'}]]);

    // Feedback from Incognito omits windowId so Aux extension page opens in a regular window.
    await bar.openFeedback();
    assert.deepEqual(calls.at(-1), ['tabs.create', {url: 'chrome-extension://self/aux-feedback.html'}]);

    assert.deepEqual(leaked, [], 'zero history, sessions, daemon, or ranking storage access in incognito');
  } finally {
    mock.timers.reset();
  }
});

test('regular-window command bar never autocompletes or lists an incognito tab', async () => {
  const {bar} = await opened({
    getCommandContext: context('new-tab', {windowId: 1, incognito: false, windowTabIds: [1]}),
    'tabs.query': [
      {id: 1, windowId: 1, title: 'Alpha', url: 'https://alpha.example/', incognito: false},
      {id: 99, windowId: 2, title: 'Secret Private', url: 'https://secret-private.example/', incognito: true},
    ],
  });
  bar.typed('secret-pri', false);
  assert.equal(bar.present().completion, undefined);
  assert.equal(bar.present().items.some(item => item.kind === 'open-tab' && item.tabId === 99), false);
});
