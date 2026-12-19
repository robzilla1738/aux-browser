// The omnibox joined up: typing, answers, the arrows, completion, Enter and scopes, over a recording
// browser (new-tab.md acceptance 5 to 13).
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createOmnibox, type KeyPress, type OmniboxApi} from './controller.ts';
import {OPTIMISTIC, type Match} from './match.ts';

const site = (url: string, more: Partial<Match> = {}): Match => ({type: 'history-url', contents: url.replace(/^https?:\/\//, ''), description: `Page at ${url}`, destinationUrl: url, fillIntoEdit: url.replace(/^https?:\/\//, '').replace(/\/$/, ''), supportsDeletion: true, ...more});
const searchFor = (text: string): Match => ({type: 'search-what-you-typed', contents: text, description: 'Search', destinationUrl: `https://search.example/?q=${encodeURIComponent(text)}`, fillIntoEdit: text, isSearchType: true});
const settle = () => new Promise(resolve => setImmediate(resolve));
const press = (key: string, more: Partial<KeyPress> = {}): KeyPress => ({key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, repeat: false, ...more});

async function omnibox(given: {hasApi?: boolean; topSites?: string[]} = {}) {
  const calls: unknown[][] = [];
  const timers: {run: () => void; ms: number; isCancelled: boolean}[] = [];
  const frames: (() => void)[] = [];
  const went: string[] = [];
  const toasts: string[] = [];
  const modes: string[] = [];
  const field = {text: '', isFocused: true, isComposing: false, isCaretAtEnd: true, selectedAll: 0};
  const record = (name: string) => async (...parameters: unknown[]) => void calls.push([name, ...parameters]);
  const api = {createSession: async () => ({sessionId: 's1'}), ...Object.fromEntries(['notifySessionStarted', 'stopAutocomplete', 'notifySessionAbandoned', 'destroySession', 'onFocusChanged', 'queryAutocomplete', 'setPopupSelection', 'openPopupSelection', 'openAutocompleteMatch', 'deleteAutocompleteMatch', 'executeAction', 'activateKeyword'].map(name => [name, record(name)]))} as unknown as OmniboxApi;
  const box = createOmnibox({
    api: given.hasApi === false ? undefined : api,
    editor: {text: () => field.text, setText: text => void (field.text = text), isFocused: () => field.isFocused, isComposing: () => field.isComposing, isCaretAtEnd: () => field.isCaretAtEnd, selectAll: () => void field.selectedAll++, blur: () => void (field.isFocused = false)},
    later(run, ms) {
      const timer = {run, ms, isCancelled: false};
      timers.push(timer);
      return () => void (timer.isCancelled = true);
    },
    nextFrame: run => void frames.push(run),
    navigate: url => void went.push(url),
    topSites: async () => (given.topSites ?? []).map(url => ({url})),
    deleteVisit: async url => void calls.push(['history.deleteUrl', url]),
    toast: text => void toasts.push(text),
    setMode: mode => void modes.push(mode),
    ownOrigin: 'chrome-extension://aux',
  });
  box.start();
  await settle();
  calls.length = 0;
  const type = (text: string) => {
    field.text = text;
    box.textChanged();
  };
  const runTimers = (ms?: number) => timers.splice(0).forEach(timer => (!timer.isCancelled && (ms === undefined || timer.ms === ms) ? timer.run() : undefined));
  const rows = () => box.state.get().rows.map(row => `${row.type === OPTIMISTIC ? '?' : ''}${row.contents}`);
  const named = (name: string) => calls.filter(call => call[0] === name).map(call => call.slice(1));
  return {box, field, calls, named, timers, frames, went, toasts, modes, type, runTimers, rows};
}

test('typing lists the typed text’s own row at once and asks the browser; its answer replaces the guess', async () => {
  const {box, type, rows, named, frames} = await omnibox();
  type('exa');
  assert.deepEqual([rows(), named('queryAutocomplete')], [['?exa'], [['s1', 'exa', {preventInlineAutocomplete: false}]]]);
  box.answered('s1', {input: 'exa', matches: [searchFor('exa'), site('https://example.com/')]});
  assert.deepEqual(rows(), ['exa', 'example.com/']);
  // With a list showing, the next letter's guess waits for the frame.
  type('exam');
  assert.deepEqual(rows(), ['exa', 'example.com/']);
  frames.splice(0).forEach(run => run());
  assert.deepEqual(rows(), ['?exam', 'example.com/'], 'the guess takes the place of the row for the text typed before');
});

test('an answer for older text is ignored; a shorter list waits, and a newer answer replaces it meanwhile', async () => {
  const {box, type, rows, runTimers, timers} = await omnibox();
  type('exam');
  box.answered('s1', {input: 'exa', matches: [site('https://exa.io/')]});
  assert.deepEqual(rows(), ['?exam']);
  box.answered('s1', {input: 'exam', matches: [searchFor('exam'), site('https://example.com/'), site('https://exam.net/')]});
  box.answered('s1', {input: 'exam', matches: [searchFor('exam')]});
  assert.deepEqual([rows().length, timers.at(-1)?.ms], [3, 8], 'held back behind the same first row');
  box.answered('s1', {input: 'exam', matches: [searchFor('exam'), site('https://exam.net/')]});
  runTimers();
  assert.deepEqual(rows(), ['exam', 'exam.net/'], 'the held list never showed');
  box.answered('other', {input: 'exam', matches: []});
  assert.equal(rows().length, 2, 'another session’s answer is not this page’s');
});

test('an answer that changes nothing to see keeps every row’s object', async () => {
  const {box, type} = await omnibox();
  type('exa');
  const matches = [searchFor('exa'), site('https://example.com/'), site('https://exact.org/'), site('https://exam.net/')];
  box.answered('s1', {input: 'exa', matches});
  const before = box.state.get();
  box.answered('s1', {input: 'exa', matches: matches.map(match => ({...match}))});
  assert.equal(box.state.get().rows, before.rows);
});

test('a late switch action updates its row in its place, and the keyboard selection stays on it', async () => {
  const {box, type, named} = await omnibox();
  type('test page');
  const first = searchFor('test page'), history = site('https://other.test/'), tab = site('https://open.test/');
  box.answered('s1', {input: 'test page', matches: [first, history, tab]});
  for (let index = 0; index < 3; index++) box.key(press('ArrowDown'));
  const withAction = {...tab, actions: [{hint: 'Switch to this tab'}]};
  box.answered('s1', {input: 'test page', matches: [first, history, withAction]});
  // An open tab ranks first among the person's pages (7.2a), but a row already showing keeps its place (7.2, 4).
  assert.deepEqual([box.state.get().selected, box.state.get().rows[2]], [2, withAction]);
  box.action(2);
  assert.deepEqual(named('executeAction'), [['s1', {line: 2, url: tab.destinationUrl, actionIndex: 0, mouseButton: 0}]]);
});

test('the arrows go through the rows and "no row"; the chosen row’s text shows over the typed text, and typing makes it real', async () => {
  const {box, field, type, named} = await omnibox();
  type('exa');
  box.answered('s1', {input: 'exa', matches: [searchFor('exa'), site('https://example.com/')]});
  const seen = () => [box.state.get().selected, box.state.get().shownText];
  assert.equal(box.key(press('ArrowDown')), true);
  assert.deepEqual(seen(), [0, 'exa']);
  box.key(press('n', {ctrlKey: true}));
  assert.deepEqual([seen(), field.text, named('setPopupSelection').at(-1)], [[1, 'example.com'], 'exa', ['s1', {line: 1, actionIndex: 0, state: 'normal'}]]);
  box.key(press('ArrowDown'));
  assert.deepEqual(seen(), [undefined, undefined]);
  box.key(press('ArrowUp'));
  assert.deepEqual(seen(), [1, 'example.com']);
  // A letter typed now goes into the row's text.
  assert.equal(box.key(press('/')), false);
  assert.deepEqual([field.text, box.state.get().shownText], ['example.com', undefined]);
});

test('inline completion: shown when it extends the text; Right accepts; Backspace removes it and keeps it off until the text grows', async () => {
  const {box, field, type, named, runTimers} = await omnibox();
  type('exa');
  box.answered('s1', {input: 'exa', matches: [site('https://example.com/'), searchFor('exa')]});
  assert.equal(box.state.get().completion, 'example.com');
  assert.equal(box.key(press('Backspace')), true);
  assert.deepEqual([field.text, box.state.get().completion, named('queryAutocomplete').at(-1)], ['exa', undefined, ['s1', 'exa', {preventInlineAutocomplete: true}]]);
  box.answered('s1', {input: 'exa', matches: [site('https://example.com/'), searchFor('exa')]});
  assert.equal(box.state.get().completion, undefined);
  type('ex');
  box.answered('s1', {input: 'ex', matches: [site('https://example.com/')]});
  runTimers();
  assert.equal(box.state.get().completion, undefined, 'still off: the text did not grow');
  type('exam');
  box.answered('s1', {input: 'exam', matches: [site('https://example.com/')]});
  assert.equal(box.state.get().completion, 'example.com');
  assert.equal(box.key(press('ArrowRight')), true);
  assert.equal(field.text, 'example.com');
});

test('Enter: a direct address navigates; the keyboard row is opened by the browser or directly; the completion is accepted first', async () => {
  const direct = await omnibox();
  direct.type('localhost:3000');
  direct.box.key(press('Enter'));
  assert.deepEqual([direct.went, direct.box.state.get().isBusy, direct.field.isFocused], [['http://localhost:3000'], true, false]);
  direct.runTimers(1_500);
  assert.equal(direct.box.state.get().isBusy, false);

  const chosen = await omnibox();
  chosen.type('exa');
  const action: Match = {type: 'pedal', contents: 'Clear browsing data', destinationUrl: 'javascript:void 0', fillIntoEdit: 'Clear browsing data'};
  chosen.box.answered('s1', {input: 'exa', matches: [searchFor('exa'), action]});
  chosen.box.key(press('ArrowDown'));
  chosen.box.key(press('ArrowDown'));
  chosen.box.key(press('Enter'));
  assert.deepEqual([chosen.named('openPopupSelection'), chosen.field.text, chosen.box.state.get().rows.length], [[['s1', {disposition: 'currentTab', selection: {line: 1, actionIndex: 0, state: 'normal'}}]], 'Clear browsing data', 0]);

  const completed = await omnibox();
  completed.type('exa');
  completed.box.answered('s1', {input: 'exa', matches: [site('https://example.com/'), searchFor('exa')]});
  completed.box.key(press('Enter'));
  assert.deepEqual([completed.went, completed.field.text], [['https://example.com'], 'example.com']);
});

test('Enter opens a late result for the current query and reports a timeout if it never arrives', async () => {
  const quick = await omnibox();
  quick.type('weather');
  quick.box.key(press('Enter'));
  assert.deepEqual([quick.went, quick.timers.at(-1)?.ms], [[], 10_000]);
  quick.runTimers(1_900);
  quick.box.answered('s1', {input: 'weather', matches: [searchFor('weather')]});
  assert.deepEqual(quick.went, ['https://search.example/?q=weather']);

  const late = await omnibox();
  late.type('weather');
  late.box.key(press('Enter'));
  late.runTimers(10_000);
  late.box.answered('s1', {input: 'weather', matches: [searchFor('weather')]});
  assert.deepEqual([late.went, late.rows()], [[], ['weather']]);

  const changed = await omnibox();
  changed.type('weather');
  changed.box.key(press('Enter'));
  changed.type('weather t');
  changed.box.answered('s1', {input: 'weather t', matches: [searchFor('weather t')]});
  assert.deepEqual(changed.went, [], 'typing on cancels the wait');
});

test('Return honors a fully typed known HTTP destination even when pressed before the results arrive', async () => {
  const known = await omnibox();
  const text = 'intranet.example:8080/handbook';
  known.type(text);
  known.box.key(press('Enter'));
  assert.deepEqual(known.went, []);
  known.box.answered('s1', {input: text, matches: [site('http://' + text), searchFor(text)]});
  assert.deepEqual(known.went, ['http://' + text]);
});

test('a browser answer publishes the suggestions and inline completion together', async () => {
  const {box, type} = await omnibox();
  type('exa');
  const updates: {first?: string; completion?: string}[] = [];
  const unsubscribe = box.state.subscribe(() => {
    const {rows, completion} = box.state.get();
    updates.push({...rows[0]?.contents && {first: rows[0].contents}, ...completion && {completion}});
  });
  box.answered('s1', {input: 'exa', matches: [site('https://example.com/'), searchFor('exa')]});
  unsubscribe();
  assert.deepEqual(updates, [{first: 'example.com/', completion: 'example.com'}]);
});

test('accepting completion for an existing HTTP page keeps its scheme and path', async () => {
  const url = 'http://intranet.test:8080/reference';
  for (const firstKey of ['Enter', 'ArrowRight']) {
    const {box, type, field, went} = await omnibox();
    type('intra');
    box.answered('s1', {input: 'intra', matches: [searchFor('intra'), site(url), site('http://intranet.test:8080/another')]});
    assert.equal(box.state.get().completion, 'intranet.test:8080/reference');
    box.key(press(firstKey));
    if (firstKey === 'ArrowRight') box.key(press('Enter'));
    assert.deepEqual([field.text, went], [url, [url]]);
  }
});

test('Tab: blank switches to Aux; with text the first press accepts the completion and arms, the second switches; another key disarms', async () => {
  const {box, field, type, modes} = await omnibox();
  box.key(press('Tab'));
  assert.deepEqual(modes, ['ask']);
  type('exa');
  box.answered('s1', {input: 'exa', matches: [site('https://example.com/')]});
  assert.equal(box.key(press('Tab')), true);
  assert.deepEqual([field.text, box.state.get().isTabArmed, modes], ['example.com', true, ['ask']]);
  box.key(press('Tab', {repeat: true}));
  assert.equal(modes.length, 1, 'a held Tab counts once');
  box.key(press('a'));
  assert.equal(box.state.get().isTabArmed, false);
  box.key(press('Tab'));
  box.key(press('Tab'));
  assert.deepEqual(modes, ['ask', 'ask']);
  assert.equal(box.key(press('Tab', {metaKey: true})), false, 'with a command key Tab is not the field’s');
});

test('a scope starts from its row or its keyword and a space; the chip follows the browser; Backspace in the empty field ends it with a new session', async () => {
  const {box, field, type, named, calls} = await omnibox();
  const scope: Match = {type: 'starter-pack', contents: '@tabs', description: 'Search Tabs', keywordChipHint: '@tabs', destinationUrl: 'chrome://tabs-scope'};
  type('@');
  box.answered('s1', {input: '@', matches: [scope]});
  type('@tabs inbox');
  assert.deepEqual([field.text, named('activateKeyword')], ['inbox', [['s1', {line: 0, url: 'chrome://tabs-scope'}]]]);
  box.keyword('s1', {keyword: '@tabs', shortName: 'Tabs', isKeywordSelected: true});
  assert.deepEqual(box.state.get().scope, {keyword: '@tabs', name: 'Tabs', id: 'tabs'});
  type('in');
  assert.deepEqual([box.state.get().rows, box.state.get().completion], [[], undefined], 'no "Search" row and no completion inside a scope');
  type('');
  assert.equal(box.state.get().scope?.name, 'Tabs', 'blank text keeps the scope');
  calls.length = 0;
  assert.equal(box.key(press('Backspace')), true);
  await settle();
  assert.deepEqual([box.state.get().scope, calls.map(call => call[0]).filter(name => name === 'destroySession' || name === 'notifySessionStarted').sort()], [undefined, ['destroySession', 'notifySessionStarted']]);
});

test('a keyword and its query typed before the browser answered start the scope when its row arrives', async () => {
  const {box, field, type, named} = await omnibox();
  const scope: Match = {type: 'starter-pack', contents: '@tabs', description: 'Search Tabs', keywordChipHint: '@tabs', destinationUrl: 'chrome://tabs-scope'};
  type('@tabs git');
  box.answered('s1', {input: '@tabs git', matches: [scope]});
  assert.deepEqual([field.text, named('activateKeyword'), named('queryAutocomplete').at(-1)], ['git', [['s1', {line: 0, url: 'chrome://tabs-scope'}]], ['s1', 'git', {preventInlineAutocomplete: false}]]);
});

test('Escape ends a scope first, then clears the list and stops autocomplete', async () => {
  const {box, type, named} = await omnibox();
  type('exa');
  box.answered('s1', {input: 'exa', matches: [site('https://example.com/')]});
  box.key(press('Escape'));
  assert.deepEqual([box.state.get().rows, box.state.get().completion, named('stopAutocomplete').at(-1)], [[], undefined, ['s1', true]]);
});

test('an empty field lists the top sites on a click or an arrow; one can be opened and deleted', async () => {
  const {box, went, calls, rows} = await omnibox({topSites: ['https://a.example/', 'https://b.example/']});
  box.fieldPressed();
  await settle();
  assert.deepEqual(rows(), ['a.example/', 'b.example/']);
  box.key(press('ArrowDown'));
  box.key(press('ArrowDown'));
  box.remove(1);
  assert.deepEqual([calls.at(-1), rows(), box.state.get().selected], [['history.deleteUrl', 'https://b.example/'], ['a.example/'], 0]);
  box.key(press('Enter'));
  assert.deepEqual(went, ['https://a.example/']);
});

test('the pointer selects on movement and tells the browser 100 ms later; leaving clears it but keeps a keyboard selection', async () => {
  const {box, type, named, runTimers} = await omnibox();
  type('exa');
  box.answered('s1', {input: 'exa', matches: [searchFor('exa'), site('https://example.com/')]});
  box.hover(1);
  assert.deepEqual([box.state.get().selected, box.state.get().shownText, named('setPopupSelection')], [1, undefined, []]);
  runTimers(100);
  assert.deepEqual(named('setPopupSelection'), [['s1', {line: 1, actionIndex: 0, state: 'normal'}]]);
  box.left();
  assert.equal(box.state.get().selected, undefined);
  box.key(press('ArrowDown'));
  box.left();
  assert.equal(box.state.get().selected, 0);
});

test('clicking: a search row navigates, a tab-switch row and other rows go to the browser, the action button runs its action', async () => {
  const {box, type, went, named, rows} = await omnibox();
  type('exa');
  const openTab = site('https://example.com/', {actions: [{hint: 'Switch to this tab'}], type: 'open-tab'});
  box.answered('s1', {input: 'exa', matches: [searchFor('exa'), openTab]});
  // The open tab is on the site the text names, so its row leads; the browser still knows it by its own line.
  assert.deepEqual(rows(), ['example.com/', 'exa']);
  box.action(0);
  assert.deepEqual(named('executeAction'), [['s1', {line: 1, url: 'https://example.com/', actionIndex: 0, mouseButton: 0}]]);
  box.click(0);
  assert.deepEqual(named('openAutocompleteMatch'), [['s1', {line: 1, url: 'https://example.com/', mouseButton: 0, areMatchesShowing: true}]]);
  type('exa');
  box.answered('s1', {input: 'exa', matches: [searchFor('exa')]});
  box.click(0);
  assert.deepEqual(went, ['https://search.example/?q=exa']);
});

test('nothing acts during a composition, and without the browser’s API a direct address still navigates', async () => {
  const composing = await omnibox();
  composing.field.isComposing = true;
  composing.type('にほ');
  assert.deepEqual([composing.box.key(press('Enter')), composing.box.key(press('ArrowDown')), composing.rows(), composing.calls], [false, false, [], []]);
  const plain = await omnibox({hasApi: false});
  plain.type('example.com');
  assert.deepEqual(plain.rows(), ['?example.com']);
  plain.box.key(press('Enter'));
  assert.deepEqual(plain.went, ['https://example.com']);
});
