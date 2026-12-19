import assert from 'node:assert/strict';
import {test} from 'node:test';
import {directAddress, isInternal, queryText, shownAddress} from './address.ts';
import {canComplete, inlineCompletion, rowText, staysPrevented} from './completion.ts';
import {emphasized, runs} from './emphasis.ts';
import {enterPress, tabPress, type EnterState} from './keys.ts';
import {arranged} from './arrange.ts';
import {OPTIMISTIC, optimisticRow, rowWords, switchAction, topSiteRows, type Match} from './match.ts';
import {afterDelete, decide, listed, sharing, steadied, steady, stepped, withOptimistic} from './results.ts';
import {scopeOf, scopeRow, typedScope} from './scopes.ts';
import {createSessions} from './session.ts';

const site = (url: string, more: Partial<Match> = {}): Match => ({type: 'history-url', contents: url.replace(/^https?:\/\//, ''), description: `Page at ${url}`, destinationUrl: url, fillIntoEdit: url.replace(/^https?:\/\//, ''), ...more});
const searchFor = (text: string): Match => ({type: 'search-what-you-typed', contents: text, description: 'Google Search', destinationUrl: `https://search.example/?q=${encodeURIComponent(text)}`, fillIntoEdit: text, isSearchType: true});
const field = (text: string, hasScope = false) => ({text, hasScope});

// ---- Addresses (acceptance 4)

test('a direct address navigates, with http:// for the loopback ones; plain words do not', () => {
  assert.deepEqual(
    ['example.com', 'example.com/a?b#c', 'localhost:3000', '127.0.0.1', '[::1]:8080', 'https://x.y', 'sub.example.co.uk:8443/path', '10.0.0.5', 'aux://settings', 'LOCALHOST'].map(directAddress),
    ['https://example.com', 'https://example.com/a?b#c', 'http://localhost:3000', 'http://127.0.0.1', 'http://[::1]:8080', 'https://x.y', 'https://sub.example.co.uk:8443/path', 'https://10.0.0.5', 'aux://settings', 'http://LOCALHOST'],
  );
  assert.deepEqual(['hello world', 'foo', 'foo.x', '', '   ', 'what is 1.5', 'example.com is down', 'foo.123', 'ftp://example.com', '-a.com', 'example.com:99999'].map(directAddress), Array(11).fill(undefined));
  assert.equal(directAddress('example.com:65535'), 'https://example.com:65535');
});

test('the text is asked about as one line, trimmed, with aux:// as chrome://', () => {
  assert.deepEqual([queryText('  two\nlines \r\n here '), queryText('aux://settings/x'), queryText('AUX://flags'), queryText('')], ['two lines   here', 'chrome://settings/x', 'chrome://flags', '']);
  assert.deepEqual([isInternal('aux://x'), isInternal(' chrome://x'), isInternal('https://x.y'), shownAddress('chrome://settings')], [true, true, false, 'aux://settings']);
});

// ---- Emphasis (7.2)

const marked = (text: string, typed: string) => [...text].filter((_, at) => emphasized(text, typed)[at]).join('');

test('each typed word is matched letter by letter in order, without case, width, accents or separators', () => {
  assert.equal(marked('GitHub - Pull requests', 'gh pr'), 'GHPr');
  assert.equal(marked('Café Noir', 'cafe'), 'Café');
  assert.equal(marked('ＡＢＣ news', 'abc'), 'ＡＢＣ');
  assert.equal(marked('docs.example.com/a-b_c', 'a-b:c'), 'abc');
  assert.equal(marked('Example', 'xyz'), '', 'a word with no full match adds nothing');
  assert.equal(marked('Example', 'ex zz'), 'Ex', 'the other words still count');
  assert.deepEqual(runs('Example', 'exm'), [{text: 'Ex', isEmphasized: true}, {text: 'a', isEmphasized: false}, {text: 'm', isEmphasized: true}, {text: 'ple', isEmphasized: false}]);
  assert.deepEqual(runs('Example', ''), [{text: 'Example', isEmphasized: false}]);
  assert.deepEqual(runs('😀 Aux docs', 'docs'), [{text: '😀 Aux ', isEmphasized: false}, {text: 'docs', isEmphasized: true}], 'an emoji before the match does not move the marks');
});

// ---- Results (acceptance 5)

test('the typed text’s own row is listed first, before any answer, in the place and words of the last one; not for an internal address or in a scope', () => {
  const before = [{...searchFor('ex'), description: 'Google Search'}, site('https://example.com')];
  assert.deepEqual(withOptimistic(before, field('exa')).map(row => [row.type, row.contents, row.description]), [[OPTIMISTIC, 'exa', 'Google Search'], ['history-url', 'example.com', 'Page at https://example.com']], 'the row for the earlier text gives way, so the list keeps its length');
  assert.equal(withOptimistic(withOptimistic(before, field('exa')), field('exam')).filter(row => row.type === OPTIMISTIC).length, 1);
  assert.deepEqual([withOptimistic(before, field('aux://set')), withOptimistic(before, field('exa', true)), withOptimistic(before, field('  '))], [before, before, before]);
});

test('the typed text’s row changes its words where it stands: a site listed above it stays above it', () => {
  const before = [site('https://github.com'), site('https://gist.github.com'), searchFor('gi'), {type: 'search-suggest', contents: 'gitlab', isSearchType: true}];
  assert.deepEqual(withOptimistic(before, field('git')).map(row => [row.type, row.contents]), [['history-url', 'github.com'], ['history-url', 'gist.github.com'], [OPTIMISTIC, 'git'], ['search-suggest', 'gitlab']]);
  assert.deepEqual(withOptimistic([], field('git')).map(row => row.type), [OPTIMISTIC], 'with nothing listed it is the one row');
  assert.deepEqual(withOptimistic(before.slice(0, 2), field('git')), before.slice(0, 2), 'a list with no row for the typed text gets none');
});

test('a later pass keeps the rows already showing in their places; new rows come in after them, the first row as the browser has it', () => {
  const pages = ['https://github.com', 'https://translate.example', 'https://pulls.example', 'https://verify.example'].map(url => site(url));
  const showing = [searchFor('github'), ...pages.slice(1)];
  const pass = [searchFor('github'), site('https://verify.example'), site('https://sampledev.example'), site('https://translate.example')];
  assert.deepEqual(steady(showing, pass).map(row => row.destinationUrl), [searchFor('github').destinationUrl, 'https://translate.example', 'https://verify.example', 'https://sampledev.example']);
  const searches = [searchFor('gith'), {type: 'search-suggest', contents: 'github login', isSearchType: true}, {type: 'search-suggest', contents: 'github desktop', isSearchType: true}];
  const next = [site('https://github.com'), searchFor('githu'), {type: 'search-suggest', contents: 'github desktop', isSearchType: true}, {type: 'search-suggest', contents: 'github status', isSearchType: true}, {type: 'search-suggest', contents: 'github login', isSearchType: true}];
  assert.deepEqual(steady(searches, next).map(row => row.contents), ['github.com', 'githu', 'github login', 'github desktop', 'github status'], 'the typed row is one row as its words change; suggestions keep their order');
  assert.deepEqual(steadied(['a', 'b', 'c'], ['c', 'd', 'a'], item => item), ['a', 'c', 'd']);
});

test('an answer for older text is dropped, and so is any answer for an empty field', () => {
  assert.deepEqual(decide([], {input: 'exa', matches: [searchFor('exa')]}, field('exam')), {kind: 'drop'});
  assert.deepEqual(decide([], {input: '', matches: [site('https://example.com')]}, field('')), {kind: 'drop'});
  assert.equal(decide([], {input: 'exa', matches: [searchFor('exa')]}, field(' exa\n')).kind, 'show');
});

test('a shorter list waits 8 ms behind the same first row and 32 behind another; a longer one shows at once', () => {
  const showing = [searchFor('exa'), site('https://example.com'), site('https://exact.org')];
  assert.deepEqual(decide(showing, {input: 'exa', matches: [searchFor('exa')]}, field('exa')), {kind: 'hold', rows: [searchFor('exa')], ms: 8});
  assert.deepEqual(decide(showing, {input: 'exa', matches: [site('https://exa.io')]}, field('exa')), {kind: 'hold', rows: [site('https://exa.io')], ms: 32});
  assert.equal(decide(showing.slice(0, 1), {input: 'exa', matches: showing}, field('exa')).kind, 'show');
});

test('an answer that changes nothing to see is skipped', () => {
  const four = [searchFor('exa'), site('https://example.com'), site('https://exact.org'), site('https://exam.net')];
  assert.deepEqual(decide(four, {input: 'exa', matches: four.map(row => ({...row}))}, field('exa')), {kind: 'skip'}, 'the same rows');
  assert.deepEqual(decide(four, {input: 'exa', matches: [four[0]!, four[2]!, four[1]!, four[3]!]}, field('exa')), {kind: 'skip'}, 'the same rows ranked afresh keep their places');
  assert.equal(decide(four, {input: 'exa', matches: [...four, site('https://exa.io')]}, field('exa')).kind, 'show', 'a late row with the same first row');
  assert.equal(decide(four.slice(0, 3), {input: 'exa', matches: four}, field('exa')).kind, 'show', 'fewer than four showing: the longer list is shown');
  assert.equal(decide(four, {input: 'exa', matches: [site('https://exa.io'), ...four.slice(1)]}, field('exa')).kind, 'show', 'another first row');
  // The page's own guess never stands in for the browser's rows.
  const guessed = withOptimistic([], field('exa'));
  assert.equal(decide(guessed, {input: 'exa', matches: [optimisticRow('exa')].map(() => searchFor('exa'))}, field('exa')).kind, 'show');
});

test('a suggestion with no description reads its contents, and a match with no words is not listed', () => {
  // As the browser sends them: "" for the line a plain search suggestion does not have.
  const suggestion = {type: 'search-suggest', contents: 'github login', description: '', isSearchType: true};
  const entity = {type: 'search-suggest-entity', contents: 'GitHub', description: 'Company', isSearchType: true};
  const empty = {type: 'search-suggest', contents: '', description: '', isSearchType: true};
  assert.deepEqual([rowWords(suggestion), rowWords(entity), rowWords({description: 'Only a title'}), rowWords(empty)], [['github login', undefined], ['GitHub', 'Company'], ['Only a title', undefined], ['', undefined]]);
  assert.deepEqual(listed({input: 'gith', matches: [entity, suggestion, empty]}, field('gith')).map(row => row.contents), ['GitHub', 'github login']);
});

test('for an internal address only internal pages are listed, shown as aux://', () => {
  const answer = {input: 'chrome://set', matches: [{type: 'navsuggest', contents: 'chrome://settings', destinationUrl: 'chrome://settings/', fillIntoEdit: 'chrome://settings'}, site('https://settings.example')]};
  assert.deepEqual(listed(answer, field('aux://set')).map(row => [row.contents, row.fillIntoEdit, row.destinationUrl]), [['aux://settings', 'aux://settings', 'chrome://settings/']]);
  assert.equal(listed(answer, field('set')).length, 2);
});

test('a row that did not change keeps its object, so it is not drawn again', () => {
  const before = [searchFor('exa'), site('https://example.com')];
  const next = sharing(before, [searchFor('exam'), {...site('https://example.com')}, site('https://exam.net')]);
  assert.deepEqual([next[0] === before[0], next[1] === before[1], next.length], [false, true, 3]);
});

test('↓ and ↑ go through the rows and "no row"; a deleted row hands the selection to the one that took its place', () => {
  const walk = (direction: 1 | -1) => Array.from({length: 5}).reduce<(number | undefined)[]>(seen => [...seen, stepped(seen.at(-1), 3, direction)], [undefined]).slice(1);
  assert.deepEqual([walk(1), walk(-1), stepped(undefined, 0, 1)], [[0, 1, 2, undefined, 0], [2, 1, 0, undefined, 2], undefined]);
  assert.deepEqual([afterDelete(1, 3), afterDelete(3, 3), afterDelete(0, 0)], [1, 2, undefined]);
});

test('top sites are the first five, by title or the address without scheme', () => {
  const rows = topSiteRows(Array.from({length: 8}, (_, at) => ({url: `https://site${at}.example/`, ...(at ? {title: `Site ${at}`} : {})})), true);
  assert.deepEqual([rows.length, rows[0]?.contents, rows[1]?.contents, rows[1]?.description, rows[0]?.supportsDeletion, rows[0]?.type], [5, 'site0.example/', 'Site 1', 'https://site1.example/', true, 'top-site-url']);
  assert.deepEqual([switchAction({actions: [{hint: 'Other'}, {hint: 'Switch to this tab'}]}), switchAction({})], [1, -1]);
});

// ---- Inline completion (acceptance 6)

test('the completion is the first candidate that extends exactly what was typed', () => {
  const first = site('https://www.example.com/', {fillIntoEdit: 'https://www.example.com'});
  assert.equal(inlineCompletion('exa', undefined, first), 'example.com', 'the address without scheme and www.');
  assert.equal(inlineCompletion('www.ex', undefined, first), 'www.example.com');
  assert.equal(inlineCompletion('exa', 'example.org/docs', first), 'example.org/docs', 'what the browser says belongs in the field comes first');
  assert.equal(inlineCompletion('https://w', undefined, first), 'https://www.example.com');
  assert.equal(inlineCompletion('exa', undefined, site('https://example.com/path?q=1#top')), 'example.com/path?q=1#top');
  assert.deepEqual([inlineCompletion('Exa', undefined, first), inlineCompletion('example.com', undefined, site('https://example.com/', {fillIntoEdit: 'example.com'})), inlineCompletion('xyz', undefined, first), inlineCompletion('', undefined, first), inlineCompletion('exa', undefined, undefined)], [undefined, undefined, undefined, undefined, undefined]);
});

test('completion is drawn only in a focused one-line field with no other row selected; Backspace keeps it off until the text grows', () => {
  const gate = {isFocused: true, isComposing: false, hasScope: false, selectedRow: undefined, isPrevented: false};
  assert.deepEqual([canComplete('exa', gate), canComplete('exa', {...gate, selectedRow: 0}), canComplete('exa', {...gate, selectedRow: 2}), canComplete('exa', {...gate, isComposing: true}), canComplete('exa', {...gate, hasScope: true}), canComplete('exa', {...gate, isFocused: false}), canComplete('a\nb', gate), canComplete('exa', {...gate, isPrevented: true})], [true, true, false, false, false, false, false, false]);
  assert.deepEqual([staysPrevented(true, 'exa', 'ex'), staysPrevented(true, 'exa', 'exb'), staysPrevented(true, 'exa', 'exam'), staysPrevented(false, 'exa', 'ex')], [true, true, false, false]);
  assert.deepEqual([rowText('exa', site('https://example.com')), rowText('exa', {inlineAutocompletion: 'mple'}), rowText('exa', {})], ['example.com', 'example', 'exa']);
});

// ---- Tab (acceptance 10)

test('Tab follows the table: blank switches at once; with text the first press arms and the second switches', () => {
  const state = {mode: 'search' as const, hasText: false, hasScope: false, hasCompletion: false, isArmed: false};
  assert.deepEqual(tabPress(state), {switchTo: 'ask'});
  assert.deepEqual(tabPress({...state, hasText: true}), {arms: true});
  assert.deepEqual(tabPress({...state, hasText: true, hasCompletion: true}), {arms: true, acceptsCompletion: true});
  assert.deepEqual(tabPress({...state, hasScope: true}), {arms: true});
  assert.deepEqual(tabPress({...state, hasText: true, isArmed: true}), {switchTo: 'ask'});
  assert.deepEqual(tabPress({...state, mode: 'ask'}), {switchTo: 'search'});
  assert.deepEqual(tabPress({...state, mode: 'ask', hasText: true, hasCompletion: true}), {arms: true});
  assert.deepEqual(tabPress({...state, mode: 'ask', hasText: true, isArmed: true}), {switchTo: 'search'});
});

// ---- Enter (acceptance 8)

const enter = (more: Partial<EnterState>): EnterState => ({text: '', rows: [], answeredFor: undefined, keyboardRow: undefined, selectedTopSite: undefined, isCompletionRemoved: false, ...more});

test('Enter opens the keyboard-chosen row, else the direct address, else the first match', () => {
  const rows = [searchFor('exa'), site('https://example.com'), {type: 'extension', contents: 'Run', destinationUrl: 'javascript:void 0'} as Match];
  assert.deepEqual(enterPress(enter({text: 'example.com', rows, answeredFor: 'example.com', keyboardRow: 1})), {kind: 'navigate', url: 'https://example.com'});
  assert.deepEqual(enterPress(enter({text: 'exa', rows, answeredFor: 'exa', keyboardRow: 2})), {kind: 'open', line: 2, match: rows[2]});
  assert.deepEqual(enterPress(enter({text: 'localhost:3000', rows: [], answeredFor: undefined})), {kind: 'navigate', url: 'http://localhost:3000'});
  assert.deepEqual(enterPress(enter({text: 'exa', rows, answeredFor: 'exa'})), {kind: 'navigate', url: rows[0]!.destinationUrl});
});

test('Enter waits for an answer not yet in, and never opens the page’s own guess', () => {
  assert.deepEqual(enterPress(enter({text: 'exam', rows: withOptimistic([searchFor('exa')], field('exam')), answeredFor: 'exa'})), {kind: 'wait'});
  assert.deepEqual(enterPress(enter({text: 'exam', rows: withOptimistic([], field('exam')), answeredFor: 'exam'})), {kind: 'nothing'});
});

test('after Backspace removed the completion, Enter opens the search for exactly what was typed', () => {
  const rows = [site('https://example.com'), searchFor('example'), searchFor('exa')];
  assert.deepEqual(enterPress(enter({text: 'exa', rows, answeredFor: 'exa', isCompletionRemoved: true})), {kind: 'navigate', url: rows[2]!.destinationUrl});
  assert.deepEqual(enterPress(enter({text: 'exa', rows, answeredFor: 'exa'})), {kind: 'navigate', url: 'https://example.com'});
});

test('an empty field opens the selected top site; a typed internal address goes where it says; a scope row starts its scope', () => {
  const top = topSiteRows([{url: 'https://example.com/'}], false)[0]!;
  assert.deepEqual([enterPress(enter({selectedTopSite: top})), enterPress(enter({}))], [{kind: 'navigate', url: 'https://example.com/'}, {kind: 'nothing'}]);
  // A typed aux:// address is itself a direct address (7.6 step 2), so it goes where it says.
  assert.deepEqual(enterPress(enter({text: 'aux://flags', rows: [], answeredFor: undefined})), {kind: 'navigate', url: 'aux://flags'});
  const scope: Match = {type: 'starter-pack', contents: '@tabs', description: 'Tabs', keywordChipHint: '@tabs'};
  assert.deepEqual(enterPress(enter({text: '@t', rows: [scope], answeredFor: '@t'})), {kind: 'scope', line: 0, match: scope});
});

// ---- Scopes (acceptance 9)

test('a scope starts from its keyword and a space when its row is listed; the query is what is left', () => {
  const rows: Match[] = [searchFor('@tabs inbox'), {contents: '@tabs', description: 'Tabs', keywordChipHint: '@tabs'}, {contents: '@history', description: '@history - History'}];
  assert.deepEqual([scopeOf(rows[1]!), scopeOf(rows[0]!), scopeOf({contents: '@Bookmarks', description: 'Bookmarks - @bookmarks'})], ['tabs', undefined, 'bookmark']);
  // The name is the description without its keyword; a row with no name left, or the search engine's own row, is no scope.
  assert.deepEqual([scopeRow(rows[2]!), scopeRow({contents: 'Chat', a11yLabel: 'Ask @gemini', description: 'Gemini - @gemini'}), scopeRow({contents: '@tabs', description: '@tabs'}), scopeRow({contents: '@history x', description: 'Google Search - @history'}), scopeRow({contents: 'mail@tabs.example', description: 'Mail'}), scopeRow({contents: '@other', description: 'Other'})], [{id: 'history', name: 'History'}, {id: 'gemini', name: 'Gemini'}, undefined, undefined, undefined, undefined]);
  // A keyword typed without @ counts when the row has a chip hint and fills in the same keyword.
  assert.deepEqual([scopeOf({contents: 'tabs', keywordChipHint: 'Search Tabs', fillIntoEdit: 'tabs '}, 'tabs in'), scopeOf({contents: 'tabs', fillIntoEdit: 'tabs '}, 'tabs in'), scopeOf({contents: 'x', keywordChipHint: 'h', fillIntoEdit: 'history '}, '@history x')], ['tabs', undefined, undefined]);
  assert.deepEqual(typedScope('@tabs inbox', rows), {line: 1, query: 'inbox'});
  assert.deepEqual(typedScope('@TABS ', rows), {line: 1, query: ''});
  assert.deepEqual([typedScope('@tabs', rows), typedScope('@gemini x', rows), typedScope('tabs x', rows), typedScope('@nothing x', rows)], [undefined, undefined, undefined, undefined]);
});

// ---- The session (7.1)

function sessions(failures = 0) {
  const calls: string[] = [];
  const timers: {run: () => void; ms: number}[] = [];
  let made = 0;
  let left = failures;
  const api = {
    createSession: async () => (calls.push('create'), left-- > 0 ? Promise.reject(new Error('not yet')) : {sessionId: `s${++made}`}),
    notifySessionStarted: async (id: string) => void calls.push(`started ${id}`),
    stopAutocomplete: async (id: string, clear: boolean) => void calls.push(`stop ${id} ${clear}`),
    notifySessionAbandoned: async (id: string) => void calls.push(`abandoned ${id}`),
    destroySession: async (id: string) => void calls.push(`destroy ${id}`),
  };
  const ready: string[] = [];
  return {made: createSessions(api, (run, ms) => void timers.push({run, ms}), id => void ready.push(id)), calls, timers, ready};
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('entering Search mode makes a session and says it started; leaving ends it in order', async () => {
  const {made, calls, ready} = sessions();
  made.start();
  made.start();
  await settle();
  assert.deepEqual([made.id(), calls, ready], ['s1', ['create', 'started s1'], ['s1']]);
  made.stop();
  await settle();
  assert.deepEqual([made.id(), calls.slice(2)], [undefined, ['stop s1 true', 'abandoned s1', 'destroy s1']]);
});

test('a failed creation is tried again after 250 ms, doubling to at most 10 s', async () => {
  const {made, timers} = sessions(8);
  made.start();
  for (let attempt = 0; attempt < 8; attempt++) {
    await settle();
    timers.at(-1)!.run();
  }
  await settle();
  assert.deepEqual([timers.map(timer => timer.ms), made.id()], [[250, 500, 1000, 2000, 4000, 8000, 10000, 10000], 's1']);
});

test('a session the browser lost is forgotten and made again; one made after Search mode was left is destroyed', async () => {
  const {made, calls} = sessions();
  made.start();
  await settle();
  made.lost();
  await settle();
  assert.equal(made.id(), 's2');
  made.restart();
  await settle();
  assert.deepEqual([made.id(), calls.includes('destroy s2')], ['s3', true]);
  const late = sessions();
  late.made.start();
  late.made.stop();
  await settle();
  assert.deepEqual([late.made.id(), late.calls], [undefined, ['create', 'destroy s1']]);
});

// ---- The page's arrangement (7.2a; pass 2, note 04)
/** Matches as the browser sends them to this field: a page's `contents` is its title and its `description` its address. */
const page = (url: string, title: string, more: Partial<Match> = {}): Match => ({type: 'history-url', contents: title, description: url.replace(/^https?:\/\//, ''), destinationUrl: url, fillIntoEdit: url, ...more});
const query = (text: string, more: Partial<Match> = {}): Match => ({type: 'search-suggest', contents: text, description: '', destinationUrl: `https://www.google.com/search?q=${encodeURIComponent(text)}`, fillIntoEdit: text, isSearchType: true, ...more});
const typedQuery = (text: string) => query(text, {type: 'search-what-you-typed', description: 'Google Search'});
const shown = (rows: readonly Match[]) => rows.map(row => row.contents);

test('the site the text names leads, then the person’s own pages, then what was typed and a few searches', () => {
  const suggestions = ['github login', 'github desktop', 'github status', 'github pages', 'github cli', 'github download'].map(text => query(text));
  const entity = query('GitHub', {type: 'search-suggest-entity', description: 'Company'});
  const pull = page('https://github.com/octocat/Aux/pull/12', 'Translate manual menu paths');
  const release = page('https://github.com/nodejs/node/releases', 'Release 2026-11-11');
  const rows = arranged([typedQuery('github'), entity, ...suggestions, pull, release], 'github');
  assert.deepEqual(shown(rows), ['Translate manual menu paths', 'Release 2026-11-11', 'github', 'github login', 'github desktop', 'github status', 'github pages']);
  assert.equal(rows[0], pull);
  // Its front page among them is that row; a bookmark or an open tab is enough on its own.
  const front = page('https://github.com/', 'GitHub');
  assert.deepEqual(shown(arranged([typedQuery('git'), query('git commit'), pull, front], 'git')), ['GitHub', 'Translate manual menu paths', 'git', 'git commit']);
  const bookmark = page('https://github.com/pulls', 'Pull requests', {type: 'bookmark-title'});
  assert.deepEqual(shown(arranged([typedQuery('gith'), bookmark], 'gith')), ['Pull requests', 'gith']);
  const intranet = page('http://intranet.test:8080/a', 'Intranet reference');
  assert.equal(arranged([typedQuery('intr'), intranet, page('http://intranet.test:8080/b', 'Second reference')], 'intr')[0], intranet);
});

test('one stray visit, a phrase, or an address the browser chose does not move what leads', () => {
  const visit = page('https://example.com/', 'Example Domain');
  assert.deepEqual(shown(arranged([typedQuery('exa'), query('exa ai'), visit], 'exa')), ['exa', 'Example Domain', 'exa ai']);
  const two = [page('https://weather.com/today', 'Today'), page('https://weather.com/', 'Weather')];
  assert.deepEqual(shown(arranged([typedQuery('weather in lisbon'), ...two], 'weather in lisbon'))[0], 'weather in lisbon');
  const chosen = page('https://exact.org/', 'Exact', {allowedToBeDefaultMatch: true});
  assert.deepEqual(shown(arranged([chosen, typedQuery('exa'), ...two], 'exa')), ['Exact', 'Today', 'Weather', 'exa']);
});

test('the person’s pages are open tabs, then bookmarks, then history, each page once and at most four; search results pages are left out', () => {
  const tab = page('https://docs.example/guide', 'Guide', {type: 'open-tab', actions: [{hint: 'Switch to this tab'}]});
  const marked = page('https://docs.example/api', 'API', {iconPath: '//resources/images/icon_bookmark.svg'});
  const visits = ['a', 'b', 'c', 'd'].map(name => page(`https://${name}.example/docs`, `Docs ${name}`));
  const again = page('https://docs.example/guide', 'Guide');
  const results = page('https://www.google.com/search?q=docs+example', 'docs example - Google Search');
  assert.deepEqual(shown(arranged([typedQuery('docs e'), visits[0]!, results, marked, again, tab, ...visits.slice(1)], 'docs e')), ['docs e', 'Guide', 'API', 'Docs a', 'Docs b']);
});

test('distinct bookmarked routes on the same site both stay in the results', () => {
  const routes = [page('https://docs.example/#/sales', 'Sales', {type: 'bookmark-title'}), page('https://docs.example/#/staff', 'Staff', {type: 'bookmark-title'})];
  assert.deepEqual(shown(arranged([typedQuery('reports'), ...routes], 'reports')), ['reports', 'Sales', 'Staff']);
});

test('a suggestion that only repeats what was typed or another row is dropped, and the list is at most eight rows', () => {
  const rows = arranged([typedQuery('github'), query('GitHub', {type: 'search-suggest-entity', description: 'Company'}), query('github copilot', {type: 'search-suggest-entity', description: 'Software'}), query('GitHub Copilot'), ...Array.from({length: 9}, (_, at) => query(`github ${at}`))], 'github');
  assert.deepEqual(shown(rows), ['github', 'github copilot', 'github 0', 'github 1', 'github 2']);
  const many = arranged([typedQuery('doc'), ...Array.from({length: 6}, (_, at) => page(`https://s${at}.example/doc`, `Doc ${at}`)), ...Array.from({length: 9}, (_, at) => query(`doc ${at}`))], 'doc');
  assert.equal(many.length, 8);
  // A scope's row keeps its place at the head.
  const scope = {type: 'starter-pack', contents: '@tabs', description: 'Search Tabs - @tabs', keywordChipHint: '@tabs'};
  assert.equal(arranged([scope, typedQuery('@t')], '@t')[0], scope);
});
